// Tests for the semantic model import engine (import_model.ts).

import {describe, expect, spyOn, test} from 'bun:test';
import * as yaml from 'yaml';

import * as layout from '../../../src/libts/layouts/semantic-model';
import {importSemanticModelYaml} from '../../../src/libts/semantic/import_model';
import {loadModels} from '../../../src/libts/semantic/loader';
import {loadProfileFile, profileTranspileTargets} from '../../../src/libts/semantic/resolve_profiles';
import {sourceDialects} from '../../../src/libts/semantic/source_dialect';
import {entryDenied} from '../gcp/location_responses';

const BQ_PREFIX = 'bigquery.googleapis.com/projects/acme/datasets/sales';
const BQ_TABLE = `${BQ_PREFIX}/tables/orders`;
const SPANNER_DB = 'spanner.googleapis.com/projects/acme/instances/i/databases/db';
const SPANNER_TABLE = `${SPANNER_DB}/tables/orders`;
const CLOUDSQL_PREFIX =
    'cloudsql.googleapis.com/projects/acme/locations/us-central1/instances/pg1/databases/app/schemas/public';
const ALLOYDB_DB =
    'alloydb.googleapis.com/projects/acme/locations/us-central1/clusters/c1/databases/analytics';

/**
 * Builds a minimal valid `0.3.0.dev0` (vanilla Ossie) YAML fixture with
 * overrides.
 */
function ossieDoc(overrides: {
  modelName?: string;
  modelDescription?: string;
  modelAiContext?: string;
  datasetName?: string;
  source?: string;
  fieldName?: string;
  fieldExpr?: string;
  extra?: string;
} = {}): string {
  const mName = overrides.modelName ?? 'retail';
  const mDesc = overrides.modelDescription ?
      `description: "${overrides.modelDescription}"\n` :
      '';
  const mAi = overrides.modelAiContext ?? '';
  const dsName = overrides.datasetName ?? 'orders';
  const src = overrides.source ?? BQ_TABLE;
  const fName = overrides.fieldName ?? 'order_id';
  const fExpr = overrides.fieldExpr ??
      '{\n          nonportable_dialects: [{dialect: BIGQUERY, expression: "order_id"}]\n        }';
  const extra = overrides.extra ?? '';
  return `version: "0.3.0.dev0"
name: ${mName}
${mDesc}${mAi}datasets:
  - name: ${dsName}
    source: ${src}
    primary_key: [${fName}]
    fields:
      - name: ${fName}
        expression: ${fExpr}
${extra}`;
}

/** Builds a minimal valid `0.3.0.dev0/google` YAML fixture with overrides. */
function googleDoc(overrides: Parameters<typeof ossieDoc>[0] = {}): string {
  return ossieDoc(overrides)
      .replace('version: "0.3.0.dev0"', 'version: "0.3.0.dev0/google"')
      .replace('\ndatasets:\n', '\nentities:\n');
}

/**
 * Builds a minimal wrapped `0.2.0.dev0` YAML fixture for version-refusal tests.
 */
function ossieDoc02(overrides: Parameters<typeof ossieDoc>[0] = {}): string {
  const mName = overrides.modelName ?? 'retail';
  const mDesc = overrides.modelDescription ?
      `    description: "${overrides.modelDescription}"\n` :
      '';
  const mAi = overrides.modelAiContext ?? '';
  const dsName = overrides.datasetName ?? 'orders';
  const src = overrides.source ?? BQ_TABLE;
  const fName = overrides.fieldName ?? 'order_id';
  const fExpr = overrides.fieldExpr ??
      '{\n              dialects: [{dialect: BIGQUERY, expression: "order_id"}]\n            }';
  const extra = overrides.extra ?? '';
  return `version: "0.2.0.dev0"
semantic_model:
  - name: ${mName}
${mDesc}${mAi}    datasets:
      - name: ${dsName}
        source: ${src}
        primary_key: [${fName}]
        fields:
          - name: ${fName}
            expression: ${fExpr}
${extra}`;
}

/** Builds a minimal wrapped `0.2.0.dev0/google` YAML fixture for version-refusal tests. */
function googleDoc02(overrides: Parameters<typeof ossieDoc>[0] = {}): string {
  return ossieDoc02(overrides)
      .replace('version: "0.2.0.dev0"', 'version: "0.2.0.dev0/google"')
      .replace('    datasets:\n', '    entities:\n');
}

/**
 * Entity customers and relationship `name` from orders to it, followed by
 * `lines`, as the `extra` of either fixture.
 */
function joined(name: string, lines: string): string {
  return `  - name: customers
    source: ${BQ_PREFIX}/tables/customers
    primary_key: [order_id]
    fields:
      - name: order_id
        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: order_id}]}
relationships:
  - name: ${name}
    from: orders
    to: customers
    from_columns: [order_id]
    to_columns: [order_id]
${lines}`;
}

describe('names', () => {
  test(
      'reports all invalid and over-length names in one run without rewriting',
      async () => {
        const longField = 'f'.repeat(129);
        const extra =
            `      - name: order-date\n        expression:\n          nonportable_dialects: [{dialect: BIGQUERY, expression: "1"}]\n      - name: ${
                longField}\n        expression:\n          nonportable_dialects: [{dialect: BIGQUERY, expression: "1"}]\nnonportable_extensions:\n  - vendor_name: GOOGLE\n    data:\n      deployments: [{name: "1bad_deploy", target: "t"}]\n      profiles: [{name: "2bad_profile"}]\n`;
        const res = await importSemanticModelYaml(
            ossieDoc({datasetName: '2024_orders', extra}), {strict: true});

        expect(res.ok).toBe(false);
        expect(res.files).toEqual([]);
        expect(res.errors.some(e => e.includes('2024_orders'))).toBe(true);
        expect(res.errors.some(e => e.includes('order-date'))).toBe(true);
        expect(res.errors.some(e => e.includes('1bad_deploy'))).toBe(true);
        expect(res.errors.some(e => e.includes('2bad_profile'))).toBe(true);
        expect(
            res.errors.some(e => e.includes('may be at most 128 characters')))
            .toBe(true);
      });

  // [the import, the model names it writes and its errors for a model named
  // 'Shop semantic model']
  test.each([
    ['in a third-party import', false, [['Shop-semantic-model'], []]],
    ['never under --input first-party', true, [[], [
      "Model name 'Shop semantic model' is not valid; names must match ^[A-Za-z][A-Za-z0-9_-]*$: " +
          'a letter, then letters, digits, underscores or hyphens.',
    ]]],
  ] as Array<[string, boolean, [string[], string[]]]>)(
      'gives a model name a hyphen for each character it refuses %s', async (_, strict, out) => {
        const res = await importSemanticModelYaml(ossieDoc({modelName: 'Shop semantic model'}), {strict});
        expect([res.files.map(f => yaml.parse(f.content).name), res.errors])
            .toEqual(out);
      });

  test('reports the hyphens with the errors when a third-party import stops on a name', async () => {
    const extra = 'deployments:\n  - name: bad.deploy\n    target: bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g\n';
    const res = await importSemanticModelYaml(ossieDoc({modelName: 'sales model', extra}));
    expect([res.warnings, res.errors]).toEqual([
      ["model 'sales model': wrote its name as 'sales-model', since a model name holds only letters, digits, " +
           'underscores and hyphens.'],
      ["model 'sales-model': Deployment name 'bad.deploy' is not valid; names must match ^[A-Za-z][A-Za-z0-9_-]*$: " +
           'a letter, then letters, digits, underscores or hyphens.'],
    ]);
  });

  test('refuses a non-string model name', async () => {
    const res = await importSemanticModelYaml(ossieDoc({modelName: '123'}));
    expect(res.ok).toBe(false);
    expect([res.files, res.warnings, res.errors]).toEqual([
      [],
      [],
      ['Model name 123 is not a string; write it as one, since import names the file it writes after it.'],
    ]);
  });

  test('leaves a model name unchanged when hyphens cannot make it valid', async () => {
    const res = await importSemanticModelYaml(ossieDoc({modelName: '"1 shop"'}));
    expect(res.ok).toBe(false);
    expect([res.files, res.warnings, res.errors]).toEqual([
      [],
      [],
      ["Model name '1 shop' is not valid; names must match ^[A-Za-z][A-Za-z0-9_-]*$: " +
           'a letter, then letters, digits, underscores or hyphens.'],
    ]);
  });

  test('accepts a model and deployment name with a hyphen', async () => {
    const extra =
        `deployments:\n  - name: prod-bq\n    target: bigquery.googleapis.com/projects/acme/datasets/sales/propertyGraphs/retail\n`;
    const res = await importSemanticModelYaml(
        googleDoc({modelName: 'sales-analytics', extra}), {strict: true});

    expect(res.ok).toBe(true);
    expect(res.files[0].fileName).toBe('sales-analytics.yaml');
  });
});

describe('conversion, strict mode, and translation', () => {
  test(
      'converts plain vanilla 0.3.0.dev0 with custom ai_context to Google flavor',
      async () => {
        const modelAiContext =
            `ai_context:\n  instructions: "Retail instructions"\n  dbt_meta:\n    owner: analytics\n  custom:\n    a: 1\n`;
        const extra = `    ai_context:\n      custom: "scalar"\n`;
        const res = await importSemanticModelYaml(
            ossieDoc({modelAiContext, extra}),
            {flavor: 'google', sourcePrefix: BQ_PREFIX});

        expect(res.ok).toBe(true);
        expect(res.files[0].content).toContain('version: "0.3.0.dev0/google"');
        expect(res.files[0].content).toContain('entities:');
        const loaded = loadModels(res.files[0].content);
        expect(loaded.models[0].aiContext?.additionalProperties).toEqual({
          dbt_meta: {owner: 'analytics'},
          custom: {a: 1},
        });
        expect(loaded.models[0].entities[0].aiContext?.additionalProperties)
            .toEqual({
              custom: 'scalar',
            });
      });

  test.each([
    ['malformed YAML', '[', {}, 'could not parse input'],
    [
      "an unquoted '*'", 'description: *\n', {},
      "YAML reads an unquoted '*' as an alias; write it in quotes, as in " +
          'description: "*".'
    ],
    [
      'an alias inside the value its anchor names',
      ossieDoc({extra: '    nonportable_extensions: [{vendor_name: DBT, data: &a {self: *a}}]\n'}), {},
      "Alias '*a' at line 12, column 65 refers to a value that contains it"
    ],
    // Only an import without --input first-party calls a version unknown.
    [
      'unsupported version',
      'version: "9.9.9"\nname: m\nentities: []', {},
      "Semantic model load error: unknown version '9.9.9'; expected '0.3.0.dev0' or " +
          "'0.3.0.dev0/google'."
    ],
    [
      'unsupported version under --input first-party',
      'version: "0.2.0.dev0/google"\nsemantic_model: [{name: m, entities: []}]',
      {strict: true},
      "Semantic model load error: version '0.2.0.dev0/google' is not supported by this kcmd; " +
          "expected '0.3.0.dev0' or '0.3.0.dev0/google'."
    ],
    [
      'a model with no name',
      ossieDoc().replace('name: retail\n', ''), {},
      "Model name is missing; give the model a 'name', since import names the file it writes after it."
    ],
    [
      'invalid FQN sourcePrefix', ossieDoc(), {sourcePrefix: 'bigquery:acme.sales'},
      "Invalid sourcePrefix 'bigquery:acme.sales'; expected the GCP resource name of a BigQuery " +
          'project or dataset, a BigLake catalog, namespace or Hive database, a Spanner database, ' +
          "an AlloyDB database or schema, or a Cloud SQL database or schema (with no leading '//'), " +
          "or the name of a Knowledge Catalog entry group " +
          "('projects/<p>/locations/<l>/entryGroups/<g>')."
    ],
    [
      'BigLake sourcePrefix with dot in catalog', ossieDoc(),
      {sourcePrefix: 'biglake.googleapis.com/projects/acme/catalogs/c.1'},
      'biglake.googleapis.com/projects/acme/catalogs/c.1'
    ],
    [
      'system entry group sourcePrefix', ossieDoc(),
      {sourcePrefix: 'projects/acme/locations/us/entryGroups/@bigquery'},
      "names the system entry group '@bigquery', whose entries are Google Cloud tables"
    ],
    [
      'Google to vanilla without strict', googleDoc(),
      {flavor: 'ossie' as const}, '--input first-party'
    ],
    [
      'GOOGLE block without strict', ossieDoc({
        extra:
            `nonportable_extensions:\n  - vendor_name: GOOGLE\n    data: {}\n`
      }),
      {}, '--input first-party'
    ],
    [
      'bare source in strict mode', googleDoc({source: 'orders'}),
      {strict: true}, 'orders'
    ],
    [
      'catalog name a resource name cannot be built from',
      googleDoc({source: `'bigquery:acme.sales."a/b c"'`}), {strict: true},
      'is a Knowledge Catalog name'
    ],
    [
      'resource name with quotes in strict mode',
      googleDoc({source: `'${BQ_PREFIX}/tables/"orders"'`}), {strict: true},
      `so write '${BQ_TABLE}'. 'kcmd push' rejects the file until it is repointed.`
    ],
    [
      'loader error in Check step (blank SQL)',
      ossieDoc({fieldExpr: '{nonportable_dialects: [{dialect: BIGQUERY, expression: "   "}]}'}),
      {}, 'blank'
    ],
    [
      'vanilla datatype in another casing converted to Google in strict mode',
      ossieDoc({extra: '        datatype: integer\n'}), {flavor: 'google' as const, strict: true},
      `Semantic model load error: field 'orders.order_id': datatype 'integer' is not valid in a '0.3.0.dev0' document; expected exactly one of String, Integer, Decimal, Float, Boolean, Date, Time, DateTime, DateTimeTz, Opaque.`
    ],
    [
      'an unknown key on a vanilla dataset converted to Google in strict mode',
      ossieDoc({extra: '    colour: red\n'}), {flavor: 'google' as const, strict: true},
      `dataset 'orders': unknown key 'colour'`
    ],
    [
      'an empty metrics entry in a vanilla model converted to Google in strict mode',
      ossieDoc({extra: 'metrics:\n  -\n'}), {flavor: 'google' as const, strict: true},
      'metric number 1 is empty; it takes a mapping'
    ],
    [
      'two vanilla dataset names converted to Google in strict mode',
      ossieDoc({extra: `  - name: Orders\n    source: ${BQ_TABLE}\n`}),
      {flavor: 'google' as const, strict: true},
      `model 'retail': duplicate dataset name 'Orders'`
    ],
    [
      'one-part name against an AlloyDB database prefix in strict mode',
      googleDoc({source: 'orders'}), {strict: true, sourcePrefix: ALLOYDB_DB},
      `entity 'orders': source 'orders' names no schema, and neither does '--source-prefix', so import cannot complete it; add the schema to the source or to '--source-prefix'.`
    ],
    [
      'an unquoted part against an AlloyDB prefix with a capital letter in strict mode',
      googleDoc({source: 'Sales.orders'}),
      {strict: true, sourcePrefix: `${ALLOYDB_DB}/schemas/Sales`},
      `entity 'orders': source 'Sales.orders' names schema 'sales', since PostgreSQL reads an unquoted name in lower case. '--source-prefix' names schema 'Sales', so import cannot complete the source. If the schema is 'Sales', write it as '"Sales"' in the source; if it is 'sales', write 'sales' in '--source-prefix'.`
    ],
  ])('refuses %s', async (_, input, opts, expectedMsg) => {
    const res = await importSemanticModelYaml(input, opts);

    expect(res.ok).toBe(false);
    expect(res.files).toEqual([]);
    expect(res.errors.some(e => e.includes(expectedMsg))).toBe(true);
  });

  // Import reads no 0.2.0.dev0 file, wrapped or with its model at the root,
  // and gives no advice. Only an import without --input first-party calls the
  // version unknown.
  const ROOT_MODEL = 'version: "0.2.0.dev0"\nname: m\ndatasets: []\n';
  test.each([
    ['a vanilla file', ossieDoc02(), {}, "unknown version '0.2.0.dev0'"],
    ['a Google-flavor file', googleDoc02(), {},
     "unknown version '0.2.0.dev0/google'"],
    ['a file with its model at the root', ROOT_MODEL, {},
     "unknown version '0.2.0.dev0'"],
    ['a vanilla file under --input first-party', ossieDoc02(),
     {strict: true}, "version '0.2.0.dev0' is not supported by this kcmd"],
    ['a Google-flavor file under --input first-party', googleDoc02(),
     {strict: true}, "version '0.2.0.dev0/google' is not supported by this kcmd"],
    ['a file with its model at the root under --input first-party', ROOT_MODEL,
     {strict: true}, "version '0.2.0.dev0' is not supported by this kcmd"],
  ])('refuses %s in 0.2.0', async (_, input, opts, problem) => {
    expect(await importSemanticModelYaml(input, opts))
        .toEqual({ok: false, files: [], warnings: [], errors: [
          `Semantic model load error: ${problem}; expected '0.3.0.dev0' or ` +
          "'0.3.0.dev0/google'."]});
  });

  // Import reads a 0.3.0 root file in its own flavor (first-party for both
  // flavors, third-party for 0.3.0.dev0), and refuses wrapped 0.3.0 files.
  const WRAPPED_0_3 =
      ossieDoc02().replace('version: "0.2.0.dev0"', 'version: "0.3.0.dev0"');
  const root03 = (version: string, list: string) =>
      `version: "${version}"\nname: retail\n${list}:\n  - name: orders\n` +
      `    source: ${BQ_TABLE}\n    primary_key: [order_id]\n    fields:\n` +
      `      - name: order_id\n` +
      `        expression: {sql: order_id, nonportable_dialects: [{dialect: BIGQUERY, expression: order_id}]}\n`;
  const ROOT_0_3_VANILLA = root03('0.3.0.dev0', 'datasets');
  const ROOT_0_3_GOOGLE = root03('0.3.0.dev0/google', 'entities');
  test.each([
    ['vanilla', ROOT_0_3_VANILLA, 'ossie', '0.3.0.dev0'],
    ['google', ROOT_0_3_GOOGLE, 'google', '0.3.0.dev0/google'],
  ] as const)('imports a %s 0.3.0 root file under --input first-party in its own flavor',
      async (_, input, flavor, version) => {
        const res = await importSemanticModelYaml(input, {flavor, strict: true});
        expect(res.errors).toEqual([]);
        const {content} = res.files[0];
        expect(loadModels(content).models[0].version).toBe(version);
        const again = await importSemanticModelYaml(content, {flavor, strict: true});
        expect(again.errors).toEqual([]);
        expect(again.files[0].content).toBe(content);
      });

  test('refuses wrapped 0.3.0 files and third-party 0.3.0/google files', async () => {
    for (const strict of [false, true]) {
      const wrapped = await importSemanticModelYaml(WRAPPED_0_3, {flavor: 'ossie', strict});
      expect(wrapped.errors).toEqual([
        "Document is a '0.3.0.dev0' file with a 'semantic_model' list; such a file holds its model " +
        "at the document root. Move the model's keys to the root in place of 'semantic_model'.",
      ]);
    }
    const thirdPartyVanilla = await importSemanticModelYaml(ROOT_0_3_VANILLA, {flavor: 'ossie', strict: false});
    expect(thirdPartyVanilla.errors).toEqual([]);
    const thirdPartyGoogle = await importSemanticModelYaml(ROOT_0_3_GOOGLE, {flavor: 'google', strict: false});
    expect(thirdPartyGoogle.errors).toEqual([
      "Document is a '0.3.0.dev0/google' model (written for kcmd); use '--input first-party' to import a first-party model.",
    ]);
  });

  // A quote, `[` or `{` left open is reported where the innermost one opens,
  // whether the file or a less-indented line ends it. Any other YAML error
  // keeps the place YAML gives.
  const HEAD = 'version: "0.3.0.dev0/google"\nname: retail\n';
  const ORDERS = `${HEAD}entities:\n  - name: orders\n`;
  test.each([
    ['a double quote past column 60',
     `${HEAD}sales_by_store_region_and_day_for_the_quarterly_finance_review: ` +
         '"Sales by store, region and day, for the quarterly review of every ' +
         'finance lead\n',
     'Missing closing "quote at line 3, column 65:\n\n…_day_for_the_' +
         'quarterly_finance_review: "Sales by store, region and day, for th…\n' +
         '                                        ^\n'],
    ['a single quote',
     `${HEAD}description: 'Sales by store\nentities: []\n`,
     "Missing closing 'quote at line 3, column 14:\n\ndescription: " +
         "'Sales by store\n             ^\n"],
    ['a flow sequence', `${HEAD}entities:\n  [orders, customers\n`,
     'Flow sequence in block collection must be sufficiently indented and ' +
         'end with a ] at line 4, column 3:\n\nentities:\n  ' +
         '[orders, customers\n  ^\n'],
    ['a flow mapping', `${HEAD}entities: []\nai_context: {a: x\n`,
     'Flow map in block collection must be sufficiently indented and end ' +
         'with a } at line 4, column 13:\n\nai_context: {a: x\n' +
         '            ^\n'],
    ['a quote inside a flow sequence',
     `${HEAD}entities: [orders, "customers\n`,
     'Missing closing "quote at line 3, column 20:\n\nentities: ' +
         '[orders, "customers\n                   ^\n'],
    ['a flow sequence a less-indented line ends',
     `${ORDERS}    primary_key: [id\n    fields: []\n`,
     'Flow sequence in block collection must be sufficiently indented and ' +
         'end with a ] at line 5, column 18:\n\n    primary_key: [id\n' +
         '                 ^\n'],
    ['a double quote its line ends',
     `${ORDERS}    description: "Sales\n    label: "Orders"\n`,
     'Missing closing "quote at line 5, column 18:\n\n    description: ' +
         '"Sales\n                 ^\n'],
    // With no final newline, YAML takes the escaped quote for the closing one
    // and reports the open `[`, so the message points at the `[`.
    ['a double quote that ends in an escaped quote',
     `${ORDERS}    tags: ["C:\\temp\\"`,
     'Flow sequence in block collection must be sufficiently indented and ' +
         'end with a ] at line 5, column 11:\n\n    tags: ["C:\\temp\\"\n' +
         '          ^\n'],
    ["a single quote that ends in ''", `${ORDERS}    tags: ['Sales ''Q1''`,
     'Flow sequence in block collection must be sufficiently indented and ' +
         "end with a ] at line 5, column 11:\n\n    tags: ['Sales ''Q1''\n" +
         '          ^\n'],
    ['a flow sequence closed by }', `${ORDERS}    tags: [a, b}\n`,
     'Flow sequence in block collection must be sufficiently indented and ' +
         'end with a ] at line 5, column 16:\n\n    tags: [a, b}\n' +
         '               ^\n'],
    ['no open quote or bracket',
     `${HEAD}entities: []\n  relationships: []\n`,
     'All mapping items must start at the same column at line 4, column ' +
         '1:\n\nentities: []\n  relationships: []\n^\n'],
    ['only a directive', '%YAML 1.2\n',
     'Missing directives-end indicator line at line 2, column 1:\n\n' +
         '%YAML 1.2\n\n^\n'],
  ])('reports YAML with %s', async (_, input, problem) => {
    expect((await importSemanticModelYaml(input, {})).errors).toEqual(
        [`Semantic model load error: could not parse input: ${problem}`]);
  });

  const MDX_ONLY = '{nonportable_dialects: [{dialect: MDX, expression: x}]}';
  // Abstract entity party, whose line ends with `line`, and its subtype person.
  const party = (line: string) =>
      `  - name: party\n    abstract: true\n${line}` +
      `  - name: person\n    extends: [party]\n    source: ${BQ_PREFIX}/tables/person\n` +
      `    primary_key: [id]\n    fields: [{name: id, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: id}]}}]\n`;
  // [what the input holds, the input, the flavor, the error under --input
  // first-party, which says what the input needs]. Without --input
  // first-party, import repairs vanilla inputs itself, and the file it writes
  // draws no such error.
  test.each([
    ['a dialect alias', ossieDoc().replace('dialect: BIGQUERY', 'dialect: GOOGLE_SQL'), 'google',
     "field 'orders.order_id': write dialect 'GOOGLE_SQL' as 'BIGQUERY'."],
    ['a PostgreSQL label on an AlloyDB table',
     ossieDoc({source: `${ALLOYDB_DB}/schemas/public/tables/orders`})
         .replace('dialect: BIGQUERY', 'dialect: PostgreSQL'),
     'google', "field 'orders.order_id': write dialect 'PostgreSQL' as 'ALLOYDB'."],
    ['an unsupported dialect',
     ossieDoc({fieldExpr: '{nonportable_dialects: [{dialect: BIGQUERY, expression: order_id}, {dialect: MDX, expression: x}]}'}),
     'google', "field 'orders.order_id': remove the entry for unsupported dialect 'MDX'."],
    ['a metric with no supported dialect',
     ossieDoc({extra: `metrics:\n  - {name: m, expression: ${MDX_ONLY}}\n`}), 'google',
     "metric 'm': 'expression' has no entry in a supported SQL dialect; add one."],
    ['a vanilla datatype in another casing', ossieDoc({extra: '        datatype: integer\n'}), 'ossie',
     "field 'orders.order_id': write datatype 'integer' as 'Integer'."],
    ['a lowercase Opaque', ossieDoc({extra: '        datatype: opaque\n'}), 'ossie',
     "field 'orders.order_id': remove datatype 'opaque'."],
    // A vanilla file requires 'expression' and 'source'.
    ['a vanilla field with no supported dialect',
     ossieDoc({fieldExpr: MDX_ONLY}), 'google',
     "field 'orders.order_id': 'expression' has no entry in a supported SQL dialect; add one."],
    ['a vanilla query-valued source', ossieDoc({source: '"SELECT * FROM sales.orders"'}), 'google',
     "dataset 'orders': source 'SELECT * FROM sales.orders' is a query; name a table."],
    ['a vanilla query-valued source on a dataset marked abstract',
     ossieDoc({source: '"SELECT * FROM sales.orders"'}).replace('primary_key: [order_id]', 'abstract: true'),
     'google', "dataset 'orders': source 'SELECT * FROM sales.orders' is a query; name a table."],
    ['an unanchored metric on vanilla',
     ossieDoc({extra: joined('oc', "metrics:\n  - {name: m, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: 'COUNT(*)'}]}}\n")}),
     'google',
     "metric 'm': its expression reaches no declared dataset; set 'entity' in a " +
     "GOOGLE nonportable_extensions block on the metric (or use version '0.3.0.dev0/google' and " +
     "set 'entity' on the metric), or scope its expression to one dataset."],
    ['a vanilla relationship description', ossieDoc({extra: joined('oc', '    description: d\n')}), 'ossie',
     "relationship 'oc': move 'description' into a GOOGLE nonportable_extensions block for '0.3.0.dev0'."],
    ['a vanilla relationship description beside a nonportable_extensions key with no value',
     ossieDoc({extra: joined('oc', '    description: d\n    ? nonportable_extensions\n')}), 'ossie',
     "relationship 'oc': move 'description' into a GOOGLE nonportable_extensions block for '0.3.0.dev0'."],
  ] as Array<[string, string, 'ossie'|'google', string]>)(
      'refuses %s under --input first-party with what the input needs',
      async (_, input, flavor, needed) => {
        const strict = await importSemanticModelYaml(input, {flavor, strict: true});
        expect(strict.files).toEqual([]);
        expect(strict.errors).toContain(needed);
        const repaired = await importSemanticModelYaml(input, {flavor});
        expect((await importSemanticModelYaml(repaired.files[0].content, {flavor, strict: true}))
                   .errors).not.toContain(needed);
      });

  // Google-flavor 0.3.0 files run only under --input first-party; each
  // repairable construct reports what the input needs as a strict error.
  test.each([
    ['a field of an abstract entity with no supported dialect',
     googleDoc({extra: party(`    fields: [{name: id, expression: ${MDX_ONLY}}]\n`)}),
     "field 'party.id': 'expression' has no entry in a supported SQL dialect; remove 'expression', " +
     "since a field of abstract entity 'party' takes none."],
    ['a query-valued source on an abstract entity',
     googleDoc({extra: party('    source: "SELECT * FROM sales.party"\n    fields: [{name: id}]\n')}),
     "entity 'party': source 'SELECT * FROM sales.party' is a query; remove 'source', since an " +
     'abstract entity has no table.'],
    ['a field with no supported dialect', googleDoc({fieldExpr: MDX_ONLY}),
     "field 'orders.order_id': 'expression' has no entry in a supported SQL dialect; add one."],
    ['a query-valued source', googleDoc({source: '"SELECT * FROM sales.orders"'}),
     "entity 'orders': source 'SELECT * FROM sales.orders' is a query; name a table."],
    ['an unanchored metric',
     googleDoc({extra: joined('oc', "metrics:\n  - {name: m, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: 'COUNT(*)'}]}}\n")}),
     "metric 'm': its expression reaches no declared entity; set 'entity' on " +
     'the metric, or scope its expression to one entity.'],
  ])('refuses %s in 0.3.0 Google flavor under --input first-party', async (_, input, needed) => {
    const strict = await importSemanticModelYaml(input, {flavor: 'google', strict: true});
    expect(strict.files).toEqual([]);
    expect(strict.errors).toContain(needed);
  });

  test(
      'returns a vanilla 0.3.0 model unchanged as a third-party file, and runs transpileModel in strict mode when requested',
      async () => {
        const rawVanilla = ossieDoc({
          fieldExpr:
              '{\n          nonportable_dialects: [{dialect: SNOWFLAKE, expression: " order_id "}]\n        }',
          extra:
              'metrics:\n  - name: total_orders\n    expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: \'COUNT("orders"."order_id")\'}]}\n',
        });
        const rawGoogle = googleDoc({
          fieldExpr:
              '{\n          nonportable_dialects: [{dialect: SNOWFLAKE, expression: " order_id "}]\n        }',
          extra:
              'metrics:\n  - name: total_orders\n    entity: orders\n    expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: \'COUNT("orders"."order_id")\'}]}\n',
        });
        const offRes = await importSemanticModelYaml(rawVanilla);
        const onStrictRes =
            await importSemanticModelYaml(rawGoogle, {strict: true, transpile: true});

        expect(offRes.ok).toBe(true);
        expect(offRes.files[0].content).toBe(rawVanilla);
        // Without translation, the double-quoted ANSI_SQL metric warns on load,
        // push cannot read its SQL or infer its dataset, and the BigQuery
        // table's vendor field warns once (filterReportedInlineNoTextWarnings
        // drops the duplicate load warning in 0.3.0).
        expect(offRes.warnings.map(w => w.split(/:| in /)[0])).toEqual([
          "metric 'total_orders'", "metric 'total_orders'",
          "field 'orders.order_id'", "metric 'total_orders'",
        ]);
        // On a Spanner table whose dialect no lookup read, the vendor field
        // warns and the metric's double-quoted names do not.
        const onSpanner = await importSemanticModelYaml(
            rawGoogle.replace(BQ_TABLE, SPANNER_TABLE), {strict: true});
        expect(onSpanner.errors).toEqual([]);
        expect(onSpanner.warnings).toEqual([
          "field 'orders.order_id': no 'SPANNER', 'POSTGRES' or 'ANSI_SQL' dialect, so the " +
              "Spanner table of entity 'orders' cannot run it",
        ]);
        expect(onStrictRes.ok).toBe(true);
        expect(onStrictRes.warnings).toEqual([
          "field 'orders.order_id': transpiled 'SNOWFLAKE' -> 'BIGQUERY'",
          "metric 'total_orders': transpiled 'ANSI_SQL' -> 'BIGQUERY'",
          "metric 'total_orders' in model 'retail' (retail): kcmd could not read its " +
              "'ANSI_SQL' SQL, so the fields that entry reads were not checked.",
        ]);
        const loaded = loadModels(onStrictRes.files[0].content).models[0];
        expect(loaded.entities[0].fields[0].dialects).toEqual([
          {dialect: 'SNOWFLAKE', expression: ' order_id '},
          {dialect: 'BIGQUERY', expression: 'order_id'},
        ]);
        expect(loaded.metrics[0].dialects).toEqual([
          {dialect: 'ANSI_SQL', expression: 'COUNT("orders"."order_id")'},
          {dialect: 'BIGQUERY', expression: 'COUNT(`orders`.`order_id`)'},
        ]);
      });

  test(
      'returns load errors and preserves warnings when transpile is enabled on a model that fails to load',
      async () => {
        const extra =
            `relationships:\n  - name: to_customers\n    from: orders\n    to: customers\n    from_columns: [order_id]\n    to_columns: [id]\n    description: "Each order belongs to one customer."\n`;
        const res =
            await importSemanticModelYaml(ossieDoc({extra}), {transpile: true});

        expect(res.ok).toBe(false);
        expect(res.files).toEqual([]);
        expect(res.warnings.some(w => w.includes('to_customers'))).toBe(true);
        expect(res.errors.some(e => e.includes('customers'))).toBe(true);
      });
});

// A profile field written only in Snowflake SQL gets a BIGQUERY entry when every
// table its profile binds is a BigQuery or BigLake table.
describe('profile translation', () => {
  const fieldExpr =
      '{nonportable_dialects: [{dialect: SNOWFLAKE, expression: "NVL(order_id, 0)"}]}';
  // Its Snowflake text spans two lines, which a profile file writes as a
  // block scalar.
  const SNOWFLAKE = 'NVL(o.order_id, 0)\n  * NVL(o.order_id, 1) * NVL(o.order_id, 2)';
  // The texts of order_id on `source`: SNOWFLAKE, and SPANNER on Spanner, as
  // push requires there.
  const textsOn = (source: string) => [
    {dialect: 'SNOWFLAKE' as const, expression: SNOWFLAKE},
    ...source === SPANNER_TABLE ? [{dialect: 'SPANNER' as const, expression: 'order_id'}] : [],
  ];
  // Profile prod, which binds orders to `source` and its order_id to textsOn.
  const prodOn = (source: string) => ({
    name: 'prod',
    entities: [{
      name: 'orders',
      source,
      primary_key: ['order_id'],
      fields: [{name: 'order_id', expression: {nonportable_dialects: textsOn(source)}}],
    }],
  });
  const PROD = prodOn(`${BQ_PREFIX}/tables/orders_prod`);
  const blockOf = (...profiles: object[]) =>
      `nonportable_extensions:\n  - vendor_name: GOOGLE\n    data:\n${
          yaml.stringify({profiles}, {lineWidth: 0}).replace(/^/gm, '      ')}`;
  const fileOf = (profile: object) =>
      ({fileName: 'retail.profile.prod.yaml', content: yaml.stringify(profile)});
  const block = blockOf(PROD);
  const prodFile = fileOf(PROD);
  // Push reads a profile file without its actions, so a malformed one does not
  // stop translation.
  const withActions = {
    ...prodFile,
    content: yaml.stringify({...PROD, actions: [{drop: {target: 'x'}}]}),
  };
  const strict = {strict: true, transpile: true};
  const ossie = {...strict, flavor: 'ossie' as const};
  const google = {...strict, flavor: 'google' as const};
  const sfEntry = 'projects/acme/locations/us/entryGroups/sf/entries/orders';
  const bigLake =
      'biglake.googleapis.com/projects/acme/catalogs/c/namespaces/n/tables/orders';

  // [label, input, options, translated]
  test.each([
    ['translates a GOOGLE block profile, written back into the block',
     ossieDoc({extra: block}), ossie, true],
    ['translates each BigQuery GOOGLE block profile, written back into the block',
     ossieDoc({extra: blockOf({...PROD, name: 'dev'}, PROD, {...prodOn(SPANNER_TABLE), name: 'ops'})}), ossie, true],
    ['translates a GOOGLE block profile, written as a profile file',
     ossieDoc({fieldExpr, extra: block}), google, true],
    ['translates a profile file, written into the vanilla model file', googleDoc({fieldExpr}),
     {...ossie, profileFiles: [prodFile]}, true],
    ['translates a profile file with a malformed action, written beside the Google model file',
     googleDoc({fieldExpr}), {...google, profileFiles: [withActions]}, true],
    ['translates a BigLake profile file', googleDoc({fieldExpr}),
     {...google, profileFiles: [fileOf(prodOn(bigLake))]}, true],
    ['skips a Snowflake profile file', googleDoc({fieldExpr}),
     {...google, profileFiles: [fileOf(prodOn(sfEntry))]}, false],
    ['skips a Spanner GOOGLE block profile, written as a profile file',
     ossieDoc({fieldExpr, extra: blockOf(prodOn(SPANNER_TABLE))}), google, false],
  ])('%s', async (_, input, opts, translated) => {
    const res = await importSemanticModelYaml(input, opts);
    expect(res.errors).toEqual([]);
    const written = res.files.length > 1 ?
        loadProfileFile(res.files[1].content, 'prod', {skipActions: true}) :
        loadModels(res.files[0].content).models[0].profiles!.find(p => p.name === 'prod')!;
    const bigQuery = {
      dialect: 'BIGQUERY' as const,
      expression: 'COALESCE(o.order_id, 0) * COALESCE(o.order_id, 1) * COALESCE(o.order_id, 2)',
    };
    expect(written.entities[0].fields![0].dialects).toEqual([
      ...textsOn(written.entities[0].source!), ...translated ? [bigQuery] : [],
    ]);
    expect(res.warnings.filter(w => w.startsWith("profile 'prod': field"))).toEqual(translated ? [
      "profile 'prod': field 'orders.order_id': transpiled 'SNOWFLAKE' -> 'BIGQUERY'",
    ] : []);
    expect(res.warnings).not.toContain("Converted 'retail.profile.prod.yaml' to YAML.");
  });

  test.each([
    [
      'ignores abstract and unknown entities on Snowflake beside a concrete BigQuery entity',
      {entities: [
        {name: 'orders', dataSource: BQ_TABLE, keys: ['order_id'], fields: []},
        {name: 'party', abstract: true, dataSource: '', keys: [], fields: []},
      ]},
      [
        {name: 'orders', source: `${BQ_PREFIX}/tables/orders_prod`},
        {name: 'party', source: sfEntry},
        {name: 'ghost', source: sfEntry},
      ],
      ['BIGQUERY' as const],
    ],
    [
      'returns no targets when concrete entities span BigQuery and Snowflake',
      {entities: [
        {name: 'orders', dataSource: BQ_TABLE, keys: ['order_id'], fields: []},
        {name: 'items', dataSource: BQ_TABLE, keys: ['order_id'], fields: []},
      ]},
      [
        {name: 'orders', source: `${BQ_PREFIX}/tables/orders_prod`},
        {name: 'items', source: sfEntry},
      ],
      [],
    ],
    [
      'ignores a rejected Spanner resource URI beside a concrete BigQuery entity',
      {entities: [
        {name: 'orders', dataSource: BQ_TABLE, keys: ['order_id'], fields: []},
        {name: 'items', dataSource: BQ_TABLE, keys: ['order_id'], fields: []},
      ]},
      [
        {name: 'orders', source: `${BQ_PREFIX}/tables/orders_prod`},
        {name: 'items', source: `//${SPANNER_TABLE}`},
      ],
      ['BIGQUERY' as const],
    ],
    [
      'returns no targets when the only entity uses a BigQuery Knowledge Catalog name',
      {entities: [
        {name: 'orders', dataSource: BQ_TABLE, keys: ['order_id'], fields: []},
      ]},
      [{name: 'orders', source: 'bigquery:acme.sales.orders_prod'}],
      [],
    ],
  ])('profileTranspileTargets %s', (_, model, entities, targets) => {
    expect(profileTranspileTargets({name: 'prod', entities, relationships: []}, model))
        .toEqual({targets, unread: []});
  });

  test('writes only the translated entry into a 0.3.0 GOOGLE object block beside another vendor\'s block', async () => {
    const extra = (dialects: string) => `nonportable_extensions:\n  - vendor_name: GOOGLE\n    data:\n` +
        `      profiles:\n        - name: prod\n          entities:\n            - name: orders\n` +
        `              source: ${BQ_PREFIX}/tables/orders_prod\n              primary_key: [order_id]\n` +
        `              fields:\n                - name: order_id\n                  expression:\n` +
        `                    nonportable_dialects:\n${dialects}` +
        `  - vendor_name: ACME\n    data: {x:   1}\n`;
    const sfLine = '                      - {dialect: SNOWFLAKE, expression: "NVL(order_id, 0)"}\n';
    const bqLine = '                      - dialect: BIGQUERY\n                        expression: COALESCE(order_id, 0)\n';
    const res = await importSemanticModelYaml(ossieDoc({extra: extra(sfLine)}), ossie);
    expect(res.errors).toEqual([]);
    expect(res.files[0].content).toBe(ossieDoc({extra: extra(sfLine + bqLine)}));
  });

  // A profile file that changes is written as YAML, as a model file is. One
  // that does not change stays as written. Each warning names its file.
  test.each([
    ['a BigQuery', PROD, true],
    ['a Snowflake', prodOn(sfEntry), false],
  ])('reports writing %s JSON profile file as YAML only when it changes', async (_, profile, translated) => {
    const model = JSON.stringify(yaml.parse(googleDoc({fieldExpr})));
    const res = await importSemanticModelYaml(model, {
      ...google, fileName: 'retail.yaml',
      profileFiles: [{fileName: 'retail.profile.prod.yaml', content: JSON.stringify(profile)}],
    });
    expect(res.errors).toEqual([]);
    expect(res.warnings.filter(w => w.startsWith('Converted '))).toEqual([
      "Converted 'retail.yaml' to YAML.",
      ...translated ? ["Converted 'retail.profile.prod.yaml' to YAML."] : [],
    ]);
    expect(res.files[1].content.startsWith('name: prod\n')).toBe(translated);
  });

  test('names a profile file that does not parse', async () => {
    const res = await importSemanticModelYaml(googleDoc(), {
      strict: true, flavor: 'google', fileName: 'retail.yaml',
      profileFiles: [{fileName: 'retail.profile.prod.yaml', content: 'name: [prod\n'}],
    });
    expect(res.errors).toEqual([expect.stringContaining(
        "Profile file 'retail.profile.prod.yaml' does not parse: ")]);
    expect(res.warnings).toEqual([]);
  });

  // A model with entities orders and items, and a profile file that binds
  // items before orders, and orders' total and order_id each to the text after
  // its `expression:`.
  const model = googleDoc({
    extra: '      - name: total\n        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: total}]}\n' +
        `  - name: items\n    source: ${BQ_PREFIX}/tables/items\n` +
        '    primary_key: [id]\n    fields:\n      - name: id\n' +
        '        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: id}]}\n',
  });
  const profileFile = (total: string, orderId: string) =>
      `name: prod\nentities:\n  - name: items\n    source: ${BQ_PREFIX}/tables/items_prod\n` +
      '    primary_key: [id]\n    fields: [{name: id, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: id}]}}]\n' +
      `  - name: orders\n    source: ${BQ_PREFIX}/tables/orders_prod\n` +
      '    primary_key: [order_id]\n    fields: # bound fields\n' +
      `      - name: total\n        expression:\n          nonportable_dialects:\n            - dialect: ANSI_SQL\n              expression: ${total}\n` +
      `      - name: order_id\n        expression:${orderId}\n`;
  const SF = '{dialect: SNOWFLAKE, expression: "NVL(order_id, 0)"}';
  const BQ = '{dialect: BIGQUERY, expression: "COALESCE(order_id, 0)"}';
  const BLOCK = '\n          nonportable_dialects:\n            - dialect: SNOWFLAKE # as written\n' +
      '              expression: NVL(order_id, 0)';
  const SINGLE = "'CONCAT(total, '' x'')'";
  // The start of an expression whose nonportable_dialects list has a comment of two lines.
  const COMMENTED = '\n          # Snowflake only,\n          # for now\n          nonportable_dialects:';
  // An entry that writes expression before dialect, quoted and commented.
  const REVERSED = '\n          nonportable_dialects:\n            # Snowflake only\n' +
      "            - expression: 'NVL(order_id, 0)' # fallback to 0\n" +
      '              dialect: SNOWFLAKE # source warehouse';
  // A blank line after every line, and a comment inside a flow expression over
  // several lines. Import writes that expression again in block style, without
  // the comment.
  const FLOW = ` {\n          nonportable_dialects: [  # Snowflake only\n` +
      `            ${SF}\n          ]\n        }`;
  const BLANKS = profileFile('total', FLOW).replaceAll('\n', '\n\n');
  // The texts of each field of orders in profile file `text`.
  const texts = (text: string) =>
      loadProfileFile(text, 'prod').entities[1].fields!.map(f => f.dialects);

  // [label, input, output]
  test.each([
    ['a folded block scalar and a commented block expression',
     profileFile('>-\n                total\n                + 1', BLOCK),
     profileFile('>-\n                total\n                + 1', `${BLOCK}
            - dialect: BIGQUERY
              expression: COALESCE(order_id, 0)`)],
    ['a double-quoted string with a line break',
     profileFile(`"CONCAT(total, 'a long enough text')\\n  || 'x'"`, ` {nonportable_dialects: [${SF}]}`),
     profileFile(`"CONCAT(total, 'a long enough text')\\n  || 'x'"`,
                 ` {nonportable_dialects: [${SF}, ${BQ}]}`)],
    ['a blank line at each position and a comment inside a flow expression', BLANKS,
     BLANKS.replace(FLOW.replaceAll('\n', '\n\n'), '\n          nonportable_dialects:\n' +
         '            - dialect: SNOWFLAKE\n              expression: "NVL(order_id, 0)"\n' +
         '            - dialect: BIGQUERY\n              expression: COALESCE(order_id, 0)')],
    ['an entry that writes expression before dialect', profileFile('total', REVERSED),
     profileFile('total', `${REVERSED}
            - dialect: BIGQUERY
              expression: COALESCE(order_id, 0)`)],
    ['CRLF line endings and a single-quoted string',
     profileFile(SINGLE, `${COMMENTED} [${SF}]`).replaceAll('\n', '\r\n'),
     profileFile(SINGLE, `${COMMENTED} [${SF}, ${BQ}]`).replaceAll('\n', '\r\n')],
  ])('writes a profile file with %s as it writes the model file', async (_, input, output) => {
    const res = await importSemanticModelYaml(model, {
      ...google, profileFiles: [{fileName: 'retail.profile.prod.yaml', content: input}],
    });
    expect(res.files[1].content).toBe(output);
    const [total, orderId] = texts(input);
    expect(texts(res.files[1].content)).toEqual(
        [total, [...orderId!, {dialect: 'BIGQUERY', expression: 'COALESCE(order_id, 0)'}]]);
  });
});

// Import checks each profile it writes as push does, and reports what push
// rejects in push's words: an error under --input first-party and a warning
// otherwise. A profile file stays as written.
describe('profile checks', () => {
  type Profile = Record<string, unknown>;
  const ansiExpr = (expression: string) =>
      ({nonportable_dialects: [{dialect: 'ANSI_SQL', expression}]});
  const PG = {name: 'pg', entities: [{
    name: 'orders', source: `${BQ_PREFIX}/tables/orders_prod`, primary_key: ['order_id'],
    fields: [{name: 'order_id', expression: ansiExpr('order_id')}],
  }]};
  const orders = (more: object) => [{...PG, entities: [{...PG.entities[0], ...more}]}];
  const also = (name: string) => [{...PG, entities: [...PG.entities, {name, source: BQ_TABLE}]}];
  const block = (ps: Profile[]) =>
      `nonportable_extensions:\n  - vendor_name: GOOGLE\n    data:\n${
          yaml.stringify({profiles: ps}, {lineWidth: 0}).replace(/^/gm, '      ')}`;
  // First-party sibling profile files match the model name (`retail`);
  // GOOGLE-block paths keep `sales.yaml` to verify strict file labeling.
  const files = (ps: Profile[], stem = 'retail') =>
      ps.map(p => ({fileName: `${stem}.profile.${p.name ?? 'pg'}.yaml`, content: yaml.stringify(p)}));
  const google = googleDoc({extra: '  - name: party\n    abstract: true\n'});
  const strict = {strict: true, fileName: 'sales.yaml'};
  const strictProfile = {strict: true, fileName: 'retail.yaml'};
  // Where a message says profile pg is: the document that holds the model and
  // the label of pg's errors. `word` is what that document calls an entity.
  type At = {doc: string; label: string; word: string};
  // [path, its input and options for profiles ps, the document and label a
  // message names, whether the path keeps a Google model's profile files].
  const PATHS: Array<[string, (ps: Profile[]) => [string, any], string, string, boolean]> = [
    ['a GOOGLE block, to ossie', ps => [ossieDoc({extra: block(ps)}), {...strict, flavor: 'ossie'}], 'sales', 'sales.yaml', false],
    ['a GOOGLE block, to google', ps => [ossieDoc({extra: block(ps)}), {...strict, flavor: 'google'}], 'sales', 'sales.yaml', false],
    ['a profile file, to ossie', ps => [googleDoc(), {...strictProfile, flavor: 'ossie', profileFiles: files(ps)}], 'retail', 'retail.profile.pg.yaml', false],
    ['a profile file, to google', ps => [google, {...strictProfile, flavor: 'google', profileFiles: files(ps)}], 'retail', 'retail.profile.pg.yaml', true],
  ];
  // Push's error about pg, labeled `label`, binding orders to 'orders', in a
  // model that calls an entity a `word`.
  const badSource = (label: string, word = 'entity') => `[${label}] profile 'pg': ${word} 'orders': bare table name 'orders' is not a valid source. Write the table's GCP resource name instead, for example:\n  source: bigquery.googleapis.com/projects/<project>/datasets/<dataset>/tables/orders`;
  // [problem, profiles, push's message, whether only a kept profile file
  // reaches it]. A double-quoted name gets push's warning on every path.
  const PROBLEMS: Array<[string, Profile[], ((at: At) => string)|undefined, boolean]> = [
    ['nothing', [PG], undefined, false],
    ['nothing for a profile named profile', [{...PG, name: 'profile'}], undefined, true],
    ['no name', [(({name: _, ...rest}) => rest)(PG)],
     at => `Profile file '${at.label}' declares no name; add 'name: pg'.`, true],
    ['names that differ only in letter case', [PG, {...PG, name: 'PG'}],
     at => `Profile files '${at.doc}.profile.pg.yaml' and '${at.doc}.profile.PG.yaml' name the ` +
         'same profile; profile names are unique ignoring case.', true],
    ['an unknown entity', also('ghost'),
     at => `[${at.label}] profile 'pg': ${at.word} 'ghost' is not in the logical model`, false],
    ['an abstract entity', also('party'),
     at => `[${at.label}] profile 'pg': entity 'party' is abstract, so a profile cannot bind it`, true],
    ['a bad source', orders({source: 'orders'}), at => badSource(at.label, at.word), false],
    ['a field reference', orders({fields: [{name: 'order_id', expression: ansiExpr('orders.nope')}]}),
     at => `[${at.label}] profile 'pg': field 'orders.order_id' references 'orders.nope' in its ` +
         `'ANSI_SQL' expression; a field expression reads columns of its own ${at.word}'s table ` +
         "without qualifying them with 'orders.'", false],
    ['the reserved name', [{...PG, name: 'default'}],
     at => `Profile file '${at.doc}.profile.default.yaml' has profile name 'default', which ` +
         `is reserved for the inline bindings in '${at.doc}.yaml'; remove it.`, true],
    ['a name that breaks the naming rule', [{...PG, name: '1x'}],
     at => `Profile file '${at.doc}.profile.1x.yaml' has profile name '1x'; a profile name is ` +
         'a letter followed by letters, digits, underscores and hyphens.', true],
    ['a bad profile filename after an earlier profile with no name',
     [(({name: _, ...rest}) => rest)(PG), {...PG, name: 'z$'}],
     at => `Profile file '${at.doc}.profile.z$.yaml' has profile name 'z$'; a profile name is ` +
         'a letter followed by letters, digits, underscores and hyphens.', true],
    ['a double-quoted name', orders({fields: [{name: 'order_id', expression: ansiExpr('"Order ID"')}]}),
     at => `profile 'pg': [${at.doc}] field 'orders.order_id': BigQuery reads "Order ID" in its ` +
         "'ANSI_SQL' expression as text; if you meant a column, give it a 'BIGQUERY' expression " +
         'that names the column, in backticks if it needs quoting', false],
  ];

  test.each(PROBLEMS.flatMap(([problem, profiles, message, keptOnly]) => PATHS.flatMap(
      ([path, build, doc, label, kept]) => {
        const [input, opts] = build(profiles);
        const word = input.includes('/google') ? 'entity' : 'dataset';
        return !keptOnly || kept ?
            [[problem, path, input, opts, message?.({doc, label, word})]] : [];
      })))(
      'reports %s in %s', async (problem, __, input, opts, message) => {
        const res = await importSemanticModelYaml(input, opts);
        const warned = problem === 'a double-quoted name';
        expect(res.errors).toEqual(!warned && message ? [message] : []);
        expect(res.warnings).toEqual(warned && message ? [message] : []);
      });

  // A Google model of `orders` on `source`, with `more` after its key field.
  const ansiInline = (expr: string) => `{nonportable_dialects: [{dialect: ANSI_SQL, expression: ${expr}}]}`;
  const model = (more: string, source = BQ_TABLE) => googleDoc({
    source, fieldExpr: ansiInline('order_id'), extra: more,
  });
  const vanillaModel = (more: string, source = BQ_TABLE) => ossieDoc({
    source, fieldExpr: ansiInline('order_id'), extra: more,
  });
  const KEYED = `    primary_key: [order_id]\n    fields:\n      - {name: order_id, expression: ${ansiInline('order_id')}}\n`;
  const pg = (body: string) => [{fileName: 'retail.profile.pg.yaml', content:
      `name: pg\nentities:\n  - name: orders\n    source: ${BQ_PREFIX}/tables/orders_prod\n${body}`}];
  // The warning about `names`, "Order Amount" unless given, in a field, or with
  // `metric` in a metric.
  const READS = (database: string, dialect: string, metric = false, names = '"Order Amount"') =>
      `${database} reads ${names} in its 'ANSI_SQL' expression as text; ` + (metric ?
          `if you meant a field, give it a '${dialect}' expression that names it as ` +
              "'<entity>.<field>'" :
          names.includes(' and ') ?
              `if you meant columns, give it a '${dialect}' expression that names each column, ` +
                  'in backticks if it needs quoting' :
              `if you meant a column, give it a '${dialect}' expression that names the column, ` +
                  'in backticks if it needs quoting');
  const AMOUNT = (expr: string) => `      - {name: amount, expression: ${expr}}\n`;
  const UNBOUND = model('').replace(/ +source: .*\n/, '');
  // A Cloud SQL for MySQL table, whose dialect only a lookup gives.
  const MYSQL = (t: string) =>
      `cloudsql.googleapis.com/projects/acme/locations/us-central1/instances/i/databases/app/tables/${t}`;
  // Entity customers, on a BigQuery table.
  const CUSTOMERS_BQ = `  - name: customers\n    source: ${BQ_PREFIX}/tables/customers\n` +
      `    primary_key: [id]\n    fields:\n      - {name: id, expression: ${ansiInline('id')}}\n`;
  // Profile pg, binding orders and then customers to `sources`.
  const pgOn = (...sources: string[]) => [{fileName: 'retail.profile.pg.yaml', content:
      'name: pg\nentities:\n' + [['orders', 'order_id'], ['customers', 'id']].map(([e, key], i) =>
          `  - name: ${e}\n    source: ${sources[i]}\n    primary_key: [${key}]\n` +
          `    fields:\n      - {name: ${key}, expression: ${ansiInline(key)}}\n`).join('')}];
  // [label, model, profile files, errors, warnings, the lookup, if any]. The
  // lookup is a rest parameter, since bun passes a done callback to a named
  // parameter that a row leaves out.
  test.each([
    ['reads no ANSI_SQL text of a profile whose tables only a lookup gives the dialect of',
     model(`      - {name: x}\n      - {name: y, expression: ${ansiInline(`'"orders"."x"'`)}}\n`),
     [{fileName: 'retail.profile.pg.yaml', content: `name: pg\nentities:\n  - name: orders\n` +
       `    source: ${MYSQL('orders')}\n    primary_key: [order_id]\n    fields:\n` +
       `      - {name: order_id, expression: ${ansiInline(`'"orders"."order_no"'`)}}\n    fields_exclude: [x]\n`}],
     [], [`field 'orders.y': ${READS('BigQuery', 'BIGQUERY', false, '"orders" and "x"')}`,
          `profile 'pg': [retail] field 'orders.order_id': ${READS('MySQL', 'MYSQL', false, '"orders" and "order_no"')}`,
          `profile 'pg': [retail] field 'orders.y': ${READS('MySQL', 'MYSQL', false, '"orders" and "x"')}`,
          "field 'orders.y' in model 'retail' (retail): kcmd could not read its SQL, so the " +
          'fields it reads were not checked.']],
    ['reads no ANSI_SQL text of a model whose tables only a lookup gives the dialect of',
     googleDoc({source: MYSQL('orders'), fieldExpr: ansiInline(`'"t"."order_id"'`), extra:
         `  - name: items\n    extends: [orders]\n    source: ${MYSQL('items')}\n` +
         `    primary_key: [order_id]\nmetrics:\n  - {name: m, expression: ${ansiInline("'COUNT(items.order_id)'")}}\n`}),
     [], [], ['orders', 'items'].map(e =>
         `field '${e}.order_id': ${READS('MySQL', 'MYSQL', false, '"t" and "order_id"')}`)],
    ['warns once about a model field that a valid profile inherits',
     model(AMOUNT(ansiInline(`'"Order Amount"'`))), pg(KEYED), [],
     [`field 'orders.amount': ${READS('BigQuery', 'BIGQUERY')}`]],
    ['gives no warning about a profile push rejects',
     model(AMOUNT(ansiInline('amount'))),
     pg(`    primary_key: [ghost]\n    fields:\n      - {name: order_id, expression: ${ansiInline('order_id')}}\n${AMOUNT(ansiInline(`'"Order Amount"'`))}`),
     ["[retail.profile.pg.yaml] profile 'pg': entity 'orders': primary_key names 'ghost', " +
      "which is not a field of 'orders'; keys and join columns name fields"], []],
    ['warns about a double-quoted name in a profile\'s metric',
     model(`metrics:\n  - {name: total, entity: orders, expression: ${ansiInline(`'COUNT("Order Amount")'`)}}` + '\n',
           SPANNER_TABLE), pg(KEYED), [],
     [`profile 'pg': [retail] metric 'total': ${READS('BigQuery', 'BIGQUERY', true)}`]],
    ['reports a model field with no text for its table',
     model(AMOUNT('{nonportable_dialects: [{dialect: SNOWFLAKE, expression: amount}]}')), [],
     [],
     ["field 'orders.amount' in model 'retail' (sales) has no expression for BIGQUERY or " +
      "ANSI_SQL, and the model file binds entity 'orders' to a BIGQUERY source; give it one, or " +
      "add one with 'kcmd import <file> --input first-party --flavor google --transpile'."]],
    ['warns about a model field with no text for a MySQL table read from its name',
     model(AMOUNT('{nonportable_dialects: [{dialect: SNOWFLAKE, expression: amount}]}'), MYSQL('orders')), [],
     [], ["field 'orders.amount': no 'MYSQL' or 'ANSI_SQL' dialect, so the MYSQL table of " +
          "entity 'orders' cannot run it"]],
    ['warns about a model field with no text for a Cloud SQL table import cannot read',
     model(AMOUNT('{nonportable_dialects: [{dialect: SNOWFLAKE, expression: amount}]}'),
           `${CLOUDSQL_PREFIX}/tables/orders`), [],
     [], ["field 'orders.amount': no 'POSTGRES', 'SQLSERVER' or 'ANSI_SQL' dialect, so the " +
          "Cloud SQL table of entity 'orders' cannot run it"]],
    ["reports once a deployment's error that both its checks give",
     model(AMOUNT(ansiInline('amount')) + `deployments: [{name: g, target: ${BQ_PREFIX}/propertyGraphs/g, profile: pg}]\n` +
           `metrics:\n  - {name: total, entity: orders, expression: ${ansiInline('SUM(amount)')}}\n`, MYSQL('orders')),
     pg(KEYED + AMOUNT(ansiInline('amount'))),
     ["metric 'total' in model 'retail' (retail, deployment 'g'): 'amount' must be written as " +
      "'entity.field'; a metric reads fields, never columns."], []],
    ['reports a field that reads the column of the entity it is inherited from',
     model(`  - name: items\n    extends: [orders]\n    source: ${BQ_PREFIX}/tables/items\n    primary_key: [order_id]\n`), [],
     ["entity 'items' in model 'retail' (sales): field 'order_id' is inherited from 'orders', " +
      "whose expression reads column 'order_id' of that entity's table; restate it with an " +
      "expression for this entity's table."], []],
    ["warns that the model file's own bindings leave an entity unbound, beside a profile",
     UNBOUND, pg(KEYED), [],
     ["model 'retail' (retail) has an unbound 'default' profile: the model file leaves entity " +
      "'orders' without a source. It cannot be queried through 'default'."]],
    ["warns that the model file's own bindings leave an entity unbound, with no profile",
     UNBOUND, [], [],
     ["model 'retail' (sales) is non-executable: the model file leaves entity 'orders' without " +
      'a source, and the model declares no named profile. It cannot be queried until it is bound.']],
    ["warns about a profile's table it cannot read, and accepts it beside a table of its database",
     model(CUSTOMERS_BQ),
     pgOn(`${CLOUDSQL_PREFIX}/tables/orders`, `${CLOUDSQL_PREFIX}/tables/customers`),
     [], [expect.stringContaining(
         `[retail.profile.pg.yaml] source '${CLOUDSQL_PREFIX}/tables/customers' names no table`)],
     // The entry of orders names PostgreSQL, and the entry of customers answers 403.
     (texts: string[]) => sourceDialects(texts, {
       lookupEntry: async (_p, _l, name) => name.endsWith('/customers') ? entryDenied(name) :
           {status: 200, result: {entryType: 'projects/p/locations/global/entryTypes/cloudsql-postgresql-table'}},
     })],
    ["refuses a profile's BigQuery table beside a Cloud SQL table it cannot read",
     model(CUSTOMERS_BQ), pgOn(`${CLOUDSQL_PREFIX}/tables/orders`, `${BQ_PREFIX}/tables/customers`),
     ["[retail.profile.pg.yaml] profile 'pg' binds entities in more than one database " +
      "('customers', 'orders'); a profile reads from one system a single query can reach"],
     [expect.stringContaining(`[retail.profile.pg.yaml] source '${CLOUDSQL_PREFIX}/tables/orders' names no`)],
     (texts: string[]) => sourceDialects(texts, {lookupEntry: async (_p, _l, name) => entryDenied(name)})],
  ] as Array<[string, string, Array<{fileName: string; content: string}>, string[], string[], any?]>)(
      '%s', async (_, input, profileFiles, errors, warnings, ...[readDialects]) => {
        const res = await importSemanticModelYaml(
            input, {...(profileFiles.length ? strictProfile : strict), flavor: 'google', profileFiles, readDialects});
        expect(res.errors).toEqual(errors);
        expect(res.warnings).toEqual(warnings);
      });

  // [options, the source of orders in the model file, sibling profile files,
  // the label of the message about the table import cannot read]. The model
  // file defaults to `raw.yaml` (declaring model `retail`), and `pgFile`
  // defaults to `raw.profile.pg.yaml`. With `vanilla`, the input is a
  // 0.3.0.dev0 document, so import reads no profile file beside it. Under
  // `strict` with `raw.yaml`, a profile file rule fails, so import looks up
  // none of its tables, as push does. With no label, import looks up no table.
  const pgFile = (source: string, fileName = 'raw.profile.pg.yaml') =>
      pgOn(source, `${BQ_PREFIX}/tables/customers`).map(f => ({...f, fileName}));
  test.each([
    [{strict: true, fileName: 'retail.yaml'}, CUSTOMERS_BQ, pgFile(`${CLOUDSQL_PREFIX}/tables/orders`, 'retail.profile.pg.yaml'), '[retail.profile.pg.yaml]'],
    [{strict: true}, CUSTOMERS_BQ, pgFile(`${CLOUDSQL_PREFIX}/tables/orders`), undefined],
    [{vanilla: true}, CUSTOMERS_BQ, pgFile(`${CLOUDSQL_PREFIX}/tables/orders`), undefined],
    [{vanilla: true}, `${CLOUDSQL_PREFIX}/tables/orders`, [], '[retail]'],
    [{strict: true}, `${CLOUDSQL_PREFIX}/tables/orders`, [], '[raw]'],
  ] as Array<[{vanilla?: boolean; strict?: boolean; fileName?: string}, string, Array<{fileName: string; content: string}>, string|undefined]>)(
      'labels a table it cannot read by the file push would name, with %o',
      async ({vanilla, fileName = 'raw.yaml', ...opts}, inModel, profileFiles, label) => {
        const google = inModel === CUSTOMERS_BQ ? model(CUSTOMERS_BQ) : model('', inModel);
        const input = vanilla ?
            google.replace('0.3.0.dev0/google', '0.3.0.dev0').replace('\nentities:\n', '\ndatasets:\n') :
            google;
        const looked: string[] = [];
        const res = await importSemanticModelYaml(input, {
          flavor: 'google', fileName, profileFiles, ...opts,
          readDialects: texts => sourceDialects(texts, {lookupEntry: async (_p, _l, name) => {
            looked.push(name);
            return entryDenied(name);
          }}),
        });
        expect(res.warnings.filter(w => w.includes(' names no table')).map(w => w.split(' source ')[0]))
            .toEqual(label ? [label] : []);
        expect(looked.length > 0).toBe(label !== undefined);
      });

  // --input first-party refuses the datatype this input needs repaired, so
  // the hint names the command that imports it as another product's file.
  test('a third-party import hints at the command that imports the same file, which adds the text', async () => {
    const input = ossieDoc({
      fieldExpr: '{nonportable_dialects: [{dialect: SNOWFLAKE, expression: order_id}]}',
      extra: '        datatype: integer\n',
    });
    expect((await importSemanticModelYaml(input, {flavor: 'ossie'})).warnings).toContain(
        "field 'orders.order_id' in model 'retail' (retail) has no expression for BIGQUERY or " +
        "ANSI_SQL, and the model file binds dataset 'orders' to a BIGQUERY source; give it one, " +
        "or add one with 'kcmd import <file> --flavor ossie --transpile'.");
    const followed = await importSemanticModelYaml(input, {flavor: 'ossie', transpile: true});
    expect(followed.ok).toBe(true);
    expect(followed.warnings.join('\n')).not.toContain('has no expression');
  });

  // Push's lookup, reading each Cloud SQL or third-party entry as `entry` and
  // each Spanner database's dialect as `spanner`. Without them, each read gets
  // a 403.
  const lookup = ({entry, spanner}: {entry?: object; spanner?: string}) =>
      (texts: string[]) => sourceDialects(texts, {
        lookupEntry: async (_p, _l, name) => entry ? {status: 200, result: entry} : entryDenied(name),
      }, {spanner: {getDatabase: async () => spanner ?
          {status: 200, result: {databaseDialect: spanner}} : {status: 403, message: 'Permission denied.'}}});
  const SNOWFLAKE_ENTRY = 'projects/acme/locations/us/entryGroups/sf/entries/orders';
  const SQLSERVER = lookup({entry: {entryType: 'projects/p/locations/global/entryTypes/cloudsql-sqlserver-table'}});
  // Push's warning for undeployed field amount in 0.3.0, in the model file
  // `doc`, on a `dialect` table.
  const NO_TEXT = (dialect: string) => (doc: string) =>
      `field 'orders.amount' in model 'retail' (${doc}) has no expression for ${dialect} or ` +
      `ANSI_SQL, and the model file binds entity 'orders' to a ${dialect} source; give it one.`;
  const SKIPPED = 'Import skipped the checks that need its dialect.';
  // Entity customers, on a second table in the same database as the table `orders`.
  const customers = (orders = SPANNER_TABLE) => '  - name: customers\n' +
      `    source: ${orders.replace(/orders$/, 'customers')}\n` +
      `    primary_key: [id]\n    fields:\n      - {name: id, expression: ${ansiInline('id')}}\n`;
  // [label, source, the dialect of amount's one text, the lookup, push's
  // refusal, other warnings]. In 0.3.0 undeployed missing-text checks warn;
  // lookup entry refusals error under --input first-party and warn otherwise.
  test.each([
    ['warns on a POSTGRES field on a GoogleSQL Spanner database',
     SPANNER_TABLE, 'POSTGRES', lookup({spanner: 'GOOGLE_STANDARD_SQL'}), undefined, NO_TEXT('SPANNER')],
    ['accepts a POSTGRES field on a PostgreSQL-dialect Spanner database',
     SPANNER_TABLE, 'POSTGRES', lookup({spanner: 'POSTGRESQL'}), undefined, () => []],
    ['warns on a POSTGRES field on a Cloud SQL for SQL Server table',
     `${CLOUDSQL_PREFIX}/tables/orders`, 'POSTGRES', SQLSERVER, undefined, NO_TEXT('SQLSERVER')],
    ['warns on a POSTGRES field on a Snowflake table',
     SNOWFLAKE_ENTRY, 'POSTGRES', lookup({entry: {fullyQualifiedName: 'snowflake:acme.retail.public.orders'}}),
     undefined, NO_TEXT('SNOWFLAKE')],
    ['refuses an entry that gives no dialect, as push does',
     SNOWFLAKE_ENTRY, 'SNOWFLAKE', lookup({entry: {}}),
     (doc: string) => `[${doc}] source '${SNOWFLAKE_ENTRY}': kcmd cannot tell the table's SQL ` +
         'dialect from its Knowledge Catalog entry, which has neither a fullyQualifiedName nor ' +
         "an entrySource.system. kcmd reads the prefix of the entry's fullyQualifiedName " +
         '(snowflake:, databricks:, mysql:, postgresql: or sqlserver:), or entrySource.system ' +
         'when there is no fullyQualifiedName.', () => []],
    ['warns about a Spanner database it cannot read, and skips the checks that need its dialect',
     SPANNER_TABLE, 'SNOWFLAKE', lookup({}), undefined,
     (doc: string) => [
       `[${doc}] source '${SPANNER_TABLE}': kcmd reads its Spanner database's SQL dialect, and ` +
       `could not read database acme/i/db: Permission denied. ${SKIPPED}`,
       "field 'orders.amount': no 'SPANNER', 'POSTGRES' or 'ANSI_SQL' dialect, so the Spanner " +
       "table of entity 'orders' cannot run it"]],
    ['warns once when the lookup cannot start',
     SPANNER_TABLE, 'POSTGRES', () => { throw new Error('no credentials'); }, undefined,
     () => ['kcmd could not look up table dialects: no credentials. Import skipped the checks ' +
            "that need a table's dialect."]],
  ] as Array<[string, string, string, any, ((doc: string) => string)|undefined, (doc: string) => string|string[]]>)(
      '%s', async (_, source, dialect, readDialects, refusal, warnings) => {
        const extra = AMOUNT(`{nonportable_dialects: [{dialect: ${dialect}, expression: amount}]}`);
        const firstParty = await importSemanticModelYaml(
            model(extra, source), {...strict, flavor: 'google', readDialects});
        expect([firstParty.errors, firstParty.warnings])
            .toEqual([refusal ? [refusal('sales')] : [], [warnings('sales')].flat()]);
        const thirdParty = await importSemanticModelYaml(
            vanillaModel(extra, source), {flavor: 'google', readDialects});
        expect([thirdParty.errors, thirdParty.warnings])
            .toEqual([[], [...refusal ? [refusal('retail')] : [], ...[warnings('retail')].flat()]]);
      });

  test('refuses a Spanner deployment on a PostgreSQL-dialect database', async () => {
    const res = await importSemanticModelYaml(
        model(`deployments: [{name: g, target: ${SPANNER_TABLE.replace('tables/orders', 'graphs/g')}}]\n`,
              SPANNER_TABLE),
        {...strict, flavor: 'google', readDialects: lookup({spanner: 'POSTGRESQL'})});
    expect(res.errors).toEqual([
      "[sales] deployment 'g': database acme/i/db has the PostgreSQL dialect, and Spanner " +
      'creates no property graph in a PostgreSQL-dialect database. Remove the deployment; push ' +
      'still publishes the model to Knowledge Catalog.',
    ]);
  });

  // A vendor label names its language's dialect. It names SPANNER or ALLOYDB
  // when every table that runs its text is a GoogleSQL Spanner table or an
  // AlloyDB table. For a field, that is its entity's own table, once
  // '--source-prefix' completes it and the lookup reads its dialect. For a
  // metric, it is the tables of the entities the metric reads, or every table
  // when it reads none.
  const GOOGLE_SPANNER = lookup({spanner: 'GOOGLE_STANDARD_SQL'});
  const LABELED = (dialect: string) => AMOUNT(`{nonportable_dialects: [{dialect: ${dialect}, expression: amount}]}`);
  const METRIC = (dialects: string) =>
      `metrics:\n  - {name: m, entity: orders, expression: {nonportable_dialects: [${dialects}]}}\n`;
  test.each([
    ['a GoogleSQL Spanner table', model(LABELED('GoogleSQL'), SPANNER_TABLE), {readDialects: GOOGLE_SPANNER},
     "field 'orders.amount': write dialect 'GoogleSQL' as 'SPANNER'."],
    ['an AlloyDB table that --source-prefix completes', model(LABELED('PostgreSQL'), 'orders'),
     {sourcePrefix: `${ALLOYDB_DB}/schemas/public`},
     "field 'orders.amount': write dialect 'PostgreSQL' as 'ALLOYDB'."],
    ['a model with no table', UNBOUND + LABELED('GoogleSQL'), {},
     "field 'orders.amount': write dialect 'GoogleSQL' as 'BIGQUERY'."],
    ['a metric on a GoogleSQL Spanner table',
     model(METRIC('{dialect: GoogleSQL, expression: COUNT(orders.order_id)}'), SPANNER_TABLE),
     {readDialects: GOOGLE_SPANNER}, "metric 'm': write dialect 'GoogleSQL' as 'SPANNER'."],
    ['an unanchored metric on a model whose every table is a GoogleSQL Spanner table',
     model('  - name: party\n    abstract: true\n' +
           METRIC('{dialect: GoogleSQL, expression: SUM(amount)}').replace('entity: orders, ', ''), SPANNER_TABLE),
     {readDialects: GOOGLE_SPANNER}, "metric 'm': write dialect 'GoogleSQL' as 'SPANNER'."],
    ['a metric that reads a Spanner and a BigQuery table',
     model(CUSTOMERS_BQ + METRIC('{dialect: GoogleSQL, expression: COUNT(orders.order_id) + COUNT(customers.id)}'),
           SPANNER_TABLE),
     {readDialects: GOOGLE_SPANNER}, "metric 'm': write dialect 'GoogleSQL' as 'BIGQUERY'."],
    ['a metric that reads a Spanner table and a source in no accepted form',
     model(CUSTOMERS_BQ.replace(/source: .*/, 'source: prod.customers') +
           METRIC('{dialect: GoogleSQL, expression: COUNT(orders.order_id) + COUNT(customers.id)}'), SPANNER_TABLE),
     {readDialects: GOOGLE_SPANNER}, "metric 'm': write dialect 'GoogleSQL' as 'BIGQUERY'."],
  ] as Array<[string, string, object, string]>)(
      'reads a vendor label on %s', async (_, input, opts, needed) => {
        const res = await importSemanticModelYaml(input, {...strict, flavor: 'google', ...opts});
        expect(res.errors).toContain(needed);
      });

  // A vendor label whose dialect another entry already has stays as written,
  // and import reports it.
  const TWICE = (label: string, dialect: string) =>
      `${label}: dialect '${dialect}' names 'BIGQUERY', and another entry already has dialect ` +
      "'BIGQUERY'; remove one of the two entries.";
  test.each([
    ['a field with no table',
     UNBOUND + AMOUNT('{nonportable_dialects: [{dialect: BIGQUERY, expression: a}, {dialect: GoogleSQL, expression: b}]}'),
     true, TWICE("field 'orders.amount'", 'GoogleSQL')],
    ['a metric whose other entry is in lower case',
     vanillaModel(METRIC('{dialect: bigquery, expression: COUNT(orders.order_id)}, ' +
                         '{dialect: GOOGLE_SQL, expression: COUNT(orders.order_id)}')),
     false, TWICE("metric 'm'", 'GOOGLE_SQL')],
  ])('leaves a vendor label as written on %s', async (_, input, isStrict, error) => {
    const res = await importSemanticModelYaml(input, {flavor: 'google', strict: isStrict});
    expect(res.errors).toEqual([error]);
  });

  // A PostgreSQL model on BigQuery tables gets a POSTGRES entry, which
  // --transpile translates.
  test('translates a PostgreSQL label onto BigQuery tables', async () => {
    const res = await importSemanticModelYaml(
        ossieDoc({source: 'orders', fieldExpr: '{nonportable_dialects: [{dialect: PostgreSQL, expression: order_id}]}'}),
        {flavor: 'google', sourcePrefix: BQ_PREFIX, transpile: true});
    expect(loadModels(res.files[0].content).models[0].entities[0].fields[0].dialects).toEqual([
      {dialect: 'POSTGRES', expression: 'order_id'},
      {dialect: 'BIGQUERY', expression: 'order_id'},
    ]);
  });

  // The repair step removes a metric with no entity whose expression reaches
  // several entities. A GoogleSQL database reads "customers" as text, so the
  // metric reaches orders alone.
  test('repairs an unanchored metric in the dialect it reads', async () => {
    const input = vanillaModel(AMOUNT(ansiInline('amount')) + customers() +
        `metrics:\n  - {name: total, expression: ${ansiInline(`'SUM(orders.amount) + COUNT(DISTINCT "customers".id)'`)}}\n`,
        SPANNER_TABLE);
    const metrics = async (readDialects: any) => (await importSemanticModelYaml(
        input, {flavor: 'google', readDialects})).files.slice(0, 1).flatMap(
        f => loadModels(f.content).models[0].metrics.map(m => m.name));
    expect(await metrics(lookup({spanner: 'GOOGLE_STANDARD_SQL'}))).toEqual(['total']);
    expect(await metrics(lookup({}))).toEqual(['total']);
  });

  // BigQuery and GoogleSQL read the metric's double-quoted names as text, and
  // its BigQuery translation reaches two entities. Both import modes keep it.
  const ALL_QUOTED = 'COUNT(DISTINCT "customers"."id") + COUNT("orders"."order_id")';
  test.each([
    ['BigQuery tables', BQ_TABLE, ALL_QUOTED],
    ['BigLake tables', 'biglake.googleapis.com/projects/acme/catalogs/c/namespaces/n/tables/orders', ALL_QUOTED],
    ['Spanner tables', SPANNER_TABLE, ALL_QUOTED],
    ['BigQuery tables, quoting only its qualifiers', BQ_TABLE,
     'COUNT(DISTINCT "customers".id) + COUNT("orders".order_id)'],
  ])('keeps an unanchored metric whose translation reaches two entities, on %s', async (_, orders, metric) => {
    const extra = customers(orders) +
        `metrics:\n  - {name: m, expression: ${ansiInline(`'${metric}'`)}}\n`;
    const opts = {flavor: 'google' as const, transpile: true,
                  readDialects: lookup({spanner: 'GOOGLE_STANDARD_SQL'})};
    const thirdParty = await importSemanticModelYaml(vanillaModel(extra, orders), opts);
    expect(thirdParty.errors).toEqual([]);
    expect(thirdParty.warnings.some(w => w.includes('removed unanchored metric'))).toBe(false);
    expect(loadModels(thirdParty.files[0].content).models[0].metrics.map(m => m.name)).toEqual(['m']);
    const firstParty = await importSemanticModelYaml(model(extra, orders), {...opts, ...strict});
    expect(firstParty.errors).toEqual([]);
    expect(loadModels(firstParty.files[0].content).models[0].metrics[0].entity).toBeUndefined();
  });

  // BigQuery reads "orders".order_id as a field of the text 'orders', which
  // reaches no entity. The translation reaches orders.
  test('keeps an unanchored metric whose translation reaches one entity', async () => {
    const extra = `metrics:\n  - {name: m, expression: ${ansiInline(`'COUNT("orders".order_id)'`)}}\n`;
    for (const [input, opts] of [[vanillaModel(extra), {}], [model(extra), strict]] as const) {
      const res = await importSemanticModelYaml(input, {...opts, flavor: 'google', transpile: true});
      expect(loadModels(res.files[0].content).models[0].metrics[0].dialects).toContainEqual(
          {dialect: 'BIGQUERY', expression: 'COUNT(`orders`.order_id)'});
    }
  });

  test('reads the dialect of a table a profile file binds', async () => {
    const profileFiles = [{fileName: 'retail.profile.pg.yaml', content: 'name: pg\nentities:\n' +
        `  - name: orders\n    source: ${CLOUDSQL_PREFIX}/tables/orders\n    primary_key: [order_id]\n` +
        `    fields:\n      - {name: order_id, expression: ${ansiInline('order_id')}}\n` +
        AMOUNT('{nonportable_dialects: [{dialect: POSTGRES, expression: amount}]}')}];
    const res = await importSemanticModelYaml(model(AMOUNT(ansiInline('amount'))), {
      ...strictProfile, flavor: 'google', profileFiles, readDialects: SQLSERVER,
    });
    expect(res.errors).toEqual([]);
    expect(res.warnings).toEqual([
      "[retail.profile.pg.yaml] profile 'pg': field 'orders.amount' has no expression for " +
      "SQLSERVER or ANSI_SQL, and this profile's sources are SQLSERVER; give it one",
    ]);
  });

  // Push's message about a model file on BigQuery and Spanner, which names
  // document `doc`, is an error in strict mode and a warning otherwise.
  test.each([
    ['first-party', true, 'sales'],
    ['third-party', false, 'retail'],
  ])('reports a model file whose tables are in two databases (%s)', async (_, firstParty, doc) => {
    const items = `  - name: items\n    source: ${SPANNER_TABLE}\n` +
        `    primary_key: [order_id]\n    fields: [{name: order_id, expression: ${ansiInline('order_id')}}]\n`;
    const res = await importSemanticModelYaml(
        firstParty ? model(items) : vanillaModel(items),
        {strict: firstParty, fileName: 'sales.yaml', flavor: 'google'});
    const message = `model 'retail' (${doc}) binds entities in more than one database ` +
        "('orders', 'items'); bind the model file's entities to tables in one database.";
    expect([res.errors, res.warnings]).toEqual(firstParty ? [[message], []] : [[], [message]]);
  });

  test('suggests no import for a field its own --transpile leaves untranslated', async () => {
    const toChar = (fmt: string) =>
        AMOUNT(`{nonportable_dialects: [{dialect: POSTGRES, expression: "TO_CHAR(amount, '${fmt}')"}]}`);
    const metric = 'metrics:\n  - {name: years, entity: orders, expression: ' +
        `{nonportable_dialects: [{dialect: POSTGRES, expression: "COUNT(TO_CHAR(orders.amount, 'YYYY'))"}]}}\n`;
    const res = await importSemanticModelYaml(model(toChar('YYYY') + metric), {
      ...strictProfile, flavor: 'google', transpile: true,
      profileFiles: pg(KEYED + toChar('YY')),
    });
    expect(res.errors).toEqual([]);
    expect(res.warnings).toContain(
        "[retail.profile.pg.yaml] profile 'pg': field 'orders.amount' has no expression for " +
        "BIGQUERY or ANSI_SQL, and this profile's sources are BIGQUERY; give it one");
    expect(res.warnings).toContain(
        "[retail.profile.pg.yaml] profile 'pg': metric 'years' has no expression for BIGQUERY " +
        "or ANSI_SQL, and this profile's sources are BIGQUERY; give it one, or add it to " +
        "'metrics_exclude'");
    expect(res.warnings).toContain(
        "field 'orders.amount' in model 'retail' (retail) has no expression for BIGQUERY or " +
        "ANSI_SQL, and the model file binds entity 'orders' to a BIGQUERY source; give it one.");
    expect(res.warnings.join('\n')).not.toContain('--transpile');
  });

  // A model with metric total, deploying `deployment` with profile `profile`.
  const BQ_GRAPH = `${BQ_PREFIX}/propertyGraphs/g`;
  const SPANNER_GRAPH = `${SPANNER_DB}/graphs/g`;
  const onSpanner = (more = {}) =>
      ({...orders({source: SPANNER_TABLE})[0], ...more});
  // [path, the label of pg's errors, the document name, its input and options]
  const DEPLOYED: Array<[string, string, string, (d: object|object[], p: Profile) => [string, any]]> = [
    ['a profile file', 'retail.profile.pg.yaml', 'retail', (d, p) => [googleDoc({extra:
        `deployments: ${JSON.stringify([d].flat())}\n` +
        `metrics:\n  - {name: total, entity: orders, expression: ${ansiInline("'COUNT(orders.order_id)'")}}\n`}),
     {...strictProfile, flavor: 'google', profileFiles: files([p])}]],
    ['a GOOGLE block', 'sales.yaml', 'sales', (d, p) => [ossieDoc({extra:
        `metrics:\n  - name: total\n    expression: ${ansiInline("'COUNT(orders.order_id)'")}\n` +
        `    nonportable_extensions: [{vendor_name: GOOGLE, data: {entity: orders}}]\n` +
        `nonportable_extensions:\n  - vendor_name: GOOGLE\n    data:\n${
            yaml.stringify({deployments: [d].flat(), profiles: [p]}, {lineWidth: 0}).replace(/^/gm, '      ')}`}),
     {...strict, flavor: 'ossie'}]],
  ];
  // [problem, deployments, profile, push's error for (doc, label)]
  const DEPLOYMENT_PROBLEMS:
      Array<[string, object|object[], Profile, (doc: string, label: string) => string|string[]]> = [
    ['a deployment that names an unknown profile', {name: 'g', target: BQ_GRAPH, profile: 'nope'}, PG,
     doc => `[${doc}] model 'retail': deployment 'g' names unknown binding profile 'nope'; defined profiles: pg.`],
    ['a Spanner graph whose profile keeps a metric', {name: 's', target: SPANNER_GRAPH, profile: 'pg'}, onSpanner(),
     doc => `model 'retail' (${doc}) deployment 's' targets Spanner, which has no measures, and profile 'pg' ` +
     `leaves metric(s) 'total' available; name them in its 'metrics_exclude', or set it to "*".`],
    ['a BigQuery graph whose profile binds a Spanner table', {name: 'g', target: BQ_GRAPH, profile: 'pg'},
     // A GOOGLE block is in a vanilla model, which calls an entity a dataset.
     onSpanner({metrics_exclude: '*'}), (doc, label) => {
       const word = label === 'sales.yaml' ? 'dataset' : 'entity';
       return [`[${doc}] deployment 'g' targets a BigQuery graph, but profile 'pg' binds ${word} 'orders' ` +
               `to a table outside BigQuery and BigLake. Bind the ${word} to a BigQuery or BigLake table ` +
               "in profile 'pg'."];
     }],
    ["a profile with a bad source alone, before a Spanner graph on the model file's own bindings",
     [{name: 'g', target: BQ_GRAPH, profile: 'pg'}, {name: 's', target: SPANNER_GRAPH}],
     orders({source: 'orders'})[0],
     (_, label) => [badSource(label, label === 'sales.yaml' ? 'dataset' : 'entity')]],
  ];
  test.each(DEPLOYMENT_PROBLEMS.flatMap(([problem, d, p, error]) => DEPLOYED.map(
      ([path, label, doc, build]) => [problem, path, ...build(d, p),
                                      [error(doc, label)].flat()] as const)))(
      'reports %s, in %s', async (_, __, input, opts, errors) => {
        const res = await importSemanticModelYaml(input, opts);
        expect(res.errors).toEqual(errors);
      });

  test.each(DEPLOYED)('checks the deployments of each profile apart, in %s', async (_, __, doc, build) => {
    const [input, opts] = build(
        [{name: 'a', target: BQ_GRAPH}, {name: 'b', target: `${BQ_GRAPH}2`, profile: 'pg'}], PG);
    const res = await importSemanticModelYaml(
        input.replace('COUNT(orders.order_id)', 'STDDEV(orders.order_id)'), opts);
    expect(res.errors).toEqual(['a', 'b'].map(d => `model 'retail' (${doc}) deployment '${d}' ` +
        "targets BigQuery, where metric 'total' cannot be a measure: it uses STDDEV, which " +
        'BigQuery does not allow in a measure (SUM, AVG, COUNT, MIN, MAX).'));
  });

  // A deployment to `target` under a profile file that declares no name.
  const nameless = (target: string) => {
    const [input, opts] = DEPLOYED[0][3](
        {name: 'g', target, profile: 'pg'}, (({name: _, ...rest}) => rest)(PG));
    return [input, opts] as const;
  };
  // The repair step's warning about model source 'shop.orders'.
  const UNACCEPTED =
      "entity 'orders': source 'shop.orders' is not a valid GCP resource name; 'kcmd push' rejects " +
      "the file until it is repointed, or until 'kcmd import' runs again with '--source-prefix'. A " +
      'table outside Google Cloud is written as the entry name of its Knowledge Catalog entry, ' +
      "'projects/<p>/locations/<l>/entryGroups/<g>/entries/<id>'.";
  // [label, input and options, push's one message]
  test.each([
    ['a profile file breaks a file rule', nameless(BQ_GRAPH),
     "Profile file 'retail.profile.pg.yaml' declares no name; add 'name: pg'."],
    ['a profile file breaks a file rule beside a target in no accepted form', nameless(BQ_TABLE),
     "Profile file 'retail.profile.pg.yaml' declares no name; add 'name: pg'."],
    ['the loader warns about a source',
     [ossieDoc({source: 'shop.orders', extra: `deployments: [{name: g, target: ${BQ_GRAPH}}]\n`}),
      {flavor: 'google'}],
     UNACCEPTED],
  ] as const)('checks nothing more when %s', async (_, [input, opts], message) => {
    const res = await importSemanticModelYaml(input, opts);
    expect([...res.errors, ...res.warnings]).toEqual([message]);
  });

  // [mistake, model snippet, push's message about it in document `doc`]
  const MODEL_MISTAKES: Array<[string, string, (doc: string) => string]> = [
    ['a metric that reads a column, not a field',
     `metrics:\n  - {name: revenue, expression: ${ansiInline("'SUM(orders.amount)'")}}\n`,
     doc => `metric 'revenue' in model 'retail' (${doc}): expression references 'orders.amount', ` +
         "but entity 'orders' has no field 'amount'; metric expressions must reference declared " +
         'fields, not physical columns.'],
    ['a metric on an entity another extends',
     `  - name: items\n    extends: [orders]\n    source: ${BQ_PREFIX}/tables/items\n` +
     `    primary_key: [order_id]\n    fields:\n      - {name: order_id, expression: ${ansiInline('order_id')}}\n` +
     `metrics:\n  - {name: m, entity: orders, expression: ${ansiInline("'COUNT(orders.order_id)'")}}\n`,
     doc => `metric 'm' in model 'retail' (${doc}) belongs to 'orders', which is extended by ` +
         'another entity; a metric may belong only to a concrete leaf entity.'],
    ['a graph whose entities have no primary key',
     `__NO_PK__deployments: [{name: g, target: ${BQ_GRAPH}}]\n`,
     doc => `model 'retail' (${doc}) deployment 'g' uses the model file's own bindings, which ` +
         "leave entity 'orders' without a primary_key; a BigQuery graph deployment needs a " +
         'primary_key on every concrete leaf entity. Declare primary_key on the entity.'],
    ['an aspect too large for Knowledge Catalog',
     `__BIG_AI__`,
     () => `aspect '${process.env.KC_TYPE_PROJECT ?? 'dataplex-types'}.global.overview' of entry ` +
         "'retail/entities/orders' is too large to store in Knowledge Catalog: its data takes " +
         '141194 bytes, and one aspect holds at most 122880.'],
  ];
  const mistakeInput = (build: typeof googleDoc, spec: string) => {
    if (spec === '__BIG_AI__') {
      return build({source: `${BQ_TABLE}\n    ` +
          `ai_context: {examples: ${JSON.stringify(Array.from({length: 70}, (_, i) => 'e'.repeat(2000) + i))}}`});
    }
    if (spec.startsWith('__NO_PK__')) {
      return build({extra: spec.slice('__NO_PK__'.length)}).replace('    primary_key: [order_id]\n', '');
    }
    return build({extra: spec});
  };
  test.each(MODEL_MISTAKES.flatMap(([mistake, spec, message]) => [true, false].map(
      first => [mistake, first ? 'first-party' : 'third-party', first,
                mistakeInput(first ? googleDoc : ossieDoc, spec), message] as const)))(
      'reports %s in a %s import, as push does', async (_, __, first, input, message) => {
        const res = await importSemanticModelYaml(
            input, first ? {...strict, flavor: 'google'} : {flavor: 'google'});
        expect(res.errors).toEqual(first ? [message('sales')] : []);
        if (!first) expect(res.warnings.at(-1)).toBe(message('retail'));
      });

  // [what push's line is about, input builder, profile files, the line push prints
  // about it in document `doc`]
  const PUSH_LINES: Array<[string, (b: typeof model) => string, ReturnType<typeof pg>, (doc: string) => string]> = [
    ['an entity the catalog holds without keys',
     b => b('').replace('    primary_key: [order_id]\n', ''), [],
     () => "Warning: [retail] entity 'orders': no keys declared in the source model; declare " +
         'primary_key or unique_keys in the model file to record a key in Knowledge Catalog'],
    ['a field pruning leaves out',
     b => b(`      - {name: extra}\ndeployments: [{name: a, target: ${ALLOYDB_DB}}]\n`,
            `${ALLOYDB_DB}/schemas/public/tables/orders`), [],
     doc => `Warning: field 'orders.extra' in model 'retail' (${doc}, deployment 'a') has no ` +
         'expression, so it is unavailable there.'],
    ['an entity two graphs named g leave out',
     b => b(`  - name: items\n    abstract: true\n` +
            `deployments: [{name: g, target: ${BQ_GRAPH}}, ` +
            `{name: h, target: ${BQ_GRAPH.replace('/sales/', '/dev/')}}]\n`), [],
     () => "Warning: [retail -> g] abstract entity 'items' has no table, and no entity with a " +
         'node table extends it, so it produces no graph element'],
    ['a field a profile excludes',
     b => b(`      - {name: extra, expression: ${ansiInline('extra')}}\ndeployments: [{name: g, target: ${BQ_GRAPH}, profile: pg}]\n`),
     pg(`${KEYED}    fields_exclude: [extra]\n`),
     doc => `Note: model 'retail' (${doc}, deployment 'g') excludes field 'orders.extra'.`],
  ];
  test.each(PUSH_LINES.flatMap(([what, buildInput, profileFiles, line]) => {
    const firstPartyDoc = profileFiles.length ? 'retail' : 'sales';
    const rows: Array<[string, string, boolean, string, string, ReturnType<typeof pg>, string]> = [
      [what, 'first-party', true, `${firstPartyDoc}.yaml`, buildInput(model), profileFiles, line(firstPartyDoc)],
      // Sibling profile files are Google-flavor first-party only in 0.3.0.
      ...profileFiles.length ? [] : [[what, 'third-party', false, 'sales.yaml', buildInput(vanillaModel), profileFiles, line('retail')] as [string, string, boolean, string, string, ReturnType<typeof pg>, string]],
    ];
    return rows;
  }))(
      "gives push's warning, or leaves out push's note, about %s in a %s import",
      async (_, __, first, fileName, input, profileFiles, text) => {
        const res = await importSemanticModelYaml(
            input, {strict: first, fileName, flavor: 'google', profileFiles});
        // Import prints each warning once, and leaves out push's notes.
        const body = text.replace(/^(Warning|Note): /, '');
        expect(res.errors).toEqual([]);
        expect(text.startsWith('Note: ') ? res.warnings : res.warnings.filter(w => w === body))
            .toEqual(text.startsWith('Note: ') ? [] : [body]);
      });

  test.each(PATHS.filter(([path]) => path.includes('profile file')))(
      'rethrows an unexpected error from the profile file check, in %s', async (_, build) => {
        const bug = new TypeError('a bug');
        const check = spyOn(layout, 'checkProfileFileName').mockImplementation(() => {
          throw bug;
        });
        try {
          await expect(importSemanticModelYaml(...build([PG]))).rejects.toBe(bug);
        } finally {
          check.mockRestore();
        }
      });
});

describe('vanilla output, extensions, and targets', () => {
  test(
      'moves relationship description into GOOGLE block, keeps DBT extension, and warns on unaccepted source',
      async () => {
        const extra =
            `  - name: customers\n    source: customers\n    primary_key: [customer_id]\n    fields:\n      - name: customer_id\n        expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: "customer_id"}]}\nrelationships:\n  - name: order_customer\n    from: orders\n    to: customers\n    from_columns: [order_id]\n    to_columns: [customer_id]\n    description: "Customer who placed the order"\nnonportable_extensions:\n  - vendor_name: DBT\n    data: {meta: kept}\n`;
        const res = await importSemanticModelYaml(
            ossieDoc({fieldExpr: '{nonportable_dialects: [{dialect: ANSI_SQL, expression: "order_id"}]}', extra}));

        expect(res.ok).toBe(true);
        expect(res.warnings.some(w => w.includes('order_customer'))).toBe(true);
        expect(res.warnings.some(w => w.includes('--source-prefix')))
            .toBe(true);
        const loaded = loadModels(res.files[0].content, {
                         warnUnacceptedSource: true
                       }).models[0];
        expect(loaded.entities[0].fields[0].dialects).toEqual([
          {dialect: 'ANSI_SQL', expression: 'order_id'},
        ]);
        expect(loaded.relationships[0].description)
            .toBe('Customer who placed the order');
        expect(loaded.customExtensions).toEqual([
          {vendorName: 'DBT', data: {meta: 'kept'}},
        ]);
      });

  test.each([
    [
      'resource URI',
      googleDoc({
        extra:
            'deployments:\n  - name: prod\n    target: "//bigquery.googleapis.com/projects/acme/datasets/sales/propertyGraphs/retail"\n',
      }),
      '//bigquery.googleapis.com/projects/acme/datasets/sales/propertyGraphs/retail',
    ],
    [
      'Knowledge Catalog name',
      googleDoc({
        extra:
            'deployments:\n  - name: prod\n    target: "bigquery:graph:acme.sales.retail"\n',
      }),
      'bigquery:graph:acme.sales.retail',
    ],
    [
      'GOOGLE-block deployments URI',
      ossieDoc({
        extra:
            'nonportable_extensions:\n  - vendor_name: GOOGLE\n    data: {deployments: [{name: prod, target: "//bigquery.googleapis.com/projects/acme/datasets/sales/propertyGraphs/retail"}]}\n',
      }),
      '//bigquery.googleapis.com/projects/acme/datasets/sales/propertyGraphs/retail',
    ],
  ])('rejects a deployment target written as a %s with push message',
     async (_, doc, badTarget) => {
       const res = await importSemanticModelYaml(doc, {strict: true});

       expect(res.ok).toBe(false);
       expect(res.errors[0]).toContain(badTarget);
     });
});

describe('sources', () => {
  test.each([
    ['1-part from dataset prefix', 'orders', BQ_PREFIX],
    ['2-part from dataset prefix', 'sales.orders', BQ_PREFIX],
    ['3-part from dataset prefix', 'acme.sales.orders', BQ_PREFIX],
    [
      'single-backticked 3-part from dataset prefix',
      '\'`acme.sales.orders`\'',
      BQ_PREFIX,
    ],
    [
      'single-backticked 2-part from dataset prefix',
      '\'`sales.orders`\'',
      BQ_PREFIX,
    ],
    [
      '2-part from project prefix', 'sales.orders',
      'bigquery.googleapis.com/projects/acme'
    ],
  ])('qualifies a %s bare name', async (_, bare, sourcePrefix) => {
    const res =
        await importSemanticModelYaml(ossieDoc({source: bare}), {sourcePrefix});

    expect(res.ok).toBe(true);
    expect(res.warnings[0]).toContain(BQ_TABLE);
    expect(
        loadModels(res.files[0].content).models[0].entities[0].authoredSource)
        .toBe(BQ_TABLE);
  });

  // Names that a prefix kind reads in its own way: a backticked path under
  // BigLake, a double-quoted dot, a Hive database, and a Spanner schema.
  const LAKE = 'biglake.googleapis.com/projects/acme/catalogs/lake';
  const LAKE_TABLE = `${LAKE}/namespaces/sales/tables/orders`;
  const ALLOYDB_APP =
      'alloydb.googleapis.com/projects/acme/locations/us/clusters/c/databases/app';
  test.each([
    ['`acme.lake.sales.orders`', LAKE, LAKE_TABLE],
    ['`acme.lake.sales.orders`', `${LAKE}/namespaces/sales`, LAKE_TABLE],
    ['sales.orders', `${LAKE}/databases/sales`, `${LAKE}/databases/sales/tables/orders`],
    ['public."order.items"', CLOUDSQL_PREFIX, `${CLOUDSQL_PREFIX}/tables/order.items`],
    ['public."order items"', CLOUDSQL_PREFIX, `${CLOUDSQL_PREFIX}/tables/order items`],
    ['shop." orders"', ALLOYDB_APP, `${ALLOYDB_APP}/schemas/shop/tables/ orders`],
    ['public."order.items"', ALLOYDB_APP, `${ALLOYDB_APP}/schemas/public/tables/order.items`],
    ['ops.stations', SPANNER_DB, `${SPANNER_DB}/tables/ops.stations`],
    ['public.stations', SPANNER_DB, `${SPANNER_DB}/tables/stations`],
    ['db.public.stations', SPANNER_DB, `${SPANNER_DB}/tables/stations`],
    ['db.ops.stops', SPANNER_DB, `${SPANNER_DB}/tables/ops.stops`],
    ['db.stops', SPANNER_DB, `${SPANNER_DB}/tables/stops`],
    ['DB.stops', SPANNER_DB, `${SPANNER_DB}/tables/DB.stops`],
  ])('qualifies %s from %s', async (bare, sourcePrefix, table) => {
    const res = await importSemanticModelYaml(
        ossieDoc({source: `'${bare}'`}), {sourcePrefix});
    expect(loadModels(res.files[0].content, {warnUnacceptedSource: true})
               .models[0]
               .entities[0]
               .authoredSource)
        .toBe(table);
  });

  // Each warning ends with what to do: the entry name advice for a source in
  // no Google Cloud form, the name to write when the loader gives one, a run
  // with --source-prefix when a prefix of that kind completes the name, or why
  // kcmd cannot name the table.
  const ADVICE = 'A table outside Google Cloud is written as the entry name of ' +
      "its Knowledge Catalog entry, 'projects/<p>/locations/<l>/entryGroups/<g>/entries/<id>'.";
  const PUSH = "'kcmd push' rejects the file until it is repointed.";
  const RERUN = "or until 'kcmd import' runs again with a different '--source-prefix'.";
  const NO_QUOTE = 'kcmd cannot name a table whose name holds a quote.';
  test.each([
    ['no sourcePrefix', 'orders', {}, ADVICE],
    ['disagreeing prefix', 'raw.orders', {sourcePrefix: BQ_PREFIX}, `${RERUN} ${ADVICE}`],
    ['a Spanner name in another database', 'other.ops.stops', {sourcePrefix: SPANNER_DB}, `${RERUN} ${ADVICE}`],
    ['a five-part Spanner name in another project', 'p2.i2.db2.ops.stops', {sourcePrefix: SPANNER_DB}, `${RERUN} ${ADVICE}`],
    [
      'backtick-quoted table with dot',
      '\'sales.`my.table`\'',
      {sourcePrefix: BQ_PREFIX},
      ADVICE,
    ],
    [
      'double-quoted schema with a space',
      `'"my schema".orders'`,
      {sourcePrefix: ALLOYDB_DB},
      `a source can hold a space in the table's own name, but not at its end. ${PUSH} ${ADVICE}`,
    ],
    [
      'table name that ends with a space', `'shop."orders "'`, {sourcePrefix: BQ_PREFIX},
      `a source can hold a space in the table's own name, but not at its end. ${PUSH} ${ADVICE}`,
    ],
    // No prefix completes a name with too many parts. Its table's own name may
    // hold a space.
    [
      'name with too many parts and a space in its table name', `'a.b.c."order items"'`,
      {sourcePrefix: BQ_PREFIX}, `is not a valid GCP resource name; ${PUSH} ${ADVICE}`,
    ],
    ['3P source', 'trino:cat.sch.orders', {sourcePrefix: BQ_PREFIX}, ADVICE],
    ['resource URI', `//${BQ_TABLE}`, {}, `'//': '${BQ_TABLE}'. ${PUSH}`],
    [
      'resource URI of a table whose name holds a space', `'//${BQ_PREFIX}/tables/order items'`, {},
      `'//': '${BQ_PREFIX}/tables/order items'. ${PUSH}`
    ],
    [
      'resource name with quotes', `'${BQ_PREFIX}/tables/"orders"'`, {},
      `so write '${BQ_TABLE}'. ${PUSH}`
    ],
    [
      'first-party catalog name', 'bigquery:acme.sales.orders', {},
      `resource name: '${BQ_TABLE}'. ${PUSH}`
    ],
    [
      'system entry name',
      'projects/acme/locations/us/entryGroups/@bigquery/entries/orders', {},
      "is a Knowledge Catalog entry name in the system entry group '@bigquery'; " +
          "write the table's resource name instead, such as " +
          `'bigquery.googleapis.com/projects/<p>/datasets/<d>/tables/<t>'. ${PUSH}`,
    ],
    [
      'system entry name with table resource id',
      `projects/acme/locations/us/entryGroups/@bigquery/entries/${BQ_TABLE}`, {},
      "is a Knowledge Catalog entry name in the system entry group '@bigquery'; " +
          `write the table's resource name instead: '${BQ_TABLE}'. ${PUSH}`,
    ],
    [
      'GCP resource name with space outside table name',
      'bigquery.googleapis.com/projects/acme/datasets/my sales/tables/orders', {},
      `is not a valid GCP resource name, and a source can hold a space in the table's own name, but not at its end. ${PUSH}`,
    ],
    [
      'third-party entry name with space in group',
      'projects/acme/locations/us/entryGroups/my group/entries/orders', {},
      `is not a valid GCP resource name, and a source can hold a space in the table's own name, but not at its end. ${PUSH} ${ADVICE}`,
    ],
    ['bare name with a doubled quote', `'"a""b"'`, {sourcePrefix: BQ_PREFIX}, `${NO_QUOTE} ${PUSH} ${ADVICE}`],
    ['bare name with an unclosed quote', `'sales."orders'`, {sourcePrefix: BQ_PREFIX}, `${NO_QUOTE} ${PUSH} ${ADVICE}`],
    // Only a BigQuery or BigLake prefix reads it as `orders`.
    ['backticked name with quotes', `'\`"orders"\`'`, {sourcePrefix: CLOUDSQL_PREFIX}, `${NO_QUOTE} ${PUSH} ${ADVICE}`],
    [
      'path in double quotes', `'"acme.sales.orders"'`, {sourcePrefix: BQ_PREFIX},
      "the quoted name 'acme.sales.orders' is one table name, and a BigQuery table name cannot hold a dot. " +
          "Write the table's GCP resource name instead, such as " +
          `'bigquery.googleapis.com/projects/<project>/datasets/<dataset>/tables/<table>'. ${PUSH} ${ADVICE}`,
    ],
    [
      'dotted name against a project prefix', `'"order.items"'`,
      {sourcePrefix: 'bigquery.googleapis.com/projects/acme'},
      "the quoted name 'order.items' is one table name, and a BigQuery table name cannot hold a dot. " +
          "Write the table's GCP resource name instead, such as " +
          `'bigquery.googleapis.com/projects/<project>/datasets/<dataset>/tables/<table>'. ${PUSH} ${ADVICE}`,
    ],
    // A prefix of the database `other` completes it.
    ['capitals against another AlloyDB database', 'OTHER.PUBLIC.Orders', {sourcePrefix: ALLOYDB_APP}, `${RERUN} ${ADVICE}`],
    [
      'dotted namespace', '\'lake.`my.ns`.orders\'', {sourcePrefix: LAKE},
      "the quoted name 'my.ns' is one namespace name, and a BigLake namespace name cannot hold a dot. " +
          "Write the table's GCP resource name instead, such as " +
          `'biglake.googleapis.com/projects/<project>/catalogs/<catalog>/namespaces/<namespace>/tables/<table>'. ${PUSH} ${ADVICE}`,
    ],
    [
      'dotted name under a Hive database', `'"my.t"'`, {sourcePrefix: `${LAKE}/databases/sales`},
      `such as 'biglake.googleapis.com/projects/<project>/catalogs/<catalog>/databases/<database>/tables/<table>'. ${PUSH} ${ADVICE}`,
    ],
  ])('leaves %s as written with a warning and writes the file',
     async (_, src, opts, tail) => {
       const res = await importSemanticModelYaml(ossieDoc({source: src}), opts);
       const cleanSrc = src.replace(/^'|'$/g, '');

       const found = res.warnings.filter(w => w.includes(cleanSrc));
       expect([res.ok, found.length]).toEqual([true, 1]);
       expect(found[0]).toEndWith(tail);
     });

  test('keeps a third-party entry name as written, with no warning', async () => {
    const entry = 'projects/acme/locations/us/entryGroups/sf/entries/orders';
    const doc = ossieDoc({
      source: entry,
      fieldExpr: '{nonportable_dialects: [{dialect: SNOWFLAKE, expression: order_id}]}',
    });
    const res = await importSemanticModelYaml(doc, {sourcePrefix: BQ_PREFIX});
    expect([res.ok, res.warnings, res.files[0].content])
        .toEqual([true, [], doc]);
  });

  test(
      'qualifies matching 1-, 2-, and 3-part Cloud SQL names and warns on disagreeing names',
      async () => {
        const dbPrefix =
            'cloudsql.googleapis.com/projects/acme/locations/us-central1/instances/pg1/databases/app';
        for (const bare of ['orders', 'public.orders', 'app.public.orders']) {
          const res = await importSemanticModelYaml(
              ossieDoc({source: bare}), {sourcePrefix: CLOUDSQL_PREFIX});
          expect(res.ok).toBe(true);
          expect(loadModels(res.files[0].content, {warnUnacceptedSource: true})
                     .models[0]
                     .entities[0]
                     .authoredSource)
              .toBe(`${CLOUDSQL_PREFIX}/tables/orders`);
        }
        const dbMatch = await importSemanticModelYaml(
            ossieDoc({source: 'app.orders'}), {sourcePrefix: dbPrefix});
        const dbMismatch = await importSemanticModelYaml(
            ossieDoc({source: 'public.orders'}), {sourcePrefix: dbPrefix});

        expect(dbMatch.ok).toBe(true);
        expect(
            loadModels(dbMatch.files[0].content, {warnUnacceptedSource: true})
                .models[0]
                .entities[0]
                .authoredSource)
            .toBe(`${dbPrefix}/tables/orders`);
        expect(dbMismatch.ok).toBe(true);
        expect(loadModels(
                   dbMismatch.files[0].content, {warnUnacceptedSource: true})
                   .models[0]
                   .entities[0]
                   .authoredSource)
            .toBe('public.orders');
        expect(dbMismatch.warnings.some(w => w.includes('--source-prefix')))
            .toBe(true);
      });

  const ALLOYDB = `${ALLOYDB_DB}/schemas/public`;
  // The warnings for a model whose one source is `bare`.
  const caseWarnings = async (bare: string, sourcePrefix: string) =>
      (await importSemanticModelYaml(
           ossieDoc({
             source: `'${bare}'`,
             fieldExpr: '{nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}]}',
           }),
           {sourcePrefix}))
          .warnings;
  const rewrote = (bare: string, completed: string) =>
      `dataset 'orders': rewrote bare source '${bare}' to '${completed}'.`;
  // [label, bare name, prefix, the source it completes to, or undefined when
  // it differs from the prefix only in letter case]
  test.each([
    ['AlloyDB, unquoted', 'ANALYTICS.PUBLIC.ORDERS', ALLOYDB, `${ALLOYDB}/tables/orders`],
    ['AlloyDB database', 'Public.ORDERS', ALLOYDB_DB, `${ALLOYDB}/tables/orders`],
    ['AlloyDB, double-quoted table', 'PUBLIC."Orders"', ALLOYDB, `${ALLOYDB}/tables/Orders`],
    ['AlloyDB, backticked table', 'PUBLIC.`Orders`', ALLOYDB, `${ALLOYDB}/tables/Orders`],
    ['AlloyDB, backticked schema', '`Public`.ORDERS', ALLOYDB_DB, `${ALLOYDB_DB}/schemas/Public/tables/orders`],
    ['AlloyDB, quoted schema', '"PUBLIC".orders', ALLOYDB, undefined],
    ['AlloyDB, quoted schema against a prefix with capitals', '"sales".orders', `${ALLOYDB_DB}/schemas/Sales`, undefined],
    ['AlloyDB, non-ASCII letter', 'PUBLIC.ÄRGER', ALLOYDB, `${ALLOYDB}/tables/Ärger`],
    ['BigQuery', 'SALES.orders', BQ_PREFIX, undefined],
    ['Cloud SQL', 'PUBLIC.orders', CLOUDSQL_PREFIX, undefined],
  ])('matches letter case against a prefix: %s', async (_, bare, sourcePrefix, completed) => {
    expect(await caseWarnings(bare, sourcePrefix)).toEqual([
      completed ?
          rewrote(bare, completed) :
          `dataset 'orders': source '${bare}' differs from '--source-prefix' only in letter case, so import cannot complete it; correct the letter case of the source or of '--source-prefix'.`,
    ]);
  });

  // An unquoted part, which PostgreSQL reads in lower case, never matches a
  // name with a capital letter from A to Z in an AlloyDB prefix. [bare name,
  // prefix, the part's kind, the prefix's name for it, the source with that
  // name double-quoted, the rest of the source it then completes to]
  test.each([
    ['Sales.orders', `${ALLOYDB_DB}/schemas/Sales`, 'schema', 'Sales', '"Sales".orders', '/tables/orders'],
    ['analytics.Sales.orders', `${ALLOYDB_DB}/schemas/Sales`, 'schema', 'Sales', 'analytics."Sales".orders', '/tables/orders'],
    ['Analytics.public.orders', ALLOYDB_DB.replace(/analytics$/, 'Analytics'), 'database', 'Analytics', '"Analytics".public.orders', '/schemas/public/tables/orders'],
  ])('says how to match an AlloyDB prefix with capitals: %s against %s', async (bare, prefix, kind, name, quoted, rest) => {
    const read = name.toLowerCase();
    expect(await caseWarnings(bare, prefix)).toEqual([
      `dataset 'orders': source '${bare}' names ${kind} '${read}', since PostgreSQL reads an unquoted name in lower case. '--source-prefix' names ${kind} '${name}', so import cannot complete the source. If the ${kind} is '${name}', write it as '"${name}"' in the source; if it is '${read}', write '${read}' in '--source-prefix'.`,
    ]);
    // Each way the warning gives completes the source.
    const lowered = prefix.replace(`/${name}`, `/${read}`);
    expect(await caseWarnings(quoted, prefix)).toEqual([rewrote(quoted, prefix + rest)]);
    expect(await caseWarnings(bare, lowered)).toEqual([rewrote(bare, lowered + rest)]);
  });

  const BQ_GRAPH = `${BQ_PREFIX}/propertyGraphs/g`;
  // [what, overrides, the report, the line import writes]. In strict mode the
  // report says what the input needs.
  test.each([
    ['a source', {source: `" ${BQ_TABLE}"`},
     `entity 'orders': removed the whitespace around source '${BQ_TABLE}'.`,
     `source: "${BQ_TABLE}"\n`],
    ['a deployment target',
     {extra: `deployments: [{name: g, target: "${BQ_GRAPH} "}]\n`},
     `deployment 'g': removed the whitespace around target '${BQ_GRAPH}'.`,
     `target: "${BQ_GRAPH}"}]\n`],
  ])('removes the whitespace around %s, and refuses it in strict mode',
     async (_, overrides, report, written) => {
       const res = await importSemanticModelYaml(ossieDoc(overrides), {flavor: 'google'});
       expect(res.warnings).toEqual([report]);
       expect(res.files[0].content).toContain(written);
       expect((await importSemanticModelYaml(googleDoc(overrides), {flavor: 'google', strict: true}))
                  .errors).toEqual([report.replace(': removed ', ': remove ')]);
     });

  test(
      'removes a query-valued source in Google output and rejects it in vanilla output',
      async () => {
        // A query written as a block scalar ends in a newline. Import reports
        // the query alone.
        const query = '"SELECT * FROM sales.orders\\n"';
        const googleRes = await importSemanticModelYaml(
            ossieDoc({source: query}), {flavor: 'google'});
        const ossieRes = await importSemanticModelYaml(
            ossieDoc({source: query}), {flavor: 'ossie'});

        expect(googleRes.ok).toBe(true);
        expect(googleRes.warnings).toContain(
            "entity 'orders': removed query-valued source 'SELECT * FROM " +
            "sales.orders'; entity is now unbound.");
        expect(googleRes.warnings.join('\n')).not.toContain('whitespace');
        const loaded =
            loadModels(googleRes.files[0].content, {bindingOptional: true});
        expect(loaded.models[0].entities[0].dataSource).toBe('');
        const rejected =
            "dataset 'orders': query-valued source 'SELECT * FROM sales.orders' " +
            "is not supported, and version '0.3.0.dev0' requires a table " +
            "'source' on every dataset. Bind the dataset to a table and " +
            'import again';
        expect(ossieRes.errors).toEqual([
          `${rejected}, or import with '--flavor google', which removes ` +
          'the source.']);
        // A strict import with '--flavor google' rejects the source too.
        expect((await importSemanticModelYaml(
                    ossieDoc({source: query}), {flavor: 'ossie', strict: true}))
                   .errors)
            .toEqual([`${rejected}.`]);
      });

  test(
      'reports whitespace in resource and entry names and exact resource names for system entries under first-party and third-party import',
      async () => {
        const spacedBq =
            'bigquery.googleapis.com/projects/p1/datasets/d 1/tables/orders';
        const spacedEntry =
            'projects/p1/locations/us/entryGroups/my group/entries/orders';
        const spacedPartial = 'projects/p 1/datasets/d1';
        const spacedSnowflake = 'snowflake:acme.retail.my schema.orders';
        const systemEntry =
            'projects/p1/locations/us/entryGroups/@bigquery/entries/' +
            'bigquery.googleapis.com/projects/p1/datasets/d1/tables/orders';
        const NO_SPACE =
            "a source can hold a space in the table's own name, but not at its end";

        for (const source of [
          spacedBq, spacedEntry, spacedPartial, spacedSnowflake,
        ]) {
          for (const flavor of ['google', 'ossie'] as const) {
            const strict = await importSemanticModelYaml(
                googleDoc({source}), {flavor, strict: true});
            expect(strict.ok).toBe(false);
            expect(strict.errors.join('\n')).toContain(NO_SPACE);
            expect(strict.errors.join('\n')).not.toContain('is a query');
            expect(strict.errors.join('\n')).not.toContain('query-valued');

            const thirdParty = await importSemanticModelYaml(
                ossieDoc({source}), {flavor});
            expect(thirdParty.ok).toBe(true);
            expect(thirdParty.warnings.join('\n')).toContain(NO_SPACE);
            expect(thirdParty.warnings.join('\n')).not.toContain('is a query');
            expect(thirdParty.warnings.join('\n')).not.toContain('query-valued');
            expect(thirdParty.files[0].content).toContain(`source: ${source}`);
          }
        }

        const sysStrict = await importSemanticModelYaml(
            googleDoc({source: systemEntry}),
            {flavor: 'google', strict: true});
        expect(sysStrict.ok).toBe(false);
        expect(sysStrict.errors.join('\n')).toContain(
            "write the table's resource name instead: " +
            "'bigquery.googleapis.com/projects/p1/datasets/d1/tables/orders'.");

        // Profile file source with whitespace outside table name reports the
        // whitespace rule instead of calling it a SQL query.
        const profileContent =
            `name: prod\nentities:\n  - name: orders\n    source: ${spacedBq}\n`;
        const withProfile = await importSemanticModelYaml(
            googleDoc({}), {
              flavor: 'google',
              strict: true,
              profileFiles: [
                {fileName: 'sales.profile.prod.yaml', content: profileContent},
              ],
            });
        expect(withProfile.ok).toBe(false);
        expect(withProfile.errors.join('\n')).toContain(NO_SPACE);
        expect(withProfile.errors.join('\n')).not.toContain('SQL query');
      });
});

describe('sources completed from an entry group', () => {
  const GROUP = 'projects/acme/locations/us/entryGroups/sf';
  // Listed with the project number, and written with the project as
  // --source-prefix spells it.
  const entry = (id: string, fullyQualifiedName: string) =>
      ({name: `projects/123/locations/us/entryGroups/sf/entries/${id}`, fullyQualifiedName});
  const ENTRIES = [
    entry('orders', 'snowflake:acme.retail.public.orders'),
    // Ends in public.orders in another letter case, as Snowflake reads it.
    entry('orders-upper', 'snowflake:acme.RETAIL.PUBLIC.ORDERS'),
    entry('items-a', 'snowflake:acme.retail.public.items'),
    entry('items-b', 'snowflake:acme.retail.sales.items'),
    entry('public', 'snowflake:acme.retail.public'),
    entry('dotted', 'snowflake:acme.retail.`my.schema`.t'),
    entry('customers', 'snowflake:acme.RETAIL.PUBLIC.CUSTOMERS'),
    entry('lines-a', 'snowflake:acme.RETAIL.PUBLIC.LINES'),
    entry('lines-b', 'snowflake:acme.RETAIL.PUBLIC.Lines'),
  ];
  // Each [dataset, source] pair as a dataset of a vanilla model.
  const model = (...datasets: Array<[string, string]>) =>
      'version: "0.3.0.dev0"\nname: retail\ndatasets:\n' +
      datasets.map(([name, source]) => `  - name: ${name}\n    source: ${
          source}\n    primary_key: [id]\n    fields:\n      - name: id\n` +
          `        expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: id}]}\n`)
          .join('');
  // A lister that records each call and yields ENTRIES, or throws `error`.
  const lister = (error?: string) => {
    const calls: string[][] = [];
    const listEntries = async function*(...args: string[]) {
      calls.push(args);
      if (error) throw new Error(error);
      yield* ENTRIES;
    };
    return {calls, listEntries};
  };
  const input = model(
      ['quoted', `'"public"."orders"'`], ['dotted', "'`my.schema`.t'"],
      ['customers', 'public.customers'], ['orders', 'public.orders'], ['items', 'items'],
      ['lines', 'public.lines'], ['ghosts', 'public.ghosts'],
      ['quoted_lower', `'"public".customers'`], ['ticked_lower', "'`public`.customers'"],
      ['dq_path', `'"public.orders"'`], ['stray', `'public."orders'`],
      ['empty_part', 'public..orders']);
  // Entry `id` as the import writes it, and its fullyQualifiedName.
  const named = (id: string) => ({
    name: `${GROUP}/entries/${id}`,
    fqn: ENTRIES.find(e => e.name.endsWith(`/${id}`))!.fullyQualifiedName,
  });
  // The message for `source` of dataset `ds`, completed to entry `id`.
  const rewrote = (ds: string, source: string, id: string) =>
      `dataset '${ds}': rewrote bare source '${source}' to '${named(id).name}', ` +
      `the entry whose fullyQualifiedName is '${named(id).fqn}'.`;
  // The message for `source` of dataset `ds`, which no entry ends in.
  const noEntry = (ds: string, source: string) =>
      `dataset '${ds}': left bare source '${source}' as written, since no entry for ` +
      `a table or view in entry group '${GROUP}' has a fullyQualifiedName that ends in ` +
      "it. 'kcmd push' rejects the file until the source is the table's GCP resource " +
      'name. A table outside Google Cloud is written as the entry name of its Knowledge ' +
      "Catalog entry, 'projects/<p>/locations/<l>/entryGroups/<g>/entries/<id>'.";
  // The message for `source` of dataset `ds`, which the entries `ids` end in.
  const several = (ds: string, source: string, ...ids: string[]) =>
      `dataset '${ds}': left bare source '${source}' as written, since several entries in ` +
      `entry group '${GROUP}' have a fullyQualifiedName that ends in it: ${
          ids.map(id => `'${named(id).name}' (${named(id).fqn})`).join(', ')}. ` +
      "'kcmd push' rejects the file until the source names one of them.";
  const completed = [
    rewrote('quoted', '"public"."orders"', 'orders'),
    rewrote('dotted', '`my.schema`.t', 'dotted'),
    rewrote('customers', 'public.customers', 'customers'),
  ];
  const left = [
    several('orders', 'public.orders', 'orders', 'orders-upper'),
    several('items', 'items', 'items-a', 'items-b'),
    several('lines', 'public.lines', 'lines-a', 'lines-b'),
    noEntry('ghosts', 'public.ghosts'),
    // A quoted part keeps its letter case.
    noEntry('quoted_lower', '"public".customers'),
    noEntry('ticked_lower', '`public`.customers'),
    // A double-quoted whole path is one name, so the lookup does not split it.
    noEntry('dq_path', '"public.orders"'),
    // A name with a stray quote or an empty part is no bare name, so the
    // lookup does not read it.
    `dataset 'stray': source 'public."orders' is not a valid GCP resource name, ` +
        "and kcmd cannot name a table whose name holds a quote. 'kcmd push' " +
        'rejects the file until it is repointed. A table outside Google Cloud is ' +
        "written as the entry name of its Knowledge Catalog entry, " +
        "'projects/<p>/locations/<l>/entryGroups/<g>/entries/<id>'.",
    "dataset 'empty_part': source 'public..orders' is not a valid GCP resource " +
        "name; 'kcmd push' rejects the file until it is repointed. A table " +
        'outside Google Cloud is written as the entry name of its Knowledge ' +
        "Catalog entry, 'projects/<p>/locations/<l>/entryGroups/<g>/entries/<id>'.",
  ];

  // A completion is a warning in strict mode too; a name left as written is an
  // error there, as any bare source is.
  test.each([
    ['third-party', false, [...completed, ...left], []],
    ['first-party', true, completed, left],
  ])('completes each name one entry ends in, and reports the rest (%s)',
     async (_, strict, warnings, errors) => {
       const {calls, listEntries} = lister();
       const res = await importSemanticModelYaml(
           input, {flavor: 'ossie', strict, sourcePrefix: GROUP, listEntries});
       expect([res.warnings, res.errors]).toEqual([warnings, errors]);
       expect(calls).toEqual([['acme', 'us', 'sf']]);
       if (!strict) {
         expect(loadModels(res.files[0].content, {warnUnacceptedSource: true})
                    .models[0].entities.map(e => e.authoredSource))
             .toEqual([...['orders', 'dotted', 'customers'].map(id => named(id).name),
                       'public.orders', 'items', 'public.lines', 'public.ghosts',
                       '"public".customers', '`public`.customers', '"public.orders"',
                       'public."orders', 'public..orders']);
       }
     });

  // [label, input, sourcePrefix]
  test.each([
    ['a first-party prefix', model(['orders', 'orders']), BQ_PREFIX],
    ['sources that are not bare names',
     model(['orders', `${GROUP}/entries/orders`], ['other', 'trino:cat.public.orders']), GROUP],
  ])('reads no catalog for %s', async (_, text, sourcePrefix) => {
    const {calls, listEntries} = lister();
    const res = await importSemanticModelYaml(text, {sourcePrefix, listEntries});
    expect(res.ok).toBe(true);
    expect(calls).toEqual([]);
  });

  test('stops when the entry group cannot be listed', async () => {
    const {listEntries} = lister('Failed to list entries: Permission denied');
    const res = await importSemanticModelYaml(
        input, {sourcePrefix: GROUP, listEntries});
    expect([res.ok, res.files, res.errors]).toEqual([false, [], [
      `Could not list the entries of entry group '${GROUP}' to complete bare ` +
          'table names: Failed to list entries: Permission denied',
    ]]);
  });
});

describe('dialects and datatypes', () => {
  test(
      'maps dialect aliases and drops non-SQL dialects',
      async () => {
        const extra =
            `      - name: amount\n        datatype: Opaque\n        expression:\n          nonportable_dialects:\n            - {dialect: GOOGLESQL, expression: "amount"}\n            - {dialect: POSTGRESQL, expression: "amount"}\n            - {dialect: TSQL, expression: "amount"}\n      - name: bi_only\n        datatype: datetimetz\n        expression:\n          nonportable_dialects:\n            - {dialect: MDX, expression: "[Measures].[BiOnly]"}\n`;
        const res = await importSemanticModelYaml(
            ossieDoc({
              fieldExpr:
                  '{\n          nonportable_dialects: [{dialect: GOOGLE_SQL, expression: "order_id"}, {dialect: TABLEAU, expression: "[Order ID]"}]\n        }\n        datatype: integer',
              extra,
            }),
            {flavor: 'google'});

        expect(res.ok).toBe(true);
        expect(res.warnings).toContain(
            `field 'orders.order_id': rewrote dialect 'GOOGLE_SQL' to 'BIGQUERY'.`);
        expect(res.files[0].content).toContain('datatype: integer');
        const fields =
            loadModels(res.files[0].content).models[0].entities[0].fields;
        expect(fields[0].type).toBe('Integer');
        expect(fields[0].dialects?.map(d => d.dialect)).toEqual(['BIGQUERY']);
        expect(fields[1].type).toBeUndefined();
        expect(fields[1].dialects?.map(d => d.dialect)).toEqual([
          'BIGQUERY',
          'POSTGRES',
          'SQLSERVER',
        ]);
        expect(fields[2].type).toBe('DateTimeTz');
        expect(fields[2].expression).toBeUndefined();
      });

  // Every import drops Opaque in any letter case, which kcmd reads as no
  // datatype, and reports it.
  test.each([
    ['a Google file', googleDoc, {strict: true}, ['datatype: integer']],
    [
      'a Google file converted to vanilla',
      googleDoc,
      {flavor: 'ossie' as const, strict: true},
      ['datatype: Integer', 'dialect: ANSI_SQL'],
    ],
    ['a third-party vanilla file written as Google', ossieDoc, {flavor: 'google' as const}, ['datatype: integer']],
  ])('keeps each datatype the output flavor accepts, and drops Opaque, in %s', async (_, build, opts, lines) => {
    const res = await importSemanticModelYaml(
        build({extra: '        datatype: integer\n      - name: amount\n        datatype: OPAQUE\n        expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: amount}]}\n'}),
        opts);

    expect(res.errors).toEqual([]);
    expect(res.warnings.filter(w => w.startsWith('field '))).toEqual([
      "field 'orders.amount': removed datatype 'OPAQUE', which kcmd reads as no datatype.",
    ]);
    for (const line of lines) expect(res.files[0].content).toContain(line);
    expect(res.files[0].content).not.toContain('OPAQUE');
  });

  // A third-party import removes such a metric and reports it.
  test.each([false, true])(
      'reports an error when a vanilla field is left with no supported dialect, and for such a metric with --input first-party %p',
      async strict => {
        const extra =
            `metrics:\n  - name: total_orders\n    expression:\n      nonportable_dialects:\n        - {dialect: MAQL, expression: "SELECT COUNT(order_id)"}\n`;
        const res = await importSemanticModelYaml(ossieDoc({
          fieldExpr:
              '{\n          nonportable_dialects: [{dialect: MAQL, expression: "1"}]\n        }',
          extra,
        }), {strict});

        expect(res.ok).toBe(false);
        expect(res.errors).toContain(
            "field 'orders.order_id': 'expression' has no entry in a supported SQL dialect, and " +
            "version '0.3.0.dev0' requires an 'expression' on every field; add one.");
        expect(strict ? res.errors : res.warnings).toContain(strict ?
            "metric 'total_orders': 'expression' has no entry in a supported SQL dialect; add one." :
            "metric 'total_orders': removed the metric, since 'expression' has no entry in a supported " +
                'SQL dialect; add the metric back with one.');
      });

  test(
      'rejects a dialect entry missing a dialect name even when other repairs modify the document',
      async () => {
        const res = await importSemanticModelYaml(
            ossieDoc({
              fieldExpr:
                  '{nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}, {expression: "CAST(order_id AS STRING)"}]}',
            }),
            {flavor: 'google'});

        expect(res.ok).toBe(false);
        expect(res.files).toEqual([]);
        expect(res.errors.some(e => e.includes('dialect'))).toBe(true);
      });
});

describe('unsupported constructs, lengths, and strict repairs', () => {
  test(
      'prunes unanchored metrics and truncates descriptions > 2000 chars',
      async () => {
        const extra = `  - name: customers\n    source: ${
            BQ_TABLE}\n    primary_key: [customer_id]\n    fields:\n      - name: customer_id\n        expression:\n          nonportable_dialects: [{dialect: BIGQUERY, expression: "customer_id"}]\nmetrics:\n  - name: row_count\n    expression:\n      nonportable_dialects: [{dialect: BIGQUERY, expression: "COUNT(*)"}]\n    nonportable_extensions:\n      - vendor_name: DBT\n        data: {}\n  - name: cross_entity\n    expression:\n      nonportable_dialects: [{dialect: BIGQUERY, expression: "COUNT(orders.order_id) + COUNT(customers.customer_id)"}]\n  - name: valid_orders\n    expression:\n      nonportable_dialects: [{dialect: BIGQUERY, expression: "COUNT(orders.order_id)"}]\n`;
        const res = await importSemanticModelYaml(
            ossieDoc({modelDescription: 'x'.repeat(2105), extra}));
        const googleRes = await importSemanticModelYaml(
            ossieDoc({extra}), {flavor: 'google'});
        const strictRes = await importSemanticModelYaml(
            ossieDoc({extra}), {flavor: 'google', strict: true});

        expect(res.ok).toBe(true);
        expect(res.warnings.some(
                   w => w.includes('row_count') &&
                       w.includes('GOOGLE nonportable_extensions block')))
            .toBe(true);
        expect(res.warnings.some(w => w.includes('cross_entity'))).toBe(false);
        expect(googleRes.warnings.some(
                   w => w.includes('row_count') &&
                       w.includes('with an \'entity\' anchor')))
            .toBe(true);
        expect(strictRes.errors.some(
                   e => e.includes('row_count') &&
                       e.includes('GOOGLE nonportable_extensions block')))
            .toBe(true);
        const loaded = loadModels(res.files[0].content);
        expect(loaded.models).toHaveLength(1);
        expect(loaded.models[0].description).toHaveLength(2000);
        expect(loaded.models[0].metrics.map(m => m.name)).toEqual([
          'cross_entity', 'valid_orders',
        ]);
      });

  // A GOOGLE block comes only in strict mode, which writes no file.
  test.each([
    ['written natively', ossieDoc, 'description: %s', {flavor: 'google' as const}, false],
    ['in a GOOGLE block', ossieDoc, `nonportable_extensions: [{vendor_name: GOOGLE, data: {description: "%s"}}]`, {strict: true}, true],
  ])('reports a relationship description over 2,000 characters %s', async (_, build, line, opts, strict) => {
    const res = await importSemanticModelYaml(build({
      extra: joined('oc', `    ${line.replace('%s', 'd'.repeat(2005))}\n`),
    }), opts);

    expect([...res.warnings, ...res.errors]).toEqual([strict ?
      "relationship 'oc': 'description' has 2005 characters; shorten it to 2000 or fewer." :
      `relationship 'oc': truncated 'description' from 2005 to 2000 characters.`,
    ]);
    expect(res.files.map(f => loadModels(f.content).models[0].relationships[0].description))
        .toEqual(strict ? [] : ['d'.repeat(2000)]);
  });

  test('counts a description without its surrounding whitespace, as push does', async () => {
    const input = googleDoc({
      extra: joined('oc', `    description: |\n      ${'d'.repeat(2000)}\n`),
    });
    const res = await importSemanticModelYaml(input, {strict: true});

    expect(res.errors).toEqual([]);
    expect(res.files.map(f => f.content)).toEqual([input]);
  });

  test('cuts a description before a surrogate pair it would split', async () => {
    const res = await importSemanticModelYaml(ossieDoc({
      extra: joined('oc', `    description: " ${'d'.repeat(1999)}\u{1F600}${'d'.repeat(10)} "\n`),
    }), {flavor: 'google'});

    expect(res.warnings).toEqual(
        [`relationship 'oc': truncated 'description' from 2011 to 1999 characters.`]);
    expect(res.files[0].content).toContain(`description: "${'d'.repeat(1999)}"\n`);
  });

  test.each([
    ['bare source in strict mode', googleDoc({source: 'orders'})],
    [
      'non-SQL dialect in strict mode', googleDoc({
        fieldExpr:
            '{\n          nonportable_dialects: [{dialect: MDX, expression: "1"}, {dialect: BIGQUERY, expression: "order_id"}]\n        }'
      })
    ],
    [
      'query source in strict mode',
      googleDoc({source: '"SELECT * FROM orders"'})
    ],
    [
      'multi-dialect metric with blank SQL entry',
      googleDoc({
        extra:
            'metrics:\n  - name: m1\n    expression:\n      nonportable_dialects: [{dialect: BIGQUERY, expression: "COUNT(*)"}, {dialect: ANSI_SQL, expression: "   "}]\n',
      }),
    ],
    [
      'metric with empty-string entity anchor',
      googleDoc({
        extra:
            'metrics:\n  - name: m1\n    entity: ""\n    expression: {sql: "COUNT(*)"}\n',
      }),
    ],
  ])('reports %s as an error', async (_, input) => {
    const res = await importSemanticModelYaml(input, {strict: true});

    expect(res.ok).toBe(false);
    expect(res.files).toEqual([]);
  });
});

describe('first-party flavor conversion (vanilla <-> Google)', () => {
  const googleModelYaml = `
version: "0.3.0.dev0/google"
name: retail
ai_context:
  instructions: "Retail model"
  synonyms: [commerce]
  examples: ["total orders"]
  custom:
    owner: analytics
    flag: "yes"
deployments:
  - name: prod_bq
    target: bigquery.googleapis.com/projects/acme/datasets/sales/propertyGraphs/retail
    profile: prod
entities:
  - name: orders
    source: ${BQ_TABLE}
    primary_key: [order_id]
    extends: [base_orders]
    fields:
      - name: order_id
        expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: "order_id"}]}
      - name: order_status
        expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: "order_status"}]}
  - name: base_orders
    source: ${BQ_TABLE}
    primary_key: [order_id]
    fields:
      - name: order_id
        datatype: Integer
        expression:
          nonportable_dialects:
            - dialect: BIGQUERY
              expression: "order_id"
  - name: customers
    source: ${BQ_TABLE}
    primary_key: [order_id]
    fields:
      - name: order_id
        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: order_id}]}
relationships:
  - name: order_base
    from: orders
    to: customers
    from_columns: [order_id]
    to_columns: [order_id]
    description: "Order to base"
metrics:
  - name: total_orders
    entity: orders
    expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: "COUNT(*)"}]}
`;
  const longSql =
      `CASE WHEN order_id > 0 THEN 'known order' ELSE 'unknown order' END`;
  const profileYaml = `
name: prod
entities:
  - name: orders
    source: ${BQ_TABLE}
    primary_key: [order_id]
    fields:
      - name: order_id
        expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}]}
      - name: order_status
        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: "${longSql}"}]}
  - name: base_orders
    source: ${BQ_TABLE}
    primary_key: [order_id]
    fields: [{name: order_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}]}}]
  - name: customers
    source: ${BQ_TABLE}
    primary_key: [order_id]
    fields: [{name: order_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}]}}]
relationships:
  - name: order_base
    from_columns: [order_id]
    to_columns: [order_id]
`;

  test(
      'converts vanilla 0.3.0.dev0 with GOOGLE blocks and custom ai_context to Google flavor and profile files',
      async () => {
        const input = `
version: "0.3.0.dev0"
name: retail
ai_context:
  instructions: "Retail model"
  owner: analytics
datasets:
  - name: orders
    source: ${BQ_TABLE}
    primary_key: [order_id]
    fields:
      - name: order_id
        expression:
          nonportable_dialects:
            - dialect: SNOWFLAKE
              expression: "order_id"
    ai_context:
      tier: gold
    nonportable_extensions:
      - vendor_name: GOOGLE
        data:
          extends: [base_orders]
  - name: base_orders
    source: ${BQ_TABLE}
    primary_key: [order_id]
    fields:
      - name: order_id
        expression:
          nonportable_dialects:
            - dialect: BIGQUERY
              expression: "order_id"
  - name: customers
    source: ${BQ_TABLE}
    primary_key: [order_id]
    fields:
      - name: order_id
        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: order_id}]}
relationships:
  - name: order_base
    from: orders
    to: customers
    from_columns: [order_id]
    to_columns: [order_id]
    nonportable_extensions:
      - vendor_name: GOOGLE
        data:
          description: "Order to base"
metrics:
  - name: total_orders
    expression:
      nonportable_dialects:
        - dialect: BIGQUERY
          expression: "COUNT(*)"
    nonportable_extensions:
      - vendor_name: GOOGLE
        data:
          entity: orders
      - vendor_name: DBT
        data:
          keep: true
nonportable_extensions:
  - vendor_name: GOOGLE
    data:
      deployments:
        - name: prod_bq
          target: bigquery.googleapis.com/projects/acme/datasets/sales/propertyGraphs/retail
          profile: prod
      profiles:
        - name: prod
          entities:
            - name: orders
              source: ${BQ_TABLE}
              primary_key: [order_id]
              fields:
                - name: order_id
                  expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}]}
            - name: base_orders
              source: ${BQ_TABLE}
              primary_key: [order_id]
              fields:
                - name: order_id
                  expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}]}
            - name: customers
              source: ${BQ_TABLE}
              primary_key: [order_id]
              fields:
                - name: order_id
                  expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}]}
          relationships:
            - name: order_base
              from_columns: [order_id]
              to_columns: [order_id]
`;
        const res = await importSemanticModelYaml(
            input, {flavor: 'google', strict: true, transpile: true});

        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.files.map(f => f.fileName)).toEqual([
          'retail.yaml',
          'retail.profile.prod.yaml',
        ]);
        const parsedModelDoc = yaml.parse(res.files[0].content);
        expect(parsedModelDoc.version).toBe('0.3.0.dev0/google');
        expect(parsedModelDoc.datasets).toBeUndefined();
        expect(parsedModelDoc.ai_context.custom).toEqual({
          owner: 'analytics',
        });
        expect(res.files[0].content).not.toContain('vendor_name: GOOGLE');
        const loaded = loadModels(res.files[0].content).models[0];
        expect(loaded.entities[0].fields[0].dialects).toEqual([
          {dialect: 'SNOWFLAKE', expression: 'order_id'},
          {dialect: 'BIGQUERY', expression: 'order_id'},
        ]);
        expect(loaded.entities[0].aiContext?.additionalProperties).toEqual({
          tier: 'gold',
        });
        expect(loaded.entities[0].extends).toEqual(['base_orders']);
        expect(loaded.relationships[0].description).toBe('Order to base');
        expect(loaded.metrics[0].authoredEntity).toBe('orders');
        expect(loaded.metrics[0].customExtensions).toEqual([
          {vendorName: 'DBT', data: {keep: true}},
        ]);
        expect(loaded.deployments).toEqual([
          {
            name: 'prod_bq',
            target:
                'bigquery.googleapis.com/projects/acme/datasets/sales/propertyGraphs/retail',
            profile: 'prod',
          },
        ]);
        const loadedProfile = loadProfileFile(res.files[1].content, 'prod');
        // Each entity's order_id, as the profile restates it.
        const fields = [{
          name: 'order_id', expression: 'order_id',
          dialects: [{dialect: 'ANSI_SQL' as const, expression: 'order_id'}],
        }];
        expect(loadedProfile).toEqual({
          name: 'prod',
          entities: [
            {
              name: 'orders',
              source: BQ_TABLE,
              primaryKey: ['order_id'],
              fields,
            },
            {
              name: 'base_orders',
              source: BQ_TABLE,
              primaryKey: ['order_id'],
              fields,
            },
            {name: 'customers', source: BQ_TABLE, primaryKey: ['order_id'], fields},
          ],
          relationships: [
            {name: 'order_base', fromColumns: ['order_id'], toColumns: ['order_id']},
          ],
        });
      });

  test(
      'converts Google-flavor 0.3.0.dev0/google with profile files and Google constructs to vanilla 0.3.0.dev0',
      async () => {
        const res = await importSemanticModelYaml(googleModelYaml, {
          flavor: 'ossie',
          strict: true,
          profileFiles: [
            {fileName: 'retail.profile.prod.yaml', content: profileYaml},
          ],
        });

        expect(res.ok).toBe(true);
        expect(res.errors).toEqual([]);
        expect(res.files).toHaveLength(1);
        expect(res.files[0].fileName).toBe('retail.yaml');
        const parsedVanillaDoc = yaml.parse(res.files[0].content);
        expect(parsedVanillaDoc.version).toBe('0.3.0.dev0');
        expect(parsedVanillaDoc.entities).toBeUndefined();
        expect(parsedVanillaDoc.ai_context.owner).toBe('analytics');
        expect(parsedVanillaDoc.ai_context.custom).toBeUndefined();
        // A YAML 1.1 reader would read a plain `yes` as true.
        expect(res.files[0].content).toContain('flag: "yes"');
        const loaded = loadModels(res.files[0].content).models[0];
        expect(loaded.entities[0].fields[0].dialects).toEqual([
          {dialect: 'ANSI_SQL', expression: 'order_id'},
        ]);
        expect(loaded.entities[0].extends).toEqual(['base_orders']);
        expect(loaded.relationships[0].description).toBe('Order to base');
        expect(loaded.metrics[0].authoredEntity).toBe('orders');
        expect(loaded.deployments?.[0].name).toBe('prod_bq');
        expect(loaded.profiles?.map(p => p.name)).toEqual(['prod']);
        expect(loaded.aiContext?.additionalProperties).toEqual({
          owner: 'analytics',
          flag: 'yes',
        });
      });

  test(
      'reports all conversion gaps in a single run when converting to vanilla',
      async () => {
        const input = `
version: "0.3.0.dev0/google"
name: retail
entities:
  - name: orders
    source: ${BQ_TABLE}
    primary_key: [order_id]
    fields:
      - name: order_id
        expression: {sql: "order_id"}
      - name: amount
        datatype: Decimal
  - name: base_entity
    abstract: true
  - name: unbound_entity
    fields:
      - name: id
        expression: {sql: "id"}
relationships:
  - name: rel_no_cols
    from: orders
    to: unbound_entity
    description: "Has GOOGLE block description"
actions:
  - name: act1
    parameters:
      - name: p1
        type: String
constraints:
  - name: con1
    judgment: "Always valid"
    on_violation: reject
`;
        const res = await importSemanticModelYaml(
            input, {flavor: 'ossie', strict: true});

        expect(res.ok).toBe(false);
        expect(res.files).toEqual([]);
        expect(res.errors).toEqual([
          `Cannot convert 'retail' to version '0.3.0.dev0': action 'act1' is not supported in version '0.3.0.dev0'.`,
          `Cannot convert 'retail' to version '0.3.0.dev0': constraint 'con1' is not supported in version '0.3.0.dev0'.`,
          `Cannot convert 'retail' to version '0.3.0.dev0': field 'orders.amount' has no 'expression'.`,
          `Cannot convert 'retail' to version '0.3.0.dev0': entity 'base_entity' is 'abstract', which version '0.3.0.dev0' does not support.`,
          `Cannot convert 'retail' to version '0.3.0.dev0': entity 'unbound_entity' has no 'source'.`,
          `Cannot convert 'retail' to version '0.3.0.dev0': relationship 'rel_no_cols' has no join columns ('from_columns' and 'to_columns').`,
        ]);
      });

  test('refuses invalid GOOGLE block when converting to Google flavor: legacy deploymentTargets',
      async () => {
        const input = ossieDoc({
          extra: `nonportable_extensions:
  - vendor_name: GOOGLE
    data:
      deploymentTargets:
        - "//bigquery.googleapis.com/projects/acme/datasets/sales/propertyGraphs/retail"
`,
        });
        const res = await importSemanticModelYaml(
            input, {flavor: 'google', strict: true});

        expect(res.ok).toBe(false);
        expect(res.files).toEqual([]);
        expect(res.errors.some(e => e.includes(
            `model 'retail': 'deploymentTargets' is no longer supported; use 'deployments' inside the GOOGLE nonportable_extensions block instead, for example deployments: [{name: default, target: <target>}].`)))
            .toBe(true);
      });

  // [label, model filename, profile files, push's error]
  test.each([
    ['the reserved name', 'retail.yaml', [['retail.profile.default.yaml', 'name: default\n']],
     "Profile file 'retail.profile.default.yaml' has profile name 'default', which is " +
     "reserved for the inline bindings in 'retail.yaml'; remove it."],
    ['names that differ only in letter case', 'retail.yaml',
     [['retail.profile.PROD.yaml', 'name: PROD\n'], ['retail.profile.prod.yaml', 'name: prod\n']],
     "Profile files 'retail.profile.PROD.yaml' and 'retail.profile.prod.yaml' name the same " +
     'profile; profile names are unique ignoring case.'],
    ['an unknown key in a profile', 'retail.yaml', [['retail.profile.prod.yaml', 'name: prod\nbogus: 1\n']],
     "[retail.profile.prod.yaml] profile 'prod': unknown key 'bogus'; it takes 'name', " +
     "'entities', 'entities_exclude', 'relationships', 'metrics_exclude' and 'actions'"],
    ['a file rule after a profile that does not load', 'retail.yaml',
     [['retail.profile.a.yaml', 'name: a\nbogus: 1\n'], ['retail.profile.b.yaml', 'name: c\n']],
     "Profile file 'retail.profile.b.yaml' declares name 'c', which does not match filename suffix 'b'."],
    ['a name that breaks the naming rule', 'sales.yaml', [['sales.profile.-us.yaml', 'name: -us\n']],
     "Profile file 'sales.profile.-us.yaml' has profile name '-us'; a profile name is a letter " +
     'followed by letters, digits, underscores and hyphens.'],
    ['a bad profile filename after an earlier profile with a name mismatch', 'retail.yaml',
     [['retail.profile.a.yaml', 'name: wrong\n'], ['retail.profile.z$.yaml', 'name: z$\n']],
     "Profile file 'retail.profile.z$.yaml' has profile name 'z$'; a profile name is a letter " +
     'followed by letters, digits, underscores and hyphens.'],
    ['a model file whose name differs from its model name', 'sales.yaml',
     [['sales.profile.prod.yaml', 'name: prod\n']],
     "Profile file 'sales.profile.prod.yaml' is named after 'sales.yaml', which declares model " +
     "'retail'; a profile file is named after its model, so name the model file and its profile " +
     "files after 'retail'."],
  ])('refuses %s when converting to vanilla, in push\'s words', async (_, fileName, files, error) => {
    const res = await importSemanticModelYaml(googleDoc(), {
      flavor: 'ossie', strict: true, fileName,
      profileFiles: files.map(([fileName, content]) => ({fileName, content})),
    });
    expect([res.files, res.errors]).toEqual([[], [error]]);
  });

  test('stops after profile attachment errors without reporting vanilla conversion gaps', async () => {
    const res = await importSemanticModelYaml(
        googleDoc({extra: '  - name: party\n    abstract: true\n'}), {
          flavor: 'ossie', strict: true, fileName: 'sales.yaml',
          profileFiles: [{fileName: 'sales.profile.prod.yaml', content: 'name: prod\n'}],
        });
    expect(res.ok).toBe(false);
    expect(res.files).toEqual([]);
    expect(res.errors).toEqual([
      "Profile file 'sales.profile.prod.yaml' is named after 'sales.yaml', which declares model " +
      "'retail'; a profile file is named after its model, so name the model file and its profile " +
      "files after 'retail'.",
    ]);
  });

  test('reports a bad profile filename before a YAML syntax error in an earlier sibling on same-flavor Google import', async () => {
    const res = await importSemanticModelYaml(googleDoc(), {
      flavor: 'google', strict: true, fileName: 'retail.yaml',
      profileFiles: [
        {fileName: 'retail.profile.alpha.yaml', content: 'name: [broken\n'},
        {fileName: 'retail.profile.z$.yaml', content: 'name: z$\n'},
      ],
    });
    expect(res.files).toEqual([]);
    expect(res.errors).toEqual([
      "Profile file 'retail.profile.z$.yaml' has profile name 'z$'; a profile name is a letter " +
      'followed by letters, digits, underscores and hyphens.',
    ]);
  });

  test('still reports a YAML syntax error in a validly named profile on strict same-flavor Google import', async () => {
    const res = await importSemanticModelYaml(googleDoc(), {
      flavor: 'google', strict: true, fileName: 'retail.yaml',
      profileFiles: [{fileName: 'retail.profile.prod.yaml', content: 'name: [broken\n'}],
    });
    expect(res.ok).toBe(false);
    expect(res.files).toEqual([]);
    expect(res.errors).toEqual([
      expect.stringContaining("Profile file 'retail.profile.prod.yaml' does not parse: "),
    ]);
  });

  test('reports model-file name mismatch before a YAML syntax error in its sibling profile', async () => {
    const res = await importSemanticModelYaml(googleDoc(), {
      flavor: 'google', strict: true, fileName: 'sales.yaml',
      profileFiles: [{fileName: 'sales.profile.prod.yaml', content: 'name: [broken\n'}],
    });
    expect(res.ok).toBe(false);
    expect(res.files).toEqual([]);
    expect(res.errors).toEqual([
      "Profile file 'sales.profile.prod.yaml' is named after 'sales.yaml', which declares model " +
      "'retail'; a profile file is named after its model, so name the model file and its profile " +
      "files after 'retail'.",
    ]);
  });

  test('skips transpiling rejected profile files in strict mode', async () => {
    const model03 =
        'version: "0.3.0.dev0/google"\nname: retail\nentities:\n  - name: orders\n' +
        `    source: ${BQ_TABLE}\n    primary_key: [order_id]\n    fields:\n` +
        '      - name: order_id\n' +
        '        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: order_id}]}\n';
    const spProfile =
        'name: sp\nentities:\n  - name: orders\n' +
        `    source: ${SPANNER_TABLE}\n    primary_key: [order_id]\n    fields:\n` +
        '      - name: order_id\n        expression: {sql: "COALESCE(order_id, 0)"}\n';
    let dialectLookups = 0;
    const res03 = await importSemanticModelYaml(model03, {
      flavor: 'google', strict: true, transpile: true, fileName: 'sales.yaml',
      profileFiles: [{fileName: 'sales.profile.sp.yaml', content: spProfile}],
      readDialects: async () => {
        dialectLookups++;
        return {dialects: new Map(), databases: new Map(), failures: new Map()};
      },
    });
    expect(dialectLookups).toBe(0);
    expect(res03.ok).toBe(false);
    expect(res03.warnings).toEqual([]);
    expect(res03.errors).toEqual([
      "Profile file 'sales.profile.sp.yaml' is named after 'sales.yaml', which declares model " +
      "'retail'; a profile file is named after its model, so name the model file and its profile " +
      "files after 'retail'.",
    ]);
  });

  test('does not leak rejected profile files into 0.3.0 siblingProfiles or transpileOutcome', async () => {
    const baseModel =
        'version: "0.3.0.dev0/google"\nname: retail\nentities:\n  - name: orders\n' +
        `    source: ${BQ_TABLE}\n    primary_key: [order_id]\n    fields:\n` +
        '      - name: order_id\n' +
        '        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: order_id}]}\n' +
        '      - name: gross\n' +
        '        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: gross}]}\n';
    const modelWithMetric =
        `${baseModel}    metrics:\n      - name: total\n        expression: {sql: "SUM(source.gross)"}\n`;
    const shadowingProfile =
        'name: prod\nentities:\n  - name: orders\n' +
        `    source: ${BQ_PREFIX}/tables/orders_prod\n    primary_key: [order_id]\n    fields:\n` +
        '      - name: order_id\n' +
        '        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: order_id}]}\n' +
        '      - name: gross\n' +
        '        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: gross_other}]}\n';
    const resShadow = await importSemanticModelYaml(modelWithMetric, {
      flavor: 'google', strict: true, fileName: 'sales.yaml',
      profileFiles: [{fileName: 'sales.profile.prod.yaml', content: shadowingProfile}],
    });
    expect(resShadow.ok).toBe(false);
    expect(resShadow.warnings).toEqual([
      expect.stringContaining('--transpile'),
    ]);

    const transpilableProfile =
        'name: prod\nentities:\n  - name: orders\n' +
        `    source: ${BQ_PREFIX}/tables/orders_prod\n    primary_key: [order_id]\n    fields:\n` +
        '      - name: order_id\n        expression: {sql: "COALESCE(order_id, 0)"}\n';
    let outcomeCalls = 0;
    const resClean = await importSemanticModelYaml(baseModel, {
      flavor: 'google', strict: true, fileName: 'sales.yaml',
      profileFiles: [{fileName: 'sales.profile.prod.yaml', content: transpilableProfile}],
      transpileOutcome: async () => {
        outcomeCalls++;
        return null;
      },
    });
    expect(outcomeCalls).toBe(0);
    expect(resClean.ok).toBe(false);
    expect(resClean.errors).toEqual([
      "Profile file 'sales.profile.prod.yaml' is named after 'sales.yaml', which declares model " +
      "'retail'; a profile file is named after its model, so name the model file and its profile " +
      "files after 'retail'.",
    ]);
  });

  test(
      'round-trips Google flavor to vanilla and back with equal loaded IR and preserves canonical files identically',
      async () => {
        const toVanilla = await importSemanticModelYaml(googleModelYaml, {
          flavor: 'ossie',
          strict: true,
          profileFiles: [
            {fileName: 'retail.profile.prod.yaml', content: profileYaml},
          ],
        });
        const canonicalGoogle =
            await importSemanticModelYaml(toVanilla.files[0].content, {
              flavor: 'google',
              strict: true,
            });
        const vanillaAgain =
            await importSemanticModelYaml(canonicalGoogle.files[0].content, {
              flavor: 'ossie',
              strict: true,
              profileFiles: canonicalGoogle.files.slice(1),
            });
        const roundTrippedCanonical =
            await importSemanticModelYaml(vanillaAgain.files[0].content, {
              flavor: 'google',
              strict: true,
            });

        expect(toVanilla.ok).toBe(true);
        expect(canonicalGoogle.ok).toBe(true);
        const origIr = loadModels(googleModelYaml).models[0];
        const roundTripIr =
            loadModels(canonicalGoogle.files[0].content).models[0];
        expect(roundTripIr.entities[0].fields[0].dialects).toEqual([
          {dialect: 'ANSI_SQL', expression: 'order_id'},
        ]);
        expect(roundTripIr.metrics[0].dialects).toEqual([
          {dialect: 'ANSI_SQL', expression: 'COUNT(*)'},
        ]);
        expect(roundTripIr).toEqual(origIr);
        expect(loadProfileFile(canonicalGoogle.files[1].content, 'prod'))
            .toEqual(loadProfileFile(profileYaml, 'prod'));
        expect(roundTrippedCanonical.files).toEqual(canonicalGoogle.files);
        // Long SQL stays on one line in the GOOGLE block and the profile file.
        expect(toVanilla.files[0].content).toContain(longSql);
        expect(canonicalGoogle.files[1].content)
            .toContain(`expression: ${longSql}\n`);
      });

  test.each([
    ['a padded description', 'description: "  Retail model  "\n'],
    ['a block description', 'description: |\n  Retail model.\n'],
    ['a string ai_context', 'ai_context: Retail model\n'],
    ['an empty metrics list', 'metrics: []  # none yet\n'],
    ['repeated synonyms', 'ai_context:\n  synonyms: [shop, shop, store]\n'],
    ['an empty ai_context', 'ai_context: {}\n'],
  ].flatMap(
      ([what, lines]): Array<[string, string, string, string | string[]]> => [
        [what, 'google', ossieDoc({modelAiContext: lines}), lines],
        [what, 'ossie', googleDoc({modelAiContext: lines}), lines],
      ]).concat([
    [
      'GOOGLE block values in their own keys', 'google',
      ossieDoc({
        modelDescription: 'Retail',
        modelAiContext:
            `nonportable_extensions: [{vendor_name: GOOGLE, data: {deployments: [{name: prod, target: "${BQ_PREFIX}/propertyGraphs/retail"}]}}]\n`,
        source: `${BQ_TABLE}\n    nonportable_extensions: [{vendor_name: GOOGLE, data: {extends: [base]}}]`,
        extra: `  - name: base\n    source: ${BQ_TABLE}\n    fields: []\n` +
            joined('self',
                `    nonportable_extensions: [{vendor_name: GOOGLE, data: {description: "  Self join.\\n"}}]\n`),
      }),
      [
        `description: "Retail"\ndeployments: [{name: prod, target: "${BQ_PREFIX}/propertyGraphs/retail"}]\n`,
        `    source: ${BQ_TABLE}\n    extends: [base]\n    primary_key:`,
        '    to_columns: [order_id]\n    description: "  Self join.\\n"\n',
      ],
    ],
    [
      'a description in a GOOGLE block', 'ossie',
      googleDoc({
        extra: joined('self',
            '    description: |\n      Self join.\n    nonportable_extensions:\n      - vendor_name: DBT\n        data: {}\n'),
      }),
      `        data: {}\n      - vendor_name: GOOGLE\n        data:\n          description: |\n            Self join.\n`,
    ],
    [
      'custom ai_context members where custom was', 'ossie',
      googleDoc({
        modelAiContext:
            'ai_context:\n  instructions: i\n  custom:\n    team: sales\n  synonyms: [s]\n',
        source: `${BQ_TABLE}\n    ai_context: {instructions: d, custom: {k: d}}`,
        fieldExpr: '{nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}]}\n        ai_context: {instructions: f, custom: {k: f}}',
        extra: joined('self', '    ai_context: {instructions: r, custom: {k: r}}\n') +
            'metrics:\n  - name: n\n    expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: COUNT(orders.order_id)}]}\n    ai_context: {instructions: m, custom: {k: m}}\n',
      }),
      [
        'ai_context:\n  instructions: i\n  team: sales\n  synonyms: [s]\n',
        ...['d', 'f', 'r', 'm'].map(x => `ai_context: {instructions: ${x}, k: ${x}}\n`),
      ],
    ],
    [
      'no empty value, abstract: false or empty actions', 'ossie',
      googleDoc({
        modelAiContext:
            'deployments: []\nai_context: {custom: {}}\nactions: []\nconstraints: []\n',
        source: `${BQ_TABLE}\n    abstract: false`,
        extra: joined('self', '    description: ""\n') + '# end\n',
      }),
      ossieDoc({extra: `${joined('self', '')}# end\n`}),
    ],
    [
      'the GOOGLE block after the entities that came before deployments', 'ossie',
      googleDoc({
        modelAiContext: '# Entities\n',
        extra: `deployments:\n  - name: prod\n    target: ${BQ_PREFIX}/propertyGraphs/retail\n`,
      }),
      ossieDoc({
        modelAiContext: '# Entities\n',
        extra: `nonportable_extensions:\n  - vendor_name: GOOGLE\n    data:\n      deployments:\n        - name: prod\n          target: ${BQ_PREFIX}/propertyGraphs/retail\n`,
      }),
    ],
  ]))('writes %s in a conversion to %s', async (_, flavor, input, lines) => {
    const res = await importSemanticModelYaml(
        input, {flavor: flavor as 'google' | 'ossie', strict: true});

    expect(res.errors).toEqual([]);
    for (const line of [lines].flat()) {
      expect(res.files[0].content).toContain(line);
    }
    const again =
        await importSemanticModelYaml(res.files[0].content, {strict: true});
    expect(again.files[0].content).toBe(res.files[0].content);
  });

  test.each<[string, string, Array<{fileName: string; content: string}>|undefined, RegExp]>([
    ['native empty extends', googleDoc({source: `${BQ_TABLE}\n    extends: []`}), undefined, /'extends' is an empty list/],
    ['native duplicate extends', googleDoc({
      source: `${BQ_TABLE}\n    extends: [base, base]`,
      extra: `  - name: base\n    source: ${BQ_TABLE}\n    primary_key: [order_id]\n    fields: [{name: order_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}]}}]\n`,
    }), undefined, /duplicate supertype 'base'/],
    ['vanilla GOOGLE-block empty extends', ossieDoc({
      source: `${BQ_TABLE}\n    nonportable_extensions: [{vendor_name: GOOGLE, data: {extends: []}}]`,
    }), undefined, /'extends' is an empty list/],
    ['vanilla GOOGLE-block duplicate extends', ossieDoc({
      source: `${BQ_TABLE}\n    nonportable_extensions: [{vendor_name: GOOGLE, data: {extends: [base, base]}}]`,
      extra: `  - name: base\n    source: ${BQ_TABLE}\n    primary_key: [order_id]\n    fields: [{name: order_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}]}}]\n`,
    }), undefined, /duplicate supertype 'base'/],
    ['sibling profile duplicate fields_exclude', googleDoc({}).replace(
      '      - name: order_id\n',
      '      - name: note\n        expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: note}]}\n      - name: order_id\n'),
    [{fileName: 'sales.profile.prod.yaml', content: `name: prod\nentities:\n  - name: orders\n    source: ${BQ_TABLE}\n    primary_key: [order_id]\n    fields: [{name: order_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}]}}]\n    fields_exclude: [note, note]\n`}],
    /'fields_exclude' lists 'note' twice/],
    ['vanilla GOOGLE-block profile duplicate fields_exclude', ossieDoc({
      modelAiContext: `nonportable_extensions: [{vendor_name: GOOGLE, data: {profiles: [{name: prod, entities: [{name: orders, source: "${BQ_TABLE}", primary_key: [order_id], fields: [{name: order_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}]}}], fields_exclude: [note, note]}]}]}}]\n`,
    }).replace('      - name: order_id\n', '      - name: note\n        expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: note}]}\n      - name: order_id\n'),
    undefined, /'fields_exclude' lists 'note' twice/],
  ])('first-party import rejects %s', async (_, input, profileFiles, pattern) => {
    const res = await importSemanticModelYaml(input, {strict: true, profileFiles});
    expect(res.ok).toBe(false);
    expect(res.errors.join('\n')).toMatch(pattern);
  });

  test.each([
    ['abstract: false', {source: `${BQ_TABLE}\n    abstract: false`}, '    abstract: false\n'],
    [
      'extends', {
        source: `${BQ_TABLE}\n    extends: [base]`,
        extra: `  - name: base\n    source: ${BQ_TABLE}\n    fields: []\n`,
      },
      '    extends: [base]\n',
    ],
    ['a relationship description', {extra: joined('self', '    description: Self join.\n')}, '    description: Self join.\n'],
    [
      'a metric entity',
      {extra: 'metrics:\n  - name: n\n    entity: orders\n    expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: COUNT(orders.order_id)}]}\n'},
      '    entity: orders\n',
    ],
    [
      'deployments',
      {modelAiContext: `deployments:\n  - name: prod\n    target: ${BQ_PREFIX}/propertyGraphs/retail\n`},
      'deployments:\n  - name: prod\n',
    ],
  ])('keeps %s that a third-party vanilla file writes as a native key, writing it as Google', async (_, overrides, line) => {
    const res = await importSemanticModelYaml(ossieDoc(overrides), {flavor: 'google'});

    expect(res.errors).toEqual([]);
    expect(res.files[0].content).toContain(line);
  });

  test('refuses a native profiles key in a third-party vanilla file written as Google', async () => {
    const res = await importSemanticModelYaml(
        ossieDoc({modelAiContext: 'profiles:\n  - name: prod\n'}),
        {flavor: 'google'});

    expect(res.errors).toEqual(
        [expect.stringContaining('inline \'profiles\' are not supported')]);
  });

  test('keeps a GOOGLE block when a strict import into vanilla completes a source', async () => {
    const block = `nonportable_extensions: [{vendor_name: GOOGLE, data: {deployments: [{name: prod, target: "${BQ_PREFIX}/propertyGraphs/retail"}]}}]\n`;
    const res = await importSemanticModelYaml(
        ossieDoc({source: 'orders', modelAiContext: block}),
        {strict: true, sourcePrefix: BQ_PREFIX});

    expect(res.errors).toEqual([]);
    expect(res.files[0].content).toContain(block);
  });

  test('refuses profileFiles beside a vanilla model, as push does', async () => {
    const doc = `version: "0.3.0.dev0"
name: retail
datasets:
  - name: orders
    source: ${BQ_TABLE}
    primary_key: [order_id]
    fields:
      - name: order_id
        expression: {sql: order_id}
`;
    const res = await importSemanticModelYaml(doc, {
      flavor: 'ossie',
      strict: true,
      profileFiles: [
        {
          fileName: 'retail.profile.default.yaml',
          content: 'name: default\nentities: [{name: orders, source: orders}]\n',
        },
      ],
    });

    expect(res.ok).toBe(false);
    expect(res.errors).toEqual([
      "Profile file 'retail.profile.default.yaml' sits beside 'retail.yaml', which is a " +
      '0.3.0.dev0 document; sibling profile files are Google-flavor only, and a 0.3.0.dev0 ' +
      'model keeps its profiles in its GOOGLE block.',
    ]);
  });

  test('reports no schema line removal when a first-party import stops', async () => {
    const input =
        '# yaml-language-server: $schema=ossie.json\n' +
        ossieDoc({
          fieldExpr: '{nonportable_dialects: [{dialect: MDX, expression: "order_id"}]}',
        });
    const res = await importSemanticModelYaml(
        input, {flavor: 'google', strict: true});

    expect(res.ok).toBe(false);
    expect(res.files).toEqual([]);
    expect(res.errors).not.toEqual([]);
    expect(res.warnings.join('\n')).not.toContain('schema line');
  });
});

test('drops the blank lines after `{` and `[` of a JSON file', async () => {
  // Blank lines follow `{` and `[`, and sit between two keys and between two
  // list items. Only the last two kinds stay. The empty list stays `[]`.
  const json = `{

  "version": "0.3.0.dev0",

  "name": "retail",
  "datasets": [

    {"name": "orders", "source": "orders", "primary_key": [

      "id"],

      "fields": [{"name": "id", "expression": {"nonportable_dialects": [{"dialect": "ANSI_SQL", "expression": "id"}]}}]},

    {"name": "items", "source": "items"}
  ],
  "relationships": []
}
`;

  const res = await importSemanticModelYaml(json);

  expect(res.warnings).toContain("Converted 'retail.yaml' to YAML.");
  expect(res.files[0].content).toBe(`version: 0.3.0.dev0

name: retail
datasets:
  - name: orders
    source: orders
    primary_key:
      - id

    fields:
      - name: id
        expression:
          nonportable_dialects:
            - dialect: ANSI_SQL
              expression: id

  - name: items
    source: items
relationships: []
`);
});

test('empty-argument FILTER advice respects GOOGLE-block extends, leaf datasets, multi-dataset filters, and invalid AGG precedence', async () => {
  const vanillaHier = (sql?: string) => JSON.stringify({
    version: '0.3.0.dev0', name: 'org',
    datasets: [
      {name: 'Person', source: BQ_TABLE, primary_key: ['id'], fields: [{name: 'id', expression: {sql: 'p_id'}}]},
      {name: 'Employee', source: BQ_TABLE, primary_key: ['id'], fields: [{name: 'id', expression: {sql: 'e_id'}}],
       nonportable_extensions: [{vendor_name: 'GOOGLE', data: {extends: ['Person']}}]},
    ],
    ...(sql ? {metrics: [{name: 'm', expression: {sql}}]} : {}),
  });
  expect(loadModels(vanillaHier()).models).toHaveLength(1);
  const supertype = await importSemanticModelYaml(
      vanillaHier('COUNT(*) FILTER (WHERE Person.id > 0)'), {flavor: 'ossie', strict: true});
  expect([supertype.ok, supertype.errors]).toEqual([
    false,
    ["metric 'm': COUNT with FILTER has no home dataset because a FILTER clause does not determine the home dataset; define a dataset-scoped metric on a concrete leaf dataset."],
  ]);
  const leaf = await importSemanticModelYaml(
      vanillaHier('COUNT(*) FILTER (WHERE Employee.id > 0)'), {flavor: 'ossie', strict: true});
  expect([leaf.ok, leaf.errors]).toEqual([
    false,
    ["metric 'm': COUNT with FILTER has no home dataset because a FILTER clause does not determine the home dataset; define a dataset-scoped metric on 'Employee'."],
  ]);
  const multi = await importSemanticModelYaml(
      vanillaHier('COUNT(*) FILTER (WHERE Person.id > 0 AND Employee.id > 0)'), {flavor: 'ossie', strict: true});
  expect([multi.ok, multi.errors]).toEqual([
    false,
    ["metric 'm': COUNT with FILTER has no home dataset because a FILTER clause does not determine the home dataset, and a FILTER predicate may read only one dataset; scope the FILTER predicate to one concrete leaf dataset and define a dataset-scoped metric on it."],
  ]);
  const badAgg = await importSemanticModelYaml(
      vanillaHier('AGG(*) + COUNT(*) FILTER (WHERE Employee.id > 0)'), {flavor: 'ossie', strict: true});
  expect(badAgg.ok).toBe(false);
  expect(badAgg.errors[0]).toContain("'AGG(*)' is not valid");
  expect(badAgg.errors[0]).not.toContain('has no home dataset');
});

test('strict first-party import skips readDialects when model source has outer whitespace', async () => {
  const input = `version: "0.3.0.dev0/google"
name: shop
entities:
  - name: orders
    source: " cloudsql.googleapis.com/projects/p/locations/us/instances/i/databases/d/tables/orders"
    primary_key: [id]
    fields:
      - name: id
        expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: id}]}
`;
  let readCalls = 0;
  const res = await importSemanticModelYaml(input, {
    flavor: 'google',
    strict: true,
    readDialects: async () => {
      readCalls++;
      return {dialects: new Map(), databases: new Map(), failures: new Map()};
    },
  });
  expect(res.ok).toBe(false);
  expect(readCalls).toBe(0);
  expect(res.warnings).toEqual([]);
  expect(res.errors.some(e => e.includes('remove the whitespace around source'))).toBe(true);

  const targetInput = `version: "0.3.0.dev0/google"
name: shop
deployments:
  - name: prod
    target: " cloudsql.googleapis.com/projects/p/locations/us/instances/i/databases/d/tables/orders"
entities:
  - name: orders
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders
    primary_key: [id]
    fields:
      - name: id
        expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: id}]}
`;
  let targetReadCalls = 0;
  const targetRes = await importSemanticModelYaml(targetInput, {
    flavor: 'google',
    strict: true,
    readDialects: async () => {
      targetReadCalls++;
      return {dialects: new Map(), databases: new Map(), failures: new Map()};
    },
  });
  expect(targetRes.ok).toBe(false);
  expect(targetReadCalls).toBe(0);
  expect(targetRes.errors.some(e => e.includes('remove the whitespace around target'))).toBe(true);

  // Strict mode with --source-prefix skips prefix rewrites, listEntryTables,
  // completeFromEntryGroup, and redundant sourceError on padded bare names
  // while still completing unpadded bare names.
  const paddedBare = `version: "0.3.0.dev0/google"
name: shop
entities:
  - name: orders
    source: " orders "
    primary_key: [id]
    fields:
      - name: id
        expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: id}]}
`;
  const spannerPrefix =
      'spanner.googleapis.com/projects/acme/instances/i/databases/db';
  let spannerReads = 0;
  const spannerPadded = await importSemanticModelYaml(paddedBare, {
    flavor: 'google',
    strict: true,
    sourcePrefix: spannerPrefix,
    readDialects: async () => {
      spannerReads++;
      return {dialects: new Map(), databases: new Map(), failures: new Map()};
    },
  });
  expect(spannerPadded.ok).toBe(false);
  expect(spannerReads).toBe(0);
  expect(spannerPadded.warnings).toEqual([]);
  expect(spannerPadded.errors).toEqual([
    expect.stringContaining("remove the whitespace around source 'orders'"),
  ]);

  // Non-completable padded bare names under --source-prefix still surface
  // offline prefix errors (0 RPCs) alongside the outer-whitespace error.
  let dottedReads = 0;
  const spannerDotted = await importSemanticModelYaml(
      paddedBare.replace('" orders "', `' "a.b" '`), {
        flavor: 'google',
        strict: true,
        sourcePrefix: spannerPrefix,
        readDialects: async () => {
          dottedReads++;
          return {dialects: new Map(), databases: new Map(), failures: new Map()};
        },
      });
  expect(spannerDotted.ok).toBe(false);
  expect(dottedReads).toBe(0);
  expect(spannerDotted.errors).toEqual([
    expect.stringContaining('remove the whitespace around source'),
    expect.stringContaining('Spanner table or schema name cannot hold a dot'),
  ]);

  let bqProjReads = 0;
  const bqProjPadded = await importSemanticModelYaml(paddedBare, {
    flavor: 'google',
    strict: true,
    sourcePrefix: 'bigquery.googleapis.com/projects/acme',
    readDialects: async () => {
      bqProjReads++;
      return {dialects: new Map(), databases: new Map(), failures: new Map()};
    },
  });
  expect(bqProjPadded.ok).toBe(false);
  expect(bqProjReads).toBe(0);
  expect(bqProjPadded.errors).toEqual([
    expect.stringContaining("remove the whitespace around source 'orders'"),
    expect.stringContaining("names no dataset, and neither does '--source-prefix'"),
  ]);

  let spannerCleanReads = 0;
  const spannerClean = await importSemanticModelYaml(
      paddedBare.replace('" orders "', 'orders'), {
        flavor: 'google',
        strict: true,
        sourcePrefix: spannerPrefix,
        readDialects: async () => {
          spannerCleanReads++;
          return {
            dialects: new Map([[spannerPrefix, 'SPANNER']]),
            databases: new Map(),
            failures: new Map(),
          };
        },
      });
  expect(spannerClean.ok).toBe(true);
  expect(spannerCleanReads).toBe(1);
  expect(spannerClean.files[0].content).toContain(`${spannerPrefix}/tables/orders`);

  // Padded strict Spanner and AlloyDB sources skip table-dependent vendor
  // dialect relabeling (GOOGLE_SQL, GOOGLESQL, POSTGRESQL) so import never
  // advises BIGQUERY/POSTGRES or false duplicate-dialect collisions, while
  // keeping TSQL -> SQLSERVER and unpadded sibling entities relabeled.
  const alloyPrefix =
      'alloydb.googleapis.com/projects/acme/locations/us-central1/clusters/c/databases/db/schemas/public';
  const alloyPadded = `version: "0.3.0.dev0/google"
name: shop
entities:
  - name: orders
    source: " orders "
    primary_key: [id]
    fields:
      - name: id
        expression: {nonportable_dialects: [{dialect: POSTGRESQL, expression: id}]}
`;
  let alloyReads = 0;
  const alloyRes = await importSemanticModelYaml(alloyPadded, {
    flavor: 'google',
    strict: true,
    sourcePrefix: alloyPrefix,
    readDialects: async () => {
      alloyReads++;
      return {dialects: new Map(), databases: new Map(), failures: new Map()};
    },
  });
  expect(alloyRes.ok).toBe(false);
  expect(alloyReads).toBe(0);
  expect(alloyRes.errors).toEqual([
    expect.stringContaining("remove the whitespace around source 'orders'"),
  ]);

  const spannerVendors = `version: "0.3.0.dev0/google"
name: shop
entities:
  - name: orders
    source: " ${spannerPrefix}/tables/orders "
    primary_key: [id]
    fields:
      - name: id
        expression:
          nonportable_dialects:
            - {dialect: BIGQUERY, expression: id}
            - {dialect: GOOGLE_SQL, expression: id}
            - {dialect: TSQL, expression: id}
    metrics:
      - name: rev
        expression: {nonportable_dialects: [{dialect: GOOGLESQL, expression: "SUM(id)"}]}
  - name: customers
    source: "${spannerPrefix}/tables/customers"
    primary_key: [id]
    fields:
      - name: id
        expression: {nonportable_dialects: [{dialect: GOOGLE_SQL, expression: id}]}
metrics:
  - name: total_orders
    entity: orders
    expression: {nonportable_dialects: [{dialect: GOOGLE_SQL, expression: "COUNT(orders.id)"}]}
  - name: joint_orders
    expression: {nonportable_dialects: [{dialect: GOOGLE_SQL, expression: "SUM(orders.id + customers.id)"}]}
`;
  let mixedReads = 0;
  const spannerVendorRes = await importSemanticModelYaml(spannerVendors, {
    flavor: 'google',
    strict: true,
    readDialects: async () => {
      mixedReads++;
      return {
        dialects: new Map([[spannerPrefix, 'SPANNER']]),
        databases: new Map(),
        failures: new Map(),
      };
    },
  });
  expect(spannerVendorRes.ok).toBe(false);
  expect(mixedReads).toBe(1);
  expect(spannerVendorRes.errors).toEqual([
    expect.stringContaining('remove the whitespace around source'),
    expect.stringContaining("field 'orders.id': write dialect 'TSQL' as 'SQLSERVER'"),
    expect.stringContaining("field 'customers.id': write dialect 'GOOGLE_SQL' as 'SPANNER'"),
  ]);

  const egPrefix = 'projects/acme/locations/us/entryGroups/eg';
  let egListCalls = 0;
  let egReads = 0;
  const egPadded = await importSemanticModelYaml(paddedBare, {
    flavor: 'google',
    strict: true,
    sourcePrefix: egPrefix,
    listEntries: async function*() {
      egListCalls++;
      yield {
        name: `${egPrefix}/entries/orders`,
        fullyQualifiedName: 'snowflake:acme.retail.public.orders',
      };
    },
    readDialects: async () => {
      egReads++;
      return {dialects: new Map(), databases: new Map(), failures: new Map()};
    },
  });
  expect(egPadded.ok).toBe(false);
  expect(egListCalls).toBe(0);
  expect(egReads).toBe(0);
  expect(egPadded.warnings).toEqual([]);
  expect(egPadded.errors).toEqual([
    expect.stringContaining("remove the whitespace around source 'orders'"),
  ]);

  const mixedEgYaml = `version: "0.3.0.dev0/google"
name: shop
entities:
  - name: orders
    source: orders
    primary_key: [id]
    fields:
      - name: id
        expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: id}]}
  - name: items
    source: " items "
    primary_key: [id]
    fields:
      - name: id
        expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: id}]}
`;
  let mixedListCalls = 0;
  const seenTexts: string[] = [];
  const mixedEg = await importSemanticModelYaml(mixedEgYaml, {
    flavor: 'google',
    strict: true,
    sourcePrefix: egPrefix,
    listEntries: async function*() {
      mixedListCalls++;
      yield {
        name: `${egPrefix}/entries/orders`,
        fullyQualifiedName: 'snowflake:acme.retail.public.orders',
      };
      yield {
        name: `${egPrefix}/entries/items`,
        fullyQualifiedName: 'snowflake:acme.retail.public.items',
      };
    },
    readDialects: async (texts) => {
      seenTexts.push(...texts);
      return {
        dialects: new Map([[`${egPrefix}/entries/orders`, 'SNOWFLAKE']]),
        databases: new Map(),
        failures: new Map(),
      };
    },
  });
  expect(mixedEg.ok).toBe(false);
  expect(mixedListCalls).toBe(1);
  expect(seenTexts.join('\n')).toContain(`${egPrefix}/entries/orders`);
  expect(seenTexts.join('\n')).not.toContain(`${egPrefix}/entries/items`);
  expect(mixedEg.errors).toEqual([
    expect.stringContaining("remove the whitespace around source 'items'"),
  ]);
});
