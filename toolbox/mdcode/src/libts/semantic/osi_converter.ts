// OSI (open, AI-first semantics) <-> Semantic Model IR converter.
//
// SCAFFOLD (naming for the end state): this file currently holds only the
// WRITE direction -- IR -> OSI YAML (`serializeModel`). The READ direction
// (OSI YAML -> IR) still lives in `loader.ts` and moves here once PR4 (the
// KC push line) merges, at which point this becomes the full two-way
// converter. Until then, "where is the OSI parser?" -> `loader.ts`.
//
// TODO(#278): fold the OSI READ direction in and drop the scaffold. Once
// #278 merges, move `loadModels` / `fromDocument` / `loadSemanticModels`
// (and their Load* types) out of `loader.ts` into this file, delete
// `loader.ts`, and repoint its importers (`src/tool/commands.ts` and the
// load / validate / bigquery tests). Then this is the sole OSI<->IR codec
// and the SCAFFOLD note above comes out.
//
// Serializing is the inverse of `loader.ts`: `loader` reads authored YAML
// into the IR; this module writes the IR out as a YAML document the loader
// can read back. It is the local-workspace sink for `pull` (Knowledge
// Catalog -> IR -> YAML), the counterpart to how `push` compiles YAML -> IR
// -> a destination.
//
// Fidelity is at the IR level, not byte-for-byte with a hand-authored file. The
// loader keeps every entry in `dialects` and records `stringForm`, and also
// picks a target/canonical `expression` + an `importedExpression` via
// `pickDialect`:
//   * this serializer writes `dialects` back out when present (or short-form
//     bare strings in the Google flavor when `stringForm` is true), and falls
//     back to `expression` and `importedExpression` when `dialects` is absent.
//   * comments and key ordering are not preserved.
// What the loader DOES keep on the IR round-trips here: names, descriptions,
// `ai_context` (instructions / synonyms / examples / custom properties), keys
// and unique keys, data sources, field datatypes (omitting `Opaque`) / labels /
// dimension flags, expressions, relationship join columns, and extension
// blocks. Output follows the flavor of `model.version` through
// `FLAVOR_PLACEMENT`. A model with no version takes the Google flavor. The
// Google flavor writes native extension keys and one
// `<model>.profile.<name>.yaml` sidecar file per profile. The Ossie flavor
// writes strict Ossie keys, encodes `profiles`, `deployments`, `extends`,
// relationship `description`, and metric `authoredEntity` in `GOOGLE`
// extension blocks, and writes no profile files. A 0.3.0 model lists its
// extension blocks under `nonportable_extensions`, each with its `data` as a
// mapping, and a 0.2.0.dev0 model under `custom_extensions`, with JSON text.
//
// An `association` (junction-table) relationship has no open-format syntax (the
// loader cannot produce one), so only its direct foreign-key view (from/to +
// columns) is serialized; the junction detail is dropped with a note.

import {isDeepStrictEqual} from 'node:util';
import * as yaml from 'yaml';
import {stringifyString} from 'yaml/util';

import {Action, ActionParameter, AffectedConcept, AiContext, ALLOWED_DIALECTS, ALLOWED_DIALECTS_0_3, Constraint, CustomExtension, Entity, Executor, Field, isOssie03Version, Metric, ProfileSpec, Relationship, SemanticModel, SqlDialect} from './ir';
import {entityWord, extensionDataProblems, extensionsKey, FLAVOR_PLACEMENT, flavorOf, FormatVersion, isGoogleVendor, isRecord, WrittenData, writtenSource, writtenVersion} from './loader';
import {nameProblem} from './names';
import {declaredConceptFields} from './resolve_inheritance';
import {DEFAULT_PROFILE} from './resolve_profiles';
import {YAML_OPTIONS} from './yaml_options';

// The vendor tag for Google-specific extension blocks on the IR (kept in sync
// with loader.GOOGLE_VENDOR).
const GOOGLE_VENDOR = 'GOOGLE';

// The dialect label for the IR's target/canonical `expression` when `dialects`
// is absent and `stringForm` is not set. BIGQUERY is the loader's default
// target dialect, so labeling the canonical form BIGQUERY makes the loader
// re-pick it exactly on reload.
const CANONICAL_DIALECT = 'BIGQUERY';

// Only dialect labels the loader accepts are ever written out.
const ALLOWED_DIALECT_SET: ReadonlySet<string> = new Set(ALLOWED_DIALECTS);
const ALLOWED_DIALECT_0_3_SET: ReadonlySet<string> =
    new Set(ALLOWED_DIALECTS_0_3);

export interface SerializedFile {
  fileName: string;
  content: string;
}

export interface SerializeFilesResult {
  files: SerializedFile[];
  warnings: string[];
}

export interface SerializeResult {
  yaml: string;
  warnings: string[];
}

export interface SerializeOptions {
  logical?: boolean;
  compactFlow?: boolean;
  /**
   * The column at which a long string is folded onto the next line; 0 keeps
   * every value on one line. Defaults to 80.
   */
  lineWidth?: number;
}

/**
 * Serializes a semantic model and its sidecar profile files. The returned
 * `files` list always starts with `<model.name>.yaml`. In the Google flavor,
 * each entry in `model.profiles` follows as
 * `<model.name>.profile.<profile.name>.yaml`, except that a reserved
 * (`default`), invalid, or case-insensitively repeated name is skipped with a
 * warning. In the Ossie flavor, valid profiles are written into the model's
 * `GOOGLE` extension block and no profile files are emitted.
 */
export function serializeModelFiles(
    model: SemanticModel, opts: SerializeOptions = {}): SerializeFilesResult {
  const warnings: string[] = [];
  const version = formatVersionOf(model);
  const document = modelDocument(model, warnings, opts.logical);
  const files: SerializedFile[] = [
    {fileName: `${model.name}.yaml`, content: render(document, opts)},
  ];

  if (FLAVOR_PLACEMENT[flavorOf(version)].model.profiles === 'file') {
    for (const {name, doc} of profileDocuments(model, version, warnings)) {
      files.push({
        fileName: `${model.name}.profile.${name}.yaml`,
        content: render(doc, opts),
      });
    }
  }

  return {files, warnings: [...new Set(warnings)]};
}

/**
 * Returns the format version to serialize `model` as: `model.version`, or the
 * version kcmd writes for the Google flavor when it is unset.
 */
function formatVersionOf(model: SemanticModel): FormatVersion {
  return model.version ?? writtenVersion('google');
}

// A profile file's top-level mapping, as `profileDocument` writes it and
// `profileSpecOf` reads it.
type ProfileDoc = Record<string, any>;

/**
 * Validates `model.profiles` and returns the serialized `profileDocument`
 * mapping for each valid profile.
 *
 * Reserved (`default`), invalid, and case-insensitively repeated names are
 * skipped with a warning, keeping the first spelling, so the output satisfies
 * the same name rules the profile-file layout and `readBlockProfiles` enforce
 * on load.
 */
function profileDocuments(
    model: SemanticModel, version: FormatVersion, warnings: string[]):
    Array<{name: string; doc: ProfileDoc}> {
  const seen = new Map<string, string>();
  const out: Array<{name: string; doc: ProfileDoc}> = [];
  for (const profile of model.profiles ?? []) {
    const lower = profile.name.toLowerCase();
    if (lower === DEFAULT_PROFILE) {
      warnings.push(
          `model '${model.name}': profile '${profile.name}' uses the name ` +
          `reserved for the model's inline bindings and is not serialized`);
      continue;
    }
    if (nameProblem('profile', profile.name)) {
      warnings.push(
          `model '${model.name}': profile '${profile.name}' is not a valid ` +
          `profile name and is not serialized`);
      continue;
    }
    const first = seen.get(lower);
    if (first !== undefined) {
      // Only a case-only repeat needs the ignoring-case rule explained.
      const repeat = first === profile.name ?
          `profile '${first}' is listed more than once` :
          `profiles '${first}' and '${profile.name}' name the same ` +
              `profile (profile names are unique ignoring case)`;
      warnings.push(
          `model '${model.name}': ${repeat}; only '${first}' is serialized`);
      continue;
    }
    seen.set(lower, profile.name);
    out.push({
      name: profile.name,
      doc: profileDocument(profile, version, warnings),
    });
  }
  return out;
}

/**
 * Serializes a single semantic model to a YAML document string in the open
 * AI-first semantics format. The document contains exactly this one model;
 * `pull` writes one file per model
 * (catalog/EntryGroups/<entryGroup>/<model>.yaml). It is the first file
 * `serializeModelFiles` returns, with the warnings for every file it builds.
 *
 * Warnings flag IR content that has no loadable representation (an association
 * relationship's junction detail, an imported expression in an unknown dialect,
 * dropped `GOOGLE` blocks in the Google flavor, Google-only constructs and
 * missing join columns in the Ossie flavor, or loader-invalid gaps), so the
 * caller can surface the lossy edge.
 *
 * `logical` marks the model as a purely logical one (no physical binding).
 * In the Google flavor it suppresses the missing-source and missing-expression
 * warnings, which a model with no physical binding would otherwise draw. The
 * Ossie flavor requires both, so they are still given. An OWL import sets
 * it, and so does pull, which loses no binding.
 *
 * `compactFlow` renders leaf collections (scalar sequences, all-scalar maps) in
 * flow style so the output matches the compact convention the semantic-model
 * guides author by hand and is byte-for-byte reproducible there. An OWL import
 * sets it; `pull` does not.
 */
export function serializeModel(
    model: SemanticModel, opts: SerializeOptions = {}): SerializeResult {
  const {files, warnings} = serializeModelFiles(model, opts);
  return {yaml: files[0].content, warnings};
}

// Renders one document as YAML. `aliasDuplicateObjects: false` writes an IR
// array that two keys share (an entity's key reused as a relationship's
// `to_columns`, say) out in full at each key, rather than as an `&a1` anchor
// and `*a1` alias, so editing one binding never silently edits another.
// `compat: 'yaml-1.1'` quotes strings that a YAML 1.1 parser (PyYAML,
// ruamel's 1.1 mode) would read as booleans or dates (`'yes'`, `'on'`,
// `'2001-12-14'`), so arbitrary values in extension blocks or `ai_context`
// round-trip across tools.
function render(doc: Record<string, any>, opts: SerializeOptions): string {
  if (opts.compactFlow) return renderCompact(doc);
  const document = new yaml.Document(doc, {
    aliasDuplicateObjects: false,
    compat: 'yaml-1.1',
    customTags: [ONE_LINE_STRING],
  });
  yaml.visit(document, {
    Pair(_, pair, path) {
      // An entity's `source`: the pair sits in an item of `entities` or
      // `datasets`, not in an ai_context member that the author named so.
      const list = path[path.length - 3];
      if (yaml.isScalar(pair.key) && pair.key.value === 'source' &&
          yaml.isScalar(pair.value) && yaml.isPair(list) &&
          yaml.isScalar(list.key) &&
          (list.key.value === 'entities' || list.key.value === 'datasets')) {
        pair.value.format = ONE_LINE;
      }
      // Each statement of a `sql` executor.
      const executor = path[path.length - 2];
      if (yaml.isScalar(pair.key) && pair.key.value === 'statements' &&
          yaml.isSeq(pair.value) && yaml.isPair(executor) &&
          yaml.isScalar(executor.key) && executor.key.value === 'sql') {
        for (const item of pair.value.items) {
          if (yaml.isScalar(item)) item.format = ONE_LINE;
        }
      }
    },
  });
  return document.toString({lineWidth: opts.lineWidth ?? 80});
}

// An entity's `source` and each action statement are never folded onto a
// second line, whatever their length. A table name can hold a space, and push
// refuses a statement when a line YAML joins to the next one holds a SQL
// comment marker.
const ONE_LINE = 'ONE_LINE';
const ONE_LINE_STRING: yaml.ScalarTag = {
  tag: 'tag:yaml.org,2002:str',
  format: ONE_LINE,
  default: true,
  identify: value => typeof value === 'string',
  resolve: value => value,
  // A string written double-quoted, such as one that holds a carriage
  // return, stays on one line too.
  stringify: (item, ctx, onComment, onChompKeep) => stringifyString(
      item as yaml.Scalar, {
        ...ctx,
        actualString: true,
        options: {
          ...ctx.options,
          lineWidth: 0,
          doubleQuotedMinMultiLineLength: Infinity,
        },
      },
      onComment, onChompKeep),
};

// Renders "leaf" collections in flow style so the output matches the compact
// convention the semantic-model guides author by hand: a sequence whose items
// are all scalars (`primary_key: [id]`, `from_columns: [fk]`) and a map whose
// values are all scalars (an inline field `{name, datatype}` or a column-less
// relationship `{name, from, to}`). Nested structures -- a dataset, an
// expression's `dialects`, an `ai_context` -- always stay block.
//
// A leaf collection is inlined ONLY while it stays short: a map or sequence
// whose flow form would exceed FLOW_WIDTH_BUDGET (a field carrying a long
// `description`, say) is left block, so `--compact` never emits an unreadable
// multi-hundred-character line. `lineWidth: 0` disables the wrapper so an
// inlined collection is never broken mid-braces -- the width gate, not the
// wrapper, is what bounds line length. Flow and block parse identically, so
// this only affects layout.
const FLOW_WIDTH_BUDGET = 80;

// The rendered width of a scalar node (its stringified value length); 0 for a
// non-scalar, which never contributes because a collection holding one is not
// inlined in the first place.
function scalarWidth(node: unknown): number {
  return yaml.isScalar(node) ?
      String((node as yaml.Scalar).value ?? '').length :
      0;
}

function renderCompact(document: Record<string, any>): string {
  const doc = new yaml.Document(
      document, {aliasDuplicateObjects: false, compat: 'yaml-1.1'});
  yaml.visit(doc, {
    Seq(_, node) {
      if (!node.items.every(item => yaml.isScalar(item))) return;
      // `[` + each `item, ` + `]`, approximated for the width gate.
      const width =
          node.items.reduce((n, item) => n + scalarWidth(item) + 2, 2);
      if (width <= FLOW_WIDTH_BUDGET) node.flow = true;
    },
    Map(_, node) {
      // The document's own mapping stays block, as a hand-written file has it.
      if (node === doc.contents) return;
      const pairs = node.items as yaml.Pair[];
      if (!pairs.every(pair => yaml.isScalar(pair.value))) return;
      // `{` + each `key: value, ` + `}`, approximated for the width gate.
      const width = pairs.reduce(
          (n, pair) => n + scalarWidth(pair.key) + scalarWidth(pair.value) + 4,
          2);
      if (width <= FLOW_WIDTH_BUDGET) node.flow = true;
    },
  });
  return doc.toString({flowCollectionPadding: false, lineWidth: 0});
}

// Builds the plain document object (version + one model) that yaml.stringify
// renders. Kept separate so tests can assert the structure without parsing
// YAML.
export function modelDocument(
    model: SemanticModel, warnings: string[] = [],
    logical = false): Record<string, any> {
  const version = formatVersionOf(model);
  const body = modelDoc(model, warnings, logical, version);
  return isOssie03Version(version) ? {version, ...body} : {
    version,
    semantic_model: [body],
  };
}

// Builds a sidecar profile document matching the schema `loadProfileFile` in
// `resolve_profiles.ts` reads: a top-level mapping with no `version` or
// `semantic_model` wrapper. Optional lists (`primary_key`, `unique_keys`,
// `fields`, `fields_exclude`, `metrics_exclude`, `actions`) are written
// whenever defined, even when empty, so a ProfileSpec that loadProfileFile read
// comes back the same from this file.
function profileDocument(
    profile: ProfileSpec, version: FormatVersion,
    warnings: string[]): ProfileDoc {
  return compact({
    name: profile.name,
    entities: nonEmpty(profile.entities.map(
        pe => compact({
          name: pe.name,
          source: pe.source,
          primary_key: pe.primaryKey,
          unique_keys: pe.uniqueKeys,
          fields: pe.fields?.map(pf => {
            const where = `profile '${profile.name}': entity '${
                pe.name}': field '${pf.name}'`;
            const expression = expressionDoc(
                pf, version, where, warnings, /* profile= */ true);
            // loadProfileFile rejects an entry with nothing to bind, and
            // (like a model load) any blank SQL text.
            const texts = typeof expression === 'string' ?
                [expression] :
                [
                  ...(expression && 'sql' in expression &&
                              expression.sql !== undefined ?
                          [expression.sql] :
                          []),
                  ...(expression && 'dialects' in expression ?
                          expression.dialects :
                          expression && 'nonportable_dialects' in expression ?
                          expression.nonportable_dialects ?? [] :
                          [])
                      .map(d => d.expression),
                ];
            if (expression === undefined) {
              warnings.push(
                  `${where}: no expression; the profile file will not load ` +
                  `until it is set or the field is listed in ` +
                  `'fields_exclude'.`);
            } else if (texts.some(t => t.trim() === '')) {
              warnings.push(
                  `${where}: expression is blank; the profile file will not ` +
                  `load until its SQL is written.`);
            }
            return compact({name: pf.name, expression});
          }),
          fields_exclude: pe.fieldsExclude,
        }))),
    relationships: nonEmpty(
        profile.relationships.map(pr => compact({
                                    name: pr.name,
                                    from_columns: nonEmpty(pr.fromColumns),
                                    to_columns: nonEmpty(pr.toColumns),
                                  }))),
    metrics_exclude: profile.metricsExclude,
    actions: profile.actions?.map(
        pa => compact({
          name: pa.name,
          executor: pa.executor === null ?
              null :
              (pa.executor ? executorDoc(pa.executor) : undefined),
        })),
  });
}

function modelDoc(
    model: SemanticModel, warnings: string[], logical: boolean,
    version: FormatVersion): Record<string, any> {
  const isGoogleFlavor = flavorOf(version) === 'google';
  const placement = FLAVOR_PLACEMENT[flavorOf(version)];
  // `datasets` is required (min 1) by the loader. A reconstructed model with no
  // entities (e.g. every entity fetch failed during a pull) would serialize to
  // a document the loader rejects; emit the (empty) array but flag it so the
  // lossy edge is visible rather than surfacing later as an opaque load error.
  const datasets = (model.entities ??
                    []).map(e => datasetDoc(e, warnings, logical, version));
  const tableKey = isGoogleFlavor ? 'entities' : 'datasets';
  if (!datasets.length) {
    warnings.push(
        `model '${model.name}': no ${tableKey}; the document requires at ` +
        `least one and will not load until ${
            isGoogleFlavor ? 'an entity' : 'a dataset'} is present.`);
  }
  // In the Google flavor, deployments come from `model.deployments`. In the
  // Ossie flavor, named deployments and profiles go in a GOOGLE block on the
  // model.
  const namedDeployments = (model.deployments ?? []).map(d => compact({
                                                           name: d.name,
                                                           target: d.target,
                                                           profile: d.profile
                                                         }));
  const deployments = placement.model.deployments === 'native' ?
      nonEmpty(namedDeployments) :
      undefined;
  const blockProfiles = placement.model.profiles === 'block' ?
      nonEmpty(profileDocuments(model, version, warnings).map(p => p.doc)) :
      undefined;
  const blockDeployments = placement.model.deployments === 'block' ?
      nonEmpty(namedDeployments) :
      undefined;
  const blockPayload = compact({
    profiles: blockProfiles,
    deployments: blockDeployments,
  });

  if (!isGoogleFlavor) warnGoogleOnlyContent(model, warnings, version);
  const emittedFields =
      placement.model.actions === 'native' && model.actions?.length ?
      emitted(model) :
      null;
  return compact({
    name: model.name,
    description: model.description,
    ai_context: aiContextDoc(model.aiContext, isGoogleFlavor),
    deployments,
    [tableKey]: datasets,
    relationships:
        nonEmpty((model.relationships ??
                  []).map(r => relationshipDoc(r, warnings, version))),
    metrics: nonEmpty(
        (model.metrics ?? []).map(m => metricDoc(m, warnings, version))),
    // Hoisted out of the map: `emitted` resolves inheritance, which deep-clones
    // the model, and the answer does not vary by action.
    actions: placement.model.actions === 'native' ?
        nonEmpty((model.actions ?? [])
                     .map(a => actionDoc(a, warnings, emittedFields, version))) :
        undefined,
    constraints: placement.model.constraints === 'native' ?
        nonEmpty((model.constraints ?? []).map(c => constraintDoc(c))) :
        undefined,
    [extensionsKey(version)]: customExtensionsDoc(
        model.customExtensions, `model '${model.name}'`, version, warnings,
        /* isField= */ false, blockPayload),
  });
}

// Warns about each IR construct the Ossie flavor has no representation for,
// natively or in a GOOGLE block, so an Ossie-flavor write flags dropped
// content just as a Google-flavor write flags a dropped GOOGLE block.
// `version` is the Ossie-flavor version being written.
function warnGoogleOnlyContent(
    model: SemanticModel, warnings: string[], version: FormatVersion): void {
  const placement = FLAVOR_PLACEMENT.ossie;
  const drop = (where: string, what: string) => warnings.push(
      `${where}: ${what} has no representation under '${version}' and ` +
      `is not serialized`);
  const where = `model '${model.name}'`;
  if (placement.model.actions === 'none' && model.actions?.length) {
    drop(where, `'actions'`);
  }
  if (placement.model.constraints === 'none' && model.constraints?.length) {
    drop(where, `'constraints'`);
  }
  for (const e of model.entities ?? []) {
    if (placement.dataset.abstract === 'none' && e.abstract) {
      drop(`${entityWord(version)} '${e.name}'`, `'abstract'`);
    }
  }
}

function datasetDoc(
    entity: Entity, warnings: string[], logical: boolean,
    version: FormatVersion): Record<string, any> {
  const isGoogleFlavor = flavorOf(version) === 'google';
  const placement = FLAVOR_PLACEMENT[flavorOf(version)];
  const label = `${entityWord(version)} '${entity.name}'`;
  // A concrete (non-abstract) entity with no source cannot be reloaded -- the
  // loader requires `source` unless the dataset is abstract -- so surface the
  // gap at write time instead of emitting a document that fails to load. In
  // the Ossie flavor `abstract` is omitted, so a dataset without `dataSource`
  // cannot reload even if `entity.abstract` was set. Suppressed for a logical
  // model in the Google flavor, where a missing source is intended. The Ossie
  // flavor requires a source on every dataset.
  if ((!logical || !isGoogleFlavor) && !(isGoogleFlavor && entity.abstract) &&
      !entity.dataSource) {
    warnings.push(
        `${label} has no source${
            isGoogleFlavor ? ' and is not abstract' : ''}; the ` +
        `serialized document will not reload until a source is set`);
  }
  const parents = nonEmpty(entity.extends);
  const nativeExtends =
      placement.dataset.extends === 'native' ? parents : undefined;
  const nativeAbstract = placement.dataset.abstract === 'native' ?
      (entity.abstract || undefined) :
      undefined;
  const blockPayload = placement.dataset.extends === 'block' ?
      compact({extends: parents}) :
      undefined;
  return compact({
    name: entity.name,
    // An abstract entity has no physical table, so its source is empty; omit
    // the key rather than emit `source: ""` (which the loader rejects). The
    // source as written survives serialization.
    source: writtenSource(entity) || undefined,
    // Supertype entities (entity-level inheritance); native in the Google
    // flavor, or in the dataset's GOOGLE block in the Ossie flavor.
    extends: nativeExtends,
    // Conceptual (table-less) marker; Google flavor only.
    abstract: nativeAbstract,
    primary_key: nonEmpty(entity.keys),
    unique_keys: nonEmpty(entity.uniqueKeys),
    description: entity.description,
    ai_context: aiContextDoc(entity.aiContext, isGoogleFlavor),
    fields:
        nonEmpty((entity.fields ?? [])
                     .map(
                         f => fieldDoc(
                             f, warnings,
                             logical || (isGoogleFlavor && !!entity.abstract),
                             version))),
    [extensionsKey(version)]: customExtensionsDoc(
        entity.customExtensions, label, version, warnings,
        /* isField= */ false, blockPayload),
  });
}

// Filters out the IR's `'Opaque'` placeholder so untyped fields and metrics
// omit the `datatype` key in YAML. `'Opaque'` marks an unknown or unmapped type
// (e.g. from OWL import); action parameter helpers also use this to tell
// whether a projected field will emit a concrete datatype on reload.
function datatypeDoc<T extends string>(type: T|undefined): Exclude<T, 'Opaque'>|
    undefined {
  return type === undefined || type === 'Opaque' ? undefined :
                                                   type as Exclude<T, 'Opaque'>;
}

function fieldDoc(
    field: Field, warnings: string[], logical: boolean,
    version: FormatVersion): Record<string, any> {
  const isGoogleFlavor = flavorOf(version) === 'google';
  const expression =
      expressionDoc(field, version, `field '${field.name}'`, warnings);
  // In the Google flavor a field with no expression reloads unbound. A logical
  // field, or one on an abstract entity, has none on purpose and is not warned.
  // The Ossie flavor requires an expression on every field.
  if ((!logical || !isGoogleFlavor) && !expression) {
    warnings.push(
        isGoogleFlavor ?
            `field '${field.name}': no expression; it reloads as an unbound ` +
                `field.` :
            `field '${field.name}': no expression; a '${version}' ` +
                `document requires one per field and will not load until it ` +
                `is set.`);
  }
  return compact({
    name: field.name,
    expression,
    datatype: datatypeDoc(field.type),
    label: field.label,
    dimension: dimensionDoc(field),
    description: field.description,
    ai_context: aiContextDoc(field.aiContext, isGoogleFlavor),
    [extensionsKey(version)]: customExtensionsDoc(
        field.customExtensions, `field '${field.name}'`, version, warnings,
        /* isField= */ true),
  });
}

function metricDoc(metric: Metric, warnings: string[], version: FormatVersion):
    Record<string, any> {
  const isGoogleFlavor = flavorOf(version) === 'google';
  const placement = FLAVOR_PLACEMENT[flavorOf(version)];
  // Emit `entity` only from `authoredEntity` (natively in the Google flavor or
  // in the metric's GOOGLE block in the Ossie flavor). A derived
  // `metric.entity` is recomputed by the loader from SQL qualifiers.
  const expression = expressionDoc(
      metric, version, `metric '${metric.name}'`, warnings);
  if (!expression) {
    warnings.push(
        `metric '${metric.name}': no expression; the loader requires one per ` +
        `metric and the document will not load until it is set.`);
  }
  const authoredEntity = metric.authoredEntity || undefined;
  const blockPayload = placement.metric.entity === 'block' ?
      compact({entity: authoredEntity}) :
      undefined;
  return compact({
    name: metric.name,
    entity: placement.metric.entity === 'native' ? authoredEntity : undefined,
    expression,
    datatype: datatypeDoc(metric.type),
    description: metric.description,
    ai_context: aiContextDoc(metric.aiContext, isGoogleFlavor),
    [extensionsKey(version)]: customExtensionsDoc(
        metric.customExtensions, `metric '${metric.name}'`, version, warnings,
        /* isField= */ false, blockPayload),
  });
}

// The `Concept.field` pairs this document will still resolve on reload. A
// projection is only worth emitting as a projection if the field it names
// comes out in the same document -- see `parameterDoc`. It asks the loader's
// own resolver rather than walking the model here, so the emitter cannot come
// to a different answer than the load it is writing for. A resolver that
// throws leaves every projection emitted as authored: the emitter is not the
// place to discover that a model does not load.
function emitted(model: SemanticModel): Set<string>|null {
  let concepts;
  try {
    concepts = declaredConceptFields(model);
  } catch {
    return null;
  }
  const pairs = new Set<string>();
  for (const [name, concept] of concepts) {
    // A field carrying no emitted datatype resolves to none on reload, so
    // emitting a projection at it would suppress the parameter's resolved
    // `type` and hand back an untyped parameter the loader rejects. Treating
    // the pair as unresolvable falls the parameter back to that resolved type,
    // which is the whole point of the fallback, and warns when there is none.
    for (const [field, def] of concept.fields) {
      if (datatypeDoc(def.type) !== undefined) pairs.add(`${name}.${field}`);
    }
  }
  return pairs;
}

// Inverts loader.convertAction for a write of `version`. The executor
// collapses back to the open format's single-key object; parameters emit as
// their authoring form. Actions only exist in the Google flavor, and loader.ts
// rejects custom_extensions on them.
function actionDoc(
    action: Action, warnings: string[], resolvable: Set<string>|null,
    version: FormatVersion): Record<string, any> {
  if (action.customExtensions?.length) {
    warnings.push(
        `action '${action.name}': ${action.customExtensions.length} ${
            isOssie03Version(version) ?
                `${extensionsKey(version)} block(s)` :
                'custom_extension(s)'} have no representation under ` +
        `'${version}' and are not serialized`);
  }
  return compact({
    name: action.name,
    description: action.description,
    executor: action.executor ? executorDoc(action.executor) : undefined,
    parameters: nonEmpty(
        (action.parameters ??
         []).map(p => parameterDoc(p, resolvable, action.name, warnings))),
    guards: nonEmpty(action.guards),
    affects: nonEmpty((action.affects ?? []).map(affectedConceptDoc)),
    ai_context: aiContextDoc(action.aiContext, /* isGoogleFlavor= */ true),
  });
}

// One action parameter, back in the form an author writes.
//
// A parameter projected from a field emits the projection and NOT the type.
// The type is the field's, copied in at load; writing it back out would make
// the document state a type alongside `concept`/`field`, which is the one
// thing the loader refuses outright -- so emitting it would produce a document
// this tool cannot read. The reload resolves it again from the same field and
// arrives at the same answer.
//
// Wording is emitted whether the author wrote it or inherited it, because
// nothing here can tell those apart and the two reload identically: an
// authored value that matches the field's is the field's. So this is verbose
// where the author was terse, and exact either way.
//
// `name` is likewise always written, even where the author let it default to
// the field's name. Same trade, same reason.
// A projection emits as a projection only where the field it names comes out
// in this same document. Pruning can take the concept away -- an entity no
// binding reaches is dropped, and the parameter that projected from it is
// deliberately kept, because it copied what it needed at load time. Emitting
// `concept`/`field` anyway would write a document that no longer loads: the
// pair resolves to nothing, and the type that would have rescued it was
// suppressed precisely because the projection was supposed to supply it. So
// where the field is gone, the parameter emits as the declared one it has
// effectively become -- its resolved `type`, and none of the projection.
function parameterDoc(
    p: ActionParameter, resolvable: Set<string>|null, action: string,
    warnings: string[]): Record<string, any> {
  const projects = p.concept !== undefined &&
      (resolvable === null || resolvable.has(`${p.concept}.${p.field}`));
  // The fallback above rests on there BEING a resolved type to fall back to,
  // and a parameter can reach here without one -- a pull of an aspect written
  // before the type was recorded, or a model whose inheritance would not
  // resolve. Both keys then drop and the parameter emits as name and wording
  // alone, which reloads as a typeless parameter and is rejected by validate.
  // Nothing here can invent the type, so say so at write time rather than let
  // it surface as a load error against a document this wrote. `Opaque` is a
  // valid standalone parameter type in the loader (unlike on fields and
  // metrics), so `p.type` is emitted directly without `datatypeDoc`.
  if (!projects && p.concept !== undefined && p.type === undefined) {
    warnings.push(
        `action '${action}': parameter '${p.name}' projected from '${
            p.concept}.${p.field}', which this document does not carry, and ` +
        `no resolved datatype was recorded to write in its place. The ` +
        `parameter emits with no type and the document will not load until ` +
        `one is supplied.`);
  }
  return compact({
    name: p.name,
    type: projects ? undefined : p.type,
    concept: projects ? p.concept : undefined,
    field: projects ? p.field : undefined,
    label: p.label,
    description: p.description,
    ai_context: aiContextDoc(p.aiContext, /* isGoogleFlavor= */ true),
    required: p.required,
    default: p.default,
  });
}

// One affected concept back to the open format. An entry that says nothing
// beyond which
// concept it touches emits as the bare name, which is the shorthand the author
// most likely wrote and the form the proposal uses; anything with an operation
// or fields needs the record.
//
// This NORMALIZES rather than reproducing the document byte for byte: an
// authored `{concept: Order}` with no operation comes back as `Order`. The two
// mean the same thing, so the emit is a fixed point after one pass, which is
// what the round-trip tests assert.
function affectedConceptDoc(affected: AffectedConcept): string|
    Record<string, any> {
  if (!affected.operation && !affected.fields?.length) return affected.concept;
  return compact({
    concept: affected.concept,
    operation: affected.operation,
    fields: nonEmpty(affected.fields),
  });
}

// Inverts loader.convertConstraint. The judgment is a logical invariant and
// round-trips verbatim, since nothing about it is derived. The aspect type's
// reserved `expression` and `evaluation` fields have no counterpart here: one
// names a body the model no longer has, and the other was computed from which
// body a constraint stated, so emitting either would put something the author
// cannot write into an authored document.
function constraintDoc(constraint: Constraint): Record<string, any> {
  // No custom_extensions call: a constraint carries no custom extensions.
  return compact({
    name: constraint.name,
    judgment: constraint.judgment,
    description: constraint.description,
    on_violation: constraint.onViolation,
    severity: constraint.severity,
    ai_context: aiContextDoc(constraint.aiContext, /* isGoogleFlavor= */ true),
  });
}

// Collapses the IR's tagged executor union back to the open format's single-key
// object ({mcp: {...}} / {rest: {...}} / {grpc: {...}}).
function executorDoc(ex: Executor): Record<string, any> {
  switch (ex.kind) {
    case 'mcp':
      return {mcp: {server: ex.mcp.server, tool: ex.mcp.tool}};
    case 'rest':
      return {rest: {endpoint: ex.rest.endpoint, method: ex.rest.method}};
    case 'grpc':
      return {grpc: {service: ex.grpc.service, method: ex.grpc.method}};
    case 'sql':
      return {sql: {statements: [...ex.sql.statements]}};
  }
}

// Inverts loader.convertRelationship: `from`/`to` are the endpoint entities and
// `from_columns`/`to_columns` are their positional join columns. An association
// (junction-table) edge has no open-format syntax, so only this direct-FK view
// is emitted and the junction detail is flagged.
function relationshipDoc(
    rel: Relationship, warnings: string[],
    version: FormatVersion): Record<string, any> {
  const isGoogleFlavor = flavorOf(version) === 'google';
  const placement = FLAVOR_PLACEMENT[flavorOf(version)];
  if (rel.association) {
    warnings.push(
        `relationship '${
            rel.name}': association (junction-table) detail has no ` +
        `open-format representation and is not serialized; only its ` +
        `foreign-key endpoints are written.`);
  }
  if (!isGoogleFlavor &&
      (!rel.source.columns.length || !rel.destination.columns.length)) {
    warnings.push(
        `relationship '${rel.name}': no join columns; a '${
            version}' document requires from_columns and to_columns ` +
        `and will not load until they are set.`);
  }
  const description = rel.description || undefined;
  const blockPayload = placement.relationship.description === 'block' ?
      compact({description}) :
      undefined;
  return compact({
    name: rel.name,
    from: rel.source.entity,
    to: rel.destination.entity,
    from_columns: nonEmpty(rel.source.columns),
    to_columns: nonEmpty(rel.destination.columns),
    description: placement.relationship.description === 'native' ? description :
                                                                   undefined,
    ai_context: aiContextDoc(rel.aiContext, isGoogleFlavor),
    [extensionsKey(version)]: customExtensionsDoc(
        rel.customExtensions, `relationship '${rel.name}'`, version, warnings,
        /* isField= */ false, blockPayload),
  });
}

// Renders a field or metric `expression` for the target flavor. The IR comes
// from two sources:
//   1. YAML loaded by `loader.ts`, which populates `dialects` and `stringForm`.
//   2. Models built by an OWL import, which leave `dialects` unset and only
//      populate `expression` (plus optional `importedExpression`).
function expressionDoc(
    item: {
      sql?: string;
      expression?: string;
      importedExpression?: string;
      importedDialect?: string;
      dialects?: Array<{dialect: SqlDialect; expression: string}>;
      stringForm?: boolean;
    },
    version: FormatVersion, where: string, warnings: string[],
    profile = false):
    string|{dialects: Array<{dialect: string; expression: string}>}|
    {sql?: string; nonportable_dialects?: Array<{dialect: string; expression: string}>}|
    undefined {
  const ossie03 = isOssie03Version(version);
  const isGoogleFlavor = profile || flavorOf(version) === 'google';
  const allowStringForm = !ossie03 && isGoogleFlavor && Boolean(item.stringForm);
  const allowedDialects = ossie03 ? ALLOWED_DIALECT_0_3_SET : ALLOWED_DIALECT_SET;
  const finish = (entries: Array<{dialect: string; expression: string}>) => {
    if (!ossie03) return entries.length ? {dialects: entries} : undefined;
    const out: {
      sql?: string;
      nonportable_dialects?: Array<{dialect: string; expression: string}>;
    } = {};
    if (item.sql !== undefined) out.sql = item.sql;
    if (entries.length) out.nonportable_dialects = entries;
    return out.sql !== undefined || out.nonportable_dialects !== undefined ?
        out :
        undefined;
  };
  // Path 1 (YAML round-trip): re-emit the original dialect list in authored
  // order. In 0.2.0 Google flavor, `stringForm` emits the bare string back; in
  // vanilla and in 0.3.0 bare strings are forbidden.
  if (item.dialects?.length) {
    const allowed: Array<{dialect: string; expression: string}> = [];
    for (const d of item.dialects) {
      if (allowedDialects.has(d.dialect)) {
        allowed.push({dialect: d.dialect, expression: d.expression});
      } else {
        warnings.push(
            `${where}: expression in dialect '${d.dialect}' is not a dialect ` +
            `the loader accepts and is not serialized`);
      }
    }
    if (allowed.length) {
      if (allowStringForm) return allowed[0].expression;
      return finish(allowed);
    }
    if (ossie03) return finish([]);
  }
  // Path 2 (OWL import / fallback): `dialects` is absent, so synthesize it
  // from `expression` and `importedExpression`.
  if (allowStringForm && item.expression !== undefined &&
      item.importedExpression === undefined) {
    return item.expression;
  }
  const dialects: Array<{dialect: string; expression: string}> = [];
  if (item.expression !== undefined) {
    // `loader.ts` wraps a bare-string expression as ANSI_SQL; otherwise label
    // the canonical expression BIGQUERY so reload picks it back up.
    dialects.push({
      dialect: item.stringForm ? 'ANSI_SQL' : CANONICAL_DIALECT,
      expression: item.expression,
    });
  }
  if (item.importedExpression !== undefined) {
    // `importedExpression` holds third-party vendor SQL, such as SNOWFLAKE or
    // DATABRICKS, kept for transpilation. Only emit `importedDialect` when the
    // loader accepts it; an unknown or missing label would fail to reload.
    const label = item.importedDialect;
    if (label === undefined) {
      warnings.push(
          `${where}: imported expression has no dialect and is not serialized`);
    } else if (!allowedDialects.has(label)) {
      warnings.push(
          `${where}: imported expression in dialect '${label}' is not a ` +
          `dialect the loader accepts and is not serialized`);
    } else if (dialects.some(d => d.dialect === label)) {
      warnings.push(
          `${where}: imported expression in dialect '${label}' has the same ` +
          `dialect as the expression and is not serialized`);
    } else {
      dialects.push({dialect: label, expression: item.importedExpression});
    }
  }
  return finish(dialects);
}

// Emits the field's `dimension` block when present, inverting
// loader.convertField (which sets `dimension = {}` for a bare marker and copies
// `is_time`). The key is emitted whenever the IR carries dimension metadata,
// even for an empty marker, so a dimension field reloads as a dimension.
function dimensionDoc(field: Field): Record<string, any>|undefined {
  if (!field.dimension) return undefined;
  return compact({is_time: field.dimension.isTime});
}

// Emits the structured `ai_context` for the target flavor, inverting
// loader.normalizeAiContext. Custom properties (`additionalProperties`) sit
// under `custom:` in the Google flavor and as sibling keys in the Ossie flavor.
function aiContextDoc(ai: AiContext|undefined, isGoogleFlavor: boolean):
    Record<string, unknown>|undefined {
  if (!ai) return undefined;
  const custom =
      ai.additionalProperties ? compact(ai.additionalProperties) : undefined;
  const hasCustom = custom !== undefined && Object.keys(custom).length > 0;
  const base = compact({
    instructions: ai.instructions,
    synonyms: nonEmpty(ai.synonyms),
    examples: nonEmpty(ai.examples),
  });
  if (!hasCustom) {
    return Object.keys(base).length ? base : undefined;
  }
  return isGoogleFlavor ? {...base, custom} : {...custom, ...base};
}

// The serialized payload of a synthesized `GOOGLE` extension block
// (the serializer counterpart to `GoogleBlockValues` in `loader.ts`, covering
// the `'block'`-placed constructs of
// `FLAVOR_PLACEMENT.ossie`).
interface GoogleBlockPayload {
  profiles?: ProfileDoc[];
  deployments?: Array<Record<string, any>>;
  extends?: string[];
  description?: string;
  entity?: string;
}

// An extension block as a document writes it.
type ExtensionDoc = {vendor_name: string; data: CustomExtension['data']};

// The end of the warning about a stored extension block that a 0.3.0 write
// leaves out. Push writes each object's extension blocks as one aspect and
// removes the aspect's blocks the model no longer has (see entryAspectKeys).
const NEXT_PUSH_REMOVES =
    'and the next push removes it from Knowledge Catalog';

// `text`, the JSON text that holds the data of an extension block, read as
// YAML so its numbers can be checked against their text (see WrittenData).
// JSON is YAML, apart from a bare carriage return, which JSON reads as a space
// and YAML does not; it is read as a line break, which keeps every offset,
// since JSON allows no raw control character inside a string. A key set twice
// keeps its last value, as JSON.parse keeps it. Undefined when YAML does not
// read `text` as `parsed`, the value JSON.parse gives it.
function jsonTextData(text: string, parsed: unknown): WrittenData|undefined {
  const lines = text.replace(/\r/g, '\n');
  const document =
      yaml.parseDocument(lines, {...YAML_OPTIONS, uniqueKeys: false});
  if (document.errors.length ||
      !isDeepStrictEqual(document.toJS(), parsed)) {
    return undefined;
  }
  return {node: document.contents, document, text: lines};
}

// The data of the extension block `ext` in a 0.3.0 write, which `where`
// names: a mapping as it is, and JSON text as the mapping it holds. Undefined,
// with a warning, for data the 0.3.0 load does not read back: no data, data
// of another form, or a mapping or JSON text holding a value
// extensionDataProblems refuses, which the warning names. A number in JSON
// text is checked against its text, and JSON text that YAML does not read as
// JSON.parse does is not written, since its numbers cannot be checked.
function blockData(
    ext: CustomExtension, where: string, version: FormatVersion,
    warnings: string[]): Record<string, unknown>|undefined {
  let data: unknown = ext.data;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      // Warned about below.
    }
  }
  const json = typeof ext.data === 'string' && isRecord(data);
  const written = json ? jsonTextData(ext.data as string, data) : undefined;
  const what = !isRecord(data) ?
      `is not a mapping that a '${version}' document holds` :
      json && !written ? 'is JSON text whose numbers kcmd cannot check' :
                         extensionDataProblems(data, written)[0]?.problem;
  if (what === undefined) return data as Record<string, unknown>;
  warnings.push(
      `${where}: the data of its '${ext.vendorName}' extension block ${what}, ` +
      `so the block is not serialized, ${NEXT_PUSH_REMOVES}`);
  return undefined;
}

// Serializes the extension blocks of one IR element in a write of `version`,
// which the document lists under extensionsKey's key. A 0.3.0 write gives
// each block's data as blockData gives it. It reads a GOOGLE vendor name in
// any letter case, as the load does, and leaves out a block with an empty
// vendor name, which its load refuses, with a warning. A 0.2.0.dev0 write
// keeps each block as the IR holds it and matches GOOGLE exactly. In the
// Ossie flavor, third-party extensions are emitted, followed by a synthesized
// GOOGLE block when `blockPayload` carries any keys. Any raw GOOGLE block on
// the IR is dropped with a warning so it cannot collide with the synthesized
// block or write keys the loader rejects. In the Google flavor, third-party
// extensions are written out unchanged without warning, while `GOOGLE` blocks
// are skipped with a warning. No Google-flavor construct has 'block'
// placement, so `blockPayload` is empty there.
function customExtensionsDoc(
    exts: CustomExtension[]|undefined, where: string, version: FormatVersion,
    warnings: string[], isField = false,
    blockPayload?: GoogleBlockPayload): ExtensionDoc[]|undefined {
  const payload: GoogleBlockPayload = blockPayload ? {...blockPayload} : {};
  if (!exts?.length && Object.keys(payload).length === 0) return undefined;
  const v03 = isOssie03Version(version);
  const isGoogle = (name: string) =>
      v03 ? isGoogleVendor(name) : name === GOOGLE_VENDOR;
  // What the warnings call this write's GOOGLE blocks.
  const googleBlocks = v03 ? `GOOGLE ${extensionsKey(version)} block(s)` :
                             'GOOGLE custom_extension(s)';
  const kept: ExtensionDoc[] = [];
  let droppedGoogle = 0;
  for (const e of exts ?? []) {
    if (isGoogle(e.vendorName)) {
      droppedGoogle += 1;
    } else if (v03 && !e.vendorName) {
      warnings.push(
          `${where}: its extension block with an empty vendor name is not ` +
          `serialized, since a '${version}' document needs one, ` +
          NEXT_PUSH_REMOVES);
    } else if (!v03) {
      kept.push({vendor_name: e.vendorName, data: e.data});
    } else {
      const data = blockData(e, where, version, warnings);
      if (data !== undefined) kept.push({vendor_name: e.vendorName, data});
    }
  }
  if (droppedGoogle > 0) {
    // A 0.3.0 write says, as for any block it leaves out, what the next push
    // does with them.
    const removes = v03 ? `, and the next push removes ${
                              droppedGoogle > 1 ? 'them' : 'it'} from ` +
            'Knowledge Catalog' :
                          '';
    warnings.push(
        flavorOf(version) === 'google' ?
            `${where}: ${droppedGoogle} ${googleBlocks} have no ` +
                `representation under '${version}' and are not ` +
                `serialized${removes}` :
            isField ?
            `${where}: ${droppedGoogle} ${googleBlocks} have no ` +
                `representation on a field under '${version}' and are not ` +
                `serialized${removes}` :
            `${where}: ${droppedGoogle} ${googleBlocks} are not serialized ` +
                `under '${version}'${removes}; its GOOGLE block is written ` +
                `from its own fields`);
  }
  if (Object.keys(payload).length > 0) {
    kept.push({
      vendor_name: GOOGLE_VENDOR,
      data: v03 ? {...payload} : JSON.stringify(payload),
    });
  }
  return nonEmpty(kept);
}

// Drops undefined-valued keys so the emitted YAML only shows fields the model
// actually set (matching the emitters' `compact` convention).
export function compact<T extends Record<string, any>>(obj: T): T {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

// Returns the array, or undefined when empty/absent, so an empty list is
// omitted rather than rendered as `[]`.
export function nonEmpty<T>(items: T[]|undefined): T[]|undefined {
  return items && items.length ? items : undefined;
}
