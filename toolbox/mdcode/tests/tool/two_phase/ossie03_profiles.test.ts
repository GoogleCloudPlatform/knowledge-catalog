// Tests for 0.3.0 deployment-scoped missing-text checks, sameBinding whole-
// binding comparison, duplicate load-warning suppression, the refusal of a
// `sql` kcmd's Ossie parser cannot read on push and import, --no-deployment /
// --deployment using all declared deployments, and `kcmd profiles`.

import {afterEach, beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {ApiContext} from '../../../src/libts/gcp/context';
import {importSemanticModelYaml} from '../../../src/libts/semantic/import_model';
import {googleBlockProfiles, loadModels} from '../../../src/libts/semantic/loader';
import {catalogForm} from '../../../src/libts/semantic/pull_update';
import {applyProfile, applyProfileFile, loadProfileFile, validateProfileCompleteness} from '../../../src/libts/semantic/resolve_profiles';
import {sourceDialects} from '../../../src/libts/semantic/source_dialect';
import {profiles} from '../../../src/tool/commands';
import {pinOssie03, withOssie03} from '../../libts/ossie03';
import {ALLOYDB, bqTable, CTX, runPush, SPANNER_CUSTOMER, writeScope} from './harness';

pinOssie03('1');

const GRAPH_DEFAULT = 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g_default';
const GRAPH_PROD = 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g_prod';
const KEY_FIELD = '{name: key, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: c_key}]}}';
const ADVICE_GOOGLE = "add one with 'kcmd import <file> --input first-party --flavor google --transpile'";
const ADVICE_OSSIE = "add one with 'kcmd import <file> --input first-party --flavor ossie --transpile'";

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
        `BIGQUERY or ANSI_SQL, and the model file binds entity 'Customer' to a BIGQUERY source; give it one, or ${ADVICE_GOOGLE}.`,
      ]);

      writeScope(dir, {
        noModel: true,
        files: {'commerce.yaml': modelYaml(expr, [{name: 'g', target: GRAPH_DEFAULT}])},
      });
      const dep = await runPush({}, {validateOnly: true});
      expect(dep.code).toBe(1);
      expect(dep.errors.some(e => e.includes('Customer.x') && e.includes(ADVICE_GOOGLE))).toBe(true);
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
        w.includes("profile 'default': warning:") && w.includes('Customer.x') && w.includes(ADVICE_GOOGLE)))
        .toBe(true);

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

  test('kcmd profiles --print-store refuses a deployed profile that binds a field with no text as the model file does', async () => {
    // With 'default' deployed too; a profile whose text differs is refused the same way.
    for (const prodX of ['{sql: c_x}', '{sql: c_b}']) {
      writeScope(dir, {noModel: true, files: {
        'commerce.yaml': modelYaml('{sql: c_x}', [
          {name: 'd1', target: GRAPH_DEFAULT}, {name: 'd2', target: GRAPH_PROD, profile: 'prod'},
        ]),
        'commerce.profile.prod.yaml': profileYaml(prodX),
      }});
      const ps = await runProfiles({profile: 'prod', printStore: true});
      mock.restore();
      expect(ps.code).toBe(1);
      expect(ps.logs).toEqual([]);
      expect(ps.errs).toEqual([
        "Error: [commerce.profile.prod.yaml] profile 'prod': field 'Customer.x' has no expression for BIGQUERY or " +
        `ANSI_SQL, and this profile's sources are BIGQUERY; give it one, or ${ADVICE_GOOGLE}`,
      ]);
    }
  });

  // A model file whose field x and metric n hold only `sql`, with `keys` beside its primary_key.
  const sqlOnlyModel = (keys = '', deployments = '') =>
      `version: "0.3.0.dev0/google"\nname: commerce\n${deployments}entities:\n  - name: Customer\n` +
      `    source: ${bqTable('customer')}\n    primary_key: [key]\n${keys}    fields:\n` +
      `      - ${KEY_FIELD}\n      - {name: x, expression: {sql: c_x}}\n` +
      `metrics:\n  - {name: n, expression: {sql: COUNT(Customer.key)}}\n`;
  // An undeployed profile prod that restates x with `sql` only.
  const SQL_ONLY_PROD =
      `name: prod\nentities:\n  - name: Customer\n    source: ${bqTable('customer', 'prod')}\n` +
      `    primary_key: [key]\n    fields:\n      - ${KEY_FIELD}\n      - {name: x, expression: {sql: c_y}}\n`;
  // Push's missing-text warnings about prod, tagged with `label` and optional blocking import error.
  const prodMissingText = (label: string, stop?: string) => {
    const advice = stop ? `${ADVICE_GOOGLE} after fixing this: ${stop}` : ADVICE_GOOGLE;
    return [
      `[${label}] profile 'prod': field 'Customer.x' has no expression for BIGQUERY or ANSI_SQL, and this ` +
          `profile's sources are BIGQUERY; give it one, or ${advice}`,
      `[${label}] profile 'prod': metric 'n' has no expression for BIGQUERY or ANSI_SQL, and this profile's ` +
          `sources are BIGQUERY; ${stop ? `give it one, add it to 'metrics_exclude', or ${advice}` :
              `give it one, ${advice}, or add it to 'metrics_exclude'`}`,
    ];
  };
  // The lines kcmd profiles prints under prod as warnings.
  const prodWarnings = (warns: string[]) => warns.filter(w => w.startsWith("  profile 'prod': warning: "));

  test('kcmd profiles shows an undeployed profile\'s missing-text warnings as push gives them', async () => {
    writeScope(dir, {noModel: true, files: {
      'commerce.yaml': sqlOnlyModel(),
      'commerce.profile.prod.yaml': SQL_ONLY_PROD,
    }});
    const push = await runPush({}, {validateOnly: true});
    expect(push.code).toBe(0);
    const expected = prodMissingText('commerce.profile.prod.yaml');
    for (const w of expected) expect(push.warnings).toContain(`Warning: ${w}`);
    mock.restore();
    const p = await runProfiles({});
    expect(p.code).toBe(0);
    expect(prodWarnings(p.warns)).toEqual(expected.map(w => `  profile 'prod': warning: ${w}`));
    expect(p.warns.join('\n')).not.toContain("no 'BIGQUERY' or 'ANSI_SQL' dialect");
  });

  test('kcmd profiles shows those warnings beside the errors of a profile that has its own', async () => {
    writeScope(dir, {noModel: true, files: {
      'commerce.yaml': sqlOnlyModel(),
      'commerce.profile.prod.yaml': `${SQL_ONLY_PROD}    unique_keys: [[x]]\n`,
    }});
    const p = await runProfiles({});
    expect(p.code).toBe(1);
    const keyErr = "[commerce.profile.prod.yaml] profile 'prod': entity 'Customer' states unique_keys, " +
        "and the model file states none; a profile's keys must keep the model file's key shape";
    expect(prodWarnings(p.warns))
        .toEqual(prodMissingText('commerce.profile.prod.yaml', keyErr).map(w => `  profile 'prod': warning: ${w}`));
    expect(p.errs).toEqual([
      '    push rejects:',
      `      ${keyErr}`,
    ]);
  });

  test('kcmd profiles keeps an undeployed profile\'s load warnings when push stops before checking it', async () => {
    for (const [deployment, stop] of [
      [`{name: d9, target: ${GRAPH_PROD}, profile: staging}`,
       "[commerce] model 'commerce': deployment 'd9' names unknown binding profile 'staging'; defined profiles: prod"],
      [`{name: d1, target: ${bqTable('not_a_graph')}}`,
       `Model 'commerce': deployment 'd1' targets '${bqTable('not_a_graph')}'`],
    ]) {
      writeScope(dir, {noModel: true, files: {
        'commerce.yaml': sqlOnlyModel('', `deployments:\n  - ${deployment}\n`),
        'commerce.profile.prod.yaml': SQL_ONLY_PROD,
      }});
      const p = await runProfiles({});
      mock.restore();
      expect(p.code).toBe(1);
      expect(prodWarnings(p.warns)).toEqual(["field 'Customer.x'", "metric 'n'"].map(item =>
        expect.stringContaining(
            `  profile 'prod': warning: [commerce] ${item}: no 'BIGQUERY' or 'ANSI_SQL' dialect, so a BIGQUERY table ` +
            `cannot run its 'sql' expression; give it one, or ${ADVICE_GOOGLE} after fixing this: ${stop}`)));
    }
  });

  test('kcmd profiles --profile keeps the load warning about a field the profile binds as the model file does', async () => {
    writeScope(dir, {noModel: true, files: {
      'commerce.yaml': modelYaml('{sql: c_x}'),
      'commerce.profile.prod.yaml': profileYaml('{sql: c_x}'),
    }});
    // The full report gives x's missing text once, under 'default', which a report narrowed to prod leaves out.
    const full = await runProfiles({});
    mock.restore();
    expect(full.code).toBe(0);
    expect(full.warns.filter(w => w.includes('Customer.x'))).toHaveLength(1);
    expect(prodWarnings(full.warns)).toEqual([]);
    const narrowed = await runProfiles({profile: 'prod'});
    expect(narrowed.code).toBe(0);
    expect(prodWarnings(narrowed.warns)).toEqual([
      "  profile 'prod': warning: [commerce] field 'Customer.x': no 'BIGQUERY' or 'ANSI_SQL' dialect, so a " +
      `BIGQUERY table cannot run its 'sql' expression; give it one, or ${ADVICE_GOOGLE}`,
    ]);
  });

  // The lines of a kcmd profiles report about field x.
  const xLines = (p: {errs: string[]; warns: string[]}) => [...p.errs, ...p.warns].filter(l => l.includes("'Customer.x'"));
  // validateInlineDialects' message about the model file's field x.
  const inlineX = (stop?: string) =>
      "field 'Customer.x' in model 'commerce' (commerce) has no expression for BIGQUERY or ANSI_SQL, and " +
      `the model file binds entity 'Customer' to a BIGQUERY source; give it one, or ${ADVICE_GOOGLE}${
          stop ? ` after fixing this: ${stop}` : ''}.`;

  test('kcmd profiles --profile prints a field once when a deployment uses the model file\'s bindings', async () => {
    writeScope(dir, {noModel: true, files: {
      'commerce.yaml': modelYaml('{sql: c_x}', [{name: 'd1', target: GRAPH_DEFAULT}]),
      'commerce.profile.prod.yaml': profileYaml('{sql: c_x}'),
    }});
    const p = await runProfiles({profile: 'prod'});
    expect(p.code).toBe(1);
    expect(xLines(p)).toEqual([`    ${inlineX()}`]);
  });

  test('kcmd profiles --profile reports a field left to the model file when the profile has its own error', async () => {
    writeScope(dir, {noModel: true, files: {
      'commerce.yaml': modelYaml("{sql: '1 + 1'}"),
      'commerce.profile.prod.yaml': `${profileYaml("{sql: '1 + 1'}")}    fields_exclude: [nosuch]\n`,
    }});
    const p = await runProfiles({profile: 'prod'});
    expect(p.code).toBe(1);
    const badExcl = "[commerce.profile.prod.yaml] profile 'prod': field 'Customer.nosuch' in 'fields_exclude' is not in the logical model";
    expect(p.errs.join('\n')).toContain(badExcl);
    expect(xLines(p)).toEqual([
      "  profile 'prod': warning: [commerce] field 'Customer.x': no 'BIGQUERY' or 'ANSI_SQL' dialect, so a BIGQUERY " +
      `table cannot run its 'sql' expression; give it one, or ${ADVICE_GOOGLE} after fixing this: ${badExcl}`,
    ]);
  });

  test('kcmd profiles prints a field once after push\'s checks stop before the profile checks', async () => {
    writeScope(dir, {noModel: true, files: {
      'commerce.yaml': modelYaml('{sql: c_x}', [{name: 'd9', target: GRAPH_PROD, profile: 'staging'}]),
      'commerce.profile.prod.yaml': profileYaml('{sql: c_x}'),
    }});
    const p = await runProfiles({});
    expect(p.code).toBe(1);
    expect(xLines(p)).toEqual([
      `  profile 'default': warning: ${inlineX("[commerce] model 'commerce': deployment 'd9' names unknown binding profile 'staging'; defined profiles: prod")}`,
    ]);
  });

  test('kcmd profiles reports a field once when the model file binds tables in more than one database', async () => {
    const order = (source: string) => `  - name: Order\n    source: ${source}\n    primary_key: [key]\n    fields:\n` +
        '      - {name: key, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: c_key}]}}\n';
    writeScope(dir, {noModel: true, files: {
      'commerce.yaml': modelYaml('{sql: c_x}') + order(`${ALLOYDB}/schemas/public/tables/orders`),
      'commerce.profile.prod.yaml': profileYaml('{sql: c_x}') + order(bqTable('order', 'prod')),
    }});
    const p = await runProfiles({});
    expect(p.code).toBe(1);
    expect(xLines(p)).toEqual([
      "  profile 'prod': warning: [commerce.profile.prod.yaml] profile 'prod': field 'Customer.x' has no expression " +
      `for BIGQUERY or ANSI_SQL, and this profile's sources are BIGQUERY; give it one, or ${ADVICE_GOOGLE} after ` +
      "fixing this: model 'commerce' (commerce) binds entities in more than one database ('Customer', 'Order'); " +
      "bind the model file's entities to tables in one database",
    ]);
  });

  test('kcmd profiles shows a GOOGLE-block profile\'s missing-text warnings tagged with the model file', async () => {
    const block = {name: 'prod', entities: [{
      name: 'Customer', source: bqTable('customer', 'prod'), primary_key: ['key'],
      fields: [
        {name: 'key', expression: {nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'c_key'}]}},
        {name: 'x', expression: {sql: 'c_y'}},
      ],
    }]};
    writeScope(dir, {noModel: true, files: {'commerce.yaml':
      `version: "0.3.0.dev0"\nname: commerce\nnonportable_extensions:\n  - vendor_name: GOOGLE\n` +
      `    data: ${JSON.stringify({profiles: [block]})}\ndatasets:\n  - name: Customer\n` +
      `    source: ${bqTable('customer')}\n    primary_key: [key]\n    fields:\n      - ${KEY_FIELD}\n` +
      `      - {name: x, expression: {sql: c_x}}\n`,
    }});
    const p = await runProfiles({});
    expect(p.code).toBe(0);
    expect(prodWarnings(p.warns)).toEqual([
      "  profile 'prod': warning: [commerce] profile 'prod': field 'Customer.x' has no expression for BIGQUERY or " +
      `ANSI_SQL, and this profile's sources are BIGQUERY; give it one, or ${ADVICE_OSSIE}`,
    ]);
  });

  test('kcmd profiles prints the model file\'s repeated unique key warning under default, as push does', async () => {
    const bqX = '{nonportable_dialects: [{dialect: BIGQUERY, expression: c_x}]}';
    const keys = (uniqueKeys: string) => (text: string) =>
        text.replace('    primary_key: [key]\n', `    primary_key: [key]\n    unique_keys: ${uniqueKeys}\n`);
    const repeated =
        "[commerce] entity 'Customer': unique_keys entry 2 (KEY) restates unique_keys entry 1.";
    // The model file alone, beside a named profile that states its own keys,
    // and beside one that restates the model file's repeated keys, whose
    // warning push and this report print once.
    for (const files of [
      {'commerce.yaml': keys('[[key], [KEY]]')(modelYaml(bqX))},
      {
        'commerce.yaml': keys('[[key], [KEY]]')(modelYaml(bqX)),
        'commerce.profile.prod.yaml': keys('[[key], [x]]')(profileYaml(bqX)),
      },
      {
        'commerce.yaml': keys('[[key], [KEY]]')(modelYaml(bqX)),
        'commerce.profile.prod.yaml': keys('[[key], [KEY]]')(profileYaml(bqX)),
      },
    ] as Array<Record<string, string>>) {
      writeScope(dir, {noModel: true, files});
      const push = await runPush({}, {validateOnly: true});
      expect(push.code).toBe(0);
      expect(push.warnings.filter(w => w.includes('unique_keys'))).toEqual([`Warning: ${repeated}`]);
      mock.restore();
      const p = await runProfiles({});
      expect(p.code).toBe(0);
      expect(p.warns.filter(w => w.includes('unique_keys'))).toEqual([`  profile 'default': warning: ${repeated}`]);
      mock.restore();
    }
  });

  test('flag off: kcmd profiles prints a 0.2.0 named profile as before, without its unread-SQL warning', async () => {
    await withOssie03('0', async () => {
      writeScope(dir, {noModel: true, files: {
        'commerce.yaml': `version: "0.2.0.dev0/google"\nsemantic_model:\n  - name: commerce\n    entities:\n` +
            `      - name: Customer\n        source: ${bqTable('customer')}\n        primary_key: [key]\n` +
            `        fields:\n          - {name: key, expression: c_key}\n`,
        'commerce.profile.prod.yaml': `name: prod\nentities:\n  - name: Customer\n` +
            `    source: ${bqTable('customer', 'prod')}\n    primary_key: [key]\n` +
            `    fields:\n      - {name: key, expression: "LOWER(c_key"}\n`,
      }});
      const push = await runPush({}, {validateOnly: true});
      expect(push.warnings.join('\n')).toContain('could not read the SQL');
      mock.restore();
      const p = await runProfiles({});
      expect(p).toEqual({
        code: 0,
        logs: [
          "Model 'commerce' (commerce_eg):",
          "  profile 'prod'",
          '    target: (none; no deployment names this profile)',
          '    sources:',
          '      Customer -> bigquery.googleapis.com/projects/test-project/datasets/prod/tables/customer',
          '    cannot answer: nothing withheld.',
        ],
        warns: [],
        errs: [],
      });
    });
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
  const withMetric = (model: string, metric: string) => `${model}metrics:\n  - ${metric}\n`;
  const SAFE_CAST_COUNT = "'COUNT(SAFE_CAST(Customer.key AS INT64))'";
  // The refusal of a 0.3.0 `sql` kcmd's Ossie parser cannot read, which stops where `position` says.
  const notOssie = (position: string) =>
      `'sql' is not OSSIE_SQL_2026 (${position}); write engine-specific SQL in a ` +
      `'nonportable_dialects' entry, such as BIGQUERY`;
  const FIELD_REFUSAL = notOssie(`line 1, column 15: expected an operator, ',' or ')', found 'AS'`);
  const METRIC_REFUSAL = notOssie(`line 1, column 30: expected an operator, ',' or ')', found 'AS'`);
  const MODEL_LOAD = "Error: Model document 'catalog/EntryGroups/commerce_eg/commerce.yaml': Semantic model load error:";

  // Each catalog-only push of a `sql` kcmd's Ossie parser cannot read, and the one error that refuses it.
  const refusedRows: Array<[string, Record<string, string>, string]> = [
    ['a field with SAFE_CAST in sql and a BIGQUERY entry',
     {'commerce.yaml': modelYaml(`{sql: 'SAFE_CAST(c_x AS INT64)', ${BQ_X}}`)},
     `${MODEL_LOAD} field 'Customer.x': ${FIELD_REFUSAL}`],
    ['a metric with SAFE_CAST in sql and a BIGQUERY entry',
     {'commerce.yaml': withMetric(
         modelYaml(`{${BQ_X}}`),
         `{name: m, expression: {sql: ${SAFE_CAST_COUNT}, ` +
         "nonportable_dialects: [{dialect: BIGQUERY, expression: 'COUNT(Customer.key)'}]}}")},
     `${MODEL_LOAD} metric 'm': ${METRIC_REFUSAL}`],
    ['a metric whose only text is a sql with SAFE_CAST',
     {'commerce.yaml': withMetric(modelYaml(`{${BQ_X}}`), `{name: m, expression: {sql: ${SAFE_CAST_COUNT}}}`)},
     `${MODEL_LOAD} metric 'm': ${METRIC_REFUSAL}`],
    ['a profile file that restates the field with SAFE_CAST in sql',
     {
       'commerce.yaml': modelYaml(`{${BQ_X}}`),
       'commerce.profile.prod.yaml': profileYaml(
           "{sql: 'SAFE_CAST(c_x AS INT64)', nonportable_dialects: [{dialect: BIGQUERY, expression: c_y}]}"),
     },
     `Error: [commerce.profile.prod.yaml] profile 'prod': entity 'Customer': field 'x': ${FIELD_REFUSAL}`],
    ['a model file and a profile file with the same SAFE_CAST sql',
     {
       'commerce.yaml': modelYaml(`{sql: 'SAFE_CAST(c_x AS INT64)', ${BQ_X}}`),
       'commerce.profile.prod.yaml': profileYaml(
           "{sql: 'SAFE_CAST(c_x AS INT64)', nonportable_dialects: [{dialect: BIGQUERY, expression: c_y}]}"),
     },
     `${MODEL_LOAD} field 'Customer.x': ${FIELD_REFUSAL}`],
  ];
  for (const [name, files, expected] of refusedRows) {
    test(`catalog-only push refuses ${name}`, async () => {
      writeScope(dir, {noModel: true, files});
      const res = await runPush({}, {validateOnly: true});
      expect(res.code).toBe(1);
      expect(res.errors).toEqual([expected]);
      expect(res.warnings.join('\n')).not.toContain('cannot read');
    });
  }

  test('import refuses a 0.3.0 field whose sql uses SAFE_CAST', async () => {
    const imp = await importSemanticModelYaml(
        modelYaml(`{sql: 'SAFE_CAST(c_x AS INT64)', ${BQ_X}}`), {flavor: 'google', strict: true});
    expect(imp.ok).toBe(false);
    expect(imp.errors).toEqual([`Semantic model load error: field 'Customer.x': ${FIELD_REFUSAL}`]);
  });

  // The refusal of a 0.3.0 `sql` that writes what OSSIE_SQL_2026 does not have, as `what` says.
  const notInOssie = (what: string) =>
      `'sql' ${what}; write engine-specific SQL in a 'nonportable_dialects' entry, such as BIGQUERY`;

  test('catalog-only push refuses a field whose sql calls a function the spec does not list', async () => {
    writeScope(dir, {noModel: true, files: {
      'commerce.yaml': modelYaml(`{sql: 'SAFE_DIVIDE(c_x, c_y)', ${BQ_X}}`),
    }});
    const res = await runPush({}, {validateOnly: true});
    expect(res.code).toBe(1);
    expect(res.errors).toEqual([
      `${MODEL_LOAD} field 'Customer.x': ${notInOssie('calls SAFE_DIVIDE, which is not an OSSIE_SQL_2026 function')}`,
    ]);
  });

  test('push and kcmd profiles refuse a field whose sql quotes a function name', async () => {
    writeScope(dir, {noModel: true, files: {'commerce.yaml': modelYaml(`{sql: '"DATE_TRUNC"(month, CURRENT_DATE)'}`)}});
    const refusal = `${MODEL_LOAD} field 'Customer.x': 'sql' calls the quoted name "DATE_TRUNC", which is not an ` +
        'OSSIE_SQL_2026 function; write the function name without quotes';
    const push = await runPush({}, {validateOnly: true});
    expect(push.code).toBe(1);
    expect(push.errors).toEqual([refusal]);
    mock.restore();
    const p = await runProfiles({});
    expect(p.code).toBe(1);
    expect(p.errs).toEqual(['push rejects:', `  ${refusal.slice('Error: '.length)}`]);
  });

  test('push and kcmd profiles refuse a call, CAST type or date part the spec does not write', async () => {
    for (const [sql, problem] of [
      ['ROUND(c_x)', notInOssie('calls ROUND with 1 argument; OSSIE_SQL_2026 writes ROUND(x, d)')],
      [`CAST(c_x AS "integer")`, `'sql' casts to the quoted name "integer", which is not an OSSIE_SQL_2026 ` +
          'type; write the type name without quotes'],
      ['DATE_TRUNC(month, c_d)', `'sql' gives DATE_TRUNC the date part month as a name; write the part as a ` +
          `string, such as 'month'`],
    ]) {
      writeScope(dir, {noModel: true, files: {'commerce.yaml': modelYaml(`{sql: '${sql.replace(/'/g, "''")}'}`)}});
      const refusal = `${MODEL_LOAD} field 'Customer.x': ${problem}`;
      const push = await runPush({}, {validateOnly: true});
      expect(push.code).toBe(1);
      expect(push.errors).toEqual([refusal]);
      mock.restore();
      const p = await runProfiles({});
      expect(p.code).toBe(1);
      expect(p.errs).toEqual(['push rejects:', `  ${refusal.slice('Error: '.length)}`]);
      mock.restore();
    }
  });

  // b/597063655: each rule's one refusal on push and kcmd profiles, and the advised form, or the form the advice
  // describes in words, which pushes.
  test('push and kcmd profiles refuse a CAST parameter, window, frame or nesting SQL:2003 does not take', async () => {
    // Each `sql` is written as a JSON string, which YAML reads as a double-quoted scalar, so a line break stays one.
    const field = (sql: string) => ({'commerce.yaml': modelYaml(`{sql: ${JSON.stringify(sql)}}`)});
    const metric = (sql: string) => ({
      'commerce.yaml': withMetric(modelYaml(`{${BQ_X}}`), `{name: m, expression: {sql: ${JSON.stringify(sql)}}}`),
    });
    // A metric that names its entity Customer, whose sql may read no name.
    const named = (sql: string) => ({
      'commerce.yaml': withMetric(
          modelYaml(`{${BQ_X}}`), `{name: m, entity: Customer, expression: {sql: ${JSON.stringify(sql)}}}`),
    });
    const rows: Array<[(sql: string) => Record<string, string>, string, string, string]> = [
      [field, 'CAST(c_x AS VARCHAR(0))',
       `field 'Customer.x': 'sql' casts to VARCHAR(0), whose length is 0; write a length of at least 1, such as ` +
           'VARCHAR(255)',
       'CAST(c_x AS VARCHAR(255))'],
      // Advice that adds ORDER BY says in words what to sort by, and the form written so pushes.
      [field, 'RANK() OVER (PARTITION BY c_y)',
       `field 'Customer.x': 'sql' calls RANK over a window with no ORDER BY, which RANK needs; write one that ` +
           'sorts by a column of its table',
       'RANK() OVER (PARTITION BY c_y ORDER BY c_x)'],
      // A line comment before OVER stays out of the advice.
      [field, 'ROW_NUMBER() -- c\n OVER (ROWS UNBOUNDED PRECEDING)',
       `field 'Customer.x': 'sql' calls ROW_NUMBER with the window frame ROWS UNBOUNDED PRECEDING, which ` +
           'ROW_NUMBER does not take; write it without the frame, as ROW_NUMBER() OVER ()',
       'ROW_NUMBER() OVER ()'],
      // In a metric, it says a field.
      [metric, 'LAG(Customer.x) OVER (PARTITION BY Customer.key)',
       `metric 'm': 'sql' calls LAG over a window with no ORDER BY, which LAG needs; write one that sorts by ` +
           'a field',
       'LAG(Customer.x) OVER (PARTITION BY Customer.key ORDER BY Customer.x)'],
      [metric, 'RANK() OVER (PARTITION BY Customer.x)',
       `metric 'm': 'sql' calls RANK over a window with no ORDER BY, which RANK needs; write one that sorts by ` +
           'a field',
       'RANK() OVER (PARTITION BY Customer.x ORDER BY Customer.key)'],
      [metric, 'SUM(Customer.x) OVER (RANGE 1 PRECEDING)',
       `metric 'm': 'sql' calls SUM with the window frame RANGE 1 PRECEDING and no ORDER BY, which a RANGE frame ` +
           'with an offset needs; write one that sorts by a field',
       'SUM(Customer.x) OVER (ORDER BY Customer.x RANGE 1 PRECEDING)'],
      // With one sort key too many, the advice keeps the first and shows the form.
      [metric, 'SUM(Customer.x) OVER (ORDER BY Customer.x, Customer.key RANGE 1 PRECEDING)',
       `metric 'm': 'sql' calls SUM with the window frame RANGE 1 PRECEDING and 2 ORDER BY keys, where a RANGE ` +
           'frame with an offset takes one; write one sort key, such as SUM(Customer.x) OVER (ORDER BY Customer.x ' +
           'RANGE 1 PRECEDING)',
       'SUM(Customer.x) OVER (ORDER BY Customer.x RANGE 1 PRECEDING)'],
      [metric, 'LAG(SUM(Customer.x), -1) OVER (ORDER BY Customer.x)',
       `metric 'm': 'sql' calls LAG with the offset -1, which is not an unsigned integer literal of scale 0; write ` +
           'one, such as LAG(SUM(Customer.x), 1) OVER (ORDER BY Customer.x)',
       'LAG(SUM(Customer.x), 1) OVER (ORDER BY Customer.x)'],
      [field, 'SUM(c_x) OVER (ORDER BY c_d ROWS BETWEEN CURRENT ROW AND 1 PRECEDING)',
       `field 'Customer.x': 'sql' writes the window frame ROWS BETWEEN CURRENT ROW AND 1 PRECEDING, whose bounds ` +
           'are in an order SQL:2003 does not take; write the earlier bound first, such as ROWS BETWEEN 1 PRECEDING ' +
           'AND CURRENT ROW',
       'SUM(c_x) OVER (ORDER BY c_d ROWS BETWEEN 1 PRECEDING AND CURRENT ROW)'],
      [metric, 'SUM(SUM(Customer.x))',
       `metric 'm': 'sql' calls SUM inside SUM, and an aggregate without OVER cannot hold another aggregate; ` +
           'aggregate once, such as SUM(Customer.x)',
       'SUM(Customer.x)'],
      // A metric that names its entity and reads no name gets the same words: the advice names no entity.
      [named, 'RANK() OVER ()',
       `metric 'm': 'sql' calls RANK over a window with no ORDER BY, which RANK needs; write one that sorts by a ` +
           'field',
       'RANK() OVER (ORDER BY Customer.x)'],
      [named, 'COUNT(*) OVER (RANGE 1 PRECEDING)',
       `metric 'm': 'sql' calls COUNT with the window frame RANGE 1 PRECEDING and no ORDER BY, which a RANGE ` +
           'frame with an offset needs; write one that sorts by a field',
       'COUNT(*) OVER (ORDER BY Customer.x RANGE 1 PRECEDING)'],
      [field, 'RANK() OVER ()',
       `field 'Customer.x': 'sql' calls RANK over a window with no ORDER BY, which RANK needs; write one that ` +
           'sorts by a column of its table',
       'RANK() OVER (ORDER BY c_x)'],
      // SQL:2011 6.10 SR 13 and 7.11 SR 7.
      [metric, 'COUNT(DISTINCT Customer.x) OVER (PARTITION BY Customer.key ORDER BY Customer.x)',
       `metric 'm': 'sql' calls COUNT with DISTINCT over a window with ORDER BY, which an aggregate with ` +
           'DISTINCT does not take; write its window without ORDER BY or a frame, as COUNT(DISTINCT Customer.x) ' +
           'OVER (PARTITION BY Customer.key)',
       'COUNT(DISTINCT Customer.x) OVER (PARTITION BY Customer.key)'],
      [field, 'SUM(c_x) OVER (PARTITION BY ROW_NUMBER() OVER (ORDER BY c_d))',
       `field 'Customer.x': 'sql' calls ROW_NUMBER with OVER inside the window of SUM, and a window cannot hold ` +
           'a window function; write the window function outside the window, such as ROW_NUMBER() OVER (ORDER BY c_d)',
       'ROW_NUMBER() OVER (ORDER BY c_d)'],
    ];
    for (const [files, sql, problem, advised] of rows) {
      writeScope(dir, {noModel: true, files: files(sql)});
      const refusal = `${MODEL_LOAD} ${problem}`;
      const push = await runPush({}, {validateOnly: true});
      expect([sql, push.code, push.errors]).toEqual([sql, 1, [refusal]]);
      mock.restore();
      const p = await runProfiles({});
      expect([sql, p.code, p.errs]).toEqual([sql, 1, ['push rejects:', `  ${refusal.slice('Error: '.length)}`]]);
      mock.restore();
      writeScope(dir, {noModel: true, files: files(advised)});
      const fixed = await runPush({}, {validateOnly: true});
      expect([advised, fixed.code, fixed.errors]).toEqual([advised, 0, []]);
      mock.restore();
    }
    // First-party import gives the load's refusal too.
    const imp = await importSemanticModelYaml(
        modelYaml(`{sql: 'NTILE(4) OVER ()', ${BQ_X}}`), {flavor: 'google', strict: true});
    expect(imp.ok).toBe(false);
    expect(imp.errors).toEqual([
      `Semantic model load error: field 'Customer.x': 'sql' calls NTILE over a window with no ORDER BY, which NTILE ` +
      'needs; write one that sorts by a column of its table',
    ]);
  });

  // b/597063655: an unquoted name takes no format character, so one is a syntax error, and the message shows it
  // by its code point.
  test('push and kcmd profiles refuse a bidirectional control in a sql name as a syntax error', async () => {
    // YAML reads \u202E in a double-quoted scalar as U+202E RIGHT-TO-LEFT OVERRIDE.
    writeScope(dir, {noModel: true, files: {
      'commerce.yaml': withMetric(
          modelYaml(`{sql: c_x, ${BQ_X}}`), `{name: m, expression: {sql: "COUNT(Customer.x\\u202E)"}}`),
    }});
    const refusal = `${MODEL_LOAD} metric 'm': 'sql' is not OSSIE_SQL_2026 (line 1, column 17: expected a token, ` +
        `found '<U+202E>'); write engine-specific SQL in a 'nonportable_dialects' entry, such as BIGQUERY`;
    const push = await runPush({}, {validateOnly: true});
    expect([push.code, push.errors]).toEqual([1, [refusal]]);
    mock.restore();
    const p = await runProfiles({});
    expect([p.code, p.errs]).toEqual([1, ['push rejects:', `  ${refusal.slice('Error: '.length)}`]]);
  });

  // apache/ossie#1085 + SQL:2003 5.2 SR 24/26/27: unquoted Unicode regular identifiers parse
  // and resolve by case-normal form, while reserved-word folds (caſe -> CASE) are refused.
  test('push and kcmd profiles accept Unicode regular identifiers and refuse reserved-word folds', async () => {
    writeScope(dir, {noModel: true, files: {
      'commerce.yaml': withMetric(
          modelYaml(`{sql: c_n\u00FAmero, ${BQ_X}}`), `{name: m, expression: {sql: 'COUNT(cu\u017Ftomer.x)'}}`),
    }});
    const okPush = await runPush({}, {validateOnly: true});
    expect([okPush.code, okPush.errors]).toEqual([0, []]);
    mock.restore();
    const okProf = await runProfiles({});
    expect([okProf.code, okProf.errs]).toEqual([0, []]);

    writeScope(dir, {noModel: true, files: {
      'commerce.yaml': withMetric(
          modelYaml(`{sql: c_x, ${BQ_X}}`), `{name: m, expression: {sql: 'COUNT(Customer.ca\u017Fe)'}}`),
    }});
    const refusal = `${MODEL_LOAD} metric 'm': 'sql' writes unquoted name 'ca\u017Fe', whose upper-case form ` +
        `'CASE' is a reserved word; quote it as "CASE"`;
    const push = await runPush({}, {validateOnly: true});
    expect([push.code, push.errors]).toEqual([1, [refusal]]);
    mock.restore();
    const p = await runProfiles({});
    expect([p.code, p.errs]).toEqual([1, ['push rejects:', `  ${refusal.slice('Error: '.length)}`]]);
  });

  // b/597063655: cross-path coverage across push, kcmd profiles, profile files, GOOGLE-block profiles,
  // inherited fields, catalogForm (pull), and first-party import (JSON, flow YAML, vanilla 0.3.0.dev0).
  test('push, kcmd profiles, profiles, inheritance, pull and import enforce the remaining 0.3.0 sql rules', async () => {
    const field = (sql: string) => ({'commerce.yaml': modelYaml(`{sql: ${JSON.stringify(sql)}}`)});
    const metric = (sql: string) => ({
      'commerce.yaml': withMetric(modelYaml(`{${BQ_X}}`), `{name: m, expression: {sql: ${JSON.stringify(sql)}}}`),
    });
    const refused: Array<[(sql: string) => Record<string, string>, string, string]> = [
      [field, 'CAST(c_x AS TIME(3))',
       `field 'Customer.x': ${notInOssie('casts to TIME(3), whose precision 3 is not 0, which SQL:2003 Core takes for TIME')}`],
      [field, 'CAST(c_x AS TIMESTAMP(3))',
       `field 'Customer.x': ${notInOssie('casts to TIMESTAMP(3), whose precision 3 is not 0 or 6, which SQL:2003 Core takes for TIMESTAMP')}`],
      [field, 'CAST(c_x AS DECIMAL(5, 10))',
       `field 'Customer.x': 'sql' casts to DECIMAL(5, 10), whose scale 10 is larger than its precision 5; write a precision at least as large as the scale, such as DECIMAL(10, 10)`],
      [field, 'TRY_CAST(c_x AS VARCHAR(0))',
       `field 'Customer.x': 'sql' casts to VARCHAR(0), whose length is 0; write a length of at least 1, such as VARCHAR(255)`],
      [field, 'COALESCE(c_x, "")',
       `field 'Customer.x': 'sql' writes the empty quoted name "", which SQL:2003 does not take; write at least one character between the quotes`],
      [metric, 'MEDIAN(Customer.x) OVER (ORDER BY Customer.key)',
       `metric 'm': 'sql' calls MEDIAN over a window with ORDER BY, which MEDIAN does not take; write its window without ORDER BY or a frame, as MEDIAN(Customer.x) OVER ()`],
      [metric, 'APPROX_PERCENTILE(Customer.x, 0.5) OVER (ORDER BY Customer.key)',
       `metric 'm': 'sql' calls APPROX_PERCENTILE over a window with ORDER BY, which APPROX_PERCENTILE does not take; write its window without ORDER BY or a frame, as APPROX_PERCENTILE(Customer.x, 0.5) OVER ()`],
      [metric, 'APPROX_COUNT_DISTINCT(Customer.x) OVER (ORDER BY Customer.key)',
       `metric 'm': 'sql' calls APPROX_COUNT_DISTINCT over a window with ORDER BY, which APPROX_COUNT_DISTINCT does not take; write its window without ORDER BY or a frame, as APPROX_COUNT_DISTINCT(Customer.x) OVER ()`],
      [metric, 'PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY Customer.x) OVER (ORDER BY Customer.key)',
       `metric 'm': 'sql' calls PERCENTILE_CONT with WITHIN GROUP over a window with ORDER BY, which an aggregate with WITHIN GROUP does not take; write its window without ORDER BY or a frame, as PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY Customer.x) OVER ()`],
      [metric, 'PERCENTILE_DISC(0.5) WITHIN GROUP (ORDER BY Customer.x) OVER (ROWS UNBOUNDED PRECEDING)',
       `metric 'm': 'sql' calls PERCENTILE_DISC with WITHIN GROUP over a window with a frame, which an aggregate with WITHIN GROUP does not take; write its window without ORDER BY or a frame, as PERCENTILE_DISC(0.5) WITHIN GROUP (ORDER BY Customer.x) OVER ()`],
      ...['STDDEV', 'STDDEV_POP', 'STDDEV_SAMP', 'VARIANCE', 'VAR_POP', 'VAR_SAMP'].map(
          (fn): [(sql: string) => Record<string, string>, string, string] => [
            metric, `${fn}(DISTINCT Customer.x)`,
            `metric 'm': ${notInOssie(`calls ${fn} with DISTINCT; OSSIE_SQL_2026 writes ${fn}(expr)`)}`,
          ]),
      [metric, 'MIN(DISTINCT Customer.x) OVER (ORDER BY Customer.key)',
       `metric 'm': 'sql' calls MIN with DISTINCT over a window with ORDER BY, which an aggregate with DISTINCT does not take; write its window without ORDER BY or a frame, as MIN(DISTINCT Customer.x) OVER ()`],
      [metric, 'MAX(DISTINCT Customer.x) OVER (PARTITION BY Customer.key ROWS UNBOUNDED PRECEDING)',
       `metric 'm': 'sql' calls MAX with DISTINCT over a window with a frame, which an aggregate with DISTINCT does not take; write its window without ORDER BY or a frame, as MAX(DISTINCT Customer.x) OVER (PARTITION BY Customer.key)`],
      [metric, 'MEDIAN(SUM(Customer.x)) OVER ()',
       `metric 'm': 'sql' calls SUM inside MEDIAN, and MEDIAN cannot hold another aggregate; aggregate once, such as SUM(Customer.x)`],
      [metric, 'APPROX_PERCENTILE(SUM(Customer.x), 0.5) OVER ()',
       `metric 'm': 'sql' calls SUM inside APPROX_PERCENTILE, and APPROX_PERCENTILE cannot hold another aggregate; aggregate once, such as SUM(Customer.x)`],
      [metric, 'PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY SUM(Customer.x)) OVER ()',
       `metric 'm': 'sql' calls SUM inside PERCENTILE_CONT, and an aggregate with WITHIN GROUP cannot hold another aggregate; aggregate once, such as SUM(Customer.x)`],
      [metric, 'SUM(AGG(Customer.m) OVER ())',
       `metric 'm': 'sql' calls AGG with OVER inside SUM, and an aggregate cannot hold a window function; write the window function outside the aggregate`],
      [field, 'CAST(c_x AS TIME(03))',
       `field 'Customer.x': ${notInOssie('casts to TIME(03), whose precision 3 is not 0, which SQL:2003 Core takes for TIME')}`],
      [field, 'SUM(c_x) OVER (ORDER BY c_d RANGE BETWEEN c_n PRECEDING AND 1.0000000000000001 PRECEDING)',
       `field 'Customer.x': 'sql' writes the window frame RANGE BETWEEN c_n PRECEDING AND 1.0000000000000001 PRECEDING, whose offset c_n is not an unsigned number literal; write an unsigned number literal, such as RANGE BETWEEN 1.0000000000000001 PRECEDING AND 1 PRECEDING`],
      [field, 'DATE_TRUNC(1 /* c */ + 2, c_d)',
       `field 'Customer.x': ${notInOssie('gives DATE_TRUNC the date part 1 + 2, which is not an OSSIE_SQL_2026 date part for DATE_TRUNC')}`],
      [metric, 'SUM(Customer.x) OVER (PARTITION BY AGG(LAG(Customer.x) OVER (ORDER BY Customer.key)))',
       `metric 'm': 'sql' calls LAG with OVER inside the window of SUM, and a window cannot hold a window function; write the window function outside the window, such as LAG(Customer.x) OVER (ORDER BY Customer.key)`],
      [metric, 'SUM(Customer.x) OVER (PARTITION BY AGG(Customer.x) OVER (ORDER BY Customer.key))',
       `metric 'm': 'sql' calls AGG with OVER inside the window of SUM, and a window cannot hold a window function; write the window function outside the window`],
      [metric, 'SUM(AGG(LAG(Customer.x) OVER (ORDER BY Customer.key)))',
       `metric 'm': 'sql' calls LAG with OVER inside SUM, and an aggregate cannot hold a window function; write the window function outside the aggregate, such as LAG(Customer.x) OVER (ORDER BY Customer.key)`],
      [field, 'SUM(c_x) OVER (ORDER BY c_d ROWS BETWEEN CURRENT ROW AND 0 PRECEDING)',
       `field 'Customer.x': 'sql' writes the window frame ROWS BETWEEN CURRENT ROW AND 0 PRECEDING, whose bounds are in an order SQL:2003 does not take; write the earlier bound first, such as ROWS BETWEEN 0 PRECEDING AND CURRENT ROW`],
      [field, 'SUM(c_x) OVER (ORDER BY c_d ROWS 0 FOLLOWING)',
       `field 'Customer.x': 'sql' writes the window frame ROWS 0 FOLLOWING, whose bounds are in an order SQL:2003 does not take, since a frame of one bound ends at the current row; write the earlier bound first, such as ROWS BETWEEN CURRENT ROW AND 0 FOLLOWING`],
      [field, 'c_x\u00A0+ 1', `field 'Customer.x': ${notOssie("line 1, column 4: expected a token, found '<U+00A0>'")}`],
      [field, 'c_x\u200B + 1', `field 'Customer.x': ${notOssie("line 1, column 4: expected a token, found '<U+200B>'")}`],
      [field, 'c_x\u2028+ 1', `field 'Customer.x': ${notOssie("line 1, column 4: expected a token, found '<U+2028>'")}`],
      [field, 'c_x + \u0301c_y', `field 'Customer.x': ${notOssie("line 1, column 7: expected a token, found '<U+0301>'")}`],
      [field, '1 "a\u202Eb"', `field 'Customer.x': ${notOssie(`line 1, column 3: expected an operator or the end of the text, found '"a<U+202E>b"'`)}`],
      [field, "DATE '2024-13-01'",
       `field 'Customer.x': 'sql' writes DATE '2024-13-01', whose month 13 is outside 01 to 12; write a valid DATE literal in the Gregorian calendar, such as DATE '2024-01-15'`],
      [field, "TIME '10:30:00.123'",
       `field 'Customer.x': ${notInOssie("writes TIME '10:30:00.123', which has fractional seconds that SQL:2003 Core does not take for TIME")}`],
      [field, "TIMESTAMP_NTZ '2024-01-15 10:30:00+05:00'",
       `field 'Customer.x': ${notInOssie("writes TIMESTAMP_NTZ '2024-01-15 10:30:00+05:00', which has a time zone offset that TIMESTAMP_NTZ does not take")}`],
    ];
    for (const [files, sql, problem] of refused) {
      writeScope(dir, {noModel: true, files: files(sql)});
      const refusal = `${MODEL_LOAD} ${problem}`;
      const push = await runPush({}, {validateOnly: true});
      expect([sql, push.code, push.errors]).toEqual([sql, 1, [refusal]]);
      mock.restore();
      const p = await runProfiles({});
      expect([sql, p.code, p.errs]).toEqual([sql, 1, ['push rejects:', `  ${refusal.slice('Error: '.length)}`]]);
      mock.restore();
    }
    for (const sql of [
      'SUM(c_x) OVER (ORDER BY c_d ROWS 1. PRECEDING)', 'NTILE(+4) OVER (ORDER BY c_d)',
      'PERCENT_RANK() OVER ()', 'CUME_DIST() OVER ()',
    ]) {
      writeScope(dir, {noModel: true, files: field(sql)});
      const push = await runPush({}, {validateOnly: true});
      expect([sql, push.code, push.errors]).toEqual([sql, 0, []]);
      mock.restore();
      const p = await runProfiles({});
      expect([sql, p.code, p.errs]).toEqual([sql, 0, []]);
      mock.restore();
    }

    const TIME3 = notInOssie('casts to TIME(3), whose precision 3 is not 0, which SQL:2003 Core takes for TIME');
    // Profile file refusal via push and kcmd profiles.
    writeScope(dir, {noModel: true, files: {
      'commerce.yaml': modelYaml(`{${BQ_X}}`),
      'commerce.profile.prod.yaml': profileYaml("{sql: 'CAST(c_x AS TIME(3))'}"),
    }});
    const profErr = `Error: [commerce.profile.prod.yaml] profile 'prod': entity 'Customer': field 'x': ${TIME3}`;
    expect((await runPush({}, {validateOnly: true})).errors).toEqual([profErr]);
    mock.restore();
    expect((await runProfiles({})).errs).toEqual(['    push rejects:', `      ${profErr.slice('Error: '.length)}`]);
    mock.restore();

    // Vanilla GOOGLE-block profile refusal via push, kcmd profiles, and googleBlockProfiles.
    const vanillaBlock = JSON.stringify({
      version: '0.3.0.dev0', name: 'commerce',
      datasets: [{name: 'Customer', source: bqTable('customer'), primary_key: ['key'],
        fields: [{name: 'key', expression: {sql: 'c_key'}}]}],
      nonportable_extensions: [{vendor_name: 'GOOGLE', data: {
        profiles: [{name: 'prod', entities: [{name: 'Customer', source: bqTable('customer', 'prod'),
          primary_key: ['key'], fields: [{name: 'key', expression: {sql: 'CAST(c_key AS TIME(3))'}}]}]}],
      }}],
    });
    const blockProblem = `model 'commerce': profile 'prod': entity 'Customer': field 'key': ${TIME3}`;
    expect(() => googleBlockProfiles(vanillaBlock)).toThrow(blockProblem);
    writeScope(dir, {noModel: true, files: {'commerce.yaml': vanillaBlock}});
    expect((await runPush({}, {validateOnly: true})).errors).toEqual([`${MODEL_LOAD} ${blockProblem}`]);
    mock.restore();
    const blockP = await runProfiles({});
    expect([blockP.code, blockP.errs]).toEqual([1, [`${MODEL_LOAD} ${blockProblem}`]]);
    mock.restore();

    // Inherited fields: abstract base, subtype rebinding, and profile binding an inherited field.
    const inheritModel = (baseExpr: string, subExpr?: string) =>
        `version: "0.3.0.dev0/google"\nname: commerce\nentities:\n` +
        `  - name: Base\n    abstract: true\n    fields:\n      - {name: score${baseExpr ? `, expression: ${baseExpr}` : ''}}\n` +
        `  - name: Vip\n    extends: [Base]\n    source: ${bqTable('vip')}\n    primary_key: [key]\n    fields:\n` +
        `      - ${KEY_FIELD}\n${subExpr ? `      - {name: score, expression: ${subExpr}}\n` : ''}`;
    const inheritProfile = (expr: string) =>
        `name: prod\nentities:\n  - name: Vip\n    source: ${bqTable('vip', 'prod')}\n    primary_key: [key]\n` +
        `    fields:\n      - ${KEY_FIELD}\n      - {name: score, expression: ${expr}}\n`;
    for (const [yaml, who] of [
      [inheritModel("{sql: 'CAST(c_s AS TIME(3))'}"), "field 'Base.score'"],
      [inheritModel('', "{sql: 'CAST(c_s AS TIME(3))'}"), "field 'Vip.score'"],
    ]) {
      expect(() => loadModels(yaml)).toThrow(`${who}: ${TIME3}`);
      writeScope(dir, {noModel: true, files: {'commerce.yaml': yaml}});
      expect((await runPush({}, {validateOnly: true})).errors).toEqual([`${MODEL_LOAD} ${who}: ${TIME3}`]);
      mock.restore();
    }
    const baseOk = inheritModel('', `{${BQ_X}}`);
    const badInheritProf = inheritProfile("{sql: 'CAST(c_s AS TIME(3))'}");
    const okInheritProf = inheritProfile("{sql: 'CAST(c_s AS TIME(0))', nonportable_dialects: [{dialect: BIGQUERY, expression: c_s}]}");
    const inheritProfErr = `profile 'prod': entity 'Vip': field 'score': ${TIME3}`;
    expect(() => loadProfileFile(badInheritProf, 'prod')).toThrow(inheritProfErr);
    const loadedBase = loadModels(baseOk).models[0];
    expect(applyProfileFile(loadedBase, badInheritProf, 'prod')).toEqual({error: inheritProfErr});
    const loadedProf = loadProfileFile(okInheritProf, 'prod');
    expect(() => applyProfile(loadedBase, loadedProf)).not.toThrow();
    expect(validateProfileCompleteness(loadedBase, loadedProf)).toEqual([]);
    writeScope(dir, {noModel: true, files: {'commerce.yaml': baseOk, 'commerce.profile.prod.yaml': badInheritProf}});
    expect((await runPush({}, {validateOnly: true})).errors).toEqual([`Error: [commerce.profile.prod.yaml] ${inheritProfErr}`]);
    mock.restore();

    // pull (catalogForm) refuses invalid 0.3.0 sql in a model file and in a profile file.
    const scope = {project: 'p', location: 'us', entryGroup: 'commerce_eg'};
    const pullModel = catalogForm(
        {name: 'commerce', text: modelYaml("{sql: 'CAST(c_x AS TIME(3))'}"), path: 'commerce.yaml'} as any,
        () => [], scope);
    expect(pullModel).toEqual({error: `Model document 'commerce.yaml': Semantic model load error: field 'Customer.x': ${TIME3}`});
    const pullProf = catalogForm(
        {name: 'commerce', text: modelYaml(`{${BQ_X}}`), path: 'commerce.yaml'} as any,
        () => [{name: 'prod', text: profileYaml("{sql: 'CAST(c_x AS TIME(3))'}"), fileName: 'commerce.profile.prod.yaml'}],
        scope);
    expect(pullProf).toEqual({error: `profile 'prod': entity 'Customer': field 'x': ${TIME3}`});

    // Non-CAST refusals across profile-file, GOOGLE-block, inherited-field, and catalogForm (pull) paths.
    for (const [sql, problem] of [
      ['COALESCE(c_x, "")',
       `'sql' writes the empty quoted name "", which SQL:2003 does not take; write at least one character between the quotes`],
      ['1 "a\u202Eb"',
       notOssie(`line 1, column 3: expected an operator or the end of the text, found '"a<U+202E>b"'`)],
      ['SUM(SUM(c_x) OVER ()) OVER ()',
       `'sql' calls SUM with OVER inside SUM, and an aggregate cannot hold a window function; write the window function outside the aggregate, such as SUM(c_x) OVER ()`],
      ["DATE '2024-02-30'",
       `'sql' writes DATE '2024-02-30', whose day 30 is outside 01 to 29 for 2024-02; write a valid DATE literal in the Gregorian calendar, such as DATE '2024-01-15'`],
    ] as Array<[string, string]>) {
      const expr = `{sql: ${JSON.stringify(sql)}}`;
      writeScope(dir, {noModel: true, files: {
        'commerce.yaml': modelYaml(`{${BQ_X}}`),
        'commerce.profile.prod.yaml': profileYaml(expr),
      }});
      const pErr = `Error: [commerce.profile.prod.yaml] profile 'prod': entity 'Customer': field 'x': ${problem}`;
      expect([sql, (await runPush({}, {validateOnly: true})).errors]).toEqual([sql, [pErr]]);
      mock.restore();
      expect([sql, (await runProfiles({})).errs]).toEqual([sql, ['    push rejects:', `      ${pErr.slice('Error: '.length)}`]]);
      mock.restore();
      const vBlock = JSON.stringify({
        version: '0.3.0.dev0', name: 'commerce',
        datasets: [{name: 'Customer', source: bqTable('customer'), primary_key: ['key'],
          fields: [{name: 'key', expression: {sql: 'c_key'}}]}],
        nonportable_extensions: [{vendor_name: 'GOOGLE', data: {
          profiles: [{name: 'prod', entities: [{name: 'Customer', source: bqTable('customer', 'prod'),
            primary_key: ['key'], fields: [{name: 'key', expression: {sql}}]}]}],
        }}],
      });
      const bProb = `model 'commerce': profile 'prod': entity 'Customer': field 'key': ${problem}`;
      expect(() => googleBlockProfiles(vBlock)).toThrow(bProb);
      writeScope(dir, {noModel: true, files: {'commerce.yaml': vBlock}});
      expect([sql, (await runPush({}, {validateOnly: true})).errors]).toEqual([sql, [`${MODEL_LOAD} ${bProb}`]]);
      mock.restore();
      const bp = await runProfiles({});
      expect([sql, bp.code, bp.errs]).toEqual([sql, 1, [`${MODEL_LOAD} ${bProb}`]]);
      mock.restore();
      for (const [yaml, who] of [
        [inheritModel(expr), "field 'Base.score'"],
        [inheritModel('', expr), "field 'Vip.score'"],
      ]) {
        expect(() => loadModels(yaml)).toThrow(`${who}: ${problem}`);
        writeScope(dir, {noModel: true, files: {'commerce.yaml': yaml}});
        expect([sql, who, (await runPush({}, {validateOnly: true})).errors]).toEqual([sql, who, [`${MODEL_LOAD} ${who}: ${problem}`]]);
        mock.restore();
      }
      const badProf = inheritProfile(expr);
      const inhErr = `profile 'prod': entity 'Vip': field 'score': ${problem}`;
      expect(() => loadProfileFile(badProf, 'prod')).toThrow(inhErr);
      expect(applyProfileFile(loadedBase, badProf, 'prod')).toEqual({error: inhErr});
      expect(catalogForm(
          {name: 'commerce', text: modelYaml(expr), path: 'commerce.yaml'} as any, () => [], scope))
          .toEqual({error: `Model document 'commerce.yaml': Semantic model load error: field 'Customer.x': ${problem}`});
      expect(catalogForm(
          {name: 'commerce', text: modelYaml(`{${BQ_X}}`), path: 'commerce.yaml'} as any,
          () => [{name: 'prod', text: profileYaml(expr), fileName: 'commerce.profile.prod.yaml'}], scope))
          .toEqual({error: `profile 'prod': entity 'Customer': field 'x': ${problem}`});
    }

    // kcmd import: JSON, flow-style YAML, vanilla 0.3.0.dev0, new refusals, and unanchored metric precedence.
    const jsonIn = JSON.stringify({
      version: '0.3.0.dev0/google', name: 'commerce',
      entities: [{name: 'Customer', source: bqTable('customer'), primary_key: ['key'],
        fields: [{name: 'key', expression: {sql: 'c_key'}}, {name: 'x', expression: {sql: 'CAST(c_x AS TIME(3))'}}]}],
    });
    const flowIn = `{version: "0.3.0.dev0/google", name: commerce, entities: [{name: Customer, ` +
        `source: "${bqTable('customer')}", primary_key: [key], fields: [{name: key, expression: {sql: c_key}}, ` +
        `{name: x, expression: {sql: "CAST(c_x AS TIME(3))"}}]}]}`;
    const vanillaIn = JSON.stringify({
      version: '0.3.0.dev0', name: 'commerce',
      datasets: [{name: 'Customer', source: bqTable('customer'), primary_key: ['key'],
        fields: [{name: 'key', expression: {sql: 'c_key'}}, {name: 'x', expression: {sql: 'CAST(c_x AS TIME(3))'}}]}],
    });
    for (const [label, input, flavor, expected] of [
      ['json', jsonIn, 'google', `Semantic model load error: field 'Customer.x': ${TIME3}`],
      ['flow', flowIn, 'google', `Semantic model load error: field 'Customer.x': ${TIME3}`],
      ['vanilla', vanillaIn, 'ossie', `Semantic model load error: field 'Customer.x': ${TIME3}`],
      ['empty-name', modelYaml('{sql: \'COALESCE(c_x, "")\'}'), 'google',
       `Semantic model load error: field 'Customer.x': 'sql' writes the empty quoted name "", which SQL:2003 does not take; write at least one character between the quotes`],
      ['reserved-fold', modelYaml('{sql: ca\u017Fe}'), 'google',
       `Semantic model load error: field 'Customer.x': 'sql' writes unquoted name 'ca\u017Fe', whose upper-case form 'CASE' is a reserved word; quote it as "ca\u017Fe"`],
      ['invisible', modelYaml('{sql: "c_x\\u202E"}'), 'google',
       `Semantic model load error: field 'Customer.x': ${notOssie("line 1, column 4: expected a token, found '<U+202E>'")}`],
      ['unexpected-bidi', modelYaml('{sql: "1 \\"a\\u202Eb\\""}'), 'google',
       `Semantic model load error: field 'Customer.x': ${notOssie(`line 1, column 3: expected an operator or the end of the text, found '"a<U+202E>b"'`)}`],
      ['typed-literal-json', jsonIn.replace('CAST(c_x AS TIME(3))', "DATE '2024-02-30'"), 'google',
       `Semantic model load error: field 'Customer.x': 'sql' writes DATE '2024-02-30', whose day 30 is outside 01 to 29 for 2024-02; write a valid DATE literal in the Gregorian calendar, such as DATE '2024-01-15'`],
      ['typed-literal-flow', flowIn.replace('CAST(c_x AS TIME(3))', "TIMESTAMP '2024-01-15T10:30:00'"), 'google',
       `Semantic model load error: field 'Customer.x': 'sql' writes TIMESTAMP '2024-01-15T10:30:00', whose value does not match YYYY-MM-DD HH:MM:SS; write a valid TIMESTAMP literal as YYYY-MM-DD HH:MM:SS, such as TIMESTAMP '2024-01-15 10:30:00'`],
      ['typed-literal-tz', vanillaIn.replace('CAST(c_x AS TIME(3))', "TIME '10:30:00+15:00'"), 'ossie',
       `Semantic model load error: field 'Customer.x': 'sql' writes TIME '10:30:00+15:00', whose time zone offset +15:00 is outside -14:00 to +14:00; write a valid TIME literal, such as TIME '10:30:00'`],
    ] as Array<[string, string, 'google'|'ossie', string]>) {
      const imp = await importSemanticModelYaml(input, {flavor, strict: true});
      expect([label, imp.ok, imp.errors]).toEqual([label, false, [expected]]);
    }
    for (const [label, input, flavor] of [
      ['json-ok', jsonIn.replace('TIME(3)', 'TIME(0)'), 'google'],
      ['flow-ok', flowIn.replace('TIME(3)', 'TIME(0)'), 'google'],
      ['vanilla-ok', vanillaIn.replace('TIME(3)', 'TIME(0)'), 'ossie'],
      ['unicode-ok', modelYaml('{sql: c_n\u00FAmero}'), 'google'],
    ] as Array<[string, string, 'google'|'ossie']>) {
      const okImp = await importSemanticModelYaml(input, {flavor, strict: true});
      expect([label, okImp.ok, okImp.errors]).toEqual([label, true, []]);
    }
    // Invalid 0.3.0 sql on an unanchored metric reports the sql refusal first;
    // valid unanchored sql still reports the missing entity anchor.
    const badUnanchored = await importSemanticModelYaml(
        withMetric(modelYaml(`{${BQ_X}}`), `{name: m, expression: {sql: 'RANK() OVER ()'}}`),
        {flavor: 'google', strict: true});
    expect(badUnanchored.ok).toBe(false);
    expect(badUnanchored.errors[0]).toContain('with no ORDER BY, which RANK needs');
    const unanchored = await importSemanticModelYaml(
        withMetric(modelYaml(`{${BQ_X}}`), `{name: m, expression: {sql: 'COUNT(*)'}}`),
        {flavor: 'google', strict: true});
    expect(unanchored.ok).toBe(false);
    expect(unanchored.errors[0]).toContain('reaches no declared entity');
    const badSiblingProfile = await importSemanticModelYaml(modelYaml(`{sql: c_x, ${BQ_X}}`), {
      flavor: 'google', strict: true, fileName: 'commerce.yaml',
      profileFiles: [{fileName: 'commerce.profile.prod.yaml', content: profileYaml("{sql: 'CAST(c_x AS TIME(3))'}")}],
    });
    expect(badSiblingProfile.ok).toBe(false);
    expect(badSiblingProfile.errors).toEqual([
      `[commerce.profile.prod.yaml] profile 'prod': entity 'Customer': field 'x': ${TIME3}`,
    ]);
  }, 60000);

  test('catalog-only push refuses a profile file whose sql casts to a type the spec does not list', async () => {
    writeScope(dir, {noModel: true, files: {
      'commerce.yaml': modelYaml(`{${BQ_X}}`),
      'commerce.profile.prod.yaml': profileYaml(
          "{sql: 'CAST(c_y AS INT64)', nonportable_dialects: [{dialect: BIGQUERY, expression: c_y}]}"),
    }});
    const res = await runPush({}, {validateOnly: true});
    expect(res.code).toBe(1);
    expect(res.errors).toEqual([
      `Error: [commerce.profile.prod.yaml] profile 'prod': entity 'Customer': field 'x': ${
          notInOssie('casts to INT64, which is not an OSSIE_SQL_2026 type')}`,
    ]);
  });

  test('import refuses a 0.3.0 field whose sql truncates to a date part the spec does not list', async () => {
    const imp = await importSemanticModelYaml(
        modelYaml(`{sql: "DATE_TRUNC('decade', c_x)", ${BQ_X}}`), {flavor: 'google', strict: true});
    expect(imp.ok).toBe(false);
    expect(imp.errors).toEqual([
      `Semantic model load error: field 'Customer.x': ${notInOssie(
          "gives DATE_TRUNC the date part 'decade', which is not an OSSIE_SQL_2026 date part for DATE_TRUNC")}`,
    ]);
  });

  test('a named profile warns about a sql-only metric unless a deployment uses it', async () => {
    const files = (deployments: Array<{name: string; target: string; profile?: string}>) => ({
      'commerce.yaml': withMetric(
          modelYaml(`{${BQ_X}}`, deployments), "{name: m, expression: {sql: 'COUNT(Customer.key)'}}"),
      'commerce.profile.prod.yaml': profileYaml(
          '{nonportable_dialects: [{dialect: BIGQUERY, expression: c_y}]}'),
    });
    const missing = "[commerce.profile.prod.yaml] profile 'prod': metric 'm' has no expression for BIGQUERY " +
        `or ANSI_SQL, and this profile's sources are BIGQUERY; give it one, ${ADVICE_GOOGLE}, or add it to 'metrics_exclude'`;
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
      `BIGQUERY or ANSI_SQL, and this profile's sources are BIGQUERY; give it one, or ${ADVICE_GOOGLE}`,
    ]);
  });

  test('import keeps an undeployed profile\'s missing-text warnings when it cannot read its table\'s dialect', async () => {
    // Spanner refuses the dialect read, as it does for a database kcmd import cannot read.
    const denied = (texts: string[]) => sourceDialects(texts, {
      lookupEntry: async () => ({status: 403, message: 'denied'}),
    }, {spanner: {getDatabase: async () => ({status: 403, message: 'Permission denied.'})}});
    const imp = await importSemanticModelYaml(modelYaml(`{sql: c_x, ${BQ_X}}`), {
      flavor: 'google', strict: true, fileName: 'commerce.yaml', readDialects: denied,
      profileFiles: [{
        fileName: 'commerce.profile.prod.yaml',
        content: `name: prod\nentities:\n  - name: Customer\n    source: ${SPANNER_CUSTOMER}\n    primary_key: [key]\n`,
      }],
    });
    expect(imp.ok).toBe(true);
    expect(imp.warnings.filter(w => w.startsWith("profile 'prod': "))).toEqual(['key', 'x'].map(f =>
      `profile 'prod': [commerce] field 'Customer.${f}': no 'SPANNER', 'POSTGRES' or 'ANSI_SQL' dialect, so the ` +
      "Spanner table of entity 'Customer' cannot run it"));
  });

  test('push and import keep the model file\'s field warning when they stop before checking its text', async () => {
    const LOAD_X = "field 'Customer.x': no 'BIGQUERY' or 'ANSI_SQL' dialect, so a BIGQUERY table cannot run its 'sql' " +
        `expression; give it one, or ${ADVICE_GOOGLE}`;
    const scopes: Array<Record<string, string>> = [
      {'commerce.yaml': modelYaml('{sql: c_x}', [{name: 'd9', target: GRAPH_PROD, profile: 'staging'}])},
      {
        'commerce.yaml': modelYaml('{sql: c_x}', [{name: 'd9', target: bqTable('not_a_graph'), profile: 'prod'}]),
        'commerce.profile.prod.yaml': profileYaml(),
      },
      {
        'commerce.yaml': modelYaml('{sql: c_x}'),
        'commerce.profile.default.yaml': profileYaml().replace('name: prod', 'name: default'),
      },
    ];
    for (const files of scopes) {
      writeScope(dir, {noModel: true, files});
      const push = await runPush({}, {validateOnly: true});
      mock.restore();
      expect(push.code).toBe(1);
      expect(push.warnings.some(w => w.startsWith(`Warning: [commerce] ${LOAD_X} after fixing this: `))).toBe(true);
      const {'commerce.yaml': model, ...rest} = files;
      const imp = await importSemanticModelYaml(model, {
        flavor: 'google', strict: true, fileName: 'commerce.yaml',
        profileFiles: Object.entries(rest).map(([fileName, content]) => ({fileName, content})),
      });
      expect(imp.ok).toBe(false);
      expect(imp.warnings).toContain(LOAD_X);
    }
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
     "profile 'prod': entity 'Customer' 'primary_key' is an empty list; it takes at least one field"],
    ['unique_keys', '    primary_key: [key]\n', '    primary_key: [key]\n    unique_keys: []\n',
     "profile 'prod': entity 'Customer' 'unique_keys' is an empty list; it takes at least one key"],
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

  // A model file that states both key lists.
  const BOTH_KEYS = '    primary_key: [key]\n    unique_keys: [[x]]\n';

  test('a profile that states an empty primary_key where the model file has one gets one error', async () => {
    writeScope(dir, {noModel: true, files: {
      'commerce.yaml': keysModel(BOTH_KEYS),
      'commerce.profile.prod.yaml': keysProfile('    primary_key: []\n    unique_keys: [[x]]\n'),
    }});
    const res = await runPush({}, {validateOnly: true});
    expect(res.code).toBe(1);
    expect(res.errors).toEqual([
      "Error: [commerce.profile.prod.yaml] profile 'prod': entity 'Customer' 'primary_key' is an empty list; " +
      'it takes at least one field',
    ]);
  });

  // In 0.3.0 keys name fields, so a profile that leaves out primary_key takes
  // the model file's primary_key.
  test('a profile that leaves out a primary_key the model file has inherits it', async () => {
    writeScope(dir, {noModel: true, files: {
      'commerce.yaml': keysModel(BOTH_KEYS),
      'commerce.profile.prod.yaml': keysProfile('    unique_keys: [[x]]\n'),
    }});
    const res = await runPush({}, {validateOnly: true});
    expect(res.code).toBe(0);
    expect(res.errors).toEqual([]);
  });
});
