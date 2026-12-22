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
import {OverviewSidecar} from '../../src/libts/layouts/semantic-model';
import {SemanticModel} from '../../src/libts/semantic/ir';
import {modelsFromCatalogResources} from '../../src/libts/semantic/kc_converter';
import {generateCatalogResources} from '../../src/libts/semantic/knowledge_catalog';
import * as osi from '../../src/libts/semantic/osi_converter';
import * as pullKc from '../../src/libts/semantic/pull_kc';
import {catalogForm} from '../../src/libts/semantic/pull_update';
import {loadSqlEngine} from '../../src/libts/semantic/sql_parser';
import {catalogFileDigests} from '../../src/libts/semantic/sync_state';
import {readSyncStateDocument} from '../../src/libts/sync_state';
import {pull, push} from '../../src/tool/commands';
import {passCatalogPreflight, passGraphChecks, passSourceCheck} from '../libts/mocks';
import {pinOssie03, withOssie03, withOssie03KcMetadata} from '../libts/ossie03';

pinOssie03('0');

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
function pulledForm(modelYaml: string, profile = PROD_PROFILE): SemanticModel {
  const form = catalogForm(
      {name: 'commerce', text: modelYaml, path: 'commerce.yaml'} as any,
      () => profile ?
          [{name: 'prod', text: profile, fileName: 'commerce.profile.prod.yaml'}] :
          [],
      SCOPE);
  if ('error' in form) throw new Error(form.error);
  return form.model;
}

// The catalog's model; the model after another author described Customer
// (only the model file changes); and after another author rebound Customer's
// key in profile prod (only the profile file changes).
let MODEL: SemanticModel;
let CHANGED: SemanticModel;
let REBOUND: SemanticModel;
// MODEL after another author removed profile prod.
let UNPROFILED: SemanticModel;
beforeAll(async () => {
  await loadSqlEngine();
  MODEL = pulledForm(MODEL_YAML);
  CHANGED = pulledForm(MODEL_YAML.replace(
      '      - name: Customer\n', '      - name: Customer\n        description: A buyer.\n'));
  REBOUND = pulledForm(MODEL_YAML, PROD_PROFILE.replaceAll('cust_key', 'cust_id'));
  UNPROFILED = pulledForm(MODEL_YAML, '');
});

let dir = '';
let cwd = '';

const groupDir = () => path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
const modelFile = () => path.join(groupDir(), 'commerce.yaml');
const profileFile = () => path.join(groupDir(), 'commerce.profile.prod.yaml');
const conflictCopy = (name = 'commerce') => path.join(
    dir, '.kcmd', 'conflicts', 'semantic-model', 'catalog', 'EntryGroups',
    'commerce_eg', `${name}.remote.yaml`);
const MODEL_PATH = 'catalog/EntryGroups/commerce_eg/commerce.yaml';
const PROFILE_PATH = 'catalog/EntryGroups/commerce_eg/commerce.profile.prod.yaml';
// The digest the record keeps for the catalog's model file of `model`.
const digestOf = (model: SemanticModel, name = 'commerce.yaml') =>
    catalogFileDigests({model}, SCOPE).get(name);
// Adds a description to Customer in a model file's text.
const describedLocally = (text: string) =>
    text.replace('- name: Customer\n', '- name: Customer\n        description: Mine.\n');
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
function catalogHolds(
    model: SemanticModel, listed?: Entry[],
    overviews?: Map<string, OverviewSidecar>): Mock<any> {
  return spyOn(pullKc, 'pullKnowledgeCatalog').mockResolvedValue({
    models: [model], warnings: [], ...(listed ? {listed} : {}),
    ...(overviews ? {overviews} : {}),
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
    expect(r.files[MODEL_PATH].remoteDigest).toBe(digestOf(MODEL));
    expect(r.files[PROFILE_PATH].remoteDigest)
        .toBe(digestOf(MODEL, 'commerce.profile.prod.yaml'));
    expect(Object.keys(r.entries)).toHaveLength(2);
    expect(Object.keys(r.files).sort()).toEqual([PROFILE_PATH, MODEL_PATH]);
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
    expect(record().files[MODEL_PATH].remoteDigest).toBe(digestOf(CHANGED));
  });

  test('a local edit to one file and a catalog change to another is not a conflict', async () => {
    writeWorkspace();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);
    const profile = `${fs.readFileSync(profileFile(), 'utf8')}# local note\n`;
    fs.writeFileSync(profileFile(), profile);

    baseMocks();
    catalogHolds(CHANGED, listing('t2'));
    expect(await pull()).toBe(0);
    expect(fs.readFileSync(profileFile(), 'utf8')).toBe(profile);
    expect(fs.readFileSync(modelFile(), 'utf8')).toBe(filesOf(CHANGED)['commerce.yaml']);
    expect(fs.existsSync(conflictCopy('commerce.profile.prod'))).toBe(false);
  });

  test('keeps a file both sides changed and saves the catalog copy until it is resolved', async () => {
    writeWorkspace();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);
    const before = record();
    const edited = describedLocally(fs.readFileSync(modelFile(), 'utf8'));
    fs.writeFileSync(modelFile(), edited);

    baseMocks();
    catalogHolds(CHANGED, listing('t2'));
    const error = spyOn(console, 'error').mockImplementation(() => {});
    expect(await pull()).toBe(1);
    expect(fs.readFileSync(modelFile(), 'utf8')).toBe(edited);
    expect(fs.readFileSync(conflictCopy(), 'utf8')).toContain('A buyer.');
    expect(errors(error)).toContain('changed both locally and in Knowledge Catalog');
    expect(errors(error)).toContain('.kcmd/conflicts/semantic-model/');
    // The file's catalog side still describes the catalog before the pull,
    // so the conflict is reported again until it is resolved.
    expect(record().files[MODEL_PATH].remoteDigest)
        .toBe(before.files[MODEL_PATH].remoteDigest);
    expect(record().files[MODEL_PATH].conflict).toBe(true);
    expect(await pull()).toBe(1);
    // Deleting only the local file is not a resolution: the catalog changed it.
    fs.rmSync(modelFile());
    expect(await pull()).toBe(1);
    expect(fs.existsSync(modelFile())).toBe(false);
  });

  test('deleting the catalog copy after merging resolves the conflict, and push publishes', async () => {
    writeWorkspace();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);
    fs.writeFileSync(modelFile(), describedLocally(fs.readFileSync(modelFile(), 'utf8')));
    baseMocks();
    catalogHolds(CHANGED, listing('t2'));
    expect(await pull()).toBe(1);

    const merged = `${fs.readFileSync(modelFile(), 'utf8')}# merged\n`;
    fs.writeFileSync(modelFile(), merged);
    fs.rmSync(conflictCopy());
    expect(await pull()).toBe(0);
    expect(fs.readFileSync(modelFile(), 'utf8')).toBe(merged);
    expect(record().files[MODEL_PATH].conflict).toBeUndefined();
    expect(record().files[MODEL_PATH].remoteDigest).toBe(digestOf(CHANGED));

    baseMocks();
    const apply = preflightLists(listing('t2'));
    listsAfterPush(listing('t3'));
    expect(await push({})).toBe(0);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  test('deleting the file and its catalog copy takes the catalog version', async () => {
    writeWorkspace();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);
    fs.writeFileSync(modelFile(), describedLocally(fs.readFileSync(modelFile(), 'utf8')));
    baseMocks();
    catalogHolds(CHANGED, listing('t2'));
    expect(await pull()).toBe(1);

    fs.rmSync(modelFile());
    fs.rmSync(conflictCopy());
    expect(await pull()).toBe(0);
    expect(fs.readFileSync(modelFile(), 'utf8')).toBe(filesOf(CHANGED)['commerce.yaml']);
    expect(record().files[MODEL_PATH].remoteDigest).toBe(digestOf(CHANGED));
  });

  test('a file deleted locally stays deleted while the catalog did not change it', async () => {
    writeWorkspace();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);
    fs.rmSync(profileFile());

    expect(await pull()).toBe(0);
    expect(fs.existsSync(profileFile())).toBe(false);
    baseMocks();
    catalogHolds(CHANGED, listing('t2'));
    expect(await pull()).toBe(0);
    expect(fs.existsSync(profileFile())).toBe(false);
  });

  test('a file deleted locally that the catalog changed is a conflict', async () => {
    writeWorkspace();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);
    fs.rmSync(profileFile());

    baseMocks();
    catalogHolds(REBOUND, listing('t2'));
    const error = spyOn(console, 'error').mockImplementation(() => {});
    expect(await pull()).toBe(1);
    expect(fs.existsSync(profileFile())).toBe(false);
    expect(errors(error)).toContain('(deleted locally)');
    expect(fs.readFileSync(conflictCopy('commerce.profile.prod'), 'utf8')).toContain('cust_id');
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
    const edited = describedLocally(fs.readFileSync(modelFile(), 'utf8'));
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

  test('a file pull could not write keeps its record, so push still refuses', async () => {
    writeWorkspace();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);
    // A link puts the profile file outside the entry group directory, where
    // pull writes nothing.
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-outside-'));
    try {
      const target = path.join(outside, 'prod.yaml');
      fs.copyFileSync(profileFile(), target);
      fs.rmSync(profileFile());
      fs.symlinkSync(target, profileFile());
      const before = record().files[PROFILE_PATH];

      baseMocks();
      catalogHolds(REBOUND, listing('t2'));
      await pull();
      expect(fs.readFileSync(target, 'utf8')).not.toContain('cust_id');
      expect(record().files[PROFILE_PATH]).toEqual(before);

      baseMocks();
      const apply = preflightLists(listing('t2'));
      catalogHolds(REBOUND);
      spyOn(console, 'error').mockImplementation(() => {});
      expect(await push({})).toBe(1);
      expect(apply).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(outside, {recursive: true, force: true});
    }
  });
});

describe('semantic pull of a file the catalog deleted', () => {
  const OVERVIEW = new Map([['commerce', {content: '# Commerce'}]]);
  const sidecarFile = () => path.join(groupDir(), 'commerce.overview.md');
  const noteFile = () => conflictCopy('commerce.profile.prod');

  test('an unchanged profile file is deleted, and push does not re-create it', async () => {
    writeWorkspace();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);

    baseMocks();
    catalogHolds(UNPROFILED, listing('t2'));
    expect(await pull()).toBe(0);
    expect(fs.existsSync(profileFile())).toBe(false);
    expect(record().files[PROFILE_PATH]).toBeUndefined();

    baseMocks();
    const apply = preflightLists(listing('t2'));
    listsAfterPush(listing('t3'));
    expect(await push({})).toBe(0);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(profileFile())).toBe(false);
  });

  test('a changed profile file is a conflict, push refuses, and keeping it resolves', async () => {
    writeWorkspace();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);
    const edited = `${fs.readFileSync(profileFile(), 'utf8')}# local note\n`;
    fs.writeFileSync(profileFile(), edited);

    baseMocks();
    catalogHolds(UNPROFILED, listing('t2'));
    const error = spyOn(console, 'error').mockImplementation(() => {});
    expect(await pull()).toBe(1);
    expect(fs.readFileSync(profileFile(), 'utf8')).toBe(edited);
    expect(errors(error)).toContain('(deleted in Knowledge Catalog)');
    expect(fs.readFileSync(noteFile(), 'utf8')).toContain('was deleted in Knowledge Catalog');
    expect(record().files[PROFILE_PATH].remoteDeleted).toBe(true);

    baseMocks();
    let apply = preflightLists(listing('t2'));
    catalogHolds(UNPROFILED);
    spyOn(console, 'error').mockImplementation(() => {});
    expect(await push({})).toBe(1);
    expect(apply).not.toHaveBeenCalled();

    // Keeping the file on purpose: delete the note and pull.
    fs.rmSync(noteFile());
    baseMocks();
    catalogHolds(UNPROFILED, listing('t2'));
    expect(await pull()).toBe(0);
    expect(fs.readFileSync(profileFile(), 'utf8')).toBe(edited);
    expect(record().files[PROFILE_PATH].remoteDigest).toBeUndefined();

    baseMocks();
    apply = preflightLists(listing('t2'));
    listsAfterPush(listing('t3'));
    expect(await push({})).toBe(0);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  test('deleting the changed file accepts the deletion and drops its note', async () => {
    writeWorkspace();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);
    fs.appendFileSync(profileFile(), '# local note\n');
    baseMocks();
    catalogHolds(UNPROFILED, listing('t2'));
    expect(await pull()).toBe(1);

    fs.rmSync(profileFile());
    expect(await pull()).toBe(0);
    expect(record().files[PROFILE_PATH]).toBeUndefined();
    expect(fs.existsSync(noteFile())).toBe(false);
  });

  test('an unchanged overview sidecar is deleted', async () => {
    writeWorkspace();
    fs.writeFileSync(sidecarFile(), '# Commerce\n');
    catalogHolds(MODEL, listing('t1'), OVERVIEW);
    expect(await pull()).toBe(0);
    expect(record().files['catalog/EntryGroups/commerce_eg/commerce.overview.md'].remoteDigest)
        .toBeDefined();

    baseMocks();
    catalogHolds(MODEL, listing('t2'));
    expect(await pull()).toBe(0);
    expect(fs.existsSync(sidecarFile())).toBe(false);
  });

  test('a push to finish keeps a changed file the catalog deleted', async () => {
    writeWorkspace();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);
    const edited = `${fs.readFileSync(profileFile(), 'utf8')}# local note\n`;
    fs.writeFileSync(profileFile(), edited);
    baseMocks();
    preflightLists(listing('t1'));
    spyOn(kc, 'applyKnowledgeCatalog').mockResolvedValue({
      success: false, details: 'write failed', created: 0, updated: 0,
      unchangedEntries: 0, deleted: 0, linked: 0, unchangedLinks: 0,
      unlinked: 0, warnings: [], plan: [],
    });
    expect(await push({})).toBe(1);

    baseMocks();
    catalogHolds(UNPROFILED, listing('t2'));
    expect(await pull()).toBe(0);
    expect(fs.readFileSync(profileFile(), 'utf8')).toBe(edited);
  });

  test('a file the catalog never held is left to pull as before', async () => {
    writeWorkspace(UNPROFILED);
    catalogHolds(UNPROFILED, listing('t1'));
    expect(await pull()).toBe(0);
    fs.writeFileSync(profileFile(), PROD_PROFILE);

    const warn = spyOn(console, 'warn').mockClear();
    expect(await pull()).toBe(0);
    expect(fs.existsSync(profileFile())).toBe(true);
    expect(errors(warn)).toContain('is not in the catalog');
  });

  test('--force-remove still deletes every local file the catalog lacks', async () => {
    writeWorkspace();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);
    fs.appendFileSync(profileFile(), '# local note\n');

    baseMocks();
    catalogHolds(UNPROFILED, listing('t2'));
    expect(await pull({forceRemove: true})).toBe(0);
    expect(fs.existsSync(profileFile())).toBe(false);
  });
});

describe('semantic pull without a sync record', () => {
  test('updates a differing local file as before, and starts the record', async () => {
    writeWorkspace();
    fs.writeFileSync(modelFile(), describedLocally(fs.readFileSync(modelFile(), 'utf8')));
    catalogHolds(CHANGED, listing('t1'));
    expect(await pull()).toBe(0);
    expect(fs.readFileSync(modelFile(), 'utf8')).toContain('A buyer.');
    expect(fs.existsSync(conflictCopy())).toBe(false);
    expect(record().files[MODEL_PATH].remoteDigest).toBe(digestOf(CHANGED));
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

  test('a model that pull read records the digests push records for it', async () => {
    await pulledAtT1();
    const pulled = record().files;
    preflightLists(listing('t1'));
    listsAfterPush(listing('t3'));
    expect(await push({})).toBe(0);
    expect(record().files).toEqual(pulled);
  });

  test('refuses when the catalog changed since the last sync, and writes nothing', async () => {
    await pulledAtT1();
    const apply = preflightLists(listing('t1', 't2'));
    catalogHolds(CHANGED);
    const error = spyOn(console, 'error').mockImplementation(() => {});
    expect(await push({})).toBe(1);
    expect(apply).not.toHaveBeenCalled();
    expect(errors(error)).toContain('Refusing to push');
    expect(errors(error)).toContain(`${MODEL_PATH}: changed in Knowledge Catalog`);
    expect(errors(error)).not.toContain(PROFILE_PATH);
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

  test('an entry with no update time is checked by content', async () => {
    writeWorkspace();
    catalogHolds(MODEL, listing(''));
    expect(await pull()).toBe(0);
    baseMocks();
    const apply = preflightLists(listing(''));
    catalogHolds(CHANGED);
    spyOn(console, 'error').mockImplementation(() => {});
    expect(await push({})).toBe(1);
    expect(apply).not.toHaveBeenCalled();
  });

  test('a model removed from the catalog: push refuses, pull records it, push re-creates it', async () => {
    await pulledAtT1();
    let apply = preflightLists([]);
    spyOn(pullKc, 'pullKnowledgeCatalog').mockResolvedValue({models: [], warnings: []});
    const error = spyOn(console, 'error').mockImplementation(() => {});
    expect(await push({})).toBe(1);
    expect(apply).not.toHaveBeenCalled();
    expect(errors(error)).toContain('removed from Knowledge Catalog');

    const log = spyOn(console, 'log').mockClear();
    expect(await pull()).toBe(0);
    expect(errors(log)).toContain('your local files are kept');
    expect(fs.existsSync(modelFile())).toBe(true);

    baseMocks();
    apply = preflightLists([]);
    listsAfterPush(listing('t3'));
    expect(await push({})).toBe(0);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  test('a model removed while a file is in conflict drops the saved catalog copy', async () => {
    await pulledAtT1();
    fs.writeFileSync(modelFile(), describedLocally(fs.readFileSync(modelFile(), 'utf8')));
    catalogHolds(CHANGED, listing('t2'));
    spyOn(console, 'error').mockImplementation(() => {});
    expect(await pull()).toBe(1);
    expect(fs.existsSync(conflictCopy())).toBe(true);

    baseMocks();
    spyOn(pullKc, 'pullKnowledgeCatalog').mockResolvedValue({models: [], warnings: []});
    expect(await pull()).toBe(0);
    expect(fs.existsSync(conflictCopy())).toBe(false);
    expect(record().files[MODEL_PATH].conflict).toBeUndefined();
  });

  test('a catalog read that fails stops the push', async () => {
    await pulledAtT1();
    const apply = preflightLists(listing('t1', 't2'));
    spyOn(pullKc, 'pullKnowledgeCatalog').mockRejectedValue(new Error('boom'));
    const error = spyOn(console, 'error').mockImplementation(() => {});
    expect(await push({})).toBe(1);
    expect(apply).not.toHaveBeenCalled();
    expect(errors(error)).toContain('boom');
    expect(errors(error)).toContain('Push again once the catalog can be read');
  });

  test('a push whose listing fails afterwards keeps the record and checks by content next time', async () => {
    await pulledAtT1();
    preflightLists(listing('t1'));
    spyOn(CatalogClient.prototype, 'listEntries').mockImplementation(async function*() {
      throw new Error('listing failed');
    } as any);
    expect(await push({})).toBe(0);
    expect(record().entries).toBeUndefined();
    expect(record().files[MODEL_PATH].remoteDigest).toBe(digestOf(MODEL));
  });

  test('a push that fails to write keeps local edits on the next pull, and may be retried', async () => {
    await pulledAtT1();
    const edited = describedLocally(fs.readFileSync(modelFile(), 'utf8'));
    fs.writeFileSync(modelFile(), edited);
    preflightLists(listing('t1'));
    spyOn(kc, 'applyKnowledgeCatalog').mockResolvedValue({
      success: false, details: 'write failed', created: 0, updated: 0,
      unchangedEntries: 0, deleted: 0, linked: 0, unchangedLinks: 0,
      unlinked: 0, warnings: [], plan: [],
    });
    expect(await push({})).toBe(1);
    expect(record().pendingPush).toBe(true);

    // The catalog holds part of the push; the edit survives the pull.
    baseMocks();
    catalogHolds(CHANGED, listing('t2'));
    expect(await pull()).toBe(0);
    expect(fs.readFileSync(modelFile(), 'utf8')).toBe(edited);

    // Pushing again finishes the push, without refusing on its own writes.
    baseMocks();
    const apply = preflightLists(listing('t2'));
    catalogHolds(CHANGED);
    listsAfterPush(listing('t3'));
    expect(await push({})).toBe(0);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(record().pendingPush).toBeUndefined();
  });

  test('a pull that keeps no local change ends a push to finish, so push checks again', async () => {
    await pulledAtT1();
    const original = fs.readFileSync(modelFile(), 'utf8');
    fs.writeFileSync(modelFile(), describedLocally(original));
    preflightLists(listing('t1'));
    spyOn(kc, 'applyKnowledgeCatalog').mockResolvedValue({
      success: false, details: 'write failed', created: 0, updated: 0,
      unchangedEntries: 0, deleted: 0, linked: 0, unchangedLinks: 0,
      unlinked: 0, warnings: [], plan: [],
    });
    expect(await push({})).toBe(1);
    expect(record().pendingPush).toBe(true);

    // The author discards the edit; every file takes the catalog's version.
    fs.writeFileSync(modelFile(), original);
    baseMocks();
    catalogHolds(MODEL, listing('t2'));
    expect(await pull()).toBe(0);
    expect(record().pendingPush).toBeUndefined();

    // A later catalog change is caught again.
    baseMocks();
    const apply = preflightLists(listing('t2', 't3'));
    catalogHolds(CHANGED);
    spyOn(console, 'error').mockImplementation(() => {});
    expect(await push({})).toBe(1);
    expect(apply).not.toHaveBeenCalled();
  });

  test('a failed first push starts a record, so the next pull keeps local edits', async () => {
    writeWorkspace();
    const edited = describedLocally(fs.readFileSync(modelFile(), 'utf8'));
    fs.writeFileSync(modelFile(), edited);
    preflightLists([]);
    spyOn(kc, 'applyKnowledgeCatalog').mockResolvedValue({
      success: false, details: 'write failed', created: 0, updated: 0,
      unchangedEntries: 0, deleted: 0, linked: 0, unchangedLinks: 0,
      unlinked: 0, warnings: [], plan: [],
    });
    expect(await push({})).toBe(1);

    baseMocks();
    catalogHolds(MODEL, listing('t2'));
    expect(await pull()).toBe(0);
    expect(fs.readFileSync(modelFile(), 'utf8')).toBe(edited);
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

describe('a vanilla model', () => {
  const VANILLA = `version: "0.2.0.dev0"
semantic_model:
  - name: commerce
    datasets:
      - name: Customer
        source: ${CUSTOMER_TABLE}
        primary_key: [key]
        fields:
          - { name: key, expression: { dialects: [{ dialect: ANSI_SQL, expression: c_key }] } }
`;

  test('records the same digests on pull and on the push of what it pulled', async () => {
    const model = pulledForm(VANILLA, '');
    writeWorkspace(model);
    catalogHolds(model, listing('t1'));
    expect(await pull()).toBe(0);
    const pulled = record().files;
    expect(pulled[MODEL_PATH].remoteDigest).toBe(digestOf(model));

    baseMocks();
    preflightLists(listing('t1'));
    listsAfterPush(listing('t3'));
    expect(await push({})).toBe(0);
    expect(record().files).toEqual(pulled);
  });
});

describe('a 0.3.0 model with third-party extension blocks', () => {
  // A minimal 0.3.0 model focused on third-party extension blocks, with a
  // single unbound non-key field carrying a field-level extension block.
  const V03 = `version: "0.3.0.dev0/google"
name: commerce
nonportable_extensions:
  - {vendor_name: DBT, data: {owner: sales, tags: [a, {b: 1}]}}
  - {vendor_name: DBT, data: {z: 1.5}}
entities:
  - name: Customer
    source: ${CUSTOMER_TABLE}
    fields:
      - name: key
        nonportable_extensions: [{vendor_name: HEX, data: {k: [1, 2]}}]
`;

  // Push stores each block's data as JSON text and pull reads it back, so the
  // file keeps its blocks and both record the same digests.
  test('records the same digests on pull and on the push of what it pulled, and the file ' +
           'keeps its blocks', () => withOssie03('1', async () => {
    const model = pulledForm(V03, '');
    writeWorkspace(model);
    catalogHolds(model, listing('t1'));
    expect(await pull()).toBe(0);
    const pulled = record().files;
    expect(pulled[MODEL_PATH].remoteDigest).toBe(digestOf(model));
    expect(fs.readFileSync(modelFile(), 'utf8')).toContain(
        'nonportable_extensions:\n' +
        '  - vendor_name: DBT\n    data:\n      owner: sales\n      tags:\n        - a\n' +
        '        - b: 1\n  - vendor_name: DBT\n    data:\n      z: 1.5\n');

    baseMocks();
    preflightLists(listing('t1'));
    listsAfterPush(listing('t3'));
    expect(await push({})).toBe(0);
    expect(record().files).toEqual(pulled);
  }));

  test('0.3.0 push/pull no-op, catalog-only nested metric sidecar update, and both-side conflict', () => withOssie03('1', async () => {
    const model = pulledForm(`version: "0.3.0.dev0/google"\nname: commerce\nentities:\n  - {name: Customer, source: ${CUSTOMER_TABLE}, primary_key: [key], fields: [{name: key, expression: {sql: c_key, nonportable_dialects: [{dialect: BIGQUERY, expression: c_key}]}}], metrics: [{name: ltv, expression: {sql: "COUNT(key)", nonportable_dialects: [{dialect: BIGQUERY, expression: "COUNT(c_key)"}]}}]}\n`, '');
    const sid = 'commerce/entities/Customer/metrics/ltv';
    const sidecarPath = path.join(groupDir(), `${sid}.overview.md`);
    const sidecarRel = `catalog/EntryGroups/commerce_eg/${sid}.overview.md`;
    const conflictPath = path.join(dir, '.kcmd', 'conflicts', 'semantic-model', 'catalog', 'EntryGroups', 'commerce_eg', `${sid}.overview.remote.md`);
    const ov = (c: string) => new Map([[sid, {content: c}]]);

    writeWorkspace(model);
    fs.mkdirSync(path.dirname(sidecarPath), {recursive: true});
    fs.writeFileSync(sidecarPath, 'Lifetime value v1.\n');
    preflightLists([]); listsAfterPush(listing('t1'));
    expect(await push({})).toBe(0);
    expect(record().files[sidecarRel].remoteDigest).toBeDefined();

    // No change on either side: pull has nothing to do.
    baseMocks(); catalogHolds(model, listing('t1'), ov('Lifetime value v1.\n'));
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    expect(await pull()).toBe(0);
    expect(errors(logSpy)).toContain('0 new and 0 updated');

    // Catalog-only nested metric sidecar change updates the local file.
    baseMocks(); catalogHolds(model, listing('t2'), ov('Lifetime value v2.\n'));
    expect(await pull()).toBe(0);
    expect(fs.readFileSync(sidecarPath, 'utf8')).toBe('Lifetime value v2.\n');

    // Both-side nested metric sidecar change keeps local copy and writes conflict copy.
    fs.writeFileSync(sidecarPath, 'Local edit.\n');
    baseMocks(); catalogHolds(model, listing('t3'), ov('Lifetime value v3.\n'));
    expect(await pull()).toBe(1);
    expect(fs.readFileSync(sidecarPath, 'utf8')).toBe('Local edit.\n');
    expect(fs.readFileSync(conflictPath, 'utf8')).toBe('Lifetime value v3.\n');
    expect(record().files[sidecarRel].conflict).toBe(true);
  }));

  test('0.3.0 push then pull is a no-op when catalog returns extended_metadata keys in another order', () => withOssie03('1', () => withOssie03KcMetadata('1', async () => {
    const yamlText = `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Customer
    source: ${CUSTOMER_TABLE}
    primary_key: [key]
    fields:
      - name: key
        display_name: Customer Key
        extended_metadata:
          hidden: false
          group_labels: [Keys, Core]
          default_aggregation: none
        expression: {sql: c_key, nonportable_dialects: [{dialect: BIGQUERY, expression: c_key}]}
    metrics:
      - name: ltv
        display_name: Lifetime Value
        extended_metadata:
          hidden: true
          group_labels: [Revenue]
          desired_direction: higher_is_better
        expression: {sql: "COUNT(key)", nonportable_dialects: [{dialect: BIGQUERY, expression: "COUNT(c_key)"}]}
`;
    const model = pulledForm(yamlText, '');
    // Write the author's file with non-alphabetical extended_metadata key order.
    fs.writeFileSync(path.join(dir, 'catalog.yaml'), 'scope: semantic-model.test-project.us.commerce_eg\n');
    fs.mkdirSync(groupDir(), {recursive: true});
    fs.writeFileSync(modelFile(), yamlText);
    preflightLists([]); listsAfterPush(listing('t1'));
    expect(await push({})).toBe(0);

    // Reverse every extendedMetadata map's key order as KC might return it, then
    // rebuild the catalog model through the real reader.
    const {entries} = generateCatalogResources(model, SCOPE);
    for (const entry of entries) {
      for (const [key, aspect] of Object.entries(entry.aspects ?? {})) {
        if (!key.includes('semantic-extended-metadata') || !aspect.data?.extendedMetadata) continue;
        const rev = Object.entries(aspect.data.extendedMetadata).reverse();
        aspect.data.extendedMetadata = Object.fromEntries(rev);
      }
    }
    const [reorderedModel] = modelsFromCatalogResources(entries).models;
    const savedDigest = record().files[MODEL_PATH].remoteDigest;
    expect(savedDigest).toBe(digestOf(model));

    // Advance the catalog timestamp to t2 so planPull runs catalogFileDigests
    // instead of short-circuiting on matching timestamps.
    baseMocks();
    catalogHolds(reorderedModel, listing('t2'));
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    expect(await pull()).toBe(0);
    expect(errors(logSpy)).toContain('0 new and 0 updated');
    expect(fs.readFileSync(modelFile(), 'utf8')).toBe(yamlText);
    expect(record().files[MODEL_PATH].remoteDigest).toBe(savedDigest);

    // A local edit with a moved catalog timestamp (t3) and reordered keys keeps
    // the local file with no conflict, and push publishes without refusal.
    const edited = yamlText.replace('Customer Key', 'Customer Key Local');
    fs.writeFileSync(modelFile(), edited);
    baseMocks();
    catalogHolds(reorderedModel, listing('t3'));
    expect(await pull()).toBe(0);
    expect(fs.readFileSync(modelFile(), 'utf8')).toBe(edited);
    baseMocks();
    preflightLists(listing('t3'));
    listsAfterPush(listing('t4'));
    catalogHolds(reorderedModel, listing('t3'));
    expect(await push({})).toBe(0);
  })));
});
