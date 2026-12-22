// Tests for `kcmd profiles` (src/tool/commands.ts, profiles()). The command
// is read-only -- it applies and prunes each profile the way push does but
// deploys nothing, and its one network call, the Cloud SQL lookup, is stubbed
// -- so it runs in a temp working directory with a pinned context, mirroring
// init_semantic_model.test.ts.

import {afterEach, beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {BigQueryClient} from '../../src/libts/gcp/bigquery';
import {CatalogClient} from '../../src/libts/gcp/dataplex';
import {ApiContext} from '../../src/libts/gcp/context';
import * as bigQueryDeploy from '../../src/libts/semantic/deploy_bigquery';
import {createSemanticRuntimes} from '../../src/libts/semantic/runtime/runtime';
import * as sqlParser from '../../src/libts/semantic/sql_parser';
import {profiles, push} from '../../src/tool/commands';
import {entryDenied} from '../libts/gcp/location_responses';
import {passCatalogPreflight, passGraphChecks, passSourceCheck, stubCloudSqlEntry} from '../libts/mocks';
import {pinOssie03, withOssie03} from '../libts/ossie03';

pinOssie03('1');

const ansi = (expression: string) =>
    `{ nonportable_dialects: [{ dialect: ANSI_SQL, expression: ${expression} }] }`;

const CTX = new ApiContext('test-project', 'us', 'test-token');

const LOGICAL = `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Customer
    primary_key: [key]
    fields:
      - { name: key, label: Customer ID }
      - { name: lifetimeValue }
      - { name: availableCredit }
  - name: Order
    primary_key: [key]
    fields:
      - { name: key }
metrics:
  - name: order_count
    expression: ${ansi('COUNT(Order.key)')}
  - name: avg_lifetime_value
    expression: ${ansi('AVG(Customer.lifetimeValue)')}
`;

const ANALYTICAL_GRAPH =
    'bigquery.googleapis.com/projects/acme-analytics/datasets/sales/propertyGraphs/commerce';
const OPERATIONAL_GRAPH =
    'spanner.googleapis.com/projects/acme-ops/instances/prod/databases/commerce/graphs/commerce';

// LOGICAL with a graph deployment for each of the profiles below.
const DEPLOYED = LOGICAL.replace('name: commerce\n', `name: commerce
deployments:
  - { name: analytical, target: ${ANALYTICAL_GRAPH}, profile: analytical }
  - { name: operational, target: ${OPERATIONAL_GRAPH}, profile: operational }
`);

// The profiles DEPLOYED deploys. A deployed profile excludes each field it
// does not bind, and a Spanner one every metric, since Spanner has no measures.
const ANALYTICAL = `name: analytical
entities:
  - name: Customer
    source: bigquery.googleapis.com/projects/acme-analytics/datasets/sales/tables/customer
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansi('c_custkey')} }
      - { name: lifetimeValue, expression: ${ansi('c_ltv')} }
    fields_exclude: [availableCredit]
  - name: Order
    source: bigquery.googleapis.com/projects/acme-analytics/datasets/sales/tables/orders
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansi('o_orderkey')} }
`;

const OPERATIONAL = `name: operational
entities:
  - name: Customer
    source: spanner.googleapis.com/projects/acme-ops/instances/prod/databases/commerce/tables/Customer
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansi('CustomerId')} }
      - { name: availableCredit, expression: ${ansi('AvailableCredit')} }
    fields_exclude: [lifetimeValue]
  - name: Order
    source: spanner.googleapis.com/projects/acme-ops/instances/prod/databases/commerce/tables/Orders
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansi('OrderId')} }
metrics_exclude: "*"
`;

let dir = '';
let cwd = '';
let logs: string[] = [];
// The lines printed to stderr, which are in `logs` too.
let errs: string[] = [];

function catalogYaml(): string {
  return `scope: semantic-model.test-project.us.commerce_eg\n`;
}

function writeWorkspace(): void {
  fs.writeFileSync(path.join(dir, 'catalog.yaml'), catalogYaml());
  const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
  fs.mkdirSync(eg, {recursive: true});
  fs.writeFileSync(path.join(eg, 'commerce.yaml'), DEPLOYED);
  fs.writeFileSync(path.join(eg, 'commerce.profile.analytical.yaml'), ANALYTICAL);
  fs.writeFileSync(path.join(eg, 'commerce.profile.operational.yaml'), OPERATIONAL);
}

// A model whose bindings are inline: it declares no profile documents, so
// `profileDocuments` is empty and 'default' is the only binding there is.
function writeInlineOnlyWorkspace(): void {
  fs.writeFileSync(path.join(dir, 'catalog.yaml'), catalogYaml());
  const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
  fs.mkdirSync(eg, {recursive: true});
  fs.writeFileSync(path.join(eg, 'commerce.yaml'), LOGICAL);
}

beforeEach(() => {
  cwd = process.cwd();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-profiles-'));
  process.chdir(dir);
  logs = [];
  errs = [];
  // No test may reach the network.
  spyOn(globalThis, 'fetch').mockImplementation((() => {
    throw new Error('a test made a network call');
  }) as any);
  passCatalogPreflight();
  passGraphChecks();
  passSourceCheck();
  spyOn(ApiContext, 'default').mockReturnValue(CTX);
  spyOn(console, 'log').mockImplementation((...a: any[]) => {
    logs.push(a.join(' '));
  });
  spyOn(console, 'error').mockImplementation((...a: any[]) => {
    logs.push(a.join(' '));
    errs.push(a.join(' '));
  });
  spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  process.chdir(cwd);
  if (dir) fs.rmSync(dir, {recursive: true, force: true});
  dir = '';
  mock.restore();
});


// A profile file is applied to the model file loaded on its own, so the model
// file must load by itself. The YAML merge loaded the merged text instead.
describe('kcmd profiles applies a profile file to the loaded model file', () => {
  function writeModel(model: string, profile: string): void {
    fs.writeFileSync(path.join(dir, 'catalog.yaml'), catalogYaml());
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.mkdirSync(eg, {recursive: true});
    fs.writeFileSync(path.join(eg, 'commerce.yaml'), model);
    fs.writeFileSync(path.join(eg, 'commerce.profile.prod.yaml'), profile);
  }
  const BQ = (t: string) => `bigquery.googleapis.com/projects/acme/datasets/sales/tables/${t}`;

  test('a model file that does not load alone is reported, though the profile completes it', async () => {
    writeModel(`version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Customer
    source: ${BQ('customer')}
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansi('c_key')} }
  - name: Order
    source: ${BQ('orders')}
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansi('o_key')} }
      - { name: o_cust, expression: ${ansi('o_cust')} }
relationships:
  - name: placed_by
    from: Order
    to: Customer
    from_columns: [o_cust]
`, `name: prod
relationships:
  - name: placed_by
    to_columns: [key]
`);
    // A second profile file meets the same broken model file.
    fs.writeFileSync(
        path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg',
                  'commerce.profile.staging.yaml'),
        'name: staging\n');
    // A plain push loads the model file alone first, so the report gives
    // its error once, above the models.
    expect(await profiles()).toBe(1);
    const out = logs.join('\n');
    expect(out).toContain(
        "relationship 'placed_by': from_columns and to_columns must be given " +
        'together');
    const file = path.join('catalog', 'EntryGroups', 'commerce_eg', 'commerce.yaml');
    expect(out.split(`Model document '${file}'`).length - 1).toBe(1);
  });

  // Applying a profile file warns as push does, under the profile's heading.
  // No profile binds an abstract entity, so the report lists no source for it.
  test('prints a profile\'s load warning under its heading, and no source for an abstract entity', async () => {
    writeModel(`version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Party
    abstract: true
    fields:
      - { name: key, datatype: Integer }
  - name: Customer
    extends: [Party]
    primary_key: [key]
`, `name: prod
entities:
  - name: Customer
    source: ${BQ('customer')}
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansi(`'"c_id"'`)} }
`);
    spyOn(console, 'warn').mockImplementation((...a: any[]) => {
      logs.push(a.join(' '));
    });
    expect(await profiles()).toBe(0);
    expect(logs[logs.indexOf("  profile 'prod'") + 1]).toStartWith(
        "  profile 'prod': warning: [commerce] field 'Customer.key': BigQuery " +
        'reads "c_id"');
    expect(logs.filter(l => l.includes(' -> ')))
        .toEqual([`      Customer -> ${BQ('customer')}`]);
  });

  test('the runtime reports a model file that does not load alone', async () => {
    writeModel(`version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Customer
    source: ${BQ('customer')}
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansi('c_key')} }
  - name: Order
    source: ${BQ('orders')}
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansi('o_key')} }
      - { name: o_cust, expression: ${ansi('o_cust')} }
relationships:
  - name: placed_by
    from: Order
    to: Customer
    from_columns: [o_cust]
`, `name: prod
relationships:
  - name: placed_by
    to_columns: [key]
`);
    const runtimes = await createSemanticRuntimes(
        {path: dir, profile: 'prod', ctx: CTX, onWarning: () => {}});
    expect('error' in runtimes && runtimes.error).toContain(
        "relationship 'placed_by': from_columns and to_columns must be given " +
        'together');
    // The loader's error names the model file, and says why the profile does
    // not complete it.
    expect('error' in runtimes && runtimes.error).toStartWith(
        `Model document '${path.join(
            dir, 'catalog', 'EntryGroups', 'commerce_eg', 'commerce.yaml')}'`);
    expect('error' in runtimes && runtimes.error).toContain(
        "(under profile 'prod', the model file must load on its own before " +
        'the profile applies)');
  });

  test('the runtime names the profile file that cannot apply', async () => {
    writeModel(LOGICAL, 'name: prod\nentities:\n  - name: Ghost\n');
    const runtimes = await createSemanticRuntimes(
        {path: dir, profile: 'prod', ctx: CTX, onWarning: () => {}});
    expect('error' in runtimes && runtimes.error)
        .toBe("[commerce.profile.prod.yaml] profile 'prod': entity 'Ghost' is not in the logical model");
    // `kcmd profiles` names the profile once, since the error already does.
    logs.length = 0;
    expect(await profiles()).toBe(1);
    const out = logs.join('\n');
    expect(out).toContain("profile 'prod': entity 'Ghost' is not in the logical model");
    expect(out).not.toContain("profile 'prod': profile 'prod'");
  });

  // A named profile binds every concrete entity, whether or not a push
  // deploys it, so `kcmd profiles` shows the entity unbound and rejects it,
  // also when the model file binds it.
  for (const [where, source] of [
         ['neither file', ''],
         ['only the model file', `    source: ${BQ('customer')}\n`],
       ]) {
    test(`a concrete entity with a source in ${where} is rejected beside a model with no graph target`, async () => {
      writeModel(`version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Customer
${source}    primary_key: [key]
    fields:
      - { name: key, expression: ${ansi('c_key')} }
`, `name: prod
entities:
  - name: Customer
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansi('cust_key')} }
`);
      const error = "[commerce.profile.prod.yaml] profile 'prod': entity " +
          "'Customer' has no source in this profile";
      expect(await profiles()).toBe(1);
      expect(logs.slice(logs.indexOf("  profile 'prod'"))).toEqual([
        "  profile 'prod'",
        '    target: (none; no deployment names this profile)',
        '    sources:',
        '      Customer -> (unbound)',
        '    cannot answer:',
        '      entity Customer (unbound)',
        '    push rejects:',
        `      ${error}`,
      ]);
      errs.length = 0;
      expect(await push({validateOnly: true})).toBe(1);
      expect(errs).toEqual([`Error: ${error}`]);
    });
  }

  // The report prunes in the dialect push's profile check reads, which only
  // the sources the profile states decide. Metric total_credit reads the field
  // the profile excludes in its `reads` entry only.
  const credit = (reads: string, other: string) => `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Customer
    source: ${BQ('customer')}
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansi('c_key')} }
      - { name: credit, expression: ${ansi('c_credit')} }
  - name: Order
    source: ${BQ('orders')}
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansi('o_key')} }
metrics:
  - name: total_credit
    expression:
      nonportable_dialects:
        - { dialect: ${reads}, expression: SUM(Customer.credit) }
        - { dialect: ${other}, expression: COUNT(Customer.key) }
`;
  const creditProfile = (source: string) => `name: prod
entities:
  - name: Customer
${source}    primary_key: [key]
    fields:
      - { name: key, expression: ${ansi('c_key')} }
    fields_exclude: [credit]
`;
  const ALLOY = 'alloydb.googleapis.com/projects/acme/locations/us/clusters/' +
      'c/databases/db/schemas/public/tables/customer';
  const noSource = (entity: string) => "      [commerce.profile.prod.yaml] " +
      `profile 'prod': entity '${entity}' has no source in this profile`;
  for (const [label, model, profile, block] of [
         ['an AlloyDB profile leaves out a BigQuery entity',
          credit('BIGQUERY', 'ALLOYDB'),
          creditProfile(`    source: ${ALLOY}\n`), [
            '    sources:',
            `      Customer -> ${ALLOY}`,
            '      Order -> (unbound)',
            '    cannot answer:',
            '      entity Order (unbound)',
            '      field Customer.credit (excluded)',
            '    push rejects:',
            noSource('Order'),
          ]],
         ['a profile states no source over BigQuery entities',
          credit('ALLOYDB', 'BIGQUERY'), creditProfile(''), [
            '    sources:',
            '      Customer -> (unbound)',
            '      Order -> (unbound)',
            '    cannot answer:',
            '      entity Customer (unbound)',
            '      entity Order (unbound)',
            '      field Customer.credit (excluded)',
            '      metric total_credit (field Customer.credit is unbound)',
            '    push rejects:',
            noSource('Customer'),
            noSource('Order'),
            "      [commerce.profile.prod.yaml] profile 'prod': metric " +
                "'total_credit' reaches 'Customer.credit', which this " +
                "profile excludes; add 'total_credit' to 'metrics_exclude'",
          ]],
       ] as [string, string, string, string[]][]) {
    test(`prunes in push's dialect when ${label}`, async () => {
      writeModel(model, profile);
      expect(await profiles()).toBe(1);
      expect(logs.slice(logs.indexOf('    sources:'))).toEqual(block);
    });
  }
});


describe('a runtime over a sibling profile file', () => {
  test('applies the profile to the model file', async () => {
    fs.writeFileSync(path.join(dir, 'catalog.yaml'), catalogYaml());
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.mkdirSync(eg, {recursive: true});
    fs.writeFileSync(path.join(eg, 'commerce.yaml'), LOGICAL);
    fs.writeFileSync(path.join(eg, 'commerce.profile.analytical.yaml'), `name: analytical
entities:
  - name: Customer
    source: bigquery.googleapis.com/projects/acme-analytics/datasets/sales/tables/customer
    fields:
      - { name: key, expression: ${ansi('c_custkey')} }
      - { name: lifetimeValue, expression: ${ansi('c_ltv')} }
    fields_exclude: [availableCredit]
  - name: Order
    source: bigquery.googleapis.com/projects/acme-analytics/datasets/sales/tables/orders
    fields:
      - { name: key, expression: ${ansi('o_orderkey')} }
`);
    const warnings: string[] = [];
    const runtimes = await createSemanticRuntimes(
        {path: dir, profile: 'analytical', ctx: CTX, onWarning: w => warnings.push(w)});
    if ('error' in runtimes) throw new Error(runtimes.error);
    const customer = runtimes[0].model.entities.find(e => e.name === 'Customer')!;
    expect(customer.dataSource).toBe('acme-analytics.sales.customer');
    expect(customer.fields.map(f => f.name)).toEqual(['key', 'lifetimeValue']);
    expect(customer.fields[0].expression).toBe('c_custkey');
    expect(warnings).toEqual([]);
  });

  // The model file's own load warnings survive, and an excluded metric is not
  // available under the profile.
  test('keeps the model file\'s warnings and drops an excluded metric', async () => {
    fs.writeFileSync(path.join(dir, 'catalog.yaml'), catalogYaml());
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.mkdirSync(eg, {recursive: true});
    fs.writeFileSync(path.join(eg, 'commerce.yaml'), LOGICAL +
        'actions:\n  - name: Close\n    parameters:\n      - {name: reason}\n');
    fs.writeFileSync(path.join(eg, 'commerce.profile.analytical.yaml'), `name: analytical
entities:
  - name: Customer
    source: bigquery.googleapis.com/projects/acme-analytics/datasets/sales/tables/customer
    fields:
      - { name: key, expression: ${ansi('c_custkey')} }
      - { name: lifetimeValue, expression: ${ansi('c_ltv')} }
    fields_exclude: [availableCredit]
  - name: Order
    source: bigquery.googleapis.com/projects/acme-analytics/datasets/sales/tables/orders
    fields:
      - { name: key, expression: ${ansi('o_orderkey')} }
metrics_exclude: [order_count]
`);
    const warnings: string[] = [];
    const runtimes = await createSemanticRuntimes(
        {path: dir, profile: 'analytical', ctx: CTX, onWarning: w => warnings.push(w)});
    if ('error' in runtimes) throw new Error(runtimes.error);
    expect(warnings.join('\n')).toContain(
        "action 'Close': parameter 'reason' states no 'type'");
    expect((runtimes[0].model.metrics ?? []).map(m => m.name))
        .toEqual(['avg_lifetime_value']);
  });
});


describe('kcmd profiles', () => {
  test('reads a sibling profile file', async () => {
    fs.writeFileSync(path.join(dir, 'catalog.yaml'), catalogYaml());
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.mkdirSync(eg, {recursive: true});
    fs.writeFileSync(path.join(eg, 'commerce.yaml'), LOGICAL);
    fs.writeFileSync(path.join(eg, 'commerce.profile.analytical.yaml'), `name: analytical
entities:
  - name: Customer
    source: bigquery.googleapis.com/projects/acme-analytics/datasets/sales/tables/customer
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansi('c_custkey')} }
      - { name: lifetimeValue, expression: ${ansi('c_ltv')} }
    fields_exclude: [availableCredit]
  - name: Order
    source: bigquery.googleapis.com/projects/acme-analytics/datasets/sales/tables/orders
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansi('o_orderkey')} }
`);
    expect(await profiles()).toBe(0);
    const out = logs.join('\n');
    expect(out).toContain("profile 'analytical'");
    expect(out).toContain(
        'target: (none; no deployment names this profile)');
    expect(out).toContain('Customer -> bigquery.googleapis.com/projects/acme-analytics/datasets/sales/tables/customer');
    expect(out).toContain('field Customer.availableCredit (excluded)');
  });

  test(
      'lists each profile with its target, sources, and withheld coverage',
      async () => {
        writeWorkspace();
        const code = await profiles();
        expect(code).toBe(0);
        const out = logs.join('\n');

        // Both profiles listed.
        expect(out).toContain('profile \'analytical\'');
        expect(out).toContain('profile \'operational\'');

        // Resolved targets and normalized sources.
        expect(out).toContain(
            'target: bigquery.googleapis.com/projects/acme-analytics/datasets/sales/propertyGraphs/commerce');
        expect(out).toContain('Customer -> bigquery.googleapis.com/projects/acme-analytics/datasets/sales/tables/customer');
        expect(out).toContain(
            'Customer -> spanner.googleapis.com/projects/acme-ops/instances/prod/databases/commerce/tables/Customer');

        // Withheld coverage: availableCredit only under analytical,
        // lifetimeValue (and the metric on it) only under operational.
        expect(out).toContain('field Customer.availableCredit (excluded)');
        expect(out).toContain('field Customer.lifetimeValue (excluded)');
        expect(out).toContain('metric avg_lifetime_value (excluded)');
      });

  test('`--profile` reports only the profile it names', async () => {
    writeWorkspace();
    const code = await profiles({profile: 'operational'});
    expect(code).toBe(0);
    const out = logs.join('\n');
    expect(out).toContain('profile \'operational\'');
    expect(out).not.toContain('profile \'analytical\'');
  });

  // An empty report would read as "this profile withholds nothing", which is
  // the opposite of what a misspelled name means.
  test('`--profile` naming an undeclared profile is an error', async () => {
    writeWorkspace();
    const code = await profiles({profile: 'operatonal'});
    expect(code).toBe(1);
    const out = logs.join('\n');
    expect(out).toContain('no profile \'operatonal\'');
    expect(out).toContain('\'analytical\', \'operational\'');
  });

  // The typo has to be caught whether or not the model declares any profile
  // documents. This used to report the inline binding and exit 0, because the
  // "no binding profiles" line returned before the name was ever checked --
  // so a script keying off the exit code read a misspelling as success.
  test(
      '`--profile` naming an undeclared profile is an error with inline bindings',
      async () => {
        writeInlineOnlyWorkspace();
        const code = await profiles({profile: 'operatonal'});
        expect(code).toBe(1);
        const out = logs.join('\n');
        expect(out).toContain('no profile \'operatonal\'');
        // Says what this model does have, which is not a list of names.
        expect(out).toContain('inline bindings');
        expect(out).not.toContain('no binding profiles;');
      });

  // 'default' is the sentinel for the inline bindings, so it is valid against
  // every model and a push rejects a profile file that claims the name. The
  // typo check above must not treat the one always-correct name as a
  // misspelling just because no profile document declares it -- which it did,
  // for both a model with profiles and one without.
  for (const [label, write] of [
           ['profiles declared', writeWorkspace],
           ['inline bindings only', writeInlineOnlyWorkspace],
  ] as const) {
    test(
        `\`--profile default\` reports the inline bindings (${label})`,
        async () => {
          write();
          const code = await profiles({profile: 'default'});
          expect(code).toBe(0);
          const out = logs.join('\n');
          expect(out).toContain('profile \'default\'');
          expect(out).toContain('inline');
          expect(out).not.toContain('no profile \'default\'');
        });
  }

  // A bare `--profile` reaches cac as `true` and `--no-profile` as `false`.
  // Neither names a profile, so neither may narrow the report -- filtering on
  // one would report zero profiles for a flag the caller left blank.
  for (const profile of [true, false]) {
    test(`\`--profile ${profile}\` narrows nothing`, async () => {
      writeWorkspace();
      const code = await profiles({profile});
      expect(code).toBe(0);
      const out = logs.join('\n');
      expect(out).toContain('profile \'analytical\'');
      expect(out).toContain('profile \'operational\'');
    });
  }
});


// `kcmd profiles` runs the local checks a plain `kcmd push` runs, so an author
// can tell from its report alone whether push accepts a profile.
describe('kcmd profiles reports what push rejects', () => {
  const BQ = (dataset: string, table: string) =>
      `bigquery.googleapis.com/projects/acme/datasets/${dataset}/tables/${table}`;
  const GRAPH =
      'bigquery.googleapis.com/projects/acme/datasets/prod/propertyGraphs/commerce';
  const SPANNER_DB =
      'spanner.googleapis.com/projects/acme/instances/prod/databases/commerce';
  const INLINE = "  profile 'default': the model document's own inline " +
      'bindings, as authored -- nothing merged.';
  const NO_PROFILES = "  no binding profiles; the model document is its own " +
      "inline 'default' binding.";

  // Purchases join customers on the customer's key, c_id. `targets` is how
  // many graph deployments the model declares. `joined: false` leaves the join
  // without join fields, which push rejects for a model with a graph target.
  function commerce({targets = 0, joined = true} = {}): string {
    const deployments = ['prod'].slice(0, targets).map(
        d => `  - name: ${d}\n    target: ${GRAPH}_${d}\n`);
    return `version: "0.3.0.dev0/google"
name: commerce
${targets ? `deployments:\n${deployments.join('')}` : ''}\
entities:
  - name: customer
    source: ${BQ('dev', 'customer')}
    primary_key: [c_id]
    fields:
      - { name: c_id, expression: ${ansi('c_id')} }
  - name: purchase
    source: ${BQ('dev', 'purchase')}
    primary_key: [p_id]
    fields:
      - { name: p_id, expression: ${ansi('p_id')} }
      - { name: p_customer, expression: ${ansi('p_customer')} }
relationships:
  - name: placed_by
    from: purchase
    to: customer
${joined ? '    from_columns: [p_customer]\n    to_columns: [c_id]\n' : ''}`;
  }

  // `model`, a commerce document with no deployments, with one graph
  // deployment per profile in `profiles`, each named after and applying it.
  const deploying = (model: string, ...profiles: string[]) => model.replace(
      'name: commerce\n', p => `${p}deployments:\n` + profiles.map(
          d => `  - name: ${d}\n    target: ${GRAPH}_${d}\n` +
              `    profile: ${d}\n`).join(''));

  // `model` with only an abstract entity, which passes static checks and makes
  // a graph generator fail with no node table.
  const abstractOnly = (model: string) => model.replace(
      /entities:\n[\s\S]*$/,
      'entities:\n  - name: party\n    abstract: true\n');

  // `model` with no source on customer.
  const customerUnbound = (model: string) =>
      model.replace(`    source: ${BQ('dev', 'customer')}\n`, '');

  // Adds a bound `c_email` field to customer in a model or profile.
  const withEmail = (text: string) => text.replace(
      `      - { name: c_id, expression: ${ansi('c_id')} }\n`,
      p => `${p}      - { name: c_email, expression: ${ansi('c_email')} }\n`);
  const withEmailProfile = (text: string) => text.replace(
      `[{ name: c_id, expression: ${ansi('c_id')} }]`,
      `[{ name: c_id, expression: ${ansi('c_id')} }, { name: c_email, expression: ${ansi('c_email')} }]`);

  // `text` with the join on c_email in place of c_id.
  const joinOnEmail = (text: string) =>
      text.replace('to_columns: [c_id]', 'to_columns: [c_email]');

  // The profile comparison's error for a join of profile `profile` on `to`
  // that covers no key of customer, which names the profile file.
  const compared = (profile: string, to: string) =>
      `[commerce.profile.${profile}.yaml] profile '${profile}': relationship ` +
      `'placed_by' joins on to_columns ["${to}"], which cover no primary or ` +
      "unique key of 'customer'";

  // Push's own error for a join on `to` in `binding` that covers no key.
  const own = (binding: string, to: string) =>
      `relationship 'placed_by' in model 'commerce' (${binding}): its ` +
      `to_columns ["${to}"] cover no primary or unique key of 'customer'; ` +
      "join on every field of one of its keys, and declare that key if " +
      "'customer' has none.";

  // A profile file that binds both entities to the prod tables and the join
  // between them. It states each entity's key, customer's as `key`, and
  // restates each field.
  function profileFile(name: string, key = 'c_id'): string {
    return `name: ${name}
entities:
  - name: customer
    source: ${BQ('prod', 'customer')}
    primary_key: ["${key}"]
    fields: [{ name: c_id, expression: ${ansi('c_id')} }]
  - name: purchase
    source: ${BQ('prod', 'purchase')}
    primary_key: [p_id]
    fields: [{ name: p_id, expression: ${ansi('p_id')} }, { name: p_customer, expression: ${ansi('p_customer')} }]
relationships:
  - name: placed_by
    from_columns: [p_customer]
    to_columns: [c_id]
`;
  }

  // A field that reads `expression`, by default the column `name`.
  const col = (name: string, expression = name) =>
      `{ name: ${name}, expression: ${ansi(expression)} }`;
  const col02 = (name: string, expression = name) =>
      `{ name: ${name}, expression: ${expression} }`;
  // A profile entity bound to its prod table, with key `key` and `fields`.
  const prodEntity = (name: string, key: string, ...fields: string[]) =>
      `  - name: ${name}\n    source: ${BQ('prod', name)}\n    primary_key: [${key}]\n` +
      (fields.length ? `    fields: [${fields.join(', ')}]\n` : '');

  // Writes catalog.yaml, and each file under the entry group's directory.
  function writeScope(files: Record<string, string>): void {
    fs.writeFileSync(path.join(dir, 'catalog.yaml'), catalogYaml());
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(eg, name)), {recursive: true});
      fs.writeFileSync(path.join(eg, name), text);
    }
  }

  // The exit code of `kcmd push --validate-only` with options `opts`, and the
  // errors it prints. An error push throws counts as one, as the command line
  // prints it and exits 1.
  async function pushResult(opts: Parameters<typeof push>[0] = {}):
      Promise<{code: number; errors: string[]}> {
    logs.length = 0;
    errs.length = 0;
    let code: number;
    const thrown: string[] = [];
    try {
      code = await push({validateOnly: true, ...opts});
    } catch (err: any) {
      code = 1;
      thrown.push(err.message);
    }
    const leg = /^Error pushing semantic model to [^:]*: /;
    expect(errs.filter(e => !e.startsWith('Error: ') && !leg.test(e)))
        .toEqual([]);
    const errors = [
      ...logs.filter(l => l.startsWith('Error: '))
          .map(l => l.slice('Error: '.length)),
      ...logs.filter(l => leg.test(l)).map(l => l.replace(leg, '')),
      ...thrown,
    ];
    logs.length = 0;
    errs.length = 0;
    return {code, errors};
  }

  // The lines of the report from the line `header` to the next line indented
  // two spaces or less.
  function section(header: string): string[] {
    const start = logs.indexOf(header);
    if (start < 0) return [];
    const end = logs.findIndex((l, i) => i > start && /^ {0,2}\S/.test(l));
    return logs.slice(start, end < 0 ? undefined : end);
  }
  const profileSection = (name: string) => section(`  profile '${name}'`);

  // The errors under the `push rejects:` heading at `indent` in `lines`, each
  // rebuilt from its first line and the lines indented further after it. The
  // heading and every error line are on stderr.
  function rejects(lines: string[], indent = '    '): string[] {
    const at = lines.indexOf(`${indent}push rejects:`);
    if (at < 0) return [];
    const out: string[] = [];
    for (const l of lines.slice(at + 1)) {
      if (l.startsWith(`${indent}    `)) {
        out[out.length - 1] += `\n${l.slice(indent.length + 4)}`;
      } else if (l.startsWith(`${indent}  `)) {
        out.push(l.slice(indent.length + 2));
      } else {
        break;
      }
      expect(errs).toContain(l);
    }
    expect(errs).toContain(lines[at]);
    return out;
  }
  // The errors under every `push rejects:` heading of the report, in order.
  const allRejects = () => logs.flatMap(
      (l, i) => l.trim() === 'push rejects:' ?
          rejects(logs.slice(i), l.replace('push rejects:', '')) :
          []);

  // A plain push fails with exactly the errors in `sections`, or passes with
  // none, and `kcmd profiles` shows each under its key: a profile, 'default'
  // for the model file's own bindings, or 'model' above the profiles.
  async function expectReport(sections: Record<string, string[]>, label = '') {
    const errors = Object.values(sections).flat();
    const {code, errors: pushed} = await pushResult();
    expect({label, code, errors: [...pushed].sort()}).toEqual(
        {label, code: errors.length ? 1 : 0, errors: [...errors].sort()});
    expect(await profiles()).toBe(errors.length ? 1 : 0);
    for (const [key, want] of Object.entries(sections)) {
      const got = key === 'model' ? rejects(logs, '  ') :
          rejects(key === 'default' ? section(INLINE) : profileSection(key));
      expect({label, key, errors: got}).toEqual({label, key, errors: want});
    }
    expect(allRejects()).toHaveLength(errors.length);
  }

  // The model file's error for field `name`, written 'entity.field', with no
  // text for the `dialect` of its entity's source.
  const modelNoText = (name: string, dialect = 'BIGQUERY') =>
      `field '${name}' in model 'commerce' (commerce) has no expression for ` +
      `${dialect} or ANSI_SQL, and the model file binds entity '${
          name.split('.')[0]}' to a ${dialect} source`;
  // The end of the error for a field, in a model file of `flavor`, whose text
  // kcmd import --transpile can translate.
  const hint = (flavor = 'google') => "; give it one, or add one with 'kcmd " +
      `import <file> --input first-party --flavor ${flavor} --transpile'.`;
  const HINT = hint();
  // The same hint at the end of a profile's error, which has no closing period.
  const PROFILE_HINT = HINT.slice(0, -1);
  // Field amount, whose one text is `text` in `dialect`.
  const amount = (dialect: string, text: string) =>
      `{ name: amount, expression: { nonportable_dialects: [{ dialect: ${dialect}, ` +
      `expression: ${text} }] } }`;

  beforeEach(() => {
    // Push probes BigQuery before it generates a graph; that probe passes.
    spyOn(BigQueryClient.prototype, 'query')
        .mockResolvedValue({status: 200, result: {}});
  });

  test('a profile push accepts keeps its report and exits 0', async () => {
    writeScope({
      'commerce.yaml': commerce(),
      'commerce.profile.prod.yaml': profileFile('prod'),
    });
    expect(await pushResult()).toEqual({code: 0, errors: []});
    expect(await profiles()).toBe(0);
    expect(logs).toEqual([
      "Model 'commerce' (commerce_eg):",
      "  profile 'prod'",
      '    target: (none; no deployment names this profile)',
      '    sources:',
      '      customer -> bigquery.googleapis.com/projects/acme/datasets/prod/tables/customer',
      '      purchase -> bigquery.googleapis.com/projects/acme/datasets/prod/tables/purchase',
      '    cannot answer: nothing withheld.',
    ]);
  });

  // The model file's own bindings are reported as push prunes a deployment
  // that uses them, wherever the report shows them.
  test('reports what the model file\'s own bindings cannot answer', async () => {
    const ALLOYDB = 'alloydb.googleapis.com/projects/acme/locations/us/' +
        'clusters/c/databases/shop';
    // customer with field note unbound, deployed by `deployments`.
    const noteUnbound = (source: string, deployments: string) =>
        `${commerce().replace(/entities:\n[\s\S]*$/, `entities:
  - name: customer
    source: ${source}
    primary_key: [c_id]
    fields:
      - { name: c_id, expression: ${ansi('c_id')} }
      - { name: note }
`)}${deployments ? `deployments:\n${deployments}` : ''}`;
    const report = (target: string, source: string) => [
      `    target: ${target}`, '    sources:', `      customer -> ${source}`,
      '    cannot answer:', '      field customer.note (unbound)'];
    const AD_SOURCE = `${ALLOYDB}/schemas/public/tables/customer`;
    const AD_MODEL = {'commerce.yaml': noteUnbound(
        AD_SOURCE, `  - { name: ad, target: ${ALLOYDB} }\n`)};
    const NONE = '(none; no deployment names this profile)';
    for (const [label, files, profile, header, want, code] of [
             ['an AlloyDB deployment, --profile default', AD_MODEL, 'default',
              INLINE, report(ALLOYDB, AD_SOURCE), 0],
             ['an AlloyDB deployment, no named profile', AD_MODEL, undefined,
              NO_PROFILES, report(ALLOYDB, AD_SOURCE), 0],
             ['no deployment, no named profile',
              {'commerce.yaml': noteUnbound(BQ('dev', 'customer'), '')},
              undefined, NO_PROFILES, report(NONE, BQ('dev', 'customer')), 0],
             ['a graph deployment push rejects, beside a named profile',
              {'commerce.yaml': noteUnbound(BQ('dev', 'customer'),
                   `  - { name: bq, target: ${GRAPH} }\n`),
               'commerce.profile.prod.yaml': `name: prod\nentities:\n` +
                   prodEntity('customer', 'c_id', col('c_id'), col('note'))},
              undefined, INLINE, report(GRAPH, BQ('dev', 'customer')), 1],
    ] as const) {
      writeScope(files);
      logs.length = 0;
      expect({label, code: await profiles({profile})}).toEqual({label, code});
      expect({label, lines: section(header).slice(1, 6)})
          .toEqual({label, lines: want});
    }
  });

  const PARTIES = `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: party
    source: ${BQ('dev', 'party')}
    primary_key: [id]
    fields:
      - { name: id, expression: ${ansi('id')} }
      - { name: notes }
  - name: customer
    extends: [party]
    source: ${BQ('dev', 'customer')}
    primary_key: [id]
    fields: [{ name: id, expression: ${ansi('id')} }]
`;
  const partiesProfile = () => `name: prod\nentities:\n` +
      prodEntity('party', 'id', col('id'), col('notes', 'p_notes')) +
      prodEntity('customer', 'id', col('id')) + '    fields_exclude: [notes]\n';

  // 0.2.0-only inherited qualifier-stripping fixture: on `customer`,
  // inheritance strips `party.` from `party.customer.` and leaves only
  // `customer.` (resolve_profiles.ts:923-936, 3031-3039;
  // expression_checks.ts:862-876; loader.ts:500-506).
  const PARTIES_02 = `version: "0.2.0.dev0/google"
semantic_model:
  - name: commerce
    entities:
      - name: party
        source: ${BQ('dev', 'party')}
        primary_key: [id]
        fields:
          - { name: id, expression: id }
          - { name: notes }
      - name: customer
        extends: [party]
        source: ${BQ('dev', 'customer')}
        primary_key: [id]
        fields: [{ name: id, expression: id }]
`;
  const deploying02 = (model: string, ...profiles: string[]) => model.replace(
      '  - name: commerce\n', p => `${p}    deployments:\n` + profiles.map(
          d => `      - name: ${d}\n        target: ${GRAPH}_${d}\n` +
              `        profile: ${d}\n`).join(''));
  const partiesProfile02 = (exclude: boolean) => `name: prod\nentities:\n` +
      prodEntity('party', 'id', col02('id'), col02('notes', '"party.customer."')) +
      prodEntity('customer', 'id', col02('id')) + (exclude ? '    fields_exclude: [notes]\n' : '');
  const NOTES_INHERITED = "entity 'customer' inherits field 'notes': read " +
      "on 'customer', 'expression' is only the qualifier 'customer.'; write " +
      "the field's SQL";

  // A catalog-only push publishes every field, exclusions lifted. The check
  // that an inherited field holds SQL still leaves out a field the profile
  // excludes on the entity, as applying the profile does.
  test('exits 0 when a profile file excludes an inherited field that holds no SQL on the entity', () =>
    withOssie03('0', async () => {
      writeScope({
        'commerce.yaml': PARTIES_02,
        'commerce.profile.prod.yaml': partiesProfile02(true),
      });
      expect(await pushResult()).toEqual({code: 0, errors: []});
      expect(await profiles()).toBe(0);
      expect(profileSection('prod')).toContain('      customer -> bigquery.googleapis.com/projects/acme/datasets/prod/tables/customer');
      expect(errs).toEqual([]);
      writeScope({'commerce.profile.prod.yaml': partiesProfile02(false)});
      const {code, errors} = await pushResult();
      expect(code).toBe(1);
      expect(errors.join('\n')).toContain(NOTES_INHERITED);
    }));

  // Each scope makes a plain push fail. A new check push gains needs only a
  // new row here.
  const rejected: Array<[string, Record<string, string>]> = [
    [
      'a profile file leaves an entity without a source beside a model with ' +
          'no graph target',
      {
        'commerce.yaml': customerUnbound(commerce()),
        'commerce.profile.prod.yaml':
            `name: prod\nentities:\n  - name: purchase\n    source: ${
                BQ('prod', 'purchase')}\n`,
      },
    ],
    [
      'a profile file sets a primary key naming an unknown field',
      {
        'commerce.yaml': commerce(),
        'commerce.profile.prod.yaml': profileFile('prod', 'c_unknown'),
      },
    ],
    [
      'a profile file also leaves customer without a source',
      {
        'commerce.yaml': customerUnbound(commerce()),
        'commerce.profile.prod.yaml':
            'name: prod\nentities:\n  - name: customer\n    primary_key: [c_unknown]\n',
      },
    ],
    [
      'the model file does not load on its own',
      {
        'commerce.yaml': commerce().replace('    to_columns: [c_id]\n', ''),
        'commerce.profile.prod.yaml':
            'name: prod\nrelationships:\n  - name: placed_by\n    to_columns: [c_id]\n',
      },
    ],
  ];
  for (const [label, files] of rejected) {
    test(`prints only push's errors when ${label}`, async () => {
      writeScope(files);
      const pushed = await pushResult();
      expect(pushed.code).toBe(1);
      expect(pushed.errors).not.toEqual([]);
      expect(await profiles()).toBe(1);
      expect(allRejects()).toEqual(pushed.errors);
    });
  }

  test('prints push\'s errors at the profile\'s indent, under a heading', async () => {
    writeScope({
      'commerce.yaml': commerce(),
      'commerce.profile.prod.yaml': profileFile('prod', 'c_unknown'),
    });
    const pushed = await pushResult();
    expect(pushed.errors).toHaveLength(1);
    expect(await profiles()).toBe(1);
    expect(logs).toEqual([
      "Model 'commerce' (commerce_eg):",
      "  profile 'prod'",
      '    target: (none; no deployment names this profile)',
      '    sources:',
      '      customer -> bigquery.googleapis.com/projects/acme/datasets/prod/tables/customer',
      '      purchase -> bigquery.googleapis.com/projects/acme/datasets/prod/tables/purchase',
      '    cannot answer: nothing withheld.',
      '    push rejects:',
      `      ${pushed.errors[0]}`,
    ]);
    expect(errs).toEqual(['    push rejects:', `      ${pushed.errors[0]}`]);
  });

  test('prints each failing profile\'s errors under its own name', async () => {
    writeScope({
      'commerce.yaml': commerce(),
      'commerce.profile.a.yaml': profileFile('a', 'c_unknown'),
      'commerce.profile.b.yaml':
          'name: b\nrelationships:\n  - name: placed_by\n    to_columns: [c_id]\n',
    });
    const {errors} = await pushResult();
    const [a, b] = ['a', 'b'].map(p => errors.filter(
        e => e.startsWith(`[commerce.profile.${p}.yaml]`)));
    expect(a).not.toEqual([]);
    expect(b).not.toEqual([]);
    expect(await profiles()).toBe(1);
    expect(rejects(profileSection('a'))).toEqual(a);
    expect(rejects(profileSection('b'))).toEqual(b);
    expect(rejects(logs, '  '))
        .toEqual(errors.filter(e => !a.includes(e) && !b.includes(e)));
    expect(allRejects().sort()).toEqual([...errors].sort());
  });

  // Push generates each graph's DDL offline, and a generator can fail. Its
  // error names the deployment.
  const DEPLOYMENT_LABEL = "[commerce] deployment 'prod': ";
  const ungenerated: Array<[string, string]> = [
    ['BigQuery', abstractOnly(commerce({targets: 1}))],
    [
      'Spanner',
      abstractOnly(commerce({targets: 1}))
          .replace(`${GRAPH}_prod`, `${SPANNER_DB}/graphs/commerce`),
    ],
  ];
  for (const [system, model] of ungenerated) {
    test(`prints the error generating a ${system} graph gives`, async () => {
      writeScope({'commerce.yaml': model});
      const pushed = await pushResult();
      expect(pushed.errors).toEqual([expect.stringContaining(
          `${DEPLOYMENT_LABEL}cannot generate a property graph`)]);
      expect(await profiles()).toBe(1);
      expect(rejects(section(NO_PROFILES))).toEqual(pushed.errors);
    });
  }

  // Under --validate-only, push prints the details of a generator result
  // that reports a failure.
  test('prints the details of a graph generator that fails', async () => {
    writeScope({'commerce.yaml': commerce({targets: 1})});
    spyOn(bigQueryDeploy, 'deployBigQuery').mockResolvedValue({
      success: false,
      details: 'simulated generator failure',
      ddl: [],
      warnings: [],
      deployed: 0,
    });
    const pushed = await pushResult();
    expect(pushed).toEqual({
      code: 1,
      errors: [`${DEPLOYMENT_LABEL}simulated generator failure`],
    });
    expect(await profiles()).toBe(1);
    expect(rejects(section(NO_PROFILES))).toEqual(pushed.errors);
  });

  // A plain push checks the model file's own bindings beside a profile file,
  // and the report gives the error above the profiles.
  test('checks the inline bindings beside a profile file', async () => {
    writeScope({
      'commerce.yaml': joinOnEmail(withEmail(commerce({targets: 1}))),
      'commerce.profile.prod.yaml': withEmailProfile(profileFile('prod')),
    });
    const pushed = await pushResult();
    expect(pushed).toEqual({code: 1, errors: [own('commerce', 'c_email')]});
    expect(await pushResult({deployment: false})).toEqual(pushed);
    expect(await profiles()).toBe(1);
    expect(rejects(logs, '  ')).toEqual(pushed.errors);
    expect(allRejects()).toEqual(pushed.errors);
    logs.length = 0;
    expect(await profiles({profile: 'default'})).toBe(1);
    expect(rejects(logs, '  ')).toEqual(pushed.errors);
  });

  // `text` with a 130 KiB third-party block on the model, which push stores.
  const bigBlock = (text: string) => text.replace(
      'name: commerce\n',
      `name: commerce\nnonportable_extensions:\n  - vendor_name: DBT\n` +
          `    data:\n      payload: ${'x'.repeat(130 * 1024)}\n`);
  // Push gives a scope with two models its one-model error, once, and does
  // not check the aspects.
  test('prints only push\'s one-model error for two models and an aspect ' +
           'over the size limit',
       async () => {
         writeScope({
           'commerce.yaml': bigBlock(commerce()),
           'shop.yaml': commerce().replace('name: commerce', 'name: shop'),
         });
         const pushed = await pushResult();
         expect(pushed.errors).toEqual(
             [expect.stringContaining('would receive 2 models')]);
         expect(await profiles()).toBe(1);
         expect(rejects(logs, '')).toEqual(pushed.errors);
         expect(logs.filter(l => l.includes('would receive 2 models')))
             .toHaveLength(1);
         expect(logs.join('\n')).not.toContain('too large');
       });

  // Push refuses a model or profile file that is not valid UTF-8 before any
  // graph deploys, so every push of the scope fails, once.
  test('prints push\'s error once for a file that is not valid UTF-8',
       async () => {
         writeScope({'commerce.yaml': commerce()});
         fs.writeFileSync(
             path.join(
                 dir, 'catalog', 'EntryGroups', 'commerce_eg',
                 'commerce.profile.prod.yaml'),
             Buffer.concat([
               Buffer.from('# caf'), Buffer.from([0xe9]),
               Buffer.from(`\n${profileFile('prod')}`)
             ]));
         const error = 'File \'commerce.profile.prod.yaml\' is not valid ' +
             'UTF-8; save it as UTF-8.';
         const pushed = await pushResult();
         expect(pushed).toEqual(
             {code: 1, errors: [expect.stringContaining(error)]});
         expect(await profiles()).toBe(1);
         expect(rejects(logs, '')).toEqual(pushed.errors);
         expect(logs.filter(l => l.includes(error))).toHaveLength(1);
       });

  // Customer's c_id and 200 fields that each read a column with a long name.
  // Each file that binds them all adds about 48 KB to customer's aspect.
  const WIDE = `fields: [{ name: c_id, expression: ${ansi('c_id')} }, ${
      Array.from({length: 200}, (_, i) => `{ name: f${i}, expression: ${ansi(`c${
          'x'.repeat(200)}${i}`)} }`).join(', ')}]`;
  // The model file and a profile file for each of `names`, each binding WIDE.
  const wideScope = (...names: string[]) => ({
    'commerce.yaml': commerce().replace(
        `fields:\n      - { name: c_id, expression: ${ansi('c_id')} }`, WIDE),
    ...Object.fromEntries(names.map(p => [
      `commerce.profile.${p}.yaml`,
      profileFile(p).replace(/fields: \[\{ name: c_id.*/, WIDE),
    ])),
  });
  // Push reads the overview sidecars and checks every aspect the catalog leg
  // writes, before any graph deploys. A malformed sidecar is reported once, for
  // the scope. For a push in two phases, an aspect too large belongs to the
  // model.
  for (const [label, files, error, indent = '  '] of [
         ['an aspect over the size limit in a graph push',
          {'commerce.yaml': bigBlock(commerce({targets: 1}))},
          'too large to store in Knowledge Catalog'],
         ['an aspect over the size limit beside a profile file', {
           'commerce.yaml': bigBlock(commerce()),
           'commerce.profile.prod.yaml': profileFile('prod'),
         }, 'too large to store in Knowledge Catalog'],
         ['an aspect only two profile files together make too large',
          wideScope('a', 'b'), 'too large to store in Knowledge Catalog'],
         ['a malformed overview sidecar', {
           'commerce.yaml': commerce(),
           'commerce.overview.md':
               '---\ncontentType: markdown\n---\nOrders and customers.\n',
         }, "not 'markdown'", ''],
       ] as [string, Record<string, string>, string, string?][]) {
    test(`prints push's error for ${label}`, async () => {
      writeScope(files);
      const pushed = await pushResult();
      expect(pushed).toEqual(
          {code: 1, errors: [expect.stringContaining(error)]});
      expect(await profiles()).toBe(1);
      expect(rejects(logs, indent)).toEqual(pushed.errors);
    });
  }

  test('exits 0 for an aspect one profile file keeps under the size limit',
       async () => {
         writeScope(wideScope('a'));
         expect(await pushResult()).toEqual({code: 0, errors: []});
         expect(await profiles()).toBe(0);
       });

  test('prints push\'s warnings for a custom ai_context member push leaves ' +
           'out and a sidecar that names no entry',
       async () => {
         const warned: string[] = [];
         spyOn(console, 'warn').mockImplementation((m: any) => {
           warned.push(String(m));
         });
         const model = commerce().replace(
             'name: commerce\n',
             'name: commerce\nai_context: {custom: {cap: .inf}}\n');
         writeScope({
           'commerce.yaml': model,
           'commerce/metrics/gone.overview.md': 'Old.\n',
         });
         const warning = '[commerce] model \'commerce\': ai_context member ' +
             '\'cap\' is not pushed: its value holds .inf, which Knowledge ' +
             'Catalog cannot store as written';
         const sidecar = '[commerce] sidecar ' +
             '\'commerce/metrics/gone.overview.md\' names no entry of this ' +
             'model; it is not pushed';
         expect(await pushResult()).toEqual({code: 0, errors: []});
         expect(warned.splice(0)).toEqual(expect.arrayContaining(
             [`Warning: ${warning}`, `Warning: ${sidecar}`]));
         // With or without deployments, the report warns once, as push does.
         const deployed = commerce({targets: 1}).replace(
             'name: commerce\n',
             'name: commerce\nai_context: {custom: {cap: .inf}}\n');
         for (const m of [model, deployed]) {
           writeScope({'commerce.yaml': m});
           expect(await profiles()).toBe(0);
           expect(warned.splice(0))
               .toEqual([warning, sidecar].map(w => `Warning: ${w}`));
         }
       });

  test('reads each profile file once', async () => {
    writeScope({
      'commerce.yaml': commerce(),
      'commerce.profile.prod.yaml': profileFile('prod'),
    });
    const profilePath = path.join(
        dir, 'catalog', 'EntryGroups', 'commerce_eg',
        'commerce.profile.prod.yaml');
    const readSpy = spyOn(fs, 'readFileSync');

    expect(await profiles()).toBe(0);

    expect(
        readSpy.mock.calls.filter(c => path.resolve(String(c[0])) === profilePath))
        .toHaveLength(1);
  });

  // When push stops at a profile file that breaks a layout rule, the report
  // throws push's message before anything prints. [the rule, the profile
  // file, push's message]
  for (const [rule, text, error] of [
    ['declares another name', profileFile('other'), "declares name 'other'"],
    ['holds an alias inside the value its anchor names',
     profileFile('prod') +
         'actions:\n  - name: a\n    executor: &a {self: *a}\n',
     "Profile file 'commerce.profile.prod.yaml' does not parse: Alias '*a' " +
         'at line 17, column 25 refers to a value that contains it; JSON ' +
         'cannot hold such a value.'],
  ]) {
    test(`throws push's error for a profile file that ${rule}`, async () => {
      writeScope({
        'commerce.yaml': commerce(),
        'commerce.profile.prod.yaml': text,
      });
      const pushed = await pushResult();
      expect(pushed).toEqual(
          {code: 1, errors: [expect.stringContaining(error)]});
      await expect(profiles()).rejects.toThrow(pushed.errors[0]);
      expect(logs).toEqual([]);
    });
  }

  test('reports a SQL parser that cannot load', async () => {
    writeScope({'commerce.yaml': commerce({targets: 1})});
    spyOn(sqlParser, 'loadSqlEngine').mockRejectedValue(new Error('simulated'));
    expect(await profiles()).toBe(1);
    expect(errs).toContain('Error: the SQL parser could not be loaded: simulated');
  });

  // Push checks every named profile the model declares, whichever binding it
  // deploys.
  describe('push checks every named profile', () => {
    // `profile` with its prod tables on AlloyDB.
    const onAlloy = (profile: string) => profile.replaceAll(
        BQ('prod', ''),
        'alloydb.googleapis.com/projects/acme/locations/us/clusters/c/' +
            'databases/db/schemas/public/tables/');
    const STAGING = `name: staging\nentities:\n  - name: customer\n    source: ${
        BQ('staging', 'customer')}\n    primary_key: [c_id]\n` +
        `    fields: [{ name: c_id, expression: ${ansi('c_id')} }]\n`;
    // Profile staging's errors in `file`, in a model that calls an entity a
    // `word`. In 0.3.0 a profile inherits join fields when omitted, so only
    // the missing source on purchase fails completeness.
    const incomplete = (file: string, word = 'entity') => [
      `[${file}] profile 'staging': ${word} 'purchase' has no source in this ` +
          'profile',
    ];
    const halfBoundJoin = (file: string, stated: 'from_columns'|'to_columns') => {
      const other = stated === 'from_columns' ? 'to_columns' : 'from_columns';
      return `[${file}] profile 'staging': relationship 'placed_by' sets ` +
          `'${stated}' without '${other}'; state both 'from_columns' and ` +
          "'to_columns' together";
    };

    // The report gives a profile's errors under that profile.
    test('when the push deploys another binding', async () => {
      writeScope({
        'commerce.yaml': commerce({targets: 1}),
        'commerce.profile.staging.yaml': STAGING,
      });
      const errors = incomplete('commerce.profile.staging.yaml');
      expect(await pushResult()).toEqual({code: 1, errors});
      expect(await profiles()).toBe(1);
      expect(rejects(profileSection('staging'))).toEqual(errors);
      expect(section(INLINE)).toEqual([]);
      logs.length = 0;
      expect(await profiles({printStore: true})).toBe(1);
      expect(logs).toEqual(errors.map(e => `Error: ${e}`));
    });

    // --print-store prints no store for a scope push refuses for a join that
    // covers no key, and gives push's errors.
    test('and --print-store refuses the scope with push\'s errors', async () => {
      writeScope({
        'commerce.yaml': withEmail(commerce({targets: 1})).replace(
            `    target: ${GRAPH}_prod\n`,
            `    target: ${GRAPH}_prod\n  - name: b\n    target: ${GRAPH}_b\n    profile: b\n`),
        'commerce.profile.a.yaml': withEmailProfile(profileFile('a')),
        'commerce.profile.b.yaml': joinOnEmail(withEmailProfile(profileFile('b'))),
      });
      const {code, errors} = await pushResult();
      expect(code).toBe(1);
      expect(await profiles({printStore: true})).toBe(1);
      expect(logs).toEqual(errors.map(e => `Error: ${e}`));
    });

    // 0.2.0-only: inherited qualifier-stripping check in completeness and
    // applyProfileSpec (resolve_profiles.ts:923-936, 3031-3039;
    // expression_checks.ts:862-876; loader.ts:500-506).
    test('when a profile file leaves an inherited field with no SQL', () =>
      withOssie03('0', async () => {
        writeScope({
          'commerce.yaml': PARTIES_02,
          'commerce.profile.prod.yaml': partiesProfile02(false),
        });
        const errors =
            [`[commerce.profile.prod.yaml] profile 'prod': ${NOTES_INHERITED}`];
        writeScope({'commerce.yaml': deploying02(PARTIES_02, 'prod')});
        expect(await pushResult()).toEqual({code: 1, errors});
        writeScope({'commerce.yaml': PARTIES_02});
        expect(await pushResult()).toEqual({code: 1, errors});
        expect(await profiles()).toBe(1);
        expect(rejects(profileSection('prod'))).toEqual(errors);
        expect(section(INLINE)).toEqual([]);
      }));

    // The model file's customer restates each field it inherits whose
    // expression reads a column. Push reports a broken hierarchy alone.
    test('when the model file leaves a subtype reading its parent\'s column', async () => {
      const unrestated = PARTIES.replace(/ {4}fields: .*\n$/, '');
      writeScope({
        'commerce.yaml': unrestated,
        'commerce.profile.prod.yaml': partiesProfile(),
      });
      const inherited = "entity 'customer' in model 'commerce' (commerce): " +
          "field 'id' is inherited from 'party', whose expression reads " +
          "column 'id' of that entity's table; restate it with an expression " +
          "for this entity's table.";
      writeScope({'commerce.yaml': deploying(unrestated, 'prod')});
      expect(await pushResult()).toEqual({code: 1, errors: [inherited]});
      writeScope({'commerce.yaml': unrestated});
      await expectReport({default: [inherited], prod: []});
      expect(await pushResult({deployment: false})).toEqual({code: 1, errors: [inherited]});
      writeScope({'commerce.yaml': unrestated.replace('[party]', '[party, ghost]')});
      expect(await pushResult()).toEqual({code: 1, errors: [expect.stringContaining(
          "entity 'customer' extends unknown entity 'ghost'")]});
      // A customer the model file gives no table has nothing to restate there.
      writeScope({
        'commerce.yaml': deploying(
            unrestated.replace(/ {4}source: .*\n(?=.*\n$)/, ''), 'prod'),
      });
      expect(await pushResult()).toEqual({code: 0, errors: []});
      // An expression on an abstract party gets only the abstract error.
      writeScope({
        'commerce.yaml': unrestated.replace(/ {4}source: .*\n.*\n/, '    abstract: true\n'),
        'commerce.profile.prod.yaml':
            `name: prod\nentities:\n${prodEntity('customer', 'id')}    fields_exclude: [notes]\n`,
      });
      expect(await pushResult()).toEqual({code: 1, errors: [
        "entity 'party' in model 'commerce' (commerce) is abstract, so its field 'id' cannot " +
            'carry an expression; bind it on each concrete subtype instead.']});
    });

    // The model file's join fields do not stand in for a side a named
    // profile leaves out. A profile that states one side gets the
    // completeness error from a push of any binding, from `kcmd profiles`
    // under the profile, and from the runtime.
    test('when a profile states one side of a join', async () => {
      const oneSide = (columns: string) => profileFile('staging').replace(
          /relationships:[\s\S]*/,
          `relationships:\n  - {name: placed_by, ${columns}}\n`);
      const cases: Array<[string, string, 'from_columns'|'to_columns']> = [
        [commerce(), 'from_columns: [p_customer, p_id]', 'from_columns'],
        [commerce({joined: false}), 'to_columns: [c_id]', 'to_columns'],
        [commerce(), 'to_columns: [c_id]', 'to_columns'],
      ];
      for (const [model, columns, stated] of cases) {
        const error = halfBoundJoin('commerce.profile.staging.yaml', stated);
        const expected = {columns, code: 1, errors: [error]};
        for (const text of [deploying(model, 'staging'), model]) {
          writeScope({
            'commerce.yaml': text,
            'commerce.profile.staging.yaml': oneSide(columns),
          });
          expect({columns, ...await pushResult()}).toEqual(expected);
        }
        expect(await profiles()).toBe(1);
        expect(rejects(profileSection('staging'))).toEqual([error]);
        expect(section(INLINE)).toEqual([]);
        logs.length = 0;
        errs.length = 0;
        expect(await createSemanticRuntimes({profile: 'staging', ctx: CTX}))
            .toEqual({error});
      }
    });

    // The rules push leaves out for the profile it applies still run on
    // every other profile.
    test('and checks every rule on a profile the push does not apply', async () => {
      writeScope({
        'commerce.yaml': deploying(commerce(), 'a'),
        'commerce.profile.a.yaml': profileFile('a'),
        'commerce.profile.b.yaml': profileFile('b', 'c_unknown'),
      });
      expect(await pushResult()).toEqual({
        code: 1,
        errors: [
          "[commerce.profile.b.yaml] profile 'b': entity 'customer': " +
              "primary_key names 'c_unknown', which is not a field of " +
              "'customer'; keys and join columns name fields",
        ],
      });
    });

    // 0.2.0-only: sibling-field dependency check on inherited fields
    // (resolve_profiles.ts:3676-3713, 4319-4321). In 0.3.0 field expressions
    // read backing-table columns and fieldDependencies returns [].
    describe('and reads the binding of an inherited field that inheritance keeps', () => {
      const model = (rootB: string, midB: string) => `version: "0.2.0.dev0/google"
semantic_model:
  - name: commerce
    entities:
      - name: root
        source: ${BQ('dev', 'root')}
        primary_key: [r_id]
        fields:
          - { name: a, expression: col_a }
          - { name: b, expression: "${rootB}" }
      - name: mid
        extends: [root]
        source: ${BQ('dev', 'mid')}
        primary_key: [m_id]
        fields:
          - { name: a, expression: mid_a }
          - { name: b, expression: "${midB}" }
      - name: leaf
        extends: [root, mid]
        source: ${BQ('dev', 'leaf')}
        primary_key: [l_id]
        fields:
          - { name: a, expression: leaf_a }
`;
      const scope = (rootB: string, midB: string, deploy?: string) => ({
        'commerce.yaml': deploy ? deploying02(model(rootB, midB), deploy) :
                                  model(rootB, midB),
        'commerce.profile.prod.yaml': `name: prod\nentities:\n` +
            prodEntity('root', 'r_id', col02('a', 'col_a')) +
            prodEntity('mid', 'm_id', col02('a', 'mid_a')) +
            `${prodEntity('leaf', 'l_id')}    fields_exclude: [a]\n`,
      });

      test('when the kept binding reads the excluded field', () =>
        withOssie03('0', async () => {
          const errors = [
            "[commerce.profile.prod.yaml] profile 'prod': field 'leaf.b' " +
                "depends on 'leaf.a', which this profile excludes; add 'b' " +
                "to the 'fields_exclude' of entity 'leaf', or rebind it",
          ];
          for (const deploy of [undefined, 'prod']) {
            writeScope(scope('1', 'mid.a + 1', deploy));
            expect({deploy, ...await pushResult()})
                .toEqual({deploy, code: 1, errors});
          }
        }));

      test('when only a nearer ancestor\'s binding reads it', () =>
        withOssie03('0', async () => {
          for (const deploy of [undefined, 'prod']) {
            writeScope(scope('root.a + 1', '1', deploy));
            expect({deploy, ...await pushResult()})
                .toEqual({deploy, code: 0, errors: []});
          }
        }));
    });

    // Profile b overrides purchase's key field while keeping the same key shape.
    test('and still pushes when they are complete', async () => {
      writeScope({
        'commerce.yaml': commerce({targets: 1}),
        'commerce.profile.a.yaml': profileFile('a'),
        'commerce.profile.b.yaml':
            profileFile('b').replace('[p_id]', '[p_customer]'),
      });
      expect(await pushResult()).toEqual({code: 0, errors: []});
    });

    // Profile b states a key of two fields for purchase, whose key in the
    // model file has one.
    test('and refuses a profile whose key shape differs from the model file', async () => {
      writeScope({
        'commerce.yaml': commerce({targets: 1}),
        'commerce.profile.a.yaml': profileFile('a'),
        'commerce.profile.b.yaml':
            profileFile('b').replace('[p_id]', '[p_id, p_customer]'),
      });
      expect(await pushResult()).toEqual({
        code: 1,
        errors: [
          "[commerce.profile.b.yaml] profile 'b': entity 'purchase' " +
              'primary_key lists 2 fields, and the model file\'s lists 1; ' +
              "a profile's keys must keep the model file's key shape",
        ],
      });
    });

    // 0.2.0-only: empty unique_keys entry counts as none and a keyless model
    // entity allows a profile key (loader.ts:1224-1226;
    // resolve_profiles.ts:3250-3269). In 0.3.0 unique_keys: [[]] is rejected
    // at load time.
    test('and counts an empty unique key as none', () =>
      withOssie03('0', async () => {
        const model = `version: "0.2.0.dev0/google"
semantic_model:
  - name: commerce
    entities:
      - name: customer
        source: ${BQ('dev', 'customer')}
        primary_key: [c_id]
        fields:
          - { name: c_id, expression: c_id }
      - name: purchase
        source: ${BQ('dev', 'purchase')}
        unique_keys: [[]]
        fields:
          - { name: p_id, expression: p_id }
    relationships:
      - name: placed_by
        from: purchase
        to: customer
        from_columns: [p_customer]
        to_columns: [c_id]
`;
        const profile = `name: a
entities:
  - name: customer
    source: ${BQ('prod', 'customer')}
    primary_key: [c_id]
    fields: [{ name: c_id, expression: c_id }]
  - name: purchase
    source: ${BQ('prod', 'purchase')}
    primary_key: [p_id]
    fields: [{ name: p_id, expression: p_id }]
relationships:
  - name: placed_by
    from_columns: [p_customer]
    to_columns: [c_id]
`;
        for (const text of [model, deploying02(model, 'a')]) {
          writeScope({
            'commerce.yaml': text,
            'commerce.profile.a.yaml': profile,
          });
          expect(await pushResult()).toEqual({code: 0, errors: []});
        }
      }));

    // Push warns about the SQL it cannot read in the model it deploys, so a
    // profile's check warns only about the SQL the profile writes.
    test('and warns once for each SQL text the parser cannot read', async () => {
      writeScope({
        'commerce.yaml': `${commerce()}metrics:
  - name: bad
    entity: purchase
    expression: ${ansi('"SUM(purchase.p_id"')}
`,
        'commerce.profile.a.yaml': profileFile('a'),
        'commerce.profile.b.yaml': profileFile('b').replace(
            `expression: ${ansi('c_id')}`, `expression: ${ansi('"LOWER(c_id"')}`),
      });
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      expect(await pushResult()).toEqual({code: 0, errors: []});
      const unread = warn.mock.calls.map(c => String(c[0]))
                         .filter(w => w.includes('could not read'));
      expect(unread).toEqual([
        expect.stringContaining("profile 'b': kcmd could not read the SQL of " +
                                "field 'customer.c_id'"),
        expect.stringContaining("metric 'bad'"),
      ]);
    });

    // Push reads each dialect entry of the model file in its own dialect, as
    // the check of an AlloyDB profile reads the ALLOYDB one, so push alone
    // warns that it cannot read that entry.
    test('and warns once for a model file entry in another dialect that the parser cannot read', async () => {
      writeScope({
        'commerce.yaml': commerce().replace(
            `      - { name: c_id, expression: ${ansi('c_id')} }\n`,
            `      - { name: c_id, expression: ${ansi('c_id')} }\n` +
                '      - name: c_name\n' +
                '        expression:\n' +
                '          nonportable_dialects:\n' +
                '            - { dialect: BIGQUERY, expression: c_id }\n' +
                '            - { dialect: ALLOYDB, expression: "LOWER(c_id" }\n'),
        'commerce.profile.alloy.yaml': onAlloy(profileFile('alloy')),
      });
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      expect(await pushResult()).toEqual({code: 0, errors: []});
      const unread = warn.mock.calls.map(c => String(c[0]))
                         .filter(w => w.includes('could not read'));
      expect(unread).toEqual([
        expect.stringContaining(
            "field 'customer.c_name' in model 'commerce' (commerce): kcmd " +
            "could not read its 'ALLOYDB' SQL"),
      ]);
    });

    // Actions are out of scope for the preview, so a `sql` executor in the
    // model file still fails only a push that applies a profile.
    test('but leaves actions to a push that applies the profile', async () => {
      const model = `${commerce()}actions:
  - name: refund
    executor:
      sql:
        statements:
          - UPDATE purchase SET p_id = p_id WHERE p_id = @order
    parameters:
      - {name: order, type: Integer}
    affects:
      - {concept: purchase, operation: modify}
`;
      writeScope({
        'commerce.yaml': model,
        'commerce.profile.prod.yaml': profileFile('prod'),
      });
      expect(await pushResult()).toEqual({code: 0, errors: []});
      writeScope({'commerce.yaml': deploying(model, 'prod')});
      expect((await pushResult()).errors).toEqual(
          [expect.stringContaining("declares a 'sql' executor")]);
    });

    // The comparison skips what push's key check or the completeness check
    // reports.
    test('and reports each key and join problem at most once', async () => {
      const model = () => joinOnEmail(withEmail(commerce({targets: 1})));
      const unknown = (binding: string, entity = 'purchase') =>
          `model 'commerce' (${binding}): entity '${entity}' extends unknown ` +
          "entity 'nope'; it is not defined in the model. Checks that need " +
          'the resolved model are skipped until this is fixed.';
      const file = 'commerce.profile.staging.yaml';
      const cases: Array<
          [string, Record<string, string>, Record<string, string[]>]> = [
        ['the model file alone', {'commerce.yaml': model()},
         {model: [own('commerce', 'c_email')]}],
        ['a profile with a half-bound join, so push checks the model file\'s', {
          'commerce.yaml': model(),
          [file]: withEmailProfile(profileFile('staging')).replace(
              /relationships:[\s\S]*/,
              'relationships:\n  - {name: placed_by, from_columns: [p_customer]}\n'),
        }, {
          model: [own('commerce', 'c_email')],
          staging: [halfBoundJoin(file, 'from_columns')],
        }],
        ['profile a\'s own join', {
          'commerce.yaml': deploying(withEmail(commerce()), 'a'),
          'commerce.profile.a.yaml': joinOnEmail(withEmailProfile(profileFile('a'))),
        }, {a: [compared('a', 'c_email')]}],
        // Keys and join fields resolve by field name, so binding c_id to
        // "c_id" in AlloyDB changes nothing.
        ['an AlloyDB field named like the key bound to "c_id"', {
          'commerce.yaml': commerce(),
          'commerce.profile.x.yaml': onAlloy(profileFile('x')).replace(
              `{ name: c_id, expression: ${ansi('c_id')} }`,
              '{ name: c_id, expression: { nonportable_dialects: [{ dialect: ' +
                  'ALLOYDB, expression: \'"c_id"\' }] } }'),
        }, {x: []}],
        ['purchase extends an unknown entity, and a join to customer is still compared', {
          'commerce.yaml': deploying(withEmail(commerce()).replace(
              '  - name: purchase\n', '  - name: purchase\n    extends: [nope]\n'), 'a', 'b'),
          'commerce.profile.a.yaml': withEmailProfile(profileFile('a')),
          'commerce.profile.b.yaml': joinOnEmail(withEmailProfile(profileFile('b'))),
        }, {
          model: [unknown('commerce', 'purchase')],
          a: [],
          b: [compared('b', 'c_email')],
        }],
      ];
      for (const [label, files, sections] of cases) {
        fs.rmSync(path.join(dir, 'catalog'), {recursive: true, force: true});
        writeScope(files);
        if (label.includes('AlloyDB')) {
          const warn = spyOn(console, 'warn').mockImplementation(() => {});
          warn.mockClear();
          await expectReport(sections, label);
          expect(warn.mock.calls.map(c => c.join(' '))
                     .filter(w => w.includes('placed_by')))
              .toEqual([]);
        } else {
          await expectReport(sections, label);
        }
      }
    });

    // Actions are out of scope for the preview, so the actions of a profile
    // file the push does not apply are not read.
    test('and leaves the actions of a profile it does not apply unread', async () => {
      writeScope({
        'commerce.yaml': commerce(),
        'commerce.profile.a.yaml': profileFile('a') +
            'actions:\n  - name: refund\n    executor: {bogus: {}}\n',
      });
      expect(await pushResult()).toEqual({code: 0, errors: []});
      writeScope({'commerce.yaml': deploying(commerce(), 'a')});
      expect((await pushResult()).errors).toEqual(
          [expect.stringContaining("action 'refund'")]);
    });

    // Push checks the model file's own bindings whichever profile a
    // deployment applies, so it warns once about the model file's text of a
    // field that profile rebinds, and another profile's check, which keeps
    // that text, does not warn again.
    test('and warns about the model file SQL the applied profile replaces', async () => {
      writeScope({
        'commerce.yaml': deploying(commerce().replace(
            `      - { name: c_id, expression: ${ansi('c_id')} }\n`,
            `      - { name: c_id, expression: ${ansi('c_id')} }\n` +
                `      - { name: c_code, expression: ${ansi('"LOWER(c_id"')} }\n`), 'a'),
        'commerce.profile.a.yaml': profileFile('a').replace(
            `expression: ${ansi('c_id')} }`,
            `$&, { name: c_code, expression: ${ansi('c_id')} }`),
        'commerce.profile.b.yaml': profileFile('b'),
      });
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      expect(await pushResult()).toEqual({code: 0, errors: []});
      const unread = warn.mock.calls.map(c => String(c[0]))
                         .filter(w => w.includes('could not read'));
      expect(unread).toEqual([
        "Warning: field 'customer.c_code' in model 'commerce' (commerce): " +
            'kcmd could not read its SQL, so the fields it reads were not ' +
            'checked.',
      ]);
    });

    // The same holds for a redeclared field the applied profile excludes.
    test('and warns about the model file SQL of a redeclared field the applied profile excludes', async () => {
      writeScope({
        'commerce.yaml': deploying(`version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: party
    abstract: true
    fields:
      - { name: id }
      - { name: code }
  - name: customer
    extends: [party]
    source: ${BQ('dev', 'customer')}
    primary_key: [id]
    fields:
      - { name: id, expression: ${ansi('c_id')} }
      - { name: code, expression: ${ansi('"LOWER(c_id"')} }
`, 'a'),
        'commerce.profile.a.yaml': `name: a\nentities:\n${
            prodEntity('customer', 'id', col('id', 'c_id'))}    fields_exclude: [code]\n`,
        'commerce.profile.b.yaml':
            `name: b\nentities:\n${prodEntity('customer', 'id', col('id', 'c_id'))}`,
      });
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      expect(await pushResult()).toEqual({code: 0, errors: []});
      const unread = warn.mock.calls.map(c => String(c[0]))
                         .filter(w => w.includes('could not read'));
      expect(unread).toEqual([
        "Warning: field 'customer.code' in model 'commerce' (commerce): kcmd " +
            'could not read its SQL, so the fields it reads were not checked.',
      ]);
    });

    // A file with a `semantic_model` key uses the legacy wrapper, which push
    // no longer reads.
    test('and reports a file that uses the legacy wrapper', async () => {
      writeScope({
        'commerce.yaml': commerce(),
        'commerce.profile.staging.yaml': 'name: staging\nsemantic_model: []\n',
      });
      expect(await pushResult()).toEqual({
        code: 1,
        errors: [
          "Profile file 'commerce.profile.staging.yaml' uses the legacy " +
              "'semantic_model:' wrapper, which is no longer supported. " +
              'Write its entities, entities_exclude, relationships, ' +
              'metrics_exclude and ' +
              "actions at the top level, beside 'name: staging', and drop " +
              "any 'version' line. Move any 'deployment_target' to the " +
              "model file as the 'target' of an entry under 'deployments:' " +
              "with 'name: staging' and 'profile: staging'.",
        ],
      });
    });

    // Push prepares each deployment's binding, and each one checks every
    // profile file.
    test('and warns once about a profile when a push prepares several bindings', async () => {
      writeScope({
        'commerce.yaml': deploying(commerce(), 'a1', 'a2'),
        'commerce.profile.a1.yaml': profileFile('a1'),
        'commerce.profile.a2.yaml': profileFile('a2'),
        'commerce.profile.b.yaml': profileFile('b').replace(
            `expression: ${ansi('c_id')}`, `expression: ${ansi('"LOWER(c_id"')}`),
      });
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      expect(await pushResult()).toEqual({code: 0, errors: []});
      const unread = warn.mock.calls.map(c => String(c[0])).filter(
          w => w.includes("profile 'b': kcmd could not read"));
      expect(unread).toHaveLength(1);
    });

    // A model in which customer and supplier extend the abstract party, and
    // supplier binds code to a constant. Unless `partner` is false, partner
    // extends both. `more` is added at the end.
    const parties = (more = '', partner = true) => `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: party
    abstract: true
    fields:
      - { name: code, datatype: String }
  - name: customer
    extends: [party]
    source: ${BQ('dev', 'customer')}
    primary_key: [c_id]
    fields:
      - { name: c_id, expression: ${ansi('c_id')} }
  - name: supplier
    extends: [party]
    source: ${BQ('dev', 'supplier')}
    primary_key: [s_id]
    fields:
      - { name: s_id, expression: ${ansi('s_id')} }
      - { name: code, expression: ${ansi(`"'S'"`)} }
${partner ? `  - name: partner
    extends: [customer, supplier]
    source: ${BQ('dev', 'partner')}
    primary_key: [p_id]
    fields:
      - { name: p_id, expression: ${ansi('p_id')} }
      - { name: c_id, expression: ${ansi('c_id')} }
      - { name: s_id, expression: ${ansi('s_id')} }
` : ''}${more}`;
    // Profile prod for parties: customer, which binds code itself, and supplier.
    const PARTIES_PROD = `name: prod\nentities:\n` +
        prodEntity('customer', 'c_id', col('c_id'), col('code', `"'C'"`)) +
        prodEntity('supplier', 's_id', col('s_id'));
    const PARTNER_PROD = prodEntity('partner', 'p_id', col('p_id'), col('c_id'), col('s_id'));

    // Push reports one broken hierarchy at a time. While the model file's
    // does not resolve, push reports that alone. The break a profile file
    // adds shows once the model file is fixed.
    test('and reports a profile that breaks the hierarchy once the model file resolves', async () => {
      const model = (shopExtends: string) => parties(`  - name: shop
${shopExtends}    source: ${BQ('dev', 'shop')}
    primary_key: [sh_id]
    fields:
      - { name: sh_id, expression: ${ansi('sh_id')} }
`);
      const prod = PARTIES_PROD + PARTNER_PROD + prodEntity('shop', 'sh_id', col('sh_id'));
      writeScope({
        'commerce.yaml': model('    extends: [ghost]\n'),
        'commerce.profile.prod.yaml': prod,
      });
      expect(await pushResult()).toEqual({
        code: 1,
        errors: [expect.stringContaining(
            "entity 'shop' extends unknown entity 'ghost'")],
      });
      writeScope({'commerce.yaml': model('')});
      expect(await pushResult()).toEqual({
        code: 1,
        errors: [expect.stringContaining(
            "[commerce.profile.prod.yaml] profile 'prod': entity 'partner' " +
            "inherits field 'code' from 'customer' and from 'supplier'")],
      });
    });

    // A profile that binds an inherited field on two unrelated branches
    // breaks the hierarchy. The rest of the profile is still checked.
    test('and checks the rest of a profile that breaks the hierarchy', async () => {
      writeScope({'commerce.yaml': parties(), 'commerce.profile.prod.yaml': PARTIES_PROD});
      const conflict = "entity 'partner' inherits field 'code' from " +
          "'customer' and from 'supplier'";
      const noSource = "[commerce.profile.prod.yaml] profile 'prod': entity " +
          "'partner' has no source in this profile";
      const bare = await pushResult();
      expect(bare).toEqual({
        code: 1,
        errors: [
          expect.stringContaining(
              `[commerce.profile.prod.yaml] profile 'prod': ${conflict}`),
          noSource,
        ],
      });
      writeScope({'commerce.yaml': deploying(parties(), 'prod')});
      expect(await pushResult()).toEqual(bare);
      writeScope({'commerce.yaml': parties()});
      expect(await profiles()).toBe(1);
      expect(rejects(profileSection('prod'))).toEqual(bare.errors);
      expect(section(INLINE)).toEqual([]);
    });

    // 0.2.0-only: inherited qualifier-stripping check (#516) runs after the
    // hierarchy resolves (resolve_profiles.ts:923-936, 3031-3039;
    // expression_checks.ts:862-876; loader.ts:500-506).
    test('and reports an inherited field with no SQL once, after the hierarchy resolves', () =>
      withOssie03('0', async () => {
        const parties02 = (partner: boolean) => `version: "0.2.0.dev0/google"
semantic_model:
  - name: commerce
    entities:
      - name: party
        abstract: true
        fields:
          - { name: code, datatype: String }
      - name: customer
        extends: [party]
        source: ${BQ('dev', 'customer')}
        primary_key: [c_id]
        fields:
          - { name: c_id, expression: c_id }
          - { name: memo }
      - name: vip
        extends: [customer]
        source: ${BQ('dev', 'vip')}
        primary_key: [c_id]
        fields:
          - { name: c_id, expression: c_id }
      - name: supplier
        extends: [party]
        source: ${BQ('dev', 'supplier')}
        primary_key: [s_id]
        fields:
          - { name: s_id, expression: s_id }
          - { name: code, expression: supplier.s_id }
${partner ? `      - name: partner
        extends: [customer, supplier]
        source: ${BQ('dev', 'partner')}
        primary_key: [p_id]
        fields:
          - { name: p_id, expression: p_id }
          - { name: c_id, expression: c_id }
          - { name: s_id, expression: s_id }
` : ''}`;
        const partnerProd02 = prodEntity('partner', 'p_id', col02('p_id'), col02('c_id'), col02('s_id'));
        const prod = (partner: boolean) => `name: prod\nentities:\n` +
            prodEntity('customer', 'c_id', col02('c_id'), col02('code', 'c_code'),
                       col02('memo', '"customer.vip."')) +
            prodEntity('vip', 'c_id', col02('c_id'), col02('code', 'c_code')) +
            prodEntity('supplier', 's_id', col02('s_id')) + (partner ? partnerProd02 : '');
        const inherited = "entity 'vip' inherits field 'memo': read on 'vip', " +
            "'expression' is only the qualifier 'vip.'; write the field's SQL";
        for (const deployed of [false, true]) {
          writeScope({
            'commerce.yaml': deployed ? deploying02(parties02(true), 'prod') : parties02(true),
            'commerce.profile.prod.yaml': prod(true),
          });
          const {code, errors} = await pushResult();
          expect({deployed, code, errors: errors.filter(e => e.includes("'memo'"))})
              .toEqual({deployed, code: 1, errors: []});
          expect({deployed, conflict: errors.filter(e => e.includes(
                      "inherits field 'code' from 'customer' and from 'supplier'")).length})
              .toEqual({deployed, conflict: 1});
        }
        const errors = [`[commerce.profile.prod.yaml] profile 'prod': ${inherited}`];
        writeScope({
          'commerce.yaml': deploying02(parties02(false), 'prod'),
          'commerce.profile.prod.yaml': prod(false),
        });
        expect(await pushResult()).toEqual({code: 1, errors});
        writeScope({'commerce.yaml': parties02(false)});
        expect(await pushResult()).toEqual({code: 1, errors});
        expect(await profiles()).toBe(1);
        expect(rejects(profileSection('prod'))).toEqual(errors);
        expect(section(INLINE)).toEqual([]);
      }));

    // Push's own check of the SQL it reads stands down when the model file's
    // hierarchy does not resolve. The profile check then reads what the
    // fields of the profile push applies read, and warns about the SQL it
    // cannot read for every profile.
    test('and checks what push leaves out when the hierarchy does not resolve', async () => {
      const model = `${withEmail(commerce()).replace(
          '  - name: customer\n',
          '  - name: customer\n    extends: [person]\n')}metrics:
  - name: bad
    entity: purchase
    expression: ${ansi('"SUM(purchase.p_id"')}
`;
      const reads = "[commerce.profile.a.yaml] profile 'a': field " +
          "'customer.c_email' references entity 'purchase' in its 'ANSI_SQL' " +
          "expression; a field expression may only read columns of its own " +
          "entity's table";
      const unknown = "entity 'customer' extends unknown entity 'person'";
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      const unread = () => warn.mock.calls.map(c => String(c[0]))
                               .filter(w => w.includes('could not read'));
      for (const deployed of [false, true]) {
        writeScope({
          'commerce.yaml': deployed ? deploying(model, 'a') : model,
          'commerce.profile.a.yaml': withEmailProfile(profileFile('a')).replace(
              `expression: ${ansi('c_email')}`, `expression: ${ansi('purchase.p_id')}`),
        });
        warn.mockClear();
        expect({deployed, ...await pushResult()}).toEqual({
          deployed,
          code: 1,
          errors: [reads, expect.stringContaining(unknown)],
        });
        expect(unread()).toEqual([
          "Warning: [commerce.profile.a.yaml] profile 'a': kcmd could not " +
              "read the SQL of metric 'bad', so the fields it reads were " +
              'not checked',
        ]);
      }
    });

    // A deployed BigQuery profile cannot run a metric written only in a vendor dialect.
    test('and rejects a vendor-only metric for a BigQuery profile', async () => {
      writeScope({
        'commerce.yaml': `${deploying(commerce(), 'prod')}metrics:
  - name: positive_spend
    entity: purchase
    expression:
      nonportable_dialects:
        - { dialect: SNOWFLAKE, expression: "SUM(IFF(purchase.p_id > 0, purchase.p_id, 0))" }
`,
        'commerce.profile.prod.yaml': profileFile('prod'),
      });
      expect(await pushResult()).toEqual({
        code: 1,
        errors: [
          "[commerce.profile.prod.yaml] profile 'prod': metric " +
              "'positive_spend' has no expression for BIGQUERY or ANSI_SQL, " +
              "and this profile's sources are BIGQUERY; give it one, add " +
              "one with 'kcmd import <file> --input first-party --flavor " +
              "google --transpile', or add it to 'metrics_exclude'",
        ],
      });
    });

    // The import the advice suggests stops on a metric with no entity whose
    // text reaches no entity, so the profile's error names that error last.
    test('and names the import\'s first error for a vendor-only metric with no entity', async () => {
      writeScope({
        'commerce.yaml': `${deploying(commerce(), 'prod')}metrics:
  - name: purchases
    expression:
      nonportable_dialects:
        - { dialect: SNOWFLAKE, expression: "IFF(TRUE, COUNT(*), 0)" }
`,
        'commerce.profile.prod.yaml': profileFile('prod'),
      });
      expect((await pushResult()).errors).toContain(
          "[commerce.profile.prod.yaml] profile 'prod': metric 'purchases' " +
              'has no expression for BIGQUERY or ANSI_SQL, and this ' +
              "profile's sources are BIGQUERY; give it one, add it to " +
              "'metrics_exclude', or add one with 'kcmd import <file> --input " +
              "first-party --flavor google --transpile' after fixing this: " +
              "metric 'purchases': its expression reaches no declared entity; " +
              "set 'entity' on the metric, or scope its expression to one entity");
    });

    // A profile file push cannot read gives one error, which names the file,
    // whichever binding the push deploys.
    test('and names the profile file in an error, whichever binding the push deploys', async () => {
      writeScope({
        'commerce.yaml': commerce(),
        'commerce.profile.prod.yaml':
            `version: "0.3.0.dev0/google"\n${profileFile('prod')}`,
      });
      const errors = [
        "[commerce.profile.prod.yaml] profile 'prod' sets 'version'; a " +
            'profile file takes its version from the model file beside it, ' +
            'so remove the line',
      ];
      expect(await pushResult()).toEqual({code: 1, errors});
      writeScope({'commerce.yaml': deploying(commerce(), 'prod')});
      expect(await pushResult()).toEqual({code: 1, errors});
      writeScope({'commerce.yaml': commerce()});
      expect(await profiles()).toBe(1);
      expect(rejects(profileSection('prod'))).toEqual(errors);
      expect(section(INLINE)).toEqual([]);
    });

    // Profile checks read a source written as a GCP resource name for its
    // database and for its dialect: an unapplied profile still refuses cross-
    // database bindings and warns on missing target-dialect text, while a
    // deployed profile refuses missing target-dialect text.
    test('and reads a source written as a resource name for its database and dialect', async () => {
      const table = (db: string, name: string) =>
          `spanner.googleapis.com/projects/acme/instances/prod/databases/${
              db}/tables/${name}`;
      const ops = (customer: string, purchase: string) =>
          profileFile('ops')
              .replace(BQ('prod', 'customer'), customer)
              .replace(BQ('prod', 'purchase'), purchase);
      writeScope({
        'commerce.yaml': commerce(),
        'commerce.profile.ops.yaml': ops(
            table('commerce', 'Customer'), table('commerce', 'Purchase')),
      });
      expect(await pushResult()).toEqual({code: 0, errors: []});

      writeScope({
        'commerce.yaml': commerce(),
        'commerce.profile.ops.yaml': ops(
            table('commerce', 'Customer'), table('other', 'Purchase')),
      });
      expect(await pushResult()).toEqual({
        code: 1,
        errors: [
          "[commerce.profile.ops.yaml] profile 'ops' binds entities in more " +
              "than one database ('customer', 'purchase'); a profile reads " +
              'from one system a single query can reach',
        ],
      });

      const bqOnSpanner =
          ops(table('commerce', 'Customer'), table('commerce', 'Purchase'))
              .replace(`{ name: c_id, expression: ${ansi('c_id')} }`,
                       '{ name: c_id, expression: { nonportable_dialects: [{ dialect: ' +
                           'BIGQUERY, expression: c_id }] } }');
      const missingSpanner =
          "[commerce.profile.ops.yaml] profile 'ops': field 'customer.c_id' " +
          "has no expression for SPANNER or ANSI_SQL, and this profile's " +
          'sources are SPANNER; give it one';
      writeScope({
        'commerce.yaml': commerce(),
        'commerce.profile.ops.yaml': bqOnSpanner,
      });
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      warn.mockClear();
      expect(await pushResult()).toEqual({code: 0, errors: []});
      expect(warn.mock.calls.map(c => c.join(' '))).toContain(
          `Warning: ${missingSpanner}`);

      writeScope({
        'commerce.yaml': deploying(commerce(), 'ops').replace(
            `${GRAPH}_ops`, `${SPANNER_DB}/graphs/commerce`),
        'commerce.profile.ops.yaml': bqOnSpanner,
      });
      expect(await pushResult()).toEqual({
        code: 1,
        errors: [missingSpanner],
      });
    });

    // A source the loader's reader rejects names no database, so its
    // entity's fields are not held to the dialect of the profile's other
    // sources. Push reports the source alone here, with no missing-dialect
    // error or warning, as a push that selects the profile does.
    test('and reports a source the reader rejects alone', async () => {
      const spanner = (name: string) =>
          'spanner.googleapis.com/projects/acme/instances/prod/databases/' +
          `commerce/tables/${name}`;
      for (const rejected of ['snowflake:acct.db.public.customer', 'acme.prod.customer']) {
        const badProfile =
            profileFile('ops')
                .replace(BQ('prod', 'customer'), rejected)
                .replace(BQ('prod', 'purchase'), spanner('Purchase'))
                .replace(`{ name: c_id, expression: ${ansi('c_id')} }`,
                         '{ name: c_id, expression: { nonportable_dialects: [{ dialect: ' +
                             'BIGQUERY, expression: c_id }] } }');
        writeScope({
          'commerce.yaml': commerce(),
          'commerce.profile.ops.yaml': badProfile,
        });
        const warn = spyOn(console, 'warn').mockImplementation(() => {});
        warn.mockClear();
        const {code, errors} = await pushResult();
        expect({rejected, code, errors}).toEqual({
          rejected,
          code: 1,
          errors: [expect.stringContaining(
              "[commerce.profile.ops.yaml] profile 'ops': entity 'customer': ")],
        });
        expect(warn.mock.calls.map(c => c.join(' '))
                   .filter(w => w.includes('has no expression for')))
            .toEqual([]);
      }
    });

    // A vanilla model carries its profiles in a GOOGLE block. Push checks
    // each one as it checks a profile file, and an error names the model
    // document, since a block profile has no file of its own.
    describe('in a vanilla model\'s GOOGLE block', () => {
      // commerce() as a vanilla document whose GOOGLE block lists `profiles`
      // and optional `deployments`.
      function vanilla(
          profiles: object[],
          {deploy, deployments: customDeployments}:
              {deploy?: string; deployments?: object[]} = {}): string {
        const sql = (column: string) =>
            `{nonportable_dialects: [{dialect: ANSI_SQL, expression: ${column}}]}`;
        const deployments = customDeployments ?? (deploy ?
            [{name: deploy, target: `${GRAPH}_${deploy}`, profile: deploy}] :
            undefined);
        const data = deployments ? {profiles, deployments} : {profiles};
        return `version: "0.3.0.dev0"
name: commerce
nonportable_extensions:
  - vendor_name: GOOGLE
    data: ${JSON.stringify(data)}
datasets:
  - name: customer
    source: ${BQ('dev', 'customer')}
    primary_key: [c_id]
    fields:
      - name: c_id
        expression: ${sql('c_id')}
  - name: purchase
    source: ${BQ('dev', 'purchase')}
    primary_key: [p_id]
    fields:
      - name: p_id
        expression: ${sql('p_id')}
      - name: p_customer
        expression: ${sql('p_customer')}
relationships:
  - name: placed_by
    from: purchase
    to: customer
    from_columns: [p_customer]
    to_columns: [c_id]
`;
      }
      const ansiObj = (expression: string) =>
          ({nonportable_dialects: [{dialect: 'ANSI_SQL', expression}]});
      // A block profile that binds entity `name` to its table in `dataset`,
      // with the entity's key and key field plus any extra fields.
      const bound = (name: string, key: string, dataset = 'prod', extra: string[] = []) => ({
        name,
        source: BQ(dataset, name),
        primary_key: [key],
        fields: [key, ...extra].map(f => ({name: f, expression: ansiObj(f)})),
      });
      // A block profile that binds both entities to the prod tables and the
      // join between them, as profileFile does.
      const complete = (name: string) => ({
        name,
        entities: [bound('customer', 'c_id'), bound('purchase', 'p_id', 'prod', ['p_customer'])],
        relationships: [
          {name: 'placed_by', from_columns: ['p_customer'], to_columns: ['c_id']},
        ],
      });
      // A block profile that binds customer alone, as STAGING does.
      const staging = {
        name: 'staging',
        entities: [bound('customer', 'c_id', 'staging')],
      };

      test('fails a push when one leaves an entity without a source', async () => {
        writeScope({'commerce.yaml': vanilla([staging])});
        const errors = incomplete('commerce', 'dataset');
        expect(await pushResult()).toEqual({code: 1, errors});
        expect(await profiles()).toBe(1);
        expect(rejects(profileSection('staging'))).toEqual(errors);
        expect(section(INLINE)).toEqual([]);
      });

      test('still pushes when each is complete', async () => {
        for (const deploy of [undefined, 'a', 'b']) {
          writeScope({
            'commerce.yaml': vanilla([complete('a'), complete('b')], {deploy}),
          });
          expect({deploy, ...await pushResult()})
              .toEqual({deploy, code: 0, errors: []});
        }
      });

      // The model file's error names the text to fix, so a deployed block
      // profile that inherits the field unchanged gets no error of its own.
      // One that rebinds it, or is on another database, gets its own error. On
      // BigQuery that error suggests kcmd import --transpile, which rewrites
      // the block.
      test('reports a model file field with only a vendor text once', async () => {
        const withAmount = (profile: object, deployments: object[]) =>
            vanilla([profile], {deployments})
                .replace('expression: p_customer}]}\n',
                         p => `${p}      - ${amount('SNOWFLAKE', '"NVL(NULL, 0)"')}\n`);
        const bothBq = [
          {name: 'def', target: `${GRAPH}_def`},
          {name: 'prod', target: `${GRAPH}_prod`, profile: 'prod'},
        ];
        const bqAndSpanner = [
          {name: 'def', target: `${GRAPH}_def`},
          {name: 'prod', target: `${SPANNER_DB}/graphs/commerce`, profile: 'prod'},
        ];
        const error =
            modelNoText('purchase.amount').replace('entity', 'dataset') + hint('ossie');
        // Profile prod's error for amount on `dialect`, ending in `hint`.
        const blockError = (dialect: string, hint = '; give it one') =>
            "[commerce] profile 'prod': field 'purchase.amount' has no " +
            `expression for ${dialect} or ANSI_SQL, and this profile's ` +
            `sources are ${dialect}${hint}`;
        const rebound = complete('prod');
        rebound.entities[1].fields.push({
          name: 'amount',
          expression: {nonportable_dialects: [{dialect: 'SNOWFLAKE', expression: '"amount -"'}]},
        } as any);
        const onSpanner = {
          ...complete('prod'),
          entities: complete('prod').entities.map(
              e => ({...e, source: `${SPANNER_DB}/tables/${e.name}`})),
        };
        // On Spanner, the import the advice suggests stops on the profile's
        // error, in its own words.
        const afterSpanner = error.slice(0, -1) + " after fixing this: [commerce.yaml] " +
            blockError('SPANNER').replace('[commerce] ', '') + '.';
        for (const [label, profile, deployments, model, prod] of [
               ['inherited', complete('prod'), bothBq, error, []],
               ['rebound', rebound, bothBq, error, [blockError('BIGQUERY', hint('ossie').slice(0, -1))]],
               ['on Spanner', onSpanner, bqAndSpanner, afterSpanner, [blockError('SPANNER')]],
             ] as const) {
          writeScope({'commerce.yaml': withAmount(profile, [...deployments])});
          await expectReport({default: [model], prod: [...prod]}, label);
        }
      });

      // Push's own checks cover part of the profile it applies, so the
      // selected block profile reports each problem once.
      test('reports each problem of the selected one once', async () => {
        writeScope({'commerce.yaml': vanilla([staging], {deploy: 'staging'})});
        expect(await pushResult())
            .toEqual({code: 1, errors: incomplete('commerce', 'dataset')});
        expect(await profiles({profile: 'staging'})).toBe(1);
        expect(rejects(profileSection('staging')))
            .toEqual(incomplete('commerce', 'dataset'));

        // A source the reader rejects stops a push that applies the profile
        // before its checks run. A push of another binding gives the same
        // error.
        const unreadable = (deploy?: string) => vanilla([{
          ...complete('prod'),
          entities: [
            {...bound('customer', 'c_id'), source: 'not a source'},
            bound('purchase', 'p_id', 'prod', ['p_customer']),
          ],
        }], {deploy});
        writeScope({'commerce.yaml': unreadable('prod')});
        const selected = await pushResult();
        expect(selected).toEqual({
          code: 1,
          errors: [expect.stringContaining(
              "[commerce] profile 'prod': dataset 'customer': source " +
              "'not a source'")],
        });
        writeScope({'commerce.yaml': unreadable()});
        expect(await pushResult()).toEqual(selected);
      });

      // Actions are out of scope for the preview, so push checks a block
      // profile's actions against the model only when it applies the profile,
      // as for a profile file. The load still reads their shape.
      test('leaves the actions of one it does not apply unchecked', async () => {
        const withAction = (deploy?: string) => vanilla(
            [{...complete('a'), actions: [{name: 'refund', executor: null}]}],
            {deploy});
        writeScope({'commerce.yaml': withAction()});
        expect(await pushResult()).toEqual({code: 0, errors: []});
        writeScope({'commerce.yaml': withAction('a')});
        expect(await pushResult()).toEqual({
          code: 1,
          errors: ["[commerce] deployment 'a': profile 'a': action 'refund' " +
                   'is not in the logical model'],
        });
      });

      // As for a profile file, the model file's join fields do not stand in
      // for a side the block profile leaves out.
      test('gives one that states one side of a join the completeness error', async () => {
        for (const [columns, stated] of [
          [{from_columns: ['p_customer', 'p_id']}, 'from_columns'],
          [{to_columns: ['c_id']}, 'to_columns'],
        ] as const) {
          const error = halfBoundJoin('commerce', stated);
          writeScope({
            'commerce.yaml': vanilla([{
              ...complete('staging'),
              relationships: [{name: 'placed_by', ...columns}],
            }]),
          });
          const expected = {columns, code: 1, errors: [error]};
          expect({columns, ...await pushResult()}).toEqual(expected);
          expect(await profiles()).toBe(1);
          expect(rejects(profileSection('staging'))).toEqual([error]);
          expect(section(INLINE)).toEqual([]);
          logs.length = 0;
          errs.length = 0;
          expect(await createSemanticRuntimes({profile: 'staging', ctx: CTX}))
              .toEqual({error});
        }
      });

      test('checks one the push does not select', async () => {
        writeScope({
          'commerce.yaml': vanilla([complete('prod'), staging], {deploy: 'prod'}),
        });
        expect(await pushResult())
            .toEqual({code: 1, errors: incomplete('commerce', 'dataset')});
      });
    });
  });

  // Push judges each deployment that names no profile on the model file as
  // loaded, and `kcmd profiles` reports what push rejects.
  describe('push holds each deployment to the rules of its engine', () => {
    const OWN = "model 'commerce' (commerce) deployment 'prod' uses the " +
        "model file's own bindings, ";
    const noDeployment = {deployment: false};
    // `model`, a commerce() text, with `fields` added to purchase after p_id.
    const withFields = (model: string, ...fields: string[]) => model.replace(
        `{ name: p_id, expression: ${ansi('p_id')} }\n`,
        p => p + fields.map(f => `      - ${f}\n`).join(''));
    // commerce() with one deployment, `metric`, and `fields` on purchase.
    const withMetric = (metric: string, ...fields: string[]) =>
        `${withFields(commerce({targets: 1}), ...fields)}metrics:\n` +
        `  - ${metric}\n`;

    // Each unbound entity or relationship is reported once. No warning prints.
    test('rejects a deployment that uses incomplete inline bindings, on every push', async () => {
      const unbound = (left = "entity 'customer' without a source") =>
          `${OWN}which leave ${left}; a deployment needs every entity and ` +
          'relationship bound.';
      writeScope({'commerce.yaml': customerUnbound(commerce({targets: 1}))});
      expect(await pushResult()).toEqual({code: 1, errors: [unbound()]});

      writeScope({'commerce.yaml': commerce({targets: 1, joined: false})});
      const unjoined = await pushResult();
      expect(unjoined).toEqual({
        code: 1,
        errors: [unbound("relationship 'placed_by' without join fields")],
      });
      expect(await profiles()).toBe(1);
      expect(rejects(section(NO_PROFILES))).toEqual(unjoined.errors);

      writeScope({
        'commerce.yaml': customerUnbound(commerce({targets: 1, joined: false})),
        'commerce.profile.prod.yaml': profileFile('prod'),
      });
      expect(await pushResult(noDeployment)).toEqual({
        code: 1,
        errors: [unbound("entity 'customer' without a source and " +
                         "relationship 'placed_by' without join fields")],
      });
      expect(console.warn).not.toHaveBeenCalled();
    });

    // A push that fails this check prints nothing about what pruning leaves
    // out. An AlloyDB deployment reads a metric's ALLOYDB or ANSI_SQL text,
    // and builds no graph, so it needs only the fields its metrics read.
    test('rejects a deployment whose metric reads a field with no expression, as its engine reads the metric', async () => {
      // The error for `metric` reading `field`, which has no expression.
      const reads = (metric: string, field: string) =>
          `${OWN}under which metric '${metric}' reads field '${field}', which ` +
          'has no expression; a deployment needs every field its metrics ' +
          'read bound.';
      // The error for a graph deployment leaving `field` without one.
      const unbound = (field: string) =>
          `${OWN}which leave field '${field}' without an expression; a ` +
          'graph deployment needs every field of a concrete leaf entity ' +
          'bound. Give the field an expression, or use a named profile that ' +
          "lists it in 'fields_exclude'.";
      writeScope({
        'commerce.yaml': withMetric(
            `{ name: notes, expression: ${ansi('"COUNT(purchase.note)"')} }`,
            '{ name: note }'),
      });
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      const pushed = await pushResult();
      expect(warn.mock.calls.filter(c => c.join(' ').startsWith('Note:')))
          .toEqual([]);
      expect(pushed).toEqual({
        code: 1,
        errors: [unbound('purchase.note'), reads('notes', 'purchase.note')],
      });
      expect(await profiles()).toBe(1);
      expect(rejects(section(NO_PROFILES))).toEqual(pushed.errors);

      // The model on one AlloyDB database, where metric m's BigQuery and
      // AlloyDB texts each count a field of purchase.
      const db = 'alloydb.googleapis.com/projects/acme/locations/' +
          'us-central1/clusters/c/databases/commerce';
      const alloyDb = (bigQueryField: string, alloyDbField: string) =>
          withMetric(
              '{ name: m, expression: { nonportable_dialects: [{ dialect: BIGQUERY, ' +
                  `expression: "COUNT(purchase.${bigQueryField})" }, ` +
                  '{ dialect: ALLOYDB, ' +
                  `expression: "COUNT(purchase.${alloyDbField})" }] } }`,
              '{ name: note }')
              .replace(`${GRAPH}_prod`, db)
              .replaceAll(BQ('dev', ''), `${db}/schemas/public/tables/`);
      writeScope({'commerce.yaml': alloyDb('note', 'p_id')});
      expect(await pushResult(noDeployment)).toEqual({code: 0, errors: []});
      writeScope({'commerce.yaml': alloyDb('p_id', 'note')});
      expect(await pushResult(noDeployment))
          .toEqual({code: 1, errors: [reads('m', 'purchase.note')]});
    });

    // 0.2.0-only: transitive sibling-field dependency pruning cascades an
    // unbound field through sibling fields to a metric
    // (resolve_profiles.ts:213-241, 4319-4321; validate.ts:298-310).
    test('rejects a 0.2.0 deployment whose metric reads a field depending on an unbound sibling', () =>
      withOssie03('0', async () => {
        writeScope({
          'commerce.yaml': `version: "0.2.0.dev0/google"
semantic_model:
  - name: commerce
    deployments:
      - name: prod
        target: ${GRAPH}_prod
    entities:
      - name: customer
        source: ${BQ('dev', 'customer')}
        primary_key: [c_id]
        fields:
          - { name: c_id, expression: c_id }
      - name: purchase
        source: ${BQ('dev', 'purchase')}
        primary_key: [p_id]
        fields:
          - { name: p_id, expression: p_id }
          - { name: tax }
          - { name: net, expression: "purchase.tax + 1" }
          - { name: total, expression: "purchase.net * 2" }
    relationships:
      - name: placed_by
        from: purchase
        to: customer
        from_columns: [p_customer]
        to_columns: [c_id]
    metrics:
      - { name: m, expression: "SUM(purchase.total)" }
`,
        });
        expect(await pushResult()).toEqual({
          code: 1,
          errors: [
            `${OWN}which leave field 'purchase.tax' without an expression; a ` +
                'graph deployment needs every field of a concrete leaf entity ' +
                'bound. Give the field an expression, or use a named profile ' +
                "that lists it in 'fields_exclude'.",
            `${OWN}under which metric 'm' reads field 'purchase.total', which ` +
                'reads a field with no expression, directly or through other ' +
                'fields; a deployment needs every field its metrics read bound.',
          ],
        });
      }));

    // Deployed inline bindings refuse a field with no text for its entity's
    // source dialect; undeployed 0.3.0 inline bindings warn instead. A text
    // gets the transpile hint only when kcmd import --transpile can translate
    // it; an unparseable text gets no hint.
    test('rejects a field with no text for its entity\'s source dialect, and suggests kcmd import --transpile when it can translate it', async () => {
      writeScope({
        'commerce.yaml': commerce({targets: 1})
            .replace(`${GRAPH}_prod`, `${SPANNER_DB}/graphs/commerce`)
            .replaceAll(BQ('dev', ''), `${SPANNER_DB}/tables/`)
            .replace(`expression: ${ansi('p_id')} }`,
                     'expression: { nonportable_dialects: ' +
                     '[{ dialect: BIGQUERY, expression: p_id }] } }'),
      });
      const spanner = `${modelNoText('purchase.p_id', 'SPANNER')}; give it one.`;
      for (const opts of [{}, noDeployment]) {
        expect({opts, ...await pushResult(opts)})
            .toEqual({opts, code: 1, errors: [spanner]});
      }
      expect(await profiles()).toBe(1);
      expect(rejects(section(NO_PROFILES))).toEqual([spanner]);

      const missing = modelNoText('purchase.amount');
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      for (const targets of [0, 1]) {
        // The translator cannot read `amount +`, so no hint suggests it.
        for (const [dialect, text, end] of [
               ['SNOWFLAKE', 'amount', HINT],
               ['SNOWFLAKE', '"amount +"', '; give it one.'],
               ['SPANNER', 'amount', HINT],
             ]) {
          writeScope({
            'commerce.yaml':
                withFields(commerce({targets}), amount(dialect, text)),
          });
          warn.mockClear();
          const label = {targets, dialect, text};
          if (targets === 1) {
            expect({...label, ...await pushResult()})
                .toEqual({...label, code: 1, errors: [missing + end]});
          } else {
            expect({...label, ...await pushResult()})
                .toEqual({...label, code: 0, errors: []});
            expect(warn.mock.calls.map(c => String(c[0])))
                .toContain(`Warning: ${missing + end}`);
          }
        }
      }
    });

    // A BigQuery graph turns each metric into a measure. A vanilla model
    // anchors a metric in its GOOGLE block.
    test('rejects a BigQuery metric that cannot be a measure, and reports a keyless entity without a duplicate metric error, on push and in the report', async () => {
      const MEASURE = "model 'commerce' (commerce) deployment 'prod' targets " +
          'BigQuery, where metric ';
      writeScope({
        'commerce.yaml':
            withMetric(`{ name: spread, expression: ${ansi('"STDDEV(purchase.p_id)"')} }`),
      });
      const spread = `${MEASURE}'spread' cannot be a measure: it uses ` +
          'STDDEV, which BigQuery does not allow in a measure (SUM, AVG, ' +
          'COUNT, MIN, MAX).';
      expect(await pushResult()).toEqual({code: 1, errors: [spread]});
      expect(await profiles()).toBe(1);
      expect(rejects(section(NO_PROFILES))).toEqual([spread]);
      const block = (data: object) =>
          `nonportable_extensions: [{vendor_name: GOOGLE, data: ${
              JSON.stringify(data)}}]`;
      writeScope({
        'commerce.yaml': `version: "0.3.0.dev0"
name: commerce
${block({deployments: [{name: 'prod', target: `${GRAPH}_prod`}]})}
datasets:
  - name: purchase
    source: ${BQ('dev', 'purchase')}
    fields: [{name: p_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: p_id}]}}]
metrics:
  - name: n
    ${block({entity: 'purchase'})}
    expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: "COUNT(*)"}]}
`,
      });
      const keylessPurchase =
          "model 'commerce' (commerce) deployment 'prod' uses the model " +
          "file's own bindings, which leave dataset 'purchase' without a " +
          'primary_key; a BigQuery graph deployment needs a primary_key on ' +
          'every concrete leaf dataset. Declare primary_key on the dataset.';
      expect(await pushResult()).toEqual({
        code: 1,
        errors: [keylessPurchase],
      });
      expect(await profiles()).toBe(1);
      expect(rejects(section(NO_PROFILES))).toEqual([keylessPurchase]);
    });

    // Push warns and still pushes when the model file's own bindings are
    // incomplete and no deployment uses them. `kcmd profiles` prints the
    // warning under the default binding, unless it reports another profile.
    test('warns about incomplete inline bindings that no deployment uses, on push and in the report', async () => {
      const warned: string[] = [];
      spyOn(console, 'warn').mockImplementation((m: any) => {
        warned.push(String(m));
      });
      // The warnings printed since the last call.
      const newWarnings = () => warned.splice(0);
      const left = "the model file leaves entity 'customer' without a source";
      const NON_EXECUTABLE = "model 'commerce' (commerce) is non-executable: " +
          `${left}, and the model declares no named profile. It cannot be ` +
          'queried until it is bound.';
      const NO_DEFAULT = "model 'commerce' (commerce) has an unbound " +
          `'default' profile: ${left}. It cannot be queried through 'default'.`;
      const reported = (w: string) => [`  profile 'default': warning: ${w}`];
      writeScope({'commerce.yaml': commerce()});
      expect(await pushResult()).toEqual({code: 0, errors: []});
      expect(await profiles()).toBe(0);
      expect(newWarnings()).toEqual([]);
      writeScope({'commerce.yaml': customerUnbound(commerce())});
      for (const opts of [{}, noDeployment]) {
        expect(await pushResult(opts)).toEqual({code: 0, errors: []});
        expect(newWarnings()).toEqual([`Warning: ${NON_EXECUTABLE}`]);
      }
      expect(await profiles()).toBe(0);
      expect(newWarnings()).toEqual(reported(NON_EXECUTABLE));
      writeScope({'commerce.profile.prod.yaml': profileFile('prod')});
      for (const opts of [undefined, noDeployment]) {
        expect(await pushResult(opts)).toEqual({code: 0, errors: []});
        expect(newWarnings()).toEqual([`Warning: ${NO_DEFAULT}`]);
      }
      for (const profile of [undefined, 'default']) {
        expect(await profiles({profile})).toBe(0);
        expect(newWarnings()).toEqual(reported(NO_DEFAULT));
      }
      expect(await profiles({profile: 'prod'})).toBe(0);
      expect(newWarnings()).toEqual([]);

      // Push and the report still warn when every deployment names a profile.
      writeScope({'commerce.yaml': deploying(customerUnbound(commerce()), 'prod')});
      expect(await pushResult()).toEqual({code: 0, errors: []});
      expect(newWarnings()).toEqual([`Warning: ${NO_DEFAULT}`]);
      expect(await profiles()).toBe(0);
      expect(newWarnings()).toEqual(reported(NO_DEFAULT));
    });

    // A named profile that keeps the field unchanged gets no error of its
    // own when push's own check names it. A profile that rebinds it or is on
    // another database, or whose field that check skips, keeps its own error.
    test('reports a model file field with only a vendor text once beside a named profile', async () => {
      // The error of profile 'prod' for field amount, with no text for the
      // `dialect` of its sources, ending in `hint`.
      const profileError = (dialect = 'BIGQUERY', hint = '; give it one') =>
          "[commerce.profile.prod.yaml] profile 'prod': field " +
          `'purchase.amount' has no expression for ${dialect} or ANSI_SQL, ` +
          `and this profile's sources are ${dialect}${hint}`;
      const hinted = modelNoText('purchase.amount') + HINT;
      const spannerProfile = profileFile('prod').replaceAll(
          BQ('prod', ''), `${SPANNER_DB}/tables/`);
      // Profile prod rebinds purchase's amount to another SNOWFLAKE text.
      const rebound = profileFile('prod').replace(
          `{ name: p_customer, expression: ${ansi('p_customer')} }`,
          `$&, ${amount('SNOWFLAKE', '"NVL(NULL, 1)"')}`);
      // The profile rebinds the parent's amount, and purchase keeps its own.
      const child = commerce({targets: 1}).replace(
          '  - name: purchase\n',
          `  - name: item\n    source: ${BQ('dev', 'item')}\n` +
              '    primary_key: [i_id]\n    fields:\n' +
              `      - { name: i_id, expression: ${ansi('i_id')} }\n` +
              `      - { name: amount, expression: ${ansi('amount')} }\n` +
              '  - name: purchase\n    extends: [item]\n')
          .replace(
              `      - { name: p_id, expression: ${ansi('p_id')} }\n`,
              `      - { name: p_id, expression: ${ansi('p_id')} }\n` +
                  `      - { name: i_id, expression: ${ansi('i_id')} }\n`);
      const childProfile = profileFile('prod').replace(
          '  - name: purchase\n',
          `  - name: item\n    source: ${BQ('prod', 'item')}\n` +
              '    primary_key: [i_id]\n    fields:\n' +
              `      - { name: i_id, expression: ${ansi('i_id')} }\n` +
              `      - { name: amount, expression: ${ansi('amount2')} }\n` +
              '  - name: purchase\n')
          .replace(
              `{ name: p_id, expression: ${ansi('p_id')} }`,
              `{ name: p_id, expression: ${ansi('p_id')} }, { name: i_id, expression: ${ansi('i_id')} }`);
      const addProdDeploy = (model: string, target = `${GRAPH}_p`) => model.replace(
          `    target: ${GRAPH}_prod\n`,
          `    target: ${GRAPH}_prod\n  - name: p\n    target: ${target}\n    profile: prod\n`);
      const cases: Array<[label: string, model: string, profile: string,
                          errors: string[]]> = [
        ['inherited', addProdDeploy(commerce({targets: 1})), profileFile('prod'), [hinted]],
        ['rebound', addProdDeploy(commerce({targets: 1})), rebound,
         [profileError('BIGQUERY', PROFILE_HINT), hinted]],
        // The import the advice suggests stops on the profile's error.
        ['on Spanner', addProdDeploy(commerce({targets: 1}), `${SPANNER_DB}/graphs/commerce`),
         spannerProfile,
         [profileError('SPANNER'),
          `${hinted.slice(0, -1)} after fixing this: ${profileError('SPANNER')}.`]],
        ['declared on the child, rebound on its parent', addProdDeploy(child), childProfile,
         [hinted]],
        ['no source in the model file',
         deploying(commerce().replace(`    source: ${BQ('dev', 'purchase')}\n`, ''), 'prod'),
         profileFile('prod'), [profileError('BIGQUERY', PROFILE_HINT)]],
      ];
      for (const [label, model, profile, errors] of cases) {
        const text = withFields(model, amount('SNOWFLAKE', '"NVL(NULL, 0)"'));
        writeScope({
          'commerce.yaml': text,
          'commerce.profile.prod.yaml': profile,
        });
        expect({label, ...await pushResult()})
            .toEqual({label, code: 1, errors});
        // The report gives the model file's error under its own bindings.
        expect(await profiles()).toBe(1);
        const isModel = (e: string) => e.startsWith(modelNoText('purchase.amount'));
        expect({label, inline: rejects(section(INLINE)),
                prod: rejects(profileSection('prod'))})
            .toEqual({label, inline: errors.filter(isModel),
                      prod: errors.filter(e => !isModel(e))});
      }
    });

    test('requires primary_key on concrete leaf entities on BigQuery and ' +
             'Spanner, and primary_key relationship joins on BigQuery only, ' +
             'on push and in the report',
         async () => {
           const ALLOY_DB = 'alloydb.googleapis.com/projects/acme/locations/' +
               'us-central1/clusters/c/databases/db';
           const ALLOY_TABLES = `${ALLOY_DB}/schemas/public/tables/`;
           const spannerCommerce = (text: string) => text
               .replace(`${GRAPH}_prod`, `${SPANNER_DB}/graphs/commerce`)
               .replaceAll(BQ('dev', ''), `${SPANNER_DB}/tables/`);
           const spannerProfile = (text: string) => text.replaceAll(
               BQ('prod', ''), `${SPANNER_DB}/tables/`);
           const alloyCommerce = (text: string) => text
               .replace(`${GRAPH}_prod`, ALLOY_DB)
               .replaceAll(BQ('dev', ''), ALLOY_TABLES);
           const inlineKeyless = (engine: 'BigQuery'|'Spanner') =>
               "model 'commerce' (commerce) deployment 'prod' uses the model " +
               "file's own bindings, which leave entity 'purchase' without a " +
               `primary_key; a ${engine} graph deployment needs a primary_key ` +
               'on every concrete leaf entity. Declare primary_key on the ' +
               'entity.';
           const namedKeyless = (engine: 'BigQuery'|'Spanner') =>
               "model 'commerce' (commerce) deployment 'prod' targets " +
               `${engine}, and profile 'prod' leaves entity 'purchase' ` +
               `without a primary_key; a ${engine} graph deployment needs a ` +
               'primary_key on every concrete leaf entity, so declare ' +
               'primary_key on the entity in the model file; a profile keeps ' +
               "the model file's key shape.";
           // The end of the error for a join on `to` that does not match
           // customer's primary_key.
           const mismatch = (to: string) => `on to_columns ${to}, which do ` +
               'not match primary_key ["c_id"] of \'customer\'; a BigQuery ' +
               'graph edge must join on the primary_key of the node it ' +
               'references through the join, in any order, and not on a ' +
               'unique key or extra fields.';
           const inlineJoin = (to: string) =>
               "model 'commerce' (commerce) deployment 'prod' uses the model " +
               "file's own bindings, under which relationship 'placed_by' " +
               `joins ${mismatch(to)}`;
           const inlineUkJoin = inlineJoin('["c_email"]');

           // A concrete leaf entity with no primary_key, or with only
           // unique_keys, fails on BigQuery and Spanner deployments, under
           // --no-deployment too, and passes on AlloyDB and a catalog-only
           // push.
           for (const purchaseKeys of ['', '    unique_keys: [[p_id]]\n']) {
             const base = commerce({targets: 1}).replace(
                 '    primary_key: [p_id]\n', purchaseKeys);
             for (const [engine, text] of [
                      ['BigQuery', base],
                      ['Spanner', spannerCommerce(base)],
                    ] as const) {
               const want = [inlineKeyless(engine)];
               writeScope({'commerce.yaml': text});
               expect(await pushResult()).toEqual({code: 1, errors: want});
               expect(await pushResult(noDeployment))
                   .toEqual({code: 1, errors: want});
               expect(await profiles()).toBe(1);
               expect(rejects(section(NO_PROFILES))).toEqual(want);
             }

             for (const text of [
                      commerce({targets: 0}).replace(
                          '    primary_key: [p_id]\n', purchaseKeys),
                      alloyCommerce(base),
                    ]) {
               writeScope({'commerce.yaml': text});
               expect(await pushResult()).toEqual({code: 0, errors: []});
               expect(await profiles()).toBe(0);
             }
           }

           // A concrete supertype without primary_key passes on both BigQuery
           // and Spanner when the leaf entity extending it declares one. A
           // supertype forms no node table and needs no KEY, so its label stays
           // on the leaf, and push warns only that Knowledge Catalog records no
           // key for it.
           const withSupertype = commerce({targets: 1}).replace(
               '  - name: purchase\n',
               `  - name: item\n    source: ${BQ('dev', 'item')}\n` +
                   '    fields:\n' +
                   `      - { name: p_id, expression: ${ansi('p_id')} }\n` +
                   '  - name: purchase\n    extends: [item]\n');
           const warned: string[] = [];
           const warnSpy =
               spyOn(console, 'warn').mockImplementation((m: any) => {
                 warned.push(String(m));
               });
           for (const text of [withSupertype, spannerCommerce(withSupertype)]) {
             warned.length = 0;
             writeScope({'commerce.yaml': text});
             expect(await pushResult()).toEqual({code: 0, errors: []});
             expect(warned).toEqual([
               "Warning: [commerce] entity 'item': no keys declared in the " +
                   'source model; declare primary_key or unique_keys in the ' +
                   'model file to record a key in Knowledge Catalog',
             ]);
             expect(await profiles()).toBe(0);
           }
           warnSpy.mockRestore();

           // A relationship joining onto unique_keys when the target also
           // declares primary_key fails on BigQuery, and passes on Spanner,
           // AlloyDB and a catalog-only push.
           const withUkJoin = (targets: number) =>
               joinOnEmail(withEmail(commerce({targets}))).replace(
                   '    primary_key: [c_id]\n',
                   '    primary_key: [c_id]\n' +
                       '    unique_keys: [[c_email]]\n');
           writeScope({'commerce.yaml': withUkJoin(1)});
           expect(await pushResult())
               .toEqual({code: 1, errors: [inlineUkJoin]});
           expect(await profiles()).toBe(1);
           expect(rejects(section(NO_PROFILES))).toEqual([inlineUkJoin]);
           for (const text of [
                    withUkJoin(0),
                    spannerCommerce(withUkJoin(1)),
                    alloyCommerce(withUkJoin(1)),
                  ]) {
             writeScope({'commerce.yaml': text});
             expect(await pushResult()).toEqual({code: 0, errors: []});
             expect(await profiles()).toBe(0);
           }

           // A join on to_columns that add a field to customer's primary_key
           // covers a key, so Spanner, AlloyDB and a catalog-only push accept
           // it, while BigQuery rejects it.
           const withRegion = (text: string) => text
               .replace(
                   `      - { name: c_id, expression: ${ansi('c_id')} }\n`,
                   p => `${p}      - { name: c_region, expression: ${ansi('c_region')} }\n`)
               .replace(
                   `      - { name: p_customer, expression: ${ansi('p_customer')} }\n`,
                   p => `${p}      - { name: p_region, expression: ${ansi('p_region')} }\n`);
           const withRegionProfile = (text: string) => text
               .replace(
                   `{ name: c_id, expression: ${ansi('c_id')} }`,
                   `$&, { name: c_region, expression: ${ansi('c_region')} }`)
               .replace(
                   `{ name: p_customer, expression: ${ansi('p_customer')} }`,
                   `$&, { name: p_region, expression: ${ansi('p_region')} }`);
           const superset = (text: string) => text
               .replace('from_columns: [p_customer]',
                        'from_columns: [p_customer, p_region]')
               .replace('to_columns: [c_id]', 'to_columns: [c_id, c_region]');
           const TO = '["c_id","c_region"]';
           writeScope({'commerce.yaml': superset(withRegion(commerce({targets: 1})))});
           expect(await pushResult())
               .toEqual({code: 1, errors: [inlineJoin(TO)]});
           expect(await profiles()).toBe(1);
           expect(rejects(section(NO_PROFILES))).toEqual([inlineJoin(TO)]);
           for (const text of [
                    superset(withRegion(commerce())),
                    spannerCommerce(superset(withRegion(commerce({targets: 1})))),
                    alloyCommerce(superset(withRegion(commerce({targets: 1})))),
                  ]) {
             writeScope({'commerce.yaml': text});
             expect(await pushResult()).toEqual({code: 0, errors: []});
             expect(await profiles()).toBe(0);
           }

           // In 0.3.0 a named profile keeps the model file's key shape, so
           // leaving primary_key out of the model fails under the profile on
           // both BigQuery and Spanner even when unique_keys are given, while
           // joining on a superset fails on BigQuery only.
           const ukBase = commerce().replace(
               '    primary_key: [p_id]\n', '    unique_keys: [[p_id]]\n');
           const ukProfile = profileFile('prod').replace(
               '    primary_key: [p_id]\n', '    unique_keys: [[p_id]]\n');
           for (const [engine, model, profile] of [
                    ['BigQuery', deploying(ukBase, 'prod'), ukProfile],
                    [
                      'Spanner',
                      spannerCommerce(deploying(ukBase, 'prod')),
                      spannerProfile(ukProfile),
                    ],
                  ] as const) {
             writeScope({
               'commerce.yaml': model,
               'commerce.profile.prod.yaml': profile,
             });
             await expectReport({default: [], prod: [namedKeyless(engine)]});
           }

           writeScope({
             'commerce.yaml': deploying(withRegion(commerce()), 'prod'),
             'commerce.profile.prod.yaml': superset(withRegionProfile(profileFile('prod'))),
           });
           await expectReport({
             default: [],
             prod: [
               "model 'commerce' (commerce) deployment 'prod' targets " +
               "BigQuery, and profile 'prod' joins relationship 'placed_by' " +
               mismatch(TO),
             ],
           });

           writeScope({
             'commerce.yaml': spannerCommerce(deploying(withRegion(commerce()), 'prod')),
             'commerce.profile.prod.yaml':
                 spannerProfile(superset(withRegionProfile(profileFile('prod')))),
           });
           expect(await pushResult()).toEqual({code: 0, errors: []});
           expect(await profiles()).toBe(0);
         });

    // 0.2.0-only: a named profile may supply primary_key for a keyless model
    // entity, and validateDeployments advises setting primary_key in the
    // profile when it is absent (validate.ts:233-258;
    // resolve_profiles.ts:3247-3269).
    test('0.2.0 named profile may supply primary_key on a keyless model entity', () =>
      withOssie03('0', async () => {
        const keylessBase = `version: "0.2.0.dev0/google"
semantic_model:
  - name: commerce
    entities:
      - name: customer
        source: ${BQ('dev', 'customer')}
        primary_key: [c_id]
        fields:
          - { name: c_id, expression: c_id }
      - name: purchase
        source: ${BQ('dev', 'purchase')}
        fields:
          - { name: p_id, expression: p_id }
    relationships:
      - name: placed_by
        from: purchase
        to: customer
        from_columns: [p_customer]
        to_columns: [c_id]
`;
        const prof = `name: prod
entities:
  - name: customer
    source: ${BQ('prod', 'customer')}
    primary_key: [c_id]
    fields: [{ name: c_id, expression: c_id }]
  - name: purchase
    source: ${BQ('prod', 'purchase')}
    primary_key: [p_id]
    fields: [{ name: p_id, expression: p_id }]
relationships:
  - name: placed_by
    from_columns: [p_customer]
    to_columns: [c_id]
`;
        const spannerModel = (text: string) => text
            .replace(`${GRAPH}_prod`, `${SPANNER_DB}/graphs/commerce`)
            .replaceAll(BQ('dev', ''), `${SPANNER_DB}/tables/`);
        const spannerProf = (text: string) => text.replaceAll(
            BQ('prod', ''), `${SPANNER_DB}/tables/`);
        const namedKeyless = (engine: 'BigQuery'|'Spanner') =>
            "model 'commerce' (commerce) deployment 'prod' targets " +
            `${engine}, and profile 'prod' leaves entity 'purchase' ` +
            `without a primary_key; a ${engine} graph deployment needs a ` +
            'primary_key on every concrete leaf entity, so state ' +
            "primary_key for the entity in profile 'prod'.";
        for (const [model, profile] of [
                 [deploying02(keylessBase, 'prod'), prof],
                 [
                   spannerModel(deploying02(keylessBase, 'prod')),
                   spannerProf(prof),
                 ],
               ] as const) {
          writeScope({
            'commerce.yaml': model,
            'commerce.profile.prod.yaml': profile,
          });
          expect(await pushResult()).toEqual({code: 0, errors: []});
          expect(await profiles()).toBe(0);
        }
        const ukProfile = prof.replace(
            '    primary_key: [p_id]\n', '    unique_keys: [[p_id]]\n');
        for (const [engine, model, profile] of [
                 ['BigQuery', deploying02(keylessBase, 'prod'), ukProfile],
                 [
                   'Spanner',
                   spannerModel(deploying02(keylessBase, 'prod')),
                   spannerProf(ukProfile),
                 ],
               ] as const) {
          writeScope({
            'commerce.yaml': model,
            'commerce.profile.prod.yaml': profile,
          });
          await expectReport({default: [], prod: [namedKeyless(engine)]});
        }
      }));
  });
});

// `--print-store` is a read of the binding, never a choice of one: it prints
// where the selected profile deploys to and nothing else, so a setup script can
// address the same database the actions write to instead of naming it twice.
describe('kcmd profiles --print-store', () => {
  // `--profile` is what picks which store is printed, on one line.
  for (const [profile, store] of [
         ['operational', 'acme-ops/prod/commerce'],
         ['analytical', 'bigquery:acme-analytics/sales'],
       ]) {
    test(`prints the store of the deployment that applies --profile ${profile}`, async () => {
      writeWorkspace();
      const code = await profiles({printStore: true, profile});
      expect(code).toBe(0);
      expect(logs).toEqual([store]);
    });
  }

  // Push refuses a deployment that binds an entity to a table outside the
  // database it targets, so --print-store gives push's error, naming the
  // model file. A GOOGLE block profile has no file of its own.
  test('gives push\'s error for the tables outside the database the deployment targets', async () => {
    fs.writeFileSync(path.join(dir, 'catalog.yaml'), catalogYaml());
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.mkdirSync(eg, {recursive: true});
    const other = OPERATIONAL_GRAPH.replace('commerce/graphs/commerce', 'other/tables');
    const tables = [['Customer', 'Customer'], ['Order', 'Orders']];
    const data = JSON.stringify({
      deployments: [{name: 'prod', target: OPERATIONAL_GRAPH, profile: 'p'}],
      profiles: [{name: 'p', entities: tables.map(([name, table]) => ({
        name, source: `${other}/${table}`, primary_key: ['key'],
        fields: [{name: 'key', expression: {nonportable_dialects: [{dialect: 'ANSI_SQL', expression: 'key'}]}}],
      }))}],
    });
    const dataset = (name: string) => `  - name: ${name}
    source: ${OPERATIONAL_GRAPH.replace('graphs/commerce', 'tables/' + name)}
    primary_key: [key]
    fields:
      - name: key
        expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: key}]}
`;
    fs.writeFileSync(path.join(eg, 'orders.yaml'), `version: "0.3.0.dev0"
name: commerce
nonportable_extensions:
  - vendor_name: GOOGLE
    data: ${data}
datasets:
${dataset('Customer')}${dataset('Order')}`);
    expect(await profiles({printStore: true, profile: 'p'})).toBe(1);
    expect(errs).toEqual([
      "Error: [orders] deployment 'prod' targets Spanner database " +
      "'acme-ops/prod/commerce', but profile 'p' binds datasets 'Customer' " +
      "and 'Order' to tables outside that database. Bind each dataset to a " +
      "table in that database in profile 'p'.",
    ]);
  });

  test('a profile file has no store when no deployment names it', async () => {
    fs.writeFileSync(path.join(dir, 'catalog.yaml'), catalogYaml());
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.mkdirSync(eg, {recursive: true});
    // The model file names a target for its own bindings.
    fs.writeFileSync(path.join(eg, 'commerce.yaml'), `version: "0.3.0.dev0/google"
name: commerce
deployments:
  - name: prod
    target: spanner.googleapis.com/projects/acme-ops/instances/prod/databases/commerce/graphs/commerce
entities:
  - name: Customer
    source: spanner.googleapis.com/projects/acme-ops/instances/prod/databases/commerce/tables/Customer
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansi('CustomerId')} }
`);
    fs.writeFileSync(path.join(eg, 'commerce.profile.prod.yaml'), `name: prod
entities:
  - name: Customer
    source: spanner.googleapis.com/projects/acme-ops/instances/prod/databases/commerce/tables/Customers
    primary_key: [key]
    fields: [{ name: key, expression: ${ansi('CustomerId')} }]
`);
    const code = await profiles({printStore: true, profile: 'prod'});
    expect(code).not.toBe(0);
    expect(logs.join('\n')).toContain(
        "binding profile 'prod' is a named profile, which names no deployment " +
        'target');
  });
});


// A Cloud SQL table written as its resource name takes its dialect from its
// Knowledge Catalog entry. `kcmd profiles` and push look it up once, before
// anything loads, and check the model against that dialect.
describe('a profile that binds a Cloud SQL resource name', () => {
  const TABLE = 'cloudsql.googleapis.com/projects/acme/locations/us-central1/' +
      'instances/ms/databases/shop/schemas/sales/tables/orders';
  const MODEL = `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Order
    source: bigquery.googleapis.com/projects/acme/datasets/sales/tables/orders
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansi('o_key')} }
      - name: amount
        expression:
          nonportable_dialects:
            - { dialect: BIGQUERY, expression: SAFE_CAST(o_amount AS NUMERIC) }
`;
  // Profile prod, which binds Order to TABLE. It states Order's key and
  // restates field key and each of `fields`.
  const profile = (...fields: string[]) =>
      `name: prod\nentities:\n  - name: Order\n    source: ${TABLE}\n` +
      `    primary_key: [key]\n    fields: [${
          [`{ name: key, expression: ${ansi('o_key')} }`, ...fields].join(', ')}]\n`;
  function writeScope(): void {
    fs.writeFileSync(path.join(dir, 'catalog.yaml'), catalogYaml());
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.mkdirSync(eg, {recursive: true});
    fs.writeFileSync(path.join(eg, 'commerce.yaml'), MODEL);
    fs.writeFileSync(path.join(eg, 'commerce.profile.prod.yaml'), profile());
  }

  test('is checked against the dialect its catalog entry gives', async () => {
    writeScope();
    const lookup = stubCloudSqlEntry(200, 'cloudsql-sqlserver-table');
    const warned: string[] = [];
    spyOn(console, 'warn').mockImplementation((...a: any[]) => {
      warned.push(a.join(' '));
    });
    // Push refuses a retired flag before it looks anything up.
    expect(await push({kc: false})).toBe(1);
    expect(lookup).not.toHaveBeenCalled();
    expect(await profiles({profile: 'prod'})).toBe(0);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup.mock.calls[0]).toEqual([
      'acme', 'us-central1',
      `projects/acme/locations/us-central1/entryGroups/@cloudsql/entries/${TABLE}`,
    ]);
    expect(warned.join('\n'))
        .toContain("field 'Order.amount' has no expression for SQLSERVER or ANSI_SQL");
    // So does a push in two phases, for the profile and then the model file.
    warned.length = 0;
    expect(await push({validateOnly: true, deployment: false})).toBe(0);
    expect(warned.join('\n')).toContain("this profile's sources are SQLSERVER");
    fs.writeFileSync(
        path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg', 'commerce.yaml'),
        MODEL.replace(/source: .*\n/, `source: ${TABLE}\n`));
    warned.length = 0;
    expect(await push({validateOnly: true, deployment: false})).toBe(0);
    expect(warned.join('\n')).toContain(
        "the model file binds entity 'Order' to a SQLSERVER source");
    // Applying the profile uses the dialect too, so the runtime reads a
    // bracketed T-SQL metric, whose names resolve the metric's entity.
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.writeFileSync(
        path.join(eg, 'commerce.yaml'),
        MODEL.replace('BIGQUERY, expression: SAFE_CAST(o_amount AS NUMERIC)',
                      'ANSI_SQL, expression: o_amount') +
            `metrics:
  - name: revenue
    expression:
      nonportable_dialects:
        - { dialect: ANSI_SQL, expression: "SUM([Order].[amount])" }
`);
    fs.writeFileSync(path.join(eg, 'commerce.profile.prod.yaml'),
                     profile(`{ name: amount, expression: ${ansi('o_amount')} }`));
    const warnings: string[] = [];
    const runtimes = await createSemanticRuntimes(
        {path: dir, profile: 'prod', ctx: CTX, onWarning: w => warnings.push(w)});
    if ('error' in runtimes) throw new Error(runtimes.error);
    expect(warnings.join('\n')).not.toContain("metric 'revenue'");
  });

  // 0.2.0-only: sibling-field pruning reads each field in the profile's
  // dialect (resolve_profiles.ts:213-241, 4319-4321). Under SQLSERVER the
  // DATABRICKS text of `net`, the only one that reads the unbound `discount`,
  // is not evaluated, so `net` is not withheld.
  test('the report reads each field in the dialect its catalog entry gives', () =>
    withOssie03('0', async () => {
      stubCloudSqlEntry(200, 'cloudsql-sqlserver-table');
      fs.writeFileSync(path.join(dir, 'catalog.yaml'), catalogYaml());
      const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
      fs.mkdirSync(eg, {recursive: true});
      fs.writeFileSync(path.join(eg, 'commerce.yaml'), `version: "0.2.0.dev0/google"
semantic_model:
  - name: commerce
    entities:
      - name: Order
        source: bigquery.googleapis.com/projects/acme/datasets/sales/tables/orders
        primary_key: [key]
        fields:
          - { name: key, expression: o_key }
          - { name: discount }
          - name: net
            expression:
              dialects:
                - { dialect: BIGQUERY, expression: o_net }
                - { dialect: DATABRICKS, expression: o_amount - Order.discount }
`);
      fs.writeFileSync(path.join(eg, 'commerce.profile.prod.yaml'),
                       `name: prod\nentities:\n  - name: Order\n    source: ${TABLE}\n`);
      await profiles({profile: 'prod'});
      expect(logs.join('\n')).toContain('field Order.discount (unbound)');
      expect(logs.join('\n')).not.toContain('field Order.net (reads Order.discount');
    }));

  // A model file whose own source is a Cloud SQL table is read in that table's
  // dialect too, so a field with only a BigQuery text fails the report.
  test('the inline bindings are read in the dialect its catalog entry gives', async () => {
    fs.writeFileSync(path.join(dir, 'catalog.yaml'), catalogYaml());
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.mkdirSync(eg, {recursive: true});
    fs.writeFileSync(path.join(eg, 'commerce.yaml'), `version: "0.3.0.dev0/google"
name: commerce
deployments:
  - {name: default, target: bigquery.googleapis.com/projects/acme/datasets/sales/propertyGraphs/g}
entities:
  - name: Order
    source: ${TABLE}
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansi('o_key')} }
      - { name: amount, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_amount}]} }
`);
    stubCloudSqlEntry(200, 'cloudsql-sqlserver-table');
    expect(await profiles({})).toBe(1);
    expect(logs.join('\n')).toContain(
        "the model file binds entity 'Order' to a SQLSERVER source");
  });

  test('stops kcmd profiles and push when its entry cannot be read', async () => {
    writeScope();
    stubCloudSqlEntry(403);
    const dataplex = "Error: [commerce.profile.prod.yaml] source 'cloudsql.googleapis.com/" +
        "projects/acme/locations/us-central1/instances/ms/databases/shop/schemas/sales/" +
        "tables/orders' names no table Knowledge Catalog knows about. Knowledge Catalog has " +
        "no entry you may read for its instance 'ms'";
    expect(await profiles({profile: 'prod'})).toBe(1);
    expect(errs.join('\n')).toContain(dataplex);
    errs = [];
    expect(await push({validateOnly: true})).toBe(1);
    expect(errs.join('\n')).toContain(dataplex);
    expect(errs.join('\n')).not.toContain('integration');
  });

  test('push says to turn on Dataplex integration when the instance\'s entry says it is off', async () => {
    writeScope();
    const aspect = 'projects/dataplex-types/locations/global/aspectTypes/cloudsql-instance';
    const lookup = spyOn(CatalogClient.prototype, 'lookupEntry').mockImplementation(
        async (_p, _l, name) => (name.endsWith('/instances/ms') ? {status: 200, result: {
          entryType: 'projects/dataplex-types/locations/global/entryTypes/cloudsql-sqlserver-instance',
          aspects: {'dataplex-types.global.cloudsql-instance': {data: {dataplexEnabled: false}}},
        }} : entryDenied(name)) as any);
    expect(await push({validateOnly: true})).toBe(1);
    expect(errs.join('\n')).toContain(
        "names no table Knowledge Catalog knows about. Dataplex integration is off for instance " +
        "'ms'. Turn it on with 'gcloud sql instances patch ms --enable-dataplex-integration " +
        "--project acme' and wait for the table to appear in the catalog.");
    expect(lookup.mock.calls.find(c => c[2].endsWith('/instances/ms'))?.[3]).toEqual({aspects: [aspect]});
  });
});

describe('kcmd profiles with entities_exclude', () => {
  const BQ = (t: string) => `bigquery.googleapis.com/projects/acme-analytics/datasets/sales/tables/${t}`;
  const SP_DB = 'spanner.googleapis.com/projects/acme-ops/instances/prod/databases/commerce';
  const SP = (t: string) => `${SP_DB}/tables/${t}`;
  const THIRD_PARTY = 'projects/p/locations/us/entryGroups/ext/entries/sf_fulfillments';

  function write03Scope(modelYaml: string, profileFile?: {name: string; text: string}): void {
    fs.writeFileSync(path.join(dir, 'catalog.yaml'), catalogYaml());
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.mkdirSync(eg, {recursive: true});
    fs.writeFileSync(path.join(eg, 'commerce.yaml'), modelYaml);
    if (profileFile) {
      fs.writeFileSync(
          path.join(eg, `commerce.profile.${profileFile.name}.yaml`),
          profileFile.text);
    }
  }

  test('prints (excluded) sources, cannot answer entities/relationships/metrics, and model-level KC refusal until PR 4', async () => {
    write03Scope(`version: "0.3.0.dev0/google"
name: commerce
deployments:
  - {name: ops, target: "${SP_DB}/graphs/commerce", profile: ops}
entities:
  - name: orders
    source: ${BQ('orders')}
    primary_key: [order_id]
    fields:
      - {name: order_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}]}}
      - {name: amount, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: amount}]}}
  - name: fulfillments
    source: ${BQ('fulfillments')}
    primary_key: [fulfillment_id]
    fields:
      - {name: fulfillment_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: fulfillment_id}]}}
      - {name: order_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}]}}
      - {name: cost, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: cost}]}}
    metrics:
      - {name: total_cost, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "SUM(cost)"}]}}
relationships:
  - {name: order_fulfillments, from: fulfillments, to: orders, from_columns: [order_id], to_columns: [order_id]}
metrics:
  - {name: net_revenue, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "SUM(orders.amount) - SUM(fulfillments.cost)"}]}}
`, {
      name: 'ops',
      text: `name: ops
entities:
  - name: orders
    source: ${SP('Orders')}
    fields:
      - {name: order_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: OrderId}]}}
      - {name: amount, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: Amount}]}}
entities_exclude: [fulfillments]
`,
    });
    const code = await profiles({profile: 'ops'});
    // Exits 1 while Knowledge Catalog push remains fail-closed on entities_exclude.
    expect(code).toBe(1);
    const out = logs.join('\n');
    expect(out).toContain(`orders -> ${SP('Orders')}`);
    expect(out).toContain('fulfillments -> (excluded)');
    expect(out).not.toContain('fulfillments -> (unbound)');
    expect(out).toContain('entity fulfillments (excluded)');
    expect(out).toContain("relationship order_fulfillments (references excluded entity 'fulfillments')");
    expect(out).toContain("metric fulfillments.total_cost (belongs to excluded entity 'fulfillments')");
    expect(out).toContain("metric net_revenue (references excluded entity 'fulfillments')");
    expect(errs.join('\n')).toContain(
        "profile 'ops' uses 'entities_exclude', which is not yet supported for Knowledge Catalog push");
  });

  test('uses vanilla dataset wording for GOOGLE-block profiles with entities_exclude', async () => {
    write03Scope(`version: "0.3.0.dev0"
name: commerce
datasets:
  - name: orders
    source: ${BQ('orders')}
    primary_key: [order_id]
    fields:
      - {name: order_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}]}}
  - name: fulfillments
    source: ${BQ('fulfillments')}
    primary_key: [fulfillment_id]
    fields:
      - {name: fulfillment_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: fulfillment_id}]}}
relationships:
  - {name: order_fulfillments, from: fulfillments, to: orders, from_columns: [fulfillment_id], to_columns: [order_id]}
nonportable_extensions:
  - vendor_name: GOOGLE
    data:
      profiles:
        - name: ops
          entities:
            - name: orders
              source: ${SP('Orders')}
              fields:
                - {name: order_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: OrderId}]}}
          entities_exclude: [fulfillments]
`);
    expect(await profiles({profile: 'ops'})).toBe(1);
    const out = logs.join('\n');
    expect(out).toContain('fulfillments -> (excluded)');
    expect(out).toContain('dataset fulfillments (excluded)');
    expect(out).toContain("relationship order_fulfillments (references excluded dataset 'fulfillments')");
  });

  test('--print-store ignores third-party and off-store tables on excluded entities', async () => {
    spyOn(CatalogClient.prototype, 'lookupEntry').mockImplementation(async (_p, _l, name) => ({
      status: 200,
      result: name.includes('sf_fulfillments') ?
          {name, fullyQualifiedName: 'snowflake:acme.retail.public.fulfillments'} :
          {name},
    }) as any);
    write03Scope(`version: "0.3.0.dev0/google"
name: commerce
deployments:
  - {name: ops, target: "${SP_DB}/graphs/commerce", profile: ops}
entities:
  - name: orders
    source: ${BQ('orders')}
    primary_key: [order_id]
    fields:
      - {name: order_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}]}}
  - name: fulfillments
    source: ${THIRD_PARTY}
    primary_key: [fulfillment_id]
    fields:
      - {name: fulfillment_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: fulfillment_id}]}}
  - name: archive
    source: ${BQ('archive')}
    primary_key: [archive_id]
    fields:
      - {name: archive_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: archive_id}]}}
relationships:
  - {name: order_fulfillments, from: fulfillments, to: orders, from_columns: [fulfillment_id], to_columns: [order_id]}
actions:
  - name: close_order
    description: Closes an order.
    parameters:
      - {name: order_id, type: STRING}
`, {
      name: 'ops',
      text: `name: ops
entities:
  - name: orders
    source: ${SP('Orders')}
    fields:
      - {name: order_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: OrderId}]}}
entities_exclude: [fulfillments, archive]
`,
    });
    const code = await profiles({printStore: true, profile: 'ops'});
    expect(errs).toEqual([]);
    expect(code).toBe(0);
    expect(logs).toEqual(['acme-ops/prod/commerce']);
  });
});
