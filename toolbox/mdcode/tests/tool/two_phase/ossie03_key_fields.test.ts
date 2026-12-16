// End-to-end entrypoint wiring tests for 0.3.0 key and join field rules
// (b/591942817 PR 1) across `kcmd push --validate-only`, `kcmd profiles`, and `kcmd import`.

import {afterEach, beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {ApiContext} from '../../../src/libts/gcp/context';
import {importSemanticModelYaml} from '../../../src/libts/semantic/import_model';
import {catalogForm} from '../../../src/libts/semantic/pull_update';
import {profiles} from '../../../src/tool/commands';
import {pinOssie03} from '../../libts/ossie03';
import {bqTable, CTX, runPush, writeScope} from './harness';

pinOssie03('1');

const GRAPH = 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';
const SPANNER_GRAPH = 'spanner.googleapis.com/projects/p/instances/i/databases/db/graphs/g';
const spTable = (t: string) => `spanner.googleapis.com/projects/p/instances/i/databases/db/tables/${t}`;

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

function googleModel(opts: {
  pk?: string;
  uk?: string;
  joinTo?: string;
  orderIdBound?: boolean;
  deployment?: string;
} = {}): string {
  const deps = opts.deployment ? `deployments:\n  - ${opts.deployment}\n` : '';
  const idExpr = opts.orderIdBound === false ? '' :
      `, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}`;
  const uk = opts.uk ? `    unique_keys: ${opts.uk}\n` : '';
  return `version: "0.3.0.dev0/google"
name: retail
${deps}entities:
  - name: orders
    source: ${bqTable('orders')}
    primary_key: ${opts.pk ?? '[id]'}
${uk}    fields:
      - {name: id${idExpr}}
      - {name: customer_id, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_cid}]}}
      - {name: note, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_note}]}}
  - name: customers
    source: ${bqTable('customers')}
    primary_key: [id]
    unique_keys: [[email]]
    fields:
      - {name: id, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: c_id}]}}
      - {name: email, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: c_email}]}}
relationships:
  - name: orders_to_customers
    from: orders
    to: customers
    from_columns: [customer_id]
    to_columns: ${opts.joinTo ?? '[id]'}
`;
}

function googleProfile(opts: {
  orderKeys?: string;
  orderExclude?: string;
  relationships?: string;
  omitId?: boolean;
} = {}): string {
  const idLine = opts.omitId ? '' :
      `      - {name: id, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: p_id}]}}\n`;
  return `name: prod
entities:
  - name: orders
    source: ${bqTable('orders', 'prod')}
${opts.orderKeys ?? ''}    fields:
${idLine}      - {name: customer_id, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: p_cid}]}}
      - {name: note, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: p_note}]}}
${opts.orderExclude ?? ''}  - name: customers
    source: ${bqTable('customers', 'prod')}
    fields:
      - {name: id, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: p_id}]}}
      - {name: email, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: p_email}]}}
${opts.relationships ?? ''}`;
}

function vanillaModel(opts: {
  modelPk?: string;
  modelUk?: string;
  profPk?: string;
  profUk?: string;
  profExclude?: string;
  omitId?: boolean;
} = {}): string {
  const idField = opts.omitId ? '' :
      `                - {name: id, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: p_id}]}}\n`;
  return `version: "0.3.0.dev0"
name: retail
datasets:
  - name: orders
    source: ${bqTable('orders')}
    primary_key: ${opts.modelPk ?? '[\'"ID"\']'}
${opts.modelUk ? `    unique_keys: ${opts.modelUk}\n` : ''}    fields:
      - {name: id, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}}
      - {name: customer_id, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_cid}]}}
      - {name: code, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_code}]}}
  - name: customers
    source: ${bqTable('customers')}
    primary_key: ['"ID"']
    fields:
      - {name: id, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: c_id}]}}
relationships:
  - name: orders_to_customers
    from: orders
    to: customers
    from_columns: ['"CUSTOMER_ID"']
    to_columns: ['"ID"']
nonportable_extensions:
  - vendor_name: GOOGLE
    data:
      profiles:
        - name: prod
          entities:
            - name: orders
              source: ${bqTable('orders', 'prod')}
${opts.profPk ? `              primary_key: ${opts.profPk}\n` : ''}${opts.profUk ? `              unique_keys: ${opts.profUk}\n` : ''}${opts.profExclude ? `              fields_exclude: ${opts.profExclude}\n` : ''}              fields:
${idField}                - {name: customer_id, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: p_cid}]}}
                - {name: code, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: p_code}]}}
            - name: customers
              source: ${bqTable('customers', 'prod')}
              fields:
                - {name: id, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: p_id}]}}
`;
}

describe('0.3.0 key/join field rules across push, profiles, and import', () => {
  let dir: string;
  let prevCwd: string;

  beforeEach(() => {
    prevCwd = process.cwd();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-03-keys-'));
    process.chdir(dir);
  });

  afterEach(() => {
    mock.restore();
    process.chdir(prevCwd);
    fs.rmSync(dir, {recursive: true, force: true});
  });

  test('Google-flavor model and profile inheriting omitted keys/joins pass push, profiles, and import', async () => {
    const model = googleModel({deployment: `{name: prod, target: ${GRAPH}, profile: prod}`});
    const prof = googleProfile();
    writeScope(dir, {noModel: true, files: {'retail.yaml': model, 'retail.profile.prod.yaml': prof}});

    const push = await runPush({}, {validateOnly: true});
    mock.restore();
    expect(push.code).toBe(0);
    expect(push.errors).toEqual([]);

    const profRes = await runProfiles({});
    mock.restore();
    expect(profRes.code).toBe(0);
    expect(profRes.errs).toEqual([]);

    const imp = await importSemanticModelYaml(model, {
      flavor: 'google', strict: true, fileName: 'retail.yaml',
      profileFiles: [{fileName: 'retail.profile.prod.yaml', content: prof}],
    });
    expect(imp.ok).toBe(true);
  });

  test('Google-flavor refusals surface through push, profiles, and import', async () => {
    const cases: Array<[string, string, string, string]> = [
      ['unknown model primary_key field', googleModel({pk: '[o_id]'}), googleProfile(),
       "primary_key names 'o_id', which is not a field of 'orders'"],
      ['unbound key field on sourced entity', googleModel({orderIdBound: false}), googleProfile(),
       "primary_key field 'id' has no expression; an entity with a 'source' must bind every key and join field."],
      ['invalid Google KeyFieldName in profile', googleModel(), googleProfile({orderKeys: '    primary_key: [\'"ID"\']\n'}),
       'takes plain ASCII field names without quotes'],
      ['profile key shape mismatch', googleModel(), googleProfile({orderKeys: '    primary_key: [id, note]\n'}),
       "primary_key lists 2 fields, and the model file's lists 1; a profile's keys must keep the model file's key shape"],
      ['profile excludes inherited key field', googleModel(),
       googleProfile({omitId: true, orderExclude: '    fields_exclude: [id]\n'}),
       "entity 'orders' excludes field 'id', which its primary_key names"],
      ['BigQuery graph edge joins on unique key via inherited profile join',
       googleModel({joinTo: '[email]', deployment: `{name: prod, target: ${GRAPH}, profile: prod}`}),
       googleProfile(),
       "a BigQuery graph edge must join on the primary_key of the node it references through the join"],
    ];
    for (const [, model, prof, expected] of cases) {
      writeScope(dir, {noModel: true, files: {'retail.yaml': model, 'retail.profile.prod.yaml': prof}});
      const push = await runPush({}, {validateOnly: true});
      mock.restore();
      expect(push.code).toBe(1);
      expect(push.errors.join('\n')).toContain(expected);

      const imp = await importSemanticModelYaml(model, {
        flavor: 'google', strict: true, fileName: 'retail.yaml',
        profileFiles: [{fileName: 'retail.profile.prod.yaml', content: prof}],
      });
      expect(imp.ok).toBe(false);
      expect(imp.errors.join('\n')).toContain(expected);
    }

    // `kcmd profiles --print-store` refuses a profile with a key shape mismatch.
    writeScope(dir, {noModel: true, files: {
      'retail.yaml': googleModel(),
      'retail.profile.prod.yaml': googleProfile({orderKeys: '    primary_key: [id, note]\n'}),
    }});
    const ps = await runProfiles({profile: 'prod', printStore: true});
    mock.restore();
    expect(ps.code).toBe(1);
    expect(ps.errs.join('\n')).toContain("a profile's keys must keep the model file's key shape");
  });

  test('vanilla 0.3.0 accepts quoted upper-case entries across push, profiles, and import and keeps dataset vs entity nouns', async () => {
    const ok = vanillaModel();
    writeScope(dir, {noModel: true, files: {'retail.yaml': ok}});
    const push = await runPush({}, {validateOnly: true});
    mock.restore();
    expect(push.code).toBe(0);
    expect(push.errors).toEqual([]);

    const profRes = await runProfiles({});
    mock.restore();
    expect(profRes.code).toBe(0);

    const imp = await importSemanticModelYaml(ok, {flavor: 'ossie', strict: true, fileName: 'retail.yaml'});
    expect(imp.ok).toBe(true);

    // Model unique_keys warning uses 'dataset'; GOOGLE-block profile unique_keys warning uses 'entity'.
    const dupWarn = vanillaModel({
      modelUk: '[[id], [\'"ID"\']]',
      profUk: '[[code], [\'"CODE"\']]',
    });
    writeScope(dir, {noModel: true, files: {'retail.yaml': dupWarn}});
    const warnPush = await runPush({}, {validateOnly: true});
    mock.restore();
    expect(warnPush.code).toBe(0);
    expect(warnPush.warnings).toContain(
        `Warning: [retail] dataset 'orders': unique_keys entry 2 ("ID") restates unique_keys entry 1.`);
    expect(warnPush.warnings).toContain(
        `Warning: profile 'prod': [retail] entity 'orders': unique_keys entry 2 ("CODE") restates unique_keys entry 1.`);

    // Repeating the model's exact redundant unique_keys in a vanilla GOOGLE-block profile deduplicates to one warning.
    const sameWarn = vanillaModel({modelUk: '[[id], [\'"ID"\']]', profUk: '[[id], [\'"ID"\']]'});
    writeScope(dir, {noModel: true, files: {'retail.yaml': sameWarn}});
    const samePush = await runPush({}, {validateOnly: true});
    mock.restore();
    expect(samePush.warnings.filter(w => w.includes('unique_keys'))).toEqual([
      `Warning: [retail] dataset 'orders': unique_keys entry 2 ("ID") restates unique_keys entry 1.`,
    ]);

    // Vanilla model errors say 'dataset' and give upper-case advice; GOOGLE-block profile errors say 'entity'.
    const bad = vanillaModel({
      modelPk: '[\'"id"\']',
      profPk: '[id, code]',
      omitId: true,
      profExclude: '[id]',
    });
    writeScope(dir, {noModel: true, files: {'retail.yaml': bad}});
    const badPush = await runPush({}, {validateOnly: true});
    mock.restore();
    expect(badPush.code).toBe(1);
    expect(badPush.errors.join('\n')).toContain(
        `dataset 'orders' in model 'retail' (retail): primary_key names '"id"', which is not a field of 'orders'; a quoted name matches field 'id' only in upper case, so write id or "ID".`);
    expect(badPush.errors.join('\n')).toContain(
        `profile 'prod': entity 'orders' primary_key lists 2 fields, and the model file's lists 1; a profile's keys must keep the model file's key shape`);
  });

  test('pull catalogForm wires 0.3.0 profile key/join inheritance, FieldName refusal, and key shape refusal', () => {
    const scope = {project: 'p', location: 'us', entryGroup: 'g'};
    const doc = {name: 'retail', text: googleModel()};
    const profDoc = (text: string) => () => [{name: 'prod', fileName: 'retail.profile.prod.yaml', text}];
    expect('model' in catalogForm(doc, profDoc(googleProfile()), scope)).toBe(true);
    const badName = catalogForm(doc, profDoc(googleProfile({orderKeys: '    primary_key: [\'"ID"\']\n'})), scope);
    expect('error' in badName && badName.error).toContain('takes plain ASCII field names without quotes');
    const badShape = catalogForm(doc, profDoc(googleProfile({orderKeys: '    primary_key: [id, note]\n'})), scope);
    expect('error' in badShape && badShape.error).toContain("a profile's keys must keep the model file's key shape");
  });
});

describe('0.3.0 graph deployment key/join column checks via push, profiles, and import', () => {
  let dir: string;
  let prevCwd: string;

  beforeEach(() => {
    prevCwd = process.cwd();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-03-graph-keys-'));
    process.chdir(dir);
  });

  afterEach(() => {
    mock.restore();
    process.chdir(prevCwd);
    fs.rmSync(dir, {recursive: true, force: true});
  });

  test('BigQuery and Spanner pushes enforce single distinct key/join columns while catalog-only accepts expressions', async () => {
    const exprModel = (target?: string, spanner = false) => `version: "0.3.0.dev0/google"
name: retail
${target ? `deployments:\n  - {name: g, target: ${target}}\n` : ''}entities:
  - name: orders
    source: ${spanner ? spTable('orders') : bqTable('orders')}
    primary_key: [id]
    fields:
      - {name: id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: "CAST(o_id AS STRING)"}]}}
      - {name: cid, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: o_cid}]}}
  - name: customers
    source: ${spanner ? spTable('customers') : bqTable('customers')}
    primary_key: [id]
    fields:
      - {name: id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: c_id}]}}
relationships:
  - {name: r, from: orders, to: customers, from_columns: [cid], to_columns: [id]}
`;
    // BigQuery and Spanner graph pushes refuse non-column key expressions.
    for (const [target, spanner] of [[GRAPH, false], [SPANNER_GRAPH, true]] as const) {
      writeScope(dir, {noModel: true, files: {'retail.yaml': exprModel(target, spanner)}});
      const res = await runPush({}, {validateOnly: true});
      mock.restore();
      expect(res.code).toBe(1);
      expect(res.errors.join('\n')).toContain(
          "key field 'orders.id' reads 'CAST(o_id AS STRING)', which is not one column");
    }

    // kcmd import and kcmd profiles surface the same deployment key-column refusal.
    const imp = await importSemanticModelYaml(exprModel(GRAPH, false), {strict: true});
    expect(imp.ok).toBe(false);
    expect(imp.errors.join('\n')).toContain(
        "key field 'orders.id' reads 'CAST(o_id AS STRING)', which is not one column");

    writeScope(dir, {noModel: true, files: {'retail.yaml': exprModel(GRAPH, false)}});
    const prof = await runProfiles({});
    mock.restore();
    expect(prof.code).toBe(1);
    expect(prof.errs.join('\n')).toContain(
        "key field 'orders.id' reads 'CAST(o_id AS STRING)', which is not one column");

    // Catalog-only push (no graph deployment) accepts the exact same model.
    writeScope(dir, {noModel: true, files: {'retail.yaml': exprModel()}});
    const cat = await runPush({}, {validateOnly: true});
    mock.restore();
    expect(cat.code).toBe(0);
    expect(cat.errors).toEqual([]);

    // Repeated join field and distinct fields sharing one column fail cleanly on push.
    const dupAndShared = `version: "0.3.0.dev0/google"
name: retail
deployments:
  - {name: bq, target: ${GRAPH}}
entities:
  - name: orders
    source: ${bqTable('orders')}
    primary_key: [id, alt_id]
    fields:
      - {name: id, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}}
      - {name: alt_id, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: O_ID}]}}
      - {name: cid, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_cid}]}}
      - {name: cid2, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_cid2}]}}
  - name: customers
    source: ${bqTable('customers')}
    primary_key: [id]
    fields:
      - {name: id, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: c_id}]}}
relationships:
  - {name: r, from: orders, to: customers, from_columns: [cid, cid2], to_columns: [id, ID]}
`;
    writeScope(dir, {noModel: true, files: {'retail.yaml': dupAndShared}});
    const dupRes = await runPush({}, {validateOnly: true});
    mock.restore();
    expect(dupRes.code).toBe(1);
    const out = dupRes.errors.join('\n');
    expect(out).toContain("key fields 'orders.id' and 'orders.alt_id' both read column 'o_id'");
    expect(out).toContain("relationship 'r' lists join field 'customers.id' more than once in to_columns; list each field once.");
    expect(out).not.toContain("a BigQuery graph edge must join on the primary_key of the node it references through the join");

    // Vanilla 0.3.0.dev0 quoted keys pass BigQuery graph push end to end.
    const vanillaGraph = vanillaModel().replace(
        '      profiles:',
        `      deployments:\n        - {name: bq, target: ${GRAPH}, profile: prod}\n      profiles:`);
    writeScope(dir, {noModel: true, files: {'retail.yaml': vanillaGraph}});
    const vanRes = await runPush({}, {validateOnly: true});
    mock.restore();
    expect(vanRes.code).toBe(0);
    expect(vanRes.errors).toEqual([]);

    // Vanilla duplicate quoted join field [id, '"ID"'] gets only duplicate-join-field refusal.
    const vanillaDupJoin = vanillaGraph
        .replace(`from_columns: ['"CUSTOMER_ID"']`, `from_columns: [customer_id, code]`)
        .replace(`to_columns: ['"ID"']`, `to_columns: [id, '"ID"']`);
    writeScope(dir, {noModel: true, files: {'retail.yaml': vanillaDupJoin}});
    const vanDup = await runPush({}, {validateOnly: true});
    mock.restore();
    expect(vanDup.code).toBe(1);
    expect(vanDup.errors.join('\n')).toContain("lists join field 'customers.id' more than once in to_columns; list each field once.");
    expect(vanDup.errors.join('\n')).not.toContain("a BigQuery graph edge must join on the primary_key of the node it references through the join");
  });
});
