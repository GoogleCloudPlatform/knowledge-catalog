// The semantic-model half's record in the workspace sync-state file, and the
// three-way decisions pull and push make with it.
//
// The record lives in the `semanticModel` section of
// `<workspace>/.kcmd/sync-state.json` (see ../sync_state.ts). It holds, for the
// one model of the entry group, what Knowledge Catalog held at the last sync
// and what each of the model's local files held then:
//
//   - `remoteDigest`: a digest of the model as pull reads it from the catalog
//     (the files pull would build from it, in pull's normal form, and its
//     overview sidecars). It changes only when the model's content changes, so
//     system aspects, labels and timestamps never cause a false conflict.
//   - `entries`: the update time of each of the model's entries, a cheap first
//     check: when no entry was added, removed or updated, the catalog holds
//     what it held, and push reads no entry to find out.
//   - `files`: the digest of each local model, profile and overview sidecar
//     file, by its path in the workspace.
//
// A local file changed when its digest differs from the record. The catalog
// changed when an entry moved and the model's digest differs. Pull and push
// compare both, per file, the way the OKF bundle half compares each entry:
//
//   local changed | catalog changed | pull                    | push
//   --------------+-----------------+-------------------------+-----------
//   no            | no              | nothing to do           | nothing new
//   no            | yes             | update the file         | refuse
//   yes           | no              | keep the local file     | publish
//   yes           | yes             | conflict, unless the    | refuse
//                 |                 | file already holds the  |
//                 |                 | catalog's content       |
//
// A workspace with no record (a fresh clone, or one that last synced with an
// older kcmd) keeps the behavior from before the record existed.

import * as fs from 'node:fs';
import * as path from 'node:path';

import type {Entry} from '../gcp/dataplex';
import type {OverviewSidecar} from '../layouts/semantic-model';
import {
  canonicalJson,
  CONFLICTS_DIR,
  fileDigest,
  invalidSyncStateError,
  readSyncStateDocument,
  removeUnderSyncStateDir,
  resolveUnderConflicts,
  sha256Text,
  SYNC_STATE_DIR,
  writeSyncStateSection,
} from '../sync_state';
import {catalogContainer} from '../gcp/dataplex';
import {SemanticModel} from './ir';
import {modelsFromCatalogResources} from './kc_converter';
import {semanticAspectTypes} from './kc_read';
import {generateCatalogResources} from './knowledge_catalog';
import {serializeModelFiles} from './osi_converter';
import type {CatalogScope} from './pull_update';

/** The section of the sync-state file the semantic-model half owns. */
const SEMANTIC_SECTION = 'semanticModel';

/** Where pull saves the catalog's copy of a conflicted file, under `.kcmd/conflicts/`. */
const SEMANTIC_CONFLICTS = 'semantic-model';

/** What the semantic-model half recorded at its last sync. */
export interface SemanticSyncRecord {
  /** The model's name. */
  model: string;
  /** Digest of the model as pull reads it from the catalog (see `remoteModelDigest`). */
  remoteDigest: string;
  /** Each model entry's update time, by entry name, when the sync listed them. */
  entries?: Record<string, string>;
  /** Each local model file's digest, by its POSIX path relative to the workspace. */
  files: Record<string, {localDigest: string}>;
}

/** The model as the catalog holds it, as pull reads it. */
export interface CatalogModel {
  model: SemanticModel;
  overviews?: ReadonlyMap<string, OverviewSidecar>;
}

/** One file pull would write, and the text it would write there. */
export interface PulledFile {
  /** The file's path on disk. */
  path: string;
  /** The text pull would write. */
  content: string;
}

export type SemanticPullAction = 'write' | 'keep-local' | 'conflict';

/** What pull does with each file, and what it records afterwards. */
export interface SemanticPullPlan {
  actions: Map<string, SemanticPullAction>;
  /** Whether the catalog changed since the last sync. */
  remoteChanged: boolean;
}

/** Whether `entry` is one of the semantic model's entries, as pull reads them. */
export function isModelEntry(entry: Pick<Entry, 'entryType'>): boolean {
  return !!entry.entryType && semanticAspectTypes(entry.entryType) !== undefined;
}

/**
 * Digest of `catalog`, the model as pull reads it, in its catalog normal form:
 * the model is written as push writes it to the entry group of `scope` and read
 * back as pull reads it, so a model pull read and the model push wrote digest
 * the same whenever the catalog holds the same content (a pull of a push gives
 * back what was pushed). The digest covers the model and profile files pull
 * builds from that form, and each overview that holds something. Undefined
 * `catalog` (no model in the entry group) has a digest of its own.
 */
export function remoteModelDigest(
  catalog: CatalogModel | undefined,
  scope: CatalogScope,
): string {
  if (!catalog) return sha256Text(canonicalJson({model: null}));
  const {model, overviews: normalOverviews} = catalogNormalForm(catalog, scope);
  const files = serializeModelFiles(model, {logical: true})
                    .files.map(f => [f.fileName, f.content])
                    .sort(([a], [b]) => a.localeCompare(b));
  const overviews = [...(normalOverviews ?? [])]
                        .map(([id, o]) => [id, storedOverview(o)] as const)
                        .filter(([, o]) => o !== undefined)
                        .sort(([a], [b]) => a.localeCompare(b));
  return sha256Text(canonicalJson({files, overviews}));
}

// `catalog` written as push writes it and read back as pull reads it. A model
// the emitter cannot write (which no pull or push produces) is taken as it is,
// so recording the sync state never stops a pull or a push.
function catalogNormalForm(catalog: CatalogModel, scope: CatalogScope): CatalogModel {
  try {
    const {entries} = generateCatalogResources(catalog.model, {
      ...scope,
      ...(catalog.overviews ? {overviews: catalog.overviews} : {}),
    });
    const read = modelsFromCatalogResources(entries);
    const [model] = read.models;
    return model ? {model, overviews: read.overviews} : catalog;
  } catch {
    return catalog;
  }
}

// An overview as the catalog stores it (see `sameOverview`), or undefined
// when it holds nothing.
function storedOverview({content, contentType, links}: OverviewSidecar) {
  const stored = {
    content: content || undefined,
    contentType,
    links: links?.length ? links.map(({url, title}) => ({url, title})) : undefined,
  };
  return Object.values(stored).some(v => v !== undefined) ? stored : undefined;
}

/** The update time of each of `listed` that is a model entry, by entry name. */
export function entryTimes(listed: readonly Entry[]): Record<string, string> {
  const times: Record<string, string> = {};
  for (const entry of listed) {
    if (!isModelEntry(entry)) continue;
    times[entry.name] = entry.updateTime || entry.entrySource?.updateTime || '';
  }
  return times;
}

/** The model entries added, removed or updated between `before` and `after`. */
export function movedEntries(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
): {added: string[]; removed: string[]; updated: string[]} {
  const added = Object.keys(after).filter(n => !(n in before));
  const removed = Object.keys(before).filter(n => !(n in after));
  const updated = Object.keys(after).filter(
    n => n in before && before[n] !== after[n],
  );
  return {added: added.sort(), removed: removed.sort(), updated: updated.sort()};
}

/**
 * The semantic-model half of one workspace's sync state: reads the record,
 * decides what pull and push do with it, and writes it back.
 */
export class SemanticSyncState {
  private _record: SemanticSyncRecord | undefined | null = null;

  private readonly _entryGroup: string;

  /** `workspaceRoot` holds `.kcmd/`; `scope` is the model's entry group. */
  constructor(
    private readonly _workspaceRoot: string,
    private readonly _scope: CatalogScope,
  ) {
    this._entryGroup = catalogContainer(_scope.project, _scope.location, _scope.entryGroup);
  }

  /** The record of the last sync, or undefined when there is none. */
  get record(): SemanticSyncRecord | undefined {
    if (this._record === null) this._record = this._read();
    return this._record;
  }

  /**
   * Why push must not write, or undefined when the catalog holds what it held
   * at the last sync. `listed` is the entry group's listing; `readCatalog`
   * reads the model as pull reads it, and runs only when an entry moved.
   */
  async pushRefusal(
    listed: readonly Entry[],
    readCatalog: () => Promise<CatalogModel | undefined>,
    dryRun: boolean,
  ): Promise<string | undefined> {
    const base = this.record;
    if (!base) return undefined;
    const live = entryTimes(listed);
    const moved = base.entries ? movedEntries(base.entries, live) : undefined;
    if (moved && !moved.added.length && !moved.removed.length && !moved.updated.length) {
      return undefined;
    }
    let catalog: CatalogModel | undefined;
    try {
      catalog = await readCatalog();
    } catch (err: any) {
      throw new Error(
        `could not read semantic model '${base.model}' to check it for changes ` +
          `since the last sync: ${err?.message || err}. Nothing was pushed. ` +
          `If your local files should replace the catalog's model anyway, remove ` +
          `the '${SEMANTIC_SECTION}' section from '${SYNC_STATE_DIR}/sync-state.json' and push again.`,
      );
    }
    if (remoteModelDigest(catalog, this._scope) === base.remoteDigest) return undefined;
    return formatSemanticPushRefusal(base.model, moved, !catalog, dryRun);
  }

  /**
   * Records what push leaves: the catalog holds `pushed`, the model as pull
   * would read it after the push; `listed` is the entry group's listing after
   * the push, or undefined when it could not be read. `files` are the local
   * files push read. Without a listing the record is cleared, since a record
   * whose update times predate the push would make the next push refuse.
   */
  recordPush(
    pushed: CatalogModel,
    listed: readonly Entry[] | undefined,
    files: readonly string[],
  ): void {
    if (!listed) {
      this.clear();
      return;
    }
    this._write({
      model: pushed.model.name,
      remoteDigest: remoteModelDigest(pushed, this._scope),
      entries: entryTimes(listed),
      files: this._fileDigests(files),
    });
  }

  /**
   * Decides, per file of `files`, what pull does. `catalog` is the model pull
   * read; `listed` the entry group's listing when the read returned it. With
   * no record, every file is written as before the record existed.
   */
  planPull(
    catalog: CatalogModel,
    listed: readonly Entry[] | undefined,
    files: readonly PulledFile[],
  ): SemanticPullPlan {
    const base = this.record;
    const actions = new Map<string, SemanticPullAction>();
    if (!base) {
      for (const f of files) actions.set(f.path, 'write');
      return {actions, remoteChanged: true};
    }
    const remoteChanged = catalogChanged(base, catalog, listed, this._scope);
    for (const f of files) {
      const local = fileDigest(f.path);
      if (local === undefined) {
        actions.set(f.path, 'write');
        continue;
      }
      const recorded = base.files[this.relative(f.path)]?.localDigest;
      const localChanged = local !== recorded;
      if (!localChanged) {
        actions.set(f.path, 'write');
      } else if (!remoteChanged) {
        actions.set(f.path, 'keep-local');
      } else {
        const holdsCatalog = local === sha256Text(f.content);
        actions.set(f.path, holdsCatalog ? 'write' : 'conflict');
      }
    }
    return {actions, remoteChanged};
  }

  /**
   * Records what pull leaves, after it wrote the files `plan` says to write.
   * A conflict keeps the record of the catalog from before the pull, so the
   * next push still refuses and the next pull still reports it until the file
   * is resolved.
   */
  recordPull(
    catalog: CatalogModel,
    listed: readonly Entry[] | undefined,
    plan: SemanticPullPlan,
  ): void {
    const base = this.record;
    const conflicted = [...plan.actions.values()].includes('conflict');
    const files: SemanticSyncRecord['files'] = {};
    for (const [file, action] of plan.actions) {
      const rel = this.relative(file);
      if (action === 'write') {
        const digest = fileDigest(file);
        if (digest !== undefined) files[rel] = {localDigest: digest};
      } else if (base?.files[rel]) {
        files[rel] = base.files[rel];
      }
    }
    const remote = conflicted && base ?
        {remoteDigest: base.remoteDigest, entries: base.entries} :
        {remoteDigest: remoteModelDigest(catalog, this._scope), entries: listed ? entryTimes(listed) : undefined};
    this._write({
      model: catalog.model.name,
      remoteDigest: remote.remoteDigest,
      ...(remote.entries ? {entries: remote.entries} : {}),
      files,
    });
    for (const [file, action] of plan.actions) {
      if (action !== 'conflict') this.removeConflictCopy(file);
    }
  }

  /** Removes the record. */
  clear(): void {
    writeSyncStateSection(this._workspaceRoot, this._entryGroup, SEMANTIC_SECTION, undefined);
    this._record = undefined;
  }

  /**
   * Saves `content`, the catalog's copy of the conflicted local file `file`,
   * under `.kcmd/conflicts/semantic-model/`, and returns where, relative to
   * the workspace.
   */
  saveConflictCopy(file: string, content: string): string {
    const rel = this._conflictRelative(file);
    writeConflictFile(resolveUnderConflicts(this._workspaceRoot, rel), content);
    return `${SYNC_STATE_DIR}/${CONFLICTS_DIR}/${rel}`;
  }

  /** Removes the saved catalog copy of `file`, if any. */
  removeConflictCopy(file: string): void {
    let target: string;
    try {
      target = resolveUnderConflicts(this._workspaceRoot, this._conflictRelative(file));
    } catch {
      return;
    }
    removeUnderSyncStateDir(this._workspaceRoot, target);
  }

  /** `file`'s path relative to the workspace, in POSIX form. */
  relative(file: string): string {
    return path.relative(path.resolve(this._workspaceRoot), path.resolve(file))
        .split(path.sep).join('/');
  }

  // `<model files dir>/<name>.remote<ext>` under the semantic conflicts dir.
  private _conflictRelative(file: string): string {
    const rel = this.relative(file);
    const ext = path.posix.extname(rel);
    const stem = ext ? rel.slice(0, -ext.length) : rel;
    return `${SEMANTIC_CONFLICTS}/${stem}.remote${ext}`;
  }

  private _fileDigests(files: readonly string[]): SemanticSyncRecord['files'] {
    const out: SemanticSyncRecord['files'] = {};
    for (const file of files) {
      const digest = fileDigest(file);
      if (digest !== undefined) out[this.relative(file)] = {localDigest: digest};
    }
    return out;
  }

  private _read(): SemanticSyncRecord | undefined {
    const doc = readSyncStateDocument(this._workspaceRoot, this._entryGroup);
    const section = doc?.[SEMANTIC_SECTION];
    if (section === undefined) return undefined;
    if (!isRecord(section)) {
      throw invalidSyncStateError('Malformed semantic model sync state');
    }
    return section;
  }

  private _write(record: SemanticSyncRecord): void {
    const files: SemanticSyncRecord['files'] = {};
    for (const key of Object.keys(record.files).sort()) files[key] = record.files[key];
    const sorted = {...record, files};
    writeSyncStateSection(this._workspaceRoot, this._entryGroup, SEMANTIC_SECTION, sorted);
    this._record = sorted;
  }
}

// Whether the catalog's model changed since `base`: an entry was added,
// removed or updated, and the model reads differently. Without a listing of
// either sync, the model's digest decides.
function catalogChanged(
  base: SemanticSyncRecord,
  catalog: CatalogModel,
  listed: readonly Entry[] | undefined,
  scope: CatalogScope,
): boolean {
  if (base.entries && listed) {
    const moved = movedEntries(base.entries, entryTimes(listed));
    if (!moved.added.length && !moved.removed.length && !moved.updated.length) {
      return false;
    }
  }
  return remoteModelDigest(catalog, scope) !== base.remoteDigest;
}

function isRecord(value: unknown): value is SemanticSyncRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  const isStringMap = (v: unknown) =>
    !!v && typeof v === 'object' && !Array.isArray(v) &&
    Object.values(v as object).every(t => typeof t === 'string');
  const files = r['files'];
  return (
    typeof r['model'] === 'string' &&
    typeof r['remoteDigest'] === 'string' &&
    (r['entries'] === undefined || isStringMap(r['entries'])) &&
    !!files && typeof files === 'object' && !Array.isArray(files) &&
    Object.values(files as object).every(
      f => !!f && typeof f === 'object' && typeof (f as any).localDigest === 'string',
    )
  );
}

function writeConflictFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, content, 'utf8');
}

/** Push's refusal when the catalog's model changed since the last sync. */
export function formatSemanticPushRefusal(
  model: string,
  moved: ReturnType<typeof movedEntries> | undefined,
  deleted: boolean,
  dryRun: boolean,
): string {
  const id = (name: string) => name.split('/entries/').pop() ?? name;
  const what: string[] = [];
  if (deleted) {
    what.push('  - the model was removed from Knowledge Catalog');
  } else if (moved) {
    for (const n of moved.updated) what.push(`  - ${id(n)}: changed in Knowledge Catalog`);
    for (const n of moved.added) what.push(`  - ${id(n)}: added in Knowledge Catalog`);
    for (const n of moved.removed) what.push(`  - ${id(n)}: removed from Knowledge Catalog`);
  }
  if (!what.length) what.push('  - its content in Knowledge Catalog changed');
  const header = dryRun ?
      `Dry run: semantic model '${model}' changed in Knowledge Catalog since the last sync, so push would refuse (no changes sent):` :
      `Refusing to push: semantic model '${model}' changed in Knowledge Catalog since the last sync (nothing sent):`;
  return [
    header,
    ...what,
    '',
    'To recover without losing remote or local work:',
    '  1. Run `kcmd pull`. Files you did not edit take the catalog\'s changes; files you edited are kept, and any file both sides changed is saved under `.kcmd/conflicts/semantic-model/` for you to merge.',
    '  2. Merge any reported conflicts into your model files, then re-run `kcmd push --dry-run` and `kcmd push`.',
  ].join('\n');
}

/** Pull's report of the files it kept because both sides changed them. */
export function formatSemanticPullConflicts(
  conflicts: ReadonlyArray<{file: string; copy?: string}>,
  dryRun: boolean,
): string {
  const header = dryRun ?
      `Dry run: ${conflicts.length} semantic model file(s) changed both locally and in Knowledge Catalog since the last sync (no files written):` :
      `Pull kept ${conflicts.length} semantic model file(s) that changed both locally and in Knowledge Catalog since the last sync:`;
  return [
    header,
    ...conflicts.map(c => `  - ${c.file}${c.copy ? ` — catalog copy saved to ${c.copy}` : ''}`),
    '',
    'To resolve without losing work:',
    dryRun ?
        '  1. Run `kcmd pull` to take the other changes and save the catalog\'s copy of each file under `.kcmd/conflicts/semantic-model/`.' :
        '  1. Compare each file with its catalog copy (e.g. `diff -u <file> <catalog copy>`) and merge your changes into a backup copy.',
    '  2. Remove the conflicted file and re-run `kcmd pull` to take the catalog\'s version and record it.',
    '  3. Copy your merged file back, then run `kcmd push --dry-run` and `kcmd push`.',
  ].join('\n');
}
