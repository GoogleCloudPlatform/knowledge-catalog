// Tests for the Apache Ossie 0.3.0.dev0 document shape, expressions,
// writer round-trips, layout header, and first-party import under
// KCMD_OSSIE_0_3=1.

import {beforeAll, describe, expect, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {SemanticModelLayout} from '../../../src/libts/layouts/semantic-model';
import {generatePropertyGraph} from '../../../src/libts/semantic/bigquery';
import {convertOwlToOsi} from '../../../src/libts/semantic/converters/owl/convert';
import {expressionProblems, placementProblems, selfReferences} from '../../../src/libts/semantic/expression_checks';
import {importSemanticModelYaml} from '../../../src/libts/semantic/import_model';
import {ALLOWED_DIALECTS_0_3, sameBinding} from '../../../src/libts/semantic/ir';
import {fromDocument, inferMetricEntities, loadModels, loadSemanticModels, metricTableEntities} from '../../../src/libts/semantic/loader';
import {serializeModelFiles} from '../../../src/libts/semantic/osi_converter';
import {applyProfile, loadProfileFile, pruneUnavailable, validateProfileCompleteness} from '../../../src/libts/semantic/resolve_profiles';
import {loadSqlEngine} from '../../../src/libts/semantic/sql_parser';
import {validatePushRequirements} from '../../../src/libts/semantic/validate';
import {pinOssie03, withOssie03} from '../ossie03';

pinOssie03('1');
beforeAll(loadSqlEngine);

const BQ_TABLE = 'bigquery.googleapis.com/projects/p/datasets/d/tables/orders';
const BQ_GRAPH = 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';
const bq = (expression: string) => ({nonportable_dialects: [{dialect: 'BIGQUERY', expression}]});
const doc = (flavor: 'ossie'|'google', overrides: Record<string, unknown> = {}) => JSON.stringify({
  version: flavor === 'ossie' ? '0.3.0.dev0' : '0.3.0.dev0/google', name: 'retail',
  [flavor === 'ossie' ? 'datasets' : 'entities']: [{
    name: 'orders', source: BQ_TABLE, primary_key: ['order_id'],
    fields: [
      {name: 'order_id', expression: {sql: 'o_id'}},
      {name: 'amount', expression: flavor === 'ossie' ? {sql: 'o_amount', ...bq('o_amount')} : bq('o_amount')},
    ],
  }],
  metrics: [flavor === 'ossie' ?
      {name: 'total_amount', expression: {sql: 'SUM(orders.amount)'}} :
      {name: 'total_amount', entity: 'orders', expression: {sql: 'SUM(orders.amount)', ...bq('SUM(orders.amount)')}}],
  ...overrides,
});
const vanillaDoc = (o: Record<string, unknown> = {}) => doc('ossie', o);
const googleDoc = (o: Record<string, unknown> = {}) => doc('google', o);

describe('0.3.0 document shape', () => {
  test('0.3.0 names that sql can name take at most 128 characters; 0.2.0 keeps 300 and 500', async () => {
    const n = (c: string, length: number) => c.repeat(length);
    const longField = (...names: string[]) => {
      const d = JSON.parse(googleDoc());
      for (const name of names) d.entities[0].fields.push({name, expression: bq('c')});
      return JSON.stringify(d);
    };
    expect(loadModels(longField(n('f', 128))).models[0].entities[0].fields[2].name).toBe(n('f', 128));
    expect(() => loadModels(longField(n('f', 129))))
        .toThrow(`Field name '${n('f', 40)}...' is 129 characters long; names may be at most 128 characters.`);
    const edits: Array<[string, (d: any) => void]> = [
      ['Entity', d => { d.entities[0].name = n('e', 129); }],
      ['Metric', d => { d.metrics[0].name = n('m', 129); }],
      ['Relationship', d => {
        d.relationships = [{name: n('r', 129), from: 'orders', to: 'orders',
          from_columns: ['order_id'], to_columns: ['order_id']}];
      }],
    ];
    for (const [label, edit] of edits) {
      const d = JSON.parse(googleDoc());
      edit(d);
      expect(() => loadModels(JSON.stringify(d)), label)
          .toThrow(`${label} name '`);
      expect(() => loadModels(JSON.stringify(d)), label)
          .toThrow('is 129 characters long; names may be at most 128 characters.');
    }
    const vanilla = JSON.parse(vanillaDoc());
    vanilla.datasets[0].name = n('d', 129);
    expect(() => loadModels(JSON.stringify(vanilla)))
        .toThrow(`Dataset name '${n('d', 40)}...' is 129 characters long; names may be at most 128 characters.`);
    // Model names keep 500.
    expect(loadModels(googleDoc({name: n('a', 500)})).models[0].name).toBe(n('a', 500));
    // A model built in memory gets the same limit at push.
    const model = loadModels(googleDoc()).models[0];
    model.entities[0].fields[0].name = n('f', 129);
    expect(validatePushRequirements([{document: 'retail.yaml', model}]).join('\n'))
        .toContain('is 129 characters long; names may be at most 128 characters.');
    // Import names every 0.3.0 name over the limit at once.
    const imp = await importSemanticModelYaml(longField(n('f', 129), n('g', 129)), {flavor: 'google', strict: true});
    expect(imp.ok).toBe(false);
    expect([n('f', 40), n('g', 40)].map(p => imp.errors.some(e =>
      e.includes(`'${p}...' is 129 characters long; names may be at most 128 characters.`))))
        .toEqual([true, true]);
    // 0.2.0 is unchanged: 300 for a field, 500 for an entity.
    withOssie03('0', () => {
      const v02 = (fieldName: string, entityName = 'orders') => JSON.stringify({
        version: '0.2.0.dev0/google',
        semantic_model: [{name: 'retail', entities: [{
          name: entityName, source: BQ_TABLE, primary_key: ['order_id'],
          fields: [{name: 'order_id', expression: 'o_id'}, {name: fieldName, expression: 'c'}],
        }]}],
      });
      expect(loadModels(v02(n('f', 300))).models[0].entities[0].fields[1].name).toBe(n('f', 300));
      expect(() => loadModels(v02(n('f', 301)))).toThrow('names may be at most 300 characters.');
      expect(loadModels(v02('c', n('e', 500))).models[0].entities[0].name).toBe(n('e', 500));
    });
  });
  test('loads and round-trips root documents in both flavors', () => {
    for (const [text, version, listKey] of [[vanillaDoc(), '0.3.0.dev0', 'datasets:'], [googleDoc(), '0.3.0.dev0/google', 'entities:']] as const) {
      const loaded = loadModels(text);
      const [model] = loaded.models;
      expect([model.version, model.name, model.entities[0].fields[0].sql, model.metrics[0].sql]).toEqual([version, 'retail', 'o_id', 'SUM(orders.amount)']);
      const {files} = serializeModelFiles(model);
      const written = files[0].content;
      expect([files.length, written.includes('semantic_model:'), ...[`version: ${version}`, listKey, 'sql: o_id', 'nonportable_dialects:'].map(s => written.includes(s))])
          .toEqual([1, false, true, true, true, true]);
      expect(loadModels(written).models).toEqual(loaded.models);
    }
  });

  test('refuses wrapped semantic_model, vanilla entities:, and non-model ontologies; layout reads root name', async () => {
    for (const version of ['0.3.0.dev0', '0.3.0.dev0/google']) {
      expect(() => fromDocument({version, semantic_model: [{name: 'retail', datasets: []}]}))
          .toThrow(`Document is a '${version}' file with a 'semantic_model' list; such a file holds ` +
              "its model at the document root. Move the model's keys to the root in place of 'semantic_model'.");
    }
    for (const [fn, msg] of [
      [() => fromDocument({version: '0.3.0.dev0', name: 'retail', entities: [{name: 'orders', source: BQ_TABLE, fields: []}]}), "'entities' is a '0.3.0.dev0/google' extension"],
      [() => loadModels('version: "0.3.0.dev0"\nname: sales_ontology\nclasses:\n  - name: Order\n'), 'holds no Apache Ossie semantic model'],
    ] as Array<[() => unknown, string]>) expect(fn).toThrow(msg);
    const imp = await importSemanticModelYaml('version: "0.3.0.dev0"\nname: sales_ontology\nclasses:\n  - name: Order\n', {flavor: 'ossie', strict: true});
    expect([imp.ok, imp.errors[0]]).toEqual([false, expect.stringContaining('holds no Apache Ossie semantic model')]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-03-layout-'));
    try {
      const egDir = path.join(dir, 'EntryGroups', 'eg');
      fs.mkdirSync(egDir, {recursive: true});
      fs.writeFileSync(path.join(egDir, 'retail.yaml'), 'version: "0.3.0.dev0/google"\nname: retail_root\nentities: []\n');
      const layout = new SemanticModelLayout(dir, 'eg');
      await layout.init();
      expect(layout.declaredModelName('retail')).toBe('retail_root');
      // With the flag off, a 0.3.0 file's root name is not read, as on main.
      await withOssie03('0', async () => {
        const off = new SemanticModelLayout(dir, 'eg');
        await off.init();
        expect(off.declaredModelName('retail')).toBeUndefined();
      });
    } finally { fs.rmSync(dir, {recursive: true, force: true}); }
  });
});

describe('flag-off output matches main where 0.3.0 support split the checks per entry', () => {
  test('two dialect entries that miscase one field each get their own line', () => {
    withOssie03('0', () => {
      const model = loadModels([
        'version: "0.2.0.dev0/google"',
        'semantic_model:',
        '  - name: commerce',
        '    entities:',
        '      - name: Customer',
        '        source: bigquery.googleapis.com/projects/p/datasets/d/tables/customer',
        '        primary_key: [c_key]',
        '        fields:',
        '          - {name: key, expression: c_key}',
        '          - name: x',
        '            expression:',
        '              dialects:',
        "                - {dialect: BIGQUERY, expression: 'Customer.`KEY` + 1'}",
        "                - {dialect: SNOWFLAKE, expression: 'Customer.\"KEY\" + 1'}",
        '    metrics:',
        '      - name: m',
        '        entity: Customer',
        '        expression:',
        '          dialects:',
        "            - {dialect: BIGQUERY, expression: 'SUM(Customer.`KEY`)'}",
        "            - {dialect: SNOWFLAKE, expression: 'SUM(Customer.\"KEY\")'}",
      ].join('\n')).models[0];
      const probs = expressionProblems(model, 'commerce.yaml').map(p => p.problem);
      for (const owner of ["field 'Customer.x'", "metric 'm'"]) {
        expect(probs.filter(p => p.startsWith(owner) && p.includes('differs in case')).length)
            .toBe(2);
      }
    });
  });

  test('an unavailable metric names the first unbound field in declaration order', () => {
    withOssie03('0', () => {
      const model = loadModels([
        'version: "0.2.0.dev0/google"',
        'semantic_model:',
        '  - name: commerce',
        '    entities:',
        '      - name: Customer',
        '        source: bigquery.googleapis.com/projects/p/datasets/d/tables/customer',
        '        primary_key: [c_key]',
        '        fields:',
        '          - {name: key, expression: c_key}',
        '          - {name: a}',
        '          - {name: b}',
        '      - name: Orders',
        '        source: spanner.googleapis.com/projects/p/instances/i/databases/db/tables/Orders',
        '        primary_key: [o_key]',
        '        fields:',
        '          - {name: key, expression: o_key}',
        '    metrics:',
        '      - name: m',
        '        entity: Customer',
        '        expression:',
        '          dialects:',
        '            - {dialect: BIGQUERY, expression: SUM(Customer.b)}',
        '            - {dialect: SPANNER, expression: SUM(Customer.a)}',
      ].join('\n'), {bindingOptional: true}).models[0];
      expect(pruneUnavailable(model, 'default').report.droppedMetrics)
          .toEqual([{name: 'm', reason: 'field Customer.a is unbound', field: 'Customer.a'}]);
    });
  });
});

describe('0.3.0 expressions (sql and nonportable_dialects)', () => {
  test('refuses bare string, empty {}, dialects:, OSSIE_SQL_2026 in nonportable_dialects, blank/comment/dup/unknown dialects', () => {
    const fieldWith = (expression: unknown) => googleDoc({
      entities: [{name: 'orders', source: BQ_TABLE, fields: [{name: 'order_id', expression}]}], metrics: [],
    });
    const bare = [{name: 'orders', source: BQ_TABLE, fields: [{name: 'order_id', expression: 'o_id'}]}];
    for (const run of [
      () => loadModels(googleDoc({entities: bare})),
      () => loadModels(vanillaDoc({datasets: bare})),
      () => loadProfileFile(`name: prod\nentities:\n  - {name: orders, source: ${BQ_TABLE}, fields: [{name: order_id, expression: o_id}]}\n`, 'prod'),
    ]) expect(run).toThrow("does not support the bare-string 'expression' shorthand");
    for (const [expr, expected] of [
      [{}, "must set 'sql', 'nonportable_dialects', or both"],
      [{dialects: [{dialect: 'BIGQUERY', expression: 'o_id'}]}, "'dialects' was renamed to 'nonportable_dialects' in 0.3.0"],
      [{dialects: 'bad'}, "'dialects' was renamed to 'nonportable_dialects' in 0.3.0"],
      [{dialects: null}, "'dialects' was renamed to 'nonportable_dialects' in 0.3.0"],
      [{nonportable_dialects: [{dialect: 'OSSIE_SQL_2026', expression: 'o_id'}]}, "'OSSIE_SQL_2026' is not allowed in 'nonportable_dialects'; write portable OSSIE_SQL_2026 text in the 'sql' key of 'expression' instead."],
      [{nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'o_id'}, {dialect: 'BIGQUERY', expression: 'o_id'}]}, "Duplicate dialect 'BIGQUERY'"],
      [{sql: ''}, 'is blank'], [{sql: '   '}, 'is blank'], [{sql: '-- comment only'}, 'is only a comment'],
      [{sql: 'orders.'}, "'sql' is not OSSIE_SQL_2026"],
      [{sql: '"ORDERS".'}, "'sql' is not OSSIE_SQL_2026"],
    ] as Array<[unknown, string]>) expect(() => loadModels(fieldWith(expr))).toThrow(expected);
    // Opaque nonportable_dialects entries are not rejected by the 0.2.0dev qualifier-only check.
    expect(loadModels(fieldWith(bq('`ORDERS`.'))).models).toHaveLength(1);
    const oracle = () => loadModels(fieldWith({nonportable_dialects: [{dialect: 'ORACLE', expression: 'o_id'}]}));
    expect(oracle).toThrow(new RegExp(ALLOWED_DIALECTS_0_3.join('.*')));
    expect(oracle).not.toThrow(/OSSIE_SQL_2026/);
    expect(() => fromDocument({
      version: '0.3.0.dev0', name: 'retail',
      datasets: [{name: 'dialects', source: BQ_TABLE, fields: [{name: 'sql', expression: {dialects: []}}]}],
    })).toThrow("field 'dialects.sql': 'dialects' was renamed to 'nonportable_dialects' in 0.3.0");
    expect(() => fromDocument({
      version: '0.3.0.dev0', name: 'retail',
      datasets: [{name: 'dialects', source: BQ_TABLE, fields: [{name: 'id', expression: {sql: 'id'}}]}],
      metrics: [{name: 'sql', expression: {}}],
    }, {messageFlavor: '0.3.0.dev0/google'})).toThrow(/^Semantic model load error: metric 'sql': 'expression' must set/);
  });

  test('infers metric entity from sql with upper-case quoted matching and validates blank/profile expressions', () => {
    const [m1, m2] = [
      loadModels(googleDoc({metrics: [{name: 'rev', expression: {sql: 'SUM("ORDERS".amount)'}}]})),
      loadModels(googleDoc({metrics: [{name: 'rev', expression: {sql: 'SUM("orders".amount)'}}]})),
    ];
    expect([m1.models[0].metrics[0].entity, m1.warnings.some(w => w.includes('references no known entity')),
      m1.warnings.some(w => w.includes("metric 'rev': no 'BIGQUERY' or 'ANSI_SQL' dialect"))]).toEqual(['orders', false, true]);
    expect([m2.models[0].metrics[0].entity, m2.warnings.some(w => w.includes('references no known entity'))]).toEqual([undefined, true]);
    expect(metricTableEntities({name: 'rev', sql: 'SUM("ORDERS".amount)'}, ['orders'], undefined, undefined, '0.3.0.dev0/google')).toEqual(['orders']);
    expect(inferMetricEntities({name: 'rev', sql: 'SUM(Order.amount)'}, ['Order'], undefined, undefined, '0.3.0.dev0/google').warning).toContain('"ORDER".amount');
    for (const [fn, msg] of [
      [() => loadModels(googleDoc({metrics: [{name: 'blank', expression: {sql: '   '}}]})), 'is blank'],
      [() => loadProfileFile(`name: prod\nentities:\n  - {name: orders, source: ${BQ_TABLE}, fields: [{name: f, expression: 42}]}\n`, 'prod'), "must be a mapping with 'sql', 'nonportable_dialects', or both"],
      [() => loadProfileFile(`name: prod\nentities:\n  - {name: orders, source: ${BQ_TABLE}, fields: [{name: f, expression: {}}]}\n`, 'prod'), "must set 'sql', 'nonportable_dialects', or both"],
      [() => loadProfileFile(`name: prod\nentities:\n  - {name: orders, source: ${BQ_TABLE}, fields: [{name: f, expression: {sql: '"ORDERS".'}}]}\n`, 'prod'), "profile 'prod': entity 'orders': field 'f': 'sql' is not OSSIE_SQL_2026"],
    ] as Array<[() => unknown, string]>) expect(fn).toThrow(msg);
  });

  test('upper-case advice offers the bare spelling unless Ossie reserves the word', () => {
    const model = loadModels(JSON.stringify({
      version: '0.3.0.dev0/google', name: 'retail',
      entities: [
        {name: 'Customer', source: BQ_TABLE.replace('orders', 'customers'), primary_key: ['id'], fields: [
          {name: 'id', expression: bq('c_id')}, {name: 'amount', expression: {sql: 'c_amt'}}]},
        {name: 'Order', source: BQ_TABLE, primary_key: ['id'], fields: [
          {name: 'id', expression: bq('o_id')}, {name: 'amount', expression: {sql: 'o_amt'}}]},
      ],
      metrics: [
        {name: 'm_customer', entity: 'Customer', expression: {sql: 'SUM("customer".amount)'}},
        {name: 'm_order', entity: 'Order', expression: {sql: 'SUM("order".amount)'}},
      ],
    })).models[0];
    const probs = expressionProblems(model, 'retail.yaml').map(p => p.problem);
    expect(probs.find(p => p.startsWith("metric 'm_customer'")))
        .toContain('only in upper case, so write Customer or "CUSTOMER"');
    expect(probs.find(p => p.startsWith("metric 'm_order'")))
        .toContain('only in upper case, so write "ORDER"');
  });

  test('applies 0.3.0 quoted matching across checks, inheritance, BigQuery DDL, and profiles', () => {
    const model = loadModels(JSON.stringify({
      version: '0.3.0.dev0/google', name: 'retail',
      entities: [{
        name: 'Order', source: BQ_TABLE, primary_key: ['id'],
        fields: [
          {name: 'id', expression: bq('o_id')}, {name: 'amount', expression: {sql: 'o_amt'}},
          {name: 'unbound_amt'}, {name: 'tax_qualified', expression: {sql: '"ORDER".amount * 0.1'}},
          {name: 'tax_bad', expression: {sql: '"Order".amount * 0.1'}},
          {name: 'cyc_a', expression: {sql: '"ORDER".cyc_b + 1'}},
          {name: 'cyc_b', expression: {sql: '"ORDER".cyc_a + 1'}},
        ],
      }],
      metrics: [
        {name: 'm_ok', entity: 'Order', expression: {sql: 'SUM("ORDER".amount)'}},
        {name: 'm_bq_any', expression: bq('SUM(`ORDER`.amount)')},
        {name: 'm_bad_anchor', entity: 'Order', expression: {sql: 'SUM("Order".nonexistent)'}},
        {name: 'm_bad_field', entity: 'Order', expression: {sql: 'SUM("ORDER"."amount")'}},
        {name: 'm_unbound', expression: {sql: 'SUM("ORDER".unbound_amt)'}},
      ],
    })).models[0];
    const probs = expressionProblems(model, 'retail.yaml').map(p => p.problem);
    // In 0.3.0, qualified field `sql` is refused and self-reference cycles do not apply.
    for (const field of ['Order.tax_qualified', 'Order.tax_bad', 'Order.cyc_a', 'Order.cyc_b']) {
      expect(probs.some(p => p.includes(field) && p.includes('unqualified column names'))).toBe(true);
    }
    expect(probs.some(p => p.includes('names itself'))).toBe(false);
    expect([probs.some(p => p.includes('m_ok')), probs.some(p => p.includes('m_bq_any'))]).toEqual([false, false]);
    expect(probs.some(p => p.includes('m_bad_anchor') && p.includes('"ORDER"'))).toBe(true);
    expect(probs.some(p => p.includes('m_bad_field') && p.includes('"AMOUNT"'))).toBe(true);
    expect([selfReferences(model, undefined), selfReferences(model, 'BIGQUERY')]).toEqual([[], []]);
    expect(pruneUnavailable(model, 'default').report.droppedMetrics.map(d => d.name)).toContain('m_unbound');

    // In 0.3.0, inherited qualified field `sql` is refused and self-references do not apply.
    const inh = loadModels(googleDoc({
      entities: [
        {name: 'Base', fields: [{name: 'id', expression: {sql: 'o_id'}}, {name: 'a', expression: {sql: '"BASE".b + 1'}}, {name: 'b', expression: {sql: 'col_b'}}]},
        {name: 'Child', extends: ['Base'], fields: [{name: 'b', expression: {sql: '"CHILD".a + 1'}}]},
      ], metrics: [],
    }), {bindingOptional: true}).models[0];
    const inhProbs = expressionProblems(inh, 'retail.yaml').map(p => p.problem);
    expect(inhProbs.some(p => p.includes('Base.a') && p.includes('unqualified column names'))).toBe(true);
    expect(inhProbs.some(p => p.includes('Child.b') && p.includes('unqualified column names'))).toBe(true);
    expect(inhProbs.some(p => p.includes('names itself'))).toBe(false);
    expect(selfReferences(inh, undefined)).toEqual([]);
    // In 0.3.0, inheritance keeps field expressions verbatim and nonportable_dialects is opaque, so Base's
    // dialect entry is not rejected on Child by the 0.2.0dev inherited qualifier-only check.
    expect(loadModels(googleDoc({
      entities: [
        {name: 'Base', fields: [{name: 'bad', expression: bq('`CHILD`.')}]},
        {name: 'Child', extends: ['Base'], fields: [{name: 'id', expression: bq('o_id')}]},
      ], metrics: [],
    }), {bindingOptional: true}).models).toHaveLength(1);
    // Trailing-dot `sql` fails OSSIE_SQL_2026 syntax validation where declared.
    for (const sql of ['"BASE".', '"BASE"."CHILD".']) {
      expect(() => loadModels(googleDoc({
        entities: [
          {name: 'Base', fields: [{name: 'bad', expression: {sql}}]},
          {name: 'Child', extends: ['Base'], fields: [{name: 'id', expression: bq('o_id')}]},
        ], metrics: [],
      }), {bindingOptional: true})).toThrow("field 'Base.bad': 'sql' is not OSSIE_SQL_2026");
    }
    expect(() => loadProfileFile(`name: prod\nentities:\n  - {name: Base, source: ${BQ_TABLE}, primary_key: [id], fields: [{name: a, expression: {sql: '"BASE"."CHILD".'}}]}\n  - {name: Child, source: ${BQ_TABLE}, primary_key: [id]}\n`, 'prod')).toThrow("'sql' is not OSSIE_SQL_2026");

    // BigQuery DDL and placementProblems match backticked 0.3.0 identifiers in any ASCII case
    // on metrics, while 0.3.0 field expressions are emitted verbatim without sibling splicing.
    const bqModel = loadModels(googleDoc({
      deployments: [{name: 'g', target: BQ_GRAPH}],
      entities: [
        {name: 'OrderItem', source: BQ_TABLE, primary_key: ['id'], fields: [
          {name: 'id', expression: bq('o_id')}, {name: 'Amount', expression: bq('o_amt')},
          {name: 'DoubleAmt', expression: bq('`orderitem`.`amount` * 2')}]},
        {name: 'Customer', source: BQ_TABLE.replace('orders', 'customers'), primary_key: ['id'], fields: [
          {name: 'id', expression: bq('c_id')}, {name: 'Rate', expression: bq('c_rate')}]},
      ],
      metrics: [
        {name: 'rev', expression: bq('SUM(`orderitem`.`amount`)')},
        {name: 'cross', entity: 'OrderItem', expression: bq('SUM(`orderitem`.`amount` * `customer`.`rate`)')},
      ],
    })).models[0];
    expect(placementProblems(bqModel, 'retail.yaml', new Set()).map(p => p.problem)).toEqual([expect.stringContaining('reads several entities (OrderItem, Customer)')]);
    const ddl = generatePropertyGraph({...bqModel, metrics: [bqModel.metrics[0]]}, {project: 'p', dataset: 'd', graphName: 'g'}).ddl;
    expect([ddl.includes('`orderitem`.`amount` * 2 AS DoubleAmt'), ddl.includes('MEASURE(SUM(o_amt)) AS rev')]).toEqual([true, true]);
    const prof = loadProfileFile(`name: prod\nentities:\n  - name: Order\n    source: ${BQ_TABLE}\n    primary_key: [id]\n    fields_exclude: [amount]\n    fields: [{name: tax_qualified, expression: {sql: 'o_id * 2', nonportable_dialects: [{dialect: BIGQUERY, expression: 'o_id * 2'}]}}]\n`, 'prod');
    const pErrs = validateProfileCompleteness(model, prof);
    expect([pErrs.some(e => e.includes('tax_qualified')), pErrs.some(e => e.includes("metric 'm_ok'") && e.includes('Order.amount'))]).toEqual([false, true]);
  });

  test('refuses sql-only metric on BigQuery graph, checks sameBinding, and serializes in-memory fallback fields', () => {
    const {models} = loadModels(googleDoc({deployments: [{name: 'g', target: BQ_GRAPH}], metrics: [{name: 'rev', entity: 'orders', expression: {sql: 'SUM(orders.amount)'}}]}));
    expect(placementProblems(models[0], 'retail.yaml', new Set()).map(p => p.problem)).toContain("metric 'rev' in model 'retail' (retail.yaml) targets a BigQuery graph with only a 'sql' expression; supply a 'BIGQUERY' or 'ANSI_SQL' expression.");
    expect(generatePropertyGraph(models[0], {project: 'p', dataset: 'd', graphName: 'g'}).warnings).toContain("metric 'rev' has no 'BIGQUERY' or 'ANSI_SQL' expression; skipped (nothing to emit as a MEASURE)");

    const bqA = [{dialect: 'BIGQUERY' as const, expression: 'a'}];
    const bqB = [{dialect: 'BIGQUERY' as const, expression: 'b'}];
    for (const [a, b, eq] of [
      [{sql: 'a'}, {sql: 'a'}, true], [{sql: 'a'}, {sql: 'b'}, false], [{sql: 'a'}, {dialects: bqA}, false],
      [{sql: 'a', dialects: bqA}, {sql: 'a', dialects: bqA}, true], [{sql: 'a', dialects: bqA}, {sql: 'a', dialects: bqB}, false],
    ] as const) expect(sameBinding(a, b)).toBe(eq);
    const mem = loadModels(googleDoc({metrics: []})).models[0];
    mem.entities[0].fields = [
      {name: 'a', expression: 'col_a', importedExpression: 'col_sf', importedDialect: 'SNOWFLAKE'},
      {name: 'b', expression: 'col_b', importedExpression: 'col_dup', importedDialect: 'BIGQUERY'},
      {name: 'c', importedExpression: 'col_no_d'}, {name: 'd', dialects: [{dialect: 'OSSIE_SQL_2026', expression: 'x'}], sql: 'col_d'},
    ];
    const ser = serializeModelFiles(mem);
    expect([ser.files[0].content.includes('dialect: SNOWFLAKE'), ...['OSSIE_SQL_2026', 'same dialect', 'has no dialect'].map(w => ser.warnings.some(x => x.includes(w)))]).toEqual([true, true, true, true]);
    expect(expressionProblems({...mem, entities: [{...mem.entities[0], fields: [mem.entities[0].fields[0], {name: 'e', expression: 'col_e', stringForm: true}]}]}, 'retail.yaml')).toEqual([]);
  });
});

describe('0.3.0 first-party import and OWL import', () => {
  test('first-party import round-trips --source-prefix, rejects old/unsupported forms, and OWL writes root 0.3.0', async () => {
    const bare = 'version: "0.3.0.dev0/google"\nname: retail\nentities:\n  - name: orders\n' +
        '    source: orders\n    primary_key: [order_id]\n' +
        '    fields: [{name: order_id, expression: {sql: o_id, nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}}]\n';
    const res = await importSemanticModelYaml(bare, {flavor: 'google', strict: true, sourcePrefix: 'bigquery.googleapis.com/projects/p/datasets/d'});
    expect([res.ok, res.files[0].content.includes(BQ_TABLE), res.files[0].content.includes('semantic_model:')]).toEqual([true, true, false]);
    expect(loadSemanticModels([{name: 'retail.yaml', text: res.files[0].content}]).error).toBeUndefined();

    const importCases: Array<[string, Parameters<typeof importSemanticModelYaml>[1], string]> = [
      [googleDoc({entities: [{name: 'orders', source: BQ_TABLE, fields: [{name: 'order_id', expression: {dialects: [{dialect: 'bigquery', expression: 'o_id'}]}}]}], metrics: []}), {flavor: 'google', strict: true}, "'dialects' was renamed to 'nonportable_dialects'"],
      [googleDoc({metrics: [{name: 'm', expression: 'COUNT(*)'}]}), {flavor: 'google', strict: true}, "bare-string 'expression' shorthand"],
      [vanillaDoc(), {flavor: 'ossie', strict: false}, "kcmd import does not support third-party '0.3.0.dev0' files yet; for a file kcmd wrote, use --input first-party."],
      [vanillaDoc(), {flavor: 'google', strict: true}, "kcmd import cannot convert a '0.3.0.dev0' file to another flavor yet."],
      [googleDoc(), {flavor: 'google', strict: true, transpile: true}, "kcmd import does not support '--transpile' for '0.3.0.dev0/google' files yet."],
    ];
    for (const [text, opts, expected] of importCases) {
      const r = await importSemanticModelYaml(text, opts);
      expect([r.ok, r.errors[0]]).toEqual([false, expect.stringContaining(expected)]);
    }

    const base = loadModels(googleDoc({
      entities: [
        {name: 'Base', source: BQ_TABLE, primary_key: ['id'], fields: [{name: 'id', expression: bq('id')}, {name: 'x', expression: bq('col_x')}]},
        {name: 'Child', extends: ['Base'], source: BQ_TABLE, primary_key: ['id'], fields: [{name: 'id', expression: bq('id')}]},
      ], metrics: [],
    })).models[0];
    const prof = loadProfileFile(
        `name: prod\nentities:\n  - {name: Base, source: ${BQ_TABLE}, primary_key: [id], fields: [{name: x, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "Child."}]}}]}\n  - {name: Child, source: ${BQ_TABLE}, primary_key: [id]}\n`, 'prod');
    expect(applyProfile(base, prof).entities.find(e => e.name === 'Base')?.fields.find(f => f.name === 'x')?.dialects?.[0].expression)
        .toBe('Child.');

    const ttl = fs.readFileSync(path.join(__dirname, 'fixtures', 'owl', 'sales.owl.ttl'), 'utf8');
    const {yaml} = convertOwlToOsi(ttl, 'sales');
    expect([yaml.includes('version: 0.3.0.dev0/google'), yaml.includes('semantic_model:')]).toEqual([true, false]);
    expect(loadModels(yaml, {bindingOptional: true}).models[0].version).toBe('0.3.0.dev0/google');
  });
});
