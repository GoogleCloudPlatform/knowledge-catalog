// Behavior specification for the OSI converter's serialize direction
// (serializeModel in src/libts/semantic/osi_converter.ts).
//
// The serializer inverts loader.ts by writing IR back to open-format YAML.
// Round trips through loadModels pin IR-level fidelity across entities,
// datasets, fields, datatypes, dimensions, labels, ai_context, deployments,
// relationships, metrics, expressions, and extensions. Targeted structural
// tests cover mapping details a round trip cannot isolate.

import {describe, expect, test} from 'bun:test';
import Ajv2020, {type ValidateFunction} from 'ajv/dist/2020';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'yaml';

import {SemanticModelLayout} from '../../../src/libts/layouts/semantic-model';
import {checkCatalogAspects} from '../../../src/libts/semantic/deploy_knowledge_catalog';
import {ActionParameter, ALLOWED_DIALECTS_0_3, CARDINALITIES, CustomExtension, Entity, Field, FIELD_DEFAULT_AGGREGATIONS, FIELD_DEFAULT_TIME_GRANULARITIES, Metric, METRIC_DESIRED_DIRECTIONS, ProfileSpec, Relationship, SemanticModel, SqlDialect} from '../../../src/libts/semantic/ir';
import {modelsFromCatalogResources} from '../../../src/libts/semantic/kc_converter';
import {generateCatalogResources} from '../../../src/libts/semantic/knowledge_catalog';
import {googleBlockProfiles, loadModels, loadSemanticModels, writtenVersion} from '../../../src/libts/semantic/loader';
import {modelDocument, serializeModel, serializeModelFiles} from '../../../src/libts/semantic/osi_converter';
import {declaredProfiles, loadProfileFile} from '../../../src/libts/semantic/resolve_profiles';
import {localChecks, withProfileFiles} from '../../../src/libts/semantic/validate';
import {pinOssie03, withOssie03} from '../ossie03';

pinOssie03('1');

// Runs a test under KCMD_OSSIE_0_3=0 for a 0.2.0.dev0-only branch in
// osi_converter.ts.
const test02 = (name: string, fn: () => void) =>
    test(name, () => withOssie03('0', fn));

const FIXTURES = path.join(__dirname, 'fixtures');
const OSSIE03_FIXTURES = path.join(FIXTURES, 'ossie03');
const DOCS_DIR = path.join(__dirname, '..', '..', '..', 'docs', 'semantic-model');
const readJson = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));
const ajv03 = new Ajv2020({allErrors: true, strict: false});
const validateVanilla03 =
    ajv03.compile(readJson(path.join(FIXTURES, 'ossie', 'ossie-schema.json')));
const google03Schema =
    readJson(path.join(DOCS_DIR, 'ossie-google-schema-0.3.json'));
const validateGoogle03 = ajv03.compile(google03Schema);
const validateProfile03 =
    ajv03.getSchema(`${google03Schema.$id}#/$defs/ProfileDocument`)!;

function expectValid03Schema(
    validate: ValidateFunction, doc: unknown,
    label = 'Schema validation failed') {
  const ok = validate(doc);
  const detail = (validate.errors ?? [])
                     .map(e => `${e.instancePath || '/'} ${e.message}`)
                     .join('\n');
  expect(ok, `${label}:\n${detail}`).toBe(true);
}

function loadFixture(name: string): SemanticModel[] {
  const text = fs.readFileSync(path.join(OSSIE03_FIXTURES, name), 'utf8');
  return loadModels(text).models;
}


describe('loader and serialize round trip is IR-stable', () => {
  // Each 0.3.0 fixture exercises a slice of the format: relationships,
  // ai_context, synonyms, labels, dimensions, deployments, unique_keys,
  // datatypes, vendor-dialect expressions, actions, constraints, entity-scoped
  // metrics, cardinality, and third-party or GOOGLE nonportable_extensions.
  const fixtures = [
    'star_orders_customer.yaml',
    'sales_google_ext.yaml',
    'vendor_dialects.yaml',
    'sales_bq_graph_target.yaml',
    'tpcds_date_edge.yaml',
    'actions_place_order.yaml',
    'sales.yaml',
    'sales_vanilla.yaml',
    'entity_metrics.yaml',
    'cardinality.yaml',
  ];

  for (const fixture of fixtures) {
    test(`${fixture} survives round trip unchanged`, () => {
      const original = loadFixture(fixture);
      expect(original.length).toBeGreaterThan(0);

      for (const model of original) {
        const {yaml: text, warnings} = serializeModel(model);
        expect(warnings).toEqual([]);
        const reloaded = loadModels(text).models;
        expect(reloaded).toHaveLength(1);
        expect(reloaded[0]).toEqual(model);
      }
    });
  }
});


describe('serialized document structure', () => {
  const model = loadFixture('star_orders_customer.yaml')[0];
  const doc = modelDocument(model) as any;

  test('emits the 0.3.0 version at document root with no wrapper', () => {
    expect(doc.version).toBe('0.3.0.dev0/google');
    expect(doc.semantic_model).toBeUndefined();
    expect(doc.name).toBe(model.name);
  });

  test('an entity source is the source as written, verbatim', () => {
    const orders = doc.entities.find((d: any) => d.name === 'orders');
    const entity = model.entities.find(e => e.name === 'orders')!;
    expect(orders.source).toBe(entity.authoredSource);
    expect(typeof orders.source).toBe('string');
  });

  test('primary_key mirrors the entity keys', () => {
    const orders = doc.entities.find((d: any) => d.name === 'orders');
    const entity = model.entities.find(e => e.name === 'orders')!;
    expect(orders.primary_key).toEqual(entity.keys);
  });

  test('ai_context is emitted structurally (synonyms round-trip)', () => {
    // The fixture annotates o_orderdate with synonyms; assert structured
    // ai_context is emitted under that field.
    const entity = model.entities.find(
        e => e.fields.some(f => f.aiContext?.synonyms?.length))!;
    const field = entity.fields.find(f => f.aiContext?.synonyms?.length)!;
    const dsDoc = doc.entities.find((d: any) => d.name === entity.name);
    const fieldDoc = dsDoc.fields.find((f: any) => f.name === field.name);
    expect(fieldDoc.ai_context.synonyms).toEqual(field.aiContext!.synonyms);
  });

  test('a relationship maps to from, to, and positional join fields', () => {
    expect(doc.relationships.length).toBeGreaterThan(0);
    const rel = model.relationships[0];
    const relDoc = doc.relationships[0];
    expect(relDoc.from).toBe(rel.source.entity);
    expect(relDoc.to).toBe(rel.destination.entity);
    expect(relDoc.from_columns).toEqual(rel.source.columns);
    expect(relDoc.to_columns).toEqual(rel.destination.columns);
  });

  const bqTarget =
      'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';
  const ordersEntity: Entity = {
    name: 'orders',
    dataSource: 'p.d.orders',
    authoredSource: 'bigquery.googleapis.com/projects/p/datasets/d/tables/orders',
    keys: ['id'],
    fields: [{name: 'id', sql: 'id'}],
  };

  test('keeps a deployment profile', () => {
    const withProfile: SemanticModel = {
      name: 'sales',
      version: '0.3.0.dev0/google',
      deployments: [
        {name: 'staging', target: bqTarget, profile: 'spanner_binding'},
      ],
      entities: [ordersEntity],
      relationships: [],
      metrics: [],
    };

    const {yaml: text, warnings} = serializeModel(withProfile);
    const parsed = yaml.parse(text);

    expect(warnings).toEqual([]);
    expect(parsed.version).toBe('0.3.0.dev0/google');
    expect(parsed.semantic_model).toBeUndefined();
    expect(parsed.deployments).toEqual([
      {name: 'staging', target: bqTarget, profile: 'spanner_binding'},
    ]);
    expect(parsed.nonportable_extensions).toBeUndefined();
    expect(parsed.custom_extensions).toBeUndefined();
    expect(loadModels(text).models[0].deployments).toEqual(withProfile.deployments);
  });
});


describe('expression, datatype, and dimension mapping', () => {
  test('an explicit datatype round-trips as datatype', () => {
    const model = loadFixture('sales_google_ext.yaml')[0];
    const typed = model.entities.flatMap(e => e.fields).find(f => f.type);
    expect(typed).toBeDefined();
    const {yaml: text} = serializeModel(model);
    const reloaded = loadModels(text).models[0];
    const back = reloaded.entities.flatMap(e => e.fields)
                     .find(f => f.name === typed!.name)!;
    expect(back.type).toBe(typed!.type);
  });

  test('a bare dimension marker survives as dimension: {}', () => {
    const field: Field = {name: 'ship_date', sql: 'ship_date', dimension: {}};
    const model: SemanticModel = {
      name: 'm',
      version: '0.3.0.dev0/google',
      entities: [{
        name: 'e',
        dataSource: 'p.d.t',
        authoredSource:
            'bigquery.googleapis.com/projects/p/datasets/d/tables/t',
        keys: ['k'],
        fields: [{name: 'k', sql: 'k'}, field],
      }],
      relationships: [],
      metrics: [],
    };
    const doc = modelDocument(model) as any;
    const fieldDoc = doc.entities[0].fields[1];
    expect(fieldDoc.dimension).toEqual({});
    const {yaml: text, warnings} = serializeModel(model);
    expect(warnings).toEqual([]);
    const reloaded = loadModels(text).models[0];
    expect(reloaded.entities[0].fields[1].dimension).toEqual({});
  });

  test('an imported vendor expression is emitted under nonportable_dialects', () => {
    const field: Field = {
      name: 'amt',
      expression: 'amt',
      importedExpression: 'amt::NUMBER',
      importedDialect: 'SNOWFLAKE',
    };
    const model: SemanticModel = {
      name: 'm',
      version: '0.3.0.dev0/google',
      entities: [{
        name: 'e',
        dataSource: 'p.d.t',
        authoredSource: 'bigquery.googleapis.com/projects/p/datasets/d/tables/t',
        keys: ['k'],
        fields: [{name: 'k', sql: 'k'}, field],
      }],
      relationships: [],
      metrics: [],
    };
    const doc = modelDocument(model) as any;
    // The canonical form is labeled BIGQUERY so the loader picks it back up.
    expect(doc.entities[0].fields[1].expression).toEqual({
      nonportable_dialects: [
        {dialect: 'BIGQUERY', expression: 'amt'},
        {dialect: 'SNOWFLAKE', expression: 'amt::NUMBER'},
      ],
    });
    const {yaml: text, warnings} = serializeModel(model);
    expect(warnings).toEqual([]);
    const reloaded = loadModels(text).models[0];
    expect(reloaded.entities[0].fields[1].importedDialect).toBe('SNOWFLAKE');
    expect(reloaded.entities[0].fields[1].importedExpression).toBe('amt::NUMBER');
  });

  test('a metric does not emit its derived attach entity', () => {
    const metric: Metric = {
      name: 'total',
      sql: 'SUM(orders.amt)',
      entity: 'orders',
    };
    const model: SemanticModel = {
      name: 'm',
      version: '0.3.0.dev0/google',
      entities: [{
        name: 'orders',
        dataSource: 'p.d.t',
        authoredSource:
            'bigquery.googleapis.com/projects/p/datasets/d/tables/t',
        keys: ['k'],
        fields: [{name: 'k', sql: 'k'}, {name: 'amt', sql: 'amt'}],
      }],
      relationships: [],
      metrics: [metric],
    };
    const metricDoc = (modelDocument(model) as any).metrics[0];
    expect(metricDoc).not.toHaveProperty('entity');
    const reloaded = loadModels(serializeModel(model).yaml).models[0];
    expect(reloaded.metrics[0].entity).toBe('orders');
  });
});


describe('lossy edges are flagged', () => {
  test(
      'an association relationship warns and drops the junction detail', () => {
        const rel: Relationship = {
          name: 'enrollment',
          source: {entity: 'student', columns: ['id']},
          destination: {entity: 'course', columns: ['id']},
          association: {
            dataSource: 'p.d.enrollment',
            keys: ['student_id', 'course_id'],
            sourceColumns: ['student_id'],
            destinationColumns: ['course_id'],
          },
        };
        const model: SemanticModel = {
          name: 'school',
          version: '0.3.0.dev0/google',
          entities: [
            {
              name: 'student',
              dataSource: 'p.d.student',
              authoredSource:
                  'bigquery.googleapis.com/projects/p/datasets/d/tables/student',
              keys: ['id'],
              fields: [{name: 'id', sql: 'id'}],
            },
            {
              name: 'course',
              dataSource: 'p.d.course',
              authoredSource:
                  'bigquery.googleapis.com/projects/p/datasets/d/tables/course',
              keys: ['id'],
              fields: [{name: 'id', sql: 'id'}],
            },
          ],
          relationships: [rel],
          metrics: [],
        };
        const {yaml: text, warnings} = serializeModel(model);
        expect(warnings.some(w => /association/i.test(w))).toBe(true);
        // The direct foreign-key view stays emitted and reloads cleanly.
        const relDoc = yaml.parse(text).relationships[0];
        expect(relDoc.from).toBe('student');
        expect(relDoc.to).toBe('course');
        expect(relDoc.from_columns).toEqual(['id']);
        expect(relDoc.to_columns).toEqual(['id']);
        const reloaded = loadModels(text).models[0];
        expect(reloaded.relationships[0]).toEqual({
          name: 'enrollment',
          source: {entity: 'student', columns: ['id']},
          destination: {entity: 'course', columns: ['id']},
        });
      });

  test(
      'warns and drops every GOOGLE extension under 0.3.0.dev0/google', () => {
        const model: SemanticModel = {
          name: 'm',
          version: '0.3.0.dev0/google',
          customExtensions: [{vendorName: 'GOOGLE', data: {other: true}}],
          entities: [{
            name: 'orders',
            dataSource: 'p.d.t',
            authoredSource:
                'bigquery.googleapis.com/projects/p/datasets/d/tables/t',
            keys: ['id'],
            customExtensions: [{vendorName: 'google', data: {meta: 1}}],
            fields: [{
              name: 'id',
              sql: 'id',
              customExtensions: [{vendorName: 'Google', data: {label: 'Id'}}],
            }],
          }],
          relationships: [],
          metrics: [],
        };

        const {yaml: text, warnings} = serializeModel(model);

        expect(warnings).toEqual([
          `field 'id': 1 GOOGLE nonportable_extension(s) have no representation on a field under '0.3.0.dev0/google' and are not serialized`,
          `entity 'orders': 1 GOOGLE nonportable_extension(s) have no representation under '0.3.0.dev0/google' and are not serialized`,
          `model 'm': 1 GOOGLE nonportable_extension(s) have no representation under '0.3.0.dev0/google' and are not serialized`,
        ]);
        expect(text).not.toContain('nonportable_extensions');
        expect(text).not.toContain('custom_extensions');
      });

  test(
      'warns and drops nonportable_extensions on an action under 0.3.0.dev0/google',
      () => {
        const model: SemanticModel = {
          name: 'm',
          version: '0.3.0.dev0/google',
          entities: [{
            name: 'orders',
            dataSource: 'p.d.t',
            authoredSource:
                'bigquery.googleapis.com/projects/p/datasets/d/tables/t',
            keys: ['id'],
            fields: [{name: 'id', sql: 'id'}],
          }],
          relationships: [],
          metrics: [],
          actions: [{
            name: 'Close',
            executor:
                {kind: 'mcp', mcp: {server: '//x/mcpServers/s', tool: 't'}},
            parameters: [],
            customExtensions: [{vendorName: 'DBT', data: {meta: 1}}],
          }],
        };

        const {yaml: text, warnings} = serializeModel(model);

        expect(warnings).toEqual([
          `action 'Close': 1 nonportable_extension(s) have no representation under '0.3.0.dev0/google' and are not serialized`,
        ]);
        expect(text).not.toContain('nonportable_extensions');
      });
});


describe('serialize flags loader-invalid reconstructions', () => {
  test('a model with no entities warns in the words of its flavor', () => {
    for (const [version, none, one] of [
           ['0.3.0.dev0/google', 'entities', 'an entity'],
           ['0.3.0.dev0', 'datasets', 'a dataset'],
         ] as const) {
      const model: SemanticModel =
          {name: 'empty', version, entities: [], relationships: [], metrics: []};
      expect(serializeModel(model).warnings).toContain(
          `model 'empty': no ${none}; the document requires at least one ` +
          `and will not load until ${one} is present.`);
    }
  });

  test('a field with no expression warns that it reloads unbound in Google flavor', () => {
    const model: SemanticModel = {
      name: 'm',
      version: '0.3.0.dev0/google',
      entities: [{
        name: 'orders',
        dataSource: 'p.d.t',
        authoredSource: 'bigquery.googleapis.com/projects/p/datasets/d/tables/t',
        keys: [],
        fields: [{name: 'orphan'}],
      }],
      relationships: [],
      metrics: [],
    };
    const {warnings} = serializeModel(model);
    expect(warnings).toEqual([
      `field 'orphan': no expression; it reloads as an unbound field.`,
    ]);
  });

  test('a metric with no expression warns that one is required', () => {
    const orphanMetric: Metric = {
      name: 'orphan_metric',
      expression: undefined as unknown as string,
    };
    const model: SemanticModel = {
      name: 'm',
      version: '0.3.0.dev0/google',
      entities: [{
        name: 'orders',
        dataSource: 'p.d.t',
        authoredSource: 'bigquery.googleapis.com/projects/p/datasets/d/tables/t',
        keys: ['id'],
        fields: [{name: 'id', sql: 'id'}],
      }],
      relationships: [],
      metrics: [orphanMetric],
    };

    const {warnings} = serializeModel(model);

    expect(warnings).toEqual([
      `metric 'orphan_metric': no expression; the loader requires one per metric and the document will not load until it is set.`,
    ]);
  });

  test('a non-abstract entity with no source warns it will not reload', () => {
    // A lossy pull can drop an entity's binding without marking it abstract;
    // the loader requires a source unless abstract, so flag it at write time.
    const model: SemanticModel = {
      name: 'm',
      version: '0.3.0.dev0/google',
      entities: [{
        name: 'orphanEntity',
        dataSource: '',
        keys: ['id'],
        fields: [{name: 'id', sql: 'id'}],
      }],
      relationships: [],
      metrics: [],
    };
    const {warnings} = serializeModel(model);
    expect(warnings).toEqual([
      `entity 'orphanEntity' has no source and is not abstract; the serialized document will not reload until a source is set`,
    ]);
  });

  test(
      'suppresses missing-source and missing-expression warnings when logical',
      () => {
        const model: SemanticModel = {
          name: 'm',
          version: '0.3.0.dev0/google',
          entities: [{
            name: 'logicalEntity',
            dataSource: '',
            keys: [],
            fields: [{name: 'logicalField'}],
          }],
          relationships: [],
          metrics: [],
        };

        const {warnings} = serializeModel(model, {logical: true});

        expect(warnings).toEqual([]);
      });

  test('omits imported dialect colliding with canonical or unallowed in 0.3.0', () => {
    const model: SemanticModel = {
      name: 'm',
      version: '0.3.0.dev0/google',
      entities: [{
        name: 'orders',
        dataSource: 'p.d.t',
        authoredSource: 'bigquery.googleapis.com/projects/p/datasets/d/tables/t',
        keys: [],
        fields: [
          {
            name: 'amt',
            expression: 'amt',
            importedExpression: 'AMT',
            importedDialect: 'BIGQUERY',
          },
          {
            name: 'unknown_dialect',
            expression: 'id',
            importedExpression: 'ID',
            importedDialect: 'IMPORTED',
          },
          {
            name: 'ossie_in_nonportable',
            expression: 'code',
            importedExpression: 'code',
            importedDialect: 'OSSIE_SQL_2026',
          },
        ],
      }],
      relationships: [],
      metrics: [],
    };

    const doc = modelDocument(model);
    const fields = doc.entities[0].fields;

    const allowed: ReadonlySet<string> = new Set(ALLOWED_DIALECTS_0_3);
    for (const f of fields) {
      const labels = f.expression.nonportable_dialects.map(
          (d: {dialect: string}) => d.dialect);
      expect(labels).toEqual(['BIGQUERY']);
      expect(labels.every((l: string) => allowed.has(l))).toBe(true);
    }
  });
});


// Golden corpus: exact serialized YAML for a small corpus so reviewers can
// inspect each fixture beside its golden file.
//
// Regenerate after an intentional serializer change:
//   UPDATE_GOLDENS=1 npx bun test ./tests/libts/semantic/osi_converter.test.ts
const GOLDEN_CORPUS = [
  'sales_bq_graph_target.yaml',
  'star_orders_customer.yaml',
  'tpcds_date_edge.yaml',
  // Carries actions and constraints, showing semantic-action and
  // semantic-constraint serialization.
  'actions_place_order.yaml',
];

function expectGolden(actual: string, golden: string): void {
  if (process.env.UPDATE_GOLDENS) {
    fs.writeFileSync(golden, actual);
    return;
  }
  if (!fs.existsSync(golden)) {
    throw new Error(
        `missing golden ${path.basename(golden)}: run UPDATE_GOLDENS=1 to create it`);
  }
  expect(actual).toBe(fs.readFileSync(golden, 'utf8'));
}

describe(
    'golden 0.3.0 OSI document: each corpus fixture serializes to its exact YAML',
    () => {
      for (const fixture of GOLDEN_CORPUS) {
        test(fixture, async () => {
          const text =
              fs.readFileSync(path.join(OSSIE03_FIXTURES, fixture), 'utf8');
          const loaded = loadModels(text);
          expect(loaded.warnings).toEqual([]);
          const serialized = loaded.models.map(m => serializeModel(m));
          const actual = serialized.map(s => s.yaml).join('---\n');
          const warnings = serialized.flatMap(s => s.warnings);
          const reloaded = loadModels(actual).models;
          expect(warnings).toEqual([]);
          expectGolden(
              actual,
              path.join(FIXTURES, fixture.replace(/\.yaml$/, '.osi03.golden.yaml')));
          expect(reloaded).toEqual(loaded.models);

          // Each 0.3.0 corpus fixture and its serialized golden pass push's
          // local checks with zero errors and zero warnings.
          for (const content of [text, actual]) {
            const docs = [{name: fixture, text: content}];
            const checkWarnings: string[] = [];
            const checkedLoad = loadSemanticModels(docs, {bindingOptional: true});
            expect(checkedLoad.error).toBeUndefined();
            expect(checkedLoad.warnings).toEqual([]);
            const res = await localChecks(
                {
                  docs,
                  loaded: checkedLoad,
                  models: checkedLoad.models,
                  profileDocs: () => [],
                  declaredBy: () => [],
                  load: {},
                },
                w => checkWarnings.push(w));
            expect('errors' in res ? res.errors : []).toEqual([]);
            expect(checkWarnings).toEqual([]);
          }
        });
      }
    });


describe(
    '0.3.0 fixtures round-trip in both flavors and validate against their schemas',
    () => {
      // Asserts that no field or metric expression in a 0.3.0 model or profile
      // document (including profiles inside a vanilla GOOGLE block) is a bare string.
      const assertNoBareExpressions = (doc: any) => {
        const checkContainer = (c: any) => {
          for (const e of [...(c?.entities ?? []), ...(c?.datasets ?? [])]) {
            for (const f of e?.fields ?? []) {
              if (f?.expression !== undefined) {
                expect(f.expression !== null && typeof f.expression === 'object').toBe(true);
              }
            }
          }
          for (const m of c?.metrics ?? []) {
            if (m?.expression !== undefined) {
              expect(m.expression !== null && typeof m.expression === 'object').toBe(true);
            }
          }
        };
        checkContainer(doc);
        for (const ext of doc?.nonportable_extensions ?? []) {
          if (ext?.vendor_name === 'GOOGLE') {
            for (const p of ext?.data?.profiles ?? []) checkContainer(p);
          }
        }
      };

      const load03 = (file: string, profileFile?: string) => {
        const text = fs.readFileSync(path.join(FIXTURES, file), 'utf8');
        const model = loadModels(text).models[0];
        const profiles = profileFile ?
            [loadProfileFile(
                fs.readFileSync(path.join(FIXTURES, profileFile), 'utf8'),
                'prod')] :
            googleBlockProfiles(text);
        return {model, profiles};
      };

      const CASES = [
        ['ossie03/sales.yaml', 'ossie03/sales.profile.prod.yaml'],
        ['ossie03/sales_vanilla.yaml', undefined],
      ] as const;

      for (const [fixture, profileFile] of CASES) {
        for (const flavor of ['google', 'ossie'] as const) {
          test(`${fixture} serializes to ${flavor} 0.3.0, validates, and reloads`, async () => {
            const {model, profiles} = load03(fixture, profileFile);
            const targetVersion = writtenVersion(flavor);
            const {files, warnings} = serializeModelFiles(
                {...model, version: targetVersion, profiles});
            expect(warnings).toEqual([]);
            expect(files).toHaveLength(flavor === 'google' ? 2 : 1);

            const parsedModel = yaml.parse(files[0].content);
            assertNoBareExpressions(parsedModel);
            expectValid03Schema(
                flavor === 'google' ? validateGoogle03 : validateVanilla03,
                parsedModel, `${fixture} to ${flavor} (${files[0].fileName})`);

            const reloaded = loadModels(files[0].content).models;
            expect(reloaded).toHaveLength(1);
            const expectedModel: SemanticModel = {...model, version: targetVersion};
            if (flavor === 'ossie') {
              expectedModel.profiles = profiles;
            } else {
              delete expectedModel.profiles;
            }
            expect(reloaded[0]).toEqual(expectedModel);

            if (flavor === 'google') {
              const profileDoc = yaml.parse(files[1].content);
              assertNoBareExpressions(profileDoc);
              expectValid03Schema(
                  validateProfile03, profileDoc,
                  `${fixture} to ${flavor} (${files[1].fileName})`);
              const reloadedProfile = loadProfileFile(files[1].content, 'prod');
              expect([reloadedProfile]).toEqual(profiles);
            } else {
              const reloadedProfiles = googleBlockProfiles(files[0].content);
              expect(reloadedProfiles).toEqual(profiles);
            }

            // Every emitted 0.3.0 file set also passes push's local checks cleanly.
            const docs = [{name: files[0].fileName, text: files[0].content}];
            const profileDocs = () => flavor === 'google' ?
                [{name: 'prod', text: files[1].content, fileName: files[1].fileName}] :
                [];
            const checkWarnings: string[] = [];
            const loaded = loadSemanticModels(docs, {bindingOptional: true});
            expect(loaded.error).toBeUndefined();
            const withProfiles = withProfileFiles(loaded.models[0], profileDocs);
            expect('errors' in withProfiles ? withProfiles.errors : []).toEqual([]);
            const res = await localChecks(
                {
                  docs, loaded,
                  models: 'model' in withProfiles ?
                      [{document: files[0].fileName, model: withProfiles.model}] :
                      [],
                  profileDocs, declaredBy: d => declaredProfiles(d, profileDocs()), load: {},
                },
                w => checkWarnings.push(w));
            const catalogModel =
                'model' in withProfiles ? withProfiles.model : reloaded[0];
            expect('errors' in res ? res.errors : []).toEqual([]);
            expect('plans' in res ? res.plans.length : 0).toBe(1);
            expect(checkWarnings).toEqual([]);

            // Push's catalog leg takes the model (with profiles attached). It
            // stores the model's DBT block in semantic-extensions as JSON text
            // and leaves a vanilla file's GOOGLE block out.
            const catalogOpts = {project: 'p', location: 'us', entryGroup: 'g'};
            const catalog = checkCatalogAspects(
                [{document: files[0].fileName, model: catalogModel}],
                catalogOpts);
            expect(catalog.error).toBeUndefined();
            const entries =
                generateCatalogResources(catalogModel, catalogOpts).entries;
            const modelEntry = entries.find(e => e.name.endsWith(`/entries/${model.name}`));
            expect(modelEntry?.aspects?.['dataplex-types.global.semantic-extensions']
                       ?.data)
                .toEqual({
                  customExtensions: [{
                    vendorName: 'DBT',
                    data: '{"owner":"analytics","tags":["core",1]}',
                  }],
                });
            if (fixture === 'ossie03/sales.yaml') {
              const ordersEntry = entries.find(
                  e => e.name.endsWith(`/entries/${model.name}/entities/orders`));
              expect(ordersEntry?.aspects?.['dataplex-types.global.semantic-extensions@Schema.amount']
                         ?.data)
                  .toEqual({
                    customExtensions: [{
                      vendorName: 'DBT',
                      data: '{"column":"amount","verified":true}',
                    }],
                  });
            }
          });
        }
      }
    });


describe('a projection is only emitted when it will supply a type', () => {
  test('a field carrying no datatype falls back and warns', () => {
    // Emitting a projection against an untyped field would drop the resolved
    // parameter type on reload, so the serializer falls back and warns.
    const model: SemanticModel = {
      name: 'm',
      version: '0.3.0.dev0/google',
      entities: [{
        name: 'Order',
        dataSource: 'p.d.o',
        authoredSource: 'bigquery.googleapis.com/projects/p/datasets/d/tables/o',
        keys: ['key'],
        fields: [{name: 'key', sql: 'key'}],
      }],
      relationships: [],
      metrics: [],
      actions: [{
        name: 'Close',
        executor: {kind: 'mcp', mcp: {server: '//x/mcpServers/s', tool: 't'}},
        parameters: [{name: 'order', concept: 'Order', field: 'key'}],
      }],
    };
    const warnings: string[] = [];
    const doc = modelDocument(model, warnings) as any;
    const param = doc.actions[0].parameters[0];
    expect(param.concept).toBeUndefined();
    expect(param.field).toBeUndefined();
    expect(warnings.some(
               w => w.includes('parameter \'order\'') &&
                   w.includes('no resolved datatype')))
        .toBe(true);
  });

  test('a field carrying a datatype still emits as a projection', () => {
    const model: SemanticModel = {
      name: 'm',
      version: '0.3.0.dev0/google',
      entities: [{
        name: 'Order',
        dataSource: 'p.d.o',
        authoredSource: 'bigquery.googleapis.com/projects/p/datasets/d/tables/o',
        keys: ['key'],
        fields: [{name: 'key', type: 'String', sql: 'key'}],
      }],
      relationships: [],
      metrics: [],
      actions: [{
        name: 'Close',
        executor: {kind: 'mcp', mcp: {server: '//x/mcpServers/s', tool: 't'}},
        parameters: [
          {name: 'order', concept: 'Order', field: 'key', type: 'String'}
        ],
      }],
    };
    const warnings: string[] = [];
    const doc = modelDocument(model, warnings) as any;
    const param = doc.actions[0].parameters[0];
    expect(param.concept).toBe('Order');
    expect(param.field).toBe('key');
    expect(param.type).toBeUndefined();
    expect(warnings.some(w => w.includes('parameter \'order\''))).toBe(false);
  });

  const projectionModel =
      (entity: Partial<Entity>,
       parameters: ActionParameter[]): SemanticModel => ({
        name: 'm',
        version: '0.3.0.dev0/google',
        entities: [{
          name: 'Order',
          dataSource: 'p.d.o',
          authoredSource:
              'bigquery.googleapis.com/projects/p/datasets/d/tables/o',
          keys: ['key'],
          fields: [{name: 'key', type: 'String', sql: 'key'}],
          ...entity,
        }],
        relationships: [],
        metrics: [],
        actions: [{
          name: 'Close',
          executor: {kind: 'mcp', mcp: {server: '//x/mcpServers/s', tool: 't'}},
          parameters,
        }],
      });

  test('falls back when a projected field carries datatype Opaque', () => {
    const model = projectionModel(
        {fields: [{name: 'key', type: 'Opaque', sql: 'key'}]}, [
          {name: 'fallback', concept: 'Order', field: 'key', type: 'String'},
          {name: 'opaque', concept: 'Order', field: 'key', type: 'Opaque'},
        ]);
    const warnings: string[] = [];

    const doc = modelDocument(model, warnings);
    const [withFallback, withOpaque] = doc.actions[0].parameters;

    expect(withFallback.concept).toBeUndefined();
    expect(withFallback.field).toBeUndefined();
    expect(withFallback.type).toBe('String');
    expect(withOpaque.concept).toBeUndefined();
    expect(withOpaque.field).toBeUndefined();
    expect(withOpaque.type).toBe('Opaque');
    expect(doc.entities[0].fields[0].datatype).toBeUndefined();
    expect(warnings.some(w => w.includes('parameter \'fallback\'')))
        .toBe(false);
    expect(warnings.some(w => w.includes('parameter \'opaque\''))).toBe(false);
  });

  test('keeps a standalone parameter typed Opaque', () => {
    const model = projectionModel(
        {
          fields: [{
            name: 'key',
            type: 'String',
            sql: 'key',
            expression: 'key',
            dialects: [{dialect: 'ANSI_SQL', expression: 'key'}],
            stringForm: false,
          }],
        },
        [{name: 'payload', type: 'Opaque', required: true}]);
    const {entries} = generateCatalogResources(model, {
      project: 'p',
      location: 'us',
      entryGroup: 'eg',
    });
    const rebuilt = modelsFromCatalogResources(entries).models[0];

    const {yaml: text, warnings} = serializeModel(rebuilt);
    const reloaded = loadModels(text).models[0];

    expect(warnings).toEqual([]);
    expect(reloaded.actions?.[0].parameters?.[0]).toEqual({
      name: 'payload',
      type: 'Opaque',
      required: true,
    });
  });

  test(
      'keeps projections as authored when inheritance fails to resolve', () => {
        const model = projectionModel({extends: ['MissingSuper']}, [
          {name: 'order', concept: 'Order', field: 'key', type: 'String'},
        ]);
        const warnings: string[] = [];

        const doc = modelDocument(model, warnings);
        const param = doc.actions[0].parameters[0];

        expect(param.concept).toBe('Order');
        expect(param.field).toBe('key');
        expect(param.type).toBeUndefined();
      });
});


describe('dual-flavor 0.3.0 model serialization', () => {
  const idField: Field = {name: 'id', sql: 'id'};
  const baseOrders: Entity = {
    name: 'orders',
    dataSource: 'p.d.orders',
    authoredSource: 'bigquery.googleapis.com/projects/p/datasets/d/tables/orders',
    keys: ['id'],
    fields: [idField],
  };
  const emptyModel: SemanticModel = {
    name: 'm',
    version: '0.3.0.dev0/google',
    entities: [],
    relationships: [],
    metrics: [],
  };

  test('selects output format from model.version', () => {
    const {version: _, ...withoutVersion} = emptyModel;
    const base: SemanticModel = {...withoutVersion, entities: [baseOrders]};

    const fromUndefined = modelDocument(base);
    const fromGoogle = modelDocument({...base, version: '0.3.0.dev0/google'});
    const fromVanilla = modelDocument({...base, version: '0.3.0.dev0'});

    expect(fromUndefined.version).toBe('0.3.0.dev0/google');
    expect(fromUndefined.semantic_model).toBeUndefined();
    expect(fromUndefined.entities).toBeDefined();
    expect(fromUndefined.datasets).toBeUndefined();
    expect(fromGoogle.version).toBe('0.3.0.dev0/google');
    expect(fromGoogle.semantic_model).toBeUndefined();
    expect(fromGoogle.entities).toBeDefined();
    expect(fromGoogle.datasets).toBeUndefined();
    expect(fromVanilla.version).toBe('0.3.0.dev0');
    expect(fromVanilla.semantic_model).toBeUndefined();
    expect(fromVanilla.datasets).toBeDefined();
    expect(fromVanilla.entities).toBeUndefined();
  });

  test('never emits bare string expressions in 0.3.0 even when stringForm is set', () => {
    const entity: Entity = {
      ...baseOrders,
      fields: [
        {
          ...idField,
          sql: undefined,
          expression: 'id',
          stringForm: true,
          dialects: [{dialect: 'ANSI_SQL', expression: 'id'}],
        },
        {name: 'doubled', expression: 'amount * 2', stringForm: true},
      ],
    };
    const base: SemanticModel = {...emptyModel, entities: [entity]};

    const googleDoc = modelDocument({...base, version: '0.3.0.dev0/google'});
    const vanillaDoc = modelDocument({...base, version: '0.3.0.dev0'});

    for (const table of [googleDoc.entities[0], vanillaDoc.datasets[0]]) {
      expect(table.fields[0].expression).toEqual({
        nonportable_dialects: [{dialect: 'ANSI_SQL', expression: 'id'}],
      });
      expect(table.fields[1].expression).toEqual({
        nonportable_dialects: [{dialect: 'ANSI_SQL', expression: 'amount * 2'}],
      });
    }
  });

  for (const version of ['0.3.0.dev0/google', '0.3.0.dev0'] as const) {
    test(
        `preserves dialect order, filters unallowed labels, and avoids BIGQUERY fallback in ${version}`,
        () => {
          const badDialect = 'ORACLE' as unknown as SqlDialect;
          const mixedMetric: Metric = {
            name: 'total',
            expression: 'SUM(orders.x)',
            dialects: [
              {dialect: 'POSTGRES', expression: 'SUM(orders.x)'},
              {dialect: badDialect, expression: 'SUM(orders.x)'},
              {dialect: 'OSSIE_SQL_2026', expression: 'SUM(orders.x)'},
              {dialect: 'ANSI_SQL', expression: 'SUM(orders.x)'},
            ],
          };
          const sqlWithBadDialects: Metric = {
            name: 'sql_kept',
            sql: 'COUNT(orders.id)',
            expression: 'COUNT(orders.id)',
            dialects: [{dialect: badDialect, expression: 'COUNT(orders.id)'}],
          };
          const allUnallowedNoSql: Metric = {
            name: 'no_fallback',
            expression: 'COUNT(orders.id)',
            dialects: [{dialect: badDialect, expression: 'COUNT(orders.id)'}],
          };
          const model: SemanticModel = {
            ...emptyModel,
            version,
            entities: [{
              ...baseOrders,
              fields: [idField, {name: 'x', sql: 'x'}],
            }],
            metrics: [mixedMetric, sqlWithBadDialects, allUnallowedNoSql],
          };

          const warnings: string[] = [];
          const doc = modelDocument(model, warnings);

          expect(doc.metrics[0].expression).toEqual({
            nonportable_dialects: [
              {dialect: 'POSTGRES', expression: 'SUM(orders.x)'},
              {dialect: 'ANSI_SQL', expression: 'SUM(orders.x)'},
            ],
          });
          expect(doc.metrics[1].expression).toEqual({sql: 'COUNT(orders.id)'});
          expect(doc.metrics[2].expression).toBeUndefined();
          expect(warnings).toEqual([
            `metric 'total': expression in dialect 'ORACLE' is not a dialect the loader accepts and is not serialized`,
            `metric 'total': expression in dialect 'OSSIE_SQL_2026' is not a dialect the loader accepts and is not serialized`,
            `metric 'sql_kept': expression in dialect 'ORACLE' is not a dialect the loader accepts and is not serialized`,
            `metric 'no_fallback': expression in dialect 'ORACLE' is not a dialect the loader accepts and is not serialized`,
            `metric 'no_fallback': no expression; the loader requires one per metric and the document will not load until it is set.`,
          ]);
        });
  }

  test('formats ai_context additionalProperties per flavor', () => {
    const modelWithAi =
        (aiContext: SemanticModel['aiContext'],
         version: SemanticModel['version'] = '0.3.0.dev0/google'):
            SemanticModel => ({
              ...emptyModel,
              version,
              entities: [baseOrders],
              aiContext,
            });
    const both = modelWithAi({
      instructions: 'use carefully',
      additionalProperties: {team: 'analytics', empty: undefined},
    });
    const customOnly =
        modelWithAi({additionalProperties: {owner: 'data-team'}});
    const onlyUndefined = modelWithAi(
        {instructions: 'only', additionalProperties: {x: undefined}});
    const emptyContext = modelWithAi({additionalProperties: {x: undefined}});

    const googleDoc = modelDocument({...both, version: '0.3.0.dev0/google'});
    const vanillaDoc = modelDocument({...both, version: '0.3.0.dev0'});
    const customGoogle =
        modelDocument({...customOnly, version: '0.3.0.dev0/google'});
    const customVanilla = modelDocument({...customOnly, version: '0.3.0.dev0'});
    const onlyUndefinedDoc = modelDocument(onlyUndefined);
    const emptyContextDoc = modelDocument(emptyContext);

    expect(googleDoc.ai_context).toEqual({
      instructions: 'use carefully',
      custom: {team: 'analytics'},
    });
    expect(vanillaDoc.ai_context).toEqual({
      instructions: 'use carefully',
      team: 'analytics',
    });
    expect(customGoogle.ai_context).toEqual({custom: {owner: 'data-team'}});
    expect(customVanilla.ai_context).toEqual({owner: 'data-team'});
    expect(onlyUndefinedDoc.ai_context).toEqual({instructions: 'only'});
    expect(emptyContextDoc.ai_context).toBeUndefined();
  });

  test(
      'emits metric entity from authoredEntity natively in 0.3.0.dev0/google and in a GOOGLE block in 0.3.0.dev0',
      () => {
        const model: SemanticModel = {
          ...emptyModel,
          entities: [{
            ...baseOrders,
            fields: [idField, {name: 'amt', sql: 'amt'}],
          }],
          metrics: [
            {
              name: 'authored',
              entity: 'orders',
              authoredEntity: 'orders',
              sql: 'SUM(orders.amt)',
            },
            {name: 'derived', entity: 'orders', sql: 'SUM(orders.amt)'},
          ],
        };

        const googleDoc =
            modelDocument({...model, version: '0.3.0.dev0/google'});
        const vanillaDoc = modelDocument({...model, version: '0.3.0.dev0'});

        expect(googleDoc.metrics[0].entity).toBe('orders');
        expect(googleDoc.metrics[1].entity).toBeUndefined();
        expect(vanillaDoc.metrics[0].entity).toBeUndefined();
        expect(vanillaDoc.metrics[0].nonportable_extensions).toEqual([
          {vendor_name: 'GOOGLE', data: {entity: 'orders'}},
        ]);
        expect(vanillaDoc.metrics[1].entity).toBeUndefined();
        expect(vanillaDoc.metrics[1].nonportable_extensions).toBeUndefined();
      });

  test(
      'omits Google-only native keys under 0.3.0.dev0 and warns on missing source',
      () => {
        const target =
            'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';
        const model: SemanticModel = {
          ...emptyModel,
          version: '0.3.0.dev0',
          deployments: [{name: 'prod', target}],
          entities: [
            {
              ...baseOrders,
              name: 'base',
              dataSource: '',
              authoredSource: undefined,
              abstract: true,
            },
            {...baseOrders, extends: ['base']},
          ],
          relationships: [{
            name: 'rel',
            source: {entity: 'orders', columns: ['id']},
            destination: {entity: 'base', columns: ['id']},
            description: 'rel desc',
          }],
          actions: [{
            name: 'act',
            executor:
                {kind: 'mcp', mcp: {server: '//x/mcpServers/s', tool: 't'}},
            parameters: [],
          }],
          constraints: [{
            name: 'con',
            judgment: 'orders.id is valid',
            onViolation: 'reject',
          }],
        };
        const warnings: string[] = [];

        const doc = modelDocument(model, warnings);

        expect(doc.deployments).toBeUndefined();
        expect(doc.actions).toBeUndefined();
        expect(doc.constraints).toBeUndefined();
        expect(doc.datasets[0].abstract).toBeUndefined();
        expect(doc.datasets[0].source).toBeUndefined();
        expect(doc.datasets[1].extends).toBeUndefined();
        expect(doc.relationships[0].description).toBeUndefined();
        expect(doc.nonportable_extensions).toEqual([
          {vendor_name: 'GOOGLE', data: {deployments: [{name: 'prod', target}]}},
        ]);
        expect(doc.datasets[1].nonportable_extensions).toEqual([
          {vendor_name: 'GOOGLE', data: {extends: ['base']}},
        ]);
        expect(doc.relationships[0].nonportable_extensions).toEqual([
          {vendor_name: 'GOOGLE', data: {description: 'rel desc'}},
        ]);
        expect(warnings.some(w => w.includes('dataset \'base\' has no source')))
            .toBe(true);
      });

  for (const version of ['0.3.0.dev0/google', '0.3.0.dev0'] as const) {
    test(`omits datatype Opaque on fields and metrics in ${version}`, () => {
      const model: SemanticModel = {
        ...emptyModel,
        version,
        entities: [{
          ...baseOrders,
          fields: [
            {...idField, type: 'String'},
            {name: 'payload', type: 'Opaque', sql: 'payload'},
          ],
        }],
        metrics: [{name: 'm1', type: 'Opaque', sql: 'COUNT(orders.id)'}],
      };

      const doc = modelDocument(model);
      const list = doc.entities ?? doc.datasets;

      expect(list[0].fields[0].datatype).toBe('String');
      expect(list[0].fields[1].datatype).toBeUndefined();
      expect(doc.metrics[0].datatype).toBeUndefined();
    });
  }

  for (const version of ['0.3.0.dev0/google', '0.3.0.dev0'] as const) {
    test(
        `round-trips nonportable_extensions across all IR levels in ${version}`,
        () => {
          const ext: CustomExtension[] = [
            {vendorName: 'DBT', data: {meta: 'v'}},
          ];
          const typedId: Field = {
            name: 'id',
            type: 'String',
            sql: 'id',
            expression: 'id',
            stringForm: false,
            dialects: [{dialect: 'ANSI_SQL', expression: 'id'}],
          };
          const model: SemanticModel = {
            ...emptyModel,
            version,
            customExtensions: ext,
            entities: [
              {
                ...baseOrders,
                customExtensions: ext,
                fields: [{...typedId, customExtensions: ext}],
                metrics: [{
                  name: 'entity_total',
                  entity: 'orders',
                  sql: 'COUNT(id)',
                  stringForm: false,
                  customExtensions: ext,
                }],
              },
              {
                ...baseOrders,
                name: 'customers',
                dataSource: 'p.d.customers',
                authoredSource:
                    'bigquery.googleapis.com/projects/p/datasets/d/tables/customers',
                fields: [typedId],
              },
            ],
            relationships: [{
              name: 'orders_customer',
              source: {entity: 'orders', columns: ['id']},
              destination: {entity: 'customers', columns: ['id']},
              customExtensions: ext,
            }],
            metrics: [{
              name: 'total',
              entity: 'orders',
              sql: 'COUNT(orders.id)',
              expression: 'COUNT(orders.id)',
              stringForm: false,
              dialects: [
                {dialect: 'ANSI_SQL', expression: 'COUNT(orders.id)'},
              ],
              customExtensions: ext,
            }],
          };

          const serialized = serializeModel(model);
          expect(serialized.warnings).toEqual([]);
          expectValid03Schema(
              version.endsWith('/google') ? validateGoogle03 : validateVanilla03,
              yaml.parse(serialized.yaml));
          const reloaded = loadModels(serialized.yaml).models[0];
          expect(reloaded).toEqual(model);
        });
  }

  test('warns for each Google-only IR construct dropped under 0.3.0.dev0', () => {
    const model: SemanticModel = {
      ...emptyModel,
      version: '0.3.0.dev0',
      deployments: [{
        name: 'prod',
        target: 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g',
      }],
      profiles: [{name: 'prod', entities: [], relationships: []}],
      entities: [{...baseOrders, extends: ['base']}],
      relationships: [{
        name: 'rel',
        source: {entity: 'orders', columns: ['id']},
        destination: {entity: 'orders', columns: ['id']},
        description: 'rel desc',
      }],
      metrics: [{
        name: 'total',
        authoredEntity: 'orders',
        sql: 'COUNT(*)',
      }],
      actions: [{
        name: 'act',
        executor: {kind: 'mcp', mcp: {server: '//x/mcpServers/s', tool: 't'}},
        parameters: [],
      }],
      constraints: [{
        name: 'con',
        judgment: 'orders.id is valid',
        onViolation: 'reject',
      }],
    };

    const {warnings} = serializeModel(model);

    expect(warnings).toEqual([
      `model 'm': 'actions' has no representation under '0.3.0.dev0' and is not serialized`,
      `model 'm': 'constraints' has no representation under '0.3.0.dev0' and is not serialized`,
    ]);
  });

  test('warns that abstract is dropped under 0.3.0.dev0', () => {
    const model: SemanticModel = {
      ...emptyModel,
      version: '0.3.0.dev0',
      entities: [{
        name: 'base',
        dataSource: '',
        abstract: true,
        keys: ['id'],
        fields: [idField],
      }],
    };

    const {warnings} = serializeModel(model);

    expect(warnings).toEqual([
      `dataset 'base' has no source; the serialized document will not reload until a source is set`,
      `dataset 'base': 'abstract' has no representation under '0.3.0.dev0' and is not serialized`,
    ]);
  });

  test(
      'warns on missing source and expression in 0.3.0.dev0 even when logical',
      () => {
        const model: SemanticModel = {
          ...emptyModel,
          version: '0.3.0.dev0',
          entities: [
            {name: 'orders', dataSource: '', keys: [], fields: [{name: 'id'}]}
          ],
        };

        const {warnings} = serializeModel(model, {logical: true});

        expect(warnings).toEqual([
          `dataset 'orders' has no source; the serialized document will not reload until a source is set`,
          `field 'id': no expression; a '0.3.0.dev0' document requires one per field and will not load until it is set.`,
        ]);
      });

  test(
      'does not warn on unbound fields of an abstract entity in 0.3.0.dev0/google',
      () => {
        const model: SemanticModel = {
          ...emptyModel,
          entities: [{
            name: 'base',
            dataSource: '',
            abstract: true,
            keys: [],
            fields: [{name: 'id', type: 'String'}],
          }],
        };

        const {yaml: text, warnings} = serializeModel(model);

        expect(warnings).toEqual([]);
        expect(() => loadModels(text)).not.toThrow();
      });

  test(
      'warns when an imported expression has a dialect outside ALLOWED_DIALECTS_0_3',
      () => {
        const model: SemanticModel = {
          ...emptyModel,
          entities: [{
            ...baseOrders,
            fields: [
              idField,
              {
                name: 'amt',
                expression: 'amt',
                importedExpression: 'AMT',
                importedDialect: 'BIGQUERY',
              },
              {
                name: 'unknown_dialect',
                expression: 'code',
                importedExpression: 'CODE',
                importedDialect: 'IMPORTED',
              },
              {
                name: 'ossie_dialect',
                expression: 'note',
                importedExpression: 'note',
                importedDialect: 'OSSIE_SQL_2026',
              },
            ],
          }],
        };

        const {warnings} = serializeModel(model);

        expect(warnings).toEqual([
          `field 'amt': imported expression in dialect 'BIGQUERY' has the same dialect as the expression and is not serialized`,
          `field 'unknown_dialect': imported expression in dialect 'IMPORTED' is not a dialect the loader accepts and is not serialized`,
          `field 'ossie_dialect': imported expression in dialect 'OSSIE_SQL_2026' is not a dialect the loader accepts and is not serialized`,
        ]);
      });

  test('warns for each expression dropped for its dialect', () => {
    const model: SemanticModel = {
      ...emptyModel,
      entities: [{
        ...baseOrders,
        fields: [
          idField,
          {
            name: 'no_dialect',
            expression: 'a',
            importedExpression: 'A',
          },
          {
            name: 'bad_in_list',
            expression: 'b',
            dialects: [
              {dialect: 'ANSI_SQL', expression: 'b'},
              {dialect: 'ORACLE' as SqlDialect, expression: 'B'},
              {dialect: 'OSSIE_SQL_2026', expression: 'b'},
            ],
          },
        ],
      }],
    };

    const {warnings} = serializeModel(model);

    expect(warnings).toEqual([
      `field 'no_dialect': imported expression has no dialect and is not serialized`,
      `field 'bad_in_list': expression in dialect 'ORACLE' is not a dialect the loader accepts and is not serialized`,
      `field 'bad_in_list': expression in dialect 'OSSIE_SQL_2026' is not a dialect the loader accepts and is not serialized`,
    ]);
  });

  test('warns when a 0.3.0.dev0 relationship has no join columns', () => {
    const model: SemanticModel = {
      ...emptyModel,
      version: '0.3.0.dev0',
      entities: [
        baseOrders,
        {
          ...baseOrders,
          name: 'customers',
          dataSource: 'p.d.customers',
          authoredSource:
              'bigquery.googleapis.com/projects/p/datasets/d/tables/customers',
        },
      ],
      relationships: [{
        name: 'orders_customer',
        source: {entity: 'orders', columns: []},
        destination: {entity: 'customers', columns: []},
      }],
    };

    const {warnings} = serializeModel(model);

    expect(warnings).toEqual([
      `relationship 'orders_customer': no join columns; a '0.3.0.dev0' document requires from_columns and to_columns and will not load until they are set.`,
    ]);
  });

  test('0.3.0.dev0 output drops a field-level GOOGLE block with a warning', () => {
    const google: CustomExtension[] = [
      {vendorName: 'google', data: {label: 'Id'}},
    ];
    const model: SemanticModel = {
      ...emptyModel,
      version: '0.3.0.dev0',
      entities: [{
        ...baseOrders,
        fields: [{
          name: 'id',
          sql: 'id',
          customExtensions: google,
        }],
      }],
    };

    const {yaml: text, warnings} = serializeModel(model);

    expect(() => loadModels(text)).not.toThrow();
    expect(warnings).toEqual([
      `field 'id': 1 GOOGLE nonportable_extension(s) have no representation on a field under '0.3.0.dev0' and are not serialized`,
    ]);
  });

  test('writes an entity source on one line whatever its length', () => {
    const source = 'bigquery.googleapis.com/projects/kc-looker-external/' +
        'datasets/kcmd_loader_live_1105/tables/order items';
    // A custom ai_context member named source folds like any other value.
    const note = 'the finance team owns this table, refreshes it every night and ' +
        'answers questions about it';
    const model: SemanticModel = {
      ...emptyModel,
      entities: [{
        ...baseOrders,
        authoredSource: source,
        aiContext: {additionalProperties: {source: note}},
      }],
    };
    const text = serializeModel(model).yaml;
    expect(text).toContain(`source: ${source}\n`);
    expect(text).not.toContain(note);
  });

  for (const compactFlow of [false, true]) {
    test(
        `quotes YAML 1.1 booleans and dates (compactFlow=${compactFlow})`,
        () => {
          const model: SemanticModel = {
            ...emptyModel,
            aiContext: {
              additionalProperties:
                  {flag: 'yes', toggle: 'on', day: '2001-12-14'},
            },
            entities: [baseOrders],
          };

          const {yaml: text} = serializeModel(model, {compactFlow});
          const parsed = yaml.parse(text, {version: '1.1'});
          const custom = parsed.ai_context.custom;

          expect(custom).toEqual(
              {flag: 'yes', toggle: 'on', day: '2001-12-14'});
        });
  }
});


describe('serializeModelFiles and profile sidecar files', () => {
  const baseEntity: Entity = {
    name: 'orders',
    dataSource: 'p.d.orders',
    authoredSource: 'bigquery.googleapis.com/projects/p/datasets/d/tables/orders',
    keys: ['id'],
    fields: [{name: 'id', sql: 'id'}],
  };

  const vanillaOrders: Entity = {
    name: 'orders',
    dataSource: 'p.d.orders',
    authoredSource: 'bigquery.googleapis.com/projects/p/datasets/d/tables/orders',
    keys: ['id'],
    fields: [{
      name: 'id',
      sql: 'id',
      expression: 'id',
      dialects: [{dialect: 'ANSI_SQL', expression: 'id'}],
      stringForm: false,
    }],
  };

  const prodProfile: ProfileSpec = {
    name: 'prod',
    entities: [
      {
        name: 'orders',
        source: 'bigquery.googleapis.com/projects/prod/datasets/sales/tables/orders',
        primaryKey: ['id'],
        uniqueKeys: [['order_code', 'region']],
        fields: [
          {
            name: 'id',
            sql: 'order_id',
            stringForm: false,
          },
          {
            name: 'total',
            expression: 'SAFE_CAST(total AS FLOAT64)',
            importedExpression: 'TRY_CAST(total AS DOUBLE)',
            importedDialect: 'SNOWFLAKE',
            stringForm: false,
            dialects: [
              {
                dialect: 'BIGQUERY',
                expression: 'SAFE_CAST(total AS FLOAT64)',
              },
              {
                dialect: 'SNOWFLAKE',
                expression: 'TRY_CAST(total AS DOUBLE)',
              },
            ],
          },
        ],
        fieldsExclude: ['internal_note'],
      },
      {name: 'bare', source: 'bigquery.googleapis.com/projects/prod/datasets/sales/tables/bare'},
    ],
    relationships: [
      {
        name: 'orders_customer',
        fromColumns: ['customer_id'],
        toColumns: ['id'],
      },
      {name: 'inherited_rel', fromColumns: [], toColumns: []},
    ],
    metricsExclude: ['draft_revenue', 'debug_count'],
    actions: [
      {
        name: 'CloseMcp',
        executor: {kind: 'mcp', mcp: {server: '//x/mcpServers/s', tool: 't'}},
      },
      {
        name: 'CloseRest',
        executor: {
          kind: 'rest',
          rest: {endpoint: 'https://api.example/x', method: 'POST'}
        },
      },
      {
        name: 'CloseGrpc',
        executor: {kind: 'grpc', grpc: {service: 'OrderSvc', method: 'Close'}},
      },
      {
        name: 'CloseSql',
        executor: {kind: 'sql', sql: {statements: ['DELETE FROM orders']}},
      },
      {name: 'KeepInherited'},
      {name: 'WithdrawExecutor', executor: null},
    ],
  };

  // Omits `source` intentionally to verify `pe.source` omission during
  // `loadProfileFile` round trips.
  const stagingProfile: ProfileSpec = {
    name: 'staging',
    entities: [{
      name: 'orders',
      fields: [],
      fieldsExclude: [],
    }],
    relationships: [],
    metricsExclude: '*',
    actions: [],
  };

  const minimalProfile: ProfileSpec = {
    name: 'minimal',
    entities: [],
    relationships: [],
  };

  // `metrics_exclude: []` is the one empty list `stagingProfile` cannot carry,
  // since it states "*".
  const noneExcludedProfile: ProfileSpec = {
    name: 'noneexcluded',
    entities: [],
    relationships: [],
    metricsExclude: [],
  };

  test(
      'emits the model file and one sidecar file per profile in Google flavor',
      () => {
        const model: SemanticModel = {
          name: 'retail',
          version: '0.3.0.dev0/google',
          entities: [baseEntity],
          relationships: [],
          metrics: [],
          profiles: [prodProfile, stagingProfile],
        };

        const result = serializeModelFiles(model);
        const single = serializeModel(model);
        const compactResult = serializeModelFiles(model, {compactFlow: true});

        expect(result.files.map(f => f.fileName)).toEqual([
          'retail.yaml',
          'retail.profile.prod.yaml',
          'retail.profile.staging.yaml',
        ]);
        expect(single.yaml).toBe(result.files[0].content);
        expect(single.warnings).toEqual(result.warnings);
        expect(compactResult.files[1].content)
            .toContain('primary_key: [id]');
        expect(loadProfileFile(compactResult.files[1].content, 'prod'))
            .toEqual(prodProfile);
      });

  test('omits profile sidecar files under 0.3.0.dev0', () => {
    const model: SemanticModel = {
      name: 'retail',
      version: '0.3.0.dev0',
      entities: [vanillaOrders],
      relationships: [],
      metrics: [],
      profiles: [prodProfile, stagingProfile],
    };

    const result = serializeModelFiles(model);

    expect(result.files.map(f => f.fileName)).toEqual(['retail.yaml']);
    expect(result.warnings).toEqual([]);
    const [reloaded] = loadModels(result.files[0].content).models;
    expect(reloaded.profiles).toEqual([prodProfile, stagingProfile]);
  });

  // Round trip of an authored vanilla 0.3.0.dev0 document carrying GOOGLE
  // mapping blocks at all four levels beside third-party extensions.
  test(
      'round-trips authored vanilla 0.3.0 YAML with GOOGLE blocks at all four levels and third-party extensions',
      () => {
        const authoredYaml = [
          'version: "0.3.0.dev0"',
          'name: retail',
          'nonportable_extensions:',
          '  - vendor_name: ACME',
          '    data:',
          '      model_meta: true',
          '  - vendor_name: GOOGLE',
          '    data:',
          '      deployments:',
          '        - name: prod_bq',
          '          target: bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g',
          '          profile: prod',
          '      profiles:',
          '        - name: prod',
          '          entities:',
          '            - name: orders',
          '              source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders_prod',
          '              fields:',
          '                - name: id',
          '                  expression:',
          '                    sql: order_id',
          'datasets:',
          '  - name: orders',
          '    source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders',
          '    primary_key: [id]',
          '    fields:',
          '      - name: id',
          '        expression:',
          '          nonportable_dialects:',
          '            - dialect: ANSI_SQL',
          '              expression: id',
          '  - name: vip_orders',
          '    source: bigquery.googleapis.com/projects/p/datasets/d/tables/vip_orders',
          '    primary_key: [id]',
          '    nonportable_extensions:',
          '      - vendor_name: GOOGLE',
          '        data:',
          '          extends: [orders]',
          '      - vendor_name: ACME',
          '        data:',
          '          entity_meta: 1',
          '    fields:',
          '      - name: id',
          '        expression:',
          '          sql: id',
          '      - name: amt',
          '        expression:',
          '          nonportable_dialects:',
          '            - dialect: ANSI_SQL',
          '              expression: amt',
          'relationships:',
          '  - name: vip_to_order',
          '    from: vip_orders',
          '    to: orders',
          '    from_columns: [id]',
          '    to_columns: [id]',
          '    nonportable_extensions:',
          '      - vendor_name: ACME',
          '        data:',
          '          rel_meta: 2',
          '      - vendor_name: GOOGLE',
          '        data:',
          '          description: VIP order to base order',
          'metrics:',
          '  - name: vip_spend',
          '    expression:',
          '      nonportable_dialects:',
          '        - dialect: ANSI_SQL',
          '          expression: SUM(vip_orders.amt) / COUNT(orders.id)',
          '    nonportable_extensions:',
          '      - vendor_name: ACME',
          '        data:',
          '          metric_meta: 3',
          '      - vendor_name: GOOGLE',
          '        data:',
          '          entity: vip_orders',
        ].join('\n');

        const [loaded] = loadModels(authoredYaml).models;
        const {files, warnings} = serializeModelFiles(loaded);

        expect(warnings).toEqual([]);
        expect(files.map(f => f.fileName)).toEqual(['retail.yaml']);
        expectValid03Schema(validateVanilla03, yaml.parse(files[0].content));
        const [reloaded] = loadModels(files[0].content).models;
        expect(reloaded).toEqual(loaded);
        expect(serializeModel(reloaded).yaml).toBe(files[0].content);
      });

  // Each block-placed construct lands in a GOOGLE mapping block on its owning
  // object after third-party blocks, and empty or inferred values emit none.
  test(
      'emits exact GOOGLE block structure at all four levels and omits empty or inferred blocks',
      () => {
        const profiles =
            [prodProfile, stagingProfile, minimalProfile, noneExcludedProfile];
        const bqTarget =
            'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';
        const spTarget =
            'spanner.googleapis.com/projects/p/instances/i/databases/d/graphs/g';
        const vipOrders: Entity = {
          name: 'vip_orders',
          dataSource: 'p.d.vip_orders',
          authoredSource: 'bigquery.googleapis.com/projects/p/datasets/d/tables/vip_orders',
          extends: ['orders'],
          keys: ['id'],
          fields: [{
            name: 'id',
            sql: 'id',
            expression: 'id',
            dialects: [{dialect: 'ANSI_SQL', expression: 'id'}],
            stringForm: false,
          }],
          customExtensions: [{vendorName: 'ACME', data: {entity_meta: 1}}],
        };
        const model: SemanticModel = {
          name: 'retail',
          version: '0.3.0.dev0',
          deployments: [
            {name: 'prod_bq', target: bqTarget, profile: 'prod'},
            {name: 'staging_sp', target: spTarget},
          ],
          profiles,
          customExtensions: [{vendorName: 'ACME', data: {model_meta: true}}],
          entities: [vanillaOrders, vipOrders],
          relationships: [{
            name: 'vip_to_order',
            source: {entity: 'vip_orders', columns: ['id']},
            destination: {entity: 'orders', columns: ['id']},
            description: 'VIP order to base order',
            customExtensions: [{vendorName: 'ACME', data: {rel_meta: 2}}],
          }],
          metrics: [
            {
              name: 'vip_count',
              authoredEntity: 'vip_orders',
              entity: 'vip_orders',
              sql: 'COUNT(*)',
              expression: 'COUNT(*)',
              dialects: [{dialect: 'ANSI_SQL', expression: 'COUNT(*)'}],
              stringForm: false,
              customExtensions:
                  [{vendorName: 'ACME', data: {metric_meta: 3}}],
            },
            {
              // Inferred entity (no authoredEntity) must not emit a GOOGLE block.
              name: 'order_count',
              entity: 'orders',
              sql: 'COUNT(orders.id)',
              expression: 'COUNT(orders.id)',
              dialects: [{dialect: 'ANSI_SQL', expression: 'COUNT(orders.id)'}],
              stringForm: false,
            },
          ],
        };

        const doc = modelDocument(model);

        expect(doc.nonportable_extensions).toEqual([
          {vendor_name: 'ACME', data: {model_meta: true}},
          {
            vendor_name: 'GOOGLE',
            data: {
              profiles:
                  serializeModelFiles({...model, version: '0.3.0.dev0/google'})
                      .files.slice(1)
                      .map(f => yaml.parse(f.content)),
              deployments: model.deployments,
            },
          },
        ]);
        expect(doc.datasets[0].nonportable_extensions).toBeUndefined();
        expect(doc.datasets[1].nonportable_extensions).toEqual([
          {vendor_name: 'ACME', data: {entity_meta: 1}},
          {vendor_name: 'GOOGLE', data: {extends: ['orders']}},
        ]);
        expect(doc.relationships[0].nonportable_extensions).toEqual([
          {vendor_name: 'ACME', data: {rel_meta: 2}},
          {
            vendor_name: 'GOOGLE',
            data: {description: 'VIP order to base order'},
          },
        ]);
        expect(doc.metrics[0].nonportable_extensions).toEqual([
          {vendor_name: 'ACME', data: {metric_meta: 3}},
          {vendor_name: 'GOOGLE', data: {entity: 'vip_orders'}},
        ]);
        expect(doc.metrics[1].nonportable_extensions).toBeUndefined();

        const {files, warnings} = serializeModelFiles(model);
        expect(warnings).toEqual([]);
        expectValid03Schema(validateVanilla03, yaml.parse(files[0].content));
        expect(loadModels(files[0].content).models[0]).toEqual(model);
      });

  // Converting a loaded 0.3.0.dev0/google model with deployments, profiles,
  // extends, relationship description, and metric entity to 0.3.0.dev0 folds
  // those extensions into their GOOGLE nonportable_extensions mapping blocks.
  test(
      'converts a loaded 0.3.0.dev0/google model with deployments and profiles cleanly to 0.3.0.dev0',
      () => {
        const [googleModel] = loadModels([
                                'version: "0.3.0.dev0/google"',
                                'name: retail',
                                'deployments:',
                                '  - name: prod_bq',
                                '    target: bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g',
                                '    profile: prod',
                                'entities:',
                                '  - name: base_orders',
                                '    source: bigquery.googleapis.com/projects/p/datasets/d/tables/base_orders',
                                '    primary_key: [id]',
                                '    fields:',
                                '      - name: id',
                                '        expression: {sql: id}',
                                '  - name: orders',
                                '    source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders',
                                '    extends: [base_orders]',
                                '    primary_key: [id]',
                                '    fields: []',
                                'relationships:',
                                '  - name: order_to_base',
                                '    from: orders',
                                '    to: base_orders',
                                '    from_columns: [id]',
                                '    to_columns: [id]',
                                '    description: Order to base',
                                'metrics:',
                                '  - name: total',
                                '    entity: orders',
                                '    expression: {sql: "COUNT(*)"}',
                              ].join('\n'))
                                  .models;
        googleModel.profiles = [prodProfile];

        const {files, warnings} = serializeModelFiles({
          ...googleModel,
          version: '0.3.0.dev0',
        });

        expect(warnings).toEqual([]);
        expect(files.map(f => f.fileName)).toEqual(['retail.yaml']);
        expectValid03Schema(validateVanilla03, yaml.parse(files[0].content));
        const [reloaded] = loadModels(files[0].content).models;
        expect(reloaded.version).toBe('0.3.0.dev0');
        expect(reloaded.deployments).toEqual(googleModel.deployments);
        expect(reloaded.profiles).toEqual([prodProfile]);
        expect(reloaded.entities[1].extends).toEqual(['base_orders']);
        expect(reloaded.relationships[0].description).toBe('Order to base');
        expect(reloaded.metrics[0].authoredEntity).toBe('orders');
        expect(reloaded.customExtensions).toBeUndefined();
      });

  // Raw in-memory GOOGLE blocks on non-field objects are dropped with a
  // warning under 0.3.0.dev0 so they never collide with the synthesized block.
  test(
      'drops raw in-memory GOOGLE blocks on model and dataset with a warning under 0.3.0.dev0',
      () => {
        const model: SemanticModel = {
          name: 'retail',
          version: '0.3.0.dev0',
          deployments: [{
            name: 'prod_bq',
            target:
                'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g',
          }],
          customExtensions: [
            {
              vendorName: 'GOOGLE',
              data: {
                deployments: [{
                  name: 'prod_bq',
                  target:
                      'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g',
                }],
              },
            },
            {
              vendorName: 'google',
              data: {extra: true},
            },
          ],
          entities: [
            vanillaOrders,
            {
              ...vanillaOrders,
              name: 'vip_orders',
              dataSource: 'p.d.vip_orders',
              authoredSource: 'bigquery.googleapis.com/projects/p/datasets/d/tables/vip_orders',
              extends: ['orders'],
              customExtensions:
                  [{vendorName: 'Google', data: {extends: ['orders']}}],
            },
          ],
          relationships: [],
          metrics: [],
        };

        const {yaml: out, warnings} = serializeModel(model);

        expect(warnings).toEqual([
          `dataset 'vip_orders': 1 GOOGLE nonportable_extension(s) are not serialized under '0.3.0.dev0'; its GOOGLE block is written from its own fields`,
          `model 'retail': 2 GOOGLE nonportable_extension(s) are not serialized under '0.3.0.dev0'; its GOOGLE block is written from its own fields`,
        ]);
        const [reloaded] = loadModels(out).models;
        expect(reloaded.deployments).toEqual(model.deployments);
        expect(reloaded.entities[1].extends).toEqual(['orders']);
      });

  test('round-trips every profile feature through loadProfileFile', () => {
    const profiles =
        [prodProfile, stagingProfile, minimalProfile, noneExcludedProfile];
    const model: SemanticModel = {
      name: 'retail',
      version: '0.3.0.dev0/google',
      entities: [baseEntity],
      relationships: [],
      metrics: [],
      profiles,
    };

    const {files} = serializeModelFiles(model);

    for (let i = 0; i < profiles.length; i++) {
      const profile = profiles[i];
      const file = files[i + 1];
      const raw = yaml.parse(file.content);

      expect(file.fileName).toBe(`retail.profile.${profile.name}.yaml`);
      expect(raw.version).toBeUndefined();
      expect(raw.semantic_model).toBeUndefined();
      expect(loadProfileFile(file.content, profile.name)).toEqual(profile);
    }
  });

  test('skips duplicate, reserved, or invalid profile names with warnings', () => {
    const model: SemanticModel = {
      name: 'retail',
      version: '0.3.0.dev0/google',
      entities: [baseEntity],
      relationships: [],
      metrics: [],
      profiles: [
        {
          name: 'prod',
          entities: [{name: 'orders', source: 'bigquery.googleapis.com/projects/prod/datasets/sales/tables/orders'}],
          relationships: [],
        },
        {
          name: 'Prod',
          entities: [{name: 'orders', source: 'bigquery.googleapis.com/projects/stale/datasets/sales/tables/orders'}],
          relationships: [],
        },
        {name: 'Default', entities: [], relationships: []},
        {name: 'bad/name', entities: [], relationships: []},
      ],
    };

    const {files, warnings} = serializeModelFiles(model);

    expect(files.map(f => f.fileName)).toEqual([
      'retail.yaml',
      'retail.profile.prod.yaml',
    ]);
    expect(files[1].content).toContain('bigquery.googleapis.com/projects/prod/datasets/sales/tables/orders');
    expect(warnings).toEqual([
      `model 'retail': profiles 'prod' and 'Prod' name the same profile (profile names are unique ignoring case); only 'prod' is serialized`,
      `model 'retail': profile 'Default' uses the name reserved for the model's inline bindings and is not serialized`,
      `model 'retail': profile 'bad/name' is not a valid profile name and is not serialized`,
    ]);
  });

  test('words an exact repeat apart from a case-only repeat', () => {
    const model: SemanticModel = {
      name: 'retail',
      version: '0.3.0.dev0/google',
      entities: [baseEntity],
      relationships: [],
      metrics: [],
      profiles: [
        {name: 'prod', entities: [], relationships: []},
        {name: 'prod', entities: [], relationships: []},
        {name: 'Prod', entities: [], relationships: []},
      ],
    };

    const {files, warnings} = serializeModelFiles(model);

    expect(files.map(f => f.fileName)).toEqual([
      'retail.yaml',
      'retail.profile.prod.yaml',
    ]);
    expect(warnings).toEqual([
      `model 'retail': profile 'prod' is listed more than once; only 'prod' is serialized`,
      `model 'retail': profiles 'prod' and 'Prod' name the same profile (profile names are unique ignoring case); only 'prod' is serialized`,
    ]);
  });

  test(
      'names the entity in profile field warnings and flags missing expressions',
      () => {
        const imported = {
          expression: 'id',
          importedExpression: 'CAST(id AS INT)',
          importedDialect: 'TERADATA',
        };
        const model: SemanticModel = {
          name: 'retail',
          version: '0.3.0.dev0/google',
          entities: [baseEntity],
          relationships: [],
          metrics: [],
          profiles: [{
            name: 'prod',
            entities: [
              {
                name: 'orders',
                fields: [{name: 'id', ...imported}, {name: 'note'}],
              },
              {name: 'items', fields: [{name: 'id', ...imported}]},
            ],
            relationships: [],
          }],
        };

        const {warnings} = serializeModelFiles(model);

        expect(warnings).toEqual([
          `profile 'prod': entity 'orders': field 'id': imported expression in dialect 'TERADATA' is not a dialect the loader accepts and is not serialized`,
          `profile 'prod': entity 'orders': field 'note': no expression; the profile file will not load until it is set.`,
          `profile 'prod': entity 'items': field 'id': imported expression in dialect 'TERADATA' is not a dialect the loader accepts and is not serialized`,
        ]);
      });

  test('flags a blank profile field expression, which the loader rejects', () => {
    const model: SemanticModel = {
      name: 'retail',
      version: '0.3.0.dev0/google',
      entities: [baseEntity],
      relationships: [],
      metrics: [],
      profiles: [{
        name: 'prod',
        entities: [{
          name: 'orders',
          fields: [
            {name: 'empty_sql', sql: ''},
            {
              name: 'empty_dialect',
              expression: '',
              stringForm: false,
              dialects: [{dialect: 'ANSI_SQL', expression: ''}],
            },
            {name: 'spaces', expression: '   '},
          ],
        }],
        relationships: [],
      }],
    };

    const {files, warnings} = serializeModelFiles(model);

    expect(() => loadProfileFile(files[1].content, 'prod')).toThrow(/blank/);
    expect(warnings).toEqual([
      `profile 'prod': entity 'orders': field 'empty_sql': expression is blank; the profile file will not load until its SQL is written.`,
      `profile 'prod': entity 'orders': field 'empty_dialect': expression is blank; the profile file will not load until its SQL is written.`,
      `profile 'prod': entity 'orders': field 'spaces': expression is blank; the profile file will not load until its SQL is written.`,
    ]);
  });

  test('does not write YAML anchors for shared IR arrays', () => {
    const cols = ['id'];
    const profile: ProfileSpec = {
      name: 'prod',
      entities: [{name: 'customers', primaryKey: cols}],
      relationships: [{
        name: 'placed_by',
        fromColumns: ['cust'],
        toColumns: cols,
      }],
    };
    const model: SemanticModel = {
      name: 'retail',
      version: '0.3.0.dev0/google',
      entities: [
        {
          ...baseEntity,
          keys: ['oid'],
          fields: [{name: 'oid', sql: 'oid'}, {name: 'cust', sql: 'cust'}],
        },
        {
          name: 'customers',
          dataSource: 'p.d.customers',
          authoredSource:
              'bigquery.googleapis.com/projects/p/datasets/d/tables/customers',
          keys: cols,
          fields: [{name: 'id', sql: 'id'}],
        },
      ],
      relationships: [{
        name: 'placed_by',
        source: {entity: 'orders', columns: ['cust']},
        destination: {entity: 'customers', columns: cols},
      }],
      metrics: [],
      profiles: [profile],
    };

    const blockFiles = serializeModelFiles(model).files;
    const compactFiles = serializeModelFiles(model, {compactFlow: true}).files;

    for (const f of [...blockFiles, ...compactFiles]) {
      expect(f.content).not.toMatch(/[&*]a\d/);
    }
  });

  test('keeps a short profile file a block mapping under compactFlow', () => {
    const model: SemanticModel = {
      name: 'retail',
      version: '0.3.0.dev0/google',
      entities: [baseEntity],
      relationships: [],
      metrics: [],
      profiles: [
        minimalProfile,
        {
          name: 'nometrics',
          entities: [],
          relationships: [],
          metricsExclude: '*',
        },
      ],
    };

    const {files} = serializeModelFiles(model, {compactFlow: true});

    expect(files[1].content).toBe('name: minimal\n');
    expect(files[2].content).toBe('name: nometrics\nmetrics_exclude: "*"\n');
  });

  test(
      'serializeModel returns the model file and the warnings serializeModelFiles gives',
      () => {
        const model: SemanticModel = {
          name: 'retail',
          version: '0.3.0.dev0/google',
          entities: [baseEntity],
          relationships: [],
          metrics: [],
          profiles: [{
            name: 'prod',
            entities: [{
              name: 'orders',
              fields: [{
                name: 'id',
                expression: 'id',
                importedExpression: 'CAST(id AS INT)',
                importedDialect: 'TERADATA',
              }],
            }],
            relationships: [],
          }],
        };

        const single = serializeModel(model);
        const all = serializeModelFiles(model);

        expect(single.yaml).toBe(all.files[0].content);
        expect(single.warnings).toEqual(all.warnings);
      });

  test('accepts exactly the profile names profilePath accepts', () => {
    const names = [
      'prod',
      'p-1_x',
      '1x',
      'a.b',
      'a/b',
      '',
      'x'.repeat(500),
      'x'.repeat(501),
    ];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-'));
    try {
      const layout = new SemanticModelLayout(dir, 'eg');
      const layoutAccepts = (name: string) => {
        try {
          layout.profilePath('retail', name);
          return true;
        } catch {
          return false;
        }
      };

      const actual = names.map(
          name => ({
            name: name.slice(0, 12),
            accepted: serializeModelFiles({
                        name: 'retail',
                        version: '0.3.0.dev0/google',
                        entities: [baseEntity],
                        relationships: [],
                        metrics: [],
                        profiles: [{name, entities: [], relationships: []}],
                      }).files.length === 2,
          }));

      expect(actual).toEqual(names.map(
          name => ({name: name.slice(0, 12), accepted: layoutAccepts(name)})));
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  test('round-trips entities_exclude in profile files (non-empty, empty, and omitted)', () => {
    const model: SemanticModel = {
      name: 'retail',
      version: '0.3.0.dev0/google',
      entities: [baseEntity],
      relationships: [],
      metrics: [],
      profiles: [
        {name: 'ops', entities: [], entitiesExclude: ['orders'], relationships: []},
        {name: 'empty', entities: [], entitiesExclude: [], relationships: []},
        {name: 'plain', entities: [], relationships: []},
      ],
    };

    const res = serializeModelFiles(model);
    expect(res.warnings).toEqual([]);
    const byName = new Map(res.files.map(f => [f.fileName, f.content]));
    expect(byName.get('retail.profile.ops.yaml')).toContain('entities_exclude:\n  - orders');
    expect(byName.get('retail.profile.empty.yaml')).toContain('entities_exclude: []');
    expect(byName.get('retail.profile.plain.yaml')).not.toContain('entities_exclude');
    expect(loadProfileFile(byName.get('retail.profile.ops.yaml')!, 'ops').entitiesExclude)
        .toEqual(['orders']);
    expect(loadProfileFile(byName.get('retail.profile.empty.yaml')!, 'empty').entitiesExclude)
        .toEqual([]);
    expect(loadProfileFile(byName.get('retail.profile.plain.yaml')!, 'plain').entitiesExclude)
        .toBeUndefined();
  });
});


describe('Ossie 0.3.0 YAML writer', () => {
  const bqTable = (t: string) =>
      `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
  const sql = (s: string) => ({sql: s});
  const VERSIONS = ['0.3.0.dev0/google', '0.3.0.dev0'] as const;

  const profile03: ProfileSpec = {
    name: 'prod',
    entities: [{
      name: 'orders', source: bqTable('orders_prod'), primaryKey: ['id'],
      fields: [{
        name: 'id', sql: 'order_id', expression: 'order_id', stringForm: false,
        dialects: [{dialect: 'BIGQUERY', expression: 'order_id'}],
      }],
    }],
    relationships: [
      {name: 'orders_to_customers', fromColumns: ['customer_id'], toColumns: ['id']},
    ],
    metricsExclude: ['orders.total_amount'],
  };

  function full03Doc(version: (typeof VERSIONS)[number]) {
    const google = version.endsWith('/google');
    const orders = {
      name: 'orders', source: bqTable('orders'), primary_key: ['id'],
      fields: [
        {name: 'id', expression: sql('id'), datatype: 'Integer',
         display_name: 'Order ID',
         extended_metadata: {group_labels: ['Keys'], hidden: false, default_aggregation: 'none'}},
        {name: 'customer_id', expression: sql('customer_id'), display_name: ' '},
        {name: 'order_date', expression: sql('order_date'), datatype: 'Date',
         dimension: {is_time: true}, display_name: 'Order\nDate',
         extended_metadata: {group_labels: [], default_time_granularity: 'month'}},
        {name: 'amount', expression: sql('amount'), datatype: 'Decimal',
         extended_metadata: {hidden: true, default_aggregation: 'sum'}},
        {name: 'note', expression: sql('note'), display_name: '', extended_metadata: {}},
      ],
      metrics: [
        {name: 'total_amount', expression: sql('SUM(amount)'), datatype: 'Decimal',
         display_name: 'Total Amount',
         extended_metadata: {group_labels: ['Finance', 'KPIs'], hidden: false,
                             desired_direction: 'higher_is_better'},
         nonportable_extensions: [{vendor_name: 'DBT', data: {owner: 'rev'}}]},
        {name: 'raw_qty', expression: sql('SUM(source.qty)'), display_name: ' '},
        {name: 'src_rev', expression: sql('AGG(source.total_revenue)'),
         display_name: 'Source\nRevenue',
         extended_metadata: {group_labels: [], desired_direction: 'neutral'}},
        {name: 'bq_only',
         expression: {nonportable_dialects: [{dialect: 'BIGQUERY',
                                              expression: 'SAFE_CAST(SUM(amount) AS FLOAT64)'}]},
         extended_metadata: {hidden: true, desired_direction: 'lower_is_better'}},
      ],
    };
    return {
      version, name: 'retail',
      [google ? 'entities' : 'datasets']: [
        orders,
        {name: 'customers', source: bqTable('customers'), primary_key: ['id'],
         fields: [{name: 'id', expression: sql('id')}]},
        {name: 'shipments', source: bqTable('shipments'), primary_key: ['order_id'],
         fields: [{name: 'order_id', expression: sql('order_id')},
                  {name: 'customer_id', expression: sql('customer_id')}]},
      ],
      relationships: [
        {name: 'orders_to_customers', from: 'orders', to: 'customers',
         from_columns: ['customer_id'], to_columns: ['id'], cardinality: 'ManyToOne',
         ...(google ? {description: 'Order to customer'} :
                      {nonportable_extensions: [{vendor_name: 'GOOGLE', data: {description: 'Order to customer'}}]})},
        {name: 'customers_to_orders', from: 'customers', to: 'orders',
         from_columns: ['id'], to_columns: ['customer_id'], cardinality: 'OneToMany'},
        {name: 'orders_to_shipments', from: 'orders', to: 'shipments',
         from_columns: ['id'], to_columns: ['order_id'], cardinality: 'OneToOne'},
        {name: 'shipments_to_customers', from: 'shipments', to: 'customers',
         from_columns: ['customer_id'], to_columns: ['id']},
      ],
      metrics: [
        {name: 'avg_rev',
         expression: sql('AGG(orders.total_amount) / COUNT(DISTINCT customers.id)'),
         display_name: 'Average Revenue',
         extended_metadata: {group_labels: ['KPIs'], desired_direction: 'higher_is_better'}},
        {name: 'anchored', expression: sql('COUNT(orders.id)'),
         ...(google ? {entity: 'orders'} :
                      {nonportable_extensions: [{vendor_name: 'GOOGLE', data: {entity: 'orders'}}]})},
      ],
    };
  }

  for (const version of VERSIONS) {
    test(`round-trips and schema-validates ${version} models and profiles`, () => {
      const google = version.endsWith('/google');
      const loaded = loadModels(yaml.stringify(full03Doc(version))).models[0];
      loaded.profiles = [profile03];

      const {files, warnings} = serializeModelFiles(loaded);
      expect(warnings).toEqual([]);
      expect(files.map(f => f.fileName))
          .toEqual(google ? ['retail.yaml', 'retail.profile.prod.yaml'] : ['retail.yaml']);

      const parsed = yaml.parse(files[0].content);
      expectValid03Schema(google ? validateGoogle03 : validateVanilla03, parsed);

      const tables = google ? parsed.entities : parsed.datasets;
      const ordersKeys = Object.keys(tables[0]);
      expect(ordersKeys.indexOf('metrics')).toBe(ordersKeys.indexOf('fields') + 1);
      expect(tables[1].metrics).toBeUndefined();
      for (const m of tables[0].metrics) {
        expect(m.entity).toBeUndefined();
        expect((m.nonportable_extensions ?? [])
                   .some((e: any) => e.vendor_name.toUpperCase() === 'GOOGLE')).toBe(false);
      }
      expect(tables[0].fields[0].extended_metadata.hidden).toBe(false);
      expect(tables[0].fields[2].extended_metadata.group_labels).toEqual([]);
      expect(tables[0].fields[4].display_name).toBeUndefined();
      expect(tables[0].fields[4].extended_metadata).toBeUndefined();
      expect(tables[0].metrics[0].extended_metadata.hidden).toBe(false);
      expect(tables[0].metrics[2].extended_metadata.group_labels).toEqual([]);

      for (let i = 0; i < 3; i++) {
        const keys = Object.keys(parsed.relationships[i]);
        expect(keys.indexOf('cardinality')).toBe(keys.indexOf('to_columns') + 1);
      }
      if (google) {
        const relKeys = Object.keys(parsed.relationships[0]);
        expect(relKeys.indexOf('description')).toBe(relKeys.indexOf('cardinality') + 1);
      }
      expect(parsed.relationships[3].cardinality).toBeUndefined();

      const reloaded = loadModels(files[0].content).models[0];
      if (google) {
        expectValid03Schema(validateProfile03, yaml.parse(files[1].content));
        reloaded.profiles = [loadProfileFile(files[1].content, 'prod')];
      }
      expect(reloaded).toEqual(loaded);
      expect(serializeModelFiles(reloaded).files).toEqual(files);

      const compact = serializeModel(loaded, {compactFlow: true});
      expect(compact.warnings).toEqual([]);
      expect(compact.yaml).toContain('primary_key: [id]');
      expectValid03Schema(google ? validateGoogle03 : validateVanilla03, yaml.parse(compact.yaml));
      const reloadedCompact = loadModels(compact.yaml).models[0];
      if (google) reloadedCompact.profiles = loaded.profiles;
      expect(reloadedCompact).toEqual(loaded);
    });

    test(`round-trips and schema-validates all enums in ${version}`, () => {
      const google = version.endsWith('/google');
      const doc = {
        version, name: 'enums',
        [google ? 'entities' : 'datasets']: [
          {
            name: 'orders', source: bqTable('orders'), primary_key: ['id'],
            fields: [
              {name: 'id', expression: sql('id')},
              ...FIELD_DEFAULT_AGGREGATIONS.map((agg, i) => ({
                name: `f_agg_${i}`, expression: sql(`c_${i}`),
                extended_metadata: {default_aggregation: agg},
              })),
              ...FIELD_DEFAULT_TIME_GRANULARITIES.map((gran, i) => ({
                name: `f_time_${i}`, expression: sql(`t_${i}`),
                extended_metadata: {default_time_granularity: gran},
              })),
            ],
            metrics: METRIC_DESIRED_DIRECTIONS.map((dir, i) => ({
              name: `em_${i}`, expression: sql('COUNT(id)'),
              extended_metadata: {desired_direction: dir},
            })),
          },
          {name: 'items', source: bqTable('items'), primary_key: ['id'],
           fields: [{name: 'id', expression: sql('id')}]},
        ],
        relationships: CARDINALITIES.map((cardinality, i) => ({
          name: `r_${i}`, from: 'orders', to: 'items',
          from_columns: ['id'], to_columns: ['id'], cardinality,
        })),
        metrics: METRIC_DESIRED_DIRECTIONS.map((dir, i) => ({
          name: `mm_${i}`, expression: sql('COUNT(orders.id)'),
          extended_metadata: {desired_direction: dir},
        })),
      };
      const loaded = loadModels(yaml.stringify(doc)).models[0];
      const {yaml: out, warnings} = serializeModel(loaded);
      expect(warnings).toEqual([]);
      expectValid03Schema(google ? validateGoogle03 : validateVanilla03, yaml.parse(out));
      expect(loadModels(out).models[0]).toEqual(loaded);
    });
  }

  test('drops raw GOOGLE blocks and authoredEntity on entity-scoped metrics and omits empty metadata', () => {
    for (const [version, scope] of [
           ['0.3.0.dev0/google', 'an entity-scoped metric'],
           ['0.3.0.dev0', 'a dataset-scoped metric'],
         ] as const) {
      const google = version.endsWith('/google');
      const model: SemanticModel = {
        name: 'retail', version, relationships: [], metrics: [],
        customExtensions: [{vendorName: 'GOOGLE', data: {other: true}}],
        ...(google ? {
          actions: [{
            name: 'Close',
            executor: {kind: 'mcp', mcp: {server: '//x/mcpServers/s', tool: 't'}},
            parameters: [],
            customExtensions: [{vendorName: 'DBT', data: {k: 1}}],
          }],
        } : {}),
        entities: [
          {
            name: 'orders', dataSource: 'p.d.orders', authoredSource: bqTable('orders'), keys: ['id'],
            fields: [
              {name: 'id', sql: 'id', displayName: '', extendedMetadata: {}},
              {name: 'amt', sql: 'amt', displayName: ' ',
               extendedMetadata: {hidden: false, groupLabels: []}},
            ],
            metrics: [
              {name: 'rev', sql: 'SUM(amt)', authoredEntity: 'orders',
               displayName: '', extendedMetadata: {},
               customExtensions: [
                 {vendorName: 'GOOGLE', data: {entity: 'orders'}},
                 {vendorName: 'google', data: {other: 1}},
                 {vendorName: 'DBT', data: {tag: 'core'}},
               ]},
              {name: 'missing', displayName: 'Line 1\nLine 2',
               extendedMetadata: {hidden: false, groupLabels: []}},
              {name: 'bad_dialect', sql: 'COUNT(id)',
               dialects: [{dialect: 'ORACLE' as SqlDialect, expression: 'COUNT(id)'}]},
            ],
          },
          {name: 'empty', dataSource: 'p.d.empty', authoredSource: bqTable('empty'),
           keys: ['id'], fields: [{name: 'id', sql: 'id'}], metrics: []},
        ],
      };
      const warnings: string[] = [];
      const doc = modelDocument(model, warnings);
      const tables = doc.entities ?? doc.datasets;
      const table = tables[0];

      expect(tables[1].metrics).toBeUndefined();
      expect(table.fields[0].display_name).toBeUndefined();
      expect(table.fields[0].extended_metadata).toBeUndefined();
      expect(table.fields[1].display_name).toBe(' ');
      expect(table.fields[1].extended_metadata).toEqual({hidden: false, group_labels: []});
      expect(table.metrics[0].entity).toBeUndefined();
      expect(table.metrics[0].display_name).toBeUndefined();
      expect(table.metrics[0].extended_metadata).toBeUndefined();
      expect(table.metrics[0].nonportable_extensions)
          .toEqual([{vendor_name: 'DBT', data: {tag: 'core'}}]);
      expect(table.metrics[1].display_name).toBe('Line 1\nLine 2');
      expect(table.metrics[1].extended_metadata).toEqual({hidden: false, group_labels: []});
      expect(warnings).toEqual([
        `metric 'orders.rev': 2 GOOGLE nonportable_extension(s) have no representation on ${scope} under '${version}' and are not serialized`,
        `metric 'orders.missing': no expression; the loader requires one per metric and the document will not load until it is set.`,
        `metric 'orders.bad_dialect': expression in dialect 'ORACLE' is not a dialect the loader accepts and is not serialized`,
        ...(google ? [
          `action 'Close': 1 nonportable_extension(s) have no representation under '${version}' and are not serialized`,
          `model 'retail': 1 GOOGLE nonportable_extension(s) have no representation under '${version}' and are not serialized`,
        ] : [
          `model 'retail': 1 GOOGLE nonportable_extension(s) are not serialized under '${version}'; its GOOGLE block is written from its own fields`,
        ]),
      ]);
    }
  });
});


describe('0.2.0.dev0-only serialization branches (KCMD_OSSIE_0_3=0)', () => {
  const bqTable = (t: string) =>
      `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
  const orders02: Entity = {
    name: 'orders',
    dataSource: 'p.d.orders',
    authoredSource: bqTable('orders'),
    keys: ['id'],
    fields: [{
      name: 'id',
      expression: 'id',
      dialects: [{dialect: 'ANSI_SQL', expression: 'id'}],
      stringForm: false,
    }],
  };

  // Covers 0.2.0.dev0 semantic_model wrapping (osi_converter.ts:343-346),
  // dialects expressions (osi_converter.ts:908), and dataset custom_extensions
  // (osi_converter.ts:572).
  for (const fixture of GOLDEN_CORPUS) {
    test02(`golden 0.2.0 OSI document: ${fixture}`, () => {
      const text = fs.readFileSync(path.join(FIXTURES, fixture), 'utf8');
      const models = loadModels(text).models;
      const actual = models.map(m => serializeModel(m).yaml).join('---\n');
      expectGolden(
          actual,
          path.join(FIXTURES, fixture.replace(/\.yaml$/, '.osi.golden.yaml')));
    });
  }

  // Covers flag-off default version (osi_converter.ts:132-134, loader.ts:237-240)
  // and semantic_model list wrapping (osi_converter.ts:343-346).
  test02('defaults omitted version to 0.2.0.dev0/google and wraps in semantic_model', () => {
    const base: SemanticModel = {
      name: 'm',
      entities: [orders02],
      relationships: [],
      metrics: [],
    };
    const fromUndefined = modelDocument(base);
    const fromVanilla = modelDocument({...base, version: '0.2.0.dev0'});

    expect(fromUndefined.version).toBe('0.2.0.dev0/google');
    expect(fromUndefined.semantic_model).toHaveLength(1);
    expect(fromUndefined.semantic_model[0].entities).toBeDefined();
    expect(fromVanilla.version).toBe('0.2.0.dev0');
    expect(fromVanilla.semantic_model).toHaveLength(1);
    expect(fromVanilla.semantic_model[0].datasets).toBeDefined();
  });

  // Covers 0.2.0 expression branches: allowStringForm bare strings
  // (osi_converter.ts:905, 934, 941-944), stringForm beside importedExpression
  // (osi_converter.ts:941-942, 950), OSSIE_SQL_2026 in ALLOWED_DIALECT_SET
  // (osi_converter.ts:69, 906), dialects output wrapper (osi_converter.ts:908),
  // and Path 2 BIGQUERY fall-through when all dialects are unallowed
  // (osi_converter.ts:937).
  test02('serializes bare strings, dialects, OSSIE_SQL_2026, and BIGQUERY fallback in 0.2.0.dev0', () => {
    const badDialect = 'ORACLE' as unknown as SqlDialect;
    const base: SemanticModel = {
      name: 'm',
      entities: [{
        ...orders02,
        fields: [
          {
            name: 'id',
            expression: 'id',
            stringForm: true,
            dialects: [{dialect: 'ANSI_SQL', expression: 'id'}],
          },
          {name: 'doubled', expression: 'amount * 2', stringForm: true},
          {
            name: 'amt',
            expression: 'orders.amt',
            stringForm: true,
            importedExpression: 'NVL(orders.amt, 0)',
            importedDialect: 'SNOWFLAKE',
          },
        ],
      }],
      relationships: [],
      metrics: [
        {
          name: 'portable_02',
          expression: 'COUNT(orders.id)',
          dialects: [{dialect: 'OSSIE_SQL_2026', expression: 'COUNT(orders.id)'}],
        },
        {
          name: 'fallback_metric',
          expression: 'COUNT(orders.id)',
          dialects: [{dialect: badDialect, expression: 'COUNT(orders.id)'}],
        },
      ],
    };

    const googleSm =
        modelDocument({...base, version: '0.2.0.dev0/google'}).semantic_model[0];
    const vanillaSm =
        modelDocument({...base, version: '0.2.0.dev0'}).semantic_model[0];

    expect(googleSm.entities[0].fields[0].expression).toBe('id');
    expect(googleSm.entities[0].fields[1].expression).toBe('amount * 2');
    expect(googleSm.entities[0].fields[2].expression).toEqual({
      dialects: [
        {dialect: 'ANSI_SQL', expression: 'orders.amt'},
        {dialect: 'SNOWFLAKE', expression: 'NVL(orders.amt, 0)'},
      ],
    });
    expect(vanillaSm.datasets[0].fields[0].expression).toEqual({
      dialects: [{dialect: 'ANSI_SQL', expression: 'id'}],
    });
    expect(vanillaSm.datasets[0].fields[1].expression).toEqual({
      dialects: [{dialect: 'ANSI_SQL', expression: 'amount * 2'}],
    });
    expect(googleSm.metrics[0].expression).toEqual({
      dialects: [{dialect: 'OSSIE_SQL_2026', expression: 'COUNT(orders.id)'}],
    });
    expect(googleSm.metrics[1].expression).toEqual({
      dialects: [{dialect: 'BIGQUERY', expression: 'COUNT(orders.id)'}],
    });
  });

  // Covers 0.2.0 omission of 0.3.0 keys (osi_converter.ts:568-571, 612,
  // 616-622, 657, 660-664, 874), custom_extensions naming across model,
  // field, metric, and relationship levels (osi_converter.ts:487, 623, 665,
  // 878, 1037-1039), exact-case GOOGLE check (osi_converter.ts:1060),
  // JSON-string GOOGLE block encoding (osi_converter.ts:1085), and
  // Google-flavor field warning without scope suffix (osi_converter.ts:1105).
  test02('omits 0.3.0 keys and writes JSON-string custom_extensions in 0.2.0.dev0', () => {
    for (const version of ['0.2.0.dev0/google', '0.2.0.dev0'] as const) {
      const google = version.endsWith('/google');
      const model: SemanticModel = {
        name: 'm', version,
        deployments: [{
          name: 'prod',
          target: 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g',
        }],
        customExtensions: [{vendorName: 'google', data: '{"k":1}'}],
        ...(google ? {
          actions: [{
            name: 'Close',
            executor: {kind: 'mcp', mcp: {server: '//x/mcpServers/s', tool: 't'}},
            parameters: [],
            customExtensions: [{vendorName: 'DBT', data: '{}'}],
          }],
        } : {}),
        entities: [{
          ...orders02,
          fields: [{
            name: 'id', expression: 'id',
            dialects: [{dialect: 'ANSI_SQL', expression: 'id'}],
            displayName: 'Order ID',
            extendedMetadata: {hidden: false, groupLabels: []},
            customExtensions: [
              {vendorName: 'ACME', data: '{"f":1}'},
              ...(google ? [{vendorName: 'GOOGLE', data: '{"x":1}'}] : []),
            ],
          }],
          metrics: [{name: 'cnt', expression: 'COUNT(id)'}],
        }],
        relationships: [{
          name: 'self_ref', source: {entity: 'orders', columns: ['id']},
          destination: {entity: 'orders', columns: ['id']},
          description: 'Self ref',
          cardinality: 'OneToOne',
        }],
        metrics: [{
          name: 'total', expression: 'COUNT(orders.id)',
          authoredEntity: 'orders',
          dialects: [{dialect: 'ANSI_SQL', expression: 'COUNT(orders.id)'}],
          displayName: 'Total',
          extendedMetadata: {desiredDirection: 'higher_is_better'},
        }],
      };
      const {yaml: out, warnings} = serializeModel(model);
      expect(warnings).toEqual(google ? [
        `field 'id': 1 GOOGLE custom_extension(s) have no representation under '0.2.0.dev0/google' and are not serialized`,
        `action 'Close': 1 custom_extension(s) have no representation under '0.2.0.dev0/google' and are not serialized`,
      ] : []);
      const sm = yaml.parse(out).semantic_model[0];
      const table = (sm.entities ?? sm.datasets)[0];
      expect(table.metrics).toBeUndefined();
      expect(table.fields[0].display_name).toBeUndefined();
      expect(table.fields[0].extended_metadata).toBeUndefined();
      expect(table.fields[0].custom_extensions).toEqual([
        {vendor_name: 'ACME', data: '{"f":1}'},
      ]);
      expect(sm.relationships[0].cardinality).toBeUndefined();
      expect(sm.metrics[0].display_name).toBeUndefined();
      expect(sm.metrics[0].extended_metadata).toBeUndefined();
      if (google) {
        expect(sm.custom_extensions).toEqual([
          {vendor_name: 'google', data: '{"k":1}'},
        ]);
      } else {
        expect(sm.custom_extensions).toEqual([
          {vendor_name: 'google', data: '{"k":1}'},
          {
            vendor_name: 'GOOGLE',
            data: JSON.stringify({deployments: model.deployments}),
          },
        ]);
        expect(sm.relationships[0].custom_extensions).toEqual([
          {vendor_name: 'GOOGLE', data: '{"description":"Self ref"}'},
        ]);
        expect(sm.metrics[0].custom_extensions).toEqual([
          {vendor_name: 'GOOGLE', data: '{"entity":"orders"}'},
        ]);
        // Reloading without the lowercase 'google' block verifies the
        // synthesized JSON-string GOOGLE blocks round-trip through loadModels.
        const roundTrip = serializeModel({
          ...model,
          customExtensions: [{vendorName: 'ACME', data: '{"k":1}'}],
        });
        expect(roundTrip.warnings).toEqual([]);
        const reloaded = loadModels(roundTrip.yaml).models[0];
        expect(reloaded.deployments).toEqual(model.deployments);
        expect(reloaded.relationships[0].description).toBe('Self ref');
        expect(reloaded.metrics[0].authoredEntity).toBe('orders');
        expect(reloaded.customExtensions).toEqual([
          {vendorName: 'ACME', data: '{"k":1}'},
        ]);
        expect(reloaded.entities[0].fields[0].customExtensions).toEqual([
          {vendorName: 'ACME', data: '{"f":1}'},
        ]);
      }
    }
  });

  // Covers 0.2.0 profile serialization: empty primary_key/unique_keys
  // round-trip (osi_converter.ts:364-365), blank bare-string and dialects
  // checks (osi_converter.ts:373, 380-381), and 0.2.0 expressionless warning
  // mentioning fields_exclude (osi_converter.ts:389-394).
  test02('preserves empty keys and emits 0.2.0 profile expression warnings', () => {
    const emptyKeysProfile: ProfileSpec = {
      name: 'staging',
      entities: [{
        name: 'orders',
        primaryKey: [],
        uniqueKeys: [],
        fields: [],
        fieldsExclude: [],
      }],
      relationships: [],
    };
    const warnProfile: ProfileSpec = {
      name: 'broken',
      entities: [{
        name: 'orders',
        fields: [
          {name: 'missing'},
          {
            name: 'blank_str',
            expression: '',
            stringForm: true,
            dialects: [{dialect: 'ANSI_SQL', expression: ''}],
          },
          {
            name: 'blank_dialects',
            expression: '   ',
            stringForm: false,
            dialects: [{dialect: 'ANSI_SQL', expression: '   '}],
          },
        ],
      }],
      relationships: [],
    };
    const model: SemanticModel = {
      name: 'retail',
      version: '0.2.0.dev0/google',
      entities: [orders02],
      relationships: [],
      metrics: [],
      profiles: [emptyKeysProfile, warnProfile],
    };

    const {files, warnings} = serializeModelFiles(model);

    expect(loadProfileFile(files[1].content, 'staging')).toEqual(emptyKeysProfile);
    expect(() => loadProfileFile(files[2].content, 'broken')).toThrow();
    expect(warnings).toEqual([
      `profile 'broken': entity 'orders': field 'missing': no expression; the profile file will not load until it is set or the field is listed in 'fields_exclude'.`,
      `profile 'broken': entity 'orders': field 'blank_str': expression is blank; the profile file will not load until its SQL is written.`,
      `profile 'broken': entity 'orders': field 'blank_dialects': expression is blank; the profile file will not load until its SQL is written.`,
    ]);
  });
});
