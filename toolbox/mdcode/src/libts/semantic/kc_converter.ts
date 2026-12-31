// Knowledge Catalog <-> Semantic Model IR converter.
//
// SCAFFOLD (naming for the end state): this file currently holds only the
// READ direction -- Knowledge Catalog entries -> IR
// (`modelsFromCatalogResources` and its helpers). The WRITE direction (IR -> KC
// entries, `generateCatalogResources`) still lives in `knowledge_catalog.ts`
// and moves here once PR4 (the KC push line) merges, at which point this
// becomes the full two-way converter and `knowledge_catalog.ts` goes away.
// Until then, "where is the KC emit code?" -> `knowledge_catalog.ts`.
//
// TODO(#278): fold the KC WRITE direction in and drop the scaffold. Once
// #278 merges, move `generateCatalogResources` (and the `KcResources` type
// + emit helpers) out of `knowledge_catalog.ts` into this file, delete
// `knowledge_catalog.ts`, and repoint its importers
// (`deploy_knowledge_catalog.ts` and the emitter tests). Then this is the sole
// KC<->IR codec and the SCAFFOLD note above comes out.
//
// The reader is the inverse of `generateCatalogResources` with the
// second-generation types: it rebuilds the IR from the entries a pull
// hydrated (see `pull_kc.pullKnowledgeCatalog`). `semantic-entity`,
// model-level `semantic-metric`, `semantic-relationship`, action, and
// constraint entries are grouped under their `semantic-model` anchor via
// `parentEntry`, while entity-scoped `semantic-metric` entries group under
// their parent `semantic-entity` entry; entries of other types are ignored.
// Resources are matched by type-name SUFFIX, so a reader need not know which
// system-type project/location the emitter used.
//
// Every value push stores comes back (see readModelV2), each relationship is
// read from its own entry, and no entry link is read. A model an older kcmd
// pushed with the first-generation types is not rebuilt.

import {isDeepStrictEqual} from 'node:util';
import * as yaml from 'yaml';

import type {Aspect, Entry} from '../gcp/dataplex';
import type {OverviewSidecar} from '../layouts/semantic-model';

import {blockDataProblem, keyText} from './block_data';
import {Action, AiContext, canonicalDataType, Constraint, CustomExtension, DataType, Entity, Field, FIELD_BINDING_KEYS, FIELD_DEFAULT_AGGREGATIONS, FIELD_DEFAULT_TIME_GRANULARITIES, FieldExtendedMetadata, kcMetadataEnabled, Metric, METRIC_DESIRED_DIRECTIONS, MetricExtendedMetadata, ProfileSpec, Relationship, RelationshipCardinality, SemanticModel} from './ir';
import {isActionEntry, readAction} from './kc_actions';
import {isConstraintEntry, readConstraint} from './kc_constraints';
import {entryIdOf} from './kc_ids';
import {DEFAULT_DIALECT, entityWord, flavorOf, isGoogleVendor, isOlderStoredVersion, isRecord, isStoredVersion, readFieldExpression, sourceToDataSource} from './loader';
import {compact, nonEmpty} from './osi_converter';
import {declaredFieldNames} from './resolve_inheritance';
import {resolvedFields} from './resolve_profiles';
import {YAML_OPTIONS} from './yaml_options';

export interface ReadResult {
  models: SemanticModel[];
  warnings: string[];
  // The overview sidecar of each entry of `models` whose overview holds
  // content, contentType or links, by entry id. Absent when `models` is
  // empty.
  overviews?: Map<string, OverviewSidecar>;
  // Each model an older kcmd pushed with the first-generation types, which
  // is left out of `models`.
  firstGeneration?: FirstGenerationModel[];
}

// A model the read leaves out: its name, and its model entry followed by the
// entries under it.
export interface FirstGenerationModel {
  name: string;
  entries: Entry[];
}

// A guard naming a constraint this pull did not recover -- because its entry was
// absent, or was skipped as unreadable. readAction keeps the name so the
// author's model is not silently rewritten, which leaves the document one that
// push will reject. Reporting it here puts the message on the command that
// produced the document rather than on the next one.
function warnDanglingGuards(
    actions: Action[], constraints: Constraint[], modelName: string,
    warnings: string[]): void {
  if (!actions.length) return;
  const recovered = new Set(constraints.map(c => c.name));
  for (const action of actions) {
    for (const guard of action.guards ?? []) {
      if (recovered.has(guard)) continue;
      warnings.push(
          `model '${modelName}': action '${action.name}' is guarded by ` +
          `'${guard}', but no constraint of that name was recovered; the ` +
          `name is kept, and a push rejects it until the constraint is back`);
    }
  }
}

/**
 * Reconstructs the Semantic Model IR from Knowledge Catalog entries.
 *
 * Returns one model per `semantic-model` anchor whose aspect has
 * `specVersion`, rebuilt from the second-generation types (see readModelV2),
 * plus any warnings (no anchor, an orphaned child, an unreadable action or
 * constraint). A model without `specVersion` was pushed by an older kcmd with
 * the first-generation types; it is returned in `firstGeneration` instead of
 * being rebuilt. Entries must already be hydrated with their aspect data; a
 * BASIC list omits aspect data, so the puller re-fetches each entry first.
 * Callers reading stored entries must reject unsupported specVersion values
 * with unsupportedVersionMessage first.
 */
export function modelsFromCatalogResources(entries: Entry[]): ReadResult {
  const warnings: string[] = [];

  const anchors = entries.filter(e => semanticType(e) === 'semantic-model');
  const entityEntries =
      entries.filter(e => semanticType(e) === 'semantic-entity');
  const metricEntries =
      entries.filter(e => semanticType(e) === 'semantic-metric');
  const relationshipEntries =
      entries.filter(e => semanticType(e) === 'semantic-relationship');
  // Actions have no built-in system type; `kc_actions.ts` owns the custom one
  // and recognizes an entry carrying it. Constraints are the same, through
  // `kc_constraints.ts`.
  const actionEntries = entries.filter(isActionEntry);
  const constraintEntries = entries.filter(isConstraintEntry);

  if (!anchors.length) {
    warnings.push('no semantic-model entry found; nothing to reconstruct');
    return {models: [], warnings: [...new Set(warnings)]};
  }

  // A child belongs to its anchor by parentEntry. When there is exactly one
  // anchor, children whose parentEntry does not resolve (e.g. a project-id
  // normalization mismatch) are still attached to it rather than dropped.
  const anchorNames = new Set(anchors.map(a => a.name));
  const soleAnchor = anchors.length === 1 ? anchors[0].name : undefined;
  const childrenOf = (anchorName: string, pool: Entry[]) => pool.filter(
      e => e.parentEntry === anchorName ||
          (soleAnchor === anchorName && !anchorNames.has(e.parentEntry ?? '')));

  const overviews = new Map<string, OverviewSidecar>();
  // A model whose model entry has no specVersion was pushed with the
  // first-generation types. It is left out rather than rebuilt from them.
  const isFirstGeneration = (anchor: Entry) =>
      storedSpecVersion(anchor) === undefined;
  const firstGeneration = anchors.filter(isFirstGeneration).map(anchor => ({
    name: modelNameOf(anchor),
    entries: [
      anchor,
      ...[entityEntries, metricEntries, actionEntries, constraintEntries]
          .flatMap(pool => childrenOf(anchor.name, pool)),
    ],
  }));
  const secondGenAnchors = anchors.filter(a => !isFirstGeneration(a));
  const allAnchorEntityIds = new Set(secondGenAnchors.flatMap(
      a => childrenOf(a.name, entityEntries).map(e => entryIdOf(e.name))));
  const models = secondGenAnchors.map(anchor => {
    const children = (pool: Entry[]) => childrenOf(anchor.name, pool);
    const entities = children(entityEntries);
    const entityMetrics = new Map<string, Entry[]>();
    const allEntityMetrics: Entry[] = [];
    const entityIds = new Set(entities.map(e => entryIdOf(e.name)));
    for (const m of metricEntries) {
      const parentId = m.parentEntry ? entryIdOf(m.parentEntry) : undefined;
      if (parentId && entityIds.has(parentId)) {
        const list = entityMetrics.get(parentId) ?? [];
        list.push(m);
        entityMetrics.set(parentId, list);
        allEntityMetrics.push(m);
      }
    }
    const modelMetrics = children(metricEntries).filter(
        m => !allAnchorEntityIds.has(
            m.parentEntry ? entryIdOf(m.parentEntry) : ''));
    const relationships = children(relationshipEntries);
    overviewSidecars([
      anchor, ...entities, ...modelMetrics, ...allEntityMetrics,
      ...relationships,
    ]).forEach((sidecar, id) => overviews.set(id, sidecar));
    const model = readModelV2(
        anchor, modelNameOf(anchor), entities, modelMetrics, relationships,
        entityMetrics);
    readActionsAndConstraints(
        model, sortedByDisplayName(children(actionEntries)),
        sortedByDisplayName(children(constraintEntries)), warnings);
    return model;
  });

  // Flag children that resolved to no anchor at all (only possible with
  // multiple anchors, where the sole-anchor fallback does not apply).
  if (!soleAnchor) {
    for (const child of [...entityEntries, ...metricEntries, ...actionEntries,
                         ...constraintEntries]) {
      if (semanticType(child) === 'semantic-metric' && child.parentEntry &&
          allAnchorEntityIds.has(entryIdOf(child.parentEntry))) {
        continue;
      }
      if (!child.parentEntry || !anchorNames.has(child.parentEntry)) {
        warnings.push(`entry '${
            child.name}' has no resolvable parent semantic-model; omitted`);
      }
    }
  }

  return {
    models,
    warnings: [...new Set(warnings)],
    ...(models.length ? {overviews} : {}),
    ...(firstGeneration.length ? {firstGeneration} : {}),
  };
}


// The name of the model whose model entry is `anchor`: the entry's display
// name, or else the last segment of its entry id.
export function modelNameOf(anchor: Entry): string {
  return anchor.entrySource?.displayName ?? idOf(anchor.name);
}


// The specVersion the semantic-model aspect of the model entry `anchor`
// holds. Undefined when it holds none, as when an older kcmd pushed the model
// with the first-generation types.
function storedSpecVersion(anchor: Entry): unknown {
  return aspectData(anchor, 'semantic-model').specVersion;
}


// The specVersion the model entry `anchor` holds when it is not a version
// this kcmd reads (see isStoredVersion). Undefined when it holds none or one
// of those.
export function unsupportedSpecVersion(anchor: Entry): string|undefined {
  const version = storedSpecVersion(anchor);
  return version === undefined ||
          typeof version === 'string' && isStoredVersion(version) ?
      undefined :
      String(version);
}


// What pull and push each say to do when the catalog holds a model in a
// version this kcmd does not support.
const UNSUPPORTED_VERSION_ADVICE = {
  pull: 'Upgrade kcmd to a version that supports it.',
  push: 'Upgrade kcmd to a version that supports it, or, if losing that ' +
      'model is acceptable, delete it in Knowledge Catalog and push again.',
};
// What pull and push say to do when the catalog holds a model in a version
// that an older kcmd wrote (see isOlderStoredVersion).
const OLDER_VERSION_ADVICE = 'If losing that model is acceptable, delete it ' +
    'in Knowledge Catalog and push again.';


// The error that `command` gives when a stored model's version is not one
// this kcmd reads. `anchor` is the model entry of the model `model` in the
// entry group `entryGroup`. Returns undefined when the entry holds no
// specVersion, or one this kcmd reads.
export function unsupportedVersionMessage(
    command: 'pull'|'push', model: string, entryGroup: string,
    anchor: Entry): string|undefined {
  const version = unsupportedSpecVersion(anchor);
  return version === undefined ?
      undefined :
      `the stored version '${version}' of model '${model}' in entry group ` +
          `'${entryGroup}' is not supported by this kcmd, so ${
              command} wrote nothing for it. ${
              isOlderStoredVersion(version) ?
                  OLDER_VERSION_ADVICE :
                  UNSUPPORTED_VERSION_ADVICE[command]}`;
}


// Reads a model's action and constraint entries onto `model`.
function readActionsAndConstraints(
    model: SemanticModel, actionEntries: Entry[], constraintEntries: Entry[],
    warnings: string[]): void {
  const actions = actionEntries.map(e => readAction(e, warnings))
                      .filter((a): a is Action => a !== undefined);
  if (actions.length) model.actions = actions;
  const constraints = constraintEntries.map(e => readConstraint(e, warnings))
                          .filter((c): c is Constraint => c !== undefined);
  if (constraints.length) model.constraints = constraints;
  warnDanglingGuards(actions, constraints, model.name, warnings);
}


// Rebuilds a model from the second-generation types: its model entry and the
// entity, metric and relationship entries under it, each kind sorted by name.
// Throws for a stored extension block a 0.3.0 model cannot hold (see
// storedBlocks), for stored 0.3.0 cardinality or semantic-extended-metadata
// while KCMD_OSSIE_0_3_KC_METADATA is off, or for an invalid stored
// semantic-extended-metadata aspect.
function readModelV2(
    anchor: Entry, name: string, entityEntries: Entry[], metricEntries: Entry[],
    relationshipEntries: Entry[],
    entityMetrics: ReadonlyMap<string, Entry[]> = new Map()): SemanticModel {
  const modelWhere = `model ${keyText(name)}`;
  checkSemanticExtensionsPaths(anchor, modelWhere);
  const data = aspectData(anchor, 'semantic-model');
  const version = storedSpecVersion(anchor) as SemanticModel['version'];
  const read: BlockRead = {version};
  // The named profiles in stored order, which the readers below fill in.
  const profiles = new Map<string, ProfileSpec>(
      stringList(asArray(data.profiles).map(p => p?.name))
          .map(p => [p, {name: p, entities: [], relationships: []}]));
  const sortedEntities = sortedByName(entityEntries);
  const entityMetricGroups = sortedEntities.map(e => ({
    entityName: idOf(e.name),
    entries: sortedByName(entityMetrics.get(entryIdOf(e.name)) ?? []),
  }));
  const entities = sortedEntities.map(
      (e, i) => readEntityV2(e, profiles, read, entityMetricGroups[i].entries));
  const relationships = sortedByName(relationshipEntries)
                            .map(e => readRelationshipV2(e, profiles, read));
  const sortedMetrics = sortedByName(metricEntries);
  const metrics = sortedMetrics.map(e => readMetricV2(e, read));

  // Each profile excludes '*' when it excludes every metric (model-level and
  // entity-scoped), and otherwise the metrics it excludes, in name order.
  const allExcluded = [
    ...sortedMetrics.map((e, i) => ({
      name: metrics[i].name,
      excludedIn:
          stringList(aspectData(e, 'semantic-metric').excludedInProfiles),
    })),
    ...entityMetricGroups.flatMap(({entityName, entries}) => entries.map(e => ({
      name: `${entityName}.${idOf(e.name)}`,
      excludedIn:
          stringList(aspectData(e, 'semantic-metric').excludedInProfiles),
    }))),
  ].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const profile of profiles.values()) {
    const excluded = allExcluded
        .filter(m => m.excludedIn.includes(profile.name))
        .map(m => m.name);
    if (excluded.length) {
      profile.metricsExclude =
          excluded.length === allExcluded.length ? '*' : excluded;
    }
  }

  // Normalize stored key and join entries to declared field names so entries
  // written before normalization match the model's catalog normal form.
  const fieldNames = declaredFieldNames(
      {name, version, entities, relationships, metrics: []});
  const vanilla = flavorOf(version) === 'ossie';
  const resolve = (entity: string|undefined, entries: readonly string[]) =>
      resolvedFields(
          entries,
          entity === undefined ? undefined : fieldNames.get(entity)?.names,
          vanilla);
  for (const entity of entities) {
    if (entity.keys.length) entity.keys = resolve(entity.name, entity.keys);
    if (entity.uniqueKeys) {
      entity.uniqueKeys = entity.uniqueKeys.map(k => resolve(entity.name, k));
    }
  }
  const relByName = new Map(relationships.map(r => [r.name, r]));
  for (const rel of relationships) {
    if (rel.source.columns.length) {
      rel.source.columns = resolve(rel.source.entity, rel.source.columns);
    }
    if (rel.destination.columns.length) {
      rel.destination.columns =
          resolve(rel.destination.entity, rel.destination.columns);
    }
  }
  for (const profile of profiles.values()) {
    for (const pe of profile.entities) {
      if (pe.primaryKey) pe.primaryKey = resolve(pe.name, pe.primaryKey);
      if (pe.uniqueKeys) {
        pe.uniqueKeys = pe.uniqueKeys.map(k => resolve(pe.name, k));
      }
    }
    for (const pr of profile.relationships) {
      const rel = relByName.get(pr.name);
      if (!rel) continue;
      if (pr.fromColumns.length) {
        pr.fromColumns = resolve(rel.source.entity, pr.fromColumns);
      }
      if (pr.toColumns.length) {
        pr.toColumns = resolve(rel.destination.entity, pr.toColumns);
      }
    }
  }

  return compact({
    name,
    version,
    entities,
    relationships,
    metrics,
    ...objectPropertiesV2(
        anchor, '', data.synonyms, anchor.entrySource?.description,
        modelWhere, read),
    profiles: nonEmpty([...profiles.values()]),
    deployments: nonEmpty(asArray(data.deployments).map(
        d => compact({name: d?.name, target: d?.target, profile: d?.profile}))),
  });
}


// Rebuilds an entity with every field its schema lists, each field it only
// rebinds, and its entity-scoped metrics, and adds each named profile's
// binding of it to `profiles`.
function readEntityV2(
    entry: Entry, profiles: Map<string, ProfileSpec>, read: BlockRead,
    metricEntries: Entry[] = []): Entity {
  const name = idOf(entry.name);
  const where = entityLocation(read.version, name);
  const unsupportedMetadata =
      storedExtendedMetadataError(entry, 'entity', read.version);
  if (unsupportedMetadata) throw new Error(unsupportedMetadata);
  const schemaFields = asArray(aspectData(entry, 'schema').fields)
                           .filter(fd => typeof fd?.name === 'string');
  const declared = new Set<string>(schemaFields.map(fd => fd.name));
  checkSemanticExtensionsPaths(entry, where, declared);
  if (kcMetadataEnabled()) {
    for (const [path] of aspectsOf(entry.aspects, EXTENDED_METADATA_ASPECT)) {
      const field = schemaFieldOf(path);
      if (!field || !declared.has(field)) {
        const at = path ? `path ${keyText(path)}` : 'the entry root';
        throw extendedMetadataError(
            where,
            `'${EXTENDED_METADATA_ASPECT}' aspect at ${at} does not match a declared field`);
      }
    }
  }
  const data = aspectData(entry, 'semantic-entity');
  const records =
      asArray(aspectData(entry, 'sql-expressions').fieldExpressions);
  for (const p of asArray(data.profiles)) {
    const bound = records.filter(r => r?.qualifier === p?.name);
    const boundFields = [...new Set(
        bound.map(r => r?.name)
            .filter((f): f is string => typeof f === 'string' && f !== ''))];
    profiles.get(p?.name)?.entities.push(compact({
      name,
      source: p.source?.resource,
      primaryKey: nonEmpty(stringList(p.primaryKey?.fields)),
      uniqueKeys: nonEmpty(uniqueKeysOf(p)),
      fields: nonEmpty(boundFields.map(
          f => ({
            name: f,
            ...expressionOf(
                bound.filter(r => r?.name === f),
                `profile '${p.name}': entity '${name}': field '${f}'`),
          }))),
      fieldsExclude: nonEmpty(stringList(p.excludedFields)),
    }));
  }
  const inline = records.filter(r => !r?.qualifier);
  const source = data.source?.resource;
  return compact({
    name,
    dataSource: typeof source === 'string' ? sourceToDataSource(source) : '',
    authoredSource: source,
    keys: stringList(data.primaryKey?.fields),
    uniqueKeys: nonEmpty(uniqueKeysOf(data)),
    extends: nonEmpty(stringList(data.extends)),
    abstract: data.abstract === true || undefined,
    fields: withRebindings(
        schemaFields.map(fd => readFieldV2(entry, name, fd, inline, read)),
        inline, name),
    metrics: nonEmpty(metricEntries.map(e => readMetricV2(e, read, name))),
    ...objectPropertiesV2(
        entry, '', data.synonyms, entry.entrySource?.description,
        where, read),
  });
}


// `fields` plus a field for each name `records` hold that `fields` lack: an
// inherited field the entity only rebinds. Each keeps the place its records
// give it.
function withRebindings(
    fields: Field[], records: any[], entity: string): Field[] {
  const position = (name: string) => records.findIndex(r => r?.name === name);
  const out = [...fields];
  for (const name of new Set(records.map(r => r?.name))) {
    if (typeof name !== 'string' || !name) continue;
    if (fields.some(f => f.name === name)) continue;
    const at = out.findIndex(f => position(f.name) > position(name));
    out.splice(at < 0 ? out.length : at, 0, {
      name,
      ...expressionOf(
          records.filter(r => r?.name === name), fieldLocation(entity, name)),
    });
  }
  return out;
}


// Rebuilds a field from its schema record `fd`, the entity's sql-expressions
// `records` that name no profile, and its aspects at its path.
function readFieldV2(
    entry: Entry, entity: string, fd: any, records: any[],
    read: BlockRead): Field {
  const isTime = fd.annotations?.is_time;
  const where = fieldLocation(entity, fd.name);
  return compact({
    name: fd.name,
    ...expressionOf(records.filter(r => r?.name === fd.name), where),
    type: dataTypeOf(fd.dataType),
    dimension: fd.semantic === 'DIMENSION' || isTime !== undefined ?
        compact(
            {isTime: isTime === undefined ? undefined : isTime === 'true'}) :
        undefined,
    label: fd.annotations?.label || undefined,
    ...objectPropertiesV2(
        entry, `Schema.${fd.name}`, fd.synonyms, fd.description, where, read),
    ...extendedMetadataProperties(entry, `Schema.${fd.name}`, 'field', where),
  });
}


// Rebuilds a metric. For an entity-scoped metric (`ownerName` set), its entity
// is `ownerName` with no `authoredEntity`. For a model-level metric, its entity
// is the one push stored, declared or derived, and pull writes it back as
// declared.
function readMetricV2(
    entry: Entry, read: BlockRead, ownerName?: string): Metric {
  const name = idOf(entry.name);
  const where = metricLocation(name, ownerName);
  const unsupportedMetadata =
      storedExtendedMetadataError(entry, 'metric', read.version, ownerName);
  if (unsupportedMetadata) throw new Error(unsupportedMetadata);
  checkSemanticExtensionsPaths(entry, where);
  if (kcMetadataEnabled()) {
    for (const [path] of aspectsOf(entry.aspects, EXTENDED_METADATA_ASPECT)) {
      if (path !== '') {
        throw extendedMetadataError(
            where,
            `'${EXTENDED_METADATA_ASPECT}' aspect at path ${keyText(path)} is not at the entry root`);
      }
    }
  }
  const data = aspectData(entry, 'semantic-metric');
  const entity = ownerName ??
      (typeof data.entity === 'string' ? data.entity : undefined);
  return compact({
    name,
    ...expressionOf(
        asArray(aspectData(entry, 'sql-expressions').expressions), where),
    type: dataTypeOf(data.dataType),
    entity,
    authoredEntity: ownerName ? undefined : entity,
    ...objectPropertiesV2(
        entry, '', data.synonyms, entry.entrySource?.description,
        where, read),
    ...extendedMetadataProperties(entry, '', 'metric', where),
  });
}


const KC_TO_CARDINALITY = new Map<string, RelationshipCardinality>([
  ['MANY_TO_ONE', 'ManyToOne'],
  ['ONE_TO_MANY', 'OneToMany'],
  ['ONE_TO_ONE', 'OneToOne'],
]);

function storedCardinalityError(
    name: string, data: Record<string, any>): string|undefined {
  if (kcMetadataEnabled()) {
    return undefined;
  }
  if (typeof data.cardinality === 'string' &&
      KC_TO_CARDINALITY.has(data.cardinality)) {
    return `relationship '${name}': stored 'cardinality' (${
        data.cardinality}) is not supported by this kcmd yet`;
  }
  return undefined;
}

const EXTENDED_METADATA_ASPECT = 'semantic-extended-metadata';
const SEMANTIC_EXTENSIONS_ASPECT = 'semantic-extensions';
const ENTITY_METRIC_ID_RE = /^[^/]+\/entities\/([^/]+)\/metrics\/([^/]+)$/;

// Throws when `entry` carries a `semantic-extensions` aspect at a path the
// reader does not attach. Entities allow the entry root and `Schema.<field>`
// for declared fields in `allowedFields`. Other entries allow only the root.
function checkSemanticExtensionsPaths(
    entry: Entry, where: string, allowedFields?: ReadonlySet<string>): void {
  for (const [path, aspect] of aspectsOf(
           entry.aspects, SEMANTIC_EXTENSIONS_ASPECT)) {
    if (path === '') continue;
    const field = allowedFields ? schemaFieldOf(path) : undefined;
    if (field && allowedFields!.has(field)) continue;
    const vendors = [...new Set(
        asArray(aspect.data?.customExtensions)
            .map(x => x?.vendorName)
            .filter((v): v is string => typeof v === 'string' && v !== ''))];
    const vendorText = vendors.length === 1 ?
        ` (vendor ${keyText(vendors[0])})` :
        vendors.length > 1 ?
        ` (vendors ${vendors.map(keyText).join(', ')})` :
        '';
    const why = allowedFields ?
        'does not match a declared field' :
        'is not at the entry root';
    throw new Error(
        `${where}: its stored '${SEMANTIC_EXTENSIONS_ASPECT}' aspect at path ` +
        `${keyText(path)}${vendorText} ${why}; fix or remove the aspect in ` +
        'Knowledge Catalog');
  }
}

const schemaFieldOf = (path: string): string|undefined =>
    path.startsWith('Schema.') && path.length > 'Schema.'.length ?
    path.slice('Schema.'.length) :
    undefined;

const entityLocation = (
    version: SemanticModel['version']|undefined, entity: string): string =>
    `${entityWord(version)} ${keyText(entity)}`;
const fieldLocation = (entity: string, field: string): string =>
    `field ${keyText(`${entity}.${field}`)}`;
const metricLocation = (name: string, owner?: string): string =>
    `metric ${keyText(owner ? `${owner}.${name}` : name)}`;

const extendedMetadataError = (where: string, why: string): Error => new Error(
    `${where}: its stored ${why}; fix or remove the aspect in Knowledge Catalog`);

function extendedMetadataLocation(
    entry: Entry, kind: 'entity'|'metric', path: string,
    version?: SemanticModel['version'], ownerName?: string): string {
  if (kind === 'entity') {
    const entity = idOf(entry.name);
    const field = schemaFieldOf(path);
    if (field) return fieldLocation(entity, field);
    const base = entityLocation(version, entity);
    return path === '' ? base : `${base} (path ${keyText(path)})`;
  }
  const match = ownerName === undefined ?
      ENTITY_METRIC_ID_RE.exec(entryIdOf(entry.name)) :
      null;
  const owner = ownerName ?? match?.[1];
  const name = match?.[2] ?? idOf(entry.name);
  const base = metricLocation(name, owner);
  return path === '' ? base : `${base} (path ${keyText(path)})`;
}

function storedExtendedMetadataError(
    entry: Entry, kind: 'entity'|'metric',
    version?: SemanticModel['version'], ownerName?: string): string|undefined {
  if (kcMetadataEnabled()) return undefined;
  const [first] = aspectsOf(entry.aspects, EXTENDED_METADATA_ASPECT);
  if (!first) return undefined;
  const where =
      extendedMetadataLocation(entry, kind, first[0], version, ownerName);
  return `${where}: stored '${EXTENDED_METADATA_ASPECT}' is not supported by ` +
      `this kcmd yet`;
}

/**
 * Returns true when pushing over `anchor` must check stored entries for
 * unsupported `cardinality` or `semantic-extended-metadata`.
 */
export function needsStoredMetadataCheck(anchor: Entry): boolean {
  if (kcMetadataEnabled()) return false;
  const version = storedSpecVersion(anchor);
  return typeof version === 'string' && isStoredVersion(version);
}

/**
 * Returns an error when a stored 0.3.0 entry holds a recognized `cardinality`
 * or an attached `semantic-extended-metadata` aspect while metadata storage
 * (`kcMetadataEnabled()`) is off.
 */
export function unsupportedStoredMetadataError(
    anchor: Entry, entry: Entry): string|undefined {
  if (!needsStoredMetadataCheck(anchor)) return undefined;
  const version = storedSpecVersion(anchor) as SemanticModel['version'];
  switch (semanticType(entry)) {
    case 'semantic-relationship':
      return storedCardinalityError(
          idOf(entry.name), aspectData(entry, 'semantic-relationship'));
    case 'semantic-entity':
      return storedExtendedMetadataError(entry, 'entity', version);
    case 'semantic-metric':
      return storedExtendedMetadataError(entry, 'metric', version);
    default:
      return undefined;
  }
}

// Rebuilds a relationship, and adds each named profile's join columns to
// `profiles`. A name holds no '/', so the last segment of the entry id, after
// `<model>/relationships/`, is the name as written.
function readRelationshipV2(
    entry: Entry, profiles: Map<string, ProfileSpec>,
    read: BlockRead): Relationship {
  const name = idOf(entry.name);
  const where = `relationship ${keyText(name)}`;
  checkSemanticExtensionsPaths(entry, where);
  const data = aspectData(entry, 'semantic-relationship');
  for (const p of asArray(data.profiles)) {
    profiles.get(p?.name)?.relationships.push({
      name,
      fromColumns: stringList(p.sourceFields),
      toColumns: stringList(p.targetFields),
    });
  }
  const unsupportedCardinality = storedCardinalityError(name, data);
  if (unsupportedCardinality) throw new Error(unsupportedCardinality);
  const cardinality = typeof data.cardinality === 'string' ?
      KC_TO_CARDINALITY.get(data.cardinality) :
      undefined;
  return compact({
    name,
    source:
        {entity: data.source?.name, columns: stringList(data.source?.fields)},
    destination:
        {entity: data.target?.name, columns: stringList(data.target?.fields)},
    cardinality,
    ...objectPropertiesV2(
        entry, '', data.synonyms, entry.entrySource?.description,
        where, read),
  });
}


// What the readers below need to read an object's stored extension blocks:
// the model's stored version.
interface BlockRead {
  version: SemanticModel['version'];
}


// An object's `description`, ai_context and extension blocks, read from its
// aspects on `entry` at `path`, which is `Schema.<field>` for a field and
// empty otherwise. `synonyms` come from the object's own aspect. A part with
// nothing in it is undefined, and custom members are sorted by name. `where`
// names the object in an error about its extension blocks (see
// storedBlocks).
function objectPropertiesV2(
    entry: Entry, path: string, synonyms: unknown,
    description: string|undefined, where: string,
    read: BlockRead): Pick<Entity, 'description'|'aiContext'|'customExtensions'> {
  const guidelines = aspectDataOf(entry.aspects, 'guidelines', path);
  // Knowledge Catalog's own guidelines are not part of the model.
  const authored = guidelines.userManaged !== false ? guidelines : {};
  const data = isRecord(authored.data) ? authored.data : undefined;
  if (data && Object.hasOwn(data, '__proto__')) {
    throw new Error(
        `${where}: its stored 'guidelines' aspect has custom ai_context ` +
        `member '__proto__', which is not supported; rename or remove it ` +
        'in Knowledge Catalog');
  }
  const members = Object.keys(data ?? {}).sort();
  const ai: AiContext = compact({
    instructions: authored.instructions || undefined,
    synonyms: nonEmpty(stringList(synonyms)),
    examples: nonEmpty(stringList(
        asArray(aspectDataOf(entry.aspects, 'overview', path).examples)
            .map(x => x?.content))),
    additionalProperties: members.length ?
        Object.fromEntries(members.map(m => [m, data![m]])) :
        undefined,
  });
  return {
    description,
    aiContext: Object.keys(ai).length ? ai : undefined,
    customExtensions: nonEmpty(storedBlocks(
        asArray(aspectDataOf(entry.aspects, 'semantic-extensions', path)
                    .customExtensions),
        where, read)),
  };
}

// Reads a field or metric's displayName and extendedMetadata from its
// semantic-extended-metadata aspect at `path` (`Schema.<field>` for a field,
// empty for a metric). Checks keys in sorted order so errors and output stay
// deterministic. Throws on non-object `data`, unknown keys, wrong-kind keys,
// wrong value types, or unsupported enum values. Callers call
// storedExtendedMetadataError first.
function extendedMetadataProperties<K extends 'field'|'metric'>(
    entry: Entry, path: string, kind: K, where: string): {
  displayName?: string;
  extendedMetadata?: K extends 'field' ? FieldExtendedMetadata :
                                         MetricExtendedMetadata;
} {
  if (!kcMetadataEnabled()) return {};
  const aspect = aspectOf(entry.aspects, EXTENDED_METADATA_ASPECT, path);
  if (!aspect || aspect.data === undefined) return {};
  const stop = (why: string) => extendedMetadataError(where, why);
  const data: unknown = aspect.data;
  if (!isRecord(data)) {
    throw stop(`'${EXTENDED_METADATA_ASPECT}' aspect data is not an object`);
  }
  const propStop = (prop: string, why: string) =>
      stop(`'extendedMetadata' property '${prop}' ${why}`);
  const readEnum = (
      prop: string, val: unknown, want: 'field'|'metric',
      allowed: readonly string[]) => {
    if (kind !== want) throw propStop(prop, `applies only to a ${want}`);
    if (typeof val !== 'string') throw propStop(prop, 'must be a string');
    if (!allowed.includes(val)) {
      throw propStop(prop, `has unsupported value ${keyText(val)}`);
    }
    return val;
  };
  let displayName: string|undefined;
  let extendedMetadata: Record<string, unknown>|undefined;
  for (const key of Object.keys(data).sort()) {
    const val = data[key];
    if (key === 'displayName') {
      if (typeof val !== 'string') {
        throw stop(`'${EXTENDED_METADATA_ASPECT}' property 'displayName' must be a string`);
      }
      // Treat '' as absent to match loader.ts and knowledge_catalog.ts.
      displayName = val || undefined;
    } else if (key === 'extendedMetadata') {
      if (!isRecord(val)) {
        throw stop(`'${EXTENDED_METADATA_ASPECT}' property 'extendedMetadata' must be an object`);
      }
      const out: Record<string, unknown> = {};
      for (const prop of Object.keys(val).sort()) {
        const propVal = val[prop];
        switch (prop) {
          case 'group_labels':
            if (!Array.isArray(propVal) ||
                !propVal.every((s): s is string => typeof s === 'string')) {
              throw propStop(prop, 'must be a list of strings');
            }
            out.groupLabels = [...propVal];
            break;
          case 'hidden':
            if (typeof propVal !== 'boolean') {
              throw propStop(prop, 'must be a boolean');
            }
            out.hidden = propVal;
            break;
          case 'default_aggregation':
            out.defaultAggregation =
                readEnum(prop, propVal, 'field', FIELD_DEFAULT_AGGREGATIONS);
            break;
          case 'default_time_granularity':
            out.defaultTimeGranularity = readEnum(
                prop, propVal, 'field', FIELD_DEFAULT_TIME_GRANULARITIES);
            break;
          case 'desired_direction':
            out.desiredDirection =
                readEnum(prop, propVal, 'metric', METRIC_DESIRED_DIRECTIONS);
            break;
          default:
            throw stop(`'extendedMetadata' has unsupported property ${keyText(prop)}`);
        }
      }
      if (Object.keys(out).length) extendedMetadata = out;
    } else {
      throw stop(`'${EXTENDED_METADATA_ASPECT}' aspect has unsupported property ${keyText(key)}`);
    }
  }
  return compact({
    displayName,
    extendedMetadata: extendedMetadata as any,
  });
}


// The extension blocks of the object `where` names, in stored order, from
// `records`, the records of its semantic-extensions aspect. Each record holds
// its data as JSON text (see extensionsAspectData), which is read back into a
// mapping. A record a pulled file cannot hold throws, naming the object, the
// vendor and why: one with an empty vendor name, which Dataplex gives as none;
// a GOOGLE record, which kcmd push never stores, so another writer stored it;
// and one whose data storedBlockData does not read. When the object holds more
// than one record, the error names the record's entry, as the load names a
// block's entry.
// spec.md:755 says consumers must preserve extension data they do not
// understand, so the read stops rather than leave the record out, which a
// push from the pulled file would then remove from Knowledge Catalog. The
// error names no command and ends with no full stop, since push reads the
// catalog this way too, to check it for changes since the last sync.
function storedBlocks(
    records: any[], where: string, read: BlockRead): CustomExtension[] {
  const blocks: CustomExtension[] =
      records.map(x => ({vendorName: x?.vendorName, data: x?.data}));
  const stop = (why: string) => new Error(
      `${where}: ${why}; fix or remove the block in Knowledge Catalog`);
  return blocks.map((block, i) => {
    const at = blocks.length > 1 ?
        ` at entry ${i + 1} of 'nonportable_extensions'` :
        '';
    if (!block.vendorName) {
      throw stop(`its stored extension block${at} has an empty vendor ` +
                 `name, which a '${read.version}' document does not take`);
    }
    if (isGoogleVendor(block.vendorName)) {
      throw stop(
          `its stored extension block${at} has the vendor name '${
              block.vendorName}', which kcmd keeps for its own blocks`);
    }
    const stored = storedBlockData(block.data);
    if ('problem' in stored) {
      throw stop(`the stored data of its '${block.vendorName}' extension ` +
                 `block${at} ${stored.problem}`);
    }
    return {...block, data: stored.data};
  });
}


// The mapping that `text`, the stored data of an extension block of a 0.3.0
// model, holds as JSON text, or what keeps it from giving one: data that is
// not JSON text of an object, JSON text that sets a key twice, or an object
// holding a value the load refuses, such as a number pull would write with
// another value than its text (see block_data.ts). The numbers are checked
// against the text read as YAML (see jsonTextData).
function storedBlockData(text: unknown):
    {data: Record<string, unknown>}|{problem: string} {
  let data: unknown;
  try {
    data = typeof text === 'string' ? JSON.parse(text) : undefined;
  } catch {
    // Not JSON, which is reported below.
  }
  if (!isRecord(data)) return {problem: 'is not JSON text of an object'};
  const written = jsonTextData(text as string, data);
  if ('problem' in written) return written;
  const problem =
      blockDataProblem(data, true, written.document.contents, true);
  return problem ? {problem: problem.problem} : {data};
}


// `text`, JSON text that holds the data of an extension block, read as YAML
// so its numbers can be checked against their text (see block_data.ts), or
// what keeps it from being read. JSON is YAML, apart from a bare carriage
// return, which JSON reads as a space and YAML does not; it is read as a line
// break, which changes no string, since JSON allows no raw control character
// inside a string. JSON text that sets a key twice is refused, naming the
// key (see keyText): RFC 8259 leaves which value counts open, and pull keeps
// no value in place of another (spec.md:755). YAML that does not read `text` as
// `parsed`, the value JSON.parse gives it, is refused too. No such JSON text
// is known, so that is a guard.
function jsonTextData(text: string, parsed: unknown):
    {document: yaml.Document}|{problem: string} {
  const lines = text.replace(/\r/g, '\n');
  const document = yaml.parseDocument(lines, YAML_OPTIONS);
  const twice = document.errors.find(err => err.code === 'DUPLICATE_KEY');
  if (twice) {
    const key = /^"(?:[^"\\]|\\.)*"/.exec(lines.slice(twice.pos[0]))?.[0];
    return {
      problem: key ? `sets the key ${keyText(JSON.parse(key))} twice` :
                     'sets a key twice',
    };
  }
  return document.errors.length || !isDeepStrictEqual(document.toJS(), parsed) ?
      {problem: 'is JSON text whose numbers kcmd cannot check'} :
      {document};
}


// The expression `records` hold, read as the loader reads it. A record with no
// dialect is portable `sql` and records with a dialect are
// `nonportable_dialects` in stored order. Empty when there is no record.
function expressionOf(
    records: any[], where: string):
    Partial<Pick<Field, (typeof FIELD_BINDING_KEYS)[number]>> {
  if (!records.length) return {};
  const portable = records.filter(r => !r?.dialect);
  if (portable.length > 1) {
    throw new Error(
        `${where}: its stored 'sql-expressions' aspect has ${
            portable.length} dialect-free portable SQL records; fix or ` +
        'remove the extra record in Knowledge Catalog');
  }
  const nonportable = records
      .filter(r => r?.dialect)
      .map(r => ({dialect: r.dialect, expression: r.sql}));
  const doc = compact({
    sql: portable[0]?.sql,
    nonportable_dialects: nonEmpty(nonportable),
  });
  return readFieldExpression(doc, where, DEFAULT_DIALECT, () => undefined);
}


// The overview sidecar each of `entries` holds in its overview, by entry id:
// its content, contentType and links. An entry with none of the three has
// none.
function overviewSidecars(entries: Entry[]): Map<string, OverviewSidecar> {
  const out = new Map<string, OverviewSidecar>();
  for (const entry of entries) {
    const {content, contentType, links} = aspectData(entry, 'overview');
    const sidecar = compact({
      content: content || undefined,
      contentType,
      links: nonEmpty(asArray(links)),
    });
    if (Object.keys(sidecar).length) out.set(entryIdOf(entry.name), sidecar);
  }
  return out;
}


// The unique keys of a semantic-entity aspect or one of its profile records.
function uniqueKeysOf(data: any): string[][] {
  return asArray(data?.uniqueConstraints)
      .map(u => stringList(u?.fields))
      .filter(k => k.length);
}


// The IR datatype a second-generation `dataType` names, normalized ignoring
// ASCII letter case. Opaque, stored for an object with no datatype, reads as
// none.
function dataTypeOf(dataType: unknown): DataType|undefined {
  const canonical = canonicalDataType(dataType);
  return canonical && canonical !== 'Opaque' ? canonical : undefined;
}


// `entries` sorted by the last segment of their entry ids. One model's entries
// of one kind differ only in the name of the object each holds, so this is
// name order.
function sortedByName(entries: Entry[]): Entry[] {
  return [...entries].sort((a, b) => {
    const [x, y] = [idOf(a.name), idOf(b.name)];
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

// `entries` sorted by displayName (falling back to entry ID), with entry ID as
// tie-breaker. Used for actions and constraints whose entry IDs may differ from
// their authored names after sanitization.
function sortedByDisplayName(entries: Entry[]): Entry[] {
  return [...entries].sort((a, b) => {
    const [ax, bx] = [
      a.entrySource?.displayName || idOf(a.name),
      b.entrySource?.displayName || idOf(b.name),
    ];
    if (ax !== bx) return ax < bx ? -1 : 1;
    const [ai, bi] = [idOf(a.name), idOf(b.name)];
    return ai < bi ? -1 : ai > bi ? 1 : 0;
  });
}


// The bare `semantic-*` type of an entry, matched by entryType suffix so the
// system-type project/location need not be known. Returns undefined for entries
// that are not part of a semantic model.
function semanticType(entry: Entry): 'semantic-model'|'semantic-entity'|
    'semantic-metric'|'semantic-relationship'|undefined {
  for (const t
           of ['semantic-model', 'semantic-entity', 'semantic-metric',
               'semantic-relationship'] as const) {
    if (entry.entryType?.endsWith(`/entryTypes/${t}`)) return t;
  }
  return undefined;
}


// The `data` payload of an entry's aspect of the given bare type, at the
// entry itself. See aspectDataOf.
function aspectData(entry: Entry, type: string): Record<string, any> {
  return aspectDataOf(entry.aspects, type);
}


// Every `[path, aspect]` matching bare `type`, matched by the key's `.<type>`
// suffix or `aspectType`'s `/aspectTypes/<type>` suffix, sorted by path then
// key.
function aspectsOf(
    aspects: Record<string, Aspect>|undefined,
    type: string): Array<[string, Aspect]> {
  const out: Array<[string, Aspect, string]> = [];
  for (const [key, aspect] of Object.entries(aspects ?? {})) {
    const at = key.indexOf('@');
    const ref = at < 0 ? key : key.slice(0, at);
    const keyPath = at < 0 ? '' : key.slice(at + 1);
    if (ref.endsWith(`.${type}`) ||
        aspect.aspectType?.endsWith(`/aspectTypes/${type}`)) {
      out.push([aspect.path || keyPath, aspect, key]);
    }
  }
  return out
      .sort(
          (a, b) => a[0] < b[0] ? -1 :
              a[0] > b[0]       ? 1 :
              a[2] < b[2]       ? -1 :
              a[2] > b[2]       ? 1 :
                                  0)
      .map(([path, aspect]) => [path, aspect]);
}


// The aspect of bare `type` at `path` (empty for the entry root,
// `Schema.<field>` for a field), or undefined when absent.
function aspectOf(
    aspects: Record<string, Aspect>|undefined, type: string,
    path = ''): Aspect|undefined {
  return aspectsOf(aspects, type).find(([p]) => p === path)?.[1];
}


// The `data` payload of an aspect of bare `type` at `path`, or an empty object
// when the aspect is absent.
function aspectDataOf(
    aspects: Record<string, Aspect>|undefined, type: string,
    path = ''): Record<string, any> {
  return aspectOf(aspects, type, path)?.data ?? {};
}


// The id segment of a full entry resource name (after the last '/').
function idOf(name: string): string {
  return name.split('/').pop() ?? name;
}


function asArray(value: any): any[] {
  return Array.isArray(value) ? value : [];
}


// The non-empty strings of an array value, dropping non-string and empty
// entries.
function stringList(value: any): string[] {
  return asArray(value).filter(
      (s): s is string => typeof s === 'string' && s !== '');
}
