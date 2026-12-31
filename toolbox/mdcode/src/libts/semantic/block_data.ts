// The checks kcmd makes on the data of an extension block of a 0.3.0 model,
// `nonportable_extensions[].data`. The data is the value kcmd's YAML library
// reads for `data`, as it reads the rest of the file. kcmd checks four things
// and nothing else:
//
// 1. `data` is a mapping (spec.md:762, :768).
// 2. Every value under it is a JSON value (spec.md:770, :776, :1059).
// 3. A number value written under `data` is refused when the text push
//    writes for it has another value than the text written, so the data
//    keeps its meaning (spec.md:755; decision 2026-12-13 ~08:08Z). Keys are
//    the library's reading.
// 4. No key is `__proto__`, since JavaScript and zod would drop the key
//    silently (Fei, 2026-10-05, confirmed 2026-12-15).
//
// The spec uses no YAML directive, tag, anchor, alias or merge key, and says
// to quote defensively (spec.md:778-788). Those features are the library's
// reading, as on main (Fei, 2026-10-05 and 2026-12-15).
//
// The load, `kcmd profiles`, import and pull all check block data here.

import * as yaml from 'yaml';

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

// A control character, U+2028 or U+2029, each of which a message writes as an
// escape so that it stays on one line.
const CONTROL = /[\p{Cc}\u2028\u2029]/u;

// `key` in double quotes as JSON writes it, with each CONTROL character
// written as an escape.
function jsonKey(key: string): string {
  return JSON.stringify(key).replace(
      new RegExp(CONTROL.source, 'gu'),
      c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * `key` as a message names it: in single quotes, or in double quotes as JSON
 * writes it when it holds a CONTROL character, so the message stays on one
 * line.
 */
export function keyText(key: string): string {
  return CONTROL.test(key) ? jsonKey(key) : `'${key}'`;
}

// Where `path`, keys and list positions, points in the data of a block, as
// messages write it: keys joined by dots and positions in brackets, as in
// a.b[0]. A key that is empty or holds a dot, a bracket, a quote or a CONTROL
// character is written in brackets as jsonKey writes it, as in a[""],
// a["it's"] or a["x\ny"], so the path stays on one line.
function dataPathText(path: readonly PropertyKey[]): string {
  return path.reduce<string>((text, seg) => {
    const key = String(seg);
    return typeof seg === 'number'        ? `${text}[${seg}]` :
        key === '' || /[.[\]'"]/.test(key) || CONTROL.test(key) ?
                                             `${text}[${jsonKey(key)}]` :
        text                               ? `${text}.${key}` :
                                             key;
  }, '');
}

// Whether `v` is a mapping as JSON holds one, and not an object of another
// kind such as a date or a set.
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) &&
      [Object.prototype, null].includes(Object.getPrototypeOf(v));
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
      fix: 'quote it to keep it as text',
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
  return {
    problem: `holds a value JSON cannot hold at '${at}'`,
    fix: 'write it as a JSON value, such as a quoted string',
  };
}

// Rule 3 on `n`, a scalar at `path` under the data: compares the value its
// text is written with and the value of the text push writes for its number,
// JSON.stringify's. `stored` marks data pull reads from Knowledge Catalog,
// which pull then writes into a file.
function numberProblem(
    n: yaml.Scalar, path: PropertyKey[], stored: boolean): BlockDataProblem|
    undefined {
  const v = n.value;
  if (typeof v !== 'number' || typeof n.source !== 'string' ||
      !numberSourceLosesPrecision(n.source, v)) {
    return undefined;
  }
  return {
    problem: `holds the number ${n.source} at '${dataPathText(path)}', ${
        stored ? 'which pull writes as' : 'which push writes as'} ${
        JSON.stringify(v)}`,
    // The string form loads as the text written, with or without a tag.
    fix: `write it as the string ${JSON.stringify(n.source)}`,
  };
}

// Rule 3 on the values written under `n`, at `path` under the data: the
// first number refused (see numberProblem). A key is named by its written
// text and is not checked. An alias is not followed, and a merge key is a
// pair like any other (see the YAML features above).
function inexactNumber(n: unknown, path: PropertyKey[], stored: boolean):
    BlockDataProblem|undefined {
  if (yaml.isScalar(n)) return numberProblem(n, path, stored);
  if (yaml.isSeq(n)) {
    for (const [i, item] of n.items.entries()) {
      const problem = inexactNumber(item, [...path, i], stored);
      if (problem) return problem;
    }
    return undefined;
  }
  if (!yaml.isMap(n) && !yaml.isPair(n)) return undefined;
  for (const {key, value} of yaml.isPair(n) ? [n] : n.items) {
    const name =
        yaml.isScalar(key) ? String(key.source ?? key.value) : String(key);
    const problem = inexactNumber(value, [...path, name], stored);
    if (problem) return problem;
  }
  return undefined;
}

/**
 * The first problem with the data of an extension block of a 0.3.0 model, or
 * undefined. `data` is the value kcmd's YAML library reads for it and
 * `present` whether the block sets `data`. `node` is the node `data` is
 * written as in the block, whose number values rule 3 reads, or undefined.
 * `stored` marks data pull reads from Knowledge Catalog, so a message about a
 * number says what pull writes rather than what push writes.
 */
export function blockDataProblem(
    data: unknown, present: boolean, node: unknown,
    stored = false): BlockDataProblem|undefined {
  if (!present || !isPlainObject(data)) {
    const words = !present ? 'missing' :
        data === null || Array.isArray(data) ||
            ['string', 'number', 'boolean'].includes(typeof data) ?
                             described(data) :
                             'a value JSON cannot hold';
    return {problem: `is ${words}`, fix: 'it takes a mapping', shape: true};
  }
  return valueProblem(data, []) ?? inexactNumber(node, [], stored);
}

/**
 * Returns true when `source`, the raw YAML scalar text of finite JS number
 * `value`, represents a different exact numeric value than `String(value)`.
 */
export function numberSourceLosesPrecision(
    source: string, value: number): boolean {
  if (!Number.isFinite(value)) return false;
  const written = writtenValue(source);
  return written !== undefined && written !== decimalValue(String(value));
}

// The value `source`, the text of a number scalar, is written with, as
// decimalValue gives it, when it is in a form the YAML 1.2 core schema reads
// as a number: decimal, `0x` or `0o`. Undefined for any other text, whose
// number is the library's reading.
function writtenValue(source: string): string|undefined {
  if (/^(?:0x[0-9a-fA-F]+|0o[0-7]+)$/.test(source)) {
    return decimal(false, BigInt(source).toString(), 0);
  }
  return decimalValue(source);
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
