import * as yaml from 'yaml';

import {ossie03Enabled} from './ir';

// YAML 1.1's timestamp type (yaml.org/type/timestamp.html): the plain scalars
// YAML 1.1 reads as a date or a timestamp. A date alone has a two-digit month
// and day, as in 2001-12-14. With a time, the month, day and hour take one or
// two digits and the minute and second take two. A fraction of any number of
// digits, none included, may follow, and then a time zone, after spaces or
// none, as in the type's example 2001-12-14 21:59:43.10 -5. The yaml
// package's own test differs: it takes a one-digit month or day in a date
// alone and a one-digit minute or second, as in 2024-1-1, needs a digit after
// the point, and takes a zone hour up to 29 only.
export const YAML11_TIMESTAMP = new RegExp(
    '^(?:[0-9]{4}-[0-9]{2}-[0-9]{2}' +
    '|[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}' +
    '(?:[Tt]|[ \\t]+)[0-9]{1,2}:[0-9]{2}:[0-9]{2}(?:\\.[0-9]*)?' +
    '(?:[ \\t]*(?:Z|[-+][0-9]{1,2}(?::[0-9]{2})?))?)$');

const TIMESTAMP_TAG = 'tag:yaml.org,2002:timestamp';

// The tags of a schema the yaml package reads a document with. With the 0.3
// flag on, the YAML 1.1 timestamp type reads a plain scalar as a date only
// when YAML11_TIMESTAMP matches it too, so a document with a %YAML 1.1
// directive reads 2024-1-1 as the string YAML 1.1 reads. A scalar only
// YAML11_TIMESTAMP matches, such as 2024-01-01T10:00:00., stays a string, as
// with the flag off. The reader of 0.3.0 extension block data refuses it with
// or without the directive (see block_data.ts), and the document's own read
// and that reader then agree on every scalar they accept. With the flag off,
// the tags are the package's, as on main.
function yaml11Timestamps(tags: yaml.Tags): yaml.Tags {
  if (!ossie03Enabled()) return tags;
  return tags.map(t => {
    if (typeof t === 'string' || t.tag !== TIMESTAMP_TAG) return t;
    // The package resolves the text with its own test, which matches it too.
    const scalar = t as yaml.ScalarTag;
    if (!scalar.test) return t;
    const both = `(?=${YAML11_TIMESTAMP.source})${scalar.test.source}`;
    return {...scalar, test: new RegExp(both)};
  });
}

// How kcmd parses a model or profile document. `resolveKnownTags: false` keeps
// YAML-only tags (`!!timestamp`, `!!binary`) as the text written instead of
// turning them into Date or Uint8Array, and reads `!!set` as a mapping with
// null values, so custom `ai_context` members with no JSON counterpart stay
// text. `logLevel: 'error'` keeps unresolved-tag warnings off stderr.
// `customTags` narrows the YAML 1.1 timestamp type with the 0.3 flag on (see
// yaml11Timestamps). The loader, the profile reader and the layout all parse
// with these, so a value means the same thing to each.
export const YAML_OPTIONS = {
  resolveKnownTags: false,
  logLevel: 'error',
  customTags: yaml11Timestamps,
} as const;

// YAML_OPTIONS as main has them, with no narrowing, for files that are not
// semantic model or profile files, such as context-set files, which keep
// main's reading and writing with the 0.3 flag on.
export const BASE_YAML_OPTIONS = {resolveKnownTags: false, logLevel: 'error'} as const;

// A string YAML11_TIMESTAMP matches, as a tag a writer's `compat` schema
// holds (see yaml11Compat). Only its test is read.
const YAML11_TIMESTAMP_COMPAT: yaml.ScalarTag = {
  default: true,
  tag: TIMESTAMP_TAG,
  test: YAML11_TIMESTAMP,
  resolve: (text: string) => text,
};

// The string `=`, which YAML 1.1's type repository reads as its value key,
// as a tag a writer's `compat` schema holds. Only its test is read.
const YAML11_VALUE_COMPAT: yaml.ScalarTag = {
  default: true,
  tag: 'tag:yaml.org,2002:value',
  test: /^=$/,
  resolve: (text: string) => text,
};

// The `compat` schema a writer quotes strings for: each string a YAML 1.1
// reader would read as another type, such as `yes`, `2001-12-14` or `<<`, is
// quoted. With the 0.3 flag on, so is each string YAML11_TIMESTAMP matches,
// such as 2024-01-01T10:00:00., which the yaml package's own YAML 1.1 test
// misses, and the string `=`, so kcmd reads its own 0.3.0 files back (see
// block_data.ts) and so does a YAML 1.1 reader. With the flag off, it is the
// package's 'yaml-1.1', as on main.
export function yaml11Compat(): string|yaml.Tags {
  return ossie03Enabled() ?
      [
        ...new yaml.Schema({schema: 'yaml-1.1'}).tags, YAML11_TIMESTAMP_COMPAT,
        YAML11_VALUE_COMPAT,
      ] :
      'yaml-1.1';
}

// Parses `text` with YAML_OPTIONS and keeps what parses when the text has a
// YAML error, such as a bad indent. A key set twice is not an error here, and
// its last value is kept. An alias whose anchor is not set reads as null. A
// reader that only looks values up uses this, so a model file the load
// rejects still gives them. The load reports the error.
export function parseLeniently(text: string): yaml.Document.Parsed {
  const doc = yaml.parseDocument(text, {...YAML_OPTIONS, uniqueKeys: false});
  yaml.visit(doc, {
    Alias: (_, alias) => alias.resolve(doc) ? undefined : doc.createNode(null),
  });
  return doc;
}

// The value of the model or profile document `doc`, parsed from `text`, as
// yaml.parse reads it. `doc` defaults to `text` parsed with YAML_OPTIONS.
// Throws the document's first YAML error. Also throws for an alias inside the
// value its anchor names, such as `*a` in `data: &a {self: *a}`. That error
// gives the alias's line and column in `text`.
export function documentValue(
    text: string,
    doc: yaml.Document = yaml.parseDocument(text, YAML_OPTIONS)): unknown {
  if (doc.errors.length > 0) throw doc.errors[0];
  // The walk goes in document order. `anchors` holds the node each anchor
  // names at its current point, and `open` holds the nodes it is inside.
  const anchors = new Map<string, unknown>();
  const open = new Set<unknown>();
  // The first alias under `node` inside the value its anchor names.
  const loop = (node: unknown): yaml.Alias|undefined => {
    if (yaml.isAlias(node)) {
      return open.has(anchors.get(node.source)) ? node : undefined;
    }
    if (yaml.isNode(node) && node.anchor) anchors.set(node.anchor, node);
    open.add(node);
    const items = yaml.isPair(node) ? [node.key, node.value] :
        yaml.isCollection(node)     ? node.items :
                                      [];
    for (const item of items) {
      const found = loop(item);
      if (found) return found;
    }
    open.delete(node);
    return undefined;
  };
  const alias = loop(doc.contents);
  if (alias) {
    const at = alias.range![0];
    const line = text.slice(0, at).split('\n').length;
    throw new Error(
        `Alias '*${alias.source}' at line ${line}, column ` +
        `${at - text.lastIndexOf('\n', at - 1)} refers to a value that ` +
        `contains it; JSON cannot hold such a value.`);
  }
  return doc.toJS();
}

// A pair of a mapping in a document, as documentPairs gives it: its key node,
// its value node and the path of keys and list positions to its mapping.
export interface DocumentPair {
  key: unknown;
  value: unknown;
  path: PropertyKey[];
}

// The node each alias of a document names, by document: the last node before
// the alias that sets its anchor, as yaml's Alias.resolve finds it. Built in
// one pass over the document the first time, since Alias.resolve with no
// context walks the whole document on each call.
const ALIAS_TARGETS = new WeakMap<yaml.Document, Map<yaml.Alias, unknown>>();

// `n` read through an alias of `doc`: the node an alias names, and any other
// node as it is.
export function resolved(doc: yaml.Document, n: unknown): unknown {
  if (!yaml.isAlias(n)) return n;
  let targets = ALIAS_TARGETS.get(doc);
  if (targets === undefined) {
    const found = new Map<yaml.Alias, unknown>();
    const anchors = new Map<string, unknown>();
    yaml.visit(doc, {
      Node: (_, node) => {
        if (yaml.isAlias(node)) {
          found.set(node, anchors.get(node.source));
        } else if (node.anchor) {
          anchors.set(node.anchor, node);
        }
      },
    });
    ALIAS_TARGETS.set(doc, found);
    targets = found;
  }
  return targets.get(n);
}

// Whether unresolved `key` is a merge key `<<` in `doc`, matching yaml v2's
// addPairToJSMap (Symbol('<<') or YAML 1.1 plain scalar '<<' when merge is a
// default tag, never an alias).
export function isMergeKey(doc: yaml.Document, key: unknown): boolean {
  if (!yaml.isScalar(key)) return false;
  const merges =
      (typeof key.value === 'symbol' && key.value.description === '<<') ||
      (key.value === '<<' && (!key.type || key.type === yaml.Scalar.PLAIN));
  return merges && doc.schema.tags.some(
      t => 'tag' in t && t.tag === 'tag:yaml.org,2002:merge' &&
          'default' in t && Boolean(t.default));
}

// The key and value nodes of each pair of the mapping (or single-entry YAML
// 1.1 `!!pairs` Pair) `n` in `doc`, as YAML 1.1 builds the mapping's value.
// Its own pairs come first, in document order. Of two own pairs with one key,
// as when an alias key repeats a key, the last one is kept, at the place of
// the first. Then come the pairs of each mapping its merge key merges, in the
// order they apply, each only when no earlier pair has its key. Keys compare
// by value and type, so a merged `1` stays beside an own "1". The merge key is
// known from its unresolved key node, whatever it merges, and is not a pair
// itself. An alias, as a key or a value, reads as the node its anchor names
// (see resolved). Empty when `n` is neither a mapping nor a Pair.
export function mappingPairs(doc: yaml.Document, n: unknown):
    Array<{key: unknown; value: unknown}> {
  n = resolved(doc, n);
  if (!yaml.isMap(n) && !yaml.isPair(n)) return [];
  // What a key compares by: a scalar's value, and any other node itself.
  const keyOf = (key: unknown) => yaml.isScalar(key) ? key.value : key;
  const pairs: Array<{key: unknown; value: unknown}> = [];
  // The place in `pairs` of each key.
  const places = new Map<unknown, number>();
  const merged: unknown[] = [];
  for (const pair of yaml.isPair(n) ? [n] : n.items) {
    const value = resolved(doc, pair.value);
    if (isMergeKey(doc, pair.key)) {
      merged.push(...yaml.isSeq(value) ? value.items : [value]);
      continue;
    }
    const key = resolved(doc, pair.key);
    const place = places.get(keyOf(key));
    if (place === undefined) {
      places.set(keyOf(key), pairs.length);
      pairs.push({key, value});
    } else {
      pairs[place] = {key, value};
    }
  }
  for (const source of merged) {
    for (const p of mappingPairs(doc, source)) {
      if (places.has(keyOf(p.key))) continue;
      places.set(keyOf(p.key), pairs.length);
      pairs.push(p);
    }
  }
  return pairs;
}

// Each pair of every mapping under `start`, by default the root of `doc`, as
// mappingPairs gives a mapping's pairs, each before the pairs below it. A pair
// a merge key merges sits on the path of the mapping that merges it. `doc`
// must be one documentValue reads, so no alias is inside the value its anchor
// names. Nothing in this file's own PR calls it: it is here for the walks of
// b/591942221 and the PRs built on it, which read every pair of a 0.3.0
// document.
export function* documentPairs(
    doc: yaml.Document, start: unknown = doc.contents):
    Generator<DocumentPair> {
  function* walk(n: unknown, path: PropertyKey[]): Generator<DocumentPair> {
    n = resolved(doc, n);
    if (yaml.isSeq(n)) {
      for (const [i, item] of n.items.entries()) yield* walk(item, [...path, i]);
    }
    for (const {key, value} of mappingPairs(doc, n)) {
      yield {key, value, path};
      yield* walk(value, [...path, yaml.isScalar(key) ? String(key.value) : '']);
    }
  }
  yield* walk(start, []);
}

// The message of `err`, a YAML error in `text`. YAML reports a quote, `[` or
// `{` left open where it stops reading it. The message instead points where
// that quote, `[` or `{` opens. A `[` or `{` closed by a bracket of the wrong
// kind keeps YAML's position. `above` is the text of the file before `text`,
// such as the `---` line above an overview sidecar's frontmatter, and the
// line, column and snippet are those in the file. YAML reads an unquoted `*`
// as an alias, so a value such as `metrics_exclude: *` does not parse, and
// the message then shows its line with the `*` quoted, when that line parses.
export function yamlErrorMessage(err: any, text: string, above = ''): string {
  const message =
      placedMessage(err, text, above) ?? String(err?.message ?? err);
  // The hint reads the line in the file, as the position does.
  const file = above + text;
  const pos = err?.pos?.[0];
  const at = typeof pos === 'number' ? above.length + pos : -1;
  if (err?.code !== 'BAD_ALIAS' || file[at] !== '*' ||
      !/^Alias cannot be an empty string/.test(message)) {
    return message;
  }
  const start = file.lastIndexOf('\n', at - 1) + 1;
  const end = file.indexOf('\n', at);
  const line = file.slice(start, end < 0 ? undefined : end).replace(/\r$/, '');
  const quoted = `${line.slice(0, at - start)}"*"${line.slice(at - start + 1)}`;
  try {
    yaml.parse(quoted.trim(), YAML_OPTIONS);
  } catch {
    return message;
  }
  return `${message.replace(/\n*$/, '\n')}YAML reads an unquoted '*' as an ` +
      `alias; write it in quotes, as in ${quoted.trim()}.`;
}

// `err` is a YAML error in `text`. placedMessage returns its message in YAML's
// words with a new position text. The position text gives the line, column
// and snippet in `above` followed by `text`. The error may report a quote, `]`
// or `}` missing from a key or a value. openStart then looks for where that
// key or value starts. The position text points there instead of where YAML
// stops reading. The position text keeps YAML's position for any other
// error, and when openStart finds no token. placedMessage returns undefined
// when the position text keeps YAML's position and `above` is empty. It also
// returns undefined when `err` has no position or a position below 0, or when
// the message of `err` does not end in the position text YAML adds.
function placedMessage(
    err: any, text: string, above: string): string|undefined {
  const pos: unknown = err?.pos;
  if (!Array.isArray(pos) || !(pos[0] >= 0)) return undefined;
  // The lines YAML counts as it parses, which its positions use.
  const lines = new yaml.LineCounter();
  const tokens = [...new yaml.Parser(lines.addNewLine).parse(text)];
  const close = missingClose(err);
  const start = close === undefined ?
      undefined :
      openStart(tokens, text, close, pos[0]);
  if (start === undefined && !above) return undefined;
  const added = positionText(text, lines, pos);
  const message = String(err.message);
  if (!message.endsWith(added)) return undefined;
  // The lines of `above`, then the lines YAML counts in `text`.
  const fileLines = new yaml.LineCounter();
  fileLines.addNewLine(0);
  for (let i = above.indexOf('\n'); i >= 0; i = above.indexOf('\n', i + 1)) {
    fileLines.addNewLine(i + 1);
  }
  for (const s of lines.lineStarts.slice(1)) {
    fileLines.addNewLine(above.length + s);
  }
  const range = start === undefined ? pos : [start, start + 1];
  return message.slice(0, -added.length) +
      positionText(above + text, fileLines, range.map(p => p + above.length));
}

// The closing character YAML's error `err` reports missing: the quote of
// "Missing closing quote", or the `]` or `}` a flow sequence or flow map
// "must end with". Undefined for any other error. These errors have the code
// MISSING_CHAR or BAD_INDENT, which other errors share, so the message tells
// them apart.
function missingClose(err: any): string|undefined {
  if (err?.code !== 'MISSING_CHAR' && err?.code !== 'BAD_INDENT') {
    return undefined;
  }
  const message = String(err.message);
  return /^Missing closing (["'])quote/.exec(message)?.[1] ??
      /^Flow (?:map|sequence) (?:in block collection must be sufficiently indented and )?(?:must )?end with a ([\]}])/
          .exec(message)?.[1];
}

// openStart looks for the token that YAML's error at `at` reports as missing
// `close`. `tokens` is the CST of `text`. A token ends at `at` when `at` comes
// after its last character other than a space, tab or line break, and not
// past the end of its text as written. A candidate is a key or value token
// that closes with `close` and ends at `at`. A double-quoted or single-quoted
// key or value closes with its quote. Such a key or value is a candidate
// whether or not its closing quote is there. A flow collection closes with the
// `]` or `}` that matches its `[` or `{`. It is a candidate only when the first
// token of its `end` list is not that bracket. That list also holds the
// spaces, comment and line break after the bracket. The innermost candidate is
// the one that starts last. openStart returns its start offset, or undefined
// when no token is a candidate. For the first error YAML reports, the
// innermost candidate, when there is one, is the token the error refers to. A
// flow collection closed by a bracket of the wrong kind is not a candidate.
function openStart(
    tokens: yaml.CST.Token[], text: string, close: string,
    at: number): number|undefined {
  const blank = (i: number) => ' \t\r\n'.includes(text[i]);
  let start: number|undefined;
  for (const token of tokens) {
    if (token.type !== 'document') continue;
    yaml.CST.visit(token, ({key, value}) => {
      for (const t of [key, value]) {
        if (!t || closer(t) !== close) continue;
        if (t.type === 'flow-collection' && t.end[0]?.source === close) {
          continue;
        }
        const stop = t.offset + yaml.CST.stringify(t).length;
        let last = stop;
        while (last > t.offset + 1 && blank(last - 1)) last--;
        if (last <= at && at <= stop) start = Math.max(start ?? 0, t.offset);
      }
    });
  }
  return start;
}

// The character that closes `token`: the quote of a quoted key or value, or
// the `]` or `}` of a flow collection. Undefined for any other kind.
function closer(token: yaml.CST.Token): string|undefined {
  if (token.type === 'flow-collection') {
    return token.start.source === '{' ? '}' : ']';
  }
  return token.type === 'double-quoted-scalar' ? '"' :
      token.type === 'single-quoted-scalar'    ? "'" :
                                                 undefined;
}

// Where `range` is in `text`, whose lines are `lines`, in the yaml package's
// own error snippet layout.
function positionText(
    text: string, lines: yaml.LineCounter, [from, to]: number[]): string {
  const {line, col} = lines.linePos(from);
  const end = lines.linePos(to);
  const starts = lines.lineStarts;
  let at = col - 1;
  let shown =
      text.slice(starts[line - 1], starts[line]).replace(/[\n\r]+$/, '');
  if (at >= 60 && shown.length > 80) {
    const cut = Math.min(at - 39, shown.length - 79);
    shown = `…${shown.slice(cut)}`;
    at -= cut - 1;
  }
  if (shown.length > 80) shown = `${shown.slice(0, 79)}…`;
  if (line > 1 && /^ *$/.test(shown.slice(0, at))) {
    const above = text.slice(starts[line - 2], starts[line - 1]);
    shown = (above.length > 80 ? `${above.slice(0, 79)}…\n` : above) + shown;
  }
  const where = ` at line ${line}, column ${col}`;
  if (!/[^ ]/.test(shown)) return where;
  const carets = end.line === line && end.col > col ?
      Math.max(1, Math.min(end.col - col, 80 - at)) :
      1;
  return `${where}:\n\n${shown}\n${' '.repeat(at)}${'^'.repeat(carets)}\n`;
}
