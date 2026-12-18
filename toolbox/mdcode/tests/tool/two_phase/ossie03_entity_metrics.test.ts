// CLI wiring smoke tests for 0.3.0 entity-scoped metrics across push
// --validate-only, kcmd profiles, and kcmd import --input first-party.

import {afterEach, beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as YAML from 'yaml';

import {ApiContext} from '../../../src/libts/gcp/context';
import {importSemanticModelYaml} from '../../../src/libts/semantic/import_model';
import {allMetrics} from '../../../src/libts/semantic/ir';
import {createSemanticRuntimes} from '../../../src/libts/semantic/runtime/runtime';
import {profiles} from '../../../src/tool/commands';
import {pinOssie03} from '../../libts/ossie03';
import {bqGraph, bqTable, CTX, runPush, SPANNER, spannerGraph, writeScope} from './harness';

pinOssie03('1');

const GOOGLE = '0.3.0.dev0/google';
const dial = (dialect: string, expression: string) => ({nonportable_dialects: [{dialect, expression}]});
const BQ = (e: string) => dial('BIGQUERY', e);
const SP = (e: string) => dial('SPANNER', e);
const SP_ORDERS = `${SPANNER}/tables/orders`;

const profileEntity = (source: string, d: (e: string) => object) => ({
  name: 'orders', source, primary_key: ['id'],
  fields: [{name: 'id', expression: {sql: 'o_id', ...d('o_id')}}, {name: 'amount', expression: {sql: 'o_amt', ...d('o_amt')}}],
});

const modelYaml = (opts: {source?: string; d?: (e: string) => object; metrics: any[]; deployments?: any[]}) => {
  const d = opts.d ?? BQ;
  return YAML.stringify({
    version: GOOGLE, name: 'commerce',
    ...(opts.deployments ? {deployments: opts.deployments} : {}),
    entities: [{
      name: 'orders', source: opts.source ?? bqTable('orders'), primary_key: ['id'],
      fields: [{name: 'id', expression: {sql: 'o_id', ...d('o_id')}}, {name: 'amount', expression: {sql: 'o_amt', ...d('o_amt')}}],
      metrics: opts.metrics,
    }],
  });
};

describe('0.3.0 entity-scoped metrics CLI wiring', () => {
  let dir: string;
  let prevCwd: string;

  beforeEach(() => {
    prevCwd = process.cwd();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-03-ent-metrics-'));
    process.chdir(dir);
  });

  afterEach(() => {
    mock.restore();
    process.chdir(prevCwd);
    fs.rmSync(dir, {recursive: true, force: true});
  });

  const validatePush = (files: Record<string, string>) => {
    writeScope(dir, {noModel: true, files});
    return runPush({}, {validateOnly: true});
  };

  async function runProfiles(files: Record<string, string>) {
    writeScope(dir, {noModel: true, files});
    spyOn(ApiContext, 'default').mockReturnValue(CTX);
    const logs: string[] = [], warns: string[] = [], errs: string[] = [];
    spyOn(console, 'log').mockImplementation((...a: unknown[]) => logs.push(a.join(' ')));
    spyOn(console, 'warn').mockImplementation((...a: unknown[]) => warns.push(a.join(' ')));
    spyOn(console, 'error').mockImplementation((...a: unknown[]) => errs.push(a.join(' ')));
    return {code: await profiles({}), logs, warns, errs};
  }

  test('catalog-only push and undeployed profiles accept entity metrics, source.col, AGG(source.m), and opaque dialects without bogus warnings', async () => {
    const res = await validatePush({
      'commerce.yaml': modelYaml({
        metrics: [
          {name: 'total_amount', expression: {sql: 'SUM(amount)', ...BQ('SUM(amount)')}},
          {name: 'opaque_qual', expression: {sql: 'SUM(amount)', ...BQ('SUM(orders.amount)')}},
          {name: 'raw_total', expression: {sql: 'SUM(source.o_amt)'}},
          {name: 'src_rev', expression: {sql: 'AGG(source.total_rev)'}},
        ],
      }),
    });
    expect([res.code, res.errors]).toEqual([0, []]);
    expect(res.warnings.join('\n')).not.toMatch(/qualifier|orders\.src_rev/);

    const profRes = await runProfiles({
      'commerce.yaml': YAML.stringify({
        version: GOOGLE, name: 'commerce',
        entities: [{name: 'orders', primary_key: ['id'], fields: [{name: 'id'}, {name: 'amount'}],
          metrics: [{name: 'src_rev', expression: {sql: 'AGG(source.total_rev)'}}]}],
      }),
      'commerce.profile.bq_un.yaml': YAML.stringify({name: 'bq_un', entities: [profileEntity(bqTable('orders'), BQ)]}),
    });
    expect(profRes.code).toBe(0);
    expect([...profRes.warns, ...profRes.errs].join('\n')).not.toContain('orders.src_rev');
  });

  test('BigQuery push refuses AGG(source.m) and passes when profile excludes orders.src_rev', async () => {
    const blocked = await validatePush({
      'commerce.yaml': modelYaml({
        deployments: [{name: 'bq', target: bqGraph('g')}],
        metrics: [{name: 'src_rev', expression: {sql: 'AGG(source.total_rev)'}}],
      }),
    });
    expect(blocked.code).toBe(1);
    expect(blocked.errors.join('\n')).toContain("where metric 'orders.src_rev' calls AGG(source.total_rev); every kcmd source is a table");

    const ok = await validatePush({
      'commerce.yaml': modelYaml({
        deployments: [{name: 'bq', target: bqGraph('g'), profile: 'bq_prod'}],
        metrics: [{name: 'src_rev', expression: {sql: 'AGG(source.total_rev)'}}],
      }),
      'commerce.profile.bq_prod.yaml': YAML.stringify({
        name: 'bq_prod', metrics_exclude: ['orders.src_rev'], entities: [profileEntity(bqTable('orders'), BQ)],
      }),
    });
    expect([ok.code, ok.errors]).toEqual([0, []]);
  });

  test('Spanner default deployment refuses entity-scoped metrics; named profile with metrics_exclude passes', async () => {
    const blocked = await validatePush({
      'commerce.yaml': modelYaml({
        source: SP_ORDERS, d: SP,
        deployments: [{name: 'sp', target: spannerGraph('g')}],
        metrics: [{name: 'cnt', expression: {sql: 'COUNT(id)'}}],
      }),
    });
    expect(blocked.code).toBe(1);
    expect(blocked.errors.join('\n')).toContain("deployment 'sp' targets a Spanner graph and uses the model file's own bindings, but the model declares metrics");

    const ok = await validatePush({
      'commerce.yaml': modelYaml({
        source: SP_ORDERS, d: SP,
        deployments: [{name: 'sp', target: spannerGraph('g'), profile: 'sp_only'}],
        metrics: [{name: 'cnt', expression: {sql: 'COUNT(id)'}}],
      }),
      'commerce.profile.sp_only.yaml': YAML.stringify({
        name: 'sp_only', metrics_exclude: '*', entities: [profileEntity(SP_ORDERS, SP)],
      }),
    });
    expect([ok.code, ok.errors]).toEqual([0, []]);
  });

  test('kcmd profiles validates entity-scoped metrics_exclude and advises qualified names for bare entries', async () => {
    const res = await runProfiles({
      'commerce.yaml': modelYaml({metrics: [{name: 'cnt', expression: {sql: 'COUNT(id)'}}]}),
      'commerce.profile.good.yaml': YAML.stringify({name: 'good', metrics_exclude: ['orders.cnt'], entities: [{name: 'orders', source: bqTable('orders')}]}),
      'commerce.profile.bad.yaml': YAML.stringify({name: 'bad', metrics_exclude: ['cnt'], entities: [{name: 'orders', source: bqTable('orders')}]}),
    });
    expect(res.code).toBe(1);
    expect(res.logs.join('\n')).toContain("profile 'good'");
    expect(res.errs.join('\n')).toContain(
        "metric 'cnt' in 'metrics_exclude' is not in the logical model; an entity-scoped metric is named with its entity, as 'orders.cnt'");
  });

  test('kcmd import --input first-party accepts valid entity-scoped metrics, refuses invalid extension data, and reports invalid metric names together', async () => {
    const valid = modelYaml({
      metrics: [{name: 'total_amount', expression: {sql: 'SUM(amount)'}, nonportable_extensions: [{vendor_name: 'DBT', data: {owner: 'bi'}}]}],
    });
    expect((await importSemanticModelYaml(valid, {strict: true})).ok).toBe(true);

    const bad = `%YAML 1.1\n---\n${modelYaml({
      metrics: [{name: 'total_amount', expression: {sql: 'SUM(amount)'}, nonportable_extensions: [{vendor_name: 'DBT', data: {d: 'DATE'}}]}],
    }).replace('DATE', '2024-01-01')}`;
    const refused = await importSemanticModelYaml(bad, {strict: true});
    expect(refused.ok).toBe(false);
    expect(refused.errors.join('\n')).toContain("metric 'orders.total_amount': 'data' of entry 1 of 'nonportable_extensions'");

    const badNames = YAML.stringify({
      version: GOOGLE, name: 'commerce',
      entities: [{
        name: 'orders', source: bqTable('orders'), primary_key: ['id'],
        fields: [{name: 'id', expression: {sql: 'o_id', ...BQ('o_id')}}, {name: '1bad_field', expression: {sql: 'o_amt', ...BQ('o_amt')}}],
        metrics: [{name: '1bad_metric', expression: {sql: 'COUNT(*)'}}, {name: '2bad_metric', expression: {sql: 'COUNT(*)'}}],
      }],
    });
    const nameRes = await importSemanticModelYaml(badNames, {strict: true});
    expect(nameRes.ok).toBe(false);
    const out = nameRes.errors.join('\n');
    expect(out).toContain("entity 'orders': Field name '1bad_field' is not valid");
    expect(out).toContain("entity 'orders': Metric name '1bad_metric' is not valid");
    expect(out).toContain("entity 'orders': Metric name '2bad_metric' is not valid");

    // Entity-scoped metrics run normalizeDatatype and truncateDescription in Phase 3.
    const opaqueRes = await importSemanticModelYaml(modelYaml({
      metrics: [{name: 'rev', datatype: 'Opaque', expression: {sql: 'COUNT(*)'}}],
    }), {strict: true});
    expect(opaqueRes.ok).toBe(true);
    expect(opaqueRes.warnings).toContain("metric 'orders.rev': removed datatype 'Opaque', which kcmd reads as no datatype.");
    expect(opaqueRes.files[0].content).not.toContain('Opaque');

    const longDesc = YAML.stringify({
      version: GOOGLE, name: 'commerce',
      entities: [{
        name: 'orders', source: bqTable('orders'), primary_key: ['id'],
        fields: [{name: 'id', expression: {sql: 'o_id', ...BQ('o_id')}}],
        metrics: [{name: 'rev', description: 'a'.repeat(2001), expression: {sql: 'COUNT(*)'}}],
      }],
      metrics: [{name: 'top_m', entity: 'orders', description: 'b'.repeat(2001), expression: {sql: 'COUNT(orders.id)'}}],
    });
    const descRes = await importSemanticModelYaml(longDesc, {strict: true});
    expect(descRes.ok).toBe(false);
    expect(descRes.errors).toEqual([
      "metric 'orders.rev': 'description' has 2001 characters; shorten it to 2000 or fewer.",
      "metric 'top_m': 'description' has 2001 characters; shorten it to 2000 or fewer.",
    ]);

    const vanillaCase = YAML.stringify({
      version: '0.3.0.dev0', name: 'commerce',
      datasets: [{
        name: 'orders', source: bqTable('orders'), primary_key: ['id'],
        fields: [{name: 'id', expression: {sql: 'o_id', ...BQ('o_id')}}],
        metrics: [{name: 'rev', datatype: 'integer', expression: {sql: 'COUNT(*)'}}],
      }],
    });
    const caseRes = await importSemanticModelYaml(vanillaCase, {strict: true});
    expect(caseRes.ok).toBe(false);
    expect(caseRes.errors).toEqual(["metric 'orders.rev': write datatype 'integer' as 'Integer'."]);
  });

  test('createSemanticRuntimes drops excluded entity-scoped metrics for list and "*" metrics_exclude', async () => {
    const model = YAML.stringify({
      version: GOOGLE, name: 'commerce',
      deployments: [{name: 'bq', target: bqGraph('g'), profile: 'one'}],
      entities: [{
        name: 'orders', source: bqTable('orders'), primary_key: ['id'],
        fields: [{name: 'id', expression: {sql: 'o_id', ...BQ('o_id')}}, {name: 'amount', expression: {sql: 'o_amt', ...BQ('o_amt')}}],
        metrics: [
          {name: 'rev', expression: {sql: 'SUM(amount)', ...BQ('SUM(amount)')}},
          {name: 'cnt', expression: {sql: 'COUNT(id)', ...BQ('COUNT(id)')}},
        ],
      }],
      metrics: [{name: 'model_rev', entity: 'orders', expression: {sql: 'SUM(orders.amount)', ...BQ('SUM(orders.amount)')}}],
    });
    writeScope(dir, {
      noModel: true,
      files: {
        'commerce.yaml': model,
        'commerce.profile.one.yaml': YAML.stringify({
          name: 'one', metrics_exclude: ['orders.rev', 'model_rev'],
          entities: [{name: 'orders', source: bqTable('orders')}],
        }),
        'commerce.profile.all.yaml': YAML.stringify({
          name: 'all', metrics_exclude: '*',
          entities: [{name: 'orders', source: bqTable('orders')}],
        }),
      },
    });
    const one = await createSemanticRuntimes({path: dir, profile: 'one', ctx: CTX});
    if ('error' in one) throw new Error(one.error);
    expect(allMetrics(one[0].model).map(m => m.qualifiedName)).toEqual(['orders.cnt']);

    const all = await createSemanticRuntimes({path: dir, profile: 'all', ctx: CTX});
    if ('error' in all) throw new Error(all.error);
    expect(allMetrics(all[0].model)).toEqual([]);
  });

  test('BigQuery push validates entity-scoped measures, sql-only refusal, BIGQUERY AGG refusal, and duplicate measure names', async () => {
    const valid = await validatePush({
      'commerce.yaml': modelYaml({
        deployments: [{name: 'bq', target: bqGraph('g')}],
        metrics: [
          {name: 'total_amount', expression: {sql: 'SUM(amount)', ...BQ('SUM(amount)')}},
          {name: 'total_gross', expression: {sql: 'SUM(source.gross)', ...BQ('SUM(gross)')}},
        ],
      }),
    });
    expect([valid.code, valid.errors]).toEqual([0, []]);

    const sqlOnly = await validatePush({
      'commerce.yaml': modelYaml({
        deployments: [{name: 'bq', target: bqGraph('g')}],
        metrics: [
          {name: 'only_sql', expression: {sql: 'SUM(amount)'}},
          {name: 'shadowed_src', expression: {sql: 'SUM(source.amount)'}},
        ],
      }),
    });
    expect(sqlOnly.code).toBe(1);
    const onlySqlErr = sqlOnly.errors.find(e => e.startsWith("Error: metric 'orders.only_sql'"))!;
    expect(onlySqlErr).toContain("only a 'sql' expression");
    expect(onlySqlErr).toContain("add one with 'kcmd import <file> --input first-party --flavor google --transpile'");
    expect(onlySqlErr).toContain("after fixing this: metric 'orders.shadowed_src'");
    const shadowedErr = sqlOnly.errors.find(e => e.startsWith("Error: metric 'orders.shadowed_src'"))!;
    expect(shadowedErr).toContain("only a 'sql' expression");
    expect(shadowedErr).not.toContain('kcmd import');

    // A deployed BigQuery profile that unshadows base-shadowed `source.amount`
    // stops in `validateProfileCompleteness` without `--transpile` advice.
    const unshadowedDep = await validatePush({
      'commerce.yaml': modelYaml({
        deployments: [{name: 'bq', target: bqGraph('g'), profile: 'prod'}],
        metrics: [{name: 'shadowed_src', expression: {sql: 'SUM(source.amount)'}}],
      }),
      'commerce.profile.prod.yaml': YAML.stringify({
        name: 'prod',
        entities: [{
          name: 'orders', source: bqTable('orders_prod'),
          fields: [
            {name: 'id', expression: BQ('o_id')},
            {name: 'amount', expression: BQ('amount')},
          ],
        }],
      }),
    });
    expect(unshadowedDep.code).toBe(1);
    const compErr = unshadowedDep.errors.find(e => e.includes("profile 'prod': metric 'orders.shadowed_src'"))!;
    expect(compErr).toContain('has no expression for BIGQUERY or ANSI_SQL');
    expect(compErr).not.toContain('kcmd import');

    // A default-profile BigQuery deployment with a shadowing sibling profile
    // reaches `measurePlacementErrors` and withholds `--transpile` advice.
    const siblingShadowDep = await validatePush({
      'commerce.yaml': YAML.stringify({
        version: GOOGLE, name: 'commerce',
        deployments: [{name: 'bq', target: bqGraph('g')}],
        entities: [{
          name: 'orders', source: bqTable('orders'), primary_key: ['id'],
          fields: [
            {name: 'id', expression: {sql: 'o_id', ...BQ('o_id')}},
            {name: 'gross', expression: {sql: 'gross', ...BQ('gross')}},
          ],
          metrics: [{name: 'raw_gross', expression: {sql: 'SUM(source.gross)'}}],
        }],
      }),
      'commerce.profile.prod.yaml': YAML.stringify({
        name: 'prod',
        entities: [{
          name: 'orders', source: bqTable('orders_prod'),
          fields: [
            {name: 'id', expression: BQ('o_id')},
            {name: 'gross', expression: BQ('gross_usd')},
          ],
        }],
      }),
    });
    expect(siblingShadowDep.code).toBe(1);
    const placeErr = siblingShadowDep.errors.find(e => e.startsWith("Error: metric 'orders.raw_gross'"))!;
    expect(placeErr).toContain("targets a BigQuery graph with only a 'sql' expression");
    expect(placeErr).not.toContain('kcmd import');

    const bqAgg = await validatePush({
      'commerce.yaml': modelYaml({
        deployments: [{name: 'bq', target: bqGraph('g')}],
        metrics: [{name: 'bad_agg', expression: BQ('AGG(source.revenue)')}],
      }),
    });
    expect(bqAgg.code).toBe(1);
    expect(bqAgg.errors.join('\n')).toContain("metric 'orders.bad_agg' cannot be a measure: it holds no aggregate");

    const dup = await validatePush({
      'commerce.yaml': YAML.stringify({
        version: GOOGLE, name: 'commerce',
        deployments: [{name: 'bq', target: bqGraph('g')}],
        entities: [
          {
            name: 'orders', source: bqTable('orders'), primary_key: ['id'],
            fields: [{name: 'id', expression: {sql: 'o_id', ...BQ('o_id')}}, {name: 'amount', expression: {sql: 'o_amt', ...BQ('o_amt')}}],
            metrics: [{name: 'total', expression: {sql: 'SUM(amount)', ...BQ('SUM(amount)')}}],
          },
          {
            name: 'customers', source: bqTable('customers'), primary_key: ['id'],
            fields: [{name: 'id', expression: {sql: 'c_id', ...BQ('c_id')}}],
            metrics: [{name: 'TOTAL', expression: {sql: 'COUNT(id)', ...BQ('COUNT(id)')}}],
          },
        ],
      }),
    });
    expect(dup.code).toBe(1);
    expect(dup.errors.join('\n')).toContain("metrics 'orders.total' and 'customers.TOTAL' both become measure 'TOTAL'");
  });

  test('push refuses sql-only fields on BigQuery and Spanner with --transpile advice and accepts 0.3.0 self-relationships', async () => {
    const sqlOnly = (source: string, target: string) => YAML.stringify({
      version: GOOGLE, name: 'commerce',
      deployments: [{name: 'g', target}],
      entities: [{
        name: 'orders', source, primary_key: ['id'],
        fields: [{name: 'id', expression: {sql: 'o_id'}}],
      }],
    });
    const bq = await validatePush({'commerce.yaml': sqlOnly(bqTable('orders'), bqGraph('g'))});
    expect(bq.code).toBe(1);
    expect(bq.errors.join('\n')).toContain("field 'orders.id' in model 'commerce'");
    expect(bq.errors.join('\n')).toContain('has no expression for BIGQUERY or ANSI_SQL');
    expect(bq.errors.join('\n')).toContain('--transpile');

    const sp = await validatePush({'commerce.yaml': sqlOnly(SP_ORDERS, spannerGraph('g'))});
    expect(sp.code).toBe(1);
    expect(sp.errors.join('\n')).toContain('has no expression for SPANNER or ANSI_SQL');
    expect(sp.errors.join('\n')).toContain('give it one');
    expect(sp.errors.join('\n')).toContain('--transpile');

    const selfRel = YAML.stringify({
      version: GOOGLE, name: 'commerce',
      deployments: [{name: 'bq', target: bqGraph('g')}],
      entities: [{
        name: 'orders', source: bqTable('orders'), primary_key: ['id'],
        fields: [
          {name: 'id', expression: {sql: 'o_id', ...BQ('o_id')}},
          {name: 'parent_id', expression: {sql: 'o_parent_id', ...BQ('o_parent_id')}},
        ],
      }],
      relationships: [{name: 'parent_order', from: 'orders', to: 'orders', from_columns: ['parent_id'], to_columns: ['id']}],
    });
    const ok = await validatePush({'commerce.yaml': selfRel});
    expect([ok.code, ok.errors]).toEqual([0, []]);
  });

  test('push and profiles wire model-level AGG(entity.metric) checks and profile cascading', async () => {
    const aggModel = (modelSql: string) => YAML.stringify({
      version: GOOGLE, name: 'commerce',
      deployments: [{name: 'bq', target: bqGraph('g')}],
      entities: [{
        name: 'orders', source: bqTable('orders'), primary_key: ['id'],
        fields: [
          {name: 'id', expression: {sql: 'o_id', ...BQ('o_id')}},
          {name: 'amount', expression: {sql: 'o_amt', ...BQ('o_amt')}},
        ],
        metrics: [{name: 'total_amount', expression: {sql: 'SUM(amount)', ...BQ('SUM(amount)')}}],
      }],
      metrics: [{
        name: 'amount_per_order',
        expression: {sql: modelSql, ...BQ('(SUM(orders.amount)) / COUNT(orders.id)')},
      }],
    });
    expect(await validatePush({'commerce.yaml': aggModel('AGG(orders.total_amount) / COUNT(orders.id)')}))
        .toMatchObject({code: 0, errors: []});

    const bare = await validatePush({'commerce.yaml': aggModel('orders.total_amount / COUNT(orders.id)')});
    expect(bare.code).toBe(1);
    expect(bare.errors.join('\n')).toContain("write AGG(orders.total_amount).");

    const mod = await validatePush({'commerce.yaml': aggModel('AGG(orders.total_amount) FILTER (WHERE orders.id > 0)')});
    expect(mod.code).toBe(1);
    expect(mod.errors.join('\n')).toContain('has a FILTER clause; AGG takes no modifiers.');

    const baseFiles = {'commerce.yaml': aggModel('AGG(orders.total_amount) / COUNT(orders.id)')};
    const fieldExcl = await runProfiles({
      ...baseFiles,
      'commerce.profile.no_amt.yaml': YAML.stringify({
        name: 'no_amt',
        entities: [{
          name: 'orders', source: bqTable('orders'), primary_key: ['id'],
          fields: [{name: 'id', expression: {sql: 'o_id', ...BQ('o_id')}}],
          fields_exclude: ['amount'],
        }],
      }),
    });
    expect(fieldExcl.code).toBe(1);
    expect(fieldExcl.logs.join('\n')).toContain('metric amount_per_order (metric orders.total_amount is unavailable: field orders.amount is unbound)');
    expect(fieldExcl.errs.join('\n')).toContain("metric 'orders.total_amount' reaches 'orders.amount'");
    expect(fieldExcl.errs.join('\n')).toContain("metric 'amount_per_order' reaches 'orders.amount', which this profile excludes; 'orders.total_amount' via AGG");

    const metricExcl = await runProfiles({
      ...baseFiles,
      'commerce.profile.no_tot.yaml': YAML.stringify({
        name: 'no_tot', metrics_exclude: ['orders.total_amount'],
        entities: [profileEntity(bqTable('orders'), BQ)],
      }),
    });
    expect(metricExcl.code).toBe(1);
    expect(metricExcl.logs.join('\n')).toContain('metric amount_per_order (metric orders.total_amount is excluded)');
    expect(metricExcl.errs.join('\n')).toContain("metric 'amount_per_order' reaches 'orders.total_amount' via AGG, which this profile excludes; add 'amount_per_order' to 'metrics_exclude'");

    const bothExcl = await runProfiles({
      ...baseFiles,
      'commerce.profile.clean.yaml': YAML.stringify({
        name: 'clean', metrics_exclude: ['orders.total_amount', 'amount_per_order'],
        entities: [profileEntity(bqTable('orders'), BQ)],
      }),
    });
    expect([bothExcl.code, bothExcl.errs]).toEqual([0, []]);

    // Missing-text advice for an entity-scoped metric names dependent AGG model
    // metrics so following the advice succeeds on both `kcmd profiles` and deployed `push`.
    const missingTextModel = (extraMetrics: Array<Record<string, unknown>> = [], deployProfile?: string) => YAML.stringify({
      version: GOOGLE, name: 'commerce',
      ...(deployProfile ? {deployments: [{name: 'bq', target: bqGraph('g'), profile: deployProfile}]} : {}),
      entities: [{
        name: 'orders', source: bqTable('orders'), primary_key: ['id'],
        fields: [
          {name: 'id', expression: {sql: 'o_id', ...BQ('o_id')}},
          {name: 'amount', expression: {sql: 'o_amt', ...BQ('o_amt')}},
        ],
        metrics: [{name: 'total_amount', expression: {sql: 'SUM(amount)'}}],
      }],
      metrics: [
        {name: 'm', entity: 'orders', expression: {sql: 'AGG(orders.total_amount)', ...BQ('SUM(orders.amount)')}},
        ...extraMetrics,
      ],
    });
    const profNoExcl = YAML.stringify({name: 'p', entities: [profileEntity(bqTable('orders'), BQ)]});
    const profWithExcl = YAML.stringify({
      name: 'p', metrics_exclude: ['orders.total_amount', 'm'],
      entities: [profileEntity(bqTable('orders'), BQ)],
    });
    const missProf = await runProfiles({'commerce.yaml': missingTextModel(), 'commerce.profile.p.yaml': profNoExcl});
    expect(missProf.code).toBe(0);
    expect(missProf.warns.join('\n')).toContain(
        "metric 'orders.total_amount' has no expression for BIGQUERY or ANSI_SQL, and this profile's sources are BIGQUERY; give it one, add one with 'kcmd import <file> --input first-party --flavor google --transpile', or add it and dependent metric 'm' to 'metrics_exclude'");
    expect(await runProfiles({'commerce.yaml': missingTextModel(), 'commerce.profile.p.yaml': profWithExcl}))
        .toMatchObject({code: 0, errs: []});

    const missPush = await validatePush({'commerce.yaml': missingTextModel([], 'p'), 'commerce.profile.p.yaml': profNoExcl});
    expect(missPush.code).toBe(1);
    expect(missPush.errors.join('\n')).toContain(
        "give it one, add one with 'kcmd import <file> --input first-party --flavor google --transpile', or add it and dependent metric 'm' to 'metrics_exclude'");
    expect(await validatePush({'commerce.yaml': missingTextModel([], 'p'), 'commerce.profile.p.yaml': profWithExcl}))
        .toMatchObject({code: 0, errors: []});

    // Multiple non-excluded dependent metrics are all named; already-excluded ones are omitted.
    const twoDeps = await runProfiles({
      'commerce.yaml': missingTextModel([
        {name: 'm2', entity: 'orders', expression: {sql: 'AGG("ORDERS"."TOTAL_AMOUNT")', ...BQ('SUM(orders.amount)')}},
        {name: 'm_excl', entity: 'orders', expression: {sql: 'AGG(orders.total_amount)', ...BQ('SUM(orders.amount)')}},
      ]),
      'commerce.profile.p.yaml': YAML.stringify({
        name: 'p', metrics_exclude: ['m_excl'],
        entities: [profileEntity(bqTable('orders'), BQ)],
      }),
    });
    expect(twoDeps.code).toBe(0);
    expect(twoDeps.warns.join('\n')).toContain("add it and dependent metrics 'm', 'm2' to 'metrics_exclude'");

    // Invalid AGG(orders.amount) and disallowed AGG FILTER clauses report only
    // the AGG error, without bogus profile field-exclusion errors.
    for (const [label, sql, wantErr] of [
      ['AGG on field', 'AGG(orders.amount)', "calls AGG on field 'orders.amount'"],
      ['AGG with FILTER', 'AGG(orders.cnt) FILTER (WHERE orders.amount > 0)', 'has a FILTER clause; AGG takes no modifiers'],
    ] as const) {
      const badAggPush = await validatePush({
        'commerce.yaml': YAML.stringify({
          version: GOOGLE, name: 'commerce',
          entities: [{
            name: 'orders', source: bqTable('orders'), primary_key: ['id'],
            fields: [
              {name: 'id', expression: {sql: 'o_id', ...BQ('o_id')}},
              {name: 'amount', expression: {sql: 'o_amt', ...BQ('o_amt')}},
            ],
            metrics: [{name: 'cnt', expression: {sql: 'COUNT(id)'}}],
          }],
          metrics: [{name: 'bad', entity: 'orders', expression: {sql}}],
        }),
        'commerce.profile.no_amt.yaml': YAML.stringify({
          name: 'no_amt',
          entities: [{
            name: 'orders', source: bqTable('orders'), primary_key: ['id'],
            fields: [{name: 'id', expression: {sql: 'o_id', ...BQ('o_id')}}],
            fields_exclude: ['amount'],
          }],
        }),
      });
      expect(badAggPush.code, label).toBe(1);
      expect(badAggPush.errors.join('\n'), label).toContain(wantErr);
      expect(badAggPush.errors.join('\n'), label).not.toContain("metric 'bad' reaches 'orders.amount'");
    }

    // Model-level AGG over entity-scoped AGG(source.<measure>) skips misleading
    // BigQuery missing-text advice across catalog push, profiles, default
    // deployment, and deployed profile exclusion.
    const measureAggDoc = (deploy?: Record<string, unknown>) => YAML.stringify({
      version: GOOGLE, name: 'commerce',
      ...(deploy ? {deployments: [deploy]} : {}),
      entities: [{
        name: 'orders', source: bqTable('orders'), primary_key: ['id'],
        fields: [{name: 'id', expression: {sql: 'o_id', ...BQ('o_id')}}],
        metrics: [{name: 'src_rev', expression: {sql: 'AGG(source.total_rev)'}}],
      }],
      metrics: [{name: 'm', expression: {sql: 'AGG(orders.src_rev)'}}],
    });
    const measureProf = (metricsExclude?: string[]) => YAML.stringify({
      name: 'p',
      ...(metricsExclude ? {metrics_exclude: metricsExclude} : {}),
      entities: [{
        name: 'orders', source: bqTable('orders'), primary_key: ['id'],
        fields: [{name: 'id', expression: {sql: 'o_id', ...BQ('o_id')}}],
      }],
    });
    expect(await validatePush({'commerce.yaml': measureAggDoc()})).toMatchObject({code: 0, warnings: []});
    const measProf = await runProfiles({'commerce.yaml': measureAggDoc(), 'commerce.profile.p.yaml': measureProf()});
    expect([measProf.code, measProf.warns, measProf.errs]).toEqual([0, [], []]);
    const measDefault = await validatePush({'commerce.yaml': measureAggDoc({name: 'bq', target: bqGraph('g')})});
    expect(measDefault.code).toBe(1);
    expect(measDefault.errors.join('\n')).toContain("metric 'orders.src_rev' calls AGG(source.total_rev)");
    expect(measDefault.errors.join('\n')).not.toMatch(/metric 'm'/);
    const measDep = await validatePush({
      'commerce.yaml': measureAggDoc({name: 'bq', target: bqGraph('g'), profile: 'p'}),
      'commerce.profile.p.yaml': measureProf(),
    });
    expect(measDep.code).toBe(1);
    expect(measDep.errors.join('\n')).toContain("metric 'orders.src_rev' calls AGG(source.total_rev)");
    expect(measDep.errors.join('\n')).not.toMatch(/metric 'm'/);
    const measOneExcl = await validatePush({
      'commerce.yaml': measureAggDoc({name: 'bq', target: bqGraph('g'), profile: 'p'}),
      'commerce.profile.p.yaml': measureProf(['orders.src_rev']),
    });
    expect(measOneExcl.code).toBe(1);
    expect(measOneExcl.errors.join('\n')).toContain("metric 'm' reaches 'orders.src_rev' via AGG, which this profile excludes; add 'm' to 'metrics_exclude'");
    expect(measOneExcl.errors.join('\n')).not.toContain('give it one');
    expect(await validatePush({
      'commerce.yaml': measureAggDoc({name: 'bq', target: bqGraph('g'), profile: 'p'}),
      'commerce.profile.p.yaml': measureProf(['orders.src_rev', 'm']),
    })).toMatchObject({
      code: 0,
      errors: [],
      warnings: ["Note: model 'commerce' (commerce, deployment 'bq') leaves metrics 'orders.src_rev' and 'm' unavailable."],
    });

    // Vanilla 0.3.0.dev0 GOOGLE-block profiles cascade AGG dependencies identically.
    const vanillaProfileDoc = (metricsExclude?: string[]|'*') => YAML.stringify({
      version: '0.3.0.dev0', name: 'commerce',
      datasets: [{
        name: 'orders', source: SP_ORDERS, primary_key: ['id'],
        fields: [
          {name: 'id', expression: {sql: 'o_id'}},
          {name: 'amount', expression: {sql: 'o_amt'}},
        ],
        metrics: [{name: 'total_amount', expression: {sql: 'SUM(amount)'}}],
      }],
      metrics: [{name: 'm', expression: {sql: 'AGG(orders.total_amount)', ...BQ('SUM(orders.amount)')}}],
      nonportable_extensions: [{
        vendor_name: 'GOOGLE',
        data: {
          deployments: [{name: 'd', profile: 'bq', target: bqGraph('g')}],
          profiles: [{
            name: 'bq',
            ...(metricsExclude ? {metrics_exclude: metricsExclude} : {}),
            entities: [{
              name: 'orders', source: bqTable('orders'),
              fields: [
                {name: 'id', expression: {nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'o_id'}]}},
                {name: 'amount', expression: {nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'o_amt'}]}},
              ],
            }],
          }],
        },
      }],
    });
    const vanMiss = await validatePush({'commerce.yaml': vanillaProfileDoc()});
    expect(vanMiss.code).toBe(1);
    expect(vanMiss.errors.join('\n')).toContain("add it and dependent metric 'm' to 'metrics_exclude'");
    expect(await validatePush({'commerce.yaml': vanillaProfileDoc(['orders.total_amount', 'm'])}))
        .toMatchObject({code: 0, errors: []});
    expect(await validatePush({'commerce.yaml': vanillaProfileDoc('*')}))
        .toMatchObject({code: 0, errors: []});

    // import --input first-party handles valid and invalid unanchored AGG(E.m) without bogus anchor advice.
    const importDoc = (sql: string) => YAML.stringify({
      version: GOOGLE, name: 'commerce',
      entities: [
        {
          name: 'orders', source: bqTable('orders'), primary_key: ['id'],
          fields: [{name: 'id', expression: {sql: 'o_id'}}, {name: 'amount', expression: {sql: 'o_amt'}}],
          metrics: [{name: 'total_amount', expression: {sql: 'SUM(amount)'}}],
        },
        {
          name: 'customers', source: bqTable('customers'), primary_key: ['id'],
          fields: [{name: 'id', expression: {sql: 'c_id'}}],
          metrics: [{name: 'rev', expression: {sql: 'COUNT(id)'}}],
        },
      ],
      metrics: [{name: 'm', expression: {sql}}],
    });
    expect((await importSemanticModelYaml(importDoc('AGG(orders.total_amount)'), {strict: true})).ok).toBe(true);
    const multi = await importSemanticModelYaml(importDoc('COUNT(customers.id) / AGG(orders.total_amount)'), {strict: true});
    expect(multi.ok).toBe(false);
    expect(multi.errors).toEqual([
      "metric 'm': its expression reaches multiple entities (customers, orders); set 'entity' on the metric, or scope its expression to one entity.",
    ]);
    for (const [sql, want] of [
      ['AGG(*)', "'AGG(*)' is not valid"],
      ['AGG(orders.total_amount) FILTER (WHERE customers.id > 0)', 'has a FILTER clause; AGG takes no modifiers.'],
      ['AGG(orders.total_amount) FILTER (WHERE orders.id > 0 AND customers.id > 0)', 'has a FILTER clause; AGG takes no modifiers.'],
      ['AGG(orders.total_amount) FILTER (WHERE customers.id > 0) + COUNT(orders.id)', 'has a FILTER clause; AGG takes no modifiers.'],
      ['AGG(orders.amount) + COUNT(orders.id) + COUNT(customers.id)', "calls AGG on field 'orders.amount'"],
      ['AGG(orders.total_amount, customers.rev)', "'AGG(orders.total_amount, customers.rev)' is not valid"],
    ] as const) {
      const res = await importSemanticModelYaml(importDoc(sql), {strict: true});
      expect(res.ok, sql).toBe(false);
      expect(res.errors.join('\n'), sql).toContain(want);
      expect(res.errors.join('\n'), sql).not.toMatch(/reaches no declared|reaches multiple/);
    }
  });
});
