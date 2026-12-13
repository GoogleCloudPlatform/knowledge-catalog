// Tests for 0.3.0 deployment-scoped missing-text checks, sameBinding whole-
// binding comparison, duplicate load-warning suppression, --no-deployment /
// --deployment using all declared deployments, and `kcmd profiles`.

import {afterEach, beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {ApiContext} from '../../../src/libts/gcp/context';
import {importSemanticModelYaml} from '../../../src/libts/semantic/import_model';
import {profiles} from '../../../src/tool/commands';
import {pinOssie03} from '../../libts/ossie03';
import {bqTable, CTX, runPush, writeScope} from './harness';

pinOssie03('1');

const GRAPH_DEFAULT = 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g_default';
const GRAPH_PROD = 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g_prod';
const KEY_FIELD = '{name: key, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: c_key}]}}';

function modelYaml(fieldExpr: string, deployments: Array<{name: string; target: string; profile?: string}> = []): string {
  const deps = deployments.length ?
      `deployments:\n${deployments.map(
          d => `  - {name: ${d.name}, target: ${d.target}${d.profile ? `, profile: ${d.profile}` : ''}}`).join('\n')}\n` :
      '';
  return `version: "0.3.0.dev0/google"\nname: commerce\n${deps}entities:\n  - name: Customer\n` +
      `    source: ${bqTable('customer')}\n    primary_key: [key]\n    fields:\n` +
      `      - ${KEY_FIELD}\n      - {name: x, expression: ${fieldExpr}}\n`;
}

function profileYaml(fieldExpr?: string): string {
  const fields = fieldExpr ? `    fields:\n      - ${KEY_FIELD}\n      - {name: x, expression: ${fieldExpr}}\n` : '';
  return `name: prod\nentities:\n  - name: Customer\n    source: ${bqTable('customer', 'prod')}\n    primary_key: [key]\n${fields}`;
}

describe('0.3.0 deployment-scoped missing-text checks', () => {
  let dir: string;
  let prevCwd: string;

  beforeEach(() => {
    prevCwd = process.cwd();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-03-profiles-'));
    process.chdir(dir);
  });

  afterEach(() => {
    mock.restore();
    process.chdir(prevCwd);
    fs.rmSync(dir, {recursive: true, force: true});
  });

  test('catalog-only push warns once for sql-only and vendor-only fields; deployed push refuses', async () => {
    for (const expr of [
      '{sql: c_x}',
      "{nonportable_dialects: [{dialect: SNOWFLAKE, expression: 'IFF(TRUE, c_key, 0)'}]}",
    ]) {
      writeScope(dir, {noModel: true, files: {'commerce.yaml': modelYaml(expr)}});
      const cat = await runPush({}, {validateOnly: true});
      expect(cat.code).toBe(0);
      expect(cat.errors).toEqual([]);
      expect(cat.warnings.filter(w => w.includes('Customer.x'))).toEqual([
        "Warning: field 'Customer.x' in model 'commerce' (commerce) has no expression for " +
        "BIGQUERY or ANSI_SQL, and the model file binds entity 'Customer' to a BIGQUERY source; give it one.",
      ]);
      expect(cat.warnings.join('\n')).not.toContain('kcmd import');

      writeScope(dir, {
        noModel: true,
        files: {'commerce.yaml': modelYaml(expr, [{name: 'g', target: GRAPH_DEFAULT}])},
      });
      const dep = await runPush({}, {validateOnly: true});
      expect(dep.code).toBe(1);
      expect(dep.errors.some(e => e.includes('Customer.x') && e.includes('give it one'))).toBe(true);
      expect(dep.errors.join('\n')).not.toContain('kcmd import');
    }
  });

  test('compares whole bindings (sameBinding) when profile restates a field with different sql', async () => {
    const MODEL_FIELD = "field 'Customer.x' in model 'commerce'";
    const PROD_FIELD = "profile 'prod': field 'Customer.x'";
    const matrix: Array<[Array<{name: string; target: string; profile?: string}>, number, string[], string[]]> = [
      [[{name: 'd1', target: GRAPH_DEFAULT}, {name: 'd2', target: GRAPH_PROD, profile: 'prod'}], 1, [MODEL_FIELD, PROD_FIELD], []],
      [[{name: 'd1', target: GRAPH_DEFAULT}], 1, [MODEL_FIELD], [PROD_FIELD]],
      [[{name: 'd2', target: GRAPH_PROD, profile: 'prod'}], 1, [PROD_FIELD], [MODEL_FIELD]],
      [[], 0, [], [MODEL_FIELD, PROD_FIELD]],
    ];
    for (const [deps, code, wantErrs, wantWarns] of matrix) {
      writeScope(dir, {noModel: true, files: {
        'commerce.yaml': modelYaml('{sql: c_x}', deps),
        'commerce.profile.prod.yaml': profileYaml('{sql: c_b}'),
      }});
      const res = await runPush({}, {validateOnly: true});
      expect(res.code).toBe(code);
      for (const e of wantErrs) expect(res.errors.some(x => x.includes(e))).toBe(true);
      for (const w of wantWarns) {
        expect(res.errors.some(x => x.includes(w))).toBe(false);
        expect(res.warnings.some(x => x.includes(w))).toBe(true);
      }
      if (code === 0) expect(res.warnings.filter(w => w.includes('Customer.x'))).toHaveLength(2);
    }
  });

  test('deployed prod still refuses an inherited unchanged sql-only field when default is undeployed', async () => {
    writeScope(dir, {
      noModel: true,
      files: {
        'commerce.yaml': modelYaml('{sql: c_x}', [{name: 'd2', target: GRAPH_PROD, profile: 'prod'}]),
        'commerce.profile.prod.yaml': profileYaml(),
      },
    });
    const res = await runPush({}, {validateOnly: true});
    expect(res.code).toBe(1);
    expect(res.errors.some(e => e.includes("profile 'prod': field 'Customer.x'"))).toBe(true);
    expect(res.warnings.some(w => w.includes("field 'Customer.x' in model 'commerce'"))).toBe(true);
  });

  test('--no-deployment and --deployment judge deployment status from all declared deployments', async () => {
    writeScope(dir, {
      noModel: true,
      files: {
        'commerce.yaml': modelYaml('{sql: c_x}', [
          {name: 'd1', target: GRAPH_DEFAULT}, {name: 'd2', target: GRAPH_PROD, profile: 'prod'},
        ]),
        'commerce.profile.prod.yaml': profileYaml('{sql: c_b}'),
      },
    });
    const noDep = await runPush({}, {validateOnly: true, deployment: false});
    expect(noDep.code).toBe(1);
    expect(noDep.errors.some(e => e.includes("field 'Customer.x' in model 'commerce'"))).toBe(true);
    expect(noDep.errors.some(e => e.includes("profile 'prod': field 'Customer.x'"))).toBe(true);

    const onlyD1 = await runPush({}, {validateOnly: true, deployment: ['d1']});
    expect(onlyD1.code).toBe(1);
    expect(onlyD1.errors.some(e => e.includes("profile 'prod': field 'Customer.x'"))).toBe(true);
  });

  async function runProfiles(opts: Parameters<typeof profiles>[0]) {
    spyOn(ApiContext, 'default').mockReturnValue(CTX);
    const logs: string[] = [];
    const warns: string[] = [];
    const errs: string[] = [];
    spyOn(console, 'log').mockImplementation((...a: unknown[]) => logs.push(a.join(' ')));
    spyOn(console, 'warn').mockImplementation((...a: unknown[]) => warns.push(a.join(' ')));
    spyOn(console, 'error').mockImplementation((...a: unknown[]) => errs.push(a.join(' ')));
    return {code: await profiles(opts), logs, warns, errs};
  }

  test('kcmd profiles prints model-file warning and --print-store allows undeployed sql-only named profile', async () => {
    writeScope(dir, {noModel: true, files: {'commerce.yaml': modelYaml('{sql: c_x}')}});
    const p = await runProfiles({});
    expect(p.code).toBe(0);
    expect(p.warns.some(w =>
        w.includes("profile 'default': warning:") && w.includes('Customer.x') && w.includes('give it one')))
        .toBe(true);
    expect(p.warns.join('\n')).not.toContain('kcmd import');

    const bqExpr = '{nonportable_dialects: [{dialect: BIGQUERY, expression: c_x}]}';
    writeScope(dir, {noModel: true, files: {
      'commerce.yaml': modelYaml(bqExpr, [{name: 'd1', target: GRAPH_DEFAULT}]),
      'commerce.profile.prod.yaml': profileYaml('{sql: c_b}'),
    }});
    const ps = await runProfiles({printStore: true});
    expect(ps.code).toBe(0);
    expect(ps.errs).toEqual([]);
    expect(ps.logs).toEqual(['bigquery:p/d']);
  });

  test('push accepts upper-case quoted sql metric qualifier and dedupes warning for colon doc names', async () => {
    const orderModel = (sql: string) =>
        `version: "0.3.0.dev0/google"\nname: commerce\nentities:\n  - name: Order\n` +
        `    source: ${bqTable('orders')}\n    primary_key: [id]\n    fields:\n` +
        `      - {name: id, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}}\n` +
        `      - {name: amount, expression: {sql: o_amt}}\nmetrics:\n  - name: rev\n    expression: {sql: '${sql}'}\n`;
    writeScope(dir, {noModel: true, files: {"a':b.yaml": orderModel('SUM("ORDER".amount)')}});
    const ok = await runPush({}, {validateOnly: true});
    expect(ok.code).toBe(0);
    expect(ok.errors).toEqual([]);
    expect(ok.warnings.filter(w => w.includes('Order.amount'))).toHaveLength(1);

    writeScope(dir, {noModel: true, files: {'commerce.yaml': orderModel('SUM("Order".amount)')}});
    const bad = await runPush({}, {validateOnly: true});
    expect(bad.code).toBe(1);
    expect(bad.errors[0]).toContain('only in upper case, so write "ORDER".');

    // First-party import on an undeployed sql-only model with an abstract entity
    // and sql-only metric deduplicates the field warning and keeps the metric warning.
    const impYaml =
        `version: "0.3.0.dev0/google"\nname: commerce\nentities:\n` +
        `  - {name: Base, abstract: true, fields: [{name: a}]}\n` +
        `  - {name: Order, source: ${bqTable('orders')}, primary_key: [id], fields: [{name: id, expression: {sql: o_id}}]}\n` +
        `metrics:\n  - {name: rev, entity: Order, expression: {sql: 'COUNT("ORDER".id)'}}\n`;
    const imp = await importSemanticModelYaml(impYaml, {flavor: 'google', strict: true});
    expect(imp.ok).toBe(true);
    expect(imp.warnings.filter(w => w.includes('Order.id'))).toHaveLength(1);
    expect(imp.warnings.some(w => w.includes("metric 'rev'"))).toBe(true);
  });

  const BQ_X = 'nonportable_dialects: [{dialect: BIGQUERY, expression: c_x}]';
  const UNREAD = "'sql' uses SQL syntax that kcmd's Ossie parser cannot read yet; checks that need a parse tree will skip it";
  const withMetric = (model: string, metric: string) => `${model}metrics:\n  - ${metric}\n`;
  const SAFE_CAST_COUNT = "'COUNT(SAFE_CAST(Customer.key AS INT64))'";

  // Each catalog-only push, and the one warning it gives for the field or metric whose sql kcmd cannot read.
  const unreadRows: Array<[string, Record<string, string>, string, string[]]> = [
    ['a field with an unreadable sql and a BIGQUERY entry',
     {'commerce.yaml': modelYaml(`{sql: 'SAFE_CAST(c_x AS INT64)', ${BQ_X}}`)},
     'Customer.x', [`Warning: [commerce] field 'Customer.x': ${UNREAD}`]],
    ['a metric with an unreadable sql and a BIGQUERY entry',
     {'commerce.yaml': withMetric(
         modelYaml(`{${BQ_X}}`),
         `{name: m, expression: {sql: ${SAFE_CAST_COUNT}, ` +
         "nonportable_dialects: [{dialect: BIGQUERY, expression: 'COUNT(Customer.key)'}]}}")},
     "metric 'm'", [`Warning: [commerce] metric 'm': ${UNREAD}`]],
    // The warning keeps the entity inference advice. The second line is the missing BigQuery text.
    ['a metric whose only text is an unreadable sql',
     {'commerce.yaml': withMetric(modelYaml(`{${BQ_X}}`), `{name: m, expression: {sql: ${SAFE_CAST_COUNT}}}`)},
     "metric 'm'", [
       `Warning: [commerce] metric 'm': ${UNREAD}, and entity inference was skipped (set 'entity' on the ` +
       `metric, or double-quote a reserved qualifier in upper case, such as "ORDER".amount)`,
       "Warning: [commerce] metric 'm': no 'BIGQUERY' or 'ANSI_SQL' dialect, so a BIGQUERY table cannot run " +
       "its 'sql' expression; give it one",
     ]],
    ['a profile that restates the field with an unreadable sql',
     {
       'commerce.yaml': modelYaml(`{${BQ_X}}`),
       'commerce.profile.prod.yaml': profileYaml(
           "{sql: 'SAFE_CAST(c_y AS INT64)', nonportable_dialects: [{dialect: BIGQUERY, expression: c_y}]}"),
     },
     'Customer.x', [`Warning: profile 'prod': [commerce] field 'Customer.x': ${UNREAD}`]],
    ['a model file and a profile with the same unreadable sql',
     {
       'commerce.yaml': modelYaml(`{sql: 'SAFE_CAST(c_x AS INT64)', ${BQ_X}}`),
       'commerce.profile.prod.yaml': profileYaml(
           "{sql: 'SAFE_CAST(c_x AS INT64)', nonportable_dialects: [{dialect: BIGQUERY, expression: c_y}]}"),
     },
     'Customer.x', [`Warning: [commerce] field 'Customer.x': ${UNREAD}`]],
  ];
  for (const [name, files, item, expected] of unreadRows) {
    test(`catalog-only push gives one unreadable-sql warning for ${name}`, async () => {
      writeScope(dir, {noModel: true, files});
      const res = await runPush({}, {validateOnly: true});
      expect(res.code).toBe(0);
      expect(res.errors).toEqual([]);
      expect(res.warnings.filter(w => w.includes(item))).toEqual(expected);
    });
  }

  test('a named profile warns about a sql-only metric unless a deployment uses it', async () => {
    const files = (deployments: Array<{name: string; target: string; profile?: string}>) => ({
      'commerce.yaml': withMetric(
          modelYaml(`{${BQ_X}}`, deployments), "{name: m, expression: {sql: 'COUNT(Customer.key)'}}"),
      'commerce.profile.prod.yaml': profileYaml(
          '{nonportable_dialects: [{dialect: BIGQUERY, expression: c_y}]}'),
    });
    const missing = "[commerce.profile.prod.yaml] profile 'prod': metric 'm' has no expression for BIGQUERY " +
        "or ANSI_SQL, and this profile's sources are BIGQUERY; give it one, or add it to 'metrics_exclude'";
    writeScope(dir, {noModel: true, files: files([])});
    const undeployed = await runPush({}, {validateOnly: true});
    expect(undeployed.code).toBe(0);
    expect(undeployed.errors).toEqual([]);
    expect(undeployed.warnings).toContain(`Warning: ${missing}`);

    writeScope(dir, {noModel: true, files: files([{name: 'g', target: GRAPH_PROD, profile: 'prod'}])});
    const deployed = await runPush({}, {validateOnly: true});
    expect(deployed.code).toBe(1);
    expect(deployed.errors).toContain(`Error: ${missing}`);
  });

  test('an undeployed profile that binds a field only with sql gets one warning for it', async () => {
    writeScope(dir, {noModel: true, files: {
      'commerce.yaml': modelYaml(`{${BQ_X}}`),
      'commerce.profile.prod.yaml': profileYaml('{sql: c_b}'),
    }});
    const res = await runPush({}, {validateOnly: true});
    expect(res.code).toBe(0);
    expect(res.warnings.filter(w => w.includes('Customer.x'))).toEqual([
      "Warning: [commerce.profile.prod.yaml] profile 'prod': field 'Customer.x' has no expression for " +
      "BIGQUERY or ANSI_SQL, and this profile's sources are BIGQUERY; give it one",
    ]);
  });

  // A model file with no primary_key or unique_keys of its own, and a profile that states an empty one.
  const keysModel = (keys: string) =>
      `version: "0.3.0.dev0/google"\nname: commerce\nentities:\n  - name: Customer\n` +
      `    source: ${bqTable('customer')}\n${keys}    fields:\n` +
      `      - ${KEY_FIELD}\n      - {name: x, expression: {${BQ_X}}}\n`;
  const keysProfile = (keys: string) =>
      `name: prod\nentities:\n  - name: Customer\n    source: ${bqTable('customer', 'prod')}\n${keys}` +
      `    fields:\n      - ${KEY_FIELD}\n` +
      `      - {name: x, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: c_y}]}}\n`;
  for (const [name, modelKeys, profileKeys, error] of [
    ['primary_key', '', '    primary_key: []\n',
     "profile 'prod': entity 'Customer' 'primary_key' is an empty list; list at least one field, or " +
     "leave 'primary_key' out to take the model file's"],
    ['unique_keys', '    primary_key: [key]\n', '    primary_key: [key]\n    unique_keys: []\n',
     "profile 'prod': entity 'Customer' 'unique_keys' is an empty list; list at least one key, or " +
     "leave 'unique_keys' out to take the model file's"],
  ]) {
    test(`a profile refuses an empty ${name} where the model file has none`, async () => {
      writeScope(dir, {noModel: true, files: {
        'commerce.yaml': keysModel(modelKeys),
        'commerce.profile.prod.yaml': keysProfile(profileKeys),
      }});
      const res = await runPush({}, {validateOnly: true});
      expect(res.code).toBe(1);
      expect(res.errors).toEqual([`Error: [commerce.profile.prod.yaml] ${error}`]);
    });
  }
});
