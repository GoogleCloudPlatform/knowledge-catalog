// Pull: fetch a semantic model from a live Knowledge Catalog into the IR.
//
// The read-direction counterpart of `deployKnowledgeCatalog` (push, in
// `deploy_knowledge_catalog.ts`). Unlike a write, a pull needs no server-side
// type provisioning -- only that the `semantic-*` entries exist. It enumerates
// the entry group, keeps the semantic entries, hydrates each one's aspect data
// (a BASIC list omits aspect data, so each entry is re-fetched with the
// aspect types of its second-generation entry type), and hands the hydrated
// entries to the pure reader (`kc_converter.modelsFromCatalogResources`). A
// model an older kcmd pushed with the first-generation types is left out, and
// a warning names it.
//
// TODO(#278): Layer 2 push/pull symmetry. This is the pull half over the
// pure `kc_converter` codec; the push half (`deployKnowledgeCatalog`) still
// lives in `deploy_knowledge_catalog.ts`. Once #278 merges, rename that
// file to `push_kc.ts` (repointing `src/tool/commands.ts` and its test) so
// the orchestration layer reads as `push_kc` / `pull_kc`. Rename only -- no
// logic moves.

import {isDeepStrictEqual} from 'node:util';

import {CatalogClient, Entry} from '../gcp/dataplex';

import {InitFlag, missingEntryGroupMessage} from './deploy_knowledge_catalog';
import {FirstGenerationModel, modelNameOf, modelsFromCatalogResources, ReadResult, unsupportedVersionMessage} from './kc_converter';
import {PUSH_STATE_LABEL, PUSH_WRITING} from './kc_custom_types';
import {entryIdOf} from './kc_ids';
import {mapConcurrent, READ_CONCURRENCY, readEveryAspect, semanticAspectTypes} from './kc_read';
import {loadSqlEngine} from './sql_parser';

export interface KcPullOptions {
  // Project that owns the source entry group.
  project: string;
  // Location (region) of the source entry group, e.g. `global` or `us`.
  location: string;
  // Id of the source entry group to pull from.
  entryGroup: string;
  // Flag for `kcmd init` in missing-entry-group advice. Defaults to
  // `'--semantic-model'`.
  initFlag?: InitFlag;
}

// What a pull reads: the reader's result, and the listing of the model's
// entries it hydrated, whose update times the workspace sync state records.
export interface KcPullResult extends ReadResult {
  listed?: Entry[];
}

// Reads the semantic model back from a Knowledge Catalog entry group. Emits no
// console output; soft warnings (from the reader) are returned for the caller
// to print. Hard failures -- more than one model in the group, a fetch error
// on any entry, or a model entry still labeled as being written -- throw, so
// the pull aborts rather than write a partial model. A model entry that holds
// a version this kcmd does not support throws too.
export async function pullKnowledgeCatalog(
    cat: CatalogClient, opts: KcPullOptions): Promise<KcPullResult> {
  await loadSqlEngine();
  const destination = `${opts.project}.${opts.location}.${opts.entryGroup}`;

  // Enumerate the group (paging is inherently sequential) and pick the semantic
  // entries, then hydrate their aspects concurrently: a BASIC list omits aspect
  // data, so each entry needs its own lookupEntry, and those fetches are
  // independent. The pool preserves input order so warnings stay deterministic.
  const targets: {entry: Entry; aspectTypes: string[]}[] = [];
  try {
    for await (const entry of cat.listEntries(
        opts.project, opts.location, opts.entryGroup)) {
      const aspectTypes = semanticAspectTypes(entry.entryType);
      if (aspectTypes) targets.push({entry, aspectTypes});
      // else: not part of a semantic model; ignore it.
    }
  } catch (err) {
    // A listing that fails names no cause push names, so the group itself is
    // read to tell a missing group, which push names, from any other failure.
    const group = await cat.getEntryGroup(
        opts.project, opts.location, opts.entryGroup).catch(() => undefined);
    if (group?.status === 404) throw new Error(missingEntryGroupMessage(opts));
    throw err;
  }

  // An entry group holds exactly one semantic model. Zero anchors is a clean
  // "nothing to pull" (the reader returns no models); more than one is an
  // unexpected catalog state we refuse to guess through -- name the anchors and
  // fail so it can be fixed at the source.
  const anchors = targets.filter(
      t => t.entry.entryType?.endsWith('/entryTypes/semantic-model'));
  if (anchors.length > 1) {
    const ids = anchors.map(a => entryIdOf(a.entry.name)).sort();
    throw new Error(
        `entry group ${destination} holds ${anchors.length} semantic models (${
            ids.join(
                ', ')}); expected exactly one. Remove the extra anchor(s) ` +
        `from the catalog and pull again.`);
  }

  // Hydrate every semantic entry. A failed fetch means part of the model would
  // be silently missing, so abort rather than reconstruct an incomplete model.
  // The model entry is read first. A model stored with a version this kcmd
  // does not support stops the pull before the other entries are read.
  const [anchorTarget] = anchors;
  const anchor = anchorTarget &&
      await fetchEveryAspect(
          cat, opts, anchorTarget.entry, anchorTarget.aspectTypes);
  const unsupported = anchor &&
      unsupportedVersionMessage(
          'pull', modelNameOf(anchor), opts.entryGroup, anchor);
  if (unsupported) throw new Error(unsupported);
  // Every push labels the model entry as writing when it writes the model entry
  // and as finished with its last. Check this before hydrating child entries so
  // an unfinished push stops immediately without reading or failing on
  // half-written child entries.
  const writingReason =
      anchor?.entrySource?.labels?.[PUSH_STATE_LABEL] === PUSH_WRITING ?
      `its model entry's ${PUSH_STATE_LABEL} label still says ${PUSH_WRITING}` :
      undefined;
  if (writingReason) {
    throw new UnfinishedPushError(
        modelNameOf(anchor!), writingReason, anchor?.updateTime);
  }
  if (anchorTarget && anchor &&
      anchorTarget.entry.updateTime && anchor.updateTime &&
      anchorTarget.entry.updateTime !== anchor.updateTime) {
    throw new Error(
        `model '${modelNameOf(anchor)}' changed in Knowledge Catalog while ` +
        'it was being read; retry to read a consistent snapshot');
  }
  // The hydrated entries keep the order of `targets`.
  const hydrated = await mapConcurrent(
      targets, READ_CONCURRENCY,
      async t => t === anchorTarget ?
          anchor! :
          fetchEveryAspect(cat, opts, t.entry, t.aspectTypes));
  // Re-check the model anchor after hydrating children so a concurrent or
  // unfinished push started during child reads aborts instead of writing a
  // mixed-generation model.
  if (anchorTarget && anchor && targets.length > 1) {
    const afterRes = await cat.lookupEntry(
        opts.project, opts.location, anchorTarget.entry.name,
        {aspects: [anchorTarget.aspectTypes[0]]});
    if (afterRes.status !== 200 || !afterRes.result) {
      throw new Error(
          `failed to fetch entry '${anchorTarget.entry.name}' (status ${
              afterRes.status}); pull aborted`);
    }
    const afterAnchor = afterRes.result;
    const afterUnsupported = unsupportedVersionMessage(
        'pull', modelNameOf(afterAnchor), opts.entryGroup, afterAnchor);
    if (afterUnsupported) throw new Error(afterUnsupported);
    if (afterAnchor.entrySource?.labels?.[PUSH_STATE_LABEL] === PUSH_WRITING) {
      throw new UnfinishedPushError(
          modelNameOf(afterAnchor),
          `its model entry's ${PUSH_STATE_LABEL} label still says ${
              PUSH_WRITING}`,
          afterAnchor.updateTime);
    }
    if (modelNameOf(afterAnchor) !== modelNameOf(anchor) ||
        (afterAnchor.entrySource?.description ?? '') !==
            (anchor.entrySource?.description ?? '') ||
        !isDeepStrictEqual(
            modelAspectData(anchor), modelAspectData(afterAnchor)) ||
        ((anchor.updateTime || afterAnchor.updateTime) &&
         anchor.updateTime !== afterAnchor.updateTime) ||
        targets.some((t, i) =>
            t !== anchorTarget && t.entry.updateTime &&
            hydrated[i].updateTime &&
            t.entry.updateTime !== hydrated[i].updateTime)) {
      throw new Error(
          `model '${modelNameOf(anchor)}' changed in Knowledge Catalog while ` +
          'it was being read; retry to read a consistent snapshot');
    }
  }
  const read = modelsFromCatalogResources(hydrated);
  const warnings = [...read.warnings];
  for (const m of read.firstGeneration ?? []) {
    warnings.push(firstGenerationWarning(opts, m));
  }
  return {
    ...read,
    warnings: [...new Set(warnings)],
    listed: targets.map(t => t.entry),
  };
}

/** Error thrown when a model entry's `kcmd-push-state` label still says `writing`. */
export class UnfinishedPushError extends Error {
  constructor(
      readonly model: string, reason: string,
      readonly anchorUpdateTime?: string) {
    super(
        `the last push of model '${model}' did not finish: ${reason}, so pull ` +
        `writes nothing. Retry 'kcmd push' from the workspace that started ` +
        `the push, then pull.`);
    this.name = 'UnfinishedPushError';
  }
}


// The model, entity and metric aspect types an older kcmd's first-generation
// push wrote, in the order the warning names them.
const FIRST_GEN_ASPECTS = ['semantic-model', 'semantic-entity', 'semantic-metric'];

// The warning for a model an older kcmd pushed, which pull leaves out. It
// names the first-generation aspect types found on the model's entries.
function firstGenerationWarning(
    opts: KcPullOptions, model: FirstGenerationModel): string {
  const found = new Set(model.entries.flatMap(
      e => Object.values(e.aspects ?? {})
               .map(a => a.aspectType?.split('/aspectTypes/')[1])));
  const types = FIRST_GEN_ASPECTS.filter(t => found.has(t));
  return `model '${model.name}' in entry group '${opts.entryGroup}' was ` +
      `pushed by an older kcmd (first-generation aspects: ${
             types.join(', ')}). Pull wrote nothing for it; push it again ` +
      `with the current kcmd`;
}


// The root `semantic-model` aspect data of an anchor entry, or undefined.
function modelAspectData(entry: Entry): Record<string, unknown>|undefined {
  for (const [key, aspect] of Object.entries(entry.aspects ?? {})) {
    const path = aspect.path ??
        (key.includes('@') ? key.split('@').slice(1).join('@') : '');
    if (path !== '') continue;
    const base = key.split('@')[0];
    if (base.endsWith('.semantic-model') ||
        aspect.aspectType?.endsWith('/aspectTypes/semantic-model')) {
      return aspect.data;
    }
  }
  return undefined;
}

// Fetches `entry` with every aspect of `aspectTypes`. Throws on a failed
// fetch.
async function fetchEveryAspect(
    cat: CatalogClient, opts: KcPullOptions, entry: Entry,
    aspectTypes: string[]): Promise<Entry> {
  const res = await readEveryAspect(cat, opts, entry, aspectTypes);
  if (res.status !== 200 || !res.result) {
    throw new Error(`failed to fetch entry '${entry.name}' (status ${
        res.status}); pull aborted`);
  }
  return res.result;
}
