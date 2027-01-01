// Imports a third-party (or first-party) semantic model YAML document into a
// valid kcmd semantic model document.

import * as yaml from 'yaml';

import {checkProfileFileName, ProfileFileError, profileModelMismatchError, profileNameError, profileParseError, vanillaSiblingError} from '../layouts/semantic-model';
import {keyText} from './block_data';
import {checkCatalogAspects} from './deploy_knowledge_catalog';
import {deploymentTargetError, targetProblem} from './deployment_target';
import {emptyArgFilterMessage} from './expression_checks';
import {ALLOWED_DIALECTS, isFieldBound, normalizeDataType, OSSIE_0_3_VERSION, OSSIE_SQL, ProfileSpec, SemanticModel, SqlDialect} from './ir';
import {bareNameParts, bareNameSegments, blockDataError, ConstructPlacement, dialectLookupKey, dottedPartProblem, entityWord, fillForm, FLAVOR_PLACEMENT, flavorOf, FormatVersion, GOOGLE_VENDOR, googleVersionOf, hasGoogleBlock, hasUnquotedWhitespace, isAcceptedSource, isBareTableSource, isGoogleCloudForm, isGoogleVendor, isImportVersion, isRecord, joinKeyLoadWarnings, keepsBlockProfiles, listed, loadModels, looksLikeResourceOrEntry, metricTableEntities, modelAiContexts, NO_SPACE, noSqlReason, oldSourceForm, parseSource, SemanticModelError, SOURCE_NAMES, systemEntrySourceProblem, TABLE_FORMS, tableSourceProblem, THIRD_PARTY_SOURCE, writtenVersion} from './loader';
import {isRegularOssieIdentifier, lowerAscii, MAX_ENTRY_DESCRIPTION, NameKind, NameLookup, nameProblem, overlongFileNameError, unquoteOssieIdentifier, upperAscii} from './names';
import {SerializedFile} from './osi_converter';
import {sentence} from './parameters';
import {declaredProfiles, DialectLoad, filterReportedInlineNoTextWarnings, loadProfileFile, missingTextRecord, namedProfileErrors, plainCopy, ProfileFiles, profileTranspileTargets, readerMessage, readProfileSpecs, resolveKeyOrJoinField, sourcesDialect, transpilesSomething, TranspileOutcomes} from './resolve_profiles';
import {dialectErrors, SourceDialects, sourcesToLookUp, tableFqnParts} from './source_dialect';
import {columnsForSource} from './sql_expr_utils';
import {EntityMetricsIndex, entityMetricsIndex, loadSqlEngine, OssieAggregateFilter, ossieMetricSql, validateOssieSql} from './sql_parser';
import {hasDoubleQuotedColumn, spannerTranslation, transpileModel} from './transpile';
import {localChecks, pruningLines, withProfileFiles, yamlChangedStatementErrors} from './validate';
import {documentValue, YAML_OPTIONS, yamlErrorMessage} from './yaml_options';
import {linkNodes, parseForUpdate, updateText} from './yaml_update';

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
  /** When true, adds `BIGQUERY` translations, and `SPANNER` translations from `sql`. */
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
   * The `--out` path passed to `kcmd import`, preserved in `--transpile`
   * advice commands so re-running the advised command writes to the same path.
   */
  out?: string;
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
  /** Semantic model object (the document root). */
  model: Record<string, any>;
  /** Dataset/entity objects in `model`. */
  datasets: Record<string, any>[];
  /** Relationship objects in `model`. */
  relationships: Record<string, any>[];
  /** Metric objects in `model`. */
  metrics: Record<string, any>[];
  /** Input document format version (`'0.3.0.dev0'` or `'0.3.0.dev0/google'`). */
  inputVersion: FormatVersion;
  /** Target output format version (`'0.3.0.dev0'` or `'0.3.0.dev0/google'`). */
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
  /** The editor schema line import removes, which it reports when it writes. */
  schemaLine?: string;
  /** The line that reports the hyphens import gave the model name, if any. */
  hyphenation?: string;
  /** Whether strict mode (`--input first-party`) is active. */
  strict: boolean;
  /**
   * Datasets whose `source` had outer whitespace under strict mode, so import
   * left `source` untrimmed and skipped prefix/entry-group completion and
   * dialect lookups.
   */
  paddedStrictDatasets: Set<Record<string, any>>;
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
  /**
   * Bare-source warnings emitted during repair, so validateOutputDocument can
   * add `--input first-party` when an in-place import overwrites the input
   * with a first-party file.
   */
  bareSourceWarnings?: Array<{oldMsg: string; ctx: string; source: string}>;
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
function sourceWarning(
    ctx: string, source: string, prefix?: ParsedSourcePrefix,
    firstParty = false): string {
  const problem = oldSourceForm(source) ?? systemEntrySourceProblem(source);
  if (problem !== undefined) {
    return `${ctx}: source '${source}' is ${problem}. 'kcmd push' rejects ` +
        `the file until it is repointed.`;
  }
  const kinds = prefixKinds(prefix);
  const bare = isBareTableSource(source);
  const rerun = bare && completes(source, kinds);
  const quoted = kinds.some(k => {
    const parts = prefixSegments(source, k.form);
    return !parts.length || parts.some(p => /[`"]/.test(p));
  });
  // Only the table's own name, the last part, may hold a space, and not at
  // its end. No part may hold any other whitespace.
  const segments = bareNameSegments(source, true);
  const spaced = segments.slice(0, -1).some(s => /\s/.test(s)) ||
      /[^\S ]|\s$/.test(segments.at(-1) ?? '');
  const cannot = hasUnquotedWhitespace(source) ? NO_SPACE :
      !bare || rerun                           ? undefined :
      spaced                                   ? NO_SPACE :
      quoted                                   ? NO_QUOTE :
                                                 undefined;
  // Dotted-part diagnostics name a service, so run them only when prefix names one.
  const dotted = !prefix || !bare || rerun || cannot ?
      undefined :
      kinds.map(k => ({
             form: k.form,
             why: dottedPartProblem(prefixSegments(source, k.form), k.form),
           }))
          .find(d => d.why);
  const rerunFlags = `${firstParty ? "'--input first-party' and " : ''}${
      prefix ? 'a different ' : ''}'--source-prefix'`;
  return `${ctx}: source '${source}' is not a valid GCP resource name` +
      (cannot ? `, and ${cannot}. ` :
           dotted ? `; ${dotted.why}. Write the table's GCP resource name ` +
                   `instead, such as '${dotted.form}'. ` :
                    '; ') +
      `'kcmd push' rejects the file until it is repointed` +
      (rerun ? `, or until 'kcmd import' runs again with ${rerunFlags}.` :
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

// Normalizes a dialect name for lookup with ASCII case-folding.
function dialectKey(dialect: string): string {
  return upperAscii(dialect.trim());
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
  const key = source && dialectLookupKey(source);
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
  const datasets = [...asRecords(doc.datasets), ...asRecords(doc.entities)];
  const nodes = [
    doc,
    ...datasets,
    ...asRecords(doc.relationships),
    ...asRecords(doc.metrics),
    ...datasets.flatMap(ds => [
      ...asRecords(ds.fields),
      ...asRecords(ds.metrics),
    ]),
  ];
  return nodes.some(n => hasGoogleBlock(asRecords(n.nonportable_extensions)));
}

/**
 * Returns why third-party import stops on a `GOOGLE` extension block in `doc`,
 * or undefined when there is none. A block on a field or dataset-scoped metric
 * is never accepted in any file, so import reports a plain removal error
 * instead of suggesting `--input first-party`.
 */
function googleBlockError(doc: Record<string, any>): string|undefined {
  for (const ds of [...asRecords(doc.datasets), ...asRecords(doc.entities)]) {
    for (const [items, kind, noun] of [
           [ds.fields, 'a field', 'field'],
           [ds.metrics, 'a dataset-scoped metric', 'metric'],
         ] as const) {
      for (const item of asRecords(items)) {
        if (!hasGoogleBlock(asRecords(item.nonportable_extensions))) continue;
        const label = typeof ds.name === 'string' &&
                typeof item.name === 'string' ?
            `${noun} '${ds.name}.${item.name}': ` :
            '';
        return `${label}${label ? 'a' : 'A'} '${GOOGLE_VENDOR}' ` +
            `nonportable_extensions block is not accepted on ${kind}; ` +
            `remove it.`;
      }
    }
  }
  return documentHasGoogleBlock(doc) ?
      `Document contains a '${GOOGLE_VENDOR}' nonportable_extensions block ` +
          `(written for kcmd); use '--input first-party' to convert a ` +
          `first-party model.` :
      undefined;
}

// The editor schema line, which names the schema of the file's version.
const SCHEMA_LINE =
    /^[ \t]*#[ \t]*yaml-language-server:[ \t]*\$schema=.*(?:\r?\n|$)/m;

/**
 * Returns an error when `doc` is a supported 0.3.0 file that still uses a
 * `semantic_model` list, or undefined otherwise.
 */
function ossieFileError(doc: unknown): string|undefined {
  if (isRecord(doc) && typeof doc.version === 'string' &&
      'semantic_model' in doc && isImportVersion(doc.version)) {
    return `Document is a '${doc.version}' file with a ` +
        `'semantic_model' list; such a file holds its model at the document ` +
        `root. Move the model's keys to the root in place of 'semantic_model'.`;
  }
  return undefined;
}

/**
 * Rewrites each relationship's `from` and `to` to the declared spelling of the
 * dataset it names using Ossie's Unicode regular-identifier case-normal form
 * and upper-case quoted rules, and reports each rewrite.
 */
function repairRelationshipEndpoints(doc: ImportDocument): void {
  const word = entityWord(messageFlavor(doc));
  const names = new NameLookup(
      doc.datasets.map(ds => ds.name)
          .filter((n): n is string => typeof n === 'string'));
  for (const r of doc.relationships) {
    for (const key of ['from', 'to'] as const) {
      const written = r[key];
      const target = typeof written === 'string' ?
          resolveKeyOrJoinField(written, names, true) :
          undefined;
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

/** Moves non-standard `ai_context` sibling keys into `ai_context.custom`. */
function adaptAiContext(ai: Record<string, unknown>): void {
  const customKeys =
      Object.keys(ai).filter(k => !STANDARD_AI_CONTEXT_KEYS.has(k));
  if (!customKeys.length) return;
  const custom: Record<string, unknown> = {};
  for (const k of customKeys) {
    Object.defineProperty(custom, k, {
      value: ai[k],
      enumerable: true,
      writable: true,
      configurable: true,
    });
    delete ai[k];
  }
  ai.custom = custom;
}

/**
 * The load's error for `raw`, the text of a 0.3.0 file, when the data of one
 * of its extension blocks is refused (see blockDataError). Import checks
 * block data in the file as written so non-decimal YAML numbers and precision
 * checks match `loadModels` verbatim. When `strict` is true,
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
  const problem = typeof version === 'string' && isImportVersion(version) ?
      blockDataError(value, entityWord(version), document) :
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
 * Phase 1 (Parse): Parses raw YAML, verifies the top-level document envelope,
 * validates `opts.sourcePrefix` when present, refuses a `GOOGLE` block or a
 * `0.3.0.dev0/google` document unless `strict` is set, constructs the mutable
 * `ImportDocument` (or returns a fatal error string), and validates object
 * names (see validateInputDocument).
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

  // 1b. Refuse a 0.3.0 file that still wraps its model in `semantic_model`.
  // Remove a leading editor schema line when the import writes another version.
  const ossieError = ossieFileError(parsedDoc);
  if (ossieError) return ossieError;
  const written = isRecord(parsedDoc) ? parsedDoc.version : undefined;
  // The version import writes, when --flavor names it.
  const outputVersion =
      opts.flavor === undefined ? undefined : writtenVersion(opts.flavor);
  const removesSchemaLine = typeof written === 'string' &&
      isImportVersion(written) && outputVersion !== undefined &&
      written !== outputVersion;
  const schemaLine = removesSchemaLine ?
      SCHEMA_LINE.exec(text.slice(0, document.contents?.range?.[0] ?? 0)) :
      null;
  if (schemaLine) {
    ({document, text} = parseForUpdate(
         text.slice(0, schemaLine.index) +
         text.slice(schemaLine.index + schemaLine[0].length)));
    parsedDoc = document.toJS();
  }

  // 2. Verify the top-level document envelope (`version` is a recognized format
  // version and a vanilla document holds `datasets` or `entities`). If
  // malformed, delegate to `loadModels` so the caller receives the loader's
  // canonical error.
  const validVersion = isRecord(parsedDoc) &&
      typeof parsedDoc.version === 'string' &&
      isImportVersion(parsedDoc.version);
  const noModel = validVersion && parsedDoc.version === OSSIE_0_3_VERSION &&
      !('datasets' in parsedDoc) && !('entities' in parsedDoc);
  if (!validVersion || noModel) {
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
  const modelName = parsedDoc.name;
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
  // `0.3.0.dev0/google` model or one with a `GOOGLE` block.
  const strict = !!opts.strict;
  if (!strict) {
    if (flavorOf(parsedDoc.version) === 'google') {
      return `Document is a '${parsedDoc.version}' model (written for kcmd); ` +
          `use '--input first-party' to import a first-party model.`;
    }
    const blockErr = googleBlockError(parsedDoc as Record<string, any>);
    if (blockErr) return blockErr;
  }
  // Block data is checked in the file as written so non-decimal YAML numbers
  // and precision checks match push verbatim, and import writes nothing on
  // refusal.
  const blockError = rawBlockDataError(rawYaml, strict);
  if (blockError !== undefined) return blockError;

  // 5. Deep-copy `parsedDoc` via `plainCopy` to decouple shared YAML anchor /
  // alias references before in-place mutations, and assemble `ImportDocument`.
  const root = plainCopy(parsedDoc) as Record<string, any>;
  const model = root;
  const links = linkNodes(root, document.contents);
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
    schemaLine: schemaLine?.[0].trim(),
    strict,
    paddedStrictDatasets: new Set(),
    modified: false,
    warnings,
    errors,
    warnOrError: (msg: string) => (strict ? errors : warnings).push(msg),
    repair: (done: string, needed: string) =>
        strict ? errors.push(needed) : warnings.push(done),
  };
  if (!strict) hyphenateModelName(doc);
  validateInputDocument(doc);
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
 * Returns the `data` mapping of each `GOOGLE` block among `exts`. Data of any
 * other form is left for the loader to report.
 */
function parseGoogleBlocks(exts: unknown): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  for (const b of asRecords(exts)) {
    if (isGoogleVendor(b.vendor_name) && isRecord(b.data)) {
      blocks.push(b.data);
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
    validateRecords('metric', asRecords(ds.metrics), dsScope);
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
  const googleBlocks = parseGoogleBlocks(doc.model.nonportable_extensions);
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
  if (!isBareTableSource(trimmed) || hasUnquotedWhitespace(trimmed)) {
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
  if (!isRecord(ds.source) || doc.strict) {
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
 * any overlapping segments agree. Against an AlloyDB prefix, an unquoted
 * segment is read in lower case, as PostgreSQL reads it. With `ignoreCase`,
 * every segment agrees in any letter case. A quoted name with a dot is one
 * name; under a Spanner prefix, if such a part would be written into the
 * table's name, returns `{spannerDot}` instead, since no Spanner table or
 * schema name holds a dot. Returns `undefined` when `source` cannot be
 * qualified.
 */
function prefixCompletion(
    source: string, prefix: ParsedSourcePrefix,
    ignoreCase = false): {qualified: string}|{spannerDot: string}|undefined {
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
      if (prefix.base.startsWith('spanner.googleapis.com/')) {
        const dot = names.find(p => p.includes('.'));
        if (dot !== undefined) return {spannerDot: dot};
      }
      return {qualified};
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
// prefix tried is built from the parts as that kind reads them. A quoted name
// with a dot is one name, so a Spanner prefix that would write it into the
// table's name does not complete it (see prefixCompletion).
function completes(
    source: string, kinds: typeof SOURCE_PREFIX_PATTERNS): boolean {
  return kinds.some(kind => {
    const parts =
        prefixParts(source, kind.form).map(p => readPart(kind.form, p));
    const prefix = prefixFor(kind, parts);
    const completed = prefix && prefixCompletion(source, prefix, false);
    return completed !== undefined && 'qualified' in completed;
  });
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
          ds => typeof ds.source === 'string' ?
              !(doc.strict && ds.source.trim() !== ds.source) &&
                  sourceParts(ds.source) :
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
  if (!isRecord(obj.expression) ||
      !Array.isArray(obj.expression.nonportable_dialects) ||
      obj.expression.nonportable_dialects.length === 0) {
    return 'ok';
  }
  const kept: unknown[] = [];
  for (const entry of obj.expression.nonportable_dialects) {
    if (!isRecord(entry) || typeof entry.dialect !== 'string') {
      kept.push(entry);
      continue;
    }
    const upper = dialectKey(entry.dialect);
    if (DIALECT_ALIASES[upper]) {
      kept.push(entry);
      continue;
    }
    if (upper === OSSIE_SQL) {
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
    const mapped =
        ALLOWED_DIALECT_SET.has(upper) ? (upper as SqlDialect) : undefined;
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
  if (kept.length === 0 &&
      Object.entries(obj.expression)
          .some(([k, v]) => k !== 'nonportable_dialects' && v !== undefined)) {
    delete obj.expression.nonportable_dialects;
    return 'ok';
  }
  if (kept.length !== obj.expression.nonportable_dialects.length) {
    obj.expression.nonportable_dialects = kept;
  }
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
    tables: ReadonlyArray<string|null|undefined>,
    skipOwnAliases = false): void {
  if (!isRecord(obj.expression) ||
      !Array.isArray(obj.expression.nonportable_dialects)) {
    return;
  }
  const entries = asRecords(obj.expression.nonportable_dialects);
  entries.forEach((entry, i) => {
    const alias = typeof entry.dialect === 'string' ?
        DIALECT_ALIASES[dialectKey(entry.dialect)] :
        undefined;
    if (!alias) return;
    const [usual, own] = alias;
    if (own && skipOwnAliases) return;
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
        ...parseGoogleBlocks(mt.nonportable_extensions).map(b => b.entity),
      ].find((a): a is string => typeof a === 'string');
  const dialects =
      asRecords(mt.expression?.nonportable_dialects)
          .filter(
              e => typeof e.dialect === 'string' &&
                  typeof e.expression === 'string')
          .map(
              e => ({
                dialect:
                    DIALECT_ALIASES[dialectKey(e.dialect)]?.[0] ?? e.dialect,
                expression: e.expression,
              }));
  const sql =
      typeof mt.expression?.sql === 'string' ? mt.expression.sql : undefined;
  const names = doc.datasets.map(ds => ds.name)
                    .filter((n): n is string => typeof n === 'string');
  const run = metricTableEntities(
      {name: String(mt.name), authoredEntity: anchor, sql, dialects}, names,
      undefined, doc.impliedDialect, doc.inputVersion);
  return doc.datasets.filter(ds => run.includes(ds.name));
}

/**
 * Returns why an unanchored metric `mt` is rejected by push's
 * `validateExpressionReferences` (`'reaches no declared entity'` or the first
 * aggregate `FILTER` whose arguments read no entity), or `undefined` when
 * anchored or valid. When `translatesLater` is true, `--transpile` translates
 * the model after this check, and a metric whose `ANSI_SQL` text double-quotes
 * a name is left for the checks after translation. The reason calls an entity
 * what a model of `version` calls it.
 */
function unanchoredMetricProblem(
    mt: Record<string, any>,
    impliedDialect: string|null|undefined, translatesLater: boolean,
    version: FormatVersion,
    entityMetrics: EntityMetricsIndex): string|OssieAggregateFilter|undefined {
  // 1. Skip metrics that already declare an `entity` anchor natively or inside
  // a `GOOGLE` extension block.
  if (mt.entity !== undefined ||
      hasGoogleBlock(asRecords(mt.nonportable_extensions))) {
    return undefined;
  }

  // 2. Collect all SQL dialect expressions on the metric; if none are present
  // or any entry holds no SQL (or an invalid expression shape, dialect, or
  // `sql` text), leave the metric for `loadModels` to diagnose.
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
               !ALLOWED_DIALECT_SET.has(d.dialect) ||
               typeof d.expression !== 'string') ||
       new Set(npd.map(d => d.dialect)).size !== npd.length)) {
    return undefined;
  }
  const sources: Array<{text: string; dialect: string}> = [
    ...(typeof mt.expression.sql === 'string' ?
            [{text: mt.expression.sql, dialect: OSSIE_SQL}] :
            []),
    ...asRecords(npd).map(d => ({text: d.expression, dialect: d.dialect})),
  ];
  if (!sources.length ||
      sources.some(s => noSqlReason(s.text, s.dialect) !== undefined) ||
      (typeof mt.expression.sql === 'string' &&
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
    if (s.dialect === OSSIE_SQL) {
      const res = ossieMetricSql(s.text, entityMetrics);
      if (res && (res.aggRefs.length > 0 || res.invalidAggCalls.length > 0)) {
        hasAggCalls = true;
      }
      if (res && res.invalidAggCalls.length > 0) hasInvalidAgg = true;
      return {
        cols: res?.columns,
        long: res?.long ?? [],
        filterCalls: res?.filterCalls ?? [],
      };
    }
    return {
      cols: columnsForSource(s.text, s.dialect, impliedDialect),
      long: [] as string[],
      filterCalls: [] as OssieAggregateFilter[],
    };
  });
  // Leave invalid AGG calls and 3+-part paths for push checks to report directly.
  if (hasInvalidAgg || parsed.some(p => p.long.length > 0)) return undefined;
  const allColumns = parsed.flatMap(p => p.cols ?? []);

  // 3. Flag the unanchored metric when its parsed expressions reference zero
  // columns (for example, `COUNT(*)`) or use an aggregate `FILTER` whose
  // arguments read no entity (for example, `COUNT(*) FILTER (WHERE ...)`).
  if (parsed.every(p => p.cols !== undefined) && allColumns.length === 0 &&
      !hasAggCalls) {
    return `reaches no declared ${entityWord(version)}`;
  }
  return parsed.flatMap(p => p.filterCalls)
      .find(fc => fc.argEntities.length === 0);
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
 * `fields` and its dataset-scoped `metrics`.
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
  if (isRecord(ds.source) && !doc.strict) {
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
    const isQuery =
        hasUnquotedWhitespace(trimmed) && !looksLikeResourceOrEntry(trimmed);
    const paddedStrict = doc.strict && trimmed !== ds.source && !isQuery;
    if (paddedStrict) doc.paddedStrictDatasets.add(ds);
    // Push rejects whitespace around a source. A query is reported below.
    if (trimmed !== ds.source && !isQuery) {
      doc.repair(
          `${dsLabel}: removed the whitespace around source '${trimmed}'.`,
          `${dsLabel}: remove the whitespace around source '${trimmed}'.`);
      if (!doc.strict) {
        ds.source = trimmed;
        doc.modified = true;
      }
    }
    const exact = doc.sourcePrefix ?
        prefixCompletion(trimmed, doc.sourcePrefix, false) :
        undefined;
    const qualified =
        exact && 'qualified' in exact ? exact.qualified : undefined;
    const fold = !exact && doc.sourcePrefix ?
        prefixCompletion(trimmed, doc.sourcePrefix, true) :
        undefined;
    const parts = !paddedStrict && doc.entryTables ? sourceParts(trimmed) : undefined;
    // A 0.3.0 file reads a quoted name with a dot as one name, as it reads a
    // part of a table source (Ossie #704). No Spanner table or schema name
    // holds a dot, so under a Spanner prefix such a name in the table's place
    // names no table, though the prefix would write it as '<schema>.<table>'.
    const spannerDot = exact && 'spannerDot' in exact ? exact.spannerDot :
        fold && 'spannerDot' in fold                  ? fold.spannerDot :
                                                        undefined;
    if (isQuery) {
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
      if (!paddedStrict) {
        // The author asked for this rewrite with --source-prefix, so it is a
        // warning in strict mode too.
        doc.warnings.push(`${dsLabel}: rewrote ${
            table?.identifier ?? `bare source '${trimmed}'`} to '${qualified}'.`);
        ds.source = qualified;
        doc.modified = true;
      }
    } else if (parts) {
      completeFromEntryGroup(ds, trimmed, parts, doc, table?.identifier);
    } else if (paddedStrict && doc.entryGroup &&
               sourceParts(trimmed) !== undefined) {
      // Strict mode already refused the outer whitespace above and skipped
      // completing against the entry group; skip sourceError so a bare name
      // that the entry group may hold does not also emit a redundant
      // invalid-source error.
    } else if (sourceError(trimmed, dsLabel) !== undefined) {
      // Why a prefix that nearly fits the name cannot complete it.
      const p = doc.sourcePrefix;
      const caseOnly = !!(fold && 'qualified' in fold);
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
      if (why) {
        doc.warnOrError(`${dsLabel}: source '${trimmed}' ${why}`);
      } else {
        const msg = sourceWarning(dsLabel, trimmed, doc.sourcePrefix, doc.strict);
        if (!doc.strict) {
          (doc.bareSourceWarnings ??= []).push(
              {oldMsg: msg, ctx: dsLabel, source: trimmed});
        }
        doc.warnOrError(msg);
      }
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
  // its `fields` and dataset-scoped `metrics`.
  truncateDescription(ds, dsLabel, doc);
  for (const f of asRecords(ds.fields)) {
    repairField(f, String(ds.name ?? ''), doc, abstract);
  }
  if (Array.isArray(ds.metrics)) {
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
 * reaches no entity or uses an aggregate `FILTER` whose arguments read no
 * entity. A vendor label names its dialect by the tables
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
  const metricTables = metricEntities(mt, doc)
      .filter(
          ds => !ds.abstract && typeof ds.source === 'string' && ds.source);
  relabelVendorDialects(
      mt, mtLabel, doc,
      metricTables.map(ds => tableDialect(ds, load)),
      metricTables.some(ds => doc.paddedStrictDatasets.has(ds)));
  if (!keepsMetric(mt, doc, translatesLater)) return false;
  truncateDescription(mt, mtLabel, doc);
  return true;
}

/**
 * Returns `false`, and reports the removal, when metric `mt` is unanchored and
 * its expression reaches no entity or uses an aggregate `FILTER` whose
 * arguments read no entity, so the caller prunes it from `doc.metrics`.
 * `translatesLater` is as for `unanchoredMetricProblem`.
 */
function keepsMetric(
    mt: Record<string, any>, doc: ImportDocument,
    translatesLater = false): boolean {
  const mtLabel = `metric '${mt.name}'`;
  const version = messageFlavor(doc);
  const entityMetrics = entityMetricsIndex(
      doc.datasets
          .filter((ds): ds is Record<string, any>&{name: string} =>
                      typeof ds.name === 'string')
          .map(ds => ({
            name: ds.name,
            metrics: asRecords(ds.metrics).filter(
                (m): m is Record<string, any>&{name: string} =>
                    typeof m.name === 'string'),
          })));
  const problem = unanchoredMetricProblem(
      mt, doc.impliedDialect, translatesLater, version, entityMetrics);
  if (typeof problem === 'string') {
    const vanilla = flavorOf(version) === 'ossie';
    const anchor = vanilla ?
        `'entity' in a ${GOOGLE_VENDOR} nonportable_extensions block on ` +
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
  if (problem) {
    const extended = new Set<string>();
    const abstract = new Set<string>();
    const google = flavorOf(doc.inputVersion) === 'google';
    for (const ds of doc.datasets) {
      if (typeof ds.name !== 'string') continue;
      if (google && ds.abstract === true) abstract.add(ds.name);
      const blocks = parseGoogleBlocks(ds.nonportable_extensions);
      for (const p of [
        ...(Array.isArray(ds.extends) ? ds.extends : []),
        ...blocks.flatMap(b => Array.isArray(b.extends) ? b.extends : []),
      ]) {
        if (typeof p === 'string') extended.add(p);
      }
    }
    const leafEntities = new Set(
        doc.datasets
            .filter((ds): ds is Record<string, any>&{name: string} =>
                typeof ds.name === 'string' && !abstract.has(ds.name) &&
                !extended.has(ds.name))
            .map(ds => ds.name));
    const msg = emptyArgFilterMessage(problem, entityWord(version), leafEntities);
    doc.repair(
        `${mtLabel}: removed unanchored metric; ${msg}`, `${mtLabel}: ${msg}`);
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
 * Phase 3 (Repair): Repairs third-party constructs in-place on `doc` (removing
 * the whitespace around deployment targets, repairing datasets and their
 * fields, pruning unanchored metrics, and truncating descriptions > 2,000
 * chars). Returns the source dialects it reads after repairing the datasets.
 */
async function repairDocument(
    doc: ImportDocument,
    opts: ImportSemanticModelOptions): Promise<DialectLoad> {
  // 1. Cap the model's `description` at 2,000 characters
  // (`MAX_ENTRY_DESCRIPTION`).
  truncateDescription(doc.model, `model '${doc.model.name}'`, doc);
  // Remove the whitespace around each deployment target, which push rejects
  // as it does around a source. A vanilla model's targets sit in a GOOGLE
  // block, which only --input first-party reads. That mode writes nothing on
  // an error, so push's own check reports them.
  for (const d of asRecords(doc.model.deployments)) {
    if (typeof d.target !== 'string' || d.target === d.target.trim()) continue;
    const trimmed = d.target.trim();
    if (!doc.strict) {
      d.target = trimmed;
      doc.modified = true;
    }
    doc.repair(
        `deployment '${d.name}': removed the whitespace around target '${
            trimmed}'.`,
        `deployment '${d.name}': remove the whitespace around target '${
            trimmed}'.`);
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
    const skipOwn = doc.paddedStrictDatasets.has(ds);
    for (const f of asRecords(ds.fields)) {
      relabelVendorDialects(
          f, `field '${ds.name ?? ''}.${f.name}'`, doc, dialect, skipOwn);
    }
    for (const mt of asRecords(ds.metrics)) {
      relabelVendorDialects(
          mt, entityMetricLabel(ds, mt), doc, dialect, skipOwn);
    }
  }
  doc.impliedDialect = sourcesDialect(
      {entities: doc.datasets.map(ds => lookedUpEntity(ds, load))});
  filterMetrics(doc, (mt, d) => repairMetric(mt, d, load, !!opts.transpile));

  // 4. Repair relationship endpoints in third-party files and cap each
  // relationship's `description`. A `GOOGLE` block comes only in strict mode,
  // which writes nothing, so its description is only reported.
  if (!doc.strict) {
    repairRelationshipEndpoints(doc);
  }
  for (const r of doc.relationships) {
    const rLabel = `relationship '${r.name}'`;
    truncateDescription(r, rLabel, doc);
    const blocks = parseGoogleBlocks(r.nonportable_extensions);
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
 * Converts a plain vanilla (`0.3.0.dev0`) document to the Google version
 * (`0.3.0.dev0/google`) by updating `version`, renaming `datasets:` to
 * `entities:`, and moving custom `ai_context` sibling properties under
 * `ai_context.custom`.
 */
function adaptToGoogleVersion(doc: ImportDocument): void {
  setTargetVersion(doc);
  // Move any non-standard sibling keys on `ai_context` objects (at model,
  // entity, field, entity-scoped metric, relationship, or metric scope) under
  // `ai_context.custom`, since the Google flavor uses strict schema validation
  // on `ai_context`.
  for (const {ai} of modelAiContexts(doc.root)) {
    adaptAiContext(ai);
  }
}

/**
 * Adapts `doc` to the vanilla (`0.3.0.dev0`) version: converts a Google file's
 * version, entity list and custom `ai_context` members, and moves plain
 * relationship `description`s into a `GOOGLE` `nonportable_extensions` block.
 * The vanilla flavor rejects relationship `description`, so in a vanilla file
 * that change is a repair and goes through `doc.repair`.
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
             ...asRecords(ds.metrics),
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

  // 1. Relocate any top-level `description` on a relationship into a `GOOGLE`
  // extension block. The vanilla schema does not allow `description` directly
  // on a relationship, but `kcmd` reads and preserves relationship
  // descriptions from a `{vendor_name: 'GOOGLE', data: ...}` extension entry
  // (`FLAVOR_PLACEMENT.ossie.relationship`).
  // A conversion from Google has moved them already (`moveConstructs`).
  for (const r of doc.relationships) {
    if (typeof r.description !== 'string') continue;
    putGoogleBlock(r, {description: r.description});
    delete r.description;
    doc.modified = true;
    // In strict mode nothing is written, so the author edits the input.
    doc.repair(
        `relationship '${r.name}': moved 'description' into a ` +
            `${GOOGLE_VENDOR} nonportable_extensions block for ` +
            `'${doc.targetVersion}'.`,
        `relationship '${r.name}': move 'description' into a ` +
            `${GOOGLE_VENDOR} nonportable_extensions block for ` +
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
 * Removes the `GOOGLE` blocks from `obj.nonportable_extensions`, and removes
 * the list when no block is left in it. Returns the merged `data` mappings.
 */
function takeGoogleBlocks(obj: Record<string, any>): Record<string, unknown> {
  const values =
      Object.assign({}, ...parseGoogleBlocks(obj.nonportable_extensions));
  if (!hasGoogleBlock(asRecords(obj.nonportable_extensions))) return values;
  const kept = obj.nonportable_extensions.filter(
      (b: unknown) => !isRecord(b) || !isGoogleVendor(b.vendor_name));
  if (kept.length) {
    obj.nonportable_extensions = kept;
  } else {
    delete obj.nonportable_extensions;
  }
  return values;
}

/** True for an empty string, list or mapping. */
function isEmpty(value: unknown): boolean {
  return value === '' ||
      ((isRecord(value) || Array.isArray(value)) &&
       Object.keys(value).length === 0);
}

/** Appends a `GOOGLE` block that carries `values` to `obj.nonportable_extensions`. */
function putGoogleBlock(
    obj: Record<string, any>, values: Record<string, unknown>): void {
  if (Object.keys(values).length === 0) return;
  obj.nonportable_extensions = [
    ...(Array.isArray(obj.nonportable_extensions) ? obj.nonportable_extensions :
                                                    []),
    {vendor_name: GOOGLE_VENDOR, data: values},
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
      const block = takeGoogleBlocks(obj);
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
      putGoogleBlock(obj, moved);
    }
  }
  if (flavorOf(doc.targetVersion) === 'google') {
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
 * `BIGQUERY` entries and `SPANNER` entries from `sql`, and writes new dialect
 * entries back onto `doc` and matching `profileFiles` (routing profiles
 * through `profileTranspileTargets` with `sourceDialects`).
 */
async function transpileDocument(
    doc: ImportDocument, profileFiles: SerializedFile[],
    inputFiles = profileFiles,
    sourceDialects?: ReadonlyMap<string, string>): Promise<SerializedFile[]> {
  const loadOpts = {
    bindingOptional: true,
    warnUnacceptedSource: true,
    messageFlavor: messageFlavor(doc),
    sourceDialects,
  };
  let preLoaded: ReturnType<typeof loadModels>;
  try {
    preLoaded = loadModels(
        yaml.stringify(doc.root, {aliasDuplicateObjects: false, lineWidth: 0}),
        loadOpts);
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
    }, {
      profileTargets: (p, model) => {
        const {targets, unread} = profileTranspileTargets(p, model, sourceDialects);
        // Only where a known dialect would add an entry to a field.
        if (unread.length && p.entities.some(pe => pe.fields?.some(
                f => spannerTranslation(f, model.entities.map(e => e.name)) !== undefined))) {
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
    });
    doc.warnings.push(...transpiled.warnings);
    const profile = (name: unknown) =>
        transpiled.model.profiles?.find(p => p.name === name);
    translatedFiles = profileFiles.map((pf, i) => {
      const p = loaded[i] && profile(loaded[i].name);
      const named = {...pf, fileName: inputFiles[i].fileName};
      return p ? {...pf, content: withDialects(named, p, doc)} : pf;
    });
    for (const ds of doc.datasets) {
      const irEntity = transpiled.model.entities.find(e => e.name === ds.name);
      for (const f of asRecords(ds.fields)) {
        syncNode(f, irEntity?.fields.find(x => x.name === f.name)?.dialects);
      }
      for (const mt of asRecords(ds.metrics)) {
        syncNode(mt, irEntity?.metrics?.find(x => x.name === mt.name)?.dialects);
      }
    }
    for (const mt of doc.metrics) {
      syncNode(mt, transpiled.model.metrics.find(x => x.name === mt.name)?.dialects);
    }
    for (const block of asRecords(doc.model.nonportable_extensions)) {
      if (!isGoogleVendor(block.vendor_name) || !isRecord(block.data)) continue;
      for (const p of asRecords(block.data.profiles)) {
        if (syncProfile(p, profile(p.name))) doc.modified = true;
      }
    }
  }
  return translatedFiles;
}

/**
 * Adds to `rawNode.expression.nonportable_dialects` each dialect entry, such
 * as `BIGQUERY`, that `transpileModel` appended to `irDialects`, and returns
 * whether it added any. Existing entries stay as written.
 */
function syncDialects(
    rawNode: Record<string, any>,
    irDialects: Array<{dialect: string; expression: string}>|
    undefined): boolean {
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

/**
 * Writes onto the raw profile `p` each field expression that gained a dialect
 * entry in the translated `irProfile`, and returns whether any did.
 */
function syncProfile(
    p: Record<string, any>, irProfile: ProfileSpec|undefined): boolean {
  let changed = false;
  for (const pe of asRecords(p.entities)) {
    const irEntity = irProfile?.entities.find(x => x.name === pe.name);
    for (const f of asRecords(pe.fields)) {
      const irField = irEntity?.fields?.find(x => x.name === f.name);
      changed = syncDialects(f, irField?.dialects) || changed;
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
    doc: ImportDocument): string {
  const {document, text} = parseForUpdate(content);
  const root = plainCopy(documentValue(text, document)) as Record<string, any>;
  const links = linkNodes(root, document.contents);
  if (!syncProfile(root, profile)) return content;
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
      const overlong =
          overlongFileNameError(modelName, `${modelName}.yaml`, stem) ??
          files.map(f => overlongFileNameError(
                           modelName,
                           `${modelName}.profile.${parseProfileName(f.fileName)}.yaml`,
                           stem))
              .find(Boolean);
      if (overlong !== undefined) return overlong;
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
  if (!keepsBlockProfiles(doc.inputVersion) || profileFiles.length === 0) {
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
 * Verifies that `model` can be converted to the vanilla (`0.3.0.dev0`)
 * version: it must declare no `actions`, no `constraints`, and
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
  // vanilla version (`0.3.0.dev0`).
  for (const a of model.actions ?? []) {
    doc.errors.push(
        `${prefix}: action '${a.name}' is not supported in version ` +
        `'${doc.targetVersion}'.`);
  }
  for (const p of model.profiles ?? []) {
    if (p.actions === undefined) continue;
    if (!p.actions.length) {
      doc.errors.push(
          `${prefix}: profile '${p.name}' sets 'actions', which is not ` +
          `supported in version '${doc.targetVersion}'.`);
      continue;
    }
    for (const a of p.actions) {
      doc.errors.push(
          `${prefix}: profile '${p.name}' action '${a.name}' is not ` +
          `supported in version '${doc.targetVersion}'.`);
    }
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
    const loaded = loadModels(
        yaml.stringify(doc.root, {aliasDuplicateObjects: false, lineWidth: 0}),
        opts);
    return loaded.models[0];
  } catch (err) {
    if (!(err instanceof SemanticModelError)) throw err;
    doc.errors.push(err.message);
    return undefined;
  }
}

/**
 * Phase 4 (Convert): Checks with the `SemanticModel` IR that `doc` converts to
 * its target version (`0.3.0.dev0` or `0.3.0.dev0/google`), attaching profile
 * files and checking conversion gaps when targeting vanilla, then edits `doc`
 * into that version with `generateAdaptedFiles`.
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
  // 1. Adapt `doc` in place to the target output version (`0.3.0.dev0` or
  // `0.3.0.dev0/google`). Each of `profileFiles` goes under the model's name.
  // A nameless `<file>.profile.yaml` stays nameless, so push reports it.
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
  // top-level `sql`, vendor, or double-quoted `ANSI_SQL` expressions in the
  // model and matching profiles (BigQuery and Spanner). Without strict mode,
  // the repair step's metric check then runs on the translated text.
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
  const node = doc.document.contents;
  for (const pair of yaml.isMap(node) ? node.items : []) {
    if (!yaml.isScalar(pair.key)) continue;
    const from = String(pair.key.value);
    const to = from === 'datasets' ? 'entities' :
        from === 'entities'        ? 'datasets' :
                                     undefined;
    if (to && to in root && !(from in root)) pair.key.value = to;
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
  const importPrefix = doc.sourcePrefix?.base ?? doc.entryGroup?.base;
  const importOut = opts.out ? opts.out : undefined;
  const importFlags = importPrefix !== undefined || importOut !== undefined ?
      {
        ...(importPrefix !== undefined ? {sourcePrefix: importPrefix} : {}),
        ...(importOut !== undefined ? {out: importOut} : {}),
      } :
      undefined;
  const baseLoad = {
    bindingOptional: true,
    warnUnacceptedSource: !doc.strict,
    fieldTextChecked: true,
    joinKeysChecked: true,
    sourceDialects: load.sourceDialects,
    document,
    messageFlavor: messageFlavor(doc),
    importFlags,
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
         flavorOf(doc.targetVersion) === 'google') &&
        await overwrites());
  if (!doc.strict && !thirdPartyImport && doc.bareSourceWarnings?.length) {
    for (const entry of doc.bareSourceWarnings) {
      const idx = doc.warnings.indexOf(entry.oldMsg);
      if (idx >= 0) {
        doc.warnings[idx] = sourceWarning(
            entry.ctx, entry.source, doc.sourcePrefix, true);
      }
    }
  }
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
    const own = loaded.warnings.map(w => `[${model.name}] ${w}`);
    // Push prints each warning once, after the load's. Each is a warning in
    // either mode.
    const warn = (w: string) => {
      if (!own.includes(w) && !doc.warnings.includes(w)) doc.warnings.push(w);
    };
    const checkCatalog = (target: typeof base): boolean => {
      const catalog = checkCatalogAspects([target], {
        project: 'p', location: 'l', entryGroup: 'g',
        systemTypeProject: process.env.KC_TYPE_PROJECT,
      });
      for (const w of catalog.warnings) warn(w);
      if (catalog.error) doc.warnOrError(catalog.error);
      return !catalog.error;
    };
    // Push stops at a source its loader rejects. Import still reports each
    // profile's problems, 0.3.0 join-key coverage warnings that baseLoad
    // deferred to localChecks, and Knowledge Catalog aspect checks that do not
    // depend on resolved sources.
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
               {...load, thirdPartyImport, importFlags, transpileOutcomes,
                siblingProfiles, messageFlavor: baseLoad.messageFlavor},
               // validateInlineDialects does not run here, so no profile
               // leaves a field to its report.
               deployedByDoc, undefined, missingTextRecord())) {
        doc.warnOrError(error);
      }
      if (!('errors' in withFiles) && !doc.errors.length && !changed.length) {
        checkCatalog(withFiles);
      }
      return;
    }
    if (doc.errors.length || changed.length) return;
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
            importFlags,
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
    if (!checkCatalog(withFiles)) return;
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
  // `0.3.0.dev0` writes the sibling profile files inside the model file, and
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
