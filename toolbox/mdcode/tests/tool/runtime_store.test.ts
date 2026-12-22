// How the store a model's deployments name reaches kcmd skills-generate and
// kcmd profiles: which models still get a skill when the store cannot be
// resolved, and which deployments are refused.

import {afterEach, beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {AlloyDbClient} from '../../src/libts/gcp/alloydb';
import {ApiContext} from '../../src/libts/gcp/context';
import {SpannerClient} from '../../src/libts/gcp/spanner';
import {createSemanticRuntimes} from '../../src/libts/semantic/runtime/runtime';
import {profiles, skillsGenerate} from '../../src/tool/commands';
import {stubCloudSqlEntry, stubSpannerDialect} from '../libts/mocks';
import {pinOssie03} from '../libts/ossie03';

pinOssie03('1');

const CTX = new ApiContext('test-project', 'us', 'test-token');
const SPANNER_DB =
    'spanner.googleapis.com/projects/acme-ops/instances/prod/databases/commerce';
const BQ = 'bigquery.googleapis.com/projects/acme';
const CLUSTER =
    'alloydb.googleapis.com/projects/acme-ops/locations/us-central1/clusters/main';

let dir = '';
let cwd = '';
let logs: string[] = [];
// What console.log printed, which is the report and --print-store output.
let out: string[] = [];

function writeModel(file: string, text: string): void {
  fs.writeFileSync(
      path.join(dir, 'catalog.yaml'),
      'scope: semantic-model.test-project.us.commerce_eg\n');
  const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
  fs.mkdirSync(eg, {recursive: true});
  fs.writeFileSync(path.join(eg, file), text);
}

function model(deployments: string, source: string, actions = true): string {
  return `version: "0.3.0.dev0/google"
name: commerce
deployments:
${deployments}entities:
  - name: Order
    source: ${source}
    primary_key: [key]
    fields:
      - { name: key, expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: OrderId }] } }
      - { name: total, expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: Total }] } }
` + (actions ? `actions:
  - name: IssueCredit
    description: Does a thing to an order.
    executor:
      sql:
        statements:
          - UPDATE Orders SET Total = 0 WHERE OrderId = @order
    parameters:
      - {name: order, type: Integer}
    affects:
      - {concept: Order, operation: modify}
` :
                 '');
}

// Profile file `name`, which binds Order and its key and fields to `source`.
const profileFile = (name: string, source: string) =>
    `name: ${name}\nentities:\n  - name: Order\n    source: ${source}\n` +
    '    primary_key: [key]\n    fields:\n' +
    '      - { name: key, expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: OrderId }] } }\n' +
    '      - { name: total, expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: Total }] } }\n';

beforeEach(() => {
  cwd = process.cwd();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-runtime-store-'));
  process.chdir(dir);
  logs = [];
  out = [];
  spyOn(ApiContext, 'default').mockReturnValue(CTX);
  spyOn(globalThis, 'fetch').mockImplementation((() => {
    throw new Error('unexpected network call');
  }) as any);
  stubSpannerDialect();
  spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
    out.push(a.join(' '));
    logs.push(a.join(' '));
  });
  for (const channel of ['warn', 'error'] as const) {
    spyOn(console, channel).mockImplementation((...a: unknown[]) => {
      logs.push(a.join(' '));
    });
  }
});

afterEach(() => {
  process.chdir(cwd);
  if (dir) fs.rmSync(dir, {recursive: true, force: true});
  dir = '';
  mock.restore();
});


// A model with no actions gets a skill whose text never names the store, so
// the store cannot be what stops it.
describe('a model with no actions', () => {
  test('gets a skill when its BigQuery tables sit outside the graph dataset',
       async () => {
         writeModel(
             'commerce.yaml',
             model(
                 `  - name: prod\n` +
                     `    target: ${BQ}/datasets/graphs/propertyGraphs/commerce\n`,
                 `${BQ}/datasets/sales/tables/orders`, false));
         expect(await skillsGenerate({out: 'skills'})).toBe(0);
       });

  test('gets a skill when the AlloyDB listing fails', async () => {
    spyOn(AlloyDbClient.prototype, 'listInstances')
        .mockRejectedValue(new Error('fetch failed'));
    writeModel(
        'commerce.yaml',
        model(
            `  - name: alloy\n    target: ${CLUSTER}/databases/commerce\n`,
            `${CLUSTER}/databases/commerce/schemas/public/tables/orders`,
            false));
    expect(await skillsGenerate({out: 'skills'})).toBe(0);
  });
});


// `kcmd profiles` and `kcmd profiles --print-store` read the same binding.
describe('the profiles report and --print-store', () => {
  test('agree on the target of a profile file a deployment names', async () => {
    writeModel(
        'commerce.yaml',
        model(
            `  - name: prod\n` +
                `    target: ${SPANNER_DB}/graphs/commerce\n` +
                `    profile: prod\n`,
            `${SPANNER_DB}/tables/Orders`, false));
    writeModel(
        'commerce.profile.prod.yaml',
        profileFile('prod', `${SPANNER_DB}/tables/Orders`));
    expect(await profiles({printStore: true, profile: 'prod'})).toBe(0);
    expect(out).toEqual(['acme-ops/prod/commerce']);
    out = [];
    await profiles({profile: 'prod'});
    const target = out.find(l => l.trim().startsWith('target:'));
    expect(target).toBe(`    target: ${SPANNER_DB}/graphs/commerce`);
  });
});


// A deployment's `profile` names a profile the model does not declare.
describe('a deployment whose profile is a typo', () => {
  test('is reported', async () => {
    writeModel(
        'commerce.yaml',
        model(
            `  - name: prod\n` +
                `    target: ${SPANNER_DB}/graphs/commerce\n` +
                `    profile: prdo\n`,
            `${SPANNER_DB}/tables/Orders`).replace(/    executor:\n(.*\n){3}/, ''));
    writeModel(
        'commerce.profile.prod.yaml',
        `name: prod\nentities:\n  - name: Order\n    source: ${
            SPANNER_DB}/tables/Orders\nactions:\n  - name: IssueCredit\n    executor:\n      sql:\n        statements:\n          - UPDATE Orders SET Total = 0 WHERE OrderId = @order\n`);
    const code = await skillsGenerate({out: 'skills', profile: 'prod'});
    expect(code).toBe(1);
    expect(logs.join('\n')).toContain("profile 'prdo'");
  });
});


// Resolving inheritance throws on a cycle. createSemanticRuntimes returns
// the error, as it does for every other model push refuses before any store.
describe('an inheritance cycle', () => {
  test('is returned as an error, naming the document and the model',
       async () => {
         writeModel('commerce.yaml', `version: "0.3.0.dev0/google"
name: commerce
deployments:
  - name: prod
    target: ${SPANNER_DB}/graphs/commerce
entities:
  - name: A
    extends: [B]
    source: ${SPANNER_DB}/tables/A
    primary_key: [key]
    fields:
      - { name: key, expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: Id }] } }
  - name: B
    extends: [A]
    source: ${SPANNER_DB}/tables/B
    primary_key: [key]
    fields:
      - { name: key, expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: Id }] } }
`);
         const rt = await createSemanticRuntimes({ctx: CTX});
         expect('error' in rt).toBe(true);
         if (!('error' in rt)) return;
         expect(rt.error).toStartWith("[commerce] model 'commerce': ");
         expect(rt.error).toContain('cycle');
       });
});


// A Cloud SQL table written as its resource name takes its dialect from its
// Knowledge Catalog entry, which the runtime looks up before it loads.
describe('a Cloud SQL source written as a resource name', () => {
  const TABLE = 'cloudsql.googleapis.com/projects/acme-ops/locations/us-central1/' +
      'instances/ms/databases/shop/schemas/sales/tables/Orders';
  const DEPLOY = '  - {name: default, target: ' +
      'bigquery.googleapis.com/projects/acme/datasets/d/propertyGraphs/g}\n';

  test('takes the dialect its catalog entry gives', async () => {
    writeModel('commerce.yaml', model(DEPLOY, TABLE, false));
    const lookup = stubCloudSqlEntry(200, 'cloudsql-sqlserver-table');
    const rt = await createSemanticRuntimes({ctx: CTX});
    if ('error' in rt) throw new Error(rt.error);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(rt[0].model.entities[0].sourceDialect).toBe('SQLSERVER');
  });

  test('a profile file that binds one takes the dialect its catalog entry gives', async () => {
    writeModel('commerce.yaml', model(DEPLOY, `${SPANNER_DB}/tables/Orders`, false));
    writeModel('commerce.profile.prod.yaml',
               `name: prod\nentities:\n  - name: Order\n    source: ${TABLE}\n`);
    stubCloudSqlEntry(200, 'cloudsql-sqlserver-table');
    const rt = await createSemanticRuntimes({ctx: CTX, profile: 'prod'});
    if ('error' in rt) throw new Error(rt.error);
    expect(rt[0].model.entities[0].sourceDialect).toBe('SQLSERVER');

    // So does a profile in a vanilla model's GOOGLE block, and one that binds
    // nothing keeps the model file's Spanner source, which the runtime reads as
    // SPANNER without reading its database.
    fs.rmSync(path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg', 'commerce.profile.prod.yaml'));
    const profiles = [
      {name: 'prod', entities: [{name: 'Order', source: TABLE}]},
      {name: 'logical', entities: []},
    ];
    writeModel('commerce.yaml', `version: "0.3.0.dev0"
name: commerce
nonportable_extensions:
  - vendor_name: GOOGLE
    data: ${JSON.stringify({profiles})}
datasets:
  - name: Order
    source: ${SPANNER_DB}/tables/Orders
    primary_key: [key]
    fields:
      - name: key
        expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: OrderId}]}
`);
    for (const [profile, dialect] of [['prod', 'SQLSERVER'], ['logical', 'SPANNER']]) {
      const block = await createSemanticRuntimes({ctx: CTX, profile});
      if ('error' in block) throw new Error(block.error);
      expect(block[0].model.entities[0].sourceDialect).toBe(dialect);
    }
    expect(SpannerClient.prototype.getDatabase).not.toHaveBeenCalled();
  });

  test('stops, naming the model file, when its entry cannot be read', async () => {
    writeModel('commerce.yaml', model(DEPLOY, TABLE, false));
    stubCloudSqlEntry(403);
    const rt = await createSemanticRuntimes({ctx: CTX});
    const error = 'error' in rt ? rt.error : '';
    expect(error).toStartWith('[commerce] source ');
    expect(error).toContain("Knowledge Catalog has no entry you may read for its instance 'ms'");
  });
});


// kcmd has no engine for a third-party table, so the runtime refuses the
// profile that binds one, and so do skills-generate and --print-store. The
// Cloud SQL lookups run first, and the refusal comes after the profiles load,
// before any store is resolved.
describe('a third-party source', () => {
  test('is refused under the profile that binds it, naming the entity and the table', async () => {
    const ENTRY = 'projects/acme/locations/us/entryGroups/sf/entries/orders';
    writeModel('commerce.yaml', model(
        `  - {name: prod, target: ${SPANNER_DB}/graphs/g}\n`,
        `${SPANNER_DB}/tables/Orders`, false));
    writeModel('commerce.profile.sf.yaml', profileFile('sf', ENTRY));
    const error = `[commerce] model 'commerce' binds entity 'Order' to ` +
        `third-party table '${ENTRY}', and kcmd has no engine for a ` +
        `third-party table.`;
    expect(await createSemanticRuntimes({ctx: CTX, profile: 'sf'})).toEqual({error});
    expect(await skillsGenerate({out: 'skills', profile: 'sf'})).toBe(1);
    expect(await profiles({printStore: true, profile: 'sf'})).toBe(1);
    expect(logs).toEqual([`Error: ${error}`, `Error: ${error}`]);
    expect('error' in await createSemanticRuntimes({ctx: CTX})).toBe(false);
  });
});


// A model file that does not load may declare profiles kcmd cannot read. So
// under a profile kcmd did not find, such a file gives the load error that a
// run with no profile gives. The runtime, skills-generate and --print-store
// all give it. The kcmd profiles report gives it once, in place of any line
// that describes the model file's own bindings or says it lacks a profile.
describe('a model file that does not load', () => {
  const GOOGLE = model(
      `  - {name: prod, target: ${SPANNER_DB}/graphs/g}\n`,
      `${SPANNER_DB}/tables/Orders`, false);
  const V040 = GOOGLE.replace('0.3.0.dev0/google', '0.4.0');
  // The load error of V040 in the model file `doc`.
  const v040Error = (doc: string) =>
      `Model document 'catalog/EntryGroups/commerce_eg/${doc}.yaml': ` +
      "Semantic model load error: version '0.4.0' is not supported by this " +
      "kcmd; expected '0.3.0.dev0' or '0.3.0.dev0/google'.";
  test.each([
    ['in version 0.4.0', V040, v040Error('commerce')],
    ['with the 0.2.0 semantic_model wrapper',
     'version: "0.3.0.dev0"\nsemantic_model:\n  - name: commerce\n' +
         '    datasets:\n      - name: Order\n' +
         `        source: ${SPANNER_DB}/tables/Orders\n`,
     undefined],
    ['in a version kcmd reads, with a key the model does not take',
     GOOGLE.replace(
         'deployments:\n', 'colour: red\ndeployments:\n'),
     undefined],
  ])('%s gives the load error under a profile it does not declare',
     async (_, text, full) => {
       writeModel('commerce.yaml', text);
       const loaded = await createSemanticRuntimes({ctx: CTX});
       const error = 'error' in loaded ? loaded.error : '';
       if (full) expect(error).toBe(full);
       expect(await createSemanticRuntimes({ctx: CTX, profile: 'prod'}))
           .toEqual({error});
       expect(await skillsGenerate({out: 'skills', profile: 'prod'})).toBe(1);
       expect(await profiles({printStore: true, profile: 'prod'})).toBe(1);
       expect(logs).toEqual([`Error: ${error}`, `Error: ${error}`]);
       const [first, ...rest] = error.split('\n');
       for (const profile of ['prod', 'default', undefined]) {
         logs = [];
         expect(await profiles({profile})).toBe(1);
         expect(logs).toEqual([
           'push rejects:', `  ${first}`, ...rest.map(l => `    ${l}`),
           "Model 'commerce' (commerce_eg):",
         ]);
       }
     });

  // Push stops at the first model file that does not load, so the report
  // gives the load error of a later one under its model, above its profiles.
  const SALES = V040.replace('name: commerce', 'name: sales');
  const PROD = {
    'sales.profile.prod.yaml':
        profileFile('prod', `${SPANNER_DB}/tables/Orders`),
  };
  // A vanilla model file with a GOOGLE block profile and a key the model does
  // not take.
  const VANILLA = `version: "0.3.0.dev0"
name: sales
colour: red
nonportable_extensions:
  - vendor_name: GOOGLE
    data: {profiles: [{name: prod}]}
datasets:
  - {name: Order, source: ${BQ}/datasets/sales/tables/orders}
`;
  test.each<[string, string, Record<string, string>, string|undefined,
             string, string[]]>([
    ['without profile files under --profile prod', SALES, {}, 'prod',
     v040Error('sales'), []],
    ['with a profile file under --profile prod', SALES, PROD, 'prod',
     v040Error('sales'), ["  profile 'prod'"]],
    ['with a profile file under --profile default', SALES, PROD, 'default',
     v040Error('sales'), []],
    ['with a profile file without --profile', SALES, PROD, undefined,
     v040Error('sales'), ["  profile 'prod'"]],
    ['with a GOOGLE block profile without --profile', VANILLA, {}, undefined,
     "Model document 'catalog/EntryGroups/commerce_eg/sales.yaml': Semantic " +
         "model load error: the document: unknown key 'colour'; it takes " +
         "'version', 'name', 'description', 'ai_context', 'datasets', " +
         "'relationships', 'metrics' and 'nonportable_extensions'",
     ["  profile 'prod'"]],
  ])('a later model file that does not load %s gets its load error',
     async (_, text, files, profile, error, profileLines) => {
       writeModel('commerce.yaml', V040);
       writeModel('sales.yaml', text);
       for (const [file, body] of Object.entries(files)) writeModel(file, body);
       expect(await profiles({profile})).toBe(1);
       expect(logs).toEqual([
         'push rejects:', `  ${v040Error('commerce')}`,
         "Model 'commerce' (commerce_eg):", "Model 'sales' (commerce_eg):",
         '  push rejects:', `    ${error}`, ...profileLines,
       ]);
     });
});
