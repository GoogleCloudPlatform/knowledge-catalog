import {describe, expect, test} from 'bun:test';

import * as dataplex from '../../../src/libts/gcp/dataplex';
import {
  QUERY_FACET_ASPECT_KEY,
  QUERY_FACET_ENTRY_TYPE,
  QUERY_TEMPLATE_ASPECT_KEY,
  QUERY_TEMPLATE_ENTRY_TYPE,
  VALUE_SEARCH_ASPECT_KEY,
  VALUE_SEARCH_ENTRY_TYPE,
} from '../../../src/libts/okf/catalog_residue';
import {
  formatQueryContextIssues,
  validateQueryContextEntries,
} from '../../../src/libts/okf/query_context_validator';

const GROUP = 'projects/p/locations/us-central1/entryGroups/cs';

function qt(id: string, data: Record<string, unknown>, description = 'Count orders by country'): dataplex.Entry {
  return {
    name: `${GROUP}/entries/queries/templates/${id}`,
    entryType: QUERY_TEMPLATE_ENTRY_TYPE,
    entrySource: description ? {displayName: id, description} : {displayName: id},
    aspects: {[QUERY_TEMPLATE_ASPECT_KEY]: {data}},
  };
}

function qf(id: string, data: Record<string, unknown>, description = 'Filter orders by status'): dataplex.Entry {
  return {
    name: `${GROUP}/entries/queries/facets/${id}`,
    entryType: QUERY_FACET_ENTRY_TYPE,
    entrySource: description ? {displayName: id, description} : {displayName: id},
    aspects: {[QUERY_FACET_ASPECT_KEY]: {data}},
  };
}

function vs(id: string, data: Record<string, unknown>, description = 'Lookup customer country'): dataplex.Entry {
  return {
    name: `${GROUP}/entries/queries/value-searches/${id}`,
    entryType: VALUE_SEARCH_ENTRY_TYPE,
    entrySource: description ? {displayName: id, description} : {displayName: id},
    aspects: {[VALUE_SEARCH_ASPECT_KEY]: {data}},
  };
}

describe('validateQueryContextEntries', () => {
  test('accepts valid template, facet, and value-search entries across dialects', () => {
    const entries: dataplex.Entry[] = [
      qt('pg-tpl', {
        query: 'SELECT COUNT(*) FROM orders WHERE country = $1 AND status = $2 -- $3 in comment',
        nlQuery: 'How many shipped orders from Germany?',
        intent: 'Count orders from $1 with status $2',
        sourceType: 'CLOUD_SQL',
        sourceDialect: 'POSTGRESQL',
        sources: [
          '//cloudsql.googleapis.com/projects/p/locations/us-central1/instances/i/databases/d/schemas/public/tables/orders',
        ],
        parameters: [
          {name: '$1', type: 'STRING', dataType: 'VARCHAR', sampleValues: ['Germany']},
          {name: '2', type: 'STRING', sampleValues: ['shipped']},
        ],
      }),
      qt('bq-tpl', {
        query: 'SELECT COUNT(*) FROM `p.d.orders` WHERE country IN UNNEST(@countries) AND total >= @min_amt',
        nlQuery: 'How many orders from US or CA above 100?',
        intent: 'Count orders from @countries with total at least @min_amt',
        sourceType: 'BIGQUERY',
        sources: ['//bigquery.googleapis.com/projects/p/datasets/d/tables/orders'],
        parameters: [
          {name: '@Countries', type: 'STRING', dataType: 'ARRAY<STRING>', sampleValues: ['["US", "CA"]']},
          {name: 'min_amt', type: 'NUMBER', dataType: 'INT64', sampleValues: ['100']},
        ],
      }),
      qt('mysql-tpl', {
        query: 'SELECT COUNT(*) FROM orders WHERE status = ?',
        nlQuery: 'How many shipped orders?',
        intent: 'How many orders have status ??',
        sourceType: 'CLOUD_SQL',
        sourceDialect: 'MYSQL',
        sources: [
          '//cloudsql.googleapis.com/projects/p/locations/us-central1/instances/i/databases/d/tables/orders',
        ],
        parameters: [{name: 'status', type: 'STRING', sampleValues: ['shipped']}],
      }),
      qt('mql-tpl', {
        query: '{"collection": "orders", "pipeline": [{"$match": {"country": "$1"}}]}',
        nlQuery: 'Orders from Germany',
        intent: 'Find orders from $1',
        sourceType: 'FIRESTORE',
        sources: ['//firestore.googleapis.com/projects/p/databases/(default)/collectionGroups/orders'],
        parameters: [{name: '$1', type: 'STRING', sampleValues: ['Germany']}],
      }),
      qf('pg-facet', {
        querySnippet: "orders.meta ?| array['vip'] AND orders.status = $1",
        intent: 'Orders with vip metadata and status $1',
        exampleIntent: 'Orders with vip metadata and status shipped',
        sourceType: 'ALLOYDB',
        sources: [
          '//alloydb.googleapis.com/projects/p/locations/us-central1/clusters/c/databases/d/schemas/public/tables/orders',
        ],
        parameters: [{name: '$1', type: 'STRING', sampleValues: ['shipped']}],
      }),
      vs('pg-vs', {
        query: "SELECT DISTINCT country FROM customers WHERE country ILIKE '%' || $value || '%'",
        targets: ['customers.country'],
        conceptType: 'Country',
        sourceType: 'CLOUD_SQL',
        sourceDialect: 'POSTGRESQL',
      }),
    ];

    expect(validateQueryContextEntries(entries)).toEqual([]);
  });

  test('enforces Crema placeholder rules: mixing, non-contiguous $N, quoted placeholder, SQL/intent mismatch, and $value in value-search', () => {
    const mixed = validateQueryContextEntries([
      qt('mix', {
        query: 'SELECT * FROM orders WHERE a = $1 AND b = ?',
        nlQuery: 'orders',
        intent: 'orders with $1 and ?',
        sourceType: 'CLOUD_SQL',
        sourceDialect: 'SQL_SERVER',
        parameters: [
          {name: 'a', type: 'STRING', sampleValues: ['x']},
          {name: 'b', type: 'STRING', sampleValues: ['y']},
        ],
      }),
    ]);
    expect(mixed.some((i) => i.message.includes('cannot mix placeholder styles'))).toBe(true);

    const gap = validateQueryContextEntries([
      qt('gap', {
        query: 'SELECT * FROM orders WHERE a = $1 AND b = $3',
        nlQuery: 'orders',
        intent: 'orders with $1 and $3',
        sourceType: 'ALLOYDB',
        parameters: [
          {name: 'a', type: 'STRING', sampleValues: ['x']},
          {name: 'b', type: 'STRING', sampleValues: ['y']},
        ],
      }),
    ]);
    expect(gap.some((i) => i.message.includes('contiguously from $1'))).toBe(true);

    const quoted = validateQueryContextEntries([
      qt('quoted', {
        query: "SELECT * FROM orders WHERE a = '$1'",
        nlQuery: 'orders',
        intent: 'orders with $1',
        sourceType: 'ALLOYDB',
        parameters: [{name: 'a', type: 'STRING', sampleValues: ['x']}],
      }),
    ]);
    expect(quoted.some((i) => i.message.includes('inside single quotes'))).toBe(true);

    const mismatch = validateQueryContextEntries([
      qf('mismatch', {
        querySnippet: 'orders.status = $1',
        intent: 'Orders with status $2',
        sourceType: 'ALLOYDB',
        parameters: [{name: 'status', type: 'STRING', sampleValues: ['open']}],
      }),
    ]);
    expect(mismatch.some((i) => i.message.includes('do not match placeholders'))).toBe(true);

    const missingValue = validateQueryContextEntries([
      vs('no-val', {
        query: 'SELECT DISTINCT country FROM customers -- $value only in comment',
        targets: ['customers.country'],
        conceptType: 'Country',
        sourceType: 'ALLOYDB',
      }),
    ]);
    expect(missingValue.some((i) => i.message.includes('must reference the $value'))).toBe(true);
  });

  test('enforces Facade Layer 1 read-only guard and AlloyDB PSV / Firestore MQL restrictions', () => {
    const dml = validateQueryContextEntries([
      qt('del', {
        query: 'DELETE FROM orders WHERE id = 1',
        nlQuery: 'delete order 1',
        intent: 'delete order 1',
        sourceType: 'ALLOYDB',
      }),
    ]);
    expect(dml.some((i) => i.message.includes('read-only statement'))).toBe(true);
    expect(dml.some((i) => i.message.includes('DDL/DML'))).toBe(true);

    const multi = validateQueryContextEntries([
      qt('multi', {
        query: 'SELECT 1; DROP TABLE orders',
        nlQuery: 'one',
        intent: 'one',
        sourceType: 'BIGQUERY',
      }),
    ]);
    expect(multi.some((i) => i.message.includes('multi-statement'))).toBe(true);
    expect(multi.some((i) => i.message.includes('DDL/DML'))).toBe(true);

    const psv = validateQueryContextEntries([
      qt('psv', {
        query: "SELECT * FROM parameterized_views.execute_parameterized_query('v', '{}')",
        nlQuery: 'psv',
        intent: 'psv',
        sourceType: 'ALLOYDB',
      }),
    ]);
    expect(psv.some((i) => i.message.includes('execute_parameterized_query'))).toBe(true);

    const mqlOut = validateQueryContextEntries([
      qt('mql-out', {
        query: '{"collection": "orders", "pipeline": [{"$out": "leaked"}]}',
        nlQuery: 'export',
        intent: 'export',
        sourceType: 'FIRESTORE',
      }),
    ]);
    expect(mqlOut.some((i) => i.message.includes('$out'))).toBe(true);
  });

  test('enforces dialect placeholder policy, multi-dialect sourceDialect, canonical sources[] URIs, and array sampleValues', () => {
    const issues = validateQueryContextEntries([
      qt('bad-spanner', {
        query: 'SELECT * FROM orders WHERE country = $1',
        nlQuery: 'orders in $1',
        intent: 'orders in $1',
        sourceType: 'SPANNER',
        sources: ['orders'],
        parameters: [{name: 'country', type: 'STRING', dataType: 'ARRAY<STRING>', sampleValues: ['Germany']}],
      }, ''),
    ]);
    const text = formatQueryContextIssues(issues);
    expect(text).toContain('sourceDialect is required');
    expect(text).toContain('invalid source URI');
    expect(text).toContain('description (manifest) is required');
    expect(text).toContain('nlQuery must not contain parameter placeholders');
    expect(text).toContain('encoded as JSON arrays');

    const wrongDialectPh = validateQueryContextEntries([
      qt('bq-dollar', {
        query: 'SELECT * FROM t WHERE x = $1',
        nlQuery: 'rows',
        intent: 'rows for $1',
        sourceType: 'BIGQUERY',
        parameters: [{name: 'x', type: 'STRING', sampleValues: ['a']}],
      }),
    ]);
    expect(wrongDialectPh.some((i) => i.message.includes('GOOGLE_SQL requires named @param'))).toBe(true);
  });

  test('detects cross-file duplicate queries across templates, facets, and value searches', () => {
    const issues = validateQueryContextEntries([
      qt('t1', {
        query: 'SELECT COUNT(*) FROM orders',
        nlQuery: 'How many orders?',
        intent: 'Count orders',
        sourceType: 'BIGQUERY',
      }),
      qt('t2', {
        query: '  select   count(*)   from orders ',
        nlQuery: 'Total order count?',
        intent: 'Total order count',
        sourceType: 'BIGQUERY',
      }),
      vs('v1', {
        query: 'SELECT DISTINCT country FROM customers WHERE country = $value',
        targets: ['customers.country'],
        conceptType: 'Country',
        sourceType: 'ALLOYDB',
      }),
      vs('v2', {
        query: 'SELECT DISTINCT country FROM customers WHERE country = $value',
        targets: ['customers.country'],
        conceptType: 'Country',
        sourceType: 'ALLOYDB',
      }),
    ]);
    expect(issues.some((i) => i.entryId.endsWith('/t2') && i.message.includes('duplicate query-template'))).toBe(true);
    expect(issues.some((i) => i.entryId.endsWith('/v2') && i.message.includes('duplicate value-search'))).toBe(true);
  });

  test('normalizes @param names case-insensitively and enforces $N parameter name parity and uniqueness (QueryData sqlbind parity)', () => {
    // 1. Named @param: accepts both "@city" and "city" (and case-insensitive "@Created_Date"), rejects duplicates ["city", "@city"].
    const namedOk = validateQueryContextEntries([
      qt('named-at', {
        query: 'SELECT * FROM orders WHERE city = @city AND created_date >= @created_date',
        nlQuery: 'Orders in Paris since Jan 2025',
        intent: 'Orders in @city since @created_date',
        sourceType: 'BIGQUERY',
        parameters: [
          {name: '@city', type: 'STRING', sampleValues: ['Paris']},
          {name: 'Created_Date', type: 'DATETIME', sampleValues: ['2025-01-01']},
        ],
      }),
    ]);
    expect(namedOk).toEqual([]);

    const namedDup = validateQueryContextEntries([
      qt('named-dup', {
        query: 'SELECT * FROM orders WHERE city = @city AND region = @region',
        nlQuery: 'Orders in Paris EMEA',
        intent: 'Orders in @city @region',
        sourceType: 'BIGQUERY',
        parameters: [
          {name: 'city', type: 'STRING', sampleValues: ['Paris']},
          {name: '@city', type: 'STRING', sampleValues: ['Lyon']},
        ],
      }),
    ]);
    expect(namedDup.some((i) => i.message.includes('duplicate parameter name'))).toBe(true);
    expect(namedDup.some((i) => i.message.includes('do not match declared parameter names'))).toBe(true);

    // 2. Numbered $N: accepts "$1" and "1", rejects non-numeric "country", rejects duplicate ["$1", "1"], rejects wrong number "$2".
    const numBadName = validateQueryContextEntries([
      qt('num-bad-name', {
        query: 'SELECT COUNT(*) FROM orders WHERE country = $1',
        nlQuery: 'Orders from Germany',
        intent: 'Orders from $1',
        sourceType: 'ALLOYDB',
        parameters: [{name: 'country', type: 'STRING', sampleValues: ['Germany']}],
      }),
    ]);
    expect(numBadName.some((i) => i.message.includes('must match a numbered placeholder'))).toBe(true);

    const numDup = validateQueryContextEntries([
      qt('num-dup', {
        query: 'SELECT COUNT(*) FROM orders WHERE country = $1 AND status = $2',
        nlQuery: 'Shipped orders from Germany',
        intent: 'Orders from $1 with status $2',
        sourceType: 'ALLOYDB',
        parameters: [
          {name: '$1', type: 'STRING', sampleValues: ['Germany']},
          {name: '1', type: 'STRING', sampleValues: ['shipped']},
        ],
      }),
    ]);
    expect(numDup.some((i) => i.message.includes('duplicate numbered parameter name'))).toBe(true);
    expect(numDup.some((i) => i.message.includes('numbered placeholders ($1, $2) do not match'))).toBe(true);

    const numWrongIdx = validateQueryContextEntries([
      qf('num-wrong-idx', {
        querySnippet: 'orders.status = $1',
        intent: 'Orders with status $1',
        sourceType: 'ALLOYDB',
        parameters: [{name: '$2', type: 'STRING', sampleValues: ['shipped']}],
      }),
    ]);
    expect(numWrongIdx.some((i) => i.message.includes('numbered placeholders ($1) do not match declared parameter names ($2)'))).toBe(true);
  });
});
