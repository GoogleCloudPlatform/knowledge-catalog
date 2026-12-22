// Tests the semantic-model push/pull/profiles planning
// (src/tool/commands.ts): how deployment-level `profile:` guards behave across
// `kcmd push`, `kcmd profiles`, and `createSemanticRuntimes`, and how `kcmd
// pull` reconstructs loadable `.yaml` files from Knowledge Catalog resources.
//
// The deploy legs themselves are covered end to end elsewhere
// (deploy_bigquery.test.ts, deploy_spanner.test.ts,
// deploy_knowledge_catalog.test.ts).

import {afterEach, describe, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {ApiContext} from '../../../src/libts/gcp/context';
import {CatalogClient} from '../../../src/libts/gcp/dataplex';
import * as bqDeploy from '../../../src/libts/semantic/deploy_bigquery';
import * as kcDeploy from '../../../src/libts/semantic/deploy_knowledge_catalog';
import {modelsFromCatalogResources} from '../../../src/libts/semantic/kc_converter';
import {generateCatalogResources} from '../../../src/libts/semantic/knowledge_catalog';
import {loadModels} from '../../../src/libts/semantic/loader';
import {serializeModel} from '../../../src/libts/semantic/osi_converter';
import * as pullKc from '../../../src/libts/semantic/pull_kc';
import {createSemanticRuntimes} from '../../../src/libts/semantic/runtime/runtime';
import {profiles, pull, push} from '../../../src/tool/commands';
import {pinOssie03} from '../ossie03';

pinOssie03('1');

describe('push, profiles and pull', () => {
  const CTX = new ApiContext('test-project', 'us', 'test-token');
  const KC_OPTS = {project: 'test-project', location: 'us', entryGroup: 'sales_eg'};
  let dir = '';
  let cwd = '';

  function setupWorkspace(): string {
    cwd = process.cwd();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-push-plan-'));
    process.chdir(dir);
    fs.writeFileSync(
        path.join(dir, 'catalog.yaml'),
        'scope: semantic-model.test-project.us.sales_eg\n');
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'sales_eg');
    fs.mkdirSync(eg, {recursive: true});
    spyOn(ApiContext, 'default').mockReturnValue(CTX);
    spyOn(globalThis, 'fetch').mockImplementation((() => {
      throw new Error('unexpected network call');
    }) as any);
    spyOn(console, 'log').mockImplementation(() => {});
    return eg;
  }

  afterEach(() => {
    if (cwd) process.chdir(cwd);
    if (dir) fs.rmSync(dir, {recursive: true, force: true});
    dir = '';
    cwd = '';
    mock.restore();
  });

  test('a model file the loader rejects is reported, not thrown', async () => {
    const eg = setupWorkspace();
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    const bqSpy = spyOn(bqDeploy, 'deployBigQuery');
    const kcSpy = spyOn(kcDeploy, 'deployKnowledgeCatalog');
    const model = (name: string, target: string) => `version: "0.3.0.dev0/google"
name: ${name}
${target}
entities:
  - name: orders
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders
    primary_key: [id]
    fields:
      - { name: id, expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: id }] } }
`;
    const graph = 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';
    fs.writeFileSync(
        path.join(eg, 'a.yaml'), model('a', `deployment_target: ${graph}`));
    fs.writeFileSync(
        path.join(eg, 'b.yaml'),
        model('b', `deployments:\n  - { name: prod, target: "${graph}2" }`));
    // `kcmd profiles` loads a model file only when it has a profile.
    fs.writeFileSync(
        path.join(eg, 'a.profile.x.yaml'),
        'name: x\nentities:\n  - name: orders\n    source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders2\n');

    expect(await push({})).toBe(1);
    expect(bqSpy).not.toHaveBeenCalled();
    expect(kcSpy).not.toHaveBeenCalled();
    const errors = errSpy.mock.calls.map(c => c.join(' ')).join('\n');
    const error = `Model document '${
        path.join('catalog', 'EntryGroups', 'sales_eg', 'a.yaml')}': Semantic ` +
        "model load error: model 'a': 'deployment_target' is no longer supported";
    expect(errors).toContain(error);

    expect(await createSemanticRuntimes({ctx: CTX}))
        .toEqual({error: expect.stringContaining(error)});

    // `kcmd profiles` reports the bad file as push does, and still lists the
    // good one.
    errSpy.mockClear();
    logSpy.mockClear();
    expect(await profiles()).toBe(1);
    expect(errSpy.mock.calls.map(c => c.join(' ')).join('\n'))
        .toContain(
            "'deployment_target' is no longer supported; migrate to the named " +
            "'deployments' list");
    expect(errSpy.mock.calls.map(c => c.join(' ')).join('\n'))
        .not.toContain('the model file must load on its own');
    expect(logSpy.mock.calls.map(c => c.join(' ')).join('\n'))
        .toContain("Model 'b'");
  });

  test('push refuses two model files that list deployments before it checks a deployment\'s profile', async () => {
    const eg = setupWorkspace();
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    spyOn(console, 'log').mockImplementation(() => {});
    const bqSpy = spyOn(bqDeploy, 'deployBigQuery');
    const kcSpy = spyOn(kcDeploy, 'deployKnowledgeCatalog');

    fs.writeFileSync(path.join(eg, '01_valid.yaml'), `version: "0.3.0.dev0/google"
name: first_model
deployments:
  - name: prod
    target: bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g1
entities:
  - name: orders
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders
    primary_key: [id]
    fields:
      - { name: id, expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: id }] } }
`);
    fs.writeFileSync(path.join(eg, '02_invalid.yaml'), `version: "0.3.0.dev0/google"
name: second_model
deployments:
  - name: staging
    target: bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g2
    profile: spanner_binding
entities:
  - name: items
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/items
    primary_key: [id]
    fields:
      - { name: id, expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: id }] } }
`);

    const code = await push({});
    expect(code).toBe(1);
    expect(bqSpy).not.toHaveBeenCalled();
    expect(kcSpy).not.toHaveBeenCalled();
    const errors = errSpy.mock.calls.map(c => c.join(' ')).join('\n');
    expect(errors).toContain(
        "entry group 'sales_eg' would receive 2 models, but only one model " +
        'per entry group is supported');
    expect(errors).not.toContain('spanner_binding');
  });

  test('pull writes deployments back as declared, and each store\'s source as written (one database per model)', async () => {
    const eg = setupWorkspace();
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});

    const spGraph = 'spanner.googleapis.com/projects/p/instances/i/databases/db/graphs/g1';
    const bqGraph = 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g2';
    const alloyTarget = 'alloydb.googleapis.com/projects/p/locations/us-central1/clusters/c/databases/db';

    // Primary model pushed and pulled through the CLI: a BigQuery entity and
    // two deployments in [Spanner, BigQuery] order.
    const salesYaml = `version: "0.3.0.dev0/google"
name: sales
deployments:
  - name: sp_prod
    target: ${spGraph}
  - name: bq_prod
    target: ${bqGraph}
entities:
  - name: bq_uri
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/items
    primary_key: [id]
    fields: [{ name: id, expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: id }] } }]
`;
    const {models: [sales]} = loadModels(salesYaml);
    const {entries} = generateCatalogResources(sales, KC_OPTS);
    const pulled = modelsFromCatalogResources(entries);

    spyOn(pullKc, 'pullKnowledgeCatalog').mockResolvedValue(pulled);
    // Pull also reads the entry group for the context set's display name and
    // description; this one sets neither.
    spyOn(CatalogClient.prototype, 'getEntryGroup').mockResolvedValue(
        {status: 200, result: {name: 'sales_eg'}});

    const code = await pull();
    expect(code).toBe(0);

    // Push refuses the Spanner deployment's BigQuery table, and pull says so.
    expect(warnSpy.mock.calls.map(c => String(c[0]))).toEqual([
      `Warning: push refuses ${
          path.join('catalog', 'EntryGroups', 'sales_eg', 'sales.yaml')} as ` +
          "pull writes it: [sales] deployment 'sp_prod' targets Spanner " +
          "database 'p/i/db', but the model file binds entity 'bq_uri' to a " +
          'table outside that database. Bind the entity to a table in that ' +
          "database in the model file, or set the deployment's profile to a " +
          'profile that does.',
    ]);

    // The rebuilt file loads and keeps the deployments as declared, the field's
    // expression and the source as written.
    const written = fs.readFileSync(path.join(eg, 'sales.yaml'), 'utf8');
    const loaded = loadModels(written);
    expect(loaded.models).toHaveLength(1);
    const m = loaded.models[0];
    expect(m.deployments).toEqual([
      {name: 'sp_prod', target: spGraph},
      {name: 'bq_prod', target: bqGraph},
    ]);
    const byName = new Map(m.entities.map(e => [e.name, e]));
    expect(byName.get('bq_uri')!.fields[0].expression).toBe('id');
    expect(byName.get('bq_uri')!.authoredSource)
        .toBe('bigquery.googleapis.com/projects/p/datasets/d/tables/items');
    expect(byName.get('bq_uri')!.dataSource).toBe('p.d.items');

    // Each other backend gets its own single-database model and round-trips
    // through generateCatalogResources -> modelsFromCatalogResources ->
    // serializeModel -> loadModels cleanly.
    const otherSystems: Array<{
      name: string;
      target?: string;
      source: string;
      expectedDataSource: string;
    }> = [
      {
        name: 'spanner_sales',
        target: spGraph,
        source: 'spanner.googleapis.com/projects/p/instances/i/databases/db/tables/Orders',
        expectedDataSource: '//spanner.googleapis.com/projects/p/instances/i/databases/db/tables/Orders',
      },
      {
        name: 'biglake_sales',
        target: bqGraph,
        source: 'biglake.googleapis.com/projects/p/catalogs/c/namespaces/n/tables/events',
        expectedDataSource: 'p.c.n.events',
      },
      {
        name: 'alloy_sales',
        target: alloyTarget,
        source: 'alloydb.googleapis.com/projects/p/locations/us-central1/clusters/c/databases/db/schemas/public/tables/users',
        expectedDataSource: '//alloydb.googleapis.com/projects/p/locations/us-central1/clusters/c/databases/db/schemas/public/tables/users',
      },
      {
        name: 'mysql_sales',
        source: 'cloudsql.googleapis.com/projects/acme/locations/us/instances/inst/databases/shop/tables/payments',
        expectedDataSource: '//cloudsql.googleapis.com/projects/acme/locations/us/instances/inst/databases/shop/tables/payments',
      },
    ];

    for (const sys of otherSystems) {
      const sysYaml = `version: "0.3.0.dev0/google"
name: ${sys.name}
${sys.target ? `deployments:\n  - name: prod\n    target: ${sys.target}\n` : ''}entities:
  - name: tbl
    source: ${sys.source}
    primary_key: [id]
    fields: [{ name: id, expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: id }] } }]
`;
      const [authoredSys] = loadModels(sysYaml).models;
      const {entries} = generateCatalogResources(authoredSys, KC_OPTS);
      const [recovered] = modelsFromCatalogResources(entries).models;
      const {yaml: serialized, warnings: serWarnings} = serializeModel(recovered);
      expect(serWarnings).toEqual([]);
      const [reloaded] = loadModels(serialized).models;
      expect(reloaded.deployments).toEqual(
          sys.target ? [{name: 'prod', target: sys.target}] : undefined);
      expect(reloaded.entities[0].authoredSource).toBe(sys.source);
      expect(reloaded.entities[0].dataSource).toBe(sys.expectedDataSource);
    }
  });
});


