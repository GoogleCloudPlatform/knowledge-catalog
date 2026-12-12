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
import {applyProfile, columnBinding, loadProfileFile, pruneUnavailable, validateProfileCompleteness} from '../../../src/libts/semantic/resolve_profiles';
import {loadSqlEngine} from '../../../src/libts/semantic/sql_parser';
import {pinOssie03} from '../ossie03';

pinOssie03('1');
beforeAll(loadSqlEngine);

const BQ_TABLE = 'bigquery.googleapis.com/projects/p/datasets/d/tables/orders';
const BQ_GRAPH = 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';

const doc = (flavor: 'ossie'|'google', overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      version: flavor === 'ossie' ? '0.3.0.dev0' : '0.3.0.dev0/google',
      name: 'retail',
      [flavor === 'ossie' ? 'datasets' : 'entities']: [{
        name: 'orders', source: BQ_TABLE, primary_key: ['order_id'],
        fields: [
          {name: 'order_id', expression: {sql: 'o_id'}},
          {name: 'amount', expression: flavor === 'ossie' ?
              {sql: 'o_amount', nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'o_amount'}]} :
              {nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'o_amount'}]}},
        ],
      }],
      metrics: [flavor === 'ossie' ?
          {name: 'total_amount', expression: {sql: 'SUM(orders.amount)'}} :
          {name: 'total_amount', entity: 'orders',
           expression: {sql: 'SUM(orders.amount)', nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'SUM(orders.amount)'}]}}],
      ...overrides,
    });
const vanillaDoc = (o: Record<string, unknown> = {}) => doc('ossie', o);
const googleDoc = (o: Record<string, unknown> = {}) => doc('google', o);

describe('0.3.0 document shape', () => {
  test('loads and round-trips root documents in both flavors', () => {
    for (const [text, expectedVersion, expectedListKey] of [
      [vanillaDoc(), '0.3.0.dev0', 'datasets:'],
      [googleDoc(), '0.3.0.dev0/google', 'entities:'],
    ] as const) {
      const loaded = loadModels(text);
      const [model] = loaded.models;
      expect([model.version, model.name, model.entities[0].fields[0].sql, model.metrics[0].sql])
          .toEqual([expectedVersion, 'retail', 'o_id', 'SUM(orders.amount)']);
      const {files} = serializeModelFiles(model);
      const written = files[0].content;
      expect(files).toHaveLength(1);
      expect(written).not.toContain('semantic_model:');
      for (const s of [`version: ${expectedVersion}`, expectedListKey, 'sql: o_id', 'nonportable_dialects:']) {
        expect(written).toContain(s);
      }
      expect(loadModels(written).models).toEqual(loaded.models);
    }
  });

  test('refuses a semantic_model wrapper in both 0.3.0 flavors', () => {
    for (const version of ['0.3.0.dev0', '0.3.0.dev0/google']) {
      expect(() => fromDocument({version, semantic_model: [{name: 'retail', datasets: []}]}))
          .toThrow(
              `Document is a '${version}' file with a 'semantic_model' list; ` +
              `such a file holds its model at the document root. Move the model's ` +
              `keys to the root in place of 'semantic_model'.`);
    }
  });

  test('refuses vanilla entities: with Google-flavor guidance instead of ontology error', () => {
    expect(() => fromDocument({
      version: '0.3.0.dev0', name: 'retail',
      entities: [{name: 'orders', source: BQ_TABLE, fields: []}],
    })).toThrow("'entities' is a '0.3.0.dev0/google' extension");
  });

  test('refuses an Apache Ossie 0.3.0 ontology document with no semantic model', async () => {
    const ontology = 'version: "0.3.0.dev0"\nname: sales_ontology\nclasses:\n  - name: Order\n';
    expect(() => loadModels(ontology)).toThrow('holds no Apache Ossie semantic model');
    const imp = await importSemanticModelYaml(ontology, {flavor: 'ossie', strict: true});
    expect(imp.ok).toBe(false);
    expect(imp.errors[0]).toContain('holds no Apache Ossie semantic model');
  });

  test('layout reads root model name for 0.3.0 files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-03-layout-'));
    try {
      const egDir = path.join(dir, 'EntryGroups', 'eg');
      fs.mkdirSync(egDir, {recursive: true});
      fs.writeFileSync(path.join(egDir, 'retail.yaml'), 'version: "0.3.0.dev0/google"\nname: retail_root\nentities: []\n');
      const layout = new SemanticModelLayout(dir, 'eg');
      await layout.init();
      expect(layout.declaredModelName('retail')).toBe('retail_root');
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });
});

describe('0.3.0 expressions (sql and nonportable_dialects)', () => {
  test('refuses bare string expression in both flavors and in profile files', () => {
    const bareMsg = "does not support the bare-string 'expression' shorthand";
    const field = [{name: 'orders', source: BQ_TABLE, fields: [{name: 'order_id', expression: 'o_id'}]}];
    for (const run of [
      () => loadModels(googleDoc({entities: field})),
      () => loadModels(vanillaDoc({datasets: field})),
      () => loadProfileFile(`name: prod\nentities:\n  - {name: orders, source: ${BQ_TABLE}, fields: [{name: order_id, expression: o_id}]}\n`, 'prod'),
    ]) {
      expect(run).toThrow(bareMsg);
    }
  });

  test('refuses empty {}, dialects: (any value), OSSIE_SQL_2026 in nonportable_dialects, and unknown/duplicate dialects', () => {
    const fieldWith = (expression: unknown) => googleDoc({
      entities: [{name: 'orders', source: BQ_TABLE, fields: [{name: 'order_id', expression}]}],
      metrics: [],
    });
    const cases: Array<[unknown, string|RegExp]> = [
      [{}, "must set 'sql', 'nonportable_dialects', or both"],
      [{dialects: [{dialect: 'BIGQUERY', expression: 'o_id'}]}, "'dialects' was renamed to 'nonportable_dialects' in 0.3.0"],
      [{dialects: 'bad'}, "'dialects' was renamed to 'nonportable_dialects' in 0.3.0"],
      [{dialects: null}, "'dialects' was renamed to 'nonportable_dialects' in 0.3.0"],
      [{nonportable_dialects: [{dialect: 'OSSIE_SQL_2026', expression: 'o_id'}]}, "'OSSIE_SQL_2026' is not allowed in 'nonportable_dialects'; write portable OSSIE_SQL_2026 text in the 'sql' key of 'expression' instead."],
      [{nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'o_id'}, {dialect: 'BIGQUERY', expression: 'o_id'}]}, "Duplicate dialect 'BIGQUERY'"],
      [{sql: ''}, 'is blank'],
      [{sql: '   '}, 'is blank'],
      [{sql: '-- comment only'}, 'is only a comment'],
    ];
    for (const [expr, expected] of cases) expect(() => loadModels(fieldWith(expr))).toThrow(expected);
    const oracle = () => loadModels(fieldWith({nonportable_dialects: [{dialect: 'ORACLE', expression: 'o_id'}]}));
    expect(oracle).toThrow(new RegExp(ALLOWED_DIALECTS_0_3.join('.*')));
    expect(oracle).not.toThrow(/OSSIE_SQL_2026/);
  });

  test('preserves subject prefix on datasets/metrics named dialects or sql without double prefixing', () => {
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
    const upper = loadModels(googleDoc({metrics: [{name: 'rev', expression: {sql: 'SUM("ORDERS".amount)'}}]}));
    expect(upper.models[0].metrics[0].entity).toBe('orders');
    expect(upper.warnings.some(w => w.includes('references no known entity'))).toBe(false);
    expect(upper.warnings.some(w => w.includes("metric 'rev': no 'BIGQUERY' or 'ANSI_SQL' dialect"))).toBe(true);
    const lower = loadModels(googleDoc({metrics: [{name: 'rev', expression: {sql: 'SUM("orders".amount)'}}]}));
    expect(lower.models[0].metrics[0].entity).toBeUndefined();
    expect(lower.warnings.some(w => w.includes('references no known entity'))).toBe(true);
    expect(metricTableEntities({name: 'rev', sql: 'SUM("ORDERS".amount)'}, ['orders'], undefined, undefined, '0.3.0.dev0/google')).toEqual(['orders']);
    expect(inferMetricEntities({name: 'rev', sql: 'SUM(Order.amount)'}, ['Order'], undefined, undefined, '0.3.0.dev0/google').warning).toContain('"ORDER".amount');
    expect(() => loadModels(googleDoc({metrics: [{name: 'blank', expression: {sql: '   '}}]}))).toThrow('is blank');
    expect(() => loadProfileFile(`name: prod\nentities:\n  - {name: orders, source: ${BQ_TABLE}, fields: [{name: f, expression: 42}]}\n`, 'prod'))
        .toThrow("must be a mapping with 'sql', 'nonportable_dialects', or both");
    expect(() => loadProfileFile(`name: prod\nentities:\n  - {name: orders, source: ${BQ_TABLE}, fields: [{name: f, expression: {}}]}\n`, 'prod'))
        .toThrow("must set 'sql', 'nonportable_dialects', or both");
  });

  test('applies 0.3.0 quoted matching across fields, metrics, pruning, profiles, and serialization fallback', () => {
    const model = loadModels(JSON.stringify({
      version: '0.3.0.dev0/google', name: 'retail',
      entities: [{
        name: 'Order', source: BQ_TABLE, primary_key: ['id'],
        fields: [
          {name: 'id', expression: {nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'o_id'}]}},
          {name: 'amount', expression: {sql: 'o_amt'}},
          {name: 'unbound_amt'},
          {name: 'tax_ok', expression: {sql: '"ORDER".amount * 0.1'}},
          {name: 'tax_bad', expression: {sql: '"Order".amount * 0.1'}},
          {name: 'cyc_a', expression: {sql: '"ORDER".cyc_b + 1'}},
          {name: 'cyc_b', expression: {sql: '"ORDER".cyc_a + 1'}},
        ],
      }],
      metrics: [
        {name: 'm_ok', entity: 'Order', expression: {sql: 'SUM("ORDER".amount)'}},
        {name: 'm_bq_any', expression: {nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'SUM(`ORDER`.amount)'}]}},
        {name: 'm_bad_anchor', entity: 'Order', expression: {sql: 'SUM("Order".nonexistent)'}},
        {name: 'm_bad_field', entity: 'Order', expression: {sql: 'SUM("ORDER"."amount")'}},
        {name: 'm_unbound', expression: {sql: 'SUM("ORDER".unbound_amt)'}},
      ],
    })).models[0];
    const probs = expressionProblems(model, 'retail.yaml').map(p => p.problem);
    expect(probs.some(p => p.includes('Order.tax_ok'))).toBe(false);
    expect(probs.some(p => p.includes('Order.tax_bad') && p.includes('"ORDER"'))).toBe(true);
    expect(probs.some(p => p.includes('m_ok'))).toBe(false);
    expect(probs.some(p => p.includes('m_bq_any'))).toBe(false);
    expect(probs.some(p => p.includes('m_bad_anchor') && p.includes('"ORDER"'))).toBe(true);
    expect(probs.some(p => p.includes('m_bad_field') && p.includes('"AMOUNT"'))).toBe(true);
    expect(selfReferences(model, undefined).some(c => c.cycle.includes('cyc_a'))).toBe(true);
    expect(columnBinding(model, 'Order', 'tax_ok')).toBeUndefined();
    expect(pruneUnavailable(model, 'default').report.droppedMetrics.map(d => d.name)).toContain('m_unbound');

    const prof = loadProfileFile(
        `name: prod\nentities:\n  - name: Order\n    source: ${BQ_TABLE}\n    primary_key: [id]\n` +
        `    fields_exclude: [amount]\n    fields: [{name: tax_ok, expression: {sql: '"ORDER".id * 2', nonportable_dialects: [{dialect: BIGQUERY, expression: 'o_id * 2'}]}}]\n`, 'prod');
    const pErrs = validateProfileCompleteness(model, prof);
    expect(pErrs.some(e => e.includes('tax_ok'))).toBe(false);
    expect(pErrs.some(e => e.includes("metric 'm_ok'") && e.includes('Order.amount'))).toBe(true);

    // In-memory 0.3.0 serialization fallback without dialects + unknown dialect warning.
    const mem = loadModels(googleDoc({metrics: []})).models[0];
    mem.entities[0].fields = [
      {name: 'a', expression: 'col_a', importedExpression: 'col_sf', importedDialect: 'SNOWFLAKE'},
      {name: 'b', expression: 'col_b', importedExpression: 'col_dup', importedDialect: 'BIGQUERY'},
      {name: 'c', importedExpression: 'col_no_d'},
      {name: 'd', dialects: [{dialect: 'OSSIE_SQL_2026', expression: 'x'}], sql: 'col_d'},
    ];
    const ser = serializeModelFiles(mem);
    expect(ser.files[0].content).toContain('dialect: SNOWFLAKE');
    expect(ser.warnings.some(w => w.includes('OSSIE_SQL_2026'))).toBe(true);
    expect(ser.warnings.some(w => w.includes('same dialect'))).toBe(true);
    expect(ser.warnings.some(w => w.includes('has no dialect'))).toBe(true);
  });

  test('refuses and skips a sql-only metric on a BigQuery graph deployment', () => {
    const {models} = loadModels(googleDoc({
      deployments: [{name: 'g', target: BQ_GRAPH}],
      metrics: [{name: 'rev', entity: 'orders', expression: {sql: 'SUM(orders.amount)'}}],
    }));
    expect(placementProblems(models[0], 'retail.yaml', new Set()).map(p => p.problem)).toContain(
        "metric 'rev' in model 'retail' (retail.yaml) targets a BigQuery graph with only a 'sql' " +
        "expression; supply a 'BIGQUERY' or 'ANSI_SQL' expression.");
    expect(generatePropertyGraph(models[0], {project: 'p', dataset: 'd', graphName: 'g'}).warnings).toContain(
        "metric 'rev' has no 'BIGQUERY' or 'ANSI_SQL' expression; skipped (nothing to emit as a MEASURE)");
  });

  test('sameBinding compares whole bindings including sql and dialects', () => {
    const bqA = [{dialect: 'BIGQUERY' as const, expression: 'a'}];
    const bqB = [{dialect: 'BIGQUERY' as const, expression: 'b'}];
    for (const [a, b, eq] of [
      [{sql: 'a'}, {sql: 'a'}, true],
      [{sql: 'a'}, {sql: 'b'}, false],
      [{sql: 'a'}, {dialects: bqA}, false],
      [{sql: 'a', dialects: bqA}, {sql: 'a', dialects: bqA}, true],
      [{sql: 'a', dialects: bqA}, {sql: 'a', dialects: bqB}, false],
    ] as const) {
      expect(sameBinding(a, b)).toBe(eq);
    }
  });
});

describe('0.3.0 first-party import and OWL import', () => {
  test('first-party import round-trips both flavors and supports --source-prefix', async () => {
    const bare = 'version: "0.3.0.dev0/google"\nname: retail\nentities:\n  - name: orders\n' +
        '    source: orders\n    primary_key: [order_id]\n' +
        '    fields: [{name: order_id, expression: {sql: o_id, nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}}]\n';
    const res = await importSemanticModelYaml(bare, {
      flavor: 'google', strict: true, sourcePrefix: 'bigquery.googleapis.com/projects/p/datasets/d',
    });
    expect(res.ok).toBe(true);
    expect(res.files[0].content).toContain(BQ_TABLE);
    expect(res.files[0].content).not.toContain('semantic_model:');
    expect(loadSemanticModels([{name: 'retail.yaml', text: res.files[0].content}]).error).toBeUndefined();

    for (const [text, expected] of [
      [googleDoc({entities: [{name: 'orders', source: BQ_TABLE, fields: [{name: 'order_id', expression: {dialects: [{dialect: 'bigquery', expression: 'o_id'}]}}]}], metrics: []}), "'dialects' was renamed to 'nonportable_dialects'"],
      [googleDoc({metrics: [{name: 'm', expression: 'COUNT(*)'}]}), "bare-string 'expression' shorthand"],
    ] as const) {
      const r = await importSemanticModelYaml(text, {flavor: 'google', strict: true});
      expect(r.ok).toBe(false);
      expect(r.errors[0]).toContain(expected);
    }
  });

  test('applyProfile names nonportable_dialects on inherited qualifier-only 0.3.0 field', () => {
    const bq = (expression: string) => ({nonportable_dialects: [{dialect: 'BIGQUERY', expression}]});
    const base = loadModels(googleDoc({
      entities: [
        {name: 'Base', source: BQ_TABLE, primary_key: ['id'], fields: [{name: 'id', expression: bq('id')}, {name: 'x', expression: bq('col_x')}]},
        {name: 'Child', extends: ['Base'], source: BQ_TABLE, primary_key: ['id'], fields: [{name: 'id', expression: bq('id')}]},
      ],
      metrics: [],
    })).models[0];
    const prof = loadProfileFile(
        `name: prod\nentities:\n  - {name: Base, source: ${BQ_TABLE}, primary_key: [id], fields: [{name: x, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "Base.Child."}]}}]}\n  - {name: Child, source: ${BQ_TABLE}, primary_key: [id]}\n`, 'prod');
    expect(() => applyProfile(base, prof)).toThrow("the BIGQUERY entry of 'nonportable_dialects' is only the qualifier 'Child.'");
  });

  test('refuses third-party, flavor change, and --transpile on 0.3.0 inputs', async () => {
    const rows: Array<[string, Parameters<typeof importSemanticModelYaml>[1], string]> = [
      [vanillaDoc(), {flavor: 'ossie', strict: false}, "kcmd import does not support third-party '0.3.0.dev0' files yet."],
      [vanillaDoc(), {flavor: 'google', strict: true}, "kcmd import cannot convert a '0.3.0.dev0' file to another flavor yet."],
      [googleDoc(), {flavor: 'google', strict: true, transpile: true}, "kcmd import does not support '--transpile' for '0.3.0.dev0/google' files yet."],
    ];
    for (const [text, opts, err] of rows) {
      expect((await importSemanticModelYaml(text, opts)).errors).toEqual([err]);
    }
  });

  test('owl import writes a 0.3.0 root model that loads back cleanly', () => {
    const ttl = fs.readFileSync(path.join(__dirname, 'fixtures', 'owl', 'sales.owl.ttl'), 'utf8');
    const {yaml} = convertOwlToOsi(ttl, 'sales');
    expect(yaml).toContain('version: 0.3.0.dev0/google');
    expect(yaml).not.toContain('semantic_model:');
    expect(loadModels(yaml, {bindingOptional: true}).models[0].version).toBe('0.3.0.dev0/google');
  });
});
