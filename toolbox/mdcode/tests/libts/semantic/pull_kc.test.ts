// Tests for the semantic-model Knowledge Catalog pull leg
// (pullKnowledgeCatalog in src/libts/semantic/pull_kc.ts).
//
// pullKnowledgeCatalog is the orchestration around the pure reader: enumerate
// the entry group, hydrate each semantic entry's aspect data, and reconstruct
// the IR. The catalog client is stubbed so no network call is made. The entries
// the fake serves are produced by the real emitter with the second-generation
// types, or captured from production for a model an older kcmd pushed with the
// first-generation types, so this exercises the true list -> hydrate -> read
// path end to end: the single-model-per-group invariant, aborting on any fetch
// failure, ignoring foreign entries, the warning about a model an older kcmd
// pushed, and leaving out the file copies it stored. The second-generation
// tests round-trip a whole model through push and pull.

import {afterEach, beforeAll, describe, expect, mock, spyOn, test} from 'bun:test';

import {ApiResult} from '../../../src/libts/gcp/api';
import {CatalogClient, Entry} from '../../../src/libts/gcp/dataplex';
import {generatePropertyGraph} from '../../../src/libts/semantic/bigquery';
import {SemanticModel} from '../../../src/libts/semantic/ir';
import {entryIdOf} from '../../../src/libts/semantic/kc_ids';
import {generateCatalogResources} from '../../../src/libts/semantic/knowledge_catalog';
import {loadModels} from '../../../src/libts/semantic/loader';
import {serializeModelFiles} from '../../../src/libts/semantic/osi_converter';
import {pullKnowledgeCatalog, UnfinishedPushError} from '../../../src/libts/semantic/pull_kc';
import {applyProfile, loadProfileFile} from '../../../src/libts/semantic/resolve_profiles';
import {generateSpannerPropertyGraph} from '../../../src/libts/semantic/spanner';
import {loadSqlEngine} from '../../../src/libts/semantic/sql_parser';

import {withOssie03KcMetadata} from '../ossie03';
import {FIRST_GEN_OPTS, firstGenEntries} from './fixtures/first_gen_entries';

const OPTS = {
  project: 'dest',
  location: 'us',
  entryGroup: 'eg'
};

const SALES: SemanticModel = {
  name: 'sales',
  version: '0.3.0.dev0/google',
  aiContext: {instructions: 'Use for order analysis.'},
  entities: [{
    name: 'orders',
    authoredSource: 'bigquery.googleapis.com/projects/demo/datasets/sales/tables/orders',
    dataSource: 'demo.sales.orders',
    keys: ['o_orderkey'],
    uniqueKeys: [['o_totalprice']],
    aiContext: {instructions: 'One row per order.'},
    fields: [
      {name: 'o_orderkey', sql: 'o_orderkey', type: 'Integer'},
      {
        name: 'o_totalprice',
        sql: 'o_totalprice',
        type: 'Decimal',
        label: 'Total Price',
      },
    ],
  }],
  relationships: [],
  metrics: [{
    name: 'total_revenue',
    sql: 'SUM(orders.o_totalprice)',
    entity: 'orders',
    aiContext: {instructions: 'Sum of order totals.'},
    // Metrics carry a datatype through KC (semantic-metric.dataType is
    // required).
    type: 'Decimal'
  }],
};

// The entries a second-generation push writes for a model.
function entriesFor(model: SemanticModel): Entry[] {
  return generateCatalogResources(model, OPTS).entries;
}

// Sets `version` as the specVersion of the model entry that comes first in
// `entries`, and returns `entries`.
function storeVersion(entries: Entry[], version: string): Entry[] {
  Object.values(entries[0].aspects!)
      .find(a => a.aspectType!.endsWith('/semantic-model'))!.data!
      .specVersion = version;
  return entries;
}

function ok<T>(result?: T): ApiResult<T> {
  return {status: 200, result};
}
function err(status: number, message: string): ApiResult<any> {
  return {status, message};
}

// The longest lookup URL the stub has seen.
let maxUrl = 0;

// Stubs listEntries (yields `listed`) and lookupEntry (serves `served` by name,
// or 404s an unknown name). As Dataplex does, a lookup returns only the aspects
// of the types and paths it asks for, at most 100 of them, and fails when its
// URL passes 16,384 bytes. Past 100 it returns the last 100, so a cut read
// leaves out an entity's own aspects. `lookupFail` forces a failure for one
// entry name. lookupEntryLinks is stubbed only to show that pull never calls it.
function stubClient(listed: Entry[], served: Entry[], lookupFail?: string):
    {list: any; lookup: any; lookupLinks: any} {
  maxUrl = 0;
  const byName = new Map(served.map(e => [e.name, e]));
  const list = spyOn(CatalogClient.prototype, 'listEntries')
                   .mockImplementation(async function*() {
                     for (const e of listed) yield e;
                   } as any);
  const lookup =
      spyOn(CatalogClient.prototype, 'lookupEntry')
          .mockImplementation(async (p, l, name, opts = {}) => {
            const types = opts.aspects ?? [];
            const paths = opts.paths;
            if (name === lookupFail) return err(500, 'boom');
            const e = byName.get(name);
            if (!e) return err(404, 'not found');
            const query = new URLSearchParams([
              ['entry', name],
              ['view', 'CUSTOM'],
              ...types.map(t => ['aspectTypes', t]),
              ...(paths ?? []).map(path => ['paths', path]),
            ]);
            const url = `/v1/projects/${p}/locations/${l}:lookupEntry?${query}`;
            maxUrl = Math.max(maxUrl, url.length);
            if (url.length > 16_384) return err(400, 'URL too long');
            const aspects =
                Object.entries(e.aspects ?? {})
                    .filter(
                        ([key, a]) => types.includes(a.aspectType!) &&
                            (!paths || paths.includes(key.split('@')[1] ?? '')))
                    .slice(-100);
            return ok({...e, aspects: Object.fromEntries(aspects)});
          });
  const lookupLinks = spyOn(CatalogClient.prototype, 'lookupEntryLinks')
                          .mockImplementation(async () => ok([]));
  return {list, lookup, lookupLinks};
}

beforeAll(loadSqlEngine);

afterEach(() => {
  mock.restore();
});

describe('pullKnowledgeCatalog: single-model invariant and robustness', () => {
  test(
      'more than one semantic model in the group is a hard error', async () => {
        const other: SemanticModel = {
          name: 'inventory',
          version: '0.3.0.dev0/google',
          entities: [{
            name: 'items',
            authoredSource:
                'bigquery.googleapis.com/projects/p/datasets/d/tables/items',
            dataSource: 'p.d.items',
            keys: [],
            fields: [],
          }],
          relationships: [],
          metrics: [],
        };
        // Pull refuses the second model before it reads anything, so the
        // version of the first does not stop it.
        const entries =
            [...storeVersion(entriesFor(SALES), '0.4.0'), ...entriesFor(other)];
        const {lookup} = stubClient(entries, entries);

        const cat = new CatalogClient({} as any);
        // An entry group holds exactly one model; two anchors is an unexpected
        // catalog state the pull refuses to guess through, naming both.
        await expect(pullKnowledgeCatalog(cat, OPTS))
            .rejects.toThrow(/holds 2 semantic models.*expected exactly one/i);
        expect(lookup).not.toHaveBeenCalled();
      });

  // A listing of a group that does not exist fails, and pull then gives
  // push's sentence for the missing group. Any other failure keeps its own
  // error.
  const GROUP = 'projects/dest/locations/us/entryGroups/eg';
  const DENIED = `Permission 'dataplex.entries.list' denied on '${GROUP}'`;
  const MISSING = "entry group 'eg' does not exist in location 'us' of " +
      "project 'dest'; run 'kcmd init --semantic-model dest.us.eg' to create " +
      'it, or correct the scope in catalog.yaml.';
  // [the listing's error, the group's status, pull's error]. The errors are
  // Dataplex's. It denies the listing of a missing group in a project where
  // the caller cannot list entries.
  test.each([
    [`Entry Group \`${GROUP}\` does not exist.`, 404, MISSING],
    [DENIED, 404, MISSING],
    [DENIED, 200, `Failed to list entries: ${DENIED}`],
  ])('a listing that fails with %p on a group that answers %d', async (listing, status, message) => {
    spyOn(CatalogClient.prototype, 'listEntries')
        .mockImplementation(async function*() {
          throw new Error(`Failed to list entries: ${listing}`);
        } as any);
    spyOn(CatalogClient.prototype, 'getEntryGroup')
        .mockResolvedValue({status} as any);

    await expect(pullKnowledgeCatalog(new CatalogClient({} as any), OPTS))
        .rejects.toThrow(new Error(message));
  });

  test('a missing group with initFlag --context-set advises kcmd init --context-set',
       async () => {
         spyOn(CatalogClient.prototype, 'listEntries')
             .mockImplementation(async function*() {
               throw new Error(
                   `Failed to list entries: Entry Group \`${GROUP}\` does not exist.`);
             } as any);
         spyOn(CatalogClient.prototype, 'getEntryGroup')
             .mockResolvedValue({status: 404} as any);

         await expect(pullKnowledgeCatalog(
                          new CatalogClient({} as any),
                          {...OPTS, initFlag: '--context-set'}))
             .rejects.toThrow(
                 "entry group 'eg' does not exist in location 'us' of " +
                 "project 'dest'; run 'kcmd init --context-set dest.us.eg' " +
                 'to create it, or correct the scope in catalog.yaml.');
       });

  test('an empty group reconstructs no models (a clean no-op)', async () => {
    stubClient([], []);

    const cat = new CatalogClient({} as any);
    const {models, warnings} = await pullKnowledgeCatalog(cat, OPTS);
    expect(models).toHaveLength(0);
    // Zero anchors is "nothing to pull", surfaced as a soft warning.
    expect(warnings.some(w => /nothing to reconstruct/i.test(w))).toBe(true);
  });

  test(
      'a non-semantic entry in the group is ignored, not fetched', async () => {
        const entries = entriesFor(SALES);
        const foreign: Entry = {
          name: `projects/dest/locations/us/entryGroups/eg/entries/foreign`,
          entryType: 'projects/x/locations/us/entryTypes/some-other-type',
        };
        const {lookup} = stubClient([...entries, foreign], entries);

        const cat = new CatalogClient({} as any);
        const {models} = await pullKnowledgeCatalog(cat, OPTS);
        expect(models).toHaveLength(1);
        // The foreign entry is never hydrated (only the 3 semantic entries are,
        // plus the post-hydration anchor re-check).
        expect(lookup).toHaveBeenCalledTimes(4);
        expect(lookup.mock.calls.some((c: any[]) => c[2] === foreign.name)).toBe(false);
      });

  test('a failed hydration aborts the pull', async () => {
    const entries = entriesFor(SALES);
    const metricEntry =
        entries.find(e => e.entryType.endsWith('/semantic-metric'))!;
    stubClient(entries, entries, metricEntry.name);

    const cat = new CatalogClient({} as any);
    // A failed fetch means part of the model would be silently missing, so the
    // pull aborts rather than reconstruct an incomplete model.
    await expect(pullKnowledgeCatalog(cat, OPTS))
        .rejects.toThrow(
            new RegExp(`failed to fetch entry.*${metricEntry.name}`, 'i'));
  });

  // Pull reads the model entry first, so its version stops the pull before a
  // failed read of another entry does.
  test('a model stored with version 0.4.0 stops the pull before another ' +
           'entry\'s read fails',
       async () => {
         const entries = storeVersion(entriesFor(SALES), '0.4.0');
         const metric =
             entries.find(e => e.entryType.endsWith('/semantic-metric'))!;
         const {lookup} = stubClient(entries, entries);
         const serve = lookup.getMockImplementation()!;
         lookup.mockImplementation((...args: any[]) => args[2] === metric.name ?
             err(503, 'The service is currently unavailable.') :
             serve(...args));

         await expect(pullKnowledgeCatalog(new CatalogClient({} as any), OPTS))
             .rejects.toThrow("the stored version '0.4.0' of model 'sales'");
       });

  // Upgrading kcmd does not make a model stored in a 0.2.0.dev0 version
  // readable, so pull advises only deleting it. A stored 0.4.0 model keeps the
  // advice to upgrade.
  test.each([
    ['0.2.0.dev0', 'If losing that model is acceptable, delete it in ' +
         'Knowledge Catalog and push again.'],
    ['0.2.0.dev0/google', 'If losing that model is acceptable, delete it in ' +
         'Knowledge Catalog and push again.'],
    ['0.4.0', 'Upgrade kcmd to a version that supports it.'],
  ])('a model stored with version %s stops the pull',
     async (version, advice) => {
       const entries = storeVersion(entriesFor(SALES), version);
       stubClient(entries, entries);

       await expect(pullKnowledgeCatalog(new CatalogClient({} as any), OPTS))
           .rejects.toThrow(new Error(
               `the stored version '${version}' of model 'sales' in entry ` +
               "group 'eg' is not supported by this kcmd, so pull wrote " +
               `nothing for it. ${advice}`));
     });

  test(
      'a child whose parentEntry does not resolve is kept (sole-anchor ' +
          'fallback)',
      async () => {
        const entries = entriesFor(SALES);
        // Simulate a project-id normalization mismatch: the metric points at an
        // anchor name that differs from the emitted one. With a single model in
        // the group the reader still attaches it via the sole-anchor fallback.
        const metricEntry =
            entries.find(e => e.entryType.endsWith('/semantic-metric'))!;
        metricEntry.parentEntry = metricEntry.parentEntry!.replace(
            'projects/dest/', 'projects/12345/');
        const {lookup} = stubClient(entries, entries);

        const cat = new CatalogClient({} as any);
        const {models} = await pullKnowledgeCatalog(cat, OPTS);

        expect(models).toHaveLength(1);
        expect(models[0].metrics.map(m => m.name)).toEqual(['total_revenue']);
        // The metric was hydrated despite the parent mismatch (3 unique entries
        // plus the post-hydration anchor re-check).
        expect(lookup).toHaveBeenCalledTimes(4);
        expect(new Set(lookup.mock.calls.map((c: any[]) => c[2])).size).toBe(3);
      });
});

describe('pullKnowledgeCatalog: a model an older kcmd pushed', () => {
  const isCopy = (e: Entry) => e.entryType.endsWith('/semantic-model-file');
  const WARNING =
      `model 'shop' in entry group 'kcmd-v1-prod-test-20261104' was pushed ` +
      `by an older kcmd (first-generation aspects: semantic-model, ` +
      `semantic-entity, semantic-metric). Pull wrote nothing for it; push it ` +
      `again with the current kcmd`;
  const cat = new CatalogClient({} as any);

  test('it is left out with a warning, and no copy is fetched', async () => {
    const listed = firstGenEntries();
    const {lookup, lookupLinks} = stubClient(listed, listed);

    const result = await pullKnowledgeCatalog(cat, FIRST_GEN_OPTS);

    expect(result.models).toEqual([]);
    expect(result.firstGeneration?.map(m => m.name)).toEqual(['shop']);
    expect(result.warnings).toEqual([WARNING]);
    const fetched = lookup.mock.calls.map((c: any[]) => c[2]);
    expect(listed.filter(isCopy).some(e => fetched.includes(e.name)))
        .toBe(false);
    // Pull reads no link.
    expect(lookupLinks).not.toHaveBeenCalled();
  });

  // An older kcmd labels the model entry as writing when it writes that
  // entry, so a push of it that stopped right after leaves this label.
  test('a model entry labeled as being written aborts the pull, naming the ' +
           'model and anchor updateTime',
       async () => {
         const listed = firstGenEntries();
         const anchor = listed.find(
             e => e.entryType.endsWith('/entryTypes/semantic-model'))!;
         anchor.entrySource!.labels!['kcmd-push-state'] = 'writing';
         anchor.updateTime = '2026-12-29T10:00:00Z';
         stubClient(listed, listed);

         let caught: unknown;
         try {
           await pullKnowledgeCatalog(cat, FIRST_GEN_OPTS);
         } catch (err) {
           caught = err;
         }
         expect(caught).toBeInstanceOf(UnfinishedPushError);
         const err = caught as UnfinishedPushError;
         expect(err.message).toBe(
             "the last push of model 'shop' did not finish: its model " +
             "entry's kcmd-push-state label still says writing, so pull " +
             "writes nothing. Retry 'kcmd push' from the workspace that " +
             'started the push, then pull.');
         expect(err.anchorUpdateTime).toBe('2026-12-29T10:00:00Z');
       });
});

describe('pullKnowledgeCatalog: second-generation models', () => {
  const TABLE = (t: string) =>
      `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
  const GRAPH = (g: string) =>
      `bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/${g}`;
  // A model with everything a push stores. Its entities, metrics and
  // relationships are in name order, as a pull returns them, since
  // relationship order reaches the links and the DDL.
  const BOTH = (sql: string) =>
      `{sql: "${sql}", nonportable_dialects: [{dialect: ANSI_SQL, expression: "${sql}"}]}`;
  const SHOP = `version: "0.3.0.dev0/google"
name: shop
description: The shop
ai_context:
  instructions: Use for sales questions.
  synonyms: [store]
  examples: [Top customers?]
  custom: {owner: crm, limit: .inf}
nonportable_extensions: [{vendor_name: DBT, data: {x: 1}}]
deployments:
  - {name: main, target: ${GRAPH('main')}}
  - {name: analytics, target: ${GRAPH('analytics')}, profile: analytical}
entities:
  - name: customers
    extends: [party]
    source: ${TABLE('customers')}
    primary_key: [party_id]
    unique_keys: [[email]]
    description: People who buy
    ai_context:
      synonyms: [buyers]
      examples: [Big spenders?]
      custom: {tier: gold, region: west}
    nonportable_extensions: [{vendor_name: DBT, data: {m: t}}]
    fields:
      - {name: party_id, expression: ${BOTH('cust_id')}}
      - name: email
        expression: ${BOTH('LOWER(email)')}
        dimension: {}
        label: Email
        ai_context:
          instructions: Mask it.
          synonyms: [mail]
          examples: [Gmail users]
          custom: {pii: true}
        nonportable_extensions: [{vendor_name: DBT, data: {t: []}}]
      - name: signup_date
        datatype: Date
        expression: ${BOTH('signup')}
        dimension: {is_time: false}
      - {name: birthday, datatype: Date, expression: ${BOTH('bday')}}
  - {name: employees, source: ${TABLE('employees')}, primary_key: [id],
     fields: [{name: id, expression: ${BOTH('id')}}]}
  - name: orders
    source: ${TABLE('orders')}
    primary_key: [id]
    fields:
      - {name: id, expression: ${BOTH('id')}}
      - name: amount
        datatype: Decimal
        expression:
          nonportable_dialects:
            - {dialect: BIGQUERY, expression: SAFE_CAST(amt AS NUMERIC)}
            - {dialect: SNOWFLAKE, expression: TRY_CAST(amt AS NUMBER)}
            - {dialect: ANSI_SQL, expression: CAST(amt AS DECIMAL)}
      - {name: cust_id, expression: ${BOTH('cust_id')}}
  - name: party
    abstract: true
    fields:
      - {name: party_id, datatype: Integer, ai_context: Never show ids.}
      - {name: name, datatype: String}
  - {name: vips, extends: [customers], source: ${TABLE('vips')},
     primary_key: [party_id]}
relationships:
  - name: customer_orders
    from: orders
    to: customers
    from_columns: [cust_id]
    to_columns: [party_id]
    description: Each order has one customer
    ai_context:
      instructions: Join here.
      synonyms: [placed_by]
      examples: [Who ordered?]
      custom: {weight: 2}
    nonportable_extensions: [{vendor_name: DBT, data: {r: 1}}]
  - {name: order_recipient, from: orders, to: customers,
     from_columns: [cust_id], to_columns: [party_id]}
  - {name: orders_by_staff, from: orders, to: employees}
metrics:
  - {name: avg_amount, expression: ${BOTH('AVG(orders.amount)')}}
  - {name: order_count, entity: orders, expression: ${BOTH('COUNT(*)')}}
  - name: revenue
    datatype: Decimal
    expression:
      nonportable_dialects:
        - {dialect: BIGQUERY, expression: SUM(orders.amount)}
        - {dialect: ANSI_SQL, expression: SUM(orders.amount)}
    ai_context: {synonyms: [sales], examples: [Revenue in May?]}
    nonportable_extensions: [{vendor_name: DBT, data: {k: 2}}]
`;
  const PROFILES = {
    analytical: `name: analytical
entities:
  - name: customers
    source: ${TABLE('customers_a')}
    primary_key: [party_id]
    unique_keys: [[email]]
    fields:
      - {name: party_id, expression: ${BOTH('cust_key')}}
      - {name: email, expression: ${BOTH('mail')}}
      - name: name
        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: full_name}]}
  - {name: orders, source: ${TABLE('orders_a')}, fields_exclude: [amount]}
relationships:
  - {name: customer_orders, from_columns: [cust_id], to_columns: [party_id]}
metrics_exclude: [revenue, order_count, avg_amount]
`,
    ops: `name: ops
entities:
  - name: orders
    source: ${TABLE('orders_ops')}
    primary_key: [id]
    fields:
      - {name: id, expression: ${BOTH('order_id')}}
      - {name: amount, expression: ${BOTH('amt_ops')}}
metrics_exclude: [revenue, avg_amount]
`,
    qa: 'name: qa\nmetrics_exclude: "*"\n',
  };
  // A vanilla model with a different third-party block on every object that
  // takes one, and every construct a vanilla model keeps in GOOGLE blocks.
  const DBT = (n: number) => `{vendor_name: DBT, data: {n: ${n}}}`;
  const ANSI = (sql: string) =>
      `{nonportable_dialects: [{dialect: ANSI_SQL, expression: "${sql}"}]}`;
  const VANILLA = `version: "0.3.0.dev0"
name: store
nonportable_extensions:
  - ${DBT(1)}
  - vendor_name: GOOGLE
    data:
      profiles:
        - name: eu
          entities:
            - name: customers
              source: ${TABLE('customers_eu')}
              primary_key: [id]
              fields: [{name: id, expression: ${BOTH('cust_key')}}]
          relationships:
            - {name: customer_party, from_columns: [id], to_columns: [id]}
          metrics_exclude: "*"
      deployments:
        - {name: main, target: ${GRAPH('main')}}
        - {name: eu, target: ${GRAPH('eu')}, profile: eu}
datasets:
  - name: customers
    source: ${TABLE('customers')}
    primary_key: [id]
    nonportable_extensions: [${DBT(2)}, {vendor_name: GOOGLE, data: {extends: [party]}}]
    fields: [{name: id, expression: ${ANSI('cust_id')}}]
  - name: party
    source: ${TABLE('party')}
    primary_key: [id]
    nonportable_extensions: [${DBT(4)}]
    fields:
      - {name: id, expression: ${ANSI('id')}, nonportable_extensions: [${DBT(5)}]}
relationships:
  - name: customer_party
    from: customers
    to: party
    from_columns: [id]
    to_columns: [id]
    nonportable_extensions:
      - ${DBT(6)}
      - {vendor_name: GOOGLE, data: {description: Each customer is a party}}
metrics:
  - name: customer_count
    expression: ${ANSI('COUNT(*)')}
    nonportable_extensions: [${DBT(7)}, {vendor_name: GOOGLE, data: {entity: customers}}]
`;
  // A model file and its profile files, as a push publishes them.
  function loaded(
      text = SHOP, profiles: Record<string, string> = PROFILES): SemanticModel {
    const model = loadModels(text).models[0];
    const named = Object.entries(profiles);
    if (named.length) {
      model.profiles = named.map(([name, t]) => loadProfileFile(t, name));
    }
    return model;
  }
  // What a push of `model` generates: its entries and links, and the
  // BigQuery and Spanner DDL of the model under each of its bindings.
  function pushed(model: SemanticModel, overviews?: Map<string, any>) {
    const {entries, entryLinks} =
        generateCatalogResources(model, {...OPTS, overviews});
    const bindings =
        [model, ...(model.profiles ?? []).map(p => applyProfile(model, p))];
    const graphs = [generatePropertyGraph, generateSpannerPropertyGraph];
    const ddl = bindings.flatMap(m => graphs.map(g => g(m).ddl));
    return {entries, entryLinks, ddl};
  }
  const KEY = (type: string) => `dataplex-types.global.${type}`;
  const cat = new CatalogClient({} as any);

  // Pulls what a push of `text` and `profiles` stores, from entries listed in
  // reverse so pull's order cannot come from the catalog's, writes the pulled
  // model as files and pushes them again, which must give what the first push
  // gave. Returns the first push's entries and the pull.
  async function roundTrip(
      text: string, profiles: Record<string, string>,
      overviews?: Map<string, any>) {
    const first = pushed(loaded(text, profiles), overviews);
    stubClient([...first.entries].reverse(), first.entries);
    const pulled = await pullKnowledgeCatalog(cat, OPTS);
    // `<model>.profile.<name>.yaml` holds the profile <name>.
    const [file, ...profileFiles] = serializeModelFiles(pulled.models[0]).files;
    const again = loaded(
        file.content,
        Object.fromEntries(
            profileFiles.map(f => [f.fileName.split('.')[2], f.content])));
    expect(pushed(again, pulled.overviews)).toEqual(first);
    return {entries: first.entries, pulled};
  }

  test(
      'a Google model pulls back as pushed, with its sidecars, and pushed ' +
          'again gives what its push gave',
      async () => {
        const overviews = new Map([
          ['shop', {content: '# Shop', contentType: 'MARKDOWN'}],
          ['shop/entities/orders', {links: [{url: 'https://wiki/orders'}]}],
        ]);
        const {entries, pulled} = await roundTrip(SHOP, PROFILES, overviews);

        // Push leaves out a member it cannot store.
        // Each profile's metrics_exclude comes back as '*' or a sorted list,
        // and each metric's entity as declared.
        const expected = loaded();
        delete expected.aiContext!.additionalProperties!.limit;
        expected.profiles![0].metricsExclude = '*';
        expected.profiles![1].metricsExclude = ['avg_amount', 'revenue'];
        for (const m of expected.metrics) m.authoredEntity = m.entity;
        expect(pulled).toEqual({
          models: [expected],
          warnings: [],
          overviews,
          // The listing of the model's entries, which the sync state records.
          listed: [...entries].reverse(),
        });
        expect(Object.keys(
                   pulled.models[0].entities[0].aiContext!.additionalProperties!))
            .toEqual(['region', 'tier']);

        // With no metric entry, no profile excludes a metric. Guidelines that
        // Knowledge Catalog wrote are left out. is_time alone marks a
        // dimension.
        mock.restore();
        const noMetrics = entries.filter(e => !e.name.includes('/metrics/'));
        noMetrics[0].aspects![KEY('guidelines')].data!.userManaged = false;
        const {fields} = noMetrics[1].aspects![KEY('schema')].data!;
        delete fields.find((f: any) => f.name === 'signup_date').semantic;
        stubClient(noMetrics, noMetrics);
        const {models: [withoutMetrics]} = await pullKnowledgeCatalog(cat, OPTS);
        expect(withoutMetrics.profiles!.map(p => p.metricsExclude)).toEqual([
          undefined, undefined, undefined
        ]);
        expect(withoutMetrics.aiContext)
            .toEqual({synonyms: ['store'], examples: ['Top customers?']});
        expect(withoutMetrics.entities[0].fields[2].dimension).toEqual({
          isTime: false
        });

        // A model entry with no specVersion is first-generation, and is not
        // rebuilt.
        delete noMetrics[0].aspects![KEY('semantic-model')].data!.specVersion;
        const firstGen = await pullKnowledgeCatalog(cat, OPTS);
        expect(firstGen.models).toEqual([]);
        expect(firstGen.firstGeneration?.map(m => m.name)).toEqual(['shop']);
      });

  test('a vanilla model pulled and pushed again gives what its push gave',
       () => roundTrip(VANILLA, {}));

  // A 0.3.0 model stores each third-party block's data as JSON text, which
  // pull reads back into the mapping, on the model, an entity, a field, a
  // relationship and a metric.
  const V03 = `version: "0.3.0.dev0/google"
name: store
nonportable_extensions:
  - {vendor_name: DBT, data: {owner: crm, tags: [a, {b: 1}], n: null}}
  - {vendor_name: DBT, data: {z: 1.5}}
entities:
  - name: customers
    source: ${TABLE('customers')}
    primary_key: [id]
    nonportable_extensions: [{vendor_name: DBT, data: {grain: customer}}]
    fields:
      - name: id
        nonportable_extensions: [{vendor_name: HEX, data: {k: [1, 2]}}]
  - name: orders
    source: ${TABLE('orders')}
    primary_key: [id]
    fields:
      - name: id
      - name: customer_id
relationships:
  - name: placed_by
    from: orders
    to: customers
    from_columns: [customer_id]
    to_columns: [id]
    nonportable_extensions: [{vendor_name: DBT, data: {cardinality: many_to_one}}]
metrics:
  - name: order_count
    expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "COUNT(orders.id)"}]}
    nonportable_extensions: [{vendor_name: DBT, data: {format: "0,0", n: 2}}]
`;
  test('a 0.3.0 model\'s blocks pull back as mappings in order at every ' +
           'level and pushed again give what their push gave, and a record ' +
           'that is not JSON text of an object stops the pull',
       async () => {
         const {entries, pulled} = await roundTrip(V03, {});
         const [model] = loadModels(V03).models;
         const blocks = (m: SemanticModel) => [
           m.customExtensions, m.entities[0].customExtensions,
           m.entities[0].fields[0].customExtensions,
           m.relationships[0].customExtensions, m.metrics[0].customExtensions,
         ];
         expect(blocks(pulled.models[0])).toEqual(blocks(model));
         expect(blocks(pulled.models[0])).toEqual([
           [{vendorName: 'DBT', data: {owner: 'crm', tags: ['a', {b: 1}], n: null}},
            {vendorName: 'DBT', data: {z: 1.5}}],
           [{vendorName: 'DBT', data: {grain: 'customer'}}],
           [{vendorName: 'HEX', data: {k: [1, 2]}}],
           [{vendorName: 'DBT', data: {cardinality: 'many_to_one'}}],
           [{vendorName: 'DBT', data: {format: '0,0', n: 2}}],
         ]);
         expect(pulled.warnings).toEqual([]);

         mock.restore();
         entries[0].aspects![KEY('semantic-extensions')]
             .data!.customExtensions[1].data = 'not json';
         stubClient(entries, entries);
         await expect(pullKnowledgeCatalog(cat, OPTS)).rejects.toThrow(new Error(
             "model 'store': the stored data of its 'DBT' extension block at entry 2 " +
             "of 'nonportable_extensions' is not JSON text of an object; fix or remove " +
             'the block in Knowledge Catalog'));

         // A record pull cannot write on a relationship stops the pull too.
         mock.restore();
         entries[0].aspects![KEY('semantic-extensions')]
             .data!.customExtensions[1].data = '{"z": 1.5}';
         const relationship =
             entries.find(e => e.name.endsWith('/store/relationships/placed_by'))!;
         relationship.aspects![KEY('semantic-extensions')]
             .data!.customExtensions[0].data = '{"n": 12345678901234567890}';
         stubClient(entries, entries);
         await expect(pullKnowledgeCatalog(cat, OPTS)).rejects.toThrow(new Error(
             "relationship 'placed_by': the stored data of its 'DBT' extension block " +
             "holds the number 12345678901234567890 at 'n', which pull writes as " +
             '12345678901234567000; fix or remove the block in Knowledge Catalog'));
       });

  test('with KCMD_OSSIE_0_3_KC_METADATA on, Google and vanilla 0.3.0 models round-trip entity metrics, sidecars, sql + dialects, field-name keys/joins, self-relationships, cardinality, display_name and extended_metadata',
       () => withOssie03KcMetadata('1', async () => {
         const both = (s: string, e: string) => `{sql: ${s}, nonportable_dialects: [{dialect: ANSI_SQL, expression: ${e}}]}`;
         const body = (key: 'entities'|'datasets') => `${key}:
  - name: customers
    source: ${TABLE('customers')}
    primary_key: [customer_id]
    fields:
      - {name: customer_id, display_name: Customer ID, expression: ${both('c_id', 'c_id')}}
      - {name: latest_order_id, extended_metadata: {hidden: false, group_labels: []}, expression: ${both('c_latest_oid', 'c_latest_oid')}}
  - name: orders
    source: ${TABLE('orders')}
    primary_key: [order_id]
    fields:
      - {name: order_id, expression: ${both('o_id', 'o_id')}}
      - {name: buyer_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: o_cust_id}]}}
      - {name: parent_id, expression: ${both('o_parent_id', 'o_parent_id')}}
      - {name: amount, display_name: Sales Amount, extended_metadata: {default_aggregation: sum, default_time_granularity: month, group_labels: [Revenue, ""], hidden: true}, expression: {sql: o_amount, nonportable_dialects: [{dialect: BIGQUERY, expression: o_amt_bq}, {dialect: ANSI_SQL, expression: o_amount}]}}
    metrics:
      - {name: total_amount, datatype: Decimal, display_name: Total Amount, extended_metadata: {desired_direction: higher_is_better, group_labels: [Revenue], hidden: false}, expression: {sql: "SUM(amount)", nonportable_dialects: [{dialect: BIGQUERY, expression: "SUM(orders.amount)"}]}}
relationships:
  - {name: customer_latest_order, from: customers, to: orders, from_columns: [latest_order_id], to_columns: [order_id], cardinality: OneToOne}
  - {name: customer_orders, from: customers, to: orders, from_columns: [customer_id], to_columns: [buyer_id], cardinality: OneToMany}
  - {name: orders_to_customer, from: orders, to: customers, from_columns: [buyer_id], to_columns: [customer_id], cardinality: ManyToOne}
  - {name: parent_order, from: orders, to: orders, from_columns: [parent_id], to_columns: [order_id]}
metrics:
  - {name: order_count, display_name: Order Count, extended_metadata: {desired_direction: neutral, group_labels: []}, expression: {sql: "COUNT(orders.order_id)", nonportable_dialects: [{dialect: BIGQUERY, expression: "COUNT(orders.order_id)"}]}}
`;
         const prodAmt = `{sql: p_amount, nonportable_dialects: [{dialect: BIGQUERY, expression: p_amt_bq}, {dialect: ANSI_SQL, expression: p_amount}]}`;
         const prodCust = `{name: customers, source: ${TABLE('customers_prod')}, fields: [{name: customer_id, expression: ${both('pc_id', 'pc_id')}}, {name: latest_order_id, expression: ${both('pc_oid', 'pc_oid')}}]}`;
         const prodFields = `[{name: order_id, expression: ${both('p_id', 'p_id')}}, {name: buyer_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: p_cust_id}]}}, {name: parent_id, expression: ${both('p_parent_id', 'p_parent_id')}}, {name: amount, expression: ${prodAmt}}]`;
         const V03_PROD = `name: prod\nentities:\n  - ${prodCust}\n  - {name: orders, source: ${TABLE('orders_prod')}, primary_key: [order_id], fields: ${prodFields}}\nrelationships:\n  - {name: orders_to_customer, from_columns: [buyer_id], to_columns: [customer_id]}\nmetrics_exclude: [orders.total_amount]\n`;
         const gOv = new Map([['retail/entities/orders/metrics/total_amount', {content: 'Total order revenue.\n'}]]);
         const g = await roundTrip(`version: "0.3.0.dev0/google"\nname: retail\n${body('entities')}`, {prod: V03_PROD}, gOv);
         expect([g.pulled.warnings, g.pulled.overviews]).toEqual([[], gOv]);
         expect(g.pulled.models[0].entities[1].metrics?.map(m => m.name)).toEqual(['total_amount']);
         expect(g.pulled.models[0].profiles?.[0].metricsExclude).toEqual(['orders.total_amount']);
         expect(g.pulled.models[0].relationships.map(r => [r.name, r.cardinality])).toEqual([
           ['customer_latest_order', 'OneToOne'],
           ['customer_orders', 'OneToMany'],
           ['orders_to_customer', 'ManyToOne'],
           ['parent_order', undefined],
         ]);
         expect(g.pulled.models[0].entities[1].fields[3].displayName).toBe('Sales Amount');
         expect(g.pulled.models[0].entities[1].fields[3].extendedMetadata).toEqual({
           defaultAggregation: 'sum', defaultTimeGranularity: 'month',
           groupLabels: ['Revenue', ''], hidden: true,
         });
         expect(g.pulled.models[0].entities[1].metrics![0].displayName).toBe('Total Amount');
         expect(g.pulled.models[0].entities[1].metrics![0].extendedMetadata).toEqual({
           desiredDirection: 'higher_is_better', groupLabels: ['Revenue'], hidden: false,
         });
         expect(g.pulled.models[0].metrics[0].displayName).toBe('Order Count');
         expect(g.pulled.models[0].metrics[0].extendedMetadata).toEqual({
           desiredDirection: 'neutral', groupLabels: [],
         });

         const vOv = new Map([['retail_v/entities/orders/metrics/total_amount', {content: 'Vanilla metric.\n'}]]);
         const V03_VANILLA = `version: "0.3.0.dev0"\nname: retail_v\nnonportable_extensions:\n  - vendor_name: GOOGLE\n    data:\n      profiles:\n        - name: prod\n          entities: [${prodCust}, {name: orders, source: ${TABLE('orders_prod')}, fields: ${prodFields}}]\n          relationships: [{name: orders_to_customer, from_columns: [buyer_id], to_columns: [customer_id]}]\n          metrics_exclude: [orders.total_amount]\n${body('datasets')}`;
         mock.restore();
         const v = await roundTrip(V03_VANILLA, {}, vOv);
         expect([v.pulled.warnings, v.pulled.overviews]).toEqual([[], vOv]);
       }));

  test('a third-party table\'s entry name pulls back exactly as written, and ' +
           'pushed again gives what its push gave',
       async () => {
         const entry = (t: string) =>
             `projects/p/locations/us/entryGroups/sf/entries/acme.public.${t}`;
         const {entries} = await roundTrip(
             SHOP.replace(TABLE('orders'), entry('orders')),
             {ops: PROFILES.ops.replace(TABLE('orders_ops'), entry('orders_ops'))});
         const stored = entries.find(e => e.name.endsWith('/shop/entities/orders'))!
                            .aspects![KEY('semantic-entity')].data!;
         expect([stored.source, stored.profiles[0].source]).toEqual([
           {resource: entry('orders')}, {resource: entry('orders_ops')},
         ]);
       });

  test('each entry is read with the aspects of its type, and no link is read',
       async () => {
         const opts = {...OPTS, systemTypeProject: 'types'};
         const {entries} = generateCatalogResources(loaded(), opts);
         // The aspect types read for the model, an entity, a metric and a
         // relationship, each named by its id in the type project. Pull always
         // requests semantic-extended-metadata on entity and metric, refuses
         // stored cardinality and semantic-extended-metadata when
         // KCMD_OSSIE_0_3_KC_METADATA is off, and rejects invalid
         // semantic-extended-metadata when on.
         const prefix = 'projects/types/locations/global/aspectTypes/';
         const OBJECT = ['guidelines', 'semantic-extensions', 'overview'];
         const expectedAspects = [
           ['semantic-model', ...OBJECT],
           ['semantic-entity', 'schema', 'sql-expressions', ...OBJECT, 'semantic-extended-metadata'],
           ['semantic-metric', 'sql-expressions', ...OBJECT, 'semantic-extended-metadata'],
           ['semantic-relationship', ...OBJECT],
         ];
         const ids = [
           'shop', 'shop/entities/orders', 'shop/metrics/revenue',
           'shop/relationships/customer_orders',
         ];
         for (const flag of [undefined, '0', '1'] as const) {
           mock.restore();
           const {lookup, lookupLinks} = stubClient(entries, entries);
           await withOssie03KcMetadata(flag, () => pullKnowledgeCatalog(cat, OPTS));
           const read = new Map<string, string[]>();
           for (const c of lookup.mock.calls) {
             const id = entryIdOf(c[2]);
             if (!read.has(id)) read.set(id, c[3]?.aspects ?? []);
           }
           expect(ids.map(id => read.get(id)?.map(t => t.replace(prefix, '')))).toEqual(expectedAspects);
           const recheck = lookup.mock.calls.at(-1)!;
           expect([
             entryIdOf(recheck[2]),
             recheck[3]?.aspects?.map((t: string) => t.replace(prefix, '')),
           ]).toEqual(['shop', ['semantic-model']]);
           expect(lookupLinks).not.toHaveBeenCalled();
         }

         mock.restore();
         const withCard = structuredClone(entries);
         withCard.find(e => entryIdOf(e.name) === 'shop/relationships/customer_orders')!
             .aspects!['types.global.semantic-relationship'].data!.cardinality = 'ONE_TO_MANY';
         stubClient(withCard, withCard);
         await expect(withOssie03KcMetadata(undefined, () => pullKnowledgeCatalog(cat, OPTS)))
             .rejects.toThrow("relationship 'customer_orders': stored 'cardinality' (ONE_TO_MANY) is not supported by this kcmd yet");

         const metaBase = generateCatalogResources(loaded(`version: "0.3.0.dev0/google"
name: m
entities:
  - name: orders
    source: ${TABLE('orders')}
    primary_key: [id]
    fields: [{name: id, expression: {sql: o_id}}]
    metrics: [{name: em, expression: {sql: "COUNT(id)"}}]
metrics:
  - {name: mm, expression: {sql: "COUNT(orders.id)"}}
`, {}), opts).entries;
         const extType = `${prefix}semantic-extended-metadata`;
         for (const [entryId, key, expected] of [
           ['m/entities/orders', 'types.global.semantic-extended-metadata@Schema.id', "field 'orders.id'"],
           ['m/entities/orders/metrics/em', 'types.global.semantic-extended-metadata', "metric 'orders.em'"],
           ['m/metrics/mm', 'types.global.semantic-extended-metadata', "metric 'mm'"],
         ] as const) {
           mock.restore();
           const stored = structuredClone(metaBase);
           stored.find(e => entryIdOf(e.name) === entryId)!.aspects![key] = {aspectType: extType, data: {displayName: 'X'}};
           stubClient(stored, stored);
           await expect(withOssie03KcMetadata(undefined, () => pullKnowledgeCatalog(cat, OPTS)))
               .rejects.toThrow(`${expected}: stored 'semantic-extended-metadata' is not supported by this kcmd yet`);
         }

         mock.restore();
         const invalid = structuredClone(metaBase);
         invalid.find(e => entryIdOf(e.name) === 'm/entities/orders')!
             .aspects!['types.global.semantic-extended-metadata@Schema.id'] = {
               aspectType: extType,
               data: {extendedMetadata: {extra: 1}},
             };
         stubClient(invalid, invalid);
         await expect(withOssie03KcMetadata('1', () => pullKnowledgeCatalog(cat, OPTS)))
             .rejects.toThrow("field 'orders.id': its stored 'extendedMetadata' has unsupported property 'extra'; fix or remove the aspect in Knowledge Catalog");
       });

  test(
      'an entity with more than 100 aspects, and more than 100 of one type, ' +
          'is read whole, one read at a time',
      async () => {
        // The entity and f0 to f159 carry instructions. Fields f0 to f39 also
        // carry an example and a third-party block, so the entry holds 161
        // guidelines aspects and 40 of each other type. The 300-character
        // names of f100 to f150 make a read by path reach the URL limit
        // before 99 paths, and f98's length makes that read exactly 16,384
        // bytes. Those 300-character field names exceed kcmd's 128-character
        // 0.3.0 loader limit (names.ts:66) and simulate catalog-stored schema
        // fields from an external writer so pathBatches exercises the
        // 16,384-byte URL split.
        const model: SemanticModel = {
          name: 'wide',
          version: '0.3.0.dev0/google',
          entities: [{
            name: 'events',
            dataSource: '',
            keys: [],
            aiContext: {instructions: 'One row per event.'},
            fields: Array.from({length: 160}, (_, i) => i < 40 ? {
              name: `f${i}`,
              aiContext: {instructions: 'Say it.', examples: ['An example']},
              customExtensions: [{vendorName: 'DBT', data: {}}],
            } : {
              name: i === 98 ? 'f98'.padEnd(14, 'x') :
                  i < 100 || i > 150 ? `f${i}` : `f${i}`.padEnd(300, 'x'),
              aiContext: {instructions: 'Say it.'},
            }),
          }],
          relationships: [],
          metrics: [],
        };
        const {entries} = generateCatalogResources(model, OPTS);
        const {lookup} = stubClient(entries, entries);
        // The per-type reads run one at a time.
        const serve = lookup.getMockImplementation();
        let inFlight = 0, peak = 0;
        lookup.mockImplementation(async (...args: any[]) => {
          const one = args[3]?.aspects?.length === 1;
          if (one) peak = Math.max(peak, ++inFlight);
          const res = await serve(...args);
          if (one) inFlight--;
          return res;
        });
        expect((await pullKnowledgeCatalog(cat, OPTS)).models).toEqual([model]);
        expect(peak).toBe(1);
        expect(maxUrl).toBe(16_384);
      });

  // The entity's 100 guidelines aspects make pull read it by type, and then
  // read its guidelines by path.
  test.each([
    ['by type', (read: any) => read.aspects?.length === 1 && !read.paths],
    ['by path', (read: any) => !!read.paths],
  ])('a failed read %s of an entity with 100 aspects of one type aborts the pull',
     async (_, fails) => {
       const model: SemanticModel = {
         name: 'wide',
         version: '0.3.0.dev0/google',
         entities: [{
           name: 'events',
           dataSource: '',
           keys: [],
           fields: Array.from(
               {length: 100},
               (_, i) =>
                   ({name: `f${i}`, aiContext: {instructions: 'Say it.'}})),
         }],
         relationships: [],
         metrics: [],
       };
       const {entries} = generateCatalogResources(model, OPTS);
       const {lookup} = stubClient(entries, entries);
       const serve = lookup.getMockImplementation();
       lookup.mockImplementation(
           async (...args: any[]) =>
               fails(args[3]) ? err(500, 'boom') : serve(...args));
       const entity =
           entries.find(e => e.entryType.endsWith('/semantic-entity'))!;

       await expect(pullKnowledgeCatalog(cat, OPTS))
           .rejects.toThrow(new Error(`failed to fetch entry '${
               entity.name}' (status 500); pull aborted`));
     });

  test('b/601806965: aborts when the model anchor changes before or during child hydration', async () => {
    const withTime = (entries: Entry[], time?: string) =>
        entries.map(e => time ? {...e, updateTime: time} : {...e});
    const anchorName = entriesFor(SALES)[0].name;

    // 1. Listing updateTime differs from initial anchor read -> aborts before hydrating children.
    {
      const listed = withTime(entriesFor(SALES), 't1');
      const served = withTime(entriesFor(SALES), 't2');
      const {lookup} = stubClient(listed, served);
      await expect(pullKnowledgeCatalog(cat, OPTS))
          .rejects.toThrow("model 'sales' changed in Knowledge Catalog while it was being read; retry to read a consistent snapshot");
      expect(lookup.mock.calls.map((c: any[]) => c[2])).toEqual([anchorName]);
    }

    // 2. Post-hydration anchor re-check covers writing, version change, rename, updateTime drift, and fetch failure.
    const postCases: Array<{
      label: string;
      initialTime?: string;
      after: (a: Entry) => ApiResult<Entry>;
      wantError: string | RegExp;
      unfinishedTime?: string;
      corruptChild?: boolean;
    }> = [
      {
        label: 'anchor becomes writing mid-pull',
        initialTime: 't1',
        corruptChild: true,
        after: a => ok({
          ...a,
          updateTime: 't2',
          entrySource: {...a.entrySource, labels: {'kcmd-push-state': 'writing'}},
        }),
        wantError: /last push of model 'sales' did not finish.*kcmd-push-state label still says writing/,
        unfinishedTime: 't2',
      },
      {
        label: 'anchor upgraded to unsupported specVersion mid-pull',
        initialTime: 't1',
        after: a => ok(storeVersion([structuredClone(a)], '0.4.0')[0]),
        wantError: "the stored version '0.4.0' of model 'sales' in entry group 'eg' is not supported by this kcmd",
      },
      {
        label: 'anchor displayName changed mid-pull',
        initialTime: 't1',
        after: a => ok({...a, entrySource: {...a.entrySource, displayName: 'other'}}),
        wantError: "model 'sales' changed in Knowledge Catalog while it was being read; retry to read a consistent snapshot",
      },
      {
        label: 'anchor description changed mid-pull without updateTime',
        initialTime: undefined,
        after: a => ok({...a, entrySource: {...a.entrySource, description: 'changed'}}),
        wantError: "model 'sales' changed in Knowledge Catalog while it was being read; retry to read a consistent snapshot",
      },
      {
        label: 'anchor semantic-model aspect changed mid-pull without updateTime',
        initialTime: undefined,
        after: a => ok(storeVersion([structuredClone(a)], '0.3.0.dev0')[0]),
        wantError: "model 'sales' changed in Knowledge Catalog while it was being read; retry to read a consistent snapshot",
      },
      {
        label: 'anchor updateTime advanced mid-pull',
        initialTime: 't1',
        after: a => ok({...a, updateTime: 't2'}),
        wantError: "model 'sales' changed in Knowledge Catalog while it was being read; retry to read a consistent snapshot",
      },
      {
        label: 'anchor updateTime appeared where initial read had none',
        initialTime: undefined,
        after: a => ok({...a, updateTime: 't2'}),
        wantError: "model 'sales' changed in Knowledge Catalog while it was being read; retry to read a consistent snapshot",
      },
      {
        label: 'anchor updateTime disappeared on re-read',
        initialTime: 't1',
        after: a => {
          const copy = {...a};
          delete copy.updateTime;
          return ok(copy);
        },
        wantError: "model 'sales' changed in Knowledge Catalog while it was being read; retry to read a consistent snapshot",
      },
      {
        label: 'anchor deleted mid-pull (404 on re-read)',
        initialTime: 't1',
        after: () => err(404, 'not found'),
        wantError: `failed to fetch entry '${anchorName}' (status 404); pull aborted`,
      },
    ];
    for (const c of postCases) {
      mock.restore();
      const entries = withTime(entriesFor(SALES), c.initialTime);
      if (c.corruptChild) {
        const entity = entries.find(e => e.entryType.endsWith('/semantic-entity'))!;
        entity.aspects!['dataplex-types.global.semantic-extensions@Schema.ghost'] = {
          aspectType: 'projects/dataplex-types/locations/global/aspectTypes/semantic-extensions',
          data: {customExtensions: [{vendorName: 'DBT', data: '{}'}]},
        };
      }
      const {lookup} = stubClient(entries, entries);
      const serve = lookup.getMockImplementation()!;
      let anchorCalls = 0;
      lookup.mockImplementation(async (...args: any[]) => {
        if (args[2] === anchorName && ++anchorCalls === 2) {
          return c.after(structuredClone(entries[0]));
        }
        return serve(...args);
      });
      let caught: unknown;
      try {
        await pullKnowledgeCatalog(cat, OPTS);
      } catch (e) {
        caught = e;
      }
      expect(caught, c.label).toBeInstanceOf(Error);
      if (c.unfinishedTime) {
        expect(caught, c.label).toBeInstanceOf(UnfinishedPushError);
        expect((caught as UnfinishedPushError).anchorUpdateTime).toBe(c.unfinishedTime);
      }
      expect((caught as Error).message, c.label).toMatch(c.wantError);
    }

    // 3. Child updateTime drift between listing and hydration aborts even when anchor updateTime matches across listing, initial read, and re-read.
    mock.restore();
    {
      const listed = withTime(entriesFor(SALES), 't2');
      const entityIdx = listed.findIndex(e => e.entryType.endsWith('/semantic-entity'));
      listed[entityIdx] = {...listed[entityIdx], updateTime: 't1'};
      const full = withTime(entriesFor(SALES), 't2');
      stubClient(listed, full);
      await expect(pullKnowledgeCatalog(cat, OPTS)).rejects.toThrow(
          "model 'sales' changed in Knowledge Catalog while it was being read; retry to read a consistent snapshot");
    }

    // 4. Matching updateTime across listing, initial read, and re-read succeeds; anchor-only model skips re-check.
    mock.restore();
    {
      const stable = withTime(entriesFor(SALES), 't1');
      stubClient(stable, stable);
      expect((await pullKnowledgeCatalog(cat, OPTS)).models.map(m => m.name)).toEqual(['sales']);
    }
    mock.restore();
    {
      const onlyAnchor = [withTime(entriesFor(SALES), 't1')[0]];
      const {lookup} = stubClient(onlyAnchor, onlyAnchor);
      expect((await pullKnowledgeCatalog(cat, OPTS)).models.map(m => m.name)).toEqual(['sales']);
      expect(lookup).toHaveBeenCalledTimes(1);
    }
  });
});
