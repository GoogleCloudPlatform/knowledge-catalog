// Tests the semantic-model half's sync state (src/libts/semantic/sync_state.ts)
// through `kcmd pull` and `kcmd push`: pull keeps unpushed local edits and
// saves the catalog's copy of a file both sides changed, push refuses to
// overwrite what the catalog changed since the last sync, and a workspace with
// no record behaves as before the record existed.

import {afterEach, beforeAll, beforeEach, describe, expect, Mock, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {ApiContext} from '../../src/libts/gcp/context';
import {CatalogClient, Entry} from '../../src/libts/gcp/dataplex';
import * as kc from '../../src/libts/semantic/deploy_knowledge_catalog';
import {SemanticModel} from '../../src/libts/semantic/ir';
import * as osi from '../../src/libts/semantic/osi_converter';
import * as pullKc from '../../src/libts/semantic/pull_kc';
import {catalogForm} from '../../src/libts/semantic/pull_update';
import {loadSqlEngine} from '../../src/libts/semantic/sql_parser';
import {remoteModelDigest} from '../../src/libts/semantic/sync_state';
import {readSyncStateDocument} from '../../src/libts/sync_state';
import {pull, push} from '../../src/tool/commands';
import {passCatalogPreflight, passGraphChecks, passSourceCheck} from '../libts/mocks';

const CTX = new ApiContext('test-project', 'us', 'test-token');
const GROUP = 'projects/test-project/locations/us/entryGroups/commerce_eg';
const MODEL_ENTRY_TYPE = 'projects/dataplex-types/locations/global/entryTypes/semantic-model';
const ENTITY_ENTRY_TYPE = 'projects/dataplex-types/locations/global/entryTypes/semantic-entity';
const CUSTOMER_TABLE =
    'bigquery.googleapis.com/projects/test-project/datasets/d/tables/customer';
const SCOPE = {project: 'test-project', location: 'us', entryGroup: 'commerce_eg'};

// A model file and its profile prod, which binds Customer to a table.
const MODEL_YAML = `version: "0.2.0.dev0/google"
semantic_model:
  - name: commerce
    entities:
      - name: Customer
        primary_key: [key]
        fields:
          - { name: key, label: Customer ID }
`;
const PROD_PROFILE = `name: prod
entities:
  - name: Customer
    source: ${CUSTOMER_TABLE}
    primary_key: [cust_key]
    fields: [{ name: key, expression: cust_key }]
`;

// The model as pull reads it back after a push of `modelYaml` and profile
// prod: what the catalog gives.
function pulledForm(modelYaml: string): SemanticModel {
  const form = catalogForm(
      {name: 'commerce', text: modelYaml, path: 'commerce.yaml'} as any,
      () => [{name: 'prod', text: PROD_PROFILE, fileName: 'commerce.profile.prod.yaml'}],
      SCOPE);
  if ('error' in form) throw new Error(form.error);
  return form.model;
}

// The catalog's model, and the model after another author described Customer.
let MODEL: SemanticModel;
let CHANGED: SemanticModel;
beforeAll(async () => {
  await loadSqlEngine();
  MODEL = pulledForm(MODEL_YAML);
  CHANGED = pulledForm(MODEL_YAML.replace(
      '      - name: Customer\n', '      - name: Customer\n        description: A buyer.\n'));
});

let dir = '';
let cwd = '';

const groupDir = () => path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
const modelFile = () => path.join(groupDir(), 'commerce.yaml');
const conflictCopy = () => path.join(
    dir, '.kcmd', 'conflicts', 'semantic-model', 'catalog', 'EntryGroups',
    'commerce_eg', 'commerce.remote.yaml');
const digestOf = (model: SemanticModel) => remoteModelDigest({model}, SCOPE);
const record = () =>
    readSyncStateDocument(dir, GROUP)?.['semanticModel'] as any;

// The files pull writes for `model`, by name.
function filesOf(model: SemanticModel): Record<string, string> {
  return Object.fromEntries(osi.serializeModelFiles(model, {logical: true})
                                .files.map(f => [f.fileName, f.content]));
}

// A workspace holding what pull writes for `model`.
function writeWorkspace(model = MODEL): void {
  fs.writeFileSync(
      path.join(dir, 'catalog.yaml'),
      'scope: semantic-model.test-project.us.commerce_eg\n');
  fs.mkdirSync(groupDir(), {recursive: true});
  for (const [name, content] of Object.entries(filesOf(model))) {
    fs.writeFileSync(path.join(groupDir(), name), content);
  }
}

// The listing of the model's two entries, each updated at `time`.
function listing(time: string, entityTime = time): Entry[] {
  return [
    {name: `${GROUP}/entries/commerce`, entryType: MODEL_ENTRY_TYPE, updateTime: time},
    {name: `${GROUP}/entries/commerce/entities/Customer`, entryType: ENTITY_ENTRY_TYPE,
     updateTime: entityTime},
  ] as Entry[];
}

// Pull reads `model`, listed with `listed`.
function catalogHolds(model: SemanticModel, listed?: Entry[]): Mock<any> {
  return spyOn(pullKc, 'pullKnowledgeCatalog').mockResolvedValue({
    models: [model], warnings: [], ...(listed ? {listed} : {}),
  });
}

// The preflight lists `existing` and passes; the catalog write succeeds.
function preflightLists(existing: Entry[]): Mock<any> {
  spyOn(kc, 'preflightKnowledgeCatalog').mockResolvedValue({
    prepared: {emitted: [], existing, warnings: [], plan: []},
  });
  spyOn(kc, 'planKnowledgeCatalog').mockResolvedValue({
    success: true, created: 0, updated: 0, unchangedEntries: 0, deleted: 0,
    linked: 0, unchangedLinks: 0, unlinked: 0, warnings: [], plan: [],
  });
  return spyOn(kc, 'applyKnowledgeCatalog').mockResolvedValue({
    success: true, created: 0, updated: 1, unchangedEntries: 0, deleted: 0,
    linked: 0, unchangedLinks: 0, unlinked: 0, warnings: [], plan: [],
  });
}

// The listing push reads after its writes.
function listsAfterPush(entries: Entry[]): void {
  spyOn(CatalogClient.prototype, 'listEntries')
      .mockImplementation(async function*() {
        yield* entries;
      } as any);
}

const errors = (spy: Mock<any>) => spy.mock.calls.map(c => c.join(' ')).join('\n');

// Restores every stub and installs the ones every case starts with: no
// network, quiet output, and a catalog preflight, graph and source check
// that pass.
function baseMocks(): void {
  mock.restore();
  spyOn(ApiContext, 'default').mockReturnValue(CTX);
  spyOn(console, 'log').mockImplementation(() => {});
  spyOn(console, 'warn').mockImplementation(() => {});
  spyOn(console, 'error').mockImplementation(() => {});
  spyOn(globalThis, 'fetch').mockImplementation((async () => {
    throw new Error('a test made a network call');
  }) as any);
  passCatalogPreflight();
  passGraphChecks();
  passSourceCheck();
}

beforeEach(() => {
  cwd = process.cwd();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-semantic-sync-'));
  process.chdir(dir);
  baseMocks();
});

afterEach(() => {
  process.chdir(cwd);
  if (dir) fs.rmSync(dir, {recursive: true, force: true});
  dir = '';
  mock.restore();
});

describe('semantic pull with a sync record', () => {
  test('the first pull records the catalog and each file it writes', async () => {
    writeWorkspace();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);
    const r = record();
    expect(r.model).toBe('commerce');
    expect(r.remoteDigest).toBe(digestOf(MODEL));
    expect(Object.keys(r.entries)).toHaveLength(2);
    expect(Object.keys(r.files).sort()).toEqual([
      'catalog/EntryGroups/commerce_eg/commerce.profile.prod.yaml',
      'catalog/EntryGroups/commerce_eg/commerce.yaml',
    ]);
    // The OKF half's section is not created by the semantic half.
    expect('entries' in readSyncStateDocument(dir, GROUP)!).toBe(false);
  });

  test('keeps an unpushed local edit when the catalog did not change', async () => {
    writeWorkspace();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);
    const edited = `${fs.readFileSync(modelFile(), 'utf8')}# local note\n`;
    fs.writeFileSync(modelFile(), edited);

    expect(await pull()).toBe(0);
    expect(fs.readFileSync(modelFile(), 'utf8')).toBe(edited);
    expect(fs.existsSync(conflictCopy())).toBe(false);
  });

  test('updates a file the workspace did not change when the catalog changed', async () => {
    writeWorkspace();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);

    baseMocks();
    catalogHolds(CHANGED, listing('t2'));
    expect(await pull()).toBe(0);
    expect(fs.readFileSync(modelFile(), 'utf8')).toBe(filesOf(CHANGED)['commerce.yaml']);
    expect(record().remoteDigest).toBe(digestOf(CHANGED));
  });

  test('keeps a file both sides changed, saves the catalog copy, and recovers', async () => {
    writeWorkspace();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);
    const before = record();
    const edited = fs.readFileSync(modelFile(), 'utf8')
                       .replace('- name: Customer\n', '- name: Customer\n        description: Mine.\n');
    fs.writeFileSync(modelFile(), edited);

    baseMocks();
    catalogHolds(CHANGED, listing('t2'));
    const error = spyOn(console, 'error').mockImplementation(() => {});
    expect(await pull()).toBe(1);
    expect(fs.readFileSync(modelFile(), 'utf8')).toBe(edited);
    expect(fs.readFileSync(conflictCopy(), 'utf8')).toContain('A buyer.');
    expect(errors(error)).toContain('changed both locally and in Knowledge Catalog');
    expect(errors(error)).toContain('.kcmd/conflicts/semantic-model/');
    // The record still describes the catalog before the pull, so the conflict
    // is reported again until it is resolved.
    expect(record().remoteDigest).toBe(before.remoteDigest);
    expect(await pull()).toBe(1);

    // Removing the conflicted file takes the catalog's version.
    fs.rmSync(modelFile());
    expect(await pull()).toBe(0);
    expect(fs.readFileSync(modelFile(), 'utf8')).toBe(filesOf(CHANGED)['commerce.yaml']);
    expect(fs.existsSync(conflictCopy())).toBe(false);
    expect(record().remoteDigest).toBe(digestOf(CHANGED));
  });

  test('a file both sides changed the same way is not a conflict', async () => {
    writeWorkspace();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);
    fs.writeFileSync(modelFile(), filesOf(CHANGED)['commerce.yaml']);

    baseMocks();
    catalogHolds(CHANGED, listing('t2'));
    expect(await pull()).toBe(0);
    expect(fs.existsSync(conflictCopy())).toBe(false);
  });

  test('a dry run reports a conflict and writes nothing', async () => {
    writeWorkspace();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);
    const before = fs.readFileSync(path.join(dir, '.kcmd', 'sync-state.json'), 'utf8');
    const edited = fs.readFileSync(modelFile(), 'utf8')
                       .replace('- name: Customer\n', '- name: Customer\n        description: Mine.\n');
    fs.writeFileSync(modelFile(), edited);

    baseMocks();
    catalogHolds(CHANGED, listing('t2'));
    const error = spyOn(console, 'error').mockImplementation(() => {});
    expect(await pull({dryRun: true})).toBe(1);
    expect(errors(error)).toContain('Dry run');
    expect(fs.readFileSync(modelFile(), 'utf8')).toBe(edited);
    expect(fs.existsSync(conflictCopy())).toBe(false);
    expect(fs.readFileSync(path.join(dir, '.kcmd', 'sync-state.json'), 'utf8')).toBe(before);
  });

  test('an entry update with no content change is not a catalog change', async () => {
    writeWorkspace();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);
    const edited = `${fs.readFileSync(modelFile(), 'utf8')}# local note\n`;
    fs.writeFileSync(modelFile(), edited);

    baseMocks();
    catalogHolds(MODEL, listing('t2'));
    expect(await pull()).toBe(0);
    expect(fs.readFileSync(modelFile(), 'utf8')).toBe(edited);
  });
});

describe('semantic pull without a sync record', () => {
  test('updates a differing local file as before, and starts the record', async () => {
    writeWorkspace();
    const edited = fs.readFileSync(modelFile(), 'utf8')
                       .replace('- name: Customer\n', '- name: Customer\n        description: Mine.\n');
    fs.writeFileSync(modelFile(), edited);
    catalogHolds(CHANGED, listing('t1'));
    expect(await pull()).toBe(0);
    expect(fs.readFileSync(modelFile(), 'utf8')).toContain('A buyer.');
    expect(fs.existsSync(conflictCopy())).toBe(false);
    expect(record().remoteDigest).toBe(digestOf(CHANGED));
  });
});

describe('semantic push with a sync record', () => {
  // Pulls MODEL, listed at t1, to start the record.
  async function pulledAtT1(): Promise<void> {
    writeWorkspace();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);
    baseMocks();
  }

  test('publishes when no model entry moved, without reading the model', async () => {
    await pulledAtT1();
    const apply = preflightLists(listing('t1'));
    const read = spyOn(pullKc, 'pullKnowledgeCatalog');
    listsAfterPush(listing('t3'));
    expect(await push({})).toBe(0);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    // The record now holds what push left.
    expect(Object.values(record().entries)).toEqual(['t3', 't3']);
  });

  test('a model that pull read records the digest push records for it', async () => {
    await pulledAtT1();
    const pulledDigest = record().remoteDigest;
    preflightLists(listing('t1'));
    listsAfterPush(listing('t3'));
    expect(await push({})).toBe(0);
    expect(record().remoteDigest).toBe(pulledDigest);
  });

  test('refuses when the catalog changed since the last sync, and writes nothing', async () => {
    await pulledAtT1();
    const apply = preflightLists(listing('t1', 't2'));
    catalogHolds(CHANGED);
    const error = spyOn(console, 'error').mockImplementation(() => {});
    expect(await push({})).toBe(1);
    expect(apply).not.toHaveBeenCalled();
    expect(errors(error)).toContain('Refusing to push');
    expect(errors(error)).toContain('commerce/entities/Customer: changed in Knowledge Catalog');
    expect(errors(error)).toContain('kcmd pull');
  });

  test('a dry run refuses the same way', async () => {
    await pulledAtT1();
    preflightLists(listing('t1', 't2'));
    catalogHolds(CHANGED);
    const plan = spyOn(kc, 'planKnowledgeCatalog');
    const error = spyOn(console, 'error').mockImplementation(() => {});
    expect(await push({validateOnly: true})).toBe(1);
    expect(plan).not.toHaveBeenCalled();
    expect(errors(error)).toContain('Dry run');
  });

  test('publishes when an entry moved but the model reads the same', async () => {
    await pulledAtT1();
    const apply = preflightLists(listing('t1', 't2'));
    catalogHolds(MODEL);
    listsAfterPush(listing('t3'));
    expect(await push({})).toBe(0);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  test('refuses when the model was removed from the catalog', async () => {
    await pulledAtT1();
    const apply = preflightLists([]);
    spyOn(pullKc, 'pullKnowledgeCatalog').mockResolvedValue({models: [], warnings: []});
    const error = spyOn(console, 'error').mockImplementation(() => {});
    expect(await push({})).toBe(1);
    expect(apply).not.toHaveBeenCalled();
    expect(errors(error)).toContain('removed from Knowledge Catalog');
  });

  test('a catalog read that fails stops the push with a way out', async () => {
    await pulledAtT1();
    const apply = preflightLists(listing('t1', 't2'));
    spyOn(pullKc, 'pullKnowledgeCatalog').mockRejectedValue(new Error('boom'));
    const error = spyOn(console, 'error').mockImplementation(() => {});
    expect(await push({})).toBe(1);
    expect(apply).not.toHaveBeenCalled();
    expect(errors(error)).toContain('boom');
    expect(errors(error)).toContain("remove the 'semanticModel' section");
  });

  test('a push whose listing fails afterwards clears the record', async () => {
    await pulledAtT1();
    preflightLists(listing('t1'));
    spyOn(CatalogClient.prototype, 'listEntries').mockImplementation(async function*() {
      throw new Error('listing failed');
    } as any);
    expect(await push({})).toBe(0);
    expect(record()).toBeUndefined();
  });

  test('a push that fails to write clears the record', async () => {
    await pulledAtT1();
    preflightLists(listing('t1'));
    spyOn(kc, 'applyKnowledgeCatalog').mockResolvedValue({
      success: false, details: 'write failed', created: 0, updated: 0,
      unchangedEntries: 0, deleted: 0, linked: 0, unchangedLinks: 0,
      unlinked: 0, warnings: [], plan: [],
    });
    expect(await push({})).toBe(1);
    expect(record()).toBeUndefined();
  });
});

describe('semantic push without a sync record', () => {
  test('publishes as before and starts the record', async () => {
    writeWorkspace();
    const apply = preflightLists(listing('t1', 't2'));
    const read = spyOn(pullKc, 'pullKnowledgeCatalog');
    listsAfterPush(listing('t3'));
    expect(await push({})).toBe(0);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    expect(record().model).toBe('commerce');
  });
});
