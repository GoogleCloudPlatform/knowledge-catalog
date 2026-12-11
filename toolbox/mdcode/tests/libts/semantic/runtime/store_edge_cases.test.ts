// Edge cases for resolveStore and withPrimaryInstance: deployments that name
// profiles, targets push reads differently from a plain URI, and AlloyDB
// listings that page oddly. The AlloyDB listing is mocked.

import {describe, expect, spyOn, test} from 'bun:test';

import {AlloyDbClient} from '../../../../src/libts/gcp/alloydb';
import {ApiContext} from '../../../../src/libts/gcp/context';
import {resolveModelDeployments} from '../../../../src/libts/semantic/deployment_target';
import {SemanticModel} from '../../../../src/libts/semantic/ir';
import {loadModels} from '../../../../src/libts/semantic/loader';
import {undeclaredProfileError} from '../../../../src/libts/semantic/resolve_profiles';
import {AlloyDbDatabase, resolveStore, withPrimaryInstance} from '../../../../src/libts/semantic/runtime/store';
import {pinOssie03} from '../../ossie03';

pinOssie03('0');

// The store `model` runs against under `profile`, read with no declared
// profile.
const storeOf = (model: SemanticModel, profile?: string) =>
    resolveStore(model, [], profile);

const DB = 'spanner.googleapis.com/projects/p/instances/i/databases/d';
const SPANNER_GRAPH = `${DB}/graphs/g`;
const CLUSTER =
    'alloydb.googleapis.com/projects/p/locations/us-central1/clusters/c';

function model(body: string): SemanticModel {
  return loadModels(
             `version: "0.2.0.dev0/google"\nsemantic_model:\n  - name: m\n${
                 body}`,
             {bindingOptional: true})
      .models[0];
}

function deployed(entries: string, source = `${DB}/tables/Customer`):
    SemanticModel {
  return model(
      `    deployments:\n${entries}` +
      `    entities:\n` +
      `      - name: Customer\n` +
      `        primary_key: [id]\n` +
      `        source: ${source}\n` +
      `        fields:\n` +
      `          - {name: id, datatype: Integer, expression: id}\n`);
}


describe('deployments and the profiles they name', () => {
  // `profile: default` names the model file's own bindings, so resolveStore
  // uses it for `default`.
  test('a deployment naming default is the model file\'s', () => {
    const m = deployed(
        `      - {name: prod, target: "${SPANNER_GRAPH}", profile: default}\n`);
    expect('error' in storeOf(m, 'default')).toBe(false);
  });

  // A deployment whose profile no profile file declares would be used by no
  // profile. Push refuses the deployment, and so does the runtime.
  test('a deployment naming an undeclared profile is refused', () => {
    const m = deployed(
        `      - {name: prod, target: "${SPANNER_GRAPH}", profile: prdo}\n`);
    expect(undeclaredProfileError('m.yaml', m, ['prod']))
        .toBe(
            "[m.yaml] model 'm': deployment 'prod' names unknown binding " +
            "profile 'prdo'; defined profiles: prod.");
    expect(undeclaredProfileError('m.yaml', m, ['prdo'])).toBeUndefined();
  });

  // The ambiguity message says whose deployments they are.
  test('the ambiguity message names whose deployments they are', () => {
    const m = deployed(
        `      - {name: a, target: "${SPANNER_GRAPH}"}\n` +
        `      - {name: b, target: "${DB}2/graphs/g"}\n`);
    const store = storeOf(m, 'default');
    expect('error' in store && store.error)
        .toContain("in 'deployments' for profile 'default' (a, b)");
  });
});


describe('targets', () => {
  // Push checks the target of every deployment a model declares, so a target
  // in no accepted form fails the store under every profile.
  test('a target in no accepted form for another profile fails the store',
       () => {
         const typo = `${DB}/propertyGraph/typo`;
         const m = deployed(
             `      - {name: dev, target: "${SPANNER_GRAPH}"}\n` +
             `      - {name: prod, target: "${typo}", profile: prod}\n`);
         expect(storeOf(m, 'default')).toEqual({
           error: expect.stringContaining(`deployment 'prod' targets '${typo}'`),
           named: true,
           rejected: true,
         });
       });

  // The instance-based AlloyDB URI in a `deployments:` list. resolveStore
  // refuses it as resolveModelDeployments does.
  test('an instance-based AlloyDB URI in a list: resolveStore and resolveModelDeployments both reject it',
       () => {
         const m = deployed(
             `      - {name: old, target: "${CLUSTER}/instances/i/databases/d"}\n`,
             `${CLUSTER}/databases/d/schemas/public/tables/customer`);
         const resolved = resolveModelDeployments(m);
         if (!('error' in resolved)) throw new Error('expected an error');
         expect(storeOf(m))
             .toEqual({error: resolved.error, named: true, rejected: true});
       });

  // An empty deployments list names no target.
  test('an empty deployments list reads no target', () => {
    const m: SemanticModel = {
      ...deployed(`      - {name: x, target: "${SPANNER_GRAPH}"}\n`),
      deployments: [],
    };
    const store = storeOf(m);
    expect('error' in store && store.error)
        .toContain('declares no deployment target');
  });
});


describe('the AlloyDB instance listing', () => {
  const CTX = new ApiContext('test-project', 'us', 'test-token');
  const store: AlloyDbDatabase = {
    kind: 'alloydb',
    name: 'projects/p/locations/us-central1/clusters/c/databases/d',
    project: 'p',
    location: 'us-central1',
    cluster: 'c',
    database: 'd',
  };

  test('page tokens that cycle through two values stop', async () => {
    const client = new AlloyDbClient(CTX);
    let calls = 0;
    spyOn(client as any, '_get').mockImplementation(async () => {
      calls++;
      return {
        status: 200,
        result: {instances: [], ...(calls < 10 ? {nextPageToken: calls % 2 ? 'A' : 'B'} : {})},
      };
    });
    const found = await withPrimaryInstance(store, client);
    expect('error' in found && found.error).toContain("page token 'A' twice");
    expect(calls).toBe(3);
  });

  test('a primary with no name is reported as missing', async () => {
    const client = new AlloyDbClient(CTX);
    spyOn(client, 'listInstances').mockResolvedValue({
      status: 200,
      result: [{instanceType: 'PRIMARY', state: 'READY'}],
    });
    const found = await withPrimaryInstance(store, client);
    expect('error' in found && found.error).toContain('has no primary instance');
  });

  test('a listing page that is not a list fails, naming the cluster', async () => {
    const client = new AlloyDbClient(CTX);
    spyOn(client as any, '_get').mockResolvedValue({
      status: 200,
      result: {instances: {name: 'x'}},
    });
    const found = await withPrimaryInstance(store, client);
    expect('error' in found && found.error)
        .toContain("Could not list the instances of AlloyDB cluster 'projects/p/locations/us-central1/clusters/c'");
  });

  test('a token that cannot be read fails, naming the cluster', async () => {
    const ctx = new ApiContext('test-project', 'us', 'test-token');
    Object.defineProperty(ctx, 'token', {
      get() {
        throw new Error('gcloud is not installed');
      },
    });
    const found = await withPrimaryInstance(store, new AlloyDbClient(ctx));
    expect('error' in found && found.error)
        .toContain('gcloud is not installed');
  });
});
