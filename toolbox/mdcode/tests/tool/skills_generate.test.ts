// Tests for `kcmd skills-generate` (src/tool/commands.ts, skillsGenerate()) --
// what reaches the filesystem, rather than what the generator composes.
//
// The document's own shape is covered in tests/libts/semantic/skills.test.ts,
// which needs no disk. What is under test here is the part that can lose work:
// which directory a skill lands in, what happens to the skill already there,
// and what happens when two models want the same one. It runs in a temp
// working directory with a pinned context, mirroring action.test.ts. The
// store each profile runs against, which a skill reports, is covered here too,
// through createSemanticRuntimes.

import {afterEach, beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {AlloyDbClient} from '../../src/libts/gcp/alloydb';
import {ApiContext} from '../../src/libts/gcp/context';
import {loadSemanticModels} from '../../src/libts/semantic/loader';
import {applyProfileFile, loadProfileFile, validateProfileCompleteness} from '../../src/libts/semantic/resolve_profiles';
import {readableEntities} from '../../src/libts/semantic/runtime/agent_tools';
import {dialectFor} from '../../src/libts/semantic/runtime/dialect';
import {createSemanticRuntimes} from '../../src/libts/semantic/runtime/runtime';
import {storeLine} from '../../src/libts/semantic/runtime/store';
import {validatePushRequirements} from '../../src/libts/semantic/validate';
import {profiles, skillsGenerate} from '../../src/tool/commands';
import {passGraphChecks, passSourceCheck} from '../libts/mocks';

const CTX = new ApiContext('test-project', 'us', 'test-token');

const SPANNER = 'spanner.googleapis.com/projects/acme-ops/instances/prod';

function modelText(name: string, action: string): string {
  return `version: "0.3.0.dev0/google"
name: ${name}
description: Orders and what they are made of.
deployments:
  - name: prod
    target: ${SPANNER}/databases/commerce/graphs/commerce
entities:
  - name: Order
    source: ${SPANNER}/databases/commerce/tables/Orders
    primary_key: [key]
    fields:
      - { name: key, expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: OrderId }] } }
      - { name: total, expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: Total }] } }
actions:
  - name: ${action}
    description: Does a thing to an order.
    executor:
      sql:
        statements:
          - UPDATE Orders SET Total = 0 WHERE OrderId = @order
    parameters:
      - {name: order, type: Order}
    affects:
      - {concept: Order, operation: modify}
`;
}

let dir = '';
let cwd = '';
let logs: string[] = [];

function writeModel(file: string, text: string): void {
  fs.writeFileSync(
      path.join(dir, 'catalog.yaml'),
      'scope: semantic-model.test-project.us.commerce_eg\n');
  const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
  fs.mkdirSync(eg, {recursive: true});
  fs.writeFileSync(path.join(eg, file), text);
}

beforeEach(() => {
  cwd = process.cwd();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-skills-'));
  process.chdir(dir);
  logs = [];
  spyOn(ApiContext, 'default').mockReturnValue(CTX);
  for (const channel of ['log', 'warn', 'error'] as const) {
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

describe('kcmd skills-generate: what lands on disk', () => {
  test('the directory is named for the skill, not for the caller', async () => {
    writeModel('commerce.yaml', modelText('commerce', 'IssueCredit'));
    expect(await skillsGenerate({out: 'skills'})).toBe(0);
    expect(fs.existsSync(path.join('skills', 'commerce', 'SKILL.md')))
        .toBe(true);
    expect(fs.existsSync(path.join(
               'skills', 'commerce', 'references', 'issue-credit.md')))
        .toBe(true);
  });

  test('--name names the skill of a scope with one model', async () => {
    writeModel('commerce.yaml', modelText('commerce', 'IssueCredit'));
    expect(await skillsGenerate({out: 'skills', name: 'orders'})).toBe(0);
    expect(fs.existsSync(path.join('skills', 'orders', 'SKILL.md')))
        .toBe(true);
    expect(fs.existsSync(path.join('skills', 'commerce'))).toBe(false);
  });

  test('--name "" on a multi-model scope reports the single-skill limit',
       async () => {
         writeModel('a.yaml', modelText('commerce', 'IssueCredit'));
         writeModel('b.yaml', modelText('billing', 'RefundOrder'));
         expect(await skillsGenerate({out: 'skills', name: ''})).toBe(1);
         expect(logs.join('\n'))
             .toContain('--name applies to one skill, and this scope has 2 models');
       });

  test('an existing skill is not overwritten without --force', async () => {
    writeModel('commerce.yaml', modelText('commerce', 'IssueCredit'));
    expect(await skillsGenerate({out: 'skills'})).toBe(0);
    logs = [];
    expect(await skillsGenerate({out: 'skills'})).toBe(1);
    expect(logs.join('\n')).toContain('--force');
  });

  test('a non-directory target path is refused without advising --force, even with --force', async () => {
    writeModel('commerce.yaml', modelText('commerce', 'IssueCredit'));

    // 1. Regular file at <out>/<skill>.
    fs.mkdirSync('skills', {recursive: true});
    const skillFile = path.join('skills', 'commerce');
    fs.writeFileSync(skillFile, 'existing-file');
    for (const force of [false, true]) {
      logs = [];
      expect(await skillsGenerate({out: 'skills', force})).toBe(1);
      const out = logs.join('\n');
      expect(out).toContain(
          `Error: ${skillFile} already exists and is not a directory. ` +
          `Remove it or pass --out <dir> to write elsewhere.`);
      expect(out).not.toContain('--force');
      expect(fs.readFileSync(skillFile, 'utf8')).toBe('existing-file');
    }

    // 2. Regular file at --out (including trailing slash and nested under it).
    fs.writeFileSync('out-file', 'not-a-dir');
    for (const outOpt of ['out-file', 'out-file/', path.join('out-file', 'sub')]) {
      for (const force of [false, true]) {
        logs = [];
        expect(await skillsGenerate({out: outOpt, force})).toBe(1);
        const out = logs.join('\n');
        expect(out).toContain(
            'Error: out-file already exists and is not a directory. ' +
            'Remove it or pass --out <dir> to write elsewhere.');
        expect(out).not.toContain('--force');
        expect(fs.readFileSync('out-file', 'utf8')).toBe('not-a-dir');
      }
    }

    // 3. Broken symlink at <out>/<skill>.
    fs.mkdirSync('broken-out', {recursive: true});
    const brokenLink = path.join('broken-out', 'commerce');
    fs.symlinkSync('does-not-exist', brokenLink);
    for (const force of [false, true]) {
      logs = [];
      expect(await skillsGenerate({out: 'broken-out', force})).toBe(1);
      const out = logs.join('\n');
      expect(out).toContain(
          `Error: ${brokenLink} already exists and is not a directory. ` +
          `Remove it or pass --out <dir> to write elsewhere.`);
      expect(out).not.toContain('--force');
      expect(fs.lstatSync(brokenLink).isSymbolicLink()).toBe(true);
    }

    // 4. Symlink to a regular file at <out>/<skill>.
    fs.mkdirSync('file-link-out', {recursive: true});
    const fileLink = path.join('file-link-out', 'commerce');
    fs.symlinkSync(path.resolve('out-file'), fileLink);
    for (const force of [false, true]) {
      logs = [];
      expect(await skillsGenerate({out: 'file-link-out', force})).toBe(1);
      const out = logs.join('\n');
      expect(out).toContain(
          `Error: ${fileLink} already exists and is not a directory.`);
      expect(out).not.toContain('--force');
    }

    // 5. Regular file at <out>/<skill>/references with --force.
    const refsSkillDir = path.join('refs-out', 'commerce');
    fs.mkdirSync(refsSkillDir, {recursive: true});
    const refsFile = path.join(refsSkillDir, 'references');
    fs.writeFileSync(refsFile, 'blocker');
    logs = [];
    expect(await skillsGenerate({out: 'refs-out', force: true})).toBe(1);
    expect(logs.join('\n')).toContain(
        `Error: ${refsFile} already exists and is not a directory.`);
    expect(fs.existsSync(path.join(refsSkillDir, 'SKILL.md'))).toBe(false);

    // 6. Symlink to an existing directory at --out works normally.
    fs.mkdirSync('real-out', {recursive: true});
    fs.symlinkSync(path.resolve('real-out'), 'dir-link');
    logs = [];
    expect(await skillsGenerate({out: 'dir-link'})).toBe(0);
    expect(fs.existsSync(path.join('real-out', 'commerce', 'SKILL.md')))
        .toBe(true);

    // 7. Symlink loop (ELOOP) at --out is refused cleanly.
    fs.symlinkSync('loop-b', 'loop-a');
    fs.symlinkSync('loop-a', 'loop-b');
    logs = [];
    expect(await skillsGenerate({out: 'loop-a', force: true})).toBe(1);
    expect(logs.join('\n')).toContain(
        'Error: loop-a already exists and is not a directory.');

    // 8. In a multi-model scope, a blocked --out file reports one error from rootBlocked.
    writeModel('returns.yaml', modelText('returns', 'IssueCredit'));
    logs = [];
    expect(await skillsGenerate({out: 'out-file', force: true})).toBe(1);
    expect(logs.filter(l => l.startsWith('Error:'))).toEqual([
      'Error: out-file already exists and is not a directory. ' +
      'Remove it or pass --out <dir> to write elsewhere.',
    ]);
  });
});

describe('kcmd skills-generate: a broken profile file', () => {
  test('is reported as an error, not thrown', async () => {
    writeModel('commerce.yaml', modelText('commerce', 'IssueCredit'));
    writeModel('commerce.profile.prod.yaml', 'name: staging\n');
    expect(await skillsGenerate({out: 'skills', profile: 'prod'})).toBe(1);
    expect(logs.join('\n')).toContain('commerce.profile.prod.yaml');
  });
});

describe('kcmd skills-generate: a profile file', () => {
  // A profile file names no deployment target, so the skill says there is no
  // store to run its actions against.
  test('has no store', async () => {
    // A `sql` executor names one database's tables, so it lives in the
    // profile.
    writeModel(
        'commerce.yaml',
        modelText('commerce', 'IssueCredit')
            .replace(/    executor:\n(.*\n){3}/, ''));
    writeModel('commerce.profile.prod.yaml', `name: prod
entities:
  - name: Order
    source: ${SPANNER}/databases/commerce_prod/tables/Orders
actions:
  - name: IssueCredit
    executor:
      sql:
        statements:
          - UPDATE Orders SET Total = 0 WHERE OrderId = @order
`);
    expect(await skillsGenerate({out: 'skills', profile: 'prod'})).toBe(0);
    const skill =
        fs.readFileSync(path.join('skills', 'commerce', 'SKILL.md'), 'utf8');
    expect(skill).toContain('Store: none.');
    expect(skill).toContain(
        "binding profile 'prod' is a named profile, which names no deployment " +
        'target');
  });
});

describe('kcmd skills-generate: --force replaces rather than layers', () => {
  test('a page for an action the model dropped is removed', async () => {
    // Progressive disclosure means an agent opens files under references/ on
    // demand. A page left behind by a rename is read as current and describes
    // a call the CLI will reject as unknown.
    writeModel('commerce.yaml', modelText('commerce', 'PlaceOrder'));
    expect(await skillsGenerate({out: 'skills'})).toBe(0);
    const stale =
        path.join('skills', 'commerce', 'references', 'place-order.md');
    expect(fs.existsSync(stale)).toBe(true);

    writeModel('commerce.yaml', modelText('commerce', 'CreateOrder'));
    logs = [];
    expect(await skillsGenerate({out: 'skills', force: true})).toBe(0);
    expect(fs.existsSync(path.join(
               'skills', 'commerce', 'references', 'create-order.md')))
        .toBe(true);
    expect(fs.existsSync(stale)).toBe(false);
    expect(logs.join('\n')).toContain('Removed');
  });

  test('a file the generator did not put there is left alone', async () => {
    // Only reference pages are pruned. Anything else under the skill -- a
    // script, a note, a file a later version of this command writes -- is not
    // this command's to delete.
    writeModel('commerce.yaml', modelText('commerce', 'PlaceOrder'));
    expect(await skillsGenerate({out: 'skills'})).toBe(0);
    const note = path.join('skills', 'commerce', 'NOTES.md');
    fs.writeFileSync(note, 'kept');
    expect(await skillsGenerate({out: 'skills', force: true})).toBe(0);
    expect(fs.readFileSync(note, 'utf-8')).toBe('kept');
  });
});

describe('kcmd skills-generate: two models, one name', () => {
  test('a collision is refused with followable advice rather than contradicting --name', async () => {
    // A skill name is a lossy form of a model name. Writing both would leave
    // the second on disk and the first gone, with two "Wrote ..." lines and an
    // exit code of 0 saying otherwise.
    writeModel('a.yaml', modelText('sales-orders', 'PlaceOrder'));
    writeModel('b.yaml', modelText('sales_orders', 'CancelOrder'));
    const code = await skillsGenerate({out: 'skills'});
    expect(code).toBe(1);
    const msg = logs.join('\n');
    expect(msg).toContain(
        "Error: models 'sales-orders' and 'sales_orders' both name their " +
        "skill 'sales-orders'. Rename one model so each produces a distinct " +
        'skill name, or move one into its own workspace and pass --name there.');
    expect(msg).not.toContain('Generate them separately with --name');
    // And neither is on disk. The collision is a fault in the scope, not in
    // one model: whichever happened to be generated first would otherwise be
    // left behind as the answer to a question the command refused to answer.
    expect(fs.existsSync(path.join('skills', 'sales-orders'))).toBe(false);

    // Passing --name in the multi-model scope is refused.
    logs = [];
    expect(await skillsGenerate({out: 'skills', name: 'custom'})).toBe(1);
    expect(logs.join('\n')).toContain('--name applies to one skill');

    // Remedy 1: rename one model so each produces a distinct skill name.
    writeModel('b.yaml', modelText('sales_returns', 'CancelOrder'));
    logs = [];
    expect(await skillsGenerate({out: 'skills'})).toBe(0);
    expect(fs.existsSync(path.join('skills', 'sales-orders', 'SKILL.md')))
        .toBe(true);
    expect(fs.existsSync(path.join('skills', 'sales-returns', 'SKILL.md')))
        .toBe(true);

    // Remedy 2: move one model into its own workspace and pass --name there.
    const solo = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-skills-solo-'));
    try {
      fs.writeFileSync(
          path.join(solo, 'catalog.yaml'),
          'scope: semantic-model.test-project.us.commerce_eg\n');
      const soloEg = path.join(solo, 'catalog', 'EntryGroups', 'commerce_eg');
      fs.mkdirSync(soloEg, {recursive: true});
      fs.writeFileSync(
          path.join(soloEg, 'b.yaml'), modelText('sales_orders', 'CancelOrder'));
      process.chdir(solo);
      logs = [];
      expect(await skillsGenerate({out: 'skills', name: 'sales-cancellations'}))
          .toBe(0);
      expect(fs.existsSync(
                 path.join('skills', 'sales-cancellations', 'SKILL.md')))
          .toBe(true);
    } finally {
      process.chdir(dir);
      fs.rmSync(solo, {recursive: true, force: true});
    }
  });
});

// The runtime's store is the one the deployments for the selected profile
// name: those that name it in `profile`, or that name none for `default`.
describe('createSemanticRuntimes: the store a profile uses', () => {
  const SPANNER_DB = `${SPANNER}/databases/commerce`;
  const BQ =
      'bigquery.googleapis.com/projects/acme-analytics/datasets/sales';
  const CLUSTER =
      'alloydb.googleapis.com/projects/acme-ops/locations/us-central1/clusters/main';

  beforeEach(() => {
    // Nothing here may reach the network; the AlloyDB listing is mocked.
    spyOn(globalThis, 'fetch').mockImplementation((() => {
      throw new Error('unexpected network call');
    }) as any);
  });

  function logical(deployments: string, source: string): string {
    return `version: "0.3.0.dev0/google"
name: commerce
deployments:
${deployments}entities:
  - name: Order
    source: ${source}
    primary_key: [key]
    fields:
      - { name: key, expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: OrderId }] } }
`;
  }

  async function runtimeFor(profile?: string) {
    const runtimes = await createSemanticRuntimes(
        {ctx: CTX, ...(profile ? {profile} : {}), onWarning: () => {}});
    if ('error' in runtimes) throw new Error(runtimes.error);
    expect(runtimes).toHaveLength(1);
    return runtimes[0];
  }

  test('each sibling profile file takes the deployment that names it', async () => {
    writeModel(
        'commerce.yaml',
        logical(
            `  - name: bq_prod\n` +
                `    target: ${BQ}/propertyGraphs/commerce\n` +
                `    profile: analytical\n` +
                `  - name: spanner_prod\n` +
                `    target: ${SPANNER_DB}/graphs/commerce\n` +
                `    profile: operational\n`,
            `${SPANNER_DB}/tables/Orders`));
    writeModel(
        'commerce.profile.analytical.yaml',
        `name: analytical\nentities:\n  - name: Order\n    source: ${
            BQ}/tables/orders\n`);
    writeModel(
        'commerce.profile.operational.yaml',
        `name: operational\nentities:\n  - name: Order\n    source: ${
            SPANNER_DB}/tables/Orders\n`);

    const analytical = await runtimeFor('analytical');
    expect(analytical.store && storeLine(analytical.store))
        .toBe('bigquery:acme-analytics/sales');
    const operational = await runtimeFor('operational');
    expect(operational.store && storeLine(operational.store))
        .toBe('acme-ops/prod/commerce');
    // Neither deployment is for the model file's own bindings.
    const byDefault = await runtimeFor();
    expect(byDefault.store).toBeUndefined();
    expect(byDefault.storeError)
        .toContain("declares no deployment without a 'profile'");
  });

  test('default with one deployment takes it', async () => {
    writeModel(
        'commerce.yaml',
        logical(
            `  - name: prod\n` +
                `    target: ${SPANNER_DB}/graphs/commerce\n`,
            `${SPANNER_DB}/tables/Orders`));
    const runtime = await runtimeFor();
    expect(runtime.store && storeLine(runtime.store))
        .toBe('acme-ops/prod/commerce');
  });

  test('default with several takes the single operational store', async () => {
    writeModel(
        'commerce.yaml',
        logical(
            `  - name: bq_prod\n` +
                `    target: ${BQ}/propertyGraphs/commerce\n` +
                `  - name: spanner_prod\n` +
                `    target: ${SPANNER_DB}/graphs/commerce\n`,
            `${SPANNER_DB}/tables/Orders`));
    const runtime = await runtimeFor();
    expect(runtime.store && storeLine(runtime.store))
        .toBe('acme-ops/prod/commerce');
  });

  test('several with no single operational store fail, naming them', async () => {
    writeModel(
        'commerce.yaml',
        logical(
            `  - name: spanner_a\n` +
                `    target: ${SPANNER_DB}/graphs/commerce\n` +
                `  - name: alloy_b\n` +
                `    target: ${CLUSTER}/databases/commerce\n`,
            `${SPANNER_DB}/tables/Orders`));
    const runtime = await runtimeFor();
    expect(runtime.store).toBeUndefined();
    expect(runtime.storeError)
        .toContain(
            'deployment targets on two operational backends (1 Spanner and ' +
            "1 AlloyDB) in 'deployments' for profile 'default' (spanner_a, " +
            'alloy_b)');
  });

  test('an AlloyDB cluster connects through its primary instance', async () => {
    const list = spyOn(AlloyDbClient.prototype, 'listInstances')
                     .mockResolvedValue({
                       status: 200,
                       result: [{
                         name: 'projects/acme-ops/locations/us-central1/' +
                             'clusters/main/instances/main-primary',
                         instanceType: 'PRIMARY',
                         state: 'READY',
                       }],
                     });
    writeModel(
        'commerce.yaml',
        logical(
            `  - name: alloy_prod\n` +
                `    target: ${CLUSTER}/databases/commerce\n`,
            `${CLUSTER}/databases/commerce/schemas/public/tables/orders`));
    const runtime = await runtimeFor();
    expect(runtime.store && storeLine(runtime.store))
        .toBe('alloydb:acme-ops/us-central1/main/main-primary/commerce');
    expect(list).toHaveBeenCalledWith('acme-ops', 'us-central1', 'main');
  });

  test('an AlloyDB cluster with no primary instance has no store', async () => {
    spyOn(AlloyDbClient.prototype, 'listInstances')
        .mockResolvedValue({status: 200, result: []});
    writeModel(
        'commerce.yaml',
        logical(
            `  - name: alloy_prod\n` +
                `    target: ${CLUSTER}/databases/commerce\n`,
            `${CLUSTER}/databases/commerce/schemas/public/tables/orders`));
    const runtime = await runtimeFor();
    expect(runtime.store).toBeUndefined();
    expect(runtime.storeError)
        .toContain(
            "AlloyDB cluster 'projects/acme-ops/locations/us-central1/" +
            "clusters/main' has no primary instance");
  });

  // A store the model names but cannot reach is a fault to fix, so no skill
  // is written that says the model has none.
  test('skills-generate fails when the AlloyDB lookup fails', async () => {
    spyOn(AlloyDbClient.prototype, 'listInstances')
        .mockRejectedValue(new Error('fetch failed'));
    writeModel(
        'commerce.yaml',
        modelText('commerce', 'IssueCredit')
            .replace(
                `${SPANNER}/databases/commerce/graphs/commerce`,
                `${CLUSTER}/databases/commerce`)
            .replace(
                `${SPANNER}/databases/commerce/tables/Orders`,
                `${CLUSTER}/databases/commerce/schemas/public/tables/orders`));
    expect(await skillsGenerate({out: 'skills'})).toBe(1);
    expect(logs.join('\n'))
        .toContain(
            "Error: [commerce] Could not list the instances of AlloyDB " +
            "cluster 'projects/acme-ops/locations/us-central1/clusters/main': " +
            'fetch failed');
    expect(fs.existsSync(path.join('skills', 'commerce'))).toBe(false);
  });

  // The model names a store that cannot be resolved, so no skill is written
  // that says it has none.
  test('skills-generate fails when the deployments give no single store',
       async () => {
         const spannerGraph =
             `${SPANNER}/databases/commerce/graphs/commerce`;
         for (const [second, error] of [
                [
                  'bigquery:graph:acme-analytics.sales.commerce',
                  "deployment 'second' targets " +
                      "'bigquery:graph:acme-analytics.sales.commerce', which " +
                      'is a Knowledge Catalog name',
                ],
                [
                  `${CLUSTER}/databases/commerce`,
                  'deployment targets on two operational backends',
                ],
              ]) {
           logs = [];
           writeModel(
               'commerce.yaml',
               modelText('commerce', 'IssueCredit')
                   .replace(
                       `    target: ${spannerGraph}\n`,
                       `    target: ${spannerGraph}\n` +
                           `  - name: second\n` +
                           `    target: ${second}\n`));
           expect(await skillsGenerate({out: 'skills'})).toBe(1);
           expect(logs.join('\n')).toContain(error);
           expect(fs.existsSync(path.join('skills', 'commerce'))).toBe(false);
         }
       });

  // A vanilla model lists its deployments in a GOOGLE block. Push rejects a
  // target in no accepted form and a block whose data is not a mapping, so no
  // skill is written that says the model has no store.
  test('skills-generate fails when a GOOGLE block lists a target in no accepted form or has non-mapping data',
       async () => {
         const typo = `${SPANNER}/database/commerce/graphs/commerce`;
         const vanilla = (data: string) => `version: "0.3.0.dev0"
name: commerce
nonportable_extensions:
  - vendor_name: GOOGLE
    data: ${data}
datasets:
  - name: Order
    source: ${SPANNER_DB}/tables/Orders
    primary_key: [key]
    fields:
      - name: key
        expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: OrderId}]}
`;
         const listed = (uris: string[]) => JSON.stringify(
             {deployments: uris.map((target, i) => ({name: `d${i + 1}`, target}))});
         const notAccepted = (name: string) =>
             `Error: Model 'commerce': deployment '${name}' targets '${typo}', ` +
             'which is not a BigQuery graph, a Spanner graph or an AlloyDB database';
         for (const [data, error] of [
                [listed([typo]), notAccepted('d1')],
                [
                  listed([`${SPANNER_DB}/graphs/commerce`, typo]),
                  notAccepted('d2'),
                ],
                [
                  "'not-an-object'",
                  `Error: Model document '${
                      path.join('catalog', 'EntryGroups', 'commerce_eg',
                                'commerce.yaml')}': Semantic model load ` +
                      "error: model 'commerce': 'data' of entry 1 of " +
                      "'nonportable_extensions' is 'not-an-object'; it takes a mapping",
                ],
              ]) {
           logs = [];
           writeModel('commerce.yaml', vanilla(data));
           expect(await skillsGenerate({out: 'skills'})).toBe(1);
           expect(logs.join('\n')).toContain(error);
           expect(fs.existsSync(path.join('skills', 'commerce'))).toBe(false);
         }
       });

  // Push's error reaches skills-generate, naming the model file once.
  test('gives push\'s error for the tables outside the database the deployment targets', async () => {
    writeModel('orders.yaml', modelText('commerce', 'IssueCredit')
        .replace('databases/commerce/tables/Orders', 'databases/other/tables/Orders')
        .replace('actions:', `  - name: Customer
    source: ${SPANNER}/databases/other/tables/Customers
    primary_key: [key]
    fields:
      - { name: key, expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: CustomerId }] } }
actions:`));
    expect(await skillsGenerate({out: 'skills'})).toBe(1);
    expect(logs.filter(l => l.startsWith('Error:'))).toEqual([
      "Error: [orders] deployment 'prod' targets Spanner database " +
      "'acme-ops/prod/commerce', but the model file binds entities 'Order' " +
      "and 'Customer' to tables outside that database. Bind each entity to " +
      "a table in that database in the model file, or set the deployment's " +
      'profile to a profile that does.',
    ]);
  });

  // A profile that leaves an entity out keeps the model file's table, which
  // the profile does not bind.
  test('names the model file\'s table for an entity the profile leaves out', async () => {
    writeModel('commerce.yaml', modelText('commerce', 'IssueCredit')
        .replace(/    executor:\n(.*\n){3}/, '')
        .replace(
            `  - name: prod\n    target: ${SPANNER}/databases/commerce/` +
                'graphs/commerce',
            `  - name: ops\n    target: ${SPANNER}/databases/other/` +
                'graphs/commerce\n    profile: ops'));
    writeModel('commerce.profile.ops.yaml', 'name: ops\nentities: []\n');
    expect(await skillsGenerate({out: 'skills', profile: 'ops'})).toBe(1);
    expect(logs.filter(l => l.startsWith('Error:'))).toEqual([
      `Error: Model 'commerce' binds 'Order' to ${SPANNER}/databases/commerce/tables/Orders, ` +
      'but its deployment target is projects/acme-ops/instances/prod/databases/other. ' +
      "An action's statements address a table by name alone, so the write would land in " +
      "the target store's table of that name rather than in the bound one. Bind both to " +
      'the same store.']);
  });

  // A BigQuery graph may read tables in another dataset, and push accepts
  // that. The skill is written, and its store line says there is none.
  test('a BigQuery graph over tables in another dataset still gets its skill',
       async () => {
         writeModel(
             'commerce.yaml',
             modelText('commerce', 'IssueCredit')
                 .replace(
                     `${SPANNER}/databases/commerce/graphs/commerce`,
                     `${BQ}/propertyGraphs/commerce`)
                 .replace(
                     `${SPANNER}/databases/commerce/tables/Orders`,
                     'bigquery.googleapis.com/projects/acme-analytics/' +
                         'datasets/raw/tables/orders'));
         expect(await skillsGenerate({out: 'skills'})).toBe(0);
         const skill = fs.readFileSync(
             path.join('skills', 'commerce', 'SKILL.md'), 'utf8');
         expect(skill).toContain(
             "- Store: none. Model 'commerce' binds 'Order' to " +
             'bigquery.googleapis.com/projects/acme-analytics/datasets/raw/tables/orders');
       });

  test('a skill generated from a profile file names that profile\'s store',
       async () => {
         writeModel(
             'commerce.yaml',
             modelText('commerce', 'IssueCredit')
                 .replace(/    executor:\n(.*\n){3}/, '')
                 .replace(
                     '  - name: prod\n',
                     '  - name: prod\n    profile: prod\n'));
         writeModel('commerce.profile.prod.yaml', `name: prod
entities:
  - name: Order
    source: ${SPANNER_DB}/tables/Orders
actions:
  - name: IssueCredit
    executor:
      sql:
        statements:
          - UPDATE Orders SET Total = 0 WHERE OrderId = @order
`);
         expect(await skillsGenerate({out: 'skills', profile: 'prod'})).toBe(0);
         const skill = fs.readFileSync(
             path.join('skills', 'commerce', 'SKILL.md'), 'utf8');
         expect(skill).toContain('- Store: `acme-ops/prod/commerce`');
       });
});

describe('createSemanticRuntimes: a column binding is read in the store\'s SQL', () => {
  const CLUSTER =
      'alloydb.googleapis.com/projects/acme-ops/locations/us-central1/clusters/main';
  const SPANNER_DB = `${SPANNER}/databases/commerce`;

  beforeEach(() => {
    spyOn(globalThis, 'fetch').mockImplementation((() => {
      throw new Error('unexpected network call');
    }) as any);
    spyOn(AlloyDbClient.prototype, 'listInstances').mockResolvedValue({
      status: 200,
      result: [{
        name: 'projects/acme-ops/locations/us-central1/clusters/main/' +
            'instances/main-primary',
        instanceType: 'PRIMARY',
        state: 'READY',
      }],
    });
  });

  // A supertype, and a subtype that inherits its field `flags`.
  function hierarchy(target: string, table: (name: string) => string,
                     flags: string): string {
    return `version: "0.3.0.dev0/google"
name: commerce
deployments:
  - name: prod
    target: ${target}
entities:
  - name: person
    source: ${table('person')}
    primary_key: [id]
    fields:
      - { name: id, expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: id }] } }
      - { name: flags, expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: ${JSON.stringify(flags)} }] } }
  - name: customer
    extends: [person]
    source: ${table('customer')}
    primary_key: [id]
`;
  }

  async function columns() {
    const runtimes = await createSemanticRuntimes({ctx: CTX, onWarning: () => {}});
    if ('error' in runtimes) throw new Error(runtimes.error);
    const [runtime] = runtimes;
    return Object.fromEntries(
        readableEntities(runtime, dialectFor(runtime.store))
            .map(r => [r.entity.name, r.fields.map(f => f.column)]));
  }

  test('PostgreSQL reads `#` as an operator, on every entity that has the field', async () => {
    const alloyDb = (flags: string) => hierarchy(
        `${CLUSTER}/databases/commerce`,
        name => `${CLUSTER}/databases/commerce/schemas/public/tables/${name}`,
        flags);
    writeModel('commerce.yaml', alloyDb('flags # mask'));
    expect(await columns()).toEqual({person: ['id'], customer: ['id']});
    writeModel('commerce.yaml', alloyDb('flags -- a note'));
    expect(await columns())
        .toEqual({person: ['id', 'flags'], customer: ['id', 'flags']});
  });

  test('an AlloyDB store reads the text that database runs', async () => {
    // The BIGQUERY entry is the text the BigQuery graph writes. An AlloyDB
    // database runs the ALLOYDB entry, or else the ANSI_SQL one. A field with
    // neither, such as one with only a POSTGRES entry, keeps its binding.
    const model = (amount: string) => hierarchy(
        `${CLUSTER}/databases/commerce`,
        name => `${CLUSTER}/databases/commerce/schemas/public/tables/${name}`,
        'flags').replace(
        '      - { name: flags, expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: "flags" }] } }\n',
        `      - name: amount\n        expression:\n          nonportable_dialects: ${amount}\n`);
    writeModel('commerce.yaml', model(
        '[{dialect: BIGQUERY, expression: "amount_usd -- in dollars"}, ' +
        '{dialect: ALLOYDB, expression: amount_cents}]'));
    expect(await columns())
        .toEqual({person: ['id', 'amount_cents'], customer: ['id', 'amount_cents']});
    writeModel('commerce.yaml', model(
        '[{dialect: BIGQUERY, expression: amount_usd}, ' +
        '{dialect: ANSI_SQL, expression: amount_cents}]'));
    expect(await columns())
        .toEqual({person: ['id', 'amount_cents'], customer: ['id', 'amount_cents']});
    writeModel('commerce.yaml', model(
        '[{dialect: POSTGRES, expression: "amount -- in cents"}]'));
    expect(await columns())
        .toEqual({person: ['id', 'amount'], customer: ['id', 'amount']});
  });

  test('GoogleSQL reads `#` as a comment', async () => {
    writeModel('commerce.yaml', hierarchy(
        `${SPANNER_DB}/graphs/commerce`,
        name => `${SPANNER_DB}/tables/${name}`, 'flags # a note'));
    expect(await columns())
        .toEqual({person: ['id', 'flags'], customer: ['id', 'flags']});
  });
});

describe('demo/semantic-model/skill/', () => {
  const demoDir =
      path.join(__dirname, '..', '..', 'demo', 'semantic-model', 'skill');
  const entryGroupDir =
      path.join(demoDir, 'catalog', 'EntryGroups', 'commerce_demo');

  test(
      'loads, validates, and runs skills-generate and profiles --print-store',
      async () => {
        passGraphChecks();
        passSourceCheck();
        spyOn(AlloyDbClient.prototype, 'listInstances').mockResolvedValue({
          status: 200,
          result: [{
            name:
                'projects/my-project/locations/us-central1/clusters/my-cluster/instances/my-instance',
            instanceType: 'PRIMARY',
            state: 'READY',
          }],
        });

        const modelText =
            fs.readFileSync(path.join(entryGroupDir, 'commerce.yaml'), 'utf8');
        const loaded = loadSemanticModels(
            [{name: 'commerce', text: modelText}], {bindingOptional: true});
        expect(loaded.error).toBeUndefined();
        expect(loaded.models).toHaveLength(1);
        const baseModel = loaded.models[0].model;
        expect(validatePushRequirements([{
                 document: 'commerce',
                 model: {
                   ...baseModel,
                   deployments: undefined,
                   customExtensions: undefined,
                 },
               }]))
            .toEqual([]);

        for (const profileName of ['spanner', 'alloydb'] as const) {
          const profileText = fs.readFileSync(
              path.join(entryGroupDir, `commerce.profile.${profileName}.yaml`),
              'utf8');
          const profileSpec = loadProfileFile(profileText, profileName);
          expect(validateProfileCompleteness(baseModel, profileSpec))
              .toEqual([]);
          const applied = applyProfileFile(baseModel, profileText, profileName);
          expect('error' in applied).toBe(false);
          if ('error' in applied) return;
          expect(validatePushRequirements([
            {document: 'commerce', model: applied.model},
          ])).toEqual([]);
        }

        const spannerOut = path.join(dir, 'spanner-skills');
        const alloydbOut = path.join(dir, 'alloydb-skills');
        process.chdir(demoDir);
        expect(await skillsGenerate(
                   {profile: 'spanner', out: spannerOut, force: true}))
            .toBe(0);
        expect(await skillsGenerate(
                   {profile: 'alloydb', out: alloydbOut, force: true}))
            .toBe(0);
        expect(fs.readFileSync(
                   path.join(
                       spannerOut, 'commerce', 'references', 'issue-credit.md'),
                   'utf8'))
            .toBe(fs.readFileSync(
                path.join(
                    alloydbOut, 'commerce', 'references', 'issue-credit.md'),
                'utf8'));

        logs = [];
        expect(await profiles({profile: 'spanner', printStore: true})).toBe(0);
        expect(logs.join('\n'))
            .toContain('my-project/my-instance/semantic_skill_demo');
      });
});

describe('entities_exclude in createSemanticRuntimes and skills-generate', () => {
  const BQ = (t: string) => `bigquery.googleapis.com/projects/acme-analytics/datasets/sales/tables/${t}`;
  const THIRD_PARTY = 'projects/p/locations/us/entryGroups/ext/entries/sf_fulfillments';

  test('omits excluded leaves, third-party sources, excluded metrics, and label-only ancestors while keeping inherited fields', async () => {
      writeModel('commerce.yaml', `version: "0.3.0.dev0/google"
name: commerce
description: Orders and VIP accounts.
deployments:
  - name: ops
    target: ${SPANNER}/databases/commerce/graphs/commerce
    profile: ops
entities:
  - name: Account
    source: ${BQ('accounts')}
    primary_key: [account_id]
    fields:
      - {name: account_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: account_id}]}}
      - {name: display_name, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: display_name}]}}
      - {name: tier, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: Tier}]}}
  - name: VipAccount
    extends: [Account]
    source: ${BQ('vip_accounts')}
    primary_key: [account_id]
    fields:
      - {name: account_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: account_id}]}}
      - {name: display_name, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: display_name}]}}
      - {name: concierge, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: concierge}]}}
  - name: fulfillments
    source: ${THIRD_PARTY}
    primary_key: [fulfillment_id]
    fields:
      - {name: fulfillment_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: fulfillment_id}]}}
      - {name: cost, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: cost}]}}
    metrics:
      - {name: total_cost, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "SUM(cost)"}]}}
relationships:
  - {name: vip_fulfillments, from: fulfillments, to: VipAccount, from_columns: [fulfillment_id], to_columns: [account_id]}
  - {name: vip_self, from: VipAccount, to: VipAccount, from_columns: [account_id], to_columns: [account_id]}
metrics:
  - {name: combined_cost, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "SUM(fulfillments.cost)"}]}}
  - {name: vip_count, entity: VipAccount, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "COUNT(VipAccount.account_id)"}]}}
actions:
  - name: update_concierge
    description: Updates a VIP account concierge.
    parameters:
      - {name: account_id, type: STRING}
      - {name: concierge, type: STRING}
`);
      writeModel('commerce.profile.ops.yaml', `name: ops
entities:
  - name: VipAccount
    source: ${SPANNER}/databases/commerce/tables/VipAccounts
    fields:
      - {name: account_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: AccountId}]}}
      - {name: display_name, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: DisplayName}]}}
      - {name: concierge, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: Concierge}]}}
entities_exclude: [Account, fulfillments]
actions:
  - name: update_concierge
    executor:
      sql:
        statements:
          - UPDATE VipAccounts SET Concierge = @concierge WHERE AccountId = @account_id
`);

      const runtimes = await createSemanticRuntimes({path: dir, profile: 'ops', ctx: CTX});
      if ('error' in runtimes) throw new Error(runtimes.error);
      expect(runtimes).toHaveLength(1);
      const rt = runtimes[0];
      expect(rt.storeError).toBeUndefined();
      expect(rt.model.entities.map(e => e.name)).toEqual(['VipAccount']);
      expect(rt.model.entities[0].fields.map(f => f.name))
          .toEqual(['account_id', 'display_name', 'concierge', 'tier']);
      // Inherited field 'tier' was not rebound in ops, so Account's BigQuery
      // physical binding does not leak onto VipAccount.
      const inheritedTier = rt.model.entities[0].fields.find(f => f.name === 'tier')!;
      expect(inheritedTier.expression).toBeUndefined();
      expect(inheritedTier.dialects).toBeUndefined();
      expect(inheritedTier.sql).toBeUndefined();
      expect(rt.model.relationships.map(r => r.name)).toEqual(['vip_self']);
      expect(rt.model.metrics.map(m => m.name)).toEqual(['vip_count']);
      expect(rt.model.excludedEntities).toBeUndefined();
      expect(rt.model.nonLeafEntities).toBeUndefined();

      const outDir = path.join(dir, 'skills-out');
      expect(await skillsGenerate({profile: 'ops', out: outDir})).toBe(0);
      const skillMd = fs.readFileSync(path.join(outDir, 'commerce', 'SKILL.md'), 'utf8');
      expect(skillMd).toContain('VipAccount -> table VipAccounts');
      expect(skillMd).toContain('VipAccount.display_name');
      expect(skillMd).not.toContain('VipAccount.tier');
      expect(skillMd).toContain('VipAccount.concierge');
      expect(skillMd).not.toContain('\nAccount -> table');
      expect(skillMd).not.toContain('fulfillments');

      // Negative control: a non-excluded third-party entity is still refused.
      writeModel('commerce.profile.ops.yaml', `name: ops
entities:
  - name: VipAccount
    source: ${SPANNER}/databases/commerce/tables/VipAccounts
    fields:
      - {name: account_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: AccountId}]}}
      - {name: display_name, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: DisplayName}]}}
      - {name: concierge, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: Concierge}]}}
  - name: fulfillments
    source: ${THIRD_PARTY}
    fields:
      - {name: fulfillment_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: fulfillment_id}]}}
      - {name: cost, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: cost}]}}
entities_exclude: [Account]
`);
      expect(await createSemanticRuntimes({path: dir, profile: 'ops', ctx: CTX}))
          .toEqual({error: expect.stringContaining("binds entity 'fulfillments' to third-party table")});
    });
});

describe('unselected deployed profile checks in skills-generate', () => {
  test('validates non-action structure on unselected deployed profiles while skipping their action overrides and apply checks (b/601352639)', async () => {
    writeModel('commerce.yaml', `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Account
    source: ${SPANNER}/databases/commerce/tables/Accounts
    primary_key: [account_id]
    fields:
      - name: account_id
        datatype: String
        expression:
          nonportable_dialects: [{dialect: ANSI_SQL, expression: AccountId}]
actions:
  - name: rename_account
    parameters:
      - {name: account_id, concept: Account, field: account_id}
    executor:
      mcp: {server: ops-server, tool: rename_account}
deployments:
  - name: spanner_default
    target: ${SPANNER}/databases/commerce/graphs/g_default
  - name: spanner_other
    target: ${SPANNER}/databases/commerce/graphs/g_other
    profile: other
`);
    // Unselected deployed profile with an undeclared action override and an
    // unknown action key still passes skills-generate when default is selected
    // (confirming loadProfileFile skips actions on unselected profiles).
    writeModel('commerce.profile.other.yaml', `name: other
entities:
  - name: Account
    fields:
      - name: account_id
        expression:
          nonportable_dialects: [{dialect: ANSI_SQL, expression: AccountId}]
actions:
  - name: undeclared_action
    unknown_action_key: true
    executor:
      mcp: {server: "", tool: ""}
`);
    const outDir = path.join(dir, 'skills-unselected');
    expect(await skillsGenerate({out: outDir})).toBe(0);
    expect(fs.existsSync(path.join(outDir, 'commerce', 'SKILL.md'))).toBe(true);

    // An unknown non-action key on the unselected deployed profile fails skills-generate.
    writeModel('commerce.profile.other.yaml', `name: other
bogus_key: true
entities:
  - name: Account
    source: ${SPANNER}/databases/commerce/tables/Accounts
    fields:
      - name: account_id
        expression:
          nonportable_dialects: [{dialect: ANSI_SQL, expression: AccountId}]
`);
    expect(await createSemanticRuntimes({path: dir, ctx: CTX}))
        .toEqual({error: expect.stringContaining('bogus_key')});
    expect(await skillsGenerate({out: path.join(dir, 'skills-bad'), force: true})).toBe(1);
  });
});
