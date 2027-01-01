// Helpers for reading and rewriting entity-qualified SQL expressions across the
// semantic-model layer.
//
// An expression names a field of its entity as `<Entity>.<field>`, and a
// column of its table without a qualifier. The SQL parser
// (`columnReferences`, `entitiesReached`, `fieldsReadOn`) reads column and
// entity references across dialects for the loader, validator, profile checks,
// pull reader, and transpiler. The graph generators read them with the parser
// too: `measureEntities` places a measure, `measureAggregates` finds its
// aggregates, `withoutQualifier` makes an expression table-local,
// `fieldsNamed` finds the fields a metric names and `withSiblingsSpliced`
// puts their SQL in their place, and `requalified` renames a qualifier in an
// expression. Each matches an entity or field name as declaredName does.
//

import {Field, fieldBinding, isOssie03Version, OSSIE_SQL} from './ir';
import {DeclaredNames, declaredName, QuotedMatch, upperAscii} from './names';
import {sqlCode} from './sql_identifiers';
import {mysqlForEngine, SqlColumn, sqlColumns, SqlColumnsOptions, sqlExpressionTree, SqlToken, sqlTokens, withoutComments} from './sql_parser';

/**
 * How a quoted identifier matches a declared name in an expression entry of
 * `dialect` inside a model of `version`. Returns `'exact'` outside 0.3.0. In
 * 0.3.0, `OSSIE_SQL_2026` returns `'upper'` (Ossie expression_language.md),
 * `BIGQUERY` and `SPANNER` return `'anyCase'` (GoogleSQL identifiers compare
 * case-insensitively even when backtick-quoted), and `ANSI_SQL` and all other
 * dialects use `'exact'` matching: `ANSI_SQL` entries are engine-independent
 * and engines disagree on quoted case, so kcmd does not vary `ANSI_SQL`
 * matching by `impliedDialect`.
 */
export function entryQuotedMatch(
    version: string|undefined, dialect: string): QuotedMatch {
  if (!isOssie03Version(version)) return 'exact';
  const upper = dialect.toUpperCase();
  if (upper === OSSIE_SQL) return 'upper';
  return upper === 'BIGQUERY' || upper === 'SPANNER' ? 'anyCase' : 'exact';
}

// The dialect a graph generator reads `dialect` in: an ANSI_SQL text, or a
// text with no dialect, is read as BigQuery.
function graphReading(dialect?: string): string {
  return !dialect || dialect === 'ANSI_SQL' ? 'BIGQUERY' : dialect;
}

// Each `<name>.` qualifier that `expression`, read in `dialect`, writes before
// a column, for a name in `names`, as the index of its token in the text's
// tokens and the name of `names` it names, in the order written. A qualifier
// names a name as declaredName matches it under `quotedMatch`: bare in any
// letter case, and quoted in the name's own case ('exact'), in upper case
// ('upper') or in any case ('anyCase'). One after a dot is not a qualifier, so
// the second `orders` in the struct path `orders.orders.id` is not one. The
// SQL parser decides which candidates are qualifiers, so a string literal, a
// comment or a function namespace such as `NET.` in `NET.HOST(orders.url)`
// holds none. The parser reads each candidate as a placeholder name, so one it
// reserves as a keyword, such as `Date` in `Date.days`, still reads as a
// qualifier. When the parser cannot read the text even so, the candidates are
// taken as qualifiers: under 'exact', each written exactly as its name, and
// under 'upper' or 'anyCase', each in any letter case. Undefined when the
// engine cannot tokenize the text.
function qualifiersIn(
    expression: string, names: DeclaredNames, dialect: string,
    quotedMatch: QuotedMatch = 'exact', strictUnparsedExact = true):
    {tokens: SqlToken[]; at: Array<{i: number; name: string}>}|undefined {
  const tokens = sqlTokens(expression, dialect);
  if (!tokens) return undefined;
  const chars = Array.from(expression);
  const asWritten = (t: SqlToken) =>
      chars.slice(t.span.start, t.span.end).join('');
  const candidates: Array<{i: number; name: string}> = [];
  tokens.forEach((t, i) => {
    if (tokens[i + 1]?.token_type !== 'DOT' ||
        tokens[i - 1]?.token_type === 'DOT') {
      return;
    }
    const quoted = t.token_type === 'QUOTED_IDENTIFIER';
    const name = (quoted || asWritten(t) === t.text) ?
        declaredName(t.text, quoted, names, quotedMatch) :
        undefined;
    if (name !== undefined) candidates.push({i, name});
  });
  if (!candidates.length) return {tokens, at: []};
  // A placeholder stem the text does not hold.
  const stem = unusedName(expression, 'kcmd_qualifier_');
  let text = '';
  let end = 0;
  candidates.forEach(({i}, k) => {
    text += chars.slice(end, tokens[i].span.start).join('') + stem + k;
    end = tokens[i].span.end;
  });
  text += chars.slice(end).join('');
  const columns = columnReferences(text, dialect);
  const at = columns ?
      candidates.filter(
          (_, k) => columns.some(c => c.qualifier?.toLowerCase() === stem + k)) :
      candidates.filter(
          ({i, name}) => strictUnparsedExact && quotedMatch === 'exact' ?
              tokens[i].text === name :
              true);
  return {tokens, at};
}

// `base`, a lowercase name, with underscores added until `text` does not hold
// it in any case.
export function unusedName(text: string, base: string): string {
  let name = base;
  while (text.toLowerCase().includes(name)) name += '_';
  return name;
}

// `expression` without each `<qualifier>.` it writes before a column (see
// qualifiersIn), so it reads the columns of the qualifier's own table. The
// rest of the text stays as written. The text is read in `dialect`; an
// ANSI_SQL text, or one with no dialect, is read as BigQuery, as the graph
// generators read it. Returns `expression` itself when it writes no such
// qualifier or the engine cannot tokenize it.
export function withoutQualifier(
    expression: string, qualifier: string, dialect?: string,
    quotedMatch: QuotedMatch = 'exact'): string {
  return spliced(expression, qualifier, graphReading(dialect), new Map(), quotedMatch);
}

// `expression`, BigQuery SQL on `qualifier`'s table, as withoutQualifier gives
// it, except that each `<qualifier>.<field>` whose field `siblings` holds is
// replaced, whole, by the SQL it maps to, as given. Metric lowering replaces
// each referenced field with its SQL this way.
export function withSiblingsSpliced(
    expression: string, qualifier: string,
    siblings: ReadonlyMap<string, string>,
    quotedMatch: QuotedMatch = 'exact'): string {
  return spliced(expression, qualifier, 'BIGQUERY', siblings, quotedMatch);
}

// `expression`, read in `dialect`, without each `<qualifier>.` it writes
// before a column (see qualifiersIn), and with each `<qualifier>.<column>`
// whose column names a key of `replacements` replaced, whole, by the SQL that
// key maps to. A column names a key as `declaredName` matches it under
// `quotedMatch`.
function spliced(
    expression: string, qualifier: string, dialect: string,
    replacements: ReadonlyMap<string, string>,
    quotedMatch: QuotedMatch = 'exact'): string {
  const read = qualifiersIn(expression, [qualifier], dialect, quotedMatch);
  if (!read?.at.length) return expression;
  const {tokens, at} = read;
  const chars = Array.from(expression);
  const keys = [...replacements.keys()];
  let out = '';
  let end = 0;
  for (const {i} of at) {
    out += chars.slice(end, tokens[i].span.start).join('');
    const column = tokens[i + 2];
    const field = column && declaredName(
        nameOf(column, chars), column.token_type === 'QUOTED_IDENTIFIER',
        keys, quotedMatch);
    const replacement =
        field === undefined ? undefined : replacements.get(field);
    if (replacement !== undefined) {
      out += replacement;
      end = column.span.end;
    } else {
      // The qualifier, its dot, and what lies between the dot and the column.
      end = column?.span.start ?? tokens[i + 1].span.end;
    }
  }
  return out + chars.slice(end).join('');
}

// The fields of `fields` that `expression` names after each `<owner>.` it
// writes before a column (see qualifiersIn), as declared, in the order
// written. A column names a field bare in any letter case, or quoted in the
// field's own case (see declaredName), so with fields `a` and `b`,
// ``orders.A + `orders`.`b`.c + orders.d`` gives `a` and `b`. The text is
// read in `dialect`, as withoutQualifier reads it, so a qualifier the parser
// reserves, such as `Date` in `Date.days`, gives its field too. Undefined
// when the engine cannot tokenize the text.
export function fieldsNamed(
    expression: string, owner: string, fields: DeclaredNames,
    dialect?: string, quotedMatch: QuotedMatch = 'exact'): string[]|undefined {
  const read = qualifiersIn(expression, [owner], graphReading(dialect), quotedMatch);
  if (!read) return undefined;
  const chars = Array.from(expression);
  return read.at.flatMap(({i}) => {
    const column = read.tokens[i + 2];
    const field = column && declaredName(
        nameOf(column, chars), column.token_type === 'QUOTED_IDENTIFIER',
        fields, quotedMatch);
    return field === undefined ? [] : [field];
  });
}

// The name token `t` of the text whose characters are `chars` gives, as
// written, without its quotes.
function nameOf(t: SqlToken, chars: string[]): string {
  return t.token_type === 'QUOTED_IDENTIFIER' ?
      t.text :
      chars.slice(t.span.start, t.span.end).join('');
}

// Each unqualified column reference in `expression`, read in `dialect`, that
// names a field of `fields` under `quotedMatch`, as its token index and
// declared field name in source order. Qualified names, function calls, string
// literals, comments, keywords, type names, date parts, aliases, and niladic
// functions are excluded by checking each candidate with a placeholder in the
// SQL parser. Returns undefined when the parser cannot read or tokenize the
// text.
function bareFieldsIn(
    expression: string, fields: DeclaredNames, dialect: string,
    quotedMatch: QuotedMatch = 'exact'):
    {tokens: SqlToken[]; at: Array<{i: number; name: string}>}|undefined {
  const colOpts: SqlColumnsOptions = {bareGoogleSql: true};
  const origCols = columnReferences(expression, dialect, colOpts);
  if (!origCols) return undefined;
  const referenced = new Set<string>();
  for (const c of origCols) {
    if (c.qualifier !== undefined) continue;
    const name = declaredName(c.name, c.quotedName, fields, quotedMatch);
    if (name !== undefined) referenced.add(name);
  }
  const tokens = sqlTokens(expression, dialect);
  if (!tokens) return undefined;
  if (!referenced.size) return {tokens, at: []};
  const chars = Array.from(expression);
  const asWritten = (t: SqlToken) =>
      chars.slice(t.span.start, t.span.end).join('');
  const candidates: Array<{i: number; name: string}> = [];
  tokens.forEach((t, i) => {
    if (tokens[i - 1]?.token_type === 'DOT' ||
        tokens[i - 1]?.token_type === 'D_AT' ||
        tokens[i + 1]?.token_type === 'DOT' ||
        tokens[i + 1]?.token_type === 'L_PAREN') {
      return;
    }
    const quoted = t.token_type === 'QUOTED_IDENTIFIER';
    if (!quoted &&
        (t.token_type === 'STRING' ||
         asWritten(t).toLowerCase() !== t.text.toLowerCase())) {
      return;
    }
    const name =
        declaredName(nameOf(t, chars), quoted, fields, quotedMatch);
    if (name !== undefined && referenced.has(name)) {
      candidates.push({i, name});
    }
  });
  if (!candidates.length) return {tokens, at: []};
  const stem = unusedName(expression, 'kcmd_bare_');
  const identChar = /[A-Za-z0-9_]/;
  const at = candidates.filter(({i}) => {
    const {start, end} = tokens[i].span;
    const padLeft = start > 0 && identChar.test(chars[start - 1]) ? ' ' : '';
    const padRight =
        end < chars.length && identChar.test(chars[end]) ? ' ' : '';
    const sub = chars.slice(0, start).join('') + padLeft + stem + padRight +
        chars.slice(end).join('');
    const cols = columnReferences(sub, dialect, colOpts);
    return cols !== undefined && cols.length === origCols.length &&
        cols.some(
            c => c.qualifier === undefined && c.name.toLowerCase() === stem);
  });
  return {tokens, at};
}

// Replaces each unqualified column reference in `expression` that names a
// field in `fields` under `quotedMatch` with the SQL returned by `resolve`.
// Stops and returns `{abort}` when `resolve` aborts for any referenced field.
// Qualified paths, non-field columns, function calls, literals, types, date
// parts, and aliases stay untouched.
export function bareFieldsSpliced<T>(
    expression: string, fields: DeclaredNames,
    resolve: (field: string) => {sql: string}|{abort: T},
    quotedMatch: QuotedMatch = 'exact',
    dialect = 'BIGQUERY'): {sql: string}|{abort: T} {
  const read = bareFieldsIn(expression, fields, dialect, quotedMatch);
  if (!read?.at.length) return {sql: expression};
  const replacements = new Map<string, string>();
  for (const {name} of read.at) {
    if (replacements.has(name)) continue;
    const res = resolve(name);
    if ('abort' in res) return res;
    replacements.set(name, res.sql);
  }
  const chars = Array.from(expression);
  const identChar = /[A-Za-z0-9_]/;
  let out = '';
  let end = 0;
  for (const {i, name} of read.at) {
    const {start, end: after} = read.tokens[i].span;
    const sql = replacements.get(name)!;
    const prefix = chars.slice(end, start).join('');
    const padLeft = start > 0 && identChar.test(chars[start - 1]) &&
            identChar.test(sql[0] ?? '') ?
        ' ' :
        '';
    const padRight = after < chars.length && identChar.test(chars[after]) &&
            identChar.test(sql[sql.length - 1] ?? '') ?
        ' ' :
        '';
    out += prefix + padLeft + sql + padRight;
    end = after;
  }
  return {sql: out + chars.slice(end).join('')};
}

// `expression` with each `<from>.` qualifier it writes before a column (see
// qualifiersIn) renamed `<to>.`, quoted as it was written. The rest of the
// text stays as written. The text is read in `dialect`, as withoutQualifier
// reads it. Returns `expression` itself when it writes no such qualifier or
// the engine cannot tokenize it.
export function requalified(
    expression: string, from: string, to: string, dialect?: string,
    quotedMatch: QuotedMatch = 'exact'): string {
  const read = qualifiersIn(expression, [from], graphReading(dialect), quotedMatch);
  if (!read?.at.length) return expression;
  const {tokens, at} = read;
  const chars = Array.from(expression);
  let out = '';
  let end = 0;
  for (const {i} of at) {
    const {start, end: after} = tokens[i].span;
    // A quoted qualifier keeps its quotes; `tokens[i].text` holds its unquoted
    // spelling (which may differ in case under 'anyCase'/'upper').
    const replacement = quotedMatch === 'upper' ? upperAscii(to) : to;
    out += chars.slice(end, start).join('') +
        (tokens[i].token_type === 'QUOTED_IDENTIFIER' ?
             chars.slice(start, after).join('').replace(
                 tokens[i].text, () => replacement) :
             to);
    end = after;
  }
  return out + chars.slice(end).join('');
}

// `expression` with each `<entity>.` qualifier it writes before a column
// renamed to `stand`, a name the text does not hold and the SQL parser does not
// reserve, so that the parser can read an entity whose name it reserves, as in
// `SUM(Date.days)`. The BigQuery generator reads a metric and its operands so
// (see bigquery.ts placeMetric), and push's checks read them as it does.
export function standInQualified(
    expression: string, entity: string,
    quotedMatch: QuotedMatch = 'exact'): {text: string; stand: string} {
  const stand = unusedName(expression, 'kcmd_entity');
  return {
    text: requalified(expression, entity, stand, undefined, quotedMatch),
    stand,
  };
}

// The entities from `entityNames` whose qualifier a metric's BigQuery SQL
// `expression` writes before a column (see qualifiersIn), as declared,
// deduplicated in the order written, or else `entity`, the metric's anchor,
// when given. The BigQuery generator places the metric's measure on the entity
// this gives when it gives one, and a BigQuery push rejects a metric it gives
// several or none for (see validate.ts).
export function measureEntities(
    expression: string, entityNames: DeclaredNames,
    entity?: string, quotedMatch: QuotedMatch = 'exact'): string[] {
  const read = qualifiersIn(expression, entityNames, 'BIGQUERY', quotedMatch);
  const reached = [...new Set(read?.at.map(a => a.name) ?? [])];
  return reached.length || !entity ? reached : [entity];
}

// Entities from `entityNames` qualified before a column in `expression` under
// `dialect` (reserved-keyword-safe via placeholder substitution and token
// fallback; see qualifiersIn).
export function qualifiedEntitiesIn(
    expression: string, entityNames: DeclaredNames, dialect: string,
    quotedMatch: QuotedMatch = 'exact'): string[] {
  const read = qualifiersIn(
      expression, entityNames, dialect, quotedMatch,
      /* strictUnparsedExact= */ false);
  return [...new Set(read?.at.map(a => a.name) ?? [])];
}

// `text`, written in `dialect`, with its comments removed. An ANSI_SQL text, or
// a text with no dialect, is read as BigQuery, as the loader and the graph
// generators read it.
export function sqlWithoutComments(text: string, dialect?: string): string {
  return withoutComments(text, graphReading(dialect));
}

// `field`'s binding, as fieldBinding gives it, with its comments removed.
// Undefined when the field is unbound. The target text is read in
// `targetDialect`, BigQuery unless given. The parser reads Spanner SQL as
// BigQuery. Imported vendor SQL, the binding only when there is no target
// text, is read in its imported dialect, so it keeps what that dialect does
// not read as a comment.
export function fieldBindingWithoutComments(
    field: Pick<Field, 'expression'|'importedExpression'|'importedDialect'>,
    targetDialect?: string): string|undefined {
  const text = fieldBinding(field);
  if (text === undefined) return undefined;
  return sqlWithoutComments(
      text,
      field.expression === undefined ? field.importedDialect : targetDialect);
}

// Results of columnReferences by dialect and text, so the checks one push
// runs read each text once. When full, the oldest entry goes.
const MAX_COLUMN_CACHE_SIZE = 65536;
const COLUMN_CACHE = new Map<string, ReadonlyArray<SqlColumn>|undefined>();

// Every column an expression reads, with the qualifier written before it, in
// the order written, or undefined when the SQL parser cannot read the
// expression in `dialect`, one of the dialect names a dialect list uses. The
// parser handles string literals, comments and each dialect's quoting, so
// `"orders"."amount"` in a PostgreSQL text reads the column `amount` of
// `orders`, while in BigQuery the same text is not SQL and gives undefined. A struct path reads
// as its first two parts: `orders.shipping_address.city` reads
// `shipping_address` of `orders`.
export function columnReferences(
    expression: string, dialect: string,
    opts?: SqlColumnsOptions): ReadonlyArray<SqlColumn>|undefined {
  const upperDialect = dialect.toUpperCase();
  const key = `${opts?.includePath ? 'p\0' : ''}${upperDialect}\0${
      opts?.bareGoogleSql ? '1' : '0'}\0${expression}`;
  if (COLUMN_CACHE.has(key)) return COLUMN_CACHE.get(key);
  const cols = sqlColumns(expression, dialect, opts);
  if (COLUMN_CACHE.size >= MAX_COLUMN_CACHE_SIZE) {
    COLUMN_CACHE.delete(COLUMN_CACHE.keys().next().value!);
  }
  COLUMN_CACHE.set(key, cols);
  return cols;
}

// Reads the columns of `text` in `dialect`. An `ANSI_SQL` text is read in the
// dialect the model's sources imply (`impliedDialect`), since the database runs
// an `ANSI_SQL` entry as its own SQL. When the sources do not imply a single
// dialect, the generic parser reads the text, and any bare identifier that
// BigQuery's parser does not also read as a bare column (such as a `MONTH`
// date part or a double-quoted string literal) is filtered out. When their
// dialect is null, which no lookup read, an `ANSI_SQL` text is not read.
export function columnsForSource(
    text: string, dialect: string,
    impliedDialect?: string|null,
    includePath = false): ReadonlyArray<SqlColumn>|undefined {
  const colOpts = includePath ? {includePath: true} : undefined;
  if (dialect === 'ANSI_SQL' && impliedDialect === null) return undefined;
  if (dialect === 'ANSI_SQL' && impliedDialect) {
    return columnReferences(text, impliedDialect, colOpts);
  }
  const cols = columnReferences(text, dialect, colOpts);
  if (!cols || dialect !== 'ANSI_SQL') return cols;
  const bqCols = columnReferences(text, 'BIGQUERY');
  if (!bqCols) return cols;
  const bqBare =
      new Set(bqCols.filter(c => c.qualifier === undefined).map(c => c.name));
  return cols.filter(c => c.qualifier !== undefined || bqBare.has(c.name));
}

// The columns an ANSI_SQL text reads when no lookup read its tables' dialect,
// read as generic SQL. `dialects` are the dialects those tables may have.
// Each name whose reading depends on the dialect is left out: an unqualified
// name, which may be a keyword there, such as `month` in
// `DATE_TRUNC(month, ts)`, and a name in double quotes, which some databases
// read as a string. `skipped` is set when a name is left out. Undefined when
// the parser cannot read the text in one of `dialects` or as generic SQL.
export function columnsWithoutDialect(
    text: string, dialects: readonly string[], includePath = false):
    {columns: SqlColumn[]; skipped: boolean}|undefined {
  if (dialects.some(d => !columnReferences(text, d))) return undefined;
  const tokens = sqlTokens(text, 'ANSI_SQL');
  if (!tokens) return undefined;
  // Each name in double quotes is read as a placeholder name, so the columns
  // it gives can be told apart.
  const chars = Array.from(text);
  const stem = unusedName(text, 'kcmd_quoted_');
  const replaced: string[] = [];
  let read = '';
  let end = 0;
  tokens.filter(t => t.token_type === 'QUOTED_IDENTIFIER' &&
                    chars[t.span.start] === '"')
      .forEach((t, k) => {
        replaced.push(chars.slice(t.span.start, t.span.end).join(''));
        read += chars.slice(end, t.span.start).join('') + stem + k;
        end = t.span.end;
      });
  read += chars.slice(end).join('');
  const all = columnReferences(
      read, 'ANSI_SQL', includePath ? {includePath: true} : undefined);
  if (!all) return undefined;
  const restorePath = (p: string) => p.split('.').map(seg => {
    if (!seg.startsWith(stem)) return seg;
    return replaced[Number(seg.slice(stem.length))] ?? seg;
  }).join('.');
  const columns = all
      .filter(
          c => c.qualifier !== undefined && !c.qualifier.startsWith(stem) &&
              !c.name.startsWith(stem))
      .map(c => c.path?.includes(stem) ? {...c, path: restorePath(c.path)} : c);
  return {columns, skipped: columns.length < all.length};
}

// The entities from `entityNames` whose names `columns` write as a
// qualifier, as declared, deduplicated in first-seen order. A qualifier names
// an entity as declaredName matches it under `quotedMatch`: bare in any letter
// case, and quoted in the entity's own case, in upper case or in any case.
export function entitiesReached(
    columns: ReadonlyArray<SqlColumn>, entityNames: DeclaredNames,
    quotedMatch: QuotedMatch = 'exact'): string[] {
  const reached: string[] = [];
  for (const c of columns) {
    const entity = c.qualifier === undefined ?
        undefined :
        declaredName(c.qualifier, c.quotedQualifier, entityNames, quotedMatch);
    if (entity !== undefined && !reached.includes(entity)) reached.push(entity);
  }
  return reached;
}

// The fields `columns` read on `entityName`, written `entityName.field`,
// deduplicated in first-seen order. A qualifier names the entity, and a
// column names a field, bare in any letter case or quoted in its own case (see
// declaredName). Each field is given as `fields` declares it when it names one
// of them, and as written otherwise.
export function fieldsReadOn(
    columns: ReadonlyArray<SqlColumn>, entityName: string,
    fields: DeclaredNames = [],
    quotedMatch: QuotedMatch = 'exact'): string[] {
  const read: string[] = [];
  for (const c of columns) {
    if (c.qualifier === undefined ||
        declaredName(c.qualifier, c.quotedQualifier, [entityName], quotedMatch) ===
            undefined) {
      continue;
    }
    const field =
        declaredName(c.name, c.quotedName, fields, quotedMatch) ?? c.name;
    if (!read.includes(field)) read.push(field);
  }
  return read;
}

// The aggregates BigQuery accepts in a MEASURE, its complete list. BigQuery
// rejects any other there, such as COUNTIF or APPROX_COUNT_DISTINCT.
export const SUPPORTED_AGGREGATES = ['SUM', 'AVG', 'COUNT', 'MIN', 'MAX'];

// When `expression`, read in `dialect`, is one of SUPPORTED_AGGREGATES over
// one operand, or COUNT(*), with at most DISTINCT or ALL, and the operand holds
// no other aggregate, window or subquery: the function's name as written, the
// operand as written without the parentheses around it (so
// `COUNT(DISTINCT(x))` gives `x`), and whether the call is DISTINCT. COUNT(*)
// gives the operand `*`. Undefined otherwise.
export function singleAggregate(expression: string, dialect: string):
    {fn: string; operand: string; distinct: boolean}|undefined {
  const node = unwrapped(sqlExpressionTree(expression, dialect));
  const kind = node && Object.keys(node).length === 1 ? Object.keys(node)[0] :
                                                        undefined;
  if (!kind || !isAggregateCall(kind, node[kind]) ||
      aggregateProblem(kind, node[kind])) {
    return undefined;
  }
  // The call as written: its name, `(`, DISTINCT or ALL if written, the
  // operand and `)`, inside any parentheses around the whole call.
  const tokens = unparenthesized(sqlTokens(expression, dialect) ?? []);
  if (tokens.length < 4 ||
      !SUPPORTED_AGGREGATES.includes(tokens[0].text.toUpperCase()) ||
      tokens[1].token_type !== 'L_PAREN' ||
      closingParen(tokens, 1) !== tokens.length - 1) {
    return undefined;
  }
  let inner = tokens.slice(2, -1);
  if (inner[0]?.token_type === 'DISTINCT' || inner[0]?.token_type === 'ALL') {
    inner = inner.slice(1);
  }
  inner = unparenthesized(inner);
  if (!inner.length) return undefined;
  const chars = Array.from(expression);
  return {
    fn: tokens[0].text,
    operand: chars.slice(inner[0].span.start, inner[inner.length - 1].span.end)
                 .join(''),
    distinct: node[kind].distinct === true,
  };
}

// An aggregate a BigQuery measure applies, as measureAggregates gives it:
// where the call is written in the expression, from its name to its `)`, in
// code points with the end exclusive, and the call as singleAggregate reads it.
export interface MeasureAggregate {
  start: number;
  end: number;
  fn: string;
  operand: string;
  distinct: boolean;
}

// `expression` with each of `aggregates` replaced by what `by` gives for it.
export function replacedAggregates(
    expression: string, aggregates: MeasureAggregate[],
    by: (agg: MeasureAggregate, i: number) => string): string {
  const chars = Array.from(expression);
  let text = '';
  let after = 0;
  aggregates.forEach((agg, i) => {
    text += chars.slice(after, agg.start).join('') + by(agg, i);
    after = agg.end;
  });
  return text + chars.slice(after).join('');
}

// The aggregates of `expression`, read in `dialect`, in the order written,
// when it can be a BigQuery measure; else why it cannot, as a clause such as
// `it reads field 'amount' outside an aggregate`. It can be one when it holds
// an aggregate; each aggregate it holds is one singleAggregate reads; no window
// or subquery sits outside them; every field it reads sits inside one; and it
// calls no user-defined function outside them. Arithmetic, CASE, IF and
// BigQuery's other built-in scalar functions, and literals, may surround the
// aggregates, as in `SUM(o.amount) / COUNT(o.id)`. The push checks and the
// BigQuery generator both read a measure so.
export function measureAggregates(
    expression: string, dialect: string, bareGoogleSql = false):
    {aggregates: MeasureAggregate[]}|{problem: string} {
  const tree = sqlExpressionTree(expression, dialect);
  const tokens = sqlTokens(expression, dialect);
  if (!tree || !tokens || tokens.some(t => t.token_type === 'SEMICOLON')) {
    return {problem: 'the SQL parser cannot read it as one expression'};
  }
  const {calls, windowOrSubquery} = aggregateCalls(tree);
  if (windowOrSubquery) return {problem: 'it uses a window or a subquery'};
  if (!calls.length) {
    return {
      problem: `it holds no aggregate (${SUPPORTED_AGGREGATES.join(', ')})`
    };
  }
  for (const [kind, call] of calls) {
    const problem = aggregateProblem(kind, call);
    if (problem) return {problem};
  }
  // Where each call is written: the first call, from the left, that
  // singleAggregate reads, then the next one after it. A function in a
  // namespace, such as `ds.SUM`, is not one of the aggregates.
  const chars = Array.from(expression);
  const aggregates: MeasureAggregate[] = [];
  for (let i = 0; i + 1 < tokens.length; i++) {
    if (tokens[i + 1].token_type !== 'L_PAREN' ||
        tokens[i - 1]?.token_type === 'DOT') {
      continue;
    }
    const close = closingParen(tokens, i + 1);
    if (close < 0) break;
    const {start} = tokens[i].span;
    const {end} = tokens[close].span;
    const agg = singleAggregate(chars.slice(start, end).join(''), dialect);
    if (!agg) continue;
    aggregates.push({start, end, ...agg});
    i = close;
  }
  if (aggregates.length !== calls.length) {
    return {problem: 'the SQL parser cannot tell where each aggregate is'};
  }
  // The fields read outside the aggregates: those of the text with each
  // aggregate replaced by a literal.
  const rest = replacedAggregates(expression, aggregates, () => ' 0 ');
  const outside = sqlColumns(
      rest, dialect, bareGoogleSql ? {bareGoogleSql: true} : undefined);
  if (!outside) {
    return {problem: 'the SQL parser cannot read it as one expression'};
  }
  if (outside.length) {
    return {
      problem: `it reads field '${outside[0].name}' outside an aggregate`
    };
  }
  // BigQuery accepts a graph whose measure calls a user-defined function
  // outside its aggregates, even one named with its project, but every
  // GRAPH_EXPAND query on that node table then fails with "Function not
  // found". A built-in such as `ML.BUCKETIZE` fails there too, though
  // `NET.HOST` works. So every dotted name is refused, rather than keeping a
  // list of which built-ins work. One inside an aggregate's operand becomes a
  // property, which projectlessFunction checks.
  const udf = dottedFunction(sqlExpressionTree(rest, dialect));
  if (udf) {
    return {
      problem: `it calls user-defined function '${udf}' outside an ` +
          `aggregate, which BigQuery cannot read in a measure`
    };
  }
  return {aggregates};
}

// The first user-defined function `expression`, read in `dialect`, calls by a
// dataset and a name alone, as in `ds.f(x)` or `` `ds.f`(x) ``, or undefined
// when it calls none or the parser cannot read it. BigQuery creates a graph
// whose property calls one, but every query on the graph then fails with
// "Function not found: ds.f". One named with its project, as in
// `` `p.ds.f`(x) ``, works. A name in one of BIGQUERY_NAMESPACES, such as
// `NET.HOST`, passes, even where `net` is a dataset. So does a call with
// `SAFE.`, as in `safe.ds.f(x)`, or of a name that starts with SAFE, as in
// `` `SAFE.LOG10`(x) ``: BigQuery refuses to create a graph that calls one,
// since it allows `SAFE.` on no user-defined function and has no dataset SAFE.
export function projectlessFunction(
    expression: string, dialect: string): string|undefined {
  return dottedFunction(
      sqlExpressionTree(expression, dialect), (name, safe) => {
        const parts = name.split('.');
        const first = parts[0].toUpperCase();
        return !safe && parts.length === 2 && first !== 'SAFE' &&
            !BIGQUERY_NAMESPACES.has(first);
      });
}

// The namespaces of BigQuery's built-in functions whose names have a dot, such
// as `NET` in `NET.HOST`, from its function reference. A new function in one
// of them needs no change here. `VECTOR_INDEX` is left out: its one function
// is table-valued, which no field or measure calls, and listing it would pass
// the functions of a dataset named `vector_index`.
const BIGQUERY_NAMESPACES: ReadonlySet<string> = new Set(
    ['AEAD', 'AI', 'HLL_COUNT', 'KEYS', 'KLL_QUANTILES', 'ML', 'NET', 'OBJ']);

// The first function, in the order written, that the parser's tree `node`
// calls by a dotted name that `accept` takes, such as `ds.f` or `NET.HOST`, or
// undefined when it calls none. `accept` is also told whether `SAFE.` comes
// before the name (see calledName). A call inside one that `accept` refuses is
// still read, since `accept` can refuse `p.ds.f` and take a call in its
// operand.
function dottedFunction(
    node: unknown,
    accept: (name: string, safe: boolean) => boolean = () => true):
    string|undefined {
  if (node === null || typeof node !== 'object') return undefined;
  for (const [kind, value] of Object.entries(node)) {
    const call = calledName(kind, value);
    if (call?.name.includes('.') && accept(call.name, call.safe)) {
      return call.name;
    }
    const inner = dottedFunction(value, accept);
    if (inner) return inner;
  }
  return undefined;
}

// The name of the function the parser's node `value`, of kind `kind`, calls,
// and whether `SAFE.` comes before it, or undefined when it calls none. The
// parser reads `` `p.ds.f`(…) `` as a function of that name, and `ds.f(…)` or
// `p.ds.f(…)` as a method call on a column. `SAFE.` is left out of the name
// when it starts it as a part of its own, backquoted or not, as BigQuery
// reads it: `SAFE.LOG10` and `` `SAFE`.LOG10 `` call LOG10, and `SAFE.ds.f`
// calls `ds.f`, while `` `SAFE.LOG10` `` names dataset SAFE's function LOG10.
function calledName(kind: string, value: any):
    {name: string; safe: boolean}|undefined {
  if (kind === 'function') {
    const name = String(value.name);
    const safe = value.quoted !== true && /^safe\./i.test(name);
    return {name: safe ? name.slice(5) : name, safe};
  }
  if (kind !== 'method_call') return undefined;
  const path = [...namePath(value.this), value.method];
  const safe =
      path.length > 1 && String(path[0].name).toUpperCase() === 'SAFE';
  return {
    name: path.slice(safe ? 1 : 0).map(part => part?.name).join('.'),
    safe
  };
}

// The parts of the dotted name the parser's tree `node` reads, such as the
// identifiers `p` and `ds` of `p.ds`, or none when it reads something else,
// as `(orders.addr).city` does.
function namePath(node: any): Array<{name: string; quoted?: boolean}> {
  if (node?.column) {
    const {table, name} = node.column;
    return table ? [table, name] : [name];
  }
  if (node?.dot) {
    const inner = namePath(node.dot.this);
    return inner.length ? [...inner, node.dot.field] : [];
  }
  return [];
}

// Why the parser's aggregate call `call`, of node kind `kind`, cannot be in a
// BigQuery measure, or undefined when it can: when it is one of
// SUPPORTED_AGGREGATES over one operand, or COUNT(*), with at most DISTINCT or
// ALL, and the operand holds no other aggregate, window or subquery.
function aggregateProblem(kind: string, call: any): string|undefined {
  // The parser keeps the call's name in `name` or `original_name`.
  const name = String(call.name ?? call.original_name ?? kind).toUpperCase();
  if (!SUPPORTED_AGGREGATES.includes(name)) {
    return `it uses ${name}, which BigQuery does not allow in a measure (${
        SUPPORTED_AGGREGATES.join(', ')})`;
  }
  // The parser reads an aggregate over several operands, such as
  // `MIN(a, b)`, as a function with arguments, and `COUNT(DISTINCT a, b)` as
  // a count of a tuple.
  const star = kind === 'count' && call.star === true && !call.this;
  const operand = unwrapped(call.this);
  const operands = Array.isArray(call.args) ? call.args.length :
      star                                  ? 1 :
      operand?.tuple                        ? operand.tuple.expressions.length :
                                              operand ? 1 : 0;
  if (operands !== 1) {
    return `it calls ${name} with ${operands} operands, where an aggregate ` +
        `in a measure takes one`;
  }
  if (!star && nestsAggregateOrSubquery(operand)) {
    return 'it nests an aggregate, a window or a subquery';
  }
  const known = new Set(['this', 'star', 'distinct', 'name', 'original_name']);
  if (kind === 'function' || kind === 'aggregate_function' ||
      (!star && operand.star) ||
      !Object.entries(call).every(
          ([key, v]) => known.has(key) || v === null || v === undefined ||
              v === false || (Array.isArray(v) && v.length === 0))) {
    return `it calls ${name} with something other than one operand and ` +
        `DISTINCT or ALL`;
  }
  return undefined;
}

// The outermost aggregate calls in the parser's tree `node`, each as its node
// kind and the call, and whether a window or a subquery sits outside them. A
// call of the name of one of SUPPORTED_AGGREGATES that the parser reads as a
// plain function, such as `MIN(a, b)` or `SAFE.SUM(a)`, counts as one.
function aggregateCalls(node: unknown):
    {calls: Array<[string, any]>; windowOrSubquery: boolean} {
  const found = {calls: [] as Array<[string, any]>, windowOrSubquery: false};
  const visit = (n: unknown): void => {
    if (Array.isArray(n)) return n.forEach(visit);
    if (n === null || typeof n !== 'object') return;
    for (const [kind, value] of Object.entries(n)) {
      if (kind === 'window_function' || kind === 'subquery' ||
          kind === 'select') {
        found.windowOrSubquery = true;
      } else if (
          isAggregateCall(kind, value) ||
          (kind === 'function' &&
           SUPPORTED_AGGREGATES.includes(
               String(value.name).toUpperCase().replace(/^SAFE\./, '')))) {
        found.calls.push([kind, value]);
      } else {
        visit(value);
      }
    }
  };
  visit(node);
  return found;
}

// The index of the `)` that closes the `(` at `open` in `tokens`, or -1.
function closingParen(tokens: SqlToken[], open: number): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (tokens[i].token_type === 'L_PAREN') depth++;
    if (tokens[i].token_type === 'R_PAREN' && --depth === 0) return i;
  }
  return -1;
}

// `tokens` without the parentheses around all of them.
function unparenthesized(tokens: SqlToken[]): SqlToken[] {
  while (tokens.length >= 2 && tokens[0].token_type === 'L_PAREN') {
    let depth = 0;
    let closesAt = -1;
    for (let i = 0; i < tokens.length && closesAt < 0; i++) {
      if (tokens[i].token_type === 'L_PAREN') depth++;
      if (tokens[i].token_type === 'R_PAREN' && --depth === 0) closesAt = i;
    }
    if (closesAt !== tokens.length - 1) break;
    tokens = tokens.slice(1, -1);
  }
  return tokens;
}

// The parser's tree `node` without the parentheses and comments around it.
function unwrapped(node: any): any {
  while (node?.paren || node?.annotated) {
    node = (node.paren ?? node.annotated).this;
  }
  return node;
}

// Whether `tokens` holds a CTE header (`WITH [RECURSIVE] name [(cols)] AS
// [NOT] [MATERIALIZED] (`) at expression start or right after `(`.
function hasCteTokens(tokens: readonly SqlToken[]): boolean {
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].token_type !== 'WITH') continue;
    if (i > 0 && tokens[i - 1].token_type !== 'L_PAREN') continue;
    let j = i + 1;
    if (tokens[j]?.token_type !== 'QUOTED_IDENTIFIER' &&
        (tokens[j]?.token_type === 'RECURSIVE' ||
         tokens[j]?.text.toUpperCase() === 'RECURSIVE') &&
        tokens[j + 1]?.token_type !== 'AS' &&
        tokens[j + 1]?.token_type !== 'L_PAREN') {
      j++;
    }
    const name = tokens[j];
    if (!name || ['L_PAREN', 'R_PAREN', 'COMMA', 'SEMICOLON'].includes(name.token_type)) {
      continue;
    }
    j++;
    if (tokens[j]?.token_type === 'L_PAREN') {
      const close = closingParen(tokens as SqlToken[], j);
      if (close < 0) continue;
      j = close + 1;
    }
    if (tokens[j]?.token_type !== 'AS') continue;
    j++;
    if (tokens[j]?.token_type === 'NOT') j++;
    if (tokens[j]?.token_type !== 'QUOTED_IDENTIFIER' &&
        tokens[j]?.text.toUpperCase() === 'MATERIALIZED') j++;
    if (tokens[j]?.token_type === 'L_PAREN') return true;
  }
  return false;
}

// Conservative lexical fallback when neither the AST parser nor tokenizer could
// read an expression, scanning comment- and string-stripped SQL code.
function hasLexicalSubquery(code: string): boolean {
  return /(?:^|\()\s*SELECT\b/i.test(code) ||
      /(?:^|\()\s*WITH\s+(?:RECURSIVE\s+)?(?:[A-Za-z_\x80-\uffff][\w$\x80-\uffff]*\s*)?(?:\([^()]*\)\s*)?\bAS\b\s*(?:(?:NOT\s+)?MATERIALIZED\b\s*)?\(/i.test(code);
}

// Whether `expression`, read in `dialect`, holds a subquery at any depth, such
// as `(SELECT ...)`, `EXISTS (SELECT ...)` or `x IN (SELECT ...)`, or is a
// query, such as `WITH ... SELECT ...`, which the parser reads in parentheses.
// A query is a SELECT, a VALUES list, a WITH, or a UNION, INTERSECT or EXCEPT
// whose branches are queries. The text holds a subquery when a SELECT or a
// WITH appears anywhere in it. It also holds one when a query is the body of
// a subquery, of EXISTS or of IN, or the operand of ANY or ALL, as in
// `(VALUES (1))` or `x = ANY(VALUES (1), (2))`. An `ANSI_SQL` text is read in
// `impliedDialect` when that is set, as columnsForSource reads it. When that
// is null, which no lookup read, the text holds a subquery only when it holds
// one in each of `possible`, the dialects its tables may have. It holds none
// when `possible` is empty. Also checks tokens for CTEs whose `WITH` clause the
// parser drops (such as PostgreSQL `WITH ... TABLE x`), and falls back to
// lexical detection when the parser cannot read a text.
export function holdsSubquery(
    expression: string, dialect: string, impliedDialect?: string|null,
    possible: readonly string[] = []): boolean {
  if (dialect === 'ANSI_SQL' && impliedDialect === null) {
    return possible.length > 0 &&
        possible.every(d => holdsSubquery(expression, d));
  }
  const read = dialect === 'ANSI_SQL' && impliedDialect ? impliedDialect : dialect;
  if (read.toUpperCase() === OSSIE_SQL) return false;
  const isQuery = (node: any): boolean => {
    const kind = Object.keys(node ?? {})[0];
    return kind === 'select' || kind === 'values' || kind === 'with' ||
        (['union', 'intersect', 'except'].includes(kind) &&
         isQuery(node[kind].left) && isQuery(node[kind].right));
  };
  const holds = (node: unknown): boolean => {
    if (Array.isArray(node)) return node.some(holds);
    if (node === null || typeof node !== 'object') return false;
    return Object.entries(node).some(
        ([kind, value]) => kind === 'select' || kind === 'with' ||
            ((kind === 'subquery' || kind === 'exists') &&
             isQuery(value?.this)) ||
            ((kind === 'any' || kind === 'all') && isQuery(value?.subquery)) ||
            (kind === 'in' && isQuery(value?.query)) || holds(value));
  };
  const tree = sqlExpressionTree(expression, read) ??
      sqlExpressionTree(`(\n${expression}\n)`, read);
  if (holds(tree)) return true;
  const tokens = sqlTokens(expression, read);
  if (tokens) {
    if (hasCteTokens(tokens)) return true;
    return tree === undefined && tokens.some(
        (t, i) => t.token_type === 'SELECT' &&
            (i === 0 || tokens[i - 1].token_type === 'L_PAREN'));
  }
  if (tree !== undefined) return false;
  const upperRead = read.toUpperCase();
  const text = upperRead === 'MYSQL' ?
      mysqlForEngine(expression, {unwrapExecutable: true}) :
      expression;
  return hasLexicalSubquery(sqlCode(text, upperRead));
}

// Whether the parser's tree `node` holds an aggregate, a window or a subquery
// at any depth.
function nestsAggregateOrSubquery(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(nestsAggregateOrSubquery);
  if (node === null || typeof node !== 'object') return false;
  return Object.entries(node).some(
      ([kind, value]) => isAggregateCall(kind, value) ||
          kind === 'window_function' || kind === 'subquery' ||
          kind === 'select' || nestsAggregateOrSubquery(value));
}

// Whether `value`, of node kind `kind` in the parser's tree, is an aggregate
// call. The parser gives an aggregate call `distinct` and `filter` keys, or
// the kind `aggregate_function`.
function isAggregateCall(kind: string, value: any): boolean {
  return kind === 'aggregate_function' ||
      (value !== null && typeof value === 'object' && 'distinct' in value &&
       'filter' in value);
}

// Whether a key or join column is a physical column name rather than an
// expression. A value that starts and ends with a backtick, with none between,
// passes whatever it holds. An unquoted value may not contain whitespace,
// parentheses, a dot, a comma, a backtick or a SQL operator. Nothing else about
// the character set is checked; the database rejects a bad name.
export function isColumnName(value: unknown): boolean {
  return typeof value === 'string' &&
      (/^`[^`]+`$/.test(value) || /^[^\s().+\-*/%=<>!|&^~,`]+$/.test(value));
}
