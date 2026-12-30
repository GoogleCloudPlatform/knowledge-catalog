// Guardrail: every YAML fixture under tests/libts/semantic/fixtures must be a
// valid document of the flavor its `version:` declares.
//
// A vanilla `0.3.0.dev0` document is validated against the vendored Apache
// Ossie 0.3.0.dev0 schema (fixtures/ossie/ossie-schema.json; see that
// directory's README). A `0.3.0.dev0/google` document is validated against the
// published Google flavor schema (docs/semantic-model/ossie-google-schema-0.3.json).
// A profile file is validated against the ProfileDocument of the schema for the
// version of the model file beside it. All are Draft 2020-12, checked in-process
// with ajv. This catches fixtures drifting from the spec, so the loader's own
// tests exercise only valid input.

import { describe, test, expect } from 'bun:test';
import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020';
import * as yaml from 'yaml';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { basename, dirname, join } from 'path';
import { profileFileName, vanillaSiblingError } from '../../../src/libts/layouts/semantic-model';
import { FormatVersion, fromDocument, googleVersionOf, keepsBlockProfiles, loadModels, SemanticModelError, writtenVersion } from '../../../src/libts/semantic/loader';
import { resolveModelDeployments } from '../../../src/libts/semantic/deployment_target';
import { ALLOWED_DIALECTS, OSSIE_0_3_VERSION } from '../../../src/libts/semantic/ir';
import { nameProblem } from '../../../src/libts/semantic/names';
import { applyProfile, DEFAULT_PROFILE, loadProfileFile, profileDeployed, reservedProfileNameError, validateProfileCompleteness } from '../../../src/libts/semantic/resolve_profiles';
import { undeclaredProfileError } from '../../../src/libts/semantic/resolve_profiles';
import { validateDeployments, validateInheritedColumns, validateInlineDialects, validatePushRequirements } from '../../../src/libts/semantic/validate';

const fixturesDir = join(__dirname, 'fixtures');
const docsDir = join(__dirname, '..', '..', '..', 'docs', 'semantic-model');
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

// strict:false: the vanilla schema is authored by a third party; we validate
// documents against it, not the schema's own meta-style.
const ajv = new Ajv2020({ allErrors: true, strict: false });

// The validator for each flavor, keyed by the `version` const its schema pins.
const validators = new Map<string, ValidateFunction>(
  [
    join(fixturesDir, 'ossie', 'ossie-schema.json'),
    join(docsDir, 'ossie-google-schema-0.3.json'),
  ].map(path => {
    const schema = readJson(path);
    return [schema.properties.version.const, ajv.compile(schema)];
  }));

// The validator for #/$defs/ProfileDocument in the schema of `validate`.
const profileDocumentOf = (validate: ValidateFunction) => ajv.getSchema(
    `${(validate.schema as {$id: string}).$id}#/$defs/ProfileDocument`)!;

const GOOGLE_0_3 = googleVersionOf(OSSIE_0_3_VERSION);
const validateGoogle03 = validators.get(GOOGLE_0_3)!;
const validateProfile03 = profileDocumentOf(validateGoogle03);
const google03 = validateGoogle03.schema as any;
const ossie03 = validators.get(OSSIE_0_3_VERSION)!.schema as any;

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
  if (keepsBlockProfiles(version)) {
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
test('each version string kcmd writes has a schema', () => {
  const written = [writtenVersion('ossie'), writtenVersion('google')];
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
  expect([{ version: OSSIE_0_3_VERSION }, { version: '9' }, undefined]
    .map(error)).toEqual([
    vanillaSiblingError('m.profile.p.yaml', 'm.yaml', OSSIE_0_3_VERSION),
    "m.yaml: unknown version '9'",
    "Profile file 'm.profile.p.yaml' has no model file 'm.yaml' beside it.",
  ]);
});

// ---------------------------------------------------------------------------
// Agreement: the published schema and kcmd accept the same model documents.
// Each case is one document and whether it is valid. It is checked against the
// schema root and against what a Knowledge Catalog push accepts: the loader
// with bindingOptional, then resolveModelDeployments, undeclaredProfileError,
// validateInlineDialects, validateInheritedColumns, validateDeployments and
// validatePushRequirements, as the push command runs them. It leaves out
// push's catalog check (checkCatalogAspects), which refuses only an aspect too
// large to store.
// A case where the two disagree fails.
// ---------------------------------------------------------------------------

// Why kcmd rejects `doc` at push, or undefined when it accepts it.
function loaderErrors(doc: unknown): string|undefined {
  try {
    const { models } = loadModels(yaml.stringify(doc), { bindingOptional: true });
    const resolvedByModel = new Map<typeof models[number], ReturnType<typeof resolveModelDeployments>>();
    for (const model of models) {
      const resolved = resolveModelDeployments(model);
      if ('error' in resolved) return resolved.error;
      // The scope has one profile file, 'prod', as in the profile cases.
      const undeclared = undeclaredProfileError('doc', model, ['prod']);
      if (undeclared) return undeclared;
      resolvedByModel.set(model, resolved);
    }
    const errors = [
      ...models.flatMap(model => {
        const resolved = resolvedByModel.get(model)!;
        const inlineWarnings = !('error' in resolved) &&
                !profileDeployed(resolved.deployments, DEFAULT_PROFILE) ?
            [] : undefined;
        return [
          ...validateInlineDialects(model, 'doc', {}, inlineWarnings),
          ...validateInheritedColumns(model, 'doc'),
          ...validateDeployments(model, 'doc', {}),
        ];
      }),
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

const ansi03 = (expression: string) => ({
  nonportable_dialects: [{ dialect: 'ANSI_SQL', expression }],
});

// A small valid 0.3.0 Google-flavor model: two entities, a relationship, a metric.
function baseModel(): any {
  return {
    version: GOOGLE_0_3,
    name: 'sales',
    entities: [
      { name: 'orders', source: SOURCE.bigquery, primary_key: ['id'],
        fields: [
          { name: 'id', expression: ansi03('id') },
          { name: 'customer_id', expression: ansi03('customer_id') },
        ] },
      { name: 'customers', source: SOURCE.bigquery.replace('orders', 'customers'),
        primary_key: ['id'], fields: [{ name: 'id', expression: ansi03('id') }] },
    ],
    relationships: [{
      name: 'orders_to_customers', from: 'orders', to: 'customers',
      from_columns: ['customer_id'], to_columns: ['id'],
    }],
    metrics: [{ name: 'order_count', expression: ansi03('COUNT(orders.id)') }],
  };
}

// Every Google extension at once in 0.3.0. `entities` holds the entities; a
// case can rename the key to `datasets`.
function fullModel(): any {
  const ext = [{ vendor_name: 'DBT', data: { owner: 'analytics' } }];
  return {
    version: GOOGLE_0_3,
    name: 'sales-analytics',
    description: 'Orders and the people who place them.',
    ai_context: { instructions: 'Revenue is net.', custom: { priority: 3 } },
    nonportable_extensions: ext,
    deployments: [{ name: 'prod', target: TARGET.bigquery }],
    entities: [
      { name: 'party', abstract: true, fields: [{ name: 'id' }] },
      { name: 'customers', extends: ['party'], source: SOURCE.bigquery,
        primary_key: ['id'], nonportable_extensions: ext,
        fields: [{ name: 'id', expression: ansi03('id') }] },
      { name: 'orders', source: SOURCE.bigquery.replace('orders', 'o'),
        primary_key: ['id'],
        fields: [
          { name: 'id', expression: ansi03('id'), datatype: 'integer',
            nonportable_extensions: ext },
          { name: 'customer_id', expression: ansi03('customer_id') },
        ] },
    ],
    relationships: [{
      name: 'orders_to_customers', from: 'orders', to: 'customers',
      from_columns: ['customer_id'], to_columns: ['id'],
      description: 'Who placed the order.', nonportable_extensions: ext,
    }],
    metrics: [{
      name: 'order_count', entity: 'orders', expression: ansi03('COUNT(orders.id)'),
      nonportable_extensions: ext,
    }],
  };
}

// A document holding `model`, edited by `edit` when given.
function docOf(model: any, edit?: (m: any) => void): any {
  edit?.(model);
  return model;
}
const base = (edit?: (m: any) => void) => docOf(baseModel(), edit);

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
  ['an inline profiles: key', base(m => { m.profiles = [{ name: 'p' }]; }), false],
  ['a deployment_target: key', base(m => { m.deployment_target = TARGET.bigquery; }), false],
  ['an unknown key on an entity', base(m => { m.entities[0].colour = 'red'; }), false],
  ['an empty deployments list', base(m => { m.deployments = []; }), true],

  // Dialects and datatypes.
  ['a dialect in another case', base(m => {
    m.metrics[0].expression = { nonportable_dialects: [{ dialect: 'BigQuery', expression: 'COUNT(orders.id)' }] };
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
    ['an empty primary_key', (e: any) => { e.primary_key = []; }],
    ['unique_keys', (e: any) => { e.unique_keys = [['id']]; }],
    ['a field expression', (e: any) => { e.fields[0].expression = ansi03('id'); }],
  ] as const).map(([what, edit]): Case => [
    `an abstract entity with ${what}`,
    docOf(fullModel(), m => edit(m.entities[0])), false]),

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
    m.entities[0].fields.push({ name: '_loaded_at', expression: ansi03('_loaded_at') });
  }), true],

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
      [`${what}, with a relationship with no join fields`, base(m => {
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
    m.entities[0].source = SOURCE.alloydb;
    m.entities[1].source = SOURCE.alloydb.replace('orders', 'customers');
    m.entities[0].fields.push({ name: 'amount' });
    m.metrics.push({ name: 'revenue', expression: ansi03('SUM(orders.amount)') });
    m.deployments = [{ name: 'prod', target: TARGET.alloydb }];
  }), true, 'no JSON Schema can see which fields a metric reads'],
  ['a ratio metric on a BigQuery deployment', base(m => {
    m.metrics.push({ name: 'orders_per_customer',
      expression: ansi03('COUNT(orders.id) / COUNT(DISTINCT orders.customer_id)') });
    m.deployments = [{ name: 'prod', target: TARGET.bigquery }];
  }), true],
  ['a STDDEV metric on a BigQuery deployment', base(m => {
    m.entities[0].fields.push({ name: 'amount', expression: ansi03('amount') });
    m.metrics.push({ name: 'amount_spread', expression: ansi03('STDDEV(orders.amount)') });
    m.deployments = [{ name: 'prod', target: TARGET.bigquery }];
  }), true, 'no JSON Schema can see whether a metric can be a BigQuery measure'],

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
  validateGoogle03, loaderErrors, MODEL_CASES);

// ---------------------------------------------------------------------------
// Agreement on profile files. Each case is the whole of a profile file. It is
// checked against #/$defs/ProfileDocument and against what push accepts when
// it applies the profile file to profileModel: the layout's profile-name
// rules, then loadProfileFile, validateProfileCompleteness, and
// validatePushRequirements on the model with the profile applied.
// ---------------------------------------------------------------------------

// The logical model the profile files bind: no sources, no field expressions
// and no join fields.
const profileModel = fromDocument({
  version: GOOGLE_0_3,
  name: 'sales',
  entities: [
    { name: 'orders', primary_key: ['id'],
      fields: [{ name: 'id' }, { name: 'customer_id' }, { name: 'amount' }] },
    { name: 'customers', primary_key: ['id'], fields: [{ name: 'id' }] },
  ],
  relationships: [{ name: 'orders_to_customers', from: 'orders', to: 'customers' }],
  metrics: [{ name: 'order_count', expression: ansi03('COUNT(orders.id)') }],
  actions: [{ name: 'cancel_order' }],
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
          { name: 'id', expression: ansi03('id') },
          { name: 'customer_id', expression: ansi03('customer_id') },
          { name: 'amount', expression: ansi03('amount') },
        ] },
      { name: 'customers', source: SOURCE.bigquery.replace('orders', 'customers'),
        primary_key: ['id'], fields: [{ name: 'id', expression: ansi03('id') }] },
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
  ['a version key', profile(p => { p.version = GOOGLE_0_3; }), false],
  ['an unknown key on an entity', profile(p => { p.entities[0].colour = 'red'; }), false],
  ['a profile entity omitting primary_key', profile(p => { delete p.entities[1].primary_key; }), true],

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
  ['fields_exclude naming a field twice', profile(p => {
    p.entities[0].fields.pop();
    p.entities[0].fields_exclude = ['amount', 'amount'];
  }), false],
  ["fields_exclude '*'", profile(p => {
    p.entities[0].fields_exclude = ['*'];
  }), false],
  ['a field with no expression', profile(p => { p.entities[0].fields[2] = { name: 'amount' }; }), false],
  ['an entity with no source', profile(p => { delete p.entities[1].source; }), false],
  ['a relationship with only from_columns', profile(p => {
    delete p.relationships[0].to_columns;
  }), false],

  // A profile reads from one database, so both entities take the form.
  ...sourceCases(source => profile(p => {
    p.entities[0].source = source;
    p.entities[1].source = source.replace(/orders$/, 'customers');
  })),
];

describeAgreement('the Google schema and the loader agree on profile files',
  validateProfile03, profileErrors, PROFILE_CASES);

// ---------------------------------------------------------------------------
// The 0.3.0.dev0/google schema: agreement tables covering 0.3.0 delta rules
// (document shape, expressions, `sql`, join lists, names, key uniqueness and
// non-empty lists, extension blocks, model and entity-scoped metrics, keys
// naming fields, cardinality, display_name, extended_metadata).
// ---------------------------------------------------------------------------

test('the 0.3.0.dev0/google schema lists kcmd non-portable dialects without OSSIE_SQL_2026', () => {
  expect([...google03.$defs.Dialect.enum].sort()).toEqual([...ALLOWED_DIALECTS].sort());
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

const readFixture = (rel: string) => yaml.parse(readFileSync(join(fixturesDir, rel), 'utf8'));
const ext = (vendor_name = 'DBT', data: unknown = { owner: 'analytics' }) =>
  [{ vendor_name, data }];

// The loadable 0.3.0 sales fixture with an action and a constraint, edited by
// `edit` when given. Used by the 0.3.0 agreement tables.
function sales03(edit?: (m: any) => void): any {
  const m = readFixture('ossie03/sales.yaml');
  m.actions = [{ name: 'cancel_order' }];
  m.constraints = [{ name: 'positive', judgment: 'Amounts are positive.', on_violation: 'warn' }];
  edit?.(m);
  return m;
}
const salesOrders = (m: any) => m.entities[2];
const salesAmount = (m: any) => m.entities[2].fields[4];

// Why the schema and kcmd disagree on a 0.3.0 `sql` text: the schema does not
// read expression text, and kcmd reads it as the Ossie spec says.
const SQL_TEXT = 'the schema does not check sql text';

// Agreement cases for b/591942402 constructs.
const GOOGLE_0_3_AGREEMENT_MODEL_CASES: Case[] = [
  ['a full 0.3.0 model (402 scope)', sales03(m => {
    for (const part of [m, salesOrders(m), salesAmount(m), m.relationships[0], m.metrics[0]]) {
      part.nonportable_extensions = ext('LOOKER', { tags: ['a', 1, null, { nested: true }] });
    }
    m.entities.push({ name: 'base_order', abstract: true, fields: [{ name: 'order_code' }] });
    salesOrders(m).extends = ['base_order'];
  }), true],
  ['datasets: in place of entities:', sales03(m => {
    m.datasets = m.entities;
    delete m.entities;
  }), true],

  // Document shape.
  ['a model with no name', sales03(m => { delete m.name; }), false],
  ['a semantic_model wrapper', (() => {
    const { version, ...model } = sales03();
    return { version, semantic_model: [model] };
  })(), false],
  ['both entities: and datasets:', sales03(m => { m.datasets = m.entities; }), false],
  ["a deployment on the model file's own bindings with an entity with no source", sales03(m => {
    delete m.deployments[0].profile;
    delete m.entities[1].source;
  }), false],
  ['an Ossie table source object on an entity', sales03(m => {
    salesOrders(m).source = { kind: 'table', identifier: ['p', 'd', 't'] };
  }), false],

  // Expressions.
  ['an expression with only nonportable_dialects', sales03(m => {
    salesAmount(m).expression = { nonportable_dialects: [
      { dialect: 'BIGQUERY', expression: 'amount' }] };
  }), true],
  ['OSSIE_SQL_2026 in nonportable_dialects', sales03(m => {
    salesAmount(m).expression = { nonportable_dialects: [
      { dialect: 'OSSIE_SQL_2026', expression: 'amount' }] };
  }), false],
  ['an expression with both keys', sales03(m => {
    salesAmount(m).expression.nonportable_dialects = [{ dialect: 'SPANNER', expression: 'amount' }];
  }), true],
  ['an expression with neither key', sales03(m => { salesAmount(m).expression = {}; }), false],
  ['a bare-string field expression', sales03(m => { salesAmount(m).expression = 'x'; }), false],
  ['a bare-string model metric expression', sales03(m => { m.metrics[0].expression = 'COUNT(orders.order_id)'; }), false],
  ['a dialects key beside sql', sales03(m => {
    salesAmount(m).expression.dialects = [{ dialect: 'ANSI_SQL', expression: 'amount' }];
  }), false],
  ['a blank sql', sales03(m => { salesAmount(m).expression = { sql: ' \n' }; }), false],
  ['an empty nonportable_dialects', sales03(m => {
    salesAmount(m).expression.nonportable_dialects = [];
  }), false],
  ['a dialect outside the list', sales03(m => {
    salesAmount(m).expression.nonportable_dialects = [{ dialect: 'DUCKDB', expression: 'amount' }];
  }), false],
  // `sql` is OSSIE_SQL_2026 as the spec defines it: what kcmd's Ossie parser
  // reads, with only the spec's functions, CAST types and date parts, matched
  // in ASCII letter case. A field's `sql` reads unqualified columns and does
  // not aggregate; a metric's does not call METRIC.
  ...([
    ['a field sql casting to DECIMAL', 'CAST(amount AS DECIMAL)'],
    ['a field sql calling COALESCE', 'COALESCE(amount, 0)'],
  ] as const).map(([what, sql]): Case => [what, sales03(m => { salesAmount(m).expression = { sql }; }),
    true]),
  ["a field sql truncating to 'month'", sales03(m => {
    salesOrders(m).fields[3].expression = { sql: "DATE_TRUNC('month', order_date)" };
  }), true],
  ['a metric sql calling sum in lower case', sales03(m => {
    m.metrics[0].expression = { sql: 'sum(orders.amount)' };
  }), true],
  ...([
    ['a field sql the Ossie parser cannot read', 'amount +'],
    ['a field sql casting to INT64', 'CAST(amount AS INT64)'],
    ['a field sql naming orders.amount', 'orders.amount'],
    ['a field sql calling SUM', 'SUM(amount)'],
  ] as const).map(([what, sql]): Case => [what, sales03(m => { salesAmount(m).expression = { sql }; }),
    true, SQL_TEXT]),
  ["a field sql truncating to 'fortnight'", sales03(m => {
    salesOrders(m).fields[3].expression = { sql: "DATE_TRUNC('fortnight', order_date)" };
  }), true, SQL_TEXT],
  ...([
    ['IGNORE NULLS', 'FIRST_VALUE(orders.amount IGNORE NULLS) OVER (ORDER BY orders.order_date)'],
    ['SAFE_DIVIDE', 'SAFE_DIVIDE(SUM(orders.amount), COUNT(*))'],
    ['\u017Fum, a non-ASCII SUM', '\u017Fum(orders.amount)'],
    ['METRIC', 'METRIC(SUM(orders.amount))'],
  ] as const).map(([what, sql]): Case => [`a metric sql with ${what}`,
    sales03(m => { m.metrics[0].expression = { sql }; }), true, SQL_TEXT]),

  // Join lists: both or neither, each naming at least one field.
  ['a relationship with no join lists', sales03(m => {
    delete m.relationships[0].from_columns;
    delete m.relationships[0].to_columns;
  }), true],
  ...(['from_columns', 'to_columns'] as const).map((list): Case => [
    `a relationship with only ${list}`, sales03(m => {
      delete m.relationships[0][list === 'from_columns' ? 'to_columns' : 'from_columns'];
    }), false]),
  ['a relationship with empty join lists', sales03(m => {
    m.relationships[0].from_columns = [];
    m.relationships[0].to_columns = [];
  }), false],

  // Names take at most 128 characters, the identifier limit of Ossie's
  // expression language. Model and deployment names keep 500.
  ...([
    ['field', (m: any, name: string) => { m.entities[0].fields[1].name = name; }],
    ['entity', (m: any, name: string) => {
      m.entities[1].name = name;
      m.relationships[0].to = name;
    }],
    ['relationship', (m: any, name: string) => { m.relationships[0].name = name; }],
    ['model metric', (m: any, name: string) => { m.metrics[0].name = name; }],
    ['model', (m: any, name: string) => { m.name = name; }],
    ['deployment', (m: any, name: string) => { m.deployments[0].name = name; }],
  ] as const).flatMap(([kind, rename]) => [128, 129, 500, 501].map((n): Case => [
    `${kind} name of ${n} characters`, sales03(m => { rename(m, nameOf(n)); }),
    kind === 'model' || kind === 'deployment' ? n <= 500 : n <= 128])),

  // Key uniqueness and non-empty rules.
  ['a primary_key naming one field twice', sales03(m => {
    salesOrders(m).primary_key = ['order_id', 'order_id'];
  }), false],
  ['a unique_keys entry naming one field twice', sales03(m => {
    salesOrders(m).unique_keys = [['order_code', 'order_code']];
  }), false],
  ['a primary_key naming one field in two cases', sales03(m => {
    salesOrders(m).primary_key = ['order_id', 'ORDER_ID'];
  }), true, 'the schema checks exact duplicates via uniqueItems, not ASCII case-insensitive ones'],
  ['an empty primary_key', sales03(m => { salesOrders(m).primary_key = []; }), false],
  ['an empty unique_keys', sales03(m => { salesOrders(m).unique_keys = []; }), false],
  ['an empty unique_keys entry', sales03(m => { salesOrders(m).unique_keys = [[]]; }), false],

  // Extension blocks.
  ['vendor_name GOOGLE on a nested part (entity)', sales03(m => {
    salesOrders(m).nonportable_extensions = ext('GOOGLE', {});
  }), false],
  ['string data on a nested part (field)', sales03(m => {
    salesAmount(m).nonportable_extensions = ext('DBT', '{}');
  }), false],
  ...([
    ['an action', (m: any) => m.actions[0]],
    ['a constraint', (m: any) => m.constraints[0]],
    ['a deployment', (m: any) => m.deployments[0]],
  ] as const).map(([what, partOf]): Case => [
    `nonportable_extensions on ${what}`,
    sales03(m => { partOf(m).nonportable_extensions = ext(); }), false]),
  ['custom_extensions', sales03(m => { m.custom_extensions = ext(); }), false],
  ['string data', sales03(m => { m.nonportable_extensions = ext('DBT', '{}'); }), false],
  ...(['GOOGLE', 'google', 'Google'] as const).map((vendor): Case => [
    `vendor_name ${vendor}`, sales03(m => { m.nonportable_extensions = ext(vendor, {}); }), false]),
  ["vendor_name ' GOOGLE'", sales03(m => { m.nonportable_extensions = ext(' GOOGLE', {}); }), true],

  // Model metrics.
  ['a model metric with an entity anchor', sales03(m => { m.metrics[0].entity = 'orders'; }), true],

  // Affects: `delete` takes the whole instance and forbids `fields`.
  ['an affects delete without fields', sales03(m => {
    m.actions = [{ name: 'cancel_order', affects: [{ concept: 'orders', operation: 'delete' }] }];
  }), true],
  ['an affects modify with fields', sales03(m => {
    m.actions = [{
      name: 'cancel_order',
      affects: [{ concept: 'orders', operation: 'modify', fields: ['amount'] }],
    }];
  }), true],
  ['an affects entry with fields and omitted operation', sales03(m => {
    m.actions = [{
      name: 'cancel_order',
      affects: [{ concept: 'orders', fields: ['amount'] }],
    }];
  }), true],
  ['an affects delete with fields', sales03(m => {
    m.actions = [{
      name: 'cancel_order',
      affects: [{ concept: 'orders', operation: 'delete', fields: ['amount'] }],
    }];
  }), false],
  ['an affects delete with an empty fields list', sales03(m => {
    m.actions = [{
      name: 'cancel_order',
      affects: [{ concept: 'orders', operation: 'delete', fields: [] }],
    }];
  }), false],

  // Inheritance: extends requires at least one unique supertype name.
  ['an empty extends list', sales03(m => {
    salesOrders(m).extends = [];
  }), false],
  ['a duplicate supertype in extends', sales03(m => {
    m.entities.push({ name: 'base_order', abstract: true, fields: [{ name: 'order_code' }] });
    salesOrders(m).extends = ['base_order', 'base_order'];
  }), false],

  // nonportable_dialects forbids duplicate dialect entries, even with different expressions.
  ['duplicate dialect with same expression on a field', sales03(m => {
    salesAmount(m).expression = {
      nonportable_dialects: [
        { dialect: 'BIGQUERY', expression: 'amount' },
        { dialect: 'BIGQUERY', expression: 'amount' },
      ],
    };
  }), false],
  ['duplicate dialect with different expressions on a field', sales03(m => {
    salesAmount(m).expression = {
      nonportable_dialects: [
        { dialect: 'BIGQUERY', expression: 'amount' },
        { dialect: 'BIGQUERY', expression: 'amount * 1' },
      ],
    };
  }), false],
  ['duplicate dialect with different expressions on a model metric', sales03(m => {
    m.metrics[0].expression = {
      nonportable_dialects: [
        { dialect: 'ANSI_SQL', expression: 'SUM(orders.amount)' },
        { dialect: 'ANSI_SQL', expression: 'COUNT(orders.amount)' },
      ],
    };
  }), false],
  ['duplicate dialect with different expressions on an entity-scoped metric', sales03(m => {
    salesOrders(m).metrics = [{
      name: 'dup_dialect_metric',
      expression: {
        nonportable_dialects: [
          { dialect: 'SPANNER', expression: 'SUM(amount)' },
          { dialect: 'SPANNER', expression: 'AVG(amount)' },
        ],
      },
    }];
  }), false],
  ['distinct dialects in nonportable_dialects', sales03(m => {
    salesAmount(m).expression = {
      nonportable_dialects: [
        { dialect: 'ANSI_SQL', expression: 'amount' },
        { dialect: 'BIGQUERY', expression: 'amount' },
      ],
    };
  }), true],
];

test('0.3.0.dev0/google schema nonportable_dialects uniqueness guards cover every Dialect enum value', () => {
  const defs = google03.$defs as Record<string, any>;
  const dialects: string[] = defs.Dialect.enum;
  const np = defs.Expression.properties.nonportable_dialects;
  expect(np.maxItems).toBe(dialects.length);
  const guards = np.allOf as any[];
  expect(guards.map(c => c.not.contains.properties.dialect.const)).toEqual(dialects);
  for (const c of guards) {
    expect(c.not.minContains).toBe(2);
    expect(c.not.contains.type).toBe('object');
  }
});

describeAgreement('the 0.3.0.dev0/google schema and the loader agree on model documents',
  validateGoogle03, loaderErrors, GOOGLE_0_3_AGREEMENT_MODEL_CASES);

// Profile agreement for 0.3.0 (b/591942402 constructs).
function sales03Profile(edit?: (p: any) => void): any {
  const p = readFixture('ossie03/sales.profile.prod.yaml');
  edit?.(p);
  return p;
}

// The model-file edit a profile case needs, by the case's document.
const PROFILE_BASE = new WeakMap<object, (m: any) => void>();
const withBase = (doc: any, edit: (m: any) => void) => {
  PROFILE_BASE.set(doc, edit);
  return doc;
};

function profileErrors03(doc: any): string|undefined {
  const name = String(doc?.name);
  const nameError = nameProblem('profile', name) ??
    reservedProfileNameError('profile', [{ name }]);
  if (nameError) return nameError;
  try {
    const base = loadModels(yaml.stringify(sales03(m => {
      delete m.deployments;
      PROFILE_BASE.get(doc)?.(m);
    })), { bindingOptional: true }).models[0];
    const spec = loadProfileFile(yaml.stringify(doc), name);
    // `m.deployments` is removed above, so `prod` is undeployed and push passes
    // refusesMissingText: false (namedProfileErrors).
    const errors = validateProfileCompleteness(base, spec, [], {
      refusesMissingText: false,
      defaultRefusesMissingText: false,
    });
    if (!errors.length) {
      errors.push(...validatePushRequirements(
        [{ document: 'doc', model: applyProfile(base, spec) }]));
    }
    return errors.length ? errors.join('\n') : undefined;
  } catch (err) {
    if (err instanceof SemanticModelError) return err.message;
    throw err;
  }
}

describeAgreement('the 0.3.0.dev0/google schema and the loader agree on profile files',
  validateProfile03, profileErrors03, [
    ['a profile binding the whole model', sales03Profile(), true],
    ['an Ossie table source object on an entity', sales03Profile(p => {
      p.entities[2].source = { kind: 'table', identifier: ['p', 'd', 't'] };
    }), false],
    ['a bare-string field expression', sales03Profile(p => {
      p.entities[2].fields[0].expression = 'order_id';
    }), false],
    ['an expression with only nonportable_dialects', sales03Profile(p => {
      p.entities[2].fields[0].expression = {
        nonportable_dialects: [{ dialect: 'BIGQUERY', expression: 'order_id' }] };
    }), true],
    ['OSSIE_SQL_2026 in nonportable_dialects', sales03Profile(p => {
      p.entities[2].fields[0].expression = {
        nonportable_dialects: [{ dialect: 'OSSIE_SQL_2026', expression: 'order_id' }] };
    }), false],
    ['an expression with neither key', sales03Profile(p => {
      p.entities[2].fields[0].expression = {};
    }), false],
    ['a primary_key naming one field twice', withBase(sales03Profile(p => {
      p.entities[2].primary_key = ['order_id', 'order_id'];
    }), m => { salesOrders(m).primary_key = ['order_id', 'order_code']; }), false],
    ['a unique_keys entry naming one field twice', withBase(sales03Profile(p => {
      p.entities[2].unique_keys = [['order_code', 'order_code']];
    }), m => { salesOrders(m).unique_keys = [['order_id', 'order_code']]; }), false],
    ['an empty unique_keys entry', sales03Profile(p => {
      p.entities[2].unique_keys = [[]];
    }), false],
    // A key list a profile states names at least one field, even where the
    // model file states none. Drop the sibling key on the profile so
    // keyShapeProblems does not mask the empty-key check.
    ['an empty primary_key', withBase(sales03Profile(p => {
      p.entities[2].primary_key = [];
      delete p.entities[2].unique_keys;
    }), m => {
      delete salesOrders(m).primary_key;
      delete salesOrders(m).unique_keys;
    }), false],
    ['an empty unique_keys', withBase(sales03Profile(p => {
      delete p.entities[2].primary_key;
      p.entities[2].unique_keys = [];
    }), m => {
      delete salesOrders(m).primary_key;
      delete salesOrders(m).unique_keys;
    }), false],
    // A profile relationship that states join lists states both, each naming
    // at least one field.
    ...(['from_columns', 'to_columns'] as const).map((list): Case => [
      `a relationship with only ${list}`, sales03Profile(p => {
        p.relationships[0] = {
          name: 'orders_to_customer',
          [list]: [list === 'from_columns' ? 'customer_id' : 'party_id'],
        };
      }), false]),
    ['a relationship with empty join lists', sales03Profile(p => {
      p.relationships[0] = { name: 'orders_to_customer', from_columns: [], to_columns: [] };
    }), false],
    // A profile relationship that leaves out both join lists takes the model
    // file's in 0.3.0.
    ['a relationship with no join lists', sales03Profile(p => {
      p.relationships[0] = { name: 'orders_to_customer' };
    }), true],
    ['nonportable_extensions on an entity', sales03Profile(p => {
      p.entities[0].nonportable_extensions = ext();
    }), false],
    // A profile field's `sql` follows the model file's rules.
    ['a field sql-only expression calling COALESCE', sales03Profile(p => {
      p.entities[2].fields[4].expression = { sql: 'COALESCE(amount, 0)' };
    }), true],
    ['a field sql the Ossie parser cannot read', sales03Profile(p => {
      p.entities[2].fields[4].expression = { sql: 'amount +' };
    }), true, SQL_TEXT],
    ['a field sql calling SUM', sales03Profile(p => {
      p.entities[2].fields[4].expression = { sql: 'SUM(amount)' };
    }), true, SQL_TEXT],
    ['a profile field with duplicate dialect in nonportable_dialects', sales03Profile(p => {
      p.entities[2].fields[4].expression = {
        nonportable_dialects: [
          { dialect: 'BIGQUERY', expression: 'amount' },
          { dialect: 'BIGQUERY', expression: 'amount + 0' },
        ],
      };
    }), false],
    // entities_exclude accepts an empty list or explicit concrete entity names
    // without duplicates; '*' and datasets_exclude are rejected.
    ['an empty entities_exclude', sales03Profile(p => {
      p.entities_exclude = [];
    }), true],
    ['entities_exclude naming a concrete entity', sales03Profile(p => {
      p.entities = p.entities.filter((e: any) => e.name !== 'orders');
      p.entities_exclude = ['orders'];
      p.relationships = [];
      p.metrics_exclude = '*';
    }), true],
    ["entities_exclude '*'", sales03Profile(p => {
      p.entities_exclude = '*';
    }), false],
    ["entities_exclude ['*']", sales03Profile(p => {
      p.entities_exclude = ['*'];
    }), false],
    ['entities_exclude listing an entity twice', sales03Profile(p => {
      p.entities = p.entities.filter((e: any) => e.name !== 'orders');
      p.entities_exclude = ['orders', 'orders'];
      p.relationships = [];
      p.metrics_exclude = '*';
    }), false],
    ['datasets_exclude on a profile', sales03Profile(p => {
      p.datasets_exclude = ['orders'];
    }), false],
    // A profile's names take at most 128 characters in the schema, matching the
    // model file's limit. The model file declares each 128-character name; it
    // cannot declare a 129-character one, so kcmd rejects the 129-character
    // profile names as absent from the logical model (pinned directly below).
    ...[128, 129].flatMap((n): Case[] => {
      const field = { name: nameOf(n), expression: { sql: 'amount' } };
      const declare = (doc: any, edit: (m: any) => void) => n <= 128 ? withBase(doc, edit) : doc;
      const declareField = (m: any) => { salesOrders(m).fields.push(structuredClone(field)); };
      const suffix = n > 128 ? ' (absent from the logical model)' : '';
      return [
        [`a field name of ${n} characters${suffix}`, declare(sales03Profile(p => {
          p.entities[2].fields.push(structuredClone(field));
        }), declareField), n <= 128],
        [`a fields_exclude entry of ${n} characters${suffix}`, declare(sales03Profile(p => {
          p.entities[2].fields_exclude = [field.name];
        }), declareField), n <= 128],
        [`an entity name of ${n} characters${suffix}`, declare(sales03Profile(p => {
          if (n <= 128) p.entities[1].name = field.name;
          else p.entities.push({ name: field.name, source: p.entities[1].source });
        }), m => {
          m.entities[1].name = field.name;
          m.relationships[0].to = field.name;
        }), n <= 128],
        [`an entities_exclude entry of ${n} characters${suffix}`, declare(sales03Profile(p => {
          p.entities_exclude = [field.name];
        }), m => {
          m.entities.push({ name: field.name, primary_key: ['id'], fields: [{ name: 'id' }] });
        }), n <= 128],
      ];
    }),
  ]);

test('129-character names inside a 0.3.0 profile are rejected as absent from the logical model', () => {
  const longName = nameOf(129);
  const cases = [
    sales03Profile(p => { p.entities[2].fields.push({ name: longName, expression: { sql: 'amount' } }); }),
    sales03Profile(p => { p.entities[2].fields_exclude = [longName]; }),
    sales03Profile(p => { p.entities.push({ name: longName, source: p.entities[1].source }); }),
    sales03Profile(p => { p.entities_exclude = [longName]; }),
  ];
  for (const doc of cases) {
    expect(profileErrors03(doc)).toContain('is not in the logical model');
  }
});

// The retail fixture with a model metric, an action and a constraint, edited
// by `edit` when given. Exercises keys naming fields (b/591942817),
// entity-scoped metrics (b/591942009), cardinality (b/591942403), and
// display_name / extended_metadata (b/591942221) in 0.3.0 agreement tables.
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

const UNCHECKED_CROSS_REF = 'the schema checks syntax only, not cross-field references';

const GOOGLE_0_3_MODEL_CASES: Case[] = [
  // Every 0.3.0 addition at once.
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

  // Entity-scoped metric expressions (b/591942009).
  ['a bare-string entity-scoped metric expression', retail(m => { entityMetric(m).expression = 'x'; }), false],
  ['an entity-scoped metric with no expression', retail(m => { delete entityMetric(m).expression; }), false],

  // Keys and join lists name fields (b/591942817).
  ...([
    ['"ORDER_ID"', false], ['"order_id"', false], ['`order_id`', false], ['1id', false],
    ['número', false],
  ] as const).map(([entry, valid]): Case => [
    `primary_key entry ${entry}`, retail(m => { KEY_LISTS[0][1](m, entry); }), valid]),
  ...KEY_LISTS.slice(1).map(([list, set]): Case => [
    `${list} entry \`order_id\``, retail(m => { set(m, '`order_id`'); }), false]),
  // The schema checks an entry's form, not that it names a declared field.
  ...KEY_LISTS.map(([list, set]): Case => [
    `${list} entry o_id, which names no field`, retail(m => { set(m, 'o_id'); }),
    true, UNCHECKED_CROSS_REF]),

  // Entity-scoped metrics (b/591942009).
  ['an entity-scoped metric with an entity key', retail(m => { entityMetric(m).entity = 'orders'; }),
    false],
  ['an entity-scoped metric on an abstract entity', retail(m => {
    m.entities.push({ name: 'party', abstract: true, fields: [{ name: 'amount' }], metrics: [entityMetric(m)] });
  }), false],
  ['an entity-scoped metric on a concrete entity that another entity extends',
    retail(m => {
      const fields = [
        { name: 'order_id', expression: { sql: 'o_id' } },
        { name: 'amount', expression: { sql: 'o_amount' } },
      ];
      m.entities.push(
        { name: 'base_order', source: PARTS.entity(m).source, primary_key: ['order_id'],
          fields: structuredClone(fields), metrics: [structuredClone(entityMetric(m))] },
        { name: 'sub_order', source: PARTS.entity(m).source, extends: ['base_order'],
          fields: structuredClone(fields) },
      );
    }), true, UNCHECKED_CROSS_REF],
  ['an entity-scoped metric sharing a name with a field of its entity',
    retail(m => { entityMetric(m).name = 'amount'; }), true, UNCHECKED_CROSS_REF],
  ['an entity-scoped metric name with a hyphen', retail(m => { entityMetric(m).name = 'total-amount'; }),
    false],

  // Entity-scoped metric names take at most 128 characters, as other names do
  // (b/591942009).
  ...[128, 129, 500, 501].map((n): Case => [
    `entity-scoped metric name of ${n} characters`,
    retail(m => { entityMetric(m).name = nameOf(n); }), n <= 128]),

  // Cardinality (b/591942403).
  ['cardinality OneToMany', retail(m => {
    m.relationships[0].cardinality = 'OneToMany';
    m.relationships[0].from_columns = ['order_id'];
  }), true],
  ['cardinality OneToOne', retail(m => {
    m.relationships[0].cardinality = 'OneToOne';
  }), true],
  ['cardinality ManyToMany', retail(m => { m.relationships[0].cardinality = 'ManyToMany'; }), false],
  ['cardinality manyToOne', retail(m => { m.relationships[0].cardinality = 'manyToOne'; }), false],
];

describeAgreement('the 0.3.0.dev0/google schema and the loader agree on keys, entity metrics, and cardinality',
  validateGoogle03, loaderErrors, GOOGLE_0_3_MODEL_CASES);

// The retail fixture with BIGQUERY dialect entries beside `sql`, for deployed
// 0.3.0 schema and loader agreement cases.
const addBq = (expr: any) => {
  if (expr?.sql) expr.nonportable_dialects = [{ dialect: 'BIGQUERY', expression: expr.sql }];
};
function retail03(edit?: (m: any) => void): any {
  return retail(m => {
    for (const e of m.entities) {
      for (const f of e.fields ?? []) addBq(f.expression);
      for (const mt of e.metrics ?? []) addBq(mt.expression);
    }
    for (const mt of m.metrics ?? []) addBq(mt.expression);
    edit?.(m);
  });
}

describeAgreement('the 0.3.0.dev0/google schema and the loader agree on display_name and extended_metadata',
  validateGoogle03, loaderErrors, [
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

const retailModel03 = fromDocument(retail03(), { bindingOptional: true }).models[0];

describeAgreement('the 0.3.0.dev0/google schema and the loader agree on profile field display_name and extended_metadata',
  profileDocumentOf(validateGoogle03), doc => profileErrors(doc, retailModel03), [
    ['the retail profile file', retailProfile03(), true],
    ['display_name on a field', retailProfile03(p => { p.entities[0].fields[0].display_name = 'Id'; }), false],
    ['extended_metadata on a field', retailProfile03(p => {
      p.entities[0].fields[0].extended_metadata = { hidden: true };
    }), false],
  ]);

const retailModel03WithUniqueKey = fromDocument(
  retail03(m => { m.entities[0].unique_keys = [['order_id']]; }),
  { bindingOptional: true }).models[0];

describeAgreement('the 0.3.0.dev0/google schema and the loader agree on profile keys, entity metrics, and cardinality',
  validateProfile03, doc => profileErrors(doc, retailModel03WithUniqueKey), [
    ...KEY_LISTS.map(([list, set]): Case => [
      `${list} entry \`order_id\``, retailProfile03(p => { set(p, '`order_id`'); }), false]),
    ...KEY_LISTS.map(([list, set]): Case => [
      `${list} entry o_id, which names no field`, retailProfile03(p => { set(p, 'o_id'); }),
      true, UNCHECKED_CROSS_REF]),
    ['metrics_exclude naming an entity-scoped metric', retailProfile03(p => {
      p.metrics_exclude = ['orders.total_amount'];
    }), true],
    ['a cardinality', retailProfile03(p => { p.relationships[0].cardinality = 'ManyToOne'; }), false],
  ]);

test('the vendored 0.3.0.dev0 Ossie schema accepts table source objects and rejects invalid object sources', () => {
  const validateOssie03 = validators.get(OSSIE_0_3_VERSION)!;
  const docWithSource = (source: unknown) => ({
    version: OSSIE_0_3_VERSION,
    name: 'sales',
    datasets: [{ name: 'orders', source }],
  });
  expect(schemaErrors(validateOssie03, docWithSource({ kind: 'table', identifier: ['p', 'd', 't'] })))
    .toBeUndefined();
  for (const bad of [
    { kind: 'query', identifier: ['p', 'd', 't'] },
    { kind: 'table', identifier: [] },
    { kind: 'table', identifier: ['p', ''] },
    { kind: 'table', identifier: ['p', 'd', 't'], extra: true },
  ]) {
    expect(schemaErrors(validateOssie03, docWithSource(bad))).toBeDefined();
  }
});

describeAgreement('the 0.3.0.dev0/google schema and the loader agree on action parameters, guards, and affects uniqueness',
  validateGoogle03, loaderErrors, [
    // Valid parameter forms.
    ['a projected parameter using Concept.field shorthand without name', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ field: 'orders.order_id' }] }];
    }), true],
    ['a projected parameter using Concept.field shorthand with name', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ name: 'o', field: 'orders.order_id' }] }];
    }), true],
    ['a projected parameter using concept and field without name', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ concept: 'orders', field: 'order_id' }] }];
    }), true],
    ['a projected parameter using concept and field with name', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ name: 'o', concept: 'orders', field: 'order_id' }] }];
    }), true],
    ['a projected parameter on a leading-underscore field (separate keys)', sales03(m => {
      salesOrders(m).fields.push({ name: '_internal_id', datatype: 'String', expression: { sql: 'order_id' } });
      m.actions = [{ name: 'cancel_order', parameters: [{ concept: 'orders', field: '_internal_id' }] }];
    }), true],
    ['a projected parameter on a leading-underscore field (shorthand)', sales03(m => {
      salesOrders(m).fields.push({ name: '_internal_id', datatype: 'String', expression: { sql: 'order_id' } });
      m.actions = [{ name: 'cancel_order', parameters: [{ field: 'orders._internal_id' }] }];
    }), true],
    ['a standalone parameter using type', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ name: 'x', type: 'String' }] }];
    }), true],
    ['a standalone parameter using datatype Opaque', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ name: 'x', datatype: 'Opaque' }] }];
    }), true],
    ['a standalone parameter with required false and default', sales03(m => {
      m.actions = [{
        name: 'cancel_order',
        parameters: [{ name: 'x', type: 'Integer', required: false, default: 1 }],
      }];
    }), true],
    ['a standalone parameter with lowercase type string', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ name: 'x', type: 'string' }] }];
    }), true],
    ['a standalone parameter with lowercase datatype integer', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ name: 'y', datatype: 'integer' }] }];
    }), true],
    ['a standalone parameter with lowercase type opaque', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ name: 'z', type: 'opaque' }] }];
    }), true],

    // Invalid parameter forms.
    ['an empty parameter object', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{}] }];
    }), false],
    ['a named parameter with no type and no projection', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ name: 'x' }] }];
    }), false],
    ['a standalone parameter with type and no name', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ type: 'String' }] }];
    }), false],
    ['a parameter with concept and no field', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ name: 'x', concept: 'orders' }] }];
    }), false],
    ['a parameter with an empty concept', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ concept: '', field: 'order_id' }] }];
    }), false],
    ['a parameter with bare field and no concept', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ name: 'x', field: 'order_id' }] }];
    }), false],
    ['a parameter with concept beside dotted field', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ name: 'x', concept: 'orders', field: 'orders.order_id' }] }];
    }), false],
    ['a parameter with a three-part dotted field', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ name: 'x', field: 'a.b.c' }] }];
    }), false],
    ['a parameter stating both type and datatype', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ name: 'x', type: 'String', datatype: 'String' }] }];
    }), false],
    ['a parameter stating type beside concept and field', sales03(m => {
      m.actions = [{
        name: 'cancel_order',
        parameters: [{ name: 'x', type: 'String', concept: 'orders', field: 'order_id' }],
      }];
    }), false],
    ['a parameter stating datatype beside shorthand field', sales03(m => {
      m.actions = [{
        name: 'cancel_order',
        parameters: [{ name: 'x', datatype: 'String', field: 'orders.order_id' }],
      }];
    }), false],
    ['a parameter with an invalid type', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ name: 'x', type: 'BogusType' }] }];
    }), false],
    ['a parameter with an invalid datatype', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ name: 'x', datatype: 'BogusType' }] }];
    }), false],
    ['a parameter with an entity name as type', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ name: 'x', type: 'orders' }] }];
    }), false],
    ['a parameter with required true and default', sales03(m => {
      m.actions = [{
        name: 'cancel_order',
        parameters: [{ name: 'x', type: 'Integer', required: true, default: 1 }],
      }];
    }), false],
    ['a parameter with required true and null default', sales03(m => {
      m.actions = [{
        name: 'cancel_order',
        parameters: [{ name: 'x', type: 'Integer', required: true, default: null }],
      }];
    }), false],
    ['a parameter with whitespace-only concept', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ concept: '   ', field: 'order_id' }] }];
    }), false],
    ['a parameter with non-identifier concept', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ concept: '1bad', field: 'order_id' }] }];
    }), false],
    ['a parameter with whitespace-only field beside concept', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ concept: 'orders', field: '   ' }] }];
    }), false],
    ['a parameter with whitespace-only dotted field', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ field: ' . ' }] }];
    }), false],
    ['a parameter with leading-underscore concept in shorthand field', sales03(m => {
      m.actions = [{ name: 'cancel_order', parameters: [{ field: '_orders.order_id' }] }];
    }), false],

    // Duplicate parameters, guards, affects, and affects[].fields, plus empty string items.
    ['an action with exact duplicate parameters', sales03(m => {
      m.actions = [{
        name: 'cancel_order',
        parameters: [{ name: 'x', type: 'String' }, { name: 'x', type: 'String' }],
      }];
    }), false],
    ['an action with duplicate guards', sales03(m => {
      m.actions = [{ name: 'cancel_order', guards: ['positive', 'positive'] }];
    }), false],
    ['an action with an empty guard name', sales03(m => {
      m.actions = [{ name: 'cancel_order', guards: [''] }];
    }), false],
    ['an action with duplicate bare affects entries', sales03(m => {
      m.actions = [{ name: 'cancel_order', affects: ['orders', 'orders'] }];
    }), false],
    ['an action with an empty bare affects entry', sales03(m => {
      m.actions = [{ name: 'cancel_order', affects: [''] }];
    }), false],
    ['an action with duplicate object affects entries', sales03(m => {
      m.actions = [{
        name: 'cancel_order',
        affects: [
          { concept: 'orders', operation: 'create' },
          { concept: 'orders', operation: 'create' },
        ],
      }];
    }), false],
    ['an action with an empty object affects concept', sales03(m => {
      m.actions = [{ name: 'cancel_order', affects: [{ concept: '', operation: 'create' }] }];
    }), false],
    ['an action affects entry with duplicate fields', sales03(m => {
      m.actions = [{
        name: 'cancel_order',
        affects: [{ concept: 'orders', operation: 'modify', fields: ['amount', 'amount'] }],
      }];
    }), false],
    ['an action affects entry with an empty field name', sales03(m => {
      m.actions = [{
        name: 'cancel_order',
        affects: [{ concept: 'orders', operation: 'modify', fields: [''] }],
      }];
    }), false],
    ['an action with a whitespace-only bare affects entry', sales03(m => {
      m.actions = [{ name: 'cancel_order', affects: [' '] }];
    }), false],
    ['an action with a whitespace-only object affects concept', sales03(m => {
      m.actions = [{ name: 'cancel_order', affects: [{ concept: ' ', operation: 'create' }] }];
    }), false],
    ['an action affects entry with a whitespace-only field name', sales03(m => {
      m.actions = [{
        name: 'cancel_order',
        affects: [{ concept: 'orders', operation: 'modify', fields: [' '] }],
      }];
    }), false],
  ]);
