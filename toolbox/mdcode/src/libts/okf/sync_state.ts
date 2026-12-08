// Local base sync state, pure 3-way conflict planning, and conflict-sidecar
// storage for OKF workspaces.
//
// Stored outside `bundle/` at `<workspace>/.kcmd/sync-state.json` so `bundle/`
// stays pure OKF, frontmatter round-trips stay untouched, and fresh git clones
// (which have no `.kcmd/sync-state.json`) are cleanly distinguished from
// workspaces that have previously pulled or pushed.

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import * as gcp from '../gcp';
import {OVERVIEW_ASPECT_KEY, typeFacetKey} from './catalog_residue';

export const SYNC_STATE_DIR = '.kcmd';
export const SYNC_STATE_FILE = 'sync-state.json';
export const CONFLICTS_DIR = 'conflicts';
export const SYNC_STATE_VERSION = 1;

// entrySource fields an OKF concept owns; a remote value with no local
// counterpart still differs, since the update rewrites `entry_source` whole.
export const OKF_SOURCE_FIELDS = ['displayName', 'description', 'resource'];
export const SERVER_SOURCE_FIELDS = new Set(['createTime', 'updateTime']);

export interface EntryBaseState {
  /** Full Dataplex entry name (`projects/<p>/locations/<l>/entryGroups/<g>/entries/<id>`). */
  entryName: string;
  /** Remote `entry.updateTime ?? entry.entrySource?.updateTime` observed at last sync. */
  remoteUpdateTime?: string;
  /**
   * Sorted aspect keys owned by the OKF concept at last sync. When present,
   * remote digests hash only these aspect keys so system or tool-attached
   * aspects (e.g. profiling, governance) do not cause false conflicts.
   */
  aspectKeys?: string[];
  /**
   * SHA-256 hex digest of the canonical OKF-managed remote entry payload
   * (`entryType`, non-server `entrySource` fields, and managed `aspects` data)
   * at last sync.
   */
  remoteDigest: string;
  /** SHA-256 hex digest of the local `.md` concept file UTF-8 bytes at last sync. */
  localFileDigest: string;
}

export interface OkfSyncState {
  version: typeof SYNC_STATE_VERSION;
  entryGroup: string;
  updatedAt: string;
  entries: Record<string, EntryBaseState>;
}

export type PushConflictKind =
  | 'both-modified'
  | 'remote-modified'
  | 'both-added'
  | 'remote-added'
  | 'remote-modified-local-deleted'
  | 'remote-deleted'
  | 'local-modified-remote-deleted';

export interface PushConflict {
  localName: string;
  bundlePath: string;
  entryName: string;
  kind: PushConflictKind;
  baseUpdateTime?: string;
  remoteUpdateTime?: string;
}

export type PullConflictKind = 'both-modified' | 'untracked-local-diff';

export interface PullConflict {
  localName: string;
  bundlePath: string;
  entryName: string;
  kind: PullConflictKind;
  remoteUpdateTime?: string;
  sidecarPath?: string;
}

export type PullAction = 'write' | 'unchanged' | 'preserve-local' | 'conflict';

export function sha256Text(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function fileDigest(filePath: string | undefined): string | undefined {
  if (!filePath || !fs.existsSync(filePath)) return undefined;
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v as object).sort()) {
        const inner = (v as Record<string, unknown>)[key];
        if (inner !== undefined) out[key] = sort(inner);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(sort(value ?? null));
}

export function remoteUpdateTimeOf(entry: gcp.Entry | undefined): string | undefined {
  return entry?.updateTime || entry?.entrySource?.updateTime || undefined;
}

/**
 * Aspect keys managed by an OKF concept entry: every aspect key the concept
 * carries, plus `overview` and the entry type's facet aspect so remote edits
 * adding an overview or facet to a previously empty entry are still detected.
 */
export function okfManagedAspectKeys(entry: gcp.Entry): string[] {
  const keys = new Set<string>(Object.keys(entry.aspects ?? {}));
  keys.add(OVERVIEW_ASPECT_KEY);
  const facet = typeFacetKey(entry.entryType);
  if (facet) keys.add(facet);
  return [...keys].sort();
}

/**
 * Canonical SHA-256 digest of a Dataplex entry's managed content: `entryType`,
 * non-server `entrySource` fields, and `aspects` data.
 *
 * When `aspectKeys` is provided, only those aspect keys are hashed so unrelated
 * system or tool-attached aspects (profiling, governance, etc.) are ignored.
 */
export function entryContentDigest(
  entry: gcp.Entry,
  aspectKeys?: readonly string[],
): string {
  const source = (entry.entrySource ?? {}) as Record<string, unknown>;
  const normSource: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(source), ...OKF_SOURCE_FIELDS])) {
    if (SERVER_SOURCE_FIELDS.has(key)) continue;
    const val = source[key];
    if (val !== undefined && val !== null) {
      normSource[key] = val;
    }
  }
  const normAspects: Record<string, unknown> = {};
  if (aspectKeys !== undefined) {
    for (const key of aspectKeys) {
      if (entry.aspects && key in entry.aspects) {
        normAspects[key] = entry.aspects[key]?.data ?? {};
      }
    }
  } else {
    for (const [key, aspect] of Object.entries(entry.aspects ?? {})) {
      normAspects[key] = aspect?.data ?? {};
    }
  }
  return sha256Text(
    canonicalJson({
      entryType: entry.entryType ?? '',
      entrySource: normSource,
      aspects: normAspects,
    }),
  );
}

/**
 * Computes the effective remote entry produced by pushing `pushed` over
 * `remoteBefore` with `updateMask: 'aspects,entry_source'` and
 * `deleteMissingAspects: false`.
 */
export function mergedPostPushEntry(
  remoteBefore: gcp.Entry | undefined,
  pushed: gcp.Entry,
): gcp.Entry {
  const mergedAspects: Record<string, gcp.Aspect> = {
    ...(remoteBefore?.aspects ?? {}),
    ...(pushed.aspects ?? {}),
  };
  return {
    ...(remoteBefore ?? {}),
    ...pushed,
    entryType: remoteBefore?.entryType || pushed.entryType,
    entrySource: pushed.entrySource,
    aspects: Object.keys(mergedAspects).length ? mergedAspects : undefined,
  };
}

/**
 * True when the live remote entry diverged from `base`.
 *
 * When `fullRemote` is true (fetched with `view: 'ALL'`), the canonical content
 * digest over the managed aspect keys decides, so server-side `updateTime`
 * bumps from unrelated system aspects do not trigger false conflicts. When only
 * a list stub is available (`fullRemote === false`), `remoteUpdateTime` is used.
 */
export function hasRemoteChanged(
  base: EntryBaseState,
  remote: gcp.Entry,
  fullRemote: boolean,
  aspectKeys?: readonly string[],
): boolean {
  if (fullRemote) {
    return (
      entryContentDigest(remote, aspectKeys ?? base.aspectKeys) !==
      base.remoteDigest
    );
  }
  const liveUpdateTime = remoteUpdateTimeOf(remote);
  if (
    base.remoteUpdateTime &&
    liveUpdateTime &&
    base.remoteUpdateTime !== liveUpdateTime
  ) {
    return true;
  }
  return false;
}

/**
 * True when pull planning needs a semantic comparison between the local file
 * and the remote entry (exact bytes differ, and either there is no base state
 * or both sides changed since base).
 */
export function needsPullSemanticMatch(input: {
  currentLocalDigest?: string;
  renderedDigest: string;
  base?: EntryBaseState;
  remoteEntry: gcp.Entry;
}): boolean {
  const {currentLocalDigest, renderedDigest, base, remoteEntry} = input;
  if (currentLocalDigest === undefined || currentLocalDigest === renderedDigest) {
    return false;
  }
  if (!base) return true;
  const localChanged = currentLocalDigest !== base.localFileDigest;
  const remoteChanged = hasRemoteChanged(base, remoteEntry, true);
  return localChanged && remoteChanged;
}

/** Pure 3-way decision for one pulled entry. */
export function classifyPullEntry(input: {
  currentLocalDigest?: string;
  renderedDigest: string;
  base?: EntryBaseState;
  remoteEntry: gcp.Entry;
  localMatchesRemote: boolean;
}): {action: PullAction; conflictKind?: PullConflictKind} {
  const {
    currentLocalDigest,
    renderedDigest,
    base,
    remoteEntry,
    localMatchesRemote,
  } = input;
  if (currentLocalDigest === undefined) {
    return {action: 'write'};
  }
  if (base) {
    const localChanged = currentLocalDigest !== base.localFileDigest;
    const remoteChanged = hasRemoteChanged(base, remoteEntry, true);
    if (!localChanged && !remoteChanged) {
      return {action: 'unchanged'};
    }
    if (!localChanged && remoteChanged) {
      return {action: 'write'};
    }
    if (localChanged && !remoteChanged) {
      return {action: 'preserve-local'};
    }
    if (currentLocalDigest === renderedDigest || localMatchesRemote) {
      return {action: 'unchanged'};
    }
    return {action: 'conflict', conflictKind: 'both-modified'};
  }
  if (currentLocalDigest === renderedDigest || localMatchesRemote) {
    return {action: 'unchanged'};
  }
  return {action: 'conflict', conflictKind: 'untracked-local-diff'};
}

/** Pure 3-way conflict classifier for an OKF push against `baseState`. */
export function classifyPushConflicts(input: {
  baseState: OkfSyncState;
  localEntries: readonly gcp.Entry[];
  existing: ReadonlyMap<string, gcp.Entry>;
  lookedUpRemote: ReadonlyMap<string, gcp.Entry>;
  unchanged: ReadonlySet<string>;
  toDelete: readonly gcp.Entry[];
  localKeyOf: (entry: gcp.Entry) => string;
  bundlePathOf: (localName: string) => string;
  localDigestOf: (entryName: string) => string | undefined;
}): PushConflict[] {
  const {
    baseState,
    localEntries,
    existing,
    lookedUpRemote,
    unchanged,
    toDelete,
    localKeyOf,
    bundlePathOf,
    localDigestOf,
  } = input;

  const conflicts: PushConflict[] = [];
  for (const entry of localEntries) {
    if (unchanged.has(entry.name)) continue;
    const localName = localKeyOf(entry);
    const bundlePath = bundlePathOf(localName);
    const base = baseState.entries[localName];
    const localDigest = localDigestOf(entry.name);
    const localChanged = base ? localDigest !== base.localFileDigest : true;

    if (existing.has(entry.name)) {
      const liveRemote =
        lookedUpRemote.get(entry.name) ?? existing.get(entry.name)!;
      const hasFullRemote = lookedUpRemote.has(entry.name);
      if (base) {
        if (hasRemoteChanged(base, liveRemote, hasFullRemote)) {
          conflicts.push({
            localName,
            bundlePath,
            entryName: entry.name,
            kind: localChanged ? 'both-modified' : 'remote-modified',
            baseUpdateTime: base.remoteUpdateTime,
            remoteUpdateTime: remoteUpdateTimeOf(liveRemote),
          });
        }
      } else {
        conflicts.push({
          localName,
          bundlePath,
          entryName: entry.name,
          kind: 'both-added',
          remoteUpdateTime: remoteUpdateTimeOf(liveRemote),
        });
      }
    } else if (base) {
      conflicts.push({
        localName,
        bundlePath,
        entryName: entry.name,
        kind: localChanged ? 'local-modified-remote-deleted' : 'remote-deleted',
        baseUpdateTime: base.remoteUpdateTime,
      });
    }
  }

  for (const remoteStub of toDelete) {
    const localName = localKeyOf(remoteStub);
    const bundlePath = bundlePathOf(localName);
    const base = baseState.entries[localName];
    if (!base) {
      conflicts.push({
        localName,
        bundlePath,
        entryName: remoteStub.name,
        kind: 'remote-added',
        remoteUpdateTime: remoteUpdateTimeOf(remoteStub),
      });
    } else {
      const liveRemote = lookedUpRemote.get(remoteStub.name) ?? remoteStub;
      const hasFullRemote = lookedUpRemote.has(remoteStub.name);
      if (hasRemoteChanged(base, liveRemote, hasFullRemote)) {
        conflicts.push({
          localName,
          bundlePath,
          entryName: remoteStub.name,
          kind: 'remote-modified-local-deleted',
          baseUpdateTime: base.remoteUpdateTime,
          remoteUpdateTime: remoteUpdateTimeOf(liveRemote),
        });
      }
    }
  }

  conflicts.sort((a, b) => a.bundlePath.localeCompare(b.bundlePath));
  return conflicts;
}

export function syncStatePath(basePath: string): string {
  return path.join(basePath, SYNC_STATE_DIR, SYNC_STATE_FILE);
}

export function relativeSyncStatePath(): string {
  return `${SYNC_STATE_DIR}/${SYNC_STATE_FILE}`;
}

function invalidSyncStateError(reason: string): Error {
  return new Error(
    `${reason} in '${relativeSyncStatePath()}'. ` +
      `Remove '${relativeSyncStatePath()}' and run 'kcmd pull' to rebuild base sync state ` +
      `(locally edited files that differ from Knowledge Catalog will be preserved and reported as conflicts).`,
  );
}

function isValidRecord(value: unknown): value is EntryBaseState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r['entryName'] === 'string' &&
    r['entryName'].length > 0 &&
    typeof r['remoteDigest'] === 'string' &&
    typeof r['localFileDigest'] === 'string' &&
    (r['remoteUpdateTime'] === undefined ||
      typeof r['remoteUpdateTime'] === 'string') &&
    (r['aspectKeys'] === undefined ||
      (Array.isArray(r['aspectKeys']) &&
        r['aspectKeys'].every((k) => typeof k === 'string')))
  );
}

/**
 * Reads `<basePath>/.kcmd/sync-state.json`.
 *
 * Returns `undefined` when the file does not exist (fresh git clone / untracked
 * workspace) or when it belongs to a different entry group. Throws an error if
 * the file exists but is malformed so conflict protection never fails open.
 */
export function readSyncState(
  basePath: string,
  entryGroup: string,
): OkfSyncState | undefined {
  const file = syncStatePath(basePath);
  if (!fs.existsSync(file)) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err: any) {
    throw invalidSyncStateError(`Invalid sync state: ${err?.message || err}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw invalidSyncStateError('Invalid sync state: expected a JSON object');
  }
  const obj = parsed as Record<string, unknown>;
  if (obj['version'] !== SYNC_STATE_VERSION) {
    throw invalidSyncStateError(
      `Unsupported sync state version '${String(obj['version'])}'`,
    );
  }
  if (
    typeof obj['entryGroup'] !== 'string' ||
    !obj['entries'] ||
    typeof obj['entries'] !== 'object' ||
    Array.isArray(obj['entries'])
  ) {
    throw invalidSyncStateError('Malformed sync state');
  }
  if (obj['entryGroup'] !== entryGroup) {
    return undefined;
  }

  const entries: Record<string, EntryBaseState> = {};
  for (const [k, v] of Object.entries(obj['entries'] as Record<string, unknown>)) {
    if (!isValidRecord(v)) {
      throw invalidSyncStateError(`Malformed entry record '${k}'`);
    }
    entries[k] = {
      entryName: v.entryName,
      ...(v.remoteUpdateTime ? {remoteUpdateTime: v.remoteUpdateTime} : {}),
      ...(v.aspectKeys ? {aspectKeys: [...v.aspectKeys]} : {}),
      remoteDigest: v.remoteDigest,
      localFileDigest: v.localFileDigest,
    };
  }

  return {
    version: SYNC_STATE_VERSION,
    entryGroup: obj['entryGroup'],
    updatedAt: typeof obj['updatedAt'] === 'string' ? obj['updatedAt'] : '',
    entries,
  };
}

/** Atomically writes `<basePath>/.kcmd/sync-state.json`. */
export function writeSyncState(basePath: string, state: OkfSyncState): void {
  const dir = path.join(basePath, SYNC_STATE_DIR);
  fs.mkdirSync(dir, {recursive: true});
  const sortedEntries: Record<string, EntryBaseState> = {};
  for (const key of Object.keys(state.entries).sort()) {
    sortedEntries[key] = state.entries[key];
  }
  const payload =
    JSON.stringify(
      {
        version: SYNC_STATE_VERSION,
        entryGroup: state.entryGroup,
        updatedAt: state.updatedAt,
        entries: sortedEntries,
      },
      null,
      2,
    ) + '\n';
  const target = syncStatePath(basePath);
  const tmp = path.join(
    dir,
    `.${SYNC_STATE_FILE}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  let renamed = false;
  try {
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, target);
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        fs.rmSync(tmp, {force: true});
      } catch {
        // Best-effort cleanup of temp file.
      }
    }
  }
}

/**
 * Resolves `<basePath>/.kcmd/conflicts/<localName>.remote.md`, rejecting any
 * entry ID that could escape `.kcmd/conflicts/`.
 */
export function resolveConflictPath(basePath: string, localName: string): string {
  if (
    !localName ||
    localName.includes('\0') ||
    path.posix.isAbsolute(localName) ||
    path.win32.isAbsolute(localName)
  ) {
    throw new Error(`entry id '${localName}' escapes ${SYNC_STATE_DIR}/${CONFLICTS_DIR}/`);
  }
  const root = path.resolve(basePath, SYNC_STATE_DIR, CONFLICTS_DIR);
  const file = path.resolve(root, `${localName}.remote.md`);
  if (!file.startsWith(root + path.sep)) {
    throw new Error(`entry id '${localName}' escapes ${SYNC_STATE_DIR}/${CONFLICTS_DIR}/`);
  }
  return file;
}

export function relativeConflictPath(localName: string): string {
  return `${SYNC_STATE_DIR}/${CONFLICTS_DIR}/${localName}.remote.md`;
}

export function writeConflictRemoteCopy(
  basePath: string,
  localName: string,
  content: string,
): string {
  const file = resolveConflictPath(basePath, localName);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, content, 'utf8');
  return relativeConflictPath(localName);
}

export function removeConflictRemoteCopy(
  basePath: string,
  localName: string,
): void {
  let file: string;
  try {
    file = resolveConflictPath(basePath, localName);
  } catch {
    return;
  }
  if (!fs.existsSync(file)) return;
  fs.unlinkSync(file);
  const stopAt = path.resolve(basePath, SYNC_STATE_DIR);
  let cur = path.dirname(file);
  while (cur.startsWith(stopAt + path.sep) && cur !== stopAt) {
    if (!fs.existsSync(cur) || fs.readdirSync(cur).length > 0) break;
    fs.rmdirSync(cur);
    cur = path.dirname(cur);
  }
}

function describePushConflict(c: PushConflict): string {
  const at = c.remoteUpdateTime ? ` (remote updated ${c.remoteUpdateTime})` : '';
  switch (c.kind) {
    case 'both-modified':
      return `  - ${c.bundlePath}: modified both locally and remotely since last sync${at}`;
    case 'remote-modified':
      return `  - ${c.bundlePath}: modified remotely since last sync (local copy is stale)${at}`;
    case 'both-added':
      return `  - ${c.bundlePath}: created both locally and remotely since last sync${at}`;
    case 'remote-added':
      return `  - ${c.bundlePath}: added remotely since last sync (absent locally; would be deleted)${at}`;
    case 'remote-modified-local-deleted':
      return `  - ${c.bundlePath}: modified remotely while deleted locally${at}`;
    case 'remote-deleted':
      return `  - ${c.bundlePath}: deleted remotely since last sync (local copy would re-create it)`;
    case 'local-modified-remote-deleted':
      return `  - ${c.bundlePath}: edited locally while deleted remotely since last sync`;
  }
}

export function formatPushConflicts(
  conflicts: readonly PushConflict[],
  dryRun: boolean,
): string {
  const count = conflicts.length;
  const hasRemoteDeleted = conflicts.some(
    (c) =>
      c.kind === 'remote-deleted' || c.kind === 'local-modified-remote-deleted',
  );
  const header = dryRun
    ? `Dry run detected ${count} remote conflict(s) against the workspace base snapshot (no changes sent):`
    : `Refusing to push: ${count} remote conflict(s) detected against the workspace base snapshot (nothing sent):`;
  const lines = [
    header,
    ...conflicts.map(describePushConflict),
    '',
    'To recover without losing remote or local work:',
    '  1. Run `kcmd pull --dry-run` to preview incoming remote changes and any two-sided conflicts.',
    hasRemoteDeleted
      ? '  2. Run `kcmd pull` (or `kcmd pull --force-remove` to drop unmodified files deleted remotely). Your unpushed local edits are preserved; two-sided conflicts are saved under `.kcmd/conflicts/` for manual diff/merge.'
      : '  2. Run `kcmd pull` to fetch non-conflicting remote changes. Your unpushed local edits are preserved; any two-sided conflicts are saved under `.kcmd/conflicts/` for manual diff/merge.',
    '  3. Merge any reported conflicts into `bundle/`, then re-run `kcmd push --dry-run` and `kcmd push`.',
  ];
  return lines.join('\n');
}

function describePullConflict(c: PullConflict): string {
  const at = c.remoteUpdateTime ? ` (remote updated ${c.remoteUpdateTime})` : '';
  const sidecar = c.sidecarPath ? ` — remote copy saved to ${c.sidecarPath}` : '';
  if (c.kind === 'untracked-local-diff') {
    return `  - ${c.bundlePath}: local file has unpushed changes that differ from Knowledge Catalog${at}${sidecar}`;
  }
  return `  - ${c.bundlePath}: modified both locally and remotely since last sync${at}${sidecar}`;
}

export function formatPullConflicts(
  conflicts: readonly PullConflict[],
  dryRun: boolean,
): string {
  const count = conflicts.length;
  const header = dryRun
    ? `Dry run detected ${count} pull conflict(s) where local files differ from remote changes (no files written):`
    : `Pull preserved ${count} conflicted local file(s) instead of overwriting unpushed local edits:`;
  const lines = [
    header,
    ...conflicts.map(describePullConflict),
    '',
    'To resolve without losing work:',
    dryRun
      ? '  1. Run `kcmd pull` to fetch non-conflicting entries and save incoming remote copies under `.kcmd/conflicts/`.'
      : '  1. Compare each local file against its saved remote copy (e.g. `diff -u <bundle-file> <conflict-file>`) and merge your changes to a backup copy.',
    '  2. Remove the conflicted file from `bundle/` and re-run `kcmd pull` to sync the latest remote base.',
    '  3. Copy your merged file back into `bundle/`, then run `kcmd push --dry-run` and `kcmd push`.',
  ];
  return lines.join('\n');
}
