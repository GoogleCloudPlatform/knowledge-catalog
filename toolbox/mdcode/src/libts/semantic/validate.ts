// Push-time validation gate for a semantic model.
//
// Runs once over the shared, already-parsed models (see loadSemanticModels)
// before any destination leg, so a real `kcmd push` AND a `--validate-only` dry
// run enforce the same requirements. Returns one message per violation (an
// empty array means valid); push prints them and aborts, and `kcmd import`
// reports them. Kept separate from the loader -- which validates a document
// against the schema -- because these are deployment requirements, not schema
// rules.

import * as yaml from 'yaml';

import {BigQueryClient} from '../gcp/bigquery';
import {ApiContext} from '../gcp/context';
import {SpannerClient, SpannerType} from '../gcp/spanner';

import {aiExtensions, elementDescription, fieldExpression as bigQueryFieldExpression, fieldExtensions} from './bigquery';
import {boundTable} from './binding';
import {deployBigQuery, DeployResult, googleDeploymentTargets} from './deploy_bigquery';
import {deploySpanner} from './deploy_spanner';
import {alloyDbTargets, graphDeploymentProfiles, isGraphEngine, ResolvedDeployment, resolveModelDeployments, SpannerGraphTarget, spannerGraphTargets, tablesOutsideTarget} from './deployment_target';
import {expressionProblems, ifResolvable, inlineDialectProblems, placementProblems, resolvableFieldNames} from './expression_checks';
import {GraphElement, resolveKeyFieldColumn} from './graph_ddl';
import {Action, ActionParameter, allMetrics, CANONICAL_DATA_TYPES, checkedJoinSides, Constraint, coversKey, DATA_TYPES, Entity, Executor, expressionDialectFor, expressionForDialect, Field, FIELD_DEFINITION_KEYS, hasUsableKey, isFieldBound, matchesKey, Metric, ProfileSpec, referencedSide, SemanticModel, SQL_EXECUTOR_VERBS} from './ir';
import {actionEntryId} from './kc_actions';
import {constraintEntryId} from './kc_constraints';
import {article, databaseOf, dialectLookupKey, entitiesWord, entityWord, FLAVOR_PLACEMENT, flavorOf, HALF_BOUND_JOIN_PROBLEM, joinLengthProblem, listed, LoadedModel, plural, SemanticModelError, uncoveredJoinMessage, undefinedEndpointProblem, writtenSource} from './loader';
import {declaredName, lowerAscii, MAX_BIGQUERY_DESCRIPTION, MAX_BIGQUERY_EXTENSION_VALUE, MAX_BIGQUERY_SYNONYM_COUNT, MAX_BIGQUERY_SYNONYM_LENGTH, MAX_ENTRY_DESCRIPTION, NameKind, NameLookup, nameProblem, overlongFileNameError} from './names';
import {bindScalar, followedBy, storeCodeFor, storeDefaultError, storeMessage} from './parameters';
import {DeclaredConcept, declaredConceptFields, declaredFieldNames, EntityFieldNames, InheritanceError, resolveInheritance, survivingModel} from './resolve_inheritance';
import {appliedProfileWarnings, applyProfile, AvailabilityReport, columnBinding, DeclaredProfiles, DEFAULT_PROFILE, DialectLoad, effectiveProfileJoin, effectiveProfileKeys, excludedEntitiesOf, fieldLabel, hasStatedProfileJoin, importHint, inheritanceErrorOf, isHalfBoundProfileJoin, keyAndJoinFieldRoles, loadProfileFile, LocalCheckError, MissingTextRecord, missingTextRecord, namedProfileErrors, profileDeployed, ProfileFiles, profileKeyState, profileUncoveredJoinMessage, ProfileWarning, pruneUnavailable, readProfileSpecs, reservedProfileNameError, resolvedEntities, sourcesDialect, targetKeysFor, transpileAdvice, TranspileOutcomes, undeclaredProfileError, unknownKeyOrJoinFieldErrors, unresolvedEntities} from './resolve_profiles';
import {fieldExpression as spannerFieldExpression, generateSpannerPropertyGraph} from './spanner';
import {columnsForSource, entryQuotedMatch, measureAggregates, measureEntities, projectlessFunction, standInQualified, unusedName} from './sql_expr_utils';
import {boundParameter, decodeGoogleSqlQuotedIdentifier, hashStartsComment, leadingDmlVerb, quoteColumnIfReserved, referencedParameters, spannerVolatileFunction, SQL_CODE_DIALECTS} from './sql_identifiers';
import {aggSourceCalls} from './sql_parser';
import {YAML_OPTIONS} from './yaml_options';
import {movedOffset} from './yaml_update';

// Checks every model against the push requirements and returns the collected
// error messages (empty when all models pass), each tagged with the model's
// source document so the author can find it.
//
// `fieldsPruned` says the caller has already dropped every field the selected
// binding profile leaves unbound, so `entity.fields` is a subset of what the
// author declared. Checks that read a field list have to stand down for such a
// model (see validateConstraints).
//
// `warnings` collects non-fatal messages (such as an expression the SQL parser
// could not read, whose field references were therefore not checked) for the
// caller to print.
//
// `load` is what the caller read of each table's dialect.
export function validatePushRequirements(
    models: LoadedModel[],
    opts: {
      fieldsPruned?: boolean;
      warnings?: string[];
      load?: DialectLoad;
      transpileOutcomes?: TranspileOutcomes;
      graphBinding?: boolean;
      spannerSqlActions?: ReadonlySet<string>;
    } = {}): string[] {
  const errors: string[] = [];
  for (const {document, model} of models) {
    errors.push(...nameAndDescriptionErrors(model, document));
    if (!opts.fieldsPruned) {
      for (const p of model.profiles ?? []) {
        if (p.name.toLowerCase() !== DEFAULT_PROFILE && p.entitiesExclude?.length) {
          errors.push(
              `model '${model.name}' (${document}): profile '${p.name}' uses ` +
              `'entities_exclude', which is not yet supported for Knowledge ` +
              `Catalog push`);
        }
      }
    }
    const deployInfo = googleDeploymentTargets(model);

    // A model that targets a graph (BigQuery OR Spanner) must have every
    // relationship's join columns bound. The loader accepts a column-less
    // relationship so a purely logical model (an OWL import) loads and pushes
    // to Knowledge Catalog, but a graph deploy would emit an invalid
    // `DESTINATION KEY () REFERENCES Dest ()` for such an edge -- so reject it
    // here rather than generate broken DDL. A model with no graph target
    // skips it.
    if (deployInfo.bigQuery.length + deployInfo.spanner.length > 0) {
      for (const rel of model.relationships ?? []) {
        // An M:N edge binds through its junction table (association), so its
        // direct source/destination columns are empty by design -- the graph
        // generators render it from `rel.association`. Only a plain FK edge
        // needs direct join columns.
        if (rel.association) continue;
        if (!rel.source.columns.length && !rel.destination.columns.length) {
          errors.push(
              `relationship '${rel.name}' in model '${model.name}' (${
                  document}) targets a graph but has no join fields; add its ` +
              `from_columns and to_columns to the relationship in the model ` +
              `before a BigQuery or Spanner Graph deploy.`);
        }
      }
    }

    errors.push(...validateInheritance([{document, model}]));
    errors.push(...validateColumnsAndRelationships(model, document, !!opts.fieldsPruned));
    errors.push(...relationshipKeyErrors(
        model, document, opts.graphBinding, opts.warnings));
    const flaggedMetrics = new Set<string>();
    errors.push(...validateExpressionReferences(
        [{document, model}], !!opts.fieldsPruned, opts.warnings,
        flaggedMetrics, opts.load));
    if (deployInfo.bigQuery.length > 0) {
      errors.push(...measurePlacementErrors(
          model, document, flaggedMetrics, opts.transpileOutcomes,
          opts.load?.siblingProfiles?.get(document)));
    }

    // An action reaches Knowledge Catalog only, so most checks are
    // target-independent: each parameter's type must resolve to something in
    // the ontology, the executor must carry the coordinates a runtime needs to
    // dispatch it, and each guard must name a constraint the model declares.
    // SQL actions targeting BigQuery or Spanner also check parameter defaults
    // against that store's type limits.
    errors.push(...validateActions(
        model, document, !!opts.fieldsPruned, true, opts.load ?? {},
        opts.spannerSqlActions));

    // Constraints are logical invariants, target-independent like actions.
    errors.push(...validateConstraints(model, document, !!opts.fieldsPruned));
  }
  return errors;
}

// Each name in `model` that breaks its kind's pattern or length limit, and
// each description too long for the Knowledge Catalog entry that stores it.
// The loader checks names too; this check is for a model built in memory and
// a profile that reaches `model.profiles` some other way. Description limits
// are checked at push only, since only push writes them.
function nameAndDescriptionErrors(
    model: SemanticModel, document: string): string[] {
  const at = `model '${model.name}' (${document})`;
  const errors: string[] = [];
  const check = (kind: NameKind, name: string) => {
    const problem = nameProblem(kind, name, model.version);
    if (problem) errors.push(`${at}: ${problem}`);
  };
  const tooLong = (what: string, description: string|undefined) => {
    if (description !== undefined &&
        description.length > MAX_ENTRY_DESCRIPTION) {
      errors.push(
          `${at}: the description of ${what} is ${
              description.length} characters long; a Knowledge Catalog ` +
          `entry's description holds at most ${MAX_ENTRY_DESCRIPTION}.`);
    }
  };
  check('model', model.name);
  tooLong(`model '${model.name}'`, model.description);
  const word = entityWord(model);
  for (const e of model.entities ?? []) {
    check('entity', e.name);
    tooLong(`${word} '${e.name}'`, e.description);
    for (const f of e.fields ?? []) check('field', f.name);
  }
  for (const {metric, qualifiedName} of allMetrics(model)) {
    check('metric', metric.name);
    tooLong(`metric '${qualifiedName}'`, metric.description);
  }
  for (const r of model.relationships ?? []) {
    check('relationship', r.name);
    tooLong(`relationship '${r.name}'`, r.description);
  }
  for (const d of model.deployments ?? []) check('deployment', d.name);
  for (const p of model.profiles ?? []) check('profile', p.name);
  const reserved = reservedProfileNameError(document, model.profiles ?? []);
  if (reserved) errors.push(reserved);
  return errors;
}

/**
 * Checks every filename component that `kcmd pull` reconstructs for `model`
 * against the 255-byte POSIX limit: `<model>.yaml` and Google-flavor
 * `<model>.profile.<profile>.yaml`.
 */
export function reconstructedFileNameErrors(
    model: SemanticModel, document: string): string[] {
  if (nameProblem('model', model.name, model.version)) return [];
  const errors: string[] = [];
  const check = (filePath: string) => {
    const error = overlongFileNameError(model.name, filePath, document);
    if (error) errors.push(error);
  };
  check(`${model.name}.yaml`);
  if (FLAVOR_PLACEMENT[flavorOf(model.version)].model.profiles === 'file') {
    for (const p of model.profiles ?? []) {
      if (p.name.toLowerCase() === DEFAULT_PROFILE ||
          nameProblem('profile', p.name)) {
        continue;
      }
      check(`${model.name}.profile.${p.name}.yaml`);
    }
  }
  return errors;
}

// Checks each deployment of `model` against the rules of its engine, under the
// profile it names in `model.profiles` or the model file's own bindings, and
// returns one message per problem, naming every deployment it applies to.
export function validateDeployments(
    model: SemanticModel, document: string, load: DialectLoad): string[] {
  // The deployments each problem applies to, keyed by the text that follows
  // their names in the message.
  const problems = new Map<string, string[]>();
  const add = (deployment: string, problem: string) => {
    const names = problems.get(problem) ?? [];
    if (names.includes(deployment)) return;
    problems.set(problem, [...names, deployment]);
  };
  const baseByName = new Map((model.entities ?? []).map(e => [e.name, e]));
  const extended =
      new Set((model.entities ?? []).flatMap(e => e.extends ?? []));
  const unbound = unboundInline(model);
  const unboundFields = unboundGraphFields(model);
  // The metrics the reference rules report, which the BigQuery rule leaves to
  // them.
  let referenced: Set<string>|undefined;
  // The BigQuery rules' messages for the model each profile gives, by profile
  // name, which every deployment that uses the profile shares.
  const bigQueryProblems = new Map<string, string[]>();
  // Field names declared or inherited on each entity of the model file, read
  // once when a BigQuery deployment checks entity-scoped AGG calls.
  let fieldNames: ReturnType<typeof resolvableFieldNames>|null = null;
  for (const d of model.deployments ?? []) {
    // A profile file that does not load is not in `model.profiles`, and is
    // left out; push reports the file.
    const named = model.profiles?.find(p => p.name === d.profile);
    if ((d.profile ?? DEFAULT_PROFILE) !== DEFAULT_PROFILE && !named) continue;
    const resolved = resolveModelDeployments(model, [d.name]);
    const parsed = 'error' in resolved ? undefined : resolved.deployments[0];
    const engine = parsed?.engine;
    const alloyDb = engine === 'alloydb';
    // The model the deployment's bindings give, less what they leave
    // unavailable. The completeness check reports a named profile that does
    // not apply, and the fields its metrics read.
    const bound = named ? profiled(model, named, load) : pruneUnavailable(
        model, DEFAULT_PROFILE, alloyDb ? 'ALLOYDB' : sourcesDialect(model));
    if (!bound) continue;
    const available = allMetrics(bound.model);
    if (isGraphEngine(engine)) {
      for (const p of graphNameProblems(bound.model, engine)) add(d.name, p);
      for (const p of graphKeyColumnProblems(bound.model, engine, named)) {
        add(d.name, p);
      }
    }
    if (parsed?.engine === 'spanner') {
      for (const p of spannerGraphProblems(bound.model, parsed.coordinates)) {
        add(d.name, p);
      }
    }
    if (named) {
      if (isGraphEngine(engine)) {
        const target = engine === 'bigquery' ? 'BigQuery' : 'Spanner';
        // An entity whose model file states primary_key inherits it when the
        // profile omits it. applyProfile rejects any profile key where the
        // model has none.
        const excluded = new Set(bound.model.excludedEntities ?? []);
        const keyless =
            (bound.model.entities ?? [])
                .filter(
                    e => !e.abstract && !extended.has(e.name) &&
                        !excluded.has(e.name) && !e.keys.length &&
                        !baseByName.get(e.name)?.keys.length)
                .map(e => `'${e.name}'`);
        if (keyless.length) {
          const many = keyless.length > 1;
          // A vanilla model calls an entity a dataset.
          const one = entityWord(model);
          const fix =
              `declare primary_key on ${many ? 'each' : 'the'} ${one} in the model file; a profile keeps the model file's key shape`;
          add(d.name,
              `targets ${target}, and profile '${named.name}' leaves ${
                  many ? entitiesWord(model) : one} ${
                  listed(keyless)} without a primary_key; a ${
                  target} graph deployment needs a primary_key on every ` +
                  `concrete leaf ${one}, so ${fix}.`);
        }
        const profileExcluded = excludedEntitiesOf(named, baseByName);
        if (engine === 'bigquery') {
          const unpruned = profileExcluded.size ?
              {...model, excludedEntities: [...profileExcluded]} :
              model;
          for (const p of bigQueryEdgeKeyProblems(bound.model, named, unpruned)) {
            add(d.name, p);
          }
        }
      }
      if (engine === 'spanner' && available.length) {
        add(d.name,
            `targets Spanner, which has no measures, and profile '${
                named.name}' leaves metric(s) ${
                listed(available.map(m => `'${m.qualifiedName}'`))} available; ` +
                `name them in its 'metrics_exclude', or set it to "*".`);
      }
    } else {
      if (unbound) {
        add(d.name,
            `uses the model file's own bindings, which leave ${
                unbound}; a deployment needs every entity and relationship ` +
                `bound.`);
      }
      if (isGraphEngine(engine)) {
        const keyless = keylessGraphEntities(bound.model, engine);
        if (keyless) {
          add(d.name, `uses the model file's own bindings, ${keyless}`);
        }
        if (engine === 'bigquery') {
          for (const p of bigQueryEdgeKeyProblems(bound.model, undefined, model)) add(d.name, p);
        }
        if (unboundFields) {
          add(d.name, `uses the model file's own bindings, ${unboundFields}`);
        }
      }
    }
    // A Spanner deployment deploys no metric.
    if (engine === 'spanner') continue;
    for (const {name, field, via} of named ? [] : bound.report.droppedMetrics) {
      if (field === undefined) continue;
      const reads = via ? `reaches field '${field}' through '${via}' via AGG` :
                          `reads field '${field}'`;
      add(d.name,
          `uses the model file's own bindings, under which metric '${
              name}' ${reads}, which has no expression; a deployment needs ` +
              `every field its metrics read bound.`);
    }
    if (engine !== 'bigquery') continue;
    // Skip entities shadowed by a declared or inherited field named `source`,
    // which expressionProblems already refuses.
    const profileExcluded = named ? excludedEntitiesOf(named, baseByName) : undefined;
    let profileFieldNames: ReturnType<typeof resolvableFieldNames>|null = null;
    for (const {metric, owner, qualifiedName} of available) {
      if (!owner || owner.abstract || extended.has(owner.name)) continue;
      const calls = new Set(aggSourceCalls(metric));
      if (!calls.size) continue;
      const activeFieldNames = profileExcluded?.size ?
          (profileFieldNames === null ?
               (profileFieldNames = resolvableFieldNames(
                    {...model, excludedEntities: [...profileExcluded]})) :
               profileFieldNames) :
          (fieldNames === null ? (fieldNames = resolvableFieldNames(model)) : fieldNames);
      if (!activeFieldNames) continue;
      const names = activeFieldNames.get(owner.name)?.names;
      if (names && declaredName('source', false, names, 'anyCase') !== undefined) {
        continue;
      }
      for (const written of calls) {
        add(d.name,
            `targets BigQuery, where metric '${qualifiedName}' calls ${
                written}; every kcmd source is a table, which has no ` +
                `measures, so a graph deployment cannot run it.`);
      }
    }
    if (!referenced) {
      referenced = new Set();
      validateExpressionReferences(
          [{document, model}], false, [], referenced, load);
    }
    const key = named?.name ?? DEFAULT_PROFILE;
    const found = bigQueryProblems.get(key) ??
        bigQueryGraphProblems(bound.model, referenced);
    bigQueryProblems.set(key, found);
    for (const p of found) add(d.name, p);
  }
  // The verb that starts each problem agrees with the number of deployments.
  return [...problems].map(([problem, names]) => {
    const many = names.length > 1;
    return `model '${model.name}' (${document}) deployment${many ? 's' : ''} ${
        listed(names.map(n => `'${n}'`))} ${
        many ? problem.replace(/^(use|target)s /, '$1 ') : problem}`;
  });
}

// `model` with `profile` applied and what it leaves unavailable pruned, or
// undefined when the profile does not apply.
function profiled(
    model: SemanticModel, profile: ProfileSpec, load: DialectLoad):
    ReturnType<typeof pruneUnavailable>|undefined {
  try {
    return pruneUnavailable(applyProfile(model, profile, {load}), profile.name);
  } catch (err) {
    if (!(err instanceof SemanticModelError)) throw err;
    return undefined;
  }
}

// What the BigQuery graph of `model`, the model a deployment's bindings give,
// cannot hold, each as the end of a sentence about the deployment: each metric
// that cannot be a measure, the OPTIONS kcmd writes (see
// bigQueryOptionProblems), and each property that calls a user-defined
// function without its project (see bigQueryFunctionProblems). Leaves out each
// metric in `referenced`, which the reference rules report.
function bigQueryGraphProblems(
    model: SemanticModel, referenced: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  // The operands of the aggregates of each metric that becomes a measure, by
  // metric.
  const operands = new Map<string, string[]>();
  for (const {metric: m, owner, qualifiedName} of allMetrics(model)) {
    const read = !referenced.has(qualifiedName) &&
        bigQueryMeasure(model, m, owner);
    if (!read) continue;
    if ('problem' in read) {
      problems.push(`targets BigQuery, where metric '${
          qualifiedName}' cannot be a measure: ${read.problem}.`);
    } else {
      operands.set(qualifiedName, read.aggregates.map(a => a.operand));
    }
  }
  return [
    ...problems, ...bigQueryOptionProblems(model),
    ...bigQueryFunctionProblems(model, operands)
  ];
}

// The aggregates of the measure `metric` becomes on `model`'s BigQuery graph,
// or why it cannot be one (see measureAggregates), or undefined when another
// check reports it. Leaves out a metric that measurePlacementErrors or the
// inheritance rules report: one that reads several entities or none, or one
// on an abstract or extended entity. An entity with no primary_key is the
// entity key check's to report, so a metric on one is read all the same.
function bigQueryMeasure(
    model: SemanticModel, metric: Metric, owner?: Entity):
    ReturnType<typeof measureAggregates>|undefined {
  const text = expressionForDialect(metric, 'BIGQUERY');
  if (text === undefined) return undefined;
  let written: string;
  if (owner) {
    if (!graphNodeEntities(model).some(e => e.name === owner.name)) {
      return undefined;
    }
    written = text;
  } else {
    const quotedMatch = entryQuotedMatch(
        model.version, expressionDialectFor(metric, 'BIGQUERY'));
    const placed = measureEntities(
        text, (model.entities ?? []).map(e => e.name), metric.entity,
        quotedMatch);
    if (placed.length !== 1 ||
        !graphNodeEntities(model).some(e => e.name === placed[0])) {
      return undefined;
    }
    // Read as the generator reads it (see bigquery.ts placeMetric).
    written = standInQualified(text, placed[0], quotedMatch).text;
  }
  if (!columnsForSource(written, 'BIGQUERY')) return undefined;
  return measureAggregates(written, 'BIGQUERY', true);
}

// The BigQuery graph's rules for placing each metric of `model` as a measure
// (see placementProblems), one message per metric that breaks them, skipping
// each one in `alreadyFlagged`, which validateExpressionReferences has
// reported.
function measurePlacementErrors(
    model: SemanticModel, document: string,
    alreadyFlagged: ReadonlySet<string>,
    outcomes?: TranspileOutcomes,
    profiles?: readonly ProfileSpec[]): string[] {
  return placementProblems(model, document, alreadyFlagged, (metric, owner) => {
           const advice = transpileAdvice(
               model, document, metric, outcomes,
               {owner, metricName: metric.name, profiles});
           return advice ? `, or ${advice}` : '';
         }).map(p => p.problem);
}

// Checks that the model file's tables are all in one database, as a profile's
// are, and when they are, that each bound field has a text for the dialect of
// its entity's source (see inlineDialectProblems). Returns one message per
// problem. With `warnings`, a field's missing text goes there instead. Each
// field with missing text goes to `items`, when given, as fieldLabel names it.
export function validateInlineDialects(
    model: SemanticModel, document: string, load: DialectLoad,
    warnings?: string[], items?: string[]): string[] {
  const problems = inlineDialectProblems(
      model, document, load.sourceDatabases,
      (e, f, dialect) => importHint(
          f, dialect === 'SPANNER' && load.assumedDialects?.has(dialectLookupKey(writtenSource(e).trim()) ?? '') ?
              '' : dialect,
          model, document, load.transpileOutcomes));
  for (const {item} of problems) {
    if (item && 'field' in item) {
      items?.push(fieldLabel(item.entity, item.field));
    }
  }
  if (!warnings) return problems.map(p => p.problem);
  const errors: string[] = [];
  for (const p of problems) {
    // `item` marks a per-field missing-text problem; without `item` it is the
    // multi-database error, which always refuses.
    if (p.item) warnings.push(p.problem);
    else errors.push(p.problem);
  }
  return errors;
}

// Push's checks of the SQL of each field and metric of `models` (see
// expressionProblems), one message per problem.
//
// deploymentPlan also runs it on the unpruned model before `pruneUnavailable`
// drops unbound fields and metrics on a graph push. When given,
// `flaggedMetrics` collects the name of each metric it reports. `load` says
// how to read an ANSI_SQL text of tables whose dialect no lookup read (see
// DialectLoad.readWithoutDialect).
export function validateExpressionReferences(
    models: LoadedModel[], fieldsPruned = false, warnings: string[] = [],
    flaggedMetrics?: Set<string>, load: DialectLoad = {}): string[] {
  return models.flatMap(
      ({document, model}) =>
          expressionProblems(model, document, fieldsPruned, warnings, load)
              .map(p => {
                if (p.item && 'metric' in p.item) {
                  flaggedMetrics?.add(p.item.metric);
                }
                return p.problem;
              }));
}

// One message for each field a concrete entity with a source inherits without
// restating it, when the inherited expression reads a column. Empty when the
// hierarchy does not resolve, which push reports elsewhere.
export function validateInheritedColumns(
    model: SemanticModel, document: string): string[] {
  if (inheritanceErrorOf(model)) return [];
  const entities = model.entities ?? [];
  const dialect = sourcesDialect(model);
  const word = entityWord(model);
  const errors: string[] = [];
  const fieldNames = declaredFieldNames(model);
  for (const e of entities.filter(e => !e.abstract && e.dataSource)) {
    for (const f of fieldNames.get(e.name)!.inherited) {
      const read = !e.fields.some(x => x.name === f) &&
          columnBinding(model, e.name, f, dialect);
      if (!read) continue;
      errors.push(
          `${word} '${e.name}' in model '${model.name}' (${document}): field '${
              f}' is inherited from '${read.owner}', whose expression reads ` +
          `column '${read.column}' of that ${word}'s table; restate it with ` +
          `an expression for this ${word}'s table.`);
    }
  }
  return errors;
}

// The warning for a model file whose own bindings are incomplete and that no
// deployment uses. With `namedProfiles`, it says 'default' is unbound, and
// otherwise that the model cannot be queried at all.
export function inlineBindingWarnings(
    model: SemanticModel, document: string, namedProfiles: boolean): string[] {
  const unbound = unboundInline(model);
  const used = (model.deployments ?? []).some(
      d => (d.profile ?? DEFAULT_PROFILE) === DEFAULT_PROFILE);
  if (!unbound || used) return [];
  const where = `model '${model.name}' (${document})`;
  return [
    namedProfiles ?
        `${where} has an unbound 'default' profile: the model file leaves ${
            unbound}. It cannot be queried through 'default'.` :
        `${where} is non-executable: the model file leaves ${
            unbound}, and the model declares no named profile. It cannot be ` +
            `queried until it is bound.`,
  ];
}

// What the model file's own bindings leave unbound, such as "entity 'a'
// without a source", or '' when nothing is.
function unboundInline(model: SemanticModel): string {
  const sourceless = (model.entities ?? [])
                         .filter(e => !e.abstract && !e.dataSource)
                         .map(e => e.name);
  const unjoined =
      (model.relationships ?? [])
          .filter(r => !r.association &&
                      !(r.source.columns.length && r.destination.columns.length))
          .map(r => r.name);
  const part = (names: string[], one: string, many: string, without: string) =>
      names.length ? `${names.length === 1 ? one : many} ${
                         listed(names.map(n => `'${n}'`))} without ${without}` :
                     '';
  return [
    part(sourceless, 'entity', 'entities', 'a source'),
    part(unjoined, 'relationship', 'relationships', 'join fields'),
  ].filter(p => p).join(' and ');
}

// The concrete leaf entities the model file's own bindings leave without a
// `primary_key`, as the end of a graph deployment's error on `engine`, or
// undefined when there are none.
function keylessGraphEntities(
    model: SemanticModel,
    engine: 'bigquery'|'spanner'): string|undefined {
  const target = engine === 'bigquery' ? 'BigQuery' : 'Spanner';
  const entities = graphNodeEntities(model)
                       .filter(e => !e.keys.length)
                       .map(e => `'${e.name}'`);
  if (!entities.length) return undefined;
  const many = entities.length > 1;
  // A vanilla model calls an entity a dataset.
  const one = entityWord(model);
  return `which leave ${many ? entitiesWord(model) : one} ${
             listed(entities)} without a primary_key; a ${
             target} graph deployment needs a primary_key on every concrete ` +
      `leaf ${one}. Declare primary_key on ${many ? 'each' : 'the'} ${one}.`;
}

// The relationships of `model` whose referenced join list (`to_columns` for
// ManyToOne and OneToOne, `from_columns` for OneToMany) covers a key of that
// node but does not match its `primary_key` (see matchesKey). A join that
// covers no key is left to relationshipKeyErrors or validateProfileConsistency.
// In 0.3.0 a join list naming a field twice is judged with each field once, so
// a list that still does not match primary_key gets both messages. `unpruned`
// supplies the full field set for 0.3.0 name resolution.
function bigQueryEdgeKeyProblems(
    model: SemanticModel, named?: ProfileSpec, unpruned = model): string[] {
  const problems: string[] = [];
  const vanilla = flavorOf(model.version) === 'ossie';
  const leaves = new Set(graphNodeEntities(model).map(e => e.name));
  const fieldNamesOf = resolvableFieldNames(unpruned);
  const byName = new Map((model.entities ?? []).map(e => [e.name, e]));
  for (const rel of model.relationships ?? []) {
    if (rel.association) continue;
    if (!(leaves.has(rel.source.entity) && leaves.has(rel.destination.entity))) continue;
    const side = referencedSide(rel);
    const refEnd = side === 'from' ? rel.source : rel.destination;
    const listName = side === 'from' ? 'from_columns' : 'to_columns';
    const cols = refEnd.columns;
    const target = byName.get(refEnd.entity);
    if (!target || target.abstract || !cols.length || !target.keys.length) continue;
    const resolved = targetKeysFor(
        cols, target.keys, target.uniqueKeys ?? [], target.name, true, fieldNamesOf, vanilla);
    const once = resolved ? [...new Set(resolved.to)] : undefined;
    if (!resolved || !coversKey(resolved.to, resolved.primaryKey, resolved.uniqueKeys) ||
        matchesKey(once!, resolved.primaryKey)) {
      continue;
    }
    const detail = `which ${primaryKeyMismatch(target)}`;
    problems.push(
        named ?
            `targets BigQuery, and profile '${
                named.name}' joins relationship '${rel.name}' on ${listName} ${
                JSON.stringify(cols)}, ${detail}` :
            `uses the model file's own bindings, under which relationship '${
                rel.name}' joins on ${listName} ${
                JSON.stringify(cols)}, ${detail}`);
  }
  return problems;
}

// The end of an error about a BigQuery graph edge whose referenced join list,
// named just before it, does not match the primary key of `target`.
function primaryKeyMismatch(target: Entity): string {
  return `do not match primary_key ${JSON.stringify(target.keys)} of '${
             target.name}'; a BigQuery graph edge must join on the ` +
      `primary_key of the node it references through the join, in any order, ` +
      `and not on a unique key or extra fields.`;
}

// The entities of `model`, resolved for inheritance, that a graph gives a node
// table once each has a primary_key, as the generator chooses them (see
// graph_ddl.ts): each one not abstract, extended by another (including
// `nonLeafEntities` whose subtypes were pruned), or excluded.
function graphNodeEntities(model: SemanticModel): Entity[] {
  const entities = resolvedEntities(model);
  const extended = new Set([
    ...entities.flatMap(e => e.extends ?? []),
    ...(model.nonLeafEntities ?? []),
  ]);
  const excluded = new Set(model.excludedEntities ?? []);
  return entities.filter(
      e => !e.abstract && !extended.has(e.name) && !excluded.has(e.name));
}

// The fields the model file's own bindings leave without an expression on
// each concrete leaf entity, counting the fields it inherits, as the end of a
// deployment's error, or undefined when there are none.
function unboundGraphFields(model: SemanticModel): string|undefined {
  const reported = new Set(
      (unboundKeyAndJoinFields(model) ?? [])
          .map(u => `${u.entity}.${u.field}`));
  const items = graphNodeEntities(model)
      .flatMap(e => (e.fields ?? []).filter(f => !isFieldBound(f))
                        .map(f => ({entity: e.name, field: f.name})))
      .filter(i => !reported.has(`${i.entity}.${i.field}`));
  if (!items.length) return undefined;
  const fields = items.map(i => `'${i.entity}.${i.field}'`);
  const many = fields.length > 1;
  const keyJoinRoles = keyAndJoinFieldRoles(
      model, declaredFieldNames(model), undefined, undefined,
      flavorOf(model.version) === 'ossie');
  const excludable = items
      .filter(i => !keyJoinRoles.get(i.entity)?.has(i.field))
      .map(i => `'${i.entity}.${i.field}'`);
  const excludeHint = excludable.length === items.length ?
      `, or use a named profile that lists ${many ? 'them' : 'it'} in 'fields_exclude'` :
      excludable.length ?
      `, or use a named profile that lists ${listed(excludable)} in ` +
          `'fields_exclude'; a profile cannot exclude a key or join field` : '';
  return `which leave ${many ? 'fields' : 'field'} ${
             listed(fields)} without an expression; a graph deployment ` +
      `needs every field of a concrete leaf entity bound. Give ${
             many ? 'each field' : 'the field'} an expression${excludeHint}.`;
}

// Checks key and join lists on a 0.3.0 BigQuery or Spanner graph deployment.
// Every primary_key field of a concrete leaf entity and every join field of a
// relationship between concrete leaves must resolve to one physical column. A
// join list names each field once (the loader already refuses repeated key
// entries). In each primary_key or join list, no two distinct fields may read
// the same physical column, compared ignoring ASCII case. Fields left unbound
// or lacking an engine expression are skipped because push's other checks
// report them. Relationships connecting non-leaf entities are skipped because
// they form no graph edge and inheritanceRuleErrors refuses them.
function graphKeyColumnProblems(
    boundModel: SemanticModel, engine: 'bigquery'|'spanner',
    named?: ProfileSpec): string[] {
  const vanilla = flavorOf(boundModel.version) === 'ossie';
  const fieldExpression = engine === 'bigquery' ? bigQueryFieldExpression :
                                                  spannerFieldExpression;
  // Resolve inheritance matching generateGraphDdl; inherited field expressions
  // stay verbatim.
  const resolved = (() => {
    try {
      return resolveInheritance(boundModel).model.entities ?? [];
    } catch (err) {
      if (err instanceof InheritanceError) return boundModel.entities ?? [];
      throw err;
    }
  })();
  const byName = new Map(resolved.map(e => [e.name, e]));
  const extended = new Set([
    ...resolved.flatMap(e => e.extends ?? []),
    ...(boundModel.nonLeafEntities ?? []),
  ]);
  const excluded = new Set(boundModel.excludedEntities ?? []);
  const namesByEntity = new Map(
      resolved.map(e => [e.name, new NameLookup(e.fields.map(f => f.name))]));
  const binding = named ? `uses profile '${named.name}'` :
                          "uses the model file's own bindings";
  const seen = new Set<string>();
  const seenShared = new Set<string>();
  const problems: string[] = [];
  const checkList = (
      entity: Entity, entries: readonly string[],
      join?: {relationship: string; list: 'from_columns'|'to_columns'}) => {
    const kind = join ? 'join' : 'key';
    const byColumn = new Map<string, {field: string; column: string}>();
    const inList = new Set<string>();
    const repeated = new Set<string>();
    for (const entry of entries) {
      const res = resolveKeyFieldColumn(
          entry, entity, {fieldExpression},
          namesByEntity.get(entity.name)!, vanilla);
      if (res.kind === 'missing-field') continue;
      if (inList.has(res.field.name)) repeated.add(res.field.name);
      inList.add(res.field.name);
      if (res.kind === 'not-one-column') {
        const tag = `${entity.name}.${res.field.name}`;
        if (seen.has(tag)) continue;
        seen.add(tag);
        problems.push(
            `${binding}, under which ${kind} field '${tag}' reads '${
                res.expression}', which is not one column; a graph key or ` +
            `join names table columns, so bind the field to one column.`);
      }
      if (res.kind !== 'column') continue;
      const lower = lowerAscii(res.column);
      const first = byColumn.get(lower);
      if (first === undefined) {
        byColumn.set(lower, {field: res.field.name, column: res.column});
      } else if (first.field !== res.field.name) {
        const pair =
            `${entity.name}\0${[first.field, res.field.name].sort().join('\0')}`;
        if (seenShared.has(pair)) continue;
        seenShared.add(pair);
        problems.push(
            `${binding}, under which ${kind} fields '${entity.name}.${
                first.field}' and '${entity.name}.${
                res.field.name}' both read column '${first.column}'; a graph ` +
            `key or join lists each column once, so bind each field to its ` +
            `own column.`);
      }
    }
    if (join) {
      for (const field of repeated) {
        problems.push(`${binding}, under which relationship '${
            join.relationship}' lists join field '${entity.name}.${
            field}' more than once in ${join.list}; list each field once.`);
      }
    }
  };
  const leaf = (entity: Entity|undefined): entity is Entity =>
      entity !== undefined && !entity.abstract && !extended.has(entity.name) &&
      !excluded.has(entity.name);
  for (const entity of resolved) {
    if (!leaf(entity)) continue;
    checkList(entity, entity.keys);
  }
  for (const rel of boundModel.relationships ?? []) {
    if (rel.association) continue;
    const from = byName.get(rel.source.entity);
    const to = byName.get(rel.destination.entity);
    if (!leaf(from) || !leaf(to)) continue;
    checkList(
        from, rel.source.columns,
        {relationship: rel.name, list: 'from_columns'});
    checkList(
        to, rel.destination.columns,
        {relationship: rel.name, list: 'to_columns'});
  }
  return problems;
}

// The names a graph on `engine` cannot hold in `model`, compared ignoring
// case, each as the end of a sentence about a deployment. A metric named like
// a field of its own entity is left to metricFieldCollisionError.
function graphNameProblems(
    model: SemanticModel, engine: 'bigquery'|'spanner'): string[] {
  const at = `targets ${engine === 'bigquery' ? 'BigQuery' : 'Spanner'}, where`;
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const problems: string[] = [];
  for (const r of model.relationships ?? []) {
    const e = model.entities?.find(e => same(e.name, r.name));
    if (!e) continue;
    problems.push(
        `${at} ${entityWord(model)} '${e.name}' and relationship '${
            r.name}' cannot both name a table: node and edge tables share ` +
        `one set of names, compared ignoring case; rename one.`);
  }
  if (engine === 'spanner') return problems;
  const tables = graphNodeEntities(model).filter(e => e.keys.length > 0);
  const tableNames = new Set(tables.map(e => e.name));
  const entityNames = (model.entities ?? []).map(e => e.name);
  const seenMeasures = new Map<string, string>();
  for (const {metric: m, owner, qualifiedName} of allMetrics(model)) {
    const text = expressionForDialect(m, 'BIGQUERY');
    if (owner && (!tableNames.has(owner.name) || text === undefined)) continue;
    const ownerName = owner?.name ?? m.authoredEntity ?? m.entity;
    for (const e of tables.filter(e => e.name !== ownerName)) {
      const f = e.fields.find(f => same(f.name, m.name));
      if (!f) continue;
      problems.push(
          `${at} metric '${qualifiedName}' cannot share its name with field '${
              e.name}.${f.name}': a measure's name must differ from every ` +
          `property name in the graph, compared ignoring case; rename one.`);
    }
    if (text === undefined) continue;
    const target = owner ? owner.name : (() => {
      const placed = measureEntities(
          text, entityNames, m.authoredEntity ?? m.entity,
          entryQuotedMatch(model.version, expressionDialectFor(m, 'BIGQUERY')));
      return placed.length === 1 ? placed[0] : undefined;
    })();
    if (target === undefined || !tableNames.has(target)) continue;
    const key = m.name.toLowerCase();
    const first = seenMeasures.get(key);
    if (first === undefined) {
      seenMeasures.set(key, qualifiedName);
    } else {
      problems.push(
          `${at} metrics '${first}' and '${qualifiedName}' both become ` +
          `measure '${m.name}': a measure's name must differ from every ` +
          `other property and measure name in the graph, compared ignoring ` +
          `case; rename one.`);
    }
  }
  return problems;
}

// A Spanner graph name: a letter, then letters, digits and underscores, at most
// 128 characters in all.
const SPANNER_GRAPH_NAME = /^[A-Za-z][A-Za-z0-9_]{0,127}$/;

// What Spanner refuses in the graph of `model` that `target` names, each as
// the end of a sentence about a deployment: a name Spanner does not accept,
// and the name of a table of the target database that the graph reads. Names
// compare ignoring case, as Spanner compares them.
function spannerGraphProblems(
    model: SemanticModel, target: SpannerGraphTarget): string[] {
  const graph = target.graphName;
  const database =
      `spanner/${target.project}/${target.instance}/${target.database}`;
  const problems: string[] = [];
  if (!SPANNER_GRAPH_NAME.test(graph)) {
    problems.push(
        `targets Spanner graph '${graph}', but a Spanner graph name starts ` +
        `with a letter, holds only letters, digits and underscores, and is ` +
        `at most 128 characters long; rename the graph in the target.`);
  }
  let elements: GraphElement[];
  try {
    ({elements} = generateSpannerPropertyGraph(model, {graphName: graph}));
  } catch {
    // Push reports why the graph cannot be generated.
    return problems;
  }
  const owner = (e: GraphElement) =>
      `${e.kind === 'node' ? entityWord(model) : 'relationship'} '${
          e.name}'`;
  const lower = graph.toLowerCase();
  const named = elements.find(
      e => databaseOf(e.dataSource) === database &&
          boundTable(e.dataSource, [], '', t => t).toLowerCase() === lower);
  if (named) {
    problems.push(
        `targets Spanner graph '${graph}', which has the name of table '${
            boundTable(named.dataSource, [], '', t => t)}' that ${
            owner(named)} reads; a graph cannot share its name with a table ` +
        `of its database, compared ignoring case. Rename the graph in the ` +
        `target.`);
  }
  return problems;
}

// What a BigQuery graph rejects in the OPTIONS kcmd writes for `model`, each
// as the end of a sentence about a deployment. It reads only the labels and
// properties the generator writes OPTIONS for.
function bigQueryOptionProblems(model: SemanticModel): string[] {
  const problems: string[] = [];
  const check =
      (kind: 'entity'|'relationship'|'field'|'metric', name: string,
       description: string|undefined, synonyms: string[] = [],
       extensions: Array<[string, string]> = [], owner?: string) => {
        // A vanilla model calls an entity a dataset.
        const noun = kind === 'entity' ? entityWord(model) : kind;
        const what = `${noun} '${owner ? `${owner}.` : ''}${name}'`;
        // A field or metric is a property of the graph, and an entity or
        // relationship is a label. Each limit message names that construct.
        const construct =
            kind === 'field' || kind === 'metric' ? 'property' : 'label';
        if (description && description.length > MAX_BIGQUERY_DESCRIPTION) {
          problems.push(
              `the description kcmd writes for ${what} is ${
                  description.length} characters long; a ${construct}'s ` +
              `description holds at most ${MAX_BIGQUERY_DESCRIPTION}.`);
        }
        if (synonyms.length > MAX_BIGQUERY_SYNONYM_COUNT) {
          problems.push(
              `${what} has ${synonyms.length} synonyms; a ${construct} ` +
              `holds at most ${MAX_BIGQUERY_SYNONYM_COUNT}.`);
        }
        const firstByLower = new Map<string, string>();
        for (const s of synonyms) {
          const lower = s.toLowerCase();
          if (!s) problems.push(`${what} has an empty synonym; remove it.`);
          if (s.length > MAX_BIGQUERY_SYNONYM_LENGTH) {
            problems.push(
                `a synonym of ${what} is ${s.length} characters long; a ` +
                `synonym holds at most ${MAX_BIGQUERY_SYNONYM_LENGTH}.`);
          }
          if (lower === name.toLowerCase()) {
            problems.push(
                `${what} has the synonym '${s}', which BigQuery treats as ` +
                `the ${noun}'s own name; remove it.`);
          }
          const first = firstByLower.get(lower);
          if (first === undefined) {
            firstByLower.set(lower, s);
          } else {
            problems.push(
                `${what} has the synonyms '${first}' and '${s}', which ` +
                `BigQuery treats as one; remove one.`);
          }
        }
        for (const [key, value] of extensions) {
          if (value.length <= MAX_BIGQUERY_EXTENSION_VALUE) continue;
          problems.push(
              `the ${key} kcmd writes for ${what}${
                  key === 'examples' ? ', as a JSON array,' : ''} is ${
                  value.length} characters long; a ${
                  construct}'s extension value holds at most ${
                  MAX_BIGQUERY_EXTENSION_VALUE}.`);
        }
      };
  const element =
      (kind: 'entity'|'relationship',
       x: Pick<Entity, 'name'|'description'|'aiContext'>) =>
          check(
              kind, x.name, elementDescription(x.description),
              x.aiContext?.synonyms, aiExtensions(x.aiContext));
  const nodeTables = graphNodeEntities(model).filter(e => e.keys.length > 0);
  const nodeTableNames = new Set(nodeTables.map(e => e.name));
  for (const e of nodeTables) {
    element('entity', e);
    for (const f of e.fields) {
      if (expressionForDialect(f, 'BIGQUERY') === undefined) continue;
      check(
          'field', f.name, elementDescription(f.description),
          f.aiContext?.synonyms, fieldExtensions(f), e.name);
    }
  }
  for (const r of model.relationships ?? []) {
    element('relationship', r);
    for (const f of r.association?.fields ?? []) {
      if (isFieldBound(f) &&
          expressionForDialect(f, 'BIGQUERY') === undefined) {
        continue;
      }
      check(
          'field', f.name, elementDescription(f.description),
          f.aiContext?.synonyms, fieldExtensions(f), r.name);
    }
  }
  for (const {metric: m, owner} of allMetrics(model)) {
    if (owner && (!nodeTableNames.has(owner.name) ||
                  expressionForDialect(m, 'BIGQUERY') === undefined)) {
      continue;
    }
    check(
        'metric', m.name, elementDescription(m.description),
        m.aiContext?.synonyms, aiExtensions(m.aiContext), owner?.name);
  }
  return problems.map(p => `targets BigQuery, where ${p}`);
}

// One message for each property of `model`'s BigQuery graph that calls a
// user-defined function by its dataset and name alone, as in `ds.f(amount)`:
// each field of a node table (see graphNodeEntities), and each of `operands`,
// the operands of the aggregates of each metric that becomes a measure, by
// metric. BigQuery creates such a graph, but every query on it then fails
// with "Function not found: ds.f" (see projectlessFunction). A field that
// reads such a field reports nothing of its own. An entity with no
// primary_key is read too, as bigQueryMeasure reads a metric on one, so its
// message comes with the key check's.
function bigQueryFunctionProblems(
    model: SemanticModel,
    operands: ReadonlyMap<string, string[]>): string[] {
  const problems: string[] = [];
  const add = (what: string, udf: string|undefined) => {
    if (!udf) return;
    problems.push(
        `targets BigQuery, where ${what} calls user-defined function '${
            udf}' without its project; BigQuery creates the graph, but ` +
        `every query on it then fails with "Function not found: ${
            udf}". Name the project, for example \`my-project.${udf}\`.`);
  };
  // A text with no dot calls no such function, and is not read.
  for (const e of graphNodeEntities(model)) {
    for (const f of e.fields) {
      const text = expressionForDialect(f, 'BIGQUERY');
      if (!text?.includes('.')) continue;
      // Read as the generator reads a metric, with the entity's qualifier
      // renamed (see standInQualified).
      add(`field '${e.name}.${f.name}'`,
          projectlessFunction(
              standInQualified(text, e.name).text, 'BIGQUERY'));
    }
  }
  for (const [metric, texts] of operands) {
    add(`metric '${metric}'`,
        texts.filter(t => t.includes('.'))
            .map(t => projectlessFunction(t, 'BIGQUERY'))
            .find(Boolean));
  }
  return problems;
}

// Static, target-independent checks for a model's actions. Returns one message
// per violation. What can be statically wrong once the model has parsed:
//   - a parameter projects from a concept the model does not declare, or a
//     field that concept does not have (the loader kept it and only warned) --
//     each reported as itself, because "fix the concept" and "fix the field"
//     are two different repairs;
//   - a parameter resolved to no scalar type at all, or to something that is
//     not one -- the commonest case being an entity name written as the
//     parameter's `type`, which is the old object-reference spelling;
//   - an executor is missing a coordinate a runtime needs to dispatch it (an
//     empty server/tool, endpoint/method, or service/method) -- the schema
//     accepts empty strings, so this is caught here rather than at parse;
//   - a guard names a constraint the model does not declare;
//   - an `affects` entry names a concept the model does not declare, names
//     fields on a 'delete' (which takes the whole instance), or names a field
//     the concept does not have.
//
// Every `affects` check is a hard error for the reason the guard check is: an
// entry that names nothing real leaves a reader believing the blast radius is
// described when it is not, and a consumer routing on it would route on a
// concept that does not exist.
export function validateActions(
    model: SemanticModel, document: string, fieldsPruned: boolean,
    checkDescriptions: boolean, load: DialectLoad = {},
    spannerSqlActions?: ReadonlySet<string>): string[] {
  const errors: string[] = [];
  const actions = model.actions ?? [];
  if (!actions.length) return errors;
  errors.push(...duplicateEntryIdErrors(
      'action', actions.map(a => a.name),
      name => actionEntryId(model.name, name), model.name, document));
  const constraintNames = new Set((model.constraints ?? []).map(c => c.name));
  // Built when an `affects` entry or a projected parameter will actually read
  // it, and through `ifResolvable` because declaredConcepts resolves
  // inheritance.
  //
  // `fieldsPruned` stands the whole lookup down, which is what a profile push
  // needs: pruning removes unbound and unavailable fields, so the field a
  // parameter projects from may be gone from the model in hand even though the
  // author's document names one that exists. A parameter needs only
  // the logical definition and the loader already copied it down, so nothing
  // about the push depends on resolving the reference a second time here.
  // A `type` naming something that is not a scalar counts too, and it is the
  // case that most needs the lookup: the message worth printing is "that is an
  // entity, project the field you meant", and only the concept table can tell
  // an entity from a typo. Leaving it out meant the one model making exactly
  // this mistake -- the migration from an entity-reference parameter, with no
  // `affects` and nothing yet projected -- got the generic "not a scalar
  // datatype" instead of the instruction.
  const needsConcepts = actions.some(
      a => a.affects?.length ||
          a.parameters.some(
              p => p.concept !== undefined ||
                  (p.type &&
                   !(DATA_TYPES as readonly string[]).includes(p.type))));
  const concepts = !fieldsPruned && needsConcepts ?
      ifResolvable(() => declaredConcepts(model)) :
      undefined;
  // A deployment that applies a profile refuses a sql executor in the model
  // file, and reads the profile's own statements in its tables' dialect.
  const hasSql = actions.some(a => a.executor?.kind === 'sql');
  const dialects = hasSql ? modelStatementDialects(model, load) : [];
  const stores: Array<'bigquery'|'spanner'> = hasSql ? actionStores(model) : [];
  for (const action of actions) {
    const where =
        `action '${action.name}' in model '${model.name}' (${document})`;
    // Two parameters are confusable when a caller cannot tell from their types
    // which is which, so this keys on the datatype the caller actually sees in
    // the tool schema. Projecting the SAME field is the stronger case of that
    // -- two Account.accountId parameters are not merely both integers, they
    // denote the same kind of thing -- but it needs no key of its own: a
    // projected parameter takes the field's type, so a same-field pair is
    // already a same-type pair. The projection only picks the wording below.
    const byIdentity = new Map<string, ActionParameter[]>();
    for (const param of action.parameters) {
      errors.push(...parameterTypeErrors(param, where, concepts));
      if (param.required === true && param.default !== undefined) {
        errors.push(
            `${where} has parameter '${param.name}' with both ` +
            `'required: true' and a 'default'; a parameter with a default is ` +
            `optional.`);
      }
      // Every parameter is a scalar now, so every default is checkable --
      // including one on a parameter whose definition came from a field.
      if (param.default !== undefined && param.default !== null &&
          param.type !== undefined) {
        const declaringEntity = param.concept && param.field ?
            declaringEntityOf(model, param.concept, param.field) :
            undefined;
        const spannerSql =
            (action.executor?.kind === 'sql' && stores.includes('spanner')) ||
            !!spannerSqlActions?.has(action.name);
        const bound =
            bindScalar(param, param.default, {declaringEntity, spannerSql});
        if ('error' in bound) {
          errors.push(`${where} has parameter '${param.name}' whose default '${
              param.default}' is invalid: ${bound.error}`);
        } else if (action.executor?.kind === 'sql') {
          for (const store of stores) {
            const storeErr = storeDefaultError(param, store, declaringEntity);
            if (storeErr) {
              errors.push(
                  `${where} has parameter '${param.name}' whose default '${
                      param.default}' is invalid: ${storeErr}`);
            }
          }
        }
      }
      const identity = param.type ?? '';
      if (identity === '') continue;
      const list = byIdentity.get(identity) ?? [];
      list.push(param);
      byIdentity.set(identity, list);
    }
    if (checkDescriptions) {
      for (const [identity, params] of byIdentity) {
        if (params.length <= 1) continue;
        // A description has to be the parameter's OWN to separate it from its
        // twin. Two parameters projected from one field come out of the loader
        // carrying that field's wording verbatim, so both are described and
        // neither is distinguished -- an identical description is worth no
        // more here than a missing one.
        const shares = new Map<string, number>();
        for (const p of params) {
          const said = p.description?.trim() ?? '';
          shares.set(said, (shares.get(said) ?? 0) + 1);
        }
        const indistinct = params.filter(
            p => shares.get(p.description?.trim() ?? '')! > 1 ||
                !p.description?.trim());
        if (indistinct.length > 0) {
          const names = indistinct.map(p => `'${p.name}'`);
          // Name the projection only when every one of them came from the one
          // field AND that field is what more than one parameter came from.
          // A mixed bucket has nothing in common but the datatype. So does a
          // bucket holding a single projection beside a described parameter of
          // the same type: the projection is indistinct, but blaming
          // "multiple parameters projected from Account.accountId" names a
          // duplication that is not there, and sends the author looking for a
          // second projection to delete.
          const pairOf = (p: ActionParameter) =>
              p.concept !== undefined ? `${p.concept}.${p.field}` : '';
          const projections = new Set(indistinct.map(pairOf));
          const only = projections.size === 1 ? [...projections][0] : '';
          const from =
              only !== '' && params.filter(p => pairOf(p) === only).length > 1 ?
              only :
              '';
          const shared = from !== '' ?
              `multiple parameters projected from '${from}'` :
              `multiple parameters of type '${identity}'`;
          const one = names.length === 1;
          errors.push(`${where} has ${shared}, so ${
              one ? `parameter ${names[0]}` :
                    `parameters ${names.slice(0, -1).join(', ')} and ${
                        names[names.length - 1]}`} must ${
              one ? 'have' : 'each have'} a 'description' of ${
              one ? 'its' :
                    'their'} own to distinguish ${one ? 'it' : 'them'}.`);
        }
      }
    }
    // No executor is not an error: it is an action no binding performs here,
    // which the availability pass reports rather than the validator.
    const executor = action.executor;
    if (executor !== undefined) {
      for (const missing of missingExecutorFields(executor)) {
        errors.push(`${where} has an ${executor.kind} executor whose '${
            missing}' is missing or blank.`);
      }
    }
    // An unresolved guard leaves the author believing the write is checked when
    // nothing checks it, so it fails the push rather than warning. Constraint
    // names are model-scoped and the loader rejects duplicates, so a name
    // either resolves here or names nothing at all.
    for (const guard of action.guards ?? []) {
      if (!constraintNames.has(guard)) {
        errors.push(`${where} is guarded by '${guard}', but model '${
            model.name}' declares no constraint of that name.`);
      }
    }
    errors.push(...affectedConceptErrors(action, where, concepts));
    errors.push(...sqlExecutorErrors(action, where, dialects));
    // BigQuery and Spanner match parameter names without regard to case, so
    // they read two declared names that differ only in case as one. With no
    // dialect known, each deployment's check reports these.
    if (executor?.kind === 'sql') {
      const declared = action.parameters.map(p => p.name);
      declared.forEach((second, i) => {
        for (const first of declared.slice(0, i)) {
          if (!dialects.some(
                  d => boundParameter(second, [first], d) === first)) {
            continue;
          }
          errors.push(
              `${where} declares parameters '${first}' and '${second}', ` +
              `which BigQuery and Spanner read as one name. Rename one.`);
        }
      });
    }
  }
  return errors;
}

// The distinct SQL target stores declared on `model`. Scoped intentionally to
// declared deployments (matching `runtime/store.ts`): catalog-only models have
// no runtime store and profiles may rebind their sources before deployment.
function actionStores(model: SemanticModel): Array<'bigquery'|'spanner'> {
  const {bigQuery, spanner} = googleDeploymentTargets(model);
  return [
    ...(bigQuery.length ? ['bigquery' as const] : []),
    ...(spanner.length ? ['spanner' as const] : []),
  ];
}

// Resolves the entity that declares `fieldName` along `entityName`'s `extends`
// chain, preferring the highest ancestor so advice names the supertype instead
// of a subtype (which may not redeclare an inherited field's `datatype`).
function declaringEntityOf(
    model: SemanticModel, entityName: string, fieldName: string): string {
  const byName = new Map((model.entities ?? []).map(e => [e.name, e]));
  const seen = new Set<string>();
  const find = (name: string): string|undefined => {
    if (seen.has(name)) return undefined;
    seen.add(name);
    const entity = byName.get(name);
    if (!entity) return undefined;
    for (const parent of entity.extends ?? []) {
      const ancestor = find(parent);
      if (ancestor) return ancestor;
    }
    return entity.fields.some(f => f.name === fieldName) ? name : undefined;
  };
  return find(entityName) ?? entityName;
}

// The dialect the statements of `model` are read in: that of its tables, or
// else ALLOYDB for a model with an AlloyDB target. Null when neither gives
// one: when no lookup read the tables' dialect, as in pull, and when the
// model file binds no table.
function statementsDialect(model: SemanticModel): string|null {
  return sourcesDialect(model) ??
      (alloyDbTargets(model).targets.length ? 'ALLOYDB' : null);
}

// The dialects the statements written in the model file of `model` are read
// in: statementsDialect's, when it gives one. A model file that binds no
// table runs its statements through its named profiles, so they are then
// read in the dialect each profile gives (see profileDialect). Empty when no
// dialect is known, as when no lookup read the tables' dialect, as in pull.
function modelStatementDialects(
    model: SemanticModel, load: DialectLoad): string[] {
  const own = statementsDialect(model);
  if (own) return [own];
  if (sourcesDialect(model) !== undefined) return [];
  return [...new Set((model.profiles ?? []).flatMap(spec => {
    const dialect = profileDialect(model, spec, load);
    return dialect ? [dialect] : [];
  }))];
}

// The dialect the statements of profile `spec` of `model` are read in:
// statementsDialect's, with the profile's tables, looked up as `load` gives
// them, and the deployments that use the profile. Null when that gives none
// or the profile does not apply, which localChecks reports. Only the
// profile's tables matter, so the model's actions, which a profile may not
// apply to, are left out.
function profileDialect(
    model: SemanticModel, spec: ProfileSpec, load: DialectLoad): string|null {
  const resolved = resolveModelDeployments(model);
  const names = 'error' in resolved ?
      [] :
      resolved.deployments.filter(d => d.profile === spec.name)
          .map(d => d.name);
  try {
    const bound = applyProfile({...model, actions: []}, spec, {load});
    return statementsDialect({
      ...bound,
      deployments:
          (model.deployments ?? []).filter(d => names.includes(d.name)),
    });
  } catch (err) {
    if (!(err instanceof SemanticModelError)) throw err;
    return null;
  }
}

// The errors in a SQL executor's statements. Nothing here for the other three
// executor kinds: they name a system that performs the write, so the model has
// no text to check.
//
// A SQL executor contains the write, which is what makes its blast radius
// checkable and its guards enforceable. The same property makes it the one
// executor kind that could smuggle an unreviewed write into a governed model, so
// the shape is pinned rather than trusted:
//
//   - One DML verb per statement. A statement that reads is a query, and a
//     statement that reshapes the schema is not an action.
//   - No statement separator. Each statement is executed on its own, so a
//     semicolon means the author expected a second statement to run and it
//     silently would not.
//   - Every `@parameter` is declared. This is the load-bearing one: it is what
//     lets the runtime BIND every value instead of interpolating it, so no
//     argument can reach the store as SQL.
//
// The statements are read in each of `dialects`, the databases they run on,
// and each error any of them gives is reported. With no dialect, the
// statements' dialect is not known, as when no lookup read the dialect of the
// model's tables. A statement is then refused when every dialect in
// SQL_CODE_DIALECTS refuses it: for each rule they all find it breaks, in the
// first one's words, or else for what the first one finds. A check that knows
// the dialect reports the others.
function sqlExecutorErrors(
    action: Action, where: string, dialects: readonly string[]): string[] {
  if (action.executor?.kind !== 'sql') return [];
  const declared = action.parameters.map(p => p.name);
  return action.executor.sql.statements.flatMap((stmt, i) => {
    const at = `${where} has a sql executor whose statement ${i + 1}`;
    if (dialects.length) {
      return [...new Set(dialects.flatMap(
          d => statementErrors(action, at, stmt, declared, d)
                   .map(([, error]) => error)))];
    }
    const readings = SQL_CODE_DIALECTS.map(
        d => statementErrors(action, at, stmt, declared, d));
    if (readings.some(r => !r.length)) return [];
    const [first, ...rest] = readings;
    const shared = first.filter(
        ([rule]) => rest.every(r => r.some(([other]) => other === rule)));
    return (shared.length ? shared : first).map(([, error]) => error);
  });
}

// The errors in the statement `stmt` of `action`, at `at`, read in `dialect`,
// each with the rule it breaks: 'blank', 'verb', ';', or the parameter it
// binds.
function statementErrors(
    action: Action, at: string, stmt: string, declared: string[],
    dialect?: string): Array<[string, string]> {
  const text = stmt.trim();
  if (!text) return [['blank', `${at} is blank.`]];
  const errors: Array<[string, string]> = [];
  // The same reader the runtime uses, deliberately: what a model may
  // PUBLISH and what the runtime will EXECUTE have to agree about where a
  // statement's verb is. A naive first-word read disagreed -- the runtime
  // ran `-- why\nUPDATE ...` and a CTE ahead of the verb, both covered by
  // tests, while this rejected them at push time, so the library accepted an
  // authored executor `kcmd` refused. Sharing the scanner does not widen
  // what may be published: it can return MERGE, which SQL_EXECUTOR_VERBS
  // does not list, so a MERGE is still refused here.
  const verb = leadingDmlVerb(text, dialect);
  if (!(SQL_EXECUTOR_VERBS as readonly string[]).includes(verb)) {
    // Name what the author wrote, not merely that nothing was found. The
    // scanner reads DML verbs only, so a SELECT executor -- the likeliest
    // mistake here -- comes back empty, and 'has no readable DML verb' would
    // describe a query the author can see perfectly well. When the statement
    // does not plainly open with a word, the first token is a comment marker
    // and names nothing, so report the absence instead.
    const first = text.split(/\s/, 1)[0].toUpperCase();
    const wrote = verb || (/^[A-Z_][A-Z0-9_]*$/.test(first) ? first : '');
    errors.push(['verb',
      `${at} ${
          wrote ? `starts with '${wrote}'` :
                  'has no readable DML verb'}, but a statement must be ` +
          `one of ${SQL_EXECUTOR_VERBS.join(', ')}.`]);
  }
  if (text.slice(0, -1).includes(';')) {
    errors.push([';',
      `${at} contains ';'. Each statement runs on its own, so write ` +
          `one statement per list entry.`]);
  }
  for (const name of referencedParameters(text, dialect)) {
    if (!boundParameter(name, declared, dialect)) {
      errors.push([`@${name}`,
        `${at} binds '@${name}', but action '${action.name}' ` +
            `declares no parameter of that name.`]);
    }
  }
  return errors;
}

// The errors for each `sql` executor statement that YAML reads differently
// from how it is written, in the model file `text` of `base` and in each of
// its profile files:
//   1. An unquoted statement with a comment on the same line. YAML ends an
//      unquoted value at ` #`, so the statement it reads is shorter than the
//      one written.
//   2. An unquoted statement followed, after any blank lines, by a comment
//      line: in a block list one indented past the list's '-', in a block
//      mapping one indented past its keys, and in a flow list any before the
//      next ',' or ']'. YAML ends the statement there too.
//   3. A statement in which a SQL comment, as YAML reads the statement, runs
//      on into text from a later line. YAML joins the lines of every style
//      but '|', so a comment there also covers the lines after it.
export function yamlChangedStatementErrors(
    base: LoadedModel, text: string, profileDocs: ProfileFiles,
    load: DialectLoad): string[] {
  const {document} = base;
  // The model with the profiles of its profile files, whose tables give the
  // dialects of the statements.
  const withFiles = withProfileFiles(base, profileDocs);
  const model = 'errors' in withFiles ? base.model : withFiles.model;
  // What to do with `what` when it belongs to the statement and when it is a
  // YAML comment, where `holder` holds the statement. A flow list has no '-'
  // column and cannot hold a block scalar.
  const advice = (what: string, holder?: Holder) =>
      holder?.kind === 'flow list' ?
      `If ${what} is part of the statement, write the statements as a block ` +
          `list, with this one as a block scalar with '|'. If it is a YAML ` +
          `comment, move it after the ',' or ']' that follows the statement.` :
      `If ${what} is part of the statement, write it as a block scalar with ` +
          `'|'. If it is a YAML comment, move it to the ${
              holder?.kind === 'block mapping' ? `column of '${holder.key}'` :
                                                 "'-' column"}.`;
  const errors: string[] = [];
  // The model file holds the inline bindings and goes by its document name,
  // as in the other action messages.
  for (const file of [
         {name: DEFAULT_PROFILE, text, fileName: document},
         ...profileDocs(document),
       ]) {
    const dialects = statementDialects(model, file.name, load);
    const statements = writtenStatements(file.text);
    const markers = joinedLineMarkers(statements, file.text, dialects);
    for (const written of statements) {
      const {action, index, statement, anchor, holder} = written;
      // An alias names its anchor, which is where the author edits.
      const at = `action '${action}' in model '${model.name}' (${
          file.fileName}) has a sql executor whose statement ${index + 1}${
          anchor ? `, written at '&${anchor}',` : ''}`;
      const flow = holder?.kind === 'flow list';
      const cut = commentCut(file.text, written);
      const marker = markers.get(statement);
      if (cut === 'same line') {
        errors.push(
            `${at} has a comment on the same line, so YAML reads the ` +
            `statement as '${statement.value}'. ${
                advice("the text after ' #'", holder)}`);
      } else if (cut === 'line under') {
        errors.push(
            `${at} is followed by a comment line ${
                flow ? `before the next ',' or ']'` : 'indented under it'}, ` +
            `so YAML reads the statement as '${statement.value}'. ${
                advice('the comment line', holder)}`);
      } else if (marker) {
        errors.push(
            `${at} has '${marker}' on a line YAML joins to the next one, so ` +
            `a SQL comment it starts would also cover the lines after it. ${
                flow ? 'Write the statements as a block list, with this one ' +
                        "as a block scalar with '|'" :
                       "Write it as a block scalar with '|'"}, which keeps ` +
            `its line breaks.`);
      }
    }
  }
  return errors;
}

// Where a YAML comment ends the plain statement `written` of `text`: on its
// line, or on a line under it, past blank lines, that is indented past its
// holder's '-' or keys or is anywhere in a flow list. Undefined when no
// comment ends it.
function commentCut(text: string, {statement, holder}: WrittenStatement):
    'same line'|'line under'|undefined {
  if (statement.type !== 'PLAIN') return undefined;
  const after = text.slice(statement.range![1]);
  if (/^[ \t]+#/.test(after)) return 'same line';
  // YAML counts only spaces as indent.
  const indent = /^(?:[ \t]*\r?\n)+( *)[ \t]*#/.exec(after)?.[1].length ?? -1;
  return holder && indent > (holder.kind === 'flow list' ? -1 : holder.column) ?
      'line under' :
      undefined;
}

// The statements of `text`, a model or profile file that `edits` made from
// `before`, that a comment ends. A statement that a comment ended in `before`
// and that no edit touched is left out, since its text is the local file's.
// Each edit replaces the text from one offset to another of `before`. An
// alias and its anchor share one statement.
export function cutStatements(
    text: string, before: string,
    edits: ReadonlyArray<readonly [number, number, string]>): yaml.Scalar[] {
  // Where each such statement of `before` is in `text`.
  const kept = new Set(
      writtenStatements(before)
          .filter(s => commentCut(before, s))
          .flatMap(({statement}) => {
            const [a, b] = statement.range!;
            if (edits.some(([p, q]) => p < b && q > a)) return [];
            return [movedOffset(edits, a)];
          }));
  return [...new Set(
      writtenStatements(text)
          .filter(s => commentCut(text, s) && !kept.has(s.statement.range![0]))
          .map(s => s.statement))];
}

// The collection a statement is written in: a block list with the column of
// its '-', a block mapping with the column of its keys and what the
// statement's key line holds from that column to the key's end, or a flow
// list.
type Holder = {kind: 'block list'; column: number}|
    {kind: 'block mapping'; column: number; key: string}|{kind: 'flow list'};

// One `sql` executor statement in a model or profile file.
interface WrittenStatement {
  action: string;
  // 0-based position in the executor's `statements` list.
  index: number;
  statement: yaml.Scalar;
  // The name of the anchor the list item is an alias of.
  anchor?: string;
  // Where `statement` is written, which for an alias is where its anchor is.
  // Undefined anywhere else, such as in a flow mapping.
  holder?: Holder;
}

// Each `sql` executor statement in the model or profile file `text`. A model
// file lists actions under each model, and a profile file at its top level.
// Empty for text with a YAML error, which the load reports.
function writtenStatements(text: string): WrittenStatement[] {
  const doc = yaml.parseDocument(text, {...YAML_OPTIONS, keepSourceTokens: true});
  if (doc.errors.length) return [];
  const resolved = (n: unknown) => yaml.isAlias(n) ? n.resolve(doc) : n;
  // The node at `path` under `n`, following aliases.
  const nodeAt = (n: unknown, ...path: string[]) =>
      resolved(path.reduce((at: unknown, key) => {
        const map = resolved(at);
        return yaml.isMap(map) ? map.get(key, true) : undefined;
      }, n));
  // The items of the list at `path` under `n`.
  const listAt = (n: unknown, ...path: string[]) => {
    const seq = nodeAt(n, ...path);
    return yaml.isSeq(seq) ? seq.items : [];
  };
  const actions = listAt(doc.contents, 'actions');
  // The collection that holds each node. A block collection's column is its
  // indent as the yaml library reads it, which an anchor or tag on its first
  // item does not move.
  const holders = new Map<unknown, Holder>();
  const column = (node: yaml.YAMLMap|yaml.YAMLSeq) =>
      (node.srcToken as yaml.CST.BlockMap|yaml.CST.BlockSequence).indent;
  yaml.visit(doc, {
    Seq(_, seq) {
      const holder: Holder = seq.flow ? {kind: 'flow list'} :
                                        {kind: 'block list', column: column(seq)};
      for (const item of seq.items) holders.set(item, holder);
    },
    Map(_, map) {
      if (map.flow) return;
      for (const pair of map.items) {
        // What the key's line holds from that column to the key's end, with
        // the key's anchor or tag.
        const key = yaml.isNode(pair.key) ? pair.key.range! : undefined;
        holders.set(pair.value, {
          kind: 'block mapping',
          column: column(map),
          key: key ? text.slice(
                         text.lastIndexOf('\n', key[0] - 1) + 1 + column(map),
                         key[1]) :
                     '',
        });
      }
    },
  });
  return actions.flatMap(action => {
    const statements = nodeAt(action, 'executor', 'sql', 'statements');
    if (!yaml.isSeq(statements)) return [];
    const name = nodeAt(action, 'name');
    return statements.items.flatMap((item, index) => {
      const statement = resolved(item);
      return yaml.isScalar(statement) ? [{
        action: yaml.isScalar(name) ? String(name.value) : '',
        index,
        statement,
        anchor: yaml.isAlias(item) ? item.source : undefined,
        holder: holders.get(statement),
      }] : [];
    });
  });
}

// The dialects in which the statements of binding profile `profile` of
// `model` run, as validateActions reads them: for the model file, those
// modelStatementDialects gives with the deployments that use the model file's
// own bindings, and for a profile file, the one profileDialect gives. `model`
// holds the profiles its profile files declare, and `load` is what the caller
// read of each table's dialect.
function statementDialects(
    model: SemanticModel, profile: string, load: DialectLoad): string[] {
  if (profile === DEFAULT_PROFILE) {
    const resolved = resolveModelDeployments(model);
    const own = 'error' in resolved ?
        [] :
        resolved.deployments.filter(d => d.profile === DEFAULT_PROFILE);
    const deployments = (model.deployments ?? [])
                            .filter(d => own.some(r => r.name === d.name));
    return modelStatementDialects({...model, deployments}, load);
  }
  const spec = (model.profiles ?? []).find(p => p.name === profile);
  const dialect = spec && profileDialect(model, spec, load);
  return dialect ? [dialect] : [];
}

// For each of `statements` in the model or profile file `text`, the first SQL
// comment marker that one of `dialects` reads in the statement YAML reads,
// when the comment it starts runs on into text from a later line of the
// statement. A statement with no such marker is left out. A marker counts
// anywhere in the statement, inside a string or a quoted name too, and a
// comment runs to the next line break of the statement. `--` and `/*` are
// markers in every dialect, and `#` in each one where hashStartsComment says
// it starts a comment. With no dialect, `#` is not a marker. The yaml library
// decides which lines it joins: each line with text of a statement, except
// the last line of a plain or quoted one, gets a character at its end that
// neither `text` nor any statement holds, and the text is parsed again. A
// comment runs on into a later line when one of those characters inside it
// is followed by more of the comment.
function joinedLineMarkers(statements: WrittenStatement[], text: string,
                           dialects: string[]): Map<yaml.Scalar, string> {
  const marker = dialects.some(d => hashStartsComment(d)) ?
      /--|\/\*|#/ :
      /--|\/\*/;
  // A '|' block keeps every line break, so a comment in it covers no later
  // line.
  const checked = statements.map(
      ({statement}) => statement.type !== 'BLOCK_LITERAL' &&
          marker.test(String(statement.value)));
  // Empty when the text and the statements hold every private-use character,
  // which leaves each statement accepted.
  const end = unusedPrivateUseCharacter(
      text + statements.map(s => String(s.statement.value)).join(''));
  const inserts: number[] = [];
  statements.forEach(({statement}, i) => {
    if (!checked[i]) return;
    const [start, stop] = statement.range!;
    // A '>' block's text starts on the line after its header.
    for (let from = statement.type === 'BLOCK_FOLDED' ?
             text.indexOf('\n', start) + 1 :
             start,
             to = text.indexOf('\n', from);
         to >= 0 && to < stop; from = to + 1, to = text.indexOf('\n', from)) {
      const line = text.slice(from, to).replace(/\r$/, '');
      // The character goes after the line's last character other than a space
      // or tab. In a double-quoted statement, an odd number of backslashes
      // there escapes the blank after them, or the line break when no blank
      // follows, so it goes before the last backslash. A line with no text
      // gets none, since one there would change how YAML reads the line.
      const body = line.slice(0, /[ \t]*$/.exec(line)!.index);
      const escaped = statement.type === 'QUOTE_DOUBLE' &&
          /\\*$/.exec(body)![0].length % 2 === 1;
      const at = body.length - (escaped ? 1 : 0);
      if (/[^ \t]/.test(line.slice(0, at))) inserts.push(from + at);
    }
  });
  const joined = new Map<yaml.Scalar, string>();
  if (!inserts.length) return joined;
  let changed = '';
  let copied = 0;
  for (const at of inserts.sort((a, b) => a - b)) {
    changed += text.slice(copied, at) + end;
    copied = at;
  }
  changed += text.slice(copied);
  // The changed text holds the same statements in the same order.
  const reread = writtenStatements(changed);
  statements.forEach(({statement}, i) => {
    if (!checked[i]) return;
    // The statement as YAML reads it, and where each line but its last ends
    // in it.
    let value = '';
    const ends: number[] = [];
    for (const c of String(reread[i]?.statement.value ?? '')) {
      if (c === end) ends.push(value.length);
      else value += c;
    }
    let lineStart = 0;
    for (const line of value.split('\n')) {
      const found = marker.exec(line);
      if (found) {
        const from = lineStart + found.index;
        const after = from + found[0].length;
        const lineEnd = lineStart + line.length;
        if (ends.some(e => e > from &&
                          /[^ \t]/.test(value.slice(Math.max(e, after), lineEnd)))) {
          joined.set(statement, found[0]);
          return;
        }
      }
      lineStart += line.length + 1;
    }
  });
  return joined;
}

// The first private-use character, from U+E000 upward, that `text` does not
// hold, or '' when it holds every one.
function unusedPrivateUseCharacter(text: string): string {
  const held = new Set(text);
  for (const [first, last] of
           [[0xe000, 0xf8ff], [0xf0000, 0xffffd], [0x100000, 0x10fffd]]) {
    for (let point = first; point <= last; point++) {
      const character = String.fromCodePoint(point);
      if (!held.has(character)) return character;
    }
  }
  return '';
}

// The errors in one action's `affects`. Split out because the checks chain: a
// concept that does not resolve makes every later check about it meaningless,
// so an entry that fails one of those says nothing more. Undeclared fields do
// not chain -- each is an independent fact about a concept that did resolve --
// so an entry reports all of them.
//
// An absent `concepts` says the model reaching this point is a profile's view
// of the author's model, not the author's model. Everything that reads the
// ontology stands down there, because pruneUnavailable drops the fields a
// profile leaves unbound, and the metrics that read them. An entry naming a
// dropped field is the profile's doing rather than the author's, and failing
// the deploy over it would fail it for no reason. An action reaches no graph in any case. What is left is the one
// check that reads only the entry itself.
function affectedConceptErrors(
    action: Action, where: string,
    concepts: Map<string, DeclaredConcept>|undefined): string[] {
  const errors: string[] = [];
  for (const affected of action.affects ?? []) {
    // A `delete` takes the whole instance, so naming fields alongside one is
    // self-contradictory whatever the ontology says.
    if (affected.fields !== undefined && affected.operation === 'delete') {
      errors.push(
          `${where} affects '${affected.concept}' with operation 'delete' ` +
          `and also names fields. A 'delete' takes the whole instance; drop ` +
          `the fields.`);
      continue;
    }
    if (!concepts) continue;

    const concept = concepts.get(affected.concept);
    if (!concept) {
      errors.push(
          `${where} affects '${affected.concept}', which is neither an ` +
          `entity nor a relationship this model declares.`);
      continue;
    }
    for (const field of affected.fields ?? []) {
      if (!concept.fields.has(field)) {
        errors.push(`${where} affects '${affected.concept}.${field}', but ${
            concept.kind} '${affected.concept}' declares no field '${field}'.`);
      }
    }
  }
  return errors;
}

// What a `concept` may name, and the fields it has. Shared with the loader --
// which resolves a projected parameter against exactly this -- so the two can
// never disagree about whether `Order` exists or what it declares.
const declaredConcepts = declaredConceptFields;


// Why a parameter has no usable scalar type, or nothing when it has one.
//
// Each shape of the mistake gets its own message, because each has its own
// repair. Telling an author who misspelled a field that the concept is
// unknown, or telling one who wrote `type: Account` that `Account` is not a
// datatype, sends them to the wrong line.
//
// The projection is checked only when the ontology is in hand: `concepts` is
// absent for a profile's pruned view, where a concept the author named may
// legitimately be gone (see affectedConceptErrors). The type check below
// survives that, because the loader resolved the type before any pruning ran.
function parameterTypeErrors(
    param: ActionParameter, where: string,
    concepts: Map<string, DeclaredConcept>|undefined): string[] {
  const errors: string[] = [];
  if (param.concept !== undefined && concepts) {
    const concept = concepts.get(param.concept);
    if (!concept) {
      errors.push(
          `${where} has parameter '${param.name}' projected from '${
              param.concept}', which is neither an entity nor a ` +
          `relationship this model declares.`);
    } else if (!concept.fields.has(param.field ?? '')) {
      errors.push(`${where} has parameter '${
          param.name}' projected from field '${param.field}', which ${
          concept.kind} '${param.concept}' does not declare.`);
    }
  }
  if (param.type === undefined) {
    // A projection this pass could not resolve at all says nothing about the
    // field. `concepts` is undefined when the concept table would not build --
    // a dangling `extends`, which is reported on its own line -- and the
    // loader then drops `extends` model-wide, so a parameter projecting from
    // an INHERITED field arrives here typeless for a reason that has nothing
    // to do with the field. Blaming it would send the author to a field that
    // is correctly typed, and away from the `extends` that is the actual
    // fault.
    if (param.concept !== undefined && !concepts) return errors;
    // A projection that failed above already says why there is no type; a
    // second line repeating it would only add noise.
    if (!errors.length) {
      errors.push(
          param.concept !== undefined ?
              // The projection resolved -- the field is simply untyped. Saying
              // "state a type, or project one from a field" here would advise
              // the author to do what they already did, and send them looking
              // at the action instead of at the field that is missing one.
              `${where} has parameter '${param.name}' projected from field '${
                  param.concept}.${param.field}', which declares no ` +
                  `datatype. Give that field a scalar 'datatype' (${
                      CANONICAL_DATA_TYPES.join('/')}) and the parameter takes it.` :
              `${where} has parameter '${param.name}' with no type. A ` +
                  `parameter states a scalar 'type' (${
                      DATA_TYPES.join('/')}), or projects one from a field ` +
                  `with 'concept' and 'field'.`);
    }
    return errors;
  }
  if ((DATA_TYPES as readonly string[]).includes(param.type)) return errors;
  const named = concepts?.get(param.type);
  errors.push(
      named ? `${where} has parameter '${param.name}' typed '${
                  param.type}', which is ${
                  named.kind === 'entity' ? 'an entity' : 'a relationship'} ` +
              `rather than a scalar datatype. A parameter carries a value, ` +
              `so take one from ${param.type} by projecting it: ` +
              `{concept: ${param.type}, field: <field>}.` :
              `${where} has parameter '${param.name}' typed '${
                  param.type}', which is not a scalar datatype (${
                  DATA_TYPES.join('/')}).`);
  return errors;
}


// Static, target-independent checks for a model's constraints.
//
// A constraint states its rule as a `judgment`, and every constraint must state
// one: a constraint with no body states no rule at all. (A document that states
// the removed `expression` body never gets this far -- rejectExpressionBody in
// loader.ts fails the parse and says where the rule goes instead.)
//
// A judgment gets two checks, in judgedConstraintErrors: it must say what a
// violation does, and every `<Entity>.<field>` token naming a KNOWN entity must
// name a field that entity declares. The second catches a typo that would
// otherwise surface only inside an agent's rejected action -- a rule is as easy
// to misspell in a sentence as anywhere else, and a judge handed `Order.totl`
// is being asked about a column that does not exist.
//
// Everything else is left alone. So a leading qualifier that is not a known
// entity is not guessed at here: a relationship-qualified name like
// `OrderedAs.quantity`, a metric reference, an ordinary English word that
// happens to contain a dot. A valid constraint must never be falsely rejected.
//
// Keeping that promise takes care, because the model reaching this function is
// not the document the author wrote. Its field lists have moved twice:
//   - Inheritance is still AS DECLARED. `extends` is flattened by the graph
//     legs, which run after this gate, so a subtype's `fields` here omit every
//     field it inherits. Looking the field up among the names it declares or
//     inherits (see resolvableFieldNames) fixes that.
//   - A profile push has already pruned unbound fields (`fieldsPruned`). The
//     author's field is gone from the model, and the names do not bring it
//     back, so the field check stands down. A constraint reaches no graph in
//     any case, and failing a push over a field this profile does not bind
//     would refuse a deploy for no reason.
function validateConstraints(
    model: SemanticModel, document: string, fieldsPruned: boolean): string[] {
  const errors: string[] = [];
  const constraints = model.constraints ?? [];
  if (!constraints.length) return errors;
  errors.push(...duplicateEntryIdErrors(
      'constraint', constraints.map(c => c.name),
      name => constraintEntryId(model.name, name), model.name, document));
  const fieldsByEntity = fieldsPruned ? undefined : resolvableFieldNames(model);
  // Names the model declares that are not fields of any one entity, which a
  // token's tail may legitimately carry, plus each entity-scoped metric as
  // `<entity>.<metric>`, which a whole token may carry. See unknownFieldRefs.
  const nonFieldNames = new Set([
    ...(model.relationships ?? []).map(r => r.name),
    ...allMetrics(model).map(m => m.qualifiedName),
  ]);

  for (const c of constraints) {
    const where =
        `constraint '${c.name}' in model '${model.name}' (${document})`;
    if (c.judgment === undefined) {
      errors.push(
          `${where} declares no judgment. A constraint states its rule in ` +
          `words, under 'judgment', and says what a violation does, under ` +
          `'on_violation'.`);
      continue;
    }
    errors.push(
        ...judgedConstraintErrors(c, where, fieldsByEntity, nonFieldNames));
  }
  return errors;
}

// Rejects two actions or two constraints in one model that map to the same
// Knowledge Catalog entry ID so push never drops an entry silently.
function duplicateEntryIdErrors(
    kind: 'action'|'constraint', names: readonly string[],
    idOfName: (name: string) => string, modelName: string,
    document: string): string[] {
  const errors: string[] = [];
  const seen = new Map<string, string>();
  for (const name of names) {
    const id = idOfName(name);
    const first = seen.get(id);
    if (first !== undefined) {
      errors.push(
          `${kind} '${name}' in model '${modelName}' (${document}) maps to ` +
          `the same Knowledge Catalog entry ID '${id}' as ${kind} '${first}'. ` +
          `Rename one.`);
      continue;
    }
    seen.set(id, name);
  }
  return errors;
}

// What a constraint must satisfy, beyond stating a body at all.
//
// It must say what a violation does. Any of the three words is allowed,
// `reject` included, but silence is not: an unmarked constraint rejects, and
// inheriting the harshest consequence by omission is the one outcome an author
// is least likely to have meant. Nothing here reads the prose to check the word
// against it -- the prose is prose, and a check that asked a model whether a
// sentence means refusal would be no guardrail at all.
//
// The other check resolves the `Entity.field` tokens the prose mentions, which
// is the whole of the static checking a rule settled by reading can get.
function judgedConstraintErrors(
    c: Constraint, where: string,
    fieldsByEntity: ReadonlyMap<string, EntityFieldNames>|undefined,
    nonFieldNames: Set<string>): string[] {
  const errors: string[] = [];
  // The two checks are independent, so an empty judgment does not skip the
  // routing one. Reporting only the empty body would send the author back for a
  // second failure over a key they were never told about.
  const empty = !c.judgment!.trim();
  if (empty) {
    errors.push(`${where} has an empty judgment.`);
  }
  if (c.onViolation === undefined) {
    errors.push(
        `${where} must state on_violation: 'reject' to ` +
        `refuse the write, 'escalate' to hold it for a person, or 'warn' to ` +
        `let it through and report it. An unmarked constraint rejects, which ` +
        `is too strong a thing to inherit by leaving the key out.`);
  }
  if (!empty) {
    errors.push(
        ...unknownFieldRefs(c.judgment!, where, fieldsByEntity, nonFieldNames));
  }
  return errors;
}

// Every `Entity.field` token in a judgment whose entity the model declares and
// whose field it does not.
//
// What makes a token a reference is that the model declares the entity, so no
// spelling heuristic is needed and none is used: entity names here are as often
// lowercase (`customer`, `orders`) as capitalized, and a rule keyed on the
// capital would check some models and quietly skip others. An unrecognized
// entity name is left alone on the principle that keeps this scan
// conservative -- a rule may name a concept from another system, and
// refusing to guess is what stops a valid rule being falsely rejected. A known
// entity with an unknown field is the case where the author plainly meant this
// model and got the name wrong, so that one is an error.

// An entity that declares no fields at all is unknowable in the same way an
// unrecognized name is, so the scan stands down there too. Fields are optional
// on an entity, and a logical model bound to nothing but Knowledge Catalog
// routinely declares none; reading an empty set as "this entity has no such
// field" would refuse every constraint such a model can write.
//
// A tail that names something the model declares is not a misspelled field
// either. Traversal has no syntax in the model today, so a prose token like
// `Customer.Order` or `LineItem.BelongsTo` reads as a field of the head and
// would be rejected for a field the author never claimed existed; the same goes
// for `Order.total_revenue`, where metrics are model-level and the qualifier is
// the entity the metric hangs off. The scan therefore settles only the case it
// can: a tail the model does not declare under any kind is the misspelling.
//
// The two segments must be adjacent to the dot, which is what keeps a sentence
// boundary ("check the memo. Every credit...") out of the scan. A decimal
// number cannot survive either, since no entity is named `30`.
function unknownFieldRefs(
    judgment: string, where: string,
    fieldsByEntity: ReadonlyMap<string, EntityFieldNames>|undefined,
    nonFieldNames: Set<string>): string[] {
  if (!fieldsByEntity) return [];
  const errors: string[] = [];
  const seen = new Set<string>();
  const token = /\b([A-Za-z_]\w*)\.([A-Za-z_]\w*)/g;
  for (let m = token.exec(judgment); m; m = token.exec(judgment)) {
    const [, entity, field] = m;
    // A token with a third segment (`Order.lineItems.amount`) is a path rather
    // than a field of `Order`, and reading its middle segment as one would
    // reject it for a field the author never claimed existed. Nothing in the
    // model defines path syntax today, so the scan declines to guess in both
    // directions: a token followed by another dotted segment is skipped, and so
    // is one preceded by a dot, which is how the tail of a path presents.
    const after = judgment.slice(m.index + m[0].length);
    if (/^\.\w/.test(after) || (m.index > 0 && judgment[m.index - 1] === '.')) {
      continue;
    }
    const fields = fieldsByEntity.get(entity)?.names;
    if (!fields || !fields.size || fields.has(field)) continue;
    // The tail names something the model declares that is not a field of the
    // head: another entity, a relationship, or a metric. `Customer.Order` and
    // `LineItem.BelongsTo` are traversals and `Order.total_revenue` is a metric
    // reference, none of which this scan can settle, and all of which an author
    // writing prose reaches for. Only a tail the model does not declare at all
    // is read as the misspelling this check exists to catch.
    const ref = `${entity}.${field}`;
    if (fieldsByEntity.has(field) || nonFieldNames.has(field) ||
        nonFieldNames.has(ref)) {
      continue;
    }
    if (seen.has(ref)) continue;
    seen.add(ref);
    errors.push(
        `${where} references '${ref}', but entity '${entity}' declares no ` +
        `field '${field}'.`);
  }
  return errors;
}

// Why resolving the model's inheritance fails, or nothing when it succeeds.
//
// Reported rather than thrown, and reported once for the model rather than once
// per check that needed it. A model declaring no inheritance cannot fail, and
// resolving clones, so it is not asked.
function inheritanceFailure(model: SemanticModel):
    {kind: InheritanceError['kind']|'other'; message: string}|undefined {
  if (!(model.entities ?? []).some(e => e.extends?.length)) return undefined;
  try {
    resolveInheritance(model);
    return undefined;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return {
      kind: e instanceof InheritanceError ? e.kind : 'other',
      message: message.endsWith('.') ? message : `${message}.`,
    };
  }
}

// The authored name of each property that defines a field rather than binds
// it.
function authoredName(key: keyof Field): string {
  const names: Partial<Record<keyof Field, string>> = {
    type: 'datatype',
    displayName: 'display_name',
    aiContext: 'ai_context',
    extendedMetadata: 'extended_metadata',
    customExtensions: 'nonportable_extensions',
  };
  return names[key] ?? key;
}

/**
 * Returns one message per broken inheritance or concrete-leaf rule, or an
 * empty list: a cycle, an unknown parent, a field inherited from two
 * unrelated ancestors, or two fields of one entity whose names differ only in
 * case; a redeclared inherited field; an
 * abstract entity with a table; and a relationship or metric on an entity that
 * is not a concrete leaf. Pruning can remove the field a rule is about, so a
 * push that prunes runs this on the model before pruning as well as after.
 */
export function validateInheritance(models: LoadedModel[]): string[] {
  const errors: string[] = [];
  for (const {document, model} of models) {
    // Resolving inheritance throws on an `extends` naming an entity the model
    // does not declare, on a cycle, on a field inherited from two unrelated
    // ancestors, and on two fields of one entity whose names differ only in
    // case, and the checks below stand down rather than stack-trace on
    // one. Standing down has to mean reporting somewhere or it means
    // publishing a broken model in silence: the loader accepts such a model,
    // and a Knowledge-Catalog-only push reaches no graph leg that would resolve
    // inheritance and catch it. So the failure is reported here, once per
    // model. Pruning keeps every ancestor of a surviving entity, so an unknown
    // parent is always the author's.
    const failure = inheritanceFailure(survivingModel(model));
    if (failure) {
      errors.push(
          `model '${model.name}' (${document}): ${failure.message} Checks ` +
          `that need the resolved model are skipped until this is fixed.`);
    }
    errors.push(...inheritanceRuleErrors(model, document));
  }
  return errors;
}

// The rules inheritance puts on a model beyond resolving it:
//   - a subtype may redeclare an inherited field only to rebind it: the line
//     sets `expression` and nothing else;
//   - an abstract entity has no table, so it declares no source, no key and no
//     bound field;
//   - a relationship endpoint, and the entity a metric belongs to, is a
//     concrete leaf: not abstract, and extended by no other entity. An edge
//     joins one table to one table and a measure binds to one table, while a
//     non-leaf entity stands for the union of its descendants' tables.
// The first rule needs the resolved model and is skipped when resolution
// fails; that failure is reported once elsewhere.
function inheritanceRuleErrors(
    model: SemanticModel, document: string): string[] {
  const errors: string[] = [];
  const entities = model.entities ?? [];
  const excluded = new Set(model.excludedEntities ?? []);
  const surviving = survivingModel(model, excluded);
  const word = entityWord(model);
  const where = (name: string) =>
      `${word} '${name}' in model '${model.name}' (${document})`;

  const resolved = (surviving.entities ?? []).some(e => e.extends?.length) ?
      ifResolvable(() => resolveInheritance(surviving).model.entities ?? []) :
      undefined;
  if (resolved) {
    const ancestorsOf =
        new Map(resolved.map(e => [e.name, e.extends ?? []]));
    const ownNames = new Map(
        (surviving.entities ?? [])
            .map(e => [e.name, new Set(e.fields.map(f => f.name))]));
    const fieldNames = declaredFieldNames(surviving);
    for (const entity of surviving.entities ?? []) {
      if (excluded.has(entity.name)) continue;
      const inherited = fieldNames.get(entity.name)!.inherited;
      for (const field of entity.fields) {
        if (!inherited.has(field.name)) continue;
        const defined =
            FIELD_DEFINITION_KEYS.filter(k => field[k] !== undefined)
                .map(k => `'${authoredName(k)}'`);
        if (defined.length) {
          errors.push(
              `${where(entity.name)}: field '${field.name}' is inherited, ` +
              `so remove ${defined.join(', ')}; a subtype may only ` +
              `rebind an inherited field.`);
        }
        if (!isFieldBound(field)) {
          // A redeclaration sets `expression` and nothing else, so a line
          // with no `expression` is not one.
          const from = (ancestorsOf.get(entity.name) ?? [])
                           .find(a => ownNames.get(a)?.has(field.name));
          errors.push(
              `${where(entity.name)}: field '${field.name}' is inherited from ` +
              `'${from}'; restate it only to rebind it with 'expression', or ` +
              `remove the line.`);
        }
      }
    }
  }

  for (const entity of surviving.entities ?? []) {
    if (!entity.abstract) continue;
    if (entity.dataSource || entity.authoredSource) {
      errors.push(
          `${where(entity.name)} is abstract, so it has no table and cannot ` +
          `declare a source.`);
    }
    if (entity.keys.length || entity.uniqueKeys?.length) {
      errors.push(
          `${where(entity.name)} is abstract, so it has no table and cannot ` +
          `declare a primary key or unique keys.`);
    }
    for (const field of entity.fields) {
      if (isFieldBound(field)) {
        errors.push(
            `${where(entity.name)} is abstract, so its field '${
                field.name}' cannot carry an expression; bind it on each ` +
            `concrete subtype instead.`);
      }
    }
  }

  const abstractNames =
      new Set(entities.filter(e => e.abstract).map(e => e.name));
  const extendedNames = new Set([
    ...entities.flatMap(e => e.extends ?? []),
    ...(model.nonLeafEntities ?? []),
  ]);
  const notLeaf = (name: string): string|undefined => abstractNames.has(name) ?
      'abstract' :
      extendedNames.has(name) ? `extended by another ${word}` : undefined;
  for (const rel of model.relationships ?? []) {
    if (excluded.has(rel.source.entity) ||
        excluded.has(rel.destination.entity)) {
      continue;
    }
    // A relationship from an entity to itself is reported once.
    for (const end of new Set([rel.source.entity, rel.destination.entity])) {
      const why = notLeaf(end);
      if (why) {
        errors.push(
            `relationship '${rel.name}' in model '${model.name}' (${
                document}) connects '${end}', which is ${why}; a ` +
            `relationship may connect only concrete leaf ${
                entitiesWord(model)}.`);
      }
    }
  }
  for (const {metric, owner, qualifiedName} of allMetrics(model)) {
    const target = owner?.name ?? metric.authoredEntity ?? metric.entity;
    if (target && excluded.has(target)) continue;
    const why = target ? notLeaf(target) : undefined;
    if (why) {
      errors.push(
          `metric '${qualifiedName}' in model '${model.name}' (${
              document}) belongs to '${target}', which is ${why}; a metric ` +
          `may belong only to a concrete leaf ${word}.`);
    }
  }
  return errors;
}

// Checks that every key entry (`primary_key`, `unique_keys`) and join entry
// (`from_columns`, `to_columns`) names a declared or inherited field (standing
// down when inheritance fails or fields were pruned), and requires every
// concrete entity declaring a `source` to bind each key and join field
// directly. Also checks that every relationship's endpoints name declared
// entities and that its two join lists have equal length. Self-relationships
// and opposite-direction pairs are accepted.
// Push runs this on the model with its profile applied. An abstract entity's
// keys and an association's direct join lists are not checked.
function validateColumnsAndRelationships(
    model: SemanticModel, document: string, fieldsPruned = false): string[] {
  const errors: string[] = [];
  const entityNames = new Set((model.entities ?? []).map(e => e.name));
  const word = entityWord(model);
  const vanilla = flavorOf(model.version) === 'ossie';
  const resolved03 = !fieldsPruned ? resolved03Entities(model) : undefined;
  const fieldNames03 = resolved03 ? declaredFieldNames(model) : undefined;

  for (const entity of model.entities ?? []) {
    if (entity.abstract || !fieldNames03) continue;
    const owner = `${word} '${entity.name}'`;
    const known = fieldNames03.get(entity.name)?.names;
    const where = `${owner} in model '${model.name}' (${document})`;
    errors.push(...unknownKeyOrJoinFieldErrors(
        where, 'primary_key', entity.name, entity.keys, known, vanilla, true));
    for (const uk of entity.uniqueKeys ?? []) {
      errors.push(...unknownKeyOrJoinFieldErrors(
          where, 'unique_keys', entity.name, uk, known, vanilla, true));
    }
  }

  for (const rel of model.relationships ?? []) {
    const owner = `relationship '${rel.name}'`;
    const at = `${owner} in model '${model.name}' (${document})`;
    if (!entityNames.has(rel.source.entity)) {
      errors.push(`${at}: ${
          undefinedEndpointProblem('from', rel.source.entity, word)}.`);
    }
    if (!entityNames.has(rel.destination.entity)) {
      errors.push(`${at}: ${
          undefinedEndpointProblem('to', rel.destination.entity, word)}.`);
    }
    if (rel.association) continue;
    const fromCount = rel.source.columns.length;
    const toCount = rel.destination.columns.length;
    if (!fromCount !== !toCount) {
      errors.push(`${at}: ${HALF_BOUND_JOIN_PROBLEM}`);
    } else if (fromCount !== toCount) {
      errors.push(`${at}: ${joinLengthProblem(fromCount, toCount)}.`);
    }
    if (!fieldNames03) continue;
    if (entityNames.has(rel.source.entity)) {
      errors.push(...unknownKeyOrJoinFieldErrors(
          at, 'from_columns', rel.source.entity, rel.source.columns,
          fieldNames03.get(rel.source.entity)?.names, vanilla, true));
    }
    if (entityNames.has(rel.destination.entity)) {
      errors.push(...unknownKeyOrJoinFieldErrors(
          at, 'to_columns', rel.destination.entity, rel.destination.columns,
          fieldNames03.get(rel.destination.entity)?.names, vanilla, true));
    }
  }

  // A sourced entity binds every key and join field directly.
  for (const {entity, field, slot, relName} of
           resolved03 ? unboundKeyAndJoinFields(model, resolved03, fieldNames03) ?? [] : []) {
    const at = relName !== undefined ?
        `relationship '${relName}' in model '${model.name}' (${document}): ${slot} field '${entity}.${field}'` :
        `${word} '${entity}' in model '${model.name}' (${document}): ${slot} field '${field}'`;
    errors.push(`${at} has no expression; ${article(word)} ${word} with a 'source' must bind every key and join field.`);
  }

  return errors;
}

function resolved03Entities(model: SemanticModel): ReadonlyArray<Entity>|undefined {
  const entities = model.entities ?? [];
  return entities.some(e => e.extends?.length) ?
      ifResolvable(() => resolveInheritance(model).model.entities ?? []) :
      entities;
}

function unboundKeyAndJoinFields(
    model: SemanticModel, resolved?: ReadonlyArray<Entity>,
    fieldNames?: ReadonlyMap<string, EntityFieldNames>) {
  const resolvedList = resolved ?? resolved03Entities(model);
  if (!resolvedList) return undefined;
  const resolvedByName = new Map(resolvedList.map(e => [e.name, e]));
  const rolesByEntity = keyAndJoinFieldRoles(
      model, fieldNames ?? declaredFieldNames(model), undefined, undefined,
      flavorOf(model.version) === 'ossie');
  const unbound: Array<{entity: string; field: string; slot: string; relName?: string}> = [];
  for (const entity of model.entities ?? []) {
    if (entity.abstract || !(entity.authoredSource || entity.dataSource)) continue;
    const fields = new Map((resolvedByName.get(entity.name)?.fields ?? []).map(f => [f.name, f]));
    for (const [field, {slot, relName}] of rolesByEntity.get(entity.name) ?? []) {
      const f = fields.get(field);
      if (!f || !isFieldBound(f)) unbound.push({entity: entity.name, field, slot, relName});
    }
  }
  return unbound;
}

// Checks key coverage on the referenced join side (`to_columns` for ManyToOne
// and OneToOne, `from_columns` for OneToMany) plus `from_columns` for
// OneToOne. Refuses on graph-deployed bindings (even if keyless) and warns
// otherwise when the entity has a usable key.
function relationshipKeyErrors(
    model: SemanticModel, document: string, graphBinding?: boolean,
    warnings?: string[]): string[] {
  const errors: string[] = [];
  const vanilla = flavorOf(model.version) === 'ossie';
  const fieldNames03 = resolvableFieldNames(model);
  const isGraph = graphBinding ??
      graphDeploymentProfiles(model.deployments).has(DEFAULT_PROFILE);
  const byName = new Map((model.entities ?? []).map(e => [e.name, e]));
  for (const rel of model.relationships ?? []) {
    if (rel.association) continue;
    for (const {side, required} of checkedJoinSides(rel)) {
      const end = side === 'from' ? rel.source : rel.destination;
      const target = end.columns.length ? byName.get(end.entity) : undefined;
      if (!target || target.abstract) continue;
      const resolved = targetKeysFor(
          end.columns, target.keys, target.uniqueKeys ?? [], target.name, true,
          fieldNames03, vanilla);
      const isError = required && isGraph;
      if (!resolved || (!isError && !hasUsableKey(resolved.primaryKey, resolved.uniqueKeys)) ||
          coversKey(resolved.to, resolved.primaryKey, resolved.uniqueKeys)) continue;
      const msg = uncoveredJoinMessage(
          rel.name, model.name, document, side === 'from' ? 'from_columns' : 'to_columns',
          end.columns, target.name, true, isError);
      if (isError) errors.push(msg);
      else warnings?.push(msg);
    }
  }
  return errors;
}

// Push join-key coverage results for the model file's own bindings.
export function modelFileJoinKeyProblems(
    model: SemanticModel, document: string,
    graphBinding?: boolean): {errors: string[]; warnings: string[]} {
  const warnings: string[] = [];
  return {errors: relationshipKeyErrors(model, document, graphBinding, warnings), warnings};
}

// Join-key coverage warnings for the active binding (`profile` or `default`).
// Skips graph-refused joins; reports profile overrides under `profile.label`
// and inherited off-graph joins under the model file's wording.
export function bindingJoinKeyWarnings(
    model: SemanticModel, document: string,
    profile?: {spec: ProfileSpec; label: string}): string[] {
  const graphProfiles = graphDeploymentProfiles(model.deployments);
  if (!profile) {
    return modelFileJoinKeyProblems(model, document, graphProfiles.has(DEFAULT_PROFILE)).warnings;
  }
  const vanilla = flavorOf(model.version) === 'ossie';
  const byName = new Map((model.entities ?? []).map(e => [e.name, e]));
  const excludedEntities = excludedEntitiesOf(profile.spec, byName);
  const surviving = survivingModel(model, excludedEntities);
  const fieldNames = declaredFieldNames(model);
  const unknownAncestry = unresolvedEntities(surviving);
  const brokenHierarchy = inheritanceErrorOf(surviving) !== undefined;
  const pName = profile.spec.name;
  const out: string[] = [];
  for (const r of model.relationships ?? []) {
    if (r.association || excludedEntities.has(r.source.entity) ||
        excludedEntities.has(r.destination.entity)) {
      continue;
    }
    const pr = profile.spec.relationships.find(x => x.name === r.name);
    if (isHalfBoundProfileJoin(pr)) continue;
    for (const {side, required} of checkedJoinSides(r)) {
      const end = side === 'from' ? r.source : r.destination;
      const target = byName.get(end.entity);
      if (!target || target.abstract || unknownAncestry.has(target.name)) continue;
      const pe = profile.spec.entities.find(e => e.name === target.name);
      const {invalid, statesKeys} = profileKeyState(target, pe);
      if (invalid) continue;
      const overrides = hasStatedProfileJoin(pr) || statesKeys;
      if (!overrides && brokenHierarchy) continue;
      if (required && (graphProfiles.has(pName) || (!overrides && graphProfiles.has(DEFAULT_PROFILE)))) continue;
      const effJoin = effectiveProfileJoin(r, pr);
      const cols = side === 'from' ? effJoin.fromColumns : effJoin.toColumns;
      if (!cols.length) continue;
      const {primaryKey, uniqueKeys} = effectiveProfileKeys(target, pe);
      const resolved = targetKeysFor(cols, primaryKey, uniqueKeys, target.name, true, fieldNames, vanilla);
      if (!resolved || !hasUsableKey(resolved.primaryKey, resolved.uniqueKeys) ||
          coversKey(resolved.to, resolved.primaryKey, resolved.uniqueKeys)) continue;
      const listName = side === 'from' ? 'from_columns' : 'to_columns';
      out.push(overrides ?
          profileUncoveredJoinMessage(pName, r.name, listName, cols, target.name, profile.label) :
          uncoveredJoinMessage(r.name, model.name, document, listName, cols, target.name, true, false));
    }
  }
  return out;
}

// The executor coordinate fields that are absent or blank. An executor with no
// gaps yields an empty list.
function missingExecutorFields(ex: Executor): string[] {
  const blank = (s: string) => s.trim().length === 0;
  switch (ex.kind) {
    case 'mcp':
      return [['server', ex.mcp.server], ['tool', ex.mcp.tool]]
          .filter(([, v]) => blank(v))
          .map(([k]) => k);
    case 'rest':
      return [['endpoint', ex.rest.endpoint], ['method', ex.rest.method]]
          .filter(([, v]) => blank(v))
          .map(([k]) => k);
    case 'grpc':
      return [['service', ex.grpc.service], ['method', ex.grpc.method]]
          .filter(([, v]) => blank(v))
          .map(([k]) => k);
    case 'sql':
      return ex.sql.statements.every(blank) ? ['statements'] : [];
  }
}


// The error for `deployment` when it binds entities to tables outside the
// database it deploys to, or none. Sources come from the deployment's profile
// in `model.profiles`, or from the model file for `default`.
export function deploymentTableErrors(
    document: string, model: SemanticModel,
    deployment: ResolvedDeployment): string[] {
  return tablesOutsideTarget(
      document, model, deployment, e => e.authoredSource,
      model.profiles ?? []);
}

// The error for a Spanner `deployment` on the model file's own bindings when
// `model` declares metrics, which a Spanner graph cannot hold.
export function spannerMetricsErrors(
    document: string, model: SemanticModel,
    deployment: ResolvedDeployment): string[] {
  if (deployment.engine !== 'spanner' ||
      deployment.profile !== DEFAULT_PROFILE || !allMetrics(model).length) {
    return [];
  }
  return [
    `[${document}] deployment '${deployment.name}' targets a Spanner graph ` +
    `and uses the model file's own bindings, but the model declares ` +
    `metrics, which a Spanner graph cannot hold; name a profile with ` +
    `metrics_exclude: "*".`,
  ];
}

// What localChecks reads. `loaded` is the load of `docs` with the dialects in
// `load`, and `models` holds each loaded model after withProfileFiles. When
// `profileWarnings` is given, namedProfileErrors also collects its warnings
// there, with the model and profile each belongs to. The checks write what
// they report about missing text to `missingText`, when given (see
// MissingTextRecord).
export interface LocalCheckScope {
  docs: Array<{name: string; text: string}>;
  loaded: {models: LoadedModel[]; warnings: string[]};
  models: LoadedModel[];
  profileDocs: ProfileFiles;
  declaredBy: DeclaredProfiles;
  load: DialectLoad;
  profileWarnings?: ProfileWarning[];
  missingText?: MissingTextRecord;
}

// One selected deployment, its message prefix, the model it deploys and what
// pruning leaves out of it. A BigQuery or Spanner deployment also holds its
// generated DDL and warnings.
export interface DeploymentPlan {
  deployment: ResolvedDeployment;
  at: string;
  model: LoadedModel;
  report: AvailabilityReport;
  generated?: {ddl: string[]; warnings: string[]};
}

// Adds the profile files of the model in `base` to `model.profiles`, without
// their actions. Returns the error of the first profile file that breaks a
// file rule. A profile file that does not load is left out, for
// namedProfileErrors to report.
export function withProfileFiles(base: LoadedModel, profileDocs: ProfileFiles):
    LoadedModel|{errors: LocalCheckError[]} {
  const {document, model} = base;
  const profiles = [...(model.profiles ?? [])];
  let files: ReturnType<ProfileFiles>;
  try {
    files = profileDocs(document);
  } catch (err: any) {
    return {errors: [{error: err.message || String(err), document}]};
  }
  const reserved = reservedProfileNameError(document, files);
  if (reserved) return {errors: [{error: reserved, document}]};
  profiles.push(...readProfileSpecs(files));
  return {document, model: profiles.length ? {...model, profiles} : model};
}

// Runs push's offline checks that follow withProfileFiles and the UTF-8 and
// sidecar checks, through the graph generation. Returns the errors of the
// first stage that finds any, or else a plan for each deployment `selected`
// names, or for every deployment when it is unset.
export async function localChecks(
    scope: LocalCheckScope, warn: (w: string) => void, selected?: string[]):
    Promise<{plans: DeploymentPlan[]}|{errors: LocalCheckError[]}> {
  const {docs, loaded, models, profileDocs, declaredBy, load} = scope;
  const stop = (errors: LocalCheckError[]) => ({errors});
  const ofModel = (document: string, ...errors: string[]) =>
      errors.map(error => ({error, document}));
  const ofProfile = (document: string, profile: string, ...errors: string[]) =>
      errors.map(error => ({error, document, profile}));
  const declaredNames = (document: string) =>
      declaredBy(docs.find(d => d.name === document)!).map(p => p.name);

  // Every deployment's target must be in an accepted form, and its profile one
  // the model declares, whether or not this push selects the deployment.
  const selectedByDoc = new Map<string, ResolvedDeployment[]>();
  const everyByDoc = new Map<string, ResolvedDeployment[]>();
  for (const {document, model} of models) {
    const every = resolveModelDeployments(model);
    if ('error' in every) return stop(ofModel(document, every.error));
    const resolved = resolveModelDeployments(model, selected);
    if ('error' in resolved) return stop(ofModel(document, resolved.error));
    const undeclared = undeclaredProfileError(
        document, model, declaredNames(document));
    if (undeclared) return stop(ofModel(document, undeclared));
    everyByDoc.set(document, every.deployments);
    selectedByDoc.set(document, resolved.deployments);
  }

  // Every named profile is checked on its own against the model file, and so
  // are the model file's own bindings and each deployment. The catalog's model
  // is checked as a model that deploys nowhere. Each deployment's own checks
  // run only after these pass, so these give every error and every warning
  // about SQL kcmd cannot read.
  // The model file's own bindings are checked first, so the named profiles'
  // checks know which fields that check reports; its messages print where
  // they always have.
  const missingText = scope.missingText ?? missingTextRecord();
  const inlineChecks = new Map(models.map(({document, model}) => {
    const warnings: string[] = [];
    const items: string[] = [];
    const errors = validateInlineDialects(
        model, document, load,
        !profileDeployed(everyByDoc.get(document), DEFAULT_PROFILE) ?
            warnings :
            undefined,
        items);
    missingText.inline.set(document, new Set(items));
    return [document, {errors, warnings}];
  }));
  const profileWarnings: string[] = [];
  const profileErrors = namedProfileErrors(
      docs, new Map(loaded.models.map(m => [m.document, m.model])),
      profileDocs, declaredBy, profileWarnings, load, everyByDoc,
      scope.profileWarnings, missingText);
  for (const {document, model} of models) {
    const every = everyByDoc.get(document)!;
    const inline = inlineChecks.get(document)!;
    profileWarnings.push(...inline.warnings);
    profileErrors.push(
        ...ofProfile(
            document, DEFAULT_PROFILE, ...inline.errors,
            ...validateInheritedColumns(model, document)),
        // One call per profile, so each error carries its deployments' profile.
        ...[...new Set(every.map(d => d.profile))].flatMap(
            profile => ofProfile(document, profile, ...validateDeployments({
              ...model,
              deployments: model.deployments!.filter(
                  d => (d.profile ?? DEFAULT_PROFILE) === profile),
            }, document, load))));
    const doc = docs.find(d => d.name === document)!;
    const declared = declaredBy(doc);
    const named = declared.some(p => p.name.toLowerCase() !== DEFAULT_PROFILE);
    profileWarnings.push(...inlineBindingWarnings(model, document, named));
    // A profile that no selected deployment applies still goes to Knowledge
    // Catalog, so its load warnings print here, less those the model file's
    // load gave, unless a check above recorded an error for that profile. A
    // selected deployment prints its own profile's warnings.
    const applied = selectedByDoc.get(document)!.map(d => d.profile);
    for (const {name} of declared) {
      if (applied.includes(name)) continue;
      if (profileErrors.some(
              e => e.document === document && e.profile === name)) {
        continue;
      }
      // For a 0.3.0 model, the load's warning that a field or metric has no
      // text its table runs is left out when a check above reported that item
      // in this run: the profile's check, or the model file's for a field the
      // profile binds as the model file does.
      const checked = missingText.profiles.find(
          c => c.document === document && c.profile === name);
      const reported =
          new Set(checked ? [...checked.items, ...checked.deferred] : []);
      profileWarnings.push(
          ...appliedProfileWarnings(
              doc, declared, name, loaded.warnings, load, reported));
    }
  }
  const kcWarnings: string[] = [];
  const kcErrors = models.flatMap(m => {
    const every = everyByDoc.get(m.document)!;
    const inlineAlloyDb = (m.model.deployments ?? []).filter(
        d => (d.profile ?? DEFAULT_PROFILE) === DEFAULT_PROFILE &&
            every.some(r => r.name === d.name && r.engine === 'alloydb'));
    const graphBinding = graphDeploymentProfiles(every).has(DEFAULT_PROFILE);
    const spannerDeployments = every.filter(d => d.engine === 'spanner');
    const spannerSqlActions = new Set<string>();
    if (spannerDeployments.length && m.model.actions?.length) {
      const filesByProfile = new Map(
          profileDocs(m.document).map(f => [f.name, f]));
      const loadedSpannerProfiles = new Map<string, ProfileSpec|undefined>();
      for (const d of spannerDeployments) {
        if (d.profile === DEFAULT_PROFILE || loadedSpannerProfiles.has(d.profile)) {
          continue;
        }
        const pf = filesByProfile.get(d.profile);
        let spec = m.model.profiles?.find(p => p.name === d.profile);
        if (pf) {
          try {
            spec = loadProfileFile(pf.text, pf.name);
          } catch {
            // Invalid profile files are reported in profileErrors above or
            // deploymentPlan below.
          }
        }
        loadedSpannerProfiles.set(d.profile, spec);
      }
      for (const action of m.model.actions) {
        const runsOnSpanner = spannerDeployments.some(d => {
          if (d.profile === DEFAULT_PROFILE) {
            return action.executor?.kind === 'sql';
          }
          const prof = loadedSpannerProfiles.get(d.profile);
          // Match applyBindings: apply profile action overrides in order so
          // the last entry with a defined executor wins (null withdraws it).
          let eff = action.executor;
          for (const ov of prof?.actions ?? []) {
            if (ov.name === action.name && ov.executor !== undefined) {
              eff = ov.executor ?? undefined;
            }
          }
          return eff?.kind === 'sql';
        });
        if (runsOnSpanner) spannerSqlActions.add(action.name);
      }
    }
    return ofModel(
        m.document,
        ...reconstructedFileNameErrors(m.model, m.document),
        ...validatePushRequirements(
            [{...m, model: {...m.model, deployments: inlineAlloyDb}}],
            {warnings: kcWarnings, load, graphBinding, spannerSqlActions}));
  });
  for (const w of [...profileWarnings, ...kcWarnings]) warn(w);
  if (profileErrors.length || kcErrors.length) {
    return stop([...profileErrors, ...kcErrors]);
  }
  // Each deployment's tables must be in the database it deploys to, whether
  // or not this push selects the deployment.
  const tableErrors = models.flatMap(
      ({document, model}) => (everyByDoc.get(document) ?? []).flatMap(
          d => ofProfile(
              document, d.profile,
              ...deploymentTableErrors(document, model, d))));
  if (tableErrors.length) return stop(tableErrors);
  // A Spanner graph holds no metric, and Spanner creates no property graph in
  // a PostgreSQL-dialect database, which the dialect already read shows. Both
  // apply to every Spanner deployment, whether or not this push selects it.
  const spannerErrors = models.flatMap(
      ({document, model}) => (everyByDoc.get(document) ?? []).flatMap(d => {
        if (d.engine !== 'spanner') return [];
        const {project, instance, database} = d.coordinates;
        const key = `spanner.googleapis.com/projects/${project}/instances/${
            instance}/databases/${database}`;
        return ofProfile(
            document, d.profile, ...spannerMetricsErrors(document, model, d),
            ...load.sourceDialects?.get(key) !== 'POSTGRES' ? [] : [
              `[${document}] deployment '${d.name}': database ${project}/${
                  instance}/${database} has the PostgreSQL dialect, and ` +
                  `Spanner creates no property graph in a PostgreSQL-dialect ` +
                  `database. Remove the deployment; push still publishes the ` +
                  `model to Knowledge Catalog.`,
            ]);
      }));
  if (spannerErrors.length) return stop(spannerErrors);

  // Every deployment gets the checks of a selected one, whether or not this
  // push selects it. An unselected deployment's profile warnings print above.
  const plans: DeploymentPlan[] = [];
  for (const base of models) {
    const chosen = selectedByDoc.get(base.document) ?? [];
    const others = (everyByDoc.get(base.document) ?? [])
                       .filter(d => !chosen.some(c => c.name === d.name));
    for (const deployment of [...chosen, ...others]) {
      const isChosen = chosen.includes(deployment);
      const plan = await deploymentPlan(
          base, profileDocs(base.document), deployment, load,
          isChosen ? warn : () => {});
      if ('errors' in plan) {
        return stop(
            ofProfile(base.document, deployment.profile, ...plan.errors));
      }
      if (isChosen) plans.push(plan);
    }
  }
  return {plans};
}

// Builds and checks the model `deployment` deploys from `base`, reading its
// profile file in `files` again with its actions, and generates its DDL
// offline. The profile applies with the source dialects in `load`. Returns
// the plan, or the errors that stop the push.
async function deploymentPlan(
    base: LoadedModel, files: ReturnType<ProfileFiles>,
    deployment: ResolvedDeployment, load: DialectLoad,
    warn: (w: string) => void): Promise<DeploymentPlan|{errors: string[]}> {
  const {document, model} = base;
  const at = `[${document}] deployment '${deployment.name}'`;
  const fail = (...errors: string[]) => ({errors});
  let applied = model;
  // The profile's warnings, which print only once every check below passes.
  const warnings: string[] = [];
  if (deployment.profile !== DEFAULT_PROFILE) {
    // localChecks has checked that the model declares the profile and that
    // its file loads, so `model.profiles` holds it.
    let spec = model.profiles!.find(p => p.name === deployment.profile)!;
    const file = files.find(p => p.name === deployment.profile);
    try {
      // A profile in a GOOGLE block has no file and applies as loaded.
      if (file) spec = loadProfileFile(file.text, file.name);
    } catch (err) {
      if (!(err instanceof SemanticModelError)) throw err;
      return fail(`[${file!.fileName}] ${err.message}`);
    }
    try {
      // localChecks has already reported the join key coverage of the model
      // file (relationshipKeyErrors) and of every named profile
      // (validateProfileConsistency), so the applied model's load leaves its
      // join key warnings out, and each prints once.
      applied = applyProfile(
          model, spec, {load: {...load, joinKeysChecked: true}, warnings});
    } catch (err) {
      if (!(err instanceof SemanticModelError)) throw err;
      return fail(`${at}: ${err.message}`);
    }
  }
  // Messages name the deployment.
  const label = `${document}, deployment '${deployment.name}'`;
  const checked: LoadedModel = {document: label, model: applied};
  // Pruning can remove the field these rules are about, so they run first.
  // localChecks has already warned about the SQL they cannot read.
  const unprunedErrors = [
    ...validateInheritance([checked]),
    ...validateExpressionReferences([checked], false, [], undefined, load),
  ];
  const {model: pruned, report} =
      pruneUnavailable(checked.model, deployment.profile);
  // Keeps only this deployment, so every reader sees its target alone.
  const narrowed: LoadedModel = {
    document: checked.document,
    model: {
      ...pruned,
      deployments:
          (model.deployments ?? []).filter(d => d.name === deployment.name),
    },
  };
  // The advice to add a BigQuery text names the model file's import outcome.
  const outcome = load.transpileOutcomes?.get(document);
  const siblings = load.siblingProfiles?.get(document);
  const errors = [
    ...unprunedErrors,
    ...validatePushRequirements([narrowed], {
      fieldsPruned: true,
      load: siblings === undefined ?
          load :
          {...load, siblingProfiles: new Map([[narrowed.document, siblings]])},
      graphBinding: isGraphEngine(deployment.engine),
      transpileOutcomes: outcome === undefined ?
          undefined :
          new Map([[narrowed.document, outcome]]),
    }),
  ];
  if (errors.length) return {errors};
  // An AlloyDB database holds no graph.
  const generated = deployment.engine === 'alloydb' ?
      undefined :
      await generateOffline(
          deployment.engine === 'bigquery' ? deployBigQuery : deploySpanner,
          [narrowed]);
  if (typeof generated === 'string') return fail(`${at}: ${generated}`);
  for (const w of warnings) {
    warn(`profile '${deployment.profile}': [${document}] ${w}`);
  }
  return {deployment, at, model: narrowed, report, generated};
}

// The warnings and the note push prints on what pruning leaves out of the
// model `plan` deploys. Each line names the model, and the document and the
// deployment.
export function pruningLines({deployment, model, report: r}: DeploymentPlan):
    string[] {
  const where = `model '${model.model.name}' (${model.document})`;
  // What becomes of a field left out. An AlloyDB database holds no graph.
  const outcome = deployment.engine === 'alloydb' ? 'it is unavailable there' :
                                                    'the graph omits it';
  const excluded = new Set(r.excludedFields);
  const omits = (field: string, why: string) =>
      `Warning: field '${field}' in ${where} ${why}, so ${outcome}.`;
  // Such as "metric 'a'" or "metrics 'a' and 'b'", or '' for no names.
  const named = (kind: string, names: string[], many = `${kind}s`) =>
      names.length ?
      `${plural(names.length, kind, many)} ${
          listed(names.map(n => `'${n}'`))}` :
      '';
  const joinClauses = (parts: Array<{text: string; count: number}>) => {
    const kept = parts.filter(p => p.text);
    if (kept.length <= 1) return kept[0]?.text ?? '';
    if (kept.length === 2) {
      const sep = kept[0].count > 1 ? ', and ' : ' and ';
      return `${kept[0].text}${sep}${kept[1].text}`;
    }
    return `${kept.slice(0, -1).map(p => p.text).join(', ')}, and ${
        kept.at(-1)!.text}`;
  };
  const excludedItems = joinClauses([
    {
      text: named(
          entityWord(model.model), r.droppedEntities.map(e => e.name),
          entitiesWord(model.model)),
      count: r.droppedEntities.length,
    },
    {text: named('field', [...excluded]), count: excluded.size},
  ]);
  const unavailable = joinClauses([
    {
      text: named('relationship', r.droppedRelationships.map(rel => rel.name)),
      count: r.droppedRelationships.length,
    },
    {
      text: named('metric', r.droppedMetrics.map(m => m.name)),
      count: r.droppedMetrics.length,
    },
    {
      text: named('action', r.droppedActions.map(a => a.name)),
      count: r.droppedActions.length,
    },
  ]);
  const note = [
    excludedItems && `excludes ${excludedItems}.`,
    unavailable && `leaves ${unavailable} unavailable.`,
  ].filter(p => p).join(' It ');
  return [
    ...r.unboundFields.filter(f => !excluded.has(f))
        .map(f => omits(f, 'has no expression')),
    ...note ? [`Note: ${where} ${note}`] : [],
  ];
}


// A validate-only deploy builds the DDL and calls no service, so it needs no
// project or token.
const NO_SERVICE = new ApiContext('', '', '');

// Generates a graph leg's DDL without calling a service, or gives why it
// cannot be generated.
async function generateOffline(
    deployLeg: typeof deployBigQuery,
    models: LoadedModel[]): Promise<DeployResult|string> {
  try {
    const result = await deployLeg(models, NO_SERVICE, {validateOnly: true});
    if (result.success) return result;
    return result.details ?? 'the graph could not be generated';
  } catch (err: any) {
    return err.message || String(err);
  }
}

// Live pre-flight over the BigQuery-targeting models: confirms every entity's
// BigQuery source table is reachable BEFORE any destination leg runs, so a push
// fails fast when the model could not deploy, rather than surfacing a missing
// table only once the BigQuery leg executes its DDL. The caller passes only the
// models whose deployment target is a BigQuery Graph; a Spanner-targeting
// model's sources are Spanner tables (probed against a different system) and
// are not checked here.
//
// Each distinct source is probed with a dry-run query (`SELECT 1 FROM <ref>`,
// suffixed `WHERE FALSE` so it scans no data),
// so BigQuery resolves the reference exactly as the generated DDL will. That
// covers every reference form the generator emits -- a three-part
// `project.dataset.table`, a four-part federated REST-catalog / Lakehouse name
// (e.g. an Apache Iceberg table via BigLake), and quoted identifiers -- rather
// than only a three-part name. A source the loader kept verbatim because it is
// a query (contains whitespace) is not a table and is skipped. The dry-run is
// billed to the model's BigQuery deployment-target project (the same project
// the deploy runs against), falling back to `defaultProject`. Each distinct
// (billing project, reference) pair is probed once. Returns one message per
// unreachable table (empty when all pass).
//
// With `graph`, each probe runs in `graph.location`, the location of dataset
// `graph.dataset`, and a probe that fails there runs again with no location.
// When that run finds the table in another location, the error says so,
// starting with `graph.at`, which names the deployment.
export async function validateBigQueryDataSources(
    models: LoadedModel[], bq: BigQueryClient, defaultProject: string,
    graph?: {at: string; dataset: string; location: string}):
    Promise<string[]> {
  // Dedup by billing project + reference so a table shared across
  // entities/models is probed once; keep the first reference for a locatable
  // error message.
  const refs = new Map < string, {
    project: string;
    ref: string;
    document: string;
    model: string;
    entity: string;
    // What the model calls an entity, as entityWord gives it.
    word: ReturnType<typeof entityWord>;
  }
  >();
  for (const {document, model} of models) {
    const project = billingProject(model, defaultProject);
    for (const entity of model.entities ?? []) {
      const ref = probeableRef(entity.dataSource);
      if (!ref) continue;
      const key = `${project}\u0000${ref}`;
      if (!refs.has(key)) {
        refs.set(key, {
          project,
          ref,
          document,
          model: model.name,
          entity: entity.name,
          word: entityWord(model),
        });
      }
    }
  }

  const errors: string[] = [];
  for (const {project, ref, document, model, entity, word} of refs.values()) {
    const sql = `SELECT 1 FROM \`${ref}\` WHERE FALSE`;
    const res = await bq.query(project, sql, graph?.location, true);
    if (res.status === 200) continue;
    if (graph) {
      const anywhere = await bq.query(project, sql, undefined, true);
      const found = anywhere.result?.jobReference?.location;
      if (found && found !== graph.location) {
        errors.push(
            `${graph.at} targets a BigQuery graph in BigQuery dataset ` +
            `'${graph.dataset}', which is in location '${graph.location}', ` +
            `but ${word} '${entity}' reads table '${ref}', which is in ` +
            `location '${found}'. A property graph can use only tables in ` +
            `its BigQuery dataset's location.`);
        continue;
      }
    }
    const msg = res.message?.trim() || `HTTP ${res.status}`;
    const why = /not found/i.test(msg) ?
        'does not exist' :
        /access denied|permission denied|not authorized|does not have permission/i
            .test(msg) ?
        'is not accessible (permission denied)' :
        `could not be verified (${msg})`;
    errors.push(
        `${word} '${entity}' in model '${model}' (${document}) references ` +
        `BigQuery table '${ref}', which ${
            why}; the model cannot be deployed. ` +
        `Create the table or grant access to it, or fix the ${word}'s source.`);
  }
  return errors;
}


// The BigQuery project a model's deploy -- and thus its dry-run pre-flight --
// bills to: the project of the model's first BigQuery Graph deployment target
// (where the CREATE PROPERTY GRAPH runs), falling back to the scope's default
// project when the model declares no parseable BigQuery Graph target.
function billingProject(model: SemanticModel, defaultProject: string): string {
  return googleDeploymentTargets(model).bigQuery[0]?.project ?? defaultProject;
}


// A source that can be probed as a BigQuery table: the canonical `dataSource`,
// trimmed, or null when it is empty or a non-BigQuery resource URI. Unlike a
// tables.get probe this imposes no part-count limit, so a three-part
// `project.dataset.table` and a four-part BigLake / REST-catalog name are both
// returned for the dry-run to resolve.
function probeableRef(dataSource: string|undefined): string|null {
  const trimmed = (dataSource ?? '').trim();
  if (!trimmed) return null;
  // A non-BigQuery resource URI (Spanner/AlloyDB/iceberg/...) is not a
  // BigQuery table, so the BigQuery pre-flight does not probe it. (BigQuery
  // and BigLake source URIs are normalized to dotted names by the loader, so a
  // URI reaching here is non-BigQuery.)
  if (trimmed.startsWith('//') || /^[a-z][\w+.-]*:\/\//i.test(trimmed)) {
    return null;
  }
  return trimmed;
}


// The schema objects of a Spanner database's default schema, including any
// existing property graph whose name differs only in letter case, and the
// database's roles, whose name matches @graph ignoring case: each row gives
// the kind of object and its name. A graph cannot share a name with any of
// them. An exact-case match on an existing property graph is allowed because
// push replaces it with CREATE OR REPLACE PROPERTY GRAPH. The constraints
// Spanner names for a primary key or a NOT NULL column are left out, since a
// graph can take their names.
const SPANNER_NAMES_SQL = `SELECT kind, name FROM (
  SELECT IF(TABLE_TYPE = 'VIEW', 'view', 'table') AS kind, TABLE_NAME AS name
    FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ''
  UNION ALL SELECT 'index', INDEX_NAME FROM INFORMATION_SCHEMA.INDEXES
    WHERE TABLE_SCHEMA = '' AND INDEX_TYPE != 'PRIMARY_KEY'
  UNION ALL SELECT 'sequence', NAME FROM INFORMATION_SCHEMA.SEQUENCES
    WHERE SCHEMA = ''
  UNION ALL SELECT 'change stream', CHANGE_STREAM_NAME
    FROM INFORMATION_SCHEMA.CHANGE_STREAMS WHERE CHANGE_STREAM_SCHEMA = ''
  UNION ALL SELECT 'schema', SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA
    WHERE SCHEMA_NAME NOT IN ('', 'INFORMATION_SCHEMA', 'SPANNER_SYS')
  UNION ALL SELECT 'role', ROLE_NAME FROM INFORMATION_SCHEMA.ROLES
  UNION ALL SELECT 'constraint', CONSTRAINT_NAME
    FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = '' AND CONSTRAINT_TYPE IN ('FOREIGN KEY', 'CHECK')
      AND NOT STARTS_WITH(CONSTRAINT_NAME, 'CK_IS_NOT_NULL_')
  UNION ALL SELECT 'model', MODEL_NAME FROM INFORMATION_SCHEMA.MODELS
    WHERE MODEL_SCHEMA = ''
  UNION ALL SELECT 'property graph', PROPERTY_GRAPH_NAME
    FROM INFORMATION_SCHEMA.PROPERTY_GRAPHS
    WHERE PROPERTY_GRAPH_SCHEMA = '' AND PROPERTY_GRAPH_NAME != @graph
) WHERE LOWER(name) = LOWER(@graph)`;

// The key columns of each primary key and unique index on the tables whose
// lower-case names @tables lists, plus every matching table or view row from
// INFORMATION_SCHEMA.TABLES so exact stored schema and table letter case is
// always known even for views or indexless tables.
const SPANNER_UNIQUE_KEYS_SQL = `SELECT i.TABLE_SCHEMA, i.TABLE_NAME,
    i.INDEX_NAME, c.COLUMN_NAME
  FROM INFORMATION_SCHEMA.INDEXES AS i
  JOIN INFORMATION_SCHEMA.INDEX_COLUMNS AS c
    ON c.TABLE_CATALOG = i.TABLE_CATALOG AND c.TABLE_SCHEMA = i.TABLE_SCHEMA
    AND c.TABLE_NAME = i.TABLE_NAME AND c.INDEX_NAME = i.INDEX_NAME
    AND c.INDEX_TYPE = i.INDEX_TYPE
  WHERE i.IS_UNIQUE AND c.ORDINAL_POSITION IS NOT NULL
    AND LOWER(i.TABLE_NAME) IN UNNEST(@tables)
UNION ALL SELECT TABLE_SCHEMA, TABLE_NAME, '', ''
  FROM INFORMATION_SCHEMA.TABLES
  WHERE LOWER(TABLE_NAME) IN UNNEST(@tables)`;

// Matches Spanner's query-shape refusal when a SELECT list tries to return a
// top-level STRUCT or ARRAY<STRUCT> column, which property graph DDL allows.
const SPANNER_STRUCT_RETURN_RE =
    /Unsupported query shape:[\s\S]*(?:A struct value cannot be returned|returns a STRUCT value|null-valued (?:array of )?structs?|empty array where array elements are Structs|struct value also present in the final result|nested table defined in a sub-query may not be included in the query result more than once|ChildRow)/i;

function isSpannerStructReturnError(message: string|undefined): boolean {
  return message !== undefined && SPANNER_STRUCT_RETURN_RE.test(message);
}

// A Spanner type as Spanner writes it, such as `INT64` or `ARRAY<STRING>`.
function spannerTypeName(type: SpannerType|undefined): string {
  if (!type) return 'an unknown type';
  return type.code === 'ARRAY' ?
      `ARRAY<${spannerTypeName(type.arrayElementType)}>` :
      type.code;
}

// A column or name as Spanner stores it, decoded when backtick-quoted and
// lowercased, since Spanner compares column names ignoring case.
const storedName = (name: string) =>
    (name.startsWith('`') ?
         (decodeGoogleSqlQuotedIdentifier(name) ?? name.replace(/^`|`$/g, '')) :
         name)
        .toLowerCase();

// The live check of the graph that `model` deploys to `target`, before any
// write. It reads the database's schema, checks exact stored table and schema
// casing, rejects volatile functions and query parameters in property
// expressions, and plans a query of what each node and edge table reads so
// Spanner reports missing columns and invalid SQL. It also checks for a graph
// named like another object of its database, a key that no primary key or
// unique index backs, a property that two tables give different types, and an
// edge's join column whose type differs from the column it references. It
// changes nothing. `at` names the deployment. Returns one message per problem.
export async function validateSpannerGraph(
    at: string, model: SemanticModel, target: SpannerGraphTarget,
    spanner: SpannerClient): Promise<string[]> {
  let elements: GraphElement[];
  try {
    ({elements} =
         generateSpannerPropertyGraph(model, {graphName: target.graphName}));
  } catch {
    // Push reports why the graph cannot be generated.
    return [];
  }
  const name = `${target.project}/${target.instance}/${target.database}`;
  // Each table of the target database the graph reads, which push has
  // checked are all its tables.
  const tables =
      elements.filter(e => databaseOf(e.dataSource) === `spanner/${name}`);
  const failed = (what: string, res: {message?: string; status: number}) =>
      `${at}: could not ${what} Spanner database ${name} to check the graph ` +
      `before anything is written: ${storeMessage(res.message, res.status)}`;
  const opened = await spanner.createSession(
      target.project, target.instance, target.database);
  const session = opened.result?.name;
  if (!session) return [failed('open a session on', opened)];
  const word = entityWord(model);
  const label = (e: GraphElement) => e.kind === 'node' ?
      `the node table of ${word} '${e.name}'` :
      `the edge table of relationship '${e.name}'`;
  const errors: string[] = [];
  try {
    const named = await spanner.executeQuery(session, SPANNER_NAMES_SQL, {
      params: {graph: target.graphName},
      paramTypes: {graph: {code: 'STRING'}},
    });
    if (named.status !== 200) return [failed('read the schema of', named)];
    for (const [kind, found] of named.result?.rows ?? []) {
      errors.push(
          kind === 'property graph' ?
              `${at}: Spanner database ${name} already has a property graph ` +
                  `named '${found}'. Spanner cannot replace a property graph ` +
                  `under a different letter case; use '${found}' to replace ` +
                  `it, or rename the graph in the target.` :
              `${at}: Spanner database ${name} already has ${
                  kind === 'index' ? 'an' : 'a'} ${kind} named '${found}', ` +
                  `and a graph cannot share its name with another object of ` +
                  `its database, compared ignoring case; rename the graph ` +
                  `in the target.`);
    }

    // The table each element reads as written, its raw schema and table parts,
    // its lower-case table name, and its lower-case schema.table key.
    const tableOf = (e: GraphElement) => {
      const written = boundTable(e.dataSource, [], '', t => t);
      const parts = written.split('.');
      const rawSchema = parts.length > 1 ? parts[0] : '';
      const rawTable = parts[parts.length - 1];
      const lowerTable = rawTable.toLowerCase();
      const key = `${rawSchema.toLowerCase()}.${lowerTable}`;
      return {written, rawSchema, rawTable, name: lowerTable, key};
    };
    const keys = await spanner.executeQuery(session, SPANNER_UNIQUE_KEYS_SQL, {
      params: {tables: [...new Set(tables.map(e => tableOf(e).name))]},
      paramTypes: {tables: {code: 'ARRAY', arrayElementType: {code: 'STRING'}}},
    });
    if (keys.status !== 200) return [failed('read the schema of', keys)];
    // Exact stored schema and table names, plus unique index columns, by
    // lower-case schema.table key.
    const actualTables = new Map<string, {schema: string; table: string}>();
    const unique = new Map<string, Map<string, Set<string>>>();
    for (const [schema, table, index, column] of keys.result?.rows ?? []) {
      const schemaStr = String(schema);
      const tableStr = String(table);
      const key = `${schemaStr.toLowerCase()}.${tableStr.toLowerCase()}`;
      if (!actualTables.has(key)) {
        actualTables.set(key, {schema: schemaStr, table: tableStr});
      }
      const indexStr = String(index);
      const columnStr = String(column);
      if (!indexStr || !columnStr) continue;
      const indexes = unique.get(key) ?? new Map<string, Set<string>>();
      const columns = indexes.get(indexStr) ?? new Set<string>();
      indexes.set(indexStr, columns.add(columnStr.toLowerCase()));
      unique.set(key, indexes);
    }
    // Check exact table and schema letter case (skipping FK edges, which share
    // their backing node's source) and verify unique-key backing.
    const assocEdges = new Set(
        (model.relationships ?? []).filter(r => r.association).map(r => r.name));
    const caseChecked = new Set<string>();
    const keyChecked = new Set<string>();
    for (const e of tables) {
      const table = tableOf(e);
      const found = actualTables.get(table.key);
      if (found &&
          (found.schema !== table.rawSchema || found.table !== table.rawTable) &&
          (e.kind === 'node' || assocEdges.has(e.name))) {
        const tag = `${label(e)}\u0000${table.written}`;
        if (!caseChecked.has(tag)) {
          caseChecked.add(tag);
          const actual =
              found.schema ? `${found.schema}.${found.table}` : found.table;
          errors.push(
              `${at}: ${label(e)} names table '${table.written}', but ` +
              `Spanner database ${name} stores it as '${actual}'; Spanner ` +
              `DDL matches table names with exact letter case, so write ` +
              `'${actual}' in the source.`);
        }
      }
      const indexes = unique.get(table.key);
      const columns = e.key.map(storedName);
      const checked = `${table.key}\u0000${columns.join('\u0000')}`;
      if (!indexes || keyChecked.has(checked)) continue;
      keyChecked.add(checked);
      const backed = [...indexes.values()].some(
          index => [...index].every(c => columns.includes(c)));
      if (backed) continue;
      const written = `(${e.key.join(', ')})`;
      errors.push(
          `${at}: ${label(e)} is keyed by ${written}, but neither the ` +
          `primary key of table ${table.written} nor a unique index on it ` +
          `is made of those columns, so Spanner cannot prove the key ` +
          `unique. Key it by columns that hold the table's primary key, or ` +
          `create a unique index on ${written}.`);
    }

    // Check every property expression statically for volatile built-ins and
    // query parameters, recording reported parameters per element so PLAN
    // responses do not duplicate them.
    const reportedParamsByElement = new Map<GraphElement, Set<string>>();
    for (const e of tables) {
      const reportedParams = new Set<string>();
      reportedParamsByElement.set(e, reportedParams);
      for (const p of e.properties) {
        const fn = spannerVolatileFunction(p.sql);
        if (fn) {
          errors.push(
              `${at}: ${label(e)} property '${p.name}' calls volatile ` +
              `function '${fn}', which Spanner property graph DDL does not ` +
              `allow; use a deterministic expression.`);
        }
        const seenOnProp = new Set<string>();
        for (const param of referencedParameters(p.sql, 'SPANNER')) {
          const lower = param.toLowerCase();
          if (seenOnProp.has(lower)) continue;
          seenOnProp.add(lower);
          reportedParams.add(lower);
          errors.push(
              `${at}: ${label(e)} property '${p.name}' references query ` +
              `parameter '@${param}', which Spanner property graph DDL does ` +
              `not allow; replace it with a column or constant expression.`);
        }
      }
    }

    const recordUndeclared = (
        what: string,
        res: {result?: {metadata?: {undeclaredParameters?: {fields?: Array<{name?: string}>}}}},
        reportedParams: Set<string>) => {
      for (const f of res.result?.metadata?.undeclaredParameters?.fields ?? []) {
        if (!f.name) continue;
        const lower = f.name.toLowerCase();
        if (reportedParams.has(lower)) continue;
        reportedParams.add(lower);
        errors.push(
            `${at}: ${what} references query parameter '@${f.name}', which ` +
            `Spanner property graph DDL does not allow; replace it with a ` +
            `column or constant expression.`);
      }
    };

    const planError = (
        what: string, table: string, sql: string,
        res: {message?: string; status: number}) => {
      errors.push(
          `${at}: Spanner cannot read ${what} from table ${table}: ${
              followedBy(
                  storeMessage(res.message, res.status),
                  `kcmd asked Spanner to plan: ${sql}`)}`);
    };

    // The type Spanner gives each property, by its name in lower case.
    const typed = new Map<string, Array<{where: string; type: SpannerType}>>();
    // Plans a query of `read` on `table`, and gives the type Spanner gives
    // each text it reads, or undefined when Spanner refuses the batch query
    // for a reason other than top-level STRUCT return.
    const plan = async (
        what: string, table: string, read: string[],
        exprOf: ReadonlyMap<string, string>, reportedParams: Set<string>) => {
      // The table gets an alias the query does not name, since a name that
      // matches the table's own reads as its row and not as a column, as
      // `order` does in table `Order`.
      const texts = [...new Set(read)];
      const list = texts.join(', ');
      const sql = `SELECT ${list} FROM ${table} AS ${
          unusedName(list, 'kcmd_table')}`;
      const res = await spanner.executeQuery(session, sql, {plan: true});
      if (res.status === 200) {
        recordUndeclared(what, res, reportedParams);
        const fields = res.result?.metadata?.rowType?.fields ?? [];
        return new Map(texts.map((t, i) => [t, fields[i]?.type]));
      }
      if (!isSpannerStructReturnError(res.message)) {
        planError(what, table, sql, res);
        return undefined;
      }
      // Spanner refuses top-level STRUCT and ARRAY<STRUCT> return columns in
      // SELECT, though property graph DDL allows them as derived properties.
      // Plan each item alone so scalar columns keep their types and struct
      // expressions validate via `(<expr>) IS NULL`.
      const resolved = new Map<string, SpannerType|undefined>();
      for (const t of texts) {
        const itemSql = `SELECT ${t} FROM ${table} AS ${
            unusedName(t, 'kcmd_table')}`;
        const itemRes =
            await spanner.executeQuery(session, itemSql, {plan: true});
        if (itemRes.status === 200) {
          recordUndeclared(what, itemRes, reportedParams);
          resolved.set(t, itemRes.result?.metadata?.rowType?.fields?.[0]?.type);
          continue;
        }
        if (!isSpannerStructReturnError(itemRes.message)) {
          planError(what, table, itemSql, itemRes);
          continue;
        }
        const expr = exprOf.get(t) ?? t;
        const wrap = `(${expr}) IS NULL`;
        const nullSql = `SELECT ${wrap} FROM ${table} AS ${
            unusedName(wrap, 'kcmd_table')}`;
        const nullRes =
            await spanner.executeQuery(session, nullSql, {plan: true});
        if (nullRes.status === 200) {
          recordUndeclared(what, nullRes, reportedParams);
          resolved.set(t, undefined);
        } else {
          planError(what, table, nullSql, nullRes);
        }
      }
      return resolved;
    };
    const planned = new Map<GraphElement, Map<string, SpannerType|undefined>>();
    const emptyExprs = new Map<string, string>();
    for (const e of tables) {
      const exprOf = new Map(
          e.properties.map(p => [p.text, quoteColumnIfReserved(p.sql)]));
      const types = await plan(
          label(e), e.table, [
            ...e.properties.map(p => p.text), ...e.key,
            ...e.references.flatMap(r => r.from),
          ],
          exprOf, reportedParamsByElement.get(e)!);
      if (!types) continue;
      planned.set(e, types);
      for (const p of e.properties) {
        const type = types.get(p.text);
        if (!type) continue;
        const key = p.name.toLowerCase();
        typed.set(key, [...typed.get(key) ?? [], {where: label(e), type}]);
      }
      // Each SOURCE KEY and DESTINATION KEY column of an edge has the type of
      // the column it references, read by that node's own query when it can.
      for (const {entity, from: joined, columns} of e.references) {
        const node = tables.find(n => n.kind === 'node' && n.name === entity);
        if (!node) continue;
        const own = planned.get(node);
        const refTypes = own && columns.every(c => own.has(c)) ? own :
            await plan(
                `the columns relationship '${e.name}' references in ${
                    word} '${entity}'`,
                node.table, columns, emptyExprs,
                reportedParamsByElement.get(node)!);
        columns.forEach((ref, i) => {
          const from = types.get(joined[i]);
          const to = refTypes?.get(ref);
          if (!from || !to || JSON.stringify(from) === JSON.stringify(to)) {
            return;
          }
          errors.push(
              `${at}: relationship '${e.name}' joins column ${joined[i]} of ` +
              `table ${e.table}, of type ${spannerTypeName(from)}, to column ${
                  ref} of ${word} '${entity}', of type ${
                  spannerTypeName(to)}; Spanner needs each join column to ` +
              `have the type of the column it references. Join on columns ` +
              `of one type.`);
        });
      }
    }
    for (const [key, found] of typed) {
      if (new Set(found.map(f => JSON.stringify(f.type))).size < 2) continue;
      const property = elements.flatMap(e => e.properties)
                           .find(p => p.name.toLowerCase() === key)!.name;
      errors.push(
          `${at}: property '${property}' has ${
              listed(found.map(
                  f => `type ${spannerTypeName(f.type)} in ${f.where}`))}, ` +
          `but a Spanner graph gives a property one type. Cast the ` +
          `expressions to one type, or rename the fields.`);
    }
    return errors;
  } finally {
    // A leaked session expires on its own, so a failed delete is not reported.
    try {
      await spanner.deleteSession(session);
    } catch {
      // Nothing to report.
    }
  }
}


// Live pre-flight over an action's DML: asks the store the profile binds to
// parse, resolve and type-check every `sql` executor statement BEFORE the model
// is published, without executing any of it. A statement that names a table or
// column the database does not have fails the push instead of the first agent
// that calls the action.
//
// WHY THIS EXISTS AT PUSH AND NOWHERE ELSE. An action's statements are handed
// to the store verbatim -- unlike a metric, nothing translates the model's
// names into the binding's -- and kcmd does not execute actions. A statement is
// authored here, published here, and then run by somebody else's agent harness
// through the generated skill. Push is the last moment the authoring toolchain
// sees the text, so a check that does not happen here does not happen.
//
// WHY THE STORE AND NOT A NAME COMPARISON. The profile does hold the physical
// names, so an offline pass could catch `accountId` where the column is
// `account_id`. It could not catch the rest: a parameter placeholder or a
// function from the wrong dialect (every identifier correct, the statement
// still invalid), or a value assigned to a column of another type. Only the
// engine that will run the statement knows all three, and asking it also yields
// a better message than one assembled here -- both backends answer an unknown
// column with "Did you mean account_id?".
//
// The two backends differ only in the request that means "plan, do not run":
// Spanner takes `queryMode: PLAN` on a session (see SpannerClient.planDml),
// BigQuery takes `dryRun` on jobs.query. Neither writes anything.


// One `sql` executor statement awaiting its pre-flight, with everything a
// message about it needs.
interface PendingStatement {
  document: string;
  model: string;
  declaringModel: SemanticModel;
  action: Action;
  // 0-based position in the executor's `statements` list; reported 1-based.
  index: number;
  sql: string;
}


// Every `sql` executor statement in a model, in declaration order. A blank one
// is skipped: sqlExecutorErrors has already failed the push over it, and
// sending it would earn a second, less useful complaint from the store.
function pendingStatements({document, model}: LoadedModel): PendingStatement[] {
  const pending: PendingStatement[] = [];
  for (const action of model.actions ?? []) {
    if (action.executor?.kind !== 'sql') continue;
    const executor = action.executor as Extract<Executor, {kind: 'sql'}>;
    executor.sql.statements.forEach((sql, index) => {
      if (!sql.trim()) return;
      pending.push(
          {document, model: model.name, declaringModel: model, action, index, sql});
    });
  }
  return pending;
}


// The parameter types to send with one statement's pre-flight request, keyed by
// the name each parameter is declared with.
//
// `names` are the parameters the statement reads. Each binds a declared
// parameter as BigQuery and Spanner match names, without regard to case. Only
// those whose declared type maps to a store type we can state are sent. An
// `Opaque` type is exactly the case we cannot: it means the model does not
// know the type, so asserting one would invent a constraint the author never
// wrote. Those are left out and the store resolves them from context.
//
// Sending the types at all is optional -- a statement with no parameter types
// passes either backend's dry run, except that BigQuery types a parameter
// selected bare in INSERT ... SELECT as INT64. It is worth doing because it
// turns the action's DECLARED parameter types into a claim checked against the
// real column types, so a model that says `Float` where the column is a STRING
// fails here rather than on the first call. `codeFor` gives the store's type
// for a declared type.
function statementParameterTypes(
    action: Action, names: string[],
    codeFor = storeCodeFor): Record<string, string> {
  const declared = new Map(action.parameters.map(p => [p.name, p.type]));
  const types: Record<string, string> = {};
  for (const name of names) {
    const parameter = boundParameter(name, [...declared.keys()]);
    const type = parameter && declared.get(parameter);
    if (!type || type === 'Opaque') continue;
    types[parameter] = codeFor(type);
  }
  return types;
}

// BigQuery's type for a declared parameter type. BigQuery has DATETIME for
// `DateTime` and TIME for `Time`. Spanner has neither type and binds them as
// TIMESTAMP and STRING, as storeCodeFor returns.
function bigQueryCodeFor(type: string): string {
  if (type === 'DateTime') return 'DATETIME';
  if (type === 'Time') return 'TIME';
  return storeCodeFor(type);
}

// Store-specific parameter default errors for parameters referenced by
// `pending.sql`, deduplicated by declared parameter name.
function statementStoreDefaultErrors(
    pending: PendingStatement, names: string[],
    store: 'bigquery'|'spanner'): string[] {
  const byName = new Map(pending.action.parameters.map(p => [p.name, p]));
  const declared = [...byName.keys()];
  const seen = new Set<string>();
  const errors: string[] = [];
  for (const name of names) {
    const paramName = boundParameter(name, declared);
    if (!paramName || seen.has(paramName)) continue;
    seen.add(paramName);
    const param = byName.get(paramName)!;
    const declaringEntity = param.concept && param.field ?
        declaringEntityOf(pending.declaringModel, param.concept, param.field) :
        undefined;
    const error = storeDefaultError(param, store, declaringEntity);
    if (error) {
      errors.push(
          `action '${pending.action.name}' in model '${pending.model}' (${
              pending.document}): statement ${
              pending.index + 1} binds parameter '${
              param.name}' whose default '${param.default}' is invalid: ${
              error}`);
    }
  }
  return errors;
}


// The message for a statement the store refused. `store` names the database so
// a multi-profile push says which one answered.
function rejectedStatement(
    pending: PendingStatement, store: string, detail: string): string {
  return `action '${pending.action.name}' in model '${pending.model}' (${
             pending.document}): statement ${
             pending.index + 1} of its sql executor was rejected by ${store}: ${
             followedBy(
                 detail,
                 'Statements reach the store exactly as written, so every ' +
                     'table and column has to be the name the database uses.')}`;
}


// The Spanner arm. Each distinct database gets one session, reused across every
// statement bound to it and deleted at the end -- which also discards the
// read-write transactions PLAN had to begin and never committed. Returns one
// message per statement that failed to plan, empty when all pass.
export async function validateSpannerActionStatements(
    models: LoadedModel[], spanner: SpannerClient): Promise<string[]> {
  // Group by database so a model set sharing one target opens one session
  // rather than one per statement.
  const byDatabase = new Map<
      string, {target: SpannerGraphTarget, statements: PendingStatement[]}>();
  for (const loaded of models) {
    const statements = pendingStatements(loaded);
    if (!statements.length) continue;
    // The database an action writes to is the one this profile deploys its
    // graph to: on Spanner the published graph and the operational rows live in
    // the same database. A model with no Spanner target contributes nothing.
    const target = spannerGraphTargets(loaded.model).targets[0];
    if (!target) continue;
    const key = `${target.project}/${target.instance}/${target.database}`;
    const entry = byDatabase.get(key) ?? {target, statements: []};
    entry.statements.push(...statements);
    byDatabase.set(key, entry);
  }

  const errors: string[] = [];
  for (const {target, statements} of byDatabase.values()) {
    const toPlan: Array<{pending: PendingStatement; names: string[]}> = [];
    for (const pending of statements) {
      const names = referencedParameters(pending.sql);
      const defaultErrors =
          statementStoreDefaultErrors(pending, names, 'spanner');
      if (defaultErrors.length) {
        errors.push(...defaultErrors);
      } else {
        toPlan.push({pending, names});
      }
    }
    if (!toPlan.length) continue;
    const store = `Spanner database '${target.project}/${target.instance}/${
        target.database}'`;
    const opened = await spanner.createSession(
        target.project, target.instance, target.database);
    const session = opened.result?.name;
    if (!session) {
      // Reaching the database is the whole check, so failing to open a session
      // is reported rather than skipped: a push that could not verify its
      // statements must not proceed as though it had.
      errors.push(
          `could not open a session on ${store} to verify the sql executor ` +
          `statements in model '${toPlan[0].pending.model}' (${
              toPlan[0].pending.document}): ${
              storeMessage(opened.message, opened.status)}`);
      continue;
    }
    try {
      for (const {pending, names} of toPlan) {
        const types = statementParameterTypes(pending.action, names);
        const params: Record<string, null> = {};
        const paramTypes: Record<string, {code: string}> = {};
        for (const [name, code] of Object.entries(types)) {
          params[name] = null;
          paramTypes[name] = {code};
        }
        const res =
            await spanner.planDml(session, pending.sql, params, paramTypes);
        if (res.status === 200) continue;
        errors.push(rejectedStatement(
            pending, store, storeMessage(res.message, res.status)));
      }
    } finally {
      // Best effort, and the catch is what makes it one. A leaked session
      // expires on its own, while letting a cleanup failure escape would throw
      // away every statement error collected above and report a transport
      // problem as though the statements had never been checked.
      try {
        await spanner.deleteSession(session);
      } catch {
        // Nothing to say: the session is the store's to reclaim.
      }
    }
  }
  return errors;
}


// The BigQuery arm. Each statement is dry-run on jobs.query, billed to the same
// project the model's graph deploys to (a dry run scans nothing, but it still
// needs a project to run in). There is no session to manage: a dry run is a
// single stateless call. Returns one message per statement BigQuery refused.
//
// Note what this does NOT settle. BigQuery accepts DML against a native or
// managed table and refuses it against most external ones, and a dry run
// reports that refusal -- which is the point, because a real run would hit the
// same wall.
export async function validateBigQueryActionStatements(
    models: LoadedModel[], bq: BigQueryClient,
    defaultProject: string): Promise<string[]> {
  const errors: string[] = [];
  for (const loaded of models) {
    const statements = pendingStatements(loaded);
    if (!statements.length) continue;
    const project = billingProject(loaded.model, defaultProject);
    const store = `BigQuery (project '${project}')`;
    for (const pending of statements) {
      // BigQuery infers parameter types only when the request declares none,
      // so a statement that reads an untyped parameter declares none.
      const names = referencedParameters(pending.sql);
      const defaultErrors =
          statementStoreDefaultErrors(pending, names, 'bigquery');
      if (defaultErrors.length) {
        errors.push(...defaultErrors);
        continue;
      }
      const types =
          statementParameterTypes(pending.action, names, bigQueryCodeFor);
      const declared = pending.action.parameters.map(p => p.name);
      const untyped = names.some(name => {
        const parameter = boundParameter(name, declared);
        return !parameter || !Object.hasOwn(types, parameter);
      });
      const res = await bq.query(
          project, pending.sql, undefined, true, untyped ? {} : types);
      if (res.status === 200) continue;
      errors.push(rejectedStatement(
          pending, store, storeMessage(res.message, res.status)));
    }
  }
  return errors;
}
