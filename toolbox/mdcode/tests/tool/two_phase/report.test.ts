// Tests of what `kcmd profiles` prints for a scope whose plain push runs in
// two phases (src/tool/commands.ts, profiles). Each case runs
// `kcmd push --validate-only` and then the report.

import {expect} from 'bun:test';

import {pinOssie03} from '../../libts/ossie03';
import {ansi, bqGraph, bqTable, Case, has, modelFile, pushed, ReportStep, Scope, scenarios, spannerGraph} from './harness';

pinOssie03('1');

const graph = (name: string, profile?: string) =>
    ({name, target: bqGraph(`commerce_${name}`, 'prod'), profile});
const entities = (at = (e: string) => bqTable(e, 'dev')) => [
  {
    name: 'customer',
    source: at('customer'),
    primary_key: ['c_id'],
    fields: [
      {name: 'c_id', expression: ansi('c_id')},
      {name: 'c_name', expression: ansi('c_name')},
    ],
  },
  {
    name: 'purchase',
    source: at('purchase'),
    primary_key: ['p_id'],
    fields: [
      {name: 'p_id', expression: ansi('p_id')},
      {name: 'p_customer', expression: ansi('p_customer')},
    ],
  },
];
const COLUMNS = {from_columns: ['p_customer'], to_columns: ['c_id']};
const MODEL: Scope = {
  entities: entities(),
  relationships:
      [{name: 'placed_by', from: 'purchase', to: 'customer', ...COLUMNS}],
};
// customer and purchase bound to their tables in `dataset`, by name.
const boundIn = (dataset: string) => Object.fromEntries(
    entities(e => bqTable(e, dataset)).map(e => [e.name, e]));
const PROD = {
  entities: boundIn('prod'),
  relationships: [{name: 'placed_by', ...COLUMNS}],
};
const UNKNOWN_ACTION =
    [{name: 'nothing', executor: {sql: {statements: ['SELECT 1']}}}];

const WRONG_CASE = "[commerce.profile.staging.yaml] profile 'staging': field " +
    "'customer.c_id' references entity 'purchase' in its 'ANSI_SQL' " +
    "expression; a field expression may only read columns of its own entity's table";

const SHARED = {...MODEL, deployments: [graph('prod')], code: 1,
                flags: {validateOnly: true}};

scenarios('kcmd profiles reports what push rejects', [
  {
    // Deployment qa's profile names an action the model lacks too, but push
    // stops at prod first.
    name: "prints a deployment's error under the profile it names, only for the first deployment that fails",
    deployments: [graph('prod', 'prod'), graph('qa', 'qa')],
    profiles: {
      prod: {...PROD, actions: UNKNOWN_ACTION},
      qa: {...PROD, actions: UNKNOWN_ACTION},
    },
    rejects: [has("action 'nothing' is not in the logical model")],
    report: {flags: {profile: 'prod'}, code: 1, rejects: {prod: [pushed()]}},
  },
  // Push rejects the profile a deployment applies, and prints none of its
  // warnings, such as the one for the ANSI_SQL "c_name".
  ...([
    ['its actions', {deployments: [graph('prod', 'prod')]},
     {actions: UNKNOWN_ACTION}, ["action 'nothing' is not in the logical model"]],
    ['its tables',
     {deployments: [{name: 'g', target: spannerGraph('commerce'), profile: 'prod'}]},
     {}, ["entities 'customer' and 'purchase' to"]],
    ["its action's statement",
     {deployments: [graph('prod', 'prod')], actions: [{name: 'refund'}]},
     {actions: [{name: 'refund', executor: {sql: {statements:
       ['UPDATE purchase SET p_id = @missing']}}}]},
     ["statement 1 binds '@missing'"]],
  ] as Array<[string, Scope, object, string[]]>).map(
      ([why, scope, extra, rejected]): Case => ({
    name: `prints no warning of a profile push rejects for ${why}`,
    ...scope,
    profiles: {prod: {...PROD, ...extra, entities: {...PROD.entities,
      customer: {...PROD.entities.customer, fields: [
        {name: 'c_id', expression: ansi('c_id')},
        {name: 'c_name', expression: {nonportable_dialects: [{dialect: 'ANSI_SQL', expression: '"c_name"'}]}},
      ]}}}},
    rejects: rejected.map(has),
    warnings: [],
    report: {code: 1, rejects: {prod: [pushed()]}, check: (_, __, warnings) => {
      expect(warnings).toEqual([]);
    }},
  })),
  ...([
    ['a profile file overrides an action the model lacks', {}],
    ['the model lists no deployments and a profile file overrides an action',
     {deployments: []}],
  ] as Array<[string, Scope]>).map(([label, scope]): Case => ({
    name: `says why it shows nothing for a profile push stores when ${label}`,
    profiles: {prod: {...PROD, actions: UNKNOWN_ACTION}},
    ...scope,
    code: 0,
    rejects: [],
    report: {
      code: 0,
      check: (lines, errors) => {
        expect(errors).toEqual([]);
        const [, header, reason, ...more] = lines;
        expect([header, reason]).toEqual([
          "  profile 'prod'",
          "    not shown: [commerce.profile.prod.yaml] profile 'prod': " +
              "action 'nothing' is not in the logical model",
        ]);
        for (const line of more) expect(line).toStartWith('      ');
      },
    },
  })),
  {
    // An error in qa's entry skips prod's checks.
    name: 'prints no not-shown line when push stops before the deployment that uses the profile',
    deployments:
        [graph('prod', 'prod'), {name: 'qa', target: 'bigquery:acme.qa'}],
    profiles: {prod: {...PROD, actions: UNKNOWN_ACTION}},
    rejects: [has("deployment 'qa' targets 'bigquery:acme.qa'")],
    then: [{
      deployments: [graph('prod', 'prod'), graph('qa')],
      code: 1,
      rejects: [has("action 'nothing' is not in the logical model")],
    }],
    report: {
      code: 1,
      rejects: {model: [pushed(0)], prod: []},
      check: lines => expect(lines.slice(lines.indexOf("  profile 'prod'")))
                          .toEqual(["  profile 'prod'"]),
    },
  },
  {
    // The profile file beside it gives no second error.
    name: 'prints a model file that does not load once, above the models',
    files: {
      'commerce.yaml': modelFile({...MODEL, deployments: [graph('prod')]})
          .replace('entities:\n', 'bogus_key: 1\nentities:\n'),
    },
    profiles: {staging: PROD},
    rejects: [has('bogus_key')],
    report: {
      code: 1,
      rejects: {'': [pushed()], staging: []},
      check: lines => {
        expect(lines.filter(l => l.includes('load error'))).toHaveLength(1);
        const model = "Model 'commerce' (commerce_eg):";
        expect(lines.slice(lines.indexOf(model)))
            .toEqual([model, "  profile 'staging'"]);
      },
    },
  },
  {
    name: "prints none of push's warnings",
    deployments: [],
    metrics: [{
      name: 'positive_ids',
      expression: {nonportable_dialects: [{
        dialect: 'SNOWFLAKE',
        expression: 'SUM(IFF(customer.c_id > 0, 1, 0))',
      }]},
    }],
    code: 0,
    check: r => expect(r.warnings).toContainEqual(has('table cannot run its')),
    report: {code: 0, rejects: {'no profiles': []}},
  },
  ...([
    ['a deployment profile the model does not declare',
     {deployments: [graph('prod', 'nope')]}, "names unknown binding profile",
     {model: [pushed()], 'no profiles': []}],
    ['a join that covers no key', {
      relationships: [{name: 'placed_by', from: 'purchase', to: 'customer',
                       from_columns: ['p_customer'], to_columns: ['c_name']}],
    }, 'placed_by', {model: [pushed()], 'no profiles': []}],
    ['a malformed overview sidecar', {files: {
       'commerce.overview.md': '---\ncontentType: markdown\n---\nOrders.\n',
     }}, "not 'markdown'", {'': [pushed()], 'no profiles': []}],
    ['a model file that does not load beside a misnamed profile file', {files: {
       'commerce.yaml': modelFile(MODEL)
           .replace('entities:\n', 'bogus_key: 1\nentities:\n'),
       'commerce.profile.prod.yaml': 'name: staging\n',
     }}, 'bogus_key', {'': [pushed()]}],
    ['a vanilla model file that does not load beside a GOOGLE block that ' +
         'does not load', {files: {
       'commerce.yaml': modelFile({google: {deployments: [graph('prod')]}})
           .replace('datasets:\n', "  - vendor_name: GOOGLE\n" +
                    "    data: []\ndatasets:\n")
           .replace('    primary_key:', '    bogus_key: 1\n    primary_key:'),
     }}, 'bogus_key', {'': [pushed()]}],
    ['a repeated metrics_exclude name the model lacks',
     {profiles: {prod: {...PROD, metrics_exclude: ['nope', 'nope']}}},
     "metric 'nope' in 'metrics_exclude'", {prod: [pushed()]}],
    ['a metric a Spanner deployment\'s profile leaves available', {
      deployments: [{name: 'sp', target: spannerGraph('g'), profile: 'prod'},
                    graph('qa')],
      metrics: [{name: 'n', expression: ansi('COUNT(customer.c_id)')}],
      profiles: {prod: PROD},
    }, "leaves metric(s) 'n' available", {prod: [pushed()]}],
  ] as Array<[string, Scope, string, ReportStep['rejects']]>).map(
      ([label, scope, part, rejects]): Case => ({
        name: `prints ${label} once`,
        ...scope,
        rejects: [has(part)],
        report: {code: 1, rejects},
      })),
  {
    name: 'rejects a quoted wrong-case qualifier in a profile file that push does not apply, also under --no-deployment',
    profiles: {staging: {...PROD, entities: {
      ...boundIn('staging'),
      customer: {...boundIn('staging').customer,
                 fields: [
                   {name: 'c_id', expression: ansi('`Purchase`.p_id')},
                   {name: 'c_name', expression: ansi('c_name')},
                 ]},
    }}},
    rejects: [WRONG_CASE],
    then: [{flags: {deployment: false}, code: 1, rejects: [WRONG_CASE]}],
    report: {code: 1, rejects: {staging: [pushed()]}},
  },
  {
    name: 'prints only push\'s error for two models when one lists deployments',
    deployments: [graph('prod', 'prod')],
    profiles: {prod: PROD},
    files: {
      'shop.yaml': modelFile(MODEL).replace('name: commerce', 'name: shop'),
    },
    rejects: [has('would receive 2 models')],
    report: {code: 1,
             rejects: {'': [pushed()], prod: [], 'shop: no profiles': []}},
  },
  {
    name: 'fails under --profile when another profile leaves an entity without a source',
    deployments: [graph('prod', 'prod')],
    profiles: {
      prod: PROD,
      staging: {entities: {customer: boundIn('staging').customer}},
    },
    rejects: [has("profile 'staging': entity")],
    report: {flags: {profile: 'prod'}, code: 1,
             rejects: {model: [pushed()], prod: []}},
  },
  {
    name: 'prints a profile file that does not load once, under the profile',
    deployments: [graph('prod', 'prod'), graph('qa')],
    profiles: {prod: {entities: {customer: {bogus: 1}}}},
    rejects: [has('[commerce.profile.prod.yaml]')],
    report: {
      code: 1,
      rejects: {prod: [pushed()]},
      check: (_, errors) => {
        expect(errors.filter(l => l.includes('bogus'))).toHaveLength(1);
        expect(errors.filter(l => l.includes('prod'))).toHaveLength(1);
      },
    },
  },
], SHARED);
