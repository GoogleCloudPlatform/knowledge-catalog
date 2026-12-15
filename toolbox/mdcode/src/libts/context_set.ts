// The context set's display name and description, kept in a metadata file
// beside catalog.yaml.
//
// A context set is a Knowledge Catalog entry group. Its display name and
// description are properties of the entry group itself, not of any entry, so
// no layout's entry files hold them. They live in one file at the workspace
// root, named after the scope: `context-set.yaml` for a `context-set` scope,
// `entrygroup.yaml` for the other scopes backed by an entry group:
//
//   displayName: Sales
//   description: Orders, customers and revenue for the sales team.
//
// catalog.yaml stays the workspace's configuration (its scope and layout);
// the metadata file holds what is published about the entry group. No layout
// reads the workspace root for entries, so the file is never taken for one.
//
// `kcmd pull` sets both keys from the entry group, keeping every comment in
// the file, and creates the file when the entry group has a value to put in
// it. `kcmd push` writes whichever key differs from the entry group back to
// it. A key that is absent, or a file that is absent, is not managed: push
// leaves that property alone. The file takes no other key, so a file written
// for a later kcmd that publishes more (labels, say) stops this one instead of
// being pushed in part. A BigQuery dataset scope has no entry group and
// refuses the file.

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'yaml';
import * as z from 'zod';

import * as api from './gcp/api';
import * as dataplex from './gcp/dataplex';
import {BASE_YAML_OPTIONS, documentValue, yamlErrorMessage} from './semantic/yaml_options';
import {linkNodes, parseForUpdate, updateText} from './semantic/yaml_update';
import {sameScope} from './manifest';
import {CatalogSource, ENTRY_GROUP_SCOPES, entryGroupCoordinates, EntryGroupCoordinates, Sources} from './source';

// The limits Knowledge Catalog puts on an entry group's description and
// display name.
export const MAX_DESCRIPTION_LENGTH = 1024;
export const MAX_DISPLAY_NAME_LENGTH = 256;

// The metadata file's keys, which are also the entry group's field names.
export const METADATA_KEYS = ['displayName', 'description'] as const;
export type MetadataKey = (typeof METADATA_KEYS)[number];

export type ContextSetMetadata = Partial<Record<MetadataKey, string>>;

// The metadata file of a `context-set` scope, and of every other scope backed
// by an entry group.
export const CONTEXT_SET_FILE = 'context-set.yaml';
export const ENTRY_GROUP_FILE = 'entrygroup.yaml';
const METADATA_FILES = [CONTEXT_SET_FILE, ENTRY_GROUP_FILE] as const;

// The labels messages use for each key.
const LABELS: Record<MetadataKey, string> = {
  displayName: 'display name',
  description: 'description',
};

const LIMITS: Record<MetadataKey, number> = {
  displayName: MAX_DISPLAY_NAME_LENGTH,
  description: MAX_DESCRIPTION_LENGTH,
};

// A key with no value (`description:`) is not managed, as an absent one.
const metadataSchema = z.strictObject({
  displayName: z.string().nullish(),
  description: z.string().nullish(),
});

// The metadata file of a workspace, as read.
export interface MetadataFile {
  // The file's name, which messages give.
  name: string;
  path: string;
  // What messages call the entry group: 'context set' in a context-set
  // workspace, 'entry group' in the others, whose group may be either.
  subject: string;
  // The keys it holds; none when the file does not exist.
  metadata: ContextSetMetadata;
}


// The entry group a context set scope names.
export type EntryGroupRef =
    Pick<EntryGroupCoordinates, 'project'|'location'|'entryGroup'>;


// The entry group `source` is backed by, or undefined for a scope that has
// none (a BigQuery dataset).
// A source that names its own project, location and entry group gives them
// as they are: a semantic-model scope may have more parts than those three.
export function contextSetOf(source: CatalogSource): EntryGroupRef|undefined {
  if (!ENTRY_GROUP_SCOPES.includes(source.type)) return undefined;
  const {project, location, entryGroup} = source;
  if (project && location && entryGroup) return {project, location, entryGroup};
  return entryGroupCoordinates(source);
}


// The name of the metadata file a scope of type `scopeType` takes, or
// undefined for a scope that has no entry group.
export function metadataFileName(scopeType: string): string|undefined {
  if (scopeType === Sources.CONTEXT_SET) return CONTEXT_SET_FILE;
  return ENTRY_GROUP_SCOPES.includes(scopeType) ? ENTRY_GROUP_FILE : undefined;
}


// Reads the metadata file of the workspace at `basePath`, whose scope is of
// type `scopeType`. `file` is undefined for a scope with no entry group. The
// error names what is wrong: a metadata file under another scope's name (so
// its values would be ignored), one in a scope with no entry group, a file
// that does not parse, or a key the file does not take. Lengths are checked
// by metadataErrors, at push, so a pull can still refresh an over-long value.
export function loadMetadataFile(basePath: string, scopeType: string):
    {file?: MetadataFile; error?: string} {
  const name = metadataFileName(scopeType);
  const exists = (file: string) => fs.existsSync(path.join(basePath, file));
  const stray = METADATA_FILES.find(other => other !== name && exists(other));
  if (stray) return {error: strayFileError(stray, scopeType, name, exists)};
  if (!name) return {};
  const filePath = path.join(basePath, name);
  const subject = name === CONTEXT_SET_FILE ? 'context set' : 'entry group';
  if (!exists(name)) {
    return {file: {name, path: filePath, subject, metadata: {}}};
  }
  const parsed = parseMetadata(name, fs.readFileSync(filePath, 'utf8'));
  if ('error' in parsed) return {error: parsed.error};
  return {file: {name, path: filePath, subject, metadata: parsed.metadata}};
}


// Removes the metadata files of the workspace at `basePath` when `kcmd init`
// has replaced its scope `priorScope` with another, `scope` (each as
// catalog.yaml holds it): they hold the old entry group's values, which a push
// would otherwise write to the new one. init replaces catalog.yaml the same
// way; a pull sets the file for a new scope backed by an entry group. Nothing
// is removed when there was no prior scope, or it is the same. Returns a note
// for each file removed.
export function removeReplacedMetadataFiles(
    basePath: string, priorScope: unknown, scope: unknown): string[] {
  if (priorScope === undefined || sameScope(priorScope, scope)) return [];
  const named =
      typeof priorScope === 'string' ? priorScope : JSON.stringify(priorScope);
  // A list of scopes is of BigQuery datasets, which have no entry group.
  const type = typeof scope === 'string' ? scope.split('.')[0] : '';
  const refill = metadataFileName(type) ?
      '; kcmd pull sets them for the new scope' :
      '';
  const notes: string[] = [];
  for (const name of METADATA_FILES) {
    const file = path.join(basePath, name);
    if (!fs.existsSync(file)) continue;
    fs.rmSync(file);
    notes.push(
        `Removed ${name}, which held the display name and description of ` +
        `'${named}'${refill}.`);
  }
  return notes;
}


// The error for the metadata file `stray`, which a scope of type `scopeType`
// would ignore: it takes `name`, or none. Renaming `stray` would overwrite a
// `name` that `exists`, so the message then says to merge the two.
function strayFileError(
    stray: string, scopeType: string, name: string|undefined,
    exists: (file: string) => boolean): string {
  const scope = `${/^[aeiou]/i.test(scopeType) ? 'an' : 'a'} '${scopeType}' scope`;
  if (!name) {
    return `${stray}: ${scope} has no entry group, so it takes no display ` +
        `name or description; remove ${stray}.`;
  }
  const fix = exists(name) ?
      `move its values into ${name} and remove ${stray}` :
      `rename ${stray} to ${name}`;
  return `${stray}: ${scope} keeps its display name and description in ${
      name}; ${fix}.`;
}


// The keys the metadata file `name` holds as `text`, or why it is not a
// metadata file.
function parseMetadata(name: string, text: string):
    {metadata: ContextSetMetadata}|{error: string} {
  const document = yaml.parseDocument(text, BASE_YAML_OPTIONS);
  let value: unknown;
  try {
    value = documentValue(text, document);
  } catch (err: any) {
    return {error: `${name}: ${yamlErrorMessage(err, text)}`};
  }
  // An empty file, or one with only comments, holds no keys.
  value ??= {};
  const result = metadataSchema.safeParse(value);
  if (!result.success) {
    return {
      error: `${name}: ${
          describeIssue(result.error.issues[0], value, document, text)}`,
    };
  }
  const metadata: ContextSetMetadata = {};
  for (const key of METADATA_KEYS) {
    const v = result.data[key];
    if (typeof v === 'string') metadata[key] = v;
  }
  return {metadata};
}


// A message for the first problem the schema found in `value`, which the
// YAML `document` of `text` holds.
function describeIssue(
    issue: z.core.$ZodIssue, value: unknown, document: yaml.Document,
    text: string): string {
  const takes = `it takes only ${
      METADATA_KEYS.map(k => `'${k}'`).join(' and ')}`;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return `the file must be a mapping; ${takes}.`;
  }
  if (issue.code === 'unrecognized_keys') {
    const keys = issue.keys.map(k => `'${k}'`).join(', ');
    return `${issue.keys.length > 1 ? 'keys' : 'key'} ${keys} ${
        issue.keys.length > 1 ? 'are' : 'is'} not supported; ${takes}.`;
  }
  const key = String(issue.path[0]);
  const given = (value as Record<string, unknown>)[key];
  // YAML reads an unquoted 2024 or true as a number or a boolean. The hint
  // quotes what the author wrote, since 2.10 reads as the number 2.1.
  const node = document.get(key, true);
  const written = yaml.isScalar(node) && node.range ?
      text.slice(node.range[0], node.range[1]) :
      String(given);
  const quote = typeof given === 'number' || typeof given === 'boolean' ?
      `; write it in quotes, as in ${key}: "${written}"` :
      '';
  return `'${key}' must be text${quote}.`;
}


// The display name and description an entry group has. An empty value is
// left out, as Knowledge Catalog leaves out an unset one.
export function metadataOfEntryGroup(group: dataplex.EntryGroup|undefined):
    ContextSetMetadata {
  const metadata: ContextSetMetadata = {};
  for (const key of METADATA_KEYS) {
    const value = group?.[key];
    if (typeof value === 'string' && value !== '') metadata[key] = value;
  }
  return metadata;
}


// Why the values `file` holds cannot be written to Knowledge Catalog: one
// message per key that is longer than the entry group allows.
export function metadataErrors(file: MetadataFile): string[] {
  const errors: string[] = [];
  for (const key of METADATA_KEYS) {
    const value = file.metadata[key];
    if (value !== undefined && value.length > LIMITS[key]) {
      errors.push(
          `${file.name}: the ${file.subject}'s ${LABELS[key]} is ${
              value.length} characters long; Knowledge Catalog allows at ` +
          `most ${LIMITS[key]}.`);
    }
  }
  return errors;
}


// The keys of `local` whose values differ from `remote`, as an entry group
// patch and its update mask. Undefined when nothing differs. A key `local`
// does not hold is not managed and never differs.
export function metadataUpdate(
    local: ContextSetMetadata, remote: ContextSetMetadata):
    {patch: ContextSetMetadata; updateMask: MetadataKey[]}|undefined {
  const patch: ContextSetMetadata = {};
  const updateMask: MetadataKey[] = [];
  for (const key of METADATA_KEYS) {
    const value = local[key];
    if (value === undefined || value === (remote[key] ?? '')) continue;
    patch[key] = value;
    updateMask.push(key);
  }
  return updateMask.length ? {patch, updateMask} : undefined;
}


// The keys whose values in `file` differ from `metadata`.
function changedKeys(file: MetadataFile, metadata: ContextSetMetadata):
    MetadataKey[] {
  return METADATA_KEYS.filter(k => !sameValue(file.metadata[k], metadata[k]));
}


// Sets the keys of the metadata file `file` to the entry group's values
// `remote`, keeping every comment and the rest of the text as written. A key
// `remote` does not hold is removed, unless the file holds it empty. A file
// that does not exist is created when there is a value to put in it. Returns
// the keys that changed; the file is left untouched when none did.
export function writeMetadataFile(
    file: MetadataFile, remote: ContextSetMetadata): MetadataSyncResult {
  // An empty value the file holds stays while the entry group sets none, so
  // the next push still clears a value set elsewhere in the meantime.
  const metadata: ContextSetMetadata = {...remote};
  for (const key of METADATA_KEYS) {
    if (file.metadata[key] === '' && remote[key] === undefined) {
      metadata[key] = '';
    }
  }
  const changed = changedKeys(file, metadata);
  if (!changed.length) return {changed};
  const original =
      fs.existsSync(file.path) ? fs.readFileSync(file.path, 'utf8') : '';
  // A byte order mark stays outside the text yaml_update edits, which would
  // count it as a column and indent the keys it adds.
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = original.slice(bom.length);
  const values: Record<string, string> = {};
  for (const key of METADATA_KEYS) {
    const value = metadata[key];
    if (value !== undefined) values[key] = value;
  }
  const text = updatedText(body, values);
  // The text must read back as the values it was written for; a file that
  // would not is left as it is.
  const reread = parseMetadata(file.name, text);
  if ('error' in reread ||
      METADATA_KEYS.some(k => reread.metadata[k] !== values[k])) {
    return {
      changed: [],
      error: `${file.name}: could not write the ${file.subject}'s ${
          changed.map(k => LABELS[k]).join(' and ')} so that the file reads ` +
          `back the same; set ${changed.length > 1 ? 'them' : 'it'} by hand.`,
    };
  }
  fs.writeFileSync(file.path, bom + text, 'utf8');
  return {changed};
}


// `text` with its keys set to `values`, in the file's line endings. A file
// that holds no mapping yet (none, only comments, or an empty document such
// as `~`) keeps its comment lines, and gets the keys as yaml_update writes
// them into a mapping: it is seeded with the first key, empty, since
// yaml_update would write an empty document's keys in flow style.
function updatedText(text: string, values: Record<string, string>): string {
  const {document, text: normalized} = parseForUpdate(text);
  if (yaml.isMap(document.contents)) {
    const root = document.toJS() as Record<string, unknown>;
    const links = linkNodes(root, document.contents);
    // Each key is set in place, so a key the file holds keeps its position.
    for (const key of METADATA_KEYS) {
      if (values[key] === undefined) {
        delete root[key];
      } else {
        root[key] = values[key];
      }
    }
    // With no key left, the file keeps only its comment lines, rather than
    // an empty `{}` mapping.
    if (!Object.keys(root).length) return commentLines(text);
    return updateText(normalized, document, root, links);
  }
  // A file with no mapping holds no keys, so `values` holds the ones that
  // changed: at least one.
  const first = Object.keys(values)[0];
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return updatedText(`${commentLines(text)}${first}:${eol}`, values);
}


// The comment and blank lines of `text`, each ending in a line break.
function commentLines(text: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return text.split(/\r?\n/)
      .filter((line, i, all) => /^\s*(#|$)/.test(line) &&
                  !(i === all.length - 1 && line === ''))
      .map(line => line + eol)
      .join('');
}


// Whether two values of a key mean the same: an empty value and an unset one
// do, since Knowledge Catalog keeps no difference between them.
function sameValue(a: string|undefined, b: string|undefined): boolean {
  return (a ?? '') === (b ?? '');
}


// What a pull or push of the keys did.
export interface MetadataSyncResult {
  // The keys that changed (or, on a dry run, would change).
  changed: MetadataKey[];
  error?: string;
}


// Reads the entry group `ref` names and sets the keys of the metadata file
// `file` from it. On a dry run the file is not written, and `changed` lists
// the keys a pull would change.
export async function pullContextSetMetadata(
    catalog: dataplex.CatalogClient, ref: EntryGroupRef, file: MetadataFile,
    options: {dryRun?: boolean} = {}): Promise<MetadataSyncResult> {
  const res =
      await catalog.getEntryGroup(ref.project, ref.location, ref.entryGroup);
  if (res.status !== 200) {
    return {
      changed: [],
      error: `reading ${file.subject} '${nameOf(ref)}': ${failure(res)}`,
    };
  }
  const remote = metadataOfEntryGroup(res.result);
  if (options.dryRun) return {changed: changedKeys(file, remote)};
  return writeMetadataFile(file, remote);
}


// Writes the keys the metadata file `file` holds to the entry group `ref`
// names, when they differ from it, and waits for the update to finish. Under
// `validateOnly` nothing is written, and `changed` lists the keys a push
// would change.
export async function pushContextSetMetadata(
    catalog: dataplex.CatalogClient, ref: EntryGroupRef, file: MetadataFile,
    options: {validateOnly?: boolean} = {}): Promise<MetadataSyncResult> {
  const local = file.metadata;
  if (!METADATA_KEYS.some(k => local[k] !== undefined)) return {changed: []};
  const res =
      await catalog.getEntryGroup(ref.project, ref.location, ref.entryGroup);
  if (res.status !== 200) {
    return {
      changed: [],
      error: `reading ${file.subject} '${nameOf(ref)}': ${failure(res)}`,
    };
  }
  const update = metadataUpdate(local, metadataOfEntryGroup(res.result));
  if (!update) return {changed: []};
  if (options.validateOnly) return {changed: update.updateMask};
  const patched = await catalog.updateEntryGroup(
      ref.project, ref.location, ref.entryGroup, update.patch,
      update.updateMask);
  const updating = `updating ${file.subject} '${nameOf(ref)}'`;
  if (patched.status !== 200) {
    return {changed: [], error: `${updating}: ${failure(patched)}`};
  }
  const opError = await catalog.awaitOperation(patched.result, updating);
  if (opError) return {changed: [], error: opError};
  return {changed: update.updateMask};
}


// A sync's line to print, if any, or its error.
export interface MetadataReport {
  report?: string;
  error?: string;
}


// Sets the metadata file `file` from the entry group `ref` names, as `kcmd
// pull` does, and says what changed (or, on a dry run, would change).
export async function pullWorkspaceMetadata(
    catalog: dataplex.CatalogClient, ref: EntryGroupRef, file: MetadataFile,
    options: {dryRun?: boolean} = {}): Promise<MetadataReport> {
  const {changed, error} =
      await pullContextSetMetadata(catalog, ref, file, options);
  if (error) return {error};
  if (!changed.length) return {};
  return {
    report: `${options.dryRun ? 'Would update' : 'Updated'} ${
        describeChanged(file, changed)} in ${file.name}.`,
  };
}


// Writes the metadata file `file` to the entry group `ref` names, as `kcmd
// push` does, and says what changed (or, under `validateOnly`, would change).
export async function pushWorkspaceMetadata(
    catalog: dataplex.CatalogClient, ref: EntryGroupRef, file: MetadataFile,
    options: {validateOnly?: boolean} = {}): Promise<MetadataReport> {
  const {changed, error} =
      await pushContextSetMetadata(catalog, ref, file, options);
  if (error) return {error};
  if (!changed.length) return {};
  return {
    report: `${options.validateOnly ? 'Would update' : 'Updated'} ${
        describeChanged(file, changed)}.`,
  };
}


// A one-line report of `changed`, such as "the entry group's display name and
// description".
export function describeChanged(
    file: MetadataFile, changed: MetadataKey[]): string {
  return `the ${file.subject}'s ${changed.map(k => LABELS[k]).join(' and ')}`;
}


function nameOf(ref: EntryGroupRef): string {
  return `${ref.project}.${ref.location}.${ref.entryGroup}`;
}


function failure(res: api.ApiResult<unknown>): string {
  return res.message || `HTTP ${res.status}`;
}
