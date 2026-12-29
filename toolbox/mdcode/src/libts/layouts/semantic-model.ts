// Implements the SemanticModel layout.
//
// The whole model definition is a single Apache Ossie document per model,
// located at `catalog/EntryGroups/<entryGroupId>/<model>.yaml`, with its
// profile files beside it. Each Knowledge Catalog entry of the model may have
// an overview sidecar at its entry id under the same directory:
// `<model>.overview.md` for the model and, for example,
// `<model>/entities/<entity>.overview.md` for an entity.
//

import * as glob from 'glob';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {CatalogLayout} from '../layout';
import * as md from '../metadata';
import {isOssie03Version} from '../semantic/ir';
import {keepsBlockProfiles, listed, ModelDocument, modelDocumentVersion} from '../semantic/loader';
import {nameProblem, overlongFileNameError} from '../semantic/names';
import {PROFILE_FILE_KEYS} from '../semantic/resolve_profiles';
import {documentValue, yamlErrorMessage} from '../semantic/yaml_options';

import {frontmatterText, joinFrontmatter, splitFrontmatter} from './documents';

// Sidecar suffixes that are NOT model documents.
const SIDECAR_SUFFIXES = ['.aspects.yaml', '.overview.yaml'];

// A binding-profile file sits beside its model as `<model>.profile.<name>.yaml`.
// `<model>.profile.yaml`, with no name, is not a model either.
const PROFILE_FILE = /^(.+)\.profile\.([^.]+)\.yaml$/;
// Any file shaped like a profile file, including a nameless one and one whose
// profile name has a dot, which is never a model either.
const ANY_PROFILE_FILE = /\.profile\.(.*\.)?yaml$/;

/** Returns true when `fileName` is a profile or metadata sidecar file, not a model file. */
export function isNonModelYamlFile(
    fileName: string,
    {ignoreCaseAndAltExt = false}: {ignoreCaseAndAltExt?: boolean} = {}):
    boolean {
  const normalized = ignoreCaseAndAltExt ?
      fileName.toLowerCase().replace(/\.(?:yml|json)$/, '.yaml') :
      fileName;
  return SIDECAR_SUFFIXES.some(s => normalized.endsWith(s)) ||
      ANY_PROFILE_FILE.test(normalized);
}

// The model and profile a `<model>.profile.<name>.yaml` file name names, or
// undefined when `fileName` is not one.
export function profileFileName(fileName: string):
    {model: string; profile: string}|undefined {
  const m = fileName.match(PROFILE_FILE);
  return m ? {model: m[1], profile: m[2]} : undefined;
}

// The files and directories a layout reads, and how it reads them.
export interface LayoutFiles {
  // Whether a file or directory is at `p`, as fs.existsSync says.
  exists(p: string): boolean;
  // The names in the directory `dir`, as fs.readdirSync gives them.
  list(dir: string): string[];
  // What is at `p`, following links, as fs.statSync says. Undefined when
  // nothing is there and `throwIfNoEntry` is false.
  stat(p: string, throwIfNoEntry?: boolean):
      {isFile(): boolean; isDirectory(): boolean}|undefined;
  // The bytes of the file at `p`, as fs.readFileSync gives them.
  read(p: string): Buffer;
  // Each file under the directory `dir` that one of the glob `patterns`
  // matches, as a POSIX path relative to `dir`.
  glob(dir: string, patterns: string[]): string[];
}

// Reads the files on disk.
export const diskFiles: LayoutFiles = {
  exists: p => fs.existsSync(p),
  list: dir => fs.readdirSync(dir),
  stat: (p, throwIfNoEntry = true) => fs.statSync(p, {throwIfNoEntry}),
  read: p => fs.readFileSync(p),
  glob: (dir, patterns) =>
      glob.globSync(patterns, {cwd: dir, nodir: true, posix: true}),
};

// A written file, and a directory that holds one, as filesAfter shows them.
// glob reads only these two members of an entry it lists or stats.
const WRITTEN_FILE = {isFile: () => true, isDirectory: () => false};
const WRITTEN_DIR = {isFile: () => false, isDirectory: () => true};

// Whether `p`, or a directory above it, is one of `paths`, each resolved.
export function atOrBelow(paths: Set<string>, p: string): boolean {
  for (let q = path.resolve(p);; q = path.dirname(q)) {
    if (paths.has(q)) return true;
    if (path.dirname(q) === q) return false;
  }
}

// Where `p` is on disk: the real path of the nearest directory above it that
// exists, joined with the rest of `p`. A link at `p` itself is not followed,
// so it is a location of its own.
export function realLocation(p: string): string {
  const full = path.resolve(p);
  let dir = path.dirname(full);
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) {
    dir = path.dirname(dir);
  }
  return path.join(fs.realpathSync(dir), path.relative(dir, full));
}

// Reads the files on disk as they are once each path in `written` holds its
// text and each path in `deleted`, with everything below it, is gone, and
// writes nothing. Every other file reads as on disk, with the same errors. A
// directory that holds a written file exists. Paths are compared once
// resolved.
export function filesAfter(
    written: Map<string, string>, deleted: string[]): LayoutFiles {
  const texts =
      new Map([...written].map(([p, text]) => [path.resolve(p), text]));
  const gone = new Set(deleted.map(p => path.resolve(p)));
  // Whether `p` is deleted or lies below a deleted path, as a file in a
  // linked directory that pull deletes as the link does.
  const isGone = (p: string) => atOrBelow(gone, p);
  // Each entry of the directory `dir` that is a written file or holds one,
  // by name, and whether it is the file.
  const writtenIn = (dir: string) => {
    const names = new Map<string, boolean>();
    for (const p of texts.keys()) {
      const relative = path.relative(path.resolve(dir), p);
      const [name, ...rest] = relative.split(path.sep);
      if (!name || name === '..' || path.isAbsolute(relative)) continue;
      names.set(name, !rest.length);
    }
    return names;
  };
  // What is at `p` once the files are written: a written file, a directory
  // that is not on disk and holds one, null for a deleted file, or undefined
  // when the disk tells.
  const after = (p: string) => {
    const resolved = path.resolve(p);
    if (texts.has(resolved)) return WRITTEN_FILE;
    if (isGone(resolved)) return null;
    return writtenIn(p).size && !fs.existsSync(p) ? WRITTEN_DIR : undefined;
  };
  const missing = (p: string, syscall: string) => Object.assign(
      new Error(`ENOENT: no such file or directory, ${syscall} '${p}'`),
      {code: 'ENOENT', syscall, path: p});
  // The entries of the directory `dir`: those on disk but the deleted ones,
  // then each written file, or directory that holds one, not on disk.
  const entries = (dir: string): fs.Dirent[] => {
    if (isGone(dir)) throw missing(dir, 'scandir');
    const added = writtenIn(dir);
    let onDisk: fs.Dirent[] = [];
    try {
      onDisk = fs.readdirSync(dir, {withFileTypes: true});
    } catch (err) {
      if (!added.size) throw err;
    }
    const kept = onDisk.filter(e => !gone.has(path.resolve(dir, e.name)));
    for (const [name, isFile] of added) {
      if (kept.some(e => e.name === name)) continue;
      const entry = {name, ...isFile ? WRITTEN_FILE : WRITTEN_DIR};
      kept.push(entry as unknown as fs.Dirent);
    }
    return kept;
  };
  return {
    exists: p => {
      const at = after(p);
      return at === undefined ? fs.existsSync(p) : at !== null;
    },
    list: dir => entries(dir).map(e => e.name),
    stat: (p, throwIfNoEntry = true) => {
      const at = after(p);
      if (at === undefined) return fs.statSync(p, {throwIfNoEntry});
      if (at === null && throwIfNoEntry) throw missing(p, 'stat');
      return at ?? undefined;
    },
    read: p => {
      const text = texts.get(path.resolve(p));
      if (text !== undefined) return Buffer.from(text);
      if (isGone(p)) throw missing(p, 'open');
      return fs.readFileSync(p);
    },
    // glob lists each directory through `entries`, and stats the directory
    // it starts in.
    glob: (dir, patterns) => glob.globSync(patterns, {
      cwd: dir,
      nodir: true,
      posix: true,
      fs: {
        readdirSync: entries,
        lstatSync: (p: string) => {
          const at = after(p);
          if (at === undefined) return fs.lstatSync(p);
          if (at === null) throw missing(p, 'lstat');
          return at as unknown as fs.Stats;
        },
      },
    }),
  };
}

// The file at `localPath`, with `name` as its profile name when that is a
// valid profile name.
function named(localPath: string, name: string):
    {path: string; profileName?: string} {
  return nameProblem('profile', name) ? {path: localPath} :
                                        {path: localPath, profileName: name};
}

// Whether nothing at `localPath` is a directory, so that pull may delete it
// as a file. A link to a directory is a link.
function notDirectory(localPath: string): boolean {
  return !fs.lstatSync(localPath, {throwIfNoEntry: false})?.isDirectory();
}

// Each `<model>.profile.<name>.yaml` in `dir`, by profile name, read with
// `files`.
export function profileFilesBeside(
    dir: string, model: string,
    files = diskFiles): {name: string; path: string}[] {
  if (!files.exists(dir)) return [];
  const out: {name: string; path: string}[] = [];
  for (const f of files.list(dir)) {
    const named = profileFileName(f);
    if (named?.model === model) {
      out.push({name: named.profile, path: path.join(dir, f)});
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// Each `<model>.profile.*.yaml` in `dir`, whatever its profile name: the
// nameless file first, then those whose profile name is empty or has a dot, by
// file name, then the rest by profile name. Reads with `files`.
export function profileFileNamesBeside(
    dir: string, model: string, files = diskFiles): string[] {
  if (!files.exists(dir)) return [];
  const named =
      profileFilesBeside(dir, model, files).map(p => path.basename(p.path));
  const nameless = `${model}.profile.yaml`;
  const others = files.list(dir).filter(
      f => f.startsWith(`${model}.profile.`) && f.endsWith('.yaml') &&
          f !== nameless && !named.includes(f));
  return [
    ...(files.exists(path.join(dir, nameless)) ? [nameless] : []),
    ...others.sort(),
    ...named,
  ];
}

// The suffix of an entry's overview sidecar.
const OVERVIEW_SIDECAR = '.overview.md';

// The overview fields an entry's sidecar holds: `contentType` and `links` in
// its frontmatter, and `content` in its body.
export interface OverviewSidecar {
  content?: string;
  contentType?: string;
  links?: Array<{url: string; title?: string}>;
}

// The profile name reserved for the inline bindings in the model file.
const DEFAULT_PROFILE_NAME = 'default';

// Push's error for the profile file `file` beside `modelFile`, a vanilla model
// file of version `version`. A vanilla model keeps its profiles in its GOOGLE
// block.
export function vanillaSiblingError(
    file: string, modelFile: string, version: string): string {
  return `Profile file '${file}' sits beside '${modelFile}', which is a ` +
      `${version} document; sibling profile files are Google-flavor only, ` +
      `and a ${version} model keeps its profiles in its GOOGLE block.`;
}

// The profile files in the older `<model>.profiles/` directory in `dir`, each
// named by its file basename. The directory is looked up by its name as `dir`
// lists it, so that on a case-insensitive file system, as on macOS and
// Windows, two model names that differ only in case do not share it. Reads
// with `files`.
export function legacyProfileFiles(
    dir: string, model: string,
    files = diskFiles): {name: string; path: string}[] {
  const sub = `${model}.profiles`;
  if (!files.exists(dir) || !files.list(dir).includes(sub)) return [];
  const legacy = path.join(dir, sub);
  if (!files.stat(legacy, false)?.isDirectory()) return [];
  const out: {name: string; path: string}[] = [];
  for (const entry of files.list(legacy)) {
    if (!entry.endsWith('.yaml')) continue;
    if (SIDECAR_SUFFIXES.some(s => entry.endsWith(s))) continue;
    out.push(
        {name: path.basename(entry, '.yaml'), path: path.join(legacy, entry)});
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// Maximum UTF-8 byte length of a single filename component on POSIX and APFS
// filesystems (and a safe conservative bound for NTFS's 255 UTF-16 code units).
const MAX_FILENAME_BYTES = 255;
const MODEL_FILE_EXT = /\.(?:ya?ml|json)$/i;

/**
 * Returns true when `fileName` is a valid model document filename (not a
 * dot-file or sidecar): `<stem>.yaml` normally, or `.yaml`/`.yml`/`.json`
 * (case-insensitive) when `allowAltExt` is true.
 */
export function isModelInputFileName(
    fileName: string, allowAltExt = false): boolean {
  if (fileName.startsWith('.')) return false;
  const validExt =
      allowAltExt ? MODEL_FILE_EXT.test(fileName) : fileName.endsWith('.yaml');
  return validExt &&
      !isNonModelYamlFile(fileName, {ignoreCaseAndAltExt: allowAltExt});
}

// Reads the `version` and declared model `name` from a model document's text,
// each undefined when absent or unreadable due to a YAML error.
function parseModelHeader(text: string): {version?: string; name?: string} {
  let doc: any;
  try {
    doc = documentValue(text);
  } catch {
    // A YAML error; the name stays undefined.
  }
  let version: string|undefined;
  try {
    version = modelDocumentVersion(text);
  } catch {
    // Treat an unreadable version as unknown flavor.
  }
  const name = version !== undefined && isOssie03Version(version) ?
      doc?.name :
      undefined;
  return {
    version,
    name: typeof name === 'string' ? name : undefined,
  };
}

/** Context used to tailor legacy `<model>.profiles/` advice to files on disk. */
export interface LegacyProfileDirContext {
  /** Directory holding `<model>.profiles/` and any sibling model or profile files. */
  dir: string;
  /** Filesystem adapter. Defaults to `diskFiles`. */
  files?: LayoutFiles;
  /** Model document text when already read in memory. */
  modelText?: string;
  /** Basename of the model document when already known (for example `retail.yml`). */
  modelFile?: string;
  /** Also read `<model>.yml` or `<model>.json` when `<model>.yaml` is absent. */
  allowAltExt?: boolean;
}

// Looks up `<model>.yaml` in `dir` (or an alternate model input extension
// when `allowAltExt` is true), ignoring sidecars, dot-files, and non-regular
// entries. Returns whether a matching model file exists, its basename, and,
// when readable, its text.
function findModelInDir(
    dir: string, model: string, files: LayoutFiles,
    allowAltExt = false): {found: boolean; fileName?: string; text?: string} {
  if (!files.exists(dir)) return {found: false};
  const entries = files.list(dir);
  const exact = `${model}.yaml`;
  const candidates = [
    ...(entries.includes(exact) && isModelInputFileName(exact, allowAltExt) ?
            [exact] :
            []),
    ...(allowAltExt ?
            entries
                .filter(
                    f => f !== exact && isModelInputFileName(f, true) &&
                        f.replace(MODEL_FILE_EXT, '') === model)
                .sort() :
            []),
  ];
  let foundFile: string|undefined;
  for (const file of candidates) {
    const full = path.join(dir, file);
    if (!files.stat(full, false)?.isFile()) continue;
    foundFile ??= file;
    try {
      return {
        found: true,
        fileName: file,
        text: files.read(full).toString('utf8'),
      };
    } catch {
      // Unreadable model file: record its presence, treat flavor as unknown.
    }
  }
  return foundFile ? {found: true, fileName: foundFile} : {found: false};
}

// Push's error for the older `<model>.profiles/` directory. When `ctx` is
// provided, checks whether a matching model file exists, whether its flavor,
// invalid model name, or declared-name mismatch forbids
// `<model>.profile.<name>.yaml` siblings, and whether renaming files would
// overwrite or collide (including by case) with existing files or sibling
// legacy files, hit a non-regular entry, exceed 255 UTF-8 bytes, or use an
// invalid or reserved profile name.
export function legacyProfileDirError(
    model: string, ctx?: LegacyProfileDirContext): string {
  const defaultMessage =
      `Legacy profile directory '${model}.profiles/' is no longer ` +
      `supported; rename profile files to '${model}.profile.<name>.yaml' ` +
      `beside '${model}.yaml'.`;
  if (!ctx) return defaultMessage;
  const files = ctx.files ?? diskFiles;
  const allowAltExt = !!ctx.allowAltExt;
  const modelIsValidName = isModelInputFileName(`${model}.yaml`, allowAltExt);
  const modelInfo = !modelIsValidName ?
      {found: false} :
      ctx.modelText !== undefined ?
      {
        found: true,
        fileName: ctx.modelFile ?? `${model}.yaml`,
        text: ctx.modelText,
      } :
      findModelInDir(ctx.dir, model, files, allowAltExt);
  if (!modelInfo.found) {
    return `Legacy profile directory '${model}.profiles/' is no longer ` +
        `supported; there is no model file '${model}.yaml' beside it. ` +
        `Remove '${model}.profiles/'.`;
  }
  const modelFile = modelInfo.fileName ?? `${model}.yaml`;
  const header =
      modelInfo.text !== undefined ? parseModelHeader(modelInfo.text) : {};
  if (keepsBlockProfiles(header.version)) {
    return `Legacy profile directory '${model}.profiles/' is no longer ` +
        `supported; move its profiles into the model's GOOGLE block and ` +
        `remove '${model}.profiles/'.`;
  }
  const legacy = legacyProfileFiles(ctx.dir, model, files);
  const existingByLower = new Map<string, string[]>();
  if (files.exists(ctx.dir)) {
    for (const entry of files.list(ctx.dir).sort()) {
      const key = entry.toLowerCase();
      const bucket = existingByLower.get(key) ?? [];
      bucket.push(entry);
      existingByLower.set(key, bucket);
    }
  }
  const existingCollisionSet = new Set<string>();
  const legacyByLower = new Map<string, string[]>();
  const nonFiles: string[] = [];
  const overlong: string[] = [];
  const reserved: string[] = [];
  const invalidNames: string[] = [];
  const unsafe = new Set<string>();
  for (const item of legacy) {
    const base = path.basename(item.path);
    const target = `${model}.profile.${item.name}.yaml`;
    let ok = true;
    if (!files.stat(item.path, false)?.isFile()) {
      nonFiles.push(base);
      ok = false;
    }
    for (const hit of existingByLower.get(target.toLowerCase()) ?? []) {
      existingCollisionSet.add(hit);
      ok = false;
    }
    const lowerName = item.name.toLowerCase();
    const group = legacyByLower.get(lowerName) ?? [];
    group.push(base);
    legacyByLower.set(lowerName, group);
    if (Buffer.byteLength(target, 'utf8') > MAX_FILENAME_BYTES) {
      overlong.push(base);
      ok = false;
    }
    if (lowerName === DEFAULT_PROFILE_NAME) {
      reserved.push(base);
      ok = false;
    } else if (nameProblem('profile', item.name) !== undefined) {
      invalidNames.push(base);
      ok = false;
    }
    if (!ok) unsafe.add(base);
  }
  for (const group of legacyByLower.values()) {
    if (group.length > 1) {
      for (const base of group) unsafe.add(base);
    }
  }
  const declared = header.name;
  const nameMismatch = declared !== undefined && declared !== model;
  const invalidDeclared =
      declared !== undefined && nameProblem('model', declared) !== undefined;
  const invalidStem =
      declared === undefined && nameProblem('model', model) !== undefined;
  const hasSafe = !nameMismatch && !invalidDeclared && !invalidStem &&
      legacy.some(item => !unsafe.has(path.basename(item.path)));
  const existingCollisions = [...existingCollisionSet].sort();
  const legacyDuplicateGroups = [...legacyByLower.values()]
      .filter(g => g.length > 1)
      .map(g => g.sort());
  const reasons: string[] = [];
  if (invalidDeclared) {
    reasons.push(
        `'${modelFile}' declares invalid model name '${declared}', ` +
        `so sibling profile files cannot be named after it.`);
  } else if (invalidStem) {
    reasons.push(
        `'${modelFile}' does not have a valid model name '${model}', ` +
        `so sibling profile files cannot be named after it.`);
  } else if (nameMismatch) {
    reasons.push(
        `'${modelFile}' declares model '${declared}'; sibling profile ` +
        `files must share the model file's stem and declared name, so ` +
        `align '${modelFile}' and its 'name:' before creating sibling ` +
        `profile files.`);
  }
  if (nonFiles.length) {
    reasons.push(
        `${listed(nonFiles.map(f => `'${f}'`))} in '${model}.profiles/' ${
            nonFiles.length === 1 ? 'is not a regular file' :
                                    'are not regular files'}.`);
  }
  if (existingCollisions.length) {
    reasons.push(
        `Renaming to '${model}.profile.<name>.yaml' would collide with ` +
        `existing ${listed(existingCollisions.map(f => `'${f}'`))}; ` +
        `resolve the conflict rather than overwriting.`);
  }
  if (legacyDuplicateGroups.length) {
    const groups = legacyDuplicateGroups
                       .map(g => listed(g.map(f => `'${f}'`)))
                       .join('; ');
    reasons.push(
        `${groups} in '${model}.profiles/' differ only in case; ` +
        `profile names are unique ignoring case.`);
  }
  if (overlong.length) {
    reasons.push(
        `Renaming ${listed(overlong.map(f => `'${f}'`))} to a sibling ` +
        `profile file exceeds the ${MAX_FILENAME_BYTES}-byte filename limit; ` +
        `shorten the model or profile name to stay within ` +
        `${MAX_FILENAME_BYTES} bytes.`);
  }
  if (reserved.length) {
    reasons.push(
        `${listed(reserved.map(f => `'${f}'`))} ${
            reserved.length === 1 ? 'uses' : 'use'} the reserved profile ` +
        `name '${DEFAULT_PROFILE_NAME}' for inline bindings in ` +
        `'${modelFile}'.`);
  }
  if (invalidNames.length) {
    reasons.push(
        `${listed(invalidNames.map(f => `'${f}'`))} ${
            invalidNames.length === 1 ?
                'does not have a valid profile name' :
                'do not have valid profile names'}; a profile name is a ` +
        `letter followed by letters, digits, underscores, or hyphens.`);
  }
  if (reasons.length) {
    const tail = hasSafe ?
        `Rename any other profile files to '${model}.profile.<name>.yaml' ` +
            `beside '${modelFile}' and remove '${model}.profiles/'.` :
        `Remove '${model}.profiles/'.`;
    return `Legacy profile directory '${model}.profiles/' is no longer ` +
        `supported. ${reasons.join(' ')} ${tail}`;
  }
  return `Legacy profile directory '${model}.profiles/' is no longer ` +
      `supported; rename profile files to '${model}.profile.<name>.yaml' ` +
      `beside '${modelFile}'.`;
}

/** Returns push's error for a profile file with no `<model>.yaml` beside it. */
export function orphanProfileError(file: string): string {
  const base = path.basename(file);
  const model = base.slice(0, base.indexOf('.profile.'));
  return `Profile file '${base}' has no '${model}.yaml' beside it.`;
}

/** Returns push's error for a profile file whose model file differs from its declared model name. */
export function profileModelMismatchError({
  profileFile,
  modelFile,
  declaredName,
}: {profileFile: string; modelFile: string; declaredName: string}): string {
  return `Profile file '${profileFile}' is named after '${modelFile}', which ` +
      `declares model '${declaredName}'; a profile file is named after its ` +
      `model, so name the model file and its profile files after ` +
      `'${declaredName}'.`;
}

/** Lists sorted paths of profile files in `dir` with no `<prefix>.yaml` beside them. */
export function orphanProfilePathsIn(
    dir: string, files: LayoutFiles = diskFiles): string[] {
  if (!files.exists(dir)) return [];
  const entries = files.list(dir);
  const names = new Set(entries);
  return entries
      .filter(f => {
        if (f.startsWith('.') || !ANY_PROFILE_FILE.test(f)) return false;
        const prefix = f.slice(0, f.indexOf('.profile.'));
        const modelFile = `${prefix}.yaml`;
        const modelPath = path.join(dir, modelFile);
        return !names.has(modelFile) ||
            SIDECAR_SUFFIXES.some(s => modelFile.endsWith(s)) ||
            !files.exists(modelPath) ||
            !files.stat(modelPath, false)?.isFile();
      })
      .sort()
      .map(f => path.join(dir, f));
}

/** Lists sorted paths of non-empty legacy `<model>.profiles/` directories in `dir`. */
export function legacyProfileDirsIn(
    dir: string, files: LayoutFiles = diskFiles): string[] {
  if (!files.exists(dir)) return [];
  return files.list(dir)
      .filter(
          f => !f.startsWith('.') && f.endsWith('.profiles') &&
              files.stat(path.join(dir, f), false)?.isDirectory() &&
              legacyProfileFiles(dir, f.slice(0, -'.profiles'.length), files)
                      .length > 0)
      .sort()
      .map(f => path.join(dir, f));
}

export class SemanticModelLayout implements CatalogLayout {
  private readonly _catalogPath: string;
  private readonly _entryGroup?: string;
  // What the layout reads its files with.
  readonly files: LayoutFiles;

  // Maps a model handle (the document's file basename) to its path, under the
  // catalog path as given.
  private readonly _index = new Map<string, string>();

  constructor(catalogPath: string, entryGroup?: string, files = diskFiles) {
    this._catalogPath = catalogPath;
    this._entryGroup = entryGroup;
    this.files = files;
  }

  async init(): Promise<void> {
    this._index.clear();

    if (!this.files.exists(this._catalogPath)) {
      return;
    }

    // A model document is a top-level `<model>.yaml` under the configured
    // EntryGroup dir, excluding the `.aspects.yaml` / `.overview.yaml`
    // sidecars. Scoping to the manifest's entryGroup keeps unrelated group
    // directories out of the deploy set and avoids the basename collision that
    // a cross-group `EntryGroups/*/*.yaml` glob would produce (same file name
    // in two groups). Fall back to all groups only when no scope was provided.
    const pattern = this._entryGroup ?
        `EntryGroups/${this._entryGroup}/*.yaml` :
        'EntryGroups/*/*.yaml';
    const matches = this.files.glob(this._catalogPath, [pattern])
                        .map(f => path.join(this._catalogPath, f));

    // glob returns files in directory order, which differs between
    // filesystems. Sorted, push and `kcmd profiles` visit models in the same
    // order everywhere.
    for (const localPath of matches.sort()) {
      const base = path.basename(localPath);
      if (isNonModelYamlFile(base)) continue;

      const name = path.basename(localPath, '.yaml');
      this._index.set(name, localPath);
    }
  }

  // Consistent with listEntries(): this push-only layout exposes no per-entry
  // Knowledge Catalog files, so no entry "exists" at the KC layer. Answering
  // from _index (which holds model-document handles) would report an entry that
  // listEntries() won't return and that loadEntry()/saveEntry() reject. The
  // model documents are surfaced via modelDocuments(), not as entries.
  entryExists(_name: string): boolean {
    return false;
  }

  // This is a push-only layout: it exposes no per-entry Knowledge Catalog
  // files, so it lists no entries. Returning model handles here would make
  // callers that pair listEntries() with loadEntry() -- e.g. the MCP server --
  // list a model and then throw on read. modelDocuments() is the sole accessor
  // for the authored model documents.
  listEntries(): string[] {
    return [];
  }

  // Reads the raw Ossie document text for each discovered model, with the
  // path of its model file. The loader parses the text to the semantic IR, and
  // its errors name the file by that path.
  modelDocuments(): ModelDocument[] {
    const docs: ModelDocument[] = [];
    for (const [name, localPath] of this._index) {
      docs.push({
        name,
        text: this.files.read(localPath).toString('utf8'),
        path: localPath,
      });
    }
    return docs;
  }

  // Every local profile file of a model, for pull to find the ones the
  // catalog did not return: each sibling file whose name is a valid profile
  // name, then the older `<model>.profiles/` directory as _legacyLocalFiles
  // lists it. Each file has its profile name when that name is valid. It
  // applies no flavor check. A sibling file with an invalid profile name, and
  // a directory, are left out; push rejects them, naming them.
  localProfileFiles(model: string): {path: string; profileName?: string}[] {
    return [
      ...this._siblingProfilePaths(model)
          .filter(p => !nameProblem('profile', p.name))
          .map(p => ({path: p.path, profileName: p.name})),
      ...this._legacyLocalFiles(model),
    ].filter(f => notDirectory(f.path));
  }

  // Every file on disk that holds the model with this handle, for pull to
  // name and delete when the catalog no longer holds the model: the model
  // file the layout read, then each `<model>.profile.*.yaml` the entry group
  // directory lists, by file name, a link to no file included, then the older
  // `<model>.profiles/` directory as _legacyLocalFiles lists it. Each profile
  // file has its profile name when that name is valid. A directory is left
  // out; push rejects it, naming it. Each file is in the entry group
  // directory, or in a `<model>.profiles` directory there that is no link, so
  // no link puts it outside the entry group directory.
  modelFiles(model: string): {path: string; profileName?: string}[] {
    const dir = this._groupDir();
    const prefix = `${model}.profile.`;
    const siblings = this.files.exists(dir) ? this.files.list(dir) : [];
    return [
      {path: this.modelFile(model)},
      ...siblings.filter(f => f.startsWith(prefix) && f.endsWith('.yaml'))
          .sort()
          .map(f => named(
              path.join(dir, f), f.slice(prefix.length, -'.yaml'.length))),
      ...this._legacyLocalFiles(model),
    ].filter(f => notDirectory(f.path));
  }

  // Every profile file of a model on disk, whatever its profile name: each
  // `<model>.profile.*.yaml` in the entry group, as profileFileNamesBeside
  // lists them, then each file in the older `<model>.profiles/` directory.
  profileFilePaths(model: string): string[] {
    if (!this._entryGroup) return [];
    const dir = this._groupDir();
    return [
      ...profileFileNamesBeside(dir, model, this.files)
          .map(f => path.join(dir, f)),
      ...this._legacyProfilePaths(model).map(p => p.path),
    ];
  }

  // The overview sidecar of each entry, by entry id, read from `paths`, which
  // default to every sidecar on disk. Throws naming a sidecar
  // parseOverviewSidecar rejects.
  overviewSidecars(paths = this.overviewSidecarPaths()):
      Map<string, OverviewSidecar> {
    return new Map(paths.map(
        ({entryId, path: p}) => [
          entryId,
          parseOverviewSidecar(
              this.files.read(p).toString('utf8'),
              path.relative(this._groupDir(), p)),
        ]));
  }

  // Each overview sidecar on disk at a model, entity, metric, entity-scoped
  // metric or relationship path, with the entry id its path names, in path
  // order.
  overviewSidecarPaths(): {entryId: string; path: string}[] {
    if (!this._entryGroup) return [];
    const dir = this._groupDir();
    const files = this.files.glob(dir, [
      `*${OVERVIEW_SIDECAR}`,
      `*/{entities,metrics,relationships}/*${OVERVIEW_SIDECAR}`,
      `*/entities/*/metrics/*${OVERVIEW_SIDECAR}`,
    ]);
    return files.sort().map(f => ({
                             entryId: f.slice(0, -OVERVIEW_SIDECAR.length),
                             path: path.join(dir, f),
                           }));
  }

  // The text and path of each profile file beside a model, by profile name.
  // Sibling files are checked first, and the first problem found with any of
  // them throws, naming the file:
  //   - a `<model>.profile.yaml` names no profile;
  //   - the file's `name:` must equal its filename suffix, because `pull`
  //     writes a profile back to the file its name implies;
  //   - `default` names the model's inline bindings, so no profile may use it;
  //   - a vanilla model keeps its profiles in its GOOGLE block, so it must
  //     have no sibling profile files;
  //   - the files are named after the model, so the model file must declare
  //     that name, which `pull` uses to name both.
  profileDocuments(model: string):
      {name: string; text: string; path: string}[] {
    const nameless = this._entryGroup ?
        path.join(this._groupDir(), `${model}.profile.yaml`) :
        undefined;
    if (nameless && this.files.exists(nameless)) {
      throw new Error(profileNameError(path.basename(nameless), '')!);
    }
    const prefix = `${model}.profile.`;
    const badName = this._entryGroup && this.files.exists(this._groupDir()) ?
        this.files.list(this._groupDir()).find(f => {
          if (!f.startsWith(prefix) || !f.endsWith('.yaml')) return false;
          const n = f.slice(prefix.length, -'.yaml'.length);
          return f !== `${model}.profile.yaml` &&
              nameProblem('profile', n) !== undefined;
        }) :
        undefined;
    if (badName) {
      throw new Error(profileNameError(
          badName, badName.slice(prefix.length, -'.yaml'.length))!);
    }
    const siblings = this._siblingProfilePaths(model);
    if (!siblings.length) return [];
    const modelFile = `${model}.yaml`;
    const header = this._modelHeader(model);
    // The model file's version when its model keeps its profiles in its
    // GOOGLE blocks.
    const vanilla =
        keepsBlockProfiles(header.version) ? header.version : undefined;
    if (vanilla === undefined && header.name !== undefined &&
        header.name !== model) {
      // A name the loader rejects or whose reconstructed filename exceeds
      // 255 bytes cannot name the files either.
      const problem = nameProblem('model', header.name);
      if (problem) throw new Error(`Model file '${modelFile}': ${problem}`);
      const overlong =
          overlongFileNameError(header.name, `${header.name}.yaml`, model) ??
          siblings.map(s => overlongFileNameError(
                           header.name!, `${header.name}.profile.${s.name}.yaml`, model))
              .find(Boolean);
      if (overlong) throw new Error(overlong);
      throw new Error(profileModelMismatchError({
        profileFile: path.basename(siblings[0].path),
        modelFile,
        declaredName: header.name,
      }));
    }
    const docs: {name: string; text: string; path: string}[] = [];
    const seen = new Map<string, string>();
    for (const {name, path: p} of siblings) {
      const file = path.basename(p);
      if (!this.files.stat(p)?.isFile()) {
        throw new Error(`Profile file '${file}' is not a file.`);
      }
      if (vanilla !== undefined) {
        throw new Error(vanillaSiblingError(file, modelFile, vanilla));
      }
      const text = this.files.read(p).toString('utf8');
      checkProfileFileName(modelFile, file, name, text, seen);
      docs.push({name, text, path: p});
    }
    return docs;
  }

  // The text of one profile file beside a model, or undefined when the model
  // has no profile of that name. The rules `profileDocuments` enforces apply.
  profileDocument(model: string, profileName: string): string|undefined {
    return this.profileDocuments(model).find(d => d.name === profileName)
        ?.text;
  }

  // The path a profile file for this model and profile name maps to:
  // `<catalog>/EntryGroups/<entryGroup>/<model>.profile.<name>.yaml`. Throws
  // when `profileName` breaks the profile naming rule or `model` holds a path
  // separator, so a name read from elsewhere cannot point outside the entry
  // group.
  profilePath(model: string, profileName: string): string {
    if (/[\\/]/.test(model)) {
      throw new Error(`Model name '${model}' is not valid in a file name.`);
    }
    if (nameProblem('profile', profileName)) {
      throw new Error(
          `Profile name '${profileName}' is not valid; a profile name is a ` +
          `letter, then letters, digits, underscores or hyphens.`);
    }
    return path.join(this._groupDir(), `${model}.profile.${profileName}.yaml`);
  }

  // Writes a profile file beside its model, creating the EntryGroup directory
  // if needed, for `pull` to write a catalog profile through.
  writeProfileDocument(model: string, profileName: string, text: string):
      void {
    const localPath = this.profilePath(model, profileName);
    fs.mkdirSync(path.dirname(localPath), {recursive: true});
    fs.writeFileSync(localPath, text);
  }

  // Whether a link puts `localPath` outside the entry group directory, so
  // that pull neither writes nor deletes it. A deletion removes a link at
  // `localPath` as the link, so only the directories above it count. A write,
  // with `write`, also follows a link at `localPath`, even one to no file.
  // The path's real location decides, so a path whose directory is gone is
  // not outside. Before the entry group directory exists, nothing is outside
  // it.
  outsideGroup(localPath: string, write = false): boolean {
    const group = this._groupDir();
    if (!fs.existsSync(group)) return false;
    let p = path.resolve(localPath);
    for (let hops = 0; write && hops < 40 &&
         fs.lstatSync(p, {throwIfNoEntry: false})?.isSymbolicLink();
         hops++) {
      p = path.resolve(path.dirname(p), fs.readlinkSync(p));
    }
    const rest = path.relative(fs.realpathSync(group), realLocation(p));
    return rest.split(path.sep)[0] === '..' || path.isAbsolute(rest);
  }

  // Deletes `localPath`, a file this layout lists, for `pull --force-remove`,
  // unless a link puts it outside the entry group directory, and says whether
  // it did. A link goes as a link, and a missing file is no error. Then it
  // deletes each directory above it in the entry group directory that this
  // leaves empty, up to the first one that is a link or lies below one.
  removeFile(localPath: string): boolean {
    if (this.outsideGroup(localPath)) return false;
    fs.rmSync(localPath, {force: true});
    const top = path.resolve(this._groupDir());
    let dir = path.dirname(path.resolve(localPath));
    while (dir.startsWith(`${top}${path.sep}`) &&
           fs.realpathSync(dir) ===
               path.join(fs.realpathSync(top), path.relative(top, dir)) &&
           !fs.readdirSync(dir).length) {
      fs.rmdirSync(dir);
      dir = path.dirname(dir);
    }
    return true;
  }

  // Profile files with no model beside them, for push, `kcmd profiles` and
  // `kcmd skills-generate` to reject: any
  // `<prefix>.profile.<name>.yaml`, or nameless `<prefix>.profile.yaml`, where
  // `<prefix>.yaml` does not exist.
  orphanProfilePaths(): string[] {
    const dir = this._entryGroup ? this._groupDir() : undefined;
    return dir ? orphanProfilePathsIn(dir, this.files) : [];
  }

  // The older `<model>.profiles/` directories in the EntryGroup dir that still
  // hold a profile file, which push, `kcmd profiles` and `kcmd skills-generate`
  // reject.
  legacyProfileDirs(): string[] {
    const dir = this._entryGroup ? this._groupDir() : undefined;
    return dir ? legacyProfileDirsIn(dir, this.files) : [];
  }

  private _groupDir(): string {
    if (!this._entryGroup) {
      throw new Error(
          'SemanticModel layout has no entry group; cannot resolve a profile path.');
    }
    return path.join(this._catalogPath, 'EntryGroups', this._entryGroup);
  }

  private _siblingProfilePaths(model: string): {name: string; path: string}[] {
    return this._entryGroup ?
        profileFilesBeside(this._groupDir(), model, this.files) :
        [];
  }

  // `<model>.profiles/*.yaml`, each named by its file basename, for pull to
  // find the stale ones (see localProfileFiles). A model name
  // that pull read from the catalog may hold a path separator, and with it a
  // `..` segment, so such a name has no directory here.
  private _legacyProfilePaths(model: string): {name: string; path: string}[] {
    if (!this._entryGroup || /[\\/]/.test(model)) return [];
    return legacyProfileFiles(this._groupDir(), model, this.files);
  }

  // The files of the older `<model>.profiles/` directory for pull, each with
  // its file name's profile name when that name is valid. A linked directory
  // is listed as the link, so that pull never deletes through it.
  private _legacyLocalFiles(model: string):
      {path: string; profileName?: string}[] {
    const files = this._legacyProfilePaths(model);
    const dir = files.length ? path.dirname(files[0].path) : undefined;
    if (dir && fs.lstatSync(dir).isSymbolicLink()) return [{path: dir}];
    return files.map(f => named(f.path, f.name));
  }

  // The model file the layout read for this handle, by its name in the entry
  // group directory, else the path modelPath maps the handle to.
  modelFile(name: string): string {
    const read = this._index.get(name);
    return read ? path.join(this._groupDir(), path.basename(read)) :
                  this.modelPath(name);
  }

  // The model name the model document with this handle declares, or undefined
  // when it declares none or has a YAML error.
  declaredModelName(model: string): string|undefined {
    return this._modelHeader(model).name;
  }

  // The `version` and model `name` a model document declares, each undefined
  // when the document has none. In a document with a YAML error, the version
  // is read as the lookup of its GOOGLE block profiles reads it, and is
  // undefined when the error may change it. The name is undefined then, since
  // the error can change the name the text seems to declare. The loader
  // reports the error.
  private _modelHeader(model: string): {version?: string; name?: string} {
    const localPath = this._index.get(model);
    if (!localPath) return {};
    try {
      return parseModelHeader(this.files.read(localPath).toString('utf8'));
    } catch {
      return {};
    }
  }

  // The path a model document with this handle maps to, under the catalog
  // path as given: `<catalog>/EntryGroups/<entryGroup>/<name>.yaml`. Path
  // separators in the model name are replaced so a name still yields a single
  // flat file. Requires the layout to be scoped to an entry group (the
  // semantic-model source always is).
  modelPath(name: string): string {
    if (!this._entryGroup) {
      throw new Error(
          'SemanticModel layout has no entry group; cannot resolve a model path.');
    }
    const file = `${name.replace(/[/\\]/g, '_')}.yaml`;
    return path.join(this._catalogPath, 'EntryGroups', this._entryGroup, file);
  }

  // Writes a model's serialized document to its path, creating the EntryGroup
  // directory if needed, and indexes it so a later modelDocuments() sees it.
  // This is the sink `pull` writes reconstructed models to.
  writeModelDocument(name: string, text: string): void {
    const localPath = this.modelPath(name);
    fs.mkdirSync(path.dirname(localPath), {recursive: true});
    fs.writeFileSync(localPath, text);
    this._index.set(name, localPath);
  }

  // Deletes a model document from disk and the index. `pull --force-remove`
  // uses it to drop a local model the catalog no longer names before writing
  // the catalog's, so the entry group is never left holding two models.
  removeModelDocument(name: string): void {
    this.removeFile(this.modelFile(name));
    this._index.delete(name);
  }

  // The Knowledge Catalog entry-level members are not applicable to this
  // push-only layout; the model is authored as a single Ossie document, not as
  // per-entry Knowledge Catalog files. These are wired when KC-resource emit
  // and semantic-model `pull` land.
  async loadEntry(_name: string): Promise<md.Entry> {
    throw new Error(
        'The SemanticModel layout does not expose per-entry Knowledge Catalog files yet.');
  }

  async saveEntry(_name: string, _entry: md.Entry): Promise<void> {
    throw new Error(
        'The SemanticModel layout does not support writing per-entry files yet.');
  }

  async deleteEntry(_name: string): Promise<void> {
    throw new Error(
        'The SemanticModel layout does not support deleting per-entry files yet.');
  }
}

// The name push gives a model file, profile file or overview sidecar of the
// model `model`: its path relative to the entry group directory, with `/`
// between segments.
export function fileNameOf(
    layout: SemanticModelLayout, model: string, localPath: string): string {
  return path.relative(path.dirname(layout.modelPath(model)), localPath)
      .split(path.sep)
      .join('/');
}

// Reads the overview sidecar `text`. Throws naming `file` when its frontmatter
// does not parse, holds a key other than contentType and links, gives a
// contentType other than MARKDOWN or HTML, or a link with no url.
export function parseOverviewSidecar(
    text: string, file: string): OverviewSidecar {
  const fail = (problem: string) =>
      new Error(`Overview sidecar '${file}': ${problem}`);
  // Some editors save a byte order mark before the first line.
  const unmarked = text.replace(/^\uFEFF/, '');
  let split: {metadata?: any; body: string};
  try {
    split = splitFrontmatter(unmarked);
  } catch (err: any) {
    // The frontmatter is the file's lines below its opening `---` line.
    throw fail(`its frontmatter does not parse: ${
        yamlErrorMessage(err, frontmatterText(unmarked) ?? '', '---\n')}`);
  }
  const metadata = split.metadata ?? {};
  const extra = typeof metadata === 'object' && !Array.isArray(metadata) ?
      Object.keys(metadata).find(k => k !== 'contentType' && k !== 'links') :
      '';
  if (extra !== undefined) {
    throw fail(
        `its frontmatter holds only contentType and links` +
        (extra ? `, not '${extra}'.` : '.'));
  }
  const {contentType, links} = metadata;
  if (contentType !== undefined && contentType !== 'MARKDOWN' &&
      contentType !== 'HTML') {
    throw fail(`contentType is MARKDOWN or HTML, not '${contentType}'.`);
  }
  const isLink = (l: any) => typeof l?.url === 'string' &&
      ['string', 'undefined'].includes(typeof l.title) &&
      Object.keys(l).every(k => k === 'url' || k === 'title');
  if (links !== undefined && !(Array.isArray(links) && links.every(isLink))) {
    throw fail('links is a list of entries, each a url and an optional title.');
  }
  // splitFrontmatter joins the lines after frontmatter with LF, so a sidecar
  // with no frontmatter is read with LF line endings too.
  return {
    content: split.body.replace(/\r\n/g, '\n').trim() || undefined,
    contentType,
    links,
  };
}

// Whether the overviews `a` and `b` hold the same content, contentType and
// links, as the catalog stores them: empty content and an empty list of links
// are none.
export function sameOverview(a: OverviewSidecar, b: OverviewSidecar): boolean {
  const stored = ({content, contentType, links}: OverviewSidecar) =>
      JSON.stringify({
        content: content || undefined,
        contentType,
        links: links?.length ?
            links.map(({url, title}) => ({url, title})) :
            undefined,
      });
  return stored(a) === stored(b);
}

// The text of the overview sidecar that holds `overview`.
export function formatOverviewSidecar(
    {content = '', ...rest}: OverviewSidecar): string {
  // The body ends with a newline, which push trims.
  const body = content && !content.endsWith('\n') ? `${content}\n` : content;
  // Content whose first line is `---` would otherwise read back as frontmatter.
  return Object.keys(rest).length || body.split(/\r?\n/, 1)[0] === '---' ?
      joinFrontmatter(rest, body) :
      body;
}

// The error checkProfileFileName throws for a profile file that breaks one of
// its rules.
export class ProfileFileError extends Error {}

// Throws when the profile file `file`, holding `text` for profile `name` beside
// the model file `modelFile`, names the same profile as a file in `seen`, which
// maps each profile name read before, in lower case, to its file. It also
// throws when the name breaks the naming rule, the file does not parse, uses
// the legacy `semantic_model:` wrapper, takes the name reserved for the inline
// bindings, or declares no name or another name. Adds the file to `seen`.
export function checkProfileFileName(
    modelFile: string, file: string, name: string, text: string,
    seen: Map<string, string>): void {
  const badName = profileNameError(file, name);
  if (badName) throw new ProfileFileError(badName);
  // Profile names are unique ignoring case.
  const twin = seen.get(name.toLowerCase());
  if (twin) {
    throw new ProfileFileError(
        `Profile files '${twin}' and '${file}' name the same profile; ` +
        `profile names are unique ignoring case.`);
  }
  seen.set(name.toLowerCase(), file);
  const declared = parseProfileName(text, file, name);
  const reserved = (n?: string) => n?.toLowerCase() === DEFAULT_PROFILE_NAME;
  if (reserved(name)) {
    throw new ProfileFileError(
        `Profile file '${file}' has profile name '${name}', which is ` +
        `reserved for the inline bindings in '${modelFile}'; remove it.`);
  }
  if (reserved(declared)) {
    throw new ProfileFileError(
        `Profile file '${file}' declares name '${declared}', which is ` +
        `reserved for the inline bindings in '${modelFile}'; change it to ` +
        `'${name}'.`);
  }
  if (declared === undefined) {
    throw new ProfileFileError(
        `Profile file '${file}' declares no name; add 'name: ${name}'.`);
  }
  if (declared !== name) {
    throw new ProfileFileError(
        `Profile file '${file}' declares name '${declared}', which does not ` +
        `match filename suffix '${name}'.`);
  }
}

// Push's error for the profile file `file` whose profile name `name` breaks
// the naming rule, or undefined. A `<model>.profile.yaml` names no profile.
export function profileNameError(file: string, name: string): string|undefined {
  const nameless = file.match(/^(.*)\.profile\.yaml$/);
  if (nameless && name === '') {
    return `Profile file '${file}' names no profile; rename it ` +
        `'${nameless[1]}.profile.<name>.yaml'.`;
  }
  if (nameProblem('profile', name) === undefined) return undefined;
  return `Profile file '${file}' has profile name '${name}'; a profile name ` +
      `is a letter followed by letters, digits, underscores and hyphens.`;
}

// Push's error for the profile file `file`, which does not parse, with the
// parser's `message`.
export function profileParseError(file: string, message: string): string {
  return `Profile file '${file}' does not parse: ${message}`;
}

// The `name` a profile file declares at its top level, or undefined when it
// declares none. A file that does not parse or that uses the legacy
// `semantic_model:` wrapper throws, naming the file.
function parseProfileName(text: string, file: string, name: string):
    string|undefined {
  let doc: any;
  try {
    doc = documentValue(text);
  } catch (err: any) {
    throw new ProfileFileError(
        profileParseError(file, yamlErrorMessage(err, text)));
  }
  if (doc?.semantic_model !== undefined) {
    const keys = listed([...PROFILE_FILE_KEYS].filter(k => k !== 'name'));
    throw new ProfileFileError(
        `Profile file '${file}' uses the legacy 'semantic_model:' wrapper, ` +
        `which is no longer supported. Write its ${keys} at the top level, ` +
        `beside 'name: ${name}', and drop any 'version' line. Move any ` +
        `'deployment_target' to the model file as the 'target' of an entry ` +
        `under 'deployments:' with 'name: ${name}' and 'profile: ${name}'.`);
  }
  return typeof doc?.name === 'string' ? doc.name : undefined;
}
