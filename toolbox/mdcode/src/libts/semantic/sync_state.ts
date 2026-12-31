// The semantic-model half's record in the workspace sync-state file, and the
// three-way decisions pull and push make with it.
//
// The record lives in the `semanticModel` section of
// `<workspace>/.kcmd/sync-state.json` (see ../sync_state.ts). It holds, for the
// one model of the entry group, what each of the model's files held at the
// last sync, on both sides:
//
//   - `files[<path>].localDigest`: the digest of the local model, profile or
//     overview sidecar file at `<path>` (relative to the workspace).
//   - `files[<path>].remoteDigest`: the digest of the text pull builds for that
//     file from the catalog's model in its catalog normal form (written as push
//     writes it and read back as pull reads it). It changes only when the
//     catalog's content for that file changes, so system aspects, labels and
//     timestamps never cause a false conflict, and a change to one file is not
//     a change to another.
//   - `files[<path>].conflict`: pull kept the file as a conflict and saved the
//     catalog's copy under `.kcmd/conflicts/semantic-model/`. Deleting that
//     copy marks the conflict resolved.
//   - `entries`: the update time of each of the model's entries, a cheap first
//     check: when no entry was added, removed or updated, the catalog holds
//     what it held, and push reads no entry to find out.
//   - `pendingPush`: a push started from this workspace has not recorded
//     completion yet. If the catalog's model entry still carries
//     `kcmd-push-state: writing`, pushing again finishes it. If another writer
//     completed a push while this workspace was down, push checks the finished
//     catalog against the record and refuses to overwrite it.
//   - `kcMetadata`: KCMD_OSSIE_0_3_KC_METADATA was enabled when `entries` and
//     `remoteDigest` were recorded. When metadata storage is off and
//     `kcMetadata` is set, push and pull refuse upfront. When metadata storage
//     turns on over a record without `kcMetadata`, push and pull bypass the
//     entry-time fast-path so newly visible extended metadata is checked.
//
// Pull and push compare both sides, per file, the way the OKF bundle half
// compares each entry:
//
//   local         | catalog changed | pull                      | push
//   --------------+-----------------+---------------------------+--------
//   unchanged     | no              | nothing to do             | -
//   unchanged     | yes             | update the file           | refuse
//   changed       | no              | keep the local file       | publish
//   changed       | yes             | conflict, unless the file | refuse
//                 |                 | holds the catalog's text  |
//   deleted       | no              | keep it deleted           | publish
//   deleted       | yes             | conflict                  | refuse
//
// A profile file or overview sidecar the catalog deleted since the last sync
// is deleted locally when it is unchanged, kept as a conflict when it changed,
// and forgotten when it is gone locally too.
//
// A workspace with no record (a fresh clone, or one that last synced with an
// older kcmd) keeps the behavior from before the record existed.

import * as fs from 'node:fs';
import * as path from 'node:path';

import type {Entry} from '../gcp/dataplex';
import {catalogContainer} from '../gcp/dataplex';
import type {OverviewSidecar} from '../layouts/semantic-model';
import {formatOverviewSidecar} from '../layouts/semantic-model';
import {
  CONFLICTS_DIR,
  fileDigest,
  invalidSyncStateError,
  readSyncStateDocument,
  removeUnderSyncStateDir,
  resolveUnderConflicts,
  sha256Text,
  SYNC_STATE_DIR,
  SyncStateMode,
  writeSyncStateSection,
} from '../sync_state';
import {kcMetadataEnabled, SemanticModel} from './ir';
import {modelNameOf, modelsFromCatalogResources} from './kc_converter';
import {PUSH_STATE_LABEL, PUSH_WRITING} from './kc_custom_types';
import {entryIdOf} from './kc_ids';
import {semanticAspectTypes} from './kc_read';
import {generateCatalogResources} from './knowledge_catalog';
import {MAX_FILENAME_BYTES} from './names';
import {serializeModelFiles} from './osi_converter';
import {UnfinishedPushError} from './pull_kc';
import type {CatalogScope} from './pull_update';

/** The section of the sync-state file the semantic-model half owns. */
const SEMANTIC_SECTION = 'semanticModel';

/** Where pull saves the catalog's copy of a conflicted file, under `.kcmd/conflicts/`. */
const SEMANTIC_CONFLICTS = 'semantic-model';

/** What the record holds for one file of the model. */
export interface SemanticFileRecord {
  /** The local file's digest at the last sync; absent when it was not synced. */
  localDigest?: string;
  /** The digest of the catalog's text for the file; absent when the catalog had none. */
  remoteDigest?: string;
  /** Pull kept the file as a conflict and saved the catalog's copy. */
  conflict?: boolean;
  /** The catalog text digest saved in the conflict copy when `conflict` was recorded. */
  conflictRemoteDigest?: string;
  /** The conflict is a local change to a file the catalog deleted. */
  remoteDeleted?: boolean;
}

/** What the semantic-model half recorded at its last sync. */
export interface SemanticSyncRecord {
  /** The model's name. */
  model: string;
  /** Each model entry's update time, by entry name, when the sync listed them. */
  entries?: Record<string, string>;
  /** Each model file, by its POSIX path relative to the workspace. */
  files: Record<string, SemanticFileRecord>;
  /** A push started writing to the catalog and has not yet recorded completion. */
  pendingPush?: boolean;
  /** The model name targeted by the in-progress or failed push. */
  pendingModel?: string;
  /** The model anchor's `updateTime` when this workspace marked it `writing`. */
  pendingAnchorUpdateTime?: string;
  /** KCMD_OSSIE_0_3_KC_METADATA was enabled when the record was written. */
  kcMetadata?: boolean;
}

/** The model as the catalog holds it, as pull reads it. */
export interface CatalogModel {
  model: SemanticModel;
  overviews?: ReadonlyMap<string, OverviewSidecar>;
}

/**
 * Where pull writes the file `fileName` (e.g. `<model>.profile.<p>.yaml`) of
 * `model`, or undefined when it writes no such file.
 */
export type FileTarget = (model: string, fileName: string) => string | undefined;

/** One file pull would write. */
export interface PulledFile {
  /** The name pull gives the file (`<model>.yaml`, a profile file or a sidecar). */
  fileName: string;
  /** The file's path on disk. */
  path: string;
  /** The text pull would write. */
  content: string;
}

export type SemanticPullAction =
  | 'write'
  | 'keep-local'
  | 'keep-deleted'
  | 'delete-local'
  | 'conflict'
  | 'resolved';

/** What pull does with each file, by path. */
export interface SemanticPullPlan {
  actions: Map<string, SemanticPullAction>;
}

/** Whether `entry` is one of the semantic model's entries, as pull reads them. */
export function isModelEntry(entry: Pick<Entry, 'entryType'>): boolean {
  return !!entry.entryType && semanticAspectTypes(entry.entryType) !== undefined;
}

/**
 * The digest of each file pull builds from `catalog`, by file name: the model
 * and profile files of its catalog normal form, and each overview sidecar that
 * holds something. The normal form is the model written as push writes it to
 * the entry group of `scope` and read back as pull reads it, so a model pull
 * read and the model push wrote give the same digests whenever the catalog
 * holds the same content.
 */
export function catalogFileDigests(
  catalog: CatalogModel | undefined,
  scope: CatalogScope,
): Map<string, string> {
  const out = new Map<string, string>();
  if (!catalog) return out;
  const {model, overviews} = catalogNormalForm(catalog, scope);
  for (const f of serializeModelFiles(model, {logical: true}).files) {
    out.set(f.fileName, sha256Text(f.content));
  }
  for (const [id, overview] of overviews ?? []) {
    const stored = storedOverview(overview);
    if (stored) out.set(`${id}.overview.md`, sha256Text(formatOverviewSidecar(stored)));
  }
  return out;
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
function storedOverview({content, contentType, links}: OverviewSidecar): OverviewSidecar | undefined {
  const stored: OverviewSidecar = {
    ...(content ? {content} : {}),
    ...(contentType ? {contentType} : {}),
    ...(links?.length ? {links: links.map(({url, title}) => ({url, ...(title ? {title} : {})}))} : {}),
  };
  return Object.keys(stored).length ? stored : undefined;
}

/**
 * The Dataplex update time of each of `listed` that is a model entry, by entry
 * name. An entry's source `updateTime` is the source system's, not Dataplex's,
 * so it is not used; an entry with no update time records none.
 */
export function entryTimes(listed: readonly Entry[]): Record<string, string> {
  const times: Record<string, string> = {};
  for (const entry of listed) {
    if (isModelEntry(entry)) times[entry.name] = entry.updateTime || '';
  }
  return times;
}

/**
 * The model entries added, removed or updated between `before` and `after`.
 * An entry with no update time on either side counts as updated, since
 * nothing shows that it did not change.
 */
export function movedEntries(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
): {added: string[]; removed: string[]; updated: string[]} {
  const added = Object.keys(after).filter(n => !(n in before));
  const removed = Object.keys(before).filter(n => !(n in after));
  const updated = Object.keys(after).filter(
    n => n in before && (!before[n] || !after[n] || before[n] !== after[n]),
  );
  return {added: added.sort(), removed: removed.sort(), updated: updated.sort()};
}

function nothingMoved(m: ReturnType<typeof movedEntries>): boolean {
  return !m.added.length && !m.removed.length && !m.updated.length;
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
    private readonly _mode: SyncStateMode = 'semantic',
  ) {
    this._entryGroup = catalogContainer(_scope.project, _scope.location, _scope.entryGroup);
  }

  /** The record of the last sync, or undefined when there is none. */
  get record(): SemanticSyncRecord | undefined {
    if (this._record === null) this._record = this._read();
    return this._record;
  }

  /**
   * Why `push` or `pull` must refuse when metadata storage is off and this
   * workspace was last synced with 0.3.0 Knowledge Catalog metadata support, or
   * undefined otherwise. Short-circuits before reading sync state when metadata
   * storage is on.
   */
  downgradeRefusal(command: 'push' | 'pull', dryRun: boolean): string | undefined {
    if (kcMetadataEnabled()) return undefined;
    const base = this.record;
    if (!base?.kcMetadata) return undefined;
    const action = dryRun ? `Dry run: ${command} would refuse` : `Refusing to ${command}`;
    return `${action}: this workspace was last synced with 0.3.0 Knowledge ` +
        `Catalog metadata support, which is not enabled in this kcmd run. ` +
        `Upgrade kcmd to a version that supports it.`;
  }

  /**
   * Why push must not write, or undefined when the catalog holds, for every
   * file, what it held at the last sync. Refuses upfront via `downgradeRefusal`
   * when `base.kcMetadata` is set and metadata storage is off. `listed` is the
   * entry group's listing; `readCatalog` reads the model as pull reads it, and
   * runs when an entry moved, a listed model entry carries
   * `kcmd-push-state: writing`, any recorded file has an active conflict, or
   * `base.kcMetadata` differs from the active metadata flag; `targetOf` maps a file name to its local path.
   */
  async pushRefusal(
    listed: readonly Entry[],
    readCatalog: () => Promise<CatalogModel | undefined>,
    targetOf: FileTarget,
    dryRun: boolean,
  ): Promise<string | undefined> {
    const base = this.record;
    if (!base) return undefined;
    const downgrade = this.downgradeRefusal('push', dryRun);
    if (downgrade) return downgrade;
    const sameMetadataFlag = Boolean(base.kcMetadata) === kcMetadataEnabled();
    const moved = base.entries ? movedEntries(base.entries, entryTimes(listed)) : undefined;
    const listedAnchors = listed.filter(
      e => e.entryType?.endsWith('/entryTypes/semantic-model'),
    );
    const listedWriting = listedAnchors.some(
      e => e.entrySource?.labels?.[PUSH_STATE_LABEL] === PUSH_WRITING,
    );
    const hasConflict = Object.values(base.files).some(r => r.conflict);
    if (sameMetadataFlag && moved && nothingMoved(moved) && !listedWriting && !hasConflict) {
      return undefined;
    }
    let catalog: CatalogModel | undefined;
    try {
      catalog = await readCatalog();
    } catch (err: any) {
      const liveAnchorUpdateTime = err instanceof UnfinishedPushError ?
        (err.anchorUpdateTime ??
          listedAnchors.find(
            e => modelNameOf(e) === err.model || entryIdOf(e.name) === err.model,
          )?.updateTime) :
        undefined;
      const anchorMatches = !base.pendingAnchorUpdateTime ||
        (liveAnchorUpdateTime !== undefined &&
          liveAnchorUpdateTime === base.pendingAnchorUpdateTime);
      const pendingTarget = base.pendingModel ?? (base.model || undefined);
      const matchesPending = err instanceof UnfinishedPushError &&
        pendingTarget !== undefined && err.model === pendingTarget &&
        anchorMatches;
      if (base.pendingPush && matchesPending) return undefined;
      const reason = String(err?.message || err).replace(/\.+$/, '');
      const who = base.model ? `semantic model '${base.model}'` : 'the semantic model';
      throw new Error(
        `could not read ${who} to check it for changes ` +
          `since the last sync: ${reason}. Nothing was pushed. ` +
          `Push again once the catalog can be read; if another push of the model ` +
          `did not finish, that push must finish first.`,
      );
    }
    const changed = this._remoteChanges(catalog, targetOf);
    if (!changed.length) return undefined;
    return formatSemanticPushRefusal(
      base.model || catalog?.model.name || '',
      changed,
      !catalog,
      dryRun,
    );
  }

  /**
   * Records what a push that wrote the catalog leaves. `pushed` is the model
   * as pull would read it after the push, or undefined when it could not be
   * built; `listed` is the listing after the push, or undefined when it could
   * not be read (the next push then reads the model to check it). `files` are
   * the local files push read.
   */
  recordPush(
    pushed: CatalogModel | undefined,
    listed: readonly Entry[] | undefined,
    files: readonly string[],
    targetOf: FileTarget,
    localDigests?: ReadonlyMap<string, string>,
  ): void {
    if (!pushed) {
      this.recordFailedPush(files);
      return;
    }
    const remote = this._remoteByPath(pushed, targetOf);
    const out: SemanticSyncRecord['files'] = {};
    for (const file of files) {
      const rel = this.relative(file);
      const localDigest = localDigests?.has(file) ?
        localDigests.get(file) :
        localDigests?.has(rel) ?
        localDigests.get(rel) :
        fileDigest(file);
      out[rel] = {
        ...(localDigest ? {localDigest} : {}),
        ...(remote.has(rel) ? {remoteDigest: remote.get(rel)} : {}),
      };
    }
    // A file the catalog holds that push read under another name is still
    // the catalog's.
    for (const [rel, remoteDigest] of remote) out[rel] ??= {remoteDigest};
    this._write({
      model: pushed.model.name,
      ...(listed ? {entries: entryTimes(listed)} : {}),
      files: out,
      ...(kcMetadataEnabled() ? {kcMetadata: true} : {}),
    });
  }

  /**
   * Marks a push as in progress before catalog writes begin so a crash or
   * termination mid-write still allows this workspace to finish its own
   * interrupted push.
   */
  recordPushInProgress(files: readonly string[], model?: string): void {
    this.recordFailedPush(files, model);
  }

  /**
   * Records a push that has not finished recording completion: the local side
   * of the record is kept (and started for files it did not hold) and
   * `pendingPush` is set. Pushing again finishes an interrupted push whose
   * catalog anchor still says `writing` (and matches `pendingAnchorUpdateTime`
   * when recorded), while a finished catalog from another writer is still
   * checked against the record.
   */
  recordFailedPush(
    files: readonly string[],
    model?: string,
    pendingAnchorUpdateTime?: string,
  ): void {
    const base = this.record;
    const out: SemanticSyncRecord['files'] = {...(base?.files ?? {})};
    for (const file of files) out[this.relative(file)] ??= {};
    const kcMetadata = Boolean(base?.kcMetadata) || kcMetadataEnabled();
    const entries =
        base?.entries && Boolean(base.kcMetadata) === kcMetadata ? base.entries : undefined;
    const pendingModel = model || base?.pendingModel || base?.model || undefined;
    this._write({
      model: base?.model || model || '',
      ...(entries ? {entries} : {}),
      files: out,
      pendingPush: true,
      ...(pendingModel ? {pendingModel} : {}),
      ...(pendingAnchorUpdateTime ? {pendingAnchorUpdateTime} : {}),
      ...(kcMetadata ? {kcMetadata: true} : {}),
    });
  }

  /** Restores a previously snapshotted sync record, or clears it when undefined. */
  restore(previous: SemanticSyncRecord | undefined): void {
    if (previous === undefined) {
      this.clear();
      return;
    }
    this._write(previous);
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
    orphans: readonly string[] = [],
  ): SemanticPullPlan {
    const base = this.record;
    const actions = new Map<string, SemanticPullAction>();
    if (!base) {
      for (const f of files) actions.set(f.path, 'write');
      return {actions};
    }
    const sameMetadataFlag = Boolean(base.kcMetadata) === kcMetadataEnabled();
    const hasConflict = Object.values(base.files).some(r => r.conflict);
    const unmoved = sameMetadataFlag && !hasConflict && !!base.entries && !!listed &&
        nothingMoved(movedEntries(base.entries, entryTimes(listed)));
    const live = unmoved ? undefined : catalogFileDigests(catalog, this._scope);
    for (const f of files) {
      const rec = base.files[this.relative(f.path)];
      const liveDigest = live?.get(f.fileName);
      const remoteChanged = live !== undefined && liveDigest !== rec?.remoteDigest;
      actions.set(f.path, this._pullAction(f, rec, remoteChanged, liveDigest));
    }
    for (const file of orphans) {
      const action = this._orphanAction(file, base.files[this.relative(file)]);
      if (action) actions.set(file, action);
    }
    return {actions};
  }

  // What pull does with `file`, a local profile file or overview sidecar the
  // catalog does not hold, or undefined to leave it to pull's own handling of
  // files the catalog lacks. Only a file the catalog held at the last sync
  // was deleted there.
  private _orphanAction(
    file: string,
    rec: SemanticFileRecord | undefined,
  ): SemanticPullAction | undefined {
    if (!rec?.remoteDigest) return undefined;
    const local = fileDigest(file);
    if (local === undefined) return undefined;
    if (rec.conflict && rec.remoteDeleted && !this.hasConflictCopy(file)) {
      return 'resolved';
    }
    if (local === rec.localDigest) return 'delete-local';
    return 'conflict';
  }

  private _pullAction(
    f: PulledFile,
    rec: SemanticFileRecord | undefined,
    remoteChanged: boolean,
    liveDigest: string | undefined,
  ): SemanticPullAction {
    const local = fileDigest(f.path);
    const resolved = !!rec?.conflict && !this.hasConflictCopy(f.path) &&
        !rec.remoteDeleted &&
        rec.conflictRemoteDigest !== undefined &&
        liveDigest === rec.conflictRemoteDigest;
    if (local === undefined) {
      // A file the record never held is new from the catalog. Deleting a
      // conflicted file and its catalog copy takes the catalog's version.
      if (!rec || resolved) return 'write';
      if (!remoteChanged) return 'keep-deleted';
      return 'conflict';
    }
    if (rec && local === rec.localDigest) return 'write';
    if (resolved) return 'resolved';
    if (!remoteChanged) return 'keep-local';
    return local === sha256Text(f.content) ? 'write' : 'conflict';
  }

  /**
   * Records what pull leaves, after it wrote the files `plan` says to write.
   * A kept or conflicted file keeps the catalog's side of its record from
   * before the pull, so the next push still refuses and the next pull still
   * reports it until it is resolved. A file pull meant to write but did not
   * (a link puts it outside the entry group directory) keeps its record too.
   */
  recordPull(
    catalog: CatalogModel,
    listed: readonly Entry[] | undefined,
    files: readonly PulledFile[],
    plan: SemanticPullPlan,
    orphans: readonly string[] = [],
  ): void {
    const base = this.record;
    const live = catalogFileDigests(catalog, this._scope);
    const out: SemanticSyncRecord['files'] = {};
    let unresolved = false;
    for (const f of files) {
      const rel = this.relative(f.path);
      const rec = base?.files[rel];
      const remoteDigest = live.get(f.fileName);
      const remote = remoteDigest ? {remoteDigest} : {};
      switch (plan.actions.get(f.path) ?? 'write') {
        case 'write': {
          const localDigest = fileDigest(f.path);
          if (localDigest === sha256Text(f.content)) {
            out[rel] = {localDigest, ...remote};
          } else if (rec) {
            out[rel] = rec;
            unresolved = true;
          }
          this.removeConflictCopy(f.path);
          break;
        }
        case 'resolved':
          // The author merged the catalog's copy into the file: the catalog
          // side is now the catalog's, the local side stays changed.
          out[rel] = {...(rec?.localDigest ? {localDigest: rec.localDigest} : {}), ...remote};
          break;
        case 'conflict': {
          const {remoteDeleted: _rd, conflictRemoteDigest: _crd, ...kept} = rec ?? {};
          out[rel] = {
            ...kept,
            conflict: true,
            ...(remoteDigest ? {conflictRemoteDigest: remoteDigest} : {}),
          };
          unresolved = true;
          break;
        }
        default:
          if (rec) {
            if (rec.conflict && rec.remoteDigest === remoteDigest) {
              const {conflict: _c, conflictRemoteDigest: _crd, remoteDeleted: _rd, ...clean} = rec;
              out[rel] = clean;
              this.removeConflictCopy(f.path);
            } else {
              out[rel] = rec;
            }
          }
          // A kept file whose catalog side moved is still behind.
          if (rec?.remoteDigest !== remoteDigest) unresolved = true;
      }
    }
    for (const file of orphans) {
      const rel = this.relative(file);
      const rec = base?.files[rel];
      switch (plan.actions.get(file)) {
        case 'delete-local':
          this.removeConflictCopy(file);
          break;
        case 'resolved':
          // Kept on purpose: a new local file, which push publishes.
          out[rel] = rec?.localDigest ? {localDigest: rec.localDigest} : {};
          break;
        case 'conflict': {
          const {conflictRemoteDigest: _crd, ...kept} = rec ?? {};
          out[rel] = {...kept, conflict: true, remoteDeleted: true};
          unresolved = true;
          break;
        }
        default:
          // A local file the catalog never held keeps its record; a kept
          // file the catalog deleted is still behind.
          if (rec) {
            if (rec.conflict && !rec.remoteDigest) {
              const {conflict: _c, conflictRemoteDigest: _crd, remoteDeleted: _rd, ...clean} = rec;
              out[rel] = clean;
              this.removeConflictCopy(file);
            } else {
              out[rel] = rec;
            }
          }
          if (rec?.remoteDigest) unresolved = true;
      }
    }
    // A conflict whose file is gone from both sides needs no saved copy.
    for (const [rel, rec] of Object.entries(base?.files ?? {})) {
      if (rec.conflict && !(rel in out)) {
        this.removeConflictCopy(path.join(this._workspaceRoot, rel));
      }
    }
    const kcMetadata = unresolved ?
        (Boolean(base?.kcMetadata) || kcMetadataEnabled()) :
        kcMetadataEnabled();
    const entries = unresolved ?
        (Boolean(base?.kcMetadata) === kcMetadata ? base?.entries : undefined) :
        listed ? entryTimes(listed) : undefined;
    // Pull only reaches here after reading a finished catalog model, so any
    // earlier in-progress push is no longer pending.
    this._write({
      model: catalog.model.name,
      ...(entries ? {entries} : {}),
      files: out,
      ...(kcMetadata ? {kcMetadata: true} : {}),
    });
  }

  /**
   * Records a pull that found no model in the entry group: each file's
   * catalog side is now "none", and its local side is kept, so push re-creates
   * the model from the local files without refusing, and deleting the files
   * accepts the removal. Returns whether there was a record to update.
   */
  recordNoModel(): boolean {
    const base = this.record;
    if (!base) return false;
    const files: SemanticSyncRecord['files'] = {};
    for (const [rel, rec] of Object.entries(base.files)) {
      files[rel] = rec.localDigest ? {localDigest: rec.localDigest} : {};
      // With no model in the catalog there is no conflict left, nor a
      // catalog copy to merge.
      if (rec.conflict) this.removeConflictCopy(path.join(this._workspaceRoot, rel));
    }
    this._write({
      model: base.model,
      entries: {},
      files,
      ...(base.kcMetadata ? {kcMetadata: true} : {}),
    });
    return true;
  }

  /**
   * Removes the semantic-model section from sync state. Leaves the header-only
   * file when no other section remains, matching `writeSyncStateSection`; all
   * readers treat an absent section as no record.
   */
  clear(): void {
    writeSyncStateSection(
      this._workspaceRoot, this._entryGroup, SEMANTIC_SECTION, undefined, this._mode);
    this._record = undefined;
  }

  /**
   * Saves `content`, the catalog's copy of the conflicted local file `file`,
   * under `.kcmd/conflicts/semantic-model/`, and returns where, relative to
   * the workspace.
   */
  saveConflictCopy(file: string, content: string): string {
    const rel = this._conflictRelative(file);
    const target = resolveUnderConflicts(this._workspaceRoot, rel);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, content, 'utf8');
    return `${SYNC_STATE_DIR}/${CONFLICTS_DIR}/${rel}`;
  }

  /**
   * Saves a note in place of the catalog's copy of `file`, which the catalog
   * deleted while it changed locally, and returns where, relative to the
   * workspace. Deleting the note marks the conflict resolved, as for a copy.
   */
  saveDeletedNote(file: string): string {
    const name = path.basename(file);
    return this.saveConflictCopy(
        file,
        `# ${name} was deleted in Knowledge Catalog since the last sync, and ` +
            'changed locally.\n' +
            `# Delete ${name} to accept the deletion, or keep it to publish it ` +
            'again; then delete this note and run `kcmd pull`.\n');
  }

  /** Whether the catalog's copy of `file` is saved under `.kcmd/conflicts/`. */
  hasConflictCopy(file: string): boolean {
    try {
      return fs.existsSync(resolveUnderConflicts(this._workspaceRoot, this._conflictRelative(file)));
    } catch {
      return false;
    }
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

  // The digest of the catalog's text for each file, by its path relative to
  // the workspace.
  private _remoteByPath(catalog: CatalogModel | undefined, targetOf: FileTarget): Map<string, string> {
    const out = new Map<string, string>();
    if (!catalog) return out;
    for (const [fileName, digest] of catalogFileDigests(catalog, this._scope)) {
      const target = targetOf(catalog.model.name, fileName);
      if (target) out.set(this.relative(target), digest);
    }
    return out;
  }

  // The files whose catalog text differs from the record, by path.
  private _remoteChanges(catalog: CatalogModel | undefined, targetOf: FileTarget): string[] {
    const base = this.record!;
    const live = this._remoteByPath(catalog, targetOf);
    const paths = new Set([
      ...live.keys(),
      ...Object.entries(base.files).filter(([, r]) => r.remoteDigest).map(([p]) => p),
    ]);
    return [...paths].filter(p => live.get(p) !== base.files[p]?.remoteDigest).sort();
  }

  // `<model files dir>/<name>.remote<ext>` under the semantic conflicts dir,
  // shortening the stem with a deterministic hash suffix if adding `.remote`
  // would push the basename past MAX_FILENAME_BYTES.
  private _conflictRelative(file: string): string {
    const rel = this.relative(file);
    const slash = rel.lastIndexOf('/');
    const dir = slash >= 0 ? rel.slice(0, slash + 1) : '';
    const base = slash >= 0 ? rel.slice(slash + 1) : rel;
    const ext = path.posix.extname(base);
    const stem = ext ? base.slice(0, -ext.length) : base;
    const normal = `${stem}.remote${ext}`;
    if (Buffer.byteLength(normal, 'utf8') <= MAX_FILENAME_BYTES) {
      return `${SEMANTIC_CONFLICTS}/${dir}${normal}`;
    }
    const hash = sha256Text(rel).slice(0, 12);
    const suffix = `-${hash}.remote${ext}`;
    const budget = MAX_FILENAME_BYTES - Buffer.byteLength(suffix, 'utf8');
    const name = budget >= 0 ? `${truncateUtf8(stem, budget)}${suffix}` : `${hash}.remote`;
    return `${SEMANTIC_CONFLICTS}/${dir}${name}`;
  }

  private _read(): SemanticSyncRecord | undefined {
    const doc = readSyncStateDocument(this._workspaceRoot, this._entryGroup, this._mode);
    const section = doc?.[SEMANTIC_SECTION];
    if (section === undefined) return undefined;
    if (!isRecord(section)) {
      throw invalidSyncStateError('Malformed semantic model sync state', this._mode);
    }
    return section;
  }

  private _write(record: SemanticSyncRecord): void {
    const files: SemanticSyncRecord['files'] = {};
    for (const key of Object.keys(record.files).sort()) files[key] = record.files[key];
    const sorted = {...record, files};
    writeSyncStateSection(
      this._workspaceRoot, this._entryGroup, SEMANTIC_SECTION, sorted, this._mode);
    this._record = sorted;
  }
}

function truncateUtf8(text: string, maxBytes: number): string {
  let out = '';
  let bytes = 0;
  for (const ch of text) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (bytes + n > maxBytes) break;
    out += ch;
    bytes += n;
  }
  return out;
}

function isRecord(value: unknown): value is SemanticSyncRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  const optionalString = (v: unknown) => v === undefined || typeof v === 'string';
  const files = r['files'];
  const entries = r['entries'];
  return (
    typeof r['model'] === 'string' &&
    (r['pendingPush'] === undefined || typeof r['pendingPush'] === 'boolean') &&
    optionalString(r['pendingModel']) &&
    optionalString(r['pendingAnchorUpdateTime']) &&
    (r['kcMetadata'] === undefined || typeof r['kcMetadata'] === 'boolean') &&
    (entries === undefined ||
      (!!entries && typeof entries === 'object' && !Array.isArray(entries) &&
        Object.values(entries).every(t => typeof t === 'string'))) &&
    !!files && typeof files === 'object' && !Array.isArray(files) &&
    Object.values(files as object).every(
      f => !!f && typeof f === 'object' &&
        optionalString((f as any).localDigest) &&
        optionalString((f as any).remoteDigest) &&
        ((f as any).conflict === undefined || typeof (f as any).conflict === 'boolean') &&
        optionalString((f as any).conflictRemoteDigest) &&
        ((f as any).remoteDeleted === undefined || typeof (f as any).remoteDeleted === 'boolean'),
    )
  );
}

/** Push's refusal when the catalog's copy of some model files changed since the last sync. */
export function formatSemanticPushRefusal(
  model: string,
  changedFiles: readonly string[],
  removed: boolean,
  dryRun: boolean,
): string {
  const what = removed ?
      ['  - the model was removed from Knowledge Catalog'] :
      changedFiles.map(f => `  - ${f}: changed in Knowledge Catalog`);
  const header = dryRun ?
      `Dry run: semantic model '${model}' changed in Knowledge Catalog since the last sync, so push would refuse (no changes sent):` :
      `Refusing to push: semantic model '${model}' changed in Knowledge Catalog since the last sync (nothing sent):`;
  return [
    header,
    ...what,
    '',
    'To recover without losing remote or local work:',
    removed ?
        '  1. Run `kcmd pull`. It keeps your files and records the removal; then push re-creates the model, or delete the files to accept the removal.' :
        '  1. Run `kcmd pull`. Files you did not edit take the catalog\'s changes; files you edited are kept, and any file both sides changed is saved under `.kcmd/conflicts/semantic-model/` for you to merge.',
    '  2. Resolve any reported conflicts, then re-run `kcmd push --dry-run` and `kcmd push`.',
  ].join('\n');
}

/** Pull's report of the files it kept because both sides changed them. */
export function formatSemanticPullConflicts(
  conflicts: ReadonlyArray<{
    file: string;
    copy?: string;
    deleted?: boolean;
    remoteDeleted?: boolean;
  }>,
  dryRun: boolean,
): string {
  const header = dryRun ?
      `Dry run: ${conflicts.length} semantic model file(s) changed both locally and in Knowledge Catalog since the last sync (no files written):` :
      `Pull kept ${conflicts.length} semantic model file(s) that changed both locally and in Knowledge Catalog since the last sync:`;
  return [
    header,
    ...conflicts.map(c =>
      `  - ${c.file}${c.deleted ? ' (deleted locally)' : ''}${c.remoteDeleted ? ' (deleted in Knowledge Catalog)' : ''}${c.copy ? ` — ${c.remoteDeleted ? 'note' : 'catalog copy'} saved to ${c.copy}` : ''}`),
    '',
    'To resolve without losing work:',
    dryRun ?
        '  1. Run `kcmd pull` to take the other changes and save the catalog\'s copy of each file under `.kcmd/conflicts/semantic-model/`.' :
        '  1. Merge the catalog copy into your file (e.g. `diff -u <file> <catalog copy>`), or delete your file to take the catalog\'s version (for a file deleted in Knowledge Catalog, delete it to accept the deletion, or keep it to publish it again).',
    '  2. Delete the catalog copy to mark the file resolved, and run `kcmd pull` to record it.',
    '  3. Run `kcmd push --dry-run` and `kcmd push`.',
  ].join('\n');
}
