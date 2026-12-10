// Tests OKF base sync state tracking and remote-change / stale-workspace
// conflict detection across `kcmd pull`, `kcmd pull --dry-run`, `kcmd push`,
// and `kcmd push --dry-run` (for both `layout: okf` and split `--context-set`).

import {afterEach, beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {ApiContext} from '../../../src/libts/gcp/context';
import {
  CatalogClient,
  Entry,
  MetadataChange,
  Operation,
} from '../../../src/libts/gcp/dataplex';
import {CatalogManifest} from '../../../src/libts/manifest';
import {
  classifyPullEntry,
  classifyPushConflicts,
  entryContentDigest,
  formatPullConflicts,
  formatPushConflicts,
  hasRemoteChanged,
  okfManagedAspectKeys,
  readSyncState,
  relativeConflictPath,
  resolveConflictPath,
  SYNC_STATE_DIR,
  SYNC_STATE_FILE,
  SYNC_STATE_VERSION,
  syncStatePath,
  writeSyncState,
} from '../../../src/libts/okf/sync_state';
import {CatalogSnapshot} from '../../../src/libts/snapshot';
import {readSyncStateDocument, writeSyncStateSection} from '../../../src/libts/sync_state';
import {CatalogSync} from '../../../src/libts/sync';
import {pull as cliPull, push as cliPush} from '../../../src/tool/commands';

const CTX = new ApiContext('p', 'us', 'token');
const GROUP = 'projects/p/locations/us/entryGroups/kb';
const OVERVIEW = 'dataplex-types.global.overview';
const GENERIC_TYPE = 'projects/dataplex-types/locations/global/entryTypes/generic';
const DOCUMENT_TYPE = 'projects/dataplex-types/locations/global/entryTypes/document';
const SEMANTIC_ENTITY_TYPE =
  'projects/p/locations/us/entryTypes/semantic-model-entity';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'kcmd-sync-conflict-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeConcept(
  workspace: string,
  relId: string,
  title: string,
  body: string,
  extraFrontmatter = '',
): string {
  const file = path.join(workspace, 'bundle', `${relId}.md`);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const text =
    `---\n` +
    `type: document\n` +
    `title: ${title}\n` +
    extraFrontmatter +
    `---\n` +
    `${body}\n`;
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

function makeOkfWorkspace(scope = 'entryGroup.p.us.kb', layoutLine = 'layout: okf\n'): string {
  const dir = makeTempDir();
  fs.writeFileSync(
    path.join(dir, 'catalog.yaml'),
    `scope: ${scope}\n${layoutLine}`,
    'utf8',
  );
  return dir;
}

function cloneEntry(entry: Entry): Entry {
  return JSON.parse(JSON.stringify(entry));
}

/**
 * Stateful in-memory Dataplex catalog mock with monotonic `updateTime` values
 * and recorded remote mutations for verifying zero-mutation conflict aborts.
 */
class InMemoryCatalog {
  readonly entries = new Map<string, Entry>();
  readonly mutations: string[] = [];
  private _tick = 0;

  nextTime(): string {
    this._tick++;
    return `2026-12-01T00:00:${String(this._tick).padStart(2, '0')}Z`;
  }

  seed(
    id: string,
    title: string,
    body: string,
    extra: Partial<Entry> = {},
  ): Entry {
    const now = this.nextTime();
    const entry: Entry = {
      name: `${GROUP}/entries/${id}`,
      entryType: DOCUMENT_TYPE,
      createTime: now,
      updateTime: now,
      entrySource: {displayName: title},
      aspects: {
        'dataplex-types.global.document': {data: {type: 'document'}},
        [OVERVIEW]: {data: {content: body, contentType: 'MARKDOWN'}},
      },
      ...extra,
    };
    this.entries.set(entry.name, cloneEntry(entry));
    return entry;
  }

  mutateRemote(id: string, mutate: (entry: Entry) => void, bumpTime = true): Entry {
    const name = `${GROUP}/entries/${id}`;
    const existing = this.entries.get(name);
    if (!existing) throw new Error(`missing entry ${id}`);
    const updated = cloneEntry(existing);
    mutate(updated);
    if (bumpTime) updated.updateTime = this.nextTime();
    this.entries.set(name, updated);
    return updated;
  }

  deleteRemote(id: string): void {
    this.entries.delete(`${GROUP}/entries/${id}`);
  }

  applyBatchChange(change: MetadataChange): void {
    if (change.createEntryRequest) {
      const req = change.createEntryRequest;
      const now = this.nextTime();
      const name = `${GROUP}/entries/${req.entryId}`;
      this.entries.set(
        name,
        cloneEntry({
          ...req.entry,
          name,
          createTime: now,
          updateTime: now,
        }),
      );
      this.mutations.push(`create:${req.entryId}`);
    } else if (change.updateEntryRequest) {
      const req = change.updateEntryRequest;
      const prev = this.entries.get(req.entry.name);
      const now = this.nextTime();
      const mergedAspects = {
        ...(prev?.aspects ?? {}),
        ...(req.entry.aspects ?? {}),
      };
      this.entries.set(
        req.entry.name,
        cloneEntry({
          ...(prev ?? {}),
          ...req.entry,
          entryType: prev?.entryType ?? req.entry.entryType,
          updateTime: now,
          aspects: mergedAspects,
        }),
      );
      this.mutations.push(`update:${req.entry.name.split('/entries/')[1]}`);
    } else if (change.deleteEntryRequest) {
      this.entries.delete(change.deleteEntryRequest.name);
      this.mutations.push(
        `delete:${change.deleteEntryRequest.name.split('/entries/')[1]}`,
      );
    }
  }

  installSpies(opts: {useEntriesFallback?: boolean} = {}): void {
    spyOn(CatalogClient.prototype, 'getEntryGroup').mockImplementation(
      async () => ({
        status: 200,
        result: {name: GROUP, displayName: 'Old Title'},
      }),
    );
    spyOn(CatalogClient.prototype, 'updateEntryGroup').mockImplementation(
      async () => {
        this.mutations.push('updateEntryGroup');
        return {status: 200, result: {name: GROUP}};
      },
    );
    spyOn(CatalogClient.prototype, 'listEntries').mockImplementation(
      async function* (this: any) {
        // Yield BASIC-style stubs (without full aspects) like real Dataplex.
        for (const e of catalogRef.entries.values()) {
          const stub = cloneEntry(e);
          delete stub.aspects;
          yield stub;
        }
      } as any,
    );
    const catalogRef = this;
    spyOn(CatalogClient.prototype, 'lookupEntry').mockImplementation(
      async (_p: string, _l: string, name: string) => {
        const found = this.entries.get(name);
        if (!found) return {status: 404, message: 'NOT_FOUND'} as any;
        return {status: 200, result: cloneEntry(found)};
      },
    );
    spyOn(CatalogClient.prototype, 'lookupEntryLinks').mockImplementation(
      async () => ({status: 200, result: []}),
    );
    spyOn(CatalogClient.prototype, 'batchChangeMetadata').mockImplementation(
      async (_p, _l, _g, changes: MetadataChange[]) => {
        if (opts.useEntriesFallback) {
          return {status: 501, message: 'UNIMPLEMENTED'} as any;
        }
        for (const ch of changes) this.applyBatchChange(ch);
        const op: Operation = {name: 'projects/p/locations/us/operations/op-1', done: true};
        return {status: 200, result: op};
      },
    );
    spyOn(CatalogClient.prototype, 'createEntry').mockImplementation(
      async (_p, _l, _g, entryId: string, body: Entry) => {
        const now = this.nextTime();
        const name = `${GROUP}/entries/${entryId}`;
        const saved = cloneEntry({...body, name, createTime: now, updateTime: now});
        this.entries.set(name, saved);
        this.mutations.push(`createEntry:${entryId}`);
        return {status: 200, result: cloneEntry(saved)};
      },
    );
    spyOn(CatalogClient.prototype, 'modifyEntry').mockImplementation(
      async (_p, _l, entry: Entry) => {
        const prev = this.entries.get(entry.name);
        const now = this.nextTime();
        const saved = cloneEntry({
          ...(prev ?? {}),
          ...entry,
          entryType: prev?.entryType ?? entry.entryType,
          updateTime: now,
          aspects: {...(prev?.aspects ?? {}), ...(entry.aspects ?? {})},
        });
        this.entries.set(entry.name, saved);
        this.mutations.push(`modifyEntry:${entry.name.split('/entries/')[1]}`);
        return {status: 200, result: cloneEntry(saved)};
      },
    );
    spyOn(CatalogClient.prototype, 'deleteEntry').mockImplementation(
      async (_p, _l, _g, entryId: string) => {
        const deleted = this.entries.get(`${GROUP}/entries/${entryId}`);
        this.entries.delete(`${GROUP}/entries/${entryId}`);
        this.mutations.push(`deleteEntry:${entryId}`);
        return {
          status: 200,
          result: deleted ?? {name: `${GROUP}/entries/${entryId}`, entryType: DOCUMENT_TYPE},
        };
      },
    );
    spyOn(CatalogClient.prototype, 'createEntryLink').mockImplementation(
      async () => {
        this.mutations.push('createEntryLink');
        return {
          status: 200,
          result: {entryLinkType: '', entryReferences: []},
        };
      },
    );
  }
}

async function runSyncPull(
  workspace: string,
  options: {dryRun?: boolean; forceRemove?: boolean} = {},
) {
  const manifest = await CatalogManifest.load(
    path.join(workspace, 'catalog.yaml'),
    CTX,
  );
  const snapshot = await CatalogSnapshot.fromManifest(workspace, manifest, CTX);
  const sync = new CatalogSync(new CatalogClient(CTX), snapshot);
  return await sync.pull(options);
}

async function runSyncPush(
  workspace: string,
  options: {validateOnly?: boolean; force?: boolean} = {},
) {
  const manifest = await CatalogManifest.load(
    path.join(workspace, 'catalog.yaml'),
    CTX,
  );
  const snapshot = await CatalogSnapshot.fromManifest(workspace, manifest, CTX);
  const sync = new CatalogSync(new CatalogClient(CTX), snapshot);
  return await sync.push(options);
}

beforeEach(() => {
  spyOn(console, 'log').mockImplementation(() => {});
  spyOn(console, 'error').mockImplementation(() => {});
  spyOn(console, 'warn').mockImplementation(() => {});
  spyOn(globalThis, 'fetch').mockImplementation((async () => {
    throw new Error('a test made a network call');
  }) as any);
});

afterEach(() => {
  mock.restore();
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, {recursive: true, force: true});
  }
});

describe('sync_state storage and conflict helpers', () => {
  test('readSyncState returns undefined when absent or for another entry group, and round-trips sorted entries', () => {
    const dir = makeTempDir();
    expect(readSyncState(dir, GROUP)).toBeUndefined();

    writeSyncState(dir, {
      version: SYNC_STATE_VERSION,
      entryGroup: GROUP,
      updatedAt: '2026-12-01T00:00:00Z',
      entries: {
        z: {
          entryName: `${GROUP}/entries/z`,
          remoteUpdateTime: '2026-12-01T00:00:01Z',
          remoteDigest: 'aaa',
          localFileDigest: 'bbb',
        },
        a: {
          entryName: `${GROUP}/entries/a`,
          remoteDigest: 'ccc',
          localFileDigest: 'ddd',
        },
      },
    });

    const loaded = readSyncState(dir, GROUP);
    expect(loaded).toBeDefined();
    expect(Object.keys(loaded!.entries)).toEqual(['a', 'z']);
    expect(loaded!.entries['z'].remoteUpdateTime).toBe('2026-12-01T00:00:01Z');
    expect(readSyncState(dir, 'projects/p/locations/us/entryGroups/other')).toBeUndefined();
  });

  test('readSyncState fails closed on malformed JSON, wrong version, or invalid entry records', () => {
    const dir = makeTempDir();
    const stateFile = syncStatePath(dir);
    fs.mkdirSync(path.dirname(stateFile), {recursive: true});

    fs.writeFileSync(stateFile, '{not valid json', 'utf8');
    expect(() => readSyncState(dir, GROUP)).toThrow(/Invalid sync state/);
    expect(() => readSyncState(dir, GROUP)).toThrow(/run 'kcmd pull' to rebuild/);
    expect(() => readSyncState(dir, GROUP)).not.toThrow(/kcmd pull --dry-run/);

    fs.writeFileSync(
      stateFile,
      JSON.stringify({version: 99, entryGroup: GROUP, updatedAt: '', entries: {}}),
      'utf8',
    );
    expect(() => readSyncState(dir, GROUP)).toThrow(/Unsupported sync state version/);

    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        version: SYNC_STATE_VERSION,
        entryGroup: GROUP,
        updatedAt: '',
        entries: {bad: {entryName: ''}},
      }),
      'utf8',
    );
    expect(() => readSyncState(dir, GROUP)).toThrow(/Malformed entry record/);
  });

  test('writeSyncState cleans up its temporary file when rename fails', () => {
    const dir = makeTempDir();
    // Place a directory at the target file path so fs.renameSync throws.
    fs.mkdirSync(syncStatePath(dir), {recursive: true});

    expect(() =>
      writeSyncState(dir, {
        version: SYNC_STATE_VERSION,
        entryGroup: GROUP,
        updatedAt: '2026-12-01T00:00:00Z',
        entries: {},
      }),
    ).toThrow();

    const leftover = fs
      .readdirSync(path.join(dir, SYNC_STATE_DIR))
      .filter((name) => name.endsWith('.tmp'));
    expect(leftover).toEqual([]);
  });

  test('resolveConflictPath rejects traversal and absolute paths', () => {
    const dir = makeTempDir();
    expect(resolveConflictPath(dir, 'terms/revenue')).toBe(
      path.resolve(dir, SYNC_STATE_DIR, 'conflicts', 'terms/revenue.remote.md'),
    );
    expect(() => resolveConflictPath(dir, '../escape')).toThrow(/escapes/);
    expect(() => resolveConflictPath(dir, 'a/../../escape')).toThrow(/escapes/);
    expect(() => resolveConflictPath(dir, '/etc/passwd')).toThrow(/escapes/);
    expect(() => resolveConflictPath(dir, 'bad\0id')).toThrow(/escapes/);
  });

  test('hasRemoteChanged trusts managed content digest when fullRemote is true and falls back to updateTime on stubs', () => {
    const remote: Entry = {
      name: `${GROUP}/entries/a`,
      entryType: GENERIC_TYPE,
      updateTime: '2026-12-01T00:00:01Z',
      entrySource: {displayName: 'Alpha'},
      aspects: {[OVERVIEW]: {data: {content: 'v1'}}},
    };
    const aspectKeys = okfManagedAspectKeys(remote);
    const base = {
      entryName: remote.name,
      remoteUpdateTime: remote.updateTime,
      aspectKeys,
      remoteDigest: entryContentDigest(remote, aspectKeys),
      localFileDigest: 'local-1',
    };

    expect(hasRemoteChanged(base, remote, true)).toBe(false);
    // On a stub (`fullRemote=false`), an updateTime bump signals change.
    expect(
      hasRemoteChanged(base, {...remote, updateTime: '2026-12-01T00:00:02Z'}, false),
    ).toBe(true);
    // On a full read (`fullRemote=true`), an updateTime bump + unmanaged system
    // aspect does NOT trigger a false conflict when managed content is unchanged.
    expect(
      hasRemoteChanged(
        base,
        {
          ...remote,
          updateTime: '2026-12-01T00:00:02Z',
          aspects: {
            ...remote.aspects,
            'dataplex-types.global.data-profile': {data: {rowCount: 42}},
          },
        },
        true,
      ),
    ).toBe(false);
    // Same updateTime (or omitted), different managed content -> detected on fullRemote.
    expect(
      hasRemoteChanged(
        base,
        {...remote, aspects: {[OVERVIEW]: {data: {content: 'v2'}}}},
        true,
      ),
    ).toBe(true);
  });

  test('pure classifyPullEntry and classifyPushConflicts decide 3-way actions without I/O', () => {
    const remote: Entry = {
      name: `${GROUP}/entries/terms/a`,
      entryType: DOCUMENT_TYPE,
      updateTime: '2026-12-01T00:00:01Z',
      entrySource: {displayName: 'A'},
      aspects: {[OVERVIEW]: {data: {content: 'v1'}}},
    };
    const aspectKeys = okfManagedAspectKeys(remote);
    const base = {
      entryName: remote.name,
      remoteUpdateTime: remote.updateTime,
      aspectKeys,
      remoteDigest: entryContentDigest(remote, aspectKeys),
      localFileDigest: 'local-v1',
    };
    const remoteEdited: Entry = {
      ...remote,
      updateTime: '2026-12-01T00:00:02Z',
      aspects: {[OVERVIEW]: {data: {content: 'v2'}}},
    };

    expect(
      classifyPullEntry({
        currentLocalDigest: undefined,
        renderedDigest: 'r1',
        base,
        remoteEntry: remote,
        localMatchesRemote: false,
      }),
    ).toEqual({action: 'write'});
    expect(
      classifyPullEntry({
        currentLocalDigest: 'local-v2',
        renderedDigest: 'r1',
        base,
        remoteEntry: remote,
        localMatchesRemote: false,
      }),
    ).toEqual({action: 'preserve-local'});
    expect(
      classifyPullEntry({
        currentLocalDigest: 'local-v2',
        renderedDigest: 'r2',
        base,
        remoteEntry: remoteEdited,
        localMatchesRemote: false,
      }),
    ).toEqual({action: 'conflict', conflictKind: 'both-modified'});

    const conflicts = classifyPushConflicts({
      baseState: {
        version: SYNC_STATE_VERSION,
        entryGroup: GROUP,
        updatedAt: '2026-12-01T00:00:01Z',
        entries: {'terms/a': base},
      },
      localEntries: [remote],
      existing: new Map([[remote.name, remoteEdited]]),
      lookedUpRemote: new Map([[remote.name, remoteEdited]]),
      unchanged: new Set(),
      toDelete: [],
      localKeyOf: (e) => e.name.split('/entries/')[1],
      bundlePathOf: (n) => `bundle/${n}.md`,
      localDigestOf: () => 'local-v2',
    });
    expect(conflicts.map((c) => [c.localName, c.kind])).toEqual([
      ['terms/a', 'both-modified'],
    ]);
  });

  test('conflict formatters print non-destructive recovery steps and never recommend push --force', () => {
    const pushMsg = formatPushConflicts(
      [
        {
          localName: 'terms/rev',
          bundlePath: 'bundle/terms/rev.md',
          entryName: `${GROUP}/entries/terms/rev`,
          kind: 'both-modified',
          remoteUpdateTime: '2026-12-01T00:00:05Z',
        },
      ],
      false,
    );
    expect(pushMsg).toContain('kcmd pull --dry-run');
    expect(pushMsg).toContain('kcmd pull');
    expect(pushMsg).not.toMatch(/--force(?!-remove)/);

    const pullMsg = formatPullConflicts(
      [
        {
          localName: 'terms/rev',
          bundlePath: 'bundle/terms/rev.md',
          entryName: `${GROUP}/entries/terms/rev`,
          kind: 'both-modified',
          sidecarPath: relativeConflictPath('terms/rev'),
        },
      ],
      false,
    );
    expect(pullMsg).toContain('.kcmd/conflicts/terms/rev.remote.md');
    expect(pullMsg).not.toContain('--force');
  });
});

describe('OKF push and push --dry-run conflict detection', () => {
  test('fresh clone without sync state pushes cleanly and writes .kcmd/sync-state.json outside bundle/', async () => {
    const catalog = new InMemoryCatalog();
    catalog.seed('terms/rev', 'Revenue', 'old remote body\n');
    catalog.installSpies();

    const ws = makeOkfWorkspace();
    writeConcept(ws, 'terms/rev', 'Revenue', 'fresh clone body');
    expect(fs.existsSync(syncStatePath(ws))).toBe(false);

    const dry = await runSyncPush(ws, {validateOnly: true});
    expect(dry.success).toBe(true);
    expect(catalog.mutations).toEqual([]);
    expect(fs.existsSync(syncStatePath(ws))).toBe(false);

    const pushed = await runSyncPush(ws);
    expect(pushed.success).toBe(true);
    expect(catalog.mutations).toEqual(['update:terms/rev']);

    const state = readSyncState(ws, GROUP);
    expect(state?.entries['terms/rev']?.remoteUpdateTime).toBe(
      catalog.entries.get(`${GROUP}/entries/terms/rev`)?.updateTime,
    );
    expect(
      fs.existsSync(path.join(ws, 'bundle', SYNC_STATE_FILE)),
    ).toBe(false);
  });

  test('sequential push -> edit -> push from the same workspace refreshes base updateTime (batch and Entries fallback)', async () => {
    for (const useEntriesFallback of [false, true]) {
      mock.restore();
      spyOn(console, 'log').mockImplementation(() => {});
      spyOn(console, 'error').mockImplementation(() => {});
      spyOn(console, 'warn').mockImplementation(() => {});

      const catalog = new InMemoryCatalog();
      catalog.installSpies({useEntriesFallback});

      const ws = makeOkfWorkspace();
      writeConcept(ws, 'terms/rev', 'Revenue', 'v1');
      expect((await runSyncPush(ws)).success).toBe(true);

      writeConcept(ws, 'terms/rev', 'Revenue', 'v2');
      expect((await runSyncPush(ws, {validateOnly: true})).success).toBe(true);
      expect((await runSyncPush(ws)).success).toBe(true);
      expect(
        catalog.entries.get(`${GROUP}/entries/terms/rev`)?.aspects?.[OVERVIEW]
          ?.data?.['content'],
      ).toContain('v2');
    }
  });

  test('blocks both-modified and remote-modified on push --dry-run and push with zero remote writes', async () => {
    const catalog = new InMemoryCatalog();
    catalog.seed('terms/rev', 'Revenue', 'v1\n');
    catalog.seed('terms/margin', 'Margin', 'm1\n');
    catalog.installSpies();

    const wsA = makeOkfWorkspace();
    const wsB = makeOkfWorkspace();
    expect((await runSyncPull(wsA)).success).toBe(true);
    expect((await runSyncPull(wsB)).success).toBe(true);

    // Workspace B modifies both entries and pushes.
    writeConcept(wsB, 'terms/rev', 'Revenue', 'v2 from B');
    writeConcept(wsB, 'terms/margin', 'Margin', 'm2 from B');
    expect((await runSyncPush(wsB)).success).toBe(true);
    catalog.mutations.length = 0;

    // Workspace A edits terms/rev (both-modified) and leaves terms/margin stale (remote-modified).
    writeConcept(wsA, 'terms/rev', 'Revenue', 'v2 from A');

    const dry = await runSyncPush(wsA, {validateOnly: true});
    expect(dry.success).toBe(false);
    expect(dry.details).toContain('bundle/terms/rev.md');
    expect(dry.details).toContain('modified both locally and remotely');
    expect(dry.details).toContain('bundle/terms/margin.md');
    expect(dry.details).toContain('modified remotely since last sync');
    expect(dry.details).toContain('kcmd pull --dry-run');
    expect(dry.details).not.toMatch(/--force(?!-remove)/);
    expect(catalog.mutations).toEqual([]);

    // Even with --force, push refuses without mutating remote.
    const live = await runSyncPush(wsA, {force: true});
    expect(live.success).toBe(false);
    expect(live.details).toContain('Refusing to push');
    expect(live.details).toContain('bundle/terms/rev.md');
    expect(live.details).toContain('bundle/terms/margin.md');
    expect(catalog.mutations).toEqual([]);
  });

  test('blocks remote-added and both-added without deleting or overwriting concurrent remote additions', async () => {
    const catalog = new InMemoryCatalog();
    catalog.seed('terms/rev', 'Revenue', 'v1\n');
    catalog.installSpies();

    const wsA = makeOkfWorkspace();
    const wsB = makeOkfWorkspace();
    expect((await runSyncPull(wsA)).success).toBe(true);
    expect((await runSyncPull(wsB)).success).toBe(true);

    // B creates two new entries and pushes.
    writeConcept(wsB, 'terms/remote-only', 'Remote Only', 'added by B');
    writeConcept(wsB, 'terms/collision', 'Collision', 'B version');
    expect((await runSyncPush(wsB)).success).toBe(true);
    catalog.mutations.length = 0;

    // A also independently adds terms/collision locally, and doesn't have terms/remote-only.
    writeConcept(wsA, 'terms/collision', 'Collision', 'A version');

    const dry = await runSyncPush(wsA, {validateOnly: true});
    expect(dry.success).toBe(false);
    expect(dry.details).toContain('bundle/terms/remote-only.md');
    expect(dry.details).toContain('added remotely since last sync');
    expect(dry.details).toContain('bundle/terms/collision.md');
    expect(dry.details).toContain('created both locally and remotely');
    expect(catalog.mutations).toEqual([]);

    const live = await runSyncPush(wsA);
    expect(live.success).toBe(false);
    expect(catalog.mutations).toEqual([]);
    expect(catalog.entries.has(`${GROUP}/entries/terms/remote-only`)).toBe(true);
  });

  test('blocks remote-modified-local-deleted and allows intentional delete when remote is unchanged', async () => {
    const catalog = new InMemoryCatalog();
    catalog.seed('terms/keep', 'Keep', 'k1\n');
    catalog.seed('terms/drop', 'Drop', 'd1\n');
    catalog.installSpies();

    const wsA = makeOkfWorkspace();
    const wsB = makeOkfWorkspace();
    expect((await runSyncPull(wsA)).success).toBe(true);
    expect((await runSyncPull(wsB)).success).toBe(true);

    // B edits terms/drop and pushes.
    writeConcept(wsB, 'terms/drop', 'Drop', 'd2 important edit');
    expect((await runSyncPush(wsB)).success).toBe(true);
    catalog.mutations.length = 0;

    // A deletes terms/drop locally -> must be blocked!
    fs.unlinkSync(path.join(wsA, 'bundle', 'terms', 'drop.md'));
    const blockedDry = await runSyncPush(wsA, {validateOnly: true});
    expect(blockedDry.success).toBe(false);
    expect(blockedDry.details).toContain('modified remotely while deleted locally');
    expect(catalog.mutations).toEqual([]);

    const blockedLive = await runSyncPush(wsA);
    expect(blockedLive.success).toBe(false);
    expect(catalog.entries.has(`${GROUP}/entries/terms/drop`)).toBe(true);

    // Meanwhile B (which has up-to-date base) intentionally deletes terms/drop -> succeeds!
    fs.unlinkSync(path.join(wsB, 'bundle', 'terms', 'drop.md'));
    expect((await runSyncPush(wsB)).success).toBe(true);
    expect(catalog.entries.has(`${GROUP}/entries/terms/drop`)).toBe(false);
    expect(readSyncState(wsB, GROUP)?.entries['terms/drop']).toBeUndefined();

    // Now that terms/drop is deleted on both sides, A's push prunes the ghost
    // base record cleanly so recreating terms/drop later succeeds without false conflict.
    expect((await runSyncPush(wsA)).success).toBe(true);
    expect(readSyncState(wsA, GROUP)?.entries['terms/drop']).toBeUndefined();
    writeConcept(wsA, 'terms/drop', 'Drop', 'recreated cleanly');
    expect((await runSyncPush(wsA)).success).toBe(true);
    expect(catalog.entries.has(`${GROUP}/entries/terms/drop`)).toBe(true);
  });

  test('blocks remote-deleted and local-modified-remote-deleted so stale workspaces do not resurrect deleted entries', async () => {
    const catalog = new InMemoryCatalog();
    catalog.seed('terms/keep', 'Keep', 'k1\n');
    catalog.seed('terms/gone-clean', 'Gone Clean', 'gc1\n');
    catalog.seed('terms/gone-edited', 'Gone Edited', 'ge1\n');
    catalog.installSpies();

    const wsA = makeOkfWorkspace();
    expect((await runSyncPull(wsA)).success).toBe(true);

    // Remote deletes both entries.
    catalog.deleteRemote('terms/gone-clean');
    catalog.deleteRemote('terms/gone-edited');

    // A edits gone-edited locally while leaving gone-clean untouched.
    writeConcept(wsA, 'terms/gone-edited', 'Gone Edited', 'local edit after remote delete');

    const dry = await runSyncPush(wsA, {validateOnly: true});
    expect(dry.success).toBe(false);
    expect(dry.details).toContain('bundle/terms/gone-clean.md');
    expect(dry.details).toContain('deleted remotely since last sync');
    expect(dry.details).toContain('bundle/terms/gone-edited.md');
    expect(dry.details).toContain('edited locally while deleted remotely');
    expect(dry.details).toContain('kcmd pull --force-remove');
    expect(catalog.mutations).toEqual([]);

    const live = await runSyncPush(wsA);
    expect(live.success).toBe(false);
    expect(catalog.mutations).toEqual([]);
    expect(catalog.entries.has(`${GROUP}/entries/terms/gone-clean`)).toBe(false);
    expect(catalog.entries.has(`${GROUP}/entries/terms/gone-edited`)).toBe(false);
  });

  test('allows converged identical edits on both sides as unchanged without false conflict', async () => {
    const catalog = new InMemoryCatalog();
    catalog.seed('terms/rev', 'Revenue', 'v1\n');
    catalog.installSpies();

    const wsA = makeOkfWorkspace();
    const wsB = makeOkfWorkspace();
    expect((await runSyncPull(wsA)).success).toBe(true);
    expect((await runSyncPull(wsB)).success).toBe(true);

    // Both workspaces make the exact same edit.
    writeConcept(wsB, 'terms/rev', 'Revenue', 'converged text');
    expect((await runSyncPush(wsB)).success).toBe(true);
    catalog.mutations.length = 0;

    writeConcept(wsA, 'terms/rev', 'Revenue', 'converged text');
    expect((await runSyncPush(wsA, {validateOnly: true})).success).toBe(true);
    expect((await runSyncPush(wsA)).success).toBe(true);
    expect(catalog.mutations).toEqual([]);
    // Sync state advanced to remote's latest updateTime.
    expect(readSyncState(wsA, GROUP)?.entries['terms/rev']?.remoteUpdateTime).toBe(
      catalog.entries.get(`${GROUP}/entries/terms/rev`)?.updateTime,
    );
  });

  test('detects silent remote content change via digest even when updateTime does not change', async () => {
    const catalog = new InMemoryCatalog();
    catalog.seed('terms/rev', 'Revenue', 'v1\n');
    catalog.installSpies();

    const ws = makeOkfWorkspace();
    expect((await runSyncPull(ws)).success).toBe(true);

    // Remote payload mutates WITHOUT bumping updateTime.
    catalog.mutateRemote(
      'terms/rev',
      (e) => {
        e.aspects![OVERVIEW] = {data: {content: 'silent remote edit\n', contentType: 'MARKDOWN'}};
      },
      false,
    );
    writeConcept(ws, 'terms/rev', 'Revenue', 'local edit');

    const res = await runSyncPush(ws, {validateOnly: true});
    expect(res.success).toBe(false);
    expect(res.details).toContain('modified both locally and remotely');
  });

  test('partial push failure updates sync state only for succeeded entries and preserves prior base for failed entries', async () => {
    const catalog = new InMemoryCatalog();
    catalog.seed('terms/ok', 'Ok', 'ok1\n');
    catalog.seed('terms/fail', 'Fail', 'fail1\n');
    catalog.installSpies();

    const ws = makeOkfWorkspace();
    expect((await runSyncPull(ws)).success).toBe(true);
    const prevFailBase = readSyncState(ws, GROUP)!.entries['terms/fail'];

    writeConcept(ws, 'terms/ok', 'Ok', 'ok2');
    writeConcept(ws, 'terms/fail', 'Fail', 'fail2');

    // Override batchChangeMetadata so index 0 (terms/fail) fails while index 1 (terms/ok) succeeds.
    spyOn(CatalogClient.prototype, 'batchChangeMetadata').mockImplementation(
      async (_p, _l, _g, changes: MetadataChange[]) => {
        const failIdx = changes.findIndex(
          (c) => c.updateEntryRequest?.entry.name === `${GROUP}/entries/terms/fail`,
        );
        for (let i = 0; i < changes.length; i++) {
          if (i !== failIdx) catalog.applyBatchChange(changes[i]);
        }
        return {
          status: 200,
          result: {
            name: 'projects/p/locations/us/operations/partial',
            done: true,
            metadata: {
              failedRequests: {
                [String(failIdx)]: {code: 3, message: 'INVALID_ARGUMENT'},
              },
            },
          },
        };
      },
    );

    const res = await runSyncPush(ws);
    expect(res.success).toBe(false);

    const after = readSyncState(ws, GROUP)!;
    expect(after.entries['terms/fail']).toEqual(prevFailBase);
    expect(after.entries['terms/ok'].remoteUpdateTime).toBe(
      catalog.entries.get(`${GROUP}/entries/terms/ok`)?.updateTime,
    );
  });

  test('ignores remote updateTime bumps from unmanaged system/tool aspects during push', async () => {
    const catalog = new InMemoryCatalog();
    catalog.seed('terms/rev', 'Revenue', 'v1\n');
    catalog.installSpies();

    const ws = makeOkfWorkspace();
    expect((await runSyncPull(ws)).success).toBe(true);

    // Knowledge Catalog attaches a background profiling aspect and bumps updateTime,
    // without touching any OKF-managed entrySource or aspect fields.
    catalog.mutateRemote(
      'terms/rev',
      (e) => {
        e.aspects!['dataplex-types.global.data-profile'] = {
          data: {rowCount: 1000},
        };
      },
      true,
    );
    writeConcept(ws, 'terms/rev', 'Revenue', 'v2 local edit');
    catalog.mutations.length = 0;

    expect((await runSyncPush(ws, {validateOnly: true})).success).toBe(true);
    expect((await runSyncPush(ws)).success).toBe(true);
    expect(catalog.mutations).toEqual(['update:terms/rev']);
  });

  test('fails closed on real lookupEntry error when base sync state exists', async () => {
    const catalog = new InMemoryCatalog();
    catalog.seed('terms/rev', 'Revenue', 'v1\n');
    catalog.installSpies();

    const ws = makeOkfWorkspace();
    expect((await runSyncPull(ws)).success).toBe(true);
    writeConcept(ws, 'terms/rev', 'Revenue', 'v2');

    spyOn(CatalogClient.prototype, 'lookupEntry').mockImplementation(
      async () => ({status: 500, message: 'INTERNAL'}) as any,
    );

    const res = await runSyncPush(ws);
    expect(res.success).toBe(false);
    expect(res.details).toContain('failed to verify remote state');
    expect(catalog.mutations).toEqual([]);
  });
});

describe('OKF pull and pull --dry-run preservation and conflict handling', () => {
  test('preserves unpushed local edits on entries unchanged remotely while updating other remote changes', async () => {
    const catalog = new InMemoryCatalog();
    catalog.seed('terms/local-edit', 'Local Edit', 'v1\n');
    catalog.seed('terms/remote-edit', 'Remote Edit', 'r1\n');
    catalog.installSpies();

    const wsA = makeOkfWorkspace();
    const wsB = makeOkfWorkspace();
    expect((await runSyncPull(wsA)).success).toBe(true);
    expect((await runSyncPull(wsB)).success).toBe(true);

    // B updates terms/remote-edit and adds terms/new-from-b.
    writeConcept(wsB, 'terms/remote-edit', 'Remote Edit', 'r2 from B');
    writeConcept(wsB, 'terms/new-from-b', 'New From B', 'brand new');
    expect((await runSyncPush(wsB)).success).toBe(true);

    // A edits terms/local-edit locally.
    const localFile = writeConcept(
      wsA,
      'terms/local-edit',
      'Local Edit',
      'v2 unpushed local work',
    );
    const localBefore = fs.readFileSync(localFile, 'utf8');

    // Dry run reports preservation and writes nothing.
    const dryLogs: string[] = [];
    spyOn(console, 'log').mockImplementation((m: any) => void dryLogs.push(String(m)));
    const dry = await runSyncPull(wsA, {dryRun: true});
    expect(dry.success).toBe(true);
    expect(dryLogs.join('\n')).toContain('would keep local edits in bundle/terms/local-edit.md');
    expect(dryLogs.join('\n')).toContain('would write bundle/terms/remote-edit.md');
    expect(dryLogs.join('\n')).toContain('would write bundle/terms/new-from-b.md');
    expect(fs.existsSync(path.join(wsA, 'bundle', 'terms', 'new-from-b.md'))).toBe(false);

    // Real pull updates remote-edit & new-from-b while keeping local-edit intact.
    const pulled = await runSyncPull(wsA);
    expect(pulled.success).toBe(true);
    expect(fs.readFileSync(localFile, 'utf8')).toBe(localBefore);
    expect(
      fs.readFileSync(path.join(wsA, 'bundle', 'terms', 'remote-edit.md'), 'utf8'),
    ).toContain('r2 from B');
    expect(
      fs.readFileSync(path.join(wsA, 'bundle', 'terms', 'new-from-b.md'), 'utf8'),
    ).toContain('brand new');

    // Now A can push its local edit cleanly with zero conflicts!
    catalog.mutations.length = 0;
    const pushed = await runSyncPush(wsA);
    expect(pushed.success).toBe(true);
    expect(catalog.mutations).toEqual(['update:terms/local-edit']);
    expect(
      catalog.entries.get(`${GROUP}/entries/terms/local-edit`)?.aspects?.[OVERVIEW]
        ?.data?.['content'],
    ).toContain('v2 unpushed local work');
    expect(
      catalog.entries.get(`${GROUP}/entries/terms/remote-edit`)?.aspects?.[OVERVIEW]
        ?.data?.['content'],
    ).toContain('r2 from B');
  });

  test('reports both-modified conflict, preserves local file, writes .kcmd/conflicts sidecar, and supports full non-destructive recovery', async () => {
    const catalog = new InMemoryCatalog();
    catalog.seed('terms/shared', 'Shared', 'v1\n');
    catalog.seed('terms/clean', 'Clean', 'c1\n');
    catalog.installSpies();

    const wsA = makeOkfWorkspace();
    const wsB = makeOkfWorkspace();
    expect((await runSyncPull(wsA)).success).toBe(true);
    expect((await runSyncPull(wsB)).success).toBe(true);

    // B edits both entries and pushes.
    writeConcept(wsB, 'terms/shared', 'Shared', 'B concurrent edit');
    writeConcept(wsB, 'terms/clean', 'Clean', 'c2 from B');
    expect((await runSyncPush(wsB)).success).toBe(true);

    // A edits terms/shared locally.
    const sharedFile = writeConcept(wsA, 'terms/shared', 'Shared', 'A concurrent edit');
    const localContent = fs.readFileSync(sharedFile, 'utf8');

    // pull --dry-run reports conflict and writes ZERO files (no clean update, no sidecar).
    const dry = await runSyncPull(wsA, {dryRun: true});
    expect(dry.success).toBe(false);
    expect(dry.details).toContain('bundle/terms/shared.md');
    expect(fs.readFileSync(sharedFile, 'utf8')).toBe(localContent);
    expect(
      fs.readFileSync(path.join(wsA, 'bundle', 'terms', 'clean.md'), 'utf8'),
    ).toContain('c1');
    expect(
      fs.existsSync(path.join(wsA, SYNC_STATE_DIR, 'conflicts')),
    ).toBe(false);

    // Real pull updates terms/clean, preserves terms/shared, and saves sidecar.
    const pulled = await runSyncPull(wsA);
    expect(pulled.success).toBe(false);
    expect(pulled.details).toContain('bundle/terms/shared.md');
    expect(pulled.details).toContain('.kcmd/conflicts/terms/shared.remote.md');
    expect(fs.readFileSync(sharedFile, 'utf8')).toBe(localContent);
    expect(
      fs.readFileSync(path.join(wsA, 'bundle', 'terms', 'clean.md'), 'utf8'),
    ).toContain('c2 from B');

    const sidecarFile = resolveConflictPath(wsA, 'terms/shared');
    expect(fs.existsSync(sidecarFile)).toBe(true);
    expect(fs.readFileSync(sidecarFile, 'utf8')).toContain('B concurrent edit');

    // Push is STILL blocked until conflict is resolved!
    expect((await runSyncPush(wsA, {validateOnly: true})).success).toBe(false);

    // Recovery step: remove conflicted file -> pull refreshes base and cleans sidecar -> write merged -> push succeeds!
    fs.unlinkSync(sharedFile);
    const resync = await runSyncPull(wsA);
    expect(resync.success).toBe(true);
    expect(fs.existsSync(sidecarFile)).toBe(false);
    expect(fs.readFileSync(sharedFile, 'utf8')).toContain('B concurrent edit');

    writeConcept(wsA, 'terms/shared', 'Shared', 'Merged A + B');
    expect((await runSyncPush(wsA, {validateOnly: true})).success).toBe(true);
    expect((await runSyncPush(wsA)).success).toBe(true);
    expect(
      catalog.entries.get(`${GROUP}/entries/terms/shared`)?.aspects?.[OVERVIEW]
        ?.data?.['content'],
    ).toContain('Merged A + B');
  });

  test('untracked local file differing from remote is preserved as conflict; matching untracked file records base cleanly', async () => {
    const catalog = new InMemoryCatalog();
    catalog.seed('terms/diff', 'Diff', 'remote body\n');
    catalog.seed('terms/same', 'Same', 'same body\n');
    catalog.installSpies();

    const ws = makeOkfWorkspace();
    const diffFile = writeConcept(ws, 'terms/diff', 'Diff', 'my local draft');
    const diffBefore = fs.readFileSync(diffFile, 'utf8');
    writeConcept(ws, 'terms/same', 'Same', 'same body');

    const pulled = await runSyncPull(ws);
    expect(pulled.success).toBe(false);
    expect(pulled.details).toContain('bundle/terms/diff.md');
    expect(pulled.details).not.toContain('bundle/terms/same.md');
    expect(fs.readFileSync(diffFile, 'utf8')).toBe(diffBefore);
    expect(fs.existsSync(resolveConflictPath(ws, 'terms/diff'))).toBe(true);

    const state = readSyncState(ws, GROUP)!;
    expect(state.entries['terms/same']).toBeDefined();
    expect(state.entries['terms/diff']).toBeUndefined();
  });

  test('pull without --force-remove keeps remote-deleted base record so push catches remote-deleted; --force-remove clears it', async () => {
    const catalog = new InMemoryCatalog();
    catalog.seed('terms/keep', 'Keep', 'k1\n');
    catalog.seed('terms/removed', 'Removed', 'r1\n');
    catalog.installSpies();

    const ws = makeOkfWorkspace();
    expect((await runSyncPull(ws)).success).toBe(true);

    catalog.deleteRemote('terms/removed');
    writeConcept(ws, 'terms/removed', 'Removed', 'edited locally');

    const warnings: string[] = [];
    spyOn(console, 'warn').mockImplementation((m: any) => void warnings.push(String(m)));
    expect((await runSyncPull(ws)).success).toBe(true);
    expect(warnings.join('\n')).toContain('unpushed local edits');
    expect(fs.existsSync(path.join(ws, 'bundle', 'terms', 'removed.md'))).toBe(true);

    // Next push still catches local-modified-remote-deleted!
    const blocked = await runSyncPush(ws, {validateOnly: true});
    expect(blocked.success).toBe(false);
    expect(blocked.details).toContain('edited locally while deleted remotely');

    // Explicit --force-remove drops the stale file and its sync-state record.
    expect((await runSyncPull(ws, {forceRemove: true})).success).toBe(true);
    expect(fs.existsSync(path.join(ws, 'bundle', 'terms', 'removed.md'))).toBe(false);
    expect(readSyncState(ws, GROUP)?.entries['terms/removed']).toBeUndefined();
    expect((await runSyncPush(ws, {validateOnly: true})).success).toBe(true);
  });
});

describe('Split --context-set workspaces and CLI commands integration', () => {
  test('split context-set workspace detects OKF conflicts while ignoring semantic-model entries', async () => {
    const catalog = new InMemoryCatalog();
    catalog.seed('terms/kpi', 'KPI', 'v1\n');
    // Seed a semantic-model entry in the same EntryGroup (owned by semantic leg, not OKF).
    catalog.seed('commerce__entity__customer', 'Customer', 'model entity', {
      entryType: SEMANTIC_ENTITY_TYPE,
    });
    catalog.installSpies();

    const wsA = makeOkfWorkspace('context-set.p.us.kb', '');
    const wsB = makeOkfWorkspace('context-set.p.us.kb', '');
    expect((await runSyncPull(wsA)).success).toBe(true);
    expect((await runSyncPull(wsB)).success).toBe(true);
    // Semantic entry is excluded from OKF sync state.
    expect(
      readSyncState(wsA, GROUP)?.entries['commerce__entity__customer'],
    ).toBeUndefined();

    // B edits terms/kpi and adds terms/extra.
    writeConcept(wsB, 'terms/kpi', 'KPI', 'v2 from B');
    writeConcept(wsB, 'terms/extra', 'Extra', 'added by B');
    expect((await runSyncPush(wsB)).success).toBe(true);
    catalog.mutations.length = 0;

    writeConcept(wsA, 'terms/kpi', 'KPI', 'v2 from A');
    const res = await runSyncPush(wsA, {validateOnly: true});
    expect(res.success).toBe(false);
    expect(res.details).toContain('bundle/terms/kpi.md');
    expect(res.details).toContain('bundle/terms/extra.md');
    expect(res.details).not.toContain('commerce__entity__customer');
    expect(catalog.mutations).toEqual([]);
  });

  test('CLI commands.push returns exit code 1 on conflict without calling updateEntryGroup, and commands.pull rejects on conflict', async () => {
    const catalog = new InMemoryCatalog();
    catalog.seed('agents', 'Root', 'v1\n');
    catalog.installSpies();

    const ws = makeOkfWorkspace();
    const prevCwd = process.cwd();
    spyOn(ApiContext, 'default').mockReturnValue(CTX);

    try {
      process.chdir(ws);
      expect(await cliPull()).toBe(0);

      // Remote changes agents; local changes agents title (which would trigger updateEntryGroup!).
      catalog.mutateRemote('agents', (e) => {
        e.aspects![OVERVIEW] = {data: {content: 'remote root edit\n', contentType: 'MARKDOWN'}};
      });
      writeConcept(ws, 'agents', 'Brand New Root Title', 'local root edit');
      catalog.mutations.length = 0;

      const errors: string[] = [];
      spyOn(console, 'error').mockImplementation((m: any) => void errors.push(String(m)));

      expect(await cliPush({validateOnly: true})).toBe(1);
      expect(await cliPush({})).toBe(1);
      expect(catalog.mutations).toEqual([]);
      expect(errors.join('\n')).toContain('Refusing to push');

      await expect(cliPull()).rejects.toThrow(/Pull preserved 1 conflicted local file/);
      expect(
        fs.readFileSync(path.join(ws, 'bundle', 'agents.md'), 'utf8'),
      ).toContain('local root edit');
    } finally {
      process.chdir(prevCwd);
    }
  });
});

describe('OKF push checks and the semantic-model half', () => {
  test('checkPush reports a conflict without writing or printing, and passes when there is none', async () => {
    const catalog = new InMemoryCatalog();
    catalog.seed('terms/kpi', 'KPI', 'v1\n');
    catalog.installSpies();
    const ws = makeOkfWorkspace('context-set.p.us.kb', '');
    expect((await runSyncPull(ws)).success).toBe(true);

    const sync = async () =>
      new CatalogSync(new CatalogClient(CTX), await CatalogSnapshot.fromPath(ws, CTX));
    const log = spyOn(console, 'log').mockClear();
    expect(await (await sync()).checkPush()).toEqual({success: true});

    catalog.seed('terms/kpi', 'KPI', 'v2 from elsewhere\n');
    writeConcept(ws, 'terms/kpi', 'KPI', 'v2 local');
    catalog.mutations.length = 0;
    log.mockClear();
    const checked = await (await sync()).checkPush();
    expect(checked.success).toBe(false);
    expect(checked.details).toContain('bundle/terms/kpi.md');
    expect(catalog.mutations).toEqual([]);
    expect(log).not.toHaveBeenCalled();
  });

  test('an OKF workspace refuses to delete a semantic model it does not manage', async () => {
    const catalog = new InMemoryCatalog();
    catalog.seed('commerce/entities/Customer', 'Customer', 'model entity', {
      entryType: SEMANTIC_ENTITY_TYPE,
    });
    catalog.installSpies();
    const ws = makeOkfWorkspace();
    writeConcept(ws, 'terms/rev', 'Revenue', 'body');

    for (const validateOnly of [true, false]) {
      const res = await runSyncPush(ws, {validateOnly});
      expect(res.success).toBe(false);
      expect(res.details).toContain('holds a semantic model');
      expect(res.details).toContain('commerce/entities/Customer');
      expect(res.details).toContain('--context-set');
    }
    expect(catalog.mutations).toEqual([]);
  });

  test('OKF pull and push keep the semantic-model section of the sync-state file', async () => {
    const catalog = new InMemoryCatalog();
    catalog.seed('terms/kpi', 'KPI', 'v1\n');
    catalog.installSpies();
    const ws = makeOkfWorkspace('context-set.p.us.kb', '');
    writeSyncStateSection(ws, GROUP, 'semanticModel', {model: 'm', remoteDigest: 'd', files: {}});

    expect((await runSyncPull(ws)).success).toBe(true);
    writeConcept(ws, 'terms/kpi', 'KPI', 'v2 local');
    expect((await runSyncPush(ws)).success).toBe(true);
    expect(readSyncStateDocument(ws, GROUP)?.['semanticModel']).toEqual({
      model: 'm', remoteDigest: 'd', files: {},
    });
    expect(readSyncState(ws, GROUP)?.entries['terms/kpi']).toBeDefined();
  });
});
