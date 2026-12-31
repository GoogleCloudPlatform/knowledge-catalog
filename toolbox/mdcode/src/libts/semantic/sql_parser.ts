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
import {declaredName, NameLookup, upperAscii, upperOssie} from './names';
import {OSSIE_RESERVED, ossieDatePart, OssieFrameBound, OssieIdentifier, OssieNode, ossieNodes, ossieReferences, ossieSoleReference, ossieTree, OssieWindow, ossieWindowValues, parseOssie, tokenizeOssie} from './ossie_parser';
import {NILADIC_DATETIME} from './sql_identifiers';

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
  // Full dot-separated path when a struct path has 3 or more parts (for
  // example, `a.b.c`).
  path?: string;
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

// Options for sqlColumns.
export interface SqlColumnsOptions {
  // Treats GoogleSQL bare identifiers parsed as zero-argument `no_parens: true`
  // function nodes as unqualified columns: every quoted occurrence (such as
  // `` `current_date` `` or `` `pi` ``) and every unquoted name outside
  // NILADIC_DATETIME (such as `pi`, `now`, `session_user`), while leaving
  // unquoted CURRENT_DATE, CURRENT_TIME, CURRENT_DATETIME, and
  // CURRENT_TIMESTAMP as niladic calls.
  bareGoogleSql?: boolean;
  // Preserves the full dot-separated `path` on 3+-part column references.
  includePath?: boolean;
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
export function sqlColumns(
    expression: string, dialect: string,
    opts?: SqlColumnsOptions): SqlColumn[]|undefined {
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
  const engineDialect = PARSER_DIALECTS[dialect.toUpperCase()] ?? 'generic';
  const niladicSeen = opts?.bareGoogleSql ? new Set<string>() : undefined;
  const columns: SqlColumn[] = [];
  collectColumns(tree, columns, new Set(), engineDialect, niladicSeen);
  const result = (niladicSeen?.size ?
      quotedNiladicColumns(expression, dialect, engineDialect, niladicSeen) :
      undefined) ?? columns;
  if (!opts?.includePath) {
    for (const c of result) delete c.path;
  }
  return withWritten(result, expression, dialect);
}

// Re-parses `expression` with each bare QUOTED_IDENTIFIER matching a name in
// `niladicSeen` replaced by a placeholder so the SQL engine reads it as an
// unqualified column rather than a `no_parens: true` function, while keeping
// unquoted NILADIC_DATETIME calls intact. Returns undefined when no matching
// quoted token is present.
function quotedNiladicColumns(
    expression: string, dialect: string, engineDialect: string,
    niladicSeen: ReadonlySet<string>): SqlColumn[]|undefined {
  const tokens = sqlTokens(expression, dialect);
  if (!tokens) return undefined;
  const candidates = tokens.filter(
      (t, i) => t.token_type === 'QUOTED_IDENTIFIER' &&
          niladicSeen.has(t.text.toUpperCase()) &&
          tokens[i - 1]?.token_type !== 'DOT' &&
          tokens[i - 1]?.token_type !== 'D_AT' &&
          tokens[i + 1]?.token_type !== 'DOT' &&
          tokens[i + 1]?.token_type !== 'L_PAREN');
  if (!candidates.length) return undefined;
  const chars = Array.from(expression);
  let stem = 'kcmd_qid_';
  while (expression.toLowerCase().includes(stem)) stem += '_';
  const identChar = /[A-Za-z0-9_]/;
  const byPlaceholder = new Map<string, string>();
  const placeholderFor = new Map<string, string>();
  let sub = '';
  let end = 0;
  for (const t of candidates) {
    let ph = placeholderFor.get(t.text);
    if (ph === undefined) {
      ph = `${stem}${byPlaceholder.size}`;
      placeholderFor.set(t.text, ph);
      byPlaceholder.set(ph, t.text);
    }
    const {start, end: after} = t.span;
    const padLeft = start > 0 && identChar.test(chars[start - 1]) ? ' ' : '';
    const padRight =
        after < chars.length && identChar.test(chars[after]) ? ' ' : '';
    sub += chars.slice(end, start).join('') + padLeft + ph + padRight;
    end = after;
  }
  sub += chars.slice(end).join('');
  const subTree = sqlExpressionTree(sub, dialect);
  if (!subTree) return undefined;
  const cols: SqlColumn[] = [];
  collectColumns(subTree, cols, new Set(), engineDialect, new Set());
  return cols.map(c => {
    const orig = c.qualifier === undefined ?
        byPlaceholder.get(c.name.toLowerCase()) :
        undefined;
    return orig !== undefined ? columnOf(undefined, {name: orig, quoted: true}) :
                                c;
  });
}

// Whether `node` is an unquoted OSSIE_SQL_2026 call to AGG.
export function isOssieAggCall(node: OssieNode):
    node is Extract<OssieNode, {kind: 'functionCall'}> {
  return node.kind === 'functionCall' && !node.name.quoted &&
      upperAscii(node.name.name) === 'AGG';
}

// The first modifier written on an OSSIE_SQL_2026 AGG call, or undefined.
export function ossieAggModifier(
    call: Extract<OssieNode, {kind: 'functionCall'}>): string|undefined {
  if (call.withinGroup) return 'a WITHIN GROUP clause';
  if (call.filter) return 'a FILTER clause';
  if (call.over) return 'an OVER clause';
  return undefined;
}

// Whether `id` matches the OSSIE_SQL_2026 `source` qualifier (Unicode
// case-normal form `'SOURCE'` when unquoted, `"SOURCE"` only when quoted).
export function ossieSourceQualifierMatches(
    id: {name: string; quoted?: boolean}): boolean {
  return id.quoted ? id.name === 'SOURCE' : upperOssie(id.name) === 'SOURCE';
}

export interface OssieAggCall {
  call: Extract<OssieNode, {kind: 'functionCall'}>;
  written: string;
  modifier?: string;
  nested: boolean;
}

// Every AGG call in an OSSIE_SQL_2026 `expression` in source order, or
// undefined when unreadable.
export function ossieAggCalls(expression: string): OssieAggCall[]|undefined {
  if (!expression.trim()) return [];
  const tree = ossieTree(expression);
  if (!tree) return undefined;
  const calls: OssieAggCall[] = [];
  const inside = new Set<OssieNode>();
  for (const node of ossieNodes(tree)) {
    if (!isOssieAggCall(node)) continue;
    calls.push({
      call: node,
      written: withoutComments(
                   expression.slice(node.start, node.end), OSSIE_SQL, true,
                   true)
                   .trim(),
      modifier: ossieAggModifier(node),
      nested: inside.has(node),
    });
    for (const n of ossieNodes(node)) {
      if (n !== node) inside.add(n);
    }
  }
  return calls;
}

// Whether an OSSIE_SQL_2026 AGG call has one 2-part `source.<measure>` arg.
export function isOssieAggSourceRef(
    call: Extract<OssieNode, {kind: 'functionCall'}>): boolean {
  const [arg] = call.args;
  return !call.star && !call.distinct && call.args.length === 1 &&
      arg.kind === 'reference' && arg.parts.length === 2 &&
      ossieSourceQualifierMatches(arg.parts[0]);
}

// Valid bare `AGG(source.<measure>)` calls in `item.sql`, as written.
export function aggSourceCalls(item: {sql?: string}): string[] {
  if (!item.sql) return [];
  return (ossieAggCalls(item.sql) ?? [])
      .filter(c => !c.nested && !c.modifier && isOssieAggSourceRef(c.call))
      .map(c => c.written);
}

// A valid bare `AGG(E.m)` reference to an entity-scoped metric in 0.3.0 `sql`.
export interface EntityMetricRef {
  entity: string;
  metric: string;
  qualifiedName: string;
}

// Declared entity names and each entity's declared entity-scoped metric names.
export interface EntityMetricsIndex {
  entities: NameLookup;
  metricsByEntity: ReadonlyMap<string, NameLookup>;
}

// Builds a lookup of declared entities and their entity-scoped metrics.
export function entityMetricsIndex(
    entities: ReadonlyArray<{name: string; metrics?: ReadonlyArray<{name: string}>}> = []):
    EntityMetricsIndex {
  return {
    entities: new NameLookup(entities.map(e => e.name)),
    metricsByEntity: new Map(entities.map(
        e => [e.name, new NameLookup((e.metrics ?? []).map(m => m.name))])),
  };
}

// Resolves a single OSSIE_SQL_2026 AGG call when it is a valid bare `AGG(E.m)`
// naming a declared entity-scoped metric under Ossie `'upper'` matching.
export function ossieAggMetricRef(
    agg: OssieAggCall, index: EntityMetricsIndex): EntityMetricRef|undefined {
  const {call} = agg;
  if (agg.nested || agg.modifier || call.star || call.distinct || call.args.length !== 1) {
    return undefined;
  }
  const [arg] = call.args;
  if (arg.kind !== 'reference' || arg.parts.length !== 2) return undefined;
  const entity = declaredName(arg.parts[0].name, arg.parts[0].quoted, index.entities, 'upper');
  const metrics = entity === undefined ? undefined : index.metricsByEntity.get(entity);
  const metric = metrics && declaredName(arg.parts[1].name, arg.parts[1].quoted, metrics, 'upper');
  return metric === undefined ? undefined : {entity: entity!, metric, qualifiedName: `${entity}.${metric}`};
}

// Valid bare `AGG(E.m)` entity-scoped metric references in an OSSIE_SQL_2026
// `expression`, in source order.
export function ossieAggMetricRefs(
    expression: string, index: EntityMetricsIndex): EntityMetricRef[] {
  return (ossieAggCalls(expression) ?? []).flatMap(agg => {
    const ref = ossieAggMetricRef(agg, index);
    return ref ? [ref] : [];
  });
}

// A non-AGG column reference from `ossieMetricSql`, carrying the innermost
// aggregate host name when the position forbids a nested `AGG(...)`.
export interface OssieMetricColumn extends SqlColumn {
  forbidsAggHost?: string;
}

export interface OssieAggregateFilter {
  call: string;
  argEntities: string[];
  filterEntities: string[];
  filterHasAgg: boolean;
}

// Single-pass parse result for a 0.3.0 model-level metric's OSSIE_SQL_2026 text.
export interface OssieMetricSql {
  columns: OssieMetricColumn[];
  long: string[];
  invalidAggCalls: OssieAggCall[];
  aggRefs: EntityMetricRef[];
  reached: string[];
  homeReached: string[];
  filterCalls: OssieAggregateFilter[];
}

const isOssieAggregate = (call: OssieCall) => !call.name.quoted &&
    OSSIE_FUNCTIONS.get(upperAscii(call.name.name))?.kind === 'aggregate';
const ossieAggregateArgs = (call: OssieCall): OssieNode[] =>
    [...call.args, ...(call.withinGroup ?? []).map(s => s.expr)];
const markStrict = (node: OssieNode, out: Set<OssieNode>) => {
  for (const d of ossieNodes(node)) if (d !== node) out.add(d);
};

// Collects non-date-part references under `roots`, resolving `AGG(E.m)` and
// 2-part qualifiers against `index` when supplied. When `skipNestedFilter` is
// true, skips `FILTER` clauses on nested aggregates so they do not determine an
// outer aggregate's home entity.
function collectOssieRefs(
    roots: readonly OssieNode[], index?: EntityMetricsIndex,
    skipNestedFilter = true) {
  const entities: string[] = [];
  let incomplete = false;
  let hasRef = false;
  let hasAgg = false;
  const skipped = new Set<OssieNode>();
  const insideAgg = new Set<OssieNode>();
  for (const d of roots.flatMap(ossieNodes)) {
    const part = ossieDatePart(d);
    if (part) skipped.add(part);
    if (insideAgg.has(d) || skipped.has(d)) continue;
    if (d.kind === 'functionCall') {
      const call = d;
      if (isOssieAggCall(d)) {
        hasRef = true;
        hasAgg = true;
        const ref = index && ossieAggMetricRef(
            {call: d, written: '', modifier: ossieAggModifier(d), nested: false},
            index);
        if (ref && !entities.includes(ref.entity)) entities.push(ref.entity);
        else if (index && !ref) incomplete = true;
        markStrict(d, insideAgg);
      } else if (skipNestedFilter && call.filter && isOssieAggregate(call)) {
        ossieNodes(call.filter).forEach(f => skipped.add(f));
      }
    } else if (d.kind === 'reference') {
      hasRef = true;
      if (!index) continue;
      const e = d.parts.length === 2 ?
          declaredName(d.parts[0].name, d.parts[0].quoted, index.entities, 'upper') :
          undefined;
      if (e === undefined) incomplete = true;
      else if (!entities.includes(e)) entities.push(e);
    }
  }
  return {entities, incomplete, hasRef, hasAgg};
}

// Column references `expression` reads in `OSSIE_SQL_2026` for entity
// inference, skipping `FILTER` clauses on aggregates whose arguments read no
// reference. Keeps the first two parts of longer paths, matching `sqlColumns`.
export function ossieInferenceColumns(expression: string): SqlColumn[]|undefined {
  if (!expression.trim()) return [];
  const tree = ossieTree(expression);
  if (!tree) return undefined;
  const ignored = new Set<OssieNode>();
  const insideAgg = new Set<OssieNode>();
  const cols: SqlColumn[] = [];
  for (const node of ossieNodes(tree)) {
    const part = ossieDatePart(node);
    if (part) ignored.add(part);
    if (node.kind === 'functionCall' && !insideAgg.has(node)) {
      const call = node;
      if (isOssieAggCall(node)) markStrict(node, insideAgg);
      else if (call.filter && isOssieAggregate(call) &&
               !collectOssieRefs(ossieAggregateArgs(call)).hasRef) {
        ossieNodes(call.filter).forEach(d => ignored.add(d));
      }
    } else if (node.kind === 'reference' && !ignored.has(node)) {
      const [first, second] = node.parts;
      cols.push(second ? columnOf(first, second) : columnOf(undefined, first));
    }
  }
  return cols;
}

// Parses a 0.3.0 model-level metric's OSSIE_SQL_2026 `expression` once and
// collects non-AGG references, invalid non-nested AGG calls, valid bare
// `AGG(E.m)` refs, aggregate FILTER calls, and deduplicated reached entities in
// source order (`homeReached` omits FILTER clauses on aggregates whose
// arguments read no reference), or undefined when unreadable.
export function ossieMetricSql(
    expression: string, index: EntityMetricsIndex): OssieMetricSql|undefined {
  if (!expression.trim()) {
    return {columns: [], long: [], invalidAggCalls: [], aggRefs: [], reached: [], homeReached: [], filterCalls: []};
  }
  const tree = ossieTree(expression);
  if (!tree) return undefined;
  const columns: OssieMetricColumn[] = [];
  const long: string[] = [];
  const invalidAggCalls: OssieAggCall[] = [];
  const aggRefs: EntityMetricRef[] = [];
  const reached: string[] = [];
  const homeReached: string[] = [];
  const filterCalls: OssieAggregateFilter[] = [];
  const skipped = new Set<OssieNode>();
  const insideAgg = new Set<OssieNode>();
  const emptyArgFilter = new Set<OssieNode>();
  const forbidsAggHost = new Map<OssieNode, string>();
  const addUnique = (list: string[], e: string|undefined) => {
    if (e !== undefined && !list.includes(e)) list.push(e);
  };
  for (const node of ossieNodes(tree)) {
    const part = ossieDatePart(node);
    if (part) skipped.add(part);
    if (node.kind === 'functionCall') {
      const call = node;
      if (isOssieAggCall(node)) {
        const agg: OssieAggCall = {
          call: node,
          written: withoutComments(
                       expression.slice(node.start, node.end), OSSIE_SQL, true,
                       true)
                       .trim(),
          modifier: ossieAggModifier(node),
          nested: insideAgg.has(node),
        };
        if (!agg.nested) {
          const ref = ossieAggMetricRef(agg, index);
          if (ref) {
            aggRefs.push(ref);
            addUnique(reached, ref.entity);
            if (!emptyArgFilter.has(node)) addUnique(homeReached, ref.entity);
          } else {
            invalidAggCalls.push(agg);
          }
        }
        // Valid 0.3.0 AGG takes no modifiers, so skip all strict descendants.
        markStrict(node, insideAgg);
      } else if (!insideAgg.has(call)) {
        // Mirror heldProblem's nested-aggregate boundary so bare E.m advice
        // never recommends writing AGG(E.m) where validateOssieSql refuses it.
        const fnName = upperAscii(call.name.name);
        if (isOssieAggregate(call)) {
          const argRoots = ossieAggregateArgs(call);
          const forbidden = !call.over ? [
            ...argRoots,
            ...(call.filter ? [call.filter] : []),
          ] : call.withinGroup || READ_AS.get(fnName) === 'PERCENTILE_CONT' ?
              argRoots :
              [];
          for (const root of forbidden) {
            for (const d of ossieNodes(root)) forbidsAggHost.set(d, call.name.written);
          }
          if (call.filter) {
            const args = collectOssieRefs(argRoots, index, true);
            if (!args.hasRef) ossieNodes(call.filter).forEach(d => emptyArgFilter.add(d));
            const filter = collectOssieRefs([call.filter], index, false);
            if (!args.incomplete && !filter.incomplete && filter.entities.length) {
              filterCalls.push({
                call: call.name.written,
                argEntities: args.entities,
                filterEntities: filter.entities,
                filterHasAgg: filter.hasAgg,
              });
            }
          }
        }
      }
    } else if (node.kind === 'reference' && !skipped.has(node) && !insideAgg.has(node)) {
      const {parts} = node;
      if (parts.length > 2) {
        long.push(parts.map(p => p.written ?? p.name).join('.'));
      } else if (parts.length === 2) {
        const host = forbidsAggHost.get(node);
        columns.push(host ? {...columnOf(parts[0], parts[1]), forbidsAggHost: host} :
                            columnOf(parts[0], parts[1]));
        const entity =
            declaredName(parts[0].name, parts[0].quoted, index.entities, 'upper');
        addUnique(reached, entity);
        if (!emptyArgFilter.has(node)) addUnique(homeReached, entity);
      } else if (parts.length === 1) {
        columns.push(columnOf(undefined, parts[0]));
      }
    }
  }
  return {columns, long, invalidAggCalls, aggRefs, reached, homeReached, filterCalls};
}

// Every reference `expression` reads in `OSSIE_SQL_2026`, split into 1- or
// 2-part columns (`columns`), 3+-part paths as written (`long`), and every
// qualified path of two or more parts in left-to-right order (`qualified`), or
// undefined when the Ossie parser cannot read `expression`. Unlike sqlColumns,
// this keeps 3+-part paths separate so 0.3.0 checks can refuse them instead of
// truncating them to two parts. With `skipAgg`, arguments of AGG calls are
// omitted.
export function ossieColumns(expression: string, skipAgg = false):
    {columns: SqlColumn[]; long: string[]; qualified: string[]}|undefined {
  if (!expression.trim()) return {columns: [], long: [], qualified: []};
  const tree = ossieTree(expression);
  if (!tree) return undefined;
  const columns: SqlColumn[] = [];
  const long: string[] = [];
  const qualified: string[] = [];
  for (const parts of ossieReferences(
           tree, skipAgg ? isOssieAggCall : undefined)) {
    if (parts.length > 2) {
      const path = parts.map(p => p.written ?? p.name).join('.');
      long.push(path);
      qualified.push(path);
    } else if (parts.length === 2) {
      columns.push(columnOf(parts[0], parts[1]));
      qualified.push(`${parts[0].written ?? parts[0].name}.${
          parts[1].written ?? parts[1].name}`);
    } else if (parts.length === 1) {
      columns.push(columnOf(undefined, parts[0]));
    }
  }
  return {columns, long, qualified};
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
// with its comments and executable comments as MySQL reads them. A BigQuery or
// Spanner text that fails the initial parse is retried after normalizing raw
// byte literals (`rb'...'` / `br'...'`) and trailing commas in SELECT lists.
// An OSSIE_SQL_2026 text has no engine tree, so it gives undefined.
export function sqlExpressionTree(
    expression: string, dialect: string,
    opts?: {unwrapMysqlExecutable?: boolean}): any {
  if (isOssie(dialect)) return undefined;
  if (!loadedEngine) {
    throw new Error(
        'the SQL parser is not loaded; call loadSqlEngine() first');
  }
  if (!expression.trim()) return undefined;
  const engineDialect = PARSER_DIALECTS[dialect.toUpperCase()] ?? 'generic';
  const mysqlAt = engineDialect === 'mysql' ?
      mysqlForEngineAt(expression, opts?.unwrapMysqlExecutable ?? true) :
      undefined;
  if (mysqlAt?.unclosedExecutable) return undefined;
  const text = mysqlAt ? mysqlAt.text : expression;
  const parse = (sql: string) => {
    const ast: any = oneExpression(engineDialect, `SELECT ${sql}`) ??
        oneExpression(engineDialect, `SELECT (\n${sql}\n)`, 'paren');
    return ast?.select.expressions[0];
  };
  const tree = parse(text);
  if (tree || engineDialect !== 'bigquery') return tree;
  const normalized = googleSqlForEngine(expression);
  return normalized !== expression ? parse(normalized) : undefined;
}

// Clause tokens that can directly end a SELECT item list in GoogleSQL.
const SELECT_LIST_END = new Set([
  'FROM', 'WHERE', 'GROUP', 'HAVING', 'QUALIFY', 'WINDOW', 'ORDER', 'LIMIT',
  'UNION', 'INTERSECT', 'EXCEPT',
]);

// Rewrites GoogleSQL raw byte literals (`rb'...'`, `br'...'`) as `b'...'` and
// strips valid trailing commas at the end of SELECT item lists.
function googleSqlForEngine(sql: string): string {
  const bytesFixed = normalizeGoogleSqlRawBytes(sql);
  const tokens = loadedEngine!.tokenize(bytesFixed, 'bigquery').tokens;
  if (!tokens?.length) return bytesFixed;
  const inSelect: boolean[] = [false];
  const openers: string[] = [''];
  const dropSpans: Array<{start: number; end: number}> = [];
  const dropTrailing = (i: number) => {
    const prev = tokens[i - 2]?.token_type;
    if (tokens[i - 1]?.token_type === 'COMMA' && prev &&
        !['SELECT', 'DISTINCT', 'ALL', 'COMMA'].includes(prev)) {
      dropSpans.push(tokens[i - 1].span);
    }
  };
  for (let i = 0; i < tokens.length; i++) {
    const k = tokens[i].token_type;
    const depth = openers.length - 1;
    if (k === 'SELECT') inSelect[depth] = true;
    else if (k === 'L_PAREN') {
      openers.push('(');
      inSelect.push(false);
    } else if (k === 'L_BRACKET') {
      openers.push('[');
      inSelect.push(false);
    } else if (k === 'R_PAREN') {
      if (depth > 0 && openers[depth] === '(') {
        if (inSelect[depth]) dropTrailing(i);
        openers.pop();
        inSelect.pop();
      } else {
        inSelect[depth] = false;
      }
    } else if (k === 'R_BRACKET') {
      if (depth > 0 && openers[depth] === '[') {
        openers.pop();
        inSelect.pop();
      }
    } else if (
        inSelect[depth] && SELECT_LIST_END.has(k) &&
        tokens[i - 1]?.token_type !== 'DOT' &&
        tokens[i - 1]?.token_type !== 'AS' &&
        !(k === 'FROM' && tokens[i - 1]?.token_type === 'DISTINCT') &&
        !(k === 'EXCEPT' && tokens[i + 1]?.token_type === 'L_PAREN')) {
      dropTrailing(i);
      inSelect[depth] = false;
    }
  }
  if (!dropSpans.length) return bytesFixed;
  const chars = [...bytesFixed];
  for (let k = dropSpans.length - 1; k >= 0; k--) {
    const {start, end} = dropSpans[k];
    chars.splice(start, end - start, ...Array(end - start).fill(' '));
  }
  return chars.join('');
}

// Rewrites GoogleSQL raw byte literals (`rb`/`br` + single/double/triple quotes
// outside comments, backtick identifiers, and other strings) as `b'...'`.
function normalizeGoogleSqlRawBytes(sql: string): string {
  const skipQuoted = (from: number, triple: boolean): number => {
    const q = sql[from];
    for (let k = from + (triple ? 3 : 1); k < sql.length; k++) {
      if (sql[k] === '\\') k++;
      else if (triple ? sql[k] === q && sql[k + 1] === q && sql[k + 2] === q : sql[k] === q) {
        return k + (triple ? 3 : 1);
      }
    }
    return -1;
  };
  let out = '';
  let last = 0;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if ((c === '-' && sql[i + 1] === '-') || c === '#') {
      for (i += c === '-' ? 2 : 1; i < sql.length && sql[i] !== '\n' && sql[i] !== '\r'; i++);
    } else if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 1;
    } else if (c === '`' || c === '\'' || c === '"') {
      const end = skipQuoted(i, c !== '`' && sql[i + 1] === c && sql[i + 2] === c);
      if (end < 0) break;
      i = end - 1;
    } else if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_$]/.test(sql[j])) j++;
      const word = sql.slice(i, j).toLowerCase();
      if ((word === 'rb' || word === 'br') && (sql[j] === '\'' || sql[j] === '"')) {
        const triple = sql[j + 1] === sql[j] && sql[j + 2] === sql[j];
        const end = skipQuoted(j, triple);
        if (end < 0) break;
        const d = triple ? 3 : 1;
        const body = sql.slice(j + d, end - d).replace(
            /[\\'\n\r]/g, ch => ch === '\n' ? '\\n' : ch === '\r' ? '\\r' : `\\${ch}`);
        out += `${sql.slice(last, i)}b'${body}'`;
        last = end;
        i = end - 1;
      } else {
        i = j - 1;
      }
    }
  }
  return last === 0 ? sql : out + sql.slice(last);
}

// `sql`, a MySQL text, with each comment marker written so that the engine
// reads it as MySQL does. With `unwrapExecutable`, MySQL executable comments
// (`/*! ... */` and `/*!NNNNN ... */`) have their delimiters replaced by spaces
// so validation inspects the SQL inside them. Throws when the engine is not
// loaded.
export function mysqlForEngine(
    sql: string, opts?: {unwrapExecutable?: boolean}): string {
  return mysqlForEngineAt(sql, opts?.unwrapExecutable ?? false).text;
}

// Whether `sql`, a MySQL text, contains an executable comment (`/*! ... */` or
// `/*!NNNNN ... */`) outside strings, quoted identifiers, and regular comments.
export function hasMysqlExecutableComment(sql: string): boolean {
  return mysqlForEngineAt(sql, true).hasExecutable;
}

// Returns `text`, which is `sql`, a MySQL text, as mysqlForEngine writes it.
// `from[i]` is the index in `sql` of code point i of `text`. `tokens` holds the
// engine's tokens of `text` when one call to tokenize read all of it. Each
// change can turn the rest of the text into code or into a comment, so the
// first one goes first. The engine then reads again from the start of the gap
// or token that held the marker, up to the end of the line of the next marker.
// When a string or a comment is still open there, which a token placed after
// the line shows, the engine reads to the end of the text.
function mysqlForEngineAt(sql: string, unwrapExecutable = false): {
  text: string;
  from: number[];
  tokens?: SqlToken[];
  hasExecutable: boolean;
  unclosedExecutable: boolean;
} {
  if (!loadedEngine) {
    throw new Error(
        'the SQL parser is not loaded; call loadSqlEngine() first');
  }
  const chars = [...sql];
  const from = chars.map((_, i) => i);
  // No string or comment is open at `start`, and every marker before it is
  // written as MySQL reads it.
  let inExecutable = false;
  let hasExecutable = false;
  let start = 0;
  let end = lineOfMarker(chars, start, inExecutable);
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
      // MySQL treats \f and \v as whitespace outside strings, quoted
      // identifiers, and comments, whereas @polyglot-sql/sdk fails tokenization
      // at them. Normalize bare \f/\v to a space during validation unwrapping
      // so executable comments holding them stay unwrapped and parseable.
      if (res.success && unwrapExecutable &&
          (chars[read] === '\f' || chars[read] === '\v')) {
        const before = (res.tokens ?? []).map(t => ({
          ...t, span: {...t.span, start: t.span.start + start, end: t.span.end + start},
        }));
        const prior = mysqlMisreadComment(
            chars, before, start, read, unwrapExecutable, inExecutable);
        if (!prior) {
          chars[read] = ' ';
          end = lineOfMarker(chars, start, inExecutable);
          continue;
        }
      }
    } else if (res.success && probe) {
      open = res.tokens?.at(-1)?.span.start !== end - start + 1;
      if (!open) res.tokens!.pop();
    }
    if (!res.success) break;
    const tokens = (res.tokens ?? []).map(t => ({
      ...t, span: {...t.span, start: t.span.start + start, end: t.span.end + start},
    }));
    const fix = mysqlMisreadComment(
        chars, tokens, start, read, unwrapExecutable, inExecutable);
    if (fix === 'open' || (!fix && (read < end || open))) {
      // A string or a comment runs past `end`, or the text cannot be read.
      if (end === chars.length) break;
      end = chars.length;
    } else if (!fix) {
      if (start === 0 && end === chars.length) {
        return {
          text: chars.join(''),
          from,
          tokens,
          hasExecutable,
          unclosedExecutable: inExecutable,
        };
      }
      start = end;
      end = lineOfMarker(chars, start, inExecutable);
    } else {
      // Each part takes the place of one code point.
      const written = fix.parts.flatMap(
          (part, k) => [...part].map(c => ({c, at: from[fix.at + k]})));
      chars.splice(fix.at, fix.parts.length, ...written.map(w => w.c));
      from.splice(fix.at, fix.parts.length, ...written.map(w => w.at));
      if (fix.openExec) {
        inExecutable = true;
        hasExecutable = true;
      }
      if (fix.closeExec) inExecutable = false;
      start = fix.restart;
      end = lineOfMarker(chars, fix.at, inExecutable);
    }
  }
  return {
    text: chars.join(''),
    from,
    hasExecutable,
    unclosedExecutable: inExecutable,
  };
}

// The end of the line that holds the first #, -- or /* (or closing */ while
// inside an unwrapped executable comment) in `chars` at or after `start`, or
// undefined when there is none.
function lineOfMarker(
    chars: string[], start: number, inExecutable = false): number|undefined {
  for (let i = start; i < chars.length; i++) {
    const two = chars[i] + chars[i + 1];
    if (chars[i] === '#' || two === '--' || two === '/*' ||
        (inExecutable && two === '*/')) {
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
// comment is written as `/ *`. With `unwrapExecutable`, `/*!` (with optional
// 5- or 6-digit version) and its matching closing `*/` are replaced by spaces.
// The gaps between the tokens hold the engine's comments.
function mysqlMisreadComment(
    chars: string[], tokens: SqlToken[], start: number,
    read: number, unwrapExecutable = false, inExecutable = false):
    {at: number; parts: string[]; restart: number; openExec?: true; closeExec?: true}|'open'|undefined {
  const quoted = (type: string) =>
      type.endsWith('STRING') || type === 'QUOTED_IDENTIFIER' || type === 'HINT';
  // Whether `chars[i]` is whitespace or past the end, as MySQL needs after
  // the dashes of a -- comment.
  const spaced = (i: number) => (chars[i] ?? '').trim() === '';
  for (let ti = 0; ti <= tokens.length; ti++) {
    const t = tokens[ti];
    const end = t?.span.start ?? read;
    for (let i = start; i < end; i++) {
      const two = chars[i] + (chars[i + 1] ?? '');
      if (two === '/*') {
        if (unwrapExecutable && chars[i + 2] === '!') {
          const tail = chars.slice(i + 3, i + 10).join('');
          const digits = /^\d{6}[ \t\r\n\f\v]/.test(tail) ? 6 : /^\d{5}/.test(tail) ? 5 : 0;
          return {at: i, parts: Array(3 + digits).fill(' '), restart: start, openExec: true};
        }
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
    if (inExecutable && !quoted(t.token_type) &&
        chars[t.span.end - 1] === '*' && chars[t.span.end] === '/') {
      return {at: t.span.end - 1, parts: [' ', ' '], restart: t.span.start, closeExec: true};
    }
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
    dialect: string, niladicSeen?: Set<string>): void {
  const bigQuery = dialect === 'bigquery';
  if (Array.isArray(node)) {
    for (const item of node) {
      collectColumns(item, out, bound, dialect, niladicSeen);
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
    // A struct path reads as its first two parts, with `path` carrying the full
    // dot-separated path when there are 3 or more parts. The engine reads
    // `Time.hour` as a field of a column named `Time`, because `Time` is also a
    // type name, so the first part is still the qualifier.
    const tail: ReferencePart[] = [];
    let allNamed = true;
    let inner = obj.dot;
    while (inner?.this && Object.keys(inner.this).length === 1 &&
           inner.this.dot) {
      if (typeof inner.field?.name === 'string') tail.push(inner.field);
      else allNamed = false;
      inner = inner.this.dot;
    }
    if (typeof inner?.field?.name === 'string') tail.push(inner.field);
    else allNamed = false;
    tail.reverse();
    const column = inner?.this?.column;
    if (typeof column?.name?.name === 'string') {
      const qualifier = column.table?.name;
      if (typeof qualifier === 'string') {
        if (!bound.has(boundKey(column.table, dialect, true))) {
          const col = columnOf(column.table, column.name);
          if (allNamed && tail.length) {
            col.path = [qualifier, column.name.name, ...tail.map(p => p.name)]
                           .join('.');
          }
          out.push(col);
        }
      } else if (typeof inner?.field?.name === 'string') {
        if (!bound.has(boundKey(column.name, dialect, true))) {
          const col = columnOf(column.name, tail[0]);
          if (allNamed && tail.length > 1) {
            col.path = [column.name.name, ...tail.map(p => p.name)].join('.');
          }
          out.push(col);
        }
      }
      return;
    }
    collectColumns(obj.dot?.this, out, bound, dialect, niladicSeen);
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
      collectColumns(receiver, out, bound, dialect, niladicSeen);
    }
    collectColumns(obj.method_call?.args, out, bound, dialect, niladicSeen);
    return;
  }
  if (keys.length === 1 && keys[0] === 'function') {
    const rawName = String(obj.function?.name ?? '');
    const fnName = rawName.toUpperCase();
    const args: unknown[] =
        Array.isArray(obj.function?.args) ? obj.function.args : [];
    if (niladicSeen && obj.function?.no_parens === true && args.length === 0) {
      niladicSeen.add(fnName);
      if (!NILADIC_DATETIME.has(fnName) &&
          !bound.has(boundKey({name: rawName, quoted: false}, dialect))) {
        out.push(columnOf(undefined, {name: rawName}));
      }
      return;
    }
    const hasLeadingUnit = LEADING_DATE_PART_FUNCTIONS.has(fnName) &&
        !(bigQuery && BIGQUERY_TRAILING_UNIT_FUNCTIONS.has(fnName));
    const col0 = (args[0] as any)?.column;
    if (hasLeadingUnit && args.length >= 3 && col0 &&
        col0.table == null && col0.name?.quoted === false &&
        typeof col0.name?.name === 'string' &&
        DATE_PART_KEYWORDS.has(col0.name.name.toUpperCase())) {
      for (const arg of args.slice(1)) {
        collectColumns(arg, out, bound, dialect, niladicSeen);
      }
      return;
    }
    const part = bigQuery && fnName.startsWith('SAFE.') ?
        BIGQUERY_DATE_PART_ARGUMENTS.get(fnName.slice('SAFE.'.length)) :
        undefined;
    if (part !== undefined && isDatePart(args[part])) {
      collectColumns(
          args.filter((_, i) => i !== part), out, bound, dialect, niladicSeen);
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
    collectColumns(obj.lambda?.body, out, next, dialect, niladicSeen);
    return;
  }
  if (keys.length === 1 && keys[0] === 'select') {
    const select = obj.select;
    const next = new Set(bound);
    for (const cte of select?.with?.ctes ?? []) {
      if (typeof cte?.alias?.name === 'string') next.add(boundKey(cte.alias, dialect, true));
      collectColumns(cte?.this, out, next, dialect, niladicSeen);
    }
    for (const expr of select?.from?.expressions ?? []) {
      collectColumns(expr, out, next, dialect, niladicSeen);
      addSourceAliases(expr, next, dialect);
    }
    // Inside a subquery with its own `FROM` clause, a bare identifier in the
    // remaining clauses may come from that `FROM` source (e.g. a derived
    // table's column or an unaliased `UNNEST` field), so only qualified
    // references outside `next` are kept.
    const target: SqlColumn[] = select?.from ? [] : out;
    for (const join of select?.joins ?? []) {
      addSourceAliases(join?.this, next, dialect);
      collectColumns(join, target, next, dialect, niladicSeen);
    }
    for (const item of select?.expressions ?? []) {
      if (typeof item?.alias?.alias?.name === 'string') {
        next.add(boundKey(item.alias.alias, dialect));
      }
    }
    for (const [k, v] of Object.entries(select ?? {})) {
      if (k !== 'with' && k !== 'from' && k !== 'joins') {
        collectColumns(v, target, next, dialect, niladicSeen);
      }
    }
    if (select?.from) {
      out.push(...target.filter(c => c.qualifier !== undefined));
    }
    return;
  }
  for (const value of Object.values(obj)) {
    collectColumns(value, out, bound, dialect, niladicSeen);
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
// tokenize it. A MySQL text is read with its comments and executable comments
// as MySQL reads them, and each span still counts from the start of
// `expression`. Throws when the engine is not loaded, except for an
// OSSIE_SQL_2026 text, which the Ossie parser reads.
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
  const at = mysqlForEngineAt(expression, true);
  if (at.unclosedExecutable) return undefined;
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
// With `tight`, they also become nothing after `(` and before `)` or `,`,
// so `DECIMAL(5 -- c` and a line break before `, 10)` read `DECIMAL(5, 10)`.
// With `singleLine`, line breaks between tokens also collapse as comments do
// while literal and quoted tokens stay intact.
// Comments before the first token or after the last are dropped. The rest of
// the text stays as written. Returns `expression` itself when it has no
// comment, holds nothing but comments, or the engine cannot read it. Throws
// when the engine is not loaded, except for an OSSIE_SQL_2026 text, which the
// Ossie parser reads.
export function withoutComments(
    expression: string, dialect: string, tight = false,
    singleLine = false): string {
  const tokens = sqlTokens(expression, dialect);
  if (!tokens?.length ||
      (!tokens.some(t => t.comments.length || t.trailing_comments.length) &&
       !(singleLine && /[\r\n]/.test(expression)))) {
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
      const joined = previous === '.' || text === '.' ||
          tight && (previous === '(' || text === ')' || text === ',');
      if (between.trim() === '' && !(singleLine && /[\r\n]/.test(between))) {
        out += between;
      } else if (!joined) {
        out += ' ';
      }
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
// syntax its table writes. DATE_PART is listed only in a code block. EXISTS_IN
// appears only in "Not Supported in Expressions" with no signature, so
// vocabularyProblem refuses it. AGG's forms are checked with entity-scoped metrics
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
], new Map([['LAG', 1], ['LEAD', 1]]));

// The aggregates that take DISTINCT: the SQL:2003 (10.9) general set functions
// the spec lists that allow a set quantifier. The spec also writes
// "SUM / COUNT aggregation functions support `DISTINCT`".
const DISTINCT_AGGREGATES: ReadonlySet<string> = new Set([
  'SUM', 'COUNT', 'AVG', 'MIN', 'MAX',
]);

// The SQL:2003 general set functions (10.9 Format) that forbid DISTINCT and
// ALL (10.9 SR 2), plus STDDEV and VARIANCE, the spec's names for STDDEV_SAMP
// and VAR_SAMP (expression_language.md:191-198).
const STAT_AGGREGATES: ReadonlySet<string> = new Set([
  'STDDEV', 'STDDEV_POP', 'STDDEV_SAMP', 'VARIANCE', 'VAR_POP', 'VAR_SAMP',
]);

// The aggregates the spec writes only with WITHIN GROUP and one sort key.
const WITHIN_GROUP_AGGREGATES: ReadonlySet<string> =
    new Set(['PERCENTILE_CONT', 'PERCENTILE_DISC']);

// kcmd's recorded design for the three aggregates the spec lists that SQL:2003
// omits, rather than a literal SQL:2011 requirement. Each maps to the SQL:2003
// aggregate matching the spec's definitions (expression_language.md:204,
// 216-223). MEDIAN is "Median value (50th percentile)" and APPROX_PERCENTILE
// is "Approximate percentile" with an "Approximate median" example, so both
// map to PERCENTILE_CONT. APPROX_COUNT_DISTINCT is "Approximate distinct count"
// ("much faster than COUNT(DISTINCT)"), so it maps to COUNT(DISTINCT). Window
// and aggregate nesting checks treat each one like its target aggregate.
const READ_AS: ReadonlyMap<string, 'PERCENTILE_CONT'|'COUNT(DISTINCT)'> =
    new Map([
      ['MEDIAN', 'PERCENTILE_CONT'], ['APPROX_PERCENTILE', 'PERCENTILE_CONT'],
      ['APPROX_COUNT_DISTINCT', 'COUNT(DISTINCT)'],
    ]);

// What the window of a window function must have: ORDER BY (`ordered`),
// and whether it may have a frame (`framed`).
interface WindowRule {
  readonly ordered: boolean;
  readonly framed: boolean;
}

// The rule of each window function the spec lists. The spec says window
// functions "should act consistently with window functions in ANSI SQL".
// SQL:2011 (6.10 SR 7 a) needs ORDER BY for RANK, DENSE_RANK, NTILE, LAG and
// LEAD only, and (SR 7 b) gives them, PERCENT_RANK, CUME_DIST and ROW_NUMBER
// no frame. So PERCENT_RANK and CUME_DIST take a window with no ORDER BY,
// where every row is a peer of every other. SR 8 lets FIRST_VALUE,
// LAST_VALUE and NTH_VALUE have a frame and no ORDER BY. Every window
// function has a row, so none gets a rule by default (a test checks this).
// An aggregate takes any window, apart from what unorderedOnly says of
// DISTINCT, WITHIN GROUP and the aggregates READ_AS reads.
const WINDOW_RULES: ReadonlyMap<string, WindowRule> = new Map([
  ['RANK', {ordered: true, framed: false}],
  ['DENSE_RANK', {ordered: true, framed: false}],
  ['NTILE', {ordered: true, framed: false}],
  ['LAG', {ordered: true, framed: false}],
  ['LEAD', {ordered: true, framed: false}],
  ['ROW_NUMBER', {ordered: false, framed: false}],
  ['PERCENT_RANK', {ordered: false, framed: false}],
  ['CUME_DIST', {ordered: false, framed: false}],
  ['FIRST_VALUE', {ordered: false, framed: true}],
  ['LAST_VALUE', {ordered: false, framed: true}],
  ['NTH_VALUE', {ordered: false, framed: true}],
]);

// The window functions the spec lists that have no row in WINDOW_RULES, and
// the aggregates it lists that are not SQL:2003's and that READ_AS does not
// read as one. SQL:2003's are the five general set functions in
// DISTINCT_AGGREGATES, the statistical general set functions in
// STAT_AGGREGATES (which forbid DISTINCT under ISO/IEC 9075-2:2011 10.9 SR 2,
// plus STDDEV and VARIANCE, the spec's names for STDDEV_SAMP and VAR_SAMP),
// and PERCENTILE_CONT and PERCENTILE_DISC. A test checks there are none, so
// each takes a window by a rule of SQL:2011 rather than by none.
export function windowFunctionsWithoutRule(): string[] {
  return [...OSSIE_FUNCTIONS]
      .filter(
          ([name, fn]) => fn.kind === 'window' ?
              !WINDOW_RULES.has(name) :
              fn.kind === 'aggregate' && !DISTINCT_AGGREGATES.has(name) &&
                  !STAT_AGGREGATES.has(name) &&
                  !WITHIN_GROUP_AGGREGATES.has(name) && !READ_AS.has(name))
      .map(([name]) => name);
}

// The argument of each window function that SQL:2011 (6.10) gives as a
// literal of scale 0: where the spec writes `n` and `offset`, as in
// `NTILE(n)`, `NTH_VALUE(expr, n)` and `LAG(expr, offset, default)`,
// SQL:2011 takes a literal. Each has where it stands, what a message calls
// it, the least value it takes, and whether it may have a sign.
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
// precision of TIME and TIMESTAMP may be 0. `core` lists the only values
// SQL:2003 Core takes, where it takes only some: 0 for TIME, and 0 or 6 for
// TIMESTAMP (6.1 CR 3, 4). Any other needs optional feature F555, and the
// spec's base is SQL:2003 Core.
interface CastParameter {
  readonly name: 'length'|'precision'|'scale';
  readonly least: 0|1;
  readonly core?: readonly bigint[];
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
const TIME_PARAMETERS: readonly CastParameter[] =
    [{name: 'precision', least: 0, core: [0n]}];
const TIMESTAMP_PARAMETERS: readonly CastParameter[] =
    [{name: 'precision', least: 0, core: [0n, 6n]}];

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
  ['TIMESTAMP', {parameters: TIMESTAMP_PARAMETERS, example: 'TIMESTAMP(6)'}],
  ['TIMESTAMP_NTZ', {parameters: []}],
  ['TIME', {parameters: TIME_PARAMETERS, example: 'TIME(0)'}],
]);

// The date parts the spec lists for each form that takes one, in upper case:
// one list for EXTRACT and DATE_PART, and DATE_TRUNC's list for DATE_TRUNC,
// DATEDIFF and DATEADD (expression_language.md:364, 377-378, 409-411).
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
  ['DATEADD', TRUNCATION_PARTS],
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
// The end of the problem of an empty quoted name, `""`: SQL:2003 (5.2
// Format) writes a delimited identifier with at least one character between
// its quotes.
const EMPTY_NAME_ADVICE = `, which SQL:2003 does not take; write at least ` +
    `one character between the quotes`;
// The end of the problem of an unquoted regular identifier whose Unicode
// case-normal form is an Ossie reserved word (SQL:2003 5.2 SR 26).
const RESERVED_FOLD_ADVICE = ` is a reserved word; quote it as `;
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
const CAST_SCALE_ADVICE =
    `; write a precision at least as large as the scale`;
// The end of the problem of a CAST length or precision of 0, with its
// advice (see castParameterProblem).
function castZeroAdvice(name: string): string {
  return ` is 0; write a ${name} of at least 1`;
}
// The advice prefix for a typed literal whose value fails format or range
// checks (see typedLiteralProblem), kept per type for holdsOssieSqlError.
type OssieTypedLiteral = Extract<OssieNode, {kind: 'typedLiteral'}>;
function typedLiteralAdvice(type: OssieTypedLiteral['type']): string {
  return `; write a valid ${type} literal`;
}
// The advice for a window function's argument SQL:2011 does not take (see
// formProblem), and the ends of its problem with that advice, which only it
// has, for holdsOssieSqlError.
const ARGUMENT_ADVICE = `; write one, such as `;
const ARGUMENT_ENDS =
    [` of scale 0${ARGUMENT_ADVICE}`, ` and at least 1${ARGUMENT_ADVICE}`];
// The fraction argument index of each percentile function and its refusal tail.
const PERCENTILE_FRACTION_ARG: ReadonlyMap<string, number> = new Map([
  ['PERCENTILE_CONT', 0], ['PERCENTILE_DISC', 0], ['APPROX_PERCENTILE', 1],
]);
const PERCENTILE_FRACTION_ADVICE =
    `, which is outside 0 to 1; write a fraction between 0 and 1, inclusive`;
// The advice for a window its function does not take (see formProblem).
const FRAME_ADVICE = `; write it without the frame, as `;
const SORT_KEY_ADVICE = `; write one sort key, such as `;
// The advice that adds ORDER BY, which says in words what to sort by (see
// sortByAdvice).
const SORT_BY_ADVICE = `; write one that sorts by `;
// The advice for DISTINCT or WITHIN GROUP on an aggregate, or an aggregate
// READ_AS reads, whose window has ORDER BY or a frame (see formProblem).
const UNORDERED_WINDOW_ADVICE =
    `; write its window without ORDER BY or a frame, as `;
// The advice for a window function inside a window (see heldProblem).
const WINDOW_IN_WINDOW_ADVICE =
    `; write the window function outside the window`;
// The end of the problem of a frame offset SQL:2003 does not take, with its
// advice (see frameProblem).
const ROWS_OFFSET_ADVICE =
    `an unsigned integer literal of scale 0; write a whole number of rows`;
const RANGE_OFFSET_ADVICE =
    `an unsigned number literal; write an unsigned number literal`;
// The advice for a window frame SQL:2003 does not take (see frameProblem).
const BOUND_ORDER_ADVICE = `; write the earlier bound first`;
const FRAME_START_ADVICE = `; a frame cannot start there, so start it earlier`;
const FRAME_END_ADVICE = `; a frame cannot end there, so end it later`;
// The end of the problem of an aggregate that holds another aggregate, with
// its advice, and the advice for one that holds a window function (see
// heldProblem).
const AGGREGATE_ONCE_ADVICE = ` cannot hold another aggregate; aggregate once`;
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

// The date part `node` gives a form that takes one: the form, a lazy reader
// for the part text without comments (called only for a refusal), where it
// starts, how it is written (a string, a name of one part without quotes, a
// quoted name, or any other expression), and the name or string it spells in
// ASCII upper case. It is EXTRACT's part, whose slot the grammar reads as a
// name, or the first argument of a call of DATE_PART, DATE_TRUNC, DATEDIFF or
// DATEADD. Undefined for any other node.
function datePartOf(node: OssieNode, text: string): {
  form: string; written: () => string; at: number;
  shape: 'string'|'name'|'quoted'|'other'; part?: string;
}|undefined {
  if (node.kind === 'extract') {
    return {
      form: 'EXTRACT', written: () => node.field.written, at: node.field.start,
      shape: node.field.quoted ? 'quoted' : 'name',
      part: upperAscii(node.field.name),
    };
  }
  if (node.kind !== 'functionCall') return undefined;
  const form = upperAscii(node.name.name);
  const [first] = node.args;
  if (!PART_FORMS.has(form) || !first) return undefined;
  const at = {
    form, written: () => adviceText(text.slice(first.start, first.end)),
    at: first.start,
  };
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
  const taken = part !== undefined && OSSIE_DATE_PARTS.get(form)!.has(part);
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
// that takes them as `cast` says, written as `written()` gives, are not
// values SQL:2003 (6.1) takes, in the order written: a parameter that is not
// an unsigned integer, a length or a precision of a number that is 0, a
// precision of TIME or TIMESTAMP that SQL:2003 Core does not take, or a
// scale larger than the precision. The advice shows `cast`'s example, or, for
// a scale larger than the precision, the precision raised to the scale,
// which keeps the scale and so the digits after the point the author wrote.
// A precision Core does not take gets the advice to write engine-specific
// SQL, since OSSIE_SQL_2026 cannot say it. Undefined when SQL:2003 takes them
// all; `written` is called only for a refusal.
function castParameterProblem(
    type: string, cast: CastType, written: () => string,
    params: readonly string[], opts: OssieSqlOptions): string|undefined {
  // The advised type, where it loads in a cast (see loading).
  const such = (shown: string) =>
      suchAs(loading(shown, `CAST(NULL AS ${shown})`, opts));
  const example = cast.example ?? type;
  for (const [i, value] of params.entries()) {
    const {name, least, core} = cast.parameters[i];
    if (!/^[0-9]+$/.test(value)) {
      return `'sql' casts to ${written()}, whose ${name} ${value} is not an ` +
          `unsigned integer${CAST_INTEGER_ADVICE}${such(example)}`;
    }
    const parsed = BigInt(value);
    if (least === 1 && parsed === 0n) {
      return `'sql' casts to ${written()}, whose ${name}${
          castZeroAdvice(name)}${such(example)}`;
    }
    if (core && !core.includes(parsed)) {
      return notInOssieSql(
          `casts to ${written()}, whose ${name} ${parsed} is not ${
              core.join(' or ')}, which SQL:2003 Core takes for ${type}`);
    }
  }
  if (params.length < 2) return undefined;
  const [precision, scale] = params.map(p => BigInt(p));
  return scale > precision ?
      `'sql' casts to ${written()}, whose scale ${scale} is larger than its ` +
          `precision ${precision}${CAST_SCALE_ADVICE}${
              such(`${type}(${scale}, ${scale})`)}` :
      undefined;
}

const TYPED_LITERAL_INFO: Readonly<
    Record<OssieTypedLiteral['type'], {format: string; example: string}>> = {
  DATE: {format: 'YYYY-MM-DD', example: "DATE '2024-01-15'"},
  TIME: {format: 'HH:MM:SS', example: "TIME '10:30:00'"},
  TIMESTAMP: {
    format: 'YYYY-MM-DD HH:MM:SS',
    example: "TIMESTAMP '2024-01-15 10:30:00'",
  },
  TIMESTAMP_NTZ: {
    format: 'YYYY-MM-DD HH:MM:SS',
    example: "TIMESTAMP_NTZ '2024-01-15 10:30:00'",
  },
};

const DATE_LITERAL_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;
const TIME_LITERAL_RE =
    /^([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]*))?(?:([+-])([0-9]{2}):([0-9]{2}))?$/;
const TIMESTAMP_LITERAL_RE =
    /^([0-9]{4})-([0-9]{2})-([0-9]{2}) ([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]*))?(?:([+-])([0-9]{2}):([0-9]{2}))?$/;

// Why a matched 4-2-2 Gregorian date is outside SQL:2003 Core (ISO/IEC
// 9075-2:2011 6.1 Table 9 and 5.3 SR 32), or undefined when valid.
function dateRangeProblem(
    yStr: string, mStr: string, dStr: string): string|undefined {
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  if (year < 1) return `whose year ${yStr} is outside 0001 to 9999`;
  if (month < 1 || month > 12) return `whose month ${mStr} is outside 01 to 12`;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay =
      [0, 31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month];
  if (day < 1 || day > maxDay) {
    return `whose day ${dStr} is outside 01 to ${maxDay} for ${yStr}-${mStr}`;
  }
  return undefined;
}

// Why a matched 2:2:2 time is outside ISO/IEC 9075-2:2011 6.1 Table 9 and
// 5.3 SR 32, or undefined when valid.
function timeRangeProblem(
    hStr: string, mStr: string, sStr: string): string|undefined {
  if (Number(hStr) > 23) return `whose hour ${hStr} is outside 00 to 23`;
  if (Number(mStr) > 59) return `whose minute ${mStr} is outside 00 to 59`;
  if (Number(sStr) > 61) return `whose second ${sStr} is outside 00 to 61`;
  return undefined;
}

// Why a matched 2:2 time zone interval is outside ISO/IEC 9075-2:2011 5.3
// SR 35 and 6.1 Table 9, or undefined when valid.
function timeZoneRangeProblem(
    sign: string, hStr: string, mStr: string): string|undefined {
  const hour = Number(hStr);
  const minute = Number(mStr);
  if (minute > 59) {
    return `whose time zone offset ${sign}${hStr}:${mStr} has minute ${
        mStr} outside 00 to 59`;
  }
  if (hour > 14 || (hour === 14 && minute > 0)) {
    return `whose time zone offset ${sign}${hStr}:${
        mStr} is outside -14:00 to +14:00`;
  }
  return undefined;
}

// Why `node`, a DATE, TIME, TIMESTAMP or TIMESTAMP_NTZ typed literal read from
// `text`, is refused under SQL:2003 Core (ISO/IEC 9075-2:2011 5.3 Format,
// SR 26, 27, 31, 32, 35, CR 2, 3, 7; 6.1 Table 9) and Ossie's
// expression_language.md, or undefined when valid. Range checks run before
// fraction and time zone refusals so out-of-range values are not advised into
// nonportable_dialects. The literal slice, comment stripping and example load
// check run only on refusal.
function typedLiteralProblem(
    node: OssieTypedLiteral, text: string,
    opts: OssieSqlOptions): string|undefined {
  const {type, value} = node;
  const {format, example} = TYPED_LITERAL_INFO[type];
  const written = () => adviceText(text.slice(node.start, node.end));
  const invalid = (why: string, tail = '') =>
      `'sql' writes ${written()}, ${why}${typedLiteralAdvice(type)}${tail}${
          suchAs(loading(example, undefined, opts))}`;

  if (type === 'DATE') {
    const match = DATE_LITERAL_RE.exec(value);
    if (!match) {
      return invalid(`whose value does not match ${format}`, ` as ${format}`);
    }
    const dateErr = dateRangeProblem(match[1], match[2], match[3]);
    return dateErr && invalid(dateErr, ' in the Gregorian calendar');
  }

  const isTime = type === 'TIME';
  const match = (isTime ? TIME_LITERAL_RE : TIMESTAMP_LITERAL_RE).exec(value);
  if (!match) {
    return invalid(`whose value does not match ${format}`, ` as ${format}`);
  }
  if (!isTime) {
    const dateErr = dateRangeProblem(match[1], match[2], match[3]);
    if (dateErr) return invalid(dateErr, ' in the Gregorian calendar');
  }
  const off = isTime ? 1 : 4;
  const timeErr = timeRangeProblem(match[off], match[off + 1], match[off + 2]);
  if (timeErr) {
    return invalid(
        timeErr, ' with hour 00 to 23, minute 00 to 59, and second 00 to 61');
  }
  const frac = match[off + 3];
  const tzSign = match[off + 4];
  if (tzSign !== undefined) {
    const tzErr = timeZoneRangeProblem(tzSign, match[off + 5], match[off + 6]);
    if (tzErr) return invalid(tzErr);
  }
  if (isTime && frac !== undefined && frac.length > 0) {
    return notInOssieSql(
        `writes ${written()}, which has fractional seconds that SQL:2003 ` +
        `Core does not take for TIME`);
  }
  if (!isTime && frac !== undefined && frac.length > 6) {
    const takes = type === 'TIMESTAMP_NTZ' ?
        `${OSSIE_SQL} takes at most 6 for TIMESTAMP_NTZ` :
        'SQL:2003 Core takes at most 6 for TIMESTAMP';
    return notInOssieSql(
        `writes ${written()}, which has ${frac.length} fractional second ` +
        `digits, and ${takes}`);
  }
  if (tzSign !== undefined) {
    const owner = type === 'TIMESTAMP_NTZ' ? 'TIMESTAMP_NTZ' : 'SQL:2003 Core';
    return notInOssieSql(
        `writes ${written()}, which has a time zone offset that ${
            owner} does not take`);
  }
  return undefined;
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
// takes or with values SQL:2003 does not take (see castParameterProblem), a
// typed literal whose string fails SQL:2003 Core or spec rules (see
// typedLiteralProblem), or a date part that is quoted, not written as its form
// takes it, or not one the spec lists for its form. Names match the spec's
// lists in ASCII letter case only, as keywords do. `at` is where the name of
// the function or type, the typed literal, or the part starts. Undefined when
// it writes none of them.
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
            `'sql' calls the quoted name ${node.name.written}, which is not ` +
                `an ${OSSIE_SQL} function${QUOTED_CALL_ADVICE}` :
            notInOssieSql(
                `calls ${node.name.written}, which is not an ${OSSIE_SQL} ` +
                `function`),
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
    if (name === 'EXISTS_IN') {
      return {
        at: node.name.start,
        problem: notInOssieSql(
            `calls ${node.name.written}, which ${OSSIE_SQL} gives no ` +
            `signature yet`),
      };
    }
    const fn = OSSIE_FUNCTIONS.get(name);
    if (!fn) {
      return {
        at: node.name.start,
        problem: notInOssieSql(
            `calls ${node.name.written}, which is not an ${OSSIE_SQL} ` +
            `function`),
      };
    }
    const shaped = shapeProblem(node, name, fn);
    if (shaped) return {at: node.name.start, problem: shaped};
    const fraction = percentileFractionProblem(node, name, text);
    if (fraction) return fraction;
  }
  if (node.kind === 'cast') {
    const type = upperAscii(node.type.name.name);
    const cast = OSSIE_CAST_TYPES.get(type);
    // The type as a refusal quotes it, without comments, read only for one.
    const written = () =>
        adviceText(text.slice(node.type.start, node.type.end));
    // A quoted type is a delimited identifier, as a quoted function name is
    // (see above), so it names no type the spec lists. Dropping its quotes
    // is the advice only when that gives a listed type.
    if (node.type.name.quoted) {
      return {
        at: node.type.start,
        problem: cast === undefined ?
            notInOssieSql(
                `casts to ${node.type.name.written}, which is not an ` +
                `${OSSIE_SQL} type`) :
            `'sql' casts to the quoted name ${node.type.name.written}, ` +
                `which is not an ${OSSIE_SQL} type${QUOTED_TYPE_ADVICE}`,
      };
    }
    if (cast === undefined) {
      return {
        at: node.type.start,
        problem: notInOssieSql(
            `casts to ${node.type.name.written}, which is not an ` +
            `${OSSIE_SQL} type`),
      };
    }
    if (node.type.params.length > cast.parameters.length) {
      const takes =
          ['no parameters', 'at most one parameter', 'at most two parameters']
              [cast.parameters.length] ??
          `at most ${cast.parameters.length} parameters`;
      return {
        at: node.type.start,
        problem: notInOssieSql(
            `casts to ${written()}, which is not an ${OSSIE_SQL} type; ${
                type} takes ${takes}`),
      };
    }
    const valued =
        castParameterProblem(type, cast, written, node.type.params, opts);
    if (valued) return {at: node.type.start, problem: valued};
  }
  if (node.kind === 'typedLiteral') {
    const problem = typedLiteralProblem(node, text, opts);
    return problem ? {at: node.start, problem} : undefined;
  }
  const part = datePartOf(node, text);
  if (!part) return undefined;
  const wanted = PART_FORMS.get(part.form);
  // EXTRACT's part is a key word in SQL:2003, so a quoted one, a delimited
  // identifier, is none of them, as a quoted function name is no function.
  if (part.shape === 'quoted' && part.form === 'EXTRACT') {
    return {
      at: part.at,
      problem: `'sql' gives EXTRACT the quoted name ${part.written()} as ` +
          `its date part${QUOTED_EXTRACT_ADVICE}, such as ${
              EXTRACT_PARTS.has(part.part!) ? part.part : 'YEAR'}`,
    };
  }
  if (part.shape === 'quoted') {
    return {
      at: part.at,
      problem: `'sql' gives ${part.form} the quoted name ${part.written()} ` +
          `as its date part, which reads as a column${
              partAdvice(part.form, part.part)}`,
    };
  }
  if (part.shape !== 'other' && part.shape !== wanted) {
    return {
      at: part.at,
      problem: `'sql' gives ${part.form} the date part ${part.written()} ` +
          `as a ${part.shape}${partAdvice(part.form, part.part)}`,
    };
  }
  if (part.shape === 'other' ||
      !OSSIE_DATE_PARTS.get(part.form)!.has(part.part!)) {
    return {
      at: part.at,
      problem: notInOssieSql(
          `gives ${part.form} the date part ${part.written()}, which is not ` +
          `an ${OSSIE_SQL} date part for ${part.form}`),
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

// `part`, a part of a 0.3.0 `sql` that starts at a token, as advice and
// messages show it: without its comments and the spaces around it, so that a
// line comment in it cannot hide what the advice writes after it, and with
// no space where a comment stood after `(` or before `)` or `,`.
function adviceText(part: string): string {
  return withoutComments(part, OSSIE_SQL, true).trim();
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

// Whether `frame` is a RANGE frame with at least one offset bound.
function hasRangeOffset(frame: OssieFrame|undefined): frame is OssieFrame {
  return frame?.unit === 'RANGE' &&
      [frame.from, frame.to].some(b => b?.kind === 'offset');
}

// Compares `literal`, an unsigned numeric literal token from tokenizeOssie,
// against 1 using its significant digits and base-10 exponent. This avoids
// floating-point rounding and exponent expansion. Returns -1 when less than 1,
// 0 when equal to 1, and 1 when greater than 1.
export function compareUnsignedToOne(literal: string): -1|0|1 {
  const [mantissa, expPart] = literal.split(/[eE]/);
  const [whole, frac = ''] = mantissa.split('.');
  const digits = whole + frac;
  const first = digits.search(/[1-9]/);
  if (first === -1) return -1;
  const exp = expPart ? BigInt(expPart) : 0n;
  const scale = exp + BigInt(whole.length - 1 - first);
  if (scale !== 0n) return scale < 0n ? -1 : 1;
  if (digits[first] !== '1') return 1;
  return /[1-9]/.test(digits.slice(first + 1)) ? 1 : 0;
}

// Rejects a literal percentile fraction outside 0 to 1 inclusive using exact
// decimal comparison via `compareUnsignedToOne`.
function percentileFractionProblem(node: OssieCall, name: string, text: string) {
  const idx = PERCENTILE_FRACTION_ARG.get(name);
  const arg = idx !== undefined ? node.args[idx] : undefined;
  if (!arg) return undefined;
  let negative = false;
  let cur: OssieNode = arg;
  while (cur.kind === 'parenthesized' || cur.kind === 'unary') {
    if (cur.kind === 'unary' && cur.op === '-') negative = !negative;
    cur = cur.kind === 'parenthesized' ? cur.inner : cur.operand;
  }
  if (cur.kind !== 'literal' || cur.type !== 'number' ||
      !/[1-9]/.test(cur.text.split(/[eE]/)[0]) ||
      (!negative && compareUnsignedToOne(cur.text) <= 0)) {
    return undefined;
  }
  return {
    at: arg.start,
    problem: `'sql' calls ${node.name.written} with the fraction ${
        adviceText(text.slice(arg.start, arg.end))}${PERCENTILE_FRACTION_ADVICE}`,
  };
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

// Whether `frame` fails any frameProblem check, without formatting a message.
function hasFrameProblem(frame: OssieFrame): boolean {
  const {from, to, backward} = frameBounds(frame);
  return !offsetTaken(from, frame.unit) ||
      !!frame.to && !offsetTaken(frame.to, frame.unit) || backward ||
      boundPlace(from) === 4 || boundPlace(to) === 0;
}

// `frame`, read from `text`, as SQL:2003 (7.11) takes it: each offset it
// does not take written as 1, and its bounds in order. When an offset is
// written as 1 and the other bound is an offset of the same direction, the
// two are put so that the frame holds rows, as in ROWS BETWEEN 2 PRECEDING
// AND 1 PRECEDING. A frame of one bound that is FOLLOWING is written with
// BETWEEN, from the current row. A frame SQL:2003 takes is written as it
// is, apart from case and spaces.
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
  // At least one bound is replaced with 1 (order 0); compare the kept literal
  // directly against 1 so exact decimals near 1 never round to 1.
  const cmp = (b: Extract<OssieFrameBound, {kind: 'offset'}>): -1|0|1 =>
      offsetTaken(b, frame.unit) ?
      compareUnsignedToOne(text.slice(b.expr.start, b.expr.end)) :
      0;
  if (start.kind === 'offset' && end.kind === 'offset' &&
      start.direction === end.direction &&
      !(offsetTaken(start, frame.unit) && offsetTaken(end, frame.unit)) &&
      (start.direction === 'PRECEDING' ? cmp(start) < cmp(end) :
                                         cmp(start) > cmp(end))) {
    [start, end] = [end, start];
  }
  return frame.to || backward ?
      `${frame.unit} BETWEEN ${shown(start)} AND ${shown(end)}` :
      `${frame.unit} ${shown(from)}`;
}

// Why `frame`, read from `text`, is not a window frame SQL:2003 (7.11)
// takes: an offset that is not an unsigned number written as a literal, or,
// for ROWS, not one of scale 0; or bounds in an order SR 8 does not take,
// by their kind, as in CURRENT ROW AND 0 PRECEDING, or a frame that starts
// at UNBOUNDED FOLLOWING or ends at UNBOUNDED PRECEDING. A frame of one
// bound ends at the current row, so its bound is never FOLLOWING. SR 8
// orders bounds by kind only, so two offsets of one direction may come in
// either order. In the reversed order, as in ROWS BETWEEN 1 PRECEDING AND 2
// PRECEDING, the frame is empty, and SQL:2003 takes it. The spec's four
// frames are examples, so every other frame is taken. The advice shows the
// frame as frameTaken writes it. Undefined for a frame SQL:2003 takes.
function frameProblem(
    frame: OssieFrame, text: string,
    formOf: (frame: string) => string | undefined): string|undefined {
  const rows = frame.unit === 'ROWS';
  const {from, to, backward} = frameBounds(frame);
  // Built only for a refusal, so a frame with no problem pays nothing.
  const example = () => suchAs(formOf(frameTaken(frame, text)));
  const written = () => `'sql' writes the window frame ${
      adviceText(text.slice(frame.start, frame.end))}`;
  const offset =
      [frame.from, frame.to].find(b => b && !offsetTaken(b, frame.unit));
  if (offset?.kind === 'offset') {
    const value = adviceText(text.slice(offset.expr.start, offset.expr.end));
    return `${written()}, whose offset ${value} is not ${
        rows ? ROWS_OFFSET_ADVICE : RANGE_OFFSET_ADVICE}${example()}`;
  }
  if (backward) {
    const alone =
        frame.to ? '' : ', since a frame of one bound ends at the current row';
    return `${written()}, whose bounds are in an order SQL:2003 does not ` +
        `take${alone}${BOUND_ORDER_ADVICE}${example()}`;
  }
  if (boundPlace(from) === 4) {
    return `${written()}, which starts at UNBOUNDED FOLLOWING${
        FRAME_START_ADVICE}${example()}`;
  }
  if (boundPlace(to) === 0) {
    return `${written()}, which ends at UNBOUNDED PRECEDING${
        FRAME_END_ADVICE}${example()}`;
  }
  return undefined;
}

// The advice that adds ORDER BY to a window. It says in words what to sort
// by, and names no entity, field or column the author did not write: a name
// the text reads would load there, but it may be a partition key, by which
// every row of a partition is a peer, a name the text aggregates, by which an
// engine that groups the rows cannot sort, or a name that has nothing to do
// with the order the author means. So it says a column of its table in a
// field's `sql` (`isField`), and a field in a metric's, which reads fields as
// `entity.field`. `fixes` are the other changes the call needs (see
// fixesInWords), so the form the words describe loads.
function sortByAdvice(
    opts: OssieSqlOptions, fixes: readonly string[] = []): string {
  return `${SORT_BY_ADVICE}${sortTarget(opts)}${
      fixes.length ? `, with ${andList(fixes)}` : ''}`;
}

// What advice in words says to sort by (see sortByAdvice).
function sortTarget(opts: OssieSqlOptions): string {
  return opts.isField ? 'a column of its table' : 'a field';
}

// `items` as advice in words lists them: "A", "A and B", or "A, B and C".
function andList(items: readonly string[]): string {
  return items.length < 2 ?
      items.join('') :
      `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

// `form`, a form advice would show, when validateOssieSql takes `standing`
// with `opts`: the text the form makes in its call, as a frame does, or in a
// cast, as a type does, and the form itself when it is a whole call
// (undefined `standing`), which is checked as a call on its own. So every
// form advice shows loads by construction; for one that would not, the
// advice says what to change in words. The ordering of checks already gives
// advice whose form loads, so this is the guarantee on top. A check of an
// advised text does not check its own advice again, so this runs at most
// one level deep, and only for a refusal: every caller builds its advice
// inside a refusal branch. This guarantee covers validateOssieSql loadability
// and the syntactic AGG shape every 0.3.0 metric requires (single two-part
// reference, no modifiers, `*`, or `DISTINCT`): a whole-call rewrite that
// drops an unanchored metric's only entity reference still loads and will ask
// for an entity anchor at push. Undefined when the form does not load or
// contains an invalid AGG call.
function loading(
    form: string, standing: string|undefined,
    opts: OssieSqlOptions): string|undefined {
  if (opts.checkingAdvice) return form;
  const checked =
      validateOssieSql(standing ?? form, {...opts, checkingAdvice: true});
  if (!('ok' in checked)) return undefined;
  if (ossieNodes(checked.tree).some(
          n => isOssieAggCall(n) &&
              (ossieAggModifier(n) !== undefined ||
               (opts.entityMetric ?
                    !isOssieAggSourceRef(n) :
                    n.star || n.distinct || n.args.length !== 1 ||
                        n.args[0].kind !== 'reference' ||
                        n.args[0].parts.length !== 2)))) {
    return undefined;
  }
  return form;
}

// The end of advice that shows `form`, or nothing when there is none.
function suchAs(form: string|undefined): string {
  return form === undefined ? '' : `, such as ${form}`;
}

// The changes fixedCall makes to `node`, a call of `name` read from `text`,
// apart from its sort key, in words, for advice that cannot show the call:
// its literal argument written as 1, its frame left out, or its frame
// written as frameTaken writes it once loading verifies it (falling back to
// `a valid frame` if loading returns undefined).
function fixesInWords(
    node: OssieCall, name: string, text: string, opts: OssieSqlOptions,
    rule = WINDOW_RULES.get(name),
    unordered = unorderedOnly(node, name)): string[] {
  const {frame} = node.over!;
  const bad = badArgument(node, name);
  const fixes = bad ? [`the ${bad.role} written as 1`] : [];
  if (frame && (unordered || (rule && !rule.framed))) {
    fixes.push('no frame');
  } else if (frame && hasFrameProblem(frame)) {
    const fixed = frameTaken(frame, text);
    const checked = loading(fixed, `SUM(1) OVER (ORDER BY 1 ${fixed})`, opts);
    fixes.push(checked ? `the frame written as ${checked}` : 'a valid frame');
  }
  return fixes;
}

// Every change fixedCall makes to `node`, a call of `name` read from `text`,
// in words, for advice whose fixed call would not load (see formProblem):
// its ORDER BY dropped or cut to its first key, and the changes fixesInWords
// names. fixedCall adds no ORDER BY (a call that needs one gets sortByAdvice
// instead), and drops a frame the call takes none of, so its offset asks for
// no sort key. kcmd checks every advised form before it shows it (see
// loading), and these words are what the advice says when that check fails.
// The order of checks gives a fixed call that loads for every text known, so
// no known text reaches them, and the function is exported for a test.
export function changesInWords(
    node: OssieCall, name: string, text: string,
    opts: OssieSqlOptions = {}): string[] {
  const over = node.over!;
  const rule = WINDOW_RULES.get(name);
  const unordered = unorderedOnly(node, name);
  const frame = unordered || (rule && !rule.framed) ? undefined : over.frame;
  const offset = hasRangeOffset(frame);
  const order = unordered ?
      (over.orderBy.length ? ['no ORDER BY'] : []) :
      offset && over.orderBy.length > 1 ? ['only its first ORDER BY key'] :
                                          [];
  return [...order, ...fixesInWords(node, name, text, opts, rule, unordered)];
}

// Whether `node`, a call of `name`, the function the spec lists in upper
// case, may take neither ORDER BY nor a frame in its window: an aggregate
// with DISTINCT or WITHIN GROUP (SQL:2011 6.10 SR 13), or one READ_AS reads
// as PERCENTILE_CONT or COUNT(DISTINCT), which takes a window as that
// aggregate does.
function unorderedOnly(node: OssieCall, name: string): boolean {
  return !!node.distinct || !!node.withinGroup || READ_AS.has(name);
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
// from `text`, as advice writes it once every problem of its own form is
// fixed (see formProblem): a literal argument SQL:2011 does not take written
// as 1; its window with PARTITION BY as written, ORDER BY cut to its first
// key where a RANGE frame with an offset needs one key, or dropped where the
// call takes none; and its frame dropped where the call takes none, or else
// as frameTaken writes it. Parts are written without comments. Undefined when
// the window needs a sort key it does not have, which advice says in words
// (see sortByAdvice).
function fixedCall(
    node: OssieCall, name: string, text: string): string|undefined {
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
  const rule = WINDOW_RULES.get(name);
  const unordered = unorderedOnly(node, name);
  const frame = unordered || (rule && !rule.framed) ? undefined : over.frame;
  const offset = hasRangeOffset(frame);
  let key: string;
  if (unordered) {
    key = '';
  } else if (over.orderBy.length && !(offset && over.orderBy.length > 1)) {
    key = span(over.orderBy);
  } else if (over.orderBy.length) {
    key = span(over.orderBy.slice(0, 1));
  } else if (rule?.ordered || offset) {
    return undefined;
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

// Why `node`, a call of `name` read from `text`, holds a call where SQL:2011
// takes none, in text order:
// - a window function in its arguments, WITHIN GROUP or FILTER, when it is an
//   aggregate (10.9 SR 5 a, 6, 9 b);
// - another aggregate there, when it is an aggregate without OVER (6.9 SR 1,
//   5);
// - another aggregate in the arguments or WITHIN GROUP of PERCENTILE_CONT,
//   PERCENTILE_DISC, or an aggregate READ_AS reads as PERCENTILE_CONT
//   (MEDIAN and APPROX_PERCENTILE), with OVER too (10.9 SR 9 b). Their
//   FILTER is outside the inverse distribution function (10.9 Format), so it
//   is not counted;
// - a window function anywhere in its window's PARTITION BY, ORDER BY or
//   frame: "A <window clause> shall not contain a <window function>
//   without an intervening <query expression>" (7.11 SR 7), and an in-line
//   window is part of the window clause (6.10 SR 11 f). An aggregate there
//   is taken (6.9 SR 7).
// 6.9's rules bind only an aggregate without OVER, and an aggregate with
// OVER is a window function over the rows the aggregates inside it give, so
// SUM(SUM(x)) OVER () and SUM(x) FILTER (WHERE SUM(y) > 0) OVER () are
// taken. AGG is an aggregate function everywhere (Ossie relational_semantics
// section 6), so bare AGG is refused wherever a standard aggregate is, while
// non-windowed aggregates inside AGG stay with AGG's own rules
// (expression_checks). AGG with OVER and window functions inside AGG are
// refused inside another call's window (7.11 SR 7) and inside an aggregate's
// arguments, WITHIN GROUP, or FILTER (10.9 SR 5 a, 6, 9 b).
// The advice shows the call held, which has no problem of its own, since
// validateOssieSql checks a call after the calls inside it. Undefined when
// it holds none.
function heldProblem(
    node: OssieCall, name: string, text: string,
    opts: OssieSqlOptions): string|undefined {
  const aggregate = OSSIE_FUNCTIONS.get(name)?.kind === 'aggregate';
  const percentile = READ_AS.get(name) === 'PERCENTILE_CONT';
  const inverse = new Set(
      node.withinGroup || percentile ?
          [...node.args, ...(node.withinGroup ?? []).map(s => s.expr)]
              .flatMap(n => ossieNodes(n)) :
          []);
  // Only an aggregate's arguments are checked. A window function in a value
  // argument of LAG, LEAD, FIRST_VALUE, LAST_VALUE or NTH_VALUE loads.
  // SQL:2011 6.10 SR 4 asks only that a window function be contained in a
  // select list or an order by clause, and SR 5 refuses only an outer
  // reference or a query expression in it. No rule in 6.10, 7.11 or 10.9
  // refuses a window function in these arguments; 10.9's rules bind
  // aggregates. Feature T619, "Nested window functions", covers 6.11's
  // <nested window function>, the forms ROW_NUMBER(<row marker>) and
  // VALUE_OF(... AT ...), which is another construct.
  const held = !aggregate ? [] : [
    ...node.args, ...(node.withinGroup ?? []).map(s => s.expr),
    ...node.filter ? [node.filter] : [],
  ];
  const inWindow = ossieWindowValues(node.over);
  const windowed = new Set(inWindow.flatMap(n => ossieNodes(n)));
  // Marks strict descendants of AGG in `held` so non-windowed aggregates
  // inside AGG stay with AGG's own argument rules while bare AGG itself is
  // treated as a nested aggregate and window functions inside AGG stay
  // refused.
  const inAgg = new Set<OssieNode>();
  for (const inner of [...held, ...inWindow].flatMap(n => ossieNodes(n))) {
    if (inner.kind !== 'functionCall') continue;
    const kind = OSSIE_FUNCTIONS.get(upperAscii(inner.name.name))?.kind;
    if (kind === 'agg' && !windowed.has(inner)) {
      for (const n of ossieNodes(inner)) {
        if (n !== inner) inAgg.add(n);
      }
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
    if ((kind === 'aggregate' || kind === 'agg') && !inAgg.has(inner) &&
        (!node.over || inverse.has(inner)) &&
        !(kind === 'agg' &&
          ossieNodes(inner).some(n => n.kind === 'functionCall' && n.over))) {
      return `'sql' calls ${inner.name.written} inside ${node.name.written}, ` +
          `and ${
                 !node.over ? 'an aggregate without OVER' :
                 percentile ? node.name.written :
                              'an aggregate with WITHIN GROUP'}${
                 AGGREGATE_ONCE_ADVICE}${call()}`;
    }
  }
  return undefined;
}

// Why the form of `node`, a call of `name`, the function the spec lists in
// upper case, read from `text`, is not one SQL:2003 or SQL:2011 takes, in
// this order:
// - no ORDER BY where its window rule asks for one, or a frame where the
//   rule takes none (SQL:2011 6.10 SR 7, 8);
// - ORDER BY or a frame where unorderedOnly says it takes neither (6.10
//   SR 13);
// - a RANGE frame with an offset and other than one sort key (SQL:2003 7.11
//   SR 11 a);
// - a literal argument SQL:2011 does not take (see badArgument);
// - a frame SQL:2003 does not take (see frameProblem).
// The message names the first, and the advice shows the call with every one
// of them fixed (see fixedCall), so it loads. Where ORDER BY is missing, the
// advice says in words what to sort by and what else to change (see
// sortByAdvice). A frame problem, whose advice shows the frame alone, comes
// last, so it is the call's only problem when it is given. Undefined for a
// call it takes.
function formProblem(
    node: OssieCall, name: string, text: string,
    opts: OssieSqlOptions): string|undefined {
  const {over} = node;
  if (!over) return undefined;
  const rule = WINDOW_RULES.get(name);
  const written = node.name.written;
  const {frame} = over;
  const ordered = over.orderBy.length > 0;
  // The fixed call is built only for a call with a problem. Where a sort key
  // is missing, the advice says what to sort by in words; a fixed call that
  // would not load gives the changes in words.
  const advice = (lead: string) => {
    const fixed = fixedCall(node, name, text);
    if (!fixed) return sortByAdvice(opts, fixesInWords(node, name, text, opts));
    return loading(fixed, undefined, opts) ?
        `${lead}${fixed}` :
        `${WORDS_ADVICE}${andList(changesInWords(node, name, text, opts))}`;
  };
  if (rule?.ordered && !ordered) {
    return `'sql' calls ${written} over a window with no ORDER BY, which ${
        written} needs${
        sortByAdvice(opts, fixesInWords(node, name, text, opts))}`;
  }
  if (rule && !rule.framed && frame) {
    return `'sql' calls ${written} with the window frame ${
        adviceText(text.slice(frame.start, frame.end))}, which ${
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
  if (hasRangeOffset(frame) && over.orderBy.length !== 1) {
    const keys = ordered ?
        `${over.orderBy.length} ORDER BY keys, where a RANGE frame with an ` +
            `offset takes one` :
        `no ORDER BY, which a RANGE frame with an offset needs`;
    return `'sql' calls ${written} with the window frame ${
        adviceText(text.slice(frame.start, frame.end))} and ${keys}${
        advice(SORT_KEY_ADVICE)}`;
  }
  const bad = badArgument(node, name);
  if (bad) {
    return `'sql' calls ${written} with the ${bad.role} ${
        adviceText(text.slice(bad.arg.start, bad.arg.end))}, ` +
        `which is not an ${bad.signed ? '' : 'unsigned '}integer literal ` +
        `of scale 0${bad.least ? ' and at least 1' : ''}${
               advice(ARGUMENT_ADVICE)}`;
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
// field's (`isField`), and whether it belongs to an entity-scoped metric
// (`entityMetric`, where AGG takes only `source.<measure>`).
export interface OssieSqlOptions {
  readonly isField?: boolean;
  readonly entityMetric?: boolean;
  // Set by validateOssieSql itself when it checks an advised form (see
  // loading), so that check builds no checked advice of its own. A test sets
  // it to see the advice the order of checks gives without that check.
  // Other callers leave it unset.
  readonly checkingAdvice?: boolean;
}

/**
 * Validates `text`, a non-blank 0.3.0 `sql`, as OSSIE_SQL_2026, in this order:
 * - kcmd's Ossie parser decides the syntax, reading what Ossie's grammar
 *   reads. A text it cannot read is refused with where the reading stops and
 *   what the grammar expects there.
 * - A name, quoted or not, may spell at most 128 characters.
 * - In text order, a call may not have a quoted name. Under SQL:2003 a
 *   quoted name is a delimited identifier, never a built-in function, and
 *   the spec calls comparing quoted and unquoted names DB specific, so no
 *   quoted spelling is portable. Nor may a call name METRIC, POSITION,
 *   which the spec writes only with IN, EXISTS_IN, which has no signature yet,
 *   or a function the spec does not
 *   list, nor call a listed one other than as the spec writes it: with the
 *   arguments its forms take, `*` only in COUNT(*), DISTINCT only on the
 *   aggregates that take it, WITHIN GROUP on PERCENTILE_CONT and
 *   PERCENTILE_DISC only and always, FILTER only on an aggregate, and OVER
 *   only on an aggregate or a window function. CAST and TRY_CAST cast only
 *   to a type the spec lists, written without quotes, with no more
 *   parameters than it takes, each a value SQL:2003 takes. DATE, TIME,
 *   TIMESTAMP and TIMESTAMP_NTZ typed literals follow SQL:2003 Core format,
 *   Gregorian and time ranges, fractional second limits and the absence of
 *   time zone offsets. EXTRACT,
 *   DATE_PART, DATE_TRUNC, DATEDIFF and DATEADD take their part as the spec
 *   writes it: a string for DATE_TRUNC and DATE_PART, a name without quotes
 *   for the others, and one the spec lists for it. Percentile calls with a
 *   literal fraction outside 0 to 1 inclusive are refused.
 *   These names match the spec's lists in ASCII letter case only.
 * - In text order, a quoted name holds at least one character (SQL:2003 5.2
 *   Format), and an unquoted regular identifier's Unicode case-normal form may
 *   not be an Ossie reserved word (SQL:2003 5.2 SR 26).
 * - In text order, a window function needs OVER, and a field's `sql`
 *   (`isField`) calls neither AGG nor an aggregate without OVER.
 * - Then each call but AGG (whose own forms are checked in expression_checks),
 *   after the calls inside it and in text order beside others (the order calls
 *   end in), is checked:
 *   - first for a call it holds where SQL:2011 takes none (see heldProblem):
 *     an aggregate holds no window function in its arguments, WITHIN GROUP or
 *     FILTER, one without OVER holds no other aggregate, PERCENTILE_CONT,
 *     PERCENTILE_DISC, MEDIAN and APPROX_PERCENTILE hold none in their
 *     arguments or WITHIN GROUP (6.9, 10.9), and a window's PARTITION BY,
 *     ORDER BY and frame offsets hold no window function (7.11). Bare AGG
 *     counts as an aggregate here, AGG with OVER and window functions inside
 *     AGG are refused in both places, and non-windowed aggregates inside AGG
 *     keep AGG's own rules;
 *   - then for its form (see formProblem): RANK, DENSE_RANK, NTILE, LAG and
 *     LEAD need ORDER BY, and they, PERCENT_RANK, CUME_DIST and ROW_NUMBER
 *     take no frame (SQL:2011 6.10); an aggregate with DISTINCT or WITHIN
 *     GROUP, MEDIAN, APPROX_PERCENTILE and APPROX_COUNT_DISTINCT take
 *     neither ORDER BY nor a frame (6.10); NTILE's number of tiles,
 *     NTH_VALUE's row number and LAG and LEAD's offset are literals of
 *     scale 0, at least 1 for NTILE and NTH_VALUE, and unsigned for LAG and
 *     LEAD (6.10); and a frame is one SQL:2003 (7.11) takes: its
 *     offsets are unsigned numbers, of scale 0 for ROWS, its bounds are in
 *     order, and a RANGE frame with an offset has one sort key.
 * So a text gets one problem, the first of these it has. Advice that shows a
 * call shows one whose inner calls have no problem, with every problem of
 * its own form fixed, so every advised form loads. Advice that adds a sort
 * key says in words what to sort by. Each problem names the
 * `sql`, and one that OSSIE_SQL_2026 cannot say ends with the advice to
 * write engine-specific SQL in a `nonportable_dialects` entry, as the spec
 * says (see holdsOssieSqlError).
 */
export function validateOssieSql(
    text: string, opts: OssieSqlOptions = {}): OssieSqlCheck {
  const parsed = parseOssie(text);
  if ('error' in parsed) {
    // A text nested deeper than the parser reads is refused with the
    // parser's message alone.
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
      error: `${LONG_NAME}${long.slice(0, 20).join('')}...', which is ` +
          `longer than ${MAX_OSSIE_NAME} characters; ${OSSIE_SQL} names ` +
          `take at most ${MAX_OSSIE_NAME}`,
    };
  }
  const nodes = ossieNodes(parsed.tree);
  const [first] =
      nodes.flatMap(node => vocabularyProblem(node, text, opts) ?? [])
          .sort((a, b) => a.at - b.at);
  if (first) return {error: first.problem};
  // Empty quoted names (SQL:2003 5.2 Format) and unquoted regular identifiers
  // whose Unicode case-normal form is an Ossie reserved word (SQL:2003 5.2 SR
  // 26) are checked in text order after vocabularyProblem, which already
  // refuses invalid call names, CAST types, and date parts.
  const sourceColumns = opts.entityMetric ?
      new Set(nodes.flatMap(
          node => node.kind === 'reference' && node.parts.length === 2 &&
                  ossieSourceQualifierMatches(node.parts[0]) ?
              [node.parts[1]] :
              [])) :
      undefined;
  for (const n of ossieNames(parsed.tree)) {
    if (n.quoted && n.name === '') {
      return {error: `'sql' writes the empty quoted name ""${EMPTY_NAME_ADVICE}`};
    }
    if (!n.quoted) {
      const folded = upperOssie(n.name);
      if (OSSIE_RESERVED.has(folded)) {
        // Declared model names in kcmd are ASCII and match quoted OSSIE_SQL_2026
        // identifiers only in exact upper case (`"CASE"`). Physical source
        // columns (in field `sql` or entity-metric `source.<col>`) keep their
        // written spelling when quoted (`"caſe"`).
        const quoted = opts.isField === true || sourceColumns?.has(n) ?
            n.name :
            folded;
        return {
          error: `'sql' writes unquoted name '${n.written}', whose ` +
              `upper-case form '${folded}'${RESERVED_FOLD_ADVICE}"${quoted}"`,
        };
      }
    }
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
    // AGG's own forms, OVER included, are checked in expression_checks, so no
    // window rule applies here.
    if (OSSIE_FUNCTIONS.get(name)?.kind === 'agg') continue;
    const problem = heldProblem(node, name, text, opts) ??
        formProblem(node, name, text, opts);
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
    RESERVED_FOLD_ADVICE, SQL_PROBLEM,
    CAST_INTEGER_ADVICE, castZeroAdvice('length'), castZeroAdvice('precision'),
    CAST_SCALE_ADVICE,
    typedLiteralAdvice('DATE'), typedLiteralAdvice('TIME'),
    typedLiteralAdvice('TIMESTAMP'), typedLiteralAdvice('TIMESTAMP_NTZ'),
    ...ARGUMENT_ENDS, PERCENTILE_FRACTION_ADVICE,
    FRAME_ADVICE, SORT_KEY_ADVICE, ROWS_OFFSET_ADVICE, RANGE_OFFSET_ADVICE,
    BOUND_ORDER_ADVICE,
    FRAME_START_ADVICE, FRAME_END_ADVICE, AGGREGATE_ONCE_ADVICE,
    WINDOW_OUTSIDE_ADVICE, SORT_BY_ADVICE, UNORDERED_WINDOW_ADVICE,
    WINDOW_IN_WINDOW_ADVICE,
    // WORDS_ADVICE stays as it is: no other kcmd message holds `; write the
    // call with `, and the text before it varies.
    WORDS_ADVICE,
  ].some(part => problem.includes(part));
}
