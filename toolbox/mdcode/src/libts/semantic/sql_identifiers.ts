// Quoting for GoogleSQL identifiers emitted into generated graph DDL, plus
// dialect-aware SQL action statement scanners (`referencedParameters` and
// `leadingDmlVerb`).
//
// The graph generator (./graph_ddl) lowers logical names -- entity and
// relationship labels, property names, key columns -- into identifier
// positions of a `CREATE OR REPLACE PROPERTY GRAPH` statement. A name that is a
// GoogleSQL RESERVED KEYWORD (e.g. an entity named `Order`) is a valid model
// name but, emitted bare as `... AS Order`, makes the DDL a syntax error
// ("Unexpected keyword ORDER"). Backticking it (`... AS `Order``) is always
// safe, so these helpers quote a name exactly when it would otherwise be
// misread. Both BigQuery and Spanner Graph share the GoogleSQL grammar, so one
// reserved set serves both.

// The GoogleSQL reserved keywords. A reserved keyword may not appear as an
// identifier unless quoted. Non-reserved keywords are deliberately absent: they
// are legal bare identifiers, so quoting them would churn existing output for no
// reason. That absence extends to the graph-DDL CONTEXTUAL keywords (KEY, VALUE,
// SOURCE, DESTINATION, LABEL, NODE, EDGE, PROPERTIES, MEASURE): they are
// keywords only inside a CREATE PROPERTY GRAPH clause, and BigQuery accepts them
// bare in every identifier position -- alias, property, KEY/SOURCE
// KEY/DESTINATION KEY column, and REFERENCES label (verified live 2026-08-30).
// Kept uppercase; lookups uppercase first.
//
// Source of truth: the GoogleSQL reserved-keyword lists published for BigQuery
// and Spanner (their lexical-structure docs). This set is their UNION so one
// table serves both engines: the two lists differ only in QUALIFY (BigQuery
// reserves it; Spanner does not, and over-quoting it on Spanner is harmless),
// and both reserve GRAPH_TABLE. NOTE: the @polyglot-sql/sdk transpiler is
// deliberately NOT the oracle -- its reserved set diverges from BigQuery's in
// both directions (misses EXTRACT, over-quotes user/view/column), so delegating
// would emit incorrect DDL. See sql_identifiers.test.ts.
const RESERVED_KEYWORDS = new Set<string>([
  'ALL',
  'AND',
  'ANY',
  'ARRAY',
  'AS',
  'ASC',
  'ASSERT_ROWS_MODIFIED',
  'AT',
  'BETWEEN',
  'BY',
  'CASE',
  'CAST',
  'COLLATE',
  'CONTAINS',
  'CREATE',
  'CROSS',
  'CUBE',
  'CURRENT',
  'DEFAULT',
  'DEFINE',
  'DESC',
  'DISTINCT',
  'ELSE',
  'END',
  'ENUM',
  'ESCAPE',
  'EXCEPT',
  'EXCLUDE',
  'EXISTS',
  'EXTRACT',
  'FALSE',
  'FETCH',
  'FOLLOWING',
  'FOR',
  'FROM',
  'FULL',
  'GRAPH_TABLE',
  'GROUP',
  'GROUPING',
  'GROUPS',
  'HASH',
  'HAVING',
  'IF',
  'IGNORE',
  'IN',
  'INNER',
  'INTERSECT',
  'INTERVAL',
  'INTO',
  'IS',
  'JOIN',
  'LATERAL',
  'LEFT',
  'LIKE',
  'LIMIT',
  'LOOKUP',
  'MERGE',
  'NATURAL',
  'NEW',
  'NO',
  'NOT',
  'NULL',
  'NULLS',
  'OF',
  'ON',
  'OR',
  'ORDER',
  'OUTER',
  'OVER',
  'PARTITION',
  'PRECEDING',
  'PROTO',
  'QUALIFY',
  'RANGE',
  'RECURSIVE',
  'RESPECT',
  'RIGHT',
  'ROLLUP',
  'ROWS',
  'SELECT',
  'SET',
  'SOME',
  'STRUCT',
  'TABLESAMPLE',
  'THEN',
  'TO',
  'TREAT',
  'TRUE',
  'UNBOUNDED',
  'UNION',
  'UNNEST',
  'USING',
  'WHEN',
  'WHERE',
  'WINDOW',
  'WITH',
  'WITHIN',
]);

// A bare (unquoted) GoogleSQL identifier: a letter or underscore followed by
// letters, digits, or underscores. Anything else (a hyphen, a dot, a leading
// digit) must be quoted to appear as an identifier.
export function isSimpleIdentifier(s: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(s);
}

// Whether `name` is a GoogleSQL reserved keyword (case-insensitive), and so
// cannot appear as a bare identifier.
export function isReservedKeyword(name: string): boolean {
  return RESERVED_KEYWORDS.has(name.toUpperCase());
}

// `name` in backticks, with each backslash and backtick in it escaped, as
// BigQuery and Spanner read a quoted name.
export function backtick(name: string): string {
  return `\`${name.replace(/[\\`]/g, '\\$&')}\``;
}

const GOOGLE_SQL_SIMPLE_ESCAPES: Record<string, string> = {
  a: '\x07',
  b: '\x08',
  f: '\x0c',
  n: '\x0a',
  r: '\x0d',
  t: '\x09',
  v: '\x0b',
  '\\': '\\',
  '?': '?',
  '\'': '\'',
  '"': '"',
  '`': '`',
};

// Decodes a single GoogleSQL backtick-quoted identifier token following
// GoogleSQL escape rules (simple escapes, 3-digit octal \000-\377, 2-digit hex
// \xhh/\Xhh, 4-digit \uhhhh, and 8-digit \Uhhhhhhhh). Returns undefined for an
// empty token, raw line breaks, an unescaped backtick, or an invalid escape.
export function decodeGoogleSqlQuotedIdentifier(
    token: string): string|undefined {
  if (token.length < 3 || !token.startsWith('`') || !token.endsWith('`') ||
      /[\r\n]/.test(token)) {
    return undefined;
  }
  let out = '';
  const end = token.length - 1;
  for (let i = 1; i < end; i++) {
    const c = token[i];
    if (c === '`') return undefined;
    if (c !== '\\') {
      out += c;
      continue;
    }
    if (i + 1 >= end) return undefined;
    const next = token[++i];
    const simple = GOOGLE_SQL_SIMPLE_ESCAPES[next];
    if (simple !== undefined) {
      out += simple;
      continue;
    }
    if (next >= '0' && next <= '3') {
      const oct = token.slice(i, i + 3);
      if (i + 3 > end || !/^[0-3][0-7]{2}$/.test(oct)) return undefined;
      out += String.fromCodePoint(parseInt(oct, 8));
      i += 2;
      continue;
    }
    if (next === 'x' || next === 'X') {
      const hex = token.slice(i + 1, i + 3);
      if (i + 3 > end || !/^[0-9a-fA-F]{2}$/.test(hex)) return undefined;
      out += String.fromCodePoint(parseInt(hex, 16));
      i += 2;
      continue;
    }
    if (next === 'u' || next === 'U') {
      const len = next === 'u' ? 4 : 8;
      const hex = token.slice(i + 1, i + 1 + len);
      if (i + 1 + len > end || !/^[0-9a-fA-F]+$/.test(hex)) return undefined;
      const cp = parseInt(hex, 16);
      if (cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) return undefined;
      out += String.fromCodePoint(cp);
      i += len;
      continue;
    }
    return undefined;
  }
  return out.length ? out : undefined;
}

// Quotes a name that would otherwise be MISREAD as a bare identifier: a simple
// identifier is left bare unless it is a reserved keyword; anything non-simple
// (a hyphen, a dot, a leading digit) is backticked. Use for a full identifier
// token -- a table or graph name.
export function quoteIdentifier(name: string): string {
  if (isSimpleIdentifier(name)) {
    return isReservedKeyword(name) ? backtick(name) : name;
  }
  return backtick(name);
}

// Quotes ONLY a simple identifier that collides with a reserved keyword, and
// passes everything else through unchanged. Use at identifier positions whose
// input is expected to be a simple name already (an alias, a label reference, a
// key column): a non-simple value there is a separate error the generators
// detect and warn about, so this must not rewrite it. A non-reserved name is
// returned byte-for-byte, so existing output is unaffected.
export function quoteIfReserved(name: string): string {
  return isSimpleIdentifier(name) && isReservedKeyword(name) ? backtick(name) :
                                                               name;
}

// The reserved keywords that are values. SQL that is one of them alone, such as
// a field bound to `TRUE`, is that value, not a column of that name.
const VALUE_KEYWORDS = new Set<string>(['TRUE', 'FALSE', 'NULL']);

// GoogleSQL unquoted identifiers that parse as zero-argument datetime calls in
// expression positions. Backtick-quoted forms are column references.
export const NILADIC_DATETIME: ReadonlySet<string> = new Set(
    ['CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_DATETIME', 'CURRENT_TIMESTAMP']);

// Quotes SQL that is a lone reserved keyword, which a field binding reads as
// the column of that name, as in `order`. TRUE, FALSE and NULL stay bare, since
// both engines read a backticked word as a column name. Use on the SQL a field
// binds to, where quoteIfReserved would turn such a value into a column.
export function quoteColumnIfReserved(sql: string): string {
  return VALUE_KEYWORDS.has(sql.toUpperCase()) ? sql : quoteIfReserved(sql);
}


const DOLLAR_QUOTE_TAG =
    /\$(?:[A-Za-z_\x80-\uffff][A-Za-z0-9_\x80-\uffff]*)?\$/y;
const QUOTE_CONTINUE =
    /^[ \t\f]*(?:--[^\n\r]*)?[\n\r](?:[ \t\n\r\f\v]|--[^\n\r]*[\n\r])*'/;

function endOfLineComment(text: string, from: number): number {
  let i = from;
  while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++;
  return i;
}

function endOfBlockComment(
    text: string, from: number, nested: boolean): number {
  if (!nested) {
    const end = text.indexOf('*/', from + 2);
    return end < 0 ? text.length : end + 2;
  }
  let depth = 1;
  let i = from + 2;
  while (i < text.length && depth > 0) {
    if (text[i] === '/' && text[i + 1] === '*') {
      depth++;
      i += 2;
    } else if (text[i] === '*' && text[i + 1] === '/') {
      depth--;
      i += 2;
    } else {
      i++;
    }
  }
  return i;
}

function endOfQuoted(
    text: string, from: number, backslashEscapes: boolean,
    doubledQuotes: boolean): number {
  const quote = text[from];
  for (let i = from + 1; i < text.length; i++) {
    if (backslashEscapes && text[i] === '\\') {
      i++;
    } else if (text[i] === quote) {
      if (doubledQuotes && text[i + 1] === quote) {
        i++;
        continue;
      }
      return i + 1;
    }
  }
  return text.length;
}

function endOfTripleQuoted(text: string, from: number): number {
  const quote = text[from];
  for (let i = from + 3; i < text.length; i++) {
    if (text[i] === '\\') {
      i++;
    } else if (
        text[i] === quote && text[i + 1] === quote && text[i + 2] === quote) {
      return i + 3;
    }
  }
  return text.length;
}

// One dialect for each way a statement's comments and parameters are read:
// SPANNER for GoogleSQL, MYSQL for a dialect in which `#` starts a comment
// and a parameter's name follows the `@`, SQLSERVER for one in which `#`
// starts no comment, and POSTGRES for PostgreSQL.
export const SQL_CODE_DIALECTS =
    ['SPANNER', 'MYSQL', 'SQLSERVER', 'POSTGRES'] as const;

// Whether a statement in `dialect` is read as PostgreSQL. Any other is read as
// GoogleSQL.
function readsPostgres(dialect?: string|null): boolean {
  return dialect === 'POSTGRES' || dialect === 'ALLOYDB';
}

// The dialects in which `#` starts a comment that runs to the end of the
// line: BigQuery, GoogleSQL Spanner and MySQL. PostgreSQL and AlloyDB read `#`
// as an operator, SQL Server as the start of a temporary table's name, and
// Snowflake and Databricks start no comment with it.
const HASH_COMMENT_DIALECTS = new Set(['BIGQUERY', 'SPANNER', 'MYSQL']);

// Whether `#` starts a comment in `dialect`. A statement given no dialect is
// read as GoogleSQL, where it does.
export function hashStartsComment(dialect?: string|null): boolean {
  return !dialect || HASH_COMMENT_DIALECTS.has(dialect);
}

// Whether `dialect` reads parameters as GoogleSQL does, as BigQuery and
// GoogleSQL Spanner do: `@ name` and `` @`name` `` are the parameter `name`,
// and names match without regard to case. A statement given no dialect is
// read as GoogleSQL. Every other dialect reads a name only right after the
// `@`, and matches it exactly.
function readsGoogleSqlParameters(dialect?: string|null): boolean {
  return !dialect || dialect === 'BIGQUERY' || dialect === 'SPANNER';
}

// `text` with each comment and each quoted string or identifier replaced by a
// space, read as GoogleSQL by default or as PostgreSQL when `dialect` is
// `POSTGRES` or `ALLOYDB`. `#` starts a comment where hashStartsComment says
// so. With `quotedNames`, a GoogleSQL identifier quoted in backticks is kept,
// and each quoted string is replaced by `''`, so an `@` before a string reads
// no name after it.
function sqlCode(
    text: string, dialect?: string|null, quotedNames = false): string {
  const postgres = readsPostgres(dialect);
  const hashComments = hashStartsComment(dialect);
  const identCont =
      postgres ? /[A-Za-z0-9_$\x80-\uffff]/ : /[A-Za-z0-9_\x80-\uffff]/;
  let out = '';
  let start = 0;
  const skip = (from: number, to: number, by = ' '): number => {
    out += `${text.slice(start, from)}${by}`;
    start = to;
    return to - 1;
  };
  const string = quotedNames ? "''" : ' ';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '-' && text[i + 1] === '-') {
      i = skip(i, endOfLineComment(text, i + 2));
    } else if (hashComments && c === '#') {
      i = skip(i, endOfLineComment(text, i + 1));
    } else if (c === '/' && text[i + 1] === '*') {
      i = skip(i, endOfBlockComment(text, i, postgres));
    } else if (
        !postgres && (c === '\'' || c === '"') && text[i + 1] === c &&
        text[i + 2] === c) {
      i = skip(i, endOfTripleQuoted(text, i), string);
    } else if (c === '\'' || c === '"') {
      i = skip(i, endOfQuoted(text, i, !postgres, postgres), string);
    } else if (!postgres && c === '`') {
      const end = endOfQuoted(text, i, true, false);
      i = quotedNames ? end - 1 : skip(i, end);
    } else if (postgres && c === '$') {
      DOLLAR_QUOTE_TAG.lastIndex = i;
      const m = DOLLAR_QUOTE_TAG.exec(text);
      if (m) {
        const end = text.indexOf(m[0], i + m[0].length);
        i = skip(i, end < 0 ? text.length : end + m[0].length);
      }
    } else if (/[A-Za-z_\x80-\uffff]/.test(c)) {
      let j = i + 1;
      while (j < text.length && identCont.test(text[j])) j++;
      if (postgres && j === i + 1 && (c === 'e' || c === 'E') &&
          text[j] === '\'') {
        let end = endOfQuoted(text, j, true, true);
        // A string continued on a later line keeps E's backslash escapes.
        for (let m; (m = QUOTE_CONTINUE.exec(text.slice(end)));) {
          end = endOfQuoted(text, end + m[0].length - 1, true, true);
        }
        i = skip(i, end);
      } else {
        i = j - 1;
      }
    }
  }
  return start === 0 ? text : out + text.slice(start);
}

// A GoogleSQL parameter: `@`, any spaces or comments, and a name, which may be
// quoted in backticks. An identifier quoted elsewhere is matched whole, so an
// `@` inside it is not read.
const GOOGLE_SQL_PARAMETER =
    /`(?:[^`\\]|\\.)*`?|@@+|@\s*(?:([A-Za-z_]\w*)|`((?:[^`\\]|\\.)*)`)/g;
// Any other dialect's parameter: `@` and a name, with nothing between them.
const PLAIN_PARAMETER = /@@+|@([A-Za-z_]\w*)/g;

// The distinct `@name` references in a SQL statement, ignoring comments and
// quoted strings or identifiers so prose or a literal containing an '@' is not
// read as a binding. `#` starts a line comment where hashStartsComment says
// so, and is an operator such as `#>` or `#-` on PostgreSQL. BigQuery and
// Spanner also read `@ name` and `` @`name` `` as the parameter `name` (see
// readsGoogleSqlParameters). Used to check that every parameter a statement
// reads is one the caller will bind, and to bind only the parameters a
// statement actually reads.
export function referencedParameters(
    text: string, dialect?: string|null): string[] {
  const googleSql = readsGoogleSqlParameters(dialect);
  const names = new Set<string>();
  for (const m of sqlCode(text, dialect, googleSql)
           .matchAll(googleSql ? GOOGLE_SQL_PARAMETER : PLAIN_PARAMETER)) {
    const name = m[1] ??
        (m[2] !== undefined ?
             (decodeGoogleSqlQuotedIdentifier(`\`${m[2]}\``) ?? m[2]) :
             undefined);
    if (name) names.add(name);
  }
  return [...names];
}

// The parameter of `declared` that `@name` binds in `dialect`, or undefined
// when none does. BigQuery and Spanner match parameter names without regard
// to case, so a name binds the parameter written the same way, or else the
// one parameter written in another case. Every other dialect matches them
// exactly (see readsGoogleSqlParameters).
export function boundParameter(
    name: string, declared: readonly string[],
    dialect?: string|null): string|undefined {
  if (declared.includes(name)) return name;
  if (!readsGoogleSqlParameters(dialect)) return undefined;
  const same = declared.filter(d => d.toLowerCase() === name.toLowerCase());
  return same.length === 1 ? same[0] : undefined;
}


// The DML verb a statement leads with, or '' when none can be read.
//
// Reading the first six characters is not enough: a statement opening with a
// `--` comment, or with a `WITH` clause ahead of its UPDATE, reports a verb
// that is not the statement's. So this walks `sqlCode(sql, dialect)` instead,
// skipping comments, quoted strings or identifiers, and anything nested in
// parentheses, and returns the first DML keyword left standing at the top
// level. For `WITH x AS (SELECT ...) UPDATE ...` that is the UPDATE, because
// the CTE body is inside parentheses; for `UPDATE t SET note = 'DELETE'` it is
// the UPDATE, because the literal is not read as a keyword.
//
// `#` is skipped as a line comment alongside `--` where hashStartsComment says
// it starts one, and stays an operator elsewhere, such as `#>` or `#>>` in a
// leading CTE on PostgreSQL.
//
// It lives here, rather than beside the one caller that refuses a zero-row
// write, because validation reads the same statements to decide what a model
// may PUBLISH. Two readers meant the library accepted an authored `sql`
// executor -- a leading comment, a CTE -- that `kcmd push` and `kcmd action
// run` then refused before the runtime ever saw it. The verb SET stays wider
// than what an executor may declare: MERGE is read so a caller can be told a
// MERGE matched nothing, and rejected at publish time by SQL_EXECUTOR_VERBS,
// which does not list it.
//
// WHAT A MISREAD COSTS runs one way only, and it is worth knowing which. Since
// noRowMatched refuses everything except a recognized INSERT, failing to read a
// verb cannot hide a write that did nothing -- it can only refuse one that was
// fine. The expensive direction is therefore a real INSERT this misses, and the
// cheap direction is anything else it cannot parse. That is deliberate: a false
// refusal is a failed run someone looks at, and a missed refusal is a caller
// told its write landed when it did not.
//
// This is a scanner, not a parser, and the repo does bundle a real one
// (`@polyglot-sql/sdk`, used by transpile.ts and sql_identifiers.ts). It is not
// used here because it has no Spanner dialect and action DML targets Spanner
// and AlloyDB, so it would have to parse Spanner statements as something else
// and would reject valid ones. Given which direction a misread now falls, a
// scanner that recognizes a leading INSERT is enough; if that stops being true,
// the parser is the thing to reach for rather than more cases here.
export function leadingDmlVerb(sql: string, dialect?: string|null): string {
  const verbs = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE']);
  const code = sqlCode(sql, dialect);
  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === '(') {
      depth++;
    } else if (c === ')') {
      if (depth > 0) depth--;
    } else if (depth === 0 && /[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < code.length && /[A-Za-z0-9_]/.test(code[j])) j++;
      const word = code.slice(i, j).toUpperCase();
      if (verbs.has(word)) return word;
      i = j - 1;
    }
  }
  return '';
}

// Public Spanner GoogleSQL built-in functions marked VOLATILE, which Spanner
// refuses inside CREATE PROPERTY GRAPH property expressions.
const SPANNER_VOLATILE_FUNCTIONS = new Set<string>([
  'RAND',
  'GENERATE_UUID',
  'NEW_UUID',
  'GET_NEXT_SEQUENCE_VALUE',
  'GET_INTERNAL_SEQUENCE_STATE',
  'GET_TABLE_COLUMN_IDENTITY_STATE',
  'ML_PREDICT_ROW',
  'SPELL_CORRECT',
  'SNIPPET',
  'TOKENIZE_FULLTEXT',
  'TOKENIZE_SUBSTRING',
  'KEYS.NEW_KEYSET',
  'KEYS.ROTATE_KEYSET',
  'KEYS.NEW_WRAPPED_KEYSET',
  'KEYS.ROTATE_WRAPPED_KEYSET',
  'KEYS.REWRAP_KEYSET',
  'AEAD.ENCRYPT',
  'AEAD.ENVELOPE_ENCRYPT',
  'AI.CLASSIFY',
  'AI.EMBED_ARRAY',
  'AI.GENERATE',
  'AI.IF',
  'AI.SCORE',
  'OBJ.FETCH_METADATA',
]);

// Returns the canonical uppercase name of the first Spanner GoogleSQL volatile
// built-in function called in `expr`, stripping any optional leading `SAFE.`
// prefix and decoding backtick-quoted identifiers. Ignores string literals,
// comments, and bare column names not followed by `(`.
export function spannerVolatileFunction(expr: string): string|undefined {
  const code = sqlCode(expr, 'SPANNER', true);
  const tokenRe =
      /`(?:[^`\\]|\\.)*`|[A-Za-z_][A-Za-z0-9_]*|[0-9]+(?:\.[0-9]*)?|\S/g;
  const chain: string[] = [];
  let expectIdent = true;
  for (const m of code.matchAll(tokenRe)) {
    const tok = m[0];
    if (tok === '(') {
      if (chain.length > 0 && !expectIdent) {
        const parts =
            chain.length > 1 && chain[0] === 'SAFE' ? chain.slice(1) : chain;
        const name = parts.join('.');
        if (SPANNER_VOLATILE_FUNCTIONS.has(name)) return name;
      }
      chain.length = 0;
      expectIdent = true;
    } else if (tok === '.') {
      if (chain.length > 0 && !expectIdent) {
        expectIdent = true;
      } else {
        chain.length = 0;
        expectIdent = true;
      }
    } else if (tok.startsWith('`') || /^[A-Za-z_]/.test(tok)) {
      const decoded =
          tok.startsWith('`') ? decodeGoogleSqlQuotedIdentifier(tok) : tok;
      if (!expectIdent) chain.length = 0;
      if (decoded !== undefined && !decoded.includes('.')) {
        chain.push(decoded.toUpperCase());
        expectIdent = false;
      } else {
        chain.length = 0;
        expectIdent = true;
      }
    } else {
      chain.length = 0;
      expectIdent = true;
    }
  }
  return undefined;
}
