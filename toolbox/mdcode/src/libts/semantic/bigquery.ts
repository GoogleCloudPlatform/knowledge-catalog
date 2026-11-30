// Generates BigQuery property-graph DDL (with inline measures) from the
// Semantic Model IR.
//
// The shared GoogleSQL generator (./graph_ddl) writes the graph structure: node
// tables, edge tables, labels, properties, and key and join columns. This
// module supplies its BigQuery engine: qualified names, measures, the
// per-element OPTIONS clause, and the SQL text a field binds to.
//
// BigQuery graph measures bind an aggregate to exactly one table's KEY; the
// cross-entity rollup happens at query time via GRAPH_EXPAND(...) + AGG(...).
// A metric therefore lands on whichever single table its aggregates' fields
// belong to; a metric whose aggregates span multiple tables cannot be
// expressed as one MEASURE and is skipped (reported in `warnings`).
//
// A measure can only aggregate an EXPOSED PROPERTY of its node (not a raw
// column or an inline expression), so each aggregate's operand is lowered into
// a derived property, and the metric into one MEASURE over those properties
// (see placeMetric / exposeOperand).
//
// See: https://docs.cloud.google.com/bigquery/docs/graph-measures
//

import {lowerDerivedRelationships} from './derived_relationships';
import {GeneratedView} from './generated_views';
import {generateGraphDdl, GenerateResult as GraphDdlResult, GraphEngine, MetricPlacementInput, nodeKey, physicalColumn, PlacedMetrics} from './graph_ddl';
import {AiContext, Entity, expressionForDialect, Field, isTimeDimension, Metric, SemanticModel,} from './ir';
import {entitiesWord, listed} from './loader';
import {columnReferences, measureAggregates, measureEntities, replacedAggregates, requalified, sqlWithoutComments, standInQualified, withoutQualifier} from './sql_expr_utils';
import {isSimpleIdentifier, quoteColumnIfReserved, quoteIfReserved} from './sql_identifiers';
import {soleColumn} from './sql_parser';
import {HISTORY_PREFIX, historyTrailer, scaleText} from './units_history';
import {lowerVocabularies} from './vocabulary';

export interface GenerateOptions {
  project?: string;    // fills the graph name's project (and generated views')
  dataset?: string;    // fills the graph name's dataset (and generated views')
  graphName?: string;  // default: model.name
}

export interface GenerateResult extends GraphDdlResult {
  // K2 / K3 (proposed): views the graph reads that this leg generates
  // (vocabularies, edges into them, derived edges), in dependency order. They
  // must exist before `ddl` runs (see deploy_bigquery.ts). Absent when none.
  views?: GeneratedView[];
  // The metrics emitted as MEASUREs, each with the node table (entity) whose
  // label carries it and the measure's name -- what a GRAPH_EXPAND reader
  // selects as AGG(<nodeTable>_<measure>). The measure is named like the
  // metric unless that name is a column of the node table's backing table
  // (see measureNameFor). A metric absent here was skipped (see warnings).
  // Read by the metric-slice planner (metric_slices.ts).
  measures: Array<{metric: string; nodeTable: string; measure: string}>;
}

/**
 * Generates the BigQuery property-graph DDL for a semantic model.
 *
 * The generated statement references the entities' existing base tables; it
 * does not create them. Returns the DDL plus any warnings collected while
 * mapping the IR (e.g. metrics that could not be placed on a single table),
 * the measures it placed, and the views it generated (when any).
 * It also warns when the graph has more than one node table and no edge
 * table. BigQuery creates such a graph, and then GRAPH_EXPAND and
 * BQ.SHOW_GRAPH_EXPAND_SCHEMA fail on it. GQL queries still read its node
 * properties. When the graph has measures, the warning adds that none of them
 * can be read, because only GRAPH_EXPAND reads measures.
 *
 * Throws when the model yields no valid node table -- it declares no entities,
 * every entity is abstract or extended by another, or every leaf lacks a KEY
 * -- since a property graph with an empty NODE TABLES block is invalid DDL
 * that BigQuery would reject.
 */
export function generatePropertyGraph(
    model: SemanticModel, opts: GenerateOptions = {}): GenerateResult {
  const measures: GenerateResult['measures'] = [];
  const views: GeneratedView[] = [];
  const result =
      generateGraphDdl(model, bigQueryEngine(opts, measures, views));
  const nodes = result.elements.filter(e => e.kind === 'node');
  if (nodes.length > 1 && !result.elements.some(e => e.kind === 'edge')) {
    const unread = nodes.some(e => e.measures.length) ?
        ', and its measures cannot be read because only GRAPH_EXPAND reads ' +
            'them' :
        '';
    result.warnings.push(
        `no relationship joins ${entitiesWord(model.version)} ${
            listed(nodes.map(e => `'${e.name}'`))}, so GRAPH_EXPAND and ` +
        `BQ.SHOW_GRAPH_EXPAND_SCHEMA fail on the graph${unread}; ` +
        `declare at least one relationship`);
  }
  return {...result, measures, ...(views.length ? {views} : {})};
}

// The BigQuery engine for the shared generator. `measures` and `views` collect
// what a generation produces besides the DDL (see GenerateResult).
function bigQueryEngine(
    opts: GenerateOptions, measures: GenerateResult['measures'],
    views: GeneratedView[]): GraphEngine {
  return {
    name: 'BigQuery',
    table: qualifyTable,
    graphName: model => qualifyGraph(model, opts),
    placeMetrics: (metrics, input, warnings) =>
        placeMetrics(metrics, input, warnings, measures),
    elementOptions: (description, ai) => optionsClause(
        elementDescription(description), ai?.synonyms, aiExtensions(ai)),
    fieldOptions: field => optionsClause(
        elementDescription(field.description), field.aiContext?.synonyms,
        fieldExtensions(field)),
    dialect: 'BIGQUERY',
    fieldExpression,
    lowerModel: (model, warnings) => {
      const lowered = lowerGeneratedViews(model, opts, warnings);
      views.push(...lowered.views);
      return lowered.model;
    },
    entityOptions: entity => optionsClause(
        elementDescription(entity.description), entity.aiContext?.synonyms,
        entityExtensions(entity)),
    // A node view whose binding sets `hydration.constraints: enforce` applies
    // the model's constraints to the rows it serves (constraint_enforcement.ts).
    constraintWarning: count =>
        `${count} constraint(s) have no property-graph construct: ` +
        `Knowledge Catalog publishes them, and the BigQuery push applies them ` +
        `only in node views whose binding sets hydration.constraints: enforce.`,
  };
}

// K3 / K2 (proposed): a vocabulary (members) and a derived relationship (via)
// have no table in the model. Each is lowered onto a view this leg generates
// next to the graph -- `vocab_<entity>` for a vocabulary's node table,
// `edge_<relationship>` for an edge into a vocabulary (code matched
// case-insensitively) or a derived edge's materialized pairs -- and the graph
// reads the lowered model. A model with neither is returned as-is, with no
// views, so its output is unchanged. Runs on the inheritance-resolved model
// (the shared generator's lowerModel hook).
function lowerGeneratedViews(
    model: SemanticModel, opts: GenerateOptions,
    warnings: string[]): {model: SemanticModel; views: GeneratedView[]} {
  const location = graphLocation(model, opts);
  const vocab = lowerVocabularies(model, location, warnings);
  const derived = lowerDerivedRelationships(vocab.model, location, warnings);
  return {model: derived.model, views: [...vocab.views, ...derived.views]};
}

// Places each metric on the single entity its aggregates reference, lowering
// it to a MEASURE over exposed properties (see placeMetric), and records each
// placed measure in `measures`.
function placeMetrics(
    metrics: Metric[], input: MetricPlacementInput, warnings: string[],
    measures: GenerateResult['measures']): Map<string, PlacedMetrics> {
  const loweringByEntity = new Map<string, MeasureLowering>();
  // Each metric's and field's name in the graph, and each property
  // exposeOperand adds. BigQuery gives a property name one type across the
  // graph, so an operand property takes none of them.
  const graphNames = new Names(
      [...metrics, ...[...input.entityByName.values()].flatMap(e => e.fields)]
          .map(({name}) => name));
  for (const metric of metrics) {
    placeMetric(metric, input, graphNames, loweringByEntity, warnings, measures);
  }
  const placed = new Map<string, PlacedMetrics>();
  for (const [name, lowering] of loweringByEntity) {
    placed.set(
        name,
        {operands: lowering.derivedProperties, measures: lowering.measures});
  }
  return placed;
}


// Per-entity state for lowering metrics into measures. A BigQuery graph measure
// can only aggregate a PROPERTY of the node, so a metric's aggregate operand
// (which may be a bare column or an arbitrary expression) has to be exposed as
// a property first; the measure then aggregates that property. This tracks the
// derived properties synthesized for one entity, plus the bookkeeping to reuse
// an existing/derived property for an identical operand and keep property names
// unique.
interface MeasureLowering {
  derivedProperties: string[];  // extra property lines to emit on the node
  measures: string[];           // the MEASURE properties placed on the node
  taken: Names;  // the property names already in use on the node
  // The names in the graph no operand property takes, shared by every entity
  // (see placeMetrics). A metric placed on any node becomes a property, so
  // this holds every metric's name whatever order they come in.
  graphNames: Names;
  // Each column a field reads whole under its own name -> that field. These
  // are the only fields a measure names (see newLowering).
  byColumn: NameMap<string>;
  // The columns the table is known to have: its key columns and those the
  // fields' SQL reads. A synthesized property name takes none of them, since
  // a measure that named it would also name the column.
  columns: Names;
  operandToName: Map<string, string>;  // an operand's SQL on the node -> the
                                       // property exposing it
}

// Property and column names, compared without regard to case as BigQuery
// compares them, so `AMOUNT` duplicates `amount`.
class Names {
  private readonly lowered = new Set<string>();
  constructor(names: Iterable<string> = []) {
    for (const name of names) this.add(name);
  }
  has(name: string): boolean {
    return this.lowered.has(name.toLowerCase());
  }
  add(name: string): void {
    this.lowered.add(name.toLowerCase());
  }
}

// A map keyed by property or column name, compared as Names compares them.
class NameMap<V> {
  private readonly byLowered = new Map<string, V>();
  get(name: string): V|undefined {
    return this.byLowered.get(name.toLowerCase());
  }
  has(name: string): boolean {
    return this.byLowered.has(name.toLowerCase());
  }
  set(name: string, value: V): void {
    this.byLowered.set(name.toLowerCase(), value);
  }
}

// Builds the lowering state for an entity, seeded with the fields a measure may
// name, so an operand that reads one's column reuses that property instead of
// duplicating it. A field the node table leaves out has no property to reuse.
//
// A measure names a field only when the field reads the column of its own name
// whole, as `amount` bound to `amount` does. A measure that named any other
// field, such as `amount` bound to `amount_usd`, would also name the table's
// column `amount` if the table has one, and BigQuery rejects the graph: "Name
// amount is ambiguous because it exists as both a column and a graph property".
// The model does not say which columns a table has beyond those it names, so
// the measure aggregates such a field's SQL through a property of its own
// instead (see exposeOperand).
function newLowering(
    entity: Entity, input: MetricPlacementInput,
    graphNames: Names): MeasureLowering {
  const taken = new Names();
  const byColumn = new NameMap<string>();
  const columns =
      new Names(nodeKey(entity).map(k => k.replace(/^`(.*)`$/, '$1')));
  for (const f of entity.fields) {
    taken.add(f.name);
    const read = input.renderedFieldSql(entity, f);
    if (!('sql' in read)) continue;
    // The SQL is local to the table, so `a.b` reads the column `a`.
    const sql = quoteColumnIfReserved(read.sql);
    for (const c of columnReferences(sql, 'BIGQUERY') ?? []) {
      columns.add(c.qualifier ?? c.name);
    }
    const column = loneColumn(read.sql);
    if (column?.toLowerCase() === f.name.toLowerCase() &&
        !byColumn.has(column)) {
      byColumn.set(column, f.name);
    }
  }
  return {
    derivedProperties: [],
    measures: [],
    taken,
    graphNames,
    byColumn,
    columns,
    operandToName: new Map()
  };
}

// The column `sql`, BigQuery SQL local to a table, is when it is one column of
// that table and nothing else, without its quotes, as in `amount` or
// `` `order` ``. Undefined otherwise, as for TRUE, FALSE and NULL.
function loneColumn(sql: string): string|undefined {
  const column = soleColumn(quoteColumnIfReserved(sql), 'BIGQUERY');
  return column && column.qualifier === undefined ? column.name : undefined;
}

// Assigns a metric to the node table of the single entity its aggregates
// reference, lowering it to a MEASURE over exposed properties. Records a
// warning (and skips) when it references zero/multiple entities or cannot be
// a measure (see measureAggregates).
function placeMetric(
    metric: Metric, input: MetricPlacementInput, graphNames: Names,
    loweringByEntity: Map<string, MeasureLowering>, warnings: string[],
    measures: GenerateResult['measures']): void {
  const {entityByName, skipped, parents} = input;
  // A measure is emitted from the metric's BigQuery SQL (see
  // metricExpression). A metric with SQL only for other engines is skipped
  // with a warning naming the dialects it lacks, rather than emitting that
  // other engine's SQL into a BigQuery graph.
  const expression = metricExpression(metric);
  if (expression === undefined) {
    warnings.push(
        metric.dialects?.length || metric.importedExpression !== undefined ?
            `metric '${metric.name}' has no 'BIGQUERY' or 'ANSI_SQL' ` +
                `expression; skipped (nothing to emit as a MEASURE)` :
            `metric '${metric.name}' has no expression; skipped (nothing ` +
                `to emit as a MEASURE)`);
    return;
  }

  // The entities whose qualifier the expression writes before a column, as
  // the SQL parser reads it (see measureEntities), so neither a value like
  // 'orders.x' nor a function namespace such as `NET.` in `NET.HOST(...)`
  // references an entity. A qualifier-free aggregate (e.g. COUNT(*)) names no
  // entity in its expression; it falls back to `metric.entity` when the IR
  // provides one (an authored `entity` in `0.2.0.dev0/google`, an entity
  // inferred from another dialect entry, or hand-built IR), so it can still be
  // placed rather than dropped as "references no entity".
  const referenced =
      measureEntities(expression, [...entityByName.keys()], metric.entity);

  if (referenced.length !== 1) {
    const detail = referenced.length === 0 ?
        'references no known entity' :
        `spans multiple tables (${referenced.join(', ')})`;
    warnings.push(`metric '${metric.name}' ${
        detail}; skipped (cannot be a single MEASURE)`);
    return;
  }

  const entityName = referenced[0];

  // The IR also declares a single attach entity (metric.entity). Placement is
  // driven by the qualifiers actually present in the expression (that is what
  // we strip and attach), but a disagreement with the declared entity signals
  // an inconsistent model, so surface it. Emit this only now that we know the
  // metric will actually be placed, so a metric that is subsequently dropped
  // does not carry a contradictory "placing per the expression" note.
  if (metric.entity && entityName !== metric.entity) {
    warnings.push(
        `metric '${metric.name}' declares entity '${metric.entity}' but its ` +
        `expression references '${entityName}'; placing per the expression`);
  }

  const entity = entityByName.get(entityName);
  if (!entity) {
    warnings.push(`metric '${metric.name}' references unknown entity '${
        entityName}'; skipped (cannot be a single MEASURE)`);
    return;
  }
  // An abstract entity is a table-less supertype with no node table, so it can
  // carry no MEASURE. Report that specifically -- it is also in `skipped`, so
  // this must precede the generic no-KEY message below to stay accurate.
  if (entity.abstract) {
    warnings.push(
        `metric '${metric.name}' targets entity '${entityName}', which is ` +
        `abstract (a table-less supertype with no node table to carry a ` +
        `MEASURE); metric dropped`);
    return;
  }
  // A measure is allowed only on a LEAF type -- one that no other entity
  // extends. A metric lowers to a MEASURE on the target's DEFAULT LABEL, and a
  // supertype has no node table of its own: its label is carried by every
  // subtype table, and BigQuery forbids a MEASURE on a label carried by more
  // than one element table (verified live: "defined as MEASURE, but there are
  // other declarations with the same name"). Drop it with a warning rather
  // than emit DDL BigQuery rejects. Push validation rejects such a metric
  // before generation; this guard covers a caller that generates DDL without
  // validating first. A supertype is also in `skipped`, so this must precede
  // the no-KEY message below to stay accurate.
  if (parents.has(entityName)) {
    warnings.push(
        `metric '${metric.name}' targets entity '${entityName}', which is not ` +
        `a leaf type (another entity extends it); a measure is allowed only on ` +
        `a leaf type, because a supertype's label is shared across its ` +
        `subtype tables; skipped`);
    return;
  }
  // A metric can only become a MEASURE on a node table, but an entity that was
  // skipped upstream (empty KEY) has no node table to carry it. Check the skip
  // set already computed, and report the drop directly, instead of letting it
  // fail later with a misleading "aggregate not supported" message.
  if (skipped.has(entityName)) {
    warnings.push(`metric '${metric.name}' targets entity '${
        entityName}', which has no KEY and was skipped; metric dropped`);
    return;
  }

  // A graph measure applies supported aggregates, each over one operand, and
  // reads every field inside one of them (see measureAggregates); anything
  // else cannot be a MEASURE. Flag it, with the reason push gives, rather than
  // emit DDL BigQuery rejects. The SQL parser finds the aggregates and their
  // operands with the entity's qualifier renamed to a name it does not
  // reserve, since it cannot read one it reserves, as in `SUM(Date.days)`.
  const {text: written, stand} = standInQualified(expression, entityName);
  const shape = measureAggregates(written, 'BIGQUERY');
  if ('problem' in shape) {
    warnings.push(`metric '${metric.name}' expression '${
        withoutQualifier(expression, entityName)}' cannot be a measure: ${
        shape.problem}; skipped`);
    return;
  }

  const lowering = loweringByEntity.get(entityName) ??
      newLowering(entity, input, graphNames);
  loweringByEntity.set(entityName, lowering);

  // Resolve each aggregate's operand to an exposed property. It is read as
  // written, qualifiers kept, so readOperand can tell the entity's fields from
  // its columns. COUNT(*) has no operand column, so it counts the first column
  // of the node's primary key instead (nodeKey). measureAggregates gives a `*`
  // operand for COUNT(*) alone. Every operand is read before any is exposed,
  // so a metric skipped here leaves no property behind.
  const reads: Array<Exclude<OperandRead, {skip: string}>> = [];
  for (const agg of shape.aggregates) {
    const operand = requalified(agg.operand, stand, entityName);
    let read: OperandRead;
    if (operand === '*') {
      // A key names a column, never a field, so a field of the same name does
      // not stand in for it. A simple name is quoted, if reserved, where it is
      // exposed (exposeOperand).
      const key = nodeKey(entity)[0];
      read = {
        sql: isSimpleIdentifier(key) ? key : physicalColumn(key),
        column: key.replace(/^`(.*)`$/, '$1')
      };
    } else {
      // A field the node table leaves out declares no property, so neither a
      // measure over it nor a property derived from SQL that names it can
      // read it.
      read = readOperand(entity, operand, input);
    }
    if ('skip' in read) {
      warnings.push(
          `metric '${metric.name}' ${read.skip}; skipped (nothing to emit as ` +
          `a MEASURE)`);
      return;
    }
    reads.push(read);
  }

  // The measure is itself exposed as a node property named `metric.name`, so it
  // must not collide with a field, a prior measure, or a synthesized operand
  // property — a duplicate property makes BigQuery reject the whole node table.
  // A clash with an already-taken name is a model error we cannot paper over by
  // renaming (the measure name is exactly what a reader selects via
  // GRAPH_EXPAND + AGG(<label>_<name>)), so skip + warn. Reserve it up front so
  // the operand lowering below never synthesizes a property with the same name.
  if (lowering.taken.has(metric.name)) {
    warnings.push(
        `metric '${
            metric.name}' collides with an existing property of entity ` +
        `'${entityName}'; skipped (rename the metric to avoid a duplicate graph property)`);
    return;
  }
  lowering.taken.add(metric.name);
  const measureName = measureNameFor(metric.name, lowering);
  if (measureName !== metric.name) {
    lowering.taken.add(measureName);
    lowering.graphNames.add(measureName);
    warnings.push(
        `metric '${metric.name}' is the measure '${measureName}' on ` +
        `'${entityName}' (a measure named like a column of its node table ` +
        `makes BigQuery fail every query on the graph); read it as ` +
        `AGG(${entityName}_${measureName})`);
  }

  // The measure is the expression as written with each aggregate rewritten
  // over its operand's property. measureAggregates leaves no field, and so no
  // qualifier, outside the aggregates.
  const body = replacedAggregates(
      written, shape.aggregates,
      (agg, i) => `${agg.fn}(${agg.distinct ? 'DISTINCT ' : ''}${
          quoteIfReserved(exposeOperand(lowering, reads[i], metric.name))})`);

  const opts = optionsClause(
      elementDescription(metric.description), metric.aiContext?.synonyms,
      aiExtensions(metric.aiContext));
  const measure = `MEASURE(${body}) AS ${quoteIfReserved(measureName)}`;
  lowering.measures.push(opts ? `${measure} ${opts}` : measure);
  measures.push(
      {metric: metric.name, nodeTable: entityName, measure: measureName});
}

// The name a metric's MEASURE takes on its node table: the metric's own name,
// or `<metric>__measure` when that name is a column of the node table's
// backing table (compared case-insensitively, as BigQuery resolves names).
// BigQuery accepts a MEASURE named like a backing column but then fails every
// query on the graph -- GQL and GRAPH_EXPAND alike -- with an internal error
// (verified live 2026-10-13: a node table over t(id, won_amount) exposing
// `won_amount AS wonAmount` and `MEASURE(SUM(wonAmount)) AS won_amount`; the
// same graph with the measure named `won_total` works). A metric named like
// its field's column (won_amount = SUM(wonAmount), read from column
// won_amount) is common, so it is renamed rather than dropped; the metric
// keeps its name everywhere else.
function measureNameFor(name: string, lowering: MeasureLowering): string {
  if (!lowering.columns.has(name)) return name;
  return uniqueName(
      `${name}__measure`,
      n => !lowering.taken.has(n) && !lowering.graphNames.has(n) &&
          !lowering.columns.has(n));
}

// What a metric's aggregate operand reads on `entity`'s node table: `sql`,
// local to the table, with each field it names as `<entity>.<field>` read
// through that field's own SQL (see MetricPlacementInput.localSql). When the
// operand is a field of `entity`, written as `<entity>.<field>` or bare, `sql`
// is that field's SQL. `column` is the column's name without quotes when the
// SQL is one column of the table: a column no field names, written as
// `<entity>.<column>` or bare, or the column a field reads whole.
//
// `skip` is set instead when the operand reads a field the node table leaves
// out, and says which.
type OperandRead = {sql: string; column?: string}|{skip: string};
function readOperand(
    entity: Entity, operand: string,
    input: MetricPlacementInput): OperandRead {
  // Checked before any column: a field is read through its own SQL, which may
  // name another column, while a column of the same name may hold something
  // else. The SQL parser reads the entity's qualifier renamed, as placeMetric
  // does, since it cannot read one it reserves, as in `Date.days`.
  const {text, stand} = standInQualified(operand, entity.name);
  const column = soleColumn(text, 'BIGQUERY');
  const own = column !== undefined &&
      (column.qualifier === undefined ||
       column.qualifier.toLowerCase() === stand);
  const field =
      own ? entity.fields.find(f => f.name === column.name) : undefined;
  if (field) {
    const read = input.renderedFieldSql(entity, field);
    return 'sql' in read ? {sql: read.sql, column: loneColumn(read.sql)} :
                           {skip: `aggregates ${read.reads}`};
  }
  const read = input.localSql(entity, operand);
  return 'sql' in read ?
      {sql: read.sql, column: own ? column.name : undefined} :
      {skip: `reads ${read.reads}`};
}

// Ensures the operand `read` is exposed as a node property and returns its
// property name. A column that a field reads whole under its own name is that
// field's property (see newLowering). Other SQL reuses a property derived for
// an earlier operand with the same SQL. A column is exposed under its own name
// when no field, metric or other property in the graph has that name. Any
// other SQL gets a synthesized, unique name derived from the metric, which no
// column the table is known to have takes either.
//
// The SQL is a field's own SQL when the operand names a field, never the
// field's name: `amount_usd AS amount` gives `SUM(amount_usd)`, since
// `SUM(amount)` names the column `amount` too if the table has one. An alias
// is illegal inside a property expression, so the operand property cannot
// read the field either: `amount AS ..._input` names the column `amount`, or
// BigQuery rejects it with "Unrecognized name".
function exposeOperand(
    lowering: MeasureLowering, read: Exclude<OperandRead, {skip: string}>,
    metricName: string): string {
  const {sql, column} = read;
  const existing =
      (column === undefined ? undefined : lowering.byColumn.get(column)) ??
      lowering.operandToName.get(sql);
  if (existing) return existing;

  const isFree = (name: string) =>
      !lowering.taken.has(name) && !lowering.graphNames.has(name);
  let name: string;
  if (column !== undefined && isSimpleIdentifier(sql) && isFree(sql)) {
    // A column not already declared: expose it under its own name.
    name = sql;
    lowering.derivedProperties.push(quoteIfReserved(name));
  } else {
    name = uniqueName(
        `${metricName}_input`,
        n => isFree(n) && !lowering.columns.has(n));
    // Only a column is quoted: a keyword such as TRUE stays a keyword.
    lowering.derivedProperties.push(
        `${column !== undefined ? quoteIfReserved(sql) : sql} AS ${name}`);
  }
  lowering.taken.add(name);
  lowering.graphNames.add(name);
  lowering.operandToName.set(sql, name);
  return name;
}

// Returns `base` if free, else the first of `base_2`, `base_3`, ... that is.
function uniqueName(base: string, isFree: (name: string) => boolean): string {
  if (isFree(base)) return base;
  for (let i = 2;; i++) {
    const candidate = `${base}_${i}`;
    if (isFree(candidate)) return candidate;
  }
}


// The SQL BigQuery runs for a field or metric: its `BIGQUERY` dialect entry,
// else its `ANSI_SQL` one (see expressionForDialect), read as BigQuery with its
// comments removed. Another engine's vendor SQL is never returned. The DDL puts
// ` AS <name>` and a comma after the expression on the same line, and a line
// comment left in would swallow them.
function fieldExpression(f: Field): string|undefined {
  return bigQuerySql(f);
}
function metricExpression(m: Metric): string|undefined {
  return bigQuerySql(m);
}
function bigQuerySql(item: Field|Metric): string|undefined {
  const text = expressionForDialect(item, 'BIGQUERY');
  return text === undefined ? undefined : sqlWithoutComments(text);
}


// Builds a backtick-quoted table reference from the IR's `dataSource` string.
// The IR contract guarantees `dataSource` is already canonical and
// fully-qualified: the producer (loader) normalizes a BigQuery or BigLake
// source into a dotted `project.dataset.table` (or four-part BigLake catalog
// name). For BigQuery that canonical form IS the target addressing scheme, so
// this emits it verbatim and NEVER prepends the graph's own project/dataset --
// those name where the graph is CREATED, not where a source table lives, and
// the two can differ (e.g. a graph in `proj.demo` over source tables in
// `samples.tpch`). Qualifying a source table is the producer's job, not the
// emitter's.
function qualifyTable(
    dataSource: string, warnings: string[], context: string): string {
  const trimmed = (dataSource ?? '').trim();
  if (!trimmed) {
    warnings.push(
        `${context}: empty data source; the table reference will be invalid`);
    return '``';
  }
  return `\`${trimmed}\``;
}

// Builds the dataset-qualified graph name, filling a missing project/dataset
// from opts and then from the first entity's qualified dataSource.
function qualifyGraph(model: SemanticModel, opts: GenerateOptions): string {
  const name = opts.graphName ?? model.name;
  const {project, dataset} = graphLocation(model, opts);
  const parts = [project, dataset, name].filter((p): p is string => !!p);
  return `\`${parts.join('.')}\``;
}

// The project and dataset the graph is created in (and, K2/K3, its generated
// views): opts first, then the first entity's qualified dataSource.
function graphLocation(model: SemanticModel, opts: GenerateOptions):
    {project?: string; dataset?: string} {
  let project = opts.project;
  let dataset = opts.dataset;

  // Pick the first entity with a non-empty `dataSource` to derive the graph's
  // location; skip abstract entities (empty source).
  const first = (model.entities ?? []).find(e => e.dataSource);
  if ((!project || !dataset) && first) {
    const p = first.dataSource.trim().split('.');
    if (p.length >= 3) {
      project = project ?? p[0];
      dataset = dataset ?? p[1];
    } else if (p.length === 2) {
      dataset = dataset ?? p[0];
    }
  }

  // A graph name is `name`, `dataset.name`, or `project.dataset.name`; a
  // project with no dataset cannot be expressed (`project.name` would be read
  // as `dataset.name`), so drop a lone project rather than emit a malformed
  // reference.
  if (project && !dataset) project = undefined;

  return {project, dataset};
}


// Trims a graph element's description, returning undefined when blank. The
// `description` option holds only the author's text. BigQuery's
// PropertyGraph{Label,Property}Options carry dedicated `synonyms` and
// `extensions` options, so synonyms, instructions, examples, and a field's
// label and time role go there (see optionsClause, aiExtensions and
// fieldExtensions).
export function elementDescription(description?: string): string|undefined {
  return description?.trim() || undefined;
}

// The `(key, value)` pairs for BigQuery's `extensions` option from an
// element's AI context: trimmed `instructions` and JSON-serialized `examples`.
// Whitespace-only instructions, an empty `examples` list and custom
// `ai_context` members emit nothing. Each `examples` item is kept verbatim so
// `JSON.parse` of the extension matches the list Knowledge Catalog stores in
// its `overview` aspect.
export function aiExtensions(ai?: AiContext): Array<[string, string]> {
  if (!ai) return [];
  const out: Array<[string, string]> = [];
  const instructions = ai.instructions?.trim();
  if (instructions) out.push(['instructions', instructions]);
  if (ai.examples && ai.examples.length) {
    out.push(['examples', JSON.stringify(ai.examples)]);
  }
  return out;
}

// The `(key, value)` pairs for BigQuery's `extensions` option on an entity: its
// aiExtensions, then its K7 `grain` and `history` when declared. Keeps
// `OPTIONS(description=...)` strictly verbatim author text (#698).
export function entityExtensions(
    entity: Pick<Entity, 'aiContext'|'grain'|'history'>):
    Array<[string, string]> {
  const out = aiExtensions(entity.aiContext);
  const grain = entity.grain?.trim().replace(/\s*\n\s*/g, ' ');
  if (grain) out.push(['grain', grain]);
  const history = historyTrailer(entity);
  if (history) out.push(['history', history.slice(HISTORY_PREFIX.length)]);
  return out;
}

// The `(key, value)` pairs for BigQuery's `extensions` option on a field: its
// aiExtensions, then `is_time` as `true` when the field is a time dimension
// (see isTimeDimension), then its trimmed `label`, then its K7 `unit` and
// `scale` when declared. Keeps `OPTIONS(description=...)` verbatim (#698).
export function fieldExtensions(field: Field): Array<[string, string]> {
  const out = aiExtensions(field.aiContext);
  if (isTimeDimension(field)) out.push(['is_time', 'true']);
  const label = field.label?.trim();
  if (label) out.push(['label', label]);
  const unit = field.unit?.trim().replace(/\s*\n\s*/g, ' ');
  if (unit) out.push(['unit', unit]);
  if (field.scale !== undefined) out.push(['scale', scaleText(field.scale)]);
  return out;
}

// Renders the trailing `OPTIONS(...)` clause for a graph element from its
// `description`, `synonyms` and `(key, value)` `extensions` pairs, or returns
// undefined when all three are empty. All three map to BigQuery's
// PropertyGraph{Label,Property}Options (`description` singular, `synonyms`
// repeated, `extensions` repeated `(STRING, STRING)` pairs), honored on
// element-table labels (DEFAULT LABEL, before PROPERTIES) and on derived
// properties and measures (after the alias). Statement-level graph OPTIONS is
// not emitted: it parses, but BigQuery silently drops it.
function optionsClause(
    description?: string, synonyms?: string[],
    extensions?: ReadonlyArray<readonly [string, string]>): string|undefined {
  const parts: string[] = [];
  if (description) parts.push(`description=${quote(description)}`);
  if (synonyms && synonyms.length) {
    parts.push(`synonyms=[${synonyms.map(quote).join(', ')}]`);
  }
  if (extensions && extensions.length) {
    const pairs =
        extensions.map(([k, v]) => `(${quote(k)}, ${quote(v)})`).join(', ');
    parts.push(`extensions=[${pairs}]`);
  }
  return parts.length ? `OPTIONS(${parts.join(', ')})` : undefined;
}

// Renders a value as a BigQuery double-quoted string literal. Backslash and the
// quote are escaped, and control characters that cannot appear raw inside a
// quoted literal (newline, carriage return, tab) are escaped too, so a
// multi-line description does not produce a broken literal.
function quote(s: string): string {
  const escaped = s.replace(/\\/g, '\\\\')
                      .replace(/"/g, '\\"')
                      .replace(/\n/g, '\\n')
                      .replace(/\r/g, '\\r')
                      .replace(/\t/g, '\\t');
  return `"${escaped}"`;
}
