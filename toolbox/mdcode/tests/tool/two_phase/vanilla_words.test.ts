// Tests that a 0.2.0.dev0 model's messages differ from a 0.2.0.dev0/google
// model's only in the noun: dataset where the Google flavor says entity. Each
// case writes one model in both flavors and runs push, `kcmd profiles`, a
// strict import to the same or the other flavor, or skills-generate on each.
// Other tests pin each message's Google text.

import {afterEach, beforeEach, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as YAML from 'yaml';

import {ApiContext} from '../../../src/libts/gcp/context';
import {SpannerClient} from '../../../src/libts/gcp/spanner';
import {importSemanticModelYaml} from '../../../src/libts/semantic/import_model';
import {profiles, skillsGenerate} from '../../../src/tool/commands';
import {NOT_FOUND} from '../../libts/gcp/location_responses';

import {pinOssie03} from '../../libts/ossie03';
import {ALLOYDB, bqGraph, bqTable, CTX, REAL, runPush, Services, SPANNER, spannerGraph, writeScope} from './harness';

pinOssie03('0');

// A Google-flavor line in a vanilla model's words. A quoted key name stays.
const NOUN: Record<string, string> =
    {'an entity': 'a dataset', entity: 'dataset', entities: 'datasets', Entity: 'Dataset'};
const inVanillaWords = (line: string) =>
    line.replace(/'entity'|\b(an entity|entit(y|ies)|Entity)\b/g, m => NOUN[m] ?? m);
// Whether a Google-flavor line names a dataset, other than a BigQuery
// dataset, a resource name's datasets part or a quoted key. A run that mixes
// the nouns gives such a line in one flavor or the other.
const namesDataset = (line: string) => /\bdatasets?\b/i.test(
    line.replace(/BigQuery dataset|\/datasets\/[^/\s']*|'datasets?'/g, ''));

const sql = (text: string, dialect = 'ANSI_SQL') => ({dialects: [{dialect, expression: text}]});
const block = (data: object) =>
    ({custom_extensions: [{vendor_name: 'GOOGLE', data: JSON.stringify(data)}]});
const field = (name: string, text = name, dialect?: string) =>
    ({name, expression: sql(text, dialect)});
// Dataset `name` on the table of its name, keyed by its first field. A field
// given by name reads the column of that name.
type FieldArg = string|{name: string; [key: string]: unknown};
const dataset = (name: string, fields: FieldArg[], more = {}) => ({
  name, source: bqTable(name), primary_key: [(fields[0] as any).name ?? fields[0]],
  fields: fields.map(f => typeof f === 'string' ? field(f) : f), ...more,
});
const extending = (d: object, ...parents: string[]) => ({...d, ...block({extends: parents})});
const metric = (name: string, text: string, entity?: string) =>
    ({name, expression: sql(text), ...entity && block({entity})});
const CUSTOMER = dataset('customer', ['c_id', 'c_name', 'c_tier']);
const PURCHASE = dataset('purchase', ['p_id', 'p_customer', 'amount']);
const PLACED_BY = {name: 'placed_by', from: 'purchase', to: 'customer',
                   from_columns: ['p_customer'], to_columns: ['c_id']};
const vip = (...fields: FieldArg[]) =>
    extending(dataset('vip', ['c_id', ...fields]), 'customer');
const GRAPH = {deployments: [{name: 'g', target: bqGraph('g')}]};
const onSpanner = (d: {name: string}) => ({...d, source: `${SPANNER}/tables/${d.name}`});
// Profile `name`, which binds `entities` and relationship placed_by.
const profile = (name: string, ...entities: object[]) => ({
  name, entities,
  relationships: [{name: 'placed_by', from_columns: ['p_customer'], to_columns: ['c_id']}],
});
// Dataset `name` bound to the table of its name in BigQuery dataset prod.
const PROD = (name: string) =>
    ({name, source: bqTable(name, 'prod'), primary_key: [`${name[0]}_id`]});

// A model's datasets, relationships and metrics, and the data of its GOOGLE
// block. By default the model holds customer and purchase, joined by
// placed_by.
type Model = {datasets?: object[]; relationships?: object[]; metrics?: object[];
              google?: {profiles?: Array<{name: string; [key: string]: unknown}>; [key: string]: unknown}};
// The files of `m` as a vanilla model, or as a Google-flavor model, which
// holds each GOOGLE block's data on the block's object and each profile in a
// profile file.
function filesOf(m: Model, google: boolean): Record<string, string> {
  const own = (o: any) => google && o.custom_extensions ?
      {...o, custom_extensions: undefined, ...JSON.parse(o.custom_extensions[0].data)} : o;
  const {profiles: specs = [], ...data} = m.google ?? {};
  const text = (doc: object) => YAML.stringify(doc, {lineWidth: 0});
  return Object.fromEntries([
    ['commerce.yaml', text({
      version: google ? '0.2.0.dev0/google' : '0.2.0.dev0',
      semantic_model: [{
        name: 'commerce', ...google ? data : m.google && block(m.google),
        [google ? 'entities' : 'datasets']: (m.datasets ?? [CUSTOMER, PURCHASE]).map(own),
        relationships: m.relationships ?? [PLACED_BY], metrics: m.metrics?.map(own),
      }],
    })],
    ...google ? specs.map(p => [`commerce.profile.${p.name}.yaml`, text(p)]) : [],
  ]);
}

let cwd = '';
beforeEach(() => {
  cwd = process.cwd();
  process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-vanilla-words-')));
});
afterEach(() => {
  mock.restore();
  const dir = process.cwd();
  process.chdir(cwd);
  fs.rmSync(dir, {recursive: true, force: true});
});

// Each line `command` prints. Each Spanner database is in GoogleSQL.
async function printedBy(command: () => Promise<unknown>): Promise<string[]> {
  spyOn(ApiContext, 'default').mockReturnValue(CTX);
  spyOn(SpannerClient.prototype, 'getDatabase').mockResolvedValue(
      {status: 200, result: {databaseDialect: 'GOOGLE_STANDARD_SQL'}} as any);
  const lines: string[] = [];
  for (const stream of ['error', 'warn', 'log'] as const) {
    spyOn(console, stream).mockImplementation((...a) => lines.push(a.join(' ')));
  }
  await command();
  mock.restore();
  return lines;
}

// What a strict import of `files` gives, to the input's flavor or, with
// `convert`, to the other flavor, and with `transpile`, as --transpile does.
type Files = Record<string, string>;
async function imported(files: Files, convert: boolean, transpile = false): Promise<string[]> {
  const [[, text], ...others] = Object.entries(files);
  const res = await importSemanticModelYaml(text, {
    flavor: text.includes('/google') !== convert ? 'google' : 'ossie', strict: true, transpile,
    profileFiles: others.map(([fileName, content]) => ({fileName, content})),
  });
  return [...res.errors, ...res.warnings];
}

// What each command a case runs prints for `files`, which the scope holds.
// Skills-generate applies the case's first profile.
const COMMANDS = {
  push: async (_: Files, c: Case) =>
      (await runPush(c.services ?? {}, {validateOnly: true})).output,
  report: () => printedBy(() => profiles()),
  import: (files: Files) => imported(files, false),
  convert: (files: Files) => imported(files, true),
  transpile: (files: Files) => imported(files, true, true),
  skills: (_: Files, c: Case) => {
    fs.writeFileSync('catalog.yaml', 'scope: context-set.test-project.us.commerce_eg\n');
    const profile = c.model.google?.profiles?.[0].name;
    return printedBy(() => skillsGenerate({force: true, profile}));
  },
};

// A model, the commands to run on it, and text in the Google output that shows
// each message under test fired. Each pair in `differs` is a Google line's
// text, in a vanilla model's words, and what the vanilla line says instead.
interface Case {
  name: string;
  model: Model;
  fired: string[];
  commands?: Array<keyof typeof COMMANDS>;
  services?: Services;
  differs?: Array<[string|RegExp, string]>;
}
// What a vanilla model's advice on a metric's anchor and on import says
// instead.
const BLOCK_ANCHOR = "'entity' in a GOOGLE custom_extensions block on the metric";
const OR_GOOGLE = "use version '0.2.0.dev0/google' and set 'entity' on the metric";
const ANCHOR: Array<[string|RegExp, string]> = [
  [/set 'entity' on the metric(?=,? or scope)/, `set ${BLOCK_ANCHOR} (or ${OR_GOOGLE})`],
  ["set 'entity' on the metric, or backtick", `set ${BLOCK_ANCHOR}, or ${OR_GOOGLE}, or backtick`],
  ["top-level 'entity'", BLOCK_ANCHOR],
];
const IMPORT_FLAVOR: [string, string] = ['--flavor google', '--flavor ossie'];
// A vanilla model holds its profiles in its model file.
const PROFILE_FILE: [RegExp, string] = [/\[commerce\.profile\.\w+\.yaml\]/, '[commerce]'];

const CASES: Case[] = [
  // Each load error stops the load, so each has a model of its own. Import
  // checks names itself, so the first case runs import too.
  ...([
    [[dataset('order-items', ['o_id'])], "Entity name 'order-items' is not valid"],
    [[dataset('customer', ['c_id', field('memo', 'customer.purchase.')]),
      extending(PURCHASE, 'customer')], "entity 'purchase' inherits field 'memo': read on"],
    [[CUSTOMER, extending(PURCHASE, 'ghost')], "entity 'purchase' extends unknown entity 'ghost'"],
    [[extending(CUSTOMER, 'purchase'), extending(PURCHASE, 'customer')],
     "entity 'purchase' extends 'customer', which is already a supertype"],
    ...['x', 'X'].map(x => [
      [dataset('a', ['a_id', 'x']), dataset('b', ['b_id', x]),
       extending(dataset('v', ['v_id']), 'a', 'b')],
      x === 'x' ? "entity 'v' inherits field 'x' from 'a' and from 'b'" :
                  "field names on an entity must be unique ignoring case"]),
    [[CUSTOMER, vip('C_NAME')], "entity 'vip' declares field 'C_NAME', which collides"],
  ] as Array<[Array<{name: string}>, string]>).map(([datasets, fired], i): Case => ({
    name: fired, fired: [fired], commands: i ? ['push'] : ['push', 'import'],
    model: {datasets: [...datasets, ...[CUSTOMER, PURCHASE].filter(
        d => !datasets.some(e => e.name === d.name))]},
  })),
  {
    // Strict mode writes nothing on an error, so a strict import to the other
    // flavor names each problem in the input's words.
    name: 'a strict import to the other flavor',
    model: {
      datasets: [dataset('order-items', ['o_id']),
                 {...CUSTOMER, source: ` ${CUSTOMER.source} `}, PURCHASE],
      metrics: [metric('nrows', 'COUNT(*)')],
    },
    fired: ["Entity name 'order-items' is not valid", "entity 'customer': remove the whitespace",
            "metric 'nrows': its expression reaches no declared entity"],
    commands: ['convert'],
    differs: ANCHOR,
  },
  {
    // The translator keeps Purchase in quotes, a qualifier that differs in
    // case from dataset purchase.
    name: 'a strict import to the other flavor with --transpile',
    model: {metrics: [{name: 'cased', expression: sql('SUM("Purchase".amount)', 'SNOWFLAKE')}]},
    fired: ["'`Purchase`.amount' uses qualifier", "differs in case from entity 'purchase'"],
    commands: ['transpile'],
  },
  {
    name: "the model file's checks",
    model: {
      datasets: [
        dataset('customer', [
          'c_id', field('c_self', 'customer.c_self'), field('c_case', '`Customer`.c_id'),
          field('c_other', 'UPPER(purchase.p_id)'), field('c_text', '"c_text"'),
          field('c_snow', 'IFF(TRUE, c_snow, NULL)', 'SNOWFLAKE'), field('c_sub', '(SELECT 1)'),
        ], {description: 'x'.repeat(2001)}),
        {...PURCHASE, primary_key: ['UPPER(p_id)']},
      ],
      relationships: [PLACED_BY, {...PLACED_BY, name: 'back', from: 'customer', to: 'purchase'},
                      {...PLACED_BY, name: 'self', from: 'customer'}],
      metrics: [
        metric('total', 'SUM(amount)'), metric('rows', 'COUNT(*)'),
        metric('both', 'COUNT(customer.c_id) + COUNT(purchase.p_id)'),
        metric('wrong_anchor', 'SUM(purchase.amount)', 'customer'),
        metric('no_field', 'SUM(purchase.nope)'), metric('no_qualifier', 'SUM(x.amount)'),
        metric('wrong_case', 'SUM(`Purchase`.amount)'), metric('quoted', 'COUNT("c_id")', 'customer'),
        metric('p_customer', 'COUNT(purchase.p_id)', 'purchase'),
        metric('quoted_two', 'COUNT("c_id") + COUNT("c_name")', 'customer'),
      ],
    },
    fired: [
      "description of entity 'customer'", "entity 'purchase' in model 'commerce' (commerce):",
      'between two entities', 'two different entities', "case from entity 'customer'",
      "references entity 'purchase'", 'other fields of its entity', 'over its own entity',
      "binds entity 'customer' to a BIGQUERY", 'a field of the entity whose fields',
      "names it as '<entity>.<field>'", "names each as '<entity>.<field>'",
      'references no known entity', "written as 'entity.field'", 'reaches no declared entity',
      'reaches multiple entities', "anchored to entity 'customer'", "but entity 'purchase'",
      'not a declared entity', "on entity 'purchase'", "metric 'rows': its expression reaches",
    ],
    commands: ['push', 'import'],
    differs: [IMPORT_FLAVOR, ...ANCHOR],
  },
  {
    name: "a BigQuery graph's names and options",
    model: {
      google: GRAPH,
      datasets: [{...CUSTOMER, ai_context: {synonyms: ['Customer']}},
                 {...PURCHASE, description: 'y'.repeat(1100)}, dataset('Placed_By', ['b_id'])],
    },
    fired: ["where entity 'Placed_By'", "the entity's own name", "writes for entity 'purchase'"],
    commands: ['push', 'convert'],
  },
  {
    name: "a BigQuery graph's measures",
    model: {
      google: GRAPH,
      metrics: [metric('two', 'SUM(purchase.amount) + COUNT(customer.c_id)', 'purchase'),
                metric('n', 'COUNT(o.p_id) FROM purchase o')],
    },
    fired: ['reads several entities', 'to a single entity', 'entity inference was skipped'],
    commands: ['push', 'convert'],
    differs: ANCHOR,
  },
  {
    // Push's checks read buyers' ANSI_SQL text, which reads vip, its anchor.
    // The graph places it by its BigQuery text, which reads customer, the
    // supertype of vip.
    name: "a BigQuery graph's measure placed by its BigQuery text",
    model: {
      google: GRAPH,
      datasets: [CUSTOMER, PURCHASE, vip('c_name', 'c_tier')],
      relationships: [{...PLACED_BY, to: 'vip'}],
      metrics: [{...metric('buyers', '', 'vip'), expression: {dialects: [
        {dialect: 'ANSI_SQL', expression: 'COUNT(vip.c_id)'},
        {dialect: 'BIGQUERY', expression: 'COUNT(customer.c_id)'},
      ]}}],
    },
    fired: ["declares entity 'vip' but its expression references 'customer'",
            "targets entity 'customer', which is not a leaf type (another entity extends it)"],
  },
  {
    name: "a Spanner graph named like a dataset's table",
    model: {google: {deployments: [{name: 'sp', target: spannerGraph('Customer')}]},
            datasets: [onSpanner(CUSTOMER), onSpanner(PURCHASE)]},
    fired: ["that entity 'customer' reads"],
  },
  {
    // Spanner refuses customer's queries and finds no index that backs its
    // key. It types purchase's join columns INT64 and store's key STRING.
    name: "a Spanner graph's live checks",
    model: {
      google: {deployments: [{name: 'sp', target: spannerGraph('g')}]},
      datasets: [onSpanner(CUSTOMER), onSpanner(dataset('store', ['s_id'])),
                 onSpanner(dataset('purchase', ['p_id', 'p_customer', 'p_store']))],
      relationships: [PLACED_BY, {name: 'sold_at', from: 'purchase', to: 'store',
                                  from_columns: ['p_store'], to_columns: ['s_id']}],
    },
    services: {
      executeQuery: (_s: string, text: string, opts: any) =>
          text.includes('INDEX_COLUMNS') ?
          {status: 200, result: {rows: [['', 'customer', 'PRIMARY_KEY', 'other']]}} :
          !opts?.plan ? undefined : text.includes('FROM customer AS') ?
          {status: 400, message: 'Unrecognized name: c_tier'} :
          {status: 200, result: {metadata: {rowType: {fields: text.split(', ').map(
               () => ({type: {code: text.includes('FROM store ') ? 'STRING' : 'INT64'}}))}}}},
    },
    fired: ["the node table of entity 'customer' is keyed", "read the node table of entity",
            "references in entity 'customer'", "of entity 'store'"],
  },
  {
    // Customer is a supertype, so the graph needs no key for it. BigQuery
    // finds no table customer, and finds the other tables only outside the
    // graph's location.
    name: "the catalog's warnings, the graph's warnings and BigQuery's table checks",
    model: {
      google: GRAPH,
      datasets: [{...dataset('customer', ['c_id']), primary_key: undefined, description: 'A.',
                  ai_context: {custom: {odd: Infinity}}}, PURCHASE, vip()],
      relationships: [{...PLACED_BY, to: 'vip'}],
    },
    services: {
      sources: REAL.sources,
      query: (_p: string, text: string, location?: string) =>
          !text.startsWith('SELECT 1') ? undefined :
          text.includes('customer') || location ? NOT_FOUND :
          {status: 200, result: {jobReference: {location: 'EU'}}},
    },
    fired: ["entity 'customer': no keys", "entity 'customer': ai_context", 'is a supertype',
            "entity 'customer' in model", "the entity's source", "but entity 'purchase' reads"],
    commands: ['push', 'convert'],
    // The Google flavor reads each member of ai_context's custom as a member
    // of ai_context.
    differs: [["member 'odd'", "member 'custom'"]],
  },
  {
    name: 'the source check',
    model: {},
    services: {getTable: (_p: string, _d: string, t: string) =>
                   t === 'purchase' ? NOT_FOUND : undefined},
    fired: ["entity 'purchase' in profile 'default': source"],
  },
  {
    // The model file and profile qa bind both datasets with no primary_key,
    // and profile prod leaves purchase without one. One more model file table
    // is in AlloyDB.
    name: 'datasets with no primary_key in a graph, tables in two databases and their report',
    model: {
      google: {
        deployments: [GRAPH.deployments[0], ...['prod', 'qa'].map(
            p => ({name: p, target: bqGraph(p), profile: p}))],
        profiles: [
          profile('prod', {...PROD('customer'), fields: CUSTOMER.fields},
                  {...PROD('purchase'), primary_key: undefined, fields: PURCHASE.fields}),
          profile('qa', ...[CUSTOMER, PURCHASE].map(
              d => ({...PROD(d.name), primary_key: undefined, fields: d.fields}))),
        ],
      },
      datasets: [{...CUSTOMER, primary_key: undefined}, {...PURCHASE, primary_key: undefined},
                 {...dataset('store', ['s_id']), source: `${ALLOYDB}/schemas/public/tables/s`}],
    },
    fired: ["leave entities 'customer' and 'purchase'", 'each entity', "leaves entity 'purchase'",
            "leaves entities 'customer'", 'binds entities in more than one database',
            'entity store (unbound)'],
    commands: ['push', 'report'],
    differs: [PROFILE_FILE],
  },
  {
    // Profile qa binds tables in two databases, gives c_tier a query and
    // binds memo to SQL that holds only vip's qualifier on vip. Profile prod
    // binds a dataset the model lacks and leaves purchase unbound. Profile dev
    // binds a source that is not a table. Vip restates c_name with a
    // description, and metric buyers belongs to customer, which vip extends.
    name: "profiles' checks, and the inheritance rules",
    model: {
      datasets: [dataset('customer', ['c_id', 'c_name', 'c_tier', 'memo']),
                 dataset('purchase', ['p_id', 'p_customer', 'amount',
                                      field('total', 'purchase.amount * 2')]),
                 vip({...field('c_name'), description: 'Name.'})],
      metrics: [metric('buyers', 'COUNT(customer.c_id)', 'customer')],
      google: {profiles: [
        profile('qa', {name: 'customer', source: bqTable('customer', 'qa'),
                       fields: [{name: 'c_name', expression: 'customer.c_name'},
                                {name: 'c_tier', expression: '(SELECT 1)'},
                                {name: 'memo', expression: 'customer.vip.'}]},
                onSpanner(PURCHASE), {...PROD('vip'), primary_key: ['c_id']}),
        profile('prod', {...PROD('customer'), primary_key: ['UPPER(c_id)'],
                         fields: [{name: 'c_name', expression: 'purchase.p_id'},
                                  {name: 'c_tier', expression: '`Customer`.c_id'}]},
                PROD('ghost')),
        profile('dev',
                {...PROD('customer'), source: 'not a source', primary_key: ['LOWER(c_id)', 'a.b']},
                {...PROD('purchase'), fields_exclude: ['amount']}),
      ]},
    },
    fired: [
      "entity 'ghost' is not", "entity 'purchase' has no source", "reads entity 'purchase'",
      "case from entity 'customer'", "entity 'customer' key column", 'binds entities in more',
      'other fields of its entity', 'over its own entity', "entity 'customer' has no primary_key",
      "entity 'customer': source 'not a source'", "fields_exclude' of entity 'purchase'",
      "entity 'customer' key columns 'LOWER(c_id)', 'a.b' are not",
      "entity 'vip' inherits field 'memo'", "of that entity's table", 'extended by another entity',
      'concrete leaf entities', 'a concrete leaf entity',
    ],
    commands: ['push', 'skills'],
    differs: [PROFILE_FILE],
  },
  {
    name: "a profile's key shapes",
    model: {
      datasets: [
        {...CUSTOMER, unique_keys: [['c_name'], ['c_tier']]},
        PURCHASE,
      ],
      google: {profiles: [
        profile('wide_pk',
                {...PROD('customer'), primary_key: ['c_id', 'c_name'],
                 unique_keys: [['c_name'], ['c_tier']], fields: CUSTOMER.fields},
                {...PROD('purchase'), fields: PURCHASE.fields}),
        profile('short_uk',
                {...PROD('customer'), unique_keys: [['c_name']], fields: CUSTOMER.fields},
                {...PROD('purchase'), fields: PURCHASE.fields}),
        profile('wide_uk',
                {...PROD('customer'), unique_keys: [['c_name', 'c_tier'], ['c_tier']],
                 fields: CUSTOMER.fields},
                {...PROD('purchase'), fields: PURCHASE.fields}),
      ]},
    },
    fired: [
      "entity 'customer' primary_key states 2 columns where the model file states 1",
      "entity 'customer' states 1 unique key where the model file states 2",
      "entity 'customer' unique_keys entry 1 states 2 columns where the model file states 1",
    ],
    commands: ['push'],
    differs: [PROFILE_FILE],
  },
  {
    name: 'a profile with entities_exclude errors',
    model: {
      datasets: [CUSTOMER, PURCHASE, dataset('shipment', ['s_id', 'fee'])],
      relationships: [
        PLACED_BY,
        {name: 'customer_to_shipment', from: 'customer', to: 'shipment', from_columns: ['c_id'], to_columns: ['s_id']},
      ],
      metrics: [
        metric('customer_count', 'COUNT(*)', 'customer'),
        metric('net', 'SUM(purchase.amount) + SUM(customer.c_id)', 'purchase'),
        metric('multi_net', 'SUM(customer.c_id) + SUM(shipment.fee)', 'purchase'),
      ],
      google: {profiles: [
        {
          ...profile('bad_refs', {...PROD('purchase'), fields: PURCHASE.fields}),
          entities_exclude: ['customer', 'shipment', 'ghost'],
          relationships: [
            {name: 'placed_by', from_columns: ['p_customer'], to_columns: ['c_id']},
            {name: 'customer_to_shipment', from_columns: ['c_id'], to_columns: ['s_id']},
          ],
        },
        {
          ...profile('empty_floor'),
          entities_exclude: ['customer', 'purchase', 'shipment'],
          relationships: [],
          metrics_exclude: '*',
        },
      ]},
    },
    fired: [
      "entity 'ghost' in 'entities_exclude' is not in the logical model",
      "relationship 'placed_by' references excluded entity 'customer'; remove it from 'relationships'",
      "relationship 'customer_to_shipment' references excluded entities 'customer', 'shipment'; remove it from 'relationships'",
      "metric 'customer_count' belongs to excluded entity 'customer'; add 'customer_count' to 'metrics_exclude'",
      "metric 'net' references excluded entity 'customer'; add 'net' to 'metrics_exclude'",
      "metric 'multi_net' references excluded entities 'customer', 'shipment'; add 'multi_net' to 'metrics_exclude'",
      'excludes every concrete leaf entity; at least one concrete leaf entity must remain bound',
    ],
    commands: ['push'],
    differs: [PROFILE_FILE],
  },
  {
    // kcmd has no engine for a third-party table, so skills-generate refuses
    // profile sf, which binds purchase to one.
    name: 'a profile that binds a third-party table',
    model: {google: {profiles: [profile('sf', CUSTOMER, {
      ...PURCHASE, source: 'projects/acme/locations/us/entryGroups/sf/entries/purchase'})]}},
    commands: ['skills'],
    fired: ["binds entity 'purchase' to third-party table"],
  },
  {
    // A Spanner table runs no BigQuery text.
    name: 'skills-generate in a context set',
    model: {datasets: [onSpanner(dataset('customer', ['c_id', field('c_name', 'c', 'BIGQUERY')])),
                       onSpanner(PURCHASE)]},
    commands: ['skills'],
    fired: ["the SPANNER table of entity 'customer'"],
  },
];

test.each(CASES)("$name: a vanilla model's messages differ only in the noun", async c => {
  const printed: string[] = [];
  for (const command of c.commands ?? ['push']) {
    const run = (google: boolean) => {
      const files = filesOf(c.model, google);
      writeScope(process.cwd(), {noModel: true, files});
      return COMMANDS[command](files, c);
    };
    const google = await run(true);
    expect({command, printed: google.length > 0}).toEqual({command, printed: true});
    expect(google.filter(namesDataset)).toEqual([]);
    expect(await run(false)).toEqual(google.map(
        l => (c.differs ?? []).reduce((line, [from, to]) => line.replace(from, to),
                                      inVanillaWords(l))));
    printed.push(...google);
  }
  expect(c.fired.filter(s => !printed.join('\n').includes(s))).toEqual([]);
});
