// Tests for the KC converter's read direction (modelsFromCatalogResources in
// src/libts/semantic/kc_converter.ts).
//
// The reader rebuilds each model from the second-generation types. A whole
// model's round trip through push and pull, and the warning about a model an
// older kcmd pushed, are covered in pull_kc.test.ts; action and constraint
// entries in actions.test.ts and constraints.test.ts. What pull cannot show,
// since it refuses an entry group holding more than one model, is how the
// reader groups the entries of several models.

import {describe, expect, test} from 'bun:test';

import {modelsFromCatalogResources} from '../../../src/libts/semantic/kc_converter';
import {generateCatalogResources} from '../../../src/libts/semantic/knowledge_catalog';
import {loadModels} from '../../../src/libts/semantic/loader';
import {loadProfileFile} from '../../../src/libts/semantic/resolve_profiles';
import {withOssie03} from '../ossie03';

const OPTS = {
  project: 'dest',
  location: 'us',
  entryGroup: 'eg',
};

describe('anchor / parent grouping', () => {
  test('two models keep their own children by parentEntry', () => {
    const [a, b] = ['a', 'b'].map(
        name => generateCatalogResources(
            {
              name,
              version: '0.2.0.dev0/google',
              entities: [
                {name: `e${name}`, dataSource: `p.d.${name}`, keys: [], fields: []}
              ],
              relationships: [],
              metrics: [],
            },
            OPTS));
    // A model takes its display name as its name, or else the last segment of
    // its entry ID.
    a.entries[0].entrySource!.displayName = 'Model A';
    const [anchor, entity] = b.entries;
    anchor.name = entity.parentEntry = anchor.name.replace(/b$/, 'team/b');
    delete anchor.entrySource!.displayName;
    const {models} = modelsFromCatalogResources([...a.entries, ...b.entries]);
    const byName = new Map(models.map(m => [m.name, m]));
    expect(byName.get('Model A')!.entities.map(e => e.name)).toEqual(['ea']);
    expect(byName.get('b')!.entities.map(e => e.name)).toEqual(['eb']);
  });

  test('0.3.0 entity-scoped metrics group by entryIdOf across project spellings, multi-anchor groups, metricsExclude, and 0.3.0 sql-expressions', () => {
    // Under flag-off (and on 0.2.0dev anchors even with flag-on), entity-parented
    // semantic-metric entries follow main: sole-anchor -> model.metrics, multi-anchor -> orphan warning.
    const [m1, m2] = ['a', 'b'].map(name => generateCatalogResources({
      name, version: '0.2.0.dev0/google',
      entities: [{name: `e${name}`, dataSource: `p.d.${name}`, keys: [], fields: []}],
      relationships: [], metrics: name === 'a' ? [{name: 'm', expression: 'COUNT(1)', entity: 'ea'}] : [],
    }, OPTS));
    const v02Metric = {...m1.entries.find(e => e.name.endsWith('/metrics/m'))!, parentEntry: m1.entries[1].name};
    const v02Base = m1.entries.filter(e => !e.name.endsWith('/metrics/m'));
    for (const flag of ['0', '1'] as const) {
      withOssie03(flag, () => {
        const sole = modelsFromCatalogResources([...v02Base, v02Metric]);
        expect([sole.warnings, sole.models[0].metrics.map(m => m.name), sole.models[0].entities[0].metrics])
            .toEqual([[], ['m'], undefined]);
        const multi02 = modelsFromCatalogResources([...v02Base, ...m2.entries, v02Metric]);
        expect(multi02.warnings).toEqual([`entry '${v02Metric.name}' has no resolvable parent semantic-model; omitted`]);
      });
    }

    withOssie03('1', () => {
      const TBL = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
      const modelA = loadModels(`version: "0.3.0.dev0/google"\nname: retail\nentities:\n  - {name: base, abstract: true, fields: [{name: code}]}\n  - name: orders\n    extends: [base]\n    source: ${TBL('orders')}\n    primary_key: [id]\n    fields:\n      - {name: id, expression: {sql: o_id, nonportable_dialects: [{dialect: BIGQUERY, expression: o_id_bq}]}}\n      - {name: code, expression: {sql: o_code, nonportable_dialects: [{dialect: BIGQUERY, expression: o_code_bq}]}}\n    metrics:\n      - {name: z_metric, expression: {sql: "COUNT(id)"}}\n      - {name: a_metric, expression: {sql: "SUM(id)", nonportable_dialects: [{dialect: BIGQUERY, expression: "SUM(o_id_bq)"}]}}\nmetrics:\n  - {name: z_model, expression: {sql: "COUNT(orders.id)", nonportable_dialects: [{dialect: BIGQUERY, expression: "COUNT(orders.id)"}]}}\n`).models[0];
      const pOrd = `entities: [{name: orders, source: ${TBL('orders_p')}, fields: [{name: id, expression: {sql: p_id, nonportable_dialects: [{dialect: BIGQUERY, expression: p_id}]}}, {name: code, expression: {sql: p_code, nonportable_dialects: [{dialect: BIGQUERY, expression: p_code}]}}]}]`;
      modelA.profiles = [
        loadProfileFile(`name: excl_entity\n${pOrd}\nmetrics_exclude: [orders.a_metric]\n`, 'excl_entity'),
        loadProfileFile(`name: excl_model_only\n${pOrd}\nmetrics_exclude: [z_model]\n`, 'excl_model_only'),
        loadProfileFile(`name: excl_mixed\n${pOrd}\nmetrics_exclude: [z_model, orders.a_metric]\n`, 'excl_mixed'),
        loadProfileFile(`name: excl_all\n${pOrd}\nmetrics_exclude: "*"\n`, 'excl_all'),
      ];
      const modelB = loadModels(`version: "0.3.0.dev0/google"\nname: other\nentities:\n  - {name: items, source: ${TBL('items')}, primary_key: [id], fields: [{name: id, expression: {sql: i_id, nonportable_dialects: [{dialect: BIGQUERY, expression: i_id}]}}], metrics: [{name: item_cnt, expression: {sql: "COUNT(id)"}}]}\n`).models[0];
      const a = generateCatalogResources(modelA, {...OPTS, overviews: new Map([['retail/entities/orders/metrics/a_metric', {content: 'A metric.\n'}]])});
      const b = generateCatalogResources(modelB, OPTS);
      const aMetric = a.entries.find(e => e.name.endsWith('/orders/metrics/a_metric'))!;
      aMetric.parentEntry = aMetric.parentEntry!.replace('projects/dest/', 'projects/123456/');

      const single = modelsFromCatalogResources(a.entries);
      expect([single.warnings, single.overviews?.get('retail/entities/orders/metrics/a_metric')])
          .toEqual([[], {content: 'A metric.\n'}]);
      const [r] = single.models;
      const orders = r.entities.find(e => e.name === 'orders')!;
      expect(r.metrics.map(m => m.name)).toEqual(['z_model']);
      expect(orders.metrics?.map(m => ({name: m.name, entity: m.entity, authoredEntity: m.authoredEntity, sql: m.sql, dialects: m.dialects}))).toEqual([
        {name: 'a_metric', entity: 'orders', authoredEntity: undefined, sql: 'SUM(id)', dialects: [{dialect: 'BIGQUERY', expression: 'SUM(o_id_bq)'}]},
        {name: 'z_metric', entity: 'orders', authoredEntity: undefined, sql: 'COUNT(id)', dialects: undefined},
      ]);
      expect(orders.fields).toMatchObject([
        {name: 'id', sql: 'o_id', dialects: [{dialect: 'BIGQUERY', expression: 'o_id_bq'}], expression: 'o_id_bq'},
        {name: 'code', sql: 'o_code', dialects: [{dialect: 'BIGQUERY', expression: 'o_code_bq'}], expression: 'o_code_bq'},
      ]);
      expect(r.profiles?.map(p => [p.name, p.metricsExclude])).toEqual([
        ['excl_entity', ['orders.a_metric']], ['excl_model_only', ['z_model']],
        ['excl_mixed', ['orders.a_metric', 'z_model']], ['excl_all', '*'],
      ]);

      const orphan = {...aMetric, name: aMetric.name.replace('a_metric', 'lost'), parentEntry: 'projects/dest/locations/us/entryGroups/eg/entries/missing/entities/none'};
      const multi = modelsFromCatalogResources([...a.entries, ...b.entries, orphan]);
      expect(multi.warnings).toEqual([`entry '${orphan.name}' has no resolvable parent semantic-model; omitted`]);
      const byName = new Map(multi.models.map(m => [m.name, m]));
      expect([byName.get('retail')!.entities.find(e => e.name === 'orders')!.metrics?.map(m => m.name), byName.get('other')!.entities[0].metrics?.map(m => m.name)])
          .toEqual([['a_metric', 'z_metric'], ['item_cnt']]);
    });
  });

  test('round-trips entities_exclude from semantic-entity.excludedInProfiles sorted by entity name without inferring from absent profiles[] or collapsing to "*"', () => {
    withOssie03('1', () => {
      const TBL = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
      const model = loadModels(`version: "0.3.0.dev0/google"
name: retail
entities:
  - {name: zeta, source: ${TBL('zeta')}, primary_key: [id], fields: [{name: id, expression: {sql: id}}]}
  - {name: orders, source: ${TBL('orders')}, primary_key: [id], fields: [{name: id, expression: {sql: id}}]}
  - {name: alpha, source: ${TBL('alpha')}, primary_key: [id], fields: [{name: id, expression: {sql: id}}]}
`).models[0];
      model.profiles = [
        loadProfileFile(
            `name: spanner_ops\nentities:\n  - {name: orders, source: ${TBL('orders_sp')}, fields: [{name: id, expression: {sql: id}}]}\nentities_exclude: [zeta, alpha]\n`,
            'spanner_ops'),
        loadProfileFile(
            `name: bq_full\nentities:\n  - {name: orders, source: ${TBL('orders_bq')}, fields: [{name: id, expression: {sql: id}}]}\n  - {name: alpha, source: ${TBL('alpha_bq')}, fields: [{name: id, expression: {sql: id}}]}\n  - {name: zeta, source: ${TBL('zeta_bq')}, fields: [{name: id, expression: {sql: id}}]}\n`,
            'bq_full'),
      ];
      const {entries} = generateCatalogResources(model, OPTS);
      const [pulled] = modelsFromCatalogResources(entries).models;
      expect(pulled.profiles?.map(p => [p.name, p.entitiesExclude])).toEqual([
        ['spanner_ops', ['alpha', 'zeta']],
        ['bq_full', undefined],
      ]);

      // Corrupt/partial write: dropping alpha's profiles[] record for bq_full
      // without setting excludedInProfiles must NOT fabricate entities_exclude.
      const aspectKey = 'dataplex-types.global.semantic-entity';
      const mutated = structuredClone(entries);
      const alphaEntry = mutated.find(e => e.name.endsWith('/entities/alpha'))!;
      alphaEntry.aspects![aspectKey].data!.profiles = [];
      // Duplicate + unknown profile names in excludedInProfiles deduplicate and
      // ignore undeclared profiles; excluding every entity never collapses to '*'.
      alphaEntry.aspects![aspectKey].data!.excludedInProfiles = ['spanner_ops', 'spanner_ops', 'ghost'];
      const ordersEntry = mutated.find(e => e.name.endsWith('/entities/orders'))!;
      ordersEntry.aspects![aspectKey].data!.excludedInProfiles = ['spanner_ops'];
      const [pulledMutated] = modelsFromCatalogResources(mutated).models;
      expect(pulledMutated.profiles?.map(p => [p.name, p.entitiesExclude])).toEqual([
        ['spanner_ops', ['alpha', 'orders', 'zeta']],
        ['bq_full', undefined],
      ]);
    });

    // Vanilla 0.3.0 GOOGLE-block profiles round-trip entities_exclude too.
    withOssie03('1', () => {
      const TBL = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
      const vanilla = loadModels(`version: "0.3.0.dev0"
name: retail
datasets:
  - {name: orders, source: ${TBL('orders')}, primary_key: [id], fields: [{name: id, expression: {sql: id}}]}
  - {name: fulfillments, source: ${TBL('fulfillments')}, primary_key: [id], fields: [{name: id, expression: {sql: id}}]}
nonportable_extensions:
  - vendor_name: GOOGLE
    data:
      profiles:
        - name: ops
          entities:
            - {name: orders, source: ${TBL('orders_ops')}, fields: [{name: id, expression: {sql: id}}]}
          entities_exclude: [fulfillments]
`).models[0];
      const {entries} = generateCatalogResources(vanilla, OPTS);
      const [pulled] = modelsFromCatalogResources(entries).models;
      expect(pulled.profiles).toEqual([{
        name: 'ops',
        entities: [{name: 'orders', source: TBL('orders_ops'), fields: [{name: 'id', sql: 'id', stringForm: false}]}],
        entitiesExclude: ['fulfillments'],
        relationships: [],
      }]);
    });
  });
});
