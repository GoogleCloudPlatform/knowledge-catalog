// Tests for 0.3.0 OSSIE_SQL_2026 validation (validateOssieSql, with kcmd's
// Ossie parser as the only reader of a 0.3.0 `sql`, the spec's rules on
// names, METRIC, AGG, window functions and aggregates, and the refusal on
// every load path) and 0.3.0 key uniqueness / non-empty rules on model files
// and profiles.

import {beforeAll, describe, expect, spyOn, test} from 'bun:test';

import {expressionProblems} from '../../../src/libts/semantic/expression_checks';
import {ProfileSpec} from '../../../src/libts/semantic/ir';
import {fromDocument, loadModels} from '../../../src/libts/semantic/loader';
import {ossieNodes, parseOssie, tokenizeOssie} from '../../../src/libts/semantic/ossie_parser';
import * as ossieParser from '../../../src/libts/semantic/ossie_parser';
import {ossieToBigQuery} from '../../../src/libts/semantic/ossie_translate';
import {applyProfile, loadProfileFile, validateProfileCompleteness} from '../../../src/libts/semantic/resolve_profiles';
import {changesInWords, loadSqlEngine, validateOssieSql} from '../../../src/libts/semantic/sql_parser';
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

// The refusal of a 0.3.0 `sql` kcmd's Ossie parser cannot read, which stops
// where `position` says.
const notOssie = (position: string) =>
    `'sql' is not OSSIE_SQL_2026 (${position}); write engine-specific SQL in a ` +
    `'nonportable_dialects' entry, such as BIGQUERY`;

// The refusal of a 0.3.0 `sql` with a name of more than 128 characters, which
// starts with `start`, its first 20 characters.
const longName = (start: string) =>
    `'sql' names '${start}...', which is longer than 128 characters; ` +
    `OSSIE_SQL_2026 names take at most 128`;

const SAFE_CAST_AT_13 = notOssie(`line 1, column 13: expected an operator, ',' or ')', found 'AS'`);

describe('0.3.0 sql is read as Ossie\'s grammar reads it', () => {
  // Null treatment is in neither the spec, the grammar nor Ossie's fixtures.
  test('refuses IGNORE NULLS and RESPECT NULLS wherever they stand', () => {
    for (const sql of [
      'FIRST_VALUE(x IGNORE NULLS)',
      'LAG(x, 1 RESPECT NULLS)',
      'LAG(x IGNORE NULLS, 1) OVER (ORDER BY y)',
      'COUNT(* IGNORE NULLS)',
      'ARRAY_AGG(x IGNORE NULLS)',
      'FIRST_VALUE(x) IGNORE NULLS OVER (ORDER BY y)',
      'LAST_VALUE(x) RESPECT NULLS OVER (PARTITION BY a ORDER BY y)',
      'FIRST_VALUE(x) FILTER (WHERE y > 0) IGNORE NULLS OVER (ORDER BY z)',
      'PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY x) IGNORE NULLS',
      'POSITION(a IN b) IGNORE NULLS',
    ]) {
      expect('error' in parseOssie(sql)).toBe(true);
      const v = validateOssieSql(sql, {isField: false});
      expect('error' in v && v.error).toStartWith(`'sql' is not OSSIE_SQL_2026 (line 1, column `);
    }
  });

  test('keeps ignore and respect usable as column and function names', () => {
    expect('tree' in parseOssie('ignore + respect')).toBe(true);
    expect('tree' in parseOssie('ignore(x)')).toBe(true);
    expect('tree' in parseOssie('respect(a, b)')).toBe(true);
  });

  // The operands of a comparison, and of + - * / and %, are value expressions.
  test('refuses NOT as an operand of a comparison or an arithmetic operator', () => {
    for (const [sql, column] of [
      ['x = NOT y', 5], ['x = NOT NOT y', 5], ['a * NOT b + c', 5], ['- NOT 1', 3],
      ['range IN ( NOT amount )', 12],
    ] as const) {
      expect(validateOssieSql(sql, {isField: true})).toEqual({
        error: notOssie(`line 1, column ${column}: expected an expression, found 'NOT'`),
      });
    }
    expect('ok' in validateOssieSql('NOT x = y', {isField: true})).toBe(true);
  });

  test('reads a text the same way with the 0.3 flag on and off, apart from names', () => {
    for (const sql of [
      'FIRST_VALUE(x IGNORE NULLS) OVER (ORDER BY y)', 'x = NOT y', 'a * NOT b + c',
      'SUM(x) OVER (ORDER BY y)', "first_name || ' ' || last_name",
    ]) {
      expect(withOssie03('1', () => parseOssie(sql))).toEqual(withOssie03('0', () => parseOssie(sql)));
    }
  });

  test('ossieToBigQuery refuses null treatment, which the parser does not read', () => {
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

describe('0.3.0 sql names follow ANSI SQL naming', () => {
  const NAME_128 = 'a'.repeat(128);
  const NAME_129 = 'b'.repeat(129);

  test('reads a name without quotes that holds letters outside ASCII', () => {
    for (const sql of ['número + 1', 'café_total', 'a٣', 'SUM(número) OVER ()', 'orders.número', '"número"']) {
      expect(validateOssieSql(sql, {isField: true})).toMatchObject({ok: true});
    }
    expect(parseOssie('número + 1')).toMatchObject({
      tree: {kind: 'additive', left: {kind: 'reference', parts: [{name: 'número', quoted: false}]}},
    });
  });

  test('refuses a character that starts no name, and never reads a non-ASCII word as a keyword', () => {
    expect(validateOssieSql('٣a', {isField: true})).toEqual({error: notOssie(`line 1, column 1: expected a token, found '٣'`)});
    expect(validateOssieSql('x € 1', {isField: true})).toEqual({error: notOssie(`line 1, column 3: expected a token, found '€'`)});
    // The upper case of `ın` (dotless i) is IN, but it is a name.
    const read = tokenizeOssie('ın IN (x)');
    expect('tokens' in read && read.tokens.map(t => `${t.type}:${t.value}`)).toEqual([
      'name:ın', 'keyword:IN', 'symbol:(', 'name:x', 'symbol:)',
    ]);
  });

  test('takes a name of 128 characters and refuses one of 129, quoted or not', () => {
    expect(validateOssieSql(NAME_128, {isField: true})).toMatchObject({ok: true});
    expect(validateOssieSql(`"${'q'.repeat(127)}"""`, {isField: true})).toMatchObject({ok: true});
    for (const sql of [NAME_129, `"${NAME_129}"`, `t.${NAME_129} + 1`, `${NAME_129}(x)`, `CAST(x AS ${NAME_129})`]) {
      expect(validateOssieSql(sql, {isField: true})).toEqual({error: longName('b'.repeat(20))});
    }
    expect(() => loadModels(modelWith([{name: 'n', expression: {sql: `${NAME_129} + 1`}}])))
        .toThrow(`field 'orders.n': ${longName('b'.repeat(20))}`);
  });

  // SQL:2003 (5.2 Format): a delimited identifier has at least one character between its quotes.
  test('refuses an empty quoted name wherever it stands', () => {
    const EMPTY = `'sql' writes the empty quoted name "", which SQL:2003 does not take; write at least one character ` +
        'between the quotes';
    for (const [sql, isField] of [
      ['RANK() OVER (PARTITION BY "" ORDER BY o_d)', true], ['COALESCE(o_x, "")', true], ['COUNT(orders."")', false],
      ['"".x + 1', true],
    ] as Array<[string, boolean]>) {
      expect([sql, validateOssieSql(sql, {isField})]).toEqual([sql, {error: EMPTY}]);
    }
    // Where a call name, CAST type or EXTRACT part stands, #733's refusal of a quoted name comes first.
    expect(validateOssieSql('CAST(o_x AS "")', {isField: true})).toEqual({
      error: `'sql' casts to "", which is not an OSSIE_SQL_2026 type; write engine-specific SQL in a ` +
          `'nonportable_dialects' entry, such as BIGQUERY`,
    });
    expect(() => loadModels(modelWith([], [{name: 'm', expression: {sql: 'COUNT(orders."")'}}])))
        .toThrow(`metric 'm': ${EMPTY}`);
    expect(validateOssieSql('COALESCE(o_x, "y")', {isField: true})).toMatchObject({ok: true});
  });

  test('flag off: a name with letters outside ASCII is refused as before', () => {
    withOssie03('0', () => {
      expect(parseOssie('número + 1')).toEqual({
        error: {offset: 1, message: `line 1, column 2: expected a token, found 'ú'`},
      });
      expect('error' in tokenizeOssie('café_total')).toBe(true);
    });
    // Each mode keeps its own trees.
    expect('tree' in parseOssie('número + 1')).toBe(true);
  });
});

// The refusal of a 0.3.0 `sql` that writes what OSSIE_SQL_2026 does not have,
// as `what` says.
const notInOssie = (what: string) =>
    `'sql' ${what}; write engine-specific SQL in a 'nonportable_dialects' entry, such as BIGQUERY`;

// expression_language.md lists every function a 0.3.0 `sql` may call, and
// the CAST target types and date parts it takes.
describe('0.3.0 sql calls only the functions, types and date parts the spec lists', () => {
  // A sample of each section of the spec, in each category it marks.
  const listed: Record<string, string[]> = {
    aggregates: [
      'SUM(x)', 'COUNT(DISTINCT x)', 'STDDEV_SAMP(x)', 'VARIANCE(x)', 'MEDIAN(x)',
      'PERCENTILE_DISC(0.5) WITHIN GROUP (ORDER BY x)', 'APPROX_COUNT_DISTINCT(x)', 'APPROX_PERCENTILE(x, 0.95)',
      'SUM(x) FILTER (WHERE y > 0)', 'AGG(orders.rev)',
    ],
    'date and time': [
      'YEAR(d) + QUARTER(d) + DAYOFYEAR(d) + SECOND(t)', "DATE_PART('year', d)", "DATE_TRUNC('month', d)",
      'DATEADD(day, 7, d)', 'DATEDIFF(month, a, b)', 'TO_DATE(s)', "TO_TIMESTAMP(s, 'YYYY-MM-DD')",
      "TO_CHAR(d, 'YYYY')", 'CURRENT_DATE', 'CURRENT_TIMESTAMP()',
    ],
    strings: [
      "CONCAT(a, ' ', b)", 'LENGTH(s) + CHARINDEX(a, s)', "SPLIT_PART(s, ',', 2)", "REPLACE(s, 'a', 'b')",
      'LEFT(s, 2) || RIGHT(s, 2)', 'SUBSTRING(s, 1, 3)', "STARTSWITH(s, 'a') AND ENDSWITH(s, 'z')",
      "CONTAINS(s, 'x')", 'POSITION(a IN s)', "REGEXP_LIKE(s, '^a')", "REGEXP_EXTRACT(s, 'a+')",
      "REGEXP_REPLACE(s, 'a', 'b') || REGEXP_COUNT(s, 'a')", 'LOWER(UPPER(TRIM(LTRIM(RTRIM(s)))))',
    ],
    math: [
      'ABS(x) + ROUND(x, 2) + FLOOR(x) + CEIL(x) + CEILING(x)', 'TRUNC(x, 1) + TRUNCATE(x, 1) + MOD(x, 3) + SIGN(x)',
      'POWER(x, 2) + SQRT(x) + EXP(x) + LN(x) + LOG(10, x) + LOG10(x)',
      'SIN(x) + COS(x) + TAN(x) + ASIN(x) + ACOS(x) + ATAN(x) + ATAN2(y, x)',
      'RADIANS(x) + DEGREES(x) + PI()', 'GREATEST(a, b, c) - LEAST(a, b)',
    ],
    conditional: [
      'IF(a > 0, a, 0)', 'IFF(a > 0, a, 0)', 'NULLIF(a, 0)', 'COALESCE(a, b, 0)', 'IFNULL(a, 0) + NVL(b, 0)',
      'NVL2(a, 1, 0)', 'ZEROIFNULL(a) + NULLIFZERO(b)', "CASE WHEN a > 0 THEN 'p' ELSE 'n' END",
    ],
    window: [
      'ROW_NUMBER() OVER (ORDER BY id)', 'RANK() OVER (ORDER BY x) + DENSE_RANK() OVER (ORDER BY x)',
      'NTILE(4) OVER (ORDER BY x)', 'PERCENT_RANK() OVER (ORDER BY x) + CUME_DIST() OVER (ORDER BY x)',
      'LAG(x, 1, 0) OVER (ORDER BY d) + LEAD(x, 1, NULL) OVER (ORDER BY d)',
      'FIRST_VALUE(x) OVER (ORDER BY d) + LAST_VALUE(x) OVER (ORDER BY d) + NTH_VALUE(x, 2) OVER (ORDER BY d)',
      'AVG(x) OVER (ORDER BY d ROWS BETWEEN 6 PRECEDING AND CURRENT ROW)',
    ],
    'names in any case': ['sum(x)', 'Sum(x)', 'coalesce(a, 0) + Abs(b)', 'zeroifnull(x)'],
    // The spec's "Not Supported in Expressions" table names EXISTS_IN as the way to filter on a subquery.
    'EXISTS_IN': ['EXISTS_IN(x)', 'EXISTS_IN(a, b, c)', 'exists_in()'],
    // POSITION is written with IN, and CHARINDEX is its comma form.
    'POSITION and CHARINDEX': [
      "POSITION('a' IN s)", "POSITION('a' IN s) + 1", "SUM(POSITION('a' IN s)) OVER (ORDER BY d)",
      "COUNT(*) FILTER (WHERE POSITION('a' IN s) > 0)", "CHARINDEX('a', s)",
    ],
  };
  for (const [category, sqls] of Object.entries(listed)) {
    test(`takes the spec's ${category} as a metric sql`, () => {
      for (const sql of sqls) {
        expect(validateOssieSql(sql, {isField: false})).toMatchObject({ok: true});
      }
    });
  }

  test('takes each listed CAST and TRY_CAST type, in any case and with parameters', () => {
    for (const type of [
      'VARCHAR', 'STRING', 'INTEGER', 'INT', 'BIGINT', 'DECIMAL', 'NUMERIC', 'FLOAT', 'DOUBLE', 'BOOLEAN',
      'DATE', 'TIMESTAMP', 'TIMESTAMP_NTZ', 'TIME', 'varchar', 'Decimal', 'DECIMAL(10, 2)', 'NUMERIC(38)',
      'VARCHAR(20)',
    ]) {
      for (const cast of ['CAST', 'TRY_CAST']) {
        expect(validateOssieSql(`${cast}(x AS ${type})`, {isField: true})).toMatchObject({ok: true});
      }
    }
  });

  test('takes each listed date part, written as its function takes it', () => {
    const extractParts = [
      'YEAR', 'QUARTER', 'MONTH', 'WEEK', 'DAY', 'DAYOFWEEK', 'DAYOFYEAR', 'HOUR', 'MINUTE', 'SECOND', 'MILLISECOND',
    ];
    const truncationParts = ['year', 'quarter', 'month', 'week', 'day', 'hour', 'minute', 'second'];
    for (const part of extractParts) {
      for (const sql of [`EXTRACT(${part} FROM d)`, `DATE_PART('${part.toLowerCase()}', d)`]) {
        expect(validateOssieSql(sql, {isField: true})).toMatchObject({ok: true});
      }
    }
    for (const part of truncationParts) {
      for (const sql of [`DATE_TRUNC('${part}', d)`, `DATEDIFF(${part}, a, b)`]) {
        expect(validateOssieSql(sql, {isField: true})).toMatchObject({ok: true});
      }
    }
    // The spec lists no parts for DATEADD, so only its form is checked.
    expect(validateOssieSql('DATEADD(fortnight, 1, d)', {isField: true})).toMatchObject({ok: true});
  });

  const SAFE_DIVIDE = notInOssie(`calls SAFE_DIVIDE, which is not an OSSIE_SQL_2026 function`);
  // The refusal of a quoted name `written` where `form` takes its date part,
  // whose advice shows `example`.
  const quotedPart = (form: string, written: string, example: string) =>
      `'sql' gives ${form} the quoted name ${written} as its date part, which reads as a column; ` +
      `write the part as a ${form === 'DATEDIFF' ? 'name' : 'string'}, such as ${example}`;
  const refusals: Array<[string, string]> = [
    ['SAFE_DIVIDE(a, b)', SAFE_DIVIDE],
    ['ARRAY_AGG(x)', notInOssie(`calls ARRAY_AGG, which is not an OSSIE_SQL_2026 function`)],
    ["STRING_AGG(x, ',')", notInOssie(`calls STRING_AGG, which is not an OSSIE_SQL_2026 function`)],
    ['COUNT_IF(x > 0)', notInOssie(`calls COUNT_IF, which is not an OSSIE_SQL_2026 function`)],
    ['DATE_DIFF(a, b, DAY)', notInOssie(`calls DATE_DIFF, which is not an OSSIE_SQL_2026 function`)],
    ['TIMESTAMP_TRUNC(t, DAY)', notInOssie(`calls TIMESTAMP_TRUNC, which is not an OSSIE_SQL_2026 function`)],
    ["FORMAT_DATE('%Y', d)", notInOssie(`calls FORMAT_DATE, which is not an OSSIE_SQL_2026 function`)],
    ['CAST(x AS INT64)', notInOssie(`casts to INT64, which is not an OSSIE_SQL_2026 type`)],
    ['TRY_CAST(x AS FLOAT64)', notInOssie(`casts to FLOAT64, which is not an OSSIE_SQL_2026 type`)],
    ['EXTRACT(ISOWEEK FROM d)',
     notInOssie(`gives EXTRACT the date part ISOWEEK, which is not an OSSIE_SQL_2026 date part for EXTRACT`)],
    ["DATE_TRUNC('decade', d)",
     notInOssie(`gives DATE_TRUNC the date part 'decade', which is not an OSSIE_SQL_2026 date part for DATE_TRUNC`)],
    // Names the spec mentions, but not as a function it lists.
    ['PERCENTILE(x, 0.5)', notInOssie(`calls PERCENTILE, which is not an OSSIE_SQL_2026 function`)],
    ['WEEK(d)', notInOssie(`calls WEEK, which is not an OSSIE_SQL_2026 function`)],
    ['BOOLEAN(x)', notInOssie(`calls BOOLEAN, which is not an OSSIE_SQL_2026 function`)],
    ['YYYY(d)', notInOssie(`calls YYYY, which is not an OSSIE_SQL_2026 function`)],
    ['safe_divide(a, b)', notInOssie(`calls safe_divide, which is not an OSSIE_SQL_2026 function`)],
    ['CAST(x AS DOUBLE_PRECISION)', notInOssie(`casts to DOUBLE_PRECISION, which is not an OSSIE_SQL_2026 type`)],
    ["DATE_TRUNC('millisecond', d)",
     notInOssie(`gives DATE_TRUNC the date part 'millisecond', which is not an OSSIE_SQL_2026 date part for DATE_TRUNC`)],
    ['DATEDIFF(fortnight, a, b)',
     notInOssie(`gives DATEDIFF the date part fortnight, which is not an OSSIE_SQL_2026 date part for DATEDIFF`)],
    // A part goes first, as the spec writes DATE_TRUNC.
    ['DATE_TRUNC(d, MONTH)', `'sql' gives DATE_TRUNC the date part d as a name; write the part as a string, such as 'month'`],
    // A part is one of the listed values, written as a string or a name. A call's quoted name reads as a
    // column, as push's checks and the translator read it, so it is no part.
    ['DATE_TRUNC("month", d)', quotedPart('DATE_TRUNC', '"month"', "'month'")],
    ['DATE_TRUNC("day", d)', quotedPart('DATE_TRUNC', '"day"', "'day'")],
    ['DATE_TRUNC("year", d)', quotedPart('DATE_TRUNC', '"year"', "'year'")],
    ['DATE_TRUNC("decade", d)', quotedPart('DATE_TRUNC', '"decade"', "'month'")],
    ['DATEDIFF("day", a, b)', quotedPart('DATEDIFF', '"day"', 'day')],
    ['DATEDIFF("decade", a, b)', quotedPart('DATEDIFF', '"decade"', 'day')],
    ['DATE_PART("year", d)', quotedPart('DATE_PART', '"year"', "'year'")],
    ['DATE_PART("decade", d)', quotedPart('DATE_PART', '"decade"', "'month'")],
    // Nor is any expression but a name or a string.
    ['DATE_TRUNC(o.gran, d)',
     notInOssie(`gives DATE_TRUNC the date part o.gran, which is not an OSSIE_SQL_2026 date part for DATE_TRUNC`)],
    ['DATE_TRUNC(1, d)',
     notInOssie(`gives DATE_TRUNC the date part 1, which is not an OSSIE_SQL_2026 date part for DATE_TRUNC`)],
    ["DATE_TRUNC(CONCAT('dec','ade'), d)",
     notInOssie(`gives DATE_TRUNC the date part CONCAT('dec','ade'), which is not an OSSIE_SQL_2026 date part ` +
                `for DATE_TRUNC`)],
    ['DATE_TRUNC(NULL, d)',
     notInOssie(`gives DATE_TRUNC the date part NULL, which is not an OSSIE_SQL_2026 date part for DATE_TRUNC`)],
    ["DATE_TRUNC(gran || '', d)",
     notInOssie(`gives DATE_TRUNC the date part gran || '', which is not an OSSIE_SQL_2026 date part for ` +
                `DATE_TRUNC`)],
    // The comma form of POSITION is CHARINDEX.
    ["POSITION('a', s)",
     `'sql' calls POSITION as a function, which is not an OSSIE_SQL_2026 form; write POSITION(substr IN str), ` +
     `or CHARINDEX(substr, str)`],
    // POSITION(a IN (b)) before OVER reads only as a call, whose argument is an IN list.
    ["POSITION('a' IN (s)) OVER ()",
     `'sql' calls POSITION as a function, which is not an OSSIE_SQL_2026 form; write POSITION(substr IN str), ` +
     `or CHARINDEX(substr, str)`],
    ['position()',
     `'sql' calls position as a function, which is not an OSSIE_SQL_2026 form; write POSITION(substr IN str), ` +
     `or CHARINDEX(substr, str)`],
    // Names match the spec's lists in ASCII letter case only, as keywords do.
    ['ſum(x)', notInOssie(`calls ſum, which is not an OSSIE_SQL_2026 function`)],
    ['ıf(a, 1, 2)', notInOssie(`calls ıf, which is not an OSSIE_SQL_2026 function`)],
    ['ﬁrst_value(x) OVER ()', notInOssie(`calls ﬁrst_value, which is not an OSSIE_SQL_2026 function`)],
    ['CAST(x AS ſtring)', notInOssie(`casts to ſtring, which is not an OSSIE_SQL_2026 type`)],
    ["DATE_TRUNC('ſecond', d)",
     notInOssie(`gives DATE_TRUNC the date part 'ſecond', which is not an OSSIE_SQL_2026 date part for DATE_TRUNC`)],
    ['EXTRACT(ſecond FROM d)',
     notInOssie(`gives EXTRACT the date part ſecond, which is not an OSSIE_SQL_2026 date part for EXTRACT`)],
  ];
  for (const [sql, error] of refusals) {
    test(`refuses ${sql} in a metric and a field`, () => {
      for (const isField of [false, true]) {
        expect(validateOssieSql(sql, {isField})).toEqual({error});
      }
    });
  }

  // Each text gets one problem: what OSSIE_SQL_2026 does not have, in text
  // order, before where a listed function may stand.
  test('gives the first problem only, functions, types and parts before placement', () => {
    expect(validateOssieSql('ARRAY_AGG(x)', {isField: true})).toEqual({
      error: notInOssie(`calls ARRAY_AGG, which is not an OSSIE_SQL_2026 function`),
    });
    expect(validateOssieSql('SUM(SAFE_DIVIDE(a, b))', {isField: true})).toEqual({error: SAFE_DIVIDE});
    expect(validateOssieSql('CAST(SAFE_DIVIDE(a, b) AS INT64)', {isField: true})).toEqual({error: SAFE_DIVIDE});
    expect(validateOssieSql('ROW_NUMBER() + SAFE_DIVIDE(a, b)', {isField: false})).toEqual({error: SAFE_DIVIDE});
    expect(validateOssieSql('METRIC(SAFE_DIVIDE(a, b))', {isField: false})).toEqual({
      error: "'sql' of 'expression': METRIC is reserved for metric definition and cannot be called; remove the " +
          'METRIC wrapper',
    });
  });

  test('refuses on every load path, with its place in the model', () => {
    expect(() => loadModels(modelWith([{name: 'r', expression: {sql: 'SAFE_DIVIDE(a, b)'}}])))
        .toThrow(`field 'orders.r': ${SAFE_DIVIDE}`);
    expect(() => loadModels(modelWith([], [{name: 'm', expression: {sql: 'SUM(CAST(x AS INT64))'}}])))
        .toThrow(`metric 'm': ${notInOssie(`casts to INT64, which is not an OSSIE_SQL_2026 type`)}`);
    expect(() => loadProfileFile(
        `name: prod\nentities:\n  - name: orders\n    source: ${BQ_TABLE}\n    primary_key: [id]\n` +
        `    fields:\n      - {name: id, expression: {sql: "SAFE_DIVIDE(a, b)"}}\n`, 'prod'))
        .toThrow(`profile 'prod': entity 'orders': field 'id': ${SAFE_DIVIDE}`);
    const vanilla = JSON.stringify({
      version: '0.3.0.dev0',
      name: 'retail',
      datasets: [{name: 'orders', source: BQ_TABLE, primary_key: ['id'], fields: [{name: 'id', expression: {sql: 'o_id'}}]}],
      nonportable_extensions: [{vendor_name: 'GOOGLE', data: {
        profiles: [{name: 'prod', entities: [{
          name: 'orders', source: BQ_TABLE, fields: [{name: 'id', expression: {sql: "EXTRACT(ISOWEEK FROM d)"}}],
        }]}],
      }}],
    });
    expect(() => loadModels(vanilla)).toThrow(
        `model 'retail': profile 'prod': entity 'orders': field 'id': ${
            notInOssie('gives EXTRACT the date part ISOWEEK, which is not an OSSIE_SQL_2026 date part for EXTRACT')}`);
    const base = loadModels(modelWith([])).models[0];
    const inMemory: ProfileSpec = {
      name: 'prod',
      entities: [{
        name: 'orders', source: BQ_TABLE, primaryKey: ['id'],
        fields: [{name: 'id', sql: 'SAFE_DIVIDE(a, b)', dialects: [{dialect: 'BIGQUERY', expression: 'p_id'}]}],
      }],
      relationships: [],
    };
    expect(validateProfileCompleteness(base, inMemory))
        .toEqual([`profile 'prod': entity 'orders': field 'id': ${SAFE_DIVIDE}`]);
  });

  test('flag off: a 0.2.0 OSSIE_SQL_2026 entry may call any function, type and part as before', () => {
    withOssie03('0', () => {
      const sql = 'SAFE_DIVIDE(d.a, CAST(d.b AS INT64)) + EXTRACT(ISOWEEK FROM d.c)';
      const {models} = fromDocument({
        version: '0.2.0.dev0',
        semantic_model: [{
          name: 'm',
          datasets: [{
            name: 'd', source: BQ_TABLE, primary_key: ['id'],
            fields: [{name: 'f', expression: {dialects: [{dialect: 'OSSIE_SQL_2026', expression: sql}]}}],
          }],
        }],
      });
      expect(models[0].entities[0].fields[0].dialects).toEqual([{dialect: 'OSSIE_SQL_2026', expression: sql}]);
    });
  });
});

// expression_language.md writes each function's calls, each CAST type's
// parameters and each date part's form. SQL:2003 decides where it is silent.
describe('0.3.0 sql writes calls, types and date parts as the spec writes them', () => {
  // The refusal of a call of `name` that has `what`, with the forms the spec
  // writes for it.
  const shape = (name: string, what: string, forms: string) =>
      notInOssie(`calls ${name} ${what}; OSSIE_SQL_2026 writes ${forms}`);
  const shapeRows: Array<[string, boolean, string]> = [
    // Arguments.
    ['ABS(1, 2, 3)', true, shape('ABS', 'with 3 arguments', 'ABS(x)')],
    ['UPPER()', true, shape('UPPER', 'with no arguments', 'UPPER(str)')],
    ['PI(1)', true, shape('PI', 'with 1 argument', 'PI()')],
    ['ROUND(x)', true, shape('ROUND', 'with 1 argument', 'ROUND(x, d)')],
    ['trunc(x)', true, shape('trunc', 'with 1 argument', 'TRUNC(x, d)')],
    ['SUBSTRING(s, 1)', true, shape('SUBSTRING', 'with 2 arguments', 'SUBSTRING(str, start, length)')],
    ['CONCAT(s)', true, shape('CONCAT', 'with 1 argument', 'CONCAT(str1, str2, ...)')],
    ['COALESCE(x)', true, shape('COALESCE', 'with 1 argument', 'COALESCE(expr1, expr2, ...)')],
    ["TO_DATE(s, 'YYYY', 1)", true,
     shape('TO_DATE', 'with 3 arguments', 'TO_DATE(string) or TO_DATE(string, format)')],
    ['DATE_TRUNC()', true, shape('DATE_TRUNC', 'with no arguments', "DATE_TRUNC('month', date_expr)")],
    ['DATEDIFF(day, a)', true, shape('DATEDIFF', 'with 2 arguments', 'DATEDIFF(day, start_date, end_date)')],
    // LAG and LEAD take 1 to 3, as in ANSI SQL; the refusal shows the spec's table form.
    ['LAG(a, b, c, d) OVER (ORDER BY d)', true,
     shape('LAG', 'with 4 arguments', 'LAG(expr, offset, default) OVER (...)')],
    ['LEAD() OVER (ORDER BY d)', true, shape('LEAD', 'with no arguments', 'LEAD(expr, offset, default) OVER (...)')],
    ['NTILE() OVER (ORDER BY d)', true, shape('NTILE', 'with no arguments', 'NTILE(n) OVER (...)')],
    ['COUNT()', false, shape('COUNT', 'with no arguments', 'COUNT(expr), COUNT(*) or COUNT(DISTINCT expr)')],
    ['APPROX_PERCENTILE(x)', false, shape('APPROX_PERCENTILE', 'with 1 argument', 'APPROX_PERCENTILE(expr, p)')],
    // `*` only in COUNT(*).
    ['UPPER(*)', true, shape('UPPER', 'with *', 'UPPER(str)')],
    ['SUM(*)', false, shape('SUM', 'with *', 'SUM(expr)')],
    // DISTINCT only on the aggregates that take it.
    ['UPPER(DISTINCT x)', true, shape('UPPER', 'with DISTINCT', 'UPPER(str)')],
    ['MEDIAN(DISTINCT x)', false, shape('MEDIAN', 'with DISTINCT', 'MEDIAN(expr)')],
    ['COUNT(DISTINCT a, b)', false,
     shape('COUNT', 'with 2 arguments', 'COUNT(expr), COUNT(*) or COUNT(DISTINCT expr)')],
    // WITHIN GROUP only on, and always on, PERCENTILE_CONT and PERCENTILE_DISC, with one sort key.
    ['PERCENTILE_CONT(0.5)', false,
     shape('PERCENTILE_CONT', 'without WITHIN GROUP', 'PERCENTILE_CONT(p) WITHIN GROUP (ORDER BY expr)')],
    ['PERCENTILE_DISC(0.5) WITHIN GROUP (ORDER BY a, b)', false,
     shape('PERCENTILE_DISC', 'with WITHIN GROUP over 2 sort keys', 'PERCENTILE_DISC(p) WITHIN GROUP (ORDER BY expr)')],
    ['SUM(x) WITHIN GROUP (ORDER BY d)', false, shape('SUM', 'with WITHIN GROUP', 'SUM(expr)')],
    // FILTER only on aggregates, OVER only on aggregates and window functions.
    ['UPPER(x) FILTER (WHERE y > 0)', true, shape('UPPER', 'with FILTER', 'UPPER(str)')],
    ['ROW_NUMBER() FILTER (WHERE y > 0) OVER (ORDER BY d)', true,
     shape('ROW_NUMBER', 'with FILTER', 'ROW_NUMBER() OVER (...)')],
    ['UPPER(x) OVER ()', true, shape('UPPER', 'with OVER', 'UPPER(str)')],
    // EXISTS_IN takes any arguments, and the modifier rules hold for it as for any call.
    ['EXISTS_IN(x) OVER ()', true, shape('EXISTS_IN', 'with OVER', 'EXISTS_IN(...)')],
    ['EXISTS_IN(x) FILTER (WHERE y > 0)', true, shape('EXISTS_IN', 'with FILTER', 'EXISTS_IN(...)')],
    ['EXISTS_IN(*)', true, shape('EXISTS_IN', 'with *', 'EXISTS_IN(...)')],
    ['EXISTS_IN(DISTINCT x)', false, shape('EXISTS_IN', 'with DISTINCT', 'EXISTS_IN(...)')],
    ['EXISTS_IN(x) WITHIN GROUP (ORDER BY y)', false, shape('EXISTS_IN', 'with WITHIN GROUP', 'EXISTS_IN(...)')],
  ];
  for (const [sql, isField, error] of shapeRows) {
    test(`refuses ${sql}`, () => {
      expect(validateOssieSql(sql, {isField})).toEqual({error});
    });
  }

  test('takes the calls the spec writes', () => {
    for (const sql of [
      'COUNT(*)', 'COUNT(DISTINCT x)', 'SUM(DISTINCT x)', 'AVG(DISTINCT x) OVER ()', 'STDDEV(DISTINCT x)',
      'COUNT(*) FILTER (WHERE y > 0)', 'MEDIAN(x) FILTER (WHERE y > 0)', 'SUM(x) OVER (ORDER BY d)',
      'PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY x DESC)', "TO_DATE(s, 'YYYY')", 'TO_DATE(s)',
      'CONCAT(a, b, c, d)', 'GREATEST(a, b)', 'LAG(x, 1, NULL) OVER (ORDER BY d)', 'LAG(x) OVER (ORDER BY d)',
      'LEAD(x, 1) OVER (ORDER BY d)', 'EXISTS_IN()', 'EXISTS_IN(a, b, c)',
    ]) {
      expect(validateOssieSql(sql, {isField: false})).toMatchObject({ok: true});
    }
  });

  // Each refusal shows the forms the spec writes; each passes as written,
  // with `...` dropped and a window for OVER (...). The spec's placeholder
  // `from` is a keyword, so it gets another name, and a window function's
  // `n` and `offset` stand for literal integers (SQL:2011 6.10).
  test('every form a refusal shows passes', () => {
    const names = [
      'SUM', 'COUNT', 'AVG', 'MIN', 'MAX', 'STDDEV', 'STDDEV_POP', 'STDDEV_SAMP', 'VARIANCE', 'VAR_POP',
      'VAR_SAMP', 'MEDIAN', 'PERCENTILE_CONT', 'PERCENTILE_DISC', 'APPROX_COUNT_DISTINCT', 'APPROX_PERCENTILE',
      'YEAR', 'QUARTER', 'MONTH', 'DAY', 'DAYOFYEAR', 'HOUR', 'MINUTE', 'SECOND', 'DATE_PART', 'DATE_TRUNC',
      'DATEADD', 'DATEDIFF', 'TO_DATE', 'TO_TIMESTAMP', 'TO_CHAR', 'CONCAT', 'LENGTH', 'LOWER', 'UPPER',
      'TRIM', 'LTRIM', 'RTRIM', 'LEFT', 'RIGHT', 'SUBSTRING', 'REPLACE', 'SPLIT_PART', 'CHARINDEX',
      'CONTAINS', 'STARTSWITH', 'ENDSWITH', 'REGEXP_LIKE', 'REGEXP_EXTRACT', 'REGEXP_REPLACE', 'REGEXP_COUNT',
      'ABS', 'ROUND', 'FLOOR', 'CEIL', 'CEILING', 'TRUNC', 'TRUNCATE', 'MOD', 'SIGN', 'POWER', 'SQRT', 'EXP',
      'LN', 'LOG', 'LOG10', 'SIN', 'COS', 'TAN', 'ASIN', 'ACOS', 'ATAN', 'ATAN2', 'RADIANS', 'DEGREES', 'PI',
      'GREATEST', 'LEAST', 'IF', 'IFF', 'NULLIF', 'COALESCE', 'IFNULL', 'NVL', 'NVL2', 'ZEROIFNULL',
      'NULLIFZERO', 'ROW_NUMBER', 'RANK', 'DENSE_RANK', 'NTILE', 'PERCENT_RANK', 'CUME_DIST', 'LAG', 'LEAD',
      'FIRST_VALUE', 'LAST_VALUE', 'NTH_VALUE',
    ];
    for (const name of names) {
      const refused = [`${name}()`, `${name}(a, b, c, d, e, f)`]
                          .map(sql => validateOssieSql(sql, {isField: false}))
                          .find(v => 'error' in v && v.error.includes(' writes '));
      const shown = refused && 'error' in refused ?
          refused.error.split(' writes ')[1].split('; write engine-specific')[0] : '';
      const forms = shown.split(/, (?=[A-Z_]+\()| or /);
      expect(forms.length).toBeGreaterThan(0);
      for (const form of forms) {
        const sql = form.replace(', ...', '').replace('OVER (...)', 'OVER (ORDER BY d)')
                        .replace(/\bfrom\b/, 'from_str')
                        .replace(/\b(n|offset)\b(?=.* OVER )/, '1');
        expect([name, validateOssieSql(sql, {isField: false})]).toMatchObject([name, {ok: true}]);
      }
    }
  });

  test('refuses a CAST type with more parameters than it takes', () => {
    for (const [sql, written, type, takes] of [
      ['CAST(x AS INTEGER(5))', 'INTEGER(5)', 'INTEGER', 'no parameters'],
      ['CAST(x AS boolean(1))', 'boolean(1)', 'BOOLEAN', 'no parameters'],
      ['CAST(x AS DATE(3))', 'DATE(3)', 'DATE', 'no parameters'],
      ['CAST(x AS VARCHAR(10, 2))', 'VARCHAR(10, 2)', 'VARCHAR', 'at most one parameter'],
      ['TRY_CAST(x AS FLOAT(10, 2))', 'FLOAT(10, 2)', 'FLOAT', 'at most one parameter'],
    ]) {
      expect(validateOssieSql(sql, {isField: true})).toEqual({
        error: notInOssie(`casts to ${written}, which is not an OSSIE_SQL_2026 type; ${type} takes ${takes}`),
      });
    }
    for (const type of ['DECIMAL(10, 2)', 'NUMERIC(38)', 'VARCHAR(10)', 'FLOAT(10)', 'TIMESTAMP(6)', 'TIME(3)']) {
      expect(validateOssieSql(`CAST(x AS ${type})`, {isField: true})).toMatchObject({ok: true});
    }
  });

  // A quoted CAST type and a quoted EXTRACT part are delimited identifiers,
  // never the key words SQL:2003 spells types and parts with, as a quoted
  // function name is never a built-in.
  test('refuses a quoted CAST type and a quoted EXTRACT part', () => {
    for (const [sql, error] of [
      ['CAST(x AS "integer")', `'sql' casts to the quoted name "integer", which is not an OSSIE_SQL_2026 type; ` +
          'write the type name without quotes'],
      ['TRY_CAST(x AS "INTEGER")', `'sql' casts to the quoted name "INTEGER", which is not an OSSIE_SQL_2026 type; ` +
          'write the type name without quotes'],
      ['EXTRACT("year" FROM d)', `'sql' gives EXTRACT the quoted name "year" as its date part; ` +
          'write the part without quotes, such as YEAR'],
      ['EXTRACT("Month" FROM d)', `'sql' gives EXTRACT the quoted name "Month" as its date part; ` +
          'write the part without quotes, such as MONTH'],
      ['EXTRACT("decade" FROM d)', `'sql' gives EXTRACT the quoted name "decade" as its date part; ` +
          'write the part without quotes, such as YEAR'],
      // Dropping the quotes of a name that is no listed type gives no type, so the advice is a dialect entry.
      ['CAST(x AS "foo")', notInOssie('casts to "foo", which is not an OSSIE_SQL_2026 type')],
      ['CAST(x AS "")', notInOssie('casts to "", which is not an OSSIE_SQL_2026 type')],
    ]) {
      expect(validateOssieSql(sql, {isField: true})).toEqual({error});
    }
  });

  // The spec: "`DATEDIFF` takes it unquoted, as `DATEADD` does
  // (`DATEDIFF(month, ...)`), while `DATE_TRUNC` takes it as a string literal
  // (`DATE_TRUNC('month', ...)`)". It writes DATE_PART's part as a string.
  test('refuses a date part not written as its function takes it', () => {
    for (const [sql, error] of [
      ['DATE_TRUNC(month, d)', `'sql' gives DATE_TRUNC the date part month as a name; ` +
          `write the part as a string, such as 'month'`],
      ['DATE_TRUNC(fortnight, d)', `'sql' gives DATE_TRUNC the date part fortnight as a name; ` +
          `write the part as a string, such as 'month'`],
      ['DATE_PART(YEAR, d)', `'sql' gives DATE_PART the date part YEAR as a name; ` +
          `write the part as a string, such as 'year'`],
      ["DATEDIFF('month', a, b)", `'sql' gives DATEDIFF the date part 'month' as a string; ` +
          'write the part as a name, such as month'],
      ["DATEADD('day', 1, d)", `'sql' gives DATEADD the date part 'day' as a string; ` +
          'write the part as a name, such as day'],
      ['DATEADD("day", 1, d)', `'sql' gives DATEADD the quoted name "day" as its date part, which reads as a ` +
          'column; write the part as a name, such as day'],
      ['DATEADD(1, 1, d)', notInOssie('gives DATEADD the date part 1, which is not an OSSIE_SQL_2026 date part ' +
          'for DATEADD')],
      // The advice never shows a reserved word or a literal, which no name can be.
      ["DATEADD('from', 1, d)", `'sql' gives DATEADD the date part 'from' as a string; ` +
          'write the part as a name, such as day'],
      ["DATEADD('null', 1, d)", `'sql' gives DATEADD the date part 'null' as a string; ` +
          'write the part as a name, such as day'],
      ["DATEADD('True', 1, d)", `'sql' gives DATEADD the date part 'True' as a string; ` +
          'write the part as a name, such as day'],
      ['DATEADD("order", 1, d)', `'sql' gives DATEADD the quoted name "order" as its date part, which reads as a ` +
          'column; write the part as a name, such as day'],
      ["DATEADD('week', 1, d)", `'sql' gives DATEADD the date part 'week' as a string; ` +
          'write the part as a name, such as week'],
    ]) {
      expect(validateOssieSql(sql, {isField: true})).toEqual({error});
    }
  });

  // A load and push read a date part the same way, since a call that loads
  // has the arguments push's checks read a part in.
  test('refuses MAX(DATE_TRUNC(month)) at load, as push would', () => {
    expect(() => loadModels(modelWith([], [{name: 'm', expression: {sql: 'MAX(DATE_TRUNC(month))'}}])))
        .toThrow(`metric 'm': ${shape('DATE_TRUNC', 'with 1 argument', "DATE_TRUNC('month', date_expr)")}`);
  });
});

// SQL:2003 (6.1) takes each CAST type parameter as an unsigned integer, a
// length and the precision of a number of at least 1, and a scale no larger
// than the precision.
describe('0.3.0 sql takes the CAST type parameters SQL:2003 takes', () => {
  // The refusal of a cast to `written`, which SQL:2003 does not take as `why`
  // says, with `advice`, which ends with the type the advice shows.
  const castRows: Array<[string, string, string]> = [
    ['DECIMAL(10.5)', 'whose precision 10.5 is not an unsigned integer',
     'write each type parameter as an unsigned integer, such as DECIMAL(10, 2)'],
    ['DECIMAL(1e3)', 'whose precision 1e3 is not an unsigned integer',
     'write each type parameter as an unsigned integer, such as DECIMAL(10, 2)'],
    ['numeric(10, 2.5)', 'whose scale 2.5 is not an unsigned integer',
     'write each type parameter as an unsigned integer, such as NUMERIC(10, 2)'],
    ['TIMESTAMP(1.5)', 'whose precision 1.5 is not an unsigned integer',
     'write each type parameter as an unsigned integer, such as TIMESTAMP(6)'],
    ['VARCHAR(0)', 'whose length is 0', 'write a length of at least 1, such as VARCHAR(255)'],
    ['FLOAT(0)', 'whose precision is 0', 'write a precision of at least 1, such as FLOAT(53)'],
    ['DECIMAL(00, 0)', 'whose precision is 0', 'write a precision of at least 1, such as DECIMAL(10, 2)'],
    // The advice raises the precision to the scale, so the digits after the point stay as written.
    ['DECIMAL(5, 10)', 'whose scale 10 is larger than its precision 5',
     'write a precision at least as large as the scale, such as DECIMAL(10, 10)'],
    ['DECIMAL(5, 40)', 'whose scale 40 is larger than its precision 5',
     'write a precision at least as large as the scale, such as DECIMAL(40, 40)'],
    ['NUMERIC(05, 010)', 'whose scale 10 is larger than its precision 5',
     'write a precision at least as large as the scale, such as NUMERIC(10, 10)'],
  ];
  for (const [written, why, advice] of castRows) {
    test(`refuses CAST(x AS ${written}) and loads the advised type`, () => {
      expect(validateOssieSql(`CAST(x AS ${written})`, {isField: true})).toEqual({
        error: `'sql' casts to ${written}, ${why}; ${advice}`,
      });
      const advised = advice.split('such as ')[1];
      expect(validateOssieSql(`CAST(x AS ${advised})`, {isField: true})).toMatchObject({ok: true});
    });
  }

  test('takes a scale or a seconds precision of 0, and a scale equal to the precision', () => {
    for (const type of ['TIME(0)', 'TIMESTAMP(0)', 'DECIMAL(10, 0)', 'DECIMAL(5, 5)', 'VARCHAR(1)', 'NUMERIC(010, 02)']) {
      expect(validateOssieSql(`TRY_CAST(x AS ${type})`, {isField: true})).toMatchObject({ok: true});
    }
  });

  test('refuses on load, with its place in the model', () => {
    expect(() => loadModels(modelWith([], [{name: 'm', expression: {sql: 'SUM(CAST(orders.id AS VARCHAR(0)))'}}])))
        .toThrow(`metric 'm': 'sql' casts to VARCHAR(0), whose length is 0; write a length of at least 1, ` +
                 'such as VARCHAR(255)');
  });
});

// SQL:2003 (5.2): a regular identifier goes on with identifier extend
// characters, which are U+00B7 and the classes Mn, Mc, Nd, Pc and Cf.
describe('0.3.0 sql names take SQL:2003 identifier extend characters', () => {
  test('reads U+00B7 and a format character after the first character of a name', () => {
    for (const name of ['a·b', 'a\u200Db', 'x\u00ADy', 'número·total', 'a\u{E0041}b']) {
      expect(parseOssie(`${name} + 1`)).toMatchObject({
        tree: {kind: 'additive', left: {kind: 'reference', parts: [{name, quoted: false}]}},
      });
      expect(validateOssieSql(`${name} + 1`, {isField: true})).toMatchObject({ok: true});
    }
  });

  // The syntax message shows a format character by its code point, as the other problems do, so a bidirectional
  // control it quotes does not reorder the line.
  test('refuses them where a name starts, showing a format character by its code point', () => {
    expect(validateOssieSql('·a', {isField: true})).toEqual({error: notOssie(`line 1, column 1: expected a token, found '·'`)});
    for (const [sql, found] of [
      ['\u200Da', `line 1, column 1: expected a token, found '<U+200D>'`],
      ['\u202Ex', `line 1, column 1: expected a token, found '<U+202E>'`],
      ['x + \u202E1', `line 1, column 5: expected a token, found '<U+202E>'`],
    ]) {
      expect([sql, validateOssieSql(sql, {isField: true})]).toEqual([sql, {error: notOssie(found)}]);
    }
  });

  test('flag off: refuses U+00B7 in a name as before', () => {
    withOssie03('0', () => {
      expect(parseOssie('a·b')).toEqual({error: {offset: 1, message: `line 1, column 2: expected a token, found '·'`}});
    });
  });

  // A format character shows nothing, so a message that quotes a name of a 0.3.0 sql shows it by code point.
  // Advice keeps it as written, so a form copied from it loads.
  test('a message shows a format character in a name by its code point', () => {
    const Z = '\u200B';
    for (const [sql, isField, error] of [
      [`SU${Z}M(x) OVER ()`, true, `'sql' calls SU<U+200B>M, which is not an OSSIE_SQL_2026 function; write ` +
          `engine-specific SQL in a 'nonportable_dialects' entry, such as BIGQUERY`],
      [`"sum${Z}"(x)`, true, `'sql' calls "sum<U+200B>", which is not an OSSIE_SQL_2026 function; write ` +
          `engine-specific SQL in a 'nonportable_dialects' entry, such as BIGQUERY`],
      [`CAST(x AS VARCHAR\u00AD)`, true, `'sql' casts to VARCHAR<U+00AD>, which is not an OSSIE_SQL_2026 type; write ` +
          `engine-specific SQL in a 'nonportable_dialects' entry, such as BIGQUERY`],
      // A message quotes a CAST type, a frame and an argument without their comments, as advice does.
      [`CAST(x AS DECIMAL(5, /* ${Z} */ 10))`, true, `'sql' casts to DECIMAL(5, 10), whose scale 10 ` +
          'is larger than its precision 5; write a precision at least as large as the scale, such as DECIMAL(10, 10)'],
      ['SUM(x) OVER (ORDER BY d ROWS 1 -- c\n FOLLOWING)', true, `'sql' writes the window frame ROWS 1 FOLLOWING, ` +
          'which starts after it ends at the current row; write the earlier bound first, such as ROWS BETWEEN ' +
          'CURRENT ROW AND 1 FOLLOWING'],
      [`DATEDIFF(mo${Z}nth, a, b)`, true, `'sql' gives DATEDIFF the date part mo<U+200B>nth, which is not an ` +
          `OSSIE_SQL_2026 date part for DATEDIFF; write engine-specific SQL in a 'nonportable_dialects' entry, such ` +
          `as BIGQUERY`],
      [`SUM(x) OVER (ORDER BY d ROWS o${Z} PRECEDING)`, true, `'sql' writes the window frame ROWS o<U+200B> ` +
          `PRECEDING, whose offset o<U+200B> is not an unsigned integer literal of scale 0; write a whole number of rows, such as ` +
          `ROWS 1 PRECEDING`],
      [`NTILE(n\u{E0041}) OVER (ORDER BY d)`, true, `'sql' calls NTILE with the number of tiles n<U+E0041>, which ` +
          `is not an integer literal of scale 0 and at least 1; write one, such as NTILE(1) OVER (ORDER BY d)`],
      [`${'a'.repeat(19)}${Z}${'b'.repeat(120)}`, true,
       `'sql' names '${'a'.repeat(19)}<U+200B>...', which is longer than 128 characters; OSSIE_SQL_2026 names take ` +
           'at most 128'],
      // A default ignorable code point that is not Cf, here the Hangul filler, which is a letter, too.
      ['\u3164(x)', true, `'sql' calls <U+3164>, which is not an OSSIE_SQL_2026 function; write engine-specific ` +
           `SQL in a 'nonportable_dialects' entry, such as BIGQUERY`],
      // Where a comment stood after ( or before ) or a comma, the message and the advice leave no space.
      ['CAST(x AS DECIMAL(5 -- c\n, 10))', true, `'sql' casts to DECIMAL(5, 10), whose scale 10 is larger than its ` +
           'precision 5; write a precision at least as large as the scale, such as DECIMAL(10, 10)'],
      ['CAST(x AS DECIMAL(/* c */ 5, 10))', true, `'sql' casts to DECIMAL(5, 10), whose scale 10 is larger than its ` +
           'precision 5; write a precision at least as large as the scale, such as DECIMAL(10, 10)'],
      ['COUNT(DISTINCT x -- c\n) OVER (ORDER BY d)', true, `'sql' calls COUNT with DISTINCT over a window with ` +
           'ORDER BY, which an aggregate with DISTINCT does not take; write its window without ORDER BY or a ' +
           'frame, as COUNT(DISTINCT x) OVER ()'],
      [`LAG(a${Z}, -1) OVER (ORDER BY d)`, true, `'sql' calls LAG with the offset -1, which is not an unsigned ` +
          `integer literal of scale 0; write one, such as LAG(a${Z}, 1) OVER (ORDER BY d)`],
    ] as Array<[string, boolean, string]>) {
      expect(validateOssieSql(sql, {isField})).toEqual({error});
    }
    // Push's checks, profile completeness and a field's binding quote the name read from the sql the same way.
    const read = (fields: object[], metrics: object[] = []) =>
        loadModels(modelWith([{name: 'x', expression: {sql: 'o_x'}}, ...fields], metrics)).models[0];
    expect(expressionProblems(read([], [{name: 'm', expression: {sql: `COUNT(orders.x${Z})`}}]), 'retail.yaml')
               .map(p => p.problem))
        .toEqual([
          `metric 'm' in model 'retail' (retail.yaml): expression references 'orders.x<U+200B>', but entity ` +
          `'orders' has no field 'x<U+200B>'; metric expressions must reference declared fields, not physical columns.`,
        ]);
    expect(expressionProblems(read([], [{name: 'm', expression: {sql: `COUNT(x${Z})`}}]), 'retail.yaml')
               .map(p => p.problem))
        .toEqual([
          `metric 'm' in model 'retail' (retail.yaml): 'x<U+200B>' must be written as 'entity.field'; a metric ` +
          'reads fields, never columns.',
        ]);
    expect(expressionProblems(read([], [{name: 'm', expression: {sql: `COUNT(orde${Z}rs.x)`}}]), 'retail.yaml')
               .map(p => p.problem))
        .toEqual([
          `metric 'm' in model 'retail' (retail.yaml): 'orde<U+200B>rs.x' has qualifier 'orde<U+200B>rs', which is ` +
          `not a declared entity in model 'retail'; write 'entity.field' starting with a declared entity.`,
        ]);
    expect(expressionProblems(read([{name: 'f', expression: {sql: `orders.x${Z}`}}]), 'retail.yaml')
               .map(p => p.problem))
        .toEqual([
          `field 'orders.f' in model 'retail' (retail.yaml) references 'orders.x<U+200B>', which is not a declared ` +
          `or inherited field of 'orders'.`,
        ]);
    const profile = (fields: string) => loadProfileFile(
        `name: prod\nentities:\n  - name: orders\n    source: ${BQ_TABLE}\n    primary_key: [id]\n    fields:\n` +
        `      - {name: id, expression: {sql: p_id}}\n${fields}`, 'prod');
    expect(validateProfileCompleteness(
               read([]), profile(`      - {name: x, expression: {sql: "orders.y${Z}"}}\n`), [],
               {refusesMissingText: false}))
        .toEqual([`profile 'prod': field 'orders.x' reads 'orders.y<U+200B>', which is not a field of 'orders'`]);
    expect(validateProfileCompleteness(
               read([{name: 'z', expression: {sql: `o${Z}z`}}]),
               profile(`      - {name: x, expression: {sql: p_x}}\n`), [], {refusesMissingText: false}))
        .toEqual([
          `profile 'prod': field 'orders.z' reads column 'o<U+200B>z' through its model file expression; bind it ` +
          `in 'fields' for this profile, or leave it out in 'fields_exclude'`,
        ]);
  });

  // A kcmd limit: a bidirectional control can make a name read as something it is not (Trojan Source,
  // CVE-2021-42574), and U+FEFF is a byte order mark. UAX #31 leaves them out of identifiers, and no engine kcmd
  // deploys to takes them in a name without quotes. Other format characters stay allowed, and a quoted name
  // may hold any.
  test('refuses a bidirectional control or U+FEFF in a name without quotes', () => {
    const unsafe = (name: string, character: string) =>
        `'sql' names '${name}', which holds ${character}, an invisible character kcmd does not take in a name; ` +
        'write the name without it';
    for (const [sql, isField, error] of [
      // A name that ends in U+FEFF is refused, so no advice can drop it.
      ['RANK() OVER (PARTITION BY c_y\uFEFF)', true, unsafe('c_y<U+FEFF>', '<U+FEFF>')],
      ['LAG(orders.x\uFEFF) OVER ()', false, unsafe('x<U+FEFF>', '<U+FEFF>')],
      ['RANK() OVER (PARTITION BY orders.x\uFEFF)', false, unsafe('x<U+FEFF>', '<U+FEFF>')],
      ['c_x\u202E + 1', true, unsafe('c_x<U+202E>', '<U+202E>')],
      ['SUM(orders.amount\u202A)', false, unsafe('amount<U+202A>', '<U+202A>')],
      ['c_x\u2066 + c_y\u2069', true, unsafe('c_x<U+2066>', '<U+2066>')],
      ['SU\u2067M(c_x) OVER ()', true, unsafe('SU<U+2067>M', '<U+2067>')],
      // Every Bidi_Control character: also U+061C ARABIC LETTER MARK and the marks U+200E and U+200F.
      ['c_x\u061C + 1', true, unsafe('c_x<U+061C>', '<U+061C>')],
      ['c_x\u200E + 1', true, unsafe('c_x<U+200E>', '<U+200E>')],
      ['SUM(orders.amount\u200F)', false, unsafe('amount<U+200F>', '<U+200F>')],
    ] as Array<[string, boolean, string]>) {
      expect([sql, validateOssieSql(sql, {isField})]).toEqual([sql, {error}]);
    }
    for (const sql of ['c_x\u200B + 1', 'c_x\u00AD + 1', '"c_y\uFEFF" + 1', '"c\u202Ex" + 1', '"c\u200Fx" + 1']) {
      expect([sql, validateOssieSql(sql, {isField: true})]).toMatchObject([sql, {ok: true}]);
    }
    expect(() => loadModels(modelWith([{name: 'f', expression: {sql: 'c_x\u202E + 1'}}])))
        .toThrow(`field 'orders.f': ${unsafe('c_x<U+202E>', '<U+202E>')}`);
  });

  // kcmd prints no bidirectional control as written. A quoted name or a string may hold one, so advice whose form
  // would hold one says what to change in words instead, and the message shows nothing of it raw.
  test('gives advice in words where its form would hold a bidirectional control', () => {
    const R = '\u202E';
    const OFFSET = `'sql' calls LAG with the offset -1, which is not an unsigned integer literal of scale 0; write ` +
        'the call with the offset written as 1';
    for (const [sql, error] of [
      [`LAG("a${R}b", -1) OVER ()`, `'sql' calls LAG over a window with no ORDER BY, which LAG needs; write one ` +
           'that sorts by a column of its table, with the offset written as 1'],
      [`LAG("a${R}b", -1) OVER (ORDER BY d)`, OFFSET],
      [`LAG('a${R}b', -1) OVER (ORDER BY d)`, OFFSET],
      [`LAG(x, -1) OVER (ORDER BY "\u2067d")`, OFFSET],
      [`COUNT(DISTINCT "a${R}b") OVER (ORDER BY d)`, `'sql' calls COUNT with DISTINCT over a window with ORDER BY, ` +
           'which an aggregate with DISTINCT does not take; write the call with no ORDER BY'],
      [`SUM(ROW_NUMBER() OVER (ORDER BY "a${R}b")) OVER ()`, `'sql' calls ROW_NUMBER with OVER inside SUM, and an ` +
           'aggregate cannot hold a window function; write the window function outside the aggregate'],
    ]) {
      expect([sql, validateOssieSql(sql, {isField: true})]).toEqual([sql, {error}]);
      expect([sql, /\p{Bidi_Control}/u.test(error)]).toEqual([sql, false]);
    }
  });

  test('flag off: a 0.2.0 message shows a format character in a quoted name as before', () => {
    withOssie03('0', () => {
      const {models} = fromDocument({
        version: '0.2.0.dev0',
        semantic_model: [{
          name: 'm',
          datasets: [{
            name: 'd', source: BQ_TABLE, primary_key: ['id'],
            fields: [{name: 'id', expression: {dialects: [{dialect: 'OSSIE_SQL_2026', expression: 'id'}]}}],
          }],
          metrics: [{
            name: 'n',
            expression: {dialects: [{dialect: 'OSSIE_SQL_2026', expression: 'COUNT(d."x\u200B")'}]},
          }],
        }],
      });
      expect(expressionProblems(models[0], 'm.yaml').map(p => p.problem)).toEqual([
        `metric 'n' in model 'm' (m.yaml): expression references 'd.x\u200B', but dataset 'd' has no field ` +
        `'x\u200B'; metric expressions must reference declared fields, not physical columns.`,
      ]);
    });
  });
});

// SQL:2011 (6.10 SR 7, 8) gives RANK, DENSE_RANK, NTILE, LAG and LEAD ORDER BY
// and no frame, PERCENT_RANK, CUME_DIST and ROW_NUMBER no frame, and lets
// FIRST_VALUE, LAST_VALUE and NTH_VALUE have a frame and no ORDER BY. The
// spec's "consistently with window functions in ANSI SQL" points there.
describe('0.3.0 sql windows take what SQL:2003 and SQL:2011 give their function', () => {
  const framed = (name: string, frame: string, advised: string) =>
      `'sql' calls ${name} with the window frame ${frame}, which ${name} does not take; write it without the ` +
      `frame, as ${advised}`;
  const sortWords = (name: string) =>
      `'sql' calls ${name} over a window with no ORDER BY, which ${name} needs; write one that sorts by a column ` +
      'of its table';
  const windowRows: Array<[string, string]> = [
    // Advice that adds ORDER BY says in words what to sort by, and shows no sort key (see the test below).
    ['RANK() OVER (PARTITION BY a)', sortWords('RANK')],
    ['dense_rank() OVER (PARTITION BY a, b)', sortWords('dense_rank')],
    ['NTILE(4) OVER (PARTITION BY a)', sortWords('NTILE')],
    ['LAG(x, 1) OVER (PARTITION BY a)', sortWords('LAG')],
    ['amount - LEAD(amount) OVER ()', sortWords('LEAD')],
    // A line comment before OVER or in PARTITION BY stays out of the advice, which would end inside it.
    ['ROW_NUMBER() OVER (PARTITION BY a -- c\n ROWS UNBOUNDED PRECEDING)',
     framed('ROW_NUMBER', 'ROWS UNBOUNDED PRECEDING', 'ROW_NUMBER() OVER (PARTITION BY a)')],
    ['ROW_NUMBER() -- c\n OVER (ROWS UNBOUNDED PRECEDING)',
     framed('ROW_NUMBER', 'ROWS UNBOUNDED PRECEDING', 'ROW_NUMBER() OVER ()')],
    ['ROW_NUMBER() OVER (ORDER BY d ROWS BETWEEN 1 PRECEDING AND CURRENT ROW)',
     framed('ROW_NUMBER', 'ROWS BETWEEN 1 PRECEDING AND CURRENT ROW', 'ROW_NUMBER() OVER (ORDER BY d)')],
    ['ROW_NUMBER() OVER (ROWS UNBOUNDED PRECEDING)',
     framed('ROW_NUMBER', 'ROWS UNBOUNDED PRECEDING', 'ROW_NUMBER() OVER ()')],
    ['RANK() OVER (PARTITION BY p ORDER BY d DESC NULLS LAST RANGE UNBOUNDED PRECEDING)',
     framed('RANK', 'RANGE UNBOUNDED PRECEDING', 'RANK() OVER (PARTITION BY p ORDER BY d DESC NULLS LAST)')],
    ['NTILE(2) OVER (ORDER BY d ROWS CURRENT ROW)', framed('NTILE', 'ROWS CURRENT ROW', 'NTILE(2) OVER (ORDER BY d)')],
    ['LEAD(x) OVER (ORDER BY d ROWS 1 PRECEDING)', framed('LEAD', 'ROWS 1 PRECEDING', 'LEAD(x) OVER (ORDER BY d)')],
    // PERCENT_RANK and CUME_DIST need no ORDER BY, but take no frame.
    ['CUME_DIST() OVER (ROWS UNBOUNDED PRECEDING)',
     framed('CUME_DIST', 'ROWS UNBOUNDED PRECEDING', 'CUME_DIST() OVER ()')],
    ['percent_rank() OVER (ORDER BY d ROWS 1 PRECEDING)',
     framed('percent_rank', 'ROWS 1 PRECEDING', 'percent_rank() OVER (ORDER BY d)')],
  ];
  for (const [sql, error] of windowRows) {
    test(`refuses ${sql} and loads the advised form`, () => {
      expect(validateOssieSql(sql, {isField: true})).toEqual({error});
      const advised = error.split(/such as |, as /)[1];
      if (advised) expect(validateOssieSql(advised, {isField: true})).toMatchObject({ok: true});
    });
  }

  // No name the text reads is shown as a sort key: one would load there, but it may be a partition key, by which
  // every row of a partition is a peer, a name the text aggregates, by which an engine that groups the rows cannot
  // sort, or one that has nothing to do with the order meant. The same name spelled another way (Unicode case,
  // quotes, spaces around the period) is none of these either.
  test('says in words what to sort by, and shows no sort key', () => {
    for (const sql of [
      'LAG(orders.amount) OVER (PARTITION BY orders.id)', 'orders.amount - LAG(orders.amount, 1) OVER ()',
      'LAG(SUM(orders.amount)) OVER ()', 'LAG(SUM(orders.amount)) OVER (PARTITION BY orders.region)',
      'LAG(orders.amount) OVER (PARTITION BY orders.amount)', 'LAG(orders.amount) OVER () + SUM(orders.amount)',
      'LAG(orders.\u017Fku) OVER (PARTITION BY orders.sku)', 'LAG(orders."SKU") OVER () + SUM(orders.sku)',
      'LAG(orders . amount) OVER (PARTITION BY orders.amount)', 'LAG(orders.x) OVER () + SUM(orders.x) OVER ()',
    ]) {
      expect([sql, validateOssieSql(sql, {isField: false})]).toEqual([sql, {
        error: `'sql' calls LAG over a window with no ORDER BY, which LAG needs; write one that sorts by a field`,
      }]);
    }
    expect(validateOssieSql('RANK() OVER (PARTITION BY orders.region) + 0 * orders.amount', {isField: false}))
        .toEqual({
          error: `'sql' calls RANK over a window with no ORDER BY, which RANK needs; write one that sorts by a field`,
        });
  });

  // A text that reads no name has no sort key to show. The advice says what to sort by instead: a column of the
  // field's table, or a field of the metric's entity. A form written so loads, also in a metric, where a
  // placeholder name would not.
  test('says what to sort by when the text reads no name, and a form written so loads', () => {
    const sortBy = (head: string, what: string) => `'sql' calls ${head}; write one that sorts by ${what}`;
    const RANK = 'RANK over a window with no ORDER BY, which RANK needs';
    const RANGE = 'COUNT with the window frame RANGE 1 PRECEDING and no ORDER BY, which a RANGE frame with an ' +
        'offset needs';
    for (const [sql, opts, error, written] of [
      ['RANK() OVER ()', {isField: true}, sortBy(RANK, 'a column of its table'), 'RANK() OVER (ORDER BY o_d)'],
      ['NTILE(4) OVER (PARTITION BY 1)', {isField: true},
       sortBy('NTILE over a window with no ORDER BY, which NTILE needs', 'a column of its table'),
       'NTILE(4) OVER (PARTITION BY 1 ORDER BY o_d)'],
      ['RANK() OVER ()', {isField: false, anchor: 'orders'}, sortBy(RANK, `a field of 'orders'`),
       'RANK() OVER (ORDER BY orders.d)'],
      ['COUNT(*) OVER (RANGE 1 PRECEDING)', {isField: false, anchor: 'orders'}, sortBy(RANGE, `a field of 'orders'`),
       'COUNT(*) OVER (ORDER BY orders.d RANGE 1 PRECEDING)'],
      ['COUNT(*) OVER (RANGE 1 PRECEDING)', {isField: true}, sortBy(RANGE, 'a column of its table'),
       'COUNT(*) OVER (ORDER BY o_d RANGE 1 PRECEDING)'],
      // Names in AGG name metrics, so they give no sort key.
      ['AGG(orders.m) - LAG(AGG(orders.m)) OVER ()', {isField: false},
       sortBy('LAG over a window with no ORDER BY, which LAG needs', 'a field'),
       'AGG(orders.m) - LAG(AGG(orders.m)) OVER (ORDER BY orders.d)'],
      // The words name every other change the call needs too, so the form they describe loads.
      ['RANK() OVER (ROWS UNBOUNDED PRECEDING)', {isField: false, anchor: 'orders'},
       `${sortBy(RANK, `a field of 'orders'`)}, with no frame`, 'RANK() OVER (ORDER BY orders.d)'],
      ['NTILE(4) OVER (ROWS 1 PRECEDING)', {isField: true},
       `${sortBy('NTILE over a window with no ORDER BY, which NTILE needs', 'a column of its table')}, with no frame`,
       'NTILE(4) OVER (ORDER BY o_d)'],
      ['LAG(1, -1) OVER ()', {isField: false, anchor: 'orders'},
       `${sortBy('LAG over a window with no ORDER BY, which LAG needs', `a field of 'orders'`)}, with the offset ` +
           'written as 1',
       'LAG(1, 1) OVER (ORDER BY orders.d)'],
      ['COUNT(*) OVER (RANGE 1 FOLLOWING)', {isField: false, anchor: 'orders'},
       `${sortBy('COUNT with the window frame RANGE 1 FOLLOWING and no ORDER BY, which a RANGE frame with an offset ' +
                 'needs',
                 `a field of 'orders'`)}, with the frame written as RANGE BETWEEN CURRENT ROW AND 1 FOLLOWING`,
       'COUNT(*) OVER (ORDER BY orders.d RANGE BETWEEN CURRENT ROW AND 1 FOLLOWING)'],
      // The only name is a frame offset, which is no sort key.
      ['COUNT(*) OVER (RANGE c_n PRECEDING)', {isField: true},
       `${sortBy('COUNT with the window frame RANGE c_n PRECEDING and no ORDER BY, which a RANGE frame with an ' +
                 'offset needs',
                 'a column of its table')}, with the frame written as RANGE 1 PRECEDING`,
       'COUNT(*) OVER (ORDER BY o_d RANGE 1 PRECEDING)'],
      // A name in a literal argument slot is written as 1, so it is no sort key either.
      ['NTILE(n) OVER ()', {isField: false, anchor: 'orders'},
       `${sortBy('NTILE over a window with no ORDER BY, which NTILE needs', `a field of 'orders'`)}, with the number ` +
           'of tiles written as 1',
       'NTILE(1) OVER (ORDER BY orders.d)'],
      ['NTH_VALUE(1, n) OVER (RANGE 1 PRECEDING)', {isField: false, anchor: 'orders'},
       `${sortBy('NTH_VALUE with the window frame RANGE 1 PRECEDING and no ORDER BY, which a RANGE frame with an ' +
                 'offset needs',
                 `a field of 'orders'`)}, with the row number written as 1`,
       'NTH_VALUE(1, 1) OVER (ORDER BY orders.d RANGE 1 PRECEDING)'],
      ['NTH_VALUE(1, -2) OVER (RANGE BETWEEN 1 FOLLOWING AND o_n PRECEDING)', {isField: true},
       `${sortBy('NTH_VALUE with the window frame RANGE BETWEEN 1 FOLLOWING AND o_n PRECEDING and no ORDER BY, ' +
                 'which a RANGE frame with an offset needs',
                 'a column of its table')}, with the row number written as 1 and the frame written as RANGE ` +
           'BETWEEN 1 PRECEDING AND 1 FOLLOWING',
       'NTH_VALUE(1, 1) OVER (ORDER BY o_d RANGE BETWEEN 1 PRECEDING AND 1 FOLLOWING)'],
    ] as Array<[string, {isField: boolean; anchor?: string}, string, string]>) {
      expect(validateOssieSql(sql, opts)).toEqual({error});
      expect(validateOssieSql(written, opts)).toMatchObject({ok: true});
    }
    // On load, the metric's entity is the one it names.
    const anchored = (sql: string) =>
        modelWith([{name: 'd', expression: {sql: 'o_d'}}], [{name: 'm', entity: 'orders', expression: {sql}}]);
    expect(() => loadModels(anchored('RANK() OVER ()'))).toThrow(`metric 'm': ${sortBy(RANK, `a field of 'orders'`)}`);
    expect(expressionProblems(loadModels(anchored('RANK() OVER (ORDER BY orders.d)')).models[0], 'retail.yaml'))
        .toEqual([]);
    // A model built in memory skips the load, and push's checks give the same refusal.
    const model = loadModels(anchored('RANK() OVER (ORDER BY orders.d)')).models[0];
    model.metrics = [{name: 'm', entity: 'orders', authoredEntity: 'orders', sql: 'RANK() OVER ()'}];
    expect(expressionProblems(model, 'retail.yaml').map(p => p.problem)).toEqual([
      `metric 'm' in model 'retail' (retail.yaml): ${sortBy(RANK, `a field of 'orders'`)}.`,
    ]);
    // An empty entity names nothing, so the advice names no entity.
    expect(() => loadModels(modelWith([], [{name: 'm', entity: '', expression: {sql: 'RANK() OVER ()'}}])))
        .toThrow(`metric 'm': ${sortBy(RANK, 'a field')}`);
    expect(validateOssieSql('RANK() OVER ()', {isField: false, anchor: ''})).toEqual({error: sortBy(RANK, 'a field')});
    // A vanilla metric names its entity in a GOOGLE block; the load reads it there, as push's checks do.
    const vanilla = (data: string) => JSON.stringify({
      version: '0.3.0.dev0',
      name: 'retail',
      datasets: [{name: 'orders', source: BQ_TABLE, primary_key: ['id'], fields: [{name: 'id', expression: {sql: 'o_id'}}]}],
      metrics: [{
        name: 'm', expression: {sql: 'RANK() OVER ()'},
        custom_extensions: [{vendor_name: 'GOOGLE', data}],
      }],
    });
    expect(() => loadModels(vanilla('{"entity": "orders"}'))).toThrow(`metric 'm': ${sortBy(RANK, `a field of 'orders'`)}`);
    // An entity the model does not declare has no field to sort by, so the advice names none, and once the sql
    // loads, the load says the entity names nothing.
    const nope = (sql: string) => modelWith([], [{name: 'm', entity: 'Nope', expression: {sql}}]);
    expect(() => loadModels(nope('RANK() OVER ()'))).toThrow(`metric 'm': ${sortBy(RANK, 'a field')}`);
    expect(() => loadModels(nope('RANK() OVER (ORDER BY orders.id)')))
        .toThrow(`metric 'm': 'entity' names 'Nope', which is not an entity in this model.`);
    const undeclared = loadModels(modelWith([])).models[0];
    undeclared.metrics = [{name: 'm', entity: 'Nope', authoredEntity: 'Nope', sql: 'RANK() OVER ()'}];
    expect(expressionProblems(undeclared, 'retail.yaml').map(p => p.problem))
        .toContain(`metric 'm' in model 'retail' (retail.yaml): ${sortBy(RANK, 'a field')}.`);
    expect(() => loadModels(vanilla('{"entity": ""}'))).toThrow(`metric 'm': ${sortBy(RANK, 'a field')}`);
  });

  // A name outside the call is no sort key, nor is one in a literal argument, which advice writes as 1.
  test('takes no sort key from outside the call or from a literal argument', () => {
    expect(validateOssieSql('RANK() OVER () + COUNT(*) OVER (ROWS o_n PRECEDING)', {isField: false, anchor: 'orders'}))
        .toEqual({
          error: `'sql' calls RANK over a window with no ORDER BY, which RANK needs; write one that sorts by a field ` +
              `of 'orders'`,
        });
    expect(validateOssieSql('LAG(1, o_n) OVER ()', {isField: true})).toEqual({
      error: `'sql' calls LAG over a window with no ORDER BY, which LAG needs; write one that sorts by a column of ` +
          'its table, with the offset written as 1',
    });
  });

  // SQL:2011 (6.10 Format, SR 7 i, 7 j, 8 a): NTILE's number of tiles and NTH_VALUE's row number are literals of
  // scale 0, which may have a sign, and SQL:2011's General Rules raise an exception for one below 1 (GR 1 a,
  // 1 d), which kcmd refuses before. LAG and LEAD's offset is an exact numeric literal of scale 0, with no sign.
  // A literal such as 4. has scale 0 (5.3 SR 22).
  test('refuses an NTILE, NTH_VALUE, LAG or LEAD argument SQL:2011 does not take, and loads the advised form', () => {
    const argument = (name: string, role: string, written: string, least: boolean, advised: string) =>
        `'sql' calls ${name} with the ${role} ${written}, which is not an ${least ? '' : 'unsigned '}integer literal of ${
            least ? 'scale 0 and at least 1' : 'scale 0'}; write one, such as ${advised}`;
    for (const [sql, error] of [
      ['NTILE(o_x) OVER (ORDER BY d)', argument('NTILE', 'number of tiles', 'o_x', true, 'NTILE(1) OVER (ORDER BY d)')],
      ['ntile(0) OVER (ORDER BY d)', argument('ntile', 'number of tiles', '0', true, 'ntile(1) OVER (ORDER BY d)')],
      ['NTILE(-1) OVER (ORDER BY d)', argument('NTILE', 'number of tiles', '-1', true, 'NTILE(1) OVER (ORDER BY d)')],
      ['NTILE(4.0) OVER (ORDER BY d)', argument('NTILE', 'number of tiles', '4.0', true, 'NTILE(1) OVER (ORDER BY d)')],
      ['NTILE(2.5) OVER (PARTITION BY p ORDER BY d)',
       argument('NTILE', 'number of tiles', '2.5', true, 'NTILE(1) OVER (PARTITION BY p ORDER BY d)')],
      ['NTH_VALUE(x, o_n) OVER (ORDER BY d ROWS UNBOUNDED PRECEDING)',
       argument('NTH_VALUE', 'row number', 'o_n', true, 'NTH_VALUE(x, 1) OVER (ORDER BY d ROWS UNBOUNDED PRECEDING)')],
      ['NTH_VALUE(x, 0) OVER (ORDER BY d)', argument('NTH_VALUE', 'row number', '0', true, 'NTH_VALUE(x, 1) OVER (ORDER BY d)')],
      ['LAG(x, o_n) OVER (ORDER BY d)', argument('LAG', 'offset', 'o_n', false, 'LAG(x, 1) OVER (ORDER BY d)')],
      ['LAG(x, -1) OVER (ORDER BY d)', argument('LAG', 'offset', '-1', false, 'LAG(x, 1) OVER (ORDER BY d)')],
      ['LAG(x, +1) OVER (ORDER BY d)', argument('LAG', 'offset', '+1', false, 'LAG(x, 1) OVER (ORDER BY d)')],
      ['LEAD(x, 1.5, 0) OVER (ORDER BY d)', argument('LEAD', 'offset', '1.5', false, 'LEAD(x, 1, 0) OVER (ORDER BY d)')],
      ['LEAD(x, (1)) -- c\n OVER (ORDER BY d)', argument('LEAD', 'offset', '(1)', false, 'LEAD(x, 1) OVER (ORDER BY d)')],
    ] as Array<[string, string]>) {
      expect(validateOssieSql(sql, {isField: true})).toEqual({error});
      expect(validateOssieSql(error.split('such as ')[1], {isField: true})).toMatchObject({ok: true});
    }
    for (const sql of [
      'NTILE(4) OVER (ORDER BY d)', 'NTH_VALUE(x, 1) OVER (ORDER BY d)', 'LAG(x) OVER (ORDER BY d)',
      'LAG(x, 0) OVER (ORDER BY d)', 'LEAD(x, 2, o_default) OVER (ORDER BY d)',
      'NTILE(+4) OVER (ORDER BY d)', 'NTILE(4.) OVER (ORDER BY d)', 'NTH_VALUE(x, +2) OVER (ORDER BY d)',
      'LAG(x, 1.) OVER (ORDER BY d)', 'LEAD(x, 0.) OVER (ORDER BY d)',
    ]) {
      expect(validateOssieSql(sql, {isField: true})).toMatchObject({ok: true});
    }
  });

  test('takes ROW_NUMBER, PERCENT_RANK and CUME_DIST without ORDER BY, and a frame on FIRST_VALUE, LAST_VALUE and NTH_VALUE', () => {
    for (const sql of [
      'ROW_NUMBER() OVER ()', 'ROW_NUMBER() OVER (PARTITION BY p)', 'PERCENT_RANK() OVER ()',
      'CUME_DIST() OVER (PARTITION BY p)', 'FIRST_VALUE(x) OVER (ROWS UNBOUNDED PRECEDING)',
      'LAST_VALUE(x) OVER ()', 'NTH_VALUE(x, 2) OVER (ORDER BY d ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)',
      'FIRST_VALUE(x) OVER (PARTITION BY p ORDER BY d RANGE BETWEEN 1 PRECEDING AND 1 FOLLOWING)',
    ]) {
      expect(validateOssieSql(sql, {isField: true})).toMatchObject({ok: true});
    }
  });
});

// SQL:2003 (7.11): an offset is an unsigned value, an integer for ROWS, and
// a frame runs forward: it neither starts at UNBOUNDED FOLLOWING nor ends at
// UNBOUNDED PRECEDING, and a bound after CURRENT ROW or n FOLLOWING is not
// before it. A frame of one bound ends at the current row. The spec's four
// frames are examples, so every frame 7.11 takes is taken.
describe('0.3.0 sql frames are those SQL:2003 takes', () => {
  const frame = (written: string, why: string, advice: string, advised: string) =>
      `'sql' writes the window frame ${written}, ${why}; ${advice}, such as ${advised}`;
  const frameRows: Array<[string, string]> = [
    ['ROWS BETWEEN UNBOUNDED FOLLOWING AND CURRENT ROW',
     frame('ROWS BETWEEN UNBOUNDED FOLLOWING AND CURRENT ROW', 'which starts after it ends',
           'write the earlier bound first', 'ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING')],
    ['ROWS BETWEEN CURRENT ROW AND 1 PRECEDING',
     frame('ROWS BETWEEN CURRENT ROW AND 1 PRECEDING', 'which starts after it ends',
           'write the earlier bound first', 'ROWS BETWEEN 1 PRECEDING AND CURRENT ROW')],
    ['RANGE BETWEEN 2 FOLLOWING AND 1 PRECEDING',
     frame('RANGE BETWEEN 2 FOLLOWING AND 1 PRECEDING', 'which starts after it ends',
           'write the earlier bound first', 'RANGE BETWEEN 1 PRECEDING AND 2 FOLLOWING')],
    ['ROWS BETWEEN 1 FOLLOWING AND CURRENT ROW',
     frame('ROWS BETWEEN 1 FOLLOWING AND CURRENT ROW', 'which starts after it ends',
           'write the earlier bound first', 'ROWS BETWEEN CURRENT ROW AND 1 FOLLOWING')],
    ['ROWS BETWEEN CURRENT ROW AND UNBOUNDED PRECEDING',
     frame('ROWS BETWEEN CURRENT ROW AND UNBOUNDED PRECEDING', 'which starts after it ends',
           'write the earlier bound first', 'ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW')],
    ['ROWS 1 FOLLOWING',
     frame('ROWS 1 FOLLOWING', 'which starts after it ends at the current row',
           'write the earlier bound first', 'ROWS BETWEEN CURRENT ROW AND 1 FOLLOWING')],
    ['rows unbounded following',
     frame('rows unbounded following', 'which starts after it ends at the current row',
           'write the earlier bound first', 'ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING')],
    ['ROWS BETWEEN UNBOUNDED FOLLOWING AND UNBOUNDED FOLLOWING',
     frame('ROWS BETWEEN UNBOUNDED FOLLOWING AND UNBOUNDED FOLLOWING', 'which starts at UNBOUNDED FOLLOWING',
           'a frame cannot start there, so start it earlier', 'ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING')],
    ['RANGE BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED PRECEDING',
     frame('RANGE BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED PRECEDING', 'which ends at UNBOUNDED PRECEDING',
           'a frame cannot end there, so end it later', 'RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW')],
    ['ROWS BETWEEN o_n PRECEDING AND CURRENT ROW',
     frame('ROWS BETWEEN o_n PRECEDING AND CURRENT ROW', 'whose offset o_n is not an unsigned integer literal of scale 0',
           'write a whole number of rows', 'ROWS BETWEEN 1 PRECEDING AND CURRENT ROW')],
    ['ROWS BETWEEN 1 PRECEDING AND 1.5 FOLLOWING',
     frame('ROWS BETWEEN 1 PRECEDING AND 1.5 FOLLOWING', 'whose offset 1.5 is not an unsigned integer literal of scale 0',
           'write a whole number of rows', 'ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING')],
    ['ROWS -1 PRECEDING',
     frame('ROWS -1 PRECEDING', 'whose offset -1 is not an unsigned integer literal of scale 0', 'write a whole number of rows',
           'ROWS 1 PRECEDING')],
    ['ROWS +1 PRECEDING',
     frame('ROWS +1 PRECEDING', 'whose offset +1 is not an unsigned integer literal of scale 0', 'write a whole number of rows',
           'ROWS 1 PRECEDING')],
    ["RANGE BETWEEN '7' PRECEDING AND CURRENT ROW",
     frame("RANGE BETWEEN '7' PRECEDING AND CURRENT ROW", "whose offset '7' is not an unsigned number",
           'write an unsigned number', 'RANGE BETWEEN 1 PRECEDING AND CURRENT ROW')],
    // An offset that is not a literal comes first, and the advice puts the bounds in order too.
    ['ROWS BETWEEN CURRENT ROW AND o.n PRECEDING',
     frame('ROWS BETWEEN CURRENT ROW AND o.n PRECEDING', 'whose offset o.n is not an unsigned integer literal of scale 0',
           'write a whole number of rows', 'ROWS BETWEEN 1 PRECEDING AND CURRENT ROW')],
  ];
  for (const [written, error] of frameRows) {
    test(`refuses ${written} and loads the advised frame`, () => {
      expect(validateOssieSql(`SUM(x) OVER (ORDER BY d ${written})`, {isField: true})).toEqual({error});
      const advised = error.split('such as ')[1];
      expect(validateOssieSql(`SUM(x) OVER (ORDER BY d ${advised})`, {isField: true})).toMatchObject({ok: true});
    });
  }

  // SQL:2003 (7.11): a RANGE frame with an offset sorts by exactly one key. The advice keeps the first key, or
  // says in words what to sort by, as the window advice does, and writes the frame as SQL:2003 takes it.
  test('refuses a RANGE frame with an offset and other than one sort key, and loads the advised form', () => {
    const keys = (sql: string, frame: string, which: string, advised: string) =>
        `'sql' calls ${sql} with the window frame ${frame} and ${which}; write one sort key, such as ${advised}`;
    const NONE = 'no ORDER BY, which a RANGE frame with an offset needs';
    for (const [sql, error] of [
      ['SUM(x) OVER (RANGE 1 PRECEDING)',
       `'sql' calls SUM with the window frame RANGE 1 PRECEDING and ${NONE}; write one that sorts by a column of ` +
           'its table'],
      // The words also name the frame change.
      ['COUNT(*) FILTER (WHERE y > 0) OVER (PARTITION BY p RANGE BETWEEN CURRENT ROW AND o_n PRECEDING)',
       `'sql' calls COUNT with the window frame RANGE BETWEEN CURRENT ROW AND o_n PRECEDING and ${NONE}; write ` +
           'one that sorts by a column of its table, with the frame written as RANGE BETWEEN 1 PRECEDING AND ' +
           'CURRENT ROW'],
      ['SUM(x) OVER (ORDER BY a DESC, b RANGE BETWEEN 1 PRECEDING AND 1 FOLLOWING)',
       keys('SUM', 'RANGE BETWEEN 1 PRECEDING AND 1 FOLLOWING',
            '2 ORDER BY keys, where a RANGE frame with an offset takes one',
            'SUM(x) OVER (ORDER BY a DESC RANGE BETWEEN 1 PRECEDING AND 1 FOLLOWING)')],
    ] as Array<[string, string]>) {
      expect(validateOssieSql(sql, {isField: true})).toEqual({error});
      const advised = error.split('such as ')[1];
      if (advised) expect(validateOssieSql(advised, {isField: true})).toMatchObject({ok: true});
    }
    for (const sql of [
      'SUM(x) OVER (RANGE BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)',
      'SUM(x) OVER (ORDER BY a, b RANGE UNBOUNDED PRECEDING)', 'SUM(x) OVER (ROWS 2 PRECEDING)',
      'SUM(x) OVER (ORDER BY a ROWS BETWEEN 1 PRECEDING AND CURRENT ROW)',
    ]) {
      expect(validateOssieSql(sql, {isField: true})).toMatchObject({ok: true});
    }
  });

  test('refuses a frame SQL:2003 does not take on FIRST_VALUE, LAST_VALUE and NTH_VALUE too', () => {
    expect(validateOssieSql('NTH_VALUE(x, 2) OVER (ORDER BY d ROWS BETWEEN CURRENT ROW AND 1 PRECEDING)', {isField: true}))
        .toEqual({error: frame('ROWS BETWEEN CURRENT ROW AND 1 PRECEDING', 'which starts after it ends',
                               'write the earlier bound first', 'ROWS BETWEEN 1 PRECEDING AND CURRENT ROW')});
  });

  test('takes the spec\'s four frames and every other frame SQL:2003 takes', () => {
    for (const written of [
      'ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW', 'ROWS BETWEEN 3 PRECEDING AND CURRENT ROW',
      'ROWS BETWEEN 3 PRECEDING AND 3 FOLLOWING', 'RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW',
      'ROWS UNBOUNDED PRECEDING', 'ROWS 2 PRECEDING', 'ROWS CURRENT ROW', 'ROWS BETWEEN CURRENT ROW AND CURRENT ROW',
      'ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING', 'RANGE BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING',
      'ROWS BETWEEN 1 FOLLOWING AND 3 FOLLOWING', 'RANGE BETWEEN 1.5 PRECEDING AND 2 FOLLOWING',
      'ROWS BETWEEN 0 PRECEDING AND 0 FOLLOWING',
      // A ROWS offset such as 1. has scale 0 (SQL:2011 5.3 SR 22, 7.11 SR 11 b).
      'ROWS 1. PRECEDING', 'ROWS BETWEEN 1. PRECEDING AND 2. FOLLOWING',
      // Two offsets of one direction may come in any order: SQL:2003 takes the empty frame.
      'ROWS BETWEEN 1 PRECEDING AND 2 PRECEDING', 'ROWS BETWEEN 3 FOLLOWING AND 1 FOLLOWING',
    ]) {
      expect(validateOssieSql(`AVG(x) OVER (ORDER BY d ${written})`, {isField: true})).toMatchObject({ok: true});
    }
  });
});

// SQL:2011 (6.10 SR 13): when the window has ORDER BY or a frame, an aggregate
// over it has no DISTINCT and no WITHIN GROUP. MEDIAN, which the spec calls
// the 50th percentile, takes a window as PERCENTILE_CONT does. SQL:2011
// (7.11 SR 7, with 6.10 SR 11 f): a window holds no window function.
describe('0.3.0 sql windows take what SQL:2011 gives DISTINCT, WITHIN GROUP and the window itself', () => {
  const unordered = (call: string, what: string, has: string, advised: string) =>
      `'sql' calls ${call}${what ? ` with ${what}` : ''} over a window with ${has}, which ${
          what ? `an aggregate with ${what}` : call} does not take; write its window without ORDER BY or a ` +
      `frame, as ${advised}`;
  const inWindow = (inner: string, outer: string, advised: string) =>
      `'sql' calls ${inner} with OVER inside the window of ${outer}, and a window cannot hold a window function; ` +
      `write the window function outside the window, such as ${advised}`;
  const rows: Array<[string, boolean, string]> = [
    ['COUNT(DISTINCT x) OVER (ORDER BY d)', true,
     unordered('COUNT', 'DISTINCT', 'ORDER BY', 'COUNT(DISTINCT x) OVER ()')],
    ['SUM(DISTINCT x) OVER (PARTITION BY p ROWS UNBOUNDED PRECEDING)', true,
     unordered('SUM', 'DISTINCT', 'a frame', 'SUM(DISTINCT x) OVER (PARTITION BY p)')],
    ['avg(DISTINCT x) OVER (PARTITION BY p ORDER BY d ROWS 1 PRECEDING)', true,
     unordered('avg', 'DISTINCT', 'ORDER BY and a frame', 'avg(DISTINCT x) OVER (PARTITION BY p)')],
    // DISTINCT comes before the RANGE sort key rule, and its advice drops the frame too.
    ['COUNT(DISTINCT x) OVER (RANGE 1 PRECEDING)', true,
     unordered('COUNT', 'DISTINCT', 'a frame', 'COUNT(DISTINCT x) OVER ()')],
    ['PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY x) OVER (ORDER BY d)', true,
     unordered('PERCENTILE_CONT', 'WITHIN GROUP', 'ORDER BY', 'PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY x) OVER ()')],
    ['PERCENTILE_DISC(0.5) WITHIN GROUP (ORDER BY x) OVER (PARTITION BY p ROWS UNBOUNDED PRECEDING)', true,
     unordered('PERCENTILE_DISC', 'WITHIN GROUP', 'a frame',
               'PERCENTILE_DISC(0.5) WITHIN GROUP (ORDER BY x) OVER (PARTITION BY p)')],
    ['MEDIAN(x) OVER (ORDER BY d)', true, unordered('MEDIAN', '', 'ORDER BY', 'MEDIAN(x) OVER ()')],
    ['SUM(x) OVER (PARTITION BY ROW_NUMBER() OVER (ORDER BY d))', true,
     inWindow('ROW_NUMBER', 'SUM', 'ROW_NUMBER() OVER (ORDER BY d)')],
    ['RANK() OVER (ORDER BY SUM(x) OVER ())', true, inWindow('SUM', 'RANK', 'SUM(x) OVER ()')],
    ['SUM(x) OVER (ORDER BY LAG(d) OVER (ORDER BY d) DESC)', true,
     inWindow('LAG', 'SUM', 'LAG(d) OVER (ORDER BY d)')],
    // A window function in a window comes before the rules of the window's own function, whose advice would
    // repeat it.
    ['RANK() OVER (PARTITION BY ROW_NUMBER() OVER (ORDER BY d))', true,
     inWindow('ROW_NUMBER', 'RANK', 'ROW_NUMBER() OVER (ORDER BY d)')],
    // A call is checked after the calls inside it, so the aggregate that holds the window function in the window
    // gives the refusal.
    ['RANK() OVER (ORDER BY SUM(ROW_NUMBER() OVER (ORDER BY orders.d)))', false,
     `'sql' calls ROW_NUMBER with OVER inside SUM, and an aggregate cannot hold a window function; write the ` +
         'window function outside the aggregate, such as ROW_NUMBER() OVER (ORDER BY orders.d)'],
    // The window function's own problem comes first, so the advice that shows it loads.
    ['SUM(x) OVER (ORDER BY LAG(d, -1) OVER (ORDER BY d) RANGE 1 PRECEDING)', true,
     `'sql' calls LAG with the offset -1, which is not an unsigned integer literal of scale 0; write one, such as ` +
         'LAG(d, 1) OVER (ORDER BY d)'],
    // A window function inside the call with DISTINCT gives its own problem first, so the advice that shows it loads.
    ['COUNT(DISTINCT RANK() OVER ()) OVER (ORDER BY orders.d)', false,
     `'sql' calls RANK over a window with no ORDER BY, which RANK needs; write one that sorts by a field`],
  ];
  for (const [sql, isField, error] of rows) {
    test(`refuses ${sql} and loads the advised form`, () => {
      expect(validateOssieSql(sql, {isField})).toEqual({error});
      const form = error.split(/such as |, as /)[1];
      if (form !== undefined) {
        expect(validateOssieSql(form, {isField})).toMatchObject({ok: true});
      }
    });
  }

  // With PARTITION BY only, or OVER (), the window has no ordering clause and no frame. An aggregate in a
  // window is taken (6.9 SR 7), and so is a window function in a value argument of LAG, LEAD, FIRST_VALUE,
  // LAST_VALUE and NTH_VALUE, since no rule refuses it.
  test('takes DISTINCT, WITHIN GROUP and MEDIAN over a window with no ORDER BY or frame, and window functions it allows', () => {
    for (const [sql, isField] of [
      ['COUNT(DISTINCT x) OVER (PARTITION BY p)', true], ['SUM(DISTINCT x) OVER ()', true],
      ['PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY x) OVER (PARTITION BY p)', true],
      ['PERCENTILE_DISC(0.5) WITHIN GROUP (ORDER BY x) OVER ()', true], ['MEDIAN(x) OVER (PARTITION BY p)', true],
      ['RANK() OVER (ORDER BY SUM(orders.amount))', false],
      ['SUM(orders.amount) OVER (PARTITION BY orders.id ORDER BY MAX(orders.d))', false],
      ['LAG(ROW_NUMBER() OVER (ORDER BY d)) OVER (ORDER BY d)', true],
      ['FIRST_VALUE(RANK() OVER (ORDER BY d)) OVER (PARTITION BY p)', true],
      ['NTH_VALUE(SUM(x) OVER (), 1) OVER (ORDER BY d)', true],
      // AGG and what it holds keep their own rules (b/591942009), in a window too.
      ['RANK() OVER (ORDER BY AGG(orders.m))', false],
      ['SUM(orders.x) OVER (PARTITION BY AGG(LAG(orders.m) OVER (ORDER BY orders.d)))', false],
    ] as Array<[string, boolean]>) {
      expect([sql, validateOssieSql(sql, {isField})]).toMatchObject([sql, {ok: true}]);
    }
  });
});

// SQL:2003 (10.9): an aggregate holds no window function, and no other
// aggregate unless it is the aggregate of a window function, as in
// SUM(SUM(x)) OVER (). AGG keeps its own rules (b/591942009).
describe('0.3.0 sql aggregates hold no aggregate or window function', () => {
  const inside = (inner: string, outer: string, advised: string) =>
      `'sql' calls ${inner} inside ${outer}, and an aggregate without OVER cannot hold another aggregate; ` +
      `aggregate once, such as ${advised}`;
  const windowInside = (inner: string, outer: string, advised: string) =>
      `'sql' calls ${inner} with OVER inside ${outer}, and an aggregate cannot hold a window function; ` +
      `write the window function outside the aggregate, such as ${advised}`;
  const ordered = (inner: string, outer: string, advised: string) =>
      `'sql' calls ${inner} inside ${outer}, and an aggregate with WITHIN GROUP cannot hold another aggregate; ` +
      `aggregate once, such as ${advised}`;
  const nestingRows: Array<[string, boolean, string]> = [
    ['SUM(SUM(orders.amount))', false, inside('SUM', 'SUM', 'SUM(orders.amount)')],
    ['max(ABS(min(orders.amount)))', false, inside('min', 'max', 'min(orders.amount)')],
    ['COUNT(DISTINCT AVG(orders.amount))', false, inside('AVG', 'COUNT', 'AVG(orders.amount)')],
    ['SUM(orders.amount) FILTER (WHERE MAX(orders.d) > 0)', false, inside('MAX', 'SUM', 'MAX(orders.d)')],
    ['PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY COUNT(*))', false, inside('COUNT', 'PERCENTILE_CONT', 'COUNT(*)')],
    ['SUM(SUM(SUM(orders.amount))) OVER ()', false, inside('SUM', 'SUM', 'SUM(orders.amount)')],
    ['SUM(ROW_NUMBER() OVER (ORDER BY orders.d))', false,
     windowInside('ROW_NUMBER', 'SUM', 'ROW_NUMBER() OVER (ORDER BY orders.d)')],
    ['AVG(SUM(orders.amount) OVER ())', false, windowInside('SUM', 'AVG', 'SUM(orders.amount) OVER ()')],
    ['SUM(SUM(x) OVER (PARTITION BY y)) OVER ()', true, windowInside('SUM', 'SUM', 'SUM(x) OVER (PARTITION BY y)')],
    ['COUNT(*) FILTER (WHERE LAG(x) OVER (ORDER BY d) > 0) OVER ()', true,
     windowInside('LAG', 'COUNT', 'LAG(x) OVER (ORDER BY d)')],
    // SQL:2011 (10.9 SR 9 b): PERCENTILE_CONT and PERCENTILE_DISC hold no aggregate in their argument or
    // WITHIN GROUP, with OVER too, and this comes before the rule on their window, whose advice would show it.
    ['PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY SUM(orders.amount)) OVER ()', false,
     ordered('SUM', 'PERCENTILE_CONT', 'SUM(orders.amount)')],
    ['PERCENTILE_DISC(AVG(orders.p)) WITHIN GROUP (ORDER BY orders.x) OVER (PARTITION BY orders.id)', false,
     ordered('AVG', 'PERCENTILE_DISC', 'AVG(orders.p)')],
    ['PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY SUM(orders.amount)) OVER (ORDER BY orders.d)', false,
     ordered('SUM', 'PERCENTILE_CONT', 'SUM(orders.amount)')],
    // MEDIAN, the spec's 50th percentile, is read as PERCENTILE_CONT here too.
    ['MEDIAN(SUM(orders.amount)) OVER ()', false,
     `'sql' calls SUM inside MEDIAN, and MEDIAN cannot hold another aggregate; aggregate once, such as ` +
         'SUM(orders.amount)'],
    ['median(AVG(orders.p)) OVER (ORDER BY orders.d)', false,
     `'sql' calls AVG inside median, and median cannot hold another aggregate; aggregate once, such as ` +
         'AVG(orders.p)'],
    // The held call's own problem comes first, so the advice that shows it loads.
    ['SUM(SUM(MAX(orders.amount)))', false, inside('MAX', 'SUM', 'MAX(orders.amount)')],
  ];
  for (const [sql, isField, error] of nestingRows) {
    test(`refuses ${sql} and loads the advised form`, () => {
      expect(validateOssieSql(sql, {isField})).toEqual({error});
      expect(validateOssieSql(error.split('such as ')[1], {isField})).toMatchObject({ok: true});
    });
  }

  test('takes an aggregate in a window function, its window, and AGG under its own rules', () => {
    for (const sql of [
      'SUM(SUM(orders.amount)) OVER ()', 'RANK() OVER (ORDER BY SUM(orders.amount) DESC)',
      'LAG(SUM(orders.amount), 1) OVER (ORDER BY orders.d)', 'SUM(orders.amount) OVER (ORDER BY MAX(orders.d))',
      'SUM(orders.amount) / NULLIF(SUM(orders.n), 0)', 'SUM(AGG(orders.rev))',
      // 6.9 SR 5 binds only an aggregate without OVER, and FILTER is outside PERCENTILE_CONT (10.9 Format).
      'SUM(orders.amount) FILTER (WHERE SUM(orders.n) > 0) OVER ()',
      'PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY orders.x) FILTER (WHERE SUM(orders.n) > 0) OVER ()',
      'MEDIAN(orders.x) FILTER (WHERE SUM(orders.n) > 0) OVER (PARTITION BY orders.id)',
    ]) {
      expect(validateOssieSql(sql, {isField: false})).toMatchObject({ok: true});
    }
  });

  test('a line comment before OVER stays out of the advice', () => {
    expect(validateOssieSql('SUM(ROW_NUMBER() -- c\n OVER (ORDER BY orders.d))', {isField: false})).toEqual({
      error: windowInside('ROW_NUMBER', 'SUM', 'ROW_NUMBER() OVER (ORDER BY orders.d)'),
    });
  });

  // One refusal: CAST values in text order with the vocabulary first. Then each call after the calls inside it,
  // and calls side by side in text order.
  test('gives CAST values first, then the first call whose inner calls have no problem', () => {
    expect(validateOssieSql('RANK() OVER () + CAST(x AS VARCHAR(0))', {isField: true})).toEqual({
      error: `'sql' casts to VARCHAR(0), whose length is 0; write a length of at least 1, such as VARCHAR(255)`,
    });
    expect(validateOssieSql('SUM(SUM(orders.amount)) + RANK() OVER ()', {isField: false})).toEqual({
      error: inside('SUM', 'SUM', 'SUM(orders.amount)'),
    });
    expect(validateOssieSql('RANK() OVER () + SUM(SUM(orders.amount))', {isField: false})).toEqual({
      error: `'sql' calls RANK over a window with no ORDER BY, which RANK needs; write one that sorts by a field`,
    });
  });

  test('a field gives an aggregate without OVER its own refusal first', () => {
    expect(validateOssieSql('SUM(SUM(x))', {isField: true})).toEqual({
      error: `'sql' of 'expression': a field expression must be scalar and cannot call aggregate function SUM ` +
          'without an OVER clause; define the aggregation as a metric instead',
    });
  });

  test('refuses on load, with its place in the model', () => {
    expect(() => loadModels(modelWith([], [{name: 'm', expression: {sql: 'SUM(SUM(orders.id))'}}])))
        .toThrow(`metric 'm': ${inside('SUM', 'SUM', 'SUM(orders.id)')}`);
    expect(() => loadModels(modelWith([{name: 'r', expression: {sql: 'LAG(o_x) OVER (PARTITION BY o_a)'}}])))
        .toThrow(`field 'orders.r': 'sql' calls LAG over a window with no ORDER BY, which LAG needs; write one ` +
                 'that sorts by a column of its table');
    expect(() => loadModels(modelWith([{name: 'r', expression: {sql: 'LAG(o_x, -1) OVER (ORDER BY o_d)'}}])))
        .toThrow(`field 'orders.r': 'sql' calls LAG with the offset -1, which is not an unsigned integer literal ` +
                 'of scale 0; write one, such as LAG(o_x, 1) OVER (ORDER BY o_d)');
  });

  test('refuses in a profile file and in a GOOGLE-block profile, with its place in the model', () => {
    const frame = `'sql' writes the window frame ROWS 1 FOLLOWING, which starts after it ends at the current row; ` +
        'write the earlier bound first, such as ROWS BETWEEN CURRENT ROW AND 1 FOLLOWING';
    expect(() => loadProfileFile(
        `name: prod\nentities:\n  - name: orders\n    source: ${BQ_TABLE}\n    primary_key: [id]\n` +
        `    fields:\n      - {name: id, expression: {sql: "SUM(p_x) OVER (ROWS 1 FOLLOWING)"}}\n`, 'prod'))
        .toThrow(`profile 'prod': entity 'orders': field 'id': ${frame}`);
    const vanilla = JSON.stringify({
      version: '0.3.0.dev0',
      name: 'retail',
      datasets: [{name: 'orders', source: BQ_TABLE, primary_key: ['id'], fields: [{name: 'id', expression: {sql: 'o_id'}}]}],
      custom_extensions: [{vendor_name: 'GOOGLE', data: JSON.stringify({
        profiles: [{name: 'prod', entities: [{
          name: 'orders', source: BQ_TABLE, fields: [{name: 'id', expression: {sql: 'CAST(p_x AS DECIMAL(5, 10))'}}],
        }]}],
      })}],
    });
    expect(() => loadModels(vanilla)).toThrow(
        `model 'retail': profile 'prod': entity 'orders': field 'id': 'sql' casts to DECIMAL(5, 10), whose scale 10 ` +
        'is larger than its precision 5; write a precision at least as large as the scale, such as DECIMAL(10, 10)');
  });

  // Each refusal is the whole load message: the load adds no advice of its own (see holdsOssieSqlError).
  test('each refusal of a CAST parameter, window, frame or nesting is the whole load message', () => {
    const thrown = (read: () => unknown) => {
      try {
        read();
      } catch (err) {
        return (err as Error).message;
      }
      return undefined;
    };
    const rows: Array<[string, boolean]> = [
      ['CAST(o_x AS DECIMAL(10.5))', true], ['CAST(o_x AS VARCHAR(0))', true], ['CAST(o_x AS DECIMAL(5, 10))', true],
      ['RANK() OVER ()', true], ['ROW_NUMBER() OVER (ROWS CURRENT ROW)', true],
      ['SUM(o_x) OVER (ROWS o_n PRECEDING)', true], ['SUM(o_x) OVER (ORDER BY o_d RANGE o_n PRECEDING)', true],
      ['SUM(o_x) OVER (RANGE 1 PRECEDING)', true], ['LAG(o_x, o_n) OVER (ORDER BY o_d)', true],
      ['SUM(o_x) OVER (ROWS 1 FOLLOWING)', true],
      ['SUM(o_x) OVER (ROWS BETWEEN UNBOUNDED FOLLOWING AND UNBOUNDED FOLLOWING)', true],
      ['SUM(o_x) OVER (ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED PRECEDING)', true],
      ['SUM(SUM(o_x) OVER ()) OVER ()', true], ['SUM(SUM(orders.id))', false],
      ['COUNT(DISTINCT o_x) OVER (ORDER BY o_d)', true], ['MEDIAN(o_x) OVER (ROWS 1 PRECEDING)', true],
      ['SUM(o_x) OVER (PARTITION BY ROW_NUMBER() OVER (ORDER BY o_d))', true],
      ['PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY SUM(orders.id)) OVER ()', false],
      ['RANK() OVER ()', false], ['COUNT(*) OVER (RANGE 1 PRECEDING)', true], ['COALESCE(o_x, "")', true],
      ['o_x\u202E + 1', true],
    ];
    for (const [sql, isField] of rows) {
      const checked = validateOssieSql(sql, {isField});
      const problem = 'error' in checked ? checked.error : '';
      expect(problem).toStartWith(`'sql' `);
      const model = isField ? modelWith([{name: 'f', expression: {sql}}]) :
                              modelWith([], [{name: 'm', expression: {sql}}]);
      expect(thrown(() => loadModels(model)))
          .toBe(`Semantic model load error: ${isField ? "field 'orders.f'" : "metric 'm'"}: ${problem}`);
      // A profile file's field and push's checks of a metric built in memory add no advice either.
      if (isField) {
        expect([sql, thrown(() => loadProfileFile(
            `name: prod\nentities:\n  - name: orders\n    source: ${BQ_TABLE}\n    primary_key: [id]\n` +
            `    fields:\n      - {name: id, expression: {sql: ${JSON.stringify(sql)}}}\n`, 'prod'))])
            .toEqual([sql, `profile 'prod': entity 'orders': field 'id': ${problem}`]);
      } else {
        const built = loadModels(modelWith([])).models[0];
        built.metrics = [{name: 'm', sql}];
        expect([sql, expressionProblems(built, 'retail.yaml').map(p => p.problem)])
            .toEqual([sql, [`metric 'm' in model 'retail' (retail.yaml): ${problem}.`]]);
      }
    }
  });

  test('flag off: a 0.2.0 OSSIE_SQL_2026 entry keeps any window, frame, nesting and CAST parameters as before', () => {
    withOssie03('0', () => {
      const sql = 'SUM(SUM(d.a)) + RANK() OVER () + SUM(d.b) OVER (ROWS BETWEEN CURRENT ROW AND 1 PRECEDING) + ' +
          'CAST(d.c AS VARCHAR(0)) + COUNT(DISTINCT d.a) OVER (ORDER BY d.b) + PERCENT_RANK() OVER () + ' +
          'SUM(d.a) OVER (PARTITION BY ROW_NUMBER() OVER (ORDER BY d.b)) + NTILE(+4) OVER (ORDER BY d.b)';
      const {models} = fromDocument({
        version: '0.2.0.dev0',
        semantic_model: [{
          name: 'm',
          datasets: [{
            name: 'd', source: BQ_TABLE, primary_key: ['id'],
            fields: [{name: 'f', expression: {dialects: [{dialect: 'OSSIE_SQL_2026', expression: sql}]}}],
          }],
        }],
      });
      expect(models[0].entities[0].fields[0].dialects).toEqual([{dialect: 'OSSIE_SQL_2026', expression: sql}]);
    });
  });
});

// A text with several problems gets one refusal whose advised form loads: a
// call is checked after the calls inside it, a call it holds where it may not
// comes before its own form, and the advice for its form fixes every problem
// of that form at once. A frame's advice, which shows the frame alone, is
// given only when the frame is the call's one problem.
describe('0.3.0 sql advice loads when a text has several problems', () => {
  // The advised form: the text after the last "such as " or ", as ", with a frame put in place of the text's.
  const advisedForm = (sql: string, error: string) => {
    const advised = /(?:such as |, as )(.+)$/.exec(error)?.[1];
    if (!advised || !/^(ROWS|RANGE) /.test(advised)) return advised;
    const frame = /(ROWS|RANGE) [^)]*\)$/.exec(sql)!;
    return `${sql.slice(0, frame.index)}${advised})`;
  };
  const NOT_HELD = `an aggregate without OVER cannot hold another aggregate; aggregate once, such as`;
  const rows: Array<[string, boolean, string]> = [
    // One call with a window problem and an argument SQL:2011 does not take: the advice names both.
    ['LAG(c_x, -1) OVER (PARTITION BY c_y)', true,
     `'sql' calls LAG over a window with no ORDER BY, which LAG needs; write one that sorts by a column of its ` +
         'table, with the offset written as 1'],
    ['NTILE(0) OVER (ORDER BY c_d ROWS 1 PRECEDING)', true,
     `'sql' calls NTILE with the window frame ROWS 1 PRECEDING, which NTILE does not take; write it without the ` +
         'frame, as NTILE(1) OVER (ORDER BY c_d)'],
    ['NTH_VALUE(x, o_n) OVER (ORDER BY a, b RANGE 1 PRECEDING)', true,
     `'sql' calls NTH_VALUE with the window frame RANGE 1 PRECEDING and 2 ORDER BY keys, where a RANGE frame with ` +
         'an offset takes one; write one sort key, such as NTH_VALUE(x, 1) OVER (ORDER BY a RANGE 1 PRECEDING)'],
    // An argument and a frame on one call: the argument comes first, and its advice fixes the frame too.
    ['NTH_VALUE(x, 0) OVER (ORDER BY d ROWS 1 FOLLOWING)', true,
     `'sql' calls NTH_VALUE with the row number 0, which is not an integer literal of scale 0 and at least 1; write ` +
         'one, such as NTH_VALUE(x, 1) OVER (ORDER BY d ROWS BETWEEN CURRENT ROW AND 1 FOLLOWING)'],
    ['LAG(x, -1) OVER (ROWS 1 FOLLOWING)', true,
     `'sql' calls LAG over a window with no ORDER BY, which LAG needs; write one that sorts by a column of its ` +
         'table, with the offset written as 1 and no frame'],
    ['COUNT(DISTINCT x) OVER (ORDER BY d ROWS o_n FOLLOWING)', true,
     `'sql' calls COUNT with DISTINCT over a window with ORDER BY and a frame, which an aggregate with DISTINCT ` +
         'does not take; write its window without ORDER BY or a frame, as COUNT(DISTINCT x) OVER ()'],
    // A call that holds a window function gives that refusal before the one for its own window.
    ['SUM(SUM(Customer.x) OVER ()) OVER (RANGE 1 PRECEDING)', false,
     `'sql' calls SUM with OVER inside SUM, and an aggregate cannot hold a window function; write the window ` +
         'function outside the aggregate, such as SUM(Customer.x) OVER ()'],
    // The calls inside a call come first, however deep.
    ['COUNT(DISTINCT SUM(SUM(Customer.x))) OVER (ORDER BY Customer.x)', false,
     `'sql' calls SUM inside SUM, and ${NOT_HELD} SUM(Customer.x)`],
    ['SUM(LAG(SUM(SUM(Customer.x))) OVER (ORDER BY Customer.x))', false,
     `'sql' calls SUM inside SUM, and ${NOT_HELD} SUM(Customer.x)`],
    ['LAG(SUM(SUM(Customer.x)), -1) OVER (ORDER BY Customer.x)', false,
     `'sql' calls SUM inside SUM, and ${NOT_HELD} SUM(Customer.x)`],
    ['MEDIAN(Customer.x) FILTER (WHERE SUM(SUM(Customer.y)) > 0) OVER (ORDER BY Customer.x)', false,
     `'sql' calls SUM inside SUM, and ${NOT_HELD} SUM(Customer.y)`],
    ['LAG(LAG(c_x, -1) OVER (ORDER BY c_d), -1) OVER (ORDER BY c_d)', true,
     `'sql' calls LAG with the offset -1, which is not an unsigned integer literal of scale 0; write one, such as ` +
         'LAG(c_x, 1) OVER (ORDER BY c_d)'],
    ['SUM(c_x) OVER (PARTITION BY LAG(RANK() OVER ()) OVER (ORDER BY c_d))', true,
     `'sql' calls RANK over a window with no ORDER BY, which RANK needs; write one that sorts by a column of its ` +
         'table'],
    // A literal argument is written as 1, and the words say so.
    ['NTILE(n) OVER (PARTITION BY Customer.y)', false,
     `'sql' calls NTILE over a window with no ORDER BY, which NTILE needs; write one that sorts by a field, with ` +
         'the number of tiles written as 1'],
    ['RANK() OVER () + NTILE(n) OVER (ORDER BY Customer.x)', false,
     `'sql' calls RANK over a window with no ORDER BY, which RANK needs; write one that sorts by a field`],
    ['LAG(1, off, Customer.x) OVER ()', false,
     `'sql' calls LAG over a window with no ORDER BY, which LAG needs; write one that sorts by a field, with the ` +
         'offset written as 1'],
    ['SUM(ROW_NUMBER() OVER (ROWS 1 PRECEDING)) OVER (RANGE 1 PRECEDING)', false,
     `'sql' calls ROW_NUMBER with the window frame ROWS 1 PRECEDING, which ROW_NUMBER does not take; write it ` +
         'without the frame, as ROW_NUMBER() OVER ()'],
  ];
  for (const [sql, isField, error] of rows) {
    test(`refuses ${sql} once, and the advised form loads`, () => {
      expect(validateOssieSql(sql, {isField})).toEqual({error});
      // The order of checks alone gives the same advice, without the check of each advised form.
      expect(validateOssieSql(sql, {isField, checkingAdvice: true})).toEqual({error});
      const advised = advisedForm(sql, error);
      if (advised) expect(validateOssieSql(advised, {isField})).toMatchObject({ok: true});
    });
  }

  // More texts with several problems: calls nested in aggregates and windows, frames, literal arguments and
  // comments. Each advice that shows a form shows one that loads.
  test('every advised form loads', () => {
    for (const [sql, isField] of [
      ['LAG(x, o_n) OVER ()', true], ['LEAD(x, 1.5) OVER (ORDER BY d ROWS 1 PRECEDING)', true],
      ['NTILE(0) OVER (PARTITION BY p)', true], ['NTH_VALUE(x, 0) OVER (RANGE 1 PRECEDING)', true],
      ['LAG(RANK() OVER ()) OVER (PARTITION BY p)', true], ['LAG(SUM(SUM(orders.x))) OVER (PARTITION BY orders.p)', false],
      ['SUM(orders.x) FILTER (WHERE ROW_NUMBER() OVER (ORDER BY orders.d) > 0) OVER (RANGE 1 PRECEDING)', false],
      ['RANK() OVER (PARTITION BY SUM(SUM(orders.x)))', false],
      ['ROW_NUMBER() OVER (ORDER BY SUM(SUM(orders.x)) ROWS 1 PRECEDING)', false],
      ['PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY orders.x) FILTER (WHERE SUM(SUM(orders.y)) > 0) ' +
           'OVER (ORDER BY orders.d)', false],
      ['COUNT(DISTINCT orders.x) OVER (PARTITION BY SUM(SUM(orders.y)) ORDER BY orders.d)', false],
      ['SUM(SUM(SUM(orders.x))) OVER (RANGE 1 PRECEDING)', false],
      ['SUM(orders.x) OVER (ORDER BY SUM(SUM(orders.a)), orders.b RANGE 1 PRECEDING)', false],
      ['FIRST_VALUE(RANK() OVER (ORDER BY d)) OVER (RANGE 1 PRECEDING)', true],
      ['LAG(orders.x, -1, SUM(SUM(orders.y))) OVER (ORDER BY orders.d)', false],
      ['NTILE(0) OVER (ORDER BY SUM(SUM(orders.x)))', false], ['SUM(LAG(RANK() OVER ()) OVER (ORDER BY orders.d))', false],
      ['SUM(SUM(SUM(SUM(orders.x))) OVER ())', false],
      ['RANK() OVER (ORDER BY LAG(SUM(SUM(orders.x))) OVER (ORDER BY orders.d))', false],
      ['RANK() OVER (ORDER BY SUM(SUM(SUM(orders.x))) OVER ())', false],
      ['SUM(SUM(orders.x) OVER (ORDER BY SUM(SUM(orders.y))))', false],
      ['RANK() OVER (PARTITION BY orders/* c */.id)', false],
      ['SUM(orders.x) OVER (ORDER BY orders.a /* c */ DESC, orders.b RANGE 1 PRECEDING)', false],
      ['SUM(orders.x) OVER (ORDER BY orders.a -- c\n DESC, orders.b RANGE 1 PRECEDING)', false],
      ['NTH_VALUE(x, -2) OVER (RANGE BETWEEN 1 FOLLOWING AND o_n PRECEDING)', true],
      ['MEDIAN(SUM(orders.x)) OVER (ORDER BY orders.d)', false],
      ['PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY SUM(orders.x)) OVER (ORDER BY orders.d ROWS 1 PRECEDING)', false],
      ['ROW_NUMBER() OVER (ORDER BY RANK() OVER (ORDER BY d ROWS 1 PRECEDING) ROWS 1 PRECEDING)', true],
      ['NTILE(o_n) OVER (ORDER BY d RANGE BETWEEN CURRENT ROW AND 1 PRECEDING)', true],
    ] as Array<[string, boolean]>) {
      const checked = validateOssieSql(sql, {isField});
      expect([sql, validateOssieSql(sql, {isField, checkingAdvice: true})]).toEqual([sql, checked]);
      const error = 'error' in checked ? checked.error : '';
      const advised = advisedForm(sql, error);
      expect([sql, error.length > 0, advised === undefined || 'ok' in validateOssieSql(advised, {isField})])
          .toEqual([sql, true, true]);
    }
  });

  // The fallback to words, for a fixed call that would not load, is the safety net under the check of each advised
  // form. The order of checks gives a fixed call that loads for every text known (see the property test below),
  // so no text reaches it, and its words are checked here on calls built for it: each names every change the fixed
  // call makes, and says in words what to sort by.
  test('the words fallback names every change the fixed call makes', () => {
    const call = (sql: string) => {
      const parsed = parseOssie(sql);
      if (!('tree' in parsed)) throw new Error(sql);
      const node = ossieNodes(parsed.tree).find(n => n.kind === 'functionCall' && n.over);
      if (node?.kind !== 'functionCall') throw new Error(sql);
      return {node, name: node.name.name.toUpperCase()};
    };
    for (const [sql, opts, changes] of [
      ['LAG(c_x, -1) OVER (ROWS 1 FOLLOWING)', {isField: true},
       ['ORDER BY a column of its table', 'the offset written as 1', 'no frame']],
      ['COUNT(DISTINCT c_x) OVER (ORDER BY c_d ROWS o_n FOLLOWING)', {isField: true}, ['no ORDER BY', 'no frame']],
      ['SUM(c_x) OVER (ORDER BY c_a, c_b RANGE BETWEEN 1 FOLLOWING AND 1 PRECEDING)', {isField: true},
       ['only its first ORDER BY key', 'the frame written as RANGE BETWEEN 1 PRECEDING AND 1 FOLLOWING']],
      // A frame the call takes none of is dropped, so its RANGE offset asks for no sort key.
      ['ROW_NUMBER() OVER (RANGE 1 PRECEDING)', {isField: true}, ['no frame']],
      ['RANK() OVER (PARTITION BY orders.region)', {isField: false, anchor: 'orders'},
       [`ORDER BY a field of 'orders'`]],
      ['NTH_VALUE(1, n) OVER (RANGE c_n PRECEDING)', {isField: true},
       ['ORDER BY a column of its table', 'the row number written as 1', 'the frame written as RANGE 1 PRECEDING']],
    ] as Array<[string, {isField: boolean; anchor?: string}, string[]]>) {
      const {node, name} = call(sql);
      expect([sql, changesInWords(node, name, sql, opts)]).toEqual([sql, changes]);
    }
  });

  // A valid text pays nothing for advice: validateOssieSql builds no advice and checks no advised form for it, so
  // it reads the text once, also when the text nests deep or runs wide. Before advice was built only on refusal,
  // these texts were read 201, 101, 201, 61 and 2001 times. Each text is new, so no tree comes from the parser's
  // cache.
  test('a valid text pays nothing for advice, however deep or wide it is', () => {
    const parses = spyOn(ossieParser, 'parseOssie');
    try {
      for (const sql of [
        `SUM(${'ABS('.repeat(200)}c_x${')'.repeat(200)}) OVER ()`,
        `SUM(CASE ${Array.from({length: 100}, (_, i) => `WHEN c_${i} > 0 THEN ABS(c_y${i})`).join(' ')} END) OVER ()`,
        `RANK() OVER (ORDER BY ${'ABS('.repeat(200)}c_z${')'.repeat(200)})`,
        `${'FIRST_VALUE('.repeat(60)}c_w${') OVER (ORDER BY c_d ROWS UNBOUNDED PRECEDING)'.repeat(60)}`,
        Array.from({length: 2000}, (_, i) => `SUM(c_v${i % 7}) OVER (PARTITION BY c_p ORDER BY c_d ROWS 1 PRECEDING)`)
            .join(' + '),
      ]) {
        parses.mockClear();
        expect(validateOssieSql(sql, {isField: true})).toMatchObject({ok: true});
        expect([sql.slice(0, 40), parses.mock.calls.length]).toEqual([sql.slice(0, 40), 1]);
      }
    } finally {
      parses.mockRestore();
    }
  });

  // Property: over many generated texts with one or more problems, every form a refusal shows loads where it
  // stands. A whole call is checked on its own; a frame is put in place of its call's frame. validateOssieSql
  // checks each advised form so before showing it, so this holds by construction. So each text is also checked
  // with that check left out (checkingAdvice, which only a test sets): the order of checks alone must give the
  // same message, so the forms it gives load without the check.
  test('every form shown for generated texts with several problems loads where it stands', () => {
    const heads = (n: (s: string) => string) => [
      'RANK()', 'NTILE(0)', 'NTILE(n)', 'NTILE(2)', `LAG(${n('x')}, -1)`, `LAG(${n('x')})`, `LEAD(${n('x')}, o_n)`,
      `NTH_VALUE(${n('x')}, 0)`, `FIRST_VALUE(${n('x')})`, 'CUME_DIST()', 'ROW_NUMBER()', `SUM(${n('x')})`,
      `COUNT(DISTINCT ${n('x')})`, `MEDIAN(${n('x')})`, `PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ${n('x')})`,
    ];
    const windows = (n: (s: string) => string) => [
      '()', `(PARTITION BY ${n('p')})`, `(ORDER BY ${n('d')})`, '(ROWS 1 PRECEDING)', `(ORDER BY ${n('d')} ROWS 1 FOLLOWING)`,
      '(RANGE 1 PRECEDING)', `(ORDER BY ${n('a')}, ${n('b')} RANGE 1 PRECEDING)`,
      `(ORDER BY ${n('d')} ROWS BETWEEN CURRENT ROW AND o_n PRECEDING)`, '(PARTITION BY ROW_NUMBER() OVER ())',
    ];
    const outers = ['LAG(%s)', 'FIRST_VALUE(%s)', 'SUM(%s)'];
    let shown = 0;
    let checked = 0;
    for (const [isField, n] of [[true, (s: string) => `c_${s}`], [false, (s: string) => `orders.${s}`]] as const) {
      const calls = heads(n).flatMap(h => windows(n).map(w => `${h} OVER ${w}`));
      const texts = [
        ...calls,
        ...calls.flatMap(c => outers.flatMap(o => windows(n).slice(0, 6).map(w => `${o.replace('%s', c)} OVER ${w}`))),
        ...calls.slice(0, 40).map((c, i) => `${c} + ${calls[(i * 7 + 3) % calls.length]}`),
      ];
      for (const sql of texts) {
        const checkedSql = validateOssieSql(sql, {isField});
        if (!('error' in checkedSql)) continue;
        checked++;
        expect([sql, validateOssieSql(sql, {isField, checkingAdvice: true})]).toEqual([sql, checkedSql]);
        const form = /(?:such as |, as )(.+)$/.exec(checkedSql.error)?.[1];
        if (!form) continue;
        shown++;
        let standing = form;
        if (/^(ROWS|RANGE) /.test(form)) {
          // Put the frame in place of the frame the message names, in the call that holds it: the first such
          // call in the order calls end, as validateOssieSql checks them.
          const written = /the window frame (.+?)(?:, (?:whose|which)| and )/.exec(checkedSql.error)![1];
          const parsed = parseOssie(sql);
          const call = 'tree' in parsed ? ossieNodes(parsed.tree)
              .filter(c => c.kind === 'functionCall' && c.over?.frame &&
                  sql.slice(c.over.frame.start, c.over.frame.end) === written)
              .sort((a, b) => a.end - b.end)[0] : undefined;
          const frame = call?.kind === 'functionCall' ? call.over!.frame! : undefined;
          standing = call && frame ?
              `${sql.slice(call.start, frame.start)}${form}${sql.slice(frame.end, call.end)}` : form;
        }
        expect([sql, checkedSql.error, validateOssieSql(standing, {isField})])
            .toMatchObject([sql, checkedSql.error, {ok: true}]);
      }
    }
    // The generator reaches many refusals, and most show a form.
    expect(checked).toBeGreaterThan(2000);
    expect(shown).toBeGreaterThan(1500);
  });
});

// SQL:2003 (5.2) compares regular identifiers by their upper case, so an
// unquoted name in a sql reference names the field or entity with the same
// Unicode upper case, and `ſku` names `sku`. A quoted name still names only
// the upper case of a declared name.
describe('0.3.0 sql references fold unquoted names by Unicode upper case', () => {
  const model = (metricSql: string) => loadModels(JSON.stringify({
    version: '0.3.0.dev0/google',
    name: 'retail',
    entities: [{
      name: 'orders', source: BQ_TABLE, primary_key: ['id'],
      fields: [{name: 'id', expression: {sql: 'o_id'}}, {name: 'sku', expression: {sql: 'o_sku'}}],
    }],
    metrics: [{name: 'm', expression: {sql: metricSql}}],
  })).models[0];

  test('push\'s checks read ſku as field sku and orderſ as entity orders', () => {
    for (const sql of ['COUNT(orders.ſku)', 'COUNT(orderſ.sku)', 'COUNT(ORDERS.SKU)', 'COUNT(orders."SKU")']) {
      expect([sql, expressionProblems(model(sql), 'retail.yaml')]).toEqual([sql, []]);
    }
    // A quoted name is compared as written: "ſku" is no field, and the advice names the spellings that are.
    expect(expressionProblems(model('COUNT(orders."ſku")'), 'retail.yaml').map(p => p.problem)).toEqual([
      `metric 'm' in model 'retail' (retail.yaml): 'orders."ſku"' uses quoted field name 'ſku'; in Ossie SQL, a ` +
      `quoted name matches field 'sku' only in upper case, so write sku or "SKU".`,
    ]);
  });

  test('profile completeness reads ſku as the field a profile excludes', () => {
    const profile = loadProfileFile(
        `name: prod\nentities:\n  - name: orders\n    source: ${BQ_TABLE}\n    primary_key: [id]\n` +
        `    fields:\n      - {name: id, expression: {sql: p_id}}\n    fields_exclude: [sku]\n`, 'prod');
    // An undeployed profile only warns about its sql-only items, which leaves the one error.
    expect(validateProfileCompleteness(model('COUNT(orders.ſku)'), profile, [], {refusesMissingText: false})).toEqual([
      `profile 'prod': metric 'm' reaches 'orders.sku', which this profile excludes; add 'm' to 'metrics_exclude'`,
    ]);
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
      "DATE_TRUNC('month', created_at)",
      'EXTRACT(YEAR FROM created_at)',
      'SUM(amount) OVER (PARTITION BY customer_id ORDER BY created_at ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)',
      'ROW_NUMBER() OVER (PARTITION BY customer_id ORDER BY created_at)',
      'FIRST_VALUE(amount) OVER (ORDER BY created_at)',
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

  // The spec lists `str1 || str2`. INTERVAL is no keyword of the grammar, so
  // `interval` is a name.
  test('accepts ||, a column named interval, and CAST to a listed type', () => {
    const sqls = ["first_name || ' ' || last_name", 'interval * 2', 'interval + 1', 'x + INTERVAL - 1', 'CAST(id AS INTEGER) + 1'];
    for (const sql of sqls) {
      for (const isField of [true, false]) {
        expect(validateOssieSql(sql, {isField})).toMatchObject({ok: true});
      }
    }
    const loaded = loadModels(modelWith(sqls.map((sql, i) => ({name: `f${i}`, expression: {sql}}))));
    expect(loaded.models[0].entities[0].fields.map(f => f.sql)).toEqual(['o_id', ...sqls]);
  });

  test('refuses METRIC() in any case in both fields and metrics', () => {
    for (const sql of ['METRIC(m)', 'metric(m)', 'COALESCE(METRIC(m), 0)']) {
      const vf = validateOssieSql(sql, {isField: true});
      expect('error' in vf && vf.error.includes('define the aggregation as a metric instead')).toBe(true);
      const vm = validateOssieSql(sql, {isField: false});
      expect('error' in vm && vm.error.includes('remove the METRIC wrapper')).toBe(true);
    }
    const nestedMetric = validateOssieSql('SUM(METRIC(m))', {isField: false});
    expect('error' in nestedMetric && nestedMetric.error.includes('METRIC')).toBe(true);
    expect(() => loadModels(modelWith([], [{name: 'bad', expression: {sql: 'METRIC(m)'}}]))).toThrow(
        "metric 'bad': 'sql' of 'expression': METRIC is reserved for metric definition and cannot be called; " +
        'remove the METRIC wrapper');
    expect(() => loadModels(modelWith([], [{name: 'bad', expression: {sql: 'ROW_NUMBER()'}}]))).toThrow(
        "metric 'bad': 'sql' of 'expression': ROW_NUMBER is a window function and requires an OVER clause");
    expect(() => loadProfileFile(
        `name: prod\nentities:\n  - name: orders\n    source: ${BQ_TABLE}\n    fields: [{name: f, expression: {sql: "SUM(x)"}}]\n`,
        'prod')).toThrow('aggregate function SUM');
  });

  // A quoted name in call position names no OSSIE_SQL_2026 function. Under
  // SQL:2003 it is a delimited identifier, never a built-in function, and the
  // spec calls comparing quoted and unquoted names DB specific, so no quoted
  // spelling is portable.
  const quotedCall = (written: string) =>
      `'sql' calls the quoted name ${written}, which is not an OSSIE_SQL_2026 function; ` +
      'write the function name without quotes';
  test('refuses a call whose name is quoted with one message, whatever the name', () => {
    for (const [sql, written, isField] of [
      ['"SUM"(x)', '"SUM"', false],
      ['"sum"(x)', '"sum"', false],
      ['"DATE_TRUNC"(month, d)', '"DATE_TRUNC"', true],
      ['"AGG"(orders.m)', '"AGG"', false],
      ['"AGG"(m)', '"AGG"', true],
      ['"ROW_NUMBER"() OVER ()', '"ROW_NUMBER"', true],
    ] as Array<[string, string, boolean]>) {
      expect(validateOssieSql(sql, {isField})).toEqual({error: quotedCall(written)});
    }
    // Dropping the quotes of a name that is no listed function gives no function, so such a name gets the
    // refusal of a function the spec does not list.
    for (const [sql, isField, written] of [
      ['"METRIC"(x)', false, '"METRIC"'], ['"METRIC"(x)', true, '"METRIC"'], ['"foo"(x)', true, '"foo"'],
      ['""(x)', true, '""'], ['"POSITION"(a, b)', true, '"POSITION"'],
    ] as Array<[string, boolean, string]>) {
      expect(validateOssieSql(sql, {isField})).toEqual({
        error: notInOssie(`calls ${written}, which is not an OSSIE_SQL_2026 function`),
      });
    }
    // A load gives that one message for a field and for a metric.
    const thrown = (read: () => unknown) => {
      try {
        read();
      } catch (err) {
        return (err as Error).message;
      }
      return undefined;
    };
    expect(thrown(() => loadModels(modelWith([{name: 'f', expression: {sql: '"AGG"(m)'}}]))))
        .toBe(`Semantic model load error: field 'orders.f': ${quotedCall('"AGG"')}`);
    expect(thrown(() => loadModels(modelWith([], [{name: 'm', expression: {sql: '"SUM"(orders.id)'}}]))))
        .toBe(`Semantic model load error: metric 'm': ${quotedCall('"SUM"')}`);
  });

  test('refuses window functions without OVER in fields and metrics', () => {
    for (const sql of [
      'ROW_NUMBER()', 'RANK()', 'DENSE_RANK()', 'NTILE(4)',
      'LAG(x, 1, 0)', 'LEAD(x, 1, NULL)', 'FIRST_VALUE(x)', 'LAST_VALUE(x)',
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
    for (const sql of ['AGG(x)', 'agg(x)']) {
      expect(validateOssieSql(sql, {isField: true})).toEqual({
        error: "'sql' of 'expression': a field expression must be scalar and cannot call AGG; define the " +
            'aggregation as a metric instead',
      });
    }
    for (const [sql, fn] of [
      ['SUM(x)', 'SUM'], ['COUNT(*)', 'COUNT'], ['AVG(x)', 'AVG'], ['MIN(x)', 'MIN'], ['MAX(x)', 'MAX'],
      ['STDDEV(x)', 'STDDEV'], ['MEDIAN(x)', 'MEDIAN'], ['VAR_POP(x)', 'VAR_POP'],
      ['APPROX_COUNT_DISTINCT(x)', 'APPROX_COUNT_DISTINCT'], ['APPROX_PERCENTILE(x, 0.5)', 'APPROX_PERCENTILE'],
      ['PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY x)', 'PERCENTILE_CONT'],
      ['SUM(SUM(x)) OVER ()', 'SUM'],
    ]) {
      expect(validateOssieSql(sql, {isField: true})).toEqual({
        error: `'sql' of 'expression': a field expression must be scalar and cannot call aggregate function ${
            fn} without an OVER clause; define the aggregation as a metric instead`,
      });
    }
    expect('ok' in validateOssieSql('SUM(x) OVER (PARTITION BY y)', {isField: true})).toBe(true);
    expect('ok' in validateOssieSql('AGG(orders.rev)', {isField: false})).toBe(true);
    expect('ok' in validateOssieSql('interval', {isField: true})).toBe(true);
  });

  // Each text kcmd's Ossie parser cannot read, with where it stops and what
  // the grammar expects there.
  const refusals: Array<[string, string]> = [
    ["SUM(amount) OVER (ORDER BY ts RANGE BETWEEN INTERVAL '7' DAY PRECEDING AND CURRENT ROW)",
     `line 1, column 54: expected an operator or 'PRECEDING' or 'FOLLOWING', found ''7''`],
    ['COUNT(DISTINCT *)', `line 1, column 16: expected an expression, found '*'`],
    ['SAFE.METRIC(x)', `line 1, column 12: expected an operator or the end of the text, found '('`],
    ['x.ROW_NUMBER() OVER ()', `line 1, column 13: expected an operator or the end of the text, found '('`],
    ['x = NOT', `line 1, column 5: expected an expression, found 'NOT'`],
    ['x = NOT y', `line 1, column 5: expected an expression, found 'NOT'`],
    ['x IN 1', `line 1, column 6: expected '(', found '1'`],
    ['CAST(x AS INTERVAL DAY)', `line 1, column 20: expected ')', found 'DAY'`],
    ['SAFE_CAST(x AS INT64)', `line 1, column 13: expected an operator, ',' or ')', found 'AS'`],
    ['(SELECT MAX(x) FROM t)', `line 1, column 9: expected an operator or ')', found 'MAX'`],
    ['x IS JSON', `line 1, column 6: expected 'NOT', 'NULL' or 'DISTINCT', found 'JSON'`],
    ['FIRST_VALUE(x IGNORE NULLS) OVER (ORDER BY y)',
     `line 1, column 15: expected an operator, ',' or ')', found 'IGNORE'`],
  ];
  for (const [sql, position] of refusals) {
    test(`refuses ${sql} with the parser's position and the nonportable_dialects advice`, () => {
      for (const isField of [true, false]) {
        expect(validateOssieSql(sql, {isField})).toEqual({error: notOssie(position)});
      }
    });
  }

  test('refuses every text the parser cannot read, with no warning in its place', () => {
    for (const sql of [
      'x IN (SELECT 1)',
      'EXISTS (SELECT 1)',
      '(SELECT 1)',
      'x = ANY (SELECT 1)',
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
      'CURRENT_TIMESTAMP(6)',
      'x BETWEEN SYMMETRIC 1 AND 10',
      'STRUCT(1 AS a, 2 AS b)',
      'NET.HOST(url)',
      'x <=> y',
      "x -> 'a'",
      'EXTRACT(WEEK(MONDAY) FROM ts)',
      '-- leading\nSAFE_CAST(x AS INT64)',
      "STRING_AGG(orders.id, ',' ORDER BY orders.id)",
      'ARRAY_AGG(orders.id ORDER BY orders.id)',
      'COUNT(ALL orders.id)',
      'COUNT(t.*)',
      'SUM(', 'a + * b', 'SELECT x FROM t', 'a; b', '((a)',
      'x::INT', 'a[1]', "{'a': 1}", "x LIKE 'a%' ESCAPE '!'", 'x IN ()', 'COUNT(DISTINCT)',
      '*', 't.*', '@p', ':p', '?', "X'1F'", "E'abc'", 'x MOD 2', '`col`', 'ALL x',
      "x + INTERVAL '1' DAY", "DATE '2026-01-01' + INTERVAL '1' DAY",
      // POSITION's own form takes no OVER, FILTER or WITHIN GROUP, as the grammar reads it.
      "POSITION('a' IN s) OVER ()", "POSITION('a' IN s) FILTER (WHERE x)",
      "POSITION('a' IN s) WITHIN GROUP (ORDER BY x)",
    ]) {
      for (const isField of [true, false]) {
        const v = validateOssieSql(sql, {isField});
        expect('error' in v && v.error).toStartWith(`'sql' is not OSSIE_SQL_2026 (line `);
        expect(v).not.toHaveProperty('warning');
      }
    }
    // A text nested deeper than the parser reads keeps the parser's message.
    expect(validateOssieSql('('.repeat(260) + 'x' + ')'.repeat(260), {isField: true})).toEqual({
      error: `'sql' of 'expression': line 1, column 251: expected at most 250 levels of nesting, found a deeper expression`,
    });
    // A text that only holds those words gets the usual refusal.
    expect(validateOssieSql("x 'levels of nesting'", {isField: true})).toEqual({
      error: notOssie(`line 1, column 3: expected an operator or the end of the text, found ''levels of nesting''`),
    });
  });

  test('in-memory noSqlProblemOf does not duplicate inherited sql errors or append garbled advice', () => {
    const base = loadModels(modelWith([], [])).models[0];
    base.entities = [
      {
        name: 'Base', dataSource: 'p.d.b', authoredSource: BQ_TABLE, keys: ['id'],
        fields: [
          {name: 'id', sql: 'id', dialects: [{dialect: 'BIGQUERY', expression: 'id'}], expression: 'id'},
          {name: 'bad', sql: 'SUM(x)'},
          {name: 'unread', sql: 'SAFE_CAST(x AS INT64)'},
          {name: 'entry', sql: 'o_e', dialects: [{dialect: 'BIGQUERY', expression: 'LOWER(c_e'}]},
        ],
      },
      {
        name: 'Child', extends: ['Base'], dataSource: 'p.d.c', authoredSource: BQ_TABLE, keys: ['id'],
        fields: [{name: 'id', sql: 'id', dialects: [{dialect: 'BIGQUERY', expression: 'id'}], expression: 'id'}],
      },
    ];
    base.metrics = [{name: 'm', entity: 'Base', sql: 'METRIC(x)'}, {name: 'm2', entity: 'Base', sql: 'COUNT(DISTINCT *)'}];
    base.relationships = [{
      name: 'r', source: {entity: 'Base', columns: ['id']}, destination: {entity: 'Child', columns: ['id']},
      association: {dataSource: 'p.d.r', keys: ['id'], sourceColumns: ['id'], destinationColumns: ['id'], fields: [{name: 'edge_bad', sql: 'SUM(x)'}]},
    }];
    const probs = expressionProblems(base, 'retail.yaml').map(p => p.problem);
    const warnings: string[] = [];
    expressionProblems(base, 'retail.yaml', false, warnings);
    const badProbs = probs.filter(p => p.includes('aggregate function SUM'));
    expect(badProbs).toHaveLength(2);
    expect(badProbs.every(p => !p.includes('inherits field') && !p.includes("write the field's SQL"))).toBe(true);
    const metricProbs = probs.filter(p => p.includes('METRIC'));
    expect(metricProbs).toHaveLength(1);
    expect(metricProbs[0]).not.toContain("write the metric's SQL");
    // A sql the parser cannot read is refused once, with its own advice.
    expect(probs.filter(p => p.includes("'sql' is not OSSIE_SQL_2026"))).toEqual([
      `field 'Base.unread' in model 'retail' (retail.yaml): ${SAFE_CAST_AT_13}.`,
      `metric 'm2' in model 'retail' (retail.yaml): ${notOssie(`line 1, column 16: expected an expression, found '*'`)}.`,
    ]);
    // The refusal is the one message for that item. A dialect entry kcmd
    // cannot read still warns, as on main.
    expect(warnings.filter(w => w.includes('could not read'))).toEqual([
      `field 'Base.entry' in model 'retail' (retail.yaml): kcmd could not read its 'BIGQUERY' SQL, ` +
      'so the fields that entry reads were not checked.',
    ]);
  });

  test('refuses a sql the parser cannot read on every load path, with its place in the model', () => {
    // A model file's field and metric.
    expect(() => loadModels(modelWith([{name: 'bad', expression: {sql: 'SAFE_CAST(x AS INT64)'}}])))
        .toThrow(`field 'orders.bad': ${SAFE_CAST_AT_13}`);
    expect(() => loadModels(modelWith([], [{name: 'rev', expression: {sql: 'SUM(x IN (SELECT 1))'}}])))
        .toThrow(`metric 'rev': ${notOssie(`line 1, column 18: expected an operator, ',' or ')', found '1'`)}`);
    // A profile file.
    const profileText = `name: prod\nentities:\n  - name: orders\n    source: ${BQ_TABLE}\n` +
        `    primary_key: [id]\n    fields:\n      - {name: id, expression: {sql: "SAFE_CAST(x AS INT64)"}}\n`;
    expect(() => loadProfileFile(profileText, 'prod'))
        .toThrow(`profile 'prod': entity 'orders': field 'id': ${SAFE_CAST_AT_13}`);
    // A GOOGLE-block profile of a vanilla model.
    const vanilla = JSON.stringify({
      version: '0.3.0.dev0',
      name: 'retail',
      datasets: [{name: 'orders', source: BQ_TABLE, primary_key: ['id'], fields: [{name: 'id', expression: {sql: 'o_id'}}]}],
      nonportable_extensions: [{vendor_name: 'GOOGLE', data: {
        profiles: [{name: 'prod', entities: [{
          name: 'orders', source: BQ_TABLE, fields: [{name: 'id', expression: {sql: 'SAFE_CAST(x AS INT64)'}}],
        }]}],
      }}],
    });
    expect(() => loadModels(vanilla))
        .toThrow(`model 'retail': profile 'prod': entity 'orders': field 'id': ${SAFE_CAST_AT_13}`);
    // A profile built in memory, and one applied over the model file.
    const base = loadModels(modelWith([{name: 'sub', expression: {sql: 'o_sub'}}])).models[0];
    const inMemory: ProfileSpec = {
      name: 'prod',
      entities: [{
        name: 'orders', source: BQ_TABLE, primaryKey: ['id'],
        fields: [
          {name: 'id', sql: 'p_id', dialects: [{dialect: 'BIGQUERY', expression: 'p_id'}]},
          {name: 'sub', sql: 'SAFE_CAST(x AS INT64)'},
        ],
      }],
      relationships: [],
    };
    // The refusal is the one message for that field.
    const profileWarnings: string[] = [];
    expect(validateProfileCompleteness(base, inMemory, profileWarnings))
        .toEqual([`profile 'prod': entity 'orders': field 'sub': ${SAFE_CAST_AT_13}`]);
    expect(profileWarnings).toEqual([]);
    expect(() => applyProfile(base, inMemory))
        .toThrow(`profile 'prod': entity 'orders': field 'sub': ${SAFE_CAST_AT_13}`);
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
    nonportable_extensions: [{
      vendor_name: 'GOOGLE',
      data: {
        profiles: [{name: 'prod', entities: [{name: 'orders', source: BQ_TABLE, ...patch}]}],
      },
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

    // A vanilla model's GOOGLE block profile enforces the same rules, and its
    // errors say 'entity', the word of the block's own 'entities' list.
    for (const [patch, expected] of [
      [{primary_key: ['id', 'ID']}, "profile 'prod': entity 'orders' primary_key"],
      [{unique_keys: [[]]}, `profile 'prod': entity 'orders': ${EMPTY_INNER}`],
      [{unique_keys: [['a', 'A']]}, "profile 'prod': entity 'orders' unique_keys entry 1"],
    ] as const) {
      expect(() => loadModels(vanillaWithProfile(patch))).toThrow(expected);
    }
  });

  // A 0.3.0 profile never states an empty key list. Until b/591942817 lifts the 0.2.0 rule that a named
  // profile states the keys the model file states, the advice is only to list one.
  const EMPTY_PK = "'primary_key' is an empty list; list at least one field";
  const EMPTY_UK = "'unique_keys' is an empty list; list at least one key";
  // The message `read` throws.
  const thrown = (read: () => unknown) => {
    try {
      read();
    } catch (err) {
      return (err as Error).message;
    }
    return undefined;
  };
  for (const [name, read, expected] of [
    ['a profile file with primary_key: []',
     () => loadProfileFile(profileFile('    primary_key: []\n'), 'prod'),
     `profile 'prod': entity 'orders' ${EMPTY_PK}`],
    ['a profile file with unique_keys: []',
     () => loadProfileFile(profileFile('    unique_keys: []\n'), 'prod'),
     `profile 'prod': entity 'orders' ${EMPTY_UK}`],
    ['a GOOGLE block profile with primary_key: []',
     () => loadModels(vanillaWithProfile({primary_key: []})),
     `profile 'prod': entity 'orders' ${EMPTY_PK}`],
    ['a GOOGLE block profile with unique_keys: []',
     () => loadModels(vanillaWithProfile({unique_keys: []})),
     `profile 'prod': entity 'orders' ${EMPTY_UK}`],
  ] as const) {
    test(`refuses ${name}`, () => {
      expect(thrown(read)).toEndWith(expected);
    });
  }
  // Each in-memory profile, the key list it states empty, and the one message about that list.
  const inMemoryRows: Array<[string, {name: string; source: string; primaryKey?: string[]; uniqueKeys?: string[][]}, string, string]> = [
    ['primaryKey: []', {name: 'orders', source: BQ_TABLE, primaryKey: []}, 'primary_key',
     `profile 'prod': entity 'orders' ${EMPTY_PK}`],
    ['uniqueKeys: []', {name: 'orders', source: BQ_TABLE, primaryKey: ['id'], uniqueKeys: []}, 'unique_keys',
     `profile 'prod': entity 'orders' ${EMPTY_UK}`],
    ['uniqueKeys: [[]]', {name: 'orders', source: BQ_TABLE, primaryKey: ['id'], uniqueKeys: [[]]}, 'unique_keys',
     `profile 'prod': entity 'orders': ${EMPTY_INNER}`],
  ];
  for (const [name, entity, key, expected] of inMemoryRows) {
    test(`refuses an in-memory profile with ${name}, once`, () => {
      // The model file states both lists, so a profile that left one out would be told to state it.
      const baseModel = loadModels(modelWith([], [], {unique_keys: [['id']]})).models[0];
      const errors = validateProfileCompleteness(baseModel, {name: 'prod', entities: [entity], relationships: []});
      expect(errors.filter(e => e.includes(key))).toEqual([expected]);
    });
  }
  test('flag off: an in-memory 0.2.0 profile with an empty primary_key is told to state its keys', () => {
    withOssie03('0', () => {
      const baseModel = loadModels(JSON.stringify({
        version: '0.2.0.dev0',
        semantic_model: [{
          name: 'retail',
          datasets: [{name: 'orders', source: BQ_TABLE, primary_key: ['id'],
            fields: [{name: 'id', expression: {dialects: [{dialect: 'BIGQUERY', expression: 'o_id'}]}}]}],
        }],
      })).models[0];
      const errors = validateProfileCompleteness(
          baseModel, {name: 'prod', entities: [{name: 'orders', source: BQ_TABLE, primaryKey: []}], relationships: []});
      expect(errors.filter(e => e.includes('primary_key'))).toEqual([
        "profile 'prod': dataset 'orders' has no primary_key in this profile; the model file's keys are columns of " +
        "its own table, so state this profile's keys",
      ]);
    });
  });

  test('a 0.2.0 profile file still takes an empty primary_key or unique_keys', () => {
    const cleared = withOssie03('0', () => loadProfileFile(
        profileFile('    primary_key: []\n    unique_keys: []\n'), 'prod'));
    expect(cleared.entities[0].primaryKey).toEqual([]);
    expect(cleared.entities[0].uniqueKeys).toEqual([]);
  });

  test('warns on duplicate unique_keys sets in any order or case, not on a unique key equal to primary_key', () => {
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
    // Two unique keys equal to primary_key restate each other: the spec warns
    // about two unique_keys that name the same fields (spec.md, Unique Keys).
    const twice = loadModels(modelWith([], [], {primary_key: ['id'], unique_keys: [['id'], ['ID']]}));
    expect(twice.warnings.filter(w => w.includes('unique_keys'))).toEqual([
      "entity 'orders': unique_keys entry 2 (ID) restates unique_keys entry 1; remove the duplicate.",
    ]);
  });
});
