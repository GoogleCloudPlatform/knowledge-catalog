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
import {OSSIE_FIELD_AGGREGATES, OSSIE_WINDOW_FUNCTIONS, OssieNode, ossieNodes, ossieReferences, ossieSoleReference, ossieTree, parseOssie, tokenizeOssie} from './ossie_parser';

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

export type OssieSqlCheck =
    {ok: true; tree: OssieNode}|{warning: string}|{error: string};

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

function bannedOssieCallError(
    name: string, windowed: boolean, isField?: boolean,
    inSubquery = false): string|undefined {
  if (name === 'METRIC') return metricReservedMessage(isField);
  if (OSSIE_WINDOW_FUNCTIONS.has(name) && !windowed) {
    return `${name} is a window function and requires an OVER clause`;
  }
  if (isField) {
    if (name === 'AGG') {
      return 'a field expression must be scalar and cannot call AGG; define ' +
          'the aggregation as a metric instead';
    }
    if (!inSubquery && OSSIE_FIELD_AGGREGATES.has(name) && !windowed) {
      return `a field expression must be scalar and cannot call aggregate ` +
          `function ${name} without an OVER clause; define the aggregation ` +
          `as a metric instead`;
    }
  }
  return undefined;
}

const POLYGLOT_OPERAND_END = new Set([
  'VAR', 'QUOTED_IDENTIFIER', 'STRING', 'NUMBER', 'R_PAREN', 'END', 'TRUE',
  'FALSE', 'NULL', 'NATIONAL_STRING',
]);
const POLYGLOT_OPERAND_START = new Set([
  'VAR', 'QUOTED_IDENTIFIER', 'STRING', 'NUMBER', 'L_PAREN', 'PLUS', 'DASH',
  'TILDE', 'TRUE', 'FALSE', 'NULL', 'NATIONAL_STRING', 'NOT', 'CASE', 'CAST',
  'TRY_CAST', 'EXTRACT', 'EXISTS',
]);
const POLYGLOT_VENDOR_STRINGS = new Set([
  'HEX_STRING', 'BIT_STRING', 'RAW_STRING', 'ESCAPE_STRING',
]);
const POLYGLOT_WINDOW_WRAPPERS = new Set([
  'within_group', 'filter', 'ignore_nulls', 'respect_nulls',
]);
const POLYGLOT_CALL_ARG_PARENTS = new Set([
  'count', 'function', 'aggregate_function',
]);
const POLYGLOT_AGG_KINDS: Record<string, string> = {
  n_tile: 'NTILE',
  j_s_o_n_object_agg: 'JSON_OBJECTAGG',
  j_s_o_n_array_agg: 'JSON_ARRAYAGG',
  list_agg: 'LISTAGG',
  bitwise_and_agg: 'BIT_AND',
  bitwise_or_agg: 'BIT_OR',
  bitwise_xor_agg: 'BIT_XOR',
  logical_and: 'BOOL_AND',
  logical_or: 'BOOL_OR',
  count_if: 'COUNTIF',
};

function hasUnclosedBlockComment(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      for (i++; i < text.length; i++) {
        if (text[i] === ch) {
          if (text[i + 1] === ch) i++;
          else break;
        }
      }
    } else if (ch === '-' && text[i + 1] === '-') {
      const nl = text.indexOf('\n', i + 2);
      if (nl < 0) return false;
      i = nl;
    } else if (ch === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close < 0) return true;
      i = close + 1;
    }
  }
  return false;
}

const isUnquotedWord = (t: SqlToken): boolean =>
    t.token_type !== 'STRING' && t.token_type !== 'QUOTED_IDENTIFIER' &&
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(t.text);

// Index of the matching `(` for `tokens[close]` (`R_PAREN`), or -1.
function matchingOpenParen(tokens: SqlToken[], close: number): number {
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    if (tokens[i].token_type === 'R_PAREN') depth++;
    else if (tokens[i].token_type === 'L_PAREN' && --depth === 0) return i;
  }
  return -1;
}

// Rewrites ANSI postfix `fn(...) IGNORE|RESPECT NULLS OVER` to `fn(...) OVER`
// (keeping offsets) so polyglot's generic parser can validate expressions where
// an inner clause outside `ossie_parser` sits beside postfix null treatment.
function stripPostfixNullTreatmentBeforeOver(
    text: string, tokens: SqlToken[]): string|undefined {
  const chars = [...text];
  let changed = false;
  for (let i = 1; i + 2 < tokens.length; i++) {
    const prev = tokens[i - 1];
    const w = tokens[i].text.toUpperCase();
    if (prev.token_type === 'R_PAREN' && isUnquotedWord(tokens[i]) &&
        (w === 'IGNORE' || w === 'RESPECT') && isUnquotedWord(tokens[i + 1]) &&
        tokens[i + 1].text.toUpperCase() === 'NULLS' &&
        tokens[i + 2].token_type === 'OVER') {
      const open = matchingOpenParen(tokens, i - 1);
      // Only strip after a call, FILTER(...), or WITHIN GROUP(...), never `(x)`.
      if (open < 1 || !isUnquotedWord(tokens[open - 1])) continue;
      for (let k = tokens[i].span.start; k < tokens[i + 1].span.end; k++) {
        chars[k] = ' ';
      }
      changed = true;
    }
  }
  return changed ? chars.join('') : undefined;
}

// Verifies a single expression's tokens and polyglot generic AST against
// Apache Ossie's portable OSSIE_SQL_2026 rules when `parseOssie` cannot read
// the construct directly. Returns an error message when invalid or forbidden,
// or undefined when valid SQL outside kcmd's Ossie parser grammar.
function polyglotOssieFallbackError(
    text: string, parseError: string, isField?: boolean): string|undefined {
  if (!loadedEngine) {
    throw new Error('the SQL parser is not loaded; call loadSqlEngine() first');
  }
  if (hasUnclosedBlockComment(text)) return parseError;
  const tokRes = loadedEngine.tokenize(text, 'generic');
  if (!tokRes.success || !tokRes.tokens?.length) return parseError;
  const tokens = tokRes.tokens;
  if (tokens[0].token_type === 'ALL' && tokens.length > 1) {
    return 'expected an expression, found an alias';
  }
  const chars = [...text];
  let hasInfixMod = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    if (t.token_type === 'D_COLON') {
      return `'::' casts are not part of OSSIE_SQL_2026; write CAST(x AS type)`;
    }
    if (t.token_type === 'L_BRACKET') {
      return `'[...]' arrays and subscripts are not part of OSSIE_SQL_2026`;
    }
    if (t.token_type === 'L_BRACE') {
      return `'{...}' literals are not part of OSSIE_SQL_2026`;
    }
    if (t.token_type === 'PARAMETER' ||
        (t.token_type === 'VAR' && t.text.startsWith('@'))) {
      return 'query parameters are not part of OSSIE_SQL_2026';
    }
    if (POLYGLOT_VENDOR_STRINGS.has(t.token_type)) return parseError;
    if (t.token_type === 'QUOTED_IDENTIFIER' && chars[t.span.start] === '`') {
      return 'backtick identifiers are not part of OSSIE_SQL_2026; use double quotes';
    }
    if (t.token_type === 'I_R_LIKE' || t.token_type === 'NOT_R_LIKE' ||
        t.token_type === 'NOT_I_R_LIKE' ||
        (t.token_type === 'TILDE' && prev &&
         POLYGLOT_OPERAND_END.has(prev.token_type))) {
      return parseError;
    }
    const upperTok = t.text.toUpperCase();
    // Reject truncated TIME/TIMESTAMP WITH/WITHOUT [TIME] without ZONE, and
    // IGNORE/RESPECT NULLS written before FILTER or WITHIN GROUP.
    if (isUnquotedWord(t) && (t.token_type === 'WITH' || upperTok === 'WITHOUT')) {
      const afterTime = prev?.token_type === 'TIME' ||
          prev?.token_type === 'TIMESTAMP' ||
          (prev?.token_type === 'R_PAREN' &&
           matchingOpenParen(tokens, i - 1) > 0 &&
           ['TIME', 'TIMESTAMP'].includes(
               tokens[matchingOpenParen(tokens, i - 1) - 1].token_type));
      const wordAt = (idx: number, w: string) =>
          Boolean(tokens[idx] && isUnquotedWord(tokens[idx]) &&
                  tokens[idx].text.toUpperCase() === w);
      const validTz = (wordAt(i + 1, 'TIME') && wordAt(i + 2, 'ZONE')) ||
          (t.token_type === 'WITH' && wordAt(i + 1, 'LOCAL') &&
           wordAt(i + 2, 'TIME') && wordAt(i + 3, 'ZONE'));
      if (afterTime && !validTz) return parseError;
    }
    if (isUnquotedWord(t) && (upperTok === 'IGNORE' || upperTok === 'RESPECT') &&
        next && isUnquotedWord(next) && next.text.toUpperCase() === 'NULLS' &&
        tokens[i + 2] && isUnquotedWord(tokens[i + 2]) &&
        (tokens[i + 2].text.toUpperCase() === 'FILTER' ||
         tokens[i + 2].text.toUpperCase() === 'WITHIN')) {
      return parseError;
    }
    if (t.token_type === 'VAR' && upperTok === 'MOD' && prev && next &&
        POLYGLOT_OPERAND_END.has(prev.token_type) &&
        POLYGLOT_OPERAND_START.has(next.token_type)) {
      hasInfixMod = true;
    }
  }
  let wrapped = loadedEngine.parse(`SELECT ${text}`, 'generic');
  if (!wrapped.success || !wrapped.ast) {
    const alt = stripPostfixNullTreatmentBeforeOver(text, tokens);
    if (alt) wrapped = loadedEngine.parse(`SELECT ${alt}`, 'generic');
  }
  if (!wrapped.success || !wrapped.ast) return parseError;
  const stmts = wrapped.ast.filter(Boolean);
  if (stmts.length !== 1) {
    return `expected a single expression but found ${stmts.length} statements`;
  }
  const root = stmts[0] as Record<string, any>;
  const sel = root?.select;
  if (!sel || !Array.isArray(sel.expressions) || sel.expressions.length !== 1) {
    return parseError;
  }
  for (const [k, v] of Object.entries(sel)) {
    if (k === 'expressions' || k === 'post_select_comments') continue;
    if (v === null || v === undefined || v === false) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    return parseError;
  }
  const expr = sel.expressions[0];
  const walk = (node: unknown, windowed: boolean, inStruct: boolean,
                inCallArg: boolean, inSubquery: boolean): string|undefined => {
    if (!node || typeof node !== 'object') return undefined;
    if (Array.isArray(node)) {
      for (const el of node) {
        const err = walk(el, false, inStruct, inCallArg, inSubquery);
        if (err) return err;
      }
      return undefined;
    }
    const entries = Object.entries(node as Record<string, any>);
    // Multi-key structs (over, joins, order_by, cte) and 1-key struct wrappers
    // ({this: <expr>} on where_clause/having/qualify/limit, or array fields)
    // are walked through all of their property values. Unit AST variants such
    // as `{row_number: null}` have `body === null` and stay tagged nodes.
    if (entries.length !== 1 || entries[0][0] === 'this' ||
        Array.isArray(entries[0][1]) ||
        (entries[0][1] !== null && typeof entries[0][1] !== 'object')) {
      for (const [, v] of entries) {
        const err = walk(v, false, false, false, inSubquery);
        if (err) return err;
      }
      return undefined;
    }
    const [kind, body] = entries[0];
    if (kind === 'interval') return 'INTERVAL is not part of OSSIE_SQL_2026';
    if (kind === 'parameter' || kind === 'placeholder') {
      return 'query parameters are not part of OSSIE_SQL_2026';
    }
    if (kind === 'mod' && hasInfixMod) return parseError;
    if ((kind === 'like' || kind === 'i_like' || kind === 'similar_to') &&
        body?.escape != null) {
      return 'LIKE ... ESCAPE is not part of OSSIE_SQL_2026';
    }
    if (kind === 'in' && body?.query == null &&
        (!Array.isArray(body?.expressions) || body.expressions.length === 0)) {
      return 'IN list must contain at least one value';
    }
    if (kind === 'alias' && !inStruct) {
      return 'expected an expression, found an alias';
    }
    if (kind === 'star' && !inCallArg) {
      return `'*' is only valid as the argument of a function call, as in COUNT(*)`;
    }
    if (kind === 'paren' && windowed) return parseError;
    const upper = kind.toUpperCase();
    const callName = (kind === 'function' || kind === 'aggregate_function') &&
            typeof body?.name === 'string' ?
        body.name.toUpperCase() :
        POLYGLOT_AGG_KINDS[kind] ??
        ((OSSIE_WINDOW_FUNCTIONS.has(upper) ||
          OSSIE_FIELD_AGGREGATES.has(upper)) ?
             upper :
             undefined);
    if (callName) {
      const err = bannedOssieCallError(callName, windowed, isField, inSubquery);
      if (err) return err;
    }
    if (!body) return undefined;
    const childStruct = kind === 'function' &&
        typeof body.name === 'string' && body.name.toUpperCase() === 'STRUCT';
    const childCallArg = POLYGLOT_CALL_ARG_PARENTS.has(kind);
    const childSubquery = inSubquery || kind === 'select';
    for (const [k, v] of Object.entries(body)) {
      const childWindowed =
          kind === 'window_function' ? k === 'this' :
          POLYGLOT_WINDOW_WRAPPERS.has(kind) ? (k === 'this' && windowed) :
                                               false;
      const err = walk(
          v, childWindowed, childStruct && k === 'args',
          childCallArg && (k === 'this' || k === 'args'), childSubquery);
      if (err) return err;
    }
    return undefined;
  };
  return walk(expr, false, false, false, false);
}

function endsWithBareInterval(node: OssieNode): boolean {
  if (node.kind === 'reference') {
    return node.parts.length === 1 && !node.parts[0].quoted &&
        node.parts[0].name.toUpperCase() === 'INTERVAL';
  }
  return node.kind === 'additive' && endsWithBareInterval(node.right);
}

/**
 * Validates `text`, a non-blank OSSIE_SQL_2026 `sql` expression:
 * - Parses with kcmd's `parseOssie` (with 0.3.0 syntax enabled). When parsed,
 *   refuses `INTERVAL` arithmetic, `METRIC(...)`, unwindowed window functions,
 *   and (on fields) `AGG(...)` or unwindowed aggregate functions.
 * - When `parseOssie` cannot read `text`, verifies the full expression with
 *   polyglot's generic SQL parser against Apache Ossie's portable rules and
 *   banned calls: valid SQL returns a warning so tree-based checks skip it,
 *   and invalid or forbidden SQL returns an error.
 */
export function validateOssieSql(
    text: string, opts: {isField?: boolean} = {}): OssieSqlCheck {
  const parsed = parseOssie(text, true);
  if ('tree' in parsed) {
    for (const node of ossieNodes(parsed.tree)) {
      if (node.kind === 'additive' && (node.op === '+' || node.op === '-') &&
          endsWithBareInterval(node.left)) {
        return {error: 'INTERVAL is not part of OSSIE_SQL_2026'};
      }
      if (node.kind !== 'functionCall') continue;
      const err = bannedOssieCallError(
          node.name.name.toUpperCase(), !!node.over, opts.isField);
      if (err) return {error: err};
    }
    return {ok: true, tree: parsed.tree};
  }
  if (parsed.error.message.includes('levels of nesting')) {
    return {error: parsed.error.message};
  }
  const err = polyglotOssieFallbackError(
      text, parsed.error.message, opts.isField);
  if (err) return {error: err};
  return {
    warning: "uses SQL syntax that kcmd's Ossie parser cannot read yet; " +
        'checks that need a parse tree will skip it',
  };
}
