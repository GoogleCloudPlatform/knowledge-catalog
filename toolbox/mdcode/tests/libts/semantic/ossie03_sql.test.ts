// Tests for 0.3.0 OSSIE_SQL_2026 validation (IGNORE/RESPECT NULLS,
// validateOssieSql, unsupported-construct warnings vs malformed syntax errors)
// and 0.3.0 key uniqueness / non-empty rules on model files and profiles.

import {beforeAll, describe, expect, test} from 'bun:test';

import {loadModels} from '../../../src/libts/semantic/loader';
import {parseOssie, validateOssieSql} from '../../../src/libts/semantic/ossie_parser';
import {ossieToBigQuery} from '../../../src/libts/semantic/ossie_translate';
import {applyProfile, loadProfileFile} from '../../../src/libts/semantic/resolve_profiles';
import {loadSqlEngine} from '../../../src/libts/semantic/sql_parser';
import {pinOssie03, withOssie03} from '../ossie03';

pinOssie03('1');
beforeAll(loadSqlEngine);

const BQ_TABLE = 'bigquery.googleapis.com/projects/p/datasets/d/tables/orders';

function modelWith(fields: object[], metrics: object[] = [], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: '0.3.0.dev0/google',
    name: 'retail',
    entities: [{
      name: 'orders',
      source: BQ_TABLE,
      primary_key: ['id'],
      fields: [{name: 'id', expression: {sql: 'o_id'}}, ...fields],
      ...extra,
    }],
    metrics,
  });
}

describe('0.3.0 IGNORE NULLS / RESPECT NULLS in ossie_parser', () => {
  test('parses inside args and postfix before OVER/FILTER/WITHIN GROUP', () => {
    for (const [sql, expected] of [
      ['FIRST_VALUE(x IGNORE NULLS)', 'IGNORE'],
      ['LAG(x, 1 RESPECT NULLS)', 'RESPECT'],
      ['ARRAY_AGG(x IGNORE NULLS)', 'IGNORE'],
      ['FIRST_VALUE(x) IGNORE NULLS OVER (ORDER BY y)', 'IGNORE'],
      ['LAST_VALUE(x) RESPECT NULLS OVER (PARTITION BY a ORDER BY y)', 'RESPECT'],
      ['ARRAY_AGG(x) IGNORE NULLS FILTER (WHERE x > 0)', 'IGNORE'],
    ] as const) {
      const res = parseOssie(sql);
      expect('tree' in res).toBe(true);
      if ('tree' in res && res.tree.kind === 'functionCall') {
        expect(res.tree.nullTreatment).toBe(expected);
      }
    }
  });

  test('keeps ignore and respect usable as column and function names', () => {
    expect('tree' in parseOssie('ignore + respect')).toBe(true);
    expect('tree' in parseOssie('ignore(x)')).toBe(true);
    expect('tree' in parseOssie('respect(a, b)')).toBe(true);
  });

  test('refuses zero-arg null treatment, duplicate null treatment, and flag-off syntax', () => {
    expect('error' in parseOssie('COUNT(IGNORE NULLS)')).toBe(true);
    expect('error' in parseOssie('FIRST_VALUE(x IGNORE NULLS) RESPECT NULLS')).toBe(true);
    expect(withOssie03('0', () => 'error' in parseOssie('FIRST_VALUE(x IGNORE NULLS)'))).toBe(true);
    expect(withOssie03('0', () => 'error' in parseOssie('FIRST_VALUE(x) IGNORE NULLS OVER (ORDER BY y)'))).toBe(true);
  });

  test('ossieToBigQuery refuses IGNORE/RESPECT NULLS instead of silently dropping it', () => {
    expect('error' in ossieToBigQuery('FIRST_VALUE(x IGNORE NULLS) OVER (ORDER BY y)')).toBe(true);
    expect('error' in ossieToBigQuery('FIRST_VALUE(x) RESPECT NULLS OVER (ORDER BY y)')).toBe(true);
  });
});

describe('0.3.0 validateOssieSql and loader integration', () => {
  test('accepts representative Apache Ossie 0.3.0 valid expressions', () => {
    const validField = [
      'o_id',
      '"O_ID"',
      'price * quantity',
      "CASE WHEN status = 'open' THEN 1 ELSE 0 END",
      'CAST(x AS DECIMAL(10, 2))',
      'DATE_TRUNC(month, created_at)',
      'EXTRACT(YEAR FROM created_at)',
      'SUM(amount) OVER (PARTITION BY customer_id ORDER BY created_at ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)',
      'ROW_NUMBER() OVER (PARTITION BY customer_id ORDER BY created_at)',
      'FIRST_VALUE(amount IGNORE NULLS) OVER (ORDER BY created_at)',
      'LAST_VALUE(amount) RESPECT NULLS OVER (ORDER BY created_at)',
      'x BETWEEN 1 AND 10',
      "name LIKE 'A%'",
      'x IS DISTINCT FROM y',
      'COALESCE(a, b, 0)',
    ];
    for (const sql of validField) {
      expect('ok' in validateOssieSql(sql, {isField: true})).toBe(true);
    }
    const validMetric = [
      'SUM(orders.amount)',
      'COUNT(*)',
      'COUNT(DISTINCT orders.id)',
      'SUM(orders.amount) FILTER (WHERE orders.id > 0)',
      'AGG(orders.rev)',
      'PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY orders.amount)',
    ];
    for (const sql of validMetric) {
      expect('ok' in validateOssieSql(sql, {isField: false})).toBe(true);
    }
  });

  test('refuses METRIC() in any case in both fields and metrics', () => {
    for (const sql of ['METRIC(m)', 'metric(m)', '"METRIC"(m)', 'COALESCE(METRIC(m), 0)']) {
      for (const isField of [true, false]) {
        const v = validateOssieSql(sql, {isField});
        expect('error' in v).toBe(true);
        if ('error' in v) expect(v.error).toContain('METRIC');
      }
    }
    const nestedMetric = validateOssieSql('SUM(METRIC(m))', {isField: false});
    expect('error' in nestedMetric && nestedMetric.error.includes('METRIC')).toBe(true);
  });

  test('refuses window functions without OVER in fields and metrics', () => {
    for (const sql of [
      'ROW_NUMBER()', 'RANK()', 'DENSE_RANK()', 'NTILE(4)',
      'LAG(x)', 'LEAD(x)', 'FIRST_VALUE(x)', 'LAST_VALUE(x)',
      'NTH_VALUE(x, 2)', 'PERCENT_RANK()', 'CUME_DIST()',
    ]) {
      for (const isField of [true, false]) {
        const v = validateOssieSql(sql, {isField});
        expect('error' in v).toBe(true);
        if ('error' in v) expect(v.error).toContain('OVER');
      }
    }
  });

  test('refuses AGG() and unwindowed or nested aggregates in fields, accepts windowed aggregates', () => {
    for (const sql of [
      'AGG(x)', 'agg(x)',
      'SUM(x)', 'COUNT(*)', 'AVG(x)', 'MIN(x)', 'MAX(x)',
      'ANY_VALUE(x)', 'ARRAY_AGG(x)', "STRING_AGG(x, ',')", 'STDDEV(x)',
      'SUM(SUM(x)) OVER ()',
    ]) {
      expect('error' in validateOssieSql(sql, {isField: true})).toBe(true);
    }
    expect('ok' in validateOssieSql('SUM(x) OVER (PARTITION BY y)', {isField: true})).toBe(true);
    expect('ok' in validateOssieSql('AGG(orders.rev)', {isField: false})).toBe(true);
  });

  test('warns on unsupported Ossie constructs and refuses malformed syntax', () => {
    for (const sql of [
      'x IN (SELECT 1)',
      'EXISTS (SELECT 1)',
      '(SELECT 1)',
      'x = ANY (SELECT 1)',
      'SAFE_CAST(x AS INT64)',
      'CAST(x AS DOUBLE PRECISION)',
      'SUBSTRING(x FROM 1)',
      "TRIM(LEADING ' ' FROM x)",
      "x SIMILAR TO 'a'",
      '1 DIV 2',
      'a & b',
      "'a' 'b'",
    ]) {
      const v = validateOssieSql(sql, {isField: true});
      expect('warning' in v).toBe(true);
    }

    for (const bad of ['SUM(', 'a + * b', 'SELECT x FROM t', 'a; b', '((a)']) {
      const v = validateOssieSql(bad, {isField: true});
      expect('error' in v).toBe(true);
    }
  });

  test('loader enforces sql errors and updates sql warnings on profile override', () => {
    expect(() => loadModels(modelWith([{name: 'bad', expression: {sql: 'SUM(x)'}}])))
        .toThrow('aggregate function');
    expect(() => loadModels(modelWith([{name: 'bad', expression: {sql: 'a + * b'}}])))
        .toThrow("field 'orders.bad'");

    const warned = loadModels(modelWith([{name: 'sub', expression: {sql: 'x IN (SELECT 1)'}}]));
    expect(warned.warnings.some(w => w.includes("field 'orders.sub': 'sql'"))).toBe(true);

    // Profile overriding the field with clean SQL clears the unsupported-construct warning.
    const cleanProfile = loadProfileFile(
        `name: prod\nentities:\n  - name: orders\n    source: ${BQ_TABLE}\n    fields:\n      - {name: sub, expression: {sql: o_sub}}\n`,
        'prod');
    const cleanWarnings: string[] = [];
    applyProfile(warned.models[0], cleanProfile, {warnings: cleanWarnings});
    expect(cleanWarnings.some(w => w.includes("field 'orders.sub': 'sql'"))).toBe(false);

    // Profile introducing an unsupported construct adds the warning.
    const base = loadModels(modelWith([{name: 'sub', expression: {sql: 'o_sub'}}]));
    const subProfile = loadProfileFile(
        `name: prod\nentities:\n  - name: orders\n    source: ${BQ_TABLE}\n    fields:\n      - {name: sub, expression: {sql: "x IN (SELECT 1)"}}\n`,
        'prod');
    const addedWarnings: string[] = [];
    applyProfile(base.models[0], subProfile, {warnings: addedWarnings});
    expect(addedWarnings.some(w => w.includes("field 'orders.sub': 'sql'"))).toBe(true);

    // Metric whose sole sql uses an unsupported construct suppresses duplicate parse warning.
    const soleMetric = loadModels(modelWith([], [
      {name: 'rev', expression: {sql: 'SUM(x IN (SELECT 1))'}},
    ]));
    expect(soleMetric.warnings.some(w => w.includes("metric 'rev': 'sql'"))).toBe(true);
    expect(soleMetric.warnings.some(w => w.includes('could not be parsed'))).toBe(false);

    // When a second dialect entry exists beside unreadable sql, parse advice names "ORDER".amount.
    const mixedMetric = loadModels(modelWith([], [{
      name: 'rev',
      expression: {
        sql: 'SUM(x IN (SELECT 1))',
        nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'COUNT(*)'}],
      },
    }]));
    expect(mixedMetric.warnings.some(w => w.includes('"ORDER".amount'))).toBe(true);
  });
});

describe('0.3.0 key uniqueness and non-empty rules', () => {
  test('refuses empty primary_key, empty unique_keys, and empty inner unique_keys on model files', () => {
    expect(() => loadModels(modelWith([], [], {primary_key: []}))).toThrow('is an empty list');
    expect(() => loadModels(modelWith([], [], {unique_keys: []}))).toThrow('is an empty list');
    expect(() => loadModels(modelWith([], [], {unique_keys: [[]]}))).toThrow('is an empty list');
  });

  test('refuses duplicate entries (ASCII case-insensitive) in primary_key and unique_keys across model, profile file, and GOOGLE block', () => {
    expect(() => loadModels(modelWith([], [], {primary_key: ['id', 'id']})))
        .toThrow("duplicate entry 'id'");
    expect(() => loadModels(modelWith([], [], {primary_key: ['id', 'ID']})))
        .toThrow("case-insensitive collision with 'id'");
    expect(() => loadModels(modelWith([], [], {unique_keys: [['email', 'EMAIL']]})))
        .toThrow("case-insensitive collision with 'email'");

    expect(() => loadProfileFile(
        `name: prod\nentities:\n  - name: orders\n    source: ${BQ_TABLE}\n    primary_key: [id, ID]\n`,
        'prod')).toThrow("case-insensitive collision with 'id'");
    expect(() => loadProfileFile(
        `name: prod\nentities:\n  - name: orders\n    source: ${BQ_TABLE}\n    unique_keys: [[a, A]]\n`,
        'prod')).toThrow("case-insensitive collision with 'a'");
    expect(() => loadProfileFile(
        `name: prod\nentities:\n  - name: orders\n    source: ${BQ_TABLE}\n    unique_keys: [[]]\n`,
        'prod')).toThrow("entry 1 lists no entry");

    // Profile may still clear primary_key or unique_keys with [].
    const cleared = loadProfileFile(
        `name: prod\nentities:\n  - name: orders\n    source: ${BQ_TABLE}\n    primary_key: []\n    unique_keys: []\n`,
        'prod');
    expect(cleared.entities[0].primaryKey).toEqual([]);
    expect(cleared.entities[0].uniqueKeys).toEqual([]);

    // Vanilla GOOGLE block profile enforces the same rule.
    expect(() => loadModels(JSON.stringify({
      version: '0.3.0.dev0',
      name: 'retail',
      datasets: [{
        name: 'orders',
        source: BQ_TABLE,
        primary_key: ['id'],
        fields: [{name: 'id', expression: {sql: 'o_id'}}],
      }],
      custom_extensions: [{
        vendor_name: 'GOOGLE',
        data: JSON.stringify({
          profiles: [{name: 'prod', entities: [{name: 'orders', source: BQ_TABLE, primary_key: ['id', 'ID']}]}],
        }),
      }],
    }))).toThrow("case-insensitive collision with 'id'");
  });

  test('warns on duplicate unique_keys sets in any order or case, skipping primary_key', () => {
    const dup = loadModels(modelWith([], [], {
      primary_key: ['id'],
      unique_keys: [['id'], ['a', 'b'], ['B', 'A']],
    }));
    // unique_keys[0] == primary_key draws no warning; unique_keys[2] restates unique_keys[1].
    const ukWarns = dup.warnings.filter(w => w.includes('unique_keys'));
    expect(ukWarns).toEqual([
      "entity 'orders': unique_keys entry 3 (B, A) restates unique_keys entry 2; remove the duplicate.",
    ]);
  });
});
