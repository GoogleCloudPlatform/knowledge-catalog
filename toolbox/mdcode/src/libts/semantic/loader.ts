// Loads an open, vendor-neutral AI-first semantics format (YAML/JSON) into the
// Semantic Model IR (./ir).
//
// The format describes a semantic model as datasets (entities), foreign-key
// relationships, and model-level metrics, with entity-qualified SQL expressions
// (`Entity.column`) supplied per SQL dialect. This module reads the subset of
// that logical layer needed to normalize a model into the IR, so the rest of
// the toolbox (e.g. the BigQuery property-graph generator) can consume models
// authored in it. Fields outside the supported subset are accepted and ignored.
//

import * as yaml from 'yaml';
import * as z from 'zod';

import {deploymentTargetKey} from './deployment_target';
import {Action, ActionParameter, AffectedConcept, AiContext, ALLOWED_DIALECTS, ALLOWED_DIALECTS_0_3, CONCEPT_OPERATIONS, Constraint, CONSTRAINT_SEVERITIES, CustomExtension, DATA_TYPES, DataType, DialectExpression, Entity, Executor, Field, Flavor, isFieldBound, isOssie03Version, Metric, normalizeDataType, OSSIE_0_3_VERSION, ossie03Enabled, OSSIE_SQL, ProfileSpec, Relationship, SemanticModel, SqlDialect, VIOLATION_EFFECTS,} from './ir';
import {lowerAscii, NameKind, nameProblem, QuotedMatch} from './names';
import {DeclaredConcept, declaredConceptFields} from './resolve_inheritance';
import {DEFAULT_PROFILE, fieldsOnTables, importCommand, importHint, noTextFor, profileSpecOf, sourcesDialect, TableDialects, tableDialects, TranspileOutcomes} from './resolve_profiles';
import {columnsForSource, entitiesReached, entryQuotedMatch, withoutQualifier} from './sql_expr_utils';
import {holdsNoSql, holdsOssieSqlError, validateOssieSql, withoutComments} from './sql_parser';
import {doubleQuotedNames, hasDoubleQuotedColumn} from './transpile';
import {documentPairs, documentValue, mappingPairs, parseLeniently, resolved, YAML11_TIMESTAMP, YAML_OPTIONS, yamlErrorMessage} from './yaml_options';

export interface LoadOptions {
  dialect?: string;  // preferred expression dialect; default 'BIGQUERY'
  // Accept a purely logical model: do not require a `source` on each concrete
  // dataset. Set for a Knowledge-Catalog-only push, which governs the logical
  // model (meaning) and needs no physical binding. Graph legs
  // (BigQuery/Spanner) never set it -- a concrete dataset with no table cannot
  // back a graph. A field's `expression` is never required either way: a field
  // with none is unbound and the availability pass prunes it. The
  // abstract+source contradiction stays enforced regardless.
  bindingOptional?: boolean;
  // The dialects sourceDialects found before the load, keyed as
  // dialectLookupKey gives: each Cloud SQL and third-party table's, and each
  // Spanner database's. Without this map such a source implies no dialect, as
  // dialectOfSources describes.
  sourceDialects?: ReadonlyMap<string, string>;
  // Turns `parseSource`'s rejection of an unaccepted table source form into a
  // warning so a caller can load a document whose sources have not all been
  // repointed yet.
  warnUnacceptedSource?: boolean;
  // The caller rejects a field its own table cannot run, as push does for a
  // model file, so the load warns about it only on a table of the preferred
  // dialect, and on a Cloud SQL, Spanner or third-party table no lookup has
  // read, since the caller does not check that one.
  fieldTextChecked?: boolean;
  // The flavor whose words the load's messages use, when it is not the
  // document's own. A message uses the words of the file it points at. kcmd
  // import's messages point at the input file in strict mode, which writes
  // nothing on an error, and at the file it writes otherwise. The load sets
  // SemanticModel.messageFlavor on each model when this differs from the
  // document's version.
  messageFlavor?: FormatVersion;
  // Set when kcmd import checks what it writes for a file another product
  // wrote, unless it writes a GOOGLE block over that file. The load sets
  // SemanticModel.thirdPartyImport on each model.
  thirdPartyImport?: boolean;
  // Set to word the error for a version this kcmd does not read as "unknown
  // version '<v>'" in place of "version '<v>' is not supported by this kcmd".
  // kcmd import sets it for a file another product wrote, without `--input
  // first-party`.
  callVersionUnknown?: boolean;
  // The name push's messages give the document the load reads, by which
  // `transpileOutcomes` holds what the import the advice to add a BigQuery
  // text suggests gives for it. Defaults to the model's name.
  document?: string;
  // What the import the advice to add a BigQuery text suggests gives, which
  // the advice names when it would stop. Without it, the advice names the
  // command alone.
  transpileOutcomes?: TranspileOutcomes;
}

export interface LoadResult {
  models: SemanticModel[];
  warnings: string[];
}

// The error the loader throws for a mistake in a document it reads, and that
// code reading a profile throws for a mistake in a profile. A caller that
// reports such an error to the author catches this class only, so an internal
// bug still surfaces as one.
export class SemanticModelError extends Error {}

// Message texts the loader gives, shared with code that checks the same rules
// on a model already loaded. The texts that end in Problem leave out the
// relationship, so a caller can name it in its own way.
export const HALF_BOUND_JOIN_PROBLEM = `from_columns and to_columns must be ` +
    `given together (both bind the edge) or both omitted (a logical edge); ` +
    `one without the other is a half-bound join.`;

function halfBoundJoinMessage(relationship: string): string {
  return `relationship '${relationship}': ${HALF_BOUND_JOIN_PROBLEM}`;
}

export function joinLengthProblem(from: number, to: number): string {
  return `from_columns (${from}) and to_columns (${to}) have different ` +
      `lengths; the join keys are mismatched`;
}

export function joinLengthMessage(
    relationship: string, from: number, to: number): string {
  return `relationship '${relationship}': ${joinLengthProblem(from, to)}`;
}

// `word` is what the message calls an entity, as entityWord gives it.
export function undefinedEndpointProblem(
    side: 'from'|'to', entity: string, word: string): string {
  return `'${side}' ${word} '${entity}' is not defined in the model`;
}

function sourceRequiredMessage(entity: string): string {
  return `entity '${entity}': a non-abstract entity requires a ` +
      `source; set 'source', or mark it 'abstract: true' if it has no table`;
}

export const DEFAULT_DIALECT = 'BIGQUERY';
const FALLBACK_DIALECT = 'ANSI_SQL';
// The two Apache Ossie 0.2.0.dev0 format versions, which kcmd accepts with the
// 0.3 flag off (see ossie03Enabled). Every document MUST declare an accepted
// version at the top level (a missing or unrecognized `version` is a load
// error). The value selects which extension surface is legal:
//   - OSSIE_VERSION: vanilla Apache Ossie. kcmd's extensions ride ONLY in
//     Ossie's `custom_extensions` carrier; the native extension keys
//     (`entities` alias, `extends`, `abstract`, `deployments`, `actions`,
//     `constraints`) are not accepted.
//   - GOOGLE_VERSION: kcmd's extended profile. The native extension keys are
//     first-class. Ossie's `custom_extensions` carrier is accepted for
//     third-party vendors only; a GOOGLE block is rejected, since everything
//     it would carry is a native key here.
// Both parse into the same IR, so a downstream leg never sees the difference.
export const OSSIE_VERSION = '0.2.0.dev0';
export const GOOGLE_VERSION = '0.2.0.dev0/google';
// The sentence a load error adds for a file only `kcmd import` reads.
const IMPORT_ADVICE =
    `Run 'kcmd import <file> --flavor <ossie|google>' to convert it.`;
// `error`, a load error, without the sentence at its end that advises running
// `kcmd import` on the file: IMPORT_ADVICE, or the advice to complete bare
// table names (see parseSource).
export function withoutImportAdvice(error: string): string {
  return error.replace(
      /\s+(?:Run|Or run) 'kcmd import <file>[^']*' to [^'\n]*$/, '');
}
// How the author of a vanilla document of `version` declares deployments: in
// a GOOGLE block on the model, or under `deployments:` after a switch to the
// Google flavor.
function deploymentsVersionHint(version: FormatVersion): string {
  return `list 'deployments' in a ${googleBlockName(version)} on the ` +
      `model, or set version: '${googleVersionOf(version)}' and use ` +
      `'deployments:'`;
}
/**
 * The declared format version, as stored on the IR
 * (`SemanticModel.version`).
 */
export type FormatVersion = NonNullable<SemanticModel['version']>;
// The two versions of Apache Ossie 0.2.0.dev0.
const OSSIE_0_2_VERSIONS: readonly FormatVersion[] =
    [OSSIE_VERSION, GOOGLE_VERSION];
// The two versions of Apache Ossie 0.3.0.
const OSSIE_0_3_VERSIONS: readonly FormatVersion[] =
    [OSSIE_0_3_VERSION, `${OSSIE_0_3_VERSION}/google`];

export {ossie03Enabled};

// The key that lists an object's extension blocks in a model of `version`:
// `nonportable_extensions` in a 0.3.0 model, whose blocks write `data` as a
// mapping, and `custom_extensions` in a 0.2.0.dev0 model, whose blocks write
// `data` as JSON text. A model with no version takes the key of the version
// kcmd writes.
export function extensionsKey(version?: FormatVersion):
    'nonportable_extensions'|'custom_extensions' {
  return isOssie03Version(version ?? writtenVersion('google')) ?
      'nonportable_extensions' :
      'custom_extensions';
}

// What a message calls a GOOGLE block in a model of `version`, such as "GOOGLE
// nonportable_extensions block".
function googleBlockName(version: FormatVersion): string {
  return `${GOOGLE_VENDOR} ${extensionsKey(version)} block`;
}

// The vanilla and the Google-flavor version that kcmd reads and writes in the
// current state of the 0.3 flag, in that order.
function currentVersions(): readonly FormatVersion[] {
  return ossie03Enabled() ? OSSIE_0_3_VERSIONS : OSSIE_0_2_VERSIONS;
}

// Whether the load's version check accepts version `v`.
export function isFormatVersion(v: string): v is FormatVersion {
  return currentVersions().includes(v as FormatVersion);
}

// Whether push and pull read a model that Knowledge Catalog stores in version
// `v`.
export function isStoredVersion(v: string): v is FormatVersion {
  return currentVersions().includes(v as FormatVersion);
}

// Whether Knowledge Catalog stores a model in version `v` that an older kcmd
// wrote and that this kcmd no longer reads: a 0.2.0.dev0 version with the 0.3
// flag on. Upgrading kcmd does not make such a model readable.
export function isOlderStoredVersion(v: string): boolean {
  return ossie03Enabled() && OSSIE_0_2_VERSIONS.includes(v as FormatVersion);
}

// Whether `kcmd import` reads a model file of version `v` that holds its model
// in `semantic_model`, as kcmd writes it with the 0.3 flag off, or at the
// document root, as kcmd writes a 0.3.0 version with the flag on.
// rootModelVersion gives the versions of a file with its model at the
// document root that import converts with the flag off.
export function isImportVersion(v: string): v is FormatVersion {
  return currentVersions().includes(v as FormatVersion);
}

// The flavor of a model of `version`. A model with no version is Google flavor.
// `version` is one the load accepts or one a model carries.
export function flavorOf(version: FormatVersion|undefined): Flavor {
  return version === undefined || version.endsWith('/google') ? 'google' :
                                                                 'ossie';
}

// The version kcmd writes for a model of `flavor`.
export function writtenVersion(flavor: Flavor): FormatVersion {
  const [vanilla, google] = currentVersions();
  return flavor === 'google' ? google : vanilla;
}

// The Google-flavor version of the same Apache Ossie version as `version`.
// For example, '0.2.0.dev0/google' for '0.2.0.dev0'. Returns a Google-flavor
// version unchanged.
export function googleVersionOf(version: FormatVersion): FormatVersion {
  return flavorOf(version) === 'google' ? version :
                                          `${version}/google` as FormatVersion;
}

// The flavor whose words a message about `of` uses. For a model, that is its
// messageFlavor when set and its version otherwise. A version stands for
// itself.
export function messageVersion(
    of?: FormatVersion|Pick<SemanticModel, 'version'|'messageFlavor'>):
    FormatVersion|undefined {
  return typeof of === 'object' ? of.messageFlavor ?? of.version : of;
}

// What a message calls an entry of a model's `entities`, for a model or a
// version as messageVersion reads it. A vanilla model lists them under
// `datasets` and calls each a dataset.
export function entityWord(
    of?: FormatVersion|Pick<SemanticModel, 'version'|'messageFlavor'>):
    'entity'|'dataset' {
  return flavorOf(messageVersion(of)) === 'ossie' ? 'dataset' : 'entity';
}

// The plural of entityWord.
export function entitiesWord(
    of?: FormatVersion|Pick<SemanticModel, 'version'|'messageFlavor'>):
    'entities'|'datasets' {
  return entityWord(of) === 'entity' ? 'entities' : 'datasets';
}

// The indefinite article for `noun`: "an" before a vowel, "a" otherwise.
export function article(noun: string): 'a'|'an' {
  return /^[aeiou]/i.test(noun) ? 'an' : 'a';
}

/**
 * The location of an IR construct in documents of a given flavor:
 * - `'native'`: a direct key on the YAML object (`deployments:`, `extends:`)
 * - `'file'`: a `<model>.profile.<name>.yaml` sidecar file (`profiles`)
 * - `'block'`: a `GOOGLE` extension block on the owning YAML object
 * - `'none'`: unsupported in this flavor (rejected on load, warned and omitted
 *   on write)
 */
export type ConstructPlacement = 'native'|'file'|'block'|'none';

// One placement per construct key K at an object level.
type Placements<K extends string> = Readonly<Record<K, ConstructPlacement>>;

/**
 * The construct placements for a single flavor, grouped by owning YAML object
 * level.
 */
export interface ConstructPlacements {
  readonly model: Placements<'profiles'|'deployments'|'actions'|'constraints'>;
  readonly dataset: Placements<'extends'|'abstract'>;
  readonly relationship: Placements<'description'>;
  readonly metric: Placements<'entity'>;
}

/**
 * Where each flavor places each Google extension construct. Other differences
 * between the flavors, such as required bindings and datatype casing, are
 * checked where they are read.
 */
export const FLAVOR_PLACEMENT:
    Readonly<Record<Flavor, ConstructPlacements>> = {
      google: {
        model: {
          profiles: 'file',
          deployments: 'native',
          actions: 'native',
          constraints: 'native',
        },
        dataset: {
          extends: 'native',
          abstract: 'native',
        },
        relationship: {
          description: 'native',
        },
        metric: {
          entity: 'native',
        },
      },
      ossie: {
        model: {
          profiles: 'block',
          deployments: 'block',
          actions: 'none',
          constraints: 'none',
        },
        dataset: {
          extends: 'block',
          abstract: 'none',
        },
        relationship: {
          description: 'block',
        },
        metric: {
          entity: 'block',
        },
      },
    };

// Shared dialect-list schema for 0.2.0 (`dialects`) and 0.3.0
// (`nonportable_dialects`). Every dialect is validated against `allowed`
// (exact casing), and a repeated dialect inside one list is rejected.
function dialectListSchema(
    key: 'dialects'|'nonportable_dialects', allowed: readonly string[],
    rejectOssieSql = false) {
  const entry =
      z.object({
         dialect: z.string().superRefine((d, ctx) => {
           if (rejectOssieSql && d === OSSIE_SQL) {
             ctx.addIssue({
               code: z.ZodIssueCode.custom,
               message: `'${OSSIE_SQL}' is not allowed in '${key}'; write ` +
                   `portable ${OSSIE_SQL} text in the 'sql' key of ` +
                   `'expression' instead.`,
             });
           } else if (!allowed.includes(d)) {
             ctx.addIssue({
               code: z.ZodIssueCode.custom,
               message: `Unknown dialect '${d}' in expression ${key}. ` +
                   `Expected one of ${allowed.join(', ')}.`,
             });
           }
         }),
         expression: z.string(),
       }).strict();
  return z.array(entry).min(1).superRefine((entries, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < entries.length; i++) {
      const d = entries[i].dialect;
      if (seen.has(d)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [i, 'dialect'],
          message: `Duplicate dialect '${d}' in expression ${key}.`,
        });
      }
      seen.add(d);
    }
  });
}

// The schemas of keys a document schema accepts only so that the loader can
// reject them with its own message. A message about an unknown key does not
// list them among the keys an object takes.
const UNLISTED_KEYS = new WeakSet<z.ZodType>();
function unlisted<T extends z.ZodType>(schema: T): T {
  UNLISTED_KEYS.add(schema);
  return schema;
}

const expressionObjectSchema =
    z.object({dialects: dialectListSchema('dialects', ALLOWED_DIALECTS)})
        .strict();

const expressionSchema = z.union([z.string(), expressionObjectSchema]);

// 0.3.0 expression: an object with `sql` (OSSIE_SQL_2026),
// `nonportable_dialects` (without OSSIE_SQL_2026), or both. `dialects` is
// accepted only to report the rename cleanly on any value.
const expression03ObjectSchema =
    z.object({
       sql: z.string().optional(),
       nonportable_dialects:
           dialectListSchema('nonportable_dialects', ALLOWED_DIALECTS_0_3, true)
               .optional(),
       dialects: unlisted(z.unknown().optional()),
     })
        .strict()
        .superRefine((e, ctx) => {
          if (e.dialects !== undefined) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['dialects'],
              message: `'dialects' was renamed to 'nonportable_dialects' in ` +
                  `0.3.0; rename the key to 'nonportable_dialects'.`,
            });
            return;
          }
          if (e.sql === undefined && e.nonportable_dialects === undefined) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `'expression' must set 'sql', 'nonportable_dialects', ` +
                  `or both.`,
            });
          }
        });

const expression03Schema = z.union([z.string(), expression03ObjectSchema]);

/** Expression wire shape: `'0.2'` (`dialects`/bare string) or `'0.3'` (`sql`/`nonportable_dialects`). */
export type ExpressionForm = '0.2'|'0.3';

export function expressionFormFor(version?: string): ExpressionForm {
  return version !== undefined ?
      (isOssie03Version(version) ? '0.3' : '0.2') :
      (ossie03Enabled() ? '0.3' : '0.2');
}

function bareString03Message(
    ctx: string, version?: FormatVersion): string {
  const scope = version ? `a '${version}' document` : 'a 0.3.0 expression';
  return `${ctx}: ${scope} does not support the bare-string 'expression' ` +
      `shorthand. Write 'sql' for portable ${OSSIE_SQL} text, or an ` +
      `'ANSI_SQL' entry in 'nonportable_dialects' to keep what the bare ` +
      `string meant.`;
}

// Why `text`, an expression written for `dialect`, holds no SQL: it "is
// blank", "is only a comment", or, for a field of `entity`, is only that
// entity's qualifier, which the graph generators remove. Undefined when it
// holds SQL. The SQL parser decides what is a comment. It reads an ANSI_SQL
// text as generic SQL and as BigQuery SQL, since the graph generators read
// that text as BigQuery SQL, where `#` also starts a comment.
export function noSqlReason(
    text: string, dialect: string, entity?: string,
    quotedMatch: QuotedMatch = 'exact'): string|undefined {
  if (text.trim() === '') return 'is blank';
  const readers = dialect === 'ANSI_SQL' ? ['ANSI_SQL', 'BIGQUERY'] : [dialect];
  if (readers.some(d => holdsNoSql(text, d))) return 'is only a comment';
  if (entity === undefined) return undefined;
  const onlyQualifier = (d: string) =>
      withoutQualifier(withoutComments(text, d), entity, d, quotedMatch).trim() === '';
  return readers.some(onlyQualifier) ? `is only the qualifier '${entity}.'` :
                                       undefined;
}

// Why an expression cannot load, or undefined. It cannot load when its string
// form, or any of its dialect entries, holds no SQL. The problem names each
// such entry. No expression at all passes. `entity` is the entity a field
// expression belongs to, and is absent for a metric.
function noSqlProblem(
    raw: ExpressionDoc|undefined, entity?: string,
    ossie03 = false): string|undefined {
  if (typeof raw === 'string') {
    if (ossie03) return undefined;
    const reason = noSqlReason(raw, 'ANSI_SQL', entity);
    return reason && `'expression' ${reason}`;
  }
  if (!raw) return undefined;
  const e = raw as Expression03ObjectDoc&{dialects?: DialectExpression[]};
  if (ossie03 && e.dialects !== undefined) return undefined;
  const problems: string[] = [];
  if (ossie03 && e.sql !== undefined) {
    // `sql` is OSSIE_SQL_2026 (# starts no comment). Inheritance strips an
    // ancestor's qualifier from it, a quoted one matched in upper case, so
    // text that is only the entity's qualifier holds no SQL.
    const reason = noSqlReason(e.sql, OSSIE_SQL, entity, 'upper');
    if (reason) problems.push(`'sql' of 'expression' ${reason}`);
  }
  const quotedMatch: QuotedMatch = ossie03 ? 'anyCase' : 'exact';
  const where = ossie03 ? 'nonportable_dialects' : 'expression';
  for (const d of (ossie03 ? e.nonportable_dialects : e.dialects) ?? []) {
    const reason = noSqlReason(d.expression, d.dialect, entity, quotedMatch);
    if (reason) problems.push(`the ${d.dialect} entry of '${where}' ${reason}`);
  }
  return listed(problems);
}

// Why a 0.3.0 expression's non-blank `sql` is refused, as validateOssieSql
// gives it, or undefined when the load takes it.
function ossieSqlError(
    raw: ExpressionDoc|undefined, isField: boolean): string|undefined {
  if (!raw || typeof raw === 'string') return undefined;
  const e = raw as Expression03ObjectDoc;
  if (e.dialects !== undefined || e.sql === undefined) return undefined;
  if (noSqlReason(e.sql, OSSIE_SQL) !== undefined) return undefined;
  const checked = validateOssieSql(e.sql, {isField});
  return 'error' in checked ? checked.error : undefined;
}

// `problems` as one list, "a, b and c", or undefined when there are none.
// `conjunction` replaces the "and".
export function listed(problems: string[], conjunction = 'and'): string|
    undefined {
  if (problems.length < 2) return problems[0];
  return `${problems.slice(0, -1).join(', ')} ${conjunction} ${
      problems[problems.length - 1]}`;
}

// Selects the singular or plural form based on `n` (English count agreement).
export function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

// Whether reading `doc` for a field of `entity` names `text`, or finds every
// problem that reading `text` in `dialect` finds. The string form and an
// ANSI_SQL entry are read both as ANSI_SQL and as BigQuery.
function docReads(
    doc: ExpressionDoc|undefined, text: string, dialect: string,
    entity?: string, quotedMatch: QuotedMatch = 'exact'): boolean {
  const covers = (read: string) => read === dialect ||
      read === 'ANSI_SQL' && dialect === 'BIGQUERY' ||
      noSqlReason(text, read, entity, quotedMatch) !== undefined;
  if (typeof doc === 'string') return doc === text && covers('ANSI_SQL');
  if (!doc) return false;
  const e = doc as Expression03ObjectDoc&{dialects?: DialectExpression[]};
  if (e.sql === text && dialect === OSSIE_SQL) return true;
  return (e.nonportable_dialects ?? e.dialects ?? [])
      .some(d => d.expression === text && covers(d.dialect));
}

// `f`'s expression as a document writes it. For `form` '0.3' it is an object
// with `sql` and a `nonportable_dialects` list, each present only when `f`
// has it; a binding built in memory with no dialect list gives its target and
// imported texts as entries. For '0.2' it is its string form or its dialect
// list. A binding built in memory with no dialect list gives its imported text
// as an entry of its imported dialect. When it also has a target text, that
// text is a BIGQUERY entry beside it, as serializeModel writes the two. A
// target text alone is the string form. So is a target text beside an imported
// text that a dialect list cannot hold: one with no imported dialect, or one
// marked BIGQUERY, since a list names each dialect once. An imported text with
// no imported dialect and no target text is the string form too. Undefined
// when `f` carries no text.
export function expressionDocOf(
    f: Pick<
        Field,
        'sql'|'expression'|'dialects'|'stringForm'|'importedExpression'|
        'importedDialect'>,
    form: ExpressionForm = '0.2'):
    string|{dialects: DialectExpression[]}|
    {sql?: string; nonportable_dialects?: DialectExpression[]}|undefined {
  if (form === '0.3') {
    const entries: DialectExpression[] = f.dialects?.length ? f.dialects : [
      ...(f.expression !== undefined ? [{
        dialect: (f.stringForm ? 'ANSI_SQL' : 'BIGQUERY') as SqlDialect,
        expression: f.expression,
      }] : []),
      ...(f.importedExpression !== undefined && f.importedDialect &&
              !(f.expression !== undefined && f.importedDialect === 'BIGQUERY') ?
              [{dialect: f.importedDialect as SqlDialect, expression: f.importedExpression}] :
              []),
    ];
    return f.sql !== undefined || entries.length ?
        {...(f.sql !== undefined ? {sql: f.sql} : {}), ...(entries.length ? {nonportable_dialects: entries} : {})} :
        undefined;
  }
  if (f.dialects?.length) {
    return f.stringForm ? f.dialects[0].expression : {dialects: f.dialects};
  }
  if (f.importedExpression === undefined || !f.importedDialect ||
      f.expression !== undefined && f.importedDialect === 'BIGQUERY') {
    return f.expression ?? f.importedExpression;
  }
  const imported = {
    dialect: f.importedDialect as SqlDialect,
    expression: f.importedExpression,
  };
  return {
    dialects: f.expression === undefined ?
        [imported] :
        [{dialect: 'BIGQUERY', expression: f.expression}, imported],
  };
}

// Why a field or metric holds no SQL, or undefined. Its expression is read as
// a document of `form` writes it, as expressionDocOf gives it. Then its target
// text is read as BigQuery, and its imported text in its imported dialect, or
// as BigQuery with none, unless that reading already read or named it.
// serializeModel writes both. Either text can be outside the dialect list when
// the field or metric was built in memory. The problem names each text that
// holds no SQL. `entity` is the entity a field belongs to, and is absent for a
// metric.
export function noSqlProblemOf(
    x: Pick<
        Field,
        'sql'|'expression'|'dialects'|'stringForm'|'importedExpression'|
        'importedDialect'>,
    entity?: string, form: ExpressionForm = '0.2',
    isField?: boolean): string|undefined {
  const ossie03 = form === '0.3';
  const doc = expressionDocOf(x, form);
  const problems = [noSqlProblem(doc, entity, ossie03)];
  if (ossie03) problems.push(ossieSqlError(doc, isField ?? entity !== undefined));
  const texts = [
    ['expression', x.expression, 'BIGQUERY'],
    ['importedExpression', x.importedExpression, x.importedDialect ?? 'BIGQUERY'],
  ] as const;
  const quotedMatch: QuotedMatch = ossie03 ? 'anyCase' : 'exact';
  for (const [key, text, dialect] of texts) {
    if (text === undefined || docReads(doc, text, dialect, entity, quotedMatch)) continue;
    const reason = noSqlReason(text, dialect, entity, quotedMatch);
    problems.push(reason && `'${key}' ${reason}`);
  }
  return listed(problems.filter((p): p is string => p !== undefined));
}

// Why each field an entity inherits holds no SQL on that entity, one message
// per field. `concepts` gives each entity's fields with inheritance resolved,
// so an inherited text has lost its ancestor's qualifier. That can leave only
// the entity's own qualifier, as `base.orders.` does on `orders`, which the
// graph generators also remove. A field the entity binds itself keeps its own
// text, which is checked where it is declared, so it is left out. So is
// every field of an entity that extends no other. A problem that names no
// entity, such as a `-- todo` text, is reported where the field is declared,
// so a field is reported on the entity only when the entity adds to it.
// `problemOf` says why one field holds no SQL, on one entity when one is
// named. Unless given, it reads the field as a document writes it, each
// dialect entry in its own dialect, whatever dialect picked the target text.
// `word` is what the message calls an entity, as entityWord gives it.
export function inheritedNoSqlProblems(
    entities: Entity[], concepts: Map<string, DeclaredConcept>,
    problemOf: (f: Field, entity?: string) => string | undefined =
        (f, entity) => noSqlProblem(expressionDocOf(f), entity),
    word: 'entity'|'dataset' = 'entity'): string[] {
  const problems: string[] = [];
  for (const e of entities) {
    if (!e.extends?.length) continue;
    const own = new Set((e.fields ?? []).filter(isFieldBound).map(f => f.name));
    for (const f of concepts.get(e.name)?.fields.values() ?? []) {
      if (own.has(f.name)) continue;
      const problem = problemOf(f, e.name);
      if (problem && problem !== problemOf(f)) {
        problems.push(`${word} '${e.name}' inherits field '${
            f.name}': read on '${e.name}', ${problem}; write the field's SQL`);
      }
    }
  }
  return problems;
}

// The format's AI-first annotation. It appears at every level (model, dataset,
// field, relationship, metric) and is either a bare instructions string or a
// structured object (Mapping Addendum 4).
//
// Three members are CLOSED, as in Ossie's schema: `instructions` is a string,
// and `synonyms` and `examples` are lists of strings (a non-string example is
// rejected, not dropped). Any other member is a CUSTOM member: opaque, any
// value, carried verbatim into AiContext.additionalProperties. Member names are
// case-sensitive, so `Synonyms` is a custom member, not a misspelled synonym.
// The flavors write custom members differently:
//   - Google: inside a `custom` mapping. Every other unknown key stays an error,
//     so a misspelled `synonyms` is still caught.
//   - Vanilla: as siblings of the three, as Ossie's open object allows. A
//     sibling named `custom` is a custom member like any other.
// The bare-string shorthand stands for `instructions` and has no custom
// members. Both object forms parse to the same shape (AiContextObjectDoc), so
// nothing downstream needs to know the flavor.
const AI_CONTEXT_MEMBERS = ['instructions', 'synonyms', 'examples'] as const;
const aiContextMembers = {
  instructions: z.string().optional(),
  synonyms: z.array(z.string()).optional(),
  examples: z.array(z.string()).optional(),
};

interface AiContextObjectDoc {
  instructions?: string;
  synonyms?: string[];
  examples?: string[];
  additionalProperties?: Record<string, unknown>;
}

// Keeps the closed members and attaches `custom` members only when there are
// any, so an object with none parses to exactly the closed shape.
function aiContextObject(
    closed: {instructions?: string, synonyms?: string[], examples?: string[]},
    custom: Record<string, unknown>): AiContextObjectDoc {
  const out: AiContextObjectDoc = {};
  if (closed.instructions !== undefined) out.instructions = closed.instructions;
  if (closed.synonyms !== undefined) out.synonyms = closed.synonyms;
  if (closed.examples !== undefined) out.examples = closed.examples;
  if (Object.keys(custom).length) out.additionalProperties = custom;
  return out;
}

const googleAiContextSchema = z.union([
  z.string(),
  z.object({
     ...aiContextMembers,
     custom: z.record(z.string(), z.unknown()).optional(),
   })
      .strict()
      .superRefine((ai, ctx) => {
        // A closed member written inside `custom` is one vanilla could not
        // express, and almost always a misplaced line; name where it goes.
        for (const member of AI_CONTEXT_MEMBERS) {
          if (ai.custom && Object.hasOwn(ai.custom, member)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['custom', member],
              message: `ai_context 'custom' cannot hold '${member}'; it is ` +
                  `a standard member, so write it beside 'custom', not ` +
                  `inside it.`,
            });
          }
        }
      })
      .transform(({custom, ...closed}) => aiContextObject(closed, custom ?? {})),
]);

const vanillaAiContextSchema = z.union([
  z.string(),
  z.object(aiContextMembers).passthrough().transform(ai => {
    const custom: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(ai)) {
      if (!(AI_CONTEXT_MEMBERS as readonly string[]).includes(key)) {
        custom[key] = value;
      }
    }
    return aiContextObject(ai, custom);
  }),
]);

// The schema for one flavor. Actions, parameters and constraints exist only in
// the Google flavor, so they always take the Google form (aiContextSchema).
function aiContextSchemaFor(extended: boolean) {
  return extended ? googleAiContextSchema : vanillaAiContextSchema;
}
const aiContextSchema = googleAiContextSchema;

// A vendor-scoped extension block: opaque `data` (a JSON string) tagged by
// `vendor_name`. The spec allows these at every level (model, dataset, field,
// relationship, metric). A vanilla document's GOOGLE blocks on a model,
// dataset, relationship or metric are read into the IR (see readGoogleBlocks).
// rejectGoogleBlock says where a GOOGLE block is rejected. Every other block is
// kept verbatim.
const customExtensionSchema = z.object({
  vendor_name: z.string(),
  data: z.string(),
}).strict();

// An extension block of a 0.3.0 model, listed under `nonportable_extensions`:
// `data` is a mapping, and `vendor_name` is not empty, as Apache Ossie's
// schema requires. The mapping is kept as written, since a schema that copies
// it drops a `__proto__` key that readGoogleBlocks and convertField refuse
// (see extensionDataProblems).
const nonportableExtensionSchema =
    z.object({
       vendor_name: z.string().min(1),
       data: z.unknown().optional(),
     })
        .strict()
        .superRefine((e, ctx) => {
          if (!isRecord(e.data)) {
            ctx.addIssue({
              code: 'invalid_type',
              expected: 'object',
              input: e.data,
              path: ['data'],
            });
          }
        });

// The `nonportable_extensions` of an object of a 0.3.0 model. Each block's
// data must be a plain mapping: a date, binary data, an ordered mapping or a
// set, which a YAML 1.1 document reads, is refused with its kind.
const nonportableExtensionsSchema =
    z.array(nonportableExtensionSchema).superRefine((blocks, ctx) => {
      blocks.forEach(({data}, i) => {
        if (!isRecord(data) || isPlainRecord(data)) return;
        ctx.addIssue({
          code: 'custom',
          path: [i, 'data'],
          message: `'data' of entry ${i + 1} of 'nonportable_extensions' is ` +
              `${NON_JSON[nonJsonKindOf(data)].kind}; it takes a mapping`,
        });
      });
    });

// The `custom_extensions` key of an object of a 0.3.0 model, accepted only to
// refuse it with its own message.
const renamedExtensionsKey =
    unlisted(z.unknown()
                 .superRefine((_, ctx) => ctx.addIssue({
                                code: 'custom',
                                message: `'custom_extensions' is named ` +
                                    `'nonportable_extensions' in a 0.3.0 ` +
                                    `model; rename it, and write the data ` +
                                    `of each block as a mapping.`,
                              }))
                 .optional());

// The key an object of a model of `version` lists its extension blocks under
// (see extensionsKey). Both flavors take it at the five levels the format
// defines it on: model, dataset, field, relationship and metric. Flavor rules
// check which vendor blocks are legal where. Actions and constraints have no
// extension block encoding and do not take it. A 0.3.0 model refuses
// `custom_extensions`.
function extensionsKeysOf(version: FormatVersion) {
  return isOssie03Version(version) ?
      {
        nonportable_extensions: nonportableExtensionsSchema.optional(),
        custom_extensions: renamedExtensionsKey,
      } :
      {custom_extensions: z.array(customExtensionSchema).optional()};
}

// Where `path`, keys and list positions, points in the data of an extension
// block, as messages write it: keys joined by dots and positions in brackets,
// as in a.b[0]. A key that is empty or holds a dot or a bracket is written in
// brackets and quotes, as in a[""].
function dataPathText(path: readonly PropertyKey[]): string {
  return path.reduce<string>((text, seg) => {
    const key = String(seg);
    return typeof seg === 'number'       ? `${text}[${seg}]` :
        key === '' || /[.[\]]/.test(key) ? `${text}[${JSON.stringify(key)}]` :
        text                             ? `${text}.${key}` :
                                           key;
  }, '');
}

// Whether `v` is a plain mapping, as JSON holds one, and not an object of
// another kind such as a date or a set.
function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return isRecord(v) &&
      [Object.prototype, null].includes(Object.getPrototypeOf(v));
}

// A kind of value YAML 1.1 reads that JSON does not have: a date or a
// timestamp, binary data, an ordered mapping, a set, or another value with no
// JSON form, such as the Symbol of a `!!merge` tag.
type NonJsonKind = 'date'|'binary'|'omap'|'set'|'other';

// What a message calls a value of each NonJsonKind, and how to rewrite it so
// JSON can hold it. 'other' uses the words of symbolValueProblem.
const NON_JSON: Record<NonJsonKind, {kind: string; fix: string}> = {
  date: {kind: 'a date', fix: 'quote it with no tag to keep it as text'},
  binary: {kind: 'binary data', fix: 'quote it with no tag to keep it as text'},
  omap: {
    kind: 'an ordered mapping',
    fix: 'remove the tag to write it as a plain list',
  },
  set: {kind: 'a set', fix: 'remove the tag to write it as a plain mapping'},
  other: {
    kind: 'a YAML 1.1 value with no JSON form',
    fix: 'write it as a plain value',
  },
};

// The NonJsonKind of `value`, a value YAML 1.1 reads that is not a JSON
// value, such as a date, binary data, an ordered mapping, a set or a Symbol.
// 'other' also covers any kind a later yaml release adds.
function nonJsonKindOf(value: unknown): NonJsonKind {
  return value instanceof Date  ? 'date' :
      ArrayBuffer.isView(value) ? 'binary' :
      value instanceof Map      ? 'omap' :
      value instanceof Set      ? 'set' :
                                  'other';
}

// The NonJsonKind each YAML 1.1 tag gives its node. `!!pairs` is not here:
// kcmd's YAML library reads it as a list of one-entry mappings, which JSON
// holds as written, and their keys are checked as any mapping's are (see
// mappingPairs).
const YAML11_TAG_KINDS: Readonly<Record<string, NonJsonKind>> = {
  'tag:yaml.org,2002:timestamp': 'date',
  'tag:yaml.org,2002:binary': 'binary',
  'tag:yaml.org,2002:omap': 'omap',
  'tag:yaml.org,2002:set': 'set',
  'tag:yaml.org,2002:merge': 'other',
};

// The NonJsonKind YAML 1.1 reads `node`, a node of `document`, as, whichever
// YAML version the document declares. A plain scalar with no tag that YAML
// 1.1's timestamp type matches (YAML11_TIMESTAMP) is a date, as spec.md's
// table of what a loader may produce says of 2024-01-01. A node tagged
// !!timestamp, !!binary, !!omap, !!set or !!merge is of the kind its tag
// names. A document with no %YAML 1.1 directive reads each of these as a
// string, a list or a mapping. A one-digit form such as 2024-1-1 is a string
// in YAML 1.1 and YAML 1.2, so it is not a date. Undefined for any other node.
function yaml11Kind(document: yaml.Document, node: unknown):
    NonJsonKind|undefined {
  const n = resolved(document, node);
  if (!yaml.isNode(n)) return undefined;
  if (n.tag) return YAML11_TAG_KINDS[n.tag];
  return yaml.isScalar(n) && n.type === yaml.Scalar.PLAIN &&
          typeof n.value === 'string' && YAML11_TIMESTAMP.test(n.value) ?
      'date' :
      undefined;
}

// What extensionDataProblems says of a value of `kind` at `at`, a path as
// dataPathText writes it, and how to fix it.
function nonJsonProblem(
    kind: NonJsonKind, at: string): {problem: string; fix: string} {
  const {kind: words, fix} = NON_JSON[kind];
  const where = at ? ` at '${at}'` : '';
  return {
    problem: kind === 'other' ? `holds ${words}${where}` :
                                `holds ${words}${where}, which JSON cannot hold`,
    fix,
  };
}

// The data of an extension block as written in a YAML document: its node in
// `document`, parsed from `text`.
export interface WrittenData {
  node: unknown;
  document: yaml.Document;
  text: string;
}

// The data of each extension block a 0.3.0 load reads from text, as the load
// holds it, with the data as written. fromDocument and blockProfilesOf note
// it while they read the blocks and remove the notes before they return, so
// the IR does not keep the document. rejectBlockData reads it, so the number
// check of extensionDataProblems sees the text of each number.
const WRITTEN_DATA = new WeakMap<object, WrittenData>();

// The value a number is written with, as decimalValue gives it, from `source`,
// the text of a YAML number scalar, read with a tag of `format`, as the yaml
// package's int and float tags give it: 'HEX', 'OCT' and 'BIN' for an integer
// in base 16, 8 and 2, 'TIME' for a YAML 1.1 base-60 number such as 1:30.5,
// and none for a decimal. YAML 1.1 allows `_` between digits. Undefined for a
// text of another form.
function writtenValue(source: string, format: string|undefined):
    string|undefined {
  const negative = source.startsWith('-');
  const body = source.replace(/^[-+]/, '').replace(/_/g, '');
  const radix: Record<string, string> = {HEX: '0x', OCT: '0o', BIN: '0b'};
  try {
    if (format !== undefined && format in radix) {
      // A YAML 1.1 octal integer starts with 0 and YAML 1.2's with 0o.
      const digits = format === 'OCT' ? body.replace(/^0o?/, '') :
                                        body.slice(2);
      return decimal(
          negative, BigInt(`${radix[format]}${digits || '0'}`).toString(), 0);
    }
    if (format === 'TIME') {
      const parts = body.split(':');
      const [whole, fraction = ''] = parts.pop()!.split('.');
      let n = 0n;
      for (const part of [...parts, whole]) n = n * 60n + BigInt(part || '0');
      return decimal(negative, `${n}${fraction}`, -fraction.length);
    }
  } catch {
    return undefined;
  }
  return decimalValue(`${negative ? '-' : ''}${body}`);
}

// The value of `text`, a decimal number with an optional sign, fraction and
// exponent, as decimal writes it. Undefined when `text` is not one.
function decimalValue(text: string): string|undefined {
  const m = /^([-+]?)(\d*)(?:\.(\d*))?(?:[eE]([-+]?\d+))?$/.exec(text);
  if (!m || !(m[2] || m[3])) return undefined;
  const fraction = m[3] ?? '';
  return decimal(
      m[1] === '-', `${m[2]}${fraction}`, Number(m[4] ?? 0) - fraction.length);
}

// The number `digits`, a string of decimal digits, times ten to the power
// `exponent`, negated when `negative`, written one way for each value: a
// sign, the digits with no zero at either end, `e` and the exponent, and 0 for
// zero of either sign.
function decimal(negative: boolean, digits: string, exponent: number): string {
  let start = 0;
  let end = digits.length;
  while (start < end && digits[start] === '0') start++;
  if (start === end) return '0';
  while (digits[end - 1] === '0') end--;
  return `${negative ? '-' : ''}${digits.slice(start, end)}e${
      exponent + digits.length - end}`;
}

// The text of `node`, the YAML number scalar `value` is read from in
// `written`, when the value it writes is not the value of `value`, the double
// kcmd stores, as the shortest text that reads as `value` (String(value))
// writes it, and whether the scalar has a tag, such as !!int. Text written
// over lines reads on one line. Undefined when the values are the same, and
// when `node` is not the scalar of `value`.
function unstoredNumber(written: WrittenData, node: unknown, value: number):
    {text: string; tagged: boolean}|undefined {
  const scalar = resolved(written.document, node);
  if (!yaml.isScalar(scalar) || !Object.is(scalar.value, value) ||
      typeof scalar.source !== 'string') {
    return undefined;
  }
  const exact = writtenValue(scalar.source, scalar.format);
  if (exact === undefined || exact === decimalValue(String(value))) {
    return undefined;
  }
  const range = scalar.range;
  const text = range ?
      written.text.slice(range[0], range[1]).trim().replace(/\s*\n\s*/g, ' ') :
      scalar.source;
  return {text, tagged: scalar.tag !== undefined};
}

// What kcmd refuses in the data of an extension block of a 0.3.0 model, one
// entry per value: what the value is and where in the data it sits
// (`problem`), and how to fix it (`fix`). A value must be a string, a finite
// number, true, false, null, a list or a plain mapping. kcmd refuses
// non-finite numbers (such as YAML `.inf` and `.nan`), `__proto__` keys at
// any depth, and non-JSON YAML 1.1 kinds (see NonJsonKind). With `written`,
// the data as written, it also refuses a value YAML 1.1 reads as a non-JSON
// kind when the document's own read gave a JSON value, such as an unquoted
// 2024-01-01 with no %YAML 1.1 directive (see yaml11Kind), and a number whose
// written value is not the value of the double kcmd stores (see
// unstoredNumber), such as 12345678901234567890 or
// 0.1000000000000000055511151231257827. Data with no text keeps each double
// as it is. nonStringBlockKey refuses a key that is not a string.
export function extensionDataProblems(
    data: Record<string, unknown>, written?: WrittenData):
    Array<{problem: string; fix: string}> {
  const problems: Array<{problem: string; fix: string}> = [];
  // `node` is the node `value` is read from in `written`, when known.
  const walk = (value: unknown, path: PropertyKey[], node: unknown) => {
    const at = dataPathText(path);
    const kind = written && yaml11Kind(written.document, node);
    if (kind) {
      problems.push(nonJsonProblem(kind, at));
      return;
    }
    if (value === null || typeof value === 'string' ||
        typeof value === 'boolean') {
      return;
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      problems.push({
        problem: `holds a number that is not finite at '${at}', which JSON ` +
            `cannot hold`,
        fix: 'quote it with no tag to keep it as text',
      });
    } else if (typeof value === 'number') {
      const number = written && unstoredNumber(written, node, value);
      if (number !== undefined) {
        // A number with a tag, such as !!int "12345678901234567890", stays a
        // number when it is quoted, so its advice drops the tag too.
        problems.push({
          problem: `holds the number ${number.text} at '${at}', which kcmd ` +
              `cannot store exactly`,
          fix: number.tagged ? 'quote it with no tag to keep its digits' :
                               'quote it to keep its digits',
        });
      }
    } else if (Array.isArray(value)) {
      const list = written && resolved(written.document, node);
      value.forEach((v, i) => {
        walk(v, [...path, i], yaml.isSeq(list) ? list.items[i] : undefined);
      });
    } else if (isPlainRecord(value)) {
      // Read once for the mapping, so the walk takes time linear in the data.
      const nodes = written && stringKeyNodes(written.document, node);
      if (Object.hasOwn(value, '__proto__')) {
        problems.push({
          problem: `has a '__proto__' key${at ? ` in '${at}'` : ''}, which ` +
              `kcmd does not take`,
          fix: 'rename it',
        });
      }
      for (const [k, v] of Object.entries(value)) {
        if (k === '__proto__') continue;
        walk(v, [...path, k], nodes?.get(k));
      }
    } else {
      problems.push(nonJsonProblem(nonJsonKindOf(value), at));
    }
  };
  walk(data, [], written?.node);
  return problems;
}

// The extension keys of the superset shapes below, for TYPE inference only:
// a 0.2.0.dev0 model lists its blocks under `custom_extensions` and a 0.3.0
// model under `nonportable_extensions` (see extensionsKey).
const extensionsSuperset = {
  custom_extensions: z.custom<CustomExtensionDoc[]>().optional(),
  nonportable_extensions: z.custom<CustomExtensionDoc[]>().optional(),
};

// A field's dimension metadata; only the time flag is read today.
const dimensionSchema = z.object({
  is_time: z.boolean().optional(),
}).strict();

// The canonical (superset) field shape, for TYPE inference only. The actual
// validation schemas are rebuilt per-load by buildDocumentSchema, which is
// strict, gates the native extension keys on the version, and applies the
// source-completeness refinement. A field is BOUND when it names a physical
// column via `expression`; a field with no `expression` is UNBOUND (no column
// under this binding). A field is never required to be bound -- an unbound
// field loads and the availability pass prunes it before generation.
const anyExpressionSchema = z.union([expressionSchema, expression03ObjectSchema]);

const fieldBase = z.object({
  name: z.string(),
  expression: anyExpressionSchema.optional(),
  // A plain string here; whether it is valid, and its canonical spelling,
  // depend on the flavor and are decided in convertField (normalizeDataType).
  datatype: z.string().optional(),
  description: z.string().optional(),
  label: z.string().optional(),
  dimension: dimensionSchema.optional(),
  ai_context: aiContextSchema.optional(),
  ...extensionsSuperset,
});


// The dataset object shape, WITHOUT the source-required refinement (applied
// per-load by makeDocumentSchema). DatasetDoc is inferred from this base.
const datasetBase = z.object({
  name: z.string(),
  // A concrete dataset is backed by a physical `source` table; an `abstract`
  // one has no table. Whether a non-abstract dataset must name a `source` is
  // decided per-load by makeDocumentSchema (a KC-only push accepts a logical
  // dataset with none); the abstract+source contradiction is always rejected.
  source: z.string().optional(),
  primary_key: z.array(z.string()).optional(),
  unique_keys: z.array(z.array(z.string())).optional(),
  // Supertype entity names (Ossie `extends`) -- entity-level inheritance. Only
  // datasets carry it; relationships have no `extends`.
  extends: z.array(z.string()).optional(),
  // Marks a conceptual entity with no physical table (see Entity.abstract): it
  // forms no node table and survives only as a label on its concrete
  // descendants. Distinct from an unbound `source` placeholder, which must fail
  // loudly rather than be silently treated as table-less.
  abstract: z.boolean().optional(),
  description: z.string().optional(),
  ai_context: aiContextSchema.optional(),
  fields: z.array(fieldBase).optional(),
  ...extensionsSuperset,
});

const relationshipSchema = z.object({
                              name: z.string(),
                              from: z.string(),
                              to: z.string(),
                              // Join columns are the physical binding of the
                              // edge and are OPTIONAL, so a purely logical
                              // relationship (an ontology edge, direction only)
                              // loads. When present they must be non-empty;
                              // either both endpoints are bound or neither is
                              // (a half-bound edge is a malformed join, caught
                              // below). A graph push still requires both (see
                              // validatePushRequirements).
                              from_columns:
                                  z.array(z.string()).min(1).optional(),
                              to_columns: z.array(z.string()).min(1).optional(),
                              description: z.string().optional(),
                              ai_context: aiContextSchema.optional(),
                              ...extensionsSuperset,
                            }).superRefine((r, ctx) => {
  if ((r.from_columns === undefined) !== (r.to_columns === undefined)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: halfBoundJoinMessage(r.name),
    });
  }
});

const metricSchema = z.object({
  name: z.string(),
  // The entity the metric belongs to, as the author wrote it. Google flavor
  // only (buildDocumentSchema rejects it in vanilla).
  entity: z.string().optional(),
  expression: anyExpressionSchema,
  // A plain string; validated and canonicalized in convertMetric
  // (normalizeDataType).
  datatype: z.string().optional(),
  description: z.string().optional(),
  ai_context: aiContextSchema.optional(),
  ...extensionsSuperset,
});

// An action executor: exactly one kind. The open format expresses it as an
// object with a single kind key (mcp/rest/grpc/sql); we accept the union and
// enforce the "exactly one" rule in a refinement so the message names the
// violation.
//
// `sql` carries the write itself rather than a pointer to whoever performs it,
// so the schema only checks its shape here. What makes it safe -- one DML verb
// per statement, and every `@parameter` declared by the action -- is checked in
// validate.ts, where the action's parameter list is in scope. validate.ts also
// holds the live pre-flight that plans each statement against the bound store,
// which is where a name the database does not have is caught. See SqlExecutor.
const EXECUTOR_KINDS = ['mcp', 'rest', 'grpc', 'sql'] as const;

const executorSchema =
    z.object({
       mcp: z.object({server: z.string(), tool: z.string()}).strict().optional(),
       rest: z.object({endpoint: z.string(), method: z.string()})
                 .strict()
                 .optional(),
       grpc: z.object({service: z.string(), method: z.string()})
                 .strict()
                 .optional(),
       sql: z.object({statements: z.array(z.string()).min(1)})
                .strict()
                .optional(),
     })
        .strict()
        .superRefine((ex, ctx) => {
          const kinds = EXECUTOR_KINDS.filter(k => ex[k] !== undefined);
          if (kinds.length !== 1) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: kinds.length === 0 ?
                  `executor requires exactly one kind (${
                      EXECUTOR_KINDS.join(', ')}); none given` :
                  `executor requires exactly one kind, but ${
                      kinds.length} given ` +
                      `(${kinds.join(', ')})`,
            });
          }
        });

// An action parameter, in either of its two authored forms (see
// ir.ActionParameter). DERIVED states `concept` and `field` and no `type`;
// STANDALONE states a `type` and neither. Every key here is optional because
// which combination is legal depends on the other keys, and a zod union would
// report a document that got it wrong as a list of failed alternatives naming a
// position rather than the mistake. convertParameter decides instead, where the
// model is in scope and the message can name the fix.
const parameterSchema = z.object({
  // Optional: a derived parameter takes the field's name unless it renames it.
  name: z.string().min(1).optional(),
  // A scalar DataType, and only on a standalone parameter. Resolved against
  // the model in convertParameter, not here, so the schema stays a plain
  // string. `datatype` is accepted as an alias for `type` so parameters can be
  // written with the same key as entity fields and metrics.
  type: z.string().optional(),
  datatype: z.string().optional(),
  concept: z.string().optional(),
  field: z.string().optional(),
  description: z.string().min(1).optional(),
  label: z.string().optional(),
  ai_context: aiContextSchema.optional(),
  required: z.boolean().optional(),
  default: z.unknown().optional(),
});

// One thing an action changes. Two authored shapes: a bare name, which is the
// coarse blast radius (`affects: [Order, OrderedAs]`), or a record naming the
// `concept` plus how it is changed. One key covers an entity and a
// relationship alike, because the same three operations apply to either. The
// bare name is not a lesser form -- it is the same entry with the operation
// left unspecified -- so the two mix freely in one list.
//
// The name is resolved against the model in toAffectedConcept, not here, for
// the same reason a parameter type is: the schema sees one action, and only
// the model knows what `Order` is.
const affectedConceptSchema = z.union([
  z.string(),
  z.object({
     concept: z.string(),
     operation: z.enum(CONCEPT_OPERATIONS).optional(),
     fields: z.array(z.string()).optional(),
   }).strict(),
]);

const actionSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  // Optional because it is a physical binding: a profile may supply it, and a
  // purely logical model declares actions it cannot perform. See Action.
  // `null` reads the same as absent, so `executor:` with the body commented out
  // means here what `executor: null` means in a profile: performed by nothing.
  executor: executorSchema.nullish(),
  parameters: z.array(parameterSchema).optional(),
  // Names of the constraints that gate this action. Kept as plain strings: they
  // are resolved against the model's own constraints in validate.ts, which sees
  // the whole model, whereas the schema sees one action.
  guards: z.array(z.string()).optional(),
  // What the call changes. See affectedConceptSchema.
  affects: z.array(affectedConceptSchema).optional(),
  ai_context: aiContextSchema.optional(),
  custom_extensions: z.array(customExtensionSchema).optional(),
});

// A constraint: a named invariant over the ontology, stated in words.
//
// `judgment` is the rule as a sentence. It is a plain string -- validate
// resolves the `Entity.field` tokens it mentions, and nothing else reads into
// it. Optional here and required in fact, which `validate` enforces so the
// author gets one message naming the constraint rather than a schema union
// error naming a position in the document.
//
// `expression` is RESERVED, not supported. It named the removed second body, a
// boolean in the model's own language, and it is still accepted by the schema
// for one reason: a model written against the older shape should be told to
// restate the rule as a judgment, not handed an unrecognized-key error that
// says only that the word is unknown. `rejectExpressionBody` refuses it. See
// Constraint in ir.ts.
const constraintSchema =
    z.object({
       name: z.string(),
       expression: z.string().optional(),
       judgment: z.string().optional(),
       description: z.string().optional(),
       // What the engine does; absent means `reject`. See VIOLATION_EFFECTS.
       on_violation: z.enum(VIOLATION_EFFECTS).optional(),
       // How grave it is; no default, and nothing reads it yet. See
       // CONSTRAINT_SEVERITIES.
       severity: z.enum(CONSTRAINT_SEVERITIES).optional(),
       ai_context: aiContextSchema.optional(),
       // No `custom_extensions`: it is a vanilla-Ossie surface, and
       // `constraints` is an extended-profile-only key, so the two never
       // co-occur. See Constraint.
     }).superRefine(rejectExpressionBody);

// Refuses the removed `expression` body, naming the constraint and saying where
// the rule goes instead. A hard error rather than a dropped key: a rule the
// author stated and the loader silently ignored is a guard that stops guarding.
function rejectExpressionBody(
    c: {name?: string, expression?: unknown}, ctx: z.RefinementCtx): void {
  if (c.expression === undefined) return;
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    path: ['expression'],
    message: `constraint '${c.name}' states an expression. A constraint ` +
        `states its rule as a judgment, in words, and nothing evaluates an ` +
        `expression. Restate the rule under 'judgment' and give it an ` +
        `'on_violation'.`,
  });
}

const deploymentSchema =
    z.object({
       name: z.string(),
       target: z.string().min(1),
       profile: z.string().min(1).optional(),
     }).strict();

const modelBase = z.object({
  name: z.string(),
  description: z.string().optional(),
  ai_context: aiContextSchema.optional(),
  ...extensionsSuperset,
  datasets: z.array(datasetBase).min(1),
  relationships: z.array(relationshipSchema).optional(),
  metrics: z.array(metricSchema).optional(),
  // Named deployment targets (GOOGLE_VERSION only).
  deployments: z.array(deploymentSchema).optional(),
  // Model-level write operations, also GOOGLE_VERSION only (see actionSchema).
  actions: z.array(actionSchema).optional(),
  constraints: z.array(constraintSchema).optional(),
});


// Builds the document schema for one (bindingOptional, version) combination.
// Every object is `.strict()`, so an unknown key is a hard error rather than
// silently dropped. Two axes shape it:
//   - the flavor of `version` selects the extension surface, and the messages
//     name `version` and its Google-flavor version. Under the extended
//     profile the native keys (`extends`, `abstract`, `deployments`, metric
//     `entity`) are accepted; under vanilla Ossie they are not.
//     (`entities` is folded to `datasets` before validation, so it is never a
//     schema key -- see normalizeDocumentSugars.)
//   - `bindingOptional` relaxes the source rule: when false (any push with a
//     graph leg) each concrete dataset must name a `source`; when true (a
//     Knowledge-Catalog-only push) it is optional, so a purely logical model
//     loads. The abstract+source contradiction is rejected either way. Fields
//     are never required to carry an `expression`: a field with no `expression`
//     is simply unbound (there is no separate flag), and the availability pass
//     prunes it before generation -- so it is not a load error under either
//     `bindingOptional`.
function buildDocumentSchema(bindingOptional: boolean, version: FormatVersion) {
  const extended = flavorOf(version) === 'google';
  const ossie03 = isOssie03Version(version);
  const placement = FLAVOR_PLACEMENT[flavorOf(version)];
  const extensions = extensionsKeysOf(version);
  // The five data levels take this flavor's ai_context; actions and
  // constraints are Google-only and keep the Google form.
  const aiContext = aiContextSchemaFor(extended);
  const exprSchema = ossie03 ? expression03Schema : expressionSchema;

  const field =
      z.object({
         name: z.string(),
         expression: exprSchema.optional(),
         // Validated per flavor in convertField (normalizeDataType).
         datatype: z.string().optional(),
         description: z.string().optional(),
         label: z.string().optional(),
         dimension: dimensionSchema.optional(),
         ai_context: aiContext.optional(),
         ...extensions,
       }).strict();

  const dataset =
      z.object({
         name: z.string(),
         source: z.string().optional(),
         primary_key: ossie03 ? z.array(z.string()).min(1).optional() :
                                z.array(z.string()).optional(),
         unique_keys: ossie03 ?
             z.array(z.array(z.string()).min(1)).min(1).optional() :
             z.array(z.array(z.string())).optional(),
         description: z.string().optional(),
         ai_context: aiContext.optional(),
         fields: z.array(field).optional(),
         ...extensions,
         // Inheritance (`extends`, `abstract`) is a native extension in the
         // extended profile only. Vanilla still declares both keys so the
         // refinement below can reject each with a message that names the
         // dataset and the fix, not a bare "unrecognized key".
         extends: placement.dataset.extends === 'native' ?
             z.array(z.string()).optional() :
             unlisted(z.unknown().optional()),
         abstract: placement.dataset.abstract === 'native' ?
             z.boolean().optional() :
             unlisted(z.unknown().optional()),
       })
          .strict()
          .superRefine((ds: any, ctx) => {
            if (placement.dataset.extends !== 'native' &&
                ds.extends !== undefined) {
              ctx.addIssue({
                code: 'custom',
                path: ['extends'],
                message: `dataset '${ds.name}': 'extends' is a ` +
                    `'${googleVersionOf(version)}' extension. Set 'extends' ` +
                    `in a ${googleBlockName(version)} on the ` +
                    `dataset, or set the document version to ` +
                    `'${googleVersionOf(version)}'.`,
              });
            }
            if (placement.dataset.abstract !== 'native' &&
                ds.abstract !== undefined) {
              ctx.addIssue({
                code: 'custom',
                path: ['abstract'],
                message: `dataset '${ds.name}': 'abstract' is a ` +
                    `'${googleVersionOf(version)}' extension. An abstract ` +
                    `dataset has no table, and every '${version}' dataset ` +
                    `needs a 'source'. A model that needs an abstract entity ` +
                    `uses '${googleVersionOf(version)}'.`,
              });
            }
            const abstract =
                placement.dataset.abstract === 'native' && ds.abstract === true;
            // In the Google flavor, a concrete (non-abstract) dataset must name
            // its backing table; only an abstract one may omit `source`. Relaxed
            // under bindingOptional. Vanilla has no `abstract` and requires
            // `source` unconditionally (see requireVanillaBindings).
            if (extended && !bindingOptional && !abstract &&
                ds.source === undefined) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['source'],
                message: sourceRequiredMessage(ds.name),
              });
            }
            // The converse is always contradictory: an abstract dataset has no
            // physical table, so a `source` on it would be silently ignored.
            // Reject it always.
            if (abstract && ds.source !== undefined) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['source'],
                message:
                    `entity '${ds.name}': an abstract entity has no table; ` +
                    `remove 'source', or drop 'abstract: true' to bind it to that table`,
              });
            }
            // A field with no `expression` is unbound -- there is no separate
            // flag. One logical model serves several stores from different
            // profiles, so it is not a load error under either
            // `bindingOptional`. validateDeployments rejects one on a concrete
            // leaf entity when a graph deployment uses the model file's own
            // bindings. An `expression` with no SQL is an
            // error: it binds the field to nothing. A vanilla document's string
            // form is reported by convertField instead (see
            // rejectVanillaShortFormExpression), since that form is the first
            // thing to fix.
            const checkExpr = (
                raw: ExpressionDoc|undefined, path: PropertyKey[],
                label: string, entity: string|undefined, fix: string) => {
              if (ossie03 && typeof raw === 'string') {
                ctx.addIssue({
                  code: z.ZodIssueCode.custom,
                  path,
                  message: bareString03Message(label, version),
                });
                return;
              }
              if (!extended && !ossie03 && typeof raw === 'string') return;
              const problem = noSqlProblem(raw, entity, ossie03);
              if (problem) {
                ctx.addIssue({
                  code: z.ZodIssueCode.custom,
                  path,
                  message: `${label}: ${problem}${fix}`,
                });
                return;
              }
              if (ossie03) {
                const sqlErr = ossieSqlError(raw, true);
                if (sqlErr) {
                  ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path,
                    message: `${label}: ${sqlErr}`,
                  });
                }
              }
            };
            const fieldFix = !ossie03 || extended ?
                `; write the field's SQL, or remove 'expression' to leave ` +
                    `the field unbound` :
                `; write the field's SQL`;
            (ds.fields ?? []).forEach((f: any, i: number) => {
              checkExpr(
                  f.expression, ['fields', i, 'expression'],
                  `field '${ds.name}.${f.name}'`, ds.name, fieldFix);
            });
          });

  const relationship =
      z.object({
         name: z.string(),
         from: z.string(),
         to: z.string(),
         from_columns: z.array(z.string()).min(1).optional(),
         to_columns: z.array(z.string()).min(1).optional(),
         // Vanilla rejects a relationship's description after the schema.
         description: placement.relationship.description === 'native' ?
             z.string().optional() :
             unlisted(z.unknown().optional()),
         ai_context: aiContext.optional(),
         ...extensions,
       })
          .strict()
          .superRefine((r, ctx) => {
            if ((r.from_columns === undefined) !==
                (r.to_columns === undefined)) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: halfBoundJoinMessage(r.name),
              });
            }
          });

  const metric =
      z.object({
         name: z.string(),
         expression: exprSchema,
         // Validated per flavor in convertMetric (normalizeDataType).
         datatype: z.string().optional(),
         description: z.string().optional(),
         ai_context: aiContext.optional(),
         ...extensions,
         // An authored anchor is a native extension: extended profile only.
         // Vanilla still declares the key so the refinement below can reject it
         // with a message that names the fix, not a bare "unrecognized key".
         entity: placement.metric.entity === 'native' ?
             z.string().optional() :
             unlisted(z.unknown().optional()),
       })
          .strict()
          .superRefine((mt, ctx) => {
            if (ossie03 && typeof mt.expression === 'string') {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['expression'],
                message: bareString03Message(`metric '${mt.name}'`, version),
              });
            } else if (extended || ossie03 || typeof mt.expression !== 'string') {
              // A metric's `expression` is required, so one with no SQL is an
              // error. A 0.2.0 vanilla string form is reported by convertMetric.
              const problem = noSqlProblem(mt.expression, undefined, ossie03);
              if (problem) {
                ctx.addIssue({
                  code: z.ZodIssueCode.custom,
                  path: ['expression'],
                  message: `metric '${mt.name}': ${problem}; write the ` +
                      `metric's SQL`,
                });
              } else if (ossie03) {
                const sqlErr = ossieSqlError(mt.expression, false);
                if (sqlErr) {
                  ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ['expression'],
                    message: `metric '${mt.name}': ${sqlErr}`,
                  });
                }
              }
            }
            if (placement.metric.entity === 'native' ||
                mt.entity === undefined) {
              return;
            }
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['entity'],
              message: `metric '${mt.name}': 'entity' is a ` +
                  `'${googleVersionOf(version)}' extension. A '${version}' ` +
                  `metric takes its dataset from the fields it reads, as in ` +
                  `'COUNT(orders.id)'. To anchor it explicitly, set 'entity' ` +
                  `in a ${googleBlockName(version)} on the ` +
                  `metric, or set the document version to ` +
                  `'${googleVersionOf(version)}'.`,
            });
          });

  // The same shape the superset uses, closed to unknown keys. Restating it
  // here is what let the two disagree: a key added to one and not the other
  // parses in the loader's own type and is rejected by the document schema,
  // which reports it as an unrecognized key on a line the author just wrote
  // out of the guide.
  const parameter = parameterSchema.strict();

  const action = z.object({
                    name: z.string().min(1),
                    description: z.string().min(1).optional(),
                    executor: executorSchema.nullish(),
                    parameters: z.array(parameter).optional(),
                    guards: z.array(z.string()).optional(),
                    affects: z.array(affectedConceptSchema).optional(),
                    ai_context: aiContextSchema.optional(),
                  }).strict();

  // `judgment` is optional here and required in fact, so validateConstraints
  // can name the constraint rather than a position in the document.
  // `expression` is the reserved name of the removed body; see
  // rejectExpressionBody, which is what turns it into a useful error.
  const constraint = z.object({
                        name: z.string().min(1),
                        expression: unlisted(z.unknown().optional()),
                        judgment: z.string().optional(),
                        description: z.string().min(1).optional(),
                        // What a violation does; required. See
                        // VIOLATION_EFFECTS.
                        on_violation: z.enum(VIOLATION_EFFECTS).optional(),
                        // How grave it is; no default. See
                        // CONSTRAINT_SEVERITIES.
                        severity: z.enum(CONSTRAINT_SEVERITIES).optional(),
                        ai_context: aiContextSchema.optional(),
                      })
                         .strict()
                         .superRefine(rejectExpressionBody);

  const modelExtensions = {
    ...(placement.model.deployments === 'native' ? {
      deployments: z.array(deploymentSchema).optional(),
    } :
                                                   {}),
    ...(placement.model.actions === 'native' ?
            {actions: z.array(action).optional()} :
            {}),
    ...(placement.model.constraints === 'native' ?
            {constraints: z.array(constraint).optional()} :
            {}),
  };
  const modelShape = {
    name: z.string(),
    description: z.string().optional(),
    ai_context: aiContext.optional(),
    datasets: z.array(dataset).min(1),
    relationships: z.array(relationship).optional(),
    metrics: z.array(metric).optional(),
    ...extensions,
    // Native extension keys: extended profile only. `actions`
    // and `constraints` are among them because vanilla Ossie has
    // neither construct and no `custom_extensions` encoding for
    // either, so under OSSIE_VERSION such a key is rejected as
    // unknown rather than silently dropped.
    ...modelExtensions,
  };
  if (ossie03) {
    return z.object({version: z.string(), ...modelShape}).strict();
  }
  const model = z.object(modelShape).strict();

  return z
      .object({
        version: z.string(),
        // The format allows exactly one model per document.
        semantic_model:
            z.array(model).min(1).superRefine((models, ctx) => {
              if (models.length > 1) {
                ctx.addIssue({
                  code: z.ZodIssueCode.custom,
                  path: [1],
                  message: `a document declares one model; split '${
                      models[1].name}' into its own file`,
                });
              }
            }),
      })
      .strict();
}

// One immutable schema exists per (bindingOptional, version) combination, so
// each is built once, on first use, and reused rather than reconstructing the
// whole field/dataset/model/document graph (with fresh superRefine closures)
// on every fromDocument call.
const documentSchemas = new Map<string, z.ZodTypeAny>();
// Returns z.ZodTypeAny so the distinct strict object types collapse to one
// static type here; the document is re-typed as DocumentDoc after a successful
// parse (see fromDocument), which the convert functions consume.
function makeDocumentSchema(
    bindingOptional: boolean, version: FormatVersion): z.ZodTypeAny {
  const key = `${bindingOptional}-${version}`;
  let schema = documentSchemas.get(key);
  if (schema === undefined) {
    schema = buildDocumentSchema(bindingOptional, version);
    documentSchemas.set(key, schema);
  }
  return schema;
}

type Expression03ObjectDoc = z.infer<typeof expression03ObjectSchema>;
type ExpressionDoc = z.infer<typeof anyExpressionSchema>;
type DatasetDoc = z.infer<typeof datasetBase>;
type FieldDoc = z.infer<typeof fieldBase>;
type RelationshipDoc = z.infer<typeof relationshipSchema>;
type MetricDoc = z.infer<typeof metricSchema>;
type ModelDoc = z.infer<typeof modelBase>;
type ActionDoc = z.infer<typeof actionSchema>;
type ConstraintDoc = z.infer<typeof constraintSchema>;
type ParameterDoc = z.infer<typeof parameterSchema>;
type AffectedConceptDoc = z.infer<typeof affectedConceptSchema>;
type ExecutorDoc = z.infer<typeof executorSchema>;
// An extension block as the convert functions see it: `data` is JSON text in a
// 0.2.0.dev0 model and a mapping in a 0.3.0 model.
type CustomExtensionDoc = {vendor_name: string; data: CustomExtension['data']};
// The whole document, as the convert functions see it: `version` plus the
// superset model shape (every version's keys, each optional -- modelBase is the
// superset). Each of the four strict schemas validates to a subset of this, so
// they share this one static type once parsed.
type DocumentDoc = {
  version: string; semantic_model: ModelDoc[]
};
type AiContextDoc = z.infer<typeof aiContextSchema>;

// The AI-first `ai_context` normalized to the IR's common shape: a bare string
// is read as `instructions`; a structured object keeps its parts, custom
// members included. `examples` needs no filtering: the schema already rejected
// any non-string example.
function normalizeAiContext(ai: AiContextDoc|undefined): AiContext {
  if (ai === undefined) return {};
  if (typeof ai === 'string') return {instructions: ai};
  const out: AiContext = {};
  if (ai.instructions) out.instructions = ai.instructions;
  if (ai.synonyms && ai.synonyms.length)
    out.synonyms = [...new Set(ai.synonyms)];
  if (ai.examples && ai.examples.length) out.examples = ai.examples;
  if (ai.additionalProperties) {
    out.additionalProperties = ai.additionalProperties;
  }
  return out;
}

// Normalizes `ai_context` and returns it only when it carries something, so the
// IR omits empty aiContext objects. Custom members count: an `ai_context` that
// carries only those is not blank.
function aiContextOrUndefined(ai: AiContextDoc|undefined): AiContext|undefined {
  const ctx = normalizeAiContext(ai);
  return (ctx.instructions || ctx.synonyms || ctx.examples ||
          ctx.additionalProperties) ?
      ctx :
      undefined;
}

// Preserves vendor extension blocks verbatim on the IR (`vendor_name` ->
// `vendorName`; `data` kept as written, a vendor-serialized string in a
// 0.2.0.dev0 model or a mapping in a 0.3.0 model) so nothing is lost and a 1P
// round-trip stays lossless.
function toCustomExtensions(exts: CustomExtensionDoc[]|undefined):
    CustomExtension[]|undefined {
  if (!exts || !exts.length) return undefined;
  return exts.map(e => ({vendorName: e.vendor_name, data: e.data}));
}

// Composes a single description string from ordered parts, dropping empties.
// Parts are separated by blank lines so a base description and derived markers
// read as distinct paragraphs in the emitted metadata. AI-first annotations
// (instructions / synonyms / examples) are NOT folded in here — they are
// carried structurally on the IR (aiContext) so an emitter can route them to
// their own aspects.
function composeDescription(...parts: (string|undefined)[]): string|undefined {
  const kept = parts.map(p => (p === undefined ? undefined : p.trim()))
                   .filter((p): p is string => !!p);
  return kept.length ? kept.join('\n\n') : undefined;
}


// The vendor tag for Google-specific extension blocks.
export const GOOGLE_VENDOR = 'GOOGLE';

// A copy of `v` for a 0.3.0 document that structuredClone cannot copy, because
// YAML 1.1 parsed a value as a Symbol. Plain objects and arrays are copied, and
// each own key, `__proto__` included, is kept through defineProperty. Any other
// object, such as a Symbol's holder, is shared with `v`. The load refuses the
// Symbol once the models are converted (see symbolValueProblem).
function cloneWithSymbols(
    v: unknown, seen = new Map<object, unknown>()): unknown {
  if (typeof v !== 'object' || v === null) return v;
  if (seen.has(v)) return seen.get(v);
  if (Array.isArray(v)) {
    const out: unknown[] = [];
    seen.set(v, out);
    for (const item of v) out.push(cloneWithSymbols(item, seen));
    return out;
  }
  if (!isPlainRecord(v)) return v;
  const out: Record<string, unknown> = Object.create(Object.getPrototypeOf(v));
  seen.set(v, out);
  for (const [k, val] of Object.entries(v)) {
    Object.defineProperty(out, k, {
      value: cloneWithSymbols(val, seen),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

// Rewrites the author-friendly sugar forms into the canonical wire shape the
// schema validates, and rejects deprecated or flavor-mismatched model keys up
// front with actionable messages: the removed `deployment_target:` key,
// inline `profiles:` in either flavor, and `deployments:` or
// `entities:` in vanilla. Under the extended profile, `entities:` is rewritten
// to `datasets:`. Operates on the parsed document before validation. `version`
// is the version the document declares.
function normalizeDocumentSugars(
    doc: unknown, version: FormatVersion): unknown {
  if (!doc || typeof doc !== 'object') return doc;
  let cloned: any;
  try {
    cloned = structuredClone(doc);
  } catch (err) {
    if (!isOssie03Version(version)) throw err;
    cloned = cloneWithSymbols(doc);
  }
  if (isOssie03Version(version)) {
    if ('semantic_model' in cloned) {
      throw new SemanticModelError(
          `Semantic model load error: Document is a '${version}' file with a ` +
          `'semantic_model' list; such a file holds its model at the ` +
          `document root. Move the model's keys to the root in place of ` +
          `'semantic_model'.`);
    }
    normalizeModelSugars(cloned, version);
    return cloned;
  }
  const models = cloned.semantic_model;
  if (!Array.isArray(models)) return cloned;
  for (const m of models) {
    if (m && typeof m === 'object') {
      normalizeModelSugars(m, version);
    }
  }
  return cloned;
}

function normalizeModelSugars(m: any, version: FormatVersion): void {
  const label = typeof m.name === 'string' ? `model '${m.name}'` : 'model';
  const extended = flavorOf(version) === 'google';
  const placement = FLAVOR_PLACEMENT[flavorOf(version)];

  // `deployment_target` has been replaced by the named `deployments:` list in
  // the extended profile (and was never in vanilla).
  if (m.deployment_target !== undefined) {
    if (!extended) {
      throw new SemanticModelError(
          `Semantic model load error: ${label}: 'deployment_target' is not ` +
          `in the open format ('${version}'); ` +
          `${deploymentsVersionHint(version)}`);
    }
    if (m.deployments !== undefined) {
      throw new SemanticModelError(
          `Semantic model load error: ${label}: 'deployment_target' is no ` +
          `longer supported; remove it, and list its target under ` +
          `'deployments' if it is not there already.`);
    }
    const target = typeof m.deployment_target === 'string' ?
        asResourceName(m.deployment_target) :
        '<target>';
    throw new SemanticModelError(
        `Semantic model load error: ${label}: 'deployment_target' is no ` +
        `longer supported; migrate to the named 'deployments' list:\n` +
        `  deployments:\n` +
        `    - name: default\n` +
        `      target: ${target}`);
  }

  if (placement.model.deployments !== 'native' && m.deployments !== undefined) {
    throw new SemanticModelError(
        `Semantic model load error: ${label}: 'deployments' is not in the ` +
        `open format ('${version}'); ${deploymentsVersionHint(version)}`);
  }

  // In the Google flavor, binding profiles live in sidecar files
  // (`<model>.profile.<name>.yaml`); in vanilla they live in a GOOGLE block on
  // the model. Neither flavor takes a native `profiles:` key on the model.
  if (m.profiles !== undefined) {
    if (placement.model.profiles === 'file') {
      throw new SemanticModelError(
          `Semantic model load error: ${label}: inline 'profiles' are not ` +
          `supported in a '${version}' document; ` +
          `${profileFileAdvice(m.name)}.`);
    }
    throw new SemanticModelError(
        `Semantic model load error: ${label}: 'profiles' is not in the ` +
        `open format ('${version}'); list 'profiles' in a ` +
        `${googleBlockName(version)} on the model, or set ` +
        `version: '${googleVersionOf(version)}' and ` +
        `${profileFileAdvice(m.name)}.`);
  }

  // `entities` is a native alias for `datasets`, accepted only under the
  // extended profile. Under vanilla Ossie the key is unknown; surface a clear
  // message here rather than the strict schema's generic "unrecognized key".
  if (m.entities !== undefined) {
    if (!extended) {
      throw new SemanticModelError(
          `Semantic model load error: ${label}: 'entities' is a ` +
          `'${googleVersionOf(version)}' extension; use 'datasets', or set ` +
          `the document version to '${googleVersionOf(version)}'.`);
    }
    if (m.datasets !== undefined) {
      throw new SemanticModelError(
          `Semantic model load error: ${label}: set either ` +
          `'entities' or 'datasets', not both (they are the same key).`);
    }
    m.datasets = m.entities;
    delete m.entities;
  }
}

// The advice for the binding profiles of the model named `name` in the Google
// flavor, which keeps each in its own `<model>.profile.<name>.yaml` file.
function profileFileAdvice(name: unknown): string {
  const modelFile = typeof name === 'string' ? name : '<model>';
  return `write each binding profile in its own sidecar file ` +
      `'${modelFile}.profile.<name>.yaml'`;
}

// The levels an extension block may sit on.
type ExtensionLevel = 'model'|'dataset'|'field'|'relationship'|'metric';

// True when `vendorName` names the GOOGLE vendor, in any letter case.
export function isGoogleVendor(vendorName: unknown): boolean {
  return typeof vendorName === 'string' &&
      vendorName.toUpperCase() === GOOGLE_VENDOR;
}

// True when a block list names the GOOGLE vendor.
export function hasGoogleBlock(
    exts: ReadonlyArray<{vendor_name?: unknown}>|undefined): boolean {
  return !!exts?.some(e => isGoogleVendor(e.vendor_name));
}

// The keys of the object a GOOGLE block sits on that carriesNativeKeysOnly
// and googleBlockAdvice read. Import passes a document no schema has checked,
// so each is unknown.
interface BlockOwnerDoc {
  name?: unknown;
  source?: unknown;
  primary_key?: unknown;
  unique_keys?: unknown;
  fields?: unknown;
}

// Whether the dataset document `ds` names part of a table: a `source`, a
// `primary_key` or `unique_keys`, or a field with an `expression`. An abstract
// entity has no table, so it can have none of them: the load refuses a
// `source` on one, and validate.ts inheritanceRuleErrors refuses the others.
// Once the 0.3.0 schema has checked `ds`, a key list it names is not empty and
// a field with an `expression` is bound, so this reads what those rules read.
function namesTablePart(ds: BlockOwnerDoc): boolean {
  return ds.source !== undefined || ds.primary_key !== undefined ||
      ds.unique_keys !== undefined ||
      (Array.isArray(ds.fields) &&
       ds.fields.some(f => isRecord(f) && f.expression !== undefined));
}

// Whether a Google-flavor file can write all that `data`, the data of one
// GOOGLE block on `owner` at `level`, carries as native keys there: `data` is
// a mapping with at least one key, and the Google flavor writes each of its
// keys natively at that level (see FLAVOR_PLACEMENT), such as `deployments`,
// `actions` and `constraints` on a model and `extends` and `abstract` on an
// entity. It cannot write `abstract: true` on an entity that names part of a
// table (see namesTablePart). Only `owner` is read: a relationship or metric
// on the entity, or a profile file that binds it, is refused later, in a
// message that names the entity.
export function carriesNativeKeysOnly(
    data: unknown, level: BlockLevel, owner: BlockOwnerDoc): boolean {
  if (!isRecord(data)) return false;
  const google =
      FLAVOR_PLACEMENT.google[level] as Record<string, ConstructPlacement>;
  const keys = Object.keys(data);
  return keys.length > 0 &&
      keys.every(k => Object.hasOwn(google, k) && google[k] === 'native') &&
      !(data.abstract === true && namesTablePart(owner));
}

// The advice for a GOOGLE block the Google flavor refuses, when it can write
// all the block carries as native keys.
const WRITE_NATIVE_KEYS = 'Everything it would carry is a native key in ' +
    'this flavor; write it as one.';

// The advice for a GOOGLE block with data `data` on `owner` at `level` that a
// 0.3.0 Google-flavor document refuses, following the words that refuse it:
// to write it as native keys when carriesNativeKeysOnly says so. A model's
// block that holds `profiles` is told to write each in a profile file (see
// profileFileAdvice), so its bindings are kept, and then to remove the block,
// or only `profiles` when the block holds more, whose advice the next load
// gives. An entity's block that holds `abstract: true` beside native keys,
// whose abstract write carriesNativeKeysOnly refuses, is told to remove only
// `abstract`, so the next load tells it to write the rest natively. Any other
// block is told to remove it.
function googleBlockAdvice(
    data: unknown, level: BlockLevel, owner: BlockOwnerDoc): string {
  if (carriesNativeKeysOnly(data, level, owner)) {
    return `. ${WRITE_NATIVE_KEYS}`;
  }
  if (level === 'model' && isRecord(data) && Object.hasOwn(data, 'profiles')) {
    return `; ${profileFileAdvice(owner.name)}, and remove ` +
        (Object.keys(data).length === 1 ? 'it.' : `'profiles' from it.`);
  }
  if (level === 'dataset' && isRecord(data) && data.abstract === true) {
    const {abstract: _, ...rest} = data;
    if (carriesNativeKeysOnly(rest, level, owner)) {
      return `; remove 'abstract' from it.`;
    }
  }
  return '; remove it.';
}

// Rejects a GOOGLE extension block where the flavor gives it no meaning. In
// the Google flavor that is everywhere: each thing a vanilla GOOGLE block
// carries is a native key there or goes in a profile file. In vanilla it is
// only a field, the one level the format defines no GOOGLE payload for.
// Third-party blocks are accepted at every level in both flavors. A 0.3.0
// Google-flavor model, whose block data is a mapping, gets one line for each
// GOOGLE block on the object, with googleBlockAdvice's advice for `owner`, the
// object. With more than one such block, each line names the block's entry;
// `indices` gives each block's 0-based position in the object's full block
// list when `exts` was filtered.
function rejectGoogleBlock(
    exts: CustomExtensionDoc[]|undefined, version: FormatVersion,
    level: ExtensionLevel, ctx: string, indices?: readonly number[],
    owner: BlockOwnerDoc = {}): void {
  if (!hasGoogleBlock(exts)) return;
  const google = flavorOf(version) === 'google';
  const key = extensionsKey(version);
  if (google && level === 'field') {
    throw new SemanticModelError(
        `Semantic model load error: ${ctx}: a '${GOOGLE_VENDOR}' ` +
        `${key} block is not accepted on a field; the format ` +
        `defines no field-level ${GOOGLE_VENDOR} extension.`);
  }
  if (google && isOssie03Version(version)) {
    const blocks = exts!.map((e, i) => ({e, at: indices?.[i] ?? i}))
                       .filter(({e}) => isGoogleVendor(e.vendor_name));
    const lines = blocks.map(({e, at}) => {
      const block = blocks.length === 1 ?
          `a '${GOOGLE_VENDOR}' ${key} block` :
          `the '${GOOGLE_VENDOR}' block at entry ${at + 1} of '${key}'`;
      return `${ctx}: ${block} is not accepted in a '${version}' document` +
          googleBlockAdvice(e.data, level as BlockLevel, owner);
    });
    throw new SemanticModelError(
        `Semantic model load error: ${lines.join('\n')}`);
  }
  if (google) {
    throw new SemanticModelError(
        `Semantic model load error: ${ctx}: a '${GOOGLE_VENDOR}' ` +
        `${key} block is not accepted in a '${version}' document. ` +
        WRITE_NATIVE_KEYS);
  }
  if (level === 'field') {
    throw new SemanticModelError(
        `Semantic model load error: ${ctx}: a '${version}' document ` +
        `cannot carry a '${GOOGLE_VENDOR}' ${key} block on a ` +
        `field; the format defines a ${GOOGLE_VENDOR} payload only on a ` +
        `model, dataset, relationship or metric.`);
  }
}

// Rejects the first value extensionDataProblems refuses in the data of a block
// among `exts`, the extension blocks of the object `ctx` in a 0.3.0 model of
// `version`, with the data as written when the load noted it (see
// WRITTEN_DATA). A 0.2.0.dev0 block's data is JSON text, which is not walked.
// `indices` gives each block's 0-based position in the object's full block list
// when `exts` was filtered.
function rejectBlockData(
    exts: CustomExtensionDoc[]|undefined, version: FormatVersion,
    ctx: string, indices?: readonly number[]): void {
  (exts ?? []).forEach(({data}, i) => {
    if (typeof data === 'string') return;
    const [found] = extensionDataProblems(data, WRITTEN_DATA.get(data));
    if (found) {
      throw new SemanticModelError(
          `Semantic model load error: ${ctx}: 'data' of entry ${
              (indices?.[i] ?? i) + 1} of '${
              extensionsKey(version)}' ${found.problem}; ${found.fix}.`);
    }
  });
}

// The levels a GOOGLE block carries keys on.
type BlockLevel = Exclude<ExtensionLevel, 'field'>;

// How the Google flavor validates each block key. A profile is read
// as a profile file is instead (readBlockProfiles).
const GOOGLE_BLOCK_SCHEMAS: Record<string, z.ZodTypeAny> = {
  deployments: z.array(deploymentSchema),
  extends: z.array(z.string()),
  description: z.string(),
  entity: z.string(),
};

// What the GOOGLE blocks on one object of a vanilla document carry.
interface GoogleBlockValues {
  profiles?: ProfileSpec[];
  deployments?: Array<z.infer<typeof deploymentSchema>>;
  extends?: string[];
  description?: string;
  entity?: string;
}

// Reads the GOOGLE blocks among `exts`, the extension blocks of the object
// `ctx` at `level`, and returns the values they carry and the blocks the object
// keeps. Only a vanilla document gives a GOOGLE block meaning, and
// rejectGoogleBlock rejects one in the Google flavor. A 0.2.0.dev0 block
// writes its data as JSON text, and a 0.3.0 block as a mapping, which YAML
// already refuses to give a key twice. Each key is validated as the Google
// flavor validates its native key, apart from `profiles`, whose entries are
// read as profile files are. A block that is read is not kept, so an object
// keeps its third-party blocks. Throws, naming the object, on a value
// rejectBlockData refuses, on JSON text that is not a JSON object or that sets
// a key twice, a key the level does not take, `abstract` included, a key two
// blocks both set, a value the Google flavor rejects, and a model's
// `deploymentTargets`, which `deployments` replaces. `owner` is the object,
// for rejectGoogleBlock.
function readGoogleBlocks(
    exts: CustomExtensionDoc[]|undefined, version: FormatVersion,
    level: BlockLevel, ctx: string, indices?: readonly number[],
    owner?: BlockOwnerDoc):
    {values: GoogleBlockValues; kept?: CustomExtension[]} {
  rejectGoogleBlock(exts, version, level, ctx, indices, owner);
  rejectBlockData(exts, version, ctx, indices);
  const error = (problem: string) =>
      new SemanticModelError(`Semantic model load error: ${ctx}: ${problem}`);
  const block = googleBlockName(version);
  const levelPlacement = FLAVOR_PLACEMENT[flavorOf(version)][level] as
      Record<string, ConstructPlacement>;
  const values: Record<string, unknown> = {};
  const kept: CustomExtension[] = [];
  for (const e of exts ?? []) {
    if (!isGoogleVendor(e.vendor_name)) {
      kept.push({vendorName: e.vendor_name, data: e.data});
      continue;
    }
    let data: unknown = e.data;
    if (typeof e.data === 'string') {
      try {
        data = JSON.parse(e.data);
      } catch {
        // Reported below, as data that is not an object is.
      }
      if (!isRecord(data)) {
        throw error(`the 'data' of a ${block} must be a JSON object.`);
      }
      // JSON.parse keeps the last of a repeated key. The YAML a native key is
      // read from rejects a repeated key, so a block does too.
      if (setsAKeyTwice(e.data)) {
        throw error(
            `the 'data' of a ${block} sets a key twice; set each key once.`);
      }
    }
    for (const [key, value] of Object.entries(data as object)) {
      if (level === 'model' && key === 'deploymentTargets') {
        throw error(
            `'${key}' is no longer supported; use 'deployments' inside the ` +
            `${block} instead, for example ${
                typeof e.data === 'string' ?
                    `{"deployments": [{"name": "default", "target": ` +
                        `"<target>"}]}` :
                    `deployments: [{name: default, target: <target>}]`}.`);
      }
      if (level === 'dataset' && key === 'abstract') {
        throw error(
            `a ${block} cannot declare 'abstract' in a '${version}' ` +
            `document. An abstract dataset has no table, and every ` +
            `'${version}' dataset needs a 'source'. A model that needs an ` +
            `abstract entity uses '${googleVersionOf(version)}'.`);
      }
      const allowed = Object.keys(levelPlacement)
                          .filter(k => levelPlacement[k] === 'block');
      if (!allowed.includes(key)) {
        throw error(
            `'${key}' is not a key a ${block} takes on a ${level}; it takes ` +
            `${allowed.map(k => `'${k}'`).join(' and ')}.`);
      }
      if (Object.hasOwn(values, key)) {
        throw error(
            `two ${block}s both set '${key}'; set it in one block` +
            (key === 'extends' ? `, listing every parent there.` : `.`));
      }
      if (key === 'profiles') {
        values.profiles = readBlockProfiles(value, error, ctx, version);
        continue;
      }
      const parsed = GOOGLE_BLOCK_SCHEMAS[key].safeParse(value);
      if (!parsed.success) {
        throw error(keyProblems(
            parsed.error, GOOGLE_BLOCK_SCHEMAS[key], key, value,
            `the ${block}`).replaceAll('\n', `\n${ctx}: `));
      }
      values[key] = parsed.data;
    }
  }
  return {
    values: values as GoogleBlockValues,
    kept: kept.length ? kept : undefined,
  };
}

// Reads a GOOGLE block's `profiles`: a list of profiles, each read as a profile
// file is. A name follows the rules the layout gives a profile file's name: it
// passes the profile rule in names.ts, it is not `default` in any letter case,
// and no two names are equal ignoring case.
function readBlockProfiles(
    value: unknown, error: (problem: string) => SemanticModelError,
    ctx: string, version: FormatVersion): ProfileSpec[] {
  const block = googleBlockName(version);
  if (!Array.isArray(value)) {
    throw error(`'profiles' in a ${block} must be a list.`);
  }
  const profiles = value.map(p => {
    if (!isRecord(p) || typeof p.name !== 'string') {
      throw error(
          `each profile in a ${block} must be a mapping with a 'name'.`);
    }
    if (nameProblem('profile', p.name)) {
      throw error(
          `profile name '${p.name}' in a ${block} is not valid; a profile ` +
          `name is a letter followed by up to 499 letters, digits, ` +
          `underscores and hyphens.`);
    }
    if (p.name.toLowerCase() === DEFAULT_PROFILE) {
      throw error(
          `a profile in a ${block} may not be named '${p.name}'; ` +
          `'${DEFAULT_PROFILE}' names the model's inline bindings.`);
    }
    // profileSpecOf rejects these two keys too, in words about a profile file.
    for (const key of ['version', 'semantic_model']) {
      if (p[key] !== undefined) {
        throw error(
            `profile '${p.name}' in a ${block} sets '${key}', which a ` +
            `profile may not set.`);
      }
    }
    try {
      return profileSpecOf(p, p.name, {version});
    } catch (err) {
      if (!(err instanceof SemanticModelError)) throw err;
      throw error(err.message);
    }
  });
  rejectDuplicateNames(profiles.map(p => p.name), 'profile name', ctx);
  const byLowerName = new Map<string, string>();
  for (const {name} of profiles) {
    const twin = byLowerName.get(name.toLowerCase());
    if (twin !== undefined) {
      throw error(
          `profiles '${twin}' and '${name}' in a ${block} name the same ` +
          `profile; profile names are unique ignoring case.`);
    }
    byLowerName.set(name.toLowerCase(), name);
  }
  return profiles;
}

// Whether the JSON text `data` sets a key twice.
export function setsAKeyTwice(data: string): boolean {
  return yaml.parseDocument(data, YAML_OPTIONS)
      .errors.some(err => err.code === 'DUPLICATE_KEY');
}

// Whether the JSON text `data` sets `profiles` twice, or sets a key twice
// inside its profiles.
function setsAProfilesKeyTwice(data: string): boolean {
  const doc = yaml.parseDocument(data, YAML_OPTIONS);
  if (!yaml.isMap(doc.contents)) return false;
  const pairs = doc.contents.items.filter(
      p => yaml.isScalar(p.key) && p.key.value === 'profiles');
  const range = yaml.isNode(pairs[0]?.value) ? pairs[0].value.range : undefined;
  return pairs.length > 1 ||
      (!!range && setsAKeyTwice(data.slice(range[0], range[1])));
}

// `v` as a list: a list as it is, one value as a list of it, and nothing as an
// empty list.
function asList(v: unknown): unknown[] {
  return Array.isArray(v) ? v : v === undefined || v === null ? [] : [v];
}

// The profiles the GOOGLE block `e` lists. When `mapping` is set, as in a
// 0.3.0 model, they are read only from data written as a mapping, as the load
// reads them. Otherwise they may be in data written as a JSON string or as a
// YAML mapping, or beside `vendor_name` with no data. `data` holds them as the
// data of a block that lists only them: a mapping when `mapping` is set, and
// JSON text otherwise. 'none' means the block lists no profiles. 'unread'
// means it has neither data nor profiles beside `vendor_name`, its data is not
// of a form read, or its profiles have no JSON form, as with a recursive
// alias.
function listedProfiles(e: Record<string, unknown>, mapping: boolean):
    {data: CustomExtension['data']}|'none'|'unread' {
  if (mapping && !isPlainRecord(e.data)) return 'unread';
  if (e.data == null && e.profiles === undefined) return 'unread';
  let data: unknown = e.data == null ? {profiles: e.profiles} : e.data;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      return 'unread';
    }
  }
  if (!isRecord(data)) return 'unread';
  if (data.profiles === undefined) return 'none';
  if (mapping) return {data: {profiles: data.profiles}};
  try {
    return {data: JSON.stringify({profiles: data.profiles})};
  } catch {
    return 'unread';
  }
}

/**
 * The profiles the model in a vanilla document carries in its GOOGLE blocks,
 * read as a load reads them, without loading the rest of the model. So a
 * caller finds a profile even in a model that does not load, as it finds a
 * profile file. Only the profiles in the model's GOOGLE blocks are read, and
 * the load reports a problem with any other key. Empty for a document whose
 * version does not keep a model's profiles in its GOOGLE blocks (see
 * keepsBlockProfiles), such as a Google-flavor document or one in a version
 * the load refuses.
 *
 * A profile's field binding that is not blank needs the SQL parser, so call
 * `loadSqlEngine()` first. Without it, this throws the parser's plain Error.
 *
 * In a 0.3.0 document, a GOOGLE block's profiles are read only from data
 * written as a mapping, as the load reads them. In a 0.2.0.dev0 document, a
 * GOOGLE block whose shape the load rejects is read too, and the load reports
 * its shape. Its profiles may be in data written as a JSON string or as a
 * YAML mapping, or listed beside `vendor_name` with no data. Throws
 * SemanticModelError on profiles a load rejects, on data that sets `profiles`
 * twice or a key twice inside them, and on data that is not a JSON object in
 * a block whose shape the load accepts.
 *
 * Text that is not valid YAML is read as far as it parses. A document whose
 * root keys are all strings, and that sets `version` once, to a string that
 * keepsBlockProfiles refuses, gives none when each YAML error is a key set
 * twice, an alias whose anchor is not set, an alias inside the value its anchor
 * names, or more aliases than a load expands. Otherwise its profiles are read
 * as in text that parses, and only when that reading is unambiguous. Each YAML
 * error is a key set twice, an alias whose anchor is not set, or an alias
 * inside the value its anchor names, since any other error, such as a bad
 * indent, can move the blocks, cut them short or change the version. The
 * document sets `version` once, to one keepsBlockProfiles accepts, and (in
 * 0.2.0dev) `semantic_model` at most once. Its model sets its extension blocks
 * (see extensionsKey) at most once, and each block that is a mapping sets
 * `vendor_name` once, to a string. A GOOGLE block sets `data` and `profiles`
 * at most once each, and holds no alias. Every key of a mapping on that path
 * is a string, so not an alias or a merge key, and no value on it is an alias.
 * No key is set twice inside the extension blocks. When any of these fails,
 * when a GOOGLE block cannot be read, or when a load rejects its profiles, it
 * throws the error a load reports for the text. So does a vanilla model whose
 * text has more aliases than a load expands, or a merge key whose value is not
 * a mapping.
 */
export function googleBlockProfiles(text: string): ProfileSpec[] {
  const parsed = yaml.parseDocument(text, YAML_OPTIONS);
  let doc: unknown;
  try {
    doc = documentValue(text, parsed);
  } catch (err: any) {
    return googleBlockProfilesPastYamlError(text, yamlErrorMessage(err, text));
  }
  return blockProfilesOf(doc, undefined, {document: parsed, text});
}

// Whether the model in a document of version `version` keeps its profiles in
// its GOOGLE blocks: the load accepts the version, and the version's flavor
// places profiles in a GOOGLE block (see FLAVOR_PLACEMENT).
export function keepsBlockProfiles(version: unknown): version is FormatVersion {
  return typeof version === 'string' && isFormatVersion(version) &&
      FLAVOR_PLACEMENT[flavorOf(version)].model.profiles === 'block';
}

// The profiles in the GOOGLE blocks of the model in the parsed document `doc`,
// read as googleBlockProfiles reads text that parses. When `unreadable` is
// set, a GOOGLE block whose profiles cannot be read throws it. `source` is the
// YAML document `doc` was parsed from and its text, when they are known, so a
// 0.3.0 model's profiles are checked with their text as a load checks them
// (see WRITTEN_DATA). The notes are removed before it returns.
function blockProfilesOf(
    doc: unknown, unreadable?: SemanticModelError,
    source?: {document: yaml.Document; text: string}): ProfileSpec[] {
  if (!isRecord(doc)) return [];
  const {version} = doc;
  if (!keepsBlockProfiles(version)) return [];
  // keepsBlockProfiles admits only a version the load accepts, so a 0.3.0
  // version holds its model at the root.
  const root = isOssie03Version(version);
  // The load rejects a `semantic_model` written as one mapping, and reports it.
  const m = root ? doc : asList(doc.semantic_model)[0];
  if (!isRecord(m)) return [];
  const blocks: CustomExtensionDoc[] = [];
  const indices: number[] = [];
  const noted: object[] = [];
  // The node of each block, for the notes. A block list written as one
  // mapping is read as one block, below, so its node is that mapping.
  let blockNodes: unknown[] = [];
  if (root && source) {
    const {document} = source;
    const list = resolved(
        document,
        nodeAt(document, resolved(document, document.contents),
               'nonportable_extensions'));
    blockNodes = yaml.isMap(list) ? [list] : nodeItems(document, list);
  }
  try {
    // The load rejects a block list written as one mapping, and reports it.
    // The mapping is read as one block.
    asList(m[extensionsKey(version)]).forEach((e, i) => {
      if (!isRecord(e) || !isGoogleVendor(e.vendor_name)) return;
      const ext = (root ? nonportableExtensionSchema : customExtensionSchema)
                      .safeParse(e);
      const listed = listedProfiles(e, root);
      if (listed === 'unread' && unreadable) throw unreadable;
      if (typeof listed === 'object') {
        // JSON text that sets `profiles` twice, or a key twice inside them, is
        // rejected as for any block.
        const data =
            typeof e.data === 'string' && setsAProfilesKeyTwice(e.data) ?
            e.data :
            listed.data;
        if (root && source && isRecord(data)) {
          const {document, text} = source;
          const node = nodeAt(document, blockNodes[i], 'data');
          WRITTEN_DATA.set(data, {node, document, text});
          noted.push(data);
        }
        blocks.push({vendor_name: GOOGLE_VENDOR, data});
        indices.push(i);
      } else if (listed === 'unread' && ext.success && !root) {
        // JSON text that is not a JSON object, rejected as for any block. In a
        // 0.3.0 document, data that is not a plain mapping is left to the
        // load, whose message names the block.
        blocks.push(ext.data as CustomExtensionDoc);
        indices.push(i);
      }
    });
    const label = typeof m.name === 'string' ? `model '${m.name}'` : 'model';
    return readGoogleBlocks(blocks, version, 'model', label, indices)
               .values.profiles ??
        [];
  } finally {
    for (const data of noted) WRITTEN_DATA.delete(data);
  }
}

// The profiles the model in a vanilla document carries in its GOOGLE blocks,
// when its text is not valid YAML. `parseError` is the error a load reports
// for the text. A document whose version is read past the error as another
// version gives none (see versionPastYamlError). Otherwise the profiles are
// read as in text that parses, when that reading is unambiguous (see
// blocksReadOneWay). When it is not, when a GOOGLE block cannot be read, or
// when a load rejects its profiles, throws the load's error for the text. The
// profiles are checked with the text they are read from, as in text that
// parses, so an unquoted date in one is refused here too.
function googleBlockProfilesPastYamlError(
    text: string, parseError: string): ProfileSpec[] {
  const yamlError = new SemanticModelError(
      `Semantic model load error: could not parse input: ${parseError}`);
  // An alias whose anchor is not set stays an alias here, so the checks see
  // it.
  const parsed = yaml.parseDocument(text, {...YAML_OPTIONS, uniqueKeys: false});
  const errors = yaml.parseDocument(text, YAML_OPTIONS).errors;
  const version = versionPastYamlError(parsed, errors);
  if (version !== undefined && !keepsBlockProfiles(version)) return [];
  if (version === undefined ||
      !blocksReadOneWay(parsed, errors, version as FormatVersion)) {
    throw yamlError;
  }
  let lenient: yaml.Document.Parsed;
  let doc: unknown;
  try {
    lenient = parseLeniently(text);
    doc = lenient.toJS();
  } catch {
    // More aliases than a load expands, or a merge key whose value is not a
    // mapping.
    throw yamlError;
  }
  try {
    return blockProfilesOf(doc, yamlError, {document: lenient, text});
  } catch (err) {
    if (err instanceof SemanticModelError) throw yamlError;
    throw err;
  }
}

/**
 * The `version` the model document `text` sets, as googleBlockProfiles reads
 * it. Valid YAML gives its version. Past a YAML error, the version is read
 * only when every root key is a string and the root sets `version` once, to a
 * string. Each error must be a key set twice, an alias whose anchor is not
 * set, an alias inside the value its anchor names, or more aliases than a
 * load expands. Undefined otherwise, and when the text sets no string version.
 */
export function modelDocumentVersion(text: string): string|undefined {
  let doc: unknown;
  try {
    doc = documentValue(text);
  } catch {
    return versionPastYamlError(
        yaml.parseDocument(text, {...YAML_OPTIONS, uniqueKeys: false}),
        yaml.parseDocument(text, YAML_OPTIONS).errors);
  }
  return isRecord(doc) && typeof doc.version === 'string' ? doc.version :
                                                             undefined;
}

// The value of `key` in `node`, read past a YAML error: undefined when `node`
// is not a mapping, does not set `key`, or writes `key` with no colon, as in
// `{data}`, and null when the mapping has a key that is not a string, such as
// an alias or a merge key, sets `key` twice, or gives it an alias.
function onlyValue(node: unknown, key: string): unknown {
  if (!yaml.isMap(node)) return undefined;
  if (!node.items.every(
          p => yaml.isScalar(p.key) && typeof p.key.value === 'string')) {
    return null;
  }
  const pairs = node.items.filter(p => (p.key as yaml.Scalar).value === key);
  if (pairs.length > 1 || yaml.isAlias(pairs[0]?.value)) return null;
  return pairs[0]?.value ?? undefined;
}

// The version a model document sets, read past a YAML error. `parsed` is the
// text parsed with keys set twice allowed, and `errors` are the errors of the
// strict parse. The version is read only when each error is a key set twice,
// every root key is a string, and the root sets `version` once, to a string.
// Any other YAML error can change the version or hide a second one.
function versionPastYamlError(
    parsed: yaml.Document.Parsed, errors: yaml.YAMLError[]): string|undefined {
  const version = onlyValue(parsed.contents, 'version');
  if (!yaml.isScalar(version) || typeof version.value !== 'string' ||
      errors.some(err => err.code !== 'DUPLICATE_KEY')) {
    return undefined;
  }
  return version.value;
}

// Whether a text of version `version` that is not valid YAML gives one reading
// of its model's GOOGLE blocks. `parsed` is the text parsed with keys set
// twice allowed, and `errors` are the errors of the strict parse, each a key
// set twice. In 0.2.0dev the document sets `semantic_model` at most once; in
// 0.3.0 the model sits at the root. Its model sets its extension blocks key
// (see extensionsKey) at most once, and each block that is a mapping sets
// `vendor_name` once, to a string. A GOOGLE block sets `data` and `profiles`
// at most once each, and holds no alias, since an alias may name an anchor set
// on a key set twice. Every key of a mapping on that path is a string, so not
// an alias or a merge key, and no value on it is an alias. No key is set twice
// inside the extension blocks.
function blocksReadOneWay(
    parsed: yaml.Document.Parsed, errors: yaml.YAMLError[],
    version: FormatVersion): boolean {
  let model: unknown;
  if (isOssie03Version(version)) {
    model = parsed.contents;
  } else {
    const models = onlyValue(parsed.contents, 'semantic_model');
    if (models === null) return false;
    model = yaml.isSeq(models) ? models.items[0] : models;
    if (yaml.isAlias(model)) return false;
  }
  const exts = onlyValue(model, extensionsKey(version));
  if (exts === null) return false;
  if (!yaml.isNode(exts)) return true;
  const [start, , end] = exts.range ?? [0, 0, 0];
  if (errors.some(err => err.pos[0] >= start && err.pos[0] < end)) {
    return false;
  }
  for (const block of yaml.isSeq(exts) ? exts.items : [exts]) {
    if (yaml.isAlias(block)) return false;
    if (!yaml.isMap(block)) continue;
    const vendor = onlyValue(block, 'vendor_name');
    if (!yaml.isScalar(vendor) || typeof vendor.value !== 'string') {
      return false;
    }
    if (!isGoogleVendor(vendor.value)) continue;
    if (onlyValue(block, 'data') === null ||
        onlyValue(block, 'profiles') === null || holdsAlias(block)) {
      return false;
    }
  }
  return true;
}

// Whether `node` holds an alias, as a key or a value at any depth.
function holdsAlias(node: yaml.Node): boolean {
  let found = false;
  yaml.visit(node, {
    Alias: () => {
      found = true;
      return yaml.visit.BREAK;
    },
  });
  return found;
}

// Ossie's Relationship has no `description` key and its objects are closed, so
// a vanilla document that writes one is no longer valid Ossie. The description
// is still expressible there, inside a GOOGLE block; say so, with the notation.
function rejectVanillaRelationshipDescription(
    r: RelationshipDoc, version: FormatVersion): void {
  if (FLAVOR_PLACEMENT[flavorOf(version)].relationship.description ===
          'native' ||
      r.description === undefined) {
    return;
  }
  throw new SemanticModelError(
      `Semantic model load error: relationship '${r.name}': a ` +
      `'${version}' document cannot carry a plain 'description' on a ` +
      `relationship, since Ossie's Relationship has no such key. The ` +
      `description is still available; carry it in a ${GOOGLE_VENDOR} ` +
      `block on the relationship:\n` +
      `  ${extensionsKey(version)}:\n` +
      `    - vendor_name: ${GOOGLE_VENDOR}\n` +
      (isOssie03Version(version) ?
           `      data:\n        description: "..."\n` :
           `      data: '{"description": "..."}'\n`) +
      `or set the document version to '${googleVersionOf(version)}'.`);
}

// Ossie's schema requires a dataset's `source`, a field's `expression`, and a
// relationship's `from_columns` and `to_columns`. The Model Spec relaxes all
// three in the Google flavor only, so a vanilla document must bind all three,
// with or without `GOOGLE` blocks. `bindingOptional` does not relax this: it
// decides what a push needs, not what the document must say to be valid Ossie.
// `m` is the model of a vanilla document of `version`.
function requireVanillaBindings(m: ModelDoc, version: FormatVersion): void {
  const missing = (kind: string, name: string, key: string): never => {
    throw new SemanticModelError(
        `Semantic model load error: ${kind} '${name}': a ${version} ` +
        `document requires '${key}'. Only ${googleVersionOf(version)} lets ` +
        `a ${kind} leave it to a profile.`);
  };
  for (const ds of m.datasets) {
    if (ds.source === undefined) missing('dataset', ds.name, 'source');
    for (const f of ds.fields ?? []) {
      if (f.expression === undefined) {
        missing('field', `${ds.name}.${f.name}`, 'expression');
      }
    }
  }
  for (const r of m.relationships ?? []) {
    if (r.from_columns === undefined) {
      missing('relationship', r.name, 'from_columns');
    }
    if (r.to_columns === undefined) {
      missing('relationship', r.name, 'to_columns');
    }
  }
}

export function isRecord(v: unknown): v is Record<string, any> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Each model, entity, field, relationship and metric in a parsed document
// that carries an `ai_context`, with the label errors use for it, in the words
// of a model of `version`. Runs before schema validation, so it skips anything
// not shaped as expected.
export function*
    modelAiContexts(doc: unknown, version?: FormatVersion):
        Generator<{ai: Record<string, unknown>; label: string}> {
  const list = (v: unknown) => (Array.isArray(v) ? v : []);
  const named = (kind: string, name: unknown) =>
      typeof name === 'string' ? `${kind} '${name}'` : kind;
  const docVersion =
      version ?? (isRecord(doc) && typeof doc.version === 'string' ?
                      doc.version :
                      undefined);
  const models = !isRecord(doc) ? [] :
      isOssie03Version(docVersion) ? [doc] :
                                     list(doc.semantic_model);
  for (const m of models) {
    if (!isRecord(m)) continue;
    if (isRecord(m.ai_context)) {
      yield {ai: m.ai_context, label: named('model', m.name)};
    }
    for (const ds of [...list(m.datasets), ...list(m.entities)]) {
      if (!isRecord(ds)) continue;
      if (isRecord(ds.ai_context)) {
        yield {ai: ds.ai_context, label: named(entityWord(version), ds.name)};
      }
      for (const f of list(ds.fields)) {
        if (!isRecord(f) || !isRecord(f.ai_context)) continue;
        const label = typeof f.name === 'string' && typeof ds.name === 'string' ?
            `field '${ds.name}.${f.name}'` :
            'field';
        yield {ai: f.ai_context, label};
      }
    }
    for (const [items, kind] of [
           [m.relationships, 'relationship'], [m.metrics, 'metric'],
         ] as const) {
      for (const it of list(items)) {
        if (isRecord(it) && isRecord(it.ai_context)) {
          yield {ai: it.ai_context, label: named(kind, it.name)};
        }
      }
    }
  }
}

// Why a custom ai_context member named `__proto__` cannot load, or undefined.
// Schema validation drops that key as a guard against prototype pollution, so
// it is rejected here rather than lost without a word. Only member names are
// checked: a member's value is opaque and keeps any key. In the Google flavor
// a sibling of the standard members is an unrecognized key rather than a
// custom member. The message names its object in the words of a model of
// `words`.
function protoMemberError(
    doc: unknown, google: boolean, words: FormatVersion): string|undefined {
  const custom = (label: string) =>
      `${label}: custom ai_context member '__proto__' is not supported; ` +
      `rename it.`;
  for (const {ai, label} of modelAiContexts(doc, words)) {
    if (google && isRecord(ai.custom) && Object.hasOwn(ai.custom, '__proto__')) {
      return custom(label);
    }
    if (Object.hasOwn(ai, '__proto__')) {
      return google ?
          `${label}: ai_context has an unrecognized key '__proto__'.` :
          custom(label);
    }
  }
  return undefined;
}

/**
 * Loads YAML or JSON text (a document in the AI-first semantics format) into
 * the Semantic Model IR. `yaml.parseDocument` accepts JSON too, so both are
 * supported.
 *
 * A document with a field or metric expression that is not blank needs the SQL
 * parser, so call `loadSqlEngine()` first. Without it, this throws a plain
 * Error instead of a SemanticModelError. The Ossie parser reads an
 * OSSIE_SQL_2026 text without it.
 */
export function loadModels(text: string, opts: LoadOptions = {}): LoadResult {
  const parsed = yaml.parseDocument(text, YAML_OPTIONS);
  let doc: unknown;
  try {
    doc = documentValue(text, parsed);
  } catch (err: any) {
    throw new SemanticModelError(
        `Semantic model load error: could not parse input: ${
            yamlErrorMessage(err, text)}`);
  }
  const loaded = fromDocument(doc, opts, {document: parsed, text});
  // Checked once the rest of the load accepts the document, so each other
  // problem gets its own message first, and only when it holds a block.
  if (isRecord(doc) && typeof doc.version === 'string' &&
      isOssie03Version(doc.version) && holdsBlocks(doc)) {
    const problem =
        nonStringBlockKey(parsed, text, entityWord(loaded.models[0]));
    if (problem) {
      throw new SemanticModelError(`Semantic model load error: ${problem}`);
    }
  }
  return loaded;
}

// Whether `doc`, the value of a document with its model at the root, lists
// extension blocks on the model or on any of its entities, fields,
// relationships or metrics. It reads the value, in which aliases and merge
// keys are already applied, so it walks no YAML.
function holdsBlocks(doc: Record<string, unknown>): boolean {
  const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
  const entities = list(doc.datasets ?? doc.entities);
  const fields = entities.flatMap(e => isRecord(e) ? list(e.fields) : []);
  return [
    doc, ...entities, ...fields, ...list(doc.relationships),
    ...list(doc.metrics),
  ].some(o => isRecord(o) && Object.hasOwn(o, 'nonportable_extensions'));
}

// The node of the value of the string key `key` in the mapping `n` of
// `document`, as the document's value reads it (see mappingPairs). Undefined
// when `n` is not a mapping or has no such key.
function nodeAt(document: yaml.Document, n: unknown, key: string): unknown {
  return stringKeyNodes(document, n).get(key);
}

// The node of the value of each string key of the mapping `n` of `document`,
// as the document's value reads it (see mappingPairs), by key. Empty when `n`
// is not a mapping. A caller that reads many keys of one mapping reads this
// once, since mappingPairs reads every pair of the mapping each time.
function stringKeyNodes(
    document: yaml.Document, n: unknown): Map<string, unknown> {
  const nodes = new Map<string, unknown>();
  for (const {key, value} of mappingPairs(document, n)) {
    if (yaml.isScalar(key) && typeof key.value === 'string' &&
        !nodes.has(key.value)) {
      nodes.set(key.value, value);
    }
  }
  return nodes;
}

// The items of the list `n` of `document`, each read through an alias (see
// resolved). Empty when `n` is not a list.
function nodeItems(document: yaml.Document, n: unknown): unknown[] {
  n = resolved(document, n);
  return yaml.isSeq(n) ? n.items.map(item => resolved(document, item)) : [];
}

// An object that lists extension blocks, as blockOwners gives it.
interface BlockOwner {
  label: string;
  node: unknown;
  place: Array<string|number>;
}

// The objects that list extension blocks in the model at the root of the
// 0.3.0 document `document`: the model, each entity and each of its fields,
// each relationship and each metric, in that order. Each comes with its node,
// what a message calls it (`word` is what a message calls an entity), and its
// place in the model as the schema reads it, where the entities are under
// `datasets`.
function blockOwners(document: yaml.Document, word: string): BlockOwner[] {
  const name = (n: unknown) => {
    const v = nodeAt(document, n, 'name');
    return yaml.isScalar(v) ? String(v.value) : '';
  };
  const model = resolved(document, document.contents);
  const owners: BlockOwner[] =
      [{label: `model '${name(model)}'`, node: model, place: []}];
  const datasets = nodeAt(document, model, 'datasets') ??
      nodeAt(document, model, 'entities');
  for (const [i, ds] of nodeItems(document, datasets).entries()) {
    const dsName = name(ds);
    owners.push(
        {label: `${word} '${dsName}'`, node: ds, place: ['datasets', i]});
    for (const [j, f] of nodeItems(document, nodeAt(document, ds, 'fields'))
             .entries()) {
      owners.push({
        label: `field '${dsName}.${name(f)}'`,
        node: f,
        place: ['datasets', i, 'fields', j],
      });
    }
  }
  for (const [list, noun] of [['relationships', 'relationship'],
                              ['metrics', 'metric']]) {
    for (const [i, n] of nodeItems(document, nodeAt(document, model, list))
             .entries()) {
      owners.push({label: `${noun} '${name(n)}'`, node: n, place: [list, i]});
    }
  }
  return owners;
}

// Notes in WRITTEN_DATA the data of each extension block of `m`, the model at
// the root of the 0.3.0 document `document`, parsed from `text`, as the schema
// reads it, with that data as written. Returns the data it notes, which the
// caller removes from WRITTEN_DATA once it is done, so the IR does not keep
// the document.
function noteWrittenData(
    m: unknown, document: yaml.Document, text: string): object[] {
  const noted: object[] = [];
  for (const {node, place} of blockOwners(document, '')) {
    let owner: any = m;
    for (const k of place) owner = owner?.[k];
    const blocks = isRecord(owner) ? owner.nonportable_extensions : undefined;
    if (!Array.isArray(blocks)) continue;
    nodeItems(document, nodeAt(document, node, 'nonportable_extensions'))
        .forEach((block, i) => {
          const data = isRecord(blocks[i]) ? blocks[i].data : undefined;
          if (!isRecord(data)) return;
          WRITTEN_DATA.set(
              data, {node: nodeAt(document, block, 'data'), document, text});
          noted.push(data);
        });
  }
  return noted;
}

// The first key in the data of an extension block of the model at the root of
// `document`, parsed from `text`, that is not a string, as a problem naming
// its object. Undefined when there is none. YAML reads a key such as `1`,
// `true` or `null` as a number, a boolean or null, and the document's value
// turns it into a string, so two keys can become one and a value is lost.
// spec.md says the keys under `data` are strings. A key YAML 1.1 reads as a
// date, binary data, an ordered mapping or a set is not one either, whichever
// YAML version the document declares (see yaml11Kind), as a value of those
// kinds is refused. A key tagged !!merge is left to the merge rule (see
// mappingPairs): in a %YAML 1.1 document it merges, as YAML 1.1 reads it, and
// with no directive it is the string <<, as YAML 1.2, which has no merge key,
// reads a plain << too. Each mapping's pairs are read as YAML 1.1 builds its
// value (see mappingPairs). `word` is what the message calls an entity.
function nonStringBlockKey(
    document: yaml.Document, text: string, word: string): string|undefined {
  // Explicit `?` block-mapping keys in yaml v2 can report a range that starts
  // after the first pair's key, so widen the span to cover direct children.
  const nodeSpan = (node: unknown): [number, number]|undefined => {
    if (!yaml.isNode(node) || !node.range) return undefined;
    let [start, end] = node.range;
    const children = yaml.isMap(node) ?
        node.items.flatMap(p => [p.key, p.value]) :
        yaml.isSeq(node) ?
        node.items.flatMap(i => yaml.isPair(i) ? [i.key, i.value] : [i]) : [];
    for (const child of children) {
      const span = nodeSpan(child);
      if (!span) continue;
      if (span[0] < start) start = span[0];
      if (span[1] > end) end = span[1];
    }
    return [start, end];
  };
  // The problem with the first key in `data`, the data of a block.
  const problem = (data: unknown): string|undefined => {
    if (data === undefined) return undefined;
    for (const {key, path} of documentPairs(document, data)) {
      // YAML 1.1 reads a string key such as 2024-01-01 as a date. 'other' is
      // the kind of a !!merge tag, left to the merge rule.
      const kind = yaml11Kind(document, key);
      const string = yaml.isScalar(key) && typeof key.value === 'string';
      if (string && (kind === undefined || kind === 'other')) continue;
      const at = dataPathText(path);
      const span = nodeSpan(key);
      // A key written over lines reads on one line.
      const written = span ?
          text.slice(span[0], span[1]).trim().replace(/\s*\n\s*/g, ' ') :
          '';
      const value = yaml.isScalar(key) ? key.value : key;
      const read = yaml.isMap(value)  ? 'a mapping' :
          yaml.isSeq(value)           ? 'a list' :
          value === null              ? 'null' :
          typeof value === 'number'   ? 'a number' :
          typeof value === 'boolean'  ? 'a boolean' :
          NON_JSON[string && kind ? kind : nonJsonKindOf(value)].kind;
      return `has ${written ? `the key ${written}` : 'an empty key'}${
          at ? ` in '${at}'` : ''}, which YAML reads as ${read}; write the ` +
          `key as a quoted string with no tag`;
    }
    return undefined;
  };
  for (const {label, node} of blockOwners(document, word)) {
    const blocks =
        nodeItems(document, nodeAt(document, node, 'nonportable_extensions'));
    for (const [i, block] of blocks.entries()) {
      const found = problem(nodeAt(document, block, 'data'));
      if (found) {
        return `${label}: 'data' of entry ${i + 1} of ` +
            `'nonportable_extensions' ${found}.`;
      }
    }
  }
  return undefined;
}

// The first value in `doc`, the document of a 0.3.0 model, that YAML 1.1 read
// as a Symbol, such as a custom ai_context member tagged `!!merge`, as a
// problem naming its object. Undefined when there is none. Such a value has no
// JSON form, so the model could not be written or pushed. `word` is what the
// message calls an entity. A value under an object's `ai_context` is named as
// a member of it, and any other by its path under its object, as
// dataPathText writes it.
function symbolValueProblem(doc: unknown, word: string): string|undefined {
  // The keys and list positions from `v` to the first Symbol under it.
  const seen = new Set<object>();
  const find = (v: unknown, path: PropertyKey[]): PropertyKey[]|undefined => {
    if (typeof v === 'symbol') return path;
    if (typeof v !== 'object' || v === null || seen.has(v)) return undefined;
    seen.add(v);
    // A YAML 1.1 ordered mapping reads as a Map and a set as a Set, whose keys
    // (a Set's members) may hold a Symbol too. Such a key is named by the path
    // of its Map or Set.
    if (v instanceof Map || v instanceof Set) {
      for (const key of v.keys()) {
        if (find(key, path)) return path;
      }
    }
    const entries = Array.isArray(v) ? [...v.entries()] :
        v instanceof Map ? [...v.entries()].map(([k, x]) => [String(k), x]) :
        v instanceof Set ? [] :
                           Object.entries(v);
    for (const [k, x] of entries) {
      const found = find(x, [...path, k]);
      if (found) return found;
    }
    return undefined;
  };
  const path = find(doc, []);
  if (!path) return undefined;
  // The name of the object at `keys` in `doc`.
  const name = (keys: PropertyKey[]) =>
      String(keys.reduce<any>((o, k) => o?.[k as any], doc)?.name ?? '');
  const [list, i, sub, j] = path;
  let owner = `model '${name([])}'`;
  let rest = path;
  if ((list === 'datasets' || list === 'entities') && typeof i === 'number') {
    [owner, rest] = sub === 'fields' && typeof j === 'number' ?
        [`field '${name([list, i])}.${name([list, i, sub, j])}'`,
         path.slice(4)] :
        [`${word} '${name([list, i])}'`, path.slice(2)];
  } else if (
      ['relationships', 'metrics', 'actions', 'constraints'].includes(
          String(list)) &&
      typeof i === 'number') {
    // The noun is the list's name less its final s.
    [owner, rest] =
        [`${String(list).slice(0, -1)} '${name([list, i])}'`, path.slice(2)];
  }
  const where = rest[0] === 'ai_context' && rest.length > 1 ?
      `ai_context member '${dataPathText(rest.slice(1))}'` :
      `'${dataPathText(rest)}'`;
  return `${owner}: ${where} holds a YAML 1.1 value with no JSON form; ` +
      `write it as a plain value.`;
}

/**
 * Converts an already-parsed document object into the Semantic Model IR. Throws
 * on a structurally invalid document; softer, lossy conversions are reported in
 * `warnings` rather than thrown.
 *
 * `source` is the YAML document `doc` was parsed from and its text, when
 * there is one. A 0.3.0 load then refuses, in the data of an extension block,
 * a number whose written value the double it reads does not keep, and a value
 * YAML 1.1 reads as a kind JSON does not have that the document's own read
 * gave as a JSON value, such as an unquoted 2024-01-01 with no %YAML 1.1
 * directive (see extensionDataProblems).
 */
export function fromDocument(
    doc: unknown, opts: LoadOptions = {},
    source?: {document: yaml.Document; text: string}): LoadResult {
  // With the 0.3 flag off, only `kcmd import` reads a model at the document
  // root, so the load error says to run it on a file rootModelVersion finds,
  // which import converts.
  const advice = rootModelVersion(doc) ? IMPORT_ADVICE : undefined;
  const version = readVersion(doc, advice, opts.callVersionUnknown);
  const extended = flavorOf(version) === 'google';
  const proto =
      protoMemberError(doc, extended, opts.messageFlavor ?? version);
  if (proto) {
    throw new SemanticModelError(`Semantic model load error: ${proto}`);
  }

  const normalized = normalizeDocumentSugars(doc, version);
  const schema = makeDocumentSchema(opts.bindingOptional ?? false, version);
  const ossie03 = isOssie03Version(version);
  const result = schema.safeParse(normalized);
  if (!result.success) {
    throw new SemanticModelError(`Semantic model load error: ${
        schemaProblems(result.error.issues, {
          schema, doc: normalized, authored: doc, extended, ossie03,
          subject: 'the document', words: opts.messageFlavor,
        })}${advice ? `\n${advice}` : ''}`);
  }

  const warnings: string[] = [];
  const rawModels = ossie03 ? [result.data as ModelDoc] :
                              (result.data as DocumentDoc).semantic_model;
  // The block data the conversion reads with its text, noted only while it
  // runs (see noteWrittenData).
  const noted = ossie03 && source && isRecord(doc) && holdsBlocks(doc) ?
      noteWrittenData(result.data, source.document, source.text) :
      [];

  let models: SemanticModel[];
  try {
    models = rawModels.map(m => convertModel(m, version, opts, warnings));
  } finally {
    for (const data of noted) WRITTEN_DATA.delete(data);
  }
  // Checked once the models are converted, so a value of a key with a schema
  // gets its own message first. A 0.2.0.dev0 load refuses such a value
  // earlier, when normalizeDocumentSugars copies the document.
  if (ossie03) {
    const problem =
        symbolValueProblem(doc, entityWord(opts.messageFlavor ?? version));
    if (problem) {
      throw new SemanticModelError(`Semantic model load error: ${problem}`);
    }
  }
  return {models, warnings: [...new Set(warnings)]};
}

// Whether a dialect list takes its ANSI_SQL text for want of one in
// `preferred`. pickDialect picks by this and expressionWarning reads it, so
// the two cannot disagree.
function fallsBackToAnsi(
    dialects: ReadonlyArray<{dialect: string}>, preferred: string): boolean {
  return !dialects.some(d => d.dialect === preferred.toUpperCase()) &&
      dialects.some(d => d.dialect === FALLBACK_DIALECT);
}

// The table dialects whose database reads a double-quoted token as a string,
// as hasDoubleQuotedColumn finds it, each with that database's name for a
// message. Every other dialect reads it as a name.
const DOUBLE_QUOTES_AS_TEXT: Record<string, string> = {
  BIGQUERY: 'BigQuery',
  SPANNER: 'Spanner',
  MYSQL: 'MySQL',
  DATABRICKS: 'Databricks',
};

// A field or metric as a warning names it in `ctx`, in `model`, whose
// document push's messages name `document`, with what the import the advice
// to add a BigQuery text suggests gives in `outcomes`. A metric reads fields
// as `entity.field`.
interface Subject {
  ctx: string;
  metric: boolean;
  model: Pick<
      SemanticModel, 'entities'|'version'|'messageFlavor'|'thirdPartyImport'>;
  document: string;
  outcomes?: TranspileOutcomes;
}

// The warning `item` gives on a table of `dialect`, in capitals, or undefined
// when it has text in that dialect. That is the double-quote warning on a
// dialect in DOUBLE_QUOTES_AS_TEXT, and otherwise the warning that it has no
// text the `preferred` dialect runs, ending with importHint's advice. Only that
// dialect gives it, and never for the string form. An ANSI_SQL text runs on
// every table, so it gives none.
function expressionWarning(
    item: Pick<
        Field,
        'sql'|'expression'|'dialects'|'stringForm'|'importedExpression'|
        'importedDialect'>,
    subject: Subject, dialect: string, preferred: string): string|undefined {
  const {ctx} = subject;
  const dialects = item.dialects ?? [];
  if (!dialects.length) {
    if (item.sql === undefined || dialect !== preferred.toUpperCase()) {
      return undefined;
    }
    return `${ctx}: no '${preferred}' or '${FALLBACK_DIALECT}' dialect, so a ${
               preferred} table cannot run its 'sql' expression${
        importHint(
            item, preferred.toUpperCase(), subject.model, subject.document,
            subject.outcomes)}`;
  }
  if (dialects.some(d => d.dialect === dialect)) return undefined;
  const ansi = dialects.find(d => d.dialect === FALLBACK_DIALECT);
  const database = DOUBLE_QUOTES_AS_TEXT[dialect];
  if (ansi && database && hasDoubleQuotedColumn(ansi.expression)) {
    const names = doubleQuotedNames(ansi.expression);
    const word = entityWord(subject.model);
    const reads = `${ctx}: ${database} reads ${
        listed(names.map(n => `"${n}"`))} in its '${
        FALLBACK_DIALECT}' expression as text; `;
    if (subject.metric) {
      const several = names.length > 1;
      return reads + `if you meant ${several ? 'fields' : 'a field'}, give ` +
          `it a '${dialect}' expression that names ${
                 several ? 'each' : 'it'} as '<${word}>.<field>'`;
    }
    return reads + `if you meant a column or a field, give it a '${
               dialect}' expression that names a column alone, in backticks ` +
        `if it needs quoting, and a field of the ${word} whose fields list ` +
        `holds this expression as '<${word}>.<field>'`;
  }
  if (item.stringForm || dialect !== preferred.toUpperCase()) return undefined;
  if (fallsBackToAnsi(dialects, preferred)) return undefined;
  const vendor = dialects.find(d => d.dialect !== FALLBACK_DIALECT);
  return `${ctx}: no '${preferred}' or '${FALLBACK_DIALECT}' dialect, so a ${
             preferred} table cannot run its '${vendor?.dialect}' expression${
      importHint(
          item, preferred.toUpperCase(), subject.model, subject.document,
          subject.outcomes)}`;
}

// Whether `entity`'s table runs SQL in `dialect`. An abstract entity runs
// none, and so does one whose table's dialect the load does not know.
function runsDialect(
    entity: Pick<Entity, 'abstract'|'authoredSource'|'dataSource'|'sourceDialect'>,
    dialect: string): boolean {
  return sourcesDialect({entities: [entity]}) === dialect.toUpperCase();
}

// The warning `item` gives on `table`, the table of `entity`:
// expressionWarning's when the load knows the table's dialect, or one saying
// the table has no text to run. With `textChecked`, the second is given only
// on a Cloud SQL, Spanner or third-party table no lookup has read. On a table
// of the `preferred` dialect, expressionWarning's warning already says so.
function tableWarning(
    item: Pick<
        Field,
        'sql'|'expression'|'dialects'|'stringForm'|'importedExpression'|
        'importedDialect'>,
    subject: Subject, table: TableDialects, entity: string, preferred: string,
    textChecked: boolean): string|undefined {
  const w = table.unread ?
      undefined :
      expressionWarning(item, subject, table.name, preferred);
  if (w || (textChecked && !table.unread && !table.guessed) ||
      !noTextFor(item, table.dialects)) {
    return w;
  }
  const own = table.dialects.map(d => `'${d}'`).join(', ');
  return `${subject.ctx}: no ${own} or '${FALLBACK_DIALECT}' dialect, so the ${
             table.name} table of ${
             entityWord(subject.model)} '${entity}' cannot run it`;
}

// The warning each field's expression gives on each entity whose table
// tableDialects gives. An inherited field is judged on each entity that
// inherits it, and named after that entity.
function fieldWarnings(
    model: SemanticModel, preferred: string, textChecked: boolean,
    document: string, outcomes?: TranspileOutcomes): string[] {
  return fieldsOnTables(model, true)
      .map(({entity: e, field: f, table}) => tableWarning(
               f, {
                 ctx: `field '${e.name}.${f.name}'`,
                 metric: false,
                 model,
                 document,
                 outcomes,
               },
               table, e.name, preferred, textChecked))
      .filter((w): w is string => w !== undefined);
}

// The warning `metric`'s expression gives on the tables of the entities
// metricTableEntities gives, in that order. On a table of the `preferred`
// dialect it is expressionWarning's; otherwise it is the first tableWarning a
// table gives.
function metricWarning(
    metric: Pick<
        Metric,
        'name'|'authoredEntity'|'sql'|'expression'|'dialects'|'stringForm'|
        'importedExpression'|'importedDialect'>,
    model: Pick<SemanticModel, 'version'|'messageFlavor'|'thirdPartyImport'>&
    {entities: Entity[]},
    preferred: string, impliedDialect: string|null|undefined, document: string,
    outcomes?: TranspileOutcomes): string|undefined {
  const entities = model.entities;
  const subject =
      {ctx: `metric '${metric.name}'`, metric: true, model, document, outcomes};
  const names = metricTableEntities(
      metric, entities.map(e => e.name), preferred, impliedDialect,
      model.version);
  const tables =
      entities.filter(e => names.includes(e.name))
          .sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name));
  if (tables.some(e => runsDialect(e, preferred))) {
    return expressionWarning(
        metric, subject, preferred.toUpperCase(), preferred);
  }
  for (const e of tables) {
    const table = tableDialects(e, true);
    const w = table &&
        tableWarning(metric, subject, table, e.name, preferred, false);
    if (w) return w;
  }
  return undefined;
}

// Infers the entities a metric's expressions reach across all dialect entries,
// and returns the warning the metric gives when an expression could not be
// parsed or when it states no `entity` and its expressions name none. An
// authored anchor, which vanilla writes in a GOOGLE block, settles which entity
// the metric belongs to, so a `COUNT(*)` with one is not warned about. An
// ANSI_SQL text whose `impliedDialect` no lookup read (null) is read as
// generic SQL, the closest reading there is. The warning uses the words and
// advice of a model of `version`, as messageVersion gives it.
export function inferMetricEntities(
    metric: Pick<
        Metric,
        'name'|'authoredEntity'|'sql'|'expression'|'importedExpression'|
        'importedDialect'|'dialects'>,
    entityNames: string[], preferred: string = DEFAULT_DIALECT,
    impliedDialect?: string|null, version?: FormatVersion):
    {referenced: string[]; warning?: string} {
  const ctx = `metric '${metric.name}'`;
  const ossie03 = isOssie03Version(version);
  const sources: Array<{text: string; dialect: string}> = [];
  if (metric.sql !== undefined) {
    sources.push({text: metric.sql, dialect: OSSIE_SQL});
  }
  for (const d of metric.dialects ?? []) {
    sources.push({text: d.expression, dialect: d.dialect});
  }
  if (!sources.length) {
    const text = metric.expression ?? metric.importedExpression ?? '';
    const dialect = metric.expression !== undefined ?
        preferred :
        (metric.importedDialect ?? preferred);
    if (text) sources.push({text, dialect});
  }
  const referenced: string[] = [];
  // The dialect of the first text that could not be parsed.
  let unparsed: string|undefined;
  for (const {text, dialect} of sources) {
    if (!text) continue;
    const cols = columnsForSource(text, dialect, impliedDialect ?? undefined);
    if (cols === undefined) {
      unparsed ??= dialect;
    } else {
      const mode = entryQuotedMatch(version, dialect);
      for (const e of entitiesReached(cols, entityNames, mode)) {
        if (!referenced.includes(e)) referenced.push(e);
      }
    }
  }
  if (metric.authoredEntity === undefined && !referenced.length) {
    const entityHint = version !== undefined && flavorOf(version) === 'ossie' ?
        `set 'entity' in a ${googleBlockName(version)} on the ` +
            `metric, or use version '${googleVersionOf(version)}' and set ` +
            `'entity' on the metric` :
        `set 'entity' on the metric`;
    // Ossie's grammar quotes a name in double quotes, and reserves ORDER.
    const quoting = unparsed === OSSIE_SQL ?
        (ossie03 ?
             'double-quote a reserved qualifier in upper case, such as "ORDER".amount' :
             'double-quote a reserved qualifier, such as "Order".amount') :
        'backtick-quote a reserved qualifier, such as `Date`.amount';
    return {
      referenced,
      warning: unparsed ?
          `${ctx}: expression could not be parsed; ${
              entityWord(version)} inference was skipped (${entityHint}, or ${
              quoting})` :
          `${ctx}: expression references no known ${entityWord(version)}; ` +
              `it may not be placeable downstream`,
    };
  }
  return {referenced};
}

// The entities whose tables run `metric`, of those named in `entityNames`: its
// authored anchor, then each entity inferMetricEntities finds its expressions
// reach. When it names none of them, every one in `entityNames`.
export function metricTableEntities(
    metric: Parameters<typeof inferMetricEntities>[0], entityNames: string[],
    preferred: string = DEFAULT_DIALECT,
    impliedDialect?: string|null, version?: FormatVersion): string[] {
  const {referenced} = inferMetricEntities(
      metric, entityNames, preferred, impliedDialect, version);
  const named = [...new Set([metric.authoredEntity, ...referenced])].filter(
      (n): n is string => n !== undefined && entityNames.includes(n));
  return named.length ? named : entityNames;
}

// Every warning a load gives about `model`'s entities and metrics, in the
// order a load gives them: each field's expression warning, then each
// metric's expression warning and its warning when it names no entity. A
// metric a profile excludes gives none.
// `textChecked` is LoadOptions.fieldTextChecked, and `document` and `outcomes`
// are LoadOptions.document and LoadOptions.transpileOutcomes. A profile
// changes only these; a load's other warnings, about actions, come after them.
export function entityAndMetricWarnings(
    model: SemanticModel, preferred: string = DEFAULT_DIALECT,
    textChecked = false, document = model.name,
    outcomes?: TranspileOutcomes): string[] {
  const entities = model.entities ?? [];
  const out = modelUniqueKeyWarnings(model);
  out.push(
      ...fieldWarnings(model, preferred, textChecked, document, outcomes));
  const entityNames = entities.map(e => e.name);
  const impliedDialect = sourcesDialect(model);
  const excluded = new Set(model.excludedMetrics);
  for (const m of model.metrics ?? []) {
    if (excluded.has(m.name)) continue;
    const {warning: mw} = inferMetricEntities(
        m, entityNames, preferred, impliedDialect, messageVersion(model));
    const w = metricWarning(
        m, {...model, entities}, preferred, impliedDialect, document, outcomes);
    if (w) out.push(w);
    if (mw) out.push(mw);
  }
  return [...new Set(out)];
}

// Reads and validates the top-level `version`. It is REQUIRED and must be one
// of the accepted values: the version selects which extension surface is legal,
// so it cannot be guessed, and a missing or unrecognized version is a hard load
// error rather than a warning (agreed with Dmitri). The errors name the
// versions the load accepts in the current state of the 0.3 flag. An unknown
// version's error says this kcmd does not support the version, or with
// `callVersionUnknown` that the version is unknown, and ends with `advice`
// when given. An Apache Ossie '0.3.0.dev0' document with neither `datasets`
// nor `semantic_model`, such as an Ossie ontology or mapping document, holds
// no semantic model, and its error says so.
function readVersion(
    doc: unknown, advice?: string, callVersionUnknown = false): FormatVersion {
  const version =
      (doc && typeof doc === 'object') ? (doc as any).version : undefined;
  const [vanilla, google] = currentVersions();
  if (typeof version !== 'string' || version.length === 0) {
    throw new SemanticModelError(
        `Semantic model load error: missing 'version'; declare ` +
        `'${vanilla}' (vanilla Ossie) or '${google}' (the ` +
        `extended profile) at the top level.`);
  }
  if (version === OSSIE_0_3_VERSION && isRecord(doc) &&
      !('datasets' in doc) && !('semantic_model' in doc) &&
      !(ossie03Enabled() && 'entities' in doc)) {
    throw new SemanticModelError(
        `Semantic model load error: the document has version ` +
        `'${OSSIE_0_3_VERSION}' and no 'datasets', so it holds no Apache ` +
        `Ossie semantic model. kcmd reads no other Ossie document, such as an ` +
        `ontology or a mapping.`);
  }
  if (!isFormatVersion(version)) {
    const problem = callVersionUnknown ?
        `unknown version '${version}'` :
        `version '${version}' is not supported by this kcmd`;
    throw new SemanticModelError(
        `Semantic model load error: ${problem}; expected '${vanilla}' ` +
        `or '${google}'.` + (advice ? ` ${advice}` : ''));
  }
  return version;
}

// The top-level `version` of the model document `doc` when it is a string
// that is not empty and is not a version this kcmd reads. The load refuses
// such a version (see readVersion). Undefined otherwise.
export function unsupportedVersion(doc: unknown): string|undefined {
  const version = isRecord(doc) ? doc.version : undefined;
  return typeof version === 'string' && version.length > 0 &&
          !isFormatVersion(version) ?
      version :
      undefined;
}

/**
 * With the 0.3 flag off, the version of `doc` when it holds an Ossie model at
 * the document root, with `datasets` and no `semantic_model`: an Apache Ossie
 * '0.3.0.dev0' file, or a '0.2.0.dev0' file as the Ossie converters write it.
 * Undefined for any other document, and always with the flag on, when a 0.3.0
 * model sits at the root as kcmd reads it.
 */
export function rootModelVersion(doc: unknown): string|undefined {
  if (ossie03Enabled()) return undefined;
  if (!isRecord(doc) || 'semantic_model' in doc || !('datasets' in doc)) {
    return undefined;
  }
  const {version} = doc;
  return version === OSSIE_0_3_VERSION || version === OSSIE_VERSION ?
      version :
      undefined;
}


// Rejects names that appear more than once within a scope. Uniqueness is
// required for a valid graph: a duplicate dataset, field, metric, or
// relationship name makes the generated nodes, properties, or edges ambiguous,
// so a duplicate is a hard load error (agreed with Dmitri) rather than a
// warning. With `ignoreCase`, two names that differ only in case are rejected
// too, naming the first-seen spelling.
function rejectDuplicateNames(
    names: string[], kind: string, scope: string, ignoreCase = false,
    asciiOnly = false): void {
  const seen = new Map<string, string>();
  for (const n of names) {
    const key = ignoreCase ? (asciiOnly ? lowerAscii(n) : n.toLowerCase()) : n;
    const first = seen.get(key);
    if (first !== undefined) {
      const collision =
          first === n ? '' : ` (case-insensitive collision with '${first}')`;
      throw new SemanticModelError(`${scope}: duplicate ${kind} '${n}'${
          collision}; names must be unique.`);
    }
    seen.set(key, n);
  }
}

/**
 * Rejects repeated entries (ASCII case-insensitive) in a 0.3.0 `primary_key`
 * or `unique_keys` entry. Shared by model files, profile files and GOOGLE-block
 * profiles.
 */
export function rejectDuplicateKeyEntries(
    entries: string[]|undefined, scope: string): void {
  if (!entries || entries.length < 2) return;
  rejectDuplicateNames(entries, 'entry', scope, true, true);
}

/**
 * The warnings a 0.3.0 `model` gives for each unique key that restates another
 * on the same entity, as its load gives them (see uniqueKeyWarnings). Empty
 * for any other version.
 */
export function modelUniqueKeyWarnings(model: SemanticModel): string[] {
  if (!isOssie03Version(model.version)) return [];
  const word = entityWord(model);
  return (model.entities ?? []).flatMap(
      e => uniqueKeyWarnings(e.uniqueKeys, `${word} '${e.name}'`));
}

// Warns when two unique keys on one dataset list the same entries in any order
// and ASCII letter case. A unique key equal to `primary_key` draws none: the
// spec warns only about "Two `unique_keys` definitions that name the same
// fields" (spec.md, Unique Keys), and its own example lists `order_id` both
// as `primary_key` and as a unique key.
function uniqueKeyWarnings(
    uniqueKeys: string[][]|undefined, ctxLabel: string): string[] {
  if (!uniqueKeys || uniqueKeys.length < 2) return [];
  const warnings: string[] = [];
  const seen = new Map<string, number>();
  for (let i = 0; i < uniqueKeys.length; i++) {
    const uk = uniqueKeys[i];
    const sig = JSON.stringify([...new Set(uk.map(lowerAscii))].sort());
    const first = seen.get(sig);
    if (first !== undefined) {
      warnings.push(
          `${ctxLabel}: unique_keys entry ${i + 1} (${uk.join(', ')}) ` +
          `restates unique_keys entry ${first}; remove the duplicate.`);
    } else {
      seen.set(sig, i + 1);
    }
  }
  return warnings;
}

// Rejects a name that breaks its kind's pattern or length limit in a model of
// `version` (see names.ts), naming the scope it is in when one is given.
function rejectInvalidName(
    kind: NameKind, name: string, scope?: string, version?: string): void {
  const problem = nameProblem(kind, name, version);
  if (problem) {
    throw new SemanticModelError(scope ? `${scope}: ${problem}` : problem);
  }
}

function convertModel(
    m: ModelDoc, version: FormatVersion, opts: LoadOptions,
    warnings: string[]): SemanticModel {
  const dialect = opts.dialect ?? DEFAULT_DIALECT;
  const messageFlavor =
      opts.messageFlavor !== version ? opts.messageFlavor : undefined;
  const word = entityWord({version, messageFlavor});
  rejectInvalidName('model', m.name);

  const block = readGoogleBlocks(
      m[extensionsKey(version)], version, 'model', `model '${m.name}'`,
      undefined, m);
  // A dataset's GOOGLE blocks are read before the bindings are checked, so a
  // dataset that declares `abstract` in one is told that vanilla has no
  // abstract dataset, even when it names no `source`.
  const datasetBlocks = m.datasets.map(
      ds => readGoogleBlocks(
          ds[extensionsKey(version)], version, 'dataset',
          `${word} '${ds.name}'`, undefined, ds));
  if (flavorOf(version) === 'ossie') {
    requireVanillaBindings(m, version);
  }

  const entities = m.datasets.map(
      (ds, i) => convertDataset(
          ds, datasetBlocks[i], version, opts, warnings, dialect, word));
  rejectDuplicateNames(
      entities.map(e => e.name), `${word} name`, `model '${m.name}'`, true);

  const entityNames = entities.map(e => e.name);
  const entityNameSet = new Set(entityNames);

  const relationships = (m.relationships ?? []).map(
      r => convertRelationship(r, version, entityNameSet, word));
  rejectDuplicateNames(
      relationships.map(r => r.name), 'relationship name', `model '${m.name}'`,
      true);

  // A field is judged on each entity that inherits it too, so its warning
  // waits until every entity is read.
  const document = opts.document ?? m.name;
  warnings.push(...fieldWarnings(
      {name: m.name, version, messageFlavor, entities, relationships,
       metrics: [], thirdPartyImport: opts.thirdPartyImport},
      dialect, !!opts.fieldTextChecked, document, opts.transpileOutcomes));
  const impliedDialect = sourcesDialect({entities});
  const metrics = (m.metrics ?? []).map(
      mt => convertMetric(
          mt, version, messageFlavor, entities, warnings, dialect,
          impliedDialect, opts.thirdPartyImport, document,
          opts.transpileOutcomes));
  rejectDuplicateNames(
      metrics.map(mt => mt.name), 'metric name', `model '${m.name}'`, true);

  // Actions name both entities and relationships -- as affected concepts, and
  // as the concept a parameter projects its definition from -- so they are
  // converted after each is known.
  //
  // The lookup is the one validate uses, so a name resolves the same way in
  // both places, inheritance included. Resolving THROWS on an `extends` naming
  // an entity the model does not declare, which this loader is not the place to
  // report: it accepts such a model deliberately, and validate names the
  // failure once per model. So an unresolved view stands in -- but it is a view
  // in which NO entity has an inherited field, because the fallback drops
  // `extends` model-wide rather than from the one entity that broke. Warning
  // off it would tell an author that `Savings` does not declare `balance` when
  // `Savings extends Account` and `Account` declares it, sending them to fix
  // a parameter that is correct. So the projection warnings are withheld while
  // the view is degraded, and validate's one accurate line stands alone.
  const relationshipNameSet = new Set(relationships.map(r => r.name));
  let concepts: Map<string, DeclaredConcept>;
  let inheritanceResolved = true;
  try {
    concepts = declaredConceptFields(
        {name: m.name, version, entities, relationships, metrics});
  } catch {
    inheritanceResolved = false;
    concepts = declaredConceptFields({
      name: m.name,
      version,
      entities: entities.map(e => ({...e, extends: undefined})),
      relationships,
      metrics,
    });
  }
  const inheritedProblem = inheritanceResolved ?
      inheritedNoSqlProblems(
          entities, concepts,
          isOssie03Version(version) ?
              (f, entity) => noSqlProblem(expressionDocOf(f, '0.3'), entity, true) :
              undefined,
          word)[0] :
      undefined;
  if (inheritedProblem) {
    throw new SemanticModelError(`Semantic model load error: model '${
        m.name}': ${inheritedProblem}`);
  }
  const actions = (m.actions ?? [])
                      .map(
                          a => convertAction(
                              a, concepts, entityNameSet, relationshipNameSet,
                              warnings, inheritanceResolved));
  rejectDuplicateNames(
      actions.map(a => a.name), 'action name', `model '${m.name}'`);

  const constraints = (m.constraints ?? []).map(convertConstraint);
  rejectDuplicateNames(
      constraints.map(c => c.name), 'constraint name', `model '${m.name}'`);

  const deploymentDocs = m.deployments ?? block.values.deployments ?? [];
  for (const d of deploymentDocs) {
    rejectInvalidName('deployment', d.name, `model '${m.name}'`);
  }
  const deployments = deploymentDocs.map(d => ({
    name: d.name,
    target: d.target,
    ...(d.profile !== undefined ? {profile: d.profile} : {}),
  }));
  rejectDuplicateNames(
      deployments.map(d => d.name), 'deployment name', `model '${m.name}'`,
      true);
  const seenTargets = new Map<string, {name: string; target: string}>();
  for (const d of deployments) {
    const key = deploymentTargetKey(d.target);
    const first = seenTargets.get(key);
    if (first !== undefined) {
      const resource = first.target === d.target ?
          `the same resource '${d.target}'` :
          `the same resource: '${first.target}' and '${d.target}' name one ` +
              `graph, since Spanner and BigQuery read a graph name without ` +
              `regard to case`;
      throw new SemanticModelError(
          `Semantic model load error: model '${m.name}': deployments '${
              first.name}' and '${d.name}' target ${
              resource}; each deployment must target a distinct resource`);
    }
    seenTargets.set(key, {name: d.name, target: d.target});
  }

  const description = composeDescription(m.description);

  // `version` records the flavor the document was written in, so a consumer
  // (e.g. a pull) can return the model in that same flavor.
  const model: SemanticModel =
      {name: m.name, version, entities, relationships, metrics};
  if (messageFlavor) model.messageFlavor = messageFlavor;
  if (opts.thirdPartyImport) model.thirdPartyImport = true;
  if (actions.length) model.actions = actions;
  if (constraints.length) model.constraints = constraints;
  if (deployments.length) model.deployments = deployments;
  if (block.values.profiles?.length) model.profiles = block.values.profiles;
  if (description) model.description = description;
  const ai = aiContextOrUndefined(m.ai_context);
  if (ai) model.aiContext = ai;
  // The blocks the model keeps are carried verbatim.
  if (block.kept) model.customExtensions = block.kept;
  return model;
}

// Converts the dataset `ds`, whose GOOGLE blocks convertModel has read into
// `block`. Messages call it a `word`.
function convertDataset(
    ds: DatasetDoc, block: ReturnType<typeof readGoogleBlocks>,
    version: FormatVersion, opts: LoadOptions, warnings: string[],
    dialect: string, word: ReturnType<typeof entityWord>): Entity {
  rejectInvalidName(word, ds.name, undefined, version);
  const ctxLabel = `${word} '${ds.name}'`;
  // An abstract entity has no physical table, so it carries no source (empty
  // dataSource) and no key -- both are meaningless for a class never
  // materialized. Only a concrete entity's source is parsed.
  const parsedSource = ds.source !== undefined ?
      parseSource(ds.source, opts, ctxLabel, warnings, version) :
      undefined;
  const dataSource = parsedSource ? parsedSource.dataSource : '';
  const keys = ds.primary_key ?? [];
  if (isOssie03Version(version)) {
    rejectDuplicateKeyEntries(ds.primary_key, `${ctxLabel} primary_key`);
    (ds.unique_keys ?? []).forEach((uk, i) => {
      rejectDuplicateKeyEntries(uk, `${ctxLabel} unique_keys entry ${i + 1}`);
    });
    warnings.push(...uniqueKeyWarnings(ds.unique_keys, ctxLabel));
  }
  const fields = (ds.fields ?? []).map(
      f => convertField(f, ds.name, version, dialect, ctxLabel));
  rejectDuplicateNames(fields.map(f => f.name), 'field name', ctxLabel, true);

  const entity: Entity = {name: ds.name, dataSource, keys, fields};
  if (parsedSource) entity.authoredSource = parsedSource.authoredSource;
  if (parsedSource?.sourceDialect) {
    entity.sourceDialect = parsedSource.sourceDialect;
  }
  if (ds.unique_keys && ds.unique_keys.length)
    entity.uniqueKeys = ds.unique_keys;
  const parents = ds.extends ?? block.values.extends;
  if (parents && parents.length) entity.extends = parents;
  if (ds.abstract) entity.abstract = true;
  const description = composeDescription(ds.description);
  if (description) entity.description = description;
  const ai = aiContextOrUndefined(ds.ai_context);
  if (ai) entity.aiContext = ai;
  if (block.kept) entity.customExtensions = block.kept;
  return entity;
}

// Resolves an authored `datatype` against the document's flavor: vanilla takes
// only the canonical spelling, the Google flavor any casing. An omitted
// datatype and `Opaque` both mean "no type" and come back undefined. A value
// the flavor does not accept is a load error naming the flavor in force, since
// the same string can be valid in one flavor and not the other.
function resolveDataType(
    raw: string|undefined, version: FormatVersion,
    ctx: string): Exclude<DataType, 'Opaque'>|undefined {
  const flavor = flavorOf(version);
  const result = normalizeDataType(raw, flavor);
  if (!result.ok) {
    const accepted = flavor === 'google' ?
        'any casing of' :
        'exactly one of';
    throw new SemanticModelError(
        `Semantic model load error: ${ctx}: datatype '${raw}' is not valid ` +
        `in a '${version}' document; expected ${accepted} ` +
        `${DATA_TYPES.join(', ')}.`);
  }
  return result.type;
}

// Rejects `expr` when it is in the string form and `version` is a vanilla
// version. `ctx` names the field or metric that holds it.
function rejectVanillaShortFormExpression(
    expr: ExpressionDoc, version: FormatVersion, ctx: string): void {
  if (flavorOf(version) === 'google' || typeof expr !== 'string') return;
  throw new SemanticModelError(
      `Semantic model load error: ${ctx}: a '${version}' document ` +
      `does not support the bare-string 'expression' shorthand. Write the ` +
      `per-dialect form instead:\n` +
      `  expression:\n` +
      `    dialects:\n` +
      `      - dialect: ANSI_SQL\n` +
      `        expression: ${JSON.stringify(expr)}\n` +
      `or set the document version to '${googleVersionOf(version)}'.`);
}

function convertExpression(
    raw: ExpressionDoc, dialect: string, ossie03 = false): {
  sql?: string;
  dialects?: DialectExpression[];
  stringForm: boolean;
  picked: PickedExpression;
} {
  if (ossie03) {
    const obj = raw as Expression03ObjectDoc;
    const entries: DialectExpression[] = (obj.nonportable_dialects ?? []).map(
        d => ({dialect: d.dialect as SqlDialect, expression: d.expression}));
    return {
      sql: obj.sql,
      dialects: entries.length ? entries : undefined,
      stringForm: false,
      picked: entries.length ? pickDialect({dialects: entries}, dialect, true) :
                               {},
    };
  }
  if (typeof raw === 'string') {
    return {
      dialects: [{dialect: 'ANSI_SQL', expression: raw}],
      stringForm: true,
      picked: {expression: raw},
    };
  }
  const obj = raw as z.infer<typeof expressionObjectSchema>;
  return {
    dialects: obj.dialects.map(
        d => ({dialect: d.dialect as SqlDialect, expression: d.expression})),
    stringForm: false,
    picked: pickDialect(obj, dialect),
  };
}

type FieldExpression = Pick<
    Field,
    'sql'|'expression'|'dialects'|'stringForm'|'importedExpression'|
    'importedDialect'>;

// The binding a field takes from its expression: every dialect text, and the
// texts picked for `dialect`.
function fieldExpression(
    raw: ExpressionDoc, dialect: string, ossie03 = false): FieldExpression {
  const {sql, dialects, stringForm, picked} =
      convertExpression(raw, dialect, ossie03);
  const out: FieldExpression = {stringForm};
  if (sql !== undefined) out.sql = sql;
  if (dialects !== undefined) out.dialects = dialects;
  if (picked.expression !== undefined) out.expression = picked.expression;
  if (picked.importedExpression !== undefined) {
    out.importedExpression = picked.importedExpression;
    out.importedDialect = picked.importedDialect;
  }
  return out;
}

// A field expression written outside a model document, such as in a profile
// file, checked against the loader's schema and read as a load reads a field's
// expression, with the texts picked for `dialect`. The string form means
// ANSI_SQL in either flavor for 0.2.0dev, and is refused for 0.3.0. Throws
// naming `where` and every problem the schema finds, or naming `where` when
// the expression holds no SQL for a field of `entity`.
export function parseFieldExpression(
    raw: unknown, where: string, dialect: string,
    entity: string, form: ExpressionForm = '0.2'): FieldExpression {
  return readFieldExpression(
      raw, where, dialect,
      doc => noSqlProblem(doc, entity, form === '0.3') ??
          (form === '0.3' ? ossieSqlError(doc, true) : undefined),
      form);
}

// A field expression read as parseFieldExpression reads it, with `problemOf`
// saying why one the schema accepts holds no SQL.
export function readFieldExpression(
    raw: unknown, where: string, dialect: string,
    problemOf: (doc: ExpressionDoc) => string | undefined,
    form: ExpressionForm = '0.2'): FieldExpression {
  const ossie03 = form === '0.3';
  if (ossie03 && typeof raw === 'string') {
    throw new SemanticModelError(bareString03Message(where));
  }
  const isObj = raw !== null && typeof raw === 'object' && !Array.isArray(raw);
  if (!isObj && (ossie03 || typeof raw !== 'string')) {
    throw new SemanticModelError(
        ossie03 ?
            `${where}: 'expression' must be a mapping with 'sql', ` +
                `'nonportable_dialects', or both` :
            `${where}: 'expression' must be a string or a list of dialects`);
  }
  const objSchema = ossie03 ? expression03ObjectSchema : expressionObjectSchema;
  const result = typeof raw === 'string' ? z.string().safeParse(raw) :
                                           objSchema.safeParse(raw);
  if (!result.success) {
    throw new SemanticModelError(
        keyProblems(result.error, objSchema, 'expression', raw, where, ossie03));
  }
  const problem = problemOf(result.data);
  if (problem) {
    const suffix = ossie03 && holdsOssieSqlError(problem) ?
        '' :
        `; write the field's SQL`;
    throw new SemanticModelError(`${where}: ${problem}${suffix}`);
  }
  return fieldExpression(result.data, dialect, ossie03);
}

// A profile's binding of a field, read as parseFieldExpression reads a
// profile file's expression. A binding built in memory with no dialect list
// is read as expressionDocOf gives it, and is checked for SQL as
// noSqlProblemOf checks it, since a dialect list cannot hold an imported text
// with no imported dialect, or one marked BIGQUERY beside a target text.
// Throws as parseFieldExpression does.
export function parseFieldBinding(
    binding: Pick<
        Field,
        'sql'|'expression'|'dialects'|'stringForm'|'importedExpression'|
        'importedDialect'>,
    where: string, dialect: string, entity: string,
    form: ExpressionForm = '0.2'): FieldExpression {
  const doc = expressionDocOf(binding, form);
  if (binding.dialects?.length || (form === '0.3' && binding.sql !== undefined)) {
    return parseFieldExpression(doc, where, dialect, entity, form);
  }
  return readFieldExpression(
      doc, where, dialect, () => noSqlProblemOf(binding, entity, form), form);
}

// Converts the field `f` of the entity `entityName`, which messages call
// `entityLabel`.
function convertField(
    f: FieldDoc, entityName: string, version: FormatVersion, dialect: string,
    entityLabel: string): Field {
  rejectInvalidName('field', f.name, entityLabel, version);
  // `label`, `dimension`, and AI-first annotations are carried structurally on
  // the IR (not folded into `description`) so an emitter can route each to its
  // own destination and a 1P round-trip stays lossless.
  const description = composeDescription(f.description);
  const ctx = `field '${entityName}.${f.name}'`;
  const ossie03 = isOssie03Version(version);

  const field: Field = {name: f.name};
  if (f.expression !== undefined) {
    if (!ossie03) rejectVanillaShortFormExpression(f.expression, version, ctx);
    Object.assign(field, fieldExpression(f.expression, dialect, ossie03));
  }
  // else: an unbound field. It carries meaning (label, description, AI context)
  // but names no physical column. A field is unbound exactly when it has no
  // `expression` -- there is no separate flag. The availability pass
  // (pruneUnavailable) drops each unbound field, and whatever depends on it,
  // before generation, so one logical model can serve stores that bind
  // different subsets of columns. validateDeployments rejects one on a
  // concrete leaf entity when a graph deployment uses the model file's own
  // bindings.
  const type = resolveDataType(f.datatype, version, ctx);
  if (type) field.type = type;
  if (f.label) field.label = f.label;
  if (f.dimension) {
    field.dimension = {};
    if (f.dimension.is_time !== undefined)
      field.dimension.isTime = f.dimension.is_time;
  }
  if (description) field.description = description;
  const ai = aiContextOrUndefined(f.ai_context);
  if (ai) field.aiContext = ai;
  const exts = f[extensionsKey(version)];
  rejectGoogleBlock(exts, version, 'field', ctx);
  rejectBlockData(exts, version, ctx);
  const ce = toCustomExtensions(exts);
  if (ce) field.customExtensions = ce;
  return field;
}

// Maps an OSI foreign-key relationship onto the IR edge. `source.columns` are
// the FK columns on the `from` table (`from_columns`); `destination.columns`
// are the referenced key columns on the `to` table (`to_columns`), paired
// positionally. A logical relationship carries no columns (both endpoints
// empty); a graph push requires them and rejects a column-less edge (see
// validatePushRequirements). The source entity's own primary key is not
// duplicated here -- downstream consumers look it up from the entity. A
// malformed relationship (an endpoint not declared in the model, or mismatched
// column arity) is a hard error, not a warning: the resulting edge would be
// structurally invalid.
function convertRelationship(
    r: RelationshipDoc, version: FormatVersion, entityNames: Set<string>,
    word: string): Relationship {
  rejectInvalidName('relationship', r.name, undefined, version);
  const ctx = `relationship '${r.name}'`;
  rejectVanillaRelationshipDescription(r, version);
  if (!entityNames.has(r.from)) {
    throw new SemanticModelError(
        `${ctx}: ${undefinedEndpointProblem('from', r.from, word)}`);
  }
  if (!entityNames.has(r.to)) {
    throw new SemanticModelError(
        `${ctx}: ${undefinedEndpointProblem('to', r.to, word)}`);
  }
  const fromColumns = r.from_columns ?? [];
  const toColumns = r.to_columns ?? [];
  if (fromColumns.length !== toColumns.length) {
    throw new SemanticModelError(
        joinLengthMessage(r.name, fromColumns.length, toColumns.length));
  }

  const relationship: Relationship = {
    name: r.name,
    source: {entity: r.from, columns: fromColumns},
    destination: {entity: r.to, columns: toColumns},
  };
  const block =
      readGoogleBlocks(r[extensionsKey(version)], version, 'relationship', ctx);
  const description =
      composeDescription(r.description ?? block.values.description);
  if (description) relationship.description = description;
  const ai = aiContextOrUndefined(r.ai_context);
  if (ai) relationship.aiContext = ai;
  if (block.kept) relationship.customExtensions = block.kept;
  return relationship;
}

function convertMetric(
    mt: MetricDoc, version: FormatVersion,
    messageFlavor: FormatVersion|undefined, entities: Entity[],
    warnings: string[], dialect: string,
    impliedDialect: string|null|undefined, thirdPartyImport: boolean|undefined,
    document: string, outcomes?: TranspileOutcomes): Metric {
  rejectInvalidName('metric', mt.name, undefined, version);
  const ctx = `metric '${mt.name}'`;
  const entityNames = entities.map(e => e.name);
  const block =
      readGoogleBlocks(mt[extensionsKey(version)], version, 'metric', ctx);
  const ossie03 = isOssie03Version(version);
  // The anchor the author wrote, natively or in a vanilla GOOGLE block.
  const authored = mt.entity ?? block.values.entity;
  if (!ossie03) rejectVanillaShortFormExpression(mt.expression, version, ctx);
  const {sql, dialects, stringForm, picked} =
      convertExpression(mt.expression, dialect, ossie03);
  // Infer referenced entities across all dialect entries (and `sql`) of the metric.
  const {referenced, warning: mw} = inferMetricEntities(
      {
        name: mt.name,
        authoredEntity: authored,
        sql,
        expression: picked.expression,
        importedExpression: picked.importedExpression,
        importedDialect: picked.importedDialect,
        dialects,
      },
      entityNames, dialect, impliedDialect, messageFlavor ?? version);
  const ew = metricWarning(
      {
        name: mt.name,
        authoredEntity: authored,
        sql,
        dialects,
        stringForm,
        ...picked
      },
      {entities, version, messageFlavor, thirdPartyImport}, dialect,
      impliedDialect, document, outcomes);
  if (ew) warnings.push(ew);
  if (mw) warnings.push(mw);
  const metric: Metric = {name: mt.name, stringForm};
  if (sql !== undefined) metric.sql = sql;
  if (dialects !== undefined) metric.dialects = dialects;
  if (authored !== undefined) {
    // Like a relationship endpoint, an anchor must name a dataset the model
    // declares; a dangling one would attach the metric to nothing downstream.
    if (!entityNames.includes(authored)) {
      const word = entityWord({version, messageFlavor});
      throw new SemanticModelError(
          `Semantic model load error: ${ctx}: 'entity' names '${authored}', ` +
          `which is not ${article(word)} ${word} in this model.`);
    }
    // What the author wrote wins over inference. `authoredEntity` records that
    // it was written, so a pull can write it back rather than re-infer it.
    metric.authoredEntity = authored;
    metric.entity = authored;
  } else if (referenced.length === 1) {
    // Attach only when the reference is unambiguous; a cross-entity metric is
    // left unattached (its qualifiers stay inline in the expression for
    // consumers).
    metric.entity = referenced[0];
  }
  if (picked.expression !== undefined) metric.expression = picked.expression;
  if (picked.importedExpression !== undefined) {
    metric.importedExpression = picked.importedExpression;
    metric.importedDialect = picked.importedDialect;
  }
  const type = resolveDataType(mt.datatype, version, ctx);
  if (type) metric.type = type;
  const description = composeDescription(mt.description);
  if (description) metric.description = description;
  const ai = aiContextOrUndefined(mt.ai_context);
  if (ai) metric.aiContext = ai;
  if (block.kept) metric.customExtensions = block.kept;
  return metric;
}

// Converts a constraint document to the IR. The judgment is kept verbatim --
// it is the text a judge is handed. Description and AI context round-trip like
// everywhere else. A document that states `expression` never reaches here;
// rejectExpressionBody fails the parse.
function convertConstraint(c: ConstraintDoc): Constraint {
  const constraint: Constraint = {name: c.name};
  if (c.judgment !== undefined) constraint.judgment = c.judgment;
  if (c.on_violation) constraint.onViolation = c.on_violation;
  if (c.severity) constraint.severity = c.severity;
  const description = composeDescription(c.description);
  if (description) constraint.description = description;
  const ai = aiContextOrUndefined(c.ai_context);
  if (ai) constraint.aiContext = ai;
  return constraint;
}

// Maps an authored action onto the IR. Parameter types are resolved against the
// model's entities; a type that is neither a known entity nor a scalar datatype
// is kept verbatim and warned, so the loader stays lenient (a strict `validate`
// gate can promote these later).
function convertAction(
    a: ActionDoc, concepts: Map<string, DeclaredConcept>,
    entityNames: Set<string>, relationshipNames: Set<string>,
    warnings: string[], inheritanceResolved = true): Action {
  const parameters =
      (a.parameters ?? [])
          .map(
              p => convertParameter(
                  p, a.name, concepts, warnings, inheritanceResolved));
  // Parameter names address the inputs at dispatch, so a collision is as
  // ambiguous as a duplicate field or metric name -- reject it the same way.
  rejectDuplicateNames(
      parameters.map(p => p.name), 'parameter name', `action '${a.name}'`);

  const action: Action = {
    name: a.name,
    parameters,
  };
  // Absent when no binding supplies one -- the action is declared but not
  // performable here.
  if (a.executor != null) {
    action.executor = convertExecutor(a.executor);
  }
  if (a.guards?.length) {
    // A repeated guard would check one constraint twice while reading as two
    // rules, so it is rejected like any other duplicate name.
    rejectDuplicateNames(a.guards, 'guard', `action '${a.name}'`);
    action.guards = [...a.guards];
  }
  if (a.affects?.length) {
    const affects = a.affects.map(
        e => toAffectedConcept(
            e, a.name, entityNames, relationshipNames, warnings));
    rejectDuplicateAffectedConcepts(affects, a.name);
    warnMixedAffectsPrecision(affects, a.name, warnings);
    action.affects = affects;
  }

  const description = composeDescription(a.description);
  if (description) action.description = description;
  const ai = aiContextOrUndefined(a.ai_context);
  if (ai) action.aiContext = ai;
  const ce = toCustomExtensions(a.custom_extensions);
  if (ce) action.customExtensions = ce;
  return action;
}

// Maps one authored entry onto the IR, normalizing the two shapes to one.
//
// A bare name and a record with no `operation` mean the same thing, so both
// land as an entry whose operation is unset. Whether `Order` is an entity or
// an edge is neither authored nor stored -- it is a fact about the model, and
// nothing about the entry depends on it -- so the names are consulted only to
// warn about one that matches nothing, the way an unresolvable parameter type
// does. validate is where it becomes an error.
function toAffectedConcept(
    e: AffectedConceptDoc, actionName: string, entityNames: Set<string>,
    relationshipNames: Set<string>, warnings: string[]): AffectedConcept {
  const concept = typeof e === 'string' ? e : e.concept;

  const affected: AffectedConcept = {concept};
  if (!entityNames.has(concept) && !relationshipNames.has(concept)) {
    warnings.push(
        `action '${actionName}': affects names '${concept}', which is ` +
        `neither an entity nor a relationship in this model.`);
  }

  if (typeof e !== 'string') {
    if (e.operation !== undefined) affected.operation = e.operation;
    if (e.fields?.length) {
      // Naming one field twice says nothing the single mention does not.
      rejectDuplicateNames(
          e.fields, 'affected field',
          `action '${actionName}' affects '${concept}'`);
      affected.fields = [...e.fields];
    }
  }
  return affected;
}

// Two entries on the same concept with the same operation are one entry
// written twice. Rejected rather than warned, like a repeated guard: it states
// no second fact, and leaving it in would put a duplicate record in the catalog.
function rejectDuplicateAffectedConcepts(
    affects: AffectedConcept[], actionName: string): void {
  rejectDuplicateNames(
      affects.map(e => `${e.concept}/${e.operation ?? '(unspecified)'}`),
      'affected concept', `action '${actionName}'`);
}

// An entry with no operation covers the whole concept, so pairing it with a
// specific operation on that same concept says both "in some unstated way" and
// "in this exact way". That is almost always a half-finished edit -- the author
// added precision to one line and left the coarse one behind -- but it is not
// contradictory, so it warns rather than fails.
function warnMixedAffectsPrecision(
    affects: AffectedConcept[], actionName: string, warnings: string[]): void {
  const unspecified =
      new Set(affects.filter(e => !e.operation).map(e => e.concept));
  if (!unspecified.size) return;
  for (const concept of new Set(
           affects.filter(e => e.operation && unspecified.has(e.concept))
               .map(e => e.concept))) {
    warnings.push(
        `action '${actionName}': affects lists '${concept}' both with an ` +
        `operation and without one. The bare entry already covers every ` +
        `operation on '${concept}'; drop it, or give it an operation too.`);
  }
}

// Maps one authored parameter onto the IR, resolving a derived one against the
// concept it projects from. See ir.ActionParameter for the two forms.
//
// What is a THROW here and what is a warning follows the split the rest of this
// file keeps. A contradiction in the parameter's own shape -- a `type` beside a
// `concept`, half a reference, no way to work out a name -- makes the document
// unloadable, because there is no reading of it to carry forward and the
// author's intent is not guessable. A reference that is well formed but does
// not resolve is kept verbatim and warned, the way an unresolvable `affects`
// concept is, and validate.ts promotes it to the error that stops a push.
//
// A referenced field that is UNBOUND -- no `expression`, so no column under
// this binding -- resolves like any other. That is deliberate. A metric or a
// relationship reading an unbound field is unavailable because it needs a
// column to read; a parameter needs only the logical definition, which an
// unbound field has in full. So a derived parameter never makes its action
// unavailable, and a logical-only model with no bindings at all publishes
// exactly as it would with them.
function convertParameter(
    p: ParameterDoc, actionName: string, concepts: Map<string, DeclaredConcept>,
    warnings: string[], inheritanceResolved = true): ActionParameter {
  const where = `action '${actionName}'`;
  if (p.type !== undefined && p.datatype !== undefined) {
    throw new SemanticModelError(
        `${where}: parameter ${p.name ? `'${p.name}' ` : ''}states both ` +
        `'type' and 'datatype'; set one or the other (they are the same key).`);
  }
  const statedType = p.type ?? p.datatype;

  let conceptName = p.concept;
  let fieldName = p.field;
  // Support `field: Account.accountId` as a concise one-key shorthand for
  // `{concept: Account, field: accountId}`, matching the `Entity.field`
  // syntax used in metric expressions and constraint judgments.
  if (conceptName === undefined && fieldName !== undefined &&
      fieldName.includes('.')) {
    const parts = fieldName.split('.');
    if (parts.length === 2 && parts[0].length > 0 && parts[1].length > 0) {
      conceptName = parts[0];
      fieldName = parts[1];
    } else {
      throw new SemanticModelError(
          `${where}: parameter ${p.name ? `'${p.name}' ` : ''}states 'field: ${
              fieldName}', which is not a valid 'Concept.field' reference; ` +
          `expected two dot-separated parts such as 'field: Order.orderId'.`);
    }
  } else if (conceptName !== undefined && fieldName?.includes('.')) {
    throw new SemanticModelError(
        `${where}: parameter ${p.name ? `'${p.name}' ` : ''}states 'concept: ${
            conceptName}' alongside 'field: ${
            fieldName}', which already contains a concept prefix. ` +
        `Write either {concept: ${conceptName}, field: ${
            fieldName.split('.').pop()}} or {field: ${fieldName}}.`);
  }

  const hasConcept = conceptName !== undefined;
  const hasField = fieldName !== undefined;

  if (hasConcept !== hasField) {
    const given = hasConcept ? 'concept' : 'field';
    const missing = hasConcept ? 'field' : 'concept';
    throw new SemanticModelError(
        `${where}: parameter ${p.name ? `'${p.name}' ` : ''}states '${
            given}' without '${missing}'. A parameter projected from a field ` +
        `states both, as two separate keys: ` +
        `{concept: Order, field: orderId} (or 'field: Order.orderId').`);
  }

  if (hasConcept && statedType !== undefined) {
    const typeKey = p.datatype !== undefined ? 'datatype' : 'type';
    const projectionDesc = p.concept !== undefined ?
        `'concept: ${p.concept}' and 'field: ${p.field}'` :
        `'field: ${p.field}'`;
    throw new SemanticModelError(
        `${where}: parameter ${p.name ? `'${p.name}' ` : ''}states a '${
            typeKey}' alongside ${projectionDesc}. A ` +
        `projected parameter takes its type from the field, so stating one ` +
        `here is a second place for it to be wrong: if the type is wrong, ` +
        `fix the field; if the call needs a different one, cast in the DML.`);
  }

  const name = p.name ?? fieldName;
  if (name === undefined) {
    throw new SemanticModelError(
        `${where}: a parameter states neither a 'name' nor a 'field' to take ` +
        `one from.`);
  }

  const param: ActionParameter = {name};
  if (hasConcept) {
    // Kept whether or not it resolves: it is what the author wrote, and a
    // round-trip that dropped it would turn a projected parameter into a
    // standalone one carrying a type nobody stated.
    param.concept = conceptName;
    param.field = fieldName;
  }

  const concept = hasConcept ? concepts.get(conceptName!) : undefined;
  const field = concept?.fields.get(fieldName!);
  if (hasConcept && !concept) {
    warnings.push(
        `${where}: parameter '${name}' projects from '${conceptName}', which ` +
        `is neither an entity nor a relationship in this model.`);
  } else if (hasConcept && !field && inheritanceResolved) {
    // Gated: with inheritance unresolved every entity looks like it declares
    // only its own fields, so this would fire on projections that are fine.
    warnings.push(`${where}: parameter '${name}' projects field '${
        fieldName}', which ${concept!.kind} '${
        conceptName}' does not declare.`);
  }

  // The field's definition flows down; the parameter's own wording wins over
  // it. The type never does -- a projected parameter states none at all.
  if (field?.type !== undefined) param.type = field.type;
  if (statedType !== undefined) param.type = statedType;
  const description = p.description ?? field?.description;
  if (description !== undefined) param.description = description;
  const label = p.label ?? field?.label;
  if (label !== undefined) param.label = label;
  const ai = aiContextOrUndefined(p.ai_context) ?? field?.aiContext;
  if (ai) param.aiContext = ai;
  // Never inherited. A field says what a thing HAS; whether a CALL must supply
  // a value for it is the action's own business.
  if (p.required !== undefined) param.required = p.required;
  if (p.default !== undefined) param.default = p.default;

  if (param.type === undefined) {
    if (!hasConcept) {
      warnings.push(
          `${where}: parameter '${name}' states no 'type' and projects no ` +
          `field. A parameter with no field behind it declares its own ` +
          `scalar type (${DATA_TYPES.join('/')}).`);
    } else if (field && inheritanceResolved) {
      // The projection resolved and the field is simply untyped, which is a
      // third case and not the one above: the author wrote the parameter
      // correctly, so the fix is on the field. A reference that did NOT
      // resolve was already warned about above and says why there is no type.
      warnings.push(
          `${where}: parameter '${name}' projects field '${conceptName}.${
              fieldName}', which declares no datatype, so the parameter has ` +
          `none either. Give that field a scalar type (${
              DATA_TYPES.join('/')}).`);
    }
  } else if (!(DATA_TYPES as readonly string[]).includes(param.type)) {
    // A type naming a concept is the old entity-reference spelling, which has
    // no meaning now: a parameter carries a value, so the way to take one FROM
    // an entity is to name the field it comes from.
    const named = concepts.get(param.type);
    warnings.push(
        named ?
            `${where}: parameter '${name}' is typed '${param.type}', which ` +
                `is ${
                    named.kind === 'entity' ? 'an entity' :
                                              'a relationship'} rather ` +
                `than a scalar datatype. A parameter carries a value; to ` +
                `take one from ${param.type}, project it with ` +
                `{concept: ${param.type}, field: <field>}.` :
            `${where}: parameter '${name}' type '${param.type}' is not a ` +
                `scalar datatype (${DATA_TYPES.join('/')})`);
  }
  return param;
}

// One line per problem that `schema` finds in the value of `key` on
// `subject`.
function keyProblems(
    error: z.ZodError, schema: z.ZodType, key: string, value: unknown,
    subject: string, ossie03 = false): string {
  const doc = {[key]: value};
  return schemaProblems(
      error.issues.map(i => ({...i, path: [key, ...i.path]})),
      {schema: z.object({[key]: schema}), doc, authored: doc, extended: true,
       ossie03, subject});
}

type SchemaIssue = z.ZodError['issues'][number];

// What a schema error is read against. `doc` is the value `schema` read, and
// `authored` is `doc` as written. A line names `subject` unless it is about a
// named object inside `doc`.
interface SchemaInput {
  schema: z.ZodType;
  doc: unknown;
  authored: unknown;
  extended: boolean;
  ossie03?: boolean;
  subject: string;
  // The flavor whose word for an entry of `datasets` lines use, when it is not
  // the document's own (LoadOptions.messageFlavor).
  words?: FormatVersion;
}

// The noun a message gives an entry of each list of named objects in a model
// document. An entry of `datasets` takes its noun from entityWord instead,
// since the word depends on the flavor.
const ENTRY_NOUNS = new Map([
  ['semantic_model', 'model'], ['datasets', 'dataset'], ['fields', 'field'],
  ['relationships', 'relationship'], ['metrics', 'metric'],
  ['actions', 'action'], ['parameters', 'parameter'],
  ['constraints', 'constraint'], ['deployments', 'deployment'],
]);

// What a message says a schema expects.
const EXPECTED: Record<string, string> = {
  string: 'a string',
  boolean: 'true or false',
  array: 'a list',
  object: 'a mapping',
  record: 'a mapping',
};

// A value as a message describes it.
function described(value: unknown): string {
  if (value === undefined) return 'missing';
  if (value === null) return 'empty';
  if (Array.isArray(value)) return 'a list';
  if (typeof value === 'object') return 'a mapping';
  if (typeof value !== 'string') return String(value);
  return value.includes('\n') ? 'a string' : `'${value}'`;
}

// The keys the object at `path` in `schema` takes, apart from unlisted keys.
function keysAt(schema: z.ZodType, path: readonly PropertyKey[]): string[] {
  // `s` without its optional, nullable and pipe wrappers. Of a union, the
  // member that is a `kind`.
  const unwrapped = (s: unknown, kind: Function): unknown => {
    if (s instanceof z.ZodOptional || s instanceof z.ZodNullable) {
      return unwrapped(s.unwrap(), kind);
    }
    if (s instanceof z.ZodPipe) return unwrapped(s.in, kind);
    if (s instanceof z.ZodUnion) {
      return s.options.map(o => unwrapped(o, kind))
          .find(o => o instanceof kind);
    }
    return s;
  };
  let node: unknown = schema;
  for (const seg of path) {
    const holder =
        unwrapped(node, typeof seg === 'number' ? z.ZodArray : z.ZodObject);
    node = holder instanceof z.ZodArray ? holder.element :
        holder instanceof z.ZodObject   ? holder.shape[String(seg)] :
                                          undefined;
  }
  const object = unwrapped(node, z.ZodObject);
  if (!(object instanceof z.ZodObject)) return [];
  return Object.keys(object.shape)
      .filter(k => !UNLISTED_KEYS.has(object.shape[k]));
}

// The keys a Google-flavor model file takes on the object at `path` below its
// model, such as ['datasets', 0, 'fields', 0] for a field.
export function modelFileKeysAt(path: readonly PropertyKey[]): string[] {
  const version = writtenVersion('google');
  return keysAt(
      makeDocumentSchema(true, version),
      isOssie03Version(version) ? path : ['semantic_model', 0, ...path]);
}

// Where `path` points in `input.doc`: the innermost named object, as messages
// name it, and the key below it, such as "'data' of entry 1 of
// 'custom_extensions'". `spelled` gives a key as the author wrote it: a
// Google-flavor model's `datasets` is `entities` unless the author wrote
// `datasets`.
function schemaLocation(path: readonly PropertyKey[], input: SchemaInput): {
  subject: string; name?: string; place: string; value: unknown;
  spelled: (key: PropertyKey) => string;
} {
  let subject = input.subject;
  let name: string|undefined;
  let entity: string|undefined;
  let datasets = 'datasets';
  if (input.ossie03 && input.subject === 'the document' && isRecord(input.doc)) {
    const written = input.authored as any;
    datasets = input.extended && written?.datasets === undefined ?
        'entities' :
        'datasets';
    if (typeof input.doc.name === 'string' && path.length > 0 &&
        path[0] !== 'version') {
      name = input.doc.name;
      subject = `model '${name}'`;
    }
  }
  let rest: PropertyKey[] = [];
  let node: any = input.doc;
  for (const seg of path) {
    node = node?.[seg];
    const list = rest.length === 1 ? String(rest[0]) : '';
    const noun = list === 'datasets' ?
        entityWord(
            input.words ??
            writtenVersion(input.extended ? 'google' : 'ossie')) :
        ENTRY_NOUNS.get(list);
    if (typeof seg !== 'number' || !noun) {
      rest.push(seg);
      continue;
    }
    rest = [];
    name = typeof node?.name === 'string' ? node.name : undefined;
    const named =
        name === undefined ? `${noun} number ${seg + 1}` : `${noun} '${name}'`;
    if (list === 'semantic_model') {
      const written = (input.authored as any)?.semantic_model?.[seg];
      datasets = input.extended && written?.datasets === undefined ?
          'entities' :
          'datasets';
    }
    if (list === 'datasets') entity = name;
    if (list === 'fields' && name !== undefined && entity !== undefined) {
      name = `${entity}.${name}`;
      subject = `field '${name}'`;
    } else {
      subject = list === 'fields' || list === 'parameters' ?
          `${named} of ${subject}` :
          named;
    }
  }
  const spelled = (key: PropertyKey) =>
      key === 'datasets' ? datasets : String(key);
  const place =
      rest.map(s => typeof s === 'number' ? `entry ${s + 1}` :
                                            `'${spelled(s)}'`)
          .reverse()
          .join(' of ');
  return {subject, name, place, value: node, spelled};
}

// One line per problem of a schema error, naming the object and the key and
// saying how to fix it.
function schemaProblems(
    issues: readonly SchemaIssue[], input: SchemaInput): string {
  // zod also checks the length of a value of the wrong type, as for
  // `target: []`. The type is what to fix, so that check gives no line.
  const mistyped = new Set(issues.filter(i => i.code === 'invalid_type')
                               .map(i => JSON.stringify(i.path)));
  return issues
      .filter(
          i => i.code !== 'too_small' || !mistyped.has(JSON.stringify(i.path)))
      .map(i => schemaProblem(i, input))
      .join('\n');
}

// The sentence a message about an unknown key with no value ends with. YAML
// ends a flow-mapping entry at a comma, so an unquoted text that holds a comma
// leaves the rest of the text as a key with no value.
export const COMMA_ADVICE = 'A comma ends an entry of a flow mapping, so if ' +
    'the comma belongs to the text, quote the text.';

function schemaProblem(issue: SchemaIssue, input: SchemaInput): string {
  if (issue.code === 'invalid_union') {
    // When only one alternative takes the value's type, report its problems.
    const typed = issue.errors.filter(
        b => !b.every(i => i.code === 'invalid_type' && !i.path.length));
    if (typed.length === 1) {
      return schemaProblems(
          typed[0].map(i => ({...i, path: [...issue.path, ...i.path]})),
          input);
    }
  }
  const {subject, name, place, value, spelled} =
      schemaLocation(issue.path, input);
  const at = place ? `${subject}: ${place}` : subject;
  const takes = (what: string|undefined) =>
      `${at} is ${described(value)}; it takes ${what}`;
  const expected = (type: string) => EXPECTED[type] ?? type;
  switch (issue.code) {
    case 'unrecognized_keys': {
      const keys = keysAt(input.schema, issue.path).map(k => `'${spelled(k)}'`);
      const noValue = issue.keys.some(k => (value as any)?.[k] === null);
      return `${subject}: unknown key${issue.keys.length > 1 ? 's' : ''} ${
          listed(issue.keys.map(k => `'${k}'`))}${
          place ? ` in ${place}` : ''}; it takes ${listed(keys)}${
          noValue ? `. ${COMMA_ADVICE}` : ''}`;
    }
    case 'invalid_type':
      return takes(expected(issue.expected));
    case 'invalid_union': {
      // A vanilla document (and any 0.3.0 document) writes an expression only
      // as a mapping.
      const types = issue.errors.flatMap(b => b.flatMap(
          i => i.code === 'invalid_type' ? [i.expected] : []));
      const offered = types.filter(
          t => (input.extended && !input.ossie03) || t !== 'string' ||
              issue.path.at(-1) !== 'expression');
      return takes(listed([...new Set(offered.map(expected))], 'or'));
    }
    case 'invalid_value':
      return takes(listed(issue.values.map(v => `'${String(v)}'`), 'or'));
    case 'too_small':
      if (issue.origin === 'array') {
        return `${at} is an empty list; it takes at least one entry`;
      }
      if (issue.origin === 'string') {
        return `${at} is empty; it takes a non-empty string`;
      }
      break;
    case 'custom':
      // A rule on a named object starts its message with `<kind> '<name>'`.
      // For 0.3.0 require the kind prefix so a dataset or metric named
      // `dialects` or `sql` still keeps its subject prefix, while avoiding a
      // double prefix when messageFlavor differs from the document's flavor.
      if (name !== undefined) {
        const alreadyNamed = input.ossie03 ?
            ['model', 'entity', 'dataset', 'field', 'relationship', 'metric',
             'action', 'constraint', 'parameter', 'deployment']
                .some(
                    k => issue.message.startsWith(`${k} '${name}':`) ||
                        issue.message.startsWith(`${k} '${name}' `)) :
            issue.message.includes(`'${name}'`);
        if (alreadyNamed) return issue.message;
      }
      return `${subject}: ${issue.message}`;
  }
  return `${at}: ${issue.message}`;
}

// An executor written outside a model document, such as in a profile file,
// checked against the loader's schema and converted as a load converts one.
// Throws naming `where` and every problem the schema finds.
export function parseExecutor(raw: unknown, where: string): Executor {
  const result = executorSchema.safeParse(raw);
  if (!result.success) {
    throw new SemanticModelError(
        keyProblems(result.error, executorSchema, 'executor', raw, where));
  }
  return convertExecutor(result.data);
}

// Normalizes the open format's single-key executor object to the IR's tagged
// union. The schema already guaranteed exactly one kind is present.
function convertExecutor(ex: ExecutorDoc): Executor {
  if (ex.mcp) return {kind: 'mcp', mcp: {...ex.mcp}};
  if (ex.rest) return {kind: 'rest', rest: {...ex.rest}};
  if (ex.sql) {
    return {
      kind: 'sql',
      sql: {statements: ex.sql.statements.map(t => t.trim())},
    };
  }
  // The schema's refinement guarantees one of the four kinds is set.
  return {kind: 'grpc', grpc: {...ex.grpc!}};
}

// Collapses an expression's per-dialect variants into at most two forms:
//   - `expression`: a target/canonical form valid against the target.
//   Preference
//     is the requested dialect, else the portable canonical dialect (ANSI_SQL).
//   - `importedExpression` (+ `importedDialect`): the original vendor SQL, kept
//     verbatim so nothing is lost and a later transpile pass (see ./transpile)
//     can fill `expression` from it.
// Dialect names in the document must match ALLOWED_DIALECTS (uppercase)
// exactly; only `preferred` (which comes from LoadOptions.dialect) is matched
// without regard to case. No transpilation is performed here; chosen
// expressions are passed through verbatim. At least one form is set.
//
// The fallbacks differ in risk:
//   - ANSI_SQL is the AI-first format's default expression language (ANSI
//     SQL:2003 core), chosen to be valid across targets, BigQuery included.
//     Using it as `expression` is the intended authoring path, so it draws no
//     message unless it double-quotes a name that the target reads as text
//     (see expressionWarning).
//   - When neither the target nor ANSI_SQL is present, `expression` is left
//     unset and only `importedExpression` is populated. That text needs
//     translating, so expressionWarning warns about it for each field and
//     metric, naming the dialect, where a table of the target dialect runs it
//     (see fieldWarnings and metricWarning).
interface PickedExpression {
  expression?: string;
  importedExpression?: string;
  importedDialect?: string;
}

function pickDialect(
    expr: z.infer<typeof expressionObjectSchema>,
    preferred: string, ossie03 = false): PickedExpression {
  const preferredUpper = preferred.toUpperCase();
  const byName = (name: string) =>
      expr.dialects.find(d => d.dialect === name.toUpperCase());

  // The original vendor variant, if any: the first dialect that is neither the
  // target nor the portable canonical (nor OSSIE_SQL_2026 in 0.3.0). Kept as
  // `importedExpression`.
  const vendor = expr.dialects.find(
      d => d.dialect !== preferredUpper && d.dialect !== FALLBACK_DIALECT &&
          (!ossie03 || d.dialect !== OSSIE_SQL));

  const out: PickedExpression = {};
  if (vendor) {
    out.importedExpression = vendor.expression;
    out.importedDialect = vendor.dialect;
  }

  const exact = byName(preferred);
  if (exact) {
    out.expression = exact.expression;
    return out;
  }

  if (fallsBackToAnsi(expr.dialects, preferred)) {
    out.expression = byName(FALLBACK_DIALECT)!.expression;
    return out;
  }

  // Neither target nor canonical: keep only the imported vendor form; the
  // target `expression` awaits a transpile pass. expressionWarning says so.
  return out;
}

interface ParsedSource {
  dataSource: string;
  authoredSource: string;
  // The looked-up dialect of a Cloud SQL, Spanner or third-party table, when
  // the load has it.
  sourceDialect?: string;
}

const MAX_CATALOG_NAME_LENGTH = 4000;

const BIGQUERY_TABLE_URI =
    /^\/\/bigquery\.googleapis\.com\/projects\/([^/]+)\/datasets\/([^/.]+)\/tables\/([^/.]+)$/;
// A BigLake table sits in a namespace of an Iceberg REST catalog, or in a
// database of a Hive catalog.
const BIGLAKE_TABLE_URI =
    /^\/\/biglake\.googleapis\.com\/projects\/([^/]+)\/catalogs\/([^/.]+)\/(namespaces|databases)\/([^/.]+)\/tables\/([^/.]+)$/;
const SPANNER_TABLE_URI =
    /^\/\/spanner\.googleapis\.com\/projects\/([^/]+)\/instances\/([^/]+)\/databases\/([^/]+)\/tables\/[^/]+$/;
const ALLOYDB_TABLE_URI =
    /^\/\/alloydb\.googleapis\.com\/projects\/([^/]+)\/locations\/([^/]+)\/clusters\/([^/]+)\/databases\/([^/]+)\/schemas\/[^/]+\/tables\/[^/]+$/;
const LEGACY_ALLOYDB_INSTANCE_URI =
    /^\/\/alloydb\.googleapis\.com\/projects\/([^/]+)\/locations\/([^/]+)\/clusters\/([^/]+)\/instances\/[^/]+\/databases\/([^/]+)\/tables\/([^/]+)$/;
// A Cloud SQL table. A MySQL table sits in a database; a PostgreSQL or SQL
// Server table sits in a schema in a database. The shape tells MySQL from the
// other two but not PostgreSQL from SQL Server, so the dialect comes from the
// table's catalog entry, not from the source (see sourcesDialect).
const CLOUDSQL_TABLE_URI =
    /^\/\/cloudsql\.googleapis\.com\/projects\/([^/]+)\/locations\/([^/]+)\/instances\/([^/]+)\/databases\/([^/]+)\/tables\/[^/]+$/;
const CLOUDSQL_SCHEMA_TABLE_URI =
    /^\/\/cloudsql\.googleapis\.com\/projects\/([^/]+)\/locations\/([^/]+)\/instances\/([^/]+)\/databases\/([^/]+)\/schemas\/([^/]+)\/tables\/[^/]+$/;

// A double quote or a backtick, which no resource name or entry name holds.
const QUOTE = /["`]/;

// A Cloud SQL table written as its resource name or resource URI: its
// project, location, instance, database and schema, and its resource name
// with no leading `//`, which is also the id of its catalog entry in the
// `@cloudsql` entry group.
export interface CloudSqlTable {
  project: string;
  location: string;
  instance: string;
  database: string;
  // Unset for a name with no schema, which only a MySQL table has.
  schema?: string;
  resourceName: string;
}

// The Cloud SQL table `source` names, or undefined when it names none. A name
// with quotes names none, so push reports it without looking it up.
export function cloudSqlTableOf(source: string): CloudSqlTable|undefined {
  const uri = asResourceUri(source.trim());
  if (QUOTE.test(uri)) return undefined;
  const mysql = uri.match(CLOUDSQL_TABLE_URI);
  const m = mysql ?? uri.match(CLOUDSQL_SCHEMA_TABLE_URI);
  if (!m) return undefined;
  return {
    project: m[1], location: m[2], instance: m[3], database: m[4],
    ...!mysql && {schema: m[5]}, resourceName: uri.slice(2),
  };
}

// A BigQuery, BigLake, Spanner or AlloyDB table written as its resource name
// or resource URI: its system, which names its catalog entry group, the parts
// that say where its catalog entry lives, and its resource name with no
// leading `//`, which is its entry id. A Cloud SQL table is cloudSqlTableOf's.
export type SourceTable = {resourceName: string; project: string}&(
    {system: 'bigquery'; dataset: string; table: string}|
    {system: 'biglake'; catalog: string; hive: boolean}|
    {system: 'spanner'; instance: string}|
    {system: 'alloydb'; location: string});

// The table `source` names, or undefined when it names none of these.
export function sourceTableOf(source: string): SourceTable|undefined {
  const uri = asResourceUri(source.trim());
  const resourceName = uri.slice(2);
  let m = uri.match(BIGQUERY_TABLE_URI);
  if (m) {
    return {
      system: 'bigquery', resourceName, project: m[1], dataset: m[2],
      table: m[3],
    };
  }
  m = uri.match(BIGLAKE_TABLE_URI);
  if (m) {
    const hive = m[3] === 'databases';
    return {system: 'biglake', resourceName, project: m[1], catalog: m[2], hive};
  }
  m = uri.match(SPANNER_TABLE_URI);
  if (m) return {system: 'spanner', resourceName, project: m[1], instance: m[2]};
  m = uri.match(ALLOYDB_TABLE_URI);
  if (m) return {system: 'alloydb', resourceName, project: m[1], location: m[2]};
  return undefined;
}

// A GCP resource name: a Google Cloud service host and a path, with no leading
// `//`, such as `bigquery.googleapis.com/projects/p/datasets/d/tables/t`.
const RESOURCE_NAME = /^[a-z][a-z0-9-]*\.googleapis\.com\//;

// `value` as a resource URI: a GCP resource name gets the leading `//`, and
// anything else is returned as it is. The IR and the checks read a source or a
// target as its URI; the resource name the author wrote stays in
// `authoredSource` for a source and in `uri` for a target.
export function asResourceUri(value: string): string {
  return RESOURCE_NAME.test(value) ? `//${value}` : value;
}

// `value` as a GCP resource name: a resource URI loses its leading `//`, and
// anything else is returned as it is. The inverse of `asResourceUri`, for
// messages and output, which show the form an author writes.
export function asResourceName(value: string): string {
  const name = value.replace(/^\/\//, '');
  return RESOURCE_NAME.test(name) ? name : value;
}

// What to do about a value written as a resource URI: write its GCP resource
// name. The source and target messages share it, so they say it alike.
export function resourceUriFix(uri: string): string {
  return `a resource URI; write its GCP resource name, without the leading ` +
      `'//': '${asResourceName(uri)}'`;
}

// The Knowledge Catalog name prefix of each first-party table, the number of
// segments after it, and the GCP resource name those segments give. A
// Spanner name's instance config has no place in the resource name.
const CATALOG_NAME_FORMS: Array<[string, number, (s: string[]) => string]> = [
  ['bigquery:', 3,
   s => `bigquery.googleapis.com/projects/${s[0]}/datasets/${s[1]}/tables/${
       s[2]}`],
  ['biglake:table:', 4,
   s => `biglake.googleapis.com/projects/${s[0]}/catalogs/${
       s[1]}/namespaces/${s[2]}/tables/${s[3]}`],
  ['spanner:', 5,
   s => `spanner.googleapis.com/projects/${s[0]}/instances/${
       s[2]}/databases/${s[3]}/tables/${s[4]}`],
  ['alloydb:', 6,
   s => `alloydb.googleapis.com/projects/${s[0]}/locations/${
       s[1]}/clusters/${s[2]}/databases/${s[3]}/schemas/${s[4]}/tables/${
       s[5]}`],
  ['cloudsql_mysql:', 5,
   s => `cloudsql.googleapis.com/projects/${s[0]}/locations/${
       s[1]}/instances/${s[2]}/databases/${s[3]}/tables/${s[4]}`],
  ['cloudsql_postgresql:', 6, cloudSqlSchemaTable],
  ['cloudsql_sqlserver:', 6, cloudSqlSchemaTable],
];

function cloudSqlSchemaTable(s: string[]): string {
  return `cloudsql.googleapis.com/projects/${s[0]}/locations/${
      s[1]}/instances/${s[2]}/databases/${s[3]}/schemas/${s[4]}/tables/${s[5]}`;
}

// What a source written as a resource URI, as a Knowledge Catalog name of a
// table kcmd reads, or with quotes in a resource name or in an entry name
// outside a system entry group is, and the name to write instead when there
// is one; undefined for any other source. The loader rejects such a source,
// and pull warns for one an older push stored.
export function oldSourceForm(source: string): string|undefined {
  const unquoted = unquotedName(source);
  if (unquoted !== undefined) {
    const quotes = 'a name with quotes in it; resource names and entry ' +
        'names take no quotes';
    return !unquoted                       ? quotes :
        hasUnquotedWhitespace(unquoted) ? `${quotes}, and ${NO_SPACE}` :
                                          `${quotes}, so write '${unquoted}'`;
  }
  const name = asResourceName(source);
  if (name !== source && isAcceptedSource(name)) return resourceUriFix(source);
  const built = catalogNameResourceName(source);
  const plain = built === undefined ? undefined : unquotedName(built) ?? built;
  const write = "a Knowledge Catalog name; write the table's GCP resource name";
  if (plain && isAcceptedSource(plain)) return `${write}: '${plain}'`;
  if (!/^[a-z_]+:/.test(source) ||
      !(isAcceptedSource(source) || isAcceptedSource(built ?? ''))) {
    return undefined;
  }
  return plain && hasUnquotedWhitespace(plain) ?
      `a Knowledge Catalog name, and ${NO_SPACE}` :
      write;
}

// Why no name to write is given when that name would hold whitespace that
// hasUnquotedWhitespace counts.
export const NO_SPACE =
    "a source can hold a space in the table's own name, but not at its end";

// Why a source or a deployment target with whitespace at either end is refused.
export const AROUND_WHITESPACE = 'begins or ends with whitespace; remove it';

// The resource name of a table in each Google Cloud service a source can
// name, with a placeholder for each name in it. A Cloud SQL table has one
// form without a schema and one with, and a BigLake table one for each kind
// of catalog.
export const TABLE_FORMS = {
  bigquery:
      'bigquery.googleapis.com/projects/<project>/datasets/<dataset>/tables/<table>',
  spanner:
      'spanner.googleapis.com/projects/<project>/instances/<instance>/databases/<database>/tables/<table>',
  alloydb:
      'alloydb.googleapis.com/projects/<project>/locations/<location>/clusters/<cluster>/databases/<database>/schemas/<schema>/tables/<table>',
  cloudsql:
      'cloudsql.googleapis.com/projects/<project>/locations/<location>/instances/<instance>/databases/<database>/tables/<table>',
  cloudsqlSchema:
      'cloudsql.googleapis.com/projects/<project>/locations/<location>/instances/<instance>/databases/<database>/schemas/<schema>/tables/<table>',
  biglake:
      'biglake.googleapis.com/projects/<project>/catalogs/<catalog>/namespaces/<namespace>/tables/<table>',
  biglakeHive:
      'biglake.googleapis.com/projects/<project>/catalogs/<catalog>/databases/<database>/tables/<table>',
};

// What each form in TABLE_FORMS is for, where its service has two.
const FORM_USES: Record<string, string> = {
  cloudsql: 'MySQL',
  cloudsqlSchema: 'PostgreSQL, SQL Server',
  biglake: 'Iceberg REST catalog',
  biglakeHive: 'Hive catalog',
};

// `form` with its last placeholders replaced by `parts`, in order, or
// undefined when `form` has fewer placeholders than `parts`.
export function fillForm(form: string, parts: string[]): string|undefined {
  const skip = (form.match(/<\w+>/g) ?? []).length - parts.length;
  if (skip < 0) return undefined;
  let n = 0;
  return form.replace(
      /<\w+>/g, name => n++ < skip ? name : parts[n - 1 - skip]);
}

// The name of each service a table form starts with, as messages say it.
const SERVICE_NAMES: Record<string, string> = {
  bigquery: 'BigQuery',
  biglake: 'BigLake',
  spanner: 'Spanner',
  alloydb: 'AlloyDB',
  cloudsql: 'Cloud SQL',
};

// Why `parts`, a bare name's parts read into the last placeholders of `form`,
// name no table there only because a part holds a dot. Such a part was
// quoted, so it is one name, and `form` takes no dot in its place. Undefined
// for any other name. When `service` is false, the reason names neither the
// part's role nor the service.
export function dottedPartProblem(
    parts: string[], form: string, service = true): string|undefined {
  const takes = (names: string[]) => {
    const name = fillForm(form, names);
    return name !== undefined && oldSourceForm(name) === undefined &&
        isAcceptedSource(name);
  };
  const plain = parts.map(p => p.replaceAll('.', '_'));
  if (takes(parts) || !takes(plain)) return undefined;
  const i = parts.findIndex(
      (p, j) => p !== plain[j] && !takes(plain.map((q, k) => k === j ? p : q)));
  if (i < 0) return undefined;
  if (!service) return `the quoted name '${parts[i]}' is one name, dot included`;
  const placeholders = form.match(/<\w+>/g)!;
  const role =
      placeholders[placeholders.length - parts.length + i].slice(1, -1);
  return `the quoted name '${parts[i]}' is one ${role} name, and a ${
      SERVICE_NAMES[form.split('.')[0]]} ${role} name cannot hold a dot`;
}

// `source` with its quotes removed, written as a resource name, when it is a
// table's resource name, resource URI or entry name outside a system entry
// group, holding them; '' when removing them leaves no such name; undefined
// for any other source.
function unquotedName(source: string): string|undefined {
  if (!QUOTE.test(source)) return undefined;
  const name = source.replace(/["`]/g, '');
  const named = (s: string) =>
      !s.match(ENTRY_NAME)?.[1].startsWith('@') &&
      (ENTRY_NAME.test(s) ||
       [
         BIGQUERY_TABLE_URI, BIGLAKE_TABLE_URI, SPANNER_TABLE_URI,
         ALLOYDB_TABLE_URI, CLOUDSQL_TABLE_URI, CLOUDSQL_SCHEMA_TABLE_URI,
       ].some(re => re.test(asResourceUri(s))));
  return named(name) ? asResourceName(name) : named(source) ? '' : undefined;
}

// The GCP resource name a Knowledge Catalog name of a first-party table
// builds, accepted or not, or undefined when `fqn` is in no such shape.
function catalogNameResourceName(fqn: string): string|undefined {
  const form = CATALOG_NAME_FORMS.find(([prefix]) => fqn.startsWith(prefix));
  if (!form || fqn.length > MAX_CATALOG_NAME_LENGTH) return undefined;
  const [prefix, count, resourceName] = form;
  const segs = catalogNameSegments(fqn.slice(prefix.length));
  if (segs.length !== count || segs.some(seg => seg === '')) return undefined;
  return resourceName(segs);
}

// A catalog name's dot-separated segments. A segment containing a reserved
// character, such as a domain-scoped project, is wrapped in backticks, so the
// dots and colons inside backticks do not split or fail. Returns [] when the
// quoting is malformed (an unquoted colon, an unclosed backtick, text after a
// closing backtick, or a backtick mid-segment outside quotes). With `colons`
// set, an unquoted colon after the first backtick stays in its segment.
// Dataplex reads a fullyQualifiedName that way: it splits the system and
// subtype off at the colons before the first backtick, and keeps the rest as
// the path.
export function catalogNameSegments(path: string, colons = false): string[] {
  const out: string[] = [];
  let cur = '';
  let state: 'start'|'unquoted'|'quoted'|'after_quote' = 'start';
  let colonOk = false;
  for (let i = 0; i < path.length; i++) {
    const ch = path[i];
    if (state === 'start') {
      if (ch === '`') {
        state = 'quoted';
        colonOk = colons;
      } else if (ch === '.') {
        out.push('');
      } else if (ch === ':' && !colonOk) {
        return [];
      } else {
        cur = ch;
        state = 'unquoted';
      }
    } else if (state === 'unquoted') {
      if (ch === '.') {
        out.push(cur);
        cur = '';
        state = 'start';
      } else if (ch === '`' || (ch === ':' && !colonOk)) {
        return [];
      } else {
        cur += ch;
      }
    } else if (state === 'quoted') {
      if (ch === '`') {
        // A doubled backtick inside a quoted segment is a literal backtick.
        if (path[i + 1] === '`') {
          cur += '`';
          i++;
        } else {
          state = 'after_quote';
        }
      } else {
        cur += ch;
      }
    } else {
      if (ch === '.') {
        out.push(cur);
        cur = '';
        state = 'start';
      } else {
        return [];
      }
    }
  }
  if (state === 'quoted') return [];
  out.push(cur);
  return out;
}

// The pairs of backticks or double quotes in `text`, as the index of each
// pair's opening and closing quote, in order. A quote opens a pair only when
// the same character follows later, and the next such character closes it.
// Inside a pair, the other quote character is ordinary.
function quotePairs(text: string): Array<[number, number]> {
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < text.length; i++) {
    const close =
        text[i] === '`' || text[i] === '"' ? text.indexOf(text[i], i + 1) : -1;
    if (close >= 0) {
      pairs.push([i, close]);
      i = close;
    }
  }
  return pairs;
}

// True when `source` holds whitespace outside a pair of backticks or double
// quotes, which marks it as a query. A space in the table's own name does not
// count (see withoutTableNameSpaces).
export function hasUnquotedWhitespace(source: string): boolean {
  const text = withoutTableNameSpaces(source);
  let from = 0;
  for (const [open, close] of quotePairs(text)) {
    if (/\s/.test(text.slice(from, open))) return true;
    from = close + 1;
  }
  return /\s/.test(text.slice(from));
}

// `source` with the spaces removed from the table's own name, the last segment
// of a resource name, resource URI, system entry name or catalog name. A name
// that ends with whitespace is left as it is.
function withoutTableNameSpaces(source: string): string {
  const named = RESOURCE_NAME.test(source.replace(/^\/\//, '')) ||
      !!source.match(ENTRY_NAME)?.[1].startsWith('@');
  const catalog =
      CATALOG_NAME_FORMS.some(([prefix]) => source.startsWith(prefix));
  const last = named ? source.lastIndexOf('/') :
      catalog        ? source.lastIndexOf('.') :
                       -1;
  const name = source.slice(last + 1);
  return last < 0 || /\s$/.test(name) ?
      source :
      source.slice(0, last + 1) + name.replaceAll(' ', '');
}

// The database a source lives in, for the one-database rule and source
// validation, or undefined when the source is in no accepted form: a bare name,
// a query, a graph rather than a table, a catalog name under a prefix kcmd does
// not accept, or one with the wrong number of segments. The result starts with
// its system, which DIALECT_OF_SYSTEM maps to the dialect the source infers,
// except for a source whose dialect is looked up (see dialectOfSources).
//
// A database is what a single query can reach: all of BigQuery, BigLake
// included because BigQuery reads it; one Spanner, AlloyDB or Cloud SQL for
// PostgreSQL database, or one Cloud SQL for MySQL or SQL Server instance. The
// segment counts are those of the Knowledge Catalog FQN reference. The shape
// of a Cloud SQL resource name cannot tell a SQL Server table from a
// PostgreSQL one, so this keys it on its database, and the one-database rule
// widens it to its instance once the lookup names SQL Server. Every
// third-party table gets the key `thirdparty`, which is no target's database.
// The one-database rule puts it in the database its entry's
// fullyQualifiedName names, or else with the other tables of its system.
export function databaseOf(written: string): string|undefined {
  if (hasUnquotedWhitespace(written)) return undefined;
  const source = asResourceUri(written);
  if (BIGQUERY_TABLE_URI.test(source) || BIGLAKE_TABLE_URI.test(source)) {
    return 'bigquery';
  }
  let m = source.match(SPANNER_TABLE_URI);
  if (m) return `spanner/${m[1]}/${m[2]}/${m[3]}`;
  // An AlloyDB database belongs to its cluster, and a table to a schema in it.
  m = source.match(ALLOYDB_TABLE_URI);
  if (m) return `alloydb/${m[1]}/${m[2]}/${m[3]}/${m[4]}`;
  // A Cloud SQL for MySQL table's database is its instance, as for the
  // `cloudsql_mysql:` form, so both spellings of one instance agree. A table
  // in a schema is in Cloud SQL for PostgreSQL or SQL Server, which the shape
  // cannot tell apart, so its key names neither engine.
  m = source.match(CLOUDSQL_TABLE_URI);
  if (m) return `cloudsql_mysql/${m[1]}.${m[2]}.${m[3]}`;
  m = source.match(CLOUDSQL_SCHEMA_TABLE_URI);
  if (m) return `cloudsql/${m[1]}.${m[2]}.${m[3]}.${m[4]}`;
  if (thirdPartyEntryOf(source)) return 'thirdparty';
  if (source.length > MAX_CATALOG_NAME_LENGTH) return undefined;
  m = source.match(/^([a-z_]+):(.+)$/);
  if (!m) return undefined;
  const seg = catalogNameSegments(m[2]);
  if (seg.length === 0 || seg.some(s => s.length === 0)) return undefined;
  const first = (n: number) => seg.slice(0, n).join('.');
  switch (m[1]) {
    case 'bigquery':
      return seg.length === 3 && !seg[1].includes('.') && !seg[2].includes('.') ?
          'bigquery' :
          undefined;
    case 'spanner':
      return seg.length === 5 ? `spanner/${seg[0]}/${seg[2]}/${seg[3]}` :
                                undefined;
    case 'alloydb':
      return seg.length === 6 ?
          `alloydb/${seg[0]}/${seg[1]}/${seg[2]}/${seg[3]}` :
          undefined;
    case 'cloudsql_mysql':
      return seg.length === 5 ? `cloudsql_mysql/${first(3)}` : undefined;
    case 'cloudsql_postgresql':
      return seg.length === 6 ? `cloudsql_postgresql/${first(4)}` : undefined;
    default:
      return undefined;
  }
}

// True when `source` names a table in a form `databaseOf` reads, as opposed to
// a legacy bare table name. An author writes only its GCP resource name
// (`parseSource` rejects the other forms); the resource URI and catalog name
// forms are read from an older push. The loader, the Knowledge Catalog emitter
// and the serializer share it so they agree on which sources are written back
// as authored.
export function isAcceptedSource(source: string|undefined): boolean {
  return source !== undefined && databaseOf(source) !== undefined;
}

// The source an entity is written with: its `authoredSource` when that names a
// table in a form `databaseOf` reads, and otherwise its `dataSource`, shown as
// a resource name. A model is serialized, shown and judged by it.
export function writtenSource(
    entity: {authoredSource?: string; dataSource?: string}): string {
  const authored = entity.authoredSource?.trim();
  return authored !== undefined && isAcceptedSource(authored) ?
      authored :
      asResourceName(entity.dataSource ?? '');
}

// Maps an accepted source string (or catalog resource path) to the IR's
// canonical `dataSource`. A GCP resource name is read as its resource URI
// first. A BigQuery or BigLake resource URI becomes the dot-separated table
// string. A Spanner, AlloyDB or Cloud SQL resource URI is returned as the URI,
// with the leading `//`. Anything else is returned trimmed. Shared by the
// loader (`parseSource`) and the Knowledge Catalog reader (`readEntityV2`), so
// a pulled entity gets the `dataSource` loading its source would give.
export function sourceToDataSource(source: string): string {
  const value = asResourceUri(source.trim());
  const bqUri = value.match(BIGQUERY_TABLE_URI);
  if (bqUri) return `${bqUri[1]}.${bqUri[2]}.${bqUri[3]}`;
  const biglakeUri = value.match(BIGLAKE_TABLE_URI);
  if (biglakeUri) {
    const [, project, catalog, , parent, table] = biglakeUri;
    return `${project}.${catalog}.${parent}.${table}`;
  }
  return value;
}

// The dialect each Cloud SQL table or view entry type gives.
export const DIALECT_OF_ENTRY_TYPE: Record<string, string> = {
  'cloudsql-mysql-table': 'MYSQL',
  'cloudsql-mysql-view': 'MYSQL',
  'cloudsql-postgresql-table': 'POSTGRES',
  'cloudsql-postgresql-view': 'POSTGRES',
  'cloudsql-sqlserver-table': 'SQLSERVER',
  'cloudsql-sqlserver-view': 'SQLSERVER',
};

// The dialect each fullyQualifiedName prefix of a third-party table gives.
export const DIALECT_OF_FQN_PREFIX = new Map([
  ['snowflake', 'SNOWFLAKE'], ['databricks', 'DATABRICKS'], ['mysql', 'MYSQL'],
  ['postgresql', 'POSTGRES'], ['sqlserver', 'SQLSERVER'],
]);
// The shape of a Knowledge Catalog entry name.
const ENTRY_NAME =
    /^projects\/[^/]+\/locations\/[^/]+\/entryGroups\/([^/]+)\/entries\/(.+)$/;
// The entry name form, as messages show it.
export const ENTRY_NAME_FORM =
    'projects/<p>/locations/<l>/entryGroups/<g>/entries/<id>';
// How a source names a table outside Google Cloud, as messages say it.
export const THIRD_PARTY_SOURCE = 'A table outside Google Cloud is written ' +
    `as the entry name of its Knowledge Catalog entry, '${ENTRY_NAME_FORM}'.`;

// The Knowledge Catalog entry of a table outside Google Cloud. Its entry group
// is not a system one. `name` is the entry name the source writes.
export interface ThirdPartyEntry {
  project: string;
  location: string;
  name: string;
}

// The third-party entry `source` names, or undefined when it names none, as
// an entry name with quotes does.
export function thirdPartyEntryOf(source: string): ThirdPartyEntry|undefined {
  const name = source.trim();
  const m = name.match(ENTRY_NAME);
  if (!m || m[1].startsWith('@') || QUOTE.test(name)) return undefined;
  const [, project, , location] = name.split('/');
  return {project, location, name};
}

// True when `entity` is written with a third-party table's entry name.
export function bindsThirdPartyTable(
    entity: {authoredSource?: string}): boolean {
  return thirdPartyEntryOf(entity.authoredSource ?? '') !== undefined;
}

// The key LoadOptions.sourceDialects holds a source's dialect under: a Cloud
// SQL table's resource name, a third-party table's entry name, or a Spanner
// table's database. Undefined for a source whose own name gives its dialect.
export function dialectLookupKey(source: string): string|undefined {
  return cloudSqlTableOf(source)?.resourceName ??
      thirdPartyEntryOf(source)?.name ?? spannerDatabaseOf(source);
}

// The resource name of the database the Spanner table `source` is in.
// Undefined for any other source and for a name with quotes.
export function spannerDatabaseOf(source: string): string|undefined {
  const uri = asResourceUri(source.trim());
  return !QUOTE.test(uri) && SPANNER_TABLE_URI.test(uri) ?
      uri.slice(2, uri.lastIndexOf('/tables/')) :
      undefined;
}

// Why `source` is not accepted when it is a Knowledge Catalog entry name in a
// system entry group, one whose id starts with `@`, such as `@bigquery`.
// Undefined for any other source. The entry id of a Google Cloud table in a
// system entry group is its GCP resource name, so the message names it as the
// source to write, without quotes, when the loader accepts that name. Any
// other id, such as a dataset's, gets an example. An id with whitespace
// outside the table's own name gets no name to write.
function systemEntrySourceError(source: string, ctx: string): string|undefined {
  const entry = source.match(ENTRY_NAME);
  if (!entry?.[1].startsWith('@')) return undefined;
  const id = entry[2].replace(/^\/\//, '').replace(/["`]/g, '');
  const where = `Semantic model load error: ${ctx}: source '${source}' is a ` +
      `Knowledge Catalog entry name in the system entry group '${entry[1]}'`;
  if (hasUnquotedWhitespace(id)) return `${where}, and ${NO_SPACE}.`;
  const write = RESOURCE_NAME.test(id) && isAcceptedSource(id) ?
      `: '${id}'` :
      `, such as ` +
          `'bigquery.googleapis.com/projects/<p>/datasets/<d>/tables/<t>'`;
  return `${where}; write the table's resource name instead${write}.`;
}

// Google Cloud services whose tables the preview does not support yet, each
// with its resource URI host and its catalog name prefix.
const UNSUPPORTED_SERVICES:
    Array<{name: string; host: string; prefix: string}> = [
  {name: 'Bigtable', host: 'bigtable.googleapis.com', prefix: 'bigtable:'},
  {
    name: 'Dataproc Metastore',
    host: 'metastore.googleapis.com',
    prefix: 'dataproc_metastore:',
  },
];

// Why `source` is not accepted when it names a table of a Google Cloud service
// the preview does not support yet, as a resource URI, a resource name, a
// catalog name or an entry name whose id is one of those. Undefined for any
// other source.
function unsupportedServiceSourceError(
    source: string, ctx: string): string|undefined {
  const uri = asResourceUri(source.match(ENTRY_NAME)?.[2] ?? source);
  const service = UNSUPPORTED_SERVICES.find(
      s => uri.startsWith(`//${s.host}/`) || source.startsWith(s.prefix));
  return service ?
      `Semantic model load error: ${ctx}: source '${source}' is a ` +
          `${service.name} resource; the preview does not support ` +
          `${service.name} sources yet.` :
      undefined;
}

// True when `source` is in a Google Cloud form, accepted or not: a resource
// name or resource URI, a catalog name of a Google Cloud system, or an entry
// name in a system entry group.
export function isGoogleCloudForm(source: string): boolean {
  const system = source.match(/^([a-z_]+):/)?.[1];
  return RESOURCE_NAME.test(source.replace(/^\/\//, '')) ||
      [...CATALOG_NAME_FORMS.map(([p]) => p),
       ...UNSUPPORTED_SERVICES.map(s => s.prefix)]
          .some(p => p.startsWith(`${system}:`)) ||
      !!source.match(ENTRY_NAME)?.[1].startsWith('@');
}

// Why `source` is not accepted when it is a catalog name under a third-party
// prefix, such as `snowflake:acme.retail.public.orders`. Undefined for any
// other source.
function thirdPartyNameError(source: string, ctx: string): string|undefined {
  return DIALECT_OF_FQN_PREFIX.has(source.match(/^([a-z]+):/)?.[1] ?? '') ?
      `Semantic model load error: ${ctx}: source '${source}' is a ` +
          `Knowledge Catalog name; write the entry name of the table's ` +
          `Knowledge Catalog entry instead, such as '${ENTRY_NAME_FORM}'.` :
      undefined;
}

// Reads an entity's `source` into the dotted name the generators use and the
// source as written. Throws on a form the loader does not accept. A profile
// file's sources are read here too, so they follow the same rules. With
// `importVersion`, the version of the model file the source is in, a bare
// table name's error also names `kcmd import`, which completes a model file's
// bare names but not a profile file's.
export function parseSource(
    source: string, opts: LoadOptions, ctx: string, warnings?: string[],
    importVersion?: FormatVersion): ParsedSource {
  const trimmed = source.trim();

  if (hasUnquotedWhitespace(trimmed)) {
    throw new SemanticModelError(
        `Semantic model load error: ${ctx}: source '${trimmed}' looks like a ` +
        `SQL query; a query-valued source is not supported yet. Bind 'source' ` +
        `to a physical table using its GCP resource name (e.g. ` +
        `'bigquery.googleapis.com/projects/<p>/datasets/<d>/tables/<t>').`);
  }
  if (trimmed !== source) {
    throw new SemanticModelError(`Semantic model load error: ${ctx}: source '${
        source}' ${AROUND_WHITESPACE}.`);
  }

  const problem = oldSourceForm(trimmed);
  // The accepted forms: a GCP resource name, or a third-party entry name.
  if (problem === undefined && isAcceptedSource(trimmed)) {
    const key = dialectLookupKey(trimmed);
    const sourceDialect = key && opts.sourceDialects?.get(key);
    return {
      authoredSource: trimmed,
      dataSource: sourceToDataSource(trimmed),
      ...(sourceDialect ? {sourceDialect} : {}),
    };
  }
  if (opts.warnUnacceptedSource) {
    warnings?.push(
        `${ctx}: source '${trimmed}' is not a valid GCP resource name.`);
    return {authoredSource: trimmed, dataSource: ''};
  }
  if (problem !== undefined) {
    throw new SemanticModelError(`Semantic model load error: ${ctx}: source '${
        trimmed}' is ${problem}.`);
  }
  // Legacy instance-based AlloyDB name: reported in any spelling with the
  // cluster-based name to write.
  const legacyAlloy =
      asResourceUri(trimmed).match(LEGACY_ALLOYDB_INSTANCE_URI);
  if (legacyAlloy) {
    throw new SemanticModelError(
        `Semantic model load error: ${ctx}: source '${trimmed}' uses the ` +
        `legacy instance-based AlloyDB URI. An AlloyDB database belongs to ` +
        `its cluster and a table to a schema in it; write ` +
        `'alloydb.googleapis.com/projects/${legacyAlloy[1]}/locations/${
            legacyAlloy[2]}/clusters/${legacyAlloy[3]}/databases/${
            legacyAlloy[4]}/schemas/<schema>/tables/${legacyAlloy[5]}'.`);
  }

  const unsupported = unsupportedServiceSourceError(trimmed, ctx) ??
      systemEntrySourceError(trimmed, ctx) ??
      thirdPartyNameError(trimmed, ctx);
  if (unsupported) throw new SemanticModelError(unsupported);

  if (trimmed.length > MAX_CATALOG_NAME_LENGTH) {
    throw new SemanticModelError(
        `Semantic model load error: ${ctx}: source exceeds the ${
            MAX_CATALOG_NAME_LENGTH}-character limit (${
            trimmed.length} characters).`);
  }

  // Bare table name: no `/`, which every resource URI and resource name has,
  // and no `:` scheme or prefix.
  const isBareTableName = trimmed.length > 0 && !trimmed.includes('/') &&
      !trimmed.includes(':');
  let dotted: string|undefined;
  if (isBareTableName) {
    // With `importVersion`, the example also names the command that completes
    // a model file's bare names.
    const viaImport = importVersion ?
        `\nOr run '${
            importCommand(
                '--source-prefix <prefix>', {version: importVersion})}' to ` +
            `complete each bare table name from the database or Knowledge ` +
            `Catalog entry group that <prefix> names.` :
        '';
    // A name whose example would hold whitespace kcmd cannot write gets no
    // name to write. Any other name gets an example built from its parts when
    // the loader accepts the example, and the general error below otherwise,
    // which says so when only a quoted name's dot keeps the example out. A
    // path in one pair of backticks counts as its parts, as import reads it
    // under a BigQuery or BigLake prefix.
    const segs = bareNameSegments(trimmed, true);
    if (segs.length > 0 && segs.length <= 4 && segs.every(s => s.length > 0)) {
      const form =
          segs.length === 4 ? TABLE_FORMS.biglake : TABLE_FORMS.bigquery;
      const write = segs.length === 4 ?
          'Write its BigLake resource name instead:' :
          "Write the table's GCP resource name instead, for example:";
      const example = fillForm(form, segs)!;
      if (hasUnquotedWhitespace(example)) {
        throw new SemanticModelError(
            `Semantic model load error: ${ctx}: bare table name '${trimmed}' ` +
            `is not a valid source, and ${NO_SPACE}. ${THIRD_PARTY_SOURCE}`);
      }
      if (oldSourceForm(example) === undefined && isAcceptedSource(example)) {
        throw new SemanticModelError(
            `Semantic model load error: ${ctx}: bare table name '${trimmed}' ` +
            `is not a valid source. ${write}\n  source: ${example}${viaImport}`);
      }
      dotted = dottedPartProblem(segs, form, false);
    }
  }

  // Each table form with its placeholders shortened, such as <p> for
  // <project>, and what it is for where its service has two.
  const forms = Object.entries(TABLE_FORMS).map(([kind, form]) => {
    const short = form.replace(
        /<(\w+)>/g,
        (_, name: string) => `<${name === 'database' ? 'db' : name[0]}>`);
    const use = FORM_USES[kind];
    return `'${short}'${use ? ` (${use})` : ''}`;
  });
  throw new SemanticModelError(
      `Semantic model load error: ${ctx}: source '${trimmed}' is not a valid ` +
      `table reference${dotted ? `; ${dotted}` : ''}. Expected a GCP ` +
      `resource name (${forms.slice(0, -1).join(', ')}, or ${forms.at(-1)}), ` +
      `or, for a table outside Google Cloud, the entry name of its ` +
      `Knowledge Catalog entry ('${ENTRY_NAME_FORM}').`);
}

// The parts of a bare table name, without their quotes. A part in backticks
// or double quotes is one name, dots included, and a doubled quote character
// in it, as in "a""b", is one literal quote. The quotes are those
// hasUnquotedWhitespace reads. Returns [] when a quote does not wrap a whole
// part. With `bigQuery`, a path in one pair of backticks, as BigQuery writes
// `p.d.t`, has the parts of the same path written without them. A path in one
// pair of double quotes is one name.
export function bareNameSegments(name: string, bigQuery: boolean): string[] {
  return bareNameParts(name, bigQuery).map(p => p.text);
}

// The parts bareNameSegments gives, each with whether quotes wrap it.
export function bareNameParts(name: string, bigQuery: boolean):
    Array<{text: string; quoted: boolean}> {
  const pairs = quotePairs(name);
  if (bigQuery && name[0] === '`' && pairs.length === 1 && pairs[0][0] === 0 &&
      pairs[0][1] === name.length - 1) {
    return bareNameParts(name.slice(1, -1), false);
  }
  const closeOf = new Map(pairs);
  const parts: Array<{text: string; quoted: boolean}> = [];
  let start = 0;
  while (true) {
    let part = /^[^.`"]*/.exec(name.slice(start))![0];
    let end = start + part.length;
    const firstClose = part ? undefined : closeOf.get(start);
    if (firstClose !== undefined) {
      let close = firstClose;
      part = name.slice(start + 1, close);
      // Pairs that touch, as in "a""b", are one name.
      while (name[close + 1] === name[start] && closeOf.has(close + 1)) {
        const next: number = closeOf.get(close + 1)!;
        part += name.slice(close + 1, next);
        close = next;
      }
      end = close + 1;
    }
    parts.push({text: part, quoted: firstClose !== undefined});
    if (end === name.length) return parts;
    if (name[end] !== '.') return [];
    start = end + 1;
  }
}


// A model document a command loads: its handle, its text and, when it was
// read from a model file, that file's path.
export interface ModelDocument {
  name: string;
  text: string;
  path?: string;
}

// `message`, a load error in the model document `doc`, naming the document by
// its path when it has one, and else by its handle.
export function modelDocumentError(
    doc: ModelDocument, message: string): string {
  return `Model document '${doc.path ?? doc.name}': ${message}`;
}

// A single model parsed from one authored model file, tagged with that file's
// name so a consumer (a deploy leg) can attribute warnings and errors back to
// the file the author wrote.
export interface LoadedModel {
  // The model file this was parsed from: the `.yaml` basename the layout
  // discovered (e.g. `sales` for `sales.yaml`), not a filesystem path. Used
  // only to prefix this model's warnings/errors so they point at the author's
  // file; not part of the deployed IR.
  document: string;
  model: SemanticModel;
}

export interface LoadedModels {
  models: LoadedModel[];
  // Loader warnings across all documents, each prefixed with its document name.
  warnings: string[];
  // Set when a document failed to parse or violated the schema, naming the
  // document as modelDocumentError does. `models` then holds whatever parsed
  // before the failure; callers should treat a set `error` as fatal and not
  // deploy.
  error?: string;
}

/**
 * Loads every authored document into the IR once, so a multi-destination push
 * parses and validates each model a single time and fans the result out to each
 * deploy leg (BigQuery, Knowledge Catalog) rather than re-parsing per leg.
 *
 * A parse/schema error is returned as `error` (naming the document) rather than
 * thrown, mirroring how the deploy legs previously reported it; loader warnings
 * are prefixed with their document name.
 *
 * Each document needs the SQL parser as loadModels does, so call
 * `loadSqlEngine()` first. Without it, this throws the parser's plain Error.
 */
export function loadSemanticModels(
    docs: ModelDocument[],
    opts: LoadOptions = {}): LoadedModels {
  const models: LoadedModel[] = [];
  const warnings: string[] = [];
  for (const doc of docs) {
    let loaded: LoadResult;
    try {
      loaded = loadModels(doc.text, {document: doc.name, ...opts});
    } catch (err) {
      if (!(err instanceof SemanticModelError)) throw err;
      return {
        models,
        warnings,
        error: modelDocumentError(doc, err.message),
      };
    }
    for (const w of loaded.warnings) warnings.push(`[${doc.name}] ${w}`);
    for (const model of loaded.models) {
      models.push({document: doc.name, model});
    }
  }
  return {models, warnings};
}
