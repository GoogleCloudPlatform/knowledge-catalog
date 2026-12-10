// The names a semantic model may give its parts. A name does not stay in the
// model file: it is joined into a Knowledge Catalog entry id, written into
// SQL and graph queries, used as a profile's filename and passed on a
// comma-separated flag. One pattern per kind keeps a name safe in all of them,
// so there is no list of forbidden characters to keep up to date.
//
// - A model, profile or deployment name may contain a hyphen, as in
//   `sales-analytics`: none of them appears in SQL or a graph query.
// - An entity, dataset, metric or relationship name appears in expressions,
//   the graph DDL and graph queries, so it may not. A 0.2.0.dev0 model calls an
//   entity a dataset.
// - A field name is a BigQuery column name, so it may begin with an underscore
//   and is capped shorter.
// The 500-character cap is a Knowledge Catalog limit.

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
  max: 500,
};
const FIELD: NameRule = {
  pattern: /^[A-Za-z_][A-Za-z0-9_]*$/,
  shown: '^[A-Za-z_][A-Za-z0-9_]{0,299}$',
  says: 'a letter or underscore, then letters, digits or underscores',
  max: 300,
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
// over the length limit is shown cut short, so the message stays readable.
export function nameProblem(kind: NameKind, name: string): string|undefined {
  const rule = RULES[kind];
  if (name.length > rule.max) {
    return `${LABEL[kind]} name '${
        Array.from(name).slice(0, 40).join('')}...' is ${
        name.length} characters long; names may be at most ${
        rule.max} characters.`;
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

// Names a model declares, such as its entity names or the field names of one
// entity. declaredName searches a list of four names or fewer directly. It
// reads a longer list, or a set, into a lookup the first time it meets it,
// and again whenever its size has changed. A change in place that keeps the
// size is not supported.
export type DeclaredNames = ReadonlySet<string>|ReadonlyArray<string>;

// A collection of declared names, read for lookup.
interface NameLookup {
  // The collection's size when it was read.
  size: number;
  exact: ReadonlySet<string>;
  // Each name by its spelling in ASCII lower case.
  byLower: ReadonlyMap<string, string>;
}

const LOOKUPS = new WeakMap<DeclaredNames, NameLookup>();

// A list this short is searched name by name. A longer one is read into a
// lookup once.
const SHORT_LIST = 4;

// The lookup of `declared`. A collection whose size has changed is read again.
function lookupOf(declared: DeclaredNames): NameLookup {
  const size = 'size' in declared ? declared.size : declared.length;
  const known = LOOKUPS.get(declared);
  if (known?.size === size) return known;
  const byLower = new Map<string, string>();
  for (const name of declared) {
    const lower = lowerAscii(name);
    if (!byLower.has(lower)) byLower.set(lower, name);
  }
  const lookup: NameLookup = {
    size,
    exact: 'has' in declared ? declared : new Set(declared),
    byLower,
  };
  LOOKUPS.set(declared, lookup);
  return lookup;
}

// The name in `declared` that `written` names, or undefined when it names
// none. `written` is a name as an expression writes it, such as `ORDERS` in
// `ORDERS.amount`. A name without quotes names a declared name in any ASCII
// letter case, as Apache Ossie 0.3.0.dev0 reads it. A quoted name names only
// the declared name it spells. A model's entity names are unique ignoring
// case, and so are the field names of one entity, so at most one name matches.
export function declaredName(
    written: string, quoted: boolean|undefined,
    declared: DeclaredNames): string|undefined {
  if (Array.isArray(declared) && declared.length <= SHORT_LIST) {
    if (declared.includes(written)) return written;
    if (quoted) return undefined;
    const lower = lowerAscii(written);
    return declared.find(name => lowerAscii(name) === lower);
  }
  const {exact, byLower} = lookupOf(declared);
  if (exact.has(written)) return written;
  return quoted ? undefined : byLower.get(lowerAscii(written));
}

const NAMES =
    new WeakMap<ReadonlyArray<{name: string}>, ReadonlyArray<string>>();

// The names of `items`, such as an entity's fields, listed once for each list.
// A list whose length changes is listed again, as when a field is appended. A
// change in place that keeps its length is not supported.
export function namesOf(items: ReadonlyArray<{name: string}>):
    ReadonlyArray<string> {
  const known = NAMES.get(items);
  if (known?.length === items.length) return known;
  const names = items.map(item => item.name);
  NAMES.set(items, names);
  return names;
}

// A column a message names: its qualifier, if any, its name, whether quotes
// wrap the qualifier, and its reference as written (see SqlColumn).
interface NamedColumn {
  qualifier?: string;
  name: string;
  quotedQualifier?: true;
  written?: string;
}

// The sentence saying that `col`'s qualifier misses an entity of
// `entityNames` only by letter case, or undefined when it does not. Only a
// quoted qualifier can miss so, since a quoted name names only the declared
// name it spells (see declaredName). `word` is what the sentence calls an
// entity, as entityWord gives it. The sentence shows the reference as
// referenceAsWritten gives it.
export function qualifierCaseMiss(
    col: NamedColumn, entityNames: DeclaredNames,
    word: 'entity'|'dataset'): string|undefined {
  const q = col.qualifier;
  if (q === undefined || !col.quotedQualifier ||
      declaredName(q, true, entityNames) !== undefined) {
    return undefined;
  }
  const entity = declaredName(q, false, entityNames);
  return entity &&
      `'${referenceAsWritten({...col, qualifier: q})}' quotes qualifier '${
          q}', which differs in case from ${word} '${entity}'`;
}

// The error for a reference whose qualifier misses one of `entityNames` only
// by letter case (see qualifierCaseMiss), or undefined. `where` names the
// field or metric, and `word` is what the message calls an entity, as
// entityWord gives it.
export function qualifierCaseError(
    where: string, col: NamedColumn, entityNames: DeclaredNames,
    word: 'entity'|'dataset' = 'entity'): string|undefined {
  const miss = qualifierCaseMiss(col, entityNames, word);
  return miss &&
      `${where}: ${miss}; a quoted name matches only in its own letter case.`;
}

// How a message shows a column's reference. It is the column's `written`
// form, in the text's own quotes, when the column has one. Otherwise it is
// the qualifier and the name without quotes.
export function referenceAsWritten(
    col: {qualifier: string; name: string; written?: string}): string {
  return col.written ?? `${col.qualifier}.${col.name}`;
}
