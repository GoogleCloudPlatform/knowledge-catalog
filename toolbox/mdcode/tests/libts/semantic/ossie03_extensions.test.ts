// Tests for 0.3.0 `nonportable_extensions` loading, vanilla GOOGLE mapping
// blocks, YAML 1.1 key/value checks, serialization, catalog emission/refusal,
// and import integration under KCMD_OSSIE_0_3=1.

import {beforeAll, describe, expect, test} from 'bun:test';
import * as yaml from 'yaml';

import {ApiContext} from '../../../src/libts/gcp/context';
import {deployKnowledgeCatalog} from '../../../src/libts/semantic/deploy_knowledge_catalog';
import {importSemanticModelYaml} from '../../../src/libts/semantic/import_model';
import {CustomExtension, SemanticModel} from '../../../src/libts/semantic/ir';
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
const loadError = (text: string): string|undefined => {
  try {
    loadModels(text);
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
  const KEY = (key: string, read: string, where = '') => `${DATA} has the key ${key}${where}, ` +
      `which YAML reads as ${read}; write the key as a quoted string with no tag.`;
  const yaml11 = (flow: string, members = '', at: Level = 'model') => `%YAML 1.1\n---\n${
      written(at, flow, VANILLA)
          .replace('name: m\n', `name: m\nai_context: {instructions: x${
              members && `, ${members}`}}\n`)
          .replace('- name: n\n', '- name: "n"\n')}`;
  const custom = (text: string, members: string) =>
      text.replace('name: m\n', `name: m\nai_context: {custom: {${members}}}\n`);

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
     `field 'orders.id': ${DATA} holds a number that is not finite at 'a[1]', which JSON cannot hold; quote it with no tag to keep it as text.`],
    ['float 1.0e+20', written('relationship', '{id: 1.0e+20}'),
     `relationship 'to_customers': ${DATA} holds a whole number past 2^53 - 1 at 'id', and kcmd refuses every such number, floats such as 1.0e+20 included; quote it with no tag to keep its digits.`],
    ['integer key beside quoted key', written('model', '{1: a, "1": b}'), `model 'm': ${KEY('1', 'a number')}`],
    ['boolean key under entities', written('entity', '{true: a}').replace('datasets:', 'entities:'), `entity 'orders': ${KEY('true', 'a boolean')}`],
    ['nested null key', written('field', '{x: {null: a}}'), `field 'orders.id': ${KEY('null', 'null', " in 'x'")}`],
    ['multi-line list key', written('metric', '{x: [{[a,\n          b]: b}]}', VANILLA), `metric 'n': ${KEY('[a, b]', 'a list', " in 'x[0]'")}`],
    ['mapping key', written('model', '{? {a: 1} : b}'), `model 'm': ${KEY('{a: 1}', 'a mapping')}`],
    ['explicit block-mapping key', written('model', '\n      ? a: 1\n      : b'), `model 'm': ${KEY('a: 1', 'a mapping')}`],
    ['tagged key', written('model', '{!!int "7": a}'), `model 'm': ${KEY('"7"', 'a number')}`],
    ['empty key', written('model', '{? : a}'), `model 'm': ${DATA} has an empty key, which YAML reads as null; write the key as a quoted string with no tag.`],
    ['key inside aliased mapping', custom(written('model', '{a: *k}'), 'k: &k {3: c}'), `model 'm': ${KEY('3', 'a number', " in 'a'")}`],
    ['merged key beside quoted key', yaml11('{<<: *base, "1": b}', 'base: &base {1: a}'), `model 'm': ${KEY('1', 'a number')}`],
    ['YAML 1.1 date key', yaml11('{2001-12-14: a}'), `model 'm': ${KEY('2001-12-14', 'a value other than a string')}`],
    ['YAML 1.1 !!pairs nested non-string key', yaml11('{p: !!pairs [{a: {1: a, "1": b}}]}'), `model 'm': ${KEY('1', 'a number', " in 'p[0].a'")}`],
    ['YAML 1.1 !!str << merge key', yaml11('{!!str <<: *base, "1": b}', 'base: &base {1: a}'), `model 'm': ${KEY('1', 'a number')}`],
    ['YAML 1.1 aliased merge key', yaml11('{*m : {x: {1: a, "1": b}}, x: {ok: 1}}', 'b: &b {ok: 1}, d: {&m << : *b}'), `model 'm': ${KEY('<<', 'a value other than a string')}`],
    ['YAML 1.1 !!merge value', yaml11('{x: !!merge "<<"}'), `model 'm': ${DATA} holds a value of a kind JSON does not have at 'x', which JSON cannot hold; write it as a JSON value with no tag.`],
    ['YAML 1.1 __proto__ beside !!merge in ai_context', yaml11('{__proto__: 1}', 'sym: !!merge "<<"'), `model 'm': ${DATA} has a '__proto__' key, which kcmd does not take; rename it.`],
    ['bracketed path segments', written('model', '{"": {"b.c": {1: x}}}'), `model 'm': ${KEY('1', 'a number', ` in '[""]["b.c"]'`)}`],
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
        ['binary data', '{b: !!binary aGVsbG8=}', 'b', 'quote it with no tag to keep it as text'],
        ['an ordered mapping', '{o: !!omap [{a: 1}]}', 'o',
         'remove the tag to write it as a plain list'],
        ['a set', '{s: !!set {a: null}}', 's', 'remove the tag to write it as a plain mapping']]
        .map(([kind, flow, at, fix]) => [`YAML 1.1 ${kind} value`, yaml11(flow),
                                         `model 'm': ${DATA} holds ${kind} at '${at}', which ` +
                                             `JSON cannot hold; ${fix}.`]),
    ['key in merged blocks', `%YAML 1.1\n---\n${
         custom(written('model', '{}'), 'base: &base {nonportable_extensions: ' +
                                        '[{vendor_name: DBT, data: {1: a, "1": b}}]}')
             .replace('    primary_key:', '    <<: *base\n    primary_key:')
             .replace('- name: n\n', '- name: "n"\n')}`,
     `entity 'orders': ${KEY('1', 'a number')}`],
    ['key under alias key', custom(written('model', '{1: a}').replace('\nnonportable_extensions:', '\n*n :'), 'n: &n nonportable_extensions'), `model 'm': ${KEY('1', 'a number')}`],
    ['data as list comes before key check', written('model', '[{1: a}]'), `model 'm': ${DATA} is a list; it takes a mapping`],
    ['unknown key comes before key check', written('model', '{1: a}').replace('m\n', 'm\nnote: x\n'), "the document: unknown key 'note'; it takes 'version', 'name', 'description', 'ai_context', 'datasets', 'relationships', 'metrics', 'nonportable_extensions', 'deployments', 'actions' and 'constraints'"],
    ['GOOGLE block in mixed case in Google flavor', written('model', '{1: a}').replace('vendor_name: DBT', 'vendor_name: Google'), "model 'm': a 'GOOGLE' nonportable_extensions block is not accepted in a '0.3.0.dev0/google' document. Everything it would carry is a native key in this flavor; write it as one."],
    ['nested __proto__ key', model(VANILLA, {model: google(JSON.parse('{"a": {"__proto__": {}}}'))}), `model 'm': ${DATA} has a '__proto__' key in 'a', which kcmd does not take; rename it.`],
    ['deploymentTargets in vanilla block', model(VANILLA, {model: google({deploymentTargets: []})}), "model 'm': 'deploymentTargets' is no longer supported; use 'deployments' inside the GOOGLE nonportable_extensions block instead, for example deployments: [{name: default, target: <target>}]."],
    ['plain relationship description in vanilla', model(VANILLA, {relationship: {description: 'd'}}), "relationship 'to_customers': a '0.3.0.dev0' document cannot carry a plain 'description' on a relationship, since Ossie's Relationship has no such key. The description is still available; carry it in a GOOGLE block on the relationship:\n  nonportable_extensions:\n    - vendor_name: GOOGLE\n      data:\n        description: \"...\"\nor set the document version to '" + GOOGLE + "'."],
  ])('refuses %s', (_, doc, message, [from, to] = ['', '']) => {
    const text = typeof doc === 'string' ? doc : yaml.stringify(doc).replaceAll(from, to);
    expect(loadError(text)).toBe(LOAD_ERROR + message);
  });

  test('quoted numeric/boolean keys and YAML 1.1 merge shadowing load cleanly', () => {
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

  test('googleBlockProfiles skips non-mapping GOOGLE data and matches loadModels entry index', () => {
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
    const expected = `${LOAD_ERROR}model 'm': 'data' of entry 3 of 'nonportable_extensions' ` +
        "holds a date at 'profiles[0].x', which JSON cannot hold; quote it with no tag to keep " +
        'it as text.';
    expect(() => googleBlockProfiles(badProfile)).toThrow(expected);
    expect(loadError(badProfile)).toBe(expected);
  });
});

describe('0.3.0 serialization, catalog emission, deploy refusal, and import', () => {
  const REMOVES = 'and the next push removes it from Knowledge Catalog';
  const OLD = '0.2.0.dev0/google';
  const stored = (version: string, more: Partial<SemanticModel>): SemanticModel => ({
    name: 'm', version: version as SemanticModel['version'], relationships: [], metrics: [],
    entities: [{name: 'orders', dataSource: '', keys: [], fields: []}], ...more,
  });

  test.each([
    ['JSON string', GOOGLE, {vendorName: 'DBT', data: '{"a": 1}'},
     [{vendor_name: 'DBT', data: {a: 1}}], []],
    ['missing data', GOOGLE, {vendorName: 'DBT'}, undefined,
     ["model 'm': the data of its 'DBT' extension block is not a mapping that a " +
         `'0.3.0.dev0/google' document holds, so the block is not serialized, ${REMOVES}`]],
    ['non-finite JSON number', GOOGLE, {vendorName: 'DBT', data: '{"a": 1e999}'}, undefined,
     ["model 'm': the data of its 'DBT' extension block holds a number that is not finite at " +
         `'a', which JSON cannot hold, so the block is not serialized, ${REMOVES}`]],
    ['empty vendor name', GOOGLE, {vendorName: '', data: {}}, undefined,
     ["model 'm': its extension block with an empty vendor name is not serialized, since a " +
         `'0.3.0.dev0/google' document needs one, ${REMOVES}`]],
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
            "field under '0.3.0.dev0' and are not serialized, and the next push removes them " +
            'from Knowledge Catalog');
    expect(serializeModelFiles(stored(GOOGLE, {actions: [
      {name: 'a', parameters: [], customExtensions: [{vendorName: 'DBT', data: {}}]}]}),
      {logical: true}).warnings).toContain(
          "action 'a': 1 nonportable_extensions block(s) have no representation under " +
          "'0.3.0.dev0/google' and are not serialized");
  });

  test('catalog emitter filters GOOGLE case-insensitively only for 0.3.0, and deployKnowledgeCatalog refuses non-GOOGLE blocks', async () => {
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

    const loaded = loadModels(JSON.stringify(model(VANILLA, {model: {nonportable_extensions: [DBT]}})));
    const ctx = new ApiContext('p', 'us', 'tok');
    const res = await deployKnowledgeCatalog(
        [{document: 'm', model: loaded.models[0]}], ctx, kcOpts);
    expect(res.success).toBe(false);
    expect(res.details).toBe(
        "model 'm' (m) has a 'DBT' block in 'nonportable_extensions'; Knowledge Catalog does not " +
        'store the vendor data of a 0.3.0 model yet, so remove the block to push the model.');
  });

  test.each<[string, string, string[]]>([
    ...([['field', "field 'orders.id'"], ['entity', "dataset 'orders'"],
         ['relationship', "relationship 'to_customers'"], ['metric', "metric 'n'"]] as const)
        .map(([level, label]): [string, string, string[]] => [
          `push refusal on ${level}`,
          JSON.stringify(model(VANILLA, {[level]: {nonportable_extensions: [DBT]}})),
          [`${label} in model 'm' (m) has a 'DBT' block in 'nonportable_extensions'; Knowledge ` +
               'Catalog does not store the vendor data of a 0.3.0 model yet, so remove the block ' +
               'to push the model.'],
        ]),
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
