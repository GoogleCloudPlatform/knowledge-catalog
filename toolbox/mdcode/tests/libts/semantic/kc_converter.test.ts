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

import {modelsFromCatalogResources, needsStoredCardinalityCheck} from '../../../src/libts/semantic/kc_converter';
import {generateCatalogResources, unstorable03Error} from '../../../src/libts/semantic/knowledge_catalog';
import {loadModels} from '../../../src/libts/semantic/loader';
import {loadProfileFile} from '../../../src/libts/semantic/resolve_profiles';
import {pinOssie03, withOssie03, withOssie03KcMetadata} from '../ossie03';

pinOssie03('1');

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
              version: '0.3.0.dev0/google',
              entities: [{
                name: `e${name}`,
                authoredSource:
                    `bigquery.googleapis.com/projects/p/datasets/d/tables/${name}`,
                dataSource: `p.d.${name}`,
                keys: [],
                fields: [],
              }],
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
    // 0.2.0.dev0 anchor branch (kc_converter.ts:141-166, 186-194): under both
    // KCMD_OSSIE_0_3=0 and KCMD_OSSIE_0_3=1, entity-parented semantic-metric
    // entries on a 0.2.0.dev0 anchor fall back to sole-anchor model.metrics or
    // emit an orphan warning when multiple anchors are present.
    const [m1, m2] = ['a', 'b'].map(name => generateCatalogResources({
      name, version: '0.2.0.dev0/google',
      entities: [{name: `e${name}`, dataSource: `p.d.${name}`, keys: [], fields: []}],
      relationships: [], metrics: name === 'a' ? [{name: 'm', expression: 'COUNT(1)', entity: 'ea'}] : [],
    }, OPTS));
    const v02Metric = {...m1.entries.find(e => e.name.endsWith('/metrics/m'))!, parentEntry: m1.entries[1].name};
    const v02Base = m1.entries.filter(e => !e.name.endsWith('/metrics/m'));
    const check02Anchor = () => {
      const sole = modelsFromCatalogResources([...v02Base, v02Metric]);
      expect([sole.warnings, sole.models[0].metrics.map(m => m.name), sole.models[0].entities[0].metrics])
          .toEqual([[], ['m'], undefined]);
      const multi02 = modelsFromCatalogResources([...v02Base, ...m2.entries, v02Metric]);
      expect(multi02.warnings).toEqual([`entry '${v02Metric.name}' has no resolvable parent semantic-model; omitted`]);
    };
    withOssie03('0', check02Anchor);
    check02Anchor();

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

  test('0.3.0 reader gates stored cardinality and semantic-extended-metadata behind KCMD_OSSIE_0_3_KC_METADATA and ignores them on 0.2.0dev models', () => {
    const TBL = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
    const model = loadModels(`version: "0.3.0.dev0/google"
name: retail
entities:
  - name: orders
    source: ${TBL('orders')}
    primary_key: [id]
    fields:
      - {name: id, expression: {sql: o_id}}
      - {name: amount, display_name: Amount, extended_metadata: {default_aggregation: sum, default_time_granularity: day, group_labels: [Rev], hidden: false}, expression: {sql: o_amt}}
    metrics:
      - {name: rev, display_name: Rev, extended_metadata: {desired_direction: higher_is_better, group_labels: [KPI], hidden: true}, expression: {sql: "SUM(amount)"}}
      - {name: bad_m, expression: {sql: "COUNT(id)"}}
metrics:
  - {name: total_rev, display_name: Total Rev, extended_metadata: {desired_direction: higher_is_better}, expression: {sql: "SUM(orders.amount)"}}
relationships:
  - {name: self_rel, from: orders, to: orders, from_columns: [id], to_columns: [id], cardinality: OneToOne}
`).models[0];
    const {entries} = withOssie03KcMetadata('1', () => generateCatalogResources(model, OPTS));
    const ordersEntry = entries.find(e => e.name.endsWith('/entities/orders'))!;
    ordersEntry.aspects!['dataplex-types.global.semantic-extended-metadata@Schema.amount'].data = {
      displayName: 'Amount',
      extendedMetadata: {
        hidden: false,
        group_labels: ['Rev'],
        desired_direction: 'higher_is_better',
        unknown_key: 1,
        default_time_granularity: 'day',
        default_aggregation: 'sum',
      },
    };
    // Invalid types/enums and empty displayName on a field are all ignored.
    ordersEntry.aspects!['dataplex-types.global.semantic-extended-metadata@Schema.id'] = {
      aspectType: 'projects/dataplex-types/locations/global/aspectTypes/semantic-extended-metadata',
      data: {
        displayName: '',
        extendedMetadata: {
          group_labels: ['ok', 1],
          hidden: 'true',
          default_aggregation: 'bad',
          default_time_granularity: 'bad',
        },
      },
    };
    const metricEntry = entries.find(e => e.name.endsWith('/orders/metrics/rev'))!;
    metricEntry.aspects!['dataplex-types.global.semantic-extended-metadata'].data = {
      displayName: 'Rev',
      extendedMetadata: {
        hidden: true,
        group_labels: ['KPI'],
        default_aggregation: 'sum',
        desired_direction: 'higher_is_better',
      },
    };
    // Non-string displayName, non-array group_labels, invalid enum, and
    // field-only default_time_granularity on a metric are ignored.
    const badMetricEntry = entries.find(e => e.name.endsWith('/orders/metrics/bad_m'))!;
    badMetricEntry.aspects!['dataplex-types.global.semantic-extended-metadata'] = {
      aspectType: 'projects/dataplex-types/locations/global/aspectTypes/semantic-extended-metadata',
      data: {
        displayName: 42 as any,
        extendedMetadata: {
          group_labels: 'Revenue',
          default_time_granularity: 'day',
          desired_direction: 'bad',
        },
      },
    };
    const relEntry = entries.find(e => e.name.endsWith('/relationships/self_rel'))!;
    relEntry.aspects!['dataplex-types.global.semantic-relationship'].data!.cardinality = 'toString';

    withOssie03KcMetadata('1', () => {
      const [rebuilt] = modelsFromCatalogResources(entries).models;
      expect(rebuilt.entities[0].fields[0].displayName).toBeUndefined();
      expect(rebuilt.entities[0].fields[0].extendedMetadata).toBeUndefined();
      const amt = rebuilt.entities[0].fields.find(f => f.name === 'amount')!;
      expect(amt.displayName).toBe('Amount');
      expect(Object.keys(amt.extendedMetadata!)).toEqual([
        'defaultAggregation', 'defaultTimeGranularity', 'groupLabels', 'hidden',
      ]);
      expect(amt.extendedMetadata).toEqual({
        defaultAggregation: 'sum', defaultTimeGranularity: 'day', groupLabels: ['Rev'], hidden: false,
      });
      const rev = rebuilt.entities[0].metrics!.find(m => m.name === 'rev')!;
      expect(rev.displayName).toBe('Rev');
      expect(Object.keys(rev.extendedMetadata!)).toEqual(['desiredDirection', 'groupLabels', 'hidden']);
      const totalRev = rebuilt.metrics.find(m => m.name === 'total_rev')!;
      expect(totalRev.displayName).toBe('Total Rev');
      expect(totalRev.extendedMetadata).toEqual({desiredDirection: 'higher_is_better'});
      const badM = rebuilt.entities[0].metrics!.find(m => m.name === 'bad_m')!;
      expect(badM.displayName).toBeUndefined();
      expect(badM.extendedMetadata).toBeUndefined();
      expect(rebuilt.relationships[0].cardinality).toBeUndefined();
    });

    // Flag off (unset and '0'): clean 0.3.0 entries (and unknown cardinality)
    // succeed, stored recognized cardinality throws, and any
    // semantic-extended-metadata aspect is ignored (kc_read.ts also omits it
    // from lookup aspect lists while off).
    const cleanEntries = withOssie03KcMetadata('0', () => generateCatalogResources(model, OPTS).entries);
    const entriesWithoutCard = structuredClone(entries);
    delete entriesWithoutCard.find(e => e.name.endsWith('/relationships/self_rel'))!
        .aspects!['dataplex-types.global.semantic-relationship'].data!.cardinality;
    for (const flag of [undefined, '0'] as const) {
      withOssie03KcMetadata(flag, () => {
        const cleanWithUnknown = structuredClone(cleanEntries);
        cleanWithUnknown.find(e => e.name.endsWith('/relationships/self_rel'))!
            .aspects!['dataplex-types.global.semantic-relationship'].data!.cardinality = 'CARDINALITY_UNSPECIFIED';
        expect(modelsFromCatalogResources(cleanWithUnknown).models[0].relationships[0].cardinality).toBeUndefined();

        const withCard = structuredClone(cleanEntries);
        withCard.find(e => e.name.endsWith('/relationships/self_rel'))!
            .aspects!['dataplex-types.global.semantic-relationship'].data!.cardinality = 'ONE_TO_ONE';
        expect(() => modelsFromCatalogResources(withCard)).toThrow(
            "relationship 'self_rel': stored 'cardinality' (ONE_TO_ONE) is not supported by this kcmd yet");

        const [rebuiltOff] = modelsFromCatalogResources(entriesWithoutCard).models;
        const amtOff = rebuiltOff.entities[0].fields.find(f => f.name === 'amount')!;
        expect(amtOff.displayName).toBeUndefined();
        expect(amtOff.extendedMetadata).toBeUndefined();
        const revOff = rebuiltOff.entities[0].metrics!.find(m => m.name === 'rev')!;
        expect(revOff.displayName).toBeUndefined();
        expect(revOff.extendedMetadata).toBeUndefined();
        const totalRevOff = rebuiltOff.metrics.find(m => m.name === 'total_rev')!;
        expect(totalRevOff.displayName).toBeUndefined();
        expect(totalRevOff.extendedMetadata).toBeUndefined();
      });
    }

    // With KCMD_OSSIE_0_3=0 and KCMD_OSSIE_0_3_KC_METADATA=1, kcMetadataEnabled()
    // is false, so library emit, refusal, preflight, and read stay off too.
    withOssie03('0', () => withOssie03KcMetadata('1', () => {
      const emitted01 = generateCatalogResources(model, OPTS).entries;
      const rel01 = emitted01.find(e => e.name.endsWith('/relationships/self_rel'))!;
      expect(rel01.aspects!['dataplex-types.global.semantic-relationship'].data!.cardinality)
          .toBeUndefined();
      const ent01 = emitted01.find(e => e.name.endsWith('/entities/orders'))!;
      expect(Object.keys(ent01.aspects!).some(k => k.includes('semantic-extended-metadata')))
          .toBe(false);
      expect(unstorable03Error(model)).toContain('cardinality');
      const anchor03 = entries.find(e => e.name.endsWith('/entries/retail'))!;
      expect(needsStoredCardinalityCheck(anchor03)).toBe(true);
      const withCard = structuredClone(cleanEntries);
      withCard.find(e => e.name.endsWith('/relationships/self_rel'))!
          .aspects!['dataplex-types.global.semantic-relationship'].data!.cardinality = 'ONE_TO_ONE';
      expect(() => modelsFromCatalogResources(withCard)).toThrow(
          "relationship 'self_rel': stored 'cardinality' (ONE_TO_ONE) is not supported by this kcmd yet");
      const [rebuilt01] = modelsFromCatalogResources(entriesWithoutCard).models;
      expect(rebuilt01.entities[0].fields.find(f => f.name === 'amount')!.displayName)
          .toBeUndefined();
      expect(rebuilt01.metrics.find(m => m.name === 'total_rev')!.displayName)
          .toBeUndefined();
    }));

    // 0.2.0.dev0 anchor branch (kc_converter.ts:531-537, 606): ignores stored
    // cardinality and semantic-extended-metadata regardless of flag.
    const v02Entries = withOssie03('0', () => {
      const v02Model = loadModels(`version: "0.2.0.dev0/google"
semantic_model:
  - name: retail_v02
    entities:
      - name: orders
        source: ${TBL('orders')}
        primary_key: [id]
        fields:
          - {name: id, expression: o_id}
          - {name: amount, expression: o_amt}
      - name: customers
        source: ${TBL('customers')}
        primary_key: [id]
        fields:
          - {name: id, expression: id}
    metrics:
      - {name: total_rev, expression: "SUM(orders.amount)"}
    relationships:
      - {name: o2c, from: orders, to: customers, from_columns: [id], to_columns: [id]}
`).models[0];
      return generateCatalogResources(v02Model, OPTS).entries;
    });
    v02Entries.find(e => e.name.endsWith('/relationships/o2c'))!
        .aspects!['dataplex-types.global.semantic-relationship'].data!.cardinality = 'ONE_TO_MANY';
    v02Entries.find(e => e.name.endsWith('/entities/orders'))!
        .aspects!['dataplex-types.global.semantic-extended-metadata@Schema.amount'] = {
          aspectType: 'projects/dataplex-types/locations/global/aspectTypes/semantic-extended-metadata',
          data: {
            displayName: 'Amount',
            extendedMetadata: {default_aggregation: 'sum', hidden: false},
          },
        };
    v02Entries.find(e => e.name.endsWith('/metrics/total_rev'))!
        .aspects!['dataplex-types.global.semantic-extended-metadata'] = {
          aspectType: 'projects/dataplex-types/locations/global/aspectTypes/semantic-extended-metadata',
          data: {
            displayName: 'Total Rev',
            extendedMetadata: {desired_direction: 'higher_is_better'},
          },
        };
    for (const flag of [undefined, '0', '1'] as const) {
      withOssie03KcMetadata(flag, () => {
        const res02 = modelsFromCatalogResources(v02Entries);
        expect(res02.warnings).toEqual([]);
        const [rebuilt02] = res02.models;
        expect(rebuilt02.relationships[0].cardinality).toBeUndefined();
        const amt02 = rebuilt02.entities.find(e => e.name === 'orders')!
            .fields.find(f => f.name === 'amount')!;
        expect(amt02.displayName).toBeUndefined();
        expect(amt02.extendedMetadata).toBeUndefined();
        const totalRev02 = rebuilt02.metrics.find(m => m.name === 'total_rev')!;
        expect(totalRev02.displayName).toBeUndefined();
        expect(totalRev02.extendedMetadata).toBeUndefined();
      });
    }
  });
});
