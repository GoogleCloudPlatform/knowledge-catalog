// Push's checks of the SQL of each field and metric.

import {allMetrics, Entity, expressionDialectFor, expressionForDialect, Field, isOssie03Version, Metric, OSSIE_SQL, SemanticModel} from './ir';
import {article, entitiesWord, entityWord, expressionFormFor, extensionsKey, flavorOf, googleVersionOf, inheritedNoSqlProblems, messageVersion, noSqlProblemOf, noSqlReason, skipBigQueryAggWarning, writtenSource} from './loader';
import {declaredName, fieldCaseErrors, NameLookup, ossieIdentifier, qualifierCaseError, QuotedMatch, referenceAsWritten, upperAscii, upperQuotedSpellings} from './names';
import {declaredConceptFields, declaredFieldNames, EntityFieldNames, resolveInheritance, survivingEntities} from './resolve_inheritance';
import {boundDeclaration, DialectLoad, excludedMetricReason, expressionSources, fieldsOnTables, filterExcludedMetrics, firstEntityPerDatabase, noTextFor, possibleDialects, sourcesDialect, textsFor} from './resolve_profiles';
import {columnsForSource, columnsWithoutDialect, entitiesReached, entryQuotedMatch, fieldsNamed, fieldsReadOn, holdsSubquery, measureEntities, selfReferenceMessage} from './sql_expr_utils';
import {hashStartsComment} from './sql_identifiers';
import {EntityMetricsIndex, entityMetricsIndex, holdsOssieSqlError, isOssieAggSourceRef, OssieAggCall, ossieAggCalls, ossieColumns, ossieMetricSql, ossieSourceQualifierMatches, SqlColumn} from './sql_parser';

// A field of an entity, or a metric.
export type ExpressionItem = {entity: string; field: string}|{metric: string};

// A problem push reports, with the field or metric it is about, when it is
// about one.
export interface ExpressionProblem {
  item?: ExpressionItem;
  problem: string;
}

// What `build` returns, or nothing when the model's inheritance does not
// resolve.
//
// `resolvableFieldNames` and `declaredConcepts` both resolve inheritance, and
// resolving THROWS on an `extends` naming an entity the model does not declare,
// on a cycle, and on an ambiguously inherited field, rather than reporting it.
// The loader accepts such a model, a
// Knowledge-Catalog-only push reaches no graph leg to catch it, and a profile
// push can create one by pruning a supertype whole. A validation gate reports;
// it does not stack-trace, so every caller that resolves inheritance to answer
// a question comes through here and stands its own check down when the answer
// is unavailable. That is the same thing a pruned profile does. Standing down
// is not silence: validatePushRequirements reports the resolution failure once
// per model, so the larger problem is named and only the checks that depend on
// the resolved model go quiet.
export function ifResolvable<T>(build: () => T): T|undefined {
  try {
    return build();
  } catch {
    return undefined;
  }
}

// Each entity's field names (see declaredFieldNames), then each name in its
// `excludedFields` not listed yet, or nothing when the model's inheritance
// does not resolve. The added names list a leaf's own field that
// pruneUnavailable took off, so the expression checks do not report it as
// undeclared. Resolving clones, so a model that declares no inheritance is not
// resolved.
export function resolvableFieldNames(model: SemanticModel):
    ReadonlyMap<string, EntityFieldNames>|undefined {
  return ifResolvable(() => {
    const entities = model.entities ?? [];
    const excludedEntities = new Set(model.excludedEntities ?? []);
    const surviving = excludedEntities.size ?
        survivingEntities(entities, excludedEntities) :
        entities;
    if (surviving.some(e => e.extends?.length)) {
      resolveInheritance(
          excludedEntities.size ? {...model, entities: surviving} : model);
    }
    const excluded =
        new Map(entities.map(e => [e.name, e.excludedFields ?? []]));
    return new Map([...declaredFieldNames(model)].map(([name, fields]) => {
      const added = excluded.get(name)!;
      return [
        name,
        added.length ?
            {...fields, names: new NameLookup([...fields.names, ...added])} :
            fields,
      ];
    }));
  });
}

// Suffix appended when a quoted `source` qualifier uses a letter case other
// than upper case.
const QUOTED_SOURCE_CASE =
    `; in Ossie SQL, a quoted name matches 'source' only in upper case ` +
    `('"SOURCE"')`;

// Whether `qualifier` is quoted and spells `source` in a letter case other
// than upper case.
function quotedSourceCase(qualifier: string, quoted: boolean|undefined):
    boolean {
  return !!quoted && qualifier !== 'SOURCE' &&
      upperAscii(qualifier) === 'SOURCE';
}

// Push's checks of the SQL of each field and metric of `model`, written in
// `document`, each problem with the field or metric it is about:
//   - Reject a field or a metric with no SQL, as the loader does, since a
//     model built in memory skips the loader (see fieldNoSqlProblems and
//     metricNoSqlError).
// The rules below run when inheritance resolved cleanly:
//   - For each metric:
//     1. Unless it has no SQL, reject a metric with no `authoredEntity` when
//        its expressions, read together, reach no entity or more than one.
//     2. Reject when `authoredEntity ?? entity` does not name a declared
//        entity (runs on every push).
//     3. When `authoredEntity` is set and the expressions reference at least
//        one entity, at least one of those must be `authoredEntity`.
//     4. For every referenced entity, every field it is referenced with must
//        be declared or inherited on that entity (gated on `!fieldsPruned`,
//        and run before pruning).
//     5. Reject a column reference with no entity qualifier, or a qualified
//        reference whose qualifier is not a declared entity (including a
//        quoted one that spells a declared entity in another letter case), in
//        a metric expression.
//     6. Reject a metric whose name matches, ignoring case, a declared or
//        inherited field of `authoredEntity ?? entity`, since metrics and
//        fields on one entity share a namespace. This runs before pruning, so
//        a graph push catches it even when pruning drops either side.
//     7. Reject a text that holds a query, such as a subquery or a CTE, since
//        a metric reads fields. The rules above leave such a text out.
//     8. In 0.3.0, also check model-level `sql` for 3+-part paths (fields are
//        written `<word>.field`), bare `AGG(<word>.metric)` calls against
//        declared entity-scoped metrics (refusing modifiers and other `AGG`
//        forms), and entity-scoped metrics referenced outside `AGG`.
//   - For each field on each entity E:
//     - In 0.3.0, delegate to ossie03FieldProblems: reject any qualified path
//       in `sql`, any subquery/CTE, and any reference qualified by a declared
//       entity in BIGQUERY, SPANNER, or ANSI_SQL entries; keep other
//       `nonportable_dialects` opaque and skip 0.2.0dev sibling-field rules.
//     - In 0.2.0dev:
//       1. Reject any reference to an entity other than E, and a quoted
//          qualifier that spells a declared entity in another letter case.
//       2. For references to E itself, every field named must be declared or
//          inherited on E (gated on `!fieldsPruned`, and run before pruning).
//       3. Reject a field that names itself, directly or through other fields
//          of E, declared or inherited, since the graph renders a field that
//          names a sibling from that sibling's SQL (see selfReferenceCycles).
//       4. Reject a text that holds a query, since a field expression is a
//          scalar expression over its own dataset. Rules 1 and 2 leave such a
//          text out.
//
// Each name in a reference is matched with declaredName. For example,
// `Orders.AMOUNT` names field `amount` of entity `orders`. A quoted name that
// spells a declared entity or field in another letter case gets a message
// that says so (see qualifierCaseError and fieldCaseErrors).
//
// With `load.readWithoutDialect`, an ANSI_SQL text of tables whose dialect no
// lookup read is read as columnsWithoutDialect reads it in the dialects those
// tables may have, where it is otherwise skipped. A metric text that read
// leaves a name out of is then left out of the rules on which entities the
// text reaches. With or without `load.readWithoutDialect`, an ANSI_SQL text of
// such tables holds a query only when it holds one in each dialect they may
// have.
export function expressionProblems(
    model: SemanticModel, document: string, fieldsPruned = false,
    warnings: string[] = [], load: DialectLoad = {}): ExpressionProblem[] {
  const errors: ExpressionProblem[] = [];
  const word = entityWord(model);
  const excludedEntities = new Set(model.excludedEntities ?? []);
  errors.push(...fieldNoSqlProblems(model, document));
  const fieldsByEntity = resolvableFieldNames(model);
  if (!fieldsByEntity) {
    for (const {metric, owner, qualifiedName} of allMetrics(model)) {
      const anchor = owner?.name ?? metric.authoredEntity ?? metric.entity;
      if (anchor && excludedEntities.has(anchor)) continue;
      const noSql = metricNoSqlError(metric, model, document, owner?.name);
      if (noSql) errors.push({item: {metric: qualifiedName}, problem: noSql});
    }
    return errors;
  }
  const entityNames = [...fieldsByEntity.keys()];
  // The entity names each reference is matched against (see declaredName),
  // read once for the run. resolvableFieldNames gives each entity's field
  // names and the names a profile excludes on it, already read into a
  // NameLookup. It gives nothing when the hierarchy does not resolve.
  const entityLookup = new NameLookup(entityNames);
  const activeEntities = excludedEntities.size ?
      (model.entities ?? []).filter(e => !excludedEntities.has(e.name)) :
      (model.entities ?? []);
  const sourcesRead = sourcesDialect({entities: activeEntities});
  const dialectless = sourcesRead === null && !!load.readWithoutDialect;
  const impliedDialect = dialectless ? undefined : sourcesRead;
  // The text a database runs depends on its dialect, which `readWithoutDialect`
  // does not give, so the cycle check reads the sources' dialect as read.
  const cycles = selfReferences(
      model, sourcesRead, excludedEntities.size ? excludedEntities : undefined);
  const candidates =
      sourcesRead === null ? possibleDialects(activeEntities) : [];
  // The columns `text` reads, and whether the read left a name out.
  const ossie03 = isOssie03Version(model.version);
  const read = (text: string, dialect: string) => {
    if (dialect !== 'ANSI_SQL' || !dialectless) {
      return {
        columns: columnsForSource(text, dialect, impliedDialect, ossie03),
        skipped: false,
      };
    }
    const r = columnsWithoutDialect(text, candidates, ossie03);
    return {columns: r?.columns, skipped: !!r?.skipped};
  };
  // A 0.3.0 `sql` kcmd cannot read is refused (see validateOssieSql), so only
  // its dialect entries draw this warning, and the item gets one message.
  const addUnreadableWarning =
      (what: string, total: number, unread: string[]) => {
        const named = ossie03 ? unread.filter(d => d !== OSSIE_SQL) : unread;
        // A caller that looked up no table's dialect and did not set
        // readWithoutDialect reads no ANSI_SQL text when every table needs
        // the lookup, so it warns about none.
        const unreadDialects = impliedDialect === null ?
            named.filter(d => d !== 'ANSI_SQL') :
            named;
        if (!unreadDialects.length) return;
        if (unreadDialects.length === total) {
          warnings.push(
              `${what} in model '${model.name}' (${document}): kcmd could ` +
              `not read its SQL, so the fields it reads were not checked.`);
        } else {
          const listed = unreadDialects.map(d => `'${d}'`).join(', ');
          const entryText = unreadDialects.length === 1 ?
              'that entry reads' :
              'those entries read';
          warnings.push(
              `${what} in model '${model.name}' (${document}): kcmd could ` +
              `not read its ${listed} SQL, so the fields ${entryText} were ` +
              `not checked.`);
        }
      };

  // Fields declared on excluded entities or listed in `excludedFields` on a
  // parent that at least one active concrete subtype inherits un-overridden
  // still flow into emitted DDL.
  const hasFieldExclusions =
      excludedEntities.size > 0 ||
      (model.entities ?? []).some(e => e.excludedFields?.length);
  const inheritedExcludedFields = hasFieldExclusions ?
      activeInheritedExcludedFields(
          model, excludedEntities, activeEntities, fieldsByEntity) :
      undefined;
  for (const entity of model.entities ?? []) {
    const isExcluded = excludedEntities.has(entity.name);
    const others = entityNames.filter(n => n !== entity.name);
    const knownFields = fieldsByEntity.get(entity.name)!.names;
    const activeExcluded = inheritedExcludedFields?.get(entity.name);
    const fieldsToCheck = isExcluded ?
        (entity.fields ?? []).filter(f => activeExcluded?.has(f.name)) :
        (entity.fields ?? []).filter(
            f => !entity.excludedFields?.includes(f.name) ||
                activeExcluded?.has(f.name));
    for (const field of fieldsToCheck) {
      const item = {entity: entity.name, field: field.name};
      if (ossie03) {
        const fieldErrors: string[] = [];
        const {total, unreadDialects} = ossie03FieldProblems({
          field,
          entityName: entity.name,
          entityNames,
          version: model.version,
          where: `field '${entity.name}.${field.name}' in model '${
              model.name}' (${document})`,
          word,
          sourcesRead,
          candidates,
          read,
          errors: fieldErrors,
        });
        addUnreadableWarning(
            `field '${entity.name}.${field.name}'`, total, unreadDialects);
        errors.push(...fieldErrors.map(problem => ({item, problem})));
        continue;
      }
      // A text with no SQL has nothing to read, so it gets no warning.
      const sources = expressionSources(field).filter(
          s => noSqlReason(
                   s.text, s.dialect,
                   s.dialect === OSSIE_SQL ? undefined : entity.name,
                   entryQuotedMatch(model.version, s.dialect)) === undefined);
      const entryColumns:
          Array<{columns: readonly SqlColumn[]; quotedMatch: QuotedMatch}> = [];
      const unreadDialects: string[] = [];
      const queried: string[] = [];
      for (const {text, dialect} of sources) {
        if (holdsSubquery(text, dialect, sourcesRead, candidates)) {
          queried.push(dialect);
          continue;
        }
        const {columns} = read(text, dialect);
        if (!columns) {
          unreadDialects.push(dialect);
          continue;
        }
        entryColumns.push(
            {columns, quotedMatch: entryQuotedMatch(model.version, dialect)});
      }
      addUnreadableWarning(
          `field '${entity.name}.${field.name}'`, sources.length,
          unreadDialects);
      if (queried.length) {
        errors.push({item, problem: queryProblem(
            `field '${entity.name}.${field.name}' in model '${model.name}' (${
                document})`, queried, word) + '.'});
      }
      for (const other of others) {
        const otherFields = fieldsByEntity.get(other)?.names;
        const firstRef = entryColumns
            .flatMap(({columns, quotedMatch}) =>
                fieldsReadOn(columns, other, otherFields, quotedMatch))[0];
        if (firstRef !== undefined) {
          errors.push({item, problem:
              `field '${entity.name}.${field.name}' in model '${
                  model.name}' (${document}) references ${word} '${
                  other}' ('${other}.${
                  firstRef}'); a field expression may only reference its ` +
              `own ${word} '${
                  entity.name}' or unqualified columns of its backing ` +
              `table.`});
        }
      }
      const where = `field '${entity.name}.${field.name}' in model '${
          model.name}' (${document})`;
      errors.push(...[...new Set(entryColumns.flatMap(
          ({columns, quotedMatch}) => columns.flatMap(
              c => qualifierCaseError(where, c, entityLookup, word, quotedMatch) ??
                  [])))]
          .map(problem => ({item, problem})));
      if (!fieldsPruned) {
        const reportedRefs = new Set<string>();
        for (const {columns, quotedMatch} of entryColumns) {
          for (const ref of fieldsReadOn(
                   columns, entity.name, knownFields, quotedMatch)) {
            if (reportedRefs.has(ref)) continue;
            const unmatched = columns.some(
                c => c.name === ref && c.qualifier !== undefined &&
                    declaredName(
                        c.qualifier, c.quotedQualifier, [entity.name],
                        quotedMatch) !== undefined &&
                    declaredName(
                        c.name, c.quotedName, knownFields, quotedMatch) ===
                        undefined);
            if (!unmatched) continue;
            reportedRefs.add(ref);
            // Every entry's way of writing the name, each read by its own
            // matching, so two entries that miscase it differently each get
            // their line.
            const cased = [...new Set(entryColumns.flatMap(
                e => fieldCaseErrors(
                    where, e.columns, entity.name, ref, knownFields,
                    e.quotedMatch)))];
            errors.push(
                ...(cased.length ? cased : [
                     `${where} references '${entity.name}.${ref}', which is ` +
                     `not a declared or inherited field of '${entity.name}'.`
                   ]).map(problem => ({item, problem})));
          }
        }
      }
    }
    // Each cycle once, though it may be read in several texts.
    const reported = new Set<string>();
    for (const {cycle, dialect} of cycles.filter(
             c => c.entity === entity.name)) {
      if (reported.has(JSON.stringify(cycle))) continue;
      reported.add(JSON.stringify(cycle));
      errors.push({
        item: {entity: entity.name, field: cycle[0]},
        problem: selfReferenceMessage(
                     entity.name, cycle,
                     ` in model '${model.name}' (${document})`, dialect,
                     word) +
            '.',
      });
    }

    // Entity-scoped metrics of `entity` (0.3.0).
    if (!isExcluded && entity.metrics?.length) {
      checkEntityMetrics(
          entity, knownFields, fieldsByEntity, model, document, word,
          fieldsPruned, impliedDialect, sourcesRead, candidates, read,
          addUnreadableWarning, errors);
    }
  }

  const excludedEntityLookup =
      excludedEntities.size ? new NameLookup(excludedEntities) : undefined;
  const entityOfMetric =
      new Map((model.metrics ?? []).map(m => [m.name, m.entity]));
  const metricNames = new NameLookup(entityOfMetric.keys());
  const entityMetrics =
      ossie03 ? entityMetricsIndex(model.entities) : undefined;
  for (const metric of model.metrics ?? []) {
    const item = {metric: metric.name};
    const where =
        `metric '${metric.name}' in model '${model.name}' (${document})`;
    const authored = metric.authoredEntity;
    const anchor = authored ?? metric.entity;
    if (excludedEntityLookup &&
        excludedMetricReason(
            metric, anchor, [], [], false, sourcesRead, excludedEntities,
            excludedEntityLookup, candidates, model, undefined,
            entityMetrics) !== undefined) {
      continue;
    }
    // Whether `written`, read where a field belongs, names another metric of
    // the model: qualified with `on`, that metric's entity, or unqualified
    // and no field of this metric's entity, declared or inherited. A name
    // names a metric or a field as declaredName matches it, and `quoted`
    // says whether the text quotes it. A metric cannot read another metric,
    // so each such metric gets one message, with no advice on how to name a
    // field.
    const metricsRead = new Set<string>();
    const readsMetric =
        (written: string, quoted: boolean|undefined, on?: string,
         quotedMatch: QuotedMatch = 'exact') => {
      const name = declaredName(written, quoted, metricNames, quotedMatch);
      if (name === undefined || name === metric.name) return false;
      if (on === undefined ?
              anchor !== undefined &&
                  declaredName(
                      written, quoted,
                      fieldsByEntity.get(anchor)?.names ?? [], quotedMatch) !==
                      undefined :
              entityOfMetric.get(name) !== on) {
        return false;
      }
      if (!metricsRead.has(name)) {
        metricsRead.add(name);
        errors.push({item, problem:
            `${where}: '${name}' is a metric, and a metric over ` +
            `other metrics is not supported in this version; write the ` +
            `expression of '${name}' in its place.`});
      }
      return true;
    };
    const sources = expressionSources(metric);
    // A text with no SQL has nothing to read, so it gets no warning.
    const readable =
        sources.filter(s => noSqlReason(s.text, s.dialect) === undefined);
    const allColumns: SqlColumn[] = [];
    const entryColumns: Array<{
      columns: readonly SqlColumn[];
      quotedMatch: QuotedMatch;
      reached?: string[];
    }> = [];
    const aggErrors = new Set<string>();
    const bareEntityMetrics = new Set<string>();
    let hasAggCalls = false;
    let hasInvalidAgg = false;
    const longPaths: string[] = [];
    const unreadDialects: string[] = [];
    const queried: string[] = [];
    // Whether the read left a name out of a text.
    let partial = false;
    for (const {text, dialect} of readable) {
      if (holdsSubquery(text, dialect, sourcesRead, candidates)) {
        queried.push(dialect);
        partial = true;
        continue;
      }
      if (ossie03 && dialect === OSSIE_SQL) {
        const parsed = ossieMetricSql(text, entityMetrics!);
        if (!parsed) {
          unreadDialects.push(dialect);
          continue;
        }
        // Model-scoped metric `sql` takes 2-part `dataset.field` names and
        // bare `AGG(dataset.metric)` calls.
        for (const path of parsed.long) {
          if (!longPaths.includes(path)) longPaths.push(path);
        }
        if (parsed.aggRefs.length > 0 || parsed.invalidAggCalls.length > 0) {
          hasAggCalls = true;
        }
        for (const agg of parsed.invalidAggCalls) {
          hasInvalidAgg = true;
          const problem = modelAggError(
              where, agg, word, entityMetrics!, fieldsByEntity, metricNames,
              model.name);
          if (!aggErrors.has(problem)) {
            aggErrors.add(problem);
            errors.push({item, problem});
          }
        }
        for (const col of parsed.columns) {
          if (col.qualifier === undefined) continue;
          const entity = declaredName(
              col.qualifier, col.quotedQualifier, entityLookup, 'upper');
          if (entity === undefined ||
              declaredName(col.name, col.quotedName, fieldsByEntity.get(entity)!.names, 'upper') !== undefined) {
            continue;
          }
          const em = declaredName(
              col.name, col.quotedName, entityMetrics!.metricsByEntity.get(entity) ?? [], 'upper');
          if (em === undefined) continue;
          const key = `${entity}.${em}`;
          const host = col.forbidsAggHost;
          const dedupe = `${key}\0${host ?? ''}`;
          if (!bareEntityMetrics.has(dedupe)) {
            bareEntityMetrics.add(dedupe);
            const aggForm =
                `AGG(${ossieIdentifier(entity)}.${ossieIdentifier(em)})`;
            errors.push({
              item,
              problem: host ?
                  `${where}: '${key}' is ${article(word)} ${
                      word}-scoped metric; it is already aggregated and ` +
                      `cannot be used inside ${host}. Use ${aggForm} outside ` +
                      `${host}.` :
                  `${where}: '${key}' is ${article(word)} ${
                      word}-scoped metric; write ${aggForm}.`,
            });
          }
        }
        entryColumns.push({
          columns: parsed.columns,
          quotedMatch: entryQuotedMatch(model.version, dialect),
          reached: parsed.reached,
        });
        allColumns.push(...parsed.columns);
        continue;
      }
      const {columns, skipped} = read(text, dialect);
      if (!columns) {
        unreadDialects.push(dialect);
        continue;
      }
      partial ||= skipped;
      entryColumns.push(
          {columns, quotedMatch: entryQuotedMatch(model.version, dialect)});
      allColumns.push(...columns);
    }
    addUnreadableWarning(
        `metric '${metric.name}'`, readable.length, unreadDialects);
    if (queried.length) {
      errors.push({item, problem: queryProblem(where, queried, word, true) + '.'});
    }
    for (const path of longPaths) {
      errors.push({
        item,
        problem: `${where}: '${path}' in its 'sql' has more than two parts; a ` +
            `metric's 'sql' references fields as '${word}.field'.`,
      });
    }

    const reached: string[] = [];
    for (const entry of entryColumns) {
      for (const e of entry.reached ??
           entitiesReached(entry.columns, entityLookup, entry.quotedMatch)) {
        if (!reached.includes(e)) reached.push(e);
      }
    }

    const collision = metricFieldCollisionError(
        metric, anchor, fieldsByEntity, model, document);
    if (collision) errors.push({item, problem: collision});

    // An anchor does not make up for missing SQL: the graph would drop the
    // metric.
    const noSql = metricNoSqlError(metric, model, document);
    if (noSql) {
      errors.push({item, problem: noSql});
    } else if (
        !partial &&
        (!authored && unreadDialects.length === 0 && longPaths.length === 0 &&
             !hasAggCalls && allColumns.length === 0 ||
         !authored && !hasInvalidAgg && reached.length > 1)) {
      const version = messageVersion(model);
      const fixHint = version !== undefined && flavorOf(version) === 'ossie' ?
          `set 'entity' in a GOOGLE ${extensionsKey(version)} block on the ` +
          `metric (or use version '${googleVersionOf(version)}' and set ` +
          `'entity' on the metric) or scope its expression to one ${word}.` :
          `set 'entity' on the metric or scope its expression to one ${word}.`;
      errors.push({item, problem:
          `${where} has no 'entity' anchor and its expression${
              reached.length === 0 ?
                  ` reaches no declared ${word}` :
                  ` reaches multiple ${entitiesWord(model)} (${
                      reached.join(', ')})`}, ` +
          `so it does not resolve to a single ${word}; ${fixHint}`});
    }

    if (anchor !== undefined && !fieldsByEntity.has(anchor)) {
      errors.push({item, problem: `${where}: ${word} '${anchor}' is not declared in the model.`});
    }

    if (!partial && longPaths.length === 0 && !hasInvalidAgg &&
        authored !== undefined && fieldsByEntity.has(authored) &&
        reached.length > 0 && !reached.includes(authored)) {
      errors.push({item, problem:
          `${where} is anchored to ${word} '${authored}', but its expression only references ${
              reached.map(e => `'${e}'`).join(', ')}; the anchor contradicts the SQL.`});
    }

    if (!fieldsPruned) {
      for (const entityName of reached) {
        const knownFields = fieldsByEntity.get(entityName)!.names;
        const reportedRefs = new Set<string>();
        const entries = entryColumns.flatMap(({columns, quotedMatch}) =>
            fieldsReadOn(columns, entityName, knownFields, quotedMatch)
                .map(ref => ({ref, columns, quotedMatch})));
        for (const {ref, columns, quotedMatch} of entries) {
          if (reportedRefs.has(ref)) continue;
          // Each way the text quotes the name where it names no field. A
          // metric's name quoted in another case reads no metric, so each way
          // is read on its own.
          const quotings = new Set(
              columns
                  .filter(
                      c => c.name === ref && c.qualifier !== undefined &&
                          declaredName(
                              c.qualifier, c.quotedQualifier, [entityName],
                              quotedMatch) !== undefined &&
                          declaredName(c.name, c.quotedName, knownFields,
                                       quotedMatch) === undefined)
                  .map(c => c.quotedName));
          if (!quotings.size) continue;
          const readsNoMetric = [...quotings].filter(
              q => !(ossie03 && quotedMatch === 'upper' &&
                     declaredName(
                         ref, q,
                         entityMetrics!.metricsByEntity.get(entityName) ?? [],
                         'upper') !== undefined) &&
                  !readsMetric(ref, q, entityName, quotedMatch));
          if (readsNoMetric.length) {
            reportedRefs.add(ref);
            // Every entry's way of writing the name, as for a field.
            const cased = [...new Set(entryColumns.flatMap(
                e => fieldCaseErrors(
                    where, e.columns, entityName, ref, knownFields,
                    e.quotedMatch)))];
            errors.push(
                ...(cased.length ? cased : [
                     `${where}: expression references '${entityName}.${
                         ref}', but ${word} '${entityName}' has no field '${
                         ref}'; metric expressions must reference declared ` +
                     `fields, not physical columns.`
                   ]).map(problem => ({item, problem})));
          }
        }
      }
    }

    // Each message given. A column gets a message unless one with the same
    // text is given, as a field's columns do.
    const said = new Set<string>();
    const tagged = entryColumns.flatMap(
        ({columns, quotedMatch}) => columns.map(col => ({col, quotedMatch})));
    for (const {col, quotedMatch} of tagged) {
      if (col.qualifier !== undefined &&
          (declaredName(col.qualifier, col.quotedQualifier, entityLookup,
                        quotedMatch) !== undefined ||
           (!fieldsByEntity.has(anchor ?? '') && col.qualifier === anchor))) {
        continue;
      }
      const token = col.qualifier !== undefined ?
          `${col.qualifier}.${col.name}` :
          col.name;
      const problem = col.qualifier === undefined ?
          (readsMetric(col.name, col.quotedName, undefined, quotedMatch) ?
               undefined :
               `${where}: '${token}' must be written as '${word}.field'; ` +
                   `a metric reads fields, never columns.`) :
          qualifierCaseError(where, col, entityLookup, word, quotedMatch) ??
              `${where}: '${token}' has qualifier '${col.qualifier}', which ` +
                  `is not a declared ${word} in model '${model.name}'; ` +
                  `write '${word}.field' starting with a declared ${word}.`;
      if (problem !== undefined && !said.has(problem)) {
        said.add(problem);
        errors.push({item, problem});
      }
    }
  }
  return errors;
}

// Checks a 0.3.0 field's expressions. Refuses subqueries and CTEs in every
// entry, refuses qualified references in `sql`, refuses references qualified by
// a declared entity in BIGQUERY, SPANNER, or ANSI_SQL entries (which graph DDL
// emits verbatim), and records unreadable dialect entries via `onUnread` and
// the returned `unreadDialects`. Shared by expressionProblems and
// validateProfileCompleteness.
export function ossie03FieldProblems(opts: {
  field: Parameters<typeof expressionSources>[0];
  entityName: string;
  entityNames: readonly string[];
  version: SemanticModel['version'];
  where: string;
  word: 'entity'|'dataset';
  sourcesRead: string|null|undefined;
  candidates: readonly string[];
  read: (text: string, dialect: string) => {columns?: readonly SqlColumn[]};
  skipAnsiWithoutDialect?: boolean;
  onUnread?: (dialect: string) => void;
  period?: boolean;
  errors: string[];
}): {total: number; unreadDialects: string[]} {
  const {
    field, entityName, entityNames, version, where, word, sourcesRead,
    candidates, read, skipAnsiWithoutDialect, onUnread, period = true, errors,
  } = opts;
  const end = period ? '.' : '';
  const sources = expressionSources(field).filter(
      s => noSqlReason(s.text, s.dialect) === undefined);
  const unreadDialects: string[] = [];
  const queried: string[] = [];
  for (const {text, dialect} of sources) {
    if (holdsSubquery(text, dialect, sourcesRead, candidates)) {
      queried.push(dialect);
      continue;
    }
    if (dialect === OSSIE_SQL) {
      const parsed = ossieColumns(text);
      if (!parsed) continue;
      for (const path of new Set(parsed.qualified)) {
        errors.push(
            `${where} references '${path}' in its 'sql'; a field's 'sql' ` +
            `takes unqualified column names; write struct paths in ` +
            `'nonportable_dialects' instead of 'sql'${end}`);
      }
      continue;
    }
    if (skipAnsiWithoutDialect && dialect === 'ANSI_SQL' &&
        sourcesRead === null) {
      continue;
    }
    const {columns} = read(text, dialect);
    if (columns === undefined) {
      unreadDialects.push(dialect);
      onUnread?.(dialect);
      continue;
    }
    const upper = dialect.toUpperCase();
    if (upper === 'BIGQUERY' || upper === 'SPANNER' || upper === 'ANSI_SQL') {
      // An ANSI_SQL field entry runs verbatim in the graph engine when no
      // engine-specific entry is present, so match quoted entity qualifiers in
      // the dialect the sources are read in (such as anyCase for BigQuery and
      // Spanner).
      const mode = entryQuotedMatch(
          version, upper === 'ANSI_SQL' && sourcesRead ? sourcesRead : dialect);
      const seenOwn = new Set<string>();
      const seenOther = new Set<string>();
      for (const c of columns) {
        if (c.qualifier === undefined) continue;
        const matched =
            declaredName(c.qualifier, c.quotedQualifier, entityNames, mode);
        if (matched === undefined) continue;
        if (matched === entityName) {
          const ref = c.path ?? c.written ?? `${c.qualifier}.${c.name}`;
          if (seenOwn.has(ref)) continue;
          seenOwn.add(ref);
          errors.push(
              `${where} references '${ref}' in its '${dialect}' expression; ` +
              `a field expression reads columns of its own ${word}'s table ` +
              `without qualifying them with '${matched}.'${end}`);
        } else {
          if (seenOther.has(matched)) continue;
          seenOther.add(matched);
          errors.push(
              `${where} references ${word} '${matched}' in its '${dialect}' ` +
              `expression; a field expression may only read columns of its ` +
              `own ${word}'s table${end}`);
        }
      }
    }
  }
  if (queried.length) {
    errors.push(queryProblem(where, queried, word) + end);
  }
  return {total: sources.length, unreadDialects};
}

// The problem of `what`, a field, or a metric when `metric` is set, whose
// texts in `dialects` hold a query. `word` is what the message calls an
// entity, as entityWord gives it.
export function queryProblem(
    what: string, dialects: string[], word: 'entity'|'dataset',
    metric = false): string {
  const rule = metric ?
      'a metric reads fields, so its expression may not hold a subquery or ' +
          'a CTE' :
      `a field expression is a scalar expression over its own ${word}, so ` +
          'it may not hold a subquery or a CTE';
  return `${what}: its ${dialects.map(d => `'${d}'`).join(', ')} SQL holds ` +
      `a query; ${rule}`;
}

// Why each field of `model` holds no SQL, in the loader's words. Each field
// is read on the entity that declares it, and each field an entity inherits
// is read on that entity, as the loader does. An association's field is an
// edge property, read on its relationship.
function activeInheritedExcludedFields(
    model: SemanticModel, excludedEntities: ReadonlySet<string>,
    activeEntities: readonly Entity[],
    fieldsByEntity: ReadonlyMap<string, EntityFieldNames>):
    Map<string, Set<string>> {
  const survivingModel = {
    ...model,
    entities: survivingEntities(model.entities ?? [], excludedEntities),
  };
  const excludedFieldsByEntity = new Map(
      (model.entities ?? [])
          .filter(e => e.excludedFields?.length)
          .map(e => [e.name, new Set(e.excludedFields)]));
  const out = new Map<string, Set<string>>();
  for (const active of activeEntities) {
    if (active.abstract) continue;
    const excludedOnActive = new Set(active.excludedFields ?? []);
    for (const fname of fieldsByEntity.get(active.name)?.inherited ?? []) {
      if (excludedOnActive.has(fname)) continue;
      const decl = boundDeclaration(survivingModel, active.name, fname);
      if (decl && decl.owner !== active.name &&
          (excludedEntities.has(decl.owner) ||
           excludedFieldsByEntity.get(decl.owner)?.has(fname))) {
        let set = out.get(decl.owner);
        if (!set) {
          set = new Set();
          out.set(decl.owner, set);
        }
        set.add(fname);
      }
    }
  }
  return out;
}

function fieldNoSqlProblems(
    model: SemanticModel, document: string): ExpressionProblem[] {
  const form = expressionFormFor(model.version);
  const where = `in model '${model.name}' (${document})`;
  const excluded = new Set(model.excludedEntities ?? []);
  const surviving = excluded.size ?
      {...model, entities: survivingEntities(model.entities ?? [], excluded)} :
      model;
  const activeEntities = excluded.size ?
      (model.entities ?? []).filter(e => !excluded.has(e.name)) :
      (model.entities ?? []);
  const hasFieldExclusions =
      excluded.size > 0 ||
      (model.entities ?? []).some(e => e.excludedFields?.length);
  const inheritedExcluded = hasFieldExclusions ?
      activeInheritedExcludedFields(
          model, excluded, activeEntities, declaredFieldNames(surviving)) :
      undefined;
  const errors: ExpressionProblem[] = [];
  for (const e of model.entities ?? []) {
    const activeExcluded = inheritedExcluded?.get(e.name);
    const fields = excluded.has(e.name) ?
        (e.fields ?? []).filter(f => activeExcluded?.has(f.name)) :
        (e.fields ?? []).filter(
            f => !e.excludedFields?.includes(f.name) ||
                activeExcluded?.has(f.name));
    for (const f of fields) {
      const problem = noSqlProblemOf(f, e.name, form, true);
      if (problem) {
        const suffix = holdsOssieSqlError(problem) ?
            '.' :
            form === '0.3' ?
            e.abstract ?
            `; remove 'expression', since an abstract entity has no table.` :
            `; write the field's SQL.` :
            `; write the field's SQL, or remove 'expression' to leave the ` +
                `field unbound.`;
        errors.push({item: {entity: e.name, field: f.name}, problem:
            `field '${e.name}.${f.name}' ${where}: ${problem}${suffix}`});
      }
    }
  }
  if (!isOssie03Version(model.version) &&
      (surviving.entities ?? []).some(e => e.extends?.length)) {
    const concepts = ifResolvable(() => declaredConceptFields(surviving));
    const inherited = concepts ?
        inheritedNoSqlProblems(
            (surviving.entities ?? []).filter(e => !excluded.has(e.name)),
            concepts,
            (f, entity) => noSqlProblemOf(f, entity, form, true),
            entityWord(model)) :
        [];
    for (const problem of inherited) {
      errors.push(
          {problem: `model '${model.name}' (${document}): ${problem}.`});
    }
  }
  for (const rel of model.relationships ?? []) {
    if (excluded.has(rel.source.entity) ||
        excluded.has(rel.destination.entity)) {
      continue;
    }
    for (const f of rel.association?.fields ?? []) {
      const problem = noSqlProblemOf(f, rel.name, form, true);
      if (problem) {
        const suffix = holdsOssieSqlError(problem) ?
            '.' :
            `; write the field's SQL.`;
        errors.push({problem:
            `relationship '${rel.name}' field '${f.name}' ${where}: ${
                problem}${suffix}`});
      }
    }
  }
  return errors;
}

// Each field that names itself, with the fields it names itself through and
// the texts read, as written by the entities that bind them. Each concrete
// entity is read with the fields its table runs, declared and inherited, as
// the graph renders them, so a binding no table runs, such as an abstract
// supertype's that every subtype restates, forms no cycle. A cycle is the
// concrete entity's when it binds a field of the cycle. Otherwise it is the
// cycle of the ancestor where it forms: of those that bind its fields, the one
// with the most ancestors. An inherited text is read in `impliedDialect`, as
// the runtime reads it. A dialect in which `#` starts a comment is read with
// BigQuery's rules, which also start a comment at `#`. A cycle gives `dialect`
// when all the texts that form it, in every dialect read, are written in that
// one dialect.
export function selfReferences(
    model: SemanticModel, impliedDialect: string|null|undefined,
    excludedEntities?: ReadonlySet<string>):
    Array<
        {entity: string; cycle: string[]; texts: string[]; dialect?: string}> {
  if (isOssie03Version(model.version)) return [];
  const inheritedReading =
      impliedDialect && !hashStartsComment(impliedDialect) ? impliedDialect :
                                                             undefined;
  const resolveModel = excludedEntities?.size ?
      {...model, entities: survivingEntities(model.entities ?? [], excludedEntities)} :
      model;
  const resolvedByName = new Map(
      (ifResolvable(
           () => resolveInheritance(
                     resolveModel, inheritedReading, {requalify: true})
                     .model.entities) ??
       resolveModel.entities ?? [])
          .map(e => [e.name, e]));
  const depth = (name: string) =>
      resolvedByName.get(name)?.extends?.length ?? 0;
  // Each cycle, by its entity, fields and texts.
  const found =
      new Map<string, {entity: string; cycle: string[]; texts: string[]}>();
  // The dialects each cycle's texts are written in, by its entity and fields.
  const written = new Map<string, Set<string>>();
  for (const e of model.entities ?? []) {
    if (e.abstract || excludedEntities?.has(e.name)) continue;
    const resolved = resolvedByName.get(e.name) ?? e;
    for (const {cycle, dialect} of selfReferenceCycles(
             resolved, impliedDialect)) {
      const owners = cycle.map(
          n => boundDeclaration(model, e.name, n) ??
              {owner: e.name, field: resolved.fields.find(f => f.name === n)!});
      const entity = owners.some(o => o.owner === e.name) ?
          e.name :
          owners.map(o => o.owner).reduce(
              (a, b) => depth(b) > depth(a) ? b : a);
      const texts = owners.map(o => textsFor(o.field, dialect)[0]?.text ?? '');
      const key = JSON.stringify({entity, cycle, texts});
      if (!found.has(key)) found.set(key, {entity, cycle, texts});
      // Each text is written in `dialect`, or is the ANSI_SQL text of a field
      // with no text in it.
      const byCycle = JSON.stringify({entity, cycle});
      written.set(byCycle, new Set([
        ...written.get(byCycle) ?? [],
        ...owners.map(
            o => expressionSources(o.field).some(s => s.dialect === dialect) ?
                dialect :
                'ANSI_SQL'),
      ]));
    }
  }
  return [...found.values()].map(c => {
    const [dialect, ...others] =
        written.get(JSON.stringify({entity: c.entity, cycle: c.cycle}))!;
    return others.length ? c : {...c, dialect};
  });
}

// The fields of `entity`, an entity with the fields its table runs, that name
// themselves, directly or through other fields of `entity`, each as the cycle
// it starts: the field, then the fields it names itself through, with the
// dialect read. The graph renders a field that names a sibling as
// `<entity>.<field>` from that sibling's own SQL, so a field that reaches
// itself that way has no SQL to render. A field expression that writes its own
// column as `<entity>.<field>` names itself too: write the bare column
// instead. Each field gives the text a database of the sources' dialect runs
// (see textsFor), so a text no such database runs forms no cycle. With no
// dialect known, each dialect a text is written in is read on its own, from
// the text a database of that dialect runs, so two texts that no one database
// runs together do not form a cycle. With a null dialect, which no lookup
// read, no text is read. The fields inherited name the entity's fields as the
// graph renders them (see resolve_inheritance.localizeInheritedField), so a
// field can reach itself through one it inherits.
function selfReferenceCycles(
    entity: Entity, impliedDialect: string|null|undefined):
    Array<{cycle: string[]; dialect: string}> {
  // A field the entity excludes is left off its table.
  const fields = (entity.fields ?? [])
                     .filter(f => !entity.excludedFields?.includes(f.name));
  const names = new NameLookup(fields.map(f => f.name));
  // The dialects read, each on its own: those of the texts textsFor gives.
  const dialects = new Set(
      fields.flatMap(f => textsFor(f, impliedDialect).map(t => t.dialect)));
  const cycles: Array<{cycle: string[]; dialect: string}> = [];
  for (const dialect of dialects) {
    // The fields of `entity` each field names, in this dialect, read as the
    // graph generators read them (see graph_ddl.siblingsRead), so a qualifier
    // the parser reserves, such as `Date` in `Date.days`, names them too.
    const reads = new Map<string, string[]>();
    for (const f of fields) {
      const text = textsFor(f, dialect)[0]?.text;
      if (text === undefined ||
          noSqlReason(text, dialect, entity.name, 'exact') !== undefined) {
        continue;
      }
      reads.set(
          f.name,
          [...new Set(
              fieldsNamed(text, entity.name, names, dialect, 'exact') ?? [])]);
    }
    for (const f of fields) {
      const through = pathBack(f.name, reads);
      if (through) cycles.push({cycle: [f.name, ...through], dialect});
    }
  }
  return cycles;
}

// The shortest run of other fields through which `start` reaches itself in
// `reads`, empty when it names itself directly, or undefined when it does not
// reach itself.
function pathBack(
    start: string, reads: ReadonlyMap<string, string[]>): string[]|undefined {
  const via = new Map<string, string[]>();
  const queue: string[] = [];
  for (const next of reads.get(start) ?? []) {
    if (next === start) return [];
    if (!via.has(next)) {
      via.set(next, [next]);
      queue.push(next);
    }
  }
  while (queue.length) {
    const name = queue.shift()!;
    for (const next of reads.get(name) ?? []) {
      if (next === start) return via.get(name);
      if (!via.has(next)) {
        via.set(next, [...via.get(name)!, next]);
        queue.push(next);
      }
    }
  }
  return undefined;
}

// Explains why a non-nested `AGG` call in a 0.3.0 model-level metric's `sql`
// is not a valid bare `AGG(entity.metric)` reference.
function modelAggError(
    where: string, agg: OssieAggCall, word: 'entity'|'dataset',
    entityMetrics: EntityMetricsIndex,
    fieldsByEntity: ReadonlyMap<string, EntityFieldNames>,
    modelMetrics: NameLookup, modelName: string): string {
  const scopedWord = `${article(word)} ${word}-scoped metric`;
  const lead = `${where}: '${agg.written}'`;
  if (agg.modifier) return `${lead} has ${agg.modifier}; AGG takes no modifiers.`;
  const {call} = agg;
  const [arg] = call.args;
  if (!call.star && !call.distinct && call.args.length === 1 && arg.kind === 'reference') {
    if (arg.parts.length === 1) {
      const m = declaredName(arg.parts[0].name, arg.parts[0].quoted, modelMetrics, 'upper');
      if (m !== undefined) {
        return `${lead} calls AGG on model-level metric '${m}'; AGG takes only ${scopedWord} written as '${word}.metric'.`;
      }
    } else if (arg.parts.length === 2) {
      const [ePart, mPart] = arg.parts;
      const entity = declaredName(ePart.name, ePart.quoted, entityMetrics.entities, 'upper');
      if (entity === undefined) {
        const cased = ePart.quoted ? declaredName(ePart.name, false, entityMetrics.entities, 'anyCase') : undefined;
        return cased !== undefined ?
            `${lead} uses quoted qualifier '${ePart.name}'; in Ossie SQL, a quoted name matches ${word} '${cased}' only in upper case, so write ${upperQuotedSpellings(cased)}.` :
            `${lead} references ${word} '${ePart.name}', which is not declared in model '${modelName}'; AGG takes ${scopedWord} written as '${word}.metric'.`;
      }
      const cased = mPart.quoted ?
          declaredName(mPart.name, false, entityMetrics.metricsByEntity.get(entity)!, 'anyCase') :
          undefined;
      if (cased !== undefined) {
        return `${lead} uses quoted metric name '${mPart.name}'; in Ossie SQL, a quoted name matches metric '${entity}.${cased}' only in upper case, so write ${upperQuotedSpellings(cased)}.`;
      }
      const field = fieldsByEntity.get(entity)?.names &&
          declaredName(mPart.name, mPart.quoted, fieldsByEntity.get(entity)!.names, 'upper');
      if (field !== undefined) {
        return `${lead} calls AGG on field '${entity}.${field}'; AGG takes only ${scopedWord}.`;
      }
      const m = declaredName(mPart.name, mPart.quoted, modelMetrics, 'upper');
      if (m !== undefined) {
        return `${lead} calls AGG on model-level metric '${m}'; AGG takes only ${scopedWord}.`;
      }
      return `${lead} references '${entity}.${mPart.name}', which is not ${scopedWord} of ${word} '${entity}'.`;
    }
  }
  return `${lead} is not valid in a model-level metric's 'sql'; AGG takes a single '${word}.metric' reference to ${scopedWord}.`;
}

// Checks the 0.3.0 entity-scoped metrics of `entity`. A declared or inherited
// field named `source` shadows the `source` qualifier in `sql`, so
// `source.<column>` and `AGG(source.<measure>)` are refused and no message
// suggests them. Nonportable dialect entries are opaque to Ossie.
function checkEntityMetrics(
    entity: Entity, knownFields: NameLookup,
    fieldsByEntity: ReadonlyMap<string, EntityFieldNames>, model: SemanticModel,
    document: string, word: 'entity'|'dataset', fieldsPruned: boolean,
    impliedDialect: string|null|undefined,
    sourcesRead: string|null|undefined, candidates: string[],
    read: (text: string, dialect: string) =>
        {columns: readonly SqlColumn[]|undefined},
    addUnreadableWarning: (what: string, total: number, unread: string[]) => void,
    errors: ExpressionProblem[]): void {
  const hasSource =
      declaredName('source', false, knownFields, 'anyCase') !== undefined;
  const scopedWord = `${article(word)} ${word}-scoped metric`;
  const entityMetrics =
      new NameLookup((entity.metrics ?? []).map(other => other.name));
  for (const metric of entity.metrics ?? []) {
    const label = `${entity.name}.${metric.name}`;
    const item: ExpressionItem = {metric: label};
    const where = `metric '${label}' in model '${model.name}' (${document})`;
    const seen = new Set<string>();
    const add = (problem: string) => {
      if (seen.has(problem)) return;
      seen.add(problem);
      errors.push({item, problem});
    };
    const collision = metricFieldCollisionError(
        metric, entity.name, fieldsByEntity, model, document, label);
    if (collision) add(collision);
    const noSql = metricNoSqlError(metric, model, document, entity.name);
    if (noSql) add(noSql);

    const sources = expressionSources(metric).filter(
        s => noSqlReason(s.text, s.dialect) === undefined);
    const unreadDialects: string[] = [];
    const queried: string[] = [];
    let sourceShadowed = false;
    const refuseShadow = (written: string) => {
      if (sourceShadowed) return;
      sourceShadowed = true;
      add(`${where}: '${written}' cannot use 'source' in 'sql' because ${
          word} '${entity.name}' declares or inherits a field named 'source', ` +
          `which takes precedence over the source qualifier.`);
    };
    const refuseQualified = (written: string, caseOnly = false) => add(
        `${where}: '${written}' in its 'sql' is a qualified reference; ${
            scopedWord}'s 'sql' references fields of '${
            entity.name}' by unqualified name${
            hasSource ? '' : ` and source columns as 'source.<column>'`} (a ` +
        `metric that reads another ${word}'s fields belongs at the model ` +
        `level)${caseOnly ? QUOTED_SOURCE_CASE : ''}.`);

    for (const {text, dialect} of sources) {
      if (holdsSubquery(text, dialect, sourcesRead, candidates)) {
        queried.push(dialect);
        continue;
      }
      if (dialect !== OSSIE_SQL) {
        if (!(impliedDialect === null && dialect === 'ANSI_SQL') &&
            read(text, dialect).columns === undefined) {
          unreadDialects.push(dialect);
        }
        continue;
      }
      const parsed = ossieColumns(text, true);
      const aggCalls = ossieAggCalls(text);
      if (!parsed || !aggCalls) {
        unreadDialects.push(dialect);
        continue;
      }
      for (const {call, written, modifier, nested} of aggCalls) {
        if (nested) continue;
        const [arg] = call.args;
        if (!isOssieAggSourceRef(call)) {
          const caseOnly = !hasSource && !call.star && !call.distinct &&
              call.args.length === 1 && arg.kind === 'reference' &&
              arg.parts.length === 2 &&
              quotedSourceCase(arg.parts[0].name, arg.parts[0].quoted);
          add(`${where}: '${written}' is not valid in ${scopedWord}'s 'sql'; ${
              hasSource ?
                  `the metrics of ${word} '${entity.name}' cannot use AGG in ` +
                      `'sql' because its field named 'source' takes ` +
                      `precedence over the source qualifier` :
                  `AGG in ${scopedWord} takes a single 'source.<measure>' ` +
                      `reference${caseOnly ? QUOTED_SOURCE_CASE : ''}`}.`);
        } else if (hasSource) {
          refuseShadow(written);
        } else if (modifier) {
          add(`${where}: '${written}' has ${modifier}; AGG takes no modifiers.`);
        }
      }
      for (const path of parsed.long) refuseQualified(path);
      for (const col of parsed.columns) {
        if (col.qualifier !== undefined) {
          const written = referenceAsWritten(
              {qualifier: col.qualifier, name: col.name, written: col.written});
          if (ossieSourceQualifierMatches(
                  {name: col.qualifier, quoted: col.quotedQualifier})) {
            if (hasSource) refuseShadow(written);
          } else {
            refuseQualified(
                written,
                !hasSource &&
                    quotedSourceCase(col.qualifier, col.quotedQualifier));
          }
          continue;
        }
        if (fieldsPruned ||
            declaredName(col.name, col.quotedName, knownFields, 'upper') !==
                undefined) {
          continue;
        }
        const sib = declaredName(col.name, col.quotedName, entityMetrics, 'upper');
        if (sib !== undefined && sib !== metric.name) {
          add(`${where}: '${sib}' is a metric, and a metric over other ` +
              `metrics is not supported in this version; write the ` +
              `expression of '${sib}' in its place.`);
          continue;
        }
        const written = col.written ??
            (col.quotedName ? `"${col.name.replaceAll('"', '""')}"` : col.name);
        const caseDecl = col.quotedName ?
            declaredName(col.name, false, knownFields, 'anyCase') :
            undefined;
        add(caseDecl !== undefined ?
                `${where}: '${written}' uses quoted name '${col.name}'; in ` +
                    `Ossie SQL, a quoted name matches field '${entity.name}.${
                        caseDecl}' only in upper case ('"${
                        upperAscii(caseDecl)}"').` :
                `${where}: '${written}' is not a declared or inherited field ` +
                    `of ${word} '${entity.name}'; reference fields of '${
                        entity.name}' by unqualified name${
                        hasSource ?
                            '' :
                            ` or table columns as 'source.<column>'`}.`);
      }
    }
    addUnreadableWarning(`metric '${label}'`, sources.length, unreadDialects);
    if (queried.length) add(queryProblem(where, queried, word, true) + '.');
  }
}

// The error for a metric with no SQL, or undefined. A metric is rejected when
// none of its texts holds SQL, with or without an anchor, since the graph
// would drop it. It is also rejected when any one of its texts holds none, as
// the loader rejects it, since a model built in memory skips the loader.
function metricNoSqlError(
    metric: Metric, model: SemanticModel, document: string,
    ownerName?: string): string|undefined {
  const label = ownerName ? `${ownerName}.${metric.name}` : metric.name;
  const where = `metric '${label}' in model '${model.name}' (${document})`;
  const readable = expressionSources(metric).filter(
      s => noSqlReason(s.text, s.dialect) === undefined);
  if (!readable.length) {
    return `${where} has no SQL in 'expression'; write the metric's SQL.`;
  }
  const problem = noSqlProblemOf(
      metric, undefined, expressionFormFor(model.version), false,
      ownerName !== undefined);
  if (!problem) return undefined;
  return holdsOssieSqlError(problem) ?
      `${where}: ${problem}.` :
      `${where}: ${problem}; write the metric's SQL.`;
}

// The error for a metric whose name matches, ignoring case, a declared or
// inherited field of `owner`, or undefined.
function metricFieldCollisionError(
    metric: Metric, owner: string|undefined,
    fieldsByEntity: ReadonlyMap<string, EntityFieldNames>,
    model: SemanticModel, document: string,
    label = metric.name): string|undefined {
  const fields =
      owner === undefined ? undefined : fieldsByEntity.get(owner)?.names;
  if (!fields) return undefined;
  const lower = metric.name.toLowerCase();
  const match = [...fields].find(f => f.toLowerCase() === lower);
  if (match === undefined) return undefined;
  const word = entityWord(model);
  return `Metric '${label}' in model '${model.name}' (${
             document}) collides with field '${match}' on ${word} '${
             owner}'; metrics and fields on the same ${word} share a ` +
      `namespace.`;
}

// The model file's tables are all in one database, as a profile's are, and
// when they are, each bound field has a text for the dialect of its entity's
// source. One problem for each break of these rules. `hint` gives the end of
// the message for a field with no such text.
export function inlineDialectProblems(
    model: SemanticModel, document: string,
    sourceDatabases?: ReadonlyMap<string, string>,
    hint: (entity: Entity, field: Field, dialect: string) => string = () => ''):
    ExpressionProblem[] {
  const databases = firstEntityPerDatabase(
      (model.entities ?? []).filter(e => !e.abstract).map(e => ({
        entity: e.name,
        source: writtenSource(e),
        lookedUp: e.sourceDialect,
      })),
      sourceDatabases);
  const word = entityWord(model);
  if (databases.length > 1) {
    const named = databases.map(n => `'${n}'`).join(', ');
    const words = entitiesWord(model);
    return [{
      problem: `model '${model.name}' (${document}) binds ${words} in more ` +
          `than one database (${named}); bind the model file's ${words} to ` +
          `tables in one database.`,
    }];
  }
  const problems: ExpressionProblem[] = [];
  for (const {entity: e, field: f, table: {name: dialect}} of
           fieldsOnTables(model)) {
    if (!noTextFor(f, [dialect])) continue;
    problems.push({
      item: {entity: e.name, field: f.name},
      problem: `field '${e.name}.${f.name}' in model '${model.name}' (${
                   document}) has no expression for ${dialect} or ANSI_SQL, ` +
          `and the model file binds ${word} '${e.name}' to ${
                   /^[AEIOU]/.test(dialect) ? 'an' : 'a'} ${dialect} source${
                   hint(e, f, dialect)}.`,
    });
  }
  return problems;
}

// The BigQuery graph's rules for placing each model-level and entity-scoped
// metric of `model` as a measure, one problem per metric that breaks them,
// skipping each one in `alreadyFlagged`, which expressionProblems has
// reported. The generator (`bigquery.ts`) places an entity-scoped metric on
// its owning entity and a model-level metric on the one entity whose qualifier
// its BigQuery SQL writes before a column or on its anchor (see
// measureEntities), and skips any metric with no BigQuery or ANSI_SQL text.
// `hint` gives the end of the message for a metric with only a vendor text.
export function placementProblems(
    model: SemanticModel, document: string,
    alreadyFlagged: ReadonlySet<string>,
    hint: (metric: Metric, owner?: Entity) => string = () => ''): ExpressionProblem[] {
  const problems: ExpressionProblem[] = [];
  const excludedEntities = new Set(model.excludedEntities ?? []);
  const excludedMetrics = new Set(model.excludedMetrics ?? []);
  const activeEntities = excludedEntities.size ?
      (model.entities ?? []).filter(e => !excludedEntities.has(e.name)) :
      (model.entities ?? []);
  const entityNames = new NameLookup(activeEntities.map(e => e.name));
  const entityMetrics = isOssie03Version(model.version) ?
      entityMetricsIndex(model.entities) :
      undefined;
  const activeTopMetrics = excludedEntities.size || excludedMetrics.size ?
      new Set(filterExcludedMetrics(model, excludedEntities, excludedMetrics)) :
      undefined;
  const word = entityWord(model);
  for (const {metric, owner, qualifiedName} of allMetrics(model)) {
    if (alreadyFlagged.has(qualifiedName)) continue;
    if (owner ?
            excludedEntities.has(owner.name) || excludedMetrics.has(qualifiedName) :
            activeTopMetrics && !activeTopMetrics.has(metric)) {
      continue;
    }
    const item = {metric: qualifiedName};
    const prefix = `metric '${qualifiedName}' in model '${model.name}' (${document})`;
    // The text BigQuery runs: its `BIGQUERY` entry, else its `ANSI_SQL` one,
    // else `expression` for a metric held without a dialect list.
    const bqText = expressionForDialect(metric, 'BIGQUERY');
    if (bqText === undefined) {
      if (skipBigQueryAggWarning(
              metric, owner ? 'entityMetric' : 'modelMetric', ['BIGQUERY'],
              model.entities, entityMetrics)) {
        continue;
      }
      if (metric.importedExpression !== undefined ||
          (isOssie03Version(model.version) && metric.sql !== undefined)) {
        const kind = metric.importedExpression !== undefined ?
            (metric.importedDialect ?? 'vendor') :
            'sql';
        problems.push({item, problem:
            `${prefix} targets a BigQuery graph with only a '${kind}' ` +
            `expression; supply a 'BIGQUERY' or 'ANSI_SQL' expression${
                hint(metric, owner)}.`});
        continue;
      }
    }
    if (owner !== undefined) continue;
    const placed = measureEntities(
        bqText ?? '', entityNames, metric.entity,
        entryQuotedMatch(
            model.version, expressionDialectFor(metric, 'BIGQUERY')));
    if (placed.length > 1) {
      problems.push({item, problem:
          `${prefix} targets a BigQuery graph and its BigQuery SQL reads ` +
          `several ${entitiesWord(model)} (${
              placed.join(', ')}); a BigQuery measure belongs to one ${
              word}'s node table, so scope its expression to one ${word}.`});
    } else if (placed.length === 0) {
      const anchor = flavorOf(messageVersion(model)) === 'ossie' ?
          `'entity' in a GOOGLE ${
              extensionsKey(messageVersion(model))} block on the metric` :
          `top-level 'entity'`;
      problems.push({item, problem:
          `${prefix} targets a BigQuery graph but does not resolve to a ` +
          `single ${word}; the BigQuery generator places a measure on the ` +
          `${word} its BigQuery SQL reads, or on ${anchor}.`});
    }
  }
  return problems;
}
