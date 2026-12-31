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
import {CatalogSync} from '../../src/libts/sync';
import * as kc from '../../src/libts/semantic/deploy_knowledge_catalog';
import {OverviewSidecar} from '../../src/libts/layouts/semantic-model';
import {SemanticModel} from '../../src/libts/semantic/ir';
import {modelsFromCatalogResources} from '../../src/libts/semantic/kc_converter';
import {generateCatalogResources} from '../../src/libts/semantic/knowledge_catalog';
import {loadModels} from '../../src/libts/semantic/loader';
import * as osi from '../../src/libts/semantic/osi_converter';
import * as pullKc from '../../src/libts/semantic/pull_kc';
import {catalogForm} from '../../src/libts/semantic/pull_update';
import {loadProfileFile} from '../../src/libts/semantic/resolve_profiles';
import {loadSqlEngine} from '../../src/libts/semantic/sql_parser';
import {readSyncState} from '../../src/libts/okf/sync_state';
import {catalogFileDigests, entryTimes, SemanticSyncState} from '../../src/libts/semantic/sync_state';
import {readSyncStateDocument, sha256Text, syncStatePath, writeSyncStateSection} from '../../src/libts/sync_state';
import {importModel, owl, profiles, pull, push} from '../../src/tool/commands';
import {passCatalogPreflight, passGraphChecks, passSourceCheck} from '../libts/mocks';
import {withOssie03KcMetadata} from '../libts/ossie03';

const CTX = new ApiContext('test-project', 'us', 'test-token');
const GROUP = 'projects/test-project/locations/us/entryGroups/commerce_eg';
const MODEL_ENTRY_TYPE = 'projects/dataplex-types/locations/global/entryTypes/semantic-model';
const ENTITY_ENTRY_TYPE = 'projects/dataplex-types/locations/global/entryTypes/semantic-entity';
const CUSTOMER_TABLE =
    'bigquery.googleapis.com/projects/test-project/datasets/d/tables/customer';
const SCOPE = {project: 'test-project', location: 'us', entryGroup: 'commerce_eg'};

// A model file and its profile prod, which binds Customer to a table.
const MODEL_YAML = `version: "0.3.0.dev0/google"
name: commerce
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
    primary_key: [key]
    fields: [{ name: key, expression: { sql: cust_key } }]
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
      '  - name: Customer\n', '  - name: Customer\n    description: A buyer.\n'));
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
    text.replace('  - name: Customer\n', '  - name: Customer\n    description: Mine.\n');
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

// Restores every stub and installs offline defaults (no auth, no network,
// quiet output) without mocking catalog preflight, graph, or source checks.
function offlineMocks(): void {
  mock.restore();
  spyOn(ApiContext, 'default').mockReturnValue(CTX);
  spyOn(console, 'log').mockImplementation(() => {});
  spyOn(console, 'warn').mockImplementation(() => {});
  spyOn(console, 'error').mockImplementation(() => {});
  spyOn(globalThis, 'fetch').mockImplementation((async () => {
    throw new Error('a test made a network call');
  }) as any);
}

// Restores every stub and installs the ones every case starts with: no
// network, quiet output, and a catalog preflight, graph and source check
// that pass.
function baseMocks(): void {
  offlineMocks();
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

  test('a push that fails keeps a changed file the catalog deleted as a conflict that resolves cleanly', async () => {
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
    expect(await pull()).toBe(1);
    expect(fs.readFileSync(profileFile(), 'utf8')).toBe(edited);
    expect(fs.existsSync(noteFile())).toBe(true);
    expect(record().pendingPush).toBeUndefined();

    fs.rmSync(noteFile());
    expect(await pull()).toBe(0);
    baseMocks();
    const apply = preflightLists(listing('t2'));
    listsAfterPush(listing('t3'));
    expect(await push({})).toBe(0);
    expect(apply).toHaveBeenCalledTimes(1);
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

  test('a push that fails mid-write keeps local edits and may be retried while the anchor says writing', async () => {
    await pulledAtT1();
    const edited = describedLocally(fs.readFileSync(modelFile(), 'utf8'));
    fs.writeFileSync(modelFile(), edited);
    preflightLists(listing('t1'));
    spyOn(kc, 'applyKnowledgeCatalog').mockResolvedValue({
      success: false, details: 'write failed', created: 0, updated: 0,
      unchangedEntries: 0, deleted: 0, linked: 0, unchangedLinks: 0,
      unlinked: 0, warnings: [], plan: [], mutatedCatalog: true,
    });
    expect(await push({})).toBe(1);
    expect(record().pendingPush).toBe(true);

    // Pull refuses the unfinished push and keeps local files untouched.
    const unfinished = new pullKc.UnfinishedPushError(
        'commerce', "its model entry's kcmd-push-state label still says writing");
    baseMocks();
    spyOn(pullKc, 'pullKnowledgeCatalog').mockRejectedValue(unfinished);
    await expect(pull()).rejects.toThrow(
        "Retry 'kcmd push' from the workspace that started the push, then pull.");
    expect(fs.readFileSync(modelFile(), 'utf8')).toBe(edited);
    expect(record().pendingPush).toBe(true);

    // Pushing again finishes the interrupted push and clears pendingPush.
    baseMocks();
    const apply = preflightLists(listing('t2'));
    spyOn(pullKc, 'pullKnowledgeCatalog').mockRejectedValue(unfinished);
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
      unlinked: 0, warnings: [], plan: [], mutatedCatalog: true,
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
      unlinked: 0, warnings: [], plan: [], mutatedCatalog: true,
    });
    expect(await push({})).toBe(1);
    expect(record().model).toBe('commerce');

    // Unlike a fresh workspace with no record, pull keeps the local edit as a
    // conflict instead of overwriting it with another writer's finished model.
    baseMocks();
    catalogHolds(MODEL, listing('t2'));
    expect(await pull()).toBe(1);
    expect(fs.readFileSync(modelFile(), 'utf8')).toBe(edited);
    expect(fs.existsSync(conflictCopy())).toBe(true);
  });

  test('SIGKILL mid-write leaves pendingPush on disk so retry finishes kcmd-push-state writing', async () => {
    await withOssie03KcMetadata('0', async () => {
      await pulledAtT1();
      const edited = describedLocally(fs.readFileSync(modelFile(), 'utf8'));
      fs.writeFileSync(modelFile(), edited);

      // In-memory catalog entries whose anchor label flips from writing to finished.
      const entries = structuredClone(generateCatalogResources(MODEL, SCOPE).entries);
      const anchor = entries.find(e => e.name.endsWith('/entries/commerce'))!;
      const byName = new Map(entries.map(e => [e.name, e]));
      let catalogTime = 't2';
      const setAnchorState = (state: 'writing'|'finished', time: string) => {
        catalogTime = time;
        anchor.entrySource = {...anchor.entrySource, labels: {'kcmd-push-state': state}};
      };
      const stubLiveCatalog = (corruptChildAspects = false) => {
        spyOn(CatalogClient.prototype, 'listEntries').mockImplementation(async function*() {
          for (const e of byName.values()) {
            yield {name: e.name, entryType: e.entryType, updateTime: catalogTime, entrySource: e.entrySource} as Entry;
          }
        } as any);
        const lookup = spyOn(CatalogClient.prototype, 'lookupEntry').mockImplementation(async (_p, _l, name) => {
          const found = byName.get(name);
          if (!found) return {status: 404};
          const copy = structuredClone(found);
          if (corruptChildAspects && name !== anchor.name) {
            // Simulate a half-written child whose aspects are missing/incomplete.
            copy.aspects = {};
          }
          return {status: 200, result: copy};
        });
        spyOn(CatalogClient.prototype, 'getEntry').mockImplementation(async (_p, _l, _g, id) => {
          const found = byName.get(`${GROUP}/entries/${id}`);
          return found ? {status: 200, result: structuredClone(found)} : {status: 404};
        });
        spyOn(CatalogClient.prototype, 'lookupEntryLinks').mockResolvedValue({status: 200, result: []});
        spyOn(CatalogClient.prototype, 'createEntry').mockImplementation(async (_p, _l, _g, _id, entry) => {
          if (byName.has(entry!.name)) return {status: 409, message: 'exists'};
          byName.set(entry!.name, structuredClone(entry!));
          return {status: 200, result: structuredClone(entry!)};
        });
        spyOn(CatalogClient.prototype, 'updateEntry').mockImplementation(async (entry, mask) => {
          const prev = byName.get(entry.name);
          const merged = mask?.includes('aspects') ?
              structuredClone(entry) :
              {...structuredClone(prev ?? entry), entrySource: structuredClone(entry.entrySource)};
          byName.set(entry.name, merged);
          if (entry.name === anchor.name) {
            anchor.entrySource = structuredClone(entry.entrySource);
            catalogTime = 't3';
          }
          return {status: 200, result: structuredClone(merged)};
        });
        return lookup;
      };

      // Simulate SIGKILL inside applyKnowledgeCatalog so post-apply code never runs.
      preflightLists(listing('t1'));
      spyOn(kc, 'applyKnowledgeCatalog').mockRejectedValue(new Error('SIGKILL'));
      await expect(push({})).rejects.toThrow('SIGKILL');
      expect(record().pendingPush).toBe(true);

      // Pull against real pullKnowledgeCatalog refuses with UnfinishedPushError
      // without hydrating any child entries.
      baseMocks();
      setAnchorState('writing', 't2');
      const pullLookup = stubLiveCatalog(true);
      await expect(pull()).rejects.toThrow(
          "Retry 'kcmd push' from the workspace that started the push, then pull.");
      expect(pullLookup.mock.calls.every(c => c[2] === anchor.name)).toBe(true);
      expect(fs.readFileSync(modelFile(), 'utf8')).toBe(edited);

      // Retrying push runs real preflightKnowledgeCatalog (with flag off),
      // real pullKnowledgeCatalog, and real applyKnowledgeCatalog to finish
      // writing and flip the anchor label back to finished.
      baseMocks();
      const errSpy = spyOn(console, 'error').mockImplementation(() => {});
      stubLiveCatalog(true);
      const retryCode = await push({skipSourceCheck: true});
      expect(errors(errSpy)).toBe('');
      expect(retryCode).toBe(0);
      expect(anchor.entrySource?.labels?.['kcmd-push-state']).toBe('finished');
      expect(record().pendingPush).toBeUndefined();

      baseMocks();
      stubLiveCatalog(false);
      expect(await pull()).toBe(0);
    });
  });

  test('intervening writer after SIGKILL: retry push refuses instead of overwriting W2, then pull resolves', async () => {
    await pulledAtT1();
    const edited = describedLocally(fs.readFileSync(modelFile(), 'utf8'));
    fs.writeFileSync(modelFile(), edited);
    preflightLists(listing('t1'));
    spyOn(kc, 'applyKnowledgeCatalog').mockRejectedValue(new Error('SIGKILL'));
    await expect(push({})).rejects.toThrow('SIGKILL');
    expect(record().pendingPush).toBe(true);

    // W2 finished pushing CHANGED while W1 was down.
    baseMocks();
    const blocked = preflightLists(listing('t2'));
    catalogHolds(CHANGED, listing('t2'));
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    expect(await push({})).toBe(1);
    expect(blocked).not.toHaveBeenCalled();
    expect(errors(errSpy)).toContain('changed in Knowledge Catalog since the last sync');

    // Pull saves the conflict copy; resolving it unblocks push.
    expect(await pull()).toBe(1);
    expect(fs.readFileSync(modelFile(), 'utf8')).toBe(edited);
    expect(fs.readFileSync(conflictCopy(), 'utf8')).toContain('A buyer.');
    expect(record().pendingPush).toBeUndefined();
    fs.rmSync(conflictCopy());
    expect(await pull()).toBe(0);
    baseMocks();
    const apply = preflightLists(listing('t2'));
    listsAfterPush(listing('t3'));
    expect(await push({})).toBe(0);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  test('another writer unfinished push still refuses with clean single-period message', async () => {
    await pulledAtT1();
    const apply = preflightLists(listing('t2'));
    spyOn(pullKc, 'pullKnowledgeCatalog').mockRejectedValue(
        new pullKc.UnfinishedPushError('commerce', "its model entry's kcmd-push-state label still says writing"));
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    expect(await push({})).toBe(1);
    expect(apply).not.toHaveBeenCalled();
    expect(errors(errSpy)).toContain(
        "Retry 'kcmd push' from the workspace that started the push, then pull. Nothing was pushed.");
    expect(errors(errSpy)).not.toContain('..');
    expect(record().pendingPush).toBeUndefined();
  });

  test('listedWriting with unchanged updateTime blocks fast-path without pendingPush and allows retry with pendingPush', async () => {
    await pulledAtT1();
    const writingAtT1 = listing('t1').map(e => e.entryType?.endsWith('/entryTypes/semantic-model') ?
        {...e, entrySource: {labels: {'kcmd-push-state': 'writing'}}} as Entry : e);
    const blocked = preflightLists(writingAtT1);
    spyOn(pullKc, 'pullKnowledgeCatalog').mockRejectedValue(
        new pullKc.UnfinishedPushError('commerce', "its model entry's kcmd-push-state label still says writing"));
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    expect(await push({})).toBe(1);
    expect(blocked).not.toHaveBeenCalled();
    expect(errors(errSpy)).toContain(
        "Retry 'kcmd push' from the workspace that started the push, then pull. Nothing was pushed.");
    expect(errors(errSpy)).not.toContain('..');

    // Once this workspace owns pendingPush for commerce, retry proceeds past listedWriting.
    baseMocks();
    preflightLists(listing('t1'));
    spyOn(kc, 'applyKnowledgeCatalog').mockRejectedValue(new Error('SIGKILL'));
    await expect(push({})).rejects.toThrow('SIGKILL');
    expect(record().pendingPush).toBe(true);

    baseMocks();
    const retry = preflightLists(writingAtT1);
    spyOn(pullKc, 'pullKnowledgeCatalog').mockRejectedValue(
        new pullKc.UnfinishedPushError('commerce', "its model entry's kcmd-push-state label still says writing"));
    listsAfterPush(listing('t2'));
    expect(await push({})).toBe(0);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(record().pendingPush).toBeUndefined();
  });

  test('pendingPush scopes recovery via pendingModel so interrupted A->B rename refuses unfinished A while recovering unfinished B', async () => {
    await pulledAtT1();

    // W1 renames locally from 'commerce' (A) to 'renamed_model' (B) and crashes mid-push.
    fs.rmSync(modelFile());
    fs.rmSync(profileFile());
    fs.writeFileSync(
        path.join(groupDir(), 'renamed_model.yaml'),
        `version: "0.3.0.dev0/google"\nname: renamed_model\nentities:\n` +
            `  - name: customers\n    source: bigquery.googleapis.com/projects/p/datasets/d/tables/customers\n` +
            `    primary_key: [id]\n    fields:\n` +
            `      - { name: id, datatype: Integer, expression: { sql: id, nonportable_dialects: [{ dialect: BIGQUERY, expression: id }] } }\n`);
    baseMocks();
    preflightLists(listing('t1'));
    spyOn(kc, 'applyKnowledgeCatalog').mockRejectedValue(new Error('SIGKILL'));
    await expect(push({forceRemove: true, skipSourceCheck: true})).rejects.toThrow('SIGKILL');
    expect(record().pendingPush).toBe(true);
    expect(record().model).toBe('commerce');
    expect(record().pendingModel).toBe('renamed_model');

    // W2 left 'commerce' (A) in writing; W1 retrying 'renamed_model' refuses even under --force-remove.
    baseMocks();
    const blockedA = preflightLists(listing('t2'));
    spyOn(pullKc, 'pullKnowledgeCatalog').mockRejectedValue(
        new pullKc.UnfinishedPushError('commerce', "its model entry's kcmd-push-state label still says writing"));
    const errSpyA = spyOn(console, 'error').mockImplementation(() => {});
    expect(await push({forceRemove: true, skipSourceCheck: true})).toBe(1);
    expect(blockedA).not.toHaveBeenCalled();
    expect(errors(errSpyA)).toContain("the last push of model 'commerce' did not finish");

    // W2 left a different model ('other_model') in writing; W1 refuses.
    baseMocks();
    const blockedOther = preflightLists(listing('t2'));
    spyOn(pullKc, 'pullKnowledgeCatalog').mockRejectedValue(
        new pullKc.UnfinishedPushError('other_model', "its model entry's kcmd-push-state label still says writing"));
    const errSpyOther = spyOn(console, 'error').mockImplementation(() => {});
    expect(await push({forceRemove: true, skipSourceCheck: true})).toBe(1);
    expect(blockedOther).not.toHaveBeenCalled();
    expect(errors(errSpyOther)).toContain("the last push of model 'other_model' did not finish");

    // W1's own unfinished 'renamed_model' (B) recovers and clears pendingPush/pendingModel.
    baseMocks();
    const retryRename = preflightLists(listing('t2'));
    spyOn(pullKc, 'pullKnowledgeCatalog').mockRejectedValue(
        new pullKc.UnfinishedPushError('renamed_model', "its model entry's kcmd-push-state label still says writing"));
    listsAfterPush(listing('t3'));
    expect(await push({forceRemove: true, skipSourceCheck: true})).toBe(0);
    expect(retryRename).toHaveBeenCalledTimes(1);
    expect(record().model).toBe('renamed_model');
    expect(record().pendingPush).toBeUndefined();
    expect(record().pendingModel).toBeUndefined();
  });

  test('dry-run and --validate-only never write pendingPush', async () => {
    await pulledAtT1();
    for (const opts of [{validateOnly: true}, {dryRun: true}]) {
      baseMocks();
      preflightLists(listing('t1'));
      expect(await push(opts)).toBe(0);
      expect(record().pendingPush).toBeUndefined();
    }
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
  const VANILLA = `version: "0.3.0.dev0"
name: commerce
datasets:
  - name: Customer
    source: ${CUSTOMER_TABLE}
    primary_key: [key]
    fields:
      - { name: key, expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: c_key }] } }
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
           'keeps its blocks', async () => {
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
  });

  test('0.3.0 push/pull no-op, catalog-only nested metric sidecar update, and both-side conflict', async () => {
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
  });

  test('0.3.0 push then pull is a no-op when catalog returns extended_metadata keys in another order', () => withOssie03KcMetadata('1', async () => {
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
    expect(record().kcMetadata).toBe(true);
  }));

  test('recordNoModel preserves base.kcMetadata without setting it when absent', async () => {
    const plainYaml = `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Customer
    source: ${CUSTOMER_TABLE}
    primary_key: [key]
    fields:
      - name: key
        expression: {sql: c_key, nonportable_dialects: [{dialect: BIGQUERY, expression: c_key}]}
`;
    const plainModel = withOssie03KcMetadata('1', () => pulledForm(plainYaml, ''));
    // Synced with kcMetadata: true -> recordNoModel under flag on preserves kcMetadata: true.
    await withOssie03KcMetadata('1', async () => {
      writeWorkspace(plainModel);
      catalogHolds(plainModel, listing('t1'));
      expect(await pull()).toBe(0);
      expect(record().kcMetadata).toBe(true);

      baseMocks();
      spyOn(pullKc, 'pullKnowledgeCatalog').mockResolvedValue({models: [], warnings: []});
      expect(await pull()).toBe(0);
      expect(record().entries).toEqual({});
      expect(record().kcMetadata).toBe(true);
    });

    // Synced with flag off (kcMetadata absent) -> pulling empty catalog with
    // flag on does not stamp kcMetadata: true when no model existed.
    fs.rmSync(path.join(dir, '.kcmd'), {recursive: true, force: true});
    await withOssie03KcMetadata('0', async () => {
      baseMocks();
      writeWorkspace(plainModel);
      catalogHolds(plainModel, listing('t1'));
      expect(await pull()).toBe(0);
      expect('kcMetadata' in record()).toBe(false);
    });
    await withOssie03KcMetadata('1', async () => {
      baseMocks();
      spyOn(pullKc, 'pullKnowledgeCatalog').mockResolvedValue({models: [], warnings: []});
      expect(await pull()).toBe(0);
      expect(record().entries).toEqual({});
      expect('kcMetadata' in record()).toBe(false);
    });
  });

  test('enabling KCMD_OSSIE_0_3_KC_METADATA bypasses timestamp fast-path on push', async () => {
    const metaYaml = `version: "0.3.0.dev0/google"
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
          group_labels: [Keys]
        expression: {sql: c_key, nonportable_dialects: [{dialect: BIGQUERY, expression: c_key}]}
`;
    const entries = withOssie03KcMetadata('1', () =>
      generateCatalogResources(pulledForm(metaYaml, ''), SCOPE).entries);
    const catalogOn = withOssie03KcMetadata('1', () =>
      modelsFromCatalogResources(entries).models[0]);
    const catalogOff = withOssie03KcMetadata('0', () =>
      modelsFromCatalogResources(generateCatalogResources(catalogOn, SCOPE).entries).models[0]);

    // Pull with KCMD_OSSIE_0_3_KC_METADATA=0: local file omits extended metadata
    // and sync state records entries at t1 without kcMetadata.
    await withOssie03KcMetadata('0', async () => {
      writeWorkspace(catalogOff);
      catalogHolds(catalogOff, listing('t1'));
      expect(await pull()).toBe(0);
      expect('kcMetadata' in record()).toBe(false);
      expect(fs.readFileSync(modelFile(), 'utf8')).not.toContain('display_name');
    });

    // Enable KCMD_OSSIE_0_3_KC_METADATA=1 while catalog timestamps stay at t1.
    // Push must bypass nothingMoved, read the catalog, see the remote extended
    // metadata, and refuse rather than wiping it.
    await withOssie03KcMetadata('1', async () => {
      baseMocks();
      const apply = preflightLists(listing('t1'));
      const read = catalogHolds(catalogOn, listing('t1'));
      const errSpy = spyOn(console, 'error').mockImplementation(() => {});
      expect(await push({})).toBe(1);
      expect(read).toHaveBeenCalledTimes(1);
      expect(apply).not.toHaveBeenCalled();
      expect(errors(errSpy)).toContain(MODEL_PATH);
      expect('kcMetadata' in record()).toBe(false);
    });
  });

  test('enabling KCMD_OSSIE_0_3_KC_METADATA allows push when catalog holds no metadata', async () => {
    const plainYaml = `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Customer
    source: ${CUSTOMER_TABLE}
    primary_key: [key]
    fields:
      - name: key
        expression: {sql: c_key, nonportable_dialects: [{dialect: BIGQUERY, expression: c_key}]}
`;
    const plainModel = withOssie03KcMetadata('0', () => pulledForm(plainYaml, ''));
    await withOssie03KcMetadata('0', async () => {
      writeWorkspace(plainModel);
      catalogHolds(plainModel, listing('t1'));
      expect(await pull()).toBe(0);
      expect('kcMetadata' in record()).toBe(false);
    });

    await withOssie03KcMetadata('1', async () => {
      baseMocks();
      const apply = preflightLists(listing('t1'));
      const read = catalogHolds(plainModel, listing('t1'));
      listsAfterPush(listing('t2'));
      expect(await push({})).toBe(0);
      expect(read).toHaveBeenCalledTimes(1);
      expect(apply).toHaveBeenCalledTimes(1);
      expect(record().kcMetadata).toBe(true);
    });
  });

  test('enabling KCMD_OSSIE_0_3_KC_METADATA reports conflict on edited pull, sets kcMetadata while unresolved, and guards multi-file downgrade', async () => {
    const metaYaml = `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Customer
    source: ${CUSTOMER_TABLE}
    primary_key: [key]
    fields:
      - name: key
        display_name: Customer Key
        extended_metadata:
          hidden: true
        expression: {sql: c_key, nonportable_dialects: [{dialect: BIGQUERY, expression: c_key}]}
`;
    const entries = withOssie03KcMetadata('1', () =>
      generateCatalogResources(pulledForm(metaYaml, ''), SCOPE).entries);
    const catalogOn = withOssie03KcMetadata('1', () =>
      modelsFromCatalogResources(entries).models[0]);
    const catalogOff = withOssie03KcMetadata('0', () =>
      modelsFromCatalogResources(generateCatalogResources(catalogOn, SCOPE).entries).models[0]);

    await withOssie03KcMetadata('0', async () => {
      writeWorkspace(catalogOff);
      catalogHolds(catalogOff, listing('t1'));
      expect(await pull()).toBe(0);
      expect('kcMetadata' in record()).toBe(false);
    });

    // Edit the model locally before enabling KCMD_OSSIE_0_3_KC_METADATA=1.
    const beforeEdit = fs.readFileSync(modelFile(), 'utf8');
    const edited = beforeEdit.replace('  - name: Customer\n', '  - name: Customer\n    description: Mine.\n');
    expect(edited).not.toBe(beforeEdit);
    fs.writeFileSync(modelFile(), edited);

    await withOssie03KcMetadata('1', async () => {
      // Pull with unchanged timestamps reports a conflict, records kcMetadata,
      // and drops stale flag-off entries while unresolved.
      baseMocks();
      catalogHolds(catalogOn, listing('t1'));
      expect(await pull()).toBe(1);
      expect(fs.readFileSync(modelFile(), 'utf8')).toBe(edited);
      expect(fs.readFileSync(conflictCopy(), 'utf8')).toContain('display_name: Customer Key');
      expect(record().files[MODEL_PATH].conflict).toBe(true);
      expect(record().kcMetadata).toBe(true);
      expect(record().entries).toBeUndefined();

      // While unresolved, a repeat pull still conflicts and push still refuses.
      baseMocks();
      catalogHolds(catalogOn, listing('t1'));
      expect(await pull()).toBe(1);
      baseMocks();
      const applyBlocked = preflightLists(listing('t1'));
      const readBlocked = catalogHolds(catalogOn, listing('t1'));
      const errBlocked = spyOn(console, 'error').mockImplementation(() => {});
      expect(await push({})).toBe(1);
      expect(readBlocked).toHaveBeenCalledTimes(1);
      expect(applyBlocked).not.toHaveBeenCalled();
      expect(errors(errBlocked)).toContain('changed in Knowledge Catalog');

      // Resolving the conflict records entries again so the next push uses
      // the fast-path and publishes.
      fs.unlinkSync(conflictCopy());
      baseMocks();
      catalogHolds(catalogOn, listing('t1'));
      expect(await pull()).toBe(0);
      expect(record().files[MODEL_PATH].conflict).toBeUndefined();
      expect(record().kcMetadata).toBe(true);
      expect(record().entries).toBeDefined();

      baseMocks();
      const applyResolved = preflightLists(listing('t1'));
      const readResolved = catalogHolds(catalogOn, listing('t1'));
      listsAfterPush(listing('t2'));
      expect(await push({})).toBe(0);
      expect(readResolved).not.toHaveBeenCalled();
      expect(applyResolved).toHaveBeenCalledTimes(1);
      expect(record().kcMetadata).toBe(true);
    });

    // Multi-file flag-off-to-on pull: model file takes pulled metadata while a
    // sibling overview sidecar conflicts. Subsequent flag-off pull and push
    // refuse upfront without overwriting pulled metadata on disk.
    const ovPath = path.join(groupDir(), 'commerce.overview.md');
    const ovRel = 'catalog/EntryGroups/commerce_eg/commerce.overview.md';
    const ov = (content: string) => new Map([['commerce', {content}]]);
    fs.rmSync(path.join(dir, '.kcmd'), {recursive: true, force: true});
    await withOssie03KcMetadata('0', async () => {
      baseMocks();
      writeWorkspace(catalogOff);
      fs.writeFileSync(ovPath, 'Overview v1.\n');
      catalogHolds(catalogOff, listing('t1'), ov('Overview v1.\n'));
      expect(await pull()).toBe(0);
      expect('kcMetadata' in record()).toBe(false);
    });
    fs.writeFileSync(ovPath, 'Overview local.\n');
    await withOssie03KcMetadata('1', async () => {
      baseMocks();
      catalogHolds(catalogOn, listing('t2'), ov('Overview remote.\n'));
      expect(await pull()).toBe(1);
      expect(record().files[ovRel].conflict).toBe(true);
      expect(record().kcMetadata).toBe(true);
      expect(record().entries).toBeUndefined();
    });
    const pulledModel = fs.readFileSync(modelFile(), 'utf8');
    expect(pulledModel).toContain('display_name: Customer Key');
    expect(pulledModel).toContain('extended_metadata:');
    await withOssie03KcMetadata('0', async () => {
      baseMocks();
      const read = catalogHolds(catalogOff, listing('t2'), ov('Overview remote.\n'));
      const pullErr = spyOn(console, 'error').mockImplementation(() => {});
      expect(await pull()).toBe(1);
      expect(read).not.toHaveBeenCalled();
      expect(errors(pullErr)).toContain('Refusing to pull:');
      expect(fs.readFileSync(modelFile(), 'utf8')).toBe(pulledModel);

      offlineMocks();
      const list = spyOn(CatalogClient.prototype, 'listEntries');
      const pushErr = spyOn(console, 'error').mockImplementation(() => {});
      expect(await push({})).toBe(1);
      expect(list).not.toHaveBeenCalled();
      expect(errors(pushErr)).toContain('Refusing to push:');
      expect(fs.readFileSync(modelFile(), 'utf8')).toBe(pulledModel);
    });
  });

  test('disabling KCMD_OSSIE_0_3_KC_METADATA refuses pull and push upfront with zero RPCs and handles fresh failed pushes', async () => {
    const metaYaml = `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Customer
    source: ${CUSTOMER_TABLE}
    primary_key: [key]
    fields:
      - name: key
        display_name: Customer Key
        extended_metadata:
          hidden: true
        expression: {sql: c_key, nonportable_dialects: [{dialect: BIGQUERY, expression: c_key}]}
`;
    const entries = withOssie03KcMetadata('1', () =>
      generateCatalogResources(pulledForm(metaYaml, ''), SCOPE).entries);
    const catalogOn = withOssie03KcMetadata('1', () =>
      modelsFromCatalogResources(entries).models[0]);
    const catalogOff = withOssie03KcMetadata('0', () =>
      modelsFromCatalogResources(generateCatalogResources(catalogOn, SCOPE).entries).models[0]);

    // Sync with KCMD_OSSIE_0_3_KC_METADATA=1 so kcMetadata: true is recorded,
    // preserving local comments on disk.
    await withOssie03KcMetadata('1', async () => {
      writeWorkspace(catalogOn);
      const commented = `# Keep this comment.\n${fs.readFileSync(modelFile(), 'utf8')}`;
      fs.writeFileSync(modelFile(), commented);
      baseMocks();
      preflightLists(listing('t1'));
      listsAfterPush(listing('t1'));
      expect(await push({})).toBe(0);
      expect(record().kcMetadata).toBe(true);
    });
    const beforeFile = fs.readFileSync(modelFile(), 'utf8');

    // Flag-off pull (real, --dry-run, and --force-remove) refuses upfront
    // without calling pullKnowledgeCatalog or touching disk or sync-state.
    await withOssie03KcMetadata('0', async () => {
      for (const [opts, prefix] of [
        [{}, 'Refusing to pull:'],
        [{dryRun: true}, 'Dry run: pull would refuse:'],
        [{forceRemove: true}, 'Refusing to pull:'],
      ] as const) {
        baseMocks();
        const read = catalogHolds(catalogOff, listing('t1'));
        const errSpy = spyOn(console, 'error').mockImplementation(() => {});
        expect(await pull(opts)).toBe(1);
        expect(read).not.toHaveBeenCalled();
        expect(errors(errSpy)).toContain(prefix);
        expect(errors(errSpy)).toContain('Upgrade kcmd to a version that supports it.');
        expect(errors(errSpy)).not.toContain('.kcmd/sync-state.json');
        expect(errors(errSpy)).not.toContain('KCMD_OSSIE_0_3_KC_METADATA');
        expect(fs.readFileSync(modelFile(), 'utf8')).toBe(beforeFile);
        expect(record().kcMetadata).toBe(true);
      }
    });

    // Flag-off push and --validate-only refuse upfront with zero CatalogClient
    // RPCs even while the local YAML still holds display_name/extended_metadata
    // (before unstorable03Error or preflight) and on an empty semantic workspace.
    await withOssie03KcMetadata('0', async () => {
      for (const [opts, prefix] of [
        [{}, 'Refusing to push:'],
        [{validateOnly: true}, 'Dry run: push would refuse:'],
      ] as const) {
        offlineMocks();
        const getGroup = spyOn(CatalogClient.prototype, 'getEntryGroup');
        const list = spyOn(CatalogClient.prototype, 'listEntries');
        const lookup = spyOn(CatalogClient.prototype, 'lookupEntry');
        const errSpy = spyOn(console, 'error').mockImplementation(() => {});
        expect(await push(opts)).toBe(1);
        expect(getGroup).not.toHaveBeenCalled();
        expect(list).not.toHaveBeenCalled();
        expect(lookup).not.toHaveBeenCalled();
        expect(errors(errSpy)).toContain(prefix);
        expect(errors(errSpy)).toContain('Upgrade kcmd to a version that supports it.');
        expect(errors(errSpy)).not.toContain('display_name');
        expect(errors(errSpy)).not.toContain('.kcmd/sync-state.json');
        expect(record().kcMetadata).toBe(true);
      }

      // Context-set workspace refuses before CatalogSync.checkPush runs.
      fs.writeFileSync(
          path.join(dir, 'catalog.yaml'),
          'scope: context-set.test-project.us.commerce_eg\n');
      offlineMocks();
      const checkPush = spyOn(CatalogSync.prototype, 'checkPush');
      const csErr = spyOn(console, 'error').mockImplementation(() => {});
      expect(await push({validateOnly: true})).toBe(1);
      expect(checkPush).not.toHaveBeenCalled();
      expect(errors(csErr)).toContain('Dry run: push would refuse:');
      fs.writeFileSync(
          path.join(dir, 'catalog.yaml'),
          'scope: semantic-model.test-project.us.commerce_eg\n');

      // Empty semantic-model workspace with kcMetadata: true still refuses --validate-only.
      fs.unlinkSync(modelFile());
      offlineMocks();
      const emptyErr = spyOn(console, 'error').mockImplementation(() => {});
      expect(await push({validateOnly: true})).toBe(1);
      expect(errors(emptyErr)).toContain('Dry run: push would refuse:');
      fs.writeFileSync(modelFile(), beforeFile);
    });

    // Failed flag-on push preserves kcMetadata: true alongside pendingPush,
    // flag-off pull and push still refuse without dropping pendingPush, and
    // re-enabling the flag finishes the push cleanly.
    const localOff = filesOf(catalogOff)['commerce.yaml'];
    await withOssie03KcMetadata('1', async () => {
      baseMocks();
      preflightLists(listing('t1'));
      spyOn(kc, 'applyKnowledgeCatalog').mockResolvedValue({
        success: false, details: 'write failed', created: 0, updated: 0,
        unchangedEntries: 0, deleted: 0, linked: 0, unchangedLinks: 0,
        unlinked: 0, warnings: [], plan: [],
      });
      expect(await push({})).toBe(1);
      expect(record().pendingPush).toBe(true);
      expect(record().kcMetadata).toBe(true);
    });
    await withOssie03KcMetadata('0', async () => {
      baseMocks();
      catalogHolds(catalogOff, listing('t1'));
      expect(await pull()).toBe(1);
      expect(record().pendingPush).toBe(true);
      expect(record().kcMetadata).toBe(true);

      fs.writeFileSync(modelFile(), localOff);
      baseMocks();
      const apply = preflightLists(listing('t1'));
      expect(await push({})).toBe(1);
      expect(apply).not.toHaveBeenCalled();
      expect(record().pendingPush).toBe(true);
      expect(record().kcMetadata).toBe(true);
    });
    fs.writeFileSync(modelFile(), beforeFile);
    await withOssie03KcMetadata('1', async () => {
      baseMocks();
      const apply = preflightLists(listing('t1'));
      listsAfterPush(listing('t2'));
      expect(await push({})).toBe(0);
      expect(apply).toHaveBeenCalledTimes(1);
      expect(record().pendingPush).toBeUndefined();
      expect(record().kcMetadata).toBe(true);
    });

    // A failed flag-on push on a fresh workspace (no prior sync-state) and on a
    // flag-off workspace records kcMetadata: true (dropping stale flag-off
    // entries), so a subsequent flag-off push or pull refuses upfront.
    for (const startFromFlagOff of [false, true]) {
      fs.unlinkSync(path.join(dir, '.kcmd', 'sync-state.json'));
      if (startFromFlagOff) {
        await withOssie03KcMetadata('0', async () => {
          fs.writeFileSync(modelFile(), localOff);
          baseMocks();
          preflightLists(listing('t1'));
          listsAfterPush(listing('t1'));
          expect(await push({})).toBe(0);
          expect(record().entries).toBeDefined();
          expect('kcMetadata' in record()).toBe(false);
        });
      }
      fs.writeFileSync(modelFile(), beforeFile);
      await withOssie03KcMetadata('1', async () => {
        baseMocks();
        preflightLists(listing('t1'));
        if (startFromFlagOff) catalogHolds(catalogOff, listing('t1'));
        spyOn(kc, 'applyKnowledgeCatalog').mockResolvedValue({
          success: false, details: 'partial failure', created: 1, updated: 0,
          unchangedEntries: 0, deleted: 0, linked: 0, unchangedLinks: 0,
          unlinked: 0, warnings: [], plan: [],
        });
        expect(await push({})).toBe(1);
        expect(record().pendingPush).toBe(true);
        expect(record().kcMetadata).toBe(true);
        expect(record().entries).toBeUndefined();
      });
      await withOssie03KcMetadata('0', async () => {
        fs.writeFileSync(modelFile(), localOff);
        baseMocks();
        const errSpy = spyOn(console, 'error').mockImplementation(() => {});
        expect(await push({})).toBe(1);
        expect(errors(errSpy)).toContain('Refusing to push:');
        expect(await pull()).toBe(1);
      });
    }
  });

  test('flag-off pull keeps unstorable local metadata out of conflict copies, defers warnings on keep-local, and preserves sibling profile comments', async () => {
    const legacyTable =
        'bigquery.googleapis.com/projects/test-project/datasets/d/tables/legacy';
    const plainYaml = `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Customer
    source: ${CUSTOMER_TABLE}
    primary_key: [key]
    fields:
      - name: key
        expression: {sql: c_key, nonportable_dialects: [{dialect: BIGQUERY, expression: c_key}]}
`;
    const remoteChangedYaml = plainYaml.replace(
        '  - name: Customer\n', '  - name: Customer\n    description: Remote.\n');
    const plainModel = withOssie03KcMetadata('0', () => pulledForm(plainYaml, ''));
    const remoteChangedModel = withOssie03KcMetadata('0', () => pulledForm(remoteChangedYaml, ''));

    // Start from a flag-off synced workspace, then add unstorable display_name
    // locally. keep-local suppresses the merge-fallback warning; a concurrent
    // remote edit saves a clean .remote.yaml without leaking local metadata.
    await withOssie03KcMetadata('0', async () => {
      writeWorkspace(plainModel);
      catalogHolds(plainModel, listing('t1'));
      expect(await pull()).toBe(0);

      const withLocalMeta = fs.readFileSync(modelFile(), 'utf8')
          .replace('      - name: key\n', '      - name: key\n        display_name: Local Key\n');
      expect(withLocalMeta).toContain('display_name: Local Key');
      fs.writeFileSync(modelFile(), withLocalMeta);

      baseMocks();
      const keepWarn = spyOn(console, 'warn').mockImplementation(() => {});
      catalogHolds(plainModel, listing('t1'));
      expect(await pull()).toBe(0);
      expect(fs.readFileSync(modelFile(), 'utf8')).toBe(withLocalMeta);
      expect(errors(keepWarn)).not.toContain('does not load');
      expect(errors(keepWarn)).not.toContain('cannot be merged with the catalog');
      expect(errors(keepWarn)).toContain('push refuses');

      baseMocks();
      const conflictWarn = spyOn(console, 'warn').mockImplementation(() => {});
      catalogHolds(remoteChangedModel, listing('t2'));
      expect(await pull()).toBe(1);
      expect(fs.readFileSync(modelFile(), 'utf8')).toBe(withLocalMeta);
      expect(fs.readFileSync(conflictCopy(), 'utf8')).not.toContain('display_name');
      expect(fs.readFileSync(conflictCopy(), 'utf8')).toContain('description: Remote.');
      expect(errors(conflictWarn)).not.toContain('does not load');
      expect(errors(conflictWarn)).not.toContain('cannot be merged with the catalog');
    });

    // Fresh workspace without sync state: a sibling profile binding an entity
    // the catalog dropped keeps its local comment with no false profile warning
    // when the local model file carries unstorable 0.3.0 metadata.
    const twoEntityYaml = `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Customer
    source: ${CUSTOMER_TABLE}
    primary_key: [key]
    fields:
      - name: key
        display_name: Customer Key
        expression: {sql: c_key, nonportable_dialects: [{dialect: BIGQUERY, expression: c_key}]}
  - name: Legacy
    source: ${legacyTable}
    primary_key: [id]
    fields:
      - name: id
        expression: {sql: l_id, nonportable_dialects: [{dialect: BIGQUERY, expression: l_id}]}
`;
    const prodProfileText = `# Keep my prod comment.
name: prod
entities:
  - name: Customer
    source: ${CUSTOMER_TABLE}
    fields:
      - name: key
        expression: {sql: c_key, nonportable_dialects: [{dialect: BIGQUERY, expression: c_key}]}
  - name: Legacy
    source: ${legacyTable}
    fields:
      - name: id
        expression: {sql: l_id, nonportable_dialects: [{dialect: BIGQUERY, expression: l_id}]}
`;
    const oneEntityYaml = twoEntityYaml.replace(/  - name: Legacy[\s\S]*$/, '');
    const oneEntityProfile = `name: prod
entities:
  - name: Customer
    source: ${CUSTOMER_TABLE}
    fields:
      - name: key
        expression: {sql: c_key, nonportable_dialects: [{dialect: BIGQUERY, expression: c_key}]}
`;
    const oneEntityOn = withOssie03KcMetadata('1', () =>
      pulledForm(oneEntityYaml, oneEntityProfile));
    const oneEntityOff = withOssie03KcMetadata('0', () =>
      modelsFromCatalogResources(generateCatalogResources(oneEntityOn, SCOPE).entries).models[0]);

    fs.rmSync(path.join(dir, '.kcmd'), {recursive: true, force: true});
    fs.writeFileSync(modelFile(), twoEntityYaml);
    fs.writeFileSync(profileFile(), prodProfileText);
    await withOssie03KcMetadata('0', async () => {
      baseMocks();
      const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
      catalogHolds(oneEntityOff, listing('t2'));
      expect(await pull()).toBe(0);
      expect(errors(warnSpy)).toContain('cannot be merged with the catalog, so pull writes it from the catalog');
      expect(errors(warnSpy)).not.toContain('does not load');
      expect(errors(warnSpy)).not.toContain('local profile file');
      expect(errors(warnSpy)).not.toContain('push refuses');
      expect(fs.readFileSync(profileFile(), 'utf8')).toContain('# Keep my prod comment.');
      expect(fs.readFileSync(profileFile(), 'utf8')).not.toContain('Legacy');
    });
  });

  test('flag-off push over stored 0.3.0 cardinality refuses in preflight without writing pendingPush', async () => {
    const ordersTable =
        'bigquery.googleapis.com/projects/test-project/datasets/d/tables/orders';
    const cardYaml = `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Orders
    source: ${ordersTable}
    primary_key: [id]
    fields:
      - name: id
        expression: {sql: o_id, nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}
  - name: Customer
    source: ${CUSTOMER_TABLE}
    primary_key: [id]
    fields:
      - name: id
        expression: {sql: c_id, nonportable_dialects: [{dialect: BIGQUERY, expression: c_id}]}
relationships:
  - name: r_otm
    from: Orders
    to: Customer
    from_columns: [id]
    to_columns: [id]
    cardinality: OneToMany
`;
    const plainYaml = cardYaml.replace('    cardinality: OneToMany\n', '');
    const storedEntries = withOssie03KcMetadata('1', () =>
      generateCatalogResources(pulledForm(cardYaml, ''), SCOPE).entries);
    const byName = new Map(storedEntries.map(e => [e.name, e]));

    fs.writeFileSync(
        path.join(dir, 'catalog.yaml'),
        'scope: semantic-model.test-project.us.commerce_eg\n');
    fs.mkdirSync(groupDir(), {recursive: true});
    fs.writeFileSync(modelFile(), plainYaml);

    const stubCatalog = () => {
      mock.restore();
      spyOn(ApiContext, 'default').mockReturnValue(CTX);
      spyOn(console, 'log').mockImplementation(() => {});
      spyOn(console, 'warn').mockImplementation(() => {});
      const errSpy = spyOn(console, 'error').mockImplementation(() => {});
      spyOn(globalThis, 'fetch').mockImplementation((async () => {
        throw new Error('a test made a network call');
      }) as any);
      passGraphChecks();
      passSourceCheck();
      spyOn(CatalogClient.prototype, 'getEntryGroup').mockResolvedValue({status: 200, result: {name: GROUP}});
      spyOn(CatalogClient.prototype, 'listEntries').mockImplementation(async function*() {
        yield* storedEntries;
      } as any);
      spyOn(CatalogClient.prototype, 'lookupEntry').mockImplementation(async (_p, _l, name) => {
        const found = byName.get(name);
        return found ? {status: 200, result: structuredClone(found)} : {status: 404};
      });
      const create = spyOn(CatalogClient.prototype, 'createEntry').mockResolvedValue({status: 200, result: {} as Entry});
      const update = spyOn(CatalogClient.prototype, 'updateEntry').mockResolvedValue({status: 200, result: {} as Entry});
      return {errSpy, create, update};
    };

    await withOssie03KcMetadata('0', async () => {
      for (const opts of [
        {validateOnly: true, print: true, skipSourceCheck: true},
        {skipSourceCheck: true},
      ]) {
        const {errSpy, create, update} = stubCatalog();
        expect(await push(opts)).toBe(1);
        expect(errors(errSpy)).toContain(
            "relationship 'r_otm': stored 'cardinality' (ONE_TO_MANY) is not supported by this kcmd yet");
        expect(create).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
        expect(record()).toBeUndefined();
      }
    });

    // Enabling the flag afterwards pulls cardinality cleanly (no pendingPush poisoning).
    await withOssie03KcMetadata('1', async () => {
      baseMocks();
      const catalogOn = modelsFromCatalogResources(storedEntries).models[0];
      catalogHolds(catalogOn, listing('t1'));
      expect(await pull()).toBe(0);
      expect(fs.readFileSync(modelFile(), 'utf8')).toContain('cardinality: OneToMany');
      expect(record().pendingPush).toBeUndefined();
      expect(record().kcMetadata).toBe(true);
    });
  });

  test('push refuses stored semantic-extended-metadata when flag is off and invalid extendedMetadata when flag is on', async () => {
    const extType = 'projects/dataplex-types/locations/global/aspectTypes/semantic-extended-metadata';
    const extKey = 'dataplex-types.global.semantic-extended-metadata';
    const plainYaml = `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Customer
    source: ${CUSTOMER_TABLE}
    primary_key: [key]
    fields:
      - {name: key, expression: {sql: c_key, nonportable_dialects: [{dialect: BIGQUERY, expression: c_key}]}}
`;
    const baseModel = withOssie03KcMetadata('0', () => pulledForm(plainYaml, ''));
    const storedWithExt = generateCatalogResources(baseModel, SCOPE).entries;
    storedWithExt.find(e => e.name.endsWith('/entities/Customer'))!
        .aspects![`${extKey}@Schema.key`] = {aspectType: extType, data: {displayName: 'Key'}};
    const byName = new Map(storedWithExt.map(e => [e.name, e]));

    fs.writeFileSync(path.join(dir, 'catalog.yaml'), 'scope: semantic-model.test-project.us.commerce_eg\n');
    fs.mkdirSync(groupDir(), {recursive: true});
    fs.writeFileSync(modelFile(), plainYaml);

    const filterAspects = (entry: Entry, requested?: string[]): Entry => {
      const copy = structuredClone(entry);
      if (!copy.aspects) return copy;
      const names = new Set((requested ?? []).map(a => a.split('/aspectTypes/')[1]).filter(Boolean));
      copy.aspects = Object.fromEntries(Object.entries(copy.aspects).filter(([k, a]) => {
        const ref = k.slice(0, k.includes('@') ? k.indexOf('@') : k.length);
        const bare = a.aspectType?.split('/aspectTypes/')[1];
        return (bare !== undefined && names.has(bare)) || [...names].some(n => ref.endsWith(`.${n}`));
      }));
      return copy;
    };
    const basic = (list: Entry[]): Entry[] => list.map(({aspects: _, ...rest}) => rest);

    await withOssie03KcMetadata('0', async () => {
      for (const opts of [{validateOnly: true, skipSourceCheck: true}, {skipSourceCheck: true}]) {
        offlineMocks();
        const errSpy = spyOn(console, 'error').mockImplementation(() => {});
        passGraphChecks();
        passSourceCheck();
        spyOn(CatalogClient.prototype, 'getEntryGroup').mockResolvedValue({status: 200, result: {name: GROUP}});
        spyOn(CatalogClient.prototype, 'listEntries').mockImplementation(async function*() { yield* basic(storedWithExt); } as any);
        spyOn(CatalogClient.prototype, 'lookupEntry').mockImplementation(async (_p, _l, name, req) => {
          const found = byName.get(name);
          return found ? {status: 200, result: filterAspects(found, req?.aspects)} : {status: 404};
        });
        const create = spyOn(CatalogClient.prototype, 'createEntry').mockResolvedValue({status: 200, result: {} as Entry});
        const update = spyOn(CatalogClient.prototype, 'updateEntry').mockResolvedValue({status: 200, result: {} as Entry});
        const del = spyOn(CatalogClient.prototype, 'deleteEntry').mockResolvedValue({status: 200, result: {} as Entry});
        expect(await push(opts)).toBe(1);
        expect(errors(errSpy)).toContain("field 'Customer.key': stored 'semantic-extended-metadata' is not supported by this kcmd yet");
        expect([create, update, del].map(s => s.mock.calls.length)).toEqual([0, 0, 0]);
        expect(record()).toBeUndefined();
      }
    });

    // Flag on: pushRefusal stops when a steward stores an invalid extendedMetadata property.
    await withOssie03KcMetadata('1', async () => {
      baseMocks();
      catalogHolds(baseModel, listing('t1'));
      expect(await pull()).toBe(0);

      const badEntries = structuredClone(storedWithExt);
      badEntries.find(e => e.name.endsWith('/entities/Customer'))!
          .aspects![`${extKey}@Schema.key`] = {aspectType: extType, data: {extendedMetadata: {unknown_key: 1}}};
      const badByName = new Map(badEntries.map(e => [e.name, e]));
      for (const opts of [{validateOnly: true, skipSourceCheck: true}, {skipSourceCheck: true}]) {
        baseMocks();
        const apply = preflightLists(listing('t2'));
        spyOn(CatalogClient.prototype, 'listEntries').mockImplementation(async function*() { yield* basic(badEntries); } as any);
        spyOn(CatalogClient.prototype, 'lookupEntry').mockImplementation(async (_p, _l, name, req) => {
          const found = badByName.get(name);
          return found ? {status: 200, result: filterAspects(found, req?.aspects)} : {status: 404};
        });
        const errSpy = spyOn(console, 'error').mockImplementation(() => {});
        expect(await push(opts)).toBe(1);
        expect(apply).not.toHaveBeenCalled();
        const msg = errors(errSpy);
        expect(msg).toContain(
            "field 'Customer.key': its stored 'extendedMetadata' has unsupported property 'unknown_key'; fix or remove the aspect in Knowledge Catalog");
        expect(msg).not.toContain('..');
      }
    });
  });

  test('pushRefusal checks downgradeRefusal before pendingPush without reading the catalog', () => withOssie03KcMetadata('0', async () => {
    writeSyncStateSection(dir, GROUP, 'semanticModel', {
      model: 'commerce',
      files: {},
      kcMetadata: true,
      pendingPush: true,
    });
    const state = new SemanticSyncState(dir, SCOPE);
    const readCatalog = mock(async () => undefined);
    for (const [dryRun, prefix] of [
      [false, 'Refusing to push:'],
      [true, 'Dry run: push would refuse:'],
    ] as const) {
      const refusal = await state.pushRefusal(
          listing('t1'), readCatalog, () => undefined, dryRun);
      expect(refusal).toContain(prefix);
      expect(refusal).toContain('Upgrade kcmd to a version that supports it.');
    }
    expect(readCatalog).not.toHaveBeenCalled();
  }));

  test('rejects a non-boolean kcMetadata field in sync-state.json', () => {
    writeSyncStateSection(dir, GROUP, 'semanticModel', {
      model: 'commerce',
      files: {},
      kcMetadata: 'yes',
    });
    expect(() => new SemanticSyncState(dir, SCOPE).record)
        .toThrow('Malformed semantic model sync state');
  });

  test('pull of pre-normalization entries keeps unchanged commented files and warns nothing', async () => {
    const aspectOf = (entries: Entry[], suffix: string, type: string) =>
        entries.find(e => e.name.endsWith(suffix))!.aspects![`dataplex-types.global.${type}`].data!;
    const writeConfig = () => {
      fs.writeFileSync(path.join(dir, 'catalog.yaml'), 'scope: semantic-model.test-project.us.commerce_eg\n');
      fs.mkdirSync(groupDir(), {recursive: true});
    };

    const vanillaText = `# keep-comment\nversion: "0.3.0.dev0"\nname: commerce\nnonportable_extensions:\n  - vendor_name: GOOGLE\n    data:\n      profiles:\n        - name: prod\n          entities:\n            - {name: customers, source: ${CUSTOMER_TABLE}_p, primary_key: ['"EMAIL"'], fields: [{name: id, expression: {sql: c_id}}, {name: email, expression: {sql: c_email}}]}\n          relationships:\n            - {name: self, from_columns: [Email], to_columns: ['"ID"']}\ndatasets:\n  - name: customers\n    source: ${CUSTOMER_TABLE}\n    primary_key: ['"ID"']\n    unique_keys: [[EMAIL]]\n    fields:\n      - {name: id, expression: {sql: c_id}}\n      - {name: email, expression: {sql: c_email}}\nrelationships:\n  - {name: self, from: customers, to: customers, from_columns: ['"EMAIL"'], to_columns: [Id]}\n`;
    const vEntries = structuredClone(generateCatalogResources(loadModels(vanillaText).models[0], SCOPE).entries);
    const vc = aspectOf(vEntries, '/entities/customers', 'semantic-entity');
    vc.primaryKey = {fields: ['"ID"']};
    vc.uniqueConstraints = [{fields: ['EMAIL']}];
    vc.profiles[0].primaryKey = {fields: ['"EMAIL"']};
    const vr = aspectOf(vEntries, '/relationships/self', 'semantic-relationship');
    vr.source.fields = ['"EMAIL"'];
    vr.target.fields = ['Id'];
    vr.profiles[0].sourceFields = ['Email'];
    vr.profiles[0].targetFields = ['"ID"'];

    const googleText = `# keep-comment\nversion: "0.3.0.dev0/google"\nname: commerce\nentities:\n  - name: customers\n    primary_key: [ID]\n    unique_keys: [[Email]]\n    fields:\n      - {name: id}\n      - {name: email}\nrelationships:\n  - {name: self, from: customers, to: customers, from_columns: [EMAIL], to_columns: [Id]}\n`;
    const googleProfile = `# keep-comment\nname: prod\nentities:\n  - name: customers\n    source: ${CUSTOMER_TABLE}\n    primary_key: [Email]\n    fields:\n      - {name: id, expression: {sql: c_id}}\n      - {name: email, expression: {sql: c_email}}\nrelationships:\n  - {name: self, from_columns: [Email], to_columns: [ID]}\n`;
    const gModel = loadModels(googleText, {bindingOptional: true}).models[0];
    gModel.profiles = [loadProfileFile(googleProfile, 'prod')];
    const gEntries = structuredClone(generateCatalogResources(gModel, SCOPE).entries);
    const gc = aspectOf(gEntries, '/entities/customers', 'semantic-entity');
    gc.primaryKey = {fields: ['ID']};
    gc.uniqueConstraints = [{fields: ['Email']}];
    gc.profiles[0].primaryKey = {fields: ['Email']};
    const gr = aspectOf(gEntries, '/relationships/self', 'semantic-relationship');
    gr.source.fields = ['EMAIL'];
    gr.target.fields = ['Id'];
    gr.profiles[0].sourceFields = ['Email'];
    gr.profiles[0].targetFields = ['ID'];

    for (const [entries, localFiles] of [
      [vEntries, [[modelFile(), vanillaText]]],
      [gEntries, [[modelFile(), googleText], [profileFile(), googleProfile]]],
    ] as [Entry[], Array<[string, string]>][]) {
      for (const fresh of [false, true]) {
        fs.rmSync(dir, {recursive: true, force: true});
        fs.mkdirSync(dir, {recursive: true});
        process.chdir(dir);
        writeConfig();
        if (!fresh) {
          for (const [p, text] of localFiles) fs.writeFileSync(p, text);
        }
        baseMocks();
        const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
        const stored = modelsFromCatalogResources(entries).models[0];
        const listed = entries.map(e => ({name: e.name, entryType: e.entryType, updateTime: 't1'} as Entry));
        catalogHolds(stored, listed);
        expect(await pull()).toBe(0);
        const afterFirst = localFiles.map(([p]) => fs.readFileSync(p, 'utf8'));
        expect(await pull()).toBe(0);
        expect(warnSpy.mock.calls).toEqual([]);
        localFiles.forEach(([p, text], i) => {
          const content = fs.readFileSync(p, 'utf8');
          expect(content).toBe(fresh ? afterFirst[i] : text);
          if (fresh) {
            expect(content).toMatch(p === profileFile() ? /primary_key:\n\s+- email/ : /primary_key:\n\s+- id/);
            expect(content).not.toContain('"ID"');
            expect(content).not.toContain('"EMAIL"');
          }
        });
      }
    }
  });
});

describe('reconstructed filename component length safety', () => {
  const shortModelYaml = (name: string) =>
      `version: "0.3.0.dev0/google"\nname: ${name}\nentities:\n` +
      `  - name: Item\n    primary_key: [id]\n    fields:\n      - { name: id, datatype: Integer }\n`;
  const initScope = () =>
      fs.writeFileSync(path.join(dir, 'catalog.yaml'), 'scope: semantic-model.test-project.us.commerce_eg\n');

  test('250-byte model passes push and pull; 251-byte refuses push before catalog writes', async () => {
    const okName = `M${'x'.repeat(249)}`;
    initScope();
    fs.mkdirSync(groupDir(), {recursive: true});
    fs.writeFileSync(path.join(groupDir(), 'short.yaml'), shortModelYaml(okName));
    const applyOk = preflightLists([]);
    listsAfterPush([]);
    expect(await push({deployment: false, skipSourceCheck: true})).toBe(0);
    expect(applyOk).toHaveBeenCalledTimes(1);

    fs.rmSync(path.join(groupDir(), 'short.yaml'));
    fs.rmSync(path.join(dir, '.kcmd'), {recursive: true, force: true});
    baseMocks();
    catalogHolds(loadModels(shortModelYaml(okName), {bindingOptional: true}).models[0], []);
    expect(await pull()).toBe(0);
    expect(fs.existsSync(path.join(groupDir(), `${okName}.yaml`))).toBe(true);

    const badName = `M${'x'.repeat(250)}`;
    fs.rmSync(path.join(groupDir(), `${okName}.yaml`));
    fs.writeFileSync(path.join(groupDir(), 'short.yaml'), shortModelYaml(badName));
    for (const opts of [
      {deployment: false, skipSourceCheck: true},
      {deployment: false, skipSourceCheck: true, validateOnly: true},
    ]) {
      offlineMocks();
      const preflight = spyOn(kc, 'preflightKnowledgeCatalog');
      const apply = spyOn(kc, 'applyKnowledgeCatalog');
      const errSpy = spyOn(console, 'error').mockImplementation(() => {});
      expect(await push(opts)).toBe(1);
      expect(preflight).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
      expect(errors(errSpy)).toContain('256 UTF-8 bytes long');
      expect(errors(errSpy)).toContain('at most 255 bytes');
    }
  });

  test('pull rejects stored 500-char model, overlong profile, and overlong overview with zero files written', async () => {
    initScope();
    fs.mkdirSync(groupDir(), {recursive: true});
    const cases = [
      {name: `M${'x'.repeat(499)}`, bytes: 505},
      {name: `M${'x'.repeat(250)}`, bytes: 256},
      {name: `M${'x'.repeat(199)}`, profile: `p${'y'.repeat(41)}`, bytes: 256},
      {name: `M${'x'.repeat(243)}`, overviewId: `M${'x'.repeat(243)}`, bytes: 256},
    ];
    for (const c of cases) {
      baseMocks();
      const m = loadModels(shortModelYaml(c.name), {bindingOptional: true}).models[0];
      if (c.profile) m.profiles = [{name: c.profile, entities: [], relationships: []}];
      catalogHolds(m, [], c.overviewId ? new Map([[c.overviewId, {content: 'Hi'}]]) : undefined);
      const errSpy = spyOn(console, 'error').mockImplementation(() => {});
      expect(await pull({forceRemove: true})).toBe(1);
      expect(errors(errSpy)).toContain(`${c.bytes} UTF-8 bytes long`);
      expect(errors(errSpy)).not.toContain('ENAMETOOLONG');
      expect(fs.readdirSync(groupDir())).toEqual([]);
    }
  });

  test('kcmd import and kcmd owl import refuse overlong output filenames without raw ENAMETOOLONG', async () => {
    initScope();
    const badName = `M${'x'.repeat(250)}`;
    const firstParty = path.join(dir, 'short.yaml');
    fs.writeFileSync(firstParty, shortModelYaml(badName));
    const thirdPartyBare = path.join(dir, 'vanilla-bare.yaml');
    fs.writeFileSync(
        thirdPartyBare,
        `version: "0.3.0.dev0"\nname: ${badName}\ndatasets:\n` +
            `  - { name: Item, source: item, fields: [{ name: id, expression: { sql: id } }] }\n`);
    const thirdPartyValid = path.join(dir, 'vanilla-valid.yaml');
    fs.writeFileSync(
        thirdPartyValid,
        `version: "0.3.0.dev0"\nname: ${badName}\ndatasets:\n` +
            `  - { name: Item, source: bigquery.googleapis.com/projects/p/datasets/d/tables/item, primary_key: [id], fields: [{ name: id, expression: { sql: id, nonportable_dialects: [{ dialect: BIGQUERY, expression: id }] } }] }\n`);
    const ttlPath = path.join(dir, `${badName}.ttl`);
    fs.writeFileSync(ttlPath, '@prefix owl: <http://www.w3.org/2002/07/owl#> .\n<http://ex.org/Item> a owl:Class .\n');

    for (const run of [
      () => importModel(firstParty, {input: 'first-party', flavor: 'google'}),
      () => importModel(thirdPartyBare, {flavor: 'google'}),
      () => importModel(thirdPartyValid, {flavor: 'google'}),
      () => owl('import', ttlPath, {}),
    ]) {
      offlineMocks();
      const logSpy = spyOn(console, 'log').mockImplementation(() => {});
      const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
      const errSpy = spyOn(console, 'error').mockImplementation(() => {});
      expect(await run()).toBe(1);
      expect(errors(logSpy)).not.toContain('converted ');
      expect(errors(errSpy)).toContain('256 UTF-8 bytes long');
      expect(errors(errSpy)).not.toContain('ENAMETOOLONG');
      expect(errors(errSpy)).not.toContain(badName);
      // Overlong failure is not duplicated as both a Warning and an Error.
      expect(warnSpy.mock.calls.map(c => c.join(' ')).join('\n')).not.toContain('256 UTF-8 bytes long');
      expect(fs.existsSync(groupDir())).toBe(false);
    }

    // Missing catalog.yaml also rejects kcmd owl import before printing the converted summary.
    fs.rmSync(path.join(dir, 'catalog.yaml'));
    offlineMocks();
    const logMissing = spyOn(console, 'log').mockImplementation(() => {});
    const errMissing = spyOn(console, 'error').mockImplementation(() => {});
    expect(await owl('import', ttlPath, {})).toBe(1);
    expect(errors(logMissing)).not.toContain('converted ');
    expect(errors(errMissing)).toContain('there is no catalog.yaml');
    initScope();

    // Explicit short --out writes the file with exit 0 and warns consistently for both bare 3P import and owl import.
    for (const [label, run, outFile] of [
      ['bare 3P import --out', (out: string) => importModel(thirdPartyBare, {flavor: 'google', out}), path.join(dir, 'out-bare.yaml')],
      ['valid 3P import --out', (out: string) => importModel(thirdPartyValid, {flavor: 'google', out}), path.join(dir, 'out-valid.yaml')],
      ['owl import --out', (out: string) => owl('import', ttlPath, {out}), path.join(dir, 'out-owl.yaml')],
    ] as const) {
      offlineMocks();
      const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
      const errSpy = spyOn(console, 'error').mockImplementation(() => {});
      expect(await run(outFile), label).toBe(0);
      expect(errors(errSpy)).toBe('');
      expect(fs.existsSync(outFile)).toBe(true);
      const warns = warnSpy.mock.calls.map(c => c.join(' ')).filter(w => w.includes('256 UTF-8 bytes long'));
      expect(warns, label).toHaveLength(1);
    }

    // Explicit overlong --out path fails cleanly and names it as an output path, not reconstructed.
    // On valid-source 3P imports, --out <dir> and --out <overlong.yaml> deduplicate the warning,
    // while an overlong parent directory for a short file keeps the separate model-name warning.
    const overlongOut = path.join(dir, `${badName}.yaml`);
    const outDir = path.join(dir, 'outdir');
    for (const [label, run] of [
      ['bare 3P --out overlong', () => importModel(thirdPartyBare, {flavor: 'google', out: overlongOut})],
      ['valid 3P --out overlong', () => importModel(thirdPartyValid, {flavor: 'google', out: overlongOut})],
      ['valid 3P --out dir', () => importModel(thirdPartyValid, {flavor: 'google', out: outDir})],
      ['owl --out overlong', () => owl('import', ttlPath, {out: overlongOut})],
    ] as const) {
      offlineMocks();
      const logSpy = spyOn(console, 'log').mockImplementation(() => {});
      const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
      const errSpy = spyOn(console, 'error').mockImplementation(() => {});
      expect(await run(), label).toBe(1);
      expect(errors(logSpy), label).not.toContain('converted ');
      expect(errors(errSpy), label).toContain('of output path');
      expect(errors(errSpy), label).not.toContain('reconstructed');
      expect(warnSpy.mock.calls.map(c => c.join(' ')).join('\n'), label)
          .not.toContain('256 UTF-8 bytes long');
    }

    // Overlong directory segment with a short filename keeps the model-name warning alongside the directory error.
    offlineMocks();
    const warnDir = spyOn(console, 'warn').mockImplementation(() => {});
    const errDir = spyOn(console, 'error').mockImplementation(() => {});
    expect(await importModel(thirdPartyValid, {
      flavor: 'google', out: path.join(dir, 'd'.repeat(260), 'short.yaml'),
    })).toBe(1);
    expect(errors(errDir)).toContain('260 UTF-8 bytes long');
    expect(warnDir.mock.calls.map(c => c.join(' ')).join('\n')).toContain('256 UTF-8 bytes long');

    // Without --out, overlong reconstructed filenames fail BEFORE otherModelFiles
    // (both when the input sits in the entry group as short.yaml and when the
    // entry group already holds another model) so advice never fails when followed.
    fs.mkdirSync(groupDir(), {recursive: true});
    const inGroupInput = path.join(groupDir(), 'short.yaml');
    fs.writeFileSync(inGroupInput, fs.readFileSync(thirdPartyValid, 'utf8'));
    offlineMocks();
    const warnInGroup = spyOn(console, 'warn').mockImplementation(() => {});
    const errInGroup = spyOn(console, 'error').mockImplementation(() => {});
    expect(await importModel(inGroupInput, {flavor: 'google'})).toBe(1);
    expect(errors(errInGroup)).toContain('256 UTF-8 bytes long');
    expect(errors(errInGroup)).not.toContain('Move the input');
    expect(errors(errInGroup)).not.toContain(badName);
    expect(warnInGroup.mock.calls.map(c => c.join(' ')).join('\n')).not.toContain('256 UTF-8 bytes long');
    fs.rmSync(inGroupInput);

    const existing = path.join(groupDir(), 'existing.yaml');
    fs.writeFileSync(existing, shortModelYaml('existing'));
    offlineMocks();
    const warnExisting = spyOn(console, 'warn').mockImplementation(() => {});
    const errExisting = spyOn(console, 'error').mockImplementation(() => {});
    expect(await importModel(thirdPartyValid, {flavor: 'google'})).toBe(1);
    expect(errors(errExisting)).toContain('256 UTF-8 bytes long');
    expect(errors(errExisting)).not.toContain('already holds another model');
    expect(warnExisting.mock.calls.map(c => c.join(' ')).join('\n')).not.toContain('256 UTF-8 bytes long');
    fs.rmSync(existing);

    // First-party vanilla-to-Google import with an overlong profile filename
    // and --out <file>.yaml reports the 255-byte limit instead of advising --out <dir>.
    const multiInput = path.join(dir, 'vanilla-multi.yaml');
    const longStem = `M${'x'.repeat(244)}`; // M245.yaml = 250B, M245.profile.prod.yaml = 263B
    fs.writeFileSync(
        multiInput,
        `version: "0.3.0.dev0"\nname: ${longStem}\ndatasets:\n` +
            `  - { name: Item, source: bigquery.googleapis.com/projects/p/datasets/d/tables/item, primary_key: [id], fields: [{ name: id, expression: { sql: id, nonportable_dialects: [{ dialect: BIGQUERY, expression: id }] } }] }\n` +
            `nonportable_extensions:\n  - vendor_name: GOOGLE\n    data:\n      profiles:\n        - name: prod\n          entities: []\n`);
    offlineMocks();
    const warnMulti = spyOn(console, 'warn').mockImplementation(() => {});
    const errMulti = spyOn(console, 'error').mockImplementation(() => {});
    expect(await importModel(multiInput, {input: 'first-party', flavor: 'google', out: path.join(dir, 'short.yaml')})).toBe(1);
    expect(errors(errMulti)).toContain('263 UTF-8 bytes long');
    expect(errors(errMulti)).not.toContain('name a directory instead');
    expect(errors(errMulti)).not.toContain(longStem);
    expect(warnMulti.mock.calls.map(c => c.join(' ')).join('\n')).not.toContain('263 UTF-8 bytes long');
  });

  test('short-stem Google model with sibling profile reports 255-byte limit instead of impossible rename advice', async () => {
    initScope();
    fs.mkdirSync(groupDir(), {recursive: true});
    const profYaml = 'name: prod\nentities: []\n';
    for (const [name, expectedBytes] of [
      [`M${'x'.repeat(244)}`, 263], // M245.yaml = 250B, M245.profile.prod.yaml = 263B
      [`M${'x'.repeat(250)}`, 256], // M251.yaml = 256B
    ] as const) {
      const mPath = path.join(groupDir(), 'short.yaml');
      const pPath = path.join(groupDir(), 'short.profile.prod.yaml');
      fs.writeFileSync(mPath, shortModelYaml(name));
      fs.writeFileSync(pPath, profYaml);

      for (const [label, run] of [
        ['push --validate-only', () => push({validateOnly: true, deployment: false, skipSourceCheck: true})],
        ['import --input first-party', () => importModel(mPath, {input: 'first-party', flavor: 'google'})],
      ] as const) {
        offlineMocks();
        const errSpy = spyOn(console, 'error').mockImplementation(() => {});
        const logSpy = spyOn(console, 'log').mockImplementation(() => {});
        expect(await run(), `${name.length} ${label}`).toBe(1);
        const out = [errors(errSpy), errors(logSpy)].join('\n');
        expect(out, `${name.length} ${label}`).toContain(`${expectedBytes} UTF-8 bytes long`);
        expect(out, `${name.length} ${label}`).not.toContain('name the model file and its profile files after');
      }
      offlineMocks();
      await expect(profiles({})).rejects.toThrow(`${expectedBytes} UTF-8 bytes long`);
    }

    // A vanilla 0.3.0.dev0 short-stem model with a stray sibling profile reports
    // vanillaSiblingError instead of a Google-flavor reconstructed profile filename error.
    const m245 = `M${'x'.repeat(244)}`;
    const mPath = path.join(groupDir(), 'short.yaml');
    const pPath = path.join(groupDir(), 'short.profile.prod.yaml');
    fs.writeFileSync(
        mPath,
        `version: "0.3.0.dev0"\nname: ${m245}\ndatasets:\n` +
            `  - { name: Item, source: bigquery.googleapis.com/projects/p/datasets/d/tables/item, primary_key: [id], fields: [{ name: id, expression: { sql: id } }] }\n`);
    fs.writeFileSync(pPath, profYaml);
    offlineMocks();
    const errPush = spyOn(console, 'error').mockImplementation(() => {});
    expect(await push({validateOnly: true, deployment: false, skipSourceCheck: true})).toBe(1);
    expect(errors(errPush)).toContain('sibling profile files are Google-flavor only');
    expect(errors(errPush)).not.toContain('263 UTF-8 bytes long');
    offlineMocks();
    await expect(profiles({})).rejects.toThrow('sibling profile files are Google-flavor only');
    offlineMocks();
    const errImp = spyOn(console, 'error').mockImplementation(() => {});
    expect(await importModel(mPath, {input: 'first-party', flavor: 'google'})).toBe(1);
    expect(errors(errImp)).toContain('sibling profile files are Google-flavor only');
  });

  test('pull staleLocal refusal does not advise an overlong >255-byte profile rename and following advice succeeds', async () => {
    initScope();
    fs.mkdirSync(groupDir(), {recursive: true});
    const m245 = `M${'x'.repeat(244)}`;
    const shortM = path.join(groupDir(), 'short.yaml');
    const shortP = path.join(groupDir(), 'short.profile.prod.yaml');
    fs.writeFileSync(shortM, shortModelYaml(m245));
    fs.writeFileSync(shortP, 'name: prod\nentities: []\n');
    const remote = loadModels(shortModelYaml(m245), {bindingOptional: true}).models[0];

    baseMocks();
    catalogHolds(remote, []);
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    expect(await pull()).toBe(1);
    const msg = errors(errSpy);
    expect(msg).toContain("delete 'short.profile.prod.yaml'");
    expect(msg).toContain(`rename 'short.yaml' to '${m245}.yaml'`);
    expect(msg).not.toContain(`${m245}.profile.prod.yaml`);
    expect(msg).not.toContain('to keep');

    // Follow the advised choice on disk and confirm pull succeeds cleanly.
    fs.rmSync(shortP);
    fs.renameSync(shortM, path.join(groupDir(), `${m245}.yaml`));
    baseMocks();
    catalogHolds(remote, []);
    expect(await pull()).toBe(0);
  });

  test('pull conflict copies and deletion notes cap filenames to 255 UTF-8 bytes and resolve cleanly', async () => {
    initScope();
    // 255-byte model file (250 + 5), 255-byte profile file (200 + 9 + 41 + 5), and 255-byte overview (243 + 12).
    const model250 = `M${'x'.repeat(249)}`;
    const base250 = loadModels(shortModelYaml(model250), {bindingOptional: true}).models[0];
    baseMocks();
    catalogHolds(base250, listing('t1'));
    expect(await pull()).toBe(0);

    const local250 = path.join(groupDir(), `${model250}.yaml`);
    fs.writeFileSync(local250, fs.readFileSync(local250, 'utf8') + '\ndescription: local edit\n');
    const remote250 = {...base250, description: 'remote edit'};
    baseMocks();
    catalogHolds(remote250, listing('t2'));
    const err250 = spyOn(console, 'error').mockImplementation(() => {});
    expect(await pull()).toBe(1);
    const msg250 = errors(err250);
    expect(msg250).not.toContain('ENAMETOOLONG');
    const copyMatch = msg250.match(/\.kcmd\/conflicts\/semantic-model\/\S+\.remote\.yaml/);
    expect(copyMatch).not.toBeNull();
    const copyPath = path.join(dir, copyMatch![0]);
    expect(Buffer.byteLength(path.basename(copyPath), 'utf8')).toBeLessThanOrEqual(255);
    expect(fs.existsSync(copyPath)).toBe(true);
    expect(fs.readFileSync(copyPath, 'utf8')).toContain('remote edit');

    // Follow-the-advice resolution: delete the conflict copy and re-run kcmd pull.
    fs.rmSync(copyPath);
    baseMocks();
    catalogHolds(remote250, listing('t2'));
    expect(await pull()).toBe(0);
    expect(record().files[Object.keys(record().files)[0]].conflict).toBeUndefined();

    // 255-byte profile remote-deletion note + 255-byte overview conflict copy.
    fs.rmSync(groupDir(), {recursive: true, force: true});
    fs.rmSync(path.join(dir, '.kcmd'), {recursive: true, force: true});
    const model200 = `M${'x'.repeat(199)}`;
    const prof41 = `p${'y'.repeat(40)}`;
    const baseProf = loadModels(shortModelYaml(model200), {bindingOptional: true}).models[0];
    baseProf.profiles = [{name: prof41, entities: [], relationships: []}];
    baseMocks();
    catalogHolds(baseProf, listing('t1'));
    expect(await pull()).toBe(0);

    const localProf = path.join(groupDir(), `${model200}.profile.${prof41}.yaml`);
    fs.writeFileSync(localProf, fs.readFileSync(localProf, 'utf8') + '\n# local profile edit\n');
    const remoteNoProf = loadModels(shortModelYaml(model200), {bindingOptional: true}).models[0];
    baseMocks();
    catalogHolds(remoteNoProf, listing('t2'));
    const errProf = spyOn(console, 'error').mockImplementation(() => {});
    expect(await pull()).toBe(1);
    const noteMatch = errors(errProf).match(/\.kcmd\/conflicts\/semantic-model\/\S+\.remote\.yaml/);
    expect(noteMatch).not.toBeNull();
    const notePath = path.join(dir, noteMatch![0]);
    expect(Buffer.byteLength(path.basename(notePath), 'utf8')).toBeLessThanOrEqual(255);
    expect(fs.readFileSync(notePath, 'utf8')).toContain('was deleted in Knowledge Catalog');
    fs.rmSync(notePath);
    baseMocks();
    catalogHolds(remoteNoProf, listing('t2'));
    expect(await pull()).toBe(0);

    // 255-byte overview sidecar conflict.
    fs.rmSync(groupDir(), {recursive: true, force: true});
    fs.rmSync(path.join(dir, '.kcmd'), {recursive: true, force: true});
    const model243 = `M${'x'.repeat(242)}`;
    const base243 = loadModels(shortModelYaml(model243), {bindingOptional: true}).models[0];
    baseMocks();
    catalogHolds(base243, listing('t1'), new Map([[model243, {content: 'Base overview'}]]));
    expect(await pull()).toBe(0);

    const localOv = path.join(groupDir(), `${model243}.overview.md`);
    fs.writeFileSync(localOv, 'Local overview edit\n');
    baseMocks();
    catalogHolds(base243, listing('t2'), new Map([[model243, {content: 'Remote overview edit'}]]));
    const errOv = spyOn(console, 'error').mockImplementation(() => {});
    expect(await pull()).toBe(1);
    const ovMatch = errors(errOv).match(/\.kcmd\/conflicts\/semantic-model\/\S+\.remote\.md/);
    expect(ovMatch).not.toBeNull();
    const ovCopy = path.join(dir, ovMatch![0]);
    expect(Buffer.byteLength(path.basename(ovCopy), 'utf8')).toBeLessThanOrEqual(255);
    expect(fs.readFileSync(ovCopy, 'utf8')).toContain('Remote overview edit');
    fs.rmSync(ovCopy);
    baseMocks();
    catalogHolds(base243, listing('t2'), new Map([[model243, {content: 'Remote overview edit'}]]));
    expect(await pull()).toBe(0);
  });
});

describe('sync recovery and staleLocal safety (b/601548256..b/601549598)', () => {
  const writeCorruptSyncState = (content: string) => {
    const file = syncStatePath(dir);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, content, 'utf8');
  };

  test('b/601548256: corrupt sync-state recovery wording distinguishes OKF, semantic, and split workspaces under flag off and on', async () => {
    // OKF keeps its existing preservation wording.
    writeCorruptSyncState('{bad json');
    expect(() => readSyncState(dir, GROUP))
        .toThrow(/locally edited files that differ from Knowledge Catalog will be preserved and reported as conflicts/);
    expect(() => writeSyncStateSection(
        dir, GROUP, 'semanticModel', {model: 'commerce', files: {}}, 'semantic'))
        .toThrow(/Back up any locally edited model, profile, and overview files first/);
    expect(() => writeSyncStateSection(dir, GROUP, 'entries', {}, 'split'))
        .toThrow(/OKF bundle files are preserved as conflicts, whereas semantic model files are overwritten/);

    for (const flag of ['0', '1'] as const) {
      await withOssie03KcMetadata(flag, async () => {
        // Pure semantic workspace: push and pull both advise backing up first and warn pull overwrites.
        writeWorkspace();
        writeCorruptSyncState('{bad json');
        baseMocks();
        preflightLists(listing('t1'));
        const preflightSpy = spyOn(kc, 'preflightKnowledgeCatalog');
        const errPush = spyOn(console, 'error').mockImplementation(() => {});
        expect(await push({})).toBe(1);
        expect(preflightSpy).not.toHaveBeenCalled();
        const pushMsg = errors(errPush);
        expect(pushMsg).toContain('Back up any locally edited model, profile, and overview files first');
        expect(pushMsg).toContain("Without sync state, semantic 'kcmd pull' overwrites local files with Knowledge Catalog's version.");
        expect(pushMsg).not.toContain('will be preserved and reported as conflicts');

        baseMocks();
        catalogHolds(MODEL, listing('t1'));
        await expect(pull()).rejects.toThrow(
            /Back up any locally edited model, profile, and overview files first[\s\S]*overwrites local files/);

        // Corrupt sync state must fail before --force-remove deletes stale local files
        // under both KCMD_OSSIE_0_3_KC_METADATA=0 and =1.
        const stalePath = path.join(groupDir(), 'mysales.yaml');
        fs.writeFileSync(stalePath, MODEL_YAML);
        baseMocks();
        catalogHolds(MODEL, listing('t1'));
        await expect(pull({forceRemove: true})).rejects.toThrow(
            /Back up any locally edited model, profile, and overview files first/);
        expect(fs.existsSync(stalePath)).toBe(true);
        fs.rmSync(stalePath, {force: true});

        // Split context-set workspace: both semantic-leg corruption and OKF-leg corruption use split wording.
        fs.writeFileSync(
            path.join(dir, 'catalog.yaml'),
            'scope: context-set.test-project.us.commerce_eg\n');
        fs.mkdirSync(path.join(dir, 'bundle'), {recursive: true});
        writeCorruptSyncState('{bad json');
        baseMocks();
        const errSplitPush = spyOn(console, 'error').mockImplementation(() => {});
        expect(await push({})).toBe(1);
        const splitPushMsg = errors(errSplitPush);
        expect(splitPushMsg).toContain('Back up any locally edited semantic model, profile, and overview files first');
        expect(splitPushMsg).toContain('OKF bundle files are preserved as conflicts, whereas semantic model files are overwritten');

        // Malformed OKF entries section with valid semanticModel hits OKF leg in split workspace,
        // and must fail before pullSemanticModel deletes stale files or writes pulled files.
        writeCorruptSyncState(JSON.stringify({
          version: 1,
          entryGroup: GROUP,
          semanticModel: {model: 'commerce', files: {}},
          entries: 'broken',
        }));
        baseMocks();
        const errSplitOkf = spyOn(console, 'error').mockImplementation(() => {});
        expect(await push({})).toBe(1);
        expect(errors(errSplitOkf)).toContain(
            'OKF bundle files are preserved as conflicts, whereas semantic model files are overwritten');

        fs.rmSync(modelFile(), {force: true});
        fs.writeFileSync(stalePath, MODEL_YAML);
        baseMocks();
        catalogHolds(MODEL, listing('t1'));
        await expect(pull({forceRemove: true})).rejects.toThrow(
            /OKF bundle files are preserved as conflicts, whereas semantic model files are overwritten/);
        expect(fs.existsSync(stalePath)).toBe(true);
        expect(fs.existsSync(modelFile())).toBe(false);
        fs.rmSync(stalePath, {force: true});
      });
    }
  });

  test('b/601548193: deleting conflict copy does not resolve against an unseen W2 push or recreated/deleted file', async () => {
    const CHANGED2 = pulledForm(MODEL_YAML.replace(
        '  - name: Customer\n', '  - name: Customer\n    description: Unseen W2 push.\n'));

    for (const flag of ['0', '1'] as const) {
      await withOssie03KcMetadata(flag, async () => {
        fs.rmSync(dir, {recursive: true, force: true});
        fs.mkdirSync(dir, {recursive: true});
        process.chdir(dir);

        // 1. Model file conflict against CHANGED, then W2 pushes unseen CHANGED2.
        writeWorkspace();
        baseMocks();
        catalogHolds(MODEL, listing('t1'));
        expect(await pull()).toBe(0);

        const edited = describedLocally(fs.readFileSync(modelFile(), 'utf8'));
        fs.writeFileSync(modelFile(), edited);
        baseMocks();
        catalogHolds(CHANGED, listing('t2'));
        expect(await pull()).toBe(1);
        expect(record().files[MODEL_PATH].conflictRemoteDigest).toBe(digestOf(CHANGED));
        expect(fs.readFileSync(conflictCopy(), 'utf8')).toContain('A buyer.');

        // W1 resolves against CHANGED and deletes .remote.yaml, while W2 pushes CHANGED2.
        fs.rmSync(conflictCopy());
        baseMocks();
        catalogHolds(CHANGED2, listing('t3'));
        expect(await pull()).toBe(1);
        expect(fs.readFileSync(modelFile(), 'utf8')).toBe(edited);
        expect(fs.readFileSync(conflictCopy(), 'utf8')).toContain('Unseen W2 push.');
        expect(record().files[MODEL_PATH].conflictRemoteDigest).toBe(digestOf(CHANGED2));

        // Push still refuses because catalog holds unseen CHANGED2.
        baseMocks();
        const blocked = preflightLists(listing('t3'));
        catalogHolds(CHANGED2, listing('t3'));
        expect(await push({})).toBe(1);
        expect(blocked).not.toHaveBeenCalled();

        // Deleting the updated .remote.yaml while catalog stays at CHANGED2 resolves cleanly.
        fs.rmSync(conflictCopy());
        baseMocks();
        catalogHolds(CHANGED2, listing('t3'));
        expect(await pull()).toBe(0);
        expect(record().files[MODEL_PATH].conflict).toBeUndefined();
        expect(record().files[MODEL_PATH].conflictRemoteDigest).toBeUndefined();
        baseMocks();
        const apply = preflightLists(listing('t3'));
        listsAfterPush(listing('t4'));
        expect(await push({})).toBe(0);
        expect(apply).toHaveBeenCalledTimes(1);

        // 2. Deleted-then-recreated overview sidecar conflict.
        const ovPath = path.join(groupDir(), 'commerce.overview.md');
        const ovRel = 'catalog/EntryGroups/commerce_eg/commerce.overview.md';
        const ovCopy = path.join(
            dir, '.kcmd', 'conflicts', 'semantic-model', 'catalog', 'EntryGroups',
            'commerce_eg', 'commerce.overview.remote.md');
        baseMocks();
        catalogHolds(MODEL, listing('t5'), new Map([['commerce', {content: 'Base ov.\n'}]]));
        expect(await pull()).toBe(0);

        fs.writeFileSync(ovPath, 'Local ov edit.\n');
        baseMocks();
        catalogHolds(MODEL, listing('t6'), new Map());
        expect(await pull()).toBe(1);
        expect(record().files[ovRel].remoteDeleted).toBe(true);
        expect(record().files[ovRel].conflictRemoteDigest).toBeUndefined();
        expect(fs.readFileSync(ovCopy, 'utf8')).toContain('was deleted in Knowledge Catalog');

        // W1 deletes the deletion note, while W2 recreates the overview with unseen content.
        fs.rmSync(ovCopy);
        baseMocks();
        catalogHolds(MODEL, listing('t7'), new Map([['commerce', {content: 'Recreated by W2.\n'}]]));
        expect(await pull()).toBe(1);
        expect(fs.readFileSync(ovPath, 'utf8')).toBe('Local ov edit.\n');
        expect(fs.readFileSync(ovCopy, 'utf8')).toContain('Recreated by W2.');
        expect(record().files[ovRel].remoteDeleted).toBeUndefined();
        expect(record().files[ovRel].conflictRemoteDigest).toBeDefined();

        // Push still refuses against recreated overview.
        baseMocks();
        const blockedOv = preflightLists(listing('t7'));
        catalogHolds(MODEL, listing('t7'), new Map([['commerce', {content: 'Recreated by W2.\n'}]]));
        expect(await push({})).toBe(1);
        expect(blockedOv).not.toHaveBeenCalled();

        // 3. Reverse symmetry: profile content conflict then W2 deletes profile.
        //    Clean up the unresolved overview conflict from step 2 first.
        fs.rmSync(ovPath);
        fs.rmSync(ovCopy);
        const profCopy = conflictCopy('commerce.profile.prod');
        baseMocks();
        catalogHolds(MODEL, listing('t8'));
        expect(await pull()).toBe(0);
        fs.writeFileSync(profileFile(), fs.readFileSync(profileFile(), 'utf8') + '\n# local prof\n');
        baseMocks();
        catalogHolds(REBOUND, listing('t9'));
        expect(await pull()).toBe(1);
        expect(record().files[PROFILE_PATH].conflictRemoteDigest).toBe(
            digestOf(REBOUND, 'commerce.profile.prod.yaml'));
        fs.rmSync(profCopy);
        baseMocks();
        catalogHolds(UNPROFILED, listing('t10'));
        expect(await pull()).toBe(1);
        expect(record().files[PROFILE_PATH].remoteDeleted).toBe(true);
        expect(record().files[PROFILE_PATH].conflictRemoteDigest).toBeUndefined();
        expect(fs.readFileSync(profCopy, 'utf8')).toContain('was deleted in Knowledge Catalog');
        // 4. Active conflict bypasses planPull's `unmoved` fast-path even when
        //    listed timestamps match base.entries, and reverting the catalog to
        //    rec.remoteDigest clears conflict flags and `.remote.*` while
        //    preserving local edits.
        fs.rmSync(dir, {recursive: true, force: true});
        fs.mkdirSync(dir, {recursive: true});
        process.chdir(dir);
        writeWorkspace();
        baseMocks();
        catalogHolds(MODEL, listing('t1'));
        expect(await pull()).toBe(0);
        const edited4 = describedLocally(fs.readFileSync(modelFile(), 'utf8'));
        fs.writeFileSync(modelFile(), edited4);
        baseMocks();
        catalogHolds(CHANGED, listing('t2'));
        expect(await pull()).toBe(1);
        expect(record().entries).toEqual(entryTimes(listing('t1')));
        // Delete .remote.yaml and pull unseen CHANGED2 with t1 timestamps
        // (matching base.entries): !hasConflict forces live digest check.
        fs.rmSync(conflictCopy());
        baseMocks();
        catalogHolds(CHANGED2, listing('t1'));
        expect(await pull()).toBe(1);
        expect(fs.readFileSync(conflictCopy(), 'utf8')).toContain('Unseen W2 push.');
        expect(record().files[MODEL_PATH].conflictRemoteDigest).toBe(digestOf(CHANGED2));
        // pushRefusal must also bypass nothingMoved while a conflict is active,
        // even when listed timestamps still match base.entries (t1).
        baseMocks();
        const blockedAtT1 = preflightLists(listing('t1'));
        catalogHolds(CHANGED2, listing('t1'));
        expect(await push({})).toBe(1);
        expect(blockedAtT1).not.toHaveBeenCalled();
        // Catalog reverts to MODEL (matching rec.remoteDigest): clears conflict
        // flag, conflictRemoteDigest, and .remote.yaml while keeping edited4.
        baseMocks();
        catalogHolds(MODEL, listing('t1'));
        expect(await pull()).toBe(0);
        expect(record().files[MODEL_PATH].conflict).toBeUndefined();
        expect(record().files[MODEL_PATH].conflictRemoteDigest).toBeUndefined();
        expect(fs.existsSync(conflictCopy())).toBe(false);
        expect(fs.readFileSync(modelFile(), 'utf8')).toBe(edited4);

        // 5. Orphan conflict-revert cleanup: both sides add a profile (conflict
        //    with no base remoteDigest), then catalog drops it back to base.
        fs.rmSync(dir, {recursive: true, force: true});
        fs.mkdirSync(dir, {recursive: true});
        process.chdir(dir);
        writeWorkspace(UNPROFILED);
        baseMocks();
        catalogHolds(UNPROFILED, listing('t1'));
        expect(await pull()).toBe(0);
        const localProf = PROD_PROFILE.replaceAll('cust_key', 'cust_local');
        fs.writeFileSync(profileFile(), localProf);
        baseMocks();
        catalogHolds(MODEL, listing('t2'));
        expect(await pull()).toBe(1);
        expect(record().files[PROFILE_PATH].conflict).toBe(true);
        expect(record().files[PROFILE_PATH].remoteDigest).toBeUndefined();
        expect(fs.existsSync(conflictCopy('commerce.profile.prod'))).toBe(true);
        // Catalog reverts to UNPROFILED: clears conflict and .remote.yaml while
        // preserving the local profile file.
        baseMocks();
        catalogHolds(UNPROFILED, listing('t3'));
        expect(await pull()).toBe(0);
        expect(record().files[PROFILE_PATH].conflict).toBeUndefined();
        expect(record().files[PROFILE_PATH].conflictRemoteDigest).toBeUndefined();
        expect(fs.existsSync(conflictCopy('commerce.profile.prod'))).toBe(false);
        expect(fs.readFileSync(profileFile(), 'utf8')).toBe(localProf);
      });
    }

    // Schema validation rejects non-string conflictRemoteDigest.
    writeSyncStateSection(dir, GROUP, 'semanticModel', {
      model: 'commerce',
      files: {[MODEL_PATH]: {conflict: true, conflictRemoteDigest: 123}},
    });
    expect(() => new SemanticSyncState(dir, SCOPE).record)
        .toThrow('Malformed semantic model sync state');
  });

  test('b/601549183: local edits saved during an in-flight push are preserved on the next pull', async () => {
    for (const flag of ['0', '1'] as const) {
      await withOssie03KcMetadata(flag, async () => {
        fs.rmSync(dir, {recursive: true, force: true});
        fs.mkdirSync(dir, {recursive: true});
        process.chdir(dir);

        const ovPath = path.join(groupDir(), 'commerce.overview.md');
        const ovRel = 'catalog/EntryGroups/commerce_eg/commerce.overview.md';
        const extraOv = path.join(groupDir(), 'commerce', 'entities', 'Customer.overview.md');
        writeWorkspace();
        fs.writeFileSync(ovPath, 'Initial overview.\n');
        baseMocks();
        catalogHolds(MODEL, listing('t1'), new Map([['commerce', {content: 'Initial overview.\n'}]]));
        expect(await pull()).toBe(0);

        const pushedModel = fs.readFileSync(modelFile(), 'utf8') + '\n# pushed\n';
        const pushedProfile = fs.readFileSync(profileFile(), 'utf8') + '\n# pushed prof\n';
        const pushedOv = 'Pushed overview.\n';
        fs.writeFileSync(modelFile(), pushedModel);
        fs.writeFileSync(profileFile(), pushedProfile);
        fs.writeFileSync(ovPath, pushedOv);

        const unsentModel = pushedModel + '# unsent edit during push\n';
        const unsentProfile = pushedProfile + '# unsent prof edit during push\n';
        const unsentOv = 'Unsent overview edit during push.\n';

        baseMocks();
        preflightLists(listing('t1'));
        spyOn(kc, 'applyKnowledgeCatalog').mockImplementation(async () => {
          // Mutate all three files and create a new unsent overview while RPCs are in flight.
          fs.writeFileSync(modelFile(), unsentModel);
          fs.writeFileSync(profileFile(), unsentProfile);
          fs.writeFileSync(ovPath, unsentOv);
          fs.mkdirSync(path.dirname(extraOv), {recursive: true});
          fs.writeFileSync(extraOv, 'Unsent new entity overview.\n');
          return {
            success: true, created: 0, updated: 1, unchangedEntries: 0,
            deleted: 0, linked: 0, unchangedLinks: 0, unlinked: 0,
            warnings: [], plan: [], mutatedCatalog: true, anchorUpdateTime: 't2',
          };
        });
        listsAfterPush(listing('t2'));
        expect(await push({})).toBe(0);

        expect(record().files[MODEL_PATH].localDigest).toBe(sha256Text(pushedModel));
        expect(record().files[PROFILE_PATH].localDigest).toBe(sha256Text(pushedProfile));
        expect(record().files[ovRel].localDigest).toBe(sha256Text(pushedOv));
        expect(record().files['catalog/EntryGroups/commerce_eg/commerce/entities/Customer.overview.md'])
            .toBeUndefined();

        // Next pull against the pushed catalog state keeps every unsent local edit.
        baseMocks();
        catalogHolds(MODEL, listing('t2'), new Map([['commerce', {content: pushedOv}]]));
        expect(await pull()).toBe(0);
        expect(fs.readFileSync(modelFile(), 'utf8')).toBe(unsentModel);
        expect(fs.readFileSync(profileFile(), 'utf8')).toBe(unsentProfile);
        expect(fs.readFileSync(ovPath, 'utf8')).toBe(unsentOv);
        expect(fs.readFileSync(extraOv, 'utf8')).toBe('Unsent new entity overview.\n');
      });
    }
  });

  test('b/601549439: pre-write 403 clears pendingPush, while 500 keeps pendingPush and mid-write pins pendingAnchorUpdateTime against W2', async () => {
    for (const flag of ['0', '1'] as const) {
      await withOssie03KcMetadata(flag, async () => {
        fs.rmSync(dir, {recursive: true, force: true});
        fs.mkdirSync(dir, {recursive: true});
        process.chdir(dir);

        // 1. Deterministic pre-write 403 on first push ever (no prior record) leaves no record.
        writeWorkspace();
        baseMocks();
        spyOn(CatalogClient.prototype, 'getEntryGroup').mockResolvedValue({status: 200, result: {}} as any);
        spyOn(CatalogClient.prototype, 'listEntries').mockImplementation(async function*() {} as any);
        spyOn(CatalogClient.prototype, 'createEntry').mockResolvedValue({status: 403, message: 'permission denied'});
        expect(await push({skipSourceCheck: true})).toBe(1);
        expect(record()).toBeUndefined();

        // 2. Deterministic pre-write 403 on synced workspace restores prevRecord (no stale pendingPush),
        //    so W1 refuses W2's later interrupted push.
        baseMocks();
        catalogHolds(MODEL, listing('t1'));
        expect(await pull()).toBe(0);
        const before = structuredClone(record());
        fs.writeFileSync(modelFile(), describedLocally(fs.readFileSync(modelFile(), 'utf8')));

        const entries = structuredClone(generateCatalogResources(MODEL, SCOPE).entries);
        const anchor = entries.find(e => e.name.endsWith('/entries/commerce'))!;
        const byName = new Map(entries.map(e => [e.name, e]));
        const stubKcForWrite = (failOn: 'anchor403' | 'anchor500' | 'child', anchorTime: string) => {
          spyOn(CatalogClient.prototype, 'getEntryGroup').mockResolvedValue({status: 200, result: {}} as any);
          spyOn(CatalogClient.prototype, 'listEntries').mockImplementation(async function*() {
            for (const e of byName.values()) {
              yield {name: e.name, entryType: e.entryType, updateTime: 't1', entrySource: e.entrySource} as Entry;
            }
          } as any);
          spyOn(CatalogClient.prototype, 'lookupEntry').mockImplementation(async (_p, _l, name) => {
            const found = byName.get(name);
            return found ? {status: 200, result: structuredClone(found)} : {status: 404};
          });
          spyOn(CatalogClient.prototype, 'lookupEntryLinks').mockResolvedValue({status: 200, result: []});
          spyOn(CatalogClient.prototype, 'createEntry').mockResolvedValue({status: 409, message: 'exists'});
          spyOn(CatalogClient.prototype, 'updateEntry').mockImplementation(async (entry) => {
            if (entry.name === anchor.name) {
              if (failOn === 'anchor403') return {status: 403, message: 'pre-write 403'};
              if (failOn === 'anchor500') return {status: 500, message: 'ambiguous 500'};
              return {status: 200, result: {...structuredClone(entry), updateTime: anchorTime}};
            }
            if (failOn === 'child') return {status: 500, message: 'mid-write 500'};
            return {status: 200, result: {...structuredClone(entry), updateTime: anchorTime}};
          });
        };

        baseMocks();
        stubKcForWrite('anchor403', 't2');
        expect(await push({skipSourceCheck: true})).toBe(1);
        expect(record()).toEqual(before);
        expect(record().pendingPush).toBeUndefined();

        // Ambiguous 500 on anchor write keeps pendingPush rather than restoring prevRecord.
        baseMocks();
        stubKcForWrite('anchor500', 't2');
        expect(await push({skipSourceCheck: true})).toBe(1);
        expect(record().pendingPush).toBe(true);
        expect(record().pendingModel).toBe('commerce');

        // Restore clean baseline before testing W2 refusal after deterministic 403.
        writeSyncStateSection(dir, GROUP, 'semanticModel', before);
        baseMocks();
        stubKcForWrite('anchor403', 't2');
        expect(await push({skipSourceCheck: true})).toBe(1);
        expect(record()).toEqual(before);

        // W2 starts a push and crashes leaving anchor writing -> W1 refuses.
        baseMocks();
        const blocked = preflightLists(listing('t2'));
        spyOn(pullKc, 'pullKnowledgeCatalog').mockRejectedValue(
            new pullKc.UnfinishedPushError(
                'commerce', "its model entry's kcmd-push-state label still says writing", 't2'));
        expect(await push({})).toBe(1);
        expect(blocked).not.toHaveBeenCalled();

        // 3. Mid-write 500 (anchor written at t2, child fails 500) records pendingAnchorUpdateTime='t2'.
        baseMocks();
        stubKcForWrite('child', 't2');
        expect(await push({skipSourceCheck: true})).toBe(1);
        expect(record().pendingPush).toBe(true);
        expect(record().pendingAnchorUpdateTime).toBe('t2');

        // A retry that fails deterministically before mutating the catalog restores
        // the prior {pendingPush, pendingAnchorUpdateTime} record intact.
        baseMocks();
        stubKcForWrite('anchor403', 't2');
        spyOn(pullKc, 'pullKnowledgeCatalog').mockRejectedValue(
            new pullKc.UnfinishedPushError(
                'commerce', "its model entry's kcmd-push-state label still says writing", 't2'));
        expect(await push({skipSourceCheck: true})).toBe(1);
        expect(record().pendingPush).toBe(true);
        expect(record().pendingAnchorUpdateTime).toBe('t2');

        // W2 later crashes leaving anchor writing at t3 (!== t2) -> W1 refuses!
        baseMocks();
        const blockedW2 = preflightLists(listing('t3'));
        spyOn(pullKc, 'pullKnowledgeCatalog').mockRejectedValue(
            new pullKc.UnfinishedPushError(
                'commerce', "its model entry's kcmd-push-state label still says writing", 't3'));
        expect(await push({})).toBe(1);
        expect(blockedW2).not.toHaveBeenCalled();

        // When anchor is still W1's own t2 -> W1 retries and finishes cleanly.
        baseMocks();
        const retryOwn = preflightLists(listing('t2'));
        spyOn(pullKc, 'pullKnowledgeCatalog').mockRejectedValue(
            new pullKc.UnfinishedPushError(
                'commerce', "its model entry's kcmd-push-state label still says writing", 't2'));
        listsAfterPush(listing('t4'));
        expect(await push({})).toBe(0);
        expect(retryOwn).toHaveBeenCalledTimes(1);
        expect(record().pendingPush).toBeUndefined();
        expect(record().pendingAnchorUpdateTime).toBeUndefined();
      });
    }

    // Schema validation rejects non-string pendingAnchorUpdateTime and pendingModel.
    writeSyncStateSection(dir, GROUP, 'semanticModel', {
      model: 'commerce',
      files: {},
      pendingPush: true,
      pendingAnchorUpdateTime: 42,
    });
    expect(() => new SemanticSyncState(dir, SCOPE).record)
        .toThrow('Malformed semantic model sync state');
    writeSyncStateSection(dir, GROUP, 'semanticModel', {
      model: 'commerce',
      files: {},
      pendingPush: true,
      pendingModel: 42,
    });
    expect(() => new SemanticSyncState(dir, SCOPE).record)
        .toThrow('Malformed semantic model sync state');
  });

  test('legacy conflict record without conflictRemoteDigest fails closed across CLI upgrade', async () => {
    writeWorkspace();
    baseMocks();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);
    fs.writeFileSync(modelFile(), describedLocally(fs.readFileSync(modelFile(), 'utf8')));
    baseMocks();
    catalogHolds({...MODEL, description: 'Remote R2.'}, listing('t2'));
    expect(await pull()).toBe(1);
    // Simulate a legacy sync-state record where conflictRemoteDigest was omitted.
    const rel = path.relative(dir, modelFile());
    const rec = structuredClone(record());
    delete rec.files[rel].conflictRemoteDigest;
    writeSyncStateSection(dir, GROUP, 'semanticModel', rec);
    // Author merges R2 locally and deletes the .remote conflict copy while catalog advances to R3.
    fs.rmSync(conflictCopy());
    baseMocks();
    catalogHolds({...MODEL, description: 'Remote R3.'}, listing('t3'));
    expect(await pull()).toBe(1);
    // Must fail closed: surface R3 as a conflict copy and record its conflictRemoteDigest.
    expect(fs.existsSync(conflictCopy())).toBe(true);
    expect(fs.readFileSync(conflictCopy(), 'utf8')).toContain('Remote R3.');
    expect(record().files[rel].conflict).toBe(true);
    expect(record().files[rel].conflictRemoteDigest).toBeDefined();
    // Push refuses until R3 conflict copy is resolved.
    baseMocks();
    const blocked = preflightLists(listing('t3'));
    catalogHolds({...MODEL, description: 'Remote R3.'}, listing('t3'));
    expect(await push({})).toBe(1);
    expect(blocked).not.toHaveBeenCalled();
  });

  test('recordPushInProgress failure aborts synced push before catalog writes, and fresh workspace still records failed push', async () => {
    // 1. Synced workspace: recordPushInProgress throwing aborts before applyKnowledgeCatalog.
    writeWorkspace();
    baseMocks();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);
    fs.writeFileSync(modelFile(), describedLocally(fs.readFileSync(modelFile(), 'utf8')));
    baseMocks();
    const apply = preflightLists(listing('t1'));
    spyOn(SemanticSyncState.prototype, 'recordPushInProgress').mockImplementation(() => {
      throw new Error('ENOSPC');
    });
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    expect(await push({})).toBe(1);
    expect(apply).not.toHaveBeenCalled();
    expect(errors(errSpy)).toContain('ENOSPC');

    // 2. Fresh workspace (no prior sync record): warns, attempts applyKnowledgeCatalog,
    //    and records failed push when catalog mutated and disk writes recover.
    fs.rmSync(dir, {recursive: true, force: true});
    fs.mkdirSync(dir, {recursive: true});
    process.chdir(dir);
    writeWorkspace();
    baseMocks();
    spyOn(kc, 'preflightKnowledgeCatalog').mockResolvedValue({
      prepared: {
        existing: [],
        emitted: [{model: 'commerce', resources: {entries: [], entryLinks: [], warnings: [], ownedPrefixes: []}}],
        warnings: [],
        plan: [],
      },
    });
    spyOn(SemanticSyncState.prototype, 'recordPushInProgress').mockImplementation(() => {
      throw new Error('transient lock');
    });
    spyOn(kc, 'applyKnowledgeCatalog').mockResolvedValue({
      success: false,
      details: 'mid-write failure',
      mutatedCatalog: true,
      anchorUpdateTime: 't2',
      warnings: [],
      plan: [],
      created: 1,
      updated: 0,
      unchangedEntries: 0,
      deleted: 0,
      linked: 0,
      unchangedLinks: 0,
      unlinked: 0,
    });
    expect(await push({skipSourceCheck: true})).toBe(1);
    expect(record().pendingPush).toBe(true);
    expect(record().pendingModel).toBe('commerce');
    expect(record().pendingAnchorUpdateTime).toBe('t2');
  });

  test('b/601549282: post-push listEntries race omits entries timestamps on newer, writing, missing, or multi-anchor listings', async () => {
    const anchorEntry = listing('t2').find(e => e.entryType?.endsWith('/entryTypes/semantic-model'))!;
    const cases: ReadonlyArray<{
      label: string;
      postListing: Entry[];
      anchorUpdateTime: string | undefined;
      emptyNextCatalog?: boolean;
    }> = [
      {label: 'newer W2 anchor updateTime', postListing: listing('t3'), anchorUpdateTime: 't2'},
      {
        label: 'W2 anchor labeled writing',
        postListing: listing('t2').map(e => e.entryType?.endsWith('/entryTypes/semantic-model') ?
          {...e, entrySource: {labels: {'kcmd-push-state': 'writing'}}} as Entry : e),
        anchorUpdateTime: 't2',
      },
      {label: 'missing anchor with anchorUpdateTime', postListing: [], anchorUpdateTime: 't2', emptyNextCatalog: true},
      {label: 'missing anchor without anchorUpdateTime', postListing: [], anchorUpdateTime: undefined, emptyNextCatalog: true},
      {
        label: 'multiple anchors',
        postListing: [...listing('t2'), {...anchorEntry, name: `${anchorEntry.name}_other`} as Entry],
        anchorUpdateTime: 't2',
      },
      {
        label: 'sole anchor belongs to another model',
        postListing: [{
          ...anchorEntry,
          name: anchorEntry.name.replace(/\/entries\/[^/]+$/, '/entries/other_model'),
          entrySource: {displayName: 'other_model'},
        } as Entry],
        anchorUpdateTime: 't2',
      },
    ];
    for (const flag of ['0', '1'] as const) {
      await withOssie03KcMetadata(flag, async () => {
        for (const {label, postListing, anchorUpdateTime, emptyNextCatalog} of cases) {
          fs.rmSync(dir, {recursive: true, force: true});
          fs.mkdirSync(dir, {recursive: true});
          process.chdir(dir);

          writeWorkspace();
          baseMocks();
          preflightLists(listing('t1')).mockResolvedValue({
            success: true, created: 0, updated: 1, unchangedEntries: 0,
            deleted: 0, linked: 0, unchangedLinks: 0, unlinked: 0,
            warnings: [], plan: [], mutatedCatalog: true,
            ...(anchorUpdateTime !== undefined ? {anchorUpdateTime} : {}),
          });
          listsAfterPush(postListing);
          expect(await push({}), label).toBe(0);
          expect(record().entries, label).toBeUndefined();

          // Next push reads the catalog instead of trusting an untrusted listing
          // (including an empty catalog where the model was deleted) and refuses.
          baseMocks();
          const blocked = preflightLists(postListing);
          if (emptyNextCatalog) {
            spyOn(pullKc, 'pullKnowledgeCatalog').mockResolvedValue({models: [], warnings: []});
          } else {
            catalogHolds(CHANGED, postListing);
          }
          expect(await push({}), label).toBe(1);
          expect(blocked, label).not.toHaveBeenCalled();
        }
      });
    }
  });

  test('b/601548533: staleLocal without sync record warns instead of promising to keep files; with sync record keeps local edits', async () => {
    // 1. Fresh workspace (no sync record): does NOT promise "to keep them".
    writeWorkspace();
    fs.renameSync(modelFile(), path.join(groupDir(), 'mysales.yaml'));
    fs.renameSync(profileFile(), path.join(groupDir(), 'mysales.profile.prod.yaml'));
    baseMocks();
    catalogHolds(MODEL, listing('t1'));
    const errFresh = spyOn(console, 'error').mockImplementation(() => {});
    expect(await pull()).toBe(1);
    const freshMsg = errors(errFresh);
    expect(freshMsg).toContain("Without sync state, pull overwrites local edits with Knowledge Catalog's version.");
    expect(freshMsg).toContain('Back up any local edits, then rename');
    expect(freshMsg).not.toContain('to keep');

    // 2. Synced workspace (with sync record): still advises "to keep it" and renaming preserves local edit.
    fs.renameSync(path.join(groupDir(), 'mysales.yaml'), modelFile());
    fs.renameSync(path.join(groupDir(), 'mysales.profile.prod.yaml'), profileFile());
    baseMocks();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);

    const edited = describedLocally(fs.readFileSync(modelFile(), 'utf8'));
    fs.writeFileSync(modelFile(), edited);
    fs.renameSync(modelFile(), path.join(groupDir(), 'mysales.yaml'));
    baseMocks();
    catalogHolds(MODEL, listing('t1'));
    const errSynced = spyOn(console, 'error').mockImplementation(() => {});
    expect(await pull()).toBe(1);
    const syncedMsg = errors(errSynced);
    expect(syncedMsg).toContain("Rename the file to 'commerce.yaml' to keep it");
    expect(syncedMsg).not.toContain('Without sync state');

    // Follow advice: rename back and pull preserves the local edit.
    fs.renameSync(path.join(groupDir(), 'mysales.yaml'), modelFile());
    baseMocks();
    catalogHolds(MODEL, listing('t1'));
    expect(await pull()).toBe(0);
    expect(fs.readFileSync(modelFile(), 'utf8')).toBe(edited);
  });

  test('b/601548814: staleLocal beside incoming vanilla 0.3.0.dev0 catalog model does not advise renaming Google profile files', async () => {
    const vanillaModel = loadModels(
        `version: "0.3.0.dev0"\nname: commerce\ndatasets:\n` +
        `  - name: Customer\n    source: ${CUSTOMER_TABLE}\n    primary_key: [key]\n` +
        `    fields:\n      - { name: key, expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: c_key }] } }\n`,
    ).models[0];

    writeWorkspace();
    fs.renameSync(modelFile(), path.join(groupDir(), 'mysales.yaml'));
    fs.renameSync(profileFile(), path.join(groupDir(), 'mysales.profile.prod.yaml'));
    baseMocks();
    catalogHolds(vanillaModel, listing('t1'));
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    expect(await pull()).toBe(1);
    const msg = errors(errSpy);
    expect(msg).toContain('Vanilla 0.3.0.dev0 models do not use sibling profile files and keep profiles in their GOOGLE block.');
    expect(msg).toContain("move or remove 'mysales.profile.prod.yaml' and rename 'mysales.yaml' to 'commerce.yaml'");
    expect(msg).not.toContain('commerce.profile.prod.yaml');

    // Following the advice makes both pull and push --validate-only succeed.
    fs.rmSync(path.join(groupDir(), 'mysales.profile.prod.yaml'));
    fs.renameSync(path.join(groupDir(), 'mysales.yaml'), modelFile());
    baseMocks();
    catalogHolds(vanillaModel, listing('t1'));
    expect(await pull()).toBe(0);
    baseMocks();
    preflightLists(listing('t1'));
    expect(await push({validateOnly: true, deployment: false, skipSourceCheck: true})).toBe(0);

    // Stray profile already at the target stem (`commerce.profile.prod.yaml`)
    // beside renamed `mysales.yaml` is flagged for deletion so renaming does
    // not leave a forbidden sibling profile next to the vanilla model.
    fs.rmSync(path.join(dir, '.kcmd'), {recursive: true, force: true});
    writeWorkspace();
    fs.renameSync(modelFile(), path.join(groupDir(), 'mysales.yaml'));
    baseMocks();
    catalogHolds(vanillaModel, listing('t1'));
    const errStray = spyOn(console, 'error').mockImplementation(() => {});
    expect(await pull()).toBe(1);
    const strayMsg = errors(errStray);
    expect(strayMsg).toContain("delete 'commerce.profile.prod.yaml' and rename 'mysales.yaml' to 'commerce.yaml'");
    fs.rmSync(profileFile());
    fs.renameSync(path.join(groupDir(), 'mysales.yaml'), modelFile());
    baseMocks();
    catalogHolds(vanillaModel, listing('t1'));
    expect(await pull()).toBe(0);
    baseMocks();
    preflightLists(listing('t1'));
    expect(await push({validateOnly: true, deployment: false, skipSourceCheck: true})).toBe(0);
  });

  test('b/601806183: post-push listing verifies emitted entry set and per-entry updateTimes while ignoring non-model entries', async () => {
    const emitted = generateCatalogResources(MODEL, SCOPE);
    const conceptEntry: Entry = {
      name: `${GROUP}/entries/okf-concept-1`,
      entryType: 'projects/test-project/locations/us/entryTypes/concept',
      updateTime: '2026-12-30T10:05:00Z',
    };
    const extraEntity: Entry = {
      name: `${GROUP}/entries/commerce/entities/Extra`,
      entryType: ENTITY_ENTRY_TYPE,
      updateTime: '2026-12-30T10:00:00Z',
    };
    const basePost = [
      {name: `${GROUP}/entries/commerce`, entryType: MODEL_ENTRY_TYPE, updateTime: '2026-12-30T10:00:00Z'},
      {name: `${GROUP}/entries/commerce/entities/Customer`, entryType: ENTITY_ENTRY_TYPE, updateTime: '2026-12-30T09:59:59Z'},
    ] as Entry[];
    const exactTimes = {
      'commerce': '2026-12-30T10:00:00Z',
      'commerce/entities/Customer': '2026-12-30T09:59:59Z',
    };
    const failCases: ReadonlyArray<{
      label: string;
      postListing: Entry[];
      entryUpdateTimes?: Record<string, string>;
    }> = [
      {label: 'extra child added by W2', postListing: [...basePost, extraEntity], entryUpdateTimes: exactTimes},
      {label: 'extra child added by W2 without entryUpdateTimes', postListing: [...basePost, extraEntity], entryUpdateTimes: undefined},
      {label: 'child deleted by W2', postListing: [basePost[0]], entryUpdateTimes: exactTimes},
      {label: 'child deleted by W2 without entryUpdateTimes', postListing: [basePost[0]], entryUpdateTimes: undefined},
      {label: 'all write RPCs omitted updateTime', postListing: basePost, entryUpdateTimes: {}},
      {
        label: 'unchanged child edited by W2 before anchor finish',
        postListing: [basePost[0], {...basePost[1], updateTime: '2026-12-30T09:59:58Z'}],
        entryUpdateTimes: exactTimes,
      },
      {
        label: 'child edited by W2 after anchor finish',
        postListing: [basePost[0], {...basePost[1], updateTime: '2026-12-30T10:00:01Z'}],
        entryUpdateTimes: exactTimes,
      },
    ];
    for (const flag of ['0', '1'] as const) {
      await withOssie03KcMetadata(flag, async () => {
        for (const {label, postListing, entryUpdateTimes} of failCases) {
          fs.rmSync(dir, {recursive: true, force: true});
          fs.mkdirSync(dir, {recursive: true});
          process.chdir(dir);
          writeWorkspace();
          baseMocks();
          spyOn(kc, 'preflightKnowledgeCatalog').mockResolvedValue({
            prepared: {
              emitted: [{model: 'commerce', resources: emitted}],
              existing: listing('t1'), warnings: [], plan: [],
            },
          });
          spyOn(kc, 'applyKnowledgeCatalog').mockResolvedValue({
            success: true, created: 0, updated: 1, unchangedEntries: 0,
            deleted: 0, linked: 0, unchangedLinks: 0, unlinked: 0,
            warnings: [], plan: [], mutatedCatalog: true,
            anchorUpdateTime: '2026-12-30T10:00:00Z',
            ...(entryUpdateTimes ? {entryUpdateTimes} : {}),
          });
          listsAfterPush(postListing);
          expect(await push({}), label).toBe(0);
          expect(record().entries, label).toBeUndefined();

          // Next push reads catalog and refuses instead of trusting the raced listing.
          baseMocks();
          const blocked = preflightLists(postListing);
          catalogHolds(CHANGED, postListing);
          expect(await push({}), label).toBe(1);
          expect(blocked, label).not.toHaveBeenCalled();
        }

        // Positive control: exact match plus non-model OKF concept entry records entries timestamps.
        fs.rmSync(dir, {recursive: true, force: true});
        fs.mkdirSync(dir, {recursive: true});
        process.chdir(dir);
        writeWorkspace();
        baseMocks();
        spyOn(kc, 'preflightKnowledgeCatalog').mockResolvedValue({
          prepared: {
            emitted: [{model: 'commerce', resources: emitted}],
            existing: listing('t1'), warnings: [], plan: [],
          },
        });
        spyOn(kc, 'applyKnowledgeCatalog').mockResolvedValue({
          success: true, created: 0, updated: 1, unchangedEntries: 0,
          deleted: 0, linked: 0, unchangedLinks: 0, unlinked: 0,
          warnings: [], plan: [], mutatedCatalog: true,
          anchorUpdateTime: '2026-12-30T10:00:00Z',
          entryUpdateTimes: exactTimes,
        });
        listsAfterPush([...basePost, conceptEntry]);
        expect(await push({})).toBe(0);
        expect(record().entries).toEqual({
          [`${GROUP}/entries/commerce`]: '2026-12-30T10:00:00Z',
          [`${GROUP}/entries/commerce/entities/Customer`]: '2026-12-30T09:59:59Z',
        });
      });
    }
  });

  test('b/601806295: push catalog-read refuses unmatched semantic-extensions path under both flags', async () => {
    for (const flag of ['0', '1'] as const) {
      await withOssie03KcMetadata(flag, async () => {
        fs.rmSync(dir, {recursive: true, force: true});
        fs.mkdirSync(dir, {recursive: true});
        process.chdir(dir);
        writeWorkspace();
        baseMocks();
        catalogHolds(MODEL, listing('t1'));
        expect(await pull()).toBe(0);

        const stored = structuredClone(generateCatalogResources(MODEL, SCOPE).entries);
        stored.find(e => e.name.endsWith('/entities/Customer'))!
            .aspects!['dataplex-types.global.semantic-extensions@Schema.ghost'] = {
              aspectType: 'projects/dataplex-types/locations/global/aspectTypes/semantic-extensions',
              data: {customExtensions: [{vendorName: 'DBT', data: '{}'}]},
            };
        const byName = new Map(stored.map(e => [e.name, e]));
        baseMocks();
        const apply = preflightLists(listing('t2'));
        spyOn(CatalogClient.prototype, 'listEntries').mockImplementation(async function*() {
          for (const e of stored) yield {name: e.name, entryType: e.entryType, updateTime: 't2'} as Entry;
        } as any);
        spyOn(CatalogClient.prototype, 'lookupEntry').mockImplementation(async (_p, _l, name) => {
          const found = byName.get(name);
          return found ? {status: 200, result: structuredClone(found)} : {status: 404};
        });
        const errSpy = spyOn(console, 'error').mockImplementation(() => {});
        expect(await push({skipSourceCheck: true})).toBe(1);
        expect(apply).not.toHaveBeenCalled();
        expect(errors(errSpy)).toContain(
            "entity 'Customer': its stored 'semantic-extensions' aspect at path 'Schema.ghost' (vendor 'DBT') does not match a declared field; fix or remove the aspect in Knowledge Catalog");
      });
    }
  });
});
