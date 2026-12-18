// Unit tests for Apache Ossie 0.3.0 key and join field semantics (b/591942817 PR 1):
// identifier rules, load validation, model/profile key & join checks, deployments, KC, and flag-off parity.

import {beforeAll, describe, expect, test} from 'bun:test';

import {expressionProblems} from '../../../src/libts/semantic/expression_checks';
import {Entity, ProfileSpec, SemanticModel} from '../../../src/libts/semantic/ir';
import {generateCatalogResources} from '../../../src/libts/semantic/knowledge_catalog';
import {loadModels, modelUniqueKeyWarnings} from '../../../src/libts/semantic/loader';
import {isRegularOssieIdentifier, keyEntryIdentity, unquoteOssieIdentifier, upperQuotedSpellings} from '../../../src/libts/semantic/names';
import {serializeModelFiles} from '../../../src/libts/semantic/osi_converter';
import {applyProfile, loadProfileFile, profileProblems, validateProfileCompleteness, validateProfileConsistency} from '../../../src/libts/semantic/resolve_profiles';
import {loadSqlEngine} from '../../../src/libts/semantic/sql_parser';
import {inlineBindingWarnings, validateDeployments, validatePushRequirements} from '../../../src/libts/semantic/validate';
import {pinOssie03, withOssie03} from '../../libts/ossie03';

pinOssie03('1');
beforeAll(async () => { await loadSqlEngine(); });

const BQ_ORDERS = 'bigquery.googleapis.com/projects/p/datasets/d/tables/orders';
const BQ_CUSTOMERS = 'bigquery.googleapis.com/projects/p/datasets/d/tables/customers';
const BQ_ORDERS_PROD = 'bigquery.googleapis.com/projects/p/datasets/prod/tables/orders';
const BQ_CUSTOMERS_PROD = 'bigquery.googleapis.com/projects/p/datasets/prod/tables/customers';
const BQ_GRAPH = 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';
const bqExpr = (col: string) => ({nonportable_dialects: [{dialect: 'BIGQUERY' as const, expression: col}]});
const bqField = (name: string, col = `c_${name}`) => ({name, expression: bqExpr(col)});

function googleDoc(overrides: Record<string, unknown> = {}) {
  return {
    version: '0.3.0.dev0/google',
    name: 'retail',
    entities: [
      {
        name: 'orders', source: BQ_ORDERS, primary_key: ['id'], unique_keys: [['code']],
        fields: [bqField('id'), bqField('code'), bqField('customer_id'), bqField('note')],
      },
      {
        name: 'customers', source: BQ_CUSTOMERS, primary_key: ['id'], unique_keys: [['email']],
        fields: [bqField('id'), bqField('email'), bqField('alt_id')],
      },
    ],
    relationships: [{
      name: 'orders_to_customers', from: 'orders', to: 'customers',
      from_columns: ['customer_id'], to_columns: ['id'],
    }],
    ...overrides,
  };
}

function vanillaDoc(overrides: Record<string, unknown> = {}) {
  const {entities, ...rest} = googleDoc();
  return {...rest, version: '0.3.0.dev0', datasets: entities, ...overrides};
}

function loadOne(doc: unknown): SemanticModel {
  return loadModels(JSON.stringify(doc)).models[0];
}

function baseProfile(overrides: Partial<ProfileSpec> = {}): ProfileSpec {
  return {
    name: 'prod',
    entities: [
      {
        name: 'orders', source: BQ_ORDERS_PROD,
        fields: [
          {name: 'id', dialects: [{dialect: 'BIGQUERY', expression: 'p_id'}]},
          {name: 'code', dialects: [{dialect: 'BIGQUERY', expression: 'p_code'}]},
          {name: 'customer_id', dialects: [{dialect: 'BIGQUERY', expression: 'p_cid'}]},
          {name: 'note', dialects: [{dialect: 'BIGQUERY', expression: 'p_note'}]},
        ],
      },
      {
        name: 'customers', source: BQ_CUSTOMERS_PROD,
        fields: [
          {name: 'id', dialects: [{dialect: 'BIGQUERY', expression: 'p_id'}]},
          {name: 'email', dialects: [{dialect: 'BIGQUERY', expression: 'p_email'}]},
          {name: 'alt_id', dialects: [{dialect: 'BIGQUERY', expression: 'p_alt'}]},
        ],
      },
    ],
    relationships: [],
    ...overrides,
  };
}

describe('names.ts 0.3.0 key/join identifier helpers', () => {
  test('unquoteOssieIdentifier and isRegularOssieIdentifier enforce Ossie grammar and SQL:2003', () => {
    for (const [raw, want] of [
      ['"ID"', 'ID'], ['"a""b"', 'a"b'], ['"café"', 'café'], ['"a\u0000b"', 'a\u0000b'],
      ['""', undefined], ['"unclosed', undefined], ['"a"b"', undefined], ['id', undefined], ['`id`', undefined],
    ] as const) {
      expect(unquoteOssieIdentifier(raw)).toBe(want);
    }
    for (const [raw, ok] of [
      ['id', true], ['_x', true], ['a$1', true], ['ID', true],
      ['café', true], ['größe', true], ['\u{1D400}e\u0301\u093E\u0663', true],
      ['1id', false], ['\u0663a', false], ['\u0301a', false], ['a\u00B7b', false],
      ['"id"', false], ['`id`', false], ['a-b', false], ['', false],
    ] as const) {
      expect(isRegularOssieIdentifier(raw)).toBe(ok);
    }
  });

  test('keyEntryIdentity normalizes Google (ASCII) vs vanilla (SQL:2003 5.2 SR 24)', () => {
    expect(keyEntryIdentity('ID', false)).toBe(keyEntryIdentity('id', false));
    expect(keyEntryIdentity('ß', false)).not.toBe(keyEntryIdentity('SS', false));
    expect(keyEntryIdentity('id', true)).toBe(keyEntryIdentity('"ID"', true));
    expect(keyEntryIdentity('id', true)).not.toBe(keyEntryIdentity('"id"', true));
    expect(keyEntryIdentity('"r:foo"', true)).not.toBe(keyEntryIdentity('r:foo', true));
    expect(keyEntryIdentity('café', true)).toBe(keyEntryIdentity('CAFÉ', true));
    expect(keyEntryIdentity('café', true)).toBe(keyEntryIdentity('"CAFÉ"', true));
    expect(keyEntryIdentity('café', true)).not.toBe(keyEntryIdentity('"café"', true));
    expect(keyEntryIdentity('größe', true)).toBe(keyEntryIdentity('"GRÖSSE"', true));
    expect(keyEntryIdentity('a\u00B7b', true)).not.toBe(keyEntryIdentity('A\u00B7B', true));
    expect(keyEntryIdentity('"a\u0000b"', true)).not.toBe(keyEntryIdentity('a\u0000b', true));
  });

  test('upperQuotedSpellings returns bare+quoted for unreserved regular names and quoted alone otherwise', () => {
    expect(upperQuotedSpellings('id')).toBe('id or "ID"');
    expect(upperQuotedSpellings('order')).toBe('"ORDER"');
    expect(upperQuotedSpellings('a"b')).toBe('"A""B"');
  });
});

describe('0.3.0 load-time key/join identifier rules and unique_keys warnings', () => {
  test('Google flavor refuses invalid KeyFieldName in model and profile key/join lists', () => {
    const badEntries = ['"id"', '"ID"', '`id`', '1id', 'café', 'a\u0000b'];
    for (const bad of badEntries) {
      expect(() => loadOne(googleDoc({
        entities: [{name: 'orders', source: BQ_ORDERS, primary_key: [bad], fields: [bqField('id')]}],
        relationships: [],
      }))).toThrow('takes plain ASCII field names without quotes');
      expect(() => loadOne(googleDoc({
        entities: [{name: 'orders', source: BQ_ORDERS, unique_keys: [[bad]], fields: [bqField('id')]}],
        relationships: [],
      }))).toThrow('takes plain ASCII field names without quotes');
      const rel = {name: 'r', from: 'orders', to: 'customers', from_columns: [bad], to_columns: ['id']};
      expect(() => loadOne(googleDoc({relationships: [rel]}))).toThrow('takes plain ASCII field names without quotes');
      expect(() => loadOne(googleDoc({relationships: [{...rel, from_columns: ['customer_id'], to_columns: [bad]}]})))
          .toThrow('takes plain ASCII field names without quotes');
    }
    for (const snippet of [
      `entities:\n  - name: orders\n    source: ${BQ_ORDERS_PROD}\n    primary_key: ['"ID"']\n`,
      `entities:\n  - name: orders\n    source: ${BQ_ORDERS_PROD}\n    unique_keys: [['\`code\`']]\n`,
      `relationships:\n  - name: orders_to_customers\n    from_columns: ['"CUSTOMER_ID"']\n    to_columns: [id]\n`,
      `relationships:\n  - name: orders_to_customers\n    from_columns: [customer_id]\n    to_columns: ['café']\n`,
    ]) {
      expect(() => loadProfileFile(`name: prod\n${snippet}`, 'prod'))
          .toThrow('takes plain ASCII field names without quotes');
    }
    const base = loadOne(googleDoc());
    const memProblems = profileProblems(base, baseProfile({
      entities: [{name: 'orders', source: BQ_ORDERS_PROD, primaryKey: ['"ID"'], uniqueKeys: [['`code`']]}],
      relationships: [{name: 'orders_to_customers', fromColumns: ['1id'], toColumns: ['café']}],
    }));
    expect(memProblems.filter(p => p.includes('takes plain ASCII field names without quotes'))).toHaveLength(4);
  });

  test('vanilla accepts quoted/unquoted identifiers, detects normalized duplicates, and folds Unicode regular identifiers', () => {
    const valid = loadModels(JSON.stringify(vanillaDoc({
      datasets: [
        {name: 'orders', source: BQ_ORDERS, primary_key: ['"ID"'], unique_keys: [['code'], ['"id"']],
          fields: [bqField('id'), bqField('code'), bqField('customer_id')]},
        {name: 'customers', source: BQ_CUSTOMERS, primary_key: ['id'], fields: [bqField('id')]},
      ],
      relationships: [{name: 'orders_to_customers', from: 'orders', to: 'customers',
        from_columns: ['"CUSTOMER_ID"'], to_columns: ['"ID"']}],
    })));
    expect(valid.models).toHaveLength(1);
    expect(valid.warnings.filter(w => w.includes('unique_keys'))).toEqual([]);

    for (const [pk, msg] of [
      [['id', '"ID"'], "duplicate entry '\"ID\"' (same identifier as 'id')"],
      [['id', 'ID'], "duplicate entry 'ID' (case-insensitive collision with 'id')"],
      [['"id"', '"id"'], "duplicate entry '\"id\"'; names must be unique"],
      [['café', 'CAFÉ'], "duplicate entry 'CAFÉ' (case-insensitive collision with 'café')"],
      [['café', '"CAFÉ"'], "duplicate entry '\"CAFÉ\"' (same identifier as 'café')"],
    ] as const) {
      expect(() => loadOne(vanillaDoc({
        datasets: [{name: 'orders', source: BQ_ORDERS, primary_key: [...pk], fields: [bqField('id')]}],
        relationships: [],
      }))).toThrow(msg);
    }
    // Non-identifier raw entries do not fold; distinct quoted vs unquoted lower do not collide;
    // Mn ypogegrammeni (\u0345) does not fold to Greek Capital Letter Iota (\u0399) under SR 24.
    expect(loadOne(vanillaDoc({
      datasets: [{name: 'orders', source: BQ_ORDERS, primary_key: ['a\u00B7b', 'A\u00B7B'],
        unique_keys: [['id', '"id"'], ['café', '"café"'], ['a\u0345', 'A\u0399']], fields: [bqField('id')]}],
      relationships: [],
    }))).toBeDefined();
  });

  test('unique_keys restatement warning uses plain rule statement and dataset vs profile entity noun', () => {
    const res = loadModels(JSON.stringify(vanillaDoc({
      datasets: [{name: 'orders', source: BQ_ORDERS, primary_key: ['id'],
        unique_keys: [['id'], ['"ID"']], fields: [bqField('id'), bqField('code')]}],
      relationships: [],
    })));
    expect(res.warnings.filter(w => w.includes('unique_keys'))).toEqual([
      `dataset 'orders': unique_keys entry 2 ("ID") restates unique_keys entry 1.`,
    ]);
    // Applying a vanilla profile that states redundant unique_keys uses 'entity' noun.
    const base = loadOne(vanillaDoc({
      datasets: [{name: 'orders', source: BQ_ORDERS, primary_key: ['id'],
        unique_keys: [['id'], ['code']], fields: [bqField('id'), bqField('code')]}],
      relationships: [],
    }));
    const warnings: string[] = [];
    applyProfile(base, {
      name: 'prod',
      entities: [{name: 'orders', source: BQ_ORDERS_PROD, uniqueKeys: [['id'], ['"ID"']]}],
      relationships: [],
    }, {warnings});
    expect(warnings.filter(w => w.includes('unique_keys'))).toEqual([
      `entity 'orders': unique_keys entry 2 ("ID") restates unique_keys entry 1.`,
    ]);
    // Omitting unique_keys in the profile inherits model warnings (deduplicated against model).
    const inheritedWarnings: string[] = [];
    applyProfile(res.models[0], {
      name: 'prod', entities: [{name: 'orders', source: BQ_ORDERS_PROD}], relationships: [],
    }, {warnings: inheritedWarnings});
    expect(inheritedWarnings.filter(w => w.includes('unique_keys'))).toEqual([]);
  });
});

describe('0.3.0 model validateColumnsAndRelationships and relationshipKeyErrors', () => {
  test('rejects unknown key/join fields, accepts inherited fields and ASCII case-insensitive matches', () => {
    const bad = loadOne(googleDoc({
      entities: [
        {name: 'orders', source: BQ_ORDERS, primary_key: ['o_id'], unique_keys: [['o_code']],
          fields: [bqField('id'), bqField('customer_id')]},
        {name: 'customers', source: BQ_CUSTOMERS, primary_key: ['id'], fields: [bqField('id')]},
      ],
      relationships: [{name: 'r', from: 'orders', to: 'customers',
        from_columns: ['o_cid'], to_columns: ['c_id']}],
    }));
    const errs = validatePushRequirements([{document: 'retail.yaml', model: bad}]);
    for (const expected of [
      "entity 'orders' in model 'retail' (retail.yaml): primary_key names 'o_id', which is not a field of 'orders'; keys and join columns name fields.",
      "entity 'orders' in model 'retail' (retail.yaml): unique_keys names 'o_code', which is not a field of 'orders'; keys and join columns name fields.",
      "relationship 'r' in model 'retail' (retail.yaml): from_columns names 'o_cid', which is not a field of 'orders'; keys and join columns name fields.",
      "relationship 'r' in model 'retail' (retail.yaml): to_columns names 'c_id', which is not a field of 'customers'; keys and join columns name fields.",
    ]) {
      expect(errs).toContain(expected);
    }

    // Inherited fields (both redeclared and exclusively inherited) and ASCII case-insensitive entries pass cleanly.
    const inherited = loadOne(googleDoc({
      entities: [
        {name: 'base', abstract: true, fields: [{name: 'id'}, {name: 'cid'}]},
        {name: 'orders', extends: ['base'], source: BQ_ORDERS, primary_key: ['ID'],
          fields: [bqField('id'), bqField('cid')]},
        {name: 'customers', extends: ['base'], source: BQ_CUSTOMERS, primary_key: ['ID'],
          fields: [bqField('id'), bqField('cid')]},
      ],
      relationships: [{name: 'r', from: 'orders', to: 'customers', from_columns: ['CID'], to_columns: ['ID']}],
    }));
    expect(validatePushRequirements([{document: 'retail.yaml', model: inherited}])).toEqual([]);

    // Exclusively inherited key and join fields (absent from child's own fields) pass cleanly.
    const exclusivelyInherited = loadOne(googleDoc({
      entities: [
        {name: 'base', source: BQ_ORDERS, primary_key: ['id'], fields: [bqField('id'), bqField('cid')]},
        {name: 'orders', extends: ['base'], source: BQ_ORDERS, primary_key: ['ID'], fields: []},
        {name: 'customers', extends: ['base'], source: BQ_CUSTOMERS, primary_key: ['ID'], fields: []},
      ],
      relationships: [{name: 'r', from: 'orders', to: 'customers', from_columns: ['CID'], to_columns: ['ID']}],
    }));
    expect(validatePushRequirements([{document: 'retail.yaml', model: exclusivelyInherited}])).toEqual([]);
  });

  test('vanilla quoted upper-case matches, lower-case gives upper-case advice, malformed/non-ASCII refused', () => {
    const ok = loadOne(vanillaDoc({
      datasets: [
        {name: 'orders', source: BQ_ORDERS, primary_key: ['"ID"'], unique_keys: [['"ORDER"']],
          fields: [bqField('id'), bqField('order'), bqField('customer_id')]},
        {name: 'customers', source: BQ_CUSTOMERS, primary_key: ['"ID"'], fields: [bqField('id')]},
      ],
      relationships: [{name: 'r', from: 'orders', to: 'customers',
        from_columns: ['"CUSTOMER_ID"'], to_columns: ['"ID"']}],
    }));
    expect(validatePushRequirements([{document: 'retail.yaml', model: ok}])).toEqual([]);

    const bad = loadOne(vanillaDoc({
      datasets: [{name: 'orders', source: BQ_ORDERS, primary_key: ['"id"'],
        unique_keys: [['"order"'], ['""'], ['café']],
        fields: [bqField('id'), bqField('order')]}],
      relationships: [],
    }));
    const errs = validatePushRequirements([{document: 'retail.yaml', model: bad}]);
    expect(errs).toContain(
        `dataset 'orders' in model 'retail' (retail.yaml): primary_key names '"id"', which is not a field of 'orders'; a quoted name matches field 'id' only in upper case, so write id or "ID".`);
    expect(errs).toContain(
        `dataset 'orders' in model 'retail' (retail.yaml): unique_keys names '"order"', which is not a field of 'orders'; a quoted name matches field 'order' only in upper case, so write "ORDER".`);
    expect(errs).toContain(
        `dataset 'orders' in model 'retail' (retail.yaml): unique_keys names '""', which is not a field of 'orders'; keys and join columns name fields.`);
    expect(errs).toContain(
        `dataset 'orders' in model 'retail' (retail.yaml): unique_keys names 'café', which is not a field of 'orders'; keys and join columns name fields.`);
  });

  test('stands down on broken inheritance and fieldsPruned', () => {
    const broken = loadOne(googleDoc({
      entities: [{name: 'orders', extends: ['missing'], source: BQ_ORDERS, primary_key: ['ghost'],
        fields: [bqField('id')]}],
      relationships: [],
    }));
    const brokenErrs = validatePushRequirements([{document: 'retail.yaml', model: broken}]);
    expect(brokenErrs.some(e => e.includes('missing'))).toBe(true);
    expect(brokenErrs.some(e => e.includes('ghost'))).toBe(false);

    const pruned = loadOne(googleDoc({
      entities: [{name: 'orders', source: BQ_ORDERS, primary_key: ['ghost'], fields: [bqField('id')]}],
      relationships: [],
    }));
    expect(validatePushRequirements([{document: 'retail.yaml', model: pruned}], {fieldsPruned: true})
        .some(e => e.includes('ghost'))).toBe(false);
  });

  test('requires bound key/join fields on sourced entities (including inherited), allows sourceless entities', () => {
    const unboundSourced = loadOne(googleDoc({
      entities: [
        {name: 'base', abstract: true, fields: [{name: 'id'}]},
        {name: 'orders', extends: ['base'], source: BQ_ORDERS, primary_key: ['ID'], unique_keys: [['id'], ['code']],
          fields: [{name: 'code'}, {name: 'customer_id'}]},
        {name: 'customers', source: BQ_CUSTOMERS, primary_key: ['id'], fields: [{name: 'id'}]},
      ],
      relationships: [{name: 'r', from: 'orders', to: 'customers', from_columns: ['customer_id'], to_columns: ['id']}],
    }));
    const errs = validatePushRequirements([{document: 'retail.yaml', model: unboundSourced}]);
    // `id` is in both primary_key and unique_keys -> reported once under primary_key.
    expect(errs.filter(e => e.includes("field 'id' has no expression"))).toHaveLength(2); // orders + customers
    expect(errs).toContain(
        `entity 'orders' in model 'retail' (retail.yaml): primary_key field 'id' has no expression; an entity with a 'source' must bind every key and join field.`);
    expect(errs).toContain(
        `entity 'orders' in model 'retail' (retail.yaml): unique_keys field 'code' has no expression; an entity with a 'source' must bind every key and join field.`);
    expect(errs).toContain(
        `relationship 'r' in model 'retail' (retail.yaml): from_columns field 'orders.customer_id' has no expression; an entity with a 'source' must bind every key and join field.`);

    // Purely logical (sourceless) concrete entities may leave key/join fields unbound.
    const logical = loadModels(JSON.stringify(googleDoc({
      entities: [
        {name: 'orders', primary_key: ['id'], fields: [{name: 'id'}, {name: 'customer_id'}]},
        {name: 'customers', primary_key: ['id'], fields: [{name: 'id'}]},
      ],
      relationships: [{name: 'r', from: 'orders', to: 'customers', from_columns: ['customer_id'], to_columns: ['id']}],
    })), {bindingOptional: true}).models[0];
    expect(validatePushRequirements([{document: 'retail.yaml', model: logical}])).toEqual([]);
  });

  test('relationshipKeyErrors resolves canonical 0.3.0 field names and uses field wording', () => {
    const uncovered = loadOne(googleDoc({
      relationships: [{name: 'r', from: 'orders', to: 'customers', from_columns: ['customer_id'], to_columns: ['alt_id']}],
    }));
    expect(validatePushRequirements([{document: 'retail.yaml', model: uncovered}], {graphBinding: true})).toEqual([
      `relationship 'r' in model 'retail' (retail.yaml): its to_columns ["alt_id"] cover no primary or unique key of 'customers'; join on every field of one of its keys, and declare that key if 'customers' has none.`,
    ]);
    const warns: string[] = [];
    expect(validatePushRequirements([{document: 'retail.yaml', model: uncovered}], {warnings: warns})).toEqual([]);
    expect(warns).toEqual([
      `relationship 'r' in model 'retail' (retail.yaml): its to_columns ["alt_id"] cover no primary or unique key of 'customers'; join on every field of one of its keys.`,
    ]);
    // Superset of a unique key covers it.
    const superset = loadOne(googleDoc({
      relationships: [{name: 'r', from: 'orders', to: 'customers',
        from_columns: ['customer_id', 'code'], to_columns: ['EMAIL', 'alt_id']}],
    }));
    expect(validatePushRequirements([{document: 'retail.yaml', model: superset}])).toEqual([]);
  });
});

describe('0.3.0 profile inheritance, keyShapeProblems, load refusals, joins, exclusions, consistency', () => {
  test('omitted profile keys and joins inherit from model file', () => {
    const model = loadOne(googleDoc());
    const prof = baseProfile();
    expect(validateProfileCompleteness(model, prof)).toEqual([]);
    const applied = applyProfile(model, prof);
    expect(applied.entities[0].keys).toEqual(['id']);
    expect(applied.entities[0].uniqueKeys).toEqual([['code']]);
    expect(applied.relationships[0].source.columns).toEqual(['customer_id']);
    expect(applied.relationships[0].destination.columns).toEqual(['id']);
  });

  test('keyShapeProblems refuses all 5 shape mismatches with plain rule text and entity noun even in vanilla', () => {
    const model = loadOne(vanillaDoc({
      datasets: [
        {name: 'keyless', source: BQ_ORDERS, fields: [bqField('a'), bqField('b')]},
        {name: 'keyed', source: BQ_CUSTOMERS, primary_key: ['a', 'b'], unique_keys: [['a'], ['b', 'c']],
          fields: [bqField('a'), bqField('b'), bqField('c')]},
      ],
      relationships: [],
    }));
    const cases: Array<[string, ProfileSpec['entities'], string]> = [
      ['pk when model has none', [{name: 'keyless', source: BQ_ORDERS_PROD, primaryKey: ['a']}],
       "profile 'prod': entity 'keyless' states primary_key, and the model file states none; a profile's keys must keep the model file's key shape"],
      ['uk when model has none', [{name: 'keyless', source: BQ_ORDERS_PROD, uniqueKeys: [['a']]}],
       "profile 'prod': entity 'keyless' states unique_keys, and the model file states none; a profile's keys must keep the model file's key shape"],
      ['wrong pk length', [{name: 'keyed', source: BQ_CUSTOMERS_PROD, primaryKey: ['a']}],
       "profile 'prod': entity 'keyed' primary_key lists 1 field, and the model file's lists 2; a profile's keys must keep the model file's key shape"],
      ['wrong uk count', [{name: 'keyed', source: BQ_CUSTOMERS_PROD, uniqueKeys: [['a']]}],
       "profile 'prod': entity 'keyed' unique_keys lists 1 key, and the model file's lists 2; a profile's keys must keep the model file's key shape"],
      ['wrong uk entry length', [{name: 'keyed', source: BQ_CUSTOMERS_PROD, uniqueKeys: [['a'], ['b']]}],
       "profile 'prod': entity 'keyed' unique_keys entry 2 lists 1 field, and entry 2 of the model file's lists 2; a profile's keys must keep the model file's key shape"],
    ];
    for (const [, entities, expected] of cases) {
      const p: ProfileSpec = {name: 'prod', entities, relationships: []};
      expect(profileProblems(model, p)).toContain(expected);
      expect(() => applyProfile(model, p)).toThrow(expected);
      expect(expected).not.toContain('or leave');
    }
  });

  test('load-time structural refusals stay intact and 0.3.0 osi_converter drops fields_exclude advice', () => {
    for (const [snippet, expected] of [
      [`entities:\n  - {name: orders, source: ${BQ_ORDERS_PROD}, primary_key: []}\n`,
       "profile 'prod': entity 'orders' 'primary_key' is an empty list; it takes at least one field"],
      [`entities:\n  - {name: orders, source: ${BQ_ORDERS_PROD}, unique_keys: []}\n`,
       "profile 'prod': entity 'orders' 'unique_keys' is an empty list; it takes at least one key"],
      [`entities:\n  - {name: orders, source: ${BQ_ORDERS_PROD}, unique_keys: [[]]}\n`,
       "profile 'prod': entity 'orders': entry 1 of 'unique_keys' is an empty list; it takes at least one field"],
      [`relationships:\n  - {name: orders_to_customers, from_columns: [], to_columns: [id]}\n`,
       "profile 'prod': relationship 'orders_to_customers' 'from_columns' lists no field"],
      [`relationships:\n  - {name: orders_to_customers, from_columns: [customer_id], to_columns: []}\n`,
       "profile 'prod': relationship 'orders_to_customers' 'to_columns' lists no field"],
      [`entities:\n  - {name: orders, source: ${BQ_ORDERS_PROD}, fields: [{name: id}]}\n`,
       "profile 'prod': entity 'orders': field 'id' has no 'expression'; bind it with one"],
    ] as const) {
      expect(() => loadProfileFile(`name: prod\n${snippet}`, 'prod')).toThrow(expected);
    }
    const model = loadOne(googleDoc());
    const ser = serializeModelFiles({
      ...model,
      profiles: [{name: 'prod', entities: [{name: 'orders', source: BQ_ORDERS_PROD, fields: [{name: 'id'}]}], relationships: []}],
    });
    expect(ser.warnings).toContain(
        `profile 'prod': entity 'orders': field 'id': no expression; the profile file will not load until it is set.`);
  });

  test('profile joins refuse half-bound, neither-bound, unequal length, and unknown entries', () => {
    const model = loadOne(googleDoc());
    const halfFrom = baseProfile({relationships: [{name: 'orders_to_customers', fromColumns: ['customer_id'], toColumns: []}]});
    const halfTo = baseProfile({relationships: [{name: 'orders_to_customers', fromColumns: [], toColumns: ['id']}]});
    expect(() => applyProfile(model, halfFrom)).toThrow(
        "profile 'prod': relationship 'orders_to_customers' sets 'from_columns' without 'to_columns'; state both 'from_columns' and 'to_columns' together");
    expect(validateProfileCompleteness(model, halfTo)).toContain(
        "profile 'prod': relationship 'orders_to_customers' sets 'to_columns' without 'from_columns'; state both 'from_columns' and 'to_columns' together");
    // Invalid overrides (half-bound join or shape-invalid keys) do not fall back to model lists and trigger false secondary errors.
    const halfWithKey = baseProfile({
      entities: [
        {...baseProfile().entities[0], fieldsExclude: ['customer_id']},
        {...baseProfile().entities[1], primaryKey: ['email']},
      ],
      relationships: [{name: 'orders_to_customers', fromColumns: [], toColumns: ['email']}],
    });
    const graphOpts = () => ({
      graphProfiles: new Set(['default', 'prod']),
      warnings: [] as Array<{problem: string; profile?: string}>,
    });
    const halfOpts = graphOpts();
    expect(validateProfileConsistency(model, [halfWithKey], undefined, halfOpts)).toEqual([]);
    expect(halfOpts.warnings).toEqual([]);
    expect(validateProfileCompleteness(model, halfWithKey).some(e => e.includes("excludes field 'customer_id'"))).toBe(false);
    const badShape = baseProfile({
      entities: [
        {...baseProfile().entities[0], primaryKey: ['id', 'note'], fieldsExclude: ['id']},
        {...baseProfile().entities[1], uniqueKeys: [['alt_id'], ['email']]},
      ],
      relationships: [{name: 'orders_to_customers', fromColumns: ['customer_id'], toColumns: ['alt_id']}],
    });
    const shapeOpts = graphOpts();
    expect(validateProfileConsistency(model, [badShape], undefined, shapeOpts)).toEqual([]);
    expect(shapeOpts.warnings).toEqual([]);
    expect(validateProfileCompleteness(model, badShape).some(e => e.includes("excludes field 'id'"))).toBe(false);

    // Empty profile key lists also skip consistency rather than falling back to the model file's keys.
    for (const emptyKeyPatch of [
      {primaryKey: [] as string[]},
      {uniqueKeys: [] as string[][]},
      {uniqueKeys: [[]] as string[][]},
    ]) {
      const emptyKeysProfile = baseProfile({
        entities: [
          baseProfile().entities[0],
          {...baseProfile().entities[1], ...emptyKeyPatch},
        ],
        relationships: [{name: 'orders_to_customers', fromColumns: ['customer_id'], toColumns: ['alt_id']}],
      });
      const emptyOpts = graphOpts();
      expect(validateProfileConsistency(model, [emptyKeysProfile], undefined, emptyOpts)).toEqual([]);
      expect(emptyOpts.warnings).toEqual([]);
    }

    const unjoinedModel = loadOne(googleDoc({
      relationships: [{name: 'orders_to_customers', from: 'orders', to: 'customers'}],
    }));
    expect(validateProfileCompleteness(unjoinedModel, baseProfile())).toContain(
        "profile 'prod': relationship 'orders_to_customers' has no join fields in this profile or the model file; state both 'from_columns' and 'to_columns'");

    const mismatch = baseProfile({
      relationships: [{name: 'orders_to_customers', fromColumns: ['customer_id', 'code'], toColumns: ['id']}],
    });
    expect(() => applyProfile(model, mismatch)).toThrow('from_columns (2) and to_columns (1) have different lengths');
    expect(validateProfileCompleteness(model, mismatch).join('\n'))
        .toContain('from_columns (2) and to_columns (1) have different lengths');

    const badJoin = baseProfile({
      relationships: [{name: 'orders_to_customers', fromColumns: ['missing_f'], toColumns: ['missing_t']}],
    });
    const badJoinErrs = validateProfileCompleteness(model, badJoin);
    expect(badJoinErrs).toContain(
        "profile 'prod': relationship 'orders_to_customers': from_columns names 'missing_f', which is not a field of 'orders'; keys and join columns name fields");
    expect(badJoinErrs).toContain(
        "profile 'prod': relationship 'orders_to_customers': to_columns names 'missing_t', which is not a field of 'customers'; keys and join columns name fields");
  });

  test('profile key checks use entity noun in vanilla, forbid excluding key/join fields, and drop fields_exclude advice', () => {
    const vanilla = loadOne(vanillaDoc());
    const badKeyErrs = validateProfileCompleteness(vanilla, baseProfile({
      entities: [
        {name: 'orders', source: BQ_ORDERS_PROD, primaryKey: ['"id"'], uniqueKeys: [['ghost']],
          fields: baseProfile().entities[0].fields},
        baseProfile().entities[1],
      ],
    }));
    expect(badKeyErrs).toContain(
        `profile 'prod': entity 'orders': primary_key names '"id"', which is not a field of 'orders'; a quoted name matches field 'id' only in upper case, so write id or "ID"`);
    expect(badKeyErrs).toContain(
        `profile 'prod': entity 'orders': unique_keys names 'ghost', which is not a field of 'orders'; keys and join columns name fields`);

    // Excluding inherited key/join fields fails; excluding ordinary field `note` succeeds.
    const model = loadOne(googleDoc());
    const exclErrs = validateProfileCompleteness(model, baseProfile({
      entities: [
        {name: 'orders', source: BQ_ORDERS_PROD,
          fieldsExclude: ['id', 'code', 'customer_id', 'note']},
        {name: 'customers', source: BQ_CUSTOMERS_PROD,
          fields: [
            {name: 'email', dialects: [{dialect: 'BIGQUERY', expression: 'p_email'}]},
            {name: 'alt_id', dialects: [{dialect: 'BIGQUERY', expression: 'p_alt'}]},
          ],
          fieldsExclude: ['id']},
      ],
    }));
    expect(exclErrs).toContain(
        "profile 'prod': entity 'orders' excludes field 'id', which its primary_key names; a profile binds every field its keys and join lists name");
    expect(exclErrs).toContain(
        "profile 'prod': entity 'orders' excludes field 'code', which its unique_keys names; a profile binds every field its keys and join lists name");
    expect(exclErrs).toContain(
        "profile 'prod': entity 'orders' excludes field 'customer_id', which relationship 'orders_to_customers' from_columns names; a profile binds every field its keys and join lists name");
    expect(exclErrs).toContain(
        "profile 'prod': entity 'customers' excludes field 'id', which its primary_key names; a profile binds every field its keys and join lists name");
    expect(exclErrs.some(e => e.includes("excludes field 'note'"))).toBe(false);

    // Unbound-field and column-reading errors omit fields_exclude advice for key/join fields only.
    const unboundModel = loadModels(JSON.stringify(googleDoc({
      entities: [
        {name: 'orders', primary_key: ['id'],
          fields: [{name: 'id'}, {name: 'code', expression: bqExpr('c_code')}, {name: 'customer_id'}, {name: 'note'}]},
        {name: 'customers', source: BQ_CUSTOMERS, primary_key: ['id'], fields: [bqField('id')]},
      ],
      relationships: [{name: 'orders_to_customers', from: 'orders', to: 'customers',
        from_columns: ['customer_id'], to_columns: ['id']}],
    })), {bindingOptional: true}).models[0];
    const adviceErrs = validateProfileCompleteness(unboundModel, {
      name: 'prod',
      entities: [
        {name: 'orders', source: BQ_ORDERS_PROD},
        {name: 'customers', source: BQ_CUSTOMERS_PROD},
      ],
      relationships: [],
    });
    expect(adviceErrs).toContain(
        "profile 'prod': field 'orders.id' has no binding in the model file; bind it in 'fields'");
    expect(adviceErrs).toContain(
        "profile 'prod': field 'orders.note' has no binding in the model file; bind it in 'fields' or leave it out in 'fields_exclude'");
    expect(adviceErrs).toContain(
        "profile 'prod': field 'customers.id' reads column 'c_id' through its model file expression; bind it in 'fields' for this profile");
    expect(adviceErrs).toContain(
        "profile 'prod': field 'orders.code' reads column 'c_code' through its model file expression; bind it in 'fields' for this profile, or leave it out in 'fields_exclude'");
  });

  test('validateProfileConsistency checks effective keys/joins and adjusts checkedByPush', () => {
    const model = loadOne(googleDoc());
    const graphProfiles = new Set(['default', 'prod']);
    // Inherited join (`id`) fails when profile overrides target primary_key to `alt_id` (unique_key stays `email`).
    const badKeyOverride = baseProfile({
      entities: [baseProfile().entities[0], {...baseProfile().entities[1], primaryKey: ['alt_id']}],
    });
    expect(validateProfileConsistency(model, [badKeyOverride], 'default', {graphProfiles})).toEqual([{
      problem: `profile 'prod': relationship 'orders_to_customers' joins on to_columns ["id"], which cover no primary or unique key of 'customers'`,
      profile: 'prod',
    }]);
    // When `applied` is 'prod' (which overrides keys), checkedByPush suppresses prod's duplicate error.
    expect(validateProfileConsistency(model, [badKeyOverride], 'prod', {graphProfiles})).toEqual([]);

    // When model itself fails coverage and profile overrides neither join nor keys, profile is skipped.
    const badModel = loadOne(googleDoc({
      relationships: [{name: 'orders_to_customers', from: 'orders', to: 'customers',
        from_columns: ['customer_id'], to_columns: ['alt_id']}],
    }));
    expect(validateProfileConsistency(badModel, [baseProfile()], 'default', {graphProfiles})).toEqual([]);
    expect(validateProfileConsistency(badModel, [baseProfile()], 'prod', {graphProfiles})).toEqual([]);
    expect(validateProfileConsistency(badModel, [baseProfile()], undefined, {graphProfiles})).toHaveLength(1);
  });
});

describe('0.3.0 deployments and Knowledge Catalog key/join checks', () => {
  test('validateDeployments checks base primary_key, bigQueryEdgeKeyProblems, unboundGraphFields, and join fields wording', () => {
    // Named profile cannot invent primary_key; keylessGraphEntities drops named-profile advice.
    const keyless = loadOne(googleDoc({
      deployments: [
        {name: 'd_default', target: BQ_GRAPH},
        {name: 'd_prod', target: `${BQ_GRAPH}_prod`, profile: 'prod'},
      ],
      entities: [{name: 'orders', source: BQ_ORDERS, fields: [bqField('id')]}],
      relationships: [],
    }));
    keyless.profiles = [{name: 'prod', entities: [{name: 'orders', source: BQ_ORDERS_PROD,
      fields: [{name: 'id', dialects: [{dialect: 'BIGQUERY', expression: 'p_id'}]}]}], relationships: []}];
    const depErrs = validateDeployments(keyless, 'retail.yaml', {});
    expect(depErrs.some(e => e.includes('Declare primary_key on the entity.') && !e.includes('or use a named profile'))).toBe(true);
    expect(depErrs.some(e => e.includes("declare primary_key on the entity in the model file; a profile keeps the model file's key shape."))).toBe(true);

    // BigQuery edge joining on unique key via inherited profile join fails with 'fields' wording.
    const ukJoin = loadOne(googleDoc({
      deployments: [{name: 'd_prod', target: BQ_GRAPH, profile: 'prod'}],
      relationships: [{name: 'orders_to_customers', from: 'orders', to: 'customers',
        from_columns: ['customer_id'], to_columns: ['email']}],
    }));
    ukJoin.profiles = [baseProfile()];
    expect(validateDeployments(ukJoin, 'retail.yaml', {}).join('\n'))
        .toContain("a BigQuery graph edge must join on the primary_key of the node it references through the join, in any order, and not on a unique key or extra fields.");

    // unboundGraphFields deduplicates sourced key/join fields and omits fields_exclude for sourceless key fields.
    const mixed = loadModels(JSON.stringify(googleDoc({
      deployments: [{name: 'd', target: BQ_GRAPH}],
      entities: [
        {name: 'orders', primary_key: ['id'], fields: [{name: 'id'}, {name: 'note'}]},
        {name: 'customers', source: BQ_CUSTOMERS, primary_key: ['id'], fields: [{name: 'id'}, {name: 'email'}]},
      ],
      relationships: [],
    })), {bindingOptional: true}).models[0];
    const mixedErrs = validateDeployments(mixed, 'retail.yaml', {});
    const fieldErr = mixedErrs.find(e => e.includes('without an expression'))!;
    expect(fieldErr).toContain("'orders.id'");
    expect(fieldErr).toContain("'orders.note'");
    expect(fieldErr).toContain("'customers.email'");
    expect(fieldErr).not.toContain("'customers.id'"); // reported by unboundKeyAndJoinFields
    expect(fieldErr).toContain("lists 'orders.note' and 'customers.email' in 'fields_exclude'; a profile cannot exclude a key or join field");

    // When every unbound field on concrete leaf entities is a sourceless key field, omit fields_exclude advice completely.
    const allKeyUnbound = loadModels(JSON.stringify(googleDoc({
      deployments: [{name: 'd', target: BQ_GRAPH}],
      entities: [{name: 'orders', primary_key: ['id'], fields: [{name: 'id'}]}],
      relationships: [],
    })), {bindingOptional: true}).models[0];
    const allKeyErr = validateDeployments(allKeyUnbound, 'retail.yaml', {})
        .find(e => e.includes('without an expression'))!;
    expect(allKeyErr).toContain("Give the field an expression.");
    expect(allKeyErr).not.toContain('fields_exclude');

    // Unjoined relationship wording says 'join fields'.
    const unjoined = loadOne(googleDoc({
      deployments: [{name: 'd', target: BQ_GRAPH}],
      relationships: [{name: 'orders_to_customers', from: 'orders', to: 'customers'}],
    }));
    expect(validatePushRequirements([{document: 'retail.yaml', model: unjoined}]).join('\n'))
        .toContain('targets a graph but has no join fields');
    expect(inlineBindingWarnings({...unjoined, deployments: []}, 'retail.yaml', false).join('\n'))
        .toContain("relationship 'orders_to_customers' without join fields");
  });

  test('knowledge_catalog.lacksKeys ignores profile keys in 0.3.0 and drops "or in a profile"', () => {
    const keyless = loadOne(googleDoc({
      entities: [{name: 'orders', source: BQ_ORDERS, fields: [bqField('id')]}],
      relationships: [],
    }));
    keyless.profiles = [{name: 'prod', entities: [{name: 'orders', source: BQ_ORDERS_PROD, primaryKey: ['id']}], relationships: []}];
    const kc = generateCatalogResources(keyless, {project: 'p', location: 'us', entryGroup: 'g'});
    expect(kc.warnings).toContain(
        "entity 'orders': no keys declared in the source model; declare primary_key or unique_keys in the model file to record a key in Knowledge Catalog");
  });
});

describe('0.3.0 recovery advice consistency', () => {
  test('blank/comment-only expressions omit remove-expression on concrete entities and advise it on abstract ones', () => {
    for (const doc of [
      googleDoc({entities: [{name: 'orders', source: BQ_ORDERS, primary_key: ['id'], fields: [{name: 'id', expression: bqExpr('   ')}]}], relationships: []}),
      googleDoc({entities: [{name: 'orders', source: BQ_ORDERS, primary_key: ['id'], fields: [bqField('id'), {name: 'customer_id', expression: {sql: '/* comment */'}}]}, {name: 'customers', source: BQ_CUSTOMERS, primary_key: ['id'], fields: [bqField('id')]}]}),
    ]) {
      expect(() => loadModels(JSON.stringify(doc))).toThrow("write the field's SQL");
      expect(() => loadModels(JSON.stringify(doc))).not.toThrow("remove 'expression'");
    }
    const absDoc = googleDoc({entities: [{name: 'base', abstract: true, fields: [{name: 'id', expression: bqExpr('   ')}]}], relationships: []});
    expect(() => loadModels(JSON.stringify(absDoc))).toThrow("remove 'expression', since an abstract entity has no table");

    const concrete = loadOne(googleDoc());
    concrete.entities[0].fields[0] = {name: 'id', dialects: [{dialect: 'BIGQUERY', expression: '   '}]};
    const vanilla = loadOne(vanillaDoc());
    vanilla.entities[0].fields[0] = {name: 'id', sql: '   '};
    for (const m of [concrete, vanilla]) {
      const probs = expressionProblems(m, 'retail.yaml').map(e => e.problem);
      expect(probs.some(p => p.includes("field 'orders.id'") && p.endsWith("write the field's SQL."))).toBe(true);
      expect(probs.some(p => p.includes("remove 'expression'"))).toBe(false);
    }
    const absModel: SemanticModel = {
      ...loadOne(googleDoc()),
      entities: [{name: 'base', abstract: true, dataSource: '', keys: [], fields: [{name: 'id', dialects: [{dialect: 'BIGQUERY', expression: '   '}]}]}],
      relationships: [],
    };
    expect(expressionProblems(absModel, 'retail.yaml').map(e => e.problem).join('\n'))
        .toContain("remove 'expression', since an abstract entity has no table.");
  });

  test('0.3.0 fields do not create dangling sibling-field dependencies on excluded fields', () => {
    const depModel = loadOne(googleDoc({
      entities: [
        {name: 'orders', source: BQ_ORDERS, primary_key: ['id'],
          fields: [
            {name: 'id', expression: bqExpr('orders.note')},
            {name: 'customer_id', expression: bqExpr('c_customer_id')},
            {name: 'extra', expression: bqExpr('orders.note')},
            bqField('note'),
          ]},
        {name: 'customers', source: BQ_CUSTOMERS, primary_key: ['id'], fields: [bqField('id')]},
      ],
    }));
    const errs = validateProfileCompleteness(depModel, {
      name: 'prod',
      entities: [
        {name: 'orders', source: BQ_ORDERS_PROD,
          fields: [{name: 'customer_id', dialects: [{dialect: 'BIGQUERY', expression: 'orders.note'}]}],
          fieldsExclude: ['note']},
        {name: 'customers', source: BQ_CUSTOMERS_PROD},
      ],
      relationships: [],
    });
    expect(errs.some(e => e.includes('depends on'))).toBe(false);
  });
});

describe('flag-off (KCMD_OSSIE_0_3=0) parity spot checks', () => {
  test('0.2.0dev keeps physical column keys/joins, profile key/join requirements, KC lacksKeys, and osi_converter', () => {
    withOssie03('0', () => {
      const m02 = loadModels(JSON.stringify({
        version: '0.2.0.dev0/google',
        semantic_model: [{
          name: 'retail',
          entities: [
            {name: 'orders', source: BQ_ORDERS, primary_key: ['`o id`'],
              fields: [{name: 'id', expression: 'o_id'}]},
            {name: 'customers', source: BQ_CUSTOMERS, primary_key: ['c_id'],
              fields: [{name: 'id', expression: 'c_id'}]},
          ],
          relationships: [{name: 'r', from: 'orders', to: 'customers',
            from_columns: ['o_cid'], to_columns: ['c_id']}],
        }],
      })).models[0];
      expect(validatePushRequirements([{document: 'retail.yaml', model: m02}])).toEqual([]);
      expect(modelUniqueKeyWarnings(m02)).toEqual([]);

      // 0.2.0dev empty profile from_columns says 'lists no column'.
      expect(() => loadProfileFile(
          `name: prod\nrelationships:\n  - {name: r, from_columns: [], to_columns: [c_id]}\n`, 'prod'))
          .toThrow("lists no column");

      // 0.2.0dev profile omitting keys and joins is told to state them.
      const compErrs = validateProfileCompleteness(m02, {
        name: 'prod',
        entities: [
          {name: 'orders', source: BQ_ORDERS_PROD, fields: [{name: 'id', expression: 'p_id'}]},
          {name: 'customers', source: BQ_CUSTOMERS_PROD, fields: [{name: 'id', expression: 'p_id'}]},
        ],
        relationships: [],
      });
      expect(compErrs.some(e => e.includes('has no primary_key in this profile'))).toBe(true);
      expect(compErrs.some(e => e.includes('has no join columns in this profile'))).toBe(true);

      // 0.2.0dev KC lacksKeys honors profile keys and keeps 'or in a profile'.
      const keyless02: SemanticModel = {
        ...m02,
        entities: [{...(m02.entities[0] as Entity), keys: []}],
        relationships: [],
      };
      expect(generateCatalogResources(keyless02, {project: 'p', location: 'us', entryGroup: 'g'}).warnings.join('\n'))
          .toContain('in the model file or in a profile');
      const withProfKey: SemanticModel = {
        ...keyless02,
        profiles: [{name: 'prod', entities: [{name: 'orders', source: BQ_ORDERS_PROD, primaryKey: ['o_id']}], relationships: []}],
      };
      expect(generateCatalogResources(withProfKey, {project: 'p', location: 'us', entryGroup: 'g'}).warnings
          .some(w => w.includes('no keys declared'))).toBe(false);

      // 0.2.0dev osi_converter keeps fields_exclude advice on expressionless profile field.
      const ser = serializeModelFiles({
        ...m02,
        profiles: [{name: 'prod', entities: [{name: 'orders', source: BQ_ORDERS_PROD, fields: [{name: 'id'}]}], relationships: []}],
      });
      expect(ser.warnings).toContain(
          "profile 'prod': entity 'orders': field 'id': no expression; the profile file will not load until it is set or the field is listed in 'fields_exclude'.");

      // 0.2.0dev blank field expression still keeps 'or remove \'expression\' to leave the field unbound'.
      expect(() => loadModels(JSON.stringify({
        version: '0.2.0.dev0/google',
        semantic_model: [{
          name: 'retail',
          entities: [{name: 'orders', source: BQ_ORDERS, primary_key: ['o_id'], fields: [{name: 'id', expression: '   '}]}],
        }],
      }))).toThrow("write the field's SQL, or remove 'expression' to leave the field unbound");
    });
  });
});
