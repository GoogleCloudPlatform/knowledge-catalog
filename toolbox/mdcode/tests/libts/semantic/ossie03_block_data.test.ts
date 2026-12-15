// The checks on 0.3.0 extension block data (block_data.ts) through each
// reader: the load, the reader of a vanilla model's GOOGLE-block profiles
// (kcmd profiles) and kcmd import. Block data is the value kcmd's YAML library
// reads for `data`, as it reads the rest of the file. kcmd refuses data that
// is not a mapping, a value that is not a JSON value, a number that loses its
// written value as a double and a `__proto__` key, and nothing else.

import {beforeAll, describe, expect, test} from 'bun:test';

import {importSemanticModelYaml} from '../../../src/libts/semantic/import_model';
import {googleBlockProfiles, loadModels} from '../../../src/libts/semantic/loader';
import {loadSqlEngine} from '../../../src/libts/semantic/sql_parser';
import {pinOssie03} from '../ossie03';

pinOssie03('1');
beforeAll(loadSqlEngine);

const LOAD = 'Semantic model load error: ';
const DATA = "model 'm': 'data' of entry 1 of 'nonportable_extensions'";
const TABLE = 'bigquery.googleapis.com/projects/p/datasets/d/tables/orders';
const V11 = '%YAML 1.1\n---\n';
const AS_TEXT = 'quote it with no tag to keep it as text';

// A vanilla 0.3.0 model whose one block, from `vendor`, holds `data`, as block
// YAML or as one flow mapping. `extra` goes after the model's name.
function model(
    data: string, form: 'block'|'flow' = 'block', vendor = 'DBT',
    extra = ''): string {
  const field = '{name: id, expression: {sql: id}}';
  if (form === 'flow') {
    return `{version: "0.3.0.dev0", name: m, ${extra}nonportable_extensions: ` +
        `[{vendor_name: ${vendor}, data: ${data}}], datasets: [{name: orders, ` +
        `source: "${TABLE}", primary_key: [id], fields: [${field}]}]}\n`;
  }
  return `version: "0.3.0.dev0"\nname: m\n${extra}nonportable_extensions:\n` +
      `  - vendor_name: ${vendor}\n    data: ${data}\ndatasets:\n  - name: ` +
      `orders\n    source: ${TABLE}\n    primary_key: [id]\n    fields:\n` +
      `      - ${field}\n`;
}

// The data of `text`'s first block as the load reads it, or the load's error.
const loaded = (text: string): {data: unknown}|{error: string} => {
  try {
    return {data: loadModels(text).models[0].customExtensions?.[0]?.data};
  } catch (err: any) {
    return {error: err.message};
  }
};

describe('block data is what the YAML library reads', () => {
  // With no directive, as in every Ossie example and every file kcmd writes,
  // these spellings read as text, YAML 1.2 numbers and ordinary keys. A tag
  // the library does not resolve keeps the text (Fei, 2026-10-05).
  test('with no directive', () => {
    expect(loaded(model(
        '{a: yes, b: NO, c: 010, d: 1e3, e: 2024-01-01, f: 2024-01-01T00:00:00Z, ' +
        'g: =, h: <<, i: !foo bar, j: !!binary aGVsbG8=, k: !!set {x: 1}, ' +
        '1: one, true: two, 2024-01-02: three, <<: four}')))
        .toEqual({data: {
          a: 'yes', b: 'NO', c: 10, d: 1000, e: '2024-01-01', f: '2024-01-01T00:00:00Z',
          g: '=', h: '<<', i: 'bar', j: 'aGVsbG8=', k: {x: 1},
          1: 'one', true: 'two', '2024-01-02': 'three', '<<': 'four',
        }});
  });

  // spec.md:788's example of a date, written with no directive, is the
  // string written (decision 2026-12-13 ~08:08Z).
  test("the spec's unquoted dates load as text", () => {
    expect(loaded(model('\n      released: 2024-01-01\n      stamped: 2024-01-01T00:00:00Z')))
        .toEqual({data: {released: '2024-01-01', stamped: '2024-01-01T00:00:00Z'}});
  });

  test('with a %YAML 1.1 directive, a merge merges and the keys are the library\'s', () => {
    expect(loaded(V11 + model('{<<: *b, z: 2, yes: 1, p: !!pairs [{x: 1}]}', 'block', 'DBT',
                              'ai_context: {custom: {b: &b {k: 1, z: 0}}}\n')))
        .toEqual({data: {k: 1, z: 2, true: 1, p: [{x: 1}]}});
  });
});

describe('block data the load refuses', () => {
  const shape = (words: string) => `is ${words}; it takes a mapping`;
  test.each([
    ['missing data', model('{}').replace('    data: {}\n', ''), shape('missing')],
    ['null data', model('null'), shape('empty')],
    ['a list', model('[1]'), shape('a list')],
    ['a string', model("'text'"), shape("'text'")],
    ['a %YAML 1.1 date', V11 + model('2024-01-01'), shape('a date')],
    ['a %YAML 1.1 set', V11 + model('!!set {a: null}'), shape('a set')],
    ['a %YAML 1.1 merge key', V11 + model('!!merge "<<"'), shape('a merge key')],
  ])('data that is %s', (_, text, problem) => {
    expect(loaded(text)).toEqual({error: `${LOAD}${DATA} ${problem}`});
  });

  // Every value is a JSON value (spec.md:776, :1059).
  test.each([
    ['a date', '{d: 2024-01-01}', `holds a date at 'd', which JSON cannot hold; ${AS_TEXT}.`],
    ['a !!timestamp', '{d: !!timestamp 2024-01-01}',
     `holds a date at 'd', which JSON cannot hold; ${AS_TEXT}.`],
    ['binary data', '{b: [!!binary aGVsbG8=]}',
     `holds binary data at 'b[0]', which JSON cannot hold; ${AS_TEXT}.`],
    ['a set', '{s: !!set {a: null}}',
     "holds a set at 's', which JSON cannot hold; remove the tag to write it as a plain mapping."],
    ['an ordered mapping', '{o: !!omap [{a: 1}]}',
     "holds an ordered mapping at 'o', which JSON cannot hold; remove the tag to write it as a " +
         'plain list.'],
    ['a merge key as a value', '{x: !!merge "<<"}',
     `holds a merge key at 'x', which JSON cannot hold; ${AS_TEXT}.`],
  ])('a %%YAML 1.1 value that is %s', (_, data, problem) => {
    expect(loaded(V11 + model(data))).toEqual({error: `${LOAD}${DATA} ${problem}`});
  });

  test.each([
    ['.inf', '{a: [1, .inf]}', "kcmd reads as Infinity at 'a[1]'"],
    ['-.inf', '{a: -.inf}', "kcmd reads as -Infinity at 'a'"],
    ['.nan', '{a: .nan}', "kcmd reads as NaN at 'a'"],
    ['a finite literal past the largest double', '{a: 1e400}', "kcmd reads as Infinity at 'a'"],
    ['a key with a dot', '{"b.c": {x: .inf}}', `kcmd reads as Infinity at '["b.c"].x'`],
  ])('a number that is not finite: %s', (_, data, where) => {
    expect(loaded(model(data))).toEqual({error:
        `${LOAD}${DATA} holds a number ${where}, which JSON cannot hold; ${AS_TEXT}.`});
  });

  test.each([['nested', '{a: {__proto__: 1}}', " in 'a'"], ['top-level', '{__proto__: 1}', '']])(
      'a %s __proto__ key', (_, data, where) => {
        expect(loaded(model(data))).toEqual({error:
            `${LOAD}${DATA} has a '__proto__' key${where}, which kcmd does not take; rename it.`});
      });

  // The check runs before the load copies the document, which cannot copy a
  // merge key read as a value, so such a value is refused and does not crash.
  // A block problem then comes before a schema problem.
  test('a block problem comes before the copy and before the schema', () => {
    expect(loaded(V11 + model('{__proto__: 1}', 'block', 'DBT', 'ai_context: {sym: !!merge "<<"}\n')))
        .toEqual({error: `${LOAD}${DATA} has a '__proto__' key, which kcmd does not take; rename it.`});
    expect(loaded(model('{a: .inf}', 'block', 'DBT', 'note: x\n'))).toEqual({error:
        `${LOAD}${DATA} holds a number kcmd reads as Infinity at 'a', which JSON cannot hold; ` +
        `${AS_TEXT}.`});
  });
});

describe('numbers in block data', () => {
  // A number whose written value a double does not keep is refused, since
  // Knowledge Catalog stores doubles (decision 2026-12-13 ~08:08Z).
  const NUMBER = (n: string, push: string, fix = 'quote it to keep its digits') =>
      `${LOAD}${DATA} holds the number ${n} at 'v', which push writes as ${push}; ${fix}.`;
  test.each([
    ['12345678901234567890', '12345678901234567000'],
    ['9007199254740993', '9007199254740992'],
    ['0.1000000000000000055511151231257827', '0.1'],
    ['0x20000000000001', '9007199254740992'],
    ['0o400000000000000001', '9007199254740992'],
  ])('refuses %s', (n, push) => {
    expect(loaded(model(`{v: ${n}}`))).toEqual({error: NUMBER(n, push)});
  });

  test('refuses a tagged number, a merged number and an aliased number', () => {
    expect(loaded(model('{v: !!int "12345678901234567890"}'))).toEqual({error: NUMBER(
        '12345678901234567890', '12345678901234567000', 'quote it with no tag to keep its digits')});
    const custom = 'ai_context: {custom: {b: &b {v: 12345678901234567890}}}\n';
    expect(loaded(V11 + model('{<<: *b, w: 1}', 'block', 'DBT', custom))).toEqual(
        {error: NUMBER('12345678901234567890', '12345678901234567000')});
    expect(loaded(model('{v: *b}', 'block', 'DBT',
                        'ai_context: {custom: {b: &b 12345678901234567890}}\n')))
        .toEqual({error: NUMBER('12345678901234567890', '12345678901234567000')});
  });

  // A form only a %YAML 1.1 document reads as a number keeps the library's
  // number, as on main (Fei, 2026-10-05).
  test('keeps exact numbers and the library\'s %YAML 1.1 numbers', () => {
    expect(loaded(model('{a: 1e21, b: 0.1, c: 007, d: 1.10, e: -0, f: 0x1F, g: 0o17, h: 1.0e+20}')))
        .toEqual({data: {a: 1e21, b: 0.1, c: 7, d: 1.1, e: -0, f: 31, g: 15, h: 1e20}});
    expect(loaded(V11 + model(`{a: 010, b: 0b1${'0'.repeat(52)}1, c: 1_0000_0000_0000_0001, ` +
                              'd: 1:30, e: 1_0.5e3}')))
        .toEqual({data: {a: 8, b: 9007199254740992, c: 10000000000000000, d: 90, e: 10500}});
  });
});

describe('kcmd profiles reads what the load checks', () => {
  const google = (data: string, pre = '') => pre + model(data, 'block', 'GOOGLE');
  test('a GOOGLE block whose data the load accepts gives its profiles', () => {
    expect(googleBlockProfiles(google('{profiles: [{name: prod}]}')).map(p => p.name))
        .toEqual(['prod']);
  });

  // A block whose data the load refuses gives no profiles, so the load's error
  // stops only that model in kcmd profiles.
  test.each([
    ['in its profiles', V11, '{profiles: [{name: prod, entities: [{name: orders, source: 2024-01-01}]}]}',
     `holds a date at 'profiles[0].entities[0].source', which JSON cannot hold; ${AS_TEXT}.`],
    ['outside its profiles', '', '{deployments: .inf, profiles: [{name: prod}]}',
     `holds a number kcmd reads as Infinity at 'deployments', which JSON cannot hold; ${AS_TEXT}.`],
    ['as a number in its profiles', '', '{profiles: [{name: prod, x: 12345678901234567890}]}',
     "holds the number 12345678901234567890 at 'profiles[0].x', which push writes as " +
         '12345678901234567000; quote it to keep its digits.'],
    ['as its shape', '', '[1]', 'is a list; it takes a mapping'],
  ])('a GOOGLE block with a problem %s', (_, pre, data, problem) => {
    const text = google(data, pre);
    expect(googleBlockProfiles(text)).toEqual([]);
    expect(loaded(text)).toEqual({error: `${LOAD}${DATA} ${problem}`});
  });

  test('past a YAML error, such a block gives the YAML error', () => {
    const text = google('{deployments: .inf, profiles: [{name: prod}]}')
                     .replace('name: m\n', 'name: m\ndescription: a\ndescription: b\n');
    expect(() => googleBlockProfiles(text)).toThrow('Map keys must be unique');
  });
});

describe('kcmd import', () => {
  const imported = (text: string) =>
      importSemanticModelYaml(text, {strict: true, flavor: 'ossie'});

  // Import checks block data in the file as written, before its rewrite as
  // block YAML writes each number as its double, and writes no file.
  test('refuses a JSON number a double does not keep', async () => {
    const r = await imported(model('{v: 12345678901234567890}', 'flow'));
    expect([r.errors, r.files]).toEqual([[
      `${LOAD}${DATA} holds the number 12345678901234567890 at 'v', which push writes as ` +
          '12345678901234567000; quote it to keep its digits.'], []]);
  });

  test('rewrites a flow file with an unquoted date as block YAML, keeping the text', async () => {
    const r = await imported(model('{d: 2024-01-01}', 'flow'));
    expect(r.errors).toEqual([]);
    expect(loaded(r.files[0].content)).toEqual({data: {d: '2024-01-01'}});
  });

  // The rewrite of a %YAML 1.1 flow file writes a tagged merge key as a plain
  // key, which changes the block's data, so import refuses it (spec.md:755).
  // The same file in block style is not rewritten and imports.
  test.each([['!!str <<'], ['! <<']])('refuses a %%YAML 1.1 flow file whose %s rewrite changes block data',
                                       async key => {
    const r = await imported(V11 + model(`{${key}: {a: 1}, b: 2}`, 'flow'));
    expect([r.errors, r.files]).toEqual([[
      "kcmd import cannot rewrite this file as block YAML (its rewrite changes the data of " +
          "entry 1 of 'nonportable_extensions' on model 'm'); write it in block style."], []]);
    const block = await imported(V11 + model(`{${key}: {a: 1}, b: 2}`));
    expect(block.errors).toEqual([]);
    expect(loaded(block.files[0].content)).toEqual({data: {a: 1, b: 2}});
  });

  // The library cannot write a merge key or a date of a %YAML 1.1 file in the
  // YAML 1.2 rewrite, and import gives its words.
  test.each([['a merge in block data', '{<<: {a: 1}, b: 2}', '', 'Symbol'],
             ['a date outside block data', '{a: 1}', 'ai_context: {custom: {d: 2024-01-01}}, ', 'Date']])(
      'refuses a %%YAML 1.1 flow file with %s', async (_, data, extra, kind) => {
        const r = await imported(V11 + model(data, 'flow', 'DBT', extra));
        expect([r.errors, r.files]).toEqual([[
          `kcmd import cannot rewrite this file as block YAML (Tag not resolved for ${kind} ` +
              'value); write it in block style.'], []]);
      });
});
