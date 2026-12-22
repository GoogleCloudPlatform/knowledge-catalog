// Tests that kcmd import changes only the parts of a file it changes, over
// generated files (import_model.ts and yaml_update.ts). Each file is written
// in one style and goes through one change; the parts the change leaves must
// come back byte for byte.

import {expect, test} from 'bun:test';
import * as yaml from 'yaml';

import {importSemanticModelYaml} from '../../../src/libts/semantic/import_model';
import {pinOssie03, withOssie03} from '../ossie03';

pinOssie03('1');

// How a generated file is written. Every file has a comment above each item
// and after each line, a blank line above each item, and mixed quoting.
interface Style {
  seqIndent: number;  // From a key to the `-` of its list.
  block: boolean;  // SQL with a `(` and text of several lines as `|-` blocks.
  chomp: string;  // The chomping indicator of a block of several lines.
  // A line of spaces after the first `(` or line break of a block, and one
  // deeper than the block after the last line of text of several lines.
  spaces: boolean;
  flow: boolean;  // Expressions as flow mappings, an entry to a line.
  // With flow, `ai_context` in flow too, and each `}` or `]` on the line of
  // the entry before it.
  tight: boolean;
  // With flow, the first item of each list of several items on the line of
  // its `[`, and the `]` on a line of its own.
  open: boolean;
  nl: string;
  exprFirst: boolean;  // `expression` before `dialect` in a dialect entry.
  // SQL and a string `ai_context` under their key and a comment, over two
  // lines if they have a space. With flow, each flow expression goes under
  // its key and a comment too, and with anchor, each alias.
  nextLine: boolean;
  empty: boolean;  // A null value as nothing after its key.
  // A space inside each empty flow collection, or a comment on a line of its
  // own inside it.
  emptyFlow: '' | 'space' | 'comment';
  // Each mapping in a list on the line after its `-`, with its keys one
  // column in.
  dashAlone: boolean;
  // A comment deeper than each list item's `-` after the item, and a line of
  // spaces under the comment above each list item.
  deep: boolean;
  // An anchor on each string expression, and on each mapping and text of
  // several lines that repeats, which repeats as an alias.
  anchor: boolean;
}
const STYLE: Style = {
  seqIndent: 2, block: false, chomp: '-', spaces: false, flow: false,
  tight: false, open: false, nl: '\n', exprFirst: false, nextLine: false,
  empty: false, emptyFlow: '', dashAlone: false, anchor: false, deep: false,
};

const isObj = (v: any) => v !== null && typeof v === 'object';
const full = (v: any) => isObj(v) && Object.keys(v).length > 0;

// `value` as YAML in style `s`. Every comment is different.
function write(value: any, s: Style): string {
  const out: string[] = [];
  let n = 0;
  let q = 0;
  const pad = (c: number) => ' '.repeat(c);
  const after = () => `  # t${n++}`;
  const above = (c: number) => out.push('', `${pad(c)}# o${n++}`);
  // Plain, single-quoted and double-quoted in turn.
  const scalar = (v: any, inFlow: boolean): string => {
    const style = q++ % 3;
    if (typeof v !== 'string' || v.includes('\n') || style === 2) {
      return JSON.stringify(v);
    }
    if (style === 1) return `'${v.replaceAll("'", "''")}'`;
    const plain = yaml.stringify(v, {lineWidth: 0}).trimEnd();
    return inFlow && /[,[\]{}]/.test(plain) ? JSON.stringify(v) : plain;
  };
  const order = (v: any) =>
      s.exprFirst && 'dialect' in v ? {expression: v.expression, ...v} : v;
  // Each mapping and text of several lines that `value` holds twice, with the
  // anchor it gets.
  const seen = new Map<string, number>();
  const anchors = new Map<string, string>();
  const repeats = (v: any) => full(v) && !Array.isArray(v) ||
      typeof v === 'string' && v.includes('\n');
  const scan = (v: any) => {
    if (repeats(v)) seen.set(canonical(v), (seen.get(canonical(v)) ?? 0) + 1);
    if (isObj(v)) Object.values(v).forEach(scan);
  };
  scan(value);
  const flow = (v: any): string => Array.isArray(v) ?
      `[${v.map(flow).join(', ')}]` :
      isObj(v) ? `{${
                     Object.entries(order(v))
                         .map(([k, x]) => `${k}: ${flow(x)}`)
                         .join(', ')}}` :
                 scalar(v, true);
  // `v` as a flow collection over several lines with its entries at column
  // `c`. The `}` or `]` and then `close` end the last entry's line. A list's
  // items are one line each.
  const tight = (v: any, c: number, close = ''): string[] => {
    const seq = Array.isArray(v);
    const entries = Object.entries(v);
    const lines = [seq ? '[' : '{'];
    entries.forEach(([k, x], i) => {
      const end = i < entries.length - 1 ? ',' : (seq ? ']' : '}') + close;
      const lead = pad(c) + (seq ? '' : `${k}: `);
      if (!seq && full(x)) {
        const [first, ...rest] = tight(x, c + 2, end);
        lines.push(lead + first + after(), ...rest);
      } else {
        lines.push(lead + flow(x) + end + after());
      }
    });
    return lines;
  };
  // Writes `v` after `head`, which ends in `:` or `-` at column `c`.
  const val = (head: string, v: any, c: number, inner: number, key = '') => {
    const expr = key === 'expression';
    const anchor = s.anchor && repeats(v) && (seen.get(canonical(v)) ?? 0) > 1 ?
        canonical(v) : undefined;
    if (s.flow && s.tight && (expr || key === 'ai_context') && full(v) &&
        !Array.isArray(v)) {
      const [first, ...rest] = tight(v, inner);
      out.push(`${head} ${first}${after()}`, ...rest);
    } else if (s.flow && expr && full(v) && !Array.isArray(v)) {
      // `{` and `[` end their lines, and each entry has a line. With
      // nextLine, the `{` is under the key and a comment.
      const at = s.nextLine ? inner : c;
      if (s.nextLine) {
        out.push(head + after(), '', `${pad(at)}# u${n++}`,
                 `${pad(at)}{${after()}`);
      } else {
        out.push(`${head} {${after()}`);
      }
      for (const [k, x] of Object.entries(v) as Array<[string, any[]]>) {
        const open = s.open && x.length > 1;
        const line = (y: any, i: number) =>
            `${flow(y)}${i < x.length - 1 ? ',' : ''}${after()}`;
        out.push(`${pad(at + 2)}${k}: [${open ? line(x[0], 0) : after()}`);
        x.forEach((y, i) => (i > 0 || !open) &&
                      out.push(`${pad(at + 4)}${line(y, i)}`));
        out.push(`${pad(at + 2)}]`);
      }
      out.push(`${pad(at)}}${after()}`);
    } else if (!full(v) && isObj(v) && s.emptyFlow === 'comment') {
      const [open, close] = flow(v);
      out.push(`${head} ${open}`, `${pad(inner)}# i${n++}`,
               `${pad(c)}${close}${after()}`);
    } else if (!full(v) && isObj(v)) {
      const [open, close] = flow(v);
      out.push(`${head} ${open}${s.emptyFlow ? ' ' : ''}${close}${after()}`);
    } else if (v === null && s.empty) {
      out.push(head + after());
    } else if (anchor && anchors.has(anchor) && s.nextLine) {
      out.push(head + after(), '', `${pad(inner)}# u${n++}`,
               `${pad(inner)}*${anchors.get(anchor)}${after()}`);
    } else if (anchor && anchors.has(anchor)) {
      out.push(`${head} *${anchors.get(anchor)}${after()}`);
    } else if (Array.isArray(v)) {
      out.push(head + after());
      for (const x of v) item(x, c + s.seqIndent);
    } else if (isObj(v)) {
      if (anchor) anchors.set(anchor, `m${anchors.size}`);
      out.push(head + (anchor ? ` &${anchors.get(anchor)}` : '') + after());
      pairs(order(v), c + 2);
    } else if (s.nextLine && (expr || key === 'ai_context')) {
      const text = scalar(v, false);
      const cut = text.indexOf(' ', text.length >> 1);
      out.push(head + after(), '', `${pad(inner)}# u${n++}`,
               ...(cut < 0 ? [] : [pad(inner) + text.slice(0, cut)]),
               `${pad(inner)}${text.slice(cut + 1)}${after()}`);
    } else if (s.block && /[(\n]/.test(v)) {
      // With `|+`, the blank line above the next key is the text's last line
      // break.
      const text =
          s.spaces ? v.replace(/\(|\n/, (m: string) => `${m.trim()}\n  \n`) : v;
      out.push(`${head} |${v.includes('\n') ? s.chomp : '-'}${after()}`,
               ...text.split('\n').map((l: string) => l && pad(inner) + l),
               ...s.spaces && v.includes('\n') ? [pad(inner + 2)] : []);
    } else {
      const name = anchor ? `m${anchors.size}` :
          s.anchor && expr && typeof v === 'string' ? `s${n}` : '';
      if (anchor) anchors.set(anchor, name);
      out.push(`${head} ${name && `&${name} `}${scalar(v, false)}${after()}`);
    }
  };
  const item = (v: any, c: number) => {
    above(c);
    if (s.deep) out.push(pad(c + 2));
    if (full(v) && !Array.isArray(v) && s.dashAlone) {
      out.push(`${pad(c)}-${after()}`);
      pairs(order(v), c + 1);
    } else if (full(v) && !Array.isArray(v)) {
      pairs(order(v), c + 2, `${pad(c)}- `);
    } else {
      val(`${pad(c)}-`, v, c, c + 2);
    }
    if (s.deep) out.push(`${pad(c + 2)}# d${n++}`);
  };
  const pairs = (v: any, c: number, dash?: string) => {
    Object.entries(v).forEach(([k, x], i) => {
      if (i > 0 || !dash) above(c);
      val(`${i === 0 && dash ? dash : pad(c)}${k}:`, x, c, c + 2, k);
    });
  };
  out.push('# header', '');
  pairs(value, 0);
  out.push('# end of file', '');
  return out.join(s.nl);
}

// Lines of a text that a node import changed takes up.
interface Side {
  text: string;
  starts: number[];
  /** Lines of removed items and their comments, which may go. */
  gone: Set<number>;
  /** Lines of changed or added nodes, whose comments must stay. */
  changed: Set<number>;
  /** Lines inside a flow collection written again, whose comment may go. */
  dropped: Set<number>;
  /**
   * Lines whose comment follows a flow collection written again, with the key
   * on the line where that collection starts.
   */
  ends: Map<number, string>;
  /** Where each new flow item starts and ends. */
  added: number[][];
}
const side = (text: string): Side => ({
  text,
  starts: [0, ...[...text.matchAll(/\n/g)].map(m => m.index! + 1)],
  gone: new Set(),
  changed: new Set(),
  dropped: new Set(),
  ends: new Map(),
  added: [],
});
const lineOf = (s: Side, p: number) =>
    s.starts.filter(start => start <= p).length - 1;
const lineText = (s: Side, i: number) =>
    s.text.slice(s.starts[i], s.starts[i + 1] ?? s.text.length);
const before = (s: Side, p: number) => s.text.slice(s.starts[lineOf(s, p)], p);
const mark = (set: Set<number>, [a, b]: number[]) => {
  for (let i = a; i <= b; i++) set.add(i);
};
const isBlank = (line: string) => line.trim() === '';
const isComment = (line: string) => /^\s*#/.test(line);
const keyOn = (s: Side, i: number) =>
    /^\s*(?:-\s+)?([\w"']+)\s*:/.exec(lineText(s, i))?.[1] ?? '';
const canonical = (v: unknown) => JSON.stringify(
    v, (_, x) => isObj(x) && !Array.isArray(x) ?
        Object.fromEntries(Object.entries(x).sort(([a], [b]) => a < b ? -1 : 1)) :
        x);
const RENAMED: Record<string, string> = {
  datasets: 'entities',
  entities: 'datasets',
};
const keyOf = (p: any) => String(p.key.value);

function startOf(node: any, item: any): number {
  if (yaml.isPair(item)) return (item.key as any).range[0];
  if (node.flow) return item.range[0];
  const dashes = node.srcToken.items.flatMap(
      (t: any) => t.start.filter((s: any) => s.type === 'seq-item-ind'));
  return dashes[node.items.indexOf(item)].offset;
}

// The lines of `item`. Comment lines after a block item at its column or
// less are above the next item, and so are blank lines, but for the text of
// a block scalar that ends the item, such as a line of spaces. The empty lines
// that a block scalar that keeps its line breaks ends in, at any depth, are
// above the next item too.
function span(s: Side, node: any, item: any): number[] {
  const start = startOf(node, item);
  const last = yaml.isPair(item) ? item.value ?? item.key : item;
  let at = last.range[node.flow ? 1 : 2];
  if (!node.flow && isBlank(before(s, at))) at = s.starts[lineOf(s, at)];
  const end = lineOf(s, at - 1);
  const col = before(s, start).length;
  let tail = last;
  while (yaml.isCollection(tail) && tail.items.length > 0) {
    const x: any = tail.items.at(-1);
    tail = yaml.isPair(x) ? x.value : x;
  }
  const kept = /^[|>][0-9]*\+/.test(s.text.slice(tail.range[0]));
  const floor = yaml.isScalar(tail) && /^BLOCK/.test(tail.type ?? '') && !kept ?
      lineOf(s, tail.range![1] - 1) :
      lineOf(s, start);
  let i = end;
  for (; i > floor; i--) {
    const line = lineText(s, i).replace(/\r?\n$/, '');
    if (line.trim() && (!isComment(line) || line.search(/\S/) > col)) break;
  }
  return [lineOf(s, start), node.flow ? end : i];
}

// Marks a removed item. A flow item's line changes. A block item goes with
// its lines and those of the comments and blank lines above it. A first item
// keeps the blank lines above its comments, and takes the blank lines under it.
function removed(s: Side, node: any, i: number) {
  const [a, b] = span(s, node, node.items[i]);
  if (node.flow) return mark(s.changed, [a, b]);
  const start = startOf(node, node.items[i]);
  mark(s.gone, [a, b]);
  if (!isBlank(before(s, start))) return;
  const floor = i > 0 ? span(s, node, node.items[i - 1])[1] : -1;
  const quiet = (k: number) => isBlank(lineText(s, k)) || isComment(lineText(s, k));
  let top = a;
  while (top - 1 > floor && quiet(top - 1)) top--;
  while (i === 0 && top < a && isBlank(lineText(s, top))) top++;
  mark(s.gone, [top, a - 1]);
  const last = s.starts.length - 1;
  for (let k = b + 1; i === 0 && k <= last && isBlank(lineText(s, k)); k++) {
    s.gone.add(k);
  }
}

// Marks the lines of the nodes that differ between `a` in `x` and `b` in
// `y`, and returns whether the two hold the same value. Each problem with the
// style of a changed part goes into `problems`.
function align(
    x: Side, y: Side, a: any, b: any, problems: string[]): boolean {
  // A changed `|+` block scalar and a changed flow collection over several
  // lines are written again. Only their value and a second import are checked.
  // The comments inside the flow collection may go, and the one after it
  // follows its key.
  const [top, bottom] = [lineOf(x, a.range[0]), lineOf(x, a.range[1] - 1)];
  if (/^[|>][0-9]*\+/.test(x.text.slice(a.range[0])) &&
      !(yaml.isScalar(b) && a.value === b.value)) {
    mark(x.changed, [top, bottom]);
  }
  if (yaml.isCollection(a) && a.flow && top < bottom &&
      !(yaml.isCollection(b) && b.flow)) {
    mark(x.dropped, [top, bottom - 1]);
    x.ends.set(bottom, keyOn(x, top));
    return false;
  }
  if (yaml.isScalar(a) && yaml.isScalar(b)) {
    if (a.value === b.value) return true;
    // A changed scalar keeps its quoting and the text around it on its line,
    // but for the commas, brackets and comment that end the line, which a new
    // flow item after it can take.
    const around = (s: Side, n: any) => {
      const line = lineOf(s, n.range[1]);
      if (lineOf(s, n.range[0]) !== line) return undefined;
      const after = lineText(s, line).slice(n.range[1] - s.starts[line])
                        .replace(/[\s,\]}]*(#.*)?\s*$/, '');
      return `${before(s, n.range[0])}|${after}`;
    };
    if (typeof b.value === 'string' && !b.value.includes('\n') &&
        typeof a.value === 'string' && a.type !== b.type ||
        around(x, a) && around(y, b) && around(x, a) !== around(y, b)) {
      problems.push(`style of ${JSON.stringify(a.value)} changed`);
    }
    return false;
  }
  if (!(yaml.isMap(a) && yaml.isMap(b)) && !(yaml.isSeq(a) && yaml.isSeq(b))) {
    return false;
  }
  const as = a.items as any[];
  const bs = b.items as any[];
  const same = (p: any, q: any) => {
    if (yaml.isPair(p)) {
      return keyOf(p) === keyOf(q) || RENAMED[keyOf(p)] === keyOf(q);
    }
    const [pv, qv] = [p.toJSON(), q.toJSON()];
    if (typeof pv?.name === 'string') return pv.name === qv?.name;
    if (typeof pv?.dialect === 'string') {
      return pv.dialect.toUpperCase() === String(qv?.dialect).toUpperCase();
    }
    return canonical(pv) === canonical(qv);
  };
  const pairs: number[][] = [];
  as.forEach((p, i) => {
    const j = bs.findIndex((q, j) => !pairs.some(([, k]) => k === j) && same(p, q));
    if (j >= 0) pairs.push([i, j]);
    else removed(x, a, i);
  });
  // An item whose first key goes moves up onto the `- ` line, with the
  // comments above that key.
  const pulled = !a.flow && yaml.isPair(as[0]) && !pairs.some(([i]) => i === 0) &&
      !isBlank(before(x, startOf(a, as[0])));
  for (const [i, j] of pairs) {
    const [p, q] = [as[i], bs[j]];
    if (pulled && i === pairs[0][0]) {
      const lx = lineOf(x, startOf(a, p));
      const ly = lineOf(y, startOf(b, q));
      [x.changed.add(lx), y.changed.add(ly)];
      const moved = new Set<string>();
      for (let k = lx - 1; k >= 0 && !x.gone.has(k) &&
           (isBlank(lineText(x, k)) || isComment(lineText(x, k)));
           k--) {
        x.changed.add(k);
        if (!isBlank(lineText(x, k))) moved.add(lineText(x, k).trim());
      }
      const indent = (line: string) => line.length - line.trimStart().length;
      for (let k = ly - 1; moved.has(lineText(y, k).trim()); k--) {
        y.changed.add(k);
        if (indent(lineText(y, k)) !== indent(lineText(y, ly))) {
          problems.push('a moved comment is not indented as its `- ` line');
        }
      }
    }
    if (yaml.isPair(p) && keyOf(p) !== keyOf(q)) {
      x.changed.add(lineOf(x, startOf(a, p)));
      y.changed.add(lineOf(y, startOf(b, q)));
    }
    const kept = yaml.isPair(p) ? align(x, y, p.value, q.value, problems) :
                                  align(x, y, p, q, problems);
    if (!kept) {
      mark(x.changed, span(x, a, p));
      mark(y.changed, span(y, b, q));
    }
  }
  bs.forEach((q, j) => {
    if (pairs.some(([, k]) => k === j)) return;
    mark(y.changed, span(y, b, q));
    if (b.flow) {
      y.added.push([startOf(b, q), (yaml.isPair(q) ? q.value : q).range[1]]);
    }
  });
  const touched = pairs.length !== as.length || pairs.length !== bs.length ||
      pairs.some(([i, j]) => canonical(as[i].toJSON()) !==
                     canonical(bs[j].toJSON()));
  return !(touched && a.flow) && as.length > 0 === bs.length > 0;
}

// Each distance from a key to the key or `-` under it, and from a `-` to the
// mapping after it, in `text`.
function widths(s: Side): Set<string> {
  const found = new Set<string>();
  const col = (p: number) => before(s, p).length;
  yaml.visit(yaml.parseDocument(s.text, {keepSourceTokens: true}), {
    Pair: (_, p: any) => {
      const v = p.value;
      if (!yaml.isCollection(v) || v.flow || v.items.length === 0) return;
      const at = startOf(v, v.items[0]);
      const kind = yaml.isMap(v) ? 'map' : 'seq';
      found.add(`${kind} ${col(at) - col(p.key.range[0])}`);
      const first = v.items[0];
      if (yaml.isMap(first) && !first.flow) {
        found.add(`item ${col((first.items[0].key as any).range[0]) - col(at)}`);
      }
    },
  });
  return found;
}

// Each comment of `s`, with its line and the key on the line where the
// token before it starts, if any.
function comments(s: Side) {
  let at = 0;
  let last = 0;
  let close = false;
  return [...new yaml.Lexer().lex(s.text)].flatMap(token => {
    const p = at;
    if (!['\u0002', '\u0018', '\u001f'].includes(token)) at += token.length;
    if (token[0] !== '#') {
      if (token.trim()) [last, close] = [p, token === '}' || token === ']'];
      return [];
    }
    const line = lineOf(s, p);
    const key = keyOn(s, lineOf(s, last));
    return [{token, line, key, close, after: !isBlank(before(s, p)), last}];
  });
}

// What `output` keeps of `input` outside the nodes import changed, and each
// way a changed part leaves the file's style.
function check(input: string, output: string) {
  const x = side(input);
  const y = side(output);
  const problems: string[] = [];
  align(x, y, yaml.parseDocument(input, {keepSourceTokens: true}).contents,
        yaml.parseDocument(output, {keepSourceTokens: true}).contents, problems);
  const rest = (s: Side) => s.starts.map((_, i) => i)
                                .filter(i => !s.gone.has(i) && !s.changed.has(i))
                                .map(i => lineText(s, i));
  const inOut = comments(y);
  // Every comment the generator writes is different.
  const tokens = inOut.map(d => d.token);
  for (const d of new Set(tokens.filter((d, i) => tokens.indexOf(d) !== i))) {
    problems.push(`${d} repeated`);
  }
  for (const c of comments(x)) {
    const d = inOut.find(d => d.token === c.token);
    if (x.gone.has(c.line) || x.dropped.has(c.line)) continue;
    // A comment after a value stays after its key, or after what takes the
    // place of the value it follows, and never follows a new flow item.
    // A comment after a `}` or `]` stays after one, or after the key of a
    // flow collection written again.
    const key = x.ends.get(c.line) ?? c.key;
    const kept = d && (!c.after || d.after &&
        (key === d.key || RENAMED[key] === d.key ||
         (key === '' || c.close && d.close) && y.changed.has(d.line)));
    if (!kept) problems.push(`${c.token} moved`);
    if (d && y.added.some(([a, b]) => a <= d.last && d.last < b)) {
      problems.push(`${c.token} moved after a new item`);
    }
  }
  const wx = [...widths(x)];
  for (const w of widths(y)) {
    if (!wx.includes(w) && wx.some(v => v.split(' ')[0] === w.split(' ')[0])) {
      problems.push(`new indentation: ${w}`);
    }
  }
  if (input.includes('\r\n') && /(^|[^\r])\n/.test(output)) problems.push('LF');
  if (input[0] !== output[0]) problems.push('first character');
  for (const i of y.changed) {
    // A space after a backslash in a double-quoted scalar is text.
    if (/[^\s\\][ \t]+\r?\n?$/.test(lineText(y, i))) problems.push('trailing space');
  }
  // A line of only spaces is text inside a block scalar the input has too.
  const spaces = (s: Side) =>
      s.starts.filter((_, i) => /^[ \t]+\r?\n?$/.test(lineText(s, i))).length;
  if (spaces(y) > spaces(x)) problems.push('a line of only spaces');
  return {input: rest(x), output: rest(y), problems};
}

// The models and the changes import makes to them.
const BQ = 'bigquery.googleapis.com/projects/acme/datasets/sales/tables/orders';
const CASE = "CASE WHEN status = 'open' THEN 1 ELSE 0 END";
const sql = (expression: string, dialect = 'ANSI_SQL') =>
    ({nonportable_dialects: [{dialect, expression}]});
// The `ai_context` members a conversion moves, one of them empty.
const CUSTOM = {team: {lead: 'ann'}, backup: {owner: {lead: 'ann'}}, notes: null};
const vanilla = (): any => ({
  version: '0.3.0.dev0',
  name: 'retail',
  description: 'Orders from the web store, the mobile app and the call centre.',
  datasets: [{
    name: 'orders',
    source: BQ,
    primary_key: ['order_id'],
    description: 'Net revenue after refunds and discounts,\nin US dollars.',
    fields: [
      {name: 'order_id', datatype: 'Integer', expression: sql('order_id')},
      {name: 'status', expression: sql(CASE)},
    ],
  }],
  relationships: [],
  metrics: [{name: 'order_count', expression: sql('COUNT(orders.order_id)')}],
  ai_context: {instructions: 'Prefer net revenue', ...CUSTOM},
});
const google = (): any => {
  const {version: _, datasets, relationships, metrics, ai_context: ai, ...head} =
      vanilla();
  const ai_context = {instructions: ai.instructions, custom: CUSTOM};
  return {
    version: '0.3.0.dev0/google',
    ...head,
    entities: datasets,
    relationships,
    metrics: [{
      name: 'order_count',
      entity: 'orders',
      expression: sql('COUNT(orders.order_id)'),
    }],
    ai_context,
  };
};
const ds = (m: any) => m.datasets ?? m.entities;
const fields = (m: any) => ds(m)[0].fields;
const changed = (model: () => any, change: (m: any) => void) => () => {
  const m = model();
  change(m);
  return m;
};
const related = (model: () => any, relationship: object) => changed(model, m => {
  ds(m).push({
    name: 'customers', source: BQ.replace('orders', 'customers'),
    primary_key: ['customer_id'],
    fields: [{name: 'customer_id', expression: sql('customer_id')}],
  });
  fields(m).push({name: 'customer_id', expression: sql('customer_id')});
  m.relationships = [{
    name: 'placed_by', from: 'orders', to: 'customers',
    from_columns: ['customer_id'], to_columns: ['customer_id'], ...relationship,
  }];
});
const ROW_COUNT = {name: 'row_count', expression: sql('COUNT(*)')};
const MDX = {dialect: 'MDX', expression: '[Orders]'};
const STRICT = {strict: true, flavor: 'google'} as const;

// 0.2.0.dev0 models for 0.2.0-only text-rewrite branches (extra model in
// `semantic_model`, bare string expression wrapping and translation).
const sql02 = (expression: string, dialect = 'ANSI_SQL') =>
    ({dialects: [{dialect, expression}]});
const vanilla02 = (): any => ({
  version: '0.2.0.dev0',
  semantic_model: [{
    name: 'retail',
    description: 'Orders from the web store, the mobile app and the call centre.',
    datasets: [{
      name: 'orders',
      source: BQ,
      primary_key: ['order_id'],
      description: 'Net revenue after refunds and discounts,\nin US dollars.',
      fields: [
        {name: 'order_id', datatype: 'Integer', expression: sql02('order_id')},
        {name: 'status', expression: sql02(CASE)},
      ],
    }],
    relationships: [],
    metrics: [{name: 'order_count', expression: sql02('COUNT(orders.order_id)')}],
    ai_context: {instructions: 'Prefer net revenue', ...CUSTOM},
  }],
});
const google02 = (): any => {
  const {datasets, ...model} = vanilla02().semantic_model[0];
  for (const f of datasets[0].fields) {
    f.expression = f.expression.dialects[0].expression;
  }
  const {relationships, metrics, ai_context: ai, ...head} = model;
  return {
    version: '0.2.0.dev0/google',
    semantic_model: [{
      ...head,
      entities: datasets,
      relationships,
      metrics: [{
        name: 'order_count',
        entity: 'orders',
        expression: 'COUNT(orders.order_id)',
      }],
      ai_context: {instructions: ai.instructions, custom: CUSTOM},
    }],
  };
};

// [label, model builder, import options, KCMD_OSSIE_0_3 flag ('1' default)]
const CHANGES: Array<[string, () => any, object?, ('0'|'1')?]> = [
  ['a datatype rewritten', changed(vanilla, m => fields(m)[0].datatype = 'integer')],
  ['a source completed', changed(vanilla, m => ds(m)[0].source = 'orders'),
   {sourcePrefix: BQ.replace('/tables/orders', '')}],
  // Cut to text that ends in two line breaks, also where a metric repeats it
  // above a metric that goes.
  ['a description cut', changed(vanilla, m => {
     ds(m)[0].description = `${'Orders. '.repeat(249)}Order.\n\nMore.`;
     m.metrics[0].description = ds(m)[0].description;
     m.metrics.push(ROW_COUNT);
   })],
  ['a first key removed', changed(vanilla, m => {
     const {source, ...rest} = ds(m)[0];
     ds(m)[0] = {source: 'SELECT * FROM orders', ...rest};
   }), {flavor: 'google'}],
  ['a query source removed', changed(vanilla, m => ds(m)[0].source = 'SELECT * FROM orders'),
   {flavor: 'google'}],
  ['a last dialect removed', changed(vanilla, m => fields(m)[0].expression.nonportable_dialects.push(MDX))],
  ['a first dialect removed', changed(vanilla, m => fields(m)[0].expression.nonportable_dialects.unshift(MDX))],
  ['a first metric removed', changed(vanilla, m => m.metrics.unshift(ROW_COUNT))],
  ['a last metric removed', changed(vanilla, m => m.metrics.push(ROW_COUNT))],
  ['every metric removed', changed(vanilla, m => m.metrics = [ROW_COUNT])],
  // 0.2.0-only: pruning an extra model from `semantic_model` (import_model.ts:2707-2721).
  ['an extra model removed', changed(vanilla02, m => m.semantic_model.push({name: 'other', datasets: []})),
   undefined, '0'],
  ['a dialect entry added', changed(vanilla, m => fields(m)[0].expression = sql('NVL(order_id, 0)', 'snowflake')),
   {transpile: true}],
  ['a dialect entry added after two', changed(vanilla, m => fields(m)[0].expression = {nonportable_dialects: [
     {dialect: 'SNOWFLAKE', expression: 'NVL(order_id, 0)'},
     {dialect: 'POSTGRES', expression: 'CAST(order_id AS INTEGER)'},
   ]}), {transpile: true}],
  // 0.2.0-only: translating a bare string expression to `{dialects}` (import_model.ts:3268-3277).
  ['a string expression translated', changed(google02, m => m.semantic_model[0].entities[0].fields[0].expression = '"orders"."order_id"'),
   {transpile: true}, '0'],
  // 0.2.0-only: wrapping a bare string expression in vanilla (import_model.ts:2860-2876).
  ['a string expression wrapped', changed(vanilla02, m => m.semantic_model[0].datasets[0].fields[0].expression = 'order_id'),
   undefined, '0'],
  ['a third-party file adapted to Google', changed(vanilla, m => m.ai_context.owner = 'analytics'),
   {flavor: 'google'}],
  ['a relationship description moved', related(vanilla, {description: 'One customer.', nonportable_extensions: null})],
  ['a conversion to Google', related(vanilla, {nonportable_extensions: [{vendor_name: 'GOOGLE', data: {description: 'One customer.'}}]}),
   STRICT],
  // A string `ai_context` that ends in two line breaks, above the next key.
  ['a string ai_context converted to Google', changed(vanilla, m => {
     const {ai_context, datasets, ...rest} = m;
     for (const k of Object.keys(m)) delete m[k];
     Object.assign(m, {
       ...rest, ai_context: 'Prefer net revenue.\nAsk the data team first.\n\n', datasets,
     });
   }), STRICT],
  ['a conversion to vanilla', google, {...STRICT, flavor: 'ossie'}],
  ['a conversion to vanilla with a profile file', google, {
     ...STRICT, flavor: 'ossie',
     profileFiles: [{fileName: 'retail.profile.prod.yaml', content: `name: prod\nentities:\n  - name: orders\n    source: ${BQ}\n    primary_key: [order_id]\n    fields:\n      - {name: order_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}]}}\n      - {name: status, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: "${CASE}"}]}}\n`}],
   }],
];
const STYLES: Array<[string, Partial<Style>]> = [
  ['block scalars', {block: true}],
  ['flow expressions over several lines', {flow: true}],
  ['lists level with keys', {seqIndent: 0}],
  ['CRLF', {nl: '\r\n'}],
  ['dialect entries written expression first', {exprFirst: true}],
  ['expressions on the line under their key', {nextLine: true}],
  ['flow expressions on the line under their key', {flow: true, nextLine: true}],
  ['aliases on the line under their key', {anchor: true, nextLine: true}],
  ['empty values and empty flow collections with a space inside', {empty: true, emptyFlow: 'space'}],
  ['flow collections that close on an entry\'s line', {flow: true, tight: true}],
  ['clipped blocks with lines of spaces', {block: true, chomp: '', spaces: true}],
  ['kept blocks', {block: true, chomp: '+'}],
  ['anchors and aliases', {anchor: true}],
  ['flow lists that open on their first item\'s line', {flow: true, open: true}],
  ['empty flow collections with a comment inside', {emptyFlow: 'comment'}],
  ['list items on the line after their dash', {dashAlone: true}],
  ['list items that end in a deeper comment, under a line of spaces', {deep: true}],
];

// Re-imports `output`. A file with a GOOGLE block or a 0.3.0 Google-flavor
// file is written for kcmd. A profile file the output holds is not passed
// again, since push refuses one beside a vanilla model.
const again = (output: string, opts: object = {}) => {
  const {profileFiles: _, ...rest} = opts as {profileFiles?: unknown};
  const firstParty =
      output.includes('GOOGLE') || output.includes('0.3.0.dev0/google');
  return importSemanticModelYaml(
      output, {...rest, ...(firstParty ? {strict: true} : {})});
};

test.each(CHANGES.flatMap(
    ([change, model, opts, flag = '1']) => STYLES.map(([style, s]) => [
      `${change}, ${style},`, write(model(), {...STYLE, ...s}), opts, flag,
    ] as const)))(
    '%s keeps the rest of the file as it was', async (_, input, opts, flag) => {
      const run = () => importSemanticModelYaml(input, opts);
      const res = flag === '0' ? await withOssie03('0', run) : await run();

      expect(res.errors).toEqual([]);
      expect(res.files[0].content).not.toBe(input);
      const {input: kept, output, problems} = check(input, res.files[0].content);
      expect(output).toEqual(kept);
      expect(problems).toEqual([]);
      const reimported = flag === '0' ?
          await withOssie03('0', () => again(res.files[0].content, opts)) :
          await again(res.files[0].content, opts);
      expect(reimported.files[0].content).toBe(res.files[0].content);
      // The output holds what the same change makes of the input's value with
      // each string on one line.
      const runPlain = () => importSemanticModelYaml(
          yaml.stringify(yaml.parse(input), {
            defaultStringType: 'QUOTE_DOUBLE',
            doubleQuotedMinMultiLineLength: Infinity,
            lineWidth: 0,
          }),
          opts);
      const plain = flag === '0' ? await withOssie03('0', runPlain) : await runPlain();
      expect(canonical(yaml.parse(res.files[0].content)))
          .toBe(canonical(yaml.parse(plain.files[0].content)));
    });

test.each([...CHANGES, ['no change', google, {strict: true}] as const].flatMap(
    ([change, model, opts, flag = '1']) => [
      [`${change}, pretty JSON,`, JSON.stringify(model(), null, 2), opts, flag],
      [`${change}, compact JSON,`, JSON.stringify(model()), opts, flag],
    ] as const))(
    '%s is written as YAML', async (_, input, opts, flag) => {
      const plain = yaml.stringify(JSON.parse(input));
      const named = {...opts, fileName: 'retail.json'};
      const run = <T>(fn: () => Promise<T>) =>
          flag === '0' ? withOssie03('0', fn) : fn();

      const res = await run(() => importSemanticModelYaml(input, named));

      // The output holds what the same change makes of a YAML file, in the
      // input's key order, with no line of only spaces.
      expect(res.warnings).toContain("Converted 'retail.json' to YAML.");
      const yamlRes = await run(() => importSemanticModelYaml(plain, opts));
      expect(JSON.stringify(yaml.parse(res.files[0].content)))
          .toBe(JSON.stringify(yaml.parse(yamlRes.files[0].content)));
      expect(res.files[0].content)
          .not.toMatch(/^\s|\n[ \t]+\n|:\n\s*(\[\]|\{\})|\n\s*-\s*\n/);
      const reimport = await run(() => again(res.files[0].content, named));
      expect(reimport.files[0].content).toBe(res.files[0].content);
      expect(reimport.warnings).not.toContain("Converted 'retail.json' to YAML.");
    });
