// End-to-end entrypoint tests for 0.3.0 expression checks across
// `kcmd push --validate-only`, `kcmd import`, and `kcmd profiles`.

import {afterEach, beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {ApiContext} from '../../../src/libts/gcp/context';
import {importSemanticModelYaml} from '../../../src/libts/semantic/import_model';
import {profiles} from '../../../src/tool/commands';
import {pinOssie03} from '../../libts/ossie03';
import {bqGraph, bqTable, CTX, runPush, writeScope} from './harness';

pinOssie03('1');

const ORDERS_TABLE = bqTable('orders');
const PROD_TABLE = bqTable('orders', 'prod');
const GRAPH = bqGraph('g');

async function runProfiles(opts: Parameters<typeof profiles>[0] = {}) {
  spyOn(ApiContext, 'default').mockReturnValue(CTX);
  const logs: string[] = [];
  const warns: string[] = [];
  const errs: string[] = [];
  spyOn(console, 'log').mockImplementation((...a: unknown[]) => logs.push(a.join(' ')));
  spyOn(console, 'warn').mockImplementation((...a: unknown[]) => warns.push(a.join(' ')));
  spyOn(console, 'error').mockImplementation((...a: unknown[]) => errs.push(a.join(' ')));
  return {code: await profiles(opts), logs, warns, errs};
}

const doc = (lines: string[]) => lines.join('\n') + '\n';

describe('0.3.0 expression checks across push, import, and profiles', () => {
  let dir: string;
  let prevCwd: string;

  beforeEach(() => {
    prevCwd = process.cwd();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-03-expr-'));
    process.chdir(dir);
  });

  afterEach(() => {
    mock.restore();
    process.chdir(prevCwd);
    fs.rmSync(dir, {recursive: true, force: true});
  });

  test('kcmd push --validate-only refuses qualified field sql, entity-qualified dialect fields, 3-part metric sql, and ANSI_SQL case miss', async () => {
    writeScope(dir, {noModel: true, files: {
      'retail.yaml': doc([
        'version: "0.3.0.dev0/google"', 'name: retail', 'deployments:', `  - {name: g, target: ${GRAPH}}`,
        'entities:', `  - name: Orders`, `    source: ${ORDERS_TABLE}`, '    primary_key: [id]', '    fields:',
        '      - {name: id, expression: {sql: o_id, nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}}',
        '      - {name: Amount, expression: {sql: Orders.o_amt, nonportable_dialects: [{dialect: BIGQUERY, expression: o_amt}]}}',
        '      - {name: bq_own, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "Orders.o_amt"}]}}',
        '      - {name: bq_sib, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "Orders.Amount * 2"}]}}',
        '      - {name: bq_other, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "Cust.c_amt"}]}}',
        '      - {name: sp_own, expression: {nonportable_dialects: [{dialect: SPANNER, expression: "Orders.o_amt"}]}}',
        '      - {name: ansi_own, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: "Orders.o_amt"}]}}',
        '      - {name: ansi_own_quoted, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: "`ORDERS`.o_amt"}]}}',
        '      - {name: ansi_other_quoted, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: "`CUST`.c_amt"}]}}',
        `  - name: Cust`, `    source: ${bqTable('cust')}`, '    primary_key: [id]', '    fields:',
        '      - {name: id, expression: {sql: c_id, nonportable_dialects: [{dialect: BIGQUERY, expression: c_id}]}}',
        'metrics:',
        '  - {name: m_three, expression: {sql: "SUM(Orders.addr.city)", nonportable_dialects: [{dialect: BIGQUERY, expression: "SUM(Orders.Amount)"}]}}',
        '  - {name: m_ansi_miss, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: "SUM(`orders`.`Amount`)"}]}}',
      ]),
      'retail.profile.prod.yaml': doc([
        'name: prod', 'entities:', '  - name: Orders', `    source: ${PROD_TABLE}`, '    primary_key: [id]', '    fields:',
        '      - {name: id, expression: {sql: source.o_id, nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}}',
        '      - {name: Amount, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "Orders.o_amt"}]}}',
        '  - name: Cust', `    source: ${bqTable('cust', 'prod')}`, '    primary_key: [id]', '    fields:',
        '      - {name: id, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: c_id}]}}',
      ]),
    }});

    const res = await runPush({}, {validateOnly: true});
    expect(res.code).toBe(1);
    expect(res.errors.some(e => e.includes("field 'Orders.Amount'") && e.includes("'Orders.o_amt'") && e.includes('unqualified column names') && e.includes("'nonportable_dialects'"))).toBe(true);
    expect(res.errors.some(e => e.includes("field 'Orders.bq_own'") && e.includes("'Orders.o_amt'") && e.includes("without qualifying them with 'Orders.'"))).toBe(true);
    expect(res.errors.some(e => e.includes("field 'Orders.bq_sib'") && e.includes("'Orders.Amount'") && e.includes("without qualifying them with 'Orders.'"))).toBe(true);
    expect(res.errors.some(e => e.includes("field 'Orders.bq_other'") && e.includes("references entity 'Cust' in its 'BIGQUERY' expression"))).toBe(true);
    expect(res.errors.some(e => e.includes("field 'Orders.sp_own'") && e.includes("'Orders.o_amt'") && e.includes("'SPANNER'"))).toBe(true);
    expect(res.errors.some(e => e.includes("field 'Orders.ansi_own'") && e.includes("'Orders.o_amt'") && e.includes("'ANSI_SQL'"))).toBe(true);
    expect(res.errors.some(e => e.includes("field 'Orders.ansi_own_quoted'") && e.includes("'`ORDERS`.o_amt'") && e.includes("'ANSI_SQL'"))).toBe(true);
    expect(res.errors.some(e => e.includes("field 'Orders.ansi_other_quoted'") && e.includes("references entity 'Cust' in its 'ANSI_SQL' expression"))).toBe(true);
    expect(res.errors.some(e => e.includes("profile 'prod': field 'Orders.id'") && e.includes("'source.o_id'") && e.includes('unqualified column names'))).toBe(true);
    expect(res.errors.some(e => e.includes("profile 'prod': field 'Orders.Amount'") && e.includes("'Orders.o_amt'") && e.includes("without qualifying them with 'Orders.'"))).toBe(true);
    expect(res.errors.some(e => e.includes("metric 'm_three'") && e.includes("'Orders.addr.city'") && e.includes('has more than two parts'))).toBe(true);
    expect(res.errors.some(e => e.includes("metric 'm_ansi_miss'") && e.includes("differs in case from entity 'Orders'"))).toBe(true);
  });

  test('kcmd push --validate-only accepts struct-path BIGQUERY, opaque other dialects, and exact ANSI_SQL with zero warnings', async () => {
    writeScope(dir, {noModel: true, files: {
      'retail.yaml': doc([
        'version: "0.3.0.dev0/google"', 'name: retail', 'deployments:', `  - {name: g, target: ${GRAPH}}`,
        'entities:', '  - name: Orders', `    source: ${ORDERS_TABLE}`, '    primary_key: [id]', '    fields:',
        '      - {name: id, expression: {sql: o_id, nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}}',
        '      - {name: Amount, expression: {sql: o_amt, nonportable_dialects: [{dialect: BIGQUERY, expression: "address.city"}, {dialect: SNOWFLAKE, expression: "Orders.Amount"}]}}',
        'metrics:',
        '  - {name: m_ansi_ok, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: "SUM(`Orders`.`Amount`)"}]}}',
        '  - {name: m_bq_any, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "SUM(`orders`.`amount`)"}]}}',
      ]),
    }});

    const res = await runPush({}, {validateOnly: true});
    expect([res.code, res.errors, res.warnings]).toEqual([0, [], []]);
  });

  test('kcmd import refuses qualified field sql, entity-qualified BIGQUERY fields, and 3-part metric sql, while accepting struct paths', async () => {
    const badRes = await importSemanticModelYaml(doc([
      'version: "0.3.0.dev0/google"', 'name: retail', 'entities:', '  - name: Orders', `    source: ${ORDERS_TABLE}`, '    primary_key: [id]', '    fields:',
      '      - {name: id, expression: {sql: o_id, nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}}',
      '      - {name: amt, expression: {sql: Orders.o_amt, nonportable_dialects: [{dialect: BIGQUERY, expression: "Orders.o_amt"}]}}',
      'metrics:', '  - {name: m_three, expression: {sql: "SUM(Orders.addr.city)"}}',
    ]), {flavor: 'google', strict: true});
    expect([
      badRes.ok,
      badRes.errors.some(e => e.includes("'Orders.o_amt'") && e.includes('unqualified column names')),
      badRes.errors.some(e => e.includes("'Orders.o_amt'") && e.includes("without qualifying them with 'Orders.'")),
      badRes.errors.some(e => e.includes("'Orders.addr.city'") && e.includes('has more than two parts')),
      badRes.errors.some(e => e.includes('reaches no declared')),
    ]).toEqual([false, true, true, true, false]);

    const okRes = await importSemanticModelYaml(doc([
      'version: "0.3.0.dev0/google"', 'name: retail', 'entities:', '  - name: Orders', `    source: ${ORDERS_TABLE}`, '    primary_key: [id]', '    fields:',
      '      - {name: id, expression: {sql: o_id, nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}}',
      '      - {name: amt, expression: {sql: o_amt, nonportable_dialects: [{dialect: BIGQUERY, expression: "address.city"}, {dialect: SNOWFLAKE, expression: "Orders.amt"}]}}',
    ]), {flavor: 'google', strict: true});
    expect([okRes.ok, okRes.warnings]).toEqual([true, []]);
  });

  test('kcmd profiles reports qualified profile field sql, entity-qualified BIGQUERY fields, vanilla dataset wording, and unread metric sql', async () => {
    writeScope(dir, {noModel: true, files: {
      'retail.yaml': doc([
        'version: "0.3.0.dev0"', 'name: retail', 'datasets:', '  - name: Orders', `    source: ${ORDERS_TABLE}`, '    primary_key: [id]', '    fields:',
        '      - {name: id, expression: {sql: o_id, nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}}',
        '      - {name: Amount, expression: {sql: o_amt, nonportable_dialects: [{dialect: BIGQUERY, expression: o_amt}]}}',
        'metrics:',
        '  - {name: m_unread, expression: {sql: "SUM(Orders.id)", nonportable_dialects: [{dialect: BIGQUERY, expression: "SUM(Orders.id"}]}}',
        'nonportable_extensions:', '  - vendor_name: GOOGLE', '    data:', '      profiles:',
        '        - name: prod', '          entities:', '            - name: Orders', `              source: ${PROD_TABLE}`, '              primary_key: [id]',
        '              fields:',
        '                - {name: id, expression: {sql: Orders.o_id, nonportable_dialects: [{dialect: BIGQUERY, expression: "(SELECT 1)"}]}}',
        '                - {name: Amount, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "Orders.o_amt"}]}}',
      ]),
    }});

    const res = await runProfiles({});
    expect(res.code).toBe(1);
    const allOut = [...res.logs, ...res.warns, ...res.errs].join('\n');
    expect(allOut).toContain("field 'Orders.id' references 'Orders.o_id' in its 'sql'; a field's 'sql' takes unqualified column names; write struct paths in 'nonportable_dialects' instead of 'sql'");
    expect(allOut).toContain("field 'Orders.Amount' references 'Orders.o_amt' in its 'BIGQUERY' expression; a field expression reads columns of its own dataset's table without qualifying them with 'Orders.'");
    expect(allOut).toContain('over its own dataset');
    expect(allOut).toContain("metric 'm_unread'");
    expect(allOut).toContain('could not read its SQL');
  });
});
