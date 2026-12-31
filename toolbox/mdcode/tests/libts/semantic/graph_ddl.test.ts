// Behavior specification for the shared GoogleSQL property-graph generator
// (src/libts/semantic/graph_ddl.ts).
//
// The BigQuery goldens (`bigquery.e2e.test.ts`, `bigquery.test.ts`) pin the
// BigQuery engine's output. This file checks the shared code itself: that each
// of the four engine differences -- names, measures, element metadata, SQL
// text -- comes from the engine.
//

import {describe, expect, test} from 'bun:test';

import {generatePropertyGraph} from '../../../src/libts/semantic/bigquery';
import {generateGraphDdl, GraphEngine} from '../../../src/libts/semantic/graph_ddl';
import {fieldBinding, SemanticModel} from '../../../src/libts/semantic/ir';
import {loadModels} from '../../../src/libts/semantic/loader';
import {applyProfile, pruneUnavailable} from '../../../src/libts/semantic/resolve_profiles';
import {generateSpannerPropertyGraph} from '../../../src/libts/semantic/spanner';


describe('each engine difference comes from the engine', () => {
  // Every hook writes a visible marker, so the expected DDL shows where the
  // shared code puts what each one returns.
  const MARKED: GraphEngine = {
    name: 'Marked',
    table: dataSource => `<table ${dataSource}>`,
    graphName: model => `<graph ${model.name}>`,
    placeMetrics: metrics => new Map([[
      'orders', {
        operands: ['<derived>'],
        measures: metrics.map(m => `<measure ${m.name}>`),
      }
    ]]),
    elementOptions: description =>
        description === undefined ? undefined : `<options ${description}>`,
    fieldOptions: field => field.description === undefined ?
        undefined :
        `<field options ${field.description}>`,
    // Other SQL than the field's own for `order_id` and `amount`, and none for
    // `notes`, so the expected DDL shows every place the graph reads a field's
    // SQL: properties, key and join field resolution, and the filter that
    // leaves out a field the engine has no SQL for.
    fieldExpression: field => {
      switch (field.name) {
        case 'order_id':
          return 'id';
        case 'amount':
          return 'amount_usd';
        case 'notes':
          return undefined;
        default:
          return fieldBinding(field);
      }
    },
    dialect: 'POSTGRES',
  };

  const MODEL: SemanticModel = {
    name: 'shop',
    entities: [
      {
        name: 'orders',
        dataSource: 'p.d.orders',
        keys: ['order_id'],
        description: 'One row per order',
        fields: [
          {name: 'order_id', expression: 'order_id'},
          {name: 'amount', expression: 'amount', description: 'Total'},
          {name: 'customer_id', expression: 'customer_id'},
          {name: 'notes', expression: 'notes'},
          {name: 'memo'},
        ],
      },
      {
        name: 'customers',
        dataSource: 'p.d.customers',
        keys: ['customer_id'],
        fields: [
          {name: 'customer_id', expression: 'cust_id'},
        ],
      },
    ],
    relationships: [
      {
        name: 'placed_by',
        source: {entity: 'orders', columns: ['customer_id']},
        destination: {entity: 'customers', columns: ['customer_id']},
        description: 'Who placed it',
      },
      {
        name: 'gifted_to',
        source: {entity: 'orders', columns: []},
        destination: {entity: 'customers', columns: []},
        description: 'Who received it',
        association: {
          dataSource: 'p.d.gifts',
          keys: ['gift_id'],
          sourceColumns: ['order_id'],
          destinationColumns: ['customer_id'],
          fields: [{
            name: 'message',
            expression: 'card_text',
            description: 'Card text',
          }],
        },
      },
      {
        name: 'from_ghost',
        source: {entity: 'ghost', columns: ['customer_id']},
        destination: {entity: 'customers', columns: ['customer_id']},
      },
    ],
    metrics: [{name: 'revenue', expression: 'SUM(orders.amount)'}],
    actions: [{name: 'refund', parameters: []}],
    constraints: [{name: 'amount_is_positive'}],
  };

  test('names, measures, metadata and SQL text land where the graph puts them',
       () => {
         expect(generateGraphDdl(MODEL, MARKED).ddl).toBe(`\
CREATE OR REPLACE PROPERTY GRAPH <graph shop>
NODE TABLES (
  <table p.d.orders> AS orders
    KEY(id)
    <options One row per order>
    PROPERTIES(
      id AS order_id,
      amount_usd AS amount <field options Total>,
      customer_id,
      <derived>,
      <measure revenue>
    ),
  <table p.d.customers> AS customers
    KEY(cust_id)
    PROPERTIES(
      cust_id AS customer_id
    )
)
EDGE TABLES (
  <table p.d.orders> AS placed_by
    KEY(id)
    SOURCE KEY(id) REFERENCES orders(id)
    DESTINATION KEY(customer_id) REFERENCES customers(cust_id)
    <options Who placed it>
    NO PROPERTIES,
  <table p.d.gifts> AS gifted_to
    KEY(gift_id)
    SOURCE KEY(order_id) REFERENCES orders(id)
    DESTINATION KEY(customer_id) REFERENCES customers(cust_id)
    <options Who received it>
    PROPERTIES(
      card_text AS message <field options Card text>
    ),
  <table ghost> AS from_ghost
    KEY(customer_id)
    SOURCE KEY(customer_id) REFERENCES ghost(customer_id)
    DESTINATION KEY(customer_id) REFERENCES customers(cust_id)
    NO PROPERTIES
);
`);
       });

  // A subtype of a concrete entity carries its label. The supertype forms no
  // node table, the subtype reads its remapped `customer_id` from its own
  // column, and its `LABEL orders` block lists the supertype's properties, in
  // the supertype's order, with the engine's SQL and field metadata. The
  // supertype's own description reaches no element, with a warning.
  test('a class hierarchy takes its metadata and SQL text from the engine',
       () => {
         const model: SemanticModel = {
           name: 'shop',
           entities: [
             {
               name: 'orders',
               dataSource: 'p.d.orders',
               keys: ['order_id'],
               description: 'One row per order',
               fields: [
                 {name: 'order_id', expression: 'order_id'},
                 {
                   name: 'amount',
                   expression: 'amount',
                   description: 'Total'
                 },
                 {name: 'customer_id', expression: 'customer_id'},
               ],
             },
             {
               name: 'gift_orders',
               dataSource: 'p.d.gift_orders',
               keys: ['order_id'],
               extends: ['orders'],
               description: 'Orders sent as gifts',
               fields: [
                 {name: 'customer_id', expression: 'buyer_id'},
               ],
             },
           ],
           relationships: [],
           metrics: [],
         };
         const {ddl, warnings} =
             generateGraphDdl(model, {...MARKED, placeMetrics: () => new Map()});
         expect(ddl).toBe(`\
CREATE OR REPLACE PROPERTY GRAPH <graph shop>
NODE TABLES (
  <table p.d.gift_orders> AS gift_orders
    KEY(id)
    DEFAULT LABEL
    <options Orders sent as gifts>
    PROPERTIES(
      buyer_id AS customer_id,
      id AS order_id,
      amount_usd AS amount <field options Total>
    )
    LABEL orders
    PROPERTIES(
      id AS order_id,
      amount_usd AS amount <field options Total>,
      buyer_id AS customer_id
    )
);
`);
         expect(warnings).toEqual([
           `entity 'orders' is a supertype in a class hierarchy; its ` +
               `metadata is dropped (a supertype is only a LABEL on its ` +
               `subtypes, and Marked accepts OPTIONS only on a table's ` +
               `DEFAULT LABEL)`,
         ]);
       });

  test('warnings name the engine', () => {
    const {warnings} = generateGraphDdl(MODEL, MARKED);
    expect(warnings.filter(w => w.includes('KEY/REFERENCES'))).toEqual([]);
    const computedKey = {
      ...MODEL,
      entities: [MODEL.entities[0], {
        ...MODEL.entities[1],
        fields: [{name: 'customer_id', expression: 'CAST(id AS STRING)'}],
      }],
    };
    expect(generateGraphDdl(computedKey, MARKED).warnings).toContain(
        `entity 'customers': key or join field 'customers.customer_id' reads ` +
        `'CAST(id AS STRING)', which is not one column; a KEY/REFERENCES ` +
        `site requires a column, so Marked will reject the generated DDL`);
    const badJunction = {
      ...MODEL,
      relationships: [
        ...MODEL.relationships.slice(0, 1),
        {
          ...MODEL.relationships[1],
          association: {
            ...MODEL.relationships[1].association!,
            keys: ['CAST(id AS STRING)'],
          },
        },
      ],
    };
    expect(generateGraphDdl(badJunction, MARKED).warnings).toContain(
        `relationship 'gifted_to': key or join column 'CAST(id AS STRING)' ` +
        `is not a physical column name; a KEY/REFERENCES site requires a ` +
        `column, so Marked will reject the generated DDL`);
    expect(warnings).toContain(
        `1 action(s) reach Knowledge Catalog only; the Marked push deploys ` +
        `none of them.`);
    expect(warnings).toContain(
        `1 constraint(s) reach Knowledge Catalog only; the Marked push ` +
        `deploys none of them.`);
    // A field the engine has no SQL for is left out of its node table. One
    // bound by SQL the engine does not read is named against the engine's
    // dialect; one with no SQL at all is unbound.
    expect(warnings).toContain(
        `entity 'orders': field 'notes' has no 'POSTGRES' or 'ANSI_SQL' ` +
        `expression; omitted from the node table`);
    expect(warnings).toContain(
        `entity 'orders': field 'memo' has no column under this binding; ` +
        `omitted from the node table (bind it, or govern the logical model in ` +
        `Knowledge Catalog instead)`);
  });

  test('placeMetrics sees the graph as the shared code built it', () => {
    let seen: {skipped: string[]; parents: string[]; entities: string[]}|
        undefined;
    const model: SemanticModel = {
      ...MODEL,
      entities: [
        ...MODEL.entities,
        {name: 'party', dataSource: '', keys: [], abstract: true, fields: []},
        {
          name: 'keyless',
          dataSource: 'p.d.keyless',
          keys: [],
          fields: [{name: 'x', expression: 'x'}],
        },
        // A concrete parent with a KEY still forms no node table.
        {
          name: 'member',
          dataSource: 'p.d.member',
          keys: ['customer_id'],
          fields: [{name: 'customer_id', expression: 'customer_id'}],
        },
        {
          name: 'vip',
          dataSource: 'p.d.vip',
          keys: ['customer_id'],
          extends: ['party', 'member'],
          fields: [{name: 'customer_id', expression: 'customer_id'}],
        },
      ],
    };
    generateGraphDdl(model, {
      ...MARKED,
      placeMetrics: (_metrics, input) => {
        seen = {
          skipped: [...input.skipped].sort(),
          parents: [...input.parents].sort(),
          entities: [...input.entityByName.keys()].sort(),
        };
        return new Map();
      },
    });
    expect(seen).toEqual({
      skipped: ['keyless', 'member', 'party'],
      parents: ['member', 'party'],
      entities: ['customers', 'keyless', 'member', 'orders', 'party', 'vip'],
    });
  });

  test('0.3.0 self-relationship pins BigQuery and Spanner DDL and deduplicates skipped endpoint warnings', () => {
    const orgYaml = (src: string) => `version: "0.3.0.dev0/google"\nname: org\nentities:\n  - name: employees\n    source: ${src}\n    primary_key: [emp_id]\n    fields:\n      - {name: emp_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: e_id}]}}\n      - {name: manager_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: mgr_id}]}}\nrelationships:\n  - {name: reports_to, from: employees, to: employees, from_columns: [manager_id], to_columns: [emp_id]}\n`;
    const bqModel = loadModels(orgYaml('bigquery.googleapis.com/projects/p/datasets/d/tables/employees')).models[0];
    const spModel = loadModels(orgYaml('spanner.googleapis.com/projects/p/instances/i/databases/db/tables/employees')).models[0];
    const expected = (graph: string, tbl: string) =>
        `CREATE OR REPLACE PROPERTY GRAPH ${graph}\nNODE TABLES (\n  ${tbl} AS employees\n    KEY(e_id)\n    PROPERTIES(\n      e_id AS emp_id,\n      mgr_id AS manager_id\n    )\n)\nEDGE TABLES (\n  ${tbl} AS reports_to\n    KEY(e_id)\n    SOURCE KEY(e_id) REFERENCES employees(e_id)\n    DESTINATION KEY(mgr_id) REFERENCES employees(e_id)\n    NO PROPERTIES\n);\n`;
    expect(generatePropertyGraph(bqModel).ddl).toBe(expected('`p.d.org`', '`p.d.employees`'));
    expect(generateSpannerPropertyGraph(spModel).ddl).toBe(expected('org', 'employees'));

    const keyless = loadModels(`version: "0.3.0.dev0/google"\nname: org\nentities:\n  - name: employees\n    source: bigquery.googleapis.com/projects/p/datasets/d/tables/employees\n    fields:\n      - {name: emp_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: e_id}]}}\n      - {name: manager_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: mgr_id}]}}\n  - name: depts\n    source: bigquery.googleapis.com/projects/p/datasets/d/tables/depts\n    primary_key: [dept_id]\n    fields: [{name: dept_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: d_id}]}}]\nrelationships:\n  - {name: reports_to, from: employees, to: employees, from_columns: [manager_id], to_columns: [emp_id]}\n`).models[0];
    expect(generatePropertyGraph(keyless).warnings).toContain(
        "relationship 'reports_to': references skipped entity 'employees'; edge omitted");
  });
});

describe('entities_exclude graph generation', () => {
  const BQ = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
  const SP = (t: string) => `spanner.googleapis.com/projects/p/instances/i/databases/db/tables/${t}`;

  function hierarchy03Yaml(table: (t: string) => string): string {
    return `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Account
    source: ${table('accounts')}
    primary_key: [account_id]
    fields:
      - {name: account_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: account_id}]}}
      - {name: tier, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: tier}]}}
  - name: VipAccount
    extends: [Account]
    source: ${table('vip_accounts')}
    primary_key: [account_id]
    fields:
      - {name: account_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: account_id}]}}
      - {name: tier, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: tier}]}}
      - {name: concierge, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: concierge}]}}
  - name: orders
    source: ${table('orders')}
    primary_key: [order_id]
    fields:
      - {name: order_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}]}}
      - {name: vip_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: vip_id}]}}
      - {name: amount, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: amount}]}}
    metrics:
      - {name: total_amount, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "SUM(amount)"}]}}
  - name: fulfillments
    source: ${table('fulfillments')}
    primary_key: [fulfillment_id]
    fields:
      - {name: fulfillment_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: fulfillment_id}]}}
      - {name: order_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}]}}
      - {name: cost, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: cost}]}}
    metrics:
      - {name: total_cost, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "SUM(cost)"}]}}
relationships:
  - {name: order_to_vip, from: orders, to: VipAccount, from_columns: [vip_id], to_columns: [account_id]}
  - {name: order_to_fulfillment, from: fulfillments, to: orders, from_columns: [order_id], to_columns: [order_id]}
`;
  }

  const bindEntity = (name: string, source: string, fields: string[]) => ({
    name,
    source,
    fields: fields.map(f => ({name: f, expression: f})),
  });

  test('Q1A: excluded concrete supertype stays as LABEL on bound subtype while excluded leaf, edges, and measures drop on BigQuery', () => {
    const bqBase = loadModels(hierarchy03Yaml(BQ)).models[0];
    const bqApplied = applyProfile(bqBase, {
      name: 'bq_vip',
      entities: [
        bindEntity('VipAccount', BQ('vip_accounts'), ['account_id', 'tier', 'concierge']),
        bindEntity('orders', BQ('orders'), ['order_id', 'vip_id', 'amount']),
      ],
      entitiesExclude: ['Account', 'fulfillments'],
      relationships: [],
    });
    const bqPruned = pruneUnavailable(bqApplied, 'bq_vip').model;

    const bqGraph = generatePropertyGraph(bqPruned);

    expect(bqGraph.elements.filter(e => e.kind === 'node').map(e => e.name))
        .toEqual(['VipAccount', 'orders']);
    expect(bqGraph.elements.filter(e => e.kind === 'edge').map(e => e.name))
        .toEqual(['order_to_vip']);
    expect(bqGraph.ddl).toContain('LABEL Account');
    expect(bqGraph.ddl).toContain('MEASURE(SUM(amount)) AS total_amount');
    expect(bqGraph.ddl).not.toContain('fulfillments');
    expect(bqGraph.ddl).not.toContain('total_cost');
    expect(bqGraph.ddl).not.toContain('`p.d.accounts`');
    expect(bqGraph.warnings).toEqual([]);
  });

  test('Q1A: excluded concrete supertype stays as LABEL on bound subtype while excluded leaf and edges drop on Spanner', () => {
    const spBase = loadModels(hierarchy03Yaml(SP)).models[0];
    const spApplied = applyProfile(spBase, {
      name: 'sp_vip',
      entities: [
        bindEntity('VipAccount', SP('vip_accounts'), ['account_id', 'tier', 'concierge']),
        bindEntity('orders', SP('orders'), ['order_id', 'vip_id', 'amount']),
      ],
      entitiesExclude: ['Account', 'fulfillments'],
      relationships: [],
      metricsExclude: '*',
    });

    const spGraph = generateSpannerPropertyGraph(pruneUnavailable(spApplied, 'sp_vip').model);

    expect(spGraph.elements.filter(e => e.kind === 'node').map(e => e.name))
        .toEqual(['VipAccount', 'orders']);
    expect(spGraph.elements.filter(e => e.kind === 'edge').map(e => e.name))
        .toEqual(['order_to_vip']);
    expect(spGraph.ddl).toContain('LABEL Account');
    expect(spGraph.ddl).not.toContain('fulfillments');
    expect(spGraph.warnings).toEqual([]);
  });

  test('Q1B: excluding concrete leaf does not promote its concrete supertype to a NODE TABLE', () => {
    const base = loadModels(hierarchy03Yaml(BQ)).models[0];
    const applied = applyProfile(base, {
      name: 'no_vip',
      entities: [
        bindEntity('Account', BQ('accounts'), ['account_id', 'tier']),
        bindEntity('orders', BQ('orders'), ['order_id', 'vip_id', 'amount']),
      ],
      entitiesExclude: ['VipAccount', 'fulfillments'],
      relationships: [],
    });
    const pruned = pruneUnavailable(applied, 'no_vip').model;

    const graph = generatePropertyGraph(pruned);
    const unpruned = generatePropertyGraph(applied);

    const expectedAccountWarning =
        "entity 'Account' is extended by another entity, so it has no node " +
        'table, and no entity with a node table extends it, so it produces no graph element';
    expect(graph.elements.filter(e => e.kind === 'node').map(e => e.name))
        .toEqual(['orders']);
    expect(graph.elements.filter(e => e.kind === 'edge')).toEqual([]);
    expect(graph.ddl).not.toContain('`p.d.accounts`');
    expect(graph.warnings).toEqual([expectedAccountWarning]);

    // Direct unpruned applyProfile produces the same node/edge set without
    // bogus skipped-entity edge or no-KEY measure warnings for excluded leaves.
    expect(unpruned.elements.filter(e => e.kind === 'node').map(e => e.name))
        .toEqual(['orders']);
    expect(unpruned.elements.filter(e => e.kind === 'edge')).toEqual([]);
    expect(unpruned.ddl).not.toContain('fulfillments');
    expect(unpruned.ddl).not.toContain('total_cost');
    expect(unpruned.ddl).not.toContain('`p.d.accounts`');
    expect(unpruned.warnings).toEqual([expectedAccountWarning]);
  });

  test('unpruned applyProfile filters cross-entity, single-entity, and metrics_exclude metrics and distinguishes keyless vs excluded edges', () => {
    const yaml = `${hierarchy03Yaml(BQ)}  - {name: order_to_keyless, from: orders, to: keyless, from_columns: [order_id], to_columns: [k_id]}
  - {name: keyless_to_fulfillment, from: keyless, to: fulfillments, from_columns: [k_id], to_columns: [fulfillment_id]}
metrics:
  - {name: net_revenue, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "SUM(orders.amount) - SUM(fulfillments.cost)"}]}}
  - {name: fulfillment_sum, entity: fulfillments, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "SUM(fulfillments.cost)"}]}}
  - {name: fulfillment_agg, expression: {sql: "AGG(fulfillments.avg_cost)", nonportable_dialects: [{dialect: BIGQUERY, expression: "COUNT(*)"}]}}
  - {name: excluded_order_metric, entity: orders, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "COUNT(orders.order_id)"}]}}
  - {name: kept_order_metric, entity: orders, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "SUM(orders.amount)"}]}}
`.replace('relationships:', `  - name: keyless
    source: ${BQ('keyless')}
    fields:
      - {name: k_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: k_id}]}}
relationships:`);
    const bqBase = loadModels(yaml).models[0];
    const bqApplied = applyProfile(bqBase, {
      name: 'bq_ops',
      entities: [
        bindEntity('VipAccount', BQ('vip_accounts'), ['account_id', 'tier', 'concierge']),
        bindEntity('orders', BQ('orders'), ['order_id', 'vip_id', 'amount']),
        bindEntity('keyless', BQ('keyless'), ['k_id']),
      ],
      entitiesExclude: ['Account', 'fulfillments'],
      relationships: [],
      metricsExclude: ['orders.total_amount', 'excluded_order_metric'],
    });

    const bqGraph = generatePropertyGraph(bqApplied);

    expect(bqGraph.ddl).toContain('MEASURE(SUM(amount)) AS kept_order_metric');
    expect(bqGraph.ddl).not.toContain('net_revenue');
    expect(bqGraph.ddl).not.toContain('fulfillment_sum');
    expect(bqGraph.ddl).not.toContain('fulfillment_agg');
    expect(bqGraph.ddl).not.toContain('excluded_order_metric');
    expect(bqGraph.ddl).not.toContain('total_amount');
    expect(bqGraph.ddl).not.toContain('fulfillments.cost');
    expect(bqGraph.warnings).toEqual([
      "entity 'keyless': empty KEY (no primary key); node table skipped, as a graph node requires a KEY",
      "relationship 'order_to_keyless': references skipped entity 'keyless'; edge omitted",
    ]);

    // Spanner unpruned applyProfile omits excluded-entity metrics even without metricsExclude.
    const spBase = loadModels(yaml.replaceAll(BQ(''), SP(''))).models[0];
    const spOnlyEntitiesExcluded = applyProfile(spBase, {
      name: 'sp_ops',
      entities: [
        bindEntity('VipAccount', SP('vip_accounts'), ['account_id', 'tier', 'concierge']),
        bindEntity('orders', SP('orders'), ['order_id', 'vip_id', 'amount']),
        bindEntity('keyless', SP('keyless'), ['k_id']),
      ],
      entitiesExclude: ['Account', 'fulfillments'],
      relationships: [],
    });
    const spPartialWarnings =
        generateSpannerPropertyGraph(spOnlyEntitiesExcluded).warnings.filter(w => w.includes('metric'));
    expect(spPartialWarnings).toEqual([
      "metric 'orders.total_amount' is not emitted: Spanner Graph has no MEASURE, so metrics have no home in it",
      "metric 'excluded_order_metric' is not emitted: Spanner Graph has no MEASURE, so metrics have no home in it",
      "metric 'kept_order_metric' is not emitted: Spanner Graph has no MEASURE, so metrics have no home in it",
    ]);

    const spAllExcluded = applyProfile(spBase, {
      name: 'sp_ops',
      entities: [
        bindEntity('VipAccount', SP('vip_accounts'), ['account_id', 'tier', 'concierge']),
        bindEntity('orders', SP('orders'), ['order_id', 'vip_id', 'amount']),
        bindEntity('keyless', SP('keyless'), ['k_id']),
      ],
      entitiesExclude: ['Account', 'fulfillments'],
      relationships: [],
      metricsExclude: '*',
    });
    expect(generateSpannerPropertyGraph(spAllExcluded).warnings.filter(w => w.includes('metric')))
        .toEqual([]);
  });

  test('throws truthfully when excluding leaves leaves no bound concrete leaf for a NODE TABLE', () => {
    const base = loadModels(`version: "0.3.0.dev0/google"
name: accounts
entities:
  - name: Account
    source: ${BQ('accounts')}
    primary_key: [account_id]
    fields:
      - {name: account_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: account_id}]}}
  - name: VipAccount
    extends: [Account]
    source: ${BQ('vip_accounts')}
    primary_key: [account_id]
    fields:
      - {name: account_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: account_id}]}}
`).models[0];
    const applied = applyProfile(base, {
      name: 'only_parent',
      entities: [{
        name: 'Account',
        source: BQ('accounts'),
        fields: [{name: 'account_id', expression: 'account_id'}],
      }],
      entitiesExclude: ['VipAccount'],
      relationships: [],
    });
    const allExcluded = applyProfile(base, {
      name: 'none',
      entities: [],
      entitiesExclude: ['Account', 'VipAccount'],
      relationships: [],
    });
    const abstractAndExcluded = {
      ...allExcluded,
      entities: [
        {name: 'Base', abstract: true, dataSource: '', keys: [], fields: []},
        ...allExcluded.entities,
      ],
    };

    // After pruning, Account is kept with nonLeafEntities=['Account'].
    expect(() => generatePropertyGraph(pruneUnavailable(applied, 'only_parent').model))
        .toThrow('every entity is abstract or extended by another entity');
    // Before pruning, excludedEntities is still populated on the model.
    expect(() => generatePropertyGraph(applied))
        .toThrow('every entity is abstract, extended by another entity, or excluded');
    expect(() => generatePropertyGraph(allExcluded))
        .toThrow('every entity is abstract, extended by another entity, or excluded');
    expect(() => generatePropertyGraph(abstractAndExcluded))
        .toThrow('every entity is abstract, extended by another entity, or excluded');

    // Vanilla models use 'dataset' wording in both the supertype warning and empty-graph error.
    const vanillaApplied: SemanticModel = {...applied, version: '0.3.0.dev0'};
    expect(() => generatePropertyGraph(vanillaApplied)).toThrow(
        "every dataset is abstract, extended by another dataset, or excluded " +
        "(only a bound concrete leaf forms a node table); a graph requires at " +
        "least one NODE TABLE\ndataset 'Account' is extended by another dataset");
  });
});

describe('niladic datetime property expressions (b/602074585)', () => {
  const bnd = (expression: string, dialect: 'ANSI_SQL'|'BIGQUERY' = 'ANSI_SQL') =>
      ({expression, dialects: [{dialect, expression}]});
  const bqModel = (fields: Array<{name: string; expression: string}>, metrics: SemanticModel['metrics'] = []): SemanticModel => ({
    version: '0.3.0.dev0/google',
    name: 'events',
    entities: [{
      name: 'Event',
      dataSource: 'p.d.events',
      keys: ['id'],
      fields: [
        {name: 'id', ...bnd('id')},
        ...fields.map(f => ({name: f.name, ...bnd(f.expression)})),
      ],
    }],
    relationships: [],
    metrics,
  });

  test.each<[string, string, string]>([
    ['current_date', 'current_date', 'current_date AS current_date'],
    ['current_time', 'current_time', 'current_time AS current_time'],
    ['current_datetime', 'current_datetime', 'current_datetime AS current_datetime'],
    ['CURRENT_TIMESTAMP', 'CURRENT_TIMESTAMP', 'CURRENT_TIMESTAMP AS CURRENT_TIMESTAMP'],
    ['current_date', 'CURRENT_DATE', 'CURRENT_DATE AS current_date'],
    ['CURRENT_TIME', 'current_time', 'current_time AS CURRENT_TIME'],
    ['current_datetime', 'CURRENT_DATETIME', 'CURRENT_DATETIME AS current_datetime'],
    ['current_timestamp', 'CURRENT_TIMESTAMP', 'CURRENT_TIMESTAMP AS current_timestamp'],
    ['current_date', '`current_date`', '`current_date` AS current_date'],
  ])('BigQuery and Spanner emit AS for field %s bound to %s', (name, expr, expected) => {
    const model = bqModel([{name, expression: expr}]);
    for (const ddl of [
      generatePropertyGraph(model).ddl,
      generateSpannerPropertyGraph({...model, entities: [{...model.entities[0], dataSource: 'events'}]}).ddl,
    ]) {
      expect(ddl).toContain(`      ${expected}\n`);
      expect(ddl).toContain('      id,\n');
    }
  });

  test('YAML-loaded niladic fields and measures emit explicit AS on BigQuery and Spanner', () => {
    const bqLoaded = loadModels(`version: "0.3.0.dev0/google"
name: events
entities:
  - name: Event
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/events
    primary_key: [id]
    fields:
      - name: id
        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: id}]}
      - name: current_date
        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: current_date}]}
      - name: quoted_date
        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "\`current_date\`"}]}
    metrics:
      - name: scoped_latest
        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "MAX(current_date)"}]}
metrics:
  - name: latest_call
    expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "MAX(Event.current_date)"}]}
  - name: latest_col
    expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "MAX(Event.quoted_date)"}]}
`).models[0];
    const bq = generatePropertyGraph(bqLoaded).ddl;
    expect(bq).toContain('      current_date AS current_date,\n');
    expect(bq).toContain('      `current_date` AS quoted_date,\n');
    expect(bq).toContain('      current_date AS scoped_latest_input,\n');
    expect(bq).toContain('      `current_date` AS latest_col_input,\n');
    expect(bq).toContain('      MEASURE(MAX(scoped_latest_input)) AS scoped_latest,\n');
    expect(bq).toContain('      MEASURE(MAX(scoped_latest_input)) AS latest_call,\n');
    expect(bq).toContain('      MEASURE(MAX(latest_col_input)) AS latest_col\n');

    const spLoaded = loadModels(`version: "0.3.0.dev0/google"
name: events_sp
entities:
  - name: Event
    source: spanner.googleapis.com/projects/p/instances/i/databases/db/tables/events
    primary_key: [id]
    fields:
      - name: id
        expression: {nonportable_dialects: [{dialect: SPANNER, expression: id}]}
      - name: current_date
        expression: {nonportable_dialects: [{dialect: SPANNER, expression: current_date}]}
      - name: CURRENT_TIMESTAMP
        expression: {nonportable_dialects: [{dialect: SPANNER, expression: CURRENT_TIMESTAMP}]}
`).models[0];
    const sp = generateSpannerPropertyGraph(spLoaded).ddl;
    expect(sp).toContain('      current_date AS current_date,\n');
    expect(sp).toContain('      CURRENT_TIMESTAMP AS CURRENT_TIMESTAMP\n');
  });
});
