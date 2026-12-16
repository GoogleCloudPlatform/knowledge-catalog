// Unit tests for 0.3.0 expression checks: unqualified field `sql`, opaque
// `nonportable_dialects`, disabled sibling-field mechanics, 3+-part metric
// `sql` paths, dialect-specific quoted matching, and flag-off 0.2.0 parity.

import {beforeAll, describe, expect, test} from 'bun:test';

import {generatePropertyGraph} from '../../../src/libts/semantic/bigquery';
import {expressionProblems, ossie03FieldProblems, placementProblems, selfReferences} from '../../../src/libts/semantic/expression_checks';
import {importSemanticModelYaml} from '../../../src/libts/semantic/import_model';
import {expressionDialectFor, Field, SemanticModel, SqlDialect} from '../../../src/libts/semantic/ir';
import {inferMetricEntities, loadModels, noSqlProblemOf} from '../../../src/libts/semantic/loader';
import {resolveInheritance} from '../../../src/libts/semantic/resolve_inheritance';
import {columnBinding, loadProfileFile, pruneUnavailable, validateProfileCompleteness} from '../../../src/libts/semantic/resolve_profiles';
import {generateSpannerPropertyGraph} from '../../../src/libts/semantic/spanner';
import {entryQuotedMatch} from '../../../src/libts/semantic/sql_expr_utils';
import {loadSqlEngine, ossieColumns} from '../../../src/libts/semantic/sql_parser';
import {validateDeployments, validateInheritedColumns} from '../../../src/libts/semantic/validate';
import {pinOssie03, withOssie03} from '../ossie03';

pinOssie03('1');

const BQ_TABLE = 'bigquery.googleapis.com/projects/p/datasets/d/tables/orders';
const BQ_CUST = 'bigquery.googleapis.com/projects/p/datasets/d/tables/customers';
const BQ_GRAPH = 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';
const SPANNER_TABLE = 'spanner.googleapis.com/projects/p/instances/i/databases/db/tables/orders';
const PG_TABLE = 'alloydb.googleapis.com/projects/p/locations/us-central1/clusters/c/databases/db/schemas/public/tables/orders';
const CSQL_TABLE = 'cloudsql.googleapis.com/projects/p/locations/us-central1/instances/i/databases/db/schemas/s/tables/orders';

const bq = (expression: string) => ({nonportable_dialects: [{dialect: 'BIGQUERY', expression}]});
const ansi = (expression: string) => ({nonportable_dialects: [{dialect: 'ANSI_SQL', expression}]});
const dual = (sql: string, expression = sql) => ({sql, nonportable_dialects: [{dialect: 'BIGQUERY', expression}]});

function googleModel(overrides: Record<string, unknown> = {}): {model: SemanticModel; warnings: string[]} {
  const res = loadModels(JSON.stringify({
    version: '0.3.0.dev0/google', name: 'retail',
    entities: [
      {name: 'Orders', source: BQ_TABLE, primary_key: ['id'], fields: [{name: 'id', expression: dual('o_id')}, {name: 'Amount', expression: dual('o_amt')}]},
      {name: 'Customer', source: BQ_CUST, primary_key: ['id'], fields: [{name: 'id', expression: dual('c_id')}, {name: 'Rate', expression: dual('c_rate')}]},
    ],
    metrics: [],
    ...overrides,
  }));
  return {model: res.models[0], warnings: res.warnings};
}

function vanillaModel(overrides: Record<string, unknown> = {}): {model: SemanticModel; warnings: string[]} {
  const res = loadModels(JSON.stringify({
    version: '0.3.0.dev0', name: 'retail',
    datasets: [{name: 'Orders', source: BQ_TABLE, primary_key: ['id'], fields: [{name: 'id', expression: dual('o_id')}, {name: 'Amount', expression: dual('o_amt')}]}],
    metrics: [],
    ...overrides,
  }));
  return {model: res.models[0], warnings: res.warnings};
}

beforeAll(async () => { await loadSqlEngine(); });

describe('ossieColumns', () => {
  test('splits 1-part, 2-part, 3+-part, quoted, date-part, empty, and unreadable texts', () => {
    const cases: Array<[string, ReturnType<typeof ossieColumns>]> = [
      ['', {columns: [], long: [], qualified: []}],
      ['   ', {columns: [], long: [], qualified: []}],
      ['1 + 2', {columns: [], long: [], qualified: []}],
      ['o_amt', {columns: [{name: 'o_amt'}], long: [], qualified: []}],
      ['"O_AMT"', {columns: [{name: 'O_AMT', quotedName: true}], long: [], qualified: []}],
      ['orders.amount', {columns: [{qualifier: 'orders', name: 'amount'}], long: [], qualified: ['orders.amount']}],
      ['"ORDER"."AMOUNT"', {
        columns: [{qualifier: 'ORDER', name: 'AMOUNT', quotedQualifier: true, quotedName: true, written: '"ORDER"."AMOUNT"'}],
        long: [], qualified: ['"ORDER"."AMOUNT"'],
      }],
      ['orders.addr.city', {columns: [], long: ['orders.addr.city'], qualified: ['orders.addr.city']}],
      ['a."B".c.d', {columns: [], long: ['a."B".c.d'], qualified: ['a."B".c.d']}],
      ['DATE_TRUNC(week, orders.ts) + col + a.b.c + orders.ts', {
        columns: [{qualifier: 'orders', name: 'ts'}, {name: 'col'}, {qualifier: 'orders', name: 'ts'}],
        long: ['a.b.c'], qualified: ['orders.ts', 'a.b.c', 'orders.ts'],
      }],
      ['-- comment only', undefined],
      ['SELECT 1', undefined],
      ['SAFE_CAST(x AS INT64)', undefined],
    ];
    for (const [expr, expected] of cases) expect(ossieColumns(expr)).toEqual(expected);
  });
});

describe('0.3.0 field sql rules and opaque nonportable_dialects', () => {
  test('refuses every qualified path in field sql in left-to-right deduplicated order', () => {
    const cases: Array<[string, string[]]> = [
      ['o_amt * 2 + "O_TAX"', []],
      ['Orders.Amount', ["'Orders.Amount'"]],
      ['Customer.Rate', ["'Customer.Rate'"]],
      ['source.o_amt', ["'source.o_amt'"]],
      ['Orders.addr.city', ["'Orders.addr.city'"]],
      ['"ORDERS"."AMOUNT"', ["'\"ORDERS\".\"AMOUNT\"'"]],
      ['Orders.b + a.c.d + Orders.b + source.x', ["'Orders.b'", "'a.c.d'", "'source.x'"]],
    ];
    for (const [sql, expectedPaths] of cases) {
      const {model} = googleModel({
        entities: [{
          name: 'Orders', source: BQ_TABLE, primary_key: ['id'],
          fields: [{name: 'id', expression: {sql: 'o_id'}}, {name: 'Amount', expression: {sql: 'o_amt'}}, {name: 'f', expression: {sql}}],
        }],
      });
      const probs = expressionProblems(model, 'retail.yaml').map(p => p.problem);
      expect(probs).toEqual(expectedPaths.map(
          path => `field 'Orders.f' in model 'retail' (retail.yaml) references ${path} in its 'sql'; a field's 'sql' takes unqualified column names; write struct paths in 'nonportable_dialects' instead of 'sql'.`));
    }
  });

  test('refuses entity-qualified BIGQUERY/SPANNER/ANSI_SQL field entries while keeping non-entity structs and other dialects opaque', () => {
    const sp = (expression: string) => ({nonportable_dialects: [{dialect: 'SPANNER', expression}]});
    const sf = (expression: string) => ({nonportable_dialects: [{dialect: 'SNOWFLAKE', expression}]});
    const {model} = googleModel({
      entities: [
        {
          name: 'Orders', source: BQ_TABLE, primary_key: ['id'],
          fields: [
            {name: 'id', expression: bq('o_id')}, {name: 'Amount', expression: bq('o_amt')},
            // Non-entity struct paths, bare columns shadowing field names, and
            // other dialects stay allowed.
            {name: 'struct_ok', expression: bq('address.city + Party.addr.nm')},
            {name: 'opaque_shadow', expression: bq('Amount * 2')},
            {name: 'opaque_sf', expression: sf('Orders.Amount + Customer.Rate')},
            // Entity-qualified references in BIGQUERY, SPANNER, and ANSI_SQL
            // are refused, with ANSI_SQL matched in the sources' dialect.
            {name: 'bq_own', expression: bq('Orders.o_amt + `orders`.`amount` + Orders.o_amt + Orders.addr.city')},
            {name: 'bq_other', expression: bq('Customer.Rate + `customer`.c_rate')},
            {name: 'sp_own_other', expression: sp('Orders.Amount * 2 + Customer.c_rate')},
            {name: 'ansi_own_other', expression: ansi('Orders.o_amt + `Orders`.o_tax + `ORDERS`.o_fee + Customer.c_rate + `CUSTOMER`.c_tax')},
            {name: 'subq', expression: bq('(SELECT 1)')},
            {name: 'cte', expression: bq('(WITH t AS (SELECT 1) SELECT * FROM t)')},
            {name: 'unread_with_sql', expression: {sql: 'o_x', nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'LOWER(c_x'}]}},
            {name: 'unread_only', expression: bq('LOWER(c_y')},
          ],
        },
        {name: 'Customer', source: BQ_CUST, primary_key: ['id'], fields: [{name: 'id', expression: bq('c_id')}, {name: 'Rate', expression: bq('c_rate')}]},
      ],
    });
    const warnings: string[] = [];
    const probs = expressionProblems(model, 'retail.yaml', false, warnings).map(p => p.problem);
    expect(probs).toEqual([
      "field 'Orders.bq_own' in model 'retail' (retail.yaml) references 'Orders.o_amt' in its 'BIGQUERY' expression; a field expression reads columns of its own entity's table without qualifying them with 'Orders.'.",
      "field 'Orders.bq_own' in model 'retail' (retail.yaml) references '`orders`.`amount`' in its 'BIGQUERY' expression; a field expression reads columns of its own entity's table without qualifying them with 'Orders.'.",
      "field 'Orders.bq_own' in model 'retail' (retail.yaml) references 'Orders.addr.city' in its 'BIGQUERY' expression; a field expression reads columns of its own entity's table without qualifying them with 'Orders.'.",
      "field 'Orders.bq_other' in model 'retail' (retail.yaml) references entity 'Customer' in its 'BIGQUERY' expression; a field expression may only read columns of its own entity's table.",
      "field 'Orders.sp_own_other' in model 'retail' (retail.yaml) references 'Orders.Amount' in its 'SPANNER' expression; a field expression reads columns of its own entity's table without qualifying them with 'Orders.'.",
      "field 'Orders.sp_own_other' in model 'retail' (retail.yaml) references entity 'Customer' in its 'SPANNER' expression; a field expression may only read columns of its own entity's table.",
      "field 'Orders.ansi_own_other' in model 'retail' (retail.yaml) references 'Orders.o_amt' in its 'ANSI_SQL' expression; a field expression reads columns of its own entity's table without qualifying them with 'Orders.'.",
      "field 'Orders.ansi_own_other' in model 'retail' (retail.yaml) references '`Orders`.o_tax' in its 'ANSI_SQL' expression; a field expression reads columns of its own entity's table without qualifying them with 'Orders.'.",
      "field 'Orders.ansi_own_other' in model 'retail' (retail.yaml) references '`ORDERS`.o_fee' in its 'ANSI_SQL' expression; a field expression reads columns of its own entity's table without qualifying them with 'Orders.'.",
      "field 'Orders.ansi_own_other' in model 'retail' (retail.yaml) references entity 'Customer' in its 'ANSI_SQL' expression; a field expression may only read columns of its own entity's table.",
      "field 'Orders.subq' in model 'retail' (retail.yaml): its 'BIGQUERY' SQL holds a query; a field expression is a scalar expression over its own entity, so it may not hold a subquery or a CTE.",
      "field 'Orders.cte' in model 'retail' (retail.yaml): its 'BIGQUERY' SQL holds a query; a field expression is a scalar expression over its own entity, so it may not hold a subquery or a CTE.",
    ]);
    expect(warnings).toEqual([
      "field 'Orders.unread_with_sql' in model 'retail' (retail.yaml): kcmd could not read its 'BIGQUERY' SQL, so the fields that entry reads were not checked.",
      "field 'Orders.unread_only' in model 'retail' (retail.yaml): kcmd could not read its SQL, so the fields it reads were not checked.",
    ]);

    // Spanner sources also match ANSI_SQL quoted qualifiers case-insensitively;
    // when no GoogleSQL source dialect applies, ANSI_SQL keeps exact matching.
    const {model: spAnsiModel} = googleModel({
      entities: [
        {name: 'Orders', source: SPANNER_TABLE, primary_key: ['id'], fields: [
          {name: 'id', expression: ansi('o_id')},
          {name: 'other_case_own', expression: ansi('`ORDERS`.o_amt')},
          {name: 'other_case_other', expression: ansi('`CUST`.c_amt')},
        ]},
        {name: 'Cust', source: SPANNER_TABLE.replace('orders', 'cust'), primary_key: ['id'], fields: [{name: 'id', expression: ansi('c_id')}]},
      ],
    });
    for (const e of spAnsiModel.entities) e.sourceDialect = 'SPANNER';
    expect(expressionProblems(spAnsiModel, 'retail.yaml').map(p => p.problem)).toEqual([
      "field 'Orders.other_case_own' in model 'retail' (retail.yaml) references '`ORDERS`.o_amt' in its 'ANSI_SQL' expression; a field expression reads columns of its own entity's table without qualifying them with 'Orders.'.",
      "field 'Orders.other_case_other' in model 'retail' (retail.yaml) references entity 'Cust' in its 'ANSI_SQL' expression; a field expression may only read columns of its own entity's table.",
    ]);
    const {model: pgAnsiModel} = googleModel({
      entities: [
        {name: 'Orders', source: PG_TABLE, primary_key: ['id'], fields: [{name: 'id', expression: ansi('"orders".o_id')}]},
      ],
    });
    expect(expressionProblems(pgAnsiModel, 'retail.yaml')).toEqual([]);

    // Vanilla model files and their GOOGLE-block profiles both use 'dataset'.
    const {model: vModel} = vanillaModel({
      datasets: [
        {name: 'Orders', source: BQ_TABLE, primary_key: ['id'], fields: [
          {name: 'id', expression: bq('o_id')}, {name: 'subq', expression: bq('(SELECT 1)')},
          {name: 'own_q', expression: bq('Orders.o_amt')}, {name: 'other_q', expression: bq('Customer.c_rate')},
        ]},
        {name: 'Customer', source: BQ_CUST, primary_key: ['id'], fields: [{name: 'id', expression: bq('c_id')}]},
      ],
      nonportable_extensions: [{
        vendor_name: 'GOOGLE',
        data: {profiles: [{name: 'prod', entities: [
          {name: 'Orders', source: BQ_TABLE, primary_key: ['id'], fields: [
            {name: 'id', expression: dual('source.o_id', 'o_id')}, {name: 'subq', expression: bq('(SELECT 1)')},
            {name: 'own_q', expression: bq('Orders.o_amt')}, {name: 'other_q', expression: bq('Customer.c_rate')},
          ]},
          {name: 'Customer', source: BQ_CUST, primary_key: ['id'], fields: [{name: 'id', expression: bq('c_id')}]},
        ]}]},
      }],
    });
    const vProbs = expressionProblems(vModel, 'retail.yaml').map(p => p.problem);
    expect(vProbs.some(p => p.includes('over its own dataset'))).toBe(true);
    expect(vProbs.some(p => p.includes("own dataset's table without qualifying them with 'Orders.'"))).toBe(true);
    expect(vProbs.some(p => p.includes("references dataset 'Customer' in its 'BIGQUERY' expression"))).toBe(true);
    const profErrs = validateProfileCompleteness(vModel, vModel.profiles![0]);
    expect(profErrs).toContain("profile 'prod': field 'Orders.id' references 'source.o_id' in its 'sql'; a field's 'sql' takes unqualified column names; write struct paths in 'nonportable_dialects' instead of 'sql'");
    expect(profErrs).toContain("profile 'prod': field 'Orders.subq': its 'BIGQUERY' SQL holds a query; a field expression is a scalar expression over its own dataset, so it may not hold a subquery or a CTE");
    expect(profErrs).toContain("profile 'prod': field 'Orders.own_q' references 'Orders.o_amt' in its 'BIGQUERY' expression; a field expression reads columns of its own dataset's table without qualifying them with 'Orders.'");
    expect(profErrs).toContain("profile 'prod': field 'Orders.other_q' references dataset 'Customer' in its 'BIGQUERY' expression; a field expression may only read columns of its own dataset's table");
  });

  test('profile unread ANSI_SQL entry respects skipAnsiWithoutDialect on unknown-dialect sources', () => {
    const {model} = googleModel();
    const prof = loadProfileFile(
        `name: prod\nentities:\n  - name: Orders\n    source: ${CSQL_TABLE}\n    primary_key: [id]\n    fields:\n` +
        `      - {name: id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: "LOWER(c_x"}]}}\n` +
        `      - {name: Amount, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: o_amt}]}}\n` +
        `  - name: Customer\n    source: ${CSQL_TABLE.replace('orders', 'customers')}\n    primary_key: [id]\n    fields:\n` +
        `      - {name: id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: c_id}]}}\n` +
        `      - {name: Rate, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: c_rate}]}}\n`, 'prod');
    const wSkip: string[] = [];
    validateProfileCompleteness(model, prof, wSkip, {readWithoutDialect: false});
    expect(wSkip.some(w => w.includes("field 'Orders.id'"))).toBe(false);

    const wRead: string[] = [];
    validateProfileCompleteness(model, prof, wRead, {readWithoutDialect: true});
    expect(wRead.some(w => w.includes("field 'Orders.id'") && w.includes('could not read'))).toBe(true);

    // 3+-part paths through columnsWithoutDialect (including double-quoted 3rd+
    // segments) preserve the unquoted entity qualifier and full path.
    const {model: csqlModel} = googleModel({
      entities: [
        {name: 'Orders', source: CSQL_TABLE, primary_key: ['id'], fields: [
          {name: 'id', expression: ansi('o_id')},
          {name: 'p3_plain', expression: ansi('Orders.addr.city')},
          {name: 'p3_dq_tail', expression: ansi('Orders.addr."city"')},
        ]},
      ],
    });
    const csqlErrs = expressionProblems(csqlModel, 'retail.yaml', false, [], {readWithoutDialect: true})
        .map(p => p.problem);
    expect(csqlErrs).toEqual([
      "field 'Orders.p3_plain' in model 'retail' (retail.yaml) references 'Orders.addr.city' in its 'ANSI_SQL' expression; a field expression reads columns of its own entity's table without qualifying them with 'Orders.'.",
      "field 'Orders.p3_dq_tail' in model 'retail' (retail.yaml) references 'Orders.addr.\"city\"' in its 'ANSI_SQL' expression; a field expression reads columns of its own entity's table without qualifying them with 'Orders.'.",
    ]);
    const csqlProf = loadProfileFile(
        `name: prod\nentities:\n  - name: Orders\n    source: ${CSQL_TABLE}\n    primary_key: [id]\n    fields:\n` +
        `      - {name: id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: o_id}]}}\n` +
        `      - {name: Amount, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: 'Orders.addr."city"'}]}}\n` +
        `  - name: Customer\n    source: ${CSQL_TABLE.replace('orders', 'customers')}\n    primary_key: [id]\n    fields:\n` +
        `      - {name: id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: c_id}]}}\n` +
        `      - {name: Rate, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: c_rate}]}}\n`, 'prod');
    const csqlProfErrs = validateProfileCompleteness(model, csqlProf, [], {readWithoutDialect: true});
    expect(csqlProfErrs).toContain(
        "profile 'prod': field 'Orders.Amount' references 'Orders.addr.\"city\"' in its 'ANSI_SQL' expression; a field expression reads columns of its own entity's table without qualifying them with 'Orders.'");

    // ossie03FieldProblems skips unreadable OSSIE_SQL without calling onUnread.
    const errs: string[] = [];
    let unreadCalled = false;
    const out = ossie03FieldProblems({
      field: {sql: 'SAFE_CAST(x AS INT64)'},
      entityName: 'Orders', entityNames: ['Orders'], version: '0.3.0.dev0/google',
      where: "field 'Orders.x'", word: 'entity', sourcesRead: 'BIGQUERY', candidates: [],
      read: () => ({columns: undefined}), onUnread: () => { unreadCalled = true; }, errors: errs,
    });
    expect([errs, unreadCalled, out.unreadDialects]).toEqual([[], false, []]);
  });
});

describe('0.3.0 disabled sibling-field mechanics', () => {
  test('disables selfReferences, fieldDependencies, inheritance localization, and graph sibling splicing', () => {
    const {model} = googleModel({
      entities: [
        {
          name: 'Base', source: BQ_TABLE, primary_key: ['id'],
          fields: [
            {name: 'id', expression: bq('o_id')},
            {name: 'a', expression: {sql: 'col_a', nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'Base.b /* keep */ + 1'}]}},
            {name: 'b', expression: {sql: 'col_b', nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'Base.a + 1'}]}},
            {name: 'unb'}, {name: 'uses_unb', expression: bq('Base.unb + 1')},
          ],
        },
        {
          name: 'Child', extends: ['Base'], source: BQ_CUST, primary_key: ['id'],
          fields: [{name: 'id', expression: bq('c_id')}, {name: 'Amount', expression: bq('o_amt')}, {name: 'DoubleAmt', expression: bq('Child.Amount * 2')}],
        },
      ],
      metrics: [{name: 'rev', expression: bq('SUM(Child.Amount)')}],
    });
    expect([selfReferences(model, undefined), selfReferences(model, 'BIGQUERY')]).toEqual([[], []]);

    for (const requalify of [false, true]) {
      const childA = resolveInheritance(model, undefined, {requalify}).model.entities.find(e => e.name === 'Child')!.fields.find(f => f.name === 'a')!;
      expect([childA.expression, childA.dialects![0].expression]).toEqual(['Base.b /* keep */ + 1', 'Base.b /* keep */ + 1']);
    }

    const pruned = pruneUnavailable(model, 'default');
    expect(pruned.report.droppedFields).toEqual([]);
    expect(pruned.model.entities.find(e => e.name === 'Base')!.excludedFields ?? []).not.toContain('uses_unb');

    const withAssoc: SemanticModel = {
      ...model,
      entities: [{...model.entities[1], extends: undefined}],
      relationships: [{
        name: 'links', source: {entity: 'Child', columns: ['id']}, destination: {entity: 'Child', columns: ['id']},
        association: {
          dataSource: 'p.d.links', keys: ['k'], sourceColumns: ['s'], destinationColumns: ['t'],
          fields: [
            {name: 'score', expression: 'raw_score', dialects: [{dialect: 'BIGQUERY', expression: 'raw_score'}]},
            {name: 'doubled', expression: 'links.score * 2', dialects: [{dialect: 'BIGQUERY', expression: 'links.score * 2'}]},
          ],
        },
      }],
    };
    const bqDdl = generatePropertyGraph(withAssoc, {project: 'p', dataset: 'd', graphName: 'g'}).ddl;
    expect([bqDdl.includes('Child.Amount * 2 AS DoubleAmt'), bqDdl.includes('MEASURE(SUM(o_amt)) AS rev'), bqDdl.includes('links.score * 2 AS doubled')])
        .toEqual([true, true, true]);

    const spModel: SemanticModel = {
      version: '0.3.0.dev0/google', name: 'sp', relationships: [], metrics: [],
      entities: [{
        name: 'Orders', dataSource: SPANNER_TABLE, authoredSource: SPANNER_TABLE, keys: ['id'],
        fields: [
          {name: 'id', dialects: [{dialect: 'SPANNER', expression: 'o_id'}]},
          {name: 'amt', dialects: [{dialect: 'SPANNER', expression: 'o_amt'}]},
          {name: 'dbl', dialects: [{dialect: 'SPANNER', expression: 'Orders.amt * 2'}]},
        ],
      }],
    };
    expect(generateSpannerPropertyGraph(spModel).ddl).toContain('Orders.amt * 2 AS dbl');
  });

  test('columnBinding returns full struct path and expressionWarning omits entity.field', () => {
    const {model, warnings} = googleModel({
      entities: [
        {name: 'Base', source: BQ_TABLE, primary_key: ['id'], fields: [
          {name: 'id', expression: bq('o_id')},
          {name: 'struct_col', expression: bq('Party.addr.nm')},
          {name: 'time_struct', expression: bq('Time.addr.nm')},
          {name: 'dq_field', expression: ansi('"raw_col"')},
        ]},
        {name: 'Child', extends: ['Base'], source: BQ_CUST, primary_key: ['id'], fields: [{name: 'id', expression: bq('c_id')}]},
      ],
      metrics: [{name: 'm_dq', entity: 'Base', expression: ansi('SUM("Base".id)')}],
    });
    expect(columnBinding(model, 'Base', 'struct_col', 'BIGQUERY')).toEqual({owner: 'Base', column: 'Party.addr.nm'});
    expect(columnBinding(model, 'Base', 'time_struct', 'BIGQUERY')).toEqual({owner: 'Base', column: 'Time.addr.nm'});
    const inhErrs = validateInheritedColumns(model, 'retail.yaml');
    expect(inhErrs.some(e => e.includes("field 'struct_col'") && e.includes("column 'Party.addr.nm'"))).toBe(true);
    expect(inhErrs.some(e => e.includes("field 'time_struct'") && e.includes("column 'Time.addr.nm'"))).toBe(true);

    const fieldWarn = warnings.find(w => w.includes("field 'Base.dq_field'"))!;
    expect(fieldWarn).toContain("if you meant a column, give it a 'BIGQUERY' expression that names the column, in backticks if it needs quoting");
    expect(fieldWarn).not.toContain('<entity>.<field>');
    expect(warnings.find(w => w.includes("metric 'm_dq'"))).toContain('<entity>.<field>');
  });
});

describe('0.3.0 metric sql 3+-part paths and profile/import checks', () => {
  test('refuses 3+-part metric sql paths, suppresses zero-column and anchor contradiction, and keeps load quiet', async () => {
    const {model, warnings} = googleModel({
      metrics: [
        {name: 'm_three', expression: {sql: 'SUM(Orders.addr.city) + SUM(Orders.addr.city)'}},
        {name: 'm_unknown_three', expression: {sql: 'SUM(Foo.bar.baz)'}},
        {name: 'm_anchor', entity: 'Orders', expression: {sql: 'SUM(Orders.addr.city) + SUM(Customer.Rate)'}},
        {name: 'm_multi', expression: {sql: 'SUM(Orders.addr.city) + SUM(Customer.Rate) + SUM(Orders.Amount)'}},
      ],
    });
    expect(warnings.filter(w => w.includes("metric 'm_three'") && w.includes('references no known'))).toEqual([]);
    expect(inferMetricEntities(model.metrics[0], ['Orders', 'Customer'], 'BIGQUERY', 'BIGQUERY', '0.3.0.dev0/google')).toEqual({referenced: ['Orders']});

    const probs = expressionProblems(model, 'retail.yaml').map(p => p.problem);
    expect(probs.filter(p => p.startsWith("metric 'm_three'"))).toEqual([
      "metric 'm_three' in model 'retail' (retail.yaml): 'Orders.addr.city' in its 'sql' has more than two parts; a metric's 'sql' references fields as 'entity.field'.",
    ]);
    expect(probs.filter(p => p.startsWith("metric 'm_unknown_three'"))).toEqual([
      "metric 'm_unknown_three' in model 'retail' (retail.yaml): 'Foo.bar.baz' in its 'sql' has more than two parts; a metric's 'sql' references fields as 'entity.field'.",
    ]);
    expect(probs.filter(p => p.startsWith("metric 'm_anchor'"))).toEqual([
      "metric 'm_anchor' in model 'retail' (retail.yaml): 'Orders.addr.city' in its 'sql' has more than two parts; a metric's 'sql' references fields as 'entity.field'.",
    ]);
    expect(probs.filter(p => p.startsWith("metric 'm_multi'")).some(p => p.includes('has more than two parts'))).toBe(true);
    expect(probs.filter(p => p.startsWith("metric 'm_multi'")).some(p => p.includes('reaches multiple entities'))).toBe(true);

    const {model: vModel} = vanillaModel({metrics: [{name: 'm_v', expression: {sql: 'SUM(Orders.addr.city)'}}]});
    expect(expressionProblems(vModel, 'retail.yaml')[0].problem).toContain("references fields as 'dataset.field'.");

    const imp = await importSemanticModelYaml(JSON.stringify({
      version: '0.3.0.dev0/google', name: 'retail',
      entities: [{name: 'Orders', source: BQ_TABLE, primary_key: ['id'], fields: [{name: 'id', expression: bq('o_id')}]}],
      metrics: [{name: 'm_three', expression: {sql: 'SUM(Orders.addr.city)'}}],
    }), {flavor: 'google', strict: true});
    expect([imp.ok, imp.errors.some(e => e.includes('has more than two parts')), imp.errors.some(e => e.includes('reaches no declared'))]).toEqual([false, true, false]);
  });

  test('pruneUnavailable and validateProfileCompleteness ignore 3-part metric sql segments and report unread sql accurately', () => {
    const {model} = googleModel({
      entities: [{name: 'Orders', source: BQ_TABLE, primary_key: ['id'], fields: [{name: 'id', expression: bq('o_id')}, {name: 'Amount'}]}],
      metrics: [
        {name: 'm_three', expression: {sql: 'SUM(Orders.Amount.sub)'}},
        {name: 'm_partial_unread', expression: {sql: 'SUM(Orders.id)', nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'SUM(Orders.id'}]}},
        {name: 'm_only_unread', expression: bq('SUM(Orders.id')},
      ],
    });
    const prunedBq = pruneUnavailable(model, 'default', 'BIGQUERY');
    expect(prunedBq.report.droppedMetrics.map(d => d.name)).not.toContain('m_three');
    // For dialect 'BIGQUERY', textsOrSql reads only the BIGQUERY entry, so unread reports 'its SQL'.
    expect(prunedBq.report.warnings).toContain("metric 'm_partial_unread': kcmd could not read its SQL, so the fields it reads were not checked");
    expect(prunedBq.report.warnings).toContain("metric 'm_only_unread': kcmd could not read its SQL, so the fields it reads were not checked");
    // Without a resolved source dialect, textsOrSql checks both `sql` and `BIGQUERY`, so unread reports 'some of its SQL'.
    const mixedSources: SemanticModel = {
      ...model,
      entities: [{...model.entities[0], dataSource: '', authoredSource: undefined}],
    };
    const prunedAll = pruneUnavailable(mixedSources, 'default');
    expect(prunedAll.report.warnings).toContain("metric 'm_partial_unread': kcmd could not read some of its SQL, so the fields that SQL reads were not checked");
    expect(prunedAll.report.warnings).toContain("metric 'm_only_unread': kcmd could not read its SQL, so the fields it reads were not checked");

    const prof = loadProfileFile(
        `name: prod\nentities:\n  - name: Orders\n    source: ${BQ_TABLE}\n    primary_key: [id]\n    fields_exclude: [Amount]\n` +
        `    fields: [{name: id, expression: {sql: o_id, nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}}]\n`, 'prod');
    expect(validateProfileCompleteness({...model, metrics: [model.metrics[0]]}, prof).some(e => e.includes("metric 'm_three'") && e.includes('Orders.Amount'))).toBe(false);
  });
});

describe('0.3.0 entryQuotedMatch, expressionDialectFor, and ANSI_SQL exact matching', () => {
  test('entryQuotedMatch and expressionDialectFor cover all dialects and fallbacks', () => {
    const dialects: Array<[SqlDialect, 'exact'|'upper'|'anyCase']> = [
      ['OSSIE_SQL_2026', 'upper'], ['BIGQUERY', 'anyCase'], ['SPANNER', 'anyCase'],
      ['ANSI_SQL', 'exact'], ['POSTGRES', 'exact'], ['ALLOYDB', 'exact'],
      ['MYSQL', 'exact'], ['SQLSERVER', 'exact'], ['SNOWFLAKE', 'exact'], ['DATABRICKS', 'exact'],
    ];
    for (const [d, expected] of dialects) {
      expect([entryQuotedMatch('0.3.0.dev0', d), entryQuotedMatch('0.3.0.dev0/google', d), entryQuotedMatch('0.2.0.dev0/google', d), entryQuotedMatch(undefined, d)])
          .toEqual([expected, expected, 'exact', 'exact']);
    }
    const dCases: Array<[Parameters<typeof expressionDialectFor>[0], SqlDialect, string]> = [
      [{dialects: [{dialect: 'BIGQUERY', expression: 'x'}]}, 'BIGQUERY', 'BIGQUERY'],
      [{dialects: [{dialect: 'BIGQUERY', expression: 'x'}, {dialect: 'ANSI_SQL', expression: 'x'}]}, 'BIGQUERY', 'BIGQUERY'],
      [{dialects: [{dialect: 'ANSI_SQL', expression: 'x'}]}, 'BIGQUERY', 'ANSI_SQL'],
      [{dialects: [{dialect: 'SNOWFLAKE', expression: 'x'}]}, 'BIGQUERY', 'BIGQUERY'],
      [{dialects: [{dialect: 'ANSI_SQL', expression: 'x'}]}, 'ANSI_SQL', 'ANSI_SQL'],
      [{}, 'BIGQUERY', 'BIGQUERY'],
    ];
    for (const [item, target, expected] of dCases) expect(expressionDialectFor(item, target)).toBe(expected);
  });

  test('enforces ANSI_SQL exact vs BIGQUERY anyCase across placement, DDL, bigQueryMeasure, and profiles', () => {
    const {model} = googleModel({
      deployments: [{name: 'g', target: BQ_GRAPH}],
      entities: [
        {
          name: 'Orders', source: BQ_TABLE, primary_key: ['id'],
          fields: [{name: 'id', expression: dual('o_id')}, {name: 'Amount', expression: dual('o_amt')}],
          metrics: [
            {name: 'em_ansi_miss', expression: ansi('SUM(`amount`)')},
            {name: 'em_ansi_exact', expression: ansi('SUM(`Amount`)')},
            {name: 'em_bq_any', expression: bq('SUM(`amount`)')},
          ],
        },
        {name: 'Customer', source: BQ_CUST, primary_key: ['id'], fields: [{name: 'id', expression: dual('c_id')}, {name: 'Rate', expression: dual('c_rate')}]},
      ],
      metrics: [
        {name: 'm_ansi_miss', expression: ansi('SUM(`orders`.`Amount`)')},
        {name: 'm_ansi_exact', expression: ansi('SUM(`Orders`.`Amount` * 2)')},
        {name: 'm_ansi_field_miss_single', expression: ansi('SUM(`Orders`.`amount`)')},
        {name: 'm_ansi_field_miss_compound', expression: ansi('SUM(`Orders`.`amount` * 2)')},
        {name: 'm_bq_any', expression: bq('SUM(`orders`.`amount` * 3)')},
      ],
    });
    const exprProbs = expressionProblems(model, 'retail.yaml').map(p => p.problem);
    expect(exprProbs.filter(p => p.startsWith("metric 'm_ansi_miss'")).some(p => p.includes("differs in case from entity 'Orders'"))).toBe(true);
    expect(exprProbs.some(p => p.startsWith("metric 'm_ansi_exact'") || p.startsWith("metric 'm_bq_any'"))).toBe(false);
    expect(placementProblems(model, 'retail.yaml', new Set()).map(p => p.problem)).toEqual([expect.stringContaining("metric 'm_ansi_miss'")]);

    const ddl = generatePropertyGraph(model, {project: 'p', dataset: 'd', graphName: 'g'});
    expect(ddl.warnings.some(w => w.includes("metric 'm_ansi_miss'") && w.includes('references no known entity'))).toBe(true);
    // Exact entity + wrong-case quoted field in ANSI_SQL must NOT splice `Amount`
    // in either entity-scoped or model-level (readOperand/localSql) measures;
    // m_ansi_field_miss_single reuses em_ansi_miss's synthesized `amount` operand.
    expect(ddl.ddl).toContain('`amount` AS em_ansi_miss_input');
    expect(ddl.ddl).toContain('MEASURE(SUM(em_ansi_miss_input)) AS em_ansi_miss');
    expect(ddl.ddl).toContain('MEASURE(SUM(o_amt)) AS em_ansi_exact');
    expect(ddl.ddl).toContain('MEASURE(SUM(o_amt)) AS em_bq_any');
    expect(ddl.ddl).toContain('MEASURE(SUM(em_ansi_miss_input)) AS m_ansi_field_miss_single');
    expect(ddl.ddl).toContain('`amount` * 2 AS m_ansi_field_miss_compound_input');
    expect([ddl.ddl.includes('o_amt * 2 AS m_ansi_exact_input'), ddl.ddl.includes('o_amt * 3 AS m_bq_any_input')]).toEqual([true, true]);

    // Cloud SQL base sources (sourcesRead === null) with a named BigQuery
    // profile skip validateExpressionReferences on ANSI_SQL so bigQueryMeasure
    // is reached directly on m_ansi_miss_agg.
    const {model: depBase} = googleModel({
      deployments: [{name: 'g', target: BQ_GRAPH, profile: 'prod'}],
      entities: [
        {name: 'Orders', source: CSQL_TABLE, primary_key: ['id'], fields: [{name: 'id', expression: ansi('o_id')}, {name: 'Amount', expression: ansi('o_amt')}]},
      ],
      metrics: [
        {name: 'm_ansi_miss_agg', expression: ansi('COUNTIF(`orders`.`Amount` > 0)')},
        {name: 'm_ansi_exact_agg', expression: ansi('COUNTIF(`Orders`.`Amount` > 0)')},
      ],
    });
    const bqProd = loadProfileFile(
        `name: prod\nentities:\n  - name: Orders\n    source: ${BQ_TABLE}\n    primary_key: [id]\n` +
        `    fields:\n      - {name: id, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}}\n` +
        `      - {name: Amount, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_amt}]}}\n`, 'prod');
    const depErrs = validateDeployments({...depBase, profiles: [bqProd]}, 'retail.yaml', {});
    expect([depErrs.some(e => e.includes("metric 'm_ansi_exact_agg'") && e.includes('COUNTIF')), depErrs.some(e => e.includes("metric 'm_ansi_miss_agg'"))]).toEqual([true, false]);

    const prof = loadProfileFile(
        `name: prod\nentities:\n  - name: Orders\n    source: ${BQ_TABLE}\n    primary_key: [id]\n    fields_exclude: [Amount]\n` +
        `    fields: [{name: id, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}}]\n` +
        `  - name: Customer\n    source: ${BQ_CUST}\n    primary_key: [id]\n` +
        `    fields: [{name: id, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: c_id}]}}, {name: Rate, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: c_rate}]}}]\n`, 'prod');
    const profErrs = validateProfileCompleteness(model, prof);
    expect([
      profErrs.some(e => e.includes("metric 'm_ansi_exact'") && e.includes('Orders.Amount')),
      profErrs.some(e => e.includes("metric 'm_bq_any'") && e.includes('Orders.Amount')),
      profErrs.some(e => e.includes("metric 'm_ansi_miss'")),
      profErrs.some(e => e.includes("metric 'Orders.em_ansi_exact'") && e.includes('Orders.Amount')),
      profErrs.some(e => e.includes("metric 'Orders.em_bq_any'") && e.includes('Orders.Amount')),
      profErrs.some(e => e.includes("metric 'Orders.em_ansi_miss'")),
    ]).toEqual([true, true, false, true, true, false]);

    const unbModel: SemanticModel = {
      ...model,
      entities: [{...model.entities[0], fields: [model.entities[0].fields[0], {name: 'Amount'}]}, model.entities[1]],
    };
    expect(pruneUnavailable(unbModel, 'default', 'BIGQUERY').report.droppedMetrics.map(d => d.name))
        .toEqual(['Orders.em_ansi_exact', 'Orders.em_bq_any', 'm_ansi_exact', 'm_bq_any']);
    expect(pruneUnavailable(unbModel, 'default', 'SPANNER').report.droppedMetrics.map(d => d.name))
        .toEqual(['Orders.em_ansi_exact', 'm_ansi_exact']);
    const unbDepErrs = validateDeployments(unbModel, 'retail.yaml', {});
    expect(unbDepErrs.some(e => e.includes("metric 'Orders.em_ansi_exact'"))).toBe(true);
    expect(unbDepErrs.some(e => e.includes("metric 'Orders.em_ansi_miss'"))).toBe(false);
  });

  test('POSTGRES uses exact matching and noSqlProblemOf skips re-checking x.expression when in x.dialects', () => {
    const {model} = googleModel({
      entities: [{
        name: 'Orders', source: PG_TABLE, primary_key: ['id'],
        fields: [
          {name: 'id', expression: {nonportable_dialects: [{dialect: 'POSTGRES', expression: 'o_id'}]}},
          {name: 'Amount', expression: {nonportable_dialects: [{dialect: 'POSTGRES', expression: 'o_amt'}]}},
        ],
      }],
      metrics: [
        {name: 'm_pg_miss', expression: {nonportable_dialects: [{dialect: 'POSTGRES', expression: 'SUM("orders"."Amount")'}]}},
        {name: 'm_pg_ok', expression: {nonportable_dialects: [{dialect: 'POSTGRES', expression: 'SUM("Orders"."Amount")'}]}},
      ],
    });
    const probs = expressionProblems(model, 'retail.yaml').map(p => p.problem);
    expect([probs.some(p => p.startsWith("metric 'm_pg_miss'") && p.includes("differs in case from entity 'Orders'")), probs.some(p => p.startsWith("metric 'm_pg_ok'"))]).toEqual([true, false]);

    const cases: Array<[Field, string|undefined]> = [
      [{name: 'f', dialects: [{dialect: 'POSTGRES', expression: '# 1'}], expression: '# 1'}, undefined],
      [{name: 'f', dialects: [{dialect: 'ALLOYDB', expression: '# 1'}], expression: '# 1'}, undefined],
      [{name: 'f', dialects: [{dialect: 'BIGQUERY', expression: '`orders`.'}], expression: '`orders`.'}, undefined],
      [{name: 'f', dialects: [{dialect: 'BIGQUERY', expression: '# 1'}], expression: '# 1'}, 'is only a comment'],
      [{name: 'f', dialects: [{dialect: 'ANSI_SQL', expression: '# 1'}], expression: '# 1'}, 'is only a comment'],
      [{name: 'f', expression: '# 1'}, 'is only a comment'],
    ];
    for (const [field, expected] of cases) {
      const prob = noSqlProblemOf(field, 'Orders', '0.3', true);
      if (expected === undefined) expect(prob).toBeUndefined();
      else expect(prob).toContain(expected);
    }
    // Trailing-dot `sql` gets only the OSSIE_SQL_2026 syntax error, never a concatenated qualifier-only error.
    const dotProb = noSqlProblemOf({sql: '"ORDERS".'}, 'Orders', '0.3', true);
    expect(dotProb).toContain("'sql' is not OSSIE_SQL_2026");
    expect(dotProb).not.toContain('is only the qualifier');
  });
});

describe('flag-off (KCMD_OSSIE_0_3=0) parity for 0.2.0.dev0 models', () => {
  test('preserves 0.2.0 sibling splicing, self-reference cycles, inheritance localization, and exact matching', () => {
    withOssie03('0', () => {
      const m = loadModels(JSON.stringify({
        version: '0.2.0.dev0/google',
        semantic_model: [{
          name: 'legacy',
          entities: [
            {name: 'Base', source: BQ_TABLE, primary_key: ['id'], fields: [
              {name: 'id', expression: 'o_id'}, {name: 'amount', expression: 'o_amt'}, {name: 'dbl', expression: 'Base.amount * 2'},
              {name: 'cyc_a', expression: 'Base.cyc_b + 1'}, {name: 'cyc_b', expression: 'Base.cyc_a + 1'},
            ]},
            {name: 'Child', extends: ['Base'], source: BQ_CUST, primary_key: ['id'], fields: [{name: 'id', expression: 'c_id'}, {name: 'amount', expression: 'c_amt'}]},
          ],
          metrics: [{name: 'rev', expression: 'SUM(Child.amount)'}],
        }],
      })).models[0];
      expect(entryQuotedMatch(m.version, 'BIGQUERY')).toBe('exact');
      expect(selfReferences(m, undefined).some(c => c.cycle.includes('cyc_a'))).toBe(true);
      expect(resolveInheritance(m, undefined, {requalify: true}).model.entities.find(e => e.name === 'Child')!.fields.find(f => f.name === 'dbl')!.expression)
          .toBe('Child.amount * 2');
      const noCycles: SemanticModel = {...m, entities: m.entities.map(e => ({...e, fields: e.fields.filter(f => !f.name.startsWith('cyc_'))}))};
      expect(generatePropertyGraph(noCycles, {project: 'p', dataset: 'd', graphName: 'g'}).ddl).toContain('c_amt * 2 AS dbl');
      const withUnb: SemanticModel = {
        ...noCycles,
        entities: [{...noCycles.entities[0], fields: [{name: 'id', expression: 'o_id'}, {name: 'amount'}, {name: 'dbl', expression: 'Base.amount * 2'}]}],
      };
      expect(pruneUnavailable(withUnb, 'default').report.droppedFields.map(d => d.name)).toContain('Base.dbl');
    });
  });
});
