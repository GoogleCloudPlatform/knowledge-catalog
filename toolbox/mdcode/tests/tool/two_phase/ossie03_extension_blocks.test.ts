// Tests for 0.3.0 extension block push refusal, message wording across loader,
// expression checks, inheritance validation, and runtime store checks.

import {expect} from 'bun:test';
import * as YAML from 'yaml';

import {pinOssie03} from '../../libts/ossie03';
import {bqGraph, bqTable, err, REAL, scenarios} from './harness';

pinOssie03('1');

const VANILLA = '0.3.0.dev0';
const GOOGLE = '0.3.0.dev0/google';
const BQ = (expression: string) =>
    ({nonportable_dialects: [{dialect: 'BIGQUERY', expression}]});
const google = (data: object) => [{vendor_name: 'GOOGLE', data}];
const model = (
    at: {model?: object; entity?: object; field?: object; metric?: object} = {},
    version = VANILLA) => YAML.stringify({
  version, name: 'commerce', ...at.model,
  datasets: [{
    name: 'Customer', source: bqTable('customer'), primary_key: ['key'], ...at.entity,
    fields: [{name: 'key', expression: BQ('c_key'), ...at.field}],
  }],
  ...at.metric ?
      {metrics: [{name: 'n', expression: BQ('COUNT(Customer.key)'), ...at.metric}]} :
      {},
});

const REFUSED = "field 'Customer.key' in model 'commerce' (commerce) has a 'DBT' block in " +
    "'nonportable_extensions'; Knowledge Catalog does not store the vendor data of a 0.3.0 " +
    'model yet, so remove the block to push the model.';

scenarios('0.3.0 vendor block push refusal', [
  {
    name: 'DBT block stops push before reading entry group, matches kcmd profiles, and GOOGLE block passes',
    noModel: true,
    files: {'commerce.yaml': model(
        {field: {nonportable_extensions: [{vendor_name: 'DBT', data: {model: 'customer'}}]}})},
    flags: {validateOnly: true},
    code: 1,
    errors: [`Error pushing semantic model to Knowledge Catalog: ${REFUSED}`],
    nothingWritten: true,
    check: r => expect(r.fake.getEntryGroup).not.toHaveBeenCalled(),
    report: {code: 1, rejects: {'model': [REFUSED], 'no profiles': []}},
    then: [{
      files: {'commerce.yaml': model({model: {nonportable_extensions: google({})}})},
      code: 0, events: ['preflight', 'apply'],
    }],
  },
  {
    // The harness answers a push's preflight with a prepared plan unless the
    // case runs the real one, as here. Push runs that preflight, which refuses
    // the block, on every push before it writes.
    name: 'DBT block stops a push that is not validate-only in the real preflight',
    noModel: true,
    files: {'commerce.yaml': model(
        {field: {nonportable_extensions: [{vendor_name: 'DBT', data: {model: 'customer'}}]}})},
    flags: {validateOnly: false},
    services: {preflight: (...a: any[]) => (REAL.preflight as any)(...a)},
    code: 1,
    errors: [`Error pushing semantic model to Knowledge Catalog: ${REFUSED}`],
    nothingWritten: true,
    check: r => {
      expect(r.fake.preflight).toHaveBeenCalledTimes(1);
      expect(r.fake.getEntryGroup).not.toHaveBeenCalled();
      expect(r.fake.apply).not.toHaveBeenCalled();
    },
  },
]);

const LOAD = (problem: string) =>
    err(`Model document 'catalog/EntryGroups/commerce_eg/commerce.yaml': Semantic model load ` +
        `error: ${problem}`);
const BLOCK = 'GOOGLE nonportable_extensions block';

scenarios('0.3.0 YAML 1.1 value with no JSON form', [{
  name: 'a !!merge value in a custom ai_context member stops push before it writes',
  noModel: true,
  files: {
    'commerce.yaml': `%YAML 1.1\n---\n${
        model({model: {ai_context: {instructions: 'x', custom: {s: 'MERGE', t: 'kept'}}}})
            .replace('MERGE', '!!merge "<<"')}`,
  },
  code: 1,
  errors: [LOAD("model 'commerce': ai_context member 'custom.s' holds a YAML 1.1 value with no " +
                'JSON form; write it as a plain value.')],
  nothingWritten: true,
}]);

scenarios('0.3.0 messages naming nonportable_extensions', [
  ['deployments in vanilla', model({model: {deployments: []}}),
   LOAD(`model 'commerce': 'deployments' is not in the open format ('${VANILLA}'); list ` +
        `'deployments' in a ${BLOCK} on the model, or set version: '${GOOGLE}' and use ` +
        "'deployments:'")],
  ['extends in vanilla', model({entity: {extends: []}}),
   LOAD(`dataset 'Customer': 'extends' is a '${GOOGLE}' extension. Set 'extends' in a ${BLOCK} ` +
        `on the dataset, or set the document version to '${GOOGLE}'.`)],
  ['metric entity in vanilla', model({metric: {entity: 'Customer'}}),
   LOAD(`metric 'n': 'entity' is a '${GOOGLE}' extension. A '${VANILLA}' metric takes its ` +
        "dataset from the fields it reads, as in 'COUNT(orders.id)'. To anchor it explicitly, " +
        `set 'entity' in a ${BLOCK} on the metric, or set the document version to '${GOOGLE}'.`)],
  ['profiles in vanilla', model({model: {profiles: []}}),
   LOAD(`model 'commerce': 'profiles' is not in the open format ('${VANILLA}'); list ` +
        `'profiles' in a ${BLOCK} on the model, or set version: '${GOOGLE}' and write each ` +
        "binding profile in its own sidecar file 'commerce.profile.<name>.yaml'.")],
  ['GOOGLE block on vanilla field', model({field: {nonportable_extensions: google({})}}),
   LOAD(`field 'Customer.key': a '${VANILLA}' document cannot carry a 'GOOGLE' ` +
        'nonportable_extensions block on a field; the format defines a GOOGLE payload only ' +
        'on a model, dataset, relationship or metric.')],
  ['GOOGLE block on Google-flavor field',
   model({field: {nonportable_extensions: google({})}}, GOOGLE),
   LOAD("field 'Customer.key': a 'GOOGLE' nonportable_extensions block is not accepted on a " +
        'field; the format defines no field-level GOOGLE extension.')],
  ['non-list GOOGLE profiles',
   model({model: {nonportable_extensions: google({profiles: {}})}}),
   LOAD(`model 'commerce': 'profiles' in a ${BLOCK} must be a list.`)],
  ['disallowed GOOGLE key', model({model: {nonportable_extensions: google({nope: 1})}}),
   LOAD(`model 'commerce': 'nope' is not a key a ${BLOCK} takes on a model; it takes ` +
        "'profiles' and 'deployments'.")],
  ['unanchored metric', model({metric: {expression: BQ('COUNT(*)')}}),
   err("metric 'n' in model 'commerce' (commerce) has no 'entity' anchor and its expression " +
       'reaches no declared dataset, so it does not resolve to a single dataset; set ' +
       `'entity' in a ${BLOCK} on the metric (or use version '${GOOGLE}' and set 'entity' on ` +
       'the metric) or scope its expression to one dataset.')],
  ['inherited field keeping nonportable_extensions', YAML.stringify({
    version: GOOGLE, name: 'commerce',
    entities: [
      {name: 'Party', abstract: true, fields: [{name: 'key'}]},
      {name: 'Customer', extends: ['Party'], source: bqTable('customer'), primary_key: ['key'],
       fields: [{name: 'key', expression: BQ('c_key'),
                 nonportable_extensions: [{vendor_name: 'DBT', data: {}}]}]},
    ],
  }),
   err("entity 'Customer' in model 'commerce' (commerce): field 'key' is inherited, so it may " +
       "only be rebound to a column; remove 'nonportable_extensions', which an ancestor " +
       'defines.')],
].map(([name, file, error]) => ({
  name: name as string, noModel: true, files: {'commerce.yaml': file as string}, code: 1,
  errors: [error],
})));

const UNPLACED = YAML.stringify({
  version: VANILLA, name: 'commerce',
  nonportable_extensions: google({deployments: [{name: 'g', target: bqGraph('g')}]}),
  datasets: [{name: 'Customer', source: bqTable('customer'), primary_key: ['key'],
              fields: [{name: 'key', expression: BQ('c_key')}]}],
  metrics: [{name: 'n', expression: {nonportable_dialects: [
    {dialect: 'BIGQUERY', expression: 'COUNT(*)'}, {dialect: 'SNOWFLAKE', expression: 'COUNT(('}]}}],
});

scenarios('0.3.0 unplaced metric and runtime store messages', [
  {
    name: 'BigQuery placement error and inference warning name nonportable_extensions',
    noModel: true, files: {'commerce.yaml': UNPLACED}, code: 1,
    errors: [err("metric 'n' in model 'commerce' (commerce, deployment 'g') targets a BigQuery " +
                 'graph but does not resolve to a single dataset; the BigQuery generator places ' +
                 `a measure on the dataset its BigQuery SQL reads, or on 'entity' in a ${BLOCK} ` +
                 'on the metric.')],
    check: r => expect(r.warnings).toContain(
        "Warning: [commerce] metric 'n': expression could not be parsed; dataset inference was " +
        `skipped (set 'entity' in a ${BLOCK} on the metric, or use version '${GOOGLE}' and ` +
        "set 'entity' on the metric, or backtick-quote a reserved qualifier, such as " +
        '`Date`.amount)'),
  },
  {
    name: 'kcmd profiles --print-store names GOOGLE nonportable_extensions block',
    noModel: true,
    files: {'commerce.yaml': model()},
    code: 0,
    report: {flags: {printStore: true}, code: 1, check: (_, errors) => expect(errors).toEqual([
      err("Model 'commerce' declares no deployment target in 'deployments', so there is no " +
          `store to run against. In a ${BLOCK} on the model, declare a deployment in ` +
          "'deployments' whose target names a database."),
    ])},
  },
]);
