// Translates an OSSIE_SQL_2026 text into BigQuery or Spanner GoogleSQL.
//
// kcmd's Ossie parser reads the text into a tree, and each node is written as
// the target's form of it. Operators, CASE, CAST, IN, BETWEEN, LIKE and IS NULL
// are written directly, and FUNCTIONS maps each function of Ossie's function
// tables that has a direct form to that form. Beyond those forms, the
// translation adds only what the target needs to run the text: a cast to
// TIMESTAMP beside a visible TIMESTAMP, a typed NULL where the target refuses a
// literal NULL, constant folding where BigQuery takes only a literal, and the
// window NULL placement Ossie requires. Anything else stays untranslated.

import {DeclaredNames, declaredName, lowerAscii, upperAscii} from './names';
import {isStackOverflow, ossieDatePart, OssieFrameBound, OssieIdentifier, OssieNode, OssieSortItem, OssieSpan, OssieWindow, parseOssie, tokenizeOssie} from './ossie_parser';
import {backtick, quoteIdentifier} from './sql_identifiers';
import {compareUnsignedToOne, ossieSourceQualifierMatches} from './sql_parser';

/** Target GoogleSQL dialect supported by kcmd's Ossie translator. */
export type OssieTarget = 'BIGQUERY'|'SPANNER';

// The reminder for each form whose value can differ from the source's in a
// way the author should check.
const REMINDERS = {
  SPLIT_PART: "SPLIT_PART: BigQuery's SPLIT gives NULL past the last part and for a negative part, where the source may give '' and count a negative part from the end; check the BIGQUERY entry.",
  REGEXP_EXTRACT: 'REGEXP_EXTRACT: BigQuery gives the match of a capturing group where the pattern has one, where the source gives the whole match; check the BIGQUERY entry.',
  REGEXP_LIKE: "REGEXP_LIKE: BigQuery's REGEXP_CONTAINS matches anywhere in the string, whereas sources such as Snowflake match only the whole string. Check the BIGQUERY entry.",
  VARCHAR: 'CAST to VARCHAR(n) or STRING(n): BigQuery cuts the text of any value to n characters, where the source raises an error, or TRY_CAST gives NULL, for a longer value that is not a string; check the BIGQUERY entry.',
  CAST_STRING_TO_NUMBER: "CAST or TRY_CAST to a number: BigQuery parses strings with GoogleSQL rules, so a value such as '12.5' is rejected for an integer target. Check the BIGQUERY entry.",
  CAST_BOOL_TO_STRING: "CAST or TRY_CAST to STRING of a value whose type kcmd cannot see: BigQuery formats a BOOLEAN as lowercase 'true' or 'false'. If the value is a BOOLEAN, wrap the inner CAST or SAFE_CAST in UPPER(...) in the BIGQUERY entry, keeping any surrounding SUBSTRING(..., 1, n).",
  CAST_DECIMAL_TO_STRING: 'CAST or TRY_CAST to STRING: BigQuery drops trailing zeros after the decimal point for exact numeric values, whereas ANSI SQL:2003 keeps the scale. Check the BIGQUERY entry.',
  EXTRACT_SECOND: "EXTRACT(SECOND) and DATE_PART('second'): BigQuery gives whole seconds, where the source keeps the fraction; check the BIGQUERY entry.",
  PERCENTILE: "MEDIAN, PERCENTILE_CONT and PERCENTILE_DISC without OVER: BigQuery's APPROX_QUANTILES gives an approximate value, where the source gives the exact one; check the BIGQUERY entry.",
  NULLIF_PROMOTE: "NULLIF with temporal arguments: BigQuery can promote the result type to match the second argument, whereas ANSI SQL:2003 keeps the first argument's type. Check the BIGQUERY entry.",
  TIMESTAMP_UTC: 'TIMESTAMP: BigQuery stores TIMESTAMP as an instant in time and uses the session time zone (UTC by default) for translated literals and typed conversions. ANSI SQL:2003 TIMESTAMP has no time zone. Check the BIGQUERY entry.',
  MOD_FLOAT: 'MOD or %: BigQuery rejects FLOAT64 operands. Check the BIGQUERY entry if either operand is a floating-point value.',
  SHORT_PART_DATE: 'Date part shorter than DAY: BigQuery rejects a part shorter than DAY on a DATE value. Check the BIGQUERY entry if an unseen operand is a DATE.',
  // Spanner only: DATE_TRUNC and DATE_ADD take only a DATE there, so a SPANNER
  // entry of one, of a value whose type kcmd cannot see, assumes a DATE.
  SPANNER_DATE_TRUNC: "DATE_TRUNC by DAY or a longer part of a value whose type kcmd cannot see: Spanner's DATE_TRUNC takes only a DATE, so the SPANNER entry assumes the value is one; if it is a TIMESTAMP, write TIMESTAMP_TRUNC(value, part, 'UTC') in the SPANNER entry instead.",
  SPANNER_DATEADD_DAYS: "DATEADD by DAY or WEEK of a value whose type kcmd cannot see: Spanner's DATE_ADD takes only a DATE, so the SPANNER entry assumes the value is one; if it is a TIMESTAMP, write TIMESTAMP_ADD(value, INTERVAL n DAY) in the SPANNER entry instead, with a week as 7 days.",
  SPANNER_DATEADD_MONTHS: "DATEADD by MONTH, QUARTER or YEAR of a value whose type kcmd cannot see: Spanner's DATE_ADD takes only a DATE, so the SPANNER entry assumes the value is one; if it is a TIMESTAMP, Spanner's TIMESTAMP_ADD takes no part longer than DAY, so write the SPANNER entry yourself, for example DATE_ADD(DATE(value, 'UTC'), INTERVAL n MONTH) where a date is enough.",
  // Spanner only: kcmd reads a TIMESTAMP as its stored UTC value, whereas
  // Spanner reads one in the database's default time zone unless a form passes
  // 'UTC'. A form that also accepts a DATE cannot pass 'UTC', so an unseen
  // column emits a reminder naming the UTC TIMESTAMP form.
  SPANNER_EXTRACT: "EXTRACT by DAY or a longer part of a value whose type kcmd cannot see: the SPANNER entry reads the value as a DATE; if it is a TIMESTAMP, write EXTRACT(part FROM value AT TIME ZONE 'UTC') in the SPANNER entry instead, since Spanner otherwise reads a TIMESTAMP in the database's default time zone.",
  SPANNER_CAST_DATE: "CAST to DATE of a value whose type kcmd cannot see: if the value is a TIMESTAMP, Spanner's CAST reads it in the database's default time zone; write DATE(value, 'UTC') in the SPANNER entry instead.",
  SPANNER_CAST_TIMESTAMP: "CAST to TIMESTAMP of a value whose type kcmd cannot see: if the value is a DATE, or a text without a time zone, Spanner's CAST reads it in the database's default time zone; write TIMESTAMP(value, 'UTC') in the SPANNER entry instead.",
  SPANNER_TIMESTAMP_UTC: "TIMESTAMP: Spanner stores TIMESTAMP as an instant in time. Translated literals and visibly typed conversions pass 'UTC', whereas casts of unseen columns use the database's default time zone. ANSI SQL:2003 TIMESTAMP has no time zone. Check the SPANNER entry.",
  SPANNER_CAST_STRING: "CAST or TRY_CAST to STRING of a value whose type kcmd cannot see: if the value is a TIMESTAMP, Spanner's CAST formats it in the database's default time zone. Replace the inner CAST with STRING(value, 'UTC'), or SAFE_CAST with SAFE.STRING(value, 'UTC'), in the SPANNER entry, keeping any surrounding SUBSTRING(..., 1, n).",
  SPANNER_TO_CHAR: "TO_CHAR of a value whose type kcmd cannot see: the SPANNER entry casts the value to TIMESTAMP and formats it in the database's default time zone; if it is a DATE, write FORMAT_DATE(format, value), or if it is a TIMESTAMP, write FORMAT_TIMESTAMP(format, value, 'UTC') in the SPANNER entry instead.",
  SPANNER_COMPARE_DATE: "Comparison of a value whose type kcmd cannot see with a DATE: the SPANNER entry reads the value as a DATE, as TIMESTAMP(value, 'UTC'); if it is a TIMESTAMP, or a text that names its time zone, write CAST(value AS TIMESTAMP) in the SPANNER entry instead.",
  // BigQuery only: unseen column reminders where BigQuery casts or rejects types.
  BIGQUERY_COMPARE_DATE: 'Comparison with a DATE or DATETIME of a value whose type kcmd cannot see: the BIGQUERY entry casts non-DATETIME operands to DATETIME, reading a TIMESTAMP column at its wall-clock time in the session time zone (UTC by default). Check the BIGQUERY entry.',
  BIGQUERY_DATEDIFF: 'DATEDIFF with a value whose type kcmd cannot see: BigQuery rejects incompatible operand types or TIME operands, and reads a TIMESTAMP in the session time zone (UTC by default) when casting to DATE or truncating. Check the BIGQUERY entry.',
  BIGQUERY_DATEADD_LONG: "DATEADD by WEEK or longer of a value whose type kcmd cannot see: BigQuery's DATE_ADD rejects a TIMESTAMP operand for parts longer than DAY. Check the BIGQUERY entry.",
};

type Reminder = keyof typeof REMINDERS;

function reminderText(r: Reminder, target: OssieTarget): string {
  const msg = REMINDERS[r];
  return target === 'SPANNER' ?
      msg.replaceAll('BigQuery', 'Spanner').replaceAll('BIGQUERY', 'SPANNER') :
      msg;
}

// `names`, functions BigQuery calls by the same name with the arguments
// `args`, as forms of FUNCTIONS.
function same(args: string, names: string): Record<string, string> {
  return Object.fromEntries(names.trim().split(/\s+/).map(n => [n, `${n}(${args})`]));
}

// BigQuery's form of each function of Ossie's function tables that has a
// direct one, by name in upper case. In a form, $1 to $3 stand for the
// arguments and $* for all of them, and @1 and ?1 for the first beside an
// operator (see fill). A call takes as many arguments as its form names, or as
// RANGES gives for a form with $*. The first argument of a function of PARTS
// is a date part. The percentiles' forms only give their arguments, since
// percentile writes them.
const FUNCTIONS: Record<string, string> = {
  ...same('', 'ROW_NUMBER RANK DENSE_RANK PERCENT_RANK CUME_DIST'),
  ...same('$1', `
      SUM COUNT AVG MIN MAX STDDEV STDDEV_POP STDDEV_SAMP VARIANCE VAR_POP VAR_SAMP APPROX_COUNT_DISTINCT
      MEDIAN PERCENTILE_CONT PERCENTILE_DISC NTILE FIRST_VALUE LAST_VALUE LENGTH LOWER UPPER TRIM LTRIM RTRIM
      ABS FLOOR CEIL CEILING SIGN SQRT EXP LN LOG10 SIN COS TAN ASIN ACOS ATAN`),
  ...same('$1, $2', 'APPROX_PERCENTILE NTH_VALUE LEFT RIGHT MOD POWER ATAN2 NULLIF IFNULL REGEXP_EXTRACT'),
  ...same('$1, $2, $3', 'REPLACE REGEXP_REPLACE IF'),
  ...same('$*', 'LAG LEAD ROUND TRUNC SUBSTRING CONCAT COALESCE GREATEST LEAST'),
  ...Object.fromEntries(
      ['YEAR', 'QUARTER', 'MONTH', 'DAY', 'DAYOFYEAR', 'HOUR', 'MINUTE', 'SECOND'].map(p => [p, `EXTRACT(${p} FROM $1)`])),
  DATE_PART: 'EXTRACT($1 FROM $2)',
  DATE_TRUNC: 'DATE_TRUNC($2, $1)',
  DATEADD: 'DATE_ADD($3, INTERVAL $2 $1)',
  TO_DATE: 'CAST($1 AS DATE)',
  TO_TIMESTAMP: 'CAST($1 AS TIMESTAMP)',
  SPLIT_PART: 'SPLIT($1, $2)[SAFE_ORDINAL($3)]',
  CHARINDEX: 'STRPOS($2, $1)',
  CONTAINS: '(STRPOS($1, $2) > 0)',
  STARTSWITH: 'STARTS_WITH($1, $2)',
  ENDSWITH: 'ENDS_WITH($1, $2)',
  REGEXP_LIKE: 'REGEXP_CONTAINS($1, $2)',
  REGEXP_COUNT: 'ARRAY_LENGTH(REGEXP_EXTRACT_ALL($1, $2))',
  TRUNCATE: 'TRUNC($*)',
  LOG: 'LOG($2, $1)',
  PI: 'ACOS(-1)',
  RADIANS: '(@1 * ACOS(-1) / 180)',
  DEGREES: '(@1 * 180 / ACOS(-1))',
  IFF: 'IF($1, $2, $3)',
  NVL: 'IFNULL($1, $2)',
  NVL2: 'IF(?1 IS NULL, $3, $2)',
  ZEROIFNULL: 'IFNULL($1, 0)',
  NULLIFZERO: 'NULLIF($1, 0)',
};

// The fewest and most arguments of each function whose form has $*, and of
// DATEDIFF, TO_CHAR, TO_DATE and TO_TIMESTAMP, which are formatted directly.
// DATEDIFF and TO_CHAR have no form in FUNCTIONS.
const RANGES: Record<string, [number, number]> = {
  LAG: [1, 3], LEAD: [1, 3], ROUND: [1, 2], TRUNC: [1, 2], TRUNCATE: [1, 2], SUBSTRING: [2, 3],
  CONCAT: [1, Infinity], COALESCE: [1, Infinity], GREATEST: [1, Infinity], LEAST: [1, Infinity],
  DATEDIFF: [3, 3], TO_CHAR: [2, 2], TO_DATE: [1, 2], TO_TIMESTAMP: [1, 2],
};

// The fewest and most arguments a call of `name` takes, or undefined for a
// function kcmd does not translate, which is in neither FUNCTIONS nor RANGES.
function arity(name: string): [number, number]|undefined {
  const form = FUNCTIONS[name];
  if (!form) return RANGES[name];
  const most = Math.max(0, ...[...form.matchAll(/[$@?](\d)/g)].map(m => Number(m[1])));
  return RANGES[name] ?? [most, most];
}

// The aggregates, which take DISTINCT, FILTER and OVER, and the window
// functions, which take OVER. FRAMELESS holds those that take no frame.
const AGGREGATES = new Set([
  'SUM', 'COUNT', 'AVG', 'MIN', 'MAX', 'STDDEV', 'STDDEV_POP', 'STDDEV_SAMP', 'VARIANCE', 'VAR_POP', 'VAR_SAMP',
  'APPROX_COUNT_DISTINCT', 'MEDIAN', 'PERCENTILE_CONT', 'PERCENTILE_DISC', 'APPROX_PERCENTILE',
]);
const FRAMELESS = new Set(['ROW_NUMBER', 'RANK', 'DENSE_RANK', 'PERCENT_RANK', 'CUME_DIST', 'NTILE', 'LAG', 'LEAD']);
const WINDOW_FUNCTIONS = new Set([...FRAMELESS, 'FIRST_VALUE', 'LAST_VALUE', 'NTH_VALUE']);
const BIGQUERY_ORDERED_WINDOWS = new Set([
  'FIRST_VALUE', 'LAST_VALUE', 'NTH_VALUE', 'PERCENT_RANK', 'CUME_DIST',
  'LAG', 'LEAD', 'RANK', 'DENSE_RANK', 'NTILE',
]);
const PERCENTILES = new Set(['MEDIAN', 'PERCENTILE_CONT', 'PERCENTILE_DISC', 'APPROX_PERCENTILE']);

// Functions that Spanner GoogleSQL lacks (windows, percentiles, STDDEV_POP, VAR_POP).
const SPANNER_UNSUPPORTED = new Set([
  'STDDEV_POP', 'VAR_POP', ...PERCENTILES, ...WINDOW_FUNCTIONS,
]);
const SPANNER_LACKS = 'which Spanner GoogleSQL does not have';
const SPANNER_TYPE_REASONS: Readonly<Record<string, string>> = {
  TIME: 'since Spanner GoogleSQL has no TIME type',
  TIMESTAMP_NTZ: 'since Spanner GoogleSQL has no timestamp type without a time zone',
};
const EXTRACTED = new Set(['YEAR', 'QUARTER', 'MONTH', 'DAY', 'DAYOFYEAR', 'HOUR', 'MINUTE', 'SECOND']);

const TIME_WITH_TZ =
    /\d:\d{1,2}(?::\d{1,2}(?:\.\d*)?)?\s*(?:z|(?:utc)?[+-]\d{1,2}(?::?\d{1,2})?|[a-z_][a-z0-9_+-]*(?:\/[a-z0-9_+-]+)*)$/i;
const DATE_WITH_TZ = /^\d{4,5}-\d{1,2}-\d{1,2}[ t][+-]\d{1,2}(?::?\d{1,2})?$/i;

// Whether a TIMESTAMP literal or text names a time zone (explicit numeric
// offset, Z, or named zone after a time of day, or numeric offset after a date).
function hasTimeZone(value: string): boolean {
  const text = value.trim();
  return TIME_WITH_TZ.test(text) || DATE_WITH_TZ.test(text);
}

// The aggregates BigQuery has no form of over a window, and those it takes
// over a window only without DISTINCT.
const UNWINDOWED = new Set(['APPROX_COUNT_DISTINCT', 'APPROX_PERCENTILE']);
const UNDISTINCT = new Set([
  'STDDEV', 'STDDEV_POP', 'STDDEV_SAMP', 'VARIANCE', 'VAR_POP', 'VAR_SAMP', 'MEDIAN', 'PERCENTILE_CONT', 'PERCENTILE_DISC',
]);

// The argument each window function takes only as a literal INT64, by
// position, with its name for a message and the least value BigQuery takes.
const LITERAL_ARGUMENTS: Record<string, [number, string, number]> = {
  LAG: [1, 'offset', 0], LEAD: [1, 'offset', 0], NTILE: [0, 'count', 1], NTH_VALUE: [1, 'position', 1],
};

// Non-window function arguments that BigQuery and Spanner require to be INT64.
const INT64_ARGUMENTS: Readonly<Record<string, ReadonlyArray<readonly [number, string]>>> = {
  SUBSTRING: [[1, 'start'], [2, 'length']], LEFT: [[1, 'length']], RIGHT: [[1, 'length']],
  SPLIT_PART: [[2, 'part']], DATEADD: [[1, 'amount']], ROUND: [[1, 'scale']], TRUNC: [[1, 'scale']], TRUNCATE: [[1, 'scale']],
};
const FLOAT_FNS = new Set('SIN COS TAN ASIN ACOS ATAN ATAN2 PI RADIANS DEGREES STDDEV STDDEV_POP STDDEV_SAMP VARIANCE VAR_POP VAR_SAMP PERCENT_RANK CUME_DIST'.split(' '));
const NON_INT_NUM_FNS = new Set('FLOOR CEIL CEILING ROUND TRUNC TRUNCATE SQRT EXP LN LOG LOG10 POWER AVG'.split(' '));
const ARG0_FNS = new Set('ABS SIGN SUM MIN MAX ZEROIFNULL NULLIFZERO FIRST_VALUE LAST_VALUE NTH_VALUE'.split(' '));
const INT64_FNS = new Set([...EXTRACTED, ...'COUNT APPROX_COUNT_DISTINCT LENGTH CHARINDEX REGEXP_COUNT DATEDIFF DATE_PART ROW_NUMBER RANK DENSE_RANK NTILE'.split(' ')]);
const NUM_RANK: Readonly<Record<string, number>> = {INT64: 0, NUMERIC: 1, BIGNUMERIC: 2, FLOAT64: 3};

// The positions of the values each function compares or gives, which get the
// casts to TIMESTAMP (see stamped). -1 stands for every argument.
const STAMPED: Record<string, number[]> = {
  COALESCE: [-1], IFNULL: [-1], NVL: [-1], GREATEST: [-1], LEAST: [-1], IF: [1, 2], IFF: [1, 2], NVL2: [1, 2],
  NULLIF: [0, 1],
};

// The positions STAMPED gives a call of `name` with `count` arguments.
function stampedPositions(name: string, count: number): number[] {
  const at = STAMPED[name] ?? [];
  return at[0] === -1 ? [...Array(count).keys()] : at.filter(i => i < count);
}

// The date parts in `words`, each by the name BigQuery gives it, with
// `week` for WEEK.
function parts(words: string, week = 'ISOWEEK'): Record<string, string> {
  return Object.fromEntries(words.split(' ').map(w => [w, w === 'WEEK' ? week : w]));
}

// The date parts of EXTRACT, and of the first argument of each function of
// PARTS, by name in upper case. A week starts on Monday.
const EXTRACT_PARTS = parts('YEAR QUARTER MONTH WEEK DAY DAYOFWEEK DAYOFYEAR HOUR MINUTE SECOND MILLISECOND');
const TRUNC_PARTS = parts('YEAR QUARTER MONTH WEEK DAY HOUR MINUTE SECOND');
const UNITS = 'YEAR QUARTER MONTH WEEK DAY HOUR MINUTE SECOND MILLISECOND';
const PARTS: Record<string, Record<string, string>> = {
  DATE_PART: EXTRACT_PARTS,
  DATE_TRUNC: TRUNC_PARTS,
  DATEADD: parts(UNITS, 'WEEK'),
  DATEDIFF: TRUNC_PARTS,
};

// The reminder of each date part of EXTRACT and DATE_PART whose value can
// differ from the source's, by BigQuery's name.
const PART_REMINDERS: Record<string, Reminder> = {SECOND: 'EXTRACT_SECOND'};

// The parts of PARTS longer than a day, and those shorter than a day, by
// BigQuery's names.
const LONG_PARTS = new Set(['YEAR', 'QUARTER', 'MONTH', 'WEEK', 'ISOWEEK']);
const SHORT_PARTS = new Set(['HOUR', 'MINUTE', 'SECOND', 'MILLISECOND']);

// BigQuery's type for each type of Ossie's CAST, by name in upper case.
const CAST_TYPES: Record<string, string> = {
  VARCHAR: 'STRING', STRING: 'STRING', INTEGER: 'INT64', INT: 'INT64', BIGINT: 'INT64', DECIMAL: 'NUMERIC',
  NUMERIC: 'NUMERIC', FLOAT: 'FLOAT64', DOUBLE: 'FLOAT64', BOOLEAN: 'BOOL', DATE: 'DATE', TIME: 'TIME',
  TIMESTAMP: 'TIMESTAMP', TIMESTAMP_NTZ: 'DATETIME',
};

// Target type for an Ossie number literal `text`, or undefined when an exact
// numeric literal exceeds `target`'s limit. Positive integer literals above
// INT64_MAX require NUMERIC (up to 29 digits) or BigQuery BIGNUMERIC (up to 38
// digits). On BigQuery, kcmd caps BIGNUMERIC at 38 integer and 38 fractional
// digits (matching `decimal()`), though BigQuery accepts a partial 39th integer
// digit up to ~5.7896e38.
function numberLiteralType(text: string, target: OssieTarget): string|undefined {
  if (/^\d+$/.test(text)) {
    const trimmed = text.replace(/^0+/, '');
    if (trimmed.length <= 19 && BigInt(trimmed || '0') <= MAX_INT64) return 'INT64';
    if (trimmed.length <= 29) return 'NUMERIC';
    return target === 'BIGQUERY' && trimmed.length <= 38 ? 'BIGNUMERIC' : undefined;
  }
  if (/[eE]/.test(text)) return 'FLOAT64';
  const [rawInt, rawFrac = ''] = text.split('.');
  const intDigits = rawInt.replace(/^0+/, '').length;
  const fracDigits = rawFrac.length;
  if (intDigits <= 29 && fracDigits <= 9) return 'NUMERIC';
  return target === 'BIGQUERY' && intDigits <= 38 && fracDigits <= 38 ? 'BIGNUMERIC' : undefined;
}

// Whether `node` is an unparenthesized unary minus directly applied to a
// digit-only literal equal to -MIN_INT64 (9223372036854775808). GoogleSQL
// accepts -9223372036854775808 as INT64 only in this unparenthesized form.
function isMinInt64Unary(node: OssieNode): boolean {
  if (node.kind !== 'unary' || node.op !== '-') return false;
  const op = node.operand;
  if (op.kind !== 'literal' || op.type !== 'number' || !/^\d+$/.test(op.text)) return false;
  const trimmed = op.text.replace(/^0+/, '');
  return trimmed.length === 19 && BigInt(trimmed) === -MIN_INT64;
}

const BOOL_FUNCTIONS = new Set(['CONTAINS', 'STARTSWITH', 'ENDSWITH', 'REGEXP_LIKE']);
const NUMBER_TYPES = new Set(['INT64', 'NUMERIC', 'BIGNUMERIC', 'FLOAT64']);

// BigQuery's type for DECIMAL(p, s), whose `params` are p and any s: NUMERIC
// where a NUMERIC holds it, with at most 9 places and 29 digits before the
// point, else BIGNUMERIC, with at most 38 of each, and else none.
function decimal(params: readonly string[]): string|undefined {
  const [p, s = 0] = params.map(Number);
  const holds = (places: number, digits: number) => s <= places && p >= Math.max(1, s) && p <= s + digits;
  return holds(9, 29) ? 'NUMERIC' : holds(38, 38) ? 'BIGNUMERIC' : undefined;
}

// The functions whose result type is fixed, with that type.
const RESULT_TYPES: Record<string, string> = {TO_DATE: 'DATE', TO_TIMESTAMP: 'TIMESTAMP'};
const STRING_FUNCTIONS = new Set([
  'CONCAT', 'LOWER', 'UPPER', 'TRIM', 'LTRIM', 'RTRIM', 'LEFT', 'RIGHT',
  'SUBSTRING', 'REPLACE', 'SPLIT_PART', 'REGEXP_EXTRACT', 'REGEXP_REPLACE', 'TO_CHAR',
]);

// How tightly BigQuery binds the operator at the top of a translation: OR,
// AND, NOT, comparisons and predicates, +, - and ||, then * and /, unary +
// and -, and last one value, such as a name, a literal, a call or a value in
// parentheses. BigQuery binds || as tightly as * and /, but no value is one
// that both || and an arithmetic operator take, so || is written where Ossie
// binds it.
const [OR, AND, NOT, CMP, ADD, MUL, UNARY, ATOM] = [1, 2, 3, 4, 5, 6, 7, 8];

// A translation: its SQL, and how tightly its top operator binds.
interface Out {
  sql: string;
  prec: number;
}

const atom = (sql: string): Out => ({sql, prec: ATOM});

// `out`'s SQL where an operator that binds at `prec` stands beside it, in
// parentheses when its own operator binds less tightly.
function at(out: Out, prec: number): string {
  return out.prec >= prec ? out.sql : `(${out.sql})`;
}

// `out`, a value where BigQuery refuses a literal NULL, with a literal NULL
// cast to `type`.
function typed(out: Out, type: string): Out {
  return out.sql === 'NULL' ? atom(`CAST(NULL AS ${type})`) : out;
}

// `form`, a form of FUNCTIONS, with each $n replaced by the SQL of argument n
// and $* by all of them. @n is argument n beside `*` and ?n argument n before
// IS NULL, each in parentheses unless it binds as tightly as that operator.
// Beside `*`, a literal NULL, which BigQuery refuses there, is cast to INT64.
function fill(form: string, args: Out[]): string {
  return form.replace(/([$@?])([1-9*])/g, (_, sigil: string, i: string) => {
    if (i === '*') return args.map(a => a.sql).join(', ');
    const arg = args[Number(i) - 1];
    return sigil === '$' ? arg.sql : sigil === '@' ? at(typed(arg, 'INT64'), MUL) : at(arg, ADD);
  });
}

// `node` without the parentheses around it.
function unwrapped(node: OssieNode): OssieNode {
  while (node.kind === 'parenthesized') node = node.inner;
  return node;
}

function isNullLiteral(node: OssieNode): boolean {
  const n = unwrapped(node);
  return n.kind === 'literal' && n.type === 'null';
}

function isTimestampString(node: OssieNode): boolean {
  const n = unwrapped(node);
  return n.kind === 'literal' && n.type === 'string' && (hasTimeZone(n.value) || /\d:\d/.test(n.value));
}

function datePartWord(node: Call): string|undefined {
  const arg = node.args[0];
  if (arg?.kind === 'literal' && arg.type === 'string') return arg.value;
  const ref = arg ? ossieDatePart(node) : undefined;
  return ref?.kind === 'reference' ? ref.parts[0].name : undefined;
}

type TypeCache = WeakMap<OssieNode, string|undefined>;
type AggExpander = OssieTranslateOptions['expandAgg'];

const MIN_INT64 = -(1n << 63n);
const MAX_INT64 = (1n << 63n) - 1n;

// Signed INT64 value of a plain integer literal (with optional parentheses and
// unary + or -), or undefined otherwise.
function exactIntegerLiteral(node: OssieNode): bigint|undefined {
  let neg = false;
  let cur = node;
  for (;;) {
    if (cur.kind === 'parenthesized') cur = cur.inner;
    else if (cur.kind === 'unary') {
      if (cur.op === '-') neg = !neg;
      cur = cur.operand;
    } else break;
  }
  if (cur.kind !== 'literal' || cur.type !== 'number' || !/^\d+$/.test(cur.text)) return undefined;
  const v = neg ? -BigInt(cur.text) : BigInt(cur.text);
  return v >= MIN_INT64 && v <= MAX_INT64 ? v : undefined;
}

function combinedType(
    nodes: readonly OssieNode[], target: OssieTarget, cache: TypeCache,
    expandAgg?: AggExpander, firstOnly = false): string|undefined {
  let hasTimestamp = false;
  let uniform: 'DATE'|'STRING'|'BOOL'|null|undefined = undefined;
  for (let i = 0; i < nodes.length; i++) {
    const t = visibleType(nodes[i], target, cache, expandAgg);
    if (target === 'BIGQUERY' && t === 'TIME') return 'TIME';
    if (t === 'TIMESTAMP') hasTimestamp = true;
    if (hasTimestamp || (firstOnly && i > 0) || isNullLiteral(nodes[i])) continue;
    const tracked = t === 'BOOL' || (target === 'SPANNER' && (t === 'DATE' || t === 'STRING'));
    if (tracked) uniform = uniform === undefined || uniform === t ? t : null;
    else uniform = null;
  }
  return hasTimestamp ? 'TIMESTAMP' : uniform ?? undefined;
}

function spannerDateArgIsTimestamp(
    name: 'DATE_TRUNC'|'DATEADD', part: string, date: OssieNode, cache: TypeCache): boolean {
  if (SHORT_PARTS.has(part)) return true;
  const type = visibleType(date, 'SPANNER', cache);
  return type === 'TIMESTAMP' || (type === 'STRING' &&
      (isTimestampString(date) || (name === 'DATE_TRUNC' && unwrapped(date).kind !== 'literal')));
}

function expandedAgg(n: Call, expandAgg?: AggExpander): {sql: string; tree: OssieNode}|undefined {
  if (!expandAgg || n.star || n.distinct || n.args.length !== 1 || n.filter || n.over || n.withinGroup) return undefined;
  const [arg] = n.args;
  const resolved = arg.kind === 'reference' && arg.parts.length === 2 ? expandAgg(arg.parts[0], arg.parts[1]) : undefined;
  const parsed = resolved ? parseOssie(resolved.sql) : undefined;
  return parsed && !('error' in parsed) ? {sql: resolved!.sql, tree: parsed.tree} : undefined;
}

// Target type `node` visibly has (or undefined), memoized per translator.
function visibleType(
    node: OssieNode, target: OssieTarget, cache: TypeCache,
    expandAgg?: AggExpander): string|undefined {
  const n = unwrapped(node);
  if (cache.has(n)) return cache.get(n);
  const type = computeVisibleType(n, target, cache, expandAgg);
  cache.set(n, type);
  return type;
}

function computeVisibleType(
    n: OssieNode, target: OssieTarget, cache: TypeCache,
    expandAgg?: AggExpander): string|undefined {
  switch (n.kind) {
    case 'literal':
      return n.type === 'string' ? 'STRING' : n.type === 'boolean' ? 'BOOL' :
          n.type === 'number' ? numberLiteralType(n.text, target) : undefined;
    case 'unary': {
      if (isMinInt64Unary(n)) return 'INT64';
      const t = visibleType(n.operand, target, cache, expandAgg);
      return t && NUMBER_TYPES.has(t) ? t : undefined;
    }
    case 'comparison':
    case 'between':
    case 'inList':
    case 'like':
    case 'isNull':
    case 'isDistinctFrom':
    case 'not':
    case 'and':
    case 'or':
      return 'BOOL';
    case 'typedLiteral':
      if (target === 'SPANNER' && (n.type === 'TIMESTAMP_NTZ' || n.type === 'TIME')) return undefined;
      return n.type === 'TIMESTAMP_NTZ' ? 'DATETIME' : n.type;
    case 'currentDatetime':
      if (target === 'SPANNER' && n.name === 'CURRENT_TIME') return undefined;
      return n.name.slice('CURRENT_'.length);
    case 'cast': {
      const upper = upperAscii(n.type.name.name);
      if (target === 'SPANNER' && (upper === 'TIME' || upper === 'TIMESTAMP_NTZ')) return undefined;
      const named = CAST_TYPES[upper];
      return target === 'BIGQUERY' && named === 'NUMERIC' && n.type.params.length ?
          decimal(n.type.params) : named;
    }
    case 'additive':
      return target === 'SPANNER' && n.op === '||' ? 'STRING' : undefined;
    case 'case':
      return combinedType(
          [...n.whens.map(w => w.result), ...n.else ? [n.else] : []], target, cache, expandAgg);
    case 'functionCall': {
      const name = n.name.quoted ? '' : upperAscii(n.name.name);
      const date = name === 'DATE_TRUNC' ? n.args[1] : name === 'DATEADD' ? n.args[2] : undefined;
      if (date) {
        if (target === 'SPANNER') {
          const word = datePartWord(n);
          const mapped = word ? PARTS[name]?.[upperAscii(word)] : undefined;
          if (mapped) return spannerDateArgIsTimestamp(name as 'DATE_TRUNC'|'DATEADD', mapped, date, cache) ? 'TIMESTAMP' : 'DATE';
        }
        return visibleType(date, target, cache, expandAgg);
      }
      if ((name === 'MIN' || name === 'MAX') && n.args.length === 1) {
        const argType = visibleType(n.args[0], target, cache, expandAgg);
        if (target === 'SPANNER' || argType === 'TIME') return argType;
      }
      if (target === 'BIGQUERY') {
        const agg = name === 'AGG' ? expandedAgg(n, expandAgg) : undefined;
        if (agg && visibleType(agg.tree, 'BIGQUERY', new WeakMap()) === 'TIME') return 'TIME';
        if (PERCENTILES.has(name)) {
          const val = name.startsWith('PERCENTILE_') ? n.withinGroup?.[0]?.expr : n.args[0];
          if (val && visibleType(val, 'BIGQUERY', cache, expandAgg) === 'TIME') return 'TIME';
        }
        if (n.args.length >= 1) {
          if ((name === 'FIRST_VALUE' || name === 'LAST_VALUE' || name === 'NTH_VALUE') &&
              visibleType(n.args[0], 'BIGQUERY', cache, expandAgg) === 'TIME') {
            return 'TIME';
          }
          if ((name === 'LAG' || name === 'LEAD') &&
              (visibleType(n.args[0], 'BIGQUERY', cache, expandAgg) === 'TIME' ||
               (n.args[2] !== undefined && visibleType(n.args[2], 'BIGQUERY', cache, expandAgg) === 'TIME'))) {
            return 'TIME';
          }
        }
      }
      if (RESULT_TYPES[name]) return RESULT_TYPES[name];
      if (BOOL_FUNCTIONS.has(name)) return 'BOOL';
      if (target === 'SPANNER' && STRING_FUNCTIONS.has(name)) return 'STRING';
      const given = stampedPositions(name, n.args.length).map(i => n.args[i]);
      return combinedType(given, target, cache, expandAgg, name === 'NULLIF');
    }
    default:
      return undefined;
  }
}

// Ossie's core format tokens, longest first, with BigQuery's format element
// for each.
const FORMAT_TOKENS: [string, string][] = [
  ['MONTH', '%B'], ['YYYY', '%Y'], ['HH24', '%H'], ['HH12', '%I'], ['MON', '%b'], ['DAY', '%A'], ['YY', '%y'],
  ['MM', '%m'], ['DD', '%d'], ['DY', '%a'], ['HH', '%I'], ['MI', '%M'], ['SS', '%S'], ['AM', '%p'], ['PM', '%p'],
];

// `format`, an Ossie format, as a BigQuery format, or the part of it that is
// not a core token, as `{word}`. Each core token, in any letter case, becomes
// its element, the longest token first. Text in double quotes is literal
// text, and so is any character other than a letter. BigQuery copies both,
// with each `%` doubled. A letter that starts no core token, such as the I of
// IYYY, starts the word, and so does a double quote that the format does not
// close.
function bigQueryFormat(format: string): string|{word: string} {
  let out = '';
  for (let i = 0; i < format.length;) {
    const token = FORMAT_TOKENS.find(([t]) => upperAscii(format.slice(i, i + t.length)) === t);
    const end = format[i] === '"' ? format.indexOf('"', i + 1) : i + 1;
    if (!token && (end < 0 || /\p{L}/u.test(format[i]))) return {word: /^("|\p{L}[\p{L}\d]*)/u.exec(format.slice(i))![1]};
    out += token ? token[1] : format.slice(format[i] === '"' ? i + 1 : i, end).replaceAll('%', '%%');
    i = token ? i + token[0].length : format[i] === '"' ? end + 1 : end;
  }
  return out;
}

// `value` as a BigQuery string literal.
function stringLiteral(value: string): string {
  return `'${value.replace(/[\\']/g, '\\$&').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}'`;
}

// The names a reference writes in backticks, in any letter case, besides those
// quoteIdentifier quotes. kcmd's SQL reader cannot read them bare, such as
// `date` before a dot, or BigQuery reads them bare as something else: niladic
// datetime functions (`current_date`, `current_datetime`, `current_time`,
// `current_timestamp`), and `match_recognize` as a keyword.
const MISREAD = new Set([
  'ALTER', 'APPROXIMATE', 'BOTH', 'CONNECT_BY_ROOT', 'CURRENT_DATE', 'CURRENT_DATETIME', 'CURRENT_TIME',
  'CURRENT_TIMESTAMP', 'DATE', 'DATETIME', 'DELETE', 'DROP', 'INSERT', 'LAMBDA', 'LEADING', 'MATCH_RECOGNIZE',
  'MINUS', 'SAFE_CAST', 'TIMESTAMP', 'TRAILING',
]);

// --- Constants ------------------------------------------------------------------

// Exact base-10 value `unscaled * 10^(-scale)` (`scale >= 0`, stripped of
// trailing fractional zeros) for exact decimal constant folding.
interface Decimal {
  readonly unscaled: bigint;
  readonly scale: number;
}
const MAX_DEC_SCALE = 100;
type EvalValue =
  | {readonly kind: 'int'; readonly value: Decimal|null}
  | {readonly kind: 'dec'; readonly value: Decimal|null}
  | {readonly kind: 'approx'; readonly value: number|null}
  | {readonly kind: 'bool'; readonly value: boolean|null}
  | {readonly kind: 'null'; readonly value: null};
type Call = Extract<OssieNode, {kind: 'functionCall'}>;
type Cast = Extract<OssieNode, {kind: 'cast'}>;

const INT_NULL: EvalValue = {kind: 'int', value: null};
const DEC_NULL: EvalValue = {kind: 'dec', value: null};
const APPROX_NULL: EvalValue = {kind: 'approx', value: null};
const BOOL_NULL: EvalValue = {kind: 'bool', value: null};
const UNTYPED_NULL: EvalValue = {kind: 'null', value: null};

const isDecimal = (v: unknown): v is Decimal => typeof v === 'object' && v !== null;
const isExactVal = (v: EvalValue): v is Extract<EvalValue, {kind: 'int'|'dec'}> =>
    v.kind === 'int' || v.kind === 'dec';
const isNumVal = (v: EvalValue): v is Extract<EvalValue, {kind: 'int'|'dec'|'approx'}> =>
    v.kind === 'int' || v.kind === 'dec' || v.kind === 'approx';
const nullOf = (kind: EvalValue['kind']): EvalValue =>
    kind === 'int' ? INT_NULL : kind === 'dec' ? DEC_NULL : kind === 'approx' ? APPROX_NULL :
    kind === 'bool' ? BOOL_NULL : UNTYPED_NULL;
const toNum = (v: Decimal|number): number => typeof v === 'number' ? v : Number(decimalSql(v));

const approxVal = (value: number): EvalValue|undefined =>
    Number.isFinite(value) ? {kind: 'approx', value} : undefined;
const boolVal = (value: boolean): EvalValue => ({kind: 'bool', value});

function dec(unscaled: bigint, scale: number): Decimal {
  if (unscaled === 0n) return {unscaled: 0n, scale: 0};
  while (scale > 0 && unscaled % 10n === 0n) { unscaled /= 10n; scale--; }
  return {unscaled, scale};
}

function cappedDec(unscaled: bigint, scale: number): Decimal|undefined {
  const d = dec(unscaled, scale);
  return d.scale <= MAX_DEC_SCALE &&
      (d.unscaled < 0n ? -d.unscaled : d.unscaled).toString().length <= 200 ?
      d :
      undefined;
}

function decimalSql(d: Decimal): string {
  if (d.unscaled === 0n) return '0';
  const neg = d.unscaled < 0n;
  const s = (neg ? -d.unscaled : d.unscaled).toString();
  if (d.scale === 0) return `${neg ? '-' : ''}${s}`;
  if (s.length <= d.scale) return `${neg ? '-' : ''}0.${s.padStart(d.scale, '0')}`;
  return `${neg ? '-' : ''}${s.slice(0, s.length - d.scale)}.${s.slice(s.length - d.scale)}`;
}

function decIntDigits(d: Decimal): number {
  if (d.unscaled === 0n) return 0;
  const absLen = (d.unscaled < 0n ? -d.unscaled : d.unscaled).toString().length;
  return Math.max(0, absLen - d.scale);
}

function parseDecimal(text: string): Decimal|number {
  const m = /^([-+]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!m || !(m[2] || m[3])) return Number(text);
  const frac = (m[3] ?? '').replace(/0+$/, '');
  const rawDigits = `${m[2]}${frac}`.replace(/^0+/, '');
  if (!rawDigits) return {unscaled: 0n, scale: 0};
  const digits = rawDigits.replace(/0+$/, '');
  const exp = Number(m[4] ?? 0) - frac.length + (rawDigits.length - digits.length);
  if (!Number.isSafeInteger(exp) || -exp > MAX_DEC_SCALE || digits.length + Math.max(0, exp) > 200) {
    return Number(text);
  }
  const mag = exp >= 0 ? BigInt(digits) * (10n ** BigInt(exp)) : BigInt(digits);
  return dec(m[1] === '-' ? -mag : mag, exp >= 0 ? 0 : -exp);
}

function alignDec(a: Decimal, b: Decimal): [bigint, bigint, number] {
  const s = Math.max(a.scale, b.scale);
  return [a.unscaled * (10n ** BigInt(s - a.scale)), b.unscaled * (10n ** BigInt(s - b.scale)), s];
}

function cmpDec(a: Decimal, b: Decimal): number {
  const [av, bv] = alignDec(a, b);
  return av < bv ? -1 : av > bv ? 1 : 0;
}

const F64_BUF = new ArrayBuffer(8);
const F64_VIEW = new DataView(F64_BUF);

// Decomposes a finite non-zero IEEE 754 binary64 `f` into sign, 53-bit
// significand, and binary exponent (`|f| = mant * 2^exp2`).
function decomposeFloat(f: number): {neg: boolean; mant: bigint; exp2: number} {
  F64_VIEW.setFloat64(0, Math.abs(f), false);
  const bits = F64_VIEW.getBigUint64(0, false);
  const rawExp = Number((bits >> 52n) & 0x7ffn);
  const rawMant = bits & 0xfffffffffffffn;
  return {
    neg: f < 0,
    mant: rawExp === 0 ? rawMant : (1n << 52n) | rawMant,
    exp2: rawExp === 0 ? -1074 : rawExp - 1075,
  };
}

// Exact decimal value of a finite IEEE 754 binary64 `f` (at most 309 integer
// digits or 1074 fractional digits, in canonical scale form).
function floatToExactDec(f: number): Decimal {
  if (f === 0) return {unscaled: 0n, scale: 0};
  let {neg, mant, exp2} = decomposeFloat(f);
  if (exp2 >= 0) {
    const mag = mant << BigInt(exp2);
    return {unscaled: neg ? -mag : mag, scale: 0};
  }
  let k = -exp2;
  while (k > 0 && (mant & 1n) === 0n) { mant >>= 1n; k--; }
  const mag = mant * (5n ** BigInt(k));
  return {unscaled: neg ? -mag : mag, scale: k};
}

// Exact algebraic comparison of `d` against finite IEEE 754 binary64 `f`
// (SQL:2003 8.2 GR 2): returns -1, 0, or 1 without float rounding.
function cmpDecimalFloat(d: Decimal, f: number): number {
  if (f === 0) return d.unscaled < 0n ? -1 : d.unscaled > 0n ? 1 : 0;
  if (d.unscaled === 0n) return f > 0 ? -1 : 1;
  if ((d.unscaled < 0n) !== (f < 0)) return d.unscaled < 0n ? -1 : 1;
  const sign = f < 0 ? -1 : 1;
  const mag = d.unscaled < 0n ? -d.unscaled : d.unscaled;
  const {mant, exp2} = decomposeFloat(f);
  const pow10 = 10n ** BigInt(d.scale);
  const [lhs, rhs] = exp2 >= 0 ?
      [mag, (mant << BigInt(exp2)) * pow10] :
      [mag << BigInt(-exp2), mant * pow10];
  return lhs < rhs ? -sign : lhs > rhs ? sign : 0;
}

function cmpNumeric(
    a: Extract<EvalValue, {kind: 'int'|'dec'|'approx'}>,
    b: Extract<EvalValue, {kind: 'int'|'dec'|'approx'}>): number {
  if (isExactVal(a) && isExactVal(b)) return cmpDec(a.value!, b.value!);
  if (a.kind === 'approx' && b.kind === 'approx') {
    return a.value! < b.value! ? -1 : a.value! > b.value! ? 1 : 0;
  }
  return isExactVal(a) && b.kind === 'approx' ?
      cmpDecimalFloat(a.value!, b.value!) :
      -cmpDecimalFloat(b.value as Decimal, a.value as number);
}

function equalVal(a: EvalValue, b: EvalValue): boolean|undefined {
  if (isNumVal(a) && isNumVal(b)) return cmpNumeric(a, b) === 0;
  if (a.kind === 'bool' && b.kind === 'bool') return a.value === b.value;
  return undefined;
}

function divDec(a: Decimal, b: Decimal): Decimal|undefined {
  if (b.unscaled === 0n) return undefined;
  let [num, den] = alignDec(a, b);
  if (den < 0n) [num, den] = [-num, -den];
  let x = num < 0n ? -num : num, y = den;
  while (y !== 0n) [x, y] = [y, x % y];
  num /= x; den /= x;
  let d = den, c2 = 0, c5 = 0;
  while (d % 2n === 0n) { d /= 2n; c2++; }
  while (d % 5n === 0n) { d /= 5n; c5++; }
  const s = Math.max(c2, c5);
  if (d !== 1n || s > MAX_DEC_SCALE) return undefined;
  return cappedDec(num * (2n ** BigInt(s - c2)) * (5n ** BigInt(s - c5)), s);
}

// Exact rounding (half away from zero) or truncation of `x` to `places`
// decimal places, for any INT64 `places` (callers enforce output size caps).
function scaleExact(x: Decimal, places: bigint, round: boolean): Decimal {
  if (x.unscaled === 0n || places >= BigInt(x.scale)) return x;
  if (places < 0n && -places > BigInt(decIntDigits(x))) return {unscaled: 0n, scale: 0};
  const shift = BigInt(x.scale) - places;
  const step = 10n ** shift;
  let q = x.unscaled / step;
  if (round) {
    const rem = x.unscaled % step;
    if ((rem < 0n ? -rem : rem) * 2n >= step) q += x.unscaled < 0n ? -1n : 1n;
  }
  return places >= 0n ? dec(q, Number(places)) : dec(q * (10n ** -places), 0);
}

function intBoundDec(x: Decimal, dir: 'floor'|'ceil'): Decimal {
  if (x.scale === 0) return x;
  const step = 10n ** BigInt(x.scale);
  let q = x.unscaled / step;
  const r = x.unscaled % step;
  if (dir === 'floor' && r < 0n) q -= 1n;
  if (dir === 'ceil' && r > 0n) q += 1n;
  return {unscaled: q, scale: 0};
}

// The float-fallback operations `computed` evaluates on approximate numbers.
// POWER, %, ROUND, TRUNC, and TRUNCATE are handled explicitly in `computed`.
const NUMBER_OPERATIONS: Record<string, (...v: number[]) => number> = {
  '+': (a, b) => a + b, '-': (a, b) => a - b, '*': (a, b) => a * b, '/': (a, b) => a / b,
  ABS: Math.abs, FLOOR: Math.floor, CEIL: Math.ceil, CEILING: Math.ceil, GREATEST: Math.max, LEAST: Math.min,
};

// The comparisons `evalConstant` computes, by operator.
const COMPARED: Record<string, (a: number, b: number) => boolean> = {
  '=': (a, b) => a === b, '<>': (a, b) => a !== b, '<': (a, b) => a < b, '<=': (a, b) => a <= b,
  '>': (a, b) => a > b, '>=': (a, b) => a >= b,
};

// Whether `node` has no column references, aggregates, or window functions
// (as required for BigQuery's 3rd argument to LAG/LEAD; CURRENT_DATE,
// CURRENT_TIME, and CURRENT_TIMESTAMP are STABLE constants in BigQuery).
function isConstantExpr(node: OssieNode): boolean {
  switch (node.kind) {
    case 'reference': return false;
    case 'literal': case 'typedLiteral': case 'currentDatetime': return true;
    case 'parenthesized': return isConstantExpr(node.inner);
    case 'unary': case 'isNull': case 'not': case 'cast': case 'extract': return isConstantExpr(node.operand);
    case 'multiplicative': case 'additive': case 'comparison': case 'isDistinctFrom': case 'and': case 'or':
      return isConstantExpr(node.left) && isConstantExpr(node.right);
    case 'between': return isConstantExpr(node.operand) && isConstantExpr(node.low) && isConstantExpr(node.high);
    case 'inList': return isConstantExpr(node.operand) && node.list.every(isConstantExpr);
    case 'like': return isConstantExpr(node.operand) && isConstantExpr(node.pattern);
    case 'position': return isConstantExpr(node.substring) && isConstantExpr(node.string);
    case 'case':
      return (!node.operand || isConstantExpr(node.operand)) && (!node.else || isConstantExpr(node.else)) &&
          node.whens.every(w => isConstantExpr(w.condition) && isConstantExpr(w.result));
    case 'functionCall': {
      if (node.name.quoted || node.star || node.over || node.filter || node.withinGroup) return false;
      const name = upperAscii(node.name.name);
      if (!arity(name) || AGGREGATES.has(name) || WINDOW_FUNCTIONS.has(name) || name === 'AGG') return false;
      const partArg = PARTS[name] ? ossieDatePart(node) : undefined;
      return node.args.every(a => a === partArg || isConstantExpr(a));
    }
    default: return node satisfies never;
  }
}

// Evaluates `node` from constants alone in a single typed pass, keeping exact
// decimals for exact literals and operations while treating exponent literals
// (`[eE]`), FLOAT/DOUBLE casts, and POWER as approximate FLOAT64 (SQL:2003
// 5.3 SR 20-21, 6.12, 6.27 SR 15, 8.2 GR 2, 9.3 SR 3d). NULL values retain
// their SQL type kind. Values past exact caps or invalid casts return
// undefined rather than rounding silently.
function evalConstant(node: OssieNode): EvalValue|undefined {
  switch (node.kind) {
    case 'literal': {
      if (node.type !== 'number') {
        return node.type === 'null' ? UNTYPED_NULL :
            node.type === 'boolean' ? boolVal(node.value.toUpperCase() === 'TRUE') : undefined;
      }
      if (/[eE]/.test(node.text)) {
        const n = Number(node.text);
        return !Number.isFinite(n) || (n === 0 && /[1-9]/.test(node.text.split(/[eE]/)[0])) ?
            undefined :
            {kind: 'approx', value: n};
      }
      const d = parseDecimal(node.text);
      return isDecimal(d) ? {kind: /^\d+$/.test(node.text) ? 'int' : 'dec', value: d} : undefined;
    }
    case 'parenthesized': return evalConstant(node.inner);
    case 'unary': {
      const x = evalConstant(node.operand);
      if (!x || x.kind === 'bool') return undefined;
      if (x.value === null) return x;
      if (node.op === '+') return x;
      return x.kind === 'approx' ?
          approxVal(-x.value) :
          {kind: x.kind, value: {unscaled: -x.value.unscaled, scale: x.value.scale}};
    }
    case 'additive': case 'multiplicative': return computed(node.op, [node.left, node.right].map(evalConstant));
    case 'comparison': {
      const [a, b] = [evalConstant(node.left), evalConstant(node.right)];
      if (!a || !b) return undefined;
      const combined = combineBranchKind([a, b]);
      if (!combined || (combined === 'bool' && node.op !== '=' && node.op !== '<>')) return undefined;
      if (a.value === null || b.value === null) return BOOL_NULL;
      return combined === 'bool' ?
          boolVal((a.value === b.value) === (node.op === '=')) :
          boolVal(COMPARED[node.op](
              cmpNumeric(
                  a as Extract<EvalValue, {kind: 'int'|'dec'|'approx'}>,
                  b as Extract<EvalValue, {kind: 'int'|'dec'|'approx'}>),
              0));
    }
    case 'isNull': {
      const x = evalConstant(node.operand);
      return x === undefined ? undefined : boolVal((x.value === null) !== node.not);
    }
    case 'not': {
      const x = evalConstant(node.operand);
      if (!x || isNumVal(x)) return undefined;
      return x.value === null ? BOOL_NULL : boolVal(!x.value);
    }
    case 'and': case 'or': {
      const [a, b] = [evalConstant(node.left), evalConstant(node.right)];
      if (!a || !b || isNumVal(a) || isNumVal(b)) return undefined;
      const decides = node.kind === 'or';
      return a.value === decides || b.value === decides ? boolVal(decides) :
          a.value === null || b.value === null ? BOOL_NULL : boolVal(!decides);
    }
    case 'case': return chosen(node);
    case 'cast': return castConstant(node);
    case 'functionCall': return calledConstant(node);
    default: return undefined;
  }
}

function exactComputed(name: string, v: readonly Decimal[]): Decimal|undefined {
  switch (name) {
    case '+': case '-': {
      const [a, b, s] = alignDec(v[0], v[1]);
      return cappedDec(name === '+' ? a + b : a - b, s);
    }
    case '*': {
      if (v[0].scale + v[1].scale > MAX_DEC_SCALE) return undefined;
      return cappedDec(v[0].unscaled * v[1].unscaled, v[0].scale + v[1].scale);
    }
    case '/': return divDec(v[0], v[1]);
    case 'ABS': return {unscaled: v[0].unscaled < 0n ? -v[0].unscaled : v[0].unscaled, scale: v[0].scale};
    case 'FLOOR': return intBoundDec(v[0], 'floor');
    case 'CEIL': case 'CEILING': return intBoundDec(v[0], 'ceil');
    case 'GREATEST': return v.reduce((a, b) => cmpDec(a, b) >= 0 ? a : b);
    case 'LEAST': return v.reduce((a, b) => cmpDec(a, b) <= 0 ? a : b);
    default: return undefined;
  }
}

function computed(name: string, values: readonly (EvalValue|undefined)[]): EvalValue|undefined {
  if (values.some(v => v === undefined || v.kind === 'bool')) return undefined;
  const ops = values as Array<Extract<EvalValue, {kind: 'int'|'dec'|'approx'|'null'}>>;
  if (name === 'POWER') {
    if (ops[0].value === null || ops[1].value === null) return APPROX_NULL;
    const [a, b] = [toNum(ops[0].value), toNum(ops[1].value)];
    if (!Number.isFinite(a) || !Number.isFinite(b)) return undefined;
    const res = Math.pow(a, b);
    const nonZeroBase = isExactVal(ops[0]) ? ops[0].value.unscaled !== 0n : ops[0].value !== 0;
    return !Number.isFinite(res) || (res === 0 && nonZeroBase) ? undefined : {kind: 'approx', value: res};
  }
  if (name === 'ROUND' || name === 'TRUNC' || name === 'TRUNCATE') {
    let scaleBig = 0n;
    if (ops.length === 2) {
      if (ops[1].kind === 'dec' || ops[1].kind === 'approx') return undefined;
      if (ops[1].value !== null) {
        if (ops[1].value.scale !== 0 || ops[1].value.unscaled < MIN_INT64 || ops[1].value.unscaled > MAX_INT64) {
          return undefined;
        }
        scaleBig = ops[1].value.unscaled;
      }
    }
    if (ops[0].value === null || (ops.length === 2 && ops[1].value === null)) {
      return ops[0].kind === 'approx' ? APPROX_NULL : ops[0].kind === 'null' ? UNTYPED_NULL : DEC_NULL;
    }
    if (isExactVal(ops[0])) {
      const scaled = scaleExact(ops[0].value, scaleBig, name === 'ROUND');
      const d = cappedDec(scaled.unscaled, scaled.scale);
      return d ? {kind: 'dec', value: d} : undefined;
    }
    const exact = floatToExactDec(ops[0].value);
    if (scaleBig >= BigInt(exact.scale)) return ops[0];
    return approxVal(Number(decimalSql(scaleExact(exact, scaleBig, name === 'ROUND'))));
  }
  if (name === '%') {
    if (ops.some(v => v.kind === 'approx')) return undefined;
    const resKind: EvalValue['kind'] = ops.some(v => v.kind === 'dec') ? 'dec' :
        ops.some(v => v.kind === 'int') ? 'int' : 'null';
    if (ops[0].value === null || ops[1].value === null) return nullOf(resKind);
    const [aVal, bVal] = [ops[0].value as Decimal, ops[1].value as Decimal];
    if (bVal.unscaled === 0n) return undefined;
    const [a, b, s] = alignDec(aVal, bVal);
    const d = cappedDec(a % b, s);
    return d ? {kind: resKind as 'int'|'dec', value: d} : undefined;
  }
  if (!NUMBER_OPERATIONS[name]) return undefined;
  const isApprox = ops.some(v => v.kind === 'approx');
  const exactKind: 'int'|'dec' =
      name === '/' || name === 'FLOOR' || name === 'CEIL' || name === 'CEILING' || ops.some(v => v.kind === 'dec') ?
          'dec' :
          'int';
  if (ops.some(v => v.value === null)) {
    return isApprox ? APPROX_NULL : ops.some(isExactVal) ? nullOf(exactKind) : UNTYPED_NULL;
  }
  if (!isApprox) {
    const d = exactComputed(name, ops.map(v => v.value as Decimal));
    return d ? {kind: exactKind, value: d} : undefined;
  }
  const args = ops.map(v => toNum(v.value!));
  if (args.some(a => !Number.isFinite(a))) return undefined;
  return approxVal(NUMBER_OPERATIONS[name](...args));
}

// SQL:2003 9.3 SR 3c-d (SQL:2011 9.5 SR 3c-d): combines result branch types
// of CASE, IF/IFF, and COALESCE. Returns undefined on incompatible mixes.
function combineBranchKind(branches: readonly EvalValue[]): EvalValue['kind']|undefined {
  let kind: EvalValue['kind'] = 'null';
  for (const b of branches) {
    if (b.kind === 'null') continue;
    if (b.kind === 'bool') {
      if (kind !== 'null' && kind !== 'bool') return undefined;
      kind = 'bool';
    } else {
      if (kind === 'bool') return undefined;
      if (b.kind === 'approx') kind = 'approx';
      else if (b.kind === 'dec' && kind !== 'approx') kind = 'dec';
      else if (kind === 'null') kind = 'int';
    }
  }
  return kind;
}

function coerceBranch(picked: EvalValue, target: EvalValue['kind']): EvalValue|undefined {
  if (picked.value === null) return nullOf(target);
  if (target === 'bool' || target === 'int') return picked;
  if (target === 'dec') return {kind: 'dec', value: picked.value as Decimal};
  return picked.kind === 'approx' ? picked : approxVal(toNum(picked.value as Decimal));
}

function chosen(node: Extract<OssieNode, {kind: 'case'}>): EvalValue|undefined {
  const operand = node.operand ? evalConstant(node.operand) : boolVal(true);
  const whens = node.whens.map(w => [evalConstant(w.condition), evalConstant(w.result)]);
  const otherwise = node.else ? evalConstant(node.else) : UNTYPED_NULL;
  if (!operand || !otherwise || whens.flat().includes(undefined)) return undefined;
  const pairs = whens as Array<[EvalValue, EvalValue]>;
  const target = combineBranchKind([...pairs.map(([, r]) => r), otherwise]);
  if (!target) return undefined;
  if (node.operand && !combineBranchKind([operand, ...pairs.map(([c]) => c)])) return undefined;
  let picked: EvalValue = otherwise;
  let matched = false;
  for (const [c, r] of pairs) {
    if (!node.operand) {
      if (isNumVal(c)) return undefined;
      if (!matched && c.value === true) { picked = r; matched = true; }
    } else if (!matched && operand.value !== null && c.value !== null) {
      const eq = equalVal(c, operand);
      if (eq === undefined) return undefined;
      if (eq) { picked = r; matched = true; }
    }
  }
  return coerceBranch(picked, target);
}

function castConstant(node: Cast): EvalValue|undefined {
  if (node.type.name.quoted) return undefined;
  const upper = upperAscii(node.type.name.name);
  const params = node.type.params;
  const x = evalConstant(node.operand);
  if (!x) return undefined;
  switch (upper) {
    case 'INTEGER': case 'INT': case 'BIGINT': {
      if (params.length > 0) return undefined;
      if (x.value === null) return INT_NULL;
      if (!isNumVal(x)) return undefined;
      const d = isExactVal(x) ? x.value : floatToExactDec(x.value);
      const scaled = scaleExact(d, 0n, true);
      return scaled.scale === 0 && scaled.unscaled >= MIN_INT64 && scaled.unscaled <= MAX_INT64 ?
          {kind: 'int', value: scaled} :
          undefined;
    }
    case 'DECIMAL': case 'NUMERIC': {
      if (params.length > 2 || params.some(n => !/^\d+$/.test(n))) return undefined;
      if (params.length > 0 && (node.try || !decimal(params))) return undefined;
      if (x.value === null) return DEC_NULL;
      if (!isNumVal(x)) return undefined;
      const places = Number(params[1] ?? '0');
      const maxIntDigits = params.length > 0 ? Number(params[0]) - places : 29;
      const d = isExactVal(x) ? x.value : floatToExactDec(x.value);
      const scaled = scaleExact(d, BigInt(places), true);
      if (decIntDigits(scaled) > maxIntDigits) return undefined;
      const res = cappedDec(scaled.unscaled, scaled.scale);
      return res ? {kind: 'dec', value: res} : undefined;
    }
    case 'FLOAT': case 'DOUBLE': {
      if (params.length > 0) return undefined;
      if (x.value === null) return APPROX_NULL;
      return isNumVal(x) ? approxVal(toNum(x.value)) : undefined;
    }
    case 'BOOLEAN': {
      if (params.length > 0) return undefined;
      if (x.value === null) return BOOL_NULL;
      return x.kind === 'bool' ? x : undefined;
    }
    default: return undefined;
  }
}

function calledConstant(node: Call): EvalValue|undefined {
  const name = upperAscii(node.name.name);
  const [fewest, most] = arity(name) ?? [1, 0];
  if (node.name.quoted || node.over || node.filter || node.distinct || node.star ||
      node.args.length < fewest || node.args.length > most) return undefined;
  const raw = node.args.map(evalConstant);
  if (raw.includes(undefined)) return undefined;
  const values = raw as EvalValue[];
  if (name === 'IF' || name === 'IFF') {
    if (isNumVal(values[0])) return undefined;
    const target = combineBranchKind([values[1], values[2]]);
    return target ? coerceBranch(values[0].value === true ? values[1] : values[2], target) : undefined;
  }
  if (name === 'COALESCE') {
    const target = combineBranchKind(values);
    return target ? coerceBranch(values.find(v => v.value !== null) ?? UNTYPED_NULL, target) : undefined;
  }
  if (name === 'NULLIF') {
    const [a, b] = values;
    if (!combineBranchKind([a, b])) return undefined;
    if (a.value === null || b.value === null) return a;
    const eq = equalVal(a, b);
    if (eq === undefined) return undefined;
    if (!eq) return a;
    return nullOf(a.kind);
  }
  return computed(name, values);
}

// `v` as an SQL number literal: a whole number within INT64's range in full,
// and any other number with at most 15 significant digits, so 0.1 + 0.2 is
// 0.3.
function numberSql(v: number): string {
  return Number.isInteger(v) && Math.abs(v) < 2 ** 63 ? BigInt(v).toString() : String(Number(v.toPrecision(15)));
}

// --- The translator ---------------------------------------------------------------

// Thrown for a construct kcmd does not translate, named for a message.
class Untranslated {
  constructor(readonly construct: string) {}
}

function refuse(construct: string): never {
  throw new Untranslated(construct);
}

function formatPart(p: {name: string; quoted?: boolean}): string {
  return p.quoted || MISREAD.has(upperAscii(p.name)) ? backtick(p.name) : quoteIdentifier(p.name);
}

// If an unquoted non-ASCII identifier folds via SQL:2003 5.2 SR 24/27 to an
// ASCII declared name, emit that ASCII spelling so BigQuery and Spanner find it.
function foldedPart(part: OssieIdentifier, declared: DeclaredNames): {name: string; quoted?: boolean} {
  if (part.quoted) return part;
  const resolved = declaredName(part.name, false, declared, 'upper');
  return resolved !== undefined && lowerAscii(part.name) !== lowerAscii(resolved) ?
      {name: resolved} :
      part;
}

/** Options controlling metric scoping in `ossieToBigQuery` and `ossieToSpanner`. */
export interface OssieTranslateOptions {
  sourceScope?: {
    hasSourceField: boolean;
    shadowedField: (column: string) => string|undefined;
    fields?: DeclaredNames;
  };
  modelScope?: {
    entities: DeclaredNames;
    fieldsOf: (entity: string) => DeclaredNames|undefined;
  };
  expandAgg?: (entityPart: OssieIdentifier, metricPart: OssieIdentifier) =>
      {entity: string; metric: string; sql: string; fields: DeclaredNames}|undefined;
}

function ossieToSql(
    text: string, target: OssieTarget,
    opts: OssieTranslateOptions = {}): {sql: string; reminders: string[]}|{error: string} {
  const parsed = parseOssie(text);
  if ('error' in parsed) {
    return {error: `kcmd does not translate a text that Ossie's grammar does not read: ${parsed.error.message}`};
  }
  try {
    const translator = new Translator(text, opts, undefined, target);
    const sql = translator.out(parsed.tree).sql;
    const read = tokenizeOssie(text);
    const comments = 'error' in read ? [] : read.comments.map(
        c => `/*${(c.line ? ` ${c.body.trim()} ` : c.body).replaceAll('/*', '/ *').replaceAll('*/', '* /')}*/`);
    return {
      sql: [sql, ...comments].join(' '),
      reminders: [...translator.reminders].map(r => reminderText(r, target)),
    };
  } catch (e) {
    if (e instanceof Untranslated) return {error: `kcmd does not translate ${e.construct}`};
    if (isStackOverflow(e)) return {error: 'kcmd does not translate a text that nests this deep'};
    throw e;
  }
}

/**
 * BigQuery's SQL for `text`, an OSSIE_SQL_2026 text, with the reminder of each
 * form it writes whose value can differ from the source's, or the message
 * saying why kcmd does not translate the text. Each comment of the text
 * follows the SQL as a block comment.
 */
export function ossieToBigQuery(
    text: string,
    opts: OssieTranslateOptions = {}): {sql: string; reminders: string[]}|{error: string} {
  return ossieToSql(text, 'BIGQUERY', opts);
}

/**
 * Spanner GoogleSQL for `text`, an OSSIE_SQL_2026 text, with the reminder of
 * each form it writes whose value can differ from the source's, or the message
 * saying why kcmd does not translate the text.
 */
export function ossieToSpanner(
    text: string,
    opts: OssieTranslateOptions = {}): {sql: string; reminders: string[]}|{error: string} {
  return ossieToSql(text, 'SPANNER', opts);
}

// Translates the nodes of one text, `text`.
class Translator {
  // The reminders of the forms the translation writes.
  readonly reminders = new Set<Reminder>();
  // Count of bare entity fields qualified while expanding an entity metric inside AGG.
  private qualifiedFields = 0;
  private readonly typeCache: TypeCache = new WeakMap();
  private readonly argTypeCache: TypeCache = new WeakMap();

  constructor(
      private readonly text: string,
      private readonly opts: OssieTranslateOptions = {},
      private readonly qualifyBare?: {entity: string; fields: DeclaredNames},
      private readonly target: OssieTarget = 'BIGQUERY') {}

  private typeOf(node: OssieNode): string|undefined {
    return visibleType(node, this.target, this.typeCache, this.opts.expandAgg);
  }

  private unseen(node: OssieNode): boolean {
    return this.typeOf(node) === undefined && unwrapped(node).kind !== 'literal';
  }

  private get engine(): string {
    return this.target === 'SPANNER' ? 'Spanner' : 'BigQuery';
  }

  // The text at `span`, for a message.
  private written(span: OssieSpan): string {
    return this.text.slice(span.start, span.end);
  }

  out(node: OssieNode): Out {
    const predicate = (sql: string): Out => ({sql, prec: CMP});
    const not = (n: {not: boolean}) => n.not ? 'NOT ' : '';
    switch (node.kind) {
      case 'reference':
        return this.reference(node);
      case 'literal': {
        if (node.type === 'string') return atom(stringLiteral(node.value));
        if (node.type !== 'number') return atom(node.value);
        const kind = numberLiteralType(node.text, this.target);
        if (kind === 'INT64') return atom(node.text);
        if (kind === 'FLOAT64') return atom(`CAST(${node.text} AS FLOAT64)`);
        if (kind) return atom(`${kind} '${node.text}'`);
        const label = /^\d+$/.test(node.text) ? 'integer' : 'decimal';
        const limit = label === 'integer' ? '38 integer digits' : '38 integer or fractional digits';
        refuse(this.target === 'BIGQUERY' ?
            `${label} literal ${node.text}, which exceeds ${limit} for BigQuery BIGNUMERIC` :
            `${label} literal ${node.text}, which exceeds Spanner's NUMERIC range or scale`);
      }
      case 'typedLiteral':
        if (this.target === 'SPANNER' && (node.type === 'TIMESTAMP_NTZ' || node.type === 'TIME')) {
          refuse(`a ${node.type} literal, ${SPANNER_TYPE_REASONS[node.type]}`);
        }
        if (node.type === 'TIMESTAMP') this.addTimestampReminder();
        if (this.target === 'SPANNER' && node.type === 'TIMESTAMP' && !hasTimeZone(node.value)) {
          return atom(`TIMESTAMP(${stringLiteral(node.value)}, 'UTC')`);
        }
        return atom(`${node.type === 'TIMESTAMP_NTZ' ? 'DATETIME' : node.type} ${stringLiteral(node.value)}`);
      case 'currentDatetime':
        if (this.target === 'SPANNER' && node.name === 'CURRENT_TIME') refuse(`${node.name}, ${SPANNER_LACKS}`);
        if (node.name === 'CURRENT_TIMESTAMP') this.addTimestampReminder();
        if (this.target === 'SPANNER' && node.name === 'CURRENT_DATE') return atom(`CURRENT_DATE('UTC')`);
        return atom(`${node.name}()`);
      case 'parenthesized': {
        // A literal NULL stays bare, so that `typed` finds it.
        const inner = this.out(node.inner);
        return inner.sql === 'NULL' ? inner : atom(`(${inner.sql})`);
      }
      case 'unary': {
        if (isMinInt64Unary(node)) return {sql: '-9223372036854775808', prec: UNARY};
        const x = at(typed(this.out(node.operand), 'INT64'), UNARY);
        // A space keeps `- -x` from starting a comment.
        return {sql: `${node.op}${/^[-+]/.test(x) ? ' ' : ''}${x}`, prec: UNARY};
      }
      case 'multiplicative':
        if (node.op === '%') {
          this.checkMod([node.left, node.right]);
          return atom(`MOD(${this.out(node.left).sql}, ${this.out(node.right).sql})`);
        }
        return this.binary(node.left, node.op, node.right, MUL, 'INT64');
      case 'additive':
        return this.binary(node.left, node.op, node.right, ADD, node.op === '||' ? 'STRING' : 'INT64');
      case 'comparison': {
        // A literal NULL takes the type the other value visibly has.
        const sides = [node.left, node.right];
        const [l, r] = this.stamped(sides, true).map((o, i) =>
            o.sql === 'NULL' ? typed(o, this.typeOf(sides[1 - i]) ?? refuse(`${node.op} on NULL`)) : o);
        return predicate(`${at(l, ADD)} ${node.op} ${at(r, ADD)}`);
      }
      case 'between': {
        const [x, low, high] = this.stamped([node.operand, node.low, node.high], true);
        return predicate(`${at(x, ADD)} ${not(node)}BETWEEN ${at(low, ADD)} AND ${at(high, ADD)}`);
      }
      case 'inList': {
        const [x, ...list] = this.stamped([node.operand, ...node.list], true);
        return predicate(`${at(x, ADD)} ${not(node)}IN (${list.map(o => o.sql).join(', ')})`);
      }
      case 'like': {
        // Escape backslashes in the pattern because Ossie's LIKE has no escape
        // character. ILIKE compares both values in lower case.
        const operand = this.out(node.operand);
        const rawPat = unwrapped(node.pattern);
        const pat = rawPat.kind === 'literal' && rawPat.type === 'string' ?
            atom(stringLiteral(rawPat.value.replaceAll('\\', '\\\\'))) :
            isNullLiteral(node.pattern) ? atom('NULL') :
            atom(`REPLACE(${this.out(node.pattern).sql}, '\\\\', '\\\\\\\\')`);
        const wrap = (o: Out) => node.op === 'ILIKE' ? atom(`LOWER(${o.sql})`) : typed(o, 'STRING');
        const [x, p] = [wrap(operand), wrap(pat)];
        return predicate(`${at(x, ADD)} ${not(node)}LIKE ${at(p, ADD)}`);
      }
      case 'isNull':
        return predicate(`${at(this.out(node.operand), ADD)} IS ${not(node)}NULL`);
      case 'isDistinctFrom': {
        const [l, r] = this.stamped([node.left, node.right], true);
        return predicate(`${at(l, ADD)} IS ${not(node)}DISTINCT FROM ${at(r, ADD)}`);
      }
      case 'not':
        // A predicate after NOT goes in parentheses, so that kcmd's SQL
        // reader reads its columns.
        return {sql: `NOT ${at(typed(this.out(node.operand), 'BOOL'), ADD)}`, prec: NOT};
      case 'and':
      case 'or': {
        const prec = node.kind === 'and' ? AND : OR;
        const [l, r] = [this.out(node.left), this.out(node.right)];
        return {sql: `${at(l, prec)} ${node.kind.toUpperCase()} ${at(r, prec + 1)}`, prec};
      }
      case 'case':
        return this.caseOf(node);
      case 'cast':
        return this.cast(node);
      case 'extract': {
        const what = `EXTRACT with part '${node.field.written}'`;
        const part = EXTRACT_PARTS[upperAscii(node.field.name)] ?? refuse(what);
        this.refuseShortPartOfDate(what, part, [node.operand]);
        this.refuseTimeOperand(what, [node.operand], true, part);
        if (part === 'DAYOFWEEK') {
          return {sql: `MOD(${this.extracted(part, node.operand)} + 5, 7) + 1`, prec: ADD};
        }
        if (PART_REMINDERS[part]) this.reminders.add(PART_REMINDERS[part]);
        return atom(this.extracted(part, node.operand));
      }
      case 'position':
        return atom(`STRPOS(${this.out(node.string).sql}, ${this.out(node.substring).sql})`);
      case 'functionCall':
        return this.call(node);
      default:
        return node satisfies never;
    }
  }

  // `op` of `left` and `right`, an operator BigQuery binds at `prec` from left
  // to right, with a literal NULL cast to `type`.
  private binary(left: OssieNode, op: string, right: OssieNode, prec: number, type: string): Out {
    const [l, r] = [left, right].map(n => typed(this.out(n), type));
    return {sql: `${at(l, prec)} ${op} ${at(r, prec + 1)}`, prec};
  }

  // Translations of `nodes` compared or merged together: casts non-TIMESTAMP
  // values beside a visible TIMESTAMP, and when `compared` beside an unseen
  // column casts a visible DATE (or DATETIME on BigQuery) to DATETIME on
  // BigQuery or UTC TIMESTAMP on Spanner. When `promoteDate` is set
  // (BigQuery DATEDIFF), a visible DATE paired with a visible DATETIME is cast
  // to DATETIME so DATE_TRUNC accepts sub-day parts.
  private stamped(
      nodes: readonly OssieNode[], compared = false,
      promoteDate = false): Out[] {
    const types = nodes.map(n => this.typeOf(n));
    // A literal NULL is no column.
    const unknown = nodes.some(n => this.unseen(n));
    const compareDate = this.target === 'BIGQUERY' && compared && unknown &&
        !types.includes('TIMESTAMP') && types.some(t => t === 'DATE' || t === 'DATETIME');
    if (compareDate) this.reminders.add('BIGQUERY_COMPARE_DATE');
    const to = this.target === 'SPANNER' ?
        (types.includes('TIMESTAMP') || (compared && unknown && types.includes('DATE')) ? 'TIMESTAMP' : undefined) :
        (types.includes('TIMESTAMP') ? 'TIMESTAMP' :
            compareDate || (promoteDate && types.includes('DATE') && types.includes('DATETIME')) ?
            'DATETIME' : undefined);
    const asDate = this.target === 'SPANNER' && to === 'TIMESTAMP' && !types.includes('TIMESTAMP');
    return nodes.map((n, i) => {
      if (!to || types[i] === to) return this.out(n);
      if (this.target !== 'SPANNER') {
        if (types[i] === 'TIME') {
          refuse(`a TIME beside a ${to}, since BigQuery cannot cast TIME to ${to}`);
        }
        return atom(`CAST(${this.out(n).sql} AS ${to})`);
      }
      if (asDate && this.unseen(n)) {
        this.reminders.add('SPANNER_COMPARE_DATE');
        return atom(`TIMESTAMP(${this.out(n).sql}, 'UTC')`);
      }
      return atom(this.spannerTimestamp(n));
    });
  }

  // `node` as a Spanner TIMESTAMP in UTC (DATE or zoneless text read in UTC;
  // unseen columns keep CAST with a reminder).
  private spannerTimestamp(node: OssieNode, safe = false, rendered?: string): string {
    const type = this.typeOf(node);
    const x = rendered ?? this.out(node).sql;
    if (type === 'DATE') return `${safe ? 'SAFE.' : ''}TIMESTAMP(${x}, 'UTC')`;
    if (type === 'STRING') return this.spannerTextTimestamp(node, x, safe);
    if (this.unseen(node)) this.reminders.add('SPANNER_CAST_TIMESTAMP');
    return `${safe ? 'SAFE_CAST' : 'CAST'}(${x} AS TIMESTAMP)`;
  }

  // `x`, a text, as a Spanner TIMESTAMP: explicit zone via CAST, zoneless
  // literal via TIMESTAMP(..., 'UTC'), non-literal via COALESCE of both.
  private spannerTextTimestamp(node: OssieNode, x: string, safe: boolean): string {
    const n = unwrapped(node);
    const cast = `${safe ? 'SAFE_CAST' : 'CAST'}(${x} AS TIMESTAMP)`;
    if (isNullLiteral(node)) return cast;
    if (n.kind === 'literal' && n.type === 'string') {
      return hasTimeZone(n.value) ? cast : `${safe ? 'SAFE.' : ''}TIMESTAMP(${x}, 'UTC')`;
    }
    if (x.length > 4096) refuse('nested TIMESTAMP casts that expand past the translation size limit');
    return `COALESCE(SAFE.TIMESTAMP(${x}, 'UTC'), ${cast})`;
  }

  private spannerDate(node: OssieNode, safe = false, rendered?: string): string {
    const type = this.typeOf(node);
    const x = rendered ?? this.out(node).sql;
    if (type === 'DATE') return x;
    if (type === 'TIMESTAMP') return `${safe ? 'SAFE.' : ''}DATE(${x}, 'UTC')`;
    if (isTimestampString(node)) return `DATE(${this.spannerTextTimestamp(node, x, safe)}, 'UTC')`;
    if (this.unseen(node)) this.reminders.add('SPANNER_CAST_DATE');
    return `${safe ? 'SAFE_CAST' : 'CAST'}(${x} AS DATE)`;
  }

  private extracted(part: string, node: OssieNode): string {
    const x = this.out(node);
    if (this.target !== 'SPANNER') return `EXTRACT(${part} FROM ${x.sql})`;
    const type = this.typeOf(node);
    if (type === 'STRING') {
      if (SHORT_PARTS.has(part) || isTimestampString(node) || unwrapped(node).kind !== 'literal') {
        return `EXTRACT(${part} FROM ${this.spannerTextTimestamp(node, x.sql, false)} AT TIME ZONE 'UTC')`;
      }
      return `EXTRACT(${part} FROM CAST(${x.sql} AS DATE))`;
    }
    const utc = type === 'TIMESTAMP' || (type === undefined && SHORT_PARTS.has(part));
    if (!utc && this.unseen(node)) this.reminders.add('SPANNER_EXTRACT');
    return `EXTRACT(${part} FROM ${utc ? `${at(x, ATOM)} AT TIME ZONE 'UTC'` : x.sql})`;
  }

  // `node`, a CASE. Its results get the casts to TIMESTAMP. A simple CASE
  // compares its value with each WHEN value, so they get the casts of a
  // comparison.
  private caseOf(node: Extract<OssieNode, {kind: 'case'}>): Out {
    const results = this.stamped([...node.whens.map(w => w.result), ...node.else ? [node.else] : []]);
    const compared = node.operand ? this.stamped([node.operand, ...node.whens.map(w => w.condition)], true) :
                                    [undefined, ...node.whens.map(w => this.out(w.condition))];
    const whens = node.whens.map((_, i) => ` WHEN ${compared[i + 1]!.sql} THEN ${results[i].sql}`);
    const operand = compared[0] ? ` ${compared[0].sql}` : '';
    return atom(`CASE${operand}${whens.join('')}${node.else ? ` ELSE ${results.at(-1)!.sql}` : ''} END`);
  }

  // `node`, a CAST or a TRY_CAST, as BigQuery's CAST or SAFE_CAST to its type
  // for Ossie's. A size is a whole number. A cast to VARCHAR(n) or STRING(n)
  // keeps the first n characters of the text.
  private cast(node: Cast): Out {
    const fn = node.try ? 'SAFE_CAST' : 'CAST';
    const rawParams = node.type.params;
    const upper = upperAscii(node.type.name.name);
    if (this.target === 'SPANNER') {
      const what = `${node.try ? 'TRY_CAST' : 'CAST'} to ${this.written(node.type)}`;
      if (SPANNER_TYPE_REASONS[upper]) refuse(`${what}, ${SPANNER_TYPE_REASONS[upper]}`);
      if ((upper === 'DECIMAL' || upper === 'NUMERIC') && rawParams.length > 0) {
        refuse(`${what}, since Spanner GoogleSQL's NUMERIC takes no precision or scale`);
      }
    }
    // SQL:2003 Core default precisions (6.1 SR 30-31, CR 3-4): TIME(0) and
    // TIMESTAMP(6) match bare TIME and TIMESTAMP in SQL:2003 Core (Spanner
    // already rejected TIME above).
    const defaultTemporalPrecision = rawParams.length === 1 && /^\d+$/.test(rawParams[0]) &&
        ((upper === 'TIME' && BigInt(rawParams[0]) === 0n) ||
         (upper === 'TIMESTAMP' && BigInt(rawParams[0]) === 6n));
    const params = defaultTemporalPrecision ? [] : rawParams;
    const named = CAST_TYPES[upper];
    const type = named === 'NUMERIC' && params.length ? decimal(params) : named;
    const sizes = type === 'STRING' ? 1 : type?.endsWith('NUMERIC') ? 2 : 0;
    // BigQuery's SAFE_CAST to NUMERIC(p, s) raises an error for a value past
    // the precision, where TRY_CAST gives NULL.
    if (!type || params.length > sizes || params.some(n => !/^\d+$/.test(n)) || node.try && sizes === 2 && params.length) {
      refuse(`${node.try ? 'TRY_CAST' : 'CAST'} to ${this.written(node.type)}`);
    }
    if (type === 'DATE' || type === 'TIMESTAMP' || type === 'DATETIME') {
      this.refuseTimeOperand(`${node.try ? 'TRY_CAST' : 'CAST'} to ${this.written(node.type)}`, [node.operand]);
    }
    if (type === 'TIMESTAMP') this.addTimestampReminder();
    if (this.target === 'SPANNER' && type === 'TIMESTAMP') return atom(this.spannerTimestamp(node.operand, node.try));
    if (this.target === 'SPANNER' && type === 'DATE') return atom(this.spannerDate(node.operand, node.try));
    const opType = this.typeOf(node.operand);
    const unseen = this.unseen(node.operand);
    const x = this.out(node.operand).sql;
    if (NUMBER_TYPES.has(type) && (opType === 'STRING' || unseen)) {
      this.reminders.add('CAST_STRING_TO_NUMBER');
    }
    if ((upper === 'DECIMAL' || upper === 'NUMERIC') && params.length === 0) {
      return atom(`${node.try ? 'SAFE.ROUND' : 'ROUND'}(${fn}(${x} AS NUMERIC))`);
    }
    if (type === 'STRING') {
      if (unseen) {
        this.reminders.add('CAST_BOOL_TO_STRING');
        this.reminders.add('CAST_DECIMAL_TO_STRING');
        if (this.target === 'SPANNER') this.reminders.add('SPANNER_CAST_STRING');
      } else if (opType === 'NUMERIC' || opType === 'BIGNUMERIC') {
        this.reminders.add('CAST_DECIMAL_TO_STRING');
      }
      const spTs = this.target === 'SPANNER' && opType === 'TIMESTAMP';
      const text = opType === 'BOOL' ? `UPPER(${fn}(${x} AS STRING))` :
          spTs ? `${node.try ? 'SAFE.' : ''}STRING(${x}, 'UTC')` : `${fn}(${x} AS STRING)`;
      if (params.length) {
        this.reminders.add('VARCHAR');
        return atom(`SUBSTRING(${text}, 1, ${params[0]})`);
      }
      return atom(text);
    }
    return atom(`${fn}(${x} AS ${type}${params.length ? `(${params.join(', ')})` : ''})`);
  }

  private reference(node: Extract<OssieNode, {kind: 'reference'}>): Out {
    if (this.qualifyBare) {
      const resolved = node.parts.length === 1 ?
          declaredName(node.parts[0].name, node.parts[0].quoted, this.qualifyBare.fields, 'upper') :
          undefined;
      if (resolved === undefined) {
        refuse(`'${this.written(node)}'`);
      }
      this.qualifiedFields++;
      const fieldPart = foldedPart(node.parts[0], [resolved]);
      return atom(`${formatPart({name: this.qualifyBare.entity})}.${formatPart(fieldPart)}`);
    }
    if (this.opts.sourceScope) {
      if (node.parts.length === 1) {
        return atom(formatPart(
            this.opts.sourceScope.fields ?
                foldedPart(node.parts[0], this.opts.sourceScope.fields) :
                node.parts[0]));
      }
      const written = `'${this.written(node)}'`;
      if (node.parts.length !== 2 || !ossieSourceQualifierMatches(node.parts[0])) refuse(written);
      if (this.opts.sourceScope.hasSourceField) {
        refuse(`${written}, because field 'source' takes precedence over the source qualifier`);
      }
      const shadow = this.opts.sourceScope.shadowedField(node.parts[1].name);
      if (shadow !== undefined) {
        refuse(`${written}, because field '${shadow}' shadows column '${node.parts[1].name}'`);
      }
      return atom(formatPart(node.parts[1]));
    }
    if (this.opts.modelScope && node.parts.length === 2) {
      const entityName = declaredName(
          node.parts[0].name, node.parts[0].quoted, this.opts.modelScope.entities, 'upper');
      if (entityName !== undefined) {
        const entityPart = foldedPart(node.parts[0], [entityName]);
        const fields = this.opts.modelScope.fieldsOf(entityName);
        const fieldPart = fields ? foldedPart(node.parts[1], fields) : node.parts[1];
        return atom(`${formatPart(entityPart)}.${formatPart(fieldPart)}`);
      }
    }
    return atom(node.parts.map(formatPart).join('.'));
  }

  private expandAggCall(node: Call): Out {
    const written = this.written(node);
    const [arg] = node.args;
    if (!this.opts.expandAgg || node.star || node.distinct || node.args.length !== 1 ||
        node.filter || node.over || node.withinGroup || arg.kind !== 'reference' || arg.parts.length !== 2) {
      refuse(written);
    }
    const target = this.opts.expandAgg(arg.parts[0], arg.parts[1]);
    if (!target) refuse(`${written}, because it does not name an entity-scoped metric with 'sql'`);
    const parsed = parseOssie(target.sql);
    if ('error' in parsed) refuse(`${written} (${parsed.error.message})`);
    const inner = new Translator(
        target.sql, {}, {entity: target.entity, fields: target.fields}, this.target);
    let sql: string;
    try {
      sql = inner.out(parsed.tree).sql;
    } catch (e) {
      if (e instanceof Untranslated) refuse(`${written} (${e.construct})`);
      throw e;
    }
    if (!inner.qualifiedFields) {
      refuse(`${written}, because metric '${target.entity}.${target.metric}' references no field of '${target.entity}'`);
    }
    for (const r of inner.reminders) this.reminders.add(r);
    return atom(`(${sql})`);
  }

  // `node`, a call of a function of FUNCTIONS, DATEDIFF, or TO_CHAR, with the clauses
  // its function takes.
  private call(node: Call): Out {
    const fn = node.name.written;
    const name = node.name.quoted ? '' : upperAscii(node.name.name);
    if (name === 'AGG') return this.expandAggCall(node);
    if (this.target === 'SPANNER' && SPANNER_UNSUPPORTED.has(name)) refuse(`${fn}, ${SPANNER_LACKS}`);
    const [fewest, most] = arity(name) ?? refuse(fn);
    const count = node.star ? 1 : node.args.length;
    if (count < fewest || count > most) refuse(`${fn} with ${count} argument${count === 1 ? '' : 's'}`);
    // The clauses the target refuses on the call, as a message names them.
    const ordered = !!node.over && (node.over.orderBy.length > 0 || !!node.over.frame);
    const clause = [
      node.star && name !== 'COUNT' && 'with *', node.distinct && !AGGREGATES.has(name) && 'with DISTINCT',
      node.filter && !AGGREGATES.has(name) && 'with FILTER',
      node.withinGroup && !name.startsWith('PERCENTILE_') && 'with WITHIN GROUP',
      this.target === 'SPANNER' && node.over && `with OVER, ${SPANNER_LACKS}`,
      node.over && !AGGREGATES.has(name) && !WINDOW_FUNCTIONS.has(name) && 'with OVER',
      !node.over && WINDOW_FUNCTIONS.has(name) && 'without OVER',
      node.over?.frame && FRAMELESS.has(name) && 'with a frame', node.over && UNWINDOWED.has(name) && 'with OVER',
      this.target === 'BIGQUERY' && node.over && node.over.orderBy.length === 0 &&
          BIGQUERY_ORDERED_WINDOWS.has(name) &&
          'over a window without ORDER BY, since BigQuery requires ORDER BY there',
      ordered && PERCENTILES.has(name) && 'over a window with ORDER BY or a frame',
      ordered && node.distinct && 'with DISTINCT over a window with ORDER BY or a frame',
      node.over && node.distinct && UNDISTINCT.has(name) && 'with DISTINCT and OVER',
    ].find(c => c);
    if (clause) refuse(`${fn} ${clause}`);
    if (this.target === 'BIGQUERY' && (name === 'LAG' || name === 'LEAD') &&
        node.args.length === 3 && !isConstantExpr(node.args[2])) {
      refuse(`${fn} with non-constant default ${this.written(node.args[2])}, since BigQuery takes only a constant there`);
    }
    this.refuseNonInt64Args(node, name);
    // HOUR, MINUTE and SECOND read the part they are named for; YEAR through
    // DAYOFYEAR read date parts that BigQuery rejects on TIME.
    this.refuseShortPartOfDate(fn, name, node.args);
    if (EXTRACTED.has(name)) this.refuseTimeOperand(fn, node.args, true, name);
    if (name === 'TO_CHAR' || name === 'TO_DATE' || name === 'TO_TIMESTAMP') {
      this.refuseTimeOperand(fn, [node.args[0]]);
    }
    this.remind(node, name);
    // TO_CHAR, TO_DATE and TO_TIMESTAMP with two arguments take a format.
    if (PERCENTILES.has(name) || (name.startsWith('TO_') && node.args.length === 2)) {
      const sql = PERCENTILES.has(name) ? this.percentile(node, name) : this.formatted(node, name);
      return atom(node.over ? `${sql} ${this.window(node.over, name)}` : sql);
    }
    if (this.target === 'SPANNER') {
      if (name === 'DATE_PART') {
        const part = this.part(node, PARTS[name]);
        const sql = this.extracted(part, node.args[1]);
        return part === 'DAYOFWEEK' ? {sql: `MOD(${sql} + 5, 7) + 1`, prec: ADD} : atom(sql);
      }
      if (EXTRACTED.has(name)) return atom(this.extracted(name, node.args[0]));
      if (name === 'TO_TIMESTAMP' && node.args.length === 1) {
        const type = this.typeOf(node.args[0]);
        if (type === 'TIMESTAMP') return this.out(node.args[0]);
        if (type === 'DATE') return atom(this.spannerTimestamp(node.args[0]));
        return atom(this.spannerTextTimestamp(node.args[0], this.out(node.args[0]).sql, false));
      }
      if (name === 'TO_DATE' && node.args.length === 1) return atom(this.spannerDate(node.args[0]));
      if (name === 'DATEDIFF') return atom(this.spannerDateDiff(node));
      if (name === 'DATE_TRUNC' || name === 'DATEADD') {
        const args = this.args(node, name);
        const idx = name === 'DATE_TRUNC' ? 1 : 2;
        const date = node.args[idx];
        const type = this.typeOf(date);
        const ts = spannerDateArgIsTimestamp(name, args[0].sql, date, this.typeCache);
        if (!ts && this.unseen(date)) {
          this.reminders.add(
              name === 'DATE_TRUNC' ? 'SPANNER_DATE_TRUNC' :
              args[0].sql === 'DAY' || args[0].sql === 'WEEK' ? 'SPANNER_DATEADD_DAYS' : 'SPANNER_DATEADD_MONTHS');
        }
        if (type === 'STRING') {
          args[idx] = atom(ts ? this.spannerTextTimestamp(date, args[idx].sql, false) : this.spannerDate(date, false, args[idx].sql));
        }
        const form = name === 'DATE_TRUNC' ?
            (ts ? `TIMESTAMP_TRUNC($2, $1, 'UTC')` : 'DATE_TRUNC($2, $1)') :
            (ts ? 'TIMESTAMP_ADD($3, INTERVAL $2 $1)' : 'DATE_ADD($3, INTERVAL $2 $1)');
        return atom(fill(form, args));
      }
    }
    if (name === 'DATEDIFF') return atom(this.bigQueryDateDiff(node));
    if (name === 'SUBSTRING') return atom(this.substring(node));
    const args = this.args(node, name);
    if (name === 'DATE_PART' && args[0].sql === 'DAYOFWEEK') {
      return {sql: `MOD(EXTRACT(DAYOFWEEK FROM ${args[1].sql}) + 5, 7) + 1`, prec: ADD};
    }
    const form = this.target === 'SPANNER' && name === 'LEFT' ? 'SUBSTRING($1, 1, $2)' :
        this.target === 'SPANNER' && name === 'RIGHT' ? 'REVERSE(SUBSTRING(REVERSE($1), 1, $2))' :
        FUNCTIONS[name];
    const sql = fill(form, args);
    return atom(node.over ? `${sql} ${this.window(node.over, name)}` : sql);
  }

  // BigQuery DATEDIFF: parts longer than DAY use DATE_DIFF over DATE values;
  // DAY and shorter parts use DATE_DIFF over DATE_TRUNC values.
  private bigQueryDateDiff(node: Call): string {
    const part = this.part(node, PARTS.DATEDIFF);
    const pair = [node.args[1], node.args[2]];
    if (pair.some(n => this.unseen(n))) this.reminders.add('BIGQUERY_DATEDIFF');
    if (LONG_PARTS.has(part)) {
      const [a, b] = pair.map(raw => isNullLiteral(raw) ? 'NULL' :
          this.typeOf(raw) === 'DATE' ? this.out(raw).sql : `CAST(${this.out(raw).sql} AS DATE)`);
      return `DATE_DIFF(${b}, ${a}, ${part})`;
    }
    const [start, end] = this.stamped(pair, true, true);
    // Leave bare literal NULL unwrapped so BigQuery resolves its type from the
    // sibling operand instead of typing DATE_TRUNC(NULL, part) as DATE.
    const trunc = (arg: Out, raw: OssieNode) =>
        isNullLiteral(raw) ? arg.sql : `DATE_TRUNC(${arg.sql}, ${part})`;
    return `DATE_DIFF(${trunc(end, pair[1])}, ${trunc(start, pair[0])}, ${part})`;
  }

  // SUBSTRING with ANSI SQL:2003 semantics for starts below 1 and negative
  // lengths. Only plain signed INT64 integer literals are folded.
  private substring(node: Call): string {
    const s = this.out(node.args[0]).sql;
    const startVal = exactIntegerLiteral(node.args[1]);
    const hasLen = node.args.length === 3;
    if (isNullLiteral(node.args[1]) || (hasLen && isNullLiteral(node.args[2])) ||
        (startVal !== undefined && startVal >= 1n)) {
      return `SUBSTRING(${[s, ...node.args.slice(1).map(a => this.out(a).sql)].join(', ')})`;
    }
    const limitMsg = 'a SUBSTRING call whose expanded start or length exceeds 4096 UTF-16 code units';
    const lenVal = hasLen ? exactIntegerLiteral(node.args[2]) : undefined;
    if (startVal !== undefined && startVal < 1n) {
      if (!hasLen) return `SUBSTRING(${s}, 1)`;
      if (lenVal !== undefined) {
        if (lenVal < 0n) return `SUBSTRING(${s}, 1, ${this.out(node.args[2]).sql})`;
        const adj = lenVal + startVal - 1n;
        return `SUBSTRING(${s}, 1, ${adj <= 0n ? 0n : adj})`;
      }
      if (1n - startVal <= MAX_INT64) {
        const len = this.out(node.args[2]);
        if (len.sql.length > 4096) refuse(limitMsg);
        const clamped = `GREATEST(${at(len, ADD)} - ${1n - startVal}, 0)`;
        return `SUBSTRING(${s}, 1, IF(${at(len, ADD)} > 0, ${clamped}, ${len.sql}))`;
      }
    }
    const start = this.out(node.args[1]);
    const len = hasLen ? this.out(node.args[2]) : undefined;
    if (start.sql.length > 4096 || (len && len.sql.length > 4096)) refuse(limitMsg);
    const pos = `GREATEST(${start.sql}, 1)`;
    if (!len) return `SUBSTRING(${s}, ${pos})`;
    if (lenVal !== undefined && lenVal <= 0n) return `SUBSTRING(${s}, ${pos}, ${len.sql})`;
    // Subtract 1 before adding LEAST(start, 1) so every INT64 len >= 1 stays
    // in [MIN_INT64, MAX_INT64] without intermediate overflow.
    const clamped = `GREATEST(${at(len, ADD)} - 1 + LEAST(${start.sql}, 1), 0)`;
    if (lenVal !== undefined) return `SUBSTRING(${s}, ${pos}, ${clamped})`;
    return `SUBSTRING(${s}, ${pos}, IF(${at(len, ADD)} > 0, ${clamped}, ${len.sql}))`;
  }

  private addTimestampReminder(): void {
    this.reminders.add(this.target === 'SPANNER' ? 'SPANNER_TIMESTAMP_UTC' : 'TIMESTAMP_UTC');
  }

  private checkMod(operands: readonly OssieNode[]): void {
    if (operands.some(o => this.typeOf(o) === 'FLOAT64' || this.unseen(o))) {
      this.reminders.add('MOD_FLOAT');
    }
  }

  // Spanner DATEDIFF: calendar parts use DATE_DIFF on DATEs in UTC, and sub-day
  // parts use TIMESTAMP_DIFF over UTC-truncated TIMESTAMPs.
  private spannerDateDiff(node: Call): string {
    const part = this.part(node, PARTS.DATEDIFF);
    const pair = [node.args[1], node.args[2]];
    const types = pair.map(n => this.typeOf(n));
    if (SHORT_PARTS.has(part)) {
      const [a, b] = pair.map((n, i) =>
          types[i] === 'DATE' ? `TIMESTAMP(${this.out(n).sql}, 'UTC')` :
          types[i] === 'STRING' ? this.spannerTextTimestamp(n, this.out(n).sql, false) :
          this.out(n).sql);
      return `TIMESTAMP_DIFF(TIMESTAMP_TRUNC(${b}, ${part}, 'UTC'), TIMESTAMP_TRUNC(${a}, ${part}, 'UTC'), ${part})`;
    }
    const [a, b] = pair.map(n => this.spannerDate(n));
    return `DATE_DIFF(${b}, ${a}, ${part})`;
  }

  // The arguments of `node`, a call of `name`, as its form takes them: a date
  // part by BigQuery's name, a literal where BigQuery takes only one, the
  // casts to TIMESTAMP of STAMPED, and an aggregate's FILTER and DISTINCT.
  private args(node: Call, name: string): Out[] {
    const group = stampedPositions(name, node.args.length);
    const stamped = this.stamped(group.map(i => node.args[i]));
    const literal = LITERAL_ARGUMENTS[name];
    const partNames = PARTS[name];
    const args = node.args.map((a, i) => i === 0 && partNames ? atom(this.part(node, partNames)) :
        group.includes(i) ? stamped[group.indexOf(i)] :
        literal?.[0] === i ? atom(this.literal(a, `${node.name.written} with the ${literal[1]}`, literal[2], true)) :
        this.out(a));
    if (node.star) args.push(atom(node.filter ? '1' : '*'));
    if (AGGREGATES.has(name)) args[0] = atom(this.aggregated(node, args[0].sql));
    return args;
  }

  // `value`, the value of `node`, an aggregate, with its FILTER and DISTINCT.
  // FILTER (WHERE p) gives the aggregate of IF(p, value, NULL), since the
  // aggregate skips NULL.
  private aggregated(node: Call, value: string): string {
    const filtered = node.filter ? `IF(${this.out(node.filter).sql}, ${value}, NULL)` : value;
    return node.distinct ? `DISTINCT ${filtered}` : filtered;
  }

  // Adds reminders for a call of `name` whose runtime result can differ from
  // the source or fail for an unseen column type.
  private remind(node: Call, name: string): void {
    if (name === 'SPLIT_PART' || name === 'REGEXP_LIKE') this.reminders.add(name);
    if (name === 'TO_TIMESTAMP') this.addTimestampReminder();
    if (name === 'MOD') this.checkMod(node.args);
    if (name === 'REGEXP_EXTRACT') {
      // A capturing group opens with ( that ? does not follow, or with (?P<name> or (?<name>.
      const pattern = unwrapped(node.args[1]);
      const capturing = /\((?!\?)|\(\?P?<\w/;
      const isString = pattern.kind === 'literal' && pattern.type === 'string';
      if ((!isString && !isNullLiteral(node.args[1])) ||
          (isString && capturing.test(pattern.value.replace(/\\./g, '')))) {
        this.reminders.add('REGEXP_EXTRACT');
      }
    }
    if (name === 'NULLIF' && node.args.length === 2 && !isNullLiteral(node.args[0])) {
      const t0 = this.typeOf(node.args[0]);
      const t1 = this.typeOf(node.args[1]);
      if ((t1 === 'TIMESTAMP' && t0 !== 'TIMESTAMP') ||
          (this.target === 'BIGQUERY' &&
              ((t0 === 'DATE' && (t1 === 'DATETIME' || this.unseen(node.args[1]))) ||
               (this.unseen(node.args[0]) && t1 === 'DATETIME')))) {
        this.reminders.add('NULLIF_PROMOTE');
      }
    }
  }

  // BigQuery's name for the date part of `node`, its first argument, a string
  // such as 'month' or a word such as month, by `names`.
  private part(node: Call, names: Record<string, string>): string {
    const word = datePartWord(node);
    const part = names[word ? upperAscii(word) : ''] ?? refuse(`${node.name.written} with part '${word ?? this.written(node.args[0])}'`);
    const name = upperAscii(node.name.name);
    const what = `${node.name.written} with part '${word}'`;
    // The dates of the call: DATEADD's third argument, and the second and any
    // third of the others.
    const dates = node.args.slice(name === 'DATEADD' ? 2 : 1);
    // BigQuery's DATE_ADD and Spanner's TIMESTAMP_ADD take no part longer than
    // a day of a TIMESTAMP. Both targets handle long-part DATEDIFF over DATE
    // values instead.
    if (name === 'DATEADD' && LONG_PARTS.has(part)) {
      if (dates.some(d => this.typeOf(d) === 'TIMESTAMP' ||
          (this.target === 'SPANNER' && isTimestampString(d)))) {
        refuse(`${what} of a TIMESTAMP, since ${this.engine} takes no part longer than DAY there`);
      }
      if (this.target === 'BIGQUERY' && this.unseen(dates[0])) {
        this.reminders.add('BIGQUERY_DATEADD_LONG');
      }
    }
    this.refuseShortPartOfDate(what, part, dates, name === 'DATEDIFF');
    this.refuseTimeOperand(what, dates, name === 'DATE_PART', part);
    // DATE_PART is the other syntax of EXTRACT.
    if (name === 'DATE_PART' && PART_REMINDERS[part]) {
      this.reminders.add(PART_REMINDERS[part]);
    }
    return part;
  }

  // Refuses `what`, which reads date part `part`, by GoogleSQL's name, of
  // `dates`, where the part is shorter than a day and every date is visibly a
  // DATE (or literal NULL, with at least one visible DATE), and reminds when an
  // unseen non-literal operand could fail as a DATE.
  private refuseShortPartOfDate(
      what: string, part: string, dates: readonly OssieNode[], isDateDiff = false): void {
    if (!SHORT_PARTS.has(part)) return;
    const types = dates.map(d => this.typeOf(d));
    if (types.includes('DATE') && types.every((t, i) => t === 'DATE' || isNullLiteral(dates[i]))) {
      refuse(`${what} of a DATE, since ${this.engine} takes no part shorter than DAY there`);
    }
    const hasUnseen = dates.some(d => this.unseen(d));
    const warn = hasUnseen && (!isDateDiff || this.target === 'SPANNER' || types.every(t => t === undefined));
    if (warn) this.reminders.add('SHORT_PART_DATE');
  }

  // Refuses `what` on BigQuery when any operand is visibly TIME. When
  // `allowSubDay` is set, sub-day parts in SHORT_PARTS remain allowed on TIME.
  private refuseTimeOperand(
      what: string, operands: readonly OssieNode[],
      allowSubDay = false, part?: string): void {
    if (this.target !== 'BIGQUERY' || (allowSubDay && part && SHORT_PARTS.has(part))) return;
    if (!operands.some(o => this.typeOf(o) === 'TIME')) return;
    refuse(`${what} of a TIME, since BigQuery takes no ${
        allowSubDay ? 'part of DAY or longer' : 'TIME'} there`);
  }

  // Refuses visibly non-INT64 expressions in INT64-only function arguments.
  private refuseNonInt64Args(node: Call, name: string): void {
    for (const [i, label] of INT64_ARGUMENTS[name] ?? []) {
      if (i >= node.args.length) continue;
      const type = this.argType(node.args[i]);
      if (type && type !== 'INT64') {
        refuse(`${node.name.written} with ${type} ${label} ${this.written(node.args[i])}, since ${this.engine} requires INT64 there`);
      }
    }
  }

  // Target type of `node` for INT64-only argument checks, kept separate from
  // `visibleType` so unseen-column reminders stay intact. Returns 'non-INT64'
  // when the result cannot be INT64 but its subtype depends on an unseen column.
  private argType(node: OssieNode): string|undefined {
    const n = unwrapped(node);
    if (this.argTypeCache.has(n)) return this.argTypeCache.get(n);
    const type = this.computeArgType(n);
    this.argTypeCache.set(n, type);
    return type;
  }

  private combineArgTypes(nodes: readonly OssieNode[], numericOnly = false): string|undefined {
    let unseen = false, maxNum: string|undefined, other: string|undefined;
    for (const node of nodes) {
      if (isNullLiteral(node)) continue;
      const t = this.argType(node);
      if (!t) unseen = true;
      else if (t in NUM_RANK) { if (!maxNum || NUM_RANK[t] > NUM_RANK[maxNum]) maxNum = t; }
      else other = !other || other === t ? t : 'non-INT64';
    }
    if (other) return numericOnly || maxNum || unseen ? 'non-INT64' : other;
    return maxNum === 'FLOAT64' ? 'FLOAT64' : maxNum === 'INT64' ? (unseen ? undefined : 'INT64') :
        maxNum ? (unseen ? 'non-INT64' : maxNum) : undefined;
  }

  private computeArgType(n: OssieNode): string|undefined {
    const nonIntNum = (nodes: readonly OssieNode[]) => { const t = this.combineArgTypes(nodes, true); return t === 'INT64' ? 'FLOAT64' : t ?? 'non-INT64'; };
    switch (n.kind) {
      case 'unary': {
        if (isMinInt64Unary(n)) return 'INT64';
        const t = this.argType(n.operand);
        return t && !NUMBER_TYPES.has(t) ? 'non-INT64' : t;
      }
      case 'additive': return n.op === '||' ? 'STRING' : this.combineArgTypes([n.left, n.right], true);
      case 'multiplicative': return n.op === '/' ? nonIntNum([n.left, n.right]) : this.combineArgTypes([n.left, n.right], true);
      case 'extract': case 'position': return 'INT64';
      case 'cast': {
        const upper = upperAscii(n.type.name.name);
        const named = n.type.name.quoted || (this.target === 'SPANNER' && (upper === 'TIME' || upper === 'TIMESTAMP_NTZ')) ? undefined : CAST_TYPES[upper];
        const max = named === 'STRING' || upper === 'TIME' || upper === 'TIMESTAMP' ? 1 : named === 'NUMERIC' ? 2 : 0;
        if (!named || n.type.params.length > max || n.type.params.some(p => !/^\d+$/.test(p)) ||
            (named === 'NUMERIC' && n.type.params.length && (this.target === 'SPANNER' || n.try))) return undefined;
        return this.target === 'BIGQUERY' && named === 'NUMERIC' && n.type.params.length ? decimal(n.type.params) : named;
      }
      case 'case': return this.combineArgTypes([...n.whens.map(w => w.result), ...n.else ? [n.else] : []]);
      case 'functionCall': {
        if (n.name.quoted) return undefined;
        const name = upperAscii(n.name.name);
        if (this.target === 'SPANNER' && (SPANNER_UNSUPPORTED.has(name) || n.over)) return undefined;
        if (name === 'AGG') {
          const agg = expandedAgg(n, this.opts.expandAgg);
          return agg ? new Translator(agg.sql, {}, undefined, this.target).argType(agg.tree) : undefined;
        }
        const range = arity(name), count = n.star ? 1 : n.args.length;
        if (!range || count < range[0] || count > range[1] || (n.star && name !== 'COUNT')) return undefined;
        if (INT64_FNS.has(name)) return 'INT64';
        if (STRING_FUNCTIONS.has(name)) return 'STRING';
        if (BOOL_FUNCTIONS.has(name)) return 'BOOL';
        if (RESULT_TYPES[name]) return RESULT_TYPES[name];
        if (FLOAT_FNS.has(name)) return 'FLOAT64';
        if (NON_INT_NUM_FNS.has(name)) return nonIntNum(name === 'POWER' || name === 'LOG' ? n.args : [n.args[0]]);
        if (name === 'DATE_TRUNC' || name === 'DATEADD') {
          const w = datePartWord(n);
          const t = this.typeOf(n);
          return w && PARTS[name]?.[upperAscii(w)] ?
              (t === 'DATE' || t === 'DATETIME' || t === 'TIMESTAMP' ? t : 'non-INT64') :
              undefined;
        }
        if (ARG0_FNS.has(name)) return this.argType(n.args[0]);
        if (name === 'MOD') return this.combineArgTypes(n.args, true);
        if (name === 'LAG' || name === 'LEAD') return this.combineArgTypes(n.args[2] ? [n.args[0], n.args[2]] : [n.args[0]]);
        if (PERCENTILES.has(name)) {
          const val = name.startsWith('PERCENTILE_') ? n.withinGroup?.[0]?.expr : n.args[0];
          return !val ? undefined : n.over && (name === 'MEDIAN' || name === 'PERCENTILE_CONT') ? nonIntNum([val]) : this.argType(val);
        }
        const given = stampedPositions(name, n.args.length).map(i => n.args[i]);
        return given.length ? this.combineArgTypes(given) : undefined;
      }
      default: return this.typeOf(n);
    }
  }

  // The literal for `node` where BigQuery takes only a literal, which a
  // message names `what`: the number that constants alone give there, of
  // `least` or more, and a whole number within INT64 where `whole`. A whole
  // number keeps the digits a literal writes, so it stays exact past 2^53, and
  // 1e2 becomes 100. Any other number keeps a literal's text.
  private literal(node: OssieNode, what: string, least: number, whole: boolean): string {
    let n = unwrapped(node);
    while (n.kind === 'unary' && n.op === '+') n = unwrapped(n.operand);
    const text = n.kind === 'literal' && n.type === 'number' ? n.text : undefined;
    const digits = text !== undefined && /^\d+$/.test(text) ? text : undefined;
    const ev = evalConstant(node);
    if (ev && isExactVal(ev) && ev.value !== null) {
      const v = ev.value;
      const ok = cmpDec(v, {unscaled: BigInt(least), scale: 0}) >= 0 &&
          (!whole || (v.scale === 0 && v.unscaled <= MAX_INT64));
      if (!ok) {
        refuse(`${what} ${this.written(node)}, since BigQuery takes only a literal ${whole ? 'INT64' : 'number'} of ${
            least} or more there`);
      }
      // BigQuery rejects bare integer literals above INT64_MAX; emit a FLOAT64
      // literal for RANGE frame offsets past INT64_MAX.
      if (!whole && v.scale === 0 && v.unscaled > MAX_INT64) {
        return text !== undefined && text.includes('.') ? text : `${decimalSql(v)}.0`;
      }
      return digits ?? (v.scale === 0 || text === undefined ? decimalSql(v) : text);
    }
    const v = ev?.kind === 'approx' && ev.value !== null ? ev.value : undefined;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < least ||
        whole && !(Number.isInteger(v) && Math.abs(v) < 2 ** 63)) {
      refuse(`${what} ${this.written(node)}, since BigQuery takes only a literal ${whole ? 'INT64' : 'number'} of ${
          least} or more there`);
    }
    if (Number.isInteger(v) && Math.abs(v) < 2 ** 63) {
      if (whole || text === undefined) return numberSql(v);
      const td = parseDecimal(text);
      if (isDecimal(td) && td.scale === 0 && td.unscaled === BigInt(v)) return numberSql(v);
    }
    const out = text ?? numberSql(v);
    return !whole && /^\d+$/.test(out) && BigInt(out) > MAX_INT64 ? `${out}.0` : out;
  }

  // `node`, TO_CHAR, or TO_DATE or TO_TIMESTAMP with a format, named `name`.
  // On BigQuery, TO_TIMESTAMP is PARSE_TIMESTAMP, TO_DATE is PARSE_DATE (or
  // DATE(PARSE_DATETIME(...)) for timed formats), and TO_CHAR is
  // FORMAT_TIMESTAMP or FORMAT_DATE. On Spanner, TO_TIMESTAMP and timed TO_DATE
  // pass 'UTC' to PARSE_TIMESTAMP, and TO_CHAR uses FORMAT_DATE for visible
  // DATE values with date-only formats, FORMAT_TIMESTAMP(..., 'UTC') for
  // visible TIMESTAMP/DATE/STRING values, or casts unseen columns to TIMESTAMP
  // with a reminder. The format is a literal, whose tokens become GoogleSQL's
  // elements (see bigQueryFormat).
  private formatted(node: Call, name: string): string {
    const [value, given] = node.args;
    const fn = node.name.written;
    const literal = unwrapped(given);
    if (literal.kind !== 'literal' || literal.type !== 'string') refuse(`${fn} with a format that is not a literal`);
    const format = bigQueryFormat(literal.value);
    if (typeof format === 'object') {
      refuse(`${fn} with '${format.word}' in its format, which is not one of Ossie's format tokens`);
    }
    const [f, x] = [stringLiteral(format), this.out(value).sql];
    const timed = /%[HIMSp]/.test(format.replaceAll('%%', ''));
    if (this.target === 'SPANNER') {
      if (name === 'TO_TIMESTAMP') return `PARSE_TIMESTAMP(${f}, ${x}, 'UTC')`;
      if (name === 'TO_DATE') {
        return timed ? `DATE(PARSE_TIMESTAMP(${f}, ${x}, 'UTC'), 'UTC')` : `PARSE_DATE(${f}, ${x})`;
      }
      const vType = this.typeOf(value);
      if (!timed && vType === 'DATE') return `FORMAT_DATE(${f}, ${x})`;
      if (vType === 'TIMESTAMP') return `FORMAT_TIMESTAMP(${f}, ${x}, 'UTC')`;
      if (vType === 'DATE' || vType === 'STRING') {
        return `FORMAT_TIMESTAMP(${f}, ${this.spannerTimestamp(value, false, x)}, 'UTC')`;
      }
      if (this.unseen(value)) this.reminders.add('SPANNER_TO_CHAR');
      return `FORMAT_TIMESTAMP(${f}, CAST(${x} AS TIMESTAMP))`;
    }
    if (name === 'TO_TIMESTAMP') return `PARSE_TIMESTAMP(${f}, ${x})`;
    if (name === 'TO_DATE') return timed ? `DATE(PARSE_DATETIME(${f}, ${x}))` : `PARSE_DATE(${f}, ${x})`;
    return `${timed ? 'FORMAT_TIMESTAMP' : 'FORMAT_DATE'}(${f}, ${x})`;
  }

  // `node`, MEDIAN, PERCENTILE_CONT, PERCENTILE_DISC or APPROX_PERCENTILE,
  // named `name`, without its OVER. Over a window, it is BigQuery's
  // PERCENTILE_CONT or PERCENTILE_DISC. Otherwise it is APPROX_QUANTILES at
  // the fraction's offset, with 100 quantiles, or as many as the fraction's
  // decimal places need, which BigQuery takes up to 100000.
  private percentile(node: Call, name: string): string {
    const fn = node.name.written;
    const order = node.withinGroup;
    const within = name.startsWith('PERCENTILE_');
    if (within && (order?.length !== 1 || order[0].direction === 'DESC')) {
      refuse(`${fn} without WITHIN GROUP (ORDER BY a value ascending)`);
    }
    const x = this.aggregated(node, this.out(within ? order![0].expr : node.args[0]).sql);
    const fraction = node.args.at(-1)!;
    const p = name === 'MEDIAN' ? '0.5' : this.literal(fraction, `${fn} with the fraction`, 0, false);
    const ev = name === 'MEDIAN' ? undefined : evalConstant(fraction);
    if (compareUnsignedToOne(p) > 0 || (ev?.kind === 'approx' && ev.value !== null && ev.value > 1)) {
      refuse(`${fn} with the fraction ${this.written(fraction)}, since a fraction is at most 1`);
    }
    if (node.over) return `${name === 'PERCENTILE_DISC' ? name : 'PERCENTILE_CONT'}(${x}, ${p})`;
    if (name !== 'APPROX_PERCENTILE') this.reminders.add('PERCENTILE');
    const pd = parseDecimal(p);
    if (!isDecimal(pd) || pd.scale > 5) refuse(`${fn} with a fraction of more than 5 decimal places`);
    const places = Math.max(2, pd.scale);
    const offset = pd.unscaled * (10n ** BigInt(places - pd.scale));
    return `APPROX_QUANTILES(${x}, ${10 ** places})[OFFSET(${offset})]`;
  }

  // The OVER clause of `over`, the window of a call of `name`, with each
  // frame offset a literal and the NULL placement of each ORDER BY item (see
  // sortItem).
  private window(over: OssieWindow, name: string): string {
    const frame = over.frame;
    // An aggregate and a navigation function get a RANGE frame from ORDER BY
    // alone.
    const ranged = frame ? frame.unit === 'RANGE' : !FRAMELESS.has(name);
    const offset = [frame?.from, frame?.to].some(b => b?.kind === 'offset');
    // A ROWS offset, and a RANGE offset beside an ORDER BY value that is
    // visibly an INT64, is an INT64. BigQuery takes no RANGE offset beside an
    // ORDER BY value that is visibly not a number.
    const key = over.orderBy.length === 1 ? this.typeOf(over.orderBy[0].expr) : undefined;
    const whole = frame?.unit === 'ROWS' || key === 'INT64';
    const offsetSql = (expr: OssieNode) => frame?.unit === 'RANGE' && key && !NUMBER_TYPES.has(key) ?
        refuse(`the frame offset ${this.written(expr)}, since BigQuery takes no RANGE offset beside an ORDER BY value of type ${key}`) :
        this.literal(expr, 'the frame offset', 0, whole);
    const bound = (b: OssieFrameBound) => b.kind === 'unbounded' ? `UNBOUNDED ${b.direction}` :
        b.kind === 'currentRow' ? 'CURRENT ROW' : `${offsetSql(b.expr)} ${b.direction}`;
    const clauses = [
      ...over.partitionBy.length ? [`PARTITION BY ${over.partitionBy.map(e => this.out(e).sql).join(', ')}`] : [],
      ...over.orderBy.length ? [`ORDER BY ${over.orderBy.map(i => this.sortItem(i, ranged, offset)).join(', ')}`] : [],
      ...frame ? [`${frame.unit} ${frame.to ? `BETWEEN ${bound(frame.from)} AND ${bound(frame.to)}` : bound(frame.from)}`] :
                 [],
    ];
    return `OVER (${clauses.join(' ')})`;
  }

  // `item`, an item of a window's ORDER BY, with NULL last after ASC and
  // first after DESC unless it says otherwise, as Ossie requires. In a RANGE
  // frame, BigQuery takes only NULLS FIRST after ASC and NULLS LAST after
  // DESC. So there, the other placements sort by `x IS NULL` first, as
  // Ossie's spec does on an engine without NULLS FIRST and NULLS LAST, which
  // BigQuery refuses beside a frame offset.
  private sortItem(item: OssieSortItem, ranged: boolean, offset: boolean): string {
    const x = this.out(item.expr);
    const desc = item.direction === 'DESC';
    const first = item.nulls ? item.nulls === 'FIRST' : desc;
    const dir = item.direction ? ` ${item.direction}` : '';
    if (!ranged || first !== desc) return `${x.sql}${dir} NULLS ${first ? 'FIRST' : 'LAST'}`;
    if (offset) refuse(`a RANGE frame with an offset, where BigQuery cannot put NULL ${first ? 'first after DESC' : 'last after ASC'}`);
    return `${at(x, ADD)} IS NULL${dir}, ${x.sql}${dir}`;
  }
}
