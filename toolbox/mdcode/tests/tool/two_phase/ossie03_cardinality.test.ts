// End-to-end CLI and runtime smoke tests for 0.3.0 relationship cardinality
// and opposite-direction relationships (b/591942403): push, --no-deployment,
// profiles, profiles --print-store, createSemanticRuntimes, and import.

import {afterEach, beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {ApiContext} from '../../../src/libts/gcp/context';
import {importSemanticModelYaml} from '../../../src/libts/semantic/import_model';
import {createSemanticRuntimes} from '../../../src/libts/semantic/runtime/runtime';
import {profiles} from '../../../src/tool/commands';
import {pinOssie03, withOssie03KcMetadata} from '../../libts/ossie03';
import {bqTable, CTX, runPush, writeScope} from './harness';

pinOssie03('1');

const BQ_GRAPH = 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';
const SP_GRAPH = 'spanner.googleapis.com/projects/p/instances/i/databases/db/graphs/g';
const ALLOY_DB = 'alloydb.googleapis.com/projects/p/locations/us-central1/clusters/c/databases/db';
const spTable = (t: string) => `spanner.googleapis.com/projects/p/instances/i/databases/db/tables/${t}`;
const alloyTable = (t: string) => `${ALLOY_DB}/schemas/public/tables/${t}`;

async function runProfiles(opts: Parameters<typeof profiles>[0]) {
  spyOn(ApiContext, 'default').mockReturnValue(CTX);
  const logs: string[] = [], warns: string[] = [], errs: string[] = [];
  spyOn(console, 'log').mockImplementation((...a: unknown[]) => logs.push(a.join(' ')));
  spyOn(console, 'warn').mockImplementation((...a: unknown[]) => warns.push(a.join(' ')));
  spyOn(console, 'error').mockImplementation((...a: unknown[]) => errs.push(a.join(' ')));
  return {code: await profiles(opts), logs, warns, errs};
}

function modelYaml(opts: {
  deployments?: string; table?: (t: string) => string;
  customersPk?: string|null; customersUk?: string; relationships: string;
}): string {
  const tbl = opts.table ?? ((t: string) => bqTable(t));
  const pk = opts.customersPk === null ? '' : `    primary_key: ${opts.customersPk ?? '[id]'}\n`;
  const uk = opts.customersUk ? `    unique_keys: ${opts.customersUk}\n` : '';
  return `version: "0.3.0.dev0/google"\nname: retail\n${opts.deployments ? `deployments:\n${opts.deployments}` : ''}entities:\n` +
      `  - name: customers\n    source: ${tbl('customers')}\n${pk}${uk}    fields:\n` +
      `      - {name: id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: c_id}]}}\n` +
      `      - {name: email, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: c_email}]}}\n` +
      `      - {name: alt_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: c_alt}]}}\n` +
      `  - name: orders\n    source: ${tbl('orders')}\n    primary_key: [id]\n    fields:\n` +
      `      - {name: id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: o_id}]}}\n` +
      `      - {name: customer_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: o_cid}]}}\n` +
      `      - {name: note, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: o_note}]}}\n` +
      `relationships:\n${opts.relationships}`;
}

function prodYaml(opts: {relationships?: string; table?: (t: string) => string} = {}): string {
  const tbl = opts.table ?? ((t: string) => bqTable(t, 'prod'));
  return `name: prod\nentities:\n  - name: customers\n    source: ${tbl('customers')}\n    fields:\n` +
      `      - {name: id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: pc_id}]}}\n` +
      `      - {name: email, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: pc_email}]}}\n` +
      `      - {name: alt_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: pc_alt}]}}\n` +
      `  - name: orders\n    source: ${tbl('orders')}\n    fields:\n` +
      `      - {name: id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: po_id}]}}\n` +
      `      - {name: customer_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: po_cid}]}}\n` +
      `      - {name: note, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: po_note}]}}\n${opts.relationships ?? ''}`;
}

describe('0.3.0 cardinality CLI and runtime wiring', () => {
  let dir: string;
  let prevCwd: string;

  beforeEach(() => {
    prevCwd = process.cwd();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-03-card-'));
    process.chdir(dir);
  });

  afterEach(() => {
    mock.restore();
    process.chdir(prevCwd);
    fs.rmSync(dir, {recursive: true, force: true});
  });

  test('push enforces graph key coverage across BigQuery, Spanner, --no-deployment, catalog-only, and AlloyDB', async () => {
    const opposite = modelYaml({
      deployments: `  - {name: bq, target: ${BQ_GRAPH}}\n`,
      relationships: `  - {name: o2c, from: orders, to: customers, from_columns: [customer_id], to_columns: [id]}\n` +
          `  - {name: c2o, from: customers, to: orders, from_columns: [alt_id], to_columns: [id]}\n`,
    });
    writeScope(dir, {noModel: true, files: {'retail.yaml': opposite}});
    const okPush = await runPush({}, {validateOnly: true});
    mock.restore();
    expect([okPush.code, okPush.errors, okPush.warnings]).toEqual([0, [], []]);
    expect((await importSemanticModelYaml(opposite, {flavor: 'google', strict: true, fileName: 'retail.yaml'})).ok).toBe(true);

    // BigQuery refuses OneToMany on unique key while Spanner passes graph checks
    // (refused by KC when KCMD_OSSIE_0_3_KC_METADATA is off, accepted when on).
    writeScope(dir, {noModel: true, files: {'retail.yaml': modelYaml({
      deployments: `  - {name: bq, target: ${BQ_GRAPH}}\n`, customersUk: '[[email]]',
      relationships: `  - {name: c2o, from: customers, to: orders, from_columns: [email], to_columns: [customer_id], cardinality: OneToMany}\n`,
    })}});
    const bqUkRes = await runPush({}, {validateOnly: true});
    mock.restore();
    expect(bqUkRes.code).toBe(1);
    expect(bqUkRes.errors.join('\n')).toContain('from_columns ["email"]');
    expect(bqUkRes.errors.join('\n')).toContain('primary_key of the node it references through the join');

    const expectKcStatus = (res: {code: number; errors: string[]}, on: boolean) => {
      if (on) {
        expect([res.code, res.errors]).toEqual([0, []]);
      } else {
        expect(res.code).toBe(1);
        expect(res.errors).toEqual([expect.stringContaining('Knowledge Catalog cannot store')]);
      }
    };

    writeScope(dir, {noModel: true, files: {'retail.yaml': modelYaml({
      deployments: `  - {name: sp, target: ${SP_GRAPH}}\n`, table: spTable, customersUk: '[[email]]',
      relationships: `  - {name: c2o, from: customers, to: orders, from_columns: [email], to_columns: [customer_id], cardinality: OneToMany}\n`,
    })}});
    for (const flag of [undefined, '1'] as const) {
      const spUkRes = await withOssie03KcMetadata(flag, () => runPush({}, {validateOnly: true}));
      mock.restore();
      expectKcStatus(spUkRes, flag === '1');
    }

    // --no-deployment still refuses uncovered OneToMany when a graph deployment is declared.
    writeScope(dir, {noModel: true, files: {'retail.yaml': modelYaml({
      deployments: `  - {name: bq, target: ${BQ_GRAPH}}\n`,
      relationships: `  - {name: c2o, from: customers, to: orders, from_columns: [alt_id], to_columns: [customer_id], cardinality: OneToMany}\n`,
    })}});
    const noDep = await runPush({}, {validateOnly: true, deployment: false});
    mock.restore();
    expect(noDep.code).toBe(1);
    expect(noDep.errors.join('\n')).toContain("from_columns [\"alt_id\"] cover no primary or unique key of 'customers'");

    // OneToOne with non-key from_columns passes BigQuery graph checks and warns once.
    writeScope(dir, {noModel: true, files: {'retail.yaml': modelYaml({
      deployments: `  - {name: bq, target: ${BQ_GRAPH}}\n`,
      relationships: `  - {name: o2c, from: orders, to: customers, from_columns: [note], to_columns: [id], cardinality: OneToOne}\n`,
    })}});
    for (const flag of [undefined, '1'] as const) {
      const otoRes = await withOssie03KcMetadata(flag, () => runPush({}, {validateOnly: true}));
      mock.restore();
      expectKcStatus(otoRes, flag === '1');
      expect(otoRes.warnings.filter(w => w.includes("cover no primary or unique key of 'orders'"))).toHaveLength(1);
    }

    // Catalog-only and AlloyDB-only pushes warn once when keyed, stay silent when keyless,
    // and gate on KCMD_OSSIE_0_3_KC_METADATA.
    for (const [deployments, table] of [[undefined, undefined], [`  - {name: alloy, target: ${ALLOY_DB}}\n`, alloyTable]] as const) {
      writeScope(dir, {noModel: true, files: {'retail.yaml': modelYaml({
        deployments, table, relationships: `  - {name: c2o, from: customers, to: orders, from_columns: [alt_id], to_columns: [customer_id], cardinality: OneToMany}\n`,
      })}});
      for (const flag of [undefined, '1'] as const) {
        const kRes = await withOssie03KcMetadata(flag, () => runPush({}, {validateOnly: true}));
        mock.restore();
        expectKcStatus(kRes, flag === '1');
        expect(kRes.warnings.filter(w => w.includes("cover no primary or unique key of 'customers'"))).toHaveLength(1);
      }

      writeScope(dir, {noModel: true, files: {'retail.yaml': modelYaml({
        deployments, table, customersPk: null,
        relationships: `  - {name: c2o, from: customers, to: orders, from_columns: [alt_id], to_columns: [customer_id], cardinality: OneToMany}\n`,
      })}});
      for (const flag of [undefined, '1'] as const) {
        const klRes = await withOssie03KcMetadata(flag, () => runPush({}, {validateOnly: true}));
        mock.restore();
        expectKcStatus(klRes, flag === '1');
        expect(klRes.warnings.filter(w => w.includes('cover no primary'))).toEqual([]);
      }
    }
  });

  test('kcmd profiles, --print-store, createSemanticRuntimes, and import emit warnings once and refuse graph joins', async () => {
    const offModel = modelYaml({
      deployments: `  - {name: alloy, target: ${ALLOY_DB}}\n`, table: alloyTable,
      relationships: `  - {name: c2o, from: customers, to: orders, from_columns: [alt_id], to_columns: [customer_id], cardinality: OneToMany}\n`,
    });
    const offProf = prodYaml({table: alloyTable, relationships: `relationships:\n  - {name: c2o, from_columns: [email], to_columns: [customer_id]}\n`});
    writeScope(dir, {noModel: true, files: {'retail.yaml': offModel, 'retail.profile.prod.yaml': offProf}});

    const expectProfilesStatus = (res: {code: number; errs: string[]}, on: boolean) => {
      if (on) {
        expect([res.code, res.errs]).toEqual([0, []]);
      } else {
        expect(res.code).toBe(1);
        expect(res.errs.join('\n')).toContain('Knowledge Catalog cannot store');
      }
    };

    for (const flag of [undefined, '1'] as const) {
      const profRes = await withOssie03KcMetadata(flag, () => runProfiles({}));
      mock.restore();
      expectProfilesStatus(profRes, flag === '1');
      expect(profRes.warns.filter(w => w.includes('from_columns ["alt_id"]'))).toHaveLength(1);
      expect(profRes.warns.filter(w => w.includes('from_columns ["email"]'))).toHaveLength(1);

      // Narrowed `kcmd profiles --profile prod` emits prod's overridden warning once and omits stale model-file warning.
      const profOnly = await withOssie03KcMetadata(flag, () => runProfiles({profile: 'prod'}));
      mock.restore();
      expectProfilesStatus(profOnly, flag === '1');
      expect(profOnly.warns.filter(w => w.includes('from_columns ["email"]'))).toHaveLength(1);
      expect(profOnly.warns.filter(w => w.includes('from_columns ["alt_id"]'))).toEqual([]);
    }

    // Active runtime on prod reports only prod's overridden warning, not the model file's replaced join.
    const rtWarns: string[] = [];
    const rts = await createSemanticRuntimes({path: dir, profile: 'prod', ctx: CTX, onWarning: w => rtWarns.push(w)});
    expect('error' in rts).toBe(false);
    expect(rtWarns.filter(w => w.includes('from_columns ["email"]'))).toHaveLength(1);
    expect(rtWarns.filter(w => w.includes('from_columns ["alt_id"]'))).toEqual([]);

    for (const flag of [undefined, '1'] as const) {
      const imp = await withOssie03KcMetadata(flag, () => importSemanticModelYaml(offModel, {
        flavor: 'google', strict: true, fileName: 'retail.yaml',
        profileFiles: [{fileName: 'retail.profile.prod.yaml', content: offProf}],
      }));
      if (flag === '1') {
        expect([imp.ok, imp.errors]).toEqual([true, []]);
      } else {
        expect(imp.ok).toBe(false);
        expect(imp.errors.join('\n')).toContain('Knowledge Catalog cannot store');
      }
      expect(imp.warnings.filter(w => w.includes('from_columns ["alt_id"]'))).toHaveLength(1);
      expect(imp.warnings.filter(w => w.includes('from_columns ["email"]'))).toHaveLength(1);
    }

    // Inherited off-graph join: `kcmd profiles --profile prod` reports it once; full `kcmd profiles` prints it once under default.
    writeScope(dir, {noModel: true, files: {'retail.yaml': offModel, 'retail.profile.prod.yaml': prodYaml({table: alloyTable})}});
    for (const flag of [undefined, '1'] as const) {
      const inhOnly = await withOssie03KcMetadata(flag, () => runProfiles({profile: 'prod'}));
      mock.restore();
      expectProfilesStatus(inhOnly, flag === '1');
      expect(inhOnly.warns.filter(w => w.includes('from_columns ["alt_id"]'))).toHaveLength(1);
      const inhFull = await withOssie03KcMetadata(flag, () => runProfiles({}));
      mock.restore();
      expectProfilesStatus(inhFull, flag === '1');
      expect(inhFull.warns.filter(w => w.includes('from_columns ["alt_id"]'))).toHaveLength(1);
      expect(inhFull.warns.some(w => w.startsWith("  profile 'default': warning:") && w.includes('from_columns ["alt_id"]'))).toBe(true);
    }

    const offModelWithUnbound = offModel.replace(
        '      - {name: alt_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: c_alt}]}}\n',
        '      - {name: alt_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: c_alt}]}}\n      - {name: extra_unbound}\n');
    writeScope(dir, {noModel: true, files: {'retail.yaml': offModelWithUnbound, 'retail.profile.prod.yaml': prodYaml({table: alloyTable})}});
    const inhErr = await runProfiles({profile: 'prod'});
    mock.restore();
    expect(inhErr.code).toBe(1);
    expect(inhErr.warns.filter(w => w.includes('from_columns ["alt_id"]'))).toHaveLength(1);

    writeScope(dir, {noModel: true, files: {'retail.yaml': offModelWithUnbound, 'retail.profile.prod.yaml': offProf}});
    const ovrErr = await runProfiles({profile: 'prod'});
    mock.restore();
    expect(ovrErr.code).toBe(1);
    expect(ovrErr.warns.filter(w => w.includes('from_columns ["email"]'))).toHaveLength(1);

    // Full `kcmd profiles` keeps named profile overridden join-key warnings even after an early checkBeforeWrites stop.
    const badSiblingModel = modelYaml({
      deployments: `  - {name: alloy, target: ${ALLOY_DB}}\n  - {name: bad, target: not-a-target}\n`, table: alloyTable,
      relationships: `  - {name: c2o, from: customers, to: orders, from_columns: [alt_id], to_columns: [customer_id], cardinality: OneToMany}\n`,
    });
    writeScope(dir, {noModel: true, files: {'retail.yaml': badSiblingModel, 'retail.profile.prod.yaml': offProf}});
    const badFull = await runProfiles({});
    mock.restore();
    expect(badFull.code).toBe(1);
    expect(badFull.warns.filter(w => w.includes('from_columns ["alt_id"]'))).toHaveLength(1);
    expect(badFull.warns.filter(w => w.includes('from_columns ["email"]'))).toHaveLength(1);

    // A profile file rejected by loadProfileFile (e.g. setting cardinality) emits no spurious join-key warning.
    const badCardProf = prodYaml({table: alloyTable, relationships: `relationships:\n  - {name: c2o, from_columns: [email], to_columns: [customer_id], cardinality: OneToMany}\n`});
    writeScope(dir, {noModel: true, files: {'retail.yaml': offModel, 'retail.profile.prod.yaml': badCardProf}});
    const badProf = await runProfiles({profile: 'prod'});
    mock.restore();
    expect(badProf.code).toBe(1);
    expect(badProf.warns.filter(w => w.includes('cover no primary'))).toEqual([]);

    // `kcmd profiles --print-store` refuses default and named profile graph joins; runtime stays silent for refused joins.
    const graphModel = modelYaml({
      deployments: `  - {name: bq_def, target: ${BQ_GRAPH}}\n  - {name: bq_prod, target: ${BQ_GRAPH}_prod, profile: prod}\n`,
      relationships: `  - {name: c2o, from: customers, to: orders, from_columns: [alt_id], to_columns: [customer_id], cardinality: OneToMany}\n`,
    });
    writeScope(dir, {noModel: true, files: {'retail.yaml': graphModel, 'retail.profile.prod.yaml': prodYaml()}});

    const psDefault = await runProfiles({printStore: true});
    mock.restore();
    expect(psDefault.code).toBe(1);
    expect(psDefault.errs.join('\n')).toContain("from_columns [\"alt_id\"] cover no primary or unique key of 'customers'");

    const psProd = await runProfiles({profile: 'prod', printStore: true});
    mock.restore();
    expect(psProd.code).toBe(1);
    expect(psProd.errs.join('\n')).toContain("from_columns [\"alt_id\"] cover no primary or unique key of 'customers'");

    const rtGraphWarns: string[] = [];
    await createSemanticRuntimes({path: dir, ctx: CTX, onWarning: w => rtGraphWarns.push(w)});
    expect(rtGraphWarns.filter(w => w.includes('cover no primary'))).toEqual([]);
  });
});
