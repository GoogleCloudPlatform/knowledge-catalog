// Behavior specification for the binding-profile passes
// (src/libts/semantic/resolve_profiles.ts): applyProfile and applyProfileFile
// overlay a profile's physical bindings onto a loaded logical model by name and
// enforce the binding-only contract; pruneUnavailable drops what a binding
// cannot answer and reports it.

import {beforeAll, describe, expect, spyOn, test} from 'bun:test';
import * as yaml from 'yaml';

import {expressionProblems, selfReferences} from '../../../src/libts/semantic/expression_checks';
import {Field, isFieldBound, ProfileEntityBinding, ProfileSpec, SemanticModel} from '../../../src/libts/semantic/ir';
import {generateCatalogResources} from '../../../src/libts/semantic/knowledge_catalog';
import * as loader from '../../../src/libts/semantic/loader';
import {entityAndMetricWarnings, fromDocument, joinKeyLoadWarnings, loadModels, loadSemanticModels, SemanticModelError} from '../../../src/libts/semantic/loader';
import {serializeModel} from '../../../src/libts/semantic/osi_converter';
import {catalogForm} from '../../../src/libts/semantic/pull_update';
import * as inheritance from '../../../src/libts/semantic/resolve_inheritance';
import {resolveInheritance} from '../../../src/libts/semantic/resolve_inheritance';
import {applyProfile, applyProfileFile, CompletenessOptions, filterExcludedMetrics, loadProfileFile, profileFieldsByEntity, profileForDocument, profileProblems, profileSpecOf, pruneUnavailable, sourcesDialect, TEST_ONLY, validateProfileCompleteness, validateProfileConsistency} from '../../../src/libts/semantic/resolve_profiles';
const {applyBindings} = TEST_ONLY;
import * as sqlUtils from '../../../src/libts/semantic/sql_expr_utils';
import {loadSqlEngine} from '../../../src/libts/semantic/sql_parser';
import {bindingJoinKeyWarnings, validatePushRequirements} from '../../../src/libts/semantic/validate';
import {YAML_OPTIONS} from '../../../src/libts/semantic/yaml_options';
import {pinOssie03, withOssie03} from '../ossie03';

pinOssie03('0');

beforeAll(async () => {
  await loadSqlEngine();
});

const TBL = (t: string) =>
    `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;

function logicalDoc(): any {
  return {
    semantic_model: [{
      name: 'commerce',
      entities: [
        {
          name: 'Customer',
          primary_key: ['key'],
          fields: [
            {name: 'key', label: 'Customer ID'},
            {name: 'name'},
            {name: 'lifetimeValue'},
            {name: 'availableCredit'},
          ],
        },
        {
          name: 'Order',
          primary_key: ['key'],
          fields: [
            {name: 'key'},
            {name: 'customerKey'},
            {name: 'orderDate', dimension: {is_time: true}},
          ],
        },
      ],
      relationships: [{
        name: 'PlacedBy', from: 'Order', to: 'Customer',
        from_columns: ['customerKey'], to_columns: ['key'],
      }],
      metrics: [
        {name: 'order_count', expression: 'COUNT(Order.key)'},
        {name: 'avg_lifetime_value', expression: 'AVG(Customer.lifetimeValue)'},
      ],
    }],
  };
}

const modelOf = (doc: any) => doc.semantic_model[0];
const entityOf = (doc: any, name: string) =>
    (modelOf(doc).entities ?? modelOf(doc).datasets)
        .find((e: any) => e.name === name);
const fieldOf = (doc: any, entity: string, field: string) =>
    entityOf(doc, entity).fields.find((f: any) => f.name === field);

const loadLogical = (doc: any): SemanticModel =>
    fromDocument({version: '0.2.0.dev0/google', ...structuredClone(doc)}, {
      bindingOptional: true
    }).models[0];

const applyProfileObj = (logical: any, profile: any, name: string) =>
    applyProfileFile(
        loadLogical(logical), yaml.stringify(profile, YAML_OPTIONS), name);


// An action's executor is its only physical facet: the same operation is
// performed by DML where the data is relational and by a call to whoever owns
// the data where it is not. These build the smallest pair that shows a profile
// supplying it.
const SQL_EXEC = {
  sql: {statements: ['UPDATE orders SET total = 0 WHERE o_orderkey = @order']},
};
const MCP_EXEC = {
  mcp: {
    server: '//agentregistry.googleapis.com/projects/p/locations/l/mcpServers/s',
    tool: 'issue_credit',
  },
};

function logicalWithAction(defaultExecutor?: any): any {
  const doc = logicalDoc();
  modelOf(doc).actions = [{
    name: 'IssueCredit',
    description: 'Credit an order',
    parameters: [{name: 'order', type: 'Order'}],
    affects: [{concept: 'Order', operation: 'modify'}],
    ...(defaultExecutor ? {executor: defaultExecutor} : {}),
  }];
  return doc;
}

function profileWithAction(action: any, name = 'analytical'): any {
  return {
    name,
    entities: [
      {
        name: 'Customer',
        source: TBL('customer'),
        fields: [
          {name: 'key', expression: 'c_custkey'},
          {name: 'name', expression: 'c_name'},
          {name: 'lifetimeValue', expression: 'c_ltv'},
        ],
      },
      {
        name: 'Order',
        source: TBL('orders'),
        fields: [
          {name: 'key', expression: 'o_orderkey'},
          {name: 'customerKey', expression: 'o_custkey'},
          {name: 'orderDate', expression: 'o_orderdate'},
        ],
      },
    ],
    ...(action ? {actions: [action]} : {}),
  };
}

const actionOfModel = (m: SemanticModel, name: string) =>
    (m.actions ?? []).find(a => a.name === name)!;


describe('an executor is a binding a profile supplies', () => {
  test('a profile binds an action the logical model leaves open', () => {
    const res = applyProfileObj(
        logicalWithAction(),
        profileWithAction({name: 'IssueCredit', executor: SQL_EXEC}),
        'analytical');
    if ('error' in res) throw new Error(res.error);
    expect(actionOfModel(res.model, 'IssueCredit').executor).toEqual({
      kind: 'sql',
      ...SQL_EXEC,
    });
    // The declaration is untouched: a profile moves the write, never its
    // meaning.
    expect(actionOfModel(res.model, 'IssueCredit').description)
        .toBe('Credit an order');
    expect(actionOfModel(res.model, 'IssueCredit').affects).toEqual([
      {concept: 'Order', operation: 'modify'},
    ]);
  });

  test('a profile replaces the model default, and may change the kind', () => {
    // The point of binding the executor rather than declaring it: the model
    // names whoever owns the write, and the store that holds the rows performs
    // it as DML instead. Same action, same blast radius, different mechanism.
    const res = applyProfileObj(
        logicalWithAction(MCP_EXEC),
        profileWithAction({name: 'IssueCredit', executor: SQL_EXEC}),
        'analytical');
    if ('error' in res) throw new Error(res.error);
    expect(actionOfModel(res.model, 'IssueCredit').executor).toEqual({
      kind: 'sql',
      ...SQL_EXEC,
    });
  });

  test('an action the profile does not mention keeps the model default', () => {
    // Unlike a field's column, an executor is inherited on silence. A column
    // inherited into a renamed schema binds to the wrong data quietly; an
    // executor names a whole mechanism, so a wrong one fails at the first call.
    const res = applyProfileObj(
        logicalWithAction(MCP_EXEC), profileWithAction(undefined),
        'analytical');
    if ('error' in res) throw new Error(res.error);
    expect(actionOfModel(res.model, 'IssueCredit').executor).toEqual({
      kind: 'mcp',
      ...MCP_EXEC,
    });
  });

  test('`executor: null` withdraws an inherited executor', () => {
    // A read-only environment has to be able to say "by no means at all",
    // because silence already means "keep the default".
    const res = applyProfileObj(
        logicalWithAction(MCP_EXEC),
        profileWithAction({name: 'IssueCredit', executor: null}, 'readonly'),
        'readonly');
    if ('error' in res) throw new Error(res.error);
    expect(actionOfModel(res.model, 'IssueCredit').executor).toBeUndefined();
    // Withdrawn, not deleted: the action is still declared.
    expect(actionOfModel(res.model, 'IssueCredit').name).toBe('IssueCredit');
  });

  test(
      'a profile naming an action the model does not declare is an error',
      () => {
        const res = applyProfileObj(
            logicalWithAction(),
            profileWithAction({name: 'Nonesuch', executor: SQL_EXEC}),
            'analytical');
        expect('error' in res && res.error)
            .toMatch(/action 'Nonesuch' is not in the logical model/);
      });

  test('a model with profiles may not declare a `sql` executor', () => {
    // A statement is written in one store's table and column names and its
    // dialect, so there is no model-level spelling of it.
    const res = applyProfileObj(
        logicalWithAction(SQL_EXEC),
        profileWithAction({name: 'IssueCredit', executor: MCP_EXEC}),
        'analytical');
    expect('error' in res && res.error).toMatch(/action 'IssueCredit'/);
    expect('error' in res && res.error).toMatch(/declares a 'sql' executor/);
  });

  test('a profile setting a logical facet on an action is rejected', () => {
    // What gates the action and what it changes are the model's to state. A
    // profile that could move a guard could turn a check off per environment.
    const res = applyProfileObj(
        logicalWithAction(MCP_EXEC),
        profileWithAction({name: 'IssueCredit', guards: ['SomeRule']}),
        'analytical');
    expect('error' in res && res.error)
        .toMatch(/action 'IssueCredit' sets 'guards'/);
  });
});


// A loaded IR model with one field left unbound, for the pruning pass.
function irModel(): SemanticModel {
  return {
    name: 'commerce',
    entities: [
      {
        name: 'Customer', dataSource: 'p.d.customer', keys: ['key'],
        fields: [
          {name: 'key', expression: 'c_custkey'},
          {name: 'name', expression: 'c_name'},
          {name: 'lifetimeValue'},
        ],
      },
      {
        name: 'Order', dataSource: 'p.d.orders', keys: ['key'],
        fields: [
          {name: 'key', expression: 'o_orderkey'},
          {name: 'customerKey', expression: 'o_custkey'},
        ],
      },
    ],
    relationships: [{
      name: 'PlacedBy',
      source: {entity: 'Order', columns: ['customerKey']},
      destination: {entity: 'Customer', columns: ['key']},
    }],
    metrics: [
      {name: 'order_count', expression: 'COUNT(Order.key)', entity: 'Order'},
      {
        name: 'avg_lifetime_value',
        expression: 'AVG(Customer.lifetimeValue)', entity: 'Customer',
      },
    ],
  };
}

const BQ = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
// A field whose expression is `expression`, by default the field's name.
const column = (name: string, expression = name) => ({name, expression});
const ID = column('id');
// A profile binding of `name` to `source` that states key `key`, restates
// field `key` and binds `more`.
const keyed = (key: string) => (name: string, source: string, ...more: Field[]) =>
    ({name, source, primaryKey: [key], fields: [column(key), ...more]});
const keyedById = keyed('id');
// irModel's Customer fields that read a column, as a named profile restates them.
const CUSTOMER_COLUMNS = [column('key', 'c_custkey'), column('name', 'c_name')];
// A named profile for irModel, whose Customer.lifetimeValue the model file
// leaves unbound. It states each entity's key and restates its column fields.
function profile(over: Partial<ProfileSpec> = {}): ProfileSpec {
  return {
    name: 'prod',
    entities: [
      {name: 'Customer', source: BQ('customer'), primaryKey: ['c_custkey'],
       fields: [...CUSTOMER_COLUMNS, column('lifetimeValue', 'ltv')]},
      {name: 'Order', source: BQ('orders'), primaryKey: ['o_orderkey'],
       fields: [column('key', 'o_orderkey'), column('customerKey', 'o_custkey')]},
    ],
    relationships: [{name: 'PlacedBy', fromColumns: ['o_custkey'], toColumns: ['c_custkey']}],
    ...over,
  };
}
// profile's Customer binding with lifetimeValue excluded.
const CUSTOMER_WITHOUT_LTV =
    {...profile().entities[0], fields: CUSTOMER_COLUMNS, fieldsExclude: ['lifetimeValue']};
// Profile prod's error for Customer stating none of `keys`.
const noKeys = (keys: string) =>
    `profile 'prod': entity 'Customer' has no ${keys} in this profile; the ` +
    "model file's keys are columns of its own table, so state this profile's keys";
// Profile prod's error for `field`, written 'Entity.field', reading `column`
// through its model file expression, or through the one it inherits from `owner`.
const readsColumn = (field: string, column: string, owner?: string) =>
    `profile 'prod': field '${field}' reads column '${column}' through ${
        owner ? `the expression it inherits from '${owner}'` : 'its model file expression'
    }; bind it in 'fields' for this profile, or leave it out in 'fields_exclude'`;

const fieldNames = (m: SemanticModel, entity: string) =>
    m.entities.find(e => e.name === entity)!.fields.map(f => f.name);
const metricNames = (m: SemanticModel) => (m.metrics ?? []).map(mt => mt.name);
const relNames = (m: SemanticModel) => (m.relationships ?? []).map(r => r.name);
const actionNames = (m: SemanticModel) => (m.actions ?? []).map(a => a.name);


describe('pruneUnavailable drops what a binding cannot answer', () => {
  test('an unbound field is removed from its entity', () => {
    const {model, report} = pruneUnavailable(irModel(), 'operational');
    expect(fieldNames(model, 'Customer')).toEqual(['key', 'name']);
    expect(report.unboundFields).toContain('Customer.lifetimeValue');
  });

  // An unqualified name reads a field of the metric's entity.
  test.each(['AVG(Customer.lifetimeValue)', 'AVG(lifetimeValue)'])(
      'a metric that reads an unbound field as %s is dropped and reported',
      expression => {
        const m = irModel();
        m.metrics![1].expression = expression;
        const {model, report} = pruneUnavailable(m, 'operational');
        expect(metricNames(model)).toEqual(['order_count']);
        const dropped =
            report.droppedMetrics.find(d => d.name === 'avg_lifetime_value');
        expect(dropped?.reason).toMatch(/Customer\.lifetimeValue/);
      });

  test('a metric whose fields are all bound survives', () => {
    const {model} = pruneUnavailable(irModel(), 'operational');
    expect(metricNames(model)).toContain('order_count');
  });

  test('a field that reads an unavailable field is unavailable too, transitively', () => {
    // `discount` is unbound; `net_amount` reads it, `tax` reads `net_amount`,
    // and `total_tax` reads `tax`. All three go with it.
    const chain = (discount: Partial<Field>, excluded: string[] = []):
        SemanticModel => ({
          name: 'sales',
          entities: [{
            name: 'Order', dataSource: 'p.d.orders', keys: ['o_id'],
            excludedFields: excluded,
            fields: [
              {name: 'gross_amount', expression: 'gross'},
              {name: 'discount', ...discount},
              {name: 'net_amount', expression: 'Order.gross_amount - Order.discount'},
              {name: 'tax', expression: 'Order.net_amount * 0.08'},
            ],
          }],
          relationships: [],
          metrics: [
            {name: 'total_tax', expression: 'SUM(Order.tax)', entity: 'Order'},
            {name: 'gross', expression: 'SUM(Order.gross_amount)', entity: 'Order'},
          ],
        });
    for (const m of [chain({}), chain({expression: 'disc'}, ['discount'])]) {
      const {model, report} = pruneUnavailable(m, 'prod');
      expect(fieldNames(model, 'Order')).toEqual(['gross_amount']);
      expect(report.droppedFields).toEqual([
        {name: 'Order.net_amount', reason: 'reads Order.discount, which is unavailable'},
        {name: 'Order.tax', reason: 'reads Order.net_amount, which is unavailable'},
      ]);
      expect(metricNames(model)).toEqual(['gross']);
      expect(report.droppedMetrics).toEqual([
        {name: 'total_tax', reason: 'field Order.tax is unavailable', field: 'Order.tax'},
      ]);
    }
  });

  test('an inherited field that reads an unavailable one is excluded on the leaf', () => {
    // `y` reads `x`, which is unbound. The leaf inherits both and declares no
    // line for either, so pruning marks both excluded there.
    const m: SemanticModel = {
      name: 'h',
      entities: [
        {name: 'P', dataSource: 'p.d.parent', keys: ['id'], fields: [
          {name: 'id', expression: 'id'},
          {name: 'x'},
          {name: 'y', expression: 'P.x + 1'},
        ]},
        {name: 'C', dataSource: 'p.d.child', keys: ['id'], extends: ['P'], fields: []},
      ],
      relationships: [],
      metrics: [],
    };
    const {model, report} = pruneUnavailable(m, 'prod');
    expect(report.droppedFields.map(d => d.name)).toContain('C.y');
    expect(model.entities.find(e => e.name === 'C')!.excludedFields)
        .toEqual(['x', 'y']);
    const resolved = resolveInheritance(model).model;
    expect(fieldNames(resolved, 'C')).not.toContain('y');
  });

  test('an inherited unbound field is excluded on the subtype of a concrete parent', () => {
    // P keeps its `email` line for subtypes that bind it. C binds nothing, so
    // pruning marks `email` excluded on C, and inheritance does not hand it
    // back.
    const m: SemanticModel = {
      name: 'h',
      entities: [
        {name: 'P', dataSource: 'p.d.parent', keys: ['id'], fields: [
          {name: 'id', expression: 'id'},
          {name: 'email'},
        ]},
        {name: 'C', dataSource: 'p.d.child', keys: ['id'], extends: ['P'], fields: []},
      ],
      relationships: [],
      metrics: [],
    };
    const {model} = pruneUnavailable(m, 'prod');
    expect(model.entities.find(e => e.name === 'C')!.excludedFields)
        .toEqual(['email']);
    expect(fieldNames(resolveInheritance(model).model, 'C')).toEqual(['id']);
  });

  test('an inherited unbound field is excluded on the subtype of an abstract parent', () => {
    const m: SemanticModel = {
      name: 'h',
      entities: [
        {name: 'P', dataSource: '', abstract: true, keys: [], fields: [
          {name: 'id'},
          {name: 'email'},
        ]},
        {name: 'C', dataSource: 'p.d.child', keys: ['id'], extends: ['P'], fields: [
          {name: 'id', expression: 'c_id'},
        ]},
      ],
      relationships: [],
      metrics: [],
    };
    const {model} = pruneUnavailable(m, 'prod');
    expect(model.entities.find(e => e.name === 'C')!.excludedFields)
        .toEqual(['email']);
    expect(fieldNames(resolveInheritance(model).model, 'C')).toEqual(['id']);
  });

  test('a restated field that reads an unavailable one does not fall back to the ancestor', () => {
    // C restates `y` to read its own `bonus`, which is unbound. Removing C's
    // line alone would hand C the ancestor's `P.x + 1` again.
    const m: SemanticModel = {
      name: 'h',
      entities: [
        {name: 'P', dataSource: 'p.d.parent', keys: ['id'], fields: [
          {name: 'id', expression: 'id'},
          {name: 'x', expression: 'x'},
          {name: 'y', expression: 'P.x + 1'},
        ]},
        {name: 'C', dataSource: 'p.d.child', keys: ['id'], extends: ['P'], fields: [
          {name: 'bonus'},
          {name: 'y', expression: 'C.x + C.bonus'},
        ]},
      ],
      relationships: [],
      metrics: [],
    };
    const {model, report} = pruneUnavailable(m, 'default');
    expect(report.droppedFields).toEqual(
        [{name: 'C.y', reason: 'reads C.bonus, which is unavailable'}]);
    expect(fieldNames(resolveInheritance(model).model, 'C')).not.toContain('y');
    expect(fieldNames(resolveInheritance(model).model, 'P')).toContain('y');
  });

  test('a metric is dropped when a text it can read reaches an unavailable field', () => {
    // `Date` is a keyword, so the parser reads the backticked text and not the
    // other one.
    const m: SemanticModel = {
      name: 'cal',
      entities: [{name: 'Date', dataSource: 'p.d.dates', keys: ['d'], fields: [
        {name: 'd', expression: 'd'},
        {name: 'is_holiday'},
      ]}],
      relationships: [],
      metrics: [{
        name: 'holidays', entity: 'Date',
        dialects: [
          {dialect: 'BIGQUERY', expression: 'SUM(`Date`.is_holiday)'},
          {dialect: 'SNOWFLAKE', expression: 'SUM(Date.is_holiday)'},
        ],
      }],
    };
    const {model, report} = pruneUnavailable(m, 'default');
    expect(metricNames(model)).toEqual([]);
    expect(report.droppedMetrics).toEqual(
        [{name: 'holidays', reason: 'field Date.is_holiday is unbound', field: 'Date.is_holiday'}]);
  });

  test('cross-entity metrics without a direct relationship survive pruning (including multi-hop)', () => {
    const m = irModel();
    m.relationships = [];
    m.metrics = [{
      name: 'mixed', entity: 'Order',
      dialects: [
        {dialect: 'BIGQUERY', expression: 'COUNT(Order.key) + COUNT(Customer.key)'},
      ],
    }];
    const {model, report} = pruneUnavailable(m, 'operational');
    expect(metricNames(model)).toEqual(['mixed']);
    expect(report.droppedMetrics).toEqual([]);
    expect(report.warnings).toEqual([]);

    // Multi-hop: Customer <-> Order <-> Product with no direct Customer <-> Product relationship.
    const multiHop = irModel();
    multiHop.entities.push({
      name: 'Product',
      dataSource: 'bigquery.googleapis.com/projects/p/datasets/d/tables/products',
      keys: ['key'],
      fields: [{name: 'key', expression: 'product_id', dialects: [{dialect: 'BIGQUERY', expression: 'product_id'}]}],
    });
    multiHop.relationships = [
      {name: 'order_customer', source: {entity: 'Order', columns: ['cust_id']}, destination: {entity: 'Customer', columns: ['key']}},
      {name: 'order_product', source: {entity: 'Order', columns: ['prod_id']}, destination: {entity: 'Product', columns: ['key']}},
    ];
    multiHop.metrics = [{
      name: 'products_per_customer',
      dialects: [{dialect: 'BIGQUERY', expression: 'COUNT(Product.key) / COUNT(Customer.key)'}],
    }];
    const res = pruneUnavailable(multiHop, 'operational');
    expect(metricNames(res.model)).toEqual(['products_per_customer']);
    expect(res.report.droppedMetrics).toEqual([]);
  });

  test('an excluded field is not read for propagation', () => {
    const m = irModel();
    m.entities[0].excludedFields = ['odd'];
    m.entities[0].fields.push({name: 'odd', expression: 'a; b'});
    const {report} = pruneUnavailable(m, 'operational');
    expect(report.warnings).toEqual([]);
  });

  test('nothing is parsed for propagation when nothing is unbound', () => {
    const m = irModel();
    m.entities[0].fields = m.entities[0].fields.map(
        f => ({...f, expression: f.expression ?? 'ltv'}));
    m.entities[0].fields.push({name: 'odd', expression: 'a; b'});
    const {report} = pruneUnavailable(m, 'operational');
    expect(report.droppedFields).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  test('a metric is pruned on every text it carries when its sources name no one dialect', () => {
    // The BIGQUERY text reads a bound field; the SNOWFLAKE one does not.
    const twoTexts = (m: SemanticModel) => {
      const metric = m.metrics!.find(x => x.name === 'avg_lifetime_value')!;
      metric.expression = undefined;
      metric.dialects = [
        {dialect: 'BIGQUERY', expression: 'COUNT(Customer.key)'},
        {dialect: 'SNOWFLAKE', expression: 'AVG("Customer"."lifetimeValue")'},
      ];
      return m;
    };
    // Two databases, so no one dialect, and every text counts.
    const two = twoTexts(irModel());
    two.entities[1].dataSource =
        '//spanner.googleapis.com/projects/p/instances/i/databases/db/tables/orders';
    // A source in no accepted form names no dialect either.
    const unnamed = twoTexts(irModel());
    unnamed.entities[1].dataSource = 'custom:orders';
    for (const m of [two, unnamed]) {
      const {model, report} = pruneUnavailable(m, 'operational');
      expect(metricNames(model)).toEqual(['order_count']);
      expect(report.droppedMetrics).toContainEqual(
          {name: 'avg_lifetime_value', reason: 'field Customer.lifetimeValue is unbound', field: 'Customer.lifetimeValue'});
    }
  });

  test("a metric is judged by the text its sources' dialect evaluates", () => {
    // The sources are BigQuery tables, so only the BIGQUERY text counts.
    const m = irModel();
    const metric = m.metrics!.find(x => x.name === 'avg_lifetime_value')!;
    metric.expression = undefined;
    metric.dialects = [
      {dialect: 'BIGQUERY', expression: 'COUNT(Customer.key)'},
      {dialect: 'SNOWFLAKE', expression: 'AVG("Customer"."lifetimeValue")'},
    ];
    const {model, report} = pruneUnavailable(m, 'operational');
    expect(metricNames(model)).toContain('avg_lifetime_value');
    expect(report.droppedMetrics.map(d => d.name)).not.toContain('avg_lifetime_value');
    // With only its Snowflake text, pruning reads nothing, so the metric is
    // kept although that text reads the unbound lifetimeValue.
    metric.dialects =
        [{dialect: 'SNOWFLAKE', expression: 'AVG(Customer.lifetimeValue)'}];
    metric.importedExpression = 'AVG(Customer.lifetimeValue)';
    metric.importedDialect = 'SNOWFLAKE';
    const vendorOnly = pruneUnavailable(m, 'operational');
    expect(metricNames(vendorOnly.model)).toContain('avg_lifetime_value');
    expect(vendorOnly.report.droppedMetrics).toEqual([]);
  });

  test('a metric whose SQL cannot be read is kept, with a warning', () => {
    const m = irModel();
    m.metrics!.find(x => x.name === 'avg_lifetime_value')!.expression =
        'AVG(Customer.lifetimeValue';
    const {model, report} = pruneUnavailable(m, 'operational');
    expect(metricNames(model)).toContain('avg_lifetime_value');
    expect(report.warnings).toEqual([
      "metric 'avg_lifetime_value': kcmd could not read its SQL, so the " +
      'fields it reads were not checked',
    ]);
  });

  test('a relationship keeps when its join fields are bound', () => {
    const {model} = pruneUnavailable(irModel(), 'operational');
    expect(relNames(model)).toEqual(['PlacedBy']);
  });

  test('an unbound field sharing a join column\'s name keeps the relationship', () => {
    // Join columns are physical columns, not fields: unbinding the field named
    // like the FK column drops that field and nothing else.
    const m = irModel();
    const customerKey =
        m.entities.find(e => e.name === 'Order')!.fields.find(
            f => f.name === 'customerKey')!;
    delete customerKey.expression;
    const {model, report} = pruneUnavailable(m, 'operational');
    expect(relNames(model)).toEqual(['PlacedBy']);
    expect(report.droppedRelationships).toEqual([]);
    expect(model.entities.find(e => e.name === 'Order')!.fields.map(f => f.name))
        .not.toContain('customerKey');
  });

  test('an unbound field sharing a key column\'s name keeps the entity', () => {
    const m = irModel();
    delete m.entities.find(e => e.name === 'Customer')!.fields.find(
        f => f.name === 'key')!.expression;
    const {model, report} = pruneUnavailable(m, 'operational');
    expect(model.entities.map(e => e.name)).toContain('Customer');
    expect(relNames(model)).toEqual(['PlacedBy']);
    expect(report.droppedRelationships).toEqual([]);
  });

  test('the input is never mutated', () => {
    const m = irModel();
    const before = JSON.stringify(m);
    pruneUnavailable(m, 'operational');
    expect(JSON.stringify(m)).toBe(before);
  });

  test(
      'a field carrying only an imported (untranspiled) expression is bound',
      () => {
        // A vendor-dialect field's column lives on `importedExpression` until
        // transpilation fills `expression`. It is bound -- it names a column --
        // so pruning must not mistake it for unbound and drop it (or its
        // metric).
        const m = irModel();
        const ltv = m.entities.find(e => e.name === 'Customer')!.fields.find(
            f => f.name === 'lifetimeValue')!;
        delete ltv.expression;
        ltv.importedExpression = 'c_ltv';
        ltv.importedDialect = 'SNOWFLAKE';
        const {model, report} = pruneUnavailable(m, 'operational');
        expect(fieldNames(model, 'Customer')).toContain('lifetimeValue');
        expect(report.unboundFields).not.toContain('Customer.lifetimeValue');
        expect(metricNames(model)).toContain('avg_lifetime_value');
      });

  test(
      'an unbound field sharing a key column\'s name drops only that field',
      () => {
        // Keys are physical columns, not fields, so unbinding the field named
        // like the key column leaves the entity and its relationship in place.
        const m = irModel();
        const key = m.entities.find(e => e.name === 'Customer')!.fields.find(
            f => f.name === 'key')!;
        delete key.expression;
        const {model, report} = pruneUnavailable(m, 'operational');
        expect(model.entities.map(e => e.name).sort())
            .toEqual(['Customer', 'Order']);
        expect(report.droppedEntities).toEqual([]);
        expect(
            model.entities.find(e => e.name === 'Customer')!.fields.map(
                f => f.name))
            .not.toContain('key');
        expect(relNames(model)).toEqual(['PlacedBy']);
      });

  test(
      'an abstract supertype survives pruning with its field names intact',
      () => {
        // An abstract entity has no table and no bindings by design: its fields
        // are column-less on purpose (they name the label its subtypes bind).
        // Pruning must NOT treat them as "unbound" and drop the entity for its
        // unbound key, or the shared label loses the signature the emitter
        // reads.
        const m: SemanticModel = {
      name: 'parties',
      entities: [
        {
          name: 'Party', dataSource: '', keys: ['id'], abstract: true,
          fields: [{name: 'id'}, {name: 'name'}],
        },
        {
          name: 'Customer', dataSource: 'proj.ds.customer', keys: ['id'],
          extends: ['Party'],
          fields: [
            {name: 'id', expression: 'c_custkey'},
            {name: 'name', expression: 'c_name'},
          ],
        },
      ],
      relationships: [],
      metrics: [],
    };
    const {model, report} = pruneUnavailable(m, 'default');
    // Party is kept, not dropped, and its field names remain.
    expect(model.entities.map(e => e.name)).toEqual(['Party', 'Customer']);
    expect(report.droppedEntities).toEqual([]);
    const party = model.entities.find(e => e.name === 'Party')!;
    expect(party.fields.map(f => f.name)).toEqual(['id', 'name']);
    // Its column-less fields are not reported as unbound.
    expect(report.unboundFields).toEqual([]);
  });
});


describe('an action a binding cannot perform is unavailable', () => {
  function irWithActions(): any {
    const m: any = irModel();
    m.actions = [
      {
        name: 'IssueCredit',
        parameters:
            [{name: 'order', type: 'String', concept: 'Order', field: 'key'}],
        affects: [{concept: 'Order', operation: 'modify'}],
        executor: {kind: 'sql', sql: {statements: ['UPDATE orders SET x = 1']}},
      },
      {name: 'Unperformable', parameters: []},
    ];
    return m;
  }

  // Unbinding a key makes the whole entity unavailable, which is the existing
  // rule this reuses to reach the actions over it.
  function withoutCustomer(m: any): any {
    delete m.entities.find((e: any) => e.name === 'Customer')
        .fields.find((f: any) => f.name === 'key')
        .expression;
    return m;
  }

  test('an action with no executor is dropped and reported', () => {
    const {model, report} = pruneUnavailable(irWithActions(), 'operational');
    expect(actionNames(model)).toEqual(['IssueCredit']);
    expect(report.droppedActions.find(d => d.name === 'Unperformable')?.reason)
        .toMatch(/no executor/);
  });

  test('an action whose executor is bound survives', () => {
    const {model} = pruneUnavailable(irWithActions(), 'operational');
    expect(actionNames(model)).toContain('IssueCredit');
  });

  test(
      'an action whose parameter projects from an unavailable entity survives',
      () => {
        // The parameter took a copy of the field's type and wording when the
        // model loaded, and it carries a value rather than a row, so at run
        // time it asks the unavailable entity for nothing. The executor is
        // bound and the call is performable, so dropping it would withhold a
        // write this binding can perform.
        const m = withoutCustomer(irWithActions());
        m.actions.push({
          name: 'RaiseLimit',
          parameters: [
            {
              name: 'customer',
              type: 'String',
              concept: 'Customer',
              field: 'key'
            },
          ],
          executor: {
            kind: 'sql',
            sql: {statements: ['UPDATE customer SET x = 1']},
          },
        });
        const {model, report} = pruneUnavailable(m, 'operational');
        expect(actionNames(model)).toContain('RaiseLimit');
        expect(report.droppedActions.find(d => d.name === 'RaiseLimit'))
            .toBeUndefined();
      });

  test('an action is kept when a field named like its concept\'s key is unbound', () => {
    // Pruning a field never makes an entity unavailable, so an action that
    // affects the entity keeps its place.
    const m = withoutCustomer(irWithActions());
    m.actions.push({
      name: 'Anonymize',
      parameters: [],
      affects: [{concept: 'Customer', operation: 'modify'}],
      executor: {kind: 'sql', sql: {statements: ['UPDATE customer SET x = 1']}},
    });
    const {model, report} = pruneUnavailable(m, 'operational');
    expect(actionNames(model)).toContain('Anonymize');
    expect(report.droppedActions.find(d => d.name === 'Anonymize'))
        .toBeUndefined();
  });

  test('a model that declares no actions reports none dropped', () => {
    const {report} = pruneUnavailable(irModel(), 'operational');
    expect(report.droppedActions).toEqual([]);
  });
});


describe('applyProfileFile reads a profile file', () => {
  // A profile file in the sibling-file form: a top-level profile object.
  function prodProfile(): any {
    return {
      name: 'prod',
      entities: [
        {
          name: 'Customer',
          source: TBL('customer_prod'),
          primary_key: ['c_id'],
          unique_keys: [['c_email']],
          fields: [{name: 'name', expression: 'full_name'}],
          fields_exclude: ['availableCredit'],
        },
      ],
      relationships: [
        {name: 'PlacedBy', from_columns: ['cust_id'], to_columns: ['c_id']},
      ],
      metrics_exclude: ['avg_lifetime_value'],
    };
  }
  function inlineBound(): any {
    const doc = logicalDoc();
    fieldOf(doc, 'Customer', 'name').expression = 'inline_name';
    fieldOf(doc, 'Customer', 'lifetimeValue').expression = 'inline_ltv';
    fieldOf(doc, 'Customer', 'availableCredit').expression = 'inline_credit';
    return doc;
  }

  test(
      'rebinds what it names and leaves the rest as the model file has it',
      () => {
        const res = applyProfileObj(inlineBound(), prodProfile(), 'prod');
        if ('error' in res) throw new Error(res.error);
        const customer = res.model.entities.find(e => e.name === 'Customer')!;
        expect(customer.authoredSource).toBe(TBL('customer_prod'));
        expect(customer.keys).toEqual(['c_id']);
        expect(customer.uniqueKeys).toEqual([['c_email']]);
        expect(customer.fields.find(f => f.name === 'name')!.expression)
            .toBe('full_name');
        expect(
            customer.fields.find(f => f.name === 'lifetimeValue')!.expression)
            .toBe('inline_ltv');
        expect(
            customer.fields.find(f => f.name === 'availableCredit')!.expression)
            .toBeUndefined();
        expect(customer.excludedFields).toEqual(['availableCredit']);
        const rel = res.model.relationships![0];
        expect(rel.source.columns).toEqual(['cust_id']);
        expect(rel.destination.columns).toEqual(['c_id']);
        // An excluded metric stays on the model, so a catalog push still
        // publishes it, and the profile marks it excluded for pruning.
        expect(res.model.metrics!.map(m => m.name))
            .toContain('avg_lifetime_value');
        expect(res.model.excludedMetrics).toEqual(['avg_lifetime_value']);
      });

  test(
      'a profile that rebinds one of three bound fields leaves the other two',
      () => {
        const res = applyProfileObj(
            inlineBound(), {
              name: 'prod',
              entities: [{
                name: 'Customer',
                fields: [{name: 'name', expression: 'full_name'}]
              }],
            },
            'prod');
        if ('error' in res) throw new Error(res.error);
        const customer = res.model.entities.find(e => e.name === 'Customer')!;
        expect(customer.fields.find(f => f.name === 'name')!.expression)
            .toBe('full_name');
        expect(
            customer.fields.find(f => f.name === 'lifetimeValue')!.expression)
            .toBe('inline_ltv');
        expect(
            customer.fields.find(f => f.name === 'availableCredit')!.expression)
            .toBe('inline_credit');
      });

  test('metrics_exclude "*" excludes every metric and keeps each in the document', () => {
    const profile = {...prodProfile(), metrics_exclude: '*'};
    const res = applyProfileObj(inlineBound(), profile, 'prod');
    if ('error' in res) throw new Error(res.error);
    const names = res.model.metrics!.map(m => m.name);
    expect(names.length).toBeGreaterThan(0);
    expect(res.model.excludedMetrics).toEqual(names);
  });

  test('a field expression may use the dialects form', () => {
    const profile = prodProfile();
    profile.entities[0].fields = [{
      name: 'name',
      expression: {dialects: [{dialect: 'BIGQUERY', expression: 'full_name'}]},
    }];
    const res = applyProfileObj(inlineBound(), profile, 'prod');
    if ('error' in res) throw new Error(res.error);
    const name =
        res.model.entities.find(e => e.name === 'Customer')!.fields.find(
            f => f.name === 'name')!;
    expect(name.dialects).toEqual([
      {dialect: 'BIGQUERY', expression: 'full_name'}
    ]);
  });

  test('a field in both fields and fields_exclude is an error', () => {
    const profile = prodProfile();
    profile.entities[0].fields_exclude = ['name'];
    const res = applyProfileObj(inlineBound(), profile, 'prod');
    expect('error' in res && res.error)
        .toMatch(
            /'Customer': field 'name' is in both 'fields' and 'fields_exclude'/);
  });

  test('an unknown name in fields_exclude, relationships or metrics_exclude is an error', () => {
    const a = prodProfile();
    a.entities[0].fields_exclude = ['ghost'];
    const resA = applyProfileObj(inlineBound(), a, 'prod');
    expect('error' in resA && resA.error)
        .toMatch(/field 'Customer.ghost' in 'fields_exclude'/);
    const b = prodProfile();
    b.relationships = [{name: 'Ghost', from_columns: ['a'], to_columns: ['b']}];
    const resB = applyProfileObj(inlineBound(), b, 'prod');
    expect('error' in resB && resB.error)
        .toMatch(/relationship 'Ghost' is not in the logical model/);
    const c = {...prodProfile(), metrics_exclude: ['ghost']};
    const resC = applyProfileObj(inlineBound(), c, 'prod');
    expect('error' in resC && resC.error)
        .toMatch(/metric 'ghost' in 'metrics_exclude'/);
  });

  test('"*" inside a metrics_exclude list is an error', () => {
    const profile = {...prodProfile(), metrics_exclude: ['*']};
    const res = applyProfileObj(inlineBound(), profile, 'prod');
    expect('error' in res && res.error).toMatch(/"\*" on its own/);
  });

  test('a logical declaration in a profile file is rejected', () => {
    for (const set of [
      (p: any) => { p.deployments = []; },
      (p: any) => { p.entities[0].description = 'x'; },
      (p: any) => { p.entities[0].extends = ['Order']; },
      (p: any) => { p.entities[0].fields[0].datatype = 'String'; },
      (p: any) => { p.relationships[0].from = 'Order'; },
    ]) {
      const profile = prodProfile();
      set(profile);
      const res = applyProfileObj(inlineBound(), profile, 'prod');
      expect('error' in res && res.error)
          .toMatch(/which a profile may not set/);
    }
  });

  test('a profile file against a document with two models is an error', () => {
    const logical = inlineBound();
    logical.semantic_model.push({name: 'other', entities: []});
    const res = profileForDocument(
        {
          name: 'sales.yaml',
          text: yaml.stringify(
              {version: '0.2.0.dev0/google', ...logical}, YAML_OPTIONS),
        },
        [{name: 'prod', text: yaml.stringify(prodProfile(), YAML_OPTIONS)}],
        'prod');
    expect(res.kind === 'error' && res.error)
        .toMatch(/a document declares one model/);
  });
});


describe('loadProfileFile', () => {
  const TEXT = `name: prod
entities:
  - name: orders
    source: bigquery.googleapis.com/projects/acme/datasets/prod/tables/orders
    primary_key: [o_id]
    unique_keys: [[o_ref]]
    fields:
      - name: amount
        expression: net_amount
      - name: region
        expression:
          dialects:
            - {dialect: BIGQUERY, expression: region_code}
    fields_exclude: [legacy_code]
relationships:
  - name: orders_to_customers
    from_columns: [cust_id]
    to_columns: [id]
metrics_exclude: [legacy_total]
actions:
  - name: cancel_order
    executor: {mcp: {server: //agentregistry.googleapis.com/projects/p/locations/l/mcpServers/s, tool: cancel}}
`;

  test('reads the section 2 example into a ProfileSpec with every part set', () => {
    const p = loadProfileFile(TEXT, 'prod');
    expect(p.name).toBe('prod');
    const orders = p.entities[0];
    expect(orders.source).toBe(
        'bigquery.googleapis.com/projects/acme/datasets/prod/tables/orders');
    expect(orders.primaryKey).toEqual(['o_id']);
    expect(orders.uniqueKeys).toEqual([['o_ref']]);
    expect(orders.fields![0]).toEqual({
      name: 'amount', expression: 'net_amount', stringForm: true,
      dialects: [{dialect: 'ANSI_SQL', expression: 'net_amount'}],
    });
    expect(orders.fields![1]).toEqual({
      name: 'region', expression: 'region_code', stringForm: false,
      dialects: [{dialect: 'BIGQUERY', expression: 'region_code'}],
    });
    expect(orders.fieldsExclude).toEqual(['legacy_code']);
    expect(p.relationships).toEqual(
        [{name: 'orders_to_customers', fromColumns: ['cust_id'], toColumns: ['id']}]);
    expect(p.metricsExclude).toEqual(['legacy_total']);
    expect(p.actions).toEqual([{
      name: 'cancel_order',
      executor: {
        kind: 'mcp',
        mcp: {
          server: '//agentregistry.googleapis.com/projects/p/locations/l/mcpServers/s',
          tool: 'cancel',
        },
      },
    }]);
  });

  // [where, the profile, the key written, the key the message lists, the
  // message]
  test.each([
    ['the profile', 'name: prod\nmetric_exclude: "*"\n', 'metric_exclude', 'metrics_exclude',
     "profile 'prod': unknown key 'metric_exclude'; it takes 'name', 'entities', " +
     "'entities_exclude', 'relationships', 'metrics_exclude' and 'actions'"],
    ['an entity', 'name: prod\nentities:\n  - {name: orders, sourc: x}\n', 'sourc', 'source',
     "profile 'prod': entity 'orders': unknown key 'sourc'; it takes 'name', 'source', " +
     "'primary_key', 'unique_keys', 'fields' and 'fields_exclude'"],
    ['a field', 'name: prod\nentities:\n  - {name: orders, fields: [{name: a, expresion: x}]}\n',
     'expresion', 'expression',
     "profile 'prod': entity 'orders': field 'a': unknown key 'expresion'; it takes 'name' " +
     "and 'expression'"],
    ['a relationship', 'name: prod\nrelationships:\n  - {name: r, from_columns: [a], to_column: [b]}\n',
     'to_column', 'to_columns',
     "profile 'prod': relationship 'r': unknown key 'to_column'; it takes 'name', " +
     "'from_columns' and 'to_columns'"],
  ])('a key no model file takes on %s is unknown, and the key the message lists loads',
     (_, text, written, listed, message) => {
       expect(() => loadProfileFile(text, 'prod')).toThrow(message);
       expect(() => loadProfileFile(text.replace(written, listed), 'prod')).not.toThrow();
     });

  test('metrics_exclude "*" reads back as "*"', () => {
    expect(loadProfileFile('name: prod\nmetrics_exclude: "*"\n', 'prod').metricsExclude)
        .toBe('*');
  });

  test('a logical key, "*" in a list, a wrong name, datasets and the old wrapper are rejected', () => {
    for (const entity of ['{name: orders, description: x}',
                          '{name: orders, fields: [{name: a, datatype: x}]}']) {
      expect(() => loadProfileFile(`name: prod\nentities:\n  - ${entity}\n`, 'prod'))
          .toThrow(/which a profile may not set/);
    }
    expect(() => loadProfileFile('name: prod\nmetrics_exclude: ["*"]\n', 'prod'))
        .toThrow(/on its own/);
    expect(() => loadProfileFile('name: staging\n', 'prod')).toThrow(/does not match/);
    expect(() => loadProfileFile('name: prod\ndatasets: []\n', 'prod'))
        .toThrow("profile 'prod' lists its bindings under 'datasets'; a " +
                 "profile lists them under 'entities'");
    expect(() => loadProfileFile('semantic_model: []\n', 'prod'))
        .toThrow(/not a profile file/);
  });
});


describe('validateProfileCompleteness', () => {
  test('a complete profile passes', () => {
    expect(validateProfileCompleteness(irModel(), profile())).toEqual([]);
  });

  // An ANSI_SQL text is read in the profile's dialect, where # starts a comment.
  test('a field binding whose text holds a query is reported', () => {
    const ltv = {name: 'lifetimeValue', dialects: [
      {dialect: 'ANSI_SQL' as const, expression: '(SELECT SUM(o.total) FROM shop.orders AS o) # note'}]};
    expect(validateProfileCompleteness(irModel(), profile({
      entities: [{...profile().entities[0], fields: [...CUSTOMER_COLUMNS, ltv]}, profile().entities[1]],
    }))).toEqual([
      "profile 'prod': field 'Customer.lifetimeValue': its 'ANSI_SQL' SQL holds a query; a field " +
          'expression is a scalar expression over its own entity, so it may not hold a subquery ' +
          'or a CTE',
    ]);
  });

  // An OSSIE_SQL_2026 text is read with the Ossie parser, under the rules of
  // every other dialect.
  test('a field binding whose only text is OSSIE_SQL_2026 reads only its own entity', () => {
    const m = irModel();
    m.entities[1].fields.push({name: 'doubled'});
    const doubled = {name: 'doubled', dialects: [
      {dialect: 'OSSIE_SQL_2026' as const, expression: 'Customer.key * 2'}]};
    expect(validateProfileCompleteness(m, profile({
      entities: [profile().entities[0],
                 {...profile().entities[1], fields: [...profile().entities[1].fields!, doubled]}],
    }))).toEqual([
      "profile 'prod': field 'Order.doubled' reads entity 'Customer'; a field expression reads " +
          'only its own entity',
      "profile 'prod': field 'Order.doubled' has no expression for BIGQUERY or ANSI_SQL, and " +
          "this profile's sources are BIGQUERY; give it one, or add one with 'kcmd import " +
          "<file> --input first-party --flavor <ossie|google> --transpile'",
    ]);
  });

  test('unknown entity, field, relationship and metric names are reported', () => {
    const errors = validateProfileCompleteness(irModel(), profile({
      entities: [...profile().entities, {name: 'Ghost', source: BQ('g')}],
      relationships: [{name: 'Nope', fromColumns: ['a'], toColumns: ['b']}],
      metricsExclude: ['missing'],
    }));
    expect(errors.join('\n')).toContain("entity 'Ghost' is not in the logical model");
    expect(errors.join('\n')).toContain("relationship 'Nope' is not in the logical model");
    expect(errors.join('\n')).toContain("metric 'missing' in 'metrics_exclude'");
    const fieldErr = validateProfileCompleteness(irModel(), profile({
      entities: [{...profile().entities[0], fieldsExclude: ['ghost']}, profile().entities[1]],
    }));
    expect(fieldErr.join('\n'))
        .toContain("field 'Customer.ghost' in 'fields_exclude' is not in the logical model");
  });

  test('a concrete entity with no source is reported', () => {
    const errors = validateProfileCompleteness(irModel(), profile({
      entities: [profile().entities[0]],
    }));
    expect(errors.join('\n')).toContain("entity 'Order' has no source");
  });

  test('BigQuery datasets are one database; two Spanner databases are not', () => {
    const twoDatasets = profile({
      entities: [
        {...profile().entities[0], source: 'bigquery.googleapis.com/projects/p/datasets/raw/tables/customer'},
        {...profile().entities[1], source: 'bigquery.googleapis.com/projects/p/datasets/curated/tables/orders'},
      ],
    });
    expect(validateProfileCompleteness(irModel(), twoDatasets)).toEqual([]);
    const SP = (db: string, t: string) =>
        `spanner.googleapis.com/projects/p/instances/i/databases/${db}/tables/${t}`;
    const twoSpanner = profile({
      entities: [
        {...profile().entities[0], source: SP('a', 'Customer')},
        {name: 'Order', source: SP('b', 'Orders')},
      ],
    });
    expect(validateProfileCompleteness(irModel(), twoSpanner).join('\n'))
        .toContain('more than one database');
    const mixed = profile({
      entities: [
        {...profile().entities[0], source: BQ('customer')},
        {name: 'Order', source: SP('a', 'Orders')},
      ],
    });
    expect(validateProfileCompleteness(irModel(), mixed).join('\n'))
        .toContain('more than one database');
  });

  test('a relationship with no, uneven or non-column join columns is reported', () => {
    expect(validateProfileCompleteness(irModel(), profile({
      relationships: [{name: 'PlacedBy', fromColumns: [], toColumns: []}],
    })).join('\n')).toContain("relationship 'PlacedBy' has no join columns");
    expect(validateProfileCompleteness(irModel(), profile({
      relationships: [{name: 'PlacedBy', fromColumns: ['a', 'b'], toColumns: ['c']}],
    })).join('\n')).toContain('from_columns (2) and to_columns (1) have different lengths');
    expect(validateProfileCompleteness(irModel(), profile({
      relationships: [{name: 'PlacedBy', fromColumns: ['LOWER(a)'], toColumns: ['c']}],
    })).join('\n')).toContain('is not a physical column name');
  });

  // The model file states Customer's key, leaves lifetimeValue unbound, and
  // binds key and name to columns of its own table.
  test('a binding with only a source misses its key, the unbound field and the column fields', () => {
    expect(validateProfileCompleteness(irModel(), profile({
      entities: [{name: 'Customer', source: BQ('customer')}, profile().entities[1]],
    }))).toEqual([
      noKeys('primary_key'),
      "profile 'prod': field 'Customer.lifetimeValue' has no binding in the " +
          "model file; bind it in 'fields' or leave it out in 'fields_exclude'",
      readsColumn('Customer.key', 'c_custkey'),
      readsColumn('Customer.name', 'c_name'),
    ]);
  });

  test('a field depending on an excluded one must be excluded or rebound, transitively', () => {
    const m = irModel();
    const customer = m.entities[0];
    customer.fields.push({name: 'doubled', expression: 'Customer.name * 2'});
    customer.fields.push({name: 'quadrupled', expression: 'Customer.doubled * 2'});
    const excludingName = (...more: Field[]) => profile({
      entities: [{
        ...profile().entities[0], fieldsExclude: ['name'],
        fields: [CUSTOMER_COLUMNS[0], column('lifetimeValue', 'ltv'), ...more],
      }, profile().entities[1]],
      metricsExclude: '*',
    });
    const errors = validateProfileCompleteness(m, excludingName());
    expect(errors.join('\n')).toContain(
        "field 'Customer.doubled' depends on 'Customer.name'");
    expect(errors.join('\n')).toContain(
        "field 'Customer.quadrupled' depends on 'Customer.name'");
    // quadrupled reads only fields, so the profile need not restate it.
    expect(validateProfileCompleteness(
               m, excludingName(column('doubled', 'raw_doubled'))))
        .toEqual([]);
  });

  // The expression of metric avg_lifetime_value, anchored on Customer. A name
  // without an entity reads a field of the metric's entity.
  test.each(['AVG(Customer.lifetimeValue)', 'AVG(lifetimeValue)'])(
      'a metric over %s reaching an excluded field is named with the field', expression => {
    const m = irModel();
    Object.assign(m.metrics!.find(x => x.name === 'avg_lifetime_value')!,
                  {expression, authoredEntity: 'Customer'});
    const entities = [CUSTOMER_WITHOUT_LTV, profile().entities[1]];
    const errors = validateProfileCompleteness(m, profile({entities}));
    expect(errors).toEqual([
      "profile 'prod': metric 'avg_lifetime_value' reaches " +
      "'Customer.lifetimeValue', which this profile excludes; add " +
      "'avg_lifetime_value' to 'metrics_exclude'",
    ]);
    expect(validateProfileCompleteness(m, profile({
      entities, metricsExclude: ['avg_lifetime_value'],
    }))).toEqual([]);
  });

  test('a metric is read in its own dialect', () => {
    // The profile's sources are AlloyDB tables, read as PostgreSQL. In
    // PostgreSQL, double quotes name a column, so this text reads the excluded
    // field.
    const PG = (t: string) =>
        `alloydb.googleapis.com/projects/acme/locations/us/clusters/c/databases/db/schemas/public/tables/${t}`;
    const m = irModel();
    const metric = m.metrics!.find(x => x.name === 'avg_lifetime_value')!;
    metric.expression = undefined;
    metric.dialects =
        [{dialect: 'ALLOYDB', expression: 'AVG("Customer"."lifetimeValue")'}];
    const errors = validateProfileCompleteness(m, profile({
      entities: [{name: 'Customer', source: PG('customer'), fieldsExclude: ['lifetimeValue']},
                 {name: 'Order', source: PG('orders')}],
    }));
    expect(errors.join('\n'))
        .toContain("metric 'avg_lifetime_value' reaches 'Customer.lifetimeValue'");
  });

  test('a metric with no text for the profile\'s dialect is reported', () => {
    const m = irModel();
    const metric = m.metrics!.find(x => x.name === 'avg_lifetime_value')!;
    metric.expression = undefined;
    metric.dialects =
        [{dialect: 'POSTGRES', expression: 'AVG("Customer"."lifetimeValue")'}];
    const message = "metric 'avg_lifetime_value' has no expression for BIGQUERY " +
        "or ANSI_SQL, and this profile's sources are BIGQUERY; give it one, or " +
        "add it to 'metrics_exclude'";
    expect(validateProfileCompleteness(m, profile()).join('\n')).toContain(message);
    expect(validateProfileCompleteness(
               m, profile({metricsExclude: ['avg_lifetime_value']})).join('\n'))
        .not.toContain('avg_lifetime_value');
  });

  test('with sources in two databases, the dependency rules read every text', () => {
    const SPANNER = (t: string) =>
        `spanner.googleapis.com/projects/p/instances/i/databases/db/tables/${t}`;
    const named = (orders: string) => profile({
      entities: [
        {
          name: 'Customer', source: BQ('customer'), fieldsExclude: ['lifetimeValue'],
          fields: [{
            name: 'name',
            dialects: [
              {dialect: 'BIGQUERY', expression: 'c_name'},
              {dialect: 'ANSI_SQL', expression: 'Customer.lifetimeValue'},
            ],
          }],
        },
        {name: 'Order', source: orders},
      ],
    });
    const dependsOn = "field 'Customer.name' depends on 'Customer.lifetimeValue'";
    expect(validateProfileCompleteness(irModel(), named(BQ('orders'))).join('\n'))
        .not.toContain(dependsOn);
    expect(validateProfileCompleteness(irModel(), named(SPANNER('orders'))).join('\n'))
        .toContain(dependsOn);
  });

  test("an ANSI_SQL text is read as the profile's own SQL by every rule", () => {
    // The generic parser cannot read a hex literal; the BigQuery one can, so the
    // text is checked, and reading another entity is reported.
    const warnings: string[] = [];
    const errors = validateProfileCompleteness(irModel(), profile({
      entities: [
        {
          name: 'Customer', source: BQ('customer'),
          fields: [
            {name: 'lifetimeValue', expression: 'ltv'},
            {name: 'name', dialects: [{dialect: 'ANSI_SQL', expression: 'IF(Order.key = 0x1F, 1, 0)'}]},
          ],
        },
        profile().entities[1],
      ],
    }), warnings);
    expect(errors.join('\n')).toContain("field 'Customer.name' reads entity 'Order'");
    expect(warnings).toEqual([]);
  });

  test('an imported text is read in its imported dialect', () => {
    // The profile's sources are AlloyDB tables, so it evaluates the AlloyDB
    // text.
    const PG = (t: string) =>
        `alloydb.googleapis.com/projects/acme/locations/us/clusters/c/databases/db/schemas/public/tables/${t}`;
    const m = irModel();
    const metric = m.metrics!.find(x => x.name === 'avg_lifetime_value')!;
    // The metric as a load gives it: an AlloyDB text, kept in its list too.
    metric.expression = undefined;
    metric.importedExpression = 'AVG("Customer"."lifetimeValue")';
    metric.importedDialect = 'ALLOYDB';
    metric.dialects =
        [{dialect: 'ALLOYDB', expression: 'AVG("Customer"."lifetimeValue")'}];
    const errors = validateProfileCompleteness(m, profile({
      entities: [{name: 'Customer', source: PG('customer'), fieldsExclude: ['lifetimeValue']},
                 {name: 'Order', source: PG('orders')}],
    }));
    expect(errors.join('\n'))
        .toContain("metric 'avg_lifetime_value' reaches 'Customer.lifetimeValue'");
  });

  test('a profile field whose SQL cannot be read is skipped, with a warning', () => {
    const warnings: string[] = [];
    const errors = validateProfileCompleteness(irModel(), profile({
      entities: [
        {...profile().entities[0],
         fields: [...CUSTOMER_COLUMNS, {name: 'lifetimeValue', expression: 'SUM(ltv'}]},
        profile().entities[1],
      ],
    }), warnings);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([
      "profile 'prod': kcmd could not read the SQL of field " +
      "'Customer.lifetimeValue', so the fields it reads were not checked",
    ]);
  });

  test('an expression the parser cannot read is skipped, with a warning', () => {
    const m = irModel();
    m.metrics!.find(x => x.name === 'avg_lifetime_value')!.expression =
        'AVG(Customer.lifetimeValue';
    const warnings: string[] = [];
    const errors = validateProfileCompleteness(m, profile({
      entities: [CUSTOMER_WITHOUT_LTV, profile().entities[1]],
    }), warnings);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([
      "profile 'prod': kcmd could not read the SQL of metric " +
      "'avg_lifetime_value', so the fields it reads were not checked",
    ]);
  });

  test('with ownSqlOnly, warns about the model file SQL the caller does not read as this profile does', () => {
    // BigQuery reads a hex literal and PostgreSQL does not.
    const AL = (t: string) =>
        `alloydb.googleapis.com/projects/p/locations/us/clusters/c/databases/db/schemas/public/tables/${t}`;
    const m = irModel();
    m.entities[0].fields.push({name: 'code', expression: 'Customer.name + 0x1F'});
    // Neither dialect reads this text, so the caller warns about it itself.
    m.entities[0].fields.push({name: 'broken', expression: 'LOWER(Customer.name'});
    const pg = profile({
      name: 'pg',
      entities: [
        {name: 'Customer', source: AL('customer'),
         fields: [{name: 'lifetimeValue', expression: 'ltv'}], fieldsExclude: ['name']},
        {name: 'Order', source: AL('orders')},
      ],
    });
    const warned = (ownSqlOnly: CompletenessOptions['ownSqlOnly']) => {
      const warnings: string[] = [];
      validateProfileCompleteness(m, pg, warnings, {ownSqlOnly});
      return warnings;
    };
    const unread =
        "profile 'pg': kcmd could not read the SQL of field 'Customer.code', " +
        'so the fields it reads were not checked';
    // The caller reads the model file's SQL as BigQuery.
    expect(warned({dialect: sourcesDialect(m)})).toEqual([unread]);
    // The caller reads it as PostgreSQL too, and warns about it itself.
    expect(warned({dialect: 'ALLOYDB'})).toEqual([]);
  });
});


describe('validateProfileConsistency', () => {
  const p = (name: string, extra: Partial<ProfileSpec> = {}): ProfileSpec =>
      ({name, entities: [], relationships: [], ...extra});

  test('profiles may state keys of different shapes for one entity', () => {
    const m = irModel();
    m.entities[1].keys = [];
    // d states an empty primary key, so its join is checked against the model
    // file's key, the column `key`, which its to_columns cover.
    expect(validateProfileConsistency(m, [
      p('a', {entities: [{name: 'Order', primaryKey: ['id']}]}), p('b'),
      p('c', {entities: [{name: 'Order', uniqueKeys: [['tenant', 'oid']]}]}),
      p('d', {entities: [{name: 'Customer', primaryKey: []}],
              relationships: [{name: 'PlacedBy', fromColumns: ['o_custkey'], toColumns: ['key']}]}),
    ])).toEqual([]);
  });

  test('cardinality may not vary by profile', () => {
    // PlacedBy's to_columns cover Customer's primary key in the model file;
    // profile b points them at a column that is no key.
    const errors = validateProfileConsistency(irModel(), [
      p('a'),
      p('b', {relationships: [{name: 'PlacedBy', fromColumns: ['o_c'], toColumns: ['email']}]}),
    ]);
    expect(errors).toEqual([{
      problem: "profile 'b': relationship 'PlacedBy' joins on to_columns " +
          "[\"email\"], which cover no primary or unique key of 'Customer'",
      profile: 'b',
    }]);
    expect(validateProfileConsistency(irModel(), [
      p('b', {
        relationships: [{name: 'PlacedBy', fromColumns: ['o_c'], toColumns: ['c_id']}],
        entities: [{name: 'Customer', primaryKey: ['c_id']}],
      }),
    ])).toEqual([]);
  });
});


describe('profile completeness: sources, keys, relationships and inheritance', () => {
  const base = profile;

  test('a field listed with no expression does not count as bound', () => {
    const errors = validateProfileCompleteness(irModel(), base({
      entities: [{name: 'Customer', source: BQ('customer'), fields: [{name: 'lifetimeValue'}]},
                 {name: 'Order', source: BQ('orders')}],
    }));
    // One mistake, one error: the entry binds nothing.
    expect(errors.join('\n'))
        .toContain("field 'lifetimeValue' has no 'expression'");
    expect(errors.join('\n')).not.toContain('has no binding');
  });

  test('a bare table name and an unknown form are not sources', () => {
    const bare = base({entities: [{...base().entities[0], source: 'acme.prod.customer'},
                                  base().entities[1]]});
    expect(validateProfileCompleteness(irModel(), bare).join('\n'))
        .toContain("bare table name 'acme.prod.customer' is not a valid source");
    // kcmd import completes a model file's bare names, not a profile's.
    expect(validateProfileCompleteness(irModel(), bare).join('\n'))
        .not.toContain('kcmd import');
    const unknown = base({entities: [{...base().entities[0], source: '//trino.example.com/x'},
                                     base().entities[1]]});
    expect(validateProfileCompleteness(irModel(), unknown).join('\n'))
        .toContain("source '//trino.example.com/x' is not a valid table reference");
  });

  test('Spanner and AlloyDB sources classify by database', () => {
    const sp = (project: string, db: string, t: string) =>
        `spanner.googleapis.com/projects/${project}/instances/i/databases/${db}/tables/${t}`;
    const alloy = (path: string) =>
        `alloydb.googleapis.com/projects/p/locations/us/clusters/c/${path}`;
    const bound = (customer: string, order: string) => base({entities: [
      {...base().entities[0], source: customer}, {...base().entities[1], source: order},
    ]});
    expect(validateProfileCompleteness(
               irModel(), bound(sp('p', 'db', 'Customer'), sp('p', 'db', 'Orders'))))
        .toEqual([]);
    expect(validateProfileCompleteness(
               irModel(), bound(sp('google.com:p', 'db', 'Customer'),
                                sp('google.com:p', 'db2', 'Orders'))).join('\n'))
        .toContain('more than one database');
    const customer = alloy('databases/db/schemas/public/tables/customer');
    expect(validateProfileCompleteness(
               irModel(), bound(customer, alloy('databases/db/schemas/public/tables/orders'))))
        .toEqual([]);
    // A database belongs to its cluster, so the instance-based name names no
    // real table.
    expect(validateProfileCompleteness(
               irModel(), bound(customer, alloy('instances/i/databases/db/tables/orders')))
               .join('\n'))
        .toContain('uses the legacy instance-based AlloyDB URI');
  });

  test('binding an abstract entity is rejected', () => {
    const m = irModel();
    m.entities.push({name: 'Party', dataSource: '', keys: [], abstract: true, fields: []});
    const errors = validateProfileCompleteness(m, base({
      entities: [...base().entities, {name: 'Party', source: BQ('party')}],
    }));
    expect(errors.join('\n')).toContain("entity 'Party' is abstract");
  });

  test('inherited fields count, and a broken hierarchy falls back to declared fields', () => {
    const m = irModel();
    m.entities.push({name: 'Party', dataSource: '', keys: [], abstract: true,
                     fields: [{name: 'label'}]});
    m.entities[0].extends = ['Party'];
    expect(validateProfileCompleteness(m, base()).join('\n'))
        .toContain("field 'Customer.label' has no binding");
    expect(validateProfileCompleteness(m, base({
      entities: [{...base().entities[0], fieldsExclude: ['label']}, base().entities[1]],
    }))).toEqual([]);
    expect(validateProfileCompleteness(m, base({
      entities: [{...base().entities[0],
                  fields: [...base().entities[0].fields!, {name: 'label', expression: 'lbl'}]},
                 base().entities[1]],
    }))).toEqual([]);
    m.entities[0].extends = ['Ghost'];
    expect(() => validateProfileCompleteness(m, base())).not.toThrow();
  });

  describe('where the model file states keys, a profile states its own of the same shape', () => {
    const keep = "a profile's keys keep the model file's key shape";
    const validateCustomerKeys = (
        profileKeys: Partial<ProfileEntityBinding>,
        modelKeys: {
          keys?: string[];
          uniqueKeys?: string[][];
          version?: SemanticModel['version'];
        } = {}) => {
      const m = irModel();
      if (modelKeys.version !== undefined) m.version = modelKeys.version;
      if (modelKeys.keys !== undefined) m.entities[0].keys = modelKeys.keys;
      m.entities[0].uniqueKeys = modelKeys.uniqueKeys ?? [['email'], ['phone']];
      return validateProfileCompleteness(m, base({
        entities: [{...base().entities[0], ...profileKeys}, base().entities[1]],
      }));
    };

    test('passes when the profile keeps the same key shape with renamed columns', () => {
      const errors = validateCustomerKeys(
          {primaryKey: ['p_key'], uniqueKeys: [['p_email'], ['p_phone']]});

      expect(errors).toEqual([]);
    });

    test.each<[string, Partial<ProfileEntityBinding>, string]>([
      ['omitted unique_keys', {}, 'unique_keys'],
      ['empty primary_key and unique_keys', {primaryKey: [], uniqueKeys: []},
       'primary_key or unique_keys'],
      ['empty inner unique_keys entry', {uniqueKeys: [[]]}, 'unique_keys'],
    ])('reports missing keys without duplicating a shape error for %s',
       (_case, profileKeys, missing) => {
      const errors = validateCustomerKeys(profileKeys);

      expect(errors).toEqual([noKeys(missing)]);
    });

    test('reports primary_key with too many columns', () => {
      const errors = validateCustomerKeys({
        primaryKey: ['p_key', 'p_email'],
        uniqueKeys: [['p_email'], ['p_phone']],
      });

      expect(errors).toEqual([
        `profile 'prod': entity 'Customer' primary_key states 2 columns where ` +
        `the model file states 1; ${keep}, so state 1`,
      ]);
    });

    test('reports too few unique keys, including trailing empty inner entries', () => {
      const expected = [
        `profile 'prod': entity 'Customer' states 1 unique key where the ` +
        `model file states 2; ${keep}, so state 2`,
      ];

      expect(validateCustomerKeys({uniqueKeys: [['p_email']]})).toEqual(expected);
      expect(validateCustomerKeys({uniqueKeys: [['p_email'], []]})).toEqual(expected);
    });

    test('reports too many unique keys', () => {
      const errors = validateCustomerKeys(
          {uniqueKeys: [['p_email'], ['p_phone'], ['p_key']]});

      expect(errors).toEqual([
        `profile 'prod': entity 'Customer' states 3 unique keys where the ` +
        `model file states 2; ${keep}, so state 2`,
      ]);
    });

    test('reports wrong column counts inside individual unique keys', () => {
      const singleMismatch = validateCustomerKeys(
          {uniqueKeys: [['p_email', 'p_phone'], ['p_phone']]});
      const bothMismatch = validateCustomerKeys(
          {uniqueKeys: [['p_email', 'p_phone'], ['p_phone', 'p_key']]});

      expect(singleMismatch).toEqual([
        `profile 'prod': entity 'Customer' unique_keys entry 1 states 2 columns ` +
        `where the model file states 1; ${keep}, so state 1`,
      ]);
      expect(bothMismatch).toEqual([
        `profile 'prod': entity 'Customer' unique_keys entry 1 states 2 columns ` +
        `where the model file states 1; ${keep}, so state 1`,
        `profile 'prod': entity 'Customer' unique_keys entry 2 states 2 columns ` +
        `where the model file states 1; ${keep}, so state 1`,
      ]);
    });

    test('reports the authored index when an empty unique key precedes a mismatch', () => {
      const errors = validateCustomerKeys(
          {uniqueKeys: [[], ['p_email', 'p_phone']]},
          {uniqueKeys: [['email']]});

      expect(errors).toEqual([
        `profile 'prod': entity 'Customer' unique_keys entry 2 states 2 columns ` +
        `where the model file states 1; ${keep}, so state 1`,
      ]);
    });

    test('reports combined missing primary_key and key-shape mismatches', () => {
      const missingPk =
          validateCustomerKeys({primaryKey: [], uniqueKeys: [['p_email']]});
      const bothShapeMismatch = validateCustomerKeys(
          {primaryKey: ['p_key', 'p_email'], uniqueKeys: [['p_email']]});

      expect(missingPk).toEqual([
        noKeys('primary_key'),
        `profile 'prod': entity 'Customer' states 1 unique key where the ` +
        `model file states 2; ${keep}, so state 2`,
      ]);
      expect(bothShapeMismatch).toEqual([
        `profile 'prod': entity 'Customer' primary_key states 2 columns where ` +
        `the model file states 1; ${keep}, so state 1`,
        `profile 'prod': entity 'Customer' states 1 unique key where the ` +
        `model file states 2; ${keep}, so state 2`,
      ]);
    });

    test('validates heterogeneous multi-column keys positionally and uses singular "1 column"', () => {
      const modelKeys = {
        keys: ['c_tenant', 'c_key'],
        uniqueKeys: [['c_email', 'c_region'], ['c_phone']],
      };

      const matching = validateCustomerKeys(
          {
            primaryKey: ['p_tenant', 'p_key'],
            uniqueKeys: [['p_email', 'p_region'], ['p_phone']],
          },
          modelKeys);
      const reordered = validateCustomerKeys(
          {
            primaryKey: ['p_tenant', 'p_key'],
            uniqueKeys: [['p_phone'], ['p_email', 'p_region']],
          },
          modelKeys);
      const shrunk = validateCustomerKeys(
          {primaryKey: ['p_key'], uniqueKeys: [['p_email'], ['p_phone']]},
          modelKeys);

      expect(matching).toEqual([]);
      expect(reordered).toEqual([
        `profile 'prod': entity 'Customer' unique_keys entry 1 states 1 column ` +
        `where the model file states 2; ${keep}, so state 2`,
        `profile 'prod': entity 'Customer' unique_keys entry 2 states 2 columns ` +
        `where the model file states 1; ${keep}, so state 1`,
      ]);
      expect(shrunk).toEqual([
        `profile 'prod': entity 'Customer' primary_key states 1 column where ` +
        `the model file states 2; ${keep}, so state 2`,
        `profile 'prod': entity 'Customer' unique_keys entry 1 states 1 column ` +
        `where the model file states 2; ${keep}, so state 2`,
      ]);
    });

    test('treats an empty model unique key as none', () => {
      const errors = validateCustomerKeys({}, {uniqueKeys: [[]]});

      expect(errors).toEqual([]);
    });

    test('allows any profile key shape when the model file states no keys', () => {
      const errors = validateCustomerKeys(
          {primaryKey: ['p_a', 'p_b'], uniqueKeys: [['p_email', 'p_region']]},
          {keys: [], uniqueKeys: []});

      expect(errors).toEqual([]);
    });

    test.each<SemanticModel['version']>([
      '0.3.0.dev0/google',
      '0.3.0.dev0',
    ])('uses 0.3.0 field-based key-shape checks instead of 0.2.0dev column checks for %s models', version => {
      const first = validateCustomerKeys(
          {primaryKey: ['p_key', 'p_email'], uniqueKeys: [['p_email']]},
          {version});
      const second = validateCustomerKeys(
          {uniqueKeys: [['p_email', 'p_phone'], ['p_phone']]},
          {version});
      for (const errs of [first, second]) {
        expect(errs.some(e => e.includes('where the model file states'))).toBe(false);
        expect(errs.some(e => e.includes("must keep the model file's key shape"))).toBe(true);
      }
    });
  });

  test('association relationships are not checked for join columns', () => {
    const m = irModel();
    m.relationships.push({
      name: 'Tags', source: {entity: 'Order', columns: []}, destination: {entity: 'Customer', columns: []},
      association: {dataSource: 'p.d.tags', keys: [], sourceColumns: [], destinationColumns: []},
    } as any);
    expect(validateProfileCompleteness(m, base())).toEqual([]);
  });

  test('metrics_exclude "*" suppresses a metric reaching an excluded field', () => {
    const profile = base({
      entities: [CUSTOMER_WITHOUT_LTV, base().entities[1]], metricsExclude: '*',
    });
    expect(validateProfileCompleteness(irModel(), profile)).toEqual([]);
  });

  test('a relationship side the profile leaves to the model file is rejected', () => {
    for (const relationships of [
      [{name: 'PlacedBy', fromColumns: ['o_cust'], toColumns: []}],
      [],
    ]) {
      expect(validateProfileCompleteness(irModel(), base({relationships})).join('\n'))
          .toContain("relationship 'PlacedBy' has no join columns in this profile");
    }
  });

  test('cardinality: a model file with no join columns is left out; a join on a unique key counts', () => {
    const m = irModel();
    m.relationships[0].destination.columns = [];
    m.relationships[0].source.columns = [];
    const agree = [
      {name: 'a', entities: [], relationships: [{name: 'PlacedBy', fromColumns: ['x'], toColumns: ['key']}]},
      {name: 'b', entities: [], relationships: [{name: 'PlacedBy', fromColumns: ['y'], toColumns: ['key']}]},
    ];
    expect(validateProfileConsistency(m, agree)).toEqual([]);
    const m2 = irModel();
    m2.entities[0].uniqueKeys = [['email']];
    const errors = validateProfileConsistency(m2, [
      {name: 'a', entities: [], relationships: [{name: 'PlacedBy', fromColumns: ['x'], toColumns: ['email']}]},
    ]);
    expect(errors).toEqual([]);
  });

  test('loadProfileFile reads actions, rejects bad shapes, and matches dialects exactly', () => {
    const p = loadProfileFile(`name: prod
actions:
  - name: Cancel
    executor: {sql: {statements: ["UPDATE t SET x = 1"]}}
  - name: Read
    executor: null
entities:
  - name: orders
    fields:
      - name: region
        expression: {dialects: [{dialect: BIGQUERY, expression: r}]}
`, 'prod');
    expect(p.actions).toEqual([
      {name: 'Cancel', executor: {kind: 'sql', sql: {statements: ['UPDATE t SET x = 1']}}},
      {name: 'Read', executor: null},
    ]);
    expect(p.entities[0].fields![0].expression).toBe('r');
    expect(p.entities[0].fields![0].dialects).toEqual([{dialect: 'BIGQUERY', expression: 'r'}]);
    expect(() => loadProfileFile('name: prod\nentities:\n  -\n', 'prod')).toThrow(/not a mapping/);
    expect(() => loadProfileFile('name: prod\nversion: "0.2.0.dev0/google"\n', 'prod'))
        .toThrow("profile 'prod' sets 'version'; a profile file takes its version from the model file beside it");
    expect(() => loadProfileFile(
               'name: prod\nentities:\n  - {name: o, fields: [{name: a}]}\n', 'prod'))
        .toThrow("field 'a' has no 'expression'; bind it with one, or list it in 'fields_exclude'");
    expect(() => loadProfileFile('name: prod\nentities:\n  - {name: o, primary_key: c_id}\n', 'prod'))
        .toThrow(/must be a list/);
    expect(() => loadProfileFile(
               'name: prod\nentities:\n  - {name: o, fields: [{name: a, expression: x}], fields_exclude: [a]}\n',
               'prod'))
        .toThrow(/in both 'fields' and 'fields_exclude'/);
  });

  test(
      'applying a profile binds an inherited field by redeclaring it with only a binding',
      () => {
        const logical = {
      semantic_model: [{
        name: 'm',
        entities: [
          {name: 'Party', abstract: true, fields: [{name: 'label', datatype: 'String'}]},
          {name: 'Person', extends: ['Party'], primary_key: ['id'], fields: [{name: 'id'}]},
        ],
      }],
    };
        const res = applyProfileObj(
            logical, {
              name: 'prod',
              entities: [{
                name: 'Person',
                fields: [{name: 'label', expression: 'display_name'}]
              }],
            },
            'prod');
        if ('error' in res) throw new Error(res.error);
        const person = res.model.entities[1];
        expect(person.fields.map(f => [f.name, f.expression])).toEqual([
          ['id', undefined],
          ['label', 'display_name'],
        ]);
        const excluded = applyProfileObj(
            logical, {
              name: 'prod',
              entities: [{name: 'Person', fields_exclude: ['label']}],
            },
            'prod');
        expect('error' in excluded).toBe(false);
      });
});


describe('profile overlay edges', () => {
  const BQ = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
  const logical = () => ({
    semantic_model: [{
      name: 'm',
      entities: [
        {name: 'customer', source: BQ('customer'), primary_key: ['id'],
         fields: [{name: 'id', expression: 'id'}, {name: 'email', expression: 'email'}]},
        {name: 'vip', extends: ['customer'], source: BQ('vip'), primary_key: ['id'],
         fields: [{name: 'perk', expression: 'perk'}]},
        {name: 'orders', source: BQ('orders'), primary_key: ['o_id'],
         fields: [{name: 'o_id', expression: 'o_id'}]},
      ],
      relationships: [{name: 'placed_by', from: 'orders', to: 'vip',
                       from_columns: ['cust'], to_columns: ['id']}],
    }],
  });

  test('deployment_target at the top of a profile file is rejected', () => {
    expect(() => loadProfileFile('name: prod\ndeployment_target: x\n', 'prod'))
        .toThrow(/unknown key 'deployment_target'/);
  });

  test(
      'a subtype may exclude a field a concrete ancestor binds; the ancestor keeps it',
      () => {
        const applied = applyProfileObj(
            logical(), {
              name: 'prod',
              entities: [{name: 'vip', fields_exclude: ['email']}],
            },
            'prod');
        if ('error' in applied) throw new Error(applied.error);
        expect(applied.model.entities[1].excludedFields).toEqual(['email']);
        // The ancestor's binding stays on the ancestor.
        const customer = applied.model.entities[0];
        expect(customer.fields.find(f => f.name === 'email')!.expression)
            .toBe('email');
        const model: SemanticModel = {
      name: 'm',
      entities: [
        {name: 'customer', dataSource: 'p.d.customer', keys: ['id'],
         fields: [{name: 'id', expression: 'id'}, {name: 'email', expression: 'email'}]},
        {name: 'vip', extends: ['customer'], dataSource: 'p.d.vip', keys: ['id'], fields: []},
      ],
      relationships: [],
    } as any;
        expect(validateProfileCompleteness(model, {
          name: 'prod',
          entities: [
            keyedById('customer', BQ('customer'), column('email')),
            {...keyedById('vip', BQ('vip')), fieldsExclude: ['email']}
          ],
          relationships: [],
        })).toEqual([]);
      });

  test('a dialect list with no BIGQUERY or ANSI_SQL entry still binds the field', () => {
    const p = loadProfileFile(`name: prod
entities:
  - name: orders
    fields:
      - name: amount
        expression:
          dialects:
            - {dialect: SPANNER, expression: amt}
`, 'prod');
    const f = p.entities[0].fields![0];
    expect(f).toEqual({
      name: 'amount', importedExpression: 'amt', importedDialect: 'SPANNER',
      dialects: [{dialect: 'SPANNER', expression: 'amt'}], stringForm: false,
    });
    expect(isFieldBound(f)).toBe(true);
    expect(() => loadProfileFile(
               'name: prod\nentities:\n  - name: o\n    fields:\n      - {name: a, expression: {dialects: []}}\n',
               'prod'))
        .toThrow(
            "field 'a': 'dialects' of 'expression' is an empty list; it " +
            'takes at least one entry');
  });
});


describe('profile application: exclusions, duplicates and catalog names', () => {
  // vip extends customer; both have their own table.
  const logical = (emailInline: boolean) => ({
    semantic_model: [{
      name: 'm',
      entities: [
        {name: 'customer', source: 'bigquery.googleapis.com/projects/p/datasets/d/tables/customer', primary_key: ['id'],
         fields: [{name: 'id', expression: 'id'},
                  emailInline ? {name: 'email', expression: 'email'} : {name: 'email'}]},
        {name: 'vip', extends: ['customer'], source: 'bigquery.googleapis.com/projects/p/datasets/d/tables/vip', primary_key: ['id'], fields: []},
      ],
    }],
  });

  test('an exclusion applies to the entity that names it, whatever the entry order', () => {
    const both = [{name: 'customer', fields_exclude: ['email']},
                  {name: 'vip', fields_exclude: ['email']}];
    for (const order of [(x: any[]) => x, (x: any[]) => [...x].reverse()]) {
      const r = applyProfileObj(
          logical(true), {name: 'prod', entities: order(both)}, 'prod');
      if ('error' in r) throw new Error(r.error);
      expect(r.model.entities.filter(e => e.excludedFields?.includes('email'))
                 .map(e => e.name)
                 .sort())
          .toEqual(['customer', 'vip']);
    }
    // vip excluding a field customer binds only in the profile is allowed too.
    expect(
        'error' in applyProfileObj(
            logical(false), {
              name: 'prod',
              entities: [
                {name: 'vip', fields_exclude: ['email']},
                {
                  name: 'customer',
                  fields: [{name: 'email', expression: 'mail'}]
                },
              ]
            },
            'prod'))
        .toBe(false);
  });

  test('an entity or relationship listed twice is rejected', () => {
    const dup = applyProfileObj(
        logical(true), {
          name: 'prod',
          entities: [{name: 'vip'}, {name: 'vip'}],
        },
        'prod');
    expect('error' in dup && dup.error)
        .toContain('\'entities\' lists \'vip\' twice');
    expect(() => loadProfileFile(
               'name: prod\nrelationships:\n  - {name: r, from_columns: [a], to_columns: [b]}\n' +
                   '  - {name: r, from_columns: [c], to_columns: [d]}\n',
               'prod'))
        .toThrow("lists 'r' twice");
  });

  test('a profile entry with no name is rejected', () => {
    expect(() => loadProfileFile('name: prod\nentities:\n  - {source: x}\n', 'prod'))
        .toThrow("has no 'name'");
    expect(() => loadProfileFile(
               'name: prod\nentities:\n  - name: o\n    fields:\n      - {expression: x}\n',
               'prod'))
        .toThrow("has no 'name'");
  });
});


describe('completeness sees the model as the profile does', () => {
  const BQ = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
  // vip extends customer; both have their own table.
  const model = (emailInline: boolean): SemanticModel => ({
    name: 'm',
    entities: [
      {name: 'customer', dataSource: 'p.d.c', keys: ['id'],
       fields: [{name: 'id', expression: 'id'},
                emailInline ? {name: 'email', expression: 'email'} : {name: 'email'}]},
      {name: 'vip', extends: ['customer'], dataSource: 'p.d.v', keys: ['id'], fields: []},
    ],
    relationships: [],
    metrics: [{name: 'vip_emails', expression: 'COUNT(vip.email)', entity: 'vip'}],
  } as any);
  // Each entity states its key and restates id and email, unless a test gives
  // its own fields.
  const spec = (entities: any[]): ProfileSpec => ({
    name: 'prod', relationships: [],
    entities: entities.map(e => ({
      primaryKey: ['id'], fields: [ID, column('email')], ...e,
    })),
  });
  // The errors of a profile that binds customer to `a` and vip to `b`.
  const errorsFor = (a: string, b = BQ('vip'), opts?: CompletenessOptions) =>
      validateProfileCompleteness(model(true), spec([
        {name: 'customer', source: a}, {name: 'vip', source: b},
      ]), [], opts).join('\n');

  test('an exclusion on an ancestor leaves its descendants\' field in place', () => {
    // customer excludes email; vip still reads email from its own table.
    expect(validateProfileCompleteness(model(true), spec([
      {name: 'customer', source: BQ('c'), fields: [ID], fieldsExclude: ['email']},
      {name: 'vip', source: BQ('v')},
    ]))).toEqual([]);
    // Excluding it on vip itself does reach vip's metric.
    expect(validateProfileCompleteness(model(true), spec([
      {name: 'customer', source: BQ('c')},
      {name: 'vip', source: BQ('v'), fields: [ID], fieldsExclude: ['email']},
    ]))).toEqual([
      "profile 'prod': metric 'vip_emails' reaches 'vip.email', which this profile " +
          "excludes; add 'vip_emails' to 'metrics_exclude'",
    ]);
  });

  test('a field an ancestor binds only in the profile is bound on its descendants', () => {
    expect(validateProfileCompleteness(model(false), spec([
      {name: 'customer', source: BQ('c'), fields: [ID, {name: 'email', expression: 'customer.id'}]},
      {name: 'vip', source: BQ('v'), fields: [ID]},
    ]))).toEqual([]);
  });

  test('a profile key column must be a physical column name', () => {
    const errors = validateProfileCompleteness(model(true), spec([
      {name: 'customer', source: BQ('c'), primaryKey: ['LOWER(id)'], uniqueKeys: [['a.b']]},
      {name: 'vip', source: BQ('v')},
    ]));
    expect(errors.join('\n')).toContain(
        "entity 'customer' key columns 'LOWER(id)', 'a.b' are not physical column names");
  });

  test('only the accepted source forms are accepted', () => {
    for (const bad of [
           'not_a_table', 'acme.raw.customer', 'custom:foo.bar', 'trino:c.s.t',
           'oracle:p.i.t', 'spanner:p.c.i.db', 'bigquery:p.d',
           'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g',
           'bigquery:graph:p.d.g', 'bigquery:propertygraph:p.d.g',
           'spanner:graph:p.c.i.db.g',
         ]) {
      // The loader's source reader judges a profile's sources too.
      expect(errorsFor(bad)).toMatch(/is not a valid (source|table reference)/);
    }
    expect(errorsFor(BQ('customer'))).toEqual('');
    // A profile's rebinding is held to the old-form rules a model file's
    // source is.
    expect(errorsFor(`//${BQ('customer')}`)).toContain(
        `source '//${BQ('customer')}' is a resource URI; write its GCP ` +
        `resource name, without the leading '//': '${BQ('customer')}'.`);
    expect(errorsFor('bigquery:p.d.customer')).toContain(
        `source 'bigquery:p.d.customer' is a Knowledge Catalog name; write ` +
        `the table's GCP resource name: '${BQ('customer')}'.`);
  });

  // A Cloud SQL table written as its resource name. A MySQL table has no
  // schema, and its database is its instance; a PostgreSQL or SQL Server table
  // has a schema, and its database is the one it names.
  test('Cloud SQL resource names classify by instance and database', () => {
    const inst = 'cloudsql.googleapis.com/projects/acme/locations/us/instances/inst';
    // MySQL: one instance is one database, whatever its databases.
    expect(errorsFor(`${inst}/databases/sales/tables/c`, `${inst}/databases/crm/tables/v`))
        .toEqual('');
    expect(errorsFor(`${inst}/databases/sales/tables/c`,
                     'cloudsql.googleapis.com/projects/acme/locations/us/instances/other/databases/sales/tables/v'))
        .toContain('more than one database');
    // With a schema: one database is one; two on one instance are two when
    // the lookup names another engine than SQL Server, whose instance one
    // query reaches whole. With no lookup they may be one.
    expect(errorsFor(`${inst}/databases/db1/schemas/public/tables/c`,
                     `${inst}/databases/db1/schemas/sales/tables/v`))
        .toEqual('');
    const twoDatabases = [
      `${inst}/databases/db1/schemas/public/tables/c`,
      `${inst}/databases/db2/schemas/public/tables/v`,
    ] as const;
    const lookedUp = (dialect: string) =>
        ({sourceDialects: new Map(twoDatabases.map(s => [s, dialect]))});
    expect(errorsFor(...twoDatabases)).toEqual('');
    expect(errorsFor(...twoDatabases, lookedUp('POSTGRES')))
        .toContain('more than one database');
    expect(errorsFor(...twoDatabases, lookedUp('SQLSERVER'))).toEqual('');
    // Malformed: no location, no table, or a table under the instance.
    for (const bad of [
           'cloudsql.googleapis.com/projects/acme/instances/inst/databases/db/tables/c',
           `${inst}/databases/db/schemas/public`,
           `${inst}/tables/c`,
         ]) {
      expect(errorsFor(bad, `${inst}/databases/db/tables/v`))
          .toContain(`source '${bad}' is not a valid table reference`);
    }
  });

  // The dialect of a Cloud SQL table written as its resource name is the one
  // its catalog entry's type names, not one the source text implies. With no
  // entry read, it is unknown (null), even for a MySQL-shaped name; the
  // catalog name still implies its dialect from its prefix.
  test('a Cloud SQL resource name implies no dialect', () => {
    const dialectOf = (source: string) => sourcesDialect({entities: [
      {name: 'orders', dataSource: source, authoredSource: source, keys: [], fields: []},
    ]} as any);
    expect(dialectOf(
        'cloudsql.googleapis.com/projects/acme/locations/us/instances/inst/databases/db/tables/orders'))
        .toBeNull();
    expect(dialectOf(
        'cloudsql.googleapis.com/projects/acme/locations/us/instances/inst/databases/db/schemas/s/tables/orders'))
        .toBeNull();
  });

  // A profile's rebinding is read as the model file's source is, so a catalog
  // name under a third-party prefix is rejected and counts as no database. A
  // third-party table's database is the one its entry names, or its system's.
  test('a profile that binds a third-party table', () => {
    const entry = (g: string, t: string) => `projects/acme/locations/us/entryGroups/${g}/entries/${t}`;
    const [sf, sf2, dbx] = [entry('sf', 'c'), entry('sf', 'v'), entry('dbx', 'v')];
    const sourceDialects =
        new Map([[sf, 'SNOWFLAKE'], [sf2, 'SNOWFLAKE'], [dbx, 'DATABRICKS']]);
    // sf and sf2 in the Snowflake accounts `a` and `b`.
    const accounts = (a: string, b: string) => ({
      sourceDialects,
      sourceDatabases: new Map([[sf, `snowflake/${a}`], [sf2, `snowflake/${b}`]]),
    });
    const errors = errorsFor('snowflake:acct.db.public.c');
    expect(errors).toContain(
        "source 'snowflake:acct.db.public.c' is a Knowledge Catalog name");
    expect(errors).not.toContain('more than one database');
    for (const [vip, opts] of [
      [BQ('vip'), {sourceDialects}], [dbx, {sourceDialects}], [sf2, accounts('a', 'b')],
    ] as const) {
      expect(errorsFor(sf, vip, opts)).toContain(
          "binds entities in more than one database ('customer', 'vip')");
    }
    expect(errorsFor(sf, sf2, {sourceDialects})).toEqual('');
    expect(errorsFor(sf, sf2, accounts('a', 'a'))).toEqual('');
    expect(errorsFor(sf, sf2, {sourceDialects, sourceDatabases: new Map([[sf, 'snowflake/a']])})).toEqual('');
  });

  // A source the loader's reader rejects is reported, and its entity keeps
  // the model file's table. So its entity's fields are not held to the
  // dialect of the profile's other sources, which its table may not have.
  // The other entities' fields still are.
  test('a profile source the reader rejects leaves its entity\'s fields out of the dialect rule', () => {
    const m = model(true);
    // email as a load gives it: a SNOWFLAKE text, kept in its list too.
    m.entities[0].fields[1] = {
      name: 'email',
      importedExpression: 'email',
      importedDialect: 'SNOWFLAKE',
      dialects: [{dialect: 'SNOWFLAKE', expression: 'email'}],
    };
    // Tables in one Cloud SQL for MySQL instance, as the lookup reads them.
    const mysql = (t: string) =>
        `cloudsql.googleapis.com/projects/acme/locations/us/instances/inst/databases/sales/tables/${t}`;
    const sourceDialects = new Map([mysql('c'), mysql('v')].map(t => [t, 'MYSQL']));
    const errorsFor = (customer: string) => validateProfileCompleteness(m, spec([
      {name: 'customer', source: customer, fields: [ID]},
      {name: 'vip', source: mysql('v'), fields: [ID]},
    ]), [], {sourceDialects}).join('\n');
    for (const rejected of [
           'snowflake:acct.db.public.c', 'acme.sales.c', '', `//${mysql('c')}`,
         ]) {
      const errors = errorsFor(rejected);
      expect({rejected, errors}).toEqual({
        rejected,
        errors: expect.not.stringContaining("'customer.email' has no expression"),
      });
      // vip inherits email, and its own table is in the MySQL instance.
      expect(errors).toContain(
          "field 'vip.email' has no expression for MYSQL or ANSI_SQL");
    }
    // A source with a leading '//' names a table, and the reader still
    // rejects it as a resource URI.
    expect(errorsFor(`//${mysql('c')}`)).toContain(
        `source '//${mysql('c')}' is a resource URI`);
    // A source in the same instance gives the profile its dialect.
    expect(errorsFor(mysql('c'))).toContain(
        "field 'customer.email' has no expression for MYSQL or ANSI_SQL");
  });

  test('a profile that binds a system entry name is told the resource name', () => {
    const name = 'bigquery.googleapis.com/projects/acme/datasets/raw/tables/c';
    const errors = validateProfileCompleteness(model(true), spec([
      {name: 'customer', source: `projects/acme/locations/us/entryGroups/@bigquery/entries/${name}`},
      {name: 'vip', source: BQ('vip')},
    ])).join('\n');
    expect(errors).toContain(
        `in the system entry group '@bigquery'; write the table's resource ` +
        `name instead: '${name}'.`);
  });

  test('a BigLake table shares BigQuery\'s database', () => {
    for (const parent of ['namespaces/n', 'databases/d']) {
      expect(validateProfileCompleteness(model(true), spec([
        {name: 'customer',
         source: `biglake.googleapis.com/projects/p/catalogs/c/${parent}/tables/t`},
        {name: 'vip', source: BQ('v')},
      ]))).toEqual([]);
    }
  });
});


describe('profile rules', () => {
  const BQ = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;

  test('cardinality: bindings may join on different keys', () => {
    // The model file joins on customer's primary key; prod restates both keys
    // and joins on its unique key instead.
    const model = (inlineJoin: boolean): SemanticModel => ({
      name: 'm',
      entities: [
        {name: 'customer', dataSource: '', keys: ['id'], uniqueKeys: [['email']],
         fields: []},
        {name: 'orders', dataSource: '', keys: ['o_id'], fields: []},
      ],
      relationships: [{
        name: 'placed_by',
        source: {entity: 'orders', columns: inlineJoin ? ['cust_id'] : []},
        destination: {entity: 'customer', columns: inlineJoin ? ['id'] : []},
      }],
    } as any);
    const prod: ProfileSpec = {
      name: 'prod',
      entities: [{name: 'customer', source: BQ('c'), primaryKey: ['c_id'],
                  uniqueKeys: [['c_email']]}],
      relationships: [{name: 'placed_by', fromColumns: ['o_mail'], toColumns: ['c_email']}],
    };
    expect(validateProfileConsistency(model(true), [prod])).toEqual([]);
    expect(validateProfileConsistency(model(false), [prod])).toEqual([]);
  });

  // A profile field expression reads only its own entity's columns and fields.
  test('a profile field expression may not read another entity or a missing field', () => {
    const errors = validateProfileCompleteness(irModel(), {
      name: 'prod',
      entities: [
        {name: 'Customer', source: BQ('customer'),
         fields: [{name: 'lifetimeValue',
                   expression: 'Customer.lifetimeValu + Order.key + Customer.`NAME`'}]},
        {name: 'Order', source: BQ('orders')},
      ],
      relationships: [{name: 'PlacedBy', fromColumns: ['o_custkey'], toColumns: ['c_custkey']}],
    }).join('\n');
    expect(errors).toContain("field 'Customer.lifetimeValue' reads entity 'Order'");
    expect(errors).toContain("reads 'Customer.lifetimeValu', which is not a field of 'Customer'");
    expect(errors).toContain(
        "profile 'prod': field 'Customer.lifetimeValue': 'Customer.`NAME`' uses field name " +
        "'NAME', which differs in case from field 'name'.");
  });

  // Every profile file is checked, whether or not a deployment applies it.
  test('a profile field expression may not name its own field', () => {
    const errors = validateProfileCompleteness(irModel(), {
      name: 'prod',
      entities: [
        {name: 'Customer', source: BQ('customer'),
         fields: [{name: 'lifetimeValue', expression: 'Customer.lifetimeValue * 2'}]},
        {name: 'Order', source: BQ('orders')},
      ],
      relationships: [{name: 'PlacedBy', fromColumns: ['o_custkey'], toColumns: ['c_custkey']}],
    });
    const named = errors.filter(e => e.includes('names itself'));
    expect(named).toHaveLength(1);
    expect(named[0]).toEndWith(
        ": field 'Customer.lifetimeValue' names itself; a field expression " +
        'may name other fields of its entity, but not itself, directly or ' +
        'through other fields; to read the column of that name, write it ' +
        "without the qualifier: 'lifetimeValue'");
  });

  // A field names itself only in the text the profile's database runs: its
  // entry for the profile's dialect, else its ANSI_SQL one. Read as
  // PostgreSQL, the ANSI_SQL entry here names `party.code`, but no AlloyDB
  // table runs it.
  test.each([
    ['c_code', 0],
    ["party.code || 'x'", 1],
  ])('a profile field on AlloyDB tables names itself only in its ALLOYDB entry: %s', (alloydb, count) => {
    const model: SemanticModel = {
      name: 'm',
      entities: [{name: 'party', dataSource: '', keys: ['id'],
                  fields: [{name: 'id'}, {name: 'data'}, {name: 'code'}]}],
      relationships: [],
      metrics: [],
    };
    const errors = validateProfileCompleteness(model, {
      name: 'prod',
      entities: [{
        name: 'party', primaryKey: ['id'],
        source: 'alloydb.googleapis.com/projects/p/locations/l/clusters/c/databases/d/schemas/public/tables/party',
        fields: [
          {name: 'id', expression: 'id'},
          {name: 'data', expression: 'data'},
          {name: 'code', dialects: [
            {dialect: 'ALLOYDB', expression: alloydb},
            {dialect: 'ANSI_SQL', expression: 'party.data # party.code'},
          ]},
        ],
      }],
      relationships: [],
    });
    expect(errors.filter(e => e.includes('names itself'))).toHaveLength(count);
  });

  // The fields the profile restates and those it inherits from the model file
  // are read together, in the text the profile's database runs. A cycle the
  // caller reports in the model file, through the same texts, is left out.
  // With no lookup of the tables' dialect, no text is read.
  const AD = (t: string) => `alloydb.googleapis.com/projects/p/locations/l/clusters/c/databases/d/schemas/public/tables/${t}`;
  const SP = 'spanner.googleapis.com/projects/p/instances/i/databases/d/tables/party';
  test.each<[string, Partial<Field>, Field, string, string[], CompletenessOptions]>([
    ['an inherited ALLOYDB entry', {dialects: [
      {dialect: 'BIGQUERY', expression: 'party.data'},
      {dialect: 'ALLOYDB', expression: "party.code || 'x'"},
    ]}, {name: 'data', expression: 'data'}, AD('party'), ["field 'party.code' names itself"], {}],
    ['through a restated field', {expression: 'party.data'}, {name: 'data', expression: 'party.code'}, AD('party'), [
      "field 'party.data' names itself through 'party.code'",
      "field 'party.code' names itself through 'party.data'",
    ], {}],
    ['a model file cycle the caller reports', {expression: 'party.code'}, {name: 'data', expression: 'data'}, BQ('party'), [], {}],
    ['a restated text beside the cycle the caller reports', {expression: 'party.code'}, {name: 'code', expression: 'party.code * 2'}, BQ('party'), [
      "field 'party.code' names itself",
    ], {}],
    ['a cycle the caller reports in an AlloyDB text', {dialects: [
      {dialect: 'BIGQUERY', expression: 'party.code + 1'},
      {dialect: 'ALLOYDB', expression: "party.code || 'x'"},
    ]}, {name: 'data', expression: 'data'}, AD('party'), [], {ownSqlOnly: {}}],
    ['a cycle the caller reports in a BigQuery text', {dialects: [
      {dialect: 'ALLOYDB', expression: "party.code || 'x'"},
      {dialect: 'BIGQUERY', expression: 'party.code + 1'},
    ]}, {name: 'data', expression: 'data'}, BQ('party'), [], {ownSqlOnly: {}}],
    ['a cycle the caller reports in an ANSI_SQL text', {dialects: [
      {dialect: 'ANSI_SQL', expression: 'party.code + 1'},
    ]}, {name: 'data', expression: 'data'}, BQ('party'), [], {ownSqlOnly: {}}],
    ['tables whose dialect no lookup read', {dialects: [
      {dialect: 'SPANNER', expression: 'c_code'},
      {dialect: 'ANSI_SQL', expression: 'party.code + 1'},
    ]}, {name: 'data', expression: 'data'}, SP, [], {readWithoutDialect: true, ownSqlOnly: {dialect: 'SPANNER'}}],
  ])('a field names itself under a profile: %s', (_, code, restated, source, expected, opts) => {
    // A bare expression, as the loader reads it.
    const bare = (name: string): Field =>
        ({name, expression: name, dialects: [{dialect: 'ANSI_SQL', expression: name}]});
    const model: SemanticModel = {
      name: 'm',
      entities: [{name: 'party', dataSource: '', keys: ['id'], fields: [
        bare('id'),
        bare('data'),
        {name: 'code', ...code},
      ]}],
      relationships: [],
      metrics: [],
    };
    const errors = validateProfileCompleteness(model, {
      name: 'prod',
      entities: [{name: 'party', primaryKey: ['id'], source, fields: [
        {name: 'id', expression: 'id'},
        restated,
      ]}],
      relationships: [],
    }, [], {ownSqlOnly: {dialect: 'BIGQUERY'}, ...opts});
    expect(errors.filter(e => e.includes('names itself'))
               .map(e => e.slice(0, e.indexOf(';'))))
        .toEqual(expected.map(e => `profile 'prod': ${e}`));
  });

  // A binding no table of the profile runs forms no cycle: an abstract
  // supertype's, or one a concrete supertype excludes, that the subtype
  // restates.
  test.each([true, false])('a supertype binding no table runs names nothing under a profile: abstract %p', abstract => {
    const model: SemanticModel = {
      name: 'm',
      entities: [
        {name: 'Party', dataSource: '', keys: abstract ? [] : ['id'], abstract, fields: [
          {name: 'id', ...abstract ? {} : {expression: 'id'}},
          {name: 'code', dialects: [
            {dialect: 'BIGQUERY', expression: 'c_code'},
            {dialect: 'ALLOYDB', expression: "Party.code || 'x'"},
          ]},
        ]},
        {name: 'Customer', dataSource: '', keys: ['id'], extends: ['Party'],
         fields: [{name: 'id', expression: 'id'}]},
      ],
      relationships: [],
      metrics: [],
    };
    const customer = {name: 'Customer', primaryKey: ['id'], source: AD('customer'),
                      fields: [{name: 'id', expression: 'id'}, {name: 'code', expression: 'c_code'}]};
    const party = {name: 'Party', primaryKey: ['id'], source: AD('party'),
                   fields: [{name: 'id', expression: 'id'}], fieldsExclude: ['code']};
    const errors = validateProfileCompleteness(model, {
      name: 'prod',
      entities: abstract ? [customer] : [party, customer],
      relationships: [],
    }, [], {ownSqlOnly: {dialect: 'BIGQUERY'}});
    expect(errors.filter(e => e.includes('names itself'))).toEqual([]);
  });

  // Only the allowlisted dialects, each once.
  test('a profile expression may use only allowlisted dialects, each once', () => {
    const file = (dialects: string) =>
        `name: prod\nentities:\n  - name: o\n    fields:\n      - {name: a, expression: {dialects: [${dialects}]}}\n`;
    expect(() => loadProfileFile(file('{dialect: TABLEAU, expression: x}'), 'prod'))
        .toThrow(
            "Unknown dialect 'TABLEAU' in expression dialects. Expected one of " +
            'ANSI_SQL, BIGQUERY,');
    expect(() => loadProfileFile(
               file('{dialect: BIGQUERY, expression: x}, {dialect: BIGQUERY, expression: y}'),
               'prod'))
        .toThrow("Duplicate dialect 'BIGQUERY' in expression dialects.");
    expect(() => loadProfileFile(file('{dialect: BigQuery, expression: x}'), 'prod'))
        .toThrow("Unknown dialect 'BigQuery' in expression dialects.");
  });

  // The expression object and each entry are closed, as in a model file.
  test('a profile expression may carry no other key', () => {
    const file = (expression: string) =>
        `name: prod\nentities:\n  - name: o\n    fields:\n      - {name: a, expression: ${expression}}\n`;
    expect(() => loadProfileFile(
               file('{dialects: [{dialect: BIGQUERY, expression: x}], note: y}'), 'prod'))
        .toThrow(
            "field 'a': unknown key 'note' in 'expression'; it takes " +
            "'dialects'");
    expect(() => loadProfileFile(
               file('{dialects: [{dialect: BIGQUERY, expression: x, note: y}]}'), 'prod'))
        .toThrow(
            "field 'a': unknown key 'note' in entry 1 of 'dialects' of " +
            "'expression'; it takes 'dialect' and 'expression'");
  });

  // YAML ends a flow-mapping entry at a comma, so an unquoted text that holds a
  // comma leaves a key with no value.
  test('an unknown key with no value advises to quote the text', () => {
    expect(() => loadProfileFile(
               'name: prod\nentities:\n  - {name: o, fields: [{name: a, expression: ROUND(x, 2)}]}\n',
               'prod'))
        .toThrow(new Error(
            "profile 'prod': entity 'o': field 'a': unknown key '2)'; it takes 'name' and " +
            "'expression'. A comma ends an entry of a flow mapping, so if the comma belongs to " +
            'the text, quote the text.'));
  });

  // A blank expression, one that is only a comment and one that is only its
  // entity's qualifier are rejected, as in a model file.
  test('a profile expression may not be blank', () => {
    const file = (expression: string) =>
        `name: prod\nentities:\n  - name: o\n    fields:\n      - {name: a, expression: ${expression}}\n`;
    expect(() => loadProfileFile(file('""'), 'prod'))
        .toThrow(
            "profile 'prod': entity 'o': field 'a': 'expression' is blank; " +
            "write the field's SQL");
    expect(() => loadProfileFile(
               file('{dialects: [{dialect: BIGQUERY, expression: "  "}]}'), 'prod'))
        .toThrow(
            "profile 'prod': entity 'o': field 'a': the BIGQUERY entry of " +
            "'expression' is blank; write the field's SQL");
    expect(() => loadProfileFile(file('"-- todo"'), 'prod'))
        .toThrow(
            "profile 'prod': entity 'o': field 'a': 'expression' is only a " +
            "comment; write the field's SQL");
    expect(() => loadProfileFile(file('"o."'), 'prod'))
        .toThrow(
            "profile 'prod': entity 'o': field 'a': 'expression' is only the " +
            "qualifier 'o.'; write the field's SQL");
  });

  // Inheritance removes `base.` on `orders`, and the graph generators remove
  // `orders.`, so the binding is checked on the entity that inherits it.
  test('a profile binding may not leave an inheriting entity only its qualifier', () => {
    const {models} = loadModels(`version: "0.2.0.dev0/google"
semantic_model:
  - name: shop
    entities:
      - name: base
        source: bigquery.googleapis.com/projects/p/datasets/d/tables/base
        primary_key: [id]
        fields:
          - {name: id, expression: id}
          - {name: notes, expression: notes}
      - name: orders
        extends: [base]
        source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders
        primary_key: [id]
    deployments:
      - name: default
        target: bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/shop
`);
    const profile = (expression: string) =>
        `name: prod\nentities:\n  - name: base\n    fields:\n      - {name: notes, expression: ${expression}}\n`;
    expect(applyProfileFile(models[0], profile('"base.orders."'), 'prod')).toEqual({
      error: "profile 'prod': entity 'orders' inherits field 'notes': read on " +
          "'orders', 'expression' is only the qualifier 'orders.'; write the " +
          "field's SQL",
    });
    expect(applyProfileFile(models[0], profile('"base.notes"'), 'prod'))
        .not.toHaveProperty('error');
  });

  test('completeness reports a profile binding that leaves an inheriting entity only its qualifier, as the apply does', () => {
    const {models} = loadModels(`version: "0.2.0.dev0/google"
semantic_model:
  - name: shop
    entities:
      - name: base
        source: bigquery.googleapis.com/projects/p/datasets/d/tables/base
        primary_key: [id]
        fields:
          - {name: id, expression: id}
          - {name: notes}
      - name: orders
        extends: [base]
        source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders
        primary_key: [id]
`);
    const profile = (expression: string) => loadProfileFile(`name: prod
entities:
  - name: base
    source: bigquery.googleapis.com/projects/p/datasets/prod/tables/base
    primary_key: [id]
    fields:
      - {name: id, expression: id}
      - {name: notes, expression: ${expression}}
  - name: orders
    source: bigquery.googleapis.com/projects/p/datasets/prod/tables/orders
    primary_key: [id]
    fields: [{name: id, expression: id}]
`, 'prod');
    expect(validateProfileCompleteness(models[0], profile('"base.orders."')))
        .toEqual([
          "profile 'prod': entity 'orders' inherits field 'notes': read on " +
          "'orders', 'expression' is only the qualifier 'orders.'; write the " +
          "field's SQL",
        ]);
    // orders inherits a binding that reads only fields.
    expect(validateProfileCompleteness(models[0], profile('UPPER(base.id)')))
        .toEqual([]);
    // A binding the reader rejects is reported once, where the profile writes
    // it, also when a profile built in memory gives it with no dialect list.
    for (const notes of [
           {name: 'notes', expression: '-- todo'},
           {name: 'notes', importedExpression: '-- todo', importedDialect: 'POSTGRES'},
         ]) {
      expect(validateProfileCompleteness(models[0], {
        name: 'prod',
        relationships: [],
        entities: [
          keyedById('base', 'bigquery.googleapis.com/projects/p/datasets/prod/tables/base', notes),
          keyedById('orders', 'bigquery.googleapis.com/projects/p/datasets/prod/tables/orders'),
        ],
      })).toEqual([expect.stringMatching(
          /^profile 'prod': entity 'base': field 'notes': .* is only a comment; write the field's SQL$/)]);
    }
  });

  // A field an entity binds itself is checked where it is declared, so the
  // inherited check reads only the fields the entity takes from an ancestor.
  test('the inherited check of the profile checks reads only what an entity inherits, and completeness lists every field', () => {
    const BQ = (t: string) =>
        `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
    // A model built in memory skips the loader, so `own` holds no SQL.
    const base: SemanticModel = {
      name: 'shop',
      relationships: [],
      metrics: [],
      entities: [
        {
          name: 'base',
          dataSource: 'p.d.base',
          keys: ['id'],
          fields: [
            {name: 'id', expression: 'id'},
            {name: 'label', expression: 'label'},
            {name: 'tag', expression: 'tag'},
            {name: 'memo', expression: 'memo'},
            // It holds no SQL where it is declared, which push reports.
            {name: 'old', expression: '-- old'},
          ],
        },
        {
          name: 'orders',
          extends: ['base'],
          dataSource: 'p.d.orders',
          keys: ['id'],
          fields: [
            {name: 'id', expression: 'id'},
            {name: 'own', expression: '-- todo'},
            {name: 'memo', expression: '/* todo */'},
            // A line that binds nothing takes the ancestor's binding.
            {name: 'tag'},
          ],
        },
      ],
    };
    const profile = loadProfileFile(`name: prod
entities:
  - name: base
    source: ${BQ('base')}
    primary_key: [id]
    fields:
      - {name: id, expression: id}
      - {name: label, expression: "base.orders."}
      - {name: tag, expression: "base.orders."}
      - {name: memo, expression: memo}
  - name: orders
    source: ${BQ('orders')}
    primary_key: [id]
    fields: [{name: id, expression: id}]
`, 'prod');
    const inherited = (field: string) =>
        `profile 'prod': entity 'orders' inherits field '${field}': read on ` +
        `'orders', 'expression' is only the qualifier 'orders.'; write the ` +
        `field's SQL`;
    // Fields the entity declares come first.
    expect(() => applyProfile(base, profile)).toThrow(inherited('tag'));
    expect(validateProfileCompleteness(base, profile))
        .toEqual([inherited('tag'), inherited('label')]);
  });

  // A dialect list cannot hold an imported text with no imported dialect, or
  // one marked BIGQUERY beside a target text. A model built in memory can
  // also carry an imported text beside its dialect list. Push reads each such
  // text.
  test('push reads an inherited imported text outside the dialect list', () => {
    // Each imported text holds SQL on `base` and is only the qualifier
    // `orders.` on `orders`. Each target text reads only a field, so `orders`
    // may inherit it.
    const shop: SemanticModel = {
      name: 'shop',
      relationships: [],
      metrics: [],
      entities: [
        {
          name: 'base',
          dataSource: 'p.d.base',
          keys: ['id'],
          fields: [
            {name: 'id', expression: 'id'},
            {
              name: 'loose',
              expression: 'base.id',
              importedExpression: 'base.orders.',
            },
            {
              name: 'marked',
              expression: 'base.id',
              importedExpression: 'base.orders.',
              importedDialect: 'BIGQUERY',
            },
            {
              name: 'listed',
              dialects: [{dialect: 'BIGQUERY', expression: 'base.id'}],
              expression: 'base.id',
              importedExpression: 'base.orders.',
              importedDialect: 'POSTGRES',
            },
            // Its target text has no SQL where it is declared, which push
            // reports there.
            {
              name: 'todo',
              expression: '-- todo',
              importedExpression: 'base.orders.',
            },
          ],
        },
        {
          name: 'orders',
          extends: ['base'],
          dataSource: 'p.d.orders',
          keys: ['id'],
          fields: [{name: 'id', expression: 'id'}],
        },
      ],
    };
    const problem = (field: string) =>
        `entity 'orders' inherits field '${field}': read on 'orders', ` +
        (field === 'todo' ? `'expression' is only a comment and ` : '') +
        `'importedExpression' is only the qualifier 'orders.'; write the ` +
        `field's SQL`;
    const fields = ['loose', 'marked', 'listed', 'todo'];
    expect(validatePushRequirements(
               [{document: 'shop.yaml', model: shop}]))
        .toEqual([
          "field 'base.todo' in model 'shop' (shop.yaml): 'expression' is " +
              "only a comment; write the field's SQL, or remove 'expression' " +
              'to leave the field unbound.',
          ...fields.map(f => `model 'shop' (shop.yaml): ${problem(f)}.`),
        ]);
  });

  // A load dialect other than BigQuery picks the target text from that
  // dialect's entry. The entry already names the text, so it is not named
  // again.
  test('the inherited check names a text once when the load dialect picks it from a dialect entry', () => {
    const shop: SemanticModel = {
      name: 'shop',
      relationships: [],
      metrics: [],
      entities: [
        {
          name: 'base',
          dataSource: 'p.d.base',
          keys: ['id'],
          fields: [{name: 'id', expression: 'id'}, {name: 'note'}],
        },
        {
          name: 'orders',
          extends: ['base'],
          dataSource: 'p.d.orders',
          keys: ['id'],
          fields: [{name: 'id', expression: 'id'}],
        },
      ],
    };
    const note = {
      name: 'note',
      dialects: [{dialect: 'SPANNER' as const, expression: 'base.orders.'}],
    };
    const BQ = (t: string) =>
        `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
    const profile: ProfileSpec = {
      name: 'prod',
      relationships: [],
      entities: [
        {name: 'base', source: BQ('base'), fields: [note]},
        {name: 'orders', source: BQ('orders')},
      ],
    };
    const problem = "entity 'orders' inherits field 'note': read on " +
        "'orders', the SPANNER entry of 'expression' is only the qualifier " +
        "'orders.'; write the field's SQL";
    expect(() => applyProfile(shop, profile, {load: {dialect: 'SPANNER'}}))
        .toThrow(`profile 'prod': ${problem}`);
    // Push reads the field as a load with the SPANNER dialect gives it.
    const loaded = structuredClone(shop);
    loaded.entities[0].fields[1] =
        {...note, stringForm: false, expression: 'base.orders.'};
    expect(validatePushRequirements(
               [{document: 'shop.yaml', model: loaded}]))
        .toEqual([`model 'shop' (shop.yaml): ${problem}.`]);
  });

  // In PostgreSQL `#` is an operator, so `base.orders.# pts` holds SQL on
  // `orders`. A load in that dialect gives the field that text as its target
  // text, which BigQuery would read as the qualifier `orders.` and a comment.
  test('the profile checks read an inherited field in its own dialects under any load dialect', () => {
    const PG = (t: string) =>
        `cloudsql.googleapis.com/projects/p/locations/us-central1/instances/inst/databases/db/schemas/public/tables/${t}`;
    const pts = `
            expression:
              dialects:
                - dialect: POSTGRES
                  expression: "base.orders.# pts"`;
    const modelText = (bound: boolean) => `version: "0.2.0.dev0/google"
semantic_model:
  - name: shop
    entities:
      - name: base
        source: "${PG('base')}"
        primary_key: [id]
        fields:
          - {name: id, expression: id}
          - name: pts${bound ? pts : ''}
      - name: orders
        extends: [base]
        source: "${PG('orders')}"
        primary_key: [id]
        fields:
          - {name: id, expression: id}
`;
    const profileText = `name: prod
entities:
  - name: base
    source: "${PG('base')}"
    fields:
      - name: pts${pts.replace(/\n {4}/g, '\n')}
  - name: orders
    source: "${PG('orders')}"
`;
    const load = (text: string) => loadSemanticModels(
        [{name: 'shop.yaml', text}],
        {dialect: 'POSTGRES', bindingOptional: true});
    const applied = applyProfileFile(
        load(modelText(false)).models[0].model, profileText, 'prod',
        {load: {dialect: 'POSTGRES'}});
    expect('error' in applied ? applied.error : undefined).toBeUndefined();
    // The model file binds the field, and the profile binds only sources.
    const bound = load(modelText(true));
    expect(bound.error).toBeUndefined();
    const sources: ProfileSpec = {
      name: 'prod',
      relationships: [],
      entities: [keyedById('base', PG('base')), keyedById('orders', PG('orders'))],
    };
    expect(() => applyProfile(bound.models[0].model, sources)).not.toThrow();
    expect(validateProfileCompleteness(bound.models[0].model, sources))
        .toEqual([]);
  });

  // The warning would say kcmd could not read SQL that is not there.
  test('the profile checks and pruning give a text with no SQL no unread-SQL warning', () => {
    const {models} = loadModels(`version: "0.2.0.dev0/google"
semantic_model:
  - name: shop
    entities:
      - name: orders
        source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders
        primary_key: [id]
        fields:
          - {name: id, expression: id}
          - {name: notes}
          - {name: memo, expression: memo}
`);
    // A profile built in memory skips the profile-file reader.
    const warnings: string[] = [];
    expect(validateProfileCompleteness(
               models[0], {
                 name: 'prod',
                 relationships: [],
                 entities: [keyedById(
                     'orders', 'bigquery.googleapis.com/projects/p/datasets/prod/tables/orders',
                     column('notes', '-- todo'), column('memo', 'orders.'))],
               },
               warnings))
        .toEqual([
          "profile 'prod': entity 'orders': field 'notes': 'expression' is " +
              "only a comment; write the field's SQL",
          "profile 'prod': entity 'orders': field 'memo': 'expression' is " +
              "only the qualifier 'orders.'; write the field's SQL",
        ]);
    expect(warnings).toEqual([]);
    // A model built in memory skips the loader. `u` is unbound, so pruning
    // reads what each other field reads.
    const inMemory: SemanticModel = {
      name: 'shop',
      relationships: [],
      entities: [{
        name: 'orders',
        dataSource: 'p.d.orders',
        keys: ['id'],
        fields: [
          {name: 'id', expression: 'id'},
          {name: 'u'},
          {name: 'memo', expression: '-- todo'},
        ],
      }],
      metrics: [
        {name: 'total', expression: '/* todo */', entity: 'orders'},
        {
          name: 'count',
          expression: 'COUNT(orders.id)',
          dialects: [
            {dialect: 'BIGQUERY', expression: 'COUNT(orders.id)'},
            {dialect: 'POSTGRES', expression: '-- todo'},
          ],
        },
      ],
    };
    expect(pruneUnavailable(inMemory, 'prod').report.warnings).toEqual([]);
    const modelWarnings: string[] = [];
    validateProfileCompleteness(
        inMemory, {
          name: 'prod',
          relationships: [],
          entities: [{
            name: 'orders',
            source: 'bigquery.googleapis.com/projects/p/datasets/prod/tables/orders',
            fieldsExclude: ['u'],
          }],
        },
        modelWarnings);
    expect(modelWarnings).toEqual([]);
  });

  // An abstract entity has no table, so a profile entry for one is rejected.
  test('applying a profile rejects an entry for an abstract entity', () => {
    const logical = {semantic_model: [{name: 'm', entities: [
      {name: 'party', abstract: true, fields: [{name: 'name'}]},
    ]}]};
    const res = applyProfileObj(
        logical, {name: 'prod', entities: [{name: 'party'}]}, 'prod');
    expect('error' in res && res.error)
        .toContain('entity \'party\' is abstract, so a profile cannot bind it');
  });

  test('an inheritance error the profile itself creates is reported', () => {
    const model: SemanticModel = {
      name: 'm',
      entities: [
        {name: 'A', abstract: true, dataSource: '', keys: [], fields: [{name: 'x', type: 'String'}]},
        {name: 'B', extends: ['A'], dataSource: '', keys: ['b'], fields: [{name: 'b', expression: 'b'}]},
        {name: 'D', extends: ['A'], dataSource: '', keys: ['d'],
         fields: [{name: 'd', expression: 'd'}, {name: 'x', expression: 'd_x'}]},
        {name: 'E', extends: ['B', 'D'], dataSource: '', keys: ['e'], fields: [{name: 'e', expression: 'e'}]},
      ],
      relationships: [],
    } as any;
    const errors = validateProfileCompleteness(model, {
      name: 'prod',
      entities: [{name: 'B', source: BQ('b'), fields: [{name: 'x', expression: 'b_x'}]},
                 {name: 'D', source: BQ('d')}, {name: 'E', source: BQ('e')}],
      relationships: [],
    });
    expect(errors.join('\n')).toContain("entity 'E' inherits field 'x' from 'B' and from 'D'");
  });

  // E extends B and D, which both extend the abstract A. The model file binds
  // the inherited x only on D, so its hierarchy resolves. A profile that binds
  // x on B too breaks it.
  const diamond = (more: object[] = []): SemanticModel => ({
    name: 'm',
    entities: [
      {name: 'A', abstract: true, dataSource: '', keys: [], fields: [{name: 'x', type: 'String'}]},
      {name: 'B', extends: ['A'], dataSource: '', keys: ['b'], fields: [{name: 'b', expression: 'b'}]},
      {name: 'D', extends: ['A'], dataSource: '', keys: ['d'],
       fields: [{name: 'd', expression: 'd'}, {name: 'x', expression: 'd_x'}]},
      {name: 'E', extends: ['B', 'D'], dataSource: '', keys: ['e'], fields: [{name: 'e', expression: 'e'}]},
      ...more,
    ],
    relationships: [],
  }) as any;
  // A profile's binding of one of the entities below: its key and its column
  // field, both named after the entity, and `more` fields.
  const ownBinding = (name: string, ...more: Field[]) =>
      keyed(name.toLowerCase())(name, BQ(name.toLowerCase()), ...more);
  const bindsXOnB = (more: object[] = []): ProfileSpec => ({
    name: 'prod',
    entities: [ownBinding('B', column('x', 'b_x')), ownBinding('D', column('x', 'd_x')),
               ...more] as any,
    relationships: [],
  });
  const conflict = expect.stringContaining(
      "profile 'prod': entity 'E' inherits field 'x' from 'B' and from 'D'");

  // Among them, what each field the profile binds reads.
  test('and its other rules still run', () => {
    expect(validateProfileCompleteness(diamond(), bindsXOnB())).toEqual([
      conflict, "profile 'prod': entity 'E' has no source in this profile",
    ]);
    const model = diamond([
      {name: 'F', dataSource: '', keys: ['f'], fields: [{name: 'f', expression: 'f'}]},
    ]);
    const spec = bindsXOnB([
      {...ownBinding('E'), fields: [{name: 'e', expression: 'F.f'}]}, ownBinding('F'),
    ]);
    expect(validateProfileCompleteness(model, spec)).toEqual([
      conflict,
      "profile 'prod': field 'E.e' reads entity 'F'; a field expression " +
          'reads only its own entity',
    ]);
  });

  // On a broken hierarchy each entity is resolved with only its own
  // ancestors, so an entity outside the conflict keeps its inherited fields.
  // R restates the bound b with only its name, so it reads B's bindings of b
  // and x, and V leaves x unbound.
  test('and reads the inherited fields of each entity outside the conflict', () => {
    const model = diamond([
      {name: 'R', extends: ['B'], dataSource: '', keys: ['r'],
       fields: [{name: 'r', expression: 'r'}, {name: 'b'}]},
      {name: 'V', extends: ['A'], dataSource: '', keys: ['v'], fields: [{name: 'v', expression: 'v'}]},
    ]);
    const spec = bindsXOnB([ownBinding('E'), ownBinding('R'), ownBinding('V')]);
    expect(validateProfileCompleteness(model, spec)).toEqual([
      conflict,
      "profile 'prod': field 'V.x' has no binding in the model file; bind it " +
          "in 'fields' or leave it out in 'fields_exclude'",
      readsColumn('R.b', 'b', 'B'),
      readsColumn('R.x', 'b_x', 'B'),
    ]);
  });

  test('and warns about SQL it cannot read', () => {
    const model = diamond([
      {name: 'F', dataSource: '', keys: ['f'], fields: [{name: 'f', expression: 'LOWER(f'}]},
    ]);
    const spec = bindsXOnB(
        [ownBinding('E'), {name: 'F', source: BQ('f'), primaryKey: ['f']}]);
    const warnings: string[] = [];
    expect(validateProfileCompleteness(model, spec, warnings))
        .toEqual([conflict]);
    expect(warnings).toEqual([
      "profile 'prod': kcmd could not read the SQL of field 'F.f', so the " +
          'fields it reads were not checked',
    ]);
    // Push warns about the model file's SQL in its own check of the model
    // file, so this check leaves that warning out.
    const leftOut: string[] = [];
    validateProfileCompleteness(
        model, spec, leftOut, {ownSqlOnly: {dialect: 'BIGQUERY'}});
    expect(leftOut).toEqual([]);
  });

  // E inherits x from both A and B, so the model file's hierarchy does not
  // resolve, and what E inherits is not known. E inherits a from A.
  const unknownAncestry = (eFields: object[]): SemanticModel => ({
    name: 'm',
    entities: [
      {name: 'A', dataSource: '', keys: ['a'],
       fields: [{name: 'a', expression: 'a'}, {name: 'x', expression: 'ax'}]},
      {name: 'B', dataSource: '', keys: ['b'],
       fields: [{name: 'b', expression: 'b'}, {name: 'x', expression: 'bx'}]},
      {name: 'E', extends: ['A', 'B'], dataSource: '', keys: ['e'],
       fields: [{name: 'e', expression: 'e'}, ...eFields]},
    ],
    relationships: [],
  }) as any;
  const bindsAll = (eFields?: object[]): ProfileSpec => ({
    name: 'prod',
    entities: [
      ownBinding('A', column('x', 'ax')), ownBinding('B', column('x', 'bx')),
      {...ownBinding('E'), ...(eFields ? {fields: eFields} : {})},
    ],
    relationships: [],
  }) as any;

  test('does not call a field unknown on an entity whose own ancestors do not resolve', () => {
    const spec = bindsAll([{name: 'e', expression: 'UPPER(E.a)'}]);
    expect(validateProfileCompleteness(unknownAncestry([]), spec)).toEqual([]);
  });

  // Restating an inherited field by its name alone is not a binding, and push
  // reports that line once the hierarchy resolves. E.a still reads A's
  // binding, which reads a column.
  test('does not call unbound a restated inherited field on such an entity', () => {
    expect(validateProfileCompleteness(
               unknownAncestry([{name: 'a'}]), bindsAll()))
        .toEqual([]);
  });

  // A binding is a per-table fact, so an exclusion applies to the entity that
  // names it.
  test('an applied exclusion leaves the field off that entity only', () => {
    const model: SemanticModel = {
      name: 'm',
      entities: [
        {name: 'customer', dataSource: 'p.d.c', keys: ['id'],
         fields: [{name: 'id', expression: 'id'}, {name: 'email', expression: 'email', type: 'String'}]},
        {name: 'vip', extends: ['customer'], dataSource: 'p.d.v', keys: ['id'], fields: []},
      ],
      relationships: [],
    } as any;
    const marked = applyProfile(model, {
      name: 'p',
      entities: [{name: 'customer', fieldsExclude: ['email']}],
      relationships: [],
    });
    const resolved = resolveInheritance(marked).model.entities!;
    expect(resolved.find(e => e.name === 'customer')!.fields.map(f => f.name)).toEqual(['id']);
    const vipEmail = resolved.find(e => e.name === 'vip')!.fields.find(f => f.name === 'email')!;
    expect(vipEmail.type).toBe('String');
  });

  test('pruning drops a metric that reads an inherited unbound field, and keeps an ancestor\'s definition', () => {
    const model: SemanticModel = {
      name: 'm',
      entities: [
        {name: 'B', dataSource: 'p.d.b', keys: ['id'],
         fields: [{name: 'id', expression: 'id'}, {name: 'x', type: 'Decimal', description: 'the x'}]},
        {name: 'C', extends: ['B'], dataSource: 'p.d.c', keys: ['id'], fields: []},
        {name: 'D', extends: ['B'], dataSource: 'p.d.d', keys: ['id'], fields: [{name: 'x', expression: 'd_x'}]},
      ],
      relationships: [],
      metrics: [
        {name: 'c_total', entity: 'C', expression: 'SUM(C.x)'},
        {name: 'd_total', entity: 'D', expression: 'SUM(D.x)'},
      ],
    } as any;
    const {model: pruned, report} = pruneUnavailable(model, 'prod');
    expect(report.droppedMetrics.map(m => m.name)).toEqual(['c_total']);
    expect(report.unboundFields).toContain('C.x');
    const resolved = resolveInheritance(pruned).model.entities!;
    const dx = resolved.find(e => e.name === 'D')!.fields.find(f => f.name === 'x')!;
    expect(dx).toMatchObject({expression: 'd_x', type: 'Decimal', description: 'the x'});
    expect(resolved.find(e => e.name === 'B')!.fields.map(f => f.name)).toEqual(['id']);
  });

  test('an inherited computed field depending on a field the subtype excludes must go too', () => {
    const model: SemanticModel = {
      name: 'm',
      entities: [
        {name: 'customer', dataSource: 'p.d.c', keys: ['id'], fields: [
          {name: 'id', expression: 'id'}, {name: 'gross', expression: 'gross'},
          {name: 'discount', expression: 'discount'},
          {name: 'net', expression: 'customer.gross - customer.discount'},
        ]},
        {name: 'vip', extends: ['customer'], dataSource: 'p.d.v', keys: ['id'], fields: []},
      ],
      relationships: [],
    } as any;
    // net reads only fields, so the profile need not restate it.
    const errors = validateProfileCompleteness(model, {
      name: 'prod',
      entities: [keyedById('customer', BQ('c'), column('gross'), column('discount')),
                 {...keyedById('vip', BQ('v'), column('gross')), fieldsExclude: ['discount']}],
      relationships: [],
    });
    expect(errors).toEqual([
      "profile 'prod': field 'vip.net' depends on 'vip.discount', which this profile " +
          "excludes; add 'net' to the 'fields_exclude' of entity 'vip', or rebind it",
    ]);
    // The name the message gives, in the list it names, clears it.
    expect(validateProfileCompleteness(model, {
      name: 'prod',
      entities: [keyedById('customer', BQ('c'), column('gross'), column('discount')),
                 {...keyedById('vip', BQ('v'), column('gross')), fieldsExclude: ['discount', 'net']}],
      relationships: [],
    })).toEqual([]);
    // A field the profile binds in 'fields' moves from there.
    expect(validateProfileCompleteness(model, {
      name: 'prod',
      entities: [keyedById('customer', BQ('c'), column('gross'), column('discount')),
                 {...keyedById('vip', BQ('v'), column('gross'), column('net', 'vip.gross - vip.discount')),
                  fieldsExclude: ['discount']}],
      relationships: [],
    })).toEqual([
      "profile 'prod': field 'vip.net' depends on 'vip.discount', which this profile " +
          "excludes; move 'net' from 'fields' to the 'fields_exclude' of entity 'vip', or " +
          'rebind it',
    ]);
  });

  // leaf extends root directly and through mid. Inheritance gives leaf the
  // binding of the ancestor with the most ancestors, mid, though root is
  // nearer by breadth. The check reads that binding.
  describe('an inherited field reads the binding inheritance keeps', () => {
    const model = (rootB: string, midB: string): SemanticModel => ({
      name: 'm',
      entities: [
        {name: 'root', dataSource: 'p.d.r', keys: ['r_id'], fields: [
          {name: 'r_id', expression: 'r_id'}, {name: 'a', expression: 'col_a'},
          {name: 'b', expression: rootB},
        ]},
        {name: 'mid', extends: ['root'], dataSource: 'p.d.m', keys: ['m_id'],
         fields: [{name: 'm_id', expression: 'm_id'}, {name: 'b', expression: midB}]},
        {name: 'leaf', extends: ['root', 'mid'], dataSource: 'p.d.l',
         keys: ['l_id'], fields: [{name: 'l_id', expression: 'l_id'}]},
      ],
      relationships: [],
    } as any);
    // The profile restates each field that reads a column. Each binding of b
    // reads only fields, so leaf may inherit it.
    const prod: ProfileSpec = {
      name: 'prod',
      entities: [
        keyed('r_id')('root', BQ('r'), column('a', 'col_a')),
        keyed('m_id')('mid', BQ('m'), column('r_id'), column('a', 'col_a')),
        {...keyed('l_id')('leaf', BQ('l'), column('r_id'), column('m_id')), fieldsExclude: ['a']},
      ],
      relationships: [],
    };

    test('and reports a dependency only that binding has', () => {
      expect(validateProfileCompleteness(model('root.r_id + 1', 'mid.a + 1'), prod))
          .toEqual([
            "profile 'prod': field 'leaf.b' depends on 'leaf.a', which this " +
                "profile excludes; add 'b' to the 'fields_exclude' of entity 'leaf', or " +
                'rebind it',
          ]);
    });

    test('and does not report one only a nearer ancestor\'s binding has', () => {
      expect(validateProfileCompleteness(model('root.a + 1', 'mid.r_id + 1'), prod))
          .toEqual([]);
    });

    // Pruning reads the same binding. D inherits shout from X, whose
    // binding reads email, which D leaves unbound.
    test('and pruning drops a field whose kept binding reads an unbound one', () => {
      const diamond: SemanticModel = {
        name: 'm',
        entities: [
          {name: 'A', dataSource: 'p.d.a', keys: ['id'], fields: [
            {name: 'id', expression: 'id'}, {name: 'p'},
            {name: 'shout', expression: 'UPPER(A.p)'},
          ]},
          {name: 'X', extends: ['A'], dataSource: 'p.d.x', keys: ['id'], fields: [
            {name: 'email'}, {name: 'shout', expression: 'UPPER(X.email)'},
          ]},
          {name: 'D', extends: ['A', 'X'], dataSource: 'p.d.d', keys: ['id'],
           fields: [{name: 'p', expression: 'p'}]},
        ],
        relationships: [],
      } as any;
      const {report} = pruneUnavailable(diamond, 'prod');
      expect(report.droppedFields).toContainEqual(
          {name: 'D.shout', reason: 'reads D.email, which is unavailable'});
    });

    // Here X binds email, and A leaves p unbound. D inherits shout from X,
    // whose binding reads only email, so pruning keeps it.
    test('and pruning keeps a field whose kept binding reads only bound ones', () => {
      const diamond: SemanticModel = {
        name: 'm',
        entities: [
          {name: 'A', dataSource: 'p.d.a', keys: ['id'], fields: [
            {name: 'id', expression: 'id'}, {name: 'p'},
            {name: 'shout', expression: 'UPPER(A.p)'},
          ]},
          {name: 'X', extends: ['A'], dataSource: 'p.d.x', keys: ['id'], fields: [
            {name: 'email', expression: 'email'},
            {name: 'shout', expression: 'UPPER(X.email)'},
          ]},
          {name: 'D', extends: ['A', 'X'], dataSource: 'p.d.d', keys: ['id'],
           fields: []},
        ],
        relationships: [],
      } as any;
      const {report} = pruneUnavailable(diamond, 'prod');
      expect(report.droppedFields.map(f => f.name)).not.toContain('D.shout');
      expect(report.droppedFields.map(f => f.name)).toContain('A.shout');
    });
  });
});


describe('profile completeness: dialects and struct paths', () => {
  const BQ = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
  const SP_DB = 'spanner.googleapis.com/projects/p/instances/i/databases/db';
  const SP = (t: string) => `${SP_DB}/tables/${t}`;
  // The IR keeps a Spanner table as its resource URI.
  const SP_DATA = (t: string) => `//${SP(t)}`;
  // The dialect push reads for database db.
  const READ = {sourceDialects: new Map([[SP_DB, 'SPANNER']])};
  const shop = (amount: object): SemanticModel => ({
    name: 'shop',
    entities: [{
      name: 'orders', dataSource: BQ('orders'), keys: ['id'],
      fields: [{name: 'id', expression: 'id'}, {name: 'amount', ...amount}],
    }],
    relationships: [], metrics: [],
  } as any);
  // amount reads only a field, so a profile need not restate it.
  const bqOnly = () => shop({
    expression: 'SAFE_CAST(orders.id AS NUMERIC)',
    dialects: [{dialect: 'BIGQUERY', expression: 'SAFE_CAST(orders.id AS NUMERIC)'}],
  });
  const atSource = (source: string): ProfileSpec =>
      ({name: 'p', entities: [keyedById('orders', source)], relationships: []});

  // A profile restates a field whose text for the profile's dialect reads a
  // column. amount reads amt in BigQuery and the text given in Spanner and
  // AlloyDB.
  const AD = 'alloydb.googleapis.com/projects/p/locations/l/clusters/c/databases/db/schemas/public/tables/orders';
  test.each([
    ['Spanner', "'0'", SP('orders'), undefined],
    ['AlloyDB', "'0'", AD, undefined],
    ['Spanner', 'amt_sp', SP('orders'), 'amt_sp'],
    ['BigQuery', "'0'", BQ('orders'), 'amt'],
  ])('a %s profile judges the column rule by its own text, here %s', (_, text, source, column) => {
    const amount = shop({expression: 'amt', dialects: [
      {dialect: 'BIGQUERY', expression: 'amt'}, {dialect: 'SPANNER', expression: text},
      {dialect: 'ALLOYDB', expression: text}]});
    expect(validateProfileCompleteness(amount, atSource(source), [], READ)).toEqual(
        column ? [`profile 'p': field 'orders.amount' reads column '${column}' through ` +
                  "its model file expression; bind it in 'fields' for this profile, or " +
                  "leave it out in 'fields_exclude'"] : []);
  });

  // With no single dialect known, as for an entity the profile gives no
  // source, an ANSI_SQL text gives only the columns BigQuery reads in it too,
  // so a keyword or a double-quoted string reads no column.
  test.each(['DATE_TRUNC(orders.id, MONTH)', 'CONCAT("x", orders.id)'])(
      'with no dialect known, %s reads no column', text => {
        expect(validateProfileCompleteness(
                   shop({expression: text, dialects: [{dialect: 'ANSI_SQL', expression: text}]}),
                   atSource(undefined as any), [], READ))
            .toEqual(["profile 'p': entity 'orders' has no source in this profile"]);
      });

  // On Spanner tables whose dialect no lookup read, an ANSI_SQL text holds a
  // query only when it holds one in both dialects the tables may have, with
  // readWithoutDialect or without. Spanner's GoogleSQL reads the second text
  // as a string.
  test.each([['(SELECT 1)', true], ["'''a' || (SELECT 1) || 'b'''", false]])(
      'with no dialect known, the ANSI_SQL binding %s holds a query: %p', (expression, holds) => {
        const amount = {name: 'amount', dialects: [{dialect: 'ANSI_SQL' as const, expression}]};
        for (const opts of [{}, {readWithoutDialect: true}]) {
          expect(validateProfileCompleteness(
                     shop({expression: 'amt'}),
                     {name: 'p', entities: [keyedById('orders', SP('orders'), amount)], relationships: []},
                     [], opts))
              .toEqual(!holds ? [] : [
                "profile 'p': field 'orders.amount': its 'ANSI_SQL' SQL holds a query; a field " +
                    'expression is a scalar expression over its own entity, so it may not hold a ' +
                    'subquery or a CTE']);
        }
      });

  // A Cloud SQL table written as its resource name takes the dialect its
  // catalog entry's type names, which a command looks up before it loads.
  // Without a lookup the source implies no dialect, so every text counts.
  test('a Cloud SQL resource name takes the dialect its catalog entry gave, and none without one', () => {
    const CS = 'cloudsql.googleapis.com/projects/p/locations/l/instances/ms/' +
        'databases/shop/schemas/sales/tables/orders';
    const sqlServer = {sourceDialects: new Map([[CS, 'SQLSERVER']])};
    expect(validateProfileCompleteness(bqOnly(), atSource(CS))).toEqual([]);
    expect(validateProfileCompleteness(bqOnly(), atSource(CS), [], {sourceDialects: sqlServer.sourceDialects})
               .join('\n'))
        .toContain("field 'orders.amount' has no expression for SQLSERVER or ANSI_SQL");
    // The dialects are per table: another table's does not count.
    const other = {sourceDialects: new Map([[CS.replace('/ms/', '/other/'), 'SQLSERVER']])};
    expect(validateProfileCompleteness(bqOnly(), atSource(CS), [], {sourceDialects: other.sourceDialects})).toEqual([]);
  });

  test('the loader and a profile record the looked-up dialect on the entity', () => {
    const CS = 'cloudsql.googleapis.com/projects/p/locations/l/instances/my/' +
        'databases/shop/tables/orders';
    const doc = (source: string) => ({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'shop',
        entities: [{name: 'orders', source, primary_key: ['id'], fields: [{name: 'id', expression: 'id'}]}],
      }],
    });
    const opts = {sourceDialects: new Map([[CS, 'MYSQL']])};
    const [model] = fromDocument(doc(CS), opts).models;
    expect(model.entities[0].sourceDialect).toBe('MYSQL');
    expect(sourcesDialect(model)).toBe('MYSQL');
    // Without the lookup, nothing is recorded and the dialect is unknown.
    const [unread] = fromDocument(doc(CS)).models;
    expect(unread.entities[0].sourceDialect).toBeUndefined();
    expect(sourcesDialect(unread)).toBeNull();
    // A profile that rebinds the entity elsewhere drops the recorded dialect.
    const rebound = applyProfile(model, {
      name: 'bq', entities: [{name: 'orders', source: BQ('orders')}], relationships: [],
    }, {load: opts});
    expect(rebound.entities[0].sourceDialect).toBeUndefined();
    expect(sourcesDialect(rebound)).toBe('BIGQUERY');
    // The recorded dialect is never written back into a model file.
    expect(serializeModel(model).yaml).not.toContain('MYSQL');
    expect(serializeModel(model).yaml).not.toContain('sourceDialect');
  });

  // Every bound field has a text its profile's database can run.
  test('a bound field needs an expression for the profile\'s dialect or ANSI_SQL', () => {
    expect(validateProfileCompleteness(bqOnly(), atSource(SP('Orders')), [], READ).join('\n'))
        .toContain("field 'orders.amount' has no expression for SPANNER or ANSI_SQL");
    expect(validateProfileCompleteness(bqOnly(), atSource(BQ('orders_prod')))).toEqual([]);
    const ansi = shop(
        {expression: 'orders.id', dialects: [{dialect: 'ANSI_SQL', expression: 'orders.id'}]});
    expect(validateProfileCompleteness(ansi, atSource(SP('Orders')), [], READ)).toEqual([]);
    // Without a lookup, a Spanner table is not judged.
    expect(validateProfileCompleteness(bqOnly(), atSource(SP('Orders')))).toEqual([]);
  });

  test('a field the profile rebinds needs a text for the profile\'s dialect too', () => {
    const rebound = (source: string, expression: string) => loadProfileFile(
        `name: p\nentities:\n  - name: orders\n    source: ${source}\n` +
            `    primary_key: [id]\n    fields:\n      - {name: id, expression: id}\n` +
            `      - name: amount\n        expression: ${expression}\n`,
        'p');
    expect(validateProfileCompleteness(
               bqOnly(),
               rebound(BQ('orders_prod'), '{dialects: [{dialect: SPANNER, expression: amt}]}'))
               .join('\n'))
        .toContain("field 'orders.amount' has no expression for BIGQUERY or ANSI_SQL");
    // The short form matches every engine.
    expect(validateProfileCompleteness(bqOnly(), rebound(SP('Orders'), 'Amount'))).toEqual([]);
  });

  // A source with whitespace around it, and an empty source, are each
  // reported once, and not again by the one-database rule.
  test('a padded source and an empty one are each reported once', () => {
    const model: SemanticModel = {
      name: 'shop',
      entities: [
        {name: 'orders', dataSource: BQ('orders'), keys: ['id'],
         fields: [{name: 'id', expression: 'id'}]},
        {name: 'items', dataSource: BQ('items'), keys: ['id'],
         fields: [{name: 'id', expression: 'id'}]},
      ],
      relationships: [], metrics: [],
    } as any;
    const spec = (source: string): ProfileSpec => ({
      name: 'p',
      entities: [keyedById('orders', source), keyedById('items', BQ('items'))],
      relationships: [],
    });
    expect(validateProfileCompleteness(model, spec(` ${SP('Orders')} `))).toEqual([
      `profile 'p': entity 'orders': source ' ${SP('Orders')} ' begins or ends with ` +
      'whitespace; remove it.']);
    const empty = validateProfileCompleteness(model, spec(''));
    expect(empty.filter(e => e.includes("'orders'") || e.includes("source ''")))
        .toHaveLength(1);
  });

  // The completeness check reads the text the graph generators will emit for
  // the profile's engine: the entry for its dialect, else the ANSI_SQL entry.
  test('the completeness check reads the ANSI_SQL text when no entry matches', () => {
    const model = loadModels(`version: "0.2.0.dev0/google"
semantic_model:
  - name: shop
    entities:
      - name: orders
        source: "${BQ('orders')}"
        primary_key: [id]
        fields:
          - {name: id, expression: id}
          - {name: gross, expression: g}
          - {name: tax, expression: t}
          - {name: net, expression: "orders.gross - orders.tax"}
    metrics:
      - {name: total_tax, entity: orders, expression: SUM(orders.tax)}
`).models[0];
    const errors = validateProfileCompleteness(model, {
      name: 'p',
      entities: [{name: 'orders', source: BQ('orders_p'), fieldsExclude: ['tax']}],
      relationships: [],
    }).join('\n');
    expect(errors).toContain("field 'orders.net' depends on 'orders.tax'");
    expect(errors).toContain("metric 'total_tax' reaches 'orders.tax'");
  });

  // A reference names an entity and its field in any letter case, so an
  // excluded or unbound field named so is found.
  test('the completeness check and pruning read a reference in any letter case', () => {
    const model = loadModels(`version: "0.2.0.dev0/google"
semantic_model:
  - name: shop
    entities:
      - name: orders
        source: "${BQ('orders')}"
        primary_key: [id]
        fields:
          - {name: id, expression: id}
          - {name: gross, expression: g}
          - {name: tax, expression: t}
          - {name: net, expression: "ORDERS.gross - Orders.TAX"}
    metrics:
      - {name: total_tax, expression: SUM(Orders.TAX)}
`).models[0];
    const errors = validateProfileCompleteness(model, {
      name: 'p',
      entities: [{name: 'orders', source: BQ('orders_p'), fieldsExclude: ['tax']}],
      relationships: [],
    }).join('\n');
    expect(errors).toContain("field 'orders.net' depends on 'orders.tax'");
    expect(errors).toContain("metric 'total_tax' reaches 'orders.tax'");
    model.entities[0].fields[2] = {name: 'tax'};
    const {report} = pruneUnavailable(model, 'default');
    expect(report.droppedFields).toEqual(
        [{name: 'orders.net', reason: 'reads orders.tax, which is unavailable'}]);
    expect(report.droppedMetrics).toEqual([
      {name: 'total_tax', reason: 'field orders.tax is unbound', field: 'orders.tax'},
    ]);
  });

  // An entry of fields_exclude that names no declared field excludes nothing,
  // so a reference that names no declared field reaches no entry.
  test('an entry that names no declared field excludes nothing', () => {
    const model = loadModels(`version: "0.2.0.dev0/google"
semantic_model:
  - name: shop
    entities:
      - name: orders
        source: "${BQ('orders')}"
        primary_key: [id]
        fields:
          - {name: id, expression: id}
          - {name: tax, expression: t}
          - {name: net, expression: "orders.bogus + 1"}
    metrics: [{name: total_tax, entity: orders, expression: "SUM(orders.\`TAX\`)"}]
`).models[0];
    const errors = validateProfileCompleteness(model, {
      name: 'p',
      entities: [{name: 'orders', source: BQ('orders_p'), fieldsExclude: ['bogus', 'TAX']}],
      relationships: [],
    }).join('\n');
    expect(errors).toContain("field 'orders.bogus' in 'fields_exclude' is not in the logical model");
    expect(errors).not.toMatch(/depends on|reaches/);
    model.entities[0].excludedFields = ['bogus', 'TAX'];
    const {report} = pruneUnavailable(model, 'default');
    expect([...report.droppedFields, ...report.droppedMetrics, ...report.excludedFields])
        .toEqual([]);
  });

  // Whether an entry names a field is decided the same way for an entity whose
  // own hierarchy does not resolve: d inherits z from both b and c.
  test('an entry that names an inherited field of an unresolved entity excludes it', () => {
    const model = loadModels(`version: "0.2.0.dev0/google"
semantic_model:
  - name: shop
    entities:
      - {name: b, abstract: true, fields: [{name: x}, {name: z}]}
      - {name: c, abstract: true, fields: [{name: z}]}
      - name: d
        extends: [b, c]
        source: "${BQ('d')}"
        primary_key: [id]
        fields: [{name: id, expression: id}, {name: y, expression: "d.x + 1"}]
    metrics: [{name: m_x, entity: d, expression: "SUM(d.x)"}]
`).models[0];
    const errors = validateProfileCompleteness(model, {
      name: 'p', entities: [{name: 'd', source: BQ('d_p'), fieldsExclude: ['x']}],
      relationships: [],
    });
    expect(errors).toContain(
        "profile 'p': field 'd.y' depends on 'd.x', which this profile excludes; add 'y' " +
        "to the 'fields_exclude' of entity 'd', or rebind it");
    expect(errors).toContain(
        "profile 'p': metric 'm_x' reaches 'd.x', which this profile excludes; add 'm_x' " +
        "to 'metrics_exclude'");
  });

  // A reference names a declared field only, and an entry of fields_exclude
  // is compared with that field's name exactly. A bare name reads a field of
  // the metric's entity in any case. [the metric, the entry, whether the
  // completeness check and pruning find the metric reaching the field]
  test.each([
    ['{name: total_tax, expression: SUM(orders.tax)}', 'TAX', false],
    ['{name: total_tax, entity: orders, expression: SUM(TAX)}', 'tax', true],
  ])('metric %s with %s excluded', (metric, entry, reaches) => {
    const model = loadModels(`version: "0.2.0.dev0/google"
semantic_model:
  - name: shop
    entities:
      - name: orders
        source: "${BQ('orders')}"
        primary_key: [id]
        fields: [{name: id, expression: id}, {name: tax, expression: t}]
    metrics: [${metric}]
`).models[0];
    const errors = validateProfileCompleteness(model, {
      name: 'p',
      entities: [{name: 'orders', source: BQ('orders_p'), fieldsExclude: [entry]}],
      relationships: [],
    }).join('\n');
    expect(errors.includes("metric 'total_tax' reaches")).toBe(reaches);
    model.entities[0].excludedFields = [entry];
    expect(pruneUnavailable(model, 'default').report.droppedMetrics.length)
        .toBe(reaches ? 1 : 0);
  });

  // For a binding with no dialect list, the text is the imported one when its
  // dialect is the profile's, as expressionForDialect selects it for the
  // generators.
  test('a binding with no dialect list is judged by the text for its engine', () => {
    const model: SemanticModel = {
      name: 'shop',
      entities: [{name: 'orders', dataSource: SP_DATA('Orders'), keys: ['id'],
                  fields: [{name: 'id', expression: 'id'},
                           {name: 'a', expression: 'a'},
                           {name: 'b', expression: 'b'},
                           {name: 'x'}]}],
      relationships: [], metrics: [],
    } as any;
    const excluding = (field: string) => validateProfileCompleteness(model, {
      name: 'p',
      entities: [{
        name: 'orders', source: SP('Orders'), fieldsExclude: [field],
        fields: [{name: 'x', expression: 'orders.b',
                  importedExpression: 'orders.a', importedDialect: 'SPANNER'}],
      }],
      relationships: [],
    }, [], READ).join('\n');
    expect(excluding('a')).toContain("field 'orders.x' depends on 'orders.a'");
    expect(excluding('b')).not.toContain("field 'orders.x'");
  });

  // A source written as a GCP resource name counts as its database for the
  // one-database rule. A Spanner table takes the dialect its database's lookup
  // gave, and has none without one.
  test('a source written as a resource name implies its dialect and database', () => {
    const orders = {name: 'orders', dataSource: SP_DATA('Orders'),
                    authoredSource: SP('Orders'), keys: [], fields: []};
    expect(sourcesDialect({entities: [orders]} as any)).toBeNull();
    expect(sourcesDialect({entities: [{...orders, sourceDialect: 'POSTGRES'}]} as any))
        .toBe('POSTGRES');
    expect(validateProfileCompleteness(bqOnly(), atSource(BQ('orders_prod'))))
        .toEqual([]);

    const model: SemanticModel = {
      name: 'shop',
      entities: [
        {name: 'orders', dataSource: SP_DATA('Orders'), keys: ['id'],
         fields: [{name: 'id', expression: 'id'}]},
        {name: 'items', dataSource: SP_DATA('Items'), keys: ['id'],
         fields: [{name: 'id', expression: 'id'}]},
      ],
      relationships: [], metrics: [],
    } as any;
    const spec = (orders: string, items: string): ProfileSpec => ({
      name: 'p',
      entities: [{name: 'orders', source: orders}, {name: 'items', source: items}],
      relationships: [],
    });
    expect(validateProfileCompleteness(model, spec(SP('Orders'), SP('Items'))).join('\n'))
        .not.toContain('more than one database');
    expect(validateProfileCompleteness(
               model, spec(SP('Orders'), BQ('items'))).join('\n'))
        .toContain('more than one database');
  });

  // A profile's rebinding is read as the model file's source is: a GCP
  // resource name keeps the form written in `authoredSource`, which push
  // stores and pull returns, and gets the IR's `dataSource`.
  test('a profile rebinds a source written as a resource name', () => {
    const doc = {name: 'shop.yaml', text: `version: "0.2.0.dev0/google"
semantic_model:
  - name: shop
    entities:
      - name: orders
        primary_key: [id]
        fields:
          - {name: id, expression: id}
`};
    for (const [name, dataSource] of [
           [SP('Orders'), SP_DATA('Orders')], [BQ('orders'), 'p.d.orders']]) {
      const rebound = (source: string) => {
        const res = profileForDocument(
            doc, [{name: 'p', text: `name: p\nentities:\n  - name: orders\n    source: "${source}"\n`}],
            'p');
        if (res.kind !== 'file') throw new Error(JSON.stringify(res));
        return res.model.entities![0];
      };
      expect(rebound(name).authoredSource).toBe(name);
      expect(rebound(name).dataSource).toBe(dataSource);
    }
  });

  // Two databases of one system imply that system's dialect.
  test('sources in two Spanner databases read the SPANNER text', () => {
    const SP2 = (db: string, t: string) =>
        `spanner.googleapis.com/projects/p/instances/i/databases/${db}/tables/${t}`;
    const model: SemanticModel = {
      name: 'shop',
      entities: [
        {name: 'orders', dataSource: `//${SP2('db1', 'Orders')}`,
         authoredSource: SP2('db1', 'Orders'), sourceDialect: 'SPANNER', keys: ['id'],
         fields: [
           {name: 'id', expression: 'id'},
           {name: 'gross', expression: 'g'},
           {name: 'tax'},
           {name: 'net', expression: 'orders.gross',
            dialects: [{dialect: 'SPANNER', expression: 'orders.gross'},
                       {dialect: 'POSTGRES', expression: 'orders.gross - orders.tax'}]},
         ]},
        {name: 'items', dataSource: `//${SP2('db2', 'Items')}`,
         authoredSource: SP2('db2', 'Items'), sourceDialect: 'SPANNER', keys: ['id'],
         fields: [{name: 'id', expression: 'id'}]},
      ],
      relationships: [], metrics: [],
    } as any;
    expect(pruneUnavailable(model, 'default').report.droppedFields).toEqual([]);
  });

  // The dialect comes from the profile's own sources, so leaving an entity's
  // source out does not hide a dialect error.
  test('a missing source does not hide a dialect error', () => {
    const model: SemanticModel = {
      name: 'shop',
      entities: [
        {name: 'customer', dataSource: BQ('customer'), keys: ['id'],
         fields: [{name: 'id', expression: 'c_id',
                   dialects: [{dialect: 'BIGQUERY', expression: 'c_id'}]}]},
        {name: 'orders', dataSource: BQ('orders'), keys: ['id'],
         fields: [{name: 'id', expression: 'o_id'}]},
      ],
      relationships: [], metrics: [],
    } as any;
    const errors = validateProfileCompleteness(model, {
      name: 'p', entities: [{name: 'customer', source: SP('Customer')}],
      relationships: [],
    }, [], READ).join('\n');
    expect(errors).toContain("entity 'orders' has no source in this profile");
    expect(errors).toContain(
        "field 'customer.id' has no expression for SPANNER or ANSI_SQL");
  });

  // A three-part dotted `dataSource` names BigQuery, so pruning reads the
  // BIGQUERY text.
  test('a three-part dataSource reads the BIGQUERY text', () => {
    const model: SemanticModel = {
      name: 'shop',
      entities: [{
        name: 'orders', dataSource: 'acme.sales.orders',
        keys: ['id'],
        fields: [
          {name: 'id', expression: 'id'},
          {name: 'gross', expression: 'g'},
          {name: 'tax'},
          {name: 'net', expression: 'orders.gross',
           dialects: [{dialect: 'BIGQUERY', expression: 'orders.gross'},
                      {dialect: 'SPANNER', expression: 'orders.tax'}]},
        ],
      }],
      relationships: [], metrics: [],
    } as any;
    expect(pruneUnavailable(model, 'default').report.droppedFields).toEqual([]);
  });

  // A value the loader's readers reject is a message, not a crash, in the
  // consistency check too.
  test('the consistency check reports a rejected source without throwing', () => {
    const model: SemanticModel = {
      name: 'shop',
      entities: [{name: 'orders', dataSource: BQ('orders'), keys: ['id'],
                  fields: [{name: 'id', expression: 'id'}]}],
      relationships: [], metrics: [],
    } as any;
    expect(() => validateProfileConsistency(model, [
      {name: 'p', entities: [{name: 'orders', source: 'prod.orders'}], relationships: []},
    ])).not.toThrow();
  });

  // The completeness check reports every name apply would reject, with the
  // same words: an unknown action, and a `sql` executor in the model.
  test('the completeness check rejects what apply rejects, in its words', () => {
    const model: SemanticModel = {
      name: 'shop',
      entities: [{name: 'orders', dataSource: BQ('orders'), keys: ['id'],
                  fields: [{name: 'id', expression: 'id'}]}],
      relationships: [], metrics: [],
      actions: [{name: 'Close', executor: {kind: 'sql', sql: {statements: ['UPDATE x SET y = 1']}}}],
    } as any;
    const profile: ProfileSpec = {
      name: 'p', entities: [{name: 'orders', source: BQ('orders_p')}],
      relationships: [], metricsExclude: ['nope'],
      actions: [{name: 'Ghost'}],
    };
    const errors = validateProfileCompleteness(model, profile);
    let applied = '';
    try { applyProfile(model, profile); } catch (err: any) { applied = err.message; }
    expect(errors).toContain(applied);
    expect(applied).toContain("declares a 'sql' executor");
    expect(errors.join('\n')).toContain("action 'Ghost' is not in the logical model");
    expect(errors.join('\n'))
        .toContain("metric 'nope' in 'metrics_exclude' is not in the logical model");
  });

  // A profile held in memory whose expression the reader rejects gets that
  // error alone, not a second one saying the field is unbound.
  test('a rejected expression in memory is reported once', () => {
    const model: SemanticModel = {
      name: 'shop',
      entities: [{name: 'orders', dataSource: BQ('orders'), keys: ['id'],
                  fields: [{name: 'id', expression: 'id'}, {name: 'amount'}]}],
      relationships: [], metrics: [],
    } as any;
    const errors = validateProfileCompleteness(model, {
      name: 'p', relationships: [],
      entities: [{name: 'orders', source: BQ('orders_p'), fields: [{
        name: 'amount', expression: 'a',
        dialects: [{dialect: 'BigQuery' as any, expression: 'a'}],
      }]}],
    });
    expect(errors.filter(e => e.includes("'amount'") || e.includes('orders.amount')))
        .toEqual([expect.stringContaining("Unknown dialect 'BigQuery'")]);
  });

  // Only a mistake the loader's readers report is a profile error. A bug,
  // here a source that is not even a string, surfaces as itself.
  test('an internal error is not reported as a profile error', () => {
    const model: SemanticModel = {
      name: 'shop',
      entities: [{name: 'orders', dataSource: BQ('orders'), keys: ['id'],
                  fields: [{name: 'id', expression: 'id'}]}],
      relationships: [], metrics: [],
    } as any;
    const broken: ProfileSpec = {
      name: 'p', entities: [{name: 'orders', source: 42 as any}],
      relationships: [],
    };
    expect(() => applyProfile(model, broken)).toThrow(TypeError);
    expect(() => validateProfileCompleteness(model, broken)).toThrow(TypeError);
  });

  // A profile held in memory names itself when the loader's reader rejects
  // its source, as a profile file does.
  test('applyProfile names the profile when a source is rejected', () => {
    const model: SemanticModel = {
      name: 'shop',
      entities: [{name: 'orders', dataSource: BQ('orders'), keys: ['id'],
                  fields: [{name: 'id', expression: 'id'}]}],
      relationships: [], metrics: [],
    } as any;
    expect(() => applyProfile(model, {
             name: 'p',
             entities: [{name: 'orders', source: 'prod.orders'}],
             relationships: [],
           }))
        .toThrow("profile 'p': entity 'orders': bare table name 'prod.orders'");
  });

  // Pruning reads only the SPANNER text when a field has one. Under a Spanner
  // profile an ANSI_SQL text is read as Spanner SQL, so a hex literal,
  // which generic SQL cannot read, still reads the field.
  test('pruning reads an ANSI_SQL text in the profile\'s dialect', () => {
    const hex = 'IF(orders.code = 0x1F, 1, 0)';
    const model: SemanticModel = {
      name: 'shop',
      entities: [{
        name: 'orders', dataSource: SP_DATA('Orders'), authoredSource: SP('Orders'),
        sourceDialect: 'SPANNER', keys: ['id'],
        fields: [
          {name: 'id', expression: 'id'},
          {name: 'code'},
          {name: 'flag', expression: hex,
           dialects: [{dialect: 'ANSI_SQL', expression: hex}]},
          {name: 'kept', expression: hex,
           dialects: [{dialect: 'SPANNER', expression: 'orders.id'},
                      {dialect: 'ANSI_SQL', expression: hex}]},
        ],
      }],
      relationships: [], metrics: [],
    } as any;
    const {report} = pruneUnavailable(model, 'default');
    expect(report.droppedFields.map(d => d.name)).toEqual(['orders.flag']);
  });

  // A metric is judged by the text its profile's dialect selects.
  test('a metric reads only the text its profile\'s dialect selects', () => {
    const model = (): SemanticModel => ({
      name: 'shop',
      entities: [{
        name: 'orders', dataSource: BQ('orders'), keys: ['id'],
        fields: [{name: 'id', expression: 'id'},
                 {name: 'amount', expression: 'amt'},
                 {name: 'tax', expression: 'tx'}],
      }],
      relationships: [],
      metrics: [{
        name: 'total', entity: 'orders',
        expression: 'SUM(orders.tax)',
        dialects: [{dialect: 'BIGQUERY', expression: 'SUM(orders.tax)'},
                   {dialect: 'SPANNER', expression: 'SUM(orders.amount)'}],
      }],
    } as any);
    const excludingTax = (source: string): ProfileSpec => ({
      name: 'p',
      entities: [{...keyedById('orders', source, column('amount', 'amt')), fieldsExclude: ['tax']}],
      relationships: [],
    });
    expect(validateProfileCompleteness(model(), excludingTax(SP('Orders')), [], READ))
        .toEqual([]);
    expect(validateProfileCompleteness(model(), excludingTax(BQ('orders_prod')))
               .join('\n'))
        .toContain("metric 'total'");
  });

  // A model file's field keeps every text the loader read, and the string form
  // is an ANSI_SQL text, which every engine runs.
  test('a model file field is judged by the texts the loader keeps', () => {
    const loaded = (amount: string) => loadModels(`version: "0.2.0.dev0/google"
semantic_model:
  - name: shop
    entities:
      - name: orders
        source: "${BQ('orders')}"
        primary_key: [id]
        fields:
          - {name: id, expression: id}
          - name: amount
            expression: ${amount}
`).models[0];
    expect(validateProfileCompleteness(
               loaded('{dialects: [{dialect: BIGQUERY, expression: orders.id}]}'),
               atSource(SP('Orders')), [], READ)
               .join('\n'))
        .toContain("field 'orders.amount' has no expression for SPANNER or ANSI_SQL");
    expect(validateProfileCompleteness(loaded('orders.id'), atSource(SP('Orders')), [], READ))
        .toEqual([]);
  });

  // Only `entity.field` names a field; a struct path does not.
  test('a struct path segment named like an entity reads no entity', () => {
    const model = {
      name: 'm',
      entities: [
        {name: 'orders', dataSource: BQ('o'), keys: ['id'],
         fields: [{name: 'id', expression: 'id'}, {name: 'cust'}]},
        {name: 'customer', dataSource: BQ('c'), keys: ['id'],
         fields: [{name: 'id', expression: 'id'}]},
      ],
      relationships: [], metrics: [],
    } as any;
    expect(validateProfileCompleteness(model, {
      name: 'p',
      entities: [
        keyedById('orders', BQ('o'), column('cust', 'details.customer.id')),
        keyedById('customer', BQ('c')),
      ],
      relationships: [],
    })).toEqual([]);
  });

  // A key is covered only when all its columns are in to_columns, so [a, a]
  // does not cover [a, b].
  test('a repeated join column covers no key', () => {
    const model = {
      name: 'm',
      entities: [
        {name: 'customer', dataSource: '', keys: ['a', 'b'], fields: []},
        {name: 'orders', dataSource: '', keys: ['o'], fields: []},
      ],
      relationships: [{
        name: 'placed_by',
        source: {entity: 'orders', columns: ['x', 'y']},
        destination: {entity: 'customer', columns: ['a', 'b']},
      }],
    } as any;
    expect(validateProfileConsistency(model, [{
      name: 'p', entities: [],
      relationships: [{name: 'placed_by', fromColumns: ['x', 'y'], toColumns: ['a', 'a']}],
    }]).map(e => e.problem).join('\n')).toContain(
        "profile 'p': relationship 'placed_by' joins on to_columns [\"a\",\"a\"], " +
        "which cover no primary or unique key of 'customer'");
  });

  test('pruning drops a metric the profile excludes, and names it excluded', () => {
    const model = shop({expression: 'amount'});
    model.metrics = [{name: 'revenue', expression: 'SUM(orders.amount)'}] as any;
    const marked = applyProfile(model, {
      name: 'ops',
      entities: [],
      relationships: [],
      metricsExclude: ['revenue'],
    });
    expect(marked.excludedMetrics).toEqual(['revenue']);
    expect(model.excludedMetrics).toBeUndefined();
    const {model: pruned, report} = pruneUnavailable(marked, 'ops');
    expect(pruned.metrics).toEqual([]);
    expect(report.droppedMetrics).toEqual([{name: 'revenue', reason: 'excluded'}]);
    // An excluded metric names no field, even when the field it reads is unbound.
    const unbound = {...marked, entities: shop({}).entities};
    expect(pruneUnavailable(unbound, 'ops').report.droppedMetrics)
        .toEqual([{name: 'revenue', reason: 'excluded'}]);
  });

  // Actions are out of preview scope and gain no new checks.
  test('a profile file may list an action twice', () => {
    expect(loadProfileFile('name: p\nactions:\n  - {name: Cancel}\n  - {name: Cancel}\n', 'p')
               .actions!.length)
        .toBe(2);
  });
});


describe('excluding a field a subtype redeclares', () => {
  // A redeclaration sets `expression` and nothing else, so
  // excluding the field drops the whole line rather than leave a bare name.
  test('drops the redeclaration line, and the subtype still inherits the field', () => {
    const logical = {
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'm',
        entities: [
          {name: 'customer', source: 'bigquery.googleapis.com/projects/p/datasets/d/tables/c', primary_key: ['id'],
           fields: [{name: 'id', expression: 'id'}, {name: 'name', expression: 'cust_name'}]},
          {name: 'vip', extends: ['customer'], source: 'bigquery.googleapis.com/projects/p/datasets/d/tables/v', primary_key: ['id'],
           fields: [{name: 'name', expression: 'vip_name'}]},
        ],
      }],
    };
    const [base] = fromDocument(logical, {bindingOptional: true}).models;
    const applied = applyProfileFile(
        base,
        yaml.stringify(
            {name: 'p', entities: [{name: 'vip', fields_exclude: ['name']}]},
            YAML_OPTIONS),
        'p');
    if ('error' in applied) throw new Error(applied.error);
    const vip = applied.model.entities[1];
    expect(vip.fields).toEqual([]);
    expect(vip.excludedFields).toEqual(['name']);
  });
});


// A relationship's to_columns must cover a key of its target in every binding,
// and a superset counts.
describe('a relationship joins on a key of its target', () => {
  const BQ = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
  const model = (customer: object, to: string[]) => ({
    name: 'm',
    entities: [
      {name: 'customer', dataSource: BQ('c'), keys: [], fields: [], ...customer},
      {name: 'orders', dataSource: BQ('o'), keys: ['o_id'], fields: []},
    ],
    relationships: [{
      name: 'placed_by',
      source: {entity: 'orders', columns: to.map(c => `o_${c}`)},
      destination: {entity: 'customer', columns: to},
    }],
  } as any);
  const prod = (to: string[], customer: object = {}): ProfileSpec => ({
    name: 'prod',
    entities: [{name: 'customer', source: BQ('c2'), ...customer}],
    relationships: [{name: 'placed_by', fromColumns: to.map(c => `o_${c}`), toColumns: to}],
  });

  test('a superset of a key covers it', () => {
    expect(validateProfileConsistency(
               model({keys: ['c_id']}, ['c_id']), [prod(['c_id', 'tenant'])]))
        .toEqual([]);
  });

  test('a target with no key cannot be joined to', () => {
    expect(validateProfileConsistency(model({}, ['id']), [prod(['id'])])
               .map(e => e.problem).join('\n'))
        .toContain("the model file joins on to_columns [\"id\"], which cover no " +
                   "primary or unique key of 'customer'");
  });

  // The primary key [tenant_id, id] contains the unique key [id]. The model
  // file joins on the unique key and prod on both keys.
  test('covering more keys in one binding than another is accepted', () => {
    expect(validateProfileConsistency(
               model({keys: ['tenant_id', 'id'], uniqueKeys: [['id']]}, ['id']),
               [prod(['tenant_id', 'id'])]))
        .toEqual([]);
  });
});


// A key or join column is a physical column, so it is compared as written and
// never read through a field of the same name, as the graph generators emit it.
describe('keys and join columns compare as written', () => {
  const BQ = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
  test('a key named like a field does not cover a join on the field\'s column', () => {
    const model = {
      name: 'm',
      entities: [
        {name: 'customer', dataSource: BQ('c'), keys: ['key'],
         fields: [{name: 'key', expression: 'c_key'}]},
        {name: 'orders', dataSource: BQ('o'), keys: ['o_id'], fields: []},
      ],
      relationships: [{
        name: 'placed_by',
        source: {entity: 'orders', columns: ['cust']},
        destination: {entity: 'customer', columns: ['c_key']},
      }],
    } as any;
    // prod binds the key field to another column and joins on that column,
    // without restating the primary key, which stays the column `key`.
    const prod: ProfileSpec = {
      name: 'prod',
      entities: [{name: 'customer', source: BQ('c2'),
                  fields: [{name: 'key', expression: 'c_custkey'}]}],
      relationships: [{name: 'placed_by', fromColumns: ['o_cust'], toColumns: ['c_custkey']}],
    };
    const errors = validateProfileConsistency(model, [prod])
                       .map(e => e.problem).join('\n');
    expect(errors).toContain(
        "the model file joins on to_columns [\"c_key\"], which cover no " +
        "primary or unique key of 'customer'");
    expect(errors).toContain(
        "profile 'prod': relationship 'placed_by' joins on to_columns " +
        "[\"c_custkey\"], which cover no primary or unique key of 'customer'");
    // Joining on the key's own column passes in both bindings.
    const onKey = {
      ...model,
      relationships: [{...model.relationships[0],
                       destination: {entity: 'customer', columns: ['key']}}],
    };
    expect(validateProfileConsistency(onKey, [{
      ...prod,
      relationships: [{name: 'placed_by', fromColumns: ['o_cust'], toColumns: ['key']}],
    }])).toEqual([]);
  });

  test('a relationship through a junction table is not checked', () => {
    const model = {
      name: 'm',
      entities: [
        {name: 'a', dataSource: BQ('a'), keys: ['id'], fields: []},
        {name: 'b', dataSource: BQ('b'), keys: ['id'], fields: []},
      ],
      relationships: [{
        name: 'a_b', association: {dataSource: BQ('ab')},
        source: {entity: 'a', columns: ['x']},
        destination: {entity: 'b', columns: ['not_a_key']},
      }],
    } as any;
    expect(validateProfileConsistency(model, [])).toEqual([]);
  });
});


describe('a profile applied to a model document', () => {
  const BQ = (t: string) => `bigquery.googleapis.com/projects/acme/datasets/raw/tables/${t}`;
  const DOC = {name: 'sales', text: `version: "0.2.0.dev0/google"
semantic_model:
  - name: sales
    entities:
      - name: party
        abstract: true
        fields:
          - {name: id}
      - name: orders
        source: "${BQ('orders')}"
        fields:
          - {name: id, expression: o_id}
          - {name: amount}
      - name: items
        primary_key: [id]
        fields:
          - {name: id, expression: i_id}
    metrics:
      - name: total
        entity: orders
        expression:
          dialects:
            - {dialect: SPANNER, expression: SUM(orders.amount)}
`};
  const FILE = `name: prod
entities:
  - name: orders
    source: "${BQ('orders_prod')}"
    primary_key: []
    fields:
      - {name: amount, expression: amt}
`;

  // A profile held in memory takes the same path as the same profile in a
  // file, so it gets the same model and warnings.
  test('a profile held in memory and its file give the same result', () => {
    const fromFile = profileForDocument(DOC, [{name: 'prod', text: FILE}], 'prod');
    const fromSpec = profileForDocument(
        DOC, [{name: 'prod', spec: loadProfileFile(FILE, 'prod')}], 'prod');
    expect(fromSpec).toEqual(fromFile);
    if (fromFile.kind !== 'file') throw new Error(JSON.stringify(fromFile));
  });

  // A profile file that binds a Cloud SQL table written as its resource name
  // records the dialect the command looked up, on the model it gives.
  test('a profile file applied to its document records a looked-up Cloud SQL dialect', () => {
    const CS = 'cloudsql.googleapis.com/projects/p/locations/l/instances/pg/' +
        'databases/shop/schemas/sales/tables/orders';
    const file = FILE.replace(`"${BQ('orders_prod')}"`, `"${CS}"`);
    const res = profileForDocument(DOC, [{name: 'prod', text: file}], 'prod', {
      sourceDialects: new Map([[CS, 'POSTGRES']]),
    });
    if (res.kind !== 'file') throw new Error(JSON.stringify(res));
    expect(res.model.entities.find(e => e.name === 'orders')!.sourceDialect)
        .toBe('POSTGRES');
    // A model file's own Cloud SQL source keeps its dialect under a profile
    // that does not rebind it.
    const withCs = {name: 'sales', text: DOC.text.replace(`"${BQ('orders')}"`, `"${CS}"`)};
    expect(withCs.text).toContain(CS);
    const kept = profileForDocument(withCs, [{name: 'prod', text: 'name: prod\n'}], 'prod', {
      sourceDialects: new Map([[CS, 'POSTGRES']]),
    });
    if (kept.kind !== 'file') throw new Error(JSON.stringify(kept));
    expect(kept.model.entities.find(e => e.name === 'orders')!.sourceDialect)
        .toBe('POSTGRES');
    const unread = profileForDocument(DOC, [{name: 'prod', text: file}], 'prod');
    if (unread.kind !== 'file') throw new Error(JSON.stringify(unread));
    expect(unread.model.entities.find(e => e.name === 'orders')!.sourceDialect)
        .toBeUndefined();
  });

  // A model with a `sql` executor reports that first, before reading a
  // profile file that does not even parse.
  test('a sql executor in the model is reported before a broken profile file', () => {
    const withSql = {name: 'sales', text: DOC.text + `    actions:
      - name: Close
        executor:
          sql:
            statements: [UPDATE x SET y = 1]
`};
    const res = profileForDocument(
        withSql, [{name: 'prod', text: 'name: prod\nentities: 7\n'}], 'prod');
    expect(res.kind === 'error' && res.error).toContain("declares a 'sql' executor");
  });

  test('an expression of the wrong shape is rejected with the loader\'s words', () => {
    expect(() => loadProfileFile(
               'name: prod\nentities:\n  - name: orders\n    fields:\n      - {name: amount, expression: 7}\n',
               'prod'))
        .toThrow("field 'amount': 'expression' must be a string or a list of dialects");
  });

  // With every metric excluded, none needs a text for the profile's dialect.
  test('metrics_exclude "*" leaves no metric to judge by dialect', () => {
    const base = loadModels(DOC.text, {bindingOptional: true}).models[0];
    const errors = validateProfileCompleteness(base, {
      name: 'p', relationships: [], metricsExclude: '*',
      entities: [
        {name: 'orders', source: BQ('orders_p'), fieldsExclude: ['amount']},
        {name: 'items', source: BQ('items_p')},
      ],
    });
    expect(errors.join('\n')).not.toContain("metric 'total'");
  });
});


// A mistake in a model or profile document is a SemanticModelError, which is
// what the callers report to the author. Anything else is a bug and surfaces
// as itself.
describe('a document mistake versus a bug', () => {
  const BQ = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
  const model = (): SemanticModel => ({
    name: 'shop',
    entities: [{name: 'orders', dataSource: BQ('orders'), keys: ['id'],
                fields: [{name: 'id', expression: 'id'}, {name: 'amount'}]}],
    relationships: [], metrics: [],
  } as any);
  const FILE = 'name: p\nentities:\n  - name: orders\n    fields:\n      - {name: amount, expression: amt}\n';

  test('the readers throw a SemanticModelError for a mistake', () => {
    expect(() => loader.parseSource('orders', {}, "entity 'orders'"))
        .toThrow(SemanticModelError);
    expect(() => loader.parseFieldExpression(7, "field 'a'", 'BIGQUERY', 'e'))
        .toThrow(SemanticModelError);
    expect(() => loader.parseExecutor({mcp: {}}, "action 'a'"))
        .toThrow(SemanticModelError);
    expect(() => loadProfileFile('name: p\nentities: 7\n', 'p'))
        .toThrow(SemanticModelError);
    expect(() => loadModels('version: nope\n')).toThrow(SemanticModelError);
  });

  const boom = () => {
    throw new TypeError('boom');
  };

  test('reading a profile file does not report a bug as a profile error', () => {
    const spy = spyOn(loader, 'parseFieldExpression').mockImplementation(boom);
    try {
      expect(() => applyProfileFile(model(), FILE, 'p')).toThrow(TypeError);
    } finally {
      spy.mockRestore();
    }
  });

  test('checking a profile held in memory does not report a bug either', () => {
    const spy = spyOn(loader, 'parseFieldExpression').mockImplementation(boom);
    try {
      expect(() => applyProfile(model(), {
               name: 'p', relationships: [],
               entities: [{name: 'orders', fields: [{
                 name: 'amount', expression: 'amt',
                 dialects: [{dialect: 'BIGQUERY', expression: 'amt'}],
               }]}],
             }))
          .toThrow(TypeError);
    } finally {
      spy.mockRestore();
    }
  });

  test('a load does not report a bug as a model error', () => {
    const spy =
        spyOn(sqlUtils, 'columnReferences').mockImplementation(boom);
    try {
      expect(() => loadSemanticModels([{name: 'shop', text: `version: "0.2.0.dev0/google"
semantic_model:
  - name: shop
    entities:
      - name: orders
        source: "${BQ('orders')}"
        primary_key: [id]
        fields:
          - {name: id, expression: id}
    metrics:
      - {name: n, expression: COUNT(orders.id)}
`}])).toThrow(TypeError);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('what applying a profile keeps and replaces', () => {
  const SP = (t: string) =>
      `spanner.googleapis.com/projects/p/instances/i/databases/db/tables/${t}`;
  const model = (): SemanticModel => ({
    name: 'shop',
    entities: [
      {name: 'party', abstract: true, dataSource: '', keys: [],
       fields: [{name: 'pid'}]},
      {name: 'orders', dataSource: `//${SP('Orders')}`, authoredSource: SP('Orders'),
       keys: ['id'],
       fields: [
         {name: 'id', expression: 'id'},
         {name: 'tax'},
         // The SPANNER text, as a load for Spanner picks it, is the emitted
         // one; only the BIGQUERY text reads the unbound `tax`.
         {name: 'net', expression: 'orders.id',
          importedExpression: 'orders.id', importedDialect: 'SPANNER',
          dialects: [{dialect: 'BIGQUERY', expression: 'orders.tax'},
                     {dialect: 'SPANNER', expression: 'orders.id'}]},
       ]},
      {name: 'customer', dataSource: `//${SP('Customer')}`, authoredSource: SP('Customer'),
       keys: ['id'], fields: [{name: 'id', expression: 'id'}]},
    ],
    relationships: [{name: 'placed_by',
                     source: {entity: 'orders', columns: ['o_cust']},
                     destination: {entity: 'customer', columns: ['id']}}],
    metrics: [],
  } as any);

  // A rebound field loses its old texts, so no SPANNER text lingers.
  test('a rebound field keeps none of its old texts', () => {
    const applied = applyProfile(model(), {
      name: 'p', relationships: [],
      entities: [{name: 'orders', fields: [{
        name: 'net', expression: 'c', stringForm: true,
        dialects: [{dialect: 'ANSI_SQL', expression: 'c'}],
      }]}],
    });
    const net = applied.entities.find(e => e.name === 'orders')!
                    .fields.find(f => f.name === 'net')!;
    expect(net.dialects).toEqual([{dialect: 'ANSI_SQL', expression: 'c'}]);
    expect(net.importedExpression).toBeUndefined();
  });

  // A named profile states both join column lists itself, and the model
  // file's other side does not stand in for one it leaves out. Applying a
  // profile that states one side gives the completeness check's error.
  test('one join side alone gets the completeness error', () => {
    const error = "profile 'p': relationship 'placed_by' has no join " +
        "columns in this profile; a named profile states both " +
        "'from_columns' and 'to_columns' itself";
    for (const [fromColumns, toColumns] of [[['cust_fk'], []], [[], ['key2']]]) {
      const profile: ProfileSpec = {
        name: 'p', entities: [],
        relationships: [{name: 'placed_by', fromColumns, toColumns}],
      };
      expect(() => applyProfile(model(), profile)).toThrow(error);
      expect(validateProfileCompleteness(model(), profile)).toContain(error);
    }
  });

  // An abstract entity has no source, so it does not keep the sources from
  // naming one dialect.
  test('an abstract entity does not hide the dialect', () => {
    expect(pruneUnavailable(model(), 'default').report.droppedFields).toEqual([]);
  });
});

// The options b/568184633 uses: the warnings the profile's values give, and
// the dialect a profile's texts are picked for.
describe('applyProfile options', () => {
  const SP_DB = 'spanner.googleapis.com/projects/p/instances/i/databases/db';
  const SP = (t: string) => `${SP_DB}/tables/${t}`;
  const BQ = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
  const base = (): SemanticModel => ({
    name: 'shop',
    entities: [{name: 'orders', dataSource: BQ('orders'), authoredSource: BQ('orders'),
                keys: ['id'],
                fields: [{name: 'id', expression: 'id'}, {name: 'amount'}]}],
    relationships: [], metrics: [],
  } as any);
  const rebind = (source: string): ProfileSpec => ({
    name: 'p', relationships: [],
    entities: [{name: 'orders', source, primaryKey: [], fields: [{
      name: 'amount', expression: 'amt',
      dialects: [{dialect: 'SPANNER', expression: 'amt'}],
    }]}],
  });

  test('warnings name what the profile\'s own values give, on the profile\'s tables', () => {
    // A Spanner table runs the Spanner-only text, and a BigQuery table cannot.
    // Both read a double-quoted ANSI_SQL token as text.
    const quoted = base();
    quoted.metrics!.push(
        {name: 'q', dialects: [{dialect: 'ANSI_SQL', expression: 'SUM("id")'}]});
    const onSpanner: string[] = [];
    applyProfile(quoted, rebind(SP('Orders')), {
      warnings: onSpanner, load: {sourceDialects: new Map([[SP_DB, 'SPANNER']])},
    });
    expect(onSpanner.join('\n')).not.toContain("field 'orders.amount'");
    expect(onSpanner).toContain(
        `metric 'q': Spanner reads "id" in its 'ANSI_SQL' expression as text; ` +
        `if you meant a field, give it a 'SPANNER' expression that names it ` +
        `as '<entity>.<field>'`);
    const onBigQuery: string[] = [];
    applyProfile(base(), rebind(BQ('orders2')), {warnings: onBigQuery});
    expect(onBigQuery.join('\n')).toContain(
        "field 'orders.amount': no 'BIGQUERY' or 'ANSI_SQL' dialect");
    // A warning the model gave already is the model's, not the profile's.
    const withOwn = base();
    withOwn.entities[0].fields.push(
        {name: 'legacy', dialects: [{dialect: 'SPANNER', expression: 'x'}]} as any);
    const own: string[] = [];
    applyProfile(withOwn, rebind(BQ('orders2')), {warnings: own});
    expect(own.join('\n')).toContain("field 'orders.amount'");
    expect(own.join('\n')).not.toContain("field 'orders.legacy'");
  });

  test('a metric the profile excludes gives no warning under it', () => {
    const model = base();
    model.entities[0].dataSource = model.entities[0].authoredSource = SP('orders');
    model.metrics.push({name: 'm', entity: 'orders',
                        dialects: [{dialect: 'SPANNER', expression: 'SUM(orders.id)'}]});
    const warned = (metricsExclude?: string[]) => {
      const out: string[] = [];
      applyProfile(model, {...rebind(BQ('orders2')), metricsExclude}, {warnings: out});
      return out.filter(w => w.startsWith("metric 'm'"));
    };
    expect(warned()).toHaveLength(1);
    expect(warned(['m'])).toEqual([]);
  });

  test('the load dialect picks each field\'s text', () => {
    const applied =
        applyProfile(base(), rebind(SP('Orders')), {load: {dialect: 'SPANNER'}});
    expect(applied.entities[0].fields.find(f => f.name === 'amount')!.expression)
        .toBe('amt');
    const byDefault = applyProfile(base(), rebind(SP('Orders')));
    expect(byDefault.entities[0].fields.find(f => f.name === 'amount')!.expression)
        .toBeUndefined();
  });

  // A BigLake source is part of BigQuery, which only its authored form says.
  test('a BigLake source gives the BigQuery dialect', () => {
    const lake =
        'biglake.googleapis.com/projects/p/catalogs/c/namespaces/n/tables/orders';
    const model = base();
    model.entities[0].authoredSource = lake;
    model.entities[0].dataSource = 'p.c.n.orders';
    model.entities[0].fields.push({
      name: 'net', expression: 'orders.id',
      dialects: [{dialect: 'BIGQUERY', expression: 'orders.id'},
                 {dialect: 'SPANNER', expression: 'orders.amount'}],
    });
    // Read in BigQuery, `net` reads `id` and survives `amount` being unbound.
    expect(pruneUnavailable(model, 'default').report.droppedFields).toEqual([]);
  });
});


describe('applyProfile and applyProfileFile', () => {
  const SHOP = `version: "0.2.0.dev0/google"
semantic_model:
  - name: shop
    entities:
      - name: party
        abstract: true
        fields:
          - {name: party_name, datatype: String}
      - name: customer
        extends: [party]
        source: "bigquery.googleapis.com/projects/acme/datasets/raw/tables/customer"
        primary_key: [c_id]
        unique_keys: [[c_email]]
        fields:
          - {name: c_id, expression: c_id}
          - {name: email, expression: c_email}
          - {name: party_name, expression: c_name}
      - name: account
        source: "bigquery.googleapis.com/projects/acme/datasets/raw/tables/account"
        primary_key: [a_id]
        fields:
          - {name: a_id, expression: a_id}
          - {name: balance, expression: a_balance}
          - {name: note}
      - name: premium
        extends: [account]
        source: "bigquery.googleapis.com/projects/acme/datasets/raw/tables/premium"
        primary_key: [p_id]
        fields:
          - {name: tier, expression: p_tier}
    relationships:
      - name: holds
        from: premium
        to: customer
        from_columns: [p_cust]
        to_columns: [c_id]
      - name: refers
        from: premium
        to: customer
    metrics:
      - name: total_balance
        entity: premium
        expression: SUM(premium.balance)
      - name: customers
        entity: customer
        expression: COUNT(customer.c_id)
    actions:
      - name: Notify
        executor:
          mcp: {server: //x/mcpServers/n, tool: notify}
      - name: Close
        executor:
          rest: {endpoint: https://x/close, method: POST}
`;
  const viaApply = (model: string, profile: string) => {
    const {models} = loadModels(model, {bindingOptional: true});
    return applyProfileFile(models[0], profile, 'prod');
  };

  test('an empty unique_keys list clears the model file\'s', () => {
    const applied = viaApply(SHOP, `name: prod
entities:
  - name: customer
    unique_keys: []
`);
    if ('error' in applied) throw new Error(applied.error);
    expect(applied.model.entities.find(e => e.name === 'customer')!.uniqueKeys)
        .toBeUndefined();
  });

  test('sources and keys', () => {
    const applied = viaApply(SHOP, `name: prod
entities:
  - name: customer
    source: "bigquery.googleapis.com/projects/acme/datasets/prod/tables/customer"
    primary_key: [cust_id]
    unique_keys: [[cust_email], [cust_phone]]
  - name: account
    source: "bigquery.googleapis.com/projects/acme/datasets/prod/tables/account"
    unique_keys: []
`);
    if ('error' in applied) throw new Error(applied.error);
    const customer = applied.model.entities.find(e => e.name === 'customer')!;
    expect(customer.authoredSource)
        .toBe(
            'bigquery.googleapis.com/projects/acme/datasets/prod/tables/customer');
    expect(customer.keys).toEqual(['cust_id']);
    expect(customer.uniqueKeys).toEqual([['cust_email'], ['cust_phone']]);
    const account = applied.model.entities.find(e => e.name === 'account')!;
    expect(account.uniqueKeys).toBeUndefined();
  });

  test('field bindings, dialect lists and an inherited field', () => {
    const applied = viaApply(SHOP, `name: prod
entities:
  - name: customer
    fields:
      - name: email
        expression:
          dialects:
            - {dialect: BIGQUERY, expression: e_bq}
            - {dialect: SPANNER, expression: e_sp}
      - {name: party_name, expression: cust_name}
  - name: account
    fields:
      - name: note
        expression:
          dialects:
            - {dialect: SPANNER, expression: n_sp}
      - name: balance
        expression:
          dialects:
            - {dialect: ANSI_SQL, expression: bal}
  - name: premium
    fields:
      - {name: balance, expression: p_balance}
`);
    if ('error' in applied) throw new Error(applied.error);
    const email = applied.model.entities.find(e => e.name === 'customer')!
                      .fields.find(f => f.name === 'email')!;
    expect(email.dialects).toEqual([
      {dialect: 'BIGQUERY', expression: 'e_bq'},
      {dialect: 'SPANNER', expression: 'e_sp'},
    ]);
    const balance =
        applied.model.entities.find(e => e.name === 'premium')!.fields.find(
            f => f.name === 'balance')!;
    expect(balance.expression).toBe('p_balance');
  });

  test('exclusions, on an entity with descendants and on leaves', () => {
    const applied = viaApply(SHOP, `name: prod
entities:
  - name: account
    fields_exclude: [note, balance]
  - name: premium
    fields_exclude: [tier, a_id]
  - name: customer
    fields_exclude: [party_name]
metrics_exclude: [customers]
`);
    if ('error' in applied) throw new Error(applied.error);
    const field = (e: string, f: string) =>
        applied.model.entities.find(x => x.name === e)!.fields.find(
            x => x.name === f)!;
    // premium extends account, so account's excluded field keeps its binding.
    expect(field('account', 'balance').expression).toBe('a_balance');
    expect(field('premium', 'tier').expression).toBeUndefined();
    expect(applied.model.excludedMetrics).toEqual(['customers']);
  });

  test('an entity that names itself in extends has no descendant', () => {
    const loop = SHOP.replace(
        '    relationships:',
        `      - name: loop
        extends: [loop]
        source: "bigquery.googleapis.com/projects/acme/datasets/raw/tables/loop"
        primary_key: [l_id]
        fields:
          - {name: f, expression: c_f}
    relationships:`);
    const applied = viaApply(
        loop, 'name: prod\nentities: [{name: loop, fields_exclude: [f]}]\n');
    if ('error' in applied) throw new Error(applied.error);
    expect(applied.model.entities.find(e => e.name === 'loop')!.fields)
        .toEqual([{name: 'f'}]);
  });

  test('join columns, every metric excluded, and executors', () => {
    const applied = viaApply(SHOP, `name: prod
relationships:
  - {name: holds, from_columns: [prem_cust], to_columns: [cust_id]}
metrics_exclude: "*"
actions:
  - name: Notify
    executor:
      rest: {endpoint: https://y/notify, method: POST}
  - name: Close
    executor: null
`);
    if ('error' in applied) throw new Error(applied.error);
    const holds = applied.model.relationships.find(r => r.name === 'holds')!;
    expect(holds.source.columns).toEqual(['prem_cust']);
    expect(holds.destination.columns).toEqual(['cust_id']);
    expect(applied.model.excludedMetrics).toEqual([
      'total_balance',
      'customers',
    ]);
    const action = (name: string) =>
        applied.model.actions!.find(a => a.name === name)!;
    expect(action('Notify').executor).toEqual({
      kind: 'rest',
      rest: {endpoint: 'https://y/notify', method: 'POST'},
    });
    expect(action('Close').executor).toBeUndefined();
  });

  test('rejects invalid profile entries and model sql executors', () => {
    const cases: Array<[string, string]> = [
      [
        'name: prod\nentities: [{name: nope}]\n',
        'profile \'prod\': entity \'nope\' is not in the logical model',
      ],
      [
        'name: prod\nentities: [{name: party, source: "bigquery.googleapis.com/projects/acme/datasets/raw/tables/party"}]\n',
        'profile \'prod\': entity \'party\' is abstract, so a profile cannot bind it',
      ],
      [
        'name: prod\nentities: [{name: account, fields: [{name: nope, expression: x}]}]\n',
        'profile \'prod\': field \'account.nope\' is not in the logical model',
      ],
      [
        'name: prod\nentities: [{name: account, fields_exclude: [nope]}]\n',
        'profile \'prod\': field \'account.nope\' in \'fields_exclude\' is not in the logical model',
      ],
      [
        'name: prod\nrelationships: [{name: nope, from_columns: [a], to_columns: [b]}]\n',
        'profile \'prod\': relationship \'nope\' is not in the logical model',
      ],
      [
        'name: prod\nmetrics_exclude: [nope]\n',
        'profile \'prod\': metric \'nope\' in \'metrics_exclude\' is not in the logical model',
      ],
      [
        'name: prod\nactions: [{name: Nope, executor: null}]\n',
        'profile \'prod\': action \'Nope\' is not in the logical model',
      ],
      [
        'name: prod\nversion: "0.2.0.dev0/google"\n',
        'profile \'prod\' sets \'version\'; a profile file takes its version from the model file beside it, so remove the line',
      ],
    ];
    for (const [profile, error] of cases) {
      expect(viaApply(SHOP, profile)).toEqual({error});
    }
    const sqlModel = SHOP.replace(
        'rest: {endpoint: https://x/close, method: POST}',
        'sql: {statements: ["DELETE FROM account WHERE a_id = 1"]}');
    expect(viaApply(sqlModel, 'name: prod\n')).toEqual({
      error:
          'profile \'prod\': action \'Close\' in model \'shop\' declares a ' +
          '\'sql\' executor. A statement names one database\'s own tables and ' +
          'columns, so it belongs in the profile that binds them, not in the ' +
          'model. Move the executor into each profile that performs this ' +
          'write as DML.',
    });
  });

  describe("the completeness check and pruning read the profile's own dialect", () => {
    const model = `version: "0.2.0.dev0/google"
semantic_model:
  - name: sales
    entities:
      - name: orders
        source: "bigquery.googleapis.com/projects/acme/datasets/raw/tables/orders"
        primary_key: [order_id]
        fields:
          - {name: order_id, expression: o_id}
          - {name: gross, expression: o_gross}
          - {name: tax}
          - {name: net}
          - {name: code}
          - {name: flag}
`;
    const SPANNER = (t: string) =>
        `spanner.googleapis.com/projects/acme/instances/i/databases/db/tables/${t}`;
    const profileOf = (source: string, net: string, rest = '') => `name: prod
entities:
  - name: orders
    source: "${source}"
    primary_key: [o_id]
    fields:
      - {name: order_id, expression: o_id}
      - {name: gross, expression: o_gross}
      - name: net
        expression:
          dialects:
${net}${rest}    fields_exclude: [tax, code, flag]
`;
    const check = (profile: string) => {
      const base = loadModels(model, {bindingOptional: true}).models[0];
      const errors = validateProfileCompleteness(base, loadProfileFile(profile, 'prod'));
      const applied = applyProfileFile(base, profile, 'prod');
      if ('error' in applied) throw new Error(applied.error);
      return {errors, applied: applied.model};
    };

    test('a BigQuery profile reads the BIGQUERY text', () => {
      const {errors, applied} = check(profileOf(
          'bigquery.googleapis.com/projects/acme/datasets/prod/tables/orders',
          '            - {dialect: BIGQUERY, expression: "orders.gross"}\n' +
          '            - {dialect: ANSI_SQL, expression: "orders.gross - orders.tax"}\n'));
      expect(errors).toEqual([]);
      const {model: pruned, report} = pruneUnavailable(applied, 'prod');
      expect(report.droppedFields).toEqual([]);
      expect(pruned.entities[0].fields.map(f => f.name))
          .toEqual(['order_id', 'gross', 'net']);
    });

    test("the profile's source becomes the entity's authored source", () => {
      // The dialect is read from the authored source, so a profile that moves
      // an entity to another system is judged in that system's dialect.
      const {applied} = check(profileOf(
          SPANNER('orders'),
          '            - {dialect: SPANNER, expression: "orders.gross"}\n'));
      expect(applied.entities[0].authoredSource).toBe(SPANNER('orders'));
    });

    test('a Spanner profile reads the SPANNER text', () => {
      const {errors} = check(profileOf(
          SPANNER('orders'),
          '            - {dialect: SPANNER, expression: "orders.gross"}\n' +
          '            - {dialect: BIGQUERY, expression: "orders.gross - orders.tax"}\n'));
      expect(errors).toEqual([]);
    });

    test('pruning reads only the text the profile\'s dialect selects', () => {
      // The Spanner graph reads only the SPANNER text, so `net` stays.
      const {applied} = check(profileOf(
          SPANNER('orders'),
          '            - {dialect: SPANNER, expression: "orders.gross"}\n' +
          '            - {dialect: BIGQUERY, expression: "orders.gross - orders.tax"}\n'));
      expect(pruneUnavailable(applied, 'prod').report.droppedFields).toEqual([]);
      // No graph emits a field's vendor text, so pruning does not read it.
      const vendor = check(profileOf(
          'bigquery.googleapis.com/projects/acme/datasets/prod/tables/orders',
          '            - {dialect: SNOWFLAKE, expression: "orders.gross - orders.tax"}\n'));
      expect(pruneUnavailable(vendor.applied, 'prod').report.droppedFields)
          .toEqual([]);
    });

    test('with sources in two databases, every text counts', () => {
      const {applied} = check(profileOf(
          'bigquery.googleapis.com/projects/acme/datasets/prod/tables/orders',
          '            - {dialect: BIGQUERY, expression: "orders.gross"}\n' +
          '            - {dialect: ANSI_SQL, expression: "orders.gross - orders.tax"}\n'));
      const twoDatabases = structuredClone(applied);
      twoDatabases.entities.push({
        name: 'customers', dataSource: `//${SPANNER('customers')}`, keys: ['id'],
        fields: [{name: 'id', expression: 'id'}],
      });
      const {report} = pruneUnavailable(twoDatabases, 'prod');
      expect(report.droppedFields.map(d => d.name)).toEqual(['orders.net']);
    });

    test("an ANSI_SQL text is read as the profile's own SQL", () => {
      // The generic parser cannot read a hex literal; the BigQuery one can.
      const {applied} = check(profileOf(
          'bigquery.googleapis.com/projects/acme/datasets/prod/tables/orders',
          '            - {dialect: ANSI_SQL, expression: "orders.gross"}\n',
          `      - name: flag
        expression:
          dialects:
            - {dialect: ANSI_SQL, expression: "IF(orders.code = 0x1F, 1, 0)"}
`).replace('fields_exclude: [tax, code, flag]', 'fields_exclude: [tax, code]'));
      const {report} = pruneUnavailable(applied, 'prod');
      expect(report.droppedFields).toEqual(
          [{name: 'orders.flag', reason: 'reads orders.code, which is unavailable'}]);
      expect(report.warnings).toEqual([]);
    });
  });

  test('a profile held in memory applies as the same profile in a file', () => {
    const base = loadModels(SHOP, {bindingOptional: true}).models[0];
    const fromFile = applyProfileFile(base, `name: prod
entities:
  - name: account
    source: "bigquery.googleapis.com/projects/acme/datasets/prod/tables/account"
    fields:
      - {name: note, expression: a_note}
    fields_exclude: [balance]
`, 'prod');
    if ('error' in fromFile) throw new Error(fromFile.error);
    const inMemory: ProfileSpec = {
      name: 'prod',
      entities: [{
        name: 'account',
        source: 'bigquery.googleapis.com/projects/acme/datasets/prod/tables/account',
        fields: [{
          name: 'note',
          expression: 'a_note',
          dialects: [{dialect: 'ANSI_SQL', expression: 'a_note'}],
          stringForm: true,
        }],
        fieldsExclude: ['balance'],
      }],
      relationships: [],
    };
    expect(applyProfile(base, inMemory)).toEqual(fromFile.model);
  });

  test('a binding held in memory with no dialect list applies as given', () => {
    const base = loadModels(SHOP, {bindingOptional: true}).models[0];
    const applied = applyProfile(base, {
      name: 'prod',
      entities: [{name: 'account', fields: [{name: 'note', expression: 'n'}]}],
      relationships: [],
    });
    expect(applied.entities.find(e => e.name === 'account')!.fields.find(
               f => f.name === 'note'))
        .toEqual({name: 'note', expression: 'n'});
  });

  test('a profile held in memory gets the checks a profile file gets', () => {
    const base = loadModels(SHOP, {bindingOptional: true}).models[0];
    const spec = (over: Partial<ProfileSpec>): ProfileSpec =>
        ({name: 'prod', entities: [], relationships: [], ...over});
    expect(() => applyProfile(base, spec({
             entities: [{name: 'account'}, {name: 'account'}],
           }))).toThrow("profile 'prod' 'entities' lists 'account' twice");
    expect(() => applyProfile(base, spec({
             relationships: [
               {name: 'holds', fromColumns: ['a'], toColumns: ['b']},
               {name: 'holds', fromColumns: ['a'], toColumns: ['b']},
             ],
           }))).toThrow("profile 'prod' 'relationships' lists 'holds' twice");
    expect(() => applyProfile(base, spec({
             entities: [{
               name: 'account',
               fields: [{name: 'note', expression: 'a'},
                        {name: 'note', expression: 'b'}],
             }],
           })))
        .toThrow("profile 'prod': entity 'account' 'fields' lists 'note' twice");
    expect(() => applyProfile(base, spec({
             entities: [{
               name: 'account',
               fields: [{name: 'note', expression: 'a'}],
               fieldsExclude: ['note'],
             }],
           })))
        .toThrow(
            "profile 'prod': entity 'account': field 'note' is in both " +
            "'fields' and 'fields_exclude'");
    expect(() => applyProfile(base, spec({
             entities: [{name: 'account', fields: [{name: 'note'}]}],
           })))
        .toThrow(
            "profile 'prod': entity 'account': field 'note' has no " +
            "'expression'; bind it with one, or list it in 'fields_exclude'");
    expect(() => applyProfile(base, spec({
             entities: [{
               name: 'account',
               fields: [{
                 name: 'note',
                 expression: 'a',
                 dialects: [{dialect: 'BIGQUERY', expression: 'a'},
                            {dialect: 'BIGQUERY', expression: 'b'}],
               }],
             }],
           })))
        .toThrow(
            "profile 'prod': entity 'account': field 'note': Duplicate " +
            "dialect 'BIGQUERY' in expression dialects.");
    expect(() => applyProfile(base, spec({metricsExclude: ['*']})))
        .toThrow(`profile 'prod': 'metrics_exclude' takes "*" on its own, ` +
                 'not inside a list');
    // The profile checks report an entry with nothing to bind, and keep the
    // model file's binding of that field, so nothing else is blamed on it.
    const errors = validateProfileCompleteness(base, spec({
      entities: [{name: 'account', fields: [{name: 'balance'}]}],
    }));
    expect(errors).toContain(
        "profile 'prod': entity 'account': field 'balance' has no " +
        "'expression'; bind it with one, or list it in 'fields_exclude'");
    expect(errors.join('\n')).not.toContain("'account.balance'");
    expect(validateProfileCompleteness(base, spec({
      entities: [{name: 'account'}, {name: 'account'}],
    }))).toContain("profile 'prod' 'entities' lists 'account' twice");
    // A binding with no dialect list is read as the string form, so a blank
    // one is rejected as in a profile file.
    for (const [expression, reason] of [['  ', 'is blank'], ['-- todo', 'is only a comment']]) {
      expect(() => applyProfile(base, spec({
               entities: [{name: 'account', fields: [{name: 'note', expression}]}],
             })))
          .toThrow(`profile 'prod': entity 'account': field 'note': 'expression' ${reason}`);
    }
    // An imported text with no dialect list is read in its imported dialect,
    // as the generators read it. PostgreSQL reads `#` as an operator, so
    // `# path`, which counts a path's points, holds SQL there.
    const imported = (text: string) => spec({
      entities: [{
        name: 'account',
        fields: [{name: 'note', importedExpression: text, importedDialect: 'POSTGRES'}],
      }],
    });
    expect(() => applyProfile(base, imported('# path'))).not.toThrow();
    expect(() => applyProfile(base, imported('-- todo')))
        .toThrow(
            "profile 'prod': entity 'account': field 'note': the POSTGRES " +
            "entry of 'expression' is only a comment");
    // Beside a target text, the imported text is read too, as a profile file
    // with both entries is.
    const both = (text: string) => spec({
      entities: [{
        name: 'account',
        fields: [{
          name: 'note',
          expression: 'a_note',
          importedExpression: text,
          importedDialect: 'POSTGRES',
        }],
      }],
    });
    expect(() => applyProfile(base, both('# path'))).not.toThrow();
    const bothProblem = "profile 'prod': entity 'account': field 'note': the " +
        "POSTGRES entry of 'expression' is only a comment";
    expect(() => applyProfile(base, both('-- todo'))).toThrow(bothProblem);
    expect(validateProfileCompleteness(base, both('-- todo')))
        .toContain(`${bothProblem}; write the field's SQL`);
    // With no imported dialect, or one a dialect list cannot hold beside the
    // target text, the imported text is read as push reads it, also when the
    // target text has no SQL.
    for (const importedDialect of [undefined, 'BIGQUERY']) {
      for (const [expression, target] of [
             ['a_note', ''],
             ['/* todo */', "'expression' is only a comment and "],
           ]) {
        const odd = spec({
          entities: [{
            name: 'account',
            fields: [{
              name: 'note',
              expression,
              importedExpression: '-- todo',
              ...(importedDialect ? {importedDialect} : {}),
            }],
          }],
        });
        const problem = "profile 'prod': entity 'account': field 'note': " +
            `${target}'importedExpression' is only a comment; write the ` +
            "field's SQL";
        expect(() => applyProfile(base, odd)).toThrow(problem);
        expect(validateProfileCompleteness(base, odd)
                   .filter(e => e.includes("field 'note'")))
            .toEqual([problem]);
      }
    }
  });

  // A profile file with such a binding does not load, so only a profile
  // built in memory reaches completeness with it.
  test('completeness reports a rejected binding on an ancestor once, and not again on each entity that inherits it', () => {
    const shop = (abstract: boolean): SemanticModel => ({
      name: 'shop',
      relationships: [],
      metrics: [],
      entities: [
        {
          name: 'base',
          dataSource: abstract ? '' : 'p.d.base',
          ...(abstract ? {abstract} : {}),
          keys: ['id'],
          fields: [{name: 'id', expression: 'id'}, {name: 'note'}],
        },
        {
          name: 'orders',
          extends: ['base'],
          dataSource: 'p.d.orders',
          keys: ['id'],
          fields: [{name: 'id', expression: 'id'}],
        },
      ],
    });
    const BQ = (t: string) =>
        `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
    const profile = (note: Partial<Field>): ProfileSpec => ({
      name: 'prod',
      relationships: [],
      entities: [
        {name: 'base', source: BQ('base'), fields: [{name: 'note', ...note}]},
        {name: 'orders', source: BQ('orders')},
      ],
    });
    const note = (errors: string[]) => errors.filter(e => e.includes('note'));
    expect(note(validateProfileCompleteness(
               shop(false), profile({expression: '-- todo'}))))
        .toEqual([
          "profile 'prod': entity 'base': field 'note': 'expression' is " +
              "only a comment; write the field's SQL",
        ]);
    expect(note(validateProfileCompleteness(
               shop(false),
               profile({dialects: [{dialect: 'NOPE' as any, expression: 'n'}]}))))
        .toEqual([
          "profile 'prod': entity 'base': field 'note': Unknown dialect " +
              "'NOPE' in expression dialects. Expected one of ANSI_SQL, " +
              'BIGQUERY, SPANNER, MYSQL, POSTGRES, ALLOYDB, SQLSERVER, ' +
              'SNOWFLAKE, DATABRICKS, OSSIE_SQL_2026.',
        ]);
    // No profile binds an abstract entity, so `orders` still needs its own
    // binding.
    expect(note(validateProfileCompleteness(
               shop(true), profile({expression: 'n'}))))
        .toEqual([
          "profile 'prod': field 'orders.note' has no binding in the model " +
              "file; bind it in 'fields' or leave it out in 'fields_exclude'",
        ]);
  });

  // A field the profile lists on an ancestor that does not have it binds
  // nothing on the entity that declares it.
  test('completeness still reports a field that a listing on an ancestor does not reach', () => {
    const shop: SemanticModel = {
      name: 'shop',
      relationships: [],
      metrics: [],
      entities: [
        {
          name: 'base',
          dataSource: 'p.d.base',
          keys: ['id'],
          fields: [{name: 'id', expression: 'id'}],
        },
        {
          name: 'orders',
          extends: ['base'],
          dataSource: 'p.d.orders',
          keys: ['id'],
          fields: [{name: 'id', expression: 'id'}, {name: 'extra'}],
        },
      ],
    };
    const BQ = (t: string) =>
        `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
    const profile = loadProfileFile(`name: prod
entities:
  - name: base
    source: ${BQ('base')}
    fields:
      - {name: extra, expression: x}
  - name: orders
    source: ${BQ('orders')}
`, 'prod');
    expect(validateProfileCompleteness(shop, profile)
               .filter(e => e.includes('extra')))
        .toEqual([
          "profile 'prod': field 'base.extra' is not in the logical model",
          "profile 'prod': field 'orders.extra' has no binding in the model " +
              "file; bind it in 'fields' or leave it out in 'fields_exclude'",
        ]);
  });

  // The binding is left unapplied, so nothing else is blamed on it, but its
  // problem on an entity that inherits it is its own and push reports it.
  test('completeness reads a rejected binding with no SQL on each entity that inherits it, as push does', () => {
    const shop = (note: Partial<Field>): SemanticModel => ({
      name: 'shop',
      relationships: [],
      metrics: [],
      entities: [
        {
          name: 'base',
          dataSource: 'p.d.base',
          keys: ['id'],
          fields: [{name: 'id', expression: 'id'}, {name: 'note', ...note}],
        },
        {
          name: 'orders',
          extends: ['base'],
          dataSource: 'p.d.orders',
          keys: ['id'],
          fields: [{name: 'id', expression: 'id'}],
        },
      ],
    });
    const BQ = (t: string) =>
        `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
    const profile = (note: Partial<Field>): ProfileSpec => ({
      name: 'prod',
      relationships: [],
      entities: [
        {name: 'base', source: BQ('base'), fields: [{name: 'note', ...note}]},
        {name: 'orders', source: BQ('orders')},
      ],
    });
    // The target text is only a comment, and the imported text is only the
    // qualifier `orders.` on `orders`.
    const note = {
      dialects: [
        {dialect: 'BIGQUERY' as const, expression: '-- t'},
        {dialect: 'POSTGRES' as const, expression: 'base.orders.'},
      ],
    };
    const own = "the BIGQUERY entry of 'expression' is only a comment";
    const inherited = "entity 'orders' inherits field 'note': read on " +
        `'orders', ${own} and the POSTGRES entry of 'expression' is only the ` +
        "qualifier 'orders.'; write the field's SQL";
    expect(validatePushRequirements(
               [{document: 'shop.yaml', model: shop(note)}]))
        .toEqual([
          `field 'base.note' in model 'shop' (shop.yaml): ${own}; write ` +
              "the field's SQL, or remove 'expression' to leave the field " +
              'unbound.',
          `model 'shop' (shop.yaml): ${inherited}.`,
        ]);
    expect(validateProfileCompleteness(shop({}), profile(note))
               .filter(e => e.includes('note')))
        .toEqual([
          `profile 'prod': entity 'base': field 'note': ${own}; write the ` +
              "field's SQL",
          `profile 'prod': ${inherited}`,
        ]);
  });

  // Only a binding the reader rejects for holding no SQL is read on each
  // entity that inherits it, and it is read as applying it would give it.
  test('completeness reads on inheriting entities only a binding rejected for no SQL, as applying it would give it', () => {
    const shop: SemanticModel = {
      name: 'shop',
      relationships: [],
      metrics: [],
      entities: [
        {
          name: 'base',
          dataSource: 'p.d.base',
          keys: ['id'],
          fields: [{name: 'id', expression: 'id'}, {name: 'note'}],
        },
        {
          name: 'orders',
          extends: ['base'],
          dataSource: 'p.d.orders',
          keys: ['id'],
          fields: [{name: 'id', expression: 'id'}],
        },
      ],
    };
    const BQ = (t: string) =>
        `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
    const profile = (note: Partial<Field>): ProfileSpec => ({
      name: 'prod',
      relationships: [],
      entities: [
        {name: 'base', source: BQ('base'), fields: [{name: 'note', ...note}]},
        {name: 'orders', source: BQ('orders')},
      ],
    });
    const note = (errors: string[]) => errors.filter(e => e.includes('note'));
    // Rejected for a repeated dialect.
    expect(note(validateProfileCompleteness(shop, profile({
      dialects: [
        {dialect: 'BIGQUERY', expression: '-- t'},
        {dialect: 'BIGQUERY', expression: 'base.orders.'},
      ],
    })))).toEqual([
      "profile 'prod': entity 'base': field 'note': Duplicate dialect " +
          "'BIGQUERY' in expression dialects.",
    ]);
    // A binding with a dialect list applies only the texts in the list.
    expect(note(validateProfileCompleteness(shop, profile({
      dialects: [{dialect: 'BIGQUERY', expression: '-- t'}],
      expression: 'base.orders.',
    })))).toEqual([
      "profile 'prod': entity 'base': field 'note': the BIGQUERY entry of " +
          "'expression' is only a comment; write the field's SQL",
    ]);
  });

  test('a profile held in memory fails first where a profile file would', () => {
    const base = loadModels(SHOP, {bindingOptional: true}).models[0];
    const firstError = (spec: ProfileSpec, file: string) => {
      let inMemory = '';
      try {
        applyProfile(base, spec);
      } catch (err: any) {
        inMemory = err.message;
      }
      const fromFile = applyProfileFile(base, file, 'prod');
      expect('error' in fromFile).toBe(true);
      expect(inMemory).toBe((fromFile as {error: string}).error);
    };
    firstError({
      name: 'prod',
      entities: [{
        name: 'account',
        fields: [{
          name: 'note',
          expression: 'a',
          dialects: [{dialect: 'BIGQUERY', expression: 'a'},
                     {dialect: 'BIGQUERY', expression: 'b'}],
        }],
        fieldsExclude: ['note'],
      }],
      relationships: [],
    }, `name: prod
entities:
  - name: account
    fields:
      - name: note
        expression:
          dialects:
            - {dialect: BIGQUERY, expression: a}
            - {dialect: BIGQUERY, expression: b}
    fields_exclude: [note]
`);
    firstError({
      name: 'prod',
      entities: [{
        name: 'account',
        fields: [{name: 'note', expression: 'a'}],
        fieldsExclude: ['note'],
      }],
      relationships: [
        {name: 'holds', fromColumns: ['a'], toColumns: ['b']},
        {name: 'holds', fromColumns: ['a'], toColumns: ['b']},
      ],
    }, `name: prod
entities:
  - name: account
    fields:
      - {name: note, expression: a}
    fields_exclude: [note]
relationships:
  - {name: holds, from_columns: [a], to_columns: [b]}
  - {name: holds, from_columns: [a], to_columns: [b]}
`);
  });

  test('join columns and executors are checked as a load checks them', () => {
    const lengths = viaApply(SHOP, `name: prod
relationships:
  - {name: holds, from_columns: [a, b], to_columns: [c_id]}
`);
    expect(lengths).toEqual({
      error: "profile 'prod': relationship 'holds': from_columns (2) and " +
          'to_columns (1) have different lengths; the join keys are mismatched',
    });
    expect(viaApply(SHOP, `name: prod
relationships:
  - {name: holds, from_columns: [], to_columns: []}
`)).toEqual({
      error: "profile 'prod': relationship 'holds' 'from_columns' lists no " +
          'column',
    });
    const twoKinds = viaApply(SHOP, `name: prod
actions:
  - name: Notify
    executor:
      mcp: {server: s, tool: t}
      rest: {endpoint: e, method: POST}
`);
    expect(twoKinds).toEqual({
      error: "profile 'prod': action 'Notify': executor requires exactly " +
          'one kind, but 2 given (mcp, rest)',
    });
    const noTool = viaApply(SHOP, `name: prod
actions:
  - {name: Notify, executor: {mcp: {server: s}}}
`);
    expect(noTool).toEqual({
      error: "profile 'prod': action 'Notify': 'tool' of 'mcp' of " +
          "'executor' is missing; it takes a string",
    });
  });

  // A named profile states both join column lists itself, so one side alone
  // gets the completeness check's error, whatever join columns the model file
  // has.
  test('one side of a join gets the completeness error', () => {
    const cases: Array<[string, string]> = [
      // refers has no join columns in the model file.
      ['refers', 'from_columns: [p_cust]'],
      // holds joins [p_cust] to [c_id] in the model file.
      ['holds', 'from_columns: [a, b]'],
      ['holds', 'to_columns: [c_email]'],
    ];
    for (const [name, columns] of cases) {
      const profile = `name: prod\nrelationships:\n  - {name: ${name}, ${
          columns}}\n`;
      expect({columns, ...viaApply(SHOP, profile)}).toEqual({
        columns,
        error: `profile 'prod': relationship '${name}' has no join columns ` +
            'in this profile; a named profile states both \'from_columns\' ' +
            'and \'to_columns\' itself',
      });
    }
  });

  test('warnings reflect the applied profile', () => {
    const model = `version: "0.2.0.dev0/google"
semantic_model:
  - name: sales
    entities:
      - name: orders
        source: "bigquery.googleapis.com/projects/acme/datasets/raw/tables/orders"
        fields:
          - name: o_id
            expression:
              dialects:
                - {dialect: SPANNER, expression: o_id}
          - name: total
            expression:
              dialects:
                - {dialect: ANSI_SQL, expression: o_total}
          - name: tax
            expression:
              dialects:
                - {dialect: ANSI_SQL, expression: o_tax}
`;
    const fromApply = (profile: string) => {
      const loaded = loadSemanticModels(
          [{name: 'sales', text: model}], {bindingOptional: true});
      const applied = applyProfileFile(
          loaded.models[0].model, profile, 'prod',
          {from: {document: 'sales', warnings: loaded.warnings}});
      if ('error' in applied) throw new Error(applied.error);
      return applied.warnings;
    };
    // Keys in the profile, and every field the model file warns about
    // rebound: the applied profile gives no warning at all.
    const replacesAll = `name: prod
entities:
  - name: orders
    primary_key: [o_id]
    fields:
      - {name: o_id, expression: id}
      - {name: total, expression: t}
      - {name: tax, expression: x}
`;
    expect(fromApply(replacesAll)).toEqual([]);
    // An ANSI_SQL field left as the model file binds it runs on every table,
    // and a profile text with no BIGQUERY or ANSI_SQL entry warns, prefixed.
    const keepsOne = `name: prod
entities:
  - name: orders
    primary_key: [o_id]
    fields:
      - {name: o_id, expression: id}
      - name: total
        expression:
          dialects:
            - {dialect: SPANNER, expression: t}
`;
    expect(fromApply(keepsOne)).toEqual([
      '[sales] field \'orders.total\': no \'BIGQUERY\' or \'ANSI_SQL\' ' +
          'dialect, so a BIGQUERY table cannot run its \'SPANNER\' expression' +
          '; give it one, or add one with \'kcmd import <file> --input ' +
          'first-party --flavor google --transpile\'',
    ]);
    // A field the profile excludes takes its warning with it.
    const excludes = `name: prod
entities:
  - name: orders
    primary_key: [o_id]
    fields:
      - {name: total, expression: t}
      - {name: tax, expression: x}
    fields_exclude: [o_id]
`;
    expect(fromApply(excludes).join('\n')).not.toContain("field 'orders.o_id'");
    // The warnings come in the order a load gives them: the entities', then
    // each metric's, here one naming no entity, then the actions'.
    const unanchored = model + `    metrics:
      - name: n
        expression: COUNT(*)
    actions:
      - name: Close
        parameters:
          - {name: reason}
`;
    const loadedUnanchored = loadSemanticModels(
        [{name: 'sales', text: unanchored}], {bindingOptional: true});
    const keyless = 'name: prod\nentities:\n  - name: orders\n    fields:\n      - {name: o_id, expression: id}\n';
    const ordered = applyProfileFile(
        loadedUnanchored.models[0].model, keyless, 'prod',
        {from: {document: 'sales', warnings: loadedUnanchored.warnings}});
    if ('error' in ordered) throw new Error(ordered.error);
    expect(ordered.warnings).toEqual([
      '[sales] metric \'n\': expression references no known entity; it may ' +
          'not be placeable downstream',
      '[sales] action \'Close\': parameter \'reason\' states no \'type\' and ' +
          'projects no field. A parameter with no field behind it declares ' +
          'its own scalar type (String/Integer/Decimal/Float/Boolean/Date/' +
          'Time/DateTime/DateTimeTz/Opaque).',
    ]);
  });
});


describe('profile application: errors, warnings and order', () => {
  const BQ = (t: string) => `bigquery.googleapis.com/projects/acme/datasets/raw/tables/${t}`;
  const HIERARCHY = `version: "0.2.0.dev0/google"
semantic_model:
  - name: sales
    entities:
      - name: party
        abstract: true
        fields:
          - {name: id, expression: id}
      - name: customer
        extends: [party]
        source: "${BQ('customer')}"
        fields:
          - {name: email, expression: email}
      - name: orders
        source: "${BQ('orders')}"
        fields:
          - {name: amount, expression: amount}
    metrics:
      - name: count_all
        expression: COUNT(*)
      - name: spanner_total
        entity: orders
        expression:
          dialects:
            - {dialect: SPANNER, expression: SUM(orders.amount)}
`;
  const DOC = {name: 'sales', text: HIERARCHY};
  const loadDoc = () =>
      loadSemanticModels([DOC], {bindingOptional: true}).models[0].model;

  // Only a broken hierarchy falls back to the declared fields; any other
  // error is a bug and surfaces.
  test('an error inside inheritance resolution that is not a hierarchy error is rethrown', () => {
    const m = loadDoc();
    const prod = loadProfileFile(
        `name: prod\nentities:\n  - name: customer\n    source: "${BQ('c2')}"\n`, 'prod');
    const spy = spyOn(inheritance, 'resolveInheritance').mockImplementation(() => {
      throw new TypeError('boom');
    });
    try {
      expect(() => pruneUnavailable(m, 'default')).toThrow('boom');
      expect(() => validateProfileCompleteness(m, prod)).toThrow('boom');
    } finally {
      spy.mockRestore();
    }
    // The completeness check resolves the model file first, then the profiled
    // model; a bug in the second resolution surfaces too.
    const real = inheritance.resolveInheritance;
    let calls = 0;
    const second = spyOn(inheritance, 'resolveInheritance').mockImplementation(model => {
      if (++calls === 2) throw new TypeError('boom');
      return real(model);
    });
    try {
      expect(() => validateProfileCompleteness(m, prod)).toThrow('boom');
    } finally {
      second.mockRestore();
    }
  });

  // The warnings after a profile come in the order a load gives them: a
  // metric that names no entity before a later metric's dialect warning.
  test('warnings after a profile keep the load order across metrics', () => {
    const res = profileForDocument(
        DOC, [{name: 'prod', text: `name: prod\nentities:\n  - name: orders\n    source: "${BQ('o2')}"\n`}],
        'prod');
    if (res.kind !== 'file') throw new Error(JSON.stringify(res));
    const noEntity = res.warnings.findIndex(w => w.includes("metric 'count_all'"));
    const dialect = res.warnings.findIndex(w => w.includes("metric 'spanner_total'"));
    expect(noEntity).toBeGreaterThanOrEqual(0);
    expect(dialect).toBeGreaterThan(noEntity);
  });

  // Push, `kcmd profiles` and the runtime judge the applied model on the
  // profile's tables: a SPANNER-only metric warns on the model file's
  // BigQuery tables, and not under a profile that binds Spanner tables.
  test('the callers judge warnings on the profile\'s tables', () => {
    const SP = (t: string) => `spanner.googleapis.com/projects/p/instances/i/databases/db/tables/${t}`;
    const res = profileForDocument(DOC, [{name: 'sp', text: `name: sp
entities:
  - name: customer
    source: "${SP('customer')}"
  - name: orders
    source: "${SP('orders')}"
`}], 'sp');
    if (res.kind !== 'file') throw new Error(JSON.stringify(res));
    const loaded = loadSemanticModels([DOC], {bindingOptional: true});
    const own = loaded.warnings.filter(w => w.includes("metric 'spanner_total'"));
    expect(own.length).toBe(1);
    expect(res.warnings.filter(w => w.includes("metric 'spanner_total'"))).toEqual([]);
  });

  // With two sources the readers reject, the error names the first.
  test('the first rejected source is the one reported', () => {
    const res = profileForDocument(DOC, [{name: 'prod', text: `name: prod
entities:
  - name: customer
    source: "SELECT 1 FROM t"
  - name: orders
    source: "nosuch:a.b.c"
`}], 'prod');
    expect(res.kind).toBe('error');
    if (res.kind !== 'error') return;
    expect(res.error).toContain("'customer'");
    expect(res.error).not.toContain("'orders'");
  });

  // A logical model file implies no dialect, so an ANSI_SQL metric using
  // BigQuery syntax (double-quoted DATE literal, hex literal, WITH OFFSET)
  // cannot be parsed until the profile file binds its entity to BigQuery.
  test('infers a metric entity again once the profile binds the entity source', () => {
    const logicalDoc = {
      name: 'sales.yaml',
      text: `version: "0.2.0.dev0/google"
semantic_model:
  - name: sales
    entities:
      - name: orders
        primary_key: [id]
        fields:
          - {name: id, expression: id}
          - {name: order_date, expression: order_date}
          - {name: flags, expression: flags}
          - {name: items, expression: items}
    metrics:
      - name: recent_orders
        expression: 'COUNTIF(orders.order_date >= DATE "2024-01-01")'
      - name: flagged_orders
        expression: 'SUM(orders.flags & 0x1)'
      - name: item_positions
        expression: '(SELECT SUM(off) FROM UNNEST(orders.items) AS i WITH OFFSET AS off)'
`,
    };
    const res = profileForDocument(
        logicalDoc,
        [{name: 'prod', text: `name: prod\nentities:\n  - name: orders\n    source: "${BQ('orders')}"\n`}],
        'prod');
    if (res.kind !== 'file') throw new Error(JSON.stringify(res));
    expect(res.model.metrics?.map(m => [m.name, m.entity])).toEqual([
      ['recent_orders', 'orders'],
      ['flagged_orders', 'orders'],
      ['item_positions', 'orders'],
    ]);
    expect(res.warnings).toEqual([]);
  });

  // The generic parser reads `"orders"."amount"` as a column, and BigQuery
  // cannot parse it. Once the profile binds a BigQuery source, the metric has
  // no entity, as when the model file names that source itself.
  test('drops an inferred metric entity the profile dialect does not pin', () => {
    const doc = {
      name: 'sales.yaml',
      text: `version: "0.2.0.dev0/google"
semantic_model:
  - name: sales
    entities:
      - name: orders
        primary_key: [id]
        fields:
          - {name: id, expression: id}
          - {name: amount, expression: amount}
    metrics:
      - name: total
        expression: 'SUM("orders"."amount")'
`,
    };
    const prod = `name: prod\nentities:\n  - name: orders\n    source: "${BQ('orders')}"\n`;
    const loaded = loadSemanticModels([doc], {bindingOptional: true});
    expect(loaded.models[0].model.metrics?.[0].entity).toBe('orders');
    const res = profileForDocument(doc, [{name: 'prod', text: prod}], 'prod');
    if (res.kind !== 'file') throw new Error(JSON.stringify(res));
    expect(res.model.metrics?.[0].entity).toBeUndefined();
    expect(res.warnings)
        .toContain(
            '[sales.yaml] metric \'total\': expression could not be parsed; entity ' +
            'inference was skipped (set \'entity\' on the metric, or ' +
            'backtick-quote a reserved qualifier, such as `Date`.amount)');
  });
});

describe('entities_exclude parsing and validation', () => {
  const BQ_TABLE = (t: string) =>
      `bigquery.googleapis.com/projects/p/datasets/bq/tables/${t}`;
  const SP_DB = 'spanner.googleapis.com/projects/p/instances/i/databases/ops';
  const SP_TABLE = (t: string) => `${SP_DB}/tables/${t}`;
  const SPANNER_OPTS: CompletenessOptions = {
    sourceDialects: new Map([[SP_DB, 'SPANNER']]),
  };

  function salesModel(): SemanticModel {
    return fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'sales',
        entities: [
          {
            name: 'orders',
            source: BQ_TABLE('orders'),
            primary_key: ['order_id'],
            unique_keys: [['order_code']],
            fields: [
              {name: 'order_id', expression: 'order_id'},
              {name: 'order_code', expression: 'order_code'},
              {name: 'amount', expression: 'amount'},
            ],
          },
          {
            name: 'fulfillments',
            source: BQ_TABLE('fulfillments'),
            primary_key: ['fulfillment_id'],
            unique_keys: [['tracking_no']],
            fields: [
              {name: 'fulfillment_id', expression: 'fulfillment_id'},
              {name: 'order_id', expression: 'order_id'},
              {
                name: 'ship_cost',
                expression: {dialects: [{dialect: 'BIGQUERY', expression: 'ship_cost'}]},
              },
              {name: 'unbound_note'},
            ],
          },
          {
            name: 'base_record',
            abstract: true,
            fields: [{name: 'created_at'}],
          },
        ],
        relationships: [{
          name: 'fulfillments_to_orders',
          from: 'fulfillments',
          to: 'orders',
          from_columns: ['order_id'],
          to_columns: ['order_id'],
        }],
        metrics: [
          {name: 'total_amount', expression: 'SUM(orders.amount)'},
          {name: 'fulfillment_count', entity: 'fulfillments', expression: 'COUNT(*)'},
          {name: 'total_ship_cost', expression: 'SUM(fulfillments.ship_cost)'},
          {name: 'net_revenue', expression: 'SUM(orders.amount) - SUM(fulfillments.ship_cost)'},
        ],
      }],
    }, {bindingOptional: true}).models[0];
  }

  function spannerOrdersBinding(): ProfileEntityBinding {
    return {
      name: 'orders',
      source: SP_TABLE('Orders'),
      primaryKey: ['OrderId'],
      uniqueKeys: [['OrderCode']],
      fields: [
        {name: 'order_id', expression: 'OrderId'},
        {name: 'order_code', expression: 'OrderCode'},
        {name: 'amount', expression: 'Amount'},
      ],
    };
  }

  test('loadProfileFile parses valid entities_exclude lists and rejects invalid forms', () => {
    expect(loadProfileFile('name: ops\nentities_exclude: [fulfillments]\n', 'ops').entitiesExclude)
        .toEqual(['fulfillments']);
    expect(loadProfileFile('name: ops\nentities_exclude: []\n', 'ops').entitiesExclude)
        .toEqual([]);
    expect(loadProfileFile('name: ops\n', 'ops').entitiesExclude).toBeUndefined();

    for (const [text, expected] of [
      ['name: ops\ndatasets_exclude: [fulfillments]\n',
       "profile 'ops' lists exclusions under 'datasets_exclude'; a profile lists them under 'entities_exclude'"],
      ['name: ops\nentities_exclude: "*"\n',
       "profile 'ops': 'entities_exclude' does not support \"*\"; list the entity names explicitly"],
      ['name: ops\nentities_exclude: ["*"]\n',
       "profile 'ops': 'entities_exclude' does not support \"*\"; list the entity names explicitly"],
      ['name: ops\nentities_exclude: [fulfillments, fulfillments]\n',
       "profile 'ops' 'entities_exclude' lists 'fulfillments' twice"],
      ['name: ops\nentities:\n  - {name: fulfillments}\nentities_exclude: [fulfillments]\n',
       "profile 'ops': entity 'fulfillments' is in both 'entities' and 'entities_exclude'"],
      ['name: ops\nentities_exclude: 42\n', "profile 'ops' 'entities_exclude' must be a list"],
      ['name: ops\nentities_exclude: [42]\n', "profile 'ops' 'entities_exclude' must be a list of names"],
    ] as const) {
      expect(() => loadProfileFile(text, 'ops')).toThrow(expected);
    }

    // Vanilla GOOGLE-block profiles use 'dataset' wording for '*' and overlap errors.
    for (const [doc, expected] of [
      [{name: 'ops', datasets_exclude: ['fulfillments']},
       "profile 'ops' lists exclusions under 'datasets_exclude'; a profile lists them under 'entities_exclude'"],
      [{name: 'ops', entities_exclude: '*'},
       "profile 'ops': 'entities_exclude' does not support \"*\"; list the dataset names explicitly"],
      [{name: 'ops', entities_exclude: ['*']},
       "profile 'ops': 'entities_exclude' does not support \"*\"; list the dataset names explicitly"],
      [{name: 'ops', entities: [{name: 'fulfillments'}], entities_exclude: ['fulfillments']},
       "profile 'ops': dataset 'fulfillments' is in both 'entities' and 'entities_exclude'"],
    ] as const) {
      expect(() => profileSpecOf(doc, 'ops', {version: '0.2.0.dev0'})).toThrow(expected);
    }
  });

  test('valid partial named profile with entities_exclude passes completeness and consistency', () => {
    const model = salesModel();
    const spec: ProfileSpec = {
      name: 'ops',
      entities: [spannerOrdersBinding()],
      entitiesExclude: ['fulfillments'],
      relationships: [],
      metricsExclude: ['fulfillment_count', 'total_ship_cost', 'net_revenue'],
    };
    expect(validateProfileCompleteness(model, spec, [], SPANNER_OPTS)).toEqual([]);
    expect(validateProfileConsistency(model, [spec])).toEqual([]);

    const wildcardMetrics: ProfileSpec = {...spec, metricsExclude: '*'};
    expect(validateProfileCompleteness(model, wildcardMetrics, [], SPANNER_OPTS)).toEqual([]);
  });

  test('rejects unknown, abstract, duplicate, wildcard, and overlapping entities_exclude entries', () => {
    const model = salesModel();
    const spec: ProfileSpec = {
      name: 'ops',
      entities: [spannerOrdersBinding()],
      entitiesExclude: ['orders', 'fulfillments', 'ghost', 'ghost', 'base_record', '*'],
      relationships: [],
    };
    const errors = validateProfileCompleteness(model, spec, [], SPANNER_OPTS);
    expect(errors).toContain(
        "profile 'ops': 'entities_exclude' does not support \"*\"; list the entity names explicitly");
    expect(errors).toContain("profile 'ops' 'entities_exclude' lists 'ghost' twice");
    expect(errors).toContain("profile 'ops': entity 'orders' is in both 'entities' and 'entities_exclude'");
    expect(errors).toContain("profile 'ops': entity 'ghost' in 'entities_exclude' is not in the logical model");
    expect(errors).toContain(
        "profile 'ops': entity 'base_record' in 'entities_exclude' is abstract, so a profile cannot exclude it");
    // '*' is reported as an unsupported wildcard, not also as an unknown entity.
    expect(errors.filter(e => e.includes("entity '*'"))).toEqual([]);
    // Duplicates are reported once as unknown, not twice.
    expect(errors.filter(e => e.includes("'ghost' in 'entities_exclude'"))).toHaveLength(1);
    // 'orders' is still in entities, so it is treated as bound: no spurious
    // floor error or cascading excluded-entity metric error on orders, while
    // genuinely excluded 'fulfillments' still reports its metric.
    expect(errors.filter(e => e.includes('excludes every concrete leaf'))).toEqual([]);
    expect(errors.filter(e => e.includes('total_amount'))).toEqual([]);
    expect(errors).toContain(
        "profile 'ops': metric 'fulfillment_count' belongs to excluded entity 'fulfillments'; add 'fulfillment_count' to 'metrics_exclude'");
  });

  test('enforces the partition rule and the queryability floor across flat and inherited models', () => {
    const model = salesModel();
    // Neither bound nor excluded: partition rule rejects fulfillments.
    const missing: ProfileSpec = {
      name: 'ops',
      entities: [spannerOrdersBinding()],
      relationships: [],
      metricsExclude: '*',
    };
    expect(validateProfileCompleteness(model, missing)).toContain(
        "profile 'ops': entity 'fulfillments' has no source in this profile");

    // All concrete leaves excluded: queryability floor rejects.
    const allExcluded: ProfileSpec = {
      name: 'ops',
      entities: [],
      entitiesExclude: ['orders', 'fulfillments'],
      relationships: [],
      metricsExclude: '*',
    };
    expect(validateProfileCompleteness(model, allExcluded)).toEqual([
      "profile 'ops' excludes every concrete leaf entity; at least one concrete leaf entity must remain bound",
    ]);

    // Inheritance: binding only concrete parent Account while excluding sole leaf VipAccount
    // violates the queryability floor; excluding Account while binding VipAccount passes.
    const hierarchy = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'crm',
        entities: [
          {
            name: 'Account',
            source: BQ_TABLE('accounts'),
            primary_key: ['id'],
            fields: [
              {name: 'id', expression: 'id'},
              {name: 'label', expression: 'label'},
            ],
          },
          {
            name: 'VipAccount',
            extends: ['Account'],
            source: BQ_TABLE('vip_accounts'),
            primary_key: ['id'],
            fields: [{name: 'tier', expression: 'tier'}],
          },
        ],
      }],
    }).models[0];

    const leafExcluded: ProfileSpec = {
      name: 'ops',
      entities: [{
        name: 'Account',
        source: SP_TABLE('Accounts'),
        primaryKey: ['Id'],
        fields: [
          {name: 'id', expression: 'Id'},
          {name: 'label', expression: 'Label'},
        ],
      }],
      entitiesExclude: ['VipAccount'],
      relationships: [],
    };
    expect(validateProfileCompleteness(hierarchy, leafExcluded, [], SPANNER_OPTS)).toEqual([
      "profile 'ops' excludes every concrete leaf entity; at least one concrete leaf entity must remain bound",
    ]);

    const parentExcluded: ProfileSpec = {
      name: 'ops',
      entities: [{
        name: 'VipAccount',
        source: SP_TABLE('VipAccounts'),
        primaryKey: ['Id'],
        fields: [
          {name: 'id', expression: 'Id'},
          {name: 'label', expression: 'Label'},
          {name: 'tier', expression: 'Tier'},
        ],
      }],
      entitiesExclude: ['Account'],
      relationships: [],
    };
    expect(validateProfileCompleteness(hierarchy, parentExcluded, [], SPANNER_OPTS)).toEqual([]);

    // All-abstract and zero-concrete-leaf models violate the queryability floor.
    const abstractOnly = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'abstract_only',
        entities: [{name: 'Base', abstract: true, fields: [{name: 'id'}]}],
      }],
    }).models[0];
    expect(validateProfileCompleteness(
               abstractOnly,
               {name: 'ops', entities: [], entitiesExclude: [], relationships: []}))
        .toEqual(["profile 'ops' must bind at least one concrete leaf entity with a 'source'"]);

    const parentWithAbstractChild = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'zero_leaf',
        entities: [
          {
            name: 'Base',
            source: BQ_TABLE('base'),
            primary_key: ['id'],
            fields: [{name: 'id', expression: 'id'}],
          },
          {name: 'AbstractChild', abstract: true, extends: ['Base'], fields: [{name: 'tag'}]},
        ],
      }],
    }).models[0];
    expect(validateProfileCompleteness(
               parentWithAbstractChild, {
                 name: 'ops',
                 entities: [{
                   name: 'Base',
                   source: SP_TABLE('Base'),
                   primaryKey: ['Id'],
                   fields: [{name: 'id', expression: 'Id'}],
                 }],
                 relationships: [],
               }, [], SPANNER_OPTS))
        .toEqual(["profile 'ops' must bind at least one concrete leaf entity with a 'source'"]);

    // A cyclic hierarchy has no leaves only because inheritance is broken; do
    // not emit a redundant queryability-floor error alongside the cycle.
    const cyclic = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'cyclic',
        entities: [
          {name: 'A', extends: ['B'], source: BQ_TABLE('a'), primary_key: ['id'], fields: [{name: 'id', expression: 'id'}]},
          {name: 'B', extends: ['A'], source: BQ_TABLE('b'), primary_key: ['id'], fields: [{name: 'id', expression: 'id'}]},
        ],
      }],
    }).models[0];
    expect(validateProfileCompleteness(
               cyclic, {
                 name: 'ops',
                 entities: [
                   {name: 'A', source: SP_TABLE('A'), primaryKey: ['Id'], fields: [{name: 'id', expression: 'Id'}]},
                   {name: 'B', source: SP_TABLE('B'), primaryKey: ['Id'], fields: [{name: 'id', expression: 'Id'}]},
                 ],
                 relationships: [],
               }, [], SPANNER_OPTS))
        .toEqual([]);
  });

  test('rejects relationships listed when touching an excluded entity and still requires bound relationships', () => {
    const model = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'sales',
        entities: [
          {
            name: 'orders',
            source: BQ_TABLE('orders'),
            primary_key: ['order_id'],
            fields: [
              {name: 'order_id', expression: 'order_id'},
              {name: 'customer_id', expression: 'customer_id'},
            ],
          },
          {
            name: 'customers',
            source: BQ_TABLE('customers'),
            primary_key: ['customer_id'],
            fields: [{name: 'customer_id', expression: 'customer_id'}],
          },
          {
            name: 'fulfillments',
            source: BQ_TABLE('fulfillments'),
            primary_key: ['fulfillment_id'],
            fields: [{name: 'fulfillment_id', expression: 'fulfillment_id'}],
          },
          {
            name: 'shipments',
            source: BQ_TABLE('shipments'),
            primary_key: ['shipment_id'],
            fields: [{name: 'shipment_id', expression: 'shipment_id'}],
          },
        ],
        relationships: [
          {
            name: 'orders_to_customers',
            from: 'orders',
            to: 'customers',
            from_columns: ['customer_id'],
            to_columns: ['customer_id'],
          },
          {
            name: 'fulfillments_to_orders',
            from: 'fulfillments',
            to: 'orders',
            from_columns: ['order_id'],
            to_columns: ['order_id'],
          },
          {
            name: 'orders_to_fulfillments',
            from: 'orders',
            to: 'fulfillments',
            from_columns: ['order_id'],
            to_columns: ['fulfillment_id'],
          },
          {
            name: 'fulfillments_to_shipments',
            from: 'fulfillments',
            to: 'shipments',
            from_columns: ['fulfillment_id'],
            to_columns: ['shipment_id'],
          },
          {
            name: 'fulfillments_self',
            from: 'fulfillments',
            to: 'fulfillments',
            from_columns: ['fulfillment_id'],
            to_columns: ['fulfillment_id'],
          },
          {
            name: 'orders_fulfillments_assoc',
            from: 'orders',
            to: 'fulfillments',
            from_columns: ['order_id'],
            to_columns: ['fulfillment_id'],
          },
        ],
      }],
    }).models[0];
    model.relationships!.find(r => r.name === 'orders_fulfillments_assoc')!.association = {
      dataSource: 'p.bq.orders_fulfillments',
      keys: [],
      sourceColumns: ['order_id'],
      destinationColumns: ['fulfillment_id'],
    };

    const spec: ProfileSpec = {
      name: 'ops',
      entities: [
        {
          name: 'orders',
          source: SP_TABLE('Orders'),
          primaryKey: ['OrderId'],
          fields: [
            {name: 'order_id', expression: 'OrderId'},
            {name: 'customer_id', expression: 'CustomerId'},
          ],
        },
        {
          name: 'customers',
          source: SP_TABLE('Customers'),
          primaryKey: ['CustomerId'],
          fields: [{name: 'customer_id', expression: 'CustomerId'}],
        },
      ],
      entitiesExclude: ['fulfillments', 'shipments'],
      relationships: [
        // Non-key toColumns on both sides proves consistency skips source and destination exclusions.
        {name: 'fulfillments_to_orders', fromColumns: ['OrderId'], toColumns: ['wrong_col']},
        {name: 'orders_to_fulfillments', fromColumns: ['OrderId'], toColumns: ['wrong_col']},
        {name: 'fulfillments_to_shipments', fromColumns: ['FId'], toColumns: ['SId']},
        {name: 'fulfillments_self', fromColumns: ['FId'], toColumns: ['FId']},
        {name: 'orders_fulfillments_assoc', fromColumns: ['OrderId'], toColumns: ['FId']},
      ],
    };
    const directProblems = profileProblems(model, spec);
    expect(directProblems).toEqual([
      "profile 'ops': relationship 'fulfillments_to_orders' references excluded entity 'fulfillments'; remove it from 'relationships'",
      "profile 'ops': relationship 'orders_to_fulfillments' references excluded entity 'fulfillments'; remove it from 'relationships'",
      "profile 'ops': relationship 'fulfillments_to_shipments' references excluded entities 'fulfillments', 'shipments'; remove it from 'relationships'",
      "profile 'ops': relationship 'fulfillments_self' references excluded entity 'fulfillments'; remove it from 'relationships'",
      "profile 'ops': relationship 'orders_fulfillments_assoc' references excluded entity 'fulfillments'; remove it from 'relationships'",
    ]);
    const errors = validateProfileCompleteness(model, spec);
    for (const p of directProblems) expect(errors).toContain(p);
    // Bound-to-bound relationship is still required.
    expect(errors).toContain(
        "profile 'ops': relationship 'orders_to_customers' has no join columns in this profile; a named profile states both 'from_columns' and 'to_columns' itself");
    // Consistency check skips relationships touching excluded entities.
    expect(validateProfileConsistency(model, [spec])).toEqual([]);

    // Omitting all excluded-endpoint relationships (including association) passes.
    const validSpec: ProfileSpec = {
      ...spec,
      relationships: [{name: 'orders_to_customers', fromColumns: ['CustomerId'], toColumns: ['CustomerId']}],
    };
    expect(validateProfileCompleteness(model, validSpec, [], SPANNER_OPTS)).toEqual([]);
  });

  test('requires metrics anchored to or referencing an excluded entity to be listed in metrics_exclude', () => {
    const model = salesModel();
    const spec: ProfileSpec = {
      name: 'ops',
      entities: [spannerOrdersBinding()],
      entitiesExclude: ['fulfillments'],
      relationships: [],
    };
    // With looked-up Spanner dialect (`dialect !== null`): exercises `if (dialect)`
    // missing-text skip on fulfillments.ship_cost and primary metric read path.
    const errors = validateProfileCompleteness(model, spec, [], SPANNER_OPTS);
    expect(errors).toContain(
        "profile 'ops': metric 'fulfillment_count' belongs to excluded entity 'fulfillments'; add 'fulfillment_count' to 'metrics_exclude'");
    expect(errors).toContain(
        "profile 'ops': metric 'total_ship_cost' belongs to excluded entity 'fulfillments'; add 'total_ship_cost' to 'metrics_exclude'");
    expect(errors).toContain(
        "profile 'ops': metric 'net_revenue' references excluded entity 'fulfillments'; add 'net_revenue' to 'metrics_exclude'");
    expect(errors.filter(e => e.includes('total_amount'))).toEqual([]);
    expect(errors.filter(e => e.includes('fulfillments.ship_cost') || e.includes('fulfillments.unbound_note')))
        .toEqual([]);

    // Without dialect lookup (`dialect === null`): candidate-dialect and all-text
    // fallbacks catch cross-entity metrics (including non-matching dialects and
    // multiple excluded entities), warn on unparseable SQL, and avoid false
    // warnings when a metric parses cleanly in one candidate dialect.
    const modelWithExtras: SemanticModel = {
      ...model,
      entities: [
        ...model.entities,
        {
          name: 'shipments',
          dataSource: 'p.bq.shipments',
          authoredSource: BQ_TABLE('shipments'),
          keys: ['shipment_id'],
          fields: [
            {name: 'shipment_id', expression: 'shipment_id'},
            {name: 'fee', expression: 'fee'},
          ],
        },
      ],
      metrics: [
        ...(model.metrics ?? []),
        {name: 'authored_only', authoredEntity: 'fulfillments', expression: 'COUNT(*)'},
        {name: 'bq_only_cross', dialects: [{dialect: 'BIGQUERY', expression: 'SUM(orders.amount) - SUM(fulfillments.ship_cost)'}]},
        {
          name: 'anchored_multi',
          entity: 'fulfillments',
          authoredEntity: 'fulfillments',
          expression: 'SUM(fulfillments.ship_cost) + SUM(shipments.fee)',
        },
        {
          name: 'unanchored_multi',
          expression: 'SUM(fulfillments.ship_cost) + SUM(shipments.fee)',
        },
        {name: 'unparseable', dialects: [{dialect: 'SPANNER', expression: 'AVG(orders.amount'}]},
      ],
    };
    const multiSpec: ProfileSpec = {
      ...spec,
      entitiesExclude: ['fulfillments', 'shipments'],
    };
    const warnings: string[] = [];
    const offlineErrors = validateProfileCompleteness(modelWithExtras, multiSpec, warnings);
    expect(offlineErrors).toContain(
        "profile 'ops': metric 'net_revenue' references excluded entity 'fulfillments'; add 'net_revenue' to 'metrics_exclude'");
    expect(offlineErrors).toContain(
        "profile 'ops': metric 'authored_only' belongs to excluded entity 'fulfillments'; add 'authored_only' to 'metrics_exclude'");
    expect(offlineErrors).toContain(
        "profile 'ops': metric 'bq_only_cross' references excluded entity 'fulfillments'; add 'bq_only_cross' to 'metrics_exclude'");
    expect(offlineErrors).toContain(
        "profile 'ops': metric 'anchored_multi' references excluded entities 'fulfillments', 'shipments'; add 'anchored_multi' to 'metrics_exclude'");
    expect(offlineErrors).toContain(
        "profile 'ops': metric 'unanchored_multi' references excluded entities 'fulfillments', 'shipments'; add 'unanchored_multi' to 'metrics_exclude'");
    expect(warnings).toContain(
        "profile 'ops': kcmd could not read the SQL of metric 'unparseable', " +
        'so the fields it reads were not checked');
  });

  test('skips self-reference cycles on excluded leaf entities but keeps cycles inherited by bound children', () => {
    const model = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'crm',
        entities: [
          {
            name: 'Account',
            source: BQ_TABLE('accounts'),
            primary_key: ['id'],
            fields: [
              {name: 'id', expression: 'id'},
              {
                name: 'a',
                expression: {
                  dialects: [
                    {dialect: 'BIGQUERY', expression: 'col_a'},
                    {dialect: 'SPANNER', expression: 'Account.b + 1'},
                  ],
                },
              },
              {
                name: 'b',
                expression: {
                  dialects: [
                    {dialect: 'BIGQUERY', expression: 'col_b'},
                    {dialect: 'SPANNER', expression: 'Account.a + 1'},
                  ],
                },
              },
            ],
          },
          {
            name: 'VipAccount',
            extends: ['Account'],
            source: BQ_TABLE('vip_accounts'),
            primary_key: ['id'],
            fields: [{name: 'tier', expression: 'tier'}],
          },
          {
            name: 'ExcludedLeaf',
            source: BQ_TABLE('excluded_leaf'),
            primary_key: ['id'],
            fields: [
              {name: 'id', expression: 'id'},
              {
                name: 'x',
                expression: {
                  dialects: [
                    {dialect: 'BIGQUERY', expression: 'col_x'},
                    {dialect: 'SPANNER', expression: 'ExcludedLeaf.y + 1'},
                  ],
                },
              },
              {
                name: 'y',
                expression: {
                  dialects: [
                    {dialect: 'BIGQUERY', expression: 'col_y'},
                    {dialect: 'SPANNER', expression: 'ExcludedLeaf.x + 1'},
                  ],
                },
              },
            ],
          },
        ],
      }],
    }).models[0];

    const spec: ProfileSpec = {
      name: 'ops',
      entities: [{
        name: 'VipAccount',
        source: SP_TABLE('VipAccounts'),
        primaryKey: ['Id'],
        fields: [
          {name: 'id', expression: 'Id'},
          {name: 'tier', expression: 'Tier'},
        ],
      }],
      entitiesExclude: ['Account', 'ExcludedLeaf'],
      relationships: [],
    };
    const errors = validateProfileCompleteness(model, spec, [], SPANNER_OPTS);
    expect(errors.some(e => e.includes("field 'Account.a' names itself through 'Account.b'")))
        .toBe(true);
    expect(errors.some(e => e.includes('ExcludedLeaf'))).toBe(false);
  });

  test('parses and validates entities_exclude in 0.3.0 models under KCMD_OSSIE_0_3=1', () => {
    withOssie03('1', () => {
      const model = fromDocument({
        version: '0.3.0.dev0/google',
        name: 'sales',
        entities: [
          {
            name: 'orders',
            source: BQ_TABLE('orders'),
            primary_key: ['order_id'],
            fields: [
              {name: 'order_id', expression: {sql: 'order_id'}},
              {name: 'amount', expression: {sql: 'amount'}},
              {name: 'fulfillment_id', expression: {sql: 'fulfillment_id'}},
            ],
          },
          {
            name: 'fulfillments',
            source: BQ_TABLE('fulfillments'),
            primary_key: ['fulfillment_id'],
            fields: [
              {name: 'fulfillment_id', expression: {sql: 'fulfillment_id'}},
              {name: 'cost', expression: {sql: 'cost'}},
            ],
            metrics: [
              {name: 'avg_cost', expression: {sql: 'AVG(cost)'}},
            ],
          },
        ],
        relationships: [{
          name: 'orders_to_fulfillments',
          from: 'orders',
          to: 'fulfillments',
          from_columns: ['fulfillment_id'],
          to_columns: ['fulfillment_id'],
        }],
        metrics: [
          {
            name: 'total_amount',
            expression: {
              sql: 'SUM(orders.amount)',
              nonportable_dialects: [{dialect: 'SPANNER', expression: 'SUM(orders.amount)'}],
            },
          },
          {name: 'net_rev', expression: {sql: 'SUM(orders.amount) - SUM(FULFILLMENTS.cost)'}},
        ],
      }).models[0];

      const validProfile = profileSpecOf(yaml.parse(`name: ops
entities:
  - name: orders
    source: "${SP_TABLE('Orders')}"
    primary_key: [order_id]
    fields:
      - name: order_id
        expression:
          sql: OrderId
          nonportable_dialects: [{dialect: SPANNER, expression: OrderId}]
      - name: amount
        expression:
          sql: Amount
          nonportable_dialects: [{dialect: SPANNER, expression: Amount}]
    fields_exclude: [fulfillment_id]
entities_exclude: [fulfillments]
metrics_exclude: [net_rev, fulfillments.avg_cost]
`), 'ops', {version: '0.3.0.dev0/google'});
      expect(validateProfileCompleteness(model, validProfile, [], SPANNER_OPTS)).toEqual([]);

      const missingMetric = {...validProfile, metricsExclude: undefined};
      const expectedMissing = [
        "profile 'ops': metric 'fulfillments.avg_cost' belongs to excluded entity 'fulfillments'; add 'fulfillments.avg_cost' to 'metrics_exclude'",
        "profile 'ops': metric 'net_rev' references excluded entity 'fulfillments'; add 'net_rev' to 'metrics_exclude'",
      ];
      expect(validateProfileCompleteness(model, missingMetric, [], SPANNER_OPTS))
          .toEqual(expectedMissing);

      // Undeployed 0.3.0 profile (`refusesMissingText: false`): no spurious
      // missing-text warnings for excluded-entity metrics, while bound metrics
      // lacking a profile dialect still warn.
      const undeployedWarnings: string[] = [];
      expect(validateProfileCompleteness(
                 model, missingMetric, undeployedWarnings,
                 {...SPANNER_OPTS, refusesMissingText: false}))
          .toEqual(expectedMissing);
      expect(undeployedWarnings).toEqual([]);

      const modelWithBoundSqlOnly: SemanticModel = {
        ...model,
        metrics: [
          ...model.metrics,
          {name: 'orders_sql_only', sql: 'SUM(orders.amount)'},
        ],
      };
      const boundWarnings: string[] = [];
      expect(validateProfileCompleteness(
                 modelWithBoundSqlOnly, validProfile, boundWarnings,
                 {...SPANNER_OPTS, refusesMissingText: false}))
          .toEqual([]);
      expect(boundWarnings).toEqual([
        "profile 'ops': metric 'orders_sql_only' has no expression for SPANNER or ANSI_SQL, and this profile's sources are SPANNER; give it one, add one with 'kcmd import <file> --input first-party --flavor google --transpile', or add it to 'metrics_exclude'",
      ]);

      // An excluded entity's base-model assumed-dialect source must not suppress
      // Spanner transpile advice on surviving verified Spanner entities.
      const assumedDb = 'spanner.googleapis.com/projects/p/instances/i/databases/assumed';
      const withAssumedExcluded: SemanticModel = {
        ...modelWithBoundSqlOnly,
        entities: modelWithBoundSqlOnly.entities.map(
            e => e.name === 'fulfillments' ?
                {...e, dataSource: `${assumedDb}/tables/Fulfillments`, authoredSource: `${assumedDb}/tables/Fulfillments`} :
                e),
      };
      const assumedWarnings: string[] = [];
      expect(validateProfileCompleteness(
                 withAssumedExcluded, validProfile, assumedWarnings,
                 {...SPANNER_OPTS, assumedDialects: new Set([assumedDb]), refusesMissingText: false}))
          .toEqual([]);
      expect(assumedWarnings).toEqual(boundWarnings);

      // Also verify offline (`dialect === null`) fallback for 0.3.0.
      expect(validateProfileCompleteness(model, missingMetric))
          .toEqual(expectedMissing);

      // 0.3.0 quoted-matching and 3-part sql path rules:
      // - OSSIE_SQL uses upper-case quoted matching and ossieColumns (so a
      //   3-part path is not misread as an entity-qualified column).
      // - An ANSI_SQL fallback run under SPANNER keeps exact quoted matching
      //   (via expressionDialectFor), whereas a native SPANNER entry uses
      //   anyCase quoted matching.
      const quotedModel: SemanticModel = {
        ...model,
        metrics: [
          ...model.metrics,
          {name: 'ossie_upper_quoted', sql: 'SUM(orders.amount) + SUM("FULFILLMENTS".cost)'},
          {name: 'ossie_agg_excluded', sql: 'SUM(orders.amount) - AGG(fulfillments.avg_cost)'},
          {name: 'ossie_agg_quoted', sql: 'AGG("FULFILLMENTS"."AVG_COST")'},
          {
            name: 'ossie_agg_with_bq_count',
            sql: 'AGG(fulfillments.avg_cost)',
            dialects: [{dialect: 'BIGQUERY', expression: 'COUNT(*)'}],
          },
          {name: 'ossie_three_part', sql: 'SUM(orders.amount) + SUM(fulfillments.addr.cost)'},
          {
            name: 'ansi_exact_match',
            dialects: [{dialect: 'ANSI_SQL', expression: 'SUM(orders.amount) + SUM(`fulfillments`.cost)'}],
          },
          {
            name: 'ansi_wrong_case',
            dialects: [{dialect: 'ANSI_SQL', expression: 'SUM(orders.amount) + SUM(`FULFILLMENTS`.cost)'}],
          },
          {
            name: 'spanner_any_case',
            dialects: [{dialect: 'SPANNER', expression: 'SUM(orders.amount) + SUM(`FULFILLMENTS`.cost)'}],
          },
        ],
      };
      const quotedExpected = [
        "profile 'ops': metric 'fulfillments.avg_cost' belongs to excluded entity 'fulfillments'; add 'fulfillments.avg_cost' to 'metrics_exclude'",
        "profile 'ops': metric 'net_rev' references excluded entity 'fulfillments'; add 'net_rev' to 'metrics_exclude'",
        "profile 'ops': metric 'ossie_upper_quoted' references excluded entity 'fulfillments'; add 'ossie_upper_quoted' to 'metrics_exclude'",
        "profile 'ops': metric 'ossie_agg_excluded' references excluded entity 'fulfillments'; add 'ossie_agg_excluded' to 'metrics_exclude'",
        "profile 'ops': metric 'ossie_agg_quoted' belongs to excluded entity 'fulfillments'; add 'ossie_agg_quoted' to 'metrics_exclude'",
        "profile 'ops': metric 'ossie_agg_with_bq_count' belongs to excluded entity 'fulfillments'; add 'ossie_agg_with_bq_count' to 'metrics_exclude'",
        "profile 'ops': metric 'ansi_exact_match' references excluded entity 'fulfillments'; add 'ansi_exact_match' to 'metrics_exclude'",
        "profile 'ops': metric 'spanner_any_case' references excluded entity 'fulfillments'; add 'spanner_any_case' to 'metrics_exclude'",
      ];
      // Online (`dialect === 'SPANNER'`): ossie_three_part gets missing-dialect
      // error (not excluded-entity error), while ossie_upper_quoted suppresses
      // missing-dialect and reports excluded entity.
      const onlineQuotedErrors = validateProfileCompleteness(
          quotedModel, missingMetric, [], SPANNER_OPTS);
      expect(onlineQuotedErrors).toEqual([
        "profile 'ops': metric 'ossie_three_part' has no expression for SPANNER or ANSI_SQL, and this profile's sources are SPANNER; give it one, add one with 'kcmd import <file> --input first-party --flavor google --transpile', or add it to 'metrics_exclude'",
        ...quotedExpected,
      ]);
      // Offline (`dialect === null`): excludedRead fallback applies the same
      // ossieColumns and expressionDialectFor quoted-matching rules.
      expect(validateProfileCompleteness(quotedModel, missingMetric))
          .toEqual(quotedExpected);
    });
  });

  test('skips missing-dialect errors and transpile advice for 0.2.0dev metrics on excluded entities', () => {
    const model = salesModel();
    const withDialectOnly: SemanticModel = {
      ...model,
      metrics: [
        ...(model.metrics ?? []),
        {
          name: 'bq_only_anchored',
          entity: 'fulfillments',
          authoredEntity: 'fulfillments',
          dialects: [{dialect: 'BIGQUERY', expression: 'COUNT(*)'}],
        },
        {
          name: 'bq_only_cross',
          dialects: [{
            dialect: 'BIGQUERY',
            expression: 'SUM(orders.amount) - SUM(fulfillments.ship_cost)',
          }],
        },
        {
          name: 'sf_only_cross',
          importedExpression: 'SUM(orders.amount) - SUM(fulfillments.ship_cost)',
          importedDialect: 'SNOWFLAKE',
          dialects: [{
            dialect: 'SNOWFLAKE',
            expression: 'SUM(orders.amount) - SUM(fulfillments.ship_cost)',
          }],
        },
        {
          name: 'sf_only_bound',
          importedExpression: 'SUM(orders.amount)',
          importedDialect: 'SNOWFLAKE',
          dialects: [{dialect: 'SNOWFLAKE', expression: 'SUM(orders.amount)'}],
        },
      ],
    };

    const spannerSpec: ProfileSpec = {
      name: 'ops',
      entities: [spannerOrdersBinding()],
      entitiesExclude: ['fulfillments'],
      relationships: [],
    };
    const spannerErrors = validateProfileCompleteness(
        withDialectOnly, spannerSpec, [], SPANNER_OPTS);
    expect(spannerErrors).toEqual([
      "profile 'ops': metric 'sf_only_bound' has no expression for SPANNER or ANSI_SQL, and this profile's sources are SPANNER; give it one, or add it to 'metrics_exclude'",
      "profile 'ops': metric 'fulfillment_count' belongs to excluded entity 'fulfillments'; add 'fulfillment_count' to 'metrics_exclude'",
      "profile 'ops': metric 'total_ship_cost' belongs to excluded entity 'fulfillments'; add 'total_ship_cost' to 'metrics_exclude'",
      "profile 'ops': metric 'net_revenue' references excluded entity 'fulfillments'; add 'net_revenue' to 'metrics_exclude'",
      "profile 'ops': metric 'bq_only_anchored' belongs to excluded entity 'fulfillments'; add 'bq_only_anchored' to 'metrics_exclude'",
      "profile 'ops': metric 'bq_only_cross' references excluded entity 'fulfillments'; add 'bq_only_cross' to 'metrics_exclude'",
      "profile 'ops': metric 'sf_only_cross' references excluded entity 'fulfillments'; add 'sf_only_cross' to 'metrics_exclude'",
    ]);

    const bqSpec: ProfileSpec = {
      name: 'bq_ops',
      entities: [{
        name: 'orders',
        source: BQ_TABLE('ops_orders'),
        primaryKey: ['order_id'],
        fields: [
          {name: 'order_id', expression: 'order_id'},
          {name: 'amount', expression: 'amount'},
        ],
      }],
      entitiesExclude: ['fulfillments'],
      relationships: [],
    };
    const bqErrors = validateProfileCompleteness(withDialectOnly, bqSpec);
    expect(bqErrors.filter(e => e.includes('sf_only_cross'))).toEqual([
      "profile 'bq_ops': metric 'sf_only_cross' references excluded entity 'fulfillments'; add 'sf_only_cross' to 'metrics_exclude'",
    ]);
    expect(bqErrors.some(e => e.includes("metric 'sf_only_bound' has no expression for BIGQUERY")))
        .toBe(true);
  });

  test('bindingJoinKeyWarnings skips 0.3.0 relationships touching excluded entities', () => {
    withOssie03('1', () => {
      const model = fromDocument({
        version: '0.3.0.dev0/google',
        name: 'sales',
        entities: [
          {
            name: 'orders',
            source: BQ_TABLE('orders'),
            primary_key: ['order_id'],
            fields: [
              {name: 'order_id', expression: {sql: 'order_id'}},
              {name: 'customer_code', expression: {sql: 'customer_code'}},
              {name: 'fulfillment_code', expression: {sql: 'fulfillment_code'}},
            ],
          },
          {
            name: 'customers',
            source: BQ_TABLE('customers'),
            primary_key: ['customer_id'],
            fields: [
              {name: 'customer_id', expression: {sql: 'customer_id'}},
              {name: 'customer_code', expression: {sql: 'customer_code'}},
            ],
          },
          {
            name: 'fulfillments',
            source: BQ_TABLE('fulfillments'),
            primary_key: ['fulfillment_id'],
            fields: [
              {name: 'fulfillment_id', expression: {sql: 'fulfillment_id'}},
              {name: 'fulfillment_code', expression: {sql: 'fulfillment_code'}},
              {name: 'order_code', expression: {sql: 'order_code'}},
            ],
          },
        ],
        relationships: [
          {
            name: 'orders_to_customers',
            from: 'orders',
            to: 'customers',
            from_columns: ['customer_code'],
            to_columns: ['customer_code'],
          },
          {
            name: 'orders_to_fulfillments',
            from: 'orders',
            to: 'fulfillments',
            from_columns: ['fulfillment_code'],
            to_columns: ['fulfillment_code'],
          },
          {
            name: 'fulfillments_to_orders',
            from: 'fulfillments',
            to: 'orders',
            from_columns: ['order_code'],
            to_columns: ['customer_code'],
          },
        ],
      }).models[0];

      const spec: ProfileSpec = {
        name: 'ops',
        entities: [
          {name: 'orders', source: SP_TABLE('Orders')},
          {name: 'customers', source: SP_TABLE('Customers')},
        ],
        entitiesExclude: ['fulfillments'],
        relationships: [],
      };
      const warnings = bindingJoinKeyWarnings(
          model, 'sales.yaml', {spec, label: 'sales.profile.ops.yaml'});
      expect(warnings.some(w => w.includes('orders_to_fulfillments'))).toBe(false);
      expect(warnings.some(w => w.includes('fulfillments_to_orders'))).toBe(false);
      expect(warnings.some(w => w.includes('orders_to_customers'))).toBe(true);
    });
  });

  test('metric entity inference during completeness ignores excluded entities base-model sources', () => {
    const ALLOYDB_TABLE = (t: string) =>
        `alloydb.googleapis.com/projects/p/locations/us/clusters/c/databases/db/schemas/public/tables/${t}`;
    const model = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'sales',
        entities: [
          {
            name: 'orders',
            source: ALLOYDB_TABLE('orders'),
            primary_key: ['order_id'],
            fields: [
              {name: 'order_id', expression: 'order_id'},
              {name: 'flags', expression: 'flags'},
              {name: 'secret', expression: 'secret'},
            ],
          },
          {
            name: 'fulfillments',
            source: ALLOYDB_TABLE('fulfillments'),
            primary_key: ['fulfillment_id'],
            fields: [{name: 'fulfillment_id', expression: 'fulfillment_id'}],
          },
        ],
        metrics: [{
          name: 'flagged_secret',
          // Hex literal `0x1` parses in BigQuery, not in the generic/PostgreSQL parser.
          expression: 'SUM(orders.flags & 0x1) + SUM(secret)',
        }],
      }],
    }).models[0];

    const spec: ProfileSpec = {
      name: 'bq',
      entities: [{
        name: 'orders',
        source: BQ_TABLE('orders'),
        primaryKey: ['order_id'],
        fields: [
          {name: 'order_id', expression: 'order_id'},
          {name: 'flags', expression: 'flags'},
        ],
        fieldsExclude: ['secret'],
      }],
      entitiesExclude: ['fulfillments'],
      relationships: [],
    };
    expect(validateProfileCompleteness(model, spec)).toContain(
        "profile 'bq': metric 'flagged_secret' reaches 'orders.secret', which this profile excludes; add 'flagged_secret' to 'metrics_exclude'");
  });

  test('applies non-empty entities_exclude and emits excludedInProfiles for Knowledge Catalog push and pull', () => {
    const model = salesModel();
    const partial: ProfileSpec = {
      name: 'ops',
      entities: [spannerOrdersBinding()],
      entitiesExclude: ['fulfillments'],
      relationships: [],
      metricsExclude: '*',
    };
    const applied = applyProfile(model, partial);
    expect(applied.excludedEntities).toEqual(['fulfillments']);
    const appliedFulfillments = applied.entities.find(e => e.name === 'fulfillments')!;
    expect(appliedFulfillments.dataSource).toBe('');
    expect(appliedFulfillments.keys).toEqual([]);

    const fileRes = applyProfileFile(
        model,
        `name: ops\nentities:\n  - name: orders\n    source: "${SP_TABLE('Orders')}"\nentities_exclude: [fulfillments]\n`,
        'ops');
    expect(fileRes).toMatchObject({
      model: {excludedEntities: ['fulfillments']},
    });

    // Invalid names are still rejected when applying a profile.
    const badName: ProfileSpec = {...partial, entitiesExclude: ['ghost']};
    expect(() => applyProfile(model, badName)).toThrow(
        "profile 'ops': entity 'ghost' in 'entities_exclude' is not in the logical model");

    // Empty entities_exclude is a no-op and passes applyProfile / applyProfileFile.
    const emptyExclude: ProfileSpec = {
      name: 'ops',
      entities: [spannerOrdersBinding()],
      entitiesExclude: [],
      relationships: [],
    };
    expect(applyProfile(model, emptyExclude).entities.map(e => e.name))
        .toEqual(model.entities.map(e => e.name));
    const emptyFileRes = applyProfileFile(
        model,
        `name: ops\nentities:\n  - name: orders\n    source: "${SP_TABLE('Orders')}"\nentities_exclude: []\n`,
        'ops');
    expect('error' in emptyFileRes).toBe(false);

    // Knowledge Catalog push validation, emitter, and pull catalogForm all
    // accept non-empty entities_exclude and round-trip excludedInProfiles.
    expect(validatePushRequirements([{document: 'sales.yaml', model: {...model, profiles: [partial]}}])
               .filter(e => e.includes('entities_exclude')))
        .toEqual([]);
    const prunedPartial = pruneUnavailable(applied, 'ops').model;
    expect(validatePushRequirements(
               [{document: 'sales.yaml', model: {...prunedPartial, profiles: [partial]}}],
               {fieldsPruned: true})
               .filter(e => e.includes('entities_exclude')))
        .toEqual([]);
    expect(validatePushRequirements([{document: 'sales.yaml', model: {...model, profiles: [emptyExclude]}}])
               .filter(e => e.includes('entities_exclude')))
        .toEqual([]);

    const kcOpts = {project: 'dest-proj', location: 'us', entryGroup: 'eg'};
    const generated = generateCatalogResources({...model, profiles: [partial]}, kcOpts);
    const aspectKey = 'dataplex-types.global.semantic-entity';
    const fulfillmentsEntry =
        generated.entries.find(e => e.name.endsWith('/entities/fulfillments'))!;
    const ordersEntry =
        generated.entries.find(e => e.name.endsWith('/entities/orders'))!;
    expect(fulfillmentsEntry.aspects![aspectKey].data!.excludedInProfiles).toEqual(['ops']);
    expect(fulfillmentsEntry.aspects![aspectKey].data!.profiles).toBeUndefined();
    expect(ordersEntry.aspects![aspectKey].data!.excludedInProfiles).toBeUndefined();
    const emptyGenerated = generateCatalogResources({...model, profiles: [emptyExclude]}, kcOpts);
    expect(emptyGenerated.entries
               .find(e => e.name.endsWith('/entities/fulfillments'))!
               .aspects![aspectKey]
               .data!.excludedInProfiles)
        .toBeUndefined();

    const modelText = `version: "0.2.0.dev0/google"
semantic_model:
  - name: sales
    entities:
      - name: orders
        source: "${BQ_TABLE('orders')}"
        primary_key: [order_id]
        fields: [{name: order_id, expression: order_id}]
      - name: fulfillments
        source: "${BQ_TABLE('fulfillments')}"
        primary_key: [fulfillment_id]
        fields: [{name: fulfillment_id, expression: fulfillment_id}]
`;
    const pullRes = catalogForm(
        {name: 'sales.yaml', text: modelText},
        () => [{
          name: 'ops',
          fileName: 'sales.profile.ops.yaml',
          text: `name: ops\nentities:\n  - name: orders\n    source: "${BQ_TABLE('ops_orders')}"\n    primary_key: [order_id]\nentities_exclude: [fulfillments]\n`,
        }],
        kcOpts);
    expect('model' in pullRes && pullRes.model.profiles).toEqual([{
      name: 'ops',
      entities: [{
        name: 'orders',
        source: BQ_TABLE('ops_orders'),
        primaryKey: ['order_id'],
      }],
      entitiesExclude: ['fulfillments'],
      relationships: [],
    }]);
    const pullEmptyRes = catalogForm(
        {name: 'sales.yaml', text: modelText},
        () => [{
          name: 'ops',
          fileName: 'sales.profile.ops.yaml',
          text: `name: ops\nentities:\n  - name: orders\n    source: "${BQ_TABLE('ops_orders')}"\n    primary_key: [order_id]\nentities_exclude: []\n`,
        }],
        kcOpts);
    expect('model' in pullEmptyRes && pullEmptyRes.model.profiles?.[0].entitiesExclude)
        .toBeUndefined();
  });

  test('validatePushRequirements skips excluded-endpoint joins and excluded metrics on unpruned applied BigQuery models while still validating surviving ones', () => {
    withOssie03('1', () => {
      const base = loadModels(`version: "0.3.0.dev0/google"
name: commerce
deployments:
  - {name: bq, target: "bigquery.googleapis.com/projects/p/datasets/bq/propertyGraphs/commerce"}
entities:
  - name: orders
    source: ${BQ_TABLE('orders')}
    primary_key: [order_id]
    fields:
      - {name: order_id, expression: {sql: order_id}}
      - {name: cust_id, expression: {sql: cust_id}}
      - {name: amount, expression: {sql: amount}}
  - name: customers
    source: ${BQ_TABLE('customers')}
    primary_key: [cust_id]
    fields:
      - {name: cust_id, expression: {sql: cust_id}}
  - name: fulfillments
    source: ${BQ_TABLE('fulfillments')}
    primary_key: [fulfillment_id]
    fields:
      - {name: fulfillment_id, expression: {sql: fulfillment_id}}
      - {name: order_id, expression: {sql: order_id}}
      - {name: cost, expression: {sql: cost}}
    metrics:
      - name: spanner_only_cost
        expression: {nonportable_dialects: [{dialect: SPANNER, expression: "SUM(cost)"}]}
relationships:
  - {name: order_customer, from: orders, to: customers, from_columns: [cust_id], to_columns: [cust_id]}
  - {name: order_fulfillments, from: fulfillments, to: orders, from_columns: [order_id], to_columns: [order_id]}
metrics:
  - name: cross_excluded
    expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "SUM(orders.amount) - SUM(fulfillments.cost)"}]}
`).models[0];
      const partial: ProfileSpec = {
        name: 'lite',
        entities: [
          {
            name: 'orders',
            source: BQ_TABLE('orders_lite'),
            fields: [
              {name: 'order_id', sql: 'order_id'},
              {name: 'cust_id', sql: 'cust_id'},
              {name: 'amount', sql: 'amount'},
            ],
          },
          {
            name: 'customers',
            source: BQ_TABLE('customers_lite'),
            fields: [{name: 'cust_id', sql: 'cust_id'}],
          },
        ],
        entitiesExclude: ['fulfillments'],
        relationships: [{name: 'order_customer', fromColumns: ['cust_id'], toColumns: ['cust_id']}],
      };
      const applied = applyProfile(base, partial);
      expect(validatePushRequirements([{document: 'commerce.yaml', model: applied}])).toEqual([]);

      // Surviving relationship without join fields and surviving unplaceable
      // metric still fail validation.
      const broken = structuredClone(applied);
      broken.relationships[0].source.columns = [];
      broken.relationships[0].destination.columns = [];
      broken.metrics.push({
        name: 'unanchored_const',
        dialects: [{dialect: 'BIGQUERY', expression: 'COUNT(*)'}],
      });
      const errs = validatePushRequirements([{document: 'commerce.yaml', model: broken}]);
      expect(errs.some(e => e.includes("relationship 'order_customer'") && e.includes('no join fields'))).toBe(true);
      expect(errs.some(e => e.includes("metric 'unanchored_const'") && e.includes('does not resolve to a single entity'))).toBe(true);
    });
  });
});

describe('entities_exclude binding and pruning', () => {
  const BQ_TABLE = (t: string) =>
      `bigquery.googleapis.com/projects/p/datasets/bq/tables/${t}`;
  const SP_DB = 'spanner.googleapis.com/projects/p/instances/i/databases/ops';
  const SP_TABLE = (t: string) => `${SP_DB}/tables/${t}`;
  const SPANNER_LOAD = {sourceDialects: new Map([[SP_DB, 'SPANNER']])};
  const ALLOY_DB = 'alloydb.googleapis.com/projects/p/locations/us/clusters/c/databases/d';
  const ALLOY_TABLE = (t: string) => `${ALLOY_DB}/schemas/public/tables/${t}`;
  const ALLOY_LOAD = {sourceDialects: new Map([[ALLOY_DB, 'POSTGRES']])};

  function hierarchyModel(): SemanticModel {
    const model = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'commerce',
        entities: [
          {
            name: 'Base',
            abstract: true,
            fields: [{name: 'created_at', expression: 'created_at'}],
          },
          {
            name: 'orders',
            source: BQ_TABLE('orders'),
            primary_key: ['order_id'],
            unique_keys: [['order_code']],
            fields: [
              {name: 'order_id', expression: 'order_id'},
              {name: 'order_code', expression: 'order_code'},
              {name: 'amount', expression: 'amount'},
            ],
          },
          {
            name: 'fulfillments',
            source: BQ_TABLE('fulfillments'),
            primary_key: ['fulfillment_id'],
            unique_keys: [['tracking_no']],
            fields: [
              {name: 'fulfillment_id', expression: 'fulfillment_id'},
              {name: 'tracking_no', expression: 'tracking_no'},
              {name: 'ship_cost', expression: 'ship_cost'},
              {name: 'unbound_note'},
            ],
          },
          {
            name: 'GrandAccount',
            extends: ['Base'],
            source: BQ_TABLE('grand_accounts'),
            primary_key: ['id'],
            fields: [
              {name: 'id', expression: 'id'},
              {name: 'region', expression: 'region'},
            ],
          },
          {
            name: 'Account',
            extends: ['GrandAccount'],
            source: BQ_TABLE('accounts'),
            primary_key: ['id'],
            fields: [
              {name: 'label', expression: 'label'},
              {name: 'display_name', expression: "CONCAT('VIP: ', Account.label)"},
            ],
          },
          {
            name: 'VipAccount',
            extends: ['Account'],
            source: BQ_TABLE('vip_accounts'),
            primary_key: ['id'],
            fields: [{name: 'tier', expression: 'tier'}],
          },
          {
            name: 'LegacyAccount',
            extends: ['Base'],
            source: BQ_TABLE('legacy_accounts'),
            primary_key: ['id'],
            fields: [{name: 'id', expression: 'id'}],
          },
          {
            name: 'LegacyVip',
            extends: ['LegacyAccount'],
            source: BQ_TABLE('legacy_vips'),
            primary_key: ['id'],
            fields: [{name: 'code', expression: 'code'}],
          },
        ],
        relationships: [
          {
            name: 'orders_to_vip',
            from: 'orders',
            to: 'VipAccount',
            from_columns: ['order_id'],
            to_columns: ['id'],
          },
          {
            name: 'orders_to_fulfillments',
            from: 'orders',
            to: 'fulfillments',
            from_columns: ['order_id'],
            to_columns: ['fulfillment_id'],
          },
          {
            name: 'orders_fulfillments_mn',
            from: 'orders',
            to: 'fulfillments',
            from_columns: ['order_id'],
            to_columns: ['fulfillment_id'],
          },
          {
            name: 'orders_to_account',
            from: 'orders',
            to: 'Account',
            from_columns: ['order_id'],
            to_columns: ['id'],
          },
          {
            name: 'fulfillments_to_legacy',
            from: 'fulfillments',
            to: 'LegacyVip',
            from_columns: ['fulfillment_id'],
            to_columns: ['id'],
          },
          {
            name: 'fulfillments_self',
            from: 'fulfillments',
            to: 'fulfillments',
            from_columns: ['fulfillment_id'],
            to_columns: ['fulfillment_id'],
          },
        ],
        metrics: [
          {name: 'total_amount', entity: 'orders', expression: 'SUM(orders.amount)'},
          {name: 'account_count', entity: 'Account', expression: 'COUNT(*)'},
          {
            name: 'net_revenue',
            expression: 'SUM(orders.amount) - SUM(fulfillments.ship_cost)',
          },
          {
            name: 'bq_only_cross',
            expression: {
              dialects: [{
                dialect: 'BIGQUERY',
                expression: 'SUM(orders.amount) - SUM(fulfillments.ship_cost)',
              }],
            },
          },
          {
            name: 'two_excluded',
            expression: 'SUM(fulfillments.ship_cost) + COUNT(LegacyVip.code)',
          },
          {
            name: 'anchored_and_other_excluded',
            entity: 'Account',
            expression: 'COUNT(Account.label) + SUM(fulfillments.ship_cost)',
          },
        ],
      }],
    }).models[0];
    model.relationships!.find(r => r.name === 'orders_fulfillments_mn')!.association = {
      dataSource: 'p.bq.orders_fulfillments',
      keys: [],
      sourceColumns: ['order_id'],
      destinationColumns: ['fulfillment_id'],
    };
    return model;
  }

  function spannerPartialProfile(): ProfileSpec {
    return {
      name: 'ops',
      entities: [
        {
          name: 'orders',
          source: SP_TABLE('Orders'),
          primaryKey: ['OrderId'],
          uniqueKeys: [['OrderCode']],
          fields: [
            {name: 'order_id', expression: 'OrderId'},
            {name: 'order_code', expression: 'OrderCode'},
            {name: 'amount', expression: 'Amount'},
          ],
        },
        {
          name: 'VipAccount',
          source: SP_TABLE('VipAccounts'),
          primaryKey: ['Id'],
          fields: [
            {name: 'created_at', expression: 'CreatedAt'},
            {name: 'id', expression: 'Id'},
            {name: 'region', expression: 'Region'},
            {name: 'label', expression: 'Label'},
            {name: 'tier', expression: 'Tier'},
          ],
        },
      ],
      entitiesExclude: ['fulfillments', 'GrandAccount', 'Account', 'LegacyAccount', 'LegacyVip'],
      relationships: [
        {name: 'orders_to_vip', fromColumns: ['OrderId'], toColumns: ['Id']},
      ],
    };
  }

  test('applyBindings clears physical bindings on excluded entities, records excludedEntities, and preserves parent fields', () => {
    const base = hierarchyModel();
    const beforeSnapshot = structuredClone(base);
    const spec: ProfileSpec = {
      ...spannerPartialProfile(),
      // Overlap ('orders'), abstract ('Base'), and unknown ('ghost') must not
      // be cleared or recorded in out.excludedEntities.
      entitiesExclude: [
        'fulfillments', 'GrandAccount', 'Account', 'LegacyAccount', 'LegacyVip',
        'orders', 'Base', 'ghost',
      ],
    };

    const {model: applied, errors} = applyBindings(base, spec, {load: SPANNER_LOAD});
    expect(errors).toEqual([]);
    expect(base).toEqual(beforeSnapshot);
    expect(applied.excludedEntities).toEqual([
      'fulfillments', 'GrandAccount', 'Account', 'LegacyAccount', 'LegacyVip',
    ]);
    expect(sourcesDialect(applied)).toBe('SPANNER');

    const fulfillments = applied.entities.find(e => e.name === 'fulfillments')!;
    expect(fulfillments.dataSource).toBe('');
    expect(fulfillments.authoredSource).toBeUndefined();
    expect(fulfillments.sourceDialect).toBeUndefined();
    expect(fulfillments.keys).toEqual([]);
    expect(fulfillments.uniqueKeys).toBeUndefined();
    expect(fulfillments.fields.every(f => !isFieldBound(f))).toBe(true);

    // Incident relationships have join columns and association dataSource cleared.
    const ordersToFulfillments =
        applied.relationships.find(r => r.name === 'orders_to_fulfillments')!;
    expect(ordersToFulfillments.source.columns).toEqual([]);
    expect(ordersToFulfillments.destination.columns).toEqual([]);
    const assocRel = applied.relationships.find(r => r.association)!;
    expect(assocRel.source.columns).toEqual([]);
    expect(assocRel.destination.columns).toEqual([]);
    expect(assocRel.association!.dataSource).toBe('');

    // Overlapping 'orders' stays bound to Spanner.
    const orders = applied.entities.find(e => e.name === 'orders')!;
    expect(orders.authoredSource).toBe(SP_TABLE('Orders'));
    expect(orders.keys).toEqual(['OrderId']);

    // Excluded parent 'Account' strips physical column binding 'label' while
    // keeping logical field-only expression 'display_name' for VipAccount.
    const account = applied.entities.find(e => e.name === 'Account')!;
    expect(account.dataSource).toBe('');
    expect(isFieldBound(account.fields.find(f => f.name === 'label')!)).toBe(false);
    expect(isFieldBound(account.fields.find(f => f.name === 'display_name')!)).toBe(true);
    const resolvedVip = resolveInheritance(applied).model.entities
        .find(e => e.name === 'VipAccount')!;
    expect(resolvedVip.fields.map(f => f.name)).toContain('display_name');

    // When VipAccount omits inherited physical column 'label' from excluded
    // parent 'Account', completeness still points to 'Account's column binding,
    // inheritance does not leak 'Account's default column, and pruning flags
    // VipAccount.label as unbound (and cascading display_name as dropped).
    const missingLabel: ProfileSpec = {
      ...spannerPartialProfile(),
      entities: spannerPartialProfile().entities.map(pe => pe.name === 'VipAccount' ?
          {...pe, fields: pe.fields!.filter(f => f.name !== 'label')} : pe),
      metricsExclude: '*',
    };
    const compErrors = validateProfileCompleteness(base, missingLabel, [], SPANNER_LOAD);
    expect(compErrors).toContain(
        "profile 'ops': field 'VipAccount.label' reads column 'label' through " +
        "the expression it inherits from 'Account'; bind it in 'fields' for " +
        "this profile, or leave it out in 'fields_exclude'");
    expect(compErrors.some(e => e.includes('has no binding in the model file'))).toBe(false);
    const {model: missingApplied} = applyBindings(base, missingLabel, {load: SPANNER_LOAD});
    const missingVip = resolveInheritance(missingApplied).model.entities
        .find(e => e.name === 'VipAccount')!;
    expect(isFieldBound(missingVip.fields.find(f => f.name === 'label')!)).toBe(false);
    const {report: missingReport} = pruneUnavailable(missingApplied, 'ops');
    expect(missingReport.unboundFields).toContain('VipAccount.label');
    expect(missingReport.droppedFields).toContainEqual({
      name: 'VipAccount.display_name',
      reason: 'reads VipAccount.label, which is unavailable',
    });
  });

  test('pruneUnavailable drops excluded entities except kept ancestors, drops incident relationships and metrics, and reports coverage', () => {
    const base = hierarchyModel();
    const {model: applied} = applyBindings(base, spannerPartialProfile(), {load: SPANNER_LOAD});
    const appliedSnapshot = structuredClone(applied);

    const {model: pruned, report} = pruneUnavailable(applied, 'ops');

    expect(applied).toEqual(appliedSnapshot);
    expect(pruned.excludedEntities).toEqual(['GrandAccount', 'Account']);

    // Base (abstract), GrandAccount & Account (ancestors of bound VipAccount),
    // orders & VipAccount stay; fulfillments, LegacyAccount, LegacyVip drop.
    expect(pruned.entities.map(e => e.name)).toEqual([
      'Base', 'orders', 'GrandAccount', 'Account', 'VipAccount',
    ]);
    expect(report.droppedEntities).toEqual([
      {name: 'fulfillments', reason: 'excluded'},
      {name: 'GrandAccount', reason: 'excluded'},
      {name: 'Account', reason: 'excluded'},
      {name: 'LegacyAccount', reason: 'excluded'},
      {name: 'LegacyVip', reason: 'excluded'},
    ]);
    // Excluded entities' unbound fields do not pollute unboundFields.
    expect(report.unboundFields).toEqual([]);
    expect(report.excludedFields).toEqual([]);
    expect(report.droppedFields).toEqual([]);

    // Label-only ancestors keep their fields for inheritance with empty table/keys.
    const prunedAccount = pruned.entities.find(e => e.name === 'Account')!;
    expect(prunedAccount.dataSource).toBe('');
    expect(prunedAccount.keys).toEqual([]);
    const resolvedVip = resolveInheritance(pruned).model.entities
        .find(e => e.name === 'VipAccount')!;
    expect(resolvedVip.fields.map(f => f.name)).toEqual(
        expect.arrayContaining(['created_at', 'id', 'region', 'label', 'display_name', 'tier']));

    // Only bound-to-bound relationship survives; FK, M:N, parent-targeting,
    // two-excluded, and self-relationships on excluded entities are all dropped.
    expect(pruned.relationships.map(r => r.name)).toEqual(['orders_to_vip']);
    expect(report.droppedRelationships).toEqual([
      {name: 'orders_to_fulfillments', reason: "references excluded entity 'fulfillments'"},
      {name: 'orders_fulfillments_mn', reason: "references excluded entity 'fulfillments'"},
      {name: 'orders_to_account', reason: "references excluded entity 'Account'"},
      {name: 'fulfillments_to_legacy', reason: "references excluded entities 'fulfillments', 'LegacyVip'"},
      {name: 'fulfillments_self', reason: "references excluded entity 'fulfillments'"},
    ]);

    // Only bound metric survives; anchored, cross-entity, non-matching-dialect,
    // and multi-excluded metrics are all dropped.
    expect(pruned.metrics.map(m => m.name)).toEqual(['total_amount']);
    expect(report.droppedMetrics).toEqual([
      {name: 'account_count', reason: "belongs to excluded entity 'Account'"},
      {name: 'net_revenue', reason: "references excluded entity 'fulfillments'"},
      {name: 'bq_only_cross', reason: "references excluded entity 'fulfillments'"},
      {name: 'two_excluded', reason: "references excluded entities 'fulfillments', 'LegacyVip'"},
      {name: 'anchored_and_other_excluded', reason: "references excluded entities 'Account', 'fulfillments'"},
    ]);

    // Offline (`dialect = null`) still drops cross-entity excluded metrics.
    const {model: offlinePruned, report: offlineReport} =
        pruneUnavailable(applied, 'ops', null);
    expect(offlinePruned.metrics.map(m => m.name)).toEqual(['total_amount']);
    expect(offlineReport.droppedMetrics).toEqual(report.droppedMetrics);
    expect(offlineReport.warnings).toEqual([]);

    // Re-pruning an already-pruned model with retained label-only ancestors is idempotent.
    const {model: repruned} = pruneUnavailable(pruned, 'ops');
    expect(repruned).toEqual(pruned);
  });

  test('pruneUnavailable drops 0.3.0 entity-scoped metrics on excluded leaves and label-only parents and suppresses loader warnings', () => {
    withOssie03('1', () => {
      const model = fromDocument({
        version: '0.3.0.dev0/google',
        name: 'crm',
        entities: [
          {
            name: 'Account',
            source: BQ_TABLE('accounts'),
            primary_key: ['id'],
            fields: [
              {name: 'id', expression: {sql: 'id'}},
              {name: 'balance', expression: {sql: 'balance'}},
            ],
            metrics: [
              {name: 'avg_balance', expression: {sql: 'AVG(balance)'}},
            ],
          },
          {
            name: 'VipAccount',
            extends: ['Account'],
            source: BQ_TABLE('vip_accounts'),
            primary_key: ['id'],
            fields: [
              {name: 'tier', expression: {sql: 'tier'}},
              {name: 'bad_fk', expression: {sql: 'bad_fk'}},
            ],
            metrics: [
              {
                name: 'vip_balance',
                expression: {
                  sql: 'AVG(balance)',
                  nonportable_dialects: [{dialect: 'SPANNER', expression: 'AVG(balance)'}],
                },
              },
            ],
          },
          {
            name: 'Fulfillment',
            source: BQ_TABLE('fulfillments'),
            primary_key: ['id'],
            fields: [
              {name: 'id', expression: {sql: 'id'}},
              {name: 'cost', expression: {sql: 'cost'}},
              {name: 'acct_code', expression: {sql: 'acct_code'}},
            ],
            metrics: [
              {name: 'avg_cost', expression: {sql: 'AVG(cost)'}},
              {name: 'explicit_excl', expression: {sql: 'SUM(cost)'}},
            ],
          },
        ],
        relationships: [
          {
            name: 'fulfillment_to_vip',
            from: 'Fulfillment',
            to: 'VipAccount',
            from_columns: ['acct_code'],
            to_columns: ['bad_fk'],
          },
        ],
      }).models[0];

      const spec: ProfileSpec = {
        name: 'ops',
        entities: [{
          name: 'VipAccount',
          source: SP_TABLE('VipAccounts'),
          primaryKey: ['id'],
          fields: [
            {name: 'id', expression: 'Id', dialects: [{dialect: 'SPANNER', expression: 'Id'}]},
            {name: 'balance', expression: 'Balance', dialects: [{dialect: 'SPANNER', expression: 'Balance'}]},
            {name: 'tier', expression: 'Tier', dialects: [{dialect: 'SPANNER', expression: 'Tier'}]},
            {name: 'bad_fk', expression: 'BadFk', dialects: [{dialect: 'SPANNER', expression: 'BadFk'}]},
          ],
        }],
        entitiesExclude: ['Account', 'Fulfillment'],
        relationships: [],
        metricsExclude: ['Fulfillment.explicit_excl'],
      };

      const {model: applied} = applyBindings(model, spec, {load: SPANNER_LOAD});

      expect(joinKeyLoadWarnings(applied, 'crm.yaml')).toEqual([]);

      // Test direct calls before applyBindings clears sources/keys, with positive
      // controls on VipAccount, to ensure loader.ts guards are mutation-sensitive.
      const direct = structuredClone(model);
      direct.entities.find(e => e.name === 'VipAccount')!.metrics!.push(
          {name: 'vip_sql_only', sql: 'COUNT(*)', entity: 'VipAccount'});
      direct.relationships.push(
          {
            name: 'vip_to_fulfillment',
            source: {entity: 'VipAccount', columns: ['bad_fk']},
            destination: {entity: 'Fulfillment', columns: ['acct_code']},
          },
          {
            name: 'vip_to_vip_bad',
            source: {entity: 'VipAccount', columns: ['bad_fk']},
            destination: {entity: 'VipAccount', columns: ['bad_fk']},
          });
      direct.excludedEntities = ['Account', 'Fulfillment'];

      const directWarnings =
          entityAndMetricWarnings(direct, 'BIGQUERY', false, 'crm.yaml');
      const transpile = ", or add one with 'kcmd import <file> --input first-party --flavor google --transpile'";
      expect(directWarnings).toEqual([
        `field 'VipAccount.tier': no 'BIGQUERY' or 'ANSI_SQL' dialect, so a BIGQUERY table cannot run its 'sql' expression; give it one${transpile}`,
        `field 'VipAccount.bad_fk': no 'BIGQUERY' or 'ANSI_SQL' dialect, so a BIGQUERY table cannot run its 'sql' expression; give it one${transpile}`,
        `field 'VipAccount.id': no 'BIGQUERY' or 'ANSI_SQL' dialect, so a BIGQUERY table cannot run its 'sql' expression; give it one${transpile}`,
        `field 'VipAccount.balance': no 'BIGQUERY' or 'ANSI_SQL' dialect, so a BIGQUERY table cannot run its 'sql' expression; give it one${transpile}`,
        `metric 'VipAccount.vip_balance': no 'BIGQUERY' or 'ANSI_SQL' dialect, so a BIGQUERY table cannot run its 'SPANNER' expression; give it one${transpile}`,
        `metric 'VipAccount.vip_sql_only': no 'BIGQUERY' or 'ANSI_SQL' dialect, so a BIGQUERY table cannot run its 'sql' expression; give it one${transpile}`,
      ]);
      expect(joinKeyLoadWarnings(direct, 'crm.yaml')).toEqual([
        "relationship 'vip_to_vip_bad' in model 'crm' (crm.yaml): its to_columns [\"bad_fk\"] cover no primary or unique key of 'VipAccount'; join on every field of one of its keys.",
      ]);

      const {model: pruned, report} = pruneUnavailable(applied, 'ops');

      expect(pruned.entities.map(e => e.name)).toEqual(['Account', 'VipAccount']);
      expect(pruned.excludedEntities).toEqual(['Account']);
      // Label-only Account has its entity-scoped metrics cleared.
      expect(pruned.entities.find(e => e.name === 'Account')!.metrics).toEqual([]);
      expect(pruned.entities.find(e => e.name === 'VipAccount')!.metrics?.map(m => m.name))
          .toEqual(['vip_balance']);
      expect(report.droppedMetrics).toEqual([
        {name: 'Account.avg_balance', reason: "belongs to excluded entity 'Account'"},
        {name: 'Fulfillment.avg_cost', reason: "belongs to excluded entity 'Fulfillment'"},
        {name: 'Fulfillment.explicit_excl', reason: 'excluded'},
      ]);
    });
  });

  test('pruneUnavailable and expressionProblems enforce 0.3.0 sql, quoted-matching, and field rules with excludedEntities', () => {
    withOssie03('1', () => {
      const model: SemanticModel = {
        version: '0.3.0.dev0/google',
        name: 'crm',
        entities: [
          {
            name: 'Account',
            dataSource: BQ_TABLE('accounts'),
            keys: ['id'],
            fields: [
              {name: 'id', sql: 'id', dialects: [{dialect: 'BIGQUERY', expression: 'id'}]},
              // Inherited un-overridden field with invalid qualified 0.3.0 sql.
              {name: 'bad_inherited', sql: 'Account.bad_col'},
              // Overridden on VipAccount, so excluded ancestor error is skipped.
              {name: 'overridden', sql: 'Account.old_col'},
            ],
          },
          {
            name: 'VipAccount',
            extends: ['Account'],
            dataSource: BQ_TABLE('vip_accounts'),
            keys: ['id'],
            fields: [
              {name: 'overridden', sql: 'new_col', dialects: [{dialect: 'SPANNER', expression: 'new_col'}]},
              {name: 'ref_excl', dialects: [{dialect: 'SPANNER', expression: 'Fulfillment.cost'}]},
            ],
          },
          {
            name: 'Fulfillment',
            dataSource: BQ_TABLE('fulfillments'),
            keys: ['id'],
            fields: [
              {name: 'id', sql: 'Fulfillment.id'},
              {name: 'cost', sql: 'cost'},
            ],
          },
        ],
        relationships: [],
        metrics: [
          {name: 'ossie_upper', sql: 'SUM(VipAccount.overridden) + SUM("FULFILLMENT".cost)'},
          {name: 'ossie_three_part', sql: 'SUM(VipAccount.overridden) + SUM(Fulfillment.addr.cost)'},
          {
            name: 'ansi_exact',
            dialects: [{dialect: 'ANSI_SQL', expression: 'SUM(VipAccount.overridden) + SUM(`Fulfillment`.cost)'}],
          },
          {
            name: 'ansi_wrong_case',
            dialects: [{dialect: 'ANSI_SQL', expression: 'SUM(VipAccount.overridden) + SUM(`FULFILLMENT`.cost)'}],
          },
          {
            name: 'spanner_any_case',
            dialects: [{dialect: 'SPANNER', expression: 'SUM(VipAccount.overridden) + SUM(`FULFILLMENT`.cost)'}],
          },
        ],
      };

      const spec: ProfileSpec = {
        name: 'ops',
        entities: [{
          name: 'VipAccount',
          source: SP_TABLE('VipAccounts'),
          primaryKey: ['id'],
          fields: [
            {name: 'id', expression: 'Id', dialects: [{dialect: 'SPANNER', expression: 'Id'}]},
            {name: 'overridden', expression: 'NewCol', dialects: [{dialect: 'SPANNER', expression: 'NewCol'}]},
            {name: 'ref_excl', dialects: [{dialect: 'SPANNER', expression: 'Fulfillment.cost'}]},
          ],
        }],
        entitiesExclude: ['Account', 'Fulfillment'],
        relationships: [],
      };

      const {model: applied} = applyBindings(model, spec, {load: SPANNER_LOAD});

      // Physical 0.3.0 field bindings on excluded parent 'Account' are stripped,
      // so Account.bad_inherited does not leak onto VipAccount.
      const probs = expressionProblems(applied, 'crm.yaml').map(p => p.problem);
      expect(probs).toEqual([
        "field 'VipAccount.ref_excl' in model 'crm' (crm.yaml) references entity 'Fulfillment' in its 'SPANNER' expression; a field expression may only read columns of its own entity's table.",
        "metric 'ossie_three_part' in model 'crm' (crm.yaml): 'Fulfillment.addr.cost' in its 'sql' has more than two parts; a metric's 'sql' references fields as 'entity.field'.",
        "metric 'ansi_wrong_case' in model 'crm' (crm.yaml): '`FULFILLMENT`.cost' uses qualifier 'FULFILLMENT', which differs in case from entity 'Fulfillment'.",
      ]);

      const {model: pruned, report} = pruneUnavailable(applied, 'ops');
      expect(report.unboundFields).toContain('VipAccount.bad_inherited');
      expect(report.droppedMetrics).toEqual([
        {name: 'ossie_upper', reason: "references excluded entity 'Fulfillment'"},
        {name: 'ansi_exact', reason: "references excluded entity 'Fulfillment'"},
        {name: 'spanner_any_case', reason: "references excluded entity 'Fulfillment'"},
      ]);
      expect(pruned.metrics.map(m => m.name)).toEqual(['ossie_three_part', 'ansi_wrong_case']);
    });
  });

  test('pruneUnavailable uses dataset/datasets wording for vanilla models and scrubs still-bound ancestors on direct calls', () => {
    const model = fromDocument({
      version: '0.2.0.dev0',
      semantic_model: [{
        name: 'sales',
        datasets: [
          {
            name: 'orders',
            source: SP_TABLE('Orders'),
            primary_key: ['order_id'],
            fields: [
              {name: 'order_id', expression: {dialects: [{dialect: 'ANSI_SQL', expression: 'OrderId'}]}},
              {name: 'amount', expression: {dialects: [{dialect: 'ANSI_SQL', expression: 'Amount'}]}},
            ],
          },
          {
            name: 'fulfillments',
            source: BQ_TABLE('fulfillments'),
            primary_key: ['fulfillment_id'],
            fields: [
              {name: 'fulfillment_id', expression: {dialects: [{dialect: 'ANSI_SQL', expression: 'fulfillment_id'}]}},
              {name: 'cost', expression: {dialects: [{dialect: 'ANSI_SQL', expression: 'cost'}]}},
            ],
          },
          {
            name: 'shipments',
            source: BQ_TABLE('shipments'),
            primary_key: ['shipment_id'],
            fields: [
              {name: 'shipment_id', expression: {dialects: [{dialect: 'ANSI_SQL', expression: 'shipment_id'}]}},
              {name: 'fee', expression: {dialects: [{dialect: 'ANSI_SQL', expression: 'fee'}]}},
            ],
          },
        ],
        relationships: [
          {
            name: 'orders_to_fulfillments',
            from: 'orders',
            to: 'fulfillments',
            from_columns: ['order_id'],
            to_columns: ['fulfillment_id'],
          },
          {
            name: 'fulfillments_to_shipments',
            from: 'fulfillments',
            to: 'shipments',
            from_columns: ['fulfillment_id'],
            to_columns: ['shipment_id'],
          },
        ],
        metrics: [
          {
            name: 'net',
            expression: {dialects: [{dialect: 'ANSI_SQL', expression: 'SUM(orders.amount) - SUM(fulfillments.cost)'}]},
          },
          {
            name: 'total_shipping',
            expression: {dialects: [{dialect: 'ANSI_SQL', expression: 'SUM(fulfillments.cost) + SUM(shipments.fee)'}]},
          },
        ],
      }],
    }).models[0];
    // Manually mark excludedEntities without running applyBindings first
    // (fulfillments/shipments still carry BigQuery sources while orders is Spanner).
    model.excludedEntities = ['fulfillments', 'shipments'];

    const {model: pruned, report} = pruneUnavailable(model, 'ops');

    expect(pruned.entities.map(e => e.name)).toEqual(['orders']);
    expect(pruned.excludedEntities).toBeUndefined();
    expect(report.droppedRelationships).toEqual([
      {name: 'orders_to_fulfillments', reason: "references excluded dataset 'fulfillments'"},
      {name: 'fulfillments_to_shipments', reason: "references excluded datasets 'fulfillments', 'shipments'"},
    ]);
    expect(report.droppedMetrics).toEqual([
      {name: 'net', reason: "references excluded dataset 'fulfillments'"},
      {name: 'total_shipping', reason: "references excluded datasets 'fulfillments', 'shipments'"},
    ]);

    // Direct call with a still-bound excluded ancestor plus abstract/unknown names.
    const directHierarchy = hierarchyModel();
    const acct = directHierarchy.entities.find(e => e.name === 'Account')!;
    acct.sourceDialect = 'BIGQUERY';
    acct.uniqueKeys = [['label']];
    acct.excludedFields = ['label'];
    directHierarchy.excludedEntities = ['Account', 'Base', 'ghost'];

    const {model: directPruned, report: directReport} =
        pruneUnavailable(directHierarchy, 'ops');

    expect(directReport.droppedEntities).toEqual([{name: 'Account', reason: 'excluded'}]);
    expect(directPruned.excludedEntities).toEqual(['Account']);
    expect(directPruned.entities.map(e => e.name)).toContain('Base');
    const keptAcct = directPruned.entities.find(e => e.name === 'Account')!;
    expect(keptAcct.dataSource).toBe('');
    expect(keptAcct.authoredSource).toBeUndefined();
    expect(keptAcct.sourceDialect).toBeUndefined();
    expect(keptAcct.keys).toEqual([]);
    expect(keptAcct.uniqueKeys).toBeUndefined();
    expect(keptAcct.excludedFields).toBeUndefined();
  });

  test('entityAndMetricWarnings skips excluded entities, their fields, anchored metrics, and cross-entity metrics', () => {
    const model = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'sales',
        entities: [
          {
            name: 'Order',
            source: BQ_TABLE('orders'),
            primary_key: ['order_id'],
            fields: [
              {name: 'order_id', expression: 'order_id'},
              {name: 'amount', expression: 'amount'},
            ],
          },
          {
            name: 'Fulfillment',
            source: BQ_TABLE('fulfillments'),
            primary_key: ['fulfillment_id'],
            fields: [
              {name: 'fulfillment_id', expression: 'fulfillment_id'},
              {name: 'cost', expression: {dialects: [{dialect: 'SNOWFLAKE', expression: 'cost'}]}},
            ],
          },
        ],
        metrics: [
          {
            name: 'net_revenue',
            expression: {
              dialects: [{dialect: 'BIGQUERY', expression: 'SUM(Order.amount) - SUM(Fulfillment.cost)'}],
            },
          },
          {
            name: 'order_total',
            expression: {
              dialects: [{dialect: 'BIGQUERY', expression: 'SUM(Order.amount)'}],
            },
          },
          {
            name: 'fulfillment_anchored_order_total',
            entity: 'Fulfillment',
            expression: {
              dialects: [{dialect: 'BIGQUERY', expression: 'SUM(Order.amount)'}],
            },
          },
        ],
      }],
    }).models[0];
    const spec: ProfileSpec = {
      name: 'ops',
      entities: [{
        name: 'Order',
        source: SP_TABLE('Orders'),
        primaryKey: ['OrderId'],
        fields: [
          {name: 'order_id', expression: 'OrderId', dialects: [{dialect: 'SPANNER', expression: 'OrderId'}]},
          {name: 'amount', expression: 'Amount', dialects: [{dialect: 'SPANNER', expression: 'Amount'}]},
        ],
      }],
      entitiesExclude: ['Fulfillment'],
      relationships: [],
    };
    const {model: applied} = applyBindings(model, spec, {load: SPANNER_LOAD});
    applied.metrics.push({
      name: 'inferred_fulfillment_only',
      entity: 'Fulfillment',
      dialects: [{dialect: 'BIGQUERY', expression: 'COUNT(*)'}],
    });

    const warnings = entityAndMetricWarnings(applied, 'SPANNER', false, 'sales.yaml');

    expect(warnings).toEqual([
      "metric 'order_total': no 'SPANNER' or 'ANSI_SQL' dialect, so a SPANNER table cannot run its 'BIGQUERY' expression; give it one",
    ]);

    // Direct call before applyBindings clears Fulfillment's BigQuery source:
    // Fulfillment's SNOWFLAKE-only field must not warn and its BigQuery source
    // must not affect Order's implied dialect or unreferenced metric checks.
    const direct = structuredClone(model);
    const order = direct.entities.find(e => e.name === 'Order')!;
    order.dataSource = `//${SP_TABLE('Orders')}`;
    order.authoredSource = SP_TABLE('Orders');
    order.sourceDialect = 'SPANNER';
    order.fields = [
      {name: 'order_id', expression: 'OrderId', dialects: [{dialect: 'SPANNER', expression: 'OrderId'}]},
      {name: 'amount', expression: 'Amount', dialects: [{dialect: 'SPANNER', expression: 'Amount'}]},
    ];
    direct.excludedEntities = ['Fulfillment'];

    expect(entityAndMetricWarnings(direct, 'SPANNER', false, 'sales.yaml')).toEqual([
      "metric 'order_total': no 'SPANNER' or 'ANSI_SQL' dialect, so a SPANNER table cannot run its 'BIGQUERY' expression; give it one",
    ]);

    // Cross-entity ANSI_SQL metric in double-quoted base-dialect syntax also
    // gets suppressed under a Spanner profile (even alongside another dialect
    // entry that references Order).
    const quotedCross = structuredClone(applied);
    quotedCross.metrics = [
      {
        name: 'pg_net_revenue',
        dialects: [{
          dialect: 'ANSI_SQL',
          expression: 'SUM("Order"."amount") - SUM("Fulfillment"."cost")',
        }],
      },
      {
        name: 'mixed_vendor_and_ansi',
        dialects: [
          {dialect: 'SNOWFLAKE', expression: 'SUM(Order.amount)'},
          {dialect: 'ANSI_SQL', expression: 'SUM("Order"."amount") - SUM("Fulfillment"."cost")'},
        ],
      },
    ];
    expect(entityAndMetricWarnings(quotedCross, 'SPANNER', false, 'sales.yaml'))
        .toEqual([]);
  });

  test('modelUniqueKeyWarnings skips unique keys on excluded entities', () => {
    withOssie03('1', () => {
      const m03 = fromDocument({
        version: '0.3.0.dev0/google',
        name: 'crm',
        entities: [
          {
            name: 'Order',
            source: BQ_TABLE('orders'),
            primary_key: ['id'],
            unique_keys: [['code'], ['code']],
            fields: [
              {name: 'id', expression: {sql: 'id'}},
              {name: 'code', expression: {sql: 'code'}},
            ],
          },
          {
            name: 'Fulfillment',
            source: BQ_TABLE('fulfillments'),
            primary_key: ['id'],
            unique_keys: [['ref'], ['ref']],
            fields: [
              {name: 'id', expression: {sql: 'id'}},
              {name: 'ref', expression: {sql: 'ref'}},
            ],
          },
        ],
      }).models[0];
      m03.excludedEntities = ['Fulfillment'];

      const ukWarnings = loader.modelUniqueKeyWarnings(m03);

      expect(ukWarnings).toEqual([
        "entity 'Order': unique_keys entry 2 (code) restates unique_keys entry 1.",
      ]);
    });
  });

  test('pruneUnavailable drops own excluded fields on a kept parent whose only child is excluded', () => {
    const parentKept = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'crm',
        entities: [
          {
            name: 'Account',
            source: BQ_TABLE('accounts'),
            primary_key: ['id'],
            fields: [
              {name: 'id', expression: 'id'},
              {name: 'secret', expression: 'secret'},
            ],
          },
          {
            name: 'VipAccount',
            extends: ['Account'],
            source: BQ_TABLE('vip_accounts'),
            primary_key: ['id'],
            fields: [{name: 'tier', expression: 'tier'}],
          },
        ],
      }],
    }).models[0];
    const spec: ProfileSpec = {
      name: 'ops',
      entities: [{
        name: 'Account',
        source: SP_TABLE('Accounts'),
        primaryKey: ['Id'],
        fields: [{name: 'id', expression: 'Id', dialects: [{dialect: 'SPANNER', expression: 'Id'}]}],
        fieldsExclude: ['secret'],
      }],
      entitiesExclude: ['VipAccount'],
      relationships: [],
    };

    const {model: applied} = applyBindings(parentKept, spec, {load: SPANNER_LOAD});
    // applyBindings strips Account.secret's binding when VipAccount is excluded,
    // so neither loader warnings nor expressionProblems treat secret as active.
    expect(entityAndMetricWarnings(applied, 'SPANNER', false, 'crm.yaml'))
        .toEqual([]);
    expect(expressionProblems(applied, 'crm.yaml', false, [], SPANNER_LOAD))
        .toEqual([]);

    const {model: pruned} = pruneUnavailable(applied, 'ops');

    expect(pruned.entities.map(e => e.name)).toEqual(['Account']);
    expect(pruned.excludedEntities).toBeUndefined();
    expect(pruned.entities[0].fields.map(f => f.name)).toEqual(['id']);
  });

  test('pruneUnavailable keeps excluded concrete parents of abstract subtypes as label-only', () => {
    const abstractChild = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'crm',
        entities: [
          {
            name: 'Account',
            source: BQ_TABLE('accounts'),
            primary_key: ['id'],
            fields: [{name: 'id', expression: 'id'}],
          },
          {
            name: 'AbstractVip',
            abstract: true,
            extends: ['Account'],
            fields: [{name: 'vip_tag'}],
          },
          {
            name: 'GoldVip',
            extends: ['AbstractVip'],
            source: BQ_TABLE('gold_vips'),
            primary_key: ['id'],
            fields: [{name: 'gold_tier', expression: 'gold_tier'}],
          },
          {
            name: 'Order',
            source: BQ_TABLE('orders'),
            primary_key: ['id'],
            fields: [{name: 'id', expression: 'id'}],
          },
        ],
      }],
    }).models[0];
    const specAbs: ProfileSpec = {
      name: 'ops',
      entities: [{
        name: 'Order',
        source: SP_TABLE('Orders'),
        primaryKey: ['Id'],
        fields: [{name: 'id', expression: 'Id', dialects: [{dialect: 'SPANNER', expression: 'Id'}]}],
      }],
      entitiesExclude: ['Account', 'GoldVip'],
      relationships: [],
    };

    const {model: appliedAbs} = applyBindings(abstractChild, specAbs, {load: SPANNER_LOAD});
    const {model: prunedAbs} = pruneUnavailable(appliedAbs, 'ops');

    expect(prunedAbs.entities.map(e => e.name)).toEqual(['Account', 'AbstractVip', 'Order']);
    expect(prunedAbs.excludedEntities).toEqual(['Account']);
    expect(prunedAbs.entities.find(e => e.name === 'Account')!.dataSource).toBe('');
    expect(() => resolveInheritance(prunedAbs)).not.toThrow();
  });

  test('pruneUnavailable marks excluded and inherited-unbound/derived fields unavailable on kept subtypes of an excluded parent', () => {
    const model = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'crm',
        entities: [
          {
            name: 'Account',
            source: BQ_TABLE('accounts'),
            primary_key: ['id'],
            fields: [
              {name: 'id', expression: 'id'},
              {name: 'display_name', expression: 'display_name'},
              {name: 'raw_secret'},
              {name: 'derived_secret', expression: 'UPPER(Account.raw_secret)'},
            ],
          },
          {
            name: 'VipAccount',
            extends: ['Account'],
            source: BQ_TABLE('vip_accounts'),
            primary_key: ['id'],
            fields: [{name: 'tier', expression: 'tier'}],
          },
          {
            name: 'Fulfillment',
            source: BQ_TABLE('fulfillments'),
            primary_key: ['id'],
            fields: [{name: 'id', expression: 'id'}, {name: 'cost', expression: 'cost'}],
          },
        ],
        metrics: [
          {
            name: 'vip_names',
            entity: 'VipAccount',
            expression: 'COUNT(display_name)',
          },
          {
            name: 'quoted_fulfillment_cost',
            expression: {
              dialects: [{
                dialect: 'ANSI_SQL',
                expression: 'SUM(VipAccount.id) + SUM(`Fulfillment`.cost)',
              }],
            },
          },
        ],
      }],
    }).models[0];
    const spec: ProfileSpec = {
      name: 'ops',
      entities: [{
        name: 'VipAccount',
        source: SP_TABLE('VipAccounts'),
        primaryKey: ['Id'],
        fields: [
          {name: 'id', expression: 'Id', dialects: [{dialect: 'SPANNER', expression: 'Id'}]},
          {name: 'tier', expression: 'Tier', dialects: [{dialect: 'SPANNER', expression: 'Tier'}]},
        ],
        fieldsExclude: ['display_name'],
      }],
      entitiesExclude: ['Account', 'Fulfillment'],
      relationships: [],
    };

    // Omit SPANNER_LOAD so VipAccount's Spanner table dialect is unread (null).
    const {model: applied} = applyBindings(model, spec);
    const {model: pruned, report} = pruneUnavailable(applied, 'ops', null);

    expect(report.excludedFields).toEqual(['VipAccount.display_name']);
    expect(report.unboundFields).toEqual(['VipAccount.raw_secret', 'VipAccount.display_name']);
    expect(pruned.entities.find(e => e.name === 'Account')!.fields.map(f => f.name))
        .toEqual(['id', 'display_name', 'raw_secret', 'derived_secret']);
    expect(pruned.entities.find(e => e.name === 'VipAccount')!.excludedFields)
        .toEqual(['display_name', 'raw_secret']);
    expect(resolveInheritance(pruned).model.entities
               .find(e => e.name === 'VipAccount')!.fields.map(f => f.name))
        .toEqual(['tier', 'id', 'derived_secret']);
    // Under dialect=null with unread Spanner table, candidate dialects still parse
    // backtick-quoted `Fulfillment`.cost and drop the metric.
    expect(report.droppedMetrics).toEqual([
      {name: 'quoted_fulfillment_cost', reason: "references excluded entity 'Fulfillment'"},
    ]);

    // With dialect='SPANNER', derived_secret (reads raw_secret) and vip_names drop too.
    const {model: spPruned, report: spReport} = pruneUnavailable(applied, 'ops', 'SPANNER');
    expect(spReport.droppedFields).toEqual([
      {name: 'VipAccount.derived_secret', reason: 'reads VipAccount.raw_secret, which is unavailable'},
    ]);
    expect(resolveInheritance(spPruned).model.entities
               .find(e => e.name === 'VipAccount')!.fields.map(f => f.name))
        .toEqual(['tier', 'id']);
    expect(spReport.droppedMetrics).toEqual([
      {name: 'vip_names', reason: 'field VipAccount.display_name is unbound', field: 'VipAccount.display_name'},
      {name: 'quoted_fulfillment_cost', reason: "references excluded entity 'Fulfillment'"},
    ]);
  });

  test('pruneUnavailable and validateProfileCompleteness scan non-active dialects, double-quoted ANSI_SQL, and warn on unreadable fallback SQL', () => {
    const model = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'sales',
        entities: [
          {
            name: 'Order',
            source: BQ_TABLE('orders'),
            primary_key: ['order_id'],
            fields: [
              {name: 'order_id', expression: 'order_id'},
              {name: 'amount', expression: 'amount'},
            ],
          },
          {
            name: 'Fulfillment',
            source: BQ_TABLE('fulfillments'),
            primary_key: ['fulfillment_id'],
            fields: [
              {name: 'fulfillment_id', expression: 'fulfillment_id'},
              {name: 'cost', expression: 'cost'},
            ],
          },
        ],
        metrics: [
          {
            name: 'multi_dialect_cross',
            expression: {
              dialects: [
                {dialect: 'SPANNER', expression: 'SUM(Order.amount)'},
                {dialect: 'BIGQUERY', expression: 'SUM(Order.amount) - SUM(Fulfillment.cost)'},
              ],
            },
          },
          {
            name: 'double_quoted_ansi',
            expression: {
              dialects: [{
                dialect: 'ANSI_SQL',
                expression: 'SUM("Order"."amount") - SUM("Fulfillment"."cost")',
              }],
            },
          },
          {
            name: 'unread_anchored',
            entity: 'Fulfillment',
            expression: {
              dialects: [{dialect: 'SPANNER', expression: 'SUM(cost +'}],
            },
          },
        ],
      }],
    }).models[0];
    model.metrics.push(
        {
          name: 'comment_and_bad_fallback',
          dialects: [
            {dialect: 'BIGQUERY', expression: '-- comment only'},
            {dialect: 'SNOWFLAKE', expression: 'SUM(Order.amount +'},
          ],
        },
        {
          name: 'bad_fallback_excluded',
          dialects: [
            {dialect: 'SNOWFLAKE', expression: 'SUM(Fulfillment.cost +'},
          ],
        });
    const spec: ProfileSpec = {
      name: 'ops',
      entities: [{
        name: 'Order',
        source: SP_TABLE('Orders'),
        primaryKey: ['OrderId'],
        fields: [
          {name: 'order_id', expression: 'OrderId', dialects: [{dialect: 'SPANNER', expression: 'OrderId'}]},
          {name: 'amount', expression: 'Amount', dialects: [{dialect: 'SPANNER', expression: 'Amount'}]},
        ],
      }],
      entitiesExclude: ['Fulfillment'],
      relationships: [],
    };

    const compWarnings: string[] = [];
    const compErrors = validateProfileCompleteness(
        model, spec, compWarnings, {sourceDialects: SPANNER_LOAD.sourceDialects});
    expect(compErrors).toContain(
        "profile 'ops': metric 'multi_dialect_cross' references excluded entity 'Fulfillment'; add 'multi_dialect_cross' to 'metrics_exclude'");
    expect(compErrors).toContain(
        "profile 'ops': metric 'double_quoted_ansi' references excluded entity 'Fulfillment'; add 'double_quoted_ansi' to 'metrics_exclude'");
    expect(compErrors).toContain(
        "profile 'ops': metric 'unread_anchored' belongs to excluded entity 'Fulfillment'; add 'unread_anchored' to 'metrics_exclude'");

    const {model: applied} = applyBindings(model, spec, {load: SPANNER_LOAD});
    const {model: spPruned, report: spReport} = pruneUnavailable(applied, 'ops', 'SPANNER');

    expect(spPruned.metrics.map(m => m.name)).toEqual(['comment_and_bad_fallback']);
    expect(spReport.droppedMetrics).toEqual([
      {name: 'multi_dialect_cross', reason: "references excluded entity 'Fulfillment'"},
      {name: 'double_quoted_ansi', reason: "references excluded entity 'Fulfillment'"},
      {name: 'unread_anchored', reason: "belongs to excluded entity 'Fulfillment'"},
      {name: 'bad_fallback_excluded', reason: "references excluded entity 'Fulfillment'"},
    ]);
    expect(spReport.warnings).toEqual([
      "metric 'comment_and_bad_fallback': kcmd could not read its SQL, so the fields it reads were not checked",
    ]);

    // Offline (dialect = null): double-quoted ANSI_SQL still drops even when
    // candidate dialects fail to parse it, and bad fallback SQL still warns.
    const {model: nullPruned, report: nullReport} = pruneUnavailable(applied, 'ops', null);
    expect(nullPruned.metrics.map(m => m.name)).toEqual(['comment_and_bad_fallback']);
    expect(nullReport.droppedMetrics).toEqual(spReport.droppedMetrics);
    expect(nullReport.warnings).toEqual(spReport.warnings);
  });

  test('applyBindings preserves base-model inferred excluded metric owner across dialect switches', () => {
    // AlloyDB (Postgres) base -> BigQuery profile excluding fulfillments.
    const pgBase = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'sales',
        entities: [
          {
            name: 'Order',
            source: ALLOY_TABLE('orders'),
            primary_key: ['order_id'],
            fields: [{name: 'order_id', expression: 'order_id'}, {name: 'amount', expression: 'amount'}],
          },
          {
            name: 'Fulfillment',
            source: ALLOY_TABLE('fulfillments'),
            primary_key: ['id'],
            fields: [{name: 'id', expression: 'id'}, {name: 'cost', expression: 'cost'}],
          },
        ],
        metrics: [{
          name: 'pg_cost',
          expression: {dialects: [{dialect: 'ANSI_SQL', expression: 'SUM("Fulfillment"."cost")'}]},
        }],
      }],
    }, ALLOY_LOAD).models[0];
    expect(pgBase.metrics[0].entity).toBe('Fulfillment');

    const bqSpec: ProfileSpec = {
      name: 'analytics',
      entities: [{
        name: 'Order',
        source: BQ_TABLE('orders'),
        primaryKey: ['order_id'],
        fields: [
          {name: 'order_id', expression: 'order_id', dialects: [{dialect: 'BIGQUERY', expression: 'order_id'}]},
          {name: 'amount', expression: 'amount', dialects: [{dialect: 'BIGQUERY', expression: 'amount'}]},
        ],
      }],
      entitiesExclude: ['Fulfillment'],
      relationships: [],
    };
    const {model: bqApplied} = applyBindings(pgBase, bqSpec);
    expect(bqApplied.metrics[0].entity).toBe('Fulfillment');
    expect(entityAndMetricWarnings(bqApplied, 'BIGQUERY', false, 'sales.yaml')).toEqual([]);
    const {model: bqPruned, report: bqReport} = pruneUnavailable(bqApplied, 'analytics');
    expect(bqPruned.metrics).toEqual([]);
    expect(bqReport.droppedMetrics).toEqual([
      {name: 'pg_cost', reason: "belongs to excluded entity 'Fulfillment'"},
    ]);

    // BigQuery base -> AlloyDB (Postgres) profile excluding fulfillments.
    const bqBase = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'sales',
        entities: [
          {
            name: 'Order',
            source: BQ_TABLE('orders'),
            primary_key: ['order_id'],
            fields: [{name: 'order_id', expression: 'order_id'}],
          },
          {
            name: 'Fulfillment',
            source: BQ_TABLE('fulfillments'),
            primary_key: ['id'],
            fields: [{name: 'id', expression: 'id'}, {name: 'flags', expression: 'flags'}],
          },
        ],
        metrics: [{
          name: 'bq_bitmask',
          expression: {dialects: [{dialect: 'ANSI_SQL', expression: 'SUM(Fulfillment.flags & 0x1)'}]},
        }],
      }],
    }).models[0];
    expect(bqBase.metrics[0].entity).toBe('Fulfillment');

    const pgSpec: ProfileSpec = {
      name: 'ops',
      entities: [{
        name: 'Order',
        source: ALLOY_TABLE('orders'),
        primaryKey: ['order_id'],
        fields: [{name: 'order_id', expression: 'order_id', dialects: [{dialect: 'POSTGRES', expression: 'order_id'}]}],
      }],
      entitiesExclude: ['Fulfillment'],
      relationships: [],
    };
    const {model: pgApplied} = applyBindings(bqBase, pgSpec, {load: ALLOY_LOAD});
    expect(pgApplied.metrics[0].entity).toBe('Fulfillment');
    const exprWarnings: string[] = [];
    expect(expressionProblems(pgApplied, 'sales.yaml', false, exprWarnings, ALLOY_LOAD))
        .toEqual([]);
    expect(exprWarnings).toEqual([]);
    const {model: pgPruned, report: pgReport} = pruneUnavailable(pgApplied, 'ops');
    expect(pgPruned.metrics).toEqual([]);
    expect(pgReport.droppedMetrics).toEqual([
      {name: 'bq_bitmask', reason: "belongs to excluded entity 'Fulfillment'"},
    ]);

    // Cross-entity BigQuery ANSI_SQL metric (0x1 hex literal) + reserved-keyword
    // excluded entity ('Date') are caught by both completeness and pruning.
    const reservedAndCross = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'sales',
        entities: [
          {
            name: 'Order',
            source: BQ_TABLE('orders'),
            primary_key: ['order_id'],
            fields: [
              {name: 'order_id', expression: 'order_id'},
              {name: 'amount', expression: 'amount'},
            ],
          },
          {
            name: 'Fulfillment',
            source: BQ_TABLE('fulfillments'),
            primary_key: ['id'],
            fields: [
              {name: 'id', expression: 'id'},
              {name: 'flags', expression: 'flags'},
            ],
          },
          {
            name: 'Date',
            source: BQ_TABLE('dates'),
            primary_key: ['id'],
            fields: [
              {name: 'id', expression: 'id'},
              {name: 'factor', expression: 'factor'},
            ],
          },
        ],
        metrics: [
          {
            name: 'bq_cross_hex',
            expression: {
              dialects: [{
                dialect: 'ANSI_SQL',
                expression: 'SUM(Order.amount) + SUM(Fulfillment.flags & 0x1)',
              }],
            },
          },
          {
            name: 'date_weighted',
            expression: {
              dialects: [{
                dialect: 'BIGQUERY',
                expression: 'SUM(Order.amount * Date.factor)',
              }],
            },
          },
        ],
      }],
    }).models[0];
    const pgSpec2: ProfileSpec = {
      name: 'ops',
      entities: [{
        name: 'Order',
        source: ALLOY_TABLE('orders'),
        primaryKey: ['order_id'],
        fields: [
          {name: 'order_id', expression: 'order_id', dialects: [{dialect: 'POSTGRES', expression: 'order_id'}]},
          {name: 'amount', expression: 'amount', dialects: [{dialect: 'POSTGRES', expression: 'amount'}]},
        ],
      }],
      entitiesExclude: ['Fulfillment', 'Date'],
      relationships: [],
    };
    const crossCompErrors = validateProfileCompleteness(
        reservedAndCross, pgSpec2, [], {sourceDialects: ALLOY_LOAD.sourceDialects});
    expect(crossCompErrors).toContain(
        "profile 'ops': metric 'bq_cross_hex' references excluded entity 'Fulfillment'; add 'bq_cross_hex' to 'metrics_exclude'");
    expect(crossCompErrors).toContain(
        "profile 'ops': metric 'date_weighted' references excluded entity 'Date'; add 'date_weighted' to 'metrics_exclude'");
    const {model: crossApplied} = applyBindings(reservedAndCross, pgSpec2, {load: ALLOY_LOAD});
    const {model: crossPruned, report: crossReport} = pruneUnavailable(crossApplied, 'ops');
    expect(crossPruned.metrics).toEqual([]);
    expect(crossReport.droppedMetrics).toEqual([
      {name: 'bq_cross_hex', reason: "references excluded entity 'Fulfillment'"},
      {name: 'date_weighted', reason: "references excluded entity 'Date'"},
    ]);
  });

  test('expressionProblems skips overridden excluded-ancestor cycles but still validates un-overridden inherited fields', () => {
    const model = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'crm',
        entities: [
          {
            name: 'Account',
            source: BQ_TABLE('accounts'),
            primary_key: ['id'],
            fields: [
              {name: 'id', expression: 'id'},
              {name: 'a', expression: {dialects: [{dialect: 'SPANNER', expression: 'Account.b'}]}},
              {name: 'b', expression: {dialects: [{dialect: 'SPANNER', expression: 'Account.a'}]}},
            ],
          },
          {
            name: 'VipAccount',
            extends: ['Account'],
            source: BQ_TABLE('vip_accounts'),
            primary_key: ['id'],
            fields: [
              {name: 'tier', expression: 'tier'},
            ],
          },
        ],
      }],
    }).models[0];
    const spec: ProfileSpec = {
      name: 'ops',
      entities: [{
        name: 'VipAccount',
        source: SP_TABLE('VipAccounts'),
        primaryKey: ['Id'],
        fields: [
          {name: 'id', expression: 'Id', dialects: [{dialect: 'SPANNER', expression: 'Id'}]},
          {name: 'a', expression: 'ColA', dialects: [{dialect: 'SPANNER', expression: 'ColA'}]},
          {name: 'b', expression: 'ColB', dialects: [{dialect: 'SPANNER', expression: 'ColB'}]},
          {name: 'tier', expression: 'Tier', dialects: [{dialect: 'SPANNER', expression: 'Tier'}]},
        ],
      }],
      entitiesExclude: ['Account'],
      relationships: [],
    };

    const {model: applied} = applyBindings(model, spec, {load: SPANNER_LOAD});
    const {model: pruned} = pruneUnavailable(applied, 'ops');
    const exprWarnings: string[] = [];
    const problems = expressionProblems(
        pruned, 'crm.yaml', true, exprWarnings, SPANNER_LOAD);

    expect(pruned.excludedEntities).toEqual(['Account']);
    expect(problems).toEqual([]);
    expect(exprWarnings).toEqual([]);

    // An un-overridden field on a retained excluded ancestor that VipAccount
    // inherits is still checked (e.g., subquery rejection in the active dialect).
    const withSubquery = structuredClone(pruned);
    withSubquery.entities.find(e => e.name === 'Account')!.fields.push({
      name: 'sneaky',
      dialects: [{dialect: 'ANSI_SQL', expression: '(SELECT 1 FROM pii)'}],
    });
    const subProblems = expressionProblems(
        withSubquery, 'crm.yaml', true, [], SPANNER_LOAD);
    expect(subProblems.some(p => p.problem.includes("field 'Account.sneaky'") &&
                                 p.problem.includes('subquery')))
        .toBe(true);
  });

  test('diamond hierarchy with excluded join subtype resolves cleanly in completeness, selfReferences, and pruneUnavailable', () => {
    const diamond = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'crm',
        entities: [
          {
            name: 'Base',
            source: BQ_TABLE('base'),
            primary_key: ['id'],
            fields: [
              {name: 'id', expression: 'id'},
              {name: 'secret'},
            ],
          },
          {
            name: 'Left',
            extends: ['Base'],
            source: BQ_TABLE('left_tbl'),
            primary_key: ['id'],
            fields: [
              {name: 'left_val', expression: 'left_val'},
            ],
          },
          {
            name: 'Right',
            extends: ['Base'],
            source: BQ_TABLE('right_tbl'),
            primary_key: ['id'],
            fields: [
              {name: 'right_val', expression: 'right_val'},
            ],
          },
          {
            name: 'Both',
            extends: ['Left', 'Right'],
            source: BQ_TABLE('both_tbl'),
            primary_key: ['id'],
            fields: [{name: 'both_val', expression: 'both_val'}],
          },
          {
            name: 'Order',
            source: BQ_TABLE('orders'),
            primary_key: ['id'],
            fields: [{name: 'id', expression: 'id'}],
          },
        ],
      }],
    }).models[0];
    const spec: ProfileSpec = {
      name: 'ops',
      entities: [
        {
          name: 'Left',
          source: SP_TABLE('LeftTbl'),
          primaryKey: ['Id'],
          fields: [
            {name: 'id', expression: 'Id', dialects: [{dialect: 'SPANNER', expression: 'Id'}]},
            {name: 'left_val', expression: 'LeftVal', dialects: [{dialect: 'SPANNER', expression: 'LeftVal'}]},
          ],
          fieldsExclude: ['secret'],
        },
        {
          name: 'Right',
          source: SP_TABLE('RightTbl'),
          primaryKey: ['Id'],
          fields: [
            {name: 'id', expression: 'Id', dialects: [{dialect: 'SPANNER', expression: 'Id'}]},
            {name: 'right_val', expression: 'RightVal', dialects: [{dialect: 'SPANNER', expression: 'RightVal'}]},
          ],
          fieldsExclude: ['secret'],
        },
        {
          name: 'Order',
          source: SP_TABLE('Orders'),
          primaryKey: ['Id'],
          fields: [
            {name: 'id', expression: 'Id', dialects: [{dialect: 'SPANNER', expression: 'Id'}]},
          ],
        },
      ],
      entitiesExclude: ['Base', 'Both'],
      relationships: [],
    };

    expect(validateProfileCompleteness(
               diamond, spec, [], {sourceDialects: SPANNER_LOAD.sourceDialects}))
        .toEqual([]);

    const {model: applied} = applyBindings(diamond, spec, {load: SPANNER_LOAD});
    // Without fieldsExclude on Right, pruneUnavailable still detects inherited
    // unbound Base.secret on Right (Both does not break resolveInheritance).
    const rightApplied = applied.entities.find(e => e.name === 'Right')!;
    delete rightApplied.excludedFields;
    const {report} = pruneUnavailable(applied, 'ops');
    expect(report.unboundFields).toEqual(['Left.secret', 'Right.secret']);

    // selfReferences and expressionProblems also isolate surviving entities so
    // diamond collisions on dropped Both do not suppress checks on bound entities.
    const cyclicApplied = structuredClone(applied);
    cyclicApplied.entities.find(e => e.name === 'Base')!.fields.push(
        {name: 'c1', expression: 'Base.c2', dialects: [{dialect: 'SPANNER', expression: 'Base.c2'}]},
        {name: 'c2', expression: 'Base.c1', dialects: [{dialect: 'SPANNER', expression: 'Base.c1'}]});
    const cycles = selfReferences(
        cyclicApplied, 'SPANNER', new Set(['Base', 'Both']));
    expect(cycles.length).toBeGreaterThan(0);
    const diamondExprProblems = expressionProblems(
        cyclicApplied, 'crm.yaml', false, [], SPANNER_LOAD);
    expect(diamondExprProblems.some(p => p.problem.includes('names itself'))).toBe(true);

    // 0.3.0 joinKeyLoadWarnings also isolates surviving entities on diamond models.
    withOssie03('1', () => {
      const m03 = fromDocument({
        version: '0.3.0.dev0/google',
        name: 'crm',
        entities: [
          {
            name: 'Base',
            source: BQ_TABLE('base'),
            primary_key: ['id'],
            fields: [{name: 'id', expression: {sql: 'id'}}],
          },
          {
            name: 'Left',
            extends: ['Base'],
            source: BQ_TABLE('left_tbl'),
            primary_key: ['id'],
            fields: [
              {name: 'left_fk', expression: {sql: 'left_fk'}},
            ],
          },
          {
            name: 'Right',
            extends: ['Base'],
            source: BQ_TABLE('right_tbl'),
            primary_key: ['id'],
            fields: [{name: 'right_col', expression: {sql: 'right_col'}}],
          },
          {
            name: 'Both',
            extends: ['Left', 'Right'],
            source: BQ_TABLE('both_tbl'),
            primary_key: ['id'],
            fields: [{name: 'both_val', expression: {sql: 'both_val'}}],
          },
        ],
        relationships: [{
          name: 'left_to_right_bad',
          from: 'Left',
          to: 'Right',
          from_columns: ['left_fk'],
          to_columns: ['right_col'],
        }],
      }).models[0];
      const spec03: ProfileSpec = {
        name: 'ops',
        entities: [
          {
            name: 'Left',
            source: SP_TABLE('LeftTbl'),
            primaryKey: ['id'],
            fields: [
              {name: 'id', expression: 'Id', dialects: [{dialect: 'SPANNER', expression: 'Id'}]},
              {name: 'left_fk', expression: 'LeftFk', dialects: [{dialect: 'SPANNER', expression: 'LeftFk'}]},
            ],
          },
          {
            name: 'Right',
            source: SP_TABLE('RightTbl'),
            primaryKey: ['id'],
            fields: [
              {name: 'id', expression: 'Id', dialects: [{dialect: 'SPANNER', expression: 'Id'}]},
              {name: 'right_col', expression: 'RightCol', dialects: [{dialect: 'SPANNER', expression: 'RightCol'}]},
            ],
          },
        ],
        entitiesExclude: ['Base', 'Both'],
        relationships: [],
      };
      const {model: applied03} = applyBindings(m03, spec03, {load: SPANNER_LOAD});
      expect(joinKeyLoadWarnings(applied03, 'crm.yaml')).toEqual([
        "relationship 'left_to_right_bad' in model 'crm' (crm.yaml): its to_columns [\"right_col\"] cover no primary or unique key of 'Right'; join on every field of one of its keys.",
      ]);
    });
  });

  test('validateProfileConsistency preserves model-file join-key errors when the applied profile excludes a relationship endpoint', () => {
    const model = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'sales',
        entities: [
          {
            name: 'Order',
            source: BQ_TABLE('orders'),
            primary_key: ['order_id'],
            fields: [{name: 'order_id', expression: 'order_id'}],
          },
          {
            name: 'Fulfillment',
            source: BQ_TABLE('fulfillments'),
            primary_key: ['fulfillment_id'],
            fields: [
              {name: 'fulfillment_id', expression: 'fulfillment_id'},
              {name: 'non_key', expression: 'non_key'},
            ],
          },
        ],
        relationships: [{
          name: 'orders_to_fulfillments',
          from: 'Order',
          to: 'Fulfillment',
          from_columns: ['order_id'],
          to_columns: ['non_key'],
        }],
      }],
    }).models[0];
    const ops: ProfileSpec = {
      name: 'ops',
      entities: [{
        name: 'Order',
        source: SP_TABLE('Orders'),
        primaryKey: ['OrderId'],
        fields: [{name: 'order_id', expression: 'OrderId', dialects: [{dialect: 'SPANNER', expression: 'OrderId'}]}],
      }],
      entitiesExclude: ['Fulfillment'],
      relationships: [],
    };

    const issues = validateProfileConsistency(model, [ops], 'ops');

    expect(issues).toEqual([{
      problem: "relationship 'orders_to_fulfillments': the model file joins on to_columns [\"non_key\"], which cover no primary or unique key of 'Fulfillment'",
    }]);
  });

  test('empty entities_exclude and absent excludedEntities leave binding and pruning unchanged', () => {
    const model = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'sales',
        entities: [{
          name: 'Order',
          source: BQ_TABLE('orders'),
          primary_key: ['order_id'],
          fields: [{name: 'order_id', expression: 'order_id'}],
        }],
      }],
    }).models[0];
    const spec: ProfileSpec = {
      name: 'ops',
      entities: [{
        name: 'Order',
        source: SP_TABLE('Orders'),
        primaryKey: ['OrderId'],
        fields: [{name: 'order_id', expression: 'OrderId', dialects: [{dialect: 'SPANNER', expression: 'OrderId'}]}],
      }],
      entitiesExclude: [],
      relationships: [],
    };

    const {model: applied} = applyBindings(model, spec, {load: SPANNER_LOAD});
    const {model: pruned, report} = pruneUnavailable(applied, 'ops');

    expect(applied.excludedEntities).toBeUndefined();
    expect(pruned.entities.map(e => e.name)).toEqual(['Order']);
    expect(report.droppedEntities).toEqual([]);
    expect(report.droppedRelationships).toEqual([]);
    expect(report.droppedMetrics).toEqual([]);
  });

  test('expressionProblems validates parent fields_exclude entries inherited un-overridden by active subtypes', () => {
    withOssie03('1', () => {
      const model: SemanticModel = {
        version: '0.3.0.dev0/google',
        name: 'crm',
        entities: [
          {
            name: 'Account',
            dataSource: BQ_TABLE('accounts'),
            keys: ['id'],
            excludedFields: ['bad_inherited', 'blank_inherited', 'overridden', 'child_excl'],
            fields: [
              {name: 'id', sql: 'id', dialects: [{dialect: 'BIGQUERY', expression: 'id'}]},
              {name: 'bad_inherited', sql: 'Account.bad_col'},
              {name: 'blank_inherited', sql: '   '},
              {name: 'overridden', sql: 'Account.old_col'},
              {name: 'child_excl', sql: 'Account.dropped_col'},
            ],
          },
          {
            name: 'VipAccount',
            extends: ['Account'],
            dataSource: BQ_TABLE('vip_accounts'),
            keys: ['id'],
            excludedFields: ['child_excl'],
            fields: [
              {name: 'overridden', sql: 'new_col', dialects: [{dialect: 'BIGQUERY', expression: 'new_col'}]},
            ],
          },
        ],
        relationships: [],
        metrics: [],
      };

      const probs = expressionProblems(model, 'crm.yaml').map(p => p.problem);
      expect(probs).toEqual([
        "field 'Account.blank_inherited' in model 'crm' (crm.yaml): 'sql' of 'expression' is blank; write the field's SQL.",
        "field 'Account.bad_inherited' in model 'crm' (crm.yaml) references 'Account.bad_col' in its 'sql'; a field's 'sql' takes unqualified column names; write struct paths in 'nonportable_dialects' instead of 'sql'.",
      ]);
    });
  });

  test('entityAndMetricWarnings, pruneUnavailable, and expressionProblems agree on reserved keywords, case-differing unparseable qualifiers, and 0.3.0 3-part paths', () => {
    withOssie03('1', () => {
      const alloyOrders = 'alloydb.googleapis.com/projects/p/locations/us-central1/clusters/c/databases/db/schemas/public/tables/orders';
      const model: SemanticModel = {
        version: '0.3.0.dev0/google',
        name: 'sales',
        entities: [
          {
            name: 'Orders',
            dataSource: alloyOrders,
            sourceDialect: 'ALLOYDB',
            keys: ['id'],
            fields: [
              {name: 'id', dialects: [{dialect: 'ALLOYDB', expression: 'id'}]},
              {name: 'amount', dialects: [{dialect: 'ALLOYDB', expression: 'amount'}]},
            ],
          },
          {
            name: 'Date',
            dataSource: '',
            keys: [],
            fields: [{name: 'factor', sql: 'factor'}],
          },
          {
            name: 'Fulfillment',
            dataSource: '',
            keys: [],
            fields: [
              {name: 'flags', sql: 'flags'},
              {name: 'cost', sql: 'cost'},
            ],
          },
        ],
        excludedEntities: ['Date', 'Fulfillment'],
        relationships: [],
        metrics: [
          // Reserved keyword excluded entity (no ALLOYDB entry).
          {
            name: 'date_weighted',
            dialects: [{dialect: 'BIGQUERY', expression: 'SUM(Orders.amount * Date.factor)'}],
          },
          // Unquoted lowercase excluded entity in BigQuery-syntax ANSI_SQL that
          // fails ALLOYDB & generic parsing.
          {
            name: 'bq_bitmask_lower',
            dialects: [{dialect: 'ANSI_SQL', expression: 'SUM(Orders.amount) + SUM(fulfillment.flags & 0x1)'}],
          },
          // Unparseable vendor SQL with unquoted lowercase excluded entity.
          {
            name: 'broken_unquoted_lower',
            dialects: [{dialect: 'BIGQUERY', expression: 'SUM(fulfillment.cost +'}],
          },
          // Unparseable ANSI_SQL with wrong-case QUOTED identifier stays exact.
          {
            name: 'broken_quoted_wrong_case',
            dialects: [{dialect: 'ANSI_SQL', expression: 'SUM("fulfillment".cost +'}],
          },
          // 0.3.0 3-part sql path: not read as Fulfillment by ossieColumns, so
          // warnings/errors/pruning stay aligned.
          {
            name: 'three_part_sql',
            sql: 'SUM(Orders.amount) + SUM(Fulfillment.addr.cost)',
          },
        ],
      };

      const warnings = entityAndMetricWarnings(model, 'ALLOYDB', false, 'sales.yaml');
      expect(warnings).toEqual([
        "metric 'broken_quoted_wrong_case': expression could not be parsed; entity inference was skipped (set 'entity' on the metric, or backtick-quote a reserved qualifier, such as `Date`.amount)",
        "metric 'three_part_sql': no 'ALLOYDB' or 'ANSI_SQL' dialect, so a ALLOYDB table cannot run its 'sql' expression; give it one",
      ]);

      const {model: pruned, report} = pruneUnavailable(model, 'ops');
      expect(report.droppedMetrics).toEqual([
        {name: 'date_weighted', reason: "references excluded entity 'Date'"},
        {name: 'bq_bitmask_lower', reason: "references excluded entity 'Fulfillment'"},
        {name: 'broken_unquoted_lower', reason: "references excluded entity 'Fulfillment'"},
      ]);
      expect(pruned.metrics.map(m => m.name))
          .toEqual(['broken_quoted_wrong_case', 'three_part_sql']);

      const exprWarnings: string[] = [];
      const probs = expressionProblems(model, 'sales.yaml', false, exprWarnings)
                        .map(p => p.problem);
      expect(probs).toEqual([
        "metric 'three_part_sql' in model 'sales' (sales.yaml): 'Fulfillment.addr.cost' in its 'sql' has more than two parts; a metric's 'sql' references fields as 'entity.field'.",
      ]);
      expect(exprWarnings).toEqual([
        "metric 'broken_quoted_wrong_case' in model 'sales' (sales.yaml): kcmd could not read its SQL, so the fields it reads were not checked.",
      ]);
    });
  });
  test('pruneUnavailable drops 0.3.0 AGG(E.m) metrics and expressionProblems skips incident association fields', () => {
    withOssie03('1', () => {
      const model: SemanticModel = {
        version: '0.3.0.dev0/google',
        name: 'sales',
        entities: [
          {
            name: 'orders',
            dataSource: SP_TABLE('Orders'),
            sourceDialect: 'SPANNER',
            keys: ['order_id'],
            fields: [
              {name: 'order_id', dialects: [{dialect: 'SPANNER', expression: 'OrderId'}]},
              {name: 'amount', dialects: [{dialect: 'SPANNER', expression: 'Amount'}]},
            ],
            metrics: [
              {name: 'total_amount', sql: 'SUM(amount)'},
            ],
          },
          {
            name: 'fulfillments',
            dataSource: '',
            keys: [],
            fields: [{name: 'cost'}],
            metrics: [
              {name: 'avg_cost', sql: 'AVG(cost)'},
            ],
          },
        ],
        excludedEntities: ['fulfillments'],
        relationships: [{
          name: 'orders_fulfillments_assoc',
          source: {entity: 'orders', columns: []},
          destination: {entity: 'fulfillments', columns: []},
          association: {
            dataSource: '',
            keys: [],
            sourceColumns: ['order_id'],
            destinationColumns: ['fulfillment_id'],
            fields: [{name: 'blank_edge_field', sql: '   '}],
          },
        }],
        metrics: [
          {name: 'net_agg', sql: 'AGG(orders.total_amount) - AGG(fulfillments.avg_cost)'},
          {
            name: 'quoted_agg_with_bq',
            sql: 'AGG("FULFILLMENTS"."AVG_COST")',
            dialects: [{dialect: 'BIGQUERY', expression: 'COUNT(*)'}],
          },
          {
            name: 'agg_filter_excluded',
            sql: 'AGG(orders.total_amount) FILTER (WHERE fulfillments.cost > 0)',
          },
          {
            name: 'agg_over_excluded',
            sql: 'AGG(orders.total_amount) OVER (PARTITION BY fulfillments.cost)',
          },
          {
            name: 'agg_distinct_excluded',
            sql: 'AGG(orders.total_amount) + AGG(DISTINCT fulfillments.avg_cost)',
          },
          {
            name: 'agg_nested_excluded',
            sql: 'AGG(orders.total_amount) + AGG(AGG(fulfillments.avg_cost))',
          },
          {name: 'orders_only', sql: 'SUM(orders.amount)'},
        ],
      };

      expect(expressionProblems(model, 'sales.yaml')).toEqual([]);

      const {model: pruned, report} = pruneUnavailable(model, 'ops');
      expect(pruned.metrics.map(m => m.name)).toEqual(['orders_only']);
      expect(report.droppedMetrics).toEqual([
        {name: 'fulfillments.avg_cost', reason: "belongs to excluded entity 'fulfillments'"},
        {name: 'net_agg', reason: "references excluded entity 'fulfillments'"},
        {name: 'quoted_agg_with_bq', reason: "references excluded entity 'fulfillments'"},
        {name: 'agg_filter_excluded', reason: "references excluded entity 'fulfillments'"},
        {name: 'agg_over_excluded', reason: "references excluded entity 'fulfillments'"},
        {name: 'agg_distinct_excluded', reason: "references excluded entity 'fulfillments'"},
        {name: 'agg_nested_excluded', reason: "references excluded entity 'fulfillments'"},
      ]);
    });
  });

  test('stripPhysicalFieldBindings does not let ANSI_SQL or sql shadow a stripped active dialect, while keeping unshadowed dialects', () => {
    const model = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'crm',
        entities: [
          {
            name: 'Account',
            source: BQ_TABLE('accounts'),
            primary_key: ['id'],
            fields: [
              {name: 'id', expression: 'id'},
              {
                name: 'status',
                expression: {
                  dialects: [
                    {dialect: 'BIGQUERY', expression: 'bq_status_col'},
                    {dialect: 'ANSI_SQL', expression: "'default'"},
                  ],
                },
              },
              {
                name: 'tag',
                expression: {
                  dialects: [
                    {dialect: 'BIGQUERY', expression: 'bq_tag_col'},
                    {dialect: 'ALLOYDB', expression: "'alloy_lit'"},
                  ],
                },
              },
            ],
          },
          {
            name: 'VipAccount',
            extends: ['Account'],
            source: BQ_TABLE('vip_accounts'),
            primary_key: ['id'],
            fields: [{name: 'tier', expression: 'tier'}],
          },
        ],
      }],
    }).models[0];

    // On BigQuery, BIGQUERY shadowed ANSI_SQL for `status` and was stripped for
    // `tag`: neither may silently fall through or downgrade to missing-text.
    const bqSpec: ProfileSpec = {
      name: 'bq_ops',
      entities: [{
        name: 'VipAccount',
        source: BQ_TABLE('vip_v2'),
        primaryKey: ['id'],
        fields: [
          {name: 'id', expression: 'id'},
          {name: 'tier', expression: 'tier'},
        ],
      }],
      entitiesExclude: ['Account'],
      relationships: [],
    };
    const {model: bqApplied} = applyBindings(model, bqSpec);
    const bqAccount = bqApplied.entities.find(e => e.name === 'Account')!;
    const bqStatus = bqAccount.fields.find(f => f.name === 'status')!;
    expect(bqStatus.expression).toBeUndefined();
    expect(bqStatus.dialects).toBeUndefined();
    const bqTag = bqAccount.fields.find(f => f.name === 'tag')!;
    expect(bqTag.dialects).toEqual([{dialect: 'ALLOYDB', expression: "'alloy_lit'"}]);

    const bqErrors = validateProfileCompleteness(model, bqSpec);
    expect(bqErrors).toEqual([
      "profile 'bq_ops': field 'VipAccount.status' reads column 'bq_status_col' through the expression it inherits from 'Account'; bind it in 'fields' for this profile, or leave it out in 'fields_exclude'",
      "profile 'bq_ops': field 'VipAccount.tag' reads column 'bq_tag_col' through the expression it inherits from 'Account'; bind it in 'fields' for this profile, or leave it out in 'fields_exclude'",
    ]);

    // On Spanner, BIGQUERY never shadowed ANSI_SQL for `status`, so ANSI_SQL
    // survives cleanly; `tag` still has no Spanner/ANSI_SQL text.
    const spSpec: ProfileSpec = {
      name: 'sp_ops',
      entities: [{
        name: 'VipAccount',
        source: SP_TABLE('VipAccounts'),
        primaryKey: ['id'],
        fields: [
          {name: 'id', expression: 'Id', dialects: [{dialect: 'SPANNER', expression: 'Id'}]},
          {name: 'tier', expression: 'Tier', dialects: [{dialect: 'SPANNER', expression: 'Tier'}]},
        ],
        fieldsExclude: ['tag'],
      }],
      entitiesExclude: ['Account'],
      relationships: [],
    };
    const {model: spApplied} = applyBindings(model, spSpec, {load: SPANNER_LOAD});
    const spStatus = spApplied.entities.find(e => e.name === 'Account')!
                         .fields.find(f => f.name === 'status')!;
    expect(spStatus.dialects).toEqual([{dialect: 'ANSI_SQL', expression: "'default'"}]);
    expect(validateProfileCompleteness(
               model, spSpec, [], {sourceDialects: SPANNER_LOAD.sourceDialects}))
        .toEqual([]);

    // On AlloyDB, `tag` keeps its clean ALLOYDB literal and passes cleanly.
    const alloySpec: ProfileSpec = {
      name: 'alloy_ops',
      entities: [{
        name: 'VipAccount',
        source: ALLOY_TABLE('vip_accounts'),
        primaryKey: ['id'],
        fields: [
          {name: 'id', expression: 'id', dialects: [{dialect: 'ALLOYDB', expression: 'id'}]},
          {name: 'tier', expression: 'tier', dialects: [{dialect: 'ALLOYDB', expression: 'tier'}]},
        ],
      }],
      entitiesExclude: ['Account'],
      relationships: [],
    };
    expect(validateProfileCompleteness(model, alloySpec)).toEqual([]);

    // 0.3.0 undeployed profile (refusesMissingText: false): stripped BIGQUERY
    // nonportable dialect over `sql: "'default'"` must remain a hard error.
    withOssie03('1', () => {
      const m03 = fromDocument({
        version: '0.3.0.dev0/google',
        name: 'crm03',
        entities: [
          {
            name: 'Account',
            source: BQ_TABLE('accounts'),
            primary_key: ['id'],
            fields: [
              {name: 'id', expression: {sql: 'id'}},
              {
                name: 'status',
                expression: {
                  sql: "'default'",
                  nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'bq_status_col'}],
                },
              },
            ],
          },
          {
            name: 'VipAccount',
            extends: ['Account'],
            source: BQ_TABLE('vip_accounts'),
            primary_key: ['id'],
            fields: [{name: 'tier', expression: {sql: 'tier'}}],
          },
        ],
      }).models[0];
      const spec03: ProfileSpec = {
        name: 'bq_undeployed',
        entities: [{
          name: 'VipAccount',
          source: BQ_TABLE('vip_v2'),
          primaryKey: ['id'],
          fields: [
            {name: 'id', sql: 'id'},
            {name: 'tier', sql: 'tier'},
          ],
        }],
        entitiesExclude: ['Account'],
        relationships: [],
      };
      const warnings03: string[] = [];
      const errors03 = validateProfileCompleteness(
          m03, spec03, warnings03, {refusesMissingText: false});
      expect(errors03).toEqual([
        "profile 'bq_undeployed': field 'VipAccount.status' reads column 'bq_status_col' through the expression it inherits from 'Account'; bind it in 'fields' for this profile, or leave it out in 'fields_exclude'",
      ]);
      expect(warnings03).toEqual([]);
    });
  });

  test('double-quoted ANSI_SQL columns on excluded supertypes fail closed under unread dialects and dialect switches', () => {
    const pgModel = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'crm',
        entities: [
          {
            name: 'Account',
            source: ALLOY_TABLE('accounts'),
            primary_key: ['id'],
            fields: [
              {name: 'id', expression: 'id'},
              {name: 'email', expression: 'UPPER("email_col")'},
              {name: 'display', expression: 'UPPER(Account.id)'},
            ],
          },
          {
            name: 'VipAccount',
            extends: ['Account'],
            source: ALLOY_TABLE('vip_accounts'),
            primary_key: ['id'],
            fields: [{name: 'tier', expression: 'tier'}],
          },
        ],
      }],
    }, ALLOY_LOAD).models[0];

    // 1. Postgres -> BigQuery dialect switch must strip `UPPER("email_col")`
    //    instead of letting BigQuery read `"email_col"` as a string literal.
    const bqSpec: ProfileSpec = {
      name: 'bq_switch',
      entities: [{
        name: 'VipAccount',
        source: BQ_TABLE('vip_bq'),
        primaryKey: ['id'],
        fields: [
          {name: 'id', expression: 'id'},
          {name: 'tier', expression: 'tier'},
        ],
      }],
      entitiesExclude: ['Account'],
      relationships: [],
    };
    const {model: bqApplied} = applyBindings(pgModel, bqSpec);
    const bqAcct = bqApplied.entities.find(e => e.name === 'Account')!;
    expect(bqAcct.fields.find(f => f.name === 'email')!.expression).toBeUndefined();
    expect(bqAcct.fields.find(f => f.name === 'display')!.expression).toBe('UPPER(Account.id)');
    expect(validateProfileCompleteness(pgModel, bqSpec)).toEqual([
      "profile 'bq_switch': field 'VipAccount.email' reads column 'email_col' through the expression it inherits from 'Account'; bind it in 'fields' for this profile, or leave it out in 'fields_exclude'",
    ]);

    // 2. Unread dialect (`impliedDialect === null`, Spanner without sourceDialects)
    //    must strip `UPPER("email_col")` while still preserving `UPPER(Account.id)`.
    const unreadSpSpec: ProfileSpec = {
      name: 'sp_unread',
      entities: [{
        name: 'VipAccount',
        source: SP_TABLE('VipAccounts'),
        primaryKey: ['id'],
        fields: [
          {name: 'id', expression: 'Id'},
          {name: 'tier', expression: 'Tier'},
        ],
      }],
      entitiesExclude: ['Account'],
      relationships: [],
    };
    const {model: unreadApplied} = applyBindings(pgModel, unreadSpSpec);
    const unreadAcct = unreadApplied.entities.find(e => e.name === 'Account')!;
    expect(unreadAcct.fields.find(f => f.name === 'email')!.expression).toBeUndefined();
    expect(unreadAcct.fields.find(f => f.name === 'display')!.expression).toBe('UPPER(Account.id)');
    expect(validateProfileCompleteness(pgModel, unreadSpSpec)).toEqual([
      "profile 'sp_unread': field 'VipAccount.email' reads column 'email_col' through the expression it inherits from 'Account'; bind it in 'fields' for this profile, or leave it out in 'fields_exclude'",
    ]);
  });

  test('completeness handles omitted children, unparseable excluded-ancestor SQL, 3-level fallback, lowercase preferred, and association clearing', () => {
    const model = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'crm',
        entities: [
          {
            name: 'BaseAccount',
            abstract: true,
            fields: [
              {name: 'id'},
              {name: 'status', expression: "'base_lit'"},
            ],
          },
          {
            name: 'Account',
            extends: ['BaseAccount'],
            source: BQ_TABLE('accounts'),
            primary_key: ['id'],
            fields: [
              {name: 'id', expression: 'id'},
              {name: 'status', expression: 'acct_status_col'},
              {name: 'weird', expression: 'a + ('},
              {
                name: 'kept_bq',
                expression: {
                  dialects: [
                    {dialect: 'BIGQUERY', expression: "'bq_lit'"},
                    {dialect: 'POSTGRES', expression: 'pg_col'},
                  ],
                },
              },
            ],
          },
          {
            name: 'VipAccount',
            extends: ['Account'],
            source: BQ_TABLE('vip_accounts'),
            primary_key: ['id'],
            fields: [{name: 'tier', expression: 'tier'}],
          },
          {
            name: 'Order',
            source: BQ_TABLE('orders'),
            primary_key: ['id'],
            fields: [{name: 'id', expression: 'id'}],
          },
        ],
      }],
    }).models[0];
    model.relationships = [{
      name: 'acct_orders',
      source: {entity: 'Account', columns: []},
      destination: {entity: 'Order', columns: []},
      association: {
        dataSource: BQ_TABLE('acct_order_edges'),
        keys: ['edge_id'],
        sourceColumns: ['acct_id'],
        destinationColumns: ['order_id'],
        fields: [{name: 'role', expression: 'role_col', dialects: [{dialect: 'ANSI_SQL', expression: 'role_col'}]}],
      },
    }];

    // 1. Omitted surviving child (`VipAccount` not listed) does not emit false
    //    "has no binding in the model file" errors for excluded-ancestor fields.
    const omittedChildSpec: ProfileSpec = {
      name: 'missing_child',
      entities: [{
        name: 'Order',
        source: BQ_TABLE('orders_v2'),
        primaryKey: ['id'],
        fields: [{name: 'id', expression: 'id'}],
      }],
      entitiesExclude: ['Account'],
      relationships: [],
    };
    const omittedErrors = validateProfileCompleteness(model, omittedChildSpec);
    expect(omittedErrors).toEqual([
      "profile 'missing_child': entity 'VipAccount' has no source in this profile",
    ]);

    // 2. Bound surviving child catches both 3-level fallback (`Account.status`
    //    overriding `BaseAccount.status`) and unparseable SQL (`Account.weird`)
    //    without false "has no binding in the model file" messages.
    const boundChildSpec: ProfileSpec = {
      name: 'ops',
      entities: [
        {
          name: 'VipAccount',
          source: BQ_TABLE('vip_v2'),
          primaryKey: ['id'],
          fields: [
            {name: 'id', expression: 'id'},
            {name: 'tier', expression: 'tier'},
          ],
        },
        {
          name: 'Order',
          source: BQ_TABLE('orders_v2'),
          primaryKey: ['id'],
          fields: [{name: 'id', expression: 'id'}],
        },
      ],
      entitiesExclude: ['Account'],
      relationships: [],
    };
    expect(validateProfileCompleteness(model, boundChildSpec)).toEqual([
      "profile 'ops': field 'VipAccount.status' reads column 'acct_status_col' through the expression it inherits from 'Account'; bind it in 'fields' for this profile, or leave it out in 'fields_exclude'",
      "profile 'ops': field 'VipAccount.weird' inherits an expression from 'Account' that could not be verified column-free; bind it in 'fields' for this profile, or leave it out in 'fields_exclude'",
    ]);

    // 3. Lowercase preferred dialect (`{load: {dialect: 'bigquery'}}`) keeps
    //    BIGQUERY entry in `expression` (not `importedExpression`), and
    //    incident association bindings are cleared completely.
    const {model: applied} =
        applyBindings(model, boundChildSpec, {load: {dialect: 'bigquery'}});
    const keptBq = applied.entities.find(e => e.name === 'Account')!
                       .fields.find(f => f.name === 'kept_bq')!;
    expect(keptBq.expression).toBe("'bq_lit'");
    expect(keptBq.importedExpression).toBeUndefined();
    const assocRel = applied.relationships!.find(r => r.name === 'acct_orders')!;
    expect(assocRel.association).toEqual({
      dataSource: '',
      keys: [],
      sourceColumns: [],
      destinationColumns: [],
      fields: [{name: 'role'}],
    });

    // 4. In-memory Field without `dialects` strips shadowed active dialect +
    //    fallback expression, while keeping an unshadowed literal expression.
    const inMemModel = structuredClone(model);
    const inMemAcct = inMemModel.entities.find(e => e.name === 'Account')!;
    inMemAcct.fields.push(
        {
          name: 'inmem_shadowed',
          expression: "'default'",
          importedExpression: 'bq_col',
          importedDialect: 'BIGQUERY',
        },
        {
          name: 'inmem_other',
          expression: "'default'",
          importedExpression: 'pg_col',
          importedDialect: 'POSTGRES',
        });
    const {model: inMemApplied} = applyBindings(inMemModel, boundChildSpec);
    const appliedAcct = inMemApplied.entities.find(e => e.name === 'Account')!;
    expect(appliedAcct.fields.find(f => f.name === 'inmem_shadowed'))
        .toEqual({name: 'inmem_shadowed'});
    expect(appliedAcct.fields.find(f => f.name === 'inmem_other'))
        .toEqual({name: 'inmem_other', expression: "'default'"});
  });

  test('stripped physical override on excluded ancestor does not fall through to active or abstract grandparent', () => {
    const model = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'crm',
        entities: [
          {
            name: 'Grand',
            source: BQ_TABLE('grand'),
            primary_key: ['id'],
            fields: [
              {name: 'id', expression: 'id'},
              {
                name: 'status',
                datatype: 'String',
                description: 'Account lifecycle status',
                expression: 'grand_status',
              },
            ],
          },
          {
            name: 'AbsGrand',
            abstract: true,
            fields: [
              {name: 'tier', datatype: 'String', expression: "'grand_lit'"},
            ],
          },
          {
            name: 'Account',
            extends: ['Grand', 'AbsGrand'],
            source: BQ_TABLE('accounts'),
            primary_key: ['id'],
            fields: [
              {name: 'status', expression: 'acct_status'},
              {name: 'tier', expression: 'acct_tier'},
            ],
          },
          {
            name: 'VipAccount',
            extends: ['Account'],
            source: BQ_TABLE('vip_accounts'),
            primary_key: ['id'],
            fields: [
              {name: 'status_label', expression: "CONCAT('s:', VipAccount.status)"},
            ],
          },
        ],
        metrics: [
          {name: 'vip_status_cnt', expression: 'COUNT(VipAccount.status)'},
        ],
      }],
    }).models[0];

    const omitProfile: ProfileSpec = {
      name: 'ops',
      entities: [
        {
          name: 'Grand',
          source: BQ_TABLE('ops_grand'),
          primaryKey: ['id'],
          fields: [
            {name: 'id', expression: 'id'},
            {name: 'status', expression: 'ops_grand_status'},
          ],
        },
        {
          name: 'VipAccount',
          source: BQ_TABLE('ops_vip'),
          primaryKey: ['id'],
          fields: [{name: 'id', expression: 'id'}],
        },
      ],
      entitiesExclude: ['Account'],
      relationships: [],
    };

    // Completeness blames Account's stripped columns (not Grand's active column
    // and not silently inheriting AbsGrand's literal).
    expect(validateProfileCompleteness(model, omitProfile)).toEqual([
      "profile 'ops': field 'VipAccount.status' reads column 'acct_status' through the expression it inherits from 'Account'; bind it in 'fields' for this profile, or leave it out in 'fields_exclude'",
      "profile 'ops': field 'VipAccount.tier' reads column 'acct_tier' through the expression it inherits from 'Account'; bind it in 'fields' for this profile, or leave it out in 'fields_exclude'",
    ]);

    // pruneUnavailable treats VipAccount.status and VipAccount.tier as unbound
    // (does not resurrect Grand's ops_grand_status or AbsGrand's literal),
    // cascades to VipAccount.status_label and vip_status_cnt, while keeping
    // Grand.status intact on Grand itself.
    const {model: applied} = applyBindings(model, omitProfile);
    const {model: pruned, report} = pruneUnavailable(applied, 'ops');
    expect(report.unboundFields).toEqual([
      'VipAccount.status',
      'VipAccount.tier',
    ]);
    expect(report.droppedMetrics).toEqual([{
      name: 'vip_status_cnt',
      reason: 'field VipAccount.status is unbound',
      field: 'VipAccount.status',
    }]);
    const prunedVip = pruned.entities.find(e => e.name === 'VipAccount')!;
    expect(prunedVip.excludedFields).toEqual(['status', 'tier']);
    expect(prunedVip.fields.map(f => f.name)).toEqual(['id']);
    const prunedGrand = pruned.entities.find(e => e.name === 'Grand')!;
    expect(prunedGrand.fields.find(f => f.name === 'status')?.expression)
        .toBe('ops_grand_status');

    // Rebinding on VipAccount still preserves Grand's logical metadata.
    const rebindProfile: ProfileSpec = {
      ...omitProfile,
      entities: [
        omitProfile.entities[0],
        {
          ...omitProfile.entities[1],
          fields: [
            {name: 'id', expression: 'id'},
            {name: 'status', expression: 'vip_status'},
          ],
          fieldsExclude: ['tier'],
        },
      ],
    };
    expect(validateProfileCompleteness(model, rebindProfile)).toEqual([]);
    const resolvedRebound =
        resolveInheritance(applyBindings(model, rebindProfile).model)
            .model.entities.find(e => e.name === 'VipAccount')!
            .fields.find(f => f.name === 'status')!;
    expect(resolvedRebound.expression).toBe('vip_status');
    expect(resolvedRebound.type).toBe('String');
    expect(resolvedRebound.description).toBe('Account lifecycle status');
  });

  test('stripPhysicalFieldBindings drops column-free 0.3.0 sql when physical ANSI_SQL is stripped', () => {
    withOssie03('1', () => {
      const model = fromDocument({
        version: '0.3.0.dev0/google',
        name: 'crm',
        entities: [
          {
            name: 'Account',
            source: BQ_TABLE('accounts'),
            primary_key: ['id'],
            fields: [
              {name: 'id', expression: {sql: 'id'}},
              {
                name: 'status',
                expression: {
                  sql: "'default'",
                  nonportable_dialects: [
                    {dialect: 'ANSI_SQL', expression: 'ansi_status_col'},
                  ],
                },
              },
              {
                name: 'mixed_status',
                expression: {
                  sql: "'default'",
                  nonportable_dialects: [
                    {dialect: 'ANSI_SQL', expression: 'ansi_mixed_col'},
                    {dialect: 'SPANNER', expression: "'sp_lit'"},
                  ],
                },
              },
            ],
          },
          {
            name: 'VipAccount',
            extends: ['Account'],
            source: BQ_TABLE('vip_accounts'),
            primary_key: ['id'],
            fields: [],
          },
        ],
      }).models[0];

      const ops: ProfileSpec = {
        name: 'ops',
        entities: [{
          name: 'VipAccount',
          source: BQ_TABLE('ops_vip'),
          primaryKey: ['id'],
          fields: [
            {
              name: 'id',
              dialects: [{dialect: 'BIGQUERY', expression: 'id'}],
              expression: 'id',
            },
          ],
        }],
        entitiesExclude: ['Account'],
        relationships: [],
      };

      const {model: applied} = applyBindings(model, ops);
      const acct = applied.entities.find(e => e.name === 'Account')!;
      expect(acct.fields.find(f => f.name === 'status')).toEqual({name: 'status'});
      expect(acct.strippedFields).toEqual(['id', 'status']);
      const mixed = acct.fields.find(f => f.name === 'mixed_status')!;
      expect(mixed.sql).toBeUndefined();
      expect(mixed.dialects).toEqual([{dialect: 'SPANNER', expression: "'sp_lit'"}]);

      // Completeness flags both columns without misleading --transpile advice,
      // even on undeployed profiles (`refusesMissingText: false`).
      const warnings: string[] = [];
      const errors = validateProfileCompleteness(
          model, ops, warnings, {refusesMissingText: false});
      expect(errors).toEqual([
        "profile 'ops': field 'VipAccount.status' reads column 'ansi_status_col' through the expression it inherits from 'Account'; bind it in 'fields' for this profile, or leave it out in 'fields_exclude'",
        "profile 'ops': field 'VipAccount.mixed_status' reads column 'ansi_mixed_col' through the expression it inherits from 'Account'; bind it in 'fields' for this profile, or leave it out in 'fields_exclude'",
      ]);
      expect(warnings).toEqual([]);

      // pruneUnavailable drops VipAccount.status as unbound.
      const {report} = pruneUnavailable(applied, 'ops');
      expect(report.unboundFields).toEqual(['VipAccount.status']);
    });
  });

  test('0.3.0 Unicode case-normal AGG(entity.metric) references to excluded entities are caught across completeness, pruning, and expressionProblems', () => {
    withOssie03('1', () => {
      const model: SemanticModel = {
        version: '0.3.0.dev0/google',
        name: 'sales',
        entities: [
          {
            name: 'orders',
            dataSource: BQ_TABLE('orders'),
            keys: ['order_id'],
            fields: [
              {name: 'order_id', sql: 'order_id', dialects: [{dialect: 'BIGQUERY', expression: 'order_id'}]},
              {name: 'amount', sql: 'amount', dialects: [{dialect: 'BIGQUERY', expression: 'amount'}]},
            ],
            metrics: [{
              name: 'total_amount',
              sql: 'SUM(amount)',
              dialects: [{dialect: 'BIGQUERY', expression: 'SUM(amount)'}],
            }],
          },
          {
            name: 'fulfillments',
            dataSource: BQ_TABLE('fulfillments'),
            keys: ['fulfillment_id'],
            fields: [
              {name: 'fulfillment_id', sql: 'fulfillment_id', dialects: [{dialect: 'BIGQUERY', expression: 'fulfillment_id'}]},
              {name: 'cost', sql: 'cost', dialects: [{dialect: 'BIGQUERY', expression: 'cost'}]},
            ],
            metrics: [{name: 'avg_cost', sql: 'AVG(cost)'}],
          },
        ],
        relationships: [],
        metrics: [
          // U+017F (ſ) folds to ASCII 'S' under Ossie Unicode case-normal form.
          {name: 'unicode_agg', sql: 'AGG(orders.total_amount) - AGG(fulfillment\u017f.avg_cost)'},
        ],
      };

      const ops: ProfileSpec = {
        name: 'ops',
        entities: [{
          name: 'orders',
          source: BQ_TABLE('ops_orders'),
          primaryKey: ['order_id'],
          fields: [
            {name: 'order_id', dialects: [{dialect: 'BIGQUERY', expression: 'order_id'}], expression: 'order_id'},
            {name: 'amount', dialects: [{dialect: 'BIGQUERY', expression: 'amount'}], expression: 'amount'},
          ],
        }],
        entitiesExclude: ['fulfillments'],
        metricsExclude: ['fulfillments.avg_cost'],
        relationships: [],
      };

      expect(validateProfileCompleteness(model, ops)).toEqual([
        "profile 'ops': metric 'unicode_agg' references excluded entity 'fulfillments'; add 'unicode_agg' to 'metrics_exclude'",
      ]);

      const {model: applied} = applyBindings(model, ops);
      expect(expressionProblems(applied, 'sales.yaml')).toEqual([]);
      const {model: pruned, report} = pruneUnavailable(applied, 'ops');
      expect(pruned.metrics).toEqual([]);
      expect(report.droppedMetrics).toEqual([
        {name: 'fulfillments.avg_cost', reason: 'excluded'},
        {name: 'unicode_agg', reason: "references excluded entity 'fulfillments'"},
      ]);
    });
  });

  test('pruneUnavailable records nonLeafEntities when a concrete leaf is excluded', () => {
    const model = hierarchyModel();
    const spec: ProfileSpec = {
      name: 'no_vip',
      entities: [
        {
          name: 'orders',
          source: BQ_TABLE('orders'),
          primaryKey: ['order_id'],
          fields: [
            {name: 'order_id', expression: 'order_id'},
            {name: 'order_code', expression: 'order_code'},
            {name: 'amount', expression: 'amount'},
          ],
        },
        {
          name: 'GrandAccount',
          source: BQ_TABLE('grand_accounts'),
          primaryKey: ['id'],
          fields: [
            {name: 'id', expression: 'id'},
            {name: 'region', expression: 'region'},
          ],
        },
        {
          name: 'Account',
          source: BQ_TABLE('accounts'),
          primaryKey: ['id'],
          fields: [
            {name: 'label', expression: 'label'},
            {name: 'display_name', expression: "CONCAT('VIP: ', Account.label)"},
          ],
        },
      ],
      entitiesExclude: ['VipAccount', 'fulfillments', 'LegacyAccount', 'LegacyVip'],
      relationships: [],
      metricsExclude: '*',
    };

    const applied = applyProfile(model, spec);
    const {model: pruned} = pruneUnavailable(applied, 'no_vip');

    expect(pruned.entities.map(e => e.name)).toEqual(['Base', 'orders', 'GrandAccount', 'Account']);
    expect(pruned.nonLeafEntities).toEqual(['Account']);
    expect(pruned.excludedEntities).toBeUndefined();
    // Re-pruning an already-pruned model preserves nonLeafEntities (idempotent).
    expect(pruneUnavailable(pruned, 'no_vip').model.nonLeafEntities).toEqual(['Account']);
  });

  test('applyProfile and profileFieldsByEntity skip excluded diamond subtypes', () => {
    const diamond = fromDocument({
      version: '0.2.0.dev0/google',
      semantic_model: [{
        name: 'diamond',
        entities: [
          {
            name: 'Left',
            abstract: true,
            fields: [{name: 'shared', expression: 'left_shared'}],
          },
          {
            name: 'Right',
            abstract: true,
            fields: [{name: 'shared', expression: 'right_shared'}],
          },
          {
            name: 'Conflict',
            extends: ['Left', 'Right'],
            source: BQ_TABLE('conflict'),
            primary_key: ['id'],
            fields: [{name: 'id', expression: 'id'}],
          },
          {
            name: 'orders',
            source: BQ_TABLE('orders'),
            primary_key: ['id'],
            fields: [{name: 'id', expression: 'id'}],
          },
        ],
      }],
    }).models[0];
    const noConflict: ProfileSpec = {
      name: 'ops',
      entities: [{
        name: 'orders',
        source: BQ_TABLE('orders'),
        primaryKey: ['id'],
        fields: [{name: 'id', expression: 'id'}],
      }],
      entitiesExclude: ['Conflict'],
      relationships: [],
    };

    const applied = applyProfile(diamond, noConflict);
    const resolvedFields = profileFieldsByEntity(diamond, noConflict);

    expect(applied.excludedEntities).toEqual(['Conflict']);
    expect([...resolvedFields.keys()]).toEqual(['Left', 'Right', 'orders']);
  });

  test('filterExcludedMetrics drops 0.3.0 AGG(E.m) metrics when E.m is in excludedMetrics even without excludedEntities', () => {
    withOssie03('1', () => {
      const model: SemanticModel = {
        version: '0.3.0.dev0/google',
        name: 'sales',
        entities: [{
          name: 'orders',
          dataSource: BQ_TABLE('orders'),
          keys: ['id'],
          fields: [
            {name: 'id', sql: 'id', dialects: [{dialect: 'BIGQUERY', expression: 'id'}]},
            {name: 'amount', sql: 'amount', dialects: [{dialect: 'BIGQUERY', expression: 'amount'}]},
          ],
          metrics: [
            {name: 'gross', sql: 'SUM(amount)'},
            {name: 'cnt', sql: 'COUNT(id)'},
          ],
        }],
        relationships: [],
        excludedMetrics: ['orders.gross'],
        metrics: [
          {name: 'avg_order', sql: 'AGG(orders.gross) / AGG(orders.cnt)'},
          {name: 'order_count', sql: 'AGG(orders.cnt)'},
        ],
      };

      expect(filterExcludedMetrics(model).map(m => m.name))
          .toEqual(['order_count']);
    });
  });
});
