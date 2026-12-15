// The checks kcmd makes on the data of an extension block of a 0.3.0 model,
// `nonportable_extensions[].data`. The data is the value kcmd's YAML library
// reads for `data`, as it reads the rest of the file (Fei, 2026-10-05 and
// 2026-12-15). kcmd checks four things and nothing else:
//
// 1. `data` is a mapping (spec.md:762, :768).
// 2. Every value under it is a JSON value (spec.md:770, :776, :1059). A date,
//    binary data, a set, an ordered mapping, a merge key read as a value and
//    a number that is not finite are refused.
// 3. A number keeps the value it is written with as a double, since
//    Knowledge Catalog stores doubles (decision 2026-12-13 ~08:08Z).
// 4. No key is `__proto__` (decisions 2026-10-05 and 2026-12-11 ~01:10Z).
//
// The load, `kcmd profiles`, import and pull all check block data here.

import * as yaml from 'yaml';

import {isMergeKey, resolved} from './yaml_options';

// A problem with the data of a block, as a message writes it after "'data' of
// entry N of 'nonportable_extensions' ": what is wrong (`problem`) and how to
// fix it (`fix`). `shape` marks a problem with `data` itself, which a message
// writes as the schema writes a value of the wrong type, with no full stop.
export interface BlockDataProblem {
  problem: string;
  fix: string;
  shape?: true;
}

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

// Where `path`, keys and list positions, points in the data of a block, as
// messages write it: keys joined by dots and positions in brackets, as in
// a.b[0]. A key that is empty or holds a dot, a bracket or a quote is written
// in brackets and double quotes, as in a[""] or a["it's"].
function dataPathText(path: readonly PropertyKey[]): string {
  return path.reduce<string>((text, seg) => {
    const key = String(seg);
    return typeof seg === 'number'        ? `${text}[${seg}]` :
        key === '' || /[.[\]'"]/.test(key) ? `${text}[${JSON.stringify(key)}]` :
        text                               ? `${text}.${key}` :
                                             key;
  }, '');
}

const AS_TEXT = 'quote it with no tag to keep it as text';

// Whether `v` is a mapping as JSON holds one, and not an object of another
// kind such as a date or a set.
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) &&
      [Object.prototype, null].includes(Object.getPrototypeOf(v));
}

// How a message names a value that is not a JSON value, and how to rewrite
// it so that it loads. The library gives a Date, a Uint8Array, a Set or a Map
// only for the dates, `!!binary`, `!!set` and `!!omap` of a `%YAML 1.1`
// document, and a Symbol for its `!!merge "<<"` value.
function kindOf(v: unknown): {words: string; fix: string} {
  if (v instanceof Date) return {words: 'a date', fix: AS_TEXT};
  if (v instanceof Uint8Array) return {words: 'binary data', fix: AS_TEXT};
  if (v instanceof Set) {
    return {
      words: 'a set',
      fix: 'remove the tag to write it as a plain mapping',
    };
  }
  if (v instanceof Map) {
    return {
      words: 'an ordered mapping',
      fix: 'remove the tag to write it as a plain list',
    };
  }
  if (typeof v === 'symbol') return {words: 'a merge key', fix: AS_TEXT};
  return {words: 'a value of another kind', fix: AS_TEXT};
}

// Rules 2 and 4 on `v`, at `path` under the data.
function valueProblem(v: unknown, path: PropertyKey[]): BlockDataProblem|
    undefined {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') {
    return undefined;
  }
  const at = dataPathText(path);
  if (typeof v === 'number') {
    return Number.isFinite(v) ? undefined : {
      problem: `holds a number kcmd reads as ${v} at '${at}', which JSON ` +
          `cannot hold`,
      fix: AS_TEXT,
    };
  }
  if (Array.isArray(v)) {
    for (const [i, item] of v.entries()) {
      const problem = valueProblem(item, [...path, i]);
      if (problem) return problem;
    }
    return undefined;
  }
  if (isPlainObject(v)) {
    for (const [key, item] of Object.entries(v)) {
      if (key === '__proto__') {
        return {
          problem: `has a '__proto__' key${at ? ` in '${at}'` : ''}, which ` +
              `kcmd does not take`,
          fix: 'rename it',
        };
      }
      const problem = valueProblem(item, [...path, key]);
      if (problem) return problem;
    }
    return undefined;
  }
  const {words, fix} = kindOf(v);
  return {problem: `holds ${words} at '${at}', which JSON cannot hold`, fix};
}

// Rule 3 on `n`, a scalar at `path` under the data. `stored` marks data pull
// reads from Knowledge Catalog, which another writer may have stored.
function numberProblem(
    n: yaml.Scalar, path: PropertyKey[], stored: boolean): BlockDataProblem|
    undefined {
  const v = n.value;
  if (typeof v !== 'number' || !Number.isFinite(v) ||
      typeof n.source !== 'string') {
    return undefined;
  }
  const written = writtenValue(n.source, n.format);
  if (written === undefined || written === decimalValue(String(v))) {
    return undefined;
  }
  return {
    problem: `holds the number ${n.source} at '${dataPathText(path)}', ${
        stored ? 'which kcmd reads as' : 'which push writes as'} ${
        JSON.stringify(v)}`,
    // A number with a tag stays a number when quoted.
    fix: n.tag ? 'quote it with no tag to keep its digits' :
                 'quote it to keep its digits',
  };
}

// Rule 3 on the nodes under `node`, the node of the data in `document`: the
// first number whose written text has another value than its double. An alias
// is read as the node it names, and the mappings a merge key merges as part
// of the mapping that merges them, so a merged number is checked even when an
// own key replaces it. Each node is read once.
function inexactNumber(
    document: yaml.Document, node: unknown, stored: boolean):
    BlockDataProblem|undefined {
  const seen = new Set<unknown>();
  const visit = (n: unknown, path: PropertyKey[]): BlockDataProblem|
      undefined => {
    n = resolved(document, n);
    if (seen.has(n)) return undefined;
    seen.add(n);
    if (yaml.isScalar(n)) return numberProblem(n, path, stored);
    // Each node under `n`, with its path.
    const children: Array<[unknown, PropertyKey[]]> = [];
    if (yaml.isSeq(n)) {
      n.items.forEach((item, i) => children.push([item, [...path, i]]));
    } else if (yaml.isMap(n) || yaml.isPair(n)) {
      const pairs = yaml.isPair(n) ? [n] : n.items;
      // The name of each own key, none for a merge key, and the last pair
      // that sets it. Of a key set twice, as JSON text may set one, the last
      // value is the one read.
      const names = pairs.map(({key}) => {
        if (isMergeKey(document, key)) return undefined;
        const k = resolved(document, key);
        return yaml.isScalar(k) ? String(k.value ?? '') : String(k);
      });
      const last = new Map(names.map((name, i) => [name, i]));
      pairs.forEach(({value}, i) => {
        const name = names[i];
        if (name === undefined) {
          const merged = resolved(document, value);
          for (const source of yaml.isSeq(merged) ? merged.items : [merged]) {
            children.push([source, path]);
          }
        } else if (last.get(name) === i) {
          children.push([value, [...path, name]]);
        }
      });
    }
    for (const [child, at] of children) {
      const problem = visit(child, at);
      if (problem) return problem;
    }
    return undefined;
  };
  return visit(node, []);
}

/**
 * The first problem with the data of an extension block of a 0.3.0 model, or
 * undefined. `data` is the value kcmd's YAML library reads for it and
 * `present` whether the block sets `data`. `node` is the node of the data in
 * `document`, the YAML document the value was read from, whose number texts
 * rule 3 reads. `stored` marks data pull reads from Knowledge Catalog, so a
 * message about a number says what kcmd reads it as rather than what push
 * writes.
 */
export function blockDataProblem(
    data: unknown, present: boolean, document: yaml.Document, node: unknown,
    stored = false): BlockDataProblem|undefined {
  if (!present || !isPlainObject(data)) {
    const words = !present ? 'missing' :
        data === null || Array.isArray(data) ||
            ['string', 'number', 'boolean'].includes(typeof data) ?
                             described(data) :
                             kindOf(data).words;
    return {problem: `is ${words}`, fix: 'it takes a mapping', shape: true};
  }
  return valueProblem(data, []) ?? inexactNumber(document, node, stored);
}

// The value `source`, the text of a number scalar read with a tag of
// `format`, is written with, as decimalValue gives it. Only the forms the
// YAML 1.2 core schema reads are decoded: decimal, `0x` and `0o`. A form only
// a `%YAML 1.1` document reads as a number (`010` as octal, `0b`, `_` between
// digits, base 60) keeps the number the library reads, as on main (Fei,
// 2026-10-05). Undefined for such a form.
function writtenValue(source: string, format: string|undefined):
    string|undefined {
  if (/^(?:0x[0-9a-fA-F]+|0o[0-7]+)$/.test(source)) {
    return decimal(false, BigInt(source).toString(), 0);
  }
  return format === 'OCT' ? undefined : decimalValue(source);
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
