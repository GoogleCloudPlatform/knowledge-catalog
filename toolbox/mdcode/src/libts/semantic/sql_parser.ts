// The SQL engine kcmd reads and translates expressions with: the
// @polyglot-sql/sdk Rust/WASM engine, bundled into the tool. The readers here
// read an OSSIE_SQL_2026 text with ossie_parser.ts instead, and never hand it
// to the engine.
//
// Loading the engine is asynchronous and happens once per process, through
// `loadSqlEngine`. Parsing is synchronous after that, so the validators that
// read expressions stay synchronous: a command that runs them loads the engine
// first, and so does a test.

import {readFileSync} from 'node:fs';

import {OSSIE_SQL} from './ir';
import {shownName, upperAscii} from './names';
import {OSSIE_RESERVED, OssieFrameBound, OssieIdentifier, OssieNode, ossieNodes, ossieReferences, ossieSoleReference, OssieSpan, ossieTree, OssieWindow, parseOssie, tokenizeOssie} from './ossie_parser';

// The subset of the @polyglot-sql/sdk `/manual` surface kcmd uses. Declared
// locally because the package's `/manual` subpath does not re-export its named
// bindings through tsc under this project's CommonJS/nodenext setting; the
// dynamic import is cast to this shape.
export interface PolyglotEngine {
  init(opts: {wasmUrl: string}): Promise<void>;
  transpile(sql: string, read: string, write: string):
      {success: boolean; sql?: string[]; error?: string};
  parse(sql: string, dialect: string):
      {success: boolean; ast?: unknown[]; error?: string};
  // Writes each tree in `ast` as SQL in `dialect`. A tree is a statement
  // from `parse` or an expression from `sqlExpressionTree`.
  generate(ast: unknown[], dialect: string):
      {success: boolean; sql?: string[]; error?: string};
  // On failure, `errorStart` is where the text the engine cannot read starts.
  // It counts Unicode code points, as a token's `span` does, though the SDK's
  // type declarations call both byte offsets. The MySQL comment row with an
  // emoji in transpile.polyglot.test.ts checks it.
  tokenize(sql: string, dialect: string):
      {success: boolean; tokens?: SqlToken[]; error?: string; errorStart?: number};
}

// A token the engine reads, as the engine returns it. `token_type` is the
// engine's kind, such as `VAR`, `QUOTED_IDENTIFIER`, `DOT` or `STRING`. `text`
// is the token as written, except that a quoted identifier or a string literal
// gives what is inside its quotes. `span` counts Unicode code points from the
// start of the text, end exclusive. The comments the tokenizer skipped are
// attached to the token after them or before them.
export interface SqlToken {
  token_type: string;
  text: string;
  span: {start: number; end: number};
  comments: string[];
  trailing_comments: string[];
}

// The engine, initialized once and shared process-wide. Under Bun, the
// Rust/WASM blob is embedded into the standalone binary via `import(...,
// {with: {type: 'file'}})` (statically analyzable, so bundled); under Node.js,
// it is resolved from `node_modules` via `require.resolve(...)`. In both
// cases the bytes are handed to `init()` via the `/manual` entry so the same
// loader works inside a `bun --compile` binary and a standard npm install.
let enginePromise: Promise<PolyglotEngine>|undefined;
let loadedEngine: PolyglotEngine|undefined;

export function loadSqlEngine(): Promise<PolyglotEngine> {
  if (!enginePromise) {
    enginePromise = (async () => {
      const wasmPath = 'Bun' in globalThis ?
          (await import(
               '@polyglot-sql/sdk/polyglot_sql.wasm', {with: {type: 'file'}}))
              .default :
          require.resolve('@polyglot-sql/sdk/polyglot_sql.wasm');
      const engine =
          await import('@polyglot-sql/sdk/manual') as unknown as PolyglotEngine;
      await engine.init({wasmUrl: readFileSync(wasmPath) as unknown as string});
      loadedEngine = guardedEngine(engine);
      return loadedEngine;
    })().catch(err => {
      // Don't cache the failure: a transient init error (e.g. a failed read)
      // must not permanently disable the engine for a long-lived process.
      // Clear the memo so the next call retries, then propagate.
      enginePromise = undefined;
      throw err;
    });
  }
  return enginePromise;
}

// The engine loadSqlEngine has loaded, or undefined before it has.
export function loadedSqlEngine(): PolyglotEngine|undefined {
  return loadedEngine;
}

// `engine` as kcmd calls it. The engine prints a message to the console when
// it panics on a text, and then reports the text unread; no call lets that
// message through. Parse and transpile report a text the engine's parser
// cannot take (see parserTakes) unread without handing it to the engine.
function guardedEngine(engine: PolyglotEngine): PolyglotEngine {
  const refused = {success: false, error: "kcmd's SQL parser cannot read the text"};
  return {
    init: opts => engine.init(opts),
    transpile: (sql, read, write) => withoutEngineMessages(
        () => parserTakes(engine, sql, read) ? engine.transpile(sql, read, write) : refused),
    parse: (sql, dialect) => withoutEngineMessages(
        () => parserTakes(engine, sql, dialect) ? engine.parse(sql, dialect) : refused),
    generate: (ast, dialect) => withoutEngineMessages(() => engine.generate(ast, dialect)),
    tokenize: (sql, dialect) => withoutEngineMessages(() => engine.tokenize(sql, dialect)),
  };
}

// Whether the engine's parser takes `sql`, a text in the engine's dialect
// `dialect`, by the engine's tokens, so outside strings, quoted names and
// comments. The parser never returns on a type it does not know followed by a
// parenthesis the text leaves open, as in `CAST(amount AS BIGNUMERIC(40, 10`,
// so it takes no text whose parentheses do not pair. The T-SQL parser panics on
// a bare IF before a parenthesis, as in `IF(a, b, c)`, and each panic damages
// the engine. T-SQL has no IF function, so it takes no such T-SQL text. True
// when the engine cannot tokenize `sql`, since its parser then stops there too.
function parserTakes(engine: PolyglotEngine, sql: string, dialect: string): boolean {
  const tokens = engine.tokenize(sql, dialect).tokens ?? [];
  let depth = 0;
  for (const [i, t] of tokens.entries()) {
    if (dialect === 'tsql' && t.token_type === 'IF' && tokens[i + 1]?.token_type === 'L_PAREN') return false;
    if (t.token_type === 'L_PAREN') depth++;
    else if (t.token_type === 'R_PAREN' && --depth < 0) return false;
  }
  return depth === 0;
}

// Runs `read` and drops the message the engine prints to the console when it
// panics on a text.
function withoutEngineMessages<T>(read: () => T): T {
  const error = console.error;
  console.error = () => {};
  try {
    return read();
  } finally {
    console.error = error;
  }
}

// The engine's dialect for each kcmd dialect. The engine has no Spanner
// dialect, so Spanner's GoogleSQL is read as BigQuery's.
const PARSER_DIALECTS: Record<string, string> = {
  ANSI_SQL: 'generic',
  BIGQUERY: 'bigquery',
  SPANNER: 'bigquery',
  POSTGRES: 'postgresql',
  ALLOYDB: 'postgresql',
  MYSQL: 'mysql',
  SQLSERVER: 'tsql',
  SNOWFLAKE: 'snowflake',
  DATABRICKS: 'databricks',
};

// A column an expression reads: its name, and the qualifier written before it,
// if any, each without its quotes. `quotedQualifier` and `quotedName` are set
// when the text writes that part in quotes, as `` `orders`.amount `` writes
// the qualifier. `written` is the reference rebuilt from its two parts, each
// in the quotes the text gives it. It keeps no comment between the parts and
// no struct path beyond the column. A name the text quotes in two ways takes
// its first spelling. `written` is set when the column has a qualifier and
// the text quotes either part.
export interface SqlColumn {
  qualifier?: string;
  name: string;
  quotedQualifier?: true;
  quotedName?: true;
  written?: string;
}

// A part of a reference: its name, whether quotes wrap it, and the part as
// written, quotes included, when known.
interface ReferencePart {
  name: string;
  quoted?: boolean;
  written?: string;
}

// The column a reference whose parts are `qualifier`, if any, and `name`
// reads.
function columnOf(
    qualifier: ReferencePart|undefined, name: ReferencePart): SqlColumn {
  const written = qualifier && (qualifier.quoted || name.quoted) &&
          qualifier.written !== undefined ?
      `${qualifier.written}.${name.written ?? name.name}` :
      undefined;
  return {
    ...(qualifier ? {qualifier: qualifier.name} : {}),
    name: name.name,
    ...(qualifier?.quoted ? {quotedQualifier: true} : {}),
    ...(name.quoted ? {quotedName: true} : {}),
    ...(written !== undefined ? {written} : {}),
  };
}

// `columns`, read from `expression` in `dialect`, with `written` set on each
// one that has a qualifier and a quoted part. Each quoted part is written as
// the text first writes that name in quotes. A quoted part whose spelling the
// tokens do not give is written without quotes.
export function withWritten(
    columns: SqlColumn[], expression: string, dialect: string): SqlColumn[] {
  const rebuilt = (c: SqlColumn) =>
      c.qualifier !== undefined && (c.quotedQualifier || c.quotedName);
  if (!columns.some(rebuilt)) return columns;
  const chars = Array.from(expression);
  const spelled = new Map<string, string>();
  for (const t of sqlTokens(expression, dialect) ?? []) {
    if (t.token_type === 'QUOTED_IDENTIFIER' && !spelled.has(t.text)) {
      spelled.set(t.text, chars.slice(t.span.start, t.span.end).join(''));
    }
  }
  const part = (name: string, quoted?: true) =>
      quoted ? spelled.get(name) ?? name : name;
  return columns.map(c => rebuilt(c) ? {
    ...c,
    written: `${part(c.qualifier!, c.quotedQualifier)}.${
        part(c.name, c.quotedName)}`,
  } : c);
}

// Every column `expression` reads, in the order written, or undefined when the
// engine cannot read it as one expression in `dialect`. An empty expression
// reads none. A struct path reads as
// its first two parts, so `orders.address.city` reads the column `address`
// qualified by `orders`. A function namespace such as `NET` in
// `NET.HOST(orders.url)` is not a column, and the expression a chained call
// applies to, such as `(orders.name)` in `(orders.name).UPPER()`, is read.
// Throws when the engine is not loaded, except for an OSSIE_SQL_2026 text,
// which the Ossie parser reads.
export function sqlColumns(expression: string, dialect: string): SqlColumn[]|
    undefined {
  if (isOssie(dialect)) {
    if (!expression.trim()) return [];
    const tree = ossieTree(expression);
    return tree ? ossieReferences(tree).map(
                      ([first, second]) => second ? columnOf(first, second) :
                                                    columnOf(undefined, first)) :
                  undefined;
  }
  const tree = sqlExpressionTree(expression, dialect);
  if (!expression.trim()) return [];
  if (!tree) return undefined;
  const columns: SqlColumn[] = [];
  collectColumns(tree, columns, new Set(),
                 PARSER_DIALECTS[dialect.toUpperCase()] ?? 'generic');
  return withWritten(columns, expression, dialect);
}

// The column `expression` is, read in `dialect`, when it is one column and
// nothing else, perhaps in parentheses: `orders.amount`, `` (`order`) `` or
// `amount`, but not a struct path such as `orders.address.city` or any other
// expression. Undefined otherwise, or when the engine cannot read it. Throws
// when the engine is not loaded, except for an OSSIE_SQL_2026 text, which the
// Ossie parser reads.
export function soleColumn(expression: string, dialect: string): SqlColumn|
    undefined {
  if (isOssie(dialect)) {
    const parts = ossieSoleReference(ossieTree(expression));
    if (!parts) return undefined;
    const [first, second] = parts;
    return second ? columnOf(first, second) : columnOf(undefined, first);
  }
  let tree = sqlExpressionTree(expression, dialect);
  const kind = (node: any) =>
      node && Object.keys(node).length === 1 ? Object.keys(node)[0] : undefined;
  while (kind(tree) === 'paren') tree = tree.paren.this;
  if (kind(tree) !== 'column') return undefined;
  const columns = sqlColumns(expression, dialect);
  return columns?.length === 1 ? columns[0] : undefined;
}

// The engine's tree of `expression` read as one expression in `dialect`, or
// undefined when it cannot be read so or is empty. A text that starts with a
// keyword, such as `Order.amount`, is read again inside parentheses on lines
// of their own, so a trailing `--` comment stays inside. A MySQL text is read
// with its comments as MySQL reads them, as mysqlForEngine writes it. An
// OSSIE_SQL_2026 text has no engine tree, so it gives undefined.
export function sqlExpressionTree(expression: string, dialect: string): any {
  if (isOssie(dialect)) return undefined;
  if (!loadedEngine) {
    throw new Error(
        'the SQL parser is not loaded; call loadSqlEngine() first');
  }
  if (!expression.trim()) return undefined;
  const engineDialect = PARSER_DIALECTS[dialect.toUpperCase()] ?? 'generic';
  const text = engineDialect === 'mysql' ? mysqlForEngine(expression) : expression;
  const ast: any = oneExpression(engineDialect, `SELECT ${text}`) ??
      oneExpression(engineDialect, `SELECT (\n${text}\n)`, 'paren');
  return ast?.select.expressions[0];
}

// `sql`, a MySQL text, with each comment marker written so that the engine
// reads it as MySQL does. Throws when the engine is not loaded.
export function mysqlForEngine(sql: string): string {
  return mysqlForEngineAt(sql).text;
}

// Returns `text`, which is `sql`, a MySQL text, as mysqlForEngine writes it.
// `from[i]` is the index in `sql` of code point i of `text`. `tokens` holds the
// engine's tokens of `text` when one call to tokenize read all of it. Each
// change can turn the rest of the text into code or into a comment, so the
// first one goes first. The engine then reads again from the start of the gap
// or token that held the marker, up to the end of the line of the next marker.
// When a string or a comment is still open there, which a token placed after
// the line shows, the engine reads to the end of the text.
function mysqlForEngineAt(sql: string):
    {text: string; from: number[]; tokens?: SqlToken[]} {
  if (!loadedEngine) {
    throw new Error(
        'the SQL parser is not loaded; call loadSqlEngine() first');
  }
  const chars = [...sql];
  const from = chars.map((_, i) => i);
  // No string or comment is open at `start`, and every marker before it is
  // written as MySQL reads it.
  let start = 0;
  let end = lineOfMarker(chars, start);
  while (end !== undefined) {
    const probe = end < chars.length ? '\n1' : '';
    let res = loadedEngine.tokenize(chars.slice(start, end).join('') + probe, 'mysql');
    // When the engine cannot tokenize the text, such as at an unclosed quote in
    // a # comment, it reads the text before the point where it stopped.
    let read = end;
    let open = false;
    if (!res.success && res.errorStart !== undefined) {
      read = Math.min(end, start + res.errorStart);
      res = loadedEngine.tokenize(chars.slice(start, read).join(''), 'mysql');
    } else if (res.success && probe) {
      open = res.tokens?.at(-1)?.span.start !== end - start + 1;
      if (!open) res.tokens!.pop();
    }
    if (!res.success) break;
    const tokens = (res.tokens ?? []).map(t => ({
      ...t, span: {...t.span, start: t.span.start + start, end: t.span.end + start},
    }));
    const fix = mysqlMisreadComment(chars, tokens, start, read);
    if (fix === 'open' || (!fix && (read < end || open))) {
      // A string or a comment runs past `end`, or the text cannot be read.
      if (end === chars.length) break;
      end = chars.length;
    } else if (!fix) {
      if (start === 0 && end === chars.length) {
        return {text: chars.join(''), from, tokens};
      }
      start = end;
      end = lineOfMarker(chars, start);
    } else {
      // Each part takes the place of one code point.
      const written = fix.parts.flatMap(
          (part, k) => [...part].map(c => ({c, at: from[fix.at + k]})));
      chars.splice(fix.at, fix.parts.length, ...written.map(w => w.c));
      from.splice(fix.at, fix.parts.length, ...written.map(w => w.at));
      start = fix.restart;
      end = lineOfMarker(chars, fix.at);
    }
  }
  return {text: chars.join(''), from};
}

// The end of the line that holds the first #, -- or /* in `chars` at or after
// `start`, or undefined when there is none. Only these can start a comment
// the engine reads another way than MySQL.
function lineOfMarker(chars: string[], start: number): number|undefined {
  for (let i = start; i < chars.length; i++) {
    const two = chars[i] + chars[i + 1];
    if (chars[i] === '#' || two === '--' || two === '/*') {
      const n = chars.indexOf('\n', i);
      return n < 0 ? chars.length : n;
    }
  }
  return undefined;
}

// The first comment marker in `chars` between `start` and `read` that the
// engine reads another way than MySQL, given the engine's `tokens` of that
// text, the parts written in place of its code points, and the start of the
// gap or token that holds it, where the engine has nothing open. 'open' when a
// comment is still open at `read`, and undefined when there is neither. MySQL
// starts a -- comment only before whitespace, so `3--1` is 3 - -1, and starts
// one at a # outside a string or a quoted name. MySQL ends a block comment at
// the first */, where the engine nests block comments, so a /* inside a block
// comment is written as `/ *`. The gaps between the tokens hold the engine's
// comments.
function mysqlMisreadComment(
    chars: string[], tokens: SqlToken[], start: number,
    read: number): {at: number; parts: string[]; restart: number}|'open'|undefined {
  const quoted = (type: string) =>
      type.endsWith('STRING') || type === 'QUOTED_IDENTIFIER' || type === 'HINT';
  // Whether `chars[i]` is whitespace or past the end, as MySQL needs after
  // the dashes of a -- comment.
  const spaced = (i: number) => (chars[i] ?? '').trim() === '';
  for (const t of [...tokens, undefined]) {
    const end = t?.span.start ?? read;
    for (let i = start; i < end; i++) {
      const two = chars[i] + (chars[i + 1] ?? '');
      if (two === '/*') {
        i += 2;
        while (i < end && chars[i] + chars[i + 1] !== '*/') {
          if (chars[i] + chars[i + 1] === '/*') return {at: i, parts: ['/', ' *'], restart: start};
          i++;
        }
        if (i >= end) return 'open';
        i++;
      } else if (two === '--' && !spaced(i + 2)) {
        return {at: i, parts: [' -', ' -'], restart: start};
      } else if (two === '--') {
        const n = chars.indexOf('\n', i);
        i = n < 0 || n > end ? end : n;
      }
    }
    if (!t) return undefined;
    const hash = chars.slice(t.span.start, t.span.end).indexOf('#');
    if (hash >= 0 && !quoted(t.token_type)) {
      const at = t.span.start + hash;
      return {at, parts: [spaced(at + 1) ? ' --' : ' -- '], restart: t.span.start};
    }
    start = t.span.end;
  }
  return undefined;
}

// The parsed statement when `sql` is a `SELECT` of exactly one expression and
// nothing else: no alias, no `FROM`, `WHERE`, `DISTINCT` or other clause. The
// expression is of node kind `kind` when given. Undefined otherwise.
function oneExpression(dialect: string, sql: string, kind?: string): unknown {
  const res = loadedEngine!.parse(sql, dialect);
  if (!res.success || res.ast?.length !== 1) return undefined;
  const select = (res.ast[0] as any)?.select;
  const items = select?.expressions;
  if (!Array.isArray(items) || items.length !== 1) return undefined;
  const itemKind = Object.keys(items[0] ?? {})[0];
  if (itemKind === 'alias' || (kind && itemKind !== kind)) return undefined;
  // Inside the parentheses, `x AS y` reads as an alias too.
  const inner = itemKind === 'paren' ? items[0].paren?.this : undefined;
  if (inner && Object.keys(inner)[0] === 'alias') return undefined;
  const isEmpty = (v: unknown) => v === null || v === undefined ||
      v === false || (Array.isArray(v) && v.length === 0) ||
      (typeof v === 'object' && Object.keys(v as object).length === 0);
  for (const [key, value] of Object.entries(select)) {
    if (key !== 'expressions' && !isEmpty(value)) return undefined;
  }
  return res.ast[0];
}

// Functions whose first argument is a date-part unit (such as `DAY` or `MONTH`)
// that the parser represents as an unquoted bare `column` node in MySQL,
// Databricks, T-SQL or generic ANSI SQL.
const LEADING_DATE_PART_FUNCTIONS = new Set([
  'DATEDIFF',
  'DATEADD',
  'DATE_ADD',
  'DATE_BUCKET',
  'DATE_DIFF',
  'TIMESTAMPDIFF',
  'TIMESTAMPADD',
]);

// In BigQuery (and Spanner), these take a column first, as in
// `DATE_DIFF(end_col, start_col, DAY)` or `DATE_BUCKET(d, INTERVAL 7 DAY)`, so
// their first argument is a column even when its name matches a short unit
// such as `d`.
const BIGQUERY_TRAILING_UNIT_FUNCTIONS =
    new Set(['DATE_ADD', 'DATE_BUCKET', 'DATE_DIFF']);

// BigQuery functions that take a date part, with the date part's argument, as
// in `DATE_TRUNC(d, MONTH)` or `DATE_DIFF(a, b, WEEK(MONDAY))`. Under the
// `SAFE.` prefix the engine reads that date part as a column.
const BIGQUERY_DATE_PART_ARGUMENTS = new Map([
  ['DATE_DIFF', 2], ['DATETIME_DIFF', 2], ['TIMESTAMP_DIFF', 2],
  ['TIME_DIFF', 2], ['DATE_TRUNC', 1], ['DATETIME_TRUNC', 1],
  ['TIMESTAMP_TRUNC', 1], ['TIME_TRUNC', 1], ['LAST_DAY', 1],
]);

const DATE_PART_KEYWORDS = new Set([
  'YEAR',        'YEARS',        'YYYY',        'YY',          'QUARTER',
  'QUARTERS',    'QQ',           'Q',           'MONTH',       'MONTHS',
  'MM',          'M',            'WEEK',        'WEEKS',       'WK',
  'WW',          'DAYOFYEAR',    'DY',          'DOY',         'DAY',
  'DAYS',        'DD',           'D',           'DAYOFWEEK',   'DW',
  'WEEKDAY',     'HOUR',         'HOURS',       'HH',          'MINUTE',
  'MINUTES',     'MI',           'N',           'SECOND',      'SECONDS',
  'SS',          'S',            'MILLISECOND', 'MILLISECONDS', 'MS',
  'MICROSECOND', 'MICROSECONDS', 'US',          'NANOSECOND',  'NANOSECONDS',
  'NS',          'ISOWEEK',      'ISOYEAR',
]);

function collectColumns(
    node: unknown, out: SqlColumn[], bound: ReadonlySet<string>,
    dialect: string): void {
  const bigQuery = dialect === 'bigquery';
  if (Array.isArray(node)) {
    for (const item of node) {
      collectColumns(item, out, bound, dialect);
    }
    return;
  }
  if (!node || typeof node !== 'object') return;
  const obj = node as Record<string, any>;
  const keys = Object.keys(obj);
  if (keys.length === 1 && keys[0] === 'column' &&
      typeof obj.column?.name?.name === 'string') {
    const qualifier = obj.column.table?.name;
    if (bound.has(typeof qualifier === 'string' ?
                      boundKey(obj.column.table, dialect, true) :
                      boundKey(obj.column.name, dialect))) {
      return;
    }
    out.push(columnOf(
        typeof qualifier === 'string' ? obj.column.table : undefined,
        obj.column.name));
    return;
  }
  if (keys.length === 1 && keys[0] === 'dot') {
    // A struct path reads as its first two parts. The engine reads `Time.hour`
    // as a field of a column named `Time`, because `Time` is also a type name,
    // so the first part is still the qualifier.
    let inner = obj.dot;
    while (inner?.this && Object.keys(inner.this).length === 1 &&
           inner.this.dot) {
      inner = inner.this.dot;
    }
    const column = inner?.this?.column;
    if (typeof column?.name?.name === 'string') {
      const qualifier = column.table?.name;
      if (typeof qualifier === 'string') {
        if (!bound.has(boundKey(column.table, dialect, true))) {
          out.push(columnOf(column.table, column.name));
        }
      } else if (typeof inner.field?.name === 'string') {
        if (!bound.has(boundKey(column.name, dialect, true))) {
          out.push(columnOf(column.name, inner.field));
        }
      }
      return;
    }
    collectColumns(obj.dot?.this, out, bound, dialect);
    return;
  }
  if (keys.length === 1 && keys[0] === 'method_call') {
    // In `NET.HOST(x)` and `my_project.my_dataset.my_udf(x)` the part before
    // the dot is a bare name path that names a function namespace, so it is not
    // read. In T-SQL, `orders.geo.STLength()` calls a method of the column
    // `orders.geo`, so a receiver written as a qualified column is read. Any
    // other receiver is the expression a chained call applies to, as in
    // `(orders.name).UPPER()` or `LOWER(orders.name).TRIM()`, and it is.
    const receiver = obj.method_call?.this;
    const columnMethod = dialect === 'tsql' &&
        typeof receiver?.column?.table?.name === 'string';
    if (columnMethod || !isNamePath(receiver)) {
      collectColumns(receiver, out, bound, dialect);
    }
    collectColumns(obj.method_call?.args, out, bound, dialect);
    return;
  }
  if (keys.length === 1 && keys[0] === 'function') {
    const fnName = String(obj.function?.name ?? '').toUpperCase();
    const hasLeadingUnit = LEADING_DATE_PART_FUNCTIONS.has(fnName) &&
        !(bigQuery && BIGQUERY_TRAILING_UNIT_FUNCTIONS.has(fnName));
    const args: unknown[] =
        Array.isArray(obj.function?.args) ? obj.function.args : [];
    const col0 = (args[0] as any)?.column;
    if (hasLeadingUnit && args.length >= 3 && col0 &&
        col0.table == null && col0.name?.quoted === false &&
        typeof col0.name?.name === 'string' &&
        DATE_PART_KEYWORDS.has(col0.name.name.toUpperCase())) {
      for (const arg of args.slice(1)) {
        collectColumns(arg, out, bound, dialect);
      }
      return;
    }
    const part = bigQuery && fnName.startsWith('SAFE.') ?
        BIGQUERY_DATE_PART_ARGUMENTS.get(fnName.slice('SAFE.'.length)) :
        undefined;
    if (part !== undefined && isDatePart(args[part])) {
      collectColumns(args.filter((_, i) => i !== part), out, bound, dialect);
      return;
    }
  }
  if (keys.length === 1 && keys[0] === 'lambda') {
    const next = new Set(bound);
    // The engine marks a quoted lambda parameter unquoted, so a parameter
    // binds its name both as written and as its database folds it.
    for (const p of obj.lambda?.parameters ?? []) {
      if (typeof p?.name === 'string') {
        next.add(boundKey(p, dialect)).add(boundKey({...p, quoted: true}, dialect));
      }
    }
    collectColumns(obj.lambda?.body, out, next, dialect);
    return;
  }
  if (keys.length === 1 && keys[0] === 'select') {
    const select = obj.select;
    const next = new Set(bound);
    for (const cte of select?.with?.ctes ?? []) {
      if (typeof cte?.alias?.name === 'string') next.add(boundKey(cte.alias, dialect, true));
      collectColumns(cte?.this, out, next, dialect);
    }
    for (const expr of select?.from?.expressions ?? []) {
      collectColumns(expr, out, next, dialect);
      addSourceAliases(expr, next, dialect);
    }
    // Inside a subquery with its own `FROM` clause, a bare identifier in the
    // remaining clauses may come from that `FROM` source (e.g. a derived
    // table's column or an unaliased `UNNEST` field), so only qualified
    // references outside `next` are kept.
    const target: SqlColumn[] = select?.from ? [] : out;
    for (const join of select?.joins ?? []) {
      addSourceAliases(join?.this, next, dialect);
      collectColumns(join, target, next, dialect);
    }
    for (const item of select?.expressions ?? []) {
      if (typeof item?.alias?.alias?.name === 'string') {
        next.add(boundKey(item.alias.alias, dialect));
      }
    }
    for (const [k, v] of Object.entries(select ?? {})) {
      if (k !== 'with' && k !== 'from' && k !== 'joins') {
        collectColumns(v, target, next, dialect);
      }
    }
    if (select?.from) {
      out.push(...target.filter(c => c.qualifier !== undefined));
    }
    return;
  }
  for (const value of Object.values(obj)) {
    collectColumns(value, out, bound, dialect);
  }
}

// Whether `node` is a date part written as a bare name, such as `DAY`, or as
// `WEEK(MONDAY)`.
function isDatePart(node: any): boolean {
  const col = node?.column;
  if (col) {
    return col.table == null && col.name?.quoted === false &&
        typeof col.name?.name === 'string' &&
        DATE_PART_KEYWORDS.has(col.name.name.toUpperCase());
  }
  return String(node?.function?.name ?? '').toUpperCase() === 'WEEK';
}

function addSourceAliases(source: any, bound: Set<string>, dialect: string): void {
  if (typeof source?.alias?.alias?.name === 'string') {
    bound.add(boundKey(source.alias.alias, dialect, true));
  }
  const inner = source?.alias?.this ?? source;
  for (const kind of ['unnest', 'table', 'subquery']) {
    const node = inner?.[kind];
    if (typeof node?.alias?.name === 'string') bound.add(boundKey(node.alias, dialect, true));
    if (typeof node?.offset_alias?.name === 'string') {
      bound.add(boundKey(node.offset_alias, dialect));
    }
  }
}

// `id`, the parser's tree of a name in a text of the engine's `dialect`, in the
// form two names share when the dialect's database reads them as one name.
// PostgreSQL folds a name written without quotes to lower case, and Snowflake
// and standard SQL fold it to upper case; each keeps a quoted name as
// written. MySQL matches a table's alias or a CTE's name (`table`) in the case
// written. The other databases match a name in any case.
function boundKey(id: any, dialect: string, table = false): string {
  const name = String(id.name);
  if (dialect === 'mysql' && table) return name;
  if (dialect === 'postgresql') return id.quoted ? name : name.toLowerCase();
  if (dialect === 'snowflake' || dialect === 'generic') {
    return id.quoted ? name : name.toUpperCase();
  }
  return name.toLowerCase();
}

// Whether `node` is a name or a dotted run of names, such as `NET` or
// `my_project.my_dataset`, with no other expression inside it.
function isNamePath(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  const obj = node as Record<string, any>;
  const keys = Object.keys(obj);
  if (keys.length !== 1) return false;
  if (keys[0] === 'column') return true;
  return keys[0] === 'dot' && isNamePath(obj.dot?.this);
}

// The tokens of `expression` in `dialect`, or undefined when the engine cannot
// tokenize it. A MySQL text is read with its comments as MySQL reads them, and
// each span still counts from the start of `expression`. Throws when the
// engine is not loaded, except for an OSSIE_SQL_2026 text, which the Ossie
// parser reads.
export function sqlTokens(expression: string, dialect: string): SqlToken[]|undefined {
  if (isOssie(dialect)) return ossieTokens(expression);
  if (!loadedEngine) {
    throw new Error(
        'the SQL parser is not loaded; call loadSqlEngine() first');
  }
  const engineDialect = PARSER_DIALECTS[dialect.toUpperCase()] ?? 'generic';
  if (engineDialect !== 'mysql') {
    const res = loadedEngine.tokenize(expression, engineDialect);
    return res.success ? res.tokens ?? [] : undefined;
  }
  const at = mysqlForEngineAt(expression);
  const res = at.tokens ? {success: true, tokens: at.tokens} :
                          loadedEngine.tokenize(at.text, engineDialect);
  return res.success ? (res.tokens ?? []).map(t => ({
    ...t,
    span: {...t.span, start: at.from[t.span.start], end: at.from[t.span.end - 1] + 1},
  })) : undefined;
}

// Whether `dialect` is OSSIE_SQL_2026, which ossie_parser.ts reads.
function isOssie(dialect: string): boolean {
  return dialect.toUpperCase() === OSSIE_SQL;
}

// The engine's kind of each symbol of an OSSIE_SQL_2026 text.
const OSSIE_SYMBOL_TYPES: Readonly<Record<string, string>> = {
  '(': 'L_PAREN', ')': 'R_PAREN', '.': 'DOT', ',': 'COMMA', '+': 'PLUS',
  '-': 'DASH', '*': 'STAR', '/': 'SLASH', '%': 'PERCENT', '=': 'EQ',
  '<>': 'NEQ', '<': 'LT', '<=': 'LTE', '>': 'GT', '>=': 'GTE', '||': 'D_PIPE',
};

// The tokens of `expression`, an OSSIE_SQL_2026 text, as tokenizeOssie reads
// them, in the form the engine gives: a name is a `VAR`, a keyword is its own
// kind, and each comment is attached to the token after it, or to the last
// token when none follows. Undefined when a character starts no token, or
// when a `/*` has no `*/` after it, which tokenizeOssie reads as the tokens
// `/` and `*` followed by the words of the comment.
function ossieTokens(expression: string): SqlToken[]|undefined {
  const read = tokenizeOssie(expression);
  if ('error' in read ||
      read.tokens.some(t => t.written === '/' && expression[t.end] === '*')) {
    return undefined;
  }
  // The offset in code points of each code unit. Each unit adds one code
  // point, except the first unit of a surrogate pair, where codePointAt reads
  // a code point above U+FFFF.
  const points: number[] = [];
  let point = 0;
  for (let i = 0; i < expression.length; i++) {
    points.push(point);
    if (expression.codePointAt(i)! <= 0xffff) point++;
  }
  points.push(point);
  let next = 0;
  const tokens = read.tokens.map(t => {
    const before: string[] = [];
    while (next < read.comments.length && read.comments[next].end <= t.start) {
      before.push(read.comments[next++].written);
    }
    return {
      token_type: t.type === 'name'   ? 'VAR' :
          t.type === 'quoted'         ? 'QUOTED_IDENTIFIER' :
          t.type === 'string'         ? 'STRING' :
          t.type === 'number'         ? 'NUMBER' :
          t.type === 'keyword'        ? t.value :
                                        OSSIE_SYMBOL_TYPES[t.value],
      text: t.type === 'quoted' || t.type === 'string' ? t.value : t.written,
      span: {start: points[t.start], end: points[t.end]},
      comments: before,
      trailing_comments: [] as string[],
    };
  });
  tokens.at(-1)?.trailing_comments.push(...read.comments.slice(next).map(c => c.written));
  return tokens;
}

// Whether `expression` holds no SQL in `dialect`: it is empty, only whitespace
// or only comments. False when the engine cannot read it. Throws when the
// engine is not loaded, except for an OSSIE_SQL_2026 text, which the Ossie
// parser reads.
export function holdsNoSql(expression: string, dialect: string): boolean {
  return sqlTokens(expression, dialect)?.length === 0;
}

// `expression` with its comments removed, as the engine reads them in
// `dialect`. Comments between two tokens become one space, or nothing when
// either token is a `.`, so `orders/* c */.amount` reads `orders.amount`.
// Comments before the first token or after the last are dropped. The rest of
// the text stays as written. Returns `expression` itself when it has no
// comment, holds nothing but comments, or the engine cannot read it. Throws
// when the engine is not loaded, except for an OSSIE_SQL_2026 text, which the
// Ossie parser reads.
export function withoutComments(expression: string, dialect: string): string {
  const tokens = sqlTokens(expression, dialect);
  if (!tokens?.some(t => t.comments.length || t.trailing_comments.length)) {
    return expression;
  }
  const chars = Array.from(expression);
  let out = '';
  let end = 0;
  let previous = '';
  for (const t of tokens) {
    // The text between two tokens is whitespace and comments.
    const between = chars.slice(end, t.span.start).join('');
    const text = chars.slice(t.span.start, t.span.end).join('');
    if (out) {
      if (between.trim() === '') out += between;
      else if (previous !== '.' && text !== '.') out += ' ';
    }
    out += text;
    previous = text;
    end = t.span.end;
  }
  return out;
}

// What validateOssieSql finds in a 0.3.0 `sql`: its tree when the load takes
// it, or else the problem that refuses it.
export type OssieSqlCheck = {ok: true; tree: OssieNode}|{error: string};

// What a function the spec lists is: an aggregate, which a field's `sql` calls
// only with OVER; a window function, which every `sql` calls only with OVER;
// AGG, which only a metric calls; or a scalar function.
type OssieFunctionKind = 'aggregate'|'window'|'agg'|'scalar';

// The calls the spec writes for a function: the fewest and most arguments
// (`most` is Infinity for a list, as in `COALESCE(expr1, expr2, ...)`), and
// the forms its tables write, which a refusal shows. `star` marks COUNT(*).
interface OssieShape {
  readonly fewest: number;
  readonly most: number;
  readonly forms: readonly string[];
  readonly star: boolean;
}

// A function the spec lists: its kind and, when the spec writes its calls,
// their shape.
interface OssieFunction {
  readonly kind: OssieFunctionKind;
  readonly shape?: OssieShape;
}

// Each of `forms`, a form the spec writes such as `ROUND(x, d)`, or a bare
// name for a function with no form, as [its name, its kind, the form].
const ofKind = (kind: OssieFunctionKind, ...forms: string[]) =>
    forms.map(form => [form.split('(')[0], kind, form] as const);

// The functions `entries` give, by name, each with the shape of the forms
// written for it: a function takes as many arguments as one of its forms
// writes, and more when that form ends in `...`, or, for a name in `fewest`,
// as few as `fewest` gives.
function functionTable(
    entries: ReadonlyArray<readonly [string, OssieFunctionKind, string]>,
    fewest: ReadonlyMap<string, number>): ReadonlyMap<string, OssieFunction> {
  const table = new Map<string, OssieFunction>();
  for (const [name, kind, form] of entries) {
    const before = table.get(name)?.shape;
    if (!form.includes('(')) {
      table.set(name, {kind});
      continue;
    }
    const inside = form.slice(form.indexOf('(') + 1, form.indexOf(')'));
    const args = inside ? inside.split(', ') : [];
    const listed = args.at(-1) === '...';
    const count = listed ? args.length - 1 : args.length;
    table.set(name, {
      kind,
      shape: {
        fewest: fewest.get(name) ?? Math.min(before?.fewest ?? count, count),
        most: Math.max(before?.most ?? 0, listed ? Infinity : count),
        forms: [...before?.forms ?? [], form],
        star: !!before?.star || inside === '*',
      },
    });
  }
  return table;
}

// The functions Apache Ossie's expression_language.md lists, in every
// category (REQUIRED, RECOMMENDED and EXPERIMENTAL), by their names in ASCII
// upper case, as the spec compares function names in any case, each with the
// syntax its table writes. DATE_PART is listed only in a code block, and
// EXISTS_IN only in "Not Supported in Expressions", as the way to filter on a
// subquery, with no form, so it takes any arguments, written here as
// `EXISTS_IN(...)`. AGG's forms are checked with entity-scoped metrics
// (b/591942009), so it has no shape here. The date-part functions
// show a listed part, written as the spec's text writes it ("`DATEDIFF`
// takes it unquoted, as `DATEADD` does ..., while `DATE_TRUNC` takes it as a
// string literal"). LAG and LEAD take their offset and default as optional:
// the spec says window functions "should act consistently with window
// functions in ANSI SQL", whose LAG and LEAD (SQL:2011 6.10) do, and its own
// conformance model writes LAG(amount) and its TPC-DS example LAG(..., 1).
// A refusal still shows the table's form. CAST, TRY_CAST, EXTRACT, CASE and CURRENT_DATE,
// CURRENT_TIME and CURRENT_TIMESTAMP have syntax of their own, so no call
// names them. So has POSITION, so a call of it is refused (see
// vocabularyProblem). METRIC is reserved (see metricReservedMessage).
const OSSIE_FUNCTIONS: ReadonlyMap<string, OssieFunction> = functionTable([
  // Aggregation Functions.
  ...ofKind(
      'aggregate', 'SUM(expr)', 'COUNT(expr)', 'COUNT(*)',
      'COUNT(DISTINCT expr)', 'AVG(expr)', 'MIN(expr)', 'MAX(expr)',
      'STDDEV(expr)', 'STDDEV_POP(expr)', 'STDDEV_SAMP(expr)',
      'VARIANCE(expr)', 'VAR_POP(expr)', 'VAR_SAMP(expr)', 'MEDIAN(expr)',
      'PERCENTILE_CONT(p) WITHIN GROUP (ORDER BY expr)',
      'PERCENTILE_DISC(p) WITHIN GROUP (ORDER BY expr)',
      'APPROX_COUNT_DISTINCT(expr)', 'APPROX_PERCENTILE(expr, p)'),
  // Measure Evaluation.
  ...ofKind('agg', 'AGG'),
  // Date/Time Functions.
  ...ofKind(
      'scalar', 'YEAR(date_expr)', 'QUARTER(date_expr)', 'MONTH(date_expr)',
      'DAY(date_expr)', 'DAYOFYEAR(date_expr)', 'HOUR(timestamp_expr)',
      'MINUTE(timestamp_expr)', 'SECOND(timestamp_expr)',
      `DATE_PART('year', date_expr)`, `DATE_TRUNC('month', date_expr)`,
      'DATEADD(day, amount, date_expr)', 'DATEDIFF(day, start_date, end_date)',
      'TO_DATE(string)', 'TO_DATE(string, format)', 'TO_TIMESTAMP(string)',
      'TO_TIMESTAMP(string, format)', 'TO_CHAR(date_expr, format)'),
  // String Functions.
  ...ofKind(
      'scalar', 'CONCAT(str1, str2, ...)', 'LENGTH(str)', 'LOWER(str)',
      'UPPER(str)', 'TRIM(str)', 'LTRIM(str)', 'RTRIM(str)', 'LEFT(str, n)',
      'RIGHT(str, n)', 'SUBSTRING(str, start, length)',
      'REPLACE(str, from, to)', 'SPLIT_PART(str, delimiter, part)',
      'CHARINDEX(substr, str)', 'CONTAINS(str, substr)',
      'STARTSWITH(str, prefix)', 'ENDSWITH(str, suffix)',
      'REGEXP_LIKE(str, pattern)', 'REGEXP_EXTRACT(str, pattern)',
      'REGEXP_REPLACE(str, pattern, replacement)',
      'REGEXP_COUNT(str, pattern)'),
  // Mathematical Functions.
  ...ofKind(
      'scalar', 'ABS(x)', 'ROUND(x, d)', 'FLOOR(x)', 'CEIL(x)', 'CEILING(x)',
      'TRUNC(x, d)', 'TRUNCATE(x, d)', 'MOD(x, y)', 'SIGN(x)', 'POWER(x, y)',
      'SQRT(x)', 'EXP(x)', 'LN(x)', 'LOG(base, x)', 'LOG10(x)', 'SIN(x)',
      'COS(x)', 'TAN(x)', 'ASIN(x)', 'ACOS(x)', 'ATAN(x)', 'ATAN2(y, x)',
      'RADIANS(degrees)', 'DEGREES(radians)', 'PI()', 'GREATEST(x, y, ...)',
      'LEAST(x, y, ...)'),
  // Conditional Functions.
  ...ofKind(
      'scalar', 'IF(condition, true_result, false_result)',
      'IFF(condition, true_result, false_result)', 'NULLIF(expr1, expr2)',
      'COALESCE(expr1, expr2, ...)', 'IFNULL(expr, default)',
      'NVL(expr, default)', 'NVL2(expr, not_null_result, null_result)',
      'ZEROIFNULL(expr)', 'NULLIFZERO(expr)'),
  // Window Functions: ranking and offset functions.
  ...ofKind(
      'window', 'ROW_NUMBER() OVER (...)', 'RANK() OVER (...)',
      'DENSE_RANK() OVER (...)', 'NTILE(n) OVER (...)',
      'PERCENT_RANK() OVER (...)', 'CUME_DIST() OVER (...)',
      'LAG(expr, offset, default) OVER (...)',
      'LEAD(expr, offset, default) OVER (...)', 'FIRST_VALUE(expr) OVER (...)',
      'LAST_VALUE(expr) OVER (...)', 'NTH_VALUE(expr, n) OVER (...)'),
  // Not Supported in Expressions: the alternative to a subquery.
  ...ofKind('scalar', 'EXISTS_IN(...)'),
], new Map([['LAG', 1], ['LEAD', 1]]));

// The aggregates that take DISTINCT: the general set functions of SQL:2003
// (10.9) that the spec lists, and STDDEV and VARIANCE, its names for
// STDDEV_SAMP and VAR_SAMP. The spec: "SUM / COUNT aggregation functions
// support `DISTINCT`".
const DISTINCT_AGGREGATES: ReadonlySet<string> = new Set([
  'SUM', 'COUNT', 'AVG', 'MIN', 'MAX', 'STDDEV', 'STDDEV_POP', 'STDDEV_SAMP',
  'VARIANCE', 'VAR_POP', 'VAR_SAMP',
]);

// The aggregates the spec writes only with WITHIN GROUP and one sort key.
const WITHIN_GROUP_AGGREGATES: ReadonlySet<string> =
    new Set(['PERCENTILE_CONT', 'PERCENTILE_DISC']);

// What the window of a window function must have: ORDER BY (`ordered`),
// and whether it may have a frame (`framed`).
interface WindowRule {
  readonly ordered: boolean;
  readonly framed: boolean;
}

// The rule of each window function the spec lists whose window is not
// STRICT_WINDOW. The spec says window functions "should act consistently
// with window functions in ANSI SQL". SQL:2011 (6.10 SR 7 a) needs ORDER BY
// only for RANK, DENSE_RANK, NTILE, LAG and LEAD, and (SR 7 b) gives them,
// PERCENT_RANK, CUME_DIST and ROW_NUMBER no frame. So PERCENT_RANK and
// CUME_DIST take a window with no ORDER BY, where every row is a peer of
// every other. SR 8 lets FIRST_VALUE, LAST_VALUE and NTH_VALUE have a frame
// and no ORDER BY. Any other window function, one added to OSSIE_FUNCTIONS
// later included, gets STRICT_WINDOW until it has a rule here. An aggregate
// takes any window, apart from what unorderedOnly says of DISTINCT, WITHIN
// GROUP and MEDIAN.
const STRICT_WINDOW: WindowRule = {ordered: true, framed: false};
const WINDOW_RULES: ReadonlyMap<string, WindowRule> = new Map([
  ['ROW_NUMBER', {ordered: false, framed: false}],
  ['PERCENT_RANK', {ordered: false, framed: false}],
  ['CUME_DIST', {ordered: false, framed: false}],
  ['FIRST_VALUE', {ordered: false, framed: true}],
  ['LAST_VALUE', {ordered: false, framed: true}],
  ['NTH_VALUE', {ordered: false, framed: true}],
]);

// The window rule of `name`, a function the spec lists, in upper case: its
// rule in WINDOW_RULES, or STRICT_WINDOW for a window function with none.
// Undefined for a function that is no window function, such as an aggregate.
function windowRuleOf(name: string): WindowRule|undefined {
  return OSSIE_FUNCTIONS.get(name)?.kind === 'window' ?
      WINDOW_RULES.get(name) ?? STRICT_WINDOW :
      undefined;
}

// The argument of each window function that SQL:2011 (6.10) gives as a
// literal of scale 0, as the spec's `NTILE(n)`, `NTH_VALUE(expr, n)` and
// `LAG(expr, offset, default)` write it: where it stands, what a message
// calls it, the least value it takes, and whether it may have a sign.
// NTILE's number of tiles and NTH_VALUE's row number are a literal (or a
// parameter, which Ossie has not), so a signed one such as +4 is taken
// (Format, SR 7 i, 8 a). SQL:2011's General Rules (6.10 GR 1 a, 1 d) raise
// an exception for one below 1 on every row, so kcmd refuses it before it
// runs. LAG and LEAD's offset is an exact numeric literal (SR 7 j), so it
// has no sign, and 0 reads the current row (GR 1 b).
const LITERAL_ARGUMENTS:
    ReadonlyMap<
        string, {at: number; role: string; least: 0|1; signed: boolean}> =
        new Map([
          ['NTILE', {at: 0, role: 'number of tiles', least: 1, signed: true}],
          ['NTH_VALUE', {at: 1, role: 'row number', least: 1, signed: true}],
          ['LAG', {at: 1, role: 'offset', least: 0, signed: false}],
          ['LEAD', {at: 1, role: 'offset', least: 0, signed: false}],
        ]);

// A parameter of a CAST type, as SQL:2003 (6.1) names it, and the least
// value it takes. Each is an unsigned integer. A length and the precision of
// a number are at least 1, while a scale and the fractional seconds
// precision of TIME and TIMESTAMP may be 0.
interface CastParameter {
  readonly name: 'length'|'precision'|'scale';
  readonly least: 0|1;
}

// The parameters a CAST type takes, in order, and a cast to it that loads,
// for a type that takes any.
interface CastType {
  readonly parameters: readonly CastParameter[];
  readonly example?: string;
}

const LENGTH_PARAMETERS: readonly CastParameter[] =
    [{name: 'length', least: 1}];
const NUMBER_PARAMETERS: readonly CastParameter[] =
    [{name: 'precision', least: 1}, {name: 'scale', least: 0}];
const FLOAT_PARAMETERS: readonly CastParameter[] =
    [{name: 'precision', least: 1}];
const SECONDS_PARAMETERS: readonly CastParameter[] =
    [{name: 'precision', least: 0}];

// The target types of CAST and TRY_CAST the spec lists, in upper case, each
// with the parameters it takes. The spec writes DECIMAL(p, s); SQL:2003 (6.1)
// gives NUMERIC and DECIMAL a precision and a scale, VARCHAR a length, and
// FLOAT, TIME and TIMESTAMP a precision, and the others none. STRING and
// TIMESTAMP_NTZ are not SQL:2003 types, and the spec writes them bare.
const OSSIE_CAST_TYPES: ReadonlyMap<string, CastType> = new Map([
  ['VARCHAR', {parameters: LENGTH_PARAMETERS, example: 'VARCHAR(255)'}],
  ['STRING', {parameters: []}], ['INTEGER', {parameters: []}],
  ['INT', {parameters: []}], ['BIGINT', {parameters: []}],
  ['DECIMAL', {parameters: NUMBER_PARAMETERS, example: 'DECIMAL(10, 2)'}],
  ['NUMERIC', {parameters: NUMBER_PARAMETERS, example: 'NUMERIC(10, 2)'}],
  ['FLOAT', {parameters: FLOAT_PARAMETERS, example: 'FLOAT(53)'}],
  ['DOUBLE', {parameters: []}], ['BOOLEAN', {parameters: []}],
  ['DATE', {parameters: []}],
  ['TIMESTAMP', {parameters: SECONDS_PARAMETERS, example: 'TIMESTAMP(6)'}],
  ['TIMESTAMP_NTZ', {parameters: []}],
  ['TIME', {parameters: SECONDS_PARAMETERS, example: 'TIME(3)'}],
]);

// The date parts the spec lists for each form that takes one, in upper case:
// one list for EXTRACT and DATE_PART, one for DATE_TRUNC, and DATE_TRUNC's for
// DATEDIFF ("`part` is one of the parts of `DATE_TRUNC`"). The spec lists no
// parts for DATEADD, so only its form is checked (see PART_FORMS).
const EXTRACT_PARTS: ReadonlySet<string> = new Set([
  'YEAR', 'QUARTER', 'MONTH', 'WEEK', 'DAY', 'DAYOFWEEK', 'DAYOFYEAR', 'HOUR',
  'MINUTE', 'SECOND', 'MILLISECOND',
]);
const TRUNCATION_PARTS: ReadonlySet<string> = new Set([
  'YEAR', 'QUARTER', 'MONTH', 'WEEK', 'DAY', 'HOUR', 'MINUTE', 'SECOND',
]);
const OSSIE_DATE_PARTS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['EXTRACT', EXTRACT_PARTS], ['DATE_PART', EXTRACT_PARTS],
  ['DATE_TRUNC', TRUNCATION_PARTS], ['DATEDIFF', TRUNCATION_PARTS],
]);
// How each form that takes a date part writes it, as the spec does: "`DATEDIFF`
// takes it unquoted, as `DATEADD` does (`DATEDIFF(month, ...)`), while
// `DATE_TRUNC` takes it as a string literal (`DATE_TRUNC('month', ...)`)".
// The spec writes DATE_PART's part only as a string, and EXTRACT's slot is a
// name in the grammar.
const PART_FORMS: ReadonlyMap<string, 'string'|'name'> = new Map([
  ['EXTRACT', 'name'], ['DATE_PART', 'string'], ['DATE_TRUNC', 'string'],
  ['DATEDIFF', 'name'], ['DATEADD', 'name'],
]);

// How validateOssieSql's problems start: one the parser cannot read, one with
// a name longer than OSSIE_SQL_2026 takes, and one a rule of the spec refuses.
const NOT_OSSIE_SQL = `'sql' is not ${OSSIE_SQL} (`;
const LONG_NAME = `'sql' names '`;
// The format characters kcmd does not take in a name without quotes, and the
// advice for one. SQL (5.2 SR 2) lists format characters (Cf) as identifier
// extend characters, and kcmd takes the others. But the
// bidirectional controls U+202A to U+202E and U+2066 to U+2069 change how the
// text around them displays, so a name can read as something it is not
// (Trojan Source, CVE-2021-42574), and U+FEFF is a byte order mark. Unicode
// UAX #31 leaves them out of identifiers, and no engine kcmd deploys to takes
// them in a name without quotes. This is a kcmd limit, not the spec's.
const UNSAFE_NAME_CHARACTER = /[\u202A-\u202E\u2066-\u2069\uFEFF]/u;
const UNSAFE_NAME_ADVICE = `; write the name without it`;
// The end of the problem of an empty quoted name, `""`: SQL:2003 (5.2
// Format) writes a delimited identifier with at least one character between
// its quotes.
const EMPTY_NAME_ADVICE = `, which SQL:2003 does not take; write at least ` +
    `one character between the quotes`;
const SQL_PROBLEM = `'sql' of 'expression': `;
// The advice that ends each problem that OSSIE_SQL_2026 cannot say.
const NONPORTABLE_ADVICE =
    `; write engine-specific SQL in a 'nonportable_dialects' entry, such as ` +
    `BIGQUERY`;
// The advice for a call of POSITION, which the spec writes with IN, and whose
// comma form it names CHARINDEX.
const POSITION_ADVICE =
    `, which is not an ${OSSIE_SQL} form; write POSITION(substr IN str), or ` +
    `CHARINDEX(substr, str)`;
// How the advice for a quoted name in a call's part position starts (see
// partAdvice).
const PART_ADVICE = `; write the part as a `;
// The advice for a quoted name where OSSIE_SQL_2026 takes a key word: a
// function name, a CAST type or EXTRACT's part.
const QUOTED_CALL_ADVICE = `; write the function name without quotes`;
const QUOTED_TYPE_ADVICE = `; write the type name without quotes`;
const QUOTED_EXTRACT_ADVICE = `; write the part without quotes`;
// The advice for a CAST type parameter SQL:2003 does not take (see
// castParameterProblem).
const CAST_INTEGER_ADVICE =
    `; write each type parameter as an unsigned integer`;
const CAST_LEAST_ADVICE = ` of at least 1`;
const CAST_SCALE_ADVICE =
    `; write a precision at least as large as the scale`;
// The advice for a window its function does not take, and for a window
// function's argument SQL:2011 does not take (see formProblem).
const ORDER_ADVICE = `; write one, such as `;
const FRAME_ADVICE = `; write it without the frame, as `;
const SORT_KEY_ADVICE = `; write one sort key, such as `;
// The advice that adds ORDER BY when the text reads no name to sort by (see
// sortByAdvice).
const SORT_BY_ADVICE = `; write one that sorts by `;
// The advice for DISTINCT or WITHIN GROUP on an aggregate, or MEDIAN, whose
// window has ORDER BY or a frame (see formProblem).
const UNORDERED_WINDOW_ADVICE =
    `; write its window without ORDER BY or a frame, as `;
// The advice for a window function inside a window (see heldProblem).
const WINDOW_IN_WINDOW_ADVICE =
    `; write the window function outside the window`;
// The advice for a window frame SQL:2003 does not take (see frameProblem).
const ROWS_OFFSET_ADVICE = `; write a whole number of rows`;
const RANGE_OFFSET_ADVICE = `; write an unsigned number`;
const BOUND_ORDER_ADVICE = `; write the earlier bound first`;
const FRAME_START_ADVICE = `; a frame cannot start there, so start it earlier`;
const FRAME_END_ADVICE = `; a frame cannot end there, so end it later`;
// The advice for an aggregate that holds another aggregate or a window
// function (see heldProblem).
const AGGREGATE_ONCE_ADVICE = `; aggregate once`;
const WINDOW_OUTSIDE_ADVICE =
    `; write the window function outside the aggregate`;
// The advice in words for a call whose fixed form would not load (see
// formProblem), which says what to change.
const WORDS_ADVICE = `; write the call with `;

// The problem of a `sql` that writes what OSSIE_SQL_2026 does not have, as
// `what` says, with the advice to write it in a dialect entry.
function notInOssieSql(what: string): string {
  return `'sql' ${what}${NONPORTABLE_ADVICE}`;
}

// The most characters an OSSIE_SQL_2026 name takes, as the spec's "size
// limitation of 128 characters for identifiers" says, counted in code points.
const MAX_OSSIE_NAME = 128;

// Every name `tree` writes, in text order: each part of a reference, and the
// name of each call, CAST type and EXTRACT part.
function ossieNames(tree: OssieNode): OssieIdentifier[] {
  return ossieNodes(tree)
      .flatMap(
          node => node.kind === 'reference' ? [...node.parts] :
              node.kind === 'functionCall'  ? [node.name] :
              node.kind === 'cast'          ? [node.type.name] :
              node.kind === 'extract'       ? [node.field] :
                                              [])
      .sort((a, b) => a.start - b.start);
}

function metricReservedMessage(isField?: boolean): string {
  if (isField === true) {
    return 'METRIC is reserved for metric definition and cannot be called; ' +
        'define the aggregation as a metric instead';
  }
  if (isField === false) {
    return 'METRIC is reserved for metric definition and cannot be called; ' +
        'remove the METRIC wrapper';
  }
  return 'METRIC is reserved for metric definition and cannot be called; in ' +
      'a metric remove the METRIC wrapper, and in a field define the ' +
      'aggregation as a metric instead';
}

// The date part `node` gives a form that takes one: the form, the part as
// written in `text`, where it starts, how it is written (a string, a name of
// one part without quotes, a quoted name, or any other expression), and the
// name or string it spells in ASCII upper case. It is EXTRACT's part, whose
// slot the grammar reads as a name, or the first argument of a call of
// DATE_PART, DATE_TRUNC, DATEDIFF or DATEADD. Undefined for any other node.
function datePartOf(node: OssieNode, text: string): {
  form: string; written: string; at: number;
  shape: 'string'|'name'|'quoted'|'other'; part?: string;
}|undefined {
  if (node.kind === 'extract') {
    return {
      form: 'EXTRACT', written: node.field.written, at: node.field.start,
      shape: node.field.quoted ? 'quoted' : 'name',
      part: upperAscii(node.field.name),
    };
  }
  if (node.kind !== 'functionCall') return undefined;
  const form = upperAscii(node.name.name);
  const [first] = node.args;
  if (!PART_FORMS.has(form) || !first) return undefined;
  const at = {form, written: text.slice(first.start, first.end), at: first.start};
  if (first.kind === 'literal' && first.type === 'string') {
    return {...at, shape: 'string', part: upperAscii(first.value)};
  }
  if (first.kind === 'reference' && first.parts.length === 1) {
    const [name] = first.parts;
    return {
      ...at, shape: name.quoted ? 'quoted' : 'name',
      part: upperAscii(name.name),
    };
  }
  return {...at, shape: 'other'};
}

// A date part `form` takes, to show in advice: `part`, the part a text
// spells in upper case, when `form` takes it, or else the one the spec's
// examples write, written as `form` takes it.
function partExample(form: string, part?: string): string {
  const listed = OSSIE_DATE_PARTS.get(form);
  // A part with no list is shown as written when it is a name the grammar
  // reads as one, never a reserved word such as FROM or a literal such as
  // NULL.
  const taken = part !== undefined &&
      (listed ? listed.has(part) :
                /^[A-Z_][A-Z0-9_]*$/.test(part) && !OSSIE_RESERVED.has(part));
  const word = taken ? part.toLowerCase() :
      PART_FORMS.get(form) === 'string' ? 'month' : 'day';
  return PART_FORMS.get(form) === 'string' ? `'${word}'` : word;
}

// The advice for a date part `form` takes as PART_FORMS says.
function partAdvice(form: string, part?: string): string {
  return `${PART_ADVICE}${PART_FORMS.get(form)}, such as ${
      partExample(form, part)}`;
}

// The forms `shape` lists, as a refusal shows them: "A", "A or B", or "A, B
// or C".
function formsOf(shape: OssieShape): string {
  const {forms} = shape;
  return forms.length < 2 ?
      forms[0] :
      `${forms.slice(0, -1).join(', ')} or ${forms[forms.length - 1]}`;
}

// Why `params`, the parameters of a cast to `type`, a type the spec lists
// that takes them as `cast` says, written as `written`, are not values
// SQL:2003 (6.1) takes, in the order written: a parameter that is not an
// unsigned integer, a length or a precision of a number that is 0, or a
// scale larger than the precision. The advice shows `cast`'s example, or,
// for a scale larger than the precision, the precision raised to the scale,
// which keeps the scale and so the digits after the point the author wrote.
// Undefined when SQL:2003 takes them all.
function castParameterProblem(
    type: string, cast: CastType, written: string, params: readonly string[],
    opts: OssieSqlOptions): string|undefined {
  // The advised type, where it loads in a cast (see loading).
  const such = (shown: string) =>
      suchAs(loading(shown, `CAST(NULL AS ${shown})`, opts));
  const example = cast.example ?? type;
  for (const [i, value] of params.entries()) {
    const {name, least} = cast.parameters[i];
    if (!/^[0-9]+$/.test(value)) {
      return `'sql' casts to ${written}, whose ${name} ${value} is not an ` +
          `unsigned integer${CAST_INTEGER_ADVICE}${such(example)}`;
    }
    if (least === 1 && BigInt(value) === 0n) {
      return `'sql' casts to ${written}, whose ${name} is 0; write a ${name}${
          CAST_LEAST_ADVICE}${such(example)}`;
    }
  }
  if (params.length < 2) return undefined;
  const [precision, scale] = params.map(p => BigInt(p));
  return scale > precision ?
      `'sql' casts to ${written}, whose scale ${scale} is larger than its ` +
          `precision ${precision}${CAST_SCALE_ADVICE}${
              such(`${type}(${scale}, ${scale})`)}` :
      undefined;
}

// Why `node`, a call of `fn`, the function the spec lists as `name`, is not a
// call the spec writes, as what the call has: a `*` other than COUNT(*), a
// number of arguments its forms do not take, DISTINCT on a function that
// does not take it, WITHIN GROUP where the spec does not write it or none
// where it does, or one with more than one sort key, and FILTER or OVER on
// a function that takes neither. Undefined for a call the spec writes, and
// for AGG, which has no shape here.
function shapeProblem(
    node: Extract<OssieNode, {kind: 'functionCall'}>, name: string,
    fn: OssieFunction): string|undefined {
  const {shape, kind} = fn;
  if (!shape) return undefined;
  const count = node.args.length;
  const keys = node.withinGroup?.length ?? 0;
  const what =
      node.star && !shape.star ? 'with *' :
      !node.star && (count < shape.fewest || count > shape.most) ?
          `with ${count || 'no'} argument${count === 1 ? '' : 's'}` :
      node.distinct && !DISTINCT_AGGREGATES.has(name) ? 'with DISTINCT' :
      WITHIN_GROUP_AGGREGATES.has(name) && !node.withinGroup ?
          'without WITHIN GROUP' :
      node.withinGroup && !WITHIN_GROUP_AGGREGATES.has(name) ?
          'with WITHIN GROUP' :
      keys > 1 ? `with WITHIN GROUP over ${keys} sort keys` :
      node.filter && kind !== 'aggregate' ? 'with FILTER' :
      node.over && kind !== 'aggregate' && kind !== 'window' ? 'with OVER' :
      undefined;
  return what &&
      notInOssieSql(
          `calls ${node.name.written} ${what}; ${OSSIE_SQL} writes ${
              formsOf(shape)}`);
}

// Why `node`, read from `text`, writes what OSSIE_SQL_2026 does not have, and
// where: a call whose name is quoted, a call of METRIC, a call of POSITION, a
// call of a function the spec does not list, a call of one it lists in a
// shape the spec does not write (see shapeProblem), a cast to a quoted type,
// to a type the spec does not list, with more parameters than its type
// takes or with values SQL:2003 does not take (see castParameterProblem), or
// a date part that is quoted, not written as its form takes it, or
// not one the spec lists for its form. Names match the spec's lists in ASCII
// letter case only, as keywords do. `at` is where the name of the function or
// type, or the part, starts. Undefined when it writes none of them.
function vocabularyProblem(
    node: OssieNode, text: string, opts: OssieSqlOptions):
    {at: number; problem: string}|undefined {
  const {isField} = opts;
  if (node.kind === 'functionCall') {
    // A quoted name in call position names no OSSIE_SQL_2026 function,
    // whatever it spells. Under SQL:2003, the spec's base, a quoted name is a
    // delimited identifier and never a key word, so it is never a built-in
    // such as SUM or COALESCE. And the spec calls comparing quoted and
    // unquoted names DB specific and advises simple names for portability:
    // engines read a quoted function name differently, so no quoted spelling
    // is portable. A quoted name whose unquoted form is no listed function
    // gets the refusal of a function the spec does not list, since dropping
    // its quotes would not make it one.
    if (node.name.quoted) {
      return {
        at: node.name.start,
        problem: OSSIE_FUNCTIONS.has(upperAscii(node.name.name)) ?
            `'sql' calls the quoted name ${shownName(node.name.written)}, ` +
                `which is not an ${OSSIE_SQL} function${QUOTED_CALL_ADVICE}` :
            notInOssieSql(
                `calls ${shownName(node.name.written)}, which is not an ${
                    OSSIE_SQL} function`),
      };
    }
    const name = upperAscii(node.name.name);
    if (name === 'METRIC') {
      return {
        at: node.name.start,
        problem: `${SQL_PROBLEM}${metricReservedMessage(isField)}`,
      };
    }
    // The spec writes POSITION only with IN, which the parser reads as its
    // own form, so a call of POSITION is not the spec's; its comma form is
    // CHARINDEX.
    if (name === 'POSITION') {
      return {
        at: node.name.start,
        problem: `'sql' calls ${node.name.written} as a function${
            POSITION_ADVICE}`,
      };
    }
    const fn = OSSIE_FUNCTIONS.get(name);
    if (!fn) {
      return {
        at: node.name.start,
        problem: notInOssieSql(
            `calls ${shownName(node.name.written)}, which is not an ${
                OSSIE_SQL} function`),
      };
    }
    const shaped = shapeProblem(node, name, fn);
    if (shaped) return {at: node.name.start, problem: shaped};
  }
  if (node.kind === 'cast') {
    const type = upperAscii(node.type.name.name);
    const cast = OSSIE_CAST_TYPES.get(type);
    // A comment in the type's parentheses may hold a format character.
    const written =
        shownName(adviceText(text.slice(node.type.start, node.type.end)));
    // A quoted type is a delimited identifier, as a quoted function name is
    // (see above), so it names no type the spec lists. Dropping its quotes
    // is the advice only when that gives a listed type.
    if (node.type.name.quoted) {
      return {
        at: node.type.start,
        problem: cast === undefined ?
            notInOssieSql(
                `casts to ${shownName(node.type.name.written)}, which is ` +
                `not an ${OSSIE_SQL} type`) :
            `'sql' casts to the quoted name ${
                shownName(node.type.name.written)}, ` +
                `which is not an ${OSSIE_SQL} type${QUOTED_TYPE_ADVICE}`,
      };
    }
    if (cast === undefined) {
      return {
        at: node.type.start,
        problem: notInOssieSql(
            `casts to ${shownName(node.type.name.written)}, which is not an ` +
            `${OSSIE_SQL} type`),
      };
    }
    if (node.type.params.length > cast.parameters.length) {
      const takes =
          ['no parameters', 'at most one parameter'][cast.parameters.length];
      return {
        at: node.type.start,
        problem: notInOssieSql(
            `casts to ${written}, which is not an ${OSSIE_SQL} type; ${type} ` +
            `takes ${takes}`),
      };
    }
    const valued =
        castParameterProblem(type, cast, written, node.type.params, opts);
    if (valued) return {at: node.type.start, problem: valued};
  }
  const part = datePartOf(node, text);
  if (!part) return undefined;
  const wanted = PART_FORMS.get(part.form);
  // EXTRACT's part is a key word in SQL:2003, so a quoted one, a delimited
  // identifier, is none of them, as a quoted function name is no function.
  if (part.shape === 'quoted' && part.form === 'EXTRACT') {
    return {
      at: part.at,
      problem: `'sql' gives EXTRACT the quoted name ${
                   shownName(part.written)} as its ` +
          `date part${QUOTED_EXTRACT_ADVICE}, such as ${
              EXTRACT_PARTS.has(part.part!) ? part.part : 'YEAR'}`,
    };
  }
  if (part.shape === 'quoted') {
    return {
      at: part.at,
      problem: `'sql' gives ${part.form} the quoted name ${
                   shownName(part.written)} as ` +
          `its date part, which reads as a column${
              partAdvice(part.form, part.part)}`,
    };
  }
  if (part.shape !== 'other' && part.shape !== wanted) {
    return {
      at: part.at,
      problem: `'sql' gives ${part.form} the date part ${
                   shownName(part.written)} as a ${
          part.shape}${partAdvice(part.form, part.part)}`,
    };
  }
  const listed = OSSIE_DATE_PARTS.get(part.form);
  if (part.shape === 'other' || (listed && !listed.has(part.part!))) {
    return {
      at: part.at,
      problem: notInOssieSql(
          `gives ${part.form} the date part ${
              shownName(part.written)}, which is not an ` +
          `${OSSIE_SQL} date part for ${part.form}`),
    };
  }
  return undefined;
}

// Why a call of `name`, a function the spec lists, in upper case, cannot stand
// where it does: a window function without OVER (`windowed`), and, in a
// field's `sql` (`isField`), AGG or an aggregate without OVER.
function placementProblem(
    name: string, windowed: boolean, isField?: boolean): string|undefined {
  const kind = OSSIE_FUNCTIONS.get(name)?.kind;
  if (kind === 'window' && !windowed) {
    return `${name} is a window function and requires an OVER clause`;
  }
  if (!isField) return undefined;
  if (kind === 'agg') {
    return 'a field expression must be scalar and cannot call AGG; define ' +
        'the aggregation as a metric instead';
  }
  if (kind === 'aggregate' && !windowed) {
    return `a field expression must be scalar and cannot call aggregate ` +
        `function ${name} without an OVER clause; define the aggregation ` +
        `as a metric instead`;
  }
  return undefined;
}

type OssieCall = Extract<OssieNode, {kind: 'functionCall'}>;

// Where `bound` lies in a partition, from its first row to its last:
// UNBOUNDED PRECEDING, n PRECEDING, CURRENT ROW, n FOLLOWING, UNBOUNDED
// FOLLOWING.
function boundPlace(bound: OssieFrameBound): number {
  if (bound.kind === 'currentRow') return 2;
  const preceding = bound.direction === 'PRECEDING';
  return bound.kind === 'unbounded' ? (preceding ? 0 : 4) : (preceding ? 1 : 3);
}

type OssieFrame = NonNullable<OssieWindow['frame']>;

// `part`, a part of a 0.3.0 `sql` that starts at a token, as advice shows
// it: without its comments and the spaces around it, so that a line comment
// in it cannot hide what the advice writes after it. Format characters stay
// as written, so a form copied from the advice loads; the part of a message
// that says what the text writes shows them by code point (see shownName).
function adviceText(part: string): string {
  // Only the whitespace the tokenizer skips is trimmed, so a name that ends
  // in a format character, such as U+FEFF, which JavaScript's trim() takes
  // for a space, keeps it.
  return withoutComments(part, OSSIE_SQL)
      .replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
}

// The value of `node` when it is a number literal of scale 0, which SQL:2011
// (5.3 SR 22) gives a literal with no digit after its period, as in 4 and 4.,
// with one sign before it when `signed`, as in +4 and -1. Undefined for any
// other node.
function scaleZeroValue(node: OssieNode, signed = false): bigint|undefined {
  if (signed && node.kind === 'unary') {
    const value = scaleZeroValue(node.operand);
    return value === undefined ? undefined : node.op === '-' ? -value : value;
  }
  if (node.kind !== 'literal' || node.type !== 'number') return undefined;
  const digits = /^([0-9]+)\.?$/.exec(node.text);
  return digits ? BigInt(digits[1]) : undefined;
}

// Whether `bound`, a bound of a frame of `unit`, has an offset SQL:2003
// (7.11) takes: an unsigned number written as a literal, for ROWS one of
// scale 0 (SR 11 b), such as `1` or `1.`. A bound with no offset passes.
function offsetTaken(
    bound: OssieFrameBound, unit: OssieFrame['unit']): boolean {
  return bound.kind !== 'offset' ||
      bound.expr.kind === 'literal' && bound.expr.type === 'number' &&
          (unit === 'RANGE' || scaleZeroValue(bound.expr) !== undefined);
}

// The bounds of `frame`: its first, its last (the current row for a frame of
// one bound, SQL:2003 7.11 SR 9), the current row as a bound, and whether
// the first lies after the last.
function frameBounds(frame: OssieFrame): {
  from: OssieFrameBound; to: OssieFrameBound; current: OssieFrameBound;
  backward: boolean;
} {
  const current: OssieFrameBound =
      {kind: 'currentRow', start: frame.end, end: frame.end};
  const {from} = frame;
  const to = frame.to ?? current;
  return {from, to, current, backward: boundPlace(from) > boundPlace(to)};
}

// `frame`, read from `text`, as SQL:2003 (7.11) takes it: each offset it
// does not take written as 1, and its bounds in order. A frame of one bound
// that is FOLLOWING is written with BETWEEN, from the current row. A frame
// SQL:2003 takes is written as it is, apart from case and spaces.
function frameTaken(frame: OssieFrame, text: string): string {
  const shown = (b: OssieFrameBound) => b.kind === 'unbounded' ?
      `UNBOUNDED ${b.direction}` :
      b.kind === 'currentRow' ?
      'CURRENT ROW' :
      `${offsetTaken(b, frame.unit) ? text.slice(b.expr.start, b.expr.end) :
                                      '1'} ${b.direction}`;
  const {from, to, current, backward} = frameBounds(frame);
  let [start, end] = backward ? [to, from] : [from, to];
  if (boundPlace(start) === 4) start = current;
  if (boundPlace(end) === 0) end = current;
  return frame.to || backward ?
      `${frame.unit} BETWEEN ${shown(start)} AND ${shown(end)}` :
      `${frame.unit} ${shown(from)}`;
}

// Why `frame`, read from `text`, is not a window frame SQL:2003 (7.11)
// takes: an offset that is not an unsigned number written as a literal, or,
// for ROWS, not one of scale 0; or bounds out of order, as in a frame
// that starts after it ends, starts at UNBOUNDED FOLLOWING or ends at
// UNBOUNDED PRECEDING. A frame of one bound ends at the current row, so its
// bound is never FOLLOWING. Two offsets of one direction may come in any
// order, which SQL:2003 takes as an empty frame. The spec's four frames are
// examples, so every other frame is taken. The advice shows the frame as
// frameTaken writes it. Undefined for a frame SQL:2003 takes.
function frameProblem(
    frame: OssieFrame, text: string,
    formOf: (frame: string) => string | undefined = f => f): string|undefined {
  const rows = frame.unit === 'ROWS';
  const {from, to, backward} = frameBounds(frame);
  // Built only for a refusal, so a frame with no problem pays nothing.
  const example = () => suchAs(formOf(frameTaken(frame, text)));
  const written = `'sql' writes the window frame ${
      shownName(adviceText(text.slice(frame.start, frame.end)))}`;
  const offset =
      [frame.from, frame.to].find(b => b && !offsetTaken(b, frame.unit));
  if (offset?.kind === 'offset') {
    const value = adviceText(text.slice(offset.expr.start, offset.expr.end));
    return `${written}, whose offset ${shownName(value)} is not ` +
        `an unsigned ${rows ? 'integer literal of scale 0' : 'number'}${
        rows ? ROWS_OFFSET_ADVICE : RANGE_OFFSET_ADVICE}${example()}`;
  }
  if (backward) {
    return `${written}, which starts after it ends${
        frame.to ? '' : ' at the current row'}${BOUND_ORDER_ADVICE}${
        example()}`;
  }
  if (boundPlace(from) === 4) {
    return `${written}, which starts at UNBOUNDED FOLLOWING${
        FRAME_START_ADVICE}${example()}`;
  }
  if (boundPlace(to) === 0) {
    return `${written}, which ends at UNBOUNDED PRECEDING${FRAME_END_ADVICE}${
        example()}`;
  }
  return undefined;
}

// A sort key for advice that adds ORDER BY to the window of `node`, a call
// in `tree` read from `text`: the first name `node`'s own arguments read, as
// the text writes it, when it is one that sorts the rows the call sees. So a
// name is left out when an aggregate call other than `node` aggregates it
// (in its arguments, WITHIN GROUP or FILTER), here or elsewhere in the text,
// since an engine that groups the rows refuses to sort them by a name it
// aggregates; when it is a key of the
// window's PARTITION BY, by which every row of a partition is a peer; and
// when it stands in the argument LITERAL_ARGUMENTS gives for `node`, such as
// `n` in NTILE(n), which advice writes as 1. A call inside `node` with a
// frame or a literal argument SQL takes no name in was refused before `node`
// is checked. Names inside AGG are left out, as they name metrics. Undefined
// when no name is left; the advice then says in words what to sort by (see
// sortByAdvice).
function sortKeyExample(
    node: OssieCall, tree: OssieNode, text: string): string|undefined {
  const over = node.over!;
  const within = (name: readonly OssieIdentifier[], part?: OssieSpan) =>
      !!part && name[0].start >= part.start && name[0].end <= part.end;
  const kindOf = (n: OssieNode) => n.kind === 'functionCall' ?
      OSSIE_FUNCTIONS.get(upperAscii(n.name.name))?.kind :
      undefined;
  const isAgg = (n: OssieNode) => kindOf(n) === 'agg';
  const spelled = (name: readonly OssieIdentifier[]) => upperAscii(
      adviceText(text.slice(name[0].start, name[name.length - 1].end)));
  const literal = LITERAL_ARGUMENTS.get(upperAscii(node.name.name));
  const numbered = literal && node.args[literal.at];
  const aggregated = new Set(ossieNodes(tree).flatMap(
      n => n !== node && n.kind === 'functionCall' &&
              kindOf(n) === 'aggregate' ?
          [
            ...n.args, ...(n.withinGroup ?? []).map(s => s.expr),
            ...n.filter ? [n.filter] : [],
          ].flatMap(part => ossieReferences(part, isAgg).map(spelled)) :
          []));
  const partition = new Set(
      over.partitionBy.flatMap(e => ossieReferences(e, isAgg).map(spelled)));
  const name = node.args.flatMap(a => ossieReferences(a, isAgg))
                   .find(n => !within(n, numbered) &&
                             !aggregated.has(spelled(n)) &&
                             !partition.has(spelled(n)));
  return name &&
      adviceText(text.slice(name[0].start, name[name.length - 1].end));
}

// The advice that adds ORDER BY to a window when the text reads no name for
// sortKeyExample to give. It says in words what to sort by, since no name
// that loads there is known: in a field's `sql` (`isField`), a column of its
// table; in a metric, a field of `anchor`, the entity the metric names, which
// a metric reads as `entity.field`. An empty anchor names nothing. `fixes`
// are the other changes the call needs (see fixesInWords), so the form the
// words describe loads.
function sortByAdvice(
    opts: OssieSqlOptions, fixes: readonly string[] = []): string {
  return `${SORT_BY_ADVICE}${sortTarget(opts)}${
      fixes.length ? `, with ${fixes.join(' and ')}` : ''}`;
}

// What advice in words says to sort by (see sortByAdvice).
function sortTarget(opts: OssieSqlOptions): string {
  return opts.isField ? 'a column of its table' :
      opts.anchor     ? `a field of '${shownName(opts.anchor)}'` :
                        'a field';
}

// `form`, a form advice would show, when validateOssieSql takes `standing`
// with `opts`: the text the form makes where it stands, which is the form
// itself when it is a whole call (undefined `standing`). So every form advice
// shows loads by construction; for one that would not, the advice says what
// to change in words. The ordering of checks already gives advice whose form
// loads, so this is the guarantee on top. A check of an advised text does not
// check its own advice again, so this runs at most one level deep, and only
// for a refusal: every caller builds its advice inside a refusal branch.
// Undefined when the form does not load.
function loading(
    form: string|undefined, standing: string|undefined,
    opts: OssieSqlOptions): string|undefined {
  if (form === undefined || opts.checkingAdvice) return form;
  const checked =
      validateOssieSql(standing ?? form, {...opts, checkingAdvice: true});
  return 'ok' in checked ? form : undefined;
}

// The end of advice that shows `form`, or nothing when there is none.
function suchAs(form: string|undefined): string {
  return form === undefined ? '' : `, such as ${form}`;
}

// The changes fixedCall makes to `node`, a call of `name` read from `text`,
// apart from its sort key, in words, for advice that cannot show the call:
// its literal argument written as 1, its frame left out, or its frame
// written as frameTaken writes it.
function fixesInWords(
    node: OssieCall, name: string, text: string): string[] {
  const {frame} = node.over!;
  const rule = windowRuleOf(name);
  const bad = badArgument(node, name);
  const fixes = bad ? [`the ${bad.role} written as 1`] : [];
  if (frame && (unorderedOnly(node, name) || (rule && !rule.framed))) {
    fixes.push('no frame');
  } else if (frame && frameProblem(frame, text)) {
    fixes.push(`the frame written as ${frameTaken(frame, text)}`);
  }
  return fixes;
}

// Every change fixedCall makes to `node`, a call of `name` in `tree` read
// from `text`, in words, for advice whose fixed call would not load (see
// formProblem): its ORDER BY added, dropped or cut to its first key, and the
// changes fixesInWords names. A frame the call takes none of is dropped, as
// fixedCall drops it, so its offset asks for no sort key. No known text
// reaches this fallback, so it is exported for a test of its own.
export function changesInWords(
    node: OssieCall, name: string, text: string, tree: OssieNode,
    opts: OssieSqlOptions = {}): string[] {
  const over = node.over!;
  const rule = windowRuleOf(name);
  const ordered = over.orderBy.length > 0;
  const frame = unorderedOnly(node, name) || (rule && !rule.framed) ?
      undefined :
      over.frame;
  const offset = frame?.unit === 'RANGE' &&
      [frame.from, frame.to].some(b => b?.kind === 'offset');
  const order = unorderedOnly(node, name) ? (ordered ? ['no ORDER BY'] : []) :
      !ordered && (rule?.ordered || offset) ?
      [`ORDER BY ${sortKeyExample(node, tree, text) ?? sortTarget(opts)}`] :
      offset && over.orderBy.length > 1 ? ['only its first ORDER BY key'] :
                                          [];
  return [...order, ...fixesInWords(node, name, text)];
}

// Whether `node`, a call of `name`, the function the spec lists in upper
// case, may take neither ORDER BY nor a frame in its window: an aggregate
// with DISTINCT or WITHIN GROUP (SQL:2011 6.10 SR 13), or MEDIAN, which the
// spec calls the 50th percentile, so it takes a window as PERCENTILE_CONT
// does.
function unorderedOnly(node: OssieCall, name: string): boolean {
  return !!node.distinct || !!node.withinGroup || name === 'MEDIAN';
}

// The argument LITERAL_ARGUMENTS gives for `node`, a call of `name`, when it
// is not one SQL:2011 (6.10) takes: a literal of scale 0, signed only where
// LITERAL_ARGUMENTS says, and of at least 1 for NTILE and NTH_VALUE, which
// kcmd refuses before SQL:2011's General Rules raise an exception on every
// row (GR 1 a, 1 d). Undefined for any other call, or one SQL:2011 takes.
function badArgument(node: OssieCall, name: string):
    {arg: OssieNode; at: number; role: string; least: 0|1; signed: boolean}|
    undefined {
  const rule = LITERAL_ARGUMENTS.get(name);
  const arg = rule && node.args[rule.at];
  if (!rule || !arg || !node.over) return undefined;
  const value = scaleZeroValue(arg, rule.signed);
  return value !== undefined && value >= BigInt(rule.least) ? undefined :
                                                              {arg, ...rule};
}

// `node`, a call of `name`, the function the spec lists in upper case, read
// from `text` in `tree`, as advice writes it once every problem of its own
// form is fixed (see formProblem): a literal argument SQL:2011 does not take
// written as 1; its window with PARTITION BY as written, ORDER BY added where
// its rule needs one (the key sortKeyExample gives), cut to its first key
// where a RANGE frame with an offset needs one key, or dropped where the call
// takes none; and its frame dropped where the call takes none, or else as
// frameTaken writes it. Parts are written without comments. Undefined when a
// sort key is needed and the text reads no name to give one.
function fixedCall(
    node: OssieCall, name: string, text: string, tree: OssieNode):
    string|undefined {
  const over = node.over!;
  const span = (items: ReadonlyArray<{start: number; end: number}>) =>
      adviceText(text.slice(items[0].start, items[items.length - 1].end));
  const bad = badArgument(node, name);
  const call = bad ?
      `${node.name.written}(${
          node.args
              .map((a, i) => i === bad.at ?
                       '1' :
                       adviceText(text.slice(a.start, a.end)))
              .join(', ')})` :
      adviceText(text.slice(node.start, over.start));
  const rule = windowRuleOf(name);
  const unordered = unorderedOnly(node, name);
  const frame = unordered || (rule && !rule.framed) ? undefined : over.frame;
  const offset = frame?.unit === 'RANGE' &&
      [frame.from, frame.to].some(b => b?.kind === 'offset');
  let key: string|undefined;
  if (unordered) {
    key = '';
  } else if (over.orderBy.length && !(offset && over.orderBy.length > 1)) {
    key = span(over.orderBy);
  } else if (over.orderBy.length) {
    key = span(over.orderBy.slice(0, 1));
  } else if (rule?.ordered || offset) {
    key = sortKeyExample(node, tree, text);
    if (key === undefined) return undefined;
  } else {
    key = '';
  }
  const clauses = [
    over.partitionBy.length ? `PARTITION BY ${span(over.partitionBy)}` : '',
    key ? `ORDER BY ${key}` : '',
    frame ? frameTaken(frame, text) : '',
  ];
  return `${call} OVER (${clauses.filter(c => c).join(' ')})`;
}

// Why `node`, a call read from `text` in `tree`, holds a call where SQL:2011
// takes none, in text order:
// - a window function in its arguments, WITHIN GROUP or FILTER, when it is an
//   aggregate (10.9 SR 5 a, 6, 9 b);
// - another aggregate there, when it is an aggregate without OVER (6.9 SR 1,
//   5);
// - another aggregate in the argument or WITHIN GROUP of PERCENTILE_CONT,
//   PERCENTILE_DISC or MEDIAN, with OVER too (10.9 SR 9 b). Their FILTER is
//   outside the inverse distribution function (10.9 Format), so it is not
//   counted. MEDIAN, the spec's 50th percentile, is read as PERCENTILE_CONT;
// - a window function in its window's PARTITION BY or ORDER BY: "A <window
//   clause> shall not contain a <window function> without an intervening
//   <query expression>" (7.11 SR 7), and an in-line window is part of the
//   window clause (6.10 SR 11 f). An aggregate there is taken (6.9 SR 7).
// 6.9's rules bind only an aggregate without OVER, and an aggregate with
// OVER is a window function over the rows the aggregates inside it give, so
// SUM(SUM(x)) OVER () and SUM(x) FILTER (WHERE SUM(y) > 0) OVER () are
// taken. AGG and what it holds are left to AGG's own rules (b/591942009).
// The advice shows the call held, which has no problem of its own, since
// validateOssieSql checks a call after the calls inside it. Undefined when
// it holds none.
function heldProblem(
    node: OssieCall, name: string, text: string,
    opts: OssieSqlOptions): string|undefined {
  const aggregate = OSSIE_FUNCTIONS.get(name)?.kind === 'aggregate';
  const median = name === 'MEDIAN';
  const inverse = new Set(
      node.withinGroup || median ?
          [...node.args, ...(node.withinGroup ?? []).map(s => s.expr)]
              .flatMap(n => ossieNodes(n)) :
          []);
  // Only an aggregate's arguments are checked. A window function in a value
  // argument of LAG, LEAD, FIRST_VALUE, LAST_VALUE or NTH_VALUE loads:
  // SQL:2011 6.10 refuses only an outer reference or a query expression there
  // (SR 5), and no Conformance Rule of 6.10 (CR 1 to 9) names it. Feature
  // T619 (6.11, CR 1) covers only the forms ROW_NUMBER(<row marker>) and
  // VALUE_OF(... AT ...) in an aggregate's argument, which Ossie's grammar
  // does not have.
  const held = !aggregate ? [] : [
    ...node.args, ...(node.withinGroup ?? []).map(s => s.expr),
    ...node.filter ? [node.filter] : [],
  ];
  const inWindow = node.over ?
      [...node.over.partitionBy, ...node.over.orderBy.map(s => s.expr)] :
      [];
  const windowed = new Set(inWindow.flatMap(n => ossieNodes(n)));
  const skipped = new Set<OssieNode>();
  for (const inner of [...held, ...inWindow].flatMap(n => ossieNodes(n))) {
    if (inner.kind !== 'functionCall' || skipped.has(inner)) continue;
    const kind = OSSIE_FUNCTIONS.get(upperAscii(inner.name.name))?.kind;
    if (kind === 'agg') {
      for (const n of ossieNodes(inner)) skipped.add(n);
      continue;
    }
    // Built only for a refusal, so a text with no problem pays nothing.
    const call = () => suchAs(loading(
        adviceText(text.slice(inner.start, inner.end)), undefined, opts));
    if (windowed.has(inner)) {
      if (!inner.over) continue;
      return `'sql' calls ${inner.name.written} with OVER inside the window ` +
          `of ${node.name.written}, and a window cannot hold a window ` +
          `function${WINDOW_IN_WINDOW_ADVICE}${call()}`;
    }
    if (inner.over) {
      return `'sql' calls ${inner.name.written} with OVER inside ${
          node.name.written}, and an aggregate cannot hold a window ` +
          `function${WINDOW_OUTSIDE_ADVICE}${call()}`;
    }
    if (kind === 'aggregate' && (!node.over || inverse.has(inner))) {
      return `'sql' calls ${inner.name.written} inside ${node.name.written}, ` +
          `and ${
                 !node.over ? 'an aggregate without OVER' :
                     median ? node.name.written :
                              'an aggregate with WITHIN GROUP'} cannot hold ` +
          `another aggregate${AGGREGATE_ONCE_ADVICE}${call()}`;
    }
  }
  return undefined;
}

// Why the form of `node`, a call of `name`, the function the spec lists in
// upper case, in `tree`, read from `text`, is not one SQL:2003 or SQL:2011
// takes, in this order:
// - no ORDER BY where its window rule asks for one, or a frame where the
//   rule takes none (SQL:2011 6.10 SR 7, 8);
// - ORDER BY or a frame where unorderedOnly says it takes neither (6.10
//   SR 13);
// - a RANGE frame with an offset and other than one sort key (SQL:2003 7.11
//   SR 11 a);
// - a literal argument SQL:2011 does not take (see badArgument);
// - a frame SQL:2003 does not take (see frameProblem).
// The message names the first, and the advice shows the call with every one
// of them fixed (see fixedCall), so it loads. Where ORDER BY is missing and
// the text reads no name, the advice says what to sort by (see
// sortByAdvice). A frame problem, whose advice shows the frame alone, comes
// last, so it is the call's only problem when it is given. Undefined for a
// call it takes.
function formProblem(
    node: OssieCall, name: string, text: string, tree: OssieNode,
    opts: OssieSqlOptions): string|undefined {
  const {over} = node;
  if (!over) return undefined;
  const rule = windowRuleOf(name);
  const written = node.name.written;
  const {frame} = over;
  const ordered = over.orderBy.length > 0;
  // The fixed call is built only for a call with a problem. With no sort key
  // to add, the advice says what to sort by in words; a fixed call that would
  // not load gives the changes in words.
  const advice = (lead: string) => {
    const fixed = fixedCall(node, name, text, tree);
    if (!fixed) return sortByAdvice(opts, fixesInWords(node, name, text));
    return loading(fixed, undefined, opts) ?
        `${lead}${fixed}` :
        `${WORDS_ADVICE}${
            changesInWords(node, name, text, tree, opts).join(' and ')}`;
  };
  if (rule?.ordered && !ordered) {
    return `'sql' calls ${written} over a window with no ORDER BY, which ${
        written} needs${advice(ORDER_ADVICE)}`;
  }
  if (rule && !rule.framed && frame) {
    return `'sql' calls ${written} with the window frame ${
        shownName(adviceText(text.slice(frame.start, frame.end)))}, which ${
        written} does not take${advice(FRAME_ADVICE)}`;
  }
  if (unorderedOnly(node, name) && (ordered || frame)) {
    const what = node.distinct ? 'DISTINCT' :
        node.withinGroup       ? 'WITHIN GROUP' :
                                 undefined;
    const has = ordered && frame ? 'ORDER BY and a frame' :
        ordered                  ? 'ORDER BY' :
                                   'a frame';
    return `'sql' calls ${written}${what ? ` with ${what}` : ''} over a ` +
        `window with ${has}, which ${
               what ? `an aggregate with ${what}` : written} does not take${
               advice(UNORDERED_WINDOW_ADVICE)}`;
  }
  if (frame?.unit === 'RANGE' && over.orderBy.length !== 1 &&
      [frame.from, frame.to].some(b => b?.kind === 'offset')) {
    const keys = ordered ?
        `${over.orderBy.length} ORDER BY keys, where a RANGE frame with an ` +
            `offset takes one` :
        `no ORDER BY, which a RANGE frame with an offset needs`;
    return `'sql' calls ${written} with the window frame ${
        shownName(adviceText(text.slice(frame.start, frame.end)))} and ${keys}${
        advice(SORT_KEY_ADVICE)}`;
  }
  const bad = badArgument(node, name);
  if (bad) {
    return `'sql' calls ${written} with the ${bad.role} ${
        shownName(adviceText(text.slice(bad.arg.start, bad.arg.end)))}, ` +
        `which is not an ${bad.signed ? '' : 'unsigned '}integer literal ` +
        `of scale 0${bad.least ? ' and at least 1' : ''}${
               advice(ORDER_ADVICE)}`;
  }
  return frame &&
      frameProblem(
          frame, text,
          f => loading(
              f,
              `${text.slice(node.start, frame.start)}${f}${
                  text.slice(frame.end, node.end)}`,
              opts));
}

// What validateOssieSql knows of where a 0.3.0 `sql` stands: whether it is a
// field's (`isField`), and, for a metric, the entity it names (`anchor`).
export interface OssieSqlOptions {
  readonly isField?: boolean;
  readonly anchor?: string;
  // Set by validateOssieSql itself when it checks an advised form (see
  // loading), so that check builds no checked advice of its own. Callers
  // leave it unset.
  readonly checkingAdvice?: boolean;
}

/**
 * Validates `text`, a non-blank 0.3.0 `sql`, as OSSIE_SQL_2026, in this order:
 * - kcmd's Ossie parser decides the syntax, reading what Ossie's grammar
 *   reads. A text it cannot read is refused with where the reading stops and
 *   what the grammar expects there.
 * - A name, quoted or not, may spell at most 128 characters, and a name
 *   without quotes holds no bidirectional control or U+FEFF (a kcmd limit,
 *   see UNSAFE_NAME_CHARACTER).
 * - In text order, a call may not have a quoted name. Under SQL:2003 a
 *   quoted name is a delimited identifier, never a built-in function, and
 *   the spec calls comparing quoted and unquoted names DB specific, so no
 *   quoted spelling is portable. Nor may a call name METRIC, POSITION,
 *   which the spec writes only with IN, or a function the spec does not
 *   list, nor call a listed one other than as the spec writes it: with the
 *   arguments its forms take, `*` only in COUNT(*), DISTINCT only on the
 *   aggregates that take it, WITHIN GROUP on PERCENTILE_CONT and
 *   PERCENTILE_DISC only and always, FILTER only on an aggregate, and OVER
 *   only on an aggregate or a window function. CAST and TRY_CAST cast only
 *   to a type the spec lists, written without quotes, with no more
 *   parameters than it takes, each a value SQL:2003 takes. EXTRACT,
 *   DATE_PART, DATE_TRUNC, DATEDIFF and DATEADD take their part as the spec
 *   writes it: a string for DATE_TRUNC and DATE_PART, a name without quotes
 *   for the others, and one the spec lists where it lists them.
 *   These names match the spec's lists in ASCII letter case only.
 * - A quoted name holds at least one character (SQL:2003 5.2).
 * - In text order, a window function needs OVER, and a field's `sql`
 *   (`isField`) calls neither AGG nor an aggregate without OVER.
 * - Then each call, after the calls inside it and in text order beside
 *   others (the order calls end in), is checked:
 *   - first for a call it holds where SQL:2011 takes none (see heldProblem):
 *     an aggregate holds no window function, one without OVER holds no other
 *     aggregate, PERCENTILE_CONT, PERCENTILE_DISC and MEDIAN hold none in
 *     their argument or WITHIN GROUP (6.9, 10.9), and a window's PARTITION
 *     BY and ORDER BY hold no window function (7.11). AGG keeps its own
 *     rules;
 *   - then for its form (see formProblem): RANK, DENSE_RANK, NTILE, LAG and
 *     LEAD need ORDER BY, and they, PERCENT_RANK, CUME_DIST and ROW_NUMBER
 *     take no frame (SQL:2011 6.10); an aggregate with DISTINCT or WITHIN
 *     GROUP, and MEDIAN, take neither ORDER BY nor a frame (6.10); NTILE's
 *     number of tiles, NTH_VALUE's row number and LAG and LEAD's offset are
 *     literals of scale 0, at least 1 for NTILE and NTH_VALUE, and unsigned
 *     for LAG and LEAD (6.10); and a frame is one SQL:2003 (7.11) takes: its
 *     offsets are unsigned numbers, of scale 0 for ROWS, its bounds are in
 *     order, and a RANGE frame with an offset has one sort key.
 * So a text gets one problem, the first of these it has. Advice that shows a
 * call shows one whose inner calls have no problem, with every problem of
 * its own form fixed, so every advised form loads. Each problem names the
 * `sql`, and one that OSSIE_SQL_2026 cannot say ends with the advice to
 * write engine-specific SQL in a `nonportable_dialects` entry, as the spec
 * says (see holdsOssieSqlError).
 */
export function validateOssieSql(
    text: string, opts: OssieSqlOptions = {}): OssieSqlCheck {
  const parsed = parseOssie(text);
  if ('error' in parsed) {
    // A text nested deeper than the parser reads is refused with the
    // parser's message alone. The parser's message is the one the flag-off
    // path gives too, so it shows a format character as written.
    if (parsed.error.deep) {
      return {error: `${SQL_PROBLEM}${parsed.error.message}`};
    }
    return {
      error: `${NOT_OSSIE_SQL}${parsed.error.message})${NONPORTABLE_ADVICE}`,
    };
  }
  const long = ossieNames(parsed.tree)
                   .map(n => [...n.name])
                   .find(chars => chars.length > MAX_OSSIE_NAME);
  if (long) {
    return {
      error: `${LONG_NAME}${
          shownName(long.slice(0, 20).join(''))}...', which is ` +
          `longer than ${MAX_OSSIE_NAME} characters; ${OSSIE_SQL} names ` +
          `take at most ${MAX_OSSIE_NAME}`,
    };
  }
  const unsafe = ossieNames(parsed.tree).find(
      n => !n.quoted && UNSAFE_NAME_CHARACTER.test(n.name));
  if (unsafe) {
    const [character] = UNSAFE_NAME_CHARACTER.exec(unsafe.name)!;
    return {
      error: `'sql' names '${shownName(unsafe.name)}', which holds ${
          shownName(character)}, an invisible character kcmd does not take ` +
          `in a name${UNSAFE_NAME_ADVICE}`,
    };
  }
  const nodes = ossieNodes(parsed.tree);
  const [first] =
      nodes.flatMap(node => vocabularyProblem(node, text, opts) ?? [])
          .sort((a, b) => a.at - b.at);
  if (first) return {error: first.problem};
  // An empty quoted name where a call name, CAST type or date part stands is
  // refused above, as #733 refuses any quoted one there.
  if (ossieNames(parsed.tree).some(n => n.quoted && n.name === '')) {
    return {error: `'sql' writes the empty quoted name ""${EMPTY_NAME_ADVICE}`};
  }
  // A call comes before the calls inside it, so these are in text order too.
  const calls = nodes.filter((n): n is OssieCall => n.kind === 'functionCall');
  for (const node of calls) {
    const problem = placementProblem(
        upperAscii(node.name.name), !!node.over, opts.isField);
    if (problem) return {error: `${SQL_PROBLEM}${problem}`};
  }
  // A call ends after the calls inside it, so in the order calls end, each
  // comes after the calls inside it, and calls side by side in text order.
  for (const node of [...calls].sort((a, b) => a.end - b.end)) {
    const name = upperAscii(node.name.name);
    const problem = heldProblem(node, name, text, opts) ??
        formProblem(node, name, text, parsed.tree, opts);
    if (problem) return {error: problem};
  }
  return {ok: true, tree: parsed.tree};
}

/**
 * Whether `problem` holds a problem validateOssieSql gives, which ends with
 * its own advice, so a caller adds none.
 */
export function holdsOssieSqlError(problem: string): boolean {
  return [
    NONPORTABLE_ADVICE, POSITION_ADVICE, PART_ADVICE, QUOTED_CALL_ADVICE,
    QUOTED_TYPE_ADVICE, QUOTED_EXTRACT_ADVICE, LONG_NAME, EMPTY_NAME_ADVICE,
    UNSAFE_NAME_ADVICE,
    SQL_PROBLEM,
    CAST_INTEGER_ADVICE, CAST_LEAST_ADVICE, CAST_SCALE_ADVICE, ORDER_ADVICE,
    FRAME_ADVICE, SORT_KEY_ADVICE, ROWS_OFFSET_ADVICE, RANGE_OFFSET_ADVICE,
    BOUND_ORDER_ADVICE,
    FRAME_START_ADVICE, FRAME_END_ADVICE, AGGREGATE_ONCE_ADVICE,
    WINDOW_OUTSIDE_ADVICE, SORT_BY_ADVICE, UNORDERED_WINDOW_ADVICE,
    WINDOW_IN_WINDOW_ADVICE, WORDS_ADVICE,
  ].some(part => problem.includes(part));
}
