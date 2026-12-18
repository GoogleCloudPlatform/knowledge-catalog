// Imports a third-party (or first-party) semantic model YAML document into a
// valid kcmd semantic model document.

import {isDeepStrictEqual} from 'node:util';
import * as yaml from 'yaml';

import {checkProfileFileName, ProfileFileError, profileModelMismatchError, profileNameError, profileParseError, vanillaSiblingError} from '../layouts/semantic-model';
import {keyText} from './block_data';
import {checkCatalogAspects} from './deploy_knowledge_catalog';
import {deploymentTargetError, targetProblem} from './deployment_target';
import {ALLOWED_DIALECTS, ALLOWED_DIALECTS_0_3, isFieldBound, isOssie03Version, normalizeDataType, OSSIE_0_3_VERSION, ossie03Enabled, OSSIE_SQL, ProfileSpec, SemanticModel, SqlDialect} from './ir';
import {article, bareNameParts, bareNameSegments, blockDataError, ConstructPlacement, dialectLookupKey, dottedPartProblem, entitiesWord, entityWord, extensionsKey, fillForm, FLAVOR_PLACEMENT, flavorOf, FormatVersion, fromDocument, GOOGLE_VENDOR, googleVersionOf, hasGoogleBlock, hasUnquotedWhitespace, isAcceptedSource, isGoogleCloudForm, isGoogleVendor, isImportVersion, isRecord, joinKeyLoadWarnings, keepsBlockProfiles, listed, loadModels, metricTableEntities, modelAiContexts, NO_SPACE, noSqlReason, oldSourceForm, parseSource, rootModelVersion, SemanticModelError, SOURCE_NAMES, TABLE_FORMS, tableSourceProblem, THIRD_PARTY_SOURCE, writtenVersion} from './loader';
import {isRegularOssieIdentifier, lowerAscii, MAX_ENTRY_DESCRIPTION, NameKind, NameLookup, nameProblem, unquoteOssieIdentifier, upperAscii} from './names';
import {SerializedFile} from './osi_converter';
import {sentence} from './parameters';
import {updatedData} from './pull_update';
import {declaredProfiles, DialectLoad, filterReportedInlineNoTextWarnings, isBigQueryProfile, loadProfileFile, missingTextRecord, namedProfileErrors, plainCopy, ProfileFiles, profileTranspileTargets, readerMessage, readProfileSpecs, resolveKeyOrJoinField, sourcesDialect, transpilesSomething, TranspileOutcomes} from './resolve_profiles';
import {dialectErrors, SourceDialects, sourcesToLookUp, tableFqnParts} from './source_dialect';
import {OssieNode, ossieNodes, ossieReferences, ossieTree} from './ossie_parser';
import {columnReferences, columnsForSource, entitiesReached, entryQuotedMatch, isColumnName, requalified, withoutQualifier} from './sql_expr_utils';
import {EntityMetricsIndex, entityMetricsIndex, loadSqlEngine, ossieMetricSql, soleColumn, validateOssieSql} from './sql_parser';
import {hasDoubleQuotedColumn, spannerTranslation, transpileModel} from './transpile';
import {localChecks, pruningLines, withProfileFiles, yamlChangedStatementErrors} from './validate';
import {documentValue, YAML_OPTIONS, yamlErrorMessage} from './yaml_options';
import {linkNodes, movedItems, nodeJson, parseForUpdate, spliced, updateText, wrappedRoot} from './yaml_update';

/** Input model file extensions recognized by `kcmd import`. */
export const MODEL_INPUT_EXTENSION = /\.(?:ya?ml|json)$/i;

/** Options controlling how a semantic model YAML document is imported. */
export interface ImportSemanticModelOptions {
  /**
   * Target output flavor (`'ossie'` or `'google'`); defaults to input flavor.
   */
  flavor?: 'ossie'|'google';
  /**
   * First-party GCP container resource name used to qualify bare table
   * sources, or the name of a Knowledge Catalog entry group
   * (`projects/<p>/locations/<l>/entryGroups/<g>`) whose table entries complete
   * them by their fullyQualifiedName.
   */
  sourcePrefix?: string;
  /**
   * Lists every entry of an entry group, as `CatalogClient.listEntries` does.
   * Required when `sourcePrefix` names an entry group.
   */
  listEntries?: EntryLister;
  /**
   * Reads the dialect of each Cloud SQL, Spanner and third-party table the
   * files `texts` name, as `sourceDialects` does for push. Without it, the
   * dialect of each such table is unknown.
   */
  readDialects?: (texts: string[]) => Promise<SourceDialects>;
  /**
   * When true, push's checks read an ANSI_SQL text on a table whose dialect
   * no lookup read as DialectLoad.readWithoutDialect says. Pull sets it for
   * the import it runs with no table's dialect read, as its own checks read.
   */
  readWithoutDialect?: boolean;
  /** When true, adds `BIGQUERY` translations (and `SPANNER` from `sql` in 0.3.0). */
  transpile?: boolean;
  /**
   * When true, treats any third-party repair warning as a hard error, except
   * completing a bare table source from `sourcePrefix`.
   */
  strict?: boolean;
  /**
   * Sibling `<model>.profile.<name>.yaml` files located beside the input file.
   * A conversion to vanilla writes them into the model file, and a
   * Google-flavor import of a Google-flavor model writes them beside it.
   */
  profileFiles?: SerializedFile[];
  /**
   * The input file's name. The warning that a JSON input was written as YAML
   * names it, or `<model>.yaml` when it is unset. When set, in strict mode
   * each message about the model's bindings names the input file or profile
   * file that holds them.
   */
  fileName?: string;
  /**
   * Whether the import writes `files`, the model file first, with the model
   * file over the input file. An import that stops writes nothing over it.
   * A third-party import asks. When it writes over its input, the import
   * that the advice to add a BigQuery text suggests reads `files`. When the
   * written file also has a `GOOGLE` block or is a `0.3.0.dev0/google`
   * document, a message that names an import command names one with
   * `--input first-party`, which reads that file.
   */
  overwritesInput?: (files: SerializedFile[]) => Promise<boolean>;
  /**
   * The first error the import that the advice to add a BigQuery text
   * suggests would stop on, or null when it would write its files. That
   * import is this one again with `--transpile`. With `readsWritten`, it
   * reads `files`, which this import writes over its input, and with
   * `firstParty` it takes `--input first-party`. Called only when that advice
   * may be given. Without it, the advice names the command alone.
   */
  transpileOutcome?:
      (files: SerializedFile[], readsWritten: boolean,
       firstParty: boolean) => Promise<string|null>;
}

/** Lists the entries of an entry group. */
export type EntryLister =
    (project: string, location: string, entryGroup: string) =>
        AsyncIterable<{name: string; fullyQualifiedName?: string}>;

/** Result of importing a semantic model YAML document. */
export interface ImportSemanticModelResult {
  /** True when `errors` is empty and `files` was produced. */
  ok: boolean;
  /**
   * Generated output files (`<model>.yaml` and any
   * `<model>.profile.<name>.yaml` files), or `[]` when `ok` is false.
   */
  files: SerializedFile[];
  /** Non-fatal repair and translation diagnostics. */
  warnings: string[];
  /** Validation or strict-mode errors that prevented file output. */
  errors: string[];
}

/**
 * Parsed representation of a validated `--source-prefix` container resource
 * name.
 */
interface ParsedSourcePrefix {
  base: string;
  known: string[];
  child?: string;
  tableParts?: number;
  defaultSchema?: string;
}

/** A `--source-prefix` that names a Knowledge Catalog entry group. */
interface EntryGroupPrefix {
  /** The entry group's name, as written. */
  base: string;
  project: string;
  location: string;
  group: string;
  list: EntryLister;
}

/** An entry of the `--source-prefix` entry group that names a table or view. */
interface TableEntry {
  /** The entry's name, under the entry group as `--source-prefix` writes it. */
  name: string;
  fullyQualifiedName: string;
  /** The parts of `fullyQualifiedName` after its prefix, unquoted. */
  parts: string[];
}

/** Mutable representation of a semantic model document during import. */
interface ImportDocument {
  /**
   * The input, or the block YAML a JSON input is rewritten as. Import writes
   * a changed file by changing only the parts of it that change.
   */
  text: string;
  /** `text`, parsed. */
  document: yaml.Document.Parsed;
  /**
   * Maps each object and array in `root` to the node of `document` it copies.
   */
  links: Map<object, yaml.Node>;
  /** Deep-copied root YAML document object. */
  root: Record<string, any>;
  /** First semantic model entry (`root.semantic_model[0]`). */
  model: Record<string, any>;
  /** Dataset/entity objects in `model`. */
  datasets: Record<string, any>[];
  /** Relationship objects in `model`. */
  relationships: Record<string, any>[];
  /** Metric objects in `model`. */
  metrics: Record<string, any>[];
  /**
   * Input document format version (`'0.2.0.dev0'` or `'0.2.0.dev0/google'`).
   */
  inputVersion: FormatVersion;
  /** Target output format version (`'0.2.0.dev0'` or `'0.2.0.dev0/google'`). */
  targetVersion: FormatVersion;
  /** Validated `--source-prefix` container resource name, if supplied. */
  sourcePrefix?: ParsedSourcePrefix;
  /** The `--source-prefix` entry group, if it names one. */
  entryGroup?: EntryGroupPrefix;
  /**
   * The table entries of `entryGroup`, listed when a dataset's source is a
   * bare table name.
   */
  entryTables?: TableEntry[];
  /**
   * The dialect `sourcesDialect` gives the repaired sources, in which push
   * reads an `ANSI_SQL` text of the model file. Set by the repair step.
   */
  impliedDialect?: string|null;
  /** The version of an Ossie file that held its model at the document root. */
  rootVersion?: string;
  /** The editor schema line import removes, which it reports when it writes. */
  schemaLine?: string;
  /** The line that reports the hyphens import gave the model name, if any. */
  hyphenation?: string;
  /** Whether strict mode (`--input first-party`) is active. */
  strict: boolean;
  /**
   * Push's error for the first profile file import reads beside the input
   * that breaks a profile file rule, or undefined (see profileFileRuleError).
   * Set once the input is parsed.
   */
  profileFileError?: string;
  /** True when any mutations have been applied to `root`. */
  modified: boolean;
  /** Collected non-fatal warnings. */
  warnings: string[];
  /** Collected validation or strict-mode errors. */
  errors: string[];
  /** Appends `msg` to `errors` in strict mode or `warnings` otherwise. */
  warnOrError: (msg: string) => void;
  /**
   * Reports a repair: `done`, what import changed, as a warning, or in strict
   * mode, which writes nothing, `needed`, what the input needs, as an error.
   */
  repair: (done: string, needed: string) => void;
}

/**
 * The flavor whose words and advice import's messages use. Strict mode writes
 * nothing on an error, so its messages point at the input file and use the
 * input's flavor. Otherwise they point at the file import writes and use the
 * flavor it writes. See LoadOptions.messageFlavor.
 */
function messageFlavor(
    doc: Pick<ImportDocument, 'strict'|'inputVersion'|'targetVersion'>):
    FormatVersion {
  return doc.strict ? doc.inputVersion : doc.targetVersion;
}

const STANDARD_AI_CONTEXT_KEYS =
    new Set(['instructions', 'synonyms', 'examples']);

// The loader's warning for a source it leaves as written.
const LOADER_SOURCE_WARNING =
    /^(.*?): source '(.*)' is not a valid GCP resource name\.$/s;

// Why no name to write is given when the name holds a quote.
const NO_QUOTE = 'kcmd cannot name a table whose name holds a quote';

// Each kind of --source-prefix for the service `prefix` names, or every kind
// when there is no prefix. The prefix's own kind comes first, so advice names
// its form.
function prefixKinds(prefix?: ParsedSourcePrefix):
    typeof SOURCE_PREFIX_PATTERNS {
  const host = prefix?.base.split('/')[0];
  const own = prefix &&
      SOURCE_PREFIX_PATTERNS.find(k => k.re.test(prefix.base))?.form;
  return SOURCE_PREFIX_PATTERNS.filter(
      k => host === undefined || k.form.startsWith(`${host}/`))
      .sort((a, b) => Number(b.form === own) - Number(a.form === own));
}

// The warning for `source`, which import leaves as written after a run with
// `prefix`, if any. It gives the name to write when the loader names one,
// or another --source-prefix run when a prefix of that kind, or of any kind
// when none ran, completes the name, or else why the table cannot be named.
// `oneName` is as for completes.
function sourceWarning(
    ctx: string, source: string, prefix?: ParsedSourcePrefix,
    oneName = false): string {
  const problem = oldSourceForm(source);
  if (problem !== undefined) {
    return `${ctx}: source '${source}' is ${problem}. 'kcmd push' rejects ` +
        `the file until it is repointed.`;
  }
  const kinds = prefixKinds(prefix);
  const bare = !/[/:]/.test(source);
  const rerun = bare && completes(source, kinds, oneName);
  const quoted = kinds.some(k => {
    const parts = prefixSegments(source, k.form);
    return !parts.length || parts.some(p => /[`"]/.test(p));
  });
  // Only the table's own name, the last part, may hold a space, and not at
  // its end. No part may hold any other whitespace.
  const segments = bareNameSegments(source, true);
  const spaced = segments.slice(0, -1).some(s => /\s/.test(s)) ||
      /[^\S ]|\s$/.test(segments.at(-1) ?? '');
  const cannot = !bare || rerun ? undefined :
      spaced                   ? NO_SPACE :
      quoted                   ? NO_QUOTE :
                                 undefined;
  const dotted = !bare || rerun || cannot ?
      undefined :
      kinds.map(k => ({
             form: k.form,
             why: dottedPartProblem(prefixSegments(source, k.form), k.form),
           }))
          .find(d => d.why);
  return `${ctx}: source '${source}' is not a valid GCP resource name` +
      (cannot ? `, and ${cannot}. ` :
           dotted ? `; ${dotted.why}. Write the table's GCP resource name ` +
                   `instead, such as '${dotted.form}'. ` :
                    '; ') +
      `'kcmd push' rejects the file until it is repointed` +
      (rerun ? `, or until 'kcmd import' runs again with ${
                   prefix ? 'a different ' : ''}'--source-prefix'.` :
               '.') +
      (isGoogleCloudForm(source) ? '' : ` ${THIRD_PARTY_SOURCE}`);
}

// Push's error for `source`, read as the loader reads a source in `ctx`, or
// undefined when push accepts it.
function sourceError(source: string, ctx: string): string|undefined {
  try {
    parseSource(source, {}, ctx);
    return undefined;
  } catch (err) {
    if (!(err instanceof SemanticModelError)) throw err;
    return readerMessage(err);
  }
}

const ALLOWED_DIALECT_SET = new Set<string>(ALLOWED_DIALECTS);
const ALLOWED_DIALECT_0_3_SET = new Set<string>(ALLOWED_DIALECTS_0_3);

// Normalizes a dialect name for lookup: ASCII case-folding in 0.3.0, and
// standard upper-casing in 0.2.0.dev0 for flag-off parity.
function dialectKey(dialect: string, ossie03: boolean): string {
  const trimmed = dialect.trim();
  return ossie03 ? upperAscii(trimmed) : trimmed.toUpperCase();
}

// Each vendor dialect label, with the dialect it names, and the dialect it
// names instead when every table that runs it has that dialect: GoogleSQL is
// SPANNER on a GoogleSQL Spanner table, and PostgreSQL is ALLOYDB on an
// AlloyDB table.
const DIALECT_ALIASES:
    Readonly<Record<string, readonly [SqlDialect, SqlDialect?]>> = {
  GOOGLE_SQL: ['BIGQUERY', 'SPANNER'],
  GOOGLESQL: ['BIGQUERY', 'SPANNER'],
  POSTGRESQL: ['POSTGRES', 'ALLOYDB'],
  TSQL: ['SQLSERVER'],
};

// Entity `ds` as sourcesDialect reads it, with the dialect `load` gives its
// table.
function lookedUpEntity(ds: Record<string, any>, load: DialectLoad) {
  const source = typeof ds.source === 'string' ? ds.source : undefined;
  const key = source && dialectLookupKey(source.trim());
  return {
    abstract: Boolean(ds.abstract),
    authoredSource: source,
    dataSource: '',
    sourceDialect: key ? load.sourceDialects?.get(key) : undefined,
  };
}

// The dialect of entity `ds`'s own table, as push reads it with the dialects
// `load` gives. Undefined when it has no table.
function tableDialect(
    ds: Record<string, any>, load: DialectLoad): string|null|undefined {
  return sourcesDialect({entities: [lookedUpEntity(ds, load)]});
}

// Each kind of --source-prefix: its pattern, the child container a bare name
// adds under it, if any, the resource name of a table under it, the most
// parts a table's name takes where that is more than one, and the schema a
// table's name leaves out, if any.
const SOURCE_PREFIX_PATTERNS: ReadonlyArray<{
  re: RegExp;
  child?: string;
  form: string;
  tableParts?: number;
  defaultSchema?: string;
}> = [
  {
    re: /^bigquery\.googleapis\.com\/projects\/([^/]+)$/,
    child: 'datasets',
    form: TABLE_FORMS.bigquery,
  },
  {
    re: /^bigquery\.googleapis\.com\/projects\/([^/]+)\/datasets\/([^/.]+)$/,
    form: TABLE_FORMS.bigquery,
  },
  {
    re: /^biglake\.googleapis\.com\/projects\/([^/]+)\/catalogs\/([^/.]+)$/,
    child: 'namespaces',
    form: TABLE_FORMS.biglake,
  },
  {
    re: /^biglake\.googleapis\.com\/projects\/([^/]+)\/catalogs\/([^/.]+)\/namespaces\/([^/.]+)$/,
    form: TABLE_FORMS.biglake,
  },
  {
    re: /^biglake\.googleapis\.com\/projects\/([^/]+)\/catalogs\/([^/.]+)\/databases\/([^/.]+)$/,
    form: TABLE_FORMS.biglakeHive,
  },
  {
    re: /^spanner\.googleapis\.com\/projects\/([^/]+)\/instances\/([^/]+)\/databases\/([^/]+)$/,
    form: TABLE_FORMS.spanner,
    // A table in a named schema is named '<schema>.<table>'.
    tableParts: 2,
    // In a PostgreSQL-dialect Spanner database, a table in the default schema
    // `public` has no schema in its Knowledge Catalog name, so
    // `public.stations` is the table `stations`.
    defaultSchema: 'public',
  },
  {
    re: /^alloydb\.googleapis\.com\/projects\/[^/]+\/locations\/[^/]+\/clusters\/[^/]+\/databases\/([^/]+)$/,
    child: 'schemas',
    form: TABLE_FORMS.alloydb,
  },
  {
    re: /^alloydb\.googleapis\.com\/projects\/[^/]+\/locations\/[^/]+\/clusters\/[^/]+\/databases\/([^/]+)\/schemas\/([^/]+)$/,
    form: TABLE_FORMS.alloydb,
  },
  {
    re: /^cloudsql\.googleapis\.com\/projects\/[^/]+\/locations\/[^/]+\/instances\/[^/]+\/databases\/([^/]+)$/,
    form: TABLE_FORMS.cloudsql,
  },
  {
    re: /^cloudsql\.googleapis\.com\/projects\/[^/]+\/locations\/[^/]+\/instances\/[^/]+\/databases\/([^/]+)\/schemas\/([^/]+)$/,
    form: TABLE_FORMS.cloudsqlSchema,
  },
];

// An entry group a `--source-prefix` names. A system entry group, such as
// `@bigquery`, is refused, since its entries are Google Cloud tables, which a
// source names by resource name.
const ENTRY_GROUP_PREFIX =
    /^projects\/([^/]+)\/locations\/([^/]+)\/entryGroups\/([^/]+)$/;

/** Filters an unknown array down to its plain-object elements. */
function asRecords(v: unknown): Record<string, any>[] {
  return Array.isArray(v) ? v.filter(isRecord) : [];
}

/**
 * Returns true if any node in `doc` carries a `GOOGLE` extension block.
 */
function documentHasGoogleBlock(doc: Record<string, any>): boolean {
  const ossie03 = isRecord(doc) && typeof doc.version === 'string' &&
      isOssie03Version(doc.version);
  const models = ossie03 ? [doc] : asRecords(doc.semantic_model);
  const key = extensionsKey(doc.version);
  for (const m of models) {
    const datasets = [...asRecords(m.datasets), ...asRecords(m.entities)];
    const nodes = [
      m,
      ...datasets,
      ...asRecords(m.relationships),
      ...asRecords(m.metrics),
      ...datasets.flatMap(ds => [
        ...asRecords(ds.fields),
        ...(ossie03 ? asRecords(ds.metrics) : []),
      ]),
    ];
    if (nodes.some(n => hasGoogleBlock(asRecords(n[key])))) {
      return true;
    }
  }
  return false;
}

/**
 * Returns why third-party import stops on a `GOOGLE` extension block in `doc`,
 * or undefined when there is none. In 0.3.0, a block on a field or
 * dataset-scoped metric is never accepted in any file, so import reports a
 * plain removal error instead of suggesting `--input first-party`.
 */
function googleBlockError(doc: Record<string, any>): string|undefined {
  const key = extensionsKey(doc.version);
  if (typeof doc.version === 'string' && isOssie03Version(doc.version)) {
    for (const ds of [...asRecords(doc.datasets), ...asRecords(doc.entities)]) {
      for (const [items, kind, noun] of [
             [ds.fields, 'a field', 'field'],
             [ds.metrics, 'a dataset-scoped metric', 'metric'],
           ] as const) {
        for (const item of asRecords(items)) {
          if (!hasGoogleBlock(asRecords(item[key]))) continue;
          const label = typeof ds.name === 'string' &&
                  typeof item.name === 'string' ?
              `${noun} '${ds.name}.${item.name}': ` :
              '';
          return `${label}${label ? 'a' : 'A'} '${GOOGLE_VENDOR}' ${key} ` +
              `block is not accepted on ${kind}; remove it.`;
        }
      }
    }
  }
  return documentHasGoogleBlock(doc) ?
      `Document contains a '${GOOGLE_VENDOR}' ${key} block (written for ` +
          `kcmd); use '--input first-party' to convert a first-party model.` :
      undefined;
}

// An Apache Ossie file with its model at the document root, as
// rootModelVersion finds it: a '0.3.0.dev0' file, or, with the 0.3 flag off, a
// '0.2.0.dev0' file as the Ossie converters write it. Import wraps the model
// in `semantic_model`, moves each dataset's metrics to the model, and converts
// what kcmd writes another way, reporting each edit.

/** A metric a dataset listed, which import moves to the model's metrics. */
interface MovedMetric {
  metric: Record<string, any>;
  /** The name of the dataset that listed it. */
  dataset: string;
  /** Its name as written. */
  name: string;
}

/** A name as a text writes it, without quotes, and whether quotes wrap it. */
interface WrittenName {
  name: string;
  quoted: boolean;
}

/**
 * A column name a text reads: where it sits, in code units with the end
 * excluded, from its qualifier when it has one, and its parts.
 */
interface TextName {
  start: number;
  nameStart: number;
  end: number;
  qualifier?: WrittenName;
  name: WrittenName;
}

// The editor schema line, which names the schema of the file's version.
const SCHEMA_LINE =
    /^[ \t]*#[ \t]*yaml-language-server:[ \t]*\$schema=.*(?:\r?\n|$)/m;

/**
 * Why import stops on `doc`, the value of its input. Undefined when nothing
 * stops it.
 *
 * Import stops on a '0.3.0.dev0' file with a `semantic_model` list when it
 * reads no wrapped file of that version (see isImportVersion). That is the
 * case with the 0.3 flag off. Under `--input first-party` (`strict`), it stops
 * on an Ossie file with its model at the document root. It also stops on a
 * GOOGLE block in a file with its model at the document root.
 */
function ossieFileError(doc: unknown, strict: boolean): string|undefined {
  if (isRecord(doc) && typeof doc.version === 'string' &&
      'semantic_model' in doc &&
      (ossie03Enabled() ? isOssie03Version(doc.version) :
                          doc.version === OSSIE_0_3_VERSION &&
                              !isImportVersion(doc.version))) {
    return `Document is a '${doc.version}' file with a ` +
        `'semantic_model' list; such a file holds its model at the document ` +
        `root. Move the model's keys to the root in place of 'semantic_model'.`;
  }
  const version = rootModelVersion(doc);
  if (version === undefined) return undefined;
  if (strict) {
    return `Document is an Apache Ossie '${version}' file with its model at ` +
        `the document root, which kcmd never writes; import it without ` +
        `'--input first-party'.`;
  }
  const model = doc as Record<string, any>;
  const datasets = asRecords(model.datasets);
  const objects = [
    model, ...datasets, ...asRecords(model.relationships),
    ...asRecords(model.metrics),
    ...datasets.flatMap(ds => [...asRecords(ds.fields), ...asRecords(ds.metrics)]),
  ];
  return objects.some(
             o => hasGoogleBlock(asRecords(o.custom_extensions)) ||
                 hasGoogleBlock(asRecords(o.nonportable_extensions))) ?
      `Document holds a '${GOOGLE_VENDOR}' extension block, which kcmd never ` +
          `writes in a file with the model at the document root; remove it.` :
      undefined;
}

/**
 * Why import leaves the `metrics` of `ds`, a dataset of `model`, an Ossie
 * model's value, as written, or undefined when it moves them to the model.
 * Import moves a list of mappings that each have a string `name`, when the
 * model's own `metrics` is a list or empty.
 */
function keptMetricsReason(
    model: Record<string, any>, ds: Record<string, any>): string|undefined {
  if (model.metrics != null && !Array.isArray(model.metrics)) {
    return `the model's 'metrics' is not a list`;
  }
  if (!Array.isArray(ds.metrics)) return 'it is not a list';
  const i = ds.metrics.findIndex(
      (m: unknown) => !isRecord(m) || typeof m.name !== 'string');
  return i < 0 ? undefined : `metric number ${i + 1} has no string 'name'`;
}

/**
 * The datasets of `model`, an Ossie model's value, whose metrics import moves
 * to the model (see keptMetricsReason).
 */
function movingDatasets(model: Record<string, any>): Array<Record<string, any>> {
  return asRecords(model.datasets).filter(
      ds => 'metrics' in ds && keptMetricsReason(model, ds) === undefined);
}

/**
 * Moves the metrics each of `datasets`, datasets of `model`, lists to the end
 * of the model's `metrics`, and removes each dataset's `metrics`.
 */
function moveDatasetMetrics(
    model: Record<string, any>, datasets: Array<Record<string, any>>): void {
  const metrics = datasets.flatMap(ds => ds.metrics);
  for (const ds of datasets) delete ds.metrics;
  if (!metrics.length) return;
  if (!Array.isArray(model.metrics)) model.metrics = [];
  model.metrics.push(...metrics);
}

/**
 * `text`, which `document` parses and which holds an Ossie model at the
 * document root, with the model wrapped in `semantic_model`, and then with the
 * metrics its datasets list moved to the model (see movingDatasets). Each edit
 * is made on the text, so every comment stays, when the edited text reads as
 * the edited value. A document gets no edit when an alias uses an anchor name
 * that the document defines more than once, since moved text could change
 * which node that alias names. Gives the text, its document and the edits
 * made.
 */
function rootModelText(text: string, document: yaml.Document.Parsed): {
  text: string; document: yaml.Document.Parsed; wrapped: boolean;
  moved: boolean;
} {
  if (redefinesAnchor(document)) {
    return {text, document, wrapped: false, moved: false};
  }
  // A text whose alias no longer finds its anchor does not read back.
  const edited = (t: string, value: unknown) => {
    const d = parseForUpdate(t).document;
    try {
      return !d.errors.length && isDeepStrictEqual(d.toJS(), value) ?
          {text: t, document: d} :
          undefined;
    } catch {
      return undefined;
    }
  };
  // A plain copy, so that an alias and its anchor are two values.
  const {version, ...model} = plainCopy(document.toJS());
  // A root with no key but `version` has nothing to move by text.
  const wrapped = Object.keys(model).length ?
      edited(
          wrappedRoot(text, document, 'semantic_model', 'version'),
          {version, semantic_model: [model]}) :
      undefined;
  if (!wrapped) return {text, document, wrapped: false, moved: false};
  const datasets = movingDatasets(model);
  const at = datasets.map(ds => model.datasets.indexOf(ds));
  moveDatasetMetrics(model, datasets);
  const list = wrapped.document.getIn(['semantic_model', 0, 'datasets'], true);
  const sources = at.map(i => yaml.isSeq(list) ? list.items[i] : undefined);
  const movedText = sources.every(yaml.isMap) ?
      movedItems(
          wrapped.text, wrapped.document, sources,
          wrapped.document.getIn(['semantic_model', 0], true) as yaml.YAMLMap,
          'metrics') :
      undefined;
  const moved = movedText === undefined ?
      undefined :
      edited(movedText, {version, semantic_model: [model]});
  return moved ? {...moved, wrapped: true, moved: true} :
                 {...wrapped, wrapped: true, moved: false};
}

/**
 * Whether an alias in `doc` uses an anchor name that `doc` defines more than
 * once. Alias keys and aliases in a key list count too.
 */
function redefinesAnchor(doc: yaml.Document): boolean {
  const counts = new Map<string, number>();
  const used = new Set<string>();
  yaml.visit(doc, {
    Node: (_, n) => {
      if (yaml.isAlias(n)) used.add(n.source);
      else if (n.anchor) counts.set(n.anchor, (counts.get(n.anchor) ?? 0) + 1);
    },
  });
  return [...used].some(name => (counts.get(name) ?? 0) > 1);
}

/**
 * Renames key `from` of `obj`, an object of `doc.root`, to `to`, in its place
 * among the keys, and in `doc.document`, so the writer changes only the key.
 */
function renameKey(
    doc: ImportDocument, obj: Record<string, any>, from: string,
    to: string): void {
  const entries = Object.entries(obj);
  for (const k of Object.keys(obj)) delete obj[k];
  for (const [k, v] of entries) obj[k === from ? to : k] = v;
  renameDocumentKey(doc, obj, from, to);
}

/** Renames key `from` of the node of `obj` in `doc.document` to `to`. */
function renameDocumentKey(
    doc: ImportDocument, obj: object, from: string, to: string): void {
  const node = doc.links.get(obj);
  const pair = yaml.isMap(node) ?
      node.items.find(p => yaml.isScalar(p.key) && p.key.value === from) :
      undefined;
  if (pair) (pair.key as yaml.Scalar).value = to;
}

/**
 * Whether `written`, a name as a text or an Ossie file writes it, names
 * `declared`, as Ossie compares names: a name without quotes matches in any
 * letter case, and a quoted name matches the declared name in upper case, as
 * Ossie stores a name written without quotes.
 */
function ossieMatches(written: WrittenName, declared: string): boolean {
  return written.quoted ? written.name === declared.toUpperCase() :
                          written.name.toUpperCase() === declared.toUpperCase();
}

/**
 * The name `text`, a name an Ossie file writes in its YAML, such as a key
 * entry, reads as: a name in double quotes is a quoted name, with each `""`
 * read as one quote.
 */
function yamlName(text: string): WrittenName {
  const quoted = /^"((?:[^"]|"")*)"$/.exec(text);
  return quoted ? {name: quoted[1].replace(/""/g, '"'), quoted: true} :
                  {name: text, quoted: false};
}

/**
 * The dataset of `doc` that `written`, a dataset name an Ossie file writes in
 * its YAML (see yamlName), names as Ossie compares names, or undefined.
 */
function datasetNamed(
    doc: ImportDocument, written: unknown): Record<string, any>|undefined {
  return typeof written === 'string' ?
      doc.datasets.find(
          ds => typeof ds.name === 'string' &&
              ossieMatches(yamlName(written), ds.name)) :
      undefined;
}

/**
 * Each text of `obj.expression` in a dialect kcmd reads, with that dialect and
 * a function that replaces the text. A string expression is an ANSI_SQL text,
 * and a vendor label reads as the first dialect DIALECT_ALIASES gives it.
 */
function expressionTexts(obj: Record<string, any>):
    Array<{text: string; dialect: string; set: (text: string) => void}> {
  if (typeof obj.expression === 'string') {
    return [{
      text: obj.expression,
      dialect: 'ANSI_SQL',
      set: t => void (obj.expression = t),
    }];
  }
  return asRecords(obj.expression?.dialects).flatMap(d => {
    const upper =
        typeof d.dialect === 'string' ? d.dialect.trim().toUpperCase() : '';
    const dialect = ALLOWED_DIALECT_SET.has(upper) ? upper :
                                                     DIALECT_ALIASES[upper]?.[0];
    return dialect && typeof d.expression === 'string' ?
        [{text: d.expression, dialect, set: (t: string) => void (d.expression = t)}] :
        [];
  });
}

/**
 * The column field `f` reads, as its first text names it (see
 * expressionTexts), when that text is the column alone. A qualified name
 * there names a sibling field. Undefined otherwise.
 */
function fieldColumn(f: Record<string, any>): WrittenName|undefined {
  const [first] = expressionTexts(f);
  const column = first && soleColumn(first.text, first.dialect);
  if (!column || column.qualifier !== undefined) return undefined;
  // An OSSIE_SQL_2026 text, which parses, says whether quotes wrap the name.
  const [read] = first.dialect === OSSIE_SQL ? textNames(first.text) ?? [] : [];
  return read?.name ?? {name: column.name, quoted: false};
}

// Whether `node` is a call of AGG, which takes a metric.
function isAggCall(node: OssieNode):
    node is Extract<OssieNode, {kind: 'functionCall'}> {
  return node.kind === 'functionCall' && !node.name.quoted &&
      node.name.name.toUpperCase() === 'AGG';
}

/**
 * The column names an OSSIE_SQL_2026 `text` reads, in the order written,
 * without the argument of a call of AGG, or undefined when the parser cannot
 * read it. A name of more than two parts, such as a struct path, is left out.
 */
function textNames(text: string): TextName[]|undefined {
  const tree = ossieTree(text);
  if (tree === undefined) return undefined;
  return (tree ? ossieReferences(tree, isAggCall) : [])
      .filter(parts => parts.length <= 2)
      .map(parts => ({
             start: parts[0].start,
             nameStart: parts.at(-1)!.start,
             end: parts.at(-1)!.end,
             qualifier: parts.length === 2 ? parts[0] : undefined,
             name: parts.at(-1)!,
           }));
}

/**
 * `<dataset>.<field>` as an OSSIE_SQL_2026 text writes it, with a part in
 * double quotes where the parser does not read the part bare as that name.
 */
function qualifiedName(dataset: string, field: string): string {
  const forms = [
    [dataset, field], [`"${dataset}"`, field], [dataset, `"${field}"`],
    [`"${dataset}"`, `"${field}"`],
  ].map(([d, f]) => `${d}.${f}`);
  return forms.find(form => {
    const column = soleColumn(form, OSSIE_SQL);
    return column?.qualifier === dataset && column.name === field;
  }) ?? forms[3];
}

/**
 * Writes each text of `obj`, which `label` names, with its names converted,
 * and reports each text it changes. In an OSSIE_SQL_2026 text, each column
 * name the parser reads is replaced by what `rewrite` gives for it, or kept
 * when that is undefined. Such a text the parser cannot read stays as written,
 * with a warning. A text in another dialect becomes what `vendor` gives for
 * it. The report on an ANSI_SQL text with a double-quoted word adds that
 * BigQuery reads such a word as text, when `onBigQuery` is set.
 */
function namesConverted(
    doc: ImportDocument, obj: Record<string, any>, label: string,
    rewrite: (name: TextName, text: string) => string|undefined,
    vendor: (text: string, dialect: string) => string,
    onBigQuery: boolean): void {
  for (const t of expressionTexts(obj)) {
    let after = t.text;
    if (t.dialect !== OSSIE_SQL) {
      after = vendor(t.text, t.dialect);
    } else {
      const names = textNames(t.text);
      if (!names) {
        doc.warnings.push(
            `${label}: left its '${t.dialect}' text as written, since kcmd ` +
            `cannot read it.`);
        continue;
      }
      after = spliced(t.text, names.flatMap((n): Array<[number, number, string]> => {
        const written = rewrite(n, t.text);
        return written === undefined ? [] : [[n.start, n.end, written]];
      }));
    }
    if (after === t.text) continue;
    const asText = onBigQuery && t.dialect === 'ANSI_SQL' && after.includes('"');
    doc.warnings.push(
        `${label}: wrote its '${t.dialect}' text '${t.text}' as '${after}'` +
        (asText ? ', and BigQuery would read its double-quoted words as text' :
                  '') +
        '.');
    t.set(after);
  }
}

/**
 * Converts the names in the texts of `doc` to kcmd's naming, and reports each
 * text it changes. A field text loses the qualifier that names its own
 * dataset. A metric a dataset listed (see `moved`) names that dataset's
 * fields as `<dataset>.<field>`, and its `source.<column>` as the field whose
 * text is exactly that column, which import adds when no field reads it. A
 * dataset or field name in another letter case takes its declared spelling.
 * A text in another dialect is read with push's qualifier functions, so it
 * gets the first conversion and the declared spelling of each dataset
 * qualifier only. A moved metric's such text that names fields without a
 * qualifier or reads `source.<column>` stays so, with a warning.
 */
function convertTextNames(doc: ImportDocument, moved: MovedMetric[]): void {
  const word = entityWord(messageFlavor(doc));
  const named = doc.datasets.filter(ds => typeof ds.name === 'string');
  const fieldsOf = (ds: Record<string, any>|undefined) =>
      asRecords(ds?.fields).filter(f => typeof f.name === 'string');
  const datasetOf = (n: WrittenName) => named.find(ds => ossieMatches(n, ds.name));
  const fieldOf = (ds: Record<string, any>|undefined, n: WrittenName) =>
      fieldsOf(ds).find(f => ossieMatches(n, f.name));
  // Each way `text` writes `name` in any letter case. Push's qualifier
  // functions match a quoted name only as written.
  const spellings = (text: string, name: string) => new Set(text.match(
      new RegExp(name.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'), 'gi')));
  // Push's qualifier functions read an ANSI_SQL text as BigQuery, as its graph
  // runs it. Import reads it as ANSI SQL, where a double-quoted word is a
  // name, through the engine's generic dialect.
  const reading = (dialect: string) =>
      dialect === 'ANSI_SQL' ? 'generic' : dialect;
  // Push reads an ANSI_SQL text in the dialect the model's sources imply.
  const onBigQuery = sourcesDialect({
    entities: doc.datasets.map(ds => lookedUpEntity(ds, {})),
  }) === 'BIGQUERY';
  // A field text reads columns of its dataset's source without a qualifier.
  for (const ds of named) {
    for (const f of fieldsOf(ds)) {
      namesConverted(
          doc, f, `field '${ds.name}.${f.name}'`,
          (n, text) => n.qualifier && ossieMatches(n.qualifier, ds.name) ?
              text.slice(n.nameStart, n.end) :
              undefined,
          (text, dialect) => [...spellings(text, ds.name)].reduce(
              (t, s) => withoutQualifier(t, s, reading(dialect)), text),
          onBigQuery);
    }
  }
  for (const mt of doc.metrics) {
    const label = `metric '${mt.name}'`;
    const dataset = moved.find(m => m.metric === mt)?.dataset;
    const own = dataset === undefined ?
        undefined :
        named.find(ds => ds.name === dataset);
    // `<dataset>.<field>` for the field of `own` whose text is exactly column
    // `n`, which the text writes as `written`, added when no field reads it.
    const sourceField =
        (own: Record<string, any>, n: TextName, written: string) => {
          const stored = (c: WrittenName) =>
              c.quoted ? c.name : c.name.toUpperCase();
          const found = fieldsOf(own).find(f => {
            const c = fieldColumn(f);
            return c && stored(c) === stored(n.name);
          });
          if (found) return qualifiedName(own.name, found.name);
          const name = n.name.name;
          const lower = name.toLowerCase();
          const taken = fieldsOf(own).find(f => f.name.toLowerCase() === lower);
          // Push refuses a metric named like a field of its own entity. On a
          // BigQuery graph, it refuses one named like any field.
          const metric = doc.metrics.find(
              m => typeof m.name === 'string' && m.name.toLowerCase() === lower);
          const why = taken ?
              `field '${own.name}.${taken.name}' reads another column` :
              metric ?
              `a field named '${name}' would collide with metric '${metric.name}'` :
              nameProblem('field', name, doc.targetVersion) ?
              `a field named '${name}' breaks kcmd's name rules` :
              own.fields != null && !Array.isArray(own.fields) ?
              `'fields' of ${word} '${own.name}' is not a list` :
              undefined;
          if (why) {
            doc.warnings.push(
                `${label}: left '${written}' as written, since ${why}.`);
            return undefined;
          }
          const column = written.slice(n.nameStart - n.start);
          const f = {
            name,
            expression: {dialects: [{dialect: OSSIE_SQL, expression: column}]},
          };
          if (Array.isArray(own.fields)) {
            own.fields.push(f);
          } else {
            own.fields = [f];
          }
          doc.warnings.push(
              `${word} '${own.name}': added field '${name}', which reads ` +
              `column '${column}', for metric '${mt.name}'.`);
          return qualifiedName(own.name, name);
        };
    const vendor = (text: string, dialect: string) => {
      let out = text;
      for (const ds of named) {
        for (const s of spellings(out, ds.name)) {
          if (s !== ds.name) out = requalified(out, s, ds.name, reading(dialect));
        }
      }
      if (!own) return out;
      const columns = columnReferences(out, dialect) ?? [];
      const cases = [
        columns.some(
            c => c.qualifier === undefined &&
                fieldOf(own, {name: c.name, quoted: false})) &&
            `names fields of ${word} '${own.name}' without a qualifier`,
        columns.some(c => c.qualifier?.toLowerCase() === 'source') &&
            `reads 'source.<column>'`,
      ].filter(Boolean);
      if (cases.length) {
        doc.warnings.push(
            `${label}: its '${dialect}' text ${cases.join(' and ')}; import ` +
            `converts these only in an '${OSSIE_SQL}' text, so they stay as ` +
            `written.`);
      }
      return out;
    };
    namesConverted(doc, mt, label, (n, text) => {
      if (own && n.qualifier && ossieMatches(n.qualifier, 'source') &&
          !fieldOf(own, {name: 'source', quoted: false})) {
        return sourceField(own, n, text.slice(n.start, n.end));
      }
      const ds = n.qualifier ? datasetOf(n.qualifier) : own;
      const field = fieldOf(ds, n.name);
      return !ds || !field ||
              n.qualifier?.name === ds.name && n.name.name === field.name ?
          undefined :
          qualifiedName(ds.name, field.name);
    }, vendor, onBigQuery);
  }
  repairRelationshipEndpoints(doc);
}

/**
 * Rewrites each relationship's `from` and `to` to the declared spelling of the
 * dataset it names as Ossie matches names, and reports each rewrite. For 0.3.0,
 * matching uses Ossie's Unicode regular-identifier case-normal form and
 * upper-case quoted rules.
 */
function repairRelationshipEndpoints(doc: ImportDocument): void {
  const word = entityWord(messageFlavor(doc));
  const ossie03 = isOssie03Version(doc.inputVersion);
  const names = ossie03 ?
      new NameLookup(doc.datasets.map(ds => ds.name)
                         .filter((n): n is string => typeof n === 'string')) :
      undefined;
  for (const r of doc.relationships) {
    for (const key of ['from', 'to'] as const) {
      const written = r[key];
      const target = ossie03 ?
          (typeof written === 'string' ?
               resolveKeyOrJoinField(written, names, true) :
               undefined) :
          datasetNamed(doc, written)?.name;
      if (!target || target === written) continue;
      doc.warnings.push(
          `relationship '${r.name}': wrote '${key}' ${word} '${written}' as ` +
          `'${target}'.`);
      r[key] = target;
      doc.modified = true;
    }
  }
}

/**
 * Writes each call of AGG in the OSSIE_SQL_2026 text of a model metric of
 * `doc` as the OSSIE_SQL_2026 text of the metric it names, one a dataset
 * listed (see `moved`), in parentheses, and reports it. A call with FILTER or
 * OVER, one that names no such metric with such a text, and one whose
 * metric's text names no field of its dataset, such as `COUNT(*)`, stay as
 * written, with a warning.
 */
function inlineAggCalls(doc: ImportDocument, moved: MovedMetric[]): void {
  const word = entityWord(messageFlavor(doc));
  for (const mt of doc.metrics) {
    if (moved.some(m => m.metric === mt)) continue;
    const label = `metric '${mt.name}'`;
    for (const t of expressionTexts(mt)) {
      const tree = t.dialect === OSSIE_SQL ? ossieTree(t.text) : undefined;
      if (!tree) continue;
      let out = '';
      let end = 0;
      let covered = 0;
      for (const call of ossieNodes(tree)) {
        if (!isAggCall(call) || call.start < covered) continue;
        covered = call.end;
        const written = t.text.slice(call.start, call.end);
        const [arg] = call.args;
        const named = call.args.length === 1 && !call.star && !call.distinct &&
                arg.kind === 'reference' && arg.parts.length === 2 ?
            moved.find(
                m => ossieMatches(arg.parts[0], m.dataset) &&
                    ossieMatches(arg.parts[1], m.name)) :
            undefined;
        const text = named &&
            expressionTexts(named.metric).find(x => x.dialect === OSSIE_SQL)?.text;
        const inner = text === undefined ? undefined : ossieTree(text);
        // The fields of its dataset that the text names place the metric there.
        // Import wrote each as `<dataset>.<field>` in the declared spelling.
        const placed = !!inner &&
            textNames(text!)!.some(n => n.qualifier?.name === named!.dataset);
        if (call.filter || call.over || !placed) {
          doc.warnings.push(
              `${label}: left '${written}' as written, since ` +
              (call.filter ? 'AGG takes no FILTER clause.' :
                   call.over ? 'kcmd cannot write a metric before OVER.' :
                   !inner    ? `it does not name ${article(word)} ${
                           word}'s metric with an '${OSSIE_SQL}' text.` :
                               `the '${OSSIE_SQL}' text of that metric names ` +
                           `no field of ${word} '${named!.dataset}'.`));
          continue;
        }
        const replaced = `(${text!.slice(inner.start, inner.end)})`;
        out += t.text.slice(end, call.start) + replaced;
        end = call.end;
        doc.warnings.push(`${label}: wrote '${written}' as '${replaced}'.`);
      }
      if (end) t.set(out + t.text.slice(end));
    }
  }
}

/**
 * Writes the model name of `doc` with a hyphen for each character the
 * model-name rule refuses, and reports it, when that makes the name valid.
 */
function hyphenateModelName(doc: ImportDocument): void {
  // A model name may hold only letters, digits, underscores and hyphens.
  const name: string = doc.model.name;
  const hyphens =
      Array.from(name, c => /[A-Za-z0-9_-]/.test(c) ? c : '-').join('');
  if (!nameProblem('model', name) || nameProblem('model', hyphens)) return;
  doc.hyphenation =
      `model '${name}': wrote its name as '${hyphens}', since a model name ` +
      `holds only letters, digits, underscores and hyphens.`;
  doc.warnings.push(doc.hyphenation);
  doc.model.name = hyphens;
  doc.modified = true;
}

/**
 * Converts what kcmd writes another way in `doc`, which holds the model of an
 * Ossie file of version `version` that held it at the document root, and
 * reports each edit: the version, the metrics its datasets listed (`moved`),
 * the empty metrics lists of the datasets `emptied` names, the `metrics` a
 * dataset keeps as written, the extension blocks, the `sql` of each
 * expression, the names in texts and relationships, the calls of AGG, and the
 * key and join entries.
 */
function convertRootModel(
    doc: ImportDocument, version: string, moved: MovedMetric[],
    emptied: string[]): void {
  const word = entityWord(messageFlavor(doc));
  const report = (line: string) => void doc.warnings.push(line);
  report(
      `Moved the model from the document root into 'semantic_model'` +
      (version === doc.targetVersion ?
           '.' :
           `, and wrote version '${doc.targetVersion}' in place of '${version}'.`));

  // A moved metric whose name an earlier metric has takes the name
  // `<dataset>_<metric>` when no metric has that.
  const listed = new Set(moved.map(m => m.metric));
  const taken = new Set(
      doc.metrics.filter(mt => !listed.has(mt) && typeof mt.name === 'string')
          .map(mt => mt.name.toLowerCase()));
  // The anchor is a block in the metric's list of extension blocks, so a
  // metric whose extension blocks are not a list gets none.
  const unanchored = new Set([...listed].filter(mt => {
    const blocks = mt.custom_extensions ?? mt.nonportable_extensions;
    return blocks != null && !Array.isArray(blocks);
  }));
  for (const {metric, dataset, name} of moved) {
    const other = `${dataset}_${name}`;
    const clash = taken.has(name.toLowerCase());
    const renamed = clash && !taken.has(other.toLowerCase()) &&
        !nameProblem('metric', other, doc.targetVersion);
    if (renamed) metric.name = other;
    taken.add(metric.name.toLowerCase());
    report(
        `${word} '${dataset}': moved metric '${name}' to the model's metrics` +
        (renamed ? ` as '${other}'` : '') +
        (unanchored.has(metric) ? '' : `, anchored on '${dataset}'`) +
        (!clash      ? '.' :
             renamed ? `, since another metric is named '${name}'.` :
                       `; another metric is named '${name}', and so is one ` +
                     `named '${other}', so rename it.`));
    if (unanchored.has(metric)) {
      report(
          `metric '${metric.name}': did not anchor it on '${dataset}', since ` +
          `its extension blocks are not a list.`);
    }
  }
  for (const dataset of emptied) {
    report(
        `${word} '${dataset}': removed its empty 'metrics' list, since kcmd ` +
        `lists every metric in the model's metrics.`);
  }
  // A dataset that still has `metrics` keeps them as written.
  for (const ds of doc.datasets) {
    const why = 'metrics' in ds ? keptMetricsReason(doc.model, ds) : undefined;
    if (why) {
      report(
          `${word} '${ds.name}': left its 'metrics' as written, since ${why}.`);
    }
  }

  const objects = [
    {obj: doc.model, label: `model '${doc.model.name}'`},
    ...doc.datasets.flatMap(ds => [
      {obj: ds, label: `${word} '${ds.name}'`},
      ...asRecords(ds.fields).map(
          f => ({obj: f, label: `field '${ds.name}.${f.name}'`})),
    ]),
    ...doc.relationships.map(r => ({obj: r, label: `relationship '${r.name}'`})),
    ...doc.metrics.map(mt => ({obj: mt, label: `metric '${mt.name}'`})),
  ];
  for (const {obj, label} of objects) {
    // kcmd lists extension blocks under `custom_extensions`, each with its
    // data as JSON text.
    const renamed =
        'nonportable_extensions' in obj && !('custom_extensions' in obj);
    if (renamed) {
      renameKey(doc, obj, 'nonportable_extensions', 'custom_extensions');
    }
    let wrote = false;
    for (const b of asRecords(obj.custom_extensions)) {
      const node = doc.links.get(b);
      const json = isRecord(b.data) && yaml.isMap(node) ?
          nodeJson(node.get('data', true), doc.document) :
          undefined;
      if (json === undefined) continue;
      b.data = json;
      wrote = true;
    }
    if (renamed || wrote) {
      report(
          `${label}: ` +
          (renamed ? `renamed 'nonportable_extensions' to 'custom_extensions'` +
                   (wrote ? ' and ' : '') :
                     '') +
          (wrote ? `wrote the data of its extension blocks as JSON text` : '') +
          '.');
    }

    // kcmd reads an expression's texts from `dialects`.
    const e = obj.expression;
    if (!isRecord(e) || typeof e.sql !== 'string' ||
        noSqlReason(e.sql, OSSIE_SQL) !== undefined ||
        e.dialects !== undefined && !Array.isArray(e.dialects)) {
      continue;
    }
    // Ossie reads the top-level `sql` as the OSSIE_SQL_2026 text, in place of
    // such an entry of `dialects`.
    const own = asRecords(e.dialects).find(
        d => typeof d.dialect === 'string' &&
            d.dialect.trim().toUpperCase() === OSSIE_SQL);
    if (own) {
      report(
          `${label}: moved 'sql' into its '${OSSIE_SQL}' entry of 'dialects' ` +
          `in place of the text '${own.expression}', since Ossie reads 'sql' ` +
          `as the '${OSSIE_SQL}' text.`);
      own.expression = e.sql;
      delete e.sql;
      continue;
    }
    // The writer keeps the comments on and above `sql` with the key, which
    // the document names `dialects`, and moves the text of the SQL into the
    // new entry. Beside a `dialects` list, the key goes, and the writer moves
    // the text of the SQL from the key the document names `expression`.
    renameDocumentKey(
        doc, e, 'sql', Array.isArray(e.dialects) ? 'expression' : 'dialects');
    const entry = {dialect: OSSIE_SQL, expression: e.sql};
    delete e.sql;
    if (Array.isArray(e.dialects)) {
      e.dialects.unshift(entry);
    } else {
      e.dialects = [entry];
    }
    report(`${label}: moved 'sql' into an '${OSSIE_SQL}' entry of 'dialects'.`);
  }

  // Each moved metric is anchored on its dataset, after its extension blocks
  // are converted.
  for (const {metric, dataset} of moved) {
    if (!unanchored.has(metric)) {
      putGoogleBlock(metric, {entity: dataset}, doc.inputVersion);
    }
  }

  convertTextNames(doc, moved);
  inlineAggCalls(doc, moved);

  // kcmd keys and join columns name columns.
  const lists = [
    ...doc.datasets.flatMap(ds => [
      {owner: `${word} '${ds.name}'`, key: 'primary_key', list: ds.primary_key, ds},
      ...(Array.isArray(ds.unique_keys) ? ds.unique_keys : [])
          .map((list: unknown, j: number) => ({
                 owner: `${word} '${ds.name}'`, key: `unique_keys[${j}]`, list, ds,
               })),
    ]),
    ...doc.relationships.flatMap(r => [
      {owner: `relationship '${r.name}'`, key: 'from_columns', list: r.from_columns, ds: datasetNamed(doc, r.from)},
      {owner: `relationship '${r.name}'`, key: 'to_columns', list: r.to_columns, ds: datasetNamed(doc, r.to)},
    ]),
  ];
  for (const {owner, key, list, ds} of lists) {
    if (!Array.isArray(list) || !ds) continue;
    list.forEach((entry: unknown, i: number) => {
      if (typeof entry !== 'string') return;
      const f = asRecords(ds.fields).find(
          f => typeof f.name === 'string' && ossieMatches(yamlName(entry), f.name));
      const column = f && fieldColumn(f)?.name;
      const written = column === undefined || isColumnName(column) ? column :
          column.includes('`')                                    ? undefined :
                                                                    `\`${column}\``;
      if (written === entry) return;
      const left = `${owner}: left ${key} entry '${entry}' as written, since `;
      if (!f) {
        report(
            `${left}it names no field of ${word} '${ds.name}'; kcmd reads ` +
            `it as a column name.`);
      } else if (written === undefined) {
        report(
            `${left}field '${ds.name}.${f.name}' does not read exactly one ` +
            `column that a key can name.`);
      } else {
        list[i] = written;
        report(
            `${owner}: rewrote ${key} entry '${entry}' as column '${written}', ` +
            `which field '${ds.name}.${f.name}' reads.`);
      }
    });
  }
}

/** Moves non-standard `ai_context` sibling keys into `ai_context.custom`. */
function adaptAiContext(
    ai: Record<string, unknown>, preserveProto = false): void {
  const customKeys =
      Object.keys(ai).filter(k => !STANDARD_AI_CONTEXT_KEYS.has(k));
  if (!customKeys.length) return;
  const custom: Record<string, unknown> = {};
  for (const k of customKeys) {
    if (preserveProto) {
      Object.defineProperty(custom, k, {
        value: ai[k],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      custom[k] = ai[k];
    }
    delete ai[k];
  }
  ai.custom = custom;
}

/**
 * The load's error for `raw`, the text of a 0.3.0 file, when the data of one
 * of its extension blocks is refused (see blockDataError). Import checks
 * block data in the file as written, since its rewrite of a JSON or
 * flow-mapping file writes each number as its double. When `strict` is true,
 * the error is the load's for `raw` so import refuses the file with push's
 * message. When `strict` is false, it skips `rawLoadError(raw)` and returns
 * `blockDataError`'s message directly so repairable third-party issues do not
 * hide block data errors. Undefined when every block's data is accepted.
 */
function rawBlockDataError(raw: string, strict = true): string|undefined {
  const document = yaml.parseDocument(raw, YAML_OPTIONS);
  let value: unknown;
  try {
    value = documentValue(raw, document);
  } catch {
    return rawLoadError(raw);
  }
  const version = isRecord(value) ? value.version : undefined;
  const problem = typeof version === 'string' && isOssie03Version(version) ?
      blockDataError(value, entityWord(version as FormatVersion), document) :
      undefined;
  return problem === undefined ? undefined :
      (strict ? rawLoadError(raw) : undefined) ?? problem;
}

// The load's error for `raw`, or undefined when it loads.
function rawLoadError(raw: string): string|undefined {
  try {
    loadModels(raw, {bindingOptional: true, warnUnacceptedSource: true});
    return undefined;
  } catch (err) {
    if (!(err instanceof SemanticModelError)) throw err;
    return err.message;
  }
}

/**
 * Phase 1 (Parse): Parses raw YAML, wraps an Ossie model held at the document
 * root in `semantic_model`, verifies the top-level document envelope,
 * validates `opts.sourcePrefix` when present, refuses a document with a
 * `GOOGLE` block, a `0.3.0.dev0/google` document, or a `0.2.0.dev0/google`
 * model to convert to vanilla unless `strict` is set, and constructs the
 * mutable `ImportDocument` (or returns a fatal error string). It then checks
 * the names (see validateInputDocument), and converts a root model when they
 * pass.
 */
function parseImportDocument(
    rawYaml: string, opts: ImportSemanticModelOptions): ImportDocument|string {
  // 1. Parse raw YAML with strict YAML 1.2 options (`YAML_OPTIONS`) so syntax
  // errors and duplicate keys are caught immediately.
  let {document, text} = parseForUpdate(rawYaml);
  // A model file is YAML, so a JSON file is written as YAML.
  const fromJson = text !== rawYaml;
  let parsedDoc: any;
  try {
    parsedDoc = documentValue(text, document);
  } catch (err: any) {
    return `Semantic model load error: could not parse input: ${
        yamlErrorMessage(err, text)}`;
  }

  // 1b. In third-party mode only, import converts an Ossie file with its model
  // at the document root, as rootModelVersion finds it, to a model wrapped in
  // `semantic_model` in the vanilla version kcmd writes (see writtenVersion).
  // The editor schema line names the schema of the input file, so it goes
  // when the import writes another version or moves the model.
  const ossieError = ossieFileError(parsedDoc, !!opts.strict);
  if (ossieError) return ossieError;
  const rootVersion = rootModelVersion(parsedDoc);
  // The root conversion edits the text, which a byte order mark would shift.
  if (rootVersion !== undefined && text.startsWith('\uFEFF')) {
    ({document, text} = parseForUpdate(text.slice(1)));
  }
  const written = isRecord(parsedDoc) ? parsedDoc.version : undefined;
  // The version import writes, when --flavor names it.
  const outputVersion =
      opts.flavor === undefined ? undefined : writtenVersion(opts.flavor);
  const removesSchemaLine = rootVersion !== undefined ||
      typeof written === 'string' && isImportVersion(written) &&
          outputVersion !== undefined && written !== outputVersion;
  const schemaLine = removesSchemaLine ?
      SCHEMA_LINE.exec(text.slice(0, document.contents?.range?.[0] ?? 0)) :
      null;
  if (schemaLine) {
    ({document, text} = parseForUpdate(
         text.slice(0, schemaLine.index) +
         text.slice(schemaLine.index + schemaLine[0].length)));
    parsedDoc = document.toJS();
  }
  // The datasets whose metrics go to the model, and the metrics they list,
  // which go in the same order.
  const moving = rootVersion === undefined ? [] : movingDatasets(parsedDoc);
  const planned = moving.flatMap(
      ds => ds.metrics.map(
          (m: Record<string, any>) => ({dataset: String(ds.name), name: m.name})));
  // The datasets whose `metrics` list is empty, which goes.
  const emptied =
      moving.filter(ds => !ds.metrics.length).map(ds => String(ds.name));
  let wrapped = false;
  let moved = false;
  if (rootVersion !== undefined) {
    ({text, document, wrapped, moved} = rootModelText(text, document));
    parsedDoc = document.toJS();
    if (!wrapped) {
      const {version, ...model} = parsedDoc;
      parsedDoc = {version, semantic_model: [model]};
    }
    parsedDoc.version = writtenVersion('ossie');
  }

  // 2. Verify the top-level document envelope (`version` is a recognized format
  // version and, for 0.2.0dev, `semantic_model[0]` is a model object). If
  // malformed (or a 0.3.0 ontology/mapping with no `datasets`/`entities`),
  // delegate to `loadModels` so the caller receives the loader's canonical error.
  const is03 = isRecord(parsedDoc) && typeof parsedDoc.version === 'string' &&
      isOssie03Version(parsedDoc.version) && isImportVersion(parsedDoc.version);
  const is03NoModel = is03 && parsedDoc.version === OSSIE_0_3_VERSION &&
      !('datasets' in parsedDoc) && !('entities' in parsedDoc);
  if (!isRecord(parsedDoc) || typeof parsedDoc.version !== 'string' ||
      !isImportVersion(parsedDoc.version) || is03NoModel ||
      (!is03 && (!Array.isArray(parsedDoc.semantic_model) ||
                 !isRecord(parsedDoc.semantic_model[0])))) {
    try {
      loadModels(rawYaml, {
        bindingOptional: true,
        warnUnacceptedSource: true,
        callVersionUnknown: !opts.strict,
      });
    } catch (err: any) {
      return err?.message ?? String(err);
    }
  }
  // Import names the file it writes after the model.
  const modelName = (is03 ? parsedDoc : parsedDoc.semantic_model[0]).name;
  if (typeof modelName !== 'string') {
    return modelName === undefined ?
        `Model name is missing; give the model a 'name', since import names ` +
            `the file it writes after it.` :
        `Model name ${JSON.stringify(modelName)} is not a string; write it ` +
            `as one, since import names the file it writes after it.`;
  }

  // 3. Validate `opts.sourcePrefix` against the supported first-party GCP
  // container resource name patterns, or as an entry group, before doing any
  // document work.
  let sourcePrefix: ParsedSourcePrefix|undefined;
  let entryGroup: EntryGroupPrefix|undefined;
  if (opts.sourcePrefix !== undefined) {
    const base = opts.sourcePrefix.trim();
    const match = SOURCE_PREFIX_PATTERNS.map(p => ({m: base.match(p.re), p}))
                      .find(x => x.m !== null);
    const group = base.match(ENTRY_GROUP_PREFIX);
    if (match?.m) {
      const {child, tableParts, defaultSchema} = match.p;
      sourcePrefix =
          {base, known: match.m.slice(1), child, tableParts, defaultSchema};
    } else if (group?.[3].startsWith('@')) {
      return `sourcePrefix '${opts.sourcePrefix}' names the system entry ` +
          `group '${group[3]}', whose entries are Google Cloud tables. Pass ` +
          `the GCP resource name of their database instead, such as ` +
          `'bigquery.googleapis.com/projects/<p>/datasets/<d>'.`;
    } else if (group) {
      entryGroup = {
        base,
        project: group[1],
        location: group[2],
        group: group[3],
        list: opts.listEntries!,
      };
    } else {
      return `Invalid sourcePrefix '${opts.sourcePrefix}'; expected the GCP ` +
          `resource name of a BigQuery project or dataset, a BigLake ` +
          `catalog, namespace or Hive database, a Spanner database, an ` +
          `AlloyDB database or schema, or a Cloud SQL database or schema ` +
          `(with no leading '//'), or the name of a Knowledge Catalog entry ` +
          `group ('projects/<p>/locations/<l>/entryGroups/<g>').`;
    }
  }

  // 4. Reject a document written for kcmd when `strict` is false: any
  // `0.3.0.dev0/google` model, one with a `GOOGLE` block, or a 0.2.0.dev0
  // Google-flavor model converting to vanilla.
  const strict = !!opts.strict;
  if (!strict) {
    if (is03 && flavorOf(parsedDoc.version) === 'google') {
      return `Document is a '${parsedDoc.version}' model (written for kcmd); ` +
          `use '--input first-party' to import a first-party model.`;
    }
    const blockErr = googleBlockError(parsedDoc as Record<string, any>);
    if (blockErr) return blockErr;
    if (opts.flavor === 'ossie' &&
        flavorOf((parsedDoc as Record<string, any>).version) === 'google') {
      return `Document is a '${parsedDoc.version}' model (written for kcmd); ` +
          `use '--input first-party' to convert it to '${outputVersion}'.`;
    }
  }
  if (is03) {
    // Block data is checked in the file as written, since its rewrite as block
    // YAML writes each number as its double. So import refuses what push
    // refuses, and writes nothing.
    const blockError = rawBlockDataError(rawYaml, strict);
    if (blockError !== undefined) return blockError;
  }

  // 5. Deep-copy `parsedDoc` via `plainCopy` to decouple shared YAML anchor /
  // alias references before in-place mutations, and assemble `ImportDocument`.
  const root = plainCopy(parsedDoc) as Record<string, any>;
  const model =
      (is03 ? root : root.semantic_model[0]) as Record<string, any>;
  const links = linkNodes(root, document.contents);
  // A model the text edits could not wrap moves by value from the root, and
  // so do metrics they could not move (see rootModelText).
  if (rootVersion !== undefined && !wrapped) {
    linkNodes(model, document.contents, links);
  }
  if (rootVersion !== undefined && !moved) {
    moveDatasetMetrics(model, movingDatasets(model));
  }
  // The moved metrics end the model's metrics, in the order planned.
  const movedMetrics = planned.map((p, i) => ({
    ...p,
    metric: model.metrics[model.metrics.length - planned.length + i],
  }));
  const inputVersion = root.version as FormatVersion;
  const targetVersion: FormatVersion = outputVersion ?? inputVersion;
  const fileName = opts.fileName ?? `${model.name}.yaml`;
  const warnings = fromJson ? [`Converted '${fileName}' to YAML.`] : [];
  const errors: string[] = [];
  const doc: ImportDocument = {
    text,
    document,
    links,
    root,
    model,
    datasets: asRecords(model.entities ?? model.datasets),
    relationships: asRecords(model.relationships),
    metrics: asRecords(model.metrics),
    inputVersion,
    targetVersion,
    sourcePrefix,
    entryGroup,
    rootVersion,
    schemaLine: schemaLine?.[0].trim(),
    strict,
    modified: rootVersion !== undefined,
    warnings,
    errors,
    warnOrError: (msg: string) => (strict ? errors : warnings).push(msg),
    repair: (done: string, needed: string) =>
        strict ? errors.push(needed) : warnings.push(done),
  };
  if (!strict) hyphenateModelName(doc);
  // The names are checked first, so an import that stops on one converts
  // nothing.
  validateInputDocument(doc);
  if (rootVersion !== undefined && !errors.length) {
    convertRootModel(doc, rootVersion, movedMetrics, emptied);
  }
  doc.profileFileError = profileFileRuleError(doc, opts);
  return doc;
}

/**
 * Extracts the profile name from a `<model>.profile.<name>.yaml` filename (or
 * bare `<name>.yaml` / `<name>` identifier).
 */
function parseProfileName(fileName: string): string {
  const stem = fileName.replace(/^.*[/\\]/, '').replace(/\.ya?ml$/i, '');
  const match = stem.match(/^.+?\.profile(?:\.(.*))?$/i);
  return match ? (match[1] ?? '') : stem;
}

/**
 * Returns the data of each `GOOGLE` block among `exts`, the extension blocks
 * of an object in a model of `version` (see extensionsKey), in the form that
 * version takes: a mapping in a 0.3.0 model, and the parsed JSON object from
 * string data in a 0.2.0.dev0 model. Data of any other form, malformed JSON
 * included, is left for `fromDocument` to report.
 */
function parseGoogleBlocks(
    exts: unknown, version: FormatVersion): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  const mapping = isOssie03Version(version);
  for (const b of asRecords(exts)) {
    if (!isGoogleVendor(b.vendor_name)) continue;
    if (mapping) {
      if (isRecord(b.data)) blocks.push(b.data);
      continue;
    }
    if (typeof b.data !== 'string') continue;
    try {
      const parsed: unknown = JSON.parse(b.data);
      if (isRecord(parsed)) blocks.push(parsed);
    } catch {
      // Leave malformed JSON to be reported by `fromDocument`.
    }
  }
  return blocks;
}

/**
 * Validates all model, deployment, profile, entity/dataset, field,
 * relationship, and metric names in `doc` (plus any `googleBlocks`) in a
 * single pass so every invalid or over-length identifier is reported at once.
 */
function validateObjectNames(
    doc: ImportDocument, googleBlocks: Array<Record<string, unknown>>,
    modelScope: string): void {
  // Validates a single identifier `name` against `kind`'s rules via
  // `nameProblem` and appends any error to `doc.errors`.
  const validateName = (kind: NameKind, name: unknown, scope?: string) => {
    if (typeof name !== 'string') return;
    const problem = nameProblem(kind, name, doc.targetVersion);
    if (problem) doc.errors.push(scope ? `${scope}: ${problem}` : problem);
  };
  // Validates the `name` property of every record in `records`.
  const validateRecords =
      (kind: NameKind, records: Array<Record<string, unknown>>,
       scope?: string) => {
        for (const record of records) validateName(kind, record.name, scope);
      };

  // 1. Validate model, deployment, and profile names (inline and `GOOGLE`
  // block).
  validateName('model', doc.model.name);
  validateRecords('deployment', asRecords(doc.model.deployments), modelScope);
  validateRecords('profile', asRecords(doc.model.profiles), modelScope);
  for (const g of googleBlocks) {
    validateRecords('deployment', asRecords(g.deployments), modelScope);
    validateRecords('profile', asRecords(g.profiles), modelScope);
  }

  // 2. Validate dataset/entity, field, relationship, and metric names.
  const word = entityWord(messageFlavor(doc));
  for (const ds of doc.datasets) {
    validateName(word, ds.name);
    const dsScope = typeof ds.name === 'string' ? `${word} '${ds.name}'` : word;
    validateRecords('field', asRecords(ds.fields), dsScope);
    if (isOssie03Version(doc.inputVersion)) {
      validateRecords('metric', asRecords(ds.metrics), dsScope);
    }
  }
  validateRecords('relationship', doc.relationships);
  validateRecords('metric', doc.metrics);
}

/**
 * Phase 2 (Pre-validation): Validates all identifier names in the input
 * document. The loader rejects a model's legacy `deploymentTargets`.
 */
function validateInputDocument(doc: ImportDocument): void {
  const modelScope = typeof doc.model.name === 'string' ?
      `model '${doc.model.name}'` :
      'model';
  const googleBlocks = parseGoogleBlocks(
      doc.model[extensionsKey(doc.inputVersion)], doc.inputVersion);
  validateObjectNames(doc, googleBlocks, modelScope);
}

/**
 * The parts of a bare dot-separated table name `source` as `prefix` reads
 * them, each unquoted and marked when it was quoted, or `undefined` when
 * `source` is not a bare name.
 */
function sourceParts(source: string, prefix?: ParsedSourcePrefix):
    Array<{text: string; quoted: boolean}>|undefined {
  // Reject empty strings, already-slashed or colon-prefixed sources, and
  // query-valued sources with unquoted whitespace.
  const trimmed = source.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes(':') ||
      hasUnquotedWhitespace(trimmed)) {
    return undefined;
  }
  const segs = prefixParts(trimmed, prefix?.base ?? '');
  return segs.length && segs.every(s => s.text.length) ? segs : undefined;
}

/**
 * Reads `source`, a dataset's source written as a mapping, as an Apache Ossie
 * table source (Ossie #704): `kind: table` and an `identifier` that lists one
 * or more non-empty strings, outermost first, and no other key. Gives the
 * identifier's parts, or why import refuses the mapping, in the words that
 * follow "'source' ".
 */
function readTableSource(source: Record<string, unknown>):
    {parts: string[]}|{problems: string[]} {
  if (source.kind !== 'table') return {problems: [tableSourceProblem(source)]};
  const problems: string[] = [];
  const others = Object.keys(source).filter(
      k => k !== 'kind' && k !== 'identifier');
  if (others.length) {
    const one = others.length === 1;
    const keys = listed(others.map(k => keyText(k)));
    problems.push(
        `is a table source with unknown ${one ? 'key' : 'keys'} ${
            keys}; a table source takes only 'kind' and 'identifier', so ` +
            `remove ${one ? 'it' : 'them'}, or write ${SOURCE_NAMES}`);
  }
  const id = source.identifier;
  const bad = Array.isArray(id) ?
      id.findIndex(p => typeof p !== 'string' || !p) :
      -1;
  const why = id === undefined || id === null ? 'is missing' :
      !Array.isArray(id) ? 'is not a list' :
      !id.length         ? 'is an empty list' :
      bad >= 0 ? `entry ${bad + 1} is ${
                     typeof id[bad] === 'string' ? 'empty' : 'not a string'}` :
                 undefined;
  if (why) {
    problems.push(
        `is a table source whose 'identifier' ${why}; list the ` +
            `table's name parts in 'identifier', outermost first, as strings, ` +
            `or write ${SOURCE_NAMES}`);
  }
  return problems.length ? {problems} : {parts: id as string[]};
}

/** A table source's identifier `parts`, as messages show it. */
function identifierText(parts: string[]): string {
  return `[${parts.map(p => `'${p.replaceAll("'", "''")}'`).join(', ')}]`;
}

/**
 * The bare table name a table source's identifier `parts` form, as import
 * writes it. Each part is one name as stored, so each is written in double
 * quotes, as a bare name writes a name kept as written: a dot in it is part of
 * the name, and its letter case is kept.
 */
function tableSourceName(parts: string[]): string {
  return parts.map(p => `"${p.replaceAll('"', '""')}"`).join('.');
}

/**
 * True when import may complete the bare name the table source of `ds` forms
 * in a third-party import of a 0.3.0 `doc`: when that name is one the
 * bare-name path completes from an entry group (see sourceParts).
 */
function mayCompleteIdentifier(
    ds: Record<string, any>, doc: ImportDocument): boolean {
  if (!isRecord(ds.source) || !isOssie03Version(doc.inputVersion) ||
      doc.strict) {
    return false;
  }
  const read = readTableSource(ds.source);
  return 'parts' in read &&
      sourceParts(tableSourceName(read.parts)) !== undefined;
}

/**
 * True when a prefix that starts with `base` names a database that reads
 * unquoted names in lower case.
 */
function foldsUnquotedCase(base: string): boolean {
  return base.startsWith('alloydb.googleapis.com/');
}

/** `part` as the database of a prefix that starts with `base` reads it. */
function readPart(base: string, part: {text: string; quoted: boolean}): string {
  return foldsUnquotedCase(base) && !part.quoted ? lowerAscii(part.text) :
                                                   part.text;
}

/**
 * The first unquoted part of `source` that PostgreSQL reads in lower case and
 * so misses the name with capitals that `prefix` gives it, with the part's
 * kind and both names. Expects a `source` that matches `prefix` when letter
 * case is ignored.
 */
function foldedPart(source: string, prefix: ParsedSourcePrefix):
    {kind: string; name: string; read: string}|undefined {
  const segs = sourceParts(source, prefix);
  if (!segs || !foldsUnquotedCase(prefix.base)) return undefined;
  const start = prefix.known.length - segs.length + (prefix.child ? 2 : 1);
  for (let i = start; i < prefix.known.length; i++) {
    const s = segs[i - start];
    const read = lowerAscii(s.text);
    // An AlloyDB prefix names a database, then perhaps a schema.
    if (!s.quoted && read !== prefix.known[i]) {
      return {kind: i ? 'schema' : 'database', name: prefix.known[i], read};
    }
  }
  return undefined;
}

/**
 * Qualifies a bare dot-separated table name `source` against `prefix` into a
 * GCP resource name when `prefix` supplies the missing hierarchy segments and
 * any overlapping segments agree, or returns `undefined` if `source` cannot be
 * qualified. Against an AlloyDB prefix, an unquoted segment is read in lower
 * case, as PostgreSQL reads it. With `ignoreCase`, every segment agrees in any
 * letter case.
 */
function qualifyTableSource(
    source: string, prefix: ParsedSourcePrefix, ignoreCase = false): string|
    undefined {
  return prefixCompletion(source, prefix, ignoreCase)?.qualified;
}

/**
 * How `prefix` completes the bare name `source`, as qualifyTableSource reads
 * it: the GCP resource name it writes, and the parts of `source`, as the
 * prefix's database reads them, that it writes into the table's name.
 * Undefined when `source` cannot be qualified.
 */
function prefixCompletion(
    source: string, prefix: ParsedSourcePrefix, ignoreCase = false):
    {qualified: string; names: string[]}|undefined {
  const segs = sourceParts(source, prefix);
  if (!segs) return undefined;
  const read = (s: {text: string; quoted: boolean}) => readPart(prefix.base, s);
  const agrees = (s: {text: string; quoted: boolean}, k: string) =>
      read(s) === k || (ignoreCase && lowerAscii(s.text) === lowerAscii(k));
  // The table's name takes the last part, or up to `prefix.tableParts` parts,
  // and any parts before the child container must match the end of
  // `prefix.known`. Fewer table parts win, so `db.t` under database `db` is `t`.
  for (let count = 1; count <= (prefix.tableParts ?? 1); count++) {
    const overlap = segs.length - count - (prefix.child ? 1 : 0);
    if (overlap < 0 || overlap > prefix.known.length) continue;
    const tail = prefix.known.slice(prefix.known.length - overlap);
    if (tail.some((k, i) => !agrees(segs[i], k))) continue;
    const rest = segs.slice(overlap).map(read);
    let names = rest.slice(prefix.child ? 1 : 0);
    // A table in the default schema has no schema part in its name.
    if (names.length > 1 && names[0] === prefix.defaultSchema) {
      names = names.slice(1);
    }
    const table = names.join('.');
    const qualified = prefix.child ?
        `${prefix.base}/${prefix.child}/${rest[0]}/tables/${table}` :
        `${prefix.base}/tables/${table}`;
    if (oldSourceForm(qualified) === undefined && isAcceptedSource(qualified)) {
      return {qualified, names};
    }
  }
  return undefined;
}

// The parts of the bare name `source` as a prefix that begins as `base` does
// reads them, each with whether quotes wrap it. A BigQuery or BigLake prefix
// reads a path in one pair of backticks, such as `` `p.d.t` ``, as its parts.
function prefixParts(source: string, base: string):
    Array<{text: string; quoted: boolean}> {
  return bareNameParts(
      source.trim(), /^(bigquery|biglake)\.googleapis\.com\//.test(base));
}

// The text of each part prefixParts gives.
function prefixSegments(source: string, base: string): string[] {
  return prefixParts(source, base).map(p => p.text);
}

// The prefix of `kind` whose containers are the leading parts of a bare name
// with parts `parts`, or undefined when `kind` has no such prefix.
function prefixFor(
    kind: typeof SOURCE_PREFIX_PATTERNS[number],
    parts: string[]): ParsedSourcePrefix|undefined {
  // A name with more parts than the form's placeholders may end in a table
  // name of up to `kind.tableParts` parts, such as `p.i.db.ops.stations`.
  const filled = fillForm(kind.form, parts) ??
      (kind.tableParts ? fillForm(kind.form, parts.slice(0, 1 - kind.tableParts)) :
                         undefined);
  const base = filled?.split('/').slice(0, kind.child ? -4 : -2).join('/');
  const known = base?.match(kind.re)?.slice(1);
  const {child, tableParts, defaultSchema} = kind;
  return base && known ? {base, known, child, tableParts, defaultSchema} :
                         undefined;
}

// True when a --source-prefix of one of `kinds` completes `source`. Each
// prefix tried is built from the parts as that kind reads them. With
// `oneName`, as in a 0.3.0 file, a quoted name with a dot is one name, so a
// Spanner prefix that would write it into the table's name does not complete
// it (see spannerDottedPart).
function completes(
    source: string, kinds: typeof SOURCE_PREFIX_PATTERNS,
    oneName = false): boolean {
  return kinds.some(kind => {
    const parts =
        prefixParts(source, kind.form).map(p => readPart(kind.form, p));
    const prefix = prefixFor(kind, parts);
    return prefix !== undefined &&
        qualifyTableSource(source, prefix) !== undefined &&
        !(oneName && spannerDottedPart(source, prefix) !== undefined);
  });
}

// The first part of the bare name `source` that the Spanner `prefix` writes
// into the table's name and that holds a dot, or undefined (see
// prefixCompletion). Such a part was quoted, so it is one name, which no
// Spanner table or schema name can be, though the prefix would write it as
// '<schema>.<table>'. A part the prefix's containers match is not written
// there, so a dot in it belongs to that container's name. The parts are read
// as qualifyTableSource reads them, then with the containers matched in any
// letter case, so a name the letter-case message would send back here is
// refused for its dot first.
function spannerDottedPart(
    source: string, prefix: ParsedSourcePrefix): string|undefined {
  if (!prefix.base.startsWith('spanner.googleapis.com/')) return undefined;
  for (const ignoreCase of [false, true]) {
    const part = prefixCompletion(source, prefix, ignoreCase)
                     ?.names.find(p => p.includes('.'));
    if (part !== undefined) return part;
  }
  return undefined;
}

/**
 * Phase 2b (Catalog read): When `doc.entryGroup` is set and a dataset's
 * source is a bare table name, or a table source whose parts form one (see
 * mayCompleteIdentifier), lists the entry group's entries once into
 * `doc.entryTables`, keeping those whose fullyQualifiedName names a table or
 * view. Returns the error when the list fails.
 */
async function listEntryTables(doc: ImportDocument): Promise<string|undefined> {
  const group = doc.entryGroup;
  if (!group ||
      !doc.datasets.some(
          ds => typeof ds.source === 'string' ? sourceParts(ds.source) :
                                                mayCompleteIdentifier(ds, doc))) {
    return undefined;
  }
  const tables: TableEntry[] = [];
  try {
    for await (const e of group.list(
                   group.project, group.location, group.group)) {
      const fqn = e.fullyQualifiedName ?? '';
      const table = tableFqnParts(fqn);
      if (!table) continue;
      tables.push({
        name: `${group.base}${e.name.slice(e.name.indexOf('/entries/'))}`,
        fullyQualifiedName: fqn,
        parts: table.parts,
      });
    }
  } catch (err: any) {
    return `Could not list the entries of entry group '${group.base}' to ` +
        `complete bare table names: ${err?.message ?? err}`;
  }
  doc.entryTables = tables;
  return undefined;
}

/**
 * Completes the bare table name `source` of `ds` with the one entry in
 * `doc.entryTables` whose fullyQualifiedName ends in its parts, an unquoted
 * part in any letter case and a quoted part in its own case. Leaves a name no
 * entry or several entries end in as written, and reports it with the
 * candidates.
 */
function completeFromEntryGroup(
    ds: Record<string, any>, source: string,
    parts: Array<{text: string; quoted: boolean}>, doc: ImportDocument,
    identifier?: string): void {
  const dsLabel = `${entityWord(messageFlavor(doc))} '${ds.name}'`;
  const group = doc.entryGroup!.base;
  // Compared from the end, so a name with more parts than an entry's matches
  // none.
  const matches = doc.entryTables!.filter(t => parts.every((p, i) => {
    const e = t.parts.at(i - parts.length);
    return p.quoted ? p.text === e : p.text.toLowerCase() === e?.toLowerCase();
  }));
  if (matches.length === 1) {
    // The author asked for this rewrite with --source-prefix, so it is a
    // warning in strict mode too.
    const [m] = matches;
    doc.warnings.push(
        `${dsLabel}: rewrote ${identifier ?? `bare source '${source}'`} to '${
            m.name}', the entry whose fullyQualifiedName is '${
            m.fullyQualifiedName}'.`);
    ds.source = m.name;
    doc.modified = true;
    return;
  }
  const left = `${dsLabel}: left bare source '${source}' as written, since `;
  if (matches.length) {
    const names =
        matches.map(m => `'${m.name}' (${m.fullyQualifiedName})`).join(', ');
    doc.warnOrError(
        `${left}several entries in entry group '${group}' have a ` +
        `fullyQualifiedName that ends in it: ${names}. 'kcmd push' rejects ` +
        `the file until the source names one of them.`);
  } else {
    doc.warnOrError(
        `${left}no entry for a table or view in entry group '${group}' has ` +
        `a fullyQualifiedName that ends in it. 'kcmd push' rejects the file ` +
        `until the source is the table's GCP resource name. ` +
        THIRD_PARTY_SOURCE);
  }
}

/**
 * Deletes `obj.datatype` when it is Opaque in any letter case, which kcmd
 * reads as no datatype, and reports it. Otherwise, when the output's flavor
 * rejects the datatype, writes it in its canonical casing, such as `Integer`
 * for `integer`. Either change goes through `doc.repair` when the input's
 * flavor rejects the value.
 */
function normalizeDatatype(
    obj: Record<string, any>, label: string, doc: ImportDocument): void {
  if (typeof obj.datatype !== 'string') return;
  const res = normalizeDataType(obj.datatype, 'google');
  const opaque = res.ok && res.type === undefined;
  if (!res.ok ||
      !opaque &&
          normalizeDataType(obj.datatype, flavorOf(doc.targetVersion)).ok) {
    return;
  }
  const removed = `${label}: removed datatype '${obj.datatype}', which kcmd ` +
      `reads as no datatype.`;
  if (!normalizeDataType(obj.datatype, flavorOf(doc.inputVersion)).ok) {
    if (opaque) {
      doc.repair(removed, `${label}: remove datatype '${obj.datatype}'.`);
    } else {
      doc.repair(
          `${label}: rewrote datatype '${obj.datatype}' to '${res.type}'.`,
          `${label}: write datatype '${obj.datatype}' as '${res.type}'.`);
    }
  } else if (opaque) {
    doc.warnings.push(removed);
  }
  if (opaque) {
    delete obj.datatype;
  } else {
    obj.datatype = res.type;
  }
  doc.modified = true;
}

/**
 * Maps each dialect onto the allowed SQL dialects and drops unsupported
 * non-SQL dialects on a field or metric, returning `'empty'` if all dialect
 * entries were dropped. A vendor label stays as written for
 * `relabelVendorDialects`.
 */
function normalizeExpressionDialects(
    obj: Record<string, any>, label: string, doc: ImportDocument): 'ok'|
    'empty' {
  const ossie03 = isOssie03Version(doc.inputVersion);
  const key = ossie03 ? 'nonportable_dialects' : 'dialects';
  if (!isRecord(obj.expression) || !Array.isArray(obj.expression[key]) ||
      obj.expression[key].length === 0) {
    return 'ok';
  }
  const allowed = ossie03 ? ALLOWED_DIALECT_0_3_SET : ALLOWED_DIALECT_SET;
  const kept: unknown[] = [];
  for (const entry of obj.expression[key]) {
    if (!isRecord(entry) || typeof entry.dialect !== 'string') {
      kept.push(entry);
      continue;
    }
    const upper = dialectKey(entry.dialect, ossie03);
    if (DIALECT_ALIASES[upper]) {
      kept.push(entry);
      continue;
    }
    if (ossie03 && upper === OSSIE_SQL) {
      if (doc.strict) {
        // Leave OSSIE_SQL_2026 in nonportable_dialects untouched in
        // first-party mode so loadModels reports its canonical refusal.
        kept.push(entry);
      } else {
        doc.warnings.push(
            `${label}: dropped '${entry.dialect}' from ` +
            `'nonportable_dialects'; portable ${OSSIE_SQL} text belongs in ` +
            `'sql'.`);
        doc.modified = true;
      }
      continue;
    }
    const mapped = allowed.has(upper) ? (upper as SqlDialect) : undefined;
    if (mapped !== undefined) {
      if (entry.dialect !== mapped) {
        doc.repair(
            `${label}: rewrote dialect '${entry.dialect}' to '${mapped}'.`,
            `${label}: write dialect '${entry.dialect}' as '${mapped}'.`);
        entry.dialect = mapped;
        doc.modified = true;
      }
      kept.push(entry);
    } else {
      doc.repair(
          `${label}: dropped unsupported dialect '${entry.dialect}'.`,
          `${label}: remove the entry for unsupported dialect '${
              entry.dialect}'.`);
      doc.modified = true;
    }
  }
  if (ossie03 && kept.length === 0 &&
      Object.entries(obj.expression)
          .some(([k, v]) => k !== 'nonportable_dialects' && v !== undefined)) {
    delete obj.expression.nonportable_dialects;
    return 'ok';
  }
  if (kept.length !== obj.expression[key].length) obj.expression[key] = kept;
  return kept.length === 0 ? 'empty' : 'ok';
}

/**
 * Rewrites each vendor dialect label on a field or metric, in list order, as
 * the dialect it names. `tables` holds the dialect of each table that runs
 * the field or metric. The label names the second dialect DIALECT_ALIASES
 * gives it when there is a table and every table has that dialect. Otherwise
 * it names the first. A label whose dialect another entry already has stays
 * as written, and import reports it.
 */
function relabelVendorDialects(
    obj: Record<string, any>, label: string, doc: ImportDocument,
    tables: ReadonlyArray<string|null|undefined>): void {
  const ossie03 = isOssie03Version(doc.inputVersion);
  const key = ossie03 ? 'nonportable_dialects' : 'dialects';
  if (!isRecord(obj.expression) || !Array.isArray(obj.expression[key])) {
    return;
  }
  const entries = asRecords(obj.expression[key]);
  entries.forEach((entry, i) => {
    const alias = typeof entry.dialect === 'string' ?
        DIALECT_ALIASES[dialectKey(entry.dialect, ossie03)] :
        undefined;
    if (!alias) return;
    const [usual, own] = alias;
    const name =
        own && tables.length && tables.every(t => t === own) ? own : usual;
    if (entries.some((e, j) => j !== i && e.dialect === name)) {
      doc.errors.push(
          `${label}: dialect '${entry.dialect}' names '${name}', and ` +
          `another entry already has dialect '${name}'; remove one of the ` +
          `two entries.`);
      return;
    }
    doc.repair(
        `${label}: rewrote dialect '${entry.dialect}' to '${name}'.`,
        `${label}: write dialect '${entry.dialect}' as '${name}'.`);
    entry.dialect = name;
    doc.modified = true;
  });
}

// The entities whose tables run metric `mt`, as push reads them with
// metricTableEntities. A vendor label's text is read in the first dialect
// DIALECT_ALIASES gives it.
function metricEntities(
    mt: Record<string, any>, doc: ImportDocument): Array<Record<string, any>> {
  const anchor =
      [
        mt.entity,
        ...parseGoogleBlocks(
               mt[extensionsKey(doc.inputVersion)], doc.inputVersion)
            .map(b => b.entity),
      ].find((a): a is string => typeof a === 'string');
  const ossie03 = isOssie03Version(doc.inputVersion);
  const rawDialects = ossie03 ?
      mt.expression?.nonportable_dialects :
      mt.expression?.dialects;
  const dialects =
      asRecords(rawDialects)
          .filter(
              e => typeof e.dialect === 'string' &&
                  typeof e.expression === 'string')
          .map(
              e => ({
                dialect: DIALECT_ALIASES[dialectKey(e.dialect, ossie03)]?.[0] ??
                    e.dialect,
                expression: e.expression,
              }));
  const sql = ossie03 && typeof mt.expression?.sql === 'string' ?
      mt.expression.sql :
      undefined;
  const names = doc.datasets.map(ds => ds.name)
                    .filter((n): n is string => typeof n === 'string');
  const run = metricTableEntities(
      {name: String(mt.name), authoredEntity: anchor, sql, dialects}, names,
      undefined, doc.impliedDialect, doc.inputVersion);
  return doc.datasets.filter(ds => run.includes(ds.name));
}

/**
 * Returns why an unanchored metric `mt` is rejected by push's
 * `validateExpressionReferences` (`'reaches no declared entity'` or
 * `'reaches multiple entities (...)'`), or `undefined` when anchored or valid.
 * When `translatesLater` is true, `--transpile` translates the model after
 * this check, and a metric whose `ANSI_SQL` text double-quotes a name is left
 * for the checks after translation. The reason calls an entity what a model of
 * `version` calls it.
 */
function unanchoredMetricProblem(
    mt: Record<string, any>, entityNames: string[],
    impliedDialect?: string|null, translatesLater = false,
    version?: FormatVersion,
    entityMetrics?: EntityMetricsIndex): string|undefined {
  // 1. Skip metrics that already declare an `entity` anchor natively or inside
  // a `GOOGLE` extension block.
  if (mt.entity !== undefined ||
      hasGoogleBlock(asRecords(mt[extensionsKey(version)]))) {
    return undefined;
  }

  // 2. Collect all SQL dialect expressions on the metric; if none are present
  // or any entry holds no SQL (or an invalid 0.3.0 expression shape, dialect,
  // or `sql` text), leave the metric for `loadModels` to diagnose.
  const ossie03 = isOssie03Version(version);
  if (ossie03) {
    if (!isRecord(mt.expression) ||
        Object.keys(mt.expression)
            .some(k => k !== 'sql' && k !== 'nonportable_dialects') ||
        (mt.expression.sql !== undefined &&
         typeof mt.expression.sql !== 'string')) {
      return undefined;
    }
    const npd = mt.expression.nonportable_dialects;
    if (npd !== undefined &&
        (!Array.isArray(npd) || npd.length === 0 ||
         npd.some(
             d => !isRecord(d) ||
                 Object.keys(d).some(k => k !== 'dialect' && k !== 'expression') ||
                 typeof d.dialect !== 'string' ||
                 !ALLOWED_DIALECT_0_3_SET.has(d.dialect) ||
                 typeof d.expression !== 'string') ||
         new Set(npd.map(d => d.dialect)).size !== npd.length)) {
      return undefined;
    }
  }
  const sources: Array<{text: string; dialect: string}> =
      typeof mt.expression === 'string' ?
      [{text: mt.expression, dialect: 'ANSI_SQL'}] :
      [
        ...(ossie03 && typeof mt.expression?.sql === 'string' ?
                [{text: mt.expression.sql, dialect: OSSIE_SQL}] :
                []),
        ...asRecords(
               ossie03 ? mt.expression?.nonportable_dialects :
                         mt.expression?.dialects)
            .filter(
                d => typeof d.dialect === 'string' &&
                    typeof d.expression === 'string')
            .map(d => ({text: d.expression, dialect: d.dialect})),
      ];
  if (!sources.length ||
      sources.some(s => noSqlReason(s.text, s.dialect) !== undefined) ||
      (ossie03 && typeof mt.expression.sql === 'string' &&
       'error' in validateOssieSql(mt.expression.sql, {isField: false}))) {
    return undefined;
  }
  // BigQuery reads a double-quoted name as text. `--transpile` translates an
  // `ANSI_SQL` text that holds one, so the check after translation decides.
  if (translatesLater &&
      sources.some(
          s => s.dialect === 'ANSI_SQL' && hasDoubleQuotedColumn(s.text))) {
    return undefined;
  }
  let hasAggCalls = false;
  let hasInvalidAgg = false;
  const parsed = sources.map(s => {
    if (ossie03 && s.dialect === OSSIE_SQL) {
      const res = ossieMetricSql(s.text, entityMetrics!);
      if (res && (res.aggRefs.length > 0 || res.invalidAggCalls.length > 0)) {
        hasAggCalls = true;
      }
      if (res && res.invalidAggCalls.length > 0) hasInvalidAgg = true;
      return {
        cols: res?.columns,
        long: res?.long ?? [],
        mode: entryQuotedMatch(version, s.dialect),
        reached: res?.reached,
      };
    }
    return {
      cols: columnsForSource(s.text, s.dialect, impliedDialect),
      long: [] as string[],
      mode: entryQuotedMatch(version, s.dialect),
      reached: undefined as string[]|undefined,
    };
  });
  if (hasInvalidAgg) return undefined;
  const allColumns = parsed.flatMap(p => p.cols ?? []);

  // 3. Flag the unanchored metric when its parsed expressions reference zero
  // columns (for example, `COUNT(*)`) or span multiple declared entities. Skip
  // the zero-column flag when 0.3.0 `sql` holds a 3+-part path or AGG call so
  // push checks report those directly.
  const reached: string[] = [];
  for (const p of parsed) {
    if (!p.cols) continue;
    for (const e of p.reached ?? entitiesReached(p.cols, entityNames, p.mode)) {
      if (!reached.includes(e)) reached.push(e);
    }
  }
  if (parsed.every(p => p.cols !== undefined) && allColumns.length === 0 &&
      !hasAggCalls && !parsed.some(p => p.long.length > 0)) {
    return `reaches no declared ${entityWord(version)}`;
  }
  if (reached.length > 1) {
    return `reaches multiple ${entitiesWord(version)} (${reached.join(', ')})`;
  }
  return undefined;
}

/**
 * Truncates `obj.description`, without its surrounding whitespace, to at most
 * `MAX_ENTRY_DESCRIPTION` characters when it exceeds the limit, and records a
 * warning (or error in `strict` mode).
 */
function truncateDescription(
    obj: Record<string, any>, label: string, doc: ImportDocument): void {
  // Push counts the description without its surrounding whitespace.
  const text =
      typeof obj.description === 'string' ? obj.description.trim() : '';
  if (text.length > MAX_ENTRY_DESCRIPTION) {
    // The cut never ends on the first half of a surrogate pair.
    const cut =
        text.slice(0, MAX_ENTRY_DESCRIPTION).replace(/[\uD800-\uDBFF]$/, '');
    doc.repair(
        `${label}: truncated 'description' from ${text.length} ` +
            `to ${cut.length} characters.`,
        `${label}: 'description' has ${text.length} characters; shorten it ` +
            `to ${MAX_ENTRY_DESCRIPTION} or fewer.`);
    obj.description = cut;
    doc.modified = true;
  }
}

/**
 * Normalizes a field's datatype and SQL dialect list, removing `f.expression`
 * with a warning in the Google version (or recording an error in the vanilla
 * version) if no supported SQL dialect remains. `abstract` is true for a field
 * of an abstract entity, which takes no expression.
 */
function repairField(
    f: Record<string, any>, dsName: string, doc: ImportDocument,
    abstract = false): void {
  const fLabel = `field '${dsName}.${f.name}'`;
  normalizeDatatype(f, fLabel, doc);
  if (normalizeExpressionDialects(f, fLabel, doc) === 'empty') {
    if (flavorOf(doc.targetVersion) === 'ossie') {
      doc.errors.push(
          `${fLabel}: 'expression' has no entry in a supported SQL dialect, ` +
          `and version '${doc.targetVersion}' requires an 'expression' on ` +
          `every field; add one.`);
    } else {
      delete f.expression;
      doc.modified = true;
      doc.repair(
          `${fLabel}: no supported SQL dialect remains; removed ` +
              `'expression' and left the field unbound.`,
          abstract ?
              `${fLabel}: 'expression' has no entry in a supported SQL ` +
                  `dialect; remove 'expression', since a field of abstract ` +
                  `entity '${dsName}' takes none.` :
              `${fLabel}: 'expression' has no entry in a supported SQL ` +
                  `dialect; add one.`);
    }
  }
}

/** Label for an entity-scoped metric in import messages. */
function entityMetricLabel(
    ds: Record<string, any>, mt: Record<string, any>): string {
  return typeof mt.name === 'string' && typeof ds.name === 'string' ?
      `metric '${ds.name}.${mt.name}'` :
      'metric';
}

/**
 * Repairs a dataset's `source` (removing whitespace around it, removing
 * query-valued sources, qualifying bare table names against
 * `doc.sourcePrefix` or completing them from `doc.entryTables`, and warning on
 * unaccepted sources), truncates its `description`, and repairs each of its
 * `fields` (and, in 0.3.0, its dataset-scoped `metrics`).
 */
function repairDataset(ds: Record<string, any>, doc: ImportDocument): void {
  // 1. Repair or diagnose `ds.source`: remove query-valued sources (in the
  // Google version), qualify bare table names against `doc.sourcePrefix` or
  // complete them from `doc.entryTables`, or warn on unaccepted source
  // formats.
  const word = entityWord(messageFlavor(doc));
  const dsLabel = `${word} '${ds.name}'`;
  // A vanilla file has no abstract entity, and requires 'source' and
  // 'expression'.
  const abstract =
      flavorOf(doc.inputVersion) === 'google' && ds.abstract === true;
  // A third-party 0.3.0 file may name its table with a table source, `{kind:
  // table, identifier: [...]}` (Ossie #704). Import writes the bare table name
  // its parts form in its place and completes that name as below (see
  // tableSourceName). A first-party file takes a source only as a string, so
  // its load refuses the mapping (see tableSourceProblem).
  let table: {parts: string[]; identifier: string}|undefined;
  if (isRecord(ds.source) && isOssie03Version(doc.inputVersion) &&
      !doc.strict) {
    const read = readTableSource(ds.source);
    if ('problems' in read) {
      for (const p of read.problems) {
        doc.errors.push(`${dsLabel}: 'source' ${p}`);
      }
    } else {
      table = {
        parts: read.parts,
        identifier: `table source identifier ${identifierText(read.parts)}`,
      };
      ds.source = tableSourceName(read.parts);
      doc.modified = true;
    }
  }
  const reported = doc.warnings.length;
  if (typeof ds.source === 'string') {
    const trimmed = ds.source.trim();
    // Push rejects whitespace around a source. A query is reported below.
    if (trimmed !== ds.source && !hasUnquotedWhitespace(trimmed)) {
      doc.repair(
          `${dsLabel}: removed the whitespace around source '${trimmed}'.`,
          `${dsLabel}: remove the whitespace around source '${trimmed}'.`);
      ds.source = trimmed;
      doc.modified = true;
    }
    const qualified = doc.sourcePrefix ?
        qualifyTableSource(trimmed, doc.sourcePrefix) :
        undefined;
    const parts = doc.entryTables ? sourceParts(trimmed) : undefined;
    // A 0.3.0 file reads a quoted name with a dot as one name, as it reads a
    // part of a table source (Ossie #704). No Spanner table or schema name
    // holds a dot, so under a Spanner prefix such a name in the table's place
    // names no table, though the prefix would write it as '<schema>.<table>'.
    const spannerDot = isOssie03Version(doc.inputVersion) && doc.sourcePrefix ?
        spannerDottedPart(trimmed, doc.sourcePrefix) :
        undefined;
    if (hasUnquotedWhitespace(trimmed)) {
      if (flavorOf(doc.targetVersion) === 'ossie') {
        // A strict import with '--flavor google' rejects the source too.
        const google = doc.strict ? '' :
            `, or import with '--flavor google', which removes the source`;
        doc.errors.push(
            `${dsLabel}: query-valued source '${trimmed}' is not supported, ` +
            `and version '${doc.targetVersion}' requires a table 'source' on ` +
            `every ${word}. Bind the ${word} to a table and import ` +
            `again${google}.`);
      } else {
        doc.repair(
            `${dsLabel}: removed query-valued source '${trimmed}'; ` +
                `${word} is now unbound.`,
            abstract ?
                `${dsLabel}: source '${trimmed}' is a query; remove ` +
                    `'source', since an abstract entity has no table.` :
                `${dsLabel}: source '${trimmed}' is a query; name a table.`);
        delete ds.source;
        doc.modified = true;
      }
    } else if (spannerDot !== undefined) {
      doc.warnOrError(
          `${dsLabel}: source '${trimmed}' is not a valid GCP resource name; ` +
          `the quoted name '${spannerDot}' is one name, and a Spanner table ` +
          `or schema name cannot hold a dot, so import cannot complete it in ` +
          `a Spanner database. 'kcmd push' rejects the file until it is ` +
          `repointed. ${THIRD_PARTY_SOURCE}`);
    } else if (qualified !== undefined) {
      // The author asked for this rewrite with --source-prefix, so it is a
      // warning in strict mode too.
      doc.warnings.push(`${dsLabel}: rewrote ${
          table?.identifier ?? `bare source '${trimmed}'`} to '${qualified}'.`);
      ds.source = qualified;
      doc.modified = true;
    } else if (parts) {
      completeFromEntryGroup(ds, trimmed, parts, doc, table?.identifier);
    } else if (sourceError(trimmed, dsLabel) !== undefined) {
      // Why a prefix that nearly fits the name cannot complete it.
      const p = doc.sourcePrefix;
      const caseOnly =
          !!p && qualifyTableSource(trimmed, p, true) !== undefined;
      const folded = p && caseOnly ? foldedPart(trimmed, p) : undefined;
      let why: string|undefined;
      if (folded) {
        const {kind, name, read} = folded;
        why = `names ${kind} '${read}', since PostgreSQL reads an unquoted ` +
            `name in lower case. '--source-prefix' names ${kind} '${name}', ` +
            `so import cannot complete the source. If the ${kind} is ` +
            `'${name}', write it as '"${name}"' in the source; if it is ` +
            `'${read}', write '${read}' in '--source-prefix'.`;
      } else if (caseOnly) {
        why = `differs from '--source-prefix' only in letter case, so ` +
            `import cannot complete it; correct the letter case of the ` +
            `source or of '--source-prefix'.`;
      } else if (p?.child && sourceParts(trimmed, p)?.length === 1 &&
                 completes(trimmed, prefixKinds(p))) {
        // The container it lacks: a dataset, namespace or schema.
        const lacks = p.child.slice(0, -1);
        why = `names no ${lacks}, and neither does '--source-prefix', so ` +
            `import cannot complete it; add the ${lacks} to the source or to ` +
            `'--source-prefix'.`;
      }
      doc.warnOrError(
          why ? `${dsLabel}: source '${trimmed}' ${why}` :
                sourceWarning(
                    dsLabel, trimmed, doc.sourcePrefix,
                    isOssie03Version(doc.inputVersion)));
    }
  }
  // A table source import wrote as a bare name and did not complete is
  // reported before what is said about that name.
  if (table && ds.source === tableSourceName(table.parts)) {
    doc.warnings.splice(
        reported, 0,
        `${dsLabel}: wrote ${table.identifier} as bare source '${ds.source}'.`);
  }

  // 2. Cap the dataset's `description` at 2,000 characters and repair each of
  // its `fields` (and 0.3.0 dataset-scoped `metrics`).
  truncateDescription(ds, dsLabel, doc);
  for (const f of asRecords(ds.fields)) {
    repairField(f, String(ds.name ?? ''), doc, abstract);
  }
  if (isOssie03Version(doc.inputVersion) && Array.isArray(ds.metrics)) {
    const gone = new Set<Record<string, any>>();
    for (const mt of asRecords(ds.metrics)) {
      const mtLabel = entityMetricLabel(ds, mt);
      normalizeDatatype(mt, mtLabel, doc);
      if (normalizeExpressionDialects(mt, mtLabel, doc) === 'empty') {
        doc.repair(
            `${mtLabel}: removed the metric, since 'expression' has no entry ` +
                `in a supported SQL dialect; add the metric back with one.`,
            abstract ?
                `${mtLabel}: 'expression' has no entry in a supported SQL ` +
                    `dialect; remove the metric, since abstract entity '${
                        ds.name}' takes none.` :
                `${mtLabel}: 'expression' has no entry in a supported SQL ` +
                    `dialect; add one.`);
        doc.modified = true;
        gone.add(mt);
        continue;
      }
      truncateDescription(mt, mtLabel, doc);
    }
    if (gone.size) {
      const left = ds.metrics.filter((m: unknown) => !gone.has(m as any));
      if (left.length) {
        ds.metrics = left;
      } else {
        delete ds.metrics;
      }
    }
  }
}

/**
 * Repairs a metric's datatype, SQL dialect list, and description, returning
 * `false` when the caller prunes it from `doc.metrics`: when no entry of its
 * expression is in a supported SQL dialect, and when it is unanchored and
 * reaches 0 or >1 entities. A vendor label names its dialect by the tables
 * that run the metric (see metricEntities), with the dialects `load` gives
 * them. `translatesLater` is as for `unanchoredMetricProblem`.
 */
function repairMetric(
    mt: Record<string, any>, doc: ImportDocument, load: DialectLoad,
    translatesLater = false): boolean {
  const mtLabel = `metric '${mt.name}'`;
  normalizeDatatype(mt, mtLabel, doc);
  if (normalizeExpressionDialects(mt, mtLabel, doc) === 'empty') {
    doc.repair(
        `${mtLabel}: removed the metric, since 'expression' has no entry in ` +
            `a supported SQL dialect; add the metric back with one.`,
        `${mtLabel}: 'expression' has no entry in a supported SQL dialect; ` +
            `add one.`);
    doc.modified = true;
    return false;
  }
  // An abstract entity or one with no source runs nothing, as push's
  // sourcesDialect reads it. An entity with a source counts whether or not
  // the source is in an accepted form. A table of unknown dialect keeps the
  // label from naming SPANNER or ALLOYDB.
  relabelVendorDialects(
      mt, mtLabel, doc,
      metricEntities(mt, doc)
          .filter(
              ds => !ds.abstract && typeof ds.source === 'string' && ds.source)
          .map(ds => tableDialect(ds, load)));
  if (!keepsMetric(mt, doc, translatesLater)) return false;
  truncateDescription(mt, mtLabel, doc);
  return true;
}

/**
 * Returns `false`, and reports the removal, when metric `mt` is unanchored and
 * its expression reaches 0 or >1 entities, so the caller prunes it from
 * `doc.metrics`. `translatesLater` is as for `unanchoredMetricProblem`.
 */
function keepsMetric(
    mt: Record<string, any>, doc: ImportDocument,
    translatesLater = false): boolean {
  const mtLabel = `metric '${mt.name}'`;
  const entityNames = doc.datasets.map(ds => ds.name)
                          .filter((n): n is string => typeof n === 'string');
  const version = messageFlavor(doc);
  const entityMetrics = isOssie03Version(version) ?
      entityMetricsIndex(
          doc.datasets
              .filter((ds): ds is Record<string, any>&{name: string} =>
                          typeof ds.name === 'string')
              .map(ds => ({
                name: ds.name,
                metrics: asRecords(ds.metrics).filter(
                    (m): m is Record<string, any>&{name: string} =>
                        typeof m.name === 'string'),
              }))) :
      undefined;
  const problem = unanchoredMetricProblem(
      mt, entityNames, doc.impliedDialect, translatesLater, version,
      entityMetrics);
  if (problem) {
    const vanilla = flavorOf(version) === 'ossie';
    const anchor = vanilla ?
        `'entity' in a ${GOOGLE_VENDOR} ${extensionsKey(version)} block on ` +
            `the metric (or use version '${googleVersionOf(version)}' and ` +
            `set 'entity' on the metric)` :
        `'entity' on the metric`;
    const how =
        vanilla ? `with ${anchor}` : `with an 'entity' anchor`;
    doc.repair(
        `${mtLabel}: removed unanchored metric whose expression ` +
            `${problem}; add the metric back ${how}.`,
        `${mtLabel}: its expression ${problem}; set ${anchor}, or scope ` +
            `its expression to one ${entityWord(version)}.`);
    doc.modified = true;
    return false;
  }
  return true;
}

/**
 * Keeps the metrics of `doc` for which `keep` returns true. An entry of the
 * model's `metrics` that is not a mapping stays, for the load to report.
 */
function filterMetrics(
    doc: ImportDocument,
    keep: (mt: Record<string, any>, doc: ImportDocument) => boolean): void {
  const gone = new Set(doc.metrics.filter(mt => !keep(mt, doc)));
  if (!gone.size) return;
  doc.metrics = doc.metrics.filter(mt => !gone.has(mt));
  const left = doc.model.metrics.filter((m: any) => !gone.has(m));
  doc.model.metrics = left.length ? left : undefined;
}

/**
 * Reads, with `opts.readDialects`, the dialect of each Cloud SQL, Spanner and
 * third-party table the repaired model names, as push reads them, and of each
 * such table in the profile files import reads (see profileFilesRead). As push
 * does, it leaves out every profile file when one breaks a profile file rule.
 * A read that fails is one warning per table, or per database for Spanner,
 * and the dialect of the tables it reads stays unknown. A lookup that cannot
 * start is one warning for the run, and every such table's dialect stays
 * unknown. An entry that was read and gives no dialect is reported as push's
 * other refusals are. Each message names the files that write its source as
 * push's messages about them do.
 */
async function readSourceDialects(
    doc: ImportDocument,
    opts: ImportSemanticModelOptions): Promise<DialectLoad> {
  // The repaired sources are in `doc.root`, and JSON is YAML.
  const profileFiles =
      doc.profileFileError === undefined ? profileFilesRead(doc, opts) : [];
  const files = [
    {label: importDocumentName(doc, opts), text: JSON.stringify(doc.root)},
    ...profileFiles.map(
        f => ({label: importProfileFileName(doc, f.fileName), text: f.content})),
  ];
  const texts = files.map(f => f.text);
  if (!opts.readDialects || !sourcesToLookUp(texts).length) return {};
  let got: SourceDialects;
  try {
    got = await opts.readDialects(texts);
  } catch (err: any) {
    // The lookup could not start, for example with no credentials. gcloud
    // prints the details, so the warning keeps the first line.
    const why = String(err?.message ?? err).split('\n')[0];
    doc.warnings.push(`${
        sentence(`kcmd could not look up table dialects: ${why}`)} Import ` +
        "skipped the checks that need a table's dialect.");
    return {};
  }
  const skipped = 'Import skipped the checks that need its dialect.';
  const {errors, unread} = dialectErrors(files, got);
  for (const e of errors) {
    if (unread.includes(e)) doc.warnings.push(`${sentence(e)} ${skipped}`);
    else doc.warnOrError(e);
  }
  return {sourceDialects: got.dialects, sourceDatabases: got.databases};
}

/**
 * Phase 3 (Repair): Repairs third-party constructs in-place on `doc` (pruning
 * extra models, removing the whitespace around deployment targets, repairing
 * datasets and their fields, pruning unanchored metrics, and truncating
 * descriptions > 2,000 chars). Returns the source dialects it reads after
 * repairing the datasets.
 */
async function repairDocument(
    doc: ImportDocument,
    opts: ImportSemanticModelOptions): Promise<DialectLoad> {
  // 1. Prune extra models after `semantic_model[0]` because `kcmd` allows only
  // a single model per document, and cap the model's `description` at 2,000
  // characters (`MAX_ENTRY_DESCRIPTION`).
  if (Array.isArray(doc.root.semantic_model) &&
      doc.root.semantic_model.length > 1) {
    for (const extra of doc.root.semantic_model.slice(1)) {
      const name =
          isRecord(extra) && typeof extra.name === 'string' ? extra.name : '';
      const model = `model${name ? ` '${name}'` : ''}`;
      doc.repair(
          `Removed extra ${model} from 'semantic_model'; the format allows ` +
              `one model per document.`,
          `Move extra ${model} from 'semantic_model' into its own file; the ` +
              `format allows one model per document.`);
    }
    doc.root.semantic_model = [doc.root.semantic_model[0]];
    doc.modified = true;
  }
  truncateDescription(doc.model, `model '${doc.model.name}'`, doc);
  // Remove the whitespace around each deployment target, which push rejects
  // as it does around a source. A vanilla model's targets sit in a GOOGLE
  // block, which only --input first-party reads. That mode writes nothing on
  // an error, so push's own check reports them.
  for (const d of asRecords(doc.model.deployments)) {
    if (typeof d.target !== 'string' || d.target === d.target.trim()) continue;
    d.target = d.target.trim();
    doc.modified = true;
    doc.repair(
        `deployment '${d.name}': removed the whitespace around target '${
            d.target}'.`,
        `deployment '${d.name}': remove the whitespace around target '${
            d.target}'.`);
  }

  // 2. Repair each dataset (its table `source`, `description`, and `fields`).
  for (const ds of doc.datasets) {
    repairDataset(ds, doc);
  }

  // 3. Read the source dialects, infer the model's source dialect from its
  // repaired datasets via `sourcesDialect`, and repair or prune each metric
  // (`repairMetric`). An ANSI_SQL text is not read when no lookup gave its
  // tables' dialect, as push's checks read none. Under `--transpile`, the
  // metric check runs again after translation, or push's checks in strict
  // mode.
  const load = await readSourceDialects(doc, opts);
  // A vendor label on a field or entity-scoped metric names its dialect by its
  // entity's own table, once every source is complete and its dialect read.
  for (const ds of doc.datasets) {
    const dialect = [tableDialect(ds, load)];
    for (const f of asRecords(ds.fields)) {
      relabelVendorDialects(
          f, `field '${ds.name ?? ''}.${f.name}'`, doc, dialect);
    }
    if (isOssie03Version(doc.inputVersion)) {
      for (const mt of asRecords(ds.metrics)) {
        relabelVendorDialects(mt, entityMetricLabel(ds, mt), doc, dialect);
      }
    }
  }
  doc.impliedDialect = sourcesDialect(
      {entities: doc.datasets.map(ds => lookedUpEntity(ds, load))});
  filterMetrics(doc, (mt, d) => repairMetric(mt, d, load, !!opts.transpile));

  // 4. Repair relationship endpoints in third-party 0.3.0 files and cap each
  // relationship's `description`. A `GOOGLE` block comes only in strict mode,
  // which writes nothing, so its description is only reported.
  if (!doc.strict && isOssie03Version(doc.inputVersion)) {
    repairRelationshipEndpoints(doc);
  }
  for (const r of doc.relationships) {
    const rLabel = `relationship '${r.name}'`;
    truncateDescription(r, rLabel, doc);
    const blocks =
        parseGoogleBlocks(r[extensionsKey(doc.inputVersion)], doc.inputVersion);
    for (const b of blocks) {
      truncateDescription(b, rLabel, doc);
    }
  }
  return load;
}

/**
 * Sets `version` to `doc.targetVersion`, and names the model's entity list as
 * that flavor does: `entities:` in the Google flavor, `datasets:` in vanilla.
 * The renamed key keeps its place among the model's keys.
 */
function setTargetVersion(doc: ImportDocument): void {
  const [from, to] = flavorOf(doc.targetVersion) === 'google' ?
      ['datasets', 'entities'] :
      ['entities', 'datasets'];
  doc.root.version = doc.targetVersion;
  doc.modified = true;
  if (doc.model[from] !== undefined && doc.model[to] === undefined) {
    const entries = Object.entries(doc.model);
    for (const k of Object.keys(doc.model)) delete doc.model[k];
    for (const [k, v] of entries) doc.model[k === from ? to : k] = v;
  }
}

/**
 * Converts a plain vanilla (`0.2.0.dev0` or `0.3.0.dev0`) document to the
 * Google version (`0.2.0.dev0/google` or `0.3.0.dev0/google`) by updating
 * `version`, renaming `datasets:` to `entities:`, and moving custom
 * `ai_context` sibling properties under `ai_context.custom`.
 */
function adaptToGoogleVersion(doc: ImportDocument): void {
  setTargetVersion(doc);
  const ossie03 = isOssie03Version(doc.targetVersion);
  // Move any non-standard sibling keys on `ai_context` objects (at model,
  // entity, field, entity-scoped metric, relationship, or metric scope) under
  // `ai_context.custom`, since the Google flavor uses strict schema validation
  // on `ai_context`.
  for (const {ai} of modelAiContexts(doc.root)) {
    adaptAiContext(ai, ossie03);
  }
}

/**
 * Adapts `doc` to the vanilla (`0.2.0.dev0` or `0.3.0.dev0`) version: converts
 * a Google file's version, entity list and custom `ai_context` members, wraps
 * short-form string expressions into a single-entry `ANSI_SQL` dialect list
 * (0.2.0.dev0 only), and moves plain relationship `description`s into a
 * `GOOGLE` extension block. The vanilla flavor rejects the last two forms, so
 * in a vanilla file each of those changes is a repair and goes through
 * `doc.repair`.
 */
function adaptToOssieVersion(doc: ImportDocument): void {
  // 0. A Google file takes the vanilla version and entity list, and each
  // member of an `ai_context`'s `custom` mapping goes beside the standard
  // members, where `custom` was. An `ai_context` that held only an empty
  // `custom` is dropped.
  if (flavorOf(doc.inputVersion) === 'google') {
    setTargetVersion(doc);
    for (const owner of [
           doc.model, ...doc.datasets,
           ...doc.datasets.flatMap(ds => [
             ...asRecords(ds.fields),
             ...(isOssie03Version(doc.inputVersion) ? asRecords(ds.metrics) : []),
           ]),
           ...doc.relationships, ...doc.metrics,
         ]) {
      const ai = owner.ai_context;
      if (!isRecord(ai) || !isRecord(ai.custom)) continue;
      const entries = Object.entries(ai);
      for (const k of Object.keys(ai)) delete ai[k];
      for (const [k, v] of entries) {
        Object.assign(ai, k === 'custom' ? v : {[k]: v});
      }
      if (Object.keys(ai).length === 0) delete owner.ai_context;
    }
  }

  // 1. Wrap any short-form string `expression: "<sql>"` on a field or metric
  // into `{dialects: [{dialect: 'ANSI_SQL', expression: "<sql>"}]}`, since
  // `0.2.0.dev0` requires the `expression.dialects` object form.
  const wrapShortForm = (obj: Record<string, any>, label: string) => {
    if (isOssie03Version(doc.targetVersion) ||
        typeof obj.expression !== 'string') {
      return;
    }
    obj.expression = {
      dialects: [{dialect: 'ANSI_SQL', expression: obj.expression}],
    };
    doc.modified = true;
    if (flavorOf(doc.inputVersion) === 'ossie') {
      doc.repair(
          `${label}: wrote the string expression as an 'ANSI_SQL' ` +
              `dialects entry.`,
          `${label}: write the string expression as an 'ANSI_SQL' ` +
              `dialects entry.`);
    }
  };
  for (const ds of doc.datasets) {
    for (const f of asRecords(ds.fields)) {
      wrapShortForm(f, `field '${ds.name}.${f.name}'`);
    }
  }
  for (const mt of doc.metrics) wrapShortForm(mt, `metric '${mt.name}'`);

  // 2. Relocate any top-level `description` on a relationship into a `GOOGLE`
  // extension block. The vanilla schema does not allow `description` directly
  // on a relationship, but `kcmd` reads and preserves relationship
  // descriptions from a `{vendor_name: 'GOOGLE', data: ...}` extension entry
  // (`FLAVOR_PLACEMENT.ossie.relationship`).
  // A conversion from Google has moved them already (`moveConstructs`).
  for (const r of doc.relationships) {
    if (typeof r.description !== 'string') continue;
    putGoogleBlock(r, {description: r.description}, doc.targetVersion);
    delete r.description;
    doc.modified = true;
    // In strict mode nothing is written, so the author edits the input.
    doc.repair(
        `relationship '${r.name}': moved 'description' into a ` +
            `${GOOGLE_VENDOR} ${extensionsKey(doc.targetVersion)} block for ` +
            `'${doc.targetVersion}'.`,
        `relationship '${r.name}': move 'description' into a ` +
            `${GOOGLE_VENDOR} ${extensionsKey(doc.inputVersion)} block for ` +
            `'${doc.inputVersion}'.`);
  }
}

// Where the Google flavor writes a key that a GOOGLE block carries in vanilla:
// right after the last of these keys the object has, as `kcmd pull` does.
const NATIVE_KEY_AFTER: Readonly<Record<string, readonly string[]>> = {
  deployments: ['name', 'description', 'ai_context'],
  extends: ['name', 'source'],
  description: ['name', 'from', 'to', 'from_columns', 'to_columns', 'cardinality'],
  entity: ['name'],
};

/**
 * Sets `obj[key]` to `value` right after the last of `after` that `obj` has,
 * or first. `obj` stays the same object, so the writer keeps its text.
 */
function setAfter(
    obj: Record<string, any>, after: readonly string[], key: string,
    value: unknown): void {
  const entries = Object.entries(obj);
  const at =
      Math.max(-1, ...after.map(a => entries.findIndex(([k]) => k === a)));
  entries.splice(at + 1, 0, [key, value]);
  for (const k of Object.keys(obj)) delete obj[k];
  for (const [k, v] of entries) obj[k] = v;
}

/**
 * Removes the `GOOGLE` blocks from `obj`'s extension block list, and the list
 * when no block is left in it, and returns the values the blocks carry, read
 * as a model of `version` writes them (see parseGoogleBlocks).
 */
function takeGoogleBlocks(
    obj: Record<string, any>, version: FormatVersion): Record<string, unknown> {
  const key = extensionsKey(version);
  const values = Object.assign({}, ...parseGoogleBlocks(obj[key], version));
  if (!hasGoogleBlock(asRecords(obj[key]))) return values;
  const kept = obj[key].filter(
      (b: unknown) => !isRecord(b) || !isGoogleVendor(b.vendor_name));
  if (kept.length) {
    obj[key] = kept;
  } else {
    delete obj[key];
  }
  return values;
}

/** True for an empty string, list or mapping. */
function isEmpty(value: unknown): boolean {
  return value === '' ||
      ((isRecord(value) || Array.isArray(value)) &&
       Object.keys(value).length === 0);
}

/** Appends a `GOOGLE` block that carries `values` to `obj`'s extension blocks. */
function putGoogleBlock(
    obj: Record<string, any>, values: Record<string, unknown>,
    version: FormatVersion): void {
  if (Object.keys(values).length === 0) return;
  const key = extensionsKey(version);
  obj[key] = [
    ...(Array.isArray(obj[key]) ? obj[key] : []),
    {
      vendor_name: GOOGLE_VENDOR,
      data: isOssie03Version(version) ? values : JSON.stringify(values),
    },
  ];
}

/**
 * Maps each declared dataset name in `doc` to the lookup of its own and
 * inherited field names, stopping on inheritance cycles.
 */
function entityFieldNames(doc: ImportDocument): Map<string, NameLookup> {
  const byName = new Map(
      doc.datasets.filter(ds => typeof ds.name === 'string')
          .map(ds => [ds.name as string, ds]));
  const fieldNames = (ds: Record<string, any>) =>
      asRecords(ds.fields)
          .map(f => f.name)
          .filter((n): n is string => typeof n === 'string');
  return new Map([...byName.entries()].map(([name, ds]) => {
    const names = [...fieldNames(ds)];
    const seen = new Set<string>([name]);
    const queue = Array.isArray(ds.extends) ? [...ds.extends] : [];
    while (queue.length) {
      const parentName = queue.shift();
      if (typeof parentName !== 'string' || seen.has(parentName)) continue;
      seen.add(parentName);
      const parent = byName.get(parentName);
      if (!parent) continue;
      names.push(...fieldNames(parent));
      if (Array.isArray(parent.extends)) queue.push(...parent.extends);
    }
    return [name, new NameLookup(names)];
  }));
}

/**
 * Rewrites double-quoted and non-ASCII unquoted vanilla 0.3.0 key and join
 * entries in `doc` and in `profiles` to their declared ASCII field names for
 * `0.3.0.dev0/google`. Leaves unresolved entries untouched so validation
 * reports them.
 */
function unquoteGoogleKeyEntries(
    doc: ImportDocument, profiles: Array<Record<string, any>>): void {
  const fieldsByEntity = entityFieldNames(doc);
  const rewriteList = (list: unknown, known: NameLookup|undefined) => {
    if (!Array.isArray(list) || !known) return;
    for (let i = 0; i < list.length; i++) {
      const entry = list[i];
      if (typeof entry !== 'string') continue;
      const isQuoted = unquoteOssieIdentifier(entry) !== undefined;
      const isNonAsciiRegular = !isQuoted &&
          isRegularOssieIdentifier(entry) && /[^\x00-\x7F]/.test(entry);
      if (!isQuoted && !isNonAsciiRegular) continue;
      const resolved = resolveKeyOrJoinField(entry, known, true);
      if (resolved !== undefined) {
        list[i] = resolved;
        doc.modified = true;
      }
    }
  };
  const rewriteKeys = (obj: Record<string, any>, known: NameLookup|undefined) => {
    rewriteList(obj.primary_key, known);
    if (Array.isArray(obj.unique_keys)) {
      for (const uk of obj.unique_keys) rewriteList(uk, known);
    }
  };
  for (const ds of doc.datasets) {
    if (typeof ds.name === 'string') rewriteKeys(ds, fieldsByEntity.get(ds.name));
  }
  for (const r of doc.relationships) {
    if (typeof r.from === 'string') {
      rewriteList(r.from_columns, fieldsByEntity.get(r.from));
    }
    if (typeof r.to === 'string') {
      rewriteList(r.to_columns, fieldsByEntity.get(r.to));
    }
  }
  for (const p of profiles) {
    for (const pe of asRecords(p.entities)) {
      if (typeof pe.name === 'string') {
        rewriteKeys(pe, fieldsByEntity.get(pe.name));
      }
    }
    for (const pr of asRecords(p.relationships)) {
      const mr = doc.relationships.find(r => r.name === pr.name);
      if (typeof mr?.from === 'string') {
        rewriteList(pr.from_columns, fieldsByEntity.get(mr.from));
      }
      if (typeof mr?.to === 'string') {
        rewriteList(pr.to_columns, fieldsByEntity.get(mr.to));
      }
    }
  }
}

/**
 * Moves each construct that `doc`'s flavor and its target flavor place
 * differently (`FLAVOR_PLACEMENT`) between a native key, a `GOOGLE`
 * block and the profile files. A key the target flavor has no place for is
 * dropped, and so is an empty value bound for a `GOOGLE` block. Returns the
 * profile files the Google flavor writes.
 */
function moveConstructs(
    doc: ImportDocument, profileFiles: SerializedFile[]): SerializedFile[] {
  const levels = {
    model: [doc.model],
    dataset: doc.datasets,
    relationship: doc.relationships,
    metric: doc.metrics,
  };
  let extractedProfiles: Array<Record<string, any>> = [];
  for (const [level, objects] of Object.entries(levels)) {
    const placement = (version: FormatVersion) =>
        FLAVOR_PLACEMENT[flavorOf(version)][level as keyof typeof levels] as
        Record<string, ConstructPlacement>;
    const was = placement(doc.inputVersion);
    for (const obj of objects) {
      const block = takeGoogleBlocks(obj, doc.inputVersion);
      const moved: Record<string, unknown> = {};
      for (const [key, place] of Object.entries(placement(doc.targetVersion))) {
        // A key the input's flavor has no place for stays as written.
        if (was[key] === place || was[key] === 'none') continue;
        const value: unknown = was[key] === 'block' ? block[key] :
            was[key] === 'file' ?
            profileFiles.map(pf => documentValue(pf.content)) :
            obj[key];
        // A third-party file can write natively a key its flavor keeps in a
        // GOOGLE block. That key stays as written.
        if (was[key] === 'native') delete obj[key];
        if (value === undefined) continue;
        if (place === 'native') {
          setAfter(obj, NATIVE_KEY_AFTER[key], key, value);
        } else if (place === 'file') {
          extractedProfiles = asRecords(value);
        } else if (place === 'block' && !isEmpty(value)) {
          moved[key] = value;
        }
      }
      putGoogleBlock(obj, moved, doc.targetVersion);
    }
  }
  if (isOssie03Version(doc.inputVersion) &&
      flavorOf(doc.targetVersion) === 'google') {
    unquoteGoogleKeyEntries(doc, extractedProfiles);
  }
  return extractedProfiles.map(p => ({
    fileName: `${doc.model.name}.profile.${p.name}.yaml`,
    content: yaml.stringify(p, {
      aliasDuplicateObjects: false,
      compat: 'yaml-1.1',
      lineWidth: 0,
    }),
  }));
}

/**
 * Loads `doc.root` into the `SemanticModel` IR, runs `transpileModel` to add
 * `BIGQUERY` entries (and `SPANNER` entries from `sql` in 0.3.0), and writes
 * new dialect entries back onto `doc` and matching `profileFiles` (routing
 * 0.3.0 profiles through `profileTranspileTargets` with `sourceDialects`).
 */
async function transpileDocument(
    doc: ImportDocument, profileFiles: SerializedFile[],
    inputFiles = profileFiles,
    sourceDialects?: ReadonlyMap<string, string>): Promise<SerializedFile[]> {
  const ossie03 = isOssie03Version(doc.targetVersion);
  const loadOpts = {
    bindingOptional: true,
    warnUnacceptedSource: true,
    messageFlavor: messageFlavor(doc),
    ...(ossie03 ? {sourceDialects} : {}),
  };
  let preLoaded: ReturnType<typeof fromDocument>;
  try {
    preLoaded = ossie03 ?
        loadModels(
            yaml.stringify(doc.root, {aliasDuplicateObjects: false, lineWidth: 0}),
            loadOpts) :
        fromDocument(doc.root, loadOpts);
  } catch (err) {
    if (!(err instanceof SemanticModelError)) throw err;
    return profileFiles;
  }
  const syncNode = (...args: Parameters<typeof syncDialects>) => {
    if (syncDialects(...args)) doc.modified = true;
  };
  // Each of `profileFiles` as loaded, or undefined for one that does not
  // load. That one is written as it is when it parses, since push reports it.
  // In strict mode a profile-file rule error already fails the import and
  // skips dialect lookups, so do not transpile rejected profile files.
  const loaded = doc.strict && doc.profileFileError ?
      [] :
      profileFiles.map(pf => {
        try {
          return loadProfileFile(
              pf.content, parseProfileName(pf.fileName), {skipActions: true});
        } catch (err) {
          if (!(err instanceof SemanticModelError)) throw err;
          return undefined;
        }
      });
  let translatedFiles = profileFiles;
  for (const m of preLoaded.models) {
    const transpiled = await transpileModel({
      ...m,
      profiles: [...(m.profiles ?? []), ...loaded.filter(p => p !== undefined)],
    }, ossie03 ? {
      profileTargets: (p, model) => {
        const {targets, unread} = profileTranspileTargets(p, model, sourceDialects);
        // Only where a known dialect would add an entry to a field.
        if (unread.length && p.entities.some(pe => pe.fields?.some(
                f => spannerTranslation(f, model.entities.map(e => e.name), {ossie03: true}) !== undefined))) {
          const one = unread.length === 1;
          doc.warnings.push(
              `profile '${p.name}': the SQL ${one ? 'dialect' : 'dialects'} ` +
              `of Spanner ${one ? 'database' : 'databases'} ${
                  listed(unread.map(db => `'${db}'`))} ${
                  one ? 'is' : 'are'} unknown, since kcmd could not read ${
                  one ? 'it' : 'them'}, so the import adds no SPANNER entry ` +
              'to this profile');
        }
        return targets;
      },
      sourceDialects,
    } : {translatesProfile: isBigQueryProfile});
    doc.warnings.push(...transpiled.warnings);
    const profile = (name: unknown) =>
        transpiled.model.profiles?.find(p => p.name === name);
    translatedFiles = profileFiles.map((pf, i) => {
      const p = loaded[i] && profile(loaded[i].name);
      const named = {...pf, fileName: inputFiles[i].fileName};
      return p ? {...pf, content: withDialects(named, p, doc, ossie03)} : pf;
    });
    for (const ds of doc.datasets) {
      const irEntity = transpiled.model.entities.find(e => e.name === ds.name);
      for (const f of asRecords(ds.fields)) {
        syncNode(
            f, irEntity?.fields.find(x => x.name === f.name)?.dialects, ossie03);
      }
      if (ossie03) {
        for (const mt of asRecords(ds.metrics)) {
          syncNode(
              mt, irEntity?.metrics?.find(x => x.name === mt.name)?.dialects,
              true);
        }
      }
    }
    for (const mt of doc.metrics) {
      syncNode(
          mt, transpiled.model.metrics.find(x => x.name === mt.name)?.dialects,
          ossie03);
    }
    if (ossie03) {
      for (const block of asRecords(doc.model.nonportable_extensions)) {
        if (!isGoogleVendor(block.vendor_name) || !isRecord(block.data)) continue;
        for (const p of asRecords(block.data.profiles)) {
          if (syncProfile(p, profile(p.name), true)) doc.modified = true;
        }
      }
    } else {
      // A profile in a GOOGLE block is JSON text, so a block whose profiles
      // gained an entry is written back as JSON in the block's own layout.
      for (const block of asRecords(doc.model.custom_extensions)) {
        const data = parseGoogleBlocks([block], doc.inputVersion)[0];
        let changed = false;
        for (const p of asRecords(data?.profiles)) {
          changed = syncProfile(p, profile(p.name)) || changed;
        }
        if (changed) {
          block.data = updatedData(block.data, data) ?? JSON.stringify(data);
          doc.modified = true;
        }
      }
    }
  }
  return translatedFiles;
}

/**
 * Adds to `rawNode.expression` each dialect entry, such as `BIGQUERY`, that
 * `transpileModel` appended to `irDialects`, and returns whether it added any.
 * The entries already in a dialects list stay as written.
 */
function syncDialects(
    rawNode: Record<string, any>,
    irDialects: Array<{dialect: string; expression: string}>|undefined,
    ossie03 = false): boolean {
  if (ossie03) {
    if (!isRecord(rawNode.expression) || !irDialects?.length) return false;
    const dialects = rawNode.expression.nonportable_dialects;
    const prevCount = asRecords(dialects).length;
    if (irDialects.length <= prevCount) return false;
    const added = irDialects.slice(prevCount).map(
        d => ({dialect: d.dialect, expression: d.expression}));
    if (Array.isArray(dialects)) {
      dialects.push(...added);
    } else {
      rawNode.expression.nonportable_dialects = added;
    }
    return true;
  }
  const dialects = rawNode.expression?.dialects;
  const prevCount = typeof rawNode.expression === 'string' ?
      1 :
      asRecords(dialects).length;
  if (prevCount === 0 || !irDialects || irDialects.length <= prevCount) {
    return false;
  }
  const entries = irDialects.map(
      d => ({dialect: d.dialect, expression: d.expression}));
  if (typeof rawNode.expression === 'string') {
    rawNode.expression = {dialects: entries};
  } else {
    dialects.push(...entries.slice(prevCount));
  }
  return true;
}

/**
 * Writes onto the raw profile `p` each field expression that gained a dialect
 * entry in the translated `irProfile`, and returns whether any did.
 */
function syncProfile(
    p: Record<string, any>, irProfile: ProfileSpec|undefined,
    ossie03 = false): boolean {
  let changed = false;
  for (const pe of asRecords(p.entities)) {
    const irEntity = irProfile?.entities.find(x => x.name === pe.name);
    for (const f of asRecords(pe.fields)) {
      const irField = irEntity?.fields?.find(x => x.name === f.name);
      changed = syncDialects(f, irField?.dialects, ossie03) || changed;
    }
  }
  return changed;
}

/**
 * Returns the content of the profile file `file` with each field expression
 * that gained a dialect entry in the translated `profile`, written as the
 * model file is. A JSON file that changes is written as YAML, and a warning
 * on `doc` names it.
 */
function withDialects(
    {fileName, content}: SerializedFile, profile: ProfileSpec,
    doc: ImportDocument, ossie03 = false): string {
  const {document, text} = parseForUpdate(content);
  const root = plainCopy(documentValue(text, document)) as Record<string, any>;
  const links = linkNodes(root, document.contents);
  if (!syncProfile(root, profile, ossie03)) return content;
  if (text !== content) doc.warnings.push(`Converted '${fileName}' to YAML.`);
  return writeDocument({document, links, text}, root);
}

/**
 * Validates every deployment target on `model` using `targetProblem` so
 * invalid targets fail import with `kcmd push`'s exact message.
 */
function validateDeploymentTargets(
    model: SemanticModel, doc: ImportDocument): void {
  for (const d of model.deployments ?? []) {
    if (targetProblem('', d.target)) {
      doc.errors.push(deploymentTargetError(model, d));
    }
  }
}

/**
 * The profile files of `opts.profileFiles` that import reads beside the input
 * `doc`. Only the Google flavor keeps profiles in files, so import reads every
 * one beside a Google-flavor input and none beside any other. Each step that
 * loads, writes or looks up a profile file takes its files from here.
 */
function profileFilesRead(
    doc: ImportDocument, opts: ImportSemanticModelOptions): SerializedFile[] {
  return FLAVOR_PLACEMENT[flavorOf(doc.inputVersion)].model.profiles ===
          'file' ?
      opts.profileFiles ?? [] :
      [];
}

/**
 * Returns push's first profile-file rule error for the profile files import
 * reads beside `doc` (see `profileFilesRead`), or `undefined`: all profile
 * filenames (`profileNameError`), then strict model-file stem vs. `model.name`,
 * then per-file content rules (`checkProfileFileName`).
 */
function profileFileRuleError(
    doc: ImportDocument, opts: ImportSemanticModelOptions): string|undefined {
  const files = profileFilesRead(doc, opts);
  if (!files.length) return undefined;
  for (const f of files) {
    const badName = profileNameError(
        importProfileFileName(doc, f.fileName), parseProfileName(f.fileName));
    if (badName) return badName;
  }
  if (doc.strict && opts.fileName !== undefined) {
    const modelFile = opts.fileName.replace(/^.*[/\\]/, '');
    const stem = modelFile.replace(MODEL_INPUT_EXTENSION, '');
    const modelName = doc.model.name;
    if (typeof modelName === 'string' && stem !== modelName) {
      // Keep `doc.profileFileError` set so dialect lookups and unchanged-profile
      // YAML parse errors are skipped when `model.name` itself is invalid.
      const modelProblem = nameProblem('model', modelName, doc.targetVersion);
      if (modelProblem !== undefined) return modelProblem;
      return profileModelMismatchError({
        profileFile: files[0].fileName,
        modelFile,
        declaredName: modelName,
      });
    }
  }
  const seen = new Map<string, string>();
  try {
    for (const f of files) {
      checkProfileFileName(
          importModelFileName(doc, opts),
          importProfileFileName(doc, f.fileName), parseProfileName(f.fileName),
          f.content, seen);
    }
  } catch (err) {
    if (!(err instanceof ProfileFileError)) throw err;
    return err.message;
  }
  return undefined;
}

/**
 * Records push's error for the profile files `profileFiles` beside a vanilla
 * input in `modelFile`, which keeps its profiles in its `GOOGLE` block. Push
 * checks the name of each file first. The message is an error in strict mode
 * and a warning otherwise.
 */
function checkVanillaProfileFiles(
    doc: ImportDocument, profileFiles: SerializedFile[],
    modelFile: string): void {
  // Import ignores the profile files beside a file with its model at the
  // root, so it reports none of them.
  if (!keepsBlockProfiles(doc.inputVersion) || doc.rootVersion !== undefined ||
      profileFiles.length === 0) {
    return;
  }
  const badName =
      profileFiles
          .map(pf => profileNameError(pf.fileName, parseProfileName(pf.fileName)))
          .find(e => e !== undefined);
  doc.warnOrError(
      badName ??
      vanillaSiblingError(
          profileFiles[0].fileName, modelFile, doc.inputVersion));
}

/**
 * Loads each sibling `<model>.profile.<name>.yaml` entry in `profileFiles` via
 * `loadProfileFile` and attaches the resulting `ProfileSpec` list to
 * `model.profiles`. Records in `doc.errors` push's error for the first file
 * that breaks a file rule (see ImportDocument.profileFileError), or each
 * profile's load error labeled with its file.
 */
function attachProfileFiles(
    model: SemanticModel, profileFiles: SerializedFile[],
    doc: ImportDocument): void {
  // Push checks every file's name before it loads any profile, and stops at
  // the first file that breaks a file rule.
  if (doc.profileFileError) {
    doc.errors.push(doc.profileFileError);
    return;
  }
  const profiles: ProfileSpec[] = [];
  for (const pf of profileFiles) {
    try {
      profiles.push(loadProfileFile(pf.content, parseProfileName(pf.fileName)));
    } catch (err) {
      if (!(err instanceof SemanticModelError)) throw err;
      doc.errors.push(`[${pf.fileName}] ${err.message}`);
    }
  }
  if (profiles.length > 0) {
    model.profiles = profiles;
  }
}

/**
 * Verifies that `model` can be converted to the vanilla (`0.2.0.dev0` or
 * `0.3.0.dev0`) version: it must declare no `actions`, no `constraints`, and
 * no `abstract` entities, and every entity must have a `source`, every field
 * an `expression`, and every relationship its join columns (`from_columns`
 * and `to_columns`). Appends every gap to `doc.errors`.
 */
function validateOssieConversion(
    model: SemanticModel, doc: ImportDocument): void {
  const prefix =
      `Cannot convert '${model.name}' to version '${doc.targetVersion}'`;
  const word = entityWord(messageFlavor(doc));

  // 1. Reject actions and constraints, which have no representation in the
  // vanilla version (`0.2.0.dev0` or `0.3.0.dev0`).
  for (const a of model.actions ?? []) {
    doc.errors.push(
        `${prefix}: action '${a.name}' is not supported in version ` +
        `'${doc.targetVersion}'.`);
  }
  for (const c of model.constraints ?? []) {
    doc.errors.push(
        `${prefix}: constraint '${c.name}' is not supported in version ` +
        `'${doc.targetVersion}'.`);
  }

  // 2. Reject abstract entities and require every concrete entity and field to
  // be bound.
  for (const e of model.entities) {
    if (e.abstract) {
      doc.errors.push(
          `${prefix}: ${word} '${e.name}' is 'abstract', which version ` +
          `'${doc.targetVersion}' does not support.`);
      continue;
    }
    if (!e.authoredSource && !e.dataSource) {
      doc.errors.push(`${prefix}: ${word} '${e.name}' has no 'source'.`);
    }
    for (const f of e.fields) {
      if (!isFieldBound(f)) {
        doc.errors.push(
            `${prefix}: field '${e.name}.${f.name}' has no 'expression'.`);
      }
    }
  }

  // 3. Require every relationship to declare its join columns.
  for (const r of model.relationships) {
    if (!r.source.columns.length || !r.destination.columns.length) {
      doc.errors.push(
          `${prefix}: relationship '${r.name}' has no join columns ` +
          `('from_columns' and 'to_columns').`);
    }
  }
}

/**
 * Loads `doc.root` into the `SemanticModel` IR for cross-version conversion,
 * recording any `SemanticModelError` on `doc.errors` in import's words (see
 * messageFlavor).
 */
function loadSemanticModel(doc: ImportDocument): SemanticModel|undefined {
  const opts = {
    bindingOptional: true,
    warnUnacceptedSource: true,
    messageFlavor: messageFlavor(doc),
  };
  try {
    const loaded = isOssie03Version(doc.inputVersion) ?
        loadModels(
            yaml.stringify(doc.root, {aliasDuplicateObjects: false, lineWidth: 0}),
            opts) :
        fromDocument(doc.root, opts);
    return loaded.models[0];
  } catch (err) {
    if (!(err instanceof SemanticModelError)) throw err;
    doc.errors.push(err.message);
    return undefined;
  }
}

/**
 * Phase 4 (Convert): Checks with the `SemanticModel` IR that `doc` converts to
 * its target version (`0.2.0.dev0` <-> `0.2.0.dev0/google` or `0.3.0.dev0` <->
 * `0.3.0.dev0/google`), attaching profile files and checking conversion gaps
 * when targeting vanilla, then edits `doc` into that version with
 * `generateAdaptedFiles`.
 */
async function generateConvertedFiles(
    doc: ImportDocument, opts: ImportSemanticModelOptions,
    sourceDialects?: ReadonlyMap<string, string>): Promise<SerializedFile[]> {
  if (doc.errors.length > 0) return [];
  const model = loadSemanticModel(doc);
  if (!model) return [];
  const profileFiles = profileFilesRead(doc, opts);
  if (flavorOf(doc.targetVersion) === 'ossie') {
    attachProfileFiles(model, profileFiles, doc);
    if (doc.errors.length > 0) return [];
    validateOssieConversion(model, doc);
    if (doc.errors.length > 0) return [];
  }
  return generateAdaptedFiles(doc, !!opts.transpile, profileFiles, sourceDialects);
}

/**
 * The name an import that keeps the flavor writes the profile file
 * `fileName` under: the model's name, then the profile's. A nameless
 * `<file>.profile.yaml` stays nameless, so push reports it.
 */
function writtenProfileFileName(doc: ImportDocument, fileName: string): string {
  const name = parseProfileName(fileName);
  return /\.profile\.ya?ml$/i.test(fileName) && name === '' ?
      `${doc.model.name}.profile.yaml` :
      `${doc.model.name}.profile.${name}.yaml`;
}

/**
 * The file name push's messages give the model file: the input file's name in
 * strict mode, since strict mode writes nothing on an error, and the name of
 * the file the import writes otherwise.
 */
function importModelFileName(
    doc: ImportDocument, opts: ImportSemanticModelOptions): string {
  return (doc.strict ? opts.fileName : undefined) ?? `${doc.model.name}.yaml`;
}

/**
 * The document name push's messages give the model file: its file name (see
 * importModelFileName) without `.yaml`.
 */
function importDocumentName(
    doc: ImportDocument, opts: ImportSemanticModelOptions): string {
  return importModelFileName(doc, opts).replace(MODEL_INPUT_EXTENSION, '');
}

/**
 * The file name push's messages give the profile file `fileName` that import
 * reads beside the input: its own name in strict mode, since strict mode
 * writes nothing on an error, and the name the import writes it under
 * otherwise.
 */
function importProfileFileName(doc: ImportDocument, fileName: string): string {
  return doc.strict ? fileName : writtenProfileFileName(doc, fileName);
}

/**
 * Phase 4 (Adapt): Adapts `doc` in place to its target version
 * (`moveConstructs`, then `adaptToGoogleVersion` or `adaptToOssieVersion`),
 * optionally transpiles expressions via `transpileDocument`, and returns the
 * output files: the model file, then the profile files. An import that keeps
 * the flavor writes `profileFiles` under the model's name. Every value these
 * steps do not change keeps its text.
 */
async function generateAdaptedFiles(
    doc: ImportDocument, transpile: boolean, profileFiles: SerializedFile[] = [],
    sourceDialects?: ReadonlyMap<string, string>): Promise<SerializedFile[]> {
  // 1. Adapt `doc` in place to the target output version (`0.2.0.dev0`,
  // `0.2.0.dev0/google`, `0.3.0.dev0`, or `0.3.0.dev0/google`). Each of
  // `profileFiles` goes under the model's name. A nameless
  // `<file>.profile.yaml` stays nameless, so push reports it.
  const sameFlavor =
      flavorOf(doc.inputVersion) === flavorOf(doc.targetVersion);
  let profiles = sameFlavor ?
      profileFiles.map(pf => ({
        fileName: writtenProfileFileName(doc, pf.fileName),
        content: pf.content,
      })) :
      moveConstructs(doc, profileFiles);
  if (flavorOf(doc.inputVersion) === 'ossie' &&
      flavorOf(doc.targetVersion) === 'google') {
    adaptToGoogleVersion(doc);
  } else if (flavorOf(doc.targetVersion) === 'ossie') {
    adaptToOssieVersion(doc);
  }

  // 2. When `transpile` is enabled and no prior errors occurred, translate
  // 0.3.0 top-level `sql`, vendor, or double-quoted `ANSI_SQL` expressions in
  // the model and matching profiles (BigQuery in 0.2.0dev; BigQuery and
  // Spanner in 0.3.0). Without strict mode, the repair step's metric check
  // then runs on the translated text.
  if (transpile && doc.errors.length === 0) {
    profiles = await transpileDocument(
        doc, profiles, sameFlavor ? profileFiles : profiles, sourceDialects);
    if (!doc.strict) filterMetrics(doc, keepsMetric);
  }

  // 3. Write `doc.root` into the input's text when modified or preserve the
  // text verbatim when unmodified.
  const content = doc.modified ? writeDocument(doc, doc.root) : doc.text;
  return [{fileName: `${doc.model.name}.yaml`, content}, ...profiles];
}

/**
 * Returns the input's text changed to hold `root`. What survives from the
 * input keeps its text, and long SQL stays on one line.
 */
function writeDocument(
    doc: Pick<ImportDocument, 'document'|'links'|'text'>,
    root: Record<string, any>): string {
  // The vanilla flavor lists a model's entities under `datasets:` and the
  // Google flavor under `entities:`. Renaming the key keeps the comments of
  // the list and of every entity in it.
  const is03 = typeof root.version === 'string' && isOssie03Version(root.version);
  const node =
      is03 ? doc.document.contents : doc.document.getIn(['semantic_model', 0]);
  const model = is03 ? root : asRecords(root.semantic_model)[0] ?? {};
  for (const pair of yaml.isMap(node) ? node.items : []) {
    if (!yaml.isScalar(pair.key)) continue;
    const from = String(pair.key.value);
    const to = from === 'datasets' ? 'entities' :
        from === 'entities'        ? 'datasets' :
                                     undefined;
    if (to && to in model && !(from in model)) pair.key.value = to;
  }
  return updateText(doc.text, doc.document, root, doc.links);
}

// Whether `kcmd import --transpile` adds a BigQuery or Spanner text to the
// model file `content` loaded with `options`, or to a field one of its
// profiles or `profileFiles` binds (see transpilesSomething). A file that does
// not load gives none, since push stops on the error first.
function transpilesFile(
    content: string, profileFiles: SerializedFile[],
    options: Parameters<typeof loadModels>[1]): boolean {
  let model: SemanticModel|undefined;
  try {
    model = loadModels(content, options).models[0];
  } catch (err) {
    if (!(err instanceof SemanticModelError)) throw err;
  }
  if (!model) return false;
  const profiles = [
    ...model.profiles ?? [],
    ...readProfileSpecs(profileFiles.map(
        pf => ({name: parseProfileName(pf.fileName), text: pf.content}))),
  ];
  return transpilesSomething(model, profiles, options?.sourceDialects ?? new Map());
}

/**
 * Phase 5 (Post-validation): Validates the output model file with `loadModels`
 * (`warnUnacceptedSource: !doc.strict`), checks deployment targets, and runs
 * push's local checks (`localChecks`) on the model file and each profile it
 * declares, with the source dialects in `load`. It also checks that Knowledge
 * Catalog can store each aspect, and gives push's
 * warnings from the Knowledge Catalog entry builder, the pruning and each
 * graph, and leaves out push's notes.
 */
async function validateOutputDocument(
    files: SerializedFile[], doc: ImportDocument,
    opts: ImportSemanticModelOptions, load: DialectLoad): Promise<void> {
  const [{content}, ...profileFiles] = files;
  // Push's messages name the model document after the input file in strict
  // mode, since strict mode writes nothing on an error, and after the file
  // the import writes otherwise.
  const input = doc.strict ? opts.fileName : undefined;
  const document = importDocumentName(doc, opts);
  // 1. Load the serialized output YAML with `loadModels`
  // (`warnUnacceptedSource: !doc.strict`) to run full schema and semantic
  // validation while turning unaccepted table sources into warnings in
  // non-strict mode, deduplicating warnings already recorded. Step 2 gives
  // push's error for a field its table cannot run, so the load warns about
  // it only on a table of the preferred dialect or one no lookup has read.
  const baseLoad = {
    bindingOptional: true,
    warnUnacceptedSource: !doc.strict,
    fieldTextChecked: true,
    joinKeysChecked: true,
    sourceDialects: load.sourceDialects,
    document,
    messageFlavor: messageFlavor(doc),
  };
  // Whether the model file loads and names only deployment targets in an
  // accepted form. The import stops below on either, and writes nothing.
  const loadsWithTargets = () => {
    try {
      return !loadModels(content, baseLoad).models.some(
          m => (m.deployments ?? []).some(d => targetProblem('', d.target)));
    } catch (err) {
      if (!(err instanceof SemanticModelError)) throw err;
      return false;
    }
  };
  // Whether this third-party import writes its files over its input, asked
  // once and only when a message depends on it. A strict import writes the
  // model its input holds, so the import its advice suggests reads the input.
  let overwrote: Promise<boolean>|undefined;
  const overwrites = () => overwrote ??= (async () => !doc.strict &&
      loadsWithTargets() && !!await opts.overwritesInput?.(files))();
  // Third-party import refuses a file with a GOOGLE block (and any
  // `0.3.0.dev0/google` file), so a command that reads such a file written
  // over the input takes --input first-party.
  const thirdPartyImport = !doc.strict &&
      !((documentHasGoogleBlock(doc.root) ||
         (isOssie03Version(doc.targetVersion) &&
          flavorOf(doc.targetVersion) === 'google')) &&
        await overwrites());
  try {
    const validProfileFiles = doc.profileFileError ? [] : profileFiles;
    const parsedProfiles = readProfileSpecs(validProfileFiles.map(
        pf => ({name: parseProfileName(pf.fileName), text: pf.content})));
    const siblingProfiles = parsedProfiles.length ?
        new Map([[document, parsedProfiles]]) :
        undefined;
    const loadOptions = {...baseLoad, thirdPartyImport, siblingProfiles};
    // The advice to add a BigQuery text names the first error the import it
    // suggests would stop on, so that import runs first when the advice may
    // be given.
    const transpileOutcomes: TranspileOutcomes|undefined =
        opts.transpileOutcome &&
            transpilesFile(content, validProfileFiles, loadOptions) ?
        new Map([[
          document,
          await opts.transpileOutcome(
              files, await overwrites(), !thirdPartyImport),
        ]]) :
        undefined;
    const loaded = loadModels(content, {...loadOptions, transpileOutcomes});
    const hasLoaderSourceWarning =
        loaded.warnings.some(w => LOADER_SOURCE_WARNING.test(w));
    // The load warnings this import adds. Step 2 takes back a 0.3.0 model
    // file's warning that a field has no text its table runs when its checks
    // report that field.
    const added: string[] = [];
    for (const w of loaded.warnings) {
      // The repair step has reported each source the loader warns about.
      if (LOADER_SOURCE_WARNING.test(w)) continue;
      if (!doc.warnings.includes(w) && !doc.errors.includes(w)) {
        doc.warnings.push(w);
        added.push(w);
      }
    }

    // 2. Run push's local checks on the model file and each profile it
    // declares. What push rejects is an error in strict mode and a warning
    // otherwise.
    const model = {name: document, text: content};
    // Where the input holds profile `name`, which the output writes in
    // `written`: its profile file, or the input file's GOOGLE block. Strict
    // mode writes nothing on an error, so its messages name the input file.
    const inputFiles = profileFilesRead(doc, opts);
    const where = (name: string, written: string) => !input ? written :
        inputFiles.find(pf => parseProfileName(pf.fileName) === name)
                ?.fileName ??
            input;
    // Push stops at a profile file that breaks a file rule, then at an action
    // statement YAML reads differently from how it is written, then at a
    // deployment target in no accepted form. validateDeploymentTargets
    // reports such a target as an error in either mode.
    const read: ReturnType<ProfileFiles> = profileFiles.map(f => {
      const name = parseProfileName(f.fileName);
      return {name, text: f.content, fileName: where(name, f.fileName)};
    });
    if (doc.profileFileError) doc.warnOrError(doc.profileFileError);
    const profiles = doc.profileFileError ? undefined : read;
    const base = {document: model.name, model: loaded.models[0]};
    const withFiles = profiles && withProfileFiles(base, () => profiles);
    // Push then refuses an action statement YAML reads differently from how
    // it is written, in the model file and in each profile file, before it
    // checks the deployment targets.
    const changed = !withFiles || 'errors' in withFiles || doc.errors.length ?
        [] :
        yamlChangedStatementErrors(base, content, () => profiles!, load);
    for (const error of changed) doc.warnOrError(error);
    if (!doc.errors.length) {
      for (const m of loaded.models) validateDeploymentTargets(m, doc);
    }
    if (!profiles || !withFiles) return;
    const declaredBy = () => declaredProfiles(model, profiles).map(
        p => 'spec' in p ? {...p, label: where(p.name, model.name)} : p);
    // Push stops at a source its loader rejects. Import still reports each
    // profile's problems, its sources among them, and 0.3.0 join-key coverage
    // warnings that baseLoad deferred to localChecks.
    if (hasLoaderSourceWarning) {
      for (const w of joinKeyLoadWarnings(loaded.models[0], document)) {
        if (!doc.warnings.includes(w) && !doc.errors.includes(w)) {
          doc.warnings.push(w);
        }
      }
      // Whether a deployment uses a profile reads only the profile it names,
      // so a deployment target in no accepted form does not change it.
      const deployedByDoc =
          new Map([[model.name, loaded.models[0].deployments ?? []]]);
      for (const {error} of namedProfileErrors(
               [model], new Map([[model.name, loaded.models[0]]]),
               () => profiles, declaredBy, doc.warnings,
               {...load, transpileOutcomes, siblingProfiles,
                messageFlavor: baseLoad.messageFlavor},
               // validateInlineDialects does not run here, so no profile
               // leaves a field to its report.
               deployedByDoc, undefined, missingTextRecord())) {
        doc.warnOrError(error);
      }
      return;
    }
    if (doc.errors.length || changed.length) return;
    const own = loaded.warnings.map(w => `[${model.name}] ${w}`);
    // Push prints each warning once, after the load's. Each is a warning in
    // either mode.
    const warn = (w: string) => {
      if (!own.includes(w) && !doc.warnings.includes(w)) doc.warnings.push(w);
    };
    const missingText = missingTextRecord();
    const checked = 'errors' in withFiles ? withFiles : await localChecks(
        {
          docs: [model],
          loaded: {models: [base], warnings: own},
          models: [withFiles],
          profileDocs: () => profiles,
          declaredBy,
          missingText,
          // A profile's warnings come from a second load of the model file,
          // which names the same import command as the first.
          load: {
            ...load,
            thirdPartyImport,
            transpileOutcomes,
            siblingProfiles,
            messageFlavor: baseLoad.messageFlavor,
          },
        },
        warn);
    // The model file's load warning that a field has no text its table runs
    // goes when validateInlineDialects reported that field in this run.
    const kept = filterReportedInlineNoTextWarnings(
        added, missingText.inline, model.name);
    for (const w of added) {
      if (!kept.includes(w)) doc.warnings.splice(doc.warnings.indexOf(w), 1);
    }
    // Push prints each error once.
    const errors = 'errors' in checked ? checked.errors : [];
    for (const error of new Set(errors.map(e => e.error))) {
      doc.warnOrError(error);
    }
    if ('errors' in checked || 'errors' in withFiles) return;
    // Push next builds the Knowledge Catalog entries and prints the builder's
    // warnings, and checks that Knowledge Catalog can store each aspect. The
    // entry group does not change an aspect's size.
    const catalog = checkCatalogAspects([withFiles], {
      project: 'p', location: 'l', entryGroup: 'g',
      systemTypeProject: process.env.KC_TYPE_PROJECT,
    });
    for (const w of catalog.warnings) warn(w);
    if (catalog.error) {
      doc.warnOrError(catalog.error);
      return;
    }
    // Push then warns about what pruning leaves out of each deployment, and
    // about what each graph leaves out. Import leaves out push's notes.
    for (const line of checked.plans.flatMap(pruningLines)) {
      if (line.startsWith('Warning: ')) warn(line.slice('Warning: '.length));
    }
    for (const {generated} of checked.plans) {
      for (const w of generated?.warnings ?? []) warn(w);
    }
  } catch (err) {
    if (!(err instanceof SemanticModelError)) throw err;
    doc.errors.push(err.message);
  }
}

/**
 * Repairs, converts, optionally transpiles, and validates a semantic model YAML
 * document, returning the normalized output file(s) along with any warnings or
 * errors.
 */
export async function importSemanticModelYaml(
    rawYaml: string,
    opts: ImportSemanticModelOptions = {}): Promise<ImportSemanticModelResult> {
  // 1. Initialize the SQL parser and parse/pre-validate the input document,
  // and report any profile file beside a vanilla input as push does.
  await loadSqlEngine();
  const doc = parseImportDocument(rawYaml, opts);
  if (typeof doc === 'string') {
    return {ok: false, files: [], warnings: [], errors: [doc]};
  }
  // A third-party import that stops on a name writes nothing, so it reports
  // no edit but the hyphens it gave the model name, which the errors use.
  if (!doc.strict && doc.errors.length) {
    return {
      ok: false,
      files: [],
      warnings: doc.hyphenation ? [doc.hyphenation] : [],
      errors: doc.errors,
    };
  }
  checkVanillaProfileFiles(
      doc, opts.profileFiles ?? [], opts.fileName ?? `${doc.model.name}.yaml`);

  // 2. Read the `--source-prefix` entry group, if needed, and run third-party
  // repairs (which record errors in `strict` mode) and read the source
  // dialects.
  const listError = await listEntryTables(doc);
  if (listError) {
    return {
      ok: false,
      files: [],
      warnings: doc.warnings,
      errors: [...doc.errors, listError],
    };
  }
  const load = {
    ...await repairDocument(doc, opts),
    ...opts.readWithoutDialect ? {readWithoutDialect: true} : {},
  };

  // 3. Generate the converted or adapted output file(s). A conversion to
  // `0.2.0.dev0` writes the sibling profile files inside the model file, and
  // a Google-flavor import of a Google-flavor model writes them beside it.
  const shouldConvert =
      flavorOf(doc.inputVersion) !== flavorOf(doc.targetVersion) && doc.strict;
  const profileFiles = profileFilesRead(doc, opts);
  const files = shouldConvert ?
      await generateConvertedFiles(doc, opts, load.sourceDialects) :
      await generateAdaptedFiles(
          doc, !!opts.transpile, profileFiles, load.sourceDialects);

  // 4. Check that each profile file the import writes parses, validate the
  // output files, and return the result.
  for (const [i, f] of files.slice(1).entries()) {
    const [problem] = yaml.parseDocument(f.content, YAML_OPTIONS).errors;
    if (!problem) continue;
    // A file import passes through unchanged is the input's own file.
    const input = profileFiles[i];
    const unchanged = input?.content === f.content;
    if (unchanged && doc.strict && doc.profileFileError) continue;
    doc.errors.push(
        unchanged ?
            profileParseError(
                input.fileName, yamlErrorMessage(problem, f.content)) :
            `the import writes '${f.fileName}', which does not parse: ${
                yamlErrorMessage(problem, f.content)}`);
  }
  if (files.length > 0 && doc.errors.length === 0) {
    await validateOutputDocument(files, doc, opts, load);
  }
  // An import that stops writes no file, so it removes no schema line.
  if (doc.schemaLine !== undefined && doc.errors.length === 0) {
    doc.warnings.unshift(
        `Removed the editor schema line '${doc.schemaLine}', which names the ` +
        `input file's schema.`);
  }
  return {
    ok: doc.errors.length === 0,
    files: doc.errors.length === 0 ? files : [],
    warnings: doc.warnings,
    errors: doc.errors,
  };
}
