// Knowledge Catalog resource naming and ID helpers.
//
// Provides a shared set of rules for constructing and parsing Knowledge Catalog
// resource names across the emitter, model validation, the catalog reader, and
// the deployment pipeline. This module imports only the IR to avoid circular
// dependencies.
//
// Terminology used in this module:
// - A "full resource name" includes the GCP container path, e.g.
//   `projects/<p>/locations/<l>/entryGroups/<eg>/entries/<entryId>`.
// - A "bare entry ID" (or "entry-link ID") is the trailing `<entryId>`
//   (or `<linkId>`) segment without the container prefix, e.g.
//   `retail_sales.entities.store_orders` (V1) or
//   `retail_sales/entities/store_orders` (V2).

import {createHash} from 'node:crypto';

import {Entity, Metric, Relationship, SemanticModel} from './ir';

// Where the `semantic-*` and `schema` system types live: built-in types in
// project `dataplex-types`, location `global`. Callers may override to
// reference them from a staging project.
export const DEFAULT_TYPE_PROJECT = 'dataplex-types';
export const DEFAULT_TYPE_LOCATION = 'global';

// Matches the container path and trailing bare ID of any Knowledge Catalog
// resource name:
// - Entry-group paths (`ENTRY_GROUP_PATH_RE`):
//   `projects/<p>/locations/<l>/entryGroups/<eg>/(entries|entryLinks)/<id>`
// - Type paths (`TYPE_PATH_RE`):
//   `projects/<p>/locations/<l>/(entryTypes|aspectTypes|entryLinkTypes)/<id>`
const ENTRY_GROUP_PATH_RE = /entryGroups\/[^/]+\/(?:entries|entryLinks)/;
const TYPE_PATH_RE = /entryTypes|aspectTypes|entryLinkTypes/;
const RESOURCE_ID_RE = new RegExp(
    `^projects/[^/]+/locations/[^/]+/` +
    `(?:${ENTRY_GROUP_PATH_RE.source}|${TYPE_PATH_RE.source})/(.+)$`);

/** Destination and system-type options for building Knowledge Catalog names. */
export interface NamerOptions {
  project: string;
  location: string;
  entryGroup: string;
  systemTypeProject?: string;
  systemTypeLocation?: string;
}

/**
 * Builds the fully-qualified resource names and bare entry/link IDs for a
 * destination. Kept in one place so entry/type name construction is consistent
 * and the emitter body reads as pure mapping.
 */
export class Namer {
  private readonly typeProject: string;
  private readonly typeLocation: string;
  private readonly container: string;

  constructor(opts: NamerOptions) {
    this.typeProject = opts.systemTypeProject ?? DEFAULT_TYPE_PROJECT;
    this.typeLocation = opts.systemTypeLocation ?? DEFAULT_TYPE_LOCATION;
    this.container = `projects/${opts.project}/locations/${
        opts.location}/entryGroups/${opts.entryGroup}`;
  }

  /** Full resource name of a system type. `kind` selects the collection. */
  typeName(kind: 'entry'|'aspect'|'entryLink', name: string): string {
    return `projects/${this.typeProject}/locations/${
        this.typeLocation}/${kind}Types/${name}`;
  }

  /**
   * Aspect-map key: the `project.location.type` reference form the client keys
   * an entry's aspects by (see dataplex._nameToTypeRef / _fixEntry).
   */
  aspectRef(name: string): string {
    return `${this.typeProject}.${this.typeLocation}.${name}`;
  }

  /** Full resource name of an entry in the destination entry group. */
  entry(entryId: string): string {
    return `${this.container}/entries/${entryId}`;
  }

  /** Full resource name of an entry link in the destination entry group. */
  entryLink(linkId: string): string {
    return `${this.container}/entryLinks/${linkId}`;
  }

  /**
   * Bare entry ID for a semantic model, used as the `semantic-model` anchor
   * entry's ID and as the prefix for action and constraint entry IDs.
   *
   * It is `model.name` verbatim: model names are restricted to letters,
   * digits, underscores and hyphens, all of which entry IDs allow.
   */
  modelId(model: SemanticModel): string {
    return model.name;
  }

  /** Bare entry ID for an entity within a semantic model. */
  entityId(model: SemanticModel, entity: Entity): string {
    return `${model.name}/entities/${entity.name}`;
  }

  /**
   * Bare entry ID for a metric within a semantic model. When `entity` is
   * given, returns the nested entity-scoped metric ID; otherwise returns the
   * model-level metric ID.
   */
  metricId(model: SemanticModel, metric: Metric, entity?: Entity): string {
    return entity ?
        `${model.name}/entities/${entity.name}/metrics/${metric.name}` :
        `${model.name}/metrics/${metric.name}`;
  }

  /** Bare entry ID for a relationship within a semantic model. */
  relationshipId(model: SemanticModel, rel: Relationship): string {
    return `${model.name}/relationships/${rel.name}`;
  }
}

/**
 * ID of a link push writes: `semantic-<kind>-` and the first 32 hex characters
 * of the SHA-256 of `parts` joined by '/'. It must stay the same across
 * releases, so that push finds the links it wrote.
 */
export function semanticLinkId(
    kind: 'link'|'relationship'|'extends', ...parts: string[]): string {
  const digest =
      createHash('sha256').update(parts.join('/'), 'utf8').digest('hex');
  return `semantic-${kind}-${digest.slice(0, 32)}`;
}

/**
 * Entry-ID prefixes owned by `modelName` across both the first-generation
 * dotted layout and the second-generation slash layout.
 *
 * The dotted prefixes use `slug(modelName)` to match V1 entries, while the
 * slash prefixes use `modelName` verbatim to match V2 entity, metric and
 * relationship entries. Because V2 model names are restricted to letters,
 * digits, underscores and hyphens, all of which `slug()` keeps,
 * `slug(modelName)` and `modelName` are equal for valid V2 models.
 *
 * No push writes under `.entities.`, `.metrics.` or `.files.` any more: an
 * older kcmd wrote its entity and metric entries there, and a copy of each
 * model and profile file. The prefixes stay so the next push deletes those
 * entries.
 */
export function ownedEntryIdPrefixes(modelName: string): string[] {
  const s = slug(modelName);
  return [
    `${s}.entities.`,
    `${s}.metrics.`,
    `${s}.actions.`,
    `${s}.constraints.`,
    `${s}.files.`,
    `${modelName}/entities/`,
    `${modelName}/metrics/`,
    `${modelName}/relationships/`,
  ];
}

/**
 * Extracts the bare resource ID from a full Knowledge Catalog resource name
 * (entry, entry link, or type), or returns `resourceName` unchanged if it does
 * not match a known resource container.
 *
 * Matches known container collections via `RESOURCE_ID_RE` and leaves
 * non-matching strings untouched, rather than falling back to
 * `.split('/').pop()` (which would corrupt an already-bare V2 slash entry ID
 * like `'retail_sales/entities/store_orders'` into `'store_orders'`).
 */
export function entryIdOf(resourceName: string): string {
  const m = resourceName.match(RESOURCE_ID_RE);
  return m ? m[1] : resourceName;
}

/**
 * Entry IDs allow letters, numbers, underscores, hyphens, and periods; maps
 * anything else to an underscore.
 */
export function slug(s: string): string {
  return s.replace(/[^A-Za-z0-9_.-]/g, '_');
}

/**
 * Builds the entry-ID suffix for an action or constraint name.
 *
 * Returns `name` unchanged when every character is valid in a Knowledge
 * Catalog entry ID. Otherwise appends an 8-character lowercase UTF-8 SHA-256
 * hex digest to `slug(name)` so distinct names with the same slug get distinct
 * entry IDs.
 */
export function scopedEntrySlug(name: string): string {
  const safe = slug(name);
  if (safe === name) return name;
  const digest = createHash('sha256').update(name, 'utf8').digest('hex');
  return `${safe}-${digest.slice(0, 8)}`;
}
