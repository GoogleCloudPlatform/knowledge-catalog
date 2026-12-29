// The workspace's local sync-state file, shared by every half of a workspace.
//
// `<workspace>/.kcmd/sync-state.json` records, per entry group, what each half
// last synced with Knowledge Catalog: the OKF bundle half keeps its per-entry
// records under `entries` (see okf/sync_state.ts), and the semantic-model half
// keeps its per-file records under `semanticModel` (see
// semantic/sync_state.ts). Each half reads and writes only its own section, so
// a pull or push of one half never drops what the other half recorded.
//
// The file lives outside `bundle/` and `catalog/` so the authored files stay
// pure, and a fresh git clone (which has no `.kcmd/`) is told apart from a
// workspace that has synced before.

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export const SYNC_STATE_DIR = '.kcmd';
export const SYNC_STATE_FILE = 'sync-state.json';
export const CONFLICTS_DIR = 'conflicts';
export const SYNC_STATE_VERSION = 1;

/** The parsed top level of the sync-state file: one key per section. */
export type SyncStateDocument = Record<string, unknown>;

export function sha256Text(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** SHA-256 hex digest of a file's bytes, or undefined when it does not exist. */
export function fileDigest(filePath: string | undefined): string | undefined {
  if (!filePath || !fs.existsSync(filePath)) return undefined;
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/** JSON with object keys sorted at every level and `undefined` members dropped. */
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

export function syncStatePath(basePath: string): string {
  return path.join(basePath, SYNC_STATE_DIR, SYNC_STATE_FILE);
}

export function relativeSyncStatePath(): string {
  return `${SYNC_STATE_DIR}/${SYNC_STATE_FILE}`;
}

/** Which workspace half is reading or writing the sync-state file. */
export type SyncStateMode = 'okf' | 'semantic' | 'split';

/** The error for a sync-state file that cannot be trusted, with the way out. */
export function invalidSyncStateError(
  reason: string,
  mode: SyncStateMode = 'okf',
): Error {
  const file = relativeSyncStatePath();
  if (mode === 'semantic') {
    return new Error(
      `${reason} in '${file}'. ` +
        `Back up any locally edited model, profile, and overview files first, ` +
        `then remove '${file}' and run 'kcmd pull' to rebuild base sync state. ` +
        `Without sync state, semantic 'kcmd pull' overwrites local files with ` +
        `Knowledge Catalog's version.`,
    );
  }
  if (mode === 'split') {
    return new Error(
      `${reason} in '${file}'. ` +
        `Back up any locally edited semantic model, profile, and overview files first, ` +
        `then remove '${file}' and run 'kcmd pull' to rebuild base sync state. ` +
        `Without sync state, OKF bundle files are preserved as conflicts, whereas ` +
        `semantic model files are overwritten with Knowledge Catalog's version.`,
    );
  }
  return new Error(
    `${reason} in '${file}'. ` +
      `Remove '${file}' and run 'kcmd pull' to rebuild base sync state ` +
      `(locally edited files that differ from Knowledge Catalog will be preserved and reported as conflicts).`,
  );
}

/**
 * Reads the sync-state file of `basePath` for `entryGroup` (a full
 * `projects/<p>/locations/<l>/entryGroups/<g>` name).
 *
 * Returns undefined when the file does not exist or records another entry
 * group. Throws when the file exists but cannot be trusted, so conflict
 * protection never fails open.
 */
export function readSyncStateDocument(
  basePath: string,
  entryGroup: string,
  mode: SyncStateMode = 'okf',
): SyncStateDocument | undefined {
  const doc = readAnySyncStateDocument(basePath, mode);
  if (!doc || doc['entryGroup'] !== entryGroup) return undefined;
  return doc;
}

function readAnySyncStateDocument(
  basePath: string,
  mode: SyncStateMode = 'okf',
): SyncStateDocument | undefined {
  const file = syncStatePath(basePath);
  if (!fs.existsSync(file)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err: any) {
    throw invalidSyncStateError(`Invalid sync state: ${err?.message || err}`, mode);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw invalidSyncStateError('Invalid sync state: expected a JSON object', mode);
  }
  const doc = parsed as SyncStateDocument;
  if (doc['version'] !== SYNC_STATE_VERSION) {
    throw invalidSyncStateError(
      `Unsupported sync state version '${String(doc['version'])}'`,
      mode,
    );
  }
  if (typeof doc['entryGroup'] !== 'string') {
    throw invalidSyncStateError('Malformed sync state', mode);
  }
  return doc;
}

/**
 * Sets one section of the sync-state file of `basePath` and keeps every other
 * section, then writes the file atomically. `value` undefined removes the
 * section. A file that records another entry group is replaced, since its
 * records describe a different scope.
 */
export function writeSyncStateSection(
  basePath: string,
  entryGroup: string,
  section: string,
  value: unknown,
  mode: SyncStateMode = 'okf',
): void {
  const existing = readAnySyncStateDocument(basePath, mode);
  const doc: SyncStateDocument =
    existing && existing['entryGroup'] === entryGroup ? {...existing} : {};
  if (value === undefined) {
    if (!(section in doc)) return;
    delete doc[section];
  } else {
    doc[section] = value;
  }
  // The header keys go first so the file reads the same way for every writer.
  const {version: _v, entryGroup: _g, updatedAt: _u, ...sections} = doc;
  const ordered: SyncStateDocument = {
    version: SYNC_STATE_VERSION,
    entryGroup,
    updatedAt: new Date().toISOString(),
  };
  for (const key of Object.keys(sections).sort()) ordered[key] = sections[key];
  writeFileAtomically(
    syncStatePath(basePath),
    JSON.stringify(ordered, null, 2) + '\n',
  );
}

/** Writes `content` to `target` through a temporary file and a rename. */
export function writeFileAtomically(target: string, content: string): void {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, {recursive: true});
  const tmp = path.join(
    dir,
    `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  let renamed = false;
  try {
    fs.writeFileSync(tmp, content, 'utf8');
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
 * Resolves `relative` under `<basePath>/.kcmd/conflicts/`, rejecting any path
 * that could escape that directory.
 */
export function resolveUnderConflicts(basePath: string, relative: string): string {
  const escapes = () =>
    new Error(`'${relative}' escapes ${SYNC_STATE_DIR}/${CONFLICTS_DIR}/`);
  if (
    !relative ||
    relative.includes('\0') ||
    path.posix.isAbsolute(relative) ||
    path.win32.isAbsolute(relative)
  ) {
    throw escapes();
  }
  const root = path.resolve(basePath, SYNC_STATE_DIR, CONFLICTS_DIR);
  const file = path.resolve(root, relative);
  if (!file.startsWith(root + path.sep)) throw escapes();
  return file;
}

/**
 * Deletes `file` under `<basePath>/.kcmd/` if it exists, then each directory
 * that leaves empty, stopping at `.kcmd/`.
 */
export function removeUnderSyncStateDir(basePath: string, file: string): void {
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
