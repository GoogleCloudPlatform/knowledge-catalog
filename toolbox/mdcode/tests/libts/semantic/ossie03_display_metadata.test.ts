// Tests for Apache Ossie 0.3.0 display_name and extended_metadata on fields
// and metrics (b/591942221).

import {afterEach, beforeAll, describe, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'yaml';

import {ApiContext} from '../../../src/libts/gcp/context';
import {FIELD_DEFAULT_AGGREGATIONS, FIELD_DEFAULT_TIME_GRANULARITIES, METRIC_DESIRED_DIRECTIONS} from '../../../src/libts/semantic/ir';
import {fromDocument, loadModels} from '../../../src/libts/semantic/loader';
import {resolveInheritance} from '../../../src/libts/semantic/resolve_inheritance';
import {loadProfileFile} from '../../../src/libts/semantic/resolve_profiles';
import {loadSqlEngine} from '../../../src/libts/semantic/sql_parser';
import {validatePushRequirements} from '../../../src/libts/semantic/validate';
import {profiles, push} from '../../../src/tool/commands';
import {passCatalogPreflight, passGraphChecks, passSourceCheck, TEST_API_CONTEXT} from '../mocks';
import {pinOssie03, withOssie03, withOssie03KcMetadata} from '../ossie03';

pinOssie03('1');
beforeAll(loadSqlEngine);

const BQ_TABLE = 'bigquery.googleapis.com/projects/p/datasets/d/tables/orders';
const LOAD_ERR = 'Semantic model load error: ';
const FIELD_META_KEYS = "'group_labels', 'hidden', 'default_aggregation' and 'default_time_granularity'";
const METRIC_META_KEYS = "'group_labels', 'hidden' and 'desired_direction'";
const NOT_ALLOWED = 'which a profile may not set; a profile carries only physical bindings, and the logical model owns everything else';

type Extra = Record<string, unknown>;
function modelDoc(
    flavor: 'google'|'ossie',
    fieldExtra: Extra = {}, metricExtra: Extra = {},
    entityMetricExtra: Extra = {}, modelExtra: Extra = {}): Extra {
  return {
    version: flavor === 'google' ? '0.3.0.dev0/google' : '0.3.0.dev0',
    name: 'sales',
    [flavor === 'google' ? 'entities' : 'datasets']: [{
      name: 'orders',
      source: BQ_TABLE,
      primary_key: ['o_id'],
      fields: [
        {name: 'o_id', expression: {sql: 'o_id'}},
        {name: 'amount', expression: {sql: 'o_amount'}, ...fieldExtra},
      ],
      metrics: [{name: 'entity_sales', expression: {sql: 'SUM(amount)'}, ...entityMetricExtra}],
    }],
    metrics: [{name: 'total_sales', expression: {sql: 'SUM(orders.amount)'}, ...metricExtra}],
    ...modelExtra,
  };
}
const modelYaml = (...args: Parameters<typeof modelDoc>) => yaml.stringify(modelDoc(...args));

function errorOf(run: () => unknown): string {
  try {
    run();
    return '';
  } catch (err: any) {
    return err?.message ?? String(err);
  }
}

describe('0.3.0 display_name and extended_metadata on fields and metrics', () => {
  for (const flavor of ['google', 'ossie'] as const) {
    test(`loads display_name and all extended_metadata properties in ${flavor} flavor`, () => {
      const fMeta = {
        group_labels: ['Revenue', 'Financial Metrics'], hidden: false,
        default_aggregation: 'sum' as const, default_time_granularity: 'month' as const,
      };
      const mMeta = {group_labels: ['KPIs'], hidden: true, desired_direction: 'higher_is_better' as const};
      const emMeta = {group_labels: ['Order KPIs'], hidden: false, desired_direction: 'lower_is_better' as const};
      const m = loadModels(modelYaml(
          flavor,
          {display_name: 'Sales Amount', extended_metadata: fMeta},
          {display_name: 'Total Sales', extended_metadata: mMeta},
          {display_name: 'Order Sales', extended_metadata: emMeta})).models[0];

      expect([m.entities[0].fields[1].displayName, m.entities[0].fields[1].extendedMetadata])
          .toEqual(['Sales Amount', {
            groupLabels: ['Revenue', 'Financial Metrics'], hidden: false,
            defaultAggregation: 'sum', defaultTimeGranularity: 'month',
          }]);
      expect([m.metrics[0].displayName, m.metrics[0].extendedMetadata]).toEqual([
        'Total Sales', {groupLabels: ['KPIs'], hidden: true, desiredDirection: 'higher_is_better'},
      ]);
      expect([m.entities[0].metrics![0].displayName, m.entities[0].metrics![0].extendedMetadata])
          .toEqual([
            'Order Sales',
            {groupLabels: ['Order KPIs'], hidden: false, desiredDirection: 'lower_is_better'},
          ]);
    });
  }

  test('accepts every enum value across fields, model metrics, and entity-scoped metrics', () => {
    for (const agg of FIELD_DEFAULT_AGGREGATIONS) {
      expect(loadModels(modelYaml('google', {extended_metadata: {default_aggregation: agg}}))
          .models[0].entities[0].fields[1].extendedMetadata?.defaultAggregation).toBe(agg);
    }
    for (const gran of FIELD_DEFAULT_TIME_GRANULARITIES) {
      expect(loadModels(modelYaml('google', {extended_metadata: {default_time_granularity: gran}}))
          .models[0].entities[0].fields[1].extendedMetadata?.defaultTimeGranularity).toBe(gran);
    }
    for (const dir of METRIC_DESIRED_DIRECTIONS) {
      const m = loadModels(modelYaml('google', {}, {extended_metadata: {desired_direction: dir}},
          {extended_metadata: {desired_direction: dir}})).models[0];
      expect([m.metrics[0].extendedMetadata?.desiredDirection,
        m.entities[0].metrics![0].extendedMetadata?.desiredDirection]).toEqual([dir, dir]);
    }
  });

  test('omits empty display_name and empty extended_metadata, while keeping blank, multiline, and falsy values', () => {
    const empty = loadModels(modelYaml(
        'google', {display_name: '', extended_metadata: {}},
        {display_name: '', extended_metadata: {}}, {display_name: '', extended_metadata: {}})).models[0];
    expect([
      empty.entities[0].fields[1].displayName, empty.entities[0].fields[1].extendedMetadata,
      empty.metrics[0].displayName, empty.metrics[0].extendedMetadata,
      empty.entities[0].metrics![0].displayName, empty.entities[0].metrics![0].extendedMetadata,
    ]).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);

    const raw = modelDoc(
        'google',
        {display_name: '  ', extended_metadata: {hidden: false, group_labels: []}},
        {display_name: 'Line 1\nLine 2', extended_metadata: {desired_direction: 'neutral'}},
        {display_name: ' ', extended_metadata: {hidden: false, group_labels: []}});
    const kept = fromDocument(raw).models[0];
    expect([kept.entities[0].fields[1].displayName, kept.entities[0].fields[1].extendedMetadata])
        .toEqual(['  ', {hidden: false, groupLabels: []}]);
    kept.entities[0].fields[1].extendedMetadata!.groupLabels!.push('mutated');
    expect((raw.entities as any)[0].fields[1].extended_metadata.group_labels).toEqual([]);
    expect([kept.metrics[0].displayName, kept.metrics[0].extendedMetadata])
        .toEqual(['Line 1\nLine 2', {desiredDirection: 'neutral'}]);
    expect([kept.entities[0].metrics![0].displayName, kept.entities[0].metrics![0].extendedMetadata])
        .toEqual([' ', {hidden: false, groupLabels: []}]);
  });

  test('refuses invalid enums, wrong-object keys, bad types, unknown keys, and profile fields with exact messages', () => {
    const loadF = (extra: Extra) => () => loadModels(modelYaml('google', extra));
    const loadM = (extra: Extra) => () => loadModels(modelYaml('google', {}, extra));
    const loadEM = (extra: Extra) => () => loadModels(modelYaml('google', {}, {}, extra));
    const prof = (extra: Extra, expr: unknown = {sql: 'o_amount'}) => yaml.stringify({
      name: 'prod',
      entities: [{name: 'orders', source: BQ_TABLE, fields: [{name: 'amount', expression: expr, ...extra}]}],
    });
    const blockProf = (extra: Extra) => modelYaml('ossie', {}, {}, {}, {
      nonportable_extensions: [{
        vendor_name: 'GOOGLE',
        data: {profiles: [{name: 'prod', entities: [{name: 'orders', source: BQ_TABLE, fields: [{name: 'amount', expression: {sql: 'o_amount'}, ...extra}]}]}]},
      }],
    });

    const cases: Array<[string, () => unknown, string]> = [
      ['bad default_aggregation', loadF({extended_metadata: {default_aggregation: 'total'}}),
        `${LOAD_ERR}field 'orders.amount': 'default_aggregation' of 'extended_metadata' is 'total'; ` +
        `it takes 'sum', 'avg', 'min', 'max', 'count', 'count_distinct', 'median', 'stddev', 'variance' or 'none'`],
      ['bad default_time_granularity', loadF({extended_metadata: {default_time_granularity: 'hour'}}),
        `${LOAD_ERR}field 'orders.amount': 'default_time_granularity' of 'extended_metadata' is 'hour'; ` +
        `it takes 'day', 'week', 'month', 'quarter', 'year' or 'auto'`],
      ['bad desired_direction on model metric', loadM({extended_metadata: {desired_direction: 'up'}}),
        `${LOAD_ERR}metric 'total_sales': 'desired_direction' of 'extended_metadata' is 'up'; ` +
        `it takes 'higher_is_better', 'lower_is_better' or 'neutral'`],
      ['bad desired_direction on entity metric', loadEM({extended_metadata: {desired_direction: 'up'}}),
        `${LOAD_ERR}metric 'orders.entity_sales': 'desired_direction' of 'extended_metadata' is 'up'; ` +
        `it takes 'higher_is_better', 'lower_is_better' or 'neutral'`],
      ['desired_direction on field', loadF({extended_metadata: {desired_direction: 'neutral'}}),
        `${LOAD_ERR}field 'orders.amount': unknown key 'desired_direction' in 'extended_metadata'; it takes ${FIELD_META_KEYS}`],
      ['default_aggregation on model metric', loadM({extended_metadata: {default_aggregation: 'sum'}}),
        `${LOAD_ERR}metric 'total_sales': unknown key 'default_aggregation' in 'extended_metadata'; it takes ${METRIC_META_KEYS}`],
      ['default_time_granularity on model metric', loadM({extended_metadata: {default_time_granularity: 'day'}}),
        `${LOAD_ERR}metric 'total_sales': unknown key 'default_time_granularity' in 'extended_metadata'; it takes ${METRIC_META_KEYS}`],
      ['default_aggregation on entity metric', loadEM({extended_metadata: {default_aggregation: 'sum'}}),
        `${LOAD_ERR}metric 'orders.entity_sales': unknown key 'default_aggregation' in 'extended_metadata'; it takes ${METRIC_META_KEYS}`],
      ['default_time_granularity on entity metric', loadEM({extended_metadata: {default_time_granularity: 'day'}}),
        `${LOAD_ERR}metric 'orders.entity_sales': unknown key 'default_time_granularity' in 'extended_metadata'; it takes ${METRIC_META_KEYS}`],
      ['unknown key in extended_metadata', loadF({extended_metadata: {foo: 'bar'}}),
        `${LOAD_ERR}field 'orders.amount': unknown key 'foo' in 'extended_metadata'; it takes ${FIELD_META_KEYS}`],
      ['non-boolean hidden', loadF({extended_metadata: {hidden: 'true'}}),
        `${LOAD_ERR}field 'orders.amount': 'hidden' of 'extended_metadata' is 'true'; it takes true or false`],
      ['group_labels not a list', loadF({extended_metadata: {group_labels: 'Revenue'}}),
        `${LOAD_ERR}field 'orders.amount': 'group_labels' of 'extended_metadata' is 'Revenue'; it takes a list`],
      ['group_labels non-string entry', loadF({extended_metadata: {group_labels: [42]}}),
        `${LOAD_ERR}field 'orders.amount': entry 1 of 'group_labels' of 'extended_metadata' is 42; it takes a string`],
      ['display_name non-string on field', loadF({display_name: 5}),
        `${LOAD_ERR}field 'orders.amount': 'display_name' is 5; it takes a string`],
      ['display_name null on entity metric', loadEM({display_name: null}),
        `${LOAD_ERR}metric 'orders.entity_sales': 'display_name' is empty; it takes a string`],
      ['extended_metadata string', loadF({extended_metadata: 'bad'}),
        `${LOAD_ERR}field 'orders.amount': 'extended_metadata' is 'bad'; it takes a mapping`],
      ['extended_metadata list', loadM({extended_metadata: []}),
        `${LOAD_ERR}metric 'total_sales': 'extended_metadata' is a list; it takes a mapping`],
      ['profile file field display_name', () => loadProfileFile(prof({display_name: 'Amount'}), 'prod'),
        `profile 'prod': entity 'orders': field 'amount' sets 'display_name', ${NOT_ALLOWED}`],
      ['profile file field extended_metadata', () => loadProfileFile(prof({extended_metadata: {hidden: true}}), 'prod'),
        `profile 'prod': entity 'orders': field 'amount' sets 'extended_metadata', ${NOT_ALLOWED}`],
      ['GOOGLE-block profile field display_name', () => loadModels(blockProf({display_name: 'Amount'})),
        `${LOAD_ERR}model 'sales': profile 'prod': entity 'orders': field 'amount' sets 'display_name', ${NOT_ALLOWED}`],
      ['GOOGLE-block profile field extended_metadata', () => loadModels(blockProf({extended_metadata: {hidden: true}})),
        `${LOAD_ERR}model 'sales': profile 'prod': entity 'orders': field 'amount' sets 'extended_metadata', ${NOT_ALLOWED}`],
    ];
    for (const [label, run, expected] of cases) expect(errorOf(run), label).toBe(expected);

    withOssie03('0', () => {
      for (const extra of [{display_name: 'Amount'}, {extended_metadata: {hidden: true}}]) {
        const key = Object.keys(extra)[0];
        expect(errorOf(() => loadProfileFile(prof(extra, 'o_amount'), 'prod'))).toBe(
            `profile 'prod': entity 'orders': field 'amount': unknown key '${key}'; it takes 'name' and 'expression'`);
      }
    });

    expect(errorOf(loadF({bogus: 1}))).toContain(
        "it takes 'name', 'expression', 'datatype', 'description', 'label', 'display_name', " +
        "'dimension', 'ai_context', 'extended_metadata' and 'nonportable_extensions'");
    expect(errorOf(loadM({bogus: 1}))).toContain(
        "it takes 'name', 'expression', 'datatype', 'description', 'display_name', " +
        "'ai_context', 'extended_metadata', 'nonportable_extensions' and 'entity'");
    expect(errorOf(loadEM({bogus: 1}))).toContain(
        "it takes 'name', 'expression', 'datatype', 'description', 'display_name', " +
        "'ai_context', 'extended_metadata' and 'nonportable_extensions'");
  });

  test('resolveInheritance carries displayName and extendedMetadata to subtypes and validate refuses redeclaration', () => {
    const build = (subExtra: Extra = {}) => loadModels(yaml.stringify({
      version: '0.3.0.dev0/google',
      name: 'sales',
      entities: [
        {name: 'party', abstract: true, fields: [{name: 'id', display_name: 'Party ID', extended_metadata: {hidden: true, group_labels: ['Keys']}}]},
        {name: 'customer', extends: ['party'], source: BQ_TABLE, primary_key: ['id'], fields: [{name: 'id', expression: {sql: 'c_id'}, ...subExtra}]},
      ],
    })).models[0];

    const id = resolveInheritance(build()).model.entities.find(e => e.name === 'customer')!.fields[0];
    expect([id.displayName, id.extendedMetadata]).toEqual(['Party ID', {hidden: true, groupLabels: ['Keys']}]);

    for (const [extra, authored] of [
      [{display_name: 'Customer ID'}, 'display_name'],
      [{extended_metadata: {hidden: false}}, 'extended_metadata'],
    ] as const) {
      expect(validatePushRequirements([{document: 'sales.yaml', model: build(extra)}])).toEqual([
        `entity 'customer' in model 'sales' (sales.yaml): field 'id' is inherited, so ` +
        `remove '${authored}'; a subtype may only rebind an inherited field.`,
      ]);
    }
  });
});

describe('CLI smoke checks for 0.3.0 display_name and extended_metadata', () => {
  let dir = '', cwd = '';
  afterEach(() => {
    if (cwd) process.chdir(cwd);
    if (dir) fs.rmSync(dir, {recursive: true, force: true});
    dir = cwd = '';
    mock.restore();
  });

  test('push --validate-only and kcmd profiles refuse display_name and extended_metadata when KCMD_OSSIE_0_3_KC_METADATA is off, accept them when on, and report invalid metadata', async () => {
    cwd = process.cwd();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-ossie03-meta-'));
    process.chdir(dir);
    fs.writeFileSync(path.join(dir, 'catalog.yaml'), 'scope: semantic-model.test-project.us.sales_eg\n');
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'sales_eg');
    fs.mkdirSync(eg, {recursive: true});
    spyOn(ApiContext, 'default').mockReturnValue(TEST_API_CONTEXT);
    passCatalogPreflight(); passGraphChecks(); passSourceCheck();
    spyOn(console, 'log').mockImplementation(() => {});
    spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    const errs = () => errSpy.mock.calls.map(c => c.join(' ')).join('\n');

    fs.writeFileSync(path.join(eg, 'sales.yaml'), modelYaml(
        'google',
        {display_name: 'Sales Amount', extended_metadata: {default_aggregation: 'sum'}},
        {display_name: 'Total Sales', extended_metadata: {desired_direction: 'higher_is_better'}},
        {display_name: 'Order Sales', extended_metadata: {hidden: false}}));
    fs.writeFileSync(path.join(eg, 'sales.profile.prod.yaml'), yaml.stringify({
      name: 'prod',
      entities: [{name: 'orders', source: BQ_TABLE, primary_key: ['o_id'], fields: [
        {name: 'o_id', expression: {sql: 'o_id'}}, {name: 'amount', expression: {sql: 'o_amount'}},
      ]}],
    }));
    await withOssie03KcMetadata(undefined, async () => {
      expect([await push({validateOnly: true}), await profiles()]).toEqual([1, 1]);
      expect(errs()).toContain("Knowledge Catalog cannot store these parts of model 'sales' yet");
      expect(errs()).toContain("field 'orders.amount' sets 'display_name' and 'extended_metadata'");
      expect(errs()).toContain("metric 'orders.entity_sales' sets 'display_name' and 'extended_metadata'");
      expect(errs()).toContain("metric 'total_sales' sets 'display_name' and 'extended_metadata'");
      expect(errs()).not.toContain('KCMD_OSSIE_0_3_KC_METADATA');
    });

    await withOssie03KcMetadata('1', async () => {
      errSpy.mockClear();
      expect([await push({validateOnly: true}), await profiles()]).toEqual([0, 0]);
      expect(errs()).toBe('');
    });

    fs.writeFileSync(path.join(eg, 'sales.profile.prod.yaml'), yaml.stringify({
      name: 'prod',
      entities: [{name: 'orders', source: BQ_TABLE, fields: [{name: 'amount', display_name: 'Amount', expression: {sql: 'o_amount'}}]}],
    }));
    errSpy.mockClear();
    expect(await profiles()).toBe(1);
    expect(errs()).toContain("field 'amount' sets 'display_name', which a profile may not set");

    fs.writeFileSync(path.join(eg, 'sales.yaml'), modelYaml('google', {extended_metadata: {desired_direction: 'neutral'}}));
    errSpy.mockClear();
    expect(await push({validateOnly: true})).toBe(1);
    expect(errs()).toContain("unknown key 'desired_direction' in 'extended_metadata'");
  });
});
