// Tests for 0.3.0 `--transpile` (fields, entity-scoped and model-level metrics,
// BigQuery sibling and vanilla GOOGLE-block profiles, `source.<column>`
// shadowing, `AGG(E.m)` expansion), push/profiles `--transpile` advice, and
// KCMD_OSSIE_0_3=0 parity (b/591942968 PR 2).

import {afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'yaml';

import {ApiContext} from '../../../src/libts/gcp/context';
import {generatePropertyGraph} from '../../../src/libts/semantic/bigquery';
import {importSemanticModelYaml} from '../../../src/libts/semantic/import_model';
import {loadModels} from '../../../src/libts/semantic/loader';
import {appliedProfileWarnings, applyProfile, applyProfileFile, loadProfileFile, profileForDocument, transpileAdvice, transpilesSomething} from '../../../src/libts/semantic/resolve_profiles';
import {createSemanticRuntimes} from '../../../src/libts/semantic/runtime/runtime';
import {loadSqlEngine} from '../../../src/libts/semantic/sql_parser';
import {bigQueryTranslation, transpileModel} from '../../../src/libts/semantic/transpile';
import {importModel, profiles as runProfilesCmd} from '../../../src/tool/commands';
import {pinOssie03, withOssie03} from '../ossie03';
import {CTX, runPush, writeScope} from '../../tool/two_phase/harness';

pinOssie03('1');
beforeAll(loadSqlEngine);

const BQ = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
const SP = (t: string) => `spanner.googleapis.com/projects/p/instances/i/databases/db/tables/${t}`;
const BQ_GRAPH = 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';

const dExpr = (dialect: string, expression: string) => ({nonportable_dialects: [{dialect, expression}]});
const bq = (e: string) => dExpr('BIGQUERY', e);
const fld = (name: string, expression?: Record<string, unknown>) =>
    expression ? {name, expression} : {name};
const ent = (name: string, extra: Record<string, unknown> = {}) => ({
  name, source: BQ(name), primary_key: ['id'],
  fields: [fld('id', {sql: 'o_id', ...bq('o_id')}), fld('amount', {sql: 'o_amt', ...bq('o_amt')})],
  ...extra,
});
const doc = (flavor: 'ossie'|'google', overrides: Record<string, unknown> = {}) => ({
  version: flavor === 'ossie' ? '0.3.0.dev0' : '0.3.0.dev0/google',
  name: 'retail',
  [flavor === 'ossie' ? 'datasets' : 'entities']: [ent('orders')],
  ...overrides,
});
const toYaml = (o: Record<string, unknown>) => yaml.stringify(o, {lineWidth: 0});
const bqEntry = (node: any) =>
    node?.expression?.nonportable_dialects?.find((d: any) => d.dialect === 'BIGQUERY')?.expression;

describe('0.3.0 --transpile across model, entity metrics, sibling and vanilla block profiles', () => {
  test('adds BIGQUERY to nonportable_dialects from sql and vendor/quoted-ANSI, skips BIGQUERY/unquoted ANSI and Spanner', async () => {
    const model = doc('google', {
      entities: [ent('orders', {
        fields: [
          fld('id', {sql: 'o_id', ...bq('o_id')}),
          fld('order_month', {sql: "DATE_TRUNC('month', order_date)"}),
          fld('dow', {sql: 'EXTRACT(DAYOFWEEK FROM order_date)'}),
          fld('hours_elapsed', {sql: 'DATEDIFF(hour, start_at, end_at)'}),
          fld('sql_over_quoted_ansi', {sql: "DATE_TRUNC('day', ts)", ...dExpr('ANSI_SQL', '"ts"')}),
          fld('sql_over_sf', {sql: 'LOWER(code)', ...dExpr('SNOWFLAKE', 'UPPER(code)')}),
          fld('sf_only', dExpr('SNOWFLAKE', 'IFF(TRUE, o_id, 0)')),
          fld('quoted_ansi_only', dExpr('ANSI_SQL', '"o_id"')),
          fld('plain_ansi', {sql: 'UPPER(code)', ...dExpr('ANSI_SQL', 'code')}),
          fld('amount', {sql: 'o_amt', ...bq('o_amt')}),
        ],
        metrics: [
          {name: 'total', expression: {sql: 'SUM(amount)'}},
          {name: 'gross_sum', expression: {sql: 'SUM(source.gross)'}},
          {name: 'already_bq', expression: {sql: 'COUNT(id)', ...bq('COUNT(o_id)')}},
        ],
      })],
      metrics: [{name: 'm_direct', expression: {sql: 'SUM(orders.amount)'}}],
    });
    const prodProfile = {
      fileName: 'retail.profile.prod.yaml',
      content: toYaml({
        name: 'prod',
        entities: [{
          name: 'orders', source: BQ('orders_prod'),
          fields: [
            fld('id', bq('p_id')),
            fld('order_month', {sql: "DATE_TRUNC('week', prod_date)"}),
            fld('plain_ansi', dExpr('ANSI_SQL', 'prod_code')),
            fld('amount', bq('p_amt')),
          ],
          fields_exclude: ['dow', 'hours_elapsed', 'sql_over_quoted_ansi', 'sql_over_sf', 'sf_only', 'quoted_ansi_only'],
        }],
      }),
    };
    const spProfile = {
      fileName: 'retail.profile.sp.yaml',
      content: toYaml({
        name: 'sp',
        entities: [{
          name: 'orders', source: SP('orders_sp'),
          fields: [
            fld('id', dExpr('SPANNER', 's_id')),
            fld('order_month', {sql: "DATE_TRUNC('month', sp_date)"}),
            fld('plain_ansi', dExpr('SPANNER', 's_code')),
            fld('amount', dExpr('SPANNER', 's_amt')),
          ],
          fields_exclude: ['dow', 'hours_elapsed', 'sql_over_quoted_ansi', 'sql_over_sf', 'sf_only', 'quoted_ansi_only'],
        }],
      }),
    };

    const res = await importSemanticModelYaml(toYaml(model), {
      flavor: 'google', strict: true, transpile: true,
      profileFiles: [prodProfile, spProfile],
    });
    expect(res.errors).toEqual([]);
    expect(res.files.map(f => f.fileName)).toEqual([
      'retail.yaml', 'retail.profile.prod.yaml', 'retail.profile.sp.yaml',
    ]);
    const out = yaml.parse(res.files[0].content);
    const fields = new Map<string, any>(out.entities[0].fields.map((f: any) => [f.name, f]));
    expect(bqEntry(fields.get('order_month'))).toBe('DATE_TRUNC(order_date, MONTH)');
    expect(fields.get('order_month').expression.sql).toBe("DATE_TRUNC('month', order_date)");
    expect(bqEntry(fields.get('dow'))).toBe('MOD(EXTRACT(DAYOFWEEK FROM order_date) + 5, 7) + 1');
    expect(res.warnings.join('\n')).not.toContain('Sunday as 1');
    expect(bqEntry(fields.get('hours_elapsed')))
        .toBe('DATE_DIFF(DATE_TRUNC(end_at, HOUR), DATE_TRUNC(start_at, HOUR), HOUR)');
    expect(bqEntry(fields.get('sql_over_quoted_ansi'))).toBe('DATE_TRUNC(ts, DAY)');
    expect(bqEntry(fields.get('sql_over_sf'))).toBe('LOWER(code)');
    expect(fields.get('sql_over_sf').expression.nonportable_dialects.map((d: any) => d.dialect))
        .toEqual(['SNOWFLAKE', 'BIGQUERY']);
    expect(bqEntry(fields.get('sf_only'))).toBe('IF(TRUE, o_id, 0)');
    expect(bqEntry(fields.get('quoted_ansi_only'))).toBe('`o_id`');
    expect(bqEntry(fields.get('plain_ansi'))).toBeUndefined();

    const eMetrics = new Map<string, any>(out.entities[0].metrics.map((m: any) => [m.name, m]));
    expect(bqEntry(eMetrics.get('total'))).toBe('SUM(amount)');
    expect(bqEntry(eMetrics.get('gross_sum'))).toBe('SUM(gross)');
    expect(eMetrics.get('gross_sum').expression.sql).toBe('SUM(source.gross)');
    expect(bqEntry(eMetrics.get('already_bq'))).toBe('COUNT(o_id)');
    expect(bqEntry(out.metrics[0])).toBe('SUM(orders.amount)');

    // BigQuery sibling profile translated; Spanner sibling profile untouched verbatim.
    const prodOut = yaml.parse(res.files[1].content);
    expect(bqEntry(prodOut.entities[0].fields[1])).toBe('DATE_TRUNC(prod_date, ISOWEEK)');
    expect(prodOut.entities[0].fields[1].expression.sql).toBe("DATE_TRUNC('week', prod_date)");
    expect(bqEntry(prodOut.entities[0].fields[2])).toBeUndefined();
    expect(res.files[2].content).toBe(spProfile.content);
  });

  test('translates vanilla 0.3.0 GOOGLE-block object profiles in place and handles flavor conversions with --transpile', async () => {
    const bqBlock = {
      name: 'prod',
      entities: [{name: 'orders', source: BQ('orders_prod'), fields: [
        fld('id', {sql: 'o_id', ...bq('o_id')}),
        fld('order_month', {sql: "DATE_TRUNC('month', prod_date)"}),
      ]}],
    };
    const spBlock = {
      name: 'sp',
      entities: [{name: 'orders', source: SP('orders_sp'), fields: [
        fld('id', dExpr('SPANNER', 'o_id')),
        fld('order_month', {sql: "DATE_TRUNC('month', sp_date)"}),
      ]}],
    };
    const vanilla = doc('ossie', {
      nonportable_extensions: [{vendor_name: 'GOOGLE', data: {profiles: [bqBlock, spBlock]}}],
      datasets: [ent('orders', {
        fields: [fld('id', {sql: 'o_id', ...bq('o_id')}), fld('order_month', {sql: "DATE_TRUNC('month', d)"})],
      })],
    });
    const sameFlavor = await importSemanticModelYaml(toYaml(vanilla), {
      flavor: 'ossie', strict: true, transpile: true,
    });
    expect(sameFlavor.errors).toEqual([]);
    const vOut = yaml.parse(sameFlavor.files[0].content);
    const blockData = vOut.nonportable_extensions[0].data;
    expect(typeof blockData).toBe('object');
    expect(bqEntry(blockData.profiles[0].entities[0].fields[1])).toBe('DATE_TRUNC(prod_date, MONTH)');
    expect(bqEntry(blockData.profiles[1].entities[0].fields[1])).toBeUndefined();
    expect(loadModels(sameFlavor.files[0].content).models[0].profiles?.length).toBe(2);

    // Vanilla -> Google with --transpile extracts profile files and translates BigQuery profile.
    const toGoogle = await importSemanticModelYaml(toYaml(vanilla), {
      flavor: 'google', strict: true, transpile: true,
    });
    expect(toGoogle.errors).toEqual([]);
    expect(toGoogle.files.map(f => f.fileName)).toEqual([
      'retail.yaml', 'retail.profile.prod.yaml', 'retail.profile.sp.yaml',
    ]);
    expect(bqEntry(yaml.parse(toGoogle.files[1].content).entities[0].fields[1]))
        .toBe('DATE_TRUNC(prod_date, MONTH)');
    expect(bqEntry(yaml.parse(toGoogle.files[2].content).entities[0].fields[1])).toBeUndefined();

    // Google + sibling profiles -> Vanilla with --transpile embeds profiles and translates BigQuery profile.
    const googleModel = doc('google', {
      entities: [ent('orders', {
        fields: [fld('id', {sql: 'o_id', ...bq('o_id')}), fld('order_month', {sql: "DATE_TRUNC('month', d)"})],
      })],
    });
    const toOssie = await importSemanticModelYaml(toYaml(googleModel), {
      flavor: 'ossie', strict: true, transpile: true,
      profileFiles: [
        {fileName: 'retail.profile.prod.yaml', content: toYaml(bqBlock)},
        {fileName: 'retail.profile.sp.yaml', content: toYaml(spBlock)},
      ],
    });
    expect(toOssie.errors).toEqual([]);
    expect(toOssie.files.map(f => f.fileName)).toEqual(['retail.yaml']);
    const ossieOut = yaml.parse(toOssie.files[0].content);
    const ossieProfiles = ossieOut.nonportable_extensions[0].data.profiles;
    expect(bqEntry(ossieOut.datasets[0].fields[1])).toBe('DATE_TRUNC(d, MONTH)');
    expect(bqEntry(ossieProfiles[0].entities[0].fields[1])).toBe('DATE_TRUNC(prod_date, MONTH)');
    expect(bqEntry(ossieProfiles[1].entities[0].fields[1])).toBeUndefined();

    // Re-running --transpile on already-transpiled outputs is idempotent in both flavors.
    const ossieAgain = await importSemanticModelYaml(toOssie.files[0].content, {
      flavor: 'ossie', strict: true, transpile: true,
    });
    expect(ossieAgain.errors).toEqual([]);
    expect(ossieAgain.files[0].content).toBe(toOssie.files[0].content);
    const googleAgain = await importSemanticModelYaml(toGoogle.files[0].content, {
      flavor: 'google', strict: true, transpile: true,
      profileFiles: toGoogle.files.slice(1),
    });
    expect(googleAgain.errors).toEqual([]);
    expect(googleAgain.files).toEqual(toGoogle.files);

    // Third-party 0.3.0.dev0 -> both flavors with --transpile expands AGG(E.m), loads, and generates DDL.
    // Uses strict: false and generatePropertyGraph because push validation for model-level AGG(E.m) lands in b/591942009 PR 2.
    const tp = toYaml(doc('ossie', {
      datasets: [ent('orders', {
        fields: [fld('id', {sql: 'o_id'}), fld('amount', {sql: 'o_amt'})],
        metrics: [{name: 'total', expression: {sql: 'SUM(amount)'}}],
      })],
      metrics: [{name: 'rev', expression: {sql: 'AGG(orders.total)'}}],
    }));
    for (const flavor of ['ossie', 'google'] as const) {
      const r = await importSemanticModelYaml(tp, {flavor, strict: false, transpile: true});
      expect([flavor, r.errors]).toEqual([flavor, []]);
      const parsed = yaml.parse(r.files[0].content);
      expect(bqEntry(parsed.metrics[0])).toBe('(SUM(orders.amount))');
      expect(parsed.metrics[0].expression.sql).toBe('AGG(orders.total)');
      const loaded = loadModels(r.files[0].content).models[0];
      expect(loaded.version).toBe(flavor === 'ossie' ? '0.3.0.dev0' : '0.3.0.dev0/google');
      expect(generatePropertyGraph(loaded, {graphName: 'p.d.g'}).ddl)
          .toContain('MEASURE((SUM(o_amt))) AS rev');
    }
  });
});

describe('0.3.0 entity-scoped source.<column> shadowing and AGG(E.m) warnings', () => {
  type ShadowCase = {
    label: string;
    entities: Array<Record<string, unknown>>;
    profiles?: Array<Record<string, unknown>>;
    wantBq?: string;
    warnIncludes?: string;
    expectsStrictError?: boolean;
  };
  const metricGross = {name: 'total', expression: {sql: 'SUM(source.gross)'}};
  const baseFields = [fld('id', {sql: 'o_id', ...bq('o_id')})];
  const logicalOrders = {name: 'orders', primary_key: ['id'], fields: [fld('id'), fld('gross')], metrics: [metricGross]};

  const shadowCases: ShadowCase[] = [
    {label: 'no field named gross', entities: [ent('orders', {fields: baseFields, metrics: [metricGross]})], wantBq: 'SUM(gross)'},
    {label: 'field gross bound to BIGQUERY gross', entities: [ent('orders', {fields: [...baseFields, fld('gross', bq('gross'))], metrics: [metricGross]})], wantBq: 'SUM(gross)'},
    {label: 'field gross bound to sql gross', entities: [ent('orders', {fields: [...baseFields, fld('gross', {sql: 'gross'})], metrics: [metricGross]})], wantBq: 'SUM(gross)'},
    {label: 'field gross bound to sql gross with trailing comment', entities: [ent('orders', {fields: [...baseFields, fld('gross', {sql: 'gross -- raw'})], metrics: [metricGross]})], wantBq: 'SUM(gross)'},
    {label: 'field gross bound to BIGQUERY gross with block comment', entities: [ent('orders', {fields: [...baseFields, fld('gross', bq('/* c */ gross'))], metrics: [metricGross]})], wantBq: 'SUM(gross)'},
    {label: 'logical entity with unbound gross in model, bound to gross in BQ profile',
     entities: [logicalOrders],
     profiles: [{name: 'prod', entities: [{name: 'orders', source: BQ('o_p'), fields: [fld('id', bq('o_id')), fld('gross', bq('gross'))]}]}],
     wantBq: 'SUM(gross)'},
    {label: 'logical entity with unbound gross and no profiles',
     entities: [logicalOrders], warnIncludes: "shadows column 'gross'"},
    {label: 'logical entity with unbound gross and Spanner-only profile',
     entities: [logicalOrders],
     profiles: [{name: 'sp', entities: [{name: 'orders', source: SP('o_sp'), fields: [fld('id', dExpr('SPANNER', 'o_id')), fld('gross', dExpr('SPANNER', 'gross'))]}]}],
     warnIncludes: "shadows column 'gross'"},
    {label: 'logical entity with unbound gross and BQ profile excluding metric',
     entities: [logicalOrders],
     profiles: [{name: 'prod', metrics_exclude: ['orders.total'], entities: [{name: 'orders', source: BQ('o_p'), fields: [fld('id', bq('o_id')), fld('gross', bq('gross'))]}]}],
     warnIncludes: "shadows column 'gross'"},
    {label: 'logical entity with unbound gross and active BQ profile leaving gross unbound',
     entities: [logicalOrders],
     profiles: [{name: 'prod', entities: [{name: 'orders', source: BQ('o_p'), fields: [fld('id', bq('o_id'))]}]}],
     warnIncludes: "shadows column 'gross'", expectsStrictError: true},
    {label: 'bound entity with unbound gross in model (shadows on model table even when BQ profile binds gross)',
     entities: [ent('orders', {fields: [...baseFields, fld('gross')], metrics: [metricGross]})],
     profiles: [{name: 'prod', entities: [{name: 'orders', source: BQ('o_p'), fields: [fld('id', bq('o_id')), fld('gross', bq('gross'))]}]}],
     warnIncludes: "shadows column 'gross'"},
    {label: 'Spanner-bound entity with SPANNER gross_sp and BQ profile binding gross',
     entities: [ent('orders', {source: SP('o_sp'), fields: [fld('id', dExpr('SPANNER', 'o_id')), fld('gross', dExpr('SPANNER', 'gross_sp'))], metrics: [metricGross]})],
     profiles: [{name: 'prod', entities: [{name: 'orders', source: BQ('o_p'), fields: [fld('id', bq('o_id')), fld('gross', bq('gross'))]}]}],
     wantBq: 'SUM(gross)'},
    {label: 'Spanner-bound entity with unbound gross and BQ profile binding gross',
     entities: [ent('orders', {source: SP('o_sp'), fields: [fld('id', dExpr('SPANNER', 'o_id')), fld('gross')], metrics: [metricGross]})],
     profiles: [{name: 'prod', entities: [{name: 'orders', source: BQ('o_p'), fields: [fld('id', bq('o_id')), fld('gross', bq('gross'))]}]}],
     wantBq: 'SUM(gross)'},
    {label: 'logical entity with sql gross_usd rebound to gross in BQ profile',
     entities: [{name: 'orders', primary_key: ['id'], fields: [fld('id'), fld('gross', {sql: 'gross_usd'})], metrics: [metricGross]}],
     profiles: [{name: 'prod', entities: [{name: 'orders', source: BQ('o_p'), fields: [fld('id', bq('o_id')), fld('gross', bq('gross'))]}]}],
     wantBq: 'SUM(gross)'},
    {label: 'field gross bound to gross_usd only in Spanner profile',
     entities: [ent('orders', {fields: [...baseFields, fld('gross', bq('gross'))], metrics: [metricGross]})],
     profiles: [{name: 'sp', entities: [{name: 'orders', source: SP('o_sp'), fields: [fld('id', dExpr('SPANNER', 'o_id')), fld('gross', dExpr('SPANNER', 'gross_sp'))]}]}],
     wantBq: 'SUM(gross)'},
    {label: 'BQ profile rebinds gross but excludes metric orders.total',
     entities: [ent('orders', {fields: [...baseFields, fld('gross', bq('gross'))], metrics: [metricGross]})],
     profiles: [{name: 'prod', metrics_exclude: ['orders.total'], entities: [{name: 'orders', source: BQ('o_p'), fields: [fld('id', bq('o_id')), fld('gross', bq('gross_usd'))]}]}],
     wantBq: 'SUM(gross)'},
    {label: 'BQ profile rebinds gross but excludes all metrics (*)',
     entities: [ent('orders', {fields: [...baseFields, fld('gross', bq('gross'))], metrics: [metricGross]})],
     profiles: [{name: 'prod', metrics_exclude: '*', entities: [{name: 'orders', source: BQ('o_p'), fields: [fld('id', bq('o_id')), fld('gross', bq('gross_usd'))]}]}],
     wantBq: 'SUM(gross)'},
    {label: 'child rebinds concrete parent gross_usd back to gross',
     entities: [
       ent('base', {fields: [...baseFields, fld('gross', bq('gross_usd'))]}),
       ent('orders', {extends: ['base'], fields: [...baseFields, fld('gross', bq('gross'))], metrics: [metricGross]}),
     ], wantBq: 'SUM(gross)'},
    {label: 'BQ profile excludes field gross via fields_exclude (shadows in profile)',
     entities: [ent('orders', {fields: [...baseFields, fld('gross', bq('gross'))], metrics: [metricGross]})],
     profiles: [{name: 'prod', entities: [{name: 'orders', source: BQ('o_p'), fields: [fld('id', bq('o_id'))], fields_exclude: ['gross']}]}],
     warnIncludes: "shadows column 'gross'"},
    {label: 'shadowed in model file by BIGQUERY gross_usd',
     entities: [ent('orders', {fields: [...baseFields, fld('gross', bq('gross_usd'))], metrics: [metricGross]})],
     warnIncludes: "shadows column 'gross'"},
    {label: 'shadowed in model file by sql-only gross_usd',
     entities: [ent('orders', {fields: [...baseFields, fld('gross', {sql: 'gross_usd'})], metrics: [metricGross]})],
     warnIncludes: "shadows column 'gross'"},
    {label: 'shadowed in model file by computed expression',
     entities: [ent('orders', {fields: [...baseFields, fld('gross', bq('a - b'))], metrics: [metricGross]})],
     warnIncludes: "shadows column 'gross'"},
    {label: 'shadowed by inherited field on concrete parent',
     entities: [
       ent('base', {fields: [...baseFields, fld('gross', bq('1 + 1'))]}),
       ent('orders', {extends: ['base'], fields: baseFields, metrics: [metricGross]}),
     ], warnIncludes: "shadows column 'gross'"},
    {label: 'shadowed in BigQuery profile running the metric',
     entities: [ent('orders', {fields: [...baseFields, fld('gross', bq('gross'))], metrics: [metricGross]})],
     profiles: [{name: 'prod', entities: [{name: 'orders', source: BQ('o_p'), fields: [fld('id', bq('o_id')), fld('gross', bq('gross_usd'))]}]}],
     warnIncludes: "shadows column 'gross'"},
    {label: 'shadowed on concrete ancestor in BigQuery profile',
     entities: [
       {name: 'base', primary_key: ['id'], fields: [fld('id'), fld('gross')]},
       {name: 'orders', extends: ['base'], fields: [], metrics: [metricGross]},
     ],
     profiles: [{name: 'prod', entities: [
       {name: 'base', source: BQ('b_p'), fields: [fld('id', bq('o_id')), fld('gross', bq('1 + 1'))]},
       {name: 'orders', source: BQ('o_p'), fields: [fld('id', bq('o_id'))]},
     ]}],
     warnIncludes: "shadows column 'gross'"},
    {label: 'multi-path inheritance in BigQuery profile: more-specific D overrides C gross',
     entities: [
       {name: 'C', primary_key: ['id'], fields: [fld('id'), fld('gross')]},
       {name: 'D', extends: ['C'], fields: []},
       {name: 'orders', extends: ['C', 'D'], fields: [], metrics: [metricGross]},
     ],
     profiles: [{name: 'prod', entities: [
       {name: 'C', source: BQ('c_p'), fields: [fld('id', bq('o_id')), fld('gross', bq('gross'))]},
       {name: 'D', source: BQ('d_p'), fields: [fld('id', bq('o_id')), fld('gross', bq('1 + 1'))]},
       {name: 'orders', source: BQ('o_p'), fields: [fld('id', bq('o_id'))]},
     ]}],
     warnIncludes: "shadows column 'gross'"},
    {label: 'entity declares field named source',
     entities: [ent('orders', {fields: [...baseFields, fld('source', bq('src_col'))], metrics: [metricGross]})],
     warnIncludes: "field 'source' takes precedence", expectsStrictError: true},
  ];

  test.each(shadowCases)('$label', async ({entities, profiles, wantBq, warnIncludes, expectsStrictError}) => {
    const res = await importSemanticModelYaml(toYaml(doc('google', {entities})), {
      flavor: 'google', strict: true, transpile: true,
      profileFiles: (profiles ?? []).map(p => ({fileName: `retail.profile.${p.name}.yaml`, content: toYaml(p)})),
    });
    if (warnIncludes) {
      expect(res.warnings.some(w => w.includes("metric 'orders.total'") && w.includes(warnIncludes))).toBe(true);
      if (expectsStrictError) {
        expect(res.errors.length).toBeGreaterThan(0);
      } else {
        expect(res.errors).toEqual([]);
        const orders = yaml.parse(res.files[0].content).entities.find((e: any) => e.name === 'orders');
        expect(bqEntry(orders.metrics[0])).toBeUndefined();
      }
    } else {
      expect(res.errors).toEqual([]);
      const orders = yaml.parse(res.files[0].content).entities.find((e: any) => e.name === 'orders');
      expect(bqEntry(orders.metrics[0])).toBe(wantBq);
    }
  });

  test('expands AGG(E.m) with inherited fields and reserved entity names, and warns on unexpandable AGG calls', async () => {
    const model = doc('ossie', {
      datasets: [
        ent('base', {fields: [fld('id', bq('b_id')), fld('inherited_amt', bq('i_amt'))]}),
        ent('Order', {
          extends: ['base'],
          fields: [fld('id', bq('o_id')), fld('amount', bq('o_amt'))],
          metrics: [
            {name: 'total', expression: {sql: 'SUM(amount) + SUM(inherited_amt)'}},
            {name: 'med', expression: {sql: 'MEDIAN(amount)'}},
            {name: 'by_src', expression: {sql: 'SUM(source.raw_amt)'}},
            {name: 'by_agg', expression: {sql: 'AGG(source.rev)'}},
            {name: 'cnt', expression: {sql: 'COUNT(*)'}},
            {name: 'bq_only', expression: bq('SUM(amount)')},
            {name: 'bad_fn', expression: {sql: 'APPROX_PERCENTILE(amount, 0.123456)'}},
          ],
        }),
      ],
      metrics: [
        {name: 'ok_agg', expression: {sql: 'AGG("ORDER".total)'}},
        {name: 'ok_med', expression: {sql: 'AGG("ORDER".med)'}},
        {name: 'skip_src', entity: 'Order', expression: {sql: 'AGG("ORDER".by_src)'}},
        {name: 'skip_agg', entity: 'Order', expression: {sql: 'AGG("ORDER".by_agg)'}},
        {name: 'skip_cnt', entity: 'Order', expression: {sql: 'AGG("ORDER".cnt)'}},
        {name: 'skip_nosql', entity: 'Order', expression: {sql: 'AGG("ORDER".bq_only)'}},
        {name: 'skip_now', entity: 'Order', expression: {sql: 'AGG("ORDER".bad_fn)'}},
      ],
    });
    const res = await importSemanticModelYaml(toYaml(model), {
      flavor: 'google', strict: false, transpile: true,
    });
    expect(res.errors).toEqual([]);
    const out = yaml.parse(res.files[0].content);
    const byName = new Map<string, any>(out.metrics.map((m: any) => [m.name, m]));
    expect(bqEntry(byName.get('ok_agg'))).toBe('(SUM(`Order`.amount) + SUM(`Order`.inherited_amt))');
    expect(byName.get('ok_agg').expression.sql).toBe('AGG("ORDER".total)');
    expect(bqEntry(byName.get('ok_med'))).toBe('(APPROX_QUANTILES(`Order`.amount, 100)[OFFSET(50)])');
    expect(res.warnings.some(w => w.includes("metric 'ok_med'") && w.includes('APPROX_QUANTILES'))).toBe(true);

    for (const [mName, aggText] of [
      ['skip_src', 'AGG("ORDER".by_src)'],
      ['skip_agg', 'AGG("ORDER".by_agg)'],
      ['skip_cnt', 'AGG("ORDER".cnt)'],
      ['skip_nosql', 'AGG("ORDER".bq_only)'],
      ['skip_now', 'AGG("ORDER".bad_fn)'],
    ]) {
      expect(bqEntry(byName.get(mName))).toBeUndefined();
      expect(res.warnings.some(w => w.includes(`metric '${mName}'`) && w.includes(aggText))).toBe(true);
    }
  });
});

describe('0.3.0 push/profiles --transpile advice and flag-off parity', () => {
  let dir = '';
  let prevCwd = '';
  beforeEach(() => {
    prevCwd = process.cwd();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-03-transpile-'));
    process.chdir(dir);
  });
  afterEach(() => {
    mock.restore();
    process.chdir(prevCwd);
    fs.rmSync(dir, {recursive: true, force: true});
  });

  test('push and profiles advise --transpile on sql-only field/metrics, name blocking error, and clear after running import --transpile', async () => {
    const model = (depTarget?: string) => toYaml(doc('google', {
      ...(depTarget ? {deployments: [{name: 'g', target: depTarget}]} : {}),
      entities: [ent('orders', {
        fields: [fld('id', {sql: 'o_id', ...bq('o_id')}), fld('amount', {sql: 'o_amt'})],
        metrics: [{name: 'total', expression: {sql: 'SUM(amount)'}}],
      })],
      metrics: [{name: 'rev', expression: {sql: 'SUM(orders.amount)'}}],
    }));
    const cmd = "add one with 'kcmd import <file> --input first-party --flavor google --transpile'";

    // 1. Clean catalog-only push gives advice on field, entity metric, and model metric.
    writeScope(dir, {noModel: true, files: {'retail.yaml': model()}});
    const clean = await runPush({}, {validateOnly: true});
    expect(clean.code).toBe(0);
    expect(clean.warnings.some(w => w.includes("field 'orders.amount'") && w.includes(cmd))).toBe(true);
    expect(clean.warnings.some(w => w.includes("metric 'orders.total'") && w.includes(cmd))).toBe(true);
    expect(clean.warnings.some(w => w.includes("metric 'rev'") && w.includes(cmd))).toBe(true);

    // 2. When import would stop (bad deployment target), advice names the first error.
    writeScope(dir, {noModel: true, files: {'retail.yaml': model('not_a_target')}});
    const blocked = await runPush({}, {validateOnly: true});
    expect(blocked.code).toBe(1);
    expect(blocked.warnings.some(w =>
        w.includes("field 'orders.amount'") &&
        w.includes(`${cmd} after fixing this: Model 'retail': deployment 'g' targets 'not_a_target'`))).toBe(true);

    // 3. Fixing the target and running CLI `importModel(..., {transpile: true})` clears advice on push.
    writeScope(dir, {noModel: true, files: {'retail.yaml': model(BQ_GRAPH)}});
    spyOn(ApiContext, 'default').mockReturnValue(CTX);
    spyOn(console, 'log').mockImplementation(() => {});
    spyOn(console, 'warn').mockImplementation(() => {});
    spyOn(console, 'error').mockImplementation(() => {});
    expect(await importModel('catalog/EntryGroups/commerce_eg/retail.yaml', {
      flavor: 'google', input: 'first-party', transpile: true,
    })).toBe(0);
    mock.restore();
    const after = await runPush({}, {validateOnly: true});
    expect(after.code).toBe(0);
    expect([...after.errors, ...after.warnings].join('\n')).not.toContain('kcmd import');

    // 4. transpileAdvice agrees with AGG(E.m) expandability.
    const aggModel = loadModels(toYaml(doc('google', {
      entities: [ent('orders', {metrics: [
        {name: 'total', expression: {sql: 'SUM(amount)', ...bq('SUM(amount)')}},
        {name: 'cnt', expression: {sql: 'COUNT(*)', ...bq('COUNT(*)')}},
      ]})],
      metrics: [
        {name: 'ok_agg', entity: 'orders', expression: {sql: 'AGG(orders.total)'}},
        {name: 'bad_agg', entity: 'orders', expression: {sql: 'AGG(orders.cnt)'}},
      ],
    }))).models[0];
    expect(transpileAdvice(aggModel, 'retail', aggModel.metrics[0], undefined, {metricName: 'ok_agg'})).toBe(cmd);
    expect(transpileAdvice(aggModel, 'retail', aggModel.metrics[1], undefined, {metricName: 'bad_agg'})).toBeUndefined();

    // 5. importSemanticModelYaml advice uses --input first-party for first-party 0.3.0/google
    //    and for third-party 0.3.0 -> google when overwriting the input, and omits it otherwise.
    const sqlOnlyVanilla = toYaml(doc('ossie', {
      datasets: [ent('orders', {fields: [fld('id', {sql: 'o_id', ...bq('o_id')}), fld('amount', {sql: 'o_amt'})]})],
    }));
    const calls: Array<[boolean, boolean]> = [];
    for (const overwrites of [true, false]) {
      const r = await importSemanticModelYaml(sqlOnlyVanilla, {
        flavor: 'google', strict: false,
        overwritesInput: async () => overwrites,
        transpileOutcome: async (_files, readsWritten, firstParty) => {
          calls.push([readsWritten, firstParty]);
          return null;
        },
      });
      expect(r.errors).toEqual([]);
      const want = overwrites ? cmd : "add one with 'kcmd import <file> --flavor google --transpile'";
      expect(r.warnings.some(w => w.includes("field 'orders.amount'") && w.includes(want))).toBe(true);
    }
    expect(calls).toEqual([[true, true], [false, false]]);
    const fpImport = await importSemanticModelYaml(model(), {flavor: 'google', strict: true});
    expect(fpImport.errors).toEqual([]);
    expect(fpImport.warnings.some(w => w.includes("field 'orders.amount'") && w.includes(cmd))).toBe(true);
  });

  test('withholds --transpile advice for shadowed source.<col> (model or sibling profile) and AGG(source.m)', async () => {
    const base = toYaml(doc('google', {
      entities: [ent('orders', {
        fields: [fld('id', bq('o_id')), fld('gross', bq('gross')), fld('shadowed', bq('other_col'))],
        metrics: [
          {name: 'by_shadowed_model', expression: {sql: 'SUM(source.shadowed)'}},
          {name: 'by_shadowed_profile', expression: {sql: 'SUM(source.gross)'}},
          {name: 'by_agg_src', expression: {sql: 'AGG(source.rev)'}},
        ],
      })],
    }));
    const prod = toYaml({
      name: 'prod',
      entities: [{name: 'orders', source: BQ('orders_prod'), fields: [
        fld('id', bq('o_id')), fld('gross', bq('gross_usd')), fld('shadowed', bq('other_col')),
      ]}],
    });
    const m = loadModels(base).models[0];
    const p = loadProfileFile(prod, 'prod');
    expect(transpilesSomething(m, [p])).toBe(false);

    writeScope(dir, {noModel: true, files: {'retail.yaml': base, 'retail.profile.prod.yaml': prod}});
    const push = await runPush({}, {validateOnly: true});
    expect(push.code).toBe(0);
    expect([...push.errors, ...push.warnings].join('\n')).not.toContain('kcmd import');
    expect(push.warnings.some(w => w.includes("metric 'orders.by_shadowed_model'"))).toBe(true);
    expect(push.warnings.some(w => w.includes("metric 'orders.by_shadowed_profile'"))).toBe(true);

    mock.restore();
    spyOn(ApiContext, 'default').mockReturnValue(CTX);
    const warns: string[] = [];
    spyOn(console, 'log').mockImplementation(() => {});
    spyOn(console, 'warn').mockImplementation((...a: unknown[]) => warns.push(a.join(' ')));
    spyOn(console, 'error').mockImplementation(() => {});
    expect(await runProfilesCmd({})).toBe(0);
    expect(warns.join('\n')).not.toContain('kcmd import');

    warns.length = 0;
    await runProfilesCmd({printStore: true});
    expect(warns.some(w => w.includes("metric 'orders.by_shadowed_profile'"))).toBe(true);
    expect(warns.join('\n')).not.toContain('kcmd import');

    // `printStore` error path threads `siblingProfiles` into `namedProfileErrors`
    // so a deployed `clean` profile still withholds `--transpile` advice when sibling `prod` shadows `source.gross`.
    const cleanProd = toYaml({
      name: 'clean',
      entities: [{name: 'orders', source: BQ('orders_clean'), fields: [
        fld('id', bq('o_id')), fld('gross', bq('gross')), fld('shadowed', bq('other_col')),
      ]}],
    });
    const deployedBase = toYaml(doc('google', {
      deployments: [{name: 'g', target: BQ_GRAPH, profile: 'clean'}],
      entities: [ent('orders', {
        fields: [fld('id', bq('o_id')), fld('gross', bq('gross')), fld('shadowed', bq('other_col'))],
        metrics: [{name: 'by_shadowed_profile', expression: {sql: 'SUM(source.gross)'}}],
      })],
    }));
    writeScope(dir, {noModel: true, files: {
      'retail.yaml': deployedBase, 'retail.profile.clean.yaml': cleanProd, 'retail.profile.prod.yaml': prod,
    }});
    const psErrs: string[] = [];
    spyOn(console, 'error').mockImplementation((...a: unknown[]) => psErrs.push(a.join(' ')));
    expect(await runProfilesCmd({printStore: true, profile: 'clean'})).toBe(1);
    expect(psErrs.some(e => e.includes("profile 'clean': metric 'orders.by_shadowed_profile'"))).toBe(true);
    expect(psErrs.join('\n')).not.toContain('kcmd import');
    writeScope(dir, {noModel: true, files: {'retail.yaml': base, 'retail.profile.prod.yaml': prod}});
    spyOn(console, 'error').mockImplementation(() => {});

    const rtWarns: string[] = [];
    const runtimes = await createSemanticRuntimes({ctx: CTX, onWarning: w => rtWarns.push(w)});
    expect('error' in runtimes).toBe(false);
    expect(rtWarns.some(w => w.includes("metric 'orders.by_shadowed_profile'"))).toBe(true);
    expect(rtWarns.join('\n')).not.toContain('kcmd import');

    // Direct `profileForDocument`, `appliedProfileWarnings`, and `applyProfileFile`
    // with default `load` (no `siblingProfiles`) drop stale `--transpile` advice
    // when either the applied profile or another sibling profile shadows `source.<col>`.
    const pfd = profileForDocument({name: 'retail', text: base}, [{name: 'prod', text: prod}], 'prod');
    expect(pfd.kind).toBe('file');
    if (pfd.kind === 'file') {
      const mWarns = pfd.warnings.filter(w => w.includes("metric 'orders.by_shadowed_profile'"));
      expect(mWarns).toHaveLength(1);
      expect(mWarns[0]).not.toContain('kcmd import');
    }
    const pfdSibling = profileForDocument(
        {name: 'retail', text: base}, [{name: 'clean', text: cleanProd}, {name: 'prod', text: prod}], 'clean');
    expect(pfdSibling.kind).toBe('file');
    if (pfdSibling.kind === 'file') {
      const mWarns = pfdSibling.warnings.filter(w => w.includes("metric 'orders.by_shadowed_profile'"));
      expect(mWarns).toHaveLength(1);
      expect(mWarns[0]).not.toContain('kcmd import');
    }
    const apw = appliedProfileWarnings(
        {name: 'retail', text: base}, [{name: 'clean', text: cleanProd}, {name: 'prod', text: prod}], 'clean', []);
    expect(apw.some(w => w.includes("metric 'orders.by_shadowed_profile'"))).toBe(true);
    expect(apw.join('\n')).not.toContain('kcmd import');
    const baseLoaded = loadModels(base);
    const apf = applyProfileFile(baseLoaded.models[0], prod, 'prod', {
      from: {document: 'retail', warnings: baseLoaded.warnings.map(w => `[retail] ${w}`)},
    });
    expect('error' in apf).toBe(false);
    if (!('error' in apf)) {
      const mWarns = apf.warnings.filter(w => w.includes("metric 'orders.by_shadowed_profile'"));
      expect(mWarns).toHaveLength(1);
      expect(mWarns[0]).not.toContain('kcmd import');
    }
    const noTranspileImport = await importSemanticModelYaml(base, {
      flavor: 'google', strict: true, transpile: false,
      profileFiles: [{fileName: 'retail.profile.prod.yaml', content: prod}],
    });
    expect(noTranspileImport.errors).toEqual([]);
    expect(noTranspileImport.warnings.some(w => w.includes("metric 'orders.by_shadowed_profile'"))).toBe(true);
    expect(noTranspileImport.warnings.join('\n')).not.toContain('kcmd import');

    // Removing the shadowing sibling profile restores --transpile advice in createSemanticRuntimes.
    writeScope(dir, {noModel: true, files: {'retail.yaml': base}});
    const unshadowedWarns: string[] = [];
    const unshadowed = await createSemanticRuntimes({ctx: CTX, onWarning: w => unshadowedWarns.push(w)});
    expect('error' in unshadowed).toBe(false);
    expect(unshadowedWarns.some(w =>
        w.includes("metric 'orders.by_shadowed_profile'") &&
        w.includes("kcmd import <file> --input first-party --flavor google --transpile"))).toBe(true);
  });

  test('withholds advice under a profile that unshadows a base-shadowed source.<col>, filters Spanner profiles, and allows 0.3.0 any-case quoted BigQuery qualifiers', async () => {
    // 1. Base model shadows `gross` -> `gross_usd`; profile `prod` binds `gross` -> `gross`.
    const baseYaml = toYaml(doc('google', {
      entities: [ent('orders', {
        fields: [fld('id', bq('o_id')), fld('gross', bq('gross_usd'))],
        metrics: [{name: 'total', expression: {sql: 'SUM(source.gross)'}}],
      })],
    }));
    const prodYaml = toYaml({
      name: 'prod',
      entities: [{name: 'orders', source: BQ('orders_prod'), fields: [fld('id', bq('o_id')), fld('gross', bq('gross'))]}],
    });
    const apWarns: string[] = [];
    applyProfile(loadModels(baseYaml).models[0], loadProfileFile(prodYaml, 'prod'), {warnings: apWarns});
    expect(apWarns.join('\n')).not.toContain('kcmd import');
    const unshadowedBase = toYaml(doc('google', {
      entities: [ent('orders', {
        fields: [fld('id', bq('o_id')), fld('gross', bq('gross'))],
        metrics: [{name: 'total', expression: {sql: 'SUM(source.gross)'}}],
      })],
    }));
    const shadowedProd = toYaml({
      name: 'prod',
      entities: [{name: 'orders', source: BQ('orders_prod'), fields: [fld('id', bq('o_id')), fld('gross', bq('gross_usd'))]}],
    });
    const dedupWarns: string[] = [];
    applyProfile(loadModels(unshadowedBase).models[0], loadProfileFile(shadowedProd, 'prod'), {warnings: dedupWarns});
    expect(dedupWarns).toEqual([]);

    writeScope(dir, {noModel: true, files: {'retail.yaml': baseYaml, 'retail.profile.prod.yaml': prodYaml}});
    const rtWarns: string[] = [];
    const runtimes = await createSemanticRuntimes({ctx: CTX, profile: 'prod', onWarning: w => rtWarns.push(w)});
    expect('error' in runtimes).toBe(false);
    expect(rtWarns.some(w => w.includes("metric 'orders.total'"))).toBe(true);
    expect(rtWarns.join('\n')).not.toContain('kcmd import');

    spyOn(ApiContext, 'default').mockReturnValue(CTX);
    const profWarns: string[] = [];
    spyOn(console, 'log').mockImplementation(() => {});
    spyOn(console, 'warn').mockImplementation((...a: unknown[]) => profWarns.push(a.join(' ')));
    spyOn(console, 'error').mockImplementation(() => {});
    expect(await runProfilesCmd({profile: 'prod'})).toBe(0);
    expect(profWarns.some(w => w.includes("metric 'orders.total'"))).toBe(true);
    expect(profWarns.join('\n')).not.toContain('kcmd import');

    // Spanner-bound inline model with SPANNER gross_sp paired with BigQuery profile
    // binding gross -> gross emits --transpile advice on the BigQuery profile.
    const spBaseYaml = toYaml(doc('google', {
      entities: [ent('orders', {
        source: SP('orders_sp'),
        fields: [fld('id', dExpr('SPANNER', 'o_id')), fld('gross', dExpr('SPANNER', 'gross_sp'))],
        metrics: [{name: 'total', expression: {sql: 'SUM(source.gross)'}}],
      })],
      deployments: [{name: 'g', target: BQ_GRAPH, profile: 'prod'}],
    }));
    mock.restore();
    writeScope(dir, {noModel: true, files: {'retail.yaml': spBaseYaml, 'retail.profile.prod.yaml': prodYaml}});
    const spPush = await runPush({}, {validateOnly: true});
    expect(spPush.code).toBe(1);
    expect(spPush.errors.join('\n')).toContain("metric 'orders.total'");
    expect(spPush.errors.join('\n')).toContain("add one with 'kcmd import <file> --input first-party --flavor google --transpile'");

    // 2. transpilesSomething uses isBigQueryProfile (rejecting Spanner, mixed
    // BigQuery+Spanner, and abstract-entity profiles) and reads model.profiles.
    const bqReady = loadModels(toYaml(doc('google'))).models[0];
    const spOnly = loadProfileFile(toYaml({
      name: 'sp',
      entities: [{name: 'orders', source: SP('orders_sp'), fields: [fld('id', {sql: 'o_id'}), fld('amount', {sql: 'o_amt'})]}],
    }), 'sp');
    expect(transpilesSomething(bqReady, [spOnly])).toBe(false);
    const logicalTwo = loadModels(toYaml({
      version: '0.3.0.dev0/google', name: 'retail',
      entities: [
        {name: 'base', abstract: true, fields: [fld('id')]},
        {name: 'orders', fields: [fld('id'), fld('amount', {sql: 'ROUND(a, 2)'})]},
        {name: 'items', fields: [fld('id')]},
      ],
    }), {bindingOptional: true}).models[0];
    const mixedProf = loadProfileFile(toYaml({
      name: 'mixed',
      entities: [{name: 'orders', source: BQ('orders')}, {name: 'items', source: SP('items')}],
    }), 'mixed');
    const abstractProf = loadProfileFile(toYaml({
      name: 'abs',
      entities: [{name: 'base', source: BQ('base')}],
    }), 'abs');
    expect(transpilesSomething(logicalTwo, [mixedProf])).toBe(false);
    expect(transpilesSomething(logicalTwo, [abstractProf])).toBe(false);
    const vanillaBlock = loadModels(toYaml({
      version: '0.3.0.dev0', name: 'retail',
      datasets: [{name: 'orders', source: SP('orders_sp'), primary_key: ['id'],
        fields: [fld('id', bq('o_id')), fld('amount', bq('amount'))]}],
      nonportable_extensions: [{
        vendor_name: 'GOOGLE',
        data: {profiles: [{name: 'prod', entities: [{name: 'orders', source: BQ('orders'),
          fields: [fld('id', bq('o_id')), fld('amount', {sql: 'ROUND(a, 2)'})]}]}]},
      }],
    }), {bindingOptional: true}).models[0];
    expect(transpilesSomething(vanillaBlock)).toBe(true);

    // 3. 0.3.0 BigQuery quoted qualifiers match in any ASCII case (`entryQuotedMatch`).
    const quotedCaseYaml = toYaml(doc('google', {
      metrics: [{name: 'm_case', expression: {sql: 'SUM("ORDERS"."AMOUNT")'}}],
    }));
    const qcLoaded = loadModels(quotedCaseYaml).models[0];
    const qcBq = bigQueryTranslation(qcLoaded.metrics[0], ['orders'], {model: qcLoaded, metricName: 'm_case'});
    expect(qcBq).toBe('SUM(`ORDERS`.`AMOUNT`)');
    expect(transpileAdvice(qcLoaded, 'retail', qcLoaded.metrics[0], undefined, {metricName: 'm_case'}))
        .toBe("add one with 'kcmd import <file> --input first-party --flavor google --transpile'");
    const qcImport = await importSemanticModelYaml(quotedCaseYaml, {flavor: 'google', strict: true, transpile: true});
    expect(qcImport.errors).toEqual([]);
    expect(bqEntry(yaml.parse(qcImport.files[0].content).metrics[0])).toBe('SUM(`ORDERS`.`AMOUNT`)');
    // Non-BigQuery targets keep exact quoted qualifier matching in 0.3.0.
    const sfTarget = await transpileModel(qcLoaded, {
      target: 'SNOWFLAKE',
      transpiler: async reqs => reqs.map(r => ({id: r.id, sql: 'SUM("ORDERS"."AMOUNT")'})),
    });
    expect(sfTarget.model.metrics[0].dialects ?? []).toEqual([]);
    expect(sfTarget.warnings.some(w => w.includes("metric 'm_case'") && w.includes("qualifier 'ORDERS'"))).toBe(true);
  });

  test('KCMD_OSSIE_0_3=0 keeps #692 root 0.3.0 -> 0.2.0dev conversion using 0.2.0 DAYOFWEEK and DATEDIFF', () =>
    withOssie03('0', async () => {
      const root03 = toYaml({
        version: '0.3.0.dev0', name: 'retail',
        datasets: [{
          name: 'orders', source: BQ('orders'), primary_key: ['id'],
          fields: [
            fld('id', {sql: 'o_id'}),
            fld('dow', {sql: 'EXTRACT(DAYOFWEEK FROM d)'}),
            fld('days', {sql: 'DATEDIFF(day, s, e)'}),
          ],
        }],
      });
      const res = await importSemanticModelYaml(root03, {flavor: 'google', strict: false, transpile: true});
      expect(res.errors).toEqual([]);
      const out = yaml.parse(res.files[0].content);
      const fields = out.semantic_model[0].entities[0].fields;
      expect(fields[1].expression.dialects.find((d: any) => d.dialect === 'BIGQUERY').expression)
          .toBe('EXTRACT(DAYOFWEEK FROM d)');
      expect(fields[2].expression.dialects.find((d: any) => d.dialect === 'BIGQUERY').expression)
          .toBe('DATE_DIFF(e, s, DAY)');
      expect(res.warnings.some(w => w.includes('Sunday as 1'))).toBe(true);
    }));
});
