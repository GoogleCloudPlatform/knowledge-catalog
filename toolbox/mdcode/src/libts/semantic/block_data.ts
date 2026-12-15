// The one reader of the data of a 0.3.0 extension block. It reads the YAML
// nodes under `data`, decides whether each is a JSON value, and builds that
// value. The loader, the reader of a vanilla model's GOOGLE-block profiles,
// import and pull all call it before they convert or rewrite block data, so
// each gives the same answer for the same text, with or without a %YAML 1.1
// directive.
//
// spec.md says `data` must be representable as JSON: its keys are strings and
// its values are JSON values. A node is accepted when it has no tag, or the
// non-specific tag `!`, or one of YAML's JSON core tags (!!str, !!int,
// !!float, !!bool, !!null, !!map, !!seq), and its value is a JSON value. Every
// other tag is refused: YAML 1.1's types (!!timestamp, !!binary, !!set,
// !!omap, !!pairs, !!merge, !!value), local tags such as !foo, and verbatim
// tags such as !<tag:example.com,2000:t>, since dropping a tag YAML cannot
// resolve to a JSON value changes what the value means. A plain scalar that
// YAML 1.1's implicit types read as a kind JSON lacks is refused in both reads
// too: a timestamp (spec.md's table says an unquoted 2024-01-01 is a date), a
// merge key << outside a merge, and the value key =. Two things follow the
// document's own YAML version, as spec.md's table lets a loader read some
// spellings either way: a plain key is a string when that version reads it as
// one (a key `yes` is a boolean in YAML 1.1), and a core-tagged scalar is
// accepted when that version resolves the tag for its text (`!!int 0o7` is 7
// in YAML 1.2 and text in YAML 1.1).
//
// The reader never throws. It knows every node class the yaml package builds,
// refuses any other node or value with 221's words for a value with no JSON
// form, refuses an alias inside the value it names, and builds each accepted
// node once, so its time is linear in the document.

import * as yaml from 'yaml';

import {isMergeKey, resolved, YAML11_TIMESTAMP} from './yaml_options';

// A problem the reader finds, as a message writes it after "'data' of entry N
// of 'nonportable_extensions' ": what is wrong (`problem`) and how to fix it
// (`fix`). `shape` marks a problem with `data` itself, which a message writes
// as the schema writes a value of the wrong type, with no full stop.
export interface BlockDataProblem {
  problem: string;
  fix: string;
  shape?: true;
}

// What the reader gives for a node: its JSON value, or the first problem.
export type BlockDataRead = {value: unknown}|BlockDataProblem;

// The text of `p` in a message.
export function problemText(p: BlockDataProblem): string {
  return p.shape ? `${p.problem}; ${p.fix}` : `${p.problem}; ${p.fix}.`;
}

// A value as a message describes it, as the schema's messages do.
export function described(value: unknown): string {
  if (value === undefined) return 'missing';
  if (value === null) return 'empty';
  if (Array.isArray(value)) return 'a list';
  if (typeof value === 'object') return 'a mapping';
  if (typeof value !== 'string') return String(value);
  return value.includes('\n') ? 'a string' : `'${value}'`;
}

// Where `path`, keys and list positions, points in the data of an extension
// block, as messages write it: keys joined by dots and positions in brackets,
// as in a.b[0]. A key that is empty or holds a dot, a bracket or a quote is
// written in brackets and double quotes, as in a[""] or a["it's"].
export function dataPathText(path: readonly PropertyKey[]): string {
  return path.reduce<string>((text, seg) => {
    const key = String(seg);
    return typeof seg === 'number'        ? `${text}[${seg}]` :
        key === '' || /[.[\]'"]/.test(key) ? `${text}[${JSON.stringify(key)}]` :
        text                               ? `${text}.${key}` :
                                             key;
  }, '');
}

const CORE = 'tag:yaml.org,2002:';

// The JSON core tags a scalar may carry, each with the test its value must
// pass: the document's YAML version resolves the tag for the scalar's text
// only when it does.
const SCALAR_TAGS: Readonly<Record<string, (v: unknown) => boolean>> = {
  [`${CORE}str`]: v => typeof v === 'string',
  [`${CORE}int`]: v => typeof v === 'number',
  [`${CORE}float`]: v => typeof v === 'number',
  [`${CORE}bool`]: v => typeof v === 'boolean',
  [`${CORE}null`]: v => v === null,
};

// How a message names a node of a kind JSON lacks, and how to rewrite it.
// `tail` follows the place in a message about a value.
interface Kind {
  words: string;
  tail: string;
  fix: string;
}

const AS_TEXT = 'quote it with no tag to keep it as text';
const NO_JSON = ', which JSON cannot hold';

// The YAML 1.1 types JSON lacks, by tag. A value tagged !!merge has 221's
// words for a value with no JSON form, as a YAML 1.1 Symbol has everywhere.
const TAG_KINDS: Readonly<Record<string, Kind>> = {
  [`${CORE}timestamp`]: {words: 'a date', tail: NO_JSON, fix: AS_TEXT},
  [`${CORE}binary`]: {words: 'binary data', tail: NO_JSON, fix: AS_TEXT},
  [`${CORE}set`]: {
    words: 'a set',
    tail: NO_JSON,
    fix: 'remove the tag to write it as a plain mapping',
  },
  [`${CORE}omap`]: {
    words: 'an ordered mapping',
    tail: NO_JSON,
    fix: 'remove the tag to write it as a plain list',
  },
  [`${CORE}pairs`]: {
    words: 'a list of pairs',
    tail: NO_JSON,
    fix: 'remove the tag to write it as a plain list',
  },
  [`${CORE}merge`]: {
    words: 'a YAML 1.1 value with no JSON form',
    tail: '',
    fix: 'write it as a plain value',
  },
};

// What a message says of a node the rules do not name, such as a value the
// parser built that JSON has no form for.
const NO_FORM = TAG_KINDS[`${CORE}merge`];

// The kind of a plain scalar YAML 1.1's implicit types read as a kind JSON
// lacks: a timestamp, the merge key << outside a merge, and the value key =.
// Keys are read by keyOf, where << is a merge and = is a string.
function plainKind(source: string): Kind|undefined {
  if (YAML11_TIMESTAMP.test(source)) return TAG_KINDS[`${CORE}timestamp`];
  if (source === '<<' || source === '=') {
    return {
      words: `the YAML 1.1 ${source === '<<' ? 'merge' : 'value'} key ${source}`,
      tail: NO_JSON,
      fix: 'quote it to keep it as text',
    };
  }
  return undefined;
}

// The text a node is written with in `text`, on one line. An explicit `?`
// key can report a range that starts after its first pair's key, so the span
// takes in the node's direct children.
function writtenText(node: unknown, text: string): string {
  const span = (n: unknown): [number, number]|undefined => {
    if (!yaml.isNode(n) || !n.range) return undefined;
    let [start, end] = n.range;
    const children = yaml.isMap(n) ? n.items.flatMap(p => [p.key, p.value]) :
        yaml.isSeq(n) ?
        n.items.flatMap(i => yaml.isPair(i) ? [i.key, i.value] : [i]) :
        [];
    for (const child of children) {
      const s = span(child);
      if (!s) continue;
      if (s[0] < start) start = s[0];
      if (s[1] > end) end = s[1];
    }
    return [start, end];
  };
  const s = span(node);
  return s ? text.slice(s[0], s[1]).trim().replace(/\s*\n\s*/g, ' ') : '';
}

// Reads the nodes of one document. Each accepted node's value is kept, so a
// node an alias or a merge names is built once.
class Reader {
  private readonly built = new Map<unknown, unknown>();
  // The nodes being built, so an alias inside the value it names is refused.
  private readonly open = new Set<unknown>();

  // `stored` marks data pull reads from Knowledge Catalog, which another
  // writer may have stored, so a message about a number says what kcmd reads
  // it as rather than what push writes.
  constructor(
      private readonly document: yaml.Document,
      private readonly text: string, private readonly stored = false) {}

  // The YAML version that reads the document.
  private get version(): string {
    return this.document.directives?.yaml?.version ?? '1.2';
  }

  // `tag` as the document writes it, such as !!int or !foo.
  private tagText(tag: string): string {
    try {
      return this.document.directives?.tagString(tag) ?? tag;
    } catch {
      return tag;
    }
  }

  // The kind of `n` when its tag refuses it, or undefined when its tag is
  // none, `!` or a JSON core tag of its node class whose value has the tag's
  // type. `expected` is the core tag of the node class.
  private tagKind(n: yaml.Node, expected: string): Kind|undefined {
    const tag = n.tag;
    if (!tag || tag === '!') return undefined;
    const kind = TAG_KINDS[tag];
    if (kind) return kind;
    const test = SCALAR_TAGS[tag];
    const scalar = yaml.isScalar(n);
    if (tag === expected || (scalar && test)) {
      if (!scalar || test(n.value)) return undefined;
    } else if (!(tag in SCALAR_TAGS) && tag !== `${CORE}map` &&
               tag !== `${CORE}seq`) {
      return {
        words: `a value tagged ${this.tagText(tag)}`,
        tail: NO_JSON,
        fix: scalar ? AS_TEXT : 'remove the tag',
      };
    }
    // A core tag the document's version does not resolve for this node.
    const reads = scalar ?
        (typeof n.value === 'string' ? 'text' : described(n.value)) :
        yaml.isMap(n) ? 'a mapping' :
                        'a list';
    return {
      words: `a value tagged ${this.tagText(tag)}`,
      tail: `, which YAML ${this.version} reads as ${reads}`,
      fix: 'remove the tag',
    };
  }

  // The problem with a value of `kind` at `path`.
  private kindProblem(kind: Kind, path: PropertyKey[]): BlockDataProblem {
    const at = dataPathText(path);
    return {
      problem: `holds ${kind.words}${at ? ` at '${at}'` : ''}${kind.tail}`,
      fix: kind.fix,
    };
  }

  // The kind of a scalar the rules refuse, or undefined.
  private scalarKind(n: yaml.Scalar): Kind|undefined {
    const byTag = this.tagKind(n, `${CORE}str`);
    if (byTag) return byTag;
    if (!n.tag && n.type === yaml.Scalar.PLAIN &&
        typeof n.source === 'string') {
      const kind = plainKind(n.source);
      if (kind) return kind;
    }
    const v = n.value;
    return v === null || ['string', 'number', 'boolean'].includes(typeof v) ?
        undefined :
        NO_FORM;
  }

  // The data of a block: the JSON mapping of `node`, or the problem with
  // `data` itself when it is not a mapping the rules accept.
  data(node: unknown): BlockDataRead {
    const n = resolved(this.document, node);
    if (yaml.isAlias(node) && n === undefined) return shape(NO_FORM.words);
    if (n === null || n === undefined) return shape('empty');
    const kind = yaml.isScalar(n) ? this.scalarKind(n) :
        yaml.isMap(n)             ? this.tagKind(n, `${CORE}map`) :
        yaml.isSeq(n)             ? this.tagKind(n, `${CORE}seq`) :
                                    NO_FORM;
    if (kind) return shape(kind.words);
    if (yaml.isMap(n)) return this.value(node, []);
    return shape(yaml.isSeq(n) ? 'a list' : described((n as yaml.Scalar).value));
  }

  // The JSON value of `node` at `path`, or its first problem.
  value(node: unknown, path: PropertyKey[]): BlockDataRead {
    const n = resolved(this.document, node);
    if (yaml.isAlias(node) && n === undefined) {
      return this.kindProblem(NO_FORM, path);
    }
    if (n === null || n === undefined) return {value: null};
    if (this.built.has(n)) return {value: this.built.get(n)};
    if (this.open.has(n)) {
      const at = dataPathText(path);
      return {
        problem: `holds an alias${at ? ` at '${at}'` : ''} inside the value ` +
            `it names, which JSON cannot hold`,
        fix: 'write the value in place of the alias',
      };
    }
    this.open.add(n);
    const read = yaml.isScalar(n) ? this.scalar(n, path) :
        yaml.isMap(n)             ? this.mapping(n, path) :
        yaml.isSeq(n)             ? this.list(n, path) :
        yaml.isPair(n)            ? this.pairs([n], path) :
                                    this.kindProblem(NO_FORM, path);
    this.open.delete(n);
    if ('value' in read) this.built.set(n, read.value);
    return read;
  }

  private scalar(n: yaml.Scalar, path: PropertyKey[]): BlockDataRead {
    const kind = this.scalarKind(n);
    if (kind) return this.kindProblem(kind, path);
    const v = n.value;
    if (typeof v !== 'number') return {value: v};
    const at = dataPathText(path);
    if (!Number.isFinite(v)) {
      return {
        problem: `holds a number that is not finite at '${at}'${NO_JSON}`,
        fix: AS_TEXT,
      };
    }
    // The text push writes for the number is JSON.stringify's, which the next
    // pull writes into the file, so the number must keep its written value.
    const exact = typeof n.source === 'string' ?
        writtenValue(n.source, n.format) :
        undefined;
    if (exact === undefined || exact === decimalValue(String(v))) {
      return {value: v};
    }
    const written = writtenText(n, this.text) || String(n.source);
    return {
      problem: `holds the number ${
          n.tag ? `${this.tagText(n.tag)} ${written}` : written} at '${at}', ${
          this.stored ? 'which kcmd reads as' : 'which push writes as'} ${
          JSON.stringify(v)}`,
      fix: n.tag ? 'quote it with no tag to keep its digits' :
                   'quote it to keep its digits',
    };
  }

  private list(n: yaml.YAMLSeq, path: PropertyKey[]): BlockDataRead {
    const kind = this.tagKind(n, `${CORE}seq`);
    if (kind) return this.kindProblem(kind, path);
    const out: unknown[] = [];
    for (const [i, item] of n.items.entries()) {
      const read = this.value(item, [...path, i]);
      if (!('value' in read)) return read;
      out.push(read.value);
    }
    return {value: out};
  }

  private mapping(n: yaml.YAMLMap, path: PropertyKey[]): BlockDataRead {
    const kind = this.tagKind(n, `${CORE}map`);
    if (kind) return this.kindProblem(kind, path);
    return this.pairs(n.items, path);
  }

  // The object the pairs `items` build, as yaml builds a mapping's value:
  // keys in the order they come, a key set again keeping its first place and
  // its last value, and the keys a merge key merges at its place, each only
  // when no earlier pair has it, the first source first. An own key set after
  // a merge takes its value. Only the value each key ends with is read, so a
  // value a later pair replaces is not judged, as the document's value does
  // not hold it.
  private pairs(items: readonly unknown[], path: PropertyKey[]):
      BlockDataRead {
    const entries = this.entries(items, path, new Set());
    if (!(entries instanceof Map)) return entries;
    const out: Record<string, unknown> = {};
    for (const [key, node] of entries) {
      const read = this.value(node, [...path, key]);
      if (!('value' in read)) return read;
      out[key] = read.value;
    }
    return {value: out};
  }

  // The keys the pairs `items` give, in order, each with the node of the value
  // it ends with (see pairs), or the first problem with a key. `merging`
  // holds the mappings being merged, so a mapping that merges itself is
  // refused.
  private entries(
      items: readonly unknown[], path: PropertyKey[],
      merging: Set<unknown>): Map<string, unknown>|BlockDataProblem {
    const entries = new Map<string, unknown>();
    for (const pair of items) {
      if (!yaml.isPair(pair)) return this.kindProblem(NO_FORM, path);
      if (isMergeKey(this.document, pair.key)) {
        const source = resolved(this.document, pair.value);
        for (const item of yaml.isSeq(source) ? source.items : [source]) {
          const from = resolved(this.document, item);
          if (!yaml.isMap(from) || merging.has(from)) {
            return this.kindProblem(NO_FORM, path);
          }
          const kind = this.tagKind(from, `${CORE}map`);
          if (kind) return this.kindProblem(kind, path);
          merging.add(from);
          const merged = this.entries(from.items, path, merging);
          merging.delete(from);
          if (!(merged instanceof Map)) return merged;
          for (const [k, node] of merged) {
            if (!entries.has(k)) entries.set(k, node);
          }
        }
        continue;
      }
      const key = this.keyOf(pair.key, path);
      if (!('key' in key)) return key;
      if (key.key === '__proto__') {
        const at = dataPathText(path);
        return {
          problem: `has a '__proto__' key${at ? ` in '${at}'` : ''}, which ` +
              `kcmd does not take`,
          fix: 'rename it',
        };
      }
      entries.set(key.key, pair.value);
    }
    return entries;
  }

  // The string key `node` holds, at the mapping at `path`, or the problem
  // with it. A key is a string when the document's YAML version reads it as
  // one; any tag but none, `!` or !!str, and a plain timestamp, refuse it. A
  // message shows the key as written, its tag or alias included.
  keyOf(node: unknown, path: PropertyKey[]): {key: string}|BlockDataProblem {
    const k = resolved(this.document, node);
    const shown = yaml.isAlias(node) ? `*${node.source}` :
        yaml.isNode(k) && k.tag ?
        `${this.tagText(k.tag)} ${writtenText(k, this.text)}`.trim() :
        writtenText(k, this.text);
    const at = dataPathText(path);
    const refused = (words: string): BlockDataProblem => ({
      problem: `has ${shown ? `the key ${shown}` : 'an empty key'}${
          at ? ` in '${at}'` : ''}, which YAML reads as ${words}`,
      fix: 'write the key as a quoted string with no tag',
    });
    if (k === null || k === undefined) return refused('null');
    if (yaml.isMap(k)) return refused('a mapping');
    if (yaml.isSeq(k)) return refused('a list');
    if (!yaml.isScalar(k)) return refused(NO_FORM.words);
    const tag = k.tag;
    const v = k.value;
    if (tag && tag !== '!' && tag !== `${CORE}str`) {
      const kind = TAG_KINDS[tag];
      if (kind && tag !== `${CORE}merge`) return refused(kind.words);
      const test = SCALAR_TAGS[tag];
      return refused(
          test?.(v) ? typeWords(v) : `a value tagged ${this.tagText(tag)}`);
    }
    if (!tag && k.type === yaml.Scalar.PLAIN &&
        typeof k.source === 'string' && YAML11_TIMESTAMP.test(k.source)) {
      return refused('a date');
    }
    if (typeof v === 'string') return {key: v};
    return refused(typeWords(v));
  }
}

// What a key message calls a scalar value that is not a string.
function typeWords(v: unknown): string {
  return v === null                ? 'null' :
      typeof v === 'number'        ? 'a number' :
      typeof v === 'boolean'       ? 'a boolean' :
                                     NO_FORM.words;
}

/**
 * The JSON value of `node`, a node of `document` parsed from `text`, at
 * `path` under the data of an extension block of a 0.3.0 model, or its first
 * problem. `stored` marks data pull reads from Knowledge Catalog.
 */
export function blockDataValue(
    document: yaml.Document, text: string, node: unknown,
    path: PropertyKey[] = [], stored = false): BlockDataRead {
  return new Reader(document, text, stored).value(node, path);
}

/**
 * The string key `node` holds in the data of an extension block, as
 * blockDataValue reads a key, or the problem with it.
 */
export function blockDataKey(
    document: yaml.Document, text: string, node: unknown,
    path: PropertyKey[] = []): {key: string}|BlockDataProblem {
  return new Reader(document, text).keyOf(node, path);
}

/**
 * The data of an extension block of a 0.3.0 model: the JSON mapping of
 * `node`, the block's `data` node in `document`, parsed from `text`, or the
 * first problem. `present` says whether the block sets `data`. Data that is
 * not a mapping is refused with the schema's words for a value of the wrong
 * type, which are the same in both reads: "is a list", "is missing", "is
 * empty", "is a date", "is a set", "is a value tagged !foo".
 */
export function blockData(
    document: yaml.Document, text: string, present: boolean,
    node: unknown): BlockDataRead {
  if (!present) return shape('missing');
  return new Reader(document, text).data(node);
}

// The problem with `data` itself when it is `words`.
function shape(words: string): BlockDataProblem {
  return {problem: `is ${words}`, fix: 'it takes a mapping', shape: true};
}

// The value a number is written with, as decimalValue gives it, from `source`,
// the text of a YAML number scalar, read with a tag of `format`, as the yaml
// package's int and float tags give it: 'HEX', 'OCT' and 'BIN' for an integer
// in base 16, 8 and 2, 'TIME' for a YAML 1.1 base-60 number such as 1:30.5,
// and none for a decimal. YAML 1.1 allows `_` between digits. Undefined for a
// text of another form.
function writtenValue(source: string, format: string|undefined):
    string|undefined {
  const negative = source.startsWith('-');
  const body = source.replace(/^[-+]/, '').replace(/_/g, '');
  const radix: Record<string, string> = {HEX: '0x', OCT: '0o', BIN: '0b'};
  try {
    if (format !== undefined && format in radix) {
      // A YAML 1.1 octal integer starts with 0 and YAML 1.2's with 0o.
      const digits = format === 'OCT' ? body.replace(/^0o?/, '') :
                                        body.slice(2);
      return decimal(
          negative, BigInt(`${radix[format]}${digits || '0'}`).toString(), 0);
    }
    if (format === 'TIME') {
      const parts = body.split(':');
      const [whole, fraction = ''] = parts.pop()!.split('.');
      let n = 0n;
      for (const part of [...parts, whole]) n = n * 60n + BigInt(part || '0');
      return decimal(negative, `${n}${fraction}`, -fraction.length);
    }
  } catch {
    return undefined;
  }
  return decimalValue(`${negative ? '-' : ''}${body}`);
}

// The value of `text`, a decimal number with an optional sign, fraction and
// exponent, as decimal writes it. Undefined when `text` is not one.
function decimalValue(text: string): string|undefined {
  const m = /^([-+]?)(\d*)(?:\.(\d*))?(?:[eE]([-+]?\d+))?$/.exec(text);
  if (!m || !(m[2] || m[3])) return undefined;
  const fraction = m[3] ?? '';
  return decimal(
      m[1] === '-', `${m[2]}${fraction}`, Number(m[4] ?? 0) - fraction.length);
}

// The number `digits`, a string of decimal digits, times ten to the power
// `exponent`, negated when `negative`, written one way for each value: a
// sign, the digits with no zero at either end, `e` and the exponent, and 0 for
// zero of either sign.
function decimal(negative: boolean, digits: string, exponent: number): string {
  let start = 0;
  let end = digits.length;
  while (start < end && digits[start] === '0') start++;
  if (start === end) return '0';
  while (digits[end - 1] === '0') end--;
  return `${negative ? '-' : ''}${digits.slice(start, end)}e${
      exponent + digits.length - end}`;
}
