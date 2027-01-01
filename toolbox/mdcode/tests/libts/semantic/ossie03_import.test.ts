// Tests for 0.3.0 third-party import, repairs, flavor conversion, unanchored
// metric sql precedence, and CLI wiring.

import {afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'yaml';

import {ApiContext} from '../../../src/libts/gcp/context';
import {importSemanticModelYaml} from '../../../src/libts/semantic/import_model';
import {loadModels} from '../../../src/libts/semantic/loader';
import {loadProfileFile} from '../../../src/libts/semantic/resolve_profiles';
import {loadSqlEngine} from '../../../src/libts/semantic/sql_parser';
import {validatePushRequirements} from '../../../src/libts/semantic/validate';
import {importModel} from '../../../src/tool/commands';
import {withOssie03KcMetadata} from '../ossie03';

beforeAll(loadSqlEngine);

const BQ = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
const SP = (t: string) => `spanner.googleapis.com/projects/p/instances/i/databases/db/tables/${t}`;
const ALLOY = (t: string) =>
    `alloydb.googleapis.com/projects/p/locations/us-central1/clusters/c/databases/db/schemas/public/tables/${t}`;
const BQ_GRAPH = 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';

const dExpr = (dialect: string, expression: string) => ({nonportable_dialects: [{dialect, expression}]});
const bq = (e: string) => dExpr('BIGQUERY', e);
const both = (s: string) => ({sql: s, ...bq(s)});
const fld = (name: string, expression: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ({name, expression, ...extra});
const ent = (name: string, extra: Record<string, unknown> = {}) => ({
  name, source: BQ(name), primary_key: ['order_id'],
  fields: [fld('order_id', both('o_id')), fld('amount', both('o_amt'))],
  ...extra,
});
const doc = (flavor: 'ossie'|'google', overrides: Record<string, unknown> = {}) => ({
  version: flavor === 'ossie' ? '0.3.0.dev0' : '0.3.0.dev0/google',
  name: 'retail',
  [flavor === 'ossie' ? 'datasets' : 'entities']: [ent('orders')],
  ...overrides,
});
const toYaml = (o: Record<string, unknown>) => yaml.stringify(o, {lineWidth: 0});

describe('0.3.0 Phase 1 refusals', () => {
  test.each([undefined, 'google', 'ossie'] as const)(
      'refuses third-party 0.3.0.dev0/google regardless of --flavor=%s',
      async flavor => {
        const res = await importSemanticModelYaml(toYaml(doc('google')), {flavor, strict: false});
        expect([res.ok, res.errors]).toEqual([false, [
          "Document is a '0.3.0.dev0/google' model (written for kcmd); " +
              "use '--input first-party' to import a first-party model.",
        ]]);
      });

  test('refuses third-party 0.3.0.dev0 GOOGLE blocks with level-appropriate messages', async () => {
    const gBlock = (vendor = 'GOOGLE') => [{vendor_name: vendor, data: {note: 'x'}}];
    const onField = (v: string) => doc('ossie', {
      datasets: [ent('orders', {fields: [fld('order_id', {sql: 'o_id'}, {nonportable_extensions: gBlock(v)})]})],
    });
    const onDsMetric = (v: string) => doc('ossie', {
      datasets: [ent('orders', {
        fields: [fld('order_id', {sql: 'o_id'})],
        metrics: [{name: 'rev', expression: {sql: 'COUNT(*)'}, nonportable_extensions: gBlock(v)}],
      })],
    });
    const mixed = {...onField('GOOGLE'), nonportable_extensions: [{vendor_name: 'GOOGLE', data: {deployments: []}}]};

    // Field and dataset-scoped metric: plain removal error, never suggests --input first-party.
    for (const [label, input, want] of [
      ['field GOOGLE', onField('GOOGLE'),
       "field 'orders.order_id': a 'GOOGLE' nonportable_extensions block is not accepted on a field; remove it."],
      ['field google', onField('google'),
       "field 'orders.order_id': a 'GOOGLE' nonportable_extensions block is not accepted on a field; remove it."],
      ['dataset metric GOOGLE', onDsMetric('GOOGLE'),
       "metric 'orders.rev': a 'GOOGLE' nonportable_extensions block is not accepted on a dataset-scoped metric; remove it."],
      ['dataset metric google', onDsMetric('google'),
       "metric 'orders.rev': a 'GOOGLE' nonportable_extensions block is not accepted on a dataset-scoped metric; remove it."],
      ['mixed model + field', mixed,
       "field 'orders.order_id': a 'GOOGLE' nonportable_extensions block is not accepted on a field; remove it."],
      ['unnamed field', doc('ossie', {datasets: [ent('orders', {fields: [{expression: {sql: 'o_id'}, nonportable_extensions: gBlock()}]})]}),
       "A 'GOOGLE' nonportable_extensions block is not accepted on a field; remove it."],
    ] as const) {
      const res = await importSemanticModelYaml(toYaml(input), {flavor: 'ossie', strict: false});
      expect([label, res.ok, res.errors]).toEqual([label, false, [want]]);
      expect(res.errors[0]).not.toContain('--input first-party');
    }

    // Model, dataset, relationship, and model-level metric: suggest --input first-party.
    const firstPartyMsg =
        "Document contains a 'GOOGLE' nonportable_extensions block (written for kcmd); " +
        "use '--input first-party' to convert a first-party model.";
    for (const [label, input] of [
      ['model', doc('ossie', {nonportable_extensions: [{vendor_name: 'GOOGLE', data: {deployments: []}}]})],
      ['dataset', doc('ossie', {datasets: [ent('orders', {nonportable_extensions: [{vendor_name: 'GOOGLE', data: {extends: ['base']}}]})]})],
      ['relationship', doc('ossie', {relationships: [{name: 'self', from: 'orders', to: 'orders',
        from_columns: ['order_id'], to_columns: ['order_id'],
        nonportable_extensions: [{vendor_name: 'GOOGLE', data: {description: 'loop'}}]}]})],
      ['model metric', doc('ossie', {metrics: [{name: 'cnt', expression: {sql: 'COUNT(*)'},
        nonportable_extensions: [{vendor_name: 'GOOGLE', data: {entity: 'orders'}}]}]})],
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await importSemanticModelYaml(toYaml(input), {flavor: 'ossie', strict: false});
      expect([label, res.ok, res.errors]).toEqual([label, false, [firstPartyMsg]]);
    }
  });

  test('catches raw block data error on third-party input', async () => {
    const raw = JSON.stringify(doc('ossie', {
      datasets: [ent('orders', {fields: [fld('order_id', {sql: 'o_id', ...dExpr('bigquery', 'o_id')})]})],
      nonportable_extensions: [{vendor_name: 'DBT', data: {big: 'BIG'}}],
    })).replace('"BIG"', '9007199254740993');
    const badBlock = await importSemanticModelYaml(raw, {flavor: 'ossie', strict: false});
    expect([badBlock.ok, badBlock.errors[0]]).toEqual([false, expect.stringContaining('9007199254740993')]);
    const strictBlock = await importSemanticModelYaml(raw, {flavor: 'ossie', strict: true});
    expect([strictBlock.ok, strictBlock.errors[0]]).toEqual([false, expect.stringContaining("Unknown dialect 'bigquery'")]);
  });
});

describe('0.3.0 third-party repairs: endpoints, dialects, entity-scoped metrics', () => {
  test('repairs relationship from/to declared spelling in third-party 0.3.0 without touching sql', async () => {
    const input = toYaml(doc('ossie', {
      datasets: [
        ent('orders', {
          fields: [fld('order_id', both('o_id')), fld('cust_id', both('c_id'))],
          metrics: [{name: 'rev', expression: {sql: 'COUNT(source.raw_id)'}}],
        }),
        ent('Customers', {primary_key: ['id'], fields: [fld('id', both('id'))]}),
      ],
      relationships: [
        {name: 'r_case', from: 'ORDERS', to: 'customers', from_columns: ['cust_id'], to_columns: ['id']},
        {name: 'r_quoted', from: '"ORDERS"', to: '"CUSTOMERS"', from_columns: ['cust_id'], to_columns: ['id']},
      ],
    }));
    const res = await importSemanticModelYaml(input, {flavor: 'ossie', strict: false});
    expect(res.errors).toEqual([]);
    const out = yaml.parse(res.files[0].content);
    expect(out.relationships.map((r: any) => [r.from, r.to])).toEqual([
      ['orders', 'Customers'], ['orders', 'Customers'],
    ]);
    expect([out.semantic_model, out.datasets[0].metrics[0].expression.sql]).toEqual([undefined, 'COUNT(source.raw_id)']);
    expect(res.warnings).toContain("relationship 'r_case': wrote 'from' dataset 'ORDERS' as 'orders'.");
    expect(res.warnings).toContain("relationship 'r_case': wrote 'to' dataset 'customers' as 'Customers'.");
    expect(res.warnings).toContain("relationship 'r_quoted': wrote 'from' dataset '\"ORDERS\"' as 'orders'.");

    // Lowercase quoted name and non-folding/invalid names (Lu \u212A, middle dot \u00B7) do not rewrite;
    // regular Unicode identifiers (orderſ, orderß) rewrite by SQL:2003 5.2 SR 24/27; strict mode never repairs.
    expect((await importSemanticModelYaml(input.replace('from: ORDERS', 'from: \'"orders"\''),
        {flavor: 'ossie', strict: false})).ok).toBe(false);
    const nonAscii = toYaml(doc('ossie', {
      datasets: [
        ent('orders', {fields: [fld('order_id', both('o_id')), fld('cust_id', both('c_id'))]}),
        ent('orderss', {primary_key: ['id'], fields: [fld('id', both('id'))]}),
        ent('key', {primary_key: ['id'], fields: [fld('id', both('id'))]}),
      ],
      relationships: [
        {name: 'r_long_s', from: 'order\u017f', to: 'order\u00df', from_columns: ['cust_id'], to_columns: ['id']},
      ],
    }));
    const folded = await importSemanticModelYaml(nonAscii, {flavor: 'ossie', strict: false});
    expect(folded.errors).toEqual([]);
    expect(yaml.parse(folded.files[0].content).relationships.map((r: any) => [r.from, r.to]))
        .toEqual([['orders', 'orderss']]);
    for (const bad of [
      nonAscii.replace('from: order\u017f', 'from: \u212aey').replace('to: order\u00df', 'to: orderss'),
      nonAscii.replace('from: order\u017f', 'from: order\u00b7s').replace('to: order\u00df', 'to: orderss'),
    ]) {
      const r = await importSemanticModelYaml(bad, {flavor: 'ossie', strict: false});
      expect([r.ok, r.errors[0]]).toEqual([false, expect.stringContaining('is not defined in the model')]);
    }
    expect((await importSemanticModelYaml(input, {flavor: 'ossie', strict: true})).ok).toBe(false);

    // Converting a valid vanilla 0.3.0 model (and its GOOGLE-block profiles) with unquoted Unicode
    // key/join entries to 0.3.0.dev0/google rewrites them to their declared ASCII field names.
    const vanillaUnicodeBase = {
      datasets: [
        ent('orders', {
          primary_key: ['\u0131d'],
          unique_keys: [['gro\u00DFe']],
          fields: [
            fld('id', both('o_id')),
            fld('grosse', both('g_col')),
            fld('sku', both('s_col')),
          ],
        }),
        ent('items', {
          primary_key: ['\u0131d'],
          fields: [fld('id', both('i_id'))],
        }),
      ],
      relationships: [{
        name: 'orders_to_items', from: 'orders', to: 'items',
        from_columns: ['\u017Fku'], to_columns: ['\u0131d'],
      }],
    };
    const vanillaUnicodeWithProfile = toYaml(doc('ossie', {
      ...vanillaUnicodeBase,
      nonportable_extensions: [{
        vendor_name: 'GOOGLE',
        data: {
          profiles: [{
            name: 'prod',
            entities: [
              {
                name: 'orders', source: BQ('orders_prod'),
                primary_key: ['\u0131d'], unique_keys: [['gro\u00DFe']],
                fields: [
                  fld('id', both('o_id')),
                  fld('grosse', both('g_col')),
                  fld('sku', both('s_col')),
                ],
              },
              {
                name: 'items', source: BQ('items_prod'),
                primary_key: ['\u0131d'],
                fields: [fld('id', both('i_id'))],
              },
            ],
            relationships: [{
              name: 'orders_to_items', from_columns: ['\u017Fku'], to_columns: ['\u0131d'],
            }],
          }],
        },
      }],
    }));
    const strictG = await importSemanticModelYaml(vanillaUnicodeWithProfile, {flavor: 'google', strict: true});
    expect(strictG.errors).toEqual([]);
    const strictModel = yaml.parse(strictG.files[0].content);
    expect(strictModel.entities[0].primary_key).toEqual(['id']);
    expect(strictModel.entities[0].unique_keys).toEqual([['grosse']]);
    expect(strictModel.entities[1].primary_key).toEqual(['id']);
    expect(strictModel.relationships[0].from_columns).toEqual(['sku']);
    expect(strictModel.relationships[0].to_columns).toEqual(['id']);
    const strictProf = yaml.parse(strictG.files[1].content);
    expect(strictProf.entities[0].primary_key).toEqual(['id']);
    expect(strictProf.entities[0].unique_keys).toEqual([['grosse']]);
    expect(strictProf.relationships[0].from_columns).toEqual(['sku']);
    expect(strictProf.relationships[0].to_columns).toEqual(['id']);
    expect(validatePushRequirements([{document: 'retail.yaml', model: loadModels(strictG.files[0].content).models[0]}]))
        .toEqual([]);

    const nonStrictG = await importSemanticModelYaml(
        toYaml(doc('ossie', vanillaUnicodeBase)), {flavor: 'google', strict: false});
    expect(nonStrictG.errors).toEqual([]);
    const nonStrictModel = yaml.parse(nonStrictG.files[0].content);
    expect(nonStrictModel.entities[0].primary_key).toEqual(['id']);
    expect(nonStrictModel.entities[0].unique_keys).toEqual([['grosse']]);
    expect(nonStrictModel.relationships[0].from_columns).toEqual(['sku']);
    expect(nonStrictModel.relationships[0].to_columns).toEqual(['id']);
    expect(validatePushRequirements([{document: 'retail.yaml', model: loadModels(nonStrictG.files[0].content).models[0]}]))
        .toEqual([]);
  });

  test('normalizes nonportable_dialects, drops OSSIE_SQL_2026 in third-party, and keeps loader refusal in first-party', async () => {
    const input = toYaml(doc('ossie', {
      datasets: [ent('orders', {
        fields: [
          fld('order_id', {sql: 'o_id', nonportable_dialects: [
            {dialect: 'bigquery', expression: 'o_id'},
            {dialect: 'MDX', expression: 'o_id'},
            {dialect: 'OSSIE_SQL_2026', expression: 'wrong_col'},
          ]}),
          fld('amount', {sql: 'o_amt', nonportable_dialects: [{dialect: 'ossie_sql_2026', expression: 'never_promote'}]}),
        ],
        metrics: [
          {name: 'kept_sql', expression: {sql: 'SUM(amount)', nonportable_dialects: [{dialect: 'MDX', expression: 'SUM(amount)'}]}},
          {name: 'dropped_m', expression: dExpr('OSSIE_SQL_2026', 'COUNT(*)')},
        ],
      })],
      metrics: [
        {name: 'top_ok', expression: {sql: 'SUM(orders.amount)', nonportable_dialects: [{dialect: 'ansi_sql', expression: 'SUM(orders.amount)'}]}},
        {name: 'top_drop', expression: dExpr('ORACLE', 'SUM(orders.amount)')},
      ],
    }));
    const res = await importSemanticModelYaml(input, {flavor: 'ossie', strict: false});
    expect(res.errors).toEqual([]);
    const out = yaml.parse(res.files[0].content);
    expect(out.datasets[0].fields[0].expression).toEqual({
      sql: 'o_id', nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'o_id'}],
    });
    expect(out.datasets[0].fields[1].expression).toEqual({sql: 'o_amt'});
    expect(out.datasets[0].metrics).toEqual([{name: 'kept_sql', expression: {sql: 'SUM(amount)'}}]);
    expect(out.metrics.map((m: any) => [m.name, m.expression.nonportable_dialects[0].dialect])).toEqual([['top_ok', 'ANSI_SQL']]);

    // Field with only OSSIE_SQL_2026 (no sql): never promoted to sql; vanilla fails, google unbinds.
    const onlyOssie = toYaml(doc('ossie', {
      datasets: [ent('orders', {fields: [fld('order_id', both('o_id')), fld('bad', dExpr('OSSIE_SQL_2026', 'col_bad'))]})],
    }));
    const vFail = await importSemanticModelYaml(onlyOssie, {flavor: 'ossie', strict: false});
    expect([vFail.ok, vFail.errors[0]]).toEqual([false, expect.stringContaining("field 'orders.bad': 'expression' has no entry")]);
    const gUnbind = await importSemanticModelYaml(onlyOssie, {flavor: 'google', strict: false});
    expect([gUnbind.ok, yaml.parse(gUnbind.files[0].content).entities[0].fields[1].expression]).toEqual([true, undefined]);

    // Non-string sql or legacy dialects alongside MDX must not prune metrics or unbind fields in third-party mode.
    for (const [label, d, want] of [
      ['field sql: 123 + MDX', doc('ossie', {datasets: [ent('orders', {fields: [fld('order_id', both('o_id')), fld('bad', {sql: 123, ...dExpr('MDX', 'x')})]})]}), '123'],
      ['field dialects + MDX', doc('ossie', {datasets: [ent('orders', {fields: [fld('order_id', both('o_id')), fld('bad', {dialects: [{dialect: 'BIGQUERY', expression: 'x'}], ...dExpr('MDX', 'x')})]})]}), "'dialects' was renamed"],
      ['ds metric sql: null + MDX', doc('ossie', {datasets: [ent('orders', {metrics: [{name: 'm', expression: {sql: null, ...dExpr('MDX', 'COUNT(*)')}}]})]}), 'empty'],
      ['model metric dialects + MDX', doc('ossie', {metrics: [{name: 'm', expression: {dialects: [{dialect: 'BIGQUERY', expression: 'COUNT(*)'}], ...dExpr('MDX', 'COUNT(*)')}}]}), "'dialects' was renamed"],
    ] as Array<[string, Record<string, unknown>, string]>) {
      const r = await importSemanticModelYaml(toYaml(d), {flavor: 'google', strict: false});
      expect([label, r.ok, r.errors[0]]).toEqual([label, false, expect.stringContaining(want)]);
    }

    // First-party (strict): OSSIE_SQL_2026 reaches loadModels's canonical refusal at all 3 expression levels,
    // and an entity-scoped metric with only an unsupported dialect reports strict errors (abstract entity advises removal).
    const canonical = "'OSSIE_SQL_2026' is not allowed in 'nonportable_dialects'; write portable OSSIE_SQL_2026 text in the 'sql' key";
    for (const [label, d, want] of [
      ['field upper', doc('google', {entities: [ent('orders', {fields: [fld('order_id', dExpr('OSSIE_SQL_2026', 'o_id'))]})]}), canonical],
      ['entity metric upper', doc('google', {entities: [ent('orders', {
        metrics: [{name: 'rev', expression: {sql: 'COUNT(*)', ...dExpr('OSSIE_SQL_2026', 'COUNT(*)')}}],
      })]}), canonical],
      ['model metric upper', doc('google', {metrics: [{name: 'rev', entity: 'orders', expression: dExpr('OSSIE_SQL_2026', 'SUM(orders.amount)')}]}), canonical],
      ['field lower', doc('google', {entities: [ent('orders', {fields: [fld('order_id', dExpr('ossie_sql_2026', 'o_id'))]})]}),
       "Unknown dialect 'ossie_sql_2026' in expression nonportable_dialects"],
      ['entity metric mdx strict', doc('google', {entities: [ent('orders', {metrics: [{name: 'rev', expression: dExpr('MDX', 'COUNT(*)')}]})]}),
       "metric 'orders.rev': remove the entry for unsupported dialect 'MDX'."],
    ] as Array<[string, Record<string, unknown>, string]>) {
      const r = await importSemanticModelYaml(toYaml(d), {flavor: 'google', strict: true});
      expect([label, r.ok, r.errors[0]]).toEqual([label, false, expect.stringContaining(want)]);
    }
    const absMdx = await importSemanticModelYaml(toYaml(doc('google', {
      entities: [{name: 'abs', abstract: true, fields: [{name: 'id'}], metrics: [{name: 'rev', expression: dExpr('MDX', 'COUNT(*)')}]}],
    })), {flavor: 'google', strict: true});
    expect(absMdx.ok).toBe(false);
    expect(absMdx.errors).toContain("metric 'abs.rev': 'expression' has no entry in a supported SQL dialect; remove the metric, since abstract entity 'abs' takes none.");

    // Non-ASCII dialect typos are treated as unsupported dialects in 0.3.0 (never folded to ASCII dialects or aliases).
    for (const bad of ['b\u0131gquery', 'google\u017fql', 'o\u00dfie_sql_2026']) {
      const tpBad = await importSemanticModelYaml(toYaml(doc('ossie', {
        datasets: [ent('orders', {fields: [fld('order_id', {sql: 'o_id', ...dExpr(bad, 'o_id')})]})],
      })), {flavor: 'ossie', strict: false});
      expect([bad, tpBad.ok, yaml.parse(tpBad.files[0].content).datasets[0].fields[0].expression])
          .toEqual([bad, true, {sql: 'o_id'}]);
      expect(tpBad.warnings).toContain(`field 'orders.order_id': dropped unsupported dialect '${bad}'.`);
      const fpBad = await importSemanticModelYaml(toYaml(doc('google', {
        entities: [ent('orders', {fields: [fld('order_id', {sql: 'o_id', ...dExpr(bad, 'o_id')})]})],
      })), {flavor: 'google', strict: true});
      expect([bad, fpBad.ok, fpBad.errors]).toEqual([
        bad, false, [`field 'orders.order_id': remove the entry for unsupported dialect '${bad}'.`],
      ]);
    }
  });

  test('relabels vendor aliases on fields/entity metrics, repairs entity metrics, and adapts third-party flavor', async () => {
    const spDb = 'spanner.googleapis.com/projects/p/instances/i/databases/db';
    const input = toYaml(doc('ossie', {
      datasets: [
        ent('sp_orders', {
          source: SP('orders'), primary_key: ['id'], fields: [fld('id', dExpr('GOOGLE_SQL', 'o_id'))],
          metrics: [
            {name: 'cnt', datatype: 'integer', description: 'a'.repeat(2005), expression: dExpr('GOOGLESQL', 'COUNT(*)')},
            {name: 'drop_only', expression: dExpr('MDX', 'COUNT(*)')},
          ],
        }),
        ent('al_orders', {
          source: ALLOY('orders'), primary_key: ['id'], fields: [fld('id', dExpr('POSTGRESQL', 'o_id'))],
          metrics: [
            {name: 'al_cnt', datatype: 'Opaque', expression: dExpr('POSTGRESQL', 'COUNT(*)')},
            {name: 'ts_cnt', expression: dExpr('TSQL', 'COUNT(*)')},
          ],
        }),
        ent('empty_ds', {
          primary_key: ['id'], fields: [fld('id', bq('id'))],
          metrics: [{name: 'only_bad', expression: dExpr('MDX', 'COUNT(*)')}],
        }),
      ],
    }));
    const res = await importSemanticModelYaml(input, {
      flavor: 'ossie', strict: false,
      readDialects: async () => ({dialects: new Map([[spDb, 'SPANNER']]), databases: new Map(), failures: new Map()}),
    });
    expect(res.errors).toEqual([]);
    const out = yaml.parse(res.files[0].content);
    expect(out.datasets[0].fields[0].expression.nonportable_dialects[0].dialect).toBe('SPANNER');
    expect(out.datasets[0].metrics).toEqual([{
      name: 'cnt', datatype: 'Integer', description: 'a'.repeat(2000),
      expression: {nonportable_dialects: [{dialect: 'SPANNER', expression: 'COUNT(*)'}]},
    }]);
    expect(out.datasets[1].fields[0].expression.nonportable_dialects[0].dialect).toBe('ALLOYDB');
    expect(out.datasets[1].metrics.map((m: any) => [m.name, m.datatype, m.expression.nonportable_dialects[0].dialect]))
        .toEqual([['al_cnt', undefined, 'ALLOYDB'], ['ts_cnt', undefined, 'SQLSERVER']]);
    expect('metrics' in out.datasets[2]).toBe(false);

    // Duplicate collision when vendor alias maps to an existing dialect on an entity-scoped metric.
    const dup = toYaml(doc('ossie', {
      datasets: [ent('orders', {metrics: [{name: 'm', expression: {nonportable_dialects: [
        {dialect: 'GOOGLE_SQL', expression: 'COUNT(*)'}, {dialect: 'BIGQUERY', expression: 'COUNT(*)'},
      ]}}]})],
    }));
    const dupRes = await importSemanticModelYaml(dup, {flavor: 'ossie', strict: false});
    expect([dupRes.ok, dupRes.errors[0]]).toEqual([false, expect.stringContaining("metric 'orders.m': dialect 'GOOGLE_SQL' names 'BIGQUERY'")]);

    // Third-party 0.3.0.dev0 -> google wraps ai_context custom keys (including entity metrics), keeps relationship description,
    // removes schema line; -> ossie moves relationship description into a GOOGLE object block.
    const tpDoc = '# yaml-language-server: $schema=./ossie-schema.json\n' + toYaml(doc('ossie', {
      datasets: [ent('orders', {metrics: [{name: 'rev', ai_context: {synonyms: ['r'], tier: 'gold'}, expression: {sql: 'COUNT(*)'}}]})],
      relationships: [{name: 'self_r', from: 'orders', to: 'orders', from_columns: ['order_id'], to_columns: ['order_id'], description: 'Self link'}],
    }));
    let overwritesCalled = false;
    const gConv = await importSemanticModelYaml(tpDoc, {
      flavor: 'google', strict: false,
      overwritesInput: async files => {
        overwritesCalled = files[0].content.includes('0.3.0.dev0/google');
        return true;
      },
    });
    expect([gConv.errors, overwritesCalled]).toEqual([[], true]);
    const gOut = yaml.parse(gConv.files[0].content);
    expect([gOut.version, 'entities' in gOut, gOut.relationships[0].description]).toEqual(['0.3.0.dev0/google', true, 'Self link']);
    expect(gOut.entities[0].metrics[0].ai_context).toEqual({synonyms: ['r'], custom: {tier: 'gold'}});
    expect(gConv.warnings[0]).toContain('Removed the editor schema line');
    expect(gConv.warnings.some(w =>
        w.includes("metric 'orders.rev'") &&
        w.includes("kcmd import <file> --input first-party --flavor google --transpile"))).toBe(true);

    // __proto__ custom ai_context member in third-party 0.3.0.dev0 -> google is preserved for protoMemberError.
    const protoYaml =
        `version: 0.3.0.dev0\nname: retail\nai_context:\n  __proto__: bad\n` +
        `datasets:\n  - name: orders\n    source: ${BQ('orders')}\n    primary_key: [order_id]\n` +
        `    fields:\n      - name: order_id\n        expression: {sql: o_id}\n`;
    const protoRes = await importSemanticModelYaml(protoYaml, {flavor: 'google', strict: false});
    expect([protoRes.ok, protoRes.errors[0]]).toEqual([
      false, expect.stringContaining("custom ai_context member '__proto__' is not supported"),
    ]);

    const vRel = await importSemanticModelYaml(tpDoc, {flavor: 'ossie', strict: false});
    expect(vRel.errors).toEqual([]);
    const vRelOut = yaml.parse(vRel.files[0].content);
    expect([vRelOut.relationships[0].description, vRelOut.relationships[0].nonportable_extensions]).toEqual([
      undefined, [{vendor_name: 'GOOGLE', data: {description: 'Self link'}}],
    ]);
  });
});

describe('0.3.0 first-party flavor conversion (0.3.0.dev0 <-> 0.3.0.dev0/google)', () => {
  test('round-trips Google model + profile files to vanilla 0.3.0.dev0 and back', async () => {
    const googleYaml = '# yaml-language-server: $schema=./ossie-google-schema-0.3.json\n' + toYaml({
      version: '0.3.0.dev0/google', name: 'retail',
      deployments: [{name: 'prod_g', target: BQ_GRAPH, profile: 'prod'}],
      ai_context: {instructions: 'Model guidance', custom: {team: 'bi'}},
      nonportable_extensions: [{vendor_name: 'DBT', data: {project: 'core'}}],
      entities: [
        ent('base', {primary_key: ['id'], fields: [fld('id', both('b_id'))]}),
        ent('customers', {primary_key: ['id'], fields: [fld('id', both('c_id'))]}),
        ent('orders', {
          extends: ['base'], primary_key: ['id'], ai_context: {custom: {owner: 'ops'}},
          fields: [
            fld('id', both('o_id')), fld('cust_id', both('c_id')),
            fld('amount', both('o_amt'), {
              ai_context: {custom: {unit: 'usd'}},
              nonportable_extensions: [{vendor_name: 'DBT', data: {col: 'amt'}}],
            }),
          ],
          metrics: [
            {name: 'order_total',
              ai_context: {synonyms: ['rev'], custom: {tier: 'gold'}},
              expression: both('SUM(amount)'),
              nonportable_extensions: [{vendor_name: 'DBT', data: {tag: 'core'}}]},
            {name: 'empty_ai', ai_context: {custom: {}}, expression: both('COUNT(*)')},
          ],
        }),
      ],
      relationships: [{
        name: 'orders_to_customers', from: 'orders', to: 'customers',
        from_columns: ['cust_id'], to_columns: ['id'],
        description: 'Order belongs to customer', ai_context: {custom: {verified: true}},
      }],
      metrics: [{
        name: 'order_rows', entity: 'orders',
        ai_context: {custom: {tier: 'p0'}},
        expression: both('COUNT(*)'),
      }],
    });
    const prodProfile = {
      fileName: 'retail.profile.prod.yaml',
      content: toYaml({
        name: 'prod', metrics_exclude: ['orders.order_total'],
        entities: [
          {name: 'base', source: BQ('base_prod'), fields: [fld('id', both('b_id_prod'))]},
          {name: 'customers', source: BQ('customers_prod'), fields: [fld('id', both('c_id_prod'))]},
          {name: 'orders', source: BQ('orders_prod'),
            fields: [fld('id', both('o_id_prod')), fld('cust_id', both('c_id_prod')), fld('amount', both('amt_prod'))]},
        ],
      }),
    };

    const toVanilla = await importSemanticModelYaml(googleYaml, {
      flavor: 'ossie', strict: true, profileFiles: [prodProfile],
    });
    expect(toVanilla.errors).toEqual([]);
    expect([toVanilla.files.length, toVanilla.files[0].fileName]).toEqual([1, 'retail.yaml']);
    expect(toVanilla.warnings[0]).toContain('Removed the editor schema line');

    const vParsed = yaml.parse(toVanilla.files[0].content);
    const modelGoogle = vParsed.nonportable_extensions.find((e: any) => e.vendor_name === 'GOOGLE');
    expect([vParsed.version, 'datasets' in vParsed, 'entities' in vParsed, 'deployments' in vParsed, typeof modelGoogle.data])
        .toEqual(['0.3.0.dev0', true, false, false, 'object']);
    expect(modelGoogle.data.deployments).toEqual([{name: 'prod_g', target: BQ_GRAPH, profile: 'prod'}]);
    expect(modelGoogle.data.profiles).toHaveLength(1);
    expect(vParsed.nonportable_extensions.find((e: any) => e.vendor_name === 'DBT').data).toEqual({project: 'core'});
    expect(vParsed.datasets[2].nonportable_extensions.find((e: any) => e.vendor_name === 'GOOGLE').data)
        .toEqual({extends: ['base']});
    expect([vParsed.relationships[0].description, vParsed.relationships[0].nonportable_extensions[0].data])
        .toEqual([undefined, {description: 'Order belongs to customer'}]);
    expect([vParsed.metrics[0].entity, vParsed.metrics[0].nonportable_extensions[0].data])
        .toEqual([undefined, {entity: 'orders'}]);
    expect(vParsed.ai_context).toEqual({instructions: 'Model guidance', team: 'bi'});
    expect(vParsed.datasets[2].metrics[0].ai_context).toEqual({synonyms: ['rev'], tier: 'gold'});
    expect('ai_context' in vParsed.datasets[2].metrics[1]).toBe(false);

    const backGoogle = await importSemanticModelYaml(toVanilla.files[0].content, {flavor: 'google', strict: true});
    expect(backGoogle.errors).toEqual([]);
    expect(backGoogle.files.map(f => f.fileName)).toEqual(['retail.yaml', 'retail.profile.prod.yaml']);
    const gParsed = yaml.parse(backGoogle.files[0].content);
    expect([gParsed.version, 'entities' in gParsed, 'datasets' in gParsed]).toEqual(['0.3.0.dev0/google', true, false]);
    expect(gParsed.entities[2].metrics[0].ai_context).toEqual({synonyms: ['rev'], custom: {tier: 'gold'}});
    expect(gParsed.nonportable_extensions).toEqual([{vendor_name: 'DBT', data: {project: 'core'}}]);

    expect(loadModels(backGoogle.files[0].content).models[0]).toEqual(loadModels(googleYaml).models[0]);
    expect(loadProfileFile(backGoogle.files[1].content, 'prod'))
        .toEqual(loadProfileFile(prodProfile.content, 'prod'));

    // While KCMD_OSSIE_0_3_KC_METADATA is off, cardinality, display_name, and
    // extended_metadata stop strict first-party conversion and warn on
    // third-party conversion while preserving fields. With the flag on, both
    // succeed cleanly.
    const withMetadata = toYaml({
      version: '0.3.0.dev0/google', name: 'retail',
      entities: [
        ent('customers', {primary_key: ['id'], fields: [fld('id', both('c_id'), {display_name: 'Customer ID', extended_metadata: {hidden: true}})]}),
        ent('orders', {
          primary_key: ['id'],
          fields: [fld('id', both('o_id')), fld('cust_id', both('c_id')), fld('amount', both('o_amt'))],
          metrics: [{name: 'order_total', display_name: 'Order Total', extended_metadata: {desired_direction: 'higher_is_better'}, expression: both('SUM(amount)')}],
        }),
      ],
      relationships: [{name: 'customers_to_orders', from: 'customers', to: 'orders', from_columns: ['id'], to_columns: ['cust_id'], cardinality: 'OneToMany'}],
    });
    const tpWithMetadata = toYaml({
      version: '0.3.0.dev0', name: 'retail',
      datasets: [
        ent('customers', {primary_key: ['id'], fields: [fld('id', both('c_id'), {display_name: 'Customer ID', extended_metadata: {hidden: true}})]}),
        ent('orders', {
          primary_key: ['id'],
          fields: [fld('id', both('o_id')), fld('cust_id', both('c_id')), fld('amount', both('o_amt'))],
          metrics: [{name: 'order_total', display_name: 'Order Total', extended_metadata: {desired_direction: 'higher_is_better'}, expression: both('SUM(amount)')}],
        }),
      ],
      relationships: [{name: 'customers_to_orders', from: 'customers', to: 'orders', from_columns: ['id'], to_columns: ['cust_id'], cardinality: 'OneToMany'}],
    });

    await withOssie03KcMetadata(undefined, async () => {
      const blocked = await importSemanticModelYaml(withMetadata, {flavor: 'ossie', strict: true});
      expect(blocked.ok).toBe(false);
      expect(blocked.errors.join('\n')).toContain('Knowledge Catalog cannot store');
      const tpBlocked = await importSemanticModelYaml(tpWithMetadata, {flavor: 'google', strict: false});
      expect(tpBlocked.errors).toEqual([]);
      expect(tpBlocked.warnings.join('\n')).toContain('Knowledge Catalog cannot store');
      const tpBlockedOut = yaml.parse(tpBlocked.files[0].content);
      expect(tpBlockedOut.relationships[0].cardinality).toBe('OneToMany');
      expect(tpBlockedOut.entities[0].fields[0].display_name).toBe('Customer ID');
    });

    await withOssie03KcMetadata('1', async () => {
      const okStrict = await importSemanticModelYaml(withMetadata, {flavor: 'ossie', strict: true});
      expect([okStrict.ok, okStrict.errors]).toEqual([true, []]);
      const strictOut = yaml.parse(okStrict.files[0].content);
      expect(strictOut.relationships[0].cardinality).toBe('OneToMany');
      expect(strictOut.datasets[0].fields[0].display_name).toBe('Customer ID');
      expect(strictOut.datasets[0].fields[0].extended_metadata).toEqual({hidden: true});

      const tpConv = await importSemanticModelYaml(tpWithMetadata, {flavor: 'google', strict: false});
      expect([tpConv.errors, tpConv.warnings]).toEqual([[], []]);
      const tpOut = yaml.parse(tpConv.files[0].content);
      expect(tpOut.relationships[0].cardinality).toBe('OneToMany');
      expect(tpOut.entities[0].fields[0].display_name).toBe('Customer ID');
      expect(tpOut.entities[0].fields[0].extended_metadata).toEqual({hidden: true});
      expect(tpOut.entities[1].metrics[0].display_name).toBe('Order Total');
      expect(tpOut.entities[1].metrics[0].extended_metadata).toEqual({desired_direction: 'higher_is_better'});
    });
  });

  test('refuses Google-only 0.3.0 constructs when converting to vanilla 0.3.0.dev0', async () => {
    const gapDoc = toYaml({
      version: '0.3.0.dev0/google', name: 'retail',
      actions: [{name: 'refund', description: 'Issue refund', affects: [{concept: 'orders', operation: 'modify'}]}],
      constraints: [{name: 'pos', judgment: 'orders.id is positive', on_violation: 'warn'}],
      entities: [{name: 'abs', abstract: true, fields: [{name: 'k'}]}, {name: 'orders', fields: [{name: 'id'}]}],
      relationships: [{name: 'r', from: 'orders', to: 'orders'}],
    });
    const res = await importSemanticModelYaml(gapDoc, {flavor: 'ossie', strict: true});
    expect(res.ok).toBe(false);
    const out = res.errors.join('\n');
    for (const needle of [
      "action 'refund' is not supported in version '0.3.0.dev0'",
      "constraint 'pos' is not supported in version '0.3.0.dev0'",
      "entity 'abs' is 'abstract'", "entity 'orders' has no 'source'",
      "field 'orders.id' has no 'expression'", "relationship 'r' has no join columns",
    ]) expect(out).toContain(needle);
  });

  test('unquotes vanilla 0.3.0.dev0 keys and joins on model and GOOGLE-block profiles when converting to google', async () => {
    const vanillaQuoted = toYaml({
      version: '0.3.0.dev0', name: 'retail',
      nonportable_extensions: [{
        vendor_name: 'GOOGLE',
        data: {
          profiles: [{
            name: 'prod',
            entities: [
              {name: 'base', source: BQ('base_p'), fields: [fld('order_id', both('b_p'))]},
              {name: 'customers', source: BQ('cust_p'), fields: [fld('id', both('c_p'))]},
              {name: 'reserved_ds', source: BQ('res_p'), primary_key: ['"ORDER"'], fields: [fld('order', both('r_p'))]},
              {name: 'orders', source: BQ('ord_p'), primary_key: ['"ORDER_ID"'],
                unique_keys: [['"AMOUNT"'], ['"BASE_CODE"']],
                fields: [fld('order_id', both('o_p')), fld('cust_id', both('c_p')), fld('amount', both('a_p'))]},
            ],
            relationships: [{name: 'o_to_c', from_columns: ['"CUST_ID"'], to_columns: ['"ID"']}],
          }],
        },
      }],
      datasets: [
        ent('base', {primary_key: ['"ORDER_ID"'], fields: [
          fld('order_id', both('b_id')), fld('base_code', both("'B'")),
        ]}),
        ent('customers', {primary_key: ['"ID"'], fields: [fld('id', both('c_id'))]}),
        ent('reserved_ds', {primary_key: ['"ORDER"'], fields: [fld('order', both('o_ord'))]}),
        ent('orders', {
          primary_key: ['"ORDER_ID"'], unique_keys: [['"AMOUNT"'], ['"BASE_CODE"']],
          fields: [fld('order_id', both('o_id')), fld('cust_id', both('c_id')), fld('amount', both('o_amt'))],
          nonportable_extensions: [{vendor_name: 'GOOGLE', data: {extends: ['base']}}],
        }),
      ],
      relationships: [{name: 'o_to_c', from: 'orders', to: 'customers', from_columns: ['"CUST_ID"'], to_columns: ['"ID"']}],
    });
    const fp = await importSemanticModelYaml(vanillaQuoted, {flavor: 'google', strict: true});
    expect(fp.errors).toEqual([]);
    const fpModel = yaml.parse(fp.files[0].content);
    expect([fpModel.entities[0].primary_key, fpModel.entities[2].primary_key, fpModel.entities[3].primary_key])
        .toEqual([['order_id'], ['order'], ['order_id']]);
    expect(fpModel.entities[3].unique_keys).toEqual([['amount'], ['base_code']]);
    expect([fpModel.relationships[0].from_columns, fpModel.relationships[0].to_columns]).toEqual([['cust_id'], ['id']]);
    const fpProf = yaml.parse(fp.files[1].content);
    expect([fpProf.entities[2].primary_key, fpProf.entities[3].primary_key, fpProf.entities[3].unique_keys])
        .toEqual([['order'], ['order_id'], [['amount'], ['base_code']]]);
    expect([fpProf.relationships[0].from_columns, fpProf.relationships[0].to_columns]).toEqual([['cust_id'], ['id']]);

    // Third-party vanilla -> --flavor google also unquotes model keys and joins; unresolved '"MISSING"' stays and fails.
    const tpQuoted = toYaml(doc('ossie', {
      datasets: [
        ent('customers', {primary_key: ['"ID"'], fields: [fld('id', both('c_id'))]}),
        ent('reserved_ds', {primary_key: ['"ORDER"'], fields: [fld('order', both('o_ord'))]}),
        ent('orders', {
          primary_key: ['"ORDER_ID"'], unique_keys: [['"AMOUNT"']],
          fields: [fld('order_id', both('o_id')), fld('cust_id', both('c_id')), fld('amount', both('o_amt'))],
        }),
      ],
      relationships: [{name: 'o_to_c', from: 'orders', to: 'customers', from_columns: ['"CUST_ID"'], to_columns: ['"ID"']}],
    }));
    const tp = await importSemanticModelYaml(tpQuoted, {flavor: 'google', strict: false});
    expect(tp.errors).toEqual([]);
    const tpModel = yaml.parse(tp.files[0].content);
    expect([tpModel.entities[1].primary_key, tpModel.entities[2].primary_key, tpModel.entities[2].unique_keys])
        .toEqual([['order'], ['order_id'], [['amount']]]);
    expect([tpModel.relationships[0].from_columns, tpModel.relationships[0].to_columns]).toEqual([['cust_id'], ['id']]);

    const unresolved = toYaml(doc('ossie', {datasets: [ent('orders', {primary_key: ['"MISSING"']})]}));
    for (const strict of [false, true]) {
      const bad = await importSemanticModelYaml(unresolved, {flavor: 'google', strict});
      expect([strict, bad.ok, bad.errors[0]]).toEqual([
        strict, false, expect.stringContaining(`Field name '"MISSING"' is not valid`),
      ]);
    }

    // Cyclic GOOGLE-block `extends` terminates during key unquoting and reports the cycle.
    const cyclic = toYaml(doc('ossie', {
      datasets: [
        ent('a', {primary_key: ['"ID"'], fields: [fld('id', both('a_id'))], nonportable_extensions: [{vendor_name: 'GOOGLE', data: {extends: ['b']}}]}),
        ent('b', {primary_key: ['"ID"'], fields: [fld('id', both('b_id'))], nonportable_extensions: [{vendor_name: 'GOOGLE', data: {extends: ['a']}}]}),
      ],
    }));
    const cyc = await importSemanticModelYaml(cyclic, {flavor: 'google', strict: true});
    expect(cyc.ok).toBe(false);
    expect(cyc.errors.join('\n')).toMatch(/cycle/i);
  });
});

describe('0.3.0 unanchored metric sql precedence', () => {
  test.each([
    ['RANK()', 'requires an OVER clause'],
    ['"SUM"(1)', 'calls the quoted name "SUM"'],
    ['NTILE(4) OVER ()', 'with no ORDER BY, which NTILE needs'],
  ])('reports loadModels sql refusal first for invalid unanchored metric %s', async (sql, want) => {
    for (const [flavor, strict] of [['google', true], ['ossie', true], ['ossie', false]] as const) {
      const res = await importSemanticModelYaml(
          toYaml(doc(flavor, {metrics: [{name: 'bad_m', expression: {sql}}]})), {flavor, strict});
      expect([flavor, strict, res.ok]).toEqual([flavor, strict, false]);
      expect(res.errors[0]).toContain(want);
      expect(res.errors[0]).not.toContain('reaches no declared');
    }
  });

  test('still infers anchor for single-entity sql and flags valid unanchored sql', async () => {
    const ok = await importSemanticModelYaml(toYaml(doc('ossie', {
      metrics: [
        {name: 'm_bare', expression: both('SUM(orders.amount)')},
        {name: 'm_quoted', expression: {sql: 'SUM("ORDERS".amount)', ...bq('SUM(orders.amount)')}},
      ],
    })), {flavor: 'ossie', strict: false});
    expect(ok.errors).toEqual([]);
    expect(loadModels(ok.files[0].content).models[0].metrics.map(m => m.entity)).toEqual(['orders', 'orders']);

    const unanchored = toYaml(doc('ossie', {metrics: [{name: 'row_cnt', expression: {sql: 'COUNT(*)'}}]}));
    const strictRes = await importSemanticModelYaml(unanchored, {flavor: 'ossie', strict: true});
    expect([strictRes.ok, strictRes.errors[0]]).toEqual([false, expect.stringContaining('reaches no declared dataset')]);
    const tpRes = await importSemanticModelYaml(unanchored, {flavor: 'ossie', strict: false});
    expect([tpRes.ok, yaml.parse(tpRes.files[0].content).metrics]).toEqual([true, undefined]);
    expect(tpRes.warnings.some(w => w.includes('removed unanchored metric'))).toBe(true);

    // Unanchored metrics with OSSIE_SQL_2026 in nonportable_dialects or legacy dialects: defer to loadModels.
    const twoEnts = [ent('orders'), ent('customers', {primary_key: ['id'], fields: [fld('id', both('c_id'))]})];
    for (const [label, expr, strict, want] of [
      ['OSSIE_SQL_2026 count(*)', dExpr('OSSIE_SQL_2026', 'COUNT(*)'), true, "'OSSIE_SQL_2026' is not allowed in 'nonportable_dialects'"],
      ['OSSIE_SQL_2026 cross-entity', dExpr('OSSIE_SQL_2026', 'SUM(orders.amount) + COUNT(customers.id)'), true, "'OSSIE_SQL_2026' is not allowed in 'nonportable_dialects'"],
      ['ossie_sql_2026 count(*)', dExpr('ossie_sql_2026', 'COUNT(*)'), true, "Unknown dialect 'ossie_sql_2026'"],
      ['padded OSSIE_SQL_2026', dExpr(' OSSIE_SQL_2026 ', 'COUNT(*)'), true, "Unknown dialect ' OSSIE_SQL_2026 '"],
      ['sql + dialects strict', {sql: 'COUNT(*)', dialects: [{dialect: 'BIGQUERY', expression: 'COUNT(*)'}]}, true, "'dialects' was renamed to 'nonportable_dialects'"],
      ['sql + dialects third-party', {sql: 'COUNT(*)', dialects: [{dialect: 'BIGQUERY', expression: 'COUNT(*)'}]}, false, "'dialects' was renamed to 'nonportable_dialects'"],
      ['extra expr key', {sql: 'COUNT(*)', extra: 1}, true, "unknown key 'extra'"],
      ['extra dialect key', {nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'COUNT(*)', extra: 1}]}, true, "unknown key 'extra'"],
      ['dup dialects', {nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'COUNT(*)'}, {dialect: 'BIGQUERY', expression: 'COUNT(*)'}]}, true, "Duplicate dialect 'BIGQUERY'"],
    ] as Array<[string, Record<string, unknown>, boolean, string]>) {
      const r = await importSemanticModelYaml(
          toYaml(doc('ossie', {datasets: twoEnts, metrics: [{name: 'm', expression: expr}]})),
          {flavor: 'ossie', strict});
      expect([label, r.ok, r.errors[0]]).toEqual([label, false, expect.stringContaining(want)]);
      expect(r.errors[0]).not.toContain('reaches');
    }
  });
});

describe('0.3.0 join-key coverage warnings on early-returning third-party imports', () => {
  test('emits 0.3.0 join-key coverage warnings on non-strict third-party import with bare sources without duplicating when sources are accepted', async () => {
    const model = toYaml(doc('ossie', {
      datasets: [
        ent('orders', {
          source: 'orders', primary_key: ['id'],
          fields: [fld('id', {sql: 'o_id'}), fld('customer_code', {sql: 'c_code'})],
        }),
        ent('customers', {
          source: 'customers', primary_key: ['id'],
          fields: [fld('id', {sql: 'c_id'}), fld('code', {sql: 'c_code'})],
        }),
      ],
      relationships: [
        {name: 'orders_to_customers', from: 'orders', to: 'customers', from_columns: ['customer_code'], to_columns: ['code']},
        {name: 'customers_to_orders', from: 'customers', to: 'orders', cardinality: 'OneToMany', from_columns: ['code'], to_columns: ['customer_code']},
        {name: 'orders_by_id', from: 'orders', to: 'customers', from_columns: ['id'], to_columns: ['id']},
      ],
    }));

    const expected = [
      'relationship \'orders_to_customers\' in model \'retail\' (retail): its to_columns ["code"] cover no primary or unique key of \'customers\'; join on every field of one of its keys.',
      'relationship \'customers_to_orders\' in model \'retail\' (retail): its from_columns ["code"] cover no primary or unique key of \'customers\'; join on every field of one of its keys.',
    ];

    const bare = await importSemanticModelYaml(model, {flavor: 'ossie', strict: false});
    expect(bare.ok).toBe(true);
    expect(bare.warnings.some(w => w.includes('not a valid GCP resource name'))).toBe(true);
    expect(bare.warnings.filter(w => w.includes('cover no primary or unique key'))).toEqual(expected);

    const prefixed = await importSemanticModelYaml(model, {
      flavor: 'ossie', strict: false, sourcePrefix: 'bigquery.googleapis.com/projects/p/datasets/d',
    });
    expect(prefixed.ok).toBe(true);
    expect(prefixed.warnings.some(w => w.includes('not a valid GCP resource name'))).toBe(false);
    expect(prefixed.warnings.filter(w => w.includes('cover no primary or unique key'))).toEqual(expected);
  });

  test('emits Knowledge Catalog metadata warnings on default third-party import with bare or mixed sources and respects KCMD_OSSIE_0_3_KC_METADATA', async () => {
    const singleBare = toYaml(doc('ossie', {
      datasets: [ent('orders', {
        source: 'orders', primary_key: ['id'],
        fields: [
          fld('id', {sql: 'o_id'}, {display_name: 'Order ID', extended_metadata: {hidden: true}}),
          fld('amount', {sql: 'o_amt'}),
        ],
        metrics: [{name: 'gross', display_name: 'Gross', extended_metadata: {desired_direction: 'higher_is_better'}, expression: {sql: 'SUM(amount)'}}],
      })],
      metrics: [{name: 'model_gross', display_name: 'Model Gross', extended_metadata: {hidden: false}, expression: {sql: 'SUM(orders.amount)'}}],
    }));
    const mixed = toYaml(doc('ossie', {
      datasets: [
        ent('customers', {
          source: BQ('customers'), primary_key: ['id'],
          fields: [fld('id', both('c_id'), {display_name: 'Customer ID'})],
        }),
        ent('orders', {
          source: 'orders', primary_key: ['id'],
          fields: [fld('id', {sql: 'o_id'}), fld('cust_id', {sql: 'c_id'}), fld('amount', {sql: 'o_amt'})],
          metrics: [{name: 'gross', display_name: 'Gross', expression: {sql: 'SUM(amount)'}}],
        }),
      ],
      relationships: [{name: 'cust_orders', from: 'customers', to: 'orders', from_columns: ['id'], to_columns: ['cust_id'], cardinality: 'OneToMany'}],
      metrics: [{name: 'total_gross', extended_metadata: {desired_direction: 'higher_is_better'}, expression: {sql: 'SUM(orders.amount)'}}],
    }));

    const cases: Array<[string, string, Parameters<typeof importSemanticModelYaml>[1], string[]]> = [
      ['single bare dataset', singleBare, {flavor: 'ossie', strict: false}, [
        "field 'orders.id' sets 'display_name' and 'extended_metadata'",
        "metric 'orders.gross' sets 'display_name' and 'extended_metadata'",
        "metric 'model_gross' sets 'display_name' and 'extended_metadata'",
      ]],
      ['mixed resolved and bare datasets', mixed, {flavor: 'ossie', strict: false}, [
        "relationship 'cust_orders' declares 'cardinality: OneToMany'",
        "field 'customers.id' sets 'display_name'",
        "metric 'orders.gross' sets 'display_name'",
        "metric 'total_gross' sets 'extended_metadata'",
      ]],
      ['bare source completed via --source-prefix', singleBare, {
        flavor: 'ossie', strict: false, sourcePrefix: 'bigquery.googleapis.com/projects/p/datasets/d',
      }, [
        "field 'orders.id' sets 'display_name' and 'extended_metadata'",
        "metric 'orders.gross' sets 'display_name' and 'extended_metadata'",
        "metric 'model_gross' sets 'display_name' and 'extended_metadata'",
      ]],
    ];

    await withOssie03KcMetadata(undefined, async () => {
      for (const [, input, opts, needles] of cases) {
        const res = await importSemanticModelYaml(input, opts);
        expect([res.ok, res.errors, res.files.length]).toEqual([true, [], 1]);
        const kc = res.warnings.filter(w => w.includes('Knowledge Catalog cannot store'));
        expect(kc).toHaveLength(1);
        for (const n of needles) expect(kc[0]).toContain(n);
      }
      const strictBare = await importSemanticModelYaml(singleBare, {flavor: 'ossie', strict: true});
      expect(strictBare.ok).toBe(false);
      expect(strictBare.errors.join('\n')).toContain('not a valid GCP resource name');
      const strictPrefixed = await importSemanticModelYaml(singleBare, {
        flavor: 'ossie', strict: true, sourcePrefix: 'bigquery.googleapis.com/projects/p/datasets/d',
      });
      expect(strictPrefixed.ok).toBe(false);
      expect(strictPrefixed.errors.join('\n')).toContain('Knowledge Catalog cannot store');
    });

    await withOssie03KcMetadata('1', async () => {
      for (const [, input, opts] of cases) {
        const res = await importSemanticModelYaml(input, opts);
        expect([res.ok, res.errors]).toEqual([true, []]);
        expect(res.warnings.filter(w => w.includes('Knowledge Catalog cannot store'))).toEqual([]);
      }
      const strictOk = await importSemanticModelYaml(singleBare, {
        flavor: 'ossie', strict: true, sourcePrefix: 'bigquery.googleapis.com/projects/p/datasets/d',
      });
      expect([strictOk.ok, strictOk.errors]).toEqual([true, []]);
    });
  });
});

describe('BigQuery --transpile TIME refusals', () => {
  test('BigQuery --transpile declines visibly TIME-typed temporal calls, casts, percentiles, and AGG metrics while keeping EXTRACT(HOUR FROM TIME)', async () => {
    const input = toYaml(doc('ossie', {
      datasets: [ent('events', {
        source: BQ('events'), primary_key: ['id'],
        fields: [
          fld('id', {sql: 'id'}),
          fld('t', {sql: 't'}),
          fld('fmt_t', {sql: "TO_CHAR(TIME '10:30:00', 'HH24:MI:SS')"}),
          fld('coalesce_t', {sql: "TO_CHAR(COALESCE(t, TIME '00:00:00'), 'HH24:MI:SS')"}),
          fld('trunc_t', {sql: "DATE_TRUNC('hour', CURRENT_TIME)"}),
          fld('add_t', {sql: 'DATEADD(hour, 1, CAST(t AS TIME))'}),
          fld('diff_t', {sql: "DATEDIFF(minute, t, TIME '10:30:00')"}),
          fld('cast_t', {sql: "CAST(TIME '10:30:00' AS TIMESTAMP)"}),
          fld('pdisc_t', {sql: "TO_CHAR(PERCENTILE_DISC(0.5) WITHIN GROUP (ORDER BY TIME '10:30:00') OVER (), 'HH24:MI')"}),
          fld('hr_t', {sql: "EXTRACT(HOUR FROM TIME '10:30:00')"}),
        ],
        metrics: [
          {name: 'max_t', expression: {sql: "MAX(COALESCE(t, TIME '10:30:00'))"}},
        ],
      })],
      metrics: [
        {name: 'fmt_agg_t', expression: {sql: "TO_CHAR(AGG(events.max_t), 'HH24:MI')"}},
        {name: 'hr_agg_t', expression: {sql: 'EXTRACT(HOUR FROM AGG(events.max_t))'}},
      ],
    }));
    const res = await importSemanticModelYaml(input, {flavor: 'ossie', strict: false, transpile: true});
    expect([res.ok, res.errors]).toEqual([true, []]);
    const parsed = yaml.parse(res.files[0].content);
    const fields = parsed.datasets[0].fields;
    for (const name of ['fmt_t', 'coalesce_t', 'trunc_t', 'add_t', 'diff_t', 'cast_t', 'pdisc_t']) {
      expect(fields.find((f: any) => f.name === name).expression.nonportable_dialects).toBeUndefined();
      expect(res.warnings.some(w => w.includes(`events.${name}`) && w.includes('left untranslated'))).toBe(true);
    }
    expect(fields.find((f: any) => f.name === 'hr_t').expression.nonportable_dialects)
        .toEqual([{dialect: 'BIGQUERY', expression: "EXTRACT(HOUR FROM TIME '10:30:00')"}]);
    expect(parsed.metrics.find((m: any) => m.name === 'fmt_agg_t').expression.nonportable_dialects).toBeUndefined();
    expect(res.warnings.some(w => w.includes('fmt_agg_t') && w.includes('left untranslated'))).toBe(true);
    expect(parsed.metrics.find((m: any) => m.name === 'hr_agg_t').expression.nonportable_dialects)
        .toEqual([{dialect: 'BIGQUERY', expression: "EXTRACT(HOUR FROM (MAX(COALESCE(events.t, TIME '10:30:00'))))"}]);
  });
});

describe('ai_context custom keys, exact JSON defaults, and bare-source hints', () => {
  test('round-trips ai_context custom keys named toString/valueOf and keys containing newlines (b/601548532, b/601549340)', async () => {
    const vanilla = toYaml(doc('ossie', {
      ai_context: {toString: 'hello', valueOf: 'world', 'line1\nline2': 'note'},
      datasets: [ent('orders', {ai_context: {toString: 'ds_val'}})],
    }));
    const toGoogle = await importSemanticModelYaml(vanilla, {flavor: 'google', strict: false});
    expect([toGoogle.ok, toGoogle.errors]).toEqual([true, []]);
    const loadedG = loadModels(toGoogle.files[0].content).models[0];
    expect(loadedG.aiContext?.instructions).toBeUndefined();
    expect(loadedG.aiContext?.additionalProperties).toEqual(
        {toString: 'hello', valueOf: 'world', 'line1\nline2': 'note'});
    expect(loadedG.entities[0].aiContext?.additionalProperties).toEqual({toString: 'ds_val'});

    const toVanilla = await importSemanticModelYaml(
        toGoogle.files[0].content, {flavor: 'ossie', strict: true});
    expect([toVanilla.ok, toVanilla.errors]).toEqual([true, []]);
    const loadedV = loadModels(toVanilla.files[0].content).models[0];
    expect(loadedV.aiContext?.instructions).toBeUndefined();
    expect(loadedV.aiContext?.additionalProperties).toEqual(
        {toString: 'hello', valueOf: 'world', 'line1\nline2': 'note'});

    const backGoogle = await importSemanticModelYaml(
        toVanilla.files[0].content, {flavor: 'google', strict: true});
    expect([backGoogle.ok, backGoogle.errors]).toEqual([true, []]);
    expect(loadModels(backGoogle.files[0].content).models[0].aiContext?.additionalProperties)
        .toEqual({toString: 'hello', valueOf: 'world', 'line1\nline2': 'note'});
  });

  test('first-party JSON import and loadModels preserve exact 64-bit Integer and Decimal action defaults while still refusing inexact extension data (b/601548813)', async () => {
    const json = JSON.stringify({
      version: '0.3.0.dev0/google',
      name: 'shop',
      entities: [{
        name: 'orders',
        source: BQ('orders'),
        primary_key: ['id'],
        fields: [{name: 'id', expression: bq('id')}],
      }],
      actions: [{
        name: 'refund',
        parameters: [
          {name: 'big_id', type: 'Integer', description: '64-bit ID', default: 1},
          {name: 'amount', type: 'Decimal', description: 'Exact amount', default: 2},
          {name: 'normal', type: 'Integer', description: 'Small count', default: 42},
        ],
      }],
    }).replace('"default":1', '"default":9007199254740993')
        .replace('"default":2', '"default":123456789.123456789');

    const res = await importSemanticModelYaml(json, {flavor: 'google', strict: true, fileName: 'shop.json'});
    expect([res.ok, res.errors]).toEqual([true, []]);
    const outYaml = res.files[0].content;
    expect(outYaml).toContain('default: 9007199254740993');
    expect(outYaml).toContain('default: 123456789.123456789');

    for (const src of [outYaml, json]) {
      const m = loadModels(src).models[0];
      expect(m.actions![0].parameters.map(p => p.default)).toEqual([
        '9007199254740993',
        '123456789.123456789',
        42,
      ]);
      expect(validatePushRequirements([{document: 'shop', model: m}])).toEqual([]);
    }

    // Leading-dot and trailing-dot YAML numeric defaults normalize cleanly for
    // bindScalar / validatePushRequirements without losing precision.
    const dottedYaml = `version: "0.3.0.dev0/google"
name: shop
entities:
  - name: orders
    source: ${BQ('orders')}
    primary_key: [id]
    fields:
      - name: id
        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: id}]}
actions:
  - name: refund
    parameters:
      - {name: lead_dec, type: Decimal, description: Leading dot, default: .123456789123456789}
      - {name: neg_lead_dec, type: Decimal, description: Negative leading dot, default: -.123456789123456789}
      - {name: trail_int, type: Integer, description: Trailing dot, default: 9007199254740993.}
      - {name: zero_int, type: Integer, description: Trailing .0, default: 9007199254740993.0}
      - {name: trail_dec, type: Decimal, description: Trailing dot dec, default: 9007199254740993.}
`;
    const dottedModel = loadModels(dottedYaml).models[0];
    expect(dottedModel.actions![0].parameters.map(p => p.default)).toEqual([
      '0.123456789123456789',
      '-0.123456789123456789',
      '9007199254740993',
      '9007199254740993',
      '9007199254740993',
    ]);
    expect(validatePushRequirements([{document: 'shop', model: dottedModel}])).toEqual([]);
    const nonIntYaml = dottedYaml.replace('default: 9007199254740993.0', 'default: 9007199254740993.5');
    expect(validatePushRequirements([{document: 'shop', model: loadModels(nonIntYaml).models[0]}]))
        .toEqual([expect.stringContaining("'zero_int' is an Integer")]);

    // Scientific-notation and JS-exponent-formatted defaults expand to exact
    // decimal text for Integer and Decimal, while Float stays a JS number.
    const sciYaml = `version: "0.3.0.dev0/google"
name: shop
entities:
  - name: orders
    source: ${BQ('orders')}
    primary_key: [id]
    fields:
      - name: id
        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: id}]}
      - name: rate
        datatype: Decimal
        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: rate}]}
      - name: ratio
        datatype: Float
        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: ratio}]}
actions:
  - name: refund
    parameters:
      - {name: sci_int, type: Integer, description: Sci int, default: 9007199254740993e0}
      - {name: sci_dec, type: Decimal, description: Sci dec, default: 123456789.123456789e0}
      - {name: sci_small_dec, type: Decimal, description: Small sci dec, default: 1e-9}
      - {name: tiny_dec, type: Decimal, description: Small fixed decimal, default: +0.000000001}
      - {name: huge_dec, type: Decimal, description: Large fixed decimal, default: 1000000000000000000000}
      - {name: sci_float, type: Float, description: Sci float, default: 1e-9}
      - {name: proj_dec, concept: orders, field: rate, description: Projected dec, default: 0.000000001}
      - {name: proj_float, concept: orders, field: ratio, description: Projected float, default: 1e-9}
`;
    const sciModel = loadModels(sciYaml).models[0];
    expect(sciModel.actions![0].parameters.map(p => p.default)).toEqual([
      '9007199254740993',
      '123456789.123456789',
      '0.000000001',
      '0.000000001',
      '1000000000000000000000',
      1e-9,
      '0.000000001',
      1e-9,
    ]);
    expect(validatePushRequirements([{document: 'shop', model: sciModel}])).toEqual([]);
    const nonIntSci = sciYaml.replace('default: 9007199254740993e0', 'default: 90071992547409935e-1');
    expect(validatePushRequirements([{document: 'shop', model: loadModels(nonIntSci).models[0]}]))
        .toEqual([expect.stringContaining("'sci_int' is an Integer, but '9007199254740993.5' is not")]);
    const underflowSci = sciYaml.replace('default: 123456789.123456789e0', 'default: 1e-400');
    expect(validatePushRequirements([{document: 'shop', model: loadModels(underflowSci).models[0]}]))
        .toEqual([expect.stringContaining("'sci_dec' is a Decimal, but '1e-400' is not")]);
    const expBoundSci = sciYaml.replace('default: 123456789.123456789e0', 'default: 1e-201');
    expect(validatePushRequirements([{document: 'shop', model: loadModels(expBoundSci).models[0]}]))
        .toEqual([expect.stringContaining("'sci_dec' is a Decimal, but '1e-201' is not")]);

    // Extension data precision refusal stays intact.
    const badExt = json.replace(
        '"actions":',
        '"nonportable_extensions":[{"vendor_name":"DBT","data":{"v":9007199254740993}}],"actions":');
    const refused = await importSemanticModelYaml(badExt, {flavor: 'google', strict: true});
    expect(refused.ok).toBe(false);
    expect(refused.errors[0]).toContain('9007199254740993');
  });

  test.each<[string, Parameters<typeof importSemanticModelYaml>[1], boolean, string]>([
    ['in-place vanilla-to-google includes --input first-party',
     {flavor: 'google', overwritesInput: async () => true}, true,
     "until 'kcmd import' runs again with '--input first-party' and '--source-prefix'."],
    ['in-place vanilla-to-google with mismatched prefix includes --input first-party',
     {flavor: 'google', sourcePrefix: 'bigquery.googleapis.com/projects/p/datasets/other', overwritesInput: async () => true},
     true,
     "until 'kcmd import' runs again with '--input first-party' and a different '--source-prefix'."],
    ['non-in-place vanilla-to-google omits --input first-party',
     {flavor: 'google', overwritesInput: async () => false}, true,
     "until 'kcmd import' runs again with '--source-prefix'."],
    ['strict mode bare source error includes --input first-party',
     {flavor: 'google', strict: true}, false,
     "until 'kcmd import' runs again with '--input first-party' and '--source-prefix'."],
  ])('bare-source hint: %s (b/601548925)', async (_, opts, ok, expected) => {
    const src = opts?.sourcePrefix ? 'raw.orders' : 'orders';
    const input = toYaml(doc('ossie', {
      datasets: [ent('orders', {source: src, fields: [fld('order_id', {sql: 'o_id'})]})],
    }));
    const res = await importSemanticModelYaml(input, opts);
    expect(res.ok).toBe(ok);
    const msgs = ok ? res.warnings : res.errors;
    expect(msgs.some(m => m.includes(expected))).toBe(true);
  });

  test('entry-group --source-prefix matches Ossie identifier arrays and quoted host:port names while rejecting unquoted catalog prefixes (b/602075415)', async () => {
    const group = 'projects/p/locations/us/entryGroups/pg_eg';
    const entries = [
      {name: `${group}/entries/orders`, fullyQualifiedName: 'postgresql:`pg-host:5432`.mydb.public.orders'},
      {name: `${group}/entries/items`, fullyQualifiedName: 'postgresql:`pg-host:5432`.mydb.public.items'},
      {name: `${group}/entries/lines`, fullyQualifiedName: 'postgresql:`pg-host:5432`.mydb.public.lines'},
    ];
    async function* listEntries() {
      for (const e of entries) yield e;
    }

    const input = toYaml(doc('ossie', {
      datasets: [
        ent('orders', {source: {kind: 'table', identifier: ['pg-host:5432', 'mydb', 'public', 'orders']}, fields: [fld('order_id', {sql: 'o_id'})]}),
        ent('items', {source: '"pg-host:5432".mydb.public.items', fields: [fld('order_id', {sql: 'i_id'})]}),
        ent('lines', {source: '`pg-host:5432`.mydb.public.lines', fields: [fld('order_id', {sql: 'l_id'})]}),
      ],
    }));
    const res = await importSemanticModelYaml(input, {flavor: 'google', sourcePrefix: group, listEntries});
    expect(res.ok).toBe(true);
    const parsed = yaml.parse(res.files[0].content);
    expect(parsed.entities.map((e: any) => e.source)).toEqual([
      `${group}/entries/orders`,
      `${group}/entries/items`,
      `${group}/entries/lines`,
    ]);

    // Unquoted catalog-prefixed names are still rejected as already qualified
    // without querying the entry group, even when the host segment is quoted.
    for (const raw of [
      'postgresql:host.db.public.t',
      'postgresql:`pg-host:5432`.mydb.public.orders',
    ]) {
      let listed = 0;
      async function* countingList() {
        listed++;
        for (const e of entries) yield e;
      }
      const prefixed = toYaml(doc('ossie', {
        datasets: [ent('orders', {source: raw, fields: [fld('order_id', {sql: 'o_id'})]})],
      }));
      const bad = await importSemanticModelYaml(
          prefixed, {flavor: 'google', strict: true, sourcePrefix: group, listEntries: countingList});
      expect(bad.ok).toBe(false);
      expect(listed).toBe(0);
      const err = bad.errors.join('\n');
      expect(err).toContain(`source '${raw}' is not a valid GCP resource name`);
      expect(err).not.toContain('left bare source');
    }

    // sourceWarning also treats quoted-colon bare names as bare (rerun advice
    // and BigQuery dotted-table diagnostics).
    const quotedProj = toYaml(doc('ossie', {
      datasets: [ent('orders', {source: '"example.com:my-proj".d.orders', fields: [fld('order_id', {sql: 'o_id'})]})],
    }));
    const noPrefix = await importSemanticModelYaml(quotedProj, {flavor: 'google'});
    expect(noPrefix.ok).toBe(true);
    expect(noPrefix.warnings.join('\n')).toContain("runs again with '--source-prefix'");

    const dottedBq = toYaml(doc('ossie', {
      datasets: [ent('orders', {source: '"example.com:my-proj"."d"."my.orders"', fields: [fld('order_id', {sql: 'o_id'})]})],
    }));
    const withBqPrefix = await importSemanticModelYaml(dottedBq, {
      flavor: 'google',
      sourcePrefix: 'bigquery.googleapis.com/projects/example.com:my-proj/datasets/d',
    });
    expect(withBqPrefix.ok).toBe(true);
    expect(withBqPrefix.warnings.join('\n')).toContain('a BigQuery table name cannot hold a dot');

    // Whole-string backtick paths holding a colon stay non-bare (matching
    // bareNameParts unwrapping) so they never emit broken --source-prefix advice.
    const wholeBacktick = toYaml(doc('ossie', {
      datasets: [ent('orders', {source: '`example.com:my-proj.d.orders`', fields: [fld('order_id', {sql: 'o_id'})]})],
    }));
    const wholeWarn = await importSemanticModelYaml(wholeBacktick, {flavor: 'google'});
    expect(wholeWarn.ok).toBe(true);
    expect(wholeWarn.warnings.join('\n')).not.toContain("runs again with '--source-prefix'");
  });

  test.each<[string, unknown[], string]>([
    ['empty actions: []', [], "sets 'actions'"],
    ['non-empty actions', [{name: 'ghost', executor: null}], "action 'ghost'"],
  ])('first-party --flavor ossie rejects sibling profile with %s (b/602075343)', async (_, actions, detail) => {
    const model = toYaml(doc('google', {
      entities: [ent('orders', {fields: [fld('order_id', both('o_id'))]})],
    }));
    const profileFiles = [{
      fileName: 'retail.profile.prod.yaml',
      content: toYaml({
        name: 'prod',
        entities: [{name: 'orders', source: BQ('orders_prod'), fields: [fld('order_id', both('o_id_prod'))]}],
        actions,
      }),
    }];
    const res = await importSemanticModelYaml(model, {flavor: 'ossie', strict: true, profileFiles});
    expect(res.ok).toBe(false);
    expect(res.files).toEqual([]);
    const err = res.errors.join('\n');
    expect(err).toContain("profile 'prod'");
    expect(err).toContain(detail);
    expect(err).toContain("not supported in version '0.3.0.dev0'");
  });
});

describe('0.3.0 CLI smoke tests', () => {
  let dir = '';
  let cwd = '';
  let cliErrors: string[] = [];

  beforeEach(() => {
    cwd = process.cwd();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-03-import-'));
    process.chdir(dir);
    cliErrors = [];
    spyOn(console, 'log').mockImplementation(() => {});
    spyOn(console, 'warn').mockImplementation(() => {});
    spyOn(console, 'error').mockImplementation((...a: unknown[]) => void cliErrors.push(a.map(String).join(' ')));
    spyOn(ApiContext, 'default').mockReturnValue(new ApiContext('p', 'us', 'tok'));
    spyOn(globalThis, 'fetch').mockImplementation((async () => { throw new Error('unexpected network call'); }) as any);
  });

  afterEach(() => {
    process.chdir(cwd);
    fs.rmSync(dir, {recursive: true, force: true});
    mock.restore();
  });

  test('kcmd import CLI handles third-party 0.3.0.dev0, flavor conversion with profiles, and 0.3.0/google refusal', async () => {
    fs.writeFileSync(path.join(dir, 'in.yaml'), toYaml(doc('ossie', {
      datasets: [ent('orders', {fields: [fld('order_id', {sql: 'o_id', ...dExpr('bigquery', 'o_id')}, {datatype: 'integer'})]})],
    })));
    const outG = path.join(dir, 'out-google');
    expect(await importModel(path.join(dir, 'in.yaml'), {flavor: 'google', out: outG})).toBe(0);
    expect(loadModels(fs.readFileSync(path.join(outG, 'retail.yaml'), 'utf8')).models[0].version).toBe('0.3.0.dev0/google');

    expect(await importModel(path.join(outG, 'retail.yaml'), {flavor: 'google', out: path.join(dir, 'fail')})).toBe(1);
    expect(cliErrors.join('\n')).toContain('--input first-party');

    fs.writeFileSync(path.join(outG, 'retail.profile.prod.yaml'), toYaml({
      name: 'prod', entities: [{name: 'orders', source: BQ('orders_prod'), fields: [fld('order_id', both('o_id_prod'))]}],
    }));
    const outV = path.join(dir, 'out-vanilla');
    expect(await importModel(path.join(outG, 'retail.yaml'), {input: 'first-party', flavor: 'ossie', out: outV})).toBe(0);
    expect(fs.readdirSync(outV)).toEqual(['retail.yaml']);
    const outBack = path.join(dir, 'out-back');
    expect(await importModel(path.join(outV, 'retail.yaml'), {input: 'first-party', flavor: 'google', out: outBack})).toBe(0);
    expect(fs.readdirSync(outBack).sort()).toEqual(['retail.profile.prod.yaml', 'retail.yaml']);
  });
});
