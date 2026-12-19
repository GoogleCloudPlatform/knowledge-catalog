// Generates GoogleSQL property-graph DDL from the Semantic Model IR, for any
// engine that takes the GoogleSQL `CREATE PROPERTY GRAPH` statement.
//
// The IR (./ir) is pure semantics. This module emits a single `CREATE OR
// REPLACE PROPERTY GRAPH` statement over the entities' existing base tables:
// node tables, edge tables, labels, properties, and key and join columns. Both
// BigQuery and Spanner take that same statement. A `GraphEngine` carries what
// differs between the engines:
//
//   1. Names. How a table and the graph itself are named (BigQuery writes
//      `project.dataset.table` and qualifies the graph name; a Spanner graph
//      lives in one database and names both bare).
//   2. Measures. Which metrics become properties (BigQuery lowers each to a
//      `MEASURE(...)`; Spanner Graph has none).
//   3. Element metadata. The per-element `OPTIONS` clause carrying
//      descriptions, synonyms, and AI context extensions (BigQuery has one;
//      Spanner has none).
//   4. SQL text. Which SQL a field binds to: the engine's own dialect entry
//      (`BIGQUERY` or `SPANNER`), falling back to the `ANSI_SQL` one. A field
//      that names a sibling field reads that sibling's SQL in its place (see
//      fieldSql).
//
// ./bigquery supplies the BigQuery engine, and ./spanner the Spanner engine.
//

import {AiContext, Association, Entity, expressionDialectFor, Field, isFieldBound, isOssie03Version, Metric, referencedSide, Relationship, SemanticModel, SqlDialect,} from './ir';
import {entityWord, flavorOf} from './loader';
import {NameLookup, QuotedMatch} from './names';
import {declaredFieldNames, resolveInheritance, survivingModel} from './resolve_inheritance';
import {filterExcludedMetrics, resolveKeyOrJoinField} from './resolve_profiles';
import {bareFieldsSpliced, entryQuotedMatch, fieldsNamed, isColumnName, selfReferenceMessage, withSiblingsSpliced} from './sql_expr_utils';
import {backtick, isReservedKeyword, isSimpleIdentifier, NILADIC_DATETIME, quoteColumnIfReserved, quoteIdentifier, quoteIfReserved} from './sql_identifiers';
import {sqlExpressionTree} from './sql_parser';

export interface GenerateResult {
  ddl: string;         // CREATE OR REPLACE PROPERTY GRAPH ...
  warnings: string[];  // skipped metrics, unresolved table refs, etc.
  // Each node table, then each edge table, in the order the DDL writes them.
  elements: GraphElement[];
}

// One node or edge table of the graph. Each column and property text is
// written as the DDL writes it.
export interface GraphElement {
  // A node table belongs to the entity `name` names, and an edge table to the
  // relationship. The table is read from `dataSource`.
  kind: 'node'|'edge';
  name: string;
  dataSource: string;
  table: string;
  // The KEY columns.
  key: string[];
  // An edge's SOURCE KEY and then DESTINATION KEY clause: the node it
  // references, the edge table's columns, and the node table's columns they
  // reference. Empty for a node table.
  references: Array<{entity: string; from: string[]; columns: string[]}>;
  // Each field property the table lists under any of its labels, once, with
  // the text the DDL writes for it, such as `dept AS code`, and the SQL it
  // reads in the table, such as `dept`.
  properties: Array<{name: string; text: string; sql: string}>;
  // Each measure the node table lists, as the DDL writes it, such as
  // `MEASURE(SUM(amount)) AS total`. Empty for an edge table, and on an engine
  // with no measures.
  measures: string[];
}

// What the generator knows about the graph when it hands the model's metrics
// to an engine's measure placement.
export interface MetricPlacementInput {
  // Every entity of the inheritance-resolved model, abstract and skipped too.
  entityByName: ReadonlyMap<string, Entity>;
  // Entities that form no node table (abstract, extended by another entity,
  // or no KEY).
  skipped: ReadonlySet<string>;
  // Entities another entity extends. None of them forms a node table.
  parents: ReadonlySet<string>;
  // What a warning calls an entity, as entityWord gives it for the model.
  word: ReturnType<typeof entityWord>;
  // The SQL `field` of `entity` renders from on the node table (see fieldSql).
  // When it has none there, `reads` is what a warning says it reads, as in
  // "field 'net', which reads field 'gross', which has no 'BIGQUERY' or
  // 'ANSI_SQL' expression".
  renderedFieldSql(entity: Entity, field: Field): {sql: string}|{reads: string};
  // `sql`, written on `entity`'s table, as that table reads it: each field of
  // `entity` it names as `<entity>.<field>` reads as that field's own SQL, as
  // in a field expression (see fieldSql), and other columns lose the
  // `<entity>.` qualifier. When `scoped` is true (entity-scoped metrics), bare
  // field names of `entity` read as their field SQL while qualified paths and
  // other bare names stay untouched. When a field it names has no SQL, `reads`
  // is as for renderedFieldSql.
  localSql(entity: Entity, sql: string, quotedMatch?: QuotedMatch,
           scoped?: boolean):
      {sql: string}|{reads: string};
  // The names of `entity`'s fields, read into a lookup once for the
  // generation.
  fieldNames(entity: Entity): NameLookup;
  // Set for 0.3.0 models, where primary_key and join lists name fields.
  ossie03?: boolean;
  // Set for vanilla 0.3.0 models, where key and join entries accept Ossie
  // double-quoted upper-case identifiers.
  vanilla?: boolean;
  // Entity-scoped metrics declared on entities of the model (0.3.0).
  entityMetrics?: ReadonlyArray<{metric: Metric; owner: Entity}>;
  // Per-metric quoted matching for the entry this engine reads (an ANSI_SQL
  // fallback uses exact matching in 0.3.0).
  quotedMatchFor?(metric: Metric): QuotedMatch;
}

// The properties an engine's measure placement adds to one node table after
// its fields, each as the DDL writes it: the operand properties the measures
// aggregate, then the measures.
export interface PlacedMetrics {
  operands: string[];
  measures: string[];
}

// The engine's name, and the four ways the engines differ (see the header).
// Everything else about the graph is shared.
export interface GraphEngine {
  // The engine's name as warnings write it ("the BigQuery push ...").
  name: string;

  // 1. Names. `table` names an element table from its `dataSource`, or from
  // the entity's name when an edge's backing entity is unknown; `graphName`
  // names the graph.
  table(dataSource: string, warnings: string[], context: string): string;
  graphName(model: SemanticModel): string;

  // 2. Measures. Places the model's metrics on node tables, keyed by entity
  // name, warning for each metric it skips. Each entry is the properties the
  // entity's node table lists after its fields. An entity absent from the
  // result carries no measures.
  placeMetrics(
      metrics: Metric[], input: MetricPlacementInput,
      warnings: string[]): Map<string, PlacedMetrics>;

  // 3. Element metadata. The trailing metadata clause for a label (from an
  // entity's or relationship's description and AI context) and for a field
  // property, or undefined when there is none to emit.
  elementOptions(description: string|undefined, ai: AiContext|undefined):
      string|undefined;
  fieldOptions(field: Field): string|undefined;

  // 4. SQL text. The engine's dialect, as warnings name it, and the SQL a field
  // binds to on this engine, or undefined when the engine has none for it.
  dialect: SqlDialect;
  fieldExpression(field: Field): string|undefined;
}

/**
 * Generates the property-graph DDL for a semantic model on one engine.
 *
 * The generated statement references the entities' existing base tables; it
 * does not create them. Returns the DDL plus any warnings collected while
 * mapping the IR (e.g. metrics that could not be placed on a single table).
 *
 * Only a concrete leaf, an entity that is not abstract and that no other entity
 * extends, forms a node table. Throws when the model yields no valid node table
 * -- it declares no entities, every entity is abstract or extended by another,
 * or every leaf lacks a KEY -- since a property graph with an empty NODE TABLES
 * block is invalid DDL that the engine would reject.
 */
export function generateGraphDdl(
    model: SemanticModel, engine: GraphEngine): GenerateResult {
  const warnings: string[] = [];

  // Resolve entity-level inheritance (`extends`) before generating: this
  // flattens each subclass's inherited fields down and expands `extends` to the
  // full transitive ancestor set, so labels and property signatures can be read
  // straight off the resolved model. Only the graph legs run this; the KC push
  // consumes the raw model, so its output is unaffected. An inherited field
  // that names a field of its ancestor names the subtype's field of that name,
  // and renders from its SQL (see fieldSql).
  const excludedNames = new Set(model.excludedEntities ?? []);
  const inputModel = survivingModel(model, excludedNames);
  const resolved = resolveInheritance(inputModel, undefined, {requalify: true});
  warnings.push(...resolved.warnings);

  // The IR requires entities/relationships/metrics, but be defensive against a
  // hand-built or partially-deserialized model rather than throwing on `.map`.
  const entities = resolved.model.entities ?? [];
  const relationships = resolved.model.relationships ?? [];

  // Knowledge Catalog is the only system an action or a constraint reaches
  // (kc_actions.ts, kc_constraints.ts), so this leg emits nothing for either.
  // Warn once each, so an author who declared them learns where they go. A push
  // that leaves Knowledge Catalog out warns separately that they reach nothing
  // at all (see commands.ts).
  const actions = resolved.model.actions ?? [];
  if (actions.length) {
    warnings.push(
        `${actions.length} action(s) reach Knowledge Catalog only; the ` +
        `${engine.name} push deploys none of them.`);
  }
  const constraints = resolved.model.constraints ?? [];
  if (constraints.length) {
    warnings.push(
        `${constraints.length} constraint(s) reach Knowledge Catalog only; ` +
        `the ${engine.name} push deploys none of them.`);
  }

  // Only a concrete leaf forms a node table: an entity that is not abstract
  // and that no other entity extends. An abstract entity has no table. A
  // parent's label already reaches every row of its descendants' tables, so a
  // node table of its own would add its rows to that label as well. Either
  // kind survives only as a LABEL on its descendants' node tables, which carry
  // its flattened fields. `parentNames` unions `extends` from unpruned
  // `model.entities` (before `survivingModel` drops excluded subtypes) and
  // `model.nonLeafEntities` (recorded by `pruneUnavailable`), so excluding or
  // pruning subtypes does not promote a concrete supertype into a node table.
  const abstractNames =
      new Set(entities.filter(e => e.abstract).map(e => e.name));
  const parentNames = new Set([
    ...(model.entities ?? []).flatMap(e => e.extends ?? []),
    ...(model.nonLeafEntities ?? []),
  ]);

  // A graph node table requires a non-empty KEY: the entity's primary key
  // (nodeKey). An entity without one cannot form a valid node, so skip it and,
  // below, any edge that references it rather than emit `KEY()`, which is
  // invalid DDL.
  const skipped = new Set<string>();
  const validEntities = entities.filter(entity => {
    // An abstract entity, a parent, or an excluded entity has no node table by
    // design, not for a defect, so skip it without a warning.
    if (abstractNames.has(entity.name) || parentNames.has(entity.name) ||
        excludedNames.has(entity.name)) {
      skipped.add(entity.name);
      return false;
    }
    if (nodeKey(entity).length) return true;
    warnings.push(
        `entity '${
            entity.name}': empty KEY (no primary key); node table skipped, ` +
        `as a graph node requires a KEY`);
    skipped.add(entity.name);
    return false;
  });

  const ossie03 = isOssie03Version(model.version);
  const vanilla = ossie03 && flavorOf(model.version) === 'ossie';
  const entityByName = new Map(entities.map(e => [e.name, e]));
  // Each entity with its field names read once for the generation. The
  // generation renders its own copy of the model (see resolveInheritance) and
  // changes no field list.
  const owners = new Map(
      entities.map(e => [e.name, fieldOwner(e, ossie03)]));

  // The ancestors some node table carries as labels. An abstract entity or a
  // parent that none of them carries produces no graph element at all, so warn
  // rather than let it vanish silently: its only descendants are abstract or
  // were skipped for an empty KEY. One that a node table carries survives only
  // as a LABEL on its descendants, and only a table's DEFAULT LABEL may carry
  // OPTIONS, so its own description and AI context reach no element. Warn
  // whenever the engine would have written a clause for it.
  const labelled = new Set(validEntities.flatMap(e => e.extends ?? []));
  const word = entityWord(model);
  for (const entity of entities) {
    const {name} = entity;
    if (labelled.has(name)) {
      if (engine.elementOptions(entity.description, entity.aiContext)) {
        warnings.push(
            `${word} '${name}' is a supertype in a class hierarchy; its ` +
            `metadata is dropped (a supertype is only a LABEL on its ` +
            `subtypes, and ${engine.name} accepts OPTIONS only on a table's ` +
            `DEFAULT LABEL)`);
      }
    } else if (abstractNames.has(name) && !excludedNames.has(name)) {
      warnings.push(
          `abstract ${word} '${name}' has no table, and no ${word} with a node ` +
          `table extends it, so it produces no graph element`);
    } else if (parentNames.has(name) && !excludedNames.has(name)) {
      warnings.push(
          `${word} '${name}' is extended by another ${word}, so it has no node ` +
          `table, and no ${word} with a node table extends it, so it produces ` +
          `no graph element`);
    }
  }

  // A property graph must have at least one NODE TABLE; an empty `NODE TABLES
  // ()` block is invalid DDL under any circumstance. When no entity can form a
  // node — the model declares none, every one is abstract or extended by
  // another (neither forms a node), or every leaf was skipped for an empty KEY
  // — fail loudly rather than emit a graph the engine would reject. The
  // collected skip reasons ride along in the error so the caller sees why each
  // entity dropped.
  if (!validEntities.length) {
    let reason: string;
    if (!(model.entities ?? []).length) {
      reason = 'the model declares no entities';
    } else if ((model.entities ?? []).every(e => e.abstract)) {
      reason =
          'every entity is abstract (a table-less supertype forms no node table)';
    } else if (!entities.length || entities.every(
                   e => abstractNames.has(e.name) || parentNames.has(e.name) ||
                       excludedNames.has(e.name))) {
      reason = excludedNames.size ?
          `every ${word} is abstract, extended by another ${word}, or excluded ` +
              `(only a bound concrete leaf forms a node table)` :
          `every ${word} is abstract or extended by another ${word} (only ` +
              `a concrete leaf forms a node table)`;
    } else {
      const leaf =
          parentNames.size || abstractNames.size ? 'concrete leaf ' : '';
      reason = `every ${leaf}entity was skipped because it has no primary ` +
          'key (a graph node requires a KEY)';
    }
    throw new Error(
        `cannot generate a property graph: ${reason}; a graph requires at ` +
        `least one NODE TABLE` +
        (warnings.length ? `\n${warnings.join('\n')}` : ''));
  }

  // Metrics are model-level or entity-scoped (0.3.0); the engine places each
  // on a node table or skips it. The result is keyed by entity name; entries on
  // a skipped entity never render.
  // The SQL `sql` gives, or, when a field on the way has none, what a warning
  // says it reads: each field on `through`, then those `sql` went through.
  const readOf = (entity: Entity, sql: FieldSql, through: string[]) =>
      'sql' in sql ? {sql: sql.sql} : {
        reads: missingSibling(
            'through' in sql ? [...through, ...sql.through] : through, entity,
            engine)
      };
  const excludedMetrics = new Set(model.excludedMetrics ?? []);
  const activeMetrics =
      filterExcludedMetrics(model, excludedNames, excludedMetrics);
  const entityMetrics = entities
      .filter(owner => !excludedNames.has(owner.name))
      .flatMap(owner => (owner.metrics ?? [])
          .filter(metric => !excludedMetrics.has(`${owner.name}.${metric.name}`))
          .map(metric => ({metric, owner})));
  const measurePropertiesByEntity = engine.placeMetrics(
      activeMetrics, {
        entityByName,
        skipped,
        parents: parentNames,
        word,
        renderedFieldSql: (entity, field) => readOf(
            entity, fieldSql(field, owners.get(entity.name)!, engine),
            [field.name]),
        localSql: (entity, sql, match = 'exact', scoped = false) => {
          const owner = owners.get(entity.name)!;
          const readField = (name: string) => fieldSql(
              entity.fields.find(f => f.name === name)!, owner, engine);
          return readOf(
              entity,
              scoped ? bareFieldsRead(sql, owner, readField, match) :
                       siblingsRead(sql, owner, readField, match),
              []);
        },
        fieldNames: entity => owners.get(entity.name)!.names,
        ossie03,
        vanilla,
        entityMetrics,
        quotedMatchFor: metric => entryQuotedMatch(
            model.version, expressionDialectFor(metric, engine.dialect)),
      },
      warnings);

  // The properties under each ancestor's label: of the fields the ancestor
  // declares or inherits, those that every node table below it binds with SQL
  // for this engine. Every table that carries a label must declare the same
  // properties under it, by name and type, so a field that one leaf leaves out
  // (its profile excludes it, or this engine has no SQL for it) is left out of
  // that label on every leaf, while each leaf's DEFAULT LABEL keeps all it
  // binds. Each leaf reads the properties from its own binding: the engines
  // match a shared label by property name and type, not by column. The type is
  // that of each leaf's column, so the engine rejects a graph whose leaves bind
  // one property to columns of different types. The names are read from the
  // model as given, before resolution, because resolution leaves off the
  // fields a profile excludes on the entity itself, and an exclusion on an
  // entity with no node table excludes nothing from the graph.
  const fieldNames = declaredFieldNames(inputModel);
  const ancestorProperties = new Map<string, string[]>();
  for (const name of labelled) {
    const leaves = validEntities.filter(e => e.extends?.includes(name));
    ancestorProperties.set(
        name,
        [...fieldNames.get(name)!.names]
            .filter(
                field => leaves.every(
                    leaf => leaf.fields.some(
                        f => f.name === field &&
                            'sql' in fieldSql(
                                f, owners.get(leaf.name)!, engine)))));
  }

  const elements: GraphElement[] = [];
  const nodeTables = validEntities.map(
      entity => renderNodeTable(
          entity, owners.get(entity.name)!,
          measurePropertiesByEntity.get(entity.name) ??
              {operands: [], measures: []},
          ancestorProperties, engine, warnings, elements, ossie03, vanilla));

  const entitiesByName = new Map(validEntities.map(e => [e.name, e]));
  const edgeTables =
      relationships
          .filter(rel => {
            // An edge REFERENCES both endpoint nodes; if either was skipped the
            // edge cannot resolve, so drop it too.
            const dangling = [
              ...new Set([rel.source.entity, rel.destination.entity]),
            ].filter(n => skipped.has(n) || excludedNames.has(n));
            if (!dangling.length) return true;
            if (dangling.some(n => excludedNames.has(n))) return false;
            warnings.push(
                `relationship '${rel.name}': references skipped entity ` +
                `${dangling.map(n => `'${n}'`).join(', ')}; edge omitted`);
            return false;
          })
          .map(rel => renderEdgeTable(
                   rel, entitiesByName, owners, engine, warnings, elements,
                   ossie03, vanilla));

  const graphName = engine.graphName(resolved.model);

  const blocks: string[] = [
    `CREATE OR REPLACE PROPERTY GRAPH ${graphName}`,
    `NODE TABLES (\n${nodeTables.join(',\n')}\n)`,
  ];
  if (edgeTables.length) {
    blocks.push(`EDGE TABLES (\n${edgeTables.join(',\n')}\n)`);
  }

  // The model's own description and AI context go to Knowledge Catalog's model
  // entry (see knowledge_catalog.ts), not the graph; bigquery.ts's
  // optionsClause says why.

  return {
    ddl: blocks.join('\n') + ';\n',
    warnings: dedupe(warnings),
    elements,
  };
}


// Renders an entity's node table, and adds its record to `elements`. `owner`
// is the entity with its field names read (see fieldOwner).
function renderNodeTable(
    entity: Entity, owner: FieldOwner, placed: PlacedMetrics,
    ancestorProperties: Map<string, string[]>, engine: GraphEngine,
    warnings: string[], elements: GraphElement[], ossie03 = false,
    vanilla = false): string {
  const table =
      engine.table(entity.dataSource, warnings, `entity '${entity.name}'`);

  // Order: declared fields, then the engine's measure properties (any operand
  // properties synthesized for measures, then the measures themselves, which
  // reference those operand properties).
  // A field is kept when the engine has SQL for it. That is narrower than
  // isFieldBound, which availability pruning tests: a field bound only by
  // another engine's SQL is bound, yet this engine has nothing to emit for it.
  // Skip such a field with a warning naming the engine's dialect rather than
  // emit that other engine's SQL. A field with no SQL at all is unbound;
  // pruning normally strips it before generation, but a caller that generates
  // DDL straight from a bindingOptional load without pruning could still reach
  // here with one, such as a purely logical field. Skip it too rather than emit
  // `<name>` as a phantom bare column the source table does not have. A field
  // that names a sibling the engine has no SQL for has none either, so it is
  // skipped with a warning naming that sibling.
  const boundFields = entity.fields.filter(f => {
    const sql = fieldSql(f, owner, engine);
    if ('sql' in sql) return true;
    warnings.push(
        'through' in sql ?
            `entity '${entity.name}': field '${f.name}' reads ${
                missingSibling(sql.through, owner, engine)}; omitted from ` +
                `the node table` :
            isFieldBound(f) ?
            `entity '${entity.name}': field '${f.name}' has no '${
                engine.dialect}' or 'ANSI_SQL' expression; omitted from the ` +
                `node table` :
            `entity '${entity.name}': field '${f.name}' has no column under ` +
                `this binding; omitted from the node table (bind it, or ` +
                `govern the logical model in Knowledge Catalog instead)`);
    return false;
  });
  // Each field renders from this entity's own binding, keyed by name, and the
  // DEFAULT LABEL and every `LABEL <ancestor>` block read that one rendering. A
  // field this entity restates reads its own column; one it does not restate
  // carries the binding of the nearest ancestor that gives one, which
  // resolveInheritance localized to this table.
  const rendered = new Map(
      boundFields.map(f => [f.name, renderFieldProperty(f, owner, engine)]));
  const properties =
      [...rendered.values(), ...placed.operands, ...placed.measures];

  const key = keyFieldColumns(
      nodeKey(entity), owner, engine, warnings, `entity '${entity.name}'`,
      ossie03, vanilla);
  const lines = [
    line(1, `${table} AS ${quoteIfReserved(entity.name)}`),
    line(2, `KEY(${key.join(', ')})`),
  ];
  // A node that declares ancestor LABELs must use an EXPLICIT `DEFAULT LABEL`:
  // BigQuery rejects a bare (implicit default) PROPERTIES clause immediately
  // followed by explicit LABEL clauses (verified live -- "Expected \")\" ...
  // but got keyword LABEL"), and the validated shared-label shape is `DEFAULT
  // LABEL PROPERTIES(...)`. A node outside any hierarchy keeps the implicit
  // form. Only a leaf has a node table, so no other table shares this node's
  // own label, and its description and synonyms stay on it.
  if (entity.extends?.length) lines.push(line(2, 'DEFAULT LABEL'));
  const labelOpts = engine.elementOptions(entity.description, entity.aiContext);
  if (labelOpts) lines.push(line(2, labelOpts));
  lines.push(propertiesClause(properties));

  // Inheritance: declare one LABEL per transitive ancestor (resolveInheritance
  // expanded `extends` to the full ancestor set), so `MATCH (:Ancestor)` also
  // matches this node. Each lists the properties every leaf under that
  // ancestor binds (see generateGraphDdl), read from this table's renderings.
  // When the leaves share none, the label lists NO PROPERTIES, since a label
  // with no properties clause exposes every column of its table.
  for (const ancestorName of entity.extends ?? []) {
    lines.push(line(2, `LABEL ${quoteIfReserved(ancestorName)}`));
    const signature = (ancestorProperties.get(ancestorName) ?? [])
                          .map(name => rendered.get(name)!);
    lines.push(propertiesClause(signature));
  }
  elements.push({
    kind: 'node',
    name: entity.name,
    dataSource: entity.dataSource,
    table,
    key,
    references: [],
    properties: boundFields.map(f => propertyOf(f, owner, engine)),
    measures: placed.measures,
  });
  return lines.join('\n');
}

// The properties clause of a node table, label or edge. An empty list gives NO
// PROPERTIES: BigQuery and Spanner read a missing clause as PROPERTIES ARE ALL
// COLUMNS, which would expose every column of the table, including one a
// profile leaves out.
function propertiesClause(properties: string[]): string {
  return properties.length ? propertiesBlock(properties) :
                             line(2, 'NO PROPERTIES');
}

// The fields a field expression may name as `<name>.<field>`: an entity's,
// or a relationship's association table's under the relationship's name.
// `names` holds their names, read once for the generation.
interface FieldOwner {
  name: string;
  fields: Field[];
  names: NameLookup;
  // True for 0.3.0 models, where field expressions read backing-table columns
  // directly without splicing sibling fields.
  ossie03: boolean;
}

// `owner`'s name and fields, with their names read into a lookup.
function fieldOwner(
    owner: Pick<Entity, 'name'|'fields'>, ossie03 = false): FieldOwner {
  return {
    name: owner.name,
    fields: owner.fields,
    names: new NameLookup(owner.fields.map(f => f.name)),
    ossie03,
  };
}

// What a field renders from on one engine: its SQL, local to its table; or
// `noSql` when the engine has no SQL for it; or, when it names a sibling the
// engine has no SQL for, the chain of siblings it reads through, from the one
// it names to the one with no SQL.
type FieldSql = {sql: string}|{noSql: true}|{through: string[]};

// The SQL `field` of `owner` renders from on `engine`. The text is the
// engine's (fieldExpression), and a field may name a sibling field in it as
// `<owner>.<field>`. Each sibling it names is replaced with that sibling's
// own SQL for the engine, in parentheses unless that SQL is a lone column,
// TRUE, FALSE or NULL, or already in parentheses, and every other column
// loses the owner's qualifier; the rest of the text stays as written. Both engines' SQL is read as BigQuery's.
// Throws when the field names itself, directly or through its siblings, since
// no SQL can render it; push validation rejects such a model first
// (validateExpressionReferences). When `owner.ossie03` is set (0.3.0), returns
// the trimmed expression verbatim without splicing sibling fields.
function fieldSql(
    field: Field, owner: FieldOwner, engine: GraphEngine,
    path: readonly string[] = []): FieldSql {
  const raw = engine.fieldExpression(field);
  if (raw === undefined) return {noSql: true};
  // In 0.3.0, field expressions read backing-table columns directly without
  // splicing sibling fields; trim outer whitespace (such as YAML block
  // scalars) so quoteColumnIfReserved matches loneColumn on reserved keywords.
  if (owner.ossie03) return {sql: raw.trim()};
  const chain = [...path, field.name];
  return siblingsRead(raw, owner, name => {
    if (chain.includes(name)) {
      throw new Error(
          selfReferenceMessage(owner.name, chain.slice(chain.indexOf(name))));
    }
    return fieldSql(
        owner.fields.find(f => f.name === name)!, owner, engine, chain);
  });
}

// `expr`, SQL on `owner`'s table, local to that table, with each sibling it
// names as `<owner>.<field>` replaced with what `read` gives for that sibling
// (see fieldSql). A sibling named in another letter case, as in
// `orders.AMOUNT`, is replaced too (see fieldsNamed). When a sibling has no
// SQL, `through` runs from it to the sibling with none.
function siblingsRead(
    expr: string, owner: FieldOwner, read: (name: string) => FieldSql,
    quotedMatch: QuotedMatch = 'exact'): {sql: string}|{through: string[]} {
  const named = new Set(
      fieldsNamed(expr, owner.name, owner.names, undefined, quotedMatch) ?? []);
  const replacements = new Map<string, string>();
  for (const name of named) {
    const sibling = read(name);
    if ('noSql' in sibling) return {through: [name]};
    if ('through' in sibling) return {through: [name, ...sibling.through]};
    // A sibling bound to a reserved column, such as `order`, reads it quoted,
    // and one bound to TRUE, FALSE or NULL reads that value.
    replacements.set(name, parenthesized(quoteColumnIfReserved(sibling.sql)));
  }
  return {sql: withSiblingsSpliced(expr, owner.name, replacements, quotedMatch)};
}

// Replaces each unqualified field reference of `owner` in `expr` with its
// rendered SQL from `read`, leaving qualified paths and non-field columns
// untouched. Returns `{through}` when a referenced field has no SQL.
function bareFieldsRead(
    expr: string, owner: FieldOwner,
    read: (name: string) => FieldSql,
    quotedMatch: QuotedMatch = 'exact'): {sql: string}|{through: string[]} {
  const res = bareFieldsSpliced<string[]>(expr, owner.names, name => {
    const field = read(name);
    if ('noSql' in field) return {abort: [name]};
    if ('through' in field) return {abort: [name, ...field.through]};
    return {sql: parenthesized(quoteColumnIfReserved(field.sql))};
  }, quotedMatch);
  return 'abort' in res ? {through: res.abort} : res;
}

// `sql` in parentheses, unless it is a lone column, TRUE, FALSE or NULL, or
// already in them.
function parenthesized(sql: string): string {
  const tree = sqlExpressionTree(sql, 'BIGQUERY');
  const kind = tree && Object.keys(tree).length === 1 ?
      Object.keys(tree)[0] :
      undefined;
  return kind === 'column' || kind === 'boolean' || kind === 'null' ||
          kind === 'paren' ?
      sql :
      `(${sql})`;
}

// What a warning says a field reads when it names a sibling the engine has no
// SQL for: each sibling on `through`, and what the last one lacks.
function missingSibling(
    through: string[], owner: Pick<FieldOwner, 'fields'>,
    engine: GraphEngine): string {
  const last = owner.fields.find(f => f.name === through[through.length - 1]);
  const lacks = last && isFieldBound(last) ?
      `has no '${engine.dialect}' or 'ANSI_SQL' expression` :
      `has no column under this binding`;
  return `${through.map(n => `field '${n}'`).join(', which reads ')}, ` +
      `which ${lacks}`;
}

// Renders a field as a graph property: a bare column when the expression is
// just the column, else `<expr> AS <name>`. Attaches the engine's metadata
// clause (description, AI context, label and time role) after it per the
// `derived_property` rule. A node table leaves out a field with no
// expression, with a warning. An association edge exposes it as a bare column
// under its name.
function renderFieldProperty(
    field: Field, owner: FieldOwner, engine: GraphEngine): string {
  const core = renderFieldPropertyCore(field, owner, engine);
  const opts = engine.fieldOptions(field);
  return opts ? `${core} ${opts}` : core;
}

// Renders just the STRUCTURAL core of a field property -- the bare column, or
// `<expr> AS <name>` when the field maps a non-trivial expression -- with no
// trailing OPTIONS. In 0.2.0dev, this is the single place a field expression
// is lowered to its table-local form: resolve-inheritance rewrites an inherited
// field's expression into the child's frame (localizeInheritedField), then
// fieldSql strips the entity's own qualifier and splices sibling fields. In
// 0.3.0, fields read backing-table columns directly, so fieldSql emits the
// trimmed expression verbatim.
function renderFieldPropertyCore(
    field: Field, owner: FieldOwner, engine: GraphEngine): string {
  const sql = fieldSql(field, owner, engine);
  const alias = quoteIfReserved(field.name);
  if (!('sql' in sql)) return alias;
  // A field bound to the column of its name, such as `order` bound to `order`
  // or `` `order` ``, is that column. One named `null` and bound to NULL holds
  // the value.
  const local = quoteColumnIfReserved(sql.sql);
  return local === alias ? alias : `${local} AS ${alias}`;
}

// A field property as GraphElement lists it. A field with no SQL reads the
// column of its name.
function propertyOf(field: Field, owner: FieldOwner, engine: GraphEngine) {
  const sql = fieldSql(field, owner, engine);
  return {
    name: field.name,
    text: renderFieldPropertyCore(field, owner, engine),
    sql: 'sql' in sql ? sql.sql : field.name,
  };
}


// Returns an entity's primary key entries (physical columns in 0.2.0dev,
// declared field names in 0.3.0). Empty when the entity states none, in which
// case it gets no node table.
export function nodeKey(entity: Pick<Entity, 'keys'>): string[] {
  return entity.keys ?? [];
}

const VALUE_KEYWORDS = new Set(['TRUE', 'FALSE', 'NULL']);

// Parses a single unqualified GoogleSQL column (optionally wrapped in balanced
// outer parentheses) directly from GoogleSQL lexical rules: either a simple
// identifier (excluding TRUE/FALSE/NULL, bare niladic datetime calls, and
// parenthesized reserved keywords) or one non-empty backtick-quoted identifier
// with no raw line breaks. Returns the column name (with escaped backticks
// unescaped and other backslash escapes left raw for verbatim `keyColumnText`
// round-tripping) and, when backtick-quoted, the raw backtick token.
export function parseLoneColumn(sql: string): {name: string; raw?: string}|undefined {
  let s = sql.trim();
  let wrapped = false;
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let inBacktick = false;
    let closesAtEnd = true;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (inBacktick) {
        if (c === '\\') i++;
        else if (c === '`') inBacktick = false;
      } else if (c === '`') {
        inBacktick = true;
      } else if (c === '(') {
        depth++;
      } else if (c === ')') {
        depth--;
        if (depth === 0 && i < s.length - 1) {
          closesAtEnd = false;
          break;
        }
      }
    }
    if (!closesAtEnd || depth !== 0 || inBacktick) return undefined;
    s = s.slice(1, -1).trim();
    wrapped = true;
  }
  if (!s) return undefined;
  if (s.startsWith('`')) {
    if (s.length < 3 || !s.endsWith('`') || /[\r\n]/.test(s)) return undefined;
    let name = '';
    for (let i = 1; i < s.length - 1; i++) {
      if (s[i] === '\\') {
        if (i + 1 >= s.length - 1) return undefined;
        const next = s[++i];
        name += next === '`' ? '`' : `\\${next}`;
      } else if (s[i] === '`') {
        return undefined;
      } else {
        name += s[i];
      }
    }
    return name.length ? {name, raw: s} : undefined;
  }
  if (!isSimpleIdentifier(s)) return undefined;
  const upper = s.toUpperCase();
  if (VALUE_KEYWORDS.has(upper) || NILADIC_DATETIME.has(upper) ||
      (wrapped && isReservedKeyword(s))) {
    return undefined;
  }
  return {name: s};
}

// Returns the unquoted column name when `sql`, local to a table, is one
// unqualified GoogleSQL column (for example `amount`, `(amount)`, or
// `` `order` ``). Returns undefined for literals, bare niladic datetime calls,
// expressions, query parameters, parenthesized reserved keywords, empty or
// doubled backticks, trailing tokens, or qualified references.
export function loneColumn(sql: string): string|undefined {
  return parseLoneColumn(sql)?.name;
}

export type KeyFieldColumn =
    {kind: 'column'; field: Field; column: string; rawQuoted?: string;
     expression: string}|
    {kind: 'missing-field'}|
    {kind: 'no-expression'; field: Field}|
    {kind: 'not-one-column'; field: Field; expression: string};

// Resolves a 0.3.0 key or join entry on an inheritance-resolved entity to the
// single physical column its engine text reads. Used by node/edge/association
// DDL generation and graph deployment validation.
export function resolveKeyFieldColumn(
    entry: string, entity: Pick<Entity, 'fields'>,
    engine: Pick<GraphEngine, 'fieldExpression'>,
    fieldNames: NameLookup = new NameLookup(entity.fields.map(f => f.name)),
    vanilla = false): KeyFieldColumn {
  const name = resolveKeyOrJoinField(entry, fieldNames, vanilla);
  const field =
      name === undefined ? undefined : entity.fields.find(f => f.name === name);
  if (!field) return {kind: 'missing-field'};
  const expression = engine.fieldExpression(field);
  if (expression === undefined) return {kind: 'no-expression', field};
  const parsed = parseLoneColumn(expression);
  if (!parsed) {
    return {kind: 'not-one-column', field, expression: expression.trim()};
  }
  return {
    kind: 'column',
    field,
    column: parsed.name,
    ...(parsed.raw ? {rawQuoted: parsed.raw} : {}),
    expression,
  };
}

// Quotes `name` with backticks when it is a GoogleSQL reserved keyword or one
// of GoogleSQL's four niladic datetime functions, so expression positions (such
// as BigQuery MEASURE operands) read the identifier rather than a keyword or
// zero-argument datetime call.
export function quoteExpressionIdentifier(name: string): string {
  return NILADIC_DATETIME.has(name.toUpperCase()) ? backtick(name) :
                                                    quoteIfReserved(name);
}

// Formats a resolved key or join column for a KEY or REFERENCES list. Keeps
// backslash-escaped backtick tokens verbatim so physicalColumn does not escape
// them twice, and backticks GoogleSQL's four niladic datetime names so
// SELECT-based Spanner validation reads the column rather than the function.
function keyColumnText(column: string, rawQuoted?: string): string {
  if (rawQuoted?.includes('\\')) return rawQuoted;
  if (NILADIC_DATETIME.has(column.toUpperCase())) return backtick(column);
  return physicalColumn(column);
}

// Writes a key or join column as the column it names. An unquoted name is
// backtick-quoted when it is reserved or is not a simple identifier, and a
// backtick-quoted name is written as it is.
export function physicalColumn(column: string): string {
  return /^`[^`]+`$/.test(column) ? column : quoteIdentifier(column);
}

// Writes each 0.2.0dev key or join column (and association junction column)
// with physicalColumn. A value isColumnName rejects is an expression; push
// rejects it, and a caller that generates without validating gets it as
// written with a warning naming it.
function physicalColumns(
    columns: string[], engine: GraphEngine, warnings: string[],
    context: string): string[] {
  return columns.map(c => {
    if (isColumnName(c)) return physicalColumn(c);
    warnings.push(
        `${context}: key or join column '${c}' is not a physical column ` +
        `name; a KEY/REFERENCES site requires a column, so ${
            engine.name} will reject the generated DDL`);
    return c;
  });
}

// Writes each key or join entry as a physical column: directly via
// physicalColumns in 0.2.0dev, or resolved from the named field's engine text
// in 0.3.0. In 0.3.0 generation without prior validation, an unknown field, a
// field with no expression for the engine, or a field whose expression is not
// one unqualified column warns and falls back to the entry as written.
function keyFieldColumns(
    entries: string[], owner: FieldOwner, engine: GraphEngine,
    warnings: string[], context: string, ossie03: boolean,
    vanilla = false): string[] {
  if (!ossie03) return physicalColumns(entries, engine, warnings, context);
  return entries.map(entry => {
    const res = resolveKeyFieldColumn(
        entry, owner, engine, owner.names, vanilla);
    if (res.kind === 'column') {
      return keyColumnText(res.column, res.rawQuoted);
    }
    if (res.kind === 'missing-field') {
      warnings.push(
          `${context}: key or join entry '${entry}' is not a field of '${
              owner.name}'; a KEY/REFERENCES site requires a column, so ${
              engine.name} will reject the generated DDL`);
    } else if (res.kind === 'no-expression') {
      warnings.push(
          `${context}: key or join field '${owner.name}.${res.field.name}' ${
              isFieldBound(res.field) ?
                  `has no '${engine.dialect}' or 'ANSI_SQL' expression` :
                  'has no expression'}; a KEY/REFERENCES site requires a ` +
          `column, so ${engine.name} will reject the generated DDL`);
    } else {
      warnings.push(
          `${context}: key or join field '${owner.name}.${
              res.field.name}' reads '${
              res.expression}', which is not one column; a KEY/REFERENCES ` +
          `site requires a column, so ${
              engine.name} will reject the generated DDL`);
    }
    return entry;
  });
}


// Renders a relationship's edge table, and adds its record to `elements`.
function renderEdgeTable(
    rel: Relationship, entitiesByName: Map<string, Entity>,
    owners: Map<string, FieldOwner>, engine: GraphEngine, warnings: string[],
    elements: GraphElement[], ossie03 = false, vanilla = false): string {
  // A many-to-many relationship is backed by its own association table;
  // render it from that block.
  if (rel.association) {
    return renderAssociationEdge(
        rel, rel.association, entitiesByName, owners, engine, warnings,
        elements, ossie03, vanilla);
  }
  // Direct FK edge backed by `from` (ManyToOne/OneToOne) or `to` (OneToMany),
  // keyed by the backing node's key (nodeKey). Join entries are physical
  // columns in 0.2.0dev or resolved fields in 0.3.0.
  const sourceEntity = entitiesByName.get(rel.source.entity);
  const destEntity = entitiesByName.get(rel.destination.entity);
  const relCtx = `relationship '${rel.name}'`;
  const oneToMany = referencedSide(rel) === 'from';
  const backingEntity = oneToMany ? destEntity : sourceEntity;
  const backingName = oneToMany ? rel.destination.entity : rel.source.entity;
  const backingFallbackCols =
      oneToMany ? rel.destination.columns : rel.source.columns;
  let backing: string;
  let backingKey: string[];
  if (!backingEntity) {
    // Only hand-built IR gets here: the loader rejects a relationship whose
    // endpoint is not one of the model's entities. Name the table after the
    // entity.
    warnings.push(`relationship '${rel.name}': unknown ${
        oneToMany ? 'destination' : 'source'} entity '${backingName}'`);
    backing = engine.table(backingName, warnings, relCtx);
    backingKey = backingFallbackCols;
  } else {
    backing = engine.table(backingEntity.dataSource, warnings, relCtx);
    backingKey = nodeKey(backingEntity);
  }

  // ManyToOne/OneToOne: KEY and SOURCE KEY use source key; DESTINATION KEY
  // joins `from_columns` to `to_columns`. OneToMany: KEY and DESTINATION KEY
  // use destination key; SOURCE KEY joins `to_columns` to `from_columns`.
  const sourceOwner =
      sourceEntity ? owners.get(sourceEntity.name) : undefined;
  const destOwner = destEntity ? owners.get(destEntity.name) : undefined;
  const backingOwner = oneToMany ? destOwner : sourceOwner;
  const keyColumns = backingOwner ?
      keyFieldColumns(
          backingKey, backingOwner, engine, warnings, relCtx, ossie03,
          vanilla) :
      physicalColumns(backingKey, engine, warnings, relCtx);
  const fromColumns = sourceOwner ?
      keyFieldColumns(
          rel.source.columns, sourceOwner, engine, warnings, relCtx, ossie03,
          vanilla) :
      physicalColumns(rel.source.columns, engine, warnings, relCtx);
  const toColumns = destOwner ?
      keyFieldColumns(
          rel.destination.columns, destOwner, engine, warnings, relCtx,
          ossie03, vanilla) :
      physicalColumns(rel.destination.columns, engine, warnings, relCtx);
  const srcKeyCols = oneToMany ? toColumns : keyColumns;
  const srcRefCols = oneToMany ? fromColumns : keyColumns;
  const dstKeyCols = oneToMany ? keyColumns : fromColumns;
  const dstRefCols = oneToMany ? keyColumns : toColumns;
  const key = keyColumns.join(', ');
  elements.push({
    kind: 'edge',
    name: rel.name,
    dataSource: backingEntity?.dataSource ?? backingName,
    table: backing,
    key: keyColumns,
    references: [
      {entity: rel.source.entity, from: srcKeyCols, columns: srcRefCols},
      {entity: rel.destination.entity, from: dstKeyCols, columns: dstRefCols},
    ],
    properties: [],
    measures: [],
  });
  const lines = [
    line(1, `${backing} AS ${quoteIfReserved(rel.name)}`),
    line(2, `KEY(${key})`),
    line(
        2,
        `SOURCE KEY(${srcKeyCols.join(', ')}) REFERENCES ${
            quoteIfReserved(rel.source.entity)}(${srcRefCols.join(', ')})`),
    line(
        2,
        `DESTINATION KEY(${dstKeyCols.join(', ')}) REFERENCES ${
            quoteIfReserved(rel.destination.entity)}(${
            dstRefCols.join(', ')})`),
  ];

  // Edge metadata attaches to the DEFAULT LABEL: after the
  // SOURCE/DESTINATION clauses, before the properties clause (grammar:
  // element_table_definition).
  const labelOpts = engine.elementOptions(rel.description, rel.aiContext);
  if (labelOpts) lines.push(line(2, labelOpts));

  // A foreign-key relationship declares no fields of its own, so its edge
  // lists none.
  lines.push(propertiesClause([]));

  return lines.join('\n');
}


// Renders a many-to-many edge backed by an association (junction) table. Unlike
// a direct FK, the edge has its OWN backing table and KEY, each endpoint's
// SOURCE/DESTINATION KEY names the junction columns referencing the key of
// that entity's node, and the junction's own `fields` become edge PROPERTIES.
function renderAssociationEdge(
    rel: Relationship, assoc: Association, entitiesByName: Map<string, Entity>,
    owners: Map<string, FieldOwner>, engine: GraphEngine, warnings: string[],
    elements: GraphElement[], ossie03 = false, vanilla = false): string {
  const relCtx = `relationship '${rel.name}'`;
  const backing = engine.table(assoc.dataSource, warnings, relCtx);
  if (!assoc.keys?.length) {
    warnings.push(
        `relationship '${rel.name}': association table has no KEY; the edge ` +
        `table will be invalid (an edge requires a KEY)`);
  }

  // The REFERENCES target is the key of each endpoint's node (resolved from
  // fields in 0.3.0); fall back to the endpoint's own columns (and warn) when
  // the entity cannot be resolved.
  const refColumns = (end: {entity: string; columns: string[]}): string[] => {
    const entity = entitiesByName.get(end.entity);
    if (!entity) {
      warnings.push(
          `relationship '${rel.name}': unknown entity '${end.entity}'`);
      return physicalColumns(end.columns, engine, warnings, relCtx);
    }
    return keyFieldColumns(
        nodeKey(entity), owners.get(entity.name)!, engine, warnings, relCtx,
        ossie03, vanilla);
  };
  // The junction table's own key and join columns.
  const columns = (names: string[]): string[] =>
      physicalColumns(names, engine, warnings, relCtx);
  // In the order the DDL writes them, so their warnings come in that order.
  const key = columns(assoc.keys);
  const sourceColumns = columns(assoc.sourceColumns);
  const sourceRef = refColumns(rel.source);
  const destinationColumns = columns(assoc.destinationColumns);
  const destinationRef = refColumns(rel.destination);

  const lines = [
    line(1, `${backing} AS ${quoteIfReserved(rel.name)}`),
    line(2, `KEY(${key.join(', ')})`),
    line(
        2,
        `SOURCE KEY(${sourceColumns.join(', ')}) ` +
            `REFERENCES ${quoteIfReserved(rel.source.entity)}(${
                sourceRef.join(', ')})`),
    line(
        2,
        `DESTINATION KEY(${destinationColumns.join(', ')}) ` +
            `REFERENCES ${quoteIfReserved(rel.destination.entity)}(${
                destinationRef.join(', ')})`),
  ];

  // Edge metadata attaches to the DEFAULT LABEL: after the
  // SOURCE/DESTINATION clauses, before PROPERTIES (grammar:
  // element_table_definition).
  const labelOpts = engine.elementOptions(rel.description, rel.aiContext);
  if (labelOpts) lines.push(line(2, labelOpts));

  // The junction's own non-key fields are the edge's properties. In 0.2.0 they
  // name each other under the relationship's name; 0.3.0 keeps field
  // expressions unchanged without sibling splicing.
  const owner = fieldOwner(
      {name: rel.name, fields: assoc.fields ?? []}, ossie03);
  const listed =
      owner.fields
          .filter(f => {
            const sql = fieldSql(f, owner, engine);
            if ('sql' in sql || !isFieldBound(f)) return true;
            warnings.push(
                `relationship '${rel.name}': field '${f.name}' ` +
                ('through' in sql ?
                     `reads ${missingSibling(sql.through, owner, engine)}` :
                     `has no '${engine.dialect}' or 'ANSI_SQL' expression`) +
                `; omitted from the edge table`);
            return false;
          });
  lines.push(propertiesClause(
      listed.map(f => renderFieldProperty(f, owner, engine))));
  elements.push({
    kind: 'edge',
    name: rel.name,
    dataSource: assoc.dataSource,
    table: backing,
    key,
    references: [
      {entity: rel.source.entity, from: sourceColumns, columns: sourceRef},
      {
        entity: rel.destination.entity,
        from: destinationColumns,
        columns: destinationRef,
      },
    ],
    properties: listed.map(f => propertyOf(f, owner, engine)),
    measures: [],
  });

  return lines.join('\n');
}


// All generated indentation flows through this single mechanism: one nesting
// level == one INDENT. `line` indents one line to a depth; `list` indents a set
// of lines and joins them comma-separated; `propertiesBlock` is the shared
// `PROPERTIES( ... )` shape used by both node and edge tables. Keeping every
// indent derived from `depth` (rather than hardcoded spaces) makes the output
// indentation consistent by construction.
const INDENT = '  ';
const pad = (depth: number): string => INDENT.repeat(depth);
const line = (depth: number, text: string): string => `${pad(depth)}${text}`;
const list = (depth: number, lines: string[]): string =>
    lines.map(l => line(depth, l)).join(',\n');

function propertiesBlock(properties: string[]): string {
  return `${line(2, 'PROPERTIES(')}\n${list(3, properties)}\n${line(2, ')')}`;
}

function dedupe(items: string[]): string[] {
  return [...new Set(items)];
}
