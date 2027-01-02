// Tests for 0.3.0 `--transpile` (fields, entity-scoped and model-level metrics,
// BigQuery sibling and vanilla GOOGLE-block profiles, `source.<column>`
// shadowing, `AGG(E.m)` expansion), and push/profiles `--transpile` advice
// (b/591942968 PR 2).

import {afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'yaml';

import {BigQueryClient} from '../../../src/libts/gcp/bigquery';
import {ApiContext} from '../../../src/libts/gcp/context';
import {SpannerClient} from '../../../src/libts/gcp/spanner';
import {generatePropertyGraph} from '../../../src/libts/semantic/bigquery';
import {importSemanticModelYaml} from '../../../src/libts/semantic/import_model';
import {dialectLookupKey, loadModels} from '../../../src/libts/semantic/loader';
import {appliedProfileWarnings, applyProfile, applyProfileFile, loadProfileFile, profileForDocument, transpileAdvice, transpilesSomething, validateProfileCompleteness} from '../../../src/libts/semantic/resolve_profiles';
import {createSemanticRuntimes} from '../../../src/libts/semantic/runtime/runtime';
import {generateSpannerPropertyGraph} from '../../../src/libts/semantic/spanner';
import {loadSqlEngine} from '../../../src/libts/semantic/sql_parser';
import {bigQueryTranslation, spannerTranslation, transpileModel, unboundAggSourceAdvice} from '../../../src/libts/semantic/transpile';
import {validateInlineDialects, validatePushRequirements} from '../../../src/libts/semantic/validate';
import {importModel, profiles as runProfilesCmd, skillsGenerate} from '../../../src/tool/commands';
import {CTX, runPush, writeScope} from '../../tool/two_phase/harness';

beforeAll(loadSqlEngine);

const BQ = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
const SP = (t: string, db = 'db') => `spanner.googleapis.com/projects/p/instances/i/databases/${db}/tables/${t}`;
const SP_GRAPH = 'spanner.googleapis.com/projects/p/instances/i/databases/db/graphs/g';
const ALLOY = (t: string) => `alloydb.googleapis.com/projects/p/locations/us-central1/clusters/c/databases/db/schemas/public/tables/${t}`;
const BQ_GRAPH = 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';

const dExpr = (dialect: string, expression: string) => ({nonportable_dialects: [{dialect, expression}]});
const bq = (e: string) => dExpr('BIGQUERY', e);
const sp = (e: string) => dExpr('SPANNER', e);
const spKey = (db = 'db') => dialectLookupKey(SP('t', db))!;
const spDialects = (dialect: string, db = 'db') => new Map([[spKey(db), dialect]]);
const readSp = (dialect: string, db = 'db') => async () => ({
  dialects: spDialects(dialect, db), databases: new Map<string, string>(), failures: new Map(),
});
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
const dialectEntry = (node: any, dialect: string) =>
    node?.expression?.nonportable_dialects?.find((d: any) => d.dialect === dialect)?.expression;
const bqEntry = (node: any) => dialectEntry(node, 'BIGQUERY');
const spEntry = (node: any) => dialectEntry(node, 'SPANNER');

describe('0.3.0 --transpile across model, entity metrics, sibling and vanilla block profiles', () => {
  test('adds BIGQUERY and SPANNER to nonportable_dialects from sql, BIGQUERY from vendor/quoted-ANSI, and skips existing/unquoted ANSI and unread Spanner profiles', async () => {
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
    expect(spEntry(fields.get('sql_over_quoted_ansi'))).toBe('DATE_TRUNC(ts, DAY)');
    expect(bqEntry(fields.get('sql_over_sf'))).toBe('LOWER(code)');
    expect(fields.get('sql_over_sf').expression.nonportable_dialects.map((d: any) => d.dialect))
        .toEqual(['SNOWFLAKE', 'BIGQUERY', 'SPANNER']);
    expect(spEntry(fields.get('sf_only'))).toBeUndefined();
    expect(spEntry(fields.get('quoted_ansi_only'))).toBeUndefined();
    expect(spEntry(fields.get('plain_ansi'))).toBeUndefined();
    expect(bqEntry(fields.get('sf_only'))).toBe('IF(TRUE, o_id, 0)');
    expect(bqEntry(fields.get('quoted_ansi_only'))).toBe('`o_id`');
    expect(bqEntry(fields.get('plain_ansi'))).toBeUndefined();

    const eMetrics = new Map<string, any>(out.entities[0].metrics.map((m: any) => [m.name, m]));
    expect(bqEntry(eMetrics.get('total'))).toBe('SUM(amount)');
    expect(bqEntry(eMetrics.get('gross_sum'))).toBe('SUM(gross)');
    expect(eMetrics.get('gross_sum').expression.sql).toBe('SUM(source.gross)');
    expect(bqEntry(eMetrics.get('already_bq'))).toBe('COUNT(o_id)');
    expect(bqEntry(out.metrics[0])).toBe('SUM(orders.amount)');

    // BigQuery sibling profile translated; unread Spanner sibling profile untouched verbatim.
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

  test('expands AGG with folded outer entity and metric names (#1085)', async () => {
    const model = doc('ossie', {
      datasets: [ent('orders', {
        fields: [fld('id', bq('o_id')), fld('sku', bq('o_sku'))],
        metrics: [{name: 'sku_sum', expression: {sql: 'SUM(\u017Fku)'}}],
      })],
      metrics: [{name: 'rev', expression: {sql: 'AGG(order\u017F.sku_\u017Fum)'}}],
    });
    const res = await importSemanticModelYaml(toYaml(model), {
      flavor: 'google', strict: false, transpile: true,
    });
    expect(res.errors).toEqual([]);
    const out = yaml.parse(res.files[0].content);
    expect(bqEntry(out.metrics[0])).toBe('(SUM(orders.sku))');
    expect(spEntry(out.metrics[0])).toBe('(SUM(orders.sku))');
    expect(out.metrics[0].expression.sql).toBe('AGG(order\u017F.sku_\u017Fum)');
  });
});

describe('0.3.0 push/profiles --transpile advice', () => {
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

    // 2. transpilesSomething handles Spanner pre-lookup vs post-lookup, rejects
    // mixed, abstract-only, and AlloyDB profiles, and reads model.profiles.
    const bqReady = loadModels(toYaml(doc('google'))).models[0];
    const spOnly = loadProfileFile(toYaml({
      name: 'sp',
      entities: [{name: 'orders', source: SP('orders_sp'), fields: [fld('id', {sql: 'o_id'}), fld('amount', {sql: 'o_amt'})]}],
    }), 'sp');
    const alloyOnly = loadProfileFile(toYaml({
      name: 'ad',
      entities: [{name: 'orders', source: ALLOY('orders_ad'), fields: [fld('id', {sql: 'o_id'}), fld('amount', {sql: 'o_amt'})]}],
    }), 'ad');
    expect(transpilesSomething(bqReady, [alloyOnly])).toBe(false);
    expect(transpilesSomething(bqReady, [spOnly])).toBe(true);
    expect(transpilesSomething(bqReady, [spOnly], new Map())).toBe(false);
    expect(transpilesSomething(bqReady, [spOnly], spDialects('POSTGRES'))).toBe(false);
    expect(transpilesSomething(bqReady, [spOnly], spDialects('SPANNER'))).toBe(true);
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

  test('entities_exclude: BigQuery profile excluding owner does not trigger source.<col> shadowing', () => {
    const modelYaml = toYaml(doc('google', {
      entities: [
        ent('orders'),
        ent('fulfillments', {
          fields: [
            fld('id', {sql: 'f_id', ...bq('f_id')}),
            fld('cost', {sql: 'cost', ...bq('cost')}),
          ],
          metrics: [{name: 'total_cost', expression: {sql: 'SUM(source.cost)'}}],
        }),
      ],
    }));
    const loaded = loadModels(modelYaml).models[0];
    // Profile excludes `fulfillments`: must not shadow `source.cost` on `fulfillments`.
    const partialBq = loadProfileFile(toYaml({
      name: 'bq_orders_only',
      entities: [{
        name: 'orders', source: BQ('orders_alt'),
        fields: [fld('id', bq('o_id')), fld('amount', bq('o_amt'))],
      }],
      entities_exclude: ['fulfillments'],
    }), 'bq_orders_only');
    const fullBq = loadProfileFile(toYaml({
      name: 'bq_full',
      entities: [
        {name: 'orders', source: BQ('orders'), fields: [fld('id', bq('o_id')), fld('amount', bq('o_amt'))]},
        {name: 'fulfillments', source: BQ('fulfillments'), fields: [fld('id', bq('f_id')), fld('cost', bq('cost'))]},
      ],
    }), 'bq_full');
    const fulfillments = loaded.entities[1];

    expect(bigQueryTranslation(fulfillments.metrics![0], ['orders', 'fulfillments'], {
      model: loaded,
      owner: fulfillments,
      metricName: 'total_cost',
      profiles: [partialBq, fullBq],
    })).toBe('SUM(cost)');
    expect(transpilesSomething(loaded, [partialBq, fullBq])).toBe(true);
    expect(transpileAdvice(loaded, 'retail', fulfillments.metrics![0], undefined, {
      owner: fulfillments,
      metricName: 'total_cost',
      profiles: [partialBq, fullBq],
    })).toBe("add one with 'kcmd import <file> --input first-party --flavor google --transpile'");
  });

  test('entities_exclude: Spanner profile excluding owner does not trigger source.<col> shadowing', () => {
    const modelYaml = toYaml(doc('google', {
      entities: [
        {
          name: 'orders', source: SP('orders'), primary_key: ['id'],
          fields: [fld('id', {sql: 'o_id', ...sp('o_id')}), fld('amount', {sql: 'o_amt', ...sp('o_amt')})],
        },
        {
          name: 'fulfillments', source: SP('fulfillments'), primary_key: ['id'],
          fields: [
            fld('id', {sql: 'f_id', ...sp('f_id')}),
            fld('cost', {sql: 'cost', ...sp('cost')}),
          ],
          metrics: [{name: 'total_cost', expression: {sql: 'SUM(source.cost)'}}],
        },
      ],
    }));
    const dialects = spDialects('SPANNER');
    const loaded = loadModels(modelYaml, {sourceDialects: dialects}).models[0];
    const partialSp = loadProfileFile(toYaml({
      name: 'sp_orders_only',
      entities: [{
        name: 'orders', source: SP('orders_alt'),
        fields: [fld('id', sp('o_id')), fld('amount', sp('o_amt'))],
      }],
      entities_exclude: ['fulfillments'],
    }), 'sp_orders_only');
    const fullSp = loadProfileFile(toYaml({
      name: 'sp_full',
      entities: [
        {name: 'orders', source: SP('orders'), fields: [fld('id', sp('o_id')), fld('amount', sp('o_amt'))]},
        {name: 'fulfillments', source: SP('fulfillments'), fields: [fld('id', sp('f_id')), fld('cost', sp('cost'))]},
      ],
    }), 'sp_full');
    const fulfillments = loaded.entities[1];

    expect(spannerTranslation(fulfillments.metrics![0], ['orders', 'fulfillments'], {
      model: loaded,
      owner: fulfillments,
      metricName: 'total_cost',
      profiles: [partialSp, fullSp],
      sourceDialects: dialects,
    })).toBe('SUM(cost)');
    expect(transpilesSomething(loaded, [partialSp, fullSp], dialects)).toBe(true);
    expect(transpileAdvice(loaded, 'retail', fulfillments.metrics![0], undefined, {
      owner: fulfillments,
      metricName: 'total_cost',
      profiles: [partialSp, fullSp],
      sourceDialects: dialects,
    }, 'SPANNER')).toBe("add one with 'kcmd import <file> --input first-party --flavor google --transpile'");
  });

  test('entities_exclude: BigQuery profile excluding a diamond subtype transpiles without failing profileFieldsByEntity', async () => {
    const diamondLoaded = loadModels(toYaml(doc('google', {
      entities: [
        {name: 'Left', abstract: true, fields: [fld('shared', {sql: 'l_shared'})]},
        {name: 'Right', abstract: true, fields: [fld('shared', {sql: 'r_shared'})]},
        {name: 'Conflict', extends: ['Left', 'Right'], source: BQ('conflict'), primary_key: ['id'],
          fields: [fld('id', {sql: 'id', ...bq('id')})]},
        ent('orders', {
          fields: [fld('id', {sql: 'o_id', ...bq('o_id')}), fld('amount', {sql: 'amount', ...bq('amount')})],
          metrics: [{name: 'total_amount', expression: {sql: 'SUM(source.amount)'}}],
        }),
      ],
    }))).models[0];
    const noConflict = loadProfileFile(toYaml({
      name: 'bq_no_conflict',
      entities: [{
        name: 'orders', source: BQ('orders'),
        fields: [fld('id', bq('o_id')), fld('amount', bq('amount'))],
      }],
      entities_exclude: ['Conflict'],
    }), 'bq_no_conflict');
    const orders = diamondLoaded.entities.find(e => e.name === 'orders')!;

    const translated = bigQueryTranslation(orders.metrics![0], diamondLoaded.entities.map(e => e.name), {
      model: diamondLoaded,
      owner: orders,
      metricName: 'total_amount',
      profiles: [noConflict],
    });
    const transpiled = await transpileModel({...diamondLoaded, profiles: [noConflict]});

    expect(translated).toBe('SUM(amount)');
    const transpiledMetric = transpiled.model.entities.find(e => e.name === 'orders')!.metrics![0];
    expect(transpiledMetric.dialects?.find(d => d.dialect === 'BIGQUERY')?.expression).toBe('SUM(amount)');
  });

  test('0.3.0 import --transpile quotes Unicode columns and resolves folded metric refs for BigQuery and Spanner', async () => {
    const unicodeYaml = toYaml(doc('google', {
      entities: [
        {
          name: 'orders', source: BQ('orders'), primary_key: ['id'],
          fields: [
            fld('id', {sql: 'o_id'}),
            fld('cafe', {sql: 'caf\u00E9 + gr\u00F6\u00DFe'}),
            fld('sku', {sql: 'actual_sku_col'}),
            fld('grosse', {sql: 'grosse_col'}),
          ],
          metrics: [
            {name: 'by_sku', expression: {sql: 'COUNT(\u017Fku)'}},
            {name: 'by_src', expression: {sql: 'SUM(\u017Fource.caf\u00E9)'}},
          ],
        },
        {
          name: 'events', source: BQ('events'), primary_key: ['id'],
          fields: [
            fld('id', {sql: 'e_id'}),
            fld('source', {sql: 'src_col'}),
          ],
          metrics: [
            {name: 'by_source_field', expression: {sql: 'COUNT(\u017Fource)'}},
          ],
        },
      ],
      metrics: [
        {name: 'both_folded', expression: {sql: 'COUNT(order\u017F.gro\u00DFe)'}},
        {name: 'field_folded', expression: {sql: 'COUNT(orders.gro\u00DFe)'}},
        {name: 'quoted_ent_folded_field', expression: {sql: 'COUNT("ORDERS".gro\u00DFe)'}},
        {name: 'folded_ent_quoted_field', expression: {sql: 'COUNT(order\u017F."GROSSE")'}},
      ],
    }));
    const imp = await importSemanticModelYaml(unicodeYaml, {flavor: 'google', strict: true, transpile: true});
    expect(imp.errors).toEqual([]);
    const parsed = yaml.parse(imp.files[0].content);
    const spEntry = (n: any) =>
        n.expression.nonportable_dialects?.find((d: any) => d.dialect === 'SPANNER')?.expression;
    expect(bqEntry(parsed.entities[0].fields[1])).toBe('`caf\u00E9` + `gr\u00F6\u00DFe`');
    expect(spEntry(parsed.entities[0].fields[1])).toBe('`caf\u00E9` + `gr\u00F6\u00DFe`');
    expect(bqEntry(parsed.entities[0].metrics[0])).toBe('COUNT(sku)');
    expect(spEntry(parsed.entities[0].metrics[0])).toBe('COUNT(sku)');
    expect(bqEntry(parsed.entities[0].metrics[1])).toBe('SUM(`caf\u00E9`)');
    expect(spEntry(parsed.entities[0].metrics[1])).toBe('SUM(`caf\u00E9`)');
    expect(bqEntry(parsed.entities[1].metrics[0])).toBe('COUNT(source)');
    expect(spEntry(parsed.entities[1].metrics[0])).toBe('COUNT(source)');
    expect(parsed.metrics.map((m: any) => [m.name, bqEntry(m), spEntry(m)])).toEqual([
      ['both_folded', 'COUNT(orders.grosse)', 'COUNT(orders.grosse)'],
      ['field_folded', 'COUNT(orders.grosse)', 'COUNT(orders.grosse)'],
      ['quoted_ent_folded_field', 'COUNT(`ORDERS`.grosse)', 'COUNT(`ORDERS`.grosse)'],
      ['folded_ent_quoted_field', 'COUNT(orders.`GROSSE`)', 'COUNT(orders.`GROSSE`)'],
    ]);
    const loaded = loadModels(imp.files[0].content).models[0];
    expect(validatePushRequirements([{document: 'retail.yaml', model: loaded}])).toEqual([]);
    const ddl = generatePropertyGraph(loaded, {graphName: 'p.d.g'}).ddl;
    expect(ddl).toContain('actual_sku_col');
    expect(ddl).toContain('grosse_col');
    expect(ddl).not.toContain('`\u017Fku`');
    expect(ddl).not.toContain('`gro\u00DFe`');

    // Spanner-backed Unicode model with folded keys/joins/metrics and Unicode physical columns.
    const spUnicodeYaml = toYaml(doc('ossie', {
      datasets: [
        {
          name: 'orders', source: SP('orders'), primary_key: ['\u0131d'], unique_keys: [['gro\u00DFe']],
          fields: [
            fld('id', {sql: 'o_id'}),
            fld('cafe', {sql: 'caf\u00E9 + gr\u00F6\u00DFe'}),
            fld('sku', {sql: 'actual_sku_col'}),
            fld('grosse', {sql: 'grosse_col'}),
          ],
          metrics: [
            {name: 'by_sku', expression: {sql: 'COUNT(\u017Fku)'}},
            {name: 'by_src', expression: {sql: 'SUM(\u017Fource.caf\u00E9)'}},
          ],
        },
        {
          name: 'items', source: SP('items'), primary_key: ['\u0131d'],
          fields: [fld('id', {sql: 'i_id'})],
        },
      ],
      relationships: [{
        name: 'orders_to_items', from: 'orders', to: 'items',
        from_columns: ['\u017Fku'], to_columns: ['\u0131d'],
      }],
      metrics: [
        {name: 'both_folded', expression: {sql: 'COUNT(order\u017F.gro\u00DFe)'}},
      ],
    }));
    const spImp = await importSemanticModelYaml(spUnicodeYaml, {
      flavor: 'google', strict: true, transpile: true, readDialects: readSp('SPANNER'),
    });
    expect(spImp.errors).toEqual([]);
    const spParsed = yaml.parse(spImp.files[0].content);
    expect(spEntry(spParsed.entities[0].fields[1])).toBe('`caf\u00E9` + `gr\u00F6\u00DFe`');
    expect(spEntry(spParsed.entities[0].metrics[0])).toBe('COUNT(sku)');
    expect(spEntry(spParsed.entities[0].metrics[1])).toBe('SUM(`caf\u00E9`)');
    expect(spEntry(spParsed.metrics[0])).toBe('COUNT(orders.grosse)');
    const spLoaded = loadModels(spImp.files[0].content, {sourceDialects: spDialects('SPANNER')}).models[0];
    const spDdl = generateSpannerPropertyGraph(spLoaded, {graphName: 'g'}).ddl;
    expect(spDdl).toContain('`caf\u00E9` + `gr\u00F6\u00DFe` AS cafe');
    expect(spDdl).toContain('KEY(o_id)');
    expect(spDdl).toContain('DESTINATION KEY(actual_sku_col) REFERENCES items(i_id)');
    expect(spDdl).toContain('grosse_col AS grosse');
    expect(spDdl).not.toContain('`\u017Fku`');
    expect(spDdl).not.toContain('`gro\u00DFe`');
    expect(spDdl).not.toContain('`\u0131d`');
  });
});

describe('0.3.0 Spanner --transpile, profiles, shadowing, advice, and CLI wiring', () => {
  let dir = '';
  let prevCwd = '';
  beforeEach(() => {
    prevCwd = process.cwd();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-03-sp-'));
    process.chdir(dir);
  });
  afterEach(() => {
    mock.restore();
    process.chdir(prevCwd);
    fs.rmSync(dir, {recursive: true, force: true});
  });

  test('emits BIGQUERY then SPANNER on model sql, skips non-sql and existing SPANNER, and targets profiles by dialect', async () => {
    const model = doc('google', {
      entities: [ent('orders', {
        fields: [
          fld('id', {sql: 'o_id', ...bq('o_id'), ...sp('o_id')}),
          fld('code3', {sql: 'LEFT(code, 3)'}),
          fld('already_sp', {sql: 'RIGHT(code, 2)', ...sp('s_right')}),
          fld('sf_only', dExpr('SNOWFLAKE', 'IFF(TRUE, o_id, 0)')),
          fld('quoted_ansi', dExpr('ANSI_SQL', '"o_id"')),
          fld('plain_ansi', {sql: 'UPPER(code)', ...dExpr('ANSI_SQL', 'code')}),
          fld('amount', {sql: 'o_amt', ...bq('o_amt'), ...sp('o_amt')}),
        ],
        metrics: [
          {name: 'total', expression: {sql: 'SUM(amount)'}},
          {name: 'med', expression: {sql: 'MEDIAN(amount)'}},
        ],
      })],
      metrics: [{name: 'm_direct', entity: 'orders', expression: {sql: 'SUM(orders.amount)'}}],
    });
    const mkProf = (name: string, source: string, extraFields: Record<string, unknown>[] = []) => ({
      fileName: `retail.profile.${name}.yaml`,
      content: toYaml({
        name,
        entities: [{
          name: 'orders', source,
          fields: [
            fld('id', {sql: 'o_id'}), fld('amount', {sql: 'o_amt'}),
            fld('code3', {sql: 'LEFT(code, 3)'}), ...extraFields,
          ],
          fields_exclude: ['already_sp', 'sf_only', 'quoted_ansi', 'plain_ansi'],
        }],
      }),
    });
    const spGsql = mkProf('sp_gsql', SP('orders_sp', 'db_gsql'));
    const spPg = mkProf('sp_pg', SP('orders_pg', 'db_pg'));
    const spUnread = mkProf('sp_unread', SP('orders_un', 'db_un'));
    const spUnreadBound = {
      fileName: 'retail.profile.sp_un_bound.yaml',
      content: toYaml({
        name: 'sp_un_bound',
        entities: [{
          name: 'orders', source: SP('orders_un2', 'db_un2'),
          fields: [fld('id', sp('o_id')), fld('amount', sp('o_amt'))],
          fields_exclude: ['code3', 'already_sp', 'sf_only', 'quoted_ansi', 'plain_ansi'],
        }],
      }),
    };
    const spUnreadUntranslatable = {
      fileName: 'retail.profile.sp_un_cant.yaml',
      content: toYaml({
        name: 'sp_un_cant',
        entities: [{
          name: 'orders', source: SP('orders_un3', 'db_un3'),
          fields: [fld('id', sp('o_id')), fld('amount', {sql: 'CURRENT_TIME'})],
          fields_exclude: ['code3', 'already_sp', 'sf_only', 'quoted_ansi', 'plain_ansi'],
        }],
      }),
    };
    const alloy = mkProf('ad', ALLOY('orders_ad'));
    const res = await importSemanticModelYaml(toYaml(model), {
      flavor: 'google', strict: true, transpile: true,
      profileFiles: [spGsql, spPg, spUnread, spUnreadBound, spUnreadUntranslatable, alloy],
      readDialects: async () => ({
        dialects: new Map([[spKey('db_gsql'), 'SPANNER'], [spKey('db_pg'), 'POSTGRES']]),
        databases: new Map(), failures: new Map(),
      }),
    });
    expect(res.errors).toEqual([]);
    const out = yaml.parse(res.files[0].content);
    const fields = new Map<string, any>(out.entities[0].fields.map((f: any) => [f.name, f]));
    expect(fields.get('code3').expression.nonportable_dialects).toEqual([
      {dialect: 'BIGQUERY', expression: 'LEFT(code, 3)'},
      {dialect: 'SPANNER', expression: 'SUBSTRING(code, 1, 3)'},
    ]);
    expect(bqEntry(fields.get('already_sp'))).toBe('RIGHT(code, 2)');
    expect(spEntry(fields.get('already_sp'))).toBe('s_right');
    expect(spEntry(fields.get('sf_only'))).toBeUndefined();
    expect(spEntry(fields.get('quoted_ansi'))).toBeUndefined();
    expect(spEntry(fields.get('plain_ansi'))).toBeUndefined();
    expect(res.warnings).toContain("field 'orders.code3': transpiled 'OSSIE_SQL_2026' -> 'SPANNER'");
    expect(spEntry(out.entities[0].metrics[0])).toBe('SUM(amount)');
    expect(bqEntry(out.entities[0].metrics[1])).toBe('APPROX_QUANTILES(amount, 100)[OFFSET(50)]');
    expect(spEntry(out.entities[0].metrics[1])).toBeUndefined();
    expect(spEntry(out.metrics[0])).toBe('SUM(orders.amount)');

    // Model-level AGG(E.m) expands for Spanner (and refuses inner MEDIAN while emitting BIGQUERY).
    const aggDoc = doc('ossie', {
      datasets: [ent('orders', {
        metrics: [
          {name: 'total', expression: {sql: 'SUM(amount)'}},
          {name: 'med', expression: {sql: 'MEDIAN(amount)'}},
        ],
      })],
      metrics: [
        {name: 'agg_ok', expression: {sql: 'AGG(orders.total)'}},
        {name: 'agg_med', expression: {sql: 'AGG(orders.med)'}},
      ],
    });
    const aggRes = await importSemanticModelYaml(toYaml(aggDoc), {flavor: 'google', strict: false, transpile: true});
    expect(aggRes.errors).toEqual([]);
    const aggOut = yaml.parse(aggRes.files[0].content);
    expect(spEntry(aggOut.metrics[0])).toBe('(SUM(orders.amount))');
    expect(bqEntry(aggOut.metrics[1])).toBe('(APPROX_QUANTILES(orders.amount, 100)[OFFSET(50)])');
    expect(spEntry(aggOut.metrics[1])).toBeUndefined();

    // Profile targeting: GoogleSQL gets SPANNER, PG/unread/AlloyDB untouched; unread warns only when a field translates to Spanner.
    const byFile = new Map(res.files.map(f => [f.fileName, f.content]));
    const spGsqlFields = yaml.parse(byFile.get('retail.profile.sp_gsql.yaml')!).entities[0].fields;
    expect(spEntry(spGsqlFields[2])).toBe('SUBSTRING(code, 1, 3)');
    expect(bqEntry(spGsqlFields[2])).toBeUndefined();
    expect(byFile.get('retail.profile.sp_pg.yaml')).toBe(spPg.content);
    expect(byFile.get('retail.profile.sp_unread.yaml')).toBe(spUnread.content);
    expect(byFile.get('retail.profile.ad.yaml')).toBe(alloy.content);
    expect(res.warnings.some(w => w.includes("profile 'sp_unread'") && w.includes('db_un') && w.includes('adds no SPANNER entry'))).toBe(true);
    expect(res.warnings.some(w => w.includes("profile 'sp_un_bound'") && w.includes('adds no SPANNER entry'))).toBe(false);
    expect(res.warnings.some(w => w.includes("profile 'sp_un_cant'") && w.includes('adds no SPANNER entry'))).toBe(false);

    // Vanilla 0.3.0 GOOGLE-block Spanner GoogleSQL profile translated in place.
    const vanilla = doc('ossie', {
      nonportable_extensions: [{vendor_name: 'GOOGLE', data: {profiles: [{
        name: 'sp',
        entities: [{name: 'orders', source: SP('orders_sp'), fields: [fld('id', sp('o_id')), fld('amount', {sql: 'LEFT(a, 1)'})]}],
      }]}}],
      datasets: [ent('orders')],
    });
    const vRes = await importSemanticModelYaml(toYaml(vanilla), {
      flavor: 'ossie', strict: true, transpile: true, readDialects: readSp('SPANNER'),
    });
    expect(vRes.errors).toEqual([]);
    const vProf = yaml.parse(vRes.files[0].content).nonportable_extensions[0].data.profiles[0];
    expect(spEntry(vProf.entities[0].fields[1])).toBe('SUBSTRING(a, 1, 1)');
    expect(bqEntry(vProf.entities[0].fields[1])).toBeUndefined();
  });

  const spShadowCases: Array<{
    label: string;
    entities: Record<string, unknown>[];
    profiles?: Record<string, unknown>[];
    dialects?: Record<string, string>;
    wantBq?: string;
    wantSp?: string;
  }> = [
    {label: 'shadowed on Spanner only (BQ gross, SPANNER gross_sp)',
     entities: [ent('orders', {
       fields: [fld('id', {sql: 'o_id', ...bq('o_id'), ...sp('o_id')}),
                fld('gross', {nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'gross'}, {dialect: 'SPANNER', expression: 'gross_sp'}]})],
       metrics: [{name: 'total', expression: {sql: 'SUM(source.gross)'}}],
     })], wantBq: 'SUM(gross)'},
    {label: 'shadowed on BigQuery only (BQ gross_bq, SPANNER gross)',
     entities: [ent('orders', {
       fields: [fld('id', {sql: 'o_id', ...bq('o_id'), ...sp('o_id')}),
                fld('gross', {nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'gross_bq'}, {dialect: 'SPANNER', expression: 'gross'}]})],
       metrics: [{name: 'total', expression: {sql: 'SUM(source.gross)'}}],
     })], wantSp: 'SUM(gross)'},
    {label: 'logical entity unbound + known Spanner GoogleSQL profile binding gross',
     entities: [{name: 'orders', primary_key: ['id'], fields: [fld('id'), fld('gross')],
                 metrics: [{name: 'total', expression: {sql: 'SUM(source.gross)'}}]}],
     profiles: [{name: 'sp', entities: [{name: 'orders', source: SP('o'), fields: [fld('id', sp('o_id')), fld('gross', sp('gross'))]}]}],
     dialects: {db: 'SPANNER'}, wantSp: 'SUM(gross)'},
    {label: 'BigQuery-bound entity (gross_bq) + known Spanner GoogleSQL profile binding gross',
     entities: [ent('orders', {
       fields: [fld('id', bq('o_id')), fld('gross', bq('gross_bq'))],
       metrics: [{name: 'total', expression: {sql: 'SUM(source.gross)'}}],
     })],
     profiles: [{name: 'sp', entities: [{name: 'orders', source: SP('o'), fields: [fld('id', sp('o_id')), fld('gross', sp('gross'))]}]}],
     dialects: {db: 'SPANNER'}, wantSp: 'SUM(gross)'},
    {label: 'logical entity unbound + unread Spanner profile cannot unblock',
     entities: [{name: 'orders', primary_key: ['id'], fields: [fld('id'), fld('gross')],
                 metrics: [{name: 'total', expression: {sql: 'SUM(source.gross)'}}]}],
     profiles: [{name: 'sp', entities: [{name: 'orders', source: SP('o'), fields: [fld('id', sp('o_id')), fld('gross', sp('gross'))]}]}]},
    {label: 'bound entity + unread Spanner profile rebinding gross conservatively shadows',
     entities: [ent('orders', {
       fields: [fld('id', {sql: 'o_id', ...bq('o_id'), ...sp('o_id')}), fld('gross', {sql: 'gross'})],
       metrics: [{name: 'total', expression: {sql: 'SUM(source.gross)'}}],
     })],
     profiles: [{name: 'sp', entities: [{name: 'orders', source: SP('o'), fields: [fld('id', sp('o_id')), fld('gross', sp('gross_other'))]}]}],
     wantBq: 'SUM(gross)'},
    {label: 'bound entity + known Spanner PostgreSQL profile rebinding gross does not shadow',
     entities: [ent('orders', {
       fields: [fld('id', {sql: 'o_id', ...bq('o_id'), ...sp('o_id')}), fld('gross', {sql: 'gross'})],
       metrics: [{name: 'total', expression: {sql: 'SUM(source.gross)'}}],
     })],
     profiles: [{name: 'sp', entities: [{name: 'orders', source: SP('o'), fields: [fld('id', dExpr('POSTGRES', 'o_id')), fld('gross', dExpr('POSTGRES', 'gross_pg'))]}]}],
     dialects: {db: 'POSTGRES'}, wantBq: 'SUM(gross)', wantSp: 'SUM(gross)'},
    {label: 'unread Spanner profile excluding metric does not shadow',
     entities: [ent('orders', {
       fields: [fld('id', {sql: 'o_id', ...bq('o_id'), ...sp('o_id')}), fld('gross', {sql: 'gross'})],
       metrics: [{name: 'total', expression: {sql: 'SUM(source.gross)'}}],
     })],
     profiles: [{name: 'sp', metrics_exclude: ['orders.total'], entities: [{name: 'orders', source: SP('o'), fields: [fld('id', sp('o_id')), fld('gross', sp('gross_other'))]}]}],
     wantBq: 'SUM(gross)', wantSp: 'SUM(gross)'},
  ];

  test.each(spShadowCases)('Spanner source.<col>: $label', async ({entities, profiles, dialects, wantBq, wantSp}) => {
    const map = new Map(Object.entries(dialects ?? {}).map(([db, d]) => [spKey(db), d]));
    const res = await importSemanticModelYaml(toYaml(doc('google', {entities})), {
      flavor: 'google', strict: true, transpile: true,
      profileFiles: (profiles ?? []).map(p => ({fileName: `retail.profile.${p.name}.yaml`, content: toYaml(p)})),
      readDialects: async () => ({dialects: map, databases: new Map(), failures: new Map()}),
    });
    const m = yaml.parse(res.files[0].content).entities.find((e: any) => e.name === 'orders').metrics[0];
    expect(bqEntry(m)).toBe(wantBq);
    expect(spEntry(m)).toBe(wantSp);
  });

  test('Spanner advice across loader tableWarning, validateInlineDialects, completeness (undeployed vs deployedToSpanner), and CLI entrypoints', async () => {
    const cmd = "add one with 'kcmd import <file> --input first-party --flavor google --transpile'";
    // 1. tableWarning & validateInlineDialects: advice on transpilable sql, none on vendor-only or MEDIAN or unread DB.
    const spInlineYaml = toYaml(doc('google', {
      entities: [{
        name: 'orders', source: SP('orders'), primary_key: ['id'],
        fields: [
          fld('id', {sql: 'o_id', ...sp('o_id')}),
          fld('code3', {sql: 'LEFT(code, 3)'}),
          fld('sf_only', dExpr('SNOWFLAKE', 'IFF(TRUE, 1, 0)')),
        ],
        metrics: [
          {name: 'total', expression: {sql: 'SUM(id)'}},
          {name: 'med', expression: {sql: 'MEDIAN(id)'}},
        ],
      }],
      metrics: [{name: 'rev', entity: 'orders', expression: {sql: 'SUM(orders.id)'}}],
    }));
    const loadedSp = loadModels(spInlineYaml, {sourceDialects: spDialects('SPANNER')});
    expect(loadedSp.warnings.some(w => w.includes("field 'orders.code3'") && w.includes(`; give it one, or ${cmd}`))).toBe(true);
    expect(loadedSp.warnings.some(w => w.includes("field 'orders.sf_only'") && w.endsWith("entity 'orders' cannot run it"))).toBe(true);
    expect(loadedSp.warnings.some(w => w.includes("metric 'orders.total'") && w.includes(`; give it one, or ${cmd}`))).toBe(true);
    expect(loadedSp.warnings.some(w => w.includes("metric 'orders.med'") && w.endsWith("entity 'orders' cannot run it"))).toBe(true);
    expect(loadedSp.warnings.some(w => w.includes("metric 'rev'") && w.includes(`; give it one, or ${cmd}`))).toBe(true);
    const loadedUnread = loadModels(spInlineYaml);
    expect(loadedUnread.warnings.join('\n')).not.toContain('kcmd import');

    const inlineErrs = validateInlineDialects(loadedSp.models[0], 'retail', {sourceDialects: spDialects('SPANNER')});
    expect(inlineErrs.some(e => e.includes("field 'orders.code3'") && e.includes(cmd))).toBe(true);
    expect(inlineErrs.some(e => e.includes("field 'orders.sf_only'") && !e.includes('kcmd import'))).toBe(true);
    // `assumedDialects` withholds Spanner --transpile advice across loader expressionWarning, validateInlineDialects, and validateProfileCompleteness.
    const assumed = new Set([spKey()]);
    const loadedAssumed = loadModels(spInlineYaml, {dialect: 'SPANNER', sourceDialects: spDialects('SPANNER'), assumedDialects: assumed});
    expect(loadedAssumed.warnings.some(w => w.includes("field 'orders.code3'") && w.endsWith('; give it one'))).toBe(true);
    expect(loadedAssumed.warnings.some(w => w.includes("metric 'orders.total'") && w.endsWith('; give it one'))).toBe(true);
    expect(loadedAssumed.warnings.join('\n')).not.toContain('kcmd import');
    const inlineAssumed = validateInlineDialects(loadedSp.models[0], 'retail', {sourceDialects: spDialects('SPANNER'), assumedDialects: assumed});
    expect(inlineAssumed.some(e => e.includes("field 'orders.code3'") && e.endsWith('; give it one.'))).toBe(true);
    expect(inlineAssumed.join('\n')).not.toContain('kcmd import');

    // 2. validateProfileCompleteness: undeployed Spanner profile advises --transpile; deployedToSpanner advises metrics_exclude for BOTH model & entity metrics.
    const spProf = loadProfileFile(toYaml({
      name: 'sp',
      entities: [{name: 'orders', source: SP('orders_sp'), fields: [fld('id', sp('o_id')), fld('code3', {sql: 'LEFT(sp_code, 3)'})], fields_exclude: ['sf_only']}],
    }), 'sp');
    const undeployed = validateProfileCompleteness(loadedSp.models[0], spProf, [], {sourceDialects: spDialects('SPANNER')});
    expect(undeployed.some(e => e.includes("field 'orders.code3'") && e.includes(cmd))).toBe(true);
    expect(undeployed.some(e => e.includes("metric 'orders.total'") && e.includes(cmd))).toBe(true);
    expect(undeployed.some(e => e.includes("metric 'rev'") && e.includes(cmd))).toBe(true);
    const assumedComp = validateProfileCompleteness(loadedSp.models[0], spProf, [], {
      sourceDialects: spDialects('SPANNER'), assumedDialects: assumed,
    });
    expect(assumedComp.some(e => e.includes("field 'orders.code3'") && e.endsWith('; give it one'))).toBe(true);
    expect(assumedComp.some(e => e.includes("metric 'orders.total'"))).toBe(true);
    expect(assumedComp.join('\n')).not.toContain('kcmd import');

    const deployed = validateProfileCompleteness(loadedSp.models[0], spProf, [], {
      sourceDialects: spDialects('SPANNER'), deployedToSpanner: true,
    });
    expect(deployed.some(e => e.includes("field 'orders.code3'") && e.includes(cmd))).toBe(true);
    for (const q of ['orders.total', 'rev']) {
      const line = deployed.find(e => e.includes(`metric '${q}'`))!;
      expect(line).toContain("add it to 'metrics_exclude', since Spanner has no measures");
      expect(line).not.toContain('kcmd import');
    }

    // 3. CLI end-to-end smoke: push, profiles (scopeTranspileOutcomes pre-lookup filter), import, createSemanticRuntimes.
    const deployedYaml = toYaml(doc('google', {
      deployments: [{name: 'sp_g', target: SP_GRAPH, profile: 'sp'}],
      entities: [ent('orders', {
        metrics: [{name: 'total', expression: {sql: 'SUM(amount)'}}],
      })],
      metrics: [{name: 'rev', entity: 'orders', expression: {sql: 'SUM(orders.amount)'}}],
    }));
    const spProfYaml = toYaml({
      name: 'sp',
      entities: [{name: 'orders', source: SP('orders_sp'), fields: [fld('id', {sql: 'o_id'}), fld('amount', {sql: 'o_amt'})]}],
    });
    writeScope(dir, {noModel: true, files: {'retail.yaml': deployedYaml, 'retail.profile.sp.yaml': spProfYaml}});
    const pushRes = await runPush({}, {validateOnly: true});
    expect(pushRes.code).toBe(1);
    expect(pushRes.errors.some(e => e.includes("field 'orders.id'") && e.includes(cmd))).toBe(true);
    expect(pushRes.errors.some(e => e.includes("metric 'orders.total'") && e.includes("since Spanner has no measures"))).toBe(true);
    expect(pushRes.errors.some(e => e.includes("metric 'rev'") && e.includes("since Spanner has no measures"))).toBe(true);

    // profiles & createSemanticRuntimes with Spanner GoogleSQL dialect lookup.
    mock.restore();
    spyOn(ApiContext, 'default').mockReturnValue(CTX);
    spyOn(SpannerClient.prototype, 'getDatabase').mockResolvedValue(
        {status: 200, result: {databaseDialect: 'GOOGLE_STANDARD_SQL'}} as any);
    const profOut: string[] = [];
    spyOn(console, 'log').mockImplementation((...a: unknown[]) => profOut.push(a.join(' ')));
    spyOn(console, 'warn').mockImplementation((...a: unknown[]) => profOut.push(a.join(' ')));
    spyOn(console, 'error').mockImplementation((...a: unknown[]) => profOut.push(a.join(' ')));
    expect(await runProfilesCmd({})).toBe(1);
    expect(profOut.join('\n')).toContain("since Spanner has no measures");
    expect(profOut.join('\n')).toContain(cmd);

    // Direct `createSemanticRuntimes` makes 0 `getDatabase` calls and withholds unverified Spanner advice.
    const cleanProf = toYaml({
      name: 'sp', metrics_exclude: '*',
      entities: [{name: 'orders', source: SP('orders_sp'), fields: [fld('id', {sql: 'o_id'}), fld('amount', {sql: 'o_amt'})]}],
    });
    writeScope(dir, {noModel: true, files: {'retail.yaml': deployedYaml, 'retail.profile.sp.yaml': cleanProf}});
    mock.restore();
    const getDbSpy = spyOn(SpannerClient.prototype, 'getDatabase').mockResolvedValue(
        {status: 200, result: {databaseDialect: 'GOOGLE_STANDARD_SQL'}} as any);
    const rtWarns: string[] = [];
    const rts = await createSemanticRuntimes({ctx: CTX, profile: 'sp', onWarning: w => rtWarns.push(w)});
    expect('error' in rts).toBe(false);
    expect(getDbSpy).not.toHaveBeenCalled();
    expect(rtWarns.some(w => w.includes("field 'orders.id'") && w.endsWith("entity 'orders' cannot run it"))).toBe(true);
    expect(rtWarns.join('\n')).not.toContain('kcmd import');

    // `skillsGenerate` threads verified Spanner dialects (GoogleSQL advises; PG and unreadable withhold without IAM failure).
    const spSkillModel = toYaml(doc('google', {
      deployments: [{name: 'sp_g', target: SP_GRAPH, profile: 'sp'}],
      entities: [{name: 'orders', primary_key: ['id'], fields: [fld('id'), fld('code3')]}],
    }));
    const spProfSql = toYaml({
      name: 'sp',
      entities: [{name: 'orders', source: SP('orders'), fields: [fld('id', sp('o_id')), fld('code3', {sql: 'LEFT(code, 3)'})]}],
    });
    const badProf = toYaml({
      name: 'bad',
      entities: [{name: 'orders', source: 'not_a_source', fields: [fld('id', sp('o_id')), fld('code3', sp('c'))]}],
    });
    writeScope(dir, {noModel: true, files: {
      'retail.yaml': spSkillModel, 'retail.profile.sp.yaml': spProfSql, 'retail.profile.bad.yaml': badProf,
    }});
    for (const [label, resp, wantAdvice] of [
      ['GoogleSQL', {status: 200, result: {databaseDialect: 'GOOGLE_STANDARD_SQL'}}, true],
      ['PostgreSQL', {status: 200, result: {databaseDialect: 'POSTGRESQL'}}, false],
      ['unreadable', {status: 403, message: 'denied'}, false],
    ] as const) {
      mock.restore();
      spyOn(ApiContext, 'default').mockReturnValue(CTX);
      spyOn(SpannerClient.prototype, 'getDatabase').mockResolvedValue(resp as any);
      const out: string[] = [];
      spyOn(console, 'log').mockImplementation((...a: unknown[]) => out.push(a.join(' ')));
      spyOn(console, 'warn').mockImplementation((...a: unknown[]) => out.push(a.join(' ')));
      spyOn(console, 'error').mockImplementation((...a: unknown[]) => out.push(a.join(' ')));
      expect([label, await skillsGenerate({profile: 'sp', out: path.join(dir, `skills-${label}`), force: true})])
          .toEqual([label, 0]);
      const text = out.join('\n');
      if (wantAdvice) {
        expect(text).toContain(`${cmd} after fixing this:`);
      } else {
        expect(text).not.toContain('kcmd import');
        if (label === 'PostgreSQL') {
          expect(text).toContain('POSTGRES');
          expect(text).not.toContain("no 'SPANNER'");
        }
      }
    }

    // `transpilesSomething` pre-lookup and `scopeTranspileOutcomes` on an unbound entity with `SUM(source.gross)` and a Spanner profile.
    const r3ModelYaml = toYaml(doc('google', {
      entities: [{
        name: 'orders', primary_key: ['id'], fields: [fld('id'), fld('gross')],
        metrics: [{name: 'total', expression: {sql: 'SUM(source.gross)'}}],
      }],
    }));
    const r3SpProfYaml = toYaml({
      name: 'sp',
      entities: [{name: 'orders', source: SP('orders'), fields: [fld('id', sp('o_id')), fld('gross', sp('gross'))]}],
    });
    const r3BadProfYaml = toYaml({
      name: 'bad',
      entities: [{name: 'orders', source: 'not_a_source', fields: [fld('id', sp('o_id')), fld('gross', sp('gross'))]}],
    });
    expect(transpilesSomething(
        loadModels(r3ModelYaml, {bindingOptional: true}).models[0],
        [loadProfileFile(r3SpProfYaml, 'sp')])).toBe(true);
    writeScope(dir, {noModel: true, files: {
      'retail.yaml': r3ModelYaml, 'retail.profile.sp.yaml': r3SpProfYaml, 'retail.profile.bad.yaml': r3BadProfYaml,
    }});
    mock.restore();
    spyOn(ApiContext, 'default').mockReturnValue(CTX);
    spyOn(SpannerClient.prototype, 'getDatabase').mockResolvedValue(
        {status: 200, result: {databaseDialect: 'GOOGLE_STANDARD_SQL'}} as any);
    const r3Out: string[] = [];
    spyOn(console, 'log').mockImplementation((...a: unknown[]) => r3Out.push(a.join(' ')));
    spyOn(console, 'warn').mockImplementation((...a: unknown[]) => r3Out.push(a.join(' ')));
    spyOn(console, 'error').mockImplementation((...a: unknown[]) => r3Out.push(a.join(' ')));
    expect(await skillsGenerate({profile: 'sp', out: path.join(dir, 'skills-r3'), force: true})).toBe(0);
    expect(r3Out.join('\n')).toContain(`${cmd} after fixing this:`);
    // Also verify `profiles --print-store` emits `after fixing this:` on a Spanner-only model.
    writeScope(dir, {noModel: true, files: {
      'retail.yaml': spSkillModel, 'retail.profile.sp.yaml': spProfSql, 'retail.profile.bad.yaml': badProf,
    }});
    const psOut2: string[] = [];
    spyOn(console, 'error').mockImplementation((...a: unknown[]) => psOut2.push(a.join(' ')));
    expect(await runProfilesCmd({printStore: true})).toBe(1);
    expect(psOut2.join('\n')).toContain(`${cmd} after fixing this:`);

    // Spanner GoogleSQL entity with `SUM(source.gross)`, a sibling PG profile rebinding `gross`, and an invalid sibling profile.
    const r3PgModel = toYaml(doc('google', {
      entities: [{
        name: 'orders', source: SP('orders', 'g_db'), primary_key: ['id'],
        fields: [fld('id', sp('o_id')), fld('gross', sp('gross'))],
        metrics: [{name: 'total', expression: {sql: 'SUM(source.gross)'}}],
      }],
    }));
    const r3PgProf = toYaml({
      name: 'pg',
      entities: [{name: 'orders', source: SP('orders', 'pg_db'),
        fields: [fld('id', dExpr('POSTGRES', 'o_id')), fld('gross', dExpr('POSTGRES', 'gross_pg'))]}],
    });
    expect(transpilesSomething(
        loadModels(r3PgModel, {bindingOptional: true}).models[0],
        [loadProfileFile(r3PgProf, 'pg')])).toBe(true);
    writeScope(dir, {noModel: true, files: {
      'retail.yaml': r3PgModel, 'retail.profile.pg.yaml': r3PgProf, 'retail.profile.bad.yaml': r3BadProfYaml,
    }});
    mock.restore();
    spyOn(ApiContext, 'default').mockReturnValue(CTX);
    spyOn(SpannerClient.prototype, 'getDatabase').mockImplementation(async (_p: string, _i: string, db: string) =>
        ({status: 200, result: {databaseDialect: db === 'pg_db' ? 'POSTGRESQL' : 'GOOGLE_STANDARD_SQL'}}) as any);
    const pgOut: string[] = [];
    spyOn(console, 'log').mockImplementation((...a: unknown[]) => pgOut.push(a.join(' ')));
    spyOn(console, 'warn').mockImplementation((...a: unknown[]) => pgOut.push(a.join(' ')));
    spyOn(console, 'error').mockImplementation((...a: unknown[]) => pgOut.push(a.join(' ')));
    expect(await skillsGenerate({out: path.join(dir, 'skills-pg-sib'), force: true})).toBe(0);
    expect(pgOut.join('\n')).toContain(`${cmd} after fixing this:`);
    pgOut.length = 0;
    expect(await runProfilesCmd({printStore: true})).toBe(1);
    expect(pgOut.join('\n')).toContain(`${cmd} after fixing this:`);

    // Unread Spanner model entity shadowing `source.gross` still blocks SPANNER
    // translation alongside a verified Spanner GoogleSQL sibling profile.
    const unModel = toYaml(doc('google', {
      entities: [{
        name: 'orders', source: SP('orders', 'db_un'), primary_key: ['id'],
        fields: [fld('id', sp('o_id')), fld('gross', sp('gross_other'))],
        metrics: [{name: 'total', expression: {sql: 'SUM(source.gross)'}}],
      }],
    }));
    const gsqlProf = toYaml({
      name: 'sp',
      entities: [{name: 'orders', source: SP('orders', 'g_db'),
        fields: [fld('id', sp('o_id')), fld('gross', sp('gross'))]}],
    });
    mock.restore();
    const unRes = await importSemanticModelYaml(unModel, {
      flavor: 'google', strict: true, transpile: true,
      profileFiles: [{fileName: 'retail.profile.sp.yaml', content: gsqlProf}],
      readDialects: async () => ({
        dialects: spDialects('SPANNER', 'g_db'),
        databases: new Map<string, string>(),
        failures: new Map([[spKey('db_un'), {reason: '403 permission denied', unread: true}]]),
      }),
    });
    expect(unRes.errors).toEqual([]);
    expect(unRes.warnings.join('\n')).toContain(
        "could not transpile 'OSSIE_SQL_2026' -> 'SPANNER' (kcmd does not translate 'source.gross', because field 'gross' shadows column 'gross')");
    const unTotal = loadModels(unRes.files[0].content, {bindingOptional: true}).models[0].entities[0].metrics![0];
    expect(unTotal.dialects?.some(d => d.dialect === 'SPANNER')).toBeFalsy();

    // Mirror case: Spanner PG model entity shadowing `source.gross` paired with
    // a Spanner GoogleSQL sibling profile passes pre-lookup `transpilesSomething`
    // and keeps `after fixing this:` in `skillsGenerate` and `--print-store`.
    const pgOwnerModel = toYaml(doc('google', {
      entities: [{
        name: 'orders', source: SP('orders', 'pg_db'), primary_key: ['id'],
        fields: [fld('id', dExpr('POSTGRES', 'o_id')), fld('gross', dExpr('POSTGRES', 'gross_pg'))],
        metrics: [{name: 'total', expression: {sql: 'SUM(source.gross)'}}],
      }],
    }));
    expect(transpilesSomething(
        loadModels(pgOwnerModel, {bindingOptional: true}).models[0],
        [loadProfileFile(gsqlProf, 'sp')])).toBe(true);
    writeScope(dir, {noModel: true, files: {
      'retail.yaml': pgOwnerModel, 'retail.profile.sp.yaml': gsqlProf, 'retail.profile.bad.yaml': r3BadProfYaml,
    }});
    spyOn(ApiContext, 'default').mockReturnValue(CTX);
    spyOn(SpannerClient.prototype, 'getDatabase').mockImplementation(async (_p: string, _i: string, db: string) =>
        ({status: 200, result: {databaseDialect: db === 'pg_db' ? 'POSTGRESQL' : 'GOOGLE_STANDARD_SQL'}}) as any);
    const pgOwnerOut: string[] = [];
    spyOn(console, 'log').mockImplementation((...a: unknown[]) => pgOwnerOut.push(a.join(' ')));
    spyOn(console, 'warn').mockImplementation((...a: unknown[]) => pgOwnerOut.push(a.join(' ')));
    spyOn(console, 'error').mockImplementation((...a: unknown[]) => pgOwnerOut.push(a.join(' ')));
    expect(await skillsGenerate({profile: 'sp', out: path.join(dir, 'skills-pg-owner'), force: true})).toBe(0);
    expect(pgOwnerOut.join('\n')).toContain(`${cmd} after fixing this:`);
    pgOwnerOut.length = 0;
    expect(await runProfilesCmd({profile: 'sp', printStore: true})).toBe(1);
    expect(pgOwnerOut.join('\n')).toContain(`${cmd} after fixing this:`);

    writeScope(dir, {noModel: true, files: {'retail.yaml': deployedYaml, 'retail.profile.sp.yaml': cleanProf}});
    spyOn(console, 'log').mockImplementation(() => {});
    spyOn(console, 'warn').mockImplementation(() => {});
    expect(await importModel('catalog/EntryGroups/commerce_eg/retail.yaml', {
      flavor: 'google', input: 'first-party', transpile: true,
    })).toBe(0);
    mock.restore();
    const afterPush = await runPush({}, {validateOnly: true});
    expect(afterPush.code).toBe(0);
    expect([...afterPush.errors, ...afterPush.warnings].join('\n')).not.toContain('kcmd import');
    expect(spannerTranslation(
        loadModels(fs.readFileSync(path.join(dir, 'catalog/EntryGroups/commerce_eg/retail.yaml'), 'utf8')).models[0].entities[0].fields[0],
        ['orders'])).toBeUndefined();
  });

  test('AGG(dataset.metric) resolves source.<col> via direct fields, respects target/profiles/source field, and gives actionable advice (b/602256795)', async () => {
    const cases: Array<{
      label: string;
      entities: Array<Record<string, unknown>>;
      profiles?: Array<Record<string, unknown>>;
      dialects?: Map<string, string>;
      wantBq?: string;
      wantSp?: string;
      warnSubstr?: string;
    }> = [
      {
        label: 'same-named direct field resolves on BigQuery and Spanner',
        entities: [{name: 'orders', source: BQ('orders'), primary_key: ['id'],
          fields: [fld('id', {sql: 'o_id'}), fld('qty', {sql: 'qty'})],
          metrics: [{name: 'q', expression: {sql: 'SUM(source.qty)'}}]}],
        wantBq: '(SUM(orders.qty))', wantSp: '(SUM(orders.qty))',
      },
      {
        label: 'renamed direct field inherited from concrete supertype resolves source.<col>',
        entities: [
          {name: 'base_orders', primary_key: ['id'],
           fields: [fld('id', {sql: 'id'}), fld('ship_fee', {sql: 'shipping_fee'})]},
          {name: 'orders', extends: ['base_orders'], primary_key: ['id'],
           fields: [fld('id', {sql: 'o_id'}), fld('amount', {sql: 'amount'})],
           metrics: [{name: 'q', expression: {sql: 'SUM(amount) + SUM(source.shipping_fee)'}}]},
        ],
        wantBq: '(SUM(orders.amount) + SUM(orders.ship_fee))',
        wantSp: '(SUM(orders.amount) + SUM(orders.ship_fee))',
      },
      {
        label: 'abstract supertype field bound directly on concrete subtype resolves source.<col>',
        entities: [
          {name: 'base', abstract: true, fields: [fld('ship_fee')]},
          {name: 'orders', extends: ['base'], source: BQ('orders'), primary_key: ['id'],
           fields: [fld('id', {sql: 'o_id'}), fld('amount', {sql: 'amount'}), fld('ship_fee', {sql: 'shipping_fee'})],
           metrics: [{name: 'q', expression: {sql: 'SUM(amount) + SUM(source.shipping_fee)'}}]},
        ],
        wantBq: '(SUM(orders.amount) + SUM(orders.ship_fee))',
        wantSp: '(SUM(orders.amount) + SUM(orders.ship_fee))',
      },
      {
        label: 'target-specific field binding resolves only for matching target',
        entities: [{name: 'orders', source: BQ('orders'), primary_key: ['id'],
          fields: [fld('id', {sql: 'o_id'}),
            fld('ship_fee', {nonportable_dialects: [
              {dialect: 'BIGQUERY', expression: 'bq_ship'},
              {dialect: 'SPANNER', expression: 'shipping_fee'},
            ]})],
          metrics: [{name: 'q', expression: {sql: 'SUM(source.shipping_fee)'}}]}],
        wantSp: '(SUM(orders.ship_fee))',
        warnSubstr: "has no field bound directly to column 'shipping_fee'",
      },
      {
        label: 'logical entity bound directly in BQ profile resolves for BigQuery',
        entities: [{name: 'orders', primary_key: ['id'], fields: [fld('id'), fld('ship_fee')],
          metrics: [{name: 'q', expression: {sql: 'SUM(source.shipping_fee)'}}]}],
        profiles: [{name: 'prod', entities: [{name: 'orders', source: BQ('o_p'),
          fields: [fld('id', bq('o_id')), fld('ship_fee', bq('shipping_fee'))]}]}],
        wantBq: '(SUM(orders.ship_fee))',
      },
      {
        label: 'active BQ profile rebinding field to another column refuses BigQuery',
        entities: [{name: 'orders', source: BQ('orders'), primary_key: ['id'],
          fields: [fld('id', bq('o_id')), fld('ship_fee', bq('shipping_fee'))],
          metrics: [{name: 'q', expression: {sql: 'SUM(source.shipping_fee)'}}]}],
        profiles: [{name: 'prod', entities: [{name: 'orders', source: BQ('o_p'),
          fields: [fld('id', bq('o_id')), fld('ship_fee', bq('prod_ship'))]}]}],
        warnSubstr: "has no field bound directly to column 'shipping_fee'",
      },
      {
        label: 'computed same-named field does not satisfy source.<col>',
        entities: [{name: 'orders', source: BQ('orders'), primary_key: ['id'],
          fields: [fld('id', {sql: 'o_id'}), fld('shipping_fee', {sql: 'shipping_fee * 2'})],
          metrics: [{name: 'q', expression: {sql: 'SUM(source.shipping_fee)'}}]}],
        warnSubstr: "has no field bound directly to column 'shipping_fee'",
      },
      {
        label: 'field named source refuses source.<col> inside AGG',
        entities: [{name: 'orders', source: BQ('orders'), primary_key: ['id'],
          fields: [fld('id', {sql: 'o_id'}), fld('source', {sql: 'src'}), fld('qty', {sql: 'qty'})],
          metrics: [{name: 'q', expression: {sql: 'SUM(source.qty)'}}]}],
        warnSubstr: "field 'source' takes precedence over the source qualifier",
      },
    ];
    for (const c of cases) {
      const m = loadModels(toYaml(doc('google', {
        entities: c.entities,
        metrics: [{name: 't', expression: {sql: 'AGG(orders.q)'}}],
      })), {bindingOptional: true}).models[0];
      if (c.profiles) m.profiles = c.profiles.map(p => loadProfileFile(toYaml(p), String(p.name)));
      const res = await transpileModel(m, {sourceDialects: c.dialects});
      const mt = res.model.metrics[0];
      expect([c.label, mt.dialects?.find(d => d.dialect === 'BIGQUERY')?.expression]).toEqual([c.label, c.wantBq]);
      expect([c.label, mt.dialects?.find(d => d.dialect === 'SPANNER')?.expression]).toEqual([c.label, c.wantSp]);
      if (c.warnSubstr) {
        expect(res.warnings.some(w => w.includes("metric 't'") && w.includes(c.warnSubstr!))).toBe(true);
      }
    }

    for (const entities of [cases[1].entities, cases[2].entities]) {
      const imp = await importSemanticModelYaml(toYaml(doc('google', {
        entities,
        metrics: [{name: 't', expression: {sql: 'AGG(orders.q)'}}],
      })), {flavor: 'google', strict: true, transpile: true});
      expect(imp.errors).toEqual([]);
      expect(validatePushRequirements([{
        document: 'retail.yaml',
        model: loadModels(imp.files[0].content, {bindingOptional: true}).models[0],
      }])).toEqual([]);
    }

    // Repro + follow-the-advice: vanilla model with q_pure, q_mixed, q_same.
    const reproObj = (withShippingField: boolean) => doc('ossie', {
      nonportable_extensions: [{vendor_name: 'GOOGLE', data: {
        deployments: [{name: 'g', target: BQ_GRAPH}],
      }}],
      datasets: [{
        name: 'orders', source: BQ('orders'), primary_key: ['id'],
        fields: [
          fld('id', {sql: 'id'}), fld('amount', {sql: 'amount'}), fld('qty', {sql: 'qty'}),
          ...(withShippingField ? [fld('shipping_fee', {sql: 'shipping_fee'})] : []),
        ],
        metrics: [
          {name: 'q_pure', expression: {sql: 'SUM(source.shipping_fee)'}},
          {name: 'q_mixed', expression: {sql: 'SUM(amount) + SUM(source.shipping_fee)'}},
          {name: 'q_same', expression: {sql: 'SUM(source.qty)'}},
        ],
      }],
      metrics: [
        {name: 't_pure', expression: {sql: 'AGG(orders.q_pure)'}},
        {name: 't_mixed', expression: {sql: 'AGG(orders.q_mixed)'}},
        {name: 't_same', expression: {sql: 'AGG(orders.q_same)'}},
      ],
    });
    const bqBindAdvice = "bind a field directly to 'shipping_fee' on 'orders' across active bindings and give this metric a 'BIGQUERY' or 'ANSI_SQL' expression";
    const before = loadModels(toYaml(reproObj(false)));
    for (const mName of ['t_pure', 't_mixed']) {
      const w = before.warnings.find(x => x.startsWith(`metric '${mName}':`))!;
      expect(w).toContain(`${bqBindAdvice}, or exclude '${mName}' in a profile's 'metrics_exclude'`);
      expect(w).not.toContain('give it one');
    }
    expect(before.warnings.find(x => x.startsWith("metric 't_same':"))).toContain('--transpile');
    const pushErrs = validatePushRequirements([{document: 'retail.yaml', model: before.models[0]}]);
    for (const mName of ['t_pure', 't_mixed']) {
      const e = pushErrs.find(x => x.startsWith(`metric '${mName}'`))!;
      expect(e).toContain(`${bqBindAdvice}, or exclude '${mName}' in a profile's 'metrics_exclude'`);
      expect(e).not.toContain("supply a 'BIGQUERY' or 'ANSI_SQL' expression");
    }
    expect(pushErrs.find(x => x.startsWith("metric 't_same'"))).toContain("supply a 'BIGQUERY' or 'ANSI_SQL' expression");

    // Profile completeness, Spanner tableWarning, vendor+sql expressionWarning, multi-column, and source-field advice.
    const profErrs = validateProfileCompleteness(
        before.models[0],
        loadProfileFile(toYaml({name: 'prod', entities: [{name: 'orders', source: BQ('o_p'),
          fields: [fld('id', bq('id')), fld('amount', bq('amount')), fld('qty', bq('qty'))]}]}), 'prod'),
        [], {document: 'retail.yaml'});
    const tPureProfErr = profErrs.find(e => e.includes(": metric 't_pure' "));
    expect(tPureProfErr).toContain(`${bqBindAdvice}, or add it to 'metrics_exclude'`);
    expect(tPureProfErr).not.toContain('give it one');
    const spLoaded = loadModels(toYaml({
      ...reproObj(false), nonportable_extensions: undefined,
      datasets: [{...(reproObj(false).datasets as any[])[0], source: SP('orders')}],
    }), {sourceDialects: spDialects('SPANNER')});
    expect(spLoaded.warnings.find(w => w.startsWith("metric 't_pure':")))
        .toContain("bind a field directly to 'shipping_fee' on 'orders' across active bindings and give this metric a 'SPANNER' or 'ANSI_SQL' expression");
    expect(spLoaded.warnings.find(w => w.startsWith("metric 't_pure':"))).not.toContain('give it one');

    // Multi-dialect unread Spanner tableWarning lists every candidate dialect; split-target AGG returns undefined.
    const spUnread = loadModels(toYaml({
      ...reproObj(false), nonportable_extensions: undefined,
      datasets: [{...(reproObj(false).datasets as any[])[0], source: SP('orders')}],
    }));
    const spUnreadWarn = spUnread.warnings.find(w => w.startsWith("metric 't_pure':"))!;
    expect(spUnreadWarn).toContain(
        "no 'SPANNER', 'POSTGRES' or 'ANSI_SQL' dialect");
    expect(spUnreadWarn).toContain(
        "give this metric a 'SPANNER', 'POSTGRES' or 'ANSI_SQL' expression");
    const splitModel = loadModels(toYaml(doc('google', {
      entities: [{
        name: 'orders', source: SP('orders'), primary_key: ['id'],
        fields: [
          fld('id', {sql: 'id'}),
          fld('f1', dExpr('POSTGRES', 'col1')),
          fld('f2', dExpr('SPANNER', 'col2')),
        ],
        metrics: [
          {name: 'q1', expression: {sql: 'SUM(source.col1)'}},
          {name: 'q2', expression: {sql: 'SUM(source.col2)'}},
        ],
      }],
      metrics: [{name: 't_split', expression: {sql: 'AGG(orders.q1) + AGG(orders.q2)'}}],
    }))).models[0];
    expect(unboundAggSourceAdvice(
        splitModel.metrics[0], splitModel, ['SPANNER', 'POSTGRES'], "add it to 'metrics_exclude'",
        {metricName: 't_split'})).toBeUndefined();

    const extraAdvice = loadModels(toYaml(doc('google', {
      entities: [
        {name: 'orders', source: BQ('orders'), primary_key: ['id'], fields: [fld('id', {sql: 'id'})],
         metrics: [
           {name: 'q_two', expression: {sql: 'SUM(source.fee_a) + SUM(source.fee_b)'}},
           {name: 'q_pure', expression: {sql: 'SUM(source.shipping_fee)'}},
         ]},
        {name: 'src_e', source: BQ('src_e'), primary_key: ['id'],
         fields: [fld('id', {sql: 'id'}), fld('source', {sql: 'src'})],
         metrics: [{name: 'q_src', expression: {sql: 'SUM(source.x)'}}]},
      ],
      metrics: [
        {name: 't_two', expression: {sql: 'AGG(orders.q_two)'}},
        {name: 't_vendor', expression: {sql: 'AGG(orders.q_pure)', ...dExpr('SNOWFLAKE', 'SUM(orders.shipping_fee)')}},
        {name: 't_src', expression: {sql: 'AGG(src_e.q_src)'}},
      ],
    })));
    expect(extraAdvice.warnings.find(w => w.startsWith("metric 't_two':")))
        .toContain("bind fields directly to 'fee_a' and 'fee_b' on 'orders' across active bindings and give this metric a 'BIGQUERY' or 'ANSI_SQL' expression");
    const vendorWarn = extraAdvice.warnings.find(w => w.startsWith("metric 't_vendor':"))!;
    expect(vendorWarn).toContain(bqBindAdvice);
    expect(vendorWarn).not.toContain('give it one');
    const srcWarn = extraAdvice.warnings.find(w => w.startsWith("metric 't_src':"))!;
    expect(srcWarn).toContain("where field 'source' takes precedence over the source qualifier, so fix 'src_e.q_src'");
    expect(srcWarn).not.toContain('metrics_exclude');
    const srcPush = validatePushRequirements([{
      document: 'retail.yaml',
      model: {...extraAdvice.models[0], deployments: [{name: 'g', target: BQ_GRAPH}]},
    }]).find(e => e.startsWith("metric 't_src'"))!;
    expect(srcPush).toContain("where field 'source' takes precedence over the source qualifier, so fix 'src_e.q_src'");
    expect(srcPush).not.toContain('metrics_exclude');

    // Follow-the-advice (a): BigQuery unmapped source.shipping_fee.
    const fixedImp = await importSemanticModelYaml(toYaml(reproObj(true)), {
      flavor: 'ossie', strict: true, transpile: true,
    });
    expect(fixedImp.errors).toEqual([]);
    const out = yaml.parse(fixedImp.files[0].content);
    expect(out.metrics.map((m: any) => [m.name, bqEntry(m), spEntry(m)])).toEqual([
      ['t_pure', '(SUM(orders.shipping_fee))', '(SUM(orders.shipping_fee))'],
      ['t_mixed', '(SUM(orders.amount) + SUM(orders.shipping_fee))', '(SUM(orders.amount) + SUM(orders.shipping_fee))'],
      ['t_same', '(SUM(orders.qty))', '(SUM(orders.qty))'],
    ]);
    writeScope(dir, {noModel: true, files: {'retail.yaml': fixedImp.files[0].content}});
    spyOn(BigQueryClient.prototype, 'query').mockResolvedValue({status: 200, result: {}});
    const pushed = await runPush({}, {validateOnly: true});
    expect(pushed.code).toBe(0);
    expect(pushed.errors).toEqual([]);
    expect(generatePropertyGraph(loadModels(fixedImp.files[0].content).models[0], {graphName: 'p.d.g'}).ddl)
        .toContain('MEASURE((SUM(shipping_fee))) AS t_pure');

    // Follow-the-advice (b): model declares ship_fee, BQ profile rebinds/excludes it, then aligns & transpiles.
    const baseShip = loadModels(toYaml(doc('google', {
      entities: [{name: 'orders', source: BQ('orders'), primary_key: ['id'],
        fields: [fld('id', {sql: 'id'}), fld('ship_fee', {sql: 'shipping_fee'})],
        metrics: [{name: 'q', expression: {sql: 'SUM(source.shipping_fee)'}}]}],
      metrics: [{name: 't', expression: {sql: 'AGG(orders.q)'}}],
    }))).models[0];
    const mkBqProf = (fields: Array<Record<string, unknown>>, fieldsExclude?: string[]) =>
        loadProfileFile(toYaml({name: 'prod', entities: [{name: 'orders', source: BQ('o_p'),
          fields, ...(fieldsExclude ? {fields_exclude: fieldsExclude} : {})}]}), 'prod');
    for (const badProf of [mkBqProf([fld('id', bq('id')), fld('ship_fee', bq('prod_ship'))]),
                           mkBqProf([fld('id', bq('id'))], ['ship_fee'])]) {
      const errs = validateProfileCompleteness(baseShip, badProf, [], {document: 'retail.yaml'});
      expect(errs.find(e => e.includes(": metric 't' "))).toContain(`${bqBindAdvice}, or add it to 'metrics_exclude'`);
    }
    const alignedProf = mkBqProf([fld('id', bq('id')), fld('ship_fee', bq('shipping_fee'))]);
    const alignedModel = (await transpileModel({...baseShip, profiles: [alignedProf]})).model;
    expect(validateProfileCompleteness(alignedModel, alignedProf, [], {document: 'retail.yaml'})).toEqual([]);
    expect(validatePushRequirements([{document: 'retail.yaml', model: alignedModel}])).toEqual([]);

    // Non-Google ALLOYDB profile completeness and applyProfile parity.
    const ad = (e: string) => dExpr('ALLOYDB', e);
    const ansi = (e: string) => dExpr('ANSI_SQL', e);
    const adModel = (withAd: boolean) => loadModels(toYaml(doc('google', {
      entities: [
        {name: 'base_orders', primary_key: ['id'],
         fields: [fld('id', {sql: 'id'}), fld('ship_fee', {sql: 'shipping_fee'})]},
        {name: 'vip_orders', extends: ['base_orders'], primary_key: ['id'],
         fields: [fld('id', {sql: 'id'})],
         metrics: [{name: 'qv', expression: {sql: 'SUM(source.shipping_fee)', ...(withAd ? ad('SUM(shipping_fee)') : {})}}]},
        {name: 'std_orders', primary_key: ['id'],
         fields: [fld('id', {sql: 'id'}), fld('ship_fee', {sql: 'shipping_fee'})],
         metrics: [{name: 'qs', expression: {sql: 'SUM(source.shipping_fee)', ...(withAd ? ad('SUM(shipping_fee)') : {})}}]},
      ],
      metrics: [
        {name: 'ts', expression: {sql: 'AGG(std_orders.qs)', ...(withAd ? ad('SUM(std_orders.ship_fee)') : {})}},
        {name: 'tv', expression: {sql: 'AGG(vip_orders.qv)', ...(withAd ? ad('SUM(vip_orders.ship_fee)') : {})}},
      ],
    })), {bindingOptional: true}).models[0];
    const adBase = adModel(false);
    const adProf = (
        baseEnt: Record<string, unknown>, vipEnt: Record<string, unknown>,
        stdEnt: Record<string, unknown>) =>
        loadProfileFile(toYaml({name: 'ad', entities: [
          {name: 'base_orders', source: ALLOY('orders'), ...baseEnt},
          {name: 'vip_orders', source: ALLOY('orders'), ...vipEnt},
          {name: 'std_orders', source: ALLOY('orders'), ...stdEnt},
        ]}), 'ad');
    const adBoundFields = {fields: [fld('id', ad('id')), fld('ship_fee', ad('shipping_fee'))]};
    const subExclProf = adProf(adBoundFields, {fields: [fld('id', ad('id'))], fields_exclude: ['ship_fee']}, adBoundFields);
    const subExclErrs = validateProfileCompleteness(adBase, subExclProf, [], {document: 'retail.yaml'});
    expect(subExclErrs.find(e => e.includes(": metric 'tv' "))).toContain(
        "bind a field directly to 'shipping_fee' on 'vip_orders' across active bindings and give this metric an 'ALLOYDB' or 'ANSI_SQL' expression, or add it to 'metrics_exclude'");
    const subApplyWarns: string[] = [];
    applyProfile(adBase, subExclProf, {warnings: subApplyWarns});
    expect(subApplyWarns.find(w => w.startsWith("metric 'tv':"))).toContain(
        "give this metric an 'ALLOYDB' or 'ANSI_SQL' expression");
    const ownExclProf = adProf(adBoundFields, adBoundFields, {fields: [fld('id', ad('id'))], fields_exclude: ['ship_fee']});
    const ownExclErrs = validateProfileCompleteness(adBase, ownExclProf, [], {document: 'retail.yaml'});
    expect(ownExclErrs.find(e => e.includes(": metric 'ts' "))).toContain(
        "bind a field directly to 'shipping_fee' on 'std_orders' across active bindings and give this metric an 'ALLOYDB' or 'ANSI_SQL' expression, or add it to 'metrics_exclude'");
    const quotedFields = {fields: [fld('id', ad('id')), fld('ship_fee', ad('"shipping_fee"'))]};
    const quotedProf = adProf(quotedFields, quotedFields, quotedFields);
    const quotedErrs = validateProfileCompleteness(adBase, quotedProf, [], {document: 'retail.yaml'});
    expect(quotedErrs.find(e => e.includes(": metric 'tv' "))).toContain("; give it one, or add it to 'metrics_exclude'");
    expect(quotedErrs.find(e => e.includes(": metric 'tv' "))).not.toContain('without a field bound directly');
    for (const computed of ['shipping_fee # 1', "shipping_fee #> '{a}'"]) {
      const compFields = {fields: [fld('id', ad('id')), fld('ship_fee', ad(computed))]};
      const compErrs = validateProfileCompleteness(adBase, adProf(compFields, compFields, compFields), [], {document: 'retail.yaml'});
      expect(compErrs.find(e => e.includes(": metric 'tv' "))).toContain(
          "bind a field directly to 'shipping_fee' on 'vip_orders' across active bindings and give this metric an 'ALLOYDB' or 'ANSI_SQL' expression, or add it to 'metrics_exclude'");
    }
    const boundApplyWarns: string[] = [];
    applyProfile(adBase, quotedProf, {warnings: boundApplyWarns});
    const boundTvWarn = boundApplyWarns.find(w => w.startsWith("metric 'tv':"))!;
    expect(boundTvWarn).toContain('cannot run it');
    expect(boundTvWarn).not.toContain('without a field bound directly');
    expect(validateProfileCompleteness(adModel(true), quotedProf, [], {document: 'retail.yaml'})).toEqual([]);
    expect(validatePushRequirements([{document: 'retail.yaml', model: applyProfile(adModel(true), quotedProf)}])).toEqual([]);

    // Offline import with unread Cloud SQL and Spanner profiles uses applied profile bindings.
    const CSQL = 'cloudsql.googleapis.com/projects/p/locations/us-central1/instances/i/databases/db/schemas/public/tables/orders';
    const logicalSrcYaml = toYaml(doc('google', {
      entities: [{name: 'orders', primary_key: ['id'], fields: [fld('id'), fld('ship_fee')],
        metrics: [{name: 'q', expression: {sql: 'SUM(source.shipping_fee)'}}]}],
      metrics: [{name: 't', expression: {sql: 'AGG(orders.q)'}}],
    }));
    const bqSrcYaml = toYaml(doc('google', {
      entities: [{name: 'orders', source: BQ('orders'), primary_key: ['id'],
        fields: [fld('id', {sql: 'id'}), fld('ship_fee', {sql: 'shipping_fee'})],
        metrics: [{name: 'q', expression: {sql: 'SUM(source.shipping_fee)'}}]}],
      metrics: [{name: 't', expression: {sql: 'AGG(orders.q)'}}],
    }));
    const unreadProf = (name: string, source: string, fields: Array<Record<string, unknown>>, fieldsExclude?: string[]) => ({
      fileName: `retail.profile.${name}.yaml`,
      content: toYaml({name, entities: [{name: 'orders', source, fields, ...(fieldsExclude ? {fields_exclude: fieldsExclude} : {})}]}),
    });
    for (const pf of [
      unreadProf('csql', CSQL, [fld('id', ansi('id')), fld('ship_fee', ansi('shipping_fee'))]),
      unreadProf('sp_both', SP('orders'), [fld('id', ansi('id')), fld('ship_fee', {nonportable_dialects: [
        {dialect: 'SPANNER', expression: 'shipping_fee'}, {dialect: 'POSTGRES', expression: 'shipping_fee'},
      ]})]),
      unreadProf('sp_ansi', SP('orders'), [fld('id', ansi('id')), fld('ship_fee', ansi('shipping_fee'))]),
    ]) {
      const r = await importSemanticModelYaml(logicalSrcYaml, {flavor: 'google', strict: true, profileFiles: [pf]});
      expect(r.errors).toEqual([]);
      expect(r.warnings.some(w => w.includes("metric 't':") && w.includes('cannot run it'))).toBe(true);
      expect(r.warnings.join('\n')).not.toContain('without a field bound directly');
    }
    for (const [pf, wantDialects] of [
      [unreadProf('csql_rebind', CSQL, [fld('id', ansi('id')), fld('ship_fee', ansi('other_col'))]), "'POSTGRES', 'SQLSERVER'"],
      [unreadProf('sp_excl', SP('orders'), [fld('id', ansi('id'))], ['ship_fee']), "'SPANNER', 'POSTGRES'"],
    ] as const) {
      const r = await importSemanticModelYaml(bqSrcYaml, {flavor: 'google', strict: true, profileFiles: [pf]});
      expect(r.errors).toEqual([]);
      expect(r.warnings.some(w => w.includes("metric 't':") &&
          w.includes(`give this metric a ${wantDialects} or 'ANSI_SQL' expression`))).toBe(true);
    }
    const twoInlineSp = await importSemanticModelYaml(toYaml(doc('ossie', {
      datasets: [{name: 'orders', source: BQ('orders'), primary_key: ['id'],
        fields: [fld('id', {sql: 'id'}), fld('ship_fee', {sql: 'shipping_fee'})],
        metrics: [{name: 'q', expression: {sql: 'SUM(source.shipping_fee)'}}]}],
      metrics: [{name: 't', expression: {sql: 'AGG(orders.q)'}}],
      nonportable_extensions: [{vendor_name: 'GOOGLE', data: {profiles: [
        {name: 'sp_ok', entities: [{name: 'orders', source: SP('orders'),
          fields: [fld('id', sp('id')), fld('ship_fee', sp('shipping_fee'))]}]},
        {name: 'sp_other', entities: [{name: 'orders', source: SP('orders'),
          fields: [fld('id', sp('id')), fld('ship_fee', sp('other_col'))]}]},
      ]}}],
    })), {flavor: 'ossie', strict: true});
    expect(twoInlineSp.errors).toEqual([]);
    const spOkWarn = twoInlineSp.warnings.find(w => w.includes("profile 'sp_ok'") && w.includes("metric 't':"))!;
    expect(spOkWarn).toContain('cannot run it');
    expect(spOkWarn).not.toContain('without a field bound directly');
    expect(twoInlineSp.warnings.find(w => w.includes("profile 'sp_other'") && w.includes("metric 't':")))
        .toContain("give this metric a 'SPANNER', 'POSTGRES' or 'ANSI_SQL' expression");

    // Multi-AGG advice: same entity, two entities, and unmapped ref before source-shadowed ref.
    const multiAgg = (withFields: boolean) => doc('google', {
      entities: [
        {name: 'orders', source: BQ('orders'), primary_key: ['id'],
         fields: [fld('id', {sql: 'id'}), ...(withFields ? [fld('fee_a', {sql: 'fee_a'}), fld('fee_b', {sql: 'fee_b'})] : [])],
         metrics: [
           {name: 'q1', expression: {sql: 'SUM(source.fee_a)'}},
           {name: 'q2', expression: {sql: 'SUM(source.fee_b)'}},
         ]},
        ...(withFields ? [] : [
          {name: 'items', source: BQ('items'), primary_key: ['id'], fields: [fld('id', {sql: 'id'})],
           metrics: [{name: 'q2', expression: {sql: 'SUM(source.tax_b)'}}]},
          {name: 'src_e', source: BQ('src_e'), primary_key: ['id'],
           fields: [fld('id', {sql: 'id'}), fld('source', {sql: 'src'})],
           metrics: [{name: 'q_src', expression: {sql: 'SUM(source.x)'}}]},
        ]),
      ],
      metrics: [
        {name: 't_same_ent', expression: {sql: 'AGG(orders.q1) + AGG(orders.q2)'}},
        ...(withFields ? [] : [
          {name: 't_two_ent', expression: {sql: 'AGG(orders.q1) + AGG(items.q2)'}},
          {name: 't_then_src', expression: {sql: 'AGG(orders.q1) + AGG(src_e.q_src)'}},
        ]),
      ],
    });
    const multiLoaded = loadModels(toYaml(multiAgg(false)));
    expect(multiLoaded.warnings.find(w => w.startsWith("metric 't_same_ent':"))).toContain(
        "AGG(orders.q1) and AGG(orders.q2) reference source columns 'fee_a' and 'fee_b' on entity 'orders' without fields bound directly to them, so bind fields directly to 'fee_a' and 'fee_b' on 'orders' across active bindings and give this metric a 'BIGQUERY' or 'ANSI_SQL' expression, or exclude 't_same_ent' in a profile's 'metrics_exclude'");
    expect(multiLoaded.warnings.find(w => w.startsWith("metric 't_two_ent':"))).toContain(
        "AGG(orders.q1) references source column 'fee_a' on entity 'orders' and AGG(items.q2) references source column 'tax_b' on entity 'items' without fields bound directly to them, so bind fields directly to 'fee_a' on 'orders' and 'tax_b' on 'items' across active bindings and give this metric a 'BIGQUERY' or 'ANSI_SQL' expression, or exclude 't_two_ent' in a profile's 'metrics_exclude'");
    const thenSrcWarn = multiLoaded.warnings.find(w => w.startsWith("metric 't_then_src':"))!;
    expect(thenSrcWarn).toContain("where field 'source' takes precedence over the source qualifier, so fix 'src_e.q_src'");
    expect(thenSrcWarn).not.toContain('metrics_exclude');
    const multiFixed = await importSemanticModelYaml(toYaml(multiAgg(true)), {
      flavor: 'google', strict: true, transpile: true,
    });
    expect(multiFixed.errors).toEqual([]);
    expect(validatePushRequirements([{document: 'retail.yaml', model: loadModels(multiFixed.files[0].content).models[0]}])).toEqual([]);
  });
});
