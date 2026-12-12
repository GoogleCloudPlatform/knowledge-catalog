// Tests for 0.3.0 deployment-scoped missing-text checks, sameBinding whole-
// binding comparison, duplicate load-warning suppression, --no-deployment /
// --deployment using all declared deployments, and `kcmd profiles`.

import {afterEach, beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {ApiContext} from '../../../src/libts/gcp/context';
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
    const filesFor = (deps: Array<{name: string; target: string; profile?: string}>) => ({
      'commerce.yaml': modelYaml('{sql: c_x}', deps),
      'commerce.profile.prod.yaml': profileYaml('{sql: c_b}'),
    });
    const MODEL_FIELD = "field 'Customer.x' in model 'commerce'";
    const PROD_FIELD = "profile 'prod': field 'Customer.x'";

    // Both default and prod deployed -> both error.
    writeScope(dir, {noModel: true, files: filesFor([
      {name: 'd1', target: GRAPH_DEFAULT}, {name: 'd2', target: GRAPH_PROD, profile: 'prod'},
    ])});
    const both = await runPush({}, {validateOnly: true});
    expect(both.code).toBe(1);
    expect(both.errors.some(e => e.includes(MODEL_FIELD))).toBe(true);
    expect(both.errors.some(e => e.includes(PROD_FIELD))).toBe(true);

    // Only default deployed -> model error, prod warning.
    writeScope(dir, {noModel: true, files: filesFor([{name: 'd1', target: GRAPH_DEFAULT}])});
    const onlyDef = await runPush({}, {validateOnly: true});
    expect(onlyDef.code).toBe(1);
    expect(onlyDef.errors.some(e => e.includes(MODEL_FIELD))).toBe(true);
    expect(onlyDef.errors.some(e => e.includes(PROD_FIELD))).toBe(false);
    expect(onlyDef.warnings.some(w => w.includes(PROD_FIELD))).toBe(true);

    // Only prod deployed -> model warning, prod error.
    writeScope(dir, {noModel: true, files: filesFor([{name: 'd2', target: GRAPH_PROD, profile: 'prod'}])});
    const onlyProd = await runPush({}, {validateOnly: true});
    expect(onlyProd.code).toBe(1);
    expect(onlyProd.errors.some(e => e.includes(PROD_FIELD))).toBe(true);
    expect(onlyProd.errors.some(e => e.includes(MODEL_FIELD))).toBe(false);
    expect(onlyProd.warnings.some(w => w.includes(MODEL_FIELD))).toBe(true);

    // Neither deployed -> both warn, exit 0, no duplicate load warnings.
    writeScope(dir, {noModel: true, files: filesFor([])});
    const neither = await runPush({}, {validateOnly: true});
    expect(neither.code).toBe(0);
    expect(neither.warnings.filter(w => w.includes('Customer.x'))).toHaveLength(2);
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

  test('kcmd profiles prints model-file missing-text warning for undeployed 0.3.0 models', async () => {
    writeScope(dir, {noModel: true, files: {'commerce.yaml': modelYaml('{sql: c_x}')}});
    spyOn(ApiContext, 'default').mockReturnValue(CTX);
    const warns: string[] = [];
    spyOn(console, 'log').mockImplementation(() => {});
    spyOn(console, 'warn').mockImplementation((...a: unknown[]) => warns.push(a.join(' ')));
    expect(await profiles({})).toBe(0);
    expect(warns.some(w =>
        w.includes("profile 'default': warning:") && w.includes('Customer.x') && w.includes('give it one')))
        .toBe(true);
    expect(warns.join('\n')).not.toContain('kcmd import');
  });

  test('kcmd profiles --print-store allows undeployed sql-only named profile beside deployed default', async () => {
    const bqExpr = '{nonportable_dialects: [{dialect: BIGQUERY, expression: c_x}]}';
    writeScope(dir, {
      noModel: true,
      files: {
        'commerce.yaml': modelYaml(bqExpr, [{name: 'd1', target: GRAPH_DEFAULT}]),
        'commerce.profile.prod.yaml': profileYaml('{sql: c_b}'),
      },
    });
    spyOn(ApiContext, 'default').mockReturnValue(CTX);
    const logs: string[] = [];
    const errs: string[] = [];
    spyOn(console, 'log').mockImplementation((...a: unknown[]) => logs.push(a.join(' ')));
    spyOn(console, 'error').mockImplementation((...a: unknown[]) => errs.push(a.join(' ')));
    expect(await profiles({printStore: true})).toBe(0);
    expect(errs).toEqual([]);
    expect(logs).toEqual(['bigquery:p/d']);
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
    expect(bad.errors[0]).toContain('only in upper case (\'"ORDER"\')');
  });
});
