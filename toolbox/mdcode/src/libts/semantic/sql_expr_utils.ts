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
// `qualifiedColumns` finds the sibling fields it names and
// `withSiblingsSpliced` puts their SQL in their place, and `requalified` moves
// an inherited expression onto the entity inheriting it.
//

import {Field, fieldBinding, OSSIE_SQL} from './ir';
import {OSSIE_RESERVED} from './ossie_parser';
import {isSimpleIdentifier, quoteIfReserved} from './sql_identifiers';
import {loadedSqlEngine, SqlColumn, sqlColumns, sqlExpressionTree, SqlToken, sqlTokens, withoutComments} from './sql_parser';

// The dialect a graph generator reads `dialect` in: an ANSI_SQL text, or a
// text with no dialect, is read as BigQuery.
function graphReading(dialect?: string): string {
  return !dialect || dialect === 'ANSI_SQL' ? 'BIGQUERY' : dialect;
}

// Each `<name>.` qualifier that `expression`, read in `dialect`, writes before
// a column, for a name in `names`, as indexes into the text's tokens, in the
// order written. A name matches case-sensitively, bare or quoted as the
// dialect quotes an identifier, and not after a dot, so the second `orders` in
// the struct path `orders.orders.id` is not one. The SQL parser decides which
// candidates are qualifiers, so a string literal, a comment or a function
// namespace such as `NET.` in `NET.HOST(orders.url)` holds none. The parser
// reads each candidate as a placeholder name, so one it reserves as a keyword,
// such as `Date` in `Date.days`, still reads as a qualifier. When the parser
// cannot read the text even so, every candidate is taken as a qualifier.
// Undefined when the engine cannot tokenize the text.
function qualifiersIn(
    expression: string, names: ReadonlySet<string>,
    dialect: string): {tokens: SqlToken[]; at: number[]}|undefined {
  const tokens = sqlTokens(expression, dialect);
  if (!tokens) return undefined;
  const chars = Array.from(expression);
  const asWritten = (t: SqlToken) =>
      chars.slice(t.span.start, t.span.end).join('');
  const candidates: number[] = [];
  tokens.forEach((t, i) => {
    if (names.has(t.text) && tokens[i + 1]?.token_type === 'DOT' &&
        tokens[i - 1]?.token_type !== 'DOT' &&
        (t.token_type === 'QUOTED_IDENTIFIER' || asWritten(t) === t.text)) {
      candidates.push(i);
    }
  });
  if (!candidates.length) return {tokens, at: []};
  // A placeholder stem the text does not hold.
  const stem = unusedName(expression, 'kcmd_qualifier_');
  let text = '';
  let end = 0;
  candidates.forEach((i, k) => {
    text += chars.slice(end, tokens[i].span.start).join('') + stem + k;
    end = tokens[i].span.end;
  });
  text += chars.slice(end).join('');
  const columns = columnReferences(text, dialect);
  const at = !columns ? candidates : candidates.filter(
      (_, k) => columns.some(c => c.qualifier?.toLowerCase() === stem + k));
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
    expression: string, qualifier: string, dialect?: string): string {
  return spliced(expression, qualifier, graphReading(dialect), new Map());
}

// `expression`, BigQuery SQL on `qualifier`'s table, as withoutQualifier gives
// it, except that each `<qualifier>.<field>` whose field `siblings` holds is
// replaced, whole, by the SQL it maps to, as given. The graph generators put
// the SQL of each sibling field an expression names in its place so (see
// graph_ddl.fieldSql).
export function withSiblingsSpliced(
    expression: string, qualifier: string,
    siblings: ReadonlyMap<string, string>): string {
  return spliced(expression, qualifier, 'BIGQUERY', siblings);
}

// `expression`, read in `dialect`, without each `<qualifier>.` it writes
// before a column (see qualifiersIn), and with each `<qualifier>.<column>`
// whose column `replacements` holds replaced, whole, by the SQL it maps to.
function spliced(
    expression: string, qualifier: string, dialect: string,
    replacements: ReadonlyMap<string, string>): string {
  const read = qualifiersIn(expression, new Set([qualifier]), dialect);
  if (!read?.at.length) return expression;
  const {tokens, at} = read;
  const chars = Array.from(expression);
  let out = '';
  let end = 0;
  for (const i of at) {
    out += chars.slice(end, tokens[i].span.start).join('');
    const column = tokens[i + 2];
    const replacement = column && replacements.get(nameOf(column, chars));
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

// The column written after each `<qualifier>.` that `expression` writes before
// a column (see qualifiersIn), without its quotes, in the order written, so
// ``orders.a + `orders`.`b`.c`` gives `a` and `b`. The text is read in
// `dialect`, as withoutQualifier reads it, so a qualifier the parser reserves,
// such as `Date` in `Date.days`, gives its column too. Undefined when the
// engine cannot tokenize the text.
export function qualifiedColumns(
    expression: string, qualifier: string, dialect?: string): string[]|
    undefined {
  const read =
      qualifiersIn(expression, new Set([qualifier]), graphReading(dialect));
  if (!read) return undefined;
  const chars = Array.from(expression);
  return read.at.filter(i => read.tokens[i + 2])
      .map(i => nameOf(read.tokens[i + 2], chars));
}

// The name token `t` of the text whose characters are `chars` gives, as
// written, without its quotes.
function nameOf(t: SqlToken, chars: string[]): string {
  return t.token_type === 'QUOTED_IDENTIFIER' ?
      t.text :
      chars.slice(t.span.start, t.span.end).join('');
}

// The error for a field of `owner` that names itself. `cycle` starts at that
// field and runs through the fields it names back to it, and `where` follows
// the field's name, as ` in model 'm' (doc)` does. The graph renders a field
// that names a sibling field from that sibling's own SQL (see
// graph_ddl.fieldSql), so a field that reaches itself has none. The advice
// writes the column as a text in `dialect` writes it.
export function selfReferenceMessage(
    owner: string, cycle: string[], where = '', dialect?: string): string {
  const [field, ...through] = cycle;
  return `field '${owner}.${field}'${where} names itself` +
      (through.length ?
           ` through ${through.map(n => `'${owner}.${n}'`).join(', ')}` :
           '') +
      `; a field expression may name other fields of its entity, but not ` +
      `itself, directly or through other fields` +
      (through.length ? '' :
                        `; to read the column of that name, write it ` +
               `without the qualifier: '${columnIn(field, dialect)}'`);
}

// The column `name` as a text in `dialect` writes it. An OSSIE_SQL_2026 text
// writes it in double quotes when Ossie reserves it or it is not a simple
// identifier. A text in any other dialect writes it as quoteIfReserved does.
function columnIn(name: string, dialect?: string): string {
  if (dialect !== OSSIE_SQL) return quoteIfReserved(name);
  return OSSIE_RESERVED.has(name.toUpperCase()) || !isSimpleIdentifier(name) ?
      `"${name.replace(/"/g, '""')}"` :
      name;
}

// `expression` with each `<from>.` qualifier it writes before a column (see
// qualifiersIn) renamed `<to>.`, quoted as it was written. The rest of the
// text stays as written. The text is read in `dialect`, as withoutQualifier
// reads it. Returns `expression` itself when it writes no such qualifier or
// the engine cannot tokenize it.
export function requalified(
    expression: string, from: string, to: string, dialect?: string): string {
  const read = qualifiersIn(expression, new Set([from]), graphReading(dialect));
  if (!read?.at.length) return expression;
  const {tokens, at} = read;
  const chars = Array.from(expression);
  let out = '';
  let end = 0;
  for (const i of at) {
    const {start, end: after} = tokens[i].span;
    out += chars.slice(end, start).join('') +
        chars.slice(start, after).join('').replace(from, () => to);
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
    expression: string, entity: string): {text: string; stand: string} {
  const stand = unusedName(expression, 'kcmd_entity');
  return {text: requalified(expression, entity, stand), stand};
}

// The entities from `entityNames` whose qualifier a metric's BigQuery SQL
// `expression` writes before a column (see qualifiersIn), deduplicated in the
// order written, or else `entity`, the metric's anchor, when given. The
// BigQuery generator places the metric's measure on the entity this gives
// when it gives one, and a BigQuery push rejects a metric it gives several or
// none for (see validate.ts).
export function measureEntities(
    expression: string, entityNames: ReadonlyArray<string>,
    entity?: string): string[] {
  const read = qualifiersIn(expression, new Set(entityNames), 'BIGQUERY');
  const reached = [...new Set(read?.at.map(i => read.tokens[i].text) ?? [])];
  return reached.length || !entity ? reached : [entity];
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

// Matches a single- or double-quoted SQL string literal, honoring backslash
// escapes. Kept exported for callers; blankStringLiterals /
// mapOutsideStringLiterals / scanIdentifiers use scanSqlVerbatim below so they
// also skip SQL comments (`--`, `#`, `/* ... */`) and handle raw/triple-quoted
// literals (`r'...'`, `r"..."`, `'''...'''`, `"""..."""`).
export const STRING_LITERAL = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g;

// Escapes a string so it can be embedded literally in a RegExp.
export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// If `expr` at index `i` begins a SQL comment (`--`, `#`, `/* ... */`) or a
// string/bytes/raw literal (`'...'`, `"..."`, `'''...'''`, `"""..."""`,
// `r'...'`, `r"..."`, `b'...'`, `rb'...'`, `br'...'`), returns the exclusive
// end index of that span; otherwise returns -1.
function scanSqlVerbatim(expr: string, i: number): number {
  const c = expr[i];
  const next = expr[i + 1];
  // Line comment: `--` or `#` through end of line (leaving `\n` outside).
  if ((c === '-' && next === '-') || c === '#') {
    const nl = expr.indexOf('\n', i + 1);
    return nl < 0 ? expr.length : nl;
  }
  // Block comment: `/* ... */`.
  if (c === '/' && next === '*') {
    const close = expr.indexOf('*/', i + 2);
    return close < 0 ? expr.length : close + 2;
  }
  // Optional raw/bytes prefix (`r`, `b`, `rb`, `br`, case-insensitive) glued to
  // a quote, when not preceded by an identifier character.
  let qAt = i;
  let isRaw = false;
  if (/[rRbB]/.test(c) && (i === 0 || !/[A-Za-z0-9_]/.test(expr[i - 1]))) {
    const m = /^(?:rb|br|r|b)(?=['"])/i.exec(expr.slice(i, i + 3));
    if (m) {
      qAt = i + m[0].length;
      isRaw = /r/i.test(m[0]);
    }
  }
  const q = expr[qAt];
  if (q !== '\'' && q !== '"') return -1;
  // Triple-quoted literal (`'''...'''` or `"""..."""`).
  const triple = expr[qAt + 1] === q && expr[qAt + 2] === q;
  if (triple) {
    let j = qAt + 3;
    while (j < expr.length) {
      if (!isRaw && expr[j] === '\\') {
        j += 2;
        continue;
      }
      if (expr[j] === q && expr[j + 1] === q && expr[j + 2] === q) {
        return j + 3;
      }
      j++;
    }
    return expr.length;
  }
  let j = qAt + 1;
  while (j < expr.length) {
    if (!isRaw && expr[j] === '\\') {
      j += 2;
      continue;
    }
    if (expr[j] === q) return j + 1;
    j++;
  }
  return expr.length;
}

// Replaces string-literal and SQL-comment contents with blanks of equal length,
// so scanning sees literal- and comment-free text without shifting any offsets.
export function blankStringLiterals(expression: string): string {
  let out = '';
  let i = 0;
  while (i < expression.length) {
    const end = scanSqlVerbatim(expression, i);
    if (end > i) {
      out += ' '.repeat(end - i);
      i = end;
    } else {
      out += expression[i++];
    }
  }
  return out;
}

// Applies `fn` only to the parts of `expression` that lie outside string
// literals (including raw/triple-quoted literals) and SQL comments (`--`, `#`,
// `/* ... */`), leaving each literal and comment verbatim.
export function mapOutsideStringLiterals(
    expression: string, fn: (segment: string) => string): string {
  let out = '';
  let last = 0;
  let i = 0;
  while (i < expression.length) {
    const end = scanSqlVerbatim(expression, i);
    if (end > i) {
      if (i > last) out += fn(expression.slice(last, i));
      out += expression.slice(i, end);
      i = end;
      last = end;
    } else {
      i++;
    }
  }
  if (last < expression.length) out += fn(expression.slice(last));
  return out;
}

// Builds a regex matching an `<entity>.` qualifier, including the BigQuery
// backtick-quoted form (`` `entity`. ``). A negative lookbehind keeps the name
// from matching inside a larger identifier (e.g. `customer_orders.`) or after a
// dot in a struct path (e.g. `orders.customer.id`), and the optional backticks
// let it match whether or not the identifier is quoted.
function entityQualifier(name: string, flags = ''): RegExp {
  return new RegExp(`(?<![\\w\`.])\`?${escapeRegExp(name)}\`?\\.`, flags);
}

// Returns the entity names whose `<name>.` qualifier appears in an expression,
// in the order they first appear, ignoring text inside string literals and SQL
// comments. Delegates to the SQL parser when loaded, falling back to
// literal/comment-aware regex scanning before loadSqlEngine() has run.
export function referencedEntityNames(
    expression: string, entityNames: ReadonlyArray<string>): string[] {
  if (loadedSqlEngine()) return measureEntities(expression, entityNames);
  const scannable = blankStringLiterals(expression);
  const hits: Array<{name: string; at: number}> = [];
  for (const name of entityNames) {
    const m = entityQualifier(name).exec(scannable);
    if (m) hits.push({name, at: m.index});
  }
  return hits.sort((a, b) => a.at - b.at).map(h => h.name);
}

// Removes the `<entity>.` qualifier (bare or backtick-quoted) so an expression
// references table-local columns, without touching text inside string literals
// or SQL comments. Delegates to withoutQualifier when the SQL parser is loaded.
export function stripQualifier(expression: string, entity: string): string {
  if (loadedSqlEngine()) return withoutQualifier(expression, entity);
  const re = entityQualifier(entity, 'g');
  return mapOutsideStringLiterals(expression, seg => seg.replace(re, ''));
}

// Rewrites every identifier in `expr` that names a bound field into that
// field's expression (its physical column, or the SQL a profile bound it to),
// parenthesized unless it is a bare identifier so operator precedence holds
// (`a * b` with b bound to `x + y` becomes `a * (x + y)`). Token-aware: string
// literals (including raw/triple-quoted) and SQL comments (`--`, `#`, `/* */`)
// are copied verbatim; a function name (an identifier followed by `(`) and a
// qualified member (an identifier after `.`, e.g. `t.col` or `s.field`) are
// left alone; a backtick-quoted identifier is rewritten when its content names
// a field. The rewrite is a single pass, so a field bound to another field's
// name is not rewritten twice. An identifier that names no bound field (a raw
// column, a keyword) is untouched.
export function rewriteFieldRefs(
    expr: string, fieldExprs: Map<string, string>): string {
  if (!fieldExprs.size) return expr;
  const sub = (field: string): string|undefined => {
    const bound = fieldExprs.get(field);
    if (bound === undefined) return undefined;
    return isSimpleIdentifier(bound) || /^`[^`]+`$/.test(bound) ? bound :
                                                                   `(${bound})`;
  };
  return scanIdentifiers(expr, tok => sub(tok));
}

// The bare identifiers in `expr` that could name a field, in first-appearance
// order and deduplicated: the same tokens rewriteFieldRefs would consider
// (string literals, comments, function names and `x.y` members excluded; a
// backtick-quoted identifier contributes its content). Keywords are NOT
// filtered here -- the caller decides what counts as a name.
export function referencedIdentifiers(expr: string): string[] {
  const seen = new Set<string>();
  scanIdentifiers(expr, tok => {
    seen.add(tok);
    return undefined;
  });
  return [...seen];
}

// The shared token walk behind rewriteFieldRefs / referencedIdentifiers: calls
// `visit` on each candidate identifier and substitutes its result when defined.
function scanIdentifiers(
    expr: string, visit: (tok: string) => string | undefined): string {
  let out = '';
  let i = 0;
  let lastNonWs = '';
  while (i < expr.length) {
    // SQL comment or string/raw/triple-quoted literal: copy verbatim without
    // updating lastNonWs on comments (so `a /* c */ . b` still sees `.`).
    const verbatimEnd = scanSqlVerbatim(expr, i);
    if (verbatimEnd > i) {
      const span = expr.slice(i, verbatimEnd);
      out += span;
      if (!span.startsWith('--') && !span.startsWith('#') &&
          !span.startsWith('/*')) {
        lastNonWs = span[span.length - 1];
      }
      i = verbatimEnd;
      continue;
    }
    const c = expr[i];
    // Backtick-quoted identifier.
    if (c === '`') {
      let j = i + 1;
      while (j < expr.length && expr[j] !== '`') {
        j += expr[j] === '\\' ? 2 : 1;
      }
      const end = j >= expr.length ? expr.length : j + 1;
      const tok = expr.slice(i, end);
      const inner = tok.slice(1, j >= expr.length ? undefined : -1);
      const repl = lastNonWs !== '.' && !followedByParen(expr, end) ?
          visit(inner) :
          undefined;
      const emitted = repl ?? tok;
      out += emitted;
      lastNonWs = emitted[emitted.length - 1] ?? lastNonWs;
      i = end;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < expr.length && /[A-Za-z0-9_]/.test(expr[j])) j++;
      const tok = expr.slice(i, j);
      // A digit run before the identifier (`1e5`) is a number, not a name.
      const inNumber = /[0-9]/.test(out.slice(-1));
      const repl = !inNumber && lastNonWs !== '.' && !followedByParen(expr, j) ?
          visit(tok) :
          undefined;
      const emitted = repl ?? tok;
      out += emitted;
      lastNonWs = emitted[emitted.length - 1] ?? lastNonWs;
      i = j;
      continue;
    }
    out += c;
    if (!/\s/.test(c)) lastNonWs = c;
    i++;
  }
  return out;
}

// True if the next non-space/non-comment character at or after `from` is `(` --
// i.e. the token just read is a function name.
function followedByParen(expr: string, from: number): boolean {
  let k = from;
  while (k < expr.length) {
    if (/\s/.test(expr[k])) {
      k++;
      continue;
    }
    if ((expr[k] === '-' && expr[k + 1] === '-') || expr[k] === '#' ||
        (expr[k] === '/' && expr[k + 1] === '*')) {
      const end = scanSqlVerbatim(expr, k);
      if (end > k) {
        k = end;
        continue;
      }
    }
    break;
  }
  return expr[k] === '(';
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
export function columnReferences(expression: string, dialect: string):
    ReadonlyArray<SqlColumn>|undefined {
  const key = `${dialect.toUpperCase()}\0${expression}`;
  if (COLUMN_CACHE.has(key)) return COLUMN_CACHE.get(key);
  const cols = sqlColumns(expression, dialect);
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
    impliedDialect?: string|null): ReadonlyArray<SqlColumn>|undefined {
  if (dialect === 'ANSI_SQL' && impliedDialect === null) return undefined;
  if (dialect === 'ANSI_SQL' && impliedDialect) {
    return columnReferences(text, impliedDialect);
  }
  const cols = columnReferences(text, dialect);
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
    text: string, dialects: readonly string[]):
    {columns: SqlColumn[]; skipped: boolean}|undefined {
  if (dialects.some(d => !columnReferences(text, d))) return undefined;
  const tokens = sqlTokens(text, 'ANSI_SQL');
  if (!tokens) return undefined;
  // Each name in double quotes is read as a placeholder name, so the columns
  // it gives can be told apart.
  const chars = Array.from(text);
  const stem = unusedName(text, 'kcmd_quoted_');
  let read = '';
  let end = 0;
  tokens.filter(t => t.token_type === 'QUOTED_IDENTIFIER' &&
                    chars[t.span.start] === '"')
      .forEach((t, k) => {
        read += chars.slice(end, t.span.start).join('') + stem + k;
        end = t.span.end;
      });
  read += chars.slice(end).join('');
  const all = columnReferences(read, 'ANSI_SQL');
  if (!all) return undefined;
  const columns = all.filter(
      c => c.qualifier !== undefined && !c.qualifier.startsWith(stem) &&
          !c.name.startsWith(stem));
  return {columns, skipped: columns.length < all.length};
}

// The entities from `entityNames` that `columns` read, deduplicated in
// first-seen order. Matching is case-sensitive.
export function entitiesReached(
    columns: ReadonlyArray<SqlColumn>,
    entityNames: ReadonlyArray<string>|ReadonlySet<string>): string[] {
  const known =
      entityNames instanceof Set ? entityNames : new Set(entityNames);
  const reached: string[] = [];
  for (const c of columns) {
    if (c.qualifier && known.has(c.qualifier) &&
        !reached.includes(c.qualifier)) {
      reached.push(c.qualifier);
    }
  }
  return reached;
}

// The fields `columns` read on `entityName`, written `entityName.field`,
// deduplicated in first-seen order. Matching is case-sensitive.
export function fieldsReadOn(
    columns: ReadonlyArray<SqlColumn>, entityName: string):
    string[] {
  const fields: string[] = [];
  for (const c of columns) {
    if (c.qualifier === entityName && !fields.includes(c.name)) {
      fields.push(c.name);
    }
  }
  return fields;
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
export function measureAggregates(expression: string, dialect: string):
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
  const outside = sqlColumns(rest, dialect);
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
// when `possible` is empty. False when the SQL parser cannot read the text.
export function holdsSubquery(
    expression: string, dialect: string, impliedDialect?: string|null,
    possible: readonly string[] = []): boolean {
  if (dialect === 'ANSI_SQL' && impliedDialect === null) {
    return possible.length > 0 &&
        possible.every(d => holdsSubquery(expression, d));
  }
  const read = dialect === 'ANSI_SQL' && impliedDialect ? impliedDialect : dialect;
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
  return holds(sqlExpressionTree(expression, read) ??
               sqlExpressionTree(`(\n${expression}\n)`, read));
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
