// The matrix for block_data.ts, the one reader of 0.3.0 extension block data:
// each node form, as a value, a key and the data itself, with and without a
// %YAML 1.1 directive, written as block YAML, as a flow mapping and as JSON,
// through every reader of block data: the load, the reader of a vanilla
// model's GOOGLE-block profiles (also past a YAML error), kcmd import, pull's
// writer and pull's update of a local file. An accepted node gives the value
// the document's own read gives, and a refused one gives the same message in
// every reader.

import {beforeAll, describe, expect, test} from 'bun:test';
import {isDeepStrictEqual} from 'node:util';
import * as yaml from 'yaml';

import {blockDataValue} from '../../../src/libts/semantic/block_data';
import {importSemanticModelYaml} from '../../../src/libts/semantic/import_model';
import {fromDocument, googleBlockProfiles, loadModels} from '../../../src/libts/semantic/loader';
import {serializeModelFiles} from '../../../src/libts/semantic/osi_converter';
import {updatedText} from '../../../src/libts/semantic/pull_update';
import {loadSqlEngine} from '../../../src/libts/semantic/sql_parser';
import {documentValue, YAML_OPTIONS} from '../../../src/libts/semantic/yaml_options';
import {pinOssie03} from '../ossie03';

pinOssie03('1');
beforeAll(loadSqlEngine);

const LOAD = 'Semantic model load error: ';
const DATA = "model 'm': 'data' of entry 1 of 'nonportable_extensions'";
const TABLE = 'bigquery.googleapis.com/projects/p/datasets/d/tables/orders';
const V11 = '%YAML 1.1\n---\n';

// The value of `text` loaded, or the load's message.
const loaded = (text: string): {data: unknown}|{error: string} => {
  try {
    return {data: loadModels(text).models[0].customExtensions?.[0]?.data};
  } catch (err: any) {
    return {error: err.message};
  }
};

// A vanilla 0.3.0 model whose one block, from `vendor`, holds `data` (YAML
// text, or undefined for no `data`), as block YAML or as one flow mapping.
// `custom` goes in the model's ai_context custom members, where an anchor a
// row aliases can sit.
function model(
    data: string|undefined, form: 'block'|'flow', vendor = 'DBT',
    custom = ''): string {
  const field = '{name: id, expression: {sql: id}}';
  if (form === 'flow') {
    return `{version: "0.3.0.dev0", name: m, ${
        custom ? `ai_context: {custom: {${custom}}}, ` : ''}nonportable_extensions: [{vendor_name: ${
        vendor}${data === undefined ? '' : `, data: ${data}`}}], datasets: [{name: orders, source: "${
        TABLE}", primary_key: [id], fields: [${field}]}]}\n`;
  }
  return `version: "0.3.0.dev0"\nname: m\n${
      custom ? `ai_context:\n  custom: {${custom}}\n` : ''}nonportable_extensions:\n  - vendor_name: ${
      vendor}\n${data === undefined ? '' : `    data: ${data}\n`}datasets:\n  - name: orders\n    source: ${
      TABLE}\n    primary_key: [id]\n    fields:\n      - ${field}\n`;
}

// A row: a node form and what each read gives. `ok` is the value (or for a
// key row, the key) the read accepts; `msg` the problem after DATA. `v11`
// overrides either for a %YAML 1.1 document, for the forms that follow the
// document's own YAML version (spec.md's table). `json` is the JSON text of
// the node, when JSON can write it.
interface Outcome {
  ok?: unknown;
  msg?: string;
}
interface Row extends Outcome {
  name: string;
  node: string;
  v11?: Outcome;
  json?: string;
  custom?: string;
}

const quote = 'quote it with no tag to keep it as text';
const VALUES: Row[] = [
  {name: 'a plain string', node: 'abc', ok: 'abc', json: '"abc"'},
  {name: 'an integer', node: '5', ok: 5, json: '5'},
  {name: 'a float', node: '1.5', ok: 1.5, json: '1.5'},
  {name: 'true', node: 'true', ok: true, json: 'true'},
  {name: 'null', node: 'null', ok: null, json: 'null'},
  {name: 'yes', node: 'yes', ok: 'yes', v11: {ok: true}},
  {name: '010', node: '010', ok: 10, v11: {ok: 8}},
  {name: '1e23', node: '1e23', ok: 1e23, json: '1e23'},
  {name: '0x1F', node: '0x1F', ok: 31},
  {name: 'a one-digit date', node: '2024-1-1', ok: '2024-1-1'},
  {name: 'a quoted date', node: '"2024-01-01"', ok: '2024-01-01', json: '"2024-01-01"'},
  {name: 'a quoted <<', node: '"<<"', ok: '<<', json: '"<<"'},
  {name: 'a quoted =', node: '"="', ok: '=', json: '"="'},
  {name: 'a ! date', node: '! 2024-01-01', ok: '2024-01-01'},
  {name: 'a !!str number', node: '!!str 5', ok: '5'},
  {name: 'a quoted !!int', node: '!!int "7"', ok: 7},
  {name: 'a quoted !!float', node: '!!float "1.5"', ok: 1.5},
  {name: 'a !!bool', node: '!!bool true', ok: true},
  {name: 'a !!null', node: '!!null ""', ok: null},
  {name: 'a !!map', node: '!!map {a: 1}', ok: {a: 1}},
  {name: 'a !!seq', node: '!!seq [1]', ok: [1]},
  {name: 'nested lists and mappings', node: '[1, [2, {a: b}]]', ok: [1, [2, {a: 'b'}]],
   json: '[1, [2, {"a": "b"}]]'},
  // A core tag is accepted when the document's YAML version resolves it for
  // the text.
  {name: '!!bool yes', node: '!!bool yes',
   msg: "holds a value tagged !!bool at 'x', which YAML 1.2 reads as text; remove the tag.",
   v11: {ok: true}},
  {name: '!!int 0o7', node: '!!int 0o7', ok: 7,
   v11: {msg: "holds a value tagged !!int at 'x', which YAML 1.1 reads as text; remove the tag."}},
  {name: '!!int 1_000', node: '!!int 1_000',
   msg: "holds a value tagged !!int at 'x', which YAML 1.2 reads as text; remove the tag.",
   v11: {ok: 1000}},
  {name: '!!float 1', node: '!!float 1',
   msg: "holds a value tagged !!float at 'x', which YAML 1.2 reads as text; remove the tag.",
   v11: {msg: "holds a value tagged !!float at 'x', which YAML 1.1 reads as text; remove the tag."}},
  {name: '!!map on a list', node: '!!map [x]',
   msg: "holds a value tagged !!map at 'x', which YAML 1.2 reads as a list; remove the tag.",
   v11: {msg: "holds a value tagged !!map at 'x', which YAML 1.1 reads as a list; remove the tag."}},
  {name: '!!seq on a mapping', node: '!!seq {k: 1}',
   msg: "holds a value tagged !!seq at 'x', which YAML 1.2 reads as a mapping; remove the tag.",
   v11: {msg: "holds a value tagged !!seq at 'x', which YAML 1.1 reads as a mapping; remove the tag."}},
  {name: '!!str on a list', node: '!!str [x]',
   msg: "holds a value tagged !!str at 'x', which YAML 1.2 reads as a list; remove the tag.",
   v11: {msg: "holds a value tagged !!str at 'x', which YAML 1.1 reads as a list; remove the tag."}},
  // Refused in both reads, with the same words.
  {name: 'a date', node: '2024-01-01', msg: `holds a date at 'x', which JSON cannot hold; ${quote}.`},
  {name: 'a timestamp with an empty fraction', node: '2024-01-01T10:00:00.',
   msg: `holds a date at 'x', which JSON cannot hold; ${quote}.`},
  {name: 'a !!timestamp', node: '!!timestamp 2024-01-01',
   msg: `holds a date at 'x', which JSON cannot hold; ${quote}.`},
  {name: 'a !!binary', node: '!!binary aGVsbG8=',
   msg: `holds binary data at 'x', which JSON cannot hold; ${quote}.`},
  {name: 'a !!set', node: '!!set {a: null}',
   msg: "holds a set at 'x', which JSON cannot hold; remove the tag to write it as a plain mapping."},
  {name: 'a !!omap', node: '!!omap [{a: 1}]',
   msg: "holds an ordered mapping at 'x', which JSON cannot hold; remove the tag to write it as a plain list."},
  {name: 'a !!pairs', node: '!!pairs [{a: 1}, {a: 2}]',
   msg: "holds a list of pairs at 'x', which JSON cannot hold; remove the tag to write it as a plain list."},
  {name: 'a !!merge', node: '!!merge "<<"',
   msg: "holds a YAML 1.1 value with no JSON form at 'x'; write it as a plain value."},
  {name: 'a !!value', node: '!!value =',
   msg: `holds a value tagged !!value at 'x', which JSON cannot hold; ${quote}.`},
  {name: 'a local tag', node: '!foo bar',
   msg: `holds a value tagged !foo at 'x', which JSON cannot hold; ${quote}.`},
  {name: 'a local tag on a date', node: '!foo 2024-01-01',
   msg: `holds a value tagged !foo at 'x', which JSON cannot hold; ${quote}.`},
  {name: 'a local tag on a mapping', node: '!foo {a: 1}',
   msg: "holds a value tagged !foo at 'x', which JSON cannot hold; remove the tag."},
  {name: 'a verbatim tag', node: '!<tag:example.com,2000:t> 5',
   msg: `holds a value tagged !<tag:example.com,2000:t> at 'x', which JSON cannot hold; ${quote}.`},
  {name: 'a plain <<', node: '<<',
   msg: "holds the YAML 1.1 merge key << at 'x', which JSON cannot hold; quote it to keep it as text."},
  {name: 'a plain =', node: '=',
   msg: "holds the YAML 1.1 value key = at 'x', which JSON cannot hold; quote it to keep it as text."},
  {name: 'a number push writes with another value', node: '12345678901234567890',
   msg: "holds the number 12345678901234567890 at 'x', which push writes as 12345678901234567000; quote it to keep its digits.",
   json: '12345678901234567890'},
  {name: 'an exact double push writes with another value', node: '1152921504606846976',
   msg: "holds the number 1152921504606846976 at 'x', which push writes as 1152921504606847000; quote it to keep its digits.",
   json: '1152921504606846976'},
  {name: 'a decimal push writes with another value', node: '0.1000000000000000055511151231257827',
   msg: "holds the number 0.1000000000000000055511151231257827 at 'x', which push writes as 0.1; quote it to keep its digits.",
   json: '0.1000000000000000055511151231257827'},
  {name: 'a tagged number push writes with another value', node: '!!int "12345678901234567890"',
   msg: "holds the number !!int \"12345678901234567890\" at 'x', which push writes as 12345678901234567000; quote it with no tag to keep its digits."},
  {name: '.inf', node: '.inf', msg: `holds a number that is not finite at 'x', which JSON cannot hold; ${quote}.`},
  {name: 'an alias of a date', node: '*d', custom: 'd: &d 2024-01-01',
   msg: `holds a date at 'x', which JSON cannot hold; ${quote}.`},
  {name: 'a value under a key holding a quote', node: '{"it\'s": {k: 2024-01-01}}',
   msg: `holds a date at 'x["it's"].k', which JSON cannot hold; ${quote}.`},
];

// Key rows: `node` is the key of a mapping under `data`.
const KEYS: Row[] = [
  {name: 'an integer', node: '1', msg: 'has the key 1, which YAML reads as a number'},
  {name: 'true', node: 'true', msg: 'has the key true, which YAML reads as a boolean'},
  {name: 'null', node: 'null', msg: 'has the key null, which YAML reads as null'},
  {name: 'a list', node: '[a, b]', msg: 'has the key [a, b], which YAML reads as a list'},
  {name: 'a mapping', node: '{a: 1}', msg: 'has the key {a: 1}, which YAML reads as a mapping'},
  {name: 'a date', node: '2024-01-01', msg: 'has the key 2024-01-01, which YAML reads as a date'},
  {name: 'a !!timestamp', node: '!!timestamp foo', msg: 'has the key !!timestamp foo, which YAML reads as a date'},
  {name: 'a !!binary', node: '!!binary aGVsbG8=', msg: 'has the key !!binary aGVsbG8=, which YAML reads as binary data'},
  {name: 'a !!set', node: '!!set k', msg: 'has the key !!set k, which YAML reads as a set'},
  {name: 'a !!omap', node: '!!omap k', msg: 'has the key !!omap k, which YAML reads as an ordered mapping'},
  {name: 'a !!pairs', node: '!!pairs k', msg: 'has the key !!pairs k, which YAML reads as a list of pairs'},
  {name: 'a local tag', node: '!foo k', msg: 'has the key !foo k, which YAML reads as a value tagged !foo'},
  {name: 'a verbatim tag', node: '!<tag:example.com,2000:t> k',
   msg: 'has the key !<tag:example.com,2000:t> k, which YAML reads as a value tagged !<tag:example.com,2000:t>'},
  {name: 'a quoted !!int', node: '!!int "7"', msg: 'has the key !!int "7", which YAML reads as a number'},
  {name: 'a !!merge foo', node: '!!merge foo', msg: 'has the key !!merge foo, which YAML reads as a value tagged !!merge'},
  {name: 'an alias of a number', node: '*n ', custom: 'n: &n 7', msg: 'has the key *n, which YAML reads as a number'},
  {name: 'a !!str number', node: '!!str 1', ok: '1'},
  {name: 'a plain =', node: '=', ok: '='},
  {name: 'a quoted <<', node: '"<<"', ok: '<<'},
  {name: 'a quoted date', node: '"2024-01-01"', ok: '2024-01-01'},
  // A plain key follows the document's own YAML version.
  {name: 'yes', node: 'yes', ok: 'yes', v11: {msg: 'has the key yes, which YAML reads as a boolean'}},
  {name: 'y', node: 'y', ok: 'y', v11: {msg: 'has the key y, which YAML reads as a boolean'}},
  {name: 'on', node: 'on', ok: 'on', v11: {msg: 'has the key on, which YAML reads as a boolean'}},
  {name: '0o7', node: '0o7', msg: 'has the key 0o7, which YAML reads as a number', v11: {ok: '0o7'}},
  {name: '1_000', node: '1_000', ok: '1_000', v11: {msg: 'has the key 1_000, which YAML reads as a number'}},
  {name: '1:30', node: '1:30', ok: '1:30', v11: {msg: 'has the key 1:30, which YAML reads as a number'}},
];

// Rows of `data` itself.
const shape = (words: string) => `is ${words}; it takes a mapping`;
const ROOTS: Row[] = [
  {name: 'an empty mapping', node: '{}', ok: {}, json: '{}'},
  {name: 'a !!map', node: '!!map {a: 1}', ok: {a: 1}},
  {name: 'a list', node: '[1]', msg: shape('a list'), json: '[1]'},
  {name: 'a string', node: "'text'", msg: shape("'text'"), json: '"text"'},
  {name: 'a number', node: '5', msg: shape('5'), json: '5'},
  {name: 'null', node: 'null', msg: shape('empty'), json: 'null'},
  {name: 'a date', node: '2024-01-01', msg: shape('a date')},
  {name: 'a !!set', node: '!!set {a: null}', msg: shape('a set')},
  {name: 'a !!omap', node: '!!omap [{a: 1}]', msg: shape('an ordered mapping')},
  {name: 'a !!pairs', node: '!!pairs [{a: 1}]', msg: shape('a list of pairs')},
  {name: 'a local tag', node: '!foo {a: 1}', msg: shape('a value tagged !foo')},
  {name: 'a !!seq mapping', node: '!!seq {a: 1}', msg: shape('a value tagged !!seq')},
];

type Form = 'block'|'flow'|'json';
const outcome = (row: Row, v11: boolean): Outcome =>
    v11 && row.v11 ? row.v11 : {ok: row.ok, msg: row.msg};
// The text of a row in `form`, with or without the directive. `data` makes
// the data text of the row's node.
function text(row: Row, form: Form, v11: boolean, data: (node: string) => string,
              vendor = 'DBT'): string {
  if (form === 'json') {
    return `{"version": "0.3.0.dev0", "name": "m", "nonportable_extensions": [{"vendor_name": ` +
        `"${vendor}", "data": ${data(row.json!)}}], "datasets": [{"name": "orders", "source": ` +
        `"${TABLE}", "primary_key": ["id"], "fields": [{"name": "id", "expression": {"sql": "id"}}]}]}\n`;
  }
  return (v11 ? V11 : '') + model(data(row.node), form, vendor, row.custom);
}
const cases = (rows: Row[]) => rows.flatMap(row => (['block', 'flow', 'json'] as Form[])
    .filter(form => form !== 'json' || row.json !== undefined)
    .flatMap(form => (form === 'json' ? [false] : [false, true])
        .map(v11 => [`${row.name}, ${form}${v11 ? ', %YAML 1.1' : ''}`, row, form, v11] as const)));

// What each reader gives for `doc`: the load, import and, for an accepted
// row, pull's writer and update.
async function check(doc: string, want: Outcome, pick: (data: any) => unknown) {
  const got = loaded(doc);
  if (want.msg !== undefined) {
    expect(got).toEqual({error: `${LOAD}${DATA} ${want.msg}`});
    const imported = await importSemanticModelYaml(doc, {strict: true, flavor: 'ossie'});
    expect([imported.errors, imported.files]).toEqual([[`${LOAD}${DATA} ${want.msg}`], []]);
    return;
  }
  expect('data' in got ? pick(got.data) : got).toEqual(want.ok);
  // The invariant: an accepted node's value is the document's own read.
  const value = documentValue(doc, yaml.parseDocument(doc, YAML_OPTIONS)) as any;
  expect(isDeepStrictEqual(value.nonportable_extensions[0].data, (got as any).data)).toBe(true);
  // Import writes a file that loads to the same data.
  const imported = await importSemanticModelYaml(doc, {strict: true, flavor: 'ossie'});
  expect(imported.errors).toEqual([]);
  expect(loaded(imported.files[0].content)).toEqual(got);
  // Pull's writer writes a file that loads to the same data, and pull's update
  // of the file does not throw.
  const [file] = serializeModelFiles(loadModels(doc).models[0]).files;
  expect(loaded(file.content)).toEqual(got);
  expect(() => updatedText(doc, file.content, file.content)).not.toThrow();
}

describe('block data values', () => {
  test.each(cases(VALUES))('%s', async (_, row, form, v11) => {
    await check(text(row, form, v11, n => `{"x": ${n}}`), outcome(row, v11), d => d.x);
  });
});

describe('block data keys', () => {
  test.each(cases(KEYS))('%s', async (_, row, form, v11) => {
    const want = outcome(row, v11);
    await check(text(row, form, v11, n => `{${n}: a}`),
                want.msg !== undefined ?
                    {msg: `${want.msg}; write the key as a quoted string with no tag.`} :
                    {ok: {[want.ok as string]: 'a'}},
                d => d);
  });
});

describe('block data itself', () => {
  test.each(cases(ROOTS))('%s', async (_, row, form, v11) => {
    await check(text(row, form, v11, n => n), outcome(row, v11), d => d);
  });

  test.each([['block'], ['flow']] as const)('missing data, %s', async form => {
    expect(loaded(model(undefined, form))).toEqual({error: `${LOAD}${DATA} ${shape('missing')}`});
  });
});

describe('block data and GOOGLE blocks', () => {
  const refused = VALUES.filter(r => r.msg !== undefined && !r.v11 && !r.custom);
  // A vanilla GOOGLE block's profiles are read as the load reads them: the
  // reader stops on a value it refuses in them, with the load's message, and
  // past a YAML error with the YAML error.
  test.each(refused.map(r => [r.name, r] as const))('profiles holding %s', (_, row) => {
    const doc = model(`{profiles: [{name: prod, x: ${row.node}}]}`, 'block', 'GOOGLE');
    const message = `${LOAD}${DATA} ${row.msg!.replace("at 'x", "at 'profiles[0].x")}`;
    expect(() => googleBlockProfiles(doc)).toThrow(message);
    expect(loaded(doc)).toEqual({error: message});
    const twice = doc.replace('name: m\n', 'name: m\ndescription: a\ndescription: b\n');
    expect(() => googleBlockProfiles(twice)).toThrow('Map keys must be unique');
  });

  // Data that is not a mapping is the load's to report, so kcmd profiles keeps
  // its report in both reads.
  test.each(ROOTS.filter(r => r.msg !== undefined).flatMap(
      r => [false, true].map(v11 => [`${r.name}${v11 ? ', %YAML 1.1' : ''}`, r, v11] as const)))(
      'a vanilla GOOGLE block whose data is %s', (_, row, v11) => {
        const doc = (v11 ? V11 : '') + model(row.node, 'block', 'GOOGLE');
        expect(googleBlockProfiles(doc)).toEqual([]);
        expect(loaded(doc)).toEqual({error: `${LOAD}${DATA} ${row.msg}`});
      });

  // A problem outside `profiles` is the load's to report too.
  test('a vanilla GOOGLE block with a problem outside its profiles', () => {
    const doc = model('{deployments: 2024-01-01, profiles: [{name: prod}]}', 'block', 'GOOGLE');
    expect(googleBlockProfiles(doc).map(p => p.name)).toEqual(['prod']);
    expect(loaded(doc)).toEqual(
        {error: `${LOAD}${DATA} holds a date at 'deployments', which JSON cannot hold; ${quote}.`});
  });

  // A Google-flavor GOOGLE block gets the block data message before any
  // advice, so the advice is only ever given for JSON data.
  test.each(ROOTS.filter(r => r.msg !== undefined).flatMap(
      r => [false, true].map(v11 => [`${r.name}${v11 ? ', %YAML 1.1' : ''}`, r, v11] as const)))(
      'a Google-flavor GOOGLE block whose data is %s', (_, row, v11) => {
        const doc = (v11 ? V11 : '') + model(row.node, 'block', 'GOOGLE')
            .replace('"0.3.0.dev0"', '"0.3.0.dev0/google"').replace('datasets:', 'entities:');
        expect(loaded(doc)).toEqual({error: `${LOAD}${DATA} ${row.msg}`});
      });

  test('a Google-flavor GOOGLE block of native keys and an unknown key keeps the native keys', () => {
    const doc = model('{deployments: [], nope: 1}', 'block', 'GOOGLE')
        .replace('"0.3.0.dev0"', '"0.3.0.dev0/google"').replace('datasets:', 'entities:');
    expect(loaded(doc)).toEqual({error: `${LOAD}model 'm': a 'GOOGLE' nonportable_extensions block ` +
        "is not accepted in a '0.3.0.dev0/google' document; remove 'nope' from it."});
  });
});

describe('block data and merges, aliases and YAML errors', () => {
  test('a merge whose source sits outside block data', () => {
    const custom = 'base: &base {k: 1}';
    expect(loaded(V11 + model('{<<: *base, z: 2}', 'block', 'DBT', custom)))
        .toEqual({data: {k: 1, z: 2}});
    expect(loaded(model('{<<: *base, z: 2}', 'block', 'DBT', custom)))
        .toEqual({data: {'<<': {k: 1}, z: 2}});
  });

  test('merged keys keep the order the document read gives', () => {
    const got = loaded(V11 + model('{<<: {z: 1}, b: 2}', 'block')) as {data: object};
    expect(Object.keys(got.data)).toEqual(['z', 'b']);
  });

  test('a !!merge "<<" key merges in YAML 1.1 and is refused with no directive', () => {
    expect(loaded(V11 + model('{!!merge "<<": {z: 1}}', 'block'))).toEqual({data: {z: 1}});
    expect(loaded(model('{!!merge "<<": {z: 1}}', 'block'))).toEqual({error:
        `${LOAD}${DATA} has the key !!merge "<<", which YAML reads as a value tagged !!merge; ` +
        'write the key as a quoted string with no tag.'});
  });

  test.each([['!!merge "<<": 1'], ['<<: 5']])('the YAML error comes first for {%s}', node => {
    expect(loaded(V11 + model(`{${node}}`, 'block'))).toEqual({error:
        `${LOAD}could not parse input: Merge sources must be maps or map aliases`});
  });

  test('a block list written as one mapping is the schema\'s to report', () => {
    const doc = model('{a: 2024-01-01}', 'block').replace(
        'nonportable_extensions:\n  - vendor_name', 'nonportable_extensions:\n    vendor_name');
    expect(loaded(doc)).toEqual(
        {error: `${LOAD}model 'm': 'nonportable_extensions' is a mapping; it takes a list`});
  });

  test('a self alias in a third-party block past a YAML error does not throw', () => {
    const doc = model('&a {self: *a}', 'block').replace('name: m\n', 'name: m\ndescription: a\ndescription: b\n');
    expect(googleBlockProfiles(doc)).toEqual([]);
  });

  test('a self alias in a GOOGLE block\'s profiles past a YAML error gives the YAML error', () => {
    const doc = model('{profiles: &a [{name: prod, x: *a}]}', 'block', 'GOOGLE')
        .replace('name: m\n', 'name: m\ndescription: a\ndescription: b\n');
    expect(() => googleBlockProfiles(doc)).toThrow('Map keys must be unique');
  });

  test('fromDocument needs the YAML source of a 0.3.0 model with blocks', () => {
    const doc = yaml.parse(model('{a: 1}', 'block'));
    expect(() => fromDocument(doc)).toThrow(
        'fromDocument needs the YAML source of a 0.3.0 model that holds extension blocks');
  });
});

describe('block data through import and pull', () => {
  // A %YAML 1.1 flow file with a date, a merge or binary data outside block
  // data neither crashes import nor pull's update.
  test.each([['a merge', 'base: &base {k: 1}, m: {<<: *base}'], ['a date', 'd: 2024-01-01'],
             ['binary data', 'b: !!binary aGVsbG8=']])('a %%YAML 1.1 flow file with %s outside block data', async (_, custom) => {
    const doc = V11 + model('{a: 1}', 'flow', 'DBT', custom);
    const imported = await importSemanticModelYaml(doc, {strict: true, flavor: 'ossie'});
    expect(Array.isArray(imported.errors)).toBe(true);
    const base = model('{a: 1}', 'block');
    expect(() => updatedText(doc, base, base)).not.toThrow();
  });

  test('a %YAML 1.1 flow file with a merge in block data imports and keeps the merge', async () => {
    const doc = V11 + model('{<<: *base, z: 2}', 'flow', 'DBT', 'base: &base {k: 1}');
    const imported = await importSemanticModelYaml(doc, {strict: true, flavor: 'ossie'});
    expect(imported.errors).toEqual([]);
    expect(loaded(imported.files[0].content)).toEqual({data: {k: 1, z: 2}});
  });

  test('pull\'s writer quotes strings the reader refuses when plain', () => {
    const doc = model('{a: "=", b: "<<", c: "2024-01-01", "=": 1, "<<": 2, "2024-01-01": 3}', 'block');
    const [file] = serializeModelFiles(loadModels(doc).models[0]).files;
    expect(file.content).toContain('a: "="');
    expect(file.content).toContain('b: "<<"');
    expect(file.content).toContain('c: "2024-01-01"');
    expect(file.content).toContain('"=": 1');
    expect(file.content).toContain('"<<": 2');
    expect(file.content).toContain('"2024-01-01": 3');
    expect(loaded(file.content)).toEqual(loaded(doc));
  });

  test('import refuses a local tag before it writes', async () => {
    const doc = model('{s: !foo bar}', 'flow');
    const imported = await importSemanticModelYaml(doc, {strict: true, flavor: 'ossie'});
    expect([imported.errors, imported.files]).toEqual([[
      `${LOAD}${DATA} holds a value tagged !foo at 's', which JSON cannot hold; ${quote}.`], []]);
  });
});

describe('block data reader performance', () => {
  // The milliseconds the reader takes on `text`'s block data, parsed with no
  // duplicate-key check, whose cost is the yaml package's.
  const time = (text: string) => {
    const document = yaml.parseDocument(text, {...YAML_OPTIONS, uniqueKeys: false});
    const node = (document.contents as yaml.YAMLMap).get('d', true);
    const start = performance.now();
    expect('value' in blockDataValue(document, text, node)).toBe(true);
    return performance.now() - start;
  };
  const keys = (k: number) => `d: {${Array.from({length: k}, (_, i) => `k${i}: ${i}`).join(', ')}}\n`;
  const aliases = (k: number) =>
      `s: &s {${Array.from({length: 100}, (_, i) => `k${i}: ${i}`).join(', ')}}\nd: {l: [${
          Array.from({length: k}, () => '*s').join(', ')}]}\n`;

  test.each([['keys', keys], ['aliases of one source', aliases]])('%s take linear time', (_, make) => {
    time(make(2000));
    const small = Math.max(time(make(2000)), 1);
    const large = time(make(20000));
    // Ten times the nodes take about ten times as long.
    expect(large / small).toBeLessThan(40);
  });

  // The load's time on one block of 20,000 keys is mostly the yaml package's
  // duplicate-key check, which the reader does not add to.
  test('a block of 20,000 keys loads', () => {
    const doc = model(`{${Array.from({length: 20000}, (_, i) => `k${i}: ${i}`).join(', ')}}`, 'block');
    expect(Object.keys((loaded(doc) as {data: object}).data)).toHaveLength(20000);
  }, 120000);
});
