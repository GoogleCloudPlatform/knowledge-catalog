// The names a semantic model may give its parts. A name does not stay in the
// model file: it is joined into a Knowledge Catalog entry id, written into
// SQL and graph queries, used as a profile's filename and passed on a
// comma-separated flag. One pattern per kind keeps a name safe in all of them,
// so there is no list of forbidden characters to keep up to date.
//
// - A model, profile or deployment name may contain a hyphen, as in
//   `sales-analytics`: none of them appears in SQL or a graph query.
// - An entity, dataset, metric or relationship name appears in expressions,
//   the graph DDL and graph queries, so it may not. A vanilla model calls an
//   entity a dataset.
// - A field name is a BigQuery column name, so it may begin with an underscore.
// The 500-character cap is a Knowledge Catalog limit. An entity, dataset,
// metric, relationship or field name takes at most 128 characters, the
// identifier limit of Apache Ossie's expression language.

import {OSSIE_RESERVED} from './ossie_parser';

export type NameKind = 'model'|'profile'|'deployment'|'entity'|'dataset'|
    'metric'|'relationship'|'field';

interface NameRule {
  pattern: RegExp;
  // The pattern as the message shows it.
  shown: string;
  // What the pattern allows, in words.
  says: string;
  max: number;
}

// The most characters Apache Ossie's expression language allows in an
// identifier: names "follow ANSI SQL naming, with the size limitation of 128
// characters".
export const OSSIE_NAME_MAX = 128;

const WITH_HYPHEN: NameRule = {
  pattern: /^[A-Za-z][A-Za-z0-9_-]*$/,
  shown: '^[A-Za-z][A-Za-z0-9_-]*$',
  says: 'a letter, then letters, digits, underscores or hyphens',
  max: 500,
};
const IN_SQL: NameRule = {
  pattern: /^[A-Za-z][A-Za-z0-9_]*$/,
  shown: '^[A-Za-z][A-Za-z0-9_]*$',
  says: 'a letter, then letters, digits or underscores',
  max: OSSIE_NAME_MAX,
};
const FIELD: NameRule = {
  pattern: /^[A-Za-z_][A-Za-z0-9_]*$/,
  shown: `^[A-Za-z_][A-Za-z0-9_]{0,${OSSIE_NAME_MAX - 1}}$`,
  says: 'a letter or underscore, then letters, digits or underscores',
  max: OSSIE_NAME_MAX,
};

const RULES: Record<NameKind, NameRule> = {
  model: WITH_HYPHEN,
  profile: WITH_HYPHEN,
  deployment: WITH_HYPHEN,
  entity: IN_SQL,
  dataset: IN_SQL,
  metric: IN_SQL,
  relationship: IN_SQL,
  field: FIELD,
};

const LABEL: Record<NameKind, string> = {
  model: 'Model',
  profile: 'Profile',
  deployment: 'Deployment',
  entity: 'Entity',
  dataset: 'Dataset',
  metric: 'Metric',
  relationship: 'Relationship',
  field: 'Field',
};

// Why `name` is not a valid name for a `kind`, or undefined when it is. A name
// over the length limit is shown cut short so the message stays readable.
export function nameProblem(
    kind: NameKind, name: string, _version?: string): string|undefined {
  const rule = RULES[kind];
  if (name.length > rule.max) {
    return `${LABEL[kind]} name '${
        Array.from(name).slice(0, 40).join('')}...' is ${
        name.length} characters long; names may be at most ${rule.max} characters.`;
  }
  if (!rule.pattern.test(name)) {
    return `${LABEL[kind]} name '${name}' is not valid; names must match ${
        rule.shown}: ${rule.says}.`;
  }
  return undefined;
}

// The most characters a description stored as a Knowledge Catalog entry's
// description may have: the model's, an entity's, a metric's and a
// relationship's.
export const MAX_ENTRY_DESCRIPTION = 2000;

/** Maximum UTF-8 byte length of a single path component on POSIX filesystems. */
export const MAX_FILENAME_BYTES = 255;

function shortenName(name: string): string {
  const chars = Array.from(name);
  return chars.length <= 40 ? name : `${chars.slice(0, 40).join('')}...`;
}

function shortenSegment(segment: string): string {
  const chars = Array.from(segment);
  return chars.length <= 60 ?
      segment :
      `${chars.slice(0, 30).join('')}...${chars.slice(-20).join('')}`;
}

/**
 * Returns the first path component of `filePath` whose UTF-8 byte length
 * exceeds `MAX_FILENAME_BYTES`, with its byte length, or undefined.
 */
export function overlongPathComponent(
    filePath: string): {segment: string; bytes: number}|undefined {
  for (const segment of filePath.split(/[\\/]/)) {
    const bytes = Buffer.byteLength(segment, 'utf8');
    if (bytes > MAX_FILENAME_BYTES) return {segment, bytes};
  }
  return undefined;
}

/**
 * Returns an error when any path component of `filePath` exceeds
 * `MAX_FILENAME_BYTES` UTF-8 bytes, or undefined when every component fits.
 */
export function overlongFileNameError(
    model: string, filePath: string, document?: string,
    pathKind: 'reconstructed'|'output' = 'reconstructed'): string|undefined {
  const over = overlongPathComponent(filePath);
  if (!over) return undefined;
  const at = document ?
      `model '${shortenName(model)}' (${shortenName(document)})` :
      `model '${shortenName(model)}'`;
  const shownSegment = shortenSegment(over.segment);
  const what = filePath === over.segment ?
      `${pathKind} filename '${shownSegment}'` :
      `filename component '${shownSegment}' of ${pathKind} path '${
          filePath.split(/[\\/]/).map(shortenSegment).join('/')}'`;
  return `${at}: ${what} is ${over.bytes} UTF-8 bytes long; ` +
      `each filename component may be at most ${MAX_FILENAME_BYTES} bytes.`;
}

// BigQuery's limits on the OPTIONS of a graph label or property.
export const MAX_BIGQUERY_DESCRIPTION = 1024;
export const MAX_BIGQUERY_EXTENSION_VALUE = 1024;
export const MAX_BIGQUERY_SYNONYM_COUNT = 8;
export const MAX_BIGQUERY_SYNONYM_LENGTH = 300;

// `text` with its ASCII letters in lower case. PostgreSQL folds only these in
// a UTF-8 database. A name kcmd declares holds no other letters.
export function lowerAscii(text: string): string {
  return text.replace(/[A-Z]/g, c => c.toLowerCase());
}

// `text` with its ASCII letters in upper case, as Apache Ossie 0.3.0 compares
// a quoted name in OSSIE_SQL_2026 against an ASCII declared name.
export function upperAscii(text: string): string {
  return text.replace(/[a-z]/g, c => c.toUpperCase());
}

// Case-normal form of an Ossie regular identifier (SQL:2003 5.2 SR 24):
// replaces each Unicode lower-case (`Ll`) or title-case (`Lt`) letter with its
// Unicode upper-case mapping, leaving all other characters unchanged.
export function upperOssie(text: string): string {
  return text.replace(/[\p{Ll}\p{Lt}]/gu, c => c.toUpperCase());
}

// Ossie delimited/regular identifiers (OssieExpression.g4:253-254; SQL:2003 5.2).
const DELIMITED_OSSIE_IDENTIFIER = /^"([^"]|"")+"$/;
const REGULAR_OSSIE_IDENTIFIER = /^[\p{L}_][\p{L}\p{Mn}\p{Mc}\p{Nd}_$]*$/u;

// Unescaped body of a valid Ossie double-quoted identifier, or undefined.
export function unquoteOssieIdentifier(entry: string): string|undefined {
  return DELIMITED_OSSIE_IDENTIFIER.test(entry) ?
      entry.slice(1, -1).replace(/""/g, '"') :
      undefined;
}

// Whether `entry` matches Ossie's 0.3.0 unquoted IDENTIFIER.
export function isRegularOssieIdentifier(entry: string): boolean {
  return REGULAR_OSSIE_IDENTIFIER.test(entry);
}

// Normalized comparison key for a 0.3.0 key or join entry: ASCII lower case for
// Google flavor, or normalized Ossie identifier for vanilla (expression_language.md:105-108).
export function keyEntryIdentity(entry: string, vanilla = false): string {
  if (!vanilla) return lowerAscii(entry);
  const quoted = unquoteOssieIdentifier(entry);
  if (quoted !== undefined) return `v:${quoted}`;
  return REGULAR_OSSIE_IDENTIFIER.test(entry) ? `v:${upperOssie(entry)}` :
                                                `r:${entry}`;
}

// Formats `name` as one valid OSSIE_SQL_2026 identifier (bare when regular and
// not reserved, else double-quoted in upper case).
export function ossieIdentifier(name: string): string {
  return REGULAR_OSSIE_IDENTIFIER.test(name) &&
          !OSSIE_RESERVED.has(upperOssie(name)) ?
      name :
      `"${upperAscii(name).replace(/"/g, '""')}"`;
}

// Spellings that match `name` under Ossie 0.3.0 upper-case quoted matching.
export function upperQuotedSpellings(name: string): string {
  const id = ossieIdentifier(name);
  return id.startsWith('"') ?
      id :
      `${id} or "${upperAscii(name).replace(/"/g, '""')}"`;
}

/**
 * How a quoted identifier matches a declared name:
 * - `'exact'`: matches only the declared spelling (`ANSI_SQL` and
 *   non-GoogleSQL dialect entries).
 * - `'upper'`: matches only the ASCII upper-case spelling (`OSSIE_SQL_2026`
 *   `sql`).
 * - `'anyCase'`: matches in any ASCII letter case (`BIGQUERY` and `SPANNER`
 *   dialect entries).
 */
export type QuotedMatch = 'exact'|'upper'|'anyCase';

// The names a model declares in one namespace, such as its entity names or
// the field names of one entity, read once so that declaredName finds a name
// in constant time. It holds its own copy, so a later change to the names it
// was built from does not reach it: build it where the names are read, and
// again after they change. It lists its names in the order given, each once.
export class NameLookup implements Iterable<string> {
  private readonly exact: ReadonlySet<string>;
  // Each name by its spelling in ASCII lower case. Of two names equal ignoring
  // case, the first is kept.
  readonly byLower: ReadonlyMap<string, string>;

  constructor(names: Iterable<string>) {
    const exact = new Set<string>();
    const byLower = new Map<string, string>();
    for (const name of names) {
      exact.add(name);
      const lower = lowerAscii(name);
      if (!byLower.has(lower)) byLower.set(lower, name);
    }
    this.exact = exact;
    this.byLower = byLower;
  }

  // Whether `name` is one of the names, in its own case.
  has(name: string): boolean {
    return this.exact.has(name);
  }

  // How many names it holds.
  get size(): number {
    return this.exact.size;
  }

  // Each name, in the order given.
  [Symbol.iterator](): Iterator<string> {
    return this.exact[Symbol.iterator]();
  }
}

// Names a model declares, for declaredName: a lookup, or a list searched name
// by name, which suits a short list such as one entity's name.
export type DeclaredNames = NameLookup|ReadonlyArray<string>;

// The name in `declared` that `written` names, or undefined when it names
// none. `written` is a name as an expression writes it, such as `ORDERS` in
// `ORDERS.amount`. An unquoted name matches in ASCII letter case, or in
// Unicode case-normal form under `quotedMatch === 'upper'` (`OSSIE_SQL_2026`).
// A quoted name names only the declared name it spells (or its upper-case form
// under `'upper'`). A model's entity names are unique ignoring case, and so are
// the field names of one entity, so at most one name matches.
export function declaredName(
    written: string, quoted: boolean|undefined,
    declared: DeclaredNames,
    quotedMatch: QuotedMatch = 'exact'): string|undefined {
  if (!quoted || quotedMatch === 'anyCase') {
    // Under OSSIE_SQL_2026 (`quotedMatch === 'upper'`), unquoted identifiers
    // compare by Unicode case-normal form (SQL:2003 5.2 SR 24, 27).
    const key = !quoted && quotedMatch === 'upper' ?
        lowerAscii(upperOssie(written)) :
        lowerAscii(written);
    if (declared instanceof NameLookup) {
      return declared.has(written) ? written : declared.byLower.get(key);
    }
    if (declared.includes(written)) return written;
    return declared.find(name => lowerAscii(name) === key);
  }
  if (quotedMatch === 'upper') {
    const match = declared instanceof NameLookup ?
        declared.byLower.get(lowerAscii(written)) :
        declared.find(name => upperAscii(name) === written);
    return match !== undefined && upperAscii(match) === written ? match :
                                                                  undefined;
  }
  const has = declared instanceof NameLookup ? declared.has(written) :
                                               declared.includes(written);
  return has ? written : undefined;
}

// A column a message names: its qualifier, if any, its name, whether quotes
// wrap each, and its reference as written (see SqlColumn).
interface NamedColumn {
  qualifier?: string;
  name: string;
  quotedQualifier?: true;
  quotedName?: true;
  written?: string;
}

// The sentence saying that `part` misses a name of `declared` only by letter
// case, or undefined when it does not. `part` is the qualifier or the name of
// `col`, and whether the text quotes it. Only a quoted part can miss so, since
// a quoted name names only the declared name it spells (see declaredName).
// `role` is what the sentence calls the part, and `kind` what it calls a
// declared name. The sentence shows the reference as referenceAsWritten gives
// it.
function caseMiss(
    col: NamedColumn, part: {name?: string; quoted?: true},
    declared: DeclaredNames, role: string, kind: string,
    quotedMatch: QuotedMatch = 'exact'): string|undefined {
  const q = col.qualifier;
  const written = part.name;
  if (q === undefined || written === undefined || !part.quoted ||
      declaredName(written, true, declared, quotedMatch) !== undefined) {
    return undefined;
  }
  const name = declaredName(written, false, declared);
  if (!name) return undefined;
  if (quotedMatch === 'upper') {
    // The bare spelling reads the name in any letter case, unless Ossie
    // reserves the word, which then must stay quoted.
    const spellings = upperQuotedSpellings(name);
    return `'${referenceAsWritten({...col, qualifier: q})}' uses quoted ${
        role} '${written}'; in Ossie SQL, a quoted name matches ${kind} '${
        name}' only in upper case, so write ${spellings}`;
  }
  return `'${referenceAsWritten({...col, qualifier: q})}' uses ${role} '${
      written}', which differs in case from ${kind} '${name}'`;
}

// The sentence saying that `col`'s qualifier misses an entity of
// `entityNames` only by letter case, or undefined when it does not (see
// caseMiss). `word` is what the sentence calls an entity, as entityWord gives
// it.
export function qualifierCaseMiss(
    col: NamedColumn, entityNames: DeclaredNames,
    word: 'entity'|'dataset',
    quotedMatch: QuotedMatch = 'exact'): string|undefined {
  return caseMiss(
      col, {name: col.qualifier, quoted: col.quotedQualifier}, entityNames,
      'qualifier', word, quotedMatch);
}

// The error for a reference whose qualifier misses one of `entityNames` only
// by letter case (see qualifierCaseMiss), or undefined. `where` names the
// field or metric, and `word` is what the message calls an entity, as
// entityWord gives it.
export function qualifierCaseError(
    where: string, col: NamedColumn, entityNames: DeclaredNames,
    word: 'entity'|'dataset' = 'entity',
    quotedMatch: QuotedMatch = 'exact'): string|undefined {
  const miss = qualifierCaseMiss(col, entityNames, word, quotedMatch);
  return miss && `${where}: ${miss}.`;
}

// The errors for each reference among `columns` that reads `name` on entity
// `entity` in quotes, when the quoted name misses one of `fieldNames` only by
// letter case (see caseMiss). `fieldNames` are the entity's fields, and
// `where` names the field or metric. Each error is given once.
export function fieldCaseErrors(
    where: string, columns: ReadonlyArray<NamedColumn>, entity: string,
    name: string, fieldNames: DeclaredNames,
    quotedMatch: QuotedMatch = 'exact'): string[] {
  const errors = new Set<string>();
  for (const c of columns) {
    if (c.name !== name || c.qualifier === undefined ||
        declaredName(c.qualifier, c.quotedQualifier, [entity], quotedMatch) ===
            undefined) {
      continue;
    }
    const miss = caseMiss(
        c, {name: c.name, quoted: c.quotedName}, fieldNames, 'field name',
        'field', quotedMatch);
    if (miss) errors.add(`${where}: ${miss}.`);
  }
  return [...errors];
}

// How a message shows a column's reference. It is the column's `written`
// form, in the text's own quotes, when the column has one. Otherwise it is
// the qualifier and the name without quotes.
export function referenceAsWritten(
    col: {qualifier: string; name: string; written?: string}): string {
  return col.written ?? `${col.qualifier}.${col.name}`;
}
