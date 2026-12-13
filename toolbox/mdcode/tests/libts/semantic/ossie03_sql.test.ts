// Tests for 0.3.0 OSSIE_SQL_2026 validation (IGNORE/RESPECT NULLS,
// validateOssieSql, unsupported-construct warnings vs malformed syntax errors)
// and 0.3.0 key uniqueness / non-empty rules on model files and profiles.

import {beforeAll, describe, expect, test} from 'bun:test';

import {expressionProblems} from '../../../src/libts/semantic/expression_checks';
import {loadModels} from '../../../src/libts/semantic/loader';
import {parseOssie} from '../../../src/libts/semantic/ossie_parser';
import {ossieToBigQuery} from '../../../src/libts/semantic/ossie_translate';
import {applyProfile, loadProfileFile, validateProfileCompleteness} from '../../../src/libts/semantic/resolve_profiles';
import {loadSqlEngine, validateOssieSql} from '../../../src/libts/semantic/sql_parser';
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
  test('parses inside args, after star, on POSITION, and postfix after FILTER/WITHIN GROUP before OVER', () => {
    for (const [sql, expected] of [
      ['FIRST_VALUE(x IGNORE NULLS)', 'IGNORE'],
      ['LAG(x, 1 RESPECT NULLS)', 'RESPECT'],
      ['LAG(x IGNORE NULLS, 1) OVER (ORDER BY y)', 'IGNORE'],
      ['COUNT(* IGNORE NULLS)', 'IGNORE'],
      ['ARRAY_AGG(x IGNORE NULLS)', 'IGNORE'],
      ['FIRST_VALUE(x) IGNORE NULLS OVER (ORDER BY y)', 'IGNORE'],
      ['LAST_VALUE(x) RESPECT NULLS OVER (PARTITION BY a ORDER BY y)', 'RESPECT'],
      ['FIRST_VALUE(x) FILTER (WHERE y > 0) IGNORE NULLS OVER (ORDER BY z)', 'IGNORE'],
      ['PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY x) IGNORE NULLS', 'IGNORE'],
      ['POSITION(a IN b) IGNORE NULLS', 'IGNORE'],
    ] as const) {
      const res = parseOssie(sql);
      expect('tree' in res).toBe(true);
      if ('tree' in res && (res.tree.kind === 'functionCall' || res.tree.kind === 'position')) {
        expect(res.tree.nullTreatment).toBe(expected);
      }
    }
    // Apache Ossie rejects IGNORE NULLS before FILTER or WITHIN GROUP.
    expect('error' in parseOssie('FIRST_VALUE(x) IGNORE NULLS FILTER (WHERE y > 0) OVER (ORDER BY z)')).toBe(true);
    expect('error' in parseOssie('PERCENTILE_CONT(0.5) IGNORE NULLS WITHIN GROUP (ORDER BY x) OVER ()')).toBe(true);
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
    for (const sql of [
      'FIRST_VALUE(x IGNORE NULLS) OVER (ORDER BY y)',
      'FIRST_VALUE(x) RESPECT NULLS OVER (ORDER BY y)',
      'POSITION(a IN b) IGNORE NULLS',
      'LAG(x, ABS(-1 IGNORE NULLS)) OVER (ORDER BY y)',
    ]) {
      expect('error' in ossieToBigQuery(sql)).toBe(true);
    }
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
      const vf = validateOssieSql(sql, {isField: true});
      expect('error' in vf && vf.error.includes('define the aggregation as a metric instead')).toBe(true);
      const vm = validateOssieSql(sql, {isField: false});
      expect('error' in vm && vm.error.includes('remove the METRIC wrapper')).toBe(true);
    }
    const nestedMetric = validateOssieSql('SUM(METRIC(m))', {isField: false});
    expect('error' in nestedMetric && nestedMetric.error.includes('METRIC')).toBe(true);
    expect(() => loadModels(modelWith([], [{name: 'bad', expression: {sql: 'METRIC(m)'}}]))).toThrow('METRIC');
    expect(() => loadModels(modelWith([], [{name: 'bad', expression: {sql: 'ROW_NUMBER()'}}]))).toThrow('OVER');
    expect(() => loadProfileFile(
        `name: prod\nentities:\n  - name: orders\n    source: ${BQ_TABLE}\n    fields: [{name: f, expression: {sql: "SUM(x)"}}]\n`,
        'prod')).toThrow('aggregate function SUM');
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
      'HLL(x)', 'HASH_AGG(x)', 'APPROX_TOP_SUM(x, y, 5)',
      'SUM(SUM(x)) OVER ()',
    ]) {
      expect('error' in validateOssieSql(sql, {isField: true})).toBe(true);
    }
    expect('ok' in validateOssieSql('SUM(x) OVER (PARTITION BY y)', {isField: true})).toBe(true);
    expect('ok' in validateOssieSql('AGG(orders.rev)', {isField: false})).toBe(true);
    expect('ok' in validateOssieSql('interval', {isField: true})).toBe(true);
    expect('error' in validateOssieSql('interval + 1', {isField: true})).toBe(true);
    expect(withOssie03('0', () => 'ok' in validateOssieSql('FIRST_VALUE(x IGNORE NULLS) OVER (ORDER BY y)', {isField: true}))).toBe(true);
  });

  test('warns on valid SQL outside ossie_parser and refuses malformed or forbidden SQL', () => {
    for (const sql of [
      'x IN (SELECT 1)',
      'EXISTS (SELECT 1)',
      '(SELECT 1)',
      'x = ANY (SELECT 1)',
      'SAFE_CAST(x AS INT64)',
      'SAFE_CAST(escape AS INT64)',
      'escape & 1',
      'escape IS TRUE',
      'CAST(x AS DOUBLE PRECISION)',
      'CAST(tags AS ARRAY<INT64>)',
      'CAST(x AS STRUCT<a INT, b STRING>)',
      'CAST(x AS MAP<STRING, INT>)',
      'CAST(x AS INT ARRAY)',
      'SUBSTRING(x FROM 1)',
      'SUBSTRING(x FOR 3)',
      "TRIM(LEADING ' ' FROM x)",
      "OVERLAY(a PLACING b FROM 2)",
      "x SIMILAR TO 'a'",
      "name NOT SIMILAR TO 'a%'",
      "name RLIKE '^a'",
      "name NOT RLIKE '^a'",
      "name REGEXP '^a'",
      '1 DIV 2',
      'a & b',
      '~a',
      "'a' 'b'",
      "ts AT TIME ZONE 'UTC'",
      'SUM(x) OVER (ORDER BY y GROUPS 1 PRECEDING)',
      'SUM(x) OVER w',
      '(a, b) IN ((1, 2), (3, 4))',
      '(a, b) = (1, 2)',
      'a = b = c',
      'a = b IS NULL',
      'x IN (a = 1, b = 2)',
      'o_id;',
      'o_id;;',
      'CURRENT_TIMESTAMP(6)',
      'x BETWEEN SYMMETRIC 1 AND 10',
      'STRUCT(1 AS a, 2 AS b)',
      'NET.HOST(url)',
      'x <=> y',
      "x -> 'a'",
      "x ->> 'a'",
      'EXTRACT(WEEK(MONDAY) FROM ts)',
      'FIRST_VALUE(x) FILTER (WHERE y IS TRUE) IGNORE NULLS OVER (ORDER BY z)',
      'FIRST_VALUE(x) FILTER (WHERE y & 1 = 0) IGNORE NULLS OVER (ORDER BY z)',
      'POSITION(a IN b) IGNORE NULLS OVER ()',
      '(SELECT SUM(y) FROM t)',
      '(SELECT 1 FROM t WHERE SUM(y) > 0)',
      '-- leading\nSAFE_CAST(x AS INT64)',
      '/* ok */ (a & b)',
      "COALESCE(SAFE_CAST(a AS STRING), 'without')",
      "TRIM(LEADING ' ' FROM without)",
      '(SAFE_CAST(x AS INT64) + without)',
      'COALESCE(a & b, "without")',
      '(WITH time AS (SELECT 1) SELECT 1 FROM time)',
    ]) {
      const v = validateOssieSql(sql, {isField: true});
      expect('warning' in v).toBe(true);
    }
    expect('ok' in validateOssieSql('x = NOT y', {isField: true})).toBe(true);
    // Unary NOT does not swallow lower-precedence '+' or '=' (F9a).
    const mulNot = parseOssie('a * NOT b + c', true);
    expect('tree' in mulNot && mulNot.tree.kind === 'additive').toBe(true);
    for (const sql of [
      "STRING_AGG(orders.id, ',' ORDER BY orders.id)",
      'ARRAY_AGG(orders.id ORDER BY orders.id)',
      'COUNT(ALL orders.id)',
      'COUNT(t.*)',
    ]) {
      expect('warning' in validateOssieSql(sql, {isField: false})).toBe(true);
    }

    for (const bad of [
      'SUM(', 'a + * b', 'SELECT x FROM t', 'a; b', '((a)',
      'x IS TRUE AND ', '(SELECT 1 +)', '(SELECT 1) +', '(SELECT 1) a b',
      '(SELECT * FROM)', '(SELECT * FROM t)', '1 DIV +', '1 & +', '~+',
      '1 << +', "x ~ 'a'", "a ~* 'b'", "a !~ 'b'", "a !~* 'b'", "TRIM(LEADING ' ' FROM )",
      'OVERLAY(a PLACING b FROM )', 'SAFE_CAST(x, y AS INT64)',
      'CAST(x AS TIMESTAMP WITH)', 'CAST(x AS TIMESTAMP WITHOUT)',
      'CAST(x AS TIMESTAMP WITH TIME)', 'CAST(x AS TIMESTAMP WITHOUT "ZONE")',
      'CAST(x AS STRUCT<a TIMESTAMP WITH>)', 'CAST(x AS TIMESTAMP WITH ZONE)',
      'CAST(x AS INT PRECISION)',
      'FIRST_VALUE(x) "IGNORE" NULLS OVER ()', 'FIRST_VALUE(x) IGNORE "NULLS" OVER ()',
      '(x) IGNORE NULLS OVER ()', 'NOT (x) IGNORE NULLS OVER ()',
      '(x) FILTER (WHERE y > 0) OVER ()',
      'NOT (x) FILTER (WHERE y > 0) IGNORE NULLS OVER ()',
      '(x) WITHIN GROUP (ORDER BY y) OVER ()',
      'CASE WHEN (x) IGNORE NULLS OVER () THEN 1 END',
      'FIRST_VALUE(x) IGNORE NULLS FILTER (WHERE y > 0) OVER (ORDER BY z)',
      'PERCENTILE_CONT(0.5) IGNORE NULLS WITHIN GROUP (ORDER BY x) OVER ()',
      'DISTINCT x', 'x, y',
      'SAFE_CAST(x AS INT64) +', 'x IS TRUE AND METRIC(m)',
      'METRIC(m) + (a & b)', 'x IN (SELECT 1) AND SUM(y)',
      '(SELECT 1) + AGG(x)', 'a & b + ROW_NUMBER()',
      '(SELECT INTERVAL x DAY)', 'x::INT', 'a[1]', "{'a': 1}",
      "x LIKE 'a%' ESCAPE '\\\\'", "x ILIKE 'a%' ESCAPE '!'",
      "x SIMILAR TO 'a%' ESCAPE '!'", 'x IN ()', 'COUNT(DISTINCT)',
      '*', 't.*', '@p', ':p', '?', "X'1F'", "E'abc'", "r'abc'", 'x MOD 2',
      '`col`', 'ALL x', "(a & b) /* unclosed",
      'CASE WHEN x > 0 THEN 1 ELSE 2 END MOD 2',
      "CASE WHEN x > 0 THEN 'a' ELSE 'b' END ~ 'a'",
      'SUM(x) OVER (PARTITION BY METRIC(m) ORDER BY a & b)',
      'SUM(x) OVER (ORDER BY ROW_NUMBER() GROUPS 1 PRECEDING)',
      'SUM(x) OVER (PARTITION BY SUM(y) ORDER BY z GROUPS 1 PRECEDING)',
      '(SELECT 1 FROM t WHERE METRIC(m) > 0)',
      '(SELECT 1 FROM t GROUP BY a HAVING METRIC(m) > 0)',
      '(SELECT 1 FROM t1 JOIN t2 ON METRIC(m) = t2.id)',
      '(SELECT 1 FROM t QUALIFY ROW_NUMBER() = 1)',
      '(SELECT 1 FROM t ORDER BY METRIC(m))',
      '(WITH cte AS (SELECT METRIC(m) FROM t) SELECT 1 FROM cte)',
      'JSON_OBJECTAGG(k VALUE v)', "LISTAGG(x, ',')", 'JSON_ARRAYAGG(x)',
      'BIT_AND(x)', 'BIT_AND(x) + (a & b)', 'EVERY(x)',
      'x + INTERVAL - 1', "DATE '2026-01-01' + INTERVAL + 1",
      '('.repeat(260) + 'x' + ')'.repeat(260),
    ]) {
      const v = validateOssieSql(bad, {isField: true});
      expect('error' in v).toBe(true);
    }
    expect('error' in validateOssieSql('STRING_AGG(x ORDER BY METRIC(m))', {isField: false})).toBe(true);
    expect('error' in validateOssieSql('METRIC(m)')).toBe(true);
    const bitErr = validateOssieSql('BIT_AND(x) + (a & b)', {isField: true});
    expect('error' in bitErr && bitErr.error.includes('BIT_AND')).toBe(true);
  });

  test('in-memory noSqlProblemOf does not duplicate inherited sql errors or append garbled advice', () => {
    const base = loadModels(modelWith([], [])).models[0];
    base.entities = [
      {
        name: 'Base', dataSource: 'p.d.b', authoredSource: BQ_TABLE, keys: ['id'],
        fields: [
          {name: 'id', sql: 'id', dialects: [{dialect: 'BIGQUERY', expression: 'id'}], expression: 'id'},
          {name: 'bad', sql: 'SUM(x)'},
        ],
      },
      {
        name: 'Child', extends: ['Base'], dataSource: 'p.d.c', authoredSource: BQ_TABLE, keys: ['id'],
        fields: [{name: 'id', sql: 'id', dialects: [{dialect: 'BIGQUERY', expression: 'id'}], expression: 'id'}],
      },
    ];
    base.metrics = [{name: 'm', entity: 'Base', sql: 'METRIC(x)'}];
    base.relationships = [{
      name: 'r', source: {entity: 'Base', columns: ['id']}, destination: {entity: 'Child', columns: ['id']},
      association: {dataSource: 'p.d.r', keys: ['id'], sourceColumns: ['id'], destinationColumns: ['id'], fields: [{name: 'edge_bad', sql: 'SUM(x)'}]},
    }];
    const probs = expressionProblems(base, 'retail.yaml').map(p => p.problem);
    const badProbs = probs.filter(p => p.includes('aggregate function SUM'));
    expect(badProbs).toHaveLength(2);
    expect(badProbs.every(p => !p.includes('inherits field') && !p.includes("write the field's SQL"))).toBe(true);
    const metricProbs = probs.filter(p => p.includes('METRIC'));
    expect(metricProbs).toHaveLength(1);
    expect(metricProbs[0]).not.toContain("write the metric's SQL");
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

    // A metric whose sole sql uses an unsupported construct gets one warning about it, which keeps the
    // entity inference advice.
    const soleMetric = loadModels(modelWith([], [
      {name: 'rev', expression: {sql: 'SUM(x IN (SELECT 1))'}},
    ]));
    expect(soleMetric.warnings.filter(w => w.includes("metric 'rev'") && !w.includes("no 'BIGQUERY'"))).toEqual([
      "metric 'rev': 'sql' uses SQL syntax that kcmd's Ossie parser cannot read yet; checks that need a parse " +
      'tree will skip it, and entity inference was skipped (set \'entity\' on the metric, or double-quote a ' +
      'reserved qualifier in upper case, such as "ORDER".amount)',
    ]);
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

  // A vanilla model whose GOOGLE block holds profile 'prod' binding 'orders' with `patch`.
  const vanillaWithProfile = (patch: object) => JSON.stringify({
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
        profiles: [{name: 'prod', entities: [{name: 'orders', source: BQ_TABLE, ...patch}]}],
      }),
    }],
  });
  const profileFile = (keys: string) =>
      `name: prod\nentities:\n  - name: orders\n    source: ${BQ_TABLE}\n${keys}`;
  const EMPTY_INNER = "entry 1 of 'unique_keys' is an empty list; list at least one field in it, or remove the entry";

  test('refuses duplicate entries (ASCII case-insensitive) in primary_key and unique_keys across model, profile file, and GOOGLE block', () => {
    expect(() => loadModels(modelWith([], [], {primary_key: ['id', 'id']})))
        .toThrow("duplicate entry 'id'");
    expect(() => loadModels(modelWith([], [], {primary_key: ['id', 'ID']})))
        .toThrow("case-insensitive collision with 'id'");
    expect(() => loadModels(modelWith([], [], {unique_keys: [['email', 'EMAIL']]})))
        .toThrow("case-insensitive collision with 'email'");

    expect(() => loadProfileFile(profileFile('    primary_key: [id, ID]\n'), 'prod'))
        .toThrow("case-insensitive collision with 'id'");
    expect(() => loadProfileFile(profileFile('    unique_keys: [[a, A]]\n'), 'prod'))
        .toThrow("case-insensitive collision with 'a'");
    expect(() => loadProfileFile(profileFile('    unique_keys: [[]]\n'), 'prod'))
        .toThrow(`profile 'prod': entity 'orders': ${EMPTY_INNER}`);

    // Non-ASCII pairs with ASCII casefold do not collide (ASCII folding only).
    expect(loadModels(modelWith([], [], {
      primary_key: ['ß', 'SS'], unique_keys: [['İ', 'i']],
    })).models).toHaveLength(1);

    // In-memory ProfileSpec enforces the same 0.3.0 key rules via profileStructureErrors.
    const baseModel = loadModels(modelWith([], [])).models[0];
    const inMemory = validateProfileCompleteness(baseModel, {
      name: 'prod',
      entities: [{name: 'orders', source: BQ_TABLE, primaryKey: ['id', 'ID'], uniqueKeys: [[], ['a', 'A']]}],
      relationships: [],
    });
    expect(inMemory.join('\n')).toContain("case-insensitive collision with 'id'");
    expect(inMemory).toContain(`profile 'prod': entity 'orders': ${EMPTY_INNER}`);

    // Vanilla GOOGLE block profile enforces the same rules with 'dataset' wording.
    for (const [patch, expected] of [
      [{primary_key: ['id', 'ID']}, "dataset 'orders' primary_key"],
      [{unique_keys: [[]]}, `dataset 'orders': ${EMPTY_INNER}`],
      [{unique_keys: [['a', 'A']]}, "dataset 'orders' unique_keys entry 1"],
    ] as const) {
      expect(() => loadModels(vanillaWithProfile(patch))).toThrow(expected);
    }
  });

  // A 0.3.0 profile leaves a key list out to take the model file's, and never states an empty one.
  const EMPTY_PK = "'primary_key' is an empty list; list at least one field, or leave 'primary_key' out to take the model file's";
  const EMPTY_UK = "'unique_keys' is an empty list; list at least one key, or leave 'unique_keys' out to take the model file's";
  for (const [name, read, expected] of [
    ['a profile file with primary_key: []',
     () => loadProfileFile(profileFile('    primary_key: []\n'), 'prod'),
     `profile 'prod': entity 'orders' ${EMPTY_PK}`],
    ['a profile file with unique_keys: []',
     () => loadProfileFile(profileFile('    unique_keys: []\n'), 'prod'),
     `profile 'prod': entity 'orders' ${EMPTY_UK}`],
    ['a GOOGLE block profile with primary_key: []',
     () => loadModels(vanillaWithProfile({primary_key: []})),
     `profile 'prod': dataset 'orders' ${EMPTY_PK}`],
    ['a GOOGLE block profile with unique_keys: []',
     () => loadModels(vanillaWithProfile({unique_keys: []})),
     `profile 'prod': dataset 'orders' ${EMPTY_UK}`],
  ] as const) {
    test(`refuses ${name}`, () => {
      expect(read).toThrow(expected);
    });
  }
  const inMemoryRows: Array<[string, {name: string; source: string; primaryKey?: string[]; uniqueKeys?: string[][]}, string]> = [
    ['primaryKey: []', {name: 'orders', source: BQ_TABLE, primaryKey: []},
     `profile 'prod': entity 'orders' ${EMPTY_PK}`],
    ['uniqueKeys: []', {name: 'orders', source: BQ_TABLE, uniqueKeys: []},
     `profile 'prod': entity 'orders' ${EMPTY_UK}`],
  ];
  for (const [name, entity, expected] of inMemoryRows) {
    test(`refuses an in-memory profile with ${name}`, () => {
      const baseModel = loadModels(modelWith([], [])).models[0];
      expect(validateProfileCompleteness(baseModel, {name: 'prod', entities: [entity], relationships: []}))
          .toContain(expected);
    });
  }

  test('a 0.2.0 profile file still takes an empty primary_key or unique_keys', () => {
    const cleared = withOssie03('0', () => loadProfileFile(
        profileFile('    primary_key: []\n    unique_keys: []\n'), 'prod'));
    expect(cleared.entities[0].primaryKey).toEqual([]);
    expect(cleared.entities[0].uniqueKeys).toEqual([]);
  });

  test('warns on duplicate unique_keys sets in any order or case, skipping primary_key', () => {
    const dup = loadModels(modelWith([], [], {
      primary_key: ['id'],
      unique_keys: [['id'], ['a', 'b'], ['B', 'A'], ['a\u0000b', 'c'], ['a', 'b\u0000c']],
    }));
    // unique_keys[0] == primary_key draws no warning; unique_keys[2] restates unique_keys[1];
    // embedded NUL bytes do not collide across entries 4 and 5.
    const ukWarns = dup.warnings.filter(w => w.includes('unique_keys'));
    expect(ukWarns).toEqual([
      "entity 'orders': unique_keys entry 3 (B, A) restates unique_keys entry 2; remove the duplicate.",
    ]);
  });
});
