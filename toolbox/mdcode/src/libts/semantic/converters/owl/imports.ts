// Multi-file OWL import: which Turtle files make up one ontology.
//
// `kcmd owl import a.ttl b.ttl ...` merges every file it is given into one
// model (see parse.parseOwl for the merge itself). This module decides WHICH
// files that is: the files named on the command line, in the order given, plus
// the local files that satisfy their `owl:imports` -- so a modular ontology
// whose root module imports its dependencies can be imported by naming the
// root alone.
//
// An `owl:imports` names an ontology by IRI, and resolving an arbitrary IRI
// would mean fetching it over the network, which an offline, reproducible
// import must not do. So an import is followed ONLY to a local file, and only
// when that file proves it is the imported ontology:
//   1. an import already satisfied by a loaded file (one named on the command
//      line, or found earlier) -- its `owl:Ontology` IRI equals the imported
//      IRI -- needs nothing more;
//   2. otherwise a `file:` IRI names its file directly;
//   3. otherwise the importing file's own directory is searched for a file
//      named after the IRI's last path segment (`<seg>`, `<seg>.ttl`,
//      `<seg>.owl.ttl`), e.g. `https://example.org/ontology/core` ->
//      `core.ttl`.
// A candidate from (2)/(3) is accepted only when its own `owl:Ontology` IRI
// matches the import (a file that merely shares the name is not the
// ontology). An import that cannot be resolved this way is WARNED, never
// fatal -- the named files still import, and the warning says to pass the
// dependency on the command line. IRIs are compared ignoring one trailing
// `#`/`/`, the usual spelling drift between an ontology's IRI and its
// namespace.

import * as fs from 'node:fs';
import * as path from 'node:path';

import {parseOwlHeader} from './parse';

// Safety caps on local `owl:imports` discovery so a hostile or cyclic tree
// cannot exhaust memory or file descriptors.
export const MAX_IMPORTED_FILES = 256;
export const MAX_IMPORT_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_IMPORT_TOTAL_BYTES = 100 * 1024 * 1024;

/** One Turtle file of the ontology, with its contents. */
export interface OwlSource {
  path: string;
  text: string;
}

export interface CollectResult {
  // The files to merge, command-line files first (in the order given), then
  // each followed import in discovery order. No file appears twice.
  sources: OwlSource[];
  // Non-fatal notes: an owl:imports that resolved to no local file.
  warnings: string[];
}

// An IRI with at most one trailing `#` or `/` removed, the form two spellings
// of the same ontology IRI are compared in.
function normalizeIri(iri: string): string {
  return iri.replace(/[#/]$/, '');
}

// True when `realCandidate` resolves strictly inside `realRoot` (after symlink
// resolution), preventing directory traversal or symlink escapes.
function isInsideDir(realCandidate: string, realRoot: string): boolean {
  const rel = path.relative(realRoot, realCandidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// The local files an `owl:imports` IRI could name inside `importerDir`, most
// specific first. `file:` IRIs are refused (arbitrary local file read risk),
// and segments containing path separators, drive colons, NUL bytes, `.` or
// `..` are ignored.
function candidatePaths(iri: string, importerDir: string): string[] {
  if (/^file:/i.test(iri)) return [];
  const trimmed = normalizeIri(iri);
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('#'));
  const segment = cut >= 0 ? trimmed.slice(cut + 1) : trimmed;
  if (!segment || segment === '.' || segment === '..' ||
      /[:/\\\0]/.test(segment)) {
    return [];
  }
  const bare = segment.replace(/\.owl\.ttl$|\.ttl$|\.owl$/i, '');
  if (!bare || bare === '.' || bare === '..') return [];
  return [
    path.join(importerDir, segment),
    path.join(importerDir, `${bare}.ttl`),
    path.join(importerDir, `${bare}.owl.ttl`),
  ];
}

function realPathOrResolve(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

/**
 * Collects the Turtle files that make up one ontology: `files` (read in the
 * order given) plus, transitively, the local files that satisfy their
 * `owl:imports` (see the module comment for the resolution rules).
 *
 * Throws only when a command-line file cannot be read, exceeds size limits, or
 * is malformed Turtle (the CLI checks existence first). Candidate imports are
 * strictly confined to the importing file's real directory and malformed
 * candidate files are skipped rather than leaking their contents in errors.
 */
export function collectOwlSources(files: string[]): CollectResult {
  const sources: OwlSource[] = [];
  const warnings: string[] = [];
  const loadedPaths = new Set<string>();
  let totalBytes = 0;
  // Ontology IRIs (normalized) of every loaded file -> an import of one of
  // them is already satisfied.
  const loadedIris = new Set<string>();
  // Pending imports: the IRI and the file that named it.
  const pending: Array<{iri: string; from: string}> = [];

  const load = (file: string, realFile: string, text: string, bytes: number) => {
    const header = parseOwlHeader(text);
    sources.push({path: file, text});
    loadedPaths.add(realFile);
    totalBytes += bytes;
    if (header.ontologyIri) loadedIris.add(normalizeIri(header.ontologyIri));
    for (const iri of header.imports) pending.push({iri, from: file});
  };

  // Command-line files first, all of them, so an import between two named
  // files is satisfied by (1) regardless of argument order.
  for (const file of files) {
    const realFile = realPathOrResolve(file);
    if (loadedPaths.has(realFile)) continue;
    if (sources.length >= MAX_IMPORTED_FILES) {
      throw new Error(
          `OWL import limit exceeded: at most ${MAX_IMPORTED_FILES} files may be loaded.`);
    }
    const stat = fs.statSync(file);
    if (stat.size > MAX_IMPORT_FILE_BYTES) {
      throw new Error(
          `OWL file '${file}' is ${stat.size} bytes (exceeds limit of ${
              MAX_IMPORT_FILE_BYTES} bytes).`);
    }
    if (totalBytes + stat.size > MAX_IMPORT_TOTAL_BYTES) {
      throw new Error(
          `OWL import total size exceeds limit of ${MAX_IMPORT_TOTAL_BYTES} bytes.`);
    }
    load(file, realFile, fs.readFileSync(file, 'utf8'), stat.size);
  }

  const unresolved = new Set<string>();
  let limitWarned = false;
  while (pending.length) {
    const {iri, from} = pending.shift()!;
    if (loadedIris.has(normalizeIri(iri))) continue;
    if (sources.length >= MAX_IMPORTED_FILES) {
      if (!limitWarned) {
        limitWarned = true;
        warnings.push(
            `owl:imports limit of ${MAX_IMPORTED_FILES} files reached; ` +
            `remaining imports are not followed.`);
      }
      continue;
    }
    const importerDir = path.dirname(from);
    const realRoot = realPathOrResolve(importerDir);
    let found = false;
    for (const candidate of candidatePaths(iri, importerDir)) {
      if (!fs.existsSync(candidate)) continue;
      let realCandidate: string;
      let stat: fs.Stats;
      try {
        realCandidate = fs.realpathSync(candidate);
        stat = fs.statSync(realCandidate);
      } catch {
        continue;
      }
      if (!stat.isFile() || !isInsideDir(realCandidate, realRoot)) continue;
      if (loadedPaths.has(realCandidate)) continue;
      if (stat.size > MAX_IMPORT_FILE_BYTES ||
          totalBytes + stat.size > MAX_IMPORT_TOTAL_BYTES) {
        warnings.push(
            `owl:imports <${iri}> (in ${from}): candidate '${
                path.basename(candidate)}' exceeds size limit; skipped.`);
        continue;
      }
      let text: string;
      let header: ReturnType<typeof parseOwlHeader>;
      try {
        text = fs.readFileSync(realCandidate, 'utf8');
        header = parseOwlHeader(text);
      } catch {
        // Non-Turtle or unreadable candidate: skip without leaking content.
        continue;
      }
      if (!header.ontologyIri ||
          normalizeIri(header.ontologyIri) !== normalizeIri(iri)) {
        continue;
      }
      load(candidate, realCandidate, text, stat.size);
      found = true;
      break;
    }
    if (!found && !unresolved.has(iri)) {
      unresolved.add(iri);
      warnings.push(
          `owl:imports <${iri}> (in ${from}) did not resolve to a local file ` +
          `declaring that ontology; its terms are not imported. Pass the ` +
          `file on the command line, or place it beside ${
              path.basename(from)} named after the IRI's last segment.`);
    }
  }
  return {sources, warnings};
}
