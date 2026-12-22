// Tests for the files a push reads and a pull writes
// (src/tool/commands.ts, src/libts/semantic/deploy_knowledge_catalog.ts).

import {afterEach, beforeEach, describe, expect, mock, Mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'yaml';

import {BigQueryClient} from '../../src/libts/gcp/bigquery';
import {ApiContext} from '../../src/libts/gcp/context';
import {CatalogClient, Entry, EntryLink} from '../../src/libts/gcp/dataplex';
import {SpannerClient} from '../../src/libts/gcp/spanner';
import {OverviewSidecar, SemanticModelLayout} from '../../src/libts/layouts/semantic-model';
import * as bqLeg from '../../src/libts/semantic/deploy_bigquery';
import * as kc from '../../src/libts/semantic/deploy_knowledge_catalog';
import * as spannerLeg from '../../src/libts/semantic/deploy_spanner';
import * as importModelMod from '../../src/libts/semantic/import_model';
import {SemanticModel} from '../../src/libts/semantic/ir';
import {entryIdOf} from '../../src/libts/semantic/kc_ids';
import * as loaderMod from '../../src/libts/semantic/loader';
import * as osi from '../../src/libts/semantic/osi_converter';
import * as pullKc from '../../src/libts/semantic/pull_kc';
import * as pullUpdate from '../../src/libts/semantic/pull_update';
import {createSemanticRuntimes} from '../../src/libts/semantic/runtime/runtime';
import * as sqlParser from '../../src/libts/semantic/sql_parser';
import * as validateMod from '../../src/libts/semantic/validate';
import {profiles, pull, push, skillsGenerate} from '../../src/tool/commands';
import {entryDenied} from '../libts/gcp/location_responses';
import {passCatalogPreflight, passGraphChecks, passSourceCheck} from '../libts/mocks';
import {pinOssie03, withOssie03} from '../libts/ossie03';
import {FIRST_GEN_OPTS, firstGenEntries} from '../libts/semantic/fixtures/first_gen_entries';

pinOssie03('1');

const CTX = new ApiContext('test-project', 'us', 'test-token');

const ansiExpr = (sql: string) =>
    `{ nonportable_dialects: [{ dialect: ANSI_SQL, expression: ${sql} }] }`;

const MODEL_YAML = `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Customer
    primary_key: [key]
    fields:
      - { name: key, label: Customer ID }
`;

// Profile prod, which binds Customer to the prod table with its own column expression.
const PROD_PROFILE = `name: prod
entities:
  - name: Customer
    source: bigquery.googleapis.com/projects/test-project/datasets/prod/tables/customer
    primary_key: [key]
    fields: [{ name: key, expression: ${ansiExpr('cust_key')} }]
`;

let dir = '';
let cwd = '';

function writeWorkspace(): void {
  fs.writeFileSync(
      path.join(dir, 'catalog.yaml'),
      'scope: semantic-model.test-project.us.commerce_eg\n');
  const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
  fs.mkdirSync(eg, {recursive: true});
  fs.writeFileSync(path.join(eg, 'commerce.yaml'), MODEL_YAML);
}

// A model file's text without its deployments list, which publishes to
// Knowledge Catalog and deploys nothing.
const withoutDeployments = (model: string) =>
    model.replace(/^deployments:\n.*\n.*\n/m, '');

beforeEach(() => {
  cwd = process.cwd();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-commands-'));
  process.chdir(dir);
  spyOn(ApiContext, 'default').mockReturnValue(CTX);
  spyOn(console, 'log').mockImplementation(() => {});
  spyOn(console, 'error').mockImplementation(() => {});
  spyOn(console, 'warn').mockImplementation(() => {});
  // A call no test stubs fails instead of reaching the network.
  spyOn(globalThis, 'fetch').mockImplementation((async () => {
    throw new Error('a test made a network call');
  }) as any);
  passCatalogPreflight();
  // Pull reads the entry group for the context set's display name and
  // description; this one sets neither, so pull writes no metadata file.
  spyOn(CatalogClient.prototype, 'getEntryGroup')
      .mockResolvedValue({status: 200, result: {name: 'commerce_eg'}} as any);
  passGraphChecks();
  passSourceCheck();
});

afterEach(() => {
  process.chdir(cwd);
  if (dir) fs.rmSync(dir, {recursive: true, force: true});
  dir = '';
  mock.restore();
});

describe('push prints Knowledge Catalog warnings', () => {
  const RESULT = {
    success: true, created: 1, updated: 0, unchangedEntries: 0, deleted: 0,
    linked: 0, unchangedLinks: 0, unlinked: 0,
    warnings: ['a relationship is skipped'],
    plan: [],
  };
  // The model binds no table and declares no named profile, so push warns
  // before it reaches the catalog.
  const NON_EXECUTABLE = "Warning: model 'commerce' (commerce) is " +
      "non-executable: the model file leaves entity 'Customer' without a " +
      'source, and the model declares no named profile. It cannot be ' +
      'queried until it is bound.';

  test('before the first catalog write, once each', async () => {
    writeWorkspace();
    const events: string[] = [];
    spyOn(console, 'warn').mockImplementation((m: any) => {
      events.push(String(m));
    });
    // A preflight that passes gives its warnings with the prepared writes.
    spyOn(kc, 'preflightKnowledgeCatalog').mockResolvedValue({
      prepared: {emitted: [], existing: [], warnings: RESULT.warnings, plan: []},
    });
    spyOn(kc, 'applyKnowledgeCatalog').mockImplementation(async () => {
      events.push('first catalog write');
      return RESULT;
    });

    expect(await push({})).toBe(0);
    expect(events).toEqual([
      NON_EXECUTABLE,
      'Warning: a relationship is skipped',
      'first catalog write',
    ]);
  });

  test('under --validate-only, from the preflight', async () => {
    writeWorkspace();
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    // Under --validate-only too, the preflight gives its warnings with the
    // prepared writes, and the plan that follows carries them again.
    spyOn(kc, 'preflightKnowledgeCatalog').mockResolvedValue({
      prepared: {emitted: [], existing: [], warnings: RESULT.warnings, plan: []},
    });
    spyOn(kc, 'planKnowledgeCatalog').mockResolvedValue(RESULT);

    expect(await push({validateOnly: true})).toBe(0);
    expect(warn.mock.calls.map(c => String(c[0]))).toEqual([
      NON_EXECUTABLE,
      'Warning: a relationship is skipped',
    ]);
  });

  // Under --print the plan lists them instead.
  test.each([
    [{entries: 2, links: 3}, {},
     'Push would remove 2 Knowledge Catalog entries and 3 entry links; run ' +
         'with --print to list them.'],
    [{entries: 0, links: 1}, {},
     'Push would remove 1 entry link; run with --print to list it.'],
    [{entries: 2, links: 3}, {print: true}, '-- Knowledge Catalog --'],
  ])('a dry run that would remove %o, with %o, says so before its last line',
     async (toRemove, flags, line) => {
       writeWorkspace();
       const log = spyOn(console, 'log').mockImplementation(() => {});
       spyOn(kc, 'preflightKnowledgeCatalog').mockResolvedValue({
         prepared: {emitted: [], existing: [], warnings: [], plan: []},
       });
       spyOn(kc, 'planKnowledgeCatalog').mockResolvedValue({...RESULT, toRemove});

       expect(await push({validateOnly: true, ...flags})).toBe(0);
       expect(log.mock.calls.slice(-2).map(c => String(c[0])))
           .toEqual([line, 'Validation complete; no changes applied.']);
     });
});

describe('push preflights under a deployment\'s profile', () => {
  // Each live preflight gets documents labeled with the deployment, so its
  // errors name the deployment whose profile may have set the value they are
  // about. Profile bq leaves field ltv out, so push prints a pruning note
  // before a source check that fails.
  test('every preflight names the deployment, and a push whose source check fails still prints the pruning note', async () => {
    fs.writeFileSync(
        path.join(dir, 'catalog.yaml'),
        'scope: semantic-model.test-project.us.commerce_eg\n');
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.mkdirSync(eg, {recursive: true});
    fs.writeFileSync(path.join(eg, 'commerce.yaml'), `version: "0.3.0.dev0/google"
name: commerce
deployments:
  - name: bq
    target: bigquery.googleapis.com/projects/test-project/datasets/d/propertyGraphs/g
    profile: bq
  - name: sp
    target: spanner.googleapis.com/projects/test-project/instances/i/databases/d/graphs/g
    profile: sp
entities:
  - name: Customer
    source: bigquery.googleapis.com/projects/test-project/datasets/raw/tables/customer
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansiExpr('c_key')} }
      - { name: ltv }
      - { name: odd, expression: ${ansiExpr('"odd +* ("')} }
`);
    const profileFile = (name: string, source: string) =>
        `name: ${name}\nentities:\n  - name: Customer\n    source: ${source}\n` +
        `    primary_key: [key]\n    fields: [{ name: key, expression: ${ansiExpr('c_key')} }]\n` +
        '    fields_exclude: [ltv]\n';
    fs.writeFileSync(path.join(eg, 'commerce.profile.bq.yaml'), profileFile(
        'bq', 'bigquery.googleapis.com/projects/test-project/datasets/prod/tables/customer'));
    fs.writeFileSync(path.join(eg, 'commerce.profile.sp.yaml'), profileFile(
        'sp', 'spanner.googleapis.com/projects/test-project/instances/i/databases/d/tables/Customer'));
    const seen: Record<string, string[]> = {};
    const record = (name: string) => async (models: any[]) => {
      (seen[name] ??= []).push(...models.map(m => m.document));
      return [];
    };
    spyOn(validateMod, 'validateBigQueryDataSources').mockImplementation(record('sources') as any);
    spyOn(validateMod, 'validateBigQueryActionStatements').mockImplementation(record('bqDml') as any);
    spyOn(validateMod, 'validateSpannerActionStatements').mockImplementation(record('spDml') as any);
    spyOn(bqLeg, 'deployBigQuery').mockResolvedValue(
        {success: true, deployed: 0, ddl: [], warnings: []} as any);
    spyOn(spannerLeg, 'deploySpanner').mockResolvedValue(
        {success: true, warnings: [], ddl: [], deployed: 0} as any);

    expect(await push({validateOnly: true})).toBe(0);
    expect(seen).toEqual({
      sources: ["commerce, deployment 'bq'"],
      bqDml: ["commerce, deployment 'bq'"],
      spDml: ["commerce, deployment 'sp'"],
    });
    spyOn(validateMod, 'validateBigQueryDataSources').mockResolvedValue(['gone']);
    const warn = spyOn(console, 'warn').mockClear();
    const error = spyOn(console, 'error').mockClear();
    expect(await push({validateOnly: true, deployment: ['bq']})).toBe(1);
    expect(messages(error)).toBe('Error: gone');
    expect(messages(warn).split('\n')).toEqual([
      "Warning: field 'Customer.odd' in model 'commerce' (commerce): kcmd " +
          'could not read its SQL, so the fields it reads were not checked.',
      "Note: model 'commerce' (commerce, deployment 'bq') excludes field " +
          "'Customer.ltv'.",
    ]);
  });
});


// A model with no deployments list but with profile files deploys nothing.
// Push checks the sources of every profile file there too, before it writes
// anything.
describe('a model with no deployments checks every profile file\'s sources', () => {
  const BQ = 'bigquery.googleapis.com/projects/test-project/datasets';
  const [RAW, PROD, DEV] =
      ['raw', 'prod', 'dev'].map(d => `${BQ}/${d}/tables/customer`);
  const profileFile = (name: string, source: string) =>
      `name: ${name}\nentities:\n  - name: Customer\n    source: ${source}\n` +
      `    primary_key: [key]\n    fields: [{ name: key, expression: ${ansiExpr('cust_key')} }]\n`;
  const entry = (source: string) =>
      `projects/test-project/locations/us/entryGroups/@bigquery/entries/${source}`;

  test('a missing table in profile file dev stops push', async () => {
    writeWorkspace();
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.writeFileSync(path.join(eg, 'commerce.yaml'),
                     MODEL_YAML
                         .replace('entities:\n  - name: Customer\n',
                                  `entities:\n  - name: Customer\n    source: ${RAW}\n`)
                         .replace('label: Customer ID }',
                                  `label: Customer ID, expression: ${ansiExpr('c_key')} }`));
    fs.writeFileSync(path.join(eg, 'commerce.profile.prod.yaml'), profileFile('prod', PROD));
    fs.writeFileSync(path.join(eg, 'commerce.profile.dev.yaml'), profileFile('dev', DEV));
    const lookup = spyOn(CatalogClient.prototype, 'lookupEntry')
        .mockImplementation((async (_p: string, _l: string, name: string) =>
            name.endsWith(`/entries/${DEV}`) ? entryDenied(name) :
                                               {status: 200, result: {name}}) as any);
    const preflightSpy = spyOn(kc, 'preflightKnowledgeCatalog');
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

    expect(await push({})).toBe(1);
    expect(messages(errorSpy)).toBe(
        `Error: entity 'Customer' in profile 'dev': source '${DEV}' names no ` +
        `table Knowledge Catalog knows about. BigQuery has the table, but ` +
        `Knowledge Catalog has no entry for it that you may read. Fix the ` +
        `access or the source. --skip-source-check skips this lookup, but a ` +
        `deployment that reads the table still checks the table itself.`);
    expect(preflightSpy).not.toHaveBeenCalled();
    expect(lookup.mock.calls.map(c => c[2]).sort())
        .toEqual([RAW, PROD, DEV].map(entry).sort());
  });
});

describe('a catalog-only push with a sibling profile file', () => {
  const setup = (entities: string) => {
    fs.writeFileSync(
        path.join(dir, 'catalog.yaml'),
        'scope: semantic-model.test-project.us.commerce_eg\n');
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.mkdirSync(eg, {recursive: true});
    fs.writeFileSync(path.join(eg, 'commerce.yaml'), `version: "0.3.0.dev0/google"
name: commerce
entities:
${entities}`);
    fs.writeFileSync(path.join(eg, 'commerce.profile.prod.yaml'), PROD_PROFILE);
  };
  const CUSTOMER = `  - name: Customer
    source: bigquery.googleapis.com/projects/test-project/datasets/raw/tables/customer
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansiExpr('c_key')} }
`;

  // A named profile binds every concrete entity, whether or not a push
  // deploys it, so an entity the profile file leaves without a source stops a
  // catalog-only push too.
  test('an entity left without a source stops a catalog-only push', async () => {
    setup(CUSTOMER + `  - name: Orders
    primary_key: [id]
    fields:
      - { name: id, expression: ${ansiExpr('o_id')} }
`);
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    const preflightSpy = spyOn(kc, 'preflightKnowledgeCatalog');

    expect(await push({validateOnly: true})).toBe(1);
    expect(preflightSpy).not.toHaveBeenCalled();
    expect(errorSpy.mock.calls.map(c => String(c[0]))).toEqual([
      "Error: [commerce.profile.prod.yaml] profile 'prod': entity 'Orders' " +
          'has no source in this profile',
    ]);
  });

  test('publishes the model file as written, unpruned, with the profile attached', async () => {
    fs.writeFileSync(
        path.join(dir, 'catalog.yaml'),
        'scope: semantic-model.test-project.us.commerce_eg\n');
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.mkdirSync(eg, {recursive: true});
    // No deployment target, so the push publishes to Knowledge Catalog only.
    fs.writeFileSync(path.join(eg, 'commerce.yaml'), `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Customer
    source: bigquery.googleapis.com/projects/test-project/datasets/raw/tables/customer
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansiExpr('c_key')} }
      - { name: credit, expression: ${ansiExpr('c_credit')} }
`);
    fs.writeFileSync(path.join(eg, 'commerce.profile.prod.yaml'),
                     `${PROD_PROFILE}    fields_exclude: [credit]\n`);
    const preflightSpy = spyOn(kc, 'preflightKnowledgeCatalog');

    const code = await push({validateOnly: true});

    expect(code).toBe(0);
    const model = preflightSpy.mock.calls[0][0][0].model;
    const customer = model.entities[0];
    expect(customer.dataSource).toBe('test-project.raw.customer');
    expect(customer.fields.find(f => f.name === 'key')!.expression)
        .toBe('c_key');
    // The field the profile leaves out keeps its binding.
    expect(customer.fields.find(f => f.name === 'credit')!.expression)
        .toBe('c_credit');
    expect(customer.excludedFields).toBeUndefined();
    expect(model.profiles!.map(p => p.name)).toEqual(['prod']);
  });
});


describe('a push that deploys no graph gives no graph key warning', () => {
  test('a keyless entity gets only the catalog\'s warning', async () => {
    fs.writeFileSync(
        path.join(dir, 'catalog.yaml'),
        'scope: semantic-model.test-project.us.commerce_eg\n');
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.mkdirSync(eg, {recursive: true});
    fs.writeFileSync(path.join(eg, 'commerce.yaml'), `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Wide
    fields:
      - { name: id }
`);
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});

    expect(await push({validateOnly: true})).toBe(0);
    expect(warnSpy.mock.calls.map(c => String(c[0]))).toEqual([
      "Warning: model 'commerce' (commerce) is non-executable: the model " +
          "file leaves entity 'Wide' without a source, and the model " +
          'declares no named profile. It cannot be queried until it is bound.',
      "Warning: [commerce] entity 'Wide': no keys declared in the source " +
          'model; declare primary_key or unique_keys in the model file to ' +
          'record a key in Knowledge Catalog',
    ]);
  });
});


describe('a push error under a named profile names the profile', () => {
  const writeModel = (profile: string) => {
    fs.writeFileSync(
        path.join(dir, 'catalog.yaml'),
        'scope: semantic-model.test-project.us.commerce_eg\n');
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.mkdirSync(eg, {recursive: true});
    fs.writeFileSync(path.join(eg, 'commerce.yaml'), `version: "0.3.0.dev0/google"
name: commerce
deployments:
  - name: g
    target: bigquery.googleapis.com/projects/test-project/datasets/d/propertyGraphs/g
    profile: prod
entities:
  - name: Customer
    source: bigquery.googleapis.com/projects/test-project/datasets/raw/tables/customer
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansiExpr('c_key')} }
      - { name: alt_key, expression: ${ansiExpr('c_alt')} }
  - name: Order
    source: bigquery.googleapis.com/projects/test-project/datasets/raw/tables/orders
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansiExpr('o_key')} }
      - { name: cust_id, expression: ${ansiExpr('o_cust')} }
relationships:
  - name: placed_by
    from: Order
    to: Customer
    from_columns: [cust_id]
    to_columns: [key]
`);
    fs.writeFileSync(path.join(eg, 'commerce.profile.prod.yaml'), profile);
  };

  // The profile's key leaves the relationship's to_columns covering none.
  test('a key the profile sets', async () => {
    writeModel(`name: prod
entities:
  - name: Customer
    source: bigquery.googleapis.com/projects/test-project/datasets/prod/tables/customer
    primary_key: [alt_key]
    fields:
      - { name: key, expression: ${ansiExpr('cust_key')} }
      - { name: alt_key, expression: ${ansiExpr('cust_id')} }
  - name: Order
    source: bigquery.googleapis.com/projects/test-project/datasets/prod/tables/orders
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansiExpr('o_key')} }
      - { name: cust_id, expression: ${ansiExpr('o_cust')} }
relationships:
  - name: placed_by
    from_columns: [cust_id]
    to_columns: [key]
`);
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

    const code = await push({validateOnly: true});

    expect(code).toBe(1);
    expect(errorSpy.mock.calls.map(c => String(c[0]))).toEqual([
      "Error: [commerce.profile.prod.yaml] profile 'prod': relationship " +
          "'placed_by' joins on to_columns [\"key\"], which cover no " +
          "primary or unique key of 'Customer'",
    ]);
  });

  // A model file that does not load on its own is the loader's error, which
  // names the document itself.
  test('a model file that does not load alone', async () => {
    writeModel('name: prod\n');
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.writeFileSync(path.join(eg, 'commerce.yaml'), `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Customer
    source: not a table
`);
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

    const code = await push({validateOnly: true});

    expect(code).toBe(1);
    expect(errorSpy.mock.calls.map(c => String(c[0]))).toEqual([
      `Error: Model document '${shown('commerce.yaml')}': Semantic model ` +
          "load error: entity 'Customer': source 'not a table' looks like a " +
          'SQL query; a ' +
          'query-valued source is not supported yet. Bind \'source\' to a ' +
          'physical table using its GCP resource name (e.g. ' +
          "'bigquery.googleapis.com/projects/<p>/datasets/<d>/tables/<t>').",
    ]);
  });

  // The profile's source is read by the loader's source reader, so it is
  // rejected as the same source in a model file is.
  test('a source the loader rejects', async () => {
    writeModel(`name: prod
entities:
  - name: Customer
    source: prod.customer
`);
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

    const code = await push({validateOnly: true});

    expect(code).toBe(1);
    expect(errorSpy.mock.calls.map(c => String(c[0])).join('\n'))
        .toContain(
            "[commerce.profile.prod.yaml] profile 'prod': entity 'Customer': " +
            "bare table name 'prod.customer' is not a valid source");
  });
});

// A model file that does not parse is named by its path, and a profile file
// by its name. A quote left open to the end of the file is reported where it
// opens.
describe('a file that does not parse', () => {
  for (const [what, file, text, error] of [
    ['model file', 'commerce.yaml',
     MODEL_YAML.replace('primary_key', 'description: "Buyers\n    $&'),
     `Model document '${shown('commerce.yaml')}': Semantic model load ` +
         'error: could not parse input: Missing closing "quote at line 5, ' +
         'column 18:\n\n    description: "Buyers\n                 ^\n'],
    ['profile file', 'commerce.profile.prod.yaml',
     "name: prod\nentities:\n  - name: Customer\n    description: 'Buyers\n",
     "Profile file 'commerce.profile.prod.yaml' does not parse: Missing " +
         "closing 'quote at line 4, column 18:\n\n    description: 'Buyers\n" +
         '                 ^\n'],
  ]) {
    test(`push names a ${what} with a quote left open`, async () => {
      writeWorkspace();
      fs.writeFileSync(shown(file), text);
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

      expect(await push({validateOnly: true})).toBe(1);
      expect(messages(errorSpy)).toBe(`Error: ${error}`);
    });
  }
});


// The profile file is applied to the model file loaded on its own, so a model
// file that does not load alone stops the push, even where the profile would
// complete it. The YAML merge loaded the merged text instead.
describe('a catalog-only push of a profile file loads the model file alone', () => {
  test('a half-bound join in the model file is reported', async () => {
    fs.writeFileSync(
        path.join(dir, 'catalog.yaml'),
        'scope: semantic-model.test-project.us.commerce_eg\n');
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.mkdirSync(eg, {recursive: true});
    const BQ = (t: string) =>
        `bigquery.googleapis.com/projects/test-project/datasets/raw/tables/${t}`;
    fs.writeFileSync(path.join(eg, 'commerce.yaml'), `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Customer
    source: ${BQ('customer')}
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansiExpr('c_key')} }
  - name: Order
    source: ${BQ('orders')}
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansiExpr('o_key')} }
      - { name: cust_id, expression: ${ansiExpr('o_cust')} }
relationships:
  - name: placed_by
    from: Order
    to: Customer
    from_columns: [cust_id]
`);
    fs.writeFileSync(path.join(eg, 'commerce.profile.prod.yaml'), `name: prod
relationships:
  - name: placed_by
    to_columns: [key]
`);
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    spyOn(console, 'warn').mockImplementation(() => {});
    const preflightSpy = spyOn(kc, 'preflightKnowledgeCatalog');

    const code = await push({validateOnly: true});

    expect(code).toBe(1);
    expect(preflightSpy).not.toHaveBeenCalled();
    expect(errorSpy.mock.calls.map(c => c.join(' ')).join('\n')).toContain(
        "relationship 'placed_by': from_columns and to_columns must be given " +
        'together');
  });
});


// A Spanner graph reads a field's SPANNER text, else its ANSI_SQL one, and a
// BigQuery graph its BIGQUERY text, else its ANSI_SQL one. Pruning, and the
// check of what a profile excludes, read the text each deployment's graph
// reads. Entity big_orders extends orders, so a graph deployment of the model
// file's own bindings may leave field tax of orders without an expression.
// Sibling-field dependencies and pruning are 0.2.0-only
// (resolve_profiles.ts:4319-4321, expression_checks.ts:122-136, 741-749).
describe('a model with a Spanner graph target is pruned in the Spanner dialect', () => {
  test('push drops a field, and a profile must exclude one, by the text its graph reads', () =>
      withOssie03('0', async () => {
    fs.writeFileSync(
        path.join(dir, 'catalog.yaml'),
        'scope: semantic-model.test-project.us.commerce_eg\n');
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.mkdirSync(eg, {recursive: true});
    const spDb = 'spanner.googleapis.com/projects/test-project/instances/i/databases/db';
    const bqTable =
        'bigquery.googleapis.com/projects/test-project/datasets/ds/tables/orders';
    const bqGraph =
        'bigquery.googleapis.com/projects/test-project/datasets/ds/propertyGraphs/g';
    const writeModel = (deployments: string, more = '') =>
        fs.writeFileSync(path.join(eg, 'commerce.yaml'), `version: "0.2.0.dev0/google"
semantic_model:
  - name: commerce
    deployments:
${deployments}
    entities:
      - name: orders
        source: ${spDb}/tables/Orders
        primary_key: [order_id]
        fields:
          - { name: order_id, expression: order_id }
          - { name: gross, expression: gross }
          - { name: tax }
          - name: net
            expression:
              dialects:
                - { dialect: BIGQUERY, expression: "orders.gross" }
                - { dialect: SPANNER, expression: "orders.gross - orders.tax" }
          - name: total
            expression:
              dialects:
                - { dialect: SPANNER, expression: "orders.gross" }
                - { dialect: ANSI_SQL, expression: "orders.gross - orders.tax" }
${more}`);
    // Entity big_orders extends orders and binds tax.
    writeModel(`      - { name: sp, target: ${spDb}/graphs/g }`, `      - name: big_orders
        extends: [orders]
        source: ${spDb}/tables/BigOrders
        primary_key: [order_id]
        fields:
          - { name: order_id, expression: order_id }
          - { name: gross, expression: gross }
          - { name: tax, expression: tax }
`);
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    const deploySpy = spyOn(spannerLeg, 'deploySpanner');

    expect(await push({validateOnly: true})).toBe(0);
    const omits = (field: string, why: string) =>
        `Warning: field 'orders.${field}' in model 'commerce' (commerce, ` +
        `deployment 'sp') ${why}, so the graph omits it.`;
    expect(messages(warnSpy).split('\n').filter(
               w => w.startsWith('Warning: field')))
        .toEqual([
          omits('tax', 'has no expression'),
          omits('net', 'reads orders.tax, which is unavailable'),
        ]);
    // Orders keeps the fields big_orders inherits, and marks them excluded.
    const orders = deploySpy.mock.calls[0][0][0].model.entities[0];
    expect(orders.excludedFields).toEqual(['tax', 'net']);

    // Each profile leaves field tax out.
    const profileFile = (name: string, source: string) => `name: ${name}
entities:
  - name: orders
    source: ${source}
    primary_key: [order_id]
    fields:
      - { name: order_id, expression: order_id }
      - { name: gross, expression: gross }
    fields_exclude: [tax]
`;
    fs.writeFileSync(path.join(eg, 'commerce.profile.spprof.yaml'),
                     profileFile('spprof', `${spDb}/tables/Orders`));
    fs.writeFileSync(path.join(eg, 'commerce.profile.bqprof.yaml'),
                     profileFile('bqprof', bqTable));
    writeModel(`      - { name: bq, target: ${bqGraph}, profile: bqprof }
      - { name: sp, target: ${spDb}/graphs/g, profile: spprof }`);
    const depends = (profile: string, field: string) =>
        `Error: [commerce.profile.${profile}.yaml] profile '${profile}': ` +
        `field 'orders.${field}' depends on 'orders.tax', which this profile ` +
        `excludes; add '${field}' to the 'fields_exclude' of entity 'orders', ` +
        `or rebind it`;

    expect(await push({validateOnly: true})).toBe(1);
    expect(messages(errorSpy).split('\n'))
        .toEqual([depends('bqprof', 'total'), depends('spprof', 'net')]);
      }));
});


// A push that deploys a graph prunes unbound fields, which can remove the very
// field an inheritance rule is about. The rules run on the model before
// pruning, so a graph push and a catalog-only push give the same answer.
describe('a graph push checks inheritance before pruning', () => {
  const GRAPH_MODEL = `version: "0.3.0.dev0/google"
name: commerce
deployments:
  - name: prod
    target: bigquery.googleapis.com/projects/test-project/datasets/d/propertyGraphs/g
entities:
  - name: customer
    source: bigquery.googleapis.com/projects/test-project/datasets/d/tables/customer
    primary_key: [id]
    fields:
      - { name: id, datatype: Integer, expression: ${ansiExpr('id')} }
      - { name: name, datatype: String, expression: ${ansiExpr('cust_name')} }
  - name: vip
    extends: [customer]
    source: bigquery.googleapis.com/projects/test-project/datasets/d/tables/vip
    primary_key: [id]
    fields:
      - { name: id, expression: ${ansiExpr('id')} }
      - { name: name, datatype: Integer, description: VIP name }
`;

  test('a redefined inherited field with no column is reported', async () => {
    fs.writeFileSync(
        path.join(dir, 'catalog.yaml'),
        'scope: semantic-model.test-project.us.commerce_eg\n');
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.mkdirSync(eg, {recursive: true});
    fs.writeFileSync(path.join(eg, 'commerce.yaml'), GRAPH_MODEL);
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

    const code = await push({validateOnly: true});

    expect(code).toBe(1);
    expect(errorSpy.mock.calls.map(c => String(c[0])).join('\n'))
        .toContain(
            "field 'name' is inherited, so remove 'datatype', 'description'; " +
            'a subtype may only rebind an inherited field.');
  });

  test('a metric reading an unbound field and a non-existent field is reported before pruning drops it', async () => {
    fs.writeFileSync(
        path.join(dir, 'catalog.yaml'),
        'scope: semantic-model.test-project.us.commerce_eg\n');
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.mkdirSync(eg, {recursive: true});
    fs.writeFileSync(path.join(eg, 'commerce.yaml'), `version: "0.3.0.dev0/google"
name: commerce
deployments:
  - name: default
    target: bigquery.googleapis.com/projects/test-project/datasets/d/propertyGraphs/g
entities:
  - name: customer
    source: bigquery.googleapis.com/projects/test-project/datasets/d/tables/customer
    primary_key: [id]
    fields:
      - { name: id, datatype: Integer, expression: ${ansiExpr('id')} }
      - { name: credit_limit, datatype: Decimal }
metrics:
  - name: bad_metric
    expression:
      nonportable_dialects:
        - dialect: BIGQUERY
          expression: SUM(customer.credit_limit) + SUM(customer.non_existent)
`);
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

    const code = await push({validateOnly: true});

    expect(code).toBe(1);
    expect(errorSpy.mock.calls.map(c => String(c[0])).join('\n'))
        .toContain("expression references 'customer.non_existent', but entity 'customer' has no field 'non_existent'");
  });

  test('an unparseable metric expression prints its unreadable-SQL warning only once on push, and entry points load the SQL engine', async () => {
    writeWorkspace();
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.writeFileSync(path.join(eg, 'commerce.yaml'), `version: "0.3.0.dev0/google"
name: commerce
deployments:
  - { name: default, target: bigquery.googleapis.com/projects/test-project/datasets/d/propertyGraphs/g }
entities:
  - name: customer
    source: bigquery.googleapis.com/projects/test-project/datasets/d/tables/customer
    primary_key: [id]
    fields: [{ name: id, datatype: Integer, expression: ${ansiExpr('id')} }]
metrics:
  - name: broken_metric
    entity: customer
    expression: ${ansiExpr('"SUM(customer.id"')}
`);
    spyOn(validateMod, 'validateBigQueryDataSources').mockResolvedValue([]);
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
    const order: string[] = [];
    const origLoad = sqlParser.loadSqlEngine;
    const spy = spyOn(sqlParser, 'loadSqlEngine').mockImplementation(async () => {
      order.push('loadSqlEngine');
      return origLoad();
    });
    const origLoadModels = loaderMod.loadSemanticModels;
    spyOn(loaderMod, 'loadSemanticModels').mockImplementation((...args) => {
      order.push('loadSemanticModels');
      return origLoadModels(...args);
    });
    const origExprRefs = validateMod.validateExpressionReferences;
    spyOn(validateMod, 'validateExpressionReferences')
        .mockImplementation((...args) => {
          order.push('validateExpressionReferences');
          return origExprRefs(...args);
        });
    const origPushReqs = validateMod.validatePushRequirements;
    spyOn(validateMod, 'validatePushRequirements')
        .mockImplementation((...args) => {
          order.push('validatePushRequirements');
          return origPushReqs(...args);
        });

    expect(await push({validateOnly: true})).toBe(0);
    expect(warnSpy.mock.calls.map(c => String(c[0])).filter(m => m.includes('could not read its SQL')))
        .toEqual([
          "Warning: metric 'broken_metric' in model 'commerce' (commerce): kcmd " +
          'could not read its SQL, so the fields it reads were not checked.',
        ]);
    // The BigQuery measure rule also runs the reference rules, to leave the
    // metrics they report to them.
    expect(order).toEqual([
      'loadSqlEngine',
      'loadSemanticModels',
      'validateExpressionReferences',
      // The catalog's model, then the deployment's.
      'validatePushRequirements',
      'validateExpressionReferences',
      'validateExpressionReferences',
      'validatePushRequirements',
      'validateExpressionReferences',
    ]);
    expect(spy).toHaveBeenCalledTimes(1);

    await profiles();
    await pullKc.pullKnowledgeCatalog(
        {async *listEntries() {}} as any, {project: 'p', location: 'us', entryGroup: 'eg'});
    await createSemanticRuntimes();
    expect(spy).toHaveBeenCalledTimes(4);
  });
});


// ---------------------------------------------------------------------------
// The files push reads and pull writes.
// ---------------------------------------------------------------------------

// A model file with a deployment, whose comments, key order and flow style the
// serializer would not reproduce.
const ROUND_TRIP_MODEL = `# The commerce model.
version: "0.3.0.dev0/google"
description: Orders and customers   # description before name
name: commerce
deployments:
  - name: prod
    target: bigquery.googleapis.com/projects/test-project/datasets/d/propertyGraphs/g
entities:
  - name: Customer
    source: bigquery.googleapis.com/projects/test-project/datasets/d/tables/customer
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansiExpr('c_key')} }   # flow style
`;

const ROUND_TRIP_PROFILE = `# Production bindings.\n${PROD_PROFILE}`;

function entryGroupDir(): string {
  return path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
}

function writeRoundTripWorkspace(profile = ROUND_TRIP_PROFILE): void {
  fs.writeFileSync(
      path.join(dir, 'catalog.yaml'),
      'scope: semantic-model.test-project.us.commerce_eg\n');
  fs.mkdirSync(entryGroupDir(), {recursive: true});
  fs.writeFileSync(path.join(entryGroupDir(), 'commerce.yaml'), ROUND_TRIP_MODEL);
  fs.writeFileSync(
      path.join(entryGroupDir(), 'commerce.profile.prod.yaml'), profile);
}

// The engine of a Cloud SQL instance, as its tables' entry types name it.
type CloudSqlEngine = 'mysql'|'postgresql'|'sqlserver';

// The type of the entry Dataplex keeps for the table whose system entry is
// `name`, as a full name: the live types of a BigQuery, BigLake, Spanner and
// AlloyDB table (2026-10-27), and the Cloud SQL table type of `engine`.
// Dataplex knows each instance's engine; a name in a schema cannot tell
// PostgreSQL from SQL Server, so without `engine` a table in a schema is
// PostgreSQL's and any other MySQL's.
function systemEntryType(name: string, engine?: CloudSqlEngine): string {
  const group = /\/entryGroups\/@([a-z]+)\//.exec(name)![1];
  const type = group === 'cloudsql' ?
      `cloudsql-${engine ?? (name.includes('/schemas/') ? 'postgresql' : 'mysql')}-table` :
      {bigquery: 'bigquery-table', biglake: 'biglake-table',
       spanner: 'cloud-spanner-table', alloydb: 'alloydb-table'}[group];
  return `projects/655216118709/locations/global/entryTypes/${type}`;
}

// An in-memory catalog that push writes into and pull reads from. Every
// client call the two legs make is answered here, and fetch throws, so no
// test reaches the network. `cloudSqlEngine` is the engine of every Cloud SQL
// instance.
function fakeCatalog(opts: {cloudSqlEngine?: CloudSqlEngine} = {}) {
  const entries = new Map<string, Entry>();
  const P = CatalogClient.prototype;
  spyOn(globalThis, 'fetch').mockImplementation((async () => {
    throw new Error('a test made a network call');
  }) as any);
  spyOn(P, 'getEntryGroup').mockResolvedValue({status: 200} as any);
  // A list returns entries without their aspects.
  const list = spyOn(P, 'listEntries').mockImplementation(async function*() {
    for (const e of entries.values()) {
      yield {name: e.name, entryType: e.entryType, parentEntry: e.parentEntry};
    }
  } as any);
  // Writes after the first `stop.after`, and writes of an entry `stop.fails`
  // names, fail, as when a push stops partway.
  const stop = {after: Infinity, fails: (_name: string) => false};
  const stopped = (name = '') => stop.after-- <= 0 || stop.fails(name);
  const INJECTED = {status: 500, message: 'injected'};
  const create = spyOn(P, 'createEntry')
                     .mockImplementation(async (...args: any[]) => {
                       const entry: Entry = args[4];
                       if (entries.has(entry.name)) return {status: 409};
                       if (stopped(entry.name)) return INJECTED;
                       entries.set(entry.name, structuredClone(entry));
                       return {status: 200, result: entry};
                     });
  // An update leaves the aspects alone when its mask does not name them.
  spyOn(P, 'updateEntry').mockImplementation(async (entry, mask) => {
    if (stopped(entry.name)) return INJECTED;
    const aspects = mask?.includes('aspects') ?
        entry.aspects :
        entries.get(entry.name)?.aspects;
    entries.set(entry.name, structuredClone({...entry, aspects}));
    return {status: 200, result: entry};
  });
  const del = spyOn(P, 'deleteEntry').mockImplementation(async (...args: any[]) => {
    if (stopped()) return INJECTED;
    const deleted = new Set<string>();
    for (const name of entries.keys()) {
      if (name.endsWith(`/entries/${args[3]}`)) {
        entries.delete(name);
        deleted.add(name);
      }
    }
    let progress = deleted.size > 0;
    while (progress) {
      progress = false;
      for (const [name, entry] of entries) {
        if (entry.parentEntry && deleted.has(entry.parentEntry)) {
          entries.delete(name);
          deleted.add(name);
          progress = true;
        }
      }
    }
    return {status: 200};
  });
  // A lookup returns only the aspects it asks for. A table's own entry, in a
  // system entry group such as `@bigquery`, is Dataplex's, not push's: it is
  // found, as it is for every table that exists.
  spyOn(P, 'lookupEntry')
      .mockImplementation(async (_p: string, _l: string, name: string,
                                 lookupOpts: {aspects?: string[]} = {}) => {
        const aspectTypes = lookupOpts.aspects;
        if (name.includes('/entryGroups/@')) {
          return {status: 200, result: {name, entryType: systemEntryType(name, opts.cloudSqlEngine)}};
        }
        const e = entries.get(name);
        if (!e) return {status: 404, message: 'not found'};
        const aspects = Object.fromEntries(
            Object.entries(e.aspects ?? {})
                .filter(([, a]) => (aspectTypes ?? []).includes(a.aspectType!)));
        return {status: 200, result: {...structuredClone(e), aspects}};
      });
  // A get returns the entry without its aspects.
  spyOn(P, 'getEntry').mockImplementation(async (...[p, l, g, id]: any[]) => {
    const e = entries.get(
        `projects/${p}/locations/${l}/entryGroups/${g}/entries/${id}`);
    return e ? {status: 200, result: {...structuredClone(e), aspects: {}}} :
               {status: 404, message: 'not found'};
  });
  // A link lookup returns the stored links that reference the entry.
  const links = new Map<string, EntryLink>();
  spyOn(P, 'lookupEntryLinks')
      .mockImplementation(async (_p: string, _l: string, {entry}) => ({
        status: 200,
        result: [...links.values()]
                    .filter(l => l.entryReferences.some(r => r.name === entry))
                    .map(l => structuredClone(l)),
      }));
  spyOn(P, 'createEntryLink').mockImplementation(async (...args: any[]) => {
    const link: EntryLink = args[4];
    if (stopped()) return INJECTED;
    if (links.has(link.name!)) return {status: 409};
    links.set(link.name!, structuredClone(link));
    return {status: 200};
  });
  spyOn(P, 'updateEntryLink').mockImplementation(async (link) => {
    const stored = links.get(link.name!);
    if (!stored) return {status: 404, message: 'not found'};
    stored.aspects = {...stored.aspects, ...structuredClone(link.aspects)};
    return {status: 200, result: stored};
  });
  return {entries, create, list, del, stop};
}

// Every file under the entry group directory, with its text.
const localFiles = (): Record<string, string> => Object.fromEntries(
    (fs.readdirSync(entryGroupDir(), {recursive: true}) as string[])
        .map(f => path.join(entryGroupDir(), f))
        .filter(f => fs.statSync(f).isFile())
        .map(f => [f, fs.readFileSync(f, 'utf8')]));

// Mocks the BigQuery leg's live checks and deploy, and returns the deploy's
// mock.
function mockBigQuery() {
  spyOn(validateMod, 'validateBigQueryDataSources').mockResolvedValue([]);
  spyOn(validateMod, 'validateBigQueryActionStatements').mockResolvedValue([]);
  return spyOn(bqLeg, 'deployBigQuery').mockResolvedValue(
      {success: true, deployed: 1, ddl: [], warnings: []} as any);
}

function messages(spy: any): string {
  return spy.mock.calls.map((c: any[]) => c.map(String).join(' ')).join('\n');
}

// The catalog answers a Cloud SQL table's entry with its engine's type, which
// gives the push the table's dialect, as it answers every other table's.
describe('push checks that each file is valid UTF-8', () => {
  // A first line holding a Latin-1 é. Read as UTF-8, it becomes U+FFFD.
  const latin1 = (text: string) => Buffer.concat(
      [Buffer.from('# caf'), Buffer.from([0xe9]), Buffer.from(`\n${text}`)]);
  for (const [file, text] of [
         ['commerce.yaml', ROUND_TRIP_MODEL],
         ['commerce.profile.prod.yaml', ROUND_TRIP_PROFILE],
         ['commerce.overview.md', 'Orders and customers.\n'],
       ]) {
    test(`a ${file} that is not valid UTF-8 fails the push, naming it`,
         async () => {
           writeRoundTripWorkspace();
           fs.writeFileSync(path.join(entryGroupDir(), file), latin1(text));
           const {create} = fakeCatalog();
           const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

           expect(await push({deployment: false})).toBe(1);
           expect(messages(errorSpy))
               .toContain(
                   `Error: File '${file}' is not valid UTF-8; save it as ` +
                   `UTF-8.`);
           expect(create).not.toHaveBeenCalled();
         });
  }

  test('a file holding U+FFFD as text is pushed', async () => {
    writeRoundTripWorkspace(
        `# \uFFFD marks a lost character.\n${ROUND_TRIP_PROFILE}`);
    fs.writeFileSync(
        path.join(entryGroupDir(), 'commerce.overview.md'), '\uFFFD\n');
    fakeCatalog();

    expect(await push({deployment: false})).toBe(0);
  });
});


describe('a profile file that binds a Cloud SQL table', () => {
  const CLOUDSQL = 'cloudsql.googleapis.com/projects/test-project/locations/' +
      'us-central1/instances/shop/databases/sales';
  for (const [engine, table] of [
    ['mysql', `${CLOUDSQL}/tables/customer`],
    ['postgresql', `${CLOUDSQL}/schemas/public/tables/customer`],
    ['sqlserver', `${CLOUDSQL}/schemas/dbo/tables/customer`],
  ] as const) {
    test(`is pushed, for ${engine}`, async () => {
      writeRoundTripWorkspace(
          PROD_PROFILE.replace(/source: .*/, `source: ${table}`));
      fakeCatalog({cloudSqlEngine: engine});
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

      expect(await push({deployment: false})).toBe(0);
      expect(messages(errorSpy)).toBe('');
      // The table is looked up once, and its entry names its engine.
      const lookup = CatalogClient.prototype.lookupEntry as unknown as Mock<any>;
      const types = (await Promise.all(lookup.mock.results.map(r => r.value)))
                        .map(a => a.result?.entryType as string)
                        .filter(t => t.includes('/cloudsql-'));
      expect(types).toEqual([
          `projects/655216118709/locations/global/entryTypes/cloudsql-${engine}-table`]);
    });
  }

  // A model file in a version this kcmd does not support gives the version
  // error. Push, kcmd profiles and skills-generate look up no table of it or
  // of its profile files first. Push and kcmd profiles keep the lookups of
  // every other model file. With the 0.3 flag on, kcmd supports no 0.2.0.dev0
  // version, and a vanilla model file in one gets the version error in place
  // of the refusal of a profile file beside it.
  const TABLE = `${CLOUDSQL}/tables/customer`;
  // The model file with the version line `version`, on TABLE.
  const onTable = (version: string) =>
      ROUND_TRIP_MODEL.replace('version: "0.3.0.dev0/google"\n', version)
          .replace(/source: .*/, `source: ${TABLE}`);
  const onTable02 = (version: string, key: 'entities'|'datasets' = 'entities') =>
      `${version}semantic_model:\n  - name: commerce\n    ${key}:\n` +
      `      - name: Customer\n        source: ${TABLE}\n` +
      '        primary_key: [key]\n        fields:\n' +
      '          - { name: key, expression: c_key }\n';
  const PROD_PROFILE_02 = (source: string) =>
      `name: prod\nentities:\n  - name: Customer\n    source: ${source}\n` +
      '    primary_key: [key]\n    fields:\n' +
      '      - { name: key, expression: cust_key }\n';
  const ON_0_3 = "is not supported by this kcmd; expected '0.3.0.dev0' or " +
      "'0.3.0.dev0/google'.";
  const ON_0_2 = "is not supported by this kcmd; expected '0.2.0.dev0' or " +
      "'0.2.0.dev0/google'.";
  // Each row gives the model file, the error, and the flag, which is on
  // unless the row sets it.
  test.each<[string, string, string|undefined, string?]>([
    ['of version 0.4.0', onTable('version: "0.4.0"\n'),
     "version '0.4.0' is not supported by this kcmd"],
    ['with no version', onTable(''), undefined],
    ['with an empty version', onTable('version: ""\n'), undefined],
    ['with a number for its version', onTable('version: 0.4\n'), undefined],
    ['that does not parse',
     onTable('version: "0.4.0"\nversion: "0.4.0"\n'), undefined],
    ['whose top level is a list', '- version: "0.4.0"\n', undefined],
    ['of version 0.2.0.dev0/google, with the 0.3 flag on',
     onTable02('version: "0.2.0.dev0/google"\n'),
     `version '0.2.0.dev0/google' ${ON_0_3}`],
    ['of version 0.2.0.dev0, with the 0.3 flag on',
     onTable02('version: "0.2.0.dev0"\n', 'datasets'),
     `version '0.2.0.dev0' ${ON_0_3}`],
    ['of version 0.3.0.dev0/google, with the 0.3 flag off',
     onTable('version: "0.3.0.dev0/google"\n'),
     `version '0.3.0.dev0/google' ${ON_0_2}`, '0'],
    ['of version 0.3.0.dev0, with the 0.3 flag off',
     onTable('version: "0.3.0.dev0"\n')
         .replace(/\ndeployments:[\s\S]*?\nentities:/, '\ndatasets:'),
     `version '0.3.0.dev0' ${ON_0_2}`, '0'],
  ])('a model file %s, on tables whose lookups fail',
     async (_, model, error, flag = '1') => {
       writeRoundTripWorkspace(
           model.includes('0.2.0.dev0') ?
               PROD_PROFILE_02(TABLE) :
               PROD_PROFILE.replace(/source: .*/, `source: ${TABLE}`));
       fs.writeFileSync(path.join(entryGroupDir(), 'commerce.yaml'), model);
       const lookup = spyOn(CatalogClient.prototype, 'lookupEntry')
                          .mockResolvedValue({status: 403, message: 'denied'});
       const skills = () => skillsGenerate({out: 'skills', force: true});
       for (const run of [() => push({validateOnly: true}), () => profiles({}),
                          skills]) {
         (console.error as Mock<any>).mockClear();
         lookup.mockClear();
         expect(await (flag === '0' ? withOssie03('0', run) : run())).toBe(1);
         if (error) {
           expect(messages(console.error)).toContain(error);
           expect(lookup).not.toHaveBeenCalled();
         } else if (run !== skills) {
           expect(lookup).toHaveBeenCalled();
         }
       }
     });

  for (const [label, flag, version, modelText, profileText, refused] of [
    ['with the 0.3 flag on', '1', '0.2.0.dev0/google',
     onTable02('version: "0.2.0.dev0/google"\n').replace(TABLE, CUSTOMER_TABLE),
     PROD_PROFILE_02(CUSTOMER_TABLE),
     `version '0.2.0.dev0/google' ${ON_0_3}`],
    ['with the 0.3 flag off', '0', '0.3.0.dev0/google',
     ROUND_TRIP_MODEL, ROUND_TRIP_PROFILE,
     `version '0.3.0.dev0/google' ${ON_0_2}`],
  ] as const) {
    test(`${label}, kcmd profiles with --profile or --print-store and the ` +
             `runtime refuse a ${version} model file for its version`,
         async () => {
           const run = async () => {
             writeRoundTripWorkspace(profileText);
             fs.writeFileSync(
                 path.join(entryGroupDir(), 'commerce.yaml'), modelText);
             for (const options of [{profile: 'prod'}, {printStore: true}]) {
               (console.error as Mock<any>).mockClear();
               expect(await profiles(options)).toBe(1);
               expect(messages(console.error)).toContain(refused);
             }
             const runtimes =
                 await createSemanticRuntimes({ctx: CTX, onWarning: () => {}});
             expect('error' in runtimes && runtimes.error).toContain(refused);
           };
           await (flag === '0' ? withOssie03('0', run) : run());
         });
  }
});


describe('a push of overview sidecars', () => {
  // Push still reads each profile file, to check it. A push of a model with no
  // deployments list and a --no-deployment push both write each overview
  // sidecar into its entry's overview aspect, and a malformed sidecar stops
  // them before they read the catalog.
  test('push writes the overview sidecars, with --no-deployment too; a ' +
           'malformed sidecar or profile file fails it',
       async () => {
         writeRoundTripWorkspace();
         const write = (name: string, text: string) => {
           fs.mkdirSync(path.dirname(path.join(entryGroupDir(), name)),
                        {recursive: true});
           fs.writeFileSync(path.join(entryGroupDir(), name), text);
         };
         write('commerce.overview.md',
               '---\ncontentType: MARKDOWN\n---\n# Commerce\n');
         // A sidecar with no frontmatter is stored with LF line endings too.
         write('commerce/entities/Customer.overview.md',
               'A buyer.\r\nOn Windows.\r\n');
         const {entries, create, list} = fakeCatalog();
         const overview = (id: string) =>
             entries
                 .get('projects/test-project/locations/us/entryGroups/' +
                      `commerce_eg/entries/${id}`)!
                 .aspects!['dataplex-types.global.overview'].data;
         const pushes = [
           {options: {}, model: withoutDeployments(ROUND_TRIP_MODEL)},
           {options: {deployment: false}, model: ROUND_TRIP_MODEL},
         ];
         for (const {options, model} of pushes) {
           write('commerce.yaml', model);
           expect(await push(options)).toBe(0);
           expect(overview('commerce'))
               .toEqual({content: '# Commerce', contentType: 'MARKDOWN'});
           expect(overview('commerce/entities/Customer'))
               .toEqual({content: 'A buyer.\nOn Windows.'});
         }

         write('commerce/metrics/revenue.overview.md',
               '---\ncontentType: TEXT\n---\nNet.\n');
         const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
         for (const {options, model} of pushes) {
           write('commerce.yaml', model);
           list.mockClear();
           create.mockClear();
           errorSpy.mockClear();
           expect(await push(options)).toBe(1);
           expect(messages(errorSpy)).toBe(
               'Error: Overview sidecar ' +
               "'commerce/metrics/revenue.overview.md': contentType is " +
               "MARKDOWN or HTML, not 'TEXT'.");
           expect(list).not.toHaveBeenCalled();
           expect(create).not.toHaveBeenCalled();
         }

         writeRoundTripWorkspace('name: [unterminated\n');
         errorSpy.mockClear();
         expect(await push({deployment: false})).toBe(1);
         expect(messages(errorSpy)).toContain('commerce.profile.prod.yaml');
         write('commerce.yaml', withoutDeployments(ROUND_TRIP_MODEL));
         errorSpy.mockClear();
         expect(await push({})).toBe(1);
         expect(messages(errorSpy)).toContain('commerce.profile.prod.yaml');
       });
});


// The table profile prod binds Customer to.
const CUSTOMER_TABLE =
    'bigquery.googleapis.com/projects/test-project/datasets/d/tables/customer';
// A model pulled from the catalog, with an entity and profile prod, which push
// accepts.
const SECOND_GEN: SemanticModel = {
  version: '0.3.0.dev0/google',
  name: 'commerce',
  relationships: [],
  metrics: [],
  profiles: [{
    name: 'prod',
    entities: [{
      name: 'Customer',
      source: CUSTOMER_TABLE,
      fields: [{name: 'id', dialects: [{dialect: 'ANSI_SQL', expression: 'c_id'}]}],
    }],
    relationships: [],
    metricsExclude: '*',
  }],
  entities: [{
    name: 'Customer', dataSource: '', keys: [], fields: [{name: 'id'}],
  }],
};
const SECOND_GEN_VANILLA: SemanticModel = {
  ...SECOND_GEN,
  version: '0.3.0.dev0',
  profiles: [{
    ...SECOND_GEN.profiles![0],
    metricsExclude: undefined,
  }],
  entities: [{
    name: 'Customer', dataSource: 'test-project.d.customer',
    authoredSource: CUSTOMER_TABLE, keys: [],
    fields: [{name: 'id', dialects: [{dialect: 'ANSI_SQL', expression: 'c_id'}]}],
  }],
};
// What a pull of `model` returns.
const pulled =
    (model = SECOND_GEN, overviews?: Map<string, OverviewSidecar>) =>
        spyOn(pullKc, 'pullKnowledgeCatalog').mockResolvedValue({
          models: [model], warnings: [],
          ...(overviews ? {overviews} : {}),
        });
// The files pull writes for `model`, by name.
const serializedFiles = (model = SECOND_GEN): Record<string, string> =>
    Object.fromEntries(osi.serializeModelFiles(model, {logical: true})
                           .files.map(f => [f.fileName, f.content]));
const local = (name: string) => path.join(entryGroupDir(), name);
// How a message names a local file: relative to the workspace.
const shown = (name: string) =>
    path.join('catalog', 'EntryGroups', 'commerce_eg', name);
// A workspace holding the model file and two profile files, of which the
// catalog has only `prod`. Push accepts `dev` beside the catalog's model.
const withStaleProfile = () => {
  writeRoundTripWorkspace('name: prod\n');
  fs.writeFileSync(
      local('commerce.profile.dev.yaml'),
      `name: dev\nentities:\n  - name: Customer\n    source: ${
          CUSTOMER_TABLE}\n    fields: [{ name: id, expression: ${ansiExpr('c_id')} }]\n`);
};


// Push, `kcmd profiles` and `kcmd skills-generate` refuse each legacy profile
// form before they read a model, and name every one found. Pull still works
// beside them, so an author can pull before moving to the current forms.
describe('the legacy profile forms', () => {
  const forms: Array<[string, () => void, string[]]> = [
    [
      'default_profile in catalog.yaml',
      () => fs.appendFileSync('catalog.yaml', 'default_profile: prod\n'),
      [`'default_profile' in catalog.yaml is no longer supported; specify ` +
       `'profile:' on each entry under 'deployments:' in your model YAML.`],
    ],
    [
      'a <model>.profiles/ directory',
      () => {
        fs.mkdirSync(local('commerce.profiles'));
        fs.writeFileSync(local('commerce.profiles/prod.yaml'), PROD_PROFILE);
      },
      [`Legacy profile directory 'commerce.profiles/' is no longer ` +
       `supported; rename profile files to 'commerce.profile.<name>.yaml' ` +
       `beside 'commerce.yaml'.`],
    ],
    [
      'a profile file with no model file',
      () => fs.writeFileSync(local('gone.profile.prod.yaml'), PROD_PROFILE),
      [`Profile file 'gone.profile.prod.yaml' has no 'gone.yaml' beside it.`],
    ],
    [
      'a nameless profile file with no model file',
      () => fs.writeFileSync(local('gone.profile.yaml'), PROD_PROFILE),
      [`Profile file 'gone.profile.yaml' has no 'gone.yaml' beside it.`],
    ],
  ];
  const commands: Array<() => Promise<number>> = [
    () => push({validateOnly: true}),
    () => profiles({profile: 'prod'}),
    () => profiles({printStore: true, profile: 'prod'}),
    () => skillsGenerate({profile: 'prod'}),
  ];

  for (const [form, setup, errors] of [
         ...forms,
         [
           'every form at once', () => forms.forEach(([, s]) => s()),
           forms.flatMap(([, , e]) => e)
         ] as const,
       ]) {
    test(`${form} stops push, profiles and skills-generate, not pull`,
         async () => {
           writeRoundTripWorkspace();
           setup();
           const errorSpy =
               spyOn(console, 'error').mockImplementation(() => {});
           for (const run of commands) {
             errorSpy.mockClear();
             expect(await run()).toBe(1);
             expect(errorSpy.mock.calls.map(c => c.join(' ')))
                 .toEqual(errors.map(e => `Error: ${e}`));
           }
           pulled();
           expect(await pull()).toBe(0);
         });
  }
});


// A pull changes a local model or profile file only where the catalog
// differs from it. The rest keeps its comments, key order and style, and the
// forms pull would write differently, such as a string `ai_context`, the
// order of entities and metrics, custom ai_context members and
// `metrics_exclude`. So a file that already holds what the catalog holds
// stays byte for byte. A file that does not exist, or that pull cannot change
// that way, is written in full.
describe('a pull after a push', () => {
  const ansi = (sql: string) =>
      `{nonportable_dialects: [{dialect: ANSI_SQL, expression: "${sql}"}]}`;
  const MODEL = `# Hand-written model.
version: "0.3.0.dev0/google"
description: Orders and customers   # before name
name: commerce
ai_context: Answer in dollars.
entities:
  - name: Order
    primary_key: [id]
    ai_context:
      instructions: An order.
      custom: {zeta: 1, alpha: 2}
    fields:
      - { name: id }
      - { name: buyer }
  - name: Customer
    primary_key: [key]
    fields:
      - { name: key, label: Customer ID }   # flow style
relationships:
  - { name: placed_by, from: Order, to: Customer, from_columns: [buyer], to_columns: [key] }
metrics:
  - { name: orders, expression: ${ansi('COUNT(Order.id)')} }
  - { name: customers, expression: ${ansi('COUNT(Customer.key)')} }
  - { name: buyers, expression: ${ansi('COUNT(Order.buyer)')} }
`;
  const TABLES = 'bigquery.googleapis.com/projects/test-project/datasets/prod/tables';
  const PROFILE = `# Production bindings.
name: prod
entities:
  - name: Order
    source: ${TABLES}/orders
    primary_key: [id]
    fields: [{ name: id, expression: ${ansi('o_id')} }, { name: buyer, expression: ${ansi('o_buyer')} }]
  - name: Customer
    source: ${TABLES}/customer
    primary_key: [key]
    fields: [{ name: key, expression: ${ansi('c_key')} }]
relationships:
  - { name: placed_by, from_columns: [buyer], to_columns: [key] }
metrics_exclude: [orders, customers]
`;
  // A vanilla-flavor model, which binds each dataset to its table and writes
  // each expression as a list of dialects.
  const VANILLA = `# Hand-written vanilla model.
version: "0.3.0.dev0"
description: Orders and customers   # before name
name: commerce
ai_context: Answer in dollars.
datasets:
  - name: Order
    source: ${TABLES}/orders
    primary_key: [id]
    ai_context:
      instructions: An order.
      custom: {zeta: 1, alpha: 2}
    fields:
      - { name: id, expression: ${ansi('o_id')} }
      - { name: buyer, expression: ${ansi('o_buyer')} }
  - name: Customer
    source: ${TABLES}/customer
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansi('c_key')} }   # flow style
relationships:
  - { name: placed_by, from: Order, to: Customer, from_columns: [buyer], to_columns: [key] }
metrics:
  - { name: orders, expression: ${ansi('COUNT(Order.id)')} }
  - { name: customers, expression: ${ansi('COUNT(Customer.key)')} }
`;

  // Writes `files` into the scope's entry group directory, and pushes them.
  async function pushed(files: Record<string, string>) {
    fs.writeFileSync(
        path.join(dir, 'catalog.yaml'),
        'scope: semantic-model.test-project.us.commerce_eg\n');
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(local(name)), {recursive: true});
      fs.writeFileSync(local(name), text);
    }
    const catalog = fakeCatalog();
    expect(await push({deployment: false})).toBe(0);
    // The catalog stands for a push from another workspace: this one keeps no
    // record of it, so its local files read as an older copy, not as edits
    // made since the push (see semantic_sync_state.test.ts for those).
    fs.rmSync(path.join(dir, '.kcmd'), {recursive: true, force: true});
    return catalog;
  }

  // Push checks a profile without the model's actions, so a `sql` executor in
  // the model does not count against the profile file.
  const WITH_SQL_ACTION = `${MODEL}actions:
  - name: CloseBooks
    executor: {sql: {statements: ["UPDATE ledger SET closed = TRUE"]}}
`;
  // Push checks a profile without its own actions too, so a GOOGLE block
  // profile that binds an action the vanilla model cannot declare counts as
  // the catalog's.
  const ansiObj = (expression: string) =>
      ({nonportable_dialects: [{dialect: 'ANSI_SQL', expression}]});
  const BLOCK_DATA = {profiles: [{
    name: 'prod',
    entities: [
      {name: 'Order', source: `${TABLES}/orders`, primary_key: ['id'],
       fields: [{name: 'id', expression: ansiObj('o_id')},
                {name: 'buyer', expression: ansiObj('o_buyer')}]},
      {name: 'Customer', source: `${TABLES}/customer`, primary_key: ['key'],
       fields: [{name: 'key', expression: ansiObj('c_key')}]},
    ],
    relationships:
        [{name: 'placed_by', from_columns: ['buyer'], to_columns: ['key']}],
  }]};
  // `model` with a GOOGLE block holding `data` as a YAML mapping and a comment
  // on its `vendor_name` line.
  const withBlock = (data: object, model = VANILLA) => model.replace(
      'ai_context: Answer in dollars.\n',
      'ai_context: Answer in dollars.\nnonportable_extensions:\n' +
          '  - vendor_name: GOOGLE   # bindings\n    data:\n' +
          yaml.stringify(data, {lineWidth: 0})
              .trimEnd()
              .replace(/^/gm, '      ') +
          '\n');
  const WITH_BLOCK_ACTION = withBlock({profiles: [{
    ...BLOCK_DATA.profiles[0],
    actions: [{name: 'Refund', executor: null}],
  }]});
  for (const [flavor, files] of [
    ['Google-flavor', {'commerce.yaml': MODEL, 'commerce.profile.prod.yaml': PROFILE}],
    ['vanilla', {'commerce.yaml': VANILLA}],
    ['Google-flavor with a sql action',
     {'commerce.yaml': WITH_SQL_ACTION, 'commerce.profile.prod.yaml': PROFILE}],
    ['vanilla with a GOOGLE block profile that binds an action',
     {'commerce.yaml': WITH_BLOCK_ACTION}],
    // Push stores a sidecar's text with LF line endings and without trailing
    // blank lines, so a sidecar that reads as the catalog's overview keeps its
    // bytes.
    ['Google-flavor and overview sidecar', {
      'commerce.yaml': MODEL,
      'commerce.overview.md':
          '---\ncontentType: MARKDOWN\n---\nTrailing blank lines.\n\n\n',
      'commerce/entities/Customer.overview.md':
          '---\r\ncontentType: MARKDOWN\r\n---\r\n# Customer\r\n\r\nOn Windows.\r\n',
      'commerce/entities/Order.overview.md':
          '---\ncontentType: MARKDOWN\n---\nNo final newline.',
      'commerce/metrics/orders.overview.md': 'No frontmatter.\r\nOn Windows.\r\n',
    }],
  ] as const) {
    test(`that changes nothing keeps the ${flavor} files byte for byte`,
         async () => {
           await pushed(files);
           const logSpy = console.log as Mock<any>;
           logSpy.mockClear();

           expect(await pull()).toBe(0);
           expect(localFiles()).toEqual(
               Object.fromEntries(Object.entries(files).map(
                   ([name, text]) => [local(name), text])));
           for (const name of Object.keys(files)) {
             expect(messages(logSpy)).toContain(`unchanged ${shown(name)}`);
           }
         });
  }

  // Pull writes an action statement on one line, so YAML joins no lines of
  // it and push accepts it again.
  test('a pulled long action statement pushes again', async () => {
    await pushed({
      'commerce.yaml': WITH_SQL_ACTION.replace(
          'UPDATE ledger SET closed = TRUE',
          "UPDATE ledger SET note = CONCAT(note, ' -- closed by the " +
              "nightly job') WHERE closed = FALSE"),
      'commerce.profile.prod.yaml': PROFILE,
    });
    fs.rmSync(local('commerce.yaml'));

    expect(await pull()).toBe(0);
    expect(await push({deployment: false})).toBe(0);
  });

  // A statement that holds a carriage return is written double-quoted, and
  // pull keeps it on one line too.
  test('a pulled statement with a carriage return stays on one line', async () => {
    const statement =
        'UPDATE ledger SET closed = TRUE -- all of them\\r\\nWHERE closed = FALSE';
    await pushed({
      'commerce.yaml': WITH_SQL_ACTION.replace('UPDATE ledger SET closed = TRUE', statement),
      'commerce.profile.prod.yaml': PROFILE,
    });
    fs.rmSync(local('commerce.yaml'));

    expect(await pull()).toBe(0);
    expect(fs.readFileSync(local('commerce.yaml'), 'utf8')).toContain(`- "${statement}"`);
  });

  // Pull keeps a statement that YAML reads as the catalog holds it, and warns
  // when push refuses it.
  test('a kept statement that push refuses draws push\'s error', async () => {
    await pushed({'commerce.yaml': WITH_SQL_ACTION, 'commerce.profile.prod.yaml': PROFILE});
    const kept = WITH_SQL_ACTION.replace(
        '{sql: {statements: ["UPDATE ledger SET closed = TRUE"]}}',
        '\n      sql:\n        statements:\n' +
            '          - UPDATE ledger SET closed = TRUE # all rows');
    fs.writeFileSync(local('commerce.yaml'), kept);
    (console.warn as Mock<any>).mockClear();

    expect(await pull()).toBe(0);
    expect(fs.readFileSync(local('commerce.yaml'), 'utf8')).toBe(kept);
    expect(messages(console.warn)).toContain(
        'has a sql executor whose statement 1 has a comment on the same line');
  });

  // `text` with each pair of `pairs` replaced, each first part found once.
  const edited = (text: string, ...pairs: Array<[string, string]>) =>
      pairs.reduce((t, [from, to]) => {
        expect(t.split(from)).toHaveLength(2);
        return t.replace(from, to);
      }, text);
  // MODEL and PROFILE with an entity, a field, a metric and the profile's
  // entry for the entity added, each new item with a comment.
  const LARGER = edited(
      MODEL,
      ['      - { name: key, label: Customer ID }   # flow style\n',
       '      - { name: key, label: Customer ID }   # flow style\n' +
           '      - { name: since }   # added\n'],
      ['relationships:\n',
       '  - name: Item   # added\n    primary_key: [sku]\n' +
           '    fields:\n      - { name: sku }\n' +
           'relationships:\n'],
      [`  - { name: buyers, expression: ${ansi('COUNT(Order.buyer)')} }\n`,
       `  - { name: buyers, expression: ${ansi('COUNT(Order.buyer)')} }\n` +
           `  - { name: items, expression: ${ansi('COUNT(Item.sku)')} }   # added\n`]);
  const LARGER_PROFILE = edited(
      PROFILE,
      [`    fields: [{ name: key, expression: ${ansi('c_key')} }]\n`,
       `    fields: [{ name: key, expression: ${ansi('c_key')} }, ` +
           `{ name: since, expression: ${ansi('c_since')} }]\n` +
           `  - name: Item   # added\n    source: ${TABLES}/item\n` +
           '    primary_key: [sku]\n' +
           `    fields: [{ name: sku, expression: ${ansi('i_sku')} }]\n`]);
  // MODEL and PROFILE after a pull of LARGER and LARGER_PROFILE. Each new item
  // is written in pull's form, and goes after the item it follows in pull's
  // order, where entities, metrics and relationships are sorted by name.
  const ADDED = edited(
      MODEL,
      ['   # flow style\n', '   # flow style\n      - name: since\n'],
      ['relationships:\n',
       '  - name: Item\n    primary_key:\n      - sku\n' +
           '    fields:\n      - name: sku\nrelationships:\n'],
      [`  - { name: customers, expression: ${ansi('COUNT(Customer.key)')} }\n`,
       `  - { name: customers, expression: ${ansi('COUNT(Customer.key)')} }\n` +
           '  - name: items\n    entity: Item\n    expression:\n' +
           '      nonportable_dialects:\n        - dialect: ANSI_SQL\n' +
           '          expression: COUNT(Item.sku)\n']);
  const ADDED_PROFILE = edited(
      PROFILE,
      [`{ name: key, expression: ${ansi('c_key')} }]\n`,
       `{ name: key, expression: ${ansi('c_key')} }, ` +
           `{ name: since, expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: c_since }] } }]\n` +
           `  - name: Item\n    source: ${TABLES}/item\n` +
           '    primary_key:\n      - sku\n' +
           '    fields:\n      - name: sku\n        expression:\n' +
           '          nonportable_dialects:\n            - dialect: ANSI_SQL\n' +
           '              expression: i_sku\n']);
  const BOTH = (model: string, profile = PROFILE) =>
      ({'commerce.yaml': model, 'commerce.profile.prod.yaml': profile});
  // BLOCK_DATA with `edit` applied to a copy.
  const blockData = (edit: (d: typeof BLOCK_DATA) => void) => {
    const d = structuredClone(BLOCK_DATA);
    edit(d);
    return d;
  };
  // VANILLA with a dataset added, written by hand and in pull's form, and
  // BLOCK_DATA with its binding.
  const withItem = (dataset: string) => edited(
      VANILLA,
      ['relationships:\n',
       `  - name: Item\n    source: ${TABLES}/item\n${dataset}` +
           'relationships:\n']);
  const VANILLA_ITEM = withItem(
      `    primary_key: [sku]\n    fields:\n` +
      `      - { name: sku, expression: ${ansi('i_sku')} }\n`);
  const PULLED_ITEM = withItem(
      '    primary_key:\n      - sku\n    fields:\n' +
      '      - name: sku\n        expression:\n' +
      '          nonportable_dialects:\n            - dialect: ANSI_SQL\n' +
      '              expression: i_sku\n');
  const ITEM_DATA = blockData(d => d.profiles[0].entities.push({
    name: 'Item', source: `${TABLES}/item`, primary_key: ['sku'],
    fields: [{name: 'sku', expression: ansiObj('i_sku')}],
  }));
  // BLOCK_DATA whose profile excludes `metrics`.
  const excluding = (metrics: string[]) => blockData(
      d => Object.assign(d.profiles[0], {metrics_exclude: metrics}));
  // A second profile file, and the files of a model with both profiles.
  const staging = (profile: string) => edited(
      profile, ['# Production bindings.', '# Staging bindings.'],
      ['name: prod', 'name: staging']);
  const ALL = (model: string, profile = PROFILE) => ({
    ...BOTH(model, profile),
    'commerce.profile.staging.yaml': staging(profile),
  });
  // A stale local profile file the catalog does not have. It does not load.
  const STALE = {
    'commerce.profile.dev.yaml':
        'name: dev\nentities: []\nrelationships: []\nmetrics_exclude: [zz]\n',
  };
  // Stale local profile files the layout refuses: one with no profile name in
  // its file name, and one that does not parse.
  const REFUSED = {
    'commerce.profile.yaml': 'name: x\n',
    'commerce.profile.dev.yaml': 'entities: [\n',
  };

  // MODEL with action CloseBooks, whose sql executor runs a statement written
  // as a '|' block and then `second`.
  const STATEMENTS = (second: string) => `${MODEL}actions:
  - name: CloseBooks
    executor:
      sql:
        statements:
          - |
            UPDATE ledger SET closed = TRUE
          - ${second}
`;
  // MODEL with actions CloseBooks, Reopen, Recheck, Audit and Purge, whose
  // statements are written as `lists` after their `statements:`.
  const ACTIONS = (...lists: string[]) => `${MODEL}actions:\n${
      ['CloseBooks', 'Reopen', 'Recheck', 'Audit', 'Purge'].map((name, i) => `  - name: ${name}
    executor:
      sql:
        statements:${lists[i]}
`).join('')}`;

  // Each row pushes the catalog's files, writes the local ones in their
  // place, pulls, and gives the files pull leaves. Only what the catalog
  // changes is written, and the rest keeps its comments, key order and style.
  for (const [what, catalog, locals, want] of [
    [
      'one value of a Google model file',
      BOTH(edited(MODEL, ['Orders and customers', 'Sales'])),
      BOTH(MODEL),
      BOTH(edited(MODEL, ['Orders and customers', 'Sales'])),
    ],
    [
      'one value of a vanilla model file',
      {'commerce.yaml': edited(VANILLA, ['Orders and customers', 'Sales'])},
      {'commerce.yaml': VANILLA},
      {'commerce.yaml': edited(VANILLA, ['Orders and customers', 'Sales'])},
    ],
    // A vanilla model's profiles sit in the `data` of its GOOGLE block,
    // which keeps its layout.
    [
      'one profile source in a vanilla model\'s GOOGLE block',
      {'commerce.yaml': withBlock(blockData(
           d => d.profiles[0].entities[0].source = `${TABLES}/orders_v2`))},
      {'commerce.yaml': withBlock(BLOCK_DATA)},
      {'commerce.yaml': withBlock(blockData(
           d => d.profiles[0].entities[0].source = `${TABLES}/orders_v2`))},
    ],
    [
      'an added dataset and its binding in a vanilla model\'s GOOGLE block',
      {'commerce.yaml': withBlock(ITEM_DATA, VANILLA_ITEM)},
      {'commerce.yaml': withBlock(BLOCK_DATA)},
      // The new dataset is written in pull's form, and its binding in the
      // block's layout.
      {'commerce.yaml': withBlock(ITEM_DATA, PULLED_ITEM)},
    ],
    [
      'a removed dataset and its binding in a vanilla model\'s GOOGLE block',
      {'commerce.yaml': withBlock(BLOCK_DATA)},
      {'commerce.yaml': withBlock(ITEM_DATA, VANILLA_ITEM)},
      {'commerce.yaml': withBlock(BLOCK_DATA)},
    ],
    // An unchanged '|' statement keeps its text when the one after it
    // changes.
    [
      'one of two action statements',
      BOTH(STATEMENTS('DELETE FROM ledger WHERE closed = TRUE')),
      BOTH(STATEMENTS('DELETE FROM ledger WHERE closed = FALSE')),
      BOTH(STATEMENTS('DELETE FROM ledger WHERE closed = TRUE')),
    ],
    // A statement pull writes where a comment comes to end it is
    // double-quoted, since push refuses it plain, also when a comment ended it
    // in the local file's flow list or anchor. A statement the local file
    // already writes so and pull leaves alone stays as written.
    [
      'action statements a comment comes to follow',
      BOTH(ACTIONS(
          '\n          - UPDATE ledger SET closed = TRUE' +
              '\n          - DELETE FROM ledger WHERE closed = FALSE',
          '\n          - UPDATE ledger SET closed = TRUE'.repeat(2),
          ' [UPDATE ledger SET closed = TRUE]',
          '\n          - INSERT INTO audit VALUES (1)' +
              '\n          - UPDATE ledger SET closed = TRUE',
          ' [DELETE FROM audit]')),
      BOTH(ACTIONS(
          '\n          [\n            &close UPDATE ledger SET closed = TRUE # as before' +
              '\n          ] # only closed rows\n            # and none reopened',
          '\n          - *close\n            # as CloseBooks did' +
              '\n          -\n            *close # again',
          ' [*close # as Reopen does\n          ]',
          '\n            # close first\n          - UPDATE ledger SET closed = TRUE',
          '\n          - DELETE FROM audit # keep a week')),
      BOTH(ACTIONS(
          '\n          - "UPDATE ledger SET closed = TRUE" # only closed rows' +
              '\n          - "DELETE FROM ledger WHERE closed = FALSE"' +
              '\n            # and none reopened',
          '\n          - "UPDATE ledger SET closed = TRUE"' +
              '\n            # as CloseBooks did' +
              '\n          -\n            "UPDATE ledger SET closed = TRUE" # again',
          ' ["UPDATE ledger SET closed = TRUE" # as Reopen does\n          ]',
          '\n          - "INSERT INTO audit VALUES (1)"' +
              '\n            # close first\n          - UPDATE ledger SET closed = TRUE',
          '\n          - DELETE FROM audit # keep a week')),
    ],
    [
      'one value of a profile file',
      BOTH(MODEL, edited(PROFILE, ['/orders\n', '/orders_v2\n'])),
      BOTH(MODEL),
      BOTH(MODEL, edited(PROFILE, ['/orders\n', '/orders_v2\n'])),
    ],
    [
      'a string ai_context whose instructions changed',
      BOTH(edited(MODEL, ['Answer in dollars.', 'Answer in euros.'])),
      BOTH(MODEL),
      BOTH(edited(
          MODEL,
          ['ai_context: Answer in dollars.',
           'ai_context:\n  instructions: Answer in euros.'])),
    ],
    [
      'an added entity, field, metric and profile entry',
      BOTH(LARGER, LARGER_PROFILE),
      BOTH(MODEL),
      BOTH(ADDED, ADDED_PROFILE),
    ],
    [
      'a removed entity, field, metric and profile entry, with their comments',
      BOTH(MODEL),
      BOTH(LARGER, LARGER_PROFILE),
      BOTH(MODEL),
    ],
    // Each profile file is read on its own, so one that would not load beside
    // another's local text still changes only what differs.
    [
      'a removed entity, field, metric and entry in two profile files',
      ALL(MODEL),
      ALL(LARGER, LARGER_PROFILE),
      ALL(MODEL),
    ],
    [
      'one value of a profile file beside a stale one that does not load',
      BOTH(MODEL, edited(PROFILE, ['/orders\n', '/orders_v2\n'])),
      {...BOTH(MODEL), ...STALE},
      {
        ...BOTH(MODEL, edited(PROFILE, ['/orders\n', '/orders_v2\n'])),
        ...STALE,
      },
    ],
    [
      'one value of a profile file beside stale ones the layout refuses',
      BOTH(MODEL, edited(PROFILE, ['/orders\n', '/orders_v2\n'])),
      {...BOTH(MODEL), ...REFUSED},
      {
        ...BOTH(MODEL, edited(PROFILE, ['/orders\n', '/orders_v2\n'])),
        ...REFUSED,
      },
    ],
  ] as const) {
    test(`changes only ${what}`, async () => {
      await pushed(catalog);
      for (const [name, text] of Object.entries(locals)) {
        fs.writeFileSync(local(name), text);
      }

      expect(await pull()).toBe(0);
      expect(localFiles()).toEqual(Object.fromEntries(
          Object.entries(want).map(([name, text]) => [local(name), text])));
    });
  }

  // 0.2.0-only jsonLayout fallback (commands.ts:3018-3025,
  // pull_update.ts:116-138, 395-402): in 0.2.0, a GOOGLE block's `data` is a
  // JSON string. When keeping its JSON layout would not hold the catalog's
  // content, `data` is the catalog's, and the rest of the file keeps its text.
  const ansi02 = (sql: string) =>
      `{dialects: [{dialect: ANSI_SQL, expression: "${sql}"}]}`;
  const VANILLA_02 = `# Hand-written vanilla model.
version: "0.2.0.dev0"
semantic_model:
  - description: Orders and customers   # before name
    name: commerce
    ai_context: Answer in dollars.
    datasets:
      - name: Order
        source: ${TABLES}/orders
        primary_key: [id]
        ai_context:
          instructions: An order.
          custom: {zeta: 1, alpha: 2}
        fields:
          - { name: id, expression: ${ansi02('o_id')} }
          - { name: buyer, expression: ${ansi02('o_buyer')} }
      - name: Customer
        source: ${TABLES}/customer
        primary_key: [key]
        fields:
          - { name: key, expression: ${ansi02('c_key')} }   # flow style
    relationships:
      - { name: placed_by, from: Order, to: Customer, from_columns: [buyer], to_columns: [key] }
    metrics:
      - { name: orders, expression: ${ansi02('COUNT(Order.id)')} }
      - { name: customers, expression: ${ansi02('COUNT(Customer.key)')} }
`;
  const MODEL_02 = `# Hand-written model.
version: "0.2.0.dev0/google"
semantic_model:
  - description: Orders and customers   # before name
    name: commerce
    ai_context: Answer in dollars.
    entities:
      - name: Order
        primary_key: [id]
        ai_context:
          instructions: An order.
          custom: {zeta: 1, alpha: 2}
        fields:
          - { name: id }
          - { name: buyer }
      - name: Customer
        primary_key: [key]
        fields:
          - { name: key, label: Customer ID }   # flow style
    relationships:
      - { name: placed_by, from: Order, to: Customer, from_columns: [buyer], to_columns: [key] }
    metrics:
      - { name: orders, expression: COUNT(Order.id) }
      - { name: customers, expression: COUNT(Customer.key) }
      - { name: buyers, expression: COUNT(Order.buyer) }
`;
  const PROFILE_02 = `# Production bindings.
name: prod
entities:
  - name: Order
    source: ${TABLES}/orders
    primary_key: [id]
    fields: [{ name: id, expression: o_id }, { name: buyer, expression: o_buyer }]
  - name: Customer
    source: ${TABLES}/customer
    primary_key: [key]
    fields: [{ name: key, expression: c_key }]
relationships:
  - { name: placed_by, from_columns: [buyer], to_columns: [key] }
metrics_exclude: [orders, customers]
`;
  const BLOCK_DATA_02 = {profiles: [{
    name: 'prod',
    entities: [
      {name: 'Order', source: `${TABLES}/orders`, primary_key: ['id'],
       fields: [{name: 'id', expression: 'o_id'},
                {name: 'buyer', expression: 'o_buyer'}]},
      {name: 'Customer', source: `${TABLES}/customer`, primary_key: ['key'],
       fields: [{name: 'key', expression: 'c_key'}]},
    ],
    relationships:
        [{name: 'placed_by', from_columns: ['buyer'], to_columns: ['key']}],
  }]};
  const withBlock02 = (data: object, model = VANILLA_02) => model.replace(
      '    ai_context: Answer in dollars.\n',
      '    ai_context: Answer in dollars.\n    custom_extensions:\n' +
          '      - vendor_name: GOOGLE   # bindings\n        data: |\n' +
          JSON.stringify(data, null, 2)
              .replace(/^ {8}\{[^]*?^ {8}\}/gm,
                       s => s.replace(/\n\s*/g, ' ')
                                .replace(/([{[]) | ([}\]])/g, '$1$2'))
              .replace(/^/gm, '          ') +
          '\n');
  test('changes only the rest of a vanilla model when its GOOGLE block ' +
           'data cannot keep its layout',
       () => withOssie03('0', async () => {
         const customers =
             `      - { name: customers, expression: ${ansi02('COUNT(Customer.key)')} }\n`;
         const buyers = edited(VANILLA_02, [
           customers,
           customers +
               `      - { name: buyers, expression: ${ansi02('COUNT(Order.buyer)')} }\n`,
         ]);
         const excluding02 = (metrics: string[]) => {
           const d = structuredClone(BLOCK_DATA_02);
           Object.assign(d.profiles[0], {metrics_exclude: metrics});
           return d;
         };
         const moved = (d: typeof BLOCK_DATA_02) =>
             d.profiles[0].entities[0].source = `${TABLES}/orders_v2`;
         const catalog = excluding02(['buyers', 'customers', 'orders']);
         moved(catalog);
         await pushed({'commerce.yaml': withBlock02(catalog, buyers)});
         const text = withBlock02(excluding02(['orders', 'customers']));
         fs.writeFileSync(local('commerce.yaml'), text);
         const warnSpy = console.warn as Mock<any>;
         const real = pullUpdate.updatedText;
         spyOn(pullUpdate, 'updatedText').mockImplementation(
             (text, base, pulled, jsonLayout = true) =>
                 jsonLayout ? text : real(text, base, pulled, jsonLayout));

         expect(await pull()).toBe(0);
         // Pull's `data` sorts the entities by name. Its `metrics_exclude`
         // names every metric, since the local file writes it as a list.
         const pulled = excluding02(['buyers', 'customers', 'orders']);
         moved(pulled);
         pulled.profiles[0].entities.reverse();
         expect(messages(warnSpy)).not.toContain('pull cannot change only');
         expect(fs.readFileSync(local('commerce.yaml'), 'utf8'))
             .toBe(edited(
                 text,
                 [text.slice(text.indexOf('        data: |\n'),
                             text.indexOf('    datasets:\n')),
                  `        data: |-\n          ${JSON.stringify(pulled)}\n`],
                 ['    metrics:\n',
                  '    metrics:\n      - name: buyers\n' +
                      '        expression:\n          dialects:\n' +
                      '            - dialect: ANSI_SQL\n' +
                      '              expression: COUNT(Order.buyer)\n' +
                      '        custom_extensions:\n' +
                      '          - vendor_name: GOOGLE\n' +
                      '            data: \'{"entity":"Order"}\'\n']));
       }));

  // A local model file push would refuse is written from the catalog. Its
  // profile file still holds the catalog's content beside the model file pull
  // writes, so it stays.
  for (const [why, text, warning] of [
    ['does not load', Buffer.from(`${MODEL}colour: red\n`),
     `Warning: local model file ${shown('commerce.yaml')} does not load, so ` +
         'pull writes it from the catalog: '],
    ['names another model',
     Buffer.from(MODEL.replace('name: commerce', 'name: other')),
     `Warning: local model file ${shown('commerce.yaml')} names model ` +
         "'other', so pull writes it from the catalog."],
    // The bad byte is in a comment, so the content is the catalog's.
    ['is not valid UTF-8',
     Buffer.concat([Buffer.from('# caf'), Buffer.from([0xe9]),
                    Buffer.from(`\n${MODEL}`)]),
     `Warning: ${shown('commerce.yaml')} is not valid UTF-8, so pull writes ` +
         'it from the catalog.'],
  ] as const) {
    test(`writes the model file in full when it ${why}`,
         async () => {
           await pushed(
               {'commerce.yaml': MODEL, 'commerce.profile.prod.yaml': PROFILE});
           fs.writeFileSync(local('commerce.yaml'), text);
           const warnSpy = console.warn as Mock<any>;

           expect(await pull()).toBe(0);
           if (warning) {
             expect(messages(warnSpy)).toContain(warning);
           } else {
             expect(messages(warnSpy)).not.toContain('does not load');
           }
           expect(fs.readFileSync(local('commerce.yaml'), 'utf8'))
               .not.toContain('# Hand-written model.');
           expect(fs.readFileSync(local('commerce.profile.prod.yaml'), 'utf8'))
               .toBe(PROFILE);
         });
  }

  // Pull writes over a local model file that does not load, so its warning
  // leaves out the loader's advice to run kcmd import on the file, except
  // under --dry-run.
  const NO_LOAD = `Warning: local model file ${
      shown('commerce.yaml')} does not load, so pull writes it from the ` +
      `catalog: Model document '${shown('commerce.yaml')}': Semantic model ` +
      'load error: ';
  for (const [what, flag, files, text, error, advice] of [
    ['Ossie model file (flag off)', '0',
     {'commerce.yaml': MODEL_02, 'commerce.profile.prod.yaml': PROFILE_02},
     'version: "0.3.0.dev0"\nname: commerce\ndatasets: []\n',
     "version '0.3.0.dev0' is not supported by this kcmd; expected " +
         "'0.2.0.dev0' or '0.2.0.dev0/google'.",
     " Run 'kcmd import <file> --flavor <ossie|google>' to convert it."],
    ['model file with a bare table name', '1',
     {'commerce.yaml': MODEL, 'commerce.profile.prod.yaml': PROFILE},
     MODEL.replace('name: Order\n', 'name: Order\n    source: orders\n'),
     "entity 'Order': bare table name 'orders' is not a valid source. Write " +
         "the table's GCP resource name instead, for example:\n  source: " +
         'bigquery.googleapis.com/projects/<project>/datasets/<dataset>/' +
         'tables/orders',
     "\nOr run 'kcmd import <file> --input first-party --flavor google " +
         "--source-prefix <prefix>' to complete each bare table name from " +
         'the database or Knowledge Catalog entry group that <prefix> names.'],
  ] as const) {
    for (const dryRun of [false, true]) {
      test(`warns about a local ${what}${dryRun ? ' under --dry-run' : ''}`,
           async () => {
             const run = async () => {
               await pushed(files);
               fs.writeFileSync(local('commerce.yaml'), text);

               expect(await pull({dryRun})).toBe(0);
               const warnings = (console.warn as Mock<any>).mock.calls.map(
                   c => c.join(' '));
               expect(warnings).toContain(
                   `${NO_LOAD}${error}${dryRun ? advice : ''}`);
             };
             await (flag === '0' ? withOssie03('0', run) : run());
           });
    }
  }

  // Pull writes a model the catalog stores in a 0.3.0 version over a local
  // 0.2.0dev model file, which does not load.
  for (const [flavor, files, local02, written, stored] of [
    ['vanilla', {'commerce.yaml': VANILLA}, VANILLA_02, '0.2.0.dev0',
     '0.3.0.dev0'],
    ['Google-flavor', BOTH(MODEL), MODEL_02, '0.2.0.dev0/google',
     '0.3.0.dev0/google'],
  ] as const) {
    test(`writes a ${flavor} model stored with ` +
             `version ${stored} over a local ${written} model file`,
         async () => {
           await pushed(files);
           fs.writeFileSync(local('commerce.yaml'), local02);

           expect(await pull({})).toBe(0);
           expect((console.warn as Mock<any>).mock.calls.map(c => c.join(' ')))
               .toContain(`${NO_LOAD}version '${written}' is not supported by ` +
                          "this kcmd; expected '0.3.0.dev0' or '0.3.0.dev0/google'.");
           const text = fs.readFileSync(local('commerce.yaml'), 'utf8');
           expect(text).not.toContain('semantic_model:');
           expect(text).toMatch(/^name: commerce$/m);
           expect(loaderMod.loadModels(text, {bindingOptional: true})
                      .models[0].version)
               .toBe(stored);
         });
  }

  // A local 0.3.0 model or profile file that names a table with an Apache
  // Ossie table source (Ossie #704) does not load, so pull writes it from the
  // catalog and gives the load's reason. The file as pull writes it, with the
  // table's GCP resource name, loads.
  const IS_TABLE = "'source' is a table source ({kind: table}); kcmd takes " +
      "the table's GCP resource name, without a leading '//', such as " +
      "'bigquery.googleapis.com/projects/<project>/datasets/<dataset>/tables/<table>', " +
      'or, for a table outside Google Cloud, the entry name of its Knowledge ' +
      "Catalog entry ('projects/<p>/locations/<l>/entryGroups/<g>/entries/<id>')";
  for (const [what, files, file, warning] of [
    ['model', {'commerce.yaml': VANILLA}, 'commerce.yaml',
     `${NO_LOAD}dataset 'Order': ${IS_TABLE}`],
    ['profile', BOTH(MODEL), 'commerce.profile.prod.yaml',
     `Warning: local profile file ${shown('commerce.profile.prod.yaml')} does ` +
         `not load, so pull writes it from the catalog: profile 'prod': ` +
         `entity 'Order' ${IS_TABLE}`],
  ] as const) {
    test(`writes a local 0.3.0 ${what} file with a ` +
             'table source from the catalog, and keeps it with the resource name',
         async () => {
           await sqlParser.loadSqlEngine();
           await pushed(files);
           fs.rmSync(local(file));
           expect(await pull({})).toBe(0);
           const pulledText = fs.readFileSync(local(file), 'utf8');
           expect(pulledText).toContain(`source: ${TABLES}/orders\n`);
           const warnings = () => (console.warn as Mock<any>).mock.calls.map(
               c => c.join(' '));
           // Each pull below reads the local file as an older copy, as after a
           // push from another workspace.
           const forget = () =>
               fs.rmSync(path.join(dir, '.kcmd'), {recursive: true, force: true});

           (console.warn as Mock<any>).mockClear();
           forget();
           fs.writeFileSync(local(file), pulledText.replace(
               `source: ${TABLES}/orders\n`,
               'source: {kind: table, identifier: [test-project, prod, orders]}\n'));
           expect(await pull({})).toBe(0);
           expect(warnings()).toContain(warning);
           expect(fs.readFileSync(local(file), 'utf8')).toBe(pulledText);

           (console.warn as Mock<any>).mockClear();
           forget();
           expect(await pull({})).toBe(0);
           expect(warnings().join('\n')).not.toContain('does not load');
           expect(fs.readFileSync(local(file), 'utf8')).toBe(pulledText);
         });
  }

  // Pull writes stored extension blocks as 0.3.0 mapping blocks, and stops on a
  // stored block a 0.3.0 file cannot hold.
  const withBlocks = (...blocks: string[]) => VANILLA.replace(
      'ai_context: Answer in dollars.\n',
      `ai_context: Answer in dollars.\nnonportable_extensions:\n${
          blocks.map(b => `  - ${b}\n`).join('')}`);
  const pushed03 = async (files: Record<string, string>) => {
    const {entries} = await pushed(files);
    const aspect = (type: string) => Object.values(
        [...entries.values()].find(e => entryIdOf(e.name) === 'commerce')!.aspects!)
        .find(a => a.aspectType!.endsWith(`/${type}`));
    return () => aspect('semantic-extensions')?.data?.customExtensions;
  };
  test('writes a stored vendor block as a mapping, and push stores it ' +
           'back as JSON text',
       async () => {
         const blocks = await pushed03(
             {'commerce.yaml': withBlocks('{vendor_name: DBT, data: {a: 1}}')});
         fs.rmSync(local('commerce.yaml'));
         expect(await pull({})).toBe(0);
         const text = fs.readFileSync(local('commerce.yaml'), 'utf8');
         expect(text).toContain(
             'nonportable_extensions:\n  - vendor_name: DBT\n    data:\n      a: 1\n');
         expect(messages(console.warn)).not.toContain('push refuses');
         expect(await push({deployment: false})).toBe(0);
         expect(blocks()).toEqual([{vendorName: 'DBT', data: '{"a":1}'}]);
       });

  // A stored block pull cannot write into a 0.3.0 file stops the pull, which
  // writes nothing, so no push from a pulled file removes the block
  // (spec.md:755: consumers preserve data they do not understand).
  for (const [record, why] of [
    [{vendorName: 'LOOKER', data: 'not json'},
     "the stored data of its 'LOOKER' extension block is not JSON text of an object"],
    [{vendorName: '', data: '{}'},
     "its stored extension block has an empty vendor name, which a '0.3.0.dev0' document " +
         'does not take'],
  ] as const) {
    test(`stops on a stored block it cannot write: ${JSON.stringify(record)}`,
         async () => {
           const blocks = await pushed03(
               {'commerce.yaml': withBlocks('{vendor_name: DBT, data: {a: 1}}')});
           blocks().splice(0, 1, {...record});
           const before = localFiles();
           for (const dryRun of [false, true]) {
             await expect(pull({dryRun})).rejects.toThrow(new Error(
                 `model 'commerce': ${why}; fix or remove the block in Knowledge Catalog`));
           }
           expect(localFiles()).toEqual(before);
           expect(blocks()).toHaveLength(1);
         });
  }

  // kcmd's 0.3.0 push stores no GOOGLE record, so a stored one is another
  // writer's data, and pull stops on it too.
  test('stops on a stored GOOGLE record', async () => {
    const blocks = await pushed03(
        {'commerce.yaml': withBlocks('{vendor_name: DBT, data: {a: 1}}')});
    blocks().splice(0, 1, {vendorName: 'GOOGLE', data: '{"unknown": 1}'},
                    {vendorName: 'google', data: 'not json'});
    const before = localFiles();
    for (const dryRun of [false, true]) {
      await expect(pull({dryRun})).rejects.toThrow(new Error(
          "model 'commerce': its stored extension block at entry 1 of 'nonportable_extensions' " +
          "has the vendor name 'GOOGLE', which kcmd keeps for its own blocks; fix or remove " +
          'the block in Knowledge Catalog'));
    }
    expect(localFiles()).toEqual(before);
    expect(blocks()).toHaveLength(2);
  });

  // A local 0.3.0 file whose extension block another writer changed in the
  // catalog takes the new data in place: pull's update changes only that
  // value and keeps the rest of the file, its comments included.
  test('pull changes a local block whose stored data changed', async () => {
    fs.writeFileSync(
        path.join(dir, 'catalog.yaml'),
        'scope: semantic-model.test-project.us.commerce_eg\n');
    fs.mkdirSync(path.dirname(local('commerce.yaml')), {recursive: true});
    const text = `# Hand-written 0.3.0 model.
version: "0.3.0.dev0"
name: commerce
nonportable_extensions:
  - vendor_name: DBT
    data:
      owner: crm   # who owns it
      tags: [a, b]
datasets:
  - name: Customer
    source: ${TABLES}/customer
    primary_key: [key]
    nonportable_extensions:
      - {vendor_name: HEX, data: {k: 1}}
    fields:
      - name: key
        expression: {sql: c_key, nonportable_dialects: [{dialect: BIGQUERY, expression: c_key}]}
`;
    fs.writeFileSync(local('commerce.yaml'), text);
    const catalog = fakeCatalog();
    expect(await push({deployment: false})).toBe(0);
    fs.rmSync(path.join(dir, '.kcmd'), {recursive: true, force: true});
    const record = (id: string) => Object.entries(
        [...catalog.entries.values()].find(e => entryIdOf(e.name) === id)!.aspects!)
        .find(([k]) => k.endsWith('semantic-extensions'))![1].data!.customExtensions[0];
    record('commerce').data = '{"owner":"sales","tags":["a","b"]}';
    record('commerce/entities/Customer').data = '{"k":2}';
    (console.warn as Mock<any>).mockClear();

    expect(await pull({})).toBe(0);
    expect(fs.readFileSync(local('commerce.yaml'), 'utf8')).toBe(text
        .replace('owner: crm   # who owns it', 'owner: sales   # who owns it')
        .replace('{vendor_name: HEX, data: {k: 1}}', '{vendor_name: HEX, data: {k: 2}}'));
    expect(messages(console.warn as Mock<any>)).not.toContain('pull cannot change only');
  });

  // Push reads the catalog as pull does to check it for changes since the last
  // sync, so a stored block pull cannot write stops the push too. The error
  // names no command.
  test('a push stops on a stored block pull cannot write', async () => {
    fs.writeFileSync(
        path.join(dir, 'catalog.yaml'),
        'scope: semantic-model.test-project.us.commerce_eg\n');
    fs.mkdirSync(path.dirname(local('commerce.yaml')), {recursive: true});
    fs.writeFileSync(local('commerce.yaml'), `version: "0.3.0.dev0"
name: commerce
nonportable_extensions:
  - {vendor_name: DBT, data: {owner: crm}}
datasets:
  - name: Customer
    source: ${TABLES}/customer
    primary_key: [key]
    fields:
      - name: key
        expression: {sql: c_key, nonportable_dialects: [{dialect: BIGQUERY, expression: c_key}]}
`);
    const catalog = fakeCatalog();
    expect(await push({deployment: false})).toBe(0);
    const model =
        [...catalog.entries.values()].find(e => entryIdOf(e.name) === 'commerce')!;
    Object.entries(model.aspects!)
        .find(([k]) => k.endsWith('semantic-extensions'))![1]
        .data!.customExtensions = [{vendorName: 'LOOKER', data: 'not json'}];
    (console.error as Mock<any>).mockClear();

    expect(await push({deployment: false})).toBe(1);
    expect(messages(console.error as Mock<any>)).toContain(
        "could not read semantic model 'commerce' to check it for changes since the " +
        "last sync: model 'commerce': the stored data of its 'LOOKER' extension block " +
        'is not JSON text of an object; fix or remove the block in Knowledge Catalog. ' +
        'Nothing was pushed.');
  });

  // Pull and push stop and write nothing on a model the catalog holds in a
  // version this kcmd does not support, and so do their dry runs. Push stops
  // before the line that starts the publish. With --skip-source-check, a
  // BigQuery source and a deployment, it also stops before any BigQuery or
  // Spanner call and any DDL under --print.
  const DEPLOYED = MODEL.replace(
      'entities:\n',
      `deployments:\n  - { name: g, target: ${
          TABLES.replace(/tables$/, 'propertyGraphs')}/g, profile: prod }\n` +
          'entities:\n');
  for (const [flavor, flag, files, version, options, older] of [
    ['vanilla', '1', {'commerce.yaml': VANILLA}, '0.2.0.dev0',
     {deployment: false}, true],
    ['Google-flavor', '1', BOTH(MODEL), '0.2.0.dev0/google',
     {deployment: false}, true],
    ['deployed Google-flavor', '1', BOTH(DEPLOYED), '0.4.0',
     {print: true, skipSourceCheck: true}, false],
    ['vanilla (flag off)', '0', {'commerce.yaml': VANILLA_02}, '0.3.0.dev0',
     {deployment: false}, false],
    ['Google-flavor (flag off)', '0',
     {'commerce.yaml': MODEL_02, 'commerce.profile.prod.yaml': PROFILE_02},
     '0.3.0.dev0/google', {deployment: false}, false],
  ] as const) {
    test(`stops on a ${flavor} model stored with version ${version}`,
         async () => {
           const run = async () => {
             const {entries} = await pushed(files);
             Object.values([...entries.values()].find(
                               e => entryIdOf(e.name) === 'commerce')!.aspects!)
                 .find(a => a.aspectType!.endsWith('/semantic-model'))!
                 .data!.specVersion = version;
             const [stored, before] =
                 [structuredClone([...entries]), localFiles()];
             const B = BigQueryClient.prototype, S = SpannerClient.prototype;
             const store = [
               B.getDataset, B.getTable, B.query, S.getDatabase, S.getInstance,
               S.createSession, S.executeQuery, S.deleteSession,
             ] as unknown as Mock<any>[];
             for (const call of store) call.mockClear();
             const refused = `the stored version '${version}' of model ` +
                 "'commerce' in entry group 'commerce_eg' is not supported by " +
                 'this kcmd, so';
             const pullAdvice = older ?
                 'If losing that model is acceptable, delete it in Knowledge ' +
                     'Catalog and push again.' :
                 'Upgrade kcmd to a version that supports it.';
             const pushAdvice = older ?
                 'If losing that model is acceptable, delete it in Knowledge ' +
                     'Catalog and push again.' :
                 'Upgrade kcmd to a version that supports it, or, if ' +
                     'losing that model is acceptable, delete it in Knowledge ' +
                     'Catalog and push again.';
             for (const dryRun of [false, true]) {
               await expect(pull({dryRun})).rejects.toThrow(new Error(
                   `${refused} pull wrote nothing for it. ${pullAdvice}`));
               const [log, error] = [console.log, console.error].map(
                   s => (s as Mock<any>).mockClear());
               expect(await push({...options, validateOnly: dryRun})).toBe(1);
               expect(messages(error)).toBe(
                   'Error pushing semantic model to Knowledge Catalog: ' +
                   `${refused} push wrote nothing for it. ${pushAdvice}`);
               expect(messages(log)).not.toMatch(
                   /-- BigQuery Graph --|Pushing semantic model \(Knowledge Catalog\)/);
             }
             // The source check reads BigQuery unless it is skipped.
             if ('skipSourceCheck' in options) {
               for (const call of store) expect(call).not.toHaveBeenCalled();
             }
             expect([localFiles(), [...entries]]).toEqual([before, stored]);
           };
           await (flag === '0' ? withOssie03('0', run) : run());
         });
  }

  // A local profile file push or the layout would refuse is written from the
  // catalog, and the model file stays.
  const ONE = `Warning: local profile file ${
      shown('commerce.profile.prod.yaml')} does not load, so pull writes it ` +
      'from the catalog: ';
  for (const [why, profile, warning] of [
    ['names another profile',
     PROFILE.replace('name: prod', 'name: production'), ONE],
    ['excludes a metric the model does not declare',
     PROFILE.replace('[orders, customers]', '[orders, customers, zz]'),
     `${ONE}profile 'prod': metric 'zz'`],
    ['has a key a profile file does not take', `${PROFILE}colour: red\n`,
     `${ONE}`],
    ['declares no name', PROFILE.replace('name: prod\n', ''),
     `${ONE}Profile file 'commerce.profile.prod.yaml' declares no name; ` +
         "add 'name: prod'."],
  ] as const) {
    test(`keeps the model file and writes the profile file in full, with a ` +
             `warning, when the profile file ${why}`,
         async () => {
           await pushed(
               {'commerce.yaml': MODEL, 'commerce.profile.prod.yaml': PROFILE});
           fs.writeFileSync(local('commerce.profile.prod.yaml'), profile);
           const warnSpy = console.warn as Mock<any>;

           expect(await pull()).toBe(0);
           expect(messages(warnSpy)).toContain(warning);
           expect(fs.readFileSync(local('commerce.yaml'), 'utf8')).toBe(MODEL);
           expect(fs.readFileSync(local('commerce.profile.prod.yaml'), 'utf8'))
               .not.toContain('# Production bindings.');
         });
  }

  test('warns and writes a profile file beside a vanilla model file from the ' +
           'catalog',
       async () => {
         // A vanilla model keeps its profiles in its GOOGLE block, so read
         // beside the local model file, the profile file has no text. Push
         // refuses this workspace.
         await pushed(BOTH(MODEL));
         const item = `  - name: Item\n    source: ${TABLES}/item\n` +
             '    primary_key: [sku]\n';
         fs.writeFileSync(local('commerce.yaml'), edited(VANILLA, [
           'relationships:\n',
           `${item}    fields:\n` +
               `      - { name: sku, expression: ${ansi('i_sku')} }\n` +
               'relationships:\n',
         ]));
         fs.writeFileSync(local('commerce.profile.prod.yaml'), edited(PROFILE, [
           'relationships:\n',
           `${item}    fields: [{ name: sku, expression: ${ansi('i_sku')} }]\n` +
               'relationships:\n',
         ]));

         expect(await pull()).toBe(0);
         expect(messages(console.warn as Mock<any>)).toContain(ONE);
         expect(fs.readFileSync(local('commerce.profile.prod.yaml'), 'utf8'))
             .not.toContain('# Production bindings.');
       });

  // Pull keeps a changed local file only when it holds the catalog's content.
  for (const [why, setup, written] of [
    ['the changed file would not hold the catalog\'s content', async () => {
      await pushed(BOTH(MODEL, edited(PROFILE, ['/orders\n', '/orders_v2\n'])));
      fs.writeFileSync(local('commerce.profile.prod.yaml'), PROFILE);
      // A change that leaves the local text as it is.
      spyOn(pullUpdate, 'updatedText').mockImplementation(text => text);
    }, '/orders_v2'],
    // A writer other than push may leave a profile that binds a field the
    // catalog's model lacks. The local profile file is the catalog's beside
    // the local model file, but it does not load beside the catalog's.
    ['the catalog\'s profile binds a field its model lacks', async () => {
      await pushed(BOTH(LARGER, LARGER_PROFILE));
      const {models: [model]} = await pullKc.pullKnowledgeCatalog(
          new CatalogClient(CTX),
          {project: 'test-project', location: 'us', entryGroup: 'commerce_eg'});
      pulled({...model, entities: model.entities.map(e => e.name === 'Customer' ?
          {...e, fields: e.fields.filter(f => f.name !== 'since')} : e)});
    }, 'c_since'],
  ] as const) {
    test(`writes a profile file whole when ${why}`, async () => {
      await setup();

      expect(await pull()).toBe(0);
      const profile =
          fs.readFileSync(local('commerce.profile.prod.yaml'), 'utf8');
      expect(profile).not.toContain('# Production bindings.');
      expect(profile).toContain(written);
      expect(messages(console.warn as Mock<any>)).toContain(
          'Warning: pull cannot change only the values that differ in ' +
          `${shown('commerce.profile.prod.yaml')}, so it writes the file ` +
          'from the catalog.');
    });
  }

  test('changes a profile file whose metrics_exclude list names every ' +
           'metric only beside the local model file',
       async () => {
         // The catalog adds metric `buyers` and excludes it from prod. The
         // local profile file also binds an entity the catalog's model does
         // not have, so pull reads it beside the local model file, where it
         // excludes every metric just as the catalog's does. The list gets
         // `buyers`.
         await pushed(BOTH(MODEL, PROFILE.replace(
             '[orders, customers]', '[orders, customers, buyers]')));
         fs.writeFileSync(local('commerce.yaml'), edited(
             MODEL,
             [`  - { name: buyers, expression: ${ansi('COUNT(Order.buyer)')} }\n`, ''],
             ['relationships:\n',
              '  - { name: Item, primary_key: [sku], ' +
                  'fields: [{ name: sku }] }\nrelationships:\n']));
         fs.writeFileSync(local('commerce.profile.prod.yaml'), edited(
             PROFILE,
             ['relationships:\n',
              `  - name: Item\n    source: ${TABLES}/item\n` +
                  '    primary_key: [sku]\n' +
                  `    fields: [{ name: sku, expression: ${ansi('i_sku')} }]\n` +
                  'relationships:\n']));

         expect(await pull()).toBe(0);
         expect(fs.readFileSync(local('commerce.profile.prod.yaml'), 'utf8'))
             .toBe(PROFILE.replace(
                 '[orders, customers]', '[buyers, orders, customers]'));
         expect(messages(console.warn as Mock<any>))
             .not.toContain('pull cannot change');
       });

  test('writes a profile file that holds the catalog\'s content only beside ' +
           'the local model file',
       async () => {
         // The catalog adds metric `buyers` and excludes it from prod, so prod
         // excludes every metric. Locally prod excludes every metric too, as
         // the local model has no `buyers`.
         await pushed({
           'commerce.yaml': MODEL,
           'commerce.profile.prod.yaml': PROFILE.replace(
               '[orders, customers]', '[orders, customers, buyers]'),
         });
         const older = MODEL.replace(
             `  - { name: buyers, expression: ${ansi('COUNT(Order.buyer)')} }\n`, '');
         fs.writeFileSync(local('commerce.yaml'), older);
         fs.writeFileSync(local('commerce.profile.prod.yaml'), PROFILE);

         expect(await pull()).toBe(0);
         expect(fs.readFileSync(local('commerce.yaml'), 'utf8'))
             .toContain('name: buyers');
         expect(fs.readFileSync(local('commerce.profile.prod.yaml'), 'utf8'))
             .not.toBe(PROFILE);
       });

  // A vanilla model's GOOGLE block profile names every metric in its
  // `metrics_exclude`. The catalog adds metric `buyers` and excludes it there.
  test('adds the metric the catalog adds to a vanilla profile\'s ' +
           'metrics_exclude list',
       async () => {
         await pushed({'commerce.yaml': withBlock(
             excluding(['orders', 'customers', 'buyers']),
             VANILLA + '  - { name: buyers, expression: ' +
                 `${ansi('COUNT(Order.buyer)')} }\n`)});
         const text = withBlock(excluding(['orders', 'customers']));
         fs.writeFileSync(local('commerce.yaml'), text);

         expect(await pull()).toBe(0);
         expect(messages(console.warn as Mock<any>))
             .not.toContain('pull cannot change');
         const written = fs.readFileSync(local('commerce.yaml'), 'utf8');
         // The block's YAML keeps its text up to the list.
         const block = text.slice(text.indexOf('    data:\n'),
                                  text.indexOf('metrics_exclude:'));
         for (const kept of ['# Hand-written vanilla model.', '# bindings',
                             '# flow style', 'name: buyers', block]) {
           expect(written).toContain(kept);
         }
         const doc = yaml.parse(written);
         expect(doc.nonportable_extensions[0].data.profiles[0].metrics_exclude.sort())
             .toEqual(['buyers', 'customers', 'orders']);
       });

  // 0.3.0 pull expands metrics_exclude: '*' to all model and entity metrics in
  // sorted name order when the local profile uses a list (Google and vanilla).
  for (const [label, vanilla, modelMetrics, localExcl, want] of [
    ['Google 0.3.0 with only entity-scoped metrics', false, [],
     ['orders.cnt'], ['orders.cnt', 'orders.rev']],
    ['Google 0.3.0 mixing model-level and entity-scoped metrics', false,
     ['z_model', 'a_model'], ['a_model', 'orders.cnt'],
     ['a_model', 'orders.cnt', 'orders.rev', 'z_model']],
    ['vanilla 0.3.0 GOOGLE-block profile with entity-scoped metrics', true,
     ['z_model'], ['orders.cnt', 'z_model'],
     ['orders.cnt', 'orders.rev', 'z_model']],
  ] as const) {
    test(`expands metrics_exclude list with entity-scoped metrics (${label})`,
         async () => {
           const f = `{name: id, expression: {sql: o_id, nonportable_dialects: [{dialect: ANSI_SQL, expression: o_id}]}}`;
           const em = (n: string) => `{name: ${n}, expression: {sql: "COUNT(id)", nonportable_dialects: [{dialect: BIGQUERY, expression: "COUNT(orders.id)"}]}}`;
           const mm = (n: string) => `{name: ${n}, expression: {sql: "COUNT(orders.id)", nonportable_dialects: [{dialect: BIGQUERY, expression: "COUNT(orders.id)"}]}}`;
           const mBlock = modelMetrics.length ? `metrics:\n${modelMetrics.map(n => `  - ${mm(n)}\n`).join('')}` : '';
           const body = (key: 'entities'|'datasets', ems: string[]) =>
               `${key}:\n  - name: orders\n    source: ${TABLES}/orders\n    primary_key: [id]\n    fields: [${f}]\n    metrics: [${ems.map(em).join(', ')}]\n${mBlock}`;
           const profEnt = `{name: orders, source: ${TABLES}/orders, fields: [${f}]}`;
           const prof = (ex: readonly string[]|'*') =>
               `name: prod\nentities: [${profEnt}]\nmetrics_exclude: ${JSON.stringify(ex)}\n`;
           if (vanilla) {
             const vanDoc = (ems: string[], ex: readonly string[]|'*') =>
                 `version: "0.3.0.dev0"\nname: commerce\nnonportable_extensions:\n  - vendor_name: GOOGLE\n    data:\n      profiles:\n        - name: prod\n          entities: [${profEnt}]\n          metrics_exclude: ${JSON.stringify(ex)}\n${body('datasets', ems)}`;
             await pushed({'commerce.yaml': vanDoc(['cnt', 'rev'], '*')});
             fs.writeFileSync(local('commerce.yaml'), vanDoc(['cnt'], localExcl));
             expect(await pull()).toBe(0);
             const doc = yaml.parse(fs.readFileSync(local('commerce.yaml'), 'utf8'));
             expect(doc.nonportable_extensions[0].data.profiles[0].metrics_exclude).toEqual([...want]);
           } else {
             const gDoc = (ems: string[]) => `version: "0.3.0.dev0/google"\nname: commerce\n${body('entities', ems)}`;
             await pushed({'commerce.yaml': gDoc(['cnt', 'rev']), 'commerce.profile.prod.yaml': prof('*')});
             fs.writeFileSync(local('commerce.yaml'), gDoc(['cnt']));
             fs.writeFileSync(local('commerce.profile.prod.yaml'), prof(localExcl));
             expect(await pull()).toBe(0);
             const pDoc = yaml.parse(fs.readFileSync(local('commerce.profile.prod.yaml'), 'utf8'));
             expect(pDoc.metrics_exclude).toEqual([...want]);
           }
         });
  }

  // The local file of a vanilla catalog model is the one pull writes, so the
  // GOOGLE block of a stale 'a\b.yaml' names no metric there.
  test('reads no stale model file\'s GOOGLE block for the catalog\'s model',
       async () => {
         await pushed({'a_b.yaml': withBlock(
             excluding(['orders', 'customers']),
             VANILLA.replace('name: commerce', 'name: a_b'))});
         fs.renameSync(local('a_b.yaml'), local('a\\b.yaml'));

         expect(await pull({forceRemove: true})).toBe(0);
         const doc = yaml.parse(fs.readFileSync(local('a_b.yaml'), 'utf8'));
         expect(doc.nonportable_extensions[0].data.profiles[0].metrics_exclude)
             .toBe('*');
       });
});


// 0.3.0 form of the `shop` model whose captured first-generation entries live
// in firstGenEntries().
const FIRST_GEN_SHOP_03 = `version: "0.3.0.dev0/google"
name: shop
description: Tiny v1 (flag-off) prod test model (b/575695037)
entities:
  - name: orders
    description: A customer order
    source: bigquery.googleapis.com/projects/kc-looker-external/datasets/kcmd_demo/tables/orders
    primary_key: [order_id]
    fields:
      - { name: order_id,    datatype: Integer, expression: ${ansiExpr('order_id')} }
      - { name: customer_id, datatype: Integer, expression: ${ansiExpr('customer_id')} }
      - { name: order_total, datatype: Decimal, expression: ${ansiExpr('order_total')} }
  - name: customers
    description: A customer who places orders
    source: bigquery.googleapis.com/projects/kc-looker-external/datasets/kcmd_demo/tables/customers
    primary_key: [customer_id]
    fields:
      - { name: customer_id, datatype: Integer, expression: ${ansiExpr('customer_id')} }
      - { name: full_name,   datatype: String,  expression: ${ansiExpr('full_name')} }
relationships:
  - name: placed_by
    from: orders
    to: customers
    from_columns: [customer_id]
    to_columns: [customer_id]
metrics:
  - name: revenue
    description: Total order value
    datatype: Decimal
    expression:
      nonportable_dialects: [{ dialect: BIGQUERY, expression: SUM(orders.order_total) }]
`;

describe('a pull', () => {
  test('writes the model, profile and sidecar files, skips a name push does ' +
           'not read, and names or deletes stale ones',
       async () => {
         withStaleProfile();
         // With no local model file, pull writes the one it builds.
         fs.rmSync(local('commerce.yaml'));
         const staleSidecar = 'commerce/metrics/old.overview.md';
         fs.mkdirSync(path.dirname(local(staleSidecar)), {recursive: true});
         fs.writeFileSync(local(staleSidecar), 'Old.\n');
         const warnSpy = console.warn as Mock<any>;
         const skipped = [
           // Push reads no sidecar at these paths.
           'commerce/notes/x', 'commerce/entities/a/b',
           'commerce/entities/a/relationships/x',
           'commerce/entities/a/b/metrics/x',
           'commerce/entities/./metrics/x',
           // An absolute name, one that climbs out, one with a backslash `..`
           // segment, and another model's.
           '/tmp/commerce', 'commerce/../../escaped',
           'commerce/entities/..\\..\\escaped', 'other',
         ];
         const overviews = new Map<string, OverviewSidecar>([
           ['commerce', {content: '# Commerce\n', contentType: 'HTML',
                         links: [{url: 'https://x.test'}]}],
           ['commerce/entities/Customer', {content: 'A buyer.\n'}],
           ['commerce/entities/Customer/metrics/Ltv', {content: 'Lifetime value.\n'}],
           ['commerce/metrics/Revenue', {content: 'Money in.\n'}],
           ['commerce/relationships/placed', {content: 'Orders.\n'}],
           ...skipped.map(id => [id, {content: 'x\n'}] as const),
         ]);
         const stub = pulled(SECOND_GEN, overviews);
         // The catalog holds no profile's actions, so the local ones stay.
         const actions = [{name: 'refund', executor: null}];
         fs.writeFileSync(local('commerce.profile.prod.yaml'),
                          'name: prod\nactions: [{name: refund, executor: null}]\n');
         const files = serializedFiles(
             {...SECOND_GEN, profiles: [{...SECOND_GEN.profiles![0], actions}]});

         expect(await pull()).toBe(0);
         // Sources only in profile files draw no missing-source warning.
         expect(messages(warnSpy)).not.toMatch(/no source|no expression/);
         expect(Object.keys(files)).toHaveLength(2);
         for (const [name, text] of [
                ...Object.entries(files),
                ['commerce.overview.md',
                 '---\ncontentType: HTML\nlinks:\n  - url: https://x.test\n' +
                     '---\n# Commerce\n'],
                ['commerce/entities/Customer.overview.md', 'A buyer.\n'],
                ['commerce/entities/Customer/metrics/Ltv.overview.md',
                 'Lifetime value.\n'],
                ['commerce/metrics/Revenue.overview.md', 'Money in.\n'],
                ['commerce/relationships/placed.overview.md', 'Orders.\n'],
              ]) {
           expect(fs.readFileSync(local(name), 'utf8')).toBe(text);
         }
         for (const id of skipped) {
           expect(messages(warnSpy))
               .toContain(
                   `Warning: skipped '${id}.overview.md' from the catalog; ` +
                   `pull writes only 'commerce.yaml', ` +
                   `'commerce.profile.<name>.yaml' and overview sidecars ` +
                   `inside the entry group directory.`);
         }
         for (const name of ['commerce/notes/x.overview.md',
                             'commerce/entities/a/b.overview.md',
                             'commerce/entities/a/relationships/x.overview.md',
                             'commerce/entities/a/b/metrics/x.overview.md',
                             'commerce/entities/./metrics/x.overview.md',
                             'other.overview.md']) {
           expect(fs.existsSync(local(name))).toBe(false);
         }
         expect(fs.readdirSync(path.join(dir, 'catalog', 'EntryGroups')))
             .toEqual(['commerce_eg']);
         for (const [kind, name] of [['profile file', 'commerce.profile.dev.yaml'],
                                     ['overview sidecar', staleSidecar]]) {
           expect(messages(warnSpy))
               .toContain(`local ${kind} ${shown(name)} is not in the catalog`);
           expect(fs.existsSync(local(name))).toBe(true);
         }

         expect(await pull({forceRemove: true})).toBe(0);
         expect(fs.existsSync(local('commerce.profile.dev.yaml'))).toBe(false);
         expect(fs.existsSync(local(staleSidecar))).toBe(false);

         // A vanilla model declares no action, so its profiles get none.
         stub.mockResolvedValue({models: [SECOND_GEN_VANILLA], warnings: []});
         expect(await pull()).toBe(0);
         expect(fs.readFileSync(local('commerce.yaml'), 'utf8'))
             .not.toContain('refund');

         // With KCMD_OSSIE_0_3 off, pull skips nested entity-metric overview
         // sidecars (src/tool/commands.ts:3280-3282).
         await withOssie03('0', async () => {
           fs.rmSync(path.join(dir, '.kcmd'), {recursive: true, force: true});
           fs.rmSync(local('commerce.yaml'), {force: true});
           fs.rmSync(local('commerce.profile.prod.yaml'), {force: true});
           fs.rmSync(local('commerce/entities/Customer/metrics/Ltv.overview.md'),
                     {force: true});
           const model02: SemanticModel = {
             ...SECOND_GEN,
             version: '0.2.0.dev0/google',
             profiles: [{
               ...SECOND_GEN.profiles![0],
               entities: [{
                 ...SECOND_GEN.profiles![0].entities[0],
                 fields: [{name: 'id', expression: 'c_id', stringForm: true}],
               }],
             }],
           };
           stub.mockResolvedValue({models: [model02], warnings: [], overviews: new Map([
             ['commerce/entities/Customer/metrics/Ltv', {content: 'Lifetime value.\n'}],
           ])});
           warnSpy.mockClear();
           expect(await pull()).toBe(0);
           expect(messages(warnSpy)).toContain(
               "Warning: skipped 'commerce/entities/Customer/metrics/Ltv.overview.md'");
           expect(fs.existsSync(local('commerce/entities/Customer/metrics/Ltv.overview.md')))
               .toBe(false);
         });
       });

  // Under --force-remove the summary counts the files pull removes, and pull
  // removes each directory it leaves empty, a legacy profile directory with
  // two files included.
  test('under --force-remove counts the files it removes and removes the ' +
           'directories it empties',
       async () => {
         writeRoundTripWorkspace();
         fs.rmSync(local('commerce.profile.prod.yaml'));
         fs.renameSync(local('commerce.yaml'), local('sales.yaml'));
         for (const name of ['sales.overview.md',
                             'sales/entities/Customer.overview.md',
                             'sales.profiles/a.yaml', 'sales.profiles/b.yaml']) {
           fs.mkdirSync(path.dirname(local(name)), {recursive: true});
           fs.writeFileSync(local(name), 'Old.\n');
         }
         const logSpy = console.log as Mock<any>;
         pulled();

         expect(await pull({dryRun: true, forceRemove: true})).toBe(0);
         expect(messages(logSpy)).toContain(
             'Dry run: would write 2 new and 0 updated file(s); would remove ' +
             '5 file(s).');
         expect(await pull({forceRemove: true})).toBe(0);
         expect(messages(logSpy)).toContain(
             'Wrote 2 new and 0 updated file(s); removed 5 file(s).');
         expect(fs.readdirSync(entryGroupDir()).sort())
             .toEqual(['commerce.profile.prod.yaml', 'commerce.yaml']);
       });

  // Writes catalog.yaml, and pulls `model` and `overviews` with `options`.
  const pullModel = (model = SECOND_GEN, options: {dryRun?: boolean} = {},
                     overviews?: Map<string, OverviewSidecar>) => {
    fs.writeFileSync(path.join(dir, 'catalog.yaml'),
                     'scope: semantic-model.test-project.us.commerce_eg\n');
    pulled(model, overviews);
    return pull(options);
  };
  // Pulls `model`, and checks that pull writes its model file, warns with
  // push's `error` in `file` when there is one, and reads no table's SQL
  // dialect.
  const checkPull = async (
      model: SemanticModel, error: string, file = 'commerce.yaml') => {
    expect(await pullModel(model)).toBe(0);
    expect(fs.readFileSync(local('commerce.yaml'), 'utf8'))
        .toBe(serializedFiles(model)['commerce.yaml']);
    expect(messages(console.warn)).toBe(error && `Warning: push refuses ${
        shown(file)} as pull writes it: ${error}`);
    expect(SpannerClient.prototype.getDatabase).not.toHaveBeenCalled();
    expect(CatalogClient.prototype.lookupEntry).not.toHaveBeenCalled();
  };
  // The tables of a Spanner database and of a Cloud SQL database.
  const SPANNER = 'spanner.googleapis.com/projects/test-project/instances/i/' +
      'databases/db/tables';
  const CLOUDSQL = 'cloudsql.googleapis.com/projects/test-project/locations/' +
      'us-central1/instances/i/databases/shop/tables';
  // Entity `name` on table `source`, whose fields read the columns of their
  // names.
  const onTable = (name: string, source: string, fields: string[]) => ({
    name, dataSource: source, keys: ['id'],
    fields: fields.map(
        f => ({name: f, dialects: [{dialect: 'ANSI_SQL' as const, expression: f}]})),
  });
  // Metric `name`, on `entity` when one is given.
  const metric = (name: string, expression: string, entity?: string) =>
      ({name, dialects: [{dialect: 'ANSI_SQL' as const, expression}],
        ...(entity ? {entity, authoredEntity: entity} : {})});

  // A model whose metric reads an entity it lacks, and push's error.
  const GONE_ENTITY: [SemanticModel, string] = [
    {...SECOND_GEN,
     metrics: [{name: 'm', dialects: [{dialect: 'ANSI_SQL', expression: 'COUNT(Gone.id)'}]}]},
    "metric 'm' in model 'commerce' (commerce): 'Gone.id' has qualifier " +
        "'Gone', which is not a declared entity in model 'commerce'; write " +
        "'entity.field' starting with a declared entity.",
  ];
  // A model whose profile prod has a field qualified by its own entity on a
  // Spanner table, and push's error.
  const QUALIFIED_FIELD: [SemanticModel, string] = [
    {...SECOND_GEN, profiles: [{...SECOND_GEN.profiles![0], entities: [{
      name: 'Customer', source: `${SPANNER}/customer`,
      fields: [{name: 'id', dialects: [{dialect: 'ANSI_SQL', expression: 'Customer.gone * 2'}]}],
    }]}]},
    "[commerce.profile.prod.yaml] profile 'prod': field 'Customer.id' " +
        "references 'Customer.gone' in its 'ANSI_SQL' expression; a field " +
        "expression reads columns of its own entity's table without " +
        "qualifying them with 'Customer.'.",
  ];

  // Another writer may delete an entry the model needs, such as an entity
  // another one extends or a metric reads. Pull still writes the model file,
  // and warns with push's first error, naming the file it is in.
  for (const [what, model, error, file] of [
    ['without an entity another extends',
     {...SECOND_GEN, entities: [{...SECOND_GEN.entities[0], extends: ['Named']}]},
     "model 'commerce' (commerce): entity 'Customer' extends unknown entity " +
         "'Named'; it is not defined in the model. Checks that need the " +
         'resolved model are skipped until this is fixed.'],
    ['without an entity a metric reads', ...GONE_ENTITY],
    // Pull reads no Spanner table's dialect, and still checks an
    // entity-qualified profile field expression.
    ['with an entity-qualified profile field', ...QUALIFIED_FIELD,
     'commerce.profile.prod.yaml'],
    // The catalog lists its profiles in its own order. Push lists them by
    // name.
    ['without the profile a deployment names',
     {...SECOND_GEN,
      profiles: ['staging', 'dev'].map(name => ({...SECOND_GEN.profiles![0], name})),
      deployments: [{name: 'qa', target: 'bigquery.googleapis.com/projects/' +
                         'test-project/datasets/d/propertyGraphs/g',
                     profile: 'missing'}]},
     "[commerce] model 'commerce': deployment 'qa' names unknown binding " +
         "profile 'missing'; defined profiles: dev, staging."],
  ] as Array<[string, SemanticModel, string, string?]>) {
    test(`warns when push refuses a file pull writes ${what}`,
         () => checkPull(model, error, file));
  }

  const tbl03 = 'bigquery.googleapis.com/projects/test-project/datasets/d/tables/orders';
  const graph03 = 'bigquery.googleapis.com/projects/test-project/datasets/d/propertyGraphs/g';
  const bqF03 = (name: string, col: string) =>
      ({name, dialects: [{dialect: 'BIGQUERY' as const, expression: col}]});
  // Model commerce with entity Order on a BigQuery table, whose field code has
  // only a Snowflake text, which import translates, and `metrics`.
  const snowflakeCode = (metrics: SemanticModel['metrics'] = []):
      SemanticModel => {
    const text = 'IFF(TRUE, id, 0)';
    const order = onTable('Order', tbl03, ['id']);
    return {
      version: '0.3.0.dev0/google', name: 'commerce', relationships: [], metrics,
      deployments: [{name: 'g', target: graph03}],
      entities: [{...order, fields: [...order.fields, {
        name: 'code', dialects: [{dialect: 'SNOWFLAKE', expression: text}],
        importedExpression: text, importedDialect: 'SNOWFLAKE',
      }]}],
    };
  };
  // Pull's warning about snowflakeCode's model file, with push's advice for
  // field code.
  const CODE_ADVICE = 'Warning: push refuses ' +
      `${shown('commerce.yaml')} as pull writes it: field 'Order.code' in ` +
      "model 'commerce' (commerce) has no expression for BIGQUERY or " +
      "ANSI_SQL, and the model file binds entity 'Order' to a BIGQUERY " +
      "source; give it one, or add one with 'kcmd import <file> --input " +
      "first-party --flavor google --transpile'";

  // Push's advice to add a BigQuery text names the first error the import it
  // suggests would stop on. Pull runs that import, with no table's dialect
  // read, so its warning gives push's error whole.
  test('warns with the error the import push suggests would stop on', () =>
       checkPull(
           snowflakeCode([metric('m', 'COUNT(Gone.id)', 'Order')]),
           CODE_ADVICE.replace(/^.* as pull writes it: /, '') +
               " after fixing this: metric 'm' in model 'commerce' " +
               "(commerce): 'Gone.id' has qualifier 'Gone', which is not a " +
               "declared entity in model 'commerce'; write 'entity.field' " +
               'starting with a declared entity.'));

  // 0.3.0 pull (`pushRefusal`) emits `--transpile` advice on a pulled 0.3.0
  // model (both unmocked on a `sql`-only field and on an entity-scoped metric
  // with/without a shadowing sibling BigQuery profile).
  test('0.3.0 pull emits --transpile advice for an unmocked sql-only field', async () => {
    await sqlParser.loadSqlEngine();
    expect(await pullModel({
      version: '0.3.0.dev0/google', name: 'commerce', relationships: [], metrics: [],
      deployments: [{name: 'g', target: graph03}],
      entities: [{
        name: 'Order', dataSource: tbl03, authoredSource: tbl03, keys: ['id'],
        fields: [bqF03('id', 'id'), {name: 'total', sql: 'ROUND(amount, 2)'}],
      }],
    })).toBe(0);
    expect(messages(console.warn)).toBe(
        `Warning: push refuses ${shown('commerce.yaml')} as pull writes it: ` +
        "field 'Order.total' in model 'commerce' (commerce) has no expression " +
        "for BIGQUERY or ANSI_SQL, and the model file binds entity 'Order' to " +
        "a BIGQUERY source; give it one, or add one with 'kcmd import <file> " +
        "--input first-party --flavor google --transpile'.");
  });
  const prod03 = {name: 'prod', entities: [{name: 'Order', source: tbl03,
    fields: [bqF03('id', 'id'), bqF03('gross', 'gross')]}], relationships: []};
  const shadow03 = {name: 'shadow', entities: [{name: 'Order', source: tbl03,
    fields: [bqF03('id', 'id'), bqF03('gross', 'gross_usd')]}], relationships: []};
  for (const [label, profiles, advice] of [
    ['emits --transpile advice without a shadowing sibling profile', [prod03],
     ", add one with 'kcmd import <file> --input first-party --flavor google --transpile'"],
    ['withholds --transpile advice when a pulled sibling profile shadows source.<col>',
     [prod03, shadow03], ''],
  ] as const) {
    test(`0.3.0 pull ${label}`, async () => {
      await sqlParser.loadSqlEngine();
      expect(await pullModel({
        version: '0.3.0.dev0/google', name: 'commerce', relationships: [], metrics: [],
        deployments: [{name: 'g', target: graph03, profile: 'prod'}],
        entities: [{
          name: 'Order', dataSource: tbl03, authoredSource: tbl03, keys: ['id'],
          fields: [bqF03('id', 'id'), bqF03('gross', 'gross')],
          metrics: [{name: 'total', sql: 'SUM(source.gross)'}],
        }],
        profiles: [...profiles],
      })).toBe(0);
      expect(messages(console.warn)).toBe(
          `Warning: push refuses ${shown('commerce.profile.prod.yaml')} as pull writes it: ` +
          "[commerce.profile.prod.yaml] profile 'prod': metric 'Order.total' has no " +
          "expression for BIGQUERY or ANSI_SQL, and this profile's sources are " +
          `BIGQUERY; give it one${advice}, or add it to 'metrics_exclude'.`);
    });
  }

  test('0.3.0 pull skips Spanner dialect lookups and withholds Spanner --transpile advice', async () => {
    await sqlParser.loadSqlEngine();
    const spTbl = 'spanner.googleapis.com/projects/test-project/instances/i/databases/db/tables/orders';
    const spG = 'spanner.googleapis.com/projects/test-project/instances/i/databases/db/graphs/g';
    const getDb = spyOn(SpannerClient.prototype, 'getDatabase');
    const importSpy = spyOn(importModelMod, 'importSemanticModelYaml');
    expect(await pullModel({
      version: '0.3.0.dev0/google', name: 'commerce', relationships: [], metrics: [],
      deployments: [{name: 'g', target: spG}],
      entities: [{
        name: 'Order', dataSource: spTbl, authoredSource: spTbl, keys: ['id'],
        fields: [{name: 'id', dialects: [{dialect: 'SPANNER', expression: 'id'}]}, {name: 'code', sql: 'LEFT(c, 3)'}],
      }],
    })).toBe(0);
    expect(getDb).not.toHaveBeenCalled();
    expect(importSpy).not.toHaveBeenCalled();
    expect(messages(console.warn)).toBe('');

    // Even when `pull` warns on a push refusal, it skips `getDatabase` and `importSemanticModelYaml` and emits no `--transpile` advice.
    (console.warn as any).mockClear();
    expect(await pullModel({
      version: '0.3.0.dev0/google', name: 'commerce', relationships: [], metrics: [],
      deployments: [{name: 'g', target: 'not_a_target'}],
      entities: [{
        name: 'Order', dataSource: spTbl, authoredSource: spTbl, keys: ['id'],
        fields: [{name: 'id', dialects: [{dialect: 'SPANNER', expression: 'id'}]}, {name: 'code', sql: 'LEFT(c, 3)'}],
      }],
    })).toBe(0);
    expect(getDb).not.toHaveBeenCalled();
    expect(importSpy).not.toHaveBeenCalled();
    expect(messages(console.warn)).toContain("targets 'not_a_target'");
    expect(messages(console.warn)).not.toContain('kcmd import');
  });

  // Push reads every file in the entry group after the pull, those pull writes
  // and those it leaves, and the warning names the file push's first error is
  // in. A dry run reads the text pull writes for each file it writes, and
  // every other file on disk, so it warns as the real pull does.
  const SIDECAR = 'commerce/entities/Customer.overview.md';
  for (const [what, files, model, overviews, file, verb, error] of [
    ['the model file pull writes over one push accepts',
     {'commerce.yaml': serializedFiles()['commerce.yaml']}, GONE_ENTITY[0],
     undefined, 'commerce.yaml', 'writes', GONE_ENTITY[1]],
    ['a profile file pull writes over one push accepts',
     {'commerce.profile.prod.yaml':
          serializedFiles()['commerce.profile.prod.yaml']},
     QUALIFIED_FIELD[0], undefined, 'commerce.profile.prod.yaml', 'writes',
     QUALIFIED_FIELD[1]],
    ['a profile file pull leaves', {'commerce.profile.dev.yaml': 'name: dev\n'},
     SECOND_GEN, undefined, 'commerce.profile.dev.yaml', 'leaves',
     "[commerce.profile.dev.yaml] profile 'dev': entity 'Customer' has no " +
         'source in this profile.'],
    // A quote in the file's name does not end the error's label.
    ['a profile file pull leaves whose name holds a quote',
     {"commerce.profile.dev's.yaml": 'name: dev\n'}, SECOND_GEN, undefined,
     "commerce.profile.dev's.yaml", 'leaves',
     "Profile file 'commerce.profile.dev's.yaml' has profile name 'dev's'; a " +
         'profile name is a letter followed by letters, digits, underscores ' +
         'and hyphens.'],
    ['a profile file pull leaves that is not valid UTF-8',
     {'commerce.profile.dev.yaml': Buffer.from('#\xe9\nname: dev\n', 'latin1')},
     SECOND_GEN, undefined, 'commerce.profile.dev.yaml', 'leaves',
     "File 'commerce.profile.dev.yaml' is not valid UTF-8; save it as UTF-8."],
    // The vanilla model file pull writes keeps its profiles in its GOOGLE
    // block, so push refuses the local profile file beside it.
    ['a profile file pull leaves beside the vanilla model file it writes',
     {'commerce.profile.prod.yaml': 'name: prod\n'},
     {name: 'commerce', version: '0.3.0.dev0', relationships: [], metrics: [],
      entities: [onTable('Customer', CUSTOMER_TABLE, ['id'])]},
     undefined, 'commerce.profile.prod.yaml', 'leaves',
     "Profile file 'commerce.profile.prod.yaml' sits beside 'commerce.yaml', " +
         'which is a 0.3.0.dev0 document; sibling profile files are ' +
         'Google-flavor only, and a 0.3.0.dev0 model keeps its profiles in its ' +
         'GOOGLE block.'],
    // An error that names the model file too names the profile file first.
    ['a profile file pull leaves that takes the reserved name',
     {'commerce.profile.default.yaml': 'name: default\n'}, SECOND_GEN,
     undefined, 'commerce.profile.default.yaml', 'leaves',
     "Profile file 'commerce.profile.default.yaml' has profile name " +
         "'default', which is reserved for the inline bindings in " +
         "'commerce.yaml'; remove it."],
    ['an overview sidecar pull leaves', {[SIDECAR]: '---\nfoo: bar\n---\nOld.\n'},
     SECOND_GEN, undefined, SIDECAR, 'leaves',
     `Overview sidecar '${SIDECAR}': its frontmatter holds only contentType ` +
         "and links, not 'foo'."],
    ['an overview sidecar pull leaves that is too large to store',
     {[SIDECAR]: `${'x'.repeat(125_000)}\n`}, SECOND_GEN, undefined, SIDECAR,
     'leaves',
     "aspect 'dataplex-types.global.overview' of entry " +
         "'commerce/entities/Customer' is too large to store in Knowledge " +
         'Catalog: its data takes 125014 bytes, and one aspect holds at most ' +
         '122880.'],
    ['an overview sidecar pull writes', {}, SECOND_GEN,
     new Map([['commerce', {content: 'Text.\n', contentType: 'TEXT'}]]),
     'commerce.overview.md', 'writes',
     "Overview sidecar 'commerce.overview.md': contentType is MARKDOWN or " +
         "HTML, not 'TEXT'."],
  ] as Array<[string, Record<string, string|Buffer>, SemanticModel,
              Map<string, OverviewSidecar>|undefined, string, string,
              string]>) {
    for (const dryRun of [false, true]) {
      test(`names ${what} when push refuses it${
               dryRun ? ', under --dry-run' : ''}`,
           async () => {
             for (const [name, text] of Object.entries(files)) {
               fs.mkdirSync(path.dirname(local(name)), {recursive: true});
               fs.writeFileSync(local(name), text);
             }
             expect(await pullModel(model, {dryRun}, overviews)).toBe(0);
             expect(messages(console.warn)).toEndWith(
                 `Warning: push refuses ${shown(file)} as pull ${verb} it: ${
                     error}`);
           });
    }
  }

  // A dry run reads pull's writes and deletions from memory, so it writes
  // nothing: no temporary directory, no file in the entry group, and no file a
  // link there leads to, whether a model file linked to a file outside or a
  // link to the directory above the entry group.
  test('under --dry-run writes nothing, through a link either', async () => {
    const outside = path.join(dir, 'outside.yaml');
    fs.writeFileSync(outside, 'old: true\n');
    fs.mkdirSync(entryGroupDir(), {recursive: true});
    fs.symlinkSync(outside, local('commerce.yaml'));
    fs.symlinkSync('../..', local('up'));
    const tmpdir = process.env.TMPDIR;
    process.env.TMPDIR = path.join(dir, 'missing');
    try {
      expect(await pullModel(SECOND_GEN, {dryRun: true}, new Map([[
               'commerce/entities/Customer', {content: 'New.\n'},
             ]]))).toBe(0);
    } finally {
      if (tmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = tmpdir;
    }
    expect(fs.readFileSync(outside, 'utf8')).toBe('old: true\n');
    expect(fs.readdirSync(entryGroupDir()).sort()).toEqual(['commerce.yaml', 'up']);
    expect(fs.existsSync(path.join(dir, 'missing'))).toBe(false);
  });

  // Push cannot read a sidecar pull leaves that is a link to no file, and the
  // warning names it with push's error. A dry run reads that link on disk as
  // well.
  for (const dryRun of [false, true]) {
    test(`gives push's error for a sidecar pull leaves that links to no file${
             dryRun ? ', under --dry-run' : ''}`,
         async () => {
           fs.mkdirSync(path.dirname(local(SIDECAR)), {recursive: true});
           fs.symlinkSync('missing.md', local(SIDECAR));
           expect(await pullModel(SECOND_GEN, {dryRun})).toBe(0);
           expect(messages(console.warn)).toEndWith(
               `Warning: push refuses ${shown(SIDECAR)} as pull leaves it: ` +
               `ENOENT: no such file or directory, open '${shown(SIDECAR)}'.`);
         });
  }

  // On a table whose dialect pull does not read, that import reads an
  // ANSI_SQL text as pull's own checks do, so the warning names the error it
  // stops on, as the import after the pull does.
  test('names the error the import stops on in a text on a Spanner table', () => {
    const text = 'IFF(TRUE, id, 0)';
    return checkPull({
      version: '0.3.0.dev0/google',
      name: 'commerce', relationships: [],
      deployments: [{name: 'g', target: graph03, profile: 'prod'}],
      entities: [onTable('Order', `${SPANNER}/orders`, ['id', 'code'])],
      metrics: [metric('m', 'SUM(Order.missing)', 'Order')],
      profiles: [{name: 'prod', relationships: [], metricsExclude: '*', entities: [{
        name: 'Order', primaryKey: ['id'],
        source: 'bigquery.googleapis.com/projects/test-project/datasets/prod/tables/orders',
        fields: [{name: 'id', dialects: [{dialect: 'ANSI_SQL', expression: 'id'}]}, {
          name: 'code', dialects: [{dialect: 'SNOWFLAKE', expression: text}],
          importedExpression: text, importedDialect: 'SNOWFLAKE',
        }],
      }]}],
    }, "[commerce.profile.prod.yaml] profile 'prod': field 'Order.code' has no " +
        'expression for BIGQUERY or ANSI_SQL, and this profile\'s sources are ' +
        "BIGQUERY; give it one, or add one with 'kcmd import <file> --input " +
        "first-party --flavor google --transpile' after fixing this: metric 'm' " +
        "in model 'commerce' (commerce): expression references 'Order.missing', " +
        "but entity 'Order' has no field 'missing'; metric expressions must " +
        'reference declared fields, not physical columns.',
    'commerce.profile.prod.yaml');
  });

  // Push names a profile file in the parentheses after the model's name when
  // it refuses an action statement in it, so the warning names that file.
  test('names a profile file pull leaves when push refuses a statement in it',
       async () => {
         await sqlParser.loadSqlEngine();
         const [model] = loaderMod.loadModels(
             MODEL_YAML.replace('entities:', 'actions:\n  - name: purge\n' +
                                '    parameters: [{name: k, type: Integer}]\nentities:'),
             {bindingOptional: true}).models;
         fs.mkdirSync(entryGroupDir(), {recursive: true});
         fs.writeFileSync(
             local('commerce.profile.dev.yaml'),
             'name: dev\nactions:\n  - name: purge\n    executor:\n      sql:\n' +
                 "        statements:\n          - UPDATE c SET doc = doc #- '{d}' WHERE k = @k\n");
         expect(await pullModel(model)).toBe(0);
         expect(messages(console.warn)).toContain(
             `Warning: push refuses ${shown('commerce.profile.dev.yaml')} as pull ` +
             "leaves it: action 'purge' in model 'commerce' (commerce.profile.dev.yaml) " +
             'has a sql executor whose statement 1 has a comment on the same line');
       });

  // Push reports a deployment's errors under the profile it uses, so the
  // warning names that profile's file, here one that keeps its local action.
  test('names the profile file of the deployment push refuses', async () => {
    const prod = SECOND_GEN.profiles![0];
    fs.mkdirSync(entryGroupDir(), {recursive: true});
    fs.writeFileSync(
        local('commerce.profile.prod.yaml'),
        'name: prod\nactions:\n  - name: purge\n    executor:\n      sql:\n' +
            '        statements:\n          - DELETE FROM customer WHERE c_id = @old_k\n');
    expect(await pullModel({
      ...SECOND_GEN,
      entities: [{...SECOND_GEN.entities[0], keys: ['id']}],
      profiles: [{...prod, entities: [{...prod.entities[0], primaryKey: ['id']}]}],
      deployments: [{name: 'prod_bq', profile: 'prod', target:
                         'bigquery.googleapis.com/projects/test-project/datasets/d/propertyGraphs/g'}],
      actions: [{name: 'purge', parameters: [{name: 'k', type: 'Integer'}]}],
    } as SemanticModel)).toBe(0);
    expect(messages(console.warn)).toBe(
        `Warning: push refuses ${shown('commerce.profile.prod.yaml')} as pull ` +
        "writes it: action 'purge' in model 'commerce' (commerce, deployment " +
        "'prod_bq') has a sql executor whose statement 1 binds '@old_k', but " +
        "action 'purge' declares no parameter of that name.");
  });

  // An error of several lines, such as a parse error with its code frame,
  // ends the warning at its last line.
  test('ends the warning at the last line of an error of several lines',
       async () => {
         fs.mkdirSync(entryGroupDir(), {recursive: true});
         fs.writeFileSync(local('commerce.profile.dev.yaml'), 'name: [\n');
         expect(await pullModel()).toBe(0);
         expect(messages(console.warn)).toMatch(
             /as pull leaves it: Profile file 'commerce\.profile\.dev\.yaml' does not parse: [^]*\n *\^\.$/);
       });

  // Under --dry-run --force-remove, that import leaves out the files the pull
  // would delete: another model's file, the older profile directory and a
  // local profile file the catalog lacks.
  test('under --dry-run --force-remove runs that import without the files ' +
           'pull deletes',
       async () => {
         fs.mkdirSync(local('commerce.profiles'), {recursive: true});
         fs.writeFileSync(local('commerce.profiles/dev.yaml'), 'name: dev\n');
         fs.writeFileSync(local('commerce.profile.dev.yaml'), 'name: dev\n');
         fs.writeFileSync(local('sales.yaml'), MODEL_YAML.replace('commerce', 'sales'));
         fs.writeFileSync(path.join(dir, 'catalog.yaml'),
                          'scope: semantic-model.test-project.us.commerce_eg\n');
         pulled(snowflakeCode());
         expect(await pull({dryRun: true, forceRemove: true})).toBe(0);
         expect(messages(console.warn)).toBe(`${CODE_ADVICE}.`);
       });

  // That import writes nothing, so it skips the checks of where the files go,
  // and reads no catalog type a second time.
  test('reads each type catalog.yaml lists once', async () => {
    fs.mkdirSync(entryGroupDir(), {recursive: true});
    fs.writeFileSync(
        path.join(dir, 'catalog.yaml'),
        'scope: semantic-model.test-project.us.commerce_eg\n' +
            'snapshot:\n  aspects: [test-project.global.overview]\n');
    pulled(snowflakeCode());
    expect(await pull()).toBe(0);
    expect(messages(console.warn)).toBe(`${CODE_ADVICE}.`);
    expect(CatalogClient.prototype.getAspectType).toHaveBeenCalledTimes(1);
  });

  // With no table's dialect read, pull still reads which fields and entities
  // an ANSI_SQL expression reads, and warns as push refuses. It leaves to push
  // a text that one of the dialects the table may have cannot parse.
  for (const [kind, source] of [
    ['Spanner', `${SPANNER}/orders`],
    ['Cloud SQL', `${CLOUDSQL}/orders`],
    ['third-party', 'projects/test-project/locations/us/entryGroups/snow/' +
         'entries/orders'],
  ]) {
    for (const [what, fields, expression, error] of [
      ['a field', ['id'], 'SUM(Order.amount)',
       "expression references 'Order.amount', but entity 'Order' has no " +
           "field 'amount'; metric expressions must reference declared " +
           'fields, not physical columns.'],
      ['an entity', ['id', 'amount'], 'SUM(Order.amount) + COUNT(Gone.id)',
       "'Gone.id' has qualifier 'Gone', which is not a declared entity in " +
           "model 'commerce'; write 'entity.field' starting with a declared " +
           'entity.'],
      // MySQL and Spanner GoogleSQL read "Order" as a string, so they cannot
      // parse this text.
      ['a field beside quoted names', ['id'],
       'COUNT("Order"."id") + SUM(Order.amount)', ''],
    ] as Array<[string, string[], string, string]>) {
      test(`on a ${kind} table ${error ? 'warns' : 'gives no warning'} ` +
               `about ${what} a metric reads that the catalog lacks`,
           () => checkPull({
             version: '0.3.0.dev0/google',
             name: 'commerce', relationships: [],
             entities: [onTable('Order', source, fields)],
             metrics: [metric('m', expression, 'Order')],
           }, error && `metric 'm' in model 'commerce' (commerce): ${error}`));
    }
  }

  // A Spanner database reads an action's statement as GoogleSQL or as
  // PostgreSQL. With no table's dialect read, pull warns only about a
  // statement push refuses under both: for a rule both find it breaks, in
  // GoogleSQL's words, or else for what GoogleSQL finds.
  for (const [what, statement, error] of [
    // PostgreSQL reads `$$@raw$$` as a string.
    ['a parameter only GoogleSQL reads that the action does not declare',
     'UPDATE orders SET note = $$@raw$$ WHERE id = @id', ''],
    // GoogleSQL reads `#` as the start of a comment.
    ['a parameter only PostgreSQL reads that the action does not declare',
     'UPDATE orders SET flags = flags # 1 WHERE id = @missing', ''],
    // GoogleSQL matches `@ID` to `id`, and PostgreSQL does not.
    ['a parameter GoogleSQL matches in another case',
     'UPDATE orders SET note = @ID WHERE id = @id', ''],
    ['a parameter both read that the action does not declare',
     'UPDATE orders SET note = @note WHERE id = @id',
     "has a sql executor whose statement 1 binds '@note', but action 'tag' " +
         'declares no parameter of that name.'],
    // PostgreSQL reads `#` as an operator, so it finds no verb outside the
    // parenthesis.
    ['a MERGE after a `#` line, which each reads in its own words',
     '# (\nMERGE INTO orders t USING src s ON t.id = s.id WHEN MATCHED THEN DELETE',
     "has a sql executor whose statement 1 starts with 'MERGE', but a " +
         'statement must be one of INSERT, UPDATE, DELETE.'],
    // GoogleSQL reads the line as a comment, and PostgreSQL reads a DELETE
    // that binds `@missing`.
    ['a statement GoogleSQL refuses for its verb and PostgreSQL for a parameter',
     '# DELETE FROM orders WHERE id = @missing',
     'has a sql executor whose statement 1 has no readable DML verb, but a ' +
         'statement must be one of INSERT, UPDATE, DELETE.'],
  ]) {
    test(`on a Spanner table ${error ? 'warns' : 'gives no warning'} about ` +
             what,
         () => checkPull({
           version: '0.3.0.dev0/google',
           name: 'commerce', relationships: [], metrics: [],
           entities: [onTable('Order', `${SPANNER}/orders`, ['id'])],
           actions: [{
             name: 'tag', parameters: [{name: 'id', type: 'String'}],
             executor: {kind: 'sql', sql: {statements: [statement]}},
           }],
         }, error && `action 'tag' in model 'commerce' (commerce) ${error}`));
  }

  // GoogleSQL reads `id` and `ID` as one name, and PostgreSQL does not.
  test('on a Spanner table gives no warning about two parameter names that ' +
           'differ only in case',
       () => checkPull({
         version: '0.3.0.dev0/google',
         name: 'commerce', relationships: [], metrics: [],
         entities: [onTable('Order', `${SPANNER}/orders`, ['id'])],
         actions: [{
           name: 'tag',
           parameters: [{name: 'id', type: 'String'}, {name: 'ID', type: 'Integer'}],
           executor: {kind: 'sql', sql: {statements: ['UPDATE orders SET note = @ID WHERE id = @id']}},
         }],
       }, ''));

  // A table's dialect may read an unqualified name as a keyword and a name in
  // double quotes as a string, so pull skips both. A metric text that loses a
  // name is not judged on the entities it reaches.
  test('skips the names whose reading depends on the table\'s dialect',
       () => checkPull({
         version: '0.3.0.dev0/google',
         name: 'commerce', relationships: [],
         entities: ['Order', 'Customer'].map(
             name => onTable(name, `${SPANNER}/${name}`, ['id', 'amount'])),
         metrics: [
           metric('m1', 'MAX(DATE_TRUNC(month, Order.amount)) + ' +
                      'COUNT("Gone"."id")', 'Order'),
           metric('m2', 'COUNT("Order"."id")'),
           metric('m3', 'COUNT("Order"."id") + COUNT(Customer.id)', 'Order'),
         ],
       }, ''));

  // Reading a table's SQL dialect calls Spanner or Knowledge Catalog, so pull
  // leaves the checks that need one to push.
  test('reads no table\'s SQL dialect', () => {
    const [entity] = SECOND_GEN.entities;
    const [prod] = SECOND_GEN.profiles!;
    return checkPull({
      ...SECOND_GEN,
      entities: [{...entity, dataSource: `${SPANNER}/customer`}],
      profiles: [{...prod, entities: [
        {...prod.entities[0], source: `${CLOUDSQL}/customer`},
      ]}],
    }, '');
  });

  // A local model file that holds the catalog's model under another name is
  // kept by renaming it and its profile files. The refusal names each step
  // of each choice, and --force-remove with each file it deletes, and writes
  // nothing. Following one choice of each refusal makes pull succeed, and the
  // next pull changes nothing.
  const holds = "Error: local model file 'mysales.yaml' holds model 'commerce', ";
  const force = (files: string) =>
      `re-run with --force-remove to delete ${files} and pull the catalog's.`;
  const rename = (from: string, to: string) => `${from}>${to}`;
  // The files --force-remove deletes beside a second file that holds the
  // model with its profile in both forms.
  const sales2 = "'mysales.yaml', 'sales2.yaml', " +
      "'sales2.profile.prod.yaml' and 'sales2.profiles/prod.yaml'";
  // [label, the local files, the model each model file holds, the refusal,
  // the choices: '-<file>' deletes it, '<a>><b>' renames a to b, and 'force'
  // pulls with --force-remove]
  test.each([
    ['the rename that keeps it', ['mysales.yaml'], 'commerce',
     holds + "which pull writes as 'commerce.yaml'. Rename the file to " +
         "'commerce.yaml' to keep it, or " + force('it'),
     [[rename('mysales.yaml', 'commerce.yaml')], ['force']]],
    ['the rename of each profile file', ['mysales.yaml', 'mysales.profile.prod.yaml'],
     'commerce',
     holds + "which pull writes as 'commerce.yaml'. Rename the file to " +
         "'commerce.yaml' and 'mysales.profile.prod.yaml' to " +
         "'commerce.profile.prod.yaml' to keep them, or " + force('them'),
     [[rename('mysales.yaml', 'commerce.yaml'),
       rename('mysales.profile.prod.yaml', 'commerce.profile.prod.yaml')], ['force']]],
    ['the rename of a file in the older profile directory',
     ['mysales.yaml', 'mysales.profiles/prod.yaml'], 'commerce',
     holds + "which pull writes as 'commerce.yaml'. Rename the file to " +
         "'commerce.yaml' and 'mysales.profiles/prod.yaml' to " +
         "'commerce.profile.prod.yaml' to keep them, or " + force('them'),
     [[rename('mysales.yaml', 'commerce.yaml'),
       rename('mysales.profiles/prod.yaml', 'commerce.profile.prod.yaml')], ['force']]],
    ['the deletion of a profile file with no valid profile name',
     ['mysales.yaml', 'mysales.profile.1x.yaml'], 'commerce',
     holds + "which pull writes as 'commerce.yaml'. Delete " +
         "'mysales.profile.1x.yaml' and rename 'mysales.yaml' to " +
         "'commerce.yaml' to keep them, or " +
         force("'mysales.yaml' and 'mysales.profile.1x.yaml'"),
     [['-mysales.profile.1x.yaml', rename('mysales.yaml', 'commerce.yaml')], ['force']]],
    ['one profile in both forms',
     ['mysales.yaml', 'mysales.profile.prod.yaml', 'mysales.profiles/prod.yaml'], 'commerce',
     holds + "and its profile 'prod' is in both 'mysales.profile.prod.yaml' " +
         "and 'mysales.profiles/prod.yaml'. Delete one of " +
         "'mysales.profile.prod.yaml' and 'mysales.profiles/prod.yaml' and " +
         "rename 'mysales.yaml' to 'commerce.yaml' and the other to " +
         "'commerce.profile.prod.yaml' to keep them, or " +
         force("'mysales.yaml', 'mysales.profile.prod.yaml' and " +
               "'mysales.profiles/prod.yaml'"),
     [['-mysales.profiles/prod.yaml', rename('mysales.yaml', 'commerce.yaml'),
       rename('mysales.profile.prod.yaml', 'commerce.profile.prod.yaml')],
      ['-mysales.profile.prod.yaml', rename('mysales.yaml', 'commerce.yaml'),
       rename('mysales.profiles/prod.yaml', 'commerce.profile.prod.yaml')],
      ['force']]],
    ['a profile file already there',
     ['mysales.yaml', 'mysales.profile.prod.yaml', 'commerce.profile.prod.yaml'], 'commerce',
     holds + "which pull writes as 'commerce.yaml', and " +
         "'commerce.profile.prod.yaml' is already there. Delete " +
         "'commerce.profile.prod.yaml' and rename 'mysales.yaml' to " +
         "'commerce.yaml' and 'mysales.profile.prod.yaml' to " +
         "'commerce.profile.prod.yaml' to keep them, or " +
         force("'mysales.yaml' and 'mysales.profile.prod.yaml'"),
     [['-commerce.profile.prod.yaml', rename('mysales.yaml', 'commerce.yaml'),
       rename('mysales.profile.prod.yaml', 'commerce.profile.prod.yaml')], ['force']]],
    ['a profile file already there for one in the older directory',
     ['mysales.yaml', 'mysales.profiles/prod.yaml', 'commerce.profile.prod.yaml'], 'commerce',
     holds + "which pull writes as 'commerce.yaml', and " +
         "'commerce.profile.prod.yaml' is already there. Delete " +
         "'commerce.profile.prod.yaml' and rename 'mysales.yaml' to " +
         "'commerce.yaml' and 'mysales.profiles/prod.yaml' to " +
         "'commerce.profile.prod.yaml' to keep them, or " +
         force("'mysales.yaml' and 'mysales.profiles/prod.yaml'"),
     [['-commerce.profile.prod.yaml', rename('mysales.yaml', 'commerce.yaml'),
       rename('mysales.profiles/prod.yaml', 'commerce.profile.prod.yaml')], ['force']]],
    ['the file pull writes, which holds another model',
     ['commerce.yaml', 'mysales.yaml'], {'commerce.yaml': 'other', 'mysales.yaml': 'commerce'},
     holds + "which pull writes as 'commerce.yaml', and 'commerce.yaml' is " +
         "already there. Delete 'commerce.yaml' and rename 'mysales.yaml' to " +
         "'commerce.yaml' to keep it, or " + force("'mysales.yaml'"),
     [['-commerce.yaml', rename('mysales.yaml', 'commerce.yaml')], ['force']]],
    ['the file pull writes, which holds another model, and its profile file',
     ['commerce.yaml', 'commerce.profile.prod.yaml', 'mysales.yaml', 'mysales.profile.prod.yaml'],
     {'commerce.yaml': 'other', 'mysales.yaml': 'commerce'},
     holds + "which pull writes as 'commerce.yaml', and 'commerce.yaml' and " +
         "'commerce.profile.prod.yaml' are already there. Delete " +
         "'commerce.yaml' and 'commerce.profile.prod.yaml' and rename " +
         "'mysales.yaml' to 'commerce.yaml' and 'mysales.profile.prod.yaml' " +
         "to 'commerce.profile.prod.yaml' to keep them, or " +
         force("'mysales.yaml' and 'mysales.profile.prod.yaml'"),
     [['-commerce.yaml', '-commerce.profile.prod.yaml', rename('mysales.yaml', 'commerce.yaml'),
       rename('mysales.profile.prod.yaml', 'commerce.profile.prod.yaml')], ['force']]],
    ['the catalog model\'s file, which holds it too',
     ['commerce.yaml', 'mysales.yaml', 'mysales.profile.prod.yaml'], 'commerce',
     holds + "which 'commerce.yaml' also holds. Delete 'commerce.yaml' and " +
         "rename 'mysales.yaml' to 'commerce.yaml' and " +
         "'mysales.profile.prod.yaml' to 'commerce.profile.prod.yaml' to " +
         "keep them, or " + force("'mysales.yaml' and 'mysales.profile.prod.yaml'"),
     [['-commerce.yaml', rename('mysales.yaml', 'commerce.yaml'),
       rename('mysales.profile.prod.yaml', 'commerce.profile.prod.yaml')], ['force']]],
    ['the catalog model\'s file, which holds it too, and its profile file',
     ['commerce.yaml', 'commerce.profile.prod.yaml', 'mysales.yaml'], 'commerce',
     holds + "which 'commerce.yaml' also holds. Delete 'commerce.yaml' and " +
         "'commerce.profile.prod.yaml' and rename 'mysales.yaml' to " +
         "'commerce.yaml' to keep it, or " + force("'mysales.yaml'"),
     [['-commerce.yaml', '-commerce.profile.prod.yaml', rename('mysales.yaml', 'commerce.yaml')],
      ['force']]],
    ['the catalog model\'s file, which holds it too, and its profile in the older directory',
     ['commerce.yaml', 'commerce.profiles/prod.yaml', 'mysales.yaml'], 'commerce',
     holds + "which 'commerce.yaml' also holds. Delete 'commerce.yaml' and " +
         "'commerce.profiles/prod.yaml' and rename 'mysales.yaml' to " +
         "'commerce.yaml' to keep it, or " +
         force("'mysales.yaml' and 'commerce.profiles/prod.yaml'"),
     [['-commerce.yaml', '-commerce.profiles/prod.yaml', rename('mysales.yaml', 'commerce.yaml')],
      ['force']]],
    // Each message names 'a\b.yaml' as it is on disk.
    ['two files that hold it', ['a\\b.yaml', 'sales2.yaml'], 'commerce',
     holds.replace('mysales', 'a\\b') + "which pull writes as " +
         "'commerce.yaml'. Rename the file to 'commerce.yaml' to keep it, " +
         "or delete 'a\\b.yaml', or " + force("'a\\b.yaml' and 'sales2.yaml'") +
         "\nError: local model file 'sales2.yaml' holds model 'commerce', " +
         "which 'a\\b.yaml' also holds. Delete 'sales2.yaml', or " +
         force("'a\\b.yaml' and 'sales2.yaml'"),
     [[rename('a\\b.yaml', 'commerce.yaml'), '-sales2.yaml'],
      ['-a\\b.yaml', '-sales2.yaml'], ['force']]],
    ['a second file that holds it, with one profile in both forms',
     ['mysales.yaml', 'sales2.yaml', 'sales2.profile.prod.yaml', 'sales2.profiles/prod.yaml'],
     'commerce',
     holds + "which pull writes as 'commerce.yaml'. Rename the file to " +
         "'commerce.yaml' to keep it, or delete 'mysales.yaml', or " +
         force(sales2) + "\nError: local model file 'sales2.yaml' holds " +
         "model 'commerce', which 'mysales.yaml' also holds. Delete " +
         "'sales2.yaml', 'sales2.profile.prod.yaml' and " +
         "'sales2.profiles/prod.yaml', or " + force(sales2),
     [[rename('mysales.yaml', 'commerce.yaml'), '-sales2.yaml', '-sales2.profile.prod.yaml',
       '-sales2.profiles/prod.yaml'],
      ['-mysales.yaml', '-sales2.yaml', '-sales2.profile.prod.yaml', '-sales2.profiles/prod.yaml'],
      ['force']]],
    ['two files that hold it beside the catalog model\'s file, which holds it too',
     ['commerce.yaml', 'mysales.yaml', 'sales2.yaml'], 'commerce',
     holds + "which 'commerce.yaml' also holds. Delete 'commerce.yaml' and " +
         "rename 'mysales.yaml' to 'commerce.yaml' to keep it, or delete " +
         "'mysales.yaml', or " + force("'mysales.yaml' and 'sales2.yaml'") +
         "\nError: local model file 'sales2.yaml' holds model 'commerce', " +
         "which 'commerce.yaml' also holds. Delete 'sales2.yaml', or " +
         force("'mysales.yaml' and 'sales2.yaml'"),
     [['-commerce.yaml', rename('mysales.yaml', 'commerce.yaml'), '-sales2.yaml'],
      ['-mysales.yaml', '-sales2.yaml'], ['force']]],
    ['the model a file declares under another name', ['old.yaml'], 'other',
     "Error: local model(s) 'other' in 'old.yaml' do not match the catalog " +
         "model 'commerce' in this entry group. An entry group holds one " +
         "model, so pull will not leave two behind. Re-run with " +
         "--force-remove to delete 'old.yaml' and pull the catalog's.",
     [['force']]],
    ['another model beside a file that holds it', ['mysales.yaml', 'old.yaml'],
     {'mysales.yaml': 'commerce', 'old.yaml': 'other'},
     holds + "which pull writes as 'commerce.yaml'. Rename the file to " +
         "'commerce.yaml' to keep it, or delete 'mysales.yaml', or " +
         force("'mysales.yaml' and 'old.yaml'") + "\nError: local model(s) " +
         "'other' in 'old.yaml' do not match the catalog model 'commerce' in " +
         "this entry group. An entry group holds one model, so pull will " +
         "not leave two behind. Delete 'old.yaml', or " +
         force("'mysales.yaml' and 'old.yaml'"),
     [[rename('mysales.yaml', 'commerce.yaml'), '-old.yaml'],
      ['-mysales.yaml', '-old.yaml'], ['force']]],
  ] as Array<[string, string[], string|Record<string, string>, string, string[][]]>)(
      'refuses a local file that holds another model name, naming %s, and each choice works',
      async (_, files, declares, error, choices) => {
        pulled();
        for (const choice of choices) {
          writeRoundTripWorkspace();
          fs.rmSync(entryGroupDir(), {recursive: true});
          for (const f of files) {
            fs.mkdirSync(path.dirname(local(f)), {recursive: true});
            fs.writeFileSync(local(f), f.includes('.profile') ?
                ROUND_TRIP_PROFILE :
                ROUND_TRIP_MODEL.replace('name: commerce', `name: ${
                    typeof declares === 'string' ? declares : declares[f]}`));
          }
          (console.error as Mock<any>).mockClear();
          expect(await pull()).toBe(1);
          expect(messages(console.error)).toBe(error);
          const left = fs.readdirSync(
              entryGroupDir(), {encoding: 'utf8', recursive: true});
          expect(left.filter(f => f.endsWith('.yaml')).sort())
              .toEqual([...files].sort());

          for (const step of choice) {
            const [from, to] = step.split('>');
            if (step.startsWith('-')) fs.rmSync(local(step.slice(1)));
            else if (to) fs.renameSync(local(from), local(to));
          }
          expect(await pull({forceRemove: choice.includes('force')})).toBe(0);
          (console.log as Mock<any>).mockClear();
          expect(await pull()).toBe(0);
          expect(messages(console.log)).toContain('Wrote 0 new and 0 updated file(s)');
        }
      });

  // A case-insensitive file system, as on macOS and Windows, finds
  // 'Commerce.yaml' under the name pull writes.
  test('gives the plain rename to a file named like the one pull writes but for case',
       async () => {
         pulled();
         writeRoundTripWorkspace();
         fs.rmSync(local('commerce.profile.prod.yaml'));
         fs.renameSync(local('commerce.yaml'), local('Commerce.yaml'));
         const exists = fs.existsSync;
         spyOn(fs, 'existsSync').mockImplementation(((p: fs.PathLike) => exists(
             String(p).replace(/commerce\.yaml$/, 'Commerce.yaml'))) as any);
         expect(await pull()).toBe(1);
         expect(messages(console.error)).toBe(
             holds.replace('mysales', 'Commerce') + "which pull writes as " +
             "'commerce.yaml'. Rename the file to 'commerce.yaml' to keep it, " +
             'or ' + force('it'));
       });

  // A case-insensitive file system also finds a file whose name differs only
  // in case under a name pull writes, and a rename onto that name replaces it.
  test('names a file under a name pull writes but for case as in the way',
       async () => {
         pulled();
         writeRoundTripWorkspace();
         fs.renameSync(local('commerce.yaml'), local('mysales.yaml'));
         fs.copyFileSync(local('commerce.profile.prod.yaml'),
                         local('mysales.profile.prod.yaml'));
         fs.renameSync(local('commerce.profile.prod.yaml'),
                       local('COMMERCE.profile.prod.yaml'));
         const exists = fs.existsSync;
         spyOn(fs, 'existsSync').mockImplementation(((p: fs.PathLike) => exists(
             String(p).replace(/commerce\.profile\.prod\.yaml$/,
                               'COMMERCE.profile.prod.yaml'))) as any);
         expect(await pull()).toBe(1);
         expect(messages(console.error)).toBe(
             holds + "which pull writes as 'commerce.yaml', and " +
             "'COMMERCE.profile.prod.yaml' is already there. Delete " +
             "'COMMERCE.profile.prod.yaml' and rename 'mysales.yaml' to " +
             "'commerce.yaml' and 'mysales.profile.prod.yaml' to " +
             "'commerce.profile.prod.yaml' to keep them, or " +
             force("'mysales.yaml' and 'mysales.profile.prod.yaml'"));
       });

  // A case-insensitive file system also gives the older profile directory
  // 'Commerce.profiles/' to model 'commerce'. --force-remove names each file
  // once, by its name on disk.
  test('names a file in an older profile directory once when its model differs from the catalog\'s but for case',
       async () => {
         pulled();
         writeRoundTripWorkspace();
         fs.rmSync(local('commerce.profile.prod.yaml'));
         fs.renameSync(local('commerce.yaml'), local('Commerce.yaml'));
         fs.mkdirSync(local('Commerce.profiles'));
         fs.writeFileSync(local('Commerce.profiles/prod.yaml'), ROUND_TRIP_PROFILE);
         const caseless = (p: fs.PathLike) => String(p).replace(
             /\/commerce(\.yaml$|\.profiles(?=\/|$))/, '/Commerce$1');
         for (const name of ['existsSync', 'statSync', 'readdirSync', 'readFileSync'] as const) {
           const real = fs[name] as any;
           spyOn(fs, name).mockImplementation(((p: fs.PathLike, ...rest: unknown[]) =>
               real(caseless(p), ...rest)) as any);
         }
         expect(await pull()).toBe(1);
         expect(messages(console.error)).toBe(
             holds.replace('mysales', 'Commerce') + "which pull writes as " +
             "'commerce.yaml'. Rename the file to 'commerce.yaml' and " +
             "'Commerce.profiles/prod.yaml' to 'commerce.profile.prod.yaml' to " +
             'keep them, or ' + force('them'));
       });

  test('under --dry-run nothing is written or deleted', async () => {
    withStaleProfile();
    // Push rejects this sidecar, which the catalog's overview replaces, so it
    // draws no warning.
    const sidecar = '---\nfoo: bar\n---\nOld.\n';
    fs.writeFileSync(local('commerce.overview.md'), sidecar);
    pulled(SECOND_GEN, new Map([['commerce', {content: 'New.\n'}]]));

    expect(await pull({dryRun: true, forceRemove: true})).toBe(0);
    expect(fs.readFileSync(local('commerce.yaml'), 'utf8'))
        .toBe(ROUND_TRIP_MODEL);
    expect(fs.readFileSync(local('commerce.profile.prod.yaml'), 'utf8'))
        .toBe('name: prod\n');
    expect(fs.existsSync(local('commerce.profile.dev.yaml'))).toBe(true);
    expect(fs.readFileSync(local('commerce.overview.md'), 'utf8'))
        .toBe(sidecar);
    expect(messages(console.warn)).not.toContain('push refuses');
  });

  // Pull writes its files as UTF-8, so --dry-run does not read the bytes of a
  // file it has not written yet.
  test('under --dry-run gives no warning for text that holds U+FFFD',
       async () => {
         expect(await pullModel(
             {...SECOND_GEN, description: 'Replaced \uFFFD char'},
             {dryRun: true})).toBe(0);
         expect(messages(console.warn)).not.toContain('push refuses');
       });

  test('profile files are written and deleted through the layout', async () => {
    withStaleProfile();
    const write = spyOn(SemanticModelLayout.prototype, 'writeProfileDocument');
    const remove = spyOn(SemanticModelLayout.prototype, 'removeFile');
    pulled();

    expect(await pull({forceRemove: true})).toBe(0);
    expect(write.mock.calls).toEqual([
      ['commerce', 'prod', serializedFiles()['commerce.profile.prod.yaml']],
    ]);
    expect(remove.mock.calls).toEqual([[shown('commerce.profile.dev.yaml')]]);
  });

  // A teammate converts the model to the vanilla flavor, whose profiles sit in
  // its GOOGLE block, and pushes. Pull writes that model file beside the local
  // sibling profile file.
  test('a local sibling profile file beside a pulled vanilla model file is ' +
           'named, and deleted under --force-remove',
       async () => {
         writeRoundTripWorkspace();
         pulled(SECOND_GEN_VANILLA);

         expect(await pull()).toBe(0);
         expect(messages(console.warn))
             .toContain(
                 `local profile file ${shown('commerce.profile.prod.yaml')} ` +
                 `is not in the catalog`);
         expect(fs.existsSync(local('commerce.profile.prod.yaml'))).toBe(true);

         expect(await pull({forceRemove: true})).toBe(0);
         expect(fs.readdirSync(entryGroupDir())).toEqual(['commerce.yaml']);
         const pulledText = fs.readFileSync(local('commerce.yaml'), 'utf8');
         expect(pulledText).toContain('# The commerce model.');
         expect(yaml.parse(pulledText))
             .toEqual(yaml.parse(serializedFiles(SECOND_GEN_VANILLA)['commerce.yaml']));
       });

  // Push refuses the older directory, so a file left there is stale too. The
  // dry run reads the disk before any write and the real run after, and both
  // report the same removal.
  test('a profile file left in the older directory is removed by a dry run ' +
           'and a real run alike',
       async () => {
         writeRoundTripWorkspace();
         fs.rmSync(local('commerce.profile.prod.yaml'));
         fs.mkdirSync(local('commerce.profiles'));
         fs.writeFileSync(local('commerce.profiles/prod.yaml'), 'legacy\n');
         const logSpy = console.log as Mock<any>;
         pulled();

         expect(await pull({dryRun: true, forceRemove: true})).toBe(0);
         expect(messages(logSpy))
             .toContain(`would remove ${shown('commerce.profiles/prod.yaml')}`);
         expect(fs.existsSync(local('commerce.profiles/prod.yaml'))).toBe(true);

         expect(await pull({forceRemove: true})).toBe(0);
         expect(messages(logSpy))
             .toContain(`  removed ${shown('commerce.profiles/prod.yaml')}`);
         expect(fs.existsSync(local('commerce.profiles/prod.yaml'))).toBe(false);
         expect(fs.readFileSync(local('commerce.profile.prod.yaml'), 'utf8'))
             .toBe(serializedFiles()['commerce.profile.prod.yaml']);
       });

  // Push refuses a profile file with no model beside it, so a local model the
  // catalog does not name goes with its profile files.
  test('under --force-remove a stale local model goes with its profile files',
       async () => {
         writeRoundTripWorkspace();
         fs.renameSync(local('commerce.yaml'), local('old.yaml'));
         fs.renameSync(
             local('commerce.profile.prod.yaml'), local('old.profile.prod.yaml'));
         pulled();

         expect(await pull({forceRemove: true})).toBe(0);
         expect(fs.readdirSync(entryGroupDir()).sort())
             .toEqual(['commerce.profile.prod.yaml', 'commerce.yaml']);
       });

  // --force-remove deletes each file the layout lists, by its name on disk,
  // once for each real location, and nothing below a file it removes. A link
  // goes as a link, and pull deletes no directory through a link. The
  // message without the flag names the same files.
  const notInCatalog = (kind: string, file: string) =>
      `Warning: local ${kind} ${shown(file)} is not in the catalog; delete ` +
      'it, or pull with --force-remove to delete it.';
  const stale = (models: string, files: string, catalog = 'commerce') =>
      `Error: local model(s) ${models} do not match the catalog model ` +
      `'${catalog}' in this entry group. An entry group holds one model, so ` +
      'pull will not leave two behind. Re-run with --force-remove to delete ' +
      `${files} and pull the catalog's.`;
  const write = (file: string, text = 'name: x\n') => {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, text);
  };
  const sales = (file: string) =>
      write(local(file), ROUND_TRIP_MODEL.replace('name: commerce', 'name: sales'));
  const dangling = () =>
      fs.symlinkSync('missing.yaml', local('commerce.profile.dev.yaml'));
  // A folder outside the entry group with a profile file and a sidecar.
  const sharedFolder = (folder: string) => {
    write(path.join(folder, 'qa.yaml'));
    write(path.join(folder, 'entities', 'Old.overview.md'), 'Old.\n');
  };
  // [label, the catalog's model, makes the local files beside a directory
  // `outside` the entry group and gives the catalog's overviews, the message
  // without --force-remove, the files it removes, the paths in the workspace
  // that stay]
  test.each([
    ['a link to no file beside a Google-flavor model', SECOND_GEN, dangling,
     `Warning: push refuses ${shown('commerce.profile.dev.yaml')} as pull ` +
         'leaves it: ENOENT: no such file or directory',
     ['commerce.profile.dev.yaml'], []],
    ['a link to no file beside a plain model',
     SECOND_GEN_VANILLA, dangling,
     notInCatalog('profile file', 'commerce.profile.dev.yaml'),
     ['commerce.profile.dev.yaml'], []],
    ['a linked older profile directory', SECOND_GEN, (outside: string) => {
       sharedFolder(outside);
       fs.symlinkSync(outside, local('commerce.profiles'));
     },
     notInCatalog('profile directory', 'commerce.profiles'), ['commerce.profiles'],
     ['outside/qa.yaml', 'outside/entities/Old.overview.md']],
    ['an older profile directory that links into the entry group', SECOND_GEN,
     () => {
       sharedFolder(local('nested/deep'));
       fs.symlinkSync('nested/deep', local('commerce.profiles'));
     },
     notInCatalog('profile directory', 'commerce.profiles'),
     ['commerce.profiles'],
     [shown('nested/deep/qa.yaml'),
      shown('nested/deep/entities/Old.overview.md')]],
    ['a stale model\'s linked older profile directory', SECOND_GEN,
     (outside: string) => {
       sales('sales.yaml');
       sharedFolder(outside);
       fs.symlinkSync(outside, local('sales.profiles'));
     },
     stale("'sales'", "'sales.yaml' and 'sales.profiles'"),
     ['sales.yaml', 'sales.profiles'],
     ['outside/qa.yaml', 'outside/entities/Old.overview.md']],
    ['a linked older profile directory a stale model\'s deletion empties',
     SECOND_GEN, () => {
       sales('a_sales.yaml');
       write(local('a_sales.profiles/qa.yaml'));
       fs.symlinkSync('a_sales.profiles', local('commerce.profiles'));
     },
     stale("'sales' in 'a_sales.yaml'", "'a_sales.yaml', " +
           "'a_sales.profiles/qa.yaml' and 'commerce.profiles'"),
     ['a_sales.yaml', 'a_sales.profiles/qa.yaml', 'commerce.profiles'], []],
    ['a stale overview sidecar a link puts outside the entry group',
     SECOND_GEN, (outside: string) => {
       write(path.join(outside, 'entities', 'Old.overview.md'), 'Old.\n');
       fs.symlinkSync(outside, local('commerce'));
     },
     `Warning: pull keeps local overview sidecar ${
         shown('commerce/entities/Old.overview.md')}, which is not in the ` +
         'catalog, because a link puts it outside the entry group directory.',
     [], ['outside/entities/Old.overview.md']],
    ['a stale overview sidecar a link inside the entry group also leads to',
     SECOND_GEN, () => {
       write(local('a_old/entities/Old.overview.md'), 'Old.\n');
       fs.symlinkSync('a_old', local('z_link'));
     },
     notInCatalog('overview sidecar', 'a_old/entities/Old.overview.md'),
     ['a_old/entities/Old.overview.md'], []],
    ['a written sidecar a link inside the entry group also leads to',
     SECOND_GEN, () => {
       write(local('commerce/entities/Customer.overview.md'), 'Old.\n');
       fs.symlinkSync('commerce', local('alias'));
       return new Map([['commerce/entities/Customer', {content: 'New.\n'}]]);
     },
     `  updated ${shown('commerce/entities/Customer.overview.md')}`, [],
     [shown('commerce/entities/Customer.overview.md')]],
    ['a directory at a profile file\'s name', SECOND_GEN,
     () => fs.mkdirSync(local('commerce.profile.dev.yaml')),
     `Warning: push refuses ${shown('commerce.profile.dev.yaml')} as pull ` +
         "leaves it: Profile file 'commerce.profile.dev.yaml' is not a file.",
     [], [shown('commerce.profile.dev.yaml')]],
    ['a stale model\'s profile files with no valid profile name', SECOND_GEN,
     () => {
       sales('sales.yaml');
       write(local('sales.profile.1x.yaml'));
       fs.symlinkSync('missing.yaml', local('sales.profile.yaml'));
     },
     stale("'sales'", "'sales.yaml', 'sales.profile.1x.yaml' and " +
           "'sales.profile.yaml'"),
     ['sales.yaml', 'sales.profile.1x.yaml', 'sales.profile.yaml'], []],
    // With '_' for the backslash, its name is the catalog model's file.
    ['a stale model file whose name holds a backslash',
     {...SECOND_GEN, name: 'a_b'}, () => sales('a\\b.yaml'),
     stale("'sales' in 'a\\b.yaml'", "'a\\b.yaml'", 'a_b'), ['a\\b.yaml'], []],
    ['a directory at a stale model\'s profile file name', SECOND_GEN, () => {
       sales('sales.yaml');
       fs.mkdirSync(local('sales.profile.x.yaml'));
     },
     stale("'sales'", "'sales.yaml'"), ['sales.yaml'],
     [shown('sales.profile.x.yaml')]],
  ] as Array<[string, SemanticModel,
              (outside: string) => Map<string, OverviewSidecar>|void, string,
              string[], string[]]>)(
      '--force-remove deletes the files the layout lists as they are on ' +
          'disk: %s',
      async (_, model, setup, message, removed, kept) => {
        fs.writeFileSync(path.join(dir, 'catalog.yaml'),
                         'scope: semantic-model.test-project.us.commerce_eg\n');
        fs.mkdirSync(entryGroupDir(), {recursive: true});
        const outside = path.join(dir, 'outside');
        pulled(model, setup(outside) || undefined);
        const logSpy = console.log as Mock<any>;
        const warnSpy = console.warn as Mock<any>;

        expect(await pull()).toBe(message.startsWith('Error') ? 1 : 0);
        expect([logSpy, warnSpy, console.error].map(messages).join('\n'))
            .toContain(message);
        // The dry run and the real run remove the same files, each once, and
        // warn alike.
        const run = async (dryRun: boolean) => {
          logSpy.mockClear();
          warnSpy.mockClear();
          expect(await pull({dryRun, forceRemove: true})).toBe(0);
          const verb = dryRun ? 'would remove' : 'removed';
          expect(messages(logSpy).split('\n').filter(
                     l => l.startsWith(`  ${verb} `)))
              .toEqual(removed.map(f => `  ${verb} ${shown(f)}`));
          return messages(warnSpy);
        };
        const warnings = await run(true);
        expect(await run(false)).toBe(warnings);
        for (const file of removed) {
          // No warning names a path below a file pull removes.
          expect(warnings).not.toContain(`${shown(file)}/`);
          expect(fs.lstatSync(local(file), {throwIfNoEntry: false}))
              .toBeUndefined();
        }
        for (const p of kept) expect(fs.existsSync(path.join(dir, p))).toBe(true);
      });

  // Pull writes nothing that a link puts outside the entry group directory.
  // It keeps such a file as it is and warns, naming it, and a dry run gives
  // the same warning. [label, the link in the entry group, the file pull
  // writes through it]
  test.each([
    ['the model file', 'commerce.yaml', 'commerce.yaml'],
    ['a profile file', 'commerce.profile.prod.yaml',
     'commerce.profile.prod.yaml'],
    ['a sidecar in a linked folder', 'commerce',
     'commerce/entities/Customer.overview.md'],
  ])('writes nothing a link puts outside the entry group: %s',
     async (_, link, file) => {
       fs.writeFileSync(path.join(dir, 'catalog.yaml'),
                        'scope: semantic-model.test-project.us.commerce_eg\n');
       fs.mkdirSync(entryGroupDir(), {recursive: true});
       const outside = path.join(dir, 'outside');
       const target = path.join(outside, path.relative(link, file) || file);
       write(target, 'Old.\n');
       fs.symlinkSync(link === file ? target : outside, local(link));
       pulled(SECOND_GEN,
              new Map([['commerce/entities/Customer', {content: 'New.\n'}]]));
       for (const dryRun of [true, false]) {
         (console.warn as Mock<any>).mockClear();
         expect(await pull({dryRun})).toBe(0);
         expect(messages(console.warn)).toContain(
             `Warning: pull does not write ${shown(file)}, because a link ` +
             'puts it outside the entry group directory.');
         expect(fs.readFileSync(target, 'utf8')).toBe('Old.\n');
       }
     });

  test('the summary counts new, updated and unchanged files apart, and an ' +
           'unchanged file is not rewritten',
       async () => {
         const model: SemanticModel = {
           ...SECOND_GEN,
           profiles: ['dev', 'prod', 'qa'].map(
               name => ({...SECOND_GEN.profiles![0], name})),
         };
         const files = serializedFiles(model);
         writeRoundTripWorkspace();
         fs.rmSync(local('commerce.profile.prod.yaml'));
         fs.writeFileSync(local('commerce.yaml'), 'an older model file\n');
         fs.writeFileSync(local('commerce.profile.dev.yaml'),
                          files['commerce.profile.dev.yaml']);
         const logSpy = console.log as Mock<any>;
         pulled(model);
         const written = spyOn(fs, 'writeFileSync');

         expect(await pull()).toBe(0);
         const out = messages(logSpy);
         for (const [state, name] of [
                ['updated', 'commerce.yaml'],
                ['unchanged', 'commerce.profile.dev.yaml'],
                ['created', 'commerce.profile.prod.yaml'],
                ['created', 'commerce.profile.qa.yaml'],
              ]) {
           expect(out).toContain(`  ${state} ${shown(name)}`);
         }
         expect(out).toContain(
             'Wrote 2 new and 1 updated file(s); 1 unchanged.');
         expect(written.mock.calls.map(c => String(c[0]))).not.toContain(
             shown('commerce.profile.dev.yaml'));
       });

  // The model name comes from the catalog's model entry, which another
  // writer may have named so.
  test('a model name holding a path separator gets a flat model file',
       async () => {
         fs.writeFileSync(
             path.join(dir, 'catalog.yaml'),
             'scope: semantic-model.test-project.us.commerce_eg\n');
         fs.mkdirSync(entryGroupDir(), {recursive: true});
         const model = {...SECOND_GEN, name: 'sub/retail'};
         pulled(model);

         expect(await pull()).toBe(0);
         expect(fs.readdirSync(entryGroupDir())).toEqual(['sub_retail.yaml']);
         expect(fs.readFileSync(local('sub_retail.yaml'), 'utf8'))
             .toBe(serializedFiles(model)['sub/retail.yaml']);
         // Its profile file has no flat name to go to.
         expect(messages(console.warn))
             .toContain(`skipped 'sub/retail.profile.prod.yaml' from the catalog`);
       });

  test('a model whose catalog name is an absolute path writes nothing',
       async () => {
         fs.writeFileSync(
             path.join(dir, 'catalog.yaml'),
             'scope: semantic-model.test-project.us.commerce_eg\n');
         fs.mkdirSync(entryGroupDir(), {recursive: true});
         const abs = path.join(dir, 'abs', 'retail');
         pulled({...SECOND_GEN, name: abs});

         expect(await pull()).toBe(0);
         for (const name of [`${abs}.yaml`, `${abs}.profile.prod.yaml`]) {
           expect(messages(console.warn))
               .toContain(`skipped '${name}' from the catalog`);
         }
         expect(fs.readdirSync(entryGroupDir())).toEqual([]);
         expect(fs.existsSync(path.dirname(abs))).toBe(false);
       });

  // The model name comes from the catalog's model entry, which another
  // writer may have named so.
  test('a model name with a `..` segment reaches no profile file outside ' +
           'the entry group',
       async () => {
         fs.writeFileSync(
             path.join(dir, 'catalog.yaml'),
             'scope: semantic-model.test-project.us.commerce_eg\n');
         fs.mkdirSync(entryGroupDir(), {recursive: true});
         const outside =
             path.join(dir, 'catalog', 'EntryGroups', 'other', 'retail.profiles');
         fs.mkdirSync(outside, {recursive: true});
         fs.writeFileSync(path.join(outside, 'prod.yaml'), 'name: prod\n');
         pulled({...SECOND_GEN, name: '../other/retail'});

         expect(await pull({forceRemove: true})).toBe(0);
         expect(fs.existsSync(path.join(outside, 'prod.yaml'))).toBe(true);
       });

  test('a pull of an entry group only an older kcmd pushed exits 0, writes ' +
           'no model, and names what it left out',
       async () => {
         const {project, location, entryGroup} = FIRST_GEN_OPTS;
         fs.writeFileSync(
             'catalog.yaml',
             `scope: semantic-model.${project}.${location}.${entryGroup}\n`);
         const {entries} = fakeCatalog();
         for (const e of firstGenEntries()) entries.set(e.name, e);
         // Pull reads no entry link.
         const links = spyOn(CatalogClient.prototype, 'lookupEntryLinks');
         const logSpy = console.log as Mock<any>;
         const warnSpy = console.warn as Mock<any>;

         expect(await pull()).toBe(0);
         expect(messages(warnSpy)).toBe(
             `Warning: model 'shop' in entry group '${entryGroup}' was pushed ` +
             `by an older kcmd (first-generation aspects: semantic-model, ` +
             `semantic-entity, semantic-metric). Pull wrote nothing for it; ` +
             `push it again with the current kcmd`);
         expect(messages(logSpy)).toContain('Wrote no model files.');
         expect(links).not.toHaveBeenCalled();
         expect(fs.existsSync(path.join('catalog', 'EntryGroups', entryGroup)))
             .toBe(false);
       });

  test('a pull that leaves out a model an older kcmd pushed deletes no ' +
           'local file, even under --force-remove',
       async () => {
         writeRoundTripWorkspace();
         const shop = new Map([
           ['shop.yaml', FIRST_GEN_SHOP_03],
           ['shop.overview.md', 'The shop.\n'],
           ['shop/entities/orders.overview.md', 'An order.\n'],
         ]);
         for (const [name, text] of shop) {
           fs.mkdirSync(path.dirname(local(name)), {recursive: true});
           fs.writeFileSync(local(name), text);
         }
         const commerce = fs.readFileSync(local('commerce.yaml'), 'utf8');
         const warnSpy = console.warn as Mock<any>;
         // What pullKnowledgeCatalog returns for a group
         // holding only the captured first-generation model: no model, and
         // the one it left out with its warning.
         const warning = 'model \'shop\' in entry group \'commerce_eg\' was ' +
             'pushed by an older kcmd (first-generation aspects: ' +
             'semantic-model, semantic-entity, semantic-metric). Pull wrote ' +
             'nothing for it; push it again with the current kcmd';
         spyOn(pullKc, 'pullKnowledgeCatalog').mockResolvedValue({
           models: [],
           warnings: [warning],
           firstGeneration: [{
             name: 'shop',
             entries: firstGenEntries().filter(e => [
               'semantic-model', 'semantic-entity', 'semantic-metric'
             ].some(t => e.entryType.endsWith(`/entryTypes/${t}`))),
           }],
         });

         for (const forceRemove of [false, true]) {
           expect(await pull({forceRemove})).toBe(0);
           for (const [name, text] of shop) {
             expect(fs.readFileSync(local(name), 'utf8')).toBe(text);
           }
           expect(fs.readFileSync(local('commerce.yaml'), 'utf8'))
               .toBe(commerce);
         }
         expect(console.error).not.toHaveBeenCalled();
         expect(messages(warnSpy))
             .toBe(`Warning: ${warning}\nWarning: ${warning}`);
       });
});


// An older kcmd stored a copy of each model and profile file under the
// model's `.files.` entry id prefix, which push still owns, so the next push
// deletes the copies. It also deletes the first-generation entries, whose
// dotted ids the second-generation types do not use. The catalog holds what
// that kcmd pushed, as captured.
describe('a push over an entry group an older kcmd pushed', () => {
  const GROUP = `projects/${FIRST_GEN_OPTS.project}/locations/` +
      `${FIRST_GEN_OPTS.location}/entryGroups/${FIRST_GEN_OPTS.entryGroup}`;
  const deleted = ['shop.files.shop.yaml', 'shop.entities.orders',
                   'shop.entities.customers', 'shop.metrics.revenue'];
  test(`exits 0 and deletes ${deleted.join(', ')}`, async () => {
    const {project, location, entryGroup} = FIRST_GEN_OPTS;
    fs.writeFileSync(
        'catalog.yaml',
        `scope: semantic-model.${project}.${location}.${entryGroup}\n`);
    const eg = path.join('catalog', 'EntryGroups', entryGroup);
    fs.mkdirSync(eg, {recursive: true});
    fs.writeFileSync(path.join(eg, 'shop.yaml'), FIRST_GEN_SHOP_03);
    const {entries} = fakeCatalog();
    for (const e of firstGenEntries()) entries.set(e.name, e);
    for (const id of deleted) {
      expect(entries.has(`${GROUP}/entries/${id}`)).toBe(true);
    }

    expect(await push({})).toBe(0);
    expect(messages(console.error)).toBe('');
    for (const id of deleted) {
      expect(entries.has(`${GROUP}/entries/${id}`)).toBe(false);
    }
    expect([...entries.values()].filter(
               e => e.entryType.endsWith('/semantic-model-file')))
        .toEqual([]);
  });
});


// Dataplex deletes the old model entry's children with it, so a rename that
// stops after that delete leaves no model at all.
describe('a --force-remove rename that stopped after deleting the old model', () => {
  test('leaves a catalog pull writes nothing from', async () => {
    fs.writeFileSync(
        path.join(dir, 'catalog.yaml'),
        'scope: semantic-model.test-project.us.commerce_eg\n');
    fs.mkdirSync(entryGroupDir(), {recursive: true});
    const shop = path.join(entryGroupDir(), 'shop.yaml');
    fs.writeFileSync(
        shop, ROUND_TRIP_MODEL.replace('name: commerce', 'name: shop'));
    const {entries, del, stop} = fakeCatalog();
    expect(await push({deployment: false})).toBe(0);

    fs.rmSync(shop);
    fs.writeFileSync(
        path.join(entryGroupDir(), 'commerce.yaml'), ROUND_TRIP_MODEL);
    // Stop on the first write of the new model so the rename fails right after
    // deleting the old model entry (whose children Dataplex cascade-deletes).
    stop.fails = (name) => name.endsWith('/entries/commerce');
    expect(await push({deployment: false, forceRemove: true})).toBe(1);
    expect(del.mock.calls.map(c => c[3])).toEqual(['shop']);
    expect(entries.size).toBe(0);

    const before = localFiles();
    const logSpy = console.log as Mock<any>;
    expect(await pull()).toBe(0);
    expect(await pull({forceRemove: true})).toBe(0);
    expect(localFiles()).toEqual(before);
    expect(messages(logSpy).split('No semantic models found').length)
        .toBe(3);
  });

  test('waits for async child cascade on --force-remove rename before pull',
       async () => {
         fs.writeFileSync(
             path.join(dir, 'catalog.yaml'),
             'scope: semantic-model.test-project.us.commerce_eg\n');
         fs.mkdirSync(entryGroupDir(), {recursive: true});
         const shop = path.join(entryGroupDir(), 'shop.yaml');
         fs.writeFileSync(
             shop, ROUND_TRIP_MODEL.replace('name: commerce', 'name: shop'));
         const {entries} = fakeCatalog();
         expect(await push({deployment: false})).toBe(0);

         fs.rmSync(shop);
         fs.writeFileSync(
             path.join(entryGroupDir(), 'commerce.yaml'), ROUND_TRIP_MODEL);
         // Simulate Dataplex's async cascade: deleting the anchor removes only
         // the anchor synchronously, while its children stay live until the
         // second post-delete listing.
         let anchorDeleted = false;
         let pollsAfterDelete = 0;
         const delSpy = spyOn(CatalogClient.prototype, 'deleteEntry')
                            .mockImplementation(async (...args: any[]) => {
                              for (const name of entries.keys()) {
                                if (name.endsWith(`/entries/${args[3]}`)) {
                                  entries.delete(name);
                                }
                              }
                              if (args[3] === 'shop') anchorDeleted = true;
                              return {status: 200};
                            });
         spyOn(CatalogClient.prototype, 'listEntries')
             .mockImplementation(async function*() {
               if (anchorDeleted && ++pollsAfterDelete >= 2) {
                 for (const [name, e] of entries) {
                   if (e.parentEntry?.endsWith('/entries/shop')) {
                     entries.delete(name);
                   }
                 }
               }
               for (const e of entries.values()) {
                 yield {
                   name: e.name,
                   entryType: e.entryType,
                   parentEntry: e.parentEntry,
                 };
               }
             } as any);

         const origApply = kc.applyKnowledgeCatalog;
         spyOn(kc, 'applyKnowledgeCatalog').mockImplementation(
             (prepared, ctx, opts) =>
                 origApply(prepared, ctx, {...opts, propagationRetryMs: 0}));

         expect(await push({deployment: false, forceRemove: true})).toBe(0);
         expect(delSpy.mock.calls.map(c => c[3])).toEqual(['shop']);
         expect(pollsAfterDelete).toBeGreaterThanOrEqual(2);
         expect([...entries.keys()].filter(n => n.includes('/entries/shop')))
             .toEqual([]);

         const before = localFiles();
         expect(await pull()).toBe(0);
         expect(localFiles()).toEqual(before);
       });
});


describe('the push-state label on the model entry', () => {
  const ANCHOR = 'projects/test-project/locations/us/entryGroups/commerce_eg/' +
      'entries/commerce';
  // A push with nothing to write writes no label, so a test of the label's
  // writes changes the model entry first.
  const editModelDescription = () => {
    const file = path.join(entryGroupDir(), 'commerce.yaml');
    fs.writeFileSync(
        file,
        fs.readFileSync(file, 'utf8')
            .replace('Orders and customers', 'Orders and buyers'));
  };
  test('pull refuses after a push that stopped at any write, until a push ' +
           'finishes',
       async () => {
         writeRoundTripWorkspace();
         const {entries, stop} = fakeCatalog();
         expect(await push({deployment: false})).toBe(0);
         // Rename the entity in the model file and the profile file.
         for (const [f, text] of Object.entries(localFiles())) {
           fs.writeFileSync(f, text.replaceAll('Customer', 'Client'));
         }
         const authored = localFiles();

         // Each push stops one write later than the one before, until one
         // finishes. Each pull in between writes and deletes nothing.
         let code = 1;
         let refused = '';
         for (let n = 1; n < 50; n++) {
           stop.after = n;
           code = await push({deployment: false});
           if (!code) break;
           refused = await pull({forceRemove: true})
                         .then(() => '', (e: Error) => e.message);
           expect(refused)
               .toStartWith('the last push of model \'commerce\' did not ' +
                            'finish: ');
           expect(localFiles()).toEqual(authored);
         }
         expect(code).toBe(0);
         // The push before the one that finished wrote every entry and
         // stopped before its last write, so only the label tells.
         expect(refused).toContain(
             'its model entry\'s kcmd-push-state label still says writing, ' +
             'so pull writes nothing. Push again, then pull.');

         // --validate-only, which --dry-run runs too, writes nothing, so it
         // leaves the label as it is.
         stop.after = 0;
         expect(await push({deployment: false, validateOnly: true})).toBe(0);
         stop.after = Infinity;
         expect(await pull()).toBe(0);
         expect(Object.values(localFiles()).join()).not.toContain('Customer');
         expect([...entries.keys()].join()).not.toContain('Customer');
       });

  test('a push keeps the label and the source update time another writer ' +
           'sets on the model entry while it runs',
       async () => {
         writeRoundTripWorkspace();
         const {entries} = fakeCatalog();
         expect(await push({deployment: false})).toBe(0);
         editModelDescription();
         // Another writer changes the model entry right after the push
         // writes it. Like Dataplex, the fake then refuses an entrySource
         // update that leaves the update time out or moves it back.
         const updateTime = '2026-11-04T08:00:00Z';
         const update =
             CatalogClient.prototype.updateEntry as unknown as Mock<any>;
         const write = update.getMockImplementation()!;
         update.mockImplementation(async (entry: Entry, mask: string[]) => {
           const held = entries.get(entry.name)!.entrySource?.updateTime;
           const sent = entry.entrySource?.updateTime;
           if (held && (!sent || sent < held)) {
             return {status: 400, message: 'update_time is required'};
           }
           const res = await write(entry, mask);
           if (entry.name === ANCHOR && mask.includes('aspects')) {
             const source = entries.get(ANCHOR)!.entrySource!;
             source.updateTime = updateTime;
             source.labels = {...source.labels, steward: 'data-team'};
           }
           return res;
         });
         expect(await push({deployment: false})).toBe(0);
         expect(entries.get(ANCHOR)!.entrySource).toMatchObject({
           updateTime,
           labels: {'steward': 'data-team', 'kcmd-push-state': 'finished'},
         });
       });

  // The push reads the model entry before it labels it finished. The read can
  // answer an error, or throw when the request fails.
  for (const [how, read, reason] of [
    ['answers an error',
     async () => ({status: 503, message: 'Service unavailable.'}),
     'Service unavailable'],
    ['throws', async () => {
      throw new Error('fetch failed');
    }, 'fetch failed'],
  ] as const) {
    test(`a push whose read of the model entry ${how} before it labels it ` +
             'finished says to push again before you pull, and that works',
         async () => {
           writeRoundTripWorkspace();
           fakeCatalog();
           expect(await push({deployment: false})).toBe(0);
           editModelDescription();
           (CatalogClient.prototype.getEntry as unknown as Mock<any>)
               .mockImplementationOnce(read);
           expect(await push({deployment: false})).toBe(1);
           expect(messages(console.error))
               .toBe(
                   'Error pushing semantic model to Knowledge Catalog: Model ' +
                   '\'commerce\': setting the kcmd-push-state label of entry ' +
                   `'commerce' to finished failed: ${reason}. Push again ` +
                   'before you pull.');
           expect(await push({deployment: false})).toBe(0);
           expect(await pull()).toBe(0);
         });
  }
});


// Makes the fake catalog answer an update the way Dataplex does. The update
// writes each aspect `aspectKeys` names that the body carries. A key that ends
// in `@*` names the type's aspects at every field path. With
// `deleteMissingAspects` the update removes each named aspect the body leaves
// out, and the response lists that aspect under its key with an empty value,
// spelling the type's project as a number.
function patchLikeDataplex(entries: Map<string, Entry>): void {
  (CatalogClient.prototype.updateEntry as any).mockRestore();
  spyOn(CatalogClient.prototype as any, '_patch')
      .mockImplementation(async (...args: any[]) => {
        const [name, body, params] = args as [string, Entry, any];
        const stored = entries.get(name);
        if (!stored) return {status: 404, message: 'not found'};
        const aspects = {...stored.aspects};
        const answered: Record<string, any> = {};
        for (const listed of params.aspectKeys ?? []) {
          const keys = listed.endsWith('@*') ?
              [...Object.keys(aspects), ...Object.keys(body.aspects ?? {})]
                  .filter(k => k.startsWith(listed.slice(0, -1))) :
              [listed];
          for (const key of new Set(keys)) {
            if (body.aspects?.[key]) {
              aspects[key] = structuredClone(body.aspects[key]);
              answered[key] = {...body.aspects[key], createTime: 'now'};
            } else if (params.deleteMissingAspects && aspects[key]) {
              delete aspects[key];
              answered[key.replace(/^dataplex-types\./, '655216118709.')] = {};
            }
          }
        }
        entries.set(name, {...structuredClone(body), aspects});
        return {
          status: 200,
          result: {name, entryType: body.entryType, aspects: answered},
        };
      });
}

describe('a push whose update removes an aspect', () => {
  const WITH_INSTRUCTIONS = `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Customer
    primary_key: [key]
    ai_context:
      instructions: Join orders on the customer key.
    fields:
      - { name: key, label: Customer ID }
  - name: Order
    primary_key: [id]
    fields:
      - { name: id }
metrics:
  - name: customers
    description: Customers
    entity: Customer
    expression: ${ansiExpr('COUNT(Customer.key)')}
`;
  // The instructions and the Order entity are gone, and the metric has a new
  // description.
  const WITHOUT_INSTRUCTIONS = `version: "0.3.0.dev0/google"
name: commerce
entities:
  - name: Customer
    primary_key: [key]
    fields:
      - { name: key, label: Customer ID }
metrics:
  - name: customers
    description: Customer count
    entity: Customer
    expression: ${ansiExpr('COUNT(Customer.key)')}
`;
  const named = (id: string) =>
      `projects/test-project/locations/us/entryGroups/commerce_eg/entries/${id}`;

  test('exits 0, removes the aspect, sql-expressions and a field\'s ' +
           'guidelines, and finishes the writes and deletions after the update',
       async () => {
         writeWorkspace();
         const modelPath = path.join(entryGroupDir(), 'commerce.yaml');
         fs.writeFileSync(modelPath, WITH_INSTRUCTIONS);
         const {entries} = fakeCatalog();
         patchLikeDataplex(entries);
         expect(await push({})).toBe(0);
         const customer = () =>
             entries.get(named('commerce/entities/Customer'))!.aspects!;
         expect(Object.keys(customer()))
             .toContain('dataplex-types.global.guidelines');
         // Another writer adds two aspects that push owns.
         customer()['dataplex-types.global.sql-expressions'] = {
           aspectType:
               'projects/dataplex-types/locations/global/aspectTypes/' +
               'sql-expressions',
           data: {},
         };
         customer()['dataplex-types.global.guidelines@Schema.key'] = {
           aspectType:
               'projects/dataplex-types/locations/global/aspectTypes/guidelines',
           path: 'Schema.key',
           data: {instructions: 'The key.', userManaged: true},
         };

         fs.writeFileSync(modelPath, WITHOUT_INSTRUCTIONS);
         // This workspace has not pulled the other writer's change, so with
         // its sync record push would refuse to overwrite it (see
         // semantic_sync_state.test.ts). The case is what push writes over
         // it, as from a workspace with no record.
         fs.rmSync(path.join(dir, '.kcmd'), {recursive: true, force: true});
         const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
         const code = await push({});

         expect(messages(errorSpy)).toBe('');
         expect(code).toBe(0);
         expect(Object.keys(customer()).sort()).toEqual([
           'dataplex-types.global.schema',
           'dataplex-types.global.semantic-entity',
         ]);
         // The metric is written after the entities, and an orphaned entry is
         // deleted last.
         expect(entries.get(named('commerce/metrics/customers'))!.entrySource
                    ?.description)
             .toBe('Customer count');
         expect(entries.has(named('commerce/entities/Order'))).toBe(false);
       });
});


// Push applies a profile, loads its models and checks them. It prints each
// warning after `Warning:`, the summary of what pruning leaves unavailable after
// `Note:` and each error after `Error:`.
describe('push applies, loads and checks a profile', () => {
  const BQ = 'bigquery.googleapis.com/projects/acme/datasets/sales';
  const prints = (spy: any) => spy.mock.calls.map((c: any[]) => c.join(' '));

  // Writes the scope and its model file, and returns the entry group's
  // directory.
  function writeModel(text: string): string {
    fs.writeFileSync(
        path.join(dir, 'catalog.yaml'),
        'scope: semantic-model.test-project.us.commerce_eg\n');
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.mkdirSync(eg, {recursive: true});
    fs.writeFileSync(path.join(eg, 'commerce.yaml'), text);
    return eg;
  }

  // Mocks the Knowledge Catalog preflight of a --validate-only push, which
  // gives its result, and returns the mock.
  function mockKc() {
    return spyOn(kc, 'preflightKnowledgeCatalog').mockResolvedValue({
      result: {
        success: true,
        warnings: [],
        created: 0,
        updated: 0,
        unchangedEntries: 0,
        deleted: 0,
        linked: 0,
        unchangedLinks: 0,
        unlinked: 0,
        plan: [],
      },
    });
  }

  // A model whose field 'customer.ltv' has no expression, with a BigQuery
  // deployment for each name in `deployments`.
  const ltvUnbound = (deployments: string[]) =>
      `version: "0.3.0.dev0/google"
name: commerce
deployments:
${deployments.map(d => `  - { name: ${d}, target: "${BQ}/propertyGraphs/${d}" }`).join('\n')}
entities:
  - name: customer
    source: ${BQ}/tables/customer
    primary_key: [c_id]
    fields:
      - { name: c_id, expression: ${ansiExpr('c_id')} }
      - { name: ltv }
`;

  test('a pruned push that fails a source check still notes the field its profile excludes', async () => {
    const eg = writeModel(ltvUnbound(['g']).replace(
        'propertyGraphs/g" }', 'propertyGraphs/g", profile: prod }'));
    fs.writeFileSync(path.join(eg, 'commerce.profile.prod.yaml'), `name: prod
entities:
  - name: customer
    source: ${BQ}/tables/customer
    primary_key: [c_id]
    fields: [{ name: c_id, expression: ${ansiExpr('c_id')} }]
    fields_exclude: [ltv]
`);
    spyOn(validateMod, 'validateBigQueryDataSources')
        .mockResolvedValue(['the table is gone']);
    const bqSpy = spyOn(bqLeg, 'deployBigQuery').mockResolvedValue(
        {success: true, deployed: 0, ddl: [], warnings: []} as any);
    expect(await push({validateOnly: true})).toBe(1);
    expect(prints(console.error)).toEqual(['Error: the table is gone']);
    expect(prints(console.warn)).toEqual([
      "Note: model 'commerce' (commerce, deployment 'g') excludes field " +
          "'customer.ltv'.",
    ]);
    expect(bqSpy).toHaveBeenCalledTimes(1);
  });

  // Push checks every aspect's size before any graph deploys.
  test('a graph push stops at an aspect too large before the graph deploys',
       async () => {
         const model = ltvUnbound(['staging']).replace(
             'propertyGraphs/staging" }', 'propertyGraphs/staging", profile: staging }');
         const eg = writeModel(model);
         fs.writeFileSync(path.join(eg, 'commerce.profile.staging.yaml'), `name: staging
entities:
  - name: customer
    source: ${BQ}/tables/customer_staging
    primary_key: [c_id]
    fields: [{ name: c_id, expression: ${ansiExpr('c_id')} }]
    fields_exclude: [ltv]
`);
         spyOn(validateMod, 'validateBigQueryDataSources')
             .mockResolvedValue([]);
         const bqSpy = spyOn(bqLeg, 'deployBigQuery').mockResolvedValue(
             {success: true, deployed: 0, ddl: [], warnings: []} as any);
         expect(await push({validateOnly: true})).toBe(0);
         writeModel(`${model}ai_context:\n  instructions: ${
             'x'.repeat(kc.MAX_ASPECT_DATA_BYTES)}\n`);
         expect(await push({})).toBe(1);
         expect(prints(console.error)).toEqual([
           'Error pushing semantic model to Knowledge Catalog: aspect ' +
               "'dataplex-types.global.guidelines' of entry 'commerce' is " +
               'too large to store in Knowledge Catalog: its data takes ' +
               '122918 bytes, and one aspect holds at most 122880.',
         ]);
         expect(prints(console.warn))
             .toEqual([
               "Note: model 'commerce' (commerce, deployment 'staging') " +
                   "excludes field 'customer.ltv'.",
             ]);
         // Each push generates the graph offline; neither deploys it.
         expect(bqSpy.mock.calls.map(c => c[2])).toEqual([
           {validateOnly: true}, {validateOnly: true},
         ]);
       });

  // Unlike a field with no expression, a field with a blank one stops the push
  // when its model file loads.
  test('a push stops at a blank field expression and names the field', async () => {
    writeModel(`version: "0.3.0.dev0/google"
name: commerce
deployments:
  - { name: g, target: "${BQ}/propertyGraphs/g" }
entities:
  - name: customer
    source: ${BQ}/tables/customer
    primary_key: [c_id]
    fields:
      - { name: c_id, expression: ${ansiExpr('c_id')} }
      - { name: ltv, expression: { sql: "" } }
`);
    const kcSpy = mockKc();
    expect(await push({validateOnly: true})).toBe(1);
    expect(prints(console.error).join('\n'))
        .toContain("field 'customer.ltv': 'sql' of 'expression' is blank");
    expect(prints(console.warn)).toEqual([]);
    expect(kcSpy).not.toHaveBeenCalled();
  });

  // BigQuery read `-- x AS notes,` as a comment, so the graph deployed without
  // the field and with no error.
  test('a push stops at a field whose expression is only a comment', async () => {
    writeModel(`version: "0.3.0.dev0/google"
name: commerce
deployments:
  - { name: g, target: "${BQ}/propertyGraphs/g" }
entities:
  - name: customer
    source: ${BQ}/tables/customer
    primary_key: [c_id]
    fields:
      - { name: c_id, expression: ${ansiExpr('c_id')} }
      - { name: notes, expression: { sql: "-- x" } }
      - { name: ltv, expression: ${ansiExpr('ltv')} }
`);
    const kcSpy = mockKc();
    expect(await push({validateOnly: true})).toBe(1);
    expect(prints(console.error).join('\n'))
        .toContain("field 'customer.notes': 'sql' of 'expression' is only a comment");
    expect(kcSpy).not.toHaveBeenCalled();
  });

  // Setting 'entity' on a metric with no SQL let the push pass, and the graph
  // dropped the metric.
  test('a push stops at a blank metric expression and does not ask for an entity', async () => {
    writeModel(`version: "0.3.0.dev0/google"
name: commerce
deployments:
  - { name: g, target: "${BQ}/propertyGraphs/g" }
entities:
  - name: customer
    source: ${BQ}/tables/customer
    primary_key: [c_id]
    fields:
      - { name: c_id, expression: ${ansiExpr('c_id')} }
      - { name: ltv, expression: ${ansiExpr('ltv')} }
metrics:
  - { name: total, expression: { sql: "  " } }
`);
    const kcSpy = mockKc();
    expect(await push({validateOnly: true})).toBe(1);
    const errors = prints(console.error).join('\n');
    expect(errors).toContain(
        "metric 'total': 'sql' of 'expression' is blank; write the metric's SQL");
    expect(errors).not.toContain("'entity'");
    expect(kcSpy).not.toHaveBeenCalled();
  });

  test('--transpile is refused before push reads anything', async () => {
    expect(await push({validateOnly: true, transpile: true})).toBe(1);
    expect(prints(console.error)).toEqual([
      "Error: '--transpile' is no longer supported on 'kcmd push'; use " +
      "'kcmd import <file> --input first-party --flavor <ossie|google> " +
      "--transpile' to translate SQL dialects when importing a model, in the " +
      'model and each profile whose tables are all in BigQuery or BigLake.',
    ]);
    expect(prints(console.warn)).toEqual([]);
  });

  test('a vendor-only metric for a BigQuery graph points at kcmd import --transpile', async () => {
    writeModel(`version: "0.3.0.dev0/google"
name: commerce
deployments:
  - { name: g, target: "${BQ}/propertyGraphs/g" }
entities:
  - name: purchase
    source: ${BQ}/tables/purchase
    primary_key: [p_id]
    fields:
      - { name: p_id, expression: ${ansiExpr('p_id')} }
      - { name: amount, expression: ${ansiExpr('amount')} }
metrics:
  - name: positive_spend
    expression:
      nonportable_dialects:
        - { dialect: SNOWFLAKE, expression: "SUM(IFF(purchase.amount > 0, purchase.amount, 0))" }
`);
    const kcSpy = spyOn(kc, 'preflightKnowledgeCatalog');
    expect(await push({validateOnly: true})).toBe(1);
    expect(prints(console.warn)).toEqual([
      "Warning: [commerce] metric 'positive_spend': no 'BIGQUERY' or " +
      "'ANSI_SQL' dialect, so a BIGQUERY table cannot run its 'SNOWFLAKE' " +
      "expression; give it one, or add one with 'kcmd import <file> " +
      "--input first-party --flavor google --transpile'",
    ]);
    expect(prints(console.error).join('\n')).toContain(
        "targets a BigQuery graph with only a 'SNOWFLAKE' expression; supply " +
        "a 'BIGQUERY' or 'ANSI_SQL' expression, or add one with 'kcmd " +
        "import <file> --input first-party --flavor google --transpile'.");
    expect(kcSpy).not.toHaveBeenCalled();
  });

  test('a pruned push warns about a metric whose SQL it cannot read', async () => {
    writeModel(`version: "0.3.0.dev0/google"
name: commerce
deployments:
  - { name: a, target: "${BQ}/propertyGraphs/a" }
  - { name: b, target: "${BQ}/propertyGraphs/b" }
entities:
  - name: customer
    source: ${BQ}/tables/customer
    primary_key: [c_id]
    fields:
      - { name: c_id, expression: ${ansiExpr('c_id')} }
metrics:
  - { name: broken, expression: ${ansiExpr('"SUM((customer.c_id"')} }
`);
    expect(await push({validateOnly: true})).toBe(0);
    expect(prints(console.warn))
        .toContain(
            "Warning: metric 'broken' in model 'commerce' (commerce): kcmd " +
            'could not read its SQL, so the fields it reads were not checked.');
  });

  test('a pruned push reports a SQL parser that cannot load', async () => {
    writeModel(`version: "0.3.0.dev0/google"
name: commerce
deployments:
  - { name: g, target: "${BQ}/propertyGraphs/g" }
entities:
  - name: customer
    source: ${BQ}/tables/customer
    primary_key: [c_id]
    fields:
      - { name: c_id, expression: ${ansiExpr('c_id')} }
`);
    spyOn(sqlParser, 'loadSqlEngine')
        .mockRejectedValue(new Error('engine missing'));
    expect(await push({validateOnly: true})).toBe(1);
    expect(prints(console.error)).toEqual(
        ['Error: the SQL parser could not be loaded: engine missing']);
  });

  // The yaml library expands at most 100 aliases. Push reports the load's
  // error for the text.
  test('a push reports a model file with more aliases than a load expands', async () => {
    writeModel(MODEL_YAML.replace(
        'entities:\n', `x: &a 1\nys:\n${'  - *a\n'.repeat(101)}entities:\n`));
    expect(await push({validateOnly: true})).toBe(1);
    expect(prints(console.error).join('\n')).toContain(
        'could not parse input: Excessive alias count');
  });

  // The model file binds no table, so a deployment names the profile.
  for (const [what, deployments] of [
    ['a push with no deployments', ''],
    ['a push whose deployment names it', `deployments:
  - { name: g, target: "${BQ}/propertyGraphs/g", profile: prod }
`],
  ]) {
    test(`each profile file is read once during ${what}`, async () => {
      const eg = writeModel(MODEL_YAML.replace(
          'name: commerce\n', `name: commerce\n${deployments}`));
      const profilePath = path.join(eg, 'commerce.profile.prod.yaml');
      fs.writeFileSync(profilePath, `name: prod
entities:
  - name: Customer
    source: ${BQ}/tables/customer
    primary_key: [key]
    fields:
      - { name: key, expression: ${ansiExpr('c_id')} }
`);
      mockKc();
      mockBigQuery();
      const readSpy = spyOn(fs, 'readFileSync');

      expect(await push({validateOnly: true})).toBe(0);

      const reads = readSpy.mock.calls.filter(
          c => path.resolve(String(c[0])) === profilePath);
      expect(reads).toHaveLength(1);
    });
  }
});

describe('a vanilla model\'s profiles in its GOOGLE block', () => {
  const BQ = 'bigquery.googleapis.com/projects/test-project/datasets';
  // A profile that binds Customer to `source`, with its own column expression.
  const binding = (name: string, source: string) => ({name, entities: [{
    name: 'Customer', source, primary_key: ['key'],
    fields: [{name: 'key', expression: {
      nonportable_dialects: [{dialect: 'ANSI_SQL', expression: 'cust_key'}],
    }}],
  }]});
  const prod = (source: string) => ({profiles: [binding('prod', source)]});
  const indent = (text: string, n: number) =>
      text.trimEnd().split('\n').map(l => `${' '.repeat(n)}${l}`).join('\n');
  function writeModel(block: Record<string, unknown>|string): void {
    fs.writeFileSync(
        path.join(dir, 'catalog.yaml'),
        'scope: semantic-model.test-project.us.commerce_eg\n');
    const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
    fs.mkdirSync(eg, {recursive: true});
    const dataYaml = typeof block === 'string' ?
        ` ${block}` :
        Object.keys(block).length === 0 ?
            ' {}' :
            `\n${indent(yaml.stringify(block), 6)}`;
    fs.writeFileSync(path.join(eg, 'commerce.yaml'), `version: "0.3.0.dev0"
name: commerce
nonportable_extensions:
  - vendor_name: GOOGLE
    data:${dataYaml}
datasets:
  - name: Customer
    source: ${BQ}/raw/tables/customer
    primary_key: [key]
    fields:
      - name: key
        expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: c_key}]}
`);
  }

  test('push applies one as it applies a profile file', async () => {
    writeModel({
      ...prod(`${BQ}/prod/tables/customer`),
      deployments: [{name: 'g', target: `${BQ}/d/propertyGraphs/g`, profile: 'prod'}],
    });
    const deploySpy = mockBigQuery();

    expect(await push({validateOnly: true})).toBe(0);
    const customer = deploySpy.mock.calls[0][0][0].model.entities[0];
    expect(customer.dataSource).toBe('test-project.prod.customer');
  });

  // A model with no deployments list checks every source too, the model
  // file's and each block profile's, before it writes anything.
  test('push checks every source before it writes, and --skip-source-check looks nothing up', async () => {
    const PROD = `${BQ}/prod/tables/customer`;
    const DEV = `${BQ}/dev/tables/customer`;
    writeModel({profiles: [binding('prod', PROD), binding('dev', DEV)]});
    const lookup = spyOn(CatalogClient.prototype, 'lookupEntry')
        .mockImplementation((async (_p: string, _l: string, name: string) =>
            name.endsWith(`/entries/${DEV}`) ? entryDenied(name) :
                                               {status: 200, result: {name}}) as any);
    spyOn(kc, 'preflightKnowledgeCatalog').mockResolvedValue(
        {prepared: {emitted: [], existing: [], warnings: [], plan: []}});
    const applySpy = spyOn(kc, 'applyKnowledgeCatalog').mockResolvedValue(
        {success: true, warnings: [], created: 0, updated: 0,
         unchangedEntries: 0, deleted: 0, linked: 0, unchangedLinks: 0,
         unlinked: 0, plan: []});
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});

    expect(await push({})).toBe(1);
    expect(messages(errorSpy)).toBe(
        `Error: dataset 'Customer' in profile 'dev': source '${DEV}' names no ` +
        `table Knowledge Catalog knows about. BigQuery has the table, but ` +
        `Knowledge Catalog has no entry for it that you may read. Fix the ` +
        `access or the source. --skip-source-check skips this lookup, but a ` +
        `deployment that reads the table still checks the table itself.`);
    expect(applySpy).not.toHaveBeenCalled();
    const entry = (source: string) =>
        `projects/test-project/locations/us/entryGroups/@bigquery/entries/${source}`;
    expect(lookup.mock.calls.map(c => c[2]).sort())
        .toEqual([`${BQ}/raw/tables/customer`, PROD, DEV].map(entry).sort());

    lookup.mockClear();
    expect(await push({skipSourceCheck: true})).toBe(0);
    expect(lookup).not.toHaveBeenCalled();
    expect(messages(logSpy))
        .toContain('Skipping the source check (--skip-source-check).');
    expect(applySpy).toHaveBeenCalledTimes(1);
  });

  // Reading a block profile checks each field binding for SQL, which needs the
  // SQL parser. Each command loads the parser before it reads a block profile.
  test('each command loads the SQL parser before it reads a block profile', async () => {
    writeModel(prod(`${BQ}/prod/tables/customer`));
    // As in a new process, the parser reads nothing until a command loads it.
    let loaded = false;
    const load = sqlParser.loadSqlEngine;
    const holdsNoSql = sqlParser.holdsNoSql;
    spyOn(sqlParser, 'loadSqlEngine').mockImplementation(async () => {
      const engine = await load();
      loaded = true;
      return engine;
    });
    spyOn(sqlParser, 'holdsNoSql').mockImplementation((text, dialect) => {
      if (!loaded) {
        throw new Error('the SQL parser is not loaded; call loadSqlEngine() first');
      }
      return holdsNoSql(text, dialect);
    });
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

    expect(await push({validateOnly: true})).toBe(0);
    loaded = false;
    expect(await skillsGenerate({out: 'skills'})).toBe(0);
    loaded = false;
    expect(await profiles({printStore: true})).toBe(1);
    expect(messages(errorSpy)).toBe(
        "Error: Model 'commerce' declares no deployment target in " +
        "'deployments', so there is no store to run against. In a GOOGLE " +
        "nonportable_extensions block on the model, declare a deployment in " +
        "'deployments' whose target names a database.");
  });

  test('kcmd profiles lists one, and reports what push rejects', async () => {
    writeModel(prod(`${BQ}/prod/tables/customer`));
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});

    expect(await profiles()).toBe(0);
    expect(messages(logSpy)).toContain(
        "  profile 'prod'\n" +
        '    target: (none; no deployment names this profile)\n' +
        '    sources:\n' +
        '      Customer -> bigquery.googleapis.com/projects/test-project/datasets/prod/tables/customer');

    // A source push rejects is reported under the profile, as for a file.
    writeModel(prod('not a source'));
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    expect(await profiles()).toBe(1);
    expect(messages(errorSpy)).toContain(
        "    push rejects:\n" +
        "      [commerce] profile 'prod': dataset 'Customer': source 'not a source'");
  });

  // Push and kcmd profiles print the same error the runtime returns, and exit
  // 1; kcmd profiles under every profile selection that reads the block
  // profiles.
  const unreadable = [
    ['has profiles that is not a list', () => writeModel({profiles: 'bad'}),
     "model 'commerce': 'profiles' in a GOOGLE nonportable_extensions block " +
         'must be a list.'],
    ['sets profiles in two GOOGLE blocks', () => {
       writeModel({profiles: [{name: 'prod'}]});
       const file = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg', 'commerce.yaml');
       fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(
           'datasets:\n',
           '  - vendor_name: GOOGLE\n' +
               '    data:\n      profiles: [{name: dev}]\ndatasets:\n'));
     },
     "model 'commerce': two GOOGLE nonportable_extensions blocks both set " +
         "'profiles'; set it in one block."],
  ] as const;
  for (const [what, write, problem] of unreadable) {
    test(`a model whose GOOGLE block ${what} stops push and kcmd profiles with exit 1`, async () => {
      write();
      const error =
          `Error: Model document '${shown('commerce.yaml')}': Semantic model ` +
          `load error: ${problem}`;
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = spyOn(console, 'log').mockImplementation(() => {});

      expect(await push({validateOnly: true})).toBe(1);
      expect(messages(errorSpy)).toBe(error);
      errorSpy.mockClear();
      for (const options of [{}, {profile: 'prod'}]) {
        expect(await profiles(options)).toBe(1);
        expect(messages(errorSpy)).toBe(error);
        expect(messages(logSpy)).toBe('');
        errorSpy.mockClear();
      }
      const opened = await createSemanticRuntimes({ctx: CTX, onWarning: () => {}});
      expect('error' in opened && `Error: ${opened.error}`).toBe(error);
    });
  }

  // The runtime reads the GOOGLE block before the load, so beside a
  // third-party block that fails the load it names the GOOGLE block. Push
  // loads the model file first, so it stops at the loader's error for the
  // third-party block.
  test('a GOOGLE block that does not load stops the runtime, and push stops at the load error', async () => {
    writeModel({profiles: 'bad'});
    const file = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg', 'commerce.yaml');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(
        'datasets:\n', '  - vendor_name: ACME\n    data: 123\ndatasets:\n'));
    const error = "Semantic model load error: model 'commerce': 'profiles' " +
        'in a GOOGLE nonportable_extensions block must be a list.';
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    const loadError = "model 'commerce': 'data' of entry 2 of " +
        "'nonportable_extensions' is 123; it takes a mapping";
    expect(await push({validateOnly: true})).toBe(1);
    expect(messages(errorSpy)).toBe(
        `Error: Model document '${shown('commerce.yaml')}': Semantic model ` +
        `load error: ${loadError}`);
    errorSpy.mockClear();

    expect(await profiles({printStore: true})).toBe(1);
    const named = `Error: Model document '${shown('commerce.yaml')}': ${error}`;
    expect(messages(errorSpy)).toBe(named);
    errorSpy.mockClear();
    expect(await skillsGenerate({out: 'skills'})).toBe(1);
    expect(messages(errorSpy)).toBe(named);
  });

  // The runtime reads every model's profiles before it applies one, as push
  // reads every model, so a later model's GOOGLE block is reported under a
  // named profile too, whichever model comes first.
  test("the runtime reads every model's GOOGLE block before it applies a profile", async () => {
    for (const bad of ['alpha', 'beta']) {
      writeModel({});
      const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
      const text = fs.readFileSync(path.join(eg, 'commerce.yaml'), 'utf8');
      fs.rmSync(path.join(eg, 'commerce.yaml'));
      for (const name of ['alpha', 'beta']) {
        fs.writeFileSync(path.join(eg, `${name}.yaml`), text
            .replace('name: commerce\n', `name: ${name}\n`)
            .replace('data: {}', name === bad ? 'data: {profiles: bad}' : 'data: {}'));
      }
      const error = `model '${bad}': 'profiles' in a GOOGLE nonportable_extensions ` +
          'block must be a list.';

      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      expect(await push({validateOnly: true})).toBe(1);
      expect(messages(errorSpy)).toContain(error);
      errorSpy.mockRestore();
      const opened = await createSemanticRuntimes(
          {ctx: CTX, profile: 'prod', onWarning: () => {}});
      expect('error' in opened && opened.error).toContain(error);
    }
  });

  const PROD_SOURCE = `${BQ}/prod/tables/customer`;
  const NO_TARGET = "binding profile 'prod' is a named profile, which names no " +
      'deployment target';

  // As a profile file is found beside a model file that does not load. The
  // load rejects each of these blocks for its shape.
  const rejected = [
    ['a third-party block the loader rejects', '  - vendor_name: ACME\n    data: 123\n'],
    ['a GOOGLE block whose data is a number', '  - vendor_name: GOOGLE\n    data: 123\n'],
    ['a GOOGLE block with a key other than data',
     '  - vendor_name: GOOGLE\n    data: {}\n    note: x\n'],
    ['a GOOGLE block whose data is a string',
     "  - vendor_name: GOOGLE\n    data: '{}'\n"],
  ];
  for (const [what, block] of rejected) {
    test(`${what} does not hide one`, async () => {
      writeModel(prod(PROD_SOURCE));
      const file = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg', 'commerce.yaml');
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(
          'datasets:\n', `${block}datasets:\n`));
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = spyOn(console, 'log').mockImplementation(() => {});
      const alone = "(under profile 'prod', the model file must load on its " +
          'own before the profile applies)';

      // The report gives a plain push's error under the profile.
      expect(await profiles({profile: 'prod'})).toBe(1);
      expect(messages(logSpy)).toContain("  profile 'prod'");
      expect(messages(errorSpy)).toStartWith(
          `push rejects:\n  Model document '${shown('commerce.yaml')}': ` +
          'Semantic model load error: ');
      errorSpy.mockClear();
      expect(await profiles({printStore: true, profile: 'prod'})).toBe(1);
      expect(messages(errorSpy)).toContain(alone);
    });
  }

  // A model file with a YAML error ahead of its GOOGLE block. The load
  // rejects it. Past a key set twice or an alias whose anchor is not set, the
  // profile is still read. Any other YAML error can move the block, so the
  // YAML error is reported.
  const yamlErrors = [
    ['sets a key twice', 'description: a\ndescription: b\n',
     'Map keys must be unique', true],
    ['has a YAML syntax error', 'description: [x\n', 'could not parse input', false],
    ['has an alias whose anchor is not set', 'description: *nope\n',
     'Unresolved alias', true],
    ['has an unquoted \'*\'', 'description: *\n',
     'write it in quotes, as in description: "*".', false],
  ] as const;
  for (const [what, extra, problem, listed] of yamlErrors) {
    const writeBroken = () => {
      writeModel(prod(PROD_SOURCE));
      const file = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg', 'commerce.yaml');
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(
          'nonportable_extensions:\n', `${extra}nonportable_extensions:\n`));
    };

    // As a profile file is found beside a model file the load rejects.
    test(`a model file that ${what} ${listed ? 'does not hide one' : 'reports the YAML error'}`, async () => {
      writeBroken();
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      const alone = "(under profile 'prod', the model file must load on its " +
          'own before the profile applies)';

      // Push loads the model file first, whatever profile it holds.
      expect(await push({validateOnly: true})).toBe(1);
      expect(messages(errorSpy)).toStartWith(
          `Error: Model document '${shown('commerce.yaml')}': Semantic model ` +
          'load error: could not parse input: ');
      expect(messages(errorSpy)).toContain(problem);
      errorSpy.mockClear();
      // The runtime finds the profile past a key set twice or an alias whose
      // anchor is not set.
      expect(await profiles({printStore: true, profile: 'prod'})).toBe(1);
      expect(messages(errorSpy)).toContain(problem);
      if (listed) expect(messages(errorSpy)).toContain(alone);
      else expect(messages(errorSpy)).not.toContain(alone);
    });

    // Past a key set twice or an alias whose anchor is not set, the layout reads
    // the model file's version as the block lookup reads the file, so it still
    // refuses a sibling profile file, and the profile is not listed twice.
    if (!listed) continue;
    test(`a sibling profile file beside a model file that ${what} is refused`, async () => {
      writeBroken();
      fs.writeFileSync(
          path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg', 'commerce.profile.prod.yaml'),
          `name: prod\nentities:\n  - name: Customer\n    source: ${PROD_SOURCE}\n`);
      const beside = "Profile file 'commerce.profile.prod.yaml' sits beside " +
          "'commerce.yaml', which is a 0.3.0.dev0 document";

      // The runtime refuses it under the profile. A plain push loads the
      // model file first, and so does the report.
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      expect(await profiles({printStore: true, profile: 'prod'})).toBe(1);
      expect(messages(errorSpy)).toStartWith(`Error: ${beside};`);
      errorSpy.mockClear();
      expect(await push({validateOnly: true})).toBe(1);
      expect(messages(errorSpy)).toContain(problem);
      expect(messages(errorSpy)).not.toContain(beside);
      errorSpy.mockClear();
      expect(await profiles()).toBe(1);
      expect(messages(errorSpy)).toContain(problem);
    });
  }

  // With a YAML error in the text, each GOOGLE block is read for its profiles
  // alone, so a key the block may not set does not hide one.
  test('a model file with a YAML error does not hide one beside a key the block may not set', async () => {
    writeModel({...prod(PROD_SOURCE), bogus: 1});
    const file = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg', 'commerce.yaml');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(
        'nonportable_extensions:\n',
        'description: a\ndescription: b\nnonportable_extensions:\n'));
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

    expect(await profiles({printStore: true, profile: 'prod'})).toBe(1);
    expect(messages(errorSpy)).toContain('Map keys must be unique');
    expect(messages(errorSpy)).toContain(
        "(under profile 'prod', the model file must load on its own before " +
        'the profile applies)');
  });

  // As a profile file is found beside a model file the load rejects, a key
  // other than profiles that the load rejects does not hide one.
  const otherKeys = [
    ['a deployment with no target beside it', () => writeModel(
         {...prod(PROD_SOURCE), deployments: [{name: 'main'}]}),
     "model 'commerce': deployment 'main': 'target' is missing; it takes a string"],
    ['a deployment with no target in a second block', () => {
       writeModel(prod(PROD_SOURCE));
       const file = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg', 'commerce.yaml');
       fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(
           'datasets:\n',
           '  - vendor_name: GOOGLE\n' +
               '    data:\n      deployments: [{name: main}]\ndatasets:\n'));
     },
     "model 'commerce': deployment 'main': 'target' is missing; it takes a string"],
    ['a key the block may not set beside it', () => writeModel(
         {...prod(PROD_SOURCE), bogus: 1}),
     "'bogus' is not a key a GOOGLE nonportable_extensions block takes"],
  ] as const;
  for (const [what, write, problem] of otherKeys) {
    test(`a GOOGLE block with ${what} does not hide one`, async () => {
      write();
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = spyOn(console, 'log').mockImplementation(() => {});
      const alone = "(under profile 'prod', the model file must load on its " +
          'own before the profile applies)';

      expect(await push({validateOnly: true})).toBe(1);
      expect(messages(errorSpy)).toContain(problem);
      errorSpy.mockClear();
      expect(await profiles({profile: 'prod'})).toBe(1);
      expect(messages(logSpy)).toContain("  profile 'prod'");
      // The report gives a plain push's error.
      expect(messages(errorSpy)).toContain(problem);
      expect(messages(errorSpy)).not.toContain(alone);
      errorSpy.mockClear();
      expect(await profiles({printStore: true, profile: 'prod'})).toBe(1);
      expect(messages(errorSpy)).toContain(problem);
      expect(messages(errorSpy)).toContain(alone);
      errorSpy.mockClear();
      expect(await skillsGenerate({out: 'skills', profile: 'prod'})).toBe(1);
      expect(messages(errorSpy)).toContain(alone);
    });
  }

  // The GOOGLE block that holds the profile has a shape the load rejects. The
  // profile is still read from it, and the load reports the shape.
  const misshapen = [
    ['has a key other than data', (text: string) => text.replace(
        '  - vendor_name: GOOGLE\n', '  - vendor_name: GOOGLE\n    note: x\n')],
    ['is not in a list', (text: string) => text.replace(
        /  - (vendor_name: GOOGLE\n(?:    .*\n)+)/,
        (_, block: string) => `  ${block.replace(/^  /gm, '')}`)],
  ] as const;
  for (const [what, edit] of misshapen) {
    test(`one is found when the GOOGLE block that holds it ${what}`, async () => {
      writeModel(prod(PROD_SOURCE));
      const file = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg', 'commerce.yaml');
      const text = fs.readFileSync(file, 'utf8');
      expect(edit(text)).not.toBe(text);
      fs.writeFileSync(file, edit(text));
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = spyOn(console, 'log').mockImplementation(() => {});
      const alone = "(under profile 'prod', the model file must load on its " +
          'own before the profile applies)';

      expect(await push({validateOnly: true})).toBe(1);
      expect(messages(errorSpy)).toContain('nonportable_extensions');
      errorSpy.mockClear();
      // The report gives a plain push's error, and the runtime finds the
      // profile.
      expect(await profiles({profile: 'prod'})).toBe(1);
      expect(messages(logSpy)).toContain("  profile 'prod'");
      expect(messages(errorSpy)).toContain('nonportable_extensions');
      errorSpy.mockClear();
      expect(await profiles({printStore: true, profile: 'prod'})).toBe(1);
      expect(messages(errorSpy)).toContain(alone);
    });
  }

  // Other model files that are not valid YAML. The load rejects each.
  const invalidYaml = [
    ['has an alias whose anchor is not set, and a key the GOOGLE block may not set',
     (text: string) => text
         .replace('    data:\n', '    data:\n      bogus: 1\n')
         .replace('    primary_key: [key]\n',
                  '    primary_key: [key]\n    description: *nope\n'),
     'Unresolved alias'],
  ] as const;
  for (const [what, edit, problem] of invalidYaml) {
    test(`a model file that ${what} does not hide one`, async () => {
      writeModel(prod(PROD_SOURCE));
      const file = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg', 'commerce.yaml');
      const text = fs.readFileSync(file, 'utf8');
      expect(edit(text)).not.toBe(text);
      fs.writeFileSync(file, edit(text));
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

      expect(await profiles({printStore: true, profile: 'prod'})).toBe(1);
      expect(messages(errorSpy)).toContain(problem);
      expect(messages(errorSpy)).toContain(
          "(under profile 'prod', the model file must load on its own before " +
          'the profile applies)');
      errorSpy.mockClear();
      expect(await push({validateOnly: true})).toBe(1);
      expect(messages(errorSpy)).toContain(problem);
    });
  }

  // A key set twice on the path to the GOOGLE block leaves which value holds
  // the profile unknown, so the YAML error is reported.
  const ambiguous = [
    ['is written twice', (text: string) => text + text],
    ['has a GOOGLE block that sets data twice', (text: string) =>
        text.replace('datasets:\n', '    data: {}\ndatasets:\n')],
    ['sets nonportable_extensions twice', (text: string) => text.replace(
        'datasets:\n',
        'nonportable_extensions:\n  - vendor_name: ACME\n    data: {}\ndatasets:\n')],
  ] as const;
  for (const [what, edit] of ambiguous) {
    test(`a model file that ${what} reports the YAML error`, async () => {
      writeModel(prod(PROD_SOURCE));
      const file = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg', 'commerce.yaml');
      const text = fs.readFileSync(file, 'utf8');
      expect(edit(text)).not.toBe(text);
      fs.writeFileSync(file, edit(text));
      const error = 'Semantic model load error: could not parse input: Map keys must be unique';
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = spyOn(console, 'log').mockImplementation(() => {});

      expect(await push({validateOnly: true})).toBe(1);
      expect(messages(errorSpy)).toContain(error);
      errorSpy.mockClear();
      logSpy.mockClear();
      expect(await profiles({profile: 'prod'})).toBe(1);
      expect(messages(logSpy)).toBe('');
      expect(messages(errorSpy)).toStartWith('Error: ');
      expect(messages(errorSpy)).toContain(error);
    });
  }

  // A quote left open in the GOOGLE block's data cuts the block short, so its
  // profile cannot be read. The YAML error is reported instead.
  test('a model file whose GOOGLE block a YAML error cuts short reports the error', async () => {
    writeModel(prod(PROD_SOURCE));
    const file = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg', 'commerce.yaml');
    fs.writeFileSync(
        file,
        fs.readFileSync(file, 'utf8')
            .replace(`source: ${PROD_SOURCE}`, `source: '${PROD_SOURCE}`));
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});

    expect(await push({validateOnly: true})).toBe(1);
    expect(messages(errorSpy)).toContain(
        'Semantic model load error: could not parse input: Missing closing');
    errorSpy.mockClear();
    logSpy.mockClear();
    expect(await profiles({profile: 'prod'})).toBe(1);
    expect(messages(logSpy)).toBe('');
    expect(messages(errorSpy)).toStartWith('Error: ');
    expect(messages(errorSpy)).toContain('could not parse input: Missing closing');
  });

  test('they are listed by name, as profile files are', async () => {
    const profiles2 =
        {profiles: [binding('prod', PROD_SOURCE), binding('dev', PROD_SOURCE)]};
    writeModel({
      ...profiles2,
      deployments: [{name: 'g', target: `${BQ}/d/propertyGraphs/g`, profile: 'qa'}],
    });
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    const defined = 'defined profiles: dev, prod.';

    expect(await push({validateOnly: true})).toBe(1);
    expect(messages(errorSpy)).toContain(defined);
    errorSpy.mockClear();
    writeModel(profiles2);
    expect(await profiles({printStore: true, profile: 'qa'})).toBe(1);
    expect(messages(errorSpy)).toContain(defined);
    expect(await profiles()).toBe(0);
    const report = messages(logSpy);
    expect(report.indexOf("  profile 'dev'"))
        .toBeLessThan(report.indexOf("  profile 'prod'"));
  });

  test('the runtime applies one under --profile', async () => {
    writeModel(prod(PROD_SOURCE));
    const named = await createSemanticRuntimes(
        {ctx: CTX, profile: 'prod', onWarning: () => {}});
    if ('error' in named) throw new Error(named.error);
    expect(named[0].model.entities[0].dataSource)
        .toBe('test-project.prod.customer');
    expect(named[0].storeError)
        .toBe(`${NO_TARGET}, so there is no database to run it against`);
  });

  test('kcmd profiles --print-store and skills-generate find one', async () => {
    writeModel(prod(PROD_SOURCE));
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

    expect(await profiles({printStore: true, profile: 'prod'})).toBe(1);
    expect(messages(errorSpy))
        .toBe(`Error: ${NO_TARGET}, so there is no database to run it against`);
    errorSpy.mockClear();
    expect(await skillsGenerate({out: 'skills', profile: 'prod'})).toBe(0);
    expect(messages(errorSpy)).toBe('');
    expect(fs.existsSync(path.join('skills', 'commerce', 'SKILL.md'))).toBe(true);
  });

  test("one named 'default' in any letter case stops push and the runtime", async () => {
    writeModel({profiles: [{name: 'Default', entities: [{name: 'Customer', source: PROD_SOURCE}]}]});
    const error = "model 'commerce': a profile in a GOOGLE nonportable_extensions " +
        "block may not be named 'Default'; 'default' names the model's " +
        'inline bindings.';
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

    expect(await push({validateOnly: true})).toBe(1);
    expect(messages(errorSpy)).toContain(error);
    const opened = await createSemanticRuntimes({ctx: CTX, onWarning: () => {}});
    expect('error' in opened && opened.error).toContain(error);
  });

  // A vanilla model with no target is told to declare one in 'deployments'.
  const noTarget = [
    ['no GOOGLE block', {}, (text: string) => text.replace(
        'nonportable_extensions:\n  - vendor_name: GOOGLE\n    data: {}\n', ''),
     "'deployments'"],
    ['an empty deployments list', {deployments: []}, (text: string) => text,
     "'deployments'"],
    ['an empty deployments list beside a third-party block', {deployments: []},
     (text: string) => text.replace(
         'datasets:\n', '  - vendor_name: ACME\n    data: {}\ndatasets:\n'),
     "'deployments'"],
  ] as const;
  for (const [what, block, edit, where] of noTarget) {
    test(`the runtime's no-target error names ${where} for ${what}`, async () => {
      writeModel(block);
      const file = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg', 'commerce.yaml');
      fs.writeFileSync(file, edit(fs.readFileSync(file, 'utf8')));
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

      expect(await profiles({printStore: true})).toBe(1);
      expect(messages(errorSpy)).toBe(
          `Error: Model 'commerce' declares no deployment target in ${where}, ` +
          'so there is no store to run against. In a GOOGLE nonportable_extensions ' +
          "block on the model, declare a deployment in 'deployments' whose " +
          'target names a database.');
    });
  }

  // 0.2.0-only GOOGLE custom_extensions JSON-string and misshapen block paths
  // (src/libts/semantic/loader.ts:1950-1964, 2104-2122, 2228-2242, 2357-2362).
  describe('0.2.0 custom_extensions JSON-string paths (flag off)', () => {
    const binding02 = (name: string, source: string) => ({name, entities: [{
      name: 'Customer', source, primary_key: ['cust_key'],
      fields: [{name: 'key', expression: 'cust_key'}],
    }]});
    const prod02 = JSON.stringify({profiles: [binding02('prod', PROD_SOURCE)]});
    function writeModel02(block: string): string {
      fs.writeFileSync(
          path.join(dir, 'catalog.yaml'),
          'scope: semantic-model.test-project.us.commerce_eg\n');
      const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
      fs.mkdirSync(eg, {recursive: true});
      const file = path.join(eg, 'commerce.yaml');
      fs.writeFileSync(file, `version: "0.2.0.dev0"
semantic_model:
  - name: commerce
    custom_extensions:
      - vendor_name: GOOGLE
        data: '${block}'
    datasets:
      - name: Customer
        source: ${BQ}/raw/tables/customer
        primary_key: [key]
        fields:
          - name: key
            expression: {dialects: [{dialect: ANSI_SQL, expression: c_key}]}
`);
      return file;
    }

    test('data that is not a JSON object stops push, profiles and runtime', () => withOssie03('0', async () => {
      writeModel02('[]');
      const error =
          `Error: Model document '${shown('commerce.yaml')}': Semantic model ` +
          "load error: model 'commerce': the 'data' of a GOOGLE " +
          'custom_extensions block must be a JSON object.';
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = spyOn(console, 'log').mockImplementation(() => {});
      expect(await push({validateOnly: true})).toBe(1);
      expect(messages(errorSpy)).toBe(error);
      errorSpy.mockClear();
      expect(await profiles()).toBe(1);
      expect(messages(logSpy)).toBe('');
      expect(messages(errorSpy)).toBe(error);
      errorSpy.mockClear();
      expect(await profiles({profile: 'prod'})).toBe(1);
      expect(messages(errorSpy)).toBe(error);
      const opened = await createSemanticRuntimes({ctx: CTX, onWarning: () => {}});
      expect('error' in opened && `Error: ${opened.error}`).toBe(error);
    }));

    test('JSON data setting a key twice outside profiles does not hide a profile', () => withOssie03('0', async () => {
      writeModel02(prod02.replace('{', '{"x": 1, "x": 2, '));
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = spyOn(console, 'log').mockImplementation(() => {});
      const alone = "(under profile 'prod', the model file must load on its " +
          'own before the profile applies)';
      expect(await push({validateOnly: true})).toBe(1);
      expect(messages(errorSpy)).toContain('block sets a key twice');
      errorSpy.mockClear();
      expect(await profiles({profile: 'prod'})).toBe(1);
      expect(messages(logSpy)).toContain("  profile 'prod'");
      expect(messages(errorSpy)).toContain('block sets a key twice');
      expect(messages(errorSpy)).not.toContain(alone);
      errorSpy.mockClear();
      expect(await profiles({printStore: true, profile: 'prod'})).toBe(1);
      expect(messages(errorSpy)).toContain('block sets a key twice');
      expect(messages(errorSpy)).toContain(alone);
      errorSpy.mockClear();
      expect(await skillsGenerate({out: 'skills', profile: 'prod'})).toBe(1);
      expect(messages(errorSpy)).toContain(alone);
    }));

    for (const [what, edit] of [
      ['has data written as a YAML mapping', (text: string) => text.replace(
          `        data: '${prod02}'\n`,
          '        data:\n          profiles:\n            - name: prod\n' +
              `              entities: [{name: Customer, source: '${PROD_SOURCE}'}]\n`)],
      ['lists profiles beside vendor_name with no data', (text: string) => text.replace(
          `        data: '${prod02}'\n`,
          '        profiles:\n          - name: prod\n' +
              `            entities: [{name: Customer, source: '${PROD_SOURCE}'}]\n`)],
    ] as const) {
      test(`one is found when a 0.2.0 GOOGLE block ${what}`, () => withOssie03('0', async () => {
        const file = writeModel02(prod02);
        const text = fs.readFileSync(file, 'utf8');
        expect(edit(text)).not.toBe(text);
        fs.writeFileSync(file, edit(text));
        const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
        const logSpy = spyOn(console, 'log').mockImplementation(() => {});
        const alone = "(under profile 'prod', the model file must load on its " +
            'own before the profile applies)';
        expect(await push({validateOnly: true})).toBe(1);
        expect(messages(errorSpy)).toContain('custom_extensions');
        errorSpy.mockClear();
        expect(await profiles({profile: 'prod'})).toBe(1);
        expect(messages(logSpy)).toContain("  profile 'prod'");
        expect(messages(errorSpy)).toContain('custom_extensions');
        errorSpy.mockClear();
        expect(await profiles({printStore: true, profile: 'prod'})).toBe(1);
        expect(messages(errorSpy)).toContain(alone);
      }));
    }

    test('sets semantic_model twice reports the YAML error', () => withOssie03('0', async () => {
      const file = writeModel02(prod02);
      const text = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(
          file,
          text.replace('semantic_model:\n', 'semantic_model:\n  - name: commerce\nsemantic_model:\n'));
      const error = 'Semantic model load error: could not parse input: Map keys must be unique';
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = spyOn(console, 'log').mockImplementation(() => {});
      expect(await push({validateOnly: true})).toBe(1);
      expect(messages(errorSpy)).toContain(error);
      errorSpy.mockClear();
      logSpy.mockClear();
      expect(await profiles({profile: 'prod'})).toBe(1);
      expect(messages(logSpy)).toBe('');
      expect(messages(errorSpy)).toStartWith('Error: ');
      expect(messages(errorSpy)).toContain(error);
    }));
  });
});

describe('a push with nothing changed', () => {
  // A model file that binds no table, whose deployment names profile prod.
  const GRAPH =
      'bigquery.googleapis.com/projects/test-project/datasets/d/propertyGraphs/g';
  const BOUND_BY_PROFILE = MODEL_YAML.replace(
      'name: commerce\n', `name: commerce
deployments:
  - { name: g, target: "${GRAPH}", profile: prod }
`);
  const UNCHANGED =
      'Wrote 0 new and 0 updated Knowledge Catalog entries (2 unchanged).';
  const rows = [
    ['a model with no optional keys', MODEL_YAML, [UNCHANGED]],
    ['a model bound only through a named profile, with a BigQuery deployment',
     BOUND_BY_PROFILE, [UNCHANGED, 'Deployed 1 BigQuery Graph(s).']],
  ] as const;
  for (const [what, model, lines] of rows) {
    test(`writes no entry for ${what}`, async () => {
      writeWorkspace();
      fs.writeFileSync(path.join(entryGroupDir(), 'commerce.yaml'), model);
      fs.writeFileSync(
          path.join(entryGroupDir(), 'commerce.profile.prod.yaml'),
          PROD_PROFILE);
      const {create} = fakeCatalog();
      mockBigQuery();
      expect(await push({})).toBe(0);
      const update =
          CatalogClient.prototype.updateEntry as unknown as Mock<any>;
      create.mockClear();
      update.mockClear();
      (console.log as unknown as Mock<any>).mockClear();

      expect(await push({})).toBe(0);
      expect(create).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(messages(console.log).split('\n'))
          .toEqual(expect.arrayContaining([...lines]));
    });
  }
});

describe('what a push says about relationships', () => {
  const TWO_ON_ONE_PAIR = `${MODEL_YAML}  - name: Order
    primary_key: [id]
    fields:
      - { name: id }
      - { name: buyer }
      - { name: payer }
relationships:
  - { name: bought_by, from: Order, to: Customer,
      from_columns: [buyer], to_columns: [key] }
  - { name: paid_by, from: Order, to: Customer,
      from_columns: [payer], to_columns: [key] }
`;
  const PAID_BY = /\n  - \{ name: paid_by[^}]*\}\n/;
  // Each case gives the exit code and a line the push prints. A case with a
  // fifth model pushes that model first.
  const cases: [string, string, number, string, string?][] = [
    ['counts entry links: one for the relationships on one pair, and two ' +
         'reference links for each relationship',
     TWO_ON_ONE_PAIR, 0,
     'Wrote 5 new and 0 updated Knowledge Catalog entries; wrote 5 entry ' +
         'links.'],
    ['an unchanged re-push counts its entries and entry links as unchanged',
     TWO_ON_ONE_PAIR, 0,
     'Wrote 0 new and 0 updated Knowledge Catalog entries (5 unchanged); ' +
         'wrote 0 entry links (5 unchanged).',
     TWO_ON_ONE_PAIR],
    ['a re-push that adds a relationship on a linked pair counts the entries ' +
         'and entry links it wrote and the unchanged ones',
     TWO_ON_ONE_PAIR, 0,
     'Wrote 1 new and 0 updated Knowledge Catalog entry (4 unchanged); ' +
         'wrote 3 entry links (2 unchanged).',
     TWO_ON_ONE_PAIR.replace(PAID_BY, '\n')],
  ];
  for (const [title, model, code, line, before] of cases) {
    test(title, async () => {
      writeWorkspace();
      fakeCatalog();
      const modelFile = path.join(entryGroupDir(), 'commerce.yaml');
      if (before) {
        fs.writeFileSync(modelFile, before);
        expect(await push({})).toBe(0);
      }
      fs.writeFileSync(modelFile, model);

      expect(await push({})).toBe(code);
      expect(messages(code ? console.error : console.log).split('\n'))
          .toContain(line);
    });
  }

  // Opposite-direction and self-relationships are refused in 0.2.0 only
  // (src/libts/semantic/validate.ts:2300-2315).
  const TWO_ON_ONE_PAIR_02 = `version: "0.2.0.dev0/google"
semantic_model:
  - name: commerce
    entities:
      - name: Customer
        primary_key: [key]
        fields:
          - { name: key, label: Customer ID }
      - name: Order
        primary_key: [id]
        fields:
          - { name: id }
          - { name: buyer }
          - { name: payer }
    relationships:
      - { name: bought_by, from: Order, to: Customer,
          from_columns: [buyer], to_columns: [key] }
      - { name: paid_by, from: Order, to: Customer,
          from_columns: [payer], to_columns: [key] }
`;
  const PAID_BY_02 = /\n      - \{ name: paid_by[^}]*\}\n/;
  for (const [title, model, line] of [
    ['relationships in both directions on one pair stop the push (0.2.0)',
     TWO_ON_ONE_PAIR_02.replace(
         PAID_BY_02,
         '\n      - { name: first_order_of, from: Customer, to: Order, ' +
             'from_columns: [key], to_columns: [buyer] }\n'),
     "Error: relationship 'first_order_of' in model 'commerce' (commerce) " +
         "runs from 'Customer' to 'Order', and relationship 'bought_by' runs " +
         'the other way; keep the relationships between two entities in one ' +
         'direction.'],
    ['a relationship from an entity to itself stops the push (0.2.0)',
     TWO_ON_ONE_PAIR_02.replace(
         PAID_BY_02,
         '\n      - { name: referred_by, from: Customer, to: Customer, ' +
             'from_columns: [key], to_columns: [key] }\n'),
     "Error: relationship 'referred_by' in model 'commerce' (commerce) " +
         "runs from 'Customer' to itself; a relationship joins two " +
         'different entities.'],
  ] as const) {
    test(title, () => withOssie03('0', async () => {
      writeWorkspace();
      fakeCatalog();
      fs.writeFileSync(path.join(entryGroupDir(), 'commerce.yaml'), model);
      expect(await push({})).toBe(1);
      expect(messages(console.error).split('\n')).toContain(line);
    }));
  }
});

// skills-generate runs none of push's profile checks, so under a profile it
// warns about a field whose table cannot run its text, as it does without one.
describe('skills-generate --profile', () => {
  const rows = [
    ['SPANNER', 'spanner.googleapis.com/projects/test-project/instances/i/databases/db/tables/customer'],
    ['ALLOYDB', 'alloydb.googleapis.com/projects/test-project/locations/us-central1/clusters/c/databases/db/schemas/public/tables/customer'],
    ['POSTGRES', 'cloudsql.googleapis.com/projects/test-project/locations/us-central1/instances/shop/databases/sales/schemas/public/tables/customer'],
  ] as const;
  for (const [dialect, source] of rows) {
    test(`warns about a field its ${dialect} table cannot run`, async () => {
      writeWorkspace();
      fs.writeFileSync(local('commerce.profile.p.yaml'), `name: p
entities:
  - name: Customer
    source: ${source}
    fields:
      - name: key
        expression:
          nonportable_dialects:
            - {dialect: BIGQUERY, expression: c_key}
`);
      fakeCatalog();

      expect(await skillsGenerate({out: 'skills', profile: 'p'})).toBe(0);
      expect(messages(console.warn)).toContain(
          `Warning: [commerce] field 'Customer.key': no '${dialect}' or ` +
          `'ANSI_SQL' dialect, so the ${dialect} table of entity 'Customer' ` +
          'cannot run it');
    });
  }
});
