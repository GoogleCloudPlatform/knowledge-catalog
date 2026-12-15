// Tests for 0.3.0 `nonportable_extensions` loading, vanilla GOOGLE mapping
// blocks, block data checks, serialization, catalog emission, pull's read of
// stored blocks, and import integration under KCMD_OSSIE_0_3=1.

import {beforeAll, describe, expect, test} from 'bun:test';
import * as yaml from 'yaml';

import {importSemanticModelYaml} from '../../../src/libts/semantic/import_model';
import {CustomExtension, SemanticModel} from '../../../src/libts/semantic/ir';
import {modelsFromCatalogResources} from '../../../src/libts/semantic/kc_converter';
import {generateCatalogResources} from '../../../src/libts/semantic/knowledge_catalog';
import {googleBlockProfiles, loadModels} from '../../../src/libts/semantic/loader';
import {serializeModelFiles} from '../../../src/libts/semantic/osi_converter';
import {loadSqlEngine} from '../../../src/libts/semantic/sql_parser';
import {pinOssie03, withOssie03} from '../ossie03';

pinOssie03('1');
beforeAll(loadSqlEngine);

const GOOGLE = '0.3.0.dev0/google';
const VANILLA = '0.3.0.dev0';
const table = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
const LOAD_ERROR = 'Semantic model load error: ';
const DBT = {vendor_name: 'DBT', data: {model: 'orders', tags: ['a', {b: 1}], n: null}};
const google = (data: object) => ({nonportable_extensions: [{vendor_name: 'GOOGLE', data}]});

type Level = 'model'|'entity'|'field'|'relationship'|'metric';
const LEVELS: Level[] = ['model', 'entity', 'field', 'relationship', 'metric'];
const both = (text: string) =>
    ({sql: text, nonportable_dialects: [{dialect: 'BIGQUERY', expression: text}]});

function model(version: string, at: Partial<Record<Level, object>> = {}): any {
  const field = (name: string, more = {}) => ({name, expression: both(name), ...more});
  return {
    version, name: 'm', ...at.model,
    datasets: [
      {name: 'orders', source: table('orders'), primary_key: ['id'], ...at.entity,
       fields: [field('id', at.field), field('customer_id')]},
      {name: 'customers', source: table('customers'), primary_key: ['id'], fields: [field('id')]},
    ],
    relationships: [{name: 'to_customers', from: 'orders', to: 'customers',
                     from_columns: ['customer_id'], to_columns: ['id'], ...at.relationship}],
    metrics: [{name: 'n', expression: both('COUNT(orders.id)'), ...at.metric}],
  };
}

const everywhere = (...blocks: object[]) =>
    Object.fromEntries(LEVELS.map(l => [l, {nonportable_extensions: blocks}]));
const blocksOf = (m: SemanticModel) =>
    [m, m.entities[0], m.entities[0].fields[0], m.relationships[0], m.metrics[0]]
        .map(o => o.customExtensions);
const loadError = (text: string, opts: {bindingOptional?: boolean} = {}): string|undefined => {
  try {
    loadModels(text, opts);
    return undefined;
  } catch (err: any) {
    return err.message;
  }
};

describe('0.3.0 nonportable_extensions load and round-trip', () => {
  test.each([['Google', GOOGLE], ['vanilla', VANILLA]])(
      '%s model keeps block mapping data across all five levels and round-trips',
      (_, version) => {
        const [loaded] = loadModels(JSON.stringify(model(version, everywhere(DBT)))).models;
        const kept: CustomExtension[] = [{vendorName: 'DBT', data: DBT.data}];
        expect(blocksOf(loaded)).toEqual(LEVELS.map(() => kept));
        const [file] = serializeModelFiles(loaded).files;
        expect(yaml.parse(file.content).nonportable_extensions).toEqual([DBT]);
        expect(loadModels(file.content).models[0]).toEqual(loaded);
      });

  test('vanilla GOOGLE blocks carry deployments, extends, entity anchor and relationship description as mappings', async () => {
    const graph = 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';
    const vanilla = model(VANILLA, {
      model: google({deployments: [{name: 'g', target: graph}]}),
      entity: google({extends: ['customers']}),
      metric: {expression: both('COUNT(*)'), ...google({entity: 'orders'})},
    });
    vanilla.datasets.reverse();
    vanilla.relationships = [];

    const [loaded] = loadModels(JSON.stringify(vanilla)).models;
    expect(loaded).toMatchObject({
      deployments: [{name: 'g', target: graph}],
      entities: [{name: 'customers'}, {name: 'orders', extends: ['customers']}],
      metrics: [{name: 'n', authoredEntity: 'orders', entity: 'orders'}],
    });
    const [file] = serializeModelFiles(loaded).files;
    const written = yaml.parse(file.content);
    expect(written.nonportable_extensions).toEqual(vanilla.nonportable_extensions);
    expect(written.datasets[1].nonportable_extensions)
        .toEqual(google({extends: ['customers']}).nonportable_extensions);
    expect(written.metrics[0].nonportable_extensions)
        .toEqual(google({entity: 'orders'}).nonportable_extensions);
    expect(loadModels(file.content).models[0]).toEqual(loaded);
    const imported = await importSemanticModelYaml(file.content, {strict: true});
    expect([imported.errors, imported.files]).toEqual([[], [file]]);

    const [withRel] = loadModels(JSON.stringify(
        model(VANILLA, {relationship: google({description: 'who ordered'})}))).models;
    expect(withRel.relationships[0].description).toBe('who ordered');
    expect(yaml.parse(serializeModelFiles(withRel).files[0].content).relationships[0])
        .toMatchObject(google({description: 'who ordered'}));
  });

  const RENAME = "'custom_extensions' is named 'nonportable_extensions' in a 0.3.0 model; " +
      'rename it, and write the data of each block as a mapping.';
  const DATA = "'data' of entry 1 of 'nonportable_extensions'";
  const written = (at: Level, flow: string, version = GOOGLE) => yaml.stringify(
      model(version, {[at]: {nonportable_extensions: [{vendor_name: 'DBT', data: 'DATA'}]}}))
      .replace('data: DATA', `data: ${flow}`);
  const yaml11 = (flow: string, members = '', at: Level = 'model', version = VANILLA) =>
      `%YAML 1.1\n---\n${
          written(at, flow, version)
              .replace('name: m\n', `name: m\nai_context: {instructions: x${
                  members && `, ${members}`}}\n`)
              .replace('- name: n\n', '- name: "n"\n')}`;

  test.each([
    ['custom_extensions on a field', model(VANILLA, {field: {custom_extensions: [DBT]}}),
     `field 'orders.id': ${RENAME}`],
    ['data as JSON text', model(GOOGLE, {model: {nonportable_extensions: [
      {vendor_name: 'DBT', data: '{"model": "orders"}'}]}}),
     `model 'm': ${DATA} is '{"model": "orders"}'; it takes a mapping`],
    ['missing data', model(GOOGLE, {model: {nonportable_extensions: [{vendor_name: 'DBT'}]}}),
     `model 'm': ${DATA} is missing; it takes a mapping`],
    ['null data', model(GOOGLE, {model: {nonportable_extensions: [{vendor_name: 'DBT', data: null}]}}),
     `model 'm': ${DATA} is empty; it takes a mapping`],
    ['empty vendor_name', model(GOOGLE, {metric: {nonportable_extensions: [{vendor_name: '', data: {}}]}}),
     "metric 'n': 'vendor_name' of entry 1 of 'nonportable_extensions' is empty; it takes a " +
         'non-empty string'],
    ['.nan', model(VANILLA, {field: {nonportable_extensions: [{vendor_name: 'DBT', data: {a: [1, NaN]}}]}}),
     `field 'orders.id': ${DATA} holds a number kcmd reads as NaN at 'a[1]', which JSON cannot hold; quote it with no tag to keep it as text.`],
    ['.inf on the model', written('model', '{a: .inf}'),
     `model 'm': ${DATA} holds a number kcmd reads as Infinity at 'a', which JSON cannot hold; quote it with no tag to keep it as text.`],
    ['-.inf in a list on a vanilla dataset', written('entity', '{a: [-.inf]}', VANILLA),
     `dataset 'orders': ${DATA} holds a number kcmd reads as -Infinity at 'a[0]', which JSON cannot hold; quote it with no tag to keep it as text.`],
    ['YAML 1.1 !!merge value', yaml11('{x: !!merge "<<"}'),
     `model 'm': ${DATA} holds a merge key at 'x', which JSON cannot hold; quote it with no tag to keep it as text.`],
    ['YAML 1.1 __proto__ beside !!merge in ai_context', yaml11('{__proto__: 1}', 'sym: !!merge "<<"'), `model 'm': ${DATA} has a '__proto__' key, which kcmd does not take; rename it.`],
    ['bracketed path segments', written('model', '{"": {"b.c": {x: .inf}}}'), `model 'm': ${DATA} holds a number kcmd reads as Infinity at '[""]["b.c"].x', which JSON cannot hold; quote it with no tag to keep it as text.`],
    ...['data', 'nonportable_extensions'].map(name => [
      `YAML 1.1 date data on dataset named ${name}`,
      yaml11('2001-12-14', '', 'entity').replaceAll('orders', name),
      `dataset '${name}': ${DATA} is a date; it takes a mapping`]),
    ['YAML 1.1 date data on metric named data',
     yaml11('2001-12-14', '', 'metric').replace('- name: "n"', '- name: data'),
     `metric 'data': ${DATA} is a date; it takes a mapping`],
    ['custom_extensions on entity named custom_extensions',
     model(GOOGLE, {entity: {custom_extensions: []}}),
     `entity 'custom_extensions': ${RENAME}`, ['orders', 'custom_extensions']],
    ...[['a date', '{d: 2001-12-14}', 'd', 'quote it with no tag to keep it as text'],
        ['a !!timestamp date', '{d: !!timestamp 2001-12-14}', 'd',
         'quote it with no tag to keep it as text'],
        ['binary data', '{b: !!binary aGVsbG8=}', 'b', 'quote it with no tag to keep it as text'],
        ['an ordered mapping', '{o: !!omap [{a: 1}]}', 'o',
         'remove the tag to write it as a plain list'],
        ['a set', '{s: !!set {a: null}}', 's', 'remove the tag to write it as a plain mapping']]
        .map(([kind, flow, at, fix]) => [
          `YAML 1.1 ${kind} value`, yaml11(flow),
          `model 'm': ${DATA} holds ${kind.replace('a !!timestamp date', 'a date')} ` +
              `at '${at}', which JSON cannot hold; ${fix}.`]),
    ['YAML 1.1 timestamp in a list on a field', yaml11('{a: [x, 2024-01-01T00:00:00Z]}', '', 'field'),
     `field 'orders.id': ${DATA} holds a date at 'a[1]', which JSON cannot hold; quote it with no ` +
         'tag to keep it as text.'],
    // A vanilla GOOGLE block's own reading errors on a dataset say "dataset" (#722).
    ['unknown key in a vanilla GOOGLE block on a dataset',
     model(VANILLA, {entity: google({nope: 1})}),
     "dataset 'orders': 'nope' is not a key a GOOGLE nonportable_extensions block takes on a " +
         "dataset; it takes 'extends'."],
    ['YAML 1.1 date in a vanilla GOOGLE block',
     yaml11('{description: 2024-01-01}', '', 'relationship')
         .replace('vendor_name: DBT', 'vendor_name: GOOGLE'),
     `relationship 'to_customers': ${DATA} holds a date at 'description', which JSON cannot hold; ` +
         'quote it with no tag to keep it as text.'],
    ['data as a list', written('model', '[{a: 1}]'), `model 'm': ${DATA} is a list; it takes a mapping`],
    // Block data is checked before the schema, so its problem comes first.
    ['a block problem before an unknown key', written('model', '{a: .inf}').replace('m\n', 'm\nnote: x\n'),
     `model 'm': ${DATA} holds a number kcmd reads as Infinity at 'a', which JSON cannot hold; quote it with no tag to keep it as text.`],
    ['GOOGLE block in mixed case in Google flavor', written('model', '{a: 1}').replace('vendor_name: DBT', 'vendor_name: Google'), "model 'm': a 'GOOGLE' nonportable_extensions block is not accepted in a '0.3.0.dev0/google' document; remove it."],
    // Its data is checked before the advice, so advice is only given for JSON data.
    ['GOOGLE block with a number that is not finite in Google flavor', written('model', '{a: .inf}').replace('vendor_name: DBT', 'vendor_name: Google'), `model 'm': ${DATA} holds a number kcmd reads as Infinity at 'a', which JSON cannot hold; quote it with no tag to keep it as text.`],
    // The advice to write a Google-flavor GOOGLE block as native keys comes
    // only when it holds nothing but keys the Google flavor writes natively at
    // its level, and not for abstract: true on an entity with a source, which
    // the load refuses. Each GOOGLE block on an object gets its own line.
    ['GOOGLE block of native keys in Google flavor',
     model(GOOGLE, {model: google({deployments: [
       {name: 'g', target: table('t').replace('tables', 'propertyGraphs')}]})}),
     "model 'm': a 'GOOGLE' nonportable_extensions block is not accepted in a '0.3.0.dev0/google' document. Everything it would carry is a native key in this flavor; write it as one."],
    ['GOOGLE block of abstract: false in Google flavor', model(GOOGLE, {entity: google({abstract: false})}),
     "entity 'orders': a 'GOOGLE' nonportable_extensions block is not accepted in a '0.3.0.dev0/google' document. Everything it would carry is a native key in this flavor; write it as one."],
    ['GOOGLE block of abstract: true on an entity with a source in Google flavor',
     model(GOOGLE, {entity: google({abstract: true})}),
     "entity 'orders': a 'GOOGLE' nonportable_extensions block is not accepted in a '0.3.0.dev0/google' document; remove it."],
    // With native keys beside it, only 'abstract' is to be removed, so the
    // next load tells the block to write the rest natively.
    ['GOOGLE block of abstract: true and extends on an entity with a source in Google flavor',
     model(GOOGLE, {entity: google({abstract: true, extends: ['customers']})}),
     "entity 'orders': a 'GOOGLE' nonportable_extensions block is not accepted in a '0.3.0.dev0/google' document; remove 'abstract' from it."],
    ['GOOGLE blocks of native keys and of another key in Google flavor',
     model(GOOGLE, {model: {nonportable_extensions: [
       {vendor_name: 'GOOGLE', data: {deployments: [
         {name: 'g', target: table('t').replace('tables', 'propertyGraphs')}]}},
       DBT, {vendor_name: 'GOOGLE', data: {x: 1}}]}}),
     "model 'm': the 'GOOGLE' block at entry 1 of 'nonportable_extensions' is not accepted in a '0.3.0.dev0/google' document. Everything it would carry is a native key in this flavor; write it as one.\n" +
         "model 'm': the 'GOOGLE' block at entry 3 of 'nonportable_extensions' is not accepted in a '0.3.0.dev0/google' document; remove it."],
    // A model's GOOGLE block that holds profiles is told to write each in a
    // profile file, as a native 'profiles' key is, so the bindings are kept. A
    // block with more keys keeps them, and the next load gives their advice.
    ['GOOGLE block of profiles in Google flavor',
     model(GOOGLE, {model: google({profiles: [
       {name: 'prod', entities: [{name: 'orders', source: table('prod_orders')}]}]})}),
     "model 'm': a 'GOOGLE' nonportable_extensions block is not accepted in a '0.3.0.dev0/google' document; write each binding profile in its own sidecar file 'm.profile.<name>.yaml', and remove it."],
    ['GOOGLE block of profiles and deployments in Google flavor',
     model(GOOGLE, {model: google({
       profiles: [{name: 'prod', entities: [{name: 'orders', source: table('prod_orders')}]}],
       deployments: [{name: 'g', target: table('t').replace('tables', 'propertyGraphs')}]})}),
     "model 'm': a 'GOOGLE' nonportable_extensions block is not accepted in a '0.3.0.dev0/google' document; write each binding profile in its own sidecar file 'm.profile.<name>.yaml', and remove 'profiles' from it."],
    // A key with no place is named, so the native keys beside it are kept.
    ['GOOGLE block with a key no level takes in Google flavor', model(GOOGLE, {entity: google({extends: ['customers'], x: 1})}),
     "entity 'orders': a 'GOOGLE' nonportable_extensions block is not accepted in a '0.3.0.dev0/google' document; remove 'x' from it."],
    ['GOOGLE block with only keys no level takes in Google flavor', model(GOOGLE, {entity: google({x: 1, y: 2})}),
     "entity 'orders': a 'GOOGLE' nonportable_extensions block is not accepted in a '0.3.0.dev0/google' document; remove it."],
    ['GOOGLE block with a key native at another level in Google flavor', model(GOOGLE, {relationship: google({entity: 'orders'})}),
     "relationship 'to_customers': a 'GOOGLE' nonportable_extensions block is not accepted in a '0.3.0.dev0/google' document; remove it."],
    ['empty GOOGLE block in Google flavor', model(GOOGLE, {metric: google({})}),
     "metric 'n': a 'GOOGLE' nonportable_extensions block is not accepted in a '0.3.0.dev0/google' document; remove it."],
    ['nested __proto__ key', model(VANILLA, {model: google(JSON.parse('{"a": {"__proto__": {}}}'))}), `model 'm': ${DATA} has a '__proto__' key in 'a', which kcmd does not take; rename it.`],
    ['deploymentTargets in vanilla block', model(VANILLA, {model: google({deploymentTargets: []})}), "model 'm': 'deploymentTargets' is no longer supported; use 'deployments' inside the GOOGLE nonportable_extensions block instead, for example deployments: [{name: default, target: <target>}]."],
    ['plain relationship description in vanilla', model(VANILLA, {relationship: {description: 'd'}}), "relationship 'to_customers': a '0.3.0.dev0' document cannot carry a plain 'description' on a relationship, since Ossie's Relationship has no such key. The description is still available; carry it in a GOOGLE block on the relationship:\n  nonportable_extensions:\n    - vendor_name: GOOGLE\n      data:\n        description: \"...\"\nor set the document version to '" + GOOGLE + "'."],
  ])('refuses %s', (_, doc, message, [from, to] = ['', '']) => {
    const text = typeof doc === 'string' ? doc : yaml.stringify(doc).replaceAll(from, to);
    expect(loadError(text)).toBe(LOAD_ERROR + message);
  });

  // A GOOGLE block holding abstract: true is told to be removed, too, when its
  // entity names another part of a table: a primary_key, unique_keys or a
  // field with an expression, which push refuses on an abstract entity. `base`
  // names none until the row adds one. The load does not require its source,
  // as import, kcmd profiles and a catalog-only push load.
  test.each([
    ['a primary_key', {primary_key: ['id']}],
    ['unique_keys', {unique_keys: [['id']]}],
    ['a field with an expression', {fields: [{name: 'id', expression: both('id')}]}],
  ])('refuses GOOGLE block of abstract: true on an entity with %s in Google flavor', (_, part) => {
    const doc = model(GOOGLE);
    doc.datasets.push({name: 'base', fields: [{name: 'id'}], ...part, ...google({abstract: true})});
    expect(loadError(JSON.stringify(doc), {bindingOptional: true})).toBe(
        LOAD_ERROR + "entity 'base': a 'GOOGLE' nonportable_extensions block is not accepted " +
        "in a '0.3.0.dev0/google' document; remove it.");
  });

  // A number in block data is refused only when the JSON text push writes for
  // it, `m`, has another value than the number written.
  const pushed = (n: string) => JSON.stringify(Number(n.replace(/_/g, '')));
  const NUMBER = (n: string, at = 'num', m = pushed(n)) => `${DATA} holds the number ${n} at ` +
      `'${at}', which push writes as ${m}; quote it to keep its digits.`;
  // A number with a tag stays a number when quoted, so its advice drops the
  // tag too.
  const TAGGED = (n: string, m: string) => `${DATA} holds the number ${n} at 'num', which push ` +
      `writes as ${m}; quote it with no tag to keep its digits.`;
  // In a %YAML 1.1 file, `n` is a boolean.
  const yamlNum = (flow: string) => yaml11(flow.replace('{num:', '{v:'));
  test.each([
    ...['12345678901234567890', '9007199254740993', '123456789012345678',
        '0.1000000000000000055511151231257827', '3.14159265358979323846', '1234567890123456.7',
        '3e-324', '1e-400'].map(n => [n, written('model', `{num: ${n}}`), `model 'm': ${NUMBER(n)}`]),
    ['integer past 2^53 on a metric', written('metric', '{id: 9007199254740993}'),
     `metric 'n': ${NUMBER('9007199254740993', 'id')}`],
    ['in a list on a field', written('field', '{a: [1, 12345678901234567890]}'),
     `field 'orders.id': ${NUMBER('12345678901234567890', 'a[1]')}`],
    ['in a vanilla GOOGLE block',
     written('relationship', '{description: 12345678901234567890}', VANILLA)
         .replace('vendor_name: DBT', 'vendor_name: GOOGLE'),
     `relationship 'to_customers': ${NUMBER('12345678901234567890', 'description')}`],
    ['hexadecimal past 2^53', written('model', '{num: 0x20000000000001}'),
     `model 'm': ${NUMBER('0x20000000000001')}`],
    ['quoted with !!int', written('model', '{num: !!int "12345678901234567890"}'),
     `model 'm': ${TAGGED('12345678901234567890', '12345678901234567000')}`],
    ['plain with !!float in a YAML 1.1 file',
     yamlNum('{num: !!float 0.1000000000000000055511151231257827}'),
     `model 'm': ${TAGGED('0.1000000000000000055511151231257827', '0.1').replace("'num'", "'v'")}`],
  ])('refuses the number %s in block data', (_, text, message) => {
    expect(loadError(text)).toBe(LOAD_ERROR + message);
  });

  test('a tagged number quoted with no tag, as the advice says, loads as text', () => {
    expect(loadModels(written('model', '{num: "12345678901234567890"}')).models[0].customExtensions)
        .toEqual([{vendorName: 'DBT', data: {num: '12345678901234567890'}}]);
  });

  test.each<[string, string, Level, unknown]>([
    ...['1e21', '1.5e300', '9007199254740992', '-9007199254740992', '1e20',
        '1.7976931348623157e308', '0.1', '0.30000000000000004', '1.10', '1e2', '.5', '+1', '007',
        '0x1F', '0o17', '4503599627370495.5', '5e-324', '-0']
        .map((n): [string, string, Level, unknown] =>
            [n, written('model', `{num: ${n}}`), 'model', Number(n)]),
    ['float 1.0e+20 on a relationship', written('relationship', '{num: 1.0e+20}'), 'relationship',
     1e20],
    ['YAML 1.1 forms', yaml11('{num: [007, 0b101, 1_000, 1:30, 190:20:30.15, 0x1_F, 1_0.5e3]}'),
     'model', [7, 5, 1000, 90, 685230.15, 31, 10500]],
    // A form only a %YAML 1.1 document reads as a number keeps the number the
    // library reads, as on main (Fei, 2026-10-05).
    ['YAML 1.1 forms past 2^53',
     yaml11(`{num: [0b1${'0'.repeat(52)}1, 1_0000_0000_0000_0001, ` +
            '1:00:00.1000000000000000055511151231257827, 010]}'),
     'model', [9007199254740992, 10000000000000000, 3600.1, 8]],
  ])('keeps the number %s in block data', (_, text, level, value) => {
    const data = blocksOf(loadModels(text).models[0])[LEVELS.indexOf(level)]?.[0].data as
        {num: unknown};
    expect(data).toEqual({num: value});
    // toEqual does not tell -0 from 0.
    expect(Object.is(data.num, value) || typeof value === 'object').toBe(true);
  });

  test('keeps dates written as strings and the spellings spec.md lets a loader read either way', () => {
    const text = written('model', "{q: '2024-01-01', s: \"2024-01-01T00:00:00Z\", t: !!str 2024-01-01, " +
                                      "u: ! 2024-01-01, v: 2024-01, w: 2024-01-01x, '2024-01-02': a, " +
                                      'y: yes, n: NO, o: 010, e: 1e3}', VANILLA);
    const [loaded] = loadModels(text).models;
    expect(loaded.customExtensions).toEqual([{vendorName: 'DBT', data: {
      q: '2024-01-01', s: '2024-01-01T00:00:00Z', t: '2024-01-01', u: '2024-01-01', v: '2024-01',
      w: '2024-01-01x', '2024-01-02': 'a', y: 'yes', n: 'NO', o: 10, e: 1000,
    }}]);
    // kcmd writes each such string quoted, so its own file reads back.
    const [file] = serializeModelFiles(loaded).files;
    expect(loadModels(file.content).models[0]).toEqual(loaded);
  });

  test('quoted keys, and merge shadowing in a %YAML 1.1 file, load as the library reads them', () => {
    expect(loadModels(written('model', '{"1": a, "true": b}')).models[0].customExtensions)
        .toEqual([{vendorName: 'DBT', data: {1: 'a', true: 'b'}}]);
    for (const [text, data] of [
      [yaml11('{<<: [], x: {<<: [], b: 2}}'), {x: {b: 2}}],
      [yaml11('{<<: *base, x: {ok: b}}', 'base: &base {x: {1: a}, z: 2}'), {x: {ok: 'b'}, z: 2}],
      [yaml11('{x: {1: a}, *kx : {ok: 1}}', 'kx: &kx x'), {x: {ok: 1}}],
      [yaml11('{<<: [*first, *second]}',
              'first: &first {x: {ok: b}}, second: &second {x: {1: a}, z: 2}'), {x: {ok: 'b'}, z: 2}],
    ] as const) {
      expect(loadModels(text).models[0].customExtensions).toEqual([{vendorName: 'DBT', data}]);
    }
  });

  // The library merges a plain << and a !!merge "<<" in a %YAML 1.1 file.
  // With no directive, << is an ordinary key, with or without the tag.
  test('a merge key merges in a YAML 1.1 file; with no directive << is a key', () => {
    const blocks = (text: string) => loadModels(text).models[0].customExtensions;
    expect(blocks(written('model', '{!!merge "<<": {a: 1}}', VANILLA)))
        .toEqual([{vendorName: 'DBT', data: {'<<': {a: 1}}}]);
    expect(blocks(written('model', '{<<: {a: 1}}', VANILLA)))
        .toEqual([{vendorName: 'DBT', data: {'<<': {a: 1}}}]);
    expect(blocks(yaml11('{!!merge "<<": {a: 1}}'))).toEqual([{vendorName: 'DBT', data: {a: 1}}]);
    expect(blocks(yaml11('{<<: {a: 1}}'))).toEqual([{vendorName: 'DBT', data: {a: 1}}]);
  });

  // A GOOGLE block whose data the load refuses gives kcmd profiles no
  // profiles, so the load's error stops only that model. Entries keep the
  // load's numbers.
  test('googleBlockProfiles skips GOOGLE data the load refuses and matches loadModels entry index', () => {
    expect(googleBlockProfiles(yaml.stringify(model(VANILLA, {model: {nonportable_extensions: [
      {vendor_name: 'GOOGLE', data: '{"profiles": [{"name": "prod"}]}'}]}})))).toEqual([]);
    const date = yaml11('{a: 1}').replace(
        'data: {a: 1}\n', 'data: {a: 1}\n  - {vendor_name: GOOGLE, data: 2001-12-14}\n');
    expect(googleBlockProfiles(date)).toEqual([]);
    expect(loadError(date)).toBe(`${LOAD_ERROR}model 'm': 'data' of entry 2 of ` +
        "'nonportable_extensions' is a date; it takes a mapping");
    const badProfile = yaml11('{a: 1}').replace(
        'data: {a: 1}\n',
        'data: {a: 1}\n  - {vendor_name: GOOGLE, data: {}}\n' +
            '  - {vendor_name: GOOGLE, data: {profiles: [{name: prod, x: 2001-12-14}]}}\n');
    expect(googleBlockProfiles(badProfile)).toEqual([]);
    expect(loadError(badProfile)).toBe(
        `${LOAD_ERROR}model 'm': 'data' of entry 3 of 'nonportable_extensions' holds a date at ` +
        "'profiles[0].x', which JSON cannot hold; quote it with no tag to keep it as text.");
    const bigNumber = yaml11('{a: 1}').replace(
        'data: {a: 1}\n',
        'data: {a: 1}\n  - {vendor_name: GOOGLE, data: {profiles: [{name: prod, x: 12345678901234567890}]}}\n');
    expect(googleBlockProfiles(bigNumber)).toEqual([]);
    expect(loadError(bigNumber)).toBe(
        `${LOAD_ERROR}model 'm': 'data' of entry 2 of 'nonportable_extensions' holds the number ` +
        "12345678901234567890 at 'profiles[0].x', which push writes as 12345678901234567000; " +
        'quote it to keep its digits.');
  });

  // Past a YAML error, kcmd profiles gives the YAML error. A block list written
  // as one mapping, which the load refuses but kcmd profiles reads as one
  // block, has its block data checked as the load checks a block's.
  const thrown = (text: string) => {
    try {
      return googleBlockProfiles(text);
    } catch (err: any) {
      return err.message;
    }
  };
  const PROFILE = '{vendor_name: GOOGLE, data: {profiles: [{name: prod, x: .inf}]}}';
  test('googleBlockProfiles gives the YAML error past a YAML error', () => {
    const listed = written('model', '{a: 1}', VANILLA)
                       .replace('data: {a: 1}\n', `data: {a: 1}\n  - ${PROFILE}\n`);
    const twice = listed.replace('name: m\n', 'name: m\ndescription: a\ndescription: b\n');
    expect(thrown(twice)).toBe(
        `${LOAD_ERROR}could not parse input: Map keys must be unique at line 4, column 1:\n\n` +
        'description: a\ndescription: b\n^\n');
    expect(thrown(twice)).toBe(loadError(twice));
  });

  test('googleBlockProfiles checks block data in a one-mapping block list', () => {
    const one = (block: string) =>
        yaml.stringify(model(VANILLA, {model: {nonportable_extensions: 'ONE'}}))
            .replace('nonportable_extensions: ONE', `nonportable_extensions: ${block}`);
    expect(thrown(one(PROFILE))).toEqual([]);
    expect(thrown(one(PROFILE.replace(', x: .inf', ''))).map((p: any) => p.name))
        .toEqual(['prod']);
    expect(loadError(one(PROFILE))).toBe(
        `${LOAD_ERROR}model 'm': 'nonportable_extensions' is a mapping; it takes a list`);
  });
});

describe('0.3.0 serialization, catalog emission, stored block reads, and import', () => {
  const REMOVES = 'and a push from the pulled file removes it from Knowledge Catalog';
  const OLD = '0.2.0.dev0/google';
  const stored = (version: string, more: Partial<SemanticModel>): SemanticModel => ({
    name: 'm', version: version as SemanticModel['version'], relationships: [], metrics: [],
    entities: [{name: 'orders', dataSource: '', keys: [], fields: []}], ...more,
  });

  test.each([
    ['lowercase google in Google flavor', GOOGLE, {vendorName: 'google', data: {}}, undefined,
     ["model 'm': 1 GOOGLE nonportable_extensions block(s) have no representation under " +
         `'0.3.0.dev0/google' and are not serialized, ${REMOVES}`]],
    ['mixed-case Google in vanilla', VANILLA, {vendorName: 'Google', data: {}}, undefined,
     ["model 'm': 1 GOOGLE nonportable_extensions block(s) are not serialized under " +
         `'0.3.0.dev0', ${REMOVES}; its GOOGLE block is written from its own fields`]],
    ['0.2.0.dev0 keeps JSON string and empty vendor unchanged', OLD,
     {vendorName: '', data: '{"a": 1}'}, [{vendor_name: '', data: '{"a": 1}'}], []],
  ] as const)('serializer handles %s', (_, version, block, blocks, warnings) => {
    const out = serializeModelFiles(
        stored(version, {customExtensions: [block as CustomExtension]}), {logical: true});
    const doc = yaml.parse(out.files[0].content);
    expect(version === OLD ? doc.semantic_model[0].custom_extensions : doc.nonportable_extensions)
        .toEqual(blocks);
    expect(out.warnings.filter(w => w.startsWith("model 'm':"))).toEqual([...warnings]);
  });

  test('serializer warns for vanilla field GOOGLE blocks and action blocks', () => {
    expect(serializeModelFiles(stored(VANILLA, {entities: [{
      name: 'orders', dataSource: '', keys: [], fields: [{name: 'id', sql: 'o_id', customExtensions: [
        {vendorName: 'GOOGLE', data: {}}, {vendorName: 'google', data: {}}]}]}]}), {logical: true})
        .warnings).toContain(
            "field 'id': 2 GOOGLE nonportable_extensions block(s) have no representation on a " +
            "field under '0.3.0.dev0' and are not serialized, and a push from the pulled file " +
            'removes them from Knowledge Catalog');
    expect(serializeModelFiles(stored(GOOGLE, {actions: [
      {name: 'a', parameters: [], customExtensions: [{vendorName: 'DBT', data: {}}]}]}),
      {logical: true}).warnings).toContain(
          "action 'a': 1 nonportable_extensions block(s) have no representation under " +
          "'0.3.0.dev0/google' and are not serialized");
  });

  // Pull reads a stored 0.3.0 record's JSON text back into the mapping. A
  // record whose data is not JSON text of an object or holds a value the
  // 0.3.0 load refuses stops the read, so pull writes nothing for the model
  // (spec.md:755: consumers preserve data they do not understand). The
  // numbers are checked against the text, where JSON reads a bare carriage
  // return as a space.
  const STOPS = (what: string) =>
      `model 'm': ${what}, so pull wrote nothing for model 'm'. Fix or remove the block in ` +
      'Knowledge Catalog, then pull again.';
  const STORED = (problem: string) => STOPS(`the stored data of its 'DBT' extension block ${problem}`);
  // What pull reads from a 0.3.0 model whose one stored record is `record`.
  const pulledFrom = (record: Record<string, unknown>) => {
    const {entries} = generateCatalogResources(
        stored(VANILLA, {customExtensions: [{vendorName: 'DBT', data: {}}]}),
        {project: 'p', location: 'us', entryGroup: 'eg'});
    entries[0].aspects!['dataplex-types.global.semantic-extensions'].data!.customExtensions =
        [record];
    return modelsFromCatalogResources(entries);
  };
  test.each<[string, unknown, CustomExtension[]|string]>([
    ['JSON text of an object', '{"a": 1}', [{vendorName: 'DBT', data: {a: 1}}]],
    ['text that is not JSON', 'not json', STORED('is not JSON text of an object')],
    ['JSON text of a list', '[1]', STORED('is not JSON text of an object')],
    ['a mapping', {a: 1}, STORED('is not JSON text of an object')],
    ['a non-finite JSON number', '{"a": 1e999}',
     STORED("holds a number kcmd reads as Infinity at 'a', which JSON cannot hold")],
    ['a JSON number a double does not keep', '{"a": [12345678901234567890]}',
     STORED("holds the number 12345678901234567890 at 'a[0]', which kcmd reads as " +
            '12345678901234567000')],
    ['a JSON number a double keeps', '{"a": 1e21}', [{vendorName: 'DBT', data: {a: 1e21}}]],
    ['a JSON number before a bare carriage return', '{"a": 12345678901234567890\r}',
     STORED("holds the number 12345678901234567890 at 'a', which kcmd reads as " +
            '12345678901234567000')],
    ['a JSON number after a bare carriage return', '{"b": 1,\r"a": [12345678901234567890]}',
     STORED("holds the number 12345678901234567890 at 'a[0]', which kcmd reads as " +
            '12345678901234567000')],
    ['a JSON key set twice across a bare carriage return',
     '{"a": 0.1000000000000000055511151231257827,\r"a": 0.1}', [{vendorName: 'DBT', data: {a: 0.1}}]],
    ['a __proto__ key', '{"__proto__": 1}', STORED("has a '__proto__' key, which kcmd does not take")],
  ])('pull reads stored data that is %s', (_, data, blocks) => {
    if (typeof blocks === 'string') {
      expect(() => pulledFrom({vendorName: 'DBT', data})).toThrow(new Error(blocks));
      return;
    }
    const read = pulledFrom({vendorName: 'DBT', data});
    expect(read.models[0].customExtensions).toEqual(blocks);
    expect(read.warnings).toEqual([]);
  });

  // Dataplex gives no vendorName for an empty one.
  test('pull stops on a stored record with no vendor name', () => {
    for (const record of [{data: '{}'}, {vendorName: '', data: '{}'}]) {
      expect(() => pulledFrom(record)).toThrow(new Error(STOPS(
          "its stored extension block has an empty vendor name, which a '0.3.0.dev0' document " +
          'does not take')));
    }
  });

  // A 0.3.0 write leaves out every GOOGLE record, whatever its data, so pull
  // reads one as stored and the write warns that it leaves it out.
  test('pull keeps a stored GOOGLE record as stored, which the write leaves out', () => {
    const read = pulledFrom({vendorName: 'google', data: 'not json'});
    expect(read.models[0].customExtensions).toEqual([{vendorName: 'google', data: 'not json'}]);
    expect(serializeModelFiles(read.models[0], {logical: true}).warnings).toContain(
        "model 'm': 1 GOOGLE nonportable_extensions block(s) are not serialized under " +
        `'0.3.0.dev0', ${REMOVES}; its GOOGLE block is written from its own fields`);
  });

  test('catalog emitter filters GOOGLE case-insensitively only for 0.3.0', () => {
    const kcOpts = {project: 'p', location: 'us', entryGroup: 'eg'};
    const extKey = 'dataplex-types.global.semantic-extensions';
    const v03 = generateCatalogResources(
        stored(GOOGLE, {customExtensions: [{vendorName: 'google', data: {}}]}), kcOpts);
    expect(v03.entries[0].aspects?.[extKey]).toBeUndefined();
    const v02 = generateCatalogResources(
        stored(OLD, {customExtensions: [{vendorName: 'google', data: '{}'}]}), kcOpts);
    expect(v02.entries[0].aspects?.[extKey]?.data).toEqual({
      customExtensions: [{vendorName: 'google', data: '{}'}],
    });
  });

  test.each<[string, string, string[]]>([
    // Import runs push's check that Knowledge Catalog can store each aspect,
    // which a vendor block passes.
    ['no error for a DBT block on each level',
     JSON.stringify(model(VANILLA, everywhere(DBT))), []],
    ['relationship description advice',
     JSON.stringify(model(VANILLA, {relationship: {description: 'who ordered'}})),
     ["relationship 'to_customers': move 'description' into a GOOGLE nonportable_extensions " +
          "block for '0.3.0.dev0'."]],
    ['unanchored metric advice',
     JSON.stringify(model(VANILLA, {metric: {expression: both('COUNT(*)')}})),
     ["metric 'n': its expression reaches no declared dataset; set 'entity' in a GOOGLE " +
          "nonportable_extensions block on the metric (or use version '0.3.0.dev0/google' and " +
          "set 'entity' on the metric), or scope its expression to one dataset."]],
    ['bad names inside GOOGLE block',
     JSON.stringify(model(VANILLA, {model: google({
       deployments: [{name: 'bad name!', target: table('t').replace('tables', 'propertyGraphs')}],
     })})).replaceAll('"orders"', '"Cust omer"'),
     ["model 'm': Deployment name 'bad name!' is not valid; names must match " +
          '^[A-Za-z][A-Za-z0-9_-]*$: a letter, then letters, digits, underscores or hyphens.',
      "Dataset name 'Cust omer' is not valid; names must match ^[A-Za-z][A-Za-z0-9_]*$: a " +
          'letter, then letters, digits or underscores.']],
    ['long description inside GOOGLE block',
     JSON.stringify(model(VANILLA, {relationship: google({description: 'x'.repeat(2001)})})),
     ["relationship 'to_customers': 'description' has 2001 characters; shorten it to 2000 or " +
          'fewer.']],
  ])('import reports %s', async (_, text, errors) => {
    expect((await importSemanticModelYaml(text, {strict: true, flavor: 'ossie'})).errors)
        .toEqual(errors);
  });

  test('import refuses a %YAML 1.1 date in block data and writes no file', async () => {
    const text = `%YAML 1.1\n---\n${yaml.stringify(model(VANILLA, {model: {nonportable_extensions: [
      {vendor_name: 'DBT', data: 'DATA'}]}}))}`.replace('data: DATA', 'data: {d: 2024-01-01}')
        .replace('- name: n\n', '- name: "n"\n');
    const imported = await importSemanticModelYaml(text, {strict: true, flavor: 'ossie'});
    expect([imported.errors, imported.files]).toEqual([[
      `${LOAD_ERROR}model 'm': 'data' of entry 1 of 'nonportable_extensions' holds a date at 'd', ` +
          'which JSON cannot hold; quote it with no tag to keep it as text.',
    ], []]);
  });

  // Import rewrites a JSON or flow-mapping file as block YAML, which writes
  // each number as its double. It refuses what the load refuses in the file
  // as written, as push does, and writes no file. The file the advice gives
  // imports.
  const flowFile = (data: object, ...swaps: Array<[string, string]>) => swaps.reduce(
      (text, [from, to]) => text.replace(from, to),
      JSON.stringify(model(GOOGLE, {model: {nonportable_extensions: [{vendor_name: 'DBT', data}]}})));
  test.each([
    ['a JSON number a double does not keep', flowFile({n: 'N'}, ['"N"', '12345678901234567890']),
     "holds the number 12345678901234567890 at 'n', which push writes as 12345678901234567000; quote " +
         'it to keep its digits.'],
  ])('import refuses %s and writes no file', async (_, text, problem) => {
    const imported = await importSemanticModelYaml(text, {strict: true, flavor: 'google'});
    expect([imported.errors, imported.files]).toEqual([
      [`${LOAD_ERROR}model 'm': 'data' of entry 1 of 'nonportable_extensions' ${problem}`], []]);
  });

  test('import writes a JSON file whose number is quoted as the advice says', async () => {
    const imported = await importSemanticModelYaml(
        flowFile({n: '12345678901234567890', d: '2024-01-01'}), {strict: true, flavor: 'google'});
    expect(imported.errors).toEqual([]);
    expect(yaml.parse(imported.files[0].content).nonportable_extensions)
        .toEqual([{vendor_name: 'DBT', data: {n: '12345678901234567890', d: '2024-01-01'}}]);
  });

  test.each([
    ['0', '0.2.0.dev0 mapping GOOGLE data', yaml.stringify({
      version: '0.2.0.dev0', semantic_model: [{
        name: 'm',
        custom_extensions: [{vendor_name: 'GOOGLE', data: {deployments: [{name: 'bad name!'}]}}],
        datasets: [{name: 'orders', source: table('orders'), primary_key: ['id'], fields: [
          {name: 'id', expression: {dialects: [{dialect: 'BIGQUERY', expression: 'o_id'}]}}]}],
      }],
    }), "model 'm': 'data' of entry 1 of 'custom_extensions' is a mapping; it takes a string"],
    ['1', '0.3.0 JSON-string GOOGLE data', yaml.stringify(model(VANILLA, {model: {
      nonportable_extensions: [{vendor_name: 'GOOGLE', data: '{"deployments": [{"name": "bad name!"}]}'}],
    }})),
     "model 'm': 'data' of entry 1 of 'nonportable_extensions' is '{\"deployments\": [{\"name\": " +
         "\"bad name!\"}]}'; it takes a mapping"],
  ])('flag %s: import delegates %s to loader error', (flag, _, text, error) =>
      withOssie03(flag, async () => {
        expect((await importSemanticModelYaml(text, {strict: true, flavor: 'ossie'})).errors)
            .toEqual([LOAD_ERROR + error]);
      }));
});
