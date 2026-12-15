// Tests for 0.3.0 extension block pushes, message wording across loader,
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

scenarios('0.3.0 vendor block push', [
  {
    // The harness answers a push's preflight with a prepared plan unless the
    // case runs the real one, as here. Push stores the block's data as JSON
    // text, and kcmd profiles reports nothing for it.
    name: 'DBT block on a field passes the real preflight and kcmd profiles, and push stores ' +
        'its data as JSON text',
    noModel: true,
    files: {'commerce.yaml': model(
        {field: {nonportable_extensions: [{vendor_name: 'DBT', data: {model: 'customer'}}]}})},
    flags: {validateOnly: false},
    services: {preflight: (...a: any[]) => (REAL.preflight as any)(...a)},
    code: 0,
    events: ['preflight', 'apply'],
    check: r => {
      const [prepared] = r.fake.apply.mock.calls[0];
      const entity = prepared.emitted[0].resources.entries.find(
          (e: any) => e.name.endsWith('/entities/Customer'));
      expect(entity.aspects['dataplex-types.global.semantic-extensions@Schema.key'].data)
          .toEqual({customExtensions: [{vendorName: 'DBT', data: '{"model":"customer"}'}]});
    },
    report: {code: 0, rejects: {'no profiles': []}},
  },
]);

const LOAD = (problem: string) =>
    err(`Model document 'catalog/EntryGroups/commerce_eg/commerce.yaml': Semantic model load ` +
        `error: ${problem}`);
const BLOCK = 'GOOGLE nonportable_extensions block';

// A 0.3.0 model's block data is the value the YAML library reads for it, and
// the load checks it before any GOOGLE-block advice (see block_data.ts).
scenarios('0.3.0 block data the load refuses', [
  {
    name: 'a %YAML 1.1 date stops push before it writes',
    noModel: true,
    files: {
      'commerce.yaml': `%YAML 1.1\n---\n${
          model({model: {nonportable_extensions: [{vendor_name: 'DBT', data: {d: 'DATE'}}]}})
              .replace('DATE', '2024-01-01')}`,
    },
    code: 1,
    errors: [LOAD("model 'commerce': 'data' of entry 1 of 'nonportable_extensions' holds a date at " +
                  "'d', which JSON cannot hold; quote it with no tag to keep it as text.")],
    nothingWritten: true,
  },
  {
    // The load checks block data before it copies the document, which
    // cannot copy a merge key read as a value, so push stops on its message.
    name: 'a %YAML 1.1 merge key read as a value stops push and kcmd profiles with its message',
    noModel: true,
    files: {
      'commerce.yaml': `%YAML 1.1\n---\n${
          model({model: {nonportable_extensions: [{vendor_name: 'DBT', data: {s: 'MERGE'}}]}})
              .replace('MERGE', '!!merge "<<"')}`,
    },
    code: 1,
    errors: [LOAD("model 'commerce': 'data' of entry 1 of 'nonportable_extensions' holds a merge " +
                  "key at 's', which JSON cannot hold; quote it with no tag to keep it as text.")],
    nothingWritten: true,
    report: {code: 1, rejects: {'': [LOAD("model 'commerce': 'data' of entry 1 of " +
        "'nonportable_extensions' holds a merge key at 's', which JSON cannot hold; quote it with " +
        'no tag to keep it as text.').slice(7)]}},
  },
  {
    name: "a %YAML 1.1 !!set as a Google-flavor GOOGLE block's data is refused before any advice",
    noModel: true,
    files: {
      'commerce.yaml': `%YAML 1.1\n---\n${
          model({model: {nonportable_extensions: [{vendor_name: 'GOOGLE', data: 'SET'}]}}, GOOGLE)
              .replace('SET', '!!set {deployments: null}')}`,
    },
    code: 1,
    errors: [LOAD("model 'commerce': 'data' of entry 1 of 'nonportable_extensions' is a set; it " +
                  'takes a mapping')],
    nothingWritten: true,
  },
  {
    name: 'a %YAML 1.1 flow-root file merging block data from ai_context passes',
    noModel: true,
    files: {
      'commerce.yaml': `%YAML 1.1\n---\n{version: "${GOOGLE}", name: commerce, ai_context: ` +
          '{instructions: x, custom: {base: &base {k: 1}}}, nonportable_extensions: ' +
          '[{vendor_name: DBT, data: {<<: *base, z: 2}}], entities: [{name: Customer, source: ' +
          `"${bqTable('customer')}", primary_key: [key], fields: [{name: key, expression: ` +
          '{nonportable_dialects: [{dialect: BIGQUERY, expression: c_key}]}}]}]}\n',
    },
    flags: {validateOnly: true},
    code: 0,
    check: r => expect(r.published.customExtensions).toEqual([{vendorName: 'DBT', data: {k: 1, z: 2}}]),
  },
  {
    // A GOOGLE block whose data the load refuses gives kcmd profiles no
    // profiles, so the report goes on to the next model.
    name: "a refused vanilla GOOGLE block stops only its own model's profile report",
    noModel: true,
    files: {
      'bad.yaml': `%YAML 1.1\n---\n${
          model({model: {nonportable_extensions: google({profiles: [{name: 'prod', x: 'DATE'}]})}})
              .replace('name: commerce', 'name: bad').replace('DATE', '2024-01-01')}`,
      'good.yaml': model({model: {nonportable_extensions: google({profiles: [{name: 'prod'}]})}})
                       .replace('name: commerce', 'name: good'),
    },
    code: 1,
    report: {code: 1, check: lines => {
      expect(lines).toContain("Model 'good' (commerce_eg):");
      expect(lines.slice(lines.indexOf("Model 'good' (commerce_eg):")))
          .toContainEqual(expect.stringMatching(/^  profile 'prod'/));
    }},
  },
]);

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

// A GOOGLE block holding abstract: true on an entity that names no part of a
// table keeps the advice to write it natively, whatever the rest of the model
// or another file says about the entity; the refusal that follows names it.
scenarios('0.3.0 Google-flavor abstract block advice', [{
  name: 'a relationship, a metric and a profile on the entity keep the native advice',
  noModel: true,
  files: {
    'commerce.yaml': YAML.stringify({
      version: GOOGLE, name: 'commerce',
      deployments: [{name: 'g', target: bqGraph('g'), profile: 'prod'}],
      entities: [
        {name: 'Customer', source: bqTable('customer'), primary_key: ['key'],
         fields: [{name: 'key', expression: BQ('c_key')}]},
        {name: 'Orders', nonportable_extensions: google({abstract: true}),
         fields: [{name: 'key'}, {name: 'customer_key'}]},
      ],
      relationships: [{name: 'placed_by', from: 'Orders', to: 'Customer',
                       from_columns: ['customer_key'], to_columns: ['key']}],
      metrics: [{name: 'n', entity: 'Orders', expression: {sql: 'COUNT(Orders.key)'}}],
    }),
    'commerce.profile.prod.yaml': YAML.stringify(
        {name: 'prod', entities: [{name: 'Orders', source: bqTable('orders', 'prod')}]}),
  },
  code: 1,
  errors: [LOAD(`entity 'Orders': a 'GOOGLE' nonportable_extensions block is not accepted in a ` +
                `'${GOOGLE}' document. ` +
                'Everything it would carry is a native key in this flavor; write it as one.')],
}]);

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
