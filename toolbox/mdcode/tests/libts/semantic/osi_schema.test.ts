// Guardrail: every YAML fixture under tests/libts/semantic/fixtures must be a
// valid document of the flavor its `version:` declares.
//
// A vanilla `0.2.0.dev0` document is validated against the vendored Apache
// Ossie schema (fixtures/ossie/osi-schema.json; see that directory's README),
// the same JSON Schema check the Apache validator runs as its first step. A
// vanilla `0.3.0.dev0` document is validated against the vendored Apache Ossie
// 0.3.0.dev0 schema (fixtures/ossie/ossie-schema.json). A `0.2.0.dev0/google`
// document is validated against the published Google flavor schema
// (docs/semantic-model/osi-google-schema.json), and a `0.3.0.dev0/google`
// document against docs/semantic-model/ossie-google-schema-0.3.json. A profile
// file is validated against the ProfileDocument of the schema for the version
// of the model file beside it. All are Draft 2020-12, checked in-process with
// ajv. This catches fixtures drifting from the spec, so the loader's own tests
// exercise only valid input.

import { describe, test, expect } from 'bun:test';
import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020';
import * as yaml from 'yaml';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { basename, dirname, join } from 'path';
import { profileFileName, vanillaSiblingError } from '../../../src/libts/layouts/semantic-model';
import { FormatVersion, fromDocument, googleVersionOf, keepsBlockProfiles, SemanticModelError, writtenVersion } from '../../../src/libts/semantic/loader';
import { resolveModelDeployments } from '../../../src/libts/semantic/deployment_target';
import { ALLOWED_DIALECTS, OSSIE_0_3_VERSION } from '../../../src/libts/semantic/ir';
import { nameProblem } from '../../../src/libts/semantic/names';
import { applyProfile, loadProfileFile, reservedProfileNameError, validateProfileCompleteness } from '../../../src/libts/semantic/resolve_profiles';
import { undeclaredProfileError } from '../../../src/libts/semantic/resolve_profiles';
import { validateDeployments, validateInlineDialects, validatePushRequirements } from '../../../src/libts/semantic/validate';
import { pinOssie03, withOssie03 } from '../ossie03';

pinOssie03('0');

const fixturesDir = join(__dirname, 'fixtures');
const docsDir = join(__dirname, '..', '..', '..', 'docs', 'semantic-model');
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

// strict:false: the vanilla schema is authored by a third party; we validate
// documents against it, not the schema's own meta-style.
const ajv = new Ajv2020({ allErrors: true, strict: false });

// The validator for each flavor, keyed by the `version` const its schema pins.
const validators = new Map<string, ValidateFunction>(
  [
    join(fixturesDir, 'ossie', 'osi-schema.json'),
    join(fixturesDir, 'ossie', 'ossie-schema.json'),
    join(docsDir, 'osi-google-schema.json'),
    join(docsDir, 'ossie-google-schema-0.3.json'),
  ].map(path => {
    const schema = readJson(path);
    return [schema.properties.version.const, ajv.compile(schema)];
  }));

// The validator for #/$defs/ProfileDocument in the schema of `validate`.
const profileDocumentOf = (validate: ValidateFunction) => ajv.getSchema(
    `${(validate.schema as {$id: string}).$id}#/$defs/ProfileDocument`)!;

const GOOGLE = '0.2.0.dev0/google';
const validateGoogle = validators.get(GOOGLE)!;
const validateProfile = profileDocumentOf(validateGoogle);

// Whether a model of `version` keeps its profiles in its GOOGLE blocks, as
// keepsBlockProfiles tells the layout. It asks with the 0.3 flag in the state
// that reads `version`.
const keepsBlock = (version: unknown) => (['0', '1'] as const)
  .some(flag => withOssie03(flag, () => keepsBlockProfiles(version)));

// The validator for the profile file `file` beside `modelFile`: the
// ProfileDocument of the schema for the model file's version. `model` is the
// parsed model file, or undefined when there is none. A model that keeps its
// profiles in its GOOGLE blocks has no profile file beside it.
function profileValidator(
    file: string, modelFile: string,
    model: {version?: unknown}|undefined): ValidateFunction {
  if (model === undefined) {
    throw new Error(`Profile file '${file}' has no model file '${modelFile}' beside it.`);
  }
  const version = model.version as FormatVersion;
  const validate = validators.get(version);
  if (!validate) throw new Error(`${modelFile}: unknown version '${version}'`);
  if (keepsBlock(version)) {
    throw new Error(vanillaSiblingError(file, modelFile, version));
  }
  return profileDocumentOf(validate);
}

// The parsed model file `modelFile` in the directory of `path`, or undefined
// when there is none.
function modelBeside(path: string, modelFile: string): {version?: unknown}|undefined {
  const modelPath = join(dirname(path), modelFile);
  return existsSync(modelPath) ?
    yaml.parse(readFileSync(modelPath, 'utf8')) ?? {} : undefined;
}

// Recursively collect every *.yaml/*.yml fixture, so a newly added fixture is
// schema-checked automatically without editing this file.
function yamlFixtures(dir: string): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(dir, {withFileTypes: true})) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...yamlFixtures(p));
    } else if (ent.name.endsWith('.yaml') || ent.name.endsWith('.yml')) {
      out.push(p);
    }
  }
  return out;
}

// The fixtures the schema cannot pass yet, by why. Each may fail only for
// that reason, so a new mistake in one of them is still caught.
type SchemaError = NonNullable<ValidateFunction['errors']>[number];
const EXCLUDED:
    Array<{files: Set<string>; reason: (e: SchemaError) => boolean}> = [];

// The schema's errors, one per line.
const describeErrors = (errors: SchemaError[]) =>
  errors.map(e => `  ${e.instancePath || '(root)'} ${e.message}`).join('\n');

// The schema's errors for `doc`, one per line, or undefined when it passes.
function schemaErrors(
  validate: ValidateFunction, doc: unknown): string|undefined {
  return validate(doc) ? undefined : describeErrors(validate.errors ?? []);
}

describe('fixtures are valid for their declared OSI flavor', () => {
  const fixtures = yamlFixtures(fixturesDir);

  test('at least one fixture is discovered', () => {
    expect(fixtures.length).toBeGreaterThan(0);
  });

  for (const path of fixtures) {
    const rel = path.slice(fixturesDir.length + 1);
    const excluded = EXCLUDED.find(x => x.files.has(rel));
    // An excluded fixture must still fail, so an entry is removed as soon as
    // its fixture validates, and fail only for the reason it is excluded.
    test(`${rel} ${excluded ? 'is still excluded' : 'validates'}`, () => {
      const doc = yaml.parse(readFileSync(path, 'utf8'));
      const profile = profileFileName(basename(path));
      const modelFile = `${profile?.model}.yaml`;
      const validate = profile ?
        profileValidator(basename(path), modelFile, modelBeside(path, modelFile)) :
        validators.get(doc?.version);
      if (!validate) throw new Error(`${rel}: unknown version '${doc?.version}'`);
      const errors = validate(doc) ? [] : validate.errors ?? [];
      if (excluded) {
        expect(errors.length).toBeGreaterThan(0);
        const other = errors.filter(e => !excluded.reason(e));
        if (other.length) {
          throw new Error(
            `${rel} fails for more than the reason it is excluded:\n${describeErrors(other)}`);
        }
      } else if (errors.length) {
        throw new Error(`Schema validation failed for ${rel}:\n${describeErrors(errors)}`);
      }
    });
  }
});

// Checks that the schema version constants stay in sync with writtenVersion.
// The 0.3.0.dev0/google schema defines the target 0.3 document shape before
// the loader and writer move off the semantic_model wrapper.
test('each version string kcmd writes with the 0.3 flag on has a schema', () => {
  const written = withOssie03('1', () => [writtenVersion('ossie'), writtenVersion('google')]);
  expect([...validators.keys()]).toEqual(expect.arrayContaining(written));
});

test('a profile fixture fails beside a vanilla model, a model of an unknown version or no model', () => {
  const error = (model?: {version?: unknown}) => {
    try {
      profileValidator('m.profile.p.yaml', 'm.yaml', model);
      return undefined;
    } catch (err) {
      return (err as Error).message;
    }
  };
  expect([{ version: OSSIE_0_3_VERSION }, { version: '0.2.0.dev0' }, { version: '9' }, undefined]
    .map(error)).toEqual([
    vanillaSiblingError('m.profile.p.yaml', 'm.yaml', OSSIE_0_3_VERSION),
    vanillaSiblingError('m.profile.p.yaml', 'm.yaml', '0.2.0.dev0'),
    "m.yaml: unknown version '9'",
    "Profile file 'm.profile.p.yaml' has no model file 'm.yaml' beside it.",
  ]);
});

// ---------------------------------------------------------------------------
// Agreement: the published schema and kcmd accept the same model documents.
// Each case is one document and whether it is valid. It is checked against the
// schema root and against what a Knowledge Catalog push accepts: the loader
// with bindingOptional, then resolveModelDeployments, undeclaredProfileError,
// validateInlineDialects, validateDeployments and validatePushRequirements, as
// the push command runs them.
// A case where the two disagree fails.
// ---------------------------------------------------------------------------

// Why kcmd rejects `doc` at push, or undefined when it accepts it.
function loaderErrors(doc: unknown): string|undefined {
  try {
    const { models } = fromDocument(doc, { bindingOptional: true });
    for (const model of models) {
      const resolved = resolveModelDeployments(model);
      if ('error' in resolved) return resolved.error;
      // The scope has one profile file, 'prod', as in the profile cases.
      const undeclared = undeclaredProfileError('doc', model, ['prod']);
      if (undeclared) return undeclared;
    }
    const errors = [
      ...models.flatMap(model => [
        ...validateInlineDialects(model, 'doc', {}),
        ...validateDeployments(model, 'doc', {})]),
      // Push checks the catalog's model as one that deploys nowhere.
      ...validatePushRequirements(
        models.map(model =>
          ({ document: 'doc', model: { ...model, deployments: [] } }))),
    ];
    return errors.length ? errors.join('\n') : undefined;
  } catch (err) {
    if (err instanceof SemanticModelError) return err.message;
    throw err;
  }
}

const SOURCE = {
  bigquery: 'bigquery.googleapis.com/projects/p/datasets/d/tables/orders',
  biglake: 'biglake.googleapis.com/projects/p/catalogs/c/namespaces/n/tables/orders',
  biglakeHive: 'biglake.googleapis.com/projects/p/catalogs/c/databases/db/tables/orders',
  spanner: 'spanner.googleapis.com/projects/p/instances/i/databases/db/tables/orders',
  alloydb: 'alloydb.googleapis.com/projects/p/locations/l/clusters/c/databases/db/schemas/s/tables/orders',
  cloudsqlMysql: 'cloudsql.googleapis.com/projects/p/locations/l/instances/i/databases/db/tables/orders',
  cloudsqlSchema: 'cloudsql.googleapis.com/projects/p/locations/l/instances/i/databases/db/schemas/s/tables/orders',
  thirdParty: 'projects/p/locations/l/entryGroups/sf/entries/acme.db.public.orders',
};
const TARGET = {
  bigquery: 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g',
  spanner: 'spanner.googleapis.com/projects/p/instances/i/databases/db/graphs/g',
  alloydb: 'alloydb.googleapis.com/projects/p/locations/l/clusters/c/databases/db',
};
// A broken variant of each form: a segment missing, added or malformed.
const BAD_SOURCE: Record<keyof typeof SOURCE, string> = {
  bigquery: 'bigquery.googleapis.com/projects/p/datasets/d/tables/orders.v2',
  biglake: 'biglake.googleapis.com/projects/p/catalogs/c/tables/orders',
  biglakeHive: 'biglake.googleapis.com/projects/p/catalogs/c/schemas/db/tables/orders',
  spanner: 'spanner.googleapis.com/projects/p/instances/i/tables/orders',
  alloydb: 'alloydb.googleapis.com/projects/p/locations/l/clusters/c/databases/db/tables/orders',
  cloudsqlMysql: 'cloudsql.googleapis.com/projects/p/instances/i/databases/db/tables/orders',
  cloudsqlSchema: 'cloudsql.googleapis.com/projects/p/locations/l/instances/i/schemas/s/tables/orders',
  thirdParty: 'projects/p/locations/l/entryGroups/@bigquery/entries/orders',
};
const BAD_TARGET: Record<keyof typeof TARGET, string> = {
  bigquery: 'bigquery.googleapis.com/projects/p/datasets/d/graphs/g',
  spanner: 'spanner.googleapis.com/projects/p/instances/i/databases/db/propertyGraphs/g',
  alloydb: 'alloydb.googleapis.com/projects/p/locations/l/clusters/c/instances/x/databases/db',
};

// A small valid Google-flavor model: two entities, a relationship, a metric.
function baseModel(): any {
  return {
    name: 'sales',
    entities: [
      { name: 'orders', source: SOURCE.bigquery, primary_key: ['id'],
        fields: [
          { name: 'id', expression: 'id' },
          { name: 'customer_id', expression: 'customer_id' },
        ] },
      { name: 'customers', source: SOURCE.bigquery.replace('orders', 'customers'),
        primary_key: ['id'], fields: [{ name: 'id', expression: 'id' }] },
    ],
    relationships: [{
      name: 'orders_to_customers', from: 'orders', to: 'customers',
      from_columns: ['customer_id'], to_columns: ['id'],
    }],
    metrics: [{ name: 'order_count', expression: 'COUNT(orders.id)' }],
  };
}

// Every Google extension at once. `entities` holds the entities; a case can
// rename the key to `datasets`.
function fullModel(): any {
  const ext = [{ vendor_name: 'DBT', data: '{"owner":"analytics"}' }];
  return {
    name: 'sales-analytics',
    description: 'Orders and the people who place them.',
    ai_context: { instructions: 'Revenue is net.', custom: { priority: 3 } },
    custom_extensions: ext,
    deployments: [{ name: 'prod', target: TARGET.bigquery }],
    entities: [
      { name: 'party', abstract: true, fields: [{ name: 'id' }] },
      { name: 'customers', extends: ['party'], source: SOURCE.bigquery,
        primary_key: ['id'], custom_extensions: ext,
        fields: [{ name: 'id', expression: 'id' }] },
      { name: 'orders', source: SOURCE.bigquery.replace('orders', 'o'),
        primary_key: ['id'],
        fields: [
          { name: 'id', expression: 'id', datatype: 'integer',
            custom_extensions: ext },
          { name: 'customer_id', expression: {
            dialects: [{ dialect: 'ANSI_SQL', expression: 'customer_id' }] } },
        ] },
    ],
    relationships: [{
      name: 'orders_to_customers', from: 'orders', to: 'customers',
      from_columns: ['customer_id'], to_columns: ['id'],
      description: 'Who placed the order.', custom_extensions: ext,
    }],
    metrics: [{
      name: 'order_count', entity: 'orders', expression: 'COUNT(orders.id)',
      custom_extensions: ext,
    }],
  };
}

// A document holding `model`, edited by `edit` when given.
function docOf(model: any, edit?: (m: any, doc: any) => void): any {
  const doc = { version: GOOGLE, semantic_model: [model] };
  edit?.(model, doc);
  return doc;
}
const base = (edit?: (m: any, doc: any) => void) => docOf(baseModel(), edit);

// A name of `length` characters that matches every name pattern.
const nameOf = (length: number) => 'n'.repeat(length);

// The part of baseModel that a kind of name or description sits on. The
// entity is `customers`, which only the relationship's `to` refers to.
type Part = 'model'|'entity'|'metric'|'relationship';
const partOf = (m: any, kind: Part) => ({
  model: m, entity: m.entities[1], metric: m.metrics[0],
  relationship: m.relationships[0] })[kind];
// Gives a kind of thing in baseModel a new name, and every reference to it.
function rename(m: any, kind: Part|'deployment', name: string): void {
  if (kind === 'deployment') m.deployments = [{ name, target: TARGET.bigquery }];
  else partOf(m, kind).name = name;
  if (kind === 'entity') m.relationships[0].to = name;
}

// `loaderBug` says why kcmd disagrees with the schema on this case: a bug,
// whose entry is removed once the loader is fixed, or a rule the schema does
// not state. The test then expects the disagreement.
type Case = [label: string, doc: any, valid: boolean, loaderBug?: string];

// One valid and one malformed case per source form, a table name with a
// space in each form, the '//' URI form, and a name with double quotes or
// backticks. Only a resource name's last part may hold a space, and not at
// its end.
function sourceCases(withSource: (source: string) => any): Case[] {
  return [
    ...(Object.keys(SOURCE) as (keyof typeof SOURCE)[]).flatMap((form): Case[] => [
      [`a ${form} source`, withSource(SOURCE[form]), true],
      [`a malformed ${form} source`, withSource(BAD_SOURCE[form]), false],
      [`a ${form} source whose table name holds a space`,
        withSource(SOURCE[form].replace(/orders$/, 'my orders')), form !== 'thirdParty'],
      [`a ${form} source whose table name begins with a space`,
        withSource(SOURCE[form].replace(/orders$/, ' orders')), form !== 'thirdParty'],
    ]),
    ['a source whose dataset name holds a space',
      withSource(SOURCE.bigquery.replace('datasets/d/', 'datasets/d x/')), false],
    ['a source whose table name holds a tab', withSource(SOURCE.bigquery.replace('orders', 'my\torders')), false],
    ['a source with a leading //', withSource(`//${SOURCE.bigquery}`), false],
    ['a source with a leading space', withSource(` ${SOURCE.bigquery}`), false],
    ['a source with a trailing space', withSource(`${SOURCE.bigquery} `), false],
    ['a source with double quotes', withSource(SOURCE.bigquery.replace('orders', '"orders"')), false],
    ['a source with backticks', withSource(SOURCE.bigquery.replace('orders', '`orders`')), false],
  ];
}

// The key and join column cases. `build` is base or profile; both put the
// key on entity 0 and the join columns on relationship 0.
function columnCases(build: (edit: (d: any) => void) => any): Case[] {
  return ([
    ['o_id', true], ['_id', true], ['`order id`', true],
    ['LOWER(cust_id)', false], ['customers.id', false], ['a,b', false],
    ['a`b', false],
  ] as const).flatMap(([column, valid]): Case[] => [
    [`primary_key column ${column}`,
      build(d => { d.entities[0].primary_key = [column]; }), valid],
    [`join column ${column}`,
      build(d => { d.relationships[0].from_columns = [column]; }), valid],
  ]);
}

// One test per case: the schema and kcmd each give the case's verdict.
function describeAgreement(
  title: string, validate: ValidateFunction,
  kcmdErrors: (doc: any) => string|undefined, cases: Case[]): void {
  describe(title, () => {
    for (const [label, doc, valid, loaderBug] of cases) {
      const verdict = valid ? 'valid' : 'invalid';
      test(`${label}: ${verdict}${loaderBug ? `, loader disagrees (${loaderBug})` : ''}`, () => {
        const schema = schemaErrors(validate, doc);
        const loader = kcmdErrors(doc);
        expect({ schema: schema === undefined, loader: loader === undefined },
          `schema:\n${schema ?? '  passes'}\nloader:\n  ${loader ?? 'passes'}`)
          .toEqual({ schema: valid, loader: loaderBug ? !valid : valid });
      });
    }
  });
}

const MODEL_CASES: Case[] = [
  ['a minimal model', base(), true],
  ['a full model with entities:', docOf(fullModel()), true],
  ['a full model with datasets:', docOf(fullModel(), m => {
    m.datasets = m.entities;
    delete m.entities;
  }), true],

  // Document shape.
  ['both entities: and datasets:', base(m => { m.datasets = m.entities; }), false],
  ['two models', base((m, d) => d.semantic_model.push(baseModel())), false],
  ['vendor_name GOOGLE', base(m => {
    m.custom_extensions = [{ vendor_name: 'GOOGLE', data: '{}' }];
  }), false],
  ['an inline profiles: key', base(m => { m.profiles = [{ name: 'p' }]; }), false],
  ['a deployment_target: key', base(m => { m.deployment_target = TARGET.bigquery; }), false],
  ['an unknown key on an entity', base(m => { m.entities[0].colour = 'red'; }), false],
  ['an empty deployments list', base(m => { m.deployments = []; }), true],
  ['an empty primary_key', base(m => { m.entities[0].primary_key = []; }), true],
  ["an empty primary_key on a relationship's target",
    base(m => { m.entities[1].primary_key = []; }), true,
    "push needs a key on a relationship's target; the schema checks each entity alone"],
  ['an empty primary_key on a concrete leaf entity a graph deploys', base(m => {
    m.deployments = [{ name: 'prod', target: TARGET.bigquery }];
    m.metrics = [];
    m.entities[0].primary_key = [];
  }), true,
    'a graph deployment needs a primary_key on every concrete leaf entity; the schema checks each entity alone'],

  // Dialects and datatypes.
  ['a dialect outside the list', base(m => {
    m.metrics[0].expression = { dialects: [{ dialect: 'DUCKDB', expression: 'COUNT(orders.id)' }] };
  }), false],
  ['a dialect in another case', base(m => {
    m.metrics[0].expression = { dialects: [{ dialect: 'BigQuery', expression: 'COUNT(orders.id)' }] };
  }), false],
  ['a datatype in any case', base(m => { m.entities[0].fields[0].datatype = 'dateTIMEtz'; }), true],
  ['an unknown datatype', base(m => { m.entities[0].fields[0].datatype = 'Text'; }), false],

  // ai_context.
  ['an unknown key in ai_context', base(m => { m.ai_context = { owner: 'x' }; }), false],
  ['custom holding a list', base(m => { m.ai_context = { custom: ['x'] }; }), false],
  ['synonyms inside custom', base(m => { m.ai_context = { custom: { synonyms: ['x'] } }; }), false],
  ['a non-string example', base(m => { m.ai_context = { examples: [1] }; }), false],
  ['a custom member named __proto__', base(m => {
    m.ai_context = { custom: JSON.parse('{"__proto__": 1}') };
  }), false],

  // Abstract entities have no table.
  ...([
    ['source', (e: any) => { e.source = SOURCE.bigquery; }],
    ['primary_key', (e: any) => { e.primary_key = ['id']; }],
    ['unique_keys', (e: any) => { e.unique_keys = [['id']]; }],
    ['a field expression', (e: any) => { e.fields[0].expression = 'id'; }],
  ] as const).map(([what, edit]): Case => [
    `an abstract entity with ${what}`,
    docOf(fullModel(), m => edit(m.entities[0])), false]),
  ['an abstract entity with an empty primary_key',
    docOf(fullModel(), m => { m.entities[0].primary_key = []; }), false,
    'push refuses only a non-empty key on an abstract entity'],

  // Descriptions: the model, an entity, a metric and a relationship hold 2000.
  ...(['model', 'entity', 'metric', 'relationship'] as const).flatMap(kind =>
    [2000, 2001].map((n): Case => [
      `a ${kind} description of ${n} characters`,
      base(m => { partOf(m, kind).description = 'd'.repeat(n); }), n === 2000])),
  ['a model description of 1001 emoji', base(m => { m.description = '\u{1F600}'.repeat(1001); }),
    true, 'Dataplex and push count UTF-16 code units; JSON Schema counts code points'],
  ['a model description of 2000 characters with a space at either end',
    base(m => { m.description = ` ${'d'.repeat(2000)} `; }), false,
    'push counts the text it stores, without the whitespace around it'],

  // Names.
  ...([
    ['my-entity', false], ['2024_orders', false], ['order date', false],
    ['_orders', false],
  ] as const).map(([name, valid]): Case => [
    `entity name '${name}'`,
    base(m => rename(m, 'entity', name)), valid]),
  ...([
    ['metric', false], ['relationship', false], ['model', true], ['deployment', true],
  ] as const).map(([kind, valid]): Case => [
    `${kind} name with a hyphen`, base(m => rename(m, kind, 'sales-analytics')), valid]),
  ['field name starting with an underscore', base(m => {
    m.entities[0].fields.push({ name: '_loaded_at', expression: '_loaded_at' });
  }), true],
  ...[300, 301].map((n): Case => [
    `field name of ${n} characters`,
    base(m => { m.entities[0].fields.push({ name: nameOf(n), expression: 'x' }); }),
    n === 300]),
  ...(['model', 'entity', 'metric', 'relationship', 'deployment'] as const)
    .flatMap(kind => [500, 501].map((n): Case => [
      `${kind} name of ${n} characters`,
      base(m => rename(m, kind, nameOf(n))), n === 500])),

  ...columnCases(base),

  // Actions and their executors.
  ...([
    ['an mcp executor', { mcp: { server: 's', tool: 't' } }, true],
    ['a rest executor with any method', { rest: { endpoint: 'https://x', method: 'GET' } }, true],
    ['a grpc executor', { grpc: { service: 's', method: 'm' } }, true],
    ['a sql executor', { sql: { statements: ['DELETE FROM orders WHERE id = @id'] } }, true],
    ['a null executor', null, true],
    ['an executor with no kind', {}, false],
    ['an executor with two kinds',
      { mcp: { server: 's', tool: 't' }, grpc: { service: 's', method: 'm' } }, false],
    ['an mcp executor with a blank server', { mcp: { server: ' ', tool: 't' } }, false],
    ['a rest executor with a blank method', { rest: { endpoint: 'https://x', method: '' } }, false],
    ['a grpc executor with a blank service', { grpc: { service: '', method: 'm' } }, false],
    ['an mcp executor with a blank tool', { mcp: { server: 's', tool: ' ' } }, false],
    ['a rest executor with a blank endpoint', { rest: { endpoint: ' ', method: 'GET' } }, false],
    ['a grpc executor with a blank method', { grpc: { service: 's', method: ' ' } }, false],
    ['a sql executor with a blank statement',
      { sql: { statements: ['DELETE FROM orders WHERE id = @id', ' '] } }, false],
  ] as const).map(([label, executor, valid]): Case => [label, base(m => {
    m.actions = [{
      name: 'cancel_order', description: 'Cancels an order.', executor,
      ...(executor && 'sql' in executor ?
        { parameters: [{ name: 'id', type: 'Integer', required: true }] } : {}),
    }];
  }), valid]),
  // Push refuses a sql statement that is not a single write. Actions are out
  // of preview scope, so the schema gains no rule for it.
  ...([
    ['two statements', 'DELETE FROM orders WHERE id = @id; DELETE FROM orders WHERE id = @id'],
    ['only a comment', '-- DELETE FROM orders WHERE id = @id'],
    ['a query', 'SELECT 1'],
  ] as const).map(([what, statement]): Case => [`a sql executor statement that is ${what}`,
    base(m => {
      m.actions = [{
        name: 'cancel_order', description: 'Cancels an order.',
        executor: { sql: { statements: [statement] } },
        parameters: [{ name: 'id', type: 'Integer', required: true }],
      }];
    }), true, 'actions are out of preview scope']),
  // A constraint states a non-blank judgment and its on_violation.
  ...([
    ['no judgment', { name: 'c', on_violation: 'warn' }],
    ['a blank judgment', { name: 'c', judgment: ' ', on_violation: 'warn' }],
    ['no on_violation', { name: 'c', judgment: 'j' }],
  ] as const).map(([what, constraint]): Case => [
    `a constraint with ${what}`,
    base(m => { m.constraints = [structuredClone(constraint)]; }), false]),

  // A deployment with no profile, or 'default', uses the model file's own
  // bindings, so they must bind every concrete entity and relationship.
  ...([
    ['no deployment', undefined, true],
    ['a deployment naming a profile', 'prod', true],
    ['a deployment naming no profile', null, false],
    ["a deployment naming 'default'", 'default', false],
  ] as const).flatMap(([what, profile, valid]): Case[] => {
    const deploy = (m: any) => {
      if (profile === undefined) return;
      m.deployments = [{ name: 'prod', target: TARGET.bigquery,
        ...(profile ? { profile } : {}) }];
    };
    return [
      [`${what}, with an entity with no source`,
        base(m => { deploy(m); delete m.entities[1].source; }), valid],
      [`${what}, with a relationship with no join columns`, base(m => {
        deploy(m);
        delete m.relationships[0].from_columns;
        delete m.relationships[0].to_columns;
      }), valid],
    ];
  }),
  ...['prod us', 'Default', 'DEFAULT'].map((profile): Case => [
    `a deployment profile '${profile}'`,
    base(m => { m.deployments = [{ name: 'prod', target: TARGET.bigquery, profile }]; }), false]),
  // Rules about what a metric's SQL reads, which no JSON Schema can see.
  ['a metric reading a field with no expression', base(m => {
    m.entities[0].fields.push({ name: 'amount' });
    m.metrics.push({ name: 'revenue', expression: 'SUM(orders.amount)' });
    m.deployments = [{ name: 'prod', target: TARGET.bigquery }];
  }), true, 'no JSON Schema can see which fields a metric reads'],
  ['a ratio metric on a BigQuery deployment', base(m => {
    m.metrics.push({ name: 'orders_per_customer',
      expression: 'COUNT(orders.id) / COUNT(DISTINCT orders.customer_id)' });
    m.deployments = [{ name: 'prod', target: TARGET.bigquery }];
  }), true],
  ['a STDDEV metric on a BigQuery deployment', base(m => {
    m.metrics.push({ name: 'amount_spread', expression: 'STDDEV(orders.amount)' });
    m.deployments = [{ name: 'prod', target: TARGET.bigquery }];
  }), true, 'no JSON Schema can see whether a metric can be a BigQuery measure'],

  ['an action with custom_extensions', base(m => {
    m.actions = [{ name: 'cancel_order', custom_extensions: [{ vendor_name: 'DBT', data: '{}' }] }];
  }), false],
  // Action, parameter and constraint names and descriptions have no pattern,
  // so whitespace passes, but they may not be empty.
  ['an action with a whitespace-only name', base(m => { m.actions = [{ name: ' ' }]; }), true],
  ...([
    ['action name', { actions: [{ name: '' }] }],
    ['action description', { actions: [{ name: 'a', description: '' }] }],
    ['parameter name', { actions: [{ name: 'a', parameters: [{ name: '', type: 'Integer' }] }] }],
    ['parameter description',
      { actions: [{ name: 'a', parameters: [{ name: 'x', type: 'Integer', description: '' }] }] }],
    ['constraint name', { constraints: [{ name: '', judgment: 'j', on_violation: 'warn' }] }],
    ['constraint description',
      { constraints: [{ name: 'c', judgment: 'j', on_violation: 'warn', description: '' }] }],
  ] as const).map(([what, patch]): Case => [
    `an empty ${what}`, base(m => Object.assign(m, structuredClone(patch))), false]),

  // A model file reads from one database, so both entities take the form.
  ...sourceCases(source => base(m => {
    m.entities[0].source = source;
    m.entities[1].source = source.replace(/orders$/, 'customers');
  })),

  // Deployment targets: one valid and one invalid case per form.
  ...Object.entries(TARGET).flatMap(([form, target]): Case[] => [
    [`a ${form} target`, base(m => { m.deployments = [{ name: 'prod', target }]; }), true],
    [`a malformed ${form} target`, base(m => {
      m.deployments = [{ name: 'prod', target: BAD_TARGET[form as keyof typeof TARGET] }];
    }), false],
  ]),
  ...[` ${TARGET.bigquery}`, `${TARGET.bigquery} `].map((target): Case => [
    `a target '${target}'`, base(m => { m.deployments = [{ name: 'prod', target }]; }), false]),
];

describeAgreement('the Google schema and the loader agree on model documents',
  validateGoogle, loaderErrors, MODEL_CASES);

// ---------------------------------------------------------------------------
// Agreement on profile files. Each case is the whole of a profile file. It is
// checked against #/$defs/ProfileDocument and against what push accepts when
// it applies the profile file to profileModel: the layout's profile-name
// rules, then loadProfileFile, validateProfileCompleteness, and
// validatePushRequirements on the model with the profile applied.
// ---------------------------------------------------------------------------

// The logical model the profile files bind: no sources, no field expressions
// and no join columns.
const profileModel = fromDocument({
  version: GOOGLE,
  semantic_model: [{
    name: 'sales',
    entities: [
      { name: 'orders', primary_key: ['id'],
        fields: [{ name: 'id' }, { name: 'customer_id' }, { name: 'amount' }] },
      { name: 'customers', primary_key: ['id'], fields: [{ name: 'id' }] },
    ],
    relationships: [{ name: 'orders_to_customers', from: 'orders', to: 'customers' }],
    metrics: [{ name: 'order_count', expression: 'COUNT(orders.id)' }],
    actions: [{ name: 'cancel_order' }],
  }],
}, { bindingOptional: true }).models[0];

// Why push rejects the profile file `doc` when applying it to profileModel, or
// undefined. The layout checks the profile name with nameProblem and
// reserves 'default'.
function profileErrors(doc: any, model = profileModel): string|undefined {
  const name = String(doc?.name);
  const nameError = nameProblem('profile', name) ??
    reservedProfileNameError('profile', [{ name }]);
  if (nameError) return nameError;
  try {
    const spec = loadProfileFile(yaml.stringify(doc), name);
    const errors = validateProfileCompleteness(model, spec);
    if (!errors.length) {
      errors.push(...validatePushRequirements(
        [{ document: 'doc', model: applyProfile(model, spec) }]));
    }
    return errors.length ? errors.join('\n') : undefined;
  } catch (err) {
    if (err instanceof SemanticModelError) return err.message;
    throw err;
  }
}

// A profile file that binds every entity and relationship of profileModel,
// edited by `edit` when given.
function profile(edit?: (p: any) => void): any {
  const p = {
    name: 'prod',
    entities: [
      { name: 'orders', source: SOURCE.bigquery, primary_key: ['id'],
        fields: [
          { name: 'id', expression: 'id' },
          { name: 'customer_id', expression: 'customer_id' },
          { name: 'amount', expression: 'amount' },
        ] },
      { name: 'customers', source: SOURCE.bigquery.replace('orders', 'customers'),
        primary_key: ['id'], fields: [{ name: 'id', expression: 'id' }] },
    ],
    relationships: [
      { name: 'orders_to_customers', from_columns: ['customer_id'], to_columns: ['id'] },
    ],
  };
  edit?.(p);
  return p;
}

const PROFILE_CASES: Case[] = [
  ['a profile binding the whole model', profile(), true],
  ['a profile name with a hyphen', profile(p => { p.name = 'prod-us'; }), true],
  ...['default', 'Default', 'DEFAULT'].map((name): Case => [
    `profile name '${name}'`, profile(p => { p.name = name; }), false]),
  ['a profile name with a space', profile(p => { p.name = 'prod us'; }), false],
  ['a version key', profile(p => { p.version = GOOGLE; }), false],
  ['an unknown key on an entity', profile(p => { p.entities[0].colour = 'red'; }), false],

  // Actions: a profile binds an executor and nothing else.
  ['an action executor binding', profile(p => {
    p.actions = [{ name: 'cancel_order', executor: { mcp: { server: 's', tool: 't' } } }];
  }), true],
  ['an action bound to no executor', profile(p => {
    p.actions = [{ name: 'cancel_order', executor: null }];
  }), true],
  ['an action executor with a blank server', profile(p => {
    p.actions = [{ name: 'cancel_order', executor: { mcp: { server: ' ', tool: 't' } } }];
  }), false],
  ['an action setting a description', profile(p => {
    p.actions = [{ name: 'cancel_order', description: 'Cancels an order.' }];
  }), false],

  // metrics_exclude: '*' alone, or a list of names without it.
  ...([
    ['*', true], [['order_count'], true], [['*'], false], [['order_count', '*'], false],
  ] as const).map(([exclude, valid]): Case => [
    `metrics_exclude ${JSON.stringify(exclude)}`,
    profile(p => { p.metrics_exclude = exclude; }), valid]),

  // Fields.
  ['fields_exclude naming a field', profile(p => {
    p.entities[0].fields.pop();
    p.entities[0].fields_exclude = ['amount'];
  }), true],
  ["fields_exclude '*'", profile(p => {
    p.entities[0].fields_exclude = ['*'];
  }), false],
  ['a field with no expression', profile(p => { p.entities[0].fields[2] = { name: 'amount' }; }), false],
  ['an entity with no source', profile(p => { delete p.entities[1].source; }), false],
  ['a relationship with no join columns', profile(p => {
    p.relationships[0] = { name: 'orders_to_customers' };
  }), false],
  ['a relationship with only from_columns', profile(p => {
    delete p.relationships[0].to_columns;
  }), false],

  ...columnCases(profile),

  // A profile reads from one database, so both entities take the form.
  ...sourceCases(source => profile(p => {
    p.entities[0].source = source;
    p.entities[1].source = source.replace(/orders$/, 'customers');
  })),
];

describeAgreement('the Google schema and the loader agree on profile files',
  validateProfile, profileErrors, PROFILE_CASES);

// The schema cannot see the model file, so these cases check the schema alone.
test('a profile entity with no primary_key, or an empty one, passes the schema', () => {
  expect(schemaErrors(validateProfile,
    profile(p => { delete p.entities[1].primary_key; }))).toBeUndefined();
  expect(schemaErrors(validateProfile,
    profile(p => { p.entities[1].primary_key = []; }))).toBeUndefined();
});

test('the Google flavor rejects a GOOGLE custom_extensions block in any letter case', () => {
  const { $id } = validators.get('0.2.0.dev0/google')!.schema as { $id: string };
  const validate = ajv.getSchema(`${$id}#/$defs/CustomExtension`)!;
  const valid = (vendor_name: string) => validate({ vendor_name, data: '{}' });
  expect(Object.fromEntries(['GOOGLE', 'google', 'Google', 'LOOKER'].map(v => [v, valid(v)])))
    .toEqual({ GOOGLE: false, google: false, Google: false, LOOKER: true });
});

// ---------------------------------------------------------------------------
// The 0.3.0.dev0/google schema alone. The loader does not read the 0.3.0 shape
// yet, so each case checks only the schema's verdict. A case moves into an
// agreement table once the loader reads its construct.
// ---------------------------------------------------------------------------

const GOOGLE_0_3 = googleVersionOf(OSSIE_0_3_VERSION);
const validateGoogle03 = validators.get(GOOGLE_0_3)!;
const google03 = validateGoogle03.schema as any;
const ossie03 = validators.get(OSSIE_0_3_VERSION)!.schema as any;

test('the 0.3.0.dev0/google schema lists kcmd non-portable dialects without OSSIE_SQL_2026', () => {
  const nonportable = [...ALLOWED_DIALECTS].filter(d => d !== 'OSSIE_SQL_2026').sort();
  expect([...google03.$defs.Dialect.enum].sort()).toEqual(nonportable);
});

// The definition `name` in `schema`, with each $ref replaced by the definition
// it names and every description left out. A keyword beside a $ref is kept.
function definition(schema: any, name: string): unknown {
  const named = (ref: string) => {
    const def = schema.$defs[ref];
    if (def === undefined) throw new Error(`${schema.$id} has no definition ${ref}`);
    return def;
  };
  const inline = (node: any): any => {
    if (Array.isArray(node)) return node.map(inline);
    if (node === null || typeof node !== 'object') return node;
    const ref = typeof node.$ref === 'string' ? node.$ref : undefined;
    const own = Object.fromEntries(Object.entries(node)
      .filter(([key, value]) =>
        !(key === '$ref' && ref) && (key !== 'description' || typeof value !== 'string'))
      .map(([key, value]) => [key, inline(value)]));
    return ref ? { ...inline(named(ref.replace('#/$defs/', ''))), ...own } : own;
  };
  return inline(named(name));
}

test('the 0.3.0.dev0/google schema takes extended_metadata and cardinality from Apache Ossie', () => {
  for (const name of ['FieldExtendedMetadata', 'MetricExtendedMetadata', 'Cardinality']) {
    expect(definition(google03, name), name).toEqual(definition(ossie03, name));
  }
});

// One test per case: the schema gives the case's verdict.
function describeSchemaOnly(title: string, validate: ValidateFunction, cases: Case[]): void {
  describe(title, () => {
    for (const [label, doc, valid] of cases) {
      test(`${label}: ${valid ? 'valid' : 'invalid'}`, () => {
        const errors = schemaErrors(validate, doc);
        expect(errors === undefined, errors ?? '  passes').toBe(valid);
      });
    }
  });
}

const readFixture = (rel: string) => yaml.parse(readFileSync(join(fixturesDir, rel), 'utf8'));
const ext = (vendor_name = 'DBT', data: unknown = { owner: 'analytics' }) =>
  [{ vendor_name, data }];

// The retail fixture with a model metric, an action and a constraint, edited
// by `edit` when given.
function retail(edit?: (m: any) => void): any {
  const m = readFixture('ossie03/retail.yaml');
  m.metrics = [{ name: 'customer_count', expression: { sql: 'COUNT(DISTINCT orders.customer_id)' } }];
  m.actions = [{ name: 'cancel_order' }];
  m.constraints = [{ name: 'positive', judgment: 'Amounts are positive.', on_violation: 'warn' }];
  edit?.(m);
  return m;
}

// The parts of the retail model below the root that a case edits.
const PARTS = {
  entity: (m: any) => m.entities[0],
  field: (m: any) => m.entities[0].fields[2],
  relationship: (m: any) => m.relationships[0],
  'model metric': (m: any) => m.metrics[0],
  'entity-scoped metric': (m: any) => m.entities[0].metrics[0],
};
type PartKind = keyof typeof PARTS;
const parts = (...kinds: PartKind[]) => kinds.map(kind => [kind, PARTS[kind]] as const);
const amount = PARTS.field;
const entityMetric = PARTS['entity-scoped metric'];

// The key and join lists of a model or a profile file, each set to hold
// `entry`. Both put a key on entity 0 and join lists on relationship 0.
const KEY_LISTS: Array<[string, (d: any, entry: string) => void]> = [
  ['primary_key', (d, entry) => { d.entities[0].primary_key = [entry]; }],
  ['unique_keys', (d, entry) => { d.entities[0].unique_keys = [[entry]]; }],
  ['from_columns', (d, entry) => { d.relationships[0].from_columns = [entry]; }],
  ['to_columns', (d, entry) => { d.relationships[0].to_columns = [entry]; }],
];

const GOOGLE_0_3_MODEL_CASES: Case[] = [
  // Every addition at once: an extension block at each level that takes one,
  // display_name and extended_metadata on both kinds of metric, and an
  // abstract parent with an empty metrics list.
  ['a full model', retail(m => {
    for (const part of [m, ...Object.values(PARTS).map(partOf => partOf(m))]) {
      part.nonportable_extensions = ext('LOOKER', { tags: ['a', 1, null, { nested: true }] });
    }
    for (const [, partOf] of parts('model metric', 'entity-scoped metric')) {
      partOf(m).display_name = 'Total';
      partOf(m).extended_metadata =
        { desired_direction: 'higher_is_better', hidden: false, group_labels: [] };
    }
    m.entities.push({ name: 'party', abstract: true, fields: [{ name: 'id' }], metrics: [] });
    PARTS.entity(m).extends = ['party'];
  }), true],
  ['datasets: in place of entities:', retail(m => {
    m.datasets = m.entities;
    delete m.entities;
  }), true],

  // Document shape.
  ['a model with no name', retail(m => { delete m.name; }), false],
  ['a semantic_model wrapper', (() => {
    const { version, ...model } = retail();
    return { version, semantic_model: [model] };
  })(), false],
  ['both entities: and datasets:', retail(m => { m.datasets = m.entities; }), false],
  ["a deployment on the model file's own bindings with an entity with no source", retail(m => {
    delete m.deployments[0].profile;
    delete m.entities[1].source;
  }), false],

  // Expressions.
  ['an expression with only nonportable_dialects', retail(m => {
    amount(m).expression = { nonportable_dialects: [
      { dialect: 'BIGQUERY', expression: 'o_amount' }] };
  }), true],
  ['OSSIE_SQL_2026 in nonportable_dialects', retail(m => {
    amount(m).expression = { nonportable_dialects: [
      { dialect: 'OSSIE_SQL_2026', expression: 'o_amount' }] };
  }), false],
  ['an expression with both keys', retail(m => {
    amount(m).expression.nonportable_dialects = [{ dialect: 'SPANNER', expression: 'o_amount' }];
  }), true],
  ['an expression with neither key', retail(m => { amount(m).expression = {}; }), false],
  ...parts('field', 'model metric', 'entity-scoped metric').map(([kind, partOf]): Case => [
    `a bare-string ${kind} expression`, retail(m => { partOf(m).expression = 'x'; }), false]),
  ['an entity-scoped metric with no expression', retail(m => { delete entityMetric(m).expression; }),
    false],
  ['a dialects key beside sql', retail(m => {
    amount(m).expression.dialects = [{ dialect: 'ANSI_SQL', expression: 'o_amount' }];
  }), false],
  ['a blank sql', retail(m => { amount(m).expression = { sql: ' \n' }; }), false],
  ['an empty nonportable_dialects', retail(m => {
    amount(m).expression.nonportable_dialects = [];
  }), false],
  ['a dialect outside the list', retail(m => {
    amount(m).expression.nonportable_dialects = [{ dialect: 'DUCKDB', expression: 'o_amount' }];
  }), false],

  // Keys and join lists name fields.
  ...([
    ['"ORDER_ID"', false], ['"order_id"', false], ['`order_id`', false], ['1id', false],
    ['número', false],
  ] as const).map(([entry, valid]): Case => [
    `primary_key entry ${entry}`, retail(m => { KEY_LISTS[0][1](m, entry); }), valid]),
  ...KEY_LISTS.slice(1).map(([list, set]): Case => [
    `${list} entry \`order_id\``, retail(m => { set(m, '`order_id`'); }), false]),
  // The schema checks an entry's form, not that it names a declared field.
  ...KEY_LISTS.map(([list, set]): Case => [
    `${list} entry o_id, which names no field (unchecked by schema)`, retail(m => { set(m, 'o_id'); }), true]),
  ['a primary_key naming one field twice', retail(m => {
    PARTS.entity(m).primary_key = ['order_id', 'order_id'];
  }), false],
  // The schema checks exact duplicates via uniqueItems, not case-insensitive ones.
  ['a primary_key naming one field in two cases (unchecked by schema)', retail(m => {
    PARTS.entity(m).primary_key = ['order_id', 'ORDER_ID'];
  }), true],
  ['an empty primary_key', retail(m => { PARTS.entity(m).primary_key = []; }), false],
  ['an empty unique_keys', retail(m => { PARTS.entity(m).unique_keys = []; }), false],

  // Extension blocks.
  ['vendor_name GOOGLE on a nested part (entity)', retail(m => {
    PARTS.entity(m).nonportable_extensions = ext('GOOGLE', {});
  }), false],
  ['string data on a nested part (field)', retail(m => {
    PARTS.field(m).nonportable_extensions = ext('DBT', '{}');
  }), false],
  ...([
    ['an action', (m: any) => m.actions[0]],
    ['a constraint', (m: any) => m.constraints[0]],
    ['a deployment', (m: any) => m.deployments[0]],
  ] as const).map(([what, partOf]): Case => [
    `nonportable_extensions on ${what}`,
    retail(m => { partOf(m).nonportable_extensions = ext(); }), false]),
  ['custom_extensions', retail(m => { m.custom_extensions = ext(); }), false],
  ['string data', retail(m => { m.nonportable_extensions = ext('DBT', '{}'); }), false],
  ...(['GOOGLE', 'google', 'Google'] as const).map((vendor): Case => [
    `vendor_name ${vendor}`, retail(m => { m.nonportable_extensions = ext(vendor, {}); }), false]),
  ["vendor_name ' GOOGLE'", retail(m => { m.nonportable_extensions = ext(' GOOGLE', {}); }), true],

  // Metrics.
  ['a model metric with an entity anchor', retail(m => { m.metrics[0].entity = 'orders'; }), true],
  ['an entity-scoped metric with an entity key', retail(m => { entityMetric(m).entity = 'orders'; }),
    false],
  ['an entity-scoped metric on an abstract entity', retail(m => {
    m.entities.push({ name: 'party', abstract: true, metrics: [entityMetric(m)] });
  }), false],
  ['an entity-scoped metric on a concrete entity that another entity extends (unchecked by schema)',
    retail(m => {
      m.entities.push({ name: 'sub_orders', source: PARTS.entity(m).source, extends: ['orders'] });
    }), true],
  ['an entity-scoped metric sharing a name with a field of its entity (unchecked by schema)',
    retail(m => { entityMetric(m).name = 'amount'; }), true],
  ['an entity-scoped metric name with a hyphen', retail(m => { entityMetric(m).name = 'total-amount'; }),
    false],

  // Names take at most 128 characters, the identifier limit of Ossie's
  // expression language. Model and deployment names keep 500.
  ...([
    ['field', (m: any, name: string) => { amount(m).name = name; }],
    ['entity', (m: any, name: string) => { PARTS.entity(m).name = name; }],
    ['relationship', (m: any, name: string) => { PARTS.relationship(m).name = name; }],
    ['model metric', (m: any, name: string) => { PARTS['model metric'](m).name = name; }],
    ['entity-scoped metric', (m: any, name: string) => { entityMetric(m).name = name; }],
    ['model', (m: any, name: string) => { m.name = name; }],
  ] as const).flatMap(([kind, rename]) => [128, 129, 500, 501].map((n): Case => [
    `${kind} name of ${n} characters`, retail(m => { rename(m, nameOf(n)); }),
    kind === 'model' ? n <= 500 : n <= 128])),

  // Cardinality.
  ...(['OneToMany', 'OneToOne'] as const).map((c): Case => [
    `cardinality ${c}`, retail(m => { m.relationships[0].cardinality = c; }), true]),
  ['cardinality ManyToMany', retail(m => { m.relationships[0].cardinality = 'ManyToMany'; }), false],
  ['cardinality manyToOne', retail(m => { m.relationships[0].cardinality = 'manyToOne'; }), false],
];

describeSchemaOnly('the 0.3.0.dev0/google schema on model documents', validateGoogle03,
  GOOGLE_0_3_MODEL_CASES);

// The retail fixture without `cardinality` (not loaded yet) and with BIGQUERY
// dialect entries beside `sql`, for 0.3.0 schema and loader agreement cases.
const addBq = (expr: any) => {
  if (expr?.sql) expr.nonportable_dialects = [{ dialect: 'BIGQUERY', expression: expr.sql }];
};
function retail03(edit?: (m: any) => void): any {
  return retail(m => {
    delete m.relationships[0].cardinality;
    for (const e of m.entities) {
      for (const f of e.fields ?? []) addBq(f.expression);
      for (const mt of e.metrics ?? []) addBq(mt.expression);
    }
    for (const mt of m.metrics ?? []) addBq(mt.expression);
    edit?.(m);
  });
}

describeAgreement('the 0.3.0.dev0/google schema and the loader agree on display_name and extended_metadata',
  validateGoogle03, doc => withOssie03('1', () => loaderErrors(doc)), [
    ['display_name and extended_metadata on field, model metric and entity-scoped metric', retail03(m => {
      amount(m).display_name = 'Sales Amount';
      amount(m).extended_metadata = {
        group_labels: ['Revenue'], hidden: false,
        default_aggregation: 'sum', default_time_granularity: 'month',
      };
      for (const [, partOf] of parts('model metric', 'entity-scoped metric')) {
        partOf(m).display_name = 'Total';
        partOf(m).extended_metadata = {
          group_labels: ['KPIs'], hidden: true, desired_direction: 'higher_is_better',
        };
      }
    }), true],
    ['display_name on an entity', retail03(m => { PARTS.entity(m).display_name = 'Orders'; }), false],
    ...parts('field', 'model metric', 'entity-scoped metric').map(([kind, partOf]): Case => [
      `a number as display_name on the ${kind}`, retail03(m => { partOf(m).display_name = 5; }), false]),
    ['an unknown extended_metadata value', retail03(m => {
      amount(m).extended_metadata = { default_aggregation: 'total' };
    }), false],
    ['desired_direction on the field', retail03(m => {
      amount(m).extended_metadata = { desired_direction: 'neutral' };
    }), false],
    ...parts('model metric', 'entity-scoped metric').flatMap(([kind, partOf]): Case[] => [
      [`default_aggregation on the ${kind}`,
        retail03(m => { partOf(m).extended_metadata = { default_aggregation: 'sum' }; }), false],
      [`default_time_granularity on the ${kind}`,
        retail03(m => { partOf(m).extended_metadata = { default_time_granularity: 'day' }; }), false],
    ]),
  ]);

// The retail fixture's profile file, edited by `edit`.
function retailProfile(edit?: (p: any) => void): any {
  const p = readFixture('ossie03/retail.profile.prod.yaml');
  edit?.(p);
  return p;
}
function retailProfile03(edit?: (p: any) => void): any {
  return retailProfile(p => {
    for (const e of p.entities) for (const f of e.fields ?? []) addBq(f.expression);
    edit?.(p);
  });
}

const retailModel03 = withOssie03('1', () =>
  fromDocument(retail03(), { bindingOptional: true }).models[0]);

describeAgreement('the 0.3.0.dev0/google schema and the loader agree on profile field display_name and extended_metadata',
  profileDocumentOf(validateGoogle03), doc => withOssie03('1', () => profileErrors(doc, retailModel03)), [
    ['the retail profile file', retailProfile03(), true],
    ['display_name on a field', retailProfile03(p => { p.entities[0].fields[0].display_name = 'Id'; }), false],
    ['extended_metadata on a field', retailProfile03(p => {
      p.entities[0].fields[0].extended_metadata = { hidden: true };
    }), false],
  ]);

describeSchemaOnly('the 0.3.0.dev0/google schema on profile files',
  profileDocumentOf(validateGoogle03), [
    ['a bare-string field expression', retailProfile(p => {
      p.entities[0].fields[0].expression = 'o_id';
    }), false],
    // A key list a profile states names at least one field; a profile that
    // leaves it out takes the model file's.
    ['an empty primary_key', retailProfile(p => { p.entities[0].primary_key = []; }), false],
    ['an empty unique_keys', retailProfile(p => { p.entities[0].unique_keys = []; }), false],
    ['unique_keys holding an empty key', retailProfile(p => { p.entities[0].unique_keys = [[]]; }), false],
    ...KEY_LISTS.map(([list, set]): Case => [
      `${list} entry \`order_id\``, retailProfile(p => { set(p, '`order_id`'); }), false]),
    ...KEY_LISTS.map(([list, set]): Case => [
      `${list} entry o_id, which names no field (unchecked by schema)`, retailProfile(p => { set(p, 'o_id'); }), true]),
    // A profile relationship omits both join lists or states both, each
    // naming at least one field.
    ['a relationship with no join lists', retailProfile(p => {
      p.relationships[0] = { name: 'orders_to_customer' };
    }), true],
    ...(['from_columns', 'to_columns'] as const).map((list): Case => [
      `a relationship with only ${list}`, retailProfile(p => {
        p.relationships[0] = { name: 'orders_to_customer', [list]: ['customer_id'] };
      }), false]),
    ['a relationship with empty join lists', retailProfile(p => {
      p.relationships[0] = { name: 'orders_to_customer', from_columns: [], to_columns: [] };
    }), false],
    ['metrics_exclude naming an entity-scoped metric', retailProfile(p => {
      p.metrics_exclude = ['orders.total_amount'];
    }), true],
    ['a cardinality', retailProfile(p => { p.relationships[0].cardinality = 'ManyToOne'; }), false],
    ['nonportable_extensions on an entity', retailProfile(p => {
      p.entities[0].nonportable_extensions = ext();
    }), false],
    // A profile's names take at most 128 characters, as the model file's do.
    ...([
      ['a field name', (p: any, name: string) => { p.entities[0].fields[0].name = name; }],
      ['an entity name', (p: any, name: string) => { p.entities[0].name = name; }],
      ['a fields_exclude entry', (p: any, name: string) => { p.entities[0].fields_exclude = [name]; }],
    ] as const).flatMap(([what, rename]) => [128, 129].map((n): Case => [
      `${what} of ${n} characters`, retailProfile(p => { rename(p, nameOf(n)); }), n === 128])),
  ]);
