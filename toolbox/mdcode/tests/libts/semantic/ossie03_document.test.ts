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
import {placementProblems} from '../../../src/libts/semantic/expression_checks';
import {importSemanticModelYaml} from '../../../src/libts/semantic/import_model';
import {ALLOWED_DIALECTS_0_3, sameBinding} from '../../../src/libts/semantic/ir';
import {fromDocument, inferMetricEntities, loadModels, loadSemanticModels, metricTableEntities} from '../../../src/libts/semantic/loader';
import {serializeModelFiles} from '../../../src/libts/semantic/osi_converter';
import {applyProfile, loadProfileFile} from '../../../src/libts/semantic/resolve_profiles';
import {loadSqlEngine} from '../../../src/libts/semantic/sql_parser';
import {pinOssie03} from '../ossie03';

pinOssie03('1');
beforeAll(loadSqlEngine);

const BQ_TABLE = 'bigquery.googleapis.com/projects/p/datasets/d/tables/orders';
const BQ_GRAPH = 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';

const vanillaDoc = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  version: '0.3.0.dev0',
  name: 'retail',
  datasets: [{
    name: 'orders', source: BQ_TABLE, primary_key: ['order_id'],
    fields: [
      {name: 'order_id', expression: {sql: 'o_id'}},
      {name: 'amount', expression: {sql: 'o_amount', nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'o_amount'}]}},
    ],
  }],
  metrics: [{name: 'total_amount', expression: {sql: 'SUM(orders.amount)'}}],
  ...overrides,
});

const googleDoc = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  version: '0.3.0.dev0/google',
  name: 'retail',
  entities: [{
    name: 'orders', source: BQ_TABLE, primary_key: ['order_id'],
    fields: [
      {name: 'order_id', expression: {sql: 'o_id'}},
      {name: 'amount', expression: {nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'o_amount'}]}},
    ],
  }],
  metrics: [{
    name: 'total_amount', entity: 'orders',
    expression: {sql: 'SUM(orders.amount)', nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'SUM(orders.amount)'}]},
  }],
  ...overrides,
});

describe('0.3.0 document shape', () => {
  test('loads and round-trips root documents in both flavors', () => {
    for (const [text, expectedVersion, expectedListKey] of [
      [vanillaDoc(), '0.3.0.dev0', 'datasets:'],
      [googleDoc(), '0.3.0.dev0/google', 'entities:'],
    ] as const) {
      const loaded = loadModels(text);
      expect(loaded.models).toHaveLength(1);
      const [model] = loaded.models;
      expect(model.version).toBe(expectedVersion);
      expect(model.name).toBe('retail');
      expect(model.entities[0].fields[0].sql).toBe('o_id');
      expect(model.metrics[0].sql).toBe('SUM(orders.amount)');

      const {files} = serializeModelFiles(model);
      expect(files).toHaveLength(1);
      const written = files[0].content;
      expect(written).not.toContain('semantic_model:');
      expect(written).toContain(`version: ${expectedVersion}`);
      expect(written).toContain(expectedListKey);
      expect(written).toContain('sql: o_id');
      expect(written).toContain('nonportable_dialects:');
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
    expect(() => loadModels(googleDoc({
      entities: [{name: 'orders', source: BQ_TABLE, fields: [{name: 'order_id', expression: 'o_id'}]}],
    }))).toThrow(bareMsg);
    expect(() => loadModels(vanillaDoc({
      datasets: [{name: 'orders', source: BQ_TABLE, fields: [{name: 'order_id', expression: 'o_id'}]}],
    }))).toThrow(bareMsg);
    expect(() => loadProfileFile(
        `name: prod\nentities:\n  - name: orders\n    source: ${BQ_TABLE}\n    fields: [{name: order_id, expression: o_id}]\n`,
        'prod')).toThrow(bareMsg);
  });

  test('refuses empty {}, dialects: (any value), OSSIE_SQL_2026 in nonportable_dialects, and unknown/duplicate dialects', () => {
    const fieldWith = (expression: unknown) => googleDoc({
      entities: [{name: 'orders', source: BQ_TABLE, fields: [{name: 'order_id', expression}]}],
      metrics: [],
    });

    expect(() => loadModels(fieldWith({}))).toThrow("must set 'sql', 'nonportable_dialects', or both");
    for (const val of [[{dialect: 'BIGQUERY', expression: 'o_id'}], 'bad', null]) {
      expect(() => loadModels(fieldWith({dialects: val}))).toThrow("'dialects' was renamed to 'nonportable_dialects' in 0.3.0");
    }
    expect(() => loadModels(fieldWith({nonportable_dialects: [{dialect: 'OSSIE_SQL_2026', expression: 'o_id'}]})))
        .toThrow("'OSSIE_SQL_2026' is not allowed in 'nonportable_dialects'; write portable OSSIE_SQL_2026 text in the 'sql' key of 'expression' instead.");
    const oracle = () => loadModels(fieldWith({nonportable_dialects: [{dialect: 'ORACLE', expression: 'o_id'}]}));
    expect(oracle).toThrow(new RegExp(ALLOWED_DIALECTS_0_3.join('.*')));
    expect(oracle).not.toThrow(/OSSIE_SQL_2026/);
    expect(() => loadModels(fieldWith({
      nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'o_id'}, {dialect: 'BIGQUERY', expression: 'o_id'}],
    }))).toThrow("Duplicate dialect 'BIGQUERY'");
    for (const blank of ['', '   ', '-- comment only']) {
      expect(() => loadModels(fieldWith({sql: blank}))).toThrow();
    }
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

  test('infers metric entity from sql with upper-case quoted matching and gives upper-case advice', () => {
    const upper = loadModels(googleDoc({metrics: [{name: 'rev', expression: {sql: 'SUM("ORDERS".amount)'}}]}));
    expect(upper.models[0].metrics[0].entity).toBe('orders');
    expect(upper.warnings.some(w => w.includes('references no known entity'))).toBe(false);
    expect(upper.warnings.some(w => w.includes("metric 'rev': no 'BIGQUERY' or 'ANSI_SQL' dialect"))).toBe(true);

    const lower = loadModels(googleDoc({metrics: [{name: 'rev', expression: {sql: 'SUM("orders".amount)'}}]}));
    expect(lower.models[0].metrics[0].entity).toBeUndefined();
    expect(lower.warnings.some(w => w.includes('references no known entity'))).toBe(true);

    expect(metricTableEntities(
        {name: 'rev', sql: 'SUM("ORDERS".amount)'}, ['orders'], undefined, undefined, '0.3.0.dev0/google'))
        .toEqual(['orders']);
    expect(inferMetricEntities(
        {name: 'rev', sql: 'SUM(Order.amount)'}, ['Order'], undefined, undefined, '0.3.0.dev0/google').warning)
        .toContain('"ORDER".amount');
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
    expect(sameBinding({sql: 'a'}, {sql: 'a'})).toBe(true);
    expect(sameBinding({sql: 'a'}, {sql: 'b'})).toBe(false);
    expect(sameBinding({sql: 'a'}, {dialects: [{dialect: 'BIGQUERY', expression: 'a'}]})).toBe(false);
    expect(sameBinding(
        {sql: 'a', dialects: [{dialect: 'BIGQUERY', expression: 'a'}]},
        {sql: 'a', dialects: [{dialect: 'BIGQUERY', expression: 'a'}]})).toBe(true);
    expect(sameBinding(
        {sql: 'a', dialects: [{dialect: 'BIGQUERY', expression: 'a'}]},
        {sql: 'a', dialects: [{dialect: 'BIGQUERY', expression: 'b'}]})).toBe(false);
  });
});

describe('0.3.0 first-party import and OWL import', () => {
  test('first-party import round-trips both flavors and supports --source-prefix', async () => {
    const bare = 'version: "0.3.0.dev0/google"\nname: retail\nentities:\n  - name: orders\n' +
        '    source: orders\n    primary_key: [order_id]\n    fields: [{name: order_id, expression: {sql: o_id}}]\n';
    const res = await importSemanticModelYaml(bare, {
      flavor: 'google', strict: true, sourcePrefix: 'bigquery.googleapis.com/projects/p/datasets/d',
    });
    expect(res.ok).toBe(true);
    expect(res.files[0].content).toContain(BQ_TABLE);
    expect(res.files[0].content).not.toContain('semantic_model:');
    expect(res.warnings.filter(w => w.includes('orders.order_id'))).toHaveLength(1);
    expect(loadSemanticModels([{name: 'retail.yaml', text: res.files[0].content}]).error).toBeUndefined();

    // 0.3.0 import refuses legacy dialects: with the rename message and bare-string metric with bare-string message.
    const oldDialects = await importSemanticModelYaml(googleDoc({
      entities: [{name: 'orders', source: BQ_TABLE, fields: [{name: 'order_id', expression: {dialects: [{dialect: 'bigquery', expression: 'o_id'}]}}]}],
      metrics: [],
    }), {flavor: 'google', strict: true});
    expect(oldDialects.ok).toBe(false);
    expect(oldDialects.errors[0]).toContain("'dialects' was renamed to 'nonportable_dialects'");
    const bareMetric = await importSemanticModelYaml(googleDoc({
      metrics: [{name: 'm', expression: 'COUNT(*)'}],
    }), {flavor: 'google', strict: true});
    expect(bareMetric.ok).toBe(false);
    expect(bareMetric.errors[0]).toContain("bare-string 'expression' shorthand");
  });

  test('applyProfile names nonportable_dialects on inherited qualifier-only 0.3.0 field', () => {
    const base = loadModels(googleDoc({
      entities: [
        {name: 'Base', source: BQ_TABLE, primary_key: ['id'], fields: [
          {name: 'id', expression: {nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'id'}]}},
          {name: 'x', expression: {nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'col_x'}]}},
        ]},
        {name: 'Child', extends: ['Base'], source: BQ_TABLE, primary_key: ['id'], fields: [
          {name: 'id', expression: {nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'id'}]}},
        ]},
      ],
      metrics: [],
    })).models[0];
    const prof = loadProfileFile(
        `name: prod\nentities:\n  - {name: Base, source: ${BQ_TABLE}, primary_key: [id], fields: [{name: x, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "Base.Child."}]}}]}\n  - {name: Child, source: ${BQ_TABLE}, primary_key: [id]}\n`,
        'prod');
    expect(() => applyProfile(base, prof)).toThrow("the BIGQUERY entry of 'nonportable_dialects' is only the qualifier 'Child.'");
  });

  test('refuses third-party, flavor change, and --transpile on 0.3.0 inputs', async () => {
    expect((await importSemanticModelYaml(vanillaDoc(), {flavor: 'ossie', strict: false})).errors)
        .toEqual(["kcmd import does not support third-party '0.3.0.dev0' files yet."]);
    expect((await importSemanticModelYaml(vanillaDoc(), {flavor: 'google', strict: true})).errors)
        .toEqual(["kcmd import cannot convert a '0.3.0.dev0' file to another flavor yet."]);
    expect((await importSemanticModelYaml(googleDoc(), {flavor: 'google', strict: true, transpile: true})).errors)
        .toEqual(["kcmd import does not support '--transpile' for '0.3.0.dev0/google' files yet."]);
  });

  test('owl import writes a 0.3.0 root model that loads back cleanly', () => {
    const ttl = fs.readFileSync(path.join(__dirname, 'fixtures', 'owl', 'sales.owl.ttl'), 'utf8');
    const {yaml} = convertOwlToOsi(ttl, 'sales');
    expect(yaml).toContain('version: 0.3.0.dev0/google');
    expect(yaml).not.toContain('semantic_model:');
    expect(loadModels(yaml, {bindingOptional: true}).models[0].version).toBe('0.3.0.dev0/google');
  });
});
