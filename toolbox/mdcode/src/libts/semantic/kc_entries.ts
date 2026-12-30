// Pure helper operations on Knowledge Catalog `Entry` and `EntryLink` objects.
//
// Centralizes ID/type extraction, entry/link type predicates, ownership
// checks, and aspect-key extraction for entries and entry links.

import {Entry, EntryLink, EntryReference} from '../gcp/dataplex';
import {isSemanticEntryType} from './entry_types';
import {kcMetadataEnabled} from './ir';
import {DEFAULT_TYPE_LOCATION, DEFAULT_TYPE_PROJECT, entryIdOf} from './kc_ids';
import {KcResources} from './knowledge_catalog';

/** Options overriding the system-type project and location. */
export interface SystemTypeOptions {
  systemTypeProject?: string;
  systemTypeLocation?: string;
}

/**
 * A model anchor ID paired with the child entry-ID prefixes it owns across the
 * V1 dotted (`<anchorId>.`) and V2/LookML slash (`<anchorId>/`) ID schemes.
 */
export interface KcAnchor {
  readonly anchorId: string;
  readonly ownedPrefixes: readonly string[];
}

/**
 * A model owner representation (`KcResources` or `KcAnchor`) used to test entry
 * and entry-link ownership.
 */
export type KcOwner = KcResources | KcAnchor;

// ---------------------------------------------------------------------------
// 1. Bare ID and Type-ID Extraction
// ---------------------------------------------------------------------------

/**
 * Returns the bare entry ID of `entry` (everything after `/entries/`).
 *
 * Examples:
 * - `'projects/p/locations/us/entryGroups/eg/entries/sales.entities.orders'`
 *   -> `'sales.entities.orders'`
 * - `'projects/p/locations/us/entryGroups/eg/entries/sales/entities/orders'`
 *   -> `'sales/entities/orders'`
 */
export function entryId(entry: Entry|EntryReference): string {
  return entryIdOf(entry.name);
}

/**
 * Returns the bare entry-type ID of `entry` (everything after `/entryTypes/`).
 *
 * Example:
 * - `'projects/dataplex-types/locations/global/entryTypes/semantic-entity'`
 *   -> `'semantic-entity'`
 */
export function entryTypeId(entry: Entry): string {
  return entryIdOf(entry.entryType ?? '');
}

/**
 * Returns the bare entry-link ID of `link` (everything after `/entryLinks/`).
 *
 * Example:
 * - `'projects/p/locations/us/entryGroups/eg/entryLinks/sales-orders-to-users'`
 *   -> `'sales-orders-to-users'`
 */
export function linkId(link: EntryLink): string {
  return entryIdOf(link.name ?? '');
}

/**
 * Returns the bare entry-link-type ID of `link` (everything after
 * `/entryLinkTypes/`).
 *
 * Example:
 * - `'projects/dataplex-types/locations/global/entryLinkTypes/schema-join'`
 *   -> `'schema-join'`
 */
export function linkTypeId(link: EntryLink): string {
  return entryIdOf(link.entryLinkType ?? '');
}

// ---------------------------------------------------------------------------
// 2. Entry & EntryLink Type Predicates & Anchor Extraction
// ---------------------------------------------------------------------------

/**
 * Returns true when `entry` is a `semantic-model` entry.
 */
export function isModelEntry(entry: Entry): boolean {
  return entryTypeId(entry) === 'semantic-model';
}

/**
 * Returns true when `entry` is a model anchor entry (`semantic-model`).
 *
 * Alias for `isModelEntry`.
 */
export const isAnchorEntry = isModelEntry;

/**
 * Returns the bare entry ID of `entry` if it is a model anchor entry
 * (`isAnchorEntry(entry)`), or `undefined` otherwise.
 */
export function anchorId(entry: Entry | undefined): string | undefined {
  return entry && isAnchorEntry(entry) ? entryId(entry) : undefined;
}

/**
 * Returns true when `entry` is a `semantic-entity` entry.
 */
export function isEntityEntry(entry: Entry): boolean {
  return entryTypeId(entry) === 'semantic-entity';
}

/**
 * Returns true when `entry` is a `semantic-metric` entry.
 */
export function isMetricEntry(entry: Entry): boolean {
  return entryTypeId(entry) === 'semantic-metric';
}

/**
 * Returns true when `entry` is the entry of a model, entity, metric or
 * relationship.
 */
export function isSemanticObjectEntry(entry: Entry): boolean {
  return isModelEntry(entry) || isEntityEntry(entry) || isMetricEntry(entry) ||
      entryTypeId(entry) === 'semantic-relationship';
}

/**
 * Returns true when `entry` is a `semantic-explore` entry.
 */
export function isExploreEntry(entry: Entry): boolean {
  return entryTypeId(entry) === 'semantic-explore';
}

/**
 * Returns true when `entry` depends on a `semantic-entity` entry.
 *
 * Dependent entries (`semantic-metric` and `semantic-explore`) reference
 * entity entries by name and must be written in the second wave after entity
 * entries exist.
 */
export function isDependentEntry(entry: Entry): boolean {
  return isMetricEntry(entry) || isExploreEntry(entry);
}

/**
 * Returns true when `link` is of a kind push writes for a model: `semantic-link`
 * or a `reference` link whose ID starts with `semantic-relationship-` or
 * `semantic-extends-`, or the `schema-join` link an older kcmd wrote.
 *
 * `schema-join` stays so that a push over a model an older kcmd pushed still
 * finds and deletes its links, without passing a link type in a server-side
 * `lookupEntryLinks` filter.
 */
export function isModelLink(link: EntryLink): boolean {
  const type = linkTypeId(link);
  return type === 'schema-join' || type === 'semantic-link' ||
      (type === 'reference' &&
       /^semantic-(relationship|extends)-/.test(linkId(link)));
}

// ---------------------------------------------------------------------------
// 3. Ownership & Filtering Helpers
// ---------------------------------------------------------------------------

/**
 * Returns true when `str` starts with any non-empty prefix in `prefixes`.
 */
function startsWithAny(str: string, prefixes: readonly string[]): boolean {
  return prefixes.some(p => p.length > 0 && str.startsWith(p));
}

/**
 * Returns the full resource names of all `semantic-entity` entries in
 * `entries`.
 */
export function collectEntityNames(entries: readonly Entry[]): string[] {
  return entries.filter(isEntityEntry).map(e => e.name);
}

/**
 * Returns true when `entry` is a semantic `Entry` owned by `owner`:
 *   * Non-semantic `Entry` values (those whose `entryType` is missing or does
 *     not satisfy `isSemanticEntryType`) are never owned, even when their ID
 *     matches `owner.ownedPrefixes`.
 *   * For `KcResources`, matches child entries under `owner.ownedPrefixes`
 *     (the model anchor itself is not a child prefix).
 *   * For `KcAnchor`, matches both the model anchor entry (`owner.anchorId`)
 *     and child entries under `owner.ownedPrefixes`.
 */
export function isEntryOwner(owner: KcOwner, entry: Entry): boolean {
  if (!isSemanticEntryType(entry.entryType ?? '')) return false;
  if ('anchorId' in owner) {
    if (!owner.anchorId) return false;
    if (anchorId(entry) === owner.anchorId) return true;
  }
  return startsWithAny(entryId(entry), owner.ownedPrefixes);
}

// EntryReference objects carry no `entryType`; link callers restrict candidate
// links to semantic link types (`isModelLink`) before checking endpoint prefix
// ownership.
function isReferenceOwner(owner: KcOwner, ref: EntryReference): boolean {
  if ('anchorId' in owner && !owner.anchorId) return false;
  return startsWithAny(entryId(ref), owner.ownedPrefixes);
}

/**
 * Filters `entries` to semantic entries owned by `owner` (`KcResources` or
 * `KcAnchor`).
 */
export function collectOwnedEntries(
    owner: KcOwner, entries: readonly Entry[]): Entry[] {
  return entries.filter(e => isEntryOwner(owner, e));
}

const LINK_CONTAINER_RE =
    /^(projects\/[^/]+\/locations\/[^/]+\/entryGroups\/[^/]+\/)entryLinks\//;

/**
 * Returns the endpoint references of `link` that belong to `link`'s own entry
 * group (when `link.name` carries a full resource container) and are owned by
 * `owner` (`KcResources` or `KcAnchor`).
 *
 * `link.name` and its references must spell the project the same way.
 */
function collectOwnedReferences(
    owner: KcOwner, link: EntryLink): EntryReference[] {
  // A reference `r` in `link.entryReferences` is owned by `owner` when:
  //   1. Either `link.name` has no container prefix, or `r.name` starts with
  //      `${m[1]}entries/` (`projects/<project>/locations/<location>/
  //      entryGroups/<entryGroup>/entries/`). A different prefix means `r`
  //      points to another entry group or project.
  //   2. `isReferenceOwner(owner, r)` is true (`r`'s entry ID belongs to `owner`).
  const m = link.name?.match(LINK_CONTAINER_RE);
  return link.entryReferences.filter(
      r => (!m || r.name.startsWith(`${m[1]}entries/`)) &&
          isReferenceOwner(owner, r));
}

/**
 * Returns true when both endpoints of `link` are in `link`'s entry group and
 * owned by `owner` (`KcResources` or `KcAnchor`).
 */
export function isLinkOwner(owner: KcOwner, link: EntryLink): boolean {
  return link.entryReferences.length === 2 &&
      collectOwnedReferences(owner, link).length === 2;
}

// ---------------------------------------------------------------------------
// 4. Aspect Keys & Link-Reference Comparison
// ---------------------------------------------------------------------------

/**
 * Resolves the project and location where built-in system types live.
 *
 * Uses `opts` overrides when provided and defaults to `DEFAULT_TYPE_PROJECT`
 * and `DEFAULT_TYPE_LOCATION`.
 */
function systemTypeProjectAndLocation(
    opts?: SystemTypeOptions): {proj: string; loc: string} {
  return {
    proj: opts?.systemTypeProject ?? DEFAULT_TYPE_PROJECT,
    loc: opts?.systemTypeLocation ?? DEFAULT_TYPE_LOCATION,
  };
}

/**
 * Returns the set of aspect keys to include when updating `entry`.
 *
 * Includes every aspect key present on `entry.aspects` plus the optional
 * `<proj>.<loc>.guidelines` aspect. It also:
 *   * Adds `<proj>.<loc>.semantic-extensions` and `<proj>.<loc>.overview` on
 *     model, entity, metric and relationship entries, so Dataplex removes the
 *     aspect when the object no longer has content for it.
 *   * Adds `<proj>.<loc>.sql-expressions` on entity and metric entries.
 *   * With KCMD_OSSIE_0_3_KC_METADATA on, adds
 *     `<proj>.<loc>.semantic-extended-metadata` on metric entries and
 *     `<proj>.<loc>.semantic-extended-metadata@*` on entity entries.
 *   * Adds `<proj>.<loc>.<type>@*` for guidelines, semantic-extensions and
 *     overview on entity entries, so Dataplex writes each field's instance
 *     `entry` carries and removes the others. A field's own key is left out.
 */
export function entryAspectKeys(
    entry: Entry, opts?: SystemTypeOptions): Set<string> {
  const {proj, loc} = systemTypeProjectAndLocation(opts);
  const keys = new Set([
    ...Object.keys(entry.aspects ?? {}).filter(key => !key.includes('@')),
    `${proj}.${loc}.guidelines`,
  ]);
  if (isSemanticObjectEntry(entry)) {
    keys.add(`${proj}.${loc}.semantic-extensions`);
    keys.add(`${proj}.${loc}.overview`);
  }
  if (isEntityEntry(entry) || isMetricEntry(entry)) {
    keys.add(`${proj}.${loc}.sql-expressions`);
  }
  if (kcMetadataEnabled()) {
    if (isMetricEntry(entry)) {
      keys.add(`${proj}.${loc}.semantic-extended-metadata`);
    }
    if (isEntityEntry(entry)) {
      keys.add(`${proj}.${loc}.semantic-extended-metadata@*`);
    }
  }
  if (isEntityEntry(entry)) {
    for (const type of ['guidelines', 'semantic-extensions', 'overview']) {
      keys.add(`${proj}.${loc}.${type}@*`);
    }
  }
  return keys;
}

/**
 * Formats an `EntryReference` into a canonical comparison key combining its
 * bare entry ID, reference type (defaulting to `'UNSPECIFIED'`), and path
 * (treating an absent path and `''` as equal).
 */
function formatLinkReference(ref: EntryReference): string {
  const id = entryIdOf(ref.name);
  const type = ref.type ?? 'UNSPECIFIED';
  return `${id}|${type}|${ref.path ?? ''}`;
}

/**
 * Compares the `entryReferences` of two entry links by bare entry ID, reference
 * type, and path, independent of reference order.
 */
export function sameLinkReferences(a: EntryLink, b: EntryLink): boolean {
  const refsA = a.entryReferences;
  const refsB = b.entryReferences;
  if (refsA.length !== refsB.length) return false;
  const sortedA = refsA.map(formatLinkReference).sort();
  const sortedB = refsB.map(formatLinkReference).sort();
  return sortedA.every((ref, i) => ref === sortedB[i]);
}
