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

import {generateGraphDdl, GenerateResult, GraphElement, GraphEngine, loneColumn, MetricPlacementInput, nodeKey, parseLoneColumn, physicalColumn, PlacedMetrics, quoteExpressionIdentifier} from './graph_ddl';
import {AiContext, Entity, expressionForDialect, Field, isTimeDimension, Metric, referencedSide, SemanticModel,} from './ir';
import {entitiesWord, entityWord, listed} from './loader';
import {declaredName, QuotedMatch} from './names';
import {resolveKeyOrJoinField} from './resolve_profiles';
import {columnReferences, measureAggregates, measureEntities, replacedAggregates, requalified, sqlWithoutComments, standInQualified, withoutQualifier} from './sql_expr_utils';
import {isSimpleIdentifier, quoteColumnIfReserved, quoteIfReserved} from './sql_identifiers';
import {soleColumn} from './sql_parser';

export interface GenerateOptions {
  project?: string;    // fills the graph name's project
  dataset?: string;    // fills the graph name's dataset
  graphName?: string;  // default: model.name
}

export type {GenerateResult};

/**
 * Generates the BigQuery property-graph DDL for a semantic model.
 *
 * The generated statement references the entities' existing base tables; it
 * does not create them. Returns the DDL plus any warnings collected while
 * mapping the IR (e.g. metrics that could not be placed on a single table).
 * It also warns when the graph has more than one node table and no edge
 * table. BigQuery creates such a graph, and then GRAPH_EXPAND and
 * BQ.SHOW_GRAPH_EXPAND_SCHEMA fail on it. GQL queries still read its node
 * properties. When the graph has measures, the warning adds that none of them
 * can be read, because only GRAPH_EXPAND reads measures. When the graph has
 * measures, it also warns on directed relationship cycles, multiple root node
 * tables (where GRAPH_EXPAND and BQ.SHOW_GRAPH_EXPAND_SCHEMA fail without
 * `start_node`), and distinct node keys, properties, or measures whose
 * flattened `<entity>_<property>` column aliases collide case-insensitively
 * under default flattened expansion (`flatten_results => TRUE`).
 *
 * Throws when the model yields no valid node table -- it declares no entities,
 * every entity is abstract or extended by another, or every leaf lacks a KEY
 * -- since a property graph with an empty NODE TABLES block is invalid DDL
 * that BigQuery would reject.
 */
export function generatePropertyGraph(
    model: SemanticModel, opts: GenerateOptions = {}): GenerateResult {
  const placedAliases = new Map<string, PlacedAliases>();
  const result = generateGraphDdl(model, bigQueryEngine(opts, placedAliases));
  const nodes = result.elements.filter(e => e.kind === 'node');
  const hasEdges = result.elements.some(e => e.kind === 'edge');
  const hasMeasures = nodes.some(e => e.measures.length);
  if (nodes.length > 1 && !hasEdges) {
    const unread = hasMeasures ?
        ', and its measures cannot be read because only GRAPH_EXPAND reads ' +
            'them' :
        '';
    result.warnings.push(
        `no relationship joins ${entitiesWord(model)} ${
            listed(nodes.map(e => `'${e.name}'`))}, so GRAPH_EXPAND and ` +
        `BQ.SHOW_GRAPH_EXPAND_SCHEMA fail on the graph${unread}; ` +
        `declare at least one relationship`);
  }
  if (hasMeasures) {
    const graph = buildExpansionGraph(model, result.elements);
    const cycleWarning = directedCycleWarning(model, graph);
    if (cycleWarning) result.warnings.push(cycleWarning);
    if (hasEdges) {
      const rootWarning = multipleRootsWarning(model, graph);
      if (rootWarning) result.warnings.push(rootWarning);
    }
    result.warnings.push(...flattenedAliasWarnings(nodes, placedAliases));
  }
  return result;
}

const CYCLE_SUFFIX =
    'so GRAPH_EXPAND and BQ.SHOW_GRAPH_EXPAND_SCHEMA can fail with a cycle error ' +
    'on the graph, and measures in the graph may not be readable because only GRAPH_EXPAND reads them';

interface ExpansionGraph {
  ordered: string[];
  adj: Map<string, string[]>;
  selfEdges: string[];
  inDegree: Map<string, number>;
}

// Builds the backing-to-referenced expansion graph over emitted nodes and
// non-association edges (ManyToOne/OneToOne expand source to destination;
// OneToMany reverses it via referencedSide).
function buildExpansionGraph(
    model: SemanticModel, elements: readonly GraphElement[]): ExpansionGraph {
  const relByName = new Map((model.relationships ?? []).map(r => [r.name, r]));
  const adj = new Map<string, string[]>();
  const selfEdges: string[] = [];
  const ordered = new Set(elements.filter(e => e.kind === 'node').map(e => e.name));
  const inDegree = new Map<string, number>([...ordered].map(n => [n, 0]));
  for (const e of elements) {
    if (e.kind !== 'edge' || e.references.length !== 2) continue;
    const rel = relByName.get(e.name);
    if (rel?.association) continue;
    const rev = rel !== undefined && referencedSide(rel) === 'from';
    const [from, to] = rev ? [e.references[1].entity, e.references[0].entity] :
                             [e.references[0].entity, e.references[1].entity];
    ordered.add(from).add(to);
    if (!inDegree.has(from)) inDegree.set(from, 0);
    if (!inDegree.has(to)) inDegree.set(to, 0);
    if (from === to) {
      selfEdges.push(from);
    } else {
      adj.get(from)?.push(to) ?? adj.set(from, [to]);
      inDegree.set(to, (inDegree.get(to) ?? 0) + 1);
    }
  }
  return {ordered: [...ordered], adj, selfEdges, inDegree};
}

// Warns when emitted edges contain a directed cycle (length 1 or greater)
// along the backing-to-referenced expansion direction.
function directedCycleWarning(
    model: SemanticModel, graph: ExpansionGraph): string|undefined {
  const {ordered, adj, selfEdges} = graph;
  const multiSccs = stronglyConnectedComponents(ordered, adj).filter(s => s.length > 1);
  if (!multiSccs.length) {
    if (!selfEdges.length) return undefined;
    const selfEntities = [...new Set(selfEdges)];
    const noun = selfEntities.length === 1 ? entityWord(model) : entitiesWord(model);
    const subject = selfEdges.length === 1 ? 'a self-relationship references' :
                                             'self-relationships reference';
    return `${subject} ${noun} ${listed(selfEntities.map(n => `'${n}'`))}, ${CYCLE_SUFFIX}`;
  }
  const inMulti = new Set(multiSccs.flat());
  const selfSet = new Set(selfEdges);
  const cyclic = ordered.filter(n => inMulti.has(n) || selfSet.has(n));
  const phrase = multiSccs.length + selfSet.size === 1 ? 'a directed cycle' : 'directed cycles';
  return `relationships form ${phrase} across ${entitiesWord(model)} ${
      listed(cyclic.map(n => `'${n}'`))}, ${CYCLE_SUFFIX}`;
}

// Warns when more than one node table has no incoming expansion edge from
// another node, because GRAPH_EXPAND and BQ.SHOW_GRAPH_EXPAND_SCHEMA fail
// without `start_node` on multi-root graphs.
function multipleRootsWarning(
    model: SemanticModel, graph: ExpansionGraph): string|undefined {
  const roots = graph.ordered.filter(n => (graph.inDegree.get(n) ?? 0) === 0);
  if (roots.length <= 1) return undefined;
  return `${entitiesWord(model)} ${listed(roots.map(n => `'${n}'`))} are ` +
      `multiple root node tables; GRAPH_EXPAND and ` +
      `BQ.SHOW_GRAPH_EXPAND_SCHEMA fail without start_node on a graph with ` +
      `multiple roots, so pass start_node to read its measures`;
}

interface PlacedAliases {
  derived: string[];
  measures: string[];
}

// Warns when distinct emitted node keys, properties, or measures flatten to
// the same `<node>_<alias>` column name ignoring case (as in `a.b_c` vs
// `a_b.c`, or an unexposed physical KEY column vs a MEASURE on the same node)
// under default flattened expansion (`flatten_results => TRUE`).
function flattenedAliasWarnings(
    nodes: readonly GraphElement[],
    placedAliases: ReadonlyMap<string, PlacedAliases>): string[] {
  type Entry = {node: string; alias: string; kind: 'key'|'property'|'measure'};
  const byFlat = new Map<string, Entry[]>();
  const record = (entry: Entry) => {
    const flat = `${entry.node}_${entry.alias}`.toLowerCase();
    const list = byFlat.get(flat);
    if (list) list.push(entry);
    else byFlat.set(flat, [entry]);
  };
  for (const node of nodes) {
    const placed = placedAliases.get(node.name);
    // BigQuery's AddKeyColumns omits a physical KEY column only when a
    // non-measure property (declared field or synthesized derived operand)
    // already exposes that name. A MEASURE does not suppress a physical KEY
    // column, so a measure matching an unexposed KEY column collides on the
    // same node.
    const nonMeasure = new Set<string>();
    for (const p of node.properties) {
      const key = p.name.toLowerCase();
      if (nonMeasure.has(key)) continue;
      nonMeasure.add(key);
      record({node: node.name, alias: p.name, kind: 'property'});
    }
    for (const d of placed?.derived ?? []) {
      const key = d.toLowerCase();
      if (nonMeasure.has(key)) continue;
      nonMeasure.add(key);
      record({node: node.name, alias: d, kind: 'property'});
    }
    const seenKeys = new Set<string>();
    for (const rawKey of node.key) {
      const col = rawKey.replace(/^`(.*)`$/, '$1');
      const key = col.toLowerCase();
      if (nonMeasure.has(key) || seenKeys.has(key)) continue;
      seenKeys.add(key);
      record({node: node.name, alias: col, kind: 'key'});
    }
    const seenMeasures = new Set<string>();
    for (const m of placed?.measures ?? []) {
      const key = m.toLowerCase();
      if (seenMeasures.has(key)) continue;
      seenMeasures.add(key);
      record({node: node.name, alias: m, kind: 'measure'});
    }
  }
  const warnings: string[] = [];
  for (const [flat, entries] of byFlat) {
    if (entries.length < 2) continue;
    const pathCounts = new Map<string, number>();
    for (const e of entries) {
      const id = `${e.node}.${e.alias}`.toLowerCase();
      pathCounts.set(id, (pathCounts.get(id) ?? 0) + 1);
    }
    const labelOf = (e: Entry) => {
      const path = `'${e.node}.${e.alias}'`;
      if ((pathCounts.get(`${e.node}.${e.alias}`.toLowerCase()) ?? 0) > 1) {
        return e.kind === 'key'     ? `key column ${path}` :
            e.kind === 'measure'    ? `measure ${path}` :
                                      `property ${path}`;
      }
      return path;
    };
    warnings.push(
        `${listed(entries.map(labelOf))} flatten to ` +
        `the same column alias '${flat}', so default GRAPH_EXPAND ` +
        `(flatten_results => TRUE) and BQ.SHOW_GRAPH_EXPAND_SCHEMA fail ` +
        `with a duplicate column alias error on the graph`);
  }
  return warnings;
}

// Strongly connected components of a directed graph via Tarjan's algorithm.
function stronglyConnectedComponents(
    nodes: readonly string[],
    adj: ReadonlyMap<string, readonly string[]>): string[][] {
  let next = 0;
  const index = new Map<string, number>(), low = new Map<string, number>();
  const onStack = new Set<string>(), stack: string[] = [], sccs: string[][] = [];
  const visit = (v: string): void => {
    const i = next++;
    index.set(v, i);
    low.set(v, i);
    stack.push(v);
    onStack.add(v);
    for (const w of adj.get(v) ?? []) {
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, index.get(w)!));
      }
    }
    if (low.get(v) !== i) return;
    const scc: string[] = [];
    let w: string;
    do {
      w = stack.pop()!;
      onStack.delete(w);
      scc.push(w);
    } while (w !== v);
    sccs.push(scc);
  };
  for (const n of nodes) if (!index.has(n)) visit(n);
  return sccs;
}

// The BigQuery engine for the shared generator.
function bigQueryEngine(
    opts: GenerateOptions,
    placedAliases?: Map<string, PlacedAliases>): GraphEngine {
  return {
    name: 'BigQuery',
    table: qualifyTable,
    graphName: model => qualifyGraph(model, opts),
    placeMetrics: (metrics, input, warnings) =>
        placeMetrics(metrics, input, warnings, placedAliases),
    elementOptions: (description, ai) => optionsClause(
        elementDescription(description), ai?.synonyms, aiExtensions(ai)),
    fieldOptions: field => optionsClause(
        elementDescription(field.description), field.aiContext?.synonyms,
        fieldExtensions(field)),
    dialect: 'BIGQUERY',
    fieldExpression,
  };
}

// Places each metric on its owning entity (when entity-scoped) or on the single
// entity its aggregates reference, lowering it to a MEASURE over exposed
// properties (see placeMetric).
function placeMetrics(
    metrics: Metric[], input: MetricPlacementInput, warnings: string[],
    placedAliases?: Map<string, PlacedAliases>): Map<string, PlacedMetrics> {
  const loweringByEntity = new Map<string, MeasureLowering>();
  const entityMetrics = input.entityMetrics ?? [];
  // Each metric's and field's name in the graph, and each property
  // exposeOperand adds. BigQuery gives a property name one type across the
  // graph, so an operand property takes none of them.
  const graphNames = new Names([
    ...entityMetrics.map(({metric}) => metric),
    ...metrics,
    ...[...input.entityByName.values()].flatMap(e => e.fields),
  ].map(({name}) => name));
  const placedMeasures = new NameMap<string>();
  for (const {metric, owner} of entityMetrics) {
    placeMetric(
        metric, input, graphNames, loweringByEntity, placedMeasures, warnings,
        owner);
  }
  for (const metric of metrics) {
    placeMetric(
        metric, input, graphNames, loweringByEntity, placedMeasures, warnings);
  }
  const placed = new Map<string, PlacedMetrics>();
  for (const [name, lowering] of loweringByEntity) {
    placed.set(
        name,
        {operands: lowering.derivedProperties, measures: lowering.measures});
    placedAliases?.set(name, {
      derived: lowering.derivedNames,
      measures: lowering.measureNames,
    });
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
  derivedNames: string[];       // unquoted aliases of derivedProperties
  measures: string[];           // the MEASURE properties placed on the node
  measureNames: string[];       // unquoted aliases of measures
  taken: Names;  // the property names already in use on the node
  // The names in the graph no operand property takes, shared by every entity
  // (see placeMetrics). A metric placed on any node becomes a property, so
  // this holds every metric's name whatever order they come in.
  graphNames: Names;
  // Each column a field reads whole under its own name -> that field. These
  // are the only fields a measure names (see newLowering).
  byColumn: NameMap<string>;
  // Key entries and columns read by field SQL. Resolved key fields are already
  // in `taken`. Unresolved key entries stay seeded here because unvalidated
  // models emit them verbatim in KEY(...). A synthesized property name skips
  // these entries so a measure does not collide with a column.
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
  const columns = new Names(nodeKey(entity).map(k => k.replace(/^`(.*)`$/, '$1')));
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
    derivedNames: [],
    measures: [],
    measureNames: [],
    taken,
    graphNames,
    byColumn,
    columns,
    operandToName: new Map()
  };
}

// Assigns a metric to its owning entity (when entity-scoped) or to the node
// table of the single entity its aggregates reference, lowering it to a
// MEASURE over exposed properties. Records a warning and skips when it cannot
// be placed as a single measure (see measureAggregates).
function placeMetric(
    metric: Metric, input: MetricPlacementInput, graphNames: Names,
    loweringByEntity: Map<string, MeasureLowering>,
    placedMeasures: NameMap<string>, warnings: string[], owner?: Entity): void {
  const {entityByName, skipped, parents, word} = input;
  const label = owner ? `${owner.name}.${metric.name}` : metric.name;
  // A measure is emitted from the metric's BigQuery SQL (see
  // metricExpression). A metric with SQL only for other engines is skipped
  // with a warning naming the dialects it lacks, rather than emitting that
  // other engine's SQL into a BigQuery graph.
  const expression = metricExpression(metric);
  if (expression === undefined) {
    warnings.push(
        metric.sql !== undefined || metric.dialects?.length ||
                metric.importedExpression !== undefined ?
            `metric '${label}' has no 'BIGQUERY' or 'ANSI_SQL' ` +
                `expression; skipped (nothing to emit as a MEASURE)` :
            `metric '${label}' has no expression; skipped (nothing ` +
                `to emit as a MEASURE)`);
    return;
  }

  const quotedMatch = input.quotedMatchFor?.(metric) ?? 'exact';
  let entityName: string;
  let entity: Entity;
  if (owner) {
    entityName = owner.name;
    entity = owner;
  } else {
    // The entities whose qualifier the expression writes before a column, as
    // the SQL parser reads it (see measureEntities), so neither a value like
    // 'orders.x' nor a function namespace such as `NET.` in `NET.HOST(...)`
    // references an entity. A qualifier-free aggregate (for example COUNT(*))
    // names no entity in its expression; it falls back to `metric.entity` when
    // the IR provides one, so it can still be placed rather than dropped as
    // "references no entity".
    const referenced = measureEntities(
        expression, [...entityByName.keys()], metric.entity, quotedMatch);

    if (referenced.length !== 1) {
      const detail = referenced.length === 0 ?
          `references no known ${word}` :
          `spans multiple tables (${referenced.join(', ')})`;
      warnings.push(`metric '${label}' ${
          detail}; skipped (cannot be a single MEASURE)`);
      return;
    }

    entityName = referenced[0];

    // The IR also declares a single attach entity (metric.entity). Placement is
    // driven by the qualifiers actually present in the expression (that is what
    // we strip and attach), but a disagreement with the declared entity signals
    // an inconsistent model, so surface it. Emit this only now that we know the
    // metric will actually be placed, so a metric that is subsequently dropped
    // does not carry a contradictory "placing per the expression" note.
    if (metric.entity && entityName !== metric.entity) {
      warnings.push(
          `metric '${label}' declares ${word} '${metric.entity}' but its ` +
          `expression references '${entityName}'; placing per the expression`);
    }

    const found = entityByName.get(entityName);
    if (!found) {
      warnings.push(`metric '${label}' references unknown ${word} '${
          entityName}'; skipped (cannot be a single MEASURE)`);
      return;
    }
    entity = found;
  }
  // An abstract entity is a table-less supertype with no node table, so it can
  // carry no MEASURE. Report that specifically -- it is also in `skipped`, so
  // this must precede the generic no-KEY message below to stay accurate.
  if (entity.abstract) {
    warnings.push(
        `metric '${label}' targets ${word} '${entityName}', which is ` +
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
        `metric '${label}' targets ${word} '${entityName}', which is ` +
        `not a leaf type (another ${word} extends it); a measure is allowed ` +
        `only on a leaf type, because a supertype's label is shared across ` +
        `its subtype tables; skipped`);
    return;
  }
  // A metric can only become a MEASURE on a node table, but an entity that was
  // skipped upstream (empty KEY) has no node table to carry it. Check the skip
  // set already computed, and report the drop directly, instead of letting it
  // fail later with a misleading "aggregate not supported" message.
  if (skipped.has(entityName)) {
    warnings.push(`metric '${label}' targets ${word} '${
        entityName}', which has no KEY and was skipped; metric dropped`);
    return;
  }

  // A graph measure applies supported aggregates, each over one operand, and
  // reads every field inside one of them (see measureAggregates); anything
  // else cannot be a MEASURE. Flag it, with the reason push gives, rather than
  // emit DDL BigQuery rejects. For a model-level metric, the SQL parser reads
  // the entity's qualifier renamed to a non-reserved stand-in; an entity-scoped
  // metric uses bare names and optional struct paths, so it is read verbatim.
  const standIn = owner ? undefined :
                          standInQualified(expression, entityName, quotedMatch);
  const written = standIn ? standIn.text : expression;
  const shape = measureAggregates(written, 'BIGQUERY', true);
  if ('problem' in shape) {
    const shown = owner ?
        expression :
        withoutQualifier(expression, entityName, undefined, quotedMatch);
    warnings.push(
        `metric '${label}' expression '${shown}' cannot be a measure: ${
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
    const operand = standIn ?
        requalified(
            agg.operand, standIn.stand, entityName, undefined, quotedMatch) :
        agg.operand;
    let read: OperandRead;
    if (operand === '*') {
      // A key names a field, resolved via resolveKeyOrJoinField and read via
      // readFieldOperand so a reserved field name such as `order` reads that
      // field's column. In unvalidated generation where the key field is
      // missing, fall back to the raw key entry to match keyFieldColumns.
      const key = nodeKey(entity)[0];
      const name = resolveKeyOrJoinField(
          key, input.fieldNames(entity), Boolean(input.vanilla));
      const field = name === undefined ?
          undefined :
          entity.fields.find(f => f.name === name);
      read = field ? readFieldOperand(entity, field, input) : {
        sql: isSimpleIdentifier(key) ? key : physicalColumn(key),
        column: key.replace(/^`(.*)`$/, '$1'),
      };
    } else {
      // A field the node table leaves out declares no property, so neither a
      // measure over it nor a property derived from SQL that names it can
      // read it.
      read = readOperand(entity, operand, input, quotedMatch, owner !== undefined);
    }
    if ('skip' in read) {
      warnings.push(
          `metric '${label}' ${read.skip}; skipped (nothing to emit as ` +
          `a MEASURE)`);
      return;
    }
    reads.push(read);
  }

  // The measure is itself exposed as a node property named `metric.name`, so it
  // must not collide with a field, a prior measure on any entity, or a
  // synthesized operand property. A clash with an already-taken name cannot be
  // papered over by renaming, so skip and warn. Reserve it up front so operand
  // lowering below never synthesizes a property with the same name.
  if (lowering.taken.has(metric.name)) {
    warnings.push(
        `metric '${
            label}' collides with an existing property of ${word} ` +
        `'${entityName}'; skipped (rename the metric to avoid a duplicate graph property)`);
    return;
  }
  const priorMeasure = placedMeasures.get(metric.name);
  if (priorMeasure !== undefined) {
    warnings.push(
        `metric '${label}' collides with existing measure '${
            priorMeasure}' in the graph; skipped (rename the metric to ` +
        `avoid a duplicate graph property)`);
    return;
  }
  lowering.taken.add(metric.name);
  placedMeasures.set(metric.name, label);

  // The measure is the expression as written with each aggregate rewritten
  // over its operand's property. measureAggregates leaves no field, and so no
  // qualifier, outside the aggregates. Backtick niladic datetime property names
  // so GoogleSQL reads the property rather than the zero-argument datetime
  // function.
  const body = replacedAggregates(
      written, shape.aggregates,
      (agg, i) => `${agg.fn}(${agg.distinct ? 'DISTINCT ' : ''}${
          quoteExpressionIdentifier(
              exposeOperand(lowering, reads[i], metric.name))})`);

  const opts = optionsClause(
      elementDescription(metric.description), metric.aiContext?.synonyms,
      aiExtensions(metric.aiContext));
  const measure = `MEASURE(${body}) AS ${quoteIfReserved(metric.name)}`;
  lowering.measures.push(opts ? `${measure} ${opts}` : measure);
  lowering.measureNames.push(metric.name);
}

// What a metric's aggregate operand reads on `entity`'s node table: `sql`,
// local to the table, with each field it names as `<entity>.<field>` read
// through that field's own SQL (see MetricPlacementInput.localSql). When the
// operand is a field of `entity`, written as `<entity>.<field>` or bare, `sql`
// is that field's SQL. The operand names a field in any letter case unless it
// quotes the name (see declaredName). `column` is the column's name without
// quotes when the SQL is one column of the table: a column no field names,
// written as `<entity>.<column>` or bare, or the column a field reads whole.
//
// `skip` is set instead when the operand reads a field the node table leaves
// out, and says which.
type OperandRead = {sql: string; column?: string}|{skip: string};
function readFieldOperand(
    entity: Entity, field: Field, input: MetricPlacementInput): OperandRead {
  const read = input.renderedFieldSql(entity, field);
  return 'sql' in read ?
      {sql: read.sql, column: loneColumn(read.sql)} :
      {skip: `aggregates ${read.reads}`};
}

function readOperand(
    entity: Entity, operand: string, input: MetricPlacementInput,
    quotedMatch: QuotedMatch = 'exact', scoped = false): OperandRead {
  if (scoped) {
    const column = soleColumn(operand, 'BIGQUERY');
    const bare = column !== undefined ?
        (column.qualifier === undefined ?
             {name: column.name, quoted: Boolean(column.quotedName)} :
             undefined) :
        (() => {
          const lone = parseLoneColumn(operand);
          return lone === undefined ?
              undefined :
              {name: lone.name, quoted: lone.raw !== undefined};
        })();
    if (bare !== undefined) {
      const name = declaredName(
          bare.name, bare.quoted, input.fieldNames(entity), quotedMatch);
      const field = name === undefined ?
          undefined :
          entity.fields.find(f => f.name === name);
      if (field) return readFieldOperand(entity, field, input);
      return {sql: operand.trim(), column: bare.name};
    }
    const read = input.localSql(entity, operand, quotedMatch, true);
    return 'sql' in read ? {sql: read.sql} : {skip: `reads ${read.reads}`};
  }
  // Checked before any column: a field is read through its own SQL, which may
  // name another column, while a column of the same name may hold something
  // else. The SQL parser reads the entity's qualifier renamed, as placeMetric
  // does, since it cannot read one it reserves, as in `Date.days`.
  const {text, stand} = standInQualified(operand, entity.name, quotedMatch);
  const column = soleColumn(text, 'BIGQUERY');
  const own = column !== undefined &&
      (column.qualifier === undefined ||
       column.qualifier.toLowerCase() === stand);
  const name = own ?
      declaredName(
          column.name, column.quotedName, input.fieldNames(entity),
          quotedMatch) :
      undefined;
  const field =
      name === undefined ? undefined : entity.fields.find(f => f.name === name);
  if (field) return readFieldOperand(entity, field, input);
  const read = input.localSql(entity, operand, quotedMatch);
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
  lowering.derivedNames.push(name);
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
export function fieldExpression(f: Field): string|undefined {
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

  const parts = [project, dataset, name].filter((p): p is string => !!p);
  return `\`${parts.join('.')}\``;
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
// `ai_context` members emit nothing. Each `examples` item is kept verbatim;
// Knowledge Catalog's `overview` aspect omits empty strings because its
// `examples[].content` field is required.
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

// The `(key, value)` pairs for BigQuery's `extensions` option on a field: its
// aiExtensions, then `is_time` as `true` when the field is a time dimension
// (see isTimeDimension), then its trimmed `label`. A whitespace-only label
// emits nothing.
export function fieldExtensions(field: Field): Array<[string, string]> {
  const out = aiExtensions(field.aiContext);
  if (isTimeDimension(field)) out.push(['is_time', 'true']);
  const label = field.label?.trim();
  if (label) out.push(['label', label]);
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
