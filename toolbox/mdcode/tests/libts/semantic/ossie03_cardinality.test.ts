// Unit tests for 0.3.0 relationship cardinality and opposite-direction
// relationships (b/591942403): schema/loader, join-key coverage, profiles,
// BigQuery vs Spanner edge rules, golden DDL, and flag-off parity.

import {beforeAll, describe, expect, test} from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {generatePropertyGraph} from '../../../src/libts/semantic/bigquery';
import {graphDeploymentProfiles, isGraphEngine} from '../../../src/libts/semantic/deployment_target';
import {CARDINALITIES, hasUsableKey, ProfileSpec, referencedSide, RelationshipCardinality, relationshipCardinality, SemanticModel} from '../../../src/libts/semantic/ir';
import {joinKeyLoadWarnings, loadModels} from '../../../src/libts/semantic/loader';
import {applyProfile, loadProfileFile, namedProfileErrors, pruneUnavailable, validateProfileConsistency} from '../../../src/libts/semantic/resolve_profiles';
import {generateSpannerPropertyGraph} from '../../../src/libts/semantic/spanner';
import {loadSqlEngine} from '../../../src/libts/semantic/sql_parser';
import {bindingJoinKeyWarnings, modelFileJoinKeyProblems, validateDeployments, validatePushRequirements, validateSpannerGraph} from '../../../src/libts/semantic/validate';
import {pinOssie03, withOssie03} from '../../libts/ossie03';

pinOssie03('1');
beforeAll(loadSqlEngine);

const FIXTURES = path.join(__dirname, 'fixtures', 'ossie03');
const BQ_GRAPH = 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';
const SP_GRAPH = 'spanner.googleapis.com/projects/p/instances/i/databases/db/graphs/g';
const ALLOY_DB = 'alloydb.googleapis.com/projects/p/locations/us-central1/clusters/c/databases/db';
const bqTbl = (t: string, ds = 'd') => `bigquery.googleapis.com/projects/p/datasets/${ds}/tables/${t}`;
const spTbl = (t: string) => `spanner.googleapis.com/projects/p/instances/i/databases/db/tables/${t}`;
const ansi = (expression: string) => ({nonportable_dialects: [{dialect: 'ANSI_SQL' as const, expression}]});
const f = (name: string, col = `c_${name}`) => ({name, expression: ansi(col)});
const pf = (name: string, expression: string) => ({name, dialects: [{dialect: 'ANSI_SQL' as const, expression}]});

function modelDoc(opts: {
  vanilla?: boolean; spanner?: boolean;
  deployments?: Array<{name: string; target: string; profile?: string}>;
  ordersPk?: string[]|null; ordersUk?: string[][];
  customersPk?: string[]|null; customersUk?: string[][];
  relationships?: unknown[]; blockProfiles?: unknown[];
} = {}) {
  const tbl = opts.spanner ? spTbl : (t: string) => bqTbl(t);
  const entities = [
    {
      name: 'orders', source: tbl('orders'),
      ...(opts.ordersPk === null ? {} : {primary_key: opts.ordersPk ?? ['id']}),
      ...(opts.ordersUk ? {unique_keys: opts.ordersUk} : {}),
      fields: [f('id', 'o_id'), f('code', 'o_code'), f('customer_id', 'o_cid'), f('note', 'o_note')],
    },
    {
      name: 'customers', source: tbl('customers'),
      ...(opts.customersPk === null ? {} : {primary_key: opts.customersPk ?? ['id']}),
      ...(opts.customersUk ? {unique_keys: opts.customersUk} : {}),
      fields: [f('id', 'c_id'), f('email', 'c_email'), f('alt_id', 'c_alt'), f('label', 'c_label')],
    },
  ];
  const rels = opts.relationships ?? [{name: 'r', from: 'orders', to: 'customers', from_columns: ['customer_id'], to_columns: ['id']}];
  if (opts.vanilla) {
    const gData: Record<string, unknown> = {};
    if (opts.deployments) gData.deployments = opts.deployments;
    if (opts.blockProfiles) gData.profiles = opts.blockProfiles;
    return {
      version: '0.3.0.dev0', name: 'retail', datasets: entities, relationships: rels,
      ...(Object.keys(gData).length ? {nonportable_extensions: [{vendor_name: 'GOOGLE', data: gData}]} : {}),
    };
  }
  return {version: '0.3.0.dev0/google', name: 'retail', ...(opts.deployments ? {deployments: opts.deployments} : {}), entities, relationships: rels};
}

function prodProfile(overrides: Partial<ProfileSpec> = {}): ProfileSpec {
  return {
    name: 'prod',
    entities: [
      {name: 'orders', source: bqTbl('orders', 'prod'), fields: [pf('id', 'po_id'), pf('code', 'po_code'), pf('customer_id', 'po_cid'), pf('note', 'po_note')]},
      {name: 'customers', source: bqTbl('customers', 'prod'), fields: [pf('id', 'pc_id'), pf('email', 'pc_email'), pf('alt_id', 'pc_alt'), pf('label', 'pc_label')]},
    ],
    relationships: [],
    ...overrides,
  };
}

const load = (doc: unknown, opts?: Parameters<typeof loadModels>[1]) =>
    loadModels(typeof doc === 'string' ? doc : JSON.stringify(doc), opts);

describe('IR helpers and 0.3.0 cardinality loading', () => {
  test('IR helpers default absent cardinality to ManyToOne and pick referenced side', () => {
    expect(CARDINALITIES).toEqual(['ManyToOne', 'OneToMany', 'OneToOne']);
    for (const [card, eff, side] of [
      [undefined, 'ManyToOne', 'to'], ['ManyToOne', 'ManyToOne', 'to'],
      ['OneToMany', 'OneToMany', 'from'], ['OneToOne', 'OneToOne', 'to'],
    ] as Array<[RelationshipCardinality|undefined, RelationshipCardinality, 'from'|'to']>) {
      expect(relationshipCardinality({cardinality: card})).toBe(eff);
      expect(referencedSide({cardinality: card})).toBe(side);
    }
    expect([hasUsableKey(['id'], []), hasUsableKey([], [['email']]), hasUsableKey([], [[]]), hasUsableKey([], [])])
        .toEqual([true, true, false, false]);
  });

  test('loads all 3 cardinalities in Google and vanilla, keeps absent undefined, and refuses bad values', () => {
    for (const vanilla of [false, true]) {
      for (const card of [undefined, 'ManyToOne', 'OneToMany', 'OneToOne'] as const) {
        const rel = card === 'OneToMany' ?
            {name: 'r', from: 'customers', to: 'orders', from_columns: ['id'], to_columns: ['customer_id'], cardinality: card} :
            {name: 'r', from: 'orders', to: 'customers', from_columns: ['id'], to_columns: ['id'], ...(card ? {cardinality: card} : {})};
        const res = load(modelDoc({vanilla, relationships: [rel]}));
        expect(res.warnings).toEqual([]);
        const loaded = res.models[0].relationships![0];
        if (card === undefined) expect('cardinality' in loaded).toBe(false);
        else expect(loaded.cardinality).toBe(card);
      }
    }

    const expectedList = "it takes 'ManyToOne', 'OneToMany' or 'OneToOne'";
    for (const bad of ['ManyToMany', 'manyToOne', 'one_to_many', null, 123]) {
      expect(() => load(modelDoc({
        relationships: [{name: 'r', from: 'orders', to: 'customers', from_columns: ['customer_id'], to_columns: ['id'], cardinality: bad}],
      }))).toThrow(expectedList);
    }
    expect(() => load(`version: "0.3.0.dev0/google"\nname: retail\nentities:\n` +
        `  - {name: orders, source: ${bqTbl('orders')}, primary_key: [id], fields: [{name: id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: o_id}]}}]}\n` +
        `  - {name: customers, source: ${bqTbl('customers')}, primary_key: [id], fields: [{name: id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: c_id}]}}]}\n` +
        `relationships:\n  - {name: r, from: orders, to: customers, from_columns: [id], to_columns: [id], cardinality: }\n`)).toThrow(expectedList);

    const v02 = `version: "0.2.0.dev0/google"\nsemantic_model:\n  - name: retail\n    entities:\n` +
        `      - {name: orders, source: ${bqTbl('orders')}, primary_key: [o_id], fields: [{name: id, expression: o_id}]}\n` +
        `      - {name: customers, source: ${bqTbl('customers')}, primary_key: [c_id], fields: [{name: id, expression: c_id}]}\n` +
        `    relationships:\n      - {name: r, from: orders, to: customers, from_columns: [o_id], to_columns: [c_id], cardinality: ManyToOne}\n`;
    expect(() => load(v02)).toThrow("version '0.2.0.dev0/google' is not supported");
    withOssie03('0', () => expect(() => load(v02)).toThrow("unknown key 'cardinality'"));
  });

  test('profile file and GOOGLE-block profile setting cardinality fail with notAllowed (flag on) and unknown key (flag off)', () => {
    const profileYaml = `name: prod\nentities:\n  - {name: orders, source: ${bqTbl('orders', 'prod')}}\n` +
        `relationships:\n  - {name: r, from_columns: [customer_id], to_columns: [id], cardinality: OneToMany}\n`;
    expect(() => loadProfileFile(profileYaml, 'prod')).toThrow("sets 'cardinality', which a profile may not set");
    withOssie03('0', () => expect(() => loadProfileFile(profileYaml, 'prod')).toThrow("unknown key 'cardinality'"));

    expect(() => load(modelDoc({
      vanilla: true,
      blockProfiles: [{name: 'prod', entities: [{name: 'orders', source: bqTbl('orders', 'prod')}],
        relationships: [{name: 'r', from_columns: ['customer_id'], to_columns: ['id'], cardinality: 'OneToMany'}]}],
    }))).toThrow("sets 'cardinality', which a profile may not set");
  });

  test('joinKeyLoadWarnings checks one sides, matches vanilla quotes, skips keyless/abstract/broken inheritance, and respects joinKeysChecked', () => {
    const cases: Array<[string, Record<string, unknown>, string[]]> = [
      ['ManyToOne uncovered to', {relationships: [{name: 'r', from: 'orders', to: 'customers', from_columns: ['id'], to_columns: ['alt_id']}]},
        ["its to_columns [\"alt_id\"] cover no primary or unique key of 'customers'; join on every field of one of its keys."]],
      ['OneToMany uncovered from', {relationships: [{name: 'r', from: 'customers', to: 'orders', from_columns: ['alt_id'], to_columns: ['id'], cardinality: 'OneToMany'}]},
        ["its from_columns [\"alt_id\"] cover no primary or unique key of 'customers'; join on every field of one of its keys."]],
      ['OneToOne uncovered both sides', {relationships: [{name: 'r', from: 'orders', to: 'customers', from_columns: ['note'], to_columns: ['alt_id'], cardinality: 'OneToOne'}]},
        ["its to_columns [\"alt_id\"] cover no primary or unique key of 'customers'; join on every field of one of its keys.",
         "its from_columns [\"note\"] cover no primary or unique key of 'orders'; join on every field of one of its keys."]],
      ['keyless stays silent', {customersPk: null, relationships: [{name: 'r', from: 'orders', to: 'customers', from_columns: ['customer_id'], to_columns: ['alt_id']}]}, []],
      ['vanilla quoted key matches', {vanilla: true, customersPk: ['"ID"'], relationships: [{name: 'r', from: 'customers', to: 'orders', from_columns: ['"ID"'], to_columns: ['customer_id'], cardinality: 'OneToMany'}]}, []],
      ['vanilla quoted non-key warns', {vanilla: true, customersPk: ['"ID"'], relationships: [{name: 'r', from: 'customers', to: 'orders', from_columns: ['"ALT_ID"'], to_columns: ['customer_id'], cardinality: 'OneToMany'}]},
        ["its from_columns [\"\\\"ALT_ID\\\"\"] cover no primary or unique key of 'customers'; join on every field of one of its keys."]],
    ];
    for (const [label, patch, expected] of cases) {
      const res = load(modelDoc(patch));
      expect(res.warnings.length, label).toBe(expected.length);
      expected.forEach((e, i) => {
        expect(res.warnings[i], label).toContain(e);
        expect(res.warnings[i], label).not.toContain('OneToMany');
      });
      expect(load(modelDoc(patch), {joinKeysChecked: true}).warnings, label).toEqual([]);
    }

    const brokenInherit = load({
      version: '0.3.0.dev0/google', name: 'retail',
      entities: [
        {name: 'orders', source: bqTbl('orders'), primary_key: ['id'], extends: ['missing'], fields: [f('id'), f('note')]},
        {name: 'customers', abstract: true, fields: [f('id')]},
      ],
      relationships: [{name: 'r', from: 'orders', to: 'customers', from_columns: ['note'], to_columns: ['id'], cardinality: 'OneToMany'}],
    });
    expect(brokenInherit.warnings).toEqual([]);
    expect(joinKeyLoadWarnings(brokenInherit.models[0])).toEqual([]);

    const mBad = load(modelDoc({relationships: [{name: 'r', from: 'orders', to: 'customers', from_columns: ['customer_id'], to_columns: ['alt_id']}]}), {joinKeysChecked: true}).models[0];
    const unchangedWarns: string[] = [];
    applyProfile(mBad, prodProfile(), {warnings: unchangedWarns});
    expect(unchangedWarns).toEqual([]);
    const mOk = load(modelDoc(), {joinKeysChecked: true}).models[0];
    const newWarns: string[] = [];
    const badJoinProf = prodProfile({relationships: [{name: 'r', fromColumns: ['customer_id'], toColumns: ['alt_id']}]});
    applyProfile(mOk, badJoinProf, {warnings: newWarns});
    expect(newWarns).toHaveLength(1);
    expect(newWarns[0]).toContain("cover no primary or unique key of 'customers'");
    const suppressed: string[] = [];
    applyProfile(mOk, badJoinProf, {load: {joinKeysChecked: true}, warnings: suppressed});
    expect(suppressed).toEqual([]);
  });
});

describe('0.3.0 key coverage across cardinalities, deployments, and profiles', () => {
  test('graph bindings refuse uncovered referenced side (even keyless); non-graph and OneToOne from warn when keyed and stay silent when keyless', () => {
    const cases: Array<[string, Record<string, unknown>, string[], string[]]> = [
      ['OneToMany on BQ refuses uncovered from', {deployments: [{name: 'g', target: BQ_GRAPH}],
        relationships: [{name: 'r', from: 'customers', to: 'orders', from_columns: ['alt_id'], to_columns: ['customer_id'], cardinality: 'OneToMany'}]},
        ["its from_columns [\"alt_id\"] cover no primary or unique key of 'customers'; join on every field of one of its keys, and declare that key if 'customers' has none."], []],
      ['OneToMany on Spanner refuses keyless from', {deployments: [{name: 'g', target: SP_GRAPH}], spanner: true, customersPk: null,
        relationships: [{name: 'r', from: 'customers', to: 'orders', from_columns: ['id'], to_columns: ['customer_id'], cardinality: 'OneToMany'}]},
        ["its from_columns [\"id\"] cover no primary or unique key of 'customers'; join on every field of one of its keys, and declare that key if 'customers' has none."], []],
      ['OneToMany on AlloyDB warns when keyed', {deployments: [{name: 'a', target: ALLOY_DB}],
        relationships: [{name: 'r', from: 'customers', to: 'orders', from_columns: ['alt_id'], to_columns: ['customer_id'], cardinality: 'OneToMany'}]},
        [], ["its from_columns [\"alt_id\"] cover no primary or unique key of 'customers'; join on every field of one of its keys."]],
      ['OneToMany off-graph stays silent when keyless', {customersPk: null,
        relationships: [{name: 'r', from: 'customers', to: 'orders', from_columns: ['id'], to_columns: ['customer_id'], cardinality: 'OneToMany'}]}, [], []],
      ['OneToOne on graph accepts covered to and warns on uncovered keyed from', {deployments: [{name: 'g', target: BQ_GRAPH}],
        relationships: [{name: 'r', from: 'orders', to: 'customers', from_columns: ['note'], to_columns: ['id'], cardinality: 'OneToOne'}]},
        [], ["its from_columns [\"note\"] cover no primary or unique key of 'orders'; join on every field of one of its keys."]],
      ['OneToOne on graph stays silent on keyless from when to covered', {deployments: [{name: 'g', target: BQ_GRAPH}], ordersPk: null,
        relationships: [{name: 'r', from: 'orders', to: 'customers', from_columns: ['note'], to_columns: ['id'], cardinality: 'OneToOne'}]}, [], []],
      ['OneToOne on graph refuses uncovered to and warns on uncovered keyed from', {deployments: [{name: 'g', target: BQ_GRAPH}],
        relationships: [{name: 'r', from: 'orders', to: 'customers', from_columns: ['note'], to_columns: ['alt_id'], cardinality: 'OneToOne'}]},
        ["its to_columns [\"alt_id\"] cover no primary or unique key of 'customers'; join on every field of one of its keys, and declare that key if 'customers' has none."],
        ["its from_columns [\"note\"] cover no primary or unique key of 'orders'; join on every field of one of its keys."]],
      ['ManyToOne on graph uses plain rule text even when from_columns matches from PK', {deployments: [{name: 'g', target: BQ_GRAPH}],
        relationships: [{name: 'r', from: 'orders', to: 'customers', from_columns: ['id'], to_columns: ['alt_id']}]},
        ["its to_columns [\"alt_id\"] cover no primary or unique key of 'customers'; join on every field of one of its keys, and declare that key if 'customers' has none."], []],
    ];
    for (const [label, patch, expectedErrs, expectedWarns] of cases) {
      const m = load(modelDoc(patch), {joinKeysChecked: true}).models[0];
      const warnings: string[] = [];
      const errors = validatePushRequirements([{document: 'retail.yaml', model: m}], {warnings});
      expect(errors.length, label).toBe(expectedErrs.length);
      expectedErrs.forEach((e, i) => {
        expect(errors[i], label).toContain(e);
        expect(errors[i], label).not.toContain('OneToMany');
      });
      expect(warnings.length, label).toBe(expectedWarns.length);
      expectedWarns.forEach((w, i) => expect(warnings[i], label).toContain(w));
    }
  });

  test('validateProfileConsistency and namedProfileErrors handle OneToMany, OneToOne, graph promotion, and vanilla quotes', () => {
    const mOneToMany = load(modelDoc({
      deployments: [{name: 'prod_g', target: BQ_GRAPH, profile: 'prod'}],
      relationships: [{name: 'r', from: 'customers', to: 'orders', from_columns: ['alt_id'], to_columns: ['customer_id'], cardinality: 'OneToMany'}],
    }), {joinKeysChecked: true}).models[0];
    const warns: Array<{problem: string; profile?: string}> = [];
    expect(validateProfileConsistency(mOneToMany, [prodProfile()], 'default', {warnings: warns})).toEqual([{
      problem: "profile 'prod': relationship 'r' joins on from_columns [\"alt_id\"], which cover no primary or unique key of 'customers'",
      profile: 'prod',
    }]);
    expect(warns).toEqual([]);

    const mOk = load(modelDoc({
      relationships: [{name: 'r', from: 'customers', to: 'orders', from_columns: ['id'], to_columns: ['customer_id'], cardinality: 'OneToMany'}],
    }), {joinKeysChecked: true}).models[0];
    const offWarns: Array<{problem: string; profile?: string}> = [];
    const keyOverride = prodProfile({entities: [prodProfile().entities[0], {...prodProfile().entities[1], primaryKey: ['alt_id']}]});
    expect(validateProfileConsistency(mOk, [keyOverride], 'default', {warnings: offWarns})).toEqual([]);
    expect(offWarns).toEqual([{
      problem: "profile 'prod': relationship 'r' joins on from_columns [\"id\"], which cover no primary or unique key of 'customers'",
      profile: 'prod',
    }]);

    const mOneToOne = load(modelDoc({
      deployments: [{name: 'prod_g', target: BQ_GRAPH, profile: 'prod'}],
      relationships: [{name: 'r', from: 'orders', to: 'customers', from_columns: ['id'], to_columns: ['id'], cardinality: 'OneToOne'}],
    }), {joinKeysChecked: true}).models[0];
    const pOneToOne = prodProfile({relationships: [{name: 'r', fromColumns: ['note'], toColumns: ['id']}]});
    const npWarns: string[] = [];
    const tagged: Array<{warning: string; document: string; profile: string}> = [];
    const npErrs = namedProfileErrors(
        [{name: 'retail.yaml', text: JSON.stringify(modelDoc())}], new Map([['retail.yaml', mOneToOne]]), () => [],
        () => [{name: 'prod', spec: pOneToOne, label: 'retail.profile.prod.yaml'}],
        npWarns, {}, new Map([['retail.yaml', [{profile: 'prod', target: BQ_GRAPH}]]]), tagged);
    expect(npErrs).toEqual([]);
    const expectedLine = "[retail.profile.prod.yaml] profile 'prod': relationship 'r' joins on from_columns [\"note\"], which cover no primary or unique key of 'orders'";
    expect(npWarns).toContain(expectedLine);
    expect(tagged).toContainEqual({warning: expectedLine, document: 'retail.yaml', profile: 'prod'});

    // bindingJoinKeyWarnings evaluates only the active binding across all 5 cases.
    // (c) graph-deployed prod inheriting uncovered model-file join -> [].
    expect(bindingJoinKeyWarnings(mOneToMany, 'retail.yaml', {spec: prodProfile(), label: 'retail.profile.prod.yaml'})).toEqual([]);
    expect(modelFileJoinKeyProblems(mOneToMany, 'retail.yaml', true)).toEqual({
      errors: ["relationship 'r' in model 'retail' (retail.yaml): its from_columns [\"alt_id\"] cover no primary or unique key of 'customers'; join on every field of one of its keys, and declare that key if 'customers' has none."],
      warnings: [],
    });

    const mOffBad = load(modelDoc({
      deployments: [{name: 'a', target: ALLOY_DB}],
      relationships: [{name: 'r', from: 'customers', to: 'orders', from_columns: ['alt_id'], to_columns: ['customer_id'], cardinality: 'OneToMany'}],
    }), {joinKeysChecked: true}).models[0];
    // (a) prod fixing bad model-file join via from_columns or primary_key -> [].
    expect(bindingJoinKeyWarnings(mOffBad, 'retail.yaml', {
      spec: prodProfile({relationships: [{name: 'r', fromColumns: ['id'], toColumns: ['customer_id']}]}),
      label: 'retail.profile.prod.yaml',
    })).toEqual([]);
    expect(bindingJoinKeyWarnings(mOffBad, 'retail.yaml', {
      spec: prodProfile({entities: [prodProfile().entities[0], {...prodProfile().entities[1], primaryKey: ['alt_id']}]}),
      label: 'retail.profile.prod.yaml',
    })).toEqual([]);
    // (b) prod replacing bad join with another bad join -> only prod's warning (1, not 2).
    expect(bindingJoinKeyWarnings(mOffBad, 'retail.yaml', {
      spec: prodProfile({relationships: [{name: 'r', fromColumns: ['email'], toColumns: ['customer_id']}]}),
      label: 'retail.profile.prod.yaml',
    })).toEqual([
      "[retail.profile.prod.yaml] profile 'prod': relationship 'r' joins on from_columns [\"email\"], which cover no primary or unique key of 'customers'",
    ]);
    // (d) off-graph prod inheriting uncovered model-file join -> model-file warning once.
    expect(bindingJoinKeyWarnings(mOffBad, 'retail.yaml', {spec: prodProfile(), label: 'retail.profile.prod.yaml'})).toEqual([
      "relationship 'r' in model 'retail' (retail.yaml): its from_columns [\"alt_id\"] cover no primary or unique key of 'customers'; join on every field of one of its keys.",
    ]);
    // (e) vanilla GOOGLE-block profile fixing quoted from_columns ['"ALT_ID"'] to ['"ID"'] -> [].
    const mVanFix = load(modelDoc({
      vanilla: true, customersPk: ['"ID"'],
      relationships: [{name: 'r', from: 'customers', to: 'orders', from_columns: ['"ALT_ID"'], to_columns: ['customer_id'], cardinality: 'OneToMany'}],
    }), {joinKeysChecked: true}).models[0];
    expect(bindingJoinKeyWarnings(mVanFix, 'retail.yaml', {
      spec: prodProfile({relationships: [{name: 'r', fromColumns: ['"ID"'], toColumns: ['customer_id']}]}),
      label: 'retail.yaml',
    })).toEqual([]);

    // Probes B1 & B2: unified graphDeploymentProfiles handles malformed siblings and non-graph URIs identically.
    expect([isGraphEngine('bigquery'), isGraphEngine('spanner'), isGraphEngine('alloydb'), isGraphEngine(undefined)])
        .toEqual([true, true, false, false]);
    const b1 = load(modelDoc({
      deployments: [{name: 'ok', target: BQ_GRAPH}, {name: 'bad', target: 'not-a-target'}],
      relationships: [{name: 'r', from: 'customers', to: 'orders', from_columns: ['alt_id'], to_columns: ['customer_id'], cardinality: 'OneToMany'}],
    }), {joinKeysChecked: true}).models[0];
    expect([...graphDeploymentProfiles(b1.deployments)]).toEqual(['default']);
    expect(modelFileJoinKeyProblems(b1, 'retail.yaml').errors).toHaveLength(1);
    expect(validateProfileConsistency(b1, [])).toHaveLength(1);

    const b2 = load(modelDoc({
      deployments: [{name: 'tbl', target: bqTbl('t')}],
      relationships: [{name: 'r', from: 'customers', to: 'orders', from_columns: ['alt_id'], to_columns: ['customer_id'], cardinality: 'OneToMany'}],
    }), {joinKeysChecked: true}).models[0];
    expect([...graphDeploymentProfiles(b2.deployments)]).toEqual([]);
    const b2Warns: Array<{problem: string; profile?: string}> = [];
    expect(validateProfileConsistency(b2, [], undefined, {warnings: b2Warns})).toEqual([]);
    expect(b2Warns).toHaveLength(1);
    expect(modelFileJoinKeyProblems(b2, 'retail.yaml').errors).toEqual([]);
    expect(modelFileJoinKeyProblems(b2, 'retail.yaml').warnings).toHaveLength(1);

    // Optional #1: namedProfileErrors falls back to base.deployments when deployedByDoc is omitted.
    expect(namedProfileErrors(
        [{name: 'retail.yaml', text: JSON.stringify(modelDoc())}], new Map([['retail.yaml', mOneToMany]]),
        () => [], () => [{name: 'prod', spec: prodProfile(), label: 'retail.profile.prod.yaml'}], [], {})).toHaveLength(1);
    // Optional #2: bindingJoinKeyWarnings stands down on inherited joins when model has unrelated broken inheritance.
    const mBrokenRel: SemanticModel = {
      ...mOffBad,
      entities: [...mOffBad.entities, {name: 'extra', dataSource: bqTbl('extra'), keys: [], extends: ['missing_parent'], fields: []}],
    };
    expect(bindingJoinKeyWarnings(mBrokenRel, 'retail.yaml', {spec: prodProfile(), label: 'retail.profile.prod.yaml'})).toEqual([]);

    const mVan = load(modelDoc({
      vanilla: true, customersPk: ['"ID"'], deployments: [{name: 'prod_g', target: BQ_GRAPH, profile: 'prod'}],
      relationships: [{name: 'r', from: 'customers', to: 'orders', from_columns: ['"ID"'], to_columns: ['customer_id'], cardinality: 'OneToMany'}],
    }), {joinKeysChecked: true}).models[0];
    expect(validateProfileConsistency(mVan, [prodProfile({
      entities: [prodProfile().entities[0], {...prodProfile().entities[1], primaryKey: ['"ID"']}],
    })], 'default')).toEqual([]);

    // Non-default off-graph `applied` inheriting from a graph-deployed default keeps reporting the model file's error.
    const mDefGraph = load(modelDoc({
      deployments: [{name: 'g', target: BQ_GRAPH}],
      relationships: [{name: 'r', from: 'customers', to: 'orders', from_columns: ['alt_id'], to_columns: ['customer_id'], cardinality: 'OneToMany'}],
    }), {joinKeysChecked: true}).models[0];
    expect(validateProfileConsistency(mDefGraph, [prodProfile()], 'prod')).toEqual([{
      problem: "relationship 'r': the model file joins on from_columns [\"alt_id\"], which cover no primary or unique key of 'customers'",
    }]);
  });
});

describe('BigQuery vs Spanner edge key rules, golden DDL, and opposite directions', () => {
  test('BigQuery refuses OneToMany on unique key or superset (default and profile) while Spanner accepts', () => {
    const bqMsg = "a BigQuery graph edge must join on the primary_key of the node it references through the join, in any order, and not on a unique key or extra fields.";

    const bqUk = load(modelDoc({
      deployments: [{name: 'bq', target: BQ_GRAPH}], customersUk: [['email']],
      relationships: [{name: 'r', from: 'customers', to: 'orders', from_columns: ['email'], to_columns: ['customer_id'], cardinality: 'OneToMany'}],
    }), {joinKeysChecked: true}).models[0];
    expect(validateDeployments(bqUk, 'retail.yaml', {})).toEqual([
      `model 'retail' (retail.yaml) deployment 'bq' uses the model file's own bindings, under which relationship 'r' joins on from_columns ["email"], which do not match primary_key ["id"] of 'customers'; ${bqMsg}`,
    ]);

    const bqProfUk = load(modelDoc({
      deployments: [{name: 'prod_g', target: BQ_GRAPH, profile: 'prod'}], customersUk: [['email']],
      relationships: [{name: 'r', from: 'customers', to: 'orders', from_columns: ['id'], to_columns: ['customer_id'], cardinality: 'OneToMany'}],
    }), {joinKeysChecked: true}).models[0];
    bqProfUk.profiles = [prodProfile({relationships: [{name: 'r', fromColumns: ['email'], toColumns: ['customer_id']}]})];
    expect(validateDeployments(bqProfUk, 'retail.yaml', {})).toEqual([
      `model 'retail' (retail.yaml) deployment 'prod_g' targets BigQuery, and profile 'prod' joins relationship 'r' on from_columns ["email"], which do not match primary_key ["id"] of 'customers'; ${bqMsg}`,
    ]);

    const spUk = load(modelDoc({
      spanner: true, deployments: [{name: 'sp', target: SP_GRAPH}], customersUk: [['email']],
      relationships: [{name: 'r', from: 'customers', to: 'orders', from_columns: ['email'], to_columns: ['customer_id'], cardinality: 'OneToMany'}],
    }), {joinKeysChecked: true}).models[0];
    expect(validateDeployments(spUk, 'retail.yaml', {})).toEqual([]);

    const revComp = load(modelDoc({
      deployments: [{name: 'bq', target: BQ_GRAPH}], customersPk: ['id', 'email'],
      relationships: [{name: 'r', from: 'customers', to: 'orders', from_columns: ['email', 'id'], to_columns: ['customer_id', 'code'], cardinality: 'OneToMany'}],
    }), {joinKeysChecked: true}).models[0];
    expect(validateDeployments(revComp, 'retail.yaml', {})).toEqual([]);

    const superset = load(modelDoc({
      deployments: [{name: 'bq', target: BQ_GRAPH}],
      relationships: [{name: 'r', from: 'customers', to: 'orders', from_columns: ['id', 'alt_id'], to_columns: ['customer_id', 'code'], cardinality: 'OneToMany'}],
    }), {joinKeysChecked: true}).models[0];
    expect(validateDeployments(superset, 'retail.yaml', {}).join('\n')).toContain(bqMsg);

    const dupPk = load(modelDoc({
      deployments: [{name: 'bq', target: BQ_GRAPH}],
      relationships: [{name: 'r', from: 'customers', to: 'orders', from_columns: ['id', 'ID'], to_columns: ['customer_id', 'code'], cardinality: 'OneToMany'}],
    }), {joinKeysChecked: true}).models[0];
    expect(validateDeployments(dupPk, 'retail.yaml', {})).toEqual([
      "model 'retail' (retail.yaml) deployment 'bq' uses the model file's own bindings, under which relationship 'r' lists join field 'customers.id' more than once in from_columns; list each field once.",
    ]);
  });

  test('cardinality.yaml matches BigQuery and Spanner golden DDL and GraphElement metadata', () => {
    const loaded = load(fs.readFileSync(path.join(FIXTURES, 'cardinality.yaml'), 'utf8'));
    expect(loaded.warnings).toEqual([]);
    const model = loaded.models[0];
    expect(validatePushRequirements([{document: 'cardinality.yaml', model}])).toEqual([]);
    expect(validateDeployments(model, 'cardinality.yaml', {})).toEqual([]);

    const formatGolden = (ddl: string, warnings: string[]) =>
        `${ddl.trimEnd()}\n\n-- warnings --\n${warnings.length ? warnings.map(w => `-- ${w}`).join('\n') : '-- (none)'}\n`;
    const bq = generatePropertyGraph(model);
    expect(formatGolden(bq.ddl, bq.warnings)).toBe(fs.readFileSync(path.join(FIXTURES, 'cardinality.bigquery.golden.sql'), 'utf8'));
    const sp = generateSpannerPropertyGraph(model, {graphName: 'cardinality_demo'});
    expect(formatGolden(sp.ddl, sp.warnings)).toBe(fs.readFileSync(path.join(FIXTURES, 'cardinality.spanner.golden.sql'), 'utf8'));

    expect(bq.elements.filter(e => e.kind === 'edge').map(e => ({name: e.name, dataSource: e.dataSource, key: e.key, references: e.references}))).toEqual([
      {name: 'orders_to_customers', dataSource: 'p.d.orders', key: ['order_id'], references: [
        {entity: 'orders', from: ['order_id'], columns: ['order_id']},
        {entity: 'customers', from: ['order_customer_id'], columns: ['customer_id']}]},
      {name: 'customers_to_orders', dataSource: 'p.d.orders', key: ['order_id'], references: [
        {entity: 'customers', from: ['order_customer_id'], columns: ['customer_id']},
        {entity: 'orders', from: ['order_id'], columns: ['order_id']}]},
      {name: 'customers_to_profiles', dataSource: 'p.d.customers', key: ['customer_id'], references: [
        {entity: 'customers', from: ['customer_id'], columns: ['customer_id']},
        {entity: 'profiles', from: ['cust_profile_id'], columns: ['profile_id']}]},
    ]);
    const spOneToMany = sp.elements.find(e => e.kind === 'edge' && e.name === 'customers_to_orders')!;
    expect([spOneToMany.table, spOneToMany.key, spOneToMany.references]).toEqual([
      'orders', ['order_id'], [
        {entity: 'customers', from: ['order_customer_id'], columns: ['customer_id']},
        {entity: 'orders', from: ['order_id'], columns: ['order_id']}],
    ]);

    const broken: SemanticModel = {
      ...model, entities: model.entities.filter(e => e.name !== 'orders'),
      relationships: [{name: 'c2o', source: {entity: 'customers', columns: ['id']}, destination: {entity: 'orders', columns: ['customerId']}, cardinality: 'OneToMany'}],
    };
    expect(generatePropertyGraph(broken, {graphName: 'p.d.x'}).warnings.some(w => w.includes("unknown destination entity 'orders'"))).toBe(true);

    // Composite-key, reserved-keyword OneToMany edge preserves column order and quotes identifiers in both BQ and Spanner DDL.
    const compModel = (spanner: boolean) => load({
      version: '0.3.0.dev0/google', name: 'comp',
      entities: [
        {name: 'select', source: spanner ? spTbl('select') : bqTbl('select'), primary_key: ['id', 'code'],
         fields: [f('id', 'select'), f('code', 'from')]},
        {name: 'order', source: spanner ? spTbl('order') : bqTbl('order'), primary_key: ['k1', 'k2'],
         fields: [f('k1', 'order'), f('k2', 'group'), f('sc', 'ref_from'), f('si', 'ref_select')]},
      ],
      relationships: [{name: 'group', from: 'select', to: 'order', from_columns: ['code', 'id'], to_columns: ['sc', 'si'], cardinality: 'OneToMany'}],
    }).models[0];
    const bqComp = generatePropertyGraph(compModel(false), {graphName: 'g'});
    expect(bqComp.warnings).toEqual([]);
    expect(bqComp.ddl).toContain('`p.d.order` AS `group`\n    KEY(`order`, `group`)');
    expect(bqComp.ddl).toContain('SOURCE KEY(ref_from, ref_select) REFERENCES `select`(`from`, `select`)');
    expect(bqComp.ddl).toContain('DESTINATION KEY(`order`, `group`) REFERENCES `order`(`order`, `group`)');
    const spComp = generateSpannerPropertyGraph(compModel(true), {graphName: 'g'});
    expect(spComp.warnings).toEqual([]);
    expect(spComp.ddl).toContain('`order` AS `group`\n    KEY(`order`, `group`)');
    expect(spComp.ddl).toContain('SOURCE KEY(ref_from, ref_select) REFERENCES `select`(`from`, `select`)');
    expect(spComp.ddl).toContain('DESTINATION KEY(`order`, `group`) REFERENCES `order`(`order`, `group`)');

    // Inherited primary_key / from_columns on OneToMany resolve cleanly across load, push, and DDL.
    const inhModel = load({
      version: '0.3.0.dev0/google', name: 'inh',
      deployments: [{name: 'bq', target: BQ_GRAPH}],
      entities: [
        {name: 'party', abstract: true, fields: [{name: 'id'}]},
        {name: 'customers', source: bqTbl('customers'), extends: ['party'], primary_key: ['id'], fields: [f('id', 'cust_id')]},
        {name: 'orders', source: bqTbl('orders'), primary_key: ['id'], fields: [f('id', 'ord_id'), f('cid', 'ord_cid')]},
      ],
      relationships: [{name: 'c2o', from: 'customers', to: 'orders', from_columns: ['id'], to_columns: ['cid'], cardinality: 'OneToMany'}],
    });
    expect(inhModel.warnings).toEqual([]);
    expect(validatePushRequirements([{document: 'inh.yaml', model: inhModel.models[0]}])).toEqual([]);
    expect(generatePropertyGraph(inhModel.models[0], {graphName: 'g'}).ddl)
        .toContain('SOURCE KEY(ord_cid) REFERENCES customers(cust_id)');
  });

  test('validateSpannerGraph inspects destination backing table and join column types on OneToMany edges', async () => {
    const spModel = load(modelDoc({
      spanner: true, deployments: [{name: 'sp', target: SP_GRAPH}],
      relationships: [{name: 'c2o', from: 'customers', to: 'orders', from_columns: ['id'], to_columns: ['customer_id'], cardinality: 'OneToMany'}],
    })).models[0];
    const spanner = {
      createSession: async () => ({status: 200, result: {name: 's'}}),
      deleteSession: async () => ({status: 200}),
      executeQuery: async (_s: string, sql: string, opts?: {plan?: boolean}) => {
        if (sql.startsWith('SELECT kind, name')) return {status: 200, result: {rows: []}};
        if (sql.includes('INDEX_COLUMNS')) {
          return {status: 200, result: {rows: [['', 'orders', 'PRIMARY_KEY', 'o_id'], ['', 'customers', 'PRIMARY_KEY', 'c_id']]}};
        }
        if (opts?.plan) {
          const cols = sql.slice('SELECT '.length, sql.indexOf(' FROM ')).split(',').map(c => c.trim());
          return {status: 200, result: {metadata: {rowType: {fields: cols.map(c => ({type: {code: c === 'o_cid' ? 'STRING' : 'INT64'}}))}}}};
        }
        return {status: 200, result: {rows: []}};
      },
    } as any;
    const errs = await validateSpannerGraph(
        "model 'retail' (retail.yaml) deployment 'sp'", spModel,
        {uri: SP_GRAPH, project: 'p', instance: 'i', database: 'db', graphName: 'g'}, spanner);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain("relationship 'c2o'");
    expect(errs[0]).toContain('STRING');
    expect(errs[0]).toContain('INT64');
  });

  test('opposite-direction and self-relationships are accepted in 0.3.0 and refused in 0.2.0dev', () => {
    const opp03 = load(modelDoc({
      relationships: [
        {name: 'o2c', from: 'orders', to: 'customers', from_columns: ['customer_id'], to_columns: ['id']},
        {name: 'c2o', from: 'customers', to: 'orders', from_columns: ['id'], to_columns: ['customer_id'], cardinality: 'OneToMany'},
      ],
    })).models[0];
    expect(validatePushRequirements([{document: 'retail.yaml', model: opp03}])).toEqual([]);

    const self03 = load(modelDoc({
      relationships: [{name: 'self_r', from: 'customers', to: 'customers', from_columns: ['alt_id'], to_columns: ['id']}],
    })).models[0];
    expect(validatePushRequirements([{document: 'retail.yaml', model: self03}])).toEqual([]);

    // A self-relationship does not connect two distinct entities for a
    // disconnected cross-entity metric in pruneUnavailable.
    const selfPrune = load(`version: "0.3.0.dev0/google"\nname: org\nentities:\n  - {name: employees, source: ${bqTbl('employees')}, primary_key: [emp_id], fields: [{name: emp_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: emp_id}]}}, {name: manager_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: manager_id}]}}, {name: salary, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: salary}]}}]}\n  - {name: departments, source: ${bqTbl('departments')}, primary_key: [dept_id], fields: [{name: dept_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: dept_id}]}}]}\nrelationships:\n  - {name: reports_to, from: employees, to: employees, from_columns: [manager_id], to_columns: [emp_id]}\nmetrics:\n  - {name: sal_per_dept, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "SUM(employees.salary) / COUNT(departments.dept_id)"}]}}\n`).models[0];
    const pruned = pruneUnavailable(selfPrune, 'default');
    expect(pruned.model.metrics).toEqual([]);
    expect(pruned.report.droppedMetrics).toEqual([{name: 'sal_per_dept', reason: 'no available relationship connects employees, departments'}]);

    withOssie03('0', () => {
      const v02 = (rels: unknown[], deps?: unknown[]) => ({
        version: '0.2.0.dev0/google',
        semantic_model: [{
          name: 'retail', ...(deps ? {deployments: deps} : {}),
          entities: [
            {name: 'orders', source: bqTbl('orders'), primary_key: ['o_id'], fields: [{name: 'id', expression: 'o_id'}]},
            {name: 'customers', source: bqTbl('customers'), primary_key: ['c_id'], unique_keys: [['c_email']], fields: [{name: 'id', expression: 'c_id'}]},
          ],
          relationships: rels,
        }],
      });
      const self02 = load(v02([
        {name: 'self_r', from: 'customers', to: 'customers', from_columns: ['c_alt'], to_columns: ['c_id']},
      ])).models[0];
      expect(validatePushRequirements([{document: 'retail.yaml', model: self02}]).join('\n'))
          .toContain("runs from 'customers' to itself");
      const opp02 = load(v02([
        {name: 'o2c', from: 'orders', to: 'customers', from_columns: ['o_cid'], to_columns: ['c_id']},
        {name: 'c2o', from: 'customers', to: 'orders', from_columns: ['c_id'], to_columns: ['o_id']},
      ])).models[0];
      expect(validatePushRequirements([{document: 'retail.yaml', model: opp02}]).join('\n'))
          .toContain("runs the other way; keep the relationships between two entities in one direction.");
      const uncov02 = load(v02([{name: 'o2c', from: 'orders', to: 'customers', from_columns: ['o_cid'], to_columns: ['c_other']}])).models[0];
      expect(validatePushRequirements([{document: 'retail.yaml', model: uncov02}]).join('\n'))
          .toContain("cover no primary or unique key of 'customers'; join on every column of one of its keys, and declare that key if 'customers' has none.");
      const uk02 = load(v02([{name: 'o2c', from: 'orders', to: 'customers', from_columns: ['o_cid'], to_columns: ['c_email']}], [{name: 'bq', target: BQ_GRAPH}])).models[0];
      expect(validateDeployments(uk02, 'retail.yaml', {}).join('\n'))
          .toContain("a BigQuery graph edge must join on its target's primary_key columns, in any order, and not on a unique key or extra columns.");
    });
  });
});
