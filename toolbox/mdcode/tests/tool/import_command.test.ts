// Tests for `kcmd import` (importModel in src/tool/commands.ts, b/568397111).
// The import engine is the real one, so its answers are faithful; a
// spy that calls through checks what the command passes it. Some cases that
// need more than one output file stub the engine with the shape
// serializeModelFiles gives a model with a profile: `<model>.yaml` and
// `<model>.profile.<name>.yaml`.

import {afterEach, beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import * as kcmd from '../../src/libts';
import {ApiContext} from '../../src/libts/gcp/context';
import {CatalogClient} from '../../src/libts/gcp/dataplex';
import {SpannerClient} from '../../src/libts/gcp/spanner';
import * as engine from '../../src/libts/semantic/import_model';
import {loadModels} from '../../src/libts/semantic/loader';
import {Sources} from '../../src/libts/source';
import {ImportCommandOptions, importModel, profiles} from '../../src/tool/commands';

const PREFIX = 'bigquery.googleapis.com/projects/acme/datasets/sales';
// A vanilla model the engine imports as it is.
const MODEL = `version: "0.3.0.dev0"
name: retail
datasets:
  - name: orders
    source: SOURCE
    primary_key: [order_id]
    fields:
      - name: order_id
        expression:
          nonportable_dialects: [{dialect: BIGQUERY, expression: order_id}]
`;
const model = (source = `${PREFIX}/tables/orders`) =>
    MODEL.replace('SOURCE', source);
// The default model as a Google-flavor file.
const google = model().replace('version: "0.3.0.dev0"', 'version: "0.3.0.dev0/google"')
                   .replace('datasets:\n', 'entities:\n');
// Wrapped 0.2.0.dev0 Google-flavor fixture for version-refusal tests.
const GOOGLE_02 = `version: "0.2.0.dev0/google"
semantic_model:
  - name: retail
    entities:
      - name: orders
        source: ${PREFIX}/tables/orders
        primary_key: [order_id]
        fields:
          - name: order_id
            expression:
              dialects: [{dialect: BIGQUERY, expression: order_id}]
`;

let dir = '';
let cwd = '';
let errors: string[] = [];
let warnings: string[] = [];

beforeEach(() => {
  cwd = process.cwd();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-import-'));
  process.chdir(dir);
  errors = [];
  warnings = [];
  spyOn(console, 'log').mockImplementation(() => {});
  spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
    errors.push(a.map(String).join(' '));
  });
  spyOn(console, 'warn').mockImplementation((...a: unknown[]) => {
    warnings.push(a.map(String).join(' '));
  });
  spyOn(ApiContext, 'default')
      .mockReturnValue(new ApiContext('test-project', 'us', 'test-token'));
  spyOn(globalThis, 'fetch').mockImplementation((async () => {
    throw new Error('a test made a network call');
  }) as any);
});

afterEach(() => {
  process.chdir(cwd);
  fs.rmSync(dir, {recursive: true, force: true});
  mock.restore();
});

// Writes `text` to `name` in the test directory.
function write(name: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, name)), {recursive: true});
  fs.writeFileSync(path.join(dir, name), text);
}
// Every file under `sub`, relative to it, sorted.
const filesIn = (sub = '.') =>
    fs.existsSync(path.join(dir, sub)) ?
    (fs.readdirSync(path.join(dir, sub), {recursive: true}) as string[])
        .filter(f => fs.statSync(path.join(dir, sub, f)).isFile())
        .sort() :
    [];
// A semantic-model workspace with entry group sales, whose model files live
// in catalog/EntryGroups/sales/.
function workspace(): void {
  write('catalog.yaml', 'scope: semantic-model.test-project.us.sales\n');
  fs.mkdirSync(path.join(dir, 'catalog', 'EntryGroups', 'sales'), {recursive: true});
}
const GROUP = path.join('catalog', 'EntryGroups', 'sales');
// The engine's own output for `text` under `opts`.
const imported = async (text: string, opts: engine.ImportSemanticModelOptions) =>
    (await engine.importSemanticModelYaml(text, opts)).files;

describe('kcmd import', () => {
  // [label, options, file exists, error]
  const REFUSED: Array<[string, ImportCommandOptions, boolean, string]> = [
    ['no --flavor', {}, true,
     "--flavor is required: name the flavor to write, 'ossie' or 'google'."],
    ['an unknown --flavor', {flavor: 'xml'}, true,
     "--flavor 'xml' is not a flavor; use 'ossie' or 'google'."],
    ['an unknown --input', {flavor: 'google', input: 'owl'}, true,
     "--input 'owl' is not supported; use 'third-party' or 'first-party'."],
    ['a missing file', {flavor: 'google'}, false, 'file not found: retail.yaml'],
  ];
  for (const [label, options, exists, error] of REFUSED) {
    test(`${label} is refused before the engine runs`, async () => {
      if (exists) write('retail.yaml', model());
      const call = spyOn(engine, 'importSemanticModelYaml');
      expect(await importModel('retail.yaml', {...options, out: 'out'})).toBe(1);
      expect(errors).toEqual([`Error: ${error}`]);
      expect(call).not.toHaveBeenCalled();
      expect(filesIn('out')).toEqual([]);
    });
  }

  // [label, command options, what the engine gets]
  const PASSED: Array<[string, ImportCommandOptions, engine.ImportSemanticModelOptions]> = [
    ['a third-party file by default, with --transpile off', {flavor: 'ossie'},
     {flavor: 'ossie', sourcePrefix: undefined, transpile: false, strict: false}],
    ['a first-party file strictly, with --source-prefix and --transpile',
     {flavor: 'ossie', input: 'first-party', sourcePrefix: PREFIX, transpile: true},
     {flavor: 'ossie', sourcePrefix: PREFIX, transpile: true, strict: true}],
  ];
  for (const [label, options, expected] of PASSED) {
    test(`passes the engine its options: ${label}`, async () => {
      write('retail.yaml', model());
      const call = spyOn(engine, 'importSemanticModelYaml');
      expect(await importModel('retail.yaml', {...options, out: 'out'})).toBe(0);
      expect(call.mock.calls).toEqual(
          [[model(), {
            ...expected, out: 'out', profileFiles: [], fileName: 'retail.yaml',
            listEntries: expect.any(Function), readDialects: expect.any(Function),
            overwritesInput: expect.any(Function),
            // An import with --transpile runs no second import for its advice.
            ...options.transpile ? {} : {transpileOutcome: expect.any(Function)},
          }]]);
      expect(ApiContext.default).not.toHaveBeenCalled();
    });
  }

  // Found by the input file's name, `.yaml` or `.yml`, and always `.yaml`, in
  // the order push checks them.
  for (const input of ['in/retail.yaml', 'in/retail.yml']) {
    test(`passes the engine the profile files beside ${input}, and no other file`, async () => {
      write(input, model());
      write('in/retail.profile.prod.yaml', 'name: prod\n');
      write('in/retail.profile.dev.yaml', 'name: dev\n');
      write('in/retail.profile.prod.v2.yaml', 'name: prod\n');
      write('in/retail.profile.yaml', 'name: prod\n');
      write('in/retail.profile.qa.yml', 'name: qa\n');
      write('in/other.profile.qa.yaml', 'name: qa\n');
      const call = spyOn(engine, 'importSemanticModelYaml');
      await importModel(input, {flavor: 'ossie', out: 'out'});
      expect(call.mock.calls[0][1]!.profileFiles).toEqual([
        {fileName: 'retail.profile.yaml', content: 'name: prod\n'},
        {fileName: 'retail.profile.prod.v2.yaml', content: 'name: prod\n'},
        {fileName: 'retail.profile.dev.yaml', content: 'name: dev\n'},
        {fileName: 'retail.profile.prod.yaml', content: 'name: prod\n'},
      ]);
    });
  }

  // [label, --out, where the model file lands]
  const WRITTEN: Array<[string, string|undefined, string]> = [
    ['to the file --out names', 'models/mine.yaml', 'models/mine.yaml'],
    ['to a .yml file --out names', 'models/mine.yml', 'models/mine.yml'],
    ['into the directory --out names', 'models', 'models/retail.yaml'],
    ['into the workspace without --out', undefined, `${GROUP}/retail.yaml`],
  ];
  for (const [label, out, at] of WRITTEN) {
    test(`writes the engine's file ${label}`, async () => {
      workspace();
      write('retail.yaml', model());
      expect(await importModel('retail.yaml', {flavor: 'ossie', out})).toBe(0);
      expect(fs.readFileSync(path.join(dir, at), 'utf8'))
          .toBe((await imported(model(), {flavor: 'ossie'}))[0].content);
      expect(errors).toEqual([]);
    });
  }

  // A third-party import that writes over its input names the import command
  // that reads the file it writes. The command takes --input first-party when
  // that file has a GOOGLE block, here for the relationship's description.
  // Following it adds the BigQuery text of 'orders.order_id'.
  const DESCRIBED = `  - name: customers\n    source: ${PREFIX}/tables/customers\n` +
      '    primary_key: [id]\n    fields:\n      - name: id\n' +
      '        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: id}]}\n' +
      'relationships:\n  - {name: oc, from: orders, to: customers, ' +
      'from_columns: [order_id], to_columns: [id], description: d}\n';
  // [label, the input, --out, text after the field 'orders.order_id', --input]
  test.each([
    ['in place in the workspace', path.join(GROUP, 'retail.yaml'), undefined, DESCRIBED, 'first-party'],
    ['over the file --out names', 'retail.yaml', 'retail.yaml', DESCRIBED, 'first-party'],
    // A first-party import of this file stops on metric 'bad' (orders.missing).
    // Metric 'n' draws the hint from the load too.
    ['in place, writing no GOOGLE block,', path.join(GROUP, 'retail.yaml'), undefined,
     'metrics:\n' +
         "  - {name: n, expression: {nonportable_dialects: [{dialect: SNOWFLAKE, expression: 'COUNT(orders.order_id)'}]}}\n" +
         "  - {name: bad, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: 'COUNT(orders.missing)'}]}}\n",
     undefined],
  ])('a third-party import %s hints at a command that reads the written file', async (_, input, out, rest, mode) => {
    workspace();
    write(input, model().replace('dialect: BIGQUERY', 'dialect: SNOWFLAKE') + rest);
    expect(await importModel(input, {flavor: 'ossie', out})).toBe(0);
    // In 0.3.0, validateInlineDialects reports the field (and drops the load's
    // duplicate warning via filterReportedInlineNoTextWarnings), while metrics
    // draw their warning from the load. Every warning that names a command
    // names the same one as push's check.
    const hint = (firstParty: unknown) => `add one with 'kcmd import <file>${
        firstParty ? ' --input first-party' : ''} --flavor ossie${
        out ? ` --out ${out}` : ''} --transpile'`;
    expect(warnings).toContain(
        "Warning: field 'orders.order_id' in model 'retail' (retail) has no expression for " +
        "BIGQUERY or ANSI_SQL, and the model file binds dataset 'orders' to a BIGQUERY source; " +
        `give it one, or ${hint(mode)}.`);
    expect(warnings.join('\n')).not.toContain("field 'orders.order_id': no 'BIGQUERY'");
    if (rest.includes('metrics:')) {
      expect(warnings).toContain("Warning: metric 'n': no 'BIGQUERY' or 'ANSI_SQL' dialect, so a " +
          `BIGQUERY table cannot run its 'SNOWFLAKE' expression; give it one, or ${hint(mode)}`);
    }
    for (const w of warnings.filter(w => w.includes('kcmd import'))) expect(w).toContain(hint(mode));
    expect(warnings.join('\n')).not.toContain(hint(!mode));
    warnings = [];
    expect(await importModel(input, {flavor: 'ossie', input: mode, transpile: true, out}))
        .toBe(0);
    expect(errors).toEqual([]);
    expect(warnings.join('\n')).not.toContain("metric 'n': no 'BIGQUERY'");
    expect(warnings.join('\n')).not.toContain("field 'orders.order_id' in model");
  });

  // The command a third-party import names for the file it writes over its
  // input stops on a metric referencing a missing field, so the advice names
  // that error.
  test('a third-party import over its input names the error of the command it suggests', async () => {
    workspace();
    const input = path.join(GROUP, 'retail.yaml');
    write(input, model().replace('dialect: BIGQUERY', 'dialect: SNOWFLAKE') +
        DESCRIBED +
        'metrics:\n  - name: bad\n    expression: {nonportable_dialects: [{dialect: BIGQUERY, ' +
        "expression: 'COUNT(orders.missing)'}]}\n");
    const error = "metric 'bad' in model 'retail' (retail): expression references " +
        "'orders.missing', but dataset 'orders' has no field 'missing'; metric expressions " +
        'must reference declared fields, not physical columns';
    expect(await importModel(input, {flavor: 'ossie'})).toBe(0);
    expect(warnings).toContain(
        "Warning: field 'orders.order_id' in model 'retail' (retail) has no expression for " +
        "BIGQUERY or ANSI_SQL, and the model file binds dataset 'orders' to a BIGQUERY source; " +
        "give it one, or add one with 'kcmd import <file> --input first-party --flavor ossie " +
        `--transpile' after fixing this: ${error}.`);
    expect(await importModel(input, {flavor: 'ossie', input: 'first-party', transpile: true}))
        .toBe(1);
    expect(errors).toEqual([`Error: ${error}.`]);
  });

  // This import's own warning names the model file after the model, retail.
  // The import its advice suggests reads raw.yaml, so the advice quotes that
  // import's message about the Snowflake table, which names raw.
  test('a third-party import over its input quotes the file name the command it suggests gives', async () => {
    spyOn(CatalogClient.prototype, 'lookupEntry').mockResolvedValue({status: 200, result: {}} as any);
    const entry = 'projects/acme/locations/us/entryGroups/sf/entries/items';
    write('raw.yaml', model().replace('dialect: BIGQUERY', 'dialect: SNOWFLAKE') +
        `  - name: items\n    source: ${entry}\n    primary_key: [id]\n` +
        '    fields:\n      - {name: id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: id}]}}\n' + DESCRIBED);
    const says = (file: string) => `[${file}] source '${entry}': kcmd cannot tell the table's SQL dialect`;
    expect(await importModel('raw.yaml', {flavor: 'ossie', out: 'raw.yaml'})).toBe(0);
    expect(warnings).toContainEqual(expect.stringMatching(/^Warning: \[retail\] source /));
    expect(warnings).toContainEqual(expect.stringContaining(
        `'kcmd import <file> --input first-party --flavor ossie --out raw.yaml --transpile' after fixing this: ${says('raw')}`));
    expect(await importModel('raw.yaml', {flavor: 'ossie', input: 'first-party', transpile: true}))
        .toBe(1);
    expect(errors).toEqual([expect.stringContaining(`Error: ${says('raw')}`)]);
  });

  // A catalog.yaml that breaks one of the manifest's rules gets that rule's
  // error, as push and pull give it, before any service call.
  test.each([
    ['scope: [kb.test-project.us.sales]',
     "Manifest error: Unsupported scope type in multiple scopes: 'kb'."],
    ['scope: []', 'Manifest error: scope array cannot be empty.'],
    ['scope: kb.test-project.us.sales\nlayout: bogus',
     "Manifest error: layout 'bogus' is not supported"],
    ['scope: entryGroup.test-project.us',
     'EntryGroup must be in format <projectId>.<locationId>.<entryGroupId>'],
  ])('without --out, the catalog.yaml %p gets the manifest error', async (catalog, error) => {
    write('catalog.yaml', `${catalog}\n`);
    write('retail.yaml', model());
    await expect(importModel('retail.yaml', {flavor: 'ossie'})).rejects.toThrow(error);
  });

  const IN_GROUP = path.join(GROUP, 'shop.yaml');
  // [label, the workspace, the error, the input file]
  const REFUSED_WITHOUT_OUT: Array<[string, () => void, string, string?]> = [
    ['no catalog.yaml', () => {},
     'Error: there is no catalog.yaml in this directory, so there is no model ' +
         'layout to write into. Pass --out <path> to write the file directly.'],
    ['a scope that is not a semantic model', () => {
       // An entry group scope, whose snapshot would load its entries from the
       // catalog; the command reads only its source type.
       write('catalog.yaml', 'scope: entryGroup.test-project.us.sales\n');
       spyOn(kcmd.CatalogSnapshot, 'fromPath')
           .mockResolvedValue({manifest: {source: {type: Sources.ENTRYGROUP}}} as any);
     }, 'Error: this catalog is not a semantic-model scope, so there is no model ' +
         'layout to write into. Run `kcmd init --semantic-model ' +
         '<project>.<location>.<entryGroup>` first, or pass --out <path> to ' +
         'write the file directly.'],
    ['an entry group that holds another model', () => {
       workspace();
       write(IN_GROUP, model().replace('name: retail', 'name: shop'));
     }, `Error: the entry group already holds another model's file (${IN_GROUP}), ` +
         'and an entry group holds one model; remove it if this model replaces it, pass ' +
         "--out <path> to write elsewhere, or import into another entry group's scope."],
    ['an input file in the entry group under another name', workspace,
     `Error: the input file ./${IN_GROUP} sits in the entry group, so the import would ` +
         `leave this model in two files there, ./${IN_GROUP} and ${path.join(GROUP, 'retail.yaml')}. ` +
         'Move the input out of the entry group and import it from there, or pass ' +
         '--out <path> to write elsewhere.',
     `./${IN_GROUP}`],
  ];
  for (const [label, setUp, error, input = 'retail.yaml'] of REFUSED_WITHOUT_OUT) {
    test(`without --out, ${label} is refused and nothing is written`, async () => {
      setUp();
      write(input, model());
      const before = filesIn();
      expect(await importModel(input, {flavor: 'ossie'})).toBe(1);
      expect(errors).toEqual([expect.stringContaining(error)]);
      expect(filesIn()).toEqual(before);
    });
  }

  // A vanilla model with a GOOGLE block converts only as a first-party file,
  // and the bare source it asks --source-prefix to complete is a warning
  // there too.
  test('a first-party file\'s bare source is completed from --source-prefix, with a warning', async () => {
    const vanilla = model('orders') +
        'nonportable_extensions:\n  - vendor_name: GOOGLE\n' +
        '    data:\n      profiles:\n        - name: prod\n          entities:\n' +
        `            - name: orders\n              source: ${PREFIX}/tables/orders_prod\n` +
        '              primary_key: [order_id]\n              fields:\n' +
        '                - name: order_id\n                  expression: ' +
        '{nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}]}\n';
    write('retail.yaml', vanilla);
    expect(await importModel('retail.yaml', {
      flavor: 'ossie', input: 'first-party', sourcePrefix: PREFIX, out: 'out',
    })).toBe(0);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([
      `Warning: dataset 'orders': rewrote bare source 'orders' to '${PREFIX}/tables/orders'.`,
    ]);
    expect(fs.readFileSync(path.join(dir, 'out', 'retail.yaml'), 'utf8'))
        .toContain(`source: ${PREFIX}/tables/orders\n`);
  });

  // The command lists the entry group with the Dataplex client, which follows
  // each page, and then reads the entry's dialect as push does.
  test('completes a bare name from an entry on a later page of the --source-prefix entry group', async () => {
    const group = 'projects/acme/locations/us/entryGroups/sf';
    const page = (id: string, nextPageToken?: string) => ({
      status: 200,
      result: {
        entries: [{name: `${group}/entries/${id}`, entryType: 'type',
                   fullyQualifiedName: `snowflake:acme.retail.public.${id}`}],
        nextPageToken,
      },
    });
    const lookup = 'projects/acme/locations/us:lookupEntry';
    const get = spyOn(CatalogClient.prototype as any, '_get').mockImplementation(
        async (name: string, params: any) => name === lookup ?
            {status: 200, result: {fullyQualifiedName: 'snowflake:acme.retail.public.orders'}} :
            params.pageToken ? page('orders') : page('items', 'T'));
    write('retail.yaml', model('public.orders'));
    expect(await importModel('retail.yaml', {flavor: 'ossie', sourcePrefix: group, out: 'out'}))
        .toBe(0);
    expect(get.mock.calls.map(([name, params]: any) => [name, params.pageToken ?? params.entry]))
        .toEqual([[`${group}/entries`, undefined], [`${group}/entries`, 'T'],
                  [lookup, `${group}/entries/orders`]]);
    expect(fs.readFileSync(path.join(dir, 'out', 'retail.yaml'), 'utf8'))
        .toContain(`source: ${group}/entries/orders\n`);
  });

  test('reads a Spanner database\'s dialect as push does', async () => {
    const get = spyOn(SpannerClient.prototype, 'getDatabase')
                    .mockResolvedValue({status: 200, result: {databaseDialect: 'POSTGRESQL'}});
    write('retail.yaml', model('spanner.googleapis.com/projects/acme/instances/i/databases/db/tables/orders')
                             .replace('BIGQUERY', 'POSTGRES'));
    expect(await importModel('retail.yaml', {flavor: 'ossie', input: 'first-party', out: 'out'}))
        .toBe(0);
    expect(get.mock.calls).toEqual([['acme', 'i', 'db']]);
    expect([errors, warnings]).toEqual([[], []]);
  });

  // A profile file the import does not write would stay beside the model:
  // push rejects it beside a vanilla model, and reads it beside a Google one.
  describe('a model with a profile file in the workspace', () => {
    const MODEL_FILE = path.join(GROUP, 'retail.yaml');
    const PROFILE_FILE = path.join(GROUP, 'retail.profile.prod.yaml');
    // Profile prod, whose field order_id has only Snowflake SQL.
    const PROFILE =
        `# The prod tables.\nname: prod\nentities:\n  - name: orders\n` +
        `    source: ${PREFIX}/tables/orders_prod     # the prod copy\n` +
        '    fields:\n      - name: order_id\n        expression:\n' +
        '          nonportable_dialects: [{dialect: SNOWFLAKE, expression: "NVL(order_id, 0)"}]\n' +
        '    primary_key: [order_id]     # same key\n';
    // PROFILE translated by --transpile, written as the model file is: the
    // flow list gains the entry, and the rest of the file stays as written.
    const TRANSLATED = PROFILE.replace(
        '"NVL(order_id, 0)"}]',
        '"NVL(order_id, 0)"}, {dialect: BIGQUERY, expression: "COALESCE(order_id, 0)"}]');
    // Writes the model and its profile file as `<stem>.yaml` and
    // `<stem>.profile.prod.yaml`.
    const setUp = (stem = 'retail', modelText = google, profileText = PROFILE) => {
      workspace();
      write(path.join(GROUP, `${stem}.yaml`), modelText);
      write(path.join(GROUP, `${stem}.profile.prod.yaml`), profileText);
    };

    // Push's text about the profile file `file` beside the vanilla model file `modelFile`.
    const besideVanilla = (file: string, modelFile: string) =>
        `Profile file '${file}' sits beside '${modelFile}', which is a 0.3.0.dev0 document; ` +
        'sibling profile files are Google-flavor only, and a 0.3.0.dev0 model keeps its ' +
        'profiles in its GOOGLE block.';
    // [label, the model file, --flavor, the error, the profile file if not
    // PROFILE]. With --transpile, PROFILE gains BigQuery SQL.
    for (const [label, text, flavor, error, profile = PROFILE] of [
      ['a Google model converted to vanilla', google, 'ossie',
       `the import does not write ${PROFILE_FILE}, which would stay beside the model`],
      ['a vanilla model converted to Google', model(), 'google',
       besideVanilla('retail.profile.prod.yaml', 'retail.yaml')],
      ['a Google model whose profile file holds an alias inside the value its anchor names',
       google, 'google',
       "Profile file 'retail.profile.prod.yaml' does not parse: Alias '*a' at line 13, column 25 " +
           'refers to a value that contains it; JSON cannot hold such a value.',
       `${PROFILE}actions:\n  - name: a\n    executor: &a {self: *a}\n`],
    ]) {
      test(`${label} in place is refused, naming the profile file`, async () => {
        setUp();
        write(MODEL_FILE, text);
        write(PROFILE_FILE, profile);
        expect(await importModel(MODEL_FILE, {flavor, input: 'first-party', transpile: true}))
            .toBe(1);
        expect(errors).toEqual([expect.stringContaining(`Error: ${error}`)]);
        expect(fs.readFileSync(path.join(dir, MODEL_FILE), 'utf8')).toBe(text);
      });
    }

    // A vanilla model keeps its profiles in its GOOGLE block, and push refuses a
    // profile file beside it, after it checks the file's name. Push also
    // refuses a `<model>.profiles/` directory. Import gives push's text,
    // naming the input: an error under --input first-party, and a warning
    // otherwise.
    const PROD = besideVanilla('sales.profile.prod.yaml', 'sales.yaml');
    const LEGACY_DIR = "Legacy profile directory 'sales.profiles/' is no longer supported; " +
        "move its profiles into the model's GOOGLE block and remove 'sales.profiles/'.";
    // [--input, --flavor, the profile file, push's text]
    const BESIDE_VANILLA: Array<[string, string, string, string]> = [
      ['first-party', 'google', 'sales.profile.prod.yaml', PROD],
      ['first-party', 'ossie', 'sales.profile.prod.yaml', PROD],
      ['third-party', 'google', 'sales.profile.prod.yaml', PROD],
      ['third-party', 'ossie', 'sales.profile.prod.yaml', PROD],
      ['first-party', 'google', 'sales.profile.yaml',
       "Profile file 'sales.profile.yaml' names no profile; rename it 'sales.profile.<name>.yaml'."],
      ['first-party', 'google', 'sales.profiles/prod.yaml', LEGACY_DIR],
      ['third-party', 'google', 'sales.profiles/prod.yaml', LEGACY_DIR],
    ];
    for (const [input, flavor, file, message] of BESIDE_VANILLA) {
      test(`${file} beside a vanilla model gets push's text, ${input} to ${flavor}`, async () => {
        write('in/sales.yaml', model());
        write(`in/${file}`, PROFILE);
        const strict = input === 'first-party';
        expect(await importModel('in/sales.yaml', {flavor, input, out: 'out'})).toBe(strict ? 1 : 0);
        expect([...errors, ...warnings]).toEqual([`${strict ? 'Error' : 'Warning'}: ${message}`]);
        expect(filesIn('out')).toEqual(strict ? [] : ['retail.yaml']);
      });
    }

    // Each is a profile file of the model. Push refuses the misnamed ones and
    // the legacy profile directory.
    for (const left of [
      'retail.profile.yaml', 'retail.profile.prod.v2.yaml', 'retail.profile.-us.yaml',
      path.join('retail.profiles', 'prod.yaml'),
    ]) {
      test(`a model imported beside ${left} is refused, and nothing is written`, async () => {
        workspace();
        write(path.join(GROUP, left), PROFILE);
        write('in/sales.yaml', google);
        expect(await importModel('in/sales.yaml', {flavor: 'google', input: 'first-party'})).toBe(1);
        expect(errors).toEqual([
          `Error: the import does not write ${path.join(GROUP, left)}, which would stay beside ` +
          'the model; pass --out <path> to write elsewhere, or first remove any the model no ' +
          'longer uses.',
        ]);
        expect(filesIn(GROUP)).toEqual([left]);
      });
    }

    test('re-imported as Google flavor in place with --transpile translates its profile file', async () => {
      setUp();
      expect(await importModel(MODEL_FILE, {flavor: 'google', input: 'first-party', transpile: true}))
          .toBe(0);
      expect(errors).toEqual([]);
      expect(filesIn(GROUP)).toEqual(['retail.profile.prod.yaml', 'retail.yaml']);
      expect(fs.readFileSync(path.join(dir, PROFILE_FILE), 'utf8')).toBe(TRANSLATED);
    });

    test('imported as Google flavor from another folder brings its profile file', async () => {
      workspace();
      write('in/retail.yaml', google);
      write('in/retail.profile.prod.yaml', PROFILE);
      expect(await importModel('in/retail.yaml', {flavor: 'google', input: 'first-party'})).toBe(0);
      expect(errors).toEqual([]);
      expect(filesIn(GROUP)).toEqual(['retail.profile.prod.yaml', 'retail.yaml']);
      expect(fs.readFileSync(path.join(dir, PROFILE_FILE), 'utf8')).toBe(PROFILE);
    });

    // Push refuses a profile file whose name has a dot or is empty. Import
    // gives push's text under --input first-party.
    // [the profile file of model `m`, push's text about it]
    const MISNAMED: Array<[(m: string) => string, (m: string) => string]> = [
      [m => `${m}.profile.prod.v2.yaml`,
       m => `Profile file '${m}.profile.prod.v2.yaml' has profile name 'prod.v2'; a profile ` +
           'name is a letter followed by letters, digits, underscores and hyphens.'],
      [m => `${m}.profile.yaml`,
       m => `Profile file '${m}.profile.yaml' names no profile; rename it ` +
           `'${m}.profile.<name>.yaml'.`],
    ];
    for (const [file, error] of MISNAMED) {
      for (const flavor of ['google', 'ossie']) {
        test(`${file('sales')} gets push's error under --input first-party, to ${flavor}`, async () => {
          write('in/sales.yaml', google);
          write(`in/${file('sales')}`, PROFILE);
          expect(await importModel('in/sales.yaml', {flavor, input: 'first-party', out: 'out'}))
              .toBe(1);
          expect(errors).toEqual([`Error: ${error('sales')}`]);
          expect(filesIn('out')).toEqual([]);
        });
      }
    }

    // Only a third-party vanilla input with a stray sibling profile reaches
    // commands.ts:3648 (third-party mode refuses 0.3.0/google and first-party
    // mode refuses mismatched sibling profiles).
    test('under another name in the entry group is refused, saying to move its profile files too', async () => {
      setUp('shop', model(), PROFILE);
      expect(await importModel(IN_GROUP, {flavor: 'google'})).toBe(1);
      expect(warnings).toContain(
          `Warning: ${besideVanilla('shop.profile.prod.yaml', 'shop.yaml')}`);
      expect(errors).toEqual([expect.stringContaining(
          'Move the input and its profile files out of the entry group')]);
    });

    test('refusal for another model names its profile files and overview sidecars so removal leaves kcmd profiles clean', async () => {
      setUp('shop', google.replace('name: retail', 'name: shop'), PROFILE);
      const shopModel = path.join(GROUP, 'shop.yaml');
      const shopProfile = path.join(GROUP, 'shop.profile.prod.yaml');
      const shopLegacy = path.join(GROUP, 'shop.profiles', 'staging.yaml');
      const shopOverview = path.join(GROUP, 'shop.overview.md');
      const entityOverview = path.join(GROUP, 'shop', 'entities', 'orders.overview.md');
      write(shopLegacy, PROFILE.replace('name: prod', 'name: staging'));
      write(shopOverview, 'Shop overview.\n');
      write(entityOverview, 'Orders overview.\n');
      write('in/retail.yaml', google);

      expect(await importModel('in/retail.yaml', {flavor: 'google', input: 'first-party'}))
          .toBe(1);
      const allShopFiles = [shopModel, shopProfile, shopLegacy, shopOverview, entityOverview];
      expect(errors).toEqual([
        `Error: the entry group already holds another model's files ` +
        `(${allShopFiles.join(', ')}), and an entry group holds one ` +
        'model; remove them if this model replaces it, pass --out <path> to write ' +
        "elsewhere, or import into another entry group's scope.",
      ]);

      // Follow the advice: remove every named file, re-import, and run profiles.
      for (const f of allShopFiles) {
        fs.rmSync(path.join(dir, f));
      }
      errors.length = 0;
      expect(await importModel('in/retail.yaml', {flavor: 'google', input: 'first-party'}))
          .toBe(0);
      expect(errors).toEqual([]);
      expect(await profiles({})).toBe(0);
      expect(errors).toEqual([]);
    });

    test('refusal beside a model whose stem differs from declared name lists declared sidecars but spares the incoming model\'s own sidecar', async () => {
      workspace();
      // Model 1: file stem `shop` differs from declared `name: store` (both sidecar prefixes listed).
      write(path.join(GROUP, 'shop.yaml'), google.replace('name: retail', 'name: store'));
      write(path.join(GROUP, 'shop.overview.md'), 'Shop stem.\n');
      write(path.join(GROUP, 'store.overview.md'), 'Store declared.\n');
      write(path.join(GROUP, 'store/entities/orders.overview.md'), 'Orders declared.\n');
      // Model 2: file stem `legacy` declares the incoming model's own name (`retail`).
      // Its stem sidecar is listed, while `retail.overview.md` is spared for the incoming model.
      write(path.join(GROUP, 'legacy.yaml'), google);
      write(path.join(GROUP, 'legacy.overview.md'), 'Legacy stem.\n');
      write(path.join(GROUP, 'retail.overview.md'), 'Incoming retail.\n');
      // Model 3: file stem `slash` declares an invalid slash-containing name matching a
      // nested subpath of the incoming model; the incoming entity sidecar must still be spared.
      write(path.join(GROUP, 'slash.yaml'), google.replace('name: retail', 'name: "retail/entities"'));
      write(path.join(GROUP, 'retail/entities/orders.overview.md'), 'Incoming retail entity.\n');
      write('in/retail.yaml', google);

      expect(await importModel('in/retail.yaml', {flavor: 'google', input: 'first-party'}))
          .toBe(1);
      const msg = errors.join('\n');
      expect(msg).toContain("other models' files (");
      expect(msg).toContain('remove them if this model replaces them');
      for (const f of [
        path.join(GROUP, 'legacy.yaml'),
        path.join(GROUP, 'legacy.overview.md'),
        path.join(GROUP, 'shop.yaml'),
        path.join(GROUP, 'shop.overview.md'),
        path.join(GROUP, 'slash.yaml'),
        path.join(GROUP, 'store.overview.md'),
        path.join(GROUP, 'store/entities/orders.overview.md'),
      ]) {
        expect(msg).toContain(f);
      }
      expect(msg).not.toContain(path.join(GROUP, 'retail.overview.md'));
      expect(msg).not.toContain(path.join(GROUP, 'retail/entities/orders.overview.md'));
    });

    test('legacy .profiles/ colliding with an existing sibling profile avoids overwrite advice on first-party and third-party import', async () => {
      write('in/retail.yaml', google);
      write('in/retail.profile.prod.yaml', PROFILE);
      write('in/retail.profiles/prod.yaml', PROFILE);

      expect(await importModel('in/retail.yaml', {flavor: 'google', input: 'first-party', out: 'out'}))
          .toBe(1);
      expect(errors.join('\n')).toContain("collide with existing 'retail.profile.prod.yaml'");
      expect(errors.join('\n')).not.toContain('rename profile files to');

      errors.length = 0;
      warnings.length = 0;
      write('in/sales.yaml', model());
      write('in/sales.profile.prod.yaml', PROFILE);
      write('in/sales.profiles/prod.yaml', PROFILE);
      expect(await importModel('in/sales.yaml', {flavor: 'google', out: 'out2'}))
          .toBe(0);
      expect(warnings.join('\n')).toContain(
          "move its profiles into the model's GOOGLE block and remove 'sales.profiles/'.");
    });

    test('first-party import of vanilla .yml beside Google .yaml inspects the .yml input for legacy .profiles/ advice', async () => {
      write('in/retail.yaml', google);
      write('in/retail.yml', model());
      write('in/retail.profiles/prod.yaml', PROFILE);

      expect(await importModel('in/retail.yml', {flavor: 'ossie', input: 'first-party', out: 'out'}))
          .toBe(1);
      expect(errors).toEqual([
        "Error: Legacy profile directory 'retail.profiles/' is no longer supported; " +
        "move its profiles into the model's GOOGLE block and remove 'retail.profiles/'.",
      ]);
    });

    test('first-party import suppresses rename advice for non-YAML inputs, uppercase sidecars, and stem-mismatched models, and inspects sibling .yml files', async () => {
      // Non-YAML input (.txt) beside `<file>.profiles/` advises removal on both
      // third-party and first-party import, and following succeeds.
      write('txt/retail.txt', model());
      write('txt/retail.txt.profiles/prod.yaml', PROFILE);
      expect(await importModel('txt/retail.txt', {flavor: 'google', out: 'out-txt-3p'}))
          .toBe(0);
      expect(warnings).toEqual([
        "Warning: Legacy profile directory 'retail.txt.profiles/' is no longer supported; " +
        "there is no model file 'retail.txt.yaml' beside it. Remove 'retail.txt.profiles/'.",
      ]);
      warnings.length = 0;
      write('txt/retail.txt', google);
      expect(await importModel('txt/retail.txt', {flavor: 'google', input: 'first-party', out: 'out-txt'}))
          .toBe(1);
      expect(errors).toEqual([
        "Error: Legacy profile directory 'retail.txt.profiles/' is no longer supported; " +
        "there is no model file 'retail.txt.yaml' beside it. Remove 'retail.txt.profiles/'.",
      ]);
      fs.rmSync(path.join(dir, 'txt/retail.txt.profiles'), {recursive: true, force: true});
      errors.length = 0;
      expect(await importModel('txt/retail.txt', {flavor: 'google', input: 'first-party', out: 'out-txt'}))
          .toBe(0);
      expect(errors).toEqual([]);

      // Uppercase sidecar `.yml` beside `.yaml` advises removal on both third-party
      // and first-party import, never rename or GOOGLE block.
      write('up/sales.ASPECTS.yaml', google);
      write('up/sales.ASPECTS.yml', model());
      write('up/sales.ASPECTS.profiles/prod.yaml', PROFILE);
      expect(await importModel('up/sales.ASPECTS.yml', {flavor: 'ossie', out: 'out-up-3p'}))
          .toBe(0);
      expect(warnings).toEqual([
        "Warning: Legacy profile directory 'sales.ASPECTS.profiles/' is no longer supported; " +
        "there is no model file 'sales.ASPECTS.yaml' beside it. Remove 'sales.ASPECTS.profiles/'.",
      ]);
      warnings.length = 0;
      expect(await importModel('up/sales.ASPECTS.yml', {flavor: 'ossie', input: 'first-party', out: 'out-up'}))
          .toBe(1);
      expect(errors).toEqual([
        "Error: Legacy profile directory 'sales.ASPECTS.profiles/' is no longer supported; " +
        "there is no model file 'sales.ASPECTS.yaml' beside it. Remove 'sales.ASPECTS.profiles/'.",
      ]);

      // Stem/declared-name mismatch suppresses `<stem>.profile.<name>.yaml` rename advice.
      errors.length = 0;
      write('mm/sales.yaml', google);
      write('mm/sales.profiles/prod.yaml', PROFILE);
      expect(await importModel('mm/sales.yaml', {flavor: 'google', input: 'first-party', out: 'out-mm'}))
          .toBe(1);
      expect(errors.join('\n')).toContain("'sales.yaml' declares model 'retail'");
      expect(errors.join('\n')).not.toContain('rename profile files to');
      fs.renameSync(path.join(dir, 'mm/sales.yaml'), path.join(dir, 'mm/retail.yaml'));
      fs.renameSync(path.join(dir, 'mm/sales.profiles/prod.yaml'), path.join(dir, 'mm/retail.profile.prod.yaml'));
      fs.rmSync(path.join(dir, 'mm/sales.profiles'), {recursive: true, force: true});
      errors.length = 0;
      expect(await importModel('mm/retail.yaml', {flavor: 'google', input: 'first-party', out: 'out-mm'}))
          .toBe(0);
      expect(errors).toEqual([]);

      // Importing `retail.yml` (declaring `name: other`) beside `retail.yaml`
      // (`name: retail`) names `retail.yml`, not `retail.yaml`.
      errors.length = 0;
      write('both/retail.yaml', google);
      write('both/retail.yml', google.replace('name: retail', 'name: other'));
      write('both/retail.profiles/prod.yaml', PROFILE);
      expect(await importModel('both/retail.yml', {flavor: 'google', input: 'first-party', out: 'out-both'}))
          .toBe(1);
      expect(errors.join('\n')).toContain("'retail.yml' declares model 'other'");
      expect(errors.join('\n')).not.toContain('retail.yaml');

      // Sibling vanilla `.yml` with `other.profiles/` (when importing a different file) uses allowAltExt.
      errors.length = 0;
      write('sib/shop.yaml', google.replace('name: retail', 'name: shop'));
      write('sib/other.yml', model().replace('name: retail', 'name: other'));
      write('sib/other.profiles/prod.yaml', PROFILE);
      expect(await importModel('sib/shop.yaml', {flavor: 'google', input: 'first-party', out: 'out-sib'}))
          .toBe(1);
      expect(errors).toEqual([
        "Error: Legacy profile directory 'other.profiles/' is no longer supported; " +
        "move its profiles into the model's GOOGLE block and remove 'other.profiles/'.",
      ]);
    });
  });

  describe('first-party profile layout rules', () => {
    const MODEL_02 = GOOGLE_02.replace('name: retail', 'name: commerce');
    const MODEL_03 =
        'version: "0.3.0.dev0/google"\nname: commerce\nentities:\n  - name: orders\n' +
        `    source: ${PREFIX}/tables/orders\n    primary_key: [order_id]\n` +
        '    fields:\n      - name: order_id\n' +
        '        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: order_id}]}\n';
    const PROFILE_03 =
        `name: prod\nentities:\n  - name: orders\n` +
        `    source: ${PREFIX}/tables/orders_prod\n    primary_key: [order_id]\n` +
        '    fields:\n      - name: order_id\n' +
        '        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: order_id}]}\n';

    test('refuses orphan profile named after model when model filename differs', async () => {
      write('in/shop.yaml', MODEL_03);
      write('in/commerce.profile.prod.yaml', PROFILE_03);
      expect(await importModel(
                 'in/shop.yaml',
                 {flavor: 'google', input: 'first-party', out: 'out'}))
          .toBe(1);
      expect(errors).toEqual([
        "Error: Profile file 'commerce.profile.prod.yaml' has no 'commerce.yaml' beside it.",
      ]);
      expect(filesIn('out')).toEqual([]);
    });

    for (const flavor of ['google', 'ossie'] as const) {
      test(`refuses profile named after model file whose name differs from model name (${flavor})`, async () => {
        write('in/shop.yaml', MODEL_03);
        write('in/shop.profile.prod.yaml', PROFILE_03);
        expect(await importModel(
                   'in/shop.yaml',
                   {flavor, input: 'first-party', out: 'out'}))
            .toBe(1);
        expect(errors).toEqual([
          "Error: Profile file 'shop.profile.prod.yaml' is named after 'shop.yaml', " +
          "which declares model 'commerce'; a profile file is named after its model, " +
          "so name the model file and its profile files after 'commerce'.",
        ]);
        expect(filesIn('out')).toEqual([]);
      });
    }

    test('keeps profile when model file and profile file match model name', async () => {
      write('in/commerce.yaml', MODEL_03);
      write('in/commerce.profile.prod.yaml', PROFILE_03);
      expect(await importModel(
                 'in/commerce.yaml',
                 {flavor: 'google', input: 'first-party', out: 'out'}))
          .toBe(0);
      expect(errors).toEqual([]);
      expect(filesIn('out')).toEqual(['commerce.profile.prod.yaml', 'commerce.yaml']);
      expect(fs.readFileSync(path.join(dir, 'out', 'commerce.profile.prod.yaml'), 'utf8'))
          .toBe(PROFILE_03);
    });

    for (const [extra, expected] of [
      ['comerce.profile.prod.yaml',
       "Error: Profile file 'comerce.profile.prod.yaml' has no 'comerce.yaml' beside it."],
      ['commerce.profile.yaml',
       "Error: Profile file 'commerce.profile.yaml' has no 'commerce.yaml' beside it."],
      ['commerce.profiles/prod.yaml',
       "Error: Legacy profile directory 'commerce.profiles/' is no longer supported; " +
       "there is no model file 'commerce.yaml' beside it. Remove 'commerce.profiles/'."],
    ]) {
      test(`refuses ${extra} in the input directory`, async () => {
        write('in/shop.yaml', MODEL_03);
        write(`in/${extra}`, PROFILE_03);
        expect(await importModel(
                   'in/shop.yaml',
                   {flavor: 'google', input: 'first-party', out: 'out'}))
            .toBe(1);
        expect(errors).toEqual([expected]);
        expect(filesIn('out')).toEqual([]);
      });
    }

    test('reports both legacy profile dirs and orphan profiles together in one run', async () => {
      write('in/shop.yaml', MODEL_03);
      write('in/shop.profile.prod.yaml', PROFILE_03);
      write('in/commerce.profiles/prod.yaml', PROFILE_03);
      write('in/comerce.profile.prod.yaml', PROFILE_03);
      expect(await importModel(
                 'in/shop.yaml',
                 {flavor: 'google', input: 'first-party', out: 'out'}))
          .toBe(1);
      expect(errors).toEqual([
        "Error: Legacy profile directory 'commerce.profiles/' is no longer supported; " +
        "there is no model file 'commerce.yaml' beside it. Remove 'commerce.profiles/'.",
        "Error: Profile file 'comerce.profile.prod.yaml' has no 'comerce.yaml' beside it.",
      ]);
      expect(filesIn('out')).toEqual([]);
    });

    test('ignores hidden dot-prefixed .profiles directories in the input directory', async () => {
      write('in/commerce.yaml', MODEL_03);
      write('in/commerce.profile.prod.yaml', PROFILE_03);
      write('in/.profiles/default.yaml', PROFILE_03);
      expect(await importModel(
                 'in/commerce.yaml',
                 {flavor: 'google', input: 'first-party', out: 'out'}))
          .toBe(0);
      expect(errors).toEqual([]);
      expect(filesIn('out')).toEqual(['commerce.profile.prod.yaml', 'commerce.yaml']);
    });

    test('allows another valid model with its own profile in the same directory', async () => {
      write('in/commerce.yaml', MODEL_03);
      write('in/commerce.profile.prod.yaml', PROFILE_03);
      write('in/other.yaml', google.replace('name: retail', 'name: other'));
      write('in/other.profile.dev.yaml', PROFILE_03.replace('name: prod', 'name: dev'));
      expect(await importModel(
                 'in/commerce.yaml',
                 {flavor: 'google', input: 'first-party', out: 'out'}))
          .toBe(0);
      expect(errors).toEqual([]);
      expect(filesIn('out')).toEqual(['commerce.profile.prod.yaml', 'commerce.yaml']);
    });

    test('accepts .yml and .json model files beside their matching profile files', async () => {
      write('in/commerce.yml', MODEL_03);
      write('in/commerce.profile.prod.yaml', PROFILE_03);
      write('in/other.yml', google.replace('name: retail', 'name: other'));
      write('in/other.profile.dev.yaml', PROFILE_03.replace('name: prod', 'name: dev'));
      write('in/extra.json', JSON.stringify({
        version: '0.3.0.dev0/google',
        name: 'extra',
        entities: [{
          name: 'orders',
          source: `${PREFIX}/tables/orders`,
          primary_key: ['order_id'],
          fields: [{name: 'order_id', expression: {nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'order_id'}]}}],
        }],
      }));
      write('in/extra.profile.qa.yaml', PROFILE_03.replace('name: prod', 'name: qa'));
      expect(await importModel(
                 'in/commerce.yml',
                 {flavor: 'google', input: 'first-party', out: 'out'}))
          .toBe(0);
      expect(errors).toEqual([]);
      expect(filesIn('out')).toEqual(['commerce.profile.prod.yaml', 'commerce.yaml']);

      expect(await importModel(
                 'in/extra.json',
                 {flavor: 'google', input: 'first-party', out: 'out-json'}))
          .toBe(0);
      expect(errors).toEqual([]);
      expect(filesIn('out-json')).toEqual(['extra.profile.qa.yaml', 'extra.yaml']);
    });

    test('does not let sidecar .yml/.json files or a .yml directory exempt orphan profiles', async () => {
      write('in/commerce.yaml', MODEL_03);
      write('in/sales.aspects.yml', 'aspects: {}\n');
      write('in/sales.aspects.profile.prod.yaml', PROFILE_03);
      write('in/other.overview.json', '{}');
      write('in/other.overview.profile.dev.yaml', PROFILE_03.replace('name: prod', 'name: dev'));
      fs.mkdirSync(path.join(dir, 'in', 'ghost.yml'), {recursive: true});
      write('in/ghost.profile.qa.yaml', PROFILE_03.replace('name: prod', 'name: qa'));
      expect(await importModel(
                 'in/commerce.yaml',
                 {flavor: 'google', input: 'first-party', out: 'out'}))
          .toBe(1);
      expect(errors).toEqual([
        "Error: Profile file 'ghost.profile.qa.yaml' has no 'ghost.yaml' beside it.",
        "Error: Profile file 'other.overview.profile.dev.yaml' has no 'other.overview.yaml' beside it.",
        "Error: Profile file 'sales.aspects.profile.prod.yaml' has no 'sales.aspects.yaml' beside it.",
      ]);
      expect(filesIn('out')).toEqual([]);
    });

    for (const flavor of ['google', 'ossie'] as const) {
      test(`reports later-sorting invalid profile filename before earlier broken YAML (${flavor})`, async () => {
        write('in/commerce.yaml', MODEL_03);
        write('in/commerce.profile.alpha.yaml', 'name: [broken\n');
        write('in/commerce.profile.z$bad.yaml', PROFILE_03.replace('name: prod', 'name: z$bad'));
        expect(await importModel(
                   'in/commerce.yaml',
                   {flavor, input: 'first-party', out: 'out'}))
            .toBe(1);
        expect(errors).toEqual([
          "Error: Profile file 'commerce.profile.z$bad.yaml' has profile name 'z$bad'; a profile name " +
          'is a letter followed by letters, digits, underscores and hyphens.',
        ]);
        expect(filesIn('out')).toEqual([]);
      });
    }

    test('reports invalid profile filename before model-file name mismatch', async () => {
      write('in/shop.yaml', MODEL_03);
      write('in/shop.profile.prod.yaml', PROFILE_03);
      write('in/shop.profile.z$bad.yaml', PROFILE_03.replace('name: prod', 'name: z$bad'));
      expect(await importModel(
                 'in/shop.yaml',
                 {flavor: 'google', input: 'first-party', out: 'out'}))
          .toBe(1);
      expect(errors).toEqual([
        "Error: Profile file 'shop.profile.z$bad.yaml' has profile name 'z$bad'; a profile name " +
        'is a letter followed by letters, digits, underscores and hyphens.',
      ]);
      expect(filesIn('out')).toEqual([]);
    });

    for (const flavor of ['google', 'ossie'] as const) {
      test(`reports an invalid model name without recommending it as a filename (${flavor})`, async () => {
        write('in/shop.yaml', MODEL_03.replace('name: commerce', "name: 'Sales Orders'"));
        write('in/shop.profile.prod.yaml', 'name: [broken\n');
        expect(await importModel(
                   'in/shop.yaml',
                   {flavor, input: 'first-party', out: 'out'}))
            .toBe(1);
        expect(errors).toEqual([expect.stringContaining(
            "Model name 'Sales Orders' is not valid")]);
        expect(filesIn('out')).toEqual([]);
      });
    }

    for (const [label, badYaml, expected] of [
      ['invalid YAML', 'version: "0.3.0.dev0/google"\nname: "commerce\n',
       'could not parse input'],
      ['unsupported version', MODEL_03.replace('0.3.0.dev0/google', '0.4.0'),
       "version '0.4.0' is not supported"],
      ['0.2.0/google version', MODEL_02,
       "version '0.2.0.dev0/google' is not supported"],
      ['0.2.0 vanilla version',
       MODEL_02.replace('0.2.0.dev0/google', '0.2.0.dev0').replace('entities:', 'datasets:'),
       "version '0.2.0.dev0' is not supported"],
      ['invalid entity name', MODEL_03.replace('name: orders', 'name: 2024_orders'),
       "Entity name '2024_orders' is not valid"],
      ['model load error', MODEL_03.replace('name: commerce\n', 'name: commerce\nbogus: 1\n'),
       "unknown key 'bogus'"],
    ]) {
      for (const flavor of ['google', 'ossie'] as const) {
        test(`reports ${label} before model-file name mismatch (${flavor})`, async () => {
          write('in/shop.yaml', badYaml);
          write('in/shop.profile.prod.yaml', PROFILE_03);
          expect(await importModel(
                     'in/shop.yaml',
                     {flavor, input: 'first-party', out: 'out'}))
              .toBe(1);
          expect(errors).toEqual([expect.stringContaining(expected)]);
          expect(filesIn('out')).toEqual([]);
        });
      }
    }

    for (const [label, model02, version] of [
      ['0.2.0/google', MODEL_02, '0.2.0.dev0/google'],
      ['0.2.0 vanilla',
       MODEL_02.replace('0.2.0.dev0/google', '0.2.0.dev0').replace('entities:', 'datasets:'),
       '0.2.0.dev0'],
    ]) {
      for (const flavor of ['google', 'ossie'] as const) {
        test(`refuses wrapped ${label} in third-party mode (${flavor})`, async () => {
          write('in/commerce.yaml', model02);
          expect(await importModel('in/commerce.yaml', {flavor, out: 'out'})).toBe(1);
          expect(errors).toEqual([expect.stringContaining(
              `unknown version '${version}'; expected '0.3.0.dev0' or '0.3.0.dev0/google'.`)]);
          expect(filesIn('out')).toEqual([]);
        });
      }
    }

    test('does not affect third-party import of a vanilla file beside an orphan profile', async () => {
      write('in/shop.yaml', model());
      write('in/retail.profile.prod.yaml', PROFILE_03);
      expect(await importModel('in/shop.yaml', {flavor: 'ossie', out: 'out'})).toBe(0);
      expect(errors).toEqual([]);
      expect(warnings).toEqual([]);
      expect(filesIn('out')).toEqual(['retail.yaml']);
    });
  });

  describe('a model with a profile, which gives two files', () => {
    const FILES = [
      {fileName: 'retail.yaml', content: 'model\n'},
      {fileName: 'retail.profile.prod.yaml', content: 'profile\n'},
    ];
    const stub = () => spyOn(engine, 'importSemanticModelYaml')
                           .mockResolvedValue({ok: true, files: FILES, warnings: [], errors: []});

    test('a file with no place in the layout is refused, and nothing is written', async () => {
      workspace();
      write('retail.yaml', model());
      spyOn(engine, 'importSemanticModelYaml').mockResolvedValue({
        ok: true, warnings: [], errors: [],
        files: [FILES[0], {fileName: 'retail.overview.md', content: 'overview\n'}],
      });
      expect(await importModel('retail.yaml', {flavor: 'google'})).toBe(1);
      expect(errors).toEqual([
        "Error: the import gives 'retail.overview.md', which has no place in the " +
            'semantic-model layout.',
      ]);
      expect(filesIn(GROUP)).toEqual([]);
    });

    test('--out naming a file is refused, and nothing is written', async () => {
      write('retail.yaml', model());
      stub();
      expect(await importModel('retail.yaml', {flavor: 'google', out: 'out/mine.yaml'})).toBe(1);
      expect(errors).toEqual([
        "Error: --out 'out/mine.yaml' names a file, but the import gives 2 files " +
        '(retail.yaml, retail.profile.prod.yaml); name a directory instead.',
      ]);
      expect(filesIn('out')).toEqual([]);
    });

    // [label, --out, the directory both files land in]
    for (const [label, out, at] of [
      ['the directory --out names', 'out', 'out'],
      ['the workspace, without --out', undefined, GROUP],
    ] as const) {
      test(`each file goes into ${label}`, async () => {
        workspace();
        write('retail.yaml', model());
        stub();
        expect(await importModel('retail.yaml', {flavor: 'google', out})).toBe(0);
        expect(fs.readFileSync(path.join(dir, at, 'retail.yaml'), 'utf8')).toBe('model\n');
        expect(fs.readFileSync(path.join(dir, at, 'retail.profile.prod.yaml'), 'utf8'))
            .toBe('profile\n');
      });
    }
  });

  // [label, input text]
  const FAILED: Array<[string, string]> = [
    ['a file that is not YAML', 'version: [unclosed\n'],
    ['an illegal name', model().replace('name: orders', 'name: 2024_orders')],
  ];
  for (const [label, text] of FAILED) {
    test(`${label} prints the engine's errors and writes nothing`, async () => {
      workspace();
      write('retail.yaml', text);
      const result = await engine.importSemanticModelYaml(text, {flavor: 'ossie'});
      expect(result.ok).toBe(false);
      expect(await importModel('retail.yaml', {flavor: 'ossie'})).toBe(1);
      expect(errors).toEqual(result.errors.map(e => `Error: ${e}`));
      expect(filesIn(GROUP)).toEqual([]);
    });
  }

  // Push refuses an unquoted action statement with a comment on the same line.
  test('a first-party file with a comment after an action statement gets push\'s error, and nothing is written', async () => {
    // Push stops at the first refusal, before it checks the deployment's
    // target or the second statement's parameter.
    write('retail.yaml',
          google.replace('name: retail\n',
                         'name: retail\ndeployments: [{name: bad, target: not-a-target}]\n') +
          'actions:\n  - name: purge\n    parameters: [{name: k, type: Integer}]\n' +
          '    executor:\n      sql:\n        statements:\n' +
          "          - UPDATE orders SET doc = doc #- '{draft}' WHERE order_id = @k\n" +
          '          - DELETE FROM orders WHERE order_id = @missing\n');
    expect(await importModel('retail.yaml', {flavor: 'google', input: 'first-party', out: 'out'}))
        .toBe(1);
    expect(errors).toEqual([expect.stringContaining(
        "Error: action 'purge' in model 'retail' (retail) has a sql executor whose statement 1 " +
        'has a comment on the same line')]);
    expect(filesIn('out')).toEqual([]);
  });

  test('a strict import says why it left a field untranslated, beside the error about it', async () => {
    write('retail.yaml',
          google.replace('name: retail\n',
                         `name: retail\ndeployments: [{name: g, target: ${PREFIX}/propertyGraphs/g}]\n`)
              .replace('dialect: BIGQUERY, expression: order_id',
                       'dialect: SNOWFLAKE, expression: "GREATEST(a, b)"'));
    expect(await importModel('retail.yaml', {
      flavor: 'google', input: 'first-party', transpile: true, out: 'out',
    })).toBe(1);
    expect(warnings).toContain(
        "Warning: field 'orders.order_id': could not transpile 'SNOWFLAKE' -> " +
        "'BIGQUERY' (kcmd does not translate GREATEST); left untranslated");
    expect(errors.join('\n')).toContain("Error: field 'orders.order_id' in model 'retail'");
  });

  test('a bare source without --source-prefix is written as it is, with the engine\'s warning', async () => {
    write('retail.yaml', model('orders'));
    const result = await engine.importSemanticModelYaml(model('orders'), {flavor: 'ossie'});
    expect(result.warnings).not.toEqual([]);
    expect(await importModel('retail.yaml', {flavor: 'ossie', out: 'out'})).toBe(0);
    expect(warnings).toEqual(result.warnings.map(w => `Warning: ${w}`));
    expect(fs.readFileSync(path.join(dir, 'out', 'retail.yaml'), 'utf8'))
        .toContain('source: orders');
  });

  test('--transpile advice preserves --out and --source-prefix with shell quoting and agrees with transpileOutcome (b/601548414)', async () => {
    workspace();
    const bare = model('orders').replace('dialect: BIGQUERY', 'dialect: SNOWFLAKE');
    write('retail.yaml', bare);
    const spacedOut = 'my out/a$b.yaml';
    expect(await importModel('retail.yaml', {
      flavor: 'google', sourcePrefix: PREFIX, out: spacedOut,
    })).toBe(0);
    const expectedCmd =
        `kcmd import <file> --flavor google --source-prefix ${PREFIX} --out "my out/a\\$b.yaml" --transpile`;
    expect(warnings.some(w => w.includes(`add one with '${expectedCmd}'.`))).toBe(true);
    expect(filesIn(GROUP)).toEqual([]);

    // Following the advised flags produces transpiled output at spacedOut with completed source.
    warnings = [];
    expect(await importModel('retail.yaml', {
      flavor: 'google', sourcePrefix: PREFIX, out: spacedOut, transpile: true,
    })).toBe(0);
    const written = fs.readFileSync(path.join(dir, spacedOut), 'utf8');
    expect(written).toContain(`${PREFIX}/tables/orders`);
    expect(written).toContain('dialect: BIGQUERY');
    expect(filesIn(GROUP)).toEqual([]);
  });

  test('in-place vanilla-to-Google CLI import advises --input first-party alongside --source-prefix (b/601548925)', async () => {
    write('retail.yaml', model('orders'));
    expect(await importModel('retail.yaml', {flavor: 'google', out: 'retail.yaml'})).toBe(0);
    expect(warnings.some(w => w.includes(
        "or until 'kcmd import' runs again with '--input first-party' and '--source-prefix'."))).toBe(true);
    warnings = [];
    expect(await importModel('retail.yaml', {
      input: 'first-party', flavor: 'google', sourcePrefix: PREFIX, out: 'retail.yaml',
    })).toBe(0);
    expect(errors).toEqual([]);
    expect(fs.readFileSync(path.join(dir, 'retail.yaml'), 'utf8'))
        .toContain(`${PREFIX}/tables/orders`);
  });

  test('first-party JSON CLI import writes exact 64-bit Integer and Decimal action defaults (b/601548813)', async () => {
    const json = JSON.stringify({
      version: '0.3.0.dev0/google',
      name: 'shop',
      entities: [{
        name: 'orders',
        source: `${PREFIX}/tables/orders`,
        primary_key: ['order_id'],
        fields: [{name: 'order_id', expression: {nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'order_id'}]}}],
      }],
      actions: [{
        name: 'refund',
        parameters: [
          {name: 'big_id', type: 'Integer', default: 1},
          {name: 'amount', type: 'Decimal', default: 2},
        ],
      }],
    }).replace('"default":1', '"default":9007199254740993')
        .replace('"default":2', '"default":123456789.123456789');
    write('shop.json', json);
    expect(await importModel('shop.json', {input: 'first-party', flavor: 'google', out: 'out'})).toBe(0);
    expect(errors).toEqual([]);
    const outYaml = fs.readFileSync(path.join(dir, 'out', 'shop.yaml'), 'utf8');
    expect(outYaml).toContain('default: 9007199254740993');
    expect(outYaml).toContain('default: 123456789.123456789');
    const loaded = loadModels(outYaml).models[0];
    expect(loaded.actions![0].parameters.map(p => p.default)).toEqual([
      '9007199254740993', '123456789.123456789',
    ]);
  });

  test('CLI import --transpile guards VARCHAR length, Spanner nanoseconds/invalid literals, and SAFE_CAST TIMESTAMP', async () => {
    const src =
        'version: "0.3.0.dev0/google"\nname: shop\nentities:\n  - name: orders\n' +
        `    source: ${PREFIX}/tables/orders\n    primary_key: [order_id]\n` +
        '    fields:\n' +
        '      - name: order_id\n        expression: {sql: order_id}\n' +
        '      - name: bad_vc\n        expression: {sql: "CAST(code AS VARCHAR(9223372036854775808))"}\n' +
        '      - name: safe_ts\n        expression:\n' +
        `          nonportable_dialects: [{dialect: SPANNER, expression: "SAFE_CAST('2024-99-99' AS TIMESTAMP)"}]\n` +
        '      - name: nano_ts\n        expression:\n' +
        `          nonportable_dialects: [{dialect: SPANNER, expression: "TIMESTAMP '2024-01-15 12:34:56.123456789 UTC'"}]\n` +
        '      - name: bad_date\n        expression:\n' +
        `          nonportable_dialects: [{dialect: SPANNER, expression: "DATE '2024-02-30'"}]\n`;
    write('shop.yaml', src);
    expect(await importModel('shop.yaml', {input: 'first-party', flavor: 'google', transpile: true, out: 'out'})).toBe(0);
    expect(errors).toEqual([]);
    const outYaml = fs.readFileSync(path.join(dir, 'out', 'shop.yaml'), 'utf8');
    expect(outYaml).toContain(`SAFE_CAST(SAFE.TIMESTAMP('2024-99-99', 'America/Los_Angeles') AS TIMESTAMP)`);
    expect(warnings.join('\n')).toContain('CAST to VARCHAR(9223372036854775808)');
    expect(warnings.join('\n')).toContain('TIMESTAMP literal with nanosecond precision');
    expect(warnings.join('\n')).toContain('an invalid DATE literal');
  });
});
