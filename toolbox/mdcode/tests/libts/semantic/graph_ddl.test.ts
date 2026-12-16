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
import {generateSpannerPropertyGraph} from '../../../src/libts/semantic/spanner';
import {withOssie03} from '../ossie03';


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
    // SQL: properties, and the filter that leaves out a field the engine has no
    // SQL for. Key and join columns name columns, so they never read it, even
    // where a field has their name.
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
          {name: 'customer_id', expression: 'CAST(customers.id AS STRING)'},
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
            expression: 'gifted_to.card_text',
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
    KEY(order_id)
    <options One row per order>
    PROPERTIES(
      id AS order_id,
      amount_usd AS amount <field options Total>,
      customer_id,
      <derived>,
      <measure revenue>
    ),
  <table p.d.customers> AS customers
    KEY(customer_id)
    PROPERTIES(
      CAST(id AS STRING) AS customer_id
    )
)
EDGE TABLES (
  <table p.d.orders> AS placed_by
    KEY(order_id)
    SOURCE KEY(order_id) REFERENCES orders(order_id)
    DESTINATION KEY(customer_id) REFERENCES customers(customer_id)
    <options Who placed it>
    NO PROPERTIES,
  <table p.d.gifts> AS gifted_to
    KEY(gift_id)
    SOURCE KEY(order_id) REFERENCES orders(order_id)
    DESTINATION KEY(customer_id) REFERENCES customers(customer_id)
    <options Who received it>
    PROPERTIES(
      card_text AS message <field options Card text>
    ),
  <table ghost> AS from_ghost
    KEY(customer_id)
    SOURCE KEY(customer_id) REFERENCES ghost(customer_id)
    DESTINATION KEY(customer_id) REFERENCES customers(customer_id)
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
                 {name: 'customer_id', expression: 'gift_orders.buyer_id'},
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
    KEY(order_id)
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
    // A key named like a field with a computed expression is still a column.
    expect(warnings.filter(w => w.includes('KEY/REFERENCES'))).toEqual([]);
    const computedKey = {
      ...MODEL,
      entities: [MODEL.entities[0],
                 {...MODEL.entities[1], keys: ['CAST(id AS STRING)']}],
    };
    expect(generateGraphDdl(computedKey, MARKED).warnings).toContain(
        `entity 'customers': key or join column 'CAST(id AS STRING)' is not ` +
        `a physical column name; a KEY/REFERENCES site requires a column, so ` +
        `Marked will reject the generated DDL`);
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
          fields: [{name: 'customer_id', expression: 'member.customer_id'}],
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
    withOssie03('1', () => {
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
});
