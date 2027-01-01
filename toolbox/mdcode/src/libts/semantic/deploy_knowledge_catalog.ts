// Deploys a semantic model's Knowledge Catalog resources.
//
// This is the Knowledge Catalog leg of `kcmd push` for the semantic-model
// scope, the counterpart to `deploy_bigquery.ts`. It consumes models already
// parsed into the semantic IR (see loadSemanticModels, shared with the BigQuery
// leg so a multi-destination push parses each document once), maps each to
// catalog Entries + Aspects (the pure emitter in knowledge_catalog.ts), and
// writes them through the Knowledge Catalog client.
//
// Types: the `semantic-model`/`semantic-entity`/`semantic-metric` entry and
// aspect types — and the built-in `schema` aspect — are built-in system types
// in `dataplex-types/global`, while `kcmd`-owned custom types (such as
// `semantic-action` and `semantic-constraint`) live in the destination project.
// Push does NOT provision any type, nor the entry group (those are created at
// `init`); it only validates and writes entries and entry links. The caller
// needs the permissions docs/semantic-model/reference.md lists for push, on the
// destination entry group.
//
// Publish sequence (split into read-only `preflightKnowledgeCatalog` and write
// `applyKnowledgeCatalog`):
//   * Preflight validates that exactly one model is deployed per entry group,
//     snapshots the destination entry group, reads the model entry the
//     snapshot holds to check its version, guards against foreign models in
//     the snapshot (unless `--force-remove` is set), and checks that any
//     required custom entry/aspect types exist in the target project. It also
//     checks every aspect's size and every emitted entry's request payload
//     size.
//   * Apply first reads each emitted entry the listing holds, with the aspect
//     types its update names, and sends no write for one the update would
//     leave as stored. It creates or updates the others in dependency order:
//     the `semantic-model` anchor first, then independent child entries
//     concurrently, and finally dependent child entries (`semantic-metric` and
//     `semantic-explore`).
//   * Relationships are published as entry links after that model's entries
//     exist: a `semantic-link` per ordered pair of distinct related entities,
//     a `reference` link from each relationship entry to each of its endpoints
//     (a 0.3.0 self-relationship gets one `reference` link and no
//     `semantic-link`), and one from each entity to each parent it extends. A re-push first
//     deletes any orphaned links (no longer emitted, such as the `schema-join`
//     links an older kcmd wrote) and stale links (whose endpoint references
//     changed), then creates new or recreated links. A link the lookup found
//     with the same endpoints gets an update only when its aspects changed,
//     and no request otherwise. The caller additionally needs
//     `dataplex.entryGroups.useReferenceEntryLink` on the destination entry
//     group.
//   * Reconcile deletions: after writing, delete any child entry this push owns
//     (by `ownedPrefixes`) that is present in the pre-write listing but was not
//     re-emitted.
//   * The model's first write labels the anchor `kcmd-push-state: writing`.
//     Under `--force-remove`, the deletes of foreign models come before it.
//     The model's last write, after its orphaned entries are deleted,
//     relabels the anchor `finished`. A model with nothing to create, update
//     or delete, whose anchor is labeled `finished`, gets no write.
//   * A dry run runs the preflight, which reads the stored model entry for
//     its version, and then `planKnowledgeCatalog`, which makes apply's entry
//     link lookups, works out what apply would write and remove, and writes
//     nothing. When the preflight refuses other models in the entry group, it
//     also reads each one's model entry, to name its version. A dry run skips
//     apply's change-detection reads. Those reads feed only apply's writes,
//     and a dry run makes none.
//
// This is a library module: it emits no console output. Warnings and the
// dry-run plan are returned in `KcDeployResult` for the CLI (commands.ts) to
// print.

import {isDeepStrictEqual} from 'node:util';

import {ApiResult} from '../gcp/api';
import * as context from '../gcp/context';
import * as crm from '../gcp/crm';
import {_typeRefToName, Aspect, CatalogClient, Entry, EntryLink} from '../gcp/dataplex';
import type {OverviewSidecar} from '../layouts/semantic-model';

import {modelNameOf, needsStoredMetadataCheck, unsupportedSpecVersion, unsupportedStoredMetadataError, unsupportedVersionMessage} from './kc_converter';
import {collectCustomTypes, customTypeHome, PUSH_FINISHED, PUSH_STATE_LABEL, PUSH_WRITING} from './kc_custom_types';
import {anchorId, collectEntityNames, collectOwnedEntries, entryAspectKeys, entryId, entryTypeId, isAnchorEntry, isDependentEntry, isLinkOwner, isModelLink, KcAnchor, linkId, linkTypeId, sameLinkReferences,} from './kc_entries';
import {entryIdOf} from './kc_ids';
import {mapConcurrent, READ_CONCURRENCY, readEveryAspect, redactedAspectsError, semanticAspectTypes} from './kc_read';
import * as kcEmit from './knowledge_catalog';
import {isOlderStoredVersion, LoadedModel, plural} from './loader';

/** Flag passed to `kcmd init` when advising how to initialize this workspace. */
export type InitFlag = '--semantic-model'|'--context-set';

export interface KcDeployOptions {
  // Project that owns the destination entry group. Flag overrides are applied
  // over the catalog.yaml scope defaults before this is set.
  project: string;
  // Location (region) of the destination entry group, e.g. `global` or `us`.
  location: string;
  // Id of the destination entry group (provisioned at `init`, not by push).
  entryGroup: string;
  // Flag for `kcmd init` in missing-resource advice. Defaults to
  // `'--semantic-model'`.
  initFlag?: InitFlag;
  // Project the built-in `semantic-*` / `schema` system types are referenced
  // from. Defaults to `dataplex-types`, where these types live; overridable
  // only so hermetic tests can point at a fixture types project. The emitted
  // entries are otherwise unchanged.
  systemTypeProject?: string;
  // Location the built-in system types are referenced from. Default `global`.
  systemTypeLocation?: string;
  // The overview sidecar of each entry, by entry id, which the emitter writes
  // into the entry's overview.
  overviews?: ReadonlyMap<string, OverviewSidecar>;
  // Called with the warnings once the preflight passes, before the first
  // catalog write, so a caller can show them before anything is written. The
  // result carries them too. Not called for validateOnly or when the preflight
  // fails.
  onWarnings?: (warnings: readonly string[]) => void;
  // A dry run: reads the catalog to work out what a push would write and
  // remove, and never writes to it.
  validateOnly?: boolean;
  // Delete models already in the entry group that this push does not re-emit --
  // a removed or renamed model's entries and links. Without it, an unrecognized
  // model in the group is a hard error rather than a silent orphan.
  forceRemove?: boolean;
  // How many times push retries propagation errors (`isPropagationError`) and
  // polls `listEntryGroup` while waiting for Dataplex's async child cascade
  // (clamped to >= 1). Overridable so tests skip wall-clock waits.
  propagationTries?: number;
  // Fixed delay between retries/polls, in ms (disables cascade exponential
  // backoff when set).
  propagationRetryMs?: number;
}

export interface KcDeployResult {
  // Whether the push (or --validate-only run) completed without error.
  success: boolean;
  // On failure, a human-readable reason; unset on success.
  details?: string;
  // Loader and emitter warnings collected across all documents (e.g. a skipped
  // many-to-many relationship, or a metric that could not be lowered).
  warnings: string[];
  // New entries created in the entry group (0 for validateOnly).
  created: number;
  // Existing entries updated in place: those whose stored copy differs from
  // what the push writes, and those push wrote without a successful read (0
  // for validateOnly). No label counts as a difference. An emitted entry sets
  // none, and the update carries over every stored label it does not set.
  updated: number;
  // Existing entries that already hold what the push writes, so push read them
  // and sent no write, apart from the push-state label on the model entry (0
  // for validateOnly).
  unchangedEntries: number;
  // Entries deleted: those orphaned by removed entities/metrics, plus every
  // entry of a --force-remove'd model (0 for validateOnly).
  deleted: number;
  // Entry links written -- created, updated, or recreated (0 for
  // validateOnly).
  linked: number;
  // Entry links the lookup found with the same endpoints and aspects, so push
  // sent no request for them (0 for validateOnly).
  unchangedLinks: number;
  // Orphaned relationship links deleted -- from relationships dropped or
  // renamed on a still-present model, and from force-removed models (0 for
  // validateOnly).
  unlinked: number;
  // A human-readable plan of the model's entries and links and of what push
  // removes: the sole output of a validateOnly run, and also returned (for
  // --print) on a real push. A result that stops before push reads what the
  // catalog holds lists only the model's entries and links.
  plan: string[];
  // How many entries and links a dry run found push would remove. They
  // include each other model's entries and links under `--force-remove`.
  // Links push deletes and creates again are not counted, since they exist
  // after the push. Set only by a dry run that finds something to remove.
  toRemove?: {entries: number; links: number};
  // True once any create, update, or delete RPC to Knowledge Catalog succeeds
  // (HTTP 200), returns an ambiguous HTTP 5xx (or retried past one), or throws
  // a transport error during `applyKnowledgeCatalog` (leaving server state
  // unknown), and false when only deterministic 4xx or pre-write read errors
  // occurred.
  mutatedCatalog?: boolean;
  // The model anchor's `updateTime` from the last successful anchor write
  // (or from the stored unchanged anchor when no write was needed).
  anchorUpdateTime?: string;
}

interface WriteProgress {
  // True once any catalog write or delete RPC succeeded (HTTP 200), returned an
  // ambiguous HTTP 5xx (or retried past one), or threw a transport error
  // (leaving server state unknown so callers keep `pendingPush` rather than
  // restoring the pre-push sync record).
  mutatedCatalog: boolean;
  anchorUpdateTime?: string;
}

// Runs one catalog write or delete RPC and marks `progress.mutatedCatalog`
// when it succeeds (HTTP 200), returns HTTP 5xx (or retried past one), or
// throws a transport error.
async function runCatalogWrite<T>(
    progress: WriteProgress,
    rpc: () => Promise<ApiResult<T>>): Promise<ApiResult<T>> {
  let res: ApiResult<T>;
  try {
    res = await rpc();
  } catch (err) {
    progress.mutatedCatalog = true;
    throw err;
  }
  if (isOkStatus(res) || res.status >= 500 || res.retriedServerError) {
    progress.mutatedCatalog = true;
  }
  return res;
}

// Running tallies threaded through the write phase so a partial failure still
// reports what had been done. Field names match KcDeployResult so this spreads
// straight into the result.
interface Counts {
  created: number;
  updated: number;
  unchangedEntries: number;
  deleted: number;
  linked: number;
  unchangedLinks: number;
  unlinked: number;
}

// Counts of a run that has written nothing.
function noCounts(): Counts {
  return {
    created: 0,
    updated: 0,
    unchangedEntries: 0,
    deleted: 0,
    linked: 0,
    unchangedLinks: 0,
    unlinked: 0,
  };
}

/** One authored model paired with the catalog resources it emitted. */
export interface EmittedModel {
  model: string;
  resources: kcEmit.KcResources;
  unstorableError?: string;
}

/**
 * The read-only preflight output handed to `applyKnowledgeCatalog`. Holds the
 * emitted catalog resources, the pre-write entry-group snapshot, any emitter
 * warnings, and the human-readable plan so `applyKnowledgeCatalog` can write
 * without repeating generation or listing.
 */
export interface KcPreparedDeploy {
  emitted: EmittedModel[];
  existing: Entry[];
  warnings: string[];
  plan: string[];
}

type ResultBuilder = (success: boolean, details?: string) => KcDeployResult;

// How many times, and how far apart, push tries a request again after an
// error whose text says "may not exist" or that an entry group is not found
// (see `withPropagationRetry`).
const PROPAGATION_TRIES = 3;
const PROPAGATION_RETRY_MS = 3000;

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

// The message of an error a request threw, such as on a network failure. An
// error with no text gives 'unknown error'.
function thrownMessage(err: any): string {
  return String(err?.message || err).trim() || 'unknown error';
}

/**
 * Calls `attempt`, and calls it again while `notYetVisible` returns true for
 * its outcome. Each caller's `notYetVisible` returns true for an error whose
 * text says "may not exist" or that an entry group is not found. It makes at
 * most `opts.propagationTries` calls, `opts.propagationRetryMs` apart, and
 * waits only after an outcome that `notYetVisible` matches. Returns the last
 * outcome.
 */
async function withPropagationRetry<T>(
    opts: KcDeployOptions, attempt: () => Promise<T>,
    notYetVisible: (outcome: T) => boolean): Promise<T> {
  const tries = opts.propagationTries ?? PROPAGATION_TRIES;
  const retryMs = opts.propagationRetryMs ?? PROPAGATION_RETRY_MS;
  let outcome = await attempt();
  for (let n = 1; n < tries && notYetVisible(outcome); n++) {
    await sleep(retryMs);
    outcome = await attempt();
  }
  return outcome;
}

/**
 * Runs every read-only check for a Knowledge Catalog push without writing to
 * the catalog.
 *
 * The method performs the following actions:
 *   1. Translates the IR models into catalog resources.
 *   2. Verifies that exactly one model is being deployed, and builds the plan
 *      that lists the model's entries and links.
 *   3. Reads the destination entry group, and stops when the read throws or
 *      finds no such group. Otherwise it lists the group's entries.
 *   4. Reads the model entry the listing holds, as storedVersionError does,
 *      and fails when the read fails or the entry holds a specVersion this
 *      kcmd does not support. When KCMD_OSSIE_0_3_KC_METADATA is off and the
 *      stored model is 0.3.0, reads every listed relationship, entity, and
 *      metric entry owned by the model and fails if any read fails or holds
 *      recognized cardinality or semantic-extended-metadata.
 *   5. Fails if an unrecognized model's anchor entry is present without
 *      `--force-remove`.
 *   6. Verifies that every custom entry type and aspect type required by the
 *      model exists in the target project.
 *   7. Returns the emitted resources, entry-group listing, warnings, and plan
 *      as `prepared` for `applyKnowledgeCatalog`.
 * Step 2 also checks for unstorable 0.3.0 constructs, every aspect's size, and
 * every emitted entry's request payload size.
 */
export async function preflightKnowledgeCatalog(
    models: LoadedModel[], ctx: context.ApiContext, opts: KcDeployOptions):
    Promise<{prepared?: KcPreparedDeploy; result?: KcDeployResult}> {
  const emit = emitModels(models, opts);
  return preflightEmittedModels(emit.emitted, emit.warnings, ctx, opts);
}

/**
 * Works out what a preflight-checked Knowledge Catalog deployment writes and
 * removes, as a dry run does, and writes nothing. The result's plan adds the
 * entries and links push removes, the links it deletes and creates again and,
 * under `--force-remove`, each other model's entries and links. A read that
 * fails gives the error the push would stop with.
 */
export async function planKnowledgeCatalog(
    prepared: KcPreparedDeploy, ctx: context.ApiContext,
    opts: KcDeployOptions): Promise<KcDeployResult> {
  const planned = await planWrites(
      new CatalogClient(ctx), opts, prepared,
      scopeProjectMatcher(ctx, opts.project));
  const result = {
    success: true,
    warnings: [...prepared.warnings],
    ...noCounts(),
    plan: prepared.plan,
  };
  if ('error' in planned) {
    return {...result, success: false, details: planned.error};
  }
  const {plan, toRemove} = planned;
  return {
    ...result,
    plan,
    ...(toRemove.entries + toRemove.links ? {toRemove} : {}),
  };
}

/**
 * Writes a preflight-checked Knowledge Catalog deployment.
 *
 * The method performs the following actions:
 *   1. Works out what each emitted model's push writes and deletes, before
 *      any write (see `planWrites`).
 *   2. Removes foreign models when `--force-remove` is set.
 *   3. Writes each emitted model's new and changed entries and relationship
 *      links and deletes any orphaned links and entries. A model with nothing
 *      to write or delete, whose anchor is labeled finished, gets no write.
 */
export async function applyKnowledgeCatalog(
    prepared: KcPreparedDeploy, ctx: context.ApiContext,
    opts: KcDeployOptions): Promise<KcDeployResult> {
  const warnings: string[] = [...prepared.warnings];
  const counts = noCounts();
  const cat = new CatalogClient(ctx);
  const {emitted} = prepared;
  // Resource Manager is asked for the project number at most once per push.
  const isScopeProject = scopeProjectMatcher(ctx, opts.project);

  const planned = await planWrites(cat, opts, prepared, isScopeProject);
  if ('error' in planned) {
    return {
      success: false,
      warnings,
      ...counts,
      plan: prepared.plan,
      details: planned.error,
      mutatedCatalog: false,
    };
  }
  const {writePlans, foreign, plan} = planned;
  const progress: WriteProgress = {mutatedCatalog: false};
  const result: ResultBuilder = (success, details) => ({
    success,
    warnings,
    ...counts,
    plan,
    mutatedCatalog: progress.mutatedCatalog,
    ...(progress.anchorUpdateTime ?
            {anchorUpdateTime: progress.anchorUpdateTime} :
            {}),
    ...(details ? {details} : {}),
  });

  if (foreign.length) {
    // A thrown error is reported like a failed delete.
    const removed =
        await removeForeignModels(cat, opts, foreign, isScopeProject, progress)
            .catch((err: any) => ({
                     deleted: 0,
                     unlinked: 0,
                     error: thrownMessage(err),
                   }));
    counts.deleted += removed.deleted;
    counts.unlinked += removed.unlinked;
    if (removed.error) return result(false, removed.error);
  }

  // Write each emitted model's entries and relationship links and delete any
  // orphaned resources. A thrown error, such as a network failure, can stop
  // the writes partway too, so it is reported the same way. The counts then
  // leave out what the step that threw had already written.
  const written =
      await writeEmittedModels(
          cat, opts, emitted, writePlans, counts, isScopeProject, progress)
          .catch((err: any): WriteModelsOutcome =>
                     ({error: thrownMessage(err)}));
  if (written.error) return result(false, written.error);

  return result(true);
}

/**
 * Deploys every authored model's Knowledge Catalog resources.
 *
 * Emits the models and passes them to `deployEmittedModels`.
 */
export async function deployKnowledgeCatalog(
    models: LoadedModel[], ctx: context.ApiContext,
    opts: KcDeployOptions): Promise<KcDeployResult> {
  const emit = emitModels(models, opts);
  return deployEmittedModels(emit.emitted, emit.warnings, ctx, opts);
}

/**
 * Publishes models that are already mapped to catalog resources.
 *
 * Origin-agnostic wrapper over `preflightEmittedModels` and
 * `applyKnowledgeCatalog` for callers with their own emitter (such as LookML).
 * It passes the warnings to `opts.onWarnings` between the two. With
 * `opts.validateOnly`, it runs `planKnowledgeCatalog` after the preflight
 * instead, and calls no `onWarnings`.
 */
export async function deployEmittedModels(
    emitted: EmittedModel[], emitWarnings: string[], ctx: context.ApiContext,
    opts: KcDeployOptions): Promise<KcDeployResult> {
  const pre = await preflightEmittedModels(emitted, emitWarnings, ctx, opts);
  if (pre.result) return pre.result;
  if (opts.validateOnly) return planKnowledgeCatalog(pre.prepared!, ctx, opts);
  opts.onWarnings?.(pre.prepared!.warnings);
  return applyKnowledgeCatalog(pre.prepared!, ctx, opts);
}

/**
 * Runs read-only preflight checks on already-emitted models.
 *
 * The method performs the following checks:
 *   1. Validates locally that `emitted` contains a single model, has no
 *      unstorable 0.3.0 constructs, and keeps every aspect size and emitted
 *      entry payload within its limit. Builds the plan that lists the model's
 *      entries and links.
 *   2. Reads the destination entry group, and stops when the read throws or
 *      finds no such group. Otherwise it lists the group's entries.
 *   3. Reads the model entry the listing holds, as storedVersionError does,
 *      and fails when the read fails or the entry holds a specVersion this
 *      kcmd does not support. When KCMD_OSSIE_0_3_KC_METADATA is off and the
 *      stored model is 0.3.0, checks every owned listed relationship, entity,
 *      and metric entry for stored cardinality or semantic-extended-metadata.
 *   4. Validates that the listing contains no foreign models unless
 *      `--force-remove` is set. When it refuses them, it reads each foreign
 *      model entry to name a version this kcmd does not support.
 *   5. Validates that every custom type used by the model exists in the
 *      target project.
 */
async function preflightEmittedModels(
    emitted: EmittedModel[], emitWarnings: string[], ctx: context.ApiContext,
    opts: KcDeployOptions):
    Promise<{prepared?: KcPreparedDeploy; result?: KcDeployResult}> {
  const warnings: string[] = [...emitWarnings];
  const counts = noCounts();
  let plan: string[] = [];
  const result: ResultBuilder = (success, details) =>
      ({success, warnings, ...counts, plan, ...(details ? {details} : {})});

  // 1. Local validation (offline, zero network calls).
  const modelsValidation =
      validateEmittedModels(emitted, opts, warnings, result);
  if (!modelsValidation.success || !emitted.length) {
    return {result: modelsValidation};
  }

  // Once `validateEmittedModels` passes and `emitted` is non-empty, `emitted`
  // is guaranteed to contain exactly one model (`emitted[0]`).
  const model = emitted[0];
  const aspectsError = emittedAspectsError(model);
  if (aspectsError) return {result: result(false, aspectsError)};
  plan = buildPlan(emitted, opts);

  // 2. Snapshot the entry group once, before any write: the same listing feeds
  //    the version check, the foreign-model guard, link reconciliation, and
  //    deletion reconciliation. A re-emitted entry is never a deletion
  //    candidate, so a pre-write snapshot is correct for all four.
  const cat = new CatalogClient(ctx);
  // The listing reads a missing group as empty, so read the group itself.
  const group =
      await cat.getEntryGroup(opts.project, opts.location, opts.entryGroup)
          .catch((err: any) => `reading entry group '${opts.entryGroup}': ${
                     thrownMessage(err)}`);
  if (typeof group === 'string') return {result: result(false, group)};
  if (isNotFoundStatus(group)) {
    return {result: result(false, missingEntryGroupMessage(opts))};
  }
  const listing = await listEntryGroup(cat, opts);
  if (listing.error) return {result: result(false, listing.error)};
  const existing = listing.entries;

  // 3. Check the stored model version, and check stored 0.3.0 relationships,
  //    entities, and metrics for unsupported metadata before any dry-run plan
  //    or catalog write.
  const listedModel = listedModelEntry(model.resources, existing);
  if (listedModel) {
    const stored = await storedVersionError(
        cat, opts, model.resources.entries[0], listedModel);
    if (stored.error) return {result: result(false, stored.error)};
    if (stored.anchor) {
      const metadataError = await storedUnsupportedMetadataError(
          cat, opts, model.resources, existing, stored.anchor);
      if (metadataError) return {result: result(false, metadataError)};
    }
  }

  // 4. Refuse foreign models unless `--force-remove` is set.
  const groupValidation =
      await validateEntryGroup(cat, model, existing, opts, result);
  if (!groupValidation.success) return {result: groupValidation};

  // 5. Validate that every kcmd-owned custom type used by the model exists in
  //    the target project.
  const customTypesValidation =
      await validateCustomTypes(cat, model, opts, result);
  if (!customTypesValidation.success) return {result: customTypesValidation};

  return {prepared: {emitted, existing, warnings, plan}};
}

/**
 * Returns any `semantic-model` anchor IDs in `existing` that do not match the
 * input `model`'s anchor ID.
 *
 * A foreign anchor ID exists when the remote entry group already contains a
 * different `semantic-model` entry (for example, when the model was renamed
 * locally or a different model is pushed to the same entry group).
 */
function findForeignAnchorIds(
    model: EmittedModel|undefined, existing: readonly Entry[]): string[] {
  const modelAnchorId = anchorId(model?.resources.entries[0]);
  return existing.map(anchorId).filter(
      (id): id is string => id !== undefined && id !== modelAnchorId);
}

/**
 * Returns the entry the listing `existing` holds at the name of the model
 * entry of `resources`, if any.
 */
function listedModelEntry(
    resources: kcEmit.KcResources, existing: readonly Entry[]): Entry|undefined {
  const anchor = resources.entries[0];
  return anchor && existing.find(e => entryId(e) === entryId(anchor));
}

/**
 * Validates that `emitted` contains a single model.
 *
 * Only one semantic model per entry group is supported (so two models cannot
 * share an entry group or collide on entry IDs, and `kcmd pull` can
 * unambiguously read the group back).
 *
 * An empty workspace is a clean no-op under `--validate-only` and a
 * configuration error on a real push.
 */
function validateEmittedModels(
    emitted: EmittedModel[], opts: KcDeployOptions, warnings: string[],
    result: ResultBuilder): KcDeployResult {
  if (!emitted.length) {
    if (opts.validateOnly) {
      warnings.push('No semantic model documents found; nothing to validate.');
      return result(true);
    }
    return result(
        false, 'No semantic model documents found; nothing to deploy.');
  }
  if (emitted.length > 1) {
    return result(
        false, oneModelPerEntryGroupMessage(opts.entryGroup, emitted.length));
  }
  return result(true);
}

/** The error for an entry group that would receive more than one model. */
export function oneModelPerEntryGroupMessage(
    entryGroup: string, models: number): string {
  return `entry group '${entryGroup}' would receive ${models} models, but ` +
      `only one model per entry group is supported; split them into ` +
      `separate entry groups.`;
}

/** The error for a push or pull of an entry group that does not exist. */
export function missingEntryGroupMessage(
    opts: Pick<KcDeployOptions, 'project'|'location'|'entryGroup'|'initFlag'>):
    string {
  const {project, location, entryGroup, initFlag = '--semantic-model'} = opts;
  return `entry group '${entryGroup}' does not exist in location ` +
      `'${location}' of project '${project}'; run 'kcmd init ` +
      `${initFlag} ${project}.${location}.${entryGroup}' to create it, ` +
      `or correct the scope in catalog.yaml.`;
}

/**
 * Validates that `existing` (the destination entry-group snapshot) contains no
 * foreign `semantic-model` anchors unless `--force-remove` is set.
 *
 * If the entry group already contains a different model (for example, when a
 * model was renamed or replaced locally), pushing without removing the old
 * model would leave multiple models in the same entry group. We fail by
 * default unless the caller passes `--force-remove` to delete the old model.
 *
 * Before it fails, it reads the foreign model entries with readModelEntry, at
 * most READ_CONCURRENCY at a time, each by the aspect types of the entry's own
 * type. Each model stored in a version this kcmd does not support gets a
 * sentence that names the version. The advice to re-run with `--force-remove`
 * covers the foreign models that get no such sentence. It says to delete them
 * all when no model gets one, and names the models it covers when some do. It
 * is left out when every model gets one. A read that fails names no version.
 */
async function validateEntryGroup(
    cat: CatalogClient, model: EmittedModel, existing: Entry[],
    opts: KcDeployOptions, result: ResultBuilder): Promise<KcDeployResult> {
  const foreignAnchorIds = findForeignAnchorIds(model, existing);
  if (!foreignAnchorIds.length || opts.forceRemove) return result(true);
  const reads = await mapConcurrent(foreignAnchorIds, READ_CONCURRENCY, id => {
    const entry = existing.find(e => entryId(e) === id)!;
    return readModelEntry(cat, opts, entry, entry.entryType);
  });
  const unsupported: string[] = [];
  const covered: string[] = [];
  reads.forEach((read, i) => {
    const version = typeof read !== 'string' && isOkStatus(read) &&
            read.result ?
        unsupportedSpecVersion(read.result) :
        undefined;
    if (version === undefined) {
      covered.push(foreignAnchorIds[i]);
      return;
    }
    const remove =
        'losing that model is acceptable, re-run with --force-remove to ' +
        'delete it.';
    // Upgrading kcmd does not make a model an older kcmd wrote readable.
    unsupported.push(
        `Model '${foreignAnchorIds[i]}' is stored in version '${version}', ` +
        `which this kcmd does not support. ${
            isOlderStoredVersion(version) ?
                `If ${remove}` :
                `Upgrade kcmd to a version that supports it, or, if ${
                    remove}`}`);
  });
  const advice = !unsupported.length ?
      ['Re-run with --force-remove to delete them.'] :
      covered.length ?
      [`Re-run with --force-remove to delete ${covered.join(', ')}.`] :
      [];
  return result(
      false,
      `entry group '${opts.entryGroup}' already contains model(s) this push ` +
          `does not include: ${foreignAnchorIds.join(', ')}. ${
              [...advice, ...unsupported].join(' ')}`);
}

// The largest aspect data Dataplex accepts: 120 KiB of its JSON form, in UTF-8
// bytes, with escaping counted. The schema aspect may hold 2 MiB.
export const MAX_ASPECT_DATA_BYTES = 120 * 1024;
const MAX_SCHEMA_ASPECT_DATA_BYTES = 2 * 1024 * 1024;
// The largest HTTP request payload Dataplex accepts for one entry: 2 MiB of
// UTF-8 JSON bytes. Model anchors carry at most four 120 KiB aspects and entry
// links carry two references and at most one 120 KiB aspect, so only entries
// with a large schema or many field aspects can approach this limit.
export const MAX_ENTRY_PAYLOAD_BYTES = 2 * 1024 * 1024;

/**
 * The emitter's warnings for `models`, and the first 0.3.0 construct,
 * oversized aspect, or oversized entry payload that push's catalog leg cannot
 * store. Calls no service.
 */
export function checkCatalogAspects(
    models: LoadedModel[],
    opts: KcDeployOptions): {error?: string; warnings: string[]} {
  const emit = emitModels(models, opts);
  const error =
      emit.emitted.map(m => m.unstorableError).find(Boolean) ??
      emit.emitted.map(emittedAspectsError).find(Boolean);
  return {error, warnings: emit.warnings};
}

// Why push cannot write what `model` emits, or undefined when it can.
// While KCMD_OSSIE_0_3_KC_METADATA is off, unstorable 0.3.0 constructs are
// checked before aspect and payload sizes.
function emittedAspectsError(model: EmittedModel): string|undefined {
  if (model.unstorableError) return model.unstorableError;
  for (const entry of model.resources.entries) {
    const owner = `entry '${entryId(entry)}'`;
    const aspectError = aspectDataError(entry.aspects, owner);
    if (aspectError) return aspectError;
    const sizeError = payloadSizeError(entry, owner);
    if (sizeError) return sizeError;
  }
  for (const link of model.resources.entryLinks) {
    const owner = `entry link '${linkId(link)}'`;
    const aspectError = aspectDataError(link.aspects, owner);
    if (aspectError) return aspectError;
  }
  return undefined;
}

// The UTF-8 byte length of `payload` as ApiClient serializes it on the wire.
function serializedPayloadBytes(payload: unknown): number {
  return new TextEncoder().encode(JSON.stringify(payload)).length;
}

// Why Knowledge Catalog cannot accept `payload` for `owner`, or undefined when
// it fits within Dataplex's request payload limit.
function payloadSizeError(payload: unknown, owner: string): string|undefined {
  const bytes = serializedPayloadBytes(payload);
  if (bytes > MAX_ENTRY_PAYLOAD_BYTES) {
    return `${owner} is too large to store in Knowledge Catalog: its ` +
        `serialized request payload takes ${bytes} bytes, and one request ` +
        `holds at most ${MAX_ENTRY_PAYLOAD_BYTES}.`;
  }
  return undefined;
}

// Why Knowledge Catalog cannot store one of `aspects`, which `owner` carries,
// or undefined when each fits.
function aspectDataError(
    aspects: Record<string, Aspect>|undefined, owner: string): string|
    undefined {
  for (const [key, aspect] of Object.entries(aspects ?? {})) {
    const type = aspectTypeIdOfKey(key);
    const bytes = storedJsonBytes(aspect.data ?? {});
    const limit = type === 'schema' ? MAX_SCHEMA_ASPECT_DATA_BYTES :
                                      MAX_ASPECT_DATA_BYTES;
    if (bytes > limit) {
      return `aspect '${key}' of ${owner} is too large to store in ` +
          `Knowledge Catalog: its data takes ${bytes} bytes, and one ` +
          `aspect holds at most ${limit}.`;
    }
  }
  return undefined;
}

// The UTF-8 bytes of `data`'s JSON as Dataplex counts them. Dataplex writes
// < > & = ' U+2028 and U+2029 as six-byte \uXXXX escapes.
function storedJsonBytes(data: unknown): number {
  const json = JSON.stringify(data);
  return new TextEncoder().encode(json).length +
      5 * (json.match(/[<>&=']/g)?.length ?? 0) +
      3 * (json.match(/[\u2028\u2029]/g)?.length ?? 0);
}

// The aspect type id in an aspect key, `<project>.<location>.<type>` with an
// optional `@<path>`.
function aspectTypeIdOfKey(key: string): string {
  return key.split('@')[0].split('.').pop() ?? '';
}

/**
 * Validates that every kcmd-owned custom type (`semantic-action`,
 * `semantic-constraint`) used by `model` exists in the target project.
 *
 * Unlike built-in system types in `dataplex-types`, custom entry and aspect
 * types are provisioned in the destination project by `kcmd init`;
 * checking them up front in preflight fails fast with an actionable message
 * before any catalog entries or entry links are written, rather than failing
 * mid-push when creating an action or constraint entry.
 *
 * Makes no network calls when the model uses no custom type.
 */
async function validateCustomTypes(
    cat: CatalogClient, model: EmittedModel, opts: KcDeployOptions,
    result: ResultBuilder): Promise<KcDeployResult> {
  const error = await checkCustomTypes(
      cat, opts, collectCustomTypes(model.resources.entries));
  return error ? result(false, error) : result(true);
}

/**
 * Checks that each custom type in `typeIds` exists in the destination
 * project. Returns the error to report, or undefined when every one exists.
 */
async function checkCustomTypes(
    cat: CatalogClient,
    dest: Pick<KcDeployOptions, 'project'|'location'|'entryGroup'|'initFlag'>,
    typeIds: readonly string[]): Promise<string|undefined> {
  const home = customTypeHome(dest);
  const initFlag = dest.initFlag ?? '--semantic-model';
  const scopeId = `${dest.project}.${dest.location}.${dest.entryGroup}`;
  for (const typeId of typeIds) {
    // A read that throws gives its message.
    const [entryTypeRes, aspectTypeRes] = await Promise.all([
      cat.getEntryType(home.project, home.location, typeId)
          .catch(thrownMessage),
      cat.getAspectType(home.project, home.location, typeId)
          .catch(thrownMessage),
    ]);
    if ([entryTypeRes, aspectTypeRes].some(
            res => typeof res !== 'string' && isNotFoundStatus(res))) {
      return `Custom type '${typeId}' not found in project ` +
          `'${dest.project}'; run 'kcmd init ${initFlag} ${scopeId}' first.`;
    }
    // The error for a read of the `kind` type that threw or failed.
    const failure = (kind: string, res: ApiResult<unknown>|string) => {
      const what = `checking ${kind} type '${typeId}'`;
      if (typeof res === 'string') return `${what}: ${res}`;
      return isOkStatus(res) ? undefined :
                               `${what} (HTTP ${res.status}): ${errText(res)}`;
    };
    const error =
        failure('entry', entryTypeRes) ?? failure('aspect', aspectTypeRes);
    if (error) return error;
  }
  return undefined;
}

/**
 * Turns every authored model into its catalog resources.
 *
 * Pure (no network I/O), so the dry-run plan and any generation warnings are
 * produced even when a later write fails.
 */
function emitModels(models: LoadedModel[], opts: KcDeployOptions):
    {emitted: EmittedModel[]; warnings: string[]} {
  const emitted: EmittedModel[] = [];
  const warnings: string[] = [];
  for (const {model} of models) {
    const resources = kcEmit.generateCatalogResources(model, {
      project: opts.project,
      location: opts.location,
      entryGroup: opts.entryGroup,
      systemTypeProject: opts.systemTypeProject,
      systemTypeLocation: opts.systemTypeLocation,
      overviews: opts.overviews,
    });
    for (const w of resources.warnings) warnings.push(`[${model.name}] ${w}`);
    const unstorableError = kcEmit.unstorable03Error(model);
    emitted.push({
      model: model.name,
      resources,
      ...(unstorableError ? {unstorableError} : {}),
    });
  }
  return {emitted, warnings};
}

/**
 * Builds the full dry-run plan across all models (one block per model; see
 * `planSummary`).
 */
function buildPlan(emitted: EmittedModel[], opts: KcDeployOptions): string[] {
  const plan: string[] = [];
  for (const {model, resources} of emitted) {
    plan.push(...planSummary(model, resources, opts));
  }
  return plan;
}

/**
 * Builds a human-readable summary of what a (dry-run) push would write for one
 * model.
 */
function planSummary(
    model: string, resources: kcEmit.KcResources,
    opts: KcDeployOptions): string[] {
  const dest = `${opts.project}.${opts.location}.${opts.entryGroup}`;
  const lines = [
    `Knowledge Catalog plan for '${model}' (destination ${dest}):`,
    `  ${resources.entries.length} entr${
        resources.entries.length === 1 ? 'y' : 'ies'}:`,
    ...resources.entries.map(e => `    - ${entryId(e)} (${entryTypeId(e)})`),
  ];
  const linksByType = new Map<string, string[]>();
  for (const link of resources.entryLinks) {
    const type = linkTypeId(link);
    linksByType.set(type, [...(linksByType.get(type) ?? []), linkId(link)]);
  }
  for (const [type, ids] of linksByType) {
    lines.push(
        `  ${ids.length} ${type} link${ids.length === 1 ? '' : 's'}:`,
        ...ids.map(id => `    - ${id}`));
  }
  return lines;
}

interface WriteModelsOutcome {
  error?: string;
}

/**
 * What one model's push writes and deletes, worked out before the first write
 * by `planModelWrites`.
 */
interface WritePlan {
  // The emitted entries to write, in emitted order: the ones the listing
  // lacks, those whose read failed, and those whose stored copy differs from
  // what the update would leave. No label counts as a difference. An emitted
  // entry sets none, and the update carries over every stored label it does
  // not set. A dry run makes none of the reads that sort them out, so here it
  // holds every emitted entry. Only a real push reads it.
  writes: Entry[];
  // The number of emitted entries the catalog already holds as the update
  // would leave them. A dry run leaves it 0. Only a real push reads it.
  unchanged: number;
  // The entrySource each listed entry holds, by entry ID: the one read for
  // the plan, or the listed one when that read failed. In a dry run it holds
  // the listed ones. Only a real push reads it.
  sources: Map<string, Entry['entrySource']>;
  // The model entry as read for the plan. Unset when the listing lacks it or
  // its read failed, and in a dry run. Only a real push reads it.
  storedAnchor?: Entry;
  // The model's relationship links that it no longer emits. They and the
  // stale links in `staleLinks` are deleted before the link writes.
  orphanedLinks: EntryLink[];
  staleLinks: StaleLinksOutcome;
  // The emitted links the lookup missed that a read found with the same
  // endpoints.
  foundUnchanged: Set<string>;
  // The entries the model owns but no longer emits.
  orphanedEntries: Entry[];
}

/**
 * Works out what the push of `prepared` writes and deletes, before any write,
 * and returns the error that stops it. Writes nothing. Returns each emitted
 * model's write plan, each other model `--force-remove` deletes, the
 * preflight's plan with the lines of what push removes added, and how many
 * entries and links push removes. A thrown error, such as a network failure,
 * is reported like a failed read.
 */
async function planWrites(
    cat: CatalogClient, opts: KcDeployOptions, prepared: KcPreparedDeploy,
    isScopeProject: ProjectMatcher): Promise<{
  writePlans: WritePlan[]; foreign: ForeignModel[]; plan: string[];
  toRemove: {entries: number; links: number};
}|{error: string}> {
  const {emitted, existing} = prepared;
  const writePlans: WritePlan[] = [];
  for (const {model, resources} of emitted) {
    const planned =
        await planModelWrites(
            cat, opts, model, resources, existing, isScopeProject)
            .catch((err: any) => ({error: thrownMessage(err)}));
    if ('error' in planned) return planned;
    writePlans.push(planned);
  }
  const foreignAnchorIds =
      opts.forceRemove ? findForeignAnchorIds(emitted[0], existing) : [];
  const foreign =
      await planForeignModels(
          cat, opts, existing, foreignAnchorIds, isScopeProject)
          .catch((err: any) => ({error: thrownMessage(err)}));
  if ('error' in foreign) return foreign;
  const {lines, ...toRemove} = removalPlan(writePlans, foreign);
  return {writePlans, foreign, plan: [...prepared.plan, ...lines], toRemove};
}

/** Another model in the entry group, which `--force-remove` deletes. */
interface ForeignModel {
  anchorId: string;
  // Its entries in the pre-write listing, less those an earlier other model
  // already holds.
  entries: Entry[];
  // The relationship links of its entity entries, less those an earlier
  // other model already holds.
  links: EntryLink[];
}

/**
 * Returns the model of each anchor ID in `foreignAnchorIds`, with its entries
 * in `existing` and the links of its entity entries, which it looks up while
 * those entries still exist. An entry or a link that two of these models hold
 * goes with the first of them only, so push lists, counts and deletes it
 * once. An entry is held by two models when one anchor ID starts the other's,
 * such as `old` and `old.sub`. A link is held by two models when it joins
 * their entities. Returns the error that stops the push when a lookup fails.
 */
async function planForeignModels(
    cat: CatalogClient, opts: KcDeployOptions, existing: readonly Entry[],
    foreignAnchorIds: readonly string[],
    isScopeProject: ProjectMatcher): Promise<ForeignModel[]|{error: string}> {
  const models: ForeignModel[] = [];
  const takenEntries = new Set<string>();
  const takenLinks = new Set<string>();
  for (const anchorId of foreignAnchorIds) {
    const entries = entriesOfModel(anchorId, existing)
                        .filter(e => !takenEntries.has(entryId(e)));
    for (const entry of entries) takenEntries.add(entryId(entry));
    const lookedUp = await lookupEntryLinks(
        cat, opts, collectEntityNames(entries), isScopeProject);
    if (lookedUp.error) {
      const {entryId, message} = lookedUp.error;
      return {
        error: `Looking up entry links for '${entryId}' from removed model '${
            anchorId}' failed: ${message}`,
      };
    }
    const links =
        [...lookedUp.links.values()].filter(l => !takenLinks.has(linkId(l)));
    for (const link of links) takenLinks.add(linkId(link));
    models.push({anchorId, entries, links});
  }
  return models;
}

/**
 * The plan lines of what push removes: for each model in `writePlans`, the
 * entries and links it deletes and the links it deletes and creates again with
 * new endpoints, then the entries and links of each model in `foreign`. Each
 * list is sorted by ID, which puts a model's own entry first, since its ID
 * starts the ID of every other entry of the model. A kind with nothing in it
 * gets no line. Also returns how many entries and links push removes for
 * good, which leaves out the links it creates again.
 */
function removalPlan(
    writePlans: readonly WritePlan[], foreign: readonly ForeignModel[]):
    {lines: string[]; entries: number; links: number} {
  // A heading such as "  2 entries to remove:" over one line per item.
  const listed = (items: string[], one: string, many: string, what: string) => {
    if (!items.length) return [];
    return [
      `  ${items.length} ${plural(items.length, one, many)} ${what}:`,
      ...items.map(item => `    - ${item}`),
    ];
  };
  const byId = <T>(list: readonly T[], id: (item: T) => string) =>
      [...list].sort((a, b) => id(a) < id(b) ? -1 : id(a) > id(b) ? 1 : 0);
  const entries = (list: readonly Entry[]) =>
      byId(list, entryId).map(e => `${entryId(e)} (${entryTypeId(e)})`);
  const links = (list: readonly EntryLink[]) =>
      byId(list, linkId).map(l => `${linkId(l)} (${linkTypeId(l)})`);
  return {
    lines: [
      ...writePlans.flatMap(p => [
        ...listed(entries(p.orphanedEntries), 'entry', 'entries', 'to remove'),
        ...listed(links(p.orphanedLinks), 'link', 'links', 'to remove'),
        ...listed(links(p.staleLinks.links), 'link', 'links', 'to recreate'),
      ]),
      ...foreign.flatMap(m => {
        const what = `of model '${m.anchorId}' to remove (--force-remove)`;
        return [
          ...listed(entries(m.entries), 'entry', 'entries', what),
          ...listed(links(m.links), 'link', 'links', what),
        ];
      }),
    ],
    entries: writePlans.flatMap(p => p.orphanedEntries).length +
        foreign.flatMap(m => m.entries).length,
    links: writePlans.flatMap(p => p.orphanedLinks).length +
        foreign.flatMap(m => m.links).length,
  };
}

/**
 * Works out what the push of one model writes and deletes, and returns the
 * error that stops it. Writes nothing.
 *
 * The method performs the following actions:
 *   1. Reads each emitted entry the pre-write listing `existing` holds, with
 *      the aspect types its update names, at most READ_CONCURRENCY at a time,
 *      and sorts out the entries the update would leave as stored. A read
 *      that fails because Dataplex redacted aspects fails the push; any other
 *      failed read counts as a difference. A dry run makes none of these
 *      reads. They feed only push's writes: which entries push writes and
 *      the entrySource each update starts from. The push-state label update
 *      sends back the entrySource of the stored model entry read here. A dry
 *      run writes nothing. Each merged `updateBody` payload is checked against
 *      `MAX_ENTRY_PAYLOAD_BYTES` before any write or delete runs.
 *   2. Looks up the model's existing relationship links when `existing`
 *      contains entities owned by the model, and finds the orphaned links (no
 *      longer emitted) and stale links (changed endpoints) owned by the model.
 *      When there are any, reads each emitted link ID the lookup did not
 *      return, and fails when a read fails.
 *   3. Finds the existing entries owned by the model that are no longer
 *      emitted.
 */
async function planModelWrites(
    cat: CatalogClient, opts: KcDeployOptions, model: string,
    resources: kcEmit.KcResources, existing: Entry[],
    isScopeProject: ProjectMatcher): Promise<WritePlan|{error: string}> {
  const sources = new Map(existing.map(e => [entryId(e), e.entrySource]));
  const anchor = resources.entries[0];
  const listedModel = listedModelEntry(resources, existing);
  const listed = resources.entries.filter(e => sources.has(entryId(e)));
  const stored = opts.validateOnly ?
      [] :
      await mapConcurrent(
          listed, READ_CONCURRENCY, e => readStored(cat, opts, e));
  const redactedRead = stored.find(s => s.error);
  if (redactedRead?.error) {
    return {error: `Model '${model}': ${redactedRead.error}`};
  }
  const unchanged = new Set<Entry>();
  listed.forEach((entry, i) => {
    const held = stored[i]?.entry;
    if (!held) return;
    sources.set(entryId(entry), held.entrySource);
    if (isUnchanged(entry, held, opts)) unchanged.add(entry);
  });
  const storedAnchor = listedModel && stored[listed.indexOf(anchor)]?.entry;

  const writes = resources.entries.filter(e => !unchanged.has(e));
  for (const entry of writes) {
    if (!sources.has(entryId(entry))) continue;
    const body = updateBody(entry, sources.get(entryId(entry)));
    const sizeError = payloadSizeError(body, `entry '${entryId(entry)}'`);
    if (sizeError) return {error: sizeError};
  }

  // When the pre-write listing contains entity entries this model owns, look
  // up the model's existing links once and share the map between
  // findOrphanedEntryLinks (to delete dropped or renamed links) and
  // findStaleEntryLinks (to delete links whose endpoints changed).
  // Look up links via the model's entity entries known to the server (the
  // pre-write snapshot `existing`), not the ones this push emits: only a
  // server-side entry can already carry a link, and enumerating the snapshot
  // also reaches a link both of whose endpoints were removed in this push
  // (neither is re-emitted, but both entries are still present in `existing`
  // until `deleteEntries` deletes them at the end). On a first push there are
  // no such entries, so no lookup is made.
  const existingEntityNames = resources.entries.length ?
      collectEntityNames(collectOwnedEntries(resources, existing)) :
      [];
  let existingLinks = new Map<string, EntryLink>();
  if (existingEntityNames.length) {
    const lookedUp = await lookupEntryLinks(
        cat, opts, existingEntityNames, isScopeProject);
    if (lookedUp.error) {
      const {entryId, message} = lookedUp.error;
      return {
        error: `Looking up entry links for '${entryId}' from model '${
            model}' failed: ${message}`,
      };
    }
    existingLinks = lookedUp.links;
  }

  // Orphaned links (dropped or renamed) and stale links (same ID, changed
  // endpoints) are deleted BEFORE the current links are created, so renamed
  // links, swapped endpoint pairs, and taken-over endpoint pairs do not
  // collide with an existing link.
  const orphanedLinks = findOrphanedEntryLinks(resources, existingLinks);
  const staleLinks = findStaleEntryLinks(resources, existingLinks);
  // Before a link is deleted, read each emitted ID the lookup did not
  // return. A read that fails here could fail that link's write after the
  // delete too, and leave the relationship with no link.
  const foundUnchanged = new Set<string>();
  if (orphanedLinks.length || staleLinks.links.length) {
    for (const link of resources.entryLinks) {
      if (existingLinks.has(linkId(link))) continue;
      const read =
          await readEmittedLink(cat, link)
              .catch((err: any): ReadLinkOutcome => ({
                       error: `entry link '${linkId(link)}': ${
                           thrownMessage(err)}`,
                     }));
      if (read.error) return {error: `Model '${model}': ${read.error}`};
      if (read.existing && !isStaleLink(read.existing, link)) {
        foundUnchanged.add(linkId(link));
      }
    }
  }

  return {
    writes,
    unchanged: unchanged.size,
    sources,
    ...(storedAnchor ? {storedAnchor} : {}),
    orphanedLinks,
    staleLinks,
    foundUnchanged,
    orphanedEntries: findOrphanedEntries(resources, existing),
  };
}

/**
 * Returns true when the push of `resources` that `plan` describes has nothing
 * to write or delete and the model entry is labeled finished, so the push
 * sends no write for the model.
 */
function isNothingToWrite(
    resources: kcEmit.KcResources, plan: WritePlan): boolean {
  // An emitted link that shares its ID with a stale link fails this check,
  // since `staleLinks.current` leaves out that ID.
  const linksUnchanged = resources.entryLinks.every(link => {
    const found = plan.staleLinks.current.get(linkId(link));
    return found !== undefined && holdsAspects(found.aspects, link.aspects);
  });
  return !plan.writes.length && linksUnchanged && !plan.orphanedLinks.length &&
      !plan.orphanedEntries.length &&
      plan.storedAnchor?.entrySource?.labels?.[PUSH_STATE_LABEL] ===
      PUSH_FINISHED;
}

/**
 * Returns the emitted entry `entry` as the catalog holds it, read with the
 * aspect types its update names and with its source `resource` as stored, an
 * error when Dataplex redacted any requested aspect, or empty when the read
 * fails.
 */
async function readStored(
    cat: CatalogClient, opts: KcDeployOptions,
    entry: Entry): Promise<{entry?: Entry; error?: string}> {
  try {
    const types = [...new Set([...entryAspectKeys(entry, opts)].map(
        key => _typeRefToName(key.split('@')[0], 'aspect')))];
    const res = await readEveryAspect(
        cat, opts, entry, types, {keepSourceResource: true});
    if (!isOkStatus(res)) return {};
    const error = redactedAspectsError(entry.name, res.redactedAspects);
    if (error) return {error};
    return {entry: res.result};
  } catch {
    return {};
  }
}

/**
 * Reads the model entry at the name of `entry`. The read names the aspect
 * types of `entryType`, as pull reads a model entry, and keeps the source
 * `resource` as stored. A thrown error, such as on a network failure, is
 * returned as its message.
 */
async function readModelEntry(
    cat: CatalogClient, opts: KcDeployOptions, entry: Entry,
    entryType: string): Promise<ApiResult<Entry>|string> {
  return readEveryAspect(
             cat, opts, entry, semanticAspectTypes(entryType) ?? [],
             {keepSourceResource: true})
      .catch((err: any) => thrownMessage(err));
}

/**
 * Reads the model entry the catalog holds, and returns the error that stops
 * the push when the read fails or the entry holds a specVersion this kcmd
 * does not support. Otherwise returns the stored model anchor.
 *
 * `emitted` is the model entry push writes, and the read uses its name.
 * `stored` is the catalog's entry at that name, as the listing gives it. When
 * `stored` is a model entry, the read names the aspect types of its entry
 * type. Otherwise it names those of the type of `emitted`.
 */
async function storedVersionError(
    cat: CatalogClient, opts: KcDeployOptions, emitted: Entry,
    stored: Entry): Promise<{anchor?: Entry; error?: string}> {
  const model = modelNameOf(emitted);
  const type = isAnchorEntry(stored) ? stored.entryType : emitted.entryType;
  const read = await readModelEntry(cat, opts, emitted, type);
  if (typeof read === 'string' || !isOkStatus(read) || !read.result) {
    return {
      error: `push could not read the stored model entry of '${
                 model}' in entry group '${opts.entryGroup}', so it cannot ` +
          `check the model's version and wrote nothing for it: ${
                 typeof read === 'string' ? read : errText(read)}`,
    };
  }
  const redacted = redactedAspectsError(emitted.name, read.redactedAspects);
  if (redacted) {
    return {
      error: `push could not read the stored model entry of '${
                 model}' in entry group '${opts.entryGroup}', so it cannot ` +
          `check the model's version and wrote nothing for it: ${redacted}`,
    };
  }
  const error =
      unsupportedVersionMessage('push', model, opts.entryGroup, read.result);
  return error ? {error} : {anchor: read.result};
}

const STORED_METADATA_CHECKS = new Map<
    string, {aspect: string; noun: string; what: string}>([
  ['semantic-relationship', {aspect: '/aspectTypes/semantic-relationship', noun: 'relationship', what: 'stored cardinality'}],
  ['semantic-entity', {aspect: '/aspectTypes/semantic-extended-metadata', noun: 'entity', what: 'stored extended metadata'}],
  ['semantic-metric', {aspect: '/aspectTypes/semantic-extended-metadata', noun: 'metric', what: 'stored extended metadata'}],
]);

/**
 * Checks every listed relationship, entity, and metric entry owned by
 * `resources` when pushing over a stored 0.3.0 model with
 * `KCMD_OSSIE_0_3_KC_METADATA` off. Fails closed when any read fails or holds
 * recognized `cardinality` or `semantic-extended-metadata`.
 */
async function storedUnsupportedMetadataError(
    cat: CatalogClient, opts: KcDeployOptions, resources: kcEmit.KcResources,
    existing: readonly Entry[], storedAnchor: Entry): Promise<string|undefined> {
  if (!needsStoredMetadataCheck(storedAnchor)) return undefined;
  const targets = collectOwnedEntries(resources, existing)
      .filter(e => STORED_METADATA_CHECKS.has(entryTypeId(e)))
      .sort((a, b) => entryId(a) < entryId(b) ? -1 : entryId(a) > entryId(b) ? 1 : 0);
  if (!targets.length) return undefined;
  const model = modelNameOf(resources.entries[0]);
  const reads = await mapConcurrent(targets, READ_CONCURRENCY, entry => {
    const check = STORED_METADATA_CHECKS.get(entryTypeId(entry))!;
    const aspects = semanticAspectTypes(entry.entryType)?.filter(
        t => t.endsWith(check.aspect)) ?? [];
    // Call lookupEntry directly: preflight only reads the root relationship
    // aspect or checks whether any semantic-extended-metadata aspect is
    // attached, so the first 100 returned suffice without readEveryAspect's
    // extra RPCs when schema is omitted.
    return cat.lookupEntry(
               opts.project, opts.location, entry.name, {aspects},
               {keepSourceResource: true})
        .catch((err: any) => thrownMessage(err));
  });
  for (let i = 0; i < targets.length; i++) {
    const read = reads[i];
    if (typeof read === 'string' || !isOkStatus(read) || !read.result) {
      const check = STORED_METADATA_CHECKS.get(entryTypeId(targets[i]))!;
      return `push could not read the stored ${check.noun} entry '${
                 entryId(targets[i])}' of '${model}' in entry group '${
                 opts.entryGroup}', so it cannot check ${check.what} ` +
          `and wrote nothing for it: ${
                 typeof read === 'string' ? read : errText(read)}`;
    }
    const redacted =
        redactedAspectsError(targets[i].name, read.redactedAspects);
    if (redacted) {
      const check = STORED_METADATA_CHECKS.get(entryTypeId(targets[i]))!;
      return `push could not read the stored ${check.noun} entry '${
                 entryId(targets[i])}' of '${model}' in entry group '${
                 opts.entryGroup}', so it cannot check ${check.what} ` +
          `and wrote nothing for it: ${redacted}`;
    }
    const error = unsupportedStoredMetadataError(storedAnchor, read.result);
    if (error) return error;
  }
  return undefined;
}

/**
 * Writes every model's entries and relationship links and deletes orphaned
 * resources in model order, as `writePlans` lays out.
 *
 * For each model, the method performs the following actions:
 *   1. Writes nothing for a model with nothing to write or delete whose anchor
 *      is labeled finished.
 *   2. Labels the anchor writing, and creates or updates the model's new and
 *      changed entries.
 *   3. Deletes the orphaned and stale relationship links.
 *   4. Creates the model's new relationship links, and updates a looked-up
 *      link only when its aspects changed.
 *   5. Deletes any existing entries owned by the model that are no longer
 *      emitted.
 *   6. Labels the anchor finished.
 *
 * Progress accumulates into `counts`, so a mid-way failure still reports what
 * had been written.
 */
async function writeEmittedModels(
    cat: CatalogClient, opts: KcDeployOptions, emitted: EmittedModel[],
    writePlans: WritePlan[], counts: Counts,
    isScopeProject: ProjectMatcher,
    progress: WriteProgress): Promise<WriteModelsOutcome> {
  for (const [i, {model, resources}] of emitted.entries()) {
    const plan = writePlans[i];
    counts.unchangedEntries += plan.unchanged;
    if (isNothingToWrite(resources, plan)) {
      counts.unchangedLinks += resources.entryLinks.length;
      if (plan.storedAnchor?.updateTime) {
        progress.anchorUpdateTime = plan.storedAnchor.updateTime;
      }
      continue;
    }

    const entries =
        await writeEntries(cat, opts, resources.entries, plan, progress);
    counts.created += entries.created;
    counts.updated += entries.updated;
    if (entries.error) return {error: `Model '${model}': ${entries.error}`};

    const {orphanedLinks, staleLinks, foundUnchanged} = plan;
    // `deletedLinks` collects the links deleted so far. An error after a
    // delete gets the push-again hint when a link is missing because of it.
    const deletedLinks: EntryLink[] = [];
    const hint =
        (written: ReadonlySet<string> = new Set(),
         blocked: ReadonlySet<string> = new Set()) =>
            restoreHint(
                deletedLinks, resources.entryLinks,
                new Set([
                  ...staleLinks.current.keys(), ...foundUnchanged, ...written,
                ]),
                blocked);
    const orphanedLinkDeletions =
        await deleteEntryLinks(cat, opts, orphanedLinks, progress);
    counts.unlinked += orphanedLinkDeletions.deleted.length;
    deletedLinks.push(...orphanedLinkDeletions.deleted);
    if (orphanedLinkDeletions.error) {
      const {linkId, message} = orphanedLinkDeletions.error;
      return {
        error: `Deleting orphaned entry link '${linkId}' from model '${
            model}' failed: ${message}${hint()}`,
      };
    }
    const staleLinkDeletions =
        await deleteEntryLinks(cat, opts, staleLinks.links, progress);
    deletedLinks.push(...staleLinkDeletions.deleted);
    if (staleLinkDeletions.error) {
      const {linkId, message} = staleLinkDeletions.error;
      return {
        error: `Deleting stale entry link '${linkId}' from model '${
            model}' failed: ${message}${hint()}`,
      };
    }

    // Links reference this model's entity entries, so they follow the entries
    // above (both endpoints must exist first).
    const links = await writeEntryLinks(
        cat, opts, resources, staleLinks.current, progress);
    counts.linked += links.linked;
    counts.unchangedLinks += links.unchanged;
    deletedLinks.push(...links.deleted);
    if (links.error) {
      return {
        error: `Model '${model}': ${links.error}${
            hint(links.written, links.blocked)}`,
      };
    }

    // Finally, delete any entry this model owns but no longer emits.
    const deleted = await deleteOrphanedEntries(
        cat, opts, plan.orphanedEntries, isScopeProject, progress);
    counts.deleted += deleted.deleted;
    if (deleted.error) {
      const {entryId, message} = deleted.error;
      return {
        error: `Deleting orphaned entry '${entryId}' from model '${
            model}' failed: ${message}`,
      };
    }

    if (resources.entries.length) {
      const anchor = resources.entries[0];
      const finished =
          await setPushState(cat, opts, anchor, PUSH_FINISHED, undefined, progress);
      if (finished.error) {
        return {
          error: `Model '${model}': ${
              pushStateError(anchor, PUSH_FINISHED, finished.error)}`,
        };
      }
      progress.anchorUpdateTime = finished.updateTime;
    }
  }
  return {};
}

/**
 * Sets the push-state label of the model entry `anchor` to `state`, and
 * returns the error when that fails or the updated `updateTime` when it
 * succeeds. The update names only the entrySource and sends back the one
 * `stored` holds, the model entry as read for the plan. Without `stored`, it
 * reads the entry first and sends back the entrySource the entry holds then,
 * so what another writer set during the push stays.
 */
async function setPushState(
    cat: CatalogClient, opts: KcDeployOptions, anchor: Entry, state: string,
    stored: Entry|undefined,
    progress: WriteProgress): Promise<{error?: string; updateTime?: string}> {
  try {
    let held = stored;
    if (!held) {
      const read = await cat.getEntry(
          opts.project, opts.location, opts.entryGroup, entryId(anchor),
          undefined, {keepSourceResource: true});
      if (!isOkStatus(read)) return {error: errText(read)};
      held = read.result;
    }
    const {name, entryType} = anchor;
    const entrySource = withPushState(held?.entrySource, state);
    const res = await runCatalogWrite(
        progress,
        () => cat.updateEntry({name, entryType, entrySource}, ['entry_source']));
    if (!isOkStatus(res)) return {error: errText(res)};
    return {updateTime: res.result?.updateTime};
  } catch (err: any) {
    return {error: thrownMessage(err)};
  }
}

/**
 * Returns the error for a failed write of the push-state label of the model
 * entry `anchor` as `state`, whose cause is `cause`.
 */
function pushStateError(anchor: Entry, state: string, cause: string): string {
  return `setting the ${PUSH_STATE_LABEL} label of entry '${
             entryId(anchor)}' to ${state} failed: ` +
      `${cause.replace(/\.$/, '')}. Push again before you pull.`;
}

// `source` with its kcmd-push-state label set to `state`.
function withPushState(
    source: Entry['entrySource'], state: string): Entry['entrySource'] {
  return {...source, labels: {...source?.labels, [PUSH_STATE_LABEL]: state}};
}

/**
 * Returns the push-again hint for an error, or '' when no link is missing.
 *
 * An emitted link is missing when this push deleted a link with its ID or its
 * two entries, and `presentIds` does not hold it. `presentIds` holds the IDs
 * of the links written or found unchanged. A link in `blockedIds` is never
 * missing: another link holds its two entries, so pushing again cannot write
 * it until that link is deleted, as its error says.
 */
function restoreHint(
    deletedLinks: readonly EntryLink[], emittedLinks: readonly EntryLink[],
    presentIds: ReadonlySet<string>, blockedIds: ReadonlySet<string>): string {
  const ends = (link: EntryLink) =>
      link.entryReferences.map(r => entryId(r)).sort().join('|');
  const missing = emittedLinks.some(
      link => !presentIds.has(linkId(link)) && !blockedIds.has(linkId(link)) &&
          deletedLinks.some(
              d => linkId(d) === linkId(link) || ends(d) === ends(link)));
  return missing ? ' (push again to restore the link)' : '';
}

interface ReconcileOutcome {
  deleted: number;
  error?: {entryId: string; message: string};
}

/**
 * Returns the entries in `existing` that `resources` owns but no longer emits.
 *
 * An entry becomes orphaned when a child resource (such as an entity, metric,
 * action, constraint, or explore) is deleted or renamed in the model since the
 * last push. Only child entries under `resources.ownedPrefixes` are ever
 * touched: entries outside those prefixes and the model anchor (always
 * re-emitted) are never deleted here.
 *
 * Deleting a whole model is handled by the `--force-remove` guard, and orphaned
 * relationship links by `findOrphanedEntryLinks` and `deleteEntryLinks`. This
 * step reads the pre-write snapshot `existing`, so it issues no list call of
 * its own (a re-emitted entry is never a deletion candidate, so the snapshot
 * stays correct).
 */
function findOrphanedEntries(
    resources: kcEmit.KcResources, existing: Entry[]): Entry[] {
  // An emitter that produced no entries has no anchor and owns nothing.
  if (!resources.entries.length) return [];
  const emittedIds = new Set(resources.entries.map(entryId));
  return collectOwnedEntries(resources, existing)
      .filter(e => !emittedIds.has(entryId(e)));
}

/**
 * Deletes every entry in `entries`.
 *
 * A 404 response on delete counts as success because the entry is already gone.
 */
async function deleteEntries(
    cat: CatalogClient, opts: KcDeployOptions,
    entries: Iterable<Entry>,
    progress: WriteProgress): Promise<ReconcileOutcome> {
  let deleted = 0;
  for (const entry of entries) {
    const id = entryId(entry);
    const res = await runCatalogWrite(
        progress,
        () => cat.deleteEntry(opts.project, opts.location, opts.entryGroup, id));
    // A 404 means it is already gone -- reconciliation's goal is met.
    if (isOkStatus(res) || isNotFoundStatus(res)) {
      deleted++;
      continue;
    }
    return {deleted, error: {entryId: id, message: errText(res)}};
  }
  return {deleted};
}

/**
 * Snapshots the destination entry group's entries once, before any write, and
 * returns the error when the listing fails.
 *
 * Push lists the group again from its first page after a listing error that
 * `isPropagationError` matches, as `withPropagationRetry` allows. The text of
 * such an error says "may not exist", "entry group ... not found" or "entry
 * group ... does not exist". It may be the delay before a new group is
 * visible. Dataplex words some permanent refusals the same way, so an error
 * that persists stops the push like any other.
 */
async function listEntryGroup(
    cat: CatalogClient,
    opts: KcDeployOptions): Promise<{entries: Entry[]; error?: string}> {
  // All the entries, or the message of the error the listing threw.
  const listAll = async (): Promise<Entry[]|string> => {
    const entries: Entry[] = [];
    try {
      // Push writes listed source fields back, so it keeps each `resource`
      // as stored.
      for await (const entry of cat.listEntries(
          opts.project, opts.location, opts.entryGroup,
          {keepSourceResource: true})) {
        entries.push(entry);
      }
    } catch (err: any) {
      return thrownMessage(err);
    }
    return entries;
  };
  const listing = await withPropagationRetry(
      opts, listAll,
      res => typeof res === 'string' && isPropagationError({message: res}));
  if (typeof listing !== 'string') return {entries: listing};
  return {
    entries: [],
    error: `listing entries in entry group '${opts.entryGroup}': ${listing}`,
  };
}

interface LinkReconcileOutcome {
  // The links deleted, in the order given.
  deleted: EntryLink[];
  error?: {linkId: string; message: string};
}

interface LinkLookupOutcome {
  links: Map<string, EntryLink>;
  error?: {entryId: string; message: string};
}

/**
 * Looks up all model links in the destination entry group referencing any of
 * `entityNames`.
 *
 * Links are looked up per referenced entry -- the only server-side access path
 * -- so a link between two of the entities is returned twice and deduplicated
 * here by bare link ID. Queries `lookupEntryLinks` and filters the results to
 * the kinds of link push writes (`isModelLink`) stored in the destination
 * entry group
 * (`projects/<project>/locations/<location>/entryGroups/<entryGroup>/entryLinks/`).
 * `isScopeProject` tells whether a link's project part names the destination
 * project. A link whose project number push cannot resolve is kept only when
 * every reference spells the same project as the link's name. Dataplex spells
 * a looked-up link's name and references alike, and one reference is the
 * looked-up entry, so such a link is in the destination project. An error
 * the lookup request throws, such as a network failure, is returned like a
 * failed response, so the caller can name the entry.
 */
async function lookupEntryLinks(
    cat: CatalogClient, opts: KcDeployOptions, entityNames: string[],
    isScopeProject: ProjectMatcher): Promise<LinkLookupOutcome> {
  const groupRegExp = new RegExp(`^projects/([^/]+)/locations/${
      opts.location}/entryGroups/${opts.entryGroup}/entryLinks/`);
  const links = new Map<string, EntryLink>();
  for (const entityName of entityNames) {
    const entityId = entryIdOf(entityName);
    let res: ApiResult<EntryLink[]>;
    try {
      res = await cat.lookupEntryLinks(
          opts.project, opts.location, {entry: entityName});
    } catch (err: any) {
      return {links, error: {entryId: entityId, message: thrownMessage(err)}};
    }
    if (!isOkStatus(res)) {
      return {links, error: {entryId: entityId, message: errText(res)}};
    }
    for (const link of res.result ?? []) {
      const project = link.name?.match(groupRegExp)?.[1];
      if (!project) continue;
      const inScope = (await isScopeProject(project)) ??
          link.entryReferences.every(
              r => r.name.startsWith(`projects/${project}/`));
      if (!inScope || !isModelLink(link)) continue;
      const id = linkId(link);
      if (!links.has(id)) links.set(id, link);
    }
  }
  return {links};
}

/**
 * Tells whether the project part of a resource name names the destination
 * project. Resolves to undefined when the part is a project number and the
 * destination's number is unknown.
 */
type ProjectMatcher = (nameProject: string) => Promise<boolean|undefined>;

/**
 * Returns a function that tells whether the project part of a resource name
 * that Dataplex returned names the destination project, `project`.
 *
 * Dataplex spells link references, and the names of looked-up links, with the
 * project number. When `project` is a project ID, the number comes from Cloud
 * Resource Manager. When Resource Manager does not give it, the function
 * resolves to undefined for every other project number.
 */
function scopeProjectMatcher(
    ctx: context.ApiContext, project: string): ProjectMatcher {
  let crmNumber: Promise<string|undefined>|undefined;
  return async (nameProject: string) => {
    // Check whether `nameProject` refers to the destination `project`:
    //   1. If `nameProject === project`, they already match verbatim.
    //   2. If `nameProject` is not a numeric project number, it is a different
    //      project's string ID and cannot match `project`. Only a numeric
    //      `nameProject` can still refer to `project` (when `project` is a
    //      project ID and Dataplex returned `nameProject` as a project number).
    //   3. Otherwise, resolve `project`'s number via Cloud Resource Manager
    //      (caching the Promise in `crmNumber` so it is called at most once)
    //      and compare `nameProject` against it. Without the number, the
    //      answer is unknown.
    if (nameProject === project) return true;
    if (!/^\d+$/.test(nameProject)) return false;
    const number = await (crmNumber ??= crm.projectNumber(project, ctx));
    return number === undefined ? undefined : nameProject === number;
  };
}

/**
 * Deletes every entry link in `links`.
 *
 * A 404 response on delete counts as success because the link is already gone.
 * A thrown error, such as a network failure, is returned like a failed
 * response, so the caller can name the link and keep its counts.
 */
async function deleteEntryLinks(
    cat: CatalogClient, opts: KcDeployOptions,
    links: Iterable<EntryLink>,
    progress: WriteProgress): Promise<LinkReconcileOutcome> {
  const deleted: EntryLink[] = [];
  for (const link of links) {
    const id = linkId(link);
    let del: ApiResult<EntryLink>;
    try {
      del = await runCatalogWrite(
          progress,
          () => cat.deleteEntryLink(
              opts.project, opts.location, opts.entryGroup, id));
    } catch (err: any) {
      return {deleted, error: {linkId: id, message: thrownMessage(err)}};
    }
    if (isOkStatus(del) || isNotFoundStatus(del)) {
      deleted.push(link);
      continue;
    }
    return {deleted, error: {linkId: id, message: errText(del)}};
  }
  return {deleted};
}

/**
 * Returns the relationship entry links in `existingLinks` that `resources`
 * owns but no longer emits.
 *
 * An entry link becomes orphaned when a relationship is deleted or renamed in
 * the model since the last push, or when a relationship stops being published
 * (for example, if one of its endpoint entities is removed). A link touching an
 * entry outside `resources` is never treated as owned.
 */
function findOrphanedEntryLinks(
    resources: kcEmit.KcResources,
    existingLinks: Map<string, EntryLink>): EntryLink[] {
  // An emitter that produced no entries has no anchor and owns nothing.
  if (!resources.entries.length || !existingLinks.size) return [];
  const emittedLinkIds = new Set(resources.entryLinks.map(linkId));
  return [...existingLinks.values()].filter(
      link =>
          isLinkOwner(resources, link) && !emittedLinkIds.has(linkId(link)));
}

interface StaleLinksOutcome {
  // The model's own links under an emitted ID whose endpoints changed.
  links: EntryLink[];
  // The looked-up links, by emitted ID, that have the same endpoints.
  current: Map<string, EntryLink>;
}

/**
 * Returns the existing entry links in `existingLinks` that share a bare link ID
 * with an emitted link in `resources.entryLinks` but have different endpoint
 * references, so they must be deleted before recreating the link.
 *
 * A link ID names the link's kind and hashes the model's name, so only this
 * model's push writes a link under one of its IDs.
 */
function findStaleEntryLinks(
    resources: kcEmit.KcResources,
    existingLinks: Map<string, EntryLink>): StaleLinksOutcome {
  const links: EntryLink[] = [];
  const current = new Map<string, EntryLink>();
  if (!existingLinks.size) return {links, current};
  for (const link of resources.entryLinks) {
    const id = linkId(link);
    const existingLink = existingLinks.get(id);
    // Check whether `existingLink` is stale:
    //   1. If no link with this ID exists yet, `writeEntryLinks` creates it.
    //   2. If its endpoint references are unchanged, `writeEntryLinks` updates
    //      its aspects only when they differ.
    // Otherwise, its immutable endpoints changed, so it is stale.
    if (!existingLink) continue;
    if (isStaleLink(existingLink, link)) {
      links.push(existingLink);
    } else {
      current.set(id, existingLink);
    }
  }
  return {links, current};
}

/**
 * Returns true when `existingLink` has different immutable `entryReferences`
 * from `link` and must be deleted and recreated rather than updated in place.
 */
function isStaleLink(existingLink: EntryLink, link: EntryLink): boolean {
  return !sameLinkReferences(existingLink, link);
}

// The entries in `existing` of the model whose anchor ID is `anchor`: the
// anchor, and each entry whose ID starts with the anchor ID and a `.` or `/`.
//
// A foreign model is by definition not in this push, so its emitter's
// `ownedPrefixes` are unavailable. Ownership is instead the anchor followed by
// a separator (`.` or `/`), which matches every ID scheme
// (`<anchor>.entities.x` and `<anchor>/entities/x`) without hardcoding segment
// names. Naming the segments here would leave a model published by a different
// emitter with its children orphaned and unreachable -- the anchor goes, so no
// later push sees a foreign model, and nothing owns the remainder.
function entriesOfModel(anchor: string, existing: readonly Entry[]): Entry[] {
  const owner: KcAnchor = {
    anchorId: anchor,
    ownedPrefixes: [`${anchor}.`, `${anchor}/`],
  };
  return collectOwnedEntries(owner, existing);
}

// Polling budget for Dataplex's async child cascade (overridable in tests via
// `propagationTries` / `propagationRetryMs`).
const CASCADE_WAIT_TRIES = 4;
const CASCADE_WAIT_INITIAL_MS = 500;
const CASCADE_WAIT_CAP_MS = 2000;

// Extracts `{project, id}` from a `parentEntry` in `opts`'s location and group.
function parentInGroup(
    parentEntry: string|undefined,
    opts: Pick<KcDeployOptions, 'location'|'entryGroup'>):
    {project: string; id: string}|undefined {
  if (!parentEntry || !parentEntry.startsWith('projects/')) return undefined;
  const slash = parentEntry.indexOf('/', 'projects/'.length);
  if (slash <= 'projects/'.length) return undefined;
  const groupPrefix =
      `/locations/${opts.location}/entryGroups/${opts.entryGroup}/entries/`;
  if (!parentEntry.startsWith(groupPrefix, slash)) return undefined;
  const id = parentEntry.slice(slash + groupPrefix.length);
  return id ? {project: parentEntry.slice('projects/'.length, slash), id} :
              undefined;
}

function entryProject(name: string): string|undefined {
  if (!name.startsWith('projects/')) return undefined;
  const slash = name.indexOf('/', 'projects/'.length);
  return slash > 'projects/'.length ? name.slice('projects/'.length, slash) :
                                      undefined;
}

async function isSameScopeProject(
    project: string, referenceProject: string|undefined,
    opts: Pick<KcDeployOptions, 'project'>,
    isScopeProject: ProjectMatcher): Promise<boolean> {
  return project === referenceProject || project === opts.project ||
      (await isScopeProject(project)) === true;
}

// Transitively partitions `entries` into those cascaded under `deletedById`
// (which are added to `deletedById`) and remaining leftovers.
async function partitionCascadedEntries(
    entries: readonly Entry[], deletedById: Map<string, string|undefined>,
    opts: KcDeployOptions, isScopeProject: ProjectMatcher):
    Promise<{cascaded: Entry[]; leftovers: Entry[]}> {
  const cascaded: Entry[] = [];
  let remaining = [...entries];
  let progress = true;
  while (progress && remaining.length) {
    progress = false;
    const next: Entry[] = [];
    for (const entry of remaining) {
      const parent = parentInGroup(entry.parentEntry, opts);
      if (parent && deletedById.has(parent.id) &&
          await isSameScopeProject(
              parent.project, deletedById.get(parent.id), opts,
              isScopeProject)) {
        cascaded.push(entry);
        deletedById.set(entryId(entry), entryProject(entry.name));
        progress = true;
        continue;
      }
      next.push(entry);
    }
    remaining = next;
  }
  return {cascaded, leftovers: remaining};
}

// First entry in `remaining` without a parent also in `remaining` (0 on cycle).
async function pickRootIndex(
    remaining: readonly Entry[], opts: KcDeployOptions,
    isScopeProject: ProjectMatcher): Promise<number> {
  const byId = new Map(remaining.map(e => [entryId(e), entryProject(e.name)]));
  for (let i = 0; i < remaining.length; i++) {
    const entry = remaining[i];
    const parent = parentInGroup(entry.parentEntry, opts);
    if (!parent || !byId.has(parent.id) || parent.id === entryId(entry)) {
      return i;
    }
    if (!(await isSameScopeProject(
            parent.project, byId.get(parent.id), opts, isScopeProject))) {
      return i;
    }
  }
  return 0;
}

interface CascadeDeleteOutcome extends ReconcileOutcome {
  cascaded: Entry[];
}

// Deletes `entries` root-first, deferring entries covered by cascade under
// `deletedById` and recording every deleted/cascaded entry in `deletedById`.
async function deleteCascadeAware(
    cat: CatalogClient, opts: KcDeployOptions, entries: readonly Entry[],
    deletedById: Map<string, string|undefined>,
    isScopeProject: ProjectMatcher,
    progress: WriteProgress): Promise<CascadeDeleteOutcome> {
  const {cascaded, leftovers} = await partitionCascadedEntries(
      entries, deletedById, opts, isScopeProject);
  let remaining = leftovers;
  let deleted = 0;
  while (remaining.length) {
    const idx = await pickRootIndex(remaining, opts, isScopeProject);
    const [entry] = remaining.splice(idx, 1);
    const id = entryId(entry);
    const res = await runCatalogWrite(
        progress,
        () => cat.deleteEntry(opts.project, opts.location, opts.entryGroup, id));
    if (!isOkStatus(res) && !isNotFoundStatus(res)) {
      return {deleted, cascaded, error: {entryId: id, message: errText(res)}};
    }
    deleted++;
    deletedById.set(id, entryProject(entry.name));
    const split = await partitionCascadedEntries(
        remaining, deletedById, opts, isScopeProject);
    cascaded.push(...split.cascaded);
    remaining = split.leftovers;
  }
  return {deleted, cascaded};
}

// Polls `listEntryGroup` until cascaded entries disappear and explicitly
// deletes any survivors (or all pending entries if listing fails).
async function settleCascadedEntries(
    cat: CatalogClient, opts: KcDeployOptions,
    cascaded: readonly Entry[],
    progress: WriteProgress): Promise<ReconcileOutcome> {
  if (!cascaded.length) return {deleted: 0};
  const pending = new Map(cascaded.map(e => [entryId(e), e]));
  const tries = Math.max(1, opts.propagationTries ?? CASCADE_WAIT_TRIES);
  let delayMs = opts.propagationRetryMs ?? CASCADE_WAIT_INITIAL_MS;
  for (let n = 0; n < tries && pending.size; n++) {
    if (n > 0) {
      await sleep(delayMs);
      if (opts.propagationRetryMs === undefined) {
        delayMs = Math.min(delayMs * 2, CASCADE_WAIT_CAP_MS);
      }
    }
    const listed = await listEntryGroup(cat, opts);
    if (listed.error) break;
    const activeIds = new Set(listed.entries.map(entryId));
    for (const id of [...pending.keys()]) {
      if (!activeIds.has(id)) pending.delete(id);
    }
  }
  const vanished = cascaded.length - pending.size;
  if (!pending.size) return {deleted: vanished};
  const cleanup = await deleteEntries(cat, opts, pending.values(), progress);
  const deleted = vanished + cleanup.deleted;
  return cleanup.error ? {deleted, error: cleanup.error} : {deleted};
}

// Deletes orphaned entries root-first, waiting for Dataplex to cascade any
// descendants (such as 0.3.0 entity-scoped metrics under a dropped entity) and
// explicitly deleting survivors.
async function deleteOrphanedEntries(
    cat: CatalogClient, opts: KcDeployOptions, entries: readonly Entry[],
    isScopeProject: ProjectMatcher,
    progress: WriteProgress): Promise<ReconcileOutcome> {
  const deletedById = new Map<string, string|undefined>();
  const primary = await deleteCascadeAware(
      cat, opts, entries, deletedById, isScopeProject, progress);
  if (primary.error) return {deleted: primary.deleted, error: primary.error};
  const settled =
      await settleCascadedEntries(cat, opts, primary.cascaded, progress);
  const deleted = primary.deleted + settled.deleted;
  return settled.error ? {deleted, error: settled.error} : {deleted};
}

/**
 * Deletes the other models in `foreign` (`--force-remove`), each with the
 * entries and links planning found for it.
 *
 * Deletes each model's anchor before anything else. Dataplex asynchronously
 * cascade-deletes entries whose `parentEntry` points to a deleted parent, so
 * push skips explicit `deleteEntry` calls on cascaded children, confirms they
 * disappear via bounded polling, and explicitly deletes only unparented
 * leftovers or entries that survive polling. Entry links are deleted after the
 * anchor, and a 404 for one already gone counts as success.
 */
async function removeForeignModels(
    cat: CatalogClient, opts: KcDeployOptions,
    foreign: readonly ForeignModel[], isScopeProject: ProjectMatcher,
    progress: WriteProgress):
    Promise<{deleted: number; unlinked: number; error?: string}> {
  let deleted = 0;
  let unlinked = 0;
  const deletedById = new Map<string, string|undefined>();
  const allCascaded: Entry[] = [];
  const anchorByEntryId = new Map<string, string>();
  const entryFailure = (
      e: NonNullable<ReconcileOutcome['error']>, anchor: string) => ({
    deleted,
    unlinked,
    error: `Deleting entry '${e.entryId}' from removed model '${
        anchor}' failed: ${e.message}`,
  });
  for (const model of foreign) {
    const foreignAnchorId = model.anchorId;
    const anchorEntries = model.entries.filter(isAnchorEntry);
    const anchors = await deleteCascadeAware(
        cat, opts, anchorEntries, deletedById, isScopeProject, progress);
    deleted += anchors.deleted;
    if (anchors.error) return entryFailure(anchors.error, foreignAnchorId);

    const links = await deleteEntryLinks(cat, opts, model.links, progress);
    unlinked += links.deleted.length;
    if (links.error) {
      const {linkId, message} = links.error;
      return {
        deleted,
        unlinked,
        error: `Deleting entry link '${linkId}' from removed model '${
            foreignAnchorId}' failed: ${message}`,
      };
    }

    const childEntries = model.entries.filter(e => !isAnchorEntry(e));
    const children = await deleteCascadeAware(
        cat, opts, childEntries, deletedById, isScopeProject, progress);
    deleted += children.deleted;
    if (children.error) return entryFailure(children.error, foreignAnchorId);

    for (const entry of [...anchors.cascaded, ...children.cascaded]) {
      allCascaded.push(entry);
      anchorByEntryId.set(entryId(entry), foreignAnchorId);
    }
  }
  const settled =
      await settleCascadedEntries(cat, opts, allCascaded, progress);
  deleted += settled.deleted;
  if (settled.error) {
    const ownerAnchor =
        anchorByEntryId.get(settled.error.entryId) ?? foreign[0].anchorId;
    return entryFailure(settled.error, ownerAnchor);
  }
  return {deleted, unlinked};
}

interface EntriesOutcome {
  created: number;
  updated: number;
  error?: string;
}

/**
 * Creates or updates the entries of a model, `entries`, that `plan` says to
 * write, in dependency order.
 *
 * The method writes entries in three stages:
 *   1. Labels the model anchor (`entries[0]`) as writing. An anchor to write
 *      carries the label in its own write, since it is the parent of every
 *      child entry and goes first. An unchanged anchor gets a write of the
 *      label alone.
 *   2. Writes independent child entries (such as entities, relationships,
 *      actions, and constraints) concurrently.
 *   3. Writes dependent child entries (`semantic-metric` via
 *      `semantic-metric.entity` and, for LookML, `semantic-explore` via
 *      `semantic-explore.baseEntity` / `joins[].fromEntity`, which reference
 *      entities by name) concurrently.
 *
 * An entry that already exists is updated in place.
 */
async function writeEntries(
    cat: CatalogClient, opts: KcDeployOptions, entries: Entry[],
    plan: WritePlan, progress: WriteProgress): Promise<EntriesOutcome> {
  if (!entries.length) return {created: 0, updated: 0};
  const write = (e: Entry) => writeEntry(cat, opts, e, plan.sources, progress);
  const [anchor] = entries;
  const writes = new Set(plan.writes);

  let created = 0;
  let updated = 0;
  if (writes.has(anchor)) {
    const entrySource = withPushState(anchor.entrySource, PUSH_WRITING);
    const anchorRes = await write({...anchor, entrySource});
    if (anchorRes.error) {
      return {created: 0, updated: 0, error: anchorRes.error};
    }
    progress.anchorUpdateTime = anchorRes.updateTime;
    if (anchorRes.updated) {
      updated++;
    } else {
      created++;
    }
  } else {
    const marked = await setPushState(
        cat, opts, anchor, PUSH_WRITING, plan.storedAnchor, progress);
    if (marked.error) {
      return {
        created: 0,
        updated: 0,
        error: pushStateError(anchor, PUSH_WRITING, marked.error),
      };
    }
    progress.anchorUpdateTime = marked.updateTime;
  }

  const children = plan.writes.filter(e => e !== anchor);
  const independentEntries = children.filter(e => !isDependentEntry(e));
  const dependentEntries = children.filter(isDependentEntry);

  for (const entryWave of [independentEntries, dependentEntries]) {
    const res = await Promise.all(entryWave.map(write));
    for (const r of res) {
      if (r.error) continue;
      if (r.updated) {
        updated++;
      } else {
        created++;
      }
    }
    const firstErr = res.find(r => r.error);
    if (firstErr) return {created, updated, error: firstErr.error};
  }
  return {created, updated};
}

interface LinksOutcome {
  // The number of links written.
  linked: number;
  // The number of links the lookup found with the emitted endpoints and
  // aspects. Push sent no request for them.
  unchanged: number;
  // IDs of the links written or found unchanged.
  written: Set<string>;
  // IDs of the links another link blocks: their create returned 409, no link
  // holds their ID, and a lookup found the other link between their entries.
  blocked: Set<string>;
  // Existing links deleted so that an emitted link with new endpoints could
  // take their ID. The caller uses them for the push-again hint.
  deleted: EntryLink[];
  error?: string;
}

/**
 * Writes a model's relationship entry links concurrently.
 *
 * Both endpoint entries already exist because `writeEntries` runs first, and
 * any orphaned or stale links the lookup found have already been deleted. The
 * emitter gives each pair of entries at most one link of a type, so a 409 on a
 * link whose ID no link holds means another link joined its two entries when
 * push wrote it. Once every write is done, `blockedOutcome` looks that link
 * up. A stale link the lookup missed is replaced during these writes, so the
 * link in the way may be gone by then, and pushing again is enough. Uses
 * `Promise.allSettled` so a thrown network
 * error on one link waits for any in-flight link writes to finish and reports
 * the link ID in the returned error. `current` holds the looked-up links, by
 * emitted ID, that have the same endpoints.
 */
async function writeEntryLinks(
    cat: CatalogClient, opts: KcDeployOptions, resources: kcEmit.KcResources,
    current: ReadonlyMap<string, EntryLink>,
    progress: WriteProgress): Promise<LinksOutcome> {
  const entryLinks = resources.entryLinks;
  const written = new Set<string>();
  const blocked = new Set<string>();
  const deleted: EntryLink[] = [];
  if (!entryLinks.length) {
    return {linked: 0, unchanged: 0, written, blocked, deleted};
  }
  const settled = await Promise.allSettled(
      entryLinks.map(l => writeEntryLink(cat, opts, l, current, progress)));
  const res = await Promise.all(settled.map((s, i): LinkWriteOutcome |
                                              Promise<LinkWriteOutcome> => {
    if (s.status === 'rejected') {
      const id = linkId(entryLinks[i]);
      const msg = s.reason?.message || String(s.reason);
      return {error: `entry link '${id}': ${msg}`};
    }
    const {conflict} = s.value;
    return conflict === undefined ?
        s.value :
        blockedOutcome(cat, opts, entryLinks[i], conflict);
  }));
  res.forEach((r, i) => {
    if (r.deleted) deleted.push(r.deleted);
    if (r.blocked) blocked.add(linkId(entryLinks[i]));
    if (!r.error) written.add(linkId(entryLinks[i]));
  });
  const unchanged = res.filter(r => r.unchanged).length;
  const linked = res.filter(r => !r.error && !r.unchanged).length;
  const firstErr = res.find(r => r.error);
  if (firstErr) {
    return {
      linked,
      unchanged,
      written,
      blocked,
      deleted,
      error: firstErr.error,
    };
  }
  return {linked, unchanged, written, blocked, deleted};
}

interface WriteOutcome {
  updated?: boolean;  // true when the resource already existed and was updated
  updateTime?: string;
  error?: string;
}

interface LinkWriteOutcome {
  // True when the looked-up link already holds the emitted aspects, so push
  // sent no request.
  unchanged?: boolean;
  // The existing link deleted so that the emitted link could take its ID.
  deleted?: EntryLink;
  // True when another link holds the two entries of the emitted link.
  blocked?: boolean;
  // The text of a 409 on creating a link whose ID no link holds.
  // `writeEntryLinks` turns it into `error` once every write is done.
  conflict?: string;
  error?: string;
}

/**
 * Writes a single relationship entry link to Knowledge Catalog.
 *
 * `current` holds the looked-up links, by emitted ID, that have the same
 * endpoints. For a link in `current`, push sends nothing when the stored
 * aspects match `link`, and an update when they differ. Any other link is
 * created. When `createEntryLink` returns HTTP 409, push updates the link
 * under its ID, replaces it, or reports why it cannot write it.
 */
async function writeEntryLink(
    cat: CatalogClient, opts: KcDeployOptions, link: EntryLink,
    current: ReadonlyMap<string, EntryLink>,
    progress: WriteProgress): Promise<LinkWriteOutcome> {
  const id = linkId(link);
  const found = current.get(id);
  if (found) {
    if (holdsAspects(found.aspects, link.aspects)) return {unchanged: true};
    return linkOutcome(link, await updateEntryLink(cat, link, progress));
  }
  const res = await runCatalogWrite(
      progress,
      () => cat.createEntryLink(
          opts.project, opts.location, opts.entryGroup, id, link));
  if (!isExistsStatus(res)) {
    return linkOutcome(link, res);
  }

  // The lookup did not return a link under this ID, so read it.
  const read = await readEmittedLink(cat, link);
  if (read.error) return {error: read.error};
  if (!read.existing) {
    // No link holds the ID. Dataplex allows one link of a type between two
    // entries, so the 409 means another link joined them.
    return {conflict: errText(res)};
  }
  // The update patches only the aspects, and a link's references are
  // immutable. A link whose endpoints changed is deleted and created again.
  if (isStaleLink(read.existing, link)) {
    return replaceEntryLink(cat, opts, read.existing, link, progress);
  }
  return linkOutcome(link, await updateEntryLink(cat, link, progress));
}

interface ReadLinkOutcome {
  // The link under the emitted ID. Unset when no link holds the ID.
  existing?: EntryLink;
  error?: string;
}

/**
 * Reads the link under the ID of the emitted link `link`, and returns the
 * error when the read fails with anything but 404.
 */
async function readEmittedLink(
    cat: CatalogClient, link: EntryLink): Promise<ReadLinkOutcome> {
  const found = await cat.getEntryLink(link.name!);
  if (isNotFoundStatus(found)) return {};
  if (!isOkStatus(found) || !found.result) {
    return {
      error: `reading entry link '${linkId(link)}' failed: ${errText(found)}`,
    };
  }
  return {existing: found.result};
}

/**
 * Returns the outcome of a write of `link` that returned `res`.
 */
function linkOutcome(
    link: EntryLink, res: {status: number; message?: string}): LinkWriteOutcome {
  return isOkStatus(res) ? {} :
                           {error: `entry link '${linkId(link)}': ${errText(res)}`};
}

/**
 * Deletes `existingLink`, a stale relationship entry link, and recreates it as
 * `link` with its updated `entryReferences`.
 *
 * Once the delete succeeds, the outcome carries `existingLink`, which the
 * caller uses to add the push-again hint to an error after the delete.
 */
async function replaceEntryLink(
    cat: CatalogClient, opts: KcDeployOptions, existingLink: EntryLink,
    link: EntryLink, progress: WriteProgress): Promise<LinkWriteOutcome> {
  const id = linkId(link);
  const del = await runCatalogWrite(
      progress,
      () => cat.deleteEntryLink(
          opts.project, opts.location, opts.entryGroup, id));
  if (!isOkStatus(del) && !isNotFoundStatus(del)) {
    return {error: `entry link '${id}': ${errText(del)}`};
  }
  try {
    const recreated = await runCatalogWrite(
        progress,
        () => cat.createEntryLink(
            opts.project, opts.location, opts.entryGroup, id, link));
    return {...linkOutcome(link, recreated), deleted: existingLink};
  } catch (err: any) {
    return {
      error: `entry link '${id}': ${thrownMessage(err)}`,
      deleted: existingLink,
    };
  }
}

/**
 * Returns true when `stored`, the aspects a link or an entry holds, has every
 * aspect of `sent` with the same data, so writing `sent` would change none of
 * them. An aspect matches by its key without the project part, because
 * Dataplex spells the project of a type as a number. Fields Dataplex adds to
 * an aspect, such as its times and aspectSource, are not compared.
 */
function holdsAspects(
    stored: Record<string, Aspect>|undefined,
    sent: Record<string, Aspect>|undefined): boolean {
  const byKey = new Map(Object.entries(stored ?? {})
                            .map(([key, a]) => [keyWithoutProject(key), a]));
  return Object.entries(sent ?? {}).every(([key, aspect]) => {
    const found = byKey.get(keyWithoutProject(key));
    // The sent data is compared as its JSON, which is what push sends.
    return found !== undefined &&
        isDeepStrictEqual(
               JSON.parse(JSON.stringify(aspect.data ?? {})), found.data ?? {});
  });
}

// An aspect key, `<project>.<location>.<type>` with an optional `@<path>`,
// without its project part.
function keyWithoutProject(key: string): string {
  const [ref, ...path] = key.split('@');
  return [ref.split('.').slice(-2).join('.'), ...path].join('@');
}

/**
 * Updates an existing entry link's aspects in place. A link with no aspect,
 * such as a reference link, has nothing to update.
 */
async function updateEntryLink(
    cat: CatalogClient, link: EntryLink,
    progress: WriteProgress): Promise<ApiResult<EntryLink>> {
  const aspects = link.aspects;
  if (!aspects) return {status: 200};
  const res = await runCatalogWrite(
      progress,
      () => cat.updateEntryLink(
          {name: link.name, aspects} as EntryLink, Object.keys(aspects)));
  return res;
}

/**
 * The outcome of `link`, whose create returned 409 with the text `conflict`
 * although no link holds its ID. Looks up the links of its first entry for
 * another link of its type between its two entries. When one is there, the
 * error names it and says to delete it. Otherwise the link that was in the way
 * is gone, and the error gives the 409's own text, which the caller gives the
 * push-again hint when a delete of this push left the link missing. A failed
 * lookup counts as finding nothing.
 */
async function blockedOutcome(
    cat: CatalogClient, opts: KcDeployOptions, link: EntryLink,
    conflict: string): Promise<LinkWriteOutcome> {
  const id = linkId(link);
  // Dataplex spells a looked-up link's references with the project number.
  const ends = (l: EntryLink) =>
      l.entryReferences
          .map(r => `${r.type ?? 'UNSPECIFIED'}:${
              r.name.replace(/^projects\/[^/]+\//, '')}`)
          .sort()
          .join('|');
  const found = await cat
                    .lookupEntryLinks(
                        opts.project, opts.location,
                        {entry: link.entryReferences[0].name})
                    .catch(() => undefined);
  const other = found && isOkStatus(found) ?
      (found.result ?? [])
          .find(
              l => linkId(l) !== id && linkTypeId(l) === linkTypeId(link) &&
                  ends(l) === ends(link)) :
      undefined;
  if (!other) return {error: `entry link '${id}': ${conflict}`};
  const source = other.entryReferences.find(r => r.type === 'SOURCE');
  const target = other.entryReferences.find(r => r.type === 'TARGET');
  const joins = source && target ?
      `goes from '${entryId(source)}' to '${entryId(target)}'` :
      `connects ${
          other.entryReferences.map(r => `'${entryId(r)}'`).join(' and ')}`;
  return {
    error: `failed to create entry link '${id}' because another '${
               linkTypeId(link)}' link '${linkId(other)}' already ${joins}; ` +
        `delete that link, then push again`,
    blocked: true,
  };
}

/**
 * Writes a single entry to Knowledge Catalog.
 *
 * Attempts to create `entry` (retrying brief entry-group propagation 404s), and
 * if it already exists (HTTP 409), delegates to `updateEntry` with the
 * entrySource `sources` lists for it. An entry `sources` does not hold is read
 * first. That happens when another writer created the entry after the
 * listing.
 */
async function writeEntry(
    cat: CatalogClient, opts: KcDeployOptions, entry: Entry,
    sources: ReadonlyMap<string, Entry['entrySource']>,
    progress: WriteProgress): Promise<WriteOutcome> {
  const id = entryId(entry);
  const res = await createEntry(cat, opts, id, entry, progress);
  if (isExistsStatus(res)) {
    if (sources.has(id)) {
      return updateEntry(cat, opts, entry, sources.get(id), progress);
    }
    const read = await cat.getEntry(
        opts.project, opts.location, opts.entryGroup, id, undefined,
        {keepSourceResource: true});
    if (!isOkStatus(read)) {
      return {error: `entry '${id}': reading it before the update: ${
                  errText(read)}`};
    }
    return updateEntry(cat, opts, entry, read.result?.entrySource, progress);
  }
  if (!isOkStatus(res)) return {error: `entry '${id}': ${errText(res)}`};
  return {updateTime: res.result?.updateTime};
}

// The entrySource fields another writer may set, which an update keeps.
const KEPT_SOURCE_FIELDS =
    ['resource', 'system', 'platform', 'createTime', 'updateTime'] as const;

/**
 * Updates an existing entry in place after `createEntry` returns HTTP 409.
 *
 * A Dataplex `entries.patch` upserts each aspect `aspectKeys` names that the
 * body carries, removes one the body leaves out only when
 * `deleteMissingAspects` is set, and keeps every aspect `aspectKeys` does not
 * name. Passing `entryAspectKeys(entry, opts)` with `deleteMissingAspects:
 * true` makes a re-push converge: a still-present optional aspect is refreshed,
 * and a removed one (such as `guidelines` when `ai_context.instructions` is
 * deleted, `sql-expressions`, or a field's instance, matched by its `@*` key)
 * is deleted so a later `pull` does not bring it back. Push owns the optional
 * aspects `entryAspectKeys` lists, so it removes any that the model does not
 * declare even if someone added them in the console. Every other
 * aspect another tool attached is left alone, since `aspectKeys` names only the
 * types kcmd writes. The body is `updateBody(entry, source)`.
 */
async function updateEntry(
    cat: CatalogClient, opts: KcDeployOptions, entry: Entry,
    source: Entry['entrySource']|undefined,
    progress: WriteProgress): Promise<WriteOutcome> {
  entry = updateBody(entry, source);
  const aspectKeys = entryAspectKeys(entry, opts);
  const upd = await runCatalogWrite(
      progress,
      () => cat.updateEntry(
          entry, ['entry_source', 'aspects'], [...aspectKeys],
          /* deleteMissingAspects= */ true));
  if (!isOkStatus(upd)) {
    return {error: `entry '${entryId(entry)}': ${errText(upd)}`};
  }
  return {updated: true, updateTime: upd.result?.updateTime};
}

/**
 * Returns the entry `updateEntry` sends to update `entry`, given `source`, the
 * entrySource the entry holds before this push.
 *
 * The update mask replaces the whole entrySource, so the update carries over
 * fields from `source`. Of those fields kcmd owns the display name and the
 * description. The update keeps another writer's `resource`, `system`,
 * `platform`, `createTime` and `updateTime`, and every label. A label `entry`
 * carries, such as the model entry's `kcmd-push-state`, replaces the stored
 * one. Dataplex refuses an update that leaves out an `updateTime` the entry
 * has, or moves it back. A kept field another writer changes after `source`
 * was read is written back with the old value. For `updateTime` the update
 * fails instead.
 */
function updateBody(entry: Entry, source?: Entry['entrySource']): Entry {
  const labels = {...source?.labels, ...entry.entrySource?.labels};
  const kept = Object.fromEntries(
      KEPT_SOURCE_FIELDS.filter(k => source?.[k] !== undefined)
          .map(k => [k, source![k]]));
  const merged = {
    ...kept,
    ...entry.entrySource,
    ...(Object.keys(labels).length ? {labels} : {}),
  };
  return Object.keys(merged).length ? {...entry, entrySource: merged} : entry;
}

/**
 * Returns true when the update of the emitted entry `entry` would leave
 * `stored`, the entry as read with the aspect types the update names, exactly
 * as it is:
 *   1. The entrySource the update sends matches the stored one (see
 *      `sameSource`).
 *   2. `stored` holds every aspect of `entry` with the same data.
 *   3. `entry` carries every stored aspect the update's aspect keys name, so
 *      the update removes none.
 */
function isUnchanged(
    entry: Entry, stored: Entry, opts: KcDeployOptions): boolean {
  const sent = updateBody(entry, stored.entrySource).entrySource;
  return sameSource(sent, stored.entrySource) &&
      holdsAspects(stored.aspects, entry.aspects) &&
      sendsNamedAspects(
             stored.aspects, entry.aspects, entryAspectKeys(entry, opts));
}

// The entrySource fields Dataplex sets itself, which an update cannot change.
const OUTPUT_SOURCE_FIELDS: ReadonlySet<string> = new Set(['location']);

/**
 * Returns true when the entrySource `sent` would leave `stored` as it is. The
 * fields Dataplex sets itself are not compared, and an empty string, list or
 * map counts as unset, as Dataplex returns it.
 */
function sameSource(
    sent: Entry['entrySource'], stored: Entry['entrySource']): boolean {
  const compared = (source: Entry['entrySource']) => Object.fromEntries(
      Object.entries(source ?? {})
          .filter(([k, v]) => !OUTPUT_SOURCE_FIELDS.has(k) && !isUnset(v)));
  return isDeepStrictEqual(compared(sent), compared(stored));
}

// Whether Dataplex stores `value` as unset.
function isUnset(value: unknown): boolean {
  return value === undefined || value === null || value === '' ||
      (typeof value === 'object' && !Object.keys(value).length);
}

/**
 * Returns true when `sent` carries every aspect in `stored` that `keys`, the
 * aspect keys of an update with `deleteMissingAspects`, name. Such an update
 * removes each named aspect it does not carry. A key names the instance at
 * the entry itself, and `<type>@*` names every instance at a path.
 */
function sendsNamedAspects(
    stored: Record<string, Aspect>|undefined,
    sent: Record<string, Aspect>|undefined, keys: Set<string>): boolean {
  const named = new Set([...keys].map(keyWithoutProject));
  const sentKeys = new Set(Object.keys(sent ?? {}).map(keyWithoutProject));
  return Object.keys(stored ?? {}).map(keyWithoutProject).every(key => {
    const at = key.indexOf('@');
    const isNamed =
        named.has(key) || (at >= 0 && named.has(`${key.slice(0, at)}@*`));
    return !isNamed || sentKeys.has(key);
  });
}

/**
 * Creates an entry, retrying brief 404s on a just-created entry group.
 */
async function createEntry(
    cat: CatalogClient, opts: KcDeployOptions, id: string,
    entry: Entry, progress: WriteProgress): Promise<ApiResult<Entry>> {
  return withPropagationRetry(
      opts,
      () => runCatalogWrite(
          progress,
          () => cat.createEntry(
              opts.project, opts.location, opts.entryGroup, id, entry)),
      res => !isOkStatus(res) && !isExistsStatus(res) &&
          isPropagationError(res));
}

/**
 * Returns true when the API response succeeded with HTTP 200 OK.
 */
function isOkStatus(res: {status: number}): boolean {
  return res.status === 200;
}

/**
 * Returns true when a create failed because the resource already exists (HTTP
 * 409 ALREADY_EXISTS), treated as success for idempotent provisioning and
 * re-push.
 */
function isExistsStatus(res: {status: number}): boolean {
  return res.status === 409;
}

/**
 * Returns true when the API response failed because the resource does not exist
 * (HTTP 404 NOT_FOUND).
 */
function isNotFoundStatus(res: {status: number}): boolean {
  return res.status === 404;
}

/**
 * Returns true when the text of `res` says "may not exist", or says an entry
 * group is not found or does not exist. Callers retry such an error because
 * it may be the delay before a new entry group is visible. A bare "not found"
 * does not match, since it also covers a missing aspect type or entry type.
 */
function isPropagationError(res: {message?: string}): boolean {
  const msg = res.message ?? '';
  return /may not exist/i.test(msg) ||
      /entry group .*(not found|does not exist)/i.test(msg);
}

function errText(res: {status: number; message?: string}): string {
  return res.message?.trim() || `HTTP ${res.status}`;
}
