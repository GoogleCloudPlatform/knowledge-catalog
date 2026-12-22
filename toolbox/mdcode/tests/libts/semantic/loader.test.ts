// Behavior specification for the semantic-model loader
// (src/libts/semantic/loader.ts).
//
// The loader reads the subset of an open, AI-first semantics format needed to
// normalize a model into the IR. Each test names one behavior. Focused tests use
// `fromDocument` with object literals; document-level tests parse raw YAML/JSON
// text via `loadModels`. This file asserts only the IR. The BigQuery generator
// is covered by `bigquery.test.ts` (unit) and `bigquery.e2e.test.ts` (file -> DDL).
//

import {describe, expect, test} from 'bun:test';
import {readFileSync} from 'fs';
import {join} from 'path';

import { googleDeploymentTargets } from '../../../src/libts/semantic/deployment_target';
import {DATA_TYPES, isTimeDimension} from '../../../src/libts/semantic/ir';
import {bareNameSegments, databaseOf, flavorOf, fromDocument, googleBlockProfiles, googleVersionOf, HALF_BOUND_JOIN_PROBLEM, isFormatVersion, isImportVersion, isOlderStoredVersion, isStoredVersion, loadModels, LoadOptions, loadSemanticModels, ossie03Enabled, rootModelVersion, writtenSource, writtenVersion} from '../../../src/libts/semantic/loader';
import { resolveInheritance } from '../../../src/libts/semantic/resolve_inheritance';
import { loadProfileFile, validateProfileCompleteness, validateProfileConsistency } from '../../../src/libts/semantic/resolve_profiles';
import { pinOssie03, withOssie03 } from '../ossie03';

pinOssie03('1');

const VANILLA = '0.3.0.dev0';
const GOOGLE = '0.3.0.dev0/google';
const FLAVORS = [VANILLA, GOOGLE] as const;
const VANILLA_02 = '0.2.0.dev0';
const GOOGLE_02 = '0.2.0.dev0/google';
const test02 = (name: string, fn: () => void) => test(name, () => withOssie03('0', fn));

// Shorthand for the 0.3.0 nonportable_dialects expression object.
function expr(expression: string, dialect = 'BIGQUERY') {
  return { nonportable_dialects: [{ dialect, expression }] };
}

function expr02(expression: string, dialect = 'BIGQUERY') {
  return { dialects: [{ dialect, expression }] };
}

function bqTable(name: string, dataset = 'd', project = 'p') {
  return `bigquery.googleapis.com/projects/${project}/datasets/${dataset}/tables/${name}`;
}

function fieldEntry(name: string, expression = name, dialect = 'BIGQUERY') {
  return { name, expression: expr(expression, dialect) };
}

describe('dataset source and primary key checks', () => {
  test('a query-like source is rejected', () => {
    expect(() => fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [{
        name: 'a',
        source: 'SELECT 1 FROM t',
        primary_key: ['id'],
        fields: [fieldEntry('id')],
      }],
    })).toThrow(
      "dataset 'a': source 'SELECT 1 FROM t' looks like a SQL query; a query-valued source is not supported yet",
    );
  });

  // Only a graph needs a key, and its generator warns about a missing one.
  test('a dataset without a primary key loads with no warning', () => {
    const { warnings } = fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [{ name: 'a', source: bqTable('a'), fields: [] }],
    });
    expect(warnings).toEqual([]);
  });
});


describe('per-dialect expressions collapse to a single string', () => {
  function metricDoc(dialectList: Array<{ dialect: string; expression: string }>) {
    return {
      version: VANILLA,
      name: 'm',
      datasets: [{
        name: 'orders',
        source: bqTable('orders'),
        primary_key: ['id'],
        fields: [fieldEntry('id'), fieldEntry('a'), fieldEntry('b')],
      }],
      metrics: [{ name: 'mx', expression: { nonportable_dialects: dialectList } }],
    };
  }

  test('the preferred dialect (BIGQUERY) is chosen with no warning or provenance', () => {
    const { models, warnings } = fromDocument(metricDoc([
      { dialect: 'ANSI_SQL', expression: 'SUM(orders.a)' },
      { dialect: 'BIGQUERY', expression: 'SUM(orders.b)' },
    ]));
    expect(models[0].metrics[0].expression).toBe('SUM(orders.b)');
    expect(warnings.some(w => w.includes('dialect'))).toBe(false);
    // Target dialect is already valid; no imported (vendor) form to preserve.
    expect(models[0].metrics[0].importedExpression).toBeUndefined();
  });

  test('ANSI_SQL is the fallback when the preferred dialect is absent, with no warning', () => {
    const { models, warnings } = fromDocument(metricDoc([
      { dialect: 'ANSI_SQL', expression: 'SUM(orders.a)' },
    ]));
    expect(models[0].metrics[0].expression).toBe('SUM(orders.a)');
    expect(warnings.some(w => w.includes('dialect'))).toBe(false);
    // The portable canonical dialect targets BigQuery by design; no imported form.
    expect(models[0].metrics[0].importedExpression).toBeUndefined();
  });

  test('a vendor-only expression is kept as imported_expression, with no target expression', () => {
    const { models, warnings } = fromDocument(metricDoc([
      { dialect: 'SNOWFLAKE', expression: 'SUM(orders.a)' },
    ]));
    // No target/canonical form, so the target `expression` is left unset and the
    // original vendor SQL is preserved for a later transpile pass.
    expect(models[0].metrics[0].expression).toBeUndefined();
    expect(models[0].metrics[0].importedExpression).toBe('SUM(orders.a)');
    expect(models[0].metrics[0].importedDialect).toBe('SNOWFLAKE');
    expect(warnings).toContain(
      "metric 'mx': no 'BIGQUERY' or 'ANSI_SQL' dialect, so a BIGQUERY " +
      "table cannot run its 'SNOWFLAKE' expression; give it one, or add " +
      "one with 'kcmd import <file> --input first-party --flavor ossie " +
      "--transpile'",
    );
  });

  test('an explicit dialect option overrides the default preference', () => {
    const { models } = fromDocument(metricDoc([
      { dialect: 'SNOWFLAKE', expression: 'SUM(orders.a)' },
      { dialect: 'BIGQUERY', expression: 'SUM(orders.b)' },
    ]), { dialect: 'SNOWFLAKE' });
    expect(models[0].metrics[0].expression).toBe('SUM(orders.a)');
  });

  test('dialect names must match ALLOWED_DIALECTS_0_3 casing in both flavors', () => {
    expect(() => fromDocument(metricDoc([
      { dialect: 'BigQuery', expression: 'SUM(orders.a)' },
    ]))).toThrow(/ANSI_SQL.*BIGQUERY/);
    expect(() => fromDocument({
      version: GOOGLE,
      name: 'm',
      entities: [{
        name: 'orders',
        source: bqTable('orders'),
        primary_key: ['id'],
        fields: [
          fieldEntry('id'),
          { name: 'a', expression: { nonportable_dialects: [{ dialect: 'BigQuery', expression: 'a' }] } },
        ],
      }],
    })).toThrow(/ANSI_SQL.*BIGQUERY/);
  });

  test('field expressions select their dialect independently of metrics', () => {
    const { models } = fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [{
        name: 'orders',
        source: bqTable('orders'),
        primary_key: ['id'],
        fields: [
          { name: 'id', expression: expr('id') },
          { name: 'net', expression: {
            nonportable_dialects: [{ dialect: 'ANSI_SQL', expression: 'gross - tax' }] } },
          { name: 'label', expression: {
            nonportable_dialects: [{ dialect: 'SNOWFLAKE', expression: "IFF(ok, 'y', 'n')" }] } },
        ],
      }],
    });
    const fields = models[0].entities[0].fields;
    expect(fields[0].expression).toBe('id');                  // BIGQUERY, no fallback
    expect(fields[1].expression).toBe('gross - tax');         // ANSI_SQL fallback
    expect(fields[2].expression).toBeUndefined();             // no target/canonical form
    expect(fields[2].importedExpression).toBe("IFF(ok, 'y', 'n')");  // SNOWFLAKE, kept as imported
    // The imported (vendor) dialect is recorded only for the vendor field, so the
    // transpile pass rewrites just that one.
    expect(fields[0].importedDialect).toBeUndefined();
    expect(fields[1].importedDialect).toBeUndefined();
    expect(fields[2].importedDialect).toBe('SNOWFLAKE');
  });
});


describe('expression warnings judge each expression on the table that runs it', () => {
  const BQ = bqTable('t');
  const LAKE = 'biglake.googleapis.com/projects/p/catalogs/c/namespaces/n/tables/t';
  const SPANNER_DB = 'spanner.googleapis.com/projects/p/instances/i/databases/db';
  const SPANNER = `${SPANNER_DB}/tables/t`;
  const ALLOY = 'alloydb.googleapis.com/projects/p/locations/l/clusters/c/databases/db/schemas/s/tables/t';
  const MYSQL = 'cloudsql.googleapis.com/projects/p/locations/l/instances/i/databases/db/tables/t';
  const PG = 'cloudsql.googleapis.com/projects/p/locations/l/instances/i/databases/db/schemas/s/tables/t';
  const MSSQL = PG.replace('/instances/i/', '/instances/k/');
  const TP = 'projects/p/locations/us/entryGroups/g/entries/orders';
  const DBX = TP.replace('/orders', '/events');
  // The tables a lookup has not read, as in `kcmd import`.
  const UNREAD = MYSQL.replace('/instances/i/', '/instances/j/');
  const UNREAD_PG = PG.replace('/instances/i/', '/instances/j/');
  const UNREAD_TP = TP.replace('/orders', '/items');
  const UNREAD_SPANNER = SPANNER.replace('/databases/db/', '/databases/other/');
  const opts: LoadOptions = {
    bindingOptional: true,
    sourceDialects: new Map([[MYSQL, 'MYSQL'], [PG, 'POSTGRES'], [MSSQL, 'SQLSERVER'],
                             [TP, 'SNOWFLAKE'], [DBX, 'DATABRICKS'],
                             [SPANNER_DB, 'SPANNER']]),
  };
  const entity = (name: string, source: string|undefined, fields: object[], more = {}) =>
      ({name, ...(source ? {source} : {}), primary_key: ['f'], fields, ...more});
  // The field and metric warnings for entity 't' on `source`. Field 'f' and
  // metric 'm' read `dialects`, a list of [dialect, text] pairs. The load
  // prefers `dialect`.
  const warned = (source: string|undefined, dialects: Array<[string, string]>,
                  dialect?: string) => {
    const sql = (text: (x: string) => string) =>
        ({nonportable_dialects: dialects.map(([dialect, x]) => ({dialect, expression: text(x)}))});
    return fromDocument({
      version: GOOGLE,
      name: 'shop',
      entities: [entity('t', source, [{name: 'f', expression: sql(x => x)}])],
      metrics: [{name: 'm', entity: 't', expression: sql(x => `SUM(${x})`)}],
    }, {...opts, dialect}).warnings.filter(w => /^(field|metric|note)/.test(w));
  };
  // A warning for field 'f', then the same for metric 'm'.
  const both = (text: string) => [`field 't.f': ${text}`, `metric 'm': ${text}`];
  const vendor = (dialect: string) => both(
      `no 'BIGQUERY' or 'ANSI_SQL' dialect, so a BIGQUERY table cannot run ` +
      `its '${dialect}' expression; give it one, or add one with 'kcmd ` +
      `import <file> --input first-party --flavor google --transpile'`);
  const readsX = (database: string, token = 'x') =>
      `${database} reads "${token}" in its 'ANSI_SQL' expression as text; `;
  // The double-quote warning on a table of `dialect`, in `database`, about
  // `token`.
  const quotedIn = (database: string, dialect: string, token = 'x', several = false) => [
    `field 't.f': ${readsX(database, token)}if you meant ${several ? 'columns' : 'a column'}, ` +
        `give it a '${dialect}' expression that names ${several ? 'each column' : 'the column'}, ` +
        `in backticks if it needs quoting`,
    `metric 'm': ${readsX(database, token)}if you meant ${several ? 'fields' : 'a field'}, give ` +
        `it a '${dialect}' expression that names ${several ? 'each' : 'it'} as '<entity>.<field>'`,
  ];
  // The warning that the `table` table, which may run `dialects`, has no text
  // to run.
  const unrunnable = (table: string, dialects = `'${table}'`) => both(
      `no ${dialects} or 'ANSI_SQL' dialect, so the ${table} table of entity ` +
      `'t' cannot run it`);
  const quoted = quotedIn('BigQuery', 'BIGQUERY');

  test.each([
    ['a BigQuery table, Snowflake text', BQ, [['SNOWFLAKE', 'x']], vendor('SNOWFLAKE')],
    ['a BigLake table, Snowflake text', LAKE, [['SNOWFLAKE', 'x']], vendor('SNOWFLAKE')],
    ['a Spanner table, Spanner text', SPANNER, [['SPANNER', 'x']], []],
    ['a Spanner table, Snowflake text', SPANNER, [['SNOWFLAKE', 'x']], unrunnable('SPANNER')],
    ['an AlloyDB table, AlloyDB text', ALLOY, [['ALLOYDB', 'x']], []],
    ['a Cloud SQL for MySQL table, MySQL text', MYSQL, [['MYSQL', 'x']], []],
    ['a Cloud SQL for MySQL table, Snowflake text', MYSQL, [['SNOWFLAKE', 'x']], unrunnable('MYSQL')],
    ['a Cloud SQL for PostgreSQL table, PostgreSQL text', PG, [['POSTGRES', 'x']], []],
    ['a Cloud SQL table no lookup has read, MySQL text', UNREAD, [['MYSQL', 'x']], []],
    ['a Cloud SQL table no lookup has read, PostgreSQL text', UNREAD, [['POSTGRES', 'x']],
     unrunnable('MYSQL')],
    ['a Cloud SQL table no lookup has read, a double-quoted name in ANSI_SQL', UNREAD,
     [['ANSI_SQL', '"x"']], quotedIn('MySQL', 'MYSQL')],
    ['a Cloud SQL table in a schema no lookup has read, Snowflake text', UNREAD_PG,
     [['SNOWFLAKE', 'x']], unrunnable('Cloud SQL', "'POSTGRES', 'SQLSERVER'")],
    ['a third-party table no lookup has read, BigQuery text', UNREAD_TP, [['BIGQUERY', 'x']],
     unrunnable('third-party', "'SNOWFLAKE', 'DATABRICKS', 'MYSQL', 'POSTGRES', 'SQLSERVER'")],
    ['a Spanner table no lookup has read, BigQuery text', UNREAD_SPANNER, [['BIGQUERY', 'x']],
     unrunnable('Spanner', "'SPANNER', 'POSTGRES'")],
    ['a Spanner table no lookup has read, a double-quoted name in ANSI_SQL', UNREAD_SPANNER,
     [['ANSI_SQL', '"x"']], []],
    ['a third-party table, its own Snowflake text', TP, [['SNOWFLAKE', 'x']], []],
    ['a third-party table, a double-quoted name in ANSI_SQL', TP, [['ANSI_SQL', '"x"']], []],
    ['a third-party Databricks table, a double-quoted name in ANSI_SQL', DBX,
     [['ANSI_SQL', '"x"']], quotedIn('Databricks', 'DATABRICKS')],
    ['a Spanner table, a double-quoted name in ANSI_SQL', SPANNER, [['ANSI_SQL', '"x"']],
     quotedIn('Spanner', 'SPANNER')],
    ['a Cloud SQL for MySQL table, a double-quoted name in ANSI_SQL', MYSQL,
     [['ANSI_SQL', '"x"']], quotedIn('MySQL', 'MYSQL')],
    ['a Cloud SQL for PostgreSQL table, a double-quoted name in ANSI_SQL', PG,
     [['ANSI_SQL', '"x"']], []],
    ['a Cloud SQL for SQL Server table, a double-quoted name in ANSI_SQL', MSSQL,
     [['ANSI_SQL', '"x"']], []],
    ['an AlloyDB table, a double-quoted name in ANSI_SQL', ALLOY, [['ANSI_SQL', '"x"']], []],
    ['an entity with no source, Snowflake text', undefined, [['SNOWFLAKE', 'x']], []],
    // ANSI_SQL runs on every table.
    ['a BigQuery table, ANSI_SQL text', BQ, [['ANSI_SQL', 'x']], []],
    ['a BigQuery table, a double-quoted name in ANSI_SQL', BQ, [['ANSI_SQL', '"x"']], quoted],
    // The warning names every double-quoted name, each once.
    ['a BigQuery table, two double-quoted names', BQ, [['ANSI_SQL', '"f" || "y" || "f"']],
     quotedIn('BigQuery', 'BIGQUERY', 'f" and "y', true)],
    // A metric's advice names no field, even one its entity declares.
    ['a BigQuery table, a double-quoted name of a field of the metric\'s entity', BQ,
     [['ANSI_SQL', '"f"']], quotedIn('BigQuery', 'BIGQUERY', 'f')],
    ['a BigQuery table, a double-quoted name beside a BigQuery text', BQ,
     [['ANSI_SQL', '"x"'], ['BIGQUERY', 'x']], []],
  ] as Array<[string, string|undefined, Array<[string, string]>, string[]]>)(
      '%s', (_, source, dialects, expected) => {
        expect(warned(source, dialects)).toEqual(expected);
      });

  test('a load preferring PostgreSQL gives no warning about an ANSI_SQL text', () => {
    expect(warned(PG, [['ANSI_SQL', '"x"']], 'POSTGRES')).toEqual([]);
  });

  // An inherited field is judged on the table of each entity that inherits
  // it, and a metric on the tables of the entities it reaches, or on any
  // table of the model when it reaches none.
  test('an inherited field and a metric are judged on the tables that run them', () => {
    const {warnings} = fromDocument({
      version: GOOGLE,
      name: 'shop',
      entities: [
        entity('p', SPANNER, [{name: 'f', expression: expr('x', 'SPANNER')}]),
        entity('c', BQ, [], {extends: ['p']}),
        entity('o', SPANNER, [{name: 'f', expression: expr('x', 'SPANNER')}]),
      ],
      metrics: [{name: 'm', entity: 'o', expression: expr('SUM(o.f)', 'SPANNER')},
                {name: 'n', expression: expr('COUNT(*)', 'SPANNER')},
                {name: 'r', entity: 'o', expression: expr('SUM(o.f) - SUM(p.f)', 'SNOWFLAKE')},
                {name: 'b', expression: expr('COUNT(c.f) + COUNT(o.f)', 'SPANNER')}],
    }, opts);
    expect(warnings).toEqual([
      vendor('SPANNER')[0].replace("'t.f'", "'c.f'"),
      vendor('SPANNER')[1].replace("'m'", "'n'"),
      "metric 'n': expression references no known entity; it may not be placeable downstream",
      "metric 'r': no 'SPANNER' or 'ANSI_SQL' dialect, so the SPANNER table of entity 'o' cannot run it",
      vendor('SPANNER')[1].replace("'m'", "'b'"),
    ]);
  });
});


describe('relationships map onto the direct-FK IR convention', () => {
  const ds = (name: string, primary_key: string[]|undefined, fields: string[]) => ({
    name,
    source: bqTable(name),
    ...(primary_key ? { primary_key } : {}),
    fields: fields.map(f => fieldEntry(f)),
  });
  const { models } = fromDocument({
    version: VANILLA,
    name: 'm',
    datasets: [
      ds('orders', ['order_id'], ['order_id', 'customer_id']),
      ds('customers', ['customer_id'], ['customer_id']),
    ],
    relationships: [{
      name: 'orders_customers', from: 'orders', to: 'customers',
      from_columns: ['customer_id'], to_columns: ['customer_id'],
    }],
  });
  const rel = models[0].relationships[0];

  test('the source end carries the from_columns (the FK fields)', () => {
    expect(rel.source).toEqual({ entity: 'orders', columns: ['customer_id'] });
  });

  test('the destination end carries the to_columns (the referenced key fields)', () => {
    expect(rel.destination).toEqual({ entity: 'customers', columns: ['customer_id'] });
  });

  test('a composite foreign key maps field-for-field', () => {
    const { models } = fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [
        ds('sales', ['sale_id'], ['sale_id', 'region', 'store_no']),
        ds('stores', ['region', 'store_no'], ['region', 'store_no']),
      ],
      relationships: [{
        name: 'sales_stores', from: 'sales', to: 'stores',
        from_columns: ['region', 'store_no'], to_columns: ['region', 'store_no'],
      }],
    });
    const rel = models[0].relationships[0];
    expect(rel.source.columns).toEqual(['region', 'store_no']);
    expect(rel.destination.columns).toEqual(['region', 'store_no']);
  });

  test('the source columns come from from_columns, not the from dataset PK', () => {
    // The FK fields are taken straight from from_columns; the source entity's
    // own primary key is looked up from the entity by downstream consumers,
    // never duplicated onto the relationship.
    const { models } = fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [
        ds('orders', undefined, ['customer_id']),  // no primary_key
        ds('customers', ['customer_id'], ['customer_id']),
      ],
      relationships: [{
        name: 'r', from: 'orders', to: 'customers',
        from_columns: ['customer_id'], to_columns: ['customer_id'],
      }],
    });
    expect(models[0].relationships[0].source).toEqual({
      entity: 'orders', columns: ['customer_id'],
    });
  });

  test('an unresolved to dataset is a hard error', () => {
    expect(() => fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [ds('orders', ['order_id'], ['order_id', 'g_id'])],
      relationships: [{
        name: 'r', from: 'orders', to: 'ghost',
        from_columns: ['g_id'], to_columns: ['id'],
      }],
    })).toThrow(/'to' dataset 'ghost' is not defined/);
  });

  test('an unresolved from dataset is a hard error', () => {
    expect(() => fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [ds('customers', ['customer_id'], ['customer_id'])],
      relationships: [{
        name: 'r', from: 'ghost', to: 'customers',
        from_columns: ['c_id'], to_columns: ['customer_id'],
      }],
    })).toThrow(/'from' dataset 'ghost' is not defined/);
  });

  test('mismatched from_columns/to_columns arity is a hard error', () => {
    expect(() => fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [
        ds('orders', ['order_id'], ['order_id', 'x', 'y']),
        ds('customers', ['a', 'b'], ['a', 'b']),
      ],
      relationships: [{
        name: 'r', from: 'orders', to: 'customers',
        from_columns: ['x', 'y'], to_columns: ['a'],
      }],
    })).toThrow(/different lengths/);
  });
});

describe('abstract entities and their source constraint', () => {
  test('a non-abstract entity with no source is a hard error', () => {
    expect(() => fromDocument({
      version: GOOGLE,
      name: 'm',
      entities: [{ name: 'orders', primary_key: ['id'], fields: [{ name: 'id' }] }],
    })).toThrow("entity 'orders': a non-abstract entity requires a source; set 'source', or " +
      "mark it 'abstract: true' if it has no table");
  });

  test('an abstract entity that also declares a source is a hard error', () => {
    // abstract means no physical table; reject abstract with source.
    expect(() => fromDocument({
      version: GOOGLE,
      name: 'm',
      entities: [{
        name: 'Party',
        source: bqTable('party', 'ds', 'proj'),
        abstract: true,
        fields: [],
      }],
    })).toThrow(/an abstract entity has no table/);
  });

  test('an abstract entity with no source loads and is marked abstract', () => {
    const { models } = fromDocument({
      version: GOOGLE,
      name: 'm',
      entities: [{ name: 'Party', abstract: true, fields: [] }],
    });
    expect(models[0].entities[0].abstract).toBe(true);
    expect(models[0].entities[0].dataSource).toBe('');
  });

  test('an abstract entity\'s fields need no expression under a graph leg', () => {
    const { models } = fromDocument({
      version: GOOGLE,
      name: 'm',
      entities: [
        {
          name: 'Party',
          abstract: true,
          fields: [{ name: 'id' }, { name: 'name' }],
        },
        {
          name: 'Customer',
          extends: ['Party'],
          primary_key: ['id'],
          source: bqTable('customer', 'ds', 'proj'),
          fields: [
            fieldEntry('id', 'c_custkey', 'ANSI_SQL'),
            fieldEntry('name', 'c_name', 'ANSI_SQL'),
          ],
        },
      ],
    });
    const party = models[0].entities.find(e => e.name === 'Party')!;
    expect(party.abstract).toBe(true);
    expect(party.fields.map(f => f.name)).toEqual(['id', 'name']);
    expect(party.fields.every(f => f.expression === undefined)).toBe(true);
  });

  test('a concrete entity\'s expression-less field loads as unbound under a graph leg', () => {
    // Google flavor lets a concrete entity leave fields unbound; vanilla
    // requires every field to have an expression.
    const { models } = fromDocument({
      version: GOOGLE,
      name: 'm',
      entities: [{
        name: 'orders',
        primary_key: ['id'],
        source: bqTable('orders', 'ds', 'proj'),
        fields: [fieldEntry('id', 'o_id', 'ANSI_SQL'), { name: 'total' }],
      }],
    });
    const [id, total] = models[0].entities[0].fields;
    expect(id.expression).toBe('o_id');
    expect(total.expression).toBeUndefined();
  });
});

describe('a field or metric expression with no SQL is a load error', () => {
  // The model with its `notes` field written as `notesField`, followed by
  // `metrics`, when given.
  const shop = (notesField: string, metrics = '') => `version: "${GOOGLE}"
name: shop
entities:
  - name: orders
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders
    primary_key: [order_id]
    fields:
      - {name: order_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}]}}
      - {name: amount, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: amount}]}}
      - ${notesField}
deployments:
  - name: default
    target: bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/shop
${metrics}`;
  const fix = "write the field's SQL";
  const entries = (...list: string[]) =>
      `{name: notes, expression: {nonportable_dialects: [${list.join(', ')}]}}`;

  test('an empty or whitespace sql expression is rejected, naming the entity and field', () => {
    for (const blank of ['""', '"   "', '"\\t\\n"']) {
      expect(() => loadModels(shop(`{name: notes, expression: {sql: ${blank}}}`)))
          .toThrow(`field 'orders.notes': 'sql' of 'expression' is blank; ${fix}`);
    }
  });

  test('a blank field expression on an abstract entity advises removing expression', () => {
    const doc = `version: "${GOOGLE}"
name: shop
entities:
  - name: base
    abstract: true
    fields:
      - {name: notes, expression: {sql: " "}}
`;
    expect(() => loadModels(doc)).toThrow(
      "field 'base.notes': 'sql' of 'expression' is blank; remove 'expression', since an abstract entity has no table",
    );
  });

  test('a dialect entry with an empty expression is rejected, naming the entry', () => {
    const notes = entries(
      '{dialect: ANSI_SQL, expression: notes}', '{dialect: BIGQUERY, expression: ""}');
    expect(() => loadModels(shop(notes)))
      .toThrow(`field 'orders.notes': the BIGQUERY entry of 'nonportable_dialects' is blank; ${fix}`);
  });

  test('a blank entry is rejected when the load dialect picks another entry', () => {
    const notes = entries(
      '{dialect: BIGQUERY, expression: notes}', '{dialect: SNOWFLAKE, expression: ""}');
    expect(() => loadModels(shop(notes)))
      .toThrow("field 'orders.notes': the SNOWFLAKE entry of 'nonportable_dialects' is blank");
  });

  test('every blank entry of a field is named in one message', () => {
    const notes = entries(
      '{dialect: BIGQUERY, expression: ""}', '{dialect: SPANNER, expression: " "}',
      '{dialect: ANSI_SQL, expression: notes}');
    expect(() => loadModels(shop(notes))).toThrow(
      "field 'orders.notes': the BIGQUERY entry of 'nonportable_dialects' is blank " +
      `and the SPANNER entry of 'nonportable_dialects' is blank; ${fix}`,
    );
  });

  test('an expression that is only a comment is rejected', () => {
    for (const comment of ['"-- todo"', '"/* todo */"', '"-- a\\n-- b"']) {
      expect(() => loadModels(shop(`{name: notes, expression: {sql: ${comment}}}`)))
          .toThrow(`field 'orders.notes': 'sql' of 'expression' is only a comment; ${fix}`);
    }
    // BigQuery, MySQL, and ANSI_SQL (read as BigQuery) treat `#` as a comment.
    for (const dialect of ['BIGQUERY', 'MYSQL', 'ANSI_SQL']) {
      expect(() => loadModels(shop(entries(`{dialect: ${dialect}, expression: "# todo"}`))))
          .toThrow(`field 'orders.notes': the ${dialect} entry of 'nonportable_dialects' is only a comment`);
    }
  });

  test('an inherited field is read as the document writes it, in any load dialect', () => {
    // PostgreSQL reads `#` as an operator, so `# path` holds SQL. A load in
    // the POSTGRES dialect makes it the field's `expression`.
    const doc = `version: "${GOOGLE}"
name: shop
entities:
  - name: base
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/base
    primary_key: [id]
    fields:
      - {name: id, expression: {nonportable_dialects: [{dialect: POSTGRES, expression: id}]}}
      - name: points
        expression:
          nonportable_dialects:
            - {dialect: POSTGRES, expression: "# path"}
  - name: orders
    extends: [base]
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders
    primary_key: [id]
`;
    expect(() => loadModels(doc, {dialect: 'POSTGRES'})).not.toThrow();
    expect(() => loadModels(doc)).not.toThrow();
  });

  test('an expression with SQL and a comment loads as written', () => {
    const {models, warnings} =
        loadModels(shop(entries('{dialect: ANSI_SQL, expression: "notes -- free text"}')));
    expect(models[0].entities[0].fields[2].expression).toBe('notes -- free text');
    expect(warnings).toEqual([]);
  });

  test('a field with no expression still loads unbound', () => {
    const {models} = loadModels(shop('{name: notes}'));
    const notes = models[0].entities[0].fields[2];
    expect(notes.name).toBe('notes');
    expect(notes.expression).toBeUndefined();
    expect(notes.dialects).toBeUndefined();
    expect(notes.sql).toBeUndefined();
  });

  test('a field with whitespace around its expression loads verbatim', () => {
    const {models, warnings} = loadModels(shop(entries('{dialect: ANSI_SQL, expression: " notes "}')));
    const notes = models[0].entities[0].fields[2];
    expect(notes.expression).toBe(' notes ');
    expect(notes.dialects).toEqual([{dialect: 'ANSI_SQL', expression: ' notes '}]);
    expect(warnings).toEqual([]);
  });

  test('a vanilla model rejects a blank dialect entry, and reports a string form as a string form', () => {
    const vanilla = (notesExpression: string) => `version: "${VANILLA}"
name: shop
datasets:
  - name: orders
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders
    primary_key: [order_id]
    fields:
      - {name: order_id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: order_id}]}}
      - {name: notes, expression: ${notesExpression}}
`;
    expect(() => loadModels(vanilla('{nonportable_dialects: [{dialect: ANSI_SQL, expression: ""}]}')))
        .toThrow("field 'orders.notes': the ANSI_SQL entry of 'nonportable_dialects' is blank");
    expect(() => loadModels(vanilla('""')))
        .toThrow("does not support the bare-string 'expression' shorthand");
  });

  test('a metric expression with no SQL is rejected, naming the metric', () => {
    const withMetric = (expression: string) => shop(
      entries('{dialect: ANSI_SQL, expression: notes}'),
      `metrics:\n  - {name: total, entity: orders, expression: ${expression}}\n`,
    );
    for (const [expression, problem] of [
      ['{sql: ""}', "'sql' of 'expression' is blank"],
      ['{sql: "  "}', "'sql' of 'expression' is blank"],
      ['{sql: "-- todo"}', "'sql' of 'expression' is only a comment"],
      ['{nonportable_dialects: [{dialect: ANSI_SQL, expression: SUM(orders.amount)}, ' +
        '{dialect: BIGQUERY, expression: ""}]}',
       "the BIGQUERY entry of 'nonportable_dialects' is blank"],
    ]) {
      expect(() => loadModels(withMetric(expression)))
          .toThrow(`metric 'total': ${problem}; write the metric's SQL`);
    }
    expect(() => loadModels(withMetric('{sql: SUM(orders.amount)}'))).not.toThrow();
  });
});


describe('metrics infer their referenced entities from the expression', () => {
  test('a single referenced entity becomes the metric attach entity', () => {
    const { models } = fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [{
        name: 'order_items',
        source: bqTable('order_items'),
        primary_key: ['id'],
        fields: [fieldEntry('id'), fieldEntry('amount')],
      }],
      metrics: [{ name: 'total_revenue', expression: expr('SUM(order_items.amount)') }],
    });
    expect(models[0].metrics[0].entity).toBe('order_items');
  });

  test('a metric spanning multiple entities has no single attach entity', () => {
    // A cross-entity metric references known entities without attaching to one.
    const { models, warnings } = fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [
        { name: 'orders', source: bqTable('orders'), primary_key: ['id'], fields: [fieldEntry('id'), fieldEntry('amount')] },
        { name: 'customers', source: bqTable('customers'), primary_key: ['id'], fields: [fieldEntry('id')] },
      ],
      metrics: [{
        name: 'ratio',
        expression: expr('SUM(orders.amount) / COUNT(customers.id)'),
      }],
    });
    expect(models[0].metrics[0].entity).toBeUndefined();
    expect(warnings.some(w => w.includes('references no known dataset'))).toBe(false);
  });

  test('a metric referencing no known entity warns', () => {
    const { warnings } = fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [{ name: 'order_items', source: bqTable('order_items'), primary_key: ['id'], fields: [fieldEntry('id')] }],
      metrics: [{ name: 'weird', expression: expr('SUM(unknown.x)') }],
    });
    expect(warnings.some(w => w.includes('references no known dataset'))).toBe(true);
  });

  test('a qualifier inside a string literal is not counted as a reference', () => {
    // 'customers.region' is data, so the metric attaches only to order_items.
    const { models } = fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [
        { name: 'order_items', source: bqTable('order_items'), primary_key: ['id'], fields: [fieldEntry('id'), fieldEntry('amount')] },
        { name: 'customers', source: bqTable('customers'), primary_key: ['id'], fields: [fieldEntry('id'), fieldEntry('region')] },
      ],
      metrics: [{
        name: 'tagged',
        expression: expr("CONCAT(SUM(order_items.amount), 'customers.region')"),
      }],
    });
    expect(models[0].metrics[0].entity).toBe('order_items');
  });

  test('a backtick-quoted entity qualifier is recognized (BigQuery quoting)', () => {
    const { models, warnings } = fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [{
        name: 'orders',
        source: bqTable('orders'),
        primary_key: ['id'],
        fields: [fieldEntry('id'), fieldEntry('amount')],
      }],
      metrics: [{ name: 'rev', expression: expr('SUM(`orders`.amount)') }],
    });
    expect(models[0].metrics[0].entity).toBe('orders');
    expect(warnings.some(w => w.includes('references no known dataset'))).toBe(false);
  });
});


describe('document-level handling', () => {
  // A model with no version is Google flavor, and kcmd writes it as '0.3.0.dev0/google'.
  test.each([
    {shown: VANILLA, version: VANILLA, flavor: 'ossie', written: VANILLA},
    {shown: GOOGLE, version: GOOGLE, flavor: 'google', written: GOOGLE},
    {shown: '(none)', version: undefined, flavor: 'google', written: GOOGLE},
  ] as const)('version $shown is the $flavor flavor, written as $written', ({version, flavor, written}) => {
    expect(flavorOf(version)).toBe(flavor);
    expect(writtenVersion(flavor)).toBe(written);
    expect(googleVersionOf(written)).toBe(GOOGLE);
  });

  test.each([GOOGLE_02, '0.4.0'])('an unknown version %s is a hard load error', version => {
    expect(() => fromDocument({
      version,
      name: 'm',
      datasets: [{ name: 'a', source: bqTable('a'), primary_key: ['id'], fields: [fieldEntry('id')] }],
    })).toThrow(new Error(
      `Semantic model load error: version '${version}' is not supported by this kcmd; expected ` +
      `'${VANILLA}' or '${GOOGLE}'.`,
    ));
  });

  const SCHEMA = "the document: 'semantic_model' is missing; it takes a list\nthe document: unknown keys " +
    "'name' and 'datasets'; it takes 'version' and 'semantic_model'\n";
  test.each<[string, string]>([
    [VANILLA, `version '${VANILLA}' is not supported by this kcmd; expected '${VANILLA_02}' or ` +
      `'${GOOGLE_02}'. `],
    [VANILLA_02, SCHEMA],
  ])('with KCMD_OSSIE_0_3=0, a %s file with its model at the document root is refused with advice to import it', (version, problem) => {
    const text = `version: "${version}"
name: retail
datasets:
  - name: orders
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders
    primary_key: [id]
    fields: []
`;
    expect(withOssie03('0', () => loadSemanticModels([{name: 'retail', text}])).error).toBe(
      `Model document 'retail': Semantic model load error: ${problem}` +
      "Run 'kcmd import <file> --flavor <ossie|google>' to convert it.",
    );
  });

  test('a 0.3.0.dev0 file loads at the document root and refuses a semantic_model list', () => {
    const root = `version: "${VANILLA}"
name: retail
datasets:
  - name: orders
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders
    primary_key: [id]
    fields:
      - name: id
        expression: {sql: id}
`;
    const loaded = loadSemanticModels([{name: 'retail', text: root}]);
    expect(loaded.error).toBeUndefined();
    expect(loaded.models[0].model.version).toBe(VANILLA);
    const wrapped = `version: "${VANILLA}"
semantic_model:
  - name: retail
    datasets: []
`;
    expect(loadSemanticModels([{name: 'retail', text: wrapped}]).error).toBe(
      "Model document 'retail': Semantic model load error: Document is a '0.3.0.dev0' file with a " +
      "'semantic_model' list; such a file holds its model at the document root. Move the model's keys " +
      "to the root in place of 'semantic_model'.",
    );
  });

  test('the 0.3 flag is on only when KCMD_OSSIE_0_3 is 1', () => {
    for (const [value, on] of [
      [undefined, false], ['0', false], ['1', true], ['', false], ['true', false], [' 1', false],
    ] as const) {
      expect(withOssie03(value, ossie03Enabled)).toBe(on);
    }
  });

  // With the 0.3 flag on, kcmd reads and writes only the 0.3.0 versions. The
  // 0.2.0.dev0 versions are then ones an older kcmd wrote.
  test.each([
    ['0', VANILLA_02, GOOGLE_02],
    ['1', VANILLA, GOOGLE],
  ])('with KCMD_OSSIE_0_3=%s, kcmd reads and writes only %s and %s', (flag, vanilla, google) =>
    withOssie03(flag, () => {
      for (const v of [VANILLA_02, GOOGLE_02, VANILLA, GOOGLE, '0.4.0', '', '0.3.0.DEV0']) {
        const read = v === vanilla || v === google;
        expect([isFormatVersion(v), isStoredVersion(v), isImportVersion(v)]).toEqual([read, read, read]);
        expect(isOlderStoredVersion(v)).toBe(flag === '1' && v.startsWith('0.2.0.dev0'));
        expect(rootModelVersion({ version: v, name: 'm', datasets: [] }))
          .toBe(flag === '0' && (v === vanilla || v === VANILLA) ? v : undefined);
      }
      expect<string[]>([writtenVersion('ossie'), writtenVersion('google')]).toEqual([vanilla, google]);
    }));

  // The version errors name the versions the load accepts. With the 0.3 flag
  // on, a 0.2.0.dev0 file with its model at the root gets no advice to import
  // it, since import reads no 0.2.0.dev0 file.
  test.each([
    ['0', VANILLA_02, [
      { version: GOOGLE, semantic_model: [{ name: 'm', entities: [] }] },
      { version: '0.4.0', semantic_model: [{ name: 'm', datasets: [] }] },
    ]],
    ['1', VANILLA, [
      { version: GOOGLE_02, semantic_model: [{ name: 'm', entities: [] }] },
      { version: VANILLA_02, name: 'm', datasets: [] },
    ]],
  ])('with KCMD_OSSIE_0_3=%s, the version errors name the %s versions', (flag, accepted, refused) =>
    withOssie03(flag, () => {
      expect(() => fromDocument({ semantic_model: [] })).toThrow(new Error(
        `Semantic model load error: missing 'version'; declare '${accepted}' (vanilla Ossie) or ` +
        `'${accepted}/google' (the extended profile) at the top level.`));
      for (const doc of refused) {
        expect(() => fromDocument(doc)).toThrow(new Error(
          `Semantic model load error: version '${doc.version}' is not supported by this kcmd; ` +
          `expected '${accepted}' or '${accepted}/google'.`));
      }
    }));

  test('a 0.3.0.dev0 document with no datasets, such as an Ossie ontology, is refused as holding no model', () => {
    const text = 'version: 0.3.0.dev0\nname: Flights\nontology:\n  concepts: []\n';
    expect(loadSemanticModels([{name: 'flights', text}]).error).toBe(
      "Model document 'flights': Semantic model load error: the document has version '0.3.0.dev0' and " +
      "no 'datasets', so it holds no Apache Ossie semantic model. kcmd reads no other Ossie document, " +
      'such as an ontology or a mapping.',
    );
  });

  test('an unknown key is a hard load error (objects are strict)', () => {
    // Objects are `.strict()`: an unrecognized key is rejected rather than
    // silently dropped, so a typo cannot slip through unnoticed.
    expect(() => fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [{
        name: 'a',
        source: bqTable('a'),
        primary_key: ['id'],
        fields: [{ name: 'id', expression: expr('id'), bogus: true }],
      }],
    })).toThrow("field 'a.id': unknown key 'bogus'");
  });

  test('duplicate dataset names are a hard load error', () => {
    expect(() => fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [
        { name: 'orders', source: bqTable('a'), primary_key: ['id'], fields: [fieldEntry('id')] },
        { name: 'orders', source: bqTable('b'), primary_key: ['id'], fields: [fieldEntry('id')] },
      ],
    })).toThrow(/duplicate dataset name 'orders'/);
  });

  test('model and metric descriptions carry through to the IR', () => {
    const { models } = fromDocument({
      version: VANILLA,
      name: 'm',
      description: 'a sales model',
      datasets: [{ name: 'orders', source: bqTable('orders'), primary_key: ['id'], fields: [fieldEntry('id')] }],
      metrics: [{ name: 'c', description: 'row count', expression: expr('COUNT(orders.id)') }],
    });
    expect(models[0].description).toBe('a sales model');
    expect(models[0].metrics[0].description).toBe('row count');
  });

  test('JSON text loads identically to YAML (yaml.parse accepts JSON)', () => {
    const json = JSON.stringify({
      version: VANILLA,
      name: 'm',
      datasets: [{ name: 'a', source: bqTable('tbl', 'ds', 'proj'), primary_key: ['id'], fields: [fieldEntry('id')] }],
    });
    const { models } = loadModels(json);
    expect(models[0].entities[0].dataSource).toBe('proj.ds.tbl');
  });

  test('a root document without required keys or with empty datasets throws', () => {
    expect(() => fromDocument({ version: GOOGLE, foo: 'bar' })).toThrow("the document: unknown key 'foo'");
    expect(() => fromDocument({ version: VANILLA, name: 'm', datasets: [] }))
      .toThrow("model 'm': 'datasets' is an empty list; it takes at least one entry");
  });

  test('unparseable input throws', () => {
    expect(() => loadModels('{ this is : not valid')).toThrow(/load error/);
  });

  test('an alias inside the value its anchor names throws, naming the alias', () => {
    expect(() => loadModels(`version: "${VANILLA}"\nx: &a {self: *a}\nname: m\ndatasets: []\n`)).toThrow(
      "could not parse input: Alias '*a' at line 2, column 14 refers to a value that contains it",
    );
  });
});


describe('richer IR fields carry through from the format', () => {
  test('field and metric datatype populate the IR type', () => {
    const { models } = fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [{
        name: 'orders',
        source: bqTable('orders'),
        primary_key: ['id'],
        fields: [
          fieldEntry('id'),
          { name: 'amount', datatype: 'Decimal', expression: expr('amount') },
        ],
      }],
      metrics: [{ name: 'total', datatype: 'Decimal', expression: expr('SUM(orders.amount)') }],
    });
    expect(models[0].entities[0].fields[1].type).toBe('Decimal');
    expect(models[0].metrics[0].type).toBe('Decimal');
  });

  test('an off-vocabulary datatype is rejected (closed, case-sensitive enum)', () => {
    // Lowercase 'date' is not in the vocabulary (only 'Date' is); the closed
    // enum makes this a hard parse error rather than a silently mis-typed field.
    expect(() => fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [{
        name: 'orders',
        source: bqTable('orders'),
        primary_key: ['id'],
        fields: [
          fieldEntry('id'),
          { name: 'created', datatype: 'date', expression: expr('created') },
        ],
      }],
    })).toThrow(`field 'orders.created': datatype 'date' is not valid in a '${VANILLA}' document`);
  });

  test('a dataset unique_keys becomes Entity.uniqueKeys', () => {
    const { models } = fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [{
        name: 'orders',
        source: bqTable('orders'),
        primary_key: ['id'],
        unique_keys: [['sku', 'region'], ['external_id']],
        fields: [fieldEntry('id'), fieldEntry('sku'), fieldEntry('region'), fieldEntry('external_id')],
      }],
    });
    expect(models[0].entities[0].uniqueKeys).toEqual([['sku', 'region'], ['external_id']]);
  });

  test('a non-mapping GOOGLE block data value is rejected, naming the model', () => {
    expect(() => loadModels(JSON.stringify({
      version: VANILLA,
      name: 'm',
      nonportable_extensions: [{ vendor_name: 'GOOGLE', data: '{not json' }],
      datasets: [{ name: 'a', source: bqTable('a'), primary_key: ['id'], fields: [fieldEntry('id')] }],
    }))).toThrow("model 'm': 'data' of entry 1 of 'nonportable_extensions' is '{not json'; it takes a mapping");
  });

  test('ai_context instructions and synonyms are structural, not folded into description', () => {
    const { models } = fromDocument({
      version: VANILLA,
      name: 'm',
      description: 'a sales model',
      ai_context: { instructions: 'Prefer net revenue.', synonyms: ['sales', 'commerce'] },
      datasets: [{
        name: 'orders',
        source: bqTable('orders'),
        primary_key: ['id'],
        ai_context: { instructions: 'One row per order.', synonyms: ['purchases'] },
        fields: [
          fieldEntry('id'),
          {
            name: 'amount',
            expression: expr('amount'),
            ai_context: { instructions: 'Gross, before tax.' },
          },
        ],
      }],
    });
    const model = models[0];
    // Description stays the base text; instructions/synonyms live on aiContext.
    expect(model.description).toBe('a sales model');
    expect(model.aiContext?.instructions).toBe('Prefer net revenue.');
    expect(model.aiContext?.synonyms).toEqual(['sales', 'commerce']);

    // Dataset-level: no base description supplied, so it stays unset; instructions
    // and synonyms are structural.
    const entity = model.entities[0];
    expect(entity.description).toBeUndefined();
    expect(entity.aiContext?.instructions).toBe('One row per order.');
    expect(entity.aiContext?.synonyms).toEqual(['purchases']);

    // Field-level: instructions structural; no description text was supplied.
    const field = entity.fields[1];
    expect(field.description).toBeUndefined();
    expect(field.aiContext?.instructions).toBe('Gross, before tax.');
  });
});


describe('Apache Ossie v0.3.0.dev0 spec coverage', () => {
  const GRAPH = 'bigquery.googleapis.com/projects/proj/datasets/ds/propertyGraphs/g';
  // A document exercising model, dataset, field, relationship, and metric
  // fields from the Ossie 0.3.0 core schema, including nested
  // nonportable_extensions. It loads without throwing or spurious warnings, and
  // maps each field into the IR.
  const docText = JSON.stringify({
    version: VANILLA,
    name: 'sales',
    description: 'Sales semantic model',
    ai_context: { instructions: 'Prefer net.', synonyms: ['commerce'], examples: ['revenue by month'] },
    nonportable_extensions: [{ vendor_name: 'GOOGLE', data: {
      deployments: [{ name: 'main', target: GRAPH }],
    } }],
    datasets: [
      {
        name: 'orders',
        source: bqTable('orders', 'ds', 'proj'),
        primary_key: ['order_id'],
        unique_keys: [['external_id']],
        description: 'One row per order',
        ai_context: { instructions: 'Grain: order.', synonyms: ['purchases'] },
        nonportable_extensions: [{ vendor_name: 'DBT', data: { model: 'orders' } }],
        fields: [
          fieldEntry('order_id'),
          fieldEntry('external_id'),
          fieldEntry('customer_id'),
          {
            name: 'amount',
            expression: { sql: 'amount', nonportable_dialects: [{ dialect: 'BIGQUERY', expression: 'amount' }] },
            dimension: { is_time: false },
            label: 'Order amount',
            display_name: 'Amount',
            description: 'Gross amount',
            datatype: 'Decimal',
            ai_context: { instructions: 'Before tax.', synonyms: ['gross'] },
            extended_metadata: { default_aggregation: 'sum' },
            nonportable_extensions: [{ vendor_name: 'SNOWFLAKE', data: {} }],
          },
        ],
      },
      {
        name: 'customers',
        source: bqTable('customers', 'ds', 'proj'),
        primary_key: ['customer_id'],
        fields: [fieldEntry('customer_id')],
      },
    ],
    relationships: [{
      name: 'orders_customers',
      from: 'orders',
      to: 'customers',
      from_columns: ['customer_id'],
      to_columns: ['customer_id'],
      cardinality: 'ManyToOne',
      ai_context: { instructions: 'Each order has one customer.' },
      nonportable_extensions: [{ vendor_name: 'COMMON', data: {} }],
    }],
    metrics: [{
      name: 'total_amount',
      expression: { sql: 'SUM(orders.amount)', nonportable_dialects: [{ dialect: 'BIGQUERY', expression: 'SUM(orders.amount)' }] },
      description: 'Total sales',
      display_name: 'Total Amount',
      datatype: 'Decimal',
      ai_context: { instructions: 'Sum of amounts.', synonyms: ['revenue'] },
      extended_metadata: { desired_direction: 'higher_is_better' },
      nonportable_extensions: [{ vendor_name: 'GOODDATA', data: {} }],
    }],
  });

  test('a maximal spec document loads without throwing', () => {
    expect(() => loadModels(docText)).not.toThrow();
  });

  test('nested nonportable_extensions do not produce warnings (accepted, validated)', () => {
    const { warnings } = loadModels(docText);
    expect(warnings).toEqual([]);
  });

  test('nested nonportable_extensions are preserved verbatim at every level', () => {
    const { models } = loadModels(docText);
    const m = models[0];
    // Model level: the GOOGLE block is read into the model and removed.
    expect(m.deployments).toEqual([{ name: 'main', target: GRAPH }]);
    expect(m.customExtensions).toBeUndefined();
    // Dataset / field / relationship / metric levels: kept verbatim as mappings.
    expect(m.entities[0].customExtensions).toEqual([{ vendorName: 'DBT', data: { model: 'orders' } }]);
    const amount = m.entities[0].fields.find(f => f.name === 'amount')!;
    expect(amount.customExtensions).toEqual([{ vendorName: 'SNOWFLAKE', data: {} }]);
    expect(m.relationships[0].customExtensions).toEqual([{ vendorName: 'COMMON', data: {} }]);
    expect(m.metrics[0].customExtensions).toEqual([{ vendorName: 'GOODDATA', data: {} }]);
  });

  test('every supported field maps into the IR', () => {
    const { models } = loadModels(docText);
    const m = models[0];
    expect(m.name).toBe('sales');
    expect(m.description).toBe('Sales semantic model');
    expect(m.aiContext?.examples).toEqual(['revenue by month']);
    expect(m.aiContext?.instructions).toBe('Prefer net.');
    expect(m.aiContext?.synonyms).toEqual(['commerce']);

    const orders = m.entities[0];
    expect(orders.dataSource).toBe('proj.ds.orders');
    expect(orders.keys).toEqual(['order_id']);
    expect(orders.uniqueKeys).toEqual([['external_id']]);
    expect(orders.aiContext?.instructions).toBe('Grain: order.');
    expect(orders.aiContext?.synonyms).toEqual(['purchases']);

    const amount = orders.fields.find(f => f.name === 'amount')!;
    expect(amount.sql).toBe('amount');
    expect(amount.expression).toBe('amount');
    expect(amount.type).toBe('Decimal');
    expect(amount.label).toBe('Order amount');
    expect(amount.displayName).toBe('Amount');
    expect(amount.description).toBe('Gross amount');
    expect(amount.dimension?.isTime).toBe(false);
    expect(isTimeDimension(amount)).toBe(false);
    expect(amount.aiContext?.instructions).toBe('Before tax.');
    expect(amount.aiContext?.synonyms).toEqual(['gross']);
    expect(amount.extendedMetadata).toEqual({ defaultAggregation: 'sum' });

    const rel = m.relationships[0];
    expect(rel.source.entity).toBe('orders');
    expect(rel.destination.entity).toBe('customers');
    expect(rel.cardinality).toBe('ManyToOne');
    expect(rel.aiContext?.instructions).toBe('Each order has one customer.');

    const metric = m.metrics[0];
    expect(metric.sql).toBe('SUM(orders.amount)');
    expect(metric.expression).toBe('SUM(orders.amount)');
    expect(metric.type).toBe('Decimal');
    expect(metric.displayName).toBe('Total Amount');
    expect(metric.entity).toBe('orders');
    expect(metric.aiContext?.instructions).toBe('Sum of amounts.');
    expect(metric.aiContext?.synonyms).toEqual(['revenue']);
    expect(metric.extendedMetadata).toEqual({ desiredDirection: 'higher_is_better' });
  });

  test('all nine nonportable dialects, sql, and ten datatypes are accepted, while OSSIE_SQL_2026 in nonportable_dialects and unknown dialects are rejected', () => {
    const dialects = ['ANSI_SQL', 'BIGQUERY', 'SPANNER', 'MYSQL', 'POSTGRES', 'ALLOYDB', 'SQLSERVER', 'SNOWFLAKE', 'DATABRICKS'];
    const datatypes = [...DATA_TYPES];  // the loader accepts exactly the IR vocabulary
    const { models } = fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [{
        name: 'd',
        source: bqTable('d'),
        primary_key: ['f0'],
        fields: datatypes.map((dt, i) => ({
          name: `f${i}`,
          datatype: dt,
          expression: i === dialects.length ?
            { sql: `c${i}` } :
            { nonportable_dialects: [{ dialect: dialects[i], expression: `c${i}` }] },
        })),
      }],
    });
    // Every value is accepted. `Opaque` loads as no type.
    expect(models[0].entities[0].fields.map(f => f.type))
      .toEqual(datatypes.map(dt => (dt === 'Opaque' ? undefined : dt)));

    const fieldWithDialect = (dialect: string) => ({
      version: VANILLA,
      name: 'm',
      datasets: [{
        name: 'd',
        source: bqTable('d'),
        primary_key: ['f'],
        fields: [{
          name: 'f',
          expression: { nonportable_dialects: [{ dialect, expression: 'c' }] },
        }],
      }],
    });

    expect(() => fromDocument(fieldWithDialect('OSSIE_SQL_2026')))
      .toThrow("'OSSIE_SQL_2026' is not allowed in 'nonportable_dialects'");

    for (const nonSql of ['MDX', 'TABLEAU', 'MAQL', 'THOUGHTSPOT', 'TSQL']) {
      expect(() => fromDocument(fieldWithDialect(nonSql)))
        .toThrow(`Unknown dialect '${nonSql}'`);
    }
  });
});


// Reads a real fixture file from tests/libts/semantic/fixtures and returns its
// text, so these tests exercise the on-disk YAML path (loadModels) end to end
// rather than hand-built object literals.
function fixture(name: string): string {
  return readFileSync(join(__dirname, 'fixtures', name), 'utf8');
}

describe('gold fixtures parse from disk (real YAML files)', () => {
  test('ossie03/star_orders_customer.yaml: happy path (ai_context, time dimension, metrics)', () => {
    const {models} = loadModels(fixture('ossie03/star_orders_customer.yaml'));
    expect(models).toHaveLength(1);
    const m = models[0];
    expect(m.name).toBe('sales');
    expect(m.aiContext?.instructions).toBe('Use this model for order analysis.');
    expect(m.entities.map(e => e.name)).toEqual(['orders', 'customer']);
    expect(m.entities[0].keys).toEqual(['o_orderkey']);
    expect(m.relationships.map(r => r.name)).toEqual(['orders_to_customer']);

    const orderdate = m.entities[0].fields.find(f => f.name === 'o_orderdate')!;
    expect(orderdate.aiContext?.synonyms).toEqual(['order date', 'date']);
    expect(orderdate.label).toBe('Order Date');
    expect(orderdate.dimension?.isTime).toBe(true);
    expect(isTimeDimension(orderdate)).toBe(true);
    expect(orderdate.description).toBeUndefined();

    const revenue = m.metrics.find(mt => mt.name === 'total_revenue')!;
    expect(revenue.expression).toBe('SUM(orders.o_totalprice)');
    expect(revenue.entity).toBe('orders');
    expect(revenue.aiContext?.synonyms).toEqual(['revenue', 'sales']);
    const count = m.metrics.find(mt => mt.name === 'order_count')!;
    expect(count.entity).toBe('orders');
    expect(count.expression).toBe('COUNT(orders.o_orderkey)');
  });

  test('ossie03/vendor_dialects.yaml: non-target dialects kept as imported_expression', () => {
    const {models, warnings} = loadModels(fixture('ossie03/vendor_dialects.yaml'));
    const m = models[0];
    expect(m.name).toBe('vendor_sales');

    const label = m.entities[0].fields.find(f => f.name === 'order_status_label')!;
    expect(label.expression).toBeUndefined();
    expect(label.importedDialect).toBe('SNOWFLAKE');
    expect(label.importedExpression).toContain('IFF(');

    const fulfilled = m.metrics.find(mt => mt.name === 'fulfilled_revenue')!;
    expect(fulfilled.expression).toBeUndefined();
    expect(fulfilled.importedDialect).toBe('SNOWFLAKE');
    expect(fulfilled.entity).toBe('orders');

    // Portable control metric still resolves to a target expression.
    const control = m.metrics.find(mt => mt.name === 'total_revenue')!;
    expect(control.expression).toBe('SUM(orders.o_totalprice)');

    expect(warnings).toContain(
      "field 'orders.order_status_label': no 'BIGQUERY' or 'ANSI_SQL' " +
      "dialect, so a BIGQUERY table cannot run its 'SNOWFLAKE' expression" +
      "; give it one, or add one with 'kcmd import <file> --input " +
      "first-party --flavor ossie --transpile'",
    );
  });

  test('ossie03/sales.yaml and ossie03/sales_vanilla.yaml: unique_keys and nonportable_extensions', () => {
    const google = loadModels(fixture('ossie03/sales.yaml')).models[0];
    const orders = google.entities.find(e => e.name === 'orders')!;
    expect(orders.uniqueKeys).toEqual([['order_code']]);
    expect(google.customExtensions).toEqual([{ vendorName: 'DBT', data: { owner: 'analytics', tags: ['core', 1] } }]);
    expect(orders.fields.find(f => f.name === 'amount')!.customExtensions)
      .toEqual([{ vendorName: 'DBT', data: { column: 'amount', verified: true } }]);

    const vanilla = loadModels(fixture('ossie03/sales_vanilla.yaml')).models[0];
    expect(vanilla.customExtensions).toEqual([{ vendorName: 'DBT', data: { owner: 'analytics', tags: ['core', 1] } }]);
    expect(vanilla.deployments?.map(d => d.name)).toEqual(['prod']);
    expect(vanilla.profiles?.map(p => p.name)).toEqual(['prod']);
    expect(vanilla.entities.find(e => e.name === 'customer')!.extends).toEqual(['party']);
    expect(vanilla.relationships[0].description).toBe('Who placed the order.');
    expect(vanilla.metrics.find(mt => mt.name === 'row_count')!.authoredEntity).toBe('orders');
  });

  test('ossie03/sales_google_ext.yaml: deployments + datatypes + unique_keys', () => {
    const {models} = loadModels(fixture('ossie03/sales_google_ext.yaml'));
    const m = models[0];
    expect(m.customExtensions).toBeUndefined();
    expect(m.deployments).toEqual([{
      name: 'default',
      target:
        'bigquery.googleapis.com/projects/demo/datasets/sales/propertyGraphs/sales_graph',
    }]);
    const orders = m.entities[0];
    expect(orders.uniqueKeys).toEqual([['o_orderkey'], ['o_ordernumber']]);
    expect(orders.fields.map(f => f.type)).toEqual(['Integer', 'String', 'Date', 'Decimal']);
    expect(m.metrics[0].type).toBe('Decimal');
    // Expressions use BIGQUERY directly rather than the ANSI_SQL fallback.
    expect(m.metrics[0].expression).toBe('SUM(orders.o_totalprice)');
    expect(m.metrics[0].importedExpression).toBeUndefined();
    expect(orders.fields.every(f => f.expression && !f.importedExpression)).toBe(true);
  });

  test('ossie03/tpcds_date_edge.yaml and ossie03/retail_vanilla.yaml load cleanly', () => {
    const tpcds = loadModels(fixture('ossie03/tpcds_date_edge.yaml'));
    expect(tpcds.models).toHaveLength(1);
    expect(tpcds.warnings).toEqual([]);
    const m = tpcds.models[0];
    expect(m.name).toBe('tpcds_model');
    expect(m.entities).toHaveLength(5);
    expect(m.entities[0].keys).toEqual(['ss_item_sk', 'ss_ticket_number']);
    expect(m.relationships).toHaveLength(4);
    expect(m.entities.find(e => e.name === 'date_dim')!.customExtensions)
      .toEqual([{ vendorName: 'GOODDATA', data: { date_dimension: true, granularities: ['DAY', 'WEEK', 'MONTH', 'QUARTER', 'YEAR'] } }]);

    const retail = loadModels(fixture('ossie03/retail_vanilla.yaml')).models[0];
    expect(retail.name).toBe('retail_vanilla');
    const amount = retail.entities[0].fields.find(f => f.name === 'amount')!;
    expect(amount.sql).toBe('o_amount');
    expect(amount.expression).toBe('o_amount');
    expect(amount.displayName).toBe('Sales Amount');
    expect(amount.extendedMetadata).toEqual({ defaultAggregation: 'sum' });
    expect(retail.entities[0].metrics?.[0].name).toBe('total_amount');
    expect(retail.relationships[0].cardinality).toBe('ManyToOne');
  });
});

describe('duplicate names within a model are hard errors (uniqueness checks)', () => {
  test('duplicate field names within a dataset are a hard error', () => {
    expect(() => fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [{
        name: 'orders',
        source: bqTable('orders'),
        primary_key: ['id'],
        fields: [
          fieldEntry('id'),
          { name: 'amount', expression: expr('amount') },
          { name: 'amount', expression: expr('amount2') },
        ],
      }],
    })).toThrow(/duplicate field name 'amount'/);
  });

  test('duplicate metric names within a model are a hard error', () => {
    expect(() => fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [{
        name: 'orders',
        source: bqTable('orders'),
        primary_key: ['id'],
        fields: [fieldEntry('id'), fieldEntry('amount')],
      }],
      metrics: [
        { name: 'total', expression: expr('SUM(orders.amount)') },
        { name: 'total', expression: expr('AVG(orders.amount)') },
      ],
    })).toThrow(/duplicate metric name 'total'/);
  });

  test('duplicate relationship names within a model are a hard error', () => {
    expect(() => fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [
        { name: 'orders', source: bqTable('orders'), primary_key: ['o_id'], fields: [fieldEntry('o_id'), fieldEntry('c_id')] },
        { name: 'customer', source: bqTable('customer'), primary_key: ['c_id'], fields: [fieldEntry('c_id')] },
      ],
      relationships: [
        { name: 'o2c', from: 'orders', to: 'customer', from_columns: ['c_id'], to_columns: ['c_id'] },
        { name: 'o2c', from: 'orders', to: 'customer', from_columns: ['c_id'], to_columns: ['c_id'] },
      ],
    })).toThrow(/duplicate relationship name 'o2c'/);
  });
});


describe('field label and time-dimension role align with the format models', () => {
  // Builds one field with the given extra props and returns its IR form.
  function field(props: Record<string, unknown>) {
    const { models } = fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [{
        name: 'd',
        source: bqTable('d'),
        primary_key: ['id'],
        fields: [fieldEntry('id'), { name: 'f', expression: expr('f'), ...props }],
      }],
    });
    return models[0].entities[0].fields[1];
  }

  test('label is preserved structurally, separate from description', () => {
    const f = field({ label: 'Order Date', description: 'The order date' });
    expect(f.label).toBe('Order Date');
    expect(f.description).toBe('The order date');
  });

  test('a label alone is not mis-mapped into description', () => {
    const f = field({ label: 'Order Date' });
    expect(f.label).toBe('Order Date');
    expect(f.description).toBeUndefined();
  });

  test('an explicit is_time:true makes it a time dimension', () => {
    const f = field({ dimension: { is_time: true } });
    expect(f.dimension?.isTime).toBe(true);
    expect(isTimeDimension(f)).toBe(true);
  });

  test('an explicit is_time:false overrides a temporal datatype', () => {
    const f = field({ dimension: { is_time: false }, datatype: 'Date' });
    expect(f.dimension?.isTime).toBe(false);
    expect(isTimeDimension(f)).toBe(false);
  });

  test('a temporal datatype infers a time dimension when is_time is unset', () => {
    const f = field({ dimension: {}, datatype: 'Date' });
    expect(f.dimension?.isTime).toBeUndefined();
    expect(isTimeDimension(f)).toBe(true);
  });

  test('a temporal datatype with no dimension block is not a dimension', () => {
    const f = field({ datatype: 'Date' });
    expect(f.dimension).toBeUndefined();
    expect(isTimeDimension(f)).toBe(false);
  });

  test('a non-temporal datatype with an empty dimension is not a time dimension', () => {
    const f = field({ dimension: {}, datatype: 'String' });
    expect(isTimeDimension(f)).toBe(false);
  });
});


describe('authoring sugars: entities alias, bare-string expression, deployment_target', () => {
  const TARGET =
    'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';

  test("'entities:' is an alias for 'datasets:'", () => {
    const { models } = fromDocument({
      version: GOOGLE,
      name: 'm',
      entities: [{
        name: 'a',
        source: bqTable('tbl', 'ds', 'proj'),
        primary_key: ['id'],
        fields: [fieldEntry('id')],
      }],
    });
    expect(models[0].entities.map(e => e.name)).toEqual(['a']);
    expect(models[0].entities[0].dataSource).toBe('proj.ds.tbl');
  });

  test("declaring both 'entities' and 'datasets' is an error", () => {
    expect(() => fromDocument({
      version: GOOGLE,
      name: 'm',
      entities: [{ name: 'a', source: bqTable('s'), fields: [] }],
      datasets: [{ name: 'b', source: bqTable('s'), fields: [] }],
    })).toThrow(/set either 'entities' or 'datasets', not both/);
  });

  test("'entities:' is refused in 0.3.0.dev0", () => {
    expect(() => fromDocument({
      version: VANILLA,
      name: 'm',
      entities: [{ name: 'a', source: bqTable('s'), fields: [] }],
    })).toThrow(new Error(
      `Semantic model load error: model 'm': 'entities' is a '${GOOGLE}' extension; use ` +
      `'datasets', or set the document version to '${GOOGLE}'.`,
    ));
  });

  test('a bare-string expression is rejected in both 0.3.0.dev0/google and 0.3.0.dev0', () => {
    for (const version of FLAVORS) {
      expect(() => fromDocument({
        version,
        name: 'm',
        [version === GOOGLE ? 'entities' : 'datasets']: [{
          name: 'a',
          source: bqTable('tbl', 'ds', 'proj'),
          primary_key: ['id'],
          fields: [{ name: 'id', expression: 'id_col' }],
        }],
      })).toThrow(
        `field 'a.id': a '${version}' document does not support the bare-string 'expression' shorthand. ` +
        "Write 'sql' for portable OSSIE_SQL_2026 text, or an 'ANSI_SQL' entry in 'nonportable_dialects' " +
        'to keep what the bare string meant.',
      );
      expect(() => fromDocument({
        version,
        name: 'm',
        [version === GOOGLE ? 'entities' : 'datasets']: [{
          name: 'a',
          source: bqTable('tbl', 'ds', 'proj'),
          primary_key: ['id'],
          fields: [fieldEntry('id')],
        }],
        metrics: [{ name: 'cnt', expression: 'COUNT(a.id)' }],
      })).toThrow(
        `metric 'cnt': a '${version}' document does not support the bare-string 'expression' shorthand.`,
      );
    }
  });

  test("a top-level 'deployment_target' is rejected with a migration pointer to 'deployments'", () => {
    expect(() => fromDocument({
      version: GOOGLE,
      name: 'm',
      deployment_target: TARGET,
      entities: [{ name: 'a', source: bqTable('s'), primary_key: ['id'], fields: [fieldEntry('id')] }],
    })).toThrow("model 'm': 'deployment_target' is no longer supported; migrate to the named 'deployments' list");
  });
});

describe('a field is unbound exactly when it has no expression', () => {
  // Google flavor throughout: a vanilla document must bind every field.
  test('an unbound field loads with no expression', () => {
    const { models } = fromDocument({
      version: GOOGLE,
      name: 'm',
      entities: [{
        name: 'a',
        source: bqTable('s'),
        primary_key: ['id'],
        fields: [fieldEntry('id'), { name: 'credit' }],
      }],
    }, { bindingOptional: true });
    const [id, credit] = models[0].entities[0].fields;
    expect(id.expression).toBe('id');
    expect(credit.expression).toBeUndefined();
  });

  test('an expression-less field is not a load error under a graph leg', () => {
    const { models } = fromDocument({
      version: GOOGLE,
      name: 'm',
      entities: [{
        name: 'a',
        source: bqTable('s'),
        primary_key: ['id'],
        fields: [fieldEntry('id'), { name: 'credit' }],
      }],
    });
    const credit = models[0].entities[0].fields.find(f => f.name === 'credit')!;
    expect(credit.expression).toBeUndefined();
  });
});


describe('a purely logical model loads only under bindingOptional', () => {
  // A logical-only model declares meaning (entities, fields, keys) with no
  // physical binding. Google flavor only: vanilla requires bindings.
  const logicalOnly = {
    version: GOOGLE,
    name: 'm',
    entities: [{
      name: 'orders',
      primary_key: ['id'],
      fields: [{ name: 'id' }, { name: 'amount' }, { name: 'status' }],
    }],
  };

  test('under bindingOptional it loads with an empty source and unbound fields', () => {
    const { models } = fromDocument(logicalOnly, { bindingOptional: true });
    const orders = models[0].entities[0];
    expect(orders.dataSource).toBe('');
    expect(orders.keys).toEqual(['id']);
    expect(orders.fields.map(f => f.name)).toEqual(['id', 'amount', 'status']);
    expect(orders.fields.every(f => f.expression === undefined)).toBe(true);
  });

  test('without bindingOptional the same model fails for the missing source', () => {
    let message = '';
    try {
      fromDocument(logicalOnly);
    } catch (e: any) {
      message = String(e.message ?? e);
    }
    expect(message).toContain("entity 'orders': a non-abstract entity requires a source");
    expect(message).not.toContain("requires an expression");
  });

  test('bindingOptional still rejects an abstract entity that also names a source', () => {
    expect(() => fromDocument({
      version: GOOGLE,
      name: 'm',
      entities: [{ name: 'Party', abstract: true, source: bqTable('party'), fields: [] }],
    }, { bindingOptional: true })).toThrow(/an abstract entity has no table/);
  });
});

// ---------------------------------------------------------------------------
// Flavor rules (b/567743138). The two document versions are two flavors of one
// format: '0.3.0.dev0' (vanilla Ossie, extensions only in
// nonportable_extensions) and '0.3.0.dev0/google' (native extension keys). The
// tests below pin what each flavor accepts and rejects, and what the IR
// records.
// ---------------------------------------------------------------------------

type Level = 'model'|'dataset'|'field'|'relationship'|'metric';
const LEVELS: Level[] = ['model', 'dataset', 'field', 'relationship', 'metric'];

function load(version: string, model: object, opts = {}) {
  return loadModels(JSON.stringify({ version, ...model }), opts);
}

// A small fully-bound 0.3.0 model. `patch` is applied to the object at `level`,
// so a test can place one key (ai_context, nonportable_extensions, ...) there.
function fullModel(level?: Level, patch: object = {}): any {
  const at = (l: Level) => (l === level ? patch : {});
  return {
    name: 'm', ...at('model'),
    datasets: [
      { name: 'orders', source: bqTable('orders'), primary_key: ['id'], ...at('dataset'),
        fields: [
          fieldEntry('id'),
          { name: 'customer_id', expression: expr('customer_id'), ...at('field') },
        ] },
      { name: 'customers', source: bqTable('customers'), primary_key: ['id'], fields: [fieldEntry('id')] },
    ],
    relationships: [{
      name: 'orders_to_customers', from: 'orders', to: 'customers',
      from_columns: ['customer_id'], to_columns: ['id'], ...at('relationship'),
    }],
    metrics: [{ name: 'order_count', expression: expr('COUNT(orders.id)'), ...at('metric') }],
  };
}

// The IR object a level maps to.
function irAt(m: any, level: Level): any {
  switch (level) {
    case 'model': return m;
    case 'dataset': return m.entities[0];
    case 'field': return m.entities[0].fields[1];
    case 'relationship': return m.relationships[0];
    case 'metric': return m.metrics[0];
  }
}

// A message about an entry of `entities` calls it an entity in a Google model
// and a dataset in a vanilla one.
describe('messages name an entity in the words of its flavor', () => {
  const google = (data: object) => [{ vendor_name: 'GOOGLE', data }];
  const proto = () => JSON.parse('{"__proto__": 1}');
  // [mistake, edit of fullModel in each flavor, message with <e> for the word]
  const cases: Array<[string, (m: any, v: string) => void, string]> = [
    ['an undefined endpoint', m => { m.relationships[0].to = 'ghost'; },
      "relationship 'orders_to_customers': 'to' <e> 'ghost' is not defined in the model"],
    ['two entity names', m => { m.datasets[1].name = 'Orders'; },
      "model 'm': duplicate <e> name 'Orders' (case-insensitive collision with 'orders'); names must be unique."],
    ['two field names', m => { m.datasets[0].fields[1].name = 'id'; },
      "<e> 'orders': duplicate field name 'id'; names must be unique."],
    ['a field name', m => { m.datasets[0].fields[1].name = 'customer id'; },
      "<e> 'orders': Field name 'customer id' is not valid; names must match " +
      '^[A-Za-z_][A-Za-z0-9_]{0,127}$: a letter or underscore, then letters, digits or underscores.'],
    ['a source', m => { m.datasets[0].source = 'bigquery.googleapis.com/projects/p/datasets/d'; },
      "<e> 'orders': source 'bigquery.googleapis.com/projects/p/datasets/d' is not a valid table reference."],
    ['a metric anchor', (m, v) => {
      if (v === GOOGLE) m.metrics[0].entity = 'ghost';
      else m.metrics[0].nonportable_extensions = google({ entity: 'ghost' });
    }, "metric 'order_count': 'entity' names 'ghost', which is not <a e> in this model."],
    ['an ai_context member', (m, v) => {
      m.datasets[0].ai_context = v === GOOGLE ? { custom: proto() } : proto();
    }, "<e> 'orders': custom ai_context member '__proto__' is not supported; rename it."],
  ];
  for (const [mistake, edit, message] of cases) {
    test(mistake, () => {
      for (const [v, word] of [[GOOGLE, 'entity'], [VANILLA, 'dataset']]) {
        const m = fullModel();
        edit(m, v);
        expect(() => load(v, m)).toThrow(message
          .replace('<a e>', word === 'entity' ? 'an entity' : 'a dataset')
          .replace('<e>', word));
      }
    });
  }

  test('a GOOGLE block on an entity', () => {
    expect(() => load(GOOGLE, fullModel('dataset', { nonportable_extensions: google({ extends: ['customers'] }) }))).toThrow(
      `entity 'orders': a 'GOOGLE' nonportable_extensions block is not accepted in a ` +
      `'${GOOGLE}' document. Everything it would carry is a native key in this flavor; ` +
      'write it as one.',
    );
    expect(() => load(GOOGLE, fullModel('dataset', { nonportable_extensions: google({}) }))).toThrow(
      `entity 'orders': a 'GOOGLE' nonportable_extensions block is not accepted in a ` +
      `'${GOOGLE}' document; remove it.`,
    );
  });
});

describe('a document holds exactly one semantic model', () => {
  test('one model loads', () => {
    for (const v of FLAVORS) expect(load(v, fullModel()).models).toHaveLength(1);
  });
  test('an empty datasets list is rejected', () => {
    expect(() => fromDocument({ version: VANILLA, name: 'm', datasets: [] }))
      .toThrow("model 'm': 'datasets' is an empty list; it takes at least one entry");
  });
});

describe('the declared version is preserved on the model', () => {
  for (const v of FLAVORS) {
    test(v, () => expect(load(v, fullModel()).models[0].version).toBe(v));
  }
});

describe('ai_context: custom members', () => {
  const expected = {
    instructions: 'Use for net revenue',
    synonyms: ['net_rev'],
    examples: ['What is net revenue?'],
    additionalProperties: { dbt_meta: { owner: 'analytics' }, priority: 3 },
  };

  test('the vanilla and Google worked examples load to the same AiContext', () => {
    const vanilla = loadModels(`
version: '${VANILLA}'
name: m
datasets:
  - name: orders
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders
    primary_key: [id]
    fields:
      - {name: id, expression: {sql: id}}
    ai_context:
      instructions: Use for net revenue
      synonyms: [net_rev]
      examples: ["What is net revenue?"]
      dbt_meta: {owner: analytics}
      priority: 3
`);
    const google = loadModels(`
version: '${GOOGLE}'
name: m
entities:
  - name: orders
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders
    primary_key: [id]
    fields:
      - {name: id, expression: {sql: id}}
    ai_context:
      instructions: Use for net revenue
      synonyms: [net_rev]
      examples: ["What is net revenue?"]
      custom:
        dbt_meta: {owner: analytics}
        priority: 3
`);
    expect(vanilla.models[0].entities[0].aiContext).toEqual(expected);
    expect(google.models[0].entities[0].aiContext).toEqual(expected);
  });

  test('custom members are carried at every level, in both flavors', () => {
    for (const level of LEVELS) {
      const v = load(VANILLA, fullModel(level, { ai_context: { k: 1 } })).models[0];
      const g = load(GOOGLE, fullModel(level, { ai_context: { custom: { k: 1 } } })).models[0];
      expect(irAt(v, level).aiContext).toEqual({ additionalProperties: { k: 1 } });
      expect(irAt(g, level).aiContext).toEqual({ additionalProperties: { k: 1 } });
    }
  });

  test('Google: a bare unknown key is still rejected', () => {
    expect(() => load(GOOGLE, fullModel('dataset', { ai_context: { synonym: ['x'] } })))
      .toThrow("entity 'orders': unknown key 'synonym' in 'ai_context'; it takes 'instructions', " +
        "'synonyms', 'examples' and 'custom'");
  });

  test("Google: 'custom' must be a mapping", () => {
    expect(() => load(GOOGLE, fullModel('dataset', { ai_context: { custom: ['x'] } })))
      .toThrow("entity 'orders': 'custom' of 'ai_context' is a list; it takes a mapping");
  });

  test("Google: 'custom' cannot hold a standard member", () => {
    expect(() => load(GOOGLE,
      fullModel('dataset', { ai_context: { custom: { synonyms: ['x'] } } })))
      .toThrow(/cannot hold 'synonyms'/);
  });

  test("Google: member names are case-sensitive, so custom.Synonyms is custom", () => {
    const m = load(GOOGLE,
      fullModel('dataset', { ai_context: { custom: { Synonyms: ['x'] } } })).models[0];
    expect(m.entities[0].aiContext).toEqual({ additionalProperties: { Synonyms: ['x'] } });
  });

  test("vanilla: a sibling named 'custom' is a custom member like any other", () => {
    const m = load(VANILLA,
      fullModel('dataset', { ai_context: { custom: { a: 1 } } })).models[0];
    expect(m.entities[0].aiContext).toEqual({ additionalProperties: { custom: { a: 1 } } });
  });

  test("vanilla: 'Synonyms' is a custom member, not a synonym", () => {
    const m = load(VANILLA,
      fullModel('dataset', { ai_context: { Synonyms: ['x'] } })).models[0];
    expect(m.entities[0].aiContext).toEqual({ additionalProperties: { Synonyms: ['x'] } });
  });

  test('a non-string example is rejected, not dropped, in both flavors', () => {
    for (const v of FLAVORS) {
      expect(() => load(v, fullModel('dataset', { ai_context: { examples: ['ok', 3] } })))
        .toThrow("entry 2 of 'examples' of 'ai_context' is 3; it takes a string");
    }
  });

  test('YAML values with no JSON counterpart (!!timestamp, !!binary, !!set) stay text', () => {
    const { models } = loadModels(`
version: '${VANILLA}'
name: m
datasets:
  - name: orders
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders
    primary_key: [id]
    fields:
      - {name: id, expression: {sql: id}}
    ai_context:
      reviewed: !!timestamp 2025-01-01
      blob: !!binary aGk=
      tags: !!set {a: null, b: null}
`);
    expect(models[0].entities[0].aiContext).toEqual({
      additionalProperties: {
        reviewed: '2025-01-01',
        blob: 'aGk=',
        tags: { a: null, b: null },
      },
    });
  });

  test('the string shorthand is instructions only', () => {
    for (const v of FLAVORS) {
      const m = load(v, fullModel('dataset', { ai_context: 'Use me' })).models[0];
      expect(m.entities[0].aiContext).toEqual({ instructions: 'Use me' });
    }
  });
});

describe('nonportable_extensions: where each vendor block is accepted', () => {
  const block = (vendor_name: string, data: Record<string, unknown> = {}) => ({ vendor_name, data });

  test('a third-party block is carried at all five levels, in both flavors', () => {
    for (const v of FLAVORS) {
      for (const level of LEVELS) {
        const m = load(v, fullModel(level, { nonportable_extensions: [block('ACME', { a: 1 })] }))
          .models[0];
        expect(irAt(m, level).customExtensions)
          .toEqual([{ vendorName: 'ACME', data: { a: 1 } }]);
      }
    }
  });

  test('Google: a GOOGLE block is rejected at every level, its vendor name in any case', () => {
    for (const level of LEVELS) {
      for (const vendor of ['GOOGLE', 'Google', 'google']) {
        expect(() => load(GOOGLE, fullModel(level, { nonportable_extensions: [block(vendor)] })))
          .toThrow(/'GOOGLE' nonportable_extensions block is not accepted/);
      }
    }
  });

  // The format defines no field-level GOOGLE extension, so the message does not
  // send the author to a native key.
  test('Google: a GOOGLE block on a field says no field-level extension exists', () => {
    expect(() => load(GOOGLE, fullModel('field', { nonportable_extensions: [block('GOOGLE')] })))
      .toThrow(/not accepted on a field; the format defines no field-level GOOGLE extension/);
  });

  test('vanilla: a GOOGLE block is rejected on a field only', () => {
    for (const level of LEVELS) {
      const run = () => load(VANILLA, fullModel(level, { nonportable_extensions: [block('GOOGLE')] }));
      if (level === 'field') {
        expect(run).toThrow(/cannot carry a 'GOOGLE' nonportable_extensions block on a field/);
      } else {
        expect(irAt(run().models[0], level).customExtensions).toBeUndefined();
      }
    }
  });

  test('several blocks from one vendor are kept in order', () => {
    const m = load(VANILLA, fullModel('field', {
      nonportable_extensions: [block('ACME', { n: 1 }), block('ACME', { n: 2 })],
    })).models[0];
    expect(irAt(m, 'field').customExtensions).toEqual([
      { vendorName: 'ACME', data: { n: 1 } },
      { vendorName: 'ACME', data: { n: 2 } },
    ]);
  });
});

describe('relationship description', () => {
  test('vanilla: a plain description is rejected, naming the GOOGLE-block form', () => {
    for (const description of ['d', 5]) {
      expect(() => load(VANILLA, fullModel('relationship', { description })))
        .toThrow(/cannot carry a plain 'description'[\s\S]*nonportable_extensions:[\s\S]*vendor_name: GOOGLE/);
    }
  });
  test('Google: a plain description loads', () => {
    const m = load(GOOGLE, fullModel('relationship', { description: 'd' })).models[0];
    expect(m.relationships[0].description).toBe('d');
  });
  test('vanilla: a description inside a GOOGLE block loads', () => {
    const m = load(VANILLA, fullModel('relationship', {
      nonportable_extensions: [{ vendor_name: 'GOOGLE', data: { description: 'd' } }],
    })).models[0];
    expect(m.relationships[0].description).toBe('d');
    expect(m.relationships[0].customExtensions).toBeUndefined();
  });
});

describe('metric entity anchor', () => {
  const countStar = (patch = {}) => fullModel('metric', { expression: expr('COUNT(*)'), ...patch });

  test('Google: an anchor sets entity and authoredEntity, with no warning', () => {
    const { models, warnings } = load(GOOGLE, countStar({ entity: 'orders' }));
    expect(models[0].metrics[0].entity).toBe('orders');
    expect(models[0].metrics[0].authoredEntity).toBe('orders');
    expect(warnings.some(w => w.includes('references no known entity'))).toBe(false);
  });
  test('vanilla: an anchor is rejected with a pointer to the alternatives', () => {
    expect(() => load(VANILLA, countStar({ entity: 'orders' })))
      .toThrow(/'entity' is a '0\.3\.0\.dev0\/google' extension/);
    // A metric reads fields, never columns.
    expect(() => load(VANILLA, countStar({ entity: 'orders' })))
      .toThrow(/takes its dataset from the fields it reads/);
  });
  test('without an anchor the entity is inferred, and authoredEntity is unset', () => {
    for (const v of FLAVORS) {
      const m = load(v, fullModel()).models[0];
      expect(m.metrics[0].entity).toBe('orders');
      expect(m.metrics[0].authoredEntity).toBeUndefined();
    }
  });
  test('COUNT(*) without an anchor still warns', () => {
    const { warnings } = load(GOOGLE, countStar());
    expect(warnings.some(w => w.includes('references no known entity'))).toBe(true);
  });
  test('an anchor naming an unknown dataset is rejected', () => {
    expect(() => load(GOOGLE, countStar({ entity: 'nope' })))
      .toThrow(/'entity' names 'nope', which is not an entity in this model/);
  });
  test('infers metric entity from the leading qualifier of a struct path', () => {
    const bqYaml = (text: string) =>
      `{ nonportable_dialects: [{ dialect: BIGQUERY, expression: ${JSON.stringify(text)} }] }`;
    for (const exprText of [
      'COUNT(orders.shipping_address.city)',
      'COUNT(`orders`.`shipping_address`.city)',
      'COUNT(orders.`shipping_address`.city)',
    ]) {
      const yaml = `version: "${GOOGLE}"
name: sales
entities:
  - name: orders
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders
    primary_key: [o_id]
    fields:
      - { name: o_id, expression: ${bqYaml('o_id')} }
      - { name: shipping_address, expression: ${bqYaml('shipping_address')} }
  - name: shipping_address
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/shipping_address
    primary_key: [addr_id]
    fields:
      - { name: addr_id, expression: ${bqYaml('addr_id')} }
      - { name: city, expression: ${bqYaml('city')} }
metrics:
  - name: city_count
    expression: ${bqYaml(exprText)}
`;
      const { models, warnings } = loadModels(yaml);
      expect(models[0].metrics[0].entity).toBe('orders');
      expect(warnings).toEqual([]);
    }
  });
  test('does not mistake a function namespace like NET.HOST for an entity qualifier, infers entity across dialect entries, and warns with fix hint when an expression cannot be parsed', () => {
    const bqYaml = (text: string) =>
      `{ nonportable_dialects: [{ dialect: BIGQUERY, expression: ${JSON.stringify(text)} }] }`;
    const netYaml = `version: "${GOOGLE}"
name: sales
entities:
  - name: orders
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders
    primary_key: [o_id]
    fields:
      - { name: o_id, expression: ${bqYaml('o_id')} }
      - { name: url, expression: ${bqYaml('url')} }
      - { name: order_date, expression: ${bqYaml('order_date')} }
      - { name: flags, expression: ${bqYaml('flags')} }
  - name: NET
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/net
    primary_key: [n_id]
    fields:
      - { name: n_id, expression: ${bqYaml('n_id')} }
      - { name: HOST, expression: ${bqYaml('HOST')} }
metrics:
  - name: host_count
    expression: ${bqYaml('COUNT(DISTINCT NET.HOST(orders.url))')}
  - name: multi_dialect_count
    expression:
      nonportable_dialects:
        - { dialect: BIGQUERY, expression: "COUNT(*)" }
        - { dialect: SNOWFLAKE, expression: "COUNT(orders.url)" }
  - name: recent_count
    expression: ${bqYaml('COUNTIF(orders.order_date >= DATE "2024-01-01")')}
  - name: flagged_sum
    expression: ${bqYaml('SUM(orders.flags & 0x1)')}
  - name: anchored_broken
    entity: orders
    expression: ${bqYaml('SUM(orders.url')}
  - name: inferred_from_other_dialect
    expression:
      nonportable_dialects:
        - { dialect: BIGQUERY, expression: "COUNT(orders.url)" }
        - { dialect: SNOWFLAKE, expression: "SUM(orders.url" }
`;
    const netLoaded = loadModels(netYaml);
    expect(netLoaded.models[0].metrics.map(m => m.entity)).toEqual([
      'orders', 'orders', 'orders', 'orders', 'orders', 'orders',
    ]);
    expect(netLoaded.warnings).toEqual([]);

    const unparseable = load(GOOGLE, fullModel('metric', { expression: expr('SUM(orders.id') }));
    expect(unparseable.warnings).toContain(
      "metric 'order_count': expression could not be parsed; entity inference was " +
      "skipped (set 'entity' on the metric, or backtick-quote a reserved " +
      "qualifier, such as `Date`.amount)",
    );
    expect(unparseable.warnings.some(w => w.includes('references no known entity'))).toBe(false);

    const vanillaUnparseable = load(VANILLA, fullModel('metric', { expression: expr('SUM(orders.id') }));
    expect(vanillaUnparseable.warnings).toContain(
      "metric 'order_count': expression could not be parsed; dataset inference was " +
      "skipped (set 'entity' in a GOOGLE nonportable_extensions block on the metric, " +
      `or use version '${GOOGLE}' and set 'entity' on the metric, or ` +
      "backtick-quote a reserved qualifier, such as `Date`.amount)",
    );

    // Unparseable 0.3.0 OSSIE_SQL_2026 fails load validation directly.
    expect(() => load(GOOGLE, fullModel('metric', { expression: { sql: 'SUM(Order.amount)' } })))
        .toThrow("'sql' is not OSSIE_SQL_2026");
  });
});

describe('vanilla: GOOGLE blocks are read into the model', () => {
  const google = (data: unknown) => ({ vendor_name: 'GOOGLE', data });
  const ACME = { vendor_name: 'ACME', data: { a: 1 } };
  const G = 'bigquery.googleapis.com/projects/acme/datasets/sales/propertyGraphs/retail';
  const PROD = { name: 'prod', entities: [{ name: 'orders', source: bqTable('orders', 'prod') }] };
  const LABEL = {
    model: "model 'm'", dataset: "dataset 'orders'",
    relationship: "relationship 'orders_to_customers'", metric: "metric 'order_count'",
  } as const;
  const atLevel = (level: keyof typeof LABEL, ...blocks: object[]) =>
    fullModel(level, { nonportable_extensions: blocks });

  // fullModel, with `orders` extending a `base_order` that declares a field,
  // and each key at its own level either in a GOOGLE block beside a
  // third-party block or, in the Google flavor, natively.
  function retail(version: string): any {
    const m = fullModel();
    const vanilla = version === VANILLA;
    m.datasets.push({
      name: 'base_order',
      source: bqTable('base_order'),
      primary_key: ['id'],
      fields: [fieldEntry('id'), fieldEntry('placed_at')],
    });
    const keys: [any, object][] = [
      [m, { deployments: [{ name: 'bq_prod', target: G }] }],
      [m.datasets[0], { extends: ['base_order'] }],
      [m.relationships[0], { description: 'who placed it' }],
      [m.metrics[0], { entity: 'orders' }],
    ];
    for (const [o, key] of keys) {
      if (vanilla) o.nonportable_extensions = [google(key), ACME];
      else Object.assign(o, key);
    }
    if (vanilla) m.nonportable_extensions[0] = google({ profiles: [PROD], deployments: [{ name: 'bq_prod', target: G }] });
    return m;
  }

  test('each key loads, its block is removed, and a third-party block stays', () => {
    const m = load(VANILLA, retail(VANILLA)).models[0];
    expect(m.profiles).toEqual([loadProfileFile(JSON.stringify(PROD), 'prod')]);
    expect(m.deployments).toEqual([{ name: 'bq_prod', target: G }]);
    expect(googleDeploymentTargets(m).uris).toEqual([G]);
    expect(m.entities[0].extends).toEqual(['base_order']);
    expect(m.relationships[0].description).toBe('who placed it');
    expect(m.metrics[0].authoredEntity).toBe('orders');
    expect(m.metrics[0].entity).toBe('orders');
    for (const o of [m, m.entities[0], m.relationships[0], m.metrics[0]]) {
      expect(o.customExtensions).toEqual([{ vendorName: 'ACME', data: { a: 1 } }]);
    }
  });

  test('the keys load as the Google flavor loads them, and extends is read before inheritance resolves', () => {
    const vanilla = load(VANILLA, retail(VANILLA)).models[0];
    const googleModel = load(GOOGLE, retail(GOOGLE)).models[0];
    const withoutBlocks = (o: any) => { const { customExtensions, ...rest } = o; return rest; };
    for (const key of ['entities', 'relationships', 'metrics'] as const) {
      expect(vanilla[key].map(withoutBlocks)).toEqual(googleModel[key].map(withoutBlocks));
    }
    expect(vanilla.deployments).toEqual(googleModel.deployments);
    const fields = (m: any) => resolveInheritance(m).model.entities[0].fields.map((f: any) => f.name);
    expect(fields(vanilla)).toEqual(['id', 'customer_id', 'placed_at']);
    expect(fields(vanilla)).toEqual(fields(googleModel));
  });

  test('data that is not a mapping fails, naming the object', () => {
    for (const level of ['model', 'dataset', 'relationship', 'metric'] as const) {
      for (const data of ['{not json', [], 'x', null]) {
        expect(() => load(VANILLA, atLevel(level, google(data)))).toThrow(
          new RegExp(`${LABEL[level]}: 'data' of entry 1 of 'nonportable_extensions' .*; it takes a mapping`),
        );
      }
    }
  });

  test('a key the level does not take fails, naming the object', () => {
    const cases = [
      ['model', 'extends', "'profiles' and 'deployments'"],
      ['dataset', 'entity', "'extends'"],
      ['dataset', 'deploymentTargets', "'extends'"],
      ['relationship', 'deployments', "'description'"],
      ['metric', 'description', "'entity'"],
    ] as const;
    for (const [level, key, takes] of cases) {
      expect(() => load(VANILLA, atLevel(level, google({ [key]: 'x' })))).toThrow(
        `${LABEL[level]}: '${key}' is not a key a GOOGLE nonportable_extensions block takes on a ` +
        `${level}; it takes ${takes}.`,
      );
    }
  });

  test('abstract fails, naming the dataset and the Google flavor', () => {
    expect(() => load(VANILLA, atLevel('dataset', google({ abstract: true })))).toThrow(
      `dataset 'orders': a GOOGLE nonportable_extensions block cannot declare 'abstract' in a ` +
      `'${VANILLA}' document. An abstract dataset has no table, and every '${VANILLA}' ` +
      `dataset needs a 'source'. A model that needs an abstract entity uses '${GOOGLE}'.`,
    );
  });

  // An abstract dataset has no table, so it names no source and binds no
  // field. Its block is read before the bindings are checked.
  test('abstract on a dataset with no source and an unbound field fails the same way', () => {
    const m = fullModel();
    m.datasets[0].nonportable_extensions = [google({ extends: ['Party'] })];
    m.datasets.push({
      name: 'Party',
      nonportable_extensions: [google({ abstract: true })],
      fields: [{ name: 'id', datatype: 'String' }],
    });
    expect(() => load(VANILLA, m)).toThrow(
      `dataset 'Party': a GOOGLE nonportable_extensions block cannot declare 'abstract' in a ` +
      `'${VANILLA}' document. An abstract dataset has no table, and every '${VANILLA}' ` +
      `dataset needs a 'source'. A model that needs an abstract entity uses '${GOOGLE}'.`,
    );
  });

  test("a model's deploymentTargets fails, naming deployments as its replacement", () => {
    expect(() => load(VANILLA, atLevel('model', google({ deploymentTargets: [G] })))).toThrow(
      "Semantic model load error: model 'm': 'deploymentTargets' is no longer supported; use " +
      "'deployments' inside the GOOGLE nonportable_extensions block instead, for example " +
      'deployments: [{name: default, target: <target>}].',
    );
  });

  test('a value the Google flavor rejects for the same key fails', () => {
    const block = 'the GOOGLE nonportable_extensions block';
    const cases = [
      ['model', { deployments: [{ name: 'a' }] }, "deployment 'a': 'target' is missing; it takes a string"],
      ['model', { deployments: [{ name: 'a', target: G, extra: 1 }] },
        "deployment 'a': unknown key 'extra'; it takes 'name', 'target' and 'profile'"],
      ['model', { deployments: null }, `${block}: 'deployments' is empty; it takes a list`],
      ['dataset', { extends: 'base_order' }, `${block}: 'extends' is 'base_order'; it takes a list`],
      ['dataset', { extends: [1, 2] }, `${block}: entry 1 of 'extends' is 1; it takes a string\n` +
        `${LABEL.dataset}: ${block}: entry 2 of 'extends' is 2; it takes a string`],
      ['relationship', { description: 5 }, `${block}: 'description' is 5; it takes a string`],
      ['metric', { entity: ['orders'] }, `${block}: 'entity' is a list; it takes a string`],
    ] as const;
    for (const [level, data, message] of cases) {
      expect(() => load(VANILLA, atLevel(level, google(data)))).toThrow(
        new Error(`Semantic model load error: ${LABEL[level]}: ${message}`));
    }
    expect(() => load(VANILLA, atLevel('metric', google({ entity: 'nope' })))).toThrow(
      "metric 'order_count': 'entity' names 'nope', which is not a dataset in this model.");
    expect(() => load(VANILLA, atLevel('model', google({ deployments: [
      { name: 'a', target: G }, { name: 'b', target: G }] })))).toThrow(
      "deployments 'a' and 'b' target the same resource");
  });

  test('each profile is read as a profile file is, and two may not share a name', () => {
    const fileError = (text: string) => {
      try {
        loadProfileFile(text, 'prod');
      } catch (err: any) {
        return err.message;
      }
    };
    for (const profile of [{ name: 'prod', datasets: [] }, { name: 'prod', entities: 'orders' }]) {
      expect(() => load(VANILLA, atLevel('model', google({ profiles: [profile] })))).toThrow(
        `model 'm': ${fileError(JSON.stringify(profile))}`);
    }
    expect(() => load(VANILLA, atLevel('model', google({ profiles: PROD })))).toThrow(
      "model 'm': 'profiles' in a GOOGLE nonportable_extensions block must be a list.");
    expect(() => load(VANILLA, atLevel('model', google({ profiles: [{ entities: [] }] })))).toThrow(
      "model 'm': each profile in a GOOGLE nonportable_extensions block must be a mapping with a 'name'.");
    expect(() => load(VANILLA, atLevel('model', google({ profiles: [PROD, PROD] })))).toThrow(
      "model 'm': duplicate profile name 'prod'");
  });

  test('a profile name follows the rules the layout gives a profile file name', () => {
    const loadProfile = (name: string) => load(VANILLA, atLevel('model', google({ profiles: [{ name }] })));
    for (const name of ['', '1prod', 'a b', 'a/../b', 'x'.repeat(501)]) {
      expect(() => loadProfile(name)).toThrow(
        `model 'm': profile name '${name}' in a GOOGLE nonportable_extensions block is not valid; a ` +
        'profile name is a letter followed by up to 499 letters, digits, underscores and hyphens.');
    }
    for (const name of ['prod-eu_2', 'x'.repeat(500)]) {
      expect(loadProfile(name).models[0].profiles?.map(p => p.name)).toEqual([name]);
    }
    for (const name of ['default', 'Default']) {
      expect(() => loadProfile(name)).toThrow(
        `model 'm': a profile in a GOOGLE nonportable_extensions block may not be named '${name}'; ` +
        "'default' names the model's inline bindings.");
    }
    expect(() => load(VANILLA, atLevel('model', google({ profiles: [{ name: 'Prod' }, { name: 'prod' }] }))))
      .toThrow("model 'm': profiles 'Prod' and 'prod' in a GOOGLE nonportable_extensions block name the " +
        'same profile; profile names are unique ignoring case.');
  });

  test("a profile that sets 'version' or 'semantic_model' is told so without mention of a file", () => {
    for (const key of ['version', 'semantic_model']) {
      expect(() => load(VANILLA, atLevel('model', google({ profiles: [{ name: 'prod', [key]: VANILLA }] }))))
        .toThrow(`model 'm': profile 'prod' in a GOOGLE nonportable_extensions block sets '${key}', which a ` +
          'profile may not set.');
    }
  });

  test('a key two GOOGLE blocks on one object both set fails, naming the key', () => {
    expect(() => load(VANILLA, atLevel('metric', google({ entity: 'orders' }), google({ entity: 'orders' }))))
      .toThrow("metric 'order_count': two GOOGLE nonportable_extensions blocks both set 'entity'; set it " +
        'in one block.');
    expect(() => load(VANILLA, atLevel('dataset', google({ extends: ['customers'] }), google({ extends: ['customers'] }))))
      .toThrow("dataset 'orders': two GOOGLE nonportable_extensions blocks both set 'extends'; set it in " +
        'one block, listing every parent there.');
  });

  test("a metric's block entity fills authoredEntity and entity, so COUNT(*) gives no warning", () => {
    const { models, warnings } = load(VANILLA, fullModel('metric', {
      expression: expr('COUNT(*)'), nonportable_extensions: [google({ entity: 'orders' })],
    }));
    expect(models[0].metrics[0].authoredEntity).toBe('orders');
    expect(models[0].metrics[0].entity).toBe('orders');
    expect(warnings.some(w => w.includes('references no known dataset'))).toBe(false);
  });

  test("the native anchor error offers the GOOGLE block", () => {
    expect(() => load(VANILLA, fullModel('metric', { entity: 'orders' }))).toThrow(
      `To anchor it explicitly, set 'entity' in a GOOGLE nonportable_extensions block on the ` +
      `metric, or set the document version to '${GOOGLE}'.`);
  });

  test('a native extends or abstract key on a vanilla dataset fails, naming the dataset and the fix', () => {
    for (const ext of [['Party'], 'Party']) {
      expect(() => load(VANILLA, fullModel('dataset', { extends: ext }))).toThrow(
        `dataset 'orders': 'extends' is a '${GOOGLE}' extension. ` +
        `Set 'extends' in a GOOGLE nonportable_extensions block on the dataset, ` +
        `or set the document version to '${GOOGLE}'.`);
    }

    const m = fullModel();
    m.datasets.push({
      name: 'Party',
      abstract: true,
      fields: [{ name: 'id', datatype: 'String' }],
    });
    expect(() => load(VANILLA, m)).toThrow(
      `dataset 'Party': 'abstract' is a '${GOOGLE}' extension. ` +
      `An abstract dataset has no table, and every '${VANILLA}' dataset ` +
      `needs a 'source'. A model that needs an abstract entity uses ` +
      `'${GOOGLE}'.`);

    // Beside a source, any value gets this error and not the Google flavor's.
    // An extends on the same dataset does not hide it.
    for (const patch of [{ abstract: false }, { abstract: true, extends: ['Party'] }]) {
      let thrown = '';
      try {
        load(VANILLA, fullModel('dataset', patch));
      } catch (err: any) {
        thrown = err.message;
      }
      expect(thrown).toContain(
        `dataset 'orders': 'abstract' is a '${GOOGLE}' extension.`);
      expect(thrown).not.toContain("remove 'source'");
    }

    // In the Google flavor, extends is still a list.
    expect(() => load(GOOGLE, fullModel('dataset', { extends: 'Party' as any }))).toThrow(
      "entity 'orders': 'extends' is 'Party'; it takes a list");
  });

  test("a 'Google' or 'google' block is read as a GOOGLE block", () => {
    for (const vendor_name of ['Google', 'google']) {
      const metric = load(VANILLA, atLevel('metric', { ...google({ entity: 'orders' }), vendor_name })).models[0];
      expect(metric.metrics[0].authoredEntity).toBe('orders');
      expect(metric.metrics[0].customExtensions).toBeUndefined();
    }
  });

  test('a block profile and a block anchor get the checks for an expression with no SQL', () => {
    // A block profile's binding is rejected as a profile file's is.
    for (const expression of [{ sql: '  ' }, { sql: '-- todo' }, expr('')]) {
      const profile = { name: 'prod', entities: [{ name: 'orders', fields: [{ name: 'customer_id', expression }] }] };
      let fileError = '';
      try {
        loadProfileFile(JSON.stringify(profile), 'prod');
      } catch (err: any) {
        fileError = err.message;
      }
      expect(fileError).toContain("write the field's SQL");
      expect(() => load(VANILLA, atLevel('model', google({ profiles: [profile] })))).toThrow(
        `model 'm': ${fileError}`);
    }
    // A metric anchored in its block still needs SQL.
    expect(() => load(VANILLA, fullModel('metric', {
      expression: expr(' '), nonportable_extensions: [google({ entity: 'orders' })],
    }))).toThrow("metric 'order_count': the BIGQUERY entry of 'nonportable_dialects' is blank; write the metric's SQL");
  });

  test('profiles from the block get the checks profile files get', () => {
    const join = { name: 'orders_to_customers', from_columns: ['customer_id'], to_columns: ['id'] };
    const prod = {
      name: 'prod',
      relationships: [join],
      entities: [
        { name: 'orders', source: bqTable('orders', 'prod'), primary_key: ['id'],
          fields: [fieldEntry('id'), fieldEntry('customer_id')] },
        { name: 'customers', source: bqTable('customers', 'prod'), primary_key: ['id'],
          fields: [fieldEntry('id')] },
      ],
    };
    const dev = { name: 'dev', relationships: [{ ...join, to_columns: undefined }] };
    const vanilla = load(VANILLA, atLevel('model', google({ profiles: [prod, dev] }))).models[0];
    const googleModel = load(GOOGLE, fullModel()).models[0];
    const files = [prod, dev].map(p => loadProfileFile(JSON.stringify(p), p.name));
    expect(vanilla.profiles).toEqual(files);
    const checks = (m: any, specs: any[]) =>
      [...specs.map(p => validateProfileCompleteness(m, p)), validateProfileConsistency(m, specs)];
    // The two flavors give the same messages, each in its own word for an entity.
    const inVanillaWords = (checked: unknown) =>
      JSON.parse(JSON.stringify(checked).replaceAll("entity '", "dataset '"));
    expect(checks(vanilla, vanilla.profiles!)).toEqual(inVanillaWords(checks(googleModel, files)));
    expect(validateProfileCompleteness(vanilla, vanilla.profiles![0])).toEqual([]);
    expect(validateProfileCompleteness(vanilla, vanilla.profiles![1])).not.toEqual([]);
  });

  test('googleBlockProfiles reads the profiles without loading the rest of the model', () => {
    const doc = (version: string, model: object) => JSON.stringify({ version, ...model });
    const unloadable = doc(VANILLA, {
      name: 'm', nonportable_extensions: [{ ...google({ profiles: [PROD] }), vendor_name: 'google' }], datasets: [] });
    expect(() => loadModels(unloadable))
      .toThrow("model 'm': 'datasets' is an empty list; it takes at least one entry");
    expect(googleBlockProfiles(unloadable)).toEqual([loadProfileFile(JSON.stringify(PROD), 'prod')]);
    expect(googleBlockProfiles(doc(GOOGLE, fullModel()))).toEqual([]);
    // Text whose version cannot be read may be a vanilla model.
    expect(() => googleBlockProfiles('{not yaml')).toThrow(
      'Semantic model load error: could not parse input: ');
    // A 0.3.0 block whose data is not a mapping is skipped so the load reports it.
    expect(googleBlockProfiles(doc(VANILLA, { name: 'm', nonportable_extensions: [google([])] }))).toEqual([]);
    expect(() => googleBlockProfiles(doc(VANILLA, { name: 'm', nonportable_extensions: [google({ profiles: PROD })] })))
      .toThrow("model 'm': 'profiles' in a GOOGLE nonportable_extensions block must be a list.");
  });

  test('googleBlockProfiles skips a block the load rejects for its shape', () => {
    const beside = (block: object) => JSON.stringify({
      version: VANILLA,
      ...fullModel('model', { nonportable_extensions: [google({ profiles: [PROD] }), block] }),
    });
    for (const block of [
      { vendor_name: 'GOOGLE', data: 123 },
      { ...google({}), note: 'x' },
      { vendor_name: 'GOOGLE', data: '{"entity": "orders"}' },
      { vendor_name: 'ACME', data: 123 },
    ]) {
      expect(() => loadModels(beside(block))).toThrow('nonportable_extensions');
      expect(googleBlockProfiles(beside(block)).map(p => p.name)).toEqual(['prod']);
    }
  });

  test('googleBlockProfiles reads the profiles in a GOOGLE block whose shape the load rejects', () => {
    const doc = (exts: unknown) => JSON.stringify({
      version: VANILLA,
      ...fullModel('model', { nonportable_extensions: exts }),
    });
    for (const exts of [
      [{ ...google({ profiles: [PROD] }), note: 'x' }],
      google({ profiles: [PROD] }),
    ]) {
      expect(() => loadModels(doc(exts))).toThrow('nonportable_extensions');
      expect(googleBlockProfiles(doc(exts)).map(p => p.name)).toEqual(['prod']);
    }
  });

  // As a profile file is found beside a model file the load rejects, a key
  // other than `profiles` that the load rejects does not hide the profiles.
  test('googleBlockProfiles reads only the profiles of a GOOGLE block whose shape the load accepts', () => {
    const doc = (exts: object[]) => JSON.stringify({
      version: VANILLA,
      ...fullModel('model', { nonportable_extensions: exts }),
    });
    for (const exts of [
      [google({ profiles: [PROD], deployments: [{ name: 'main' }] })],
      [google({ profiles: [PROD] }), google({ deployments: [{ name: 'main' }] })],
      [google({ profiles: [PROD], bogus: 1 })],
      [google({ profiles: [PROD], deploymentTargets: [G], deployments: [] })],
    ]) {
      expect(() => loadModels(doc(exts))).toThrow("model 'm'");
      expect(googleBlockProfiles(doc(exts)).map(p => p.name)).toEqual(['prod']);
    }
  });

  test('googleBlockProfiles reads past a YAML error elsewhere in the text', () => {
    const text = (extra: string) => `version: "${VANILLA}"
name: m
${extra}nonportable_extensions:
  - vendor_name: GOOGLE
    data: ${JSON.stringify({ profiles: [PROD] })}
`;
    for (const [extra, problem] of [
      ['description: a\ndescription: b\n', 'Map keys must be unique'],
      ['description: *nope\n', 'Unresolved alias'],
    ]) {
      expect(() => loadModels(text(extra))).toThrow(problem);
      expect(googleBlockProfiles(text(extra)).map(p => p.name)).toEqual(['prod']);
    }
  });

  test('googleBlockProfiles reads the profiles the load reads for a 0.3.0.dev0 root model', () => {
    const text = JSON.stringify({
      version: VANILLA,
      name: 'm',
      datasets: [{
        name: 'orders',
        source: bqTable('orders'),
        primary_key: ['id'],
        fields: [{ name: 'id', expression: { sql: 'id' } }],
      }],
      nonportable_extensions: [{ vendor_name: 'GOOGLE', data: { profiles: [PROD] } }],
    });
    const { profiles } = loadModels(text).models[0];
    expect(profiles).toHaveLength(1);
    expect(googleBlockProfiles(text)).toEqual(profiles!);
  });

  // With the 0.3 flag on, the load refuses a 0.2.0.dev0 document, so its
  // blocks are not read, and text whose reading past a YAML error would be
  // ambiguous does not throw.
  test('googleBlockProfiles reads no GOOGLE block of a 0.2.0.dev0 file with the 0.3 flag on, also in text with a YAML error', () => {
    const text = `version: "${VANILLA_02}"
semantic_model:
  - name: m
    custom_extensions:
      - vendor_name: GOOGLE
        data: '${JSON.stringify({ profiles: [PROD] })}'
`;
    for (const t of [text, `${text}semantic_model: []\n`]) {
      expect(googleBlockProfiles(t)).toEqual([]);
    }
  });

  test('googleBlockProfiles reports the YAML error for a model that sets nonportable_extensions twice', () => {
    const text = (first: object, second: object) => `version: "${VANILLA}"
name: m
nonportable_extensions: ${JSON.stringify([first])}
nonportable_extensions: ${JSON.stringify([second])}
`;
    const block = google({ profiles: [PROD] });
    for (const [first, second] of [[block, ACME], [ACME, block]]) {
      expect(() => loadModels(text(first, second))).toThrow('Map keys must be unique');
      expect(() => googleBlockProfiles(text(first, second))).toThrow(
        'Semantic model load error: could not parse input: Map keys must be unique');
    }
  });

  test('googleBlockProfiles reads only the profiles of each block in text with a YAML error', () => {
    const text = `version: "${VANILLA}"
name: m
description: a
description: b
nonportable_extensions:
  - vendor_name: GOOGLE
    data: ${JSON.stringify({ profiles: [PROD], bogus: 1 })}
`;
    expect(() => loadModels(text)).toThrow('Map keys must be unique');
    expect(googleBlockProfiles(text).map(p => p.name)).toEqual(['prod']);
  });

  test('googleBlockProfiles reports the YAML error when it cuts the GOOGLE block short', () => {
    const text = `version: "${VANILLA}"
name: m
nonportable_extensions:
  - vendor_name: GOOGLE
    data: {"profiles": [
datasets: [
`;
    expect(() => loadModels(text)).toThrow('could not parse input');
    expect(() => googleBlockProfiles(text)).toThrow(
      'Semantic model load error: could not parse input: ');
  });

  describe('googleBlockProfiles in text that is not valid YAML', () => {
    const data = (v: object) => JSON.stringify(v);
    const blockYaml = (d: string) => `  - vendor_name: GOOGLE\n    data: ${d}\n`;
    const PROD_BLOCK = blockYaml(data({ profiles: [PROD] }));
    const vanilla = (exts: string, extra = '') =>
      `version: "${VANILLA}"\nname: m\n${extra}nonportable_extensions:\n${exts}`;
    const names = (text: string) => googleBlockProfiles(text).map(p => p.name);
    // A key set twice on the path to the blocks leaves the reading ambiguous.
    const ambiguous: [string, string, string][] = [
      ['a document written twice', vanilla(PROD_BLOCK).repeat(2), 'Map keys must be unique'],
      ['a repeated nonportable_extensions section',
        vanilla(`${PROD_BLOCK}nonportable_extensions:\n${PROD_BLOCK}`), 'Map keys must be unique'],
      ['a block that sets data twice, the profiles in the first',
        vanilla(`${PROD_BLOCK}    data: {}\n`), 'Map keys must be unique'],
    ];
    for (const [what, text, problem] of ambiguous) {
      test(`reports the YAML error past ${what}`, () => {
        expect(() => loadModels(text)).toThrow(problem);
        expect(() => googleBlockProfiles(text)).toThrow(
          `Semantic model load error: could not parse input: ${problem}`);
      });
    }

    // A YAML error away from the blocks leaves them one reading.
    const cases: [string, string, string][] = [
      ['an alias whose anchor is not set, beside a key the block may not set',
        vanilla(blockYaml(data({ profiles: [PROD], bogus: 1 })), 'description: *nope\n'),
        'Unresolved alias'],
      ['a key set twice, beside a key the block may not set',
        vanilla(blockYaml(data({ profiles: [PROD], bogus: 1 })), 'description: a\ndescription: b\n'),
        'Map keys must be unique'],
    ];
    for (const [what, text, problem] of cases) {
      test(`finds the profile past ${what}`, () => {
        expect(() => loadModels(text)).toThrow(problem);
        expect(names(text)).toEqual(['prod']);
      });
    }

    // Each text sets `description` twice, so it is not valid YAML. An alias or
    // a merge key on the path to the blocks leaves the reading ambiguous.
    const aliasedKeys: [string, string][] = [
      ['a data key written as an alias', `version: "${VANILLA}"
name: m
label: &k data
description: a
description: b
nonportable_extensions:
  - vendor_name: GOOGLE
    *k : ${data({ profiles: [PROD] })}
`],
      ['a nonportable_extensions key written as an alias', `version: "${VANILLA}"
name: m
label: &k nonportable_extensions
description: a
description: b
*k :
${PROD_BLOCK}`],
      ['a block that takes its data from a merge key', `%YAML 1.1
---
base: &base
  vendor_name: GOOGLE
  data: ${data({ profiles: [PROD] })}
version: "${VANILLA}"
name: m
description: a
description: b
nonportable_extensions:
  - <<: *base
`],
    ];
    for (const [what, text] of aliasedKeys) {
      test(`reports the YAML error past ${what}`, () => {
        expect(() => loadModels(text)).toThrow('could not parse input');
        expect(() => googleBlockProfiles(text)).toThrow(
          'Semantic model load error: could not parse input: Map keys must be unique');
      });
    }

    // Past a YAML error, merge keys on the path give the YAML error too,
    // whether or not the block's own `data` would win over the merged one.
    test('reports the YAML error for YAML 1.1 merge keys past a YAML error', () => {
      const merged = (body: string) => `%YAML 1.1
---
base: &base
  nonportable_extensions:
    - vendor_name: GOOGLE
      data: ${data({ profiles: [PROD] })}
data: &data
  data: ${data({ profiles: [PROD] })}
version: "${VANILLA}"
name: m
description: a
description: b
${body}`;
      for (const body of [
        '<<: *base\n',
        `nonportable_extensions:\n  - vendor_name: GOOGLE\n    <<: *data\n    data: {}\n`,
      ]) {
        expect(() => googleBlockProfiles(merged(body))).toThrow(
          'Semantic model load error: could not parse input: Map keys must be unique');
      }
    });

    // A block the load would reject, such as two that both set `profiles`, is
    // reported as the YAML error.
    test('reports the YAML error for blocks a load rejects', () => {
      const named = (name: string) => blockYaml(data({ profiles: [{ ...PROD, name }] }));
      for (const blocks of [named('Prod') + named('prod'), named('default')]) {
        const text = vanilla(blocks, 'description: a\ndescription: b\n');
        expect(() => loadModels(text)).toThrow('Map keys must be unique');
        expect(() => googleBlockProfiles(text)).toThrow(
          'Semantic model load error: could not parse input: Map keys must be unique');
      }
    });

    // The YAML error may have cut the block short or moved a line in it.
    test('reports the YAML error when the error falls inside nonportable_extensions', () => {
      const profile = (indent: string, name: string) =>
        `${indent}- name: ${name}\n${indent}  entities: [{name: orders, source: "${bqTable('orders', name)}"}]\n`;
      const block = (indent: string) => '  - vendor_name: GOOGLE\n    data:\n      profiles:\n' +
        profile('        ', 'prod') + profile(indent, 'dev');
      expect(names(vanilla(block('        ')))).toEqual(['prod', 'dev']);
      expect(() => loadModels(vanilla(block('       ')))).toThrow('could not parse input');
      expect(() => googleBlockProfiles(vanilla(block('       ')))).toThrow(
        'Semantic model load error: could not parse input: ');
    });

    // The yaml library expands at most 100 aliases.
    // A Google-flavor model gives no profiles, so its profile files stay listed.
    test('reports the YAML error for a vanilla model with more aliases than a load expands', () => {
      for (const version of [VANILLA, GOOGLE]) {
        const text = `version: "${version}"\nx: &a 1\nys:\n${'  - *a\n'.repeat(101)}` +
          `name: m\nnonportable_extensions:\n${PROD_BLOCK}`;
        expect(() => loadModels(text)).toThrow('could not parse input: Excessive alias count');
        if (version === VANILLA) {
          expect(() => googleBlockProfiles(text)).toThrow(
            'Semantic model load error: could not parse input: Excessive alias count');
        } else {
          expect(googleBlockProfiles(text)).toEqual([]);
        }
      }
    });

    // A YAML error other than a key set twice can move nonportable_extensions out
    // of the model, or cut it short where it ends.
    test('reports the YAML error when an error may move or cut the blocks', () => {
      const head = `version: "${VANILLA}"\nname: m\n`;
      const exts = `nonportable_extensions:\n${PROD_BLOCK}`;
      const acme = 'nonportable_extensions:\n  - vendor_name: ACME\n    data: {a: 1}\n';
      for (const [broken, fixed] of [
        [head + ' description: x\n' + exts, head + 'description: x\n' + exts],
        [head + 'label: y\n description: x\n' + exts, head + 'label: y\ndescription: x\n' + exts],
        [head + '\tdescription: x\n' + exts, head + 'description: x\n' + exts],
        [head + 'description: x\noops\n' + exts, head + 'description: x\n' + exts],
        [head + 'description: |\nbad\n' + exts, head + 'description: |\n  bad\n' + exts],
        [head + exts.replace('nonportable_extensions:\n', 'nonportable_extensions:'), head + exts],
        [head + 'nonportable_extensions:\n  - vendor_name: ACME\n\t    data: {a: 1}\n' + PROD_BLOCK,
          head + 'nonportable_extensions:\n  - vendor_name: ACME\n    data: {a: 1}\n' + PROD_BLOCK],
        [head + acme.replace('    data', '  \t  data') + PROD_BLOCK, head + acme + PROD_BLOCK],
        [head + acme + "'" + PROD_BLOCK, head + acme + PROD_BLOCK],
        [head + acme.replace('  - vendor_name: ACME', ' - vendor_name: ACME') + PROD_BLOCK, head + acme + PROD_BLOCK],
        [head + exts + 'description: [x\n', head + exts + 'description: x\n'],
      ]) {
        expect(names(fixed)).toEqual(['prod']);
        expect(() => loadModels(broken)).toThrow('could not parse input');
        expect(() => googleBlockProfiles(broken)).toThrow(
          'Semantic model load error: could not parse input: ');
      }
    });

    // A key set twice, or an alias whose anchor is not set, cannot cut the
    // blocks short, so it does not hide them wherever it is.
    test('finds the profile past a key set twice or an unset alias after the blocks', () => {
      const text = (extra: string) =>
        `version: "${VANILLA}"\nname: m\nnonportable_extensions:\n${PROD_BLOCK}${extra}`;
      for (const extra of ['description: a\ndescription: b\n', 'description: *nope\n']) {
        expect(() => loadModels(text(extra))).toThrow('could not parse input');
        expect(names(text(extra))).toEqual(['prod']);
      }
    });

    // A version set twice or written as an alias cannot be read past the
    // error, whichever version it names.
    test('reports the YAML error for a document with more aliases than a load expands whose version cannot be read', () => {
      const aliases = `x: &a 1\nys:\n${'  - *a\n'.repeat(101)}`;
      const rest = `name: m\nnonportable_extensions:\n${PROD_BLOCK}`;
      for (const head of [
        `version: "${GOOGLE}"\nversion: "${VANILLA}"\n`,
        `version: "${VANILLA}"\nversion: "${GOOGLE}"\n`,
        `v: &v "${VANILLA}"\nversion: *v\n`,
        `v: &v "${GOOGLE}"\nversion: *v\n`,
      ]) {
        expect(() => googleBlockProfiles(head + aliases + rest)).toThrow(
          'Semantic model load error: could not parse input: ');
      }
    });

    // Only a key set twice leaves the text's structure as written. Any other
    // YAML error can move the blocks, cut them short or change the version.
    test('reports the YAML error past any YAML error other than a key set twice', () => {
      const head = `version: "${VANILLA}"\nname: m\n`;
      const exts = `nonportable_extensions:\n${PROD_BLOCK}`;
      const dataset = 'datasets:\n  - name: d1\n';
      for (const [broken, fixed, profiles] of [
        // A syntax error ahead of the blocks.
        [head + 'description: [x\n' + exts, head + 'description: [x]\n' + exts, ['prod']],
        // A bad indent ahead of the blocks that moves a dataset's block.
        [head + dataset + '   nonportable_extensions:\n' + PROD_BLOCK.replace(/^ {2}/gm, '     '),
          head + dataset + '    nonportable_extensions:\n' + PROD_BLOCK.replace(/^ {2}/gm, '      '), []],
        // A tab ahead of the first block, so a GOOGLE block may be the data of
        // a third-party block or a block of its own.
        [head + 'nonportable_extensions:\n  \t-\n    vendor_name: ACME\n    data:\n' +
            PROD_BLOCK.replace(/^ {2}/gm, '      '),
          head + 'nonportable_extensions:\n  -\n    vendor_name: ACME\n    data:\n' +
            PROD_BLOCK.replace(/^ {2}/gm, '      '), []],
        // A bad indent inside datasets ahead of nonportable_extensions.
        [head + dataset + `    source: ${bqTable('t')}\n   primary_key: [id]\n` + exts,
          head + dataset + `    source: ${bqTable('t')}\n    primary_key: [id]\n` + exts, ['prod']],
        // A second document.
        [head + exts + '---\nx: 1\n', head + exts, ['prod']],
      ] as [string, string, string[]][]) {
        expect(names(fixed)).toEqual(profiles);
        expect(() => loadModels(broken)).toThrow('could not parse input');
        expect(() => googleBlockProfiles(broken)).toThrow(
          'Semantic model load error: could not parse input: ');
      }
    });

    // A YAML error other than a key set twice can change the version the text
    // seems to set, wherever it falls, so the document may be vanilla whatever
    // the version reads as.
    test('reports the YAML error when an error may change the version', () => {
      const rest = `name: m\nnonportable_extensions:\n${PROD_BLOCK}`;
      const described = (quote: string) =>
        `name: m\ndescription: ${quote}\nnonportable_extensions:\n${PROD_BLOCK}`;
      const cases = [
        // A quote closed too early on the version leaves the rest of it, or a
        // second version, on the next line, as a key or inside a quote that a
        // later key leaves open.
        [`version: "0.3.0"\n.dev0": "\n${rest}`, `version: "${VANILLA}"\nlabel: ""\n${rest}`],
        [`version: "0.3.0"\nlabel: "\n  .dev0"\nx: "\n${rest}`,
          `version: "${VANILLA}"\nlabel: ""\nx: ""\n${rest}`],
        [`version: "${GOOGLE}"\nlabel: "\n  ${VANILLA}"\nx: "\n${rest}`,
          `version: "${VANILLA}"\nlabel: ""\nx: ""\n${rest}`],
        // A quote left open on the version and closed after a `#` or by the
        // other quote, or a comment that runs past a lone carriage return.
        [`version: "${VANILLA}#"\n${described('"')}`, `version: "${VANILLA}" # "\n${described('""')}`],
        [`version: '${VANILLA}#'\n${described("'")}`, `version: '${VANILLA}' # '\n${described("''")}`],
        [`version: "${VANILLA}'"\n${described("'")}`, `version: '${VANILLA}'\n${described("''")}`],
        [`version: "0.3.0" #\r.dev0"\n${described('"')}`, `version: "${VANILLA}"\n${described('""')}`],
      ];
      for (const [broken, fixed] of cases) {
        expect(names(fixed)).toEqual(['prod']);
        expect(() => loadModels(broken)).toThrow('could not parse input');
        expect(() => googleBlockProfiles(broken)).toThrow(
          'Semantic model load error: could not parse input: ');
      }
      expect(() => googleBlockProfiles(cases[0][0])).toThrow(new Error(
        'Semantic model load error: could not parse input: Missing closing "quote at line 2, ' +
        'column 9:\n\n.dev0": "\n        ^\n'));
    });

    // A key written with no value sets it to null, as in text that parses.
    test('reads past a key set twice beside a key written with no value', () => {
      const dup = 'description: a\ndescription: b\n';
      expect(names(vanilla(
        `  - { vendor_name: GOOGLE, data: ${data({ profiles: [PROD] })}, note }\n`, dup)))
        .toEqual(['prod']);
      const noExts = `{ version: "${VANILLA}", name: m, description: a, description: b, nonportable_extensions }\n`;
      expect(() => loadModels(noExts)).toThrow('Map keys must be unique');
      expect(names(noExts)).toEqual([]);
    });

    // The checks on the path apply to mappings. A block that is not a mapping
    // cannot become a GOOGLE block when a key set twice is fixed. A root key
    // that is not a string leaves the version unread, in either flavor.
    test('reads past a block that is not a mapping, and not past a root key that is not a string', () => {
      const dup = 'description: a\ndescription: b\n';
      expect(names(vanilla(`  - just text\n${PROD_BLOCK}`, dup))).toEqual(['prod']);
      for (const version of [VANILLA, GOOGLE]) {
        const text = `version: "${version}"\n2024: launch\nname: m\n${dup}nonportable_extensions:\n${PROD_BLOCK}`;
        expect(() => googleBlockProfiles(text)).toThrow(
          'Semantic model load error: could not parse input: Map keys must be unique');
      }
    });

    // An alias in a GOOGLE block may name an anchor set on a key set twice,
    // and its value then depends on which key the fix keeps.
    test('reports the YAML error when a GOOGLE block holds an alias', () => {
      const DEV = { ...PROD, name: 'dev' };
      const anchors = `p: &p ${JSON.stringify([PROD])}\np: &p ${JSON.stringify([DEV])}\n` +
        `n: &n prod\nn: &n dev\nb: &b {profiles: ${JSON.stringify([PROD])}}\n` +
        `b: &b {profiles: ${JSON.stringify([DEV])}}\n`;
      const entities = `          entities: [{name: orders, source: ${bqTable('orders', 'prod')}}]\n`;
      for (const [block, yaml11] of [
        ['  - vendor_name: GOOGLE\n    data:\n      profiles: *p\n', false],
        ['  - vendor_name: GOOGLE\n    data:\n      profiles:\n        - name: *n\n' + entities, false],
        ['  - vendor_name: GOOGLE\n    data:\n      <<: *b\n', true],
      ] as [string, boolean][]) {
        const text = `${yaml11 ? '%YAML 1.1\n---\n' : ''}version: "${VANILLA}"\n${anchors}` +
          `name: m\nnonportable_extensions:\n${block}`;
        expect(() => loadModels(text)).toThrow('Map keys must be unique');
        expect(() => googleBlockProfiles(text)).toThrow(
          'Semantic model load error: could not parse input: Map keys must be unique');
      }
      // An alias whose anchor is not set inside a profile reads as null past
      // the error, and the fix gives it a value.
      const unset = vanilla('  - vendor_name: GOOGLE\n    data:\n      profiles:\n        - name: prod\n' +
        '          entities: [{name: orders, source: *nope}]\n');
      expect(() => googleBlockProfiles(unset)).toThrow('could not parse input: Unresolved alias');
    });

    // A version set once is read past a key set twice, so a Google-flavor
    // model gives none. Which of two versions holds is not known, so neither
    // order is read.
    test('reads the version past a key set twice only when it is set once', () => {
      const text = (first: string, last: string) =>
        `version: "${first}"\nversion: "${last}"\nname: m\nnonportable_extensions:\n${PROD_BLOCK}`;
      for (const [first, last] of [[GOOGLE, VANILLA], [VANILLA, GOOGLE]]) {
        expect(() => googleBlockProfiles(text(first, last))).toThrow(
          'Semantic model load error: could not parse input: Map keys must be unique');
      }
      const dup = 'description: a\ndescription: b\n';
      expect(names(`version: "${GOOGLE}"\nname: m\n${dup}nonportable_extensions:\n${PROD_BLOCK}`)).toEqual([]);
    });

    test('reports the YAML error when the profiles are an alias whose anchor is not set', () => {
      const text = vanilla('  - vendor_name: GOOGLE\n    data:\n      profiles: *nope\n');
      expect(() => googleBlockProfiles(text)).toThrow('could not parse input: Unresolved alias');
    });

    // A block whose data the YAML error leaves unset cannot be read.
    test('reports the YAML error when a block has no data', () => {
      for (const [block, problem] of [
        ['  - vendor_name: GOOGLE\n    data: *nope\n', 'Unresolved alias'],
        [`  - vendor_name: GOOGLE\n   data: ${data({ profiles: [PROD] })}\n`, ''],
      ]) {
        expect(() => loadModels(vanilla(block))).toThrow('could not parse input');
        expect(() => googleBlockProfiles(vanilla(block))).toThrow(
          `Semantic model load error: could not parse input: ${problem}`);
      }
    });

    // The lenient parse keeps the last of a repeated key too, so profiles
    // written as YAML that repeat a key cannot be read either.
    test('reports the YAML error when profiles written as YAML set a key twice', () => {
      for (const block of [
        `  - vendor_name: GOOGLE\n    data:\n      profiles: ${JSON.stringify([PROD])}\n      profiles: []\n`,
        '  - vendor_name: GOOGLE\n    data:\n      profiles:\n        - name: prod\n          name: dev\n',
        '  - vendor_name: GOOGLE\n    data:\n      profiles:\n        - name: prod\n          entities:\n' +
          `            - name: orders\n              source: ${bqTable('orders', 'a')}\n              source: ${bqTable('orders', 'b')}\n`,
      ]) {
        expect(() => loadModels(vanilla(block))).toThrow('Map keys must be unique');
        expect(() => googleBlockProfiles(vanilla(block))).toThrow(
          'Semantic model load error: could not parse input: Map keys must be unique');
      }
    });

    // A block whose vendor the YAML error leaves unknown cannot be read.
    test('reports the YAML error when a block\'s vendor_name is unset, not a string, or set twice', () => {
      for (const [block, problem] of [
        [`  - vendor_name: *nope\n    data: ${data({ profiles: [PROD] })}\n`, 'Unresolved alias'],
        [`  - vendor_name: GOOGLE\n     data: ${data({ profiles: [PROD] })}\n`, ''],
        [`  - vendor_name: GOOGLE\n    vendor_name: ACME\n    data: ${data({ profiles: [PROD] })}\n`,
          'Map keys must be unique'],
      ]) {
        expect(() => loadModels(vanilla(block))).toThrow('could not parse input');
        expect(() => googleBlockProfiles(vanilla(block))).toThrow(
          `Semantic model load error: could not parse input: ${problem}`);
      }
    });
  });

  test('googleBlockProfiles reports the load error for an alias inside the value its anchor names', () => {
    const text = `version: "${VANILLA}"
name: m
nonportable_extensions:
  - vendor_name: GOOGLE
    data: &d
      profiles:
        - name: prod
          self: *d
`;
    expect(() => googleBlockProfiles(text)).toThrow(
      "Semantic model load error: could not parse input: Alias '*d' at line 8, column 17 refers to a value that contains it",
    );
  });
});

describe('datatype casing follows the flavor', () => {
  // [input, vanilla result, google result]; null means rejected.
  const cases: [string|undefined, string|undefined|null, string|undefined|null][] = [
    ['Integer', 'Integer', 'Integer'],
    ['integer', null, 'Integer'],
    ['DATETIMETZ', null, 'DateTimeTz'],
    ['datetime', null, 'DateTime'],
    ['datetimetz', null, 'DateTimeTz'],
    ['Opaque', undefined, undefined],
    ['opaque', null, undefined],
    [undefined, undefined, undefined],
    ['VARCHAR', null, null],
  ];
  for (const [input, vanilla, google] of cases) {
    for (const [v, want] of [[VANILLA, vanilla], [GOOGLE, google]] as const) {
      test(`${v}: ${input ?? '(omitted)'} -> ${want === null ? 'rejected' : want}`, () => {
        const patch = input === undefined ? {} : { datatype: input };
        const run = () => load(v, fullModel('field', patch));
        if (want === null) {
          expect(run).toThrow(new RegExp(`datatype '${input}' is not valid in a '${v}' document`));
        } else {
          expect(irAt(run().models[0], 'field').type).toBe(want);
        }
      });
    }
  }
  test('a metric datatype is normalized too', () => {
    const m = load(GOOGLE, fullModel('metric', { datatype: 'integer' })).models[0];
    expect(m.metrics[0].type).toBe('Integer');
    expect(() => load(VANILLA, fullModel('metric', { datatype: 'integer' })))
      .toThrow(/datatype 'integer' is not valid/);
  });
});

describe('what a vanilla document must bind', () => {
  const opts = { bindingOptional: true };
  const unbound: [string, (m: any) => void, RegExp][] = [
    ['a dataset with no source', m => { delete m.datasets[0].source; },
      /dataset 'orders': a 0\.3\.0\.dev0 document requires 'source'\. Only 0\.3\.0\.dev0\/google lets a dataset leave it to a profile\./],
    ['a field with no expression', m => { delete m.datasets[0].fields[1].expression; },
      /field 'orders\.customer_id': a 0\.3\.0\.dev0 document requires 'expression'\. Only 0\.3\.0\.dev0\/google lets a field leave it to a profile\./],
    ['a relationship with no columns',
      m => { delete m.relationships[0].from_columns; delete m.relationships[0].to_columns; },
      /relationship 'orders_to_customers': a 0\.3\.0\.dev0 document requires 'from_columns'\. Only 0\.3\.0\.dev0\/google lets a relationship leave it to a profile\./],
  ];
  for (const [name, unbind, message] of unbound) {
    test(`${name} is rejected in vanilla, with or without bindingOptional`, () => {
      const m = fullModel(); unbind(m);
      expect(() => load(VANILLA, m)).toThrow(message);
      expect(() => load(VANILLA, m, opts)).toThrow(message);
    });
    test(`${name} is still rejected when the document carries a GOOGLE block`, () => {
      const m = fullModel('model', { nonportable_extensions: [{ vendor_name: 'GOOGLE', data: {} }] });
      unbind(m);
      expect(() => load(VANILLA, m, opts)).toThrow(message);
    });
    test(`${name} loads in the Google flavor`, () => {
      const m = fullModel(); unbind(m);
      expect(load(GOOGLE, m, opts).models).toHaveLength(1);
    });
  }
  test('a half-bound relationship is caught by the schema', () => {
    const m = fullModel(); delete m.relationships[0].to_columns;
    expect(() => load(VANILLA, m, opts)).toThrow(/from_columns and to_columns/);
  });
});

describe('closed objects: nonportable_extensions and dimension', () => {
  // The message names the object, as its flavor calls it, and the key. Both
  // 0.3.0 flavors write an expression only as a mapping, and vanilla lists
  // leave out the keys only the Google flavor takes.
  const takes = (keys: string[]) =>
    `it takes ${keys.slice(0, -1).map(k => `'${k}'`).join(', ')} and '${keys.at(-1)}'`;
  const fieldKeys = takes(['name', 'expression', 'datatype', 'description', 'label',
    'display_name', 'dimension', 'ai_context', 'extended_metadata', 'nonportable_extensions']);
  for (const [v, entity, google] of [
    [VANILLA, 'dataset', false], [GOOGLE, 'entity', true]] as const) {
    const only = (...keys: string[]) => (google ? keys : []);
    test(`${v}: an unknown or empty key names its object and the key`, () => {
      for (const [level, patch, message] of [
        ['relationship', { through: 'OrderItem' }, "relationship 'orders_to_customers': unknown key 'through'; " +
          takes(['name', 'from', 'to', 'from_columns', 'to_columns', 'cardinality', ...only('description'), 'ai_context', 'nonportable_extensions'])],
        ['dataset', { colour: 'red' }, `${entity} 'orders': unknown key 'colour'; ` + takes(['name', 'source', 'primary_key',
          'unique_keys', 'description', 'ai_context', 'fields', 'metrics', 'nonportable_extensions', ...only('extends', 'abstract')])],
        ['metric', { colour: 'red' }, "metric 'order_count': unknown key 'colour'; " + takes(['name', 'expression',
          'datatype', 'description', 'display_name', 'ai_context', 'extended_metadata', 'nonportable_extensions', ...only('entity')])],
        ['dataset', { nonportable_extensions: null }, `${entity} 'orders': 'nonportable_extensions' is empty; it takes a list`],
        ['field', { colour: 'red', size: 3 }, `field 'orders.customer_id': unknown keys 'colour' and 'size'; ${fieldKeys}`],
        ['field', { '2)': null }, `field 'orders.customer_id': unknown key '2)'; ${fieldKeys}. A comma ends an ` +
          'entry of a flow mapping, so if the comma belongs to the text, quote the text.'],
        ['dataset', { name: undefined }, `${entity} number 1: 'name' is missing; it takes a string`],
        ['field', { name: undefined }, `field number 2 of ${entity} 'orders': 'name' is missing; it takes a string`],
        ['dataset', { primary_key: { id: 1 } }, `${entity} 'orders': 'primary_key' is a mapping; it takes a list`],
        ['dataset', { primary_key: 'id\nname' }, `${entity} 'orders': 'primary_key' is a string; it takes a list`],
        ['metric', { expression: 5 }, "metric 'order_count': 'expression' is 5; it takes a mapping"],
        ['field', { dimension: { is_time: 'yes' } }, "field 'orders.customer_id': 'is_time' of 'dimension' is 'yes'; it takes true or false"],
        ['relationship', { from_columns: '' }, "relationship 'orders_to_customers': 'from_columns' is ''; it takes a list"],
        ['relationship', { to_columns: undefined }, `relationship 'orders_to_customers': ${HALF_BOUND_JOIN_PROBLEM}`],
      ] as const) {
        expect(() => load(v, fullModel(level, patch))).toThrow(new Error(`Semantic model load error: ${message}`));
      }
    });
  }
  test("Google: the message names an 'entities' list, a constraint, an action and its parameter", () => {
    expect(() => load(GOOGLE, { name: 'm', entities: [] })).toThrow(
      "model 'm': 'entities' is an empty list; it takes at least one entry");
    expect(() => load(GOOGLE, { name: 'm', datasets: [] })).toThrow(
      "model 'm': 'datasets' is an empty list; it takes at least one entry");
    expect(() => load(GOOGLE, { name: 'm', entites: [] })).toThrow(new Error(
      "Semantic model load error: model 'm': 'entities' is missing; it takes a list\n" +
      "the document: unknown key 'entites'; it takes 'version', 'name', 'description', 'ai_context', 'entities', " +
      "'relationships', 'metrics', 'nonportable_extensions', 'deployments', 'actions' and 'constraints'"));
    expect(() => load(GOOGLE, { ...fullModel(), constraints: [{ name: 'c', severity: 'HIGH', colour: 'red' }],
      actions: [{ name: 'close', executor: { mcp: { server: 's', tool: 't', extra: 1 } },
        parameters: [{ name: 'reason', colour: 'red' }] }] })).toThrow(
      "action 'close': unknown key 'extra' in 'mcp' of 'executor'; it takes 'server' and 'tool'\n" +
      "parameter 'reason' of action 'close': unknown key 'colour'; it takes 'name', 'type', 'datatype', " +
      "'concept', 'field', 'description', 'label', 'ai_context', 'required' and 'default'\n" +
      "constraint 'c': 'severity' is 'HIGH'; it takes 'critical', 'high', 'medium' or 'low'\n" +
      "constraint 'c': unknown key 'colour'; it takes 'name', 'judgment', 'description', 'on_violation', 'severity' " +
      "and 'ai_context'");
  });
  for (const v of FLAVORS) {
    test(`${v}: an unknown key inside a nonportable_extensions entry is rejected`, () => {
      expect(() => load(v, fullModel('dataset', {
        nonportable_extensions: [{ vendor_name: 'ACME', data: {}, vendor: 'ACME' }],
      }))).toThrow("unknown key 'vendor' in entry 1 of 'nonportable_extensions'");
    });
    test(`${v}: an unknown key inside dimension is rejected`, () => {
      expect(() => load(v, fullModel('field', {
        dimension: { is_time: true, is_tme: true },
      }))).toThrow("unknown key 'is_tme' in 'dimension'");
    });
  }
});


describe('a custom ai_context member named __proto__', () => {
  const withCustom = (custom: string, version = GOOGLE) => {
    const body = version === GOOGLE ?
      `ai_context:\n  custom:\n${custom.replace(/^/gm, '    ')}\n` :
      `ai_context:\n${custom.replace(/^/gm, '  ')}\n`;
    const listKey = version === GOOGLE ? 'entities' : 'datasets';
    return `version: "${version}"
name: m
${body}${listKey}:
  - name: d
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/t
    primary_key: [id]
    fields:
      - name: id
        expression:
          nonportable_dialects:
            - { dialect: ANSI_SQL, expression: id }
`;
  };

  // Nothing is dropped silently. Schema validation drops a `__proto__` key, so
  // the loader rejects it first.
  test('a member named __proto__ is rejected in both flavors', () => {
    for (const v of FLAVORS) {
      expect(() => loadModels(withCustom('__proto__: {x: 1}\nkeep: 1', v)))
          .toThrow("model 'm': custom ai_context member '__proto__' is not " +
                   "supported; rename it.");
    }
  });

  // A member's value is opaque, so a `__proto__` key inside it is kept, and so
  // is a nested key named `ai_context`.
  test('a __proto__ key inside a member value is kept', () => {
    const vanilla = loadModels(withCustom('custom: {__proto__: 1, y: 2}', VANILLA))
                        .models[0].aiContext?.additionalProperties as any;
    expect(Object.keys(vanilla.custom)).toEqual(['__proto__', 'y']);
    const google =
        loadModels(withCustom('notes: {ai_context: {__proto__: 1}}', GOOGLE))
            .models[0].aiContext?.additionalProperties as any;
    expect(Object.keys(google.notes.ai_context)).toEqual(['__proto__']);
  });

  // The error names the object, as the loader's other errors do.
  test('the error names the dataset, relationship or metric too', () => {
    const doc = (patch: object) => ({
      version: GOOGLE,
      name: 'm',
      entities: [
        {name: 'orders', source: bqTable('o'), primary_key: ['id'],
         fields: [fieldEntry('id'), fieldEntry('cid')]},
        {name: 'customers', source: bqTable('c'), primary_key: ['id'],
         fields: [fieldEntry('id')]},
      ],
      relationships: [{name: 'placed_by', from: 'orders', to: 'customers',
                       from_columns: ['cid'], to_columns: ['id']}],
      metrics: [{name: 'n', expression: expr('COUNT(orders.id)')}],
      ...patch,
    });
    const proto = () => {
      const custom: Record<string, unknown> = {};
      Object.defineProperty(custom, '__proto__', {value: 1, enumerable: true});
      return {custom};
    };
    const base = doc({});
    (base.entities[0] as any).ai_context = proto();
    expect(() => fromDocument(base)).toThrow("entity 'orders': custom ai_context member '__proto__'");
    const rel = doc({});
    (rel.relationships[0] as any).ai_context = proto();
    expect(() => fromDocument(rel)).toThrow("relationship 'placed_by': custom ai_context member '__proto__'");
    const met = doc({});
    (met.metrics[0] as any).ai_context = proto();
    expect(() => fromDocument(met)).toThrow("metric 'n': custom ai_context member '__proto__'");
  });

  // The version is checked first, so a document with none is told that.
  test('a missing version is reported before a __proto__ member', () => {
    const text = withCustom('__proto__: 1', VANILLA).replace(/^version: .*\n/, '');
    expect(() => loadModels(text)).toThrow("missing 'version'");
  });

  test('the error names the field whose member is __proto__', () => {
    const text = `version: "${GOOGLE}"
name: m
entities:
  - name: d
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/t
    primary_key: [id]
    fields:
      - name: id
        expression: { sql: id }
        ai_context:
          custom:
            __proto__: 1
`;
    expect(() => loadModels(text))
        .toThrow("field 'd.id': custom ai_context member '__proto__' is not supported");
  });

  test('in the Google flavor a sibling __proto__ is an unrecognized key', () => {
    const text = `version: "${GOOGLE}"
name: m
ai_context:
  __proto__: 1
entities:
  - name: d
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/t
    primary_key: [id]
    fields:
      - { name: id, expression: { sql: id } }
`;
    expect(() => loadModels(text))
        .toThrow("model 'm': ai_context has an unrecognized key '__proto__'.");
  });
});


// ---------------------------------------------------------------------------
// Per-engine expression lists, strict entity sources, deployments, and inline
// profiles (b/567743508).
// ---------------------------------------------------------------------------

describe('per-engine expression lists', () => {
  test('a three-engine list survives loading with all three entries in the order written', () => {
    for (const v of FLAVORS) {
      const { models } = load(v, {
        name: 'm',
        datasets: [{
          name: 'orders', source: bqTable('orders'), primary_key: ['id'],
          fields: [
            fieldEntry('id'),
            {
              name: 'net',
              expression: {
                nonportable_dialects: [
                  { dialect: 'ANSI_SQL', expression: 'gross - tax' },
                  { dialect: 'BIGQUERY', expression: 'SAFE_SUBTRACT(gross, tax)' },
                  { dialect: 'SPANNER', expression: 'gross - COALESCE(tax, 0)' },
                ],
              },
            },
          ],
        }],
        metrics: [{
          name: 'rev',
          expression: {
            nonportable_dialects: [
              { dialect: 'SNOWFLAKE', expression: 'SUM(orders.net)' },
              { dialect: 'BIGQUERY', expression: 'SUM(orders.net)' },
              { dialect: 'POSTGRES', expression: 'SUM(orders.net)::numeric' },
            ],
          },
        }],
      });
      const field = models[0].entities[0].fields[1];
      expect(field.stringForm).toBe(false);
      expect(field.dialects).toEqual([
        { dialect: 'ANSI_SQL', expression: 'gross - tax' },
        { dialect: 'BIGQUERY', expression: 'SAFE_SUBTRACT(gross, tax)' },
        { dialect: 'SPANNER', expression: 'gross - COALESCE(tax, 0)' },
      ]);
      expect(field.expression).toBe('SAFE_SUBTRACT(gross, tax)');

      const metric = models[0].metrics[0];
      expect(metric.stringForm).toBe(false);
      expect(metric.dialects).toEqual([
        { dialect: 'SNOWFLAKE', expression: 'SUM(orders.net)' },
        { dialect: 'BIGQUERY', expression: 'SUM(orders.net)' },
        { dialect: 'POSTGRES', expression: 'SUM(orders.net)::numeric' },
      ]);
      expect(metric.expression).toBe('SUM(orders.net)');
    }
  });

  test('the same dialect twice in one list is rejected', () => {
    for (const v of FLAVORS) {
      expect(() => load(v, {
        name: 'm',
        datasets: [{
          name: 'orders', source: bqTable('orders'), primary_key: ['id'],
          fields: [{
            name: 'id',
            expression: {
              nonportable_dialects: [
                { dialect: 'BIGQUERY', expression: 'id' },
                { dialect: 'BIGQUERY', expression: 'o_id' },
              ],
            },
          }],
        }],
      })).toThrow("Duplicate dialect 'BIGQUERY' in expression nonportable_dialects.");
    }
  });

  test('an expression dialect entry with an extra key is rejected', () => {
    for (const v of FLAVORS) {
      expect(() => load(v, {
        name: 'm',
        datasets: [{
          name: 'orders', source: bqTable('orders'), primary_key: ['id'],
          fields: [{
            name: 'id',
            expression: {
              nonportable_dialects: [
                { dialect: 'BIGQUERY', expression: 'id', note: 'extra' },
              ],
            },
          }],
        }],
      })).toThrow(
        "field 'orders.id': unknown key 'note' in entry 1 of 'nonportable_dialects' of 'expression'; it takes " +
        "'dialect' and 'expression'",
      );
    }
  });

  test('lowercase LoadOptions.dialect still picks the uppercase dialect entry', () => {
    const { models } = fromDocument({
      version: VANILLA,
      name: 'm',
      datasets: [{
        name: 'orders', source: bqTable('orders'), primary_key: ['id'],
        fields: [
          fieldEntry('id'),
          {
            name: 'net',
            expression: {
              nonportable_dialects: [
                { dialect: 'ANSI_SQL', expression: 'gross - tax' },
                { dialect: 'BIGQUERY', expression: 'SAFE_SUBTRACT(gross, tax)' },
              ],
            },
          },
        ],
      }],
    }, { dialect: 'bigquery' });
    expect(models[0].entities[0].fields[1].expression).toBe('SAFE_SUBTRACT(gross, tax)');
  });
});


describe('strict entity sources', () => {
  // Loads a Google-flavor model whose one entity, orders, reads `source`.
  const loadSource = (source: string) => load(GOOGLE, {
    name: 'm',
    entities: [{ name: 'orders', source, primary_key: ['id'], fields: [fieldEntry('id')] }],
  });

  test('a source with whitespace at either end is rejected', () => {
    expect(() => loadSource(' bigquery.googleapis.com/projects/p/datasets/d/tables/orders')).toThrow(
      "entity 'orders': source ' bigquery.googleapis.com/projects/p/datasets/d/tables/orders' " +
      'begins or ends with whitespace; remove it.');
  });

  // A string with a `/` is never a bare table name, so a resource name whose
  // host is misspelled or not lowercase is rejected as its URI is.
  test('a resource name with a misspelled host is rejected, as is its URI', () => {
    for (const name of [
      'bigquery.googelapis.com/projects/p/datasets/d/tables/t',
      'BigQuery.googleapis.com/projects/p/datasets/d/tables/t',
    ]) {
      for (const source of [name, `//${name}`]) {
        expect(() => loadSource(source))
            .toThrow(/is not a valid table reference/);
      }
    }
  });

  // Each store's table, written as its GCP resource name. A BigQuery or
  // BigLake table reads as its dotted name; any other keeps its resource URI
  // inside the IR.
  const BQ = 'bigquery.googleapis.com/projects/acme/datasets/raw/tables/orders';
  const SPANNER = 'spanner.googleapis.com/projects/acme/instances/inst/databases/db/tables/orders';
  const ALLOYDB = 'alloydb.googleapis.com/projects/acme/locations/us-central1/clusters/cl/databases/db/schemas/public/tables/orders';
  const MYSQL = 'cloudsql.googleapis.com/projects/acme/locations/us-central1/instances/inst/databases/db/tables/orders';
  const POSTGRES = 'cloudsql.googleapis.com/projects/acme/locations/us-central1/instances/inst/databases/db/schemas/public/tables/orders';
  const HIVE = 'biglake.googleapis.com/projects/acme/catalogs/cat/databases/db/tables/orders';
  const cases: Array<[string, string, string]> = [
    ['BigQuery', BQ, 'acme.raw.orders'],
    ['BigLake', 'biglake.googleapis.com/projects/acme/catalogs/cat/namespaces/ns/tables/orders', 'acme.cat.ns.orders'],
    ['BigLake Hive catalog', HIVE, 'acme.cat.db.orders'],
    ['Spanner', SPANNER, `//${SPANNER}`],
    ['AlloyDB', ALLOYDB, `//${ALLOYDB}`],
    ['Cloud SQL, MySQL shape (no schema)', MYSQL, `//${MYSQL}`],
    ['Cloud SQL, PostgreSQL or SQL Server shape (with schema)', POSTGRES, `//${POSTGRES}`],
  ];

  for (const [label, authored, expectedDataSource] of cases) {
    test(`a ${label} resource name loads and populates authoredSource and dataSource`, () => {
      const { models } = loadSource(authored);
      const entity = models[0].entities[0];
      expect(entity.authoredSource).toBe(authored);
      expect(entity.dataSource).toBe(expectedDataSource);
    });
  }

  // A resource URI or a Knowledge Catalog name of a table kcmd reads is
  // rejected, and the message names the resource name to write.
  test('a resource URI or a catalog name is rejected, naming the resource name to write', () => {
    const lead = BQ.replace(/orders$/, ' orders');
    for (const [written, kind, name] of [
      [`//${BQ}`, 'uri', BQ],
      [`//${lead}`, 'uri', lead],
      [`//${SPANNER}`, 'uri', SPANNER],
      [`//${MYSQL}`, 'uri', MYSQL],
      [`//${HIVE}`, 'uri', HIVE],
      ['bigquery:acme.raw.orders', 'fqn', BQ],
      ['bigquery:acme.raw."orders"', 'fqn', BQ],
      ['bigquery:acme.raw. orders', 'fqn', lead],
      ['bigquery:`acme-prod`.raw.orders', 'fqn', 'bigquery.googleapis.com/projects/acme-prod/datasets/raw/tables/orders'],
      ['spanner:acme.regional-us-central1.inst.db.orders', 'fqn', SPANNER],
      ['alloydb:acme.us-central1.cl.db.public.orders', 'fqn', ALLOYDB],
      ['cloudsql_mysql:acme.us-central1.inst.db.orders', 'fqn', MYSQL],
      ['cloudsql_postgresql:acme.us-central1.inst.db.public.orders', 'fqn', POSTGRES],
      ['cloudsql_sqlserver:acme.us-central1.inst.db.public.orders', 'fqn', POSTGRES],
      ['biglake:table:acme.cat.ns.orders', 'fqn',
       'biglake.googleapis.com/projects/acme/catalogs/cat/namespaces/ns/tables/orders'],
    ]) {
      const form = kind === 'uri' ?
          "a resource URI; write its GCP resource name, without the leading '//'" :
          "a Knowledge Catalog name; write the table's GCP resource name";
      expect(() => loadSource(written))
          .toThrow(
              `entity 'orders': source '${written}' is ${form}: '${name}'.`);
    }
  });

  // Knowledge Catalog keeps an entry for each Google Cloud table in a system
  // entry group, one whose id starts with `@`, and the entry id is the table's
  // resource name. A source written as that entry name is rejected, and the
  // message names the resource name to write instead.
  test('an entry name in a system entry group is rejected, naming the resource name', () => {
    for (const [group, name] of [
      ['@bigquery', 'bigquery.googleapis.com/projects/acme/datasets/raw/tables/orders'],
      ['@bigquery', 'bigquery.googleapis.com/projects/acme/datasets/raw/tables/ orders'],
      ['@spanner', 'spanner.googleapis.com/projects/acme/instances/inst/databases/db/tables/Orders'],
      ['@biglake', HIVE],
    ]) {
      const source = `projects/acme/locations/us/entryGroups/${group}/entries/${name}`;
      expect(databaseOf(source)).toBeUndefined();
      expect(() => loadSource(source)).toThrow(
        `entity 'orders': source '${source}' is a Knowledge Catalog entry ` +
        `name in the system entry group '${group}'; write the table's ` +
        `resource name instead: '${name}'.`);
    }
    // An entry id that is not a resource name gets an example instead.
    const odd = 'projects/acme/locations/us/entryGroups/@bigquery/entries/orders';
    expect(() => loadSource(odd)).toThrow(
      "write the table's resource name instead, such as " +
      "'bigquery.googleapis.com/projects/<p>/datasets/<d>/tables/<t>'.");
  });

  // A system entry's id is named as the source to write only when it is a
  // table's resource name. A dataset entry gets an example, and a Bigtable or
  // Dataproc Metastore entry is told the service is not supported yet.
  test('a dataset, Bigtable or Dataproc Metastore entry name is not told to write its id', () => {
    const entry = (group: string, id: string) =>
      `projects/acme/locations/us/entryGroups/${group}/entries/${id}`;
    expect(() => loadSource(entry('@bigquery',
      'bigquery.googleapis.com/projects/acme/datasets/raw'))).toThrow(
      "in the system entry group '@bigquery'; write the table's resource " +
      "name instead, such as " +
      "'bigquery.googleapis.com/projects/<p>/datasets/<d>/tables/<t>'.");
    for (const [group, id, service] of [
      ['@bigtable', 'bigtable.googleapis.com/projects/acme/instances/inst/tables/orders', 'Bigtable'],
      ['@dataprocmetastore',
       'metastore.googleapis.com/projects/acme/locations/us/services/svc/databases/db/tables/orders',
       'Dataproc Metastore'],
    ]) {
      expect(() => loadSource(entry(group, id))).toThrow(
        `preview does not support ${service} sources yet.`);
    }
  });

  // Bigtable and Dataproc Metastore are Google Cloud services, but the preview
  // does not support their tables yet, in any form.
  test('a Bigtable or Dataproc Metastore source is rejected as not supported yet', () => {
    for (const [service, sources] of [
      ['Bigtable', [
        '//bigtable.googleapis.com/projects/acme/instances/inst/tables/orders',
        'bigtable.googleapis.com/projects/acme/instances/inst/tables/orders',
        'bigtable:acme.inst.orders',
      ]],
      ['Dataproc Metastore', [
        '//metastore.googleapis.com/projects/acme/locations/us/services/svc/databases/db/tables/orders',
        'metastore.googleapis.com/projects/acme/locations/us/services/svc/databases/db/tables/orders',
        'dataproc_metastore:acme.us.svc.db.orders',
      ]],
    ] as const) {
      for (const source of sources) {
        expect(databaseOf(source)).toBeUndefined();
        expect(() => loadSource(source)).toThrow(
          `entity 'orders': source '${source}' is a ${service} resource; the ` +
          `preview does not support ${service} sources yet.`);
      }
    }
  });

  // A table outside Google Cloud is written as the entry name of its catalog
  // entry, in an entry group that is not a system one. A catalog name under a
  // third-party prefix, or an entry name with a leading `//`, is rejected.
  test('a third-party table is accepted as its entry name and in no other form', () => {
    const entry = 'projects/acme/locations/us/entryGroups/snowflake/entries/acct.db.public.orders';
    expect(databaseOf(entry)).toBe('thirdparty');
    const e = loadSource(entry).models[0].entities[0];
    expect([e.authoredSource, e.dataSource, writtenSource(e)]).toEqual([
      entry, entry, entry
    ]);
    for (const source of [
      'snowflake:acct.db.public.orders',
      'databricks:table:metastore.cat.sch.orders',
      'mysql:inst.db.orders',
      'postgresql:inst.db.public.orders',
      'sqlserver:inst.db.dbo.orders',
    ]) {
      expect(databaseOf(source)).toBeUndefined();
      expect(() => loadSource(source)).toThrow(
        `entity 'orders': source '${source}' is a Knowledge Catalog name; ` +
        `write the entry name of the table's Knowledge Catalog entry instead, ` +
        `such as 'projects/<p>/locations/<l>/entryGroups/<g>/entries/<id>'.`);
    }
    expect(() => loadSource(`//${entry}`)).toThrow(`source '//${entry}' is not a valid table reference`);
    expect(() => loadSource(
            'projects/acme/locations/us/entryGroups/@bigquery/entries/bigquery.googleapis.com/projects/acme/datasets/raw/tables/orders'))
        .toThrow(
            'is a Knowledge Catalog entry name in the system entry group \'@bigquery\'');
  });

  test('a malformed resource name is rejected as a URI with the same mistake is', () => {
    for (const bad of [
      'bigquery.googleapis.com/projects/p/datasets/d',
      'bigquery.googleapis.com/projects/p/datasets/d/tables/a.b',
      'spanner.googleapis.com/projects/p/instances/i/databases/db/graphs/g',
    ]) {
      expect(databaseOf(bad)).toBeUndefined();
      expect(() => loadSource(bad)).toThrow(/is not a valid table reference/);
    }
  });

  test('a four-segment Spanner or AlloyDB catalog name is rejected', () => {
    expect(() => loadSource('spanner:acme.inst.db.orders')).toThrow(/is not a valid table reference/);
    expect(() => loadSource('alloydb:acme.cl.db.orders')).toThrow(/is not a valid table reference/);
  });

  test('the instance-based AlloyDB name is rejected with a migration hint in any spelling', () => {
    const legacy =
        'alloydb.googleapis.com/projects/acme/locations/us-central1/clusters/cl/instances/inst/databases/db/tables/orders';
    expect(() => loadSource(legacy)).toThrow(
        "uses the legacy instance-based AlloyDB URI. An AlloyDB database belongs to its " +
        "cluster and a table to a schema in it; write 'alloydb.googleapis.com/projects/acme/" +
        "locations/us-central1/clusters/cl/databases/db/schemas/<schema>/tables/orders'.");

    // Written as a name or a resource URI, it gets the same message.
    for (const source of [legacy, `//${legacy}`]) {
      expect(() => loadSource(source)).toThrow('uses the legacy instance-based AlloyDB URI');
    }
  });

  test('rejects broken backtick quoting, unquoted colons, unquoted whitespace, and dots in BigQuery dataset/table segments', () => {
    expect(databaseOf('bigquery:my proj.d.t')).toBeUndefined();
    for (const bad of [
      'bigquery:acme:us.sales.orders',
      'bigquery:`acme.sales.orders',
      'bigquery:`acme`x.sales.orders',
      'bigquery:ac``me.sales.orders',
      'bigquery.googleapis.com/projects/p/datasets/a.b/tables/t',
      'bigquery:p.`a.b`.t',
      'bigquery:p.d.`a.b`',
    ]) {
      expect(databaseOf(bad)).toBeUndefined();
      expect(() => loadSource(bad)).toThrow(/is not a valid table reference/);
    }
  });

  test('source rejections: query-valued source, bare table name, 4-part bare name, overlong source, and unknown prefix each produce their own message', () => {
    // 1. Query-valued source. A space after a quote that never closes is
    // unquoted.
    const TABLE = 'bigquery.googleapis.com/projects/acme/datasets/sales/tables';
    for (const query of ['SELECT * FROM orders', 'public."order items', 'public.`order items']) {
      expect(() => loadSource(query)).toThrow(`entity 'orders': source '${query}' looks like a SQL query; a query-valued source is not supported yet.`);
    }
    // A space inside double quotes or backticks belongs to a name. A table's
    // own name may hold one, but not at its end, and no other name may. The
    // message then says how to write a table outside Google Cloud.
    const NO_SPACE = "a source can hold a space in the table's own name, but not at its end.";
    for (const bare of ['"my schema".orders', 'public."orders "']) {
      expect(() => loadSource(bare)).toThrow(
        `bare table name '${bare}' is not a valid source, and ${NO_SPACE} ` +
        'A table outside Google Cloud is written as the entry name');
    }
    // A resource name or entry name takes no double quotes or backticks; the
    // message gives the name without them.
    const quotedNames = (q: string) => [`${TABLE}/${q}orders${q}`, `${TABLE}/${q}order items${q}`,
      `biglake.googleapis.com/projects/acme/catalogs/c/namespaces/n/tables/${q}orders${q}`,
      `spanner.googleapis.com/projects/acme/instances/i/databases/db/tables/${q}orders${q}`,
      `alloydb.googleapis.com/projects/acme/locations/l/clusters/c/databases/db/schemas/${q}public${q}/tables/orders`,
      `cloudsql.googleapis.com/projects/acme/locations/l/instances/i/databases/db/tables/${q}orders${q}`,
      `projects/acme/locations/us/entryGroups/sf/entries/${q}orders${q}`];
    const QUOTES = 'is a name with quotes in it; resource names and entry names take no quotes';
    for (const quoted of [...quotedNames('"'), ...quotedNames('`')]) {
      const plain = quoted.replace(/["`]/g, '');
      expect(() => loadSource(quoted)).toThrow(`source '${quoted}' ${QUOTES}, so write '${plain}'.`);
    }
    // Quotes that fill a segment leave no name to write.
    const CLOUDSQL_TABLES = 'cloudsql.googleapis.com/projects/acme/locations/l/instances/i/databases/db/tables';
    for (const base of [TABLE, CLOUDSQL_TABLES]) {
      for (const fill of ['""', '"', '``', '`']) {
        expect(() => loadSource(`${base}/${fill}`)).toThrow(`source '${base}/${fill}' ${QUOTES}.`);
      }
    }
    // A system entry name, quoted or not, gets the system entry message. It
    // names the resource name without quotes only when the loader accepts it.
    const SYSTEM = 'projects/acme/locations/us/entryGroups/@bigquery/entries';
    for (const [id, end] of [
      ['"orders"', "; write the table's resource name instead, such as"],
      [`${TABLE}/"orders"`, `; write the table's resource name instead: '${TABLE}/orders'.`],
      [`${TABLE}/"order items"`, `; write the table's resource name instead: '${TABLE}/order items'.`],
      [`${TABLE}/ order.items`, "; write the table's resource name instead, such as"],
      [TABLE.replace('sales', '"my sales"') + '/orders', `, and ${NO_SPACE}`],
    ]) {
      expect(() => loadSource(`${SYSTEM}/${id}`)).toThrow(`in the system entry group '@bigquery'${end}`);
    }
    // Every catalog name the loader reads is rejected, naming the resource
    // name when it can.
    for (const [fqn, end] of [
      ['bigquery:acme.sales.``` `', `, and ${NO_SPACE}`],
      ...['bigquery:acme.raw.`order items`', 'bigquery:acme.raw."order items"'].map(fqn => [fqn,
        "; write the table's GCP resource name: " +
        "'bigquery.googleapis.com/projects/acme/datasets/raw/tables/order items'."]),
      ['bigquery:acme.sales."a/b c"', "; write the table's GCP resource name."],
      ['bigquery:acme.raw.a/b', "; write the table's GCP resource name."],
      ['bigquery:acme.raw.""', "; write the table's GCP resource name."],
      ['biglake:table:acme.c.n.""', "; write the table's GCP resource name."],
    ]) {
      expect(() => loadSource(fqn)).toThrow(`source '${fqn}' is a Knowledge Catalog name${end}`);
    }

    // Each bare-name message also names the command that completes bare names.
    const VIA_IMPORT = "Or run 'kcmd import <file> --input first-party --flavor google " +
        "--source-prefix <prefix>' to complete each bare table name from the " +
        'database or Knowledge Catalog entry group that <prefix> names.';
    // 2. Bare table names (1-, 2-, and 3-part). The hint shows the GCP
    // resource name, filling in what the name gives.
    for (const [bare, hint] of [
      ['orders', 'bigquery.googleapis.com/projects/<project>/datasets/<dataset>/tables/orders'],
      ['raw.orders', 'bigquery.googleapis.com/projects/<project>/datasets/raw/tables/orders'],
      ['public."order items"', 'bigquery.googleapis.com/projects/<project>/datasets/public/tables/order items'],
      ['shop." orders"', 'bigquery.googleapis.com/projects/<project>/datasets/shop/tables/ orders'],
      ['acme.raw.orders', 'bigquery.googleapis.com/projects/acme/datasets/raw/tables/orders'],
    ]) {
      expect(() => loadSource(bare)).toThrow(
        `entity 'orders': bare table name '${bare}' is not a valid source. ` +
        `Write the table's GCP resource name instead, for example:\n` +
        `  source: ${hint}\n` + VIA_IMPORT,
      );
    }

    // A BigQuery path in one pair of backticks gives each of its parts.
    expect(() => loadSource('`acme.raw.orders`')).toThrow(
      'source: bigquery.googleapis.com/projects/acme/datasets/raw/tables/orders\n');

    // 3. Four-part bare table name suggests its BigLake resource name
    expect(() => loadSource('acme.lake.sales.orders')).toThrow(
      "entity 'orders': bare table name 'acme.lake.sales.orders' is not a valid source. Write its BigLake resource name instead:\n  source: biglake.googleapis.com/projects/acme/catalogs/lake/namespaces/sales/tables/orders\n" + VIA_IMPORT,
    );

    // 4. Overlong source (> 4000 characters)
    const overlong = `bigquery:acme.sales.${'a'.repeat(4000)}`;
    expect(() => loadSource(overlong)).toThrow(/exceeds the 4000-character limit/);

    // 5. Unknown prefix, unsupported URI, or a BigLake name with no namespace
    // or database. The error lists every form.
    for (const bad of ['custom:foo', 'trino:cat.sch.tbl', 'oracle:p.i.t', '//trino.example.com/anything',
      'SNOWFLAKE:acct.db.public.orders', 'biglake.googleapis.com/projects/acme/catalogs/cat/tables/orders']) {
      expect(() => loadSource(bad)).toThrow(
        `Semantic model load error: entity 'orders': source '${bad}' is not a valid table ` +
        "reference. Expected a GCP resource name ('bigquery.googleapis.com/projects/<p>/datasets/<d>/tables/<t>', " +
        "'spanner.googleapis.com/projects/<p>/instances/<i>/databases/<db>/tables/<t>', " +
        "'alloydb.googleapis.com/projects/<p>/locations/<l>/clusters/<c>/databases/<db>/schemas/<s>/tables/<t>', " +
        "'cloudsql.googleapis.com/projects/<p>/locations/<l>/instances/<i>/databases/<db>/tables/<t>' (MySQL), " +
        "'cloudsql.googleapis.com/projects/<p>/locations/<l>/instances/<i>/databases/<db>/schemas/<s>/tables/<t>' " +
        "(PostgreSQL, SQL Server), 'biglake.googleapis.com/projects/<p>/catalogs/<c>/namespaces/<n>/tables/<t>' " +
        "(Iceberg REST catalog), or 'biglake.googleapis.com/projects/<p>/catalogs/<c>/databases/<db>/tables/<t>' " +
        "(Hive catalog)), or, for a table outside Google Cloud, the entry name of its Knowledge Catalog entry " +
        "('projects/<p>/locations/<l>/entryGroups/<g>/entries/<id>').");
    }
  });

  // A bare name with an empty segment, with five or more, with a quote that
  // does not wrap a whole part, or whose hint the loader would reject, such as
  // a table name with a dot or a quote, gets the general error.
  test('a bare name the hint cannot read gets the general error', () => {
    for (const bare of ['acme.us.inst.shop.orders', 'a..b', '.orders', 'orders.', 'a..b.c',
      'public."or"ders', 'public."orders', 'public."a""b"']) {
      expect(() => loadSource(bare)).toThrow(`source '${bare}' is not a valid table reference`);
    }
    // A quoted name is one name, dots included, and the error says so.
    for (const [bare, name] of [['raw.`my.orders`', 'my.orders'], ['public."order.items"', 'order.items'],
      ['"acme.sales.orders"', 'acme.sales.orders']]) {
      expect(() => loadSource(bare)).toThrow(`source '${bare}' is not a valid table reference; the quoted name ` +
        `'${name}' is one name, dot included. Expected a GCP resource name`);
    }
  });

  test('a doubled quote in a quoted part of a bare name is one literal quote', () => {
    expect(bareNameSegments('public."a""b".`c``d`', false)).toEqual(['public', 'a"b', 'c`d']);
  });
});


describe('deployments and inline profiles', () => {
  const BQ_TARGET = 'bigquery.googleapis.com/projects/acme/datasets/analytics/propertyGraphs/sales';
  const SPANNER_TARGET = 'spanner.googleapis.com/projects/acme/instances/test/databases/sales/graphs/sales';
  const ordersList = () => [{
    name: 'orders',
    source: bqTable('orders', 'raw', 'acme'),
    primary_key: ['id'],
    fields: [fieldEntry('id')],
  }];

  test('a named deployments list loads onto model.deployments without folding into nonportable_extensions', () => {
    const { models } = load(GOOGLE, {
      name: 'sales',
      deployments: [
        { name: 'prod', target: BQ_TARGET },
        { name: 'staging', target: SPANNER_TARGET, profile: 'spanner_binding' },
      ],
      entities: ordersList(),
    });
    const m = models[0];
    expect(m.deployments).toEqual([
      { name: 'prod', target: BQ_TARGET },
      { name: 'staging', target: SPANNER_TARGET, profile: 'spanner_binding' },
    ]);
    expect(m.customExtensions).toBeUndefined();
    expect(googleDeploymentTargets(m).uris).toEqual([BQ_TARGET, SPANNER_TARGET]);
  });

  test('duplicate deployment names are rejected', () => {
    expect(() => load(GOOGLE, {
      name: 'sales',
      deployments: [
        { name: 'prod', target: BQ_TARGET },
        { name: 'prod', target: SPANNER_TARGET },
      ],
      entities: ordersList(),
    })).toThrow("model 'sales': duplicate deployment name 'prod'");
  });

  test('duplicate deployment targets are rejected, naming both deployments, and an empty target is rejected', () => {
    expect(() => load(GOOGLE, {
      name: 'sales',
      deployments: [
        { name: 'prod', target: BQ_TARGET },
        { name: 'staging', target: BQ_TARGET },
      ],
      entities: ordersList(),
    })).toThrow(
      `model 'sales': deployments 'prod' and 'staging' target the same resource '${BQ_TARGET}'; each deployment must target a distinct resource`,
    );

    // Spanner and BigQuery read a graph name without regard to case; a dataset
    // name and an AlloyDB database keep theirs.
    const loads = (a: string, b: string) => () => load(GOOGLE, {
      name: 'sales',
      deployments: [{ name: 'prod', target: a }, { name: 'staging', target: b }],
      entities: ordersList(),
    });
    const ALLOYDB_TARGET = 'alloydb.googleapis.com/projects/acme/locations/us/clusters/c/databases/sales';
    for (const target of [SPANNER_TARGET, BQ_TARGET]) {
      const upper = target.replace(/sales$/, 'Sales');
      expect(loads(target, upper)).toThrow(
        `model 'sales': deployments 'prod' and 'staging' target the same resource: '${target}' and '${upper}' name one graph, since Spanner and BigQuery read a graph name without regard to case; each deployment must target a distinct resource`);
    }
    for (const [a, b] of [
      [BQ_TARGET, BQ_TARGET.replace('/analytics/', '/Analytics/')],
      [SPANNER_TARGET, SPANNER_TARGET.replace('/databases/sales/', '/databases/sales2/').replace(/sales$/, 'Sales')],
      [ALLOYDB_TARGET, ALLOYDB_TARGET.replace(/sales$/, 'Sales')],
      // A target in no accepted form, written as another target's key.
      [ALLOYDB_TARGET, 'alloydb/acme/us/c/sales'],
    ]) {
      expect(loads(a, b)).not.toThrow();
    }

    expect(() => load(GOOGLE, {
      name: 'sales',
      deployments: [{ name: 'prod', target: '' }],
      entities: ordersList(),
    })).toThrow("deployment 'prod': 'target' is empty; it takes a non-empty string");
  });

  test('a deployment entry with an unknown key or an empty name or profile is rejected', () => {
    expect(() => load(GOOGLE, {
      name: 'sales',
      deployments: [{ name: 'prod', target: BQ_TARGET, profle: 'spanner_binding' }],
      entities: ordersList(),
    })).toThrow("deployment 'prod': unknown key 'profle'; it takes 'name', 'target' and 'profile'");

    expect(() => load(GOOGLE, {
      name: 'sales',
      deployments: [{ name: '', target: BQ_TARGET }],
      entities: ordersList(),
    })).toThrow("Deployment name '' is not valid");

    expect(() => load(GOOGLE, {
      name: 'sales',
      deployments: [{ name: 'prod', target: BQ_TARGET, profile: '' }],
      entities: ordersList(),
    })).toThrow("deployment 'prod': 'profile' is empty; it takes a non-empty string");
  });

  test('setting both deployment_target and deployments rejects deployment_target', () => {
    expect(() => load(GOOGLE, {
      name: 'sales',
      deployment_target: BQ_TARGET,
      deployments: [{ name: 'prod', target: SPANNER_TARGET }],
      entities: ordersList(),
    })).toThrow(
      "model 'sales': 'deployment_target' is no longer supported; remove it, and list its target under 'deployments' if it is not there already.",
    );
  });

  test('deployment_target and deployments are rejected in vanilla, and deployment_target in Google flavor quotes the target or <target>', () => {
    expect(() => load(GOOGLE, {
      name: 'sales',
      deployment_target: `//${BQ_TARGET}`,
      entities: ordersList(),
    })).toThrow(
      `model 'sales': 'deployment_target' is no longer supported; migrate to the named 'deployments' list:\n` +
      `  deployments:\n` +
      `    - name: default\n` +
      `      target: ${BQ_TARGET}`,
    );

    expect(() => load(GOOGLE, {
      name: 'sales',
      deployment_target: 123,
      entities: ordersList(),
    })).toThrow(
      `model 'sales': 'deployment_target' is no longer supported; migrate to the named 'deployments' list:\n` +
      `  deployments:\n` +
      `    - name: default\n` +
      `      target: <target>`,
    );

    expect(() => load(VANILLA, {
      name: 'sales',
      deployment_target: BQ_TARGET,
      datasets: ordersList(),
    })).toThrow(
      `model 'sales': 'deployment_target' is not in the open format ('${VANILLA}'); list ` +
      `'deployments' in a GOOGLE nonportable_extensions block on the model, or set version: ` +
      `'${GOOGLE}' and use 'deployments:'`,
    );

    expect(() => load(VANILLA, {
      name: 'sales',
      deployments: [{ name: 'prod', target: BQ_TARGET }],
      datasets: ordersList(),
    })).toThrow(
      `model 'sales': 'deployments' is not in the open format ('${VANILLA}'); list ` +
      `'deployments' in a GOOGLE nonportable_extensions block on the model, or set version: ` +
      `'${GOOGLE}' and use 'deployments:'`,
    );
  });

  test('an inline profiles key is rejected in both flavors, naming the model and where profiles go', () => {
    expect(() => load(GOOGLE, {
      name: 'sales',
      profiles: {
        bq: { datasets: [{ name: 'orders', source: bqTable('orders', 'raw', 'acme') }] },
      },
      entities: ordersList(),
    })).toThrow(
      `model 'sales': inline 'profiles' are not supported in a '${GOOGLE}' document; write each binding profile in its own sidecar file 'sales.profile.<name>.yaml'.`,
    );

    expect(() => load(VANILLA, {
      name: 'sales',
      profiles: [{ name: 'prod', entities: [{ name: 'orders', source: bqTable('orders', 'raw', 'acme') }] }],
      datasets: ordersList(),
    })).toThrow(
      `model 'sales': 'profiles' is not in the open format ('${VANILLA}'); ` +
      `list 'profiles' in a GOOGLE nonportable_extensions block on the model, ` +
      `or set version: '${GOOGLE}' and write each binding profile ` +
      `in its own sidecar file 'sales.profile.<name>.yaml'.`,
    );

    expect(() => load(VANILLA, {
      profiles: [{ name: 'prod' }],
      datasets: ordersList(),
    })).toThrow(
      `model: 'profiles' is not in the open format ('${VANILLA}'); list ` +
      `'profiles' in a GOOGLE nonportable_extensions block on the model, or set ` +
      `version: '${GOOGLE}' and write each binding profile in its ` +
      `own sidecar file '<model>.profile.<name>.yaml'.`,
    );
  });
});


// Each of these is an author's mistake, so a load reports it as an error
// instead of throwing, and the callers print it with the document's name.
describe('deployment mistakes are reported, not thrown', () => {
  const G = 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';
  const doc = (version: string, extra: string, key = 'entities') => `version: "${version}"
name: sales
${extra}${key}:
  - name: orders
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders
    primary_key: [id]
    fields:
      - { name: id, expression: { sql: id } }
`;
  const both = `deployment_target: ${G}\ndeployments:\n  - { name: a, target: "${G}" }\n`;
  const cases: [string, string, string][] = [
    ['both keys', doc(GOOGLE, both),
     "remove it, and list its target under 'deployments' if it is not there already"],
    ['deployment_target in the open format', doc(VANILLA, `deployment_target: ${G}\n`, 'datasets'),
     "'deployment_target' is not in the open format"],
    ['both keys in the open format', doc(VANILLA, both, 'datasets'),
     "'deployment_target' is not in the open format"],
    ['deployment_target in the Google flavor', doc(GOOGLE, `deployment_target: ${G}\n`),
     "'deployment_target' is no longer supported"],
    ['deployments in the open format', doc(VANILLA, `deployments:\n  - { name: a, target: "${G}" }\n`, 'datasets'),
     "'deployments' is not in the open format"],
    ['inline profiles in the Google flavor', doc(GOOGLE, 'profiles:\n  - name: prod\n'),
     "inline 'profiles' are not supported"],
    ['inline profiles in the open format', doc(VANILLA, 'profiles:\n  - name: prod\n', 'datasets'),
     `'profiles' is not in the open format ('${VANILLA}')`],
    ['two deployments with one target', doc(GOOGLE, `deployments:\n  - { name: a, target: "${G}" }\n  - { name: b, target: "${G}" }\n`),
     'target the same resource'],
  ];
  for (const [label, text, message] of cases) {
    test(label, () => {
      const res = loadSemanticModels([{name: 'sales', text}]);
      expect(res.error).toContain("Model document 'sales'");
      expect(res.error).toContain(message);
    });
  }
});


// Each name the loader reads is held to its kind's pattern (see names.ts and
// names.test.ts for the rules themselves). These pin that every kind is
// checked on load, with the scope named where the name alone does not say it.
describe('names are checked on load', () => {
  // A small model in which each name can be replaced.
  const doc = (n: Partial<Record<
      'model'|'entity'|'field'|'relationship'|'metric'|'deployment', string>> = {}) => ({
    name: n.model ?? 'sales-analytics',
    deployments: [{
      name: n.deployment ?? 'prod-us',
      target: 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g',
    }],
    datasets: [
      { name: n.entity ?? 'orders', source: bqTable('orders'), primary_key: ['id'],
        fields: [
          fieldEntry('id'),
          { name: n.field ?? '_customer_id', expression: expr('customer_id') },
        ] },
      { name: 'customers', source: bqTable('customers'), primary_key: ['id'], fields: [fieldEntry('id')] },
    ],
    relationships: [{
      name: n.relationship ?? 'orders_to_customers', from: n.entity ?? 'orders',
      to: 'customers', from_columns: [n.field ?? '_customer_id'], to_columns: ['id'],
    }],
    metrics: [{ name: n.metric ?? 'order_count', expression: expr(`COUNT(${n.entity ?? 'orders'}.id)`) }],
  });

  test('valid names load, with a hyphen in the model and deployment names and a leading underscore in a field', () => {
    expect(load(GOOGLE, doc()).models[0].name).toBe('sales-analytics');
  });

  test('each kind rejects a name that breaks its pattern', () => {
    const cases: Array<[Parameters<typeof doc>[0], string]> = [
      [{ model: 'sales/orders' }, "Model name 'sales/orders' is not valid"],
      [{ entity: 'my-entity' }, "Entity name 'my-entity' is not valid"],
      [{ field: 'order date' }, "entity 'orders': Field name 'order date' is not valid"],
      [{ relationship: 'placed-by' }, "Relationship name 'placed-by' is not valid"],
      [{ metric: '2024_orders' }, "Metric name '2024_orders' is not valid"],
      [{ deployment: 'prod,us' }, "model 'sales-analytics': Deployment name 'prod,us' is not valid"],
    ];
    for (const [names, message] of cases) {
      expect(() => load(GOOGLE, doc(names))).toThrow(message);
    }
  });

  test('a name over its 0.3.0 length limit is rejected', () => {
    expect(() => load(GOOGLE, doc({ entity: 'e'.repeat(129) })))
      .toThrow('is 129 characters long; names may be at most 128 characters.');
    expect(() => load(GOOGLE, doc({ field: 'f'.repeat(129) })))
      .toThrow('is 129 characters long; names may be at most 128 characters.');
    expect(() => load(GOOGLE, doc({ model: 'm'.repeat(501) })))
      .toThrow('is 501 characters long; names may be at most 500 characters.');
    expect(load(GOOGLE, doc({
      model: 'm'.repeat(500),
      deployment: 'd'.repeat(500),
      entity: 'e'.repeat(128),
      field: 'f'.repeat(128),
    })).models).toHaveLength(1);
  });

  test('a deployment name in a vanilla GOOGLE block is checked on load', () => {
    const vanilla = {
      name: 'sales',
      nonportable_extensions: [{
        vendor_name: 'GOOGLE',
        data: { deployments: [{
          name: 'prod,us',
          target: 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g',
        }] },
      }],
      datasets: [{
        name: 'orders', source: bqTable('orders'), primary_key: ['id'],
        fields: [fieldEntry('id', 'id', 'ANSI_SQL')],
      }],
    };
    expect(() => load(VANILLA, vanilla))
      .toThrow("model 'sales': Deployment name 'prod,us' is not valid");
  });

  test('a vanilla document is held to the same patterns', () => {
    const vanilla = doc({ entity: 'my-entity' }) as any;
    delete vanilla.deployments;
    expect(() => load(VANILLA, vanilla)).toThrow("Dataset name 'my-entity' is not valid");
  });

  test('exact and case-only duplicates give their own messages across datasets, fields, metrics, relationships and deployments', () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [
        {
          datasets: [{
            name: 'customers', source: bqTable('customers'), primary_key: ['customer_id'],
            fields: [
              fieldEntry('customer_id'),
              fieldEntry('customer_id', 'customer_id_2'),
            ],
          }],
          relationships: [], metrics: [],
        },
        "entity 'customers': duplicate field name 'customer_id'; names must be unique.",
      ],
      [
        {
          datasets: [{
            name: 'customers', source: bqTable('customers'), primary_key: ['customer_id'],
            fields: [
              fieldEntry('customer_id'),
              fieldEntry('Customer_ID', 'customer_id_2'),
            ],
          }],
          relationships: [], metrics: [],
        },
        "entity 'customers': duplicate field name 'Customer_ID' (case-insensitive collision with 'customer_id'); names must be unique.",
      ],
      [
        {
          datasets: [
            { name: 'orders', source: bqTable('orders'), primary_key: ['id'], fields: [fieldEntry('id')] },
            { name: 'Orders', source: bqTable('orders2'), primary_key: ['id'], fields: [fieldEntry('id')] },
          ],
          relationships: [], metrics: [],
        },
        "model 'sales-analytics': duplicate entity name 'Orders' (case-insensitive collision with 'orders'); names must be unique.",
      ],
      [
        {
          metrics: [
            { name: 'order_count', expression: expr('COUNT(orders.id)') },
            { name: 'Order_Count', expression: expr('COUNT(orders.id)') },
          ],
        },
        "model 'sales-analytics': duplicate metric name 'Order_Count' (case-insensitive collision with 'order_count'); names must be unique.",
      ],
      [
        {
          relationships: [
            { name: 'orders_to_customers', from: 'orders', to: 'customers', from_columns: ['_customer_id'], to_columns: ['id'] },
            { name: 'Orders_To_Customers', from: 'orders', to: 'customers', from_columns: ['_customer_id'], to_columns: ['id'] },
          ],
        },
        "model 'sales-analytics': duplicate relationship name 'Orders_To_Customers' (case-insensitive collision with 'orders_to_customers'); names must be unique.",
      ],
      [
        {
          deployments: [
            { name: 'prod-us', target: 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g1' },
            { name: 'Prod-US', target: 'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g2' },
          ],
        },
        "model 'sales-analytics': duplicate deployment name 'Prod-US' (case-insensitive collision with 'prod-us'); names must be unique.",
      ],
    ];
    for (const [over, want] of cases) {
      expect(() => load(GOOGLE, { ...doc(), ...over })).toThrow(want);
    }
  });
});

// ---------------------------------------------------------------------------
// 0.2.0.dev0-only loader branches retained until b/595483453 removes 0.2.0dev.
// ---------------------------------------------------------------------------
describe('Ossie 0.2.0.dev0 compatibility branches (KCMD_OSSIE_0_3=0)', () => {
  const load02 = (version: string, model: object, opts: LoadOptions = {}) =>
    fromDocument({ version, semantic_model: [model] }, opts);
  const google02 = (data: object|string) => ({
    vendor_name: 'GOOGLE',
    data: typeof data === 'string' ? data : JSON.stringify(data),
  });
  const base02 = (over: Record<string, unknown> = {}) => ({
    name: 'm',
    datasets: [{
      name: 'orders',
      source: bqTable('orders'),
      primary_key: ['id'],
      fields: [{ name: 'id', expression: expr02('id') }],
    }],
    ...over,
  });

  test02('semantic_model wrapper requires a single model and rejects missing, empty, or multiple models', () => {
    expect(() => fromDocument({ version: VANILLA_02, foo: 'bar' }))
      .toThrow("the document: 'semantic_model' is missing; it takes a list");
    expect(() => fromDocument({ version: VANILLA_02, semantic_model: [] }))
      .toThrow("the document: 'semantic_model' is an empty list; it takes at least one entry");
    expect(() => fromDocument({
      version: VANILLA_02,
      semantic_model: [
        { name: 'first', datasets: [{ name: 'a', source: bqTable('a'), primary_key: ['id'], fields: [] }] },
        { name: 'second', datasets: [{ name: 'b', source: bqTable('b'), primary_key: ['id'], fields: [] }] },
      ],
    })).toThrow(/a document declares one model; split 'second' into its own file/);
  });

  test02('bare-string expressions expand in 0.2.0.dev0/google, reject in 0.2.0.dev0, and dialects accepts OSSIE_SQL_2026', () => {
    const { models, warnings } = load02(GOOGLE_02, {
      name: 'm',
      datasets: [{
        name: 'orders',
        source: bqTable('orders'),
        primary_key: ['id'],
        fields: [{ name: 'id', expression: 'o_id' }, { name: 'amount', expression: 'o_amount' }],
      }],
      metrics: [{ name: 'total', expression: 'SUM(orders.amount)' }],
    });
    expect(models[0].entities[0].fields[0]).toMatchObject({
      expression: 'o_id',
      stringForm: true,
      dialects: [{ dialect: 'ANSI_SQL', expression: 'o_id' }],
    });
    expect(models[0].metrics[0]).toMatchObject({
      expression: 'SUM(orders.amount)',
      stringForm: true,
      dialects: [{ dialect: 'ANSI_SQL', expression: 'SUM(orders.amount)' }],
    });
    expect(warnings).toEqual([]);

    // 0.2.0 double-quote warning in bare-string form uses 0.2.0 field wording.
    const dq = load02(GOOGLE_02, {
      name: 'm',
      datasets: [{
        name: 't',
        source: bqTable('t'),
        primary_key: ['x'],
        fields: [{ name: 'f', expression: '"x"' }],
      }],
    });
    expect(dq.warnings).toContain(
      `field 't.f': BigQuery reads "x" in its 'ANSI_SQL' expression as text; ` +
      "if you meant a column or a field, give it a 'BIGQUERY' expression that names a column alone, " +
      'in backticks if it needs quoting, and a field of the entity whose fields list holds this ' +
      "expression as '<entity>.<field>'",
    );

    // 0.2.0 blank/comment bare string offers removing expression to leave unbound.
    for (const bad of ['""', '"  "', '"-- todo"', '"# todo"']) {
      expect(() => loadModels(
        `version: "${GOOGLE_02}"\nsemantic_model:\n  - name: m\n    entities:\n      - name: orders\n` +
        `        source: ${bqTable('orders')}\n        primary_key: [id]\n        fields: [{name: notes, expression: ${bad}}]\n`,
      )).toThrow("write the field's SQL, or remove 'expression' to leave the field unbound");
    }

    // 0.2.0 vanilla rejects bare strings with a dialects: hint (even when blank).
    for (const raw of ['o_id', '']) {
      expect(() => load02(VANILLA_02, {
        name: 'm',
        datasets: [{ name: 'orders', source: bqTable('orders'), primary_key: ['id'], fields: [{ name: 'id', expression: raw }] }],
      })).toThrow(/dialects:\n\s+- dialect: ANSI_SQL/);
    }
    expect(() => load02(VANILLA_02, {
      ...base02(),
      metrics: [{ name: 'total', expression: 'SUM(orders.id)' }],
    })).toThrow(/dialects:\n\s+- dialect: ANSI_SQL\n\s+expression: "SUM\(orders\.id\)"/);

    // 0.2.0 dialects accepts OSSIE_SQL_2026 and uses exact-case quoting hint.
    const ossie = load02(GOOGLE_02, {
      ...base02(),
      metrics: [{ name: 'order_count', expression: expr02('SUM(Order.amount)', 'OSSIE_SQL_2026') }],
    });
    expect(ossie.warnings).toContain(
      "metric 'order_count': expression could not be parsed; entity inference was " +
      "skipped (set 'entity' on the metric, or double-quote a reserved qualifier, such as \"Order\".amount)",
    );
  });

  test02('entity qualifier-only and inherited qualifier-only field expressions are rejected in 0.2.0.dev0', () => {
    for (const qualifier of ['orders.', 'orders. /* todo */', '`orders`.']) {
      expect(() => load02(GOOGLE_02, {
        name: 'shop',
        entities: [{
          name: 'orders',
          source: bqTable('orders'),
          primary_key: ['id'],
          fields: [{ name: 'notes', expression: qualifier }],
        }],
      })).toThrow("field 'orders.notes': 'expression' is only the qualifier 'orders.'");
    }
    for (const [dialect, text] of [['POSTGRES', 'orders.'], ['MYSQL', '# todo\norders.']]) {
      expect(() => load02(GOOGLE_02, {
        name: 'shop',
        entities: [{
          name: 'orders',
          source: bqTable('orders'),
          primary_key: ['id'],
          fields: [{ name: 'notes', expression: expr02(text, dialect) }],
        }],
      })).toThrow(`field 'orders.notes': the ${dialect} entry of 'expression' is only the qualifier 'orders.'`);
    }

    // A 0.2.0 block profile also rejects a qualifier-only field binding.
    const qualProfile = { name: 'prod', entities: [{ name: 'orders', fields: [{ name: 'id', expression: 'orders.' }] }] };
    expect(() => load02(VANILLA_02, base02({ custom_extensions: [google02({ profiles: [qualProfile] })] })))
      .toThrow("model 'm': profile 'prod': entity 'orders': field 'id': 'expression' is only the qualifier 'orders.'; write the field's SQL");

    // Inherited qualifier-only check runs for both native extends and vanilla GOOGLE block extends.
    for (const [version, word] of [[GOOGLE_02, 'entity'], [VANILLA_02, 'dataset']] as const) {
      const child = {
        name: 'orders',
        source: bqTable('orders'),
        primary_key: ['id'],
        fields: [{ name: 'id', expression: expr02('id') }],
        ...(version === GOOGLE_02 ?
          { extends: ['base'] } :
          { custom_extensions: [google02({ extends: ['base'] })] }),
      };
      expect(() => load02(version, {
        name: 'shop',
        datasets: [
          {
            name: 'base',
            source: bqTable('base'),
            primary_key: ['id'],
            fields: [
              { name: 'id', expression: expr02('id') },
              { name: 'notes', expression: expr02('base.orders.') },
            ],
          },
          child,
        ],
      })).toThrow(
        `model 'shop': ${word} 'orders' inherits field 'notes': read on 'orders', ` +
        "the BIGQUERY entry of 'expression' is only the qualifier 'orders.'; write the field's SQL",
      );
    }
  });

  test02('custom_extensions JSON-string validation, duplicate JSON keys, deploymentTargets example, and Google-flavor message', () => {
    for (const data of ['{not json', '[]', '"x"', 'null']) {
      expect(() => load02(VANILLA_02, base02({ custom_extensions: [google02(data)] })))
        .toThrow("model 'm': the 'data' of a GOOGLE custom_extensions block must be a JSON object.");
    }
    expect(() => load02(VANILLA_02, base02({
      metrics: [{
        name: 'order_count',
        expression: expr02('COUNT(*)'),
        custom_extensions: [google02('{"entity": "nope", "entity": "orders"}')],
      }],
    }))).toThrow("metric 'order_count': the 'data' of a GOOGLE custom_extensions block sets a key twice; set each key once.");

    expect(() => load02(VANILLA_02, base02({
      custom_extensions: [google02({ deploymentTargets: ['g'] })],
    }))).toThrow('{"deployments": [{"name": "default", "target": "<target>"}]}.');

    expect(() => load02(GOOGLE_02, base02({ custom_extensions: [google02({})] }))).toThrow(
      `model 'm': a 'GOOGLE' custom_extensions block is not accepted in a '${GOOGLE_02}' document. ` +
      'Everything it would carry is a native key in this flavor; write it as one.',
    );
  });

  test02('googleBlockProfiles 0.2.0.dev0 paths: listedProfiles, setsAProfilesKeyTwice, and semantic_model forms', () => {
    const PROD = { name: 'prod', entities: [{ name: 'orders', source: bqTable('orders', 'prod') }] };
    const doc = (exts: unknown) => JSON.stringify({
      version: VANILLA_02,
      semantic_model: [base02({ custom_extensions: exts })],
    });
    // listedProfiles accepts YAML mapping data and profiles beside vendor_name.
    for (const exts of [
      [{ vendor_name: 'GOOGLE', data: { profiles: [PROD] } }],
      [{ vendor_name: 'GOOGLE', profiles: [PROD] }],
      [{ vendor_name: 'GOOGLE', data: null, profiles: [PROD] }],
    ]) {
      expect(() => loadModels(doc(exts))).toThrow('custom_extensions');
      expect(googleBlockProfiles(doc(exts)).map(p => p.name)).toEqual(['prod']);
    }
    const dupOther = doc([google02(`{"x": 1, "profiles": ${JSON.stringify([PROD])}, "x": 2}`)]);
    expect(() => loadModels(dupOther)).toThrow("model 'm'");
    expect(googleBlockProfiles(dupOther).map(p => p.name)).toEqual(['prod']);
    // Non-object JSON data throws in valid-shape 0.2.0 block.
    expect(() => googleBlockProfiles(doc([google02('[]')])))
      .toThrow("model 'm': the 'data' of a GOOGLE custom_extensions block must be a JSON object.");
    // setsAProfilesKeyTwice rejects duplicate profiles or duplicate keys inside profiles.
    for (const data of [
      `{"profiles": ${JSON.stringify([PROD])}, "profiles": []}`,
      '{"profiles": [{"name": "prod", "name": "dev"}]}',
    ]) {
      for (const block of [google02(data), { ...google02(data), note: 'x' }]) {
        expect(() => googleBlockProfiles(doc([block])))
          .toThrow("model 'm': the 'data' of a GOOGLE custom_extensions block sets a key twice");
      }
      const pastYaml = `version: "${VANILLA_02}"\nsemantic_model:\n  - name: m\n    description: a\n    description: b\n` +
        `    custom_extensions:\n      - vendor_name: GOOGLE\n        data: '${data}'\n`;
      expect(() => googleBlockProfiles(pastYaml))
        .toThrow('Semantic model load error: could not parse input: Map keys must be unique');
    }
    // Single-mapping semantic_model loads profiles; repeated semantic_model throws YAML error.
    const singleMap = JSON.stringify({
      version: VANILLA_02,
      semantic_model: { name: 'm', custom_extensions: [google02({ profiles: [PROD] })] },
    });
    expect(googleBlockProfiles(singleMap).map(p => p.name)).toEqual(['prod']);
    const repeated = `version: "${VANILLA_02}"\nsemantic_model: []\nsemantic_model: []\n`;
    expect(() => googleBlockProfiles(repeated))
      .toThrow('Semantic model load error: could not parse input: Map keys must be unique');
  });

  test02('0.2.0.dev0 refuses display_name and extended_metadata and keeps 300/500 name limits', () => {
    for (const version of [GOOGLE_02, VANILLA_02]) {
      for (const extra of [{ display_name: 'Order ID' }, { extended_metadata: { hidden: true } }]) {
        const key = Object.keys(extra)[0];
        expect(() => load02(version, {
          name: 'sales',
          datasets: [{
            name: 'orders', source: bqTable('orders'), primary_key: ['id'],
            fields: [{ name: 'id', expression: expr02('id', 'ANSI_SQL'), ...extra }],
          }],
        })).toThrow(`unknown key '${key}'; it takes 'name', 'expression', 'datatype', 'description', 'label', 'dimension', 'ai_context' and 'custom_extensions'`);
        expect(() => load02(version, {
          ...base02(),
          metrics: [{ name: 'order_count', expression: expr02('COUNT(orders.id)', 'ANSI_SQL'), ...extra }],
        })).toThrow(`unknown key '${key}'`);
      }
    }
    // 0.2.0 Google flavor reports 'a string or a mapping' on mistyped expression.
    expect(() => load02(GOOGLE_02, {
      ...base02(),
      metrics: [{ name: 'n', expression: 5 }],
    })).toThrow("metric 'n': 'expression' is 5; it takes a string or a mapping");
    // 0.2.0 keeps 500-char entity and 300-char field limits.
    expect(load02(GOOGLE_02, {
      name: 'm',
      entities: [{
        name: 'e'.repeat(500), source: bqTable('t'), primary_key: ['id'],
        fields: [{ name: 'f'.repeat(300), expression: 'f' }],
      }],
    }).models).toHaveLength(1);
    expect(() => load02(GOOGLE_02, {
      name: 'm',
      entities: [{ name: 'e'.repeat(501), source: bqTable('t'), fields: [] }],
    })).toThrow('is 501 characters long; names may be at most 500 characters.');
    expect(() => load02(GOOGLE_02, {
      name: 'm',
      entities: [{ name: 'e', source: bqTable('t'), fields: [{ name: 'f'.repeat(301), expression: 'f' }] }],
    })).toThrow('is 301 characters long; names may be at most 300 characters.');
  });
});
