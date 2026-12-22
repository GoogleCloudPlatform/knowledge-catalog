// Applies a chosen binding profile to a logical semantic model, and prunes what
// the resulting binding cannot answer.
//
// A model is authored as ONE logical declaration (entities, fields,
// relationships, metrics, the grain, and the graph shape) plus zero or more
// BINDING PROFILES that supply the physical facets it leaves open: each entity's
// `source`, each field's column (`expression`) and each action's `executor`.
// `kcmd push` applies the profile each deployment names to the logical model
// BY NAME and deploys the result. See docs/semantic-model/profiles.md.
//
// Two passes live here:
//   - applyProfile applies a profile, read into a ProfileSpec, to a loaded
//     model. Push, `kcmd profiles`, the runtime and the profile checks apply a
//     profile file this way, and a profile held in memory is applied the same
//     way. Push, `kcmd profiles` and the runtime start at profileForDocument,
//     which finds the profile by name and loads the model file on its own
//     (applyToDocument). A file is read with loadProfileFile.
//     applyProfileSpec then checks what the profile may set
//     (profileApplyError), sets the values (applyBindings) and gives the
//     warnings (warningsAfterProfile). applyProfile and applyProfileFile take
//     the same steps for a model already loaded, and the completeness check
//     applies the bindings with applyBindings.
//   - pruneUnavailable runs over the loaded IR and drops excluded entities
//     (keeping concrete supertypes of surviving subtypes as label-only
//     ancestors), relationships touching excluded entities, unbound or excluded
//     fields, fields that read them, and metrics whose expression reads any of
//     them, returning the pruned model and a per-profile availability report.
//     In 0.2.0dev, keys and join columns are physical columns rather than
//     fields, so pruning fields alone does not remove an entity or a
//     relationship; in 0.3.0, completeness forbids excluding key or join fields.

import {deploymentTargetKey, graphDeploymentProfiles} from './deployment_target';
import {ossie03FieldProblems, queryProblem, selfReferences} from './expression_checks';
import {Action, allMetrics, checkedJoinSides, coversKey, Entity, expressionDialectFor, expressionForDialect, Field, FIELD_BINDING_KEYS, hasUsableKey, isFieldBound, isOssie03Version, Metric, OSSIE_SQL, ProfileEntityBinding, ProfileRelationshipBinding, ProfileSpec, Relationship, sameBinding, SemanticModel, SqlDialect} from './ir';
import {article, cloudSqlTableOf, COMMA_ADVICE, databaseOf, DEFAULT_DIALECT, DIALECT_OF_ENTRY_TYPE, DIALECT_OF_FQN_PREFIX, dialectLookupKey, entitiesWord, entityAndMetricWarnings, entityWord, expressionDocOf, ExpressionForm, expressionFormFor, flavorOf, FormatVersion, googleBlockProfiles, inferMetricEntities, inheritedNoSqlProblems, isRecord, joinKeyLoadWarnings, joinLengthMessage, listed, LoadOptions, loadSemanticModels, ModelDocument, modelDocumentError, modelFileKeysAt, noSqlReason, parseExecutor, parseFieldBinding, parseFieldExpression, parseSource, plural, readFieldExpression, rejectInvalidGoogleKeyEntries, SemanticModelError, skipBigQueryAggWarning, spannerDatabaseOf, tableSourceProblem, thirdPartyEntryOf, validate03KeyEntries, verifiedSourceDialects, writtenSource} from './loader';
import {DeclaredNames, declaredName, fieldCaseErrors, isRegularOssieIdentifier, lowerAscii, NameLookup, qualifierCaseError, QuotedMatch, unquoteOssieIdentifier, upperQuotedSpellings} from './names';
import {ancestorsOf, declaredConceptFields, declaredFieldNames, EntityFieldNames, InheritanceError, keptAncestorNames, resolveInheritance, survivingModel} from './resolve_inheritance';
import {columnReferences, columnsForSource, columnsWithoutDialect, entitiesReached, entryQuotedMatch, fieldsReadOn, holdsSubquery, isColumnName, qualifiedEntitiesIn, selfReferenceMessage} from './sql_expr_utils';
import {EntityMetricsIndex, entityMetricsIndex, loadedSqlEngine, ossieAggMetricRefs, ossieColumns, ossieMetricSql, SqlColumn} from './sql_parser';
import {bigQueryTranslation, spannerTranslation} from './transpile';
import {documentValue, yamlErrorMessage} from './yaml_options';

// The implicit profile: the inline bindings already in the model document (the
// combined single-file form).
export const DEFAULT_PROFILE = 'default';

// Keys a profile may carry at each level. A key the model file takes at the
// same level is a logical declaration the model owns; setting it in a profile
// is rejected so swapping a profile can move data but never change what the
// model means. Any other key is unknown.
export const PROFILE_FILE_KEYS = new Set([
  'name', 'entities', 'entities_exclude', 'relationships', 'metrics_exclude',
  'actions',
]);
const PROFILE_ENTITY_KEYS = new Set([
  'name', 'source', 'primary_key', 'unique_keys', 'fields', 'fields_exclude',
]);
const PROFILE_RELATIONSHIP_KEYS =
    new Set(['name', 'from_columns', 'to_columns']);
const PROFILE_FIELD_KEYS = new Set(['name', 'expression']);
const PROFILE_ACTION_KEYS = new Set(['name', 'executor']);

// A deep copy in which every node is its own object. structuredClone keeps a
// YAML anchor and its aliases as one object, so an edit through one alias
// would change every node that shares it.
export function plainCopy(value: unknown): any {
  if (Array.isArray(value)) return value.map(plainCopy);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, plainCopy(v)]));
  }
  return value;
}

function notAllowed(where: string, key: string): string {
  return `${where} sets '${key}', which a profile may not set; a profile ` +
      `carries only physical bindings, and the logical model owns everything ` +
      `else`;
}


// One profile's availability outcome: the fields it leaves unbound, and the
// building blocks that fall with them.
export interface AvailabilityReport {
  profile: string;
  unboundFields: string[];  // "Entity.field"
  excludedFields: string[];  // The unbound fields the profile excludes.
  // Concrete entities excluded by the binding profile (including those
  // retained in the pruned model as label-only ancestors).
  droppedEntities: {name: string; reason: string}[];
  // `field` is the unavailable field the metric reads (directly, or through
  // `via`, an entity-scoped metric dropped via AGG), as "Entity.field", when
  // that is why it is dropped.
  droppedMetrics: {name: string; reason: string; field?: string; via?: string}[];
  // Relationships whose source or destination entity is excluded.
  droppedRelationships: {name: string; reason: string}[];
  // An action this profile cannot perform: it binds no executor for it.
  droppedActions: {name: string; reason: string}[];
  // A bound field that reads an unavailable field of its entity, directly or
  // through other fields, so it cannot be computed either. "Entity.field".
  droppedFields: {name: string; reason: string}[];
  // A field or metric whose SQL the parser cannot read, so the fields that SQL
  // reads were not checked. A metric is kept; a field is judged on what could
  // be read.
  warnings: string[];
}

/**
 * Returns a clone of `model` reduced to what `profileName` can answer: excluded
 * concrete entities (except label-only ancestors of non-excluded entities,
 * including abstract subtypes) and relationships touching them dropped; unbound
 * and excluded fields taken off their entities, with every field that reads
 * one of them, directly or through other fields; every excluded metric, every
 * metric on an excluded entity or reading an unavailable field, and in 0.3.0
 * every model-level metric whose `sql` calls `AGG(entity.metric)` on an
 * excluded or dropped entity-scoped metric dropped; and every action with no
 * executor dropped. A field counts whether the entity declares or inherits it.
 * What a field or metric reads comes from the text `dialect` evaluates (see
 * textsFor), while 0.3.0 `AGG(entity.metric)` dependencies always come from
 * `sql` even when a dialect entry is present (kcmd does not read `AGG` in
 * dialect entries). An omitted `dialect` is the dialect the model's sources
 * imply. When `dialect` is undefined, as when the sources are in systems of
 * different dialects or one names no system, every text counts. When it is
 * null, as when no lookup read the dialect, no text counts except for 0.3.0
 * `AGG` dependencies on `sql` and top-level metrics referencing excluded
 * entities.
 * The input is never mutated. The report names each dropped block and the
 * unbound field (and AGG target, when cascaded) that stops it, so a caller can
 * state the withheld coverage. A model with nothing unbound resolves unchanged.
 */
export function pruneUnavailable(
    model: SemanticModel, profileName: string,
    ...given: [dialect?: string|null|undefined]):
    {model: SemanticModel; report: AvailabilityReport} {
  const clone: SemanticModel = structuredClone(model);
  const byName = new Map((clone.entities ?? []).map(e => [e.name, e]));
  const excludedEntities = new Set(
      (clone.excludedEntities ?? []).filter(name => {
        const e = byName.get(name);
        return !!e && !e.abstract;
      }));
  delete clone.excludedEntities;
  const dialect = given.length ?
      given[0] :
      sourcesDialect({
        entities: (model.entities ?? []).filter(
            e => !excludedEntities.has(e.name)),
      });
  const report: AvailabilityReport = {
    profile: profileName,
    unboundFields: [],
    excludedFields: [],
    droppedEntities: [],
    droppedMetrics: [],
    droppedRelationships: [],
    droppedActions: [],
    droppedFields: [],
    warnings: [],
  };

  // Keep ancestors of non-excluded entities (including abstract subtypes) as
  // label-only; compute before inheritance resolution so dropped diamond
  // subtypes cannot break resolution for kept entities.
  const keptAncestors =
      keptAncestorNames(clone.entities ?? [], excludedEntities);
  const surviving = excludedEntities.size ?
      (clone.entities ?? []).filter(
          e => !excludedEntities.has(e.name) || keptAncestors.has(e.name)) :
      (clone.entities ?? []);

  // A field is bound when isFieldBound says so; otherwise it is unbound
  // (structurally absent under this profile). A field awaiting transpilation
  // (its column carried on the imported expression) or bound only through a
  // dialect list counts as bound, not dropped. The graph generators ask a
  // narrower question, whether the field has SQL for their engine, and leave
  // out a bound field that has none with a warning of their own.
  //
  // Availability is judged on each entity's resolved fields, declared plus
  // inherited, since a metric can read an inherited field as readily as a
  // declared one. A field the profile excludes on an entity is unavailable on
  // that entity.
  const unbound = new Set<string>();
  const resolved = resolvedEntities(
      excludedEntities.size ? {...clone, entities: surviving} : clone);
  // A reference resolves to a declared field when one matches, and is kept as
  // written otherwise. An entry of `fields_exclude` makes a field unavailable
  // only when it names a declared field exactly, so a reference that names no
  // declared field reaches no entry.
  const declared = declaredFieldNames(clone);
  for (const e of resolved) {
    // An abstract entity has no table and no bindings by design: it survives
    // only as a label on its subtypes (which bind its inherited fields on their
    // own tables). Its fields are legitimately column-less, so they are not
    // "unbound" in the pruning sense.
    if (e.abstract || excludedEntities.has(e.name)) continue;
    for (const f of e.fields ?? []) {
      if (!isFieldBound(f)) unbound.add(`${e.name}.${f.name}`);
    }
    for (const name of e.excludedFields ?? []) {
      if (!declared.get(e.name)?.names.has(name)) continue;
      unbound.add(`${e.name}.${name}`);
      report.excludedFields.push(`${e.name}.${name}`);
    }
  }
  report.unboundFields = [...unbound];

  // A field that reads an unavailable field of its entity is unavailable too,
  // and so is every field and metric that reads it in turn. Each field's
  // dependencies are read once, and only when something is unbound.
  const unavailable = new Set(unbound);
  const unreadable = new Set<string>();
  const dependencies = new Map<string, string[]>();
  if (unbound.size) {
    for (const e of resolved) {
      if (e.abstract || excludedEntities.has(e.name)) continue;
      for (const f of e.fields ?? []) {
        const key = `${e.name}.${f.name}`;
        if (unbound.has(key)) continue;
        dependencies.set(
            key,
            fieldDependencies(
                clone, e.name, f.name, declared.get(e.name)?.names ?? [],
                unreadable, dialect)
                .map(dep => `${e.name}.${dep}`));
      }
    }
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const [key, deps] of dependencies) {
      if (unavailable.has(key)) continue;
      const reached = deps.find(target => unavailable.has(target));
      if (reached) {
        unavailable.add(key);
        report.droppedFields.push(
            {name: key, reason: `reads ${reached}, which is unavailable`});
        grew = true;
      }
    }
  }
  for (const what of unreadable) {
    report.warnings.push(
        `${what}: kcmd could not read its SQL, so the fields it reads were ` +
        `not checked`);
  }

  // Take unbound and excluded fields off the entities that declare them. (A
  // bound field whose value is null still emits a column -- unbound is not
  // null.) A declaration that a descendant inherits stays, so the descendant
  // keeps the definition and whatever binding it has, and is marked excluded on
  // the declaring entity instead, since a binding is a fact about one table.
  for (const e of clone.entities ?? []) {
    // Keep an abstract entity's fields intact: they are column-less by design
    // and name the shared label's property set for the emitter (see above).
    // Excluded concrete entities are dropped below (or retained as label-only
    // ancestors for kept subtypes), so leave their field declarations intact.
    if (e.abstract || excludedEntities.has(e.name)) continue;
    // An inherited field that is unavailable on this entity is marked excluded
    // here, whether it is unbound, excluded, or reads such a field. Removing
    // this entity's line alone, or having none to remove, would let inheritance
    // hand back the ancestor's definition and binding.
    const inheritedUnavailable = [...declared.get(e.name)!.inherited].filter(
        name => unavailable.has(`${e.name}.${name}`));
    const excluded = new Set(e.excludedFields ?? []);
    const gone = (f: Field) => !isFieldBound(f) || excluded.has(f.name) ||
        unavailable.has(`${e.name}.${f.name}`);
    if (keptAncestors.has(e.name)) {
      const kept = (e.fields ?? []).filter(gone).map(f => f.name);
      if (kept.length) {
        e.excludedFields = [...new Set([...excluded, ...kept])];
      }
    } else {
      e.fields = (e.fields ?? []).filter(f => !gone(f));
    }
    if (inheritedUnavailable.length) {
      e.excludedFields =
          [...new Set([...(e.excludedFields ?? []), ...inheritedUnavailable])];
    }
  }

  const word = entityWord(clone);
  const words = entitiesWord(clone);
  for (const e of clone.entities ?? []) {
    if (excludedEntities.has(e.name)) {
      report.droppedEntities.push({name: e.name, reason: 'excluded'});
    }
  }

  const keptRels: Relationship[] = [];
  for (const r of clone.relationships ?? []) {
    const excludedEnds = [r.source.entity, r.destination.entity].filter(
        (n, i, a) => excludedEntities.has(n) && a.indexOf(n) === i);
    if (excludedEnds.length) {
      const noun = excludedEnds.length === 1 ? word : words;
      report.droppedRelationships.push({
        name: r.name,
        reason: `references excluded ${noun} ${
            excludedEnds.map(n => `'${n}'`).join(', ')}`,
      });
      continue;
    }
    keptRels.push(r);
  }
  clone.relationships = keptRels;

  // A metric is available when the profile does not exclude it, none of its
  // entities is excluded, every field it reads is available, and every
  // entity-scoped metric its 0.3.0 `sql` calls via AGG is available.
  // Joinability across entities is left to the query engine.
  const excludedMetrics = new Set(clone.excludedMetrics ?? []);
  delete clone.excludedMetrics;
  const excludedEntityLookup =
      excludedEntities.size ? new NameLookup(excludedEntities) : undefined;
  const fallbackCandidates = excludedEntityLookup && dialect === null ?
      possibleDialects(
          (clone.entities ?? []).filter(e => !excludedEntities.has(e.name))) :
      [];
  const warnUnread = (name: string, unread: number, total: number) => {
    if (!unread) return;
    report.warnings.push(
        unread === total ?
            `metric '${name}': kcmd could not read its SQL, so the fields it ` +
                `reads were not checked` :
            `metric '${name}': kcmd could not read some of its SQL, so the ` +
                `fields that SQL reads were not checked`);
  };
  const ossie03 = isOssie03Version(clone.version);
  // Build before pruning filters entity.metrics so dropped entity-scoped
  // metrics still resolve in model-level AGG(E.m) calls. In 0.3.0, `mt.sql` is
  // the defining semantic dependency for AGG(E.m) cascading even when a
  // dialect entry (such as BIGQUERY) holds the expanded aggregate.
  const entityMetrics = ossie03 ? entityMetricsIndex(clone.entities) : undefined;
  const droppedEntityMetrics = new Map<string, {reason: string; field?: string}>();
  const dropEntityMetric = (qName: string, entry: {reason: string; field?: string}) => {
    droppedEntityMetrics.set(qName, entry);
    report.droppedMetrics.push({name: qName, ...entry});
    return false;
  };
  for (const entity of clone.entities ?? []) {
    if (!entity.metrics?.length) continue;
    if (excludedEntities.has(entity.name)) {
      for (const mt of entity.metrics) {
        const qName = `${entity.name}.${mt.name}`;
        report.droppedMetrics.push({
          name: qName,
          reason: excludedMetrics.has(qName) ?
              'excluded' :
              `belongs to excluded ${word} '${entity.name}'`,
        });
      }
      entity.metrics = [];
      continue;
    }
    const ownFields = declared.get(entity.name)?.names ?? [];
    entity.metrics = entity.metrics.filter(mt => {
      const qName = `${entity.name}.${mt.name}`;
      if (excludedMetrics.has(qName)) return dropEntityMetric(qName, {reason: 'excluded'});
      const {fields, unread, total} = entityMetricFields(
          mt, ownFields, clone.version, dialect);
      const hit = [...unavailable].find(
          key => fields.some(f => key === `${entity.name}.${f}`));
      if (hit) {
        return dropEntityMetric(qName, {
          reason: `field ${hit} is ${unbound.has(hit) ? 'unbound' : 'unavailable'}`,
          field: hit,
        });
      }
      warnUnread(qName, unread, total);
      return true;
    });
  }
  if (excludedEntities.size) {
    const logicalParents = new Set([
      ...(clone.entities ?? []).flatMap(e => e.extends ?? []),
      ...(clone.nonLeafEntities ?? []),
    ]);
    delete clone.nonLeafEntities;
    clone.entities = surviving;
    const survivingParents = new Set(
        clone.entities.flatMap(e => e.extends ?? []));
    const retainedExcluded: string[] = [];
    const retainedNonLeaves: string[] = [];
    for (const e of clone.entities) {
      if (!e.abstract && logicalParents.has(e.name) &&
          !survivingParents.has(e.name)) {
        retainedNonLeaves.push(e.name);
      }
      if (!excludedEntities.has(e.name)) continue;
      retainedExcluded.push(e.name);
      clearEntityBinding(e);
    }
    if (retainedExcluded.length) clone.excludedEntities = retainedExcluded;
    if (retainedNonLeaves.length) clone.nonLeafEntities = retainedNonLeaves;
  }
  const keptMetrics: Metric[] = [];
  for (const mt of clone.metrics ?? []) {
    if (excludedMetrics.has(mt.name)) {
      report.droppedMetrics.push({name: mt.name, reason: 'excluded'});
      continue;
    }
    const entryColumns: Array<{
      columns: readonly SqlColumn[];
      quotedMatch: QuotedMatch;
    }> = [];
    const parsedPrimary: Array<{text: string; dialect: string}> = [];
    // A text with no SQL has nothing to read.
    const sources = textsOrSql(mt, dialect)
                        .filter(s => noSqlReason(s.text, s.dialect) === undefined);
    let unread = 0;
    let sqlAggRefs: ReturnType<typeof ossieAggMetricRefs>|undefined;
    for (const s of sources) {
      const parsed = readMetricColumns(mt, s, clone.version, entityMetrics);
      if (parsed) {
        if (parsed.aggRefs) sqlAggRefs = parsed.aggRefs;
        parsedPrimary.push(s);
        entryColumns.push(parsed);
      } else {
        unread++;
      }
    }
    const metricEntity = mt.authoredEntity ?? mt.entity;
    let fallbackUnread = 0;
    let fallbackTotal = 0;
    if (excludedEntityLookup) {
      const reason = excludedMetricReason(
          mt, metricEntity, entryColumns, parsedPrimary, sources.length > 0,
          dialect, excludedEntities, excludedEntityLookup, fallbackCandidates,
          clone, (failed, total) => {
            fallbackUnread = failed.length;
            fallbackTotal = total;
          }, entityMetrics);
      if (reason) {
        report.droppedMetrics.push({name: mt.name, reason});
        continue;
      }
    }
    const aggRefs = sqlAggRefs ??
        (ossie03 && mt.sql && noSqlReason(mt.sql, OSSIE_SQL) === undefined ?
             ossieAggMetricRefs(mt.sql, entityMetrics!) :
             []);
    const droppedAgg =
        aggRefs.find(r => droppedEntityMetrics.has(r.qualifiedName));
    if (droppedAgg) {
      const dropped = droppedEntityMetrics.get(droppedAgg.qualifiedName)!;
      report.droppedMetrics.push({
        name: mt.name,
        reason: dropped.reason === 'excluded' ?
            `metric ${droppedAgg.qualifiedName} is excluded` :
            `metric ${droppedAgg.qualifiedName} is unavailable: ${dropped.reason}`,
        via: droppedAgg.qualifiedName,
        ...(dropped.field !== undefined ? {field: dropped.field} : {}),
      });
      continue;
    }
    // An unqualified name reads a field of the metric's entity.
    const hit = firstUnboundReferenced(
        entryColumns.map(({columns, quotedMatch}) => ({
          columns: columns.map(
              c => c.qualifier === undefined && metricEntity ?
                  {...c, qualifier: metricEntity} :
                  c),
          quotedMatch,
        })),
        unavailable, declared);
    if (hit) {
      report.droppedMetrics.push({
        name: mt.name,
        reason: `field ${hit} is ${unbound.has(hit) ? 'unbound' : 'unavailable'}`,
        field: hit,
      });
      continue;
    }
    // A text the parser cannot read is skipped, so what it reads is unknown.
    if (sources.length) {
      warnUnread(mt.name, unread, sources.length);
    } else {
      warnUnread(mt.name, fallbackUnread, fallbackTotal);
    }
    keptMetrics.push(mt);
  }
  clone.metrics = keptMetrics;

  // An action is available only where a binding performs it. The executor is
  // the action's binding, so an action without one is unavailable for the same
  // reason a column-less field is: it is declared, and there is nothing here to
  // carry it out.
  const keptActions: Action[] = [];
  for (const a of clone.actions ?? []) {
    if (a.executor === undefined) {
      report.droppedActions.push(
          {name: a.name, reason: 'no executor is bound under this profile'});
      continue;
    }
    keptActions.push(a);
  }
  clone.actions = keptActions;

  return {model: clone, report};
}

function readMetricColumns(
    mt: Metric, s: {text: string; dialect: string},
    version: SemanticModel['version'],
    entityMetrics?: EntityMetricsIndex):
    {
      columns: readonly SqlColumn[];
      quotedMatch: QuotedMatch;
      aggRefs?: ReturnType<typeof ossieAggMetricRefs>;
      reached?: string[];
    }|undefined {
  const isOssieSql = isOssie03Version(version) && s.dialect === OSSIE_SQL;
  const ossie =
      isOssieSql && entityMetrics ? ossieMetricSql(s.text, entityMetrics) :
                                    undefined;
  const columns = isOssieSql ?
      (entityMetrics ? ossie?.columns : ossieColumns(s.text)?.columns) :
      columnReferences(s.text, s.dialect);
  if (!columns) return undefined;
  const matchDialect = s.dialect === OSSIE_SQL ?
      OSSIE_SQL :
      expressionDialectFor(mt, s.dialect as SqlDialect);
  return {
    columns,
    quotedMatch: entryQuotedMatch(version, matchDialect),
    ...(ossie ? {aggRefs: ossie.aggRefs, reached: ossie.reached} : {}),
  };
}

// Exclusion reason when `mt` is anchored to or references an excluded entity
// across active, candidate-dialect, and authored texts. Falls back to
// reserved-keyword/token-aware qualifier scanning when parsing fails, and
// reports unparseable fallback texts via `onFallbackUnread` when
// `hasPrimarySources` is false.
export function excludedMetricReason(
    mt: Metric, metricEntity: string|undefined,
    primaryColumns: ReadonlyArray<{
      columns: readonly SqlColumn[];
      quotedMatch: QuotedMatch;
      reached?: string[];
    }>,
    parsedPrimary: ReadonlyArray<{text: string; dialect: string}>,
    hasPrimarySources: boolean, dialect: string|null|undefined,
    excludedEntities: ReadonlySet<string>, excludedEntityLookup: NameLookup,
    fallbackCandidates: readonly string[],
    model: Pick<SemanticModel, 'version'|'messageFlavor'|'entities'>,
    onFallbackUnread?: (
        failed: ReadonlyArray<{text: string; dialect: string}>,
        total: number) => void,
    entityMetrics?: EntityMetricsIndex): string|undefined {
  const anchoredExcluded =
      metricEntity && excludedEntities.has(metricEntity) ? metricEntity :
                                                           undefined;
  const metricsIndex = entityMetrics ??
      (isOssie03Version(model.version) && model.entities ?
           entityMetricsIndex(model.entities) :
           undefined);
  const seen = new Set(parsedPrimary.map(s => `${s.dialect}\0${s.text}`));
  const extraTexts = [
    ...(dialect ? textsOrSql(mt, dialect) : []),
    ...fallbackCandidates.flatMap(d => textsOrSql(mt, d)),
    ...textsOrSql(mt, undefined),
  ];
  const parsedFallbackTexts = new Set<string>();
  const failedFallbackTexts =
      new Map<string, {text: string; dialect: string}>();
  const extraColumns: Array<{
    columns: readonly SqlColumn[];
    quotedMatch: QuotedMatch;
    reached?: string[];
  }> = [];
  const fallbackQualified: string[] = [];
  for (const s of extraTexts) {
    const pairKey = `${s.dialect}\0${s.text}`;
    if (seen.has(pairKey)) continue;
    seen.add(pairKey);
    if (noSqlReason(s.text, s.dialect) !== undefined) continue;
    const parsed = readMetricColumns(mt, s, model.version, metricsIndex);
    if (parsed) {
      parsedFallbackTexts.add(s.text);
      extraColumns.push(parsed);
    } else {
      const matchDialect = s.dialect === OSSIE_SQL ?
          OSSIE_SQL :
          expressionDialectFor(mt, s.dialect as SqlDialect);
      fallbackQualified.push(...qualifiedEntitiesIn(
          s.text, excludedEntityLookup, s.dialect,
          entryQuotedMatch(model.version, matchDialect)));
      if (!hasPrimarySources && !failedFallbackTexts.has(s.text)) {
        failedFallbackTexts.set(s.text, s);
      }
    }
  }
  const ossieSqlExcluded = isOssie03Version(model.version) && mt.sql &&
          noSqlReason(mt.sql, OSSIE_SQL) === undefined ?
      (() => {
        const cols = ossieColumns(mt.sql)?.columns;
        return cols ?
            entitiesReached(
                cols, excludedEntityLookup,
                entryQuotedMatch(model.version, OSSIE_SQL)) :
            [];
      })() :
      [];
  const allExcluded = [
    ...new Set([
      ...(anchoredExcluded ? [anchoredExcluded] : []),
      ...[...primaryColumns, ...extraColumns].flatMap(
          ({columns, quotedMatch, reached}) => [
            ...entitiesReached(columns, excludedEntityLookup, quotedMatch),
            ...(reached ?? []).filter(ent => excludedEntities.has(ent)),
          ]),
      ...ossieSqlExcluded,
      ...fallbackQualified,
    ]),
  ];
  if (allExcluded.length) {
    const word = entityWord(model);
    if (anchoredExcluded && allExcluded.length === 1) {
      return `belongs to excluded ${word} '${anchoredExcluded}'`;
    }
    const noun = allExcluded.length === 1 ? word : entitiesWord(model);
    return `references excluded ${noun} ${
        allExcluded.map(ent => `'${ent}'`).join(', ')}`;
  }
  if (!hasPrimarySources && onFallbackUnread) {
    const trulyFailed = [...failedFallbackTexts.entries()]
                            .filter(([sql]) => !parsedFallbackTexts.has(sql))
                            .map(([, entry]) => entry);
    if (trulyFailed.length) {
      onFallbackUnread(
          trulyFailed, parsedFallbackTexts.size + trulyFailed.length);
    }
  }
  return undefined;
}

// Filters `model`'s top-level metrics against `excludedMetrics` (including
// 0.3.0 `AGG(E.m)` references to excluded entity-scoped metrics) first, then
// drops metrics referencing `excludedEntities`.
export function filterExcludedMetrics(
    model: SemanticModel,
    excludedEntities: ReadonlySet<string> = new Set(model.excludedEntities ?? []),
    excludedMetrics: ReadonlySet<string> = new Set(model.excludedMetrics ?? []),
): Metric[] {
  if (!excludedEntities.size && !excludedMetrics.size) {
    return model.metrics ?? [];
  }
  const entityMetrics = isOssie03Version(model.version) ?
      entityMetricsIndex(model.entities) :
      undefined;
  const kept = (model.metrics ?? []).filter(m => {
    if (excludedMetrics.has(m.name)) return false;
    if (entityMetrics && excludedMetrics.size && m.sql &&
        noSqlReason(m.sql, OSSIE_SQL) === undefined &&
        ossieAggMetricRefs(m.sql, entityMetrics)
            .some(r => excludedMetrics.has(r.qualifiedName))) {
      return false;
    }
    return true;
  });
  if (!excludedEntities.size || !kept.length) return kept;
  const activeEntities = (model.entities ?? [])
      .filter(e => !excludedEntities.has(e.name));
  const activeDialect = sourcesDialect({entities: activeEntities});
  const fallbackCandidates =
      activeDialect === null ? possibleDialects(activeEntities) : [];
  const excludedLookup = new NameLookup(excludedEntities);
  return kept.filter(
      m => excludedMetricReason(
               m, m.authoredEntity ?? m.entity, [], [], false, activeDialect,
               excludedEntities, excludedLookup, fallbackCandidates, model,
               undefined, entityMetrics) === undefined);
}

// Each entity resolved for inheritance, or as declared when the hierarchy is
// broken, which push reports elsewhere. `extends` is expanded to every
// ancestor.
export function resolvedEntities(model: SemanticModel): Entity[] {
  const entities = model.entities ?? [];
  if (!entities.some(e => e.extends?.length)) return entities;
  try {
    return resolveInheritance(model).model.entities ?? entities;
  } catch (err) {
    if (!(err instanceof InheritanceError)) throw err;
    return entities;
  }
}

// The declared or inherited fields of its entity that an entity-scoped metric
// reads in the texts a database of `dialect` evaluates (see textsOrSql). Only
// unqualified names matching `ownFields` count: in `sql`, `source.<column>`
// and `AGG(source.<measure>)` read source columns or measures rather than
// fields; in opaque `nonportable_dialects`, per b/591942009 sections 5 and 6,
// entity-scoped metrics resolve only bare names against the entity's fields,
// leaving qualified paths as table struct paths.
function entityMetricFields(
    mt: Metric, ownFields: DeclaredNames, version: FormatVersion|undefined,
    dialect: string|null|undefined,
    onUnread?: (text: {text: string; dialect: string}) => void):
    {fields: string[]; unread: number; total: number} {
  const sources = textsOrSql(mt, dialect)
                      .filter(s => noSqlReason(s.text, s.dialect) === undefined);
  const fields: string[] = [];
  let unread = 0;
  for (const source of sources) {
    const googleSql = isOssie03Version(version) &&
        (source.dialect === 'BIGQUERY' || source.dialect === 'SPANNER');
    const cols = source.dialect === OSSIE_SQL ?
        ossieColumns(source.text, true)?.columns :
        columnReferences(
            source.text, source.dialect,
            googleSql ? {bareGoogleSql: true} : undefined);
    if (!cols) {
      unread++;
      onUnread?.(source);
      continue;
    }
    const matchDialect = source.dialect === OSSIE_SQL ?
        OSSIE_SQL :
        expressionDialectFor(mt, source.dialect as SqlDialect);
    const quotedMatch = entryQuotedMatch(version, matchDialect);
    for (const c of cols) {
      if (c.qualifier !== undefined) continue;
      const field = declaredName(c.name, c.quotedName, ownFields, quotedMatch);
      if (field !== undefined && !fields.includes(field)) fields.push(field);
    }
  }
  return {fields, unread, total: sources.length};
}

// The first unbound "Entity.field", in the order of `unbound`, that any of a
// metric's readable entries reads, or null. Each entry holds its columns and
// the matching its dialect uses. `declared` holds each entity's field names. A
// column names one of those fields as fieldsReadOn reads it.
function firstUnboundReferenced(
    entries: ReadonlyArray<
        {columns: readonly SqlColumn[]; quotedMatch: QuotedMatch}>,
    unbound: Set<string>,
    declared: ReadonlyMap<string, EntityFieldNames>): string|null {
  for (const key of unbound) {
    const dot = key.indexOf('.');
    const entity = key.slice(0, dot);
    const names = declared.get(entity)?.names ?? [];
    if (entries.some(
            ({columns, quotedMatch}) =>
                fieldsReadOn(columns, entity, names, quotedMatch)
                    .includes(key.slice(dot + 1)))) {
      return key;
    }
  }
  return null;
}

// The dialect `text` is written in on `f`: the dialect of the list entry that
// holds it, the imported dialect for the imported text, and BigQuery
// otherwise, since the loader fills `expression` from a `BIGQUERY` or
// `ANSI_SQL` entry.
function dialectOf(
    f: Pick<Field, 'dialects'|'importedExpression'|'importedDialect'>,
    text: string): string {
  const entry = f.dialects?.find(d => d.expression === text);
  if (entry) return entry.dialect;
  if (text === f.importedExpression && f.importedDialect) {
    return f.importedDialect;
  }
  return 'BIGQUERY';
}

/**
 * Reads a profile file into the IR's `ProfileSpec`. Throws on anything a
 * profile may not say: an unknown key at any level, a value of the wrong shape,
 * a field in both `fields` and `fields_exclude`, `"*"` inside a
 * `metrics_exclude` list, or a `name` other than `profileName`. A field
 * expression and an action's executor are read by the loader's own readers, so
 * each follows the rules it follows in a model file. A source is kept as
 * written, and applyProfile reads it with the loader's reader too. A field
 * expression's short form means `ANSI_SQL` in either flavor. Actions are out of
 * scope for the preview, so nothing more is checked. With `skipActions`, the
 * profile's actions are not read.
 */
export function loadProfileFile(
    text: string, profileName: string,
    opts: {skipActions?: boolean} = {}): ProfileSpec {
  let doc: any;
  try {
    doc = documentValue(text);
  } catch (err: any) {
    throw new SemanticModelError(`profile '${profileName}' does not parse: ${
        yamlErrorMessage(err, text)}`);
  }
  if (opts.skipActions && doc && typeof doc === 'object' &&
      !Array.isArray(doc)) {
    const {actions: _, ...rest} = doc;
    doc = rest;
  }
  return profileSpecOf(doc, profileName);
}

// The source dialects a command looked up before it loads
// (LoadOptions.sourceDialects), LoadOptions.thirdPartyImport, which kcmd
// import sets for a file another product wrote unless it writes a GOOGLE block
// over that file, LoadOptions.fieldTextChecked, LoadOptions.transpileOutcomes
// and LoadOptions.messageFlavor. `sourceDatabases` holds the database each
// third-party table's entry names, by entry name, for the one-database rule.
// With `readWithoutDialect`, push's checks of which fields and entities the
// expressions of a model file or a profile read parse an ANSI_SQL text as
// generic SQL when no lookup read its tables' dialect, and leave out each name
// whose reading depends on the dialect (see columnsWithoutDialect). Without
// it, they skip such a text.
export type DialectLoad =
    Pick<
        LoadOptions,
        'sourceDialects'|'assumedDialects'|'thirdPartyImport'|'fieldTextChecked'|
        'joinKeysChecked'|'transpileOutcomes'|'siblingProfiles'|
        'messageFlavor'>&{
      sourceDatabases?: ReadonlyMap<string, string>;
      readWithoutDialect?: boolean;
    };

/** How a profile's values are read, matching the load of the model. */
export interface ApplyProfileOptions {
  // The preferred dialect the model was loaded with, which picks the text each
  // field takes, the source dialects it was given, whether the caller checks
  // each field's text on its table (LoadOptions.fieldTextChecked), whether it
  // checks join key coverage (LoadOptions.joinKeysChecked), and what
  // the import the advice to add a translated text suggests gives
  // (LoadOptions.transpileOutcomes).
  load?: Pick<
      LoadOptions,
      'dialect'|'sourceDialects'|'assumedDialects'|'fieldTextChecked'|
      'joinKeysChecked'|'transpileOutcomes'|'siblingProfiles'>;
  // Collects the warnings a load gives for the values the profile sets.
  // applyProfile only; the other functions return them.
  warnings?: string[];
  // The load of the model file the profile applies to: its document name and
  // its warnings. The warnings about values the profile replaces are dropped.
  from?: {document: string; warnings: string[]};
}

/**
 * Returns a copy of `model` with `profile` applied: each named entity's
 * source, its keys where the profile states them, its field bindings, as a
 * binding-only redeclaration for a field the entity inherits, and its
 * `fields_exclude`; each relationship's join columns; `metrics_exclude`; and
 * each action's executor, which is taken as given, since actions are out of
 * preview scope. A field a profile binds keeps every dialect text the profile
 * wrote. An excluded field is marked in `excludedFields`, and loses its
 * binding when no entity inherits it. The input is never mutated.
 *
 * Throws, naming the profile, when the profile repeats a name, leaves a field
 * entry with nothing to bind, both binds and excludes a field, puts "*" inside
 * a list, names something the model does not declare, binds an abstract
 * entity, states one of a relationship's join column lists without the
 * other or gives both lists with different lengths, breaks the model file's
 * 0.3.0 key shape or Google-flavor `FieldName` rule on key or join entries,
 * gives a source or expression the loader's readers reject, or is applied to a
 * model that declares a `sql` executor, which belongs in each profile.
 */
export function applyProfile(
    model: SemanticModel, profile: ProfileSpec,
    opts: Omit<ApplyProfileOptions, 'from'> = {}): SemanticModel {
  const res = applyProfileSpec(model, profile, opts);
  if ('error' in res) throw new SemanticModelError(res.error);
  if (opts.warnings) {
    // With no `from`, these are the applied model's entity, metric, and
    // join-key warnings, judged on its tables in the load dialect, as the
    // callers judge them. Keep those the model did not give already.
    const before = new Set([
      ...entityAndMetricWarnings(
          model, opts.load?.dialect ?? DEFAULT_DIALECT, undefined, undefined,
          opts.load?.transpileOutcomes, undefined,
          [...(opts.load?.siblingProfiles?.get(model.name) ?? []), profile],
          undefined, opts.load),
      ...(opts.load?.joinKeysChecked ? [] : joinKeyLoadWarnings(model)),
    ]);
    opts.warnings.push(...res.warnings.filter(w => !before.has(w)));
  }
  return res.model;
}

/**
 * Reads the profile file `text` and applies it to `model`, or returns the
 * error that stops it, naming the profile. The warnings are those of the
 * model file's load (`opts.from`), less the ones about values the profile
 * replaces, followed by those for the values it sets, each prefixed with the
 * document name. With `skipActions`, the profile's actions are not read.
 */
export function applyProfileFile(
    model: SemanticModel, text: string, profileName: string,
    opts: Omit<ApplyProfileOptions, 'warnings'> = {}, skipActions = false):
    {model: SemanticModel; warnings: string[]}|{error: string} {
  // Checked before the profile is read, so a model with a `sql` executor
  // reports that first even when the profile file does not parse.
  // profileApplyError checks it again for a profile built in memory.
  const sql = logicalSqlExecutorError(model, profileName);
  if (sql) return {error: sql};
  let profile: ProfileSpec;
  try {
    profile = loadProfileFile(text, profileName, {skipActions});
  } catch (err) {
    if (!(err instanceof SemanticModelError)) throw err;
    return {error: err.message};
  }
  return applyProfileSpec(model, profile, opts);
}

// applyProfile and applyProfileFile's shared work: the reasons a profile
// cannot apply, the bindings, and the warnings that follow.
function applyProfileSpec(
    model: SemanticModel, profile: ProfileSpec,
    opts: Omit<ApplyProfileOptions, 'warnings'>):
    {model: SemanticModel; warnings: string[]}|{error: string} {
  const error = profileApplyError(model, profile);
  if (error) return {error};
  const applied = applyBindings(model, profile, opts);
  if (applied.errors.length) {
    return {error: `profile '${profile.name}': ${applied.errors[0]}`};
  }
  // A field the profile binds is checked on each entity that inherits it, as
  // a load checks a model file's. A model whose inheritance does not resolve
  // is reported by validation instead.
  if (!isOssie03Version(applied.model.version)) {
    const excluded = new Set(applied.model.excludedEntities ?? []);
    const surviving = survivingModel(applied.model, excluded);
    let concepts;
    try {
      concepts = declaredConceptFields(surviving);
    } catch (err) {
      if (!(err instanceof InheritanceError)) throw err;
    }
    const inherited = concepts && inheritedNoSqlProblems(
        (applied.model.entities ?? []).filter(e => !excluded.has(e.name)),
        concepts, undefined, entityWord(applied.model))[0];
    if (inherited) return {error: `profile '${profile.name}': ${inherited}`};
  }
  return {
    model: applied.model,
    warnings: warningsAfterProfile(model, applied.model, opts, profile),
  };
}

/** A profile applied to a model document loaded on its own. */
export interface AppliedProfile {
  // The model document with the profile applied.
  model: SemanticModel;
  // The document's load warnings, less those the profile settles, then those
  // its values give, each prefixed with the document name.
  warnings: string[];
}

/**
 * Loads the model document `doc` on its own and applies `profile` to it. An
 * error says whether the document failed to load or the profile failed to
 * apply, since the callers word the two differently. With `skipActions`,
 * neither the profile's actions nor the model's take part.
 */
function applyProfileToDocument(
    doc: {name: string; text: string}, profile: ProfileSpec, load: DialectLoad,
    skipActions: boolean):
    AppliedProfile|{error: string; stage: 'load'|'apply'} {
  const {actions: _, ...bindings} = profile;
  return applyToDocument(
      doc,
      (base, from) => applyProfileSpec(
          base, skipActions ? bindings : profile, {from, load}),
      load, skipActions);
}

/** applyProfileToDocument for the profile file `text`. */
function applyProfileFileToDocument(
    doc: {name: string; text: string}, text: string, profileName: string,
    load: DialectLoad, skipActions: boolean):
    AppliedProfile|{error: string; stage: 'load'|'apply'} {
  return applyToDocument(
      doc,
      (base, from) =>
          applyProfileFile(base, text, profileName, {from, load}, skipActions),
      load, skipActions);
}

/**
 * The model document `doc` loaded on its own, as a load without a profile
 * loads it. Every answer profileForDocument gives starts with this load. When
 * this load rejects the document, no command reports a profile as missing
 * from it or describes its own bindings. Each command gives the load error
 * instead.
 */
export function loadAlone(doc: ModelDocument, load: DialectLoad) {
  return loadSemanticModels([doc], {bindingOptional: true, ...load});
}

// Loads `doc` on its own and calls `apply` on its model, without the model's
// actions when `skipActions` is set.
function applyToDocument(
    doc: ModelDocument,
    apply: (base: SemanticModel,
            from: {document: string; warnings: string[]}) =>
        {model: SemanticModel; warnings: string[]}|{error: string},
    load: DialectLoad, skipActions: boolean):
    AppliedProfile|{error: string; stage: 'load'|'apply'} {
  const loaded = loadAlone(doc, load);
  if (loaded.error) return {error: loaded.error, stage: 'load'};
  const {model} = loaded.models[0];
  const res = apply(
      skipActions ? {...model, actions: []} : model,
      {document: doc.name, warnings: loaded.warnings});
  if ('error' in res) return {error: res.error, stage: 'apply'};
  return {model: res.model, warnings: res.warnings};
}

/**
 * A profile a model declares: the text of a profile file, or a profile already
 * read, such as one a vanilla model carries in its GOOGLE block. A profile
 * already read may carry `label`, the file that holds it, which
 * namedProfileErrors names in place of the model document.
 */
export type DeclaredProfile = {name: string; text: string}|
    {name: string; spec: ProfileSpec; label?: string};

// Gives the profiles a model document declares: its profile files, then the
// profiles a vanilla model carries in its GOOGLE block.
export type DeclaredProfiles = (doc: {name: string; text: string}) =>
    DeclaredProfile[];

// A model's profile files, each with the file name messages give it.
export type ProfileFiles =
    (model: string) => Array<{name: string; text: string; fileName: string}>;

/** Loads `declared` as a ProfileSpec (without actions) paired with its label. */
export function profileBindingInput(
    declared: DeclaredProfile, files: ReadonlyArray<{name: string; fileName: string}>,
    fallbackLabel: string): {spec: ProfileSpec; label: string} {
  return 'spec' in declared ?
      {spec: declared.spec, label: declared.label ?? fallbackLabel} :
      {spec: loadProfileFile(declared.text, declared.name, {skipActions: true}),
       label: files.find(f => f.name === declared.name)?.fileName ?? fallbackLabel};
}

/** Loads valid profile specs from `files` (without actions), skipping ones that fail to load. */
export function readProfileSpecs(
    files: ReadonlyArray<{name: string; text: string}>): ProfileSpec[] {
  return files.flatMap(f => {
    try { return [loadProfileFile(f.text, f.name, {skipActions: true})]; } catch (err) {
      if (!(err instanceof SemanticModelError)) throw err;
      return [];
    }
  });
}

/**
 * The profiles the model document `doc` declares: `files`, its profile files,
 * then the profiles a vanilla model carries in its GOOGLE block, by name, as
 * the layout orders profile files. Push, `kcmd profiles` and the runtime all
 * read them here, so they agree. Throws SemanticModelError, naming the
 * document as a load does, when googleBlockProfiles throws, such as on block
 * profiles a load rejects.
 */
export function declaredProfiles(
    doc: ModelDocument,
    files: Array<{name: string; text: string}>): DeclaredProfile[] {
  let blockProfiles: ProfileSpec[];
  try {
    blockProfiles = googleBlockProfiles(doc.text);
  } catch (err) {
    if (!(err instanceof SemanticModelError)) throw err;
    throw new SemanticModelError(modelDocumentError(doc, err.message));
  }
  return [
    ...files,
    ...blockProfiles.map(spec => ({name: spec.name, spec}))
        .sort((a, b) => a.name.localeCompare(b.name)),
  ];
}

/**
 * A profile applied to one model document. Every answer starts with the
 * document loaded on its own. An error at stage 'find' is that load's error,
 * given when the document declares no profile by the name and does not load.
 */
export type DocumentProfile = ({kind: 'file'}&AppliedProfile)|
    {kind: 'error'; error: string; stage: 'find'|'load'|'apply'}|{
  // The document declares no profile by that name and loads on its own.
  kind: 'missing';
  declared: string[];
};

/**
 * Finds the profile `profileName` among `profiles`, the ones the model
 * document `doc` declares, and applies it, as push, `kcmd profiles` and the
 * runtime do. It applies to the document loaded on its own. With
 * `skipActions`, neither the profile's actions nor the model's take part, as
 * in the profile push publishes to Knowledge Catalog.
 *
 * A document that does not load may declare profiles kcmd cannot read, such
 * as those in the GOOGLE blocks of a version this kcmd does not read. So when
 * `profiles` holds no profile by that name, the document is loaded on its own.
 * When that load fails, the answer is its error, as a load without a profile
 * gives it.
 */
export function profileForDocument(
    doc: {name: string; text: string}, profiles: DeclaredProfile[],
    profileName: string, load: DialectLoad = {},
    opts: {skipActions?: boolean} = {}): DocumentProfile {
  const chosen = profiles.find(p => p.name === profileName);
  if (!chosen) {
    const {error} = loadAlone(doc, load);
    return error ? {kind: 'error', error, stage: 'find'} :
                   {kind: 'missing', declared: profiles.map(p => p.name)};
  }
  const effectiveLoad = load.siblingProfiles?.has(doc.name) ? load : {
    ...load,
    siblingProfiles: new Map([
      ...(load.siblingProfiles ?? []),
      [doc.name, profiles.flatMap(p => 'spec' in p ? [p.spec] : readProfileSpecs([p]))],
    ]),
  };
  const skipActions = !!opts.skipActions;
  const res = 'spec' in chosen ?
      applyProfileToDocument(doc, chosen.spec, effectiveLoad, skipActions) :
      applyProfileFileToDocument(
          doc, chosen.text, profileName, effectiveLoad, skipActions);
  return 'error' in res ? {kind: 'error', ...res} : {kind: 'file', ...res};
}

/**
 * Whether `warning` is a loader no-text warning for a field or metric whose
 * table cannot run its expression.
 */
export function isNoTextWarning(warning: string): boolean {
  return /: no '[^']+'(?:, '[^']+')* or 'ANSI_SQL' dialect, so (?:a [A-Z]+ table|the .+ table of (?:entity|dataset) '[^']+') cannot run /.test(
      warning);
}

/**
 * The field or metric a warning isNoTextWarning matches is about, as
 * fieldLabel and metricLabel name it, or undefined for any other warning.
 */
export function noTextItem(warning: string): string|undefined {
  return isNoTextWarning(warning) ?
      /(?:^|\] )((?:field|metric) '[^']+'): no '/.exec(warning)?.[1] :
      undefined;
}

/** Whether any declared deployment in `deployments` uses `profileName`. */
export function profileDeployed(
    deployments: ReadonlyArray<{profile?: string}>|undefined,
    profileName: string): boolean {
  return !!deployments?.some(
      d => (d.profile ?? DEFAULT_PROFILE) === profileName);
}

/**
 * What push's missing-text checks reported in one run, so that a message is
 * left out only when the message that reports its item prints in the same
 * output: the fields of each model document validateInlineDialects reported,
 * as fieldLabel names them, and each named profile whose missing text
 * validateProfileCompleteness checked.
 */
export interface MissingTextRecord {
  inline: Map<string, Set<string>>;
  profiles: MissingTextChecked[];
}

/** A MissingTextRecord of a run that has reported nothing yet. */
export function missingTextRecord(): MissingTextRecord {
  return {inline: new Map(), profiles: []};
}

/**
 * `warnings`, a load's warnings, less each warning that a field has no text
 * its table runs about a field `inline` lists for its document, which
 * validateInlineDialects reported in this run. Each warning starts with
 * `[<document>] `, or, when `document` is given, is about that document's
 * model and has no such tag.
 */
export function filterReportedInlineNoTextWarnings(
    warnings: readonly string[],
    inline: ReadonlyMap<string, ReadonlySet<string>>,
    document?: string): string[] {
  return warnings.filter(w => {
    const item = noTextItem(w);
    if (item === undefined) return true;
    if (document !== undefined) return !inline.get(document)?.has(item);
    return ![...inline].some(
        ([doc, items]) => w.startsWith(`[${doc}] `) && items.has(item));
  });
}

/**
 * The warnings that applying the profile `profileName` among `profiles` to the
 * model document `doc` gives, each labeled with the profile. The profile is
 * applied as push publishes it, without actions, so a profile whose actions
 * do not apply gives them too. The warnings in `own`, which the document's own
 * load gives, are left out, and so is each warning that a field or metric in
 * `reported` has no text its table runs. Empty unless profileForDocument
 * applies the profile as a profile file.
 */
export function appliedProfileWarnings(
    doc: {name: string; text: string}, profiles: DeclaredProfile[],
    profileName: string, own: string[], load: DialectLoad = {},
    reported: ReadonlySet<string> = new Set()): string[] {
  // Push reports a field the model file's own table cannot run on the model
  // file, so the profile's load leaves it out, as the model file's load does.
  const res = profileForDocument(
      doc, profiles, profileName,
      {...load, fieldTextChecked: true, joinKeysChecked: true},
      {skipActions: true});
  if (res.kind !== 'file') return [];
  return res.warnings
      .filter(w => {
        const item = noTextItem(w);
        return !own.includes(w) && (item === undefined || !reported.has(item));
      })
      .map(w => `profile '${profileName}': ${w}`);
}

/**
 * `error`, from loading a model document on its own before a profile file
 * applies to it, with a note that says so. A model file that a profile used to
 * complete, such as one with a half-given join, fails that load. Names
 * `profileName` when one profile is selected.
 */
function modelFileAloneMessage(
    error: string, profileName?: string): string {
  return profileName === undefined ?
      `${error} (the model file must load on its own before a profile file ` +
          `applies)` :
      `${error} (under profile '${profileName}', the model file must load ` +
          `on its own before the profile applies)`;
}

/**
 * The error a command gives when a profile cannot be applied to the model
 * document `docName`, whose profile files are `profileFiles`. An error applying
 * a profile file names that file, as the profile checks do. An error applying
 * a profile from a GOOGLE block names the model document. An error finding the
 * profile is the load error as it stands.
 */
export function profileErrorMessage(
    docName: string, res: Extract<DocumentProfile, {kind: 'error'}>,
    profileName: string,
    profileFiles: Array<{name: string; text: string; fileName: string}>):
    string {
  if (res.stage === 'find') return res.error;
  if (res.stage === 'load') {
    return modelFileAloneMessage(res.error, profileName);
  }
  const file = profileFiles.find(p => p.name === profileName);
  return `[${file?.fileName ?? docName}] ${res.error}`;
}

// The source `profile` binds an entity to, or undefined for an entity it does
// not bind.
export function profileSources(profile: ProfileSpec):
    (e: Entity) => string | undefined {
  const bound = new Map(profile.entities.map(pe => [pe.name, pe.source]));
  return e => bound.get(e.name);
}

/**
 * Why `model` cannot be used because a deployment names a binding profile
 * `declared` does not hold, or undefined when each names `default` or a
 * declared profile. `document` is the model's document, for the message.
 */
export function undeclaredProfileError(
    document: string, model: SemanticModel, declared: string[]): string|
    undefined {
  for (const d of model.deployments ?? []) {
    const profile = d.profile ?? DEFAULT_PROFILE;
    if (profile === DEFAULT_PROFILE || declared.includes(profile)) continue;
    return `[${document}] model '${model.name}': deployment '${
               d.name}' names unknown binding profile '${profile}'; ` +
        (declared.length ? `defined profiles: ${declared.join(', ')}.` :
                           `no profiles are defined for this model.`);
  }
  return undefined;
}

/** The error for a profile name a model document does not declare. */
export function unknownProfileMessage(
    profileName: string, model: string, declared: string[]): string {
  return `unknown binding profile '${profileName}' for model '${model}'; ` +
      (declared.length ? `defined profiles: ${declared.join(', ')}.` :
                         `no profiles are defined for this model.`);
}

/**
 * The error for a model document `docName` whose `profiles` include one named
 * `default` in any letter case. Push refuses every graph push of such a
 * model, and the runtime refuses the model too. Undefined when no profile has
 * that name.
 */
export function reservedProfileNameError(
    docName: string, profiles: {name: string}[]): string|undefined {
  if (!profiles.some(p => p.name.toLowerCase() === DEFAULT_PROFILE)) {
    return undefined;
  }
  return `[${docName}] a binding profile may not be named '${
             DEFAULT_PROFILE}' -- that name refers to the model's inline ` +
      `bindings. Rename the profile.`;
}

// The warnings a load of the applied model would give, each prefixed with the
// document name: those about its entities and metrics, from
// entityAndMetricWarnings, which builds them with the helpers the load uses,
// plus join-key load warnings when `joinKeysChecked` is off, then the model
// file's other load warnings, about actions, which a profile does not change.
// That is the order a load gives them. The applied model is judged on its own
// tables, in the load's dialect.
function warningsAfterProfile(
    model: SemanticModel, applied: SemanticModel,
    opts: Omit<ApplyProfileOptions, 'warnings'>,
    profile?: ProfileSpec): string[] {
  const from = opts.from;
  const prefix = from ? `[${from.document}] ` : '';
  const preferred = opts.load?.dialect ?? DEFAULT_DIALECT;
  const checked = !!opts.load?.fieldTextChecked;
  const joinKeysChecked = !!opts.load?.joinKeysChecked;
  const docName = from?.document ?? model.name;
  const loadProfiles = opts.load?.siblingProfiles?.get(docName) ?? [];
  const extraProfiles = [
    ...loadProfiles,
    ...(profile ? [profile] : []),
  ];
  // The warnings name the model file's document as its load does. Use the
  // unprofiled base `model` for transpile advice so a profile binding cannot
  // mask shadowing in the model file. Compute `before` with `loadProfiles`
  // (what `loadAlone` saw) so stale warnings that lost advice under `profile`
  // are stripped cleanly.
  const warningsOf = (
      m: SemanticModel, stated?: ReadonlySet<string>,
      profiles: readonly ProfileSpec[] = extraProfiles) => [
    ...entityAndMetricWarnings(
        m, preferred, checked, docName, opts.load?.transpileOutcomes, stated,
        profiles, model, opts.load),
    ...(joinKeysChecked ? [] : joinKeyLoadWarnings(m, docName)),
  ].map(w => prefix + w);
  const before = new Set(warningsOf(model, undefined, loadProfiles));
  const kept = (from?.warnings ?? []).filter(w => !before.has(w));
  const baseUksByName = new Map((model.entities ?? []).map(e => [e.name, e.uniqueKeys]));
  const statedUnique = new Set(
      (profile?.entities ?? [])
          .filter(pe => pe.uniqueKeys?.length &&
              JSON.stringify(pe.uniqueKeys) !== JSON.stringify(baseUksByName.get(pe.name)))
          .map(pe => pe.name));
  const after = warningsOf(applied, statedUnique.size ? statedUnique : undefined);
  return [...new Set([...after, ...kept])];
}

// Every reason `profile` names something `model` cannot take, in this order:
// a `sql` executor in the model, the profile's own
// structure, and each action, entity, field, relationship and metric it names
// that the model does not declare or a profile cannot bind. applyProfile
// throws the first, and validateProfileCompleteness lists them all.
export function profileProblems(
    model: SemanticModel, profile: ProfileSpec): string[] {
  const at = `profile '${profile.name}'`;
  const word = entityWord(model);
  const problems: string[] = [];
  const sql = logicalSqlExecutorError(model, profile.name);
  if (sql) problems.push(sql);
  const is03 = isOssie03Version(model.version);
  problems.push(...profileStructureErrors(
      profile, expressionFormFor(model.version),
      flavorOf(model.version) === 'ossie', word));
  const actions = new Set((model.actions ?? []).map(a => a.name));
  for (const pa of profile.actions ?? []) {
    if (!actions.has(pa.name)) {
      problems.push(`${at}: action '${pa.name}' is not in the logical model`);
    }
  }
  const byName = new Map((model.entities ?? []).map(e => [e.name, e]));
  const fieldNames = declaredFieldNames(model);
  for (const pe of profile.entities) {
    const e = byName.get(pe.name);
    if (!e) {
      problems.push(`${at}: ${word} '${pe.name}' is not in the logical model`);
      continue;
    }
    if (e.abstract) {
      problems.push(
          `${at}: ${word} '${pe.name}' is abstract, so a profile cannot ` +
          `bind it`);
      continue;
    }
    if (is03) {
      for (const p of keyShapeProblems(e, pe)) {
        problems.push(`${at}: entity '${pe.name}' ${p}`);
      }
    }
    const declared = fieldNames.get(e.name)!.names;
    for (const pf of pe.fields ?? []) {
      if (!declared.has(pf.name)) {
        problems.push(`${at}: field '${pe.name}.${
            pf.name}' is not in the logical model`);
      }
    }
    for (const name of pe.fieldsExclude ?? []) {
      if (!declared.has(name)) {
        problems.push(`${at}: field '${pe.name}.${
            name}' in 'fields_exclude' is not in the logical model`);
      }
    }
  }
  for (const name of new Set(profile.entitiesExclude ?? [])) {
    if (name === '*') continue;
    const e = byName.get(name);
    if (!e) {
      problems.push(
          `${at}: ${word} '${name}' in 'entities_exclude' is not in the ` +
          `logical model`);
      continue;
    }
    if (e.abstract) {
      problems.push(
          `${at}: ${word} '${name}' in 'entities_exclude' is abstract, so a ` +
          `profile cannot exclude it`);
    }
  }
  const excludedEntities = excludedEntitiesOf(profile, byName);
  const relByName = new Map((model.relationships ?? []).map(r => [r.name, r]));
  for (const pr of profile.relationships) {
    const rel = relByName.get(pr.name);
    if (!rel) {
      problems.push(
          `${at}: relationship '${pr.name}' is not in the logical model`);
      continue;
    }
    const excludedEnds =
        [rel.source.entity, rel.destination.entity].filter(
            (n, i, a) => excludedEntities.has(n) && a.indexOf(n) === i);
    if (excludedEnds.length) {
      const noun = excludedEnds.length === 1 ? word : entitiesWord(model);
      problems.push(
          `${at}: relationship '${pr.name}' references excluded ${noun} ${
              excludedEnds.map(n => `'${n}'`).join(', ')}; remove it from ` +
          `'relationships'`);
    }
  }
  if (Array.isArray(profile.metricsExclude)) {
    const all = allMetrics(model);
    const metrics = new Set(all.map(m => m.qualifiedName));
    for (const name of profile.metricsExclude) {
      if (!metrics.has(name)) {
        // In 0.3.0, match entity-scoped metrics of that name in any ASCII
        // letter case so the message names their qualified form.
        const scoped = isOssie03Version(model.version) ?
            all.filter(
                   m => m.owner &&
                       lowerAscii(m.metric.name) === lowerAscii(name))
                .map(m => `'${m.qualifiedName}'`) :
            [];
        problems.push(`${at}: metric '${
            name}' in 'metrics_exclude' is not in the logical model${
            scoped.length ?
                `; ${article(word)} ${word}-scoped metric is named with its ${
                    word}, as ${listed(scoped, 'or')}` :
                ''}`);
      }
    }
  }
  return problems;
}

// Effective keys of `entity` under `pe` in 0.3.0: shape-valid stated keys else
// the model file's keys.
export function effectiveProfileKeys(
    entity: Pick<Entity, 'keys'|'uniqueKeys'>,
    pe: Pick<ProfileEntityBinding, 'primaryKey'|'uniqueKeys'>|undefined):
    {primaryKey: string[]; uniqueKeys: string[][]} {
  const stated = statedProfileKeys(entity, pe);
  return {
    primaryKey: stated.primaryKey ?? entity.keys,
    uniqueKeys: stated.uniqueKeys ?? entity.uniqueKeys ?? [],
  };
}

function statedProfileKeys(
    entity: Pick<Entity, 'keys'|'uniqueKeys'>,
    pe: Pick<ProfileEntityBinding, 'primaryKey'|'uniqueKeys'>|undefined):
    {primaryKey?: string[]; uniqueKeys?: string[][]} {
  const baseUks = nonEmptyKeys(entity.uniqueKeys);
  return {
    primaryKey: entity.keys.length && pe?.primaryKey?.length === entity.keys.length ?
        pe.primaryKey : undefined,
    uniqueKeys: baseUks.length && pe?.uniqueKeys?.length === baseUks.length &&
            pe.uniqueKeys.every((uk, i) => uk.length > 0 && uk.length === baseUks[i].length) ?
        pe.uniqueKeys : undefined,
  };
}

export function profileKeyState(
    entity: Pick<Entity, 'keys'|'uniqueKeys'>,
    pe: Pick<ProfileEntityBinding, 'primaryKey'|'uniqueKeys'>|undefined) {
  const stated = statedProfileKeys(entity, pe);
  const invalid = pe !== undefined &&
      ((pe.primaryKey !== undefined && stated.primaryKey === undefined) ||
       (pe.uniqueKeys !== undefined && stated.uniqueKeys === undefined));
  return {
    stated,
    invalid,
    statesKeys: stated.primaryKey !== undefined || stated.uniqueKeys !== undefined,
  };
}

// Whether `pr` explicitly states both join lists.
export function hasStatedProfileJoin(
    pr: Pick<ProfileRelationshipBinding, 'fromColumns'|'toColumns'>|undefined):
    boolean {
  return Boolean(pr?.fromColumns.length && pr.toColumns.length);
}

// Whether `pr` explicitly states only one of `from_columns` and `to_columns`.
export function isHalfBoundProfileJoin(
    pr: Pick<ProfileRelationshipBinding, 'fromColumns'|'toColumns'>|undefined):
    boolean {
  return Boolean(pr && !pr.fromColumns.length !== !pr.toColumns.length);
}

// Effective join lists of `rel` under `pr`: profile lists when both non-empty,
// else the model file's lists.
export function effectiveProfileJoin(
    rel: Pick<Relationship, 'source'|'destination'>,
    pr: Pick<ProfileRelationshipBinding, 'fromColumns'|'toColumns'>|undefined) {
  return hasStatedProfileJoin(pr) ?
      {fromColumns: pr!.fromColumns, toColumns: pr!.toColumns} :
      {fromColumns: rel.source.columns, toColumns: rel.destination.columns};
}

// Resolves a 0.3.0 key or join entry against `known` (spec.md:200-202,
// expression_language.md:94-108, OssieExpression.g4:253-254).
export function resolveKeyOrJoinField(
    entry: string, known: DeclaredNames|undefined,
    vanilla: boolean): string|undefined {
  if (known === undefined) return undefined;
  if (vanilla) {
    const quoted = unquoteOssieIdentifier(entry);
    if (quoted !== undefined) return declaredName(quoted, true, known, 'upper');
    if (!isRegularOssieIdentifier(entry)) return undefined;
    return declaredName(entry, false, known, 'upper');
  }
  return declaredName(entry, false, known);
}

// Maps 0.3.0 join entries (from_columns or to_columns) and side keys to
// canonical field names, or undefined.
export function resolveTargetKeys(
    joinCols: string[], primaryKey: string[], uniqueKeys: string[][],
    known: DeclaredNames|undefined, vanilla: boolean) {
  const mapList = (list: string[]) => {
    const out = list.map(e => resolveKeyOrJoinField(e, known, vanilla));
    return out.every((n): n is string => n !== undefined) ? out : undefined;
  };
  const rTo = mapList(joinCols), rPk = mapList(primaryKey);
  const rUks = uniqueKeys.map(mapList);
  return rTo && rPk && rUks.every((u): u is string[] => u !== undefined) ?
      {to: rTo, primaryKey: rPk, uniqueKeys: rUks} : undefined;
}

// Resolves join entries (from_columns or to_columns) and side keys for
// coversKey/matchesKey: canonical field names in 0.3.0, physical column names
// in 0.2.0dev. Undefined when any entry is invalid.
export function targetKeysFor(
    joinCols: string[], primaryKey: string[], uniqueKeys: string[][], target: string,
    is03: boolean, fieldNames: ReadonlyMap<string, EntityFieldNames>|undefined,
    vanilla: boolean) {
  if (is03) {
    return fieldNames && resolveTargetKeys(
        joinCols, primaryKey, uniqueKeys, fieldNames.get(target)?.names, vanilla);
  }
  return joinCols.every(isColumnName) && primaryKey.every(isColumnName) &&
          uniqueKeys.flat().every(isColumnName) ?
      {to: joinCols, primaryKey, uniqueKeys} : undefined;
}

// Error fragment for a 0.3.0 key or join entry naming no field of `entityName`.
export function unknownKeyOrJoinFieldProblem(
    slot: string, entry: string, entityName: string,
    known: DeclaredNames|undefined, vanilla: boolean): string {
  const base = `${slot} names '${entry}', which is not a field of '${entityName}'`;
  const quoted = vanilla && known !== undefined ? unquoteOssieIdentifier(entry) : undefined;
  const match = quoted !== undefined ? declaredName(quoted, false, known!) : undefined;
  return match !== undefined ?
      `${base}; a quoted name matches field '${match}' only in upper case, so write ${
          upperQuotedSpellings(match)}` :
      `${base}; keys and join columns name fields`;
}

export function unknownKeyOrJoinFieldErrors(
    prefix: string, slot: string, entityName: string,
    entries: readonly string[], known: DeclaredNames|undefined,
    vanilla: boolean, period = false): string[] {
  return entries
      .filter(e => resolveKeyOrJoinField(e, known, vanilla) === undefined)
      .map(e => `${prefix}: ${unknownKeyOrJoinFieldProblem(slot, e, entityName, known, vanilla)}${period ? '.' : ''}`);
}

/**
 * Entities listed in `profile.entities_exclude` that are not also bound in
 * `profile.entities`. When `byName` is given, keeps only concrete entities
 * declared in the model.
 */
export function excludedEntitiesOf(
    profile?: ProfileSpec,
    byName?: ReadonlyMap<string, Pick<Entity, 'abstract'>>): Set<string> {
  if (!profile?.entitiesExclude?.length) return new Set();
  const bound = new Set(profile.entities.map(e => e.name));
  return new Set(profile.entitiesExclude.filter(name => {
    if (bound.has(name)) return false;
    if (!byName) return true;
    const e = byName.get(name);
    return !!e && !e.abstract;
  }));
}

function clearEntityBinding(e: Entity): void {
  e.dataSource = '';
  delete e.authoredSource;
  delete e.sourceDialect;
  e.keys = [];
  delete e.uniqueKeys;
  delete e.excludedFields;
}

// True when `text` in `readDialect` reads a physical table column rather than
// a 0.2.0dev entity-qualified field expression or constant literal. Fails
// closed when SQL cannot be parsed so a default binding cannot leak.
function entryReadsPhysicalColumn(
    text: string, readDialect: string,
    ansiDialects: ReadonlyArray<string|null|undefined>,
    ossie03: boolean, entityNames: readonly string[]): boolean {
  if (readDialect !== OSSIE_SQL && !loadedSqlEngine()) return true;
  const isPhysical = (c: {qualifier?: string; quotedQualifier?: boolean}) =>
      ossie03 || c.qualifier === undefined ||
      declaredName(c.qualifier, c.quotedQualifier, entityNames, 'exact') ===
          undefined;
  const colOpts = ossie03 ? {includePath: true} : undefined;
  if (readDialect !== 'ANSI_SQL') {
    const cols = columnsForSource(text, readDialect, undefined, ossie03);
    return cols === undefined || cols.some(isPhysical);
  }
  const checked = new Set<string|null|undefined>(ansiDialects);
  if (!checked.size) checked.add(undefined);
  for (const d of checked) {
    if (d === null || d === undefined) {
      const cols = columnsForSource(text, 'ANSI_SQL', undefined, ossie03);
      if (cols === undefined || cols.some(isPhysical)) return true;
      // columnsForSource(..., undefined) drops bare double-quoted identifiers
      // because BigQuery reads them as strings; when the dialect is unknown or
      // unread, fail closed since ANSI/Postgres/Spanner read them as columns.
      const raw = columnReferences(text, 'ANSI_SQL', colOpts);
      if (raw === undefined ||
          raw.some(c => c.qualifier === undefined && c.quotedName)) {
        return true;
      }
      continue;
    }
    const cols = columnsForSource(text, 'ANSI_SQL', d, ossie03);
    if (cols === undefined || cols.some(isPhysical)) return true;
  }
  return false;
}

// Strips physical table bindings from `field` on an excluded concrete supertype
// while preserving logical definitions and field-only / literal expressions.
function stripPhysicalFieldBindings(
    field: Field, ansiDialects: ReadonlyArray<string|null|undefined>,
    targetDialects: ReadonlySet<string>|undefined, preferred: string,
    ossie03: boolean, entityNames: readonly string[]): void {
  const clearAll = () => {
    for (const k of FIELD_BINDING_KEYS) delete field[k];
  };
  const shadowsTarget = (dialect: string) => {
    const d = dialect.toUpperCase();
    return d !== 'ANSI_SQL' && (!targetDialects || targetDialects.has(d));
  };
  const prefDialect = preferred.toUpperCase();
  if (field.dialects?.length) {
    let shadowedFallback = false;
    let strippedAnsi = false;
    const kept: NonNullable<Field['dialects']> = [];
    for (const d of field.dialects) {
      if (entryReadsPhysicalColumn(
              d.expression, d.dialect, ansiDialects, ossie03, entityNames)) {
        if (d.dialect.toUpperCase() === 'ANSI_SQL') strippedAnsi = true;
        else if (shadowsTarget(d.dialect)) shadowedFallback = true;
      } else {
        kept.push(d);
      }
    }
    const finalKept = shadowedFallback ?
        kept.filter(d => d.dialect.toUpperCase() !== 'ANSI_SQL') :
        kept;
    const keepSql = !shadowedFallback && !strippedAnsi && ossie03 &&
        field.sql !== undefined &&
        !entryReadsPhysicalColumn(
            field.sql, OSSIE_SQL, ansiDialects, ossie03, entityNames);
    if (!finalKept.length && !keepSql) {
      clearAll();
      return;
    }
    if (finalKept.length !== field.dialects.length) {
      if (finalKept.length) field.dialects = finalKept;
      else delete field.dialects;
      delete field.stringForm;
      const pref =
          finalKept.find(d => d.dialect.toUpperCase() === prefDialect)
              ?.expression ??
          finalKept.find(d => d.dialect.toUpperCase() === 'ANSI_SQL')
              ?.expression;
      if (pref !== undefined) field.expression = pref;
      else delete field.expression;
      const imp = finalKept.find(
          d => d.dialect.toUpperCase() !== prefDialect &&
              d.dialect.toUpperCase() !== 'ANSI_SQL');
      if (imp) {
        field.importedExpression = imp.expression;
        field.importedDialect = imp.dialect;
      } else {
        delete field.importedExpression;
        delete field.importedDialect;
      }
      if (!keepSql) delete field.sql;
    } else if (ossie03 && field.sql !== undefined && !keepSql) {
      delete field.sql;
      delete field.stringForm;
    }
    return;
  }
  let shadowedFallback = false;
  let strippedAnsi = false;
  let changed = false;
  if (field.importedExpression !== undefined) {
    const impDialect = field.importedDialect ?? 'ANSI_SQL';
    if (entryReadsPhysicalColumn(
            field.importedExpression, impDialect, ansiDialects, ossie03,
            entityNames)) {
      if (impDialect.toUpperCase() === 'ANSI_SQL') strippedAnsi = true;
      else if (shadowsTarget(impDialect)) shadowedFallback = true;
      delete field.importedExpression;
      delete field.importedDialect;
      changed = true;
    }
  }
  if (field.expression !== undefined &&
      (shadowedFallback ||
       entryReadsPhysicalColumn(
           field.expression, 'ANSI_SQL', ansiDialects, ossie03, entityNames))) {
    shadowedFallback = true;
    delete field.expression;
    changed = true;
  }
  if (ossie03 && field.sql !== undefined &&
      (shadowedFallback || strippedAnsi ||
       entryReadsPhysicalColumn(
           field.sql, OSSIE_SQL, ansiDialects, ossie03, entityNames))) {
    delete field.sql;
    changed = true;
  }
  if (!isFieldBound(field)) {
    clearAll();
  } else if (changed) {
    delete field.stringForm;
  }
}

// Effective key/join canonical field roles per concrete entity of `model`.
export function keyAndJoinFieldRoles(
    model: SemanticModel, fieldNamesOf: ReadonlyMap<string, EntityFieldNames>,
    profile?: ProfileSpec, skipEntities?: ReadonlySet<string>,
    vanilla = flavorOf(model.version) === 'ossie') {
  const roles = new Map<string, Map<string, {role: string; slot: string; relName?: string}>>();
  const record = (entity: string, entries: readonly string[], slot: string,
                  role: string, relName?: string) => {
    if (skipEntities?.has(entity)) return;
    const known = fieldNamesOf.get(entity)?.names;
    for (const entry of entries) {
      const canonical = resolveKeyOrJoinField(entry, known, vanilla);
      if (canonical === undefined) continue;
      let map = roles.get(entity);
      if (!map) roles.set(entity, map = new Map());
      if (!map.has(canonical)) map.set(canonical, {role, slot, relName});
    }
  };
  const bindingOf = profile && new Map(profile.entities.map(e => [e.name, e]));
  const byName = new Map((model.entities ?? []).map(e => [e.name, e]));
  const excludedEntities = excludedEntitiesOf(profile, byName);
  for (const e of model.entities ?? []) {
    if (e.abstract || excludedEntities.has(e.name)) continue;
    const pe = bindingOf?.get(e.name);
    const stated = pe ? statedProfileKeys(e, pe) : undefined;
    // Skip a key slot that `pe` explicitly stated with an invalid shape rather
    // than falling back to the model file's old keys.
    const primaryKey =
        pe?.primaryKey !== undefined ? (stated!.primaryKey ?? []) : e.keys;
    const uniqueKeys = pe?.uniqueKeys !== undefined ?
        (stated!.uniqueKeys ?? []) :
        (e.uniqueKeys ?? []);
    record(e.name, primaryKey, 'primary_key', 'its primary_key');
    for (const uk of uniqueKeys) record(e.name, uk, 'unique_keys', 'its unique_keys');
  }
  const relByName = profile && new Map(profile.relationships.map(r => [r.name, r]));
  for (const r of model.relationships ?? []) {
    if (r.association || excludedEntities.has(r.source.entity) ||
        excludedEntities.has(r.destination.entity)) {
      continue;
    }
    const pr = relByName?.get(r.name);
    // Skip a half-bound profile join rather than falling back to the model's.
    if (isHalfBoundProfileJoin(pr)) continue;
    const {fromColumns, toColumns} = effectiveProfileJoin(r, pr);
    record(r.source.entity, fromColumns, 'from_columns', `relationship '${r.name}' from_columns`, r.name);
    record(r.destination.entity, toColumns, 'to_columns', `relationship '${r.name}' to_columns`, r.name);
  }
  return roles;
}

function keyShapeProblems(
    entity: Pick<Entity, 'keys'|'uniqueKeys'>,
    pe: Pick<ProfileEntityBinding, 'primaryKey'|'uniqueKeys'>): string[] {
  const problems: string[] = [];
  const rule = `a profile's keys must keep the model file's key shape`;
  const fields = (n: number) => `${n} ${plural(n, 'field', 'fields')}`;
  if (pe.primaryKey?.length && !entity.keys.length) {
    problems.push(`states primary_key, and the model file states none; ${rule}`);
  } else if (pe.primaryKey?.length && pe.primaryKey.length !== entity.keys.length) {
    problems.push(`primary_key lists ${fields(pe.primaryKey.length)}, and the model file's lists ${entity.keys.length}; ${rule}`);
  }
  const uks = pe.uniqueKeys, modelUks = nonEmptyKeys(entity.uniqueKeys);
  if (!uks?.length) return problems;
  if (!modelUks.length) {
    if (uks.some(k => k.length)) problems.push(`states unique_keys, and the model file states none; ${rule}`);
  } else if (uks.length !== modelUks.length) {
    problems.push(`unique_keys lists ${uks.length} ${plural(uks.length, 'key', 'keys')}, and the model file's lists ${modelUks.length}; ${rule}`);
  } else {
    uks.forEach((uk, i) => {
      if (uk.length && uk.length !== modelUks[i].length) {
        problems.push(`unique_keys entry ${i + 1} lists ${fields(uk.length)}, and entry ${i + 1} of the model file's lists ${modelUks[i].length}; ${rule}`);
      }
    });
  }
  return problems;
}

// Why `profile` cannot apply to `model`, or undefined: the first of
// profileProblems, then the join lists the profile states for each
// relationship. One list without the other fails, and two lists must have equal
// length. A relationship the profile gives neither list keeps the model file's
// join lists (rejected by completeness in 0.2.0dev; inherited in 0.3.0).
function profileApplyError(
    model: SemanticModel, profile: ProfileSpec): string|undefined {
  const problems = profileProblems(model, profile);
  if (problems.length) return problems[0];
  const at = `profile '${profile.name}'`;
  const ossie03 = isOssie03Version(model.version);
  for (const pr of profile.relationships) {
    const {name, fromColumns: from, toColumns: to} = pr;
    if (isHalfBoundProfileJoin(pr)) {
      return `${at}: ${profileJoinMessage(name, ossie03, from.length ? 'from_columns' : 'to_columns')}`;
    }
    if (from.length !== to.length) {
      return `${at}: ${joinLengthMessage(name, from.length, to.length)}`;
    }
  }
  return undefined;
}

// The error for a relationship a named profile does not bind with both
// 'from_columns' and 'to_columns'.
function profileJoinMessage(
    relationship: string, ossie03 = false,
    stated?: 'from_columns'|'to_columns'): string {
  if (!ossie03) {
    return `relationship '${relationship}' has no join columns in this ` +
        `profile; a named profile states both 'from_columns' and ` +
        `'to_columns' itself`;
  }
  if (stated) {
    const other = stated === 'from_columns' ? 'to_columns' : 'from_columns';
    return `relationship '${relationship}' sets '${stated}' without '${other}'; state both 'from_columns' and 'to_columns' together`;
  }
  return `relationship '${relationship}' has no join fields in this profile or the model file; state both 'from_columns' and 'to_columns'`;
}

// The error for a 0.3.0 profile's empty primary_key or unique_keys list, with
// `at` naming the entity. States the minItems rule plainly without telling the
// author to add entries, because a keyless model entity refuses any profile key.
function emptyKeyListMessage(
    at: string, key: 'primary_key'|'unique_keys'): string {
  const entry = key === 'primary_key' ? 'field' : 'key';
  return `${at} '${key}' is an empty list; it takes at least one ${entry}`;
}

// The error for an empty unique key, entry `index` of a 0.3.0 profile's
// unique_keys.
function emptyUniqueKeyMessage(at: string, index: number): string {
  return `${at}: entry ${index + 1} of 'unique_keys' is an empty list; ` +
      `it takes at least one field`;
}

// What loadProfileFile rejects in a profile's structure, in the order it
// checks, with its messages: a repeated name, a field entry with nothing to
// bind, a repeated dialect, a field both bound and excluded, `"*"` inside
// a list, and (for 0.3.0) an empty primary_key or unique_keys list, repeated
// entries in either, an empty unique key, and Google-flavor `FieldName`
// violations in key or join lists. A profile file never has these; a profile
// built in memory may.
function profileStructureErrors(
    profile: ProfileSpec, form: ExpressionForm = expressionFormFor(),
    vanilla = false,
    word: 'entity'|'dataset' = vanilla ? 'dataset' : 'entity'): string[] {
  const at = `profile '${profile.name}'`;
  const errors: string[] = [];
  const run = (fn: () => void) => {
    try { fn(); } catch (err) {
      if (!(err instanceof SemanticModelError)) throw err;
      errors.push(err.message);
    }
  };
  const checkKey = (entries: string[]|undefined, scope: string) =>
      run(() => validate03KeyEntries(entries, scope, vanilla));
  const twice = (names: string[]) =>
      names.find((n, i) => names.indexOf(n) !== i);
  const boundEntities = profile.entities.map(e => e.name);
  const dupEntity = twice(boundEntities);
  if (dupEntity) errors.push(`${at} 'entities' lists '${dupEntity}' twice`);
  const excludedEntities = profile.entitiesExclude ?? [];
  if (excludedEntities.includes('*')) {
    errors.push(
        `${at}: 'entities_exclude' does not support "*"; list the ${word} ` +
        `names explicitly`);
  }
  const dupExcludedEntity = twice(excludedEntities.filter(n => n !== '*'));
  if (dupExcludedEntity) {
    errors.push(
        `${at} 'entities_exclude' lists '${dupExcludedEntity}' twice`);
  }
  const bothEntity =
      excludedEntities.find(n => n !== '*' && boundEntities.includes(n));
  if (bothEntity) {
    errors.push(
        `${at}: ${word} '${bothEntity}' is in both 'entities' and ` +
        `'entities_exclude'`);
  }
  for (const pe of profile.entities) {
    const where = `${at}: entity '${pe.name}'`;
    if (form === '0.3') {
      if (pe.primaryKey?.length === 0) {
        errors.push(emptyKeyListMessage(where, 'primary_key'));
      }
      checkKey(pe.primaryKey, `${where} primary_key`);
      if (pe.uniqueKeys?.length === 0) {
        errors.push(emptyKeyListMessage(where, 'unique_keys'));
      }
      (pe.uniqueKeys ?? []).forEach((uk, i) => {
        if (!uk.length) {
          errors.push(emptyUniqueKeyMessage(where, i));
          return;
        }
        checkKey(uk, `${where} unique_keys entry ${i + 1}`);
      });
    }
    const bound = (pe.fields ?? []).map(f => f.name);
    const dupField = twice(bound);
    if (dupField) errors.push(`${where} 'fields' lists '${dupField}' twice`);
    for (const pf of pe.fields ?? []) {
      const fat = `${where}: field '${pf.name}'`;
      if (!isFieldBound(pf as Field)) {
        errors.push(`${fat} has no 'expression'; bind it with one${
            form === '0.3' ? '' : ", or list it in 'fields_exclude'"}`);
      }
      // Checked by the loader's reader, as a profile file's is. A binding
      // with no dialect list, which only a profile built in memory has, is
      // read as parseFieldBinding reads it.
      if (expressionDocOf(pf, form) !== undefined) {
        run(() => parseFieldBinding(pf, fat, DEFAULT_DIALECT, pe.name, form));
      }
    }
    const both = (pe.fieldsExclude ?? []).find(n => bound.includes(n));
    if (both) {
      errors.push(
          `${where}: field '${both}' is in both 'fields' and ` +
          `'fields_exclude'`);
    }
  }
  const dupRel = twice(profile.relationships.map(r => r.name));
  if (dupRel) errors.push(`${at} 'relationships' lists '${dupRel}' twice`);
  if (form === '0.3' && !vanilla) {
    for (const pr of profile.relationships) {
      run(() => rejectInvalidGoogleKeyEntries(pr.fromColumns, `${at}: relationship '${pr.name}' from_columns`));
      run(() => rejectInvalidGoogleKeyEntries(pr.toColumns, `${at}: relationship '${pr.name}' to_columns`));
    }
  }
  if (Array.isArray(profile.metricsExclude) &&
      profile.metricsExclude.includes('*')) {
    errors.push(
        `${at}: 'metrics_exclude' takes "*" on its own, not inside a list`);
  }
  return errors;
}

// The error for a model that declares a `sql` executor when a profile binds
// it: a statement names one database's tables, so it belongs in the profile.
function logicalSqlExecutorError(
    model: SemanticModel, profileName: string): string|undefined {
  const action = (model.actions ?? []).find(a => a.executor?.kind === 'sql');
  return action && sqlExecutorMessage(profileName, action.name, model.name);
}

// The error for a `sql` executor in a model that a profile applies to.
function sqlExecutorMessage(
    profileName: string, action: string, model: string): string {
  return `profile '${profileName}': action '${action}' in model '${
             model}' declares a 'sql' executor. A statement names one ` +
      `database's own tables and columns, so it belongs in the profile that ` +
      `binds them, not in the model. Move the executor into each profile ` +
      `that performs this write as DML.`;
}

// Applies what `profile` sets on the names `model` declares, and skips any
// name it does not. applyProfile checks the names first; the profile checks
// report each unknown name themselves. With `noSqlAsWritten`, a field binding
// the reader rejects only for holding no SQL is applied as a valid one is.
function applyBindings(
    model: SemanticModel, profile: ProfileSpec,
    opts: ApplyProfileOptions&{noSqlAsWritten?: boolean} = {}):
    {model: SemanticModel; errors: string[]} {
  const errors: string[] = [];
  const out: SemanticModel = structuredClone(model);
  const word = entityWord(model);
  const load = opts.load ?? {};
  const form = expressionFormFor(model.version);
  const preferred = load.dialect ?? DEFAULT_DIALECT;
  // A source or expression the loader's readers reject is left unapplied. A
  // rejected source is listed in `errors`. A rejected expression is not:
  // profileStructureErrors reports it first, in the words a profile file gets,
  // and every caller runs it before this.
  const read = <T>(readValue: () => T, list: boolean): T|undefined => {
    try {
      return readValue();
    } catch (err) {
      if (!(err instanceof SemanticModelError)) throw err;
      if (list) errors.push(readerMessage(err));
      return undefined;
    }
  };
  // An executor the profile leaves out stays as the model declares it; `null`
  // withdraws it.
  for (const pa of profile.actions ?? []) {
    const a = (out.actions ?? []).find(x => x.name === pa.name);
    if (!a || pa.executor === undefined) continue;
    if (pa.executor === null) {
      delete a.executor;
    } else {
      a.executor = structuredClone(pa.executor);
    }
  }
  const byName = new Map((out.entities ?? []).map(e => [e.name, e]));
  const excludedEntities = excludedEntitiesOf(profile, byName);
  const extended = keptAncestorNames(out.entities ?? [], excludedEntities);
  // Read once, before any edit. A line added below binds a name the entity
  // already inherits, and a line removed below is on an entity nobody extends.
  const fieldNames = declaredFieldNames(out);
  for (const pe of profile.entities) {
    const e = byName.get(pe.name);
    if (!e || e.abstract) continue;
    const parsed = pe.source === undefined ?
        undefined :
        read(() => parseSource(pe.source!, load, `${word} '${e.name}'`), true);
    if (parsed) {
      e.dataSource = parsed.dataSource;
      e.authoredSource = parsed.authoredSource;
      // The profile's source replaces the model file's, and so does its
      // looked-up dialect, or the lack of one.
      if (parsed.sourceDialect) {
        e.sourceDialect = parsed.sourceDialect;
      } else {
        delete e.sourceDialect;
      }
    }
    if (pe.primaryKey !== undefined) {
      e.keys = [...pe.primaryKey];
    }
    if (pe.uniqueKeys !== undefined) {
      if (pe.uniqueKeys.length) {
        e.uniqueKeys = pe.uniqueKeys.map(k => [...k]);
      } else {
        delete e.uniqueKeys;
      }
    }
    const inherited = fieldNames.get(e.name)!.inherited;
    for (const pf of pe.fields ?? []) {
      // An entry with nothing to bind leaves the field as it is. applyProfile
      // rejects one, and validateProfileCompleteness reports it, through
      // profileStructureErrors.
      if (!isFieldBound(pf as Field)) continue;
      // Read as a load reads the same expression in a model file. One the
      // reader rejects is left unapplied, also when a profile built in memory
      // gives it with no dialect list. Under `noSqlAsWritten`, one the reader
      // rejects only for holding no SQL is read as the schema accepts it.
      const where = `field '${e.name}.${pf.name}'`;
      const binding =
          read(() => parseFieldBinding(pf, where, preferred, e.name, form),
               false) ??
          (opts.noSqlAsWritten ?
               read(
                   () => readFieldExpression(
                       expressionDocOf(pf, form), where, preferred,
                       () => undefined, form),
                   false) :
               undefined);
      if (!binding) continue;
      let f = e.fields.find(x => x.name === pf.name);
      if (!f) {
        if (!inherited.has(pf.name)) continue;
        // Binding an inherited field redeclares it on this entity with only a
        // binding, which inheritance merges over the ancestor's definition.
        f = {name: pf.name};
        e.fields.push(f);
      }
      for (const k of FIELD_BINDING_KEYS) delete f[k];
      if (pf.dialects?.length || (form === '0.3' && pf.sql !== undefined)) {
        Object.assign(f, binding);
      } else {
        // A profile built in memory may carry a binding with no dialect list,
        // which is applied as written.
        for (const k of FIELD_BINDING_KEYS) {
          if (pf[k] !== undefined) (f as any)[k] = structuredClone(pf[k]);
        }
      }
    }
    // An exclusion applies to this entity only. A field no entity inherits
    // from this one also loses its binding; one a descendant inherits keeps
    // the binding the descendant reads.
    const below = extended.has(e.name);
    for (const name of pe.fieldsExclude ?? []) {
      const f = e.fields.find(x => x.name === name);
      if (!f || below) continue;
      if (inherited.has(name)) {
        // A line that only redeclares an inherited field goes with its
        // binding. The entity still inherits the declaration.
        e.fields = e.fields.filter(x => x !== f);
      } else {
        for (const k of FIELD_BINDING_KEYS) delete f[k];
      }
    }
    if (pe.fieldsExclude?.length) {
      e.excludedFields =
          [...new Set([...(e.excludedFields ?? []), ...pe.fieldsExclude])];
    }
  }
  // A side the profile leaves empty keeps the model file's columns.
  for (const pr of profile.relationships) {
    const r = (out.relationships ?? []).find(x => x.name === pr.name);
    if (!r) continue;
    if (pr.fromColumns.length) r.source.columns = [...pr.fromColumns];
    if (pr.toColumns.length) r.destination.columns = [...pr.toColumns];
  }
  if (profile.metricsExclude !== undefined) {
    const names = profile.metricsExclude === '*' ?
        allMetrics(out).map(m => m.qualifiedName) :
        profile.metricsExclude;
    if (names.length) {
      out.excludedMetrics =
          [...new Set([...(out.excludedMetrics ?? []), ...names])];
    }
  }
  const entityNames = (out.entities ?? []).map(e => e.name);
  const baseByName = excludedEntities.size ?
      new Map((model.entities ?? []).map(e => [e.name, e])) :
      undefined;
  const baseModelDialect = excludedEntities.size ?
      sourcesDialect(model) :
      undefined;
  if (excludedEntities.size) {
    for (const name of excludedEntities) {
      const e = byName.get(name);
      if (e) clearEntityBinding(e);
    }
    for (const r of out.relationships ?? []) {
      if (excludedEntities.has(r.source.entity) ||
          excludedEntities.has(r.destination.entity)) {
        r.source.columns = [];
        r.destination.columns = [];
        if (r.association) {
          r.association.dataSource = '';
          r.association.keys = [];
          r.association.sourceColumns = [];
          r.association.destinationColumns = [];
          for (const f of r.association.fields ?? []) {
            for (const k of FIELD_BINDING_KEYS) delete f[k];
          }
        }
      }
    }
    out.excludedEntities =
        [...new Set([...(out.excludedEntities ?? []), ...excludedEntities])];
  }
  // The load read each ANSI_SQL metric in the dialect the model file's sources
  // imply, or with the generic parser when they imply none. The profile's
  // sources can imply another dialect, so each metric with no authored entity
  // is inferred again, as a load of the model file with these sources would
  // infer it. A metric whose new reading does not pin exactly one entity has
  // none.
  const impliedDialect = sourcesDialect(out);
  if (excludedEntities.size) {
    const ossie03 = isOssie03Version(out.version);
    const survivingConcrete = (out.entities ?? []).filter(
        e => !e.abstract && !excludedEntities.has(e.name));
    const targetDialects = impliedDialect ?
        new Set([impliedDialect.toUpperCase()]) :
        survivingConcrete.length &&
                survivingConcrete.every(e => tableDialects(e, true)) ?
        new Set(possibleDialects(survivingConcrete).map(d => d.toUpperCase())) :
        undefined;
    for (const name of excludedEntities) {
      const e = byName.get(name);
      if (!e) continue;
      delete e.strippedFields;
      if (!extended.has(name)) {
        for (const f of e.fields) {
          for (const k of FIELD_BINDING_KEYS) delete f[k];
        }
      } else {
        const orig = baseByName?.get(name);
        const origDialect = orig && (orig.authoredSource || orig.dataSource) ?
            sourcesDialect({entities: [orig]}) :
            baseModelDialect;
        const ansiDialects = [impliedDialect, origDialect];
        const stripped: string[] = [];
        for (const f of e.fields) {
          const wasBound = isFieldBound(f);
          stripPhysicalFieldBindings(
              f, ansiDialects, targetDialects, preferred, ossie03, entityNames);
          if (wasBound && !isFieldBound(f)) stripped.push(f.name);
        }
        if (stripped.length) e.strippedFields = stripped;
      }
    }
  }
  for (const m of out.metrics ?? []) {
    if (m.authoredEntity !== undefined) continue;
    const {referenced} = inferMetricEntities(
        m, entityNames, preferred, impliedDialect, out.version);
    if (referenced.length === 1) {
      m.entity = referenced[0];
    } else if (
        !referenced.length && m.entity && excludedEntities.has(m.entity)) {
      // Keep base-model excluded owner across dialect switches.
    } else {
      delete m.entity;
    }
  }
  return {model: out, errors};
}

export const TEST_ONLY = {applyBindings};

// The message of an error the loader's source or expression reader throws,
// without the prefix a model file's load gives it.
export function readerMessage(err: SemanticModelError): string {
  return err.message.replace(/^Semantic model load error: /, '');
}

// The entities another entity extends, directly or through others: exactly
// those named in some other entity's `extends`.
function entitiesWithDescendants(model: SemanticModel): Set<string> {
  return new Set((model.entities ?? []).flatMap(
      e => (e.extends ?? []).filter(p => p !== e.name)));
}

// Reads a parsed profile file into a ProfileSpec, throwing on anything a
// profile may not say. Shared by loadProfileFile and the loader's reading of a
// vanilla GOOGLE block's profiles, so the two agree on what a valid profile is.
export function profileSpecOf(
    doc: any, profileName: string,
    opts?: {version?: FormatVersion}): ProfileSpec {
  const form = expressionFormFor(opts?.version);
  const vanilla =
      opts?.version !== undefined && flavorOf(opts.version) === 'ossie';
  const where = `profile '${profileName}'`;
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) ||
      doc.semantic_model !== undefined) {
    throw new SemanticModelError(`${where} is not a profile file`);
  }
  if (doc.version !== undefined) {
    throw new SemanticModelError(
        `${where} sets 'version'; a profile file takes its version from the ` +
        `model file beside it, so remove the line`);
  }
  if (doc.datasets !== undefined) {
    throw new SemanticModelError(
        `${where} lists its bindings under 'datasets'; a profile lists them ` +
        `under 'entities'`);
  }
  if (doc.datasets_exclude !== undefined) {
    throw new SemanticModelError(
        `${where} lists exclusions under 'datasets_exclude'; a profile lists ` +
        `them under 'entities_exclude'`);
  }
  // The profile's own name is checked against the file name below.
  requireKeys(doc, PROFILE_FILE_KEYS, where, [], false);
  if (doc.name !== profileName) {
    throw new SemanticModelError(
        `${where} declares name '${doc.name ?? ''}', which does not match ` +
        `its file's profile name '${profileName}'`);
  }
  const spec: ProfileSpec = {
    name: profileName,
    entities: listOf(doc.entities, `${where} 'entities'`)
                  .map(e => profileEntity(e, where, form, vanilla)),
    relationships:
        listOf(doc.relationships, `${where} 'relationships'`).map(r => {
          requireKeys(
              r, PROFILE_RELATIONSHIP_KEYS, `${where}: relationship`,
              ['relationships', 0]);
          const at = `${where}: relationship '${r.name}'`;
          // An empty list is rejected as a load rejects one, so an empty side
          // here can only mean a side the profile leaves out.
          for (const key of ['from_columns', 'to_columns']) {
            if (Array.isArray(r[key]) && !r[key].length) {
              throw new SemanticModelError(
                  `${at} '${key}' lists no ${form === '0.3' ? 'field' : 'column'}`);
            }
          }
          // A side the profile leaves out is empty. In 0.2.0dev completeness
          // rejects any missing side; in 0.3.0 omitting both inherits the
          // model file's join fields while stating only one is rejected.
          const binding: ProfileRelationshipBinding = {
            name: r.name,
            fromColumns: stringList(r.from_columns, `${at} 'from_columns'`),
            toColumns: stringList(r.to_columns, `${at} 'to_columns'`),
          };
          if (form === '0.3' && !vanilla) {
            rejectInvalidGoogleKeyEntries(binding.fromColumns, `${at} from_columns`);
            rejectInvalidGoogleKeyEntries(binding.toColumns, `${at} to_columns`);
          }
          return binding;
        }),
  };
  if (doc.entities_exclude !== undefined) {
    if (doc.entities_exclude === '*') {
      throw new SemanticModelError(
          `${where}: 'entities_exclude' does not support "*"; list the ${
              vanilla ? 'dataset' : 'entity'} names explicitly`);
    }
    spec.entitiesExclude =
        stringList(doc.entities_exclude, `${where} 'entities_exclude'`);
  }
  if (doc.metrics_exclude !== undefined) {
    const ex = doc.metrics_exclude;
    if (ex !== '*' &&
        !(Array.isArray(ex) &&
          ex.every((n: unknown) => typeof n === 'string'))) {
      throw new SemanticModelError(
          `${where}: 'metrics_exclude' must be "*" or a list of metric names`);
    }
    spec.metricsExclude = ex;
  }
  if (doc.actions !== undefined) {
    // Actions are out of preview scope and gain no new checks, so when a
    // profile lists an action twice, the last entry wins.
    spec.actions = listOf(doc.actions, `${where} 'actions'`).map(a => {
      requireKeys(a, PROFILE_ACTION_KEYS, `${where}: action`, ['actions', 0]);
      if (a.executor === undefined) return {name: a.name};
      return {
        name: a.name,
        executor: a.executor === null ?
            null :
            parseExecutor(a.executor, `${where}: action '${a.name}'`),
      };
    });
  }
  // A repeated name, a field with nothing to bind, a field both bound and
  // excluded, and "*" inside a list, judged as for a profile held in memory.
  const problems = profileStructureErrors(spec, form, vanilla);
  if (problems.length) throw new SemanticModelError(problems[0]);
  return spec;
}

function profileEntity(
    e: any, where: string, form: ExpressionForm = expressionFormFor(),
    vanilla = false): ProfileEntityBinding {
  requireKeys(e, PROFILE_ENTITY_KEYS, `${where}: entity`, ['datasets', 0]);
  const at = `${where}: entity '${e.name}'`;
  const binding: ProfileEntityBinding = {name: e.name};
  if (e.source !== undefined) {
    if (typeof e.source !== 'string') {
      // A 0.3.0 profile names a table as its model file does, so a mapping
      // gets the model file's reason.
      if (form === '0.3' && isRecord(e.source)) {
        throw new SemanticModelError(
            `${at} 'source' ${tableSourceProblem(e.source)}`);
      }
      throw new SemanticModelError(`${at} 'source' must be a string`);
    }
    binding.source = e.source;
  }
  if (e.primary_key !== undefined) {
    binding.primaryKey = stringList(e.primary_key, `${at} 'primary_key'`);
    if (form === '0.3') {
      if (!binding.primaryKey.length) {
        throw new SemanticModelError(emptyKeyListMessage(at, 'primary_key'));
      }
      validate03KeyEntries(binding.primaryKey, `${at} primary_key`, vanilla);
    }
  }
  if (e.unique_keys !== undefined) {
    binding.uniqueKeys = listOf(e.unique_keys, `${at} 'unique_keys'`)
                             .map(k => stringList(k, `${at} 'unique_keys'`));
    if (form === '0.3') {
      if (!binding.uniqueKeys.length) {
        throw new SemanticModelError(emptyKeyListMessage(at, 'unique_keys'));
      }
      binding.uniqueKeys.forEach((uk, i) => {
        if (!uk.length) {
          throw new SemanticModelError(emptyUniqueKeyMessage(at, i));
        }
        validate03KeyEntries(uk, `${at} unique_keys entry ${i + 1}`, vanilla);
      });
    }
  }
  if (e.fields !== undefined) {
    binding.fields = listOf(e.fields, `${at} 'fields'`).map(f => {
      requireKeys(
          f, PROFILE_FIELD_KEYS, `${at}: field`, ['datasets', 0, 'fields', 0]);
      const fat = `${at}: field '${f.name}'`;
      return f.expression === undefined ?
          {name: f.name} :
          {
            name: f.name,
            ...parseFieldExpression(
                f.expression, fat, DEFAULT_DIALECT, e.name, form),
          };
    });
  }
  if (e.fields_exclude !== undefined) {
    binding.fieldsExclude =
        stringList(e.fields_exclude, `${at} 'fields_exclude'`);
  }
  return binding;
}

// Checks that `obj` is a mapping carrying only `allowed` keys and, unless
// `named` is false, a string `name`. `level` is the path of the same level in
// a model file, below its model (see modelFileKeysAt).
function requireKeys(
    obj: any, allowed: Set<string>, where: string,
    level: readonly PropertyKey[], named = true): void {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new SemanticModelError(`${where} is not a mapping`);
  }
  if (named && typeof obj.name !== 'string') {
    throw new SemanticModelError(`${where} has no 'name'`);
  }
  const at = named && obj.name !== undefined ? `${where} '${obj.name}'` : where;
  for (const k of Object.keys(obj)) {
    if (allowed.has(k)) continue;
    throw new SemanticModelError(
        modelFileKeysAt(level).includes(k) ?
            notAllowed(at, k) :
            `${at}: unknown key '${k}'; it takes ${
                listed([...allowed].map(a => `'${a}'`))}${
                obj[k] === null ? `. ${COMMA_ADVICE}` : ''}`);
  }
}

function listOf(value: unknown, where: string): any[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new SemanticModelError(`${where} must be a list`);
  }
  return value;
}

function stringList(value: unknown, where: string): string[] {
  const list = listOf(value, where);
  if (!list.every(v => typeof v === 'string')) {
    throw new SemanticModelError(`${where} must be a list of names`);
  }
  return list;
}

// ---------------------------------------------------------------------------
// Whether a profile can be deployed.
// ---------------------------------------------------------------------------


// The dialect each system's sources infer, keyed by the
// system databaseOf puts first.
const DIALECT_OF_SYSTEM: Record<string, string> = {
  bigquery: 'BIGQUERY',
  spanner: 'SPANNER',
  alloydb: 'ALLOYDB',
  cloudsql_mysql: 'MYSQL',
  cloudsql_postgresql: 'POSTGRES',
};
// Each text a field's or metric's expression carries, with the dialect it is
// written in.
export function expressionSources(
    f: Pick<
        Field,
        'sql'|'expression'|'dialects'|'importedExpression'|'importedDialect'>):
    Array<{text: string; dialect: string}> {
  const out: Array<{text: string; dialect: string}> = [];
  if (f.sql !== undefined) out.push({text: f.sql, dialect: OSSIE_SQL});
  for (const d of f.dialects ?? []) {
    out.push({text: d.expression, dialect: d.dialect});
  }
  for (const text of [f.expression, f.importedExpression]) {
    if (text !== undefined && !out.some(o => o.text === text)) {
      out.push({text, dialect: dialectOf(f, text)});
    }
  }
  return out;
}

// The texts a database of tables whose sources imply `dialect` runs for a field
// or metric, each with the dialect to read it in. Tables of one dialect run the
// entry for that dialect, or the ANSI_SQL entry when there is none, and their
// database runs an ANSI_SQL text as its own SQL. A field held without a
// dialect list offers its imported text when that is in `dialect`, and
// otherwise the text the loader picked. With no known dialect, every text
// counts, each read in the dialect it is written in. With a null dialect, which
// no lookup read, the text the database runs is not known, and none counts.
export function textsFor(
    f: Pick<
        Field,
        'sql'|'expression'|'dialects'|'importedExpression'|'importedDialect'>,
    dialect: string|null|undefined): Array<{text: string; dialect: string}> {
  if (dialect === null) return [];
  if (dialect === undefined) return expressionSources(f);
  if (dialect === OSSIE_SQL && f.sql !== undefined) {
    return [{text: f.sql, dialect}];
  }
  // The text a database of this dialect runs: its own entry, or the
  // ANSI_SQL one.
  const text = expressionForDialect(f, dialect as SqlDialect);
  return text !== undefined ? [{text, dialect}] : [];
}

// Like textsFor, falling back to `f.sql` when `dialect` has no native/ANSI_SQL
// entry so dependency and pruning checks still inspect a sql-only 0.3.0 binding.
export function textsOrSql(
    f: Parameters<typeof textsFor>[0],
    dialect: string|null|undefined): Array<{text: string; dialect: string}> {
  const texts = textsFor(f, dialect);
  return texts.length || dialect === null || f.sql === undefined ?
      texts :
      [{text: f.sql, dialect: OSSIE_SQL}];
}

// Whether a field or metric holds SQL but has no text in any of `dialects`
// and no ANSI_SQL text, so no table of those dialects runs it.
export function noTextFor(
    f: Parameters<typeof textsFor>[0], dialects: string[]): boolean {
  return isFieldBound(f) && dialects.every(d => !textsFor(f, d).length);
}

// An entity's table as a message names it, with every dialect it may run. A
// table whose dialect neither a lookup nor its name gives is `unread` and
// named after its system.
export interface TableDialects {
  name: string;
  dialects: string[];
  unread?: boolean;
  // Set for a Cloud SQL table read as MySQL from a name with no schema.
  guessed?: boolean;
}

// The table of `entity`, or undefined when the load does not know its
// dialect. With `withUnread`, a Cloud SQL, Spanner or third-party table no
// lookup has read is given too, and a Cloud SQL name with no schema gives
// MySQL.
export function tableDialects(
    entity: Pick<Entity, 'abstract'|'authoredSource'|'dataSource'|'sourceDialect'>,
    withUnread: boolean): TableDialects|undefined {
  const dialect = sourcesDialect({entities: [entity]});
  if (dialect) return {name: dialect, dialects: [dialect]};
  if (!withUnread) return undefined;
  const source = writtenSource(entity);
  const table = cloudSqlTableOf(source);
  if (table) {
    // Only a MySQL table's name has no schema.
    const mysql = DIALECT_OF_SYSTEM.cloudsql_mysql;
    if (table.schema === undefined) {
      return {name: mysql, dialects: [mysql], guessed: true};
    }
    const dialects = [...new Set(Object.values(DIALECT_OF_ENTRY_TYPE))].filter(
        d => d !== mysql);
    return {name: 'Cloud SQL', dialects, unread: true};
  }
  if (thirdPartyEntryOf(source)) {
    const dialects = [...DIALECT_OF_FQN_PREFIX.values()];
    return {name: 'third-party', dialects, unread: true};
  }
  if (spannerDatabaseOf(source)) {
    return {name: 'Spanner', dialects: ['SPANNER', 'POSTGRES'], unread: true};
  }
  return undefined;
}

// Every dialect the tables of the concrete `entities` may have, a table no
// lookup read included.
export function possibleDialects(
    entities: ReadonlyArray<Parameters<typeof tableDialects>[0]>): string[] {
  return [...new Set(entities.filter(e => !e.abstract)
                         .flatMap(e => tableDialects(e, true)?.dialects ?? []))];
}

// Each field of each entity whose table `tableDialects(entity, withUnread)`
// gives, with that table. An inherited field is listed on each entity that
// inherits it.
export function fieldsOnTables(model: SemanticModel, withUnread = false):
    Array<{entity: Entity; field: Field; table: TableDialects}> {
  return resolvedEntities(model).flatMap(entity => {
    const table = tableDialects(entity, withUnread);
    if (!table) return [];
    return (entity.fields ?? []).map(field => ({entity, field, table}));
  });
}

// The import command, ending in `flags`, that keeps the model file of `model`
// in its own flavor: `--flavor google` for a Google model, `--flavor ossie` for
// a vanilla one, and both flavors when no model is known. Push reads only files
// written for kcmd, so the command takes `--input first-party`. A third-party
// import names the command for the file it imports instead, which reads that
// file as another product's.
export function importCommand(
    flags: string,
    model?: Pick<SemanticModel, 'version'|'thirdPartyImport'>): string {
  const flavor =
      model?.version === undefined ? '<ossie|google>' : flavorOf(model.version);
  const input = model?.thirdPartyImport ? '' : ' --input first-party';
  return `kcmd import <file>${input} --flavor ${flavor} ${flags}`;
}

// Target dialects to translate into for `profile` of `model`, matching its
// accepted concrete sources: BIGQUERY for BigQuery/BigLake, SPANNER for Spanner
// GoogleSQL, and none otherwise. When all stated sources are Spanner tables and
// none is known non-GoogleSQL, `unread` lists the Spanner databases missing
// from `sourceDialects`.
export function profileTranspileTargets(
    profile: ProfileSpec, model: Pick<SemanticModel, 'entities'>,
    sourceDialects?: ReadonlyMap<string, string>):
    {targets: readonly SqlDialect[]; unread: string[]} {
  const concrete = new Set((model.entities ?? []).filter(e => !e.abstract).map(e => e.name));
  const entities = profile.entities.flatMap(({name, source}) => {
    if (!concrete.has(name) || source === undefined) return [];
    try { parseSource(source, {}, ''); } catch (err) {
      if (err instanceof SemanticModelError) return [];
      throw err;
    }
    const key = dialectLookupKey(source.trim());
    return [{authoredSource: source, dataSource: source, sourceDialect: key ? sourceDialects?.get(key) : undefined}];
  });
  const dialect = sourcesDialect({entities});
  if (dialect === 'BIGQUERY' || dialect === 'SPANNER') return {targets: [dialect], unread: []};
  if (entities.length > 0 && entities.every(e => spannerDatabaseOf(e.authoredSource.trim()) !== undefined &&
      (e.sourceDialect === undefined || e.sourceDialect === 'SPANNER'))) {
    return {
      targets: [],
      unread: [...new Set(entities.filter(e => e.sourceDialect === undefined)
          .map(e => spannerDatabaseOf(e.authoredSource.trim())!))],
    };
  }
  return {targets: [], unread: []};
}

// Whether `profile` is a BigQuery profile of `model`: each accepted source it
// states for a concrete entity of `model` is BigQuery or BigLake, and at least one is stated.
export function isBigQueryProfile(
    profile: ProfileSpec, model: Pick<SemanticModel, 'entities'>): boolean {
  return profileTranspileTargets(profile, model).targets.includes('BIGQUERY');
}

// Whether `kcmd import --transpile` adds a translation in a dialect a table of
// `model` or `profiles` runs: BigQuery when one binds a BigQuery table, or, in
// 0.3.0, Spanner when one binds a Spanner GoogleSQL table (or an unread Spanner
// table before lookup, when `sourceDialects` is undefined).
export function transpilesSomething(
    model: SemanticModel, profiles: ProfileSpec[] = [],
    sourceDialects?: ReadonlyMap<string, string>): boolean {
  const toEnt = (source: string|undefined) => {
    const key = source ? dialectLookupKey(source.trim()) : undefined;
    return {dataSource: source ?? '', authoredSource: source, sourceDialect: key ? sourceDialects?.get(key) : undefined};
  };
  const onBigQuery = (e: Pick<Entity, 'abstract'|'authoredSource'|'dataSource'|'sourceDialect'>) =>
      sourcesDialect({entities: [e]}) === 'BIGQUERY';
  const onSpanner = (e: Pick<Entity, 'abstract'|'authoredSource'|'dataSource'|'sourceDialect'>) => {
    const src = writtenSource(e).trim();
    const key = src ? dialectLookupKey(src) : undefined;
    const lookedUp = e.sourceDialect ?? (key ? sourceDialects?.get(key) : undefined);
    const d = sourcesDialect({entities: [{...e, sourceDialect: lookedUp}]});
    return d === 'SPANNER' || (d === null && sourceDialects === undefined &&
        spannerDatabaseOf(src) !== undefined && lookedUp === undefined);
  };
  const modelEntities = model.entities ?? [];
  const ossie03 = isOssie03Version(model.version);
  const allProfiles = ossie03 ? [...new Set([...(model.profiles ?? []), ...profiles])] : profiles;
  const bqProfiles = ossie03 ? allProfiles.filter(p => isBigQueryProfile(p, model)) : profiles;
  const spProfiles = ossie03 ? allProfiles.filter(p => {
    const {targets, unread} = profileTranspileTargets(p, model, sourceDialects);
    return targets.includes('SPANNER') || (sourceDialects === undefined && unread.length > 0);
  }) : [];
  const profileHasBigQuery = ossie03 ?
      bqProfiles.length > 0 :
      profiles.some(p => p.entities.some(pe => onBigQuery(toEnt(pe.source))));
  const hasBigQuery = modelEntities.some(onBigQuery) || profileHasBigQuery;
  const hasSpanner = ossie03 && (modelEntities.some(onSpanner) || spProfiles.length > 0);
  if (!hasBigQuery && !hasSpanner) return false;
  const entityNames = modelEntities.map(e => e.name);
  const metrics = allMetrics(model);
  const translates = (
      fn: typeof bigQueryTranslation, checked: readonly ProfileSpec[],
      ctx: {model: SemanticModel; profiles: ProfileSpec[]; sourceDialects?: ReadonlyMap<string, string>; optimisticSpanner?: boolean}) =>
      modelEntities.some(e => (e.fields ?? []).some(f => fn(f, entityNames, ctx) !== undefined)) ||
      metrics.some(({metric, owner}) =>
          fn(metric, entityNames, {...ctx, owner, metricName: metric.name}) !== undefined) ||
      checked.some(p => p.entities.some(pe => (pe.fields ?? []).some(f => fn(f, entityNames, ctx) !== undefined)));
  if (hasBigQuery && translates(
      bigQueryTranslation, bqProfiles, {model, profiles: allProfiles, sourceDialects})) {
    return true;
  }
  if (hasSpanner && translates(
      spannerTranslation, spProfiles,
      {model, profiles: allProfiles, sourceDialects, optimisticSpanner: sourceDialects === undefined})) {
    return true;
  }
  return false;
}

// What the import that the advice to add a translated text suggests gives, by
// the name push's messages give its model document: null when it would write
// its files, or the first error it would stop on. A command that may give the
// advice runs that import first, writing nothing (see transpilesSomething).
export type TranspileOutcomes = ReadonlyMap<string, string|null>;

export interface TranspileAdviceContext {
  owner?: Entity;
  metricName?: string;
  profiles?: readonly ProfileSpec[];
  sourceDialects?: ReadonlyMap<string, string>;
}

// The advice to add a `dialect` text (BIGQUERY, or SPANNER in 0.3.0) to `node`
// ("add one with '<command>'", followed by the first blocking import error in
// `outcomes` when present), or undefined when translation produces none.
export function transpileAdvice(
    model: Pick<SemanticModel, 'entities'|'version'|'thirdPartyImport'|'profiles'>,
    document: string,
    node: Pick<Field, 'sql'|'dialects'|'expression'|'importedExpression'|'importedDialect'>,
    outcomes?: TranspileOutcomes, ctx?: TranspileAdviceContext,
    dialect: string = 'BIGQUERY'): string|undefined {
  const ossie03 = isOssie03Version(model.version);
  const entityNames = (model.entities ?? []).map(e => e.name);
  if (dialect === 'SPANNER') {
    if (!ossie03 || node.sql === undefined ||
        spannerTranslation(node, entityNames, {model, ...ctx}) === undefined) {
      return undefined;
    }
  } else {
    const hasSource = node.importedExpression !== undefined ||
        (ossie03 && node.sql !== undefined);
    if (!hasSource || bigQueryTranslation(node, entityNames, {model, ...ctx}) === undefined) {
      return undefined;
    }
  }
  const command = `add one with '${importCommand('--transpile', model)}'`;
  const stop = outcomes?.get(document);
  return stop ? `${command} after fixing this: ${stop.trimEnd().replace(/\.$/, '')}` : command;
}

// The advice suffix for a node lacking text in `dialect`: "; give it one", or
// "; give it one, or <transpileAdvice>" for BIGQUERY (or SPANNER in 0.3.0).
export function importHint(
    f: Parameters<typeof transpileAdvice>[2], dialect: string,
    model: Parameters<typeof transpileAdvice>[0], document: string,
    outcomes?: TranspileOutcomes, ctx?: TranspileAdviceContext): string {
  const advice = dialect === 'BIGQUERY' || (dialect === 'SPANNER' && isOssie03Version(model.version)) ?
      transpileAdvice(model, document, f, outcomes, ctx, dialect) :
      undefined;
  return advice ? `; give it one, or ${advice}` : '; give it one';
}

// The dialect a model's sources imply: that of the one database every concrete
// entity with a source reads from, or undefined when they name several, a
// source names none, or no entity has one. It is null when every source is a
// table whose dialect no lookup read (see dialectOfSources).
export function sourcesDialect(model: {
  entities?: ReadonlyArray<
      Pick<Entity, 'abstract'|'authoredSource'|'dataSource'|'sourceDialect'>>;
}): string|null|undefined {
  return dialectOfSources(
      (model.entities ?? [])
          .filter(e => !e.abstract && (e.authoredSource || e.dataSource))
          .map(e => ({
                 source: writtenSource(e),
                 lookedUp: e.sourceDialect,
               })));
}

// The dialect every one of `sources` implies, or undefined when one names no
// database in an accepted form or two imply different dialects. Two databases
// of one system, such as two AlloyDB databases, imply that system's dialect.
// A three-part dotted name names BigQuery.
//
// A Cloud SQL table written as its resource name, a third-party table and a
// Spanner table imply the dialect a lookup gave in `lookedUp`
// (LoadOptions.sourceDialects): the one their catalog entry or Spanner
// database gives. When every source is such a table and none was looked up,
// as when `kcmd import` cannot read them, the dialect is null: how their
// database reads an ANSI_SQL text is not known, so a check reads no such text.
function dialectOfSources(sources: Array<{source: string; lookedUp?: string}>):
    string|null|undefined {
  if (sources.length &&
      sources.every(s => dialectLookupKey(s.source.trim()) && !s.lookedUp)) {
    return null;
  }
  const dialects = new Set<string|undefined>(sources.map(({source, lookedUp}) => {
    const s = source.trim();
    if (dialectLookupKey(s)) return lookedUp;
    const db = databaseOf(s) ??
        (/^[^./:\s`]+\.[^./:\s`]+\.[^./:\s`]+$/.test(s) ? 'bigquery' :
                                                         undefined);
    return db ? DIALECT_OF_SYSTEM[db.split('/')[0]] : undefined;
  }));
  if (dialects.size !== 1) return undefined;
  return [...dialects][0];
}

// The first entity of `bindings` in each database their sources name, for the
// one-database rule. A source that names no database is left out.
export function firstEntityPerDatabase(
    bindings: ReadonlyArray<{entity: string; source: string; lookedUp?: string}>,
    sourceDatabases?: ReadonlyMap<string, string>): string[] {
  const databases = new Map<string, string>();
  // Each table whose entry no lookup read, with the keys of the databases it
  // may be in: its PostgreSQL database or its SQL Server instance for a Cloud
  // SQL table in a schema, and any third-party database for a third-party
  // table. `key` is the one it takes when it counts as a database of its own.
  const unreadTables:
      Array<{entity: string; key: string; fits: (key: string) => boolean}> = [];
  const isThirdParty = (k: string) => k.startsWith('thirdparty/') ||
      [...DIALECT_OF_FQN_PREFIX.keys()].some(p => k.startsWith(`${p}/`));
  for (const {entity, source, lookedUp} of bindings) {
    const s = source.trim();
    const db = databaseOf(s);
    if (!db) continue;
    // One query reaches every database of a SQL Server instance, so a SQL
    // Server table is keyed by its instance. A third-party table is in the
    // database its entry's fullyQualifiedName names. A Cloud SQL table in a
    // schema may be either engine's, so for it and for a third-party table
    // the entry decides which database of its system it is in. A table whose
    // entry no lookup read is compared after the loop.
    const table = cloudSqlTableOf(s);
    const instance = table?.resourceName.split('/databases/')[0];
    if (lookedUp === undefined && table?.schema !== undefined) {
      const fits = (k: string) => k === db || k === instance;
      unreadTables.push({entity, key: instance!, fits});
      continue;
    }
    if (lookedUp === undefined && db === 'thirdparty') {
      unreadTables.push({entity, key: 'thirdparty/', fits: isThirdParty});
      continue;
    }
    const key = table && lookedUp === 'SQLSERVER' ? instance! :
        db !== 'thirdparty' ? db :
        sourceDatabases?.get(s) ?? `thirdparty/${lookedUp}`;
    if (!databases.has(key)) databases.set(key, entity);
  }
  // A third-party table whose entry names no database is in the database of
  // the other tables of its system.
  for (const [prefix, systemDialect] of DIALECT_OF_FQN_PREFIX) {
    if ([...databases.keys()].some(k => k.startsWith(`${prefix}/`))) {
      databases.delete(`thirdparty/${systemDialect}`);
    }
  }
  // A table whose entry no lookup read counts as another database only when
  // none of the databases it may be in holds another table. Tables of two
  // systems are never in one database, so it always counts beside a table of
  // another system.
  for (const u of unreadTables) {
    if (![...databases.keys()].some(u.fits)) databases.set(u.key, u.entity);
  }
  return [...databases.values()];
}

// The sources `profile` states for the concrete entities of `profiled`, the
// model with the profile applied, each with the dialect a lookup gave. A
// source the loader's reader rejects leaves its entity the model file's table
// and dialect, so it is left out. databaseOf still reads some rejected
// sources, such as one with a leading `//`. A source that names no database
// is left out too.
function statedSources(profiled: SemanticModel, profile: ProfileSpec):
    Array<{entity: string; source: string; lookedUp?: string}> {
  const bindingOf = new Map(profile.entities.map(pe => [pe.name, pe]));
  return (profiled.entities ?? []).flatMap(e => {
    const source = bindingOf.get(e.name)?.source;
    if (e.abstract || source === undefined || !databaseOf(source.trim()) ||
        e.authoredSource !== source.trim()) {
      return [];
    }
    return [{entity: e.name, source, lookedUp: e.sourceDialect}];
  });
}

/**
 * The dialect push reads the SQL of `profile` in: the one the sources the
 * profile states imply, as dialectOfSources gives it. `profiled` is the model
 * with the profile applied. A table the model file names for an entity the
 * profile gives no source does not count.
 */
export function profileDialect(
    profiled: SemanticModel, profile: ProfileSpec): string|null|undefined {
  return dialectOfSources(statedSources(profiled, profile));
}

/** What the caller of validateProfileCompleteness checks itself. */
export interface CompletenessOptions extends DialectLoad {
  // The caller warns about the model file's SQL that it reads, which it does
  // only when the hierarchy of the model it checks resolves. It reads an
  // ANSI_SQL text in `dialect`, as generic SQL when that is unset, and not at
  // all when it is null, and every other entry in its own dialect. A warning
  // about the model file's SQL is left out when the caller also warns about
  // each text this check cannot read: an entry in a dialect other than
  // ANSI_SQL, or an ANSI_SQL text when this profile's dialect is `dialect` or
  // the caller cannot read it either. The caller also reports each field of
  // the model file that names itself, read in `dialect`, and this check
  // leaves that report out.
  ownSqlOnly?: {dialect?: string|null};
  // The model file's document, which push's messages that the advice to add a
  // BigQuery text quotes name. Defaults to the model's name.
  document?: string;
  // For 0.3.0 models, whether missing target/ANSI_SQL text refuses (true when
  // a deployment uses this profile) or warns (false on undeployed / catalog-only
  // profiles). Ignored for 0.2.0dev, which always refuses.
  refusesMissingText?: boolean;
  // For 0.3.0 models, whether the model file's own bindings refuse missing
  // text (true when a deployment uses 'default'). Used to avoid suppressing
  // a deployed profile's error when the model file only warns.
  defaultRefusesMissingText?: boolean;
  // For 0.3.0 models, the model file's fields validateInlineDialects reported
  // in this run, as fieldLabel names them. When given, a field the profile
  // binds as the model file does is left to that report only when it is
  // listed here, and this check reports it otherwise.
  inlineItems?: ReadonlySet<string>;
  // Called when the check has read each field and metric for a text this
  // profile's database runs, which it does only once the profile's sources
  // give one dialect, with those it reports as having none and the fields it
  // leaves to validateInlineDialects' report, as fieldLabel and metricLabel
  // name them.
  onMissingTextChecked?: (reported: string[], deferred: string[]) => void;
  // For 0.3.0 models, whether a deployment using this profile targets Spanner,
  // which has no measures, so only excluding metrics passes.
  deployedToSpanner?: boolean;
}

/**
 * Returns one message per reason `profile` cannot be deployed against
 * `baseModel`, or an empty list. Checks a single profile: nothing unknown,
 * every field it binds holding SQL on each entity that inherits it, every
 * concrete entity bound or excluded and all bound ones in one database, its
 * keys (physical columns stated per entity in 0.2.0dev; field names keeping
 * the model file's key shape and inherited when omitted in 0.3.0), every
 * relationship between bound entities bound (inherited when both join lists
 * are omitted in 0.3.0; none touching excluded entities listed), every field
 * the model file leaves unbound accounted for, every field whose expression
 * reads a column restated or excluded, and exclusions closed under dependency,
 * metrics included. The check that join columns cover a key of the target is in
 * validateProfileConsistency. An expression the SQL parser cannot read
 * is skipped by the rules that read references, with a message in `warnings`.
 * `opts` says what the caller checks itself, so that nothing is reported
 * twice.
 */
export function validateProfileCompleteness(
    baseModel: SemanticModel, profile: ProfileSpec, warnings: string[] = [],
    opts: CompletenessOptions = {}): string[] {
  const document = opts.document ?? baseModel.name;
  const word = entityWord(baseModel);
  const is03 = isOssie03Version(baseModel.version);
  const vanilla = is03 && flavorOf(baseModel.version) === 'ossie';
  const errors: string[] = [];
  // Each field or metric whose SQL the parser cannot read, reported once, by
  // the label fieldLabel or metricLabel gives it.
  const unreadable = new Set<string>();
  const at = `profile '${profile.name}'`;
  // What a profile file could not say, for a profile built in memory, and
  // every name the model does not take, as applyProfile judges them.
  errors.push(...profileProblems(baseModel, profile));
  const entities = baseModel.entities ?? [];
  const byName = new Map(entities.map(e => [e.name, e]));
  // Declared plus inherited fields, in the model file and as this profile sees
  // the model: the profile applied as push applies it, and each excluded field
  // left off the entity that names it. Push reports a broken hierarchy in the
  // model file. A profile breaks the hierarchy itself when it binds a field on
  // two unrelated branches. That is reported here once the model file's
  // hierarchy resolves. The rules below still run on a broken hierarchy, apart
  // from the check that each inherited field holds SQL, which push also skips
  // then. An entity whose own ancestors do not resolve shows only its declared
  // fields, so the rules that need what it inherits leave it out. The model
  // file's fields are read only to compare a field with its model file form.
  const fieldsOf = fieldsByEntity(baseModel);
  // The names of the fields each entity declares or inherits, as
  // profileProblems reads them (see declaredFieldNames). A reference resolves
  // to one of them when one matches, and is kept as written otherwise. An
  // entry of `fields_exclude` excludes a field only when it names one of them
  // exactly.
  const fieldNamesOf = declaredFieldNames(baseModel);
  // The entities whose own ancestors do not resolve in the model file, so
  // what they inherit is not known.
  const unknownAncestry = unresolvedEntities(baseModel);
  const {model: profiled, errors: unread} =
      applyBindings(
          baseModel, profile, {load: {sourceDialects: opts.sourceDialects}});
  errors.push(...unread.map(e => `${at}: ${e}`));
  const bindingOf = new Map(profile.entities.map(e => [e.name, e]));
  const excludedEntities = excludedEntitiesOf(profile, byName);
  const survivingView = (m: SemanticModel) => survivingModel(m, excludedEntities);
  const survivingProfiled = survivingView(profiled);
  const profiledError = inheritanceErrorOf(survivingProfiled);
  if (profiledError && !inheritanceErrorOf(baseModel)) {
    errors.push(`${at}: ${profiledError}`);
  }
  // A field the profile binds is checked on each entity that inherits it, as
  // applyProfile checks it. A binding the reader rejects only for holding no
  // SQL is reported where the profile writes it and left unapplied above.
  // Applied here, it is also reported on an entity where its expression, read
  // as a document writes it, has a further problem.
  if (!profiledError && !is03) {
    const asWritten = survivingView(
        applyBindings(baseModel, profile, {noSqlAsWritten: true}).model);
    const checked = inheritanceErrorOf(asWritten) ? survivingProfiled : asWritten;
    const inherited = inheritedNoSqlProblems(
        (checked.entities ?? []).filter(e => !excludedEntities.has(e.name)),
        declaredConceptFields(checked), undefined, word);
    errors.push(...inherited.map(p => `${at}: ${p}`));
  }
  const seenOf = fieldsByEntity(survivingProfiled);
  // Every concrete entity bound or excluded, all bound ones in one database.
  const stated = statedSources(profiled, profile);
  const profiledByName =
      new Map((profiled.entities ?? []).map(e => [e.name, e]));
  // The entities whose source is rejected or names no database, which the
  // one-database and dialect rules leave out. A rejected source is already
  // reported.
  const rejected = new Set<string>();
  for (const e of entities) {
    if (e.abstract || excludedEntities.has(e.name)) continue;
    if (bindingOf.get(e.name)?.source === undefined) {
      errors.push(`${at}: ${word} '${e.name}' has no source in this profile`);
    } else if (!stated.some(s => s.entity === e.name)) {
      rejected.add(e.name);
    }
  }
  const extended = entitiesWithDescendants(baseModel);
  const concreteLeaves =
      entities.filter(e => !e.abstract && !extended.has(e.name));
  if (concreteLeaves.length === 0) {
    if (!inheritanceErrorOf(baseModel)) {
      errors.push(
          `${at} must bind at least one concrete leaf ${word} with a 'source'`);
    }
  } else if (concreteLeaves.every(e => excludedEntities.has(e.name))) {
    errors.push(
        `${at} excludes every concrete leaf ${word}; at least one concrete ` +
        `leaf ${word} must remain bound`);
  }
  const databases = firstEntityPerDatabase(stated, opts.sourceDatabases);
  if (databases.length > 1) {
    const named = databases.map(n => `'${n}'`).join(', ');
    errors.push(
        `${at} binds ${entitiesWord(baseModel)} in more than one ` +
        `database (${named}); a profile reads from one system a single ` +
        `query can reach`);
  }
  const dialect = profileDialect(profiled, profile);
  const candidates = dialect === null ?
      possibleDialects(stated.map(s => profiledByName.get(s.entity)!)) :
      [];


  // The expressions of each entity the profile may bind.
  const readProfileEntry = (text: string, written: string) => ({
    columns: written === 'ANSI_SQL' && dialect === null ?
        columnsWithoutDialect(text, candidates, is03)?.columns :
        columnsForSource(text, written, dialect ?? undefined, is03),
  });
  const entityNames = entities.map(x => x.name);
  for (const pe of profile.entities) {
    const e = byName.get(pe.name);
    if (!e || e.abstract) continue;
    const known = fieldNamesOf.get(pe.name)!.names;
    const others = entityNames.filter(n => n !== pe.name);
    for (const pf of pe.fields ?? []) {
      if (is03) {
        ossie03FieldProblems({
          field: pf,
          entityName: pe.name,
          entityNames,
          version: baseModel.version,
          where: `${at}: field '${pe.name}.${pf.name}'`,
          word,
          sourcesRead: dialect,
          candidates,
          read: readProfileEntry,
          skipAnsiWithoutDialect: !opts.readWithoutDialect,
          onUnread: () => unreadable.add(fieldLabel(pe.name, pf.name)),
          period: false,
          errors,
        });
        continue;
      }
      // A profile field's expression may be anything the model file's could
      // be: its own table's columns and its own entity's fields, never another
      // entity's fields, with each quoted qualifier and field name in its
      // declared case.
      // A name after a dot is a struct path segment, such as `customer` in
      // `details.customer.id`, and reads no entity.
      // These rules check every text the profile wrote, since each must be a
      // valid field expression wherever it runs; the dependency rules below
      // read only the text the profile's dialect evaluates. An ANSI_SQL text
      // is read as the profile's own SQL. When no lookup read its dialect, it
      // is read with `readWithoutDialect` as columnsWithoutDialect reads it in
      // the dialects the profile's tables may have, and not at all without.
      // A text with no SQL is reported above, and has nothing to read. A text
      // that holds a query is reported here, and its columns are not read. An
      // ANSI_SQL text whose dialect no lookup read holds a query only when it
      // holds one in each dialect the profile's tables may have.
      const texts = expressionSources(pf).filter(
          s => noSqlReason(
                   s.text, s.dialect,
                   s.dialect === OSSIE_SQL ? undefined : pe.name,
                   entryQuotedMatch(baseModel.version, s.dialect)) ===
              undefined);
      const queried = texts.filter(
          s => holdsSubquery(s.text, s.dialect, dialect, candidates));
      if (queried.length) {
        errors.push(`${at}: ${queryProblem(
            `field '${pe.name}.${pf.name}'`, queried.map(s => s.dialect),
            word)}`);
      }
      const readable = texts.filter(
          s => !queried.includes(s) &&
              !(s.dialect === 'ANSI_SQL' && dialect === null &&
                !opts.readWithoutDialect));
      for (const {text, dialect: written} of readable) {
        const columns = written === 'ANSI_SQL' && dialect === null ?
            columnsWithoutDialect(text, candidates)?.columns :
            columnReferences(
                text, written === 'ANSI_SQL' && dialect ? dialect : written);
        if (!columns) {
          unreadable.add(fieldLabel(pe.name, pf.name));
          continue;
        }
        const quotedMatch = entryQuotedMatch(baseModel.version, written);
        for (const other of others) {
          if (fieldsReadOn(columns, other, undefined, quotedMatch).length) {
            errors.push(
                `${at}: field '${pe.name}.${pf.name}' reads ${word} '${
                    other}'; a field expression reads only its own ${word}`);
          }
        }
        errors.push(...new Set(columns.flatMap(
            c => qualifierCaseError(
                     `${at}: field '${pe.name}.${pf.name}'`, c,
                     entities.map(x => x.name), word, quotedMatch) ??
                [])));
        for (const ref of fieldsReadOn(columns, pe.name, known, quotedMatch)) {
          if (unknownAncestry.has(pe.name)) continue;
          const unmatched = columns.some(
              c => c.name === ref && c.qualifier !== undefined &&
                  declaredName(
                      c.qualifier, c.quotedQualifier, [pe.name],
                      quotedMatch) !== undefined &&
                  declaredName(c.name, c.quotedName, known, quotedMatch) ===
                      undefined);
          if (!unmatched) continue;
          const where = `${at}: field '${pe.name}.${pf.name}'`;
          const cased =
              fieldCaseErrors(where, columns, pe.name, ref, known, quotedMatch);
          errors.push(
              ...(cased.length ? cased : [
                   `${where} reads '${pe.name}.${ref}', which is not a ` +
                   `field of '${pe.name}'`
                 ]));
        }
      }
    }
  }
  // A field that names itself, among the fields the profile restates and
  // those it inherits from the model file, read in the text the profile's
  // database runs, as push reads a model file's fields (see selfReferences).
  // A cycle the caller reports in the model file, through the same texts, is
  // left out, and each other cycle is reported once.
  if (!is03) {
    const cycleKey =
        ({entity, cycle, texts}: ReturnType<typeof selfReferences>[0]) =>
            JSON.stringify({entity, cycle, texts});
    const callerReports = new Set(
        opts.ownSqlOnly ?
            selfReferences(baseModel, opts.ownSqlOnly.dialect).map(cycleKey) :
            []);
    const cycles = new Set(
        selfReferences(profiled, dialect, excludedEntities)
            .filter(c => !callerReports.has(cycleKey(c)))
            .map(c => `${at}: ${
                     selfReferenceMessage(
                         c.entity, c.cycle, '', c.dialect, word)}`));
    errors.push(...cycles);
  }

  // Key entries are physical column names in 0.2.0dev and declared/inherited
  // field names in 0.3.0.
  const keyJoinRoles = is03 ?
      keyAndJoinFieldRoles(
          baseModel, fieldNamesOf, profile, unknownAncestry, vanilla) :
      undefined;
  for (const pe of profile.entities) {
    if (is03) {
      const entity = byName.get(pe.name);
      if (!entity || entity.abstract || unknownAncestry.has(pe.name)) continue;
      const known = fieldNamesOf.get(pe.name)?.names;
      const where = `${at}: entity '${pe.name}'`;
      errors.push(...unknownKeyOrJoinFieldErrors(
          where, 'primary_key', pe.name, pe.primaryKey ?? [], known, vanilla));
      for (const uk of pe.uniqueKeys ?? []) {
        errors.push(...unknownKeyOrJoinFieldErrors(
            where, 'unique_keys', pe.name, uk, known, vanilla));
      }
      continue;
    }
    const keyColumns = [...(pe.primaryKey ?? []), ...(pe.uniqueKeys ?? []).flat()];
    const bad = keyColumns.filter(c => !isColumnName(c));
    if (bad.length) {
      const named = bad.map(c => `'${c}'`).join(', ');
      errors.push(
          bad.length === 1 ?
              `${at}: ${word} '${pe.name}' key column ${named} is not a ` +
                  `physical column name` :
              `${at}: ${word} '${pe.name}' key columns ${named} are not ` +
                  `physical column names`);
    }
  }

  // The profile's own keys, where the model file states keys (0.2.0dev only;
  // in 0.3.0 omitting a key list inherits the model file's). In 0.2.0dev the
  // profile's keys keep the model file's key shape.
  for (const e of is03 ? [] : entities) {
    const pe = bindingOf.get(e.name);
    if (!pe || e.abstract) continue;
    const missing: string[] = [];
    const modelUniqueKeys = nonEmptyKeys(e.uniqueKeys);
    const profileUniqueKeys = indexedNonEmptyKeys(pe.uniqueKeys);
    if (e.keys.length && !pe.primaryKey?.length) missing.push('primary_key');
    if (modelUniqueKeys.length && !profileUniqueKeys.length) {
      missing.push('unique_keys');
    }
    if (missing.length) {
      errors.push(
          `${at}: ${word} '${e.name}' has no ${missing.join(' or ')} in this ` +
          `profile; the model file's keys are columns of its own table, so ` +
          `state this profile's keys`);
    }
    errors.push(...keyShapeErrors(
        `${at}: ${word} '${e.name}'`, e.keys, pe.primaryKey ?? [],
        modelUniqueKeys, profileUniqueKeys));
  }

  // Every relationship between bound entities bound (profile-only in 0.2.0dev;
  // inherited when both lists are omitted in 0.3.0). Relationships touching an
  // excluded entity are omitted.
  for (const r of baseModel.relationships ?? []) {
    if (excludedEntities.has(r.source.entity) ||
        excludedEntities.has(r.destination.entity)) {
      continue;
    }
    const pr = profile.relationships.find(x => x.name === r.name);
    if (r.association) continue;
    if (is03) {
      if (isHalfBoundProfileJoin(pr)) {
        errors.push(`${at}: ${profileJoinMessage(
            r.name, true, pr!.fromColumns.length ? 'from_columns' : 'to_columns')}`);
        continue;
      }
      const {fromColumns: from, toColumns: to} = effectiveProfileJoin(r, pr);
      if (!from.length || !to.length) {
        errors.push(`${at}: ${profileJoinMessage(r.name, true)}`);
      } else if (from.length !== to.length) {
        errors.push(`${at}: ${joinLengthMessage(r.name, from.length, to.length)}`);
      } else if (hasStatedProfileJoin(pr)) {
        for (const [slot, ent, list] of [
               ['from_columns', r.source.entity, pr!.fromColumns],
               ['to_columns', r.destination.entity, pr!.toColumns],
             ] as const) {
          if (byName.has(ent) && !unknownAncestry.has(ent)) {
            errors.push(...unknownKeyOrJoinFieldErrors(
                `${at}: relationship '${r.name}'`, slot, ent, list,
                fieldNamesOf.get(ent)?.names, vanilla));
          }
        }
      }
      continue;
    }
    const from = pr?.fromColumns ?? [];
    const to = pr?.toColumns ?? [];
    if (!from.length || !to.length) {
      errors.push(`${at}: ${profileJoinMessage(r.name)}`);
    } else if (from.length !== to.length) {
      errors.push(
          `${at}: ${joinLengthMessage(r.name, from.length, to.length)}`);
    } else {
      const bad = [...from, ...to].filter(c => !isColumnName(c));
      if (bad.length) {
        errors.push(
            `${at}: relationship '${r.name}' join column ${
                bad.map(c => `'${c}'`).join(', ')} is not a physical ` +
            `column name`);
      }
    }
  }

  // Every field the model file leaves unbound is accounted for, and exclusions
  // are closed under dependency. An exclusion applies to the entity that names
  // it, not to that entity's descendants.
  const excluded = new Set<string>();
  // The entities whose own ancestors do not resolve with the profile applied.
  // A line on one that restates an inherited field is not judged unbound.
  const unknownProfiled = unresolvedEntities(survivingProfiled);
  const baseDialect = sourcesDialect(baseModel);
  const excludedColumnIn = (
      entityName: string, fieldName: string,
      dialects: ReadonlyArray<string|null|undefined>,
      allowRawAnsiQuoted = false) => {
    if (!excludedEntities.size ||
        !fieldNamesOf.get(entityName)?.inherited.has(fieldName)) {
      return undefined;
    }
    const checked = new Set<string|null|undefined>();
    for (const d of dialects) {
      if (checked.has(d)) continue;
      checked.add(d);
      const read = columnBinding(baseModel, entityName, fieldName, d);
      if (read && excludedEntities.has(read.owner)) return read;
    }
    if (allowRawAnsiQuoted && loadedSqlEngine()) {
      const bound = boundDeclaration(baseModel, entityName, fieldName);
      if (bound && excludedEntities.has(bound.owner) &&
          !byName.get(bound.owner)?.abstract) {
        const colOpts = is03 ? {includePath: true} : undefined;
        for (const s of expressionSources(bound.field)) {
          if (s.dialect !== 'ANSI_SQL') continue;
          const raw = columnReferences(s.text, 'ANSI_SQL', colOpts);
          const quoted =
              raw?.find(c => c.qualifier === undefined && c.quotedName);
          if (quoted) {
            return {
              owner: bound.owner,
              column: is03 && quoted.path ? quoted.path : quoted.name,
            };
          }
        }
      }
    }
    return undefined;
  };
  const excludedBaseBinding = (entityName: string, fieldName: string) => {
    if (!excludedEntities.size ||
        !fieldNamesOf.get(entityName)?.inherited.has(fieldName)) {
      return undefined;
    }
    const bound = boundDeclaration(baseModel, entityName, fieldName);
    return bound && excludedEntities.has(bound.owner) &&
            !byName.get(bound.owner)?.abstract ?
        bound :
        undefined;
  };
  const excludedInheritedColumn = (entityName: string, fieldName: string) => {
    const baseBound = excludedBaseBinding(entityName, fieldName);
    if (!baseBound) return undefined;
    const owner = byName.get(baseBound.owner);
    const ownerDialect = owner && (owner.authoredSource || owner.dataSource) ?
        sourcesDialect({entities: [owner]}) :
        baseDialect;
    return excludedColumnIn(
        entityName, fieldName,
        [dialect, ownerDialect, baseDialect, ...candidates, undefined],
        dialect === null || dialect === undefined ||
            ownerDialect === null || ownerDialect === undefined);
  };
  for (const e of entities) {
    if (e.abstract || excludedEntities.has(e.name)) continue;
    const pe = bindingOf.get(e.name);
    // An entry that names no declared field excludes nothing. profileProblems
    // reports it, as called above.
    for (const name of pe?.fieldsExclude ?? []) {
      if (fieldNamesOf.get(e.name)?.names.has(name)) {
        excluded.add(`${e.name}.${name}`);
        const keyRole = keyJoinRoles?.get(e.name)?.get(name);
        if (keyRole) {
          errors.push(
              `${at}: entity '${e.name}' excludes field '${name}', which ${
                  keyRole.role} names; a profile binds every field its keys ` +
              `and join lists name`);
        }
      }
    }
    // A field the profile lists in `fields`, on this entity or on a concrete
    // ancestor that has the field, is bound by it. One whose expression the
    // reader rejected is reported once, as that, where the profile lists it.
    const listedOn = [e, ...ancestorsOf(e.name, byName).filter(
                             a => !a.abstract)];
    const rebound = new Set(listedOn.flatMap(
        x => (bindingOf.get(x.name)?.fields ?? [])
                 .map(f => f.name)
                 .filter(
                     n => x === e || fieldNamesOf.get(x.name)?.names.has(n))));
    for (const f of seenOf.get(e.name)?.values() ?? []) {
      if (!isFieldBound(f) && !rebound.has(f.name) &&
          !(unknownProfiled.has(e.name) &&
            fieldNamesOf.get(e.name)?.inherited.has(f.name)) &&
          !(!unknownProfiled.has(e.name) &&
            excludedBaseBinding(e.name, f.name))) {
        const isKeyOrJoin = Boolean(keyJoinRoles?.get(e.name)?.has(f.name));
        errors.push(
            `${at}: field '${e.name}.${f.name}' has no binding in the model ` +
            `file; bind it in 'fields'${
                isKeyOrJoin ? '' : " or leave it out in 'fields_exclude'"}`);
      }
    }
  }
  // A profile restates or excludes each field whose binding reads a column,
  // since that column belongs to another table. seenOf leaves out excluded
  // fields.
  const reportedStrippedExcluded = new Set<string>();
  for (const e of entities) {
    const pe = bindingOf.get(e.name);
    if (!pe || e.abstract || unknownProfiled.has(e.name)) continue;
    const restated = new Set((pe.fields ?? []).map(f => f.name));
    for (const [name, seenField] of seenOf.get(e.name)?.entries() ?? []) {
      let read = !restated.has(name) ?
          columnBinding(profiled, e.name, name, dialect) :
          undefined;
      if (!read && !restated.has(name)) {
        const baseBound = excludedBaseBinding(e.name, name);
        if (baseBound) {
          const bound = boundDeclaration(profiled, e.name, name);
          const fellBack = !bound ||
              ancestorsOf(baseBound.owner, byName)
                  .some(a => a.name === bound.owner);
          if (fellBack) {
            read = excludedInheritedColumn(e.name, name);
            if (!read) {
              const isKeyOrJoin = Boolean(keyJoinRoles?.get(e.name)?.has(name));
              errors.push(
                  `${at}: field '${e.name}.${name}' inherits an expression ` +
                  `from '${baseBound.owner}' that could not be verified ` +
                  `column-free; bind it in 'fields' for this profile${
                      isKeyOrJoin ? '' : ", or leave it out in 'fields_exclude'"}`);
              reportedStrippedExcluded.add(fieldLabel(e.name, name));
              continue;
            }
          } else if (bound.owner === baseBound.owner) {
            const entityDialects = dialect ?
                [dialect] :
                dialect === null ?
                candidates :
                possibleDialects([profiledByName.get(e.name)!]);
            const activeMissing: Array<string|undefined> =
                entityDialects.length ?
                entityDialects.filter(
                    d => textsOrSql(seenField, d).length === 0) :
                [undefined];
            if (activeMissing.length) {
              const owner = byName.get(baseBound.owner);
              const ownerDialect =
                  owner && (owner.authoredSource || owner.dataSource) ?
                  sourcesDialect({entities: [owner]}) :
                  baseDialect;
              const ansiStripped =
                  expressionSources(baseBound.field)
                      .some(s => s.dialect === 'ANSI_SQL') &&
                  !expressionSources(seenField)
                       .some(s => s.dialect === 'ANSI_SQL');
              read = excludedColumnIn(
                  e.name, name,
                  ansiStripped ?
                      [...activeMissing, ownerDialect, baseDialect] :
                      activeMissing,
                  ansiStripped &&
                      (dialect === null || dialect === undefined ||
                       ownerDialect === null || ownerDialect === undefined));
              if (!read &&
                  activeMissing.some(
                      d => textsOrSql(baseBound.field, d).length > 0)) {
                const isKeyOrJoin =
                    Boolean(keyJoinRoles?.get(e.name)?.has(name));
                errors.push(
                    `${at}: field '${e.name}.${name}' inherits an expression ` +
                    `from '${baseBound.owner}' that could not be verified ` +
                    `column-free; bind it in 'fields' for this profile${
                        isKeyOrJoin ? '' : ", or leave it out in 'fields_exclude'"}`);
                reportedStrippedExcluded.add(fieldLabel(e.name, name));
                continue;
              }
            }
          }
          if (read) reportedStrippedExcluded.add(fieldLabel(e.name, name));
        }
      }
      if (!read) continue;
      const through = read.owner === e.name ?
          'its model file expression' :
          `the expression it inherits from '${read.owner}'`;
      const isKeyOrJoin = Boolean(keyJoinRoles?.get(e.name)?.has(name));
      errors.push(
          `${at}: field '${e.name}.${name}' reads column '${read.column}' ` +
          `through ${through}; bind it in 'fields' for this profile${
              isKeyOrJoin ? '' : ", or leave it out in 'fields_exclude'"}`);
    }
  }
  // Each field or metric, as "field 'Entity.field'" or "metric 'name'", with
  // a text this check cannot read that push reads in another dialect: an
  // ANSI_SQL text, which push reads in its own dialect. Push reads every
  // other entry in the dialect it is written in, as this check does.
  const readOtherwise = new Set<string>();
  const noteUnread =
      (what: string, owner: Pick<Field, 'sql'|'dialects'>,
       text: {text: string; dialect: string}) => {
        const asWritten = text.dialect !== 'ANSI_SQL' &&
            ((text.dialect === OSSIE_SQL && owner.sql === text.text) ||
             (owner.dialects ?? []).some(
                 d => d.dialect === text.dialect && d.expression === text.text));
        // The caller warns about an ANSI_SQL text it cannot read either.
        const callerFails = !!opts.ownSqlOnly &&
            !columnsForSource(text.text, 'ANSI_SQL', opts.ownSqlOnly.dialect);
        if (!asWritten && !callerFails) readOtherwise.add(what);
      };
  const entityMetrics = is03 && profile.metricsExclude !== '*' ?
      entityMetricsIndex(entities) :
      undefined;
  const excludedEntityLookup =
      excludedEntities.size ? new NameLookup(excludedEntities) : undefined;
  const excludedFallbackDialects = [
    ...(dialect === null ? candidates : []),
    ...(baseDialect && baseDialect !== dialect ? [baseDialect] : []),
  ];
  const metricTouchesExcluded = (m: Metric, owner?: string): boolean => {
    if (!excludedEntityLookup) return false;
    if (owner !== undefined) return excludedEntities.has(owner);
    return excludedMetricReason(
               m, m.authoredEntity ?? m.entity, [], [], false, dialect,
               excludedEntities, excludedEntityLookup, excludedFallbackDialects,
               baseModel, undefined, entityMetrics) !== undefined;
  };
  // Every bound field, and every metric the profile keeps, has a text this
  // profile's database can run, checked once its sources name one database.
  // For 0.3.0 models, undeployed profiles warn instead of refusing.
  if (dialect) {
    const ossie03 = isOssie03Version(baseModel.version);
    const spannerVerified = dialect === 'SPANNER' && ossie03 && !(profiled.entities ?? []).some(
        e => !e.abstract && !rejected.has(e.name) && !excludedEntities.has(e.name) &&
            Boolean(opts.assumedDialects?.has(dialectLookupKey(writtenSource(e).trim()) ?? '')));
    const refuses = !ossie03 || (opts.refusesMissingText ?? true);
    const defaultRefuses = !ossie03 || (opts.defaultRefusesMissingText ?? true);
    const missingDest = refuses ? errors : warnings;
    const missingItems: string[] = [];
    const deferredItems: string[] = [];
    for (const e of entities) {
      if (e.abstract || rejected.has(e.name) || excludedEntities.has(e.name)) {
        continue;
      }
      for (const f of seenOf.get(e.name)?.values() ?? []) {
        // validateInlineDialects reports a field inherited unchanged, unless
        // this profile is deployed (refuses) and the model file only warns,
        // or, for 0.3.0, unless its report in this run leaves the field out.
        const asInModelFile = fieldsOf.get(e.name)?.get(f.name);
        const label = fieldLabel(e.name, f.name);
        const reported = !!asInModelFile &&
            sameBinding(f, asInModelFile) &&
            sourcesDialect({entities: [e]}) === dialect &&
            !(refuses && !defaultRefuses) &&
            (!ossie03 || !opts.inlineItems || opts.inlineItems.has(label));
        if (!noTextFor(f, [dialect]) || reportedStrippedExcluded.has(label)) {
          continue;
        }
        if (reported) {
          deferredItems.push(label);
        } else {
          missingItems.push(label);
          missingDest.push(
              `${at}: field '${e.name}.${f.name}' has no expression for ${
                  dialect} or ANSI_SQL, and this profile's sources are ${
                  dialect}${
                  importHint(
                      f, dialect === 'SPANNER' && !spannerVerified ? '' : dialect,
                      baseModel, document, opts.transpileOutcomes)}`);
        }
      }
    }
    if (profile.metricsExclude !== '*') {
      const excludedMetrics = new Set(profile.metricsExclude ?? []);
      const aggDependents = new Map<string, string[]>();
      if (is03) {
        for (const mt of baseModel.metrics ?? []) {
          if (excludedMetrics.has(mt.name) || !mt.sql ||
              noSqlReason(mt.sql, OSSIE_SQL) !== undefined) {
            continue;
          }
          for (const ref of ossieAggMetricRefs(mt.sql, entityMetrics!)) {
            const list = aggDependents.get(ref.qualifiedName) ?? [];
            if (!list.includes(mt.name)) list.push(mt.name);
            aggDependents.set(ref.qualifiedName, list);
          }
        }
      }
      for (const {metric: m, owner, qualifiedName} of allMetrics(profiled)) {
        if (excludedMetrics.has(qualifiedName) || !noTextFor(m, [dialect])) {
          continue;
        }
        // On BigQuery, validateDeployments refuses AGG(source.<measure>)
        // outright, and model-level metrics calling AGG(E.m) on one cannot
        // deploy either, so completeness does not advise adding a BIGQUERY text.
        if (skipBigQueryAggWarning(
                m, owner ? 'entityMetric' : 'modelMetric', [dialect],
                baseModel.entities, entityMetrics) ||
            metricTouchesExcluded(m, owner?.name)) {
          continue;
        }
        const deps = owner ? (aggDependents.get(qualifiedName) ?? []) : [];
        const excludeChoice = deps.length === 0 ?
            `add it to 'metrics_exclude'` :
            `add it and dependent ${deps.length === 1 ? 'metric' : 'metrics'} ${
                deps.map(d => `'${d}'`).join(', ')} to 'metrics_exclude'`;
        // A Spanner deployment refuses any metric the profile leaves in,
        // so a text for it, written or imported, does not pass there.
        if (is03 && opts.deployedToSpanner) {
          missingItems.push(metricLabel(qualifiedName));
          missingDest.push(
              `${at}: metric '${qualifiedName}' has no expression for ${dialect} or ` +
              `ANSI_SQL, and this profile's sources are ${dialect}; ${
                  excludeChoice}, since Spanner has no measures`);
          continue;
        }
        const advice = dialect === 'BIGQUERY' || spannerVerified ?
            transpileAdvice(baseModel, document, m, opts.transpileOutcomes, {
              owner: owner && byName.get(owner.name),
              metricName: m.name,
              profiles: [
                ...(baseModel.profiles ?? []),
                ...(opts.siblingProfiles?.get(document) ?? []),
                profile,
              ],
              sourceDialects: verifiedSourceDialects(opts),
            }, dialect) :
            undefined;
        // Advice that ends with an error comes last.
        const choices = advice === undefined ?
            ['give it one', excludeChoice] :
            advice.endsWith(`'${importCommand('--transpile', baseModel)}'`) ?
            ['give it one', advice, excludeChoice] :
            ['give it one', excludeChoice, advice];
        missingItems.push(metricLabel(qualifiedName));
        missingDest.push(
            `${at}: metric '${qualifiedName}' has no expression for ${dialect} or ` +
            `ANSI_SQL, and this profile's sources are ${dialect}; ${
                choices.slice(0, -1).join(', ')}, or ${choices.at(-1)}`);
      }
    }
    opts.onMissingTextChecked?.(missingItems, deferredItems);
  }

  // Each field that depends on an excluded one, and the excluded field it
  // reaches.
  const dangling = new Map<string, string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const e of entities) {
      if (e.abstract || excludedEntities.has(e.name)) continue;
      for (const f of seenOf.get(e.name)?.values() ?? []) {
        const key = `${e.name}.${f.name}`;
        if (excluded.has(key) || dangling.has(key)) continue;
        // A field reads only its own entity's fields. An
        // inherited field is read in the form its declaring ancestor wrote it,
        // because inheritance strips the qualifier when it copies one down.
        for (const dep of fieldDependencies(
                 profiled, e.name, f.name,
                 fieldNamesOf.get(e.name)?.names ?? [], unreadable, dialect,
                 noteUnread)) {
          const target = `${e.name}.${dep}`;
          if (excluded.has(target) || dangling.has(target)) {
            dangling.set(key, dangling.get(target) ?? target);
            grew = true;
            break;
          }
        }
      }
    }
  }
  for (const [field, reached] of dangling) {
    const [entity, name] = field.split('.');
    // A field the entity's binding lists in 'fields' cannot be in
    // 'fields_exclude' too.
    const bound =
        bindingOf.get(entity)?.fields?.some(f => f.name === name) ?? false;
    errors.push(
        `${at}: field '${field}' depends on '${reached}', which this ` +
        `profile excludes; ${bound ? 'move' : 'add'} '${name}' ${
            bound ? "from 'fields' " : ''}to the 'fields_exclude' of ${word} ` +
        `'${entity}', or rebind it`);
  }
  const why = (target: string) => excluded.has(target) ?
      'which this profile excludes' :
      `which depends on '${dangling.get(target)}', an excluded field`;
  if (profile.metricsExclude !== '*') {
    const metricExcluded = new Set(profile.metricsExclude ?? []);
    const unavailableTargets = [...excluded, ...dangling.keys()];
    const unavailableEntityMetrics = new Map<string, string>();
    for (const e of profiled.entities ?? []) {
      if (excludedEntities.has(e.name)) {
        for (const m of e.metrics ?? []) {
          const qName = `${e.name}.${m.name}`;
          if (metricExcluded.has(qName)) continue;
          errors.push(
              `${at}: metric '${qName}' belongs to excluded ${word} ` +
              `'${e.name}'; add '${qName}' to 'metrics_exclude'`);
        }
        continue;
      }
      const ownFields = fieldNamesOf.get(e.name)?.names ?? [];
      for (const m of e.metrics ?? []) {
        const qName = `${e.name}.${m.name}`;
        if (metricExcluded.has(qName)) {
          unavailableEntityMetrics.set(qName, 'which this profile excludes');
          continue;
        }
        const {fields} = entityMetricFields(
            m, ownFields, baseModel.version, dialect, text => {
              unreadable.add(metricLabel(qName));
              noteUnread(metricLabel(qName), m, text);
            });
        const reached = unavailableTargets.filter(
            target => fields.some(f => target === `${e.name}.${f}`));
        if (reached.length) {
          errors.push(
              `${at}: metric '${qName}' reaches ${
                  reached.map(r => `'${r}', ${why(r)}`).join('; ')}; add '${
                  qName}' to 'metrics_exclude'`);
          unavailableEntityMetrics.set(
              qName,
              reached.length === 1 ?
                  `which reaches excluded field '${reached[0]}'` :
                  `which reaches excluded fields ${
                      reached.map(r => `'${r}'`).join(', ')}`);
        }
      }
    }
    // The profile's metrics, each with its entity as this profile's sources
    // infer it.
    for (const m of profiled.metrics ?? []) {
      if (metricExcluded.has(m.name)) continue;
      // An unqualified name that is a field of the metric's entity reads
      // that field.
      const metricEntity = m.authoredEntity ?? m.entity;
      const ownFields =
          metricEntity ? fieldNamesOf.get(metricEntity)?.names : undefined;
      const read: Array<{
        columns: ReadonlyArray<SqlColumn>;
        quotedMatch: QuotedMatch;
        reached?: string[];
      }> = [];
      let sqlAggRefs: ReturnType<typeof ossieAggMetricRefs>|undefined;
      const parsedPrimary: Array<{text: string; dialect: string}> = [];
      const primarySources =
          textsOrSql(m as Field, dialect)
              .filter(text => noSqlReason(text.text, text.dialect) === undefined);
      const unreadPrimary: Array<{text: string; dialect: string}> = [];
      for (const text of primarySources) {
        const parsed =
            readMetricColumns(m, text, baseModel.version, entityMetrics);
        if (parsed) {
          if (parsed.aggRefs) sqlAggRefs = parsed.aggRefs;
          parsedPrimary.push(text);
          const {columns, quotedMatch, reached: ossieReached} = parsed;
          read.push({
            quotedMatch,
            reached: ossieReached,
            columns: columns.map(
                c => c.qualifier === undefined && ownFields &&
                        declaredName(
                            c.name, c.quotedName, ownFields, quotedMatch) !==
                            undefined ?
                    {...c, qualifier: metricEntity} :
                    c),
          });
        } else {
          unreadPrimary.push(text);
        }
      }
      // In 0.3.0, `m.sql` is the defining semantic dependency for AGG(E.m)
      // cascading even when a dialect entry holds the expanded aggregate.
      const aggRefs = sqlAggRefs ??
          (is03 && m.sql && noSqlReason(m.sql, OSSIE_SQL) === undefined ?
               ossieAggMetricRefs(m.sql, entityMetrics!) :
               []);
      const label = metricLabel(m.name);
      if (excludedEntityLookup) {
        const reason = excludedMetricReason(
            m, metricEntity, read, parsedPrimary, primarySources.length > 0,
            dialect, excludedEntities, excludedEntityLookup,
            excludedFallbackDialects, baseModel, failed => {
              for (const entry of failed) {
                unreadable.add(label);
                noteUnread(label, m, entry);
              }
            }, entityMetrics);
        if (reason) {
          errors.push(
              `${at}: metric '${m.name}' ${reason}; add '${m.name}' to ` +
              `'metrics_exclude'`);
          continue;
        }
      }
      for (const text of unreadPrimary) {
        unreadable.add(label);
        noteUnread(label, m, text);
      }
      const reached = [...excluded, ...dangling.keys()].filter(target => {
        const [te, tf] = target.split('.');
        return read.some(
            ({columns, quotedMatch}) => fieldsReadOn(
                                            columns, te,
                                            fieldNamesOf.get(te)?.names ?? [],
                                            quotedMatch)
                                            .includes(tf));
      });
      const unavailableAggs = [
        ...new Set(aggRefs.map(r => r.qualifiedName)
                       .filter(q => unavailableEntityMetrics.has(q))),
      ];
      const parts = [
        ...reached.map(r => `'${r}', ${why(r)}`),
        ...unavailableAggs.map(
            q => `'${q}' via AGG, ${unavailableEntityMetrics.get(q)!}`),
      ];
      if (parts.length) {
        errors.push(
            `${at}: metric '${m.name}' reaches ${parts.join('; ')}; add '${
                m.name}' to 'metrics_exclude'`);
      }
    }
  }
  // The fields this profile binds, whose SQL the profile writes.
  const own = new Set(profile.entities.flatMap(
      pe => (pe.fields ?? []).map(pf => fieldLabel(pe.name, pf.name))));
  // Whether the caller warns itself about this model file SQL.
  const caller = opts.ownSqlOnly;
  const callerWarns = (what: string) => !!caller &&
      (caller.dialect === dialect || !readOtherwise.has(what));
  for (const what of unreadable) {
    if (!own.has(what) && callerWarns(what)) {
      continue;
    }
    warnings.push(
        `${at}: kcmd could not read the SQL of ${what}, so the fields it ` +
        `reads were not checked`);
  }
  return errors;
}

/** Formats a profile's uncovered-join wording shared by consistency and CLI warnings. */
export function profileUncoveredJoinMessage(
    profileName: string, relName: string, listName: 'from_columns'|'to_columns',
    cols: string[], targetName: string, label?: string): string {
  const msg = `profile '${profileName}': relationship '${relName}' joins on ${listName} ${
      JSON.stringify(cols)}, which cover no primary or unique key of '${targetName}'`;
  return label === undefined ? msg : `[${label}] ${msg}`;
}

/**
 * Checks key coverage across bindings on the checked join sides (`to_columns`
 * for 0.2.0dev and 0.3.0 ManyToOne/OneToOne, `from_columns` for OneToMany and
 * advisory OneToOne). In 0.3.0, graph bindings refuse while non-graph bindings
 * and OneToOne's `from` side warn into `opts.warnings` (keyless entities stay
 * silent on warning sides). Skips profiles overriding neither join nor that
 * side's keys unless graph-deployed while the model file is not.
 */
export function validateProfileConsistency(
    baseModel: SemanticModel, profiles: ProfileSpec[],
    applied?: string,
    opts?: {
      graphProfiles?: ReadonlySet<string>;
      warnings?: Array<{problem: string; profile?: string}>;
    }): Array<{problem: string; profile?: string}> {
  const errors: Array<{problem: string; profile?: string}> = [];
  const entities = baseModel.entities ?? [];
  const byName = new Map(entities.map(e => [e.name, e]));
  const is03 = isOssie03Version(baseModel.version);
  const vanilla = is03 && flavorOf(baseModel.version) === 'ossie';
  const fieldNamesOf = is03 ? declaredFieldNames(baseModel) : undefined;
  const unknownAncestry = is03 ? unresolvedEntities(baseModel) : undefined;
  const graphProfiles: ReadonlySet<string> =
      opts?.graphProfiles ?? graphDeploymentProfiles(baseModel.deployments);
  const excludedByProfile =
      new Map(profiles.map(p => [p, excludedEntitiesOf(p, byName)]));
  for (const r of baseModel.relationships ?? []) {
    if (r.association) continue;
    const appliedProfile = profiles.find(p => p.name === applied);
    const appliedJoin = appliedProfile?.relationships.find(x => x.name === r.name);
    const sides = !is03 ? [{side: 'to' as const, required: true}] : checkedJoinSides(r);
    for (const {side, required} of sides) {
      const end = side === 'from' ? r.source : r.destination;
      const listName = side === 'from' ? 'from_columns' : 'to_columns';
      const target = byName.get(end.entity);
      if (!target || target.abstract) continue;
      const appliedTarget = appliedProfile?.entities.find(e => e.name === target.name);
      const appliedOverrides = is03 ?
          Boolean(hasStatedProfileJoin(appliedJoin) ||
                  profileKeyState(target, appliedTarget).statesKeys) :
          Boolean(appliedJoin?.toColumns.length);
      const defaultIsError = !is03 || (required && graphProfiles.has(DEFAULT_PROFILE));
      const appliedIsError = !is03 || (required && graphProfiles.has(applied ?? DEFAULT_PROFILE));
      // Push's own key check reports this binding's join, so it is left out here.
      // When an off-graph profile inherits from a graph-deployed default, keep
      // checking the model file so its graph error is not masked. When the
      // applied profile excludes either endpoint, push drops the relationship,
      // so keep checking the model file here.
      const appliedExcludes = appliedProfile !== undefined &&
          (excludedByProfile.get(appliedProfile)?.has(r.source.entity) ||
           excludedByProfile.get(appliedProfile)?.has(r.destination.entity));
      const checkedByPush = applied === undefined || appliedExcludes ?
          undefined :
          appliedOverrides ? `profile '${applied}'` :
          (!is03 || appliedIsError === defaultIsError) ? 'the model file' : undefined;
      // `profile` is unset for the model file.
      const record =
          (who: string, cols: string[], pk: string[], uks: string[][],
           isError: boolean, profile?: string) => {
            if (!cols.length || (is03 && unknownAncestry!.has(target.name))) return;
            const resolved = targetKeysFor(
                cols, pk, uks, target.name, is03, fieldNamesOf, vanilla);
            if (!resolved || (!isError && !hasUsableKey(resolved.primaryKey, resolved.uniqueKeys))) {
              return;
            }
            if (coversKey(resolved.to, resolved.primaryKey, resolved.uniqueKeys) ||
                who === checkedByPush) {
              return;
            }
            const item = profile === undefined ?
                {problem: `relationship '${r.name}': ${who} joins on ${listName} ${
                    JSON.stringify(cols)}, which cover no primary or unique key of '${target.name}'`} :
                {problem: profileUncoveredJoinMessage(profile, r.name, listName, cols, target.name), profile};
            if (isError) errors.push(item);
            else opts?.warnings?.push(item);
          };
      record('the model file', end.columns, target.keys, target.uniqueKeys ?? [], defaultIsError);
      for (const p of profiles) {
        const excluded = excludedByProfile.get(p)!;
        if (excluded.has(r.source.entity) ||
            excluded.has(r.destination.entity)) {
          continue;
        }
        const pr = p.relationships.find(x => x.name === r.name);
        const pe = p.entities.find(e => e.name === target.name);
        if (is03) {
          if (p.name === applied) continue;
          const {invalid, statesKeys} = profileKeyState(target, pe);
          const profileIsError = required && graphProfiles.has(p.name);
          if (isHalfBoundProfileJoin(pr) || invalid ||
              (!hasStatedProfileJoin(pr) && !statesKeys &&
               !(profileIsError && !defaultIsError))) {
            continue;
          }
          const effJoin = effectiveProfileJoin(r, pr);
          const cols = side === 'from' ? effJoin.fromColumns : effJoin.toColumns;
          const {primaryKey, uniqueKeys} = effectiveProfileKeys(target, pe);
          record(`profile '${p.name}'`, cols, primaryKey, uniqueKeys, profileIsError, p.name);
          continue;
        }
        record(
            `profile '${p.name}'`, pr?.toColumns ?? [],
            pe?.primaryKey?.length ? pe.primaryKey : target.keys,
            nonEmptyKeys(pe?.uniqueKeys).length ? pe!.uniqueKeys! :
                                                  target.uniqueKeys ?? [],
            true, p.name);
      }
    }
  }
  return errors;
}

// An error of a two-phase push's checks, and what it belongs to: the whole
// push when `document` is unset, the model in `document` when `profile` is
// unset, and that profile of the model otherwise. A deployment's errors belong
// to the profile it uses, which is 'default' when it names none.
export interface LocalCheckError {
  error: string;
  document?: string;
  profile?: string;
}

// A warning namedProfileErrors gives about `profile`, a named profile of the
// model in `document`, as push prints it.
export interface ProfileWarning {
  warning: string;
  document: string;
  profile: string;
}

// A named profile of the model in `document` whose missing text
// namedProfileErrors checked: each field and metric that check reported as
// having no text the profile's database runs, and each field it left to
// validateInlineDialects, which reported it in the same run, as fieldLabel
// and metricLabel name them.
export interface MissingTextChecked {
  document: string;
  profile: string;
  items: string[];
  deferred: string[];
}

// The errors the named profiles of each model in `docs` give: each profile
// file, and each profile a vanilla model carries in its GOOGLE block, checked
// on its own for completeness. An error about a profile file names that file,
// and one about a block profile names its label or the model document.
// A model's profiles are checked against its model file as loaded on its own,
// which `baseByDoc` holds. A file under the reserved name 'default', which no
// push deploys, is not read here. Push also checks the
// keys and join columns of the model file and of each named profile. The
// warnings go to `warnings`, and also to `tagged`, when given, with the model
// and profile they belong to. With `missingText`, the checks leave a field to
// the model file's report only when its `inline` lists the field, and each
// profile whose missing text they read, one whose sources give one dialect,
// goes to its `profiles`. `profileDocs` gives a model's profile files, and
// `declared` the profiles a document declares, as push reads them.
export function namedProfileErrors(
    docs: Array<{name: string; text: string}>,
    baseByDoc: Map<string, SemanticModel>,
    profileDocs: ProfileFiles, declared: DeclaredProfiles,
    warnings: string[], load: DialectLoad,
    deployedByDoc?: ReadonlyMap<
        string,
        ReadonlyArray<{profile?: string; engine?: string; target?: string}>>,
    tagged?: ProfileWarning[],
    missingText?: MissingTextRecord): LocalCheckError[] {
  const errors: LocalCheckError[] = [];
  for (const d of docs) {
    // Each named profile, with the label its errors carry and a function that
    // reads it. declared() lists the profile files too, so only its block
    // profiles are taken from it. A block profile is already read. Its actions
    // are dropped, as loadProfileFile skips a profile file's.
    let named: Array<{name: string; label: string; read: () => ProfileSpec}>;
    try {
      named = [
        ...profileDocs(d.name).map(p => ({
          name: p.name,
          label: p.fileName,
          read: () => loadProfileFile(p.text, p.name, {skipActions: true}),
        })),
        ...declared(d).flatMap(p => 'spec' in p ? [{
          name: p.name,
          label: p.label ?? d.name,
          read: () => {
            const {actions: _, ...spec} = p.spec;
            return spec;
          },
        }] : []),
      ].filter(p => p.name.toLowerCase() !== DEFAULT_PROFILE);
    } catch (err: any) {
      // A profile file that breaks one of the layout's file rules, or block
      // profiles a load rejects.
      errors.push({error: `${err.message || err}`, document: d.name});
      continue;
    }
    // A document that holds no model has nothing to check its profiles
    // against.
    const base = baseByDoc.get(d.name);
    if (!base) continue;
    // Actions are out of scope for the preview. Push checks a profile's
    // actions only when it applies the profile, so these checks leave them
    // out.
    const logical = {...base, actions: []};
    // Push warns about the SQL it cannot read in the model file, so these
    // checks leave out a warning about model file SQL that push reads in the
    // same dialect. Push stops reading what the SQL reads when the model's
    // hierarchy does not resolve, and these checks then give every warning.
    const ownSqlOnly = !inheritanceErrorOf(base) ?
        {dialect: sourcesDialect(base)} :
        undefined;
    const specs: ProfileSpec[] = [];
    for (const p of named) {
      const at = (m: string) => `[${p.label}] ${m}`;
      const tag = (m: string) =>
          ({error: at(m), document: d.name, profile: p.name});
      let spec: ProfileSpec;
      try {
        spec = p.read();
      } catch (err) {
        if (!(err instanceof SemanticModelError)) throw err;
        errors.push(tag(err.message));
        continue;
      }
      specs.push(spec);
      const profileWarnings: string[] = [];
      const docDeployments = deployedByDoc?.get(d.name);
      const refusesMissingText = !isOssie03Version(logical.version) ||
          deployedByDoc === undefined || profileDeployed(docDeployments, p.name);
      const defaultRefusesMissingText = !isOssie03Version(logical.version) ||
          deployedByDoc === undefined ||
          profileDeployed(docDeployments, DEFAULT_PROFILE);
      const spannerDeployments:
          ReadonlyArray<{profile?: string; engine?: string; target?: string}>|undefined =
              deployedByDoc !== undefined ? docDeployments : base.deployments;
      const deployedToSpanner = !!spannerDeployments?.some(
          dep => (dep.profile ?? DEFAULT_PROFILE) === p.name &&
              (dep.engine === 'spanner' ||
               (dep.target !== undefined &&
                deploymentTargetKey(dep.target).startsWith('spanner/'))));
      errors.push(
          ...validateProfileCompleteness(logical, spec, profileWarnings, {
            ownSqlOnly,
            document: d.name,
            refusesMissingText,
            defaultRefusesMissingText,
            deployedToSpanner,
            ...load,
            inlineItems: missingText &&
                (missingText.inline.get(d.name) ?? new Set()),
            onMissingTextChecked: (items, deferred) =>
                missingText?.profiles.push(
                    {document: d.name, profile: p.name, items, deferred}),
          }).map(tag));
      warnings.push(...profileWarnings.map(at));
      tagged?.push(...profileWarnings.map(
          w => ({warning: at(w), document: d.name, profile: p.name})));
    }
    // A named profile's error or warning names its file and belongs to it, as
    // its other messages do.
    const graphProfiles = graphDeploymentProfiles(
        deployedByDoc !== undefined ? deployedByDoc.get(d.name) : base.deployments);
    const consistencyWarnings: Array<{problem: string; profile?: string}> = [];
    errors.push(
        ...validateProfileConsistency(logical, specs, DEFAULT_PROFILE, {
          graphProfiles, warnings: consistencyWarnings,
        }).map(({problem, profile}) => ({
                 error: `[${named.find(p => p.name === profile)?.label ?? d.name}] ${problem}`,
                 document: d.name, ...(profile === undefined ? {} : {profile}),
               })));
    for (const {problem, profile} of consistencyWarnings) {
      const label = named.find(p => p.name === profile)?.label ?? d.name;
      warnings.push(`[${label}] ${problem}`);
      tagged?.push({warning: `[${label}] ${problem}`, document: d.name, profile: profile ?? DEFAULT_PROFILE});
    }
  }
  return errors;
}

// Each entity's fields, declared plus inherited, by name. Resolution throws on a
// broken hierarchy, which push reports elsewhere. Each entity is then resolved
// with only its own ancestors, and one whose own ancestors do not resolve
// keeps its declared fields.
export function fieldsByEntity(model: SemanticModel): Map<string, Map<string, Field>> {
  let resolved: Entity[] = model.entities ?? [];
  if (resolved.some(e => e.extends?.length)) {
    try {
      resolved = resolveInheritance(model).model.entities ?? resolved;
    } catch (err) {
      // Anything but a broken hierarchy is a bug.
      if (!(err instanceof InheritanceError)) throw err;
      resolved = resolved.map(e => resolvedAlone(model, e.name) ?? e);
    }
  }
  // Resolution already leaves excluded fields off; this covers a model with no
  // inheritance, which is not resolved, and a broken one.
  return new Map(resolved.map(e => {
    const excluded = new Set(e.excludedFields ?? []);
    return [
      e.name,
      new Map(e.fields.filter(f => !excluded.has(f.name)).map(f => [f.name, f])),
    ];
  }));
}

/** Each entity's resolved fields after applying `profile`'s bindings to `model`. */
export function profileFieldsByEntity(
    model: SemanticModel, profile: ProfileSpec): Map<string, Map<string, Field>> {
  return fieldsByEntity(
      survivingModel(applyBindings(model, profile, {noSqlAsWritten: true}).model));
}

// The entity `name` resolved with only its ancestors, or undefined when its
// own ancestors do not resolve.
function resolvedAlone(model: SemanticModel, name: string): Entity|undefined {
  const byName = new Map((model.entities ?? []).map(e => [e.name, e]));
  const line = new Set([name, ...ancestorsOf(name, byName).map(a => a.name)]);
  try {
    const entities = (model.entities ?? []).filter(e => line.has(e.name));
    return resolveInheritance({...model, entities})
        .model.entities?.find(e => e.name === name);
  } catch (err) {
    if (!(err instanceof InheritanceError)) throw err;
    return undefined;
  }
}

// The entities of `model` whose own ancestors do not resolve, so what they
// inherit is not known. Empty when the hierarchy resolves.
export function unresolvedEntities(model: SemanticModel): Set<string> {
  if (!inheritanceErrorOf(model)) return new Set();
  return new Set((model.entities ?? [])
                     .filter(e => e.extends?.length &&
                                 !resolvedAlone(model, e.name))
                     .map(e => e.name));
}

// The message of the inheritance error resolving `model` throws, or undefined
// when it resolves.
export function inheritanceErrorOf(model: SemanticModel): string|undefined {
  if (!(model.entities ?? []).some(e => e.extends?.length)) return undefined;
  try {
    resolveInheritance(model);
    return undefined;
  } catch (err) {
    if (!(err instanceof InheritanceError)) throw err;
    return err.message;
  }
}

// How a warning names a field, "field 'Entity.field'". The checks that skip a
// warning compare these labels, so each label comes from here.
export function fieldLabel(entity: string, field: string): string {
  return `field '${entity}.${field}'`;
}

// How a warning names a metric, "metric 'name'".
function metricLabel(name: string): string {
  return `metric '${name}'`;
}

// The declaration of `field` whose binding `entityName` uses, and the entity
// that declares it: the entity's own when it binds the field, otherwise, of
// the ancestors that bind it, the one with the most ancestors. Undefined when
// none binds it.
export function boundDeclaration(
    model: SemanticModel, entityName: string,
    field: string): {owner: string; field: Field}|undefined {
  const byName = new Map((model.entities ?? []).map(e => [e.name, e]));
  const bindingOn = (name: string) => byName.get(name)?.fields.find(
      f => f.name === field && isFieldBound(f));
  const strippedOn = (name: string) =>
      byName.get(name)?.strippedFields?.includes(field) ?? false;
  if (bindingOn(entityName)) {
    return {owner: entityName, field: bindingOn(entityName)!};
  }
  if (strippedOn(entityName)) return undefined;
  let owner: string|undefined;
  let depth = -1;
  let cleared = false;
  for (const a of ancestorsOf(entityName, byName)) {
    const hasBinding = bindingOn(a.name) !== undefined;
    const isStripped = !hasBinding && strippedOn(a.name);
    if (!hasBinding && !isStripped) continue;
    const d = ancestorsOf(a.name, byName).length;
    if (d > depth) {
      depth = d;
      owner = hasBinding ? a.name : undefined;
      cleared = isStripped;
    }
  }
  return !cleared && owner ? {owner, field: bindingOn(owner)!} : undefined;
}

// The first column `entityName`'s binding of `field` reads, as written, and
// the entity that declares it (see boundDeclaration), or undefined when that
// entity is abstract. A column is a reference no entity name qualifies, read
// in the texts a database of `dialect` runs (see textsOrSql). For a 0.3.0
// model, whose field expressions read only their own table's columns, it
// returns the first reference as written, qualified or not, without quotes
// (keeping all parts of a struct path such as `Party.addr.nm`). With no dialect
// known, an ANSI_SQL text gives only the columns BigQuery reads in it too (see
// columnsForSource).
export function columnBinding(
    model: SemanticModel, entityName: string, field: string,
    dialect?: string|null): {owner: string; column: string}|undefined {
  const byName = new Map((model.entities ?? []).map(e => [e.name, e]));
  const bound = boundDeclaration(model, entityName, field);
  if (!bound || byName.get(bound.owner)?.abstract) return undefined;
  const ossie03 = isOssie03Version(model.version);
  for (const {text, dialect: read} of textsOrSql(bound.field, dialect)) {
    const c = columnsForSource(text, read, dialect, ossie03)
                  ?.find(c => ossie03 || c.qualifier === undefined ||
                             declaredName(
                                 c.qualifier, c.quotedQualifier,
                                 [...byName.keys()], 'exact') === undefined);
    if (c) {
      return {
        owner: bound.owner,
        column: ossie03 && c.path ? c.path :
            c.qualifier           ? `${c.qualifier}.${c.name}` :
                                    c.name,
      };
    }
  }
  return undefined;
}

// The fields of its own entity that `field` reads on `entityName`, from the
// texts a profile of `dialect` evaluates (see textsFor), each as `fields`
// declares it when it names one of them (see fieldsReadOn), and as written
// otherwise. The declaration read is the one boundDeclaration gives, read
// with its entity's qualifier.
function fieldDependencies(
    model: SemanticModel, entityName: string, field: string,
    fields: DeclaredNames, unreadable: Set<string>, dialect?: string|null,
    onUnread?: (what: string, owner: Field,
                text: {text: string; dialect: string}) => void): string[] {
  // In 0.3.0, field expressions read backing-table columns and never depend on
  // sibling fields.
  if (isOssie03Version(model.version)) return [];
  const bound = boundDeclaration(model, entityName, field);
  if (!bound) return [];
  const name = bound.owner;
  const deps = new Set<string>();
  for (const text of textsFor(bound.field, dialect)) {
    // A text with no SQL has nothing to read.
    if (noSqlReason(text.text, text.dialect, name, 'exact') !== undefined) {
      continue;
    }
    const columns = columnReferences(text.text, text.dialect);
    if (!columns) {
      unreadable.add(fieldLabel(name, field));
      onUnread?.(fieldLabel(name, field), bound.field, text);
      continue;
    }
    for (const dep of fieldsReadOn(columns, name, fields, 'exact')) {
      deps.add(dep);
    }
  }
  return [...deps];
}

// Whether a primary key and unique keys state a key. An empty unique key
// counts as none.
export function statesKey(
    primaryKey: string[]|undefined, uniqueKeys: string[][]|undefined): boolean {
  return hasUsableKey(primaryKey ?? [], uniqueKeys ?? []);
}

// Errors where a named profile's stated keys differ in size from the model
// file's: primary_key column count, unique_keys count, and each unique key's
// column count in order. Missing keys are reported separately.
function keyShapeErrors(
    where: string, modelPrimaryKey: readonly string[],
    profilePrimaryKey: readonly string[],
    modelUniqueKeys: ReadonlyArray<readonly string[]>,
    profileUniqueKeys:
        ReadonlyArray<{columns: readonly string[]; index: number}>): string[] {
  const errors: string[] = [];
  const keep = "a profile's keys keep the model file's key shape";
  const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
  if (modelPrimaryKey.length && profilePrimaryKey.length &&
      profilePrimaryKey.length !== modelPrimaryKey.length) {
    errors.push(
        `${where} primary_key states ` +
        `${count(profilePrimaryKey.length, 'column')} where the model file ` +
        `states ${modelPrimaryKey.length}; ${keep}, so state ` +
        `${modelPrimaryKey.length}`);
  }
  if (!modelUniqueKeys.length || !profileUniqueKeys.length) return errors;
  if (profileUniqueKeys.length !== modelUniqueKeys.length) {
    errors.push(
        `${where} states ${count(profileUniqueKeys.length, 'unique key')} ` +
        `where the model file states ${modelUniqueKeys.length}; ${keep}, so ` +
        `state ${modelUniqueKeys.length}`);
    return errors;
  }
  for (let i = 0; i < modelUniqueKeys.length; i++) {
    const {columns, index} = profileUniqueKeys[i];
    if (columns.length !== modelUniqueKeys[i].length) {
      errors.push(
          `${where} unique_keys entry ${index + 1} states ` +
          `${count(columns.length, 'column')} where the model file states ` +
          `${modelUniqueKeys[i].length}; ${keep}, so state ` +
          `${modelUniqueKeys[i].length}`);
    }
  }
  return errors;
}

// Non-empty unique keys paired with their original index in `keys`.
function indexedNonEmptyKeys(keys: ReadonlyArray<readonly string[]>|undefined):
    Array<{columns: readonly string[]; index: number}> {
  return (keys ?? [])
      .map((columns, index) => ({columns, index}))
      .filter(k => k.columns.length > 0);
}

// The unique keys in `keys` that hold a column. An empty unique key counts as
// none.
function nonEmptyKeys(keys: string[][]|undefined): string[][] {
  return (keys ?? []).filter(k => k.length > 0);
}

