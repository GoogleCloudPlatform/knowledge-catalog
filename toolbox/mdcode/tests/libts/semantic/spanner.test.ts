// Behavior specification for the Spanner property-graph generator
// (src/libts/semantic/spanner.ts).
//
// The readable "big picture" tests live in `spanner.e2e.test.ts`: a corpus of
// `<fixture>.yaml` inputs, each with a committed `<fixture>.spanner.golden.sql`
// showing the exact generated DDL and warnings. Prefer adding a fixture +
// golden there.
//
// This file holds what a loader fixture CANNOT express: an M:N association
// edge (the open format has no association-table syntax, so its IR is
// hand-built and checked against a committed golden), and degenerate/negative
// inputs and pure GenerateOptions behavior (graph naming, bare table mapping).
// It also checks which field text the graph reads and the rules it shares
// with the BigQuery graph.

import {describe, expect, test} from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';

import {generatePropertyGraph} from '../../../src/libts/semantic/bigquery';
import {nodeKey} from '../../../src/libts/semantic/graph_ddl';
import {Entity, Field, SemanticModel, SqlDialect} from '../../../src/libts/semantic/ir';
import {loadModels} from '../../../src/libts/semantic/loader';
import {GenerateOptions, generateSpannerPropertyGraph} from '../../../src/libts/semantic/spanner';

const FIXTURES = path.join(__dirname, 'fixtures');

// A model with no relationships or metrics unless `more` gives them.
const modelOf = (name: string, entities: Entity[],
                 more: Partial<SemanticModel> = {}): SemanticModel =>
    ({
      version: '0.3.0.dev0/google',
      name,
      entities,
      relationships: [],
      metrics: [],
      ...more,
    });

// An entity with one field per entry of `fields`. A string is the field's
// expression.
const entity = (name: string, dataSource: string, keys: string[],
                fields: Record<string, string|Partial<Field>>,
                more: Partial<Entity> = {}): Entity => ({
  name, dataSource, keys, ...more,
  fields: Object.entries(fields).map(([field, f]) =>
      ({name: field, ...(typeof f === 'string' ? {expression: f} : f)})),
});

// A field's text in each dialect, stored as the loader stores it.
const texts = (sql: Record<string, string>): Partial<Field> => {
  const entries = Object.entries(sql) as [SqlDialect, string][];
  const other = entries.find(([d]) => d !== 'BIGQUERY' && d !== 'ANSI_SQL');
  return {
    expression: sql.BIGQUERY ?? sql.ANSI_SQL,
    dialects: entries.map(([dialect, expression]) => ({dialect, expression})),
    ...other && {importedExpression: other[1], importedDialect: other[0]},
  };
};

// Each engine's name, generator, and quote around graph and table names.
const ENGINES = [
  ['BigQuery', generatePropertyGraph, '`'],
  ['Spanner', generateSpannerPropertyGraph, ''],
] as const;

// The warnings `engine` gives for a graph with node tables for entities
// `listed`, no edge table and no measure. Only BigQuery warns.
const unjoined = (engine: string, listed: string) => engine === 'BigQuery' ?
    [`no relationship joins entities ${listed}, so GRAPH_EXPAND and ` +
     `BQ.SHOW_GRAPH_EXPAND_SCHEMA fail on the graph; declare at least one ` +
     `relationship`] :
    [];

// The trimmed KEY and REFERENCES lines of `ddl`, without a trailing comma.
const keyLines = (ddl: string) => ddl.split('\n')
    .filter(l => /KEY\(|REFERENCES/.test(l))
    .map(l => l.trim().replace(/,$/, ''));

describe(
    'M:N association edge (no association-table syntax in the open format yet)',
    () => {
      // Hand-built because the loader's relationship schema is direct-FK only;
      // it cannot express an edge backed by its own association table with its
      // own KEY and edge properties. The expected DDL is a committed golden
      // (`school_manytomany.spanner.golden.sql`), the Spanner counterpart to
      // the BigQuery association golden, so the two shapes are reviewable side
      // by side.
      const SCHOOL: SemanticModel = {
        version: '0.3.0.dev0/google',
        name: 'school_graph',
        entities: [
          {
            name: 'students',
            dataSource: 'sqlgen-testing.bei_semantic_ir_verify.students',
            keys: ['student_id'],
            fields: [
              {name: 'student_id', expression: 'student_id'},
              {name: 'name', expression: 'name'}
            ]
          },
          {
            name: 'courses',
            dataSource: 'sqlgen-testing.bei_semantic_ir_verify.courses',
            keys: ['course_id'],
            fields: [
              {name: 'course_id', expression: 'course_id'},
              {name: 'title', expression: 'title'}
            ]
          },
        ],
        relationships: [
          {
            name: 'enrollment',
            source: {entity: 'students', columns: ['student_id']},
            destination: {entity: 'courses', columns: ['course_id']},
            association: {
              dataSource: 'sqlgen-testing.bei_semantic_ir_verify.enrollment',
              keys: ['enrollment_id'],
              sourceColumns: ['student_id'],
              destinationColumns: ['course_id'],
              fields: [{
                name: 'grade',
                expression: 'grade',
                description: 'Letter grade'
              }]
            }
          },
        ],
        metrics: [],
      };

      test('the association graph matches its committed golden DDL', () => {
        const {ddl} = generateSpannerPropertyGraph(SCHOOL);
        const golden =
            path.join(FIXTURES, 'school_manytomany.spanner.golden.sql');
        if (process.env.UPDATE_GOLDENS) {
          fs.writeFileSync(golden, ddl);
          return;
        }
        expect(ddl).toBe(fs.readFileSync(golden, 'utf8'));
      });

      test(
          'an edge property carries no OPTIONS (Spanner has no per-element options)',
          () => {
            // The junction's `grade` field has a description; on BigQuery that
            // becomes an OPTIONS clause, on Spanner it is dropped.
            const {ddl} = generateSpannerPropertyGraph(SCHOOL);
            expect(ddl).toContain('grade');
            expect(ddl).not.toContain('OPTIONS');
          });
    });

describe('graph naming', () => {
  const oneEntity = (): SemanticModel => ({
    version: '0.3.0.dev0/google',
    name: 'my_model',
    relationships: [],
    metrics: [],
    entities: [{
      name: 'orders',
      dataSource: 'proj.ds.orders',
      keys: ['id'],
      fields: [{name: 'id', expression: 'id'}]
    }],
  });

  test(
      'the graph name defaults to the model name, bare (no project.dataset)',
      () => {
        const {ddl} = generateSpannerPropertyGraph(oneEntity());
        expect(ddl).toContain('CREATE OR REPLACE PROPERTY GRAPH my_model');
      });

  test('opts.graphName overrides the model name', () => {
    const {ddl} =
        generateSpannerPropertyGraph(oneEntity(), {graphName: 'chosen'});
    expect(ddl).toContain('CREATE OR REPLACE PROPERTY GRAPH chosen');
  });

  test('a non-simple graph name is backtick-quoted', () => {
    // A hyphen is not a valid unquoted GoogleSQL identifier; the graph name
    // from a deployment-target URI can contain one, so it must be quoted.
    const opts: GenerateOptions = {graphName: 'sales-graph'};
    const {ddl} = generateSpannerPropertyGraph(oneEntity(), opts);
    expect(ddl).toContain('CREATE OR REPLACE PROPERTY GRAPH `sales-graph`');
  });

  test(
      'an unbound field (no column) is omitted from the node table with a warning',
      () => {
        // Pruning normally removes unbound fields; generating DDL without
        // pruning (e.g. straight from a bindingOptional load) must not emit the
        // field as a phantom bare column.
        const model = oneEntity();
        model.entities[0].fields.push({name: 'notes'});  // no expression/binding
        const {ddl, warnings} = generateSpannerPropertyGraph(model);
        expect(ddl).not.toContain('notes');
        expect(warnings.some(
                   w => w.includes('notes') && w.includes('no column')))
            .toBe(true);
      });
});

describe('bare table mapping', () => {
  const withSource = (source: string): SemanticModel => ({
    version: '0.3.0.dev0/google',
    name: 'm',
    relationships: [],
    metrics: [],
    entities: [{
      name: 'orders',
      dataSource: source,
      keys: ['id'],
      fields: [{name: 'id', expression: 'id'}]
    }],
  });

  test('a three-part source reduces to its final table segment', () => {
    const {ddl} = generateSpannerPropertyGraph(withSource('proj.ds.Orders'));
    expect(ddl).toContain('Orders AS orders');
    expect(ddl).not.toContain('proj.ds.Orders');
  });

  test('a bare source is used as-is', () => {
    const {ddl} = generateSpannerPropertyGraph(withSource('Orders'));
    expect(ddl).toContain('Orders AS orders');
  });

  test('a backtick-quoted final segment is unwrapped to its bare name', () => {
    const {ddl} = generateSpannerPropertyGraph(withSource('proj.ds.`Orders`'));
    expect(ddl).toContain('Orders AS orders');
  });

  test('a Spanner resource-name URI reduces to its table, keeping a named schema', () => {
    for (const [table, want] of [
      ['Orders', 'Orders'], ['ops.stations', 'ops.stations'],
      ['ops.Order', 'ops.`Order`'],
    ]) {
      const {ddl} = generateSpannerPropertyGraph(withSource(
          `//spanner.googleapis.com/projects/p/instances/i/databases/d/tables/${table}`));
      expect(ddl).toContain(` ${want} AS orders`);
      expect(ddl).not.toContain('googleapis');
    }
  });

  test('a scheme:// source URI reduces to its final path segment', () => {
    const {ddl} =
        generateSpannerPropertyGraph(withSource('iceberg://cat/db/Orders'));
    expect(ddl).toContain('Orders AS orders');
    expect(ddl).not.toContain('iceberg');
  });

  test(
      'a dot INSIDE a quoted final segment does not split the table name',
      () => {
        // The naive `split('.')` mangled `weird.name` into `name`; the quoted
        // segment must survive whole (and be re-quoted, since it is not a
        // simple identifier).
        const {ddl} =
            generateSpannerPropertyGraph(withSource('proj.ds.`weird.name`'));
        expect(ddl).toContain('`weird.name` AS orders');
        expect(ddl).not.toContain('name AS orders');
      });

  test(
      'a query source is emitted verbatim (parenthesized) with a warning',
      () => {
        const {ddl, warnings} =
            generateSpannerPropertyGraph(withSource('SELECT * FROM t'));
        expect(ddl).toContain('(SELECT * FROM t) AS orders');
        expect(warnings.some(w => w.includes('looks like a query'))).toBe(true);
      });
});

describe(
    'remapped physical columns (a profile binds fields to differently named columns)',
    () => {
      // A binding profile can map a logical field onto a differently named
      // physical column (a warehouse's `o_orderkey` vs an operational store's
      // `OrderId`). In 0.3.0, keys and join lists name declared fields, and
      // DDL generation resolves each field's bound physical column at every
      // structural site -- node KEY, edge KEY / SOURCE KEY / DESTINATION KEY,
      // and each REFERENCES target -- never emitting the property alias, or
      // Spanner rejects the DDL
      // ("Column 'o_orderkey' not found in table 'Orders'"). PROPERTIES still
      // exposes the alias. Mirrors the BigQuery leg.
      const remapped = (): SemanticModel => ({
        version: '0.3.0.dev0/google',
        name: 'sales',
        metrics: [],
        entities: [
          {
            name: 'orders',
            dataSource: 'Orders',
            keys: ['o_orderkey'],
            fields: [
              {name: 'o_orderkey', expression: 'OrderId'},
              {name: 'o_custkey', expression: 'CustomerId'},
            ],
          },
          {
            name: 'customer',
            dataSource: 'Customers',
            keys: ['c_custkey'],
            fields: [
              {name: 'c_custkey', expression: 'CustomerId'},
              {name: 'c_name', expression: 'FullName'},
            ],
          },
        ],
        relationships: [{
          name: 'orders_to_customer',
          source: {entity: 'orders', columns: ['o_custkey']},
          destination: {entity: 'customer', columns: ['c_custkey']},
        }],
      });

      test(
          'node KEY names the physical column, PROPERTIES keeps the alias',
          () => {
            const {ddl} = generateSpannerPropertyGraph(remapped());
            expect(ddl).toContain('KEY(OrderId)');
            expect(ddl).not.toContain('KEY(o_orderkey)');
            expect(ddl).toContain('OrderId AS o_orderkey');
          });

      test(
          'edge SOURCE/DESTINATION KEY and REFERENCES name physical columns',
          () => {
            const {ddl} = generateSpannerPropertyGraph(remapped());
            expect(ddl).toContain(
                'SOURCE KEY(OrderId) REFERENCES orders(OrderId)');
            expect(ddl).toContain(
                'DESTINATION KEY(CustomerId) REFERENCES customer(CustomerId)');
            // The FK's logical name may still appear as a PROPERTIES alias
            // (`CustomerId AS o_custkey`); it must not appear at a key site.
            expect(ddl).not.toContain('KEY(o_custkey)');
          });

      test(
          'a key field whose expression is not one column is warned (Spanner needs a bare column)',
          () => {
            const model = remapped();
            model.entities[0].fields[0].expression = 'UPPER(OrderId)';
            const {warnings} = generateSpannerPropertyGraph(model);
            expect(warnings.some(
                       w => w.includes('UPPER(OrderId)') &&
                           w.includes('not one column')))
                .toBe(true);
          });
    });

describe('degenerate inputs', () => {
  test(
      'a model with no entities throws (an empty NODE TABLES is invalid DDL)',
      () => {
        expect(
            () => generateSpannerPropertyGraph({
              version: '0.3.0.dev0/google',
              name: 'm',
              entities: [],
              relationships: [],
              metrics: [],
            }))
            .toThrow(/at least one NODE TABLE/);
      });

  test('an entity with no KEY is skipped and warned', () => {
    const model: SemanticModel = {
      version: '0.3.0.dev0/google',
      name: 'm',
      relationships: [],
      metrics: [],
      entities: [
        {
          name: 'good',
          dataSource: 'ds.good',
          keys: ['id'],
          fields: [{name: 'id', expression: 'id'}]
        },
        {name: 'bad', dataSource: 'ds.bad', keys: [], fields: []},
      ],
    };
    const {ddl, warnings} = generateSpannerPropertyGraph(model);
    expect(ddl).toContain('good AS good');
    expect(ddl).not.toContain('AS bad');
    expect(warnings.some(w => w.includes('empty KEY'))).toBe(true);
  });
});

describe('reserved-word names in an M:N association edge are quoted', () => {
  // The open format has no association-table syntax, so this hand-built IR is
  // the only path that exercises renderAssociationEdge's identifier quoting on
  // the Spanner leg: the edge alias, KEY, SOURCE KEY / DESTINATION KEY columns,
  // and both REFERENCES labels, each named with a GoogleSQL reserved keyword.
  // Table names stay bare (Spanner graphs live in one database).
  const RW_ASSOC: SemanticModel = {
    version: '0.3.0.dev0/google',
    name: 'rw_assoc',
    entities: [
      {
        name: 'Order',
        dataSource: 'proj.ds.orders',
        keys: ['order'],
        fields: [{name: 'order', expression: '`order`'}],
      },
      {
        name: 'Group',
        dataSource: 'proj.ds.groups',
        keys: ['id'],
        fields: [{name: 'id', expression: 'id'}],
      },
    ],
    relationships: [{
      name: 'from',
      source: {entity: 'Order', columns: ['order']},
      destination: {entity: 'Group', columns: ['id']},
      association: {
        dataSource: 'proj.ds.order_group',
        keys: ['order'],
        sourceColumns: ['order'],
        destinationColumns: ['id'],
        fields: [],
      },
    }],
    metrics: [],
  };

  test('every reserved identifier position in the edge is backtick-quoted', () => {
    const {ddl} = generateSpannerPropertyGraph(RW_ASSOC, {});
    expect(ddl).toContain('order_group AS `from`');
    expect(ddl).toContain('KEY(`order`)');
    expect(ddl).toContain('SOURCE KEY(`order`) REFERENCES `Order`(`order`)');
    expect(ddl).toContain('DESTINATION KEY(id) REFERENCES `Group`(id)');
  });
});

test('a field reads its SPANNER text, else its ANSI_SQL text, without comments', () => {
  // Spanner reads `#` as a comment, where PostgreSQL reads an operator. `share`
  // is written only for Snowflake, and a transpile pass wrote BigQuery SQL into
  // its `expression`.
  const {ddl, warnings} = generateSpannerPropertyGraph(modelOf('shop', [
    entity('orders', 'Orders', ['id'], {
      id: 'order_id -- the key',
      cust: 'cust_id /* the customer */',
      order_day: texts({BIGQUERY: 'TIMESTAMP_TRUNC(order_ts, DAY)',
                        SPANNER: "TIMESTAMP_TRUNC(order_ts, DAY, 'UTC')",
                        ANSI_SQL: "DATE_TRUNC('day', order_ts)"}),
      order_month: texts({BIGQUERY: 'TIMESTAMP_TRUNC(order_ts, MONTH)',
                          ANSI_SQL: "DATE_TRUNC('month', order_ts)"}),
      region: texts({BIGQUERY: 'region_code'}),
      ratio: texts({SNOWFLAKE: 'DIV0(a, b)'}),
      share: {...texts({SNOWFLAKE: 'DIV0(a, b)'}), expression: 'SAFE_DIVIDE(a, b)'},
      flags: texts({POSTGRES: 'flags # 1'}),
      net: texts({POSTGRES: 'net_amount # in cents',
                  SPANNER: 'net_amount # in cents'}),
      tax: texts({POSTGRES: 'tax_amount # 1', ANSI_SQL: 'tax_amount # 1'}),
      fee: {importedExpression: 'fee_amount -- in cents',
            importedDialect: 'SPANNER'},
    }),
    entity('customers', 'customers', ['cid'],
           {cid: 'customer_id # key'}),
  ], {relationships: [{name: 'placed_by',
                       source: {entity: 'orders', columns: ['cust']},
                       destination: {entity: 'customers', columns: ['cid']}}]}));
  for (const text of [
         `TIMESTAMP_TRUNC(order_ts, DAY, 'UTC') AS order_day`,
         `DATE_TRUNC('month', order_ts) AS order_month`, 'net_amount AS net',
         'tax_amount AS tax', 'fee_amount AS fee', 'KEY(order_id)',
         'KEY(customer_id)', 'SOURCE KEY(order_id) REFERENCES orders(order_id)',
         'DESTINATION KEY(cust_id) REFERENCES customers(customer_id)']) {
    expect(ddl).toContain(text);
  }
  for (const text of ['TIMESTAMP_TRUNC(order_ts, MONTH)', 'region', 'ratio',
                      'share', 'DIV0', 'SAFE_DIVIDE', 'flags', '#', 'in cents',
                      'the key', 'the customer']) {
    expect(ddl).not.toContain(text);
  }
  expect(warnings).toEqual(['region', 'ratio', 'share', 'flags'].map(
      f => `entity 'orders': field '${f}' has no 'SPANNER' or 'ANSI_SQL' ` +
          `expression; omitted from the node table`));
});

describe('rules the Spanner graph shares with the BigQuery graph', () => {
  // Customer inherits `email` from the concrete parent Person and maps it to
  // another column. Person is a parent, so it has no node table, and Customer
  // reads its own column under its own label and under `Person`.
  test('a subtype that remaps an inherited column keeps its own', () => {
    const model = modelOf('people', [
      entity('Person', 'Person', ['id'], {id: 'id', email: 'email'}),
      entity('Customer', 'Customer', ['id'], {id: 'id', email: 'contact_email'},
             {extends: ['Person']}),
    ]);
    for (const [engine, generate, q] of ENGINES) {
      const {ddl, warnings} = generate(model);
      expect(ddl, engine).toBe(`\
CREATE OR REPLACE PROPERTY GRAPH ${q}people${q}
NODE TABLES (
  ${q}Customer${q} AS Customer
    KEY(id)
    DEFAULT LABEL
    PROPERTIES(
      id,
      contact_email AS email
    )
    LABEL Person
    PROPERTIES(
      id,
      contact_email AS email
    )
);
`);
      expect(warnings, engine).toEqual([]);
    }
  });

  // Only a concrete leaf, an entity that is not abstract and that no other
  // entity extends, forms a node table. A match on `customer` would otherwise
  // return the parent's own rows as well as its subtypes'.
  test('a concrete entity that another extends gets no node table, and its label rides on its descendants', () => {
    const model = modelOf('shop', [
      entity('customer', 'Customer', ['id'],
             {id: 'id', name: 'full_name', email: 'email'}),
      entity('vip_customer', 'VipCustomer', ['id'],
             {id: 'id', tier: 'tier', name: 'full_name', email: 'email'},
             {extends: ['customer']}),
      entity('gold_customer', 'GoldCustomer', ['id'], {
        id: 'id',
        perk: 'perk',
        tier: 'tier',
        name: 'full_name',
        email: 'email',
      }, {extends: ['vip_customer']}),
    ]);
    for (const [engine, generate, q] of ENGINES) {
      const {ddl, warnings} = generate(model);
      expect(ddl, engine).toBe(`\
CREATE OR REPLACE PROPERTY GRAPH ${q}shop${q}
NODE TABLES (
  ${q}GoldCustomer${q} AS gold_customer
    KEY(id)
    DEFAULT LABEL
    PROPERTIES(
      id,
      perk,
      tier,
      full_name AS name,
      email
    )
    LABEL vip_customer
    PROPERTIES(
      id,
      tier,
      full_name AS name,
      email
    )
    LABEL customer
    PROPERTIES(
      id,
      full_name AS name,
      email
    )
);
`);
      expect(warnings, engine).toEqual([]);
    }
  });

  // A parent whose only descendants form no node table has no table to carry
  // its label, and neither has an abstract entity above it. With no leaf table
  // at all there is no graph.
  test('a concrete parent with no descendant node table produces no graph element', () => {
    const noKey = (e: string) => `entity '${e}': empty KEY (no primary key); ` +
        `node table skipped, as a graph node requires a KEY`;
    const customer = entity('customer', 'Customer', ['id'], {id: 'id'});
    const vip = entity('vip_customer', 'VipCustomer', [],
                       {id: 'id', tier: 'tier'}, {extends: ['customer']});
    const orders = entity('orders', 'Orders', ['id'], {id: 'id'});
    for (const [engine, generate] of ENGINES) {
      const {ddl, warnings} = generate(modelOf('shop', [customer, vip, orders]));
      expect(ddl, engine).not.toContain('Customer');
      expect(warnings, engine).toEqual([
        noKey('vip_customer'),
        `entity 'customer' is extended by another entity, so it has no node ` +
            `table, and no entity with a node table extends it, so it ` +
            `produces no graph element`,
      ]);
      const party = entity('party', '', [], {}, {abstract: true});
      const partyCustomer = entity('customer', 'Customer', ['id'], {id: 'id'},
                                   {extends: ['party']});
      expect(generate(modelOf('shop', [party, partyCustomer, vip, orders]))
                 .warnings,
             engine)
          .toEqual([
            noKey('vip_customer'),
            `abstract entity 'party' has no table, and no entity with a node ` +
                `table extends it, so it produces no graph element`,
            `entity 'customer' is extended by another entity, so it has no ` +
                `node table, and no entity with a node table extends it, so ` +
                `it produces no graph element`,
          ]);
      expect(() => generate(modelOf('shop', [customer, vip])), engine)
          .toThrow('cannot generate a property graph: every concrete leaf ' +
                   'entity was skipped because it has no primary key');
      expect(() => generate(modelOf('shop', [
        customer,
        entity('promo', '', [], {}, {abstract: true, extends: ['customer']}),
      ])), engine)
          .toThrow('cannot generate a property graph: every entity is ' +
                   'abstract or extended by another entity (only a concrete ' +
                   'leaf forms a node table)');
    }
  });

  // An abstract entity is skipped for being abstract, not for a missing key, so
  // when every other entity lacks a key the error names the leaves.
  test('the no-node-table error beside an abstract entity says every concrete leaf lacks a key', () => {
    const model = modelOf('shop', [
      entity('party', '', [], {}, {abstract: true}),
      entity('drafts', 'Drafts', [], {id: 'id'}),
    ]);
    for (const [engine, generate] of ENGINES) {
      expect(() => generate(model), engine)
          .toThrow('cannot generate a property graph: every concrete leaf ' +
                   'entity was skipped because it has no primary key');
    }
  });

  // BigQuery requires every table that carries a label to declare the same
  // properties under it. A live test with two leaves under `customer`, one
  // leaving out `email`, failed with "The label 'customer' is defined with
  // different property declarations". The label now carries only the fields
  // both leaves bind, and each leaf reads them from its own columns.
  test('an ancestor label carries the same properties on every leaf, without one a leaf excludes', () => {
    const model = modelOf('shop', [
      entity('customer', 'Customer', ['id'],
             {id: 'id', name: 'full_name', email: 'email'}),
      entity('retail_customer', 'RetailCustomer', ['id'],
             {id: 'id', name: 'shopper_name', email: 'email'},
             {extends: ['customer']}),
      entity('wholesale_customer', 'WholesaleCustomer', ['id'],
             {id: 'id', name: 'company_name', terms: 'payment_terms'},
             {extends: ['customer'], excludedFields: ['email']}),
    ]);
    for (const [engine, generate, q] of ENGINES) {
      const {ddl, warnings} = generate(model);
      expect(ddl, engine).toBe(`\
CREATE OR REPLACE PROPERTY GRAPH ${q}shop${q}
NODE TABLES (
  ${q}RetailCustomer${q} AS retail_customer
    KEY(id)
    DEFAULT LABEL
    PROPERTIES(
      id,
      shopper_name AS name,
      email
    )
    LABEL customer
    PROPERTIES(
      id,
      shopper_name AS name
    ),
  ${q}WholesaleCustomer${q} AS wholesale_customer
    KEY(id)
    DEFAULT LABEL
    PROPERTIES(
      id,
      company_name AS name,
      payment_terms AS terms
    )
    LABEL customer
    PROPERTIES(
      id,
      company_name AS name
    )
);
`);
      expect(warnings, engine)
          .toEqual(unjoined(
              engine, "'retail_customer' and 'wholesale_customer'"));
    }
  });

  test('leaves that share none of an ancestor\'s fields carry its label with NO PROPERTIES', () => {
    const model = modelOf('contacts', [
      entity('contact', 'Contact', [], {phone: 'phone', email: 'email'}),
      entity('caller', 'Caller', ['caller_id'],
             {caller_id: 'caller_id', phone: 'phone'},
             {extends: ['contact'], excludedFields: ['email']}),
      entity('mailer', 'Mailer', ['mailer_id'],
             {mailer_id: 'mailer_id', email: 'email'},
             {extends: ['contact'], excludedFields: ['phone']}),
    ]);
    for (const [engine, generate] of ENGINES) {
      const {ddl, warnings} = generate(model);
      expect([...ddl.matchAll(/LABEL contact\s+(.*)/g)].map(m => m[1]), engine)
          .toEqual(['NO PROPERTIES,', 'NO PROPERTIES']);
      expect(ddl, engine).toContain('PROPERTIES(\n      caller_id,\n      phone\n    )');
      expect(ddl, engine).toContain('PROPERTIES(\n      mailer_id,\n      email\n    )');
      expect(warnings, engine)
          .toEqual(unjoined(engine, "'caller' and 'mailer'"));
    }
  });

  // With no sibling to agree with, the label keeps every inherited field the
  // leaf binds, here all but the one it excludes.
  test('a leaf alone under a concrete ancestor keeps every bound inherited field under its label', () => {
    const model = modelOf('shop', [
      entity('customer', 'Customer', ['id'],
             {id: 'id', name: 'full_name', email: 'email', phone: 'phone'}),
      entity('vip_customer', 'VipCustomer', ['id'],
             {id: 'id', tier: 'tier', name: 'full_name', email: 'email'},
             {extends: ['customer'], excludedFields: ['phone']}),
    ]);
    for (const [engine, generate] of ENGINES) {
      const {ddl, warnings} = generate(model);
      expect(ddl, engine).toContain(`\
    LABEL customer
    PROPERTIES(
      id,
      full_name AS name,
      email
    )
);
`);
      expect(warnings, engine).toEqual([]);
    }
  });

  // A profile exclusion on a parent excludes nothing from the graph, since the
  // parent has no node table: its label lists every field the leaves bind.
  test('a field a parent excludes stays under its label on every leaf', () => {
    const model = modelOf('shop', [
      entity('customer', 'Customer', ['id'], {id: 'id', email: 'email'},
             {excludedFields: ['email']}),
      entity('retail_customer', 'RetailCustomer', ['id'],
             {id: 'id', email: 'email'}, {extends: ['customer']}),
      entity('wholesale_customer', 'WholesaleCustomer', ['id'],
             {id: 'id', email: 'email'}, {extends: ['customer']}),
    ]);
    for (const [engine, generate] of ENGINES) {
      const {ddl, warnings} = generate(model);
      expect(
          ddl.match(/LABEL customer\n    PROPERTIES\(\n      id,\n      email\n    \)/g),
          engine)
          .toHaveLength(2);
      expect(warnings, engine)
          .toEqual(unjoined(
              engine, "'retail_customer' and 'wholesale_customer'"));
    }
  });

  // Spanner drops the metric with a warning, and BigQuery emits it. The
  // lineitem fixture declares only a unique key on orders and no primary key on
  // either entity, so no entity has a primary key and the error comes before
  // any metric is reached.
  test('metric warnings come after the entity warnings, and the no-node-table error leaves them out', () => {
    const noKey = (e: string) => `entity '${e}': empty KEY (no primary key); ` +
        `node table skipped, as a graph node requires a KEY`;
    const shop = modelOf('shop', [
      entity('orders', 'Orders', ['id'], {id: 'id', amount: 'amount'}),
      entity('drafts', 'Drafts', [], {id: 'id'}),
      entity('party', '', [], {}, {abstract: true}),
    ], {metrics: [{name: 'revenue', entity: 'orders',
                   expression: 'SUM(orders.amount)'}]});
    const [lineitem] =
        loadModels(
            fs.readFileSync(
                path.join(FIXTURES, 'ossie03', 'lineitem_databricks_ext.yaml'),
                'utf8'))
            .models;
    for (const [engine, generate] of ENGINES) {
      expect(generate(shop).warnings, engine).toEqual([
        noKey('drafts'),
        `abstract entity 'party' has no table, and no entity with a node ` +
            `table extends it, so it produces no graph element`,
        ...engine === 'Spanner' ?
            [`metric 'revenue' is not emitted: Spanner Graph has no MEASURE, ` +
             `so metrics have no home in it`] :
            [],
      ]);
      expect(() => generate(lineitem), engine).toThrow(new Error(
          'cannot generate a property graph: every entity was skipped ' +
          'because it has no primary key (a graph node requires a KEY); a ' +
          `graph requires at least one NODE TABLE\n${noKey('lineitem')}\n` +
          noKey('orders')));
    }
  });

  // A field written only for the other engine is left out. A label or edge
  // that this leaves with nothing to list gets NO PROPERTIES, since a missing
  // clause would expose every column of its table.
  test('NO PROPERTIES on an abstract label, a concrete parent\'s label and an association edge', () => {
    for (const [engine, generate, q] of ENGINES) {
      const otherOnly = (column: string) =>
          texts({[engine === 'Spanner' ? 'BIGQUERY' : 'SPANNER']: column});
      const {ddl, warnings} = generate(modelOf('parties', [
        entity('Party', '', [], {email: {}}, {abstract: true}),
        entity('Customer', 'Customer', ['id'],
               {id: 'id', email: otherOnly('c_email')}, {extends: ['Party']}),
        entity('Supplier', 'Supplier', ['id'], {id: 'id', email: 's_email'},
               {extends: ['Party']}),
        entity('Person', 'Person', [], {email: otherOnly('p_email')}),
        entity('Employee', 'Employee', ['emp_id'],
               {emp_id: 'emp_id', tier: 'tier'}, {extends: ['Person']}),
      ], {relationships: [{
        name: 'supplied_by',
        source: {entity: 'Customer', columns: ['id']},
        destination: {entity: 'Supplier', columns: ['id']},
        association: {dataSource: 'CustomerSuppliers', keys: ['link_id'],
                      sourceColumns: ['customer_id'],
                      destinationColumns: ['supplier_id'],
                      fields: [{name: 'grade', ...otherOnly('grade')}]},
      }]}));
      expect(ddl, engine).toBe(`\
CREATE OR REPLACE PROPERTY GRAPH ${q}parties${q}
NODE TABLES (
  ${q}Customer${q} AS Customer
    KEY(id)
    DEFAULT LABEL
    PROPERTIES(
      id
    )
    LABEL Party
    NO PROPERTIES,
  ${q}Supplier${q} AS Supplier
    KEY(id)
    DEFAULT LABEL
    PROPERTIES(
      id,
      s_email AS email
    )
    LABEL Party
    NO PROPERTIES,
  ${q}Employee${q} AS Employee
    KEY(emp_id)
    DEFAULT LABEL
    PROPERTIES(
      emp_id,
      tier
    )
    LABEL Person
    NO PROPERTIES
)
EDGE TABLES (
  ${q}CustomerSuppliers${q} AS supplied_by
    KEY(link_id)
    SOURCE KEY(customer_id) REFERENCES Customer(id)
    DESTINATION KEY(supplier_id) REFERENCES Supplier(id)
    NO PROPERTIES
);
`);
      expect(warnings.filter(w => w.includes('KEY/REFERENCES')), engine)
          .toEqual([]);
    }
  });

  // An element with nothing to list for any other reason gets NO PROPERTIES
  // too. Without the clause, the engine exposes every column of the table,
  // including one a profile leaves out. Here Customer, Party's one leaf,
  // excludes Party's only field, and the association table declares none.
  test('an element with nothing to list gets NO PROPERTIES', () => {
    const model = modelOf('shop', [
      entity('Orders', 'Orders', ['order_id'], {order_id: 'order_id'}),
      entity('Party', '', [], {email: {}}, {abstract: true}),
      entity('Customer', 'Customer', ['id'], {id: 'id', email: 'c_email'},
             {extends: ['Party'], excludedFields: ['email']}),
    ], {relationships: [{
      name: 'gifted_to',
      source: {entity: 'Orders', columns: ['order_id']},
      destination: {entity: 'Customer', columns: ['id']},
      association: {dataSource: 'Gifts', keys: ['gift_id'],
                    sourceColumns: ['order_id'],
                    destinationColumns: ['customer_id'], fields: []},
    }]});
    for (const [engine, generate, q] of ENGINES) {
      const {ddl, warnings} = generate(model);
      expect(ddl, engine).toBe(`\
CREATE OR REPLACE PROPERTY GRAPH ${q}shop${q}
NODE TABLES (
  ${q}Orders${q} AS Orders
    KEY(order_id)
    PROPERTIES(
      order_id
    ),
  ${q}Customer${q} AS Customer
    KEY(id)
    DEFAULT LABEL
    PROPERTIES(
      id
    )
    LABEL Party
    NO PROPERTIES
)
EDGE TABLES (
  ${q}Gifts${q} AS gifted_to
    KEY(gift_id)
    SOURCE KEY(order_id) REFERENCES Orders(order_id)
    DESTINATION KEY(customer_id) REFERENCES Customer(id)
    NO PROPERTIES
);
`);
      expect(warnings, engine).toEqual([]);
    }
  });
});

// A node table is keyed by its entity's primary_key alone. An entity with only
// unique_keys gets no node table on either engine, and any edge or measure on
// it is skipped when a caller generates DDL directly.
describe('a node with no primary key, on both engines', () => {
  // customers states no primary key, only unique_keys.
  const customers = (more: Partial<Entity> = {}) => entity(
      'customers', 'Customers', [],
      {
        name: 'name',
        customer_code: 'customer_code',
        email: 'email',
        region_fk: 'region_fk',
      },
      {uniqueKeys: [['customer_code'], ['email']], ...more});
  const orders = entity(
      'orders', 'Orders', ['order_id'],
      {order_id: 'order_id', cust_code: 'cust_code', amount: 'amount'});
  const regions = entity(
      'regions', 'Regions', ['region_id'],
      {region_id: 'region_id', label: 'label'});
  const skippedNode = (name: string) =>
      `entity '${name}': empty KEY (no primary key); node table skipped, ` +
      `as a graph node requires a KEY`;

  test('nodeKey reads only primary_key, and an entity with only unique_keys ' +
           'gets no node table or incoming edges',
       () => {
         expect(nodeKey(orders)).toEqual(['order_id']);
         expect(nodeKey(customers())).toEqual([]);
         const model = modelOf('shop', [
           orders, customers(),
           entity('drafts', 'Drafts', [], {note: 'note'}, {uniqueKeys: [[]]}),
         ], {relationships: [
           {
             name: 'placed_by',
             source: {entity: 'orders', columns: ['cust_code']},
             destination: {entity: 'customers', columns: ['customer_code']},
           },
           {
             name: 'gifted_to',
             source: {entity: 'orders', columns: []},
             destination: {entity: 'customers', columns: []},
             association: {
               dataSource: 'Gifts',
               keys: ['gift_id'],
               sourceColumns: ['order_id'],
               destinationColumns: ['customer_code'],
               fields: [],
             },
           },
         ]});
         for (const [engine, generate] of ENGINES) {
           const {ddl, warnings} = generate(model);
           expect(keyLines(ddl), engine).toEqual(['KEY(order_id)']);
           expect(ddl, engine).not.toContain('AS customers');
           expect(ddl, engine).not.toContain('AS drafts');
           expect(ddl, engine).not.toContain('EDGE TABLES');
           expect(warnings, engine).toEqual([
             skippedNode('customers'),
             skippedNode('drafts'),
             `relationship 'placed_by': references skipped entity ` +
                 `'customers'; edge omitted`,
             `relationship 'gifted_to': references skipped entity ` +
                 `'customers'; edge omitted`,
           ]);
         }
       });

  test('an edge from an entity with only unique_keys is omitted', () => {
    const model = modelOf('shop', [customers(), regions], {relationships: [{
      name: 'lives_in',
      source: {entity: 'customers', columns: ['region_fk']},
      destination: {entity: 'regions', columns: ['region_id']},
    }]});
    for (const [engine, generate] of ENGINES) {
      const {ddl, warnings} = generate(model);
      expect(keyLines(ddl), engine).toEqual(['KEY(region_id)']);
      expect(ddl, engine).not.toContain('EDGE TABLES');
      expect(warnings, engine).toEqual([
        skippedNode('customers'),
        `relationship 'lives_in': references skipped entity 'customers'; ` +
            `edge omitted`,
      ]);
    }
  });

  test('a metric anchored to an entity with only unique_keys is skipped, and ' +
           'a lone unique_keys entity throws',
       () => {
         const lone = modelOf('shop', [customers()]);
         const withOrders = modelOf('shop', [orders, customers()], {metrics: [
           {name: 'customer_count', entity: 'customers', expression: 'COUNT(*)'},
         ]});
         for (const [engine, generate] of ENGINES) {
           expect(() => generate(lone), engine).toThrow(new Error(
               'cannot generate a property graph: every entity was skipped ' +
               'because it has no primary key (a graph node requires a KEY); ' +
               'a graph requires at least one NODE TABLE\n' +
               skippedNode('customers')));
           const {ddl, warnings} = generate(withOrders);
           expect(ddl, engine).not.toContain('MEASURE');
           expect(warnings, engine).toEqual([
             skippedNode('customers'),
             engine === 'BigQuery' ?
                 `metric 'customer_count' targets entity 'customers', which ` +
                     `has no KEY and was skipped; metric dropped` :
                 `metric 'customer_count' is not emitted: Spanner Graph has ` +
                     `no MEASURE, so metrics have no home in it`,
           ]);
         }
       });
});

describe('a comment in a field expression', () => {
  // Left in, a line comment runs to the end of the line and swallows the
  // ` AS <name>` after the expression, and the comma after that.
  const model: SemanticModel = {
    version: '0.3.0.dev0/google',
    name: 'm',
    relationships: [],
    metrics: [],
    entities: [{
      name: 'orders',
      dataSource: 'Orders',
      keys: ['id'],
      fields: [
        {name: 'id', expression: 'order_id -- the key'},
        {name: 'total', expression: 'amount -- in cents'},
        {name: 'notes', expression: '/* free text */ notes'},
        {name: 'status', expression: 'status # open or closed'},
        {name: 'code', expression: "CONCAT('--', code)"},
      ],
    }],
  };

  test('is removed before the field is written', () => {
    const {ddl, warnings} = generateSpannerPropertyGraph(model);
    expect(ddl).toContain('KEY(order_id)');
    expect(ddl).toContain(
        '      order_id AS id,\n      amount AS total,\n      notes,\n' +
        "      status,\n      CONCAT('--', code) AS code\n");
    expect(ddl).not.toContain('the key');
    expect(ddl).not.toContain('free text');
    expect(warnings).toEqual([]);
  });

  test('on an inherited field is read in its own dialect, even when a vendor entry holds the same text', () => {
    // Read as PostgreSQL, where `#` is an operator, the apostrophe opens a
    // string and swallows `|| second || ' '`.
    const text = "first # base's first\n|| second || ' '";
    const inherited: SemanticModel = {
      version: '0.3.0.dev0/google',
      name: 'm',
      relationships: [],
      metrics: [],
      entities: [
        {
          name: 'base',
          dataSource: 'Base',
          keys: ['id'],
          fields: [
            {name: 'id', expression: 'id'},
            {name: 'label', expression: text, importedExpression: text,
             importedDialect: 'POSTGRES',
             dialects: [{dialect: 'POSTGRES', expression: text},
                        {dialect: 'SPANNER', expression: text}]},
          ],
        },
        {name: 'orders', dataSource: 'Orders', keys: ['id'], extends: ['base'],
         fields: []},
      ],
    };
    const {ddl, warnings} = generateSpannerPropertyGraph(inherited);
    expect(ddl.match(/first \|\| second \|\| ' ' AS label/g)).toHaveLength(2);
    expect(warnings).toEqual([]);
  });
});

describe('literal and quoted column field rendering, on both engines', () => {
  const ordersWith = (fields: Record<string, string|Partial<Field>>) =>
      modelOf('m', [entity('orders', 'Orders', ['id'],
                           {id: 'order_id', ...fields})]);

  // b/581838371: backticked, each would be a column of that name.
  test('leaves a field bound to TRUE, FALSE or NULL bare', () => {
    for (const [engine, generate] of ENGINES) {
      const {ddl, warnings} = generate(ordersWith({
        is_retail: 'TRUE',
        is_gift: 'false',
        discount: 'NULL',
      }));
      expect(ddl, engine).toContain(
          '      TRUE AS is_retail,\n' +
          '      false AS is_gift,\n' +
          '      NULL AS discount\n');
      expect(warnings, engine).toEqual([]);
    }
  });

  test('a field named like a value it is bound to holds that value', () => {
    for (const [engine, generate] of ENGINES) {
      const {ddl} = generate(ordersWith({null: 'NULL'}));
      expect(ddl, engine).toContain('      NULL AS `null`\n');
    }
  });

  test('a field bound to the quoted column of its name renders as that column', () => {
    for (const [engine, generate] of ENGINES) {
      const {ddl} = generate(ordersWith({order: '`order`'}));
      expect(ddl, engine).toContain('      order_id AS id,\n      `order`\n');
    }
  });
});
