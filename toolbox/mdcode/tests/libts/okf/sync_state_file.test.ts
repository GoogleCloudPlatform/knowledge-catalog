// Tests the shared `.kcmd/sync-state.json` file: each half of a workspace
// reads and writes only its own section, so the OKF bundle half and the
// semantic-model half never drop each other's records.

import {afterEach, describe, expect, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  readSyncState,
  SYNC_STATE_VERSION,
  syncStatePath,
  writeSyncState,
} from '../../../src/libts/okf/sync_state';
import {
  readSyncStateDocument,
  resolveUnderConflicts,
  writeSyncStateSection,
} from '../../../src/libts/sync_state';

const GROUP = 'projects/p/locations/us/entryGroups/kb';
const OTHER_GROUP = 'projects/p/locations/us/entryGroups/other';
const dirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-sync-file-'));
  dirs.push(dir);
  return dir;
}

function okfState(entries: Record<string, string>) {
  return {
    version: SYNC_STATE_VERSION,
    entryGroup: GROUP,
    updatedAt: '',
    entries: Object.fromEntries(
      Object.entries(entries).map(([id, digest]) => [
        id,
        {
          entryName: `${GROUP}/entries/${id}`,
          remoteDigest: digest,
          localFileDigest: digest,
        },
      ]),
    ),
  } as const;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, {recursive: true, force: true});
});

describe('the shared sync-state file', () => {
  test('an OKF write keeps the semantic-model section, and the reverse', () => {
    const dir = tempDir();
    writeSyncStateSection(dir, GROUP, 'semanticModel', {model: 'm'});
    writeSyncState(dir, okfState({a: 'x'}));
    expect(readSyncStateDocument(dir, GROUP)?.['semanticModel']).toEqual({model: 'm'});

    writeSyncStateSection(dir, GROUP, 'semanticModel', {model: 'n'});
    expect(Object.keys(readSyncState(dir, GROUP)!.entries)).toEqual(['a']);
    expect(readSyncStateDocument(dir, GROUP)?.['semanticModel']).toEqual({model: 'n'});
  });

  test('a semantic-only file reads as no OKF base, so a fresh bundle is not treated as stale', () => {
    const dir = tempDir();
    writeSyncStateSection(dir, GROUP, 'semanticModel', {model: 'm'});
    const doc = JSON.parse(fs.readFileSync(syncStatePath(dir), 'utf8'));
    expect('entries' in doc).toBe(false);
    expect(readSyncState(dir, GROUP)).toBeUndefined();
  });

  test('removing a section keeps the others; a file for another entry group is replaced', () => {
    const dir = tempDir();
    writeSyncState(dir, okfState({a: 'x'}));
    writeSyncStateSection(dir, GROUP, 'semanticModel', {model: 'm'});
    writeSyncStateSection(dir, GROUP, 'semanticModel', undefined);
    const doc = readSyncStateDocument(dir, GROUP)!;
    expect('semanticModel' in doc).toBe(false);
    expect(Object.keys(readSyncState(dir, GROUP)!.entries)).toEqual(['a']);

    writeSyncStateSection(dir, OTHER_GROUP, 'semanticModel', {model: 'o'});
    expect(readSyncStateDocument(dir, GROUP)).toBeUndefined();
    expect(readSyncState(dir, OTHER_GROUP)).toBeUndefined();
    expect(readSyncStateDocument(dir, OTHER_GROUP)?.['semanticModel']).toEqual({model: 'o'});
  });

  test('the header leads and sections follow in name order', () => {
    const dir = tempDir();
    writeSyncStateSection(dir, GROUP, 'semanticModel', {model: 'm'});
    writeSyncState(dir, okfState({a: 'x'}));
    const keys = Object.keys(JSON.parse(fs.readFileSync(syncStatePath(dir), 'utf8')));
    expect(keys).toEqual(['version', 'entryGroup', 'updatedAt', 'entries', 'semanticModel']);
  });

  test('an OKF section that is not an object fails closed', () => {
    const dir = tempDir();
    fs.mkdirSync(path.dirname(syncStatePath(dir)), {recursive: true});
    fs.writeFileSync(
      syncStatePath(dir),
      JSON.stringify({version: SYNC_STATE_VERSION, entryGroup: GROUP, entries: []}),
    );
    expect(() => readSyncState(dir, GROUP)).toThrow(/Malformed sync state/);
  });

  test('conflict paths stay under .kcmd/conflicts/', () => {
    const dir = tempDir();
    expect(resolveUnderConflicts(dir, 'semantic-model/a.remote.yaml')).toBe(
      path.resolve(dir, '.kcmd', 'conflicts', 'semantic-model', 'a.remote.yaml'),
    );
    expect(() => resolveUnderConflicts(dir, '../x')).toThrow(/escapes/);
    expect(() => resolveUnderConflicts(dir, '/x')).toThrow(/escapes/);
  });
});
