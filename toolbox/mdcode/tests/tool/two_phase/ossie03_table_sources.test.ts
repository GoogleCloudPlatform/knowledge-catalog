// Push and `kcmd profiles` refuse an Apache Ossie table source,
// `{kind: table, identifier: [...]}` (Ossie #704), in a 0.3.0 model file and
// in a profile, with a message that names the source a file takes. Writing
// that source passes.

import {afterEach, beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {ApiContext} from '../../../src/libts/gcp/context';
import {profiles} from '../../../src/tool/commands';
import {pinOssie03} from '../../libts/ossie03';
import {bqTable, CTX, runPush, writeScope} from './harness';

pinOssie03('1');

const KEY_FIELD = '{name: key, expression: {sql: c_key, nonportable_dialects: [{dialect: BIGQUERY, expression: c_key}]}}';
const TABLE_SOURCE = '{kind: table, identifier: [test-project, d, customer]}';
// What a file takes in place of a mapping `source`.
const NAMES = "the table's GCP resource name, without a leading '//', such as " +
    "'bigquery.googleapis.com/projects/<project>/datasets/<dataset>/tables/<table>', or, for a " +
    'table outside Google Cloud, the entry name of its Knowledge Catalog entry ' +
    "('projects/<p>/locations/<l>/entryGroups/<g>/entries/<id>')";
const IS_TABLE = `'source' is a table source ({kind: table}); kcmd takes ${NAMES}`;
// How push names a load error of the model file.
const LOAD = "Model document 'catalog/EntryGroups/commerce_eg/commerce.yaml': Semantic model load error: ";
const VIEW = `'source' has kind 'view', which kcmd does not support; write ${NAMES}`;

// A 0.3.0 model file of `flavor` whose entity Customer has source `source`, and
// whose GOOGLE block, in vanilla, holds profile prod bound to `prodSource`.
function model(flavor: 'ossie'|'google', source: string, prodSource?: string): string {
  const block = prodSource === undefined ? '' :
      `nonportable_extensions:\n  - vendor_name: GOOGLE\n    data:\n      profiles:\n` +
      `        - name: prod\n          entities:\n            - name: Customer\n` +
      `              source: ${prodSource}\n              primary_key: [key]\n` +
      `              fields:\n                - ${KEY_FIELD}\n`;
  return `version: "${flavor === 'ossie' ? '0.3.0.dev0' : '0.3.0.dev0/google'}"\nname: commerce\n${block}` +
      `${flavor === 'ossie' ? 'datasets' : 'entities'}:\n  - name: Customer\n    source: ${source}\n` +
      `    primary_key: [key]\n    fields:\n      - ${KEY_FIELD}\n`;
}
// Profile file prod binding Customer to `source`.
const profile = (source: string) =>
    `name: prod\nentities:\n  - name: Customer\n    source: ${source}\n    primary_key: [key]\n` +
    `    fields:\n      - ${KEY_FIELD}\n`;

describe('0.3.0 table sources at push and kcmd profiles', () => {
  let dir: string;
  let prevCwd: string;

  beforeEach(() => {
    prevCwd = process.cwd();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-03-table-sources-'));
    process.chdir(dir);
  });

  afterEach(() => {
    mock.restore();
    process.chdir(prevCwd);
    fs.rmSync(dir, {recursive: true, force: true});
  });

  async function runProfiles() {
    mock.restore();
    spyOn(ApiContext, 'default').mockReturnValue(CTX);
    const out: string[] = [];
    for (const stream of ['log', 'warn', 'error'] as const) {
      spyOn(console, stream).mockImplementation((...a: unknown[]) => {
        out.push(a.join(' '));
      });
    }
    const code = await profiles({});
    return {code, out};
  }

  // Each case's files, the error push and kcmd profiles give, and the files
  // with the source the error names, which both accept.
  const cases: Array<[string, Record<string, string>, string, Record<string, string>]> = [
    ['a vanilla model file with a table source',
     {'commerce.yaml': model('ossie', TABLE_SOURCE)},
     `${LOAD}dataset 'Customer': ${IS_TABLE}`,
     {'commerce.yaml': model('ossie', bqTable('customer'))}],
    ['a Google-flavor model file with a table source',
     {'commerce.yaml': model('google', TABLE_SOURCE)},
     `${LOAD}entity 'Customer': ${IS_TABLE}`,
     {'commerce.yaml': model('google', bqTable('customer'))}],
    ['a Google-flavor model file with a source of another kind',
     {'commerce.yaml': model('google', '{kind: view, identifier: [customer]}')},
     `${LOAD}entity 'Customer': ${VIEW}`,
     {'commerce.yaml': model('google', bqTable('customer'))}],
    ['a profile file with a table source',
     {'commerce.yaml': model('google', bqTable('customer')), 'commerce.profile.prod.yaml': profile(TABLE_SOURCE)},
     `[commerce.profile.prod.yaml] profile 'prod': entity 'Customer' ${IS_TABLE}`,
     {'commerce.yaml': model('google', bqTable('customer')),
      'commerce.profile.prod.yaml': profile(bqTable('customer', 'prod'))}],
    ['a vanilla GOOGLE block profile with a table source',
     {'commerce.yaml': model('ossie', bqTable('customer'), TABLE_SOURCE)},
     `${LOAD}model 'commerce': profile 'prod': entity 'Customer' ${IS_TABLE}`,
     {'commerce.yaml': model('ossie', bqTable('customer'), bqTable('customer', 'prod'))}],
  ];
  for (const [name, files, error, fixed] of cases) {
    test(`push and kcmd profiles refuse ${name}, and take the source the error names`, async () => {
      writeScope(dir, {noModel: true, files});
      const refused = await runPush({}, {validateOnly: true});
      expect(refused.code).toBe(1);
      expect(refused.errors).toEqual([`Error: ${error}`]);
      const report = await runProfiles();
      expect(report.code).toBe(1);
      expect(report.out.some(l => l.trim() === error || l === `Error: ${error}`)).toBe(true);

      writeScope(dir, {noModel: true, files: fixed});
      const pushed = await runPush({}, {validateOnly: true});
      expect(pushed.rejects).toEqual([]);
      expect(pushed.code).toBe(0);
      expect((await runProfiles()).code).toBe(0);
    });
  }
});
