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
import {modelsFromCatalogResources, needsStoredCardinalityCheck, unsupportedStoredCardinalityError} from '../../../src/libts/semantic/kc_converter';
import {generateCatalogResources} from '../../../src/libts/semantic/knowledge_catalog';
import {loadModels} from '../../../src/libts/semantic/loader';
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

  test('0.3.0 reader gates stored cardinality and semantic-extended-metadata behind KCMD_OSSIE_0_3_KC_METADATA', () => {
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
  });
});

describe('stored cardinality checks', () => {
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

  test.each<[string|undefined, boolean]>([
    [undefined, false],
    ['0.2.0.dev0/google', false],
    ['0.4.0', false],
    ['0.3.0.dev0', true],
    ['0.3.0.dev0/google', true],
  ])('specVersion %s gates stored cardinality checks when metadata flag is off',
     (specVersion, isStored) => {
       const modelAnchor = anchor(specVersion);
       withOssie03KcMetadata(undefined, () => {
         expect(needsStoredCardinalityCheck(modelAnchor)).toBe(isStored);
         for (const cardinality of ['ONE_TO_MANY', 'MANY_TO_ONE'] as const) {
           expect(unsupportedStoredCardinalityError(modelAnchor, rel(cardinality)))
               .toBe(isStored ?
                   `relationship 'r': stored 'cardinality' (${cardinality}) is not supported by this kcmd yet` :
                   undefined);
         }
         expect(unsupportedStoredCardinalityError(modelAnchor, rel())).toBeUndefined();
       });
       withOssie03KcMetadata('1', () => {
         expect(needsStoredCardinalityCheck(modelAnchor)).toBe(false);
         for (const cardinality of ['ONE_TO_MANY', 'MANY_TO_ONE', undefined] as const) {
           expect(unsupportedStoredCardinalityError(modelAnchor, rel(cardinality)))
               .toBeUndefined();
         }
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
