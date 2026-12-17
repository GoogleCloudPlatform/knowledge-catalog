// Unit tests for Apache Ossie 0.3.0 key and join column resolution in graph
// DDL, BigQuery measure lowering, and graph deployment validation
// (b/591942817 PR 2 of 2).

import {beforeAll, describe, expect, test} from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {fieldExpression as bqFieldExpr, generatePropertyGraph} from '../../../src/libts/semantic/bigquery';
import {loneColumn, resolveKeyFieldColumn} from '../../../src/libts/semantic/graph_ddl';
import {Entity, ProfileSpec, SemanticModel} from '../../../src/libts/semantic/ir';
import {loadModels} from '../../../src/libts/semantic/loader';
import {NameLookup} from '../../../src/libts/semantic/names';
import {applyProfile} from '../../../src/libts/semantic/resolve_profiles';
import {fieldExpression as spFieldExpr, generateSpannerPropertyGraph} from '../../../src/libts/semantic/spanner';
import {loadSqlEngine} from '../../../src/libts/semantic/sql_parser';
import {validateDeployments, validatePushRequirements} from '../../../src/libts/semantic/validate';
import {pinOssie03, withOssie03} from '../../libts/ossie03';

pinOssie03('1');
beforeAll(loadSqlEngine);

const FIXTURES = path.join(__dirname, 'fixtures');
const BQ_ORDERS = 'bigquery.googleapis.com/projects/p/datasets/d/tables/orders';
const BQ_CUSTOMERS = 'bigquery.googleapis.com/projects/p/datasets/d/tables/customers';
const BQ_GRAPH = 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';
const SP_ORDERS = 'spanner.googleapis.com/projects/p/instances/i/databases/db/tables/orders';
const SP_CUSTOMERS = 'spanner.googleapis.com/projects/p/instances/i/databases/db/tables/customers';
const SP_GRAPH = 'spanner.googleapis.com/projects/p/instances/i/databases/db/graphs/g';

const bqExpr = (expression: string) => ({nonportable_dialects: [{dialect: 'BIGQUERY' as const, expression}]});
const ansiExpr = (expression: string) => ({nonportable_dialects: [{dialect: 'ANSI_SQL' as const, expression}]});
const dualExpr = (bq: string, sp = bq) => ({
  nonportable_dialects: [{dialect: 'BIGQUERY' as const, expression: bq}, {dialect: 'SPANNER' as const, expression: sp}],
});
const ENGINES = [['BigQuery', generatePropertyGraph] as const, ['Spanner', generateSpannerPropertyGraph] as const];
const f = (name: string, expression: unknown) => ({name, expression});
const pf = (name: string, expression: string) => ({name, dialects: [{dialect: 'ANSI_SQL' as const, expression}]});

const keyClauses = (ddl: string) =>
    ddl.split('\n').map(l => l.trim().replace(/,$/, '')).filter(l => /KEY\(|REFERENCES/.test(l));
const loadOne = (doc: unknown, bindingOptional = false): SemanticModel =>
    loadModels(JSON.stringify(doc), {bindingOptional}).models[0];

function salesDoc(opts: {
  engine?: 'bigquery'|'spanner'; deployments?: Array<{name: string; target: string; profile?: string}>;
  ordersPk?: string[]; ordersUk?: string[][]; ordersFields?: any[];
  customersPk?: string[]; customersUk?: string[][]; customersFields?: any[];
  fromCols?: string[]; toCols?: string[]; metrics?: any[];
} = {}) {
  const sp = opts.engine === 'spanner';
  const expr = (col: string) => sp ? ansiExpr(col) : dualExpr(col);
  return {
    version: '0.3.0.dev0/google', name: 'sales',
    ...(opts.deployments ? {deployments: opts.deployments} : {}),
    entities: [
      {
        name: 'orders', source: sp ? SP_ORDERS : BQ_ORDERS, primary_key: opts.ordersPk ?? ['order_id'],
        ...(opts.ordersUk ? {unique_keys: opts.ordersUk} : {}),
        fields: opts.ordersFields ?? [f('order_id', expr('o_orderkey')), f('customer_id', expr('o_custkey')), f('amount', expr('o_totalprice'))],
      },
      {
        name: 'customers', source: sp ? SP_CUSTOMERS : BQ_CUSTOMERS, primary_key: opts.customersPk ?? ['id'],
        ...(opts.customersUk ? {unique_keys: opts.customersUk} : {}),
        fields: opts.customersFields ?? [f('id', expr('c_custkey')), f('email', expr('c_email'))],
      },
    ],
    relationships: [{
      name: 'orders_to_customers', from: 'orders', to: 'customers',
      from_columns: opts.fromCols ?? ['customer_id'], to_columns: opts.toCols ?? ['id'],
    }],
    ...(opts.metrics ? {metrics: opts.metrics} : {}),
  };
}

function vanillaSalesDoc(opts: {
  deployments?: Array<{name: string; target: string; profile?: string}>;
  ordersPk?: string[]; customersPk?: string[]; customersUk?: string[][];
  fromCols?: string[]; toCols?: string[]; orderIdExpr?: string;
} = {}) {
  return {
    version: '0.3.0.dev0', name: 'sales',
    datasets: [
      {
        name: 'orders', source: BQ_ORDERS, primary_key: opts.ordersPk ?? ['"ID"'],
        fields: [f('id', dualExpr(opts.orderIdExpr ?? 'o_id')), f('customer_id', dualExpr('o_cid')), f('order', dualExpr('o_ord'))],
      },
      {
        name: 'customers', source: BQ_CUSTOMERS, primary_key: opts.customersPk ?? ['"ID"'],
        ...(opts.customersUk ? {unique_keys: opts.customersUk} : {}),
        fields: [f('id', dualExpr('c_id')), f('email', dualExpr('c_email'))],
      },
    ],
    relationships: [{
      name: 'orders_to_customers', from: 'orders', to: 'customers',
      from_columns: opts.fromCols ?? ['"CUSTOMER_ID"'], to_columns: opts.toCols ?? ['"ID"'],
    }],
    ...(opts.deployments ? {nonportable_extensions: [{vendor_name: 'GOOGLE', data: {deployments: opts.deployments}}]} : {}),
  };
}

describe('loneColumn and resolveKeyFieldColumn', () => {
  test('loneColumn follows GoogleSQL lexical rules for bare, parenthesized, niladic, and backticked columns', () => {
    const cases: ReadonlyArray<readonly [string, string|undefined]> = [
      ['o_id', 'o_id'], ['order', 'order'], ['`order-id`', 'order-id'], ['`TRUE`', 'TRUE'], ['(o_id)', 'o_id'],
      ['(`order`)', 'order'], ['(`a)b`)', 'a)b'], ['`a\\`b`', 'a`b'], ['`a\\\\b`', 'a\\\\b'], ['`a\\\\`', 'a\\\\'],
      ['`a\\``', 'a`'], ['QUALIFY\n', 'QUALIFY'], ['  SELECT\n', 'SELECT'], ['FROM\n', 'FROM'], ['WHERE\n', 'WHERE'],
      // Valid GoogleSQL column names (backticked niladic datetime names + ordinary identifiers Polyglot misparsed).
      ['`current_date`', 'current_date'], ['`current_time`', 'current_time'],
      ['`current_datetime`', 'current_datetime'], ['`current_timestamp`', 'current_timestamp'],
      ['(`current_date`)', 'current_date'],
      ['now', 'now'], ['`now`', 'now'], ['pi', 'pi'], ['`pi`', 'pi'],
      ['current_user', 'current_user'], ['`current_user`', 'current_user'], ['SAFE_CAST', 'SAFE_CAST'],
      // Rejected: literals, bare niladic datetime calls, expressions, params, parens reserved, bad backticks, qualified.
      ['TRUE', undefined], ['FALSE', undefined], ['NULL', undefined],
      ['current_date', undefined], ['CURRENT_TIME', undefined], ['CURRENT_DATETIME', undefined], ['current_timestamp', undefined],
      ['(current_date)', undefined], ['CAST(o_id AS STRING)', undefined], ['o_id + 1', undefined],
      ['(a) + (b)', undefined], ['+o_id', undefined], ['(+o_id)', undefined], ['++o_id', undefined],
      ['o_id;', undefined], ['ALL o_id', undefined], ['``', undefined], ['(``)', undefined], ['`a\\`', undefined],
      ['@param', undefined], ['(@param)', undefined], ['@@project_id', undefined],
      ['(order)', undefined], ['(ALL)', undefined], ['(LIMIT)', undefined],
      ['`a``b`', undefined], ['`a\\\\``b`', undefined],
      ['`a\nb`', undefined], ['`a\rb`', undefined], ['`a\\\nb`', undefined], ['(`a\nb`)', undefined],
      ['source.o_id', undefined], ['address.city', undefined], ['Order.order_id', undefined],
    ];
    for (const [sql, want] of cases) expect(loneColumn(sql), sql).toBe(want);
  });

  test('resolveKeyFieldColumn handles Google ASCII, vanilla quoted, block-scalar trim, and all error kinds', () => {
    const entity: Pick<Entity, 'fields'> = {
      fields: [
        {name: 'id', dialects: [{dialect: 'BIGQUERY', expression: 'o_id'}, {dialect: 'SPANNER', expression: 'sp_id'}]},
        {name: 'order', dialects: [{dialect: 'BIGQUERY', expression: 'order'}]},
        {name: 'unbound'},
        {name: 'snow', dialects: [{dialect: 'SNOWFLAKE', expression: 's_id'}]},
        {name: 'computed', dialects: [{dialect: 'BIGQUERY', expression: 'CAST(o_id AS STRING)\n'}]},
      ],
    };
    const names = new NameLookup(entity.fields.map(x => x.name));
    const bq = {fieldExpression: bqFieldExpr};
    const sp = {fieldExpression: spFieldExpr};
    expect(resolveKeyFieldColumn('ID', entity, bq, names, false)).toMatchObject({kind: 'column', column: 'o_id'});
    expect(resolveKeyFieldColumn('ID', entity, sp, names, false)).toMatchObject({kind: 'column', column: 'sp_id'});
    expect(resolveKeyFieldColumn('"ID"', entity, bq, names, false)).toEqual({kind: 'missing-field'});
    expect(resolveKeyFieldColumn('"ID"', entity, bq, names, true)).toMatchObject({kind: 'column', column: 'o_id'});
    expect(resolveKeyFieldColumn('"ORDER"', entity, bq, names, true)).toMatchObject({kind: 'column', column: 'order'});
    expect(resolveKeyFieldColumn('"id"', entity, bq, names, true)).toEqual({kind: 'missing-field'});
    expect(resolveKeyFieldColumn('unbound', entity, bq, names, false)).toMatchObject({kind: 'no-expression'});
    expect(resolveKeyFieldColumn('snow', entity, bq, names, false)).toMatchObject({kind: 'no-expression'});
    expect(resolveKeyFieldColumn('computed', entity, bq, names, false))
        .toMatchObject({kind: 'not-one-column', expression: 'CAST(o_id AS STRING)'});
  });
});

describe('0.3.0 graph DDL key and join resolution (BigQuery and Spanner)', () => {
  test('resolves node/edge/association keys, dialect splits, profiles, inheritance, vanilla quotes, escapes, and niladic names', () => {
    const base = loadOne(salesDoc());
    for (const [, gen] of ENGINES) {
      const res = gen(base);
      expect(res.warnings).toEqual([]);
      expect(keyClauses(res.ddl)).toEqual([
        'KEY(o_orderkey)', 'KEY(c_custkey)', 'KEY(o_orderkey)',
        'SOURCE KEY(o_orderkey) REFERENCES orders(o_orderkey)',
        'DESTINATION KEY(o_custkey) REFERENCES customers(c_custkey)',
      ]);
      expect(res.elements.map(e => ({name: e.name, key: e.key, refs: e.references}))).toEqual([
        {name: 'orders', key: ['o_orderkey'], refs: []},
        {name: 'customers', key: ['c_custkey'], refs: []},
        {name: 'orders_to_customers', key: ['o_orderkey'],
          refs: [{entity: 'orders', from: ['o_orderkey'], columns: ['o_orderkey']},
                 {entity: 'customers', from: ['o_custkey'], columns: ['c_custkey']}]},
      ]);
    }

    const split = loadOne(salesDoc({
      ordersFields: [f('order_id', dualExpr('bq_oid', 'sp_oid')), f('customer_id', dualExpr('bq_cid', 'sp_cid'))],
      customersFields: [f('id', dualExpr('bq_pk', 'sp_pk'))],
    }));
    expect(keyClauses(generatePropertyGraph(split).ddl)).toEqual([
      'KEY(bq_oid)', 'KEY(bq_pk)', 'KEY(bq_oid)',
      'SOURCE KEY(bq_oid) REFERENCES orders(bq_oid)', 'DESTINATION KEY(bq_cid) REFERENCES customers(bq_pk)',
    ]);
    expect(keyClauses(generateSpannerPropertyGraph(split).ddl)).toEqual([
      'KEY(sp_oid)', 'KEY(sp_pk)', 'KEY(sp_oid)',
      'SOURCE KEY(sp_oid) REFERENCES orders(sp_oid)', 'DESTINATION KEY(sp_cid) REFERENCES customers(sp_pk)',
    ]);

    const prod: ProfileSpec = {
      name: 'prod', relationships: [],
      entities: [
        {name: 'orders', source: 'bigquery.googleapis.com/projects/p/datasets/prod/tables/orders',
          fields: [pf('order_id', 'prod_oid'), pf('customer_id', 'prod_cid'), pf('amount', 'prod_amt')]},
        {name: 'customers', source: 'bigquery.googleapis.com/projects/p/datasets/prod/tables/customers',
          fields: [pf('id', 'prod_c_pk'), pf('email', 'prod_email')]},
      ],
    };
    const rebound = applyProfile(base, prod);
    for (const [, gen] of ENGINES) {
      expect(keyClauses(gen(rebound).ddl)).toEqual([
        'KEY(prod_oid)', 'KEY(prod_c_pk)', 'KEY(prod_oid)',
        'SOURCE KEY(prod_oid) REFERENCES orders(prod_oid)', 'DESTINATION KEY(prod_cid) REFERENCES customers(prod_c_pk)',
      ]);
    }

    const hier = loadOne({
      version: '0.3.0.dev0/google', name: 'hierarchy',
      entities: [
        {name: 'Base', abstract: true, fields: [{name: 'id'}]},
        {name: 'Account', source: BQ_CUSTOMERS, primary_key: ['id'], fields: [f('id', ansiExpr('acct_pk'))]},
        {name: 'Savings', extends: ['Account'], source: BQ_CUSTOMERS, primary_key: ['ID'], fields: [f('rate', ansiExpr('rate_col'))]},
        {name: 'Orders', extends: ['Base'], source: BQ_ORDERS, primary_key: ['ID'],
          fields: [f('id', ansiExpr('ord_pk')), f('acct_id', ansiExpr('ord_acct_fk'))]},
      ],
      relationships: [{name: 'orders_to_savings', from: 'Orders', to: 'Savings', from_columns: ['ACCT_ID'], to_columns: ['ID']}],
    });
    for (const [, gen] of ENGINES) {
      const res = gen(hier);
      expect(res.warnings).toEqual([]);
      expect(keyClauses(res.ddl)).toEqual([
        'KEY(acct_pk)', 'KEY(ord_pk)', 'KEY(ord_pk)',
        'SOURCE KEY(ord_pk) REFERENCES Orders(ord_pk)', 'DESTINATION KEY(ord_acct_fk) REFERENCES Savings(acct_pk)',
      ]);
    }

    const vanilla = loadOne(vanillaSalesDoc());
    for (const [, gen] of ENGINES) {
      expect(keyClauses(gen(vanilla).ddl)).toEqual([
        'KEY(o_id)', 'KEY(c_id)', 'KEY(o_id)',
        'SOURCE KEY(o_id) REFERENCES orders(o_id)', 'DESTINATION KEY(o_cid) REFERENCES customers(c_id)',
      ]);
    }
    const vanRebound = applyProfile(vanilla, {
      name: 'prod',
      entities: [
        {name: 'orders', source: BQ_ORDERS, primaryKey: ['"ID"'], fields: [pf('id', 'vp_oid'), pf('customer_id', 'vp_cid'), pf('order', 'vp_ord')]},
        {name: 'customers', source: BQ_CUSTOMERS, primaryKey: ['"ID"'], fields: [pf('id', 'vp_cust_id'), pf('email', 'vp_email')]},
      ],
      relationships: [{name: 'orders_to_customers', fromColumns: ['"CUSTOMER_ID"'], toColumns: ['"ID"']}],
    });
    expect(keyClauses(generatePropertyGraph(vanRebound).ddl)).toEqual([
      'KEY(vp_oid)', 'KEY(vp_cust_id)', 'KEY(vp_oid)',
      'SOURCE KEY(vp_oid) REFERENCES orders(vp_oid)', 'DESTINATION KEY(vp_cid) REFERENCES customers(vp_cust_id)',
    ]);

    for (const version of ['0.3.0.dev0/google', '0.3.0.dev0'] as const) {
      const key = version === '0.3.0.dev0' ? '"ID"' : 'id';
      const school: SemanticModel = {
        version, name: 'school', metrics: [],
        entities: [
          {name: 'students', dataSource: 'p.d.students', keys: [key], fields: [pf('id', 's_pk')]},
          {name: 'courses', dataSource: 'p.d.courses', keys: [key], fields: [pf('id', 'c_pk')]},
        ],
        relationships: [{
          name: 'enrollment', source: {entity: 'students', columns: [key]}, destination: {entity: 'courses', columns: [key]},
          association: {dataSource: 'p.d.enrollment', keys: ['enroll_pk'], sourceColumns: ['s_fk'], destinationColumns: ['c_fk']},
        }],
      };
      for (const [, gen] of ENGINES) {
        const res = gen(school);
        expect(res.warnings).toEqual([]);
        expect(keyClauses(res.ddl)).toEqual([
          'KEY(s_pk)', 'KEY(c_pk)', 'KEY(enroll_pk)',
          'SOURCE KEY(s_fk) REFERENCES students(s_pk)', 'DESTINATION KEY(c_fk) REFERENCES courses(c_pk)',
        ]);
      }
    }

    // Backslash escapes stay verbatim; backticked niladic datetime names stay backticked; ordinary names (now/pi/current_user/SAFE_CAST) work bare.
    const special = loadOne(salesDoc({
      deployments: [{name: 'bq', target: BQ_GRAPH}],
      ordersPk: ['order_id', 'reserved_col', 'special_col', 'esc_col', 'paren_esc', 'dt_col', 'now_col'],
      ordersFields: [
        f('order_id', ansiExpr('o_id')), f('reserved_col', ansiExpr('order')), f('special_col', ansiExpr('`order-id`')),
        f('esc_col', ansiExpr('`a\\nb`')), f('paren_esc', ansiExpr('(`a\\\\b`)')),
        f('dt_col', ansiExpr('`current_date`')), f('now_col', ansiExpr('now')),
        f('customer_id', ansiExpr('`c\\`id`')),
      ],
      customersFields: [f('id', ansiExpr('`c\\`id`'))],
    }));
    expect(validateDeployments(special, 'sales.yaml', {})).toEqual([]);
    for (const [, gen] of ENGINES) {
      const res = gen(special);
      expect(res.warnings).toEqual([]);
      expect(keyClauses(res.ddl)).toEqual([
        'KEY(o_id, `order`, `order-id`, `a\\nb`, `a\\\\b`, `current_date`, now)',
        'KEY(`c\\`id`)',
        'KEY(o_id, `order`, `order-id`, `a\\nb`, `a\\\\b`, `current_date`, now)',
        'SOURCE KEY(o_id, `order`, `order-id`, `a\\nb`, `a\\\\b`, `current_date`, now) REFERENCES orders(o_id, `order`, `order-id`, `a\\nb`, `a\\\\b`, `current_date`, now)',
        'DESTINATION KEY(`c\\`id`) REFERENCES customers(`c\\`id`)',
      ]);
    }
  });
});

describe('0.3.0 BigQuery COUNT(*) lowering and block-scalar reserved keywords', () => {
  test('COUNT(*) resolves Google, reserved-word, vanilla quoted, function-named, reused, block-scalar, and fallback keys', () => {
    const google = loadOne(salesDoc({metrics: [{name: 'order_count', entity: 'orders', expression: bqExpr('COUNT(*)')}]}));
    const gRes = generatePropertyGraph(google);
    expect(gRes.warnings).toEqual([]);
    expect(gRes.ddl).toContain('o_orderkey,\n      MEASURE(COUNT(o_orderkey)) AS order_count');

    for (const [col, want] of [['o_id', 'MEASURE(COUNT(o_id)) AS order_count'], ['order', 'MEASURE(COUNT(`order`)) AS order_count']] as const) {
      const res = generatePropertyGraph(loadOne(salesDoc({
        ordersPk: ['order'],
        ordersFields: [f('order', bqExpr(col)), f('customer_id', bqExpr('o_cid'))],
        metrics: [{name: 'order_count', entity: 'orders', expression: bqExpr('COUNT(*)')}],
      })));
      expect(res.warnings).toEqual([]);
      expect(res.ddl).toContain(want);
    }

    for (const [pk, wantCol] of [['"ID"', 'o_id'], ['"ORDER"', 'o_ord']] as const) {
      const vanilla = loadOne(vanillaSalesDoc({ordersPk: [pk]}));
      vanilla.metrics.push({name: 'order_count', entity: 'orders', expression: 'COUNT(*)'});
      const res = generatePropertyGraph(vanilla);
      expect(res.warnings).toEqual([]);
      expect(res.ddl).toContain(`MEASURE(COUNT(${wantCol})) AS order_count`);
    }

    // Reuses field reading the key column (including `now`) without duplicating `*_input`.
    for (const keyName of ['o_orderkey', 'now']) {
      const res = generatePropertyGraph(loadOne(salesDoc({
        ordersPk: [keyName],
        ordersFields: [f(keyName, bqExpr(keyName)), f('customer_id', bqExpr('o_cid'))],
        metrics: [{name: 'order_count', entity: 'orders', expression: bqExpr('COUNT(*)')}],
      })));
      expect(res.warnings).toEqual([]);
      expect(res.ddl).not.toContain('order_count_input');
      expect(res.ddl).toContain(`${keyName},\n      o_cid AS customer_id,\n      MEASURE(COUNT(${keyName})) AS order_count`);
    }

    // Backticked niladic datetime fields stay backticked inside MEASURE(...) for both COUNT(*) and column aggregates.
    for (const dt of ['current_date', 'current_time', 'current_datetime', 'current_timestamp', 'CURRENT_DATE']) {
      const res = generatePropertyGraph(loadOne(salesDoc({
        ordersPk: [dt],
        ordersFields: [f(dt, bqExpr(`\`${dt}\``)), f('customer_id', bqExpr('o_cid'))],
        metrics: [
          {name: 'cnt', entity: 'orders', expression: bqExpr('COUNT(*)')},
          {name: 'min_v', entity: 'orders', expression: bqExpr(`MIN(orders.${dt})`)},
        ],
      })));
      expect(res.warnings).toEqual([]);
      expect(res.ddl).toContain(`KEY(\`${dt}\`)`);
      expect(res.ddl).toContain(`MEASURE(COUNT(\`${dt}\`)) AS cnt`);
      expect(res.ddl).toContain(`MEASURE(MIN(\`${dt}\`)) AS min_v`);
    }
    const nonKeyDt = generatePropertyGraph(loadOne(salesDoc({
      ordersPk: ['id'],
      ordersFields: [f('id', bqExpr('o_id')), f('current_date', bqExpr('(`current_date`)')), f('customer_id', bqExpr('o_cid'))],
      metrics: [{name: 'min_d', entity: 'orders', expression: bqExpr('MIN(orders.current_date)')}],
    })));
    expect(nonKeyDt.warnings).toEqual([]);
    expect(nonKeyDt.ddl).toContain('MEASURE(MIN(`current_date`)) AS min_d');

    // Missing key field keeps nodeKey in `columns` so derived input does not collide with KEY(rev_input).
    const mkRes = generatePropertyGraph({
      version: '0.3.0.dev0/google', name: 'seed', relationships: [],
      entities: [{name: 'orders', dataSource: 'p.d.orders', keys: ['rev_input'],
        fields: [{name: 'amount', dialects: [{dialect: 'BIGQUERY', expression: 'amt'}]}]}],
      metrics: [{name: 'rev', entity: 'orders', expression: 'SUM(orders.amount * 2)'}],
    });
    expect(mkRes.ddl).toContain('KEY(rev_input)');
    expect(mkRes.ddl).toContain('amt * 2 AS rev_input_2');

    // YAML block-scalar reserved keywords quote consistently across KEY, PROPERTIES, and COUNT(*) on BigQuery & Spanner.
    const blockBq = loadOne(salesDoc({
      deployments: [{name: 'bq', target: BQ_GRAPH}], ordersPk: ['id'],
      ordersFields: [f('id', bqExpr('QUALIFY\n')), f('order', bqExpr('order\n')), f('customer_id', bqExpr('o_cid'))],
      metrics: [{name: 'cnt', entity: 'orders', expression: bqExpr('COUNT(*)')}],
    }));
    expect(validateDeployments(blockBq, 'sales.yaml', {})).toEqual([]);
    const blockBqDdl = generatePropertyGraph(blockBq).ddl;
    expect(blockBqDdl).toContain('KEY(`QUALIFY`)');
    expect(blockBqDdl).toContain('`QUALIFY` AS id');
    expect(blockBqDdl).toContain('`order`,');
    expect(blockBqDdl).toContain('`QUALIFY`,\n      MEASURE(COUNT(`QUALIFY`)) AS cnt');

    const blockTakenDdl = generatePropertyGraph(loadOne(salesDoc({
      deployments: [{name: 'bq', target: BQ_GRAPH}], ordersPk: ['id'],
      ordersFields: [f('id', bqExpr('QUALIFY\n')), f('customer_id', bqExpr('o_cid'))],
      metrics: [{name: 'qualify', entity: 'orders', expression: bqExpr('COUNT(*)')}],
    }))).ddl;
    expect(blockTakenDdl).toContain('`QUALIFY` AS qualify_input');
    expect(blockTakenDdl).toContain('MEASURE(COUNT(qualify_input)) AS `qualify`');

    const blockOrderDdl = generatePropertyGraph(loadOne(salesDoc({
      deployments: [{name: 'bq', target: BQ_GRAPH}], ordersPk: ['order'],
      ordersFields: [f('order', bqExpr('order\n')), f('customer_id', bqExpr('o_cid'))],
      metrics: [{name: 'cnt', entity: 'orders', expression: bqExpr('COUNT(*)')}],
    }))).ddl;
    expect(blockOrderDdl).toContain('KEY(`order`)');
    expect(blockOrderDdl).toContain('`order`,');
    expect(blockOrderDdl).toContain('MEASURE(COUNT(`order`)) AS cnt');

    const blockSp = loadOne(salesDoc({
      engine: 'spanner', deployments: [{name: 'sp', target: SP_GRAPH}], ordersPk: ['id'],
      ordersFields: [f('id', ansiExpr('  SELECT\n')), f('customer_id', ansiExpr('o_cid'))],
    }));
    expect(validateDeployments(blockSp, 'sales.yaml', {})).toEqual([]);
    const blockSpDdl = generateSpannerPropertyGraph(blockSp).ddl;
    expect(blockSpDdl).toContain('KEY(`SELECT`)');
    expect(blockSpDdl).toContain('`SELECT` AS id');

    // COUNT(*) skips when key field lacks BigQuery SQL and falls back when key field is missing.
    const noBq: SemanticModel = {
      version: '0.3.0.dev0/google', name: 's', relationships: [],
      entities: [{name: 'orders', dataSource: 'p.d.orders', keys: ['id'],
        fields: [{name: 'id', dialects: [{dialect: 'SNOWFLAKE', expression: 'o_id'}]}]}],
      metrics: [{name: 'n', entity: 'orders', expression: 'COUNT(*)'}],
    };
    expect(generatePropertyGraph(noBq).warnings.some(
        w => w.includes("metric 'n' aggregates field 'id', which has no 'BIGQUERY' or 'ANSI_SQL' expression"))).toBe(true);
    expect(generatePropertyGraph({
      ...noBq, entities: [{name: 'orders', dataSource: 'p.d.orders', keys: ['ghost'], fields: []}],
    }).ddl).toContain('MEASURE(COUNT(ghost)) AS n');
  });
});

describe('0.3.0 graph deployment key/join column validation', () => {
  test('refuses non-column expressions on BigQuery & Spanner (default and profile), allows catalog-only and unjoined unique_keys', () => {
    for (const bad of ['CAST(o_id AS STRING)', 'source.o_id', 'address.city', 'Order.order_id', 'TRUE', 'NULL', 'current_date']) {
      for (const [engine, target] of [['bigquery', BQ_GRAPH], ['spanner', SP_GRAPH]] as const) {
        const model = loadOne(salesDoc({
          engine, deployments: [{name: 'g', target}],
          ordersFields: [f('order_id', ansiExpr(bad)), f('customer_id', ansiExpr('o_custkey'))],
        }));
        expect(validateDeployments(model, 'sales.yaml', {})).toContain(
            `model 'sales' (sales.yaml) deployment 'g' uses the model file's own bindings, under which key field 'orders.order_id' reads '${bad}', which is not one column; a graph key or join names table columns, so bind the field to one column.`);

        const profModel = loadOne(salesDoc({engine, deployments: [{name: 'g', target, profile: 'prod'}]}));
        profModel.profiles = [{
          name: 'prod', relationships: [],
          entities: [
            {name: 'orders', source: engine === 'spanner' ? SP_ORDERS : BQ_ORDERS,
              fields: [pf('order_id', 'p_oid'), pf('customer_id', bad), pf('amount', 'p_amt')]},
            {name: 'customers', source: engine === 'spanner' ? SP_CUSTOMERS : BQ_CUSTOMERS,
              fields: [pf('id', 'p_cid'), pf('email', 'p_email')]},
          ],
        }];
        expect(validateDeployments(profModel, 'sales.yaml', {})).toContain(
            `model 'sales' (sales.yaml) deployment 'g' uses profile 'prod', under which join field 'orders.customer_id' reads '${bad}', which is not one column; a graph key or join names table columns, so bind the field to one column.`);
      }
      const cat = loadOne(salesDoc({ordersFields: [f('order_id', ansiExpr(bad)), f('customer_id', ansiExpr(bad))]}));
      expect(validateDeployments(cat, 'sales.yaml', {})).toEqual([]);
      expect(validatePushRequirements([{document: 'sales.yaml', model: cat}]).filter(e => e.includes('not one column'))).toEqual([]);
    }

    const logical = loadOne({
      version: '0.3.0.dev0/google', name: 'logical',
      entities: [
        {name: 'orders', primary_key: ['id'], fields: [{name: 'id'}, {name: 'cid'}]},
        {name: 'customers', primary_key: ['id'], fields: [{name: 'id'}]},
      ],
      relationships: [{name: 'r', from: 'orders', to: 'customers', from_columns: ['cid'], to_columns: ['id']}],
    }, true);
    expect([validatePushRequirements([{document: 'logical.yaml', model: logical}]), validateDeployments(logical, 'logical.yaml', {})])
        .toEqual([[], []]);

    expect(validateDeployments(loadOne(salesDoc({
      deployments: [{name: 'g', target: BQ_GRAPH}], customersUk: [['email']],
      customersFields: [f('id', ansiExpr('c_id')), f('email', ansiExpr('LOWER(c_email)'))],
    })), 'sales.yaml', {})).toEqual([]);
    expect(validateDeployments(loadOne(salesDoc({
      deployments: [{name: 'g', target: BQ_GRAPH}],
      customersFields: [f('id', ansiExpr('CAST(c_id AS STRING)')), f('email', ansiExpr('c_email'))],
    })), 'sales.yaml', {}).filter(e => e.includes('not one column'))).toHaveLength(1);
  });

  test('refuses repeated join fields, shared columns, and inherited sibling keys; skips supertypes and non-engine SQL', () => {
    expect(validateDeployments(loadOne(salesDoc({
      deployments: [{name: 'bq', target: BQ_GRAPH}],
      ordersFields: [f('order_id', ansiExpr('o_id')), f('customer_id', ansiExpr('o_cid')), f('alt_cid', ansiExpr('o_alt'))],
      fromCols: ['customer_id', 'alt_cid'], toCols: ['id', 'ID'],
    })), 'sales.yaml', {})).toEqual([
      `model 'sales' (sales.yaml) deployment 'bq' uses the model file's own bindings, under which relationship 'orders_to_customers' lists join field 'customers.id' more than once in to_columns; list each field once.`,
    ]);
    expect(validateDeployments(loadOne(vanillaSalesDoc({
      deployments: [{name: 'bq', target: BQ_GRAPH}], fromCols: ['customer_id', 'order'], toCols: ['id', '"ID"'],
    })), 'sales.yaml', {})).toEqual([
      `model 'sales' (sales.yaml) deployment 'bq' uses the model file's own bindings, under which relationship 'orders_to_customers' lists join field 'customers.id' more than once in to_columns; list each field once.`,
    ]);
    const ukErrs = validateDeployments(loadOne(vanillaSalesDoc({
      deployments: [{name: 'bq', target: BQ_GRAPH}], customersUk: [['email']],
      fromCols: ['customer_id', 'order'], toCols: ['email', '"EMAIL"'],
    })), 'sales.yaml', {});
    expect(ukErrs).toContain(
        `model 'sales' (sales.yaml) deployment 'bq' uses the model file's own bindings, under which relationship 'orders_to_customers' lists join field 'customers.email' more than once in to_columns; list each field once.`);
    expect(ukErrs.some(e => e.includes("a BigQuery graph edge must join on the primary_key of the node it references through the join"))).toBe(true);
    expect(validateDeployments(loadOne(salesDoc({
      engine: 'spanner', deployments: [{name: 'sp', target: SP_GRAPH}],
      customersPk: ['id', 'email'], fromCols: ['customer_id', 'CUSTOMER_ID'], toCols: ['id', 'email'],
    })), 'sales.yaml', {})).toContain(
        `model 'sales' (sales.yaml) deployment 'sp' uses the model file's own bindings, under which relationship 'orders_to_customers' lists join field 'orders.customer_id' more than once in from_columns; list each field once.`);

    for (const [engine, target] of [['bigquery', BQ_GRAPH], ['spanner', SP_GRAPH]] as const) {
      const errs = validateDeployments(loadOne(salesDoc({
        engine, deployments: [{name: 'g', target}],
        ordersPk: ['k1', 'k2'], ordersUk: [['u1', 'u2']],
        ordersFields: [
          f('k1', ansiExpr('o_id')), f('k2', ansiExpr('O_ID')),
          f('u1', ansiExpr('`u_col`')), f('u2', ansiExpr('U_COL')),
          f('f1', ansiExpr('fk_col')), f('f2', ansiExpr('FK_COL')),
        ],
        customersPk: ['c1', 'c2'],
        customersFields: [f('c1', ansiExpr('c_pk')), f('c2', ansiExpr('C_PK'))],
        fromCols: ['f1', 'f2'], toCols: ['c1', 'c2'],
      })), 'sales.yaml', {});
      for (const expected of [
        `key fields 'orders.k1' and 'orders.k2' both read column 'o_id'`,
        `join fields 'orders.f1' and 'orders.f2' both read column 'fk_col'`,
        `key fields 'customers.c1' and 'customers.c2' both read column 'c_pk'`,
      ]) {
        expect(errs.some(e => e.includes(expected)), expected).toBe(true);
      }
      expect(errs.filter(e => e.includes(`'customers.c1'`))).toHaveLength(1);
      expect(errs.some(e => e.includes(`'orders.u1'`))).toBe(false);
    }

    const spUkErrs = validateDeployments(loadOne(salesDoc({
      engine: 'spanner', deployments: [{name: 'sp', target: SP_GRAPH}], ordersPk: ['id'],
      ordersFields: [f('id', ansiExpr('o_id')), f('f1', ansiExpr('fk_1')), f('f2', ansiExpr('fk_2'))],
      customersUk: [['u1', 'u2']],
      customersFields: [f('id', ansiExpr('c_id')), f('u1', ansiExpr('c_email')), f('u2', ansiExpr('C_EMAIL'))],
      fromCols: ['f1', 'f2'], toCols: ['u1', 'u2'],
    })), 'sales.yaml', {});
    expect(spUkErrs.filter(e => e.includes(`'customers.u1'`))).toHaveLength(1);
    expect(spUkErrs.some(e => e.includes(`join fields 'customers.u1' and 'customers.u2' both read column 'c_email'`))).toBe(true);

    for (const [target, src] of [[BQ_GRAPH, BQ_ORDERS], [SP_GRAPH, SP_ORDERS]] as const) {
      const sibErrs = validateDeployments(loadOne({
        version: '0.3.0.dev0/google', name: 'sib', deployments: [{name: 'g', target}],
        entities: [
          {name: 'Parent', source: src, primary_key: ['id'], fields: [f('raw_id', ansiExpr('p_raw')), f('id', ansiExpr('Parent.raw_id'))]},
          {name: 'Child', extends: ['Parent'], source: src, primary_key: ['id'], fields: [f('raw_id', ansiExpr('c_raw'))]},
        ],
      }), 'sib.yaml', {});
      expect(sibErrs.some(e => e.includes(`key field 'Child.id' reads 'Parent.raw_id', which is not one column`))).toBe(true);
    }

    expect(validateDeployments(loadOne({
      version: '0.3.0.dev0/google', name: 'hier', deployments: [{name: 'bq', target: BQ_GRAPH}],
      entities: [
        {name: 'Parent', source: BQ_ORDERS, primary_key: ['id'], fields: [f('id', ansiExpr('CAST(p_id AS STRING)')), f('cid', ansiExpr('CAST(p_cid AS STRING)'))]},
        {name: 'Child', extends: ['Parent'], source: BQ_ORDERS, primary_key: ['id'], fields: [f('id', ansiExpr('c_id')), f('cid', ansiExpr('c_cid'))]},
        {name: 'Customers', source: BQ_CUSTOMERS, primary_key: ['id'], fields: [f('id', ansiExpr('cust_id'))]},
      ],
      relationships: [
        {name: 'parent_rel', from: 'Parent', to: 'Customers', from_columns: ['cid'], to_columns: ['id']},
        {name: 'child_rel', from: 'Child', to: 'Customers', from_columns: ['cid'], to_columns: ['id']},
      ],
    }), 'hier.yaml', {})).toEqual([]);

    const peErrs = validateDeployments(loadOne(salesDoc({
      deployments: [{name: 'bq', target: BQ_GRAPH}, {name: 'sp', target: SP_GRAPH}],
      ordersFields: [f('order_id', dualExpr('o_id', 'CAST(o_id AS STRING)')), f('customer_id', dualExpr('o_cid'))],
    })), 'sales.yaml', {});
    expect([peErrs.some(e => e.includes("deployment 'bq'")), peErrs.some(e => e.includes("deployment 'sp'") && e.includes('CAST(o_id AS STRING)'))])
        .toEqual([false, true]);

    expect(validateDeployments(loadOne(salesDoc({
      deployments: [{name: 'bq', target: BQ_GRAPH}],
      ordersFields: [
        f('order_id', {nonportable_dialects: [{dialect: 'SNOWFLAKE', expression: 'CAST(o_id AS VARCHAR)'}]}),
        f('customer_id', ansiExpr('o_cid')),
      ],
    })), 'sales.yaml', {}).filter(e => e.includes('not one column'))).toEqual([]);
  });
});

describe('0.3.0 direct generator warnings, fixture DDL parity, and flag-off parity', () => {
  test('warns and falls back to raw entry for missing field, unbound, wrong dialect, and non-column', () => {
    const model: SemanticModel = {
      version: '0.3.0.dev0/google', name: 'warn_test', metrics: [],
      entities: [
        {name: 'orders', dataSource: 'p.d.orders', keys: ['ghost', 'unbound_f', 'snow_f', 'expr_f'],
          fields: [
            {name: 'unbound_f'},
            {name: 'snow_f', dialects: [{dialect: 'SNOWFLAKE', expression: 's_id'}]},
            pf('expr_f', 'CAST(o_id AS STRING)'), pf('ok_fk', 'o_fk'),
          ]},
        {name: 'customers', dataSource: 'p.d.customers', keys: ['id'], fields: [pf('id', 'c_id')]},
      ],
      relationships: [{name: 'r', source: {entity: 'orders', columns: ['ok_fk']}, destination: {entity: 'customers', columns: ['missing_to']}}],
    };
    for (const [engineName, gen] of ENGINES) {
      const dialect = engineName === 'BigQuery' ? 'BIGQUERY' : 'SPANNER';
      const res = gen(model);
      expect(keyClauses(res.ddl)[0]).toBe('KEY(ghost, unbound_f, snow_f, expr_f)');
      for (const expected of [
        `entity 'orders': key or join entry 'ghost' is not a field of 'orders'`,
        `entity 'orders': key or join field 'orders.unbound_f' has no expression`,
        `entity 'orders': key or join field 'orders.snow_f' has no '${dialect}' or 'ANSI_SQL' expression`,
        `entity 'orders': key or join field 'orders.expr_f' reads 'CAST(o_id AS STRING)', which is not one column`,
        `relationship 'r': key or join entry 'missing_to' is not a field of 'customers'`,
      ]) {
        expect(res.warnings.some(w => w.includes(expected) && w.includes(`${engineName} will reject`))).toBe(true);
      }
    }
  });

  test('0.2.0dev golden fixtures converted to 0.3.0 field-named keys match BigQuery and Spanner goldens', () => {
    const to03 = (model: SemanticModel): SemanticModel => {
      const clone: SemanticModel = structuredClone(model);
      clone.version = '0.3.0.dev0/google';
      const colToField = new Map<string, Map<string, string>>();
      for (const e of clone.entities) {
        const m = new Map<string, string>();
        for (const fld of e.fields) {
          const expr = bqFieldExpr(fld) ?? spFieldExpr(fld);
          const col = expr ? loneColumn(expr) : undefined;
          if (col && !m.has(col.toLowerCase())) m.set(col.toLowerCase(), fld.name);
        }
        colToField.set(e.name, m);
      }
      const mapCol = (entity: string, c: string) =>
          colToField.get(entity)?.get(c.replace(/^`|`$/g, '').toLowerCase()) ?? c;
      for (const e of clone.entities) {
        e.keys = e.keys.map(k => mapCol(e.name, k));
        if (e.uniqueKeys) e.uniqueKeys = e.uniqueKeys.map(uk => uk.map(k => mapCol(e.name, k)));
      }
      for (const r of clone.relationships) {
        r.source.columns = r.source.columns.map(c => mapCol(r.source.entity, c));
        r.destination.columns = r.destination.columns.map(c => mapCol(r.destination.entity, c));
      }
      return clone;
    };
    const goldenDdl = (file: string) =>
        fs.readFileSync(path.join(FIXTURES, file), 'utf8').split('\n\n-- warnings --\n')[0] + '\n';
    const bqOpts = {project: 'sqlgen-testing', dataset: 'demo'};
    for (const c of [
      {yaml: 'star_orders_customer.yaml', bq: 'star_orders_customer.bigquery.golden.sql', sp: 'star_orders_customer.spanner.golden.sql'},
      {yaml: 'sales_fanout.yaml', bq: 'sales_fanout.bigquery.golden.sql', sp: 'sales_fanout.spanner.golden.sql'},
      {yaml: 'reserved_words.yaml', bq: 'reserved_words.bigquery.golden.sql', sp: 'reserved_words.spanner.golden.sql'},
      {yaml: 'reserved_words_inherit.yaml', bq: 'reserved_words_inherit.bigquery.golden.sql', sp: 'reserved_words_inherit.spanner.golden.sql'},
      {yaml: 'measure_lowering.yaml', bq: 'measure_lowering.bigquery.golden.sql'},
    ]) {
      const m03 = to03(withOssie03('0', () => loadModels(fs.readFileSync(path.join(FIXTURES, c.yaml), 'utf8')).models[0]));
      if (c.bq) expect(generatePropertyGraph(m03, bqOpts).ddl).toBe(goldenDdl(c.bq));
      if (c.sp) expect(generateSpannerPropertyGraph(m03).ddl).toBe(goldenDdl(c.sp));
    }
  });

  test('flag-off (KCMD_OSSIE_0_3=0) keeps 0.2.0dev physical column behavior for DDL, COUNT(*), lowering, and validation', () => {
    withOssie03('0', () => {
      const model = loadModels(JSON.stringify({
        version: '0.2.0.dev0/google',
        semantic_model: [{
          name: 'legacy', deployments: [{name: 'bq', target: BQ_GRAPH}],
          entities: [
            {name: 'orders', source: BQ_ORDERS, primary_key: ['o_id'],
              fields: [f('o_id', 'CAST(raw_id AS STRING)'), f('cust', 'o_cid')]},
            {name: 'customers', source: BQ_CUSTOMERS, primary_key: ['c_id'], fields: [f('cid', 'c_id')]},
          ],
          relationships: [{name: 'r', from: 'orders', to: 'customers', from_columns: ['o_cid'], to_columns: ['c_id']}],
        }],
      })).models[0];
      model.metrics.push({name: 'n', entity: 'orders', expression: 'COUNT(*)'});
      expect(validateDeployments(model, 'legacy.yaml', {})).toEqual([]);
      const bq = generatePropertyGraph(model);
      expect(keyClauses(bq.ddl)).toEqual([
        'KEY(o_id)', 'KEY(c_id)', 'KEY(o_id)',
        'SOURCE KEY(o_id) REFERENCES orders(o_id)', 'DESTINATION KEY(o_cid) REFERENCES customers(c_id)',
      ]);
      expect(bq.ddl).toContain('o_id AS n_input');
      expect(bq.ddl).toContain('MEASURE(COUNT(n_input)) AS n');
      expect(keyClauses(generateSpannerPropertyGraph(model).ddl)).toEqual(keyClauses(bq.ddl));

      const lowerDdl = generatePropertyGraph(loadModels(JSON.stringify({
        version: '0.2.0.dev0/google',
        semantic_model: [{
          name: 'legacy_lower',
          entities: [{name: 'orders', source: BQ_ORDERS, primary_key: ['o_id'],
            fields: [f('o_id', 'o_id'), f('amt', '+amt'), f('qualify', 'QUALIFY\n')]}],
          metrics: [
            {name: 'total', entity: 'orders', expression: 'SUM(orders.amt)'},
            {name: 'q_sum', entity: 'orders', expression: 'SUM(orders.qualify)'},
          ],
        }],
      })).models[0]).ddl;
      expect(lowerDdl).toContain('+amt AS amt,\n');
      expect(lowerDdl).toContain('MEASURE(SUM(amt)) AS total');
      expect(lowerDdl).not.toContain('total_input');
      expect(lowerDdl).toContain('QUALIFY\n AS q_sum_input');
    });
  });
});
