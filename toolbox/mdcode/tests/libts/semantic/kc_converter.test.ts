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

import type {Entry} from '../../../src/libts/gcp/dataplex';
import {modelsFromCatalogResources, needsStoredMetadataCheck, unsupportedStoredMetadataError} from '../../../src/libts/semantic/kc_converter';
import {generateCatalogResources} from '../../../src/libts/semantic/knowledge_catalog';
import {loadModels} from '../../../src/libts/semantic/loader';
import {serializeModelFiles} from '../../../src/libts/semantic/osi_converter';
import {loadProfileFile} from '../../../src/libts/semantic/resolve_profiles';
import {withOssie03KcMetadata} from '../ossie03';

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

  test('0.3.0 reader validates stored semantic-extended-metadata and gates stored metadata behind KCMD_OSSIE_0_3_KC_METADATA', () => {
    const TBL = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
    const EXT_TYPE = 'projects/dataplex-types/locations/global/aspectTypes/semantic-extended-metadata';
    const EXT_KEY = 'dataplex-types.global.semantic-extended-metadata';
    const SUFFIX = '; fix or remove the aspect in Knowledge Catalog';
    const model = loadModels(`version: "0.3.0.dev0/google"
name: retail
entities:
  - name: base
    abstract: true
    fields:
      - {name: base_id, datatype: Integer}
  - name: orders
    extends: [base]
    source: ${TBL('orders')}
    primary_key: [id]
    fields:
      - {name: base_id, expression: {sql: o_base_id}}
      - {name: id, expression: {sql: o_id}}
      - {name: amount, display_name: Amount, extended_metadata: {default_aggregation: sum, default_time_granularity: day, group_labels: [], hidden: false}, expression: {sql: o_amt}}
    metrics:
      - {name: rev, display_name: Rev, extended_metadata: {desired_direction: higher_is_better, group_labels: [KPI], hidden: true}, expression: {sql: "SUM(amount)"}}
metrics:
  - {name: total_rev, display_name: Total Rev, extended_metadata: {desired_direction: higher_is_better}, expression: {sql: "SUM(orders.amount)"}}
relationships:
  - {name: self_rel, from: orders, to: orders, from_columns: [id], to_columns: [id], cardinality: OneToOne}
`).models[0];
    const cleanEntries = withOssie03KcMetadata('0', () => generateCatalogResources(model, OPTS).entries);
    const entries = withOssie03KcMetadata('1', () => generateCatalogResources(model, OPTS).entries);
    const ordersEntry = entries.find(e => e.name.endsWith('/entities/orders'))!;
    ordersEntry.aspects![`${EXT_KEY}@Schema.amount`].data = {
      displayName: 'Amount',
      extendedMetadata: {hidden: false, group_labels: [], default_time_granularity: 'day', default_aggregation: 'sum'},
    };
    ordersEntry.aspects![`${EXT_KEY}@Schema.id`] = {
      aspectType: EXT_TYPE,
      data: {displayName: '', extendedMetadata: {}},
    };
    entries.find(e => e.name.endsWith('/relationships/self_rel'))!
        .aspects!['dataplex-types.global.semantic-relationship'].data!.cardinality = 'toString';

    withOssie03KcMetadata('1', () => {
      const [rebuilt] = modelsFromCatalogResources(entries).models;
      const orders = rebuilt.entities.find(e => e.name === 'orders')!;
      const idField = orders.fields.find(f => f.name === 'id')!;
      expect([idField.displayName, idField.extendedMetadata]).toEqual([undefined, undefined]);
      const amt = orders.fields.find(f => f.name === 'amount')!;
      expect(amt.displayName).toBe('Amount');
      expect(Object.keys(amt.extendedMetadata!)).toEqual([
        'defaultAggregation', 'defaultTimeGranularity', 'groupLabels', 'hidden',
      ]);
      expect(amt.extendedMetadata).toEqual({
        defaultAggregation: 'sum', defaultTimeGranularity: 'day', groupLabels: [], hidden: false,
      });
      const rev = orders.metrics!.find(m => m.name === 'rev')!;
      expect(rev.displayName).toBe('Rev');
      expect(Object.keys(rev.extendedMetadata!)).toEqual(['desiredDirection', 'groupLabels', 'hidden']);
      expect(rebuilt.metrics[0].displayName).toBe('Total Rev');
      expect(rebuilt.relationships[0].cardinality).toBeUndefined();

      // Absent aspect.data and aspect.path without @path in the key are accepted.
      const withExtra = structuredClone(cleanEntries);
      const oe = withExtra.find(e => e.name.endsWith('/entities/orders'))!;
      oe.aspects![`${EXT_KEY}@Schema.id`] = {aspectType: EXT_TYPE};
      oe.aspects![EXT_KEY] = {aspectType: EXT_TYPE, path: 'Schema.amount', data: {displayName: 'Via Path'}};
      const o2 = modelsFromCatalogResources(withExtra).models[0].entities.find(e => e.name === 'orders')!;
      expect(o2.fields.find(f => f.name === 'id')!.displayName).toBeUndefined();
      expect(o2.fields.find(f => f.name === 'amount')!.displayName).toBe('Via Path');

      const invalidCases: Array<[string, string, unknown, string]> = [
        ['/entities/orders', `${EXT_KEY}@Schema.id`, null, "field 'orders.id': its stored 'semantic-extended-metadata' aspect data is not an object"],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, [], "field 'orders.id': its stored 'semantic-extended-metadata' aspect data is not an object"],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, 'x', "field 'orders.id': its stored 'semantic-extended-metadata' aspect data is not an object"],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, {extra: 1}, "field 'orders.id': its stored 'semantic-extended-metadata' aspect has unsupported property 'extra'"],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, JSON.parse('{"__proto__":1}'), "field 'orders.id': its stored 'semantic-extended-metadata' aspect has unsupported property '__proto__'"],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, {displayName: null}, "field 'orders.id': its stored 'semantic-extended-metadata' property 'displayName' must be a string"],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, {displayName: 42}, "field 'orders.id': its stored 'semantic-extended-metadata' property 'displayName' must be a string"],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, {extendedMetadata: 1, displayName: 2}, "field 'orders.id': its stored 'semantic-extended-metadata' property 'displayName' must be a string"],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, {extendedMetadata: null}, "field 'orders.id': its stored 'semantic-extended-metadata' property 'extendedMetadata' must be an object"],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, {extendedMetadata: []}, "field 'orders.id': its stored 'semantic-extended-metadata' property 'extendedMetadata' must be an object"],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, {extendedMetadata: {unknown_key: 1}}, "field 'orders.id': its stored 'extendedMetadata' has unsupported property 'unknown_key'"],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, {extendedMetadata: {toString: 1}}, "field 'orders.id': its stored 'extendedMetadata' has unsupported property 'toString'"],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, {extendedMetadata: {constructor: 1}}, "field 'orders.id': its stored 'extendedMetadata' has unsupported property 'constructor'"],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, {extendedMetadata: JSON.parse('{"__proto__":1}')}, "field 'orders.id': its stored 'extendedMetadata' has unsupported property '__proto__'"],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, {extendedMetadata: {desired_direction: 'neutral'}}, "field 'orders.id': its stored 'extendedMetadata' property 'desired_direction' applies only to a metric"],
        ['/orders/metrics/rev', EXT_KEY, {extendedMetadata: {default_aggregation: 'sum'}}, "metric 'orders.rev': its stored 'extendedMetadata' property 'default_aggregation' applies only to a field"],
        ['/metrics/total_rev', EXT_KEY, {extendedMetadata: {default_time_granularity: 'day'}}, "metric 'total_rev': its stored 'extendedMetadata' property 'default_time_granularity' applies only to a field"],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, {extendedMetadata: {default_aggregation: 'bad'}}, "field 'orders.id': its stored 'extendedMetadata' property 'default_aggregation' has unsupported value 'bad'"],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, {extendedMetadata: {default_aggregation: 1}}, "field 'orders.id': its stored 'extendedMetadata' property 'default_aggregation' must be a string"],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, {extendedMetadata: {default_time_granularity: 'bad'}}, "field 'orders.id': its stored 'extendedMetadata' property 'default_time_granularity' has unsupported value 'bad'"],
        ['/orders/metrics/rev', EXT_KEY, {extendedMetadata: {desired_direction: 'bad'}}, "metric 'orders.rev': its stored 'extendedMetadata' property 'desired_direction' has unsupported value 'bad'"],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, {extendedMetadata: {hidden: 'true'}}, "field 'orders.id': its stored 'extendedMetadata' property 'hidden' must be a boolean"],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, {extendedMetadata: {group_labels: 'Rev'}}, "field 'orders.id': its stored 'extendedMetadata' property 'group_labels' must be a list of strings"],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, {extendedMetadata: {group_labels: ['ok', 1]}}, "field 'orders.id': its stored 'extendedMetadata' property 'group_labels' must be a list of strings"],
        ['/entities/orders', EXT_KEY, {}, "entity 'orders': its stored 'semantic-extended-metadata' aspect at the entry root does not match a declared field"],
        ['/entities/orders', `${EXT_KEY}@Schema.ghost`, {}, "entity 'orders': its stored 'semantic-extended-metadata' aspect at path 'Schema.ghost' does not match a declared field"],
        ['/entities/orders', `${EXT_KEY}@Schema.base_id`, {}, "entity 'orders': its stored 'semantic-extended-metadata' aspect at path 'Schema.base_id' does not match a declared field"],
        ['/entities/orders', `${EXT_KEY}@Other.x`, {}, "entity 'orders': its stored 'semantic-extended-metadata' aspect at path 'Other.x' does not match a declared field"],
        ['/entities/orders', `${EXT_KEY}@Schema.`, {}, "entity 'orders': its stored 'semantic-extended-metadata' aspect at path 'Schema.' does not match a declared field"],
        ['/orders/metrics/rev', `${EXT_KEY}@Schema.x`, {}, "metric 'orders.rev': its stored 'semantic-extended-metadata' aspect at path 'Schema.x' is not at the entry root"],
        ['/entities/orders', `${EXT_KEY}@Schema.id@extra`, {}, "entity 'orders': its stored 'semantic-extended-metadata' aspect at path 'Schema.id@extra' does not match a declared field"],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, {'a\nb': 1}, "field 'orders.id': its stored 'semantic-extended-metadata' aspect has unsupported property \"a\\nb\""],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, {extendedMetadata: {'a\u2028b': 1}}, "field 'orders.id': its stored 'extendedMetadata' has unsupported property \"a\\u2028b\""],
        ['/entities/orders', `${EXT_KEY}@Schema.id`, {extendedMetadata: {default_aggregation: 'bad\nx'}}, "field 'orders.id': its stored 'extendedMetadata' property 'default_aggregation' has unsupported value \"bad\\nx\""],
        ['/entities/orders', `${EXT_KEY}@Other\nx`, {}, "entity 'orders': its stored 'semantic-extended-metadata' aspect at path \"Other\\nx\" does not match a declared field"],
        ['/orders/metrics/rev', `${EXT_KEY}@Schema\u2028x`, {}, "metric 'orders.rev': its stored 'semantic-extended-metadata' aspect at path \"Schema\\u2028x\" is not at the entry root"],
      ];
      for (const [suffix, key, data, expected] of invalidCases) {
        const clone = structuredClone(cleanEntries);
        clone.find(e => e.name.endsWith(suffix))!.aspects![key] = {aspectType: EXT_TYPE, data: data as any};
        expect(() => modelsFromCatalogResources(clone), `${suffix} ${key}`).toThrow(new Error(`${expected}${SUFFIX}`));
      }
      // Stray aspect.path without @path in key, and vanilla 0.3.0.dev0 dataset wording.
      const viaPath = structuredClone(cleanEntries);
      viaPath.find(e => e.name.endsWith('/entities/orders'))!.aspects![EXT_KEY] = {aspectType: EXT_TYPE, path: 'Schema.ghost', data: {}};
      expect(() => modelsFromCatalogResources(viaPath))
          .toThrow(new Error(`entity 'orders': its stored 'semantic-extended-metadata' aspect at path 'Schema.ghost' does not match a declared field${SUFFIX}`));
      const vanillaModel = loadModels(`version: "0.3.0.dev0"
name: retail
datasets:
  - name: orders
    source: ${TBL('orders')}
    primary_key: [id]
    fields:
      - {name: id, expression: {sql: o_id}}
`).models[0];
      const vanilla = generateCatalogResources(vanillaModel, OPTS).entries;
      vanilla.find(e => e.name.endsWith('/entities/orders'))!.aspects![EXT_KEY] = {aspectType: EXT_TYPE, data: {}};
      expect(() => modelsFromCatalogResources(vanilla))
          .toThrow(new Error(`dataset 'orders': its stored 'semantic-extended-metadata' aspect at the entry root does not match a declared field${SUFFIX}`));
      // Declared fields with control characters escape the location under both flag states.
      for (const [rawName, escaped] of [
        ['id\tb', '"orders.id\\tb"'],
        ['id\x1bb', '"orders.id\\u001bb"'],
      ] as const) {
        const ctrl = structuredClone(cleanEntries);
        const ctrlOrders = ctrl.find(e => e.name.endsWith('/entities/orders'))!;
        ctrlOrders.aspects!['dataplex-types.global.schema'].data!.fields.push({name: rawName, dataType: 'String'});
        ctrlOrders.aspects![`${EXT_KEY}@Schema.${rawName}`] = {aspectType: EXT_TYPE, data: {extendedMetadata: {bad: 1}}};
        expect(() => modelsFromCatalogResources(ctrl))
            .toThrow(new Error(`field ${escaped}: its stored 'extendedMetadata' has unsupported property 'bad'${SUFFIX}`));
        withOssie03KcMetadata('0', () => {
          expect(() => modelsFromCatalogResources(ctrl))
              .toThrow(new Error(`field ${escaped}: stored 'semantic-extended-metadata' is not supported by this kcmd yet`));
        });
      }
      // Declared-field payload checks run in schema.fields order, independent of name or aspect insertion order.
      const revFields = structuredClone(cleanEntries);
      const revOrders = revFields.find(e => e.name.endsWith('/entities/orders'))!;
      revOrders.aspects!['dataplex-types.global.schema'].data!.fields = [
        {name: 'z_id', dataType: 'String'},
        {name: 'a_id', dataType: 'String'},
      ];
      revOrders.aspects![`${EXT_KEY}@Schema.a_id`] = {aspectType: EXT_TYPE, data: {extendedMetadata: {bad: 1}}};
      revOrders.aspects![`${EXT_KEY}@Schema.z_id`] = {aspectType: EXT_TYPE, data: {extendedMetadata: {bad: 1}}};
      expect(() => modelsFromCatalogResources(revFields))
          .toThrow(new Error(`field 'orders.z_id': its stored 'extendedMetadata' has unsupported property 'bad'${SUFFIX}`));
      // Deterministic path order reports the lexicographically first stray path.
      const twoStray = structuredClone(cleanEntries);
      const twoOrders = twoStray.find(e => e.name.endsWith('/entities/orders'))!;
      twoOrders.aspects![`${EXT_KEY}@Schema.z`] = {aspectType: EXT_TYPE, data: {}};
      twoOrders.aspects![`${EXT_KEY}@Schema.a`] = {aspectType: EXT_TYPE, data: {}};
      expect(() => modelsFromCatalogResources(twoStray)).toThrow("path 'Schema.a'");
    });

    // Flag off (unset and '0'): clean 0.3.0 entries (and unknown cardinality)
    // succeed; stored recognized cardinality and any semantic-extended-metadata
    // aspect throw.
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

        for (const [suffix, key, aspect, expected] of [
          ['/entities/orders', `${EXT_KEY}@Schema.id`, {aspectType: EXT_TYPE, data: {displayName: 'ID'}}, "field 'orders.id'"],
          ['/entities/orders', `${EXT_KEY}@Schema.id`, {aspectType: EXT_TYPE, data: {}}, "field 'orders.id'"],
          ['/entities/orders', `${EXT_KEY}@Schema.id`, {aspectType: EXT_TYPE}, "field 'orders.id'"],
          ['/entities/orders', EXT_KEY, {aspectType: EXT_TYPE, data: {}}, "entity 'orders'"],
          ['/entities/orders', `${EXT_KEY}@Other.x`, {aspectType: EXT_TYPE, data: {}}, "entity 'orders' (path 'Other.x')"],
          ['/entities/orders', `${EXT_KEY}@Other\nx`, {aspectType: EXT_TYPE, data: {}}, "entity 'orders' (path \"Other\\nx\")"],
          ['/entities/orders', `${EXT_KEY}@Schema.a\nb`, {aspectType: EXT_TYPE, data: {}}, "field \"orders.a\\nb\""],
          ['/entities/orders', EXT_KEY, {aspectType: EXT_TYPE, path: 'Schema.id', data: {}}, "field 'orders.id'"],
          ['/orders/metrics/rev', EXT_KEY, {aspectType: EXT_TYPE, data: {displayName: 'R'}}, "metric 'orders.rev'"],
          ['/metrics/total_rev', EXT_KEY, {aspectType: EXT_TYPE, data: {}}, "metric 'total_rev'"],
          ['/metrics/total_rev', `${EXT_KEY}@Schema\u2028x`, {aspectType: EXT_TYPE, data: {}}, "metric 'total_rev' (path \"Schema\\u2028x\")"],
        ] as const) {
          const clone = structuredClone(cleanEntries);
          clone.find(e => e.name.endsWith(suffix))!.aspects![key] = aspect as any;
          expect(() => modelsFromCatalogResources(clone), `${flag} ${suffix} ${key}`)
              .toThrow(new Error(`${expected}: stored 'semantic-extended-metadata' is not supported by this kcmd yet`));
        }
      });
    }
  });
});

describe('stored metadata checks', () => {
  const EXT_TYPE = 'projects/dataplex-types/locations/global/aspectTypes/semantic-extended-metadata';
  const EXT_KEY = 'dataplex-types.global.semantic-extended-metadata';
  const anchor = (specVersion?: string): Entry => ({
    name: 'projects/dest/locations/us/entryGroups/eg/entries/m',
    entryType: 'projects/dataplex-types/locations/global/entryTypes/semantic-model',
    aspects: specVersion === undefined ? {} : {
      'dataplex-types.global.semantic-model': {
        aspectType: 'projects/dataplex-types/locations/global/aspectTypes/semantic-model',
        data: {specVersion},
      },
    },
  });
  const rel = (cardinality?: string): Entry => ({
    name: 'projects/dest/locations/us/entryGroups/eg/entries/m/relationships/r',
    entryType: 'projects/dataplex-types/locations/global/entryTypes/semantic-relationship',
    aspects: {
      'dataplex-types.global.semantic-relationship': {
        aspectType: 'projects/dataplex-types/locations/global/aspectTypes/semantic-relationship',
        data: cardinality === undefined ? {} : {cardinality},
      },
    },
  });
  const withExt = (id: string, type: string, key?: string): Entry => ({
    name: `projects/dest/locations/us/entryGroups/eg/entries/${id}`,
    entryType: `projects/dataplex-types/locations/global/entryTypes/${type}`,
    aspects: key ? {[key]: {aspectType: EXT_TYPE, data: {}}} : {},
  });

  test.each<[string|undefined, boolean]>([
    [undefined, false],
    ['0.2.0.dev0/google', false],
    ['0.4.0', false],
    ['0.3.0.dev0', true],
    ['0.3.0.dev0/google', true],
  ])('specVersion %s gates stored metadata checks when metadata flag is off',
     (specVersion, isStored) => {
       const modelAnchor = anchor(specVersion);
       const noun = specVersion === '0.3.0.dev0' ? 'dataset' : 'entity';
       withOssie03KcMetadata(undefined, () => {
         expect(needsStoredMetadataCheck(modelAnchor)).toBe(isStored);
         for (const cardinality of ['ONE_TO_MANY', 'MANY_TO_ONE'] as const) {
           expect(unsupportedStoredMetadataError(modelAnchor, rel(cardinality)))
               .toBe(isStored ?
                   `relationship 'r': stored 'cardinality' (${cardinality}) is not supported by this kcmd yet` :
                   undefined);
         }
         for (const [entry, loc] of [
           [withExt('m/entities/o', 'semantic-entity', `${EXT_KEY}@Schema.id`), "field 'o.id'"],
           [withExt('m/entities/o', 'semantic-entity', EXT_KEY), `${noun} 'o'`],
           [withExt('m/entities/o', 'semantic-entity', `${EXT_KEY}@Other`), `${noun} 'o' (path 'Other')`],
           [withExt('m/entities/o/metrics/rev', 'semantic-metric', EXT_KEY), "metric 'o.rev'"],
           [withExt('m/metrics/total', 'semantic-metric', EXT_KEY), "metric 'total'"],
           [withExt('m/metrics/total', 'semantic-metric', `${EXT_KEY}@Schema.x`), "metric 'total' (path 'Schema.x')"],
         ] as const) {
           expect(unsupportedStoredMetadataError(modelAnchor, entry))
               .toBe(isStored ? `${loc}: stored 'semantic-extended-metadata' is not supported by this kcmd yet` : undefined);
         }
         expect(unsupportedStoredMetadataError(modelAnchor, rel())).toBeUndefined();
         expect(unsupportedStoredMetadataError(modelAnchor, withExt('m/entities/o', 'semantic-entity'))).toBeUndefined();
         expect(unsupportedStoredMetadataError(modelAnchor, withExt('m', 'semantic-model', EXT_KEY))).toBeUndefined();
       });
       withOssie03KcMetadata('1', () => {
         expect(needsStoredMetadataCheck(modelAnchor)).toBe(false);
         expect(unsupportedStoredMetadataError(modelAnchor, rel('ONE_TO_MANY'))).toBeUndefined();
         expect(unsupportedStoredMetadataError(
             modelAnchor, withExt('m/entities/o', 'semantic-entity', `${EXT_KEY}@Schema.id`))).toBeUndefined();
       });
     });
});

describe('read-side normalization of stored key and join entries', () => {
  const TBL = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
  const aspectOf = (entries: Entry[], suffix: string, type: string) =>
      entries.find(e => e.name.endsWith(suffix))!.aspects![`dataplex-types.global.${type}`].data!;

  test('normalizes pre-change entries across vanilla, Google flavor, profiles, and inheritance, keeping unresolved entries', () => {
    // Minimal seed models whose catalog entries are mutated below and passed to modelsFromCatalogResources.
    const vanilla = loadModels(`version: "0.3.0.dev0"
name: v
nonportable_extensions: [{vendor_name: GOOGLE, data: {profiles: [{name: prod, entities: [{name: customers, source: ${TBL('cp')}, primary_key: [tenant_id], unique_keys: [[email]]}], relationships: [{name: r, from_columns: [cust_id, tenant_id], to_columns: [id, tenant_id]}]}]}}]
datasets:
  - {name: base, source: ${TBL('b')}, primary_key: [tenant_id], fields: [{name: tenant_id, expression: {sql: t}}]}
  - {name: customers, source: ${TBL('c')}, primary_key: [id], unique_keys: [[email]], nonportable_extensions: [{vendor_name: GOOGLE, data: {extends: [base]}}], fields: [{name: id, expression: {sql: i}}, {name: email, expression: {sql: e}}]}
  - {name: orders, source: ${TBL('o')}, primary_key: [id], fields: [{name: id, expression: {sql: i}}, {name: cust_id, expression: {sql: c}}, {name: tenant_id, expression: {sql: t}}]}
relationships: [{name: r, from: orders, to: customers, from_columns: [cust_id, tenant_id], to_columns: [id, tenant_id]}]
`).models[0];
    const vEntries = structuredClone(generateCatalogResources(vanilla, OPTS).entries);
    const vCust = aspectOf(vEntries, '/entities/customers', 'semantic-entity');
    vCust.primaryKey = {fields: ['"ID"']};
    vCust.uniqueConstraints = [{fields: ['EMAIL']}];
    vCust.profiles[0].primaryKey = {fields: ['"TENANT_ID"']};
    vCust.profiles[0].uniqueConstraints = [{fields: ['Email']}];
    const vRel = aspectOf(vEntries, '/relationships/r', 'semantic-relationship');
    vRel.source.fields = ['"CUST_ID"', 'TENANT_ID'];
    vRel.target.fields = ['Id', '"TENANT_ID"'];
    vRel.profiles[0].sourceFields = ['Cust_Id', 'Tenant_Id'];
    vRel.profiles[0].targetFields = ['"ID"', 'TENANT_ID'];
    const [vRebuilt] = modelsFromCatalogResources(vEntries).models;
    const rc = vRebuilt.entities.find(e => e.name === 'customers')!;
    expect([rc.keys, rc.uniqueKeys]).toEqual([['id'], [['email']]]);
    expect(vRebuilt.relationships[0]).toMatchObject({
      source: {entity: 'orders', columns: ['cust_id', 'tenant_id']},
      destination: {entity: 'customers', columns: ['id', 'tenant_id']},
    });
    expect(vRebuilt.profiles).toEqual([{
      name: 'prod',
      entities: [{name: 'customers', source: TBL('cp'), primaryKey: ['tenant_id'], uniqueKeys: [['email']]}],
      relationships: [{name: 'r', fromColumns: ['cust_id', 'tenant_id'], toColumns: ['id', 'tenant_id']}],
    }]);

    const google = loadModels(`version: "0.3.0.dev0/google"
name: g
entities:
  - {name: base, abstract: true, fields: [{name: tenant_id}]}
  - {name: customers, extends: [base], source: ${TBL('c')}, primary_key: [CustomerId], unique_keys: [[tenant_id]], fields: [{name: CustomerId, expression: {sql: i}}, {name: tenant_id, expression: {sql: t}}]}
  - {name: orders, source: ${TBL('o')}, primary_key: [id], fields: [{name: id, expression: {sql: i}}, {name: cust_id, expression: {sql: c}}]}
relationships: [{name: r, from: orders, to: customers, from_columns: [cust_id], to_columns: [CustomerId]}]
`, {bindingOptional: true}).models[0];
    google.profiles = [loadProfileFile(
        `name: prod\nentities: [{name: customers, source: ${TBL('cp')}, primary_key: [tenant_id], unique_keys: [[CustomerId]]}]\nrelationships: [{name: r, from_columns: [cust_id], to_columns: [CustomerId]}]\n`,
        'prod')];
    const gEntries = structuredClone(generateCatalogResources(google, OPTS).entries);
    const gCust = aspectOf(gEntries, '/entities/customers', 'semantic-entity');
    gCust.primaryKey = {fields: ['customerid', '"CUSTOMERID"']};
    gCust.uniqueConstraints = [{fields: ['TENANT_ID', 'missing']}];
    gCust.profiles[0].primaryKey = {fields: ['Tenant_Id']};
    gCust.profiles[0].uniqueConstraints = [{fields: ['CUSTOMERID']}];
    const gRel = aspectOf(gEntries, '/relationships/r', 'semantic-relationship');
    gRel.source.fields = ['CUST_ID', '"CUST_ID"'];
    gRel.target.fields = ['customerid'];
    gRel.profiles[0].sourceFields = ['Cust_Id'];
    gRel.profiles[0].targetFields = ['CUSTOMERID'];
    const [gRebuilt] = modelsFromCatalogResources(gEntries).models;
    const gc = gRebuilt.entities.find(e => e.name === 'customers')!;
    expect([gc.keys, gc.uniqueKeys]).toEqual([['CustomerId', '"CUSTOMERID"'], [['tenant_id', 'missing']]]);
    expect(gRebuilt.relationships[0]).toMatchObject({
      source: {entity: 'orders', columns: ['cust_id', '"CUST_ID"']},
      destination: {entity: 'customers', columns: ['CustomerId']},
    });
    expect(gRebuilt.profiles![0]).toMatchObject({
      entities: [{primaryKey: ['tenant_id'], uniqueKeys: [['CustomerId']]}],
      relationships: [{fromColumns: ['cust_id'], toColumns: ['CustomerId']}],
    });

    // Vanilla lowercase quoted and unknown relationship endpoint stay intact.
    const rawEntries = structuredClone(vEntries);
    aspectOf(rawEntries, '/entities/orders', 'semantic-entity').primaryKey = {fields: ['"id"', 'ghost']};
    aspectOf(rawEntries, '/relationships/r', 'semantic-relationship').source = {name: 'missing_entity', fields: ['ANY']};
    const [rawRebuilt] = modelsFromCatalogResources(rawEntries).models;
    expect(rawRebuilt.entities.find(e => e.name === 'orders')!.keys).toEqual(['"id"', 'ghost']);
    expect(rawRebuilt.relationships[0].source).toEqual({entity: 'missing_entity', columns: ['ANY']});
    expect(rawRebuilt.profiles![0].relationships[0].fromColumns).toEqual(['Cust_Id', 'Tenant_Id']);
  });
});

describe('stored catalog validation and canonicalization', () => {
  const TBL = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
  const EXT_KEY = 'dataplex-types.global.semantic-extensions';
  const EXT_TYPE = 'projects/dataplex-types/locations/global/aspectTypes/semantic-extensions';
  const GUIDE_KEY = 'dataplex-types.global.guidelines';
  const GUIDE_TYPE = 'projects/dataplex-types/locations/global/aspectTypes/guidelines';
  const SQL_KEY = 'dataplex-types.global.sql-expressions';

  function baseEntries(vanilla = false): Entry[] {
    const text = vanilla ? `version: "0.3.0.dev0"
name: retail
nonportable_extensions:
  - {vendor_name: DBT, data: {m: 1}}
  - vendor_name: GOOGLE
    data:
      profiles:
        - name: prod
          entities: [{name: orders, source: ${TBL('orders_p')}, fields: [{name: id, expression: {sql: p_id}}]}]
datasets:
  - {name: base, source: ${TBL('base')}, primary_key: [base_id], fields: [{name: base_id, datatype: Integer, expression: {sql: b_id}}]}
  - name: orders
    source: ${TBL('orders')}
    primary_key: [id]
    nonportable_extensions: [{vendor_name: DBT, data: {e: 1}}, {vendor_name: GOOGLE, data: {extends: [base]}}]
    fields:
      - {name: base_id, expression: {sql: o_base}}
      - {name: id, datatype: Integer, expression: {sql: o_id}, nonportable_extensions: [{vendor_name: DBT, data: {f: 1}}]}
    metrics:
      - {name: rev, datatype: Decimal, expression: {sql: "SUM(id)"}, nonportable_extensions: [{vendor_name: DBT, data: {em: 1}}]}
relationships:
  - {name: self_rel, from: orders, to: orders, from_columns: [id], to_columns: [id], nonportable_extensions: [{vendor_name: DBT, data: {r: 1}}]}
metrics:
  - {name: total_rev, datatype: Float, expression: {sql: "COUNT(orders.id)"}, nonportable_extensions: [{vendor_name: DBT, data: {mm: 1}}]}
` : `version: "0.3.0.dev0/google"
name: retail
nonportable_extensions: [{vendor_name: DBT, data: {m: 1}}]
entities:
  - {name: base, abstract: true, fields: [{name: base_id, datatype: Integer}]}
  - name: orders
    extends: [base]
    source: ${TBL('orders')}
    primary_key: [id]
    nonportable_extensions: [{vendor_name: DBT, data: {e: 1}}]
    fields:
      - {name: base_id, expression: {sql: o_base}}
      - {name: id, datatype: Integer, expression: {sql: o_id}, nonportable_extensions: [{vendor_name: DBT, data: {f: 1}}]}
    metrics:
      - {name: rev, datatype: Decimal, expression: {sql: "SUM(id)"}, nonportable_extensions: [{vendor_name: DBT, data: {em: 1}}]}
relationships:
  - {name: self_rel, from: orders, to: orders, from_columns: [id], to_columns: [id], nonportable_extensions: [{vendor_name: DBT, data: {r: 1}}]}
metrics:
  - {name: total_rev, datatype: Float, expression: {sql: "COUNT(orders.id)"}, nonportable_extensions: [{vendor_name: DBT, data: {mm: 1}}]}
actions:
  - name: cancel_order
    executor: {mcp: {server: ops, tool: cancel}}
    parameters:
      - {name: order_id, concept: orders, field: id}
`;
    const model = loadModels(text).models[0];
    if (!vanilla) {
      model.profiles = [loadProfileFile(
          `name: prod\nentities: [{name: orders, source: ${TBL('orders_p')}, fields: [{name: id, expression: {sql: p_id}}]}]\n`,
          'prod')];
    }
    return generateCatalogResources(model, OPTS).entries;
  }

  test('b/601806295: refuses unmatched semantic-extensions paths on every entry type under both flags and flavors', () => {
    const suffix = '; fix or remove the aspect in Knowledge Catalog';
    const cases: Array<[string, string, Record<string, unknown>|undefined, string, string?]> = [
      ['/entries/retail', `${EXT_KEY}@Schema.x`, {customExtensions: [{vendorName: 'DBT', data: '{}'}]}, "model 'retail': its stored 'semantic-extensions' aspect at path 'Schema.x' (vendor 'DBT') is not at the entry root"],
      ['/entries/retail', `${EXT_KEY}@Other.foo`, {}, "model 'retail': its stored 'semantic-extensions' aspect at path 'Other.foo' is not at the entry root"],
      ['/entities/orders', `${EXT_KEY}@Schema.zzz`, {customExtensions: [{vendorName: 'DBT', data: '{}'}]}, "entity 'orders': its stored 'semantic-extensions' aspect at path 'Schema.zzz' (vendor 'DBT') does not match a declared field"],
      ['/entities/orders', `${EXT_KEY}@Schema.zzz`, {customExtensions: [{vendorName: 'DBT', data: '{}'}, {vendorName: 'HEX', data: '{}'}, {vendorName: 'DBT', data: '{}'}]}, "entity 'orders': its stored 'semantic-extensions' aspect at path 'Schema.zzz' (vendors 'DBT', 'HEX') does not match a declared field"],
      ['/entities/orders', `${EXT_KEY}@Schema.base_id`, {customExtensions: [{vendorName: 'DBT', data: '{}'}]}, "entity 'orders': its stored 'semantic-extensions' aspect at path 'Schema.base_id' (vendor 'DBT') does not match a declared field"],
      ['/entities/orders', `${EXT_KEY}@Other.foo`, {customExtensions: []}, "entity 'orders': its stored 'semantic-extensions' aspect at path 'Other.foo' does not match a declared field"],
      ['/entities/orders', `${EXT_KEY}@Schema.`, undefined, "entity 'orders': its stored 'semantic-extensions' aspect at path 'Schema.' does not match a declared field"],
      ['/entities/orders', `${EXT_KEY}@Schema.a\nb`, {customExtensions: [{vendorName: 'DBT\nX', data: '{}'}]}, 'entity \'orders\': its stored \'semantic-extensions\' aspect at path "Schema.a\\nb" (vendor "DBT\\nX") does not match a declared field'],
      ['/entities/orders', EXT_KEY, {customExtensions: [{vendorName: 'DBT', data: '{}'}]}, "entity 'orders': its stored 'semantic-extensions' aspect at path 'Schema.ghost' (vendor 'DBT') does not match a declared field", 'Schema.ghost'],
      ['/orders/metrics/rev', `${EXT_KEY}@Schema.x`, {customExtensions: [{vendorName: 'DBT', data: '{}'}]}, "metric 'orders.rev': its stored 'semantic-extensions' aspect at path 'Schema.x' (vendor 'DBT') is not at the entry root"],
      ['/metrics/total_rev', `${EXT_KEY}@Schema.x`, undefined, "metric 'total_rev': its stored 'semantic-extensions' aspect at path 'Schema.x' is not at the entry root"],
      ['/relationships/self_rel', `${EXT_KEY}@Other.x`, {customExtensions: [{vendorName: 'DBT', data: '{}'}]}, "relationship 'self_rel': its stored 'semantic-extensions' aspect at path 'Other.x' (vendor 'DBT') is not at the entry root"],
    ];
    for (const flag of ['0', '1'] as const) {
      withOssie03KcMetadata(flag, () => {
        const google = baseEntries(false);
        const vanilla = baseEntries(true);
        // Positive control: root and declared Schema.<field> extensions succeed.
        expect(modelsFromCatalogResources(google).models[0].customExtensions).toEqual([{vendorName: 'DBT', data: {m: 1}}]);
        expect(modelsFromCatalogResources(vanilla).models[0].customExtensions).toEqual([{vendorName: 'DBT', data: {m: 1}}]);

        for (const [target, key, data, expected, explicitPath] of cases) {
          const clone = structuredClone(google);
          const entry = clone.find(e => e.name.endsWith(target))!;
          entry.aspects![key] = {
            aspectType: EXT_TYPE,
            ...(explicitPath ? {path: explicitPath} : {}),
            ...(data !== undefined ? {data} : {}),
          };
          expect(() => modelsFromCatalogResources(clone), `flag=${flag} ${target} ${key}`)
              .toThrow(new Error(`${expected}${suffix}`));
        }
        // Vanilla uses 'dataset' wording and picks the lexicographically first stray path.
        const vClone = structuredClone(vanilla);
        const vOrders = vClone.find(e => e.name.endsWith('/entities/orders'))!;
        vOrders.aspects![`${EXT_KEY}@Schema.z`] = {aspectType: EXT_TYPE, data: {customExtensions: [{vendorName: 'Z', data: '{}'}]}};
        vOrders.aspects![`${EXT_KEY}@Schema.base_id`] = {aspectType: EXT_TYPE, data: {customExtensions: [{vendorName: 'DBT', data: '{}'}]}};
        expect(() => modelsFromCatalogResources(vClone))
            .toThrow(new Error(`dataset 'orders': its stored 'semantic-extensions' aspect at path 'Schema.base_id' (vendor 'DBT') does not match a declared field${suffix}`));
      });
    }
  });

  test('b/601806928: canonicalizes stored datatype casing on fields, metrics, and projected action parameters', () => {
    for (const vanilla of [false, true]) {
      const entries = baseEntries(vanilla);
      const orders = entries.find(e => e.name.endsWith('/entities/orders'))!;
      const schemaFields = orders.aspects!['dataplex-types.global.schema'].data!.fields;
      schemaFields[0].dataType = 'integer';
      schemaFields.push(
          {name: 'ts', dataType: 'DATETIMETZ'},
          {name: 'raw', dataType: 'oPaQuE'},
          {name: 'unknown_t', dataType: 'VARCHAR'},
          {name: 'non_ascii', dataType: '\u0130nteger'},
      );
      entries.find(e => e.name.endsWith('/orders/metrics/rev'))!
          .aspects!['dataplex-types.global.semantic-metric'].data!.dataType = 'decimal';
      entries.find(e => e.name.endsWith('/metrics/total_rev'))!
          .aspects!['dataplex-types.global.semantic-metric'].data!.dataType = 'OPAQUE';
      if (!vanilla) {
        const action = entries.find(e => e.entryType.endsWith('/semantic-action'))!;
        Object.values(action.aspects!)[0].data!.parameters[0].type = 'integer';
      }
      const res = modelsFromCatalogResources(entries);
      expect(res.warnings).toEqual([]);
      const rebuilt = res.models[0];
      const rebuiltOrders = rebuilt.entities.find(e => e.name === 'orders')!;
      expect(rebuiltOrders.fields.map(f => [f.name, f.type])).toEqual([
        ['base_id', undefined], ['id', 'Integer'], ['ts', 'DateTimeTz'],
        ['raw', undefined], ['unknown_t', undefined], ['non_ascii', undefined],
      ]);
      expect(rebuiltOrders.metrics![0].type).toBe('Decimal');
      expect(rebuilt.metrics[0].type).toBeUndefined();
      if (!vanilla) {
        expect(rebuilt.actions![0].parameters[0]).toMatchObject({
          name: 'order_id', type: 'Integer', concept: 'orders', field: 'id',
        });
        const yamlOut = serializeModelFiles(rebuilt, {logical: true}).files[0].content;
        expect(yamlOut).toContain('concept: orders');
        expect(yamlOut).toContain('field: id');
      }
    }
  });

  test('b/601807112: refuses direct __proto__ custom ai_context member in guidelines across all 6 levels, flags, and flavors', () => {
    const protoData = JSON.parse('{"__proto__": 1}');
    const nestedProto = JSON.parse('{"nested": {"__proto__": 1}}');
    const suffix = ": its stored 'guidelines' aspect has custom ai_context member '__proto__', which is not supported; rename or remove it in Knowledge Catalog";
    const levels: Array<[string, string, (v: boolean) => string]> = [
      ['/entries/retail', GUIDE_KEY, () => "model 'retail'"],
      ['/entities/orders', GUIDE_KEY, v => `${v ? 'dataset' : 'entity'} 'orders'`],
      ['/entities/orders', `${GUIDE_KEY}@Schema.id`, () => "field 'orders.id'"],
      ['/orders/metrics/rev', GUIDE_KEY, () => "metric 'orders.rev'"],
      ['/metrics/total_rev', GUIDE_KEY, () => "metric 'total_rev'"],
      ['/relationships/self_rel', GUIDE_KEY, () => "relationship 'self_rel'"],
    ];
    for (const flag of ['0', '1'] as const) {
      withOssie03KcMetadata(flag, () => {
        for (const vanilla of [false, true]) {
          const base = baseEntries(vanilla);
          for (const [target, key, label] of levels) {
            const clone = structuredClone(base);
            clone.find(e => e.name.endsWith(target))!.aspects![key] = {
              aspectType: GUIDE_TYPE, data: {data: protoData},
            };
            expect(() => modelsFromCatalogResources(clone), `flag=${flag} vanilla=${vanilla} ${target} ${key}`)
                .toThrow(new Error(`${label(vanilla)}${suffix}`));
          }
          // Negative controls: nested __proto__, userManaged: false, and non-object data do not throw.
          const safe = structuredClone(base);
          safe.find(e => e.name.endsWith('/entries/retail'))!.aspects![GUIDE_KEY] = {
            aspectType: GUIDE_TYPE, data: {data: nestedProto},
          };
          safe.find(e => e.name.endsWith('/entities/orders'))!.aspects![GUIDE_KEY] = {
            aspectType: GUIDE_TYPE, data: {userManaged: false, data: protoData},
          };
          safe.find(e => e.name.endsWith('/relationships/self_rel'))!.aspects![GUIDE_KEY] = {
            aspectType: GUIDE_TYPE, data: {data: 'not-an-object' as any},
          };
          const [m] = modelsFromCatalogResources(safe).models;
          expect(m.aiContext?.additionalProperties).toEqual({nested: nestedProto.nested});
          expect(m.entities.find(e => e.name === 'orders')!.aiContext).toBeUndefined();
          expect(m.relationships[0].aiContext).toBeUndefined();
        }
      });
    }
  });

  test('b/601806324 and b/601806354: refuses competing dialect-free SQL records and skips malformed field expression names', () => {
    const base = baseEntries(false);
    const sqlSuffix = '; fix or remove the extra record in Knowledge Catalog';
    const cases: Array<[string, (e: Entry) => void, string]> = [
      ['/entities/orders', e => {
        e.aspects![SQL_KEY].data!.fieldExpressions.push({name: 'id', sql: 'o_id_2'});
      }, "field 'orders.id': its stored 'sql-expressions' aspect has 2 dialect-free portable SQL records"],
      ['/entities/orders', e => {
        e.aspects![SQL_KEY].data!.fieldExpressions.push({name: 'base_id', dialect: '', sql: 'o_base_2'});
      }, "field 'orders.base_id': its stored 'sql-expressions' aspect has 2 dialect-free portable SQL records"],
      ['/entities/orders', e => {
        e.aspects![SQL_KEY].data!.fieldExpressions.push({qualifier: 'prod', name: 'id', sql: 'p_id_2'});
      }, "profile 'prod': entity 'orders': field 'id': its stored 'sql-expressions' aspect has 2 dialect-free portable SQL records"],
      ['/orders/metrics/rev', e => {
        e.aspects![SQL_KEY].data!.expressions.push({sql: 'SUM(id) + 1'}, {sql: 'SUM(id) + 2'});
      }, "metric 'orders.rev': its stored 'sql-expressions' aspect has 3 dialect-free portable SQL records"],
      ['/metrics/total_rev', e => {
        e.aspects![SQL_KEY].data!.expressions.push({sql: 'COUNT(*)'});
      }, "metric 'total_rev': its stored 'sql-expressions' aspect has 2 dialect-free portable SQL records"],
    ];
    for (const [target, mutate, expected] of cases) {
      const clone = structuredClone(base);
      mutate(clone.find(e => e.name.endsWith(target))!);
      expect(() => modelsFromCatalogResources(clone), target).toThrow(new Error(`${expected}${sqlSuffix}`));
    }
    // Positive control: 1 dialect-free + dialect-specific records, plus malformed nameless records ignored.
    const guarded = structuredClone(base);
    const exprs = guarded.find(e => e.name.endsWith('/entities/orders'))!.aspects![SQL_KEY].data!.fieldExpressions;
    exprs.push(
        {name: 'id', dialect: 'BIGQUERY', sql: 'o_id_bq'},
        {sql: 'orphan'}, {name: '', sql: 'empty'}, {name: 42, sql: 'num'}, null,
        {qualifier: 'prod', sql: 'orphan_p'}, {qualifier: 'prod', name: '', sql: 'empty_p'},
    );
    const [m] = modelsFromCatalogResources(guarded).models;
    expect(m.entities.find(e => e.name === 'orders')!.fields.map(f => f.name)).toEqual(['base_id', 'id']);
    expect(m.profiles![0].entities[0].fields?.map(f => f.name)).toEqual(['id']);
  });
});
