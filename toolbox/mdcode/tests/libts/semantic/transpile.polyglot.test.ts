// Tests for the default transpilation MECHANISM (the polyglotTranspiler adapter
// in src/libts/semantic/transpile.ts).
//
// The engine is the @polyglot-sql/sdk Rust/WASM blob bundled into the tool, so
// there is no external dependency and these tests run everywhere -- both the
// invariants and the real Snowflake/Databricks -> GoogleSQL transformations.
// The adapter is still designed to never throw: an unsupported source dialect
// or an unparseable expression degrades to a per-request `error`.

import {describe, expect, spyOn, test} from 'bun:test';
import {join} from 'node:path';

import {importSemanticModelYaml} from '../../../src/libts/semantic/import_model';
import {Field, SemanticModel} from '../../../src/libts/semantic/ir';
import {loadSqlEngine, mysqlForEngine, sqlExpressionTree} from '../../../src/libts/semantic/sql_parser';
import {polyglotTranspiler, translatesToBigQuery, transpileModel} from '../../../src/libts/semantic/transpile';

// A model with one entity, `orders`, holding `fields`.
function ordersModel(fields: Field[]): SemanticModel {
  return {
    name: 'sales',
    entities: [{name: 'orders', dataSource: 'p.d.orders', keys: ['id'], fields}],
    relationships: [],
    metrics: [],
  };
}

describe('polyglotTranspiler (mechanism invariants)', () => {
  test(
      'returns exactly one response per request, correlated by id',
      async () => {
        const requests = [
          {id: 'a', dialect: 'SNOWFLAKE', expression: 'NVL(x, 0)'},
          {id: 'b', dialect: 'DATABRICKS', expression: 'x::double'},
        ];
        const responses = await polyglotTranspiler(requests, 'BIGQUERY');
        expect(responses.length).toBe(2);
        expect(new Set(responses.map(r => r.id))).toEqual(new Set(['a', 'b']));
        // Each response is exactly one of sql|error, never both, never neither.
        for (const r of responses) {
          expect((r.sql === undefined) !== (r.error === undefined)).toBe(true);
        }
      });

  test('resolves to an empty array for no requests', async () => {
    expect(await polyglotTranspiler([], 'BIGQUERY')).toEqual([]);
  });

  test(
      'degrades to a per-request error (never throws) for an unsupported ' +
          'source dialect',
      async () => {
        for (const unsupported
                 of ['NOT_A_DIALECT',
                     'SPARK',
                     'POSTGRESQL',
                     'TERADATA',
                     'PRESTO',
                     'TRINO',
                     'DUCKDB',
                     'REDSHIFT',
                     'ORACLE',
                     'TSQL',
        ]) {
          const responses = await polyglotTranspiler(
              [{id: '0', dialect: unsupported, expression: 'NVL(x, 0)'}],
              'BIGQUERY');
          expect(responses.length).toBe(1);
          expect(responses[0].sql).toBeUndefined();
          expect(responses[0].error)
              .toContain(`unsupported source dialect '${unsupported}'`);
        }
      });

  test(
      'warns that SQL Server text is translated on a best-effort basis',
      async () => {
        // The engine gets common T-SQL forms wrong without an error (a CONVERT
        // style, DATEDIFF(dd, ...), DATEPART, N'' strings), so translating
        // SQLSERVER text warns the user to check the BIGQUERY entry.
        const {model, warnings} = await transpileModel(ordersModel([{
          name: 'd',
          dialects: [{dialect: 'SQLSERVER', expression: 'COALESCE(orders.d, 0)'}],
        }]));
        expect(model.entities[0].fields[0].dialects).toEqual([
          {dialect: 'SQLSERVER', expression: 'COALESCE(orders.d, 0)'},
          {dialect: 'BIGQUERY', expression: 'COALESCE(orders.d, 0)'},
        ]);
        expect(warnings).toEqual([
          'field \'orders.d\': transpiled \'SQLSERVER\' -> \'BIGQUERY\'',
          'field \'orders.d\': SQL Server text is translated to BigQuery on a ' +
              'best-effort basis, and the translator can get some T-SQL wrong; ' +
              'check the BIGQUERY entry.',
        ]);
      });

  test(
      'translates double-quoted identifiers in vendor and ANSI_SQL text to ' +
          'BigQuery backticks while keeping string literals intact',
      async () => {
        const responses = await polyglotTranspiler(
            [
              {
                id: 'vendor',
                dialect: 'SNOWFLAKE',
                expression: 'SUM("orders"."col")',
              },
              {
                id: 'ansi',
                dialect: 'ANSI_SQL',
                expression: '"orders"."col"',
              },
              {
                id: 'lit',
                dialect: 'ANSI_SQL',
                expression: `'a "quoted" string'`,
              },
            ],
            'BIGQUERY');
        const byId = new Map(responses.map(r => [r.id, r]));
        expect(byId.get('vendor')!.sql).toBe('SUM(`orders`.`col`)');
        expect(byId.get('ansi')!.sql).toBe('`orders`.`col`');
        expect(byId.get('lit')!.sql).toBe(`'a "quoted" string'`);
      });

  test(
      'errors every request for an unsupported target dialect rather than ' +
          'silently emitting BigQuery',
      async () => {
        const responses = await polyglotTranspiler(
            [
              {id: 'a', dialect: 'SNOWFLAKE', expression: 'NVL(x, 0)'},
              {id: 'b', dialect: 'DATABRICKS', expression: 'x::double'},
            ],
            'NOT_A_DIALECT');
        expect(responses.length).toBe(2);
        for (const r of responses) {
          expect(r.sql).toBeUndefined();
          expect(r.error).toContain('unsupported target dialect');
        }
      });

  // The engine's parser never returns on a type followed by a parenthesis the
  // text leaves open. Its T-SQL parser panics on IF(...), and after a few
  // thousand panics the engine reads no text. So each text is translated and
  // read 3,000 times in a child process stopped after 20 seconds, then a plain
  // text is read, and what the engine printed is checked too.
  test.each([
    ['SNOWFLAKE', 'CAST(amount AS NUMBER(10, 2'],
    ['SQLSERVER', 'IF(a, b, c)'],
  ])('reads and translates %s %j without hanging or printing', (dialect, expression) => {
    const module = (file: string) => JSON.stringify(join(__dirname, '../../../src/libts/semantic', file));
    const run = Bun.spawnSync({
      cmd: [process.execPath, '-e', `
        const {loadSqlEngine, sqlColumns} = await import(${module('sql_parser')});
        const {polyglotTranspiler} = await import(${module('transpile')});
        await loadSqlEngine();
        const [dialect, expression] = ${JSON.stringify([dialect, expression])};
        const [translation] = await polyglotTranspiler([{id: '0', dialect, expression}], 'BIGQUERY');
        for (let i = 1; i < 3000; i++) sqlColumns(expression, dialect);
        const columns = sqlColumns(expression, dialect) ?? null;
        console.log(JSON.stringify({columns, translation, after: sqlColumns('a + b', 'POSTGRES') ?? null}));`],
      timeout: 20000,
    });
    expect({stopped: run.exitedDueToTimeout, printed: run.stderr.toString(), ...JSON.parse(run.stdout.toString() || '{}')})
        .toEqual({stopped: false, printed: '', columns: null, after: [{name: 'a'}, {name: 'b'}], translation: {
          id: '0', error: 'kcmd does not translate a text it cannot read as one expression'}});
  }, 30000);
});

describe('polyglotTranspiler (transformations)', () => {
  test('rewrites Snowflake NVL/IFF to GoogleSQL', async () => {
    const responses = await polyglotTranspiler(
        [
          {id: 'nvl', dialect: 'SNOWFLAKE', expression: 'NVL(orders.amt, 0)'},
          {
            id: 'iff',
            dialect: 'SNOWFLAKE',
            expression: 'IFF(orders.s = \'F\', 1, 0)'
          },
        ],
        'BIGQUERY');
    const byId = new Map(responses.map(r => [r.id, r]));
    expect(byId.get('nvl')!.sql).toBe('COALESCE(orders.amt, 0)');
    expect(byId.get('iff')!.sql).toBe('IF(orders.s = \'F\', 1, 0)');
  });

  test('preserves the entity qualifier through a rewrite', async () => {
    // The qualifier-preservation guard depends on this: the engine must not
    // re-case or requalify `orders.` when it rewrites the surrounding function.
    const [res] = await polyglotTranspiler(
        [{
          id: '0',
          dialect: 'SNOWFLAKE',
          expression: 'DATEADD(day, 7, orders.d)'
        }],
        'BIGQUERY');
    expect(res.sql).toContain('orders.d');
  });

  test(
      'targets ANSI_SQL as dialect-neutral, not silently BigQuery',
      async () => {
        // ANSI_SQL maps to the engine's neutral 'generic' dialect; it must not
        // be clobbered to BigQuery. `::double` renders as the generic
        // `CAST(... AS DOUBLE)` under ANSI, vs `SAFE_CAST(... AS FLOAT64)`
        // under BigQuery.
        const [ansi] = await polyglotTranspiler(
            [{id: '0', dialect: 'DATABRICKS', expression: 'x::double'}],
            'ANSI_SQL');
        expect(ansi.sql).toBe('CAST(x AS DOUBLE)');
        const [bq] = await polyglotTranspiler(
            [{id: '0', dialect: 'DATABRICKS', expression: 'x::double'}],
            'BIGQUERY');
        expect(bq.sql).toBe('SAFE_CAST(x AS FLOAT64)');
      });

  // PostgreSQL's epoch of the INTERVAL `i`, in seconds.
  const epochOf = (i: string) => '(CAST(' + ([
    ['YEAR', 31557600000000], ['MONTH', 2592000000000], ['DAY', 86400000000], ['HOUR', 3600000000],
    ['MINUTE', 60000000], ['SECOND', 1000000],
  ] as const).map(([p, n]) => `EXTRACT(${p} FROM ${i}) * ${n} + `).join('') +
      `EXTRACT(MICROSECOND FROM ${i}) AS NUMERIC) / 1000000)`;

  // Each construct import translates, with the BigQuery SQL it writes, and
  // constructs it leaves untranslated. Every construct a `sql` row uses gives
  // the source dialect's value in BigQuery for ordinary data, and every `sql`
  // passes a BigQuery dry run against a table that has each column the row
  // names, given each query parameter it names.
  test.each([
    // Values, operators, CASE and NULL handling.
    ['POSTGRES', 'SUM(x) * COUNT(*) + COUNT(DISTINCT a) - 1', {sql: 'SUM(x) * COUNT(*) + COUNT(DISTINCT a) - 1'}],
    ['POSTGRES', "CASE WHEN a > 2 THEN 'big' WHEN a BETWEEN 1 AND 2 THEN NULL ELSE COALESCE(s, 'none') END", {sql: "CASE WHEN a > 2 THEN 'big' WHEN a BETWEEN 1 AND 2 THEN NULL ELSE COALESCE(s, 'none') END"}],
    ['POSTGRES', 'CASE a WHEN 7 THEN -1.5 END + 1', {sql: "CASE a WHEN 7 THEN -NUMERIC '1.5' END + 1"}],
    ['POSTGRES', 'FLOOR(a * 0.29 * 100) + 0.1234567891', {sql: "FLOOR(a * NUMERIC '0.29' * 100) + BIGNUMERIC '0.1234567891'"}],
    ['SNOWFLAKE', 'IFF(a > 2, NVL(z, 0), IFNULL(b, 1))', {sql: 'IF(a > 2, COALESCE(z, 0), COALESCE(b, 1))'}],
    ['MYSQL', 'IF(a NOT IN (7, 8) AND z IS NOT NULL, NULLIF(a, 0), 0)', {sql: 'IF(a NOT IN (7, 8) AND z IS NOT NULL, NULLIF(a, 0), 0)'}],
    ['MYSQL', 'IF(flag, a + 1, a) = CASE WHEN NOT flag THEN a END', {sql: 'IF(flag, a + 1, a) = CASE WHEN NOT flag THEN a END'}],
    ['SQLSERVER', 'COALESCE([order total], 0) * 2 - 1', {sql: 'COALESCE(`order total`, 0) * 2 - 1'}],
    ['POSTGRES', 'größe * 2', {sql: '`größe` * 2'}],
    ['POSTGRES', 'extract + 1', {sql: '`extract` + 1'}],
    ['SQLSERVER', 'amount > @threshold', {sql: 'amount > @threshold'}],
    ['POSTGRES', '"a`b" + 1', {error: 'kcmd does not translate a name that holds a backtick or a backslash'}],
    ['POSTGRES', 'orders."a\\b" + 1', {error: 'kcmd does not translate a name that holds a backtick or a backslash'}],
    ['POSTGRES', 'copy IS NOT NULL', {sql: 'copy IS NOT NULL'}],
    ['POSTGRES', "call = 'inbound'", {sql: "call = 'inbound'"}],
    ['SQLSERVER', "call = 'inbound'", {error: 'kcmd does not translate a text it cannot read as one expression'}],
    ['SQLSERVER', 'limit + 1', {sql: '`limit` + 1'}],
    ['POSTGRES', "s LIKE 'a%' OR NOT (a <> b) AND TRUE", {sql: "s LIKE 'a%' OR NOT (a <> b) AND TRUE"}],
    ['ALLOYDB', '"orders"."amount" + 1', {sql: '`orders`.`amount` + 1'}],
    ['SPANNER', 'SUM(IF(a = 1, a - b, 0)) / COUNT(*)', {sql: 'SUM(IF(a = 1, a - b, 0)) / COUNT(*)'}],
    ['BIGQUERY', 'EXTRACT(HOUR FROM t)', {sql: 'EXTRACT(HOUR FROM t)'}],
    ['MYSQL', 'SUM(a)--1 -- note', {sql: 'SUM(a) - -1 /* note */'}],
    ['MYSQL', "IF(a--1 > 0, '--x', '#')", {sql: "IF(a - -1 > 0, '--x', '#')"}],
    ['MYSQL', "IF(a--1 > 0, 'x\n--y', 'z')", {sql: "IF(a - -1 > 0, 'x\\n--y', 'z')"}],
    ['MYSQL', 'a = b IS NULL', {sql: '(a = b) IS NULL'}],
    ['POSTGRES', "a = b IS NOT NULL OR s NOT LIKE 'a%' = flag", {sql: "(a = b) IS NOT NULL OR (s NOT LIKE 'a%') = flag"}],
    ['DATABRICKS', 'a < b IS NULL', {sql: '(a < b) IS NULL'}],
    // Strings and numbers.
    ['SNOWFLAKE', 'LENGTH(UPPER(TRIM(s)) || LOWER(s))', {sql: "LENGTH(UPPER(TRIM(s, ' ')) || LOWER(s))"}],
    ['SNOWFLAKE', "CONCAT(s, 'x') || s", {sql: "CONCAT(s, 'x') || s"}],
    ['POSTGRES', "s || ' ' || 1.5", {error: 'kcmd does not translate || of a value that is not text'}],
    ['DATABRICKS', 'concat(s, YEAR(d))', {error: 'kcmd does not translate concat of a value that is not text'}],
    ['SNOWFLAKE', 'ROUND(x, 1) * ABS(x) * FLOOR(x) * CEIL(x)', {sql: 'ROUND(x, 1) * ABS(x) * FLOOR(x) * CEIL(x)'}],
    ['SNOWFLAKE', 'SUM(a) / AVG(x)', {sql: 'CAST(SUM(a) AS NUMERIC) / AVG(CAST(x AS NUMERIC))'}],
    ['SNOWFLAKE', '((SUM(a) - SUM(b)) / SUM(a)) * 100', {sql: '(CAST((SUM(a) - SUM(b)) AS NUMERIC) / SUM(a)) * 100'}],
    ['SNOWFLAKE', '((NVL(a, 0))) > 1 -- c', {sql: '((COALESCE(a, 0))) > 1 /* c */'}],
    ['MYSQL', '((COALESCE(ordered_at, NOW()))) IS NULL # when', {sql: "((COALESCE(ordered_at, DATETIME_TRUNC(CURRENT_DATETIME('UTC'), SECOND)))) IS NULL /* when */"}],
    ['POSTGRES', 'AVG(x)', {sql: 'AVG(CAST(x AS NUMERIC))'}],
    ['POSTGRES', 'TRIM(FROM s)', {sql: "TRIM(s, ' ')"}],
    // Text compared by a collation, which differs only for text that differs in
    // letter case, accents or trailing spaces, and in PostgreSQL also in the
    // spaces and punctuation it sorts by.
    ['MYSQL', 'MAX(s) > MIN(s) OR COUNT(DISTINCT s) IN (1, 2)', {sql: 'MAX(s) > MIN(s) OR COUNT(DISTINCT s) IN (1, 2)'}],
    ['SQLSERVER', "CASE s WHEN 'a' THEN NULLIF(UPPER(s), LOWER(s)) END LIKE 'A%'", {sql: "CASE s WHEN 'a' THEN NULLIF(UPPER(s), LOWER(s)) END LIKE 'A%'"}],
    ['POSTGRES', "a < b OR s BETWEEN 'a' AND 'b'", {sql: "a < b OR s BETWEEN 'a' AND 'b'"}],
    // Casts and literals.
    ['POSTGRES', "t::timestamp >= ds::timestamp AND t < ds::timestamptz OR d = DATE '2024-01-01'", {sql: "CAST(t AS DATETIME) >= CAST(ds AS DATETIME) AND t < CAST(ds AS TIMESTAMP) OR d = '2024-01-01'"}],
    ['MYSQL', "t BETWEEN DATE '2024-01-01' AND DATE '2024-02-01' OR d IN (DATE '2024-1-2') OR DATE '2024-01-01' < DATE '2024-02-01'", {sql: "t BETWEEN '2024-01-01' AND '2024-02-01' OR d IN ('2024-1-2') OR CAST('2024-01-01' AS DATE) < CAST('2024-02-01' AS DATE)"}],
    ['SNOWFLAKE', 't::TIMESTAMP_NTZ < CURRENT_TIMESTAMP() OR t::TIMESTAMP_NTZ < ds::TIMESTAMP OR d = CURRENT_DATE', {sql: "CAST(t AS DATETIME) < CURRENT_DATETIME('America/Los_Angeles') OR CAST(t AS DATETIME) < CAST(ds AS DATETIME) OR d = CURRENT_DATE('America/Los_Angeles')"}],
    ['SQLSERVER', 'CAST(a AS FLOAT) * 2', {sql: 'CAST(a AS FLOAT64) * 2'}],
    // Dates.
    ['SQLSERVER', 'CAST(ds AS DATE) = CAST(GETDATE() AS DATE)', {sql: "CAST(ds AS DATE) = CAST(CURRENT_DATETIME('UTC') AS DATE)"}],
    ['POSTGRES', "DATE_TRUNC('month', \"order date\") = CURRENT_DATE AND t = NOW()", {sql: 'DATE_TRUNC(`order date`, MONTH) = CURRENT_DATE AND t = CURRENT_TIMESTAMP()'}],
    ['SNOWFLAKE', 'DATE_TRUNC(week, d)', {sql: 'DATE_TRUNC(d, ISOWEEK)'}],
    ['DATABRICKS', "date_trunc('QUARTER', d)", {sql: 'TIMESTAMP_TRUNC(TIMESTAMP(d), QUARTER)'}],
    ['DATABRICKS', 'date_trunc(MONTH, d)', {error: "kcmd does not translate date_trunc with part 'MONTH'"}],
    ['DATABRICKS', "date_trunc('month', d) < current_date()", {sql: 'TIMESTAMP_TRUNC(TIMESTAMP(d), MONTH) < TIMESTAMP(CURRENT_DATE)'}],
    ['POSTGRES', "date_part('year', d) * EXTRACT(MINUTE FROM t)", {sql: 'EXTRACT(YEAR FROM d) * EXTRACT(MINUTE FROM t)'}],
    ['SQLSERVER', 'DATEPART(month, d) - 1', {sql: 'EXTRACT(MONTH FROM d) - 1'}],
    ['SQLSERVER', 't >= GETDATE() OR d + 1 > d', {sql: "t >= CURRENT_DATETIME('UTC') OR d + 1 > d"}],
    ['MYSQL', 'QUARTER(CURDATE()) + 1', {sql: 'EXTRACT(QUARTER FROM CURRENT_DATE) + 1'}],
    ['DATABRICKS', 'hour(t) * minute(t)', {sql: 'EXTRACT(HOUR FROM t) * EXTRACT(MINUTE FROM t)'}],
    ['SQLSERVER', 'DATEDIFF(day, t, d)', {sql: 'DATE_DIFF(CAST(d AS DATETIME), CAST(t AS DATETIME), DAY)'}],
    ['ANSI_SQL', 'EXTRACT(YEAR FROM "d")', {sql: 'EXTRACT(YEAR FROM `d`)'}],
    // SPANNER texts, with Spanner's default time zone written out.
    ['SPANNER', "EXTRACT(HOUR FROM t) + EXTRACT(DAY FROM DATE '2024-01-01')", {sql: "EXTRACT(HOUR FROM t AT TIME ZONE 'America/Los_Angeles') + EXTRACT(DAY FROM CAST('2024-01-01' AS DATE))"}],
    ['SPANNER', "TIMESTAMP_TRUNC(t, DAY) = TIMESTAMP '2024-01-01 00:00:00'", {sql: "TIMESTAMP_TRUNC(t, DAY, 'America/Los_Angeles') = TIMESTAMP('2024-01-01 00:00:00', 'America/Los_Angeles')"}],
    ['SPANNER', "DATE(t) < CURRENT_DATE OR d = DATE '2024-01-01'", {sql: "DATE(t, 'America/Los_Angeles') < CURRENT_DATE('America/Los_Angeles') OR d = CAST('2024-01-01' AS DATE)"}],
    ['SPANNER', "CAST('2024-01-01 03:00:00' AS TIMESTAMP) = PARSE_TIMESTAMP('%F %T', ds)", {sql: "CAST(TIMESTAMP('2024-01-01 03:00:00', 'America/Los_Angeles') AS TIMESTAMP) = PARSE_TIMESTAMP('%F %T', ds, 'America/Los_Angeles')"}],
    ['SPANNER', "STRING(CURRENT_TIMESTAMP()) || FORMAT_TIMESTAMP('%F', t, 'UTC')", {sql: "STRING(CURRENT_TIMESTAMP(), 'America/Los_Angeles') || FORMAT_TIMESTAMP('%F', t, 'UTC')"}],
    ['SPANNER', "TIMESTAMP_DIFF(TIMESTAMP_ADD(t, INTERVAL 1 HOUR), t, MINUTE) + DATE_DIFF(DATE(t), d, DAY)", {sql: "TIMESTAMP_DIFF(TIMESTAMP_ADD(t, INTERVAL '1' HOUR), t, MINUTE) + DATE_DIFF(DATE(t, 'America/Los_Angeles'), d, DAY)"}],
    ['SPANNER', "EXTRACT(HOUR FROM t - (INTERVAL 1 HOUR)) + EXTRACT(HOUR FROM IF(s = 'AT', t, t)) -- note", {sql: "EXTRACT(HOUR FROM t - (INTERVAL '1' HOUR) AT TIME ZONE 'America/Los_Angeles') + EXTRACT(HOUR FROM IF(s = 'AT', t, t) AT TIME ZONE 'America/Los_Angeles') /* note */"}],
    ['SPANNER', "TIMESTAMP('2024-01-01T00:00:00Z') < TIMESTAMP '2024-01-01 00:00:00 GMT'", {sql: "TIMESTAMP('2024-01-01T00:00:00Z') < CAST('2024-01-01 00:00:00 GMT' AS TIMESTAMP)"}],
    ['SPANNER', "TIMESTAMP('2024-01-01 10:05:5Z') < TIMESTAMP '2024-01-01 00:00:00 UTC-08:00'", {sql: "TIMESTAMP('2024-01-01 10:05:5Z') < CAST('2024-01-01 00:00:00 UTC-08:00' AS TIMESTAMP)"}],
    ['SPANNER', "EXTRACT(HOUR FROM t - INTERVAL 1 HOUR AT TIME ZONE 'UTC')", {sql: "EXTRACT(HOUR FROM t - INTERVAL '1' HOUR AT TIME ZONE 'UTC')"}],
    ['SPANNER', 'TIMESTAMP(s)', {error: 'kcmd does not translate TIMESTAMP of a value that may be a string with its own time zone'}],
    ['SPANNER', "TIMESTAMP_DIFF(t, '2024-01-01', DAY)", {error: 'kcmd does not translate a date string that Spanner may read as a TIMESTAMP'}],
    ['SPANNER', 'SAFE.DATE(t)', {error: 'kcmd does not translate SAFE.DATE'}],
    ['SPANNER', 'a; b', {error: 'kcmd does not translate a text it cannot read as one expression'}],
    ['SPANNER', 'EXTRACT(DAYOFYEAR FROM d)', {error: 'kcmd does not translate EXTRACT of DAYOFYEAR from a value that may be a TIMESTAMP'}],
    ['SPANNER', 'EXTRACT(WEEK(MONDAY) FROM d)', {error: "kcmd does not translate EXTRACT with part 'WEEK(MONDAY)'"}],
    ['SPANNER', 'EXTRACT(TIMEZONE_HOUR FROM t)', {error: "kcmd does not translate EXTRACT with part 'TIMEZONE_HOUR'"}],
    ['SPANNER', 'DATE_TRUNC(d, WEEK(MONDAY))', {error: "kcmd does not translate DATE_TRUNC with part 'WEEK(MONDAY)'"}],
    ['SPANNER', 'TIMESTAMP_TRUNC(t, orders.day)', {error: "kcmd does not translate TIMESTAMP_TRUNC with part 'orders.day'"}],
    ['SPANNER', 'CAST(t AS DATE)', {error: 'kcmd does not translate CAST to DATE of a value that may be a TIMESTAMP'}],
    ['SPANNER', 'CAST(ds AS TIMESTAMP)', {error: 'kcmd does not translate CAST to TIMESTAMP of a value that may be a string or a DATE'}],
    ['SPANNER', "PARSE_DATE('%F', CAST(CAST(t AS DATE) AS STRING))", {error: 'kcmd does not translate CAST to DATE of a value that may be a TIMESTAMP'}],
    ['SPANNER', "DATE('2024-01-01 03:00:00')", {error: 'kcmd does not translate DATE of a string'}],
    ['SPANNER', "t BETWEEN '2024-01-01' AND '2024-02-01 10:00:00'", {error: 'kcmd does not translate BETWEEN of a date string and a value that may be a TIMESTAMP'}],
    // Comments.
    ['SNOWFLAKE', '-- next day\nNVL(d, DATEADD(day, 1, d))', {sql: 'COALESCE(d, DATE_ADD(d, INTERVAL 1 DAY)) /* next day */'}],
    ['POSTGRES', '/* a /* b */ c */ d', {sql: 'd /* a / * b * / c */'}],
    ['SQLSERVER', 'COALESCE(a, b) -- fallback', {sql: 'COALESCE(a, b) /* fallback */'}],
    ['POSTGRES', 'x /*note*/', {sql: 'x /* note */'}],
    // Each comment is written as often as the text writes it, and a string
    // that holds a comment's text is no comment. Comments that differ in the
    // white space inside their text count apart.
    ['SNOWFLAKE', "status = 'done' -- finished orders", {sql: "status = 'done' /* finished orders */"}],
    ['POSTGRES', '-- c\nx + 1 -- c', {sql: 'x + 1 /* c */ /* c */'}],
    ['POSTGRES', "((x = '/*c*/')) -- c", {sql: "((x = '/*c*/')) /* c */"}],
    ['POSTGRES', '(x = y /* a b */) AND (z = 1 /* ab */)', {sql: '(x = y /* a b */) AND (z = 1 /* ab */)'}],
    ['POSTGRES', 'x = y -- a b\nAND z = 1 -- ab', {sql: 'x = y /* a b */ AND z = 1 /* ab */'}],
    ['POSTGRES', "DATE_TRUNC('month' /* c */, d)", {sql: 'DATE_TRUNC(d, MONTH) /* c */'}],
    ['MYSQL', 'COALESCE(ordered_at, NOW())  # when the order was placed', {sql: "COALESCE(ordered_at, DATETIME_TRUNC(CURRENT_DATETIME('UTC'), SECOND)) /* when the order was placed */"}],
    ['MYSQL', 'amount# note', {sql: 'amount /* note */'}],
    ['MYSQL', 'SUM(a)--1 /* a--b */#c', {sql: 'SUM(a) - -1 /* a--b */ /* c */'}],
    ['MYSQL', 'SUM(a) -- a--b /*\n + 1 # c', {sql: 'SUM(a) /* a--b / * */ + 1 /* c */'}],
    ['MYSQL', "CONCAT('😀', a) # a's", {sql: "CONCAT('😀', a) /* a's */"}],
    ['MYSQL', "CONCAT('a#\nb', s) # note", {sql: "CONCAT('a#\\nb', s) /* note */"}],
    ['MYSQL', 'a /* # x\n# y */ + 1 # z', {sql: 'a /* # x\n# y */ + 1 /* z */'}],
    ['MYSQL', 'b /* s3://b/*.csv, s3://c/*.csv */ + 1', {sql: 'b /* s3://b/ *.csv, s3://c/ *.csv */ + 1'}],
    ['MYSQL', "IF(s = '#', `a#b`, c /* # */) # note", {sql: "IF(s = '#', `a#b`, c /* # */) /* note */"}],
    // Constructs off the list.
    ['POSTGRES', "TO_CHAR(d, 'YYYY-MM')", {error: 'kcmd does not translate TO_CHAR'}],
    ['SNOWFLAKE', 'MEDIAN(x)', {error: 'kcmd does not translate MEDIAN'}],
    ['SNOWFLAKE', 'SUM(x) OVER (PARTITION BY y)', {error: 'kcmd does not translate OVER'}],
    ['POSTGRES', 'a % b', {error: 'kcmd does not translate %'}],
    ['POSTGRES', 'SUM(a) / COUNT(*)', {error: 'kcmd does not translate /'}],
    ['SQLSERVER', 'AVG(a)', {error: 'kcmd does not translate AVG'}],
    ['ANSI_SQL', 'AVG("x")', {error: 'kcmd does not translate AVG'}],
    ['SQLSERVER', 'IIF(a > 0, 1, 0)', {error: 'kcmd does not translate IIF'}],
    ['SQLSERVER', 'ISNULL(z, 0)', {error: 'kcmd does not translate ISNULL'}],
    ['POSTGRES', "CONCAT(s, 'x')", {error: 'kcmd does not translate CONCAT'}],
    ['MYSQL', 'LENGTH(s)', {error: 'kcmd does not translate LENGTH'}],
    // The message names a function and a date part as written, though the
    // engine reads them by other names.
    ['MYSQL', 'CHAR_LENGTH(s)', {error: 'kcmd does not translate CHAR_LENGTH'}],
    ['DATABRICKS', 'substr(s, 1, 3)', {error: 'kcmd does not translate substr'}],
    ['SQLSERVER', 'DATEPART(w, d)', {error: "kcmd does not translate DATEPART with part 'w'"}],
    ['SQLSERVER', 'DATEPART(w, GETDATE)', {error: "kcmd does not translate DATEPART with part 'w'"}],
    ['SNOWFLAKE', 'DATE_TRUNC(orders.day, orders.d)', {error: "kcmd does not translate DATE_TRUNC with part 'orders.day'"}],
    ['DATABRICKS', 'round(x, 2)', {error: 'kcmd does not translate round'}],
    ['DATABRICKS', 'dateadd(DAY, 1, d)', {error: "kcmd does not translate dateadd with part 'DAY' on a value that may be a TIMESTAMP"}],
    ['ANSI_SQL', '"a" / "b"', {error: 'kcmd does not translate /'}],
    ['ANSI_SQL', 'ROUND("x")', {error: 'kcmd does not translate ROUND'}],
    ['SNOWFLAKE', 'FLOOR(a, 1)', {error: 'kcmd does not translate FLOOR with a scale'}],
    ['POSTGRES', 'x * 1e3', {error: 'kcmd does not translate the number 1e3'}],
    ['POSTGRES', '9223372036854775808 + 1', {error: 'kcmd does not translate the number 9223372036854775808'}],
    ['POSTGRES', "E'a'", {error: 'kcmd does not translate an escape string literal'}],
    ['POSTGRES', 'CAST(a AS VARCHAR)', {error: 'kcmd does not translate CAST to VARCHAR'}],
    ['POSTGRES', 'a::double precision', {error: 'kcmd does not translate CAST to DOUBLE PRECISION'}],
    ['POSTGRES', 'a::timestamp(3)', {error: 'kcmd does not translate CAST to TIMESTAMP(3)'}],
    // The engine holds a type's size in 32 bits. A cast written as a call
    // echoes its type and size as the author wrote them; a cast written
    // another way, as with `::`, keeps the engine's spelling, including a
    // wrapped size.
    ['POSTGRES', 'CAST(x AS VARCHAR(4294967297))', {error: 'kcmd does not translate CAST to VARCHAR(4294967297)'}],
    ['POSTGRES', 'CAST(x AS character   varying(4294967297))', {error: 'kcmd does not translate CAST to character varying(4294967297)'}],
    ['POSTGRES', 'x::varchar(4294967297)', {error: 'kcmd does not translate CAST to VARCHAR(1)'}],
    // A type the engine keeps as `custom` wraps the size inside its name.
    ['SQLSERVER', 'CAST(x AS NVARCHAR(4294967297))', {error: 'kcmd does not translate CAST to NVARCHAR(4294967297)'}],
    ['MYSQL', 'CAST(x AS NCHAR(4294967297))', {error: 'kcmd does not translate CAST to NCHAR(4294967297)'}],
    ['SNOWFLAKE', 'CAST(a AS TIMESTAMP_TZ)', {error: 'kcmd does not translate CAST to TIMESTAMP_TZ'}],
    ['SNOWFLAKE', 'TRY_CAST(a AS TIMESTAMP)', {error: 'kcmd does not translate TRY_CAST to TIMESTAMP'}],
    ['SNOWFLAKE', 'TRY_CAST(a AS TIMESTAMP_NTZ)', {error: 'kcmd does not translate TRY_CAST to TIMESTAMP_NTZ'}],
    ['POSTGRES', "CAST('2024-03-15 10:00:00' AS DATE)", {error: "kcmd does not translate CAST to DATE of '2024-03-15 10:00:00'"}],
    ['POSTGRES', "DATE '2024-03-15 10:00:00'", {error: "kcmd does not translate DATE '2024-03-15 10:00:00'"}],
    ['SQLSERVER', 'TRY_CAST(ds AS DATE)', {error: 'kcmd does not translate TRY_CAST to DATE of a column'}],
    ['MYSQL', 'COUNT(DISTINCT a, b)', {error: 'kcmd does not translate COUNT of more than one value'}],
    ['POSTGRES', 'SUM(x) FILTER (WHERE y > 0)', {error: 'kcmd does not translate SUM with FILTER'}],
    ['SNOWFLAKE', 'COUNT(x) IGNORE NULLS', {error: 'kcmd does not translate COUNT with IGNORE NULLS or RESPECT NULLS'}],
    ['POSTGRES', "TIMESTAMP '2024-01-01 10:00:00'", {error: 'kcmd does not translate a timestamp literal'}],
    ['SNOWFLAKE', "s LIKE 'a\\\\_b'", {error: 'kcmd does not translate LIKE with a backslash in its pattern'}],
    ['SQLSERVER', "s LIKE '[a-c]%' -- first letters", {error: 'kcmd does not translate LIKE with a bracket in its pattern'}],
    ['SQLSERVER', "s NOT LIKE '%[0-9]%'", {error: 'kcmd does not translate NOT LIKE with a bracket in its pattern'}],
    ['DATABRICKS', "s = 'it''s'", {error: "kcmd does not translate a string with ''"}],
    ['MYSQL', "s LIKE '%\\_%'", {error: 'kcmd does not translate a string with \\_'}],
    ['MYSQL', 'a /*!50000 + 1 */', {error: 'kcmd does not translate a MySQL executable comment'}],
    ['MYSQL', 'a /*+ BKA(t) */', {error: 'kcmd does not translate a MySQL optimizer hint'}],
    ['POSTGRES', 'TRIM(BOTH FROM s)', {error: 'kcmd does not translate TRIM with BOTH, LEADING or TRAILING'}],
    // The message keeps an infix NOT in the operator's name.
    ['POSTGRES', "s NOT LIKE 'a%' ESCAPE '!'", {error: 'kcmd does not translate NOT LIKE with ESCAPE'}],
    ['POSTGRES', 's NOT IN (SELECT 1)', {error: 'kcmd does not translate NOT IN with a subquery'}],
    ['POSTGRES', 'n NOT BETWEEN SYMMETRIC 1 AND 2', {error: 'kcmd does not translate NOT BETWEEN with SYMMETRIC'}],
    ['POSTGRES', "s NOT ILIKE 'a%'", {error: 'kcmd does not translate NOT ILIKE'}],
    ['DATABRICKS', "s NOT RLIKE 'a'", {error: 'kcmd does not translate NOT RLIKE'}],
    // A prefix NOT is its own operator, so the message names the node it wraps.
    ['POSTGRES', 'NOT s IN (SELECT 1)', {error: 'kcmd does not translate IN with a subquery'}],
    ['POSTGRES', 'NOT n BETWEEN SYMMETRIC 1 AND 2', {error: 'kcmd does not translate BETWEEN with SYMMETRIC'}],
    ['DATABRICKS', 'NOT MAX(b) FILTER (WHERE y > 0)', {error: 'kcmd does not translate MAX with FILTER'}],
    ['POSTGRES', "DATE_TRUNC('decade', d)", {error: "kcmd does not translate DATE_TRUNC with part 'decade'"}],
    // The part is not a column named like it, and has no parentheses.
    ['SPANNER', "DATE_TRUNC(d, 'D')", {error: "kcmd does not translate DATE_TRUNC with part 'D'"}],
    ['SPANNER', "TIMESTAMP_TRUNC(year, 'YEAR')", {error: "kcmd does not translate TIMESTAMP_TRUNC with part 'YEAR'"}],
    ['SPANNER', 'DATE_TRUNC(week, (WEEK))', {error: "kcmd does not translate DATE_TRUNC with part 'WEEK'"}],
    ['POSTGRES', "DATE_TRUNC(('decade'), d)", {error: "kcmd does not translate DATE_TRUNC with part 'decade'"}],
    ['SQLSERVER', 'DATEPART(wk, week)', {error: "kcmd does not translate DATEPART with part 'wk'"}],
    ['POSTGRES', 'EXTRACT(DOW FROM d)', {error: "kcmd does not translate EXTRACT with part 'DOW'"}],
    ['POSTGRES', 'EXTRACT(week(monday) FROM d)', {error: "kcmd does not translate EXTRACT with part 'week(monday)'"}],
    ['POSTGRES', 'EXTRACT(DAY FROM shipped - ordered)', {error: 'kcmd does not translate EXTRACT of a difference'}],
    // PostgreSQL's EXTRACT of an INTERVAL gives a numeric, and its DATE_PART a
    // double.
    ['POSTGRES', "EXTRACT(HOUR FROM INTERVAL '25 hours')", {sql: 'CAST(EXTRACT(HOUR FROM INTERVAL 25 HOUR) AS NUMERIC)'}],
    ['POSTGRES', "EXTRACT(QUARTER FROM INTERVAL '5 months')", {sql: 'CAST(DIV(EXTRACT(MONTH FROM INTERVAL 5 MONTH), 3) + 1 AS NUMERIC)'}],
    ['POSTGRES', "EXTRACT(CENTURY FROM '1 year 2 months'::interval)", {sql: 'CAST(DIV(EXTRACT(YEAR FROM (INTERVAL 1 YEAR + INTERVAL 2 MONTH)), 100) AS NUMERIC)'}],
    ['POSTGRES', "DATE_PART('millisecond', INTERVAL '1 day' * 2)", {sql: 'CAST((CAST(EXTRACT(SECOND FROM INTERVAL 1 DAY * 2) * 1000000 + EXTRACT(MICROSECOND FROM INTERVAL 1 DAY * 2) AS NUMERIC) / 1000) AS FLOAT64)'}],
    ['POSTGRES', 'EXTRACT(EPOCH FROM CURRENT_DATE - NOW())', {sql: epochOf('JUSTIFY_HOURS(TIMESTAMP(CURRENT_DATE) - TIMESTAMP(CURRENT_TIMESTAMP()))')}],
    ['MYSQL', 'YEAR(COALESCE(d + 1, d))', {error: 'kcmd does not translate YEAR of COALESCE'}],
    ['MYSQL', "YEAR('2024-01-31')", {error: 'kcmd does not translate YEAR of a string'}],
    ['SQLSERVER', 'YEAR(DATEADD(day, 1, d))', {error: 'kcmd does not translate YEAR of DATEADD'}],
    ['SNOWFLAKE', 'YEAR(t::TIMESTAMP_LTZ)', {error: 'kcmd does not translate CAST to TIMESTAMP_LTZ'}],
    ['POSTGRES', "d + INTERVAL '1.5' DAY", {error: 'kcmd does not translate INTERVAL 1.5 DAY'}],
    ['MYSQL', 'd + INTERVAL -1.5 DAY', {error: 'kcmd does not translate INTERVAL -1.5 DAY'}],
    ['POSTGRES', "d + INTERVAL '1:30' HOUR TO MINUTE", {error: 'kcmd does not translate INTERVAL 1:30 HOUR TO MINUTE'}],
    ['SNOWFLAKE', "d + INTERVAL '1' DAY(9) TO SECOND(3)", {error: 'kcmd does not translate INTERVAL 1 DAY(9) TO SECOND(3)'}],
    ['POSTGRES', "d + INTERVAL '1' DAY TO SECOND(3)", {error: 'kcmd does not translate INTERVAL 1 DAY TO SECOND(3)'}],
    ['DATABRICKS', "d + INTERVAL '2' SECOND(3)", {error: 'kcmd does not translate INTERVAL 2 SECOND(3)'}],
    ['SPANNER', "d + INTERVAL '''1''' DAY", {error: 'kcmd does not translate a triple quoted string literal'}],
    ['POSTGRES', "2 * INTERVAL '1 day'", {sql: '2 * INTERVAL 1 DAY'}],
    ['MYSQL', "'2024-01-01' + INTERVAL 1 DAY", {error: 'kcmd does not translate + of a string, whose sum MySQL gives as text'}],
    ['MYSQL', '-20240101 + INTERVAL 1 DAY', {error: 'kcmd does not translate + of a number'}],
    ['MYSQL', "TIMESTAMP '2024-01-31 10:00:00' + INTERVAL 1 DAY", {error: 'kcmd does not translate + of a timestamp literal'}],
    ['MYSQL', 'd + 1 + INTERVAL 1 DAY', {error: 'kcmd does not translate + of a sum'}],
    ['POSTGRES', "(d + 1) + INTERVAL '1 month'", {sql: '(d + 1) + INTERVAL 1 MONTH'}],
    // MySQL's compound units.
    ['MYSQL', "DATE_ADD(CURDATE(), INTERVAL '1:30' HOUR_MINUTE)", {sql: 'CURRENT_DATE + (INTERVAL 1 HOUR + INTERVAL 30 MINUTE)'}],
    ['MYSQL', "CURDATE() - INTERVAL '1 2' DAY_HOUR", {sql: 'CURRENT_DATE - (INTERVAL 1 DAY + INTERVAL 2 HOUR)'}],
    ['MYSQL', "NOW() + INTERVAL '1 2' DAY_HOUR", {sql: "DATE_ADD(DATETIME_TRUNC(CURRENT_DATETIME('UTC'), SECOND), INTERVAL 26 HOUR)"}],
    ['MYSQL', "CURDATE() + INTERVAL '5' SECOND_MICROSECOND", {sql: 'CURRENT_DATE + (INTERVAL 0 SECOND + INTERVAL 500000 MICROSECOND)'}],
    ['MYSQL', "DATE_ADD(d, INTERVAL '1-2' YEAR_MONTH)", {sql: 'DATE_ADD(d, INTERVAL 14 MONTH)'}],
    ['MYSQL', "CURDATE() + INTERVAL '1:2:3' HOUR_MINUTE", {error: 'kcmd does not translate INTERVAL 1:2:3 HOUR_MINUTE'}],
    ['DATABRICKS', '(d + 1) + INTERVAL 1 HOUR', {sql: 'TIMESTAMP(d + 1) + INTERVAL 1 HOUR'}],
    ['MYSQL', 'd - 1 - INTERVAL 1 DAY', {error: 'kcmd does not translate - of a difference'}],
    ['MYSQL', 'COALESCE(d - 1, d) + INTERVAL 1 DAY', {error: 'kcmd does not translate + of COALESCE'}],
    ['MYSQL', "INTERVAL 1 DAY + '2 day'", {error: 'kcmd does not translate + of an INTERVAL'}],
    ['MYSQL', 'INTERVAL 1 DAY - d', {error: 'kcmd does not translate - with INTERVAL 1 DAY first'}],
    ['MYSQL', 'd + INTERVAL n DAY', {sql: 'DATE_ADD(d, INTERVAL n DAY)'}],
    ['MYSQL', 'd + INTERVAL -9223372036854775808 DAY', {error: 'kcmd does not translate the number 9223372036854775808'}],
    ['MYSQL', 'd + INTERVAL 1 MICROSECOND', {sql: 'd + INTERVAL 1 MICROSECOND'}],
    ['DATABRICKS', 'd + INTERVAL 1 DAY + INTERVAL 2 HOUR', {error: 'kcmd does not translate + INTERVAL 2 HOUR, which gives a TIMESTAMP for a DATE in Databricks and a DATETIME in BigQuery'}],
    ['ANSI_SQL', `"d" + INTERVAL '1' DAY`, {error: 'kcmd does not translate + INTERVAL 1 DAY, which gives a DATE in some databases and a timestamp in others'}],
    ['POSTGRES', 'a AS b', {error: 'kcmd does not translate a text it cannot read as one expression'}],
    ['POSTGRES', 'flag = n BETWEEN 1 AND 2', {error: 'kcmd does not translate = and BETWEEN without parentheses, which databases group in different orders'}],
    ['MYSQL', 'n BETWEEN 1 AND 2 IS NULL', {error: 'kcmd does not translate BETWEEN and IS NULL without parentheses, which databases group in different orders'}],
    ['DATABRICKS', "s LIKE 'a%' = TRUE", {error: 'kcmd does not translate LIKE and = without parentheses, which databases group in different orders'}],
    ['SNOWFLAKE', 'a = b IS NULL', {error: 'kcmd does not translate = and IS NULL without parentheses, which databases group in different orders'}],
    ['POSTGRES', "a = b NOT LIKE 'a%'", {error: 'kcmd does not translate = and NOT LIKE without parentheses, which databases group in different orders'}],
    // A prefix NOT before LIKE, which most dialects read as unparsed SQL,
    // named as written, keeping its operand and letter case.
    ['POSTGRES', "NOT s LIKE 'a%'", {error: "kcmd does not translate NOT s LIKE 'a%'"}],
    ['POSTGRES', "NOT x LIKE 'a%'", {error: "kcmd does not translate NOT x LIKE 'a%'"}],
    // Values whose types import cannot see.
    ['POSTGRES', 'a - b', {error: 'kcmd does not translate - without a number, SUM, COUNT or AVG on one side'}],
    ['SQLSERVER', "first_name + ' '", {error: 'kcmd does not translate + of a string'}],
    ['MYSQL', 'CURDATE() - 7', {error: 'kcmd does not translate - of a date, which MySQL turns into its digits'}],
    ['MYSQL', '-CURDATE()', {error: 'kcmd does not translate - on a DATE, which MySQL turns into its digits'}],
    ['MYSQL', 'd - INTERVAL 1 DAY - 1', {error: 'kcmd does not translate - of a date, which MySQL turns into its digits'}],
    ['MYSQL', 'DATE_ADD(d, INTERVAL 1 DAY) - 1', {error: 'kcmd does not translate - of a date, which MySQL turns into its digits'}],
    ['SQLSERVER', 'DATEADD(day, 1, GETDATE()) - 1', {sql: "DATE_SUB(DATE_ADD(CURRENT_DATETIME('UTC'), INTERVAL 1 DAY), INTERVAL 1 DAY)"}],
    ['SQLSERVER', 'GETDATE() - 7', {sql: "DATE_SUB(CURRENT_DATETIME('UTC'), INTERVAL 7 DAY)"}],
    ['POSTGRES', 'CURRENT_DATE * 7', {error: 'kcmd does not translate * of a date'}],
    ['SNOWFLAKE', 'CURRENT_DATE - 1.5', {error: 'kcmd does not translate - of a date'}],
    ['MYSQL', 'COALESCE(e, CASE WHEN a > 0 THEN IF(a > 1, MIN(NULLIF(MAX(d + INTERVAL 1 DAY), e)), d) END) - 1', {error: 'kcmd does not translate - of a date, which MySQL turns into its digits'}],
    ['SNOWFLAKE', 'CASE WHEN a > 0 THEN e ELSE IFF(a > 1, e, NVL(e, CURRENT_DATE)) END - 1', {sql: "CASE WHEN a > 0 THEN e ELSE IF(a > 1, e, COALESCE(e, CURRENT_DATE('America/Los_Angeles'))) END - 1"}],
    ['POSTGRES', 'COALESCE(d, CURRENT_DATE) + 1', {sql: 'COALESCE(d, CURRENT_DATE) + 1'}],
    ['SNOWFLAKE', "DATE_TRUNC('month', d) - 1", {sql: 'DATE_TRUNC(d, MONTH) - 1'}],
    ['MYSQL', 'SUM(a > 2)', {error: 'kcmd does not translate SUM of a comparison'}],
    ['MYSQL', 'MAX(a > 2)', {error: 'kcmd does not translate MAX of a comparison'}],
    ['MYSQL', 'COALESCE(a > b, 0)', {error: 'kcmd does not translate COALESCE of a comparison'}],
    ['MYSQL', "a || ' ' || b", {error: 'kcmd does not translate OR of a string'}],
    ['DATABRICKS', "flag = s IN ('a', 'b')", {error: 'kcmd does not translate IN of a comparison'}],
    ['MYSQL', "flag = s NOT LIKE 'a%'", {error: 'kcmd does not translate NOT LIKE of a comparison'}],
    ['MYSQL', '(a = b) IS NOT TRUE', {error: 'kcmd does not translate IS NOT TRUE'}],
    ['MYSQL', '(a = b) <=> c', {error: 'kcmd does not translate <=>'}],
    ['POSTGRES', 'd::date < now()', {sql: 'TIMESTAMP(CAST(d AS DATE)) < CURRENT_TIMESTAMP()'}],
    ['POSTGRES', 'd::date NOT BETWEEN a AND now()', {sql: 'TIMESTAMP(CAST(d AS DATE)) NOT BETWEEN a AND CURRENT_TIMESTAMP()'}],
    ['MYSQL', 'CURDATE() - INTERVAL 1 QUARTER < NOW()', {sql: "DATE_SUB(CURRENT_DATE, INTERVAL 1 QUARTER) < DATETIME_TRUNC(CURRENT_DATETIME('UTC'), SECOND)"}],
    ['POSTGRES', "t::timestamptz >= CURRENT_DATE - INTERVAL '1 month'", {sql: 'CAST(t AS TIMESTAMP) >= TIMESTAMP(CURRENT_DATE - INTERVAL 1 MONTH)'}],
    ['POSTGRES', 'CURRENT_DATE - 7 < NOW()', {sql: 'TIMESTAMP(DATE_SUB(CURRENT_DATE, INTERVAL 7 DAY)) < CURRENT_TIMESTAMP()'}],
    ['SQLSERVER', 'DATEADD(day, 1, CAST(d AS DATE)) < GETDATE()', {sql: "DATE_ADD(CAST(d AS DATE), INTERVAL 1 DAY) < CURRENT_DATETIME('UTC')"}],
    ['DATABRICKS', 'date_add(d, 1) < current_timestamp()', {sql: 'TIMESTAMP(DATE_ADD(CAST(CAST(d AS DATETIME) AS DATE), INTERVAL 1 DAY)) < CURRENT_TIMESTAMP()'}],
    ['MYSQL', 'DATE_ADD(CURDATE(), INTERVAL 1 HOUR) < NOW()', {sql: "(CURRENT_DATE + INTERVAL 1 HOUR) < DATETIME_TRUNC(CURRENT_DATETIME('UTC'), SECOND)"}],
    // Calls with no arguments: PI(), RANDOM() where RAND() gives its value, and
    // calls off the list.
    ['POSTGRES', 'PI() * r * r', {sql: 'ACOS(-1) * r * r'}],
    ['POSTGRES', 'RANDOM()', {sql: 'RAND()'}],
    ['SNOWFLAKE', 'RANDOM()', {error: 'kcmd does not translate RANDOM'}],
    ['MYSQL', 'ROW_NUMBER() + 1', {error: 'kcmd does not translate ROW_NUMBER'}],
    // Date, format and conversion functions off the list.
    ['MYSQL', 'DAYNAME(order_date)', {error: 'kcmd does not translate DAYNAME'}],
    ['SQLSERVER', 'CONVERT(varchar(10), d, 103)', {error: 'kcmd does not translate CONVERT'}],
    ['DATABRICKS', "to_date(s, 'yyyy-MM-dd HH:mm:ss')", {error: 'kcmd does not translate to_date'}],
    ['SNOWFLAKE', 'TO_TIMESTAMP(n, 3)', {error: 'kcmd does not translate TO_TIMESTAMP'}],
    ['SQLSERVER', "FORMAT(d, 'yyyy-MM')", {error: 'kcmd does not translate FORMAT'}],
    ['MYSQL', 'LAST_DAY(CURDATE())', {error: 'kcmd does not translate LAST_DAY'}],
    ['SNOWFLAKE', 'ADD_MONTHS(CURRENT_DATE(), -1)', {error: 'kcmd does not translate ADD_MONTHS'}],
    ['SQLSERVER', 'DATEDIFF(dd, a, b)', {error: "kcmd does not translate DATEDIFF with part 'dd'"}],
    ['SQLSERVER', 'DATEADD(day, DATEDIFF(day, 0, GETDATE()), 0)', {error: 'kcmd does not translate DATEADD of a number'}],
    ['SQLSERVER', 'TRY_CONVERT(date, s)', {error: 'kcmd does not translate TRY_CONVERT'}],
    ['MYSQL', 'TO_DAYS(d)', {error: 'kcmd does not translate TO_DAYS'}],
    ['DATABRICKS', 'make_date(2024, 2, 30)', {error: 'kcmd does not translate make_date'}],
    ['SNOWFLAKE', 'TO_NUMBER(s)', {error: 'kcmd does not translate TO_NUMBER'}],
  ] as const)('translates %s %s, or leaves it untranslated', async (dialect, expression, want) => {
    expect(await polyglotTranspiler([{id: '0', dialect, expression}], 'BIGQUERY'))
        .toEqual([{id: '0', ...want}]);
  });

  test('reports an error when the engine cannot write the repaired SQL', async () => {
    const generate = spyOn(await loadSqlEngine(), 'generate')
                         .mockReturnValue({success: false, error: 'boom'});
    try {
      expect(await polyglotTranspiler(
                 [{id: '0', dialect: 'POSTGRES', expression: "DATE_TRUNC('month', d)"}],
                 'BIGQUERY'))
          .toEqual([{id: '0', error: 'boom'}]);
    } finally {
      generate.mockRestore();
    }
  });

  // A canary for the repairs above. It calls the engine directly, without
  // the adapter, and expects the broken BigQuery it writes today. When an
  // engine upgrade makes this fail, the engine translates that form itself:
  // delete its repair from "BigQuery repairs" in transpile.ts, and its case
  // here.
  test('the engine still writes the forms the adapter repairs unchanged', async () => {
    const engine = await loadSqlEngine();
    const unchanged = [
      ['postgresql', "DATE_TRUNC('month', d)", "DATE_TRUNC('month', d)"],
      ['postgresql', "date_part('year', d)", "DATE_PART('year', d)"],
      ['tsql', 'YEAR(DATEADD(day, 1, d))', 'YEAR(DATEADD(day, 1, d))'],
      ['mysql', 'QUARTER(d)', 'QUARTER(d)'],
      ['snowflake', 'd::TIMESTAMP_NTZ', 'CAST(d AS TIMESTAMPNTZ)'],
      ['bigquery', 'EXTRACT(DAYOFWEEK FROM t)', 'EXTRACT(DOW FROM t)'],
      ['databricks', 'a = b = c', 'a = b = c'],
      ['postgresql', 'a = b IS NULL', 'a = b IS NULL'],
      ['postgresql', 'TRIM(s) || 0.29', 'TRIM(s) || 0.29'],
    ];
    expect(unchanged.map(([dialect, sql]) => [
      dialect, sql, engine.transpile(sql, dialect, 'bigquery').sql?.[0],
    ])).toEqual(unchanged);
    // The engine reads BigQuery's TIMESTAMP back without its time zone.
    expect(engine.generate([sqlExpressionTree('CAST(x AS TIMESTAMP)', 'BIGQUERY')], 'bigquery')
               .sql?.[0]).toBe('CAST(x AS DATETIME)');
    // The adapter writes each date arithmetic as a call the engine does not
    // know, which the engine keeps with its arguments translated.
    expect(engine.transpile("KCMD_DATE_ARITHMETIC(NOW(), 1, 'DAY', '+')", 'mysql', 'bigquery').sql?.[0])
        .toBe("KCMD_DATE_ARITHMETIC(CURRENT_TIMESTAMP(), 1, 'DAY', '+')");
  });

  test('leaves a field it refuses without a BIGQUERY entry, with a warning', async () => {
    const field = (name: string, expression: string): Field =>
        ({name, dialects: [{dialect: 'POSTGRES', expression}]});
    const {model, warnings} = await transpileModel(ordersModel([
      field('month', "DATE_TRUNC('month', orders.d)"),
      field('label', "TO_CHAR(orders.d, 'YYYY-MM')"),
    ]));
    expect(model.entities[0].fields.map(f => f.dialects)).toEqual([
      [
        {dialect: 'POSTGRES', expression: "DATE_TRUNC('month', orders.d)"},
        {dialect: 'BIGQUERY', expression: 'DATE_TRUNC(orders.d, MONTH)'},
      ],
      [{dialect: 'POSTGRES', expression: "TO_CHAR(orders.d, 'YYYY-MM')"}],
    ]);
    expect(warnings).toEqual([
      "field 'orders.month': transpiled 'POSTGRES' -> 'BIGQUERY'",
      "field 'orders.label': could not transpile 'POSTGRES' -> 'BIGQUERY' " +
          '(kcmd does not translate TO_CHAR); left untranslated',
    ]);
  });

  test('reports a parse error per request rather than throwing', async () => {
    const [res] = await polyglotTranspiler(
        [{id: '0', dialect: 'SNOWFLAKE', expression: 'SELECT SELECT ((('}],
        'BIGQUERY');
    // Whatever the engine makes of it, the adapter must return a single
    // correlated response and never reject.
    expect(res.id).toBe('0');
    expect(res.error).toBeDefined();
  });
});

describe('polyglotTranspiler (date arithmetic)', () => {
  // The BigQuery SQL of each text, or 'untranslated'.
  const translate = async (dialect: string, texts: string[]) =>
      (await polyglotTranspiler(texts.map((expression, i) => ({id: String(i), dialect, expression})), 'BIGQUERY'))
          .map(r => r.sql ?? (r.error!.startsWith('kcmd does not translate') ? 'untranslated' : r.error!));
  const UNITS = ['SECOND', 'MINUTE', 'HOUR', 'DAY', 'WEEK', 'MONTH', 'QUARTER', 'YEAR'];
  const SUB_DAY = UNITS.slice(0, 3);
  // Databricks' whole months from a to b, which it counts by the calendar.
  const [ta, tb] = ['TIMESTAMP(a)', 'TIMESTAMP(b)'];
  const endDay = `CASE WHEN DATE(${tb}) > DATE(${ta}) AND TIME(${tb}) < TIME(${ta}) THEN DATE_SUB(DATE(${tb}), INTERVAL '1' DAY) ` +
      `WHEN DATE(${tb}) < DATE(${ta}) AND TIME(${tb}) > TIME(${ta}) THEN DATE_ADD(DATE(${tb}), INTERVAL '1' DAY) ELSE DATE(${tb}) END`;
  const monthsAB = `DIV(DATE_DIFF(${endDay}, DATE(${ta}), MONTH) * 32 + EXTRACT(DAY FROM ${endDay}) - EXTRACT(DAY FROM ${ta}), 32)`;
  const DAY_OR_LONGER = UNITS.slice(3);

  // Each row of each dialect's table: the sum, with {U} or {u} for the unit,
  // the operand as BigQuery writes it, the units BigQuery adds with DATE_ADD
  // and with `+`, and any of the operand of `+` when it differs, the units
  // BigQuery adds with `+` in UTC, and whether DATE_ADD adds a week as 7 days.
  // Every other unit stays untranslated.
  test.each([
    ['MYSQL', 'd + INTERVAL 1 {U}', 'd', DAY_OR_LONGER, SUB_DAY, {weekDays: true}],
    ['MYSQL', 'CURDATE() + INTERVAL 1 {U}', 'CURRENT_DATE', DAY_OR_LONGER, SUB_DAY],
    ['MYSQL', 'NOW() + INTERVAL 1 {U}', "DATETIME_TRUNC(CURRENT_DATETIME('UTC'), SECOND)", UNITS, []],
    ['POSTGRES', "d + INTERVAL '1 {u}'", 'd', [], UNITS.filter(u => u !== 'QUARTER')],
    ['POSTGRES', "d::date + INTERVAL '1 {u}'", 'CAST(d AS DATE)', [], UNITS.filter(u => u !== 'QUARTER')],
    ['POSTGRES', "d::date + INTERVAL '1 hour' + INTERVAL '1 {u}'", 'CAST(d AS DATE) + INTERVAL 1 HOUR', [], UNITS.filter(u => u !== 'QUARTER')],
    ['POSTGRES', "NOW() + INTERVAL '1 {u}'", 'CURRENT_TIMESTAMP()', [], [...SUB_DAY, 'DAY', 'WEEK'], {utc: ['MONTH', 'YEAR']}],
    ['SNOWFLAKE', 'DATEADD({u}, 1, d)', 'd', ['DAY', 'WEEK', 'MONTH', 'QUARTER', 'YEAR'], SUB_DAY, {weekDays: true}],
    ['SNOWFLAKE', 'DATEADD({u}, 1, CURRENT_DATE)', "CURRENT_DATE('America/Los_Angeles')", DAY_OR_LONGER, SUB_DAY],
    ['SNOWFLAKE', 'DATEADD({u}, 1, CURRENT_TIMESTAMP)', "CURRENT_DATETIME('America/Los_Angeles')", DAY_OR_LONGER, []],
    ['DATABRICKS', 'd + INTERVAL 1 {U}', 'd', ['DAY', 'WEEK', 'MONTH', 'YEAR'], [], {weekDays: true}],
    ['DATABRICKS', 'current_date() + INTERVAL 1 {U}', 'CURRENT_DATE', ['DAY', 'WEEK', 'MONTH', 'YEAR'], SUB_DAY, {plusOperand: 'TIMESTAMP(CURRENT_DATE)'}],
    ['DATABRICKS', 'now() + INTERVAL 1 {U}', 'CURRENT_TIMESTAMP()', [], [...SUB_DAY, 'DAY', 'WEEK'], {utc: ['MONTH', 'YEAR']}],
    ['DATABRICKS', 'dateadd({U}, 1, current_date())', 'TIMESTAMP(CURRENT_DATE)', [], [...SUB_DAY, 'DAY', 'WEEK'], {utc: ['MONTH', 'QUARTER', 'YEAR']}],
    ['SQLSERVER', 'DATEADD({u}, 1, d)', 'd', ['MINUTE', 'HOUR', ...DAY_OR_LONGER], [], {weekDays: true}],
    ['SQLSERVER', 'DATEADD({u}, 1, CAST(d AS DATE))', 'CAST(d AS DATE)', DAY_OR_LONGER, []],
    ['SQLSERVER', 'DATEADD({u}, 1, GETDATE())', "CURRENT_DATETIME('UTC')", UNITS, []],
    ['ANSI_SQL', `CURRENT_DATE + INTERVAL '1' {U}`, '', [], []],
  ] as [string, string, string, string[], string[], {plusOperand?: string; utc?: string[]; weekDays?: true}?][])(
      '%s %s adds the units of its row', async (dialect, sum, operand, dateAdd, plus, more = {}) => {
    const {plusOperand = operand, utc = [], weekDays} = more;
    const texts = UNITS.map(u => sum.replace('{U}', u).replace('{u}', u.toLowerCase()));
    expect(await translate(dialect, texts))
        .toEqual(UNITS.map(u => dateAdd.includes(u) ?
            `DATE_ADD(${operand}, INTERVAL ${weekDays && u === 'WEEK' ? '7 DAY' : `1 ${u}`})` :
            plus.includes(u) ? `${plusOperand} + INTERVAL 1 ${u}` :
            utc.includes(u) ? `TIMESTAMP(DATETIME(${operand}, 'UTC') + INTERVAL 1 ${u}, 'UTC')` : 'untranslated'));
  });

  // Whole numbers of days, the sums Databricks' date_add and date_sub read as
  // a DATE, sums whose operand is another sum, and texts left untranslated.
  test.each([
    ['POSTGRES', '7 + d::date', {sql: 'DATE_ADD(CAST(d AS DATE), INTERVAL 7 DAY)'}],
    ['DATABRICKS', "DATE '2024-01-01' - 7", {sql: "DATE_SUB(SAFE_CAST('2024-01-01' AS DATE), INTERVAL 7 DAY)"}],
    ['SNOWFLAKE', 'd + 30 < 7 + DATEADD(day, 1, d)', {sql: 'd + 30 < 7 + DATE_ADD(d, INTERVAL 1 DAY)'}],
    ['SNOWFLAKE', 'DATEADD(day, 1, d) /* a */ + 1 < 7 + DATEADD(day, 1, d) -- b', {sql: 'DATE_ADD(d, INTERVAL 1 DAY) /* a */ + 1 < 7 + DATE_ADD(d, INTERVAL 1 DAY) /* b */'}],
    ['POSTGRES', "(d + INTERVAL '1 day') - 7", {error: 'kcmd does not translate - of a date'}],
    ['SNOWFLAKE', 'DATEADD(hour, 1, d) - 7', {error: 'kcmd does not translate - of a date'}],
    ['DATABRICKS', '(d + INTERVAL 1 DAY) - 7', {sql: '(DATE_ADD(d, INTERVAL 1 DAY)) - 7'}],
    ['SQLSERVER', 'CAST(d AS DATE) + 7', {error: 'kcmd does not translate + of a date'}],
    ['SQLSERVER', 'GETDATE() - 1.5', {sql: "DATE_SUB(CURRENT_DATETIME('UTC'), INTERVAL 36 HOUR)"}],
    ['SQLSERVER', 'GETDATE() + 0.0001', {sql: "DATE_ADD(CURRENT_DATETIME('UTC'), INTERVAL 8640 MILLISECOND)"}],
    ['SNOWFLAKE', 'CURRENT_TIMESTAMP - 7', {error: 'kcmd does not translate - of a date'}],
    ['DATABRICKS', 'date_sub(t, 1)', {sql: 'DATE_SUB(CAST(CAST(t AS DATETIME) AS DATE), INTERVAL 1 DAY)'}],
    ['DATABRICKS', 'date_add(current_timestamp(), -1) - INTERVAL 1 MONTH', {sql: 'DATE_SUB(DATE_ADD(CAST(CAST(CURRENT_TIMESTAMP() AS DATETIME) AS DATE), INTERVAL -1 DAY), INTERVAL 1 MONTH)'}],
    ['POSTGRES', "INTERVAL '30 minutes' + (CURRENT_DATE - 1)", {sql: 'INTERVAL 30 MINUTE + (DATE_SUB(CURRENT_DATE, INTERVAL 1 DAY))'}],
    ['MYSQL', 'DATE_ADD(CURDATE(), INTERVAL 1 HOUR) - INTERVAL -2 MONTH', {sql: 'DATE_SUB((CURRENT_DATE + INTERVAL 1 HOUR), INTERVAL -2 MONTH)'}],
    ['POSTGRES', 'CURRENT_DATE - 7 - 1', {sql: 'DATE_SUB(DATE_SUB(CURRENT_DATE, INTERVAL 7 DAY), INTERVAL 1 DAY)'}],
    ['POSTGRES', "CURRENT_DATE + INTERVAL '1 day' + INTERVAL '2 hours'", {sql: 'CURRENT_DATE + INTERVAL 1 DAY + INTERVAL 2 HOUR'}],
    ['POSTGRES', "d::date + INTERVAL '1 hour' + INTERVAL '1 quarter'", {error: "kcmd does not translate INTERVAL '1 quarter'"}],
    // A sum of INTERVALs, alone or added to a value, and an INTERVAL times an
    // amount.
    ['POSTGRES', "INTERVAL '1 month' - INTERVAL '1 day'", {sql: 'INTERVAL 1 MONTH - INTERVAL 1 DAY'}],
    ['POSTGRES', "CURRENT_DATE + (INTERVAL '1 day' + INTERVAL '1 month')", {sql: 'CURRENT_DATE + (INTERVAL 1 DAY + INTERVAL 1 MONTH)'}],
    ['POSTGRES', "NOW() + (INTERVAL '1 day' + INTERVAL '1 month')", {sql: "TIMESTAMP(DATETIME(CURRENT_TIMESTAMP(), 'UTC') + (INTERVAL 1 DAY + INTERVAL 1 MONTH), 'UTC')"}],
    ['POSTGRES', "d::date + INTERVAL '1 day' * n", {sql: 'CAST(d AS DATE) + INTERVAL 1 DAY * n'}],
    ['DATABRICKS', 'current_date() - (INTERVAL 1 DAY + INTERVAL 2 HOURS)', {sql: 'TIMESTAMP(CURRENT_DATE) - (INTERVAL 1 DAY + INTERVAL 2 HOUR)'}],
    ['DATABRICKS', 'current_date() + (INTERVAL 1 MONTH + INTERVAL 1 YEAR)', {sql: 'DATE_ADD(CURRENT_DATE, INTERVAL 13 MONTH)'}],
    ['DATABRICKS', 'current_date() + 3 * INTERVAL 1 DAY', {sql: 'TIMESTAMP(CURRENT_DATE) + 3 * INTERVAL 1 DAY'}],
    ['DATABRICKS', 'date_add(current_date(), 3 * INTERVAL 1 DAY)', {error: 'kcmd does not translate date_add by an INTERVAL'}],
    // Databricks reads a date function's amount, and a whole number added to a
    // DATE, as an INT.
    ['DATABRICKS', 'timestampadd(MICROSECOND, 2147483648, current_date())', {error: 'kcmd does not translate timestampadd by a number outside the INT range'}],
    ['DATABRICKS', 'current_date() - 2147483648', {error: 'kcmd does not translate - by a number outside the INT range'}],
    ['DATABRICKS', 'dateadd(SECOND, n, now())', {error: "kcmd does not translate dateadd with part 'SECOND' by an expression"}],
    ['DATABRICKS', 'd + 3 * INTERVAL 1 DAY', {error: 'kcmd does not translate + INTERVAL 1 DAY times an amount on a value that may be a TIMESTAMP'}],
    ['DATABRICKS', 'current_date() + INTERVAL 1 MONTH * 1.5', {error: 'kcmd does not translate INTERVAL 1 MONTH times a decimal number'}],
    ['DATABRICKS', 'INTERVAL 1 DAY * 1.5D', {error: 'kcmd does not translate INTERVAL 1 DAY times a cast to DOUBLE'}],
    ['POSTGRES', "AVG(n) * INTERVAL '1 second'", {error: "kcmd does not translate INTERVAL '1 second' times AVG"}],
    ['MYSQL', 'd + INTERVAL n * 1.5 DAY', {error: 'kcmd does not translate INTERVAL of a decimal number'}],
    ['DATABRICKS', 'current_date() + (n * INTERVAL 1 MONTH - 3 * INTERVAL 1 YEAR)', {sql: 'DATE_ADD(CURRENT_DATE, INTERVAL (-36 + (n)) MONTH)'}],
    ['DATABRICKS', 'INTERVAL 1 MONTH + INTERVAL 1 DAY', {error: 'kcmd does not translate + of INTERVAL 1 MONTH and INTERVAL 1 DAY'}],
    // A single INTERVAL alone or compared.
    ['POSTGRES', "x > INTERVAL '1 day'", {sql: 'x > INTERVAL 1 DAY'}],
    ['DATABRICKS', 'INTERVAL 1 MONTH > INTERVAL 30 DAYS', {error: 'kcmd does not translate > on a year-month INTERVAL and a day-time INTERVAL'}],
    // IN and a CASE with an operand over an INTERVAL compare with `=`.
    ['POSTGRES', "x NOT IN (INTERVAL '1 day', NULL)", {sql: '(NOT (x = INTERVAL 1 DAY OR CAST(NULL AS BOOLEAN)))'}],
    ['DATABRICKS', 'CASE x WHEN INTERVAL 1 MONTH THEN 1 END', {sql: 'CASE WHEN x = INTERVAL 1 MONTH THEN 1 END'}],
    ['POSTGRES', "CURRENT_DATE > INTERVAL '1 day'", {error: 'kcmd does not translate > on an INTERVAL and a DATE'}],
    ['POSTGRES', "INTERVAL '1 day' || 'x'", {error: 'kcmd does not translate || of a value that is not text'}],
    ['DATABRICKS', 'AVG(COALESCE(i, 2 * INTERVAL 1 MONTH))', {error: 'kcmd does not translate AVG of an INTERVAL'}],
    ['DATABRICKS', '(INTERVAL 1 MONTH + INTERVAL 1 YEAR) / 2', {error: 'kcmd does not translate / of an INTERVAL'}],
    ['SNOWFLAKE', "DATEADD(hour, 1, CURRENT_DATE) + INTERVAL '1 day'", {sql: "DATE_ADD((CURRENT_DATE('America/Los_Angeles') + INTERVAL 1 HOUR), INTERVAL 1 DAY)"}],
    ['POSTGRES', "CURRENT_TIMESTAMP - INTERVAL '1 hour'", {sql: 'CURRENT_TIMESTAMP - INTERVAL 1 HOUR'}],
    ['POSTGRES', "NOW() - INTERVAL '1 month'", {sql: "TIMESTAMP(DATETIME(CURRENT_TIMESTAMP(), 'UTC') - INTERVAL 1 MONTH, 'UTC')"}],
    ['ANSI_SQL', 'CAST("d" AS DATE) < CURRENT_TIMESTAMP', {error: 'kcmd does not translate < on a DATE and a TIMESTAMP'}],
    ['SNOWFLAKE', 'DATEADD(hour, 2, CURRENT_TIMESTAMP)', {error: "kcmd does not translate DATEADD with part 'hour' on CURRENT_TIMESTAMP"}],
    ['SNOWFLAKE', "CURRENT_DATE + INTERVAL '1 month'", {error: "kcmd does not translate INTERVAL '1 month'"}],
    ['SNOWFLAKE', "d + INTERVAL '1' DAY", {error: 'kcmd does not translate INTERVAL 1 DAY'}],
    ['SNOWFLAKE', 'DATEADD(dayofyear, 1, d)', {error: "kcmd does not translate DATEADD with part 'dayofyear'"}],
    ['SQLSERVER', 'd + INTERVAL 1 DAY', {error: 'kcmd does not translate INTERVAL 1 DAY'}],
    ['SNOWFLAKE', 'DATEADD(day, 1.5, d)', {error: 'kcmd does not translate DATEADD of a fraction'}],
    ['SNOWFLAKE', 'DATEADD(day, n, d)', {sql: 'DATE_ADD(d, INTERVAL n DAY)'}],
    ['SQLSERVER', "DATEADD(day, '1', d)", {sql: 'DATE_ADD(d, INTERVAL 1 DAY)'}],
    ['MYSQL', 'DATE_ADD(d, INTERVAL DAY(d) DAY)', {sql: 'DATE_ADD(d, INTERVAL EXTRACT(DAY FROM d) DAY)'}],
    ['MYSQL', 'DATE_SUB(d, INTERVAL n + 1 WEEK)', {sql: 'DATE_SUB(d, INTERVAL (7 * (n + 1)) DAY)'}],
    ['POSTGRES', "d::timestamp - INTERVAL '30 days'", {sql: 'CAST(d AS DATETIME) - INTERVAL 30 DAY'}],
    ['POSTGRES', "CAST(d AS timestamptz) + INTERVAL '1 month'", {sql: "TIMESTAMP(DATETIME(CAST(d AS TIMESTAMP), 'UTC') + INTERVAL 1 MONTH, 'UTC')"}],
    ['SNOWFLAKE', 'DATEADD(day, 1, CAST(d AS TIMESTAMP))', {sql: 'DATE_ADD(CAST(d AS DATETIME), INTERVAL 1 DAY)'}],
    ['MYSQL', 'MAX(d) + INTERVAL 1 DAY', {sql: 'DATE_ADD(MAX(d), INTERVAL 1 DAY)'}],
    ['POSTGRES', "d + '90 minutes'::interval hour", {sql: 'd + INTERVAL 1 HOUR'}],
    ['POSTGRES', "CURRENT_DATE + '1 day 25 hours 61 minutes'::interval day to hour", {sql: 'CURRENT_DATE + (INTERVAL 1 DAY + INTERVAL 26 HOUR)'}],
    ['POSTGRES', "CURRENT_DATE + '2 years 14 months'::interval year", {sql: 'CURRENT_DATE + INTERVAL 3 YEAR'}],
    ['POSTGRES', "CURRENT_DATE + INTERVAL '1500 ms' SECOND", {sql: 'CURRENT_DATE + INTERVAL 1500 MILLISECOND'}],
    ['POSTGRES', "d::date + INTERVAL '1 month 2 days'", {sql: 'CAST(d AS DATE) + (INTERVAL 1 MONTH + INTERVAL 2 DAY)'}],
    ['MYSQL', 'd + INTERVAL 0x10 DAY', {error: 'kcmd does not translate INTERVAL of a hex string literal'}],
    ['MYSQL', "DATE_SUB(d, INTERVAL b'101' DAY)", {error: 'kcmd does not translate DATE_SUB with INTERVAL of a bit string literal'}],
    ['SQLSERVER', "DATEADD('day', 1, d)", {error: "kcmd does not translate DATEADD with part 'day'"}],
    ['POSTGRES', "DATE_TRUNC('constructor', d)", {error: "kcmd does not translate DATE_TRUNC with part 'constructor'"}],
    ['POSTGRES', "DATE_PART('constructor', d)", {error: "kcmd does not translate DATE_PART with part 'constructor'"}],
    ['POSTGRES', 'CAST(d AS constructor)', {error: 'kcmd does not translate CAST to CONSTRUCTOR'}],
    // A value import can see is a date or a time, or a sum with an INTERVAL,
    // beside a number.
    ['MYSQL', '(d + (INTERVAL 1 DAY)) - 1', {error: 'kcmd does not translate - of a date, which MySQL turns into its digits'}],
    ['MYSQL', 'ADDDATE(d, INTERVAL 1 DAY) - 1', {error: 'kcmd does not translate - of a date, which MySQL turns into its digits'}],
    ['MYSQL', 'LOCALTIMESTAMP + 1', {error: 'kcmd does not translate + of a date, which MySQL turns into its digits'}],
    ['POSTGRES', 'd::timestamp + 1', {error: 'kcmd does not translate + of a date'}],
    ['ANSI_SQL', 'CAST("d" AS DATE) + 7', {error: 'kcmd does not translate + of a date'}],
    ['MYSQL', "CONCAT(ADDDATE(d, INTERVAL 1 DAY), 'x')", {error: 'kcmd does not translate CONCAT of a value that is not text'}],
    ['SNOWFLAKE', "TIMEADD(day, 1, d) || 'x'", {error: 'kcmd does not translate || of a value that is not text'}],
    // A DATE or a DATETIME beside a TIMESTAMP, which PostgreSQL and Databricks
    // read at its midnight or wall-clock time in UTC.
    ['POSTGRES', "COALESCE(CURRENT_DATE + INTERVAL '1 month', NOW())", {sql: 'COALESCE(TIMESTAMP(CURRENT_DATE + INTERVAL 1 MONTH), CURRENT_TIMESTAMP())'}],
    ['DATABRICKS', 'IF(c, current_date() - 1, current_timestamp())', {sql: 'IF(c, TIMESTAMP(DATE_SUB(CURRENT_DATE, INTERVAL 1 DAY)), CURRENT_TIMESTAMP())'}],
    ['POSTGRES', 'CASE WHEN c THEN CURRENT_DATE - 1 ELSE NOW() END > CURRENT_DATE', {sql: 'CASE WHEN c THEN TIMESTAMP(DATE_SUB(CURRENT_DATE, INTERVAL 1 DAY)) ELSE CURRENT_TIMESTAMP() END > TIMESTAMP(CURRENT_DATE)'}],
    ['DATABRICKS', 'MAX(current_date() - 1) < now()', {sql: 'TIMESTAMP(MAX(DATE_SUB(CURRENT_DATE, INTERVAL 1 DAY))) < CURRENT_TIMESTAMP()'}],
    // PostgreSQL's and Databricks' difference of a date or a timestamp and a
    // timestamp is an INTERVAL of days and a time of day.
    ['POSTGRES', 'CURRENT_DATE - NOW()', {sql: 'JUSTIFY_HOURS(TIMESTAMP(CURRENT_DATE) - TIMESTAMP(CURRENT_TIMESTAMP()))'}],
    ['POSTGRES', '(t::timestamp - CURRENT_DATE) > 1', {error: 'kcmd does not translate > on an INTERVAL and a number'}],
    ['DATABRICKS', 'now() - current_date()', {sql: 'JUSTIFY_HOURS(TIMESTAMP(CURRENT_TIMESTAMP()) - TIMESTAMP(CURRENT_DATE))'}],
    ['POSTGRES', 'AVG(CURRENT_DATE - NOW())', {error: 'kcmd does not translate AVG of an INTERVAL'}],
    ['ANSI_SQL', '"t" < CURRENT_TIMESTAMP OR "d" = CURRENT_DATE', {sql: '`t` < CURRENT_TIMESTAMP OR `d` = CURRENT_DATE'}],
    ['SQLSERVER', 'DATEADD(month, 1, CURRENT_DATE)', {sql: "DATE_ADD(CAST(CURRENT_DATETIME('UTC') AS DATE), INTERVAL 1 MONTH)"}],
    // MySQL adds a sum that names its INTERVAL first to all that follows it.
    ['MYSQL', 'INTERVAL 1 MONTH + CURDATE() - INTERVAL 1 DAY', {sql: 'DATE_ADD(DATE_SUB(CURRENT_DATE, INTERVAL 1 DAY), INTERVAL 1 MONTH)'}],
    ['MYSQL', 'd = (INTERVAL 1 DAY) + CURDATE() IS NULL', {error: 'kcmd does not translate + of a comparison'}],
    ['MYSQL', 'x > INTERVAL 1 DAY + CURDATE() > z', {error: 'kcmd does not translate + of a comparison'}],
    ['POSTGRES', "INTERVAL '1 month' + CURRENT_DATE > d", {sql: 'INTERVAL 1 MONTH + CURRENT_DATE > d'}],
    ['DATABRICKS', 'INTERVAL 1 DAY + d', {sql: 'DATE_ADD(d, INTERVAL 1 DAY)'}],
    // A date part written as a quoted name names a column and stays untranslated.
    ['SQLSERVER', 'DATEADD([day], 1, d)', {error: 'kcmd does not translate DATEADD with a quoted part'}],
    ['SNOWFLAKE', 'DATEADD("day", 1, d)', {error: 'kcmd does not translate DATEADD with a quoted part'}],
    ['SNOWFLAKE', 'DATEADD(("day"), 1, d)', {error: 'kcmd does not translate DATEADD with a quoted part'}],
    ['DATABRICKS', 'timestampdiff(hour, current_date(), now())', {sql: 'TIMESTAMP_DIFF(TIMESTAMP(CURRENT_TIMESTAMP()), TIMESTAMP(CURRENT_DATE), HOUR)'}],
    ['DATABRICKS', 'timestampdiff(WEEK, a, b)', {sql: 'DIV(TIMESTAMP_DIFF(TIMESTAMP(b), TIMESTAMP(a), DAY), 7)'}],
    ['DATABRICKS', 'timestampdiff(MONTH, a, b)', {sql: monthsAB}],
    ['DATABRICKS', 'date_diff(QUARTER, a, b)', {sql: `DIV(${monthsAB}, 3)`}],
    ['DATABRICKS', 'timestampdiff(YEAR, a, b)', {sql: `DIV(${monthsAB}, 12)`}],
    ['DATABRICKS', 'datediff(DAY, a, b)', {sql: 'TIMESTAMP_DIFF(TIMESTAMP(b), TIMESTAMP(a), DAY)'}],
    // Two-argument datediff counts the days between the dates of its values.
    ['DATABRICKS', 'datediff(now(), current_date() - 3)', {sql: 'DATE_DIFF(CAST(CAST(CURRENT_TIMESTAMP() AS DATETIME) AS DATE), DATE_SUB(CURRENT_DATE, INTERVAL 3 DAY), DAY)'}],
    ['DATABRICKS', "date_diff(a, '2024-02-01 10:00:00')", {sql: "DATE_DIFF(CAST(CAST(a AS DATETIME) AS DATE), CAST(CAST('2024-02-01 10:00:00' AS DATETIME) AS DATE), DAY)"}],
    ['DATABRICKS', "datediff(NULL, '2024-02-30')", {error: 'kcmd does not translate datediff of a string'}],
    ['DATABRICKS', 'dateadd(`order date`, 7)', {sql: 'DATE_ADD(CAST(CAST(`order date` AS DATETIME) AS DATE), INTERVAL 7 DAY)'}],
    ['POSTGRES', 'DATE_TRUNC("month", d)', {error: 'kcmd does not translate DATE_TRUNC with a quoted part'}],
    ['POSTGRES', 'DATE_PART("day", d)', {error: 'kcmd does not translate DATE_PART with a quoted part'}],
    ['SQLSERVER', 'DATEPART([day], d)', {error: 'kcmd does not translate DATEPART with a quoted part'}],
    ['SQLSERVER', 'DATEDIFF([day], a, b)', {error: 'kcmd does not translate DATEDIFF with a quoted part'}],
    ['MYSQL', 'DATEDIFF(`a`, `b`)', {error: 'kcmd does not translate DATEDIFF'}],
    ['SPANNER', 'DATE_TRUNC(`d`, MONTH)', {sql: 'DATE_TRUNC(`d`, MONTH)'}],
    // NOW, CURDATE and GETDATE without parentheses, quoted or not, name a column.
    ['DATABRICKS', '`curdate` - 7', {sql: '`curdate` - 7'}],
    ['POSTGRES', 'NOW - 7', {sql: '`NOW` - 7'}],
    ['POSTGRES', "DATE_TRUNC('month', NOW)", {sql: 'DATE_TRUNC(`NOW`, MONTH)'}],
    ['SQLSERVER', 'DATEADD(day, 1, GETDATE)', {sql: 'DATE_ADD(`GETDATE`, INTERVAL 1 DAY)'}],
    ['SPANNER', 'd < NOW', {sql: 'd < `NOW`'}],
    // NULLIF of two date and time types, and in MySQL of a date, which it gives
    // as text, and of a column beside a date, which has no exact form.
    ['POSTGRES', 'NULLIF(CURRENT_DATE, NOW())', {sql: 'IF(TIMESTAMP(CURRENT_DATE) = CURRENT_TIMESTAMP(), NULL, CURRENT_DATE)'}],
    ['MYSQL', 'NULLIF(CURDATE(), NOW())', {error: 'kcmd does not translate NULLIF of a DATE first, which MySQL gives as text'}],
    ['POSTGRES', 'NULLIF(CURRENT_DATE, COALESCE(CURRENT_DATE, d::timestamp))', {sql: 'IF(CURRENT_DATE = COALESCE(CURRENT_DATE, CAST(d AS DATETIME)), NULL, CURRENT_DATE)'}],
    ['MYSQL', 'NULLIF(d, CURDATE())', {error: 'kcmd does not translate NULLIF on a DATE and a value that may be another type'}],
    ['POSTGRES', 'NULLIF(CURRENT_DATE, d)', {sql: 'IF(CURRENT_DATE = d, NULL, CURRENT_DATE)'}],
    // A date beside a number, which MySQL reads as the number of its digits, or
    // as its text among results, and PostgreSQL's DATE_TRUNC of a DATE.
    ['MYSQL', 'CURDATE() = 20240101', {error: 'kcmd does not translate = on a DATE and a number, which MySQL compares by the digits of the date'}],
    ['MYSQL', 'COALESCE(CURDATE(), 20240101)', {error: 'kcmd does not translate COALESCE on a DATE and a number, which MySQL gives as text'}],
    ['POSTGRES', 'CURRENT_DATE = 20240101', {error: 'kcmd does not translate = on a DATE and a number'}],
    ['POSTGRES', "DATE_TRUNC('month', CURRENT_DATE)", {sql: 'TIMESTAMP(DATE_TRUNC(CURRENT_DATE, MONTH))'}],
    ['POSTGRES', "DATE_TRUNC('day', CURRENT_DATE)", {sql: 'TIMESTAMP(CURRENT_DATE)'}],
    // A SPANNER INTERVAL of weeks, of an expression, or in EXTRACT or a
    // comparison.
    ['SPANNER', 'COALESCE(i, INTERVAL 1 WEEK)', {sql: "COALESCE(i, INTERVAL '1' WEEK)"}],
    ['SPANNER', 't + INTERVAL (1+1) DAY', {sql: 't + INTERVAL (1 + 1) DAY'}],
    ['SPANNER', 'EXTRACT(DAY FROM INTERVAL 1 YEAR)', {sql: "EXTRACT(DAY FROM INTERVAL '1' YEAR)"}],
    ['SPANNER', 't - s > INTERVAL 1 MONTH OR t - s BETWEEN INTERVAL 1 QUARTER AND INTERVAL 1 YEAR', {sql: "t - s > INTERVAL '1' MONTH OR t - s BETWEEN INTERVAL '1' QUARTER AND INTERVAL '1' YEAR"}],
    ['SPANNER', 'x IN (INTERVAL 1 MONTH, NULL)', {sql: "(x = INTERVAL '1' MONTH OR CAST(NULL AS BOOLEAN))"}],
    ['SPANNER', "CASE a - b WHEN 1 THEN 'x' WHEN NULL THEN 'y' END", {sql: "CASE a - b WHEN 1 THEN 'x' WHEN NULL THEN 'y' END"}],
    // A SPANNER INTERVAL whose amount is neither a whole number nor an
    // expression, or one outside DATE_ADD, EXTRACT, a comparison and the like
    // with a unit other than weeks, days, hours or minutes.
    ['SPANNER', "d + INTERVAL '1 day'", {error: "kcmd does not translate INTERVAL '1 day'"}],
    ['SPANNER', 'd + (INTERVAL 1 MONTH)', {error: 'kcmd does not translate INTERVAL 1 MONTH'}],
    ['SPANNER', 'd + COALESCE(INTERVAL 1 MONTH, INTERVAL 2 DAY)', {error: 'kcmd does not translate INTERVAL 1 MONTH'}],
    ['SPANNER', 'd + (-INTERVAL 1 MONTH)', {error: 'kcmd does not translate INTERVAL 1 MONTH'}],
    ['SPANNER', 'd + INTERVAL 1 MONTH * 2', {error: 'kcmd does not translate INTERVAL 1 MONTH'}],
    ['SPANNER', "EXTRACT(HOUR FROM t - INTERVAL 1 MONTH AT TIME ZONE 'UTC')", {error: 'kcmd does not translate INTERVAL 1 MONTH'}],
    ['SPANNER', 'DATE_ADD(d, INTERVAL 1 MONTH)', {sql: "DATE_ADD(d, INTERVAL '1' MONTH)"}],
    ['SPANNER', 'd + INTERVAL TRUE DAY', {error: 'kcmd does not translate INTERVAL ? DAY'}],
    ['SPANNER', 'DATE_ADD(d, INTERVAL 1.5 DAY)', {error: 'kcmd does not translate INTERVAL 1.5 DAY'}],
    // One row per check that no other row exercises.
    ['POSTGRES', "DATE_TRUNC('month', CURRENT_DATE) = CURRENT_DATE", {sql: 'TIMESTAMP(DATE_TRUNC(CURRENT_DATE, MONTH)) = TIMESTAMP(CURRENT_DATE)'}],
    ['POSTGRES', "CURRENT_DATE - DATE '2024-01-01'", {error: 'kcmd does not translate - of a date'}],
    ['SQLSERVER', 'NULLIF(CAST(d AS DATE), GETDATE())', {sql: "IF(CAST(d AS DATE) = CURRENT_DATETIME('UTC'), NULL, CAST(d AS DATE))"}],
    ['SNOWFLAKE', 'NULLIF(CURRENT_DATE, CURRENT_TIMESTAMP)', {sql: "IF(CURRENT_DATE('America/Los_Angeles') = CURRENT_DATETIME('America/Los_Angeles'), NULL, CURRENT_DATE('America/Los_Angeles'))"}],
    ['DATABRICKS', 'NULLIF(current_date(), now())', {sql: 'IF(TIMESTAMP(CURRENT_DATE) = CURRENT_TIMESTAMP(), NULL, CURRENT_DATE)'}],
    ['POSTGRES', "EXTRACT(SECOND FROM INTERVAL '90 seconds 5 microseconds')", {sql: '(CAST(EXTRACT(SECOND FROM (INTERVAL 90 SECOND + INTERVAL 5 MICROSECOND)) * 1000000 + EXTRACT(MICROSECOND FROM (INTERVAL 90 SECOND + INTERVAL 5 MICROSECOND)) AS NUMERIC) / 1000000)'}],
    ['POSTGRES', "EXTRACT(MICROSECOND FROM INTERVAL '-1 seconds -5 microseconds')", {sql: 'CAST(EXTRACT(SECOND FROM (INTERVAL -1 SECOND + INTERVAL -5 MICROSECOND)) * 1000000 + EXTRACT(MICROSECOND FROM (INTERVAL -1 SECOND + INTERVAL -5 MICROSECOND)) AS NUMERIC)'}],
    ['DATABRICKS', 'timestampadd(SECOND, -2147483648, current_date())', {sql: 'TIMESTAMP(CURRENT_DATE) + INTERVAL -2147483648 SECOND'}],
    ['DATABRICKS', 'dateadd(MINUTE, n, now())', {error: "kcmd does not translate dateadd with part 'MINUTE' by an expression"}],
    ['DATABRICKS', 'COALESCE(d, current_date()) + 4294967301', {error: 'kcmd does not translate + by a number outside the INT range'}],
    ['DATABRICKS', "datediff('2024-01-31T10:00:00', b)", {sql: "DATE_DIFF(CAST(CAST('2024-01-31T10:00:00' AS DATETIME) AS DATE), CAST(CAST(b AS DATETIME) AS DATE), DAY)"}],
    ['DATABRICKS', "datediff('2024-01-31 24:00:00', b)", {error: 'kcmd does not translate datediff of a string'}],
    ['MYSQL', 'INTERVAL 1 DAY + d BETWEEN a AND b', {error: 'kcmd does not translate + of a comparison'}],
    ['MYSQL', "d + INTERVAL '-1:30' HOUR_MINUTE", {sql: 'd + (INTERVAL -1 HOUR + INTERVAL -30 MINUTE)'}],
    ['MYSQL', 'd + INTERVAL -1.5 HOUR_MINUTE', {sql: 'd + (INTERVAL -1 HOUR + INTERVAL -5 MINUTE)'}],
    ['POSTGRES', "CURRENT_DATE + CAST('1 month 40 days' AS INTERVAL MONTH)", {sql: 'CURRENT_DATE + INTERVAL 1 MONTH'}],
    ['POSTGRES', "CURRENT_DATE + INTERVAL '30 minutes' HOUR", {sql: 'CURRENT_DATE + INTERVAL 0 HOUR'}],
    ['SNOWFLAKE', "d + INTERVAL '1 day 2 hours'", {error: "kcmd does not translate INTERVAL '1 day 2 hours'"}],
    ['SQLSERVER', 'GETDATE() + 0.0000001', {error: 'kcmd does not translate + of a date'}],
    ['POSTGRES', "(d + 1) + (INTERVAL '1 day' + INTERVAL '1 hour')", {sql: '(d + 1) + (INTERVAL 1 DAY + INTERVAL 1 HOUR)'}],
    ['POSTGRES', 'COALESCE(CURRENT_DATE, NOW()) + 1', {error: 'kcmd does not translate + of a date'}],
    ['DATABRICKS', 'year(d) < 2024 AND month(d) > 1 -- c', {sql: 'EXTRACT(YEAR FROM d) < 2024 AND EXTRACT(MONTH FROM d) > 1 /* c */'}],
    ['SNOWFLAKE', 'DATEADD(day, 1, CAST(d AS TIMESTAMP_NTZ))', {sql: 'DATE_ADD(CAST(d AS DATETIME), INTERVAL 1 DAY)'}],
    ['POSTGRES', "x IN (INTERVAL '1 day' * 2)", {error: 'kcmd does not translate IN over an INTERVAL other than a literal, a sum of literals or a column'}],
    // MySQL values by kind: a date beside a number or text, NULLIF and
    // negation stay untranslated, and a value of no visible kind does not count.
    ['MYSQL', 'CURDATE() = YEAR(d)', {error: 'kcmd does not translate = on a DATE and a number, which MySQL compares by the digits of the date'}],
    ['MYSQL', "COALESCE(CURDATE(), '2024-01-01')", {error: 'kcmd does not translate COALESCE on a DATE and a string, which MySQL gives as text'}],
    ['MYSQL', 'NULLIF(DATE_ADD(d, INTERVAL 1 DAY), e)', {error: 'kcmd does not translate NULLIF of a date first, which MySQL gives as text'}],
    ['MYSQL', 'NULLIF(e, DATE_ADD(d, INTERVAL 1 DAY))', {error: 'kcmd does not translate NULLIF on a date and a value that may be another type'}],
    ['MYSQL', '-DATE_ADD(d, INTERVAL 1 DAY)', {error: 'kcmd does not translate - on a date, which MySQL turns into its digits'}],
    ['MYSQL', 'IF(flag, CURDATE(), d + 1)', {sql: 'IF(flag, CURRENT_DATE, d + 1)'}],
    // A string MySQL and BigQuery read as the same date or DATETIME compares
    // as written. Any other string stays untranslated.
    ['MYSQL', "CURDATE() BETWEEN '2024-01-01' AND '2024-12-31'", {sql: "CURRENT_DATE BETWEEN '2024-01-01' AND '2024-12-31'"}],
    ['MYSQL', "NOW() < '2024-01-05 10:00:00.5'", {sql: "DATETIME_TRUNC(CURRENT_DATETIME('UTC'), SECOND) < '2024-01-05 10:00:00.5'"}],
    ['MYSQL', "CURDATE() < '2024-01-05 10:00:00'", {error: 'kcmd does not translate < on a DATE and a string, which MySQL compares by reading the string as a date by its own rules'}],
    ['MYSQL', "DATE_ADD(d, INTERVAL 1 DAY) IN ('2024-01-01')", {error: 'kcmd does not translate IN on a date and a string, which MySQL compares by reading the string as a date by its own rules'}],
    ['MYSQL', "CURDATE() >= '2024-02-30'", {error: 'kcmd does not translate >= on a DATE and a string, which MySQL compares by reading the string as a date by its own rules'}],
    ['MYSQL', "NOW() BETWEEN CURDATE() AND '2024-01-05 10:00:00'", {error: 'kcmd does not translate BETWEEN on a DATETIME and a string, which MySQL compares by reading the string as a date by its own rules'}],
    ['MYSQL', "'2024-01-05' BETWEEN CURDATE() AND NOW()", {error: 'kcmd does not translate BETWEEN on a DATE and a string, which MySQL compares by reading the string as a date by its own rules'}],
    ['MYSQL', 'NULLIF(1, DATE_ADD(d, INTERVAL 1 DAY))', {error: 'kcmd does not translate NULLIF on a date and a number, which MySQL compares by the digits of the date'}],
    ['MYSQL', "NULLIF('2024-01-01', CURDATE())", {error: 'kcmd does not translate NULLIF on a DATE and a string, which MySQL gives as text'}],
    ['MYSQL', '--CURDATE()', {error: 'kcmd does not translate - on a DATE, which MySQL turns into its digits'}],
    ['MYSQL', '-NULL', {error: 'kcmd does not translate - on NULL'}],
    ['POSTGRES', 'NULLIF(CURRENT_DATE, NULL)', {sql: '(CURRENT_DATE)'}],
    ['POSTGRES', 'NULLIF(NULL, CURRENT_DATE)', {error: 'kcmd does not translate NULLIF of NULL'}],
    // An INTERVAL times an amount, wherever the INTERVAL comes from, and a date
    // that AVG or / reads.
    ['POSTGRES', "(-INTERVAL '1 day') * 1.5", {error: 'kcmd does not translate an INTERVAL times a decimal number'}],
    ['POSTGRES', "INTERVAL '1 day' * 1e2", {error: "kcmd does not translate INTERVAL '1 day' times the number 1e2"}],
    ['POSTGRES', '(CURRENT_DATE - NOW()) * 2', {error: 'kcmd does not translate * of an INTERVAL'}],
    ['POSTGRES', "AVG(CURRENT_DATE + INTERVAL '1 day')", {error: 'kcmd does not translate AVG of a date'}],
    ['POSTGRES', "CASE x WHEN INTERVAL '1 day' THEN CURRENT_DATE ELSE NOW() END", {sql: 'CASE WHEN x = INTERVAL 1 DAY THEN TIMESTAMP(CURRENT_DATE) ELSE CURRENT_TIMESTAMP() END'}],
    ['POSTGRES', '(CURRENT_DATE - NOW()) IN (x)', {error: 'kcmd does not translate IN over an INTERVAL other than a literal, a sum of literals or a column'}],
    ['SPANNER', 'NULL IN (INTERVAL 1 MONTH)', {sql: '(CAST(NULL AS BOOLEAN))'}],
    // An INTERVAL that a negation, a sum or COALESCE gives keeps its type in a
    // comparison, in EXTRACT and in NULLIF. BigQuery's NULLIF takes no INTERVAL.
    ['DATABRICKS', '(-INTERVAL 1 MONTH) < INTERVAL 1 DAY', {error: 'kcmd does not translate < on a year-month INTERVAL and a day-time INTERVAL'}],
    ['DATABRICKS', 'COALESCE(i, INTERVAL 1 MONTH) < INTERVAL 1 DAY', {error: 'kcmd does not translate < on a year-month INTERVAL and a day-time INTERVAL'}],
    ['POSTGRES', "CURRENT_DATE > -INTERVAL '1 day'", {error: 'kcmd does not translate > on an INTERVAL and a DATE'}],
    ['POSTGRES', "CURRENT_DATE > COALESCE(i, INTERVAL '1 day')", {error: 'kcmd does not translate > on an INTERVAL and a DATE'}],
    ['DATABRICKS', "CURRENT_DATE > -INTERVAL '1 day'", {error: 'kcmd does not translate > on a day-time INTERVAL and a DATE'}],
    ['DATABRICKS', "CURRENT_DATE > COALESCE(i, INTERVAL '1 day')", {error: 'kcmd does not translate > on a day-time INTERVAL and a DATE'}],
    ['POSTGRES', "EXTRACT(HOUR FROM -INTERVAL '25 hours')", {sql: 'CAST(EXTRACT(HOUR FROM -INTERVAL 25 HOUR) AS NUMERIC)'}],
    ['ANSI_SQL', 'NULLIF(CAST("d" AS DATE), NULL)', {error: 'kcmd does not translate NULLIF of a DATE'}],
    ['ANSI_SQL', 'NULLIF(CAST("d" AS DATE), CURRENT_DATE)', {error: 'kcmd does not translate NULLIF of a DATE'}],
    ['DATABRICKS', 'NULLIF(INTERVAL 1 MONTH, INTERVAL 30 DAYS)', {error: 'kcmd does not translate NULLIF on a year-month INTERVAL and a day-time INTERVAL'}],
    ['POSTGRES', "NULLIF(1, INTERVAL '1 day')", {error: 'kcmd does not translate NULLIF on an INTERVAL and a number'}],
    ['POSTGRES', "NULLIF(INTERVAL '1 day', i)", {sql: 'IF(INTERVAL 1 DAY = i, NULL, INTERVAL 1 DAY)'}],
    ['SPANNER', 'NULLIF(INTERVAL 1 DAY, x)', {sql: "IF(INTERVAL '1' DAY = x, NULL, INTERVAL '1' DAY)"}],
    ['DATABRICKS', 'NULLIF(INTERVAL 1 DAY, NULL)', {sql: '(INTERVAL 1 DAY)'}],
    ['POSTGRES', "COALESCE(i, INTERVAL '1 day') + SUM(x)", {error: 'kcmd does not translate + of an INTERVAL'}],
    ['SPANNER', 'EXTRACT(HOUR FROM INTERVAL 1 DAY + INTERVAL 2 HOUR)', {sql: "EXTRACT(HOUR FROM INTERVAL '1' DAY + INTERVAL '2' HOUR)"}],
    ['SPANNER', 'EXTRACT(HOUR FROM -INTERVAL 1 HOUR)', {sql: "EXTRACT(HOUR FROM -INTERVAL '1' HOUR)"}],
    ['SPANNER', 'EXTRACT(DAY FROM INTERVAL 1 DAY + INTERVAL 2 HOUR)', {sql: "EXTRACT(DAY FROM INTERVAL '1' DAY + INTERVAL '2' HOUR)"}],
    ['SPANNER', 'x IN (INTERVAL 1 YEAR + INTERVAL 2 MONTH)', {sql: "(x = INTERVAL '1' YEAR + INTERVAL '2' MONTH)"}],
    ['SPANNER', 'x = INTERVAL 1 YEAR + INTERVAL 2 MONTH', {sql: "x = INTERVAL '1' YEAR + INTERVAL '2' MONTH"}],
    ['SPANNER', 'EXTRACT(MONTH FROM INTERVAL 1 YEAR + INTERVAL 2 MONTH)', {sql: "EXTRACT(MONTH FROM INTERVAL '1' YEAR + INTERVAL '2' MONTH)"}],
    ['SPANNER', 'CURRENT_TIMESTAMP() = INTERVAL 1 YEAR + INTERVAL 1 MONTH', {error: 'kcmd does not translate = on an INTERVAL and a TIMESTAMP'}],
    ['SPANNER', 'CURRENT_DATE() > CURRENT_DATE() - d', {error: 'kcmd does not translate > on an INTERVAL and a DATE'}],
    ['SPANNER', 'x IN (CURRENT_TIMESTAMP() - INTERVAL 1 DAY)', {sql: "x IN (CURRENT_TIMESTAMP() - INTERVAL '1' DAY)"}],
    // NULLIF with an INTERVAL second is an INTERVAL too.
    ['POSTGRES', "AVG(NULLIF(y, INTERVAL '0 seconds'))", {error: 'kcmd does not translate AVG of an INTERVAL'}],
    ['DATABRICKS', 'AVG(NULLIF(y, INTERVAL 0 MONTH))', {error: 'kcmd does not translate AVG of an INTERVAL'}],
    ['POSTGRES', "NULLIF(NULLIF(y, INTERVAL '1 day'), z)", {sql: 'IF(IF(y = INTERVAL 1 DAY, NULL, y) = z, NULL, IF(y = INTERVAL 1 DAY, NULL, y))'}],
    ['DATABRICKS', 'NULLIF(NULLIF(y, INTERVAL 1 DAY), z)', {sql: 'IF(IF(y = INTERVAL 1 DAY, NULL, y) = z, NULL, IF(y = INTERVAL 1 DAY, NULL, y))'}],
    ['SPANNER', 'NULLIF(NULLIF(y, INTERVAL 1 DAY), z)', {sql: "IF(IF(y = INTERVAL '1' DAY, NULL, y) = z, NULL, IF(y = INTERVAL '1' DAY, NULL, y))"}],
    ['POSTGRES', "x IN (NULLIF(y, INTERVAL '1 day'))", {error: 'kcmd does not translate IN over an INTERVAL other than a literal, a sum of literals or a column'}],
    ['DATABRICKS', 'x IN (NULLIF(y, INTERVAL 1 DAY))', {error: 'kcmd does not translate IN over an INTERVAL other than a literal, a sum of literals or a column'}],
    ['SPANNER', 'x IN (NULLIF(y, INTERVAL 1 DAY))', {error: 'kcmd does not translate IN over an INTERVAL other than a literal, a sum of literals or a column'}],
    ['DATABRICKS', 'NULLIF(y, INTERVAL 1 MONTH) < INTERVAL 1 DAY', {error: 'kcmd does not translate < on a year-month INTERVAL and a day-time INTERVAL'}],
    ['POSTGRES', "CURRENT_DATE > NULLIF(y, INTERVAL '1 day')", {error: 'kcmd does not translate > on an INTERVAL and a DATE'}],
    ['SPANNER', 'EXTRACT(HOUR FROM NULLIF(d1 - d2, INTERVAL 0 HOUR))', {sql: "EXTRACT(HOUR FROM IF(d1 - d2 = INTERVAL '0' HOUR, NULL, d1 - d2))"}],
  ] as const)('translates %s %s, or leaves it untranslated', async (dialect, expression, want) => {
    expect(await polyglotTranspiler([{id: '0', dialect, expression}], 'BIGQUERY'))
        .toEqual([{id: '0', ...want}]);
  });

  // Every spelling of the same sum gets the same answer: the same BigQuery
  // SQL, or none.
  const spelled = (dialect: string, words: Record<string, string[]>, sum: (word: string) => string,
                   want: (unit: string) => string) =>
      Object.entries(words).map(([unit, list]) => [dialect, want(unit), list.map(sum)] as [string, string, string[]]);
  const sfDate = "CURRENT_DATE('America/Los_Angeles')";
  test.each([
    ['MYSQL', "DATE_SUB(DATETIME_TRUNC(CURRENT_DATETIME('UTC'), SECOND), INTERVAL 7 DAY)",
     ['NOW() - INTERVAL 7 DAY', 'DATE_SUB(NOW(), INTERVAL 7 DAY)', 'CURRENT_TIMESTAMP - INTERVAL 7 DAY', 'DATE_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY)',
      'SUBDATE(LOCALTIMESTAMP, INTERVAL 7 DAY)', 'LOCALTIME() - INTERVAL 7 DAY', 'SUBDATE(NOW(), 7)']],
    ['MYSQL', 'DATE_ADD(CURRENT_DATE, INTERVAL 1 WEEK)', ['CURDATE() + INTERVAL 1 WEEK', 'DATE_ADD(CURDATE(), INTERVAL 1 WEEK)', 'CURRENT_DATE + INTERVAL 1 WEEK', 'ADDDATE(CURDATE(), INTERVAL 1 WEEK)']],
    ['MYSQL', 'DATE_ADD(d, INTERVAL 7 DAY)', ['d + INTERVAL 7 DAY', 'DATE_ADD(d, INTERVAL 7 DAY)', 'ADDDATE(d, INTERVAL 7 DAY)', 'ADDDATE(d, 7)']],
    ['MYSQL', 'd + INTERVAL 2 HOUR', ['d + INTERVAL 2 HOUR', 'DATE_ADD(d, INTERVAL 2 HOUR)']],
    ['MYSQL', 'DATE_ADD(DATE_ADD(d, INTERVAL 1 DAY), INTERVAL 1 DAY)',
     ['DATE_ADD(d, INTERVAL 1 DAY) + INTERVAL 1 DAY', 'DATE_ADD(DATE_ADD(d, INTERVAL 1 DAY), INTERVAL 1 DAY)', '(d + INTERVAL 1 DAY) + INTERVAL 1 DAY', 'ADDDATE(d + INTERVAL 1 DAY, 1)']],
    ['MYSQL', 'DATE_ADD(d, INTERVAL 1 MONTH)', ['d + INTERVAL 1 MONTH', 'DATE_ADD(d, INTERVAL 1 MONTH)', 'INTERVAL 1 MONTH + d']],
    ['POSTGRES', 'CURRENT_TIMESTAMP() - INTERVAL 30 DAY', ["NOW() - INTERVAL '30 days'", "NOW() - INTERVAL '30' DAY", "NOW() - '30 d'::interval", "NOW() - CAST('30 days' AS INTERVAL)"]],
    ['SNOWFLAKE', "DATE_ADD(CURRENT_DATETIME('America/Los_Angeles'), INTERVAL 7 DAY)", ["CURRENT_TIMESTAMP + INTERVAL '7 days'", 'DATEADD(day, 7, CURRENT_TIMESTAMP())', "INTERVAL '7 d' + CURRENT_TIMESTAMP"]],
    ['SNOWFLAKE', `DATE_ADD(${sfDate}, INTERVAL 1 DAY)`, ["CURRENT_DATE + INTERVAL '1 day'", 'DATEADD(day, 1, CURRENT_DATE)', 'CURRENT_DATE() + 1', '1 + CURRENT_DATE']],
    ['SNOWFLAKE', 'd + INTERVAL 2 HOUR', ["d + INTERVAL '2 hours'", 'DATEADD(hour, 2, d)', 'TIMEADD(hour, 2, d)', 'TIMESTAMPADD(hour, 2, d)']],
    ['SNOWFLAKE', 'DATE_ADD(DATE_ADD(d, INTERVAL 1 DAY), INTERVAL 1 DAY)',
     ['DATEADD(day, 1, DATEADD(day, 1, d))', "DATEADD(day, 1, d) + INTERVAL '1 day'", "(d + INTERVAL '1 day') + INTERVAL '1 day'"]],
    ['DATABRICKS', 'DATE_SUB(CURRENT_DATE, INTERVAL 7 DAY)',
     ['date_sub(current_date(), 7)', 'current_date() - 7', 'current_date() - INTERVAL 7 DAY', "current_date() - INTERVAL '7' DAYS", "current_date() - INTERVAL '7 days'", 'curdate() - 7']],
    ['DATABRICKS', 'DATE_ADD(CAST(CAST(d AS DATETIME) AS DATE), INTERVAL 7 DAY)', ['date_add(d, 7)', 'dateadd(d, 7)']],
    ['DATABRICKS', 'TIMESTAMP(CURRENT_DATE) + INTERVAL 1 DAY',
     ['dateadd(DAY, 1, current_date())', 'date_add(day, 1, current_date())', 'dateadd(DAYOFYEAR, 1, current_date())',
      'timestampadd(DAY, 1, current_date())']],
    ['DATABRICKS', "TIMESTAMP(DATETIME(CURRENT_TIMESTAMP(), 'UTC') + INTERVAL 1 QUARTER, 'UTC')",
     ['dateadd(QUARTER, 1, now())', 'timestampadd(QUARTER, 1, now())']],
    ['DATABRICKS', 'untranslated',
     ['dateadd(DAYS, 1, current_date())', "dateadd('DAY', 1, current_date())", 'dateadd(`DAY`, 1, current_date())',
      'current_timestamp() + INTERVAL 1 QUARTER']],
    ['DATABRICKS', 'DATE_ADD(DATE_ADD(CAST(CAST(d AS DATETIME) AS DATE), INTERVAL 1 DAY), INTERVAL 1 DAY)',
     ['date_add(date_add(d, 1), 1)', 'date_add(d, 1) + INTERVAL 1 DAY', 'date_add(d, 1) + 1']],
    ['SQLSERVER', "DATE_ADD(CURRENT_DATETIME('UTC'), INTERVAL -7 DAY)",
     ['DATEADD(day, -7, GETDATE())', 'DATEADD(dd, -7, CURRENT_TIMESTAMP)', 'GETDATE() + -7', '-7 + CURRENT_TIMESTAMP']],
    ['SQLSERVER', 'DATE_ADD(DATE_ADD(d, INTERVAL 1 DAY), INTERVAL 1 DAY)', ['DATEADD(day, 1, DATEADD(day, 1, d))', 'DATEADD(dd, 1, DATEADD(d, 1, d))']],
    // The words each dialect documents for a unit.
    ['POSTGRES', 'CAST(d AS DATE) - INTERVAL 10 YEAR', ['decade', 'decades', 'dec', 'decs'].map(w => `d::date - INTERVAL '1 ${w}'`)],
    ['POSTGRES', 'CAST(d AS DATE) - INTERVAL 100 YEAR', ['century', 'centuries', 'c', 'cent'].map(w => `d::date - INTERVAL '1 ${w}'`)],
    ['POSTGRES', 'CAST(d AS DATE) - INTERVAL 1000 YEAR', ['millennium', 'millennia', 'mil', 'mils'].map(w => `d::date - INTERVAL '1 ${w}'`)],
    ...spelled('POSTGRES', {
      MICROSECOND: ['microsecond', 'microseconds', 'microsecon', 'us', 'usec', 'usecs', 'useconds'],
      MILLISECOND: ['millisecond', 'milliseconds', 'millisecon', 'ms', 'msec', 'msecs', 'mseconds'],
      SECOND: ['second', 'seconds', 'sec', 'secs', 's'], MINUTE: ['minute', 'minutes', 'min', 'mins', 'm'],
      HOUR: ['hour', 'hours', 'h', 'hr', 'hrs'], DAY: ['day', 'days', 'd'], WEEK: ['week', 'weeks', 'w'],
      MONTH: ['month', 'months', 'mon', 'mons'], YEAR: ['year', 'years', 'y', 'yr', 'yrs'],
    }, w => `d::date - INTERVAL '1 ${w}'`, u => `CAST(d AS DATE) - INTERVAL 1 ${u}`),
    ...spelled('SNOWFLAKE', {
      MICROSECOND: ['microsecond', 'us', 'usec', 'microseconds'], MILLISECOND: ['millisecond', 'ms', 'msec', 'milliseconds'],
      SECOND: ['second', 's', 'sec', 'seconds', 'secs'], MINUTE: ['minute', 'm', 'mi', 'min', 'minutes', 'mins'],
      HOUR: ['hour', 'h', 'hh', 'hr', 'hours', 'hrs'], DAY: ['day', 'd', 'dd', 'days', 'dayofmonth', "'day'"],
      WEEK: ['week', 'w', 'wk', 'weekofyear', 'woy', 'wy'], MONTH: ['month', 'mm', 'mon', 'mons', 'months'],
      QUARTER: ['quarter', 'q', 'qtr', 'qtrs', 'quarters'], YEAR: ['year', 'y', 'yy', 'yyy', 'yyyy', 'yr', 'years', 'yrs'],
    }, w => `DATEADD(${w}, 1, CURRENT_DATE)`,
       u => DAY_OR_LONGER.includes(u) ? `DATE_ADD(${sfDate}, INTERVAL 1 ${u})` : `${sfDate} + INTERVAL 1 ${u}`),
    ...spelled('SNOWFLAKE', {
      MICROSECOND: ['microsecond', 'us', 'usec', 'microseconds'], MILLISECOND: ['millisecond', 'ms', 'msec', 'milliseconds'],
      SECOND: ['second', 's', 'sec', 'seconds', 'secs'], MINUTE: ['minute', 'm', 'mi', 'min', 'minutes', 'mins'],
      HOUR: ['hour', 'h', 'hh', 'hr', 'hours', 'hrs'], DAY: ['day', 'd', 'dd', 'days', 'dayofmonth'],
    }, w => `d - INTERVAL '1 ${w}'`, u => u === 'DAY' ? 'DATE_SUB(d, INTERVAL 1 DAY)' : `d - INTERVAL 1 ${u}`),
    ...spelled('DATABRICKS', {
      MICROSECOND: ['microsecond', 'microseconds'], MILLISECOND: ['millisecond', 'milliseconds'],
      SECOND: ['second', 'seconds'], MINUTE: ['minute', 'minutes'], HOUR: ['hour', 'hours'], DAY: ['day', 'days'], WEEK: ['week', 'weeks'],
    }, w => `now() + INTERVAL '1 ${w}'`, u => `CURRENT_TIMESTAMP() + INTERVAL 1 ${u}`),
    ...spelled('DATABRICKS', {MONTH: ['month', 'months'], YEAR: ['year', 'years']},
               w => `current_date() + INTERVAL '1 ${w}'`, u => `DATE_ADD(CURRENT_DATE, INTERVAL 1 ${u})`),
    ...spelled('DATABRICKS', {MICROSECOND: ['microsecond'], MILLISECOND: ['MILLISECOND']},
               w => `dateadd(${w}, 1, current_date())`, u => `TIMESTAMP(CURRENT_DATE) + INTERVAL 1 ${u}`),
    ...spelled('DATABRICKS', {
      YEAR: ['YEAR', 'yyyy', 'yy'], QUARTER: ['quarter'], MONTH: ['Month', 'mm', 'mon'], 'WEEK(MONDAY)': ['week'],
      DAY: ['day', 'dd'], HOUR: ['hour'], MINUTE: ['minute'], SECOND: ['second'], MILLISECOND: ['millisecond'],
      MICROSECOND: ['microsecond'],
    }, w => `date_trunc('${w}', d)`, u => `TIMESTAMP_TRUNC(TIMESTAMP(d), ${u})`),
    ...spelled('SQLSERVER', {
      SECOND: ['second', 'ss', 's'], MINUTE: ['minute', 'mi', 'n'], HOUR: ['hour', 'hh'],
      DAY: ['day', 'dd', 'd', 'dayofyear', 'dy', 'y', 'weekday', 'dw', 'w'], WEEK: ['week', 'wk', 'ww'],
      MONTH: ['month', 'mm', 'm'], QUARTER: ['quarter', 'qq', 'q'], YEAR: ['year', 'yy', 'yyyy'],
    }, w => `DATEADD(${w}, 1, GETDATE())`, u => `DATE_ADD(CURRENT_DATETIME('UTC'), INTERVAL 1 ${u})`),
  ] as [string, string, string[]][])('equivalent %s spellings give %s', async (dialect, want, texts) => {
    expect(await translate(dialect, texts)).toEqual(texts.map(() => want));
  });
});

describe('mysqlForEngine', () => {
  test('keeps a # that the engine reads inside a string opened on an earlier line', async () => {
    await loadSqlEngine();
    // The engine reads $$ as a string that runs to the end of the text, where
    // MySQL reads both # as comments.
    expect(mysqlForEngine('a $$# x\n b # c')).toBe('a $$# x\n b # c');
  });
});

describe('polyglotTranspiler BigQuery type safety (b/601806831, b/601806568, b/601806473)', () => {
  // Expected errors pin the violated rule; expected SQL pins valid rewrites
  // and ensures Stage 1 rewrites and error reporting do not regress.
  const rows: [string, string, {sql: string}|{error: RegExp}][] = [
    // Literal NULL operands refused in BigQuery operators.
    ['POSTGRES', 'id = NULL', {error: /= on NULL/}],
    ['ALLOYDB', 'id = NULL', {error: /= on NULL/}],
    ['ALLOYDB', "AVG('hello')", {error: /AVG of a string/}],
    ['POSTGRES', '1 <> NULL', {error: /<> on NULL/}],
    ['POSTGRES', '1 < NULL', {error: /< on NULL/}],
    ['POSTGRES', '1 <= NULL', {error: /<= on NULL/}],
    ['POSTGRES', '1 > NULL', {error: /> on NULL/}],
    ['POSTGRES', '1 >= NULL', {error: />= on NULL/}],
    ['POSTGRES', '1 + NULL', {error: /\+ on NULL/}],
    ['POSTGRES', '1 - NULL', {error: /- on NULL/}],
    ['POSTGRES', '1 * NULL', {error: /\* on NULL/}],
    ['SNOWFLAKE', 'NULL / 2', {error: /\/ on NULL/}],
    ['SNOWFLAKE', '2 / NULL', {error: /\/ on NULL/}],
    ['POSTGRES', 'NOT NULL', {error: /NOT of NULL/}],
    ['POSTGRES', 'NOT (NULL)', {error: /NOT of NULL/}],
    ['POSTGRES', '-NULL', {error: /- on NULL/}],
    ['POSTGRES', 'a LIKE NULL', {error: /LIKE on NULL/}],
    ['POSTGRES', 'a NOT LIKE NULL', {error: /NOT LIKE on NULL/}],
    ['POSTGRES', 'a || NULL', {error: /\|\| on NULL/}],
    // Literal NULL accepted where BigQuery permits it.
    ['DATABRICKS', 'a || NULL', {sql: 'CONCAT(a, NULL)'}],
    ['POSTGRES', 'NULL AND TRUE', {sql: 'NULL AND TRUE'}],
    ['POSTGRES', 'NULL OR FALSE', {sql: 'NULL OR FALSE'}],
    ['POSTGRES', '1 BETWEEN NULL AND 2', {sql: '1 BETWEEN NULL AND 2'}],
    ['POSTGRES', '1 IN (NULL, 2)', {sql: '1 IN (NULL, 2)'}],
    ['POSTGRES', 'COALESCE(NULL, 1)', {sql: 'COALESCE(NULL, 1)'}],
    ['MYSQL', 'IF(NULL, 1, 2)', {sql: 'IF(NULL, 1, 2)'}],
    ['MYSQL', 'CONCAT(a, NULL)', {sql: 'CONCAT(a, NULL)'}],
    ['POSTGRES', 'CASE WHEN NULL THEN 1 ELSE 2 END', {sql: 'CASE WHEN NULL THEN 1 ELSE 2 END'}],
    ['POSTGRES', 'CASE 1 WHEN NULL THEN 2 END', {sql: 'CASE 1 WHEN NULL THEN 2 END'}],
    ['POSTGRES', 'CAST(NULL AS DATE)', {sql: 'CAST(NULL AS DATE)'}],
    ['POSTGRES', 'SUM(NULL)', {sql: 'SUM(NULL)'}],
    ['POSTGRES', 'AVG(NULL)', {sql: 'AVG(CAST(NULL AS NUMERIC))'}],
    ['POSTGRES', 'UPPER(NULL)', {sql: 'UPPER(NULL)'}],
    ['SNOWFLAKE', "NULLIF(NULLIF('2024-01-01', CURRENT_DATE), NULL)",
     {sql: "NULLIF(IF('2024-01-01' = CURRENT_DATE('America/Los_Angeles'), NULL, '2024-01-01'), NULL)"}],
    ['POSTGRES', 'NULLIF(NULLIF(x + 1, CURRENT_DATE), NULL)',
     {sql: 'NULLIF(IF(x + 1 = CURRENT_DATE, NULL, x + 1), NULL)'}],
    // All-NULL mergers resolve to INT64 in BigQuery.
    ['POSTGRES', 'COALESCE(NULL, NULL) + 1', {sql: 'COALESCE(NULL, NULL) + 1'}],
    ['POSTGRES', "COALESCE(NULL, NULL) = 'a'", {error: /= on a number and a string/}],
    ['MYSQL', "IF(flag, NULL, NULL) = 'a'", {error: /= on a number and a string/}],
    ['POSTGRES', "CASE WHEN flag THEN NULL END = 'a'", {error: /= on a number and a string/}],
    ['POSTGRES', "MIN(NULL) = 'a'", {error: /= on a number and a string/}],
    ['SPANNER', "NULLIF(NULL, NULL) = 'a'", {error: /= on a number and a string/}],
    // Parser-stripped unary + refused except directly before a number literal.
    ['POSTGRES', '+1', {sql: '1'}],
    ['POSTGRES', '+1.5', {sql: "NUMERIC '1.5'"}],
    ['POSTGRES', '+1 + +2', {sql: '1 + 2'}],
    ['POSTGRES', '+/* c */ 1', {sql: '1 /* c */'}],
    ['POSTGRES', '+-- c\n1', {sql: '1 /* c */'}],
    ['MYSQL', '+# c\n1', {sql: '1 /* c */'}],
    ['POSTGRES', "LENGTH('😀') + +1", {sql: "LENGTH('😀') + 1"}],
    ['MYSQL', 'DATE_ADD(d, INTERVAL +1 DAY)', {sql: 'DATE_ADD(d, INTERVAL 1 DAY)'}],
    ['POSTGRES', 'orders.from + 1', {sql: 'orders.`from` + 1'}],
    ['POSTGRES', 'like + SUM(x)', {sql: '`like` + SUM(x)'}],
    ['POSTGRES', '+x', {error: /unary \+/}],
    ['POSTGRES', "+'a'", {error: /unary \+/}],
    ['POSTGRES', '+NULL', {error: /unary \+/}],
    ['POSTGRES', '++1', {error: /unary \+/}],
    ['POSTGRES', '+(1)', {error: /unary \+/}],
    ['POSTGRES', '1 + +x', {error: /unary \+/}],
    ['POSTGRES', '+/* c */ +1', {error: /unary \+/}],
    ['POSTGRES', 'COALESCE(1, +NULL)', {error: /unary \+/}],
    ['POSTGRES', 'CAST(+NULL AS DATE)', {error: /unary \+/}],
    ['POSTGRES', "NOT a + 1 LIKE 'a%'", {error: /NOT a \+ 1 LIKE 'a%'/}],
    // Non-BOOL conditions refused across dialects, including T-SQL before `<> 0` injection.
    ['MYSQL', 'IF(1, 2, 3)', {error: /condition of type number/}],
    ['SNOWFLAKE', 'IFF(1, 2, 3)', {error: /condition of type number/}],
    ['DATABRICKS', 'IF(1, 2, 3)', {error: /condition of type number/}],
    ['POSTGRES', 'CASE WHEN 1 THEN 2 END', {error: /CASE with a number condition/}],
    ['POSTGRES', 'NOT 1', {error: /NOT of a number/}],
    ['POSTGRES', '1 AND flag', {error: /AND of a number/}],
    ['POSTGRES', '1 OR flag', {error: /OR of a number/}],
    ['POSTGRES', 'COALESCE(1, 2) AND flag', {error: /AND of a number/}],
    ['POSTGRES', 'NOT CAST(NULL AS INT)', {error: /CAST to INT/}],
    ['SPANNER', 'NOT CAST(NULL AS INT64)', {error: /NOT of a number/}],
    ['SQLSERVER', 'CASE WHEN 1 THEN 2 END', {error: /CASE with a non-boolean condition/}],
    ['SQLSERVER', "CASE WHEN 'a' THEN 2 END", {error: /CASE with a non-boolean condition/}],
    ['SQLSERVER', 'NOT 1', {error: /NOT of a non-boolean condition/}],
    ['SQLSERVER', '1 AND flag', {error: /AND of a non-boolean condition/}],
    ['SQLSERVER', '1 OR flag', {error: /OR of a non-boolean condition/}],
    ['SQLSERVER', 'CASE WHEN flag THEN 2 END', {error: /CASE with a non-boolean condition/}],
    ['SQLSERVER', 'CASE WHEN CONVERT(int, x) THEN 1 END', {error: /CONVERT/}],
    ['SQLSERVER', 'CASE WHEN a = 1 THEN 2 END', {sql: 'CASE WHEN a = 1 THEN 2 END'}],
    ['SQLSERVER', 'CASE WHEN (a > 0) AND (b < 1) THEN 2 END', {sql: 'CASE WHEN (a > 0) AND (b < 1) THEN 2 END'}],
    // Incompatible operand and merger types, including pre-encoding (`asNumeric`, `withPlainDates`).
    ['POSTGRES', "1 = '1'", {error: /= on a number and a string/}],
    ['POSTGRES', "COALESCE(1, '2')", {error: /incompatible types \(a number and a string\)/}],
    ['POSTGRES', "COALESCE(1, 2) = 'x'", {error: /= on a number and a string/}],
    ['POSTGRES', "1 IN ('a', 'b')", {error: /IN on a number and a string/}],
    ['POSTGRES', "1 BETWEEN 'a' AND 'b'", {error: /BETWEEN on a number and a string/}],
    ['POSTGRES', "CASE 1 WHEN 'a' THEN 2 END", {error: /CASE on a number and a string/}],
    ['POSTGRES', "CASE WHEN flag THEN 1 ELSE 'a' END", {error: /CASE with incompatible result types/}],
    ['POSTGRES', 'UPPER(s) + 1', {error: /\+ of a string and a number/}],
    ['POSTGRES', "1 LIKE 'a'", {error: /LIKE on a number/}],
    ['POSTGRES', '(a = b) + 1', {error: /\+ of a BOOL and a number/}],
    ['POSTGRES', '-(a = b)', {error: /- of a BOOL/}],
    ['POSTGRES', "COALESCE('2024-01-01', '2024-01-02') = CURRENT_DATE", {error: /= on a DATE and a string/}],
    ['ANSI_SQL', '"id" = NULL', {error: /= on NULL/}],
    ['ANSI_SQL', '"flag" AND 1', {error: /AND of a number/}],
    ['ANSI_SQL', 'COALESCE("a", 1, \'x\')', {error: /incompatible types/}],
    ['ANSI_SQL', 'COALESCE(CURRENT_DATE, "d" + 1)', {error: /incompatible types/}],
    ['SNOWFLAKE', "'hello' / 2", {error: /\/ of a string and a number/}],
    ['SNOWFLAKE', 'UPPER(s) / 2', {error: /\/ of a string and a number/}],
    ['SNOWFLAKE', 'TRUE / 2', {error: /\/ of a BOOL and a number/}],
    ['SNOWFLAKE', 'CURRENT_DATE / 2', {error: /\/ of a DATE and a number/}],
    ['POSTGRES', "AVG('hello')", {error: /AVG of a string/}],
    ['POSTGRES', 'AVG(UPPER(s))', {error: /AVG of a string/}],
    ['POSTGRES', 'AVG(TRUE)', {error: /AVG of a BOOL/}],
    ['POSTGRES', 'AVG(CURRENT_DATE)', {error: /AVG of a DATE/}],
    ['POSTGRES', "AVG(SUM(INTERVAL '1 day'))", {error: /AVG of an INTERVAL/}],
    ['POSTGRES', "(-AVG(x)) = INTERVAL '1 day'", {error: /= on an INTERVAL and a number/}],
    ['POSTGRES', "AVG(x) * 2 = INTERVAL '1 day'", {error: /= on an INTERVAL and a number/}],
    ['POSTGRES', "COALESCE(AVG(x), x) = INTERVAL '1 day'", {error: /= on an INTERVAL and a number/}],
    ['SNOWFLAKE', "AVG(x) = 'a'", {error: /= on a number and a string/}],
    ['SNOWFLAKE', 'DATEADD(day, a / b, d)', {error: /INTERVAL of a number/}],
    ['POSTGRES', "UPPER(s) = DATE '2024-01-01'", {error: /= on a DATE and a string/}],
    ['SNOWFLAKE', "UPPER(s) = DATE '2024-01-01'", {error: /= on a DATE and a string/}],
    ['DATABRICKS', "UPPER(s) = DATE '2024-01-01'", {error: /= on a DATE and a string/}],
    ['POSTGRES', "(s || 'x') = DATE '2024-01-01'", {error: /= on a DATE and a string/}],
    ['POSTGRES', "d = DATE '2024-01-01'", {sql: "d = '2024-01-01'"}],
    // NULLIF -> IF constraint narrowing, nested mergers, and PostgreSQL NULLIF(string, temporal).
    ['POSTGRES', 'NULLIF(x, CURRENT_DATE) = 1', {error: /= on a date and a number/}],
    ['POSTGRES', 'NULLIF(x, CURRENT_DATE) = NOW()', {error: /= on a TIMESTAMP and a date/}],
    ['POSTGRES', "NULLIF(x, CURRENT_DATE) || 'a'", {error: /concatenation of a value that is not text/}],
    ['POSTGRES', "NULLIF(x, CURRENT_DATE) LIKE 'a%'", {error: /LIKE on a date/}],
    ['POSTGRES', 'CASE WHEN NULLIF(x, CURRENT_DATE) THEN 1 END', {error: /CASE with a date condition/}],
    ['POSTGRES', 'NULLIF(x, NOW()) + 1', {error: /\+ of a TIMESTAMP and a number/}],
    ['POSTGRES', 'NULLIF(x, CURRENT_DATE) + 1', {sql: 'IF(x = CURRENT_DATE, NULL, x) + 1'}],
    ['SNOWFLAKE', 'IFF(NULLIF(x, CURRENT_DATE), 1, 2)', {error: /condition of type date/}],
    ['POSTGRES', "NULLIF('2024-01-01', CURRENT_DATE)", {error: /NULLIF on a DATE and a string/}],
    ['POSTGRES', "NULLIF('2024-01-01', NOW())", {error: /NULLIF on a TIMESTAMP and a string/}],
    ['POSTGRES', "NULLIF('2024-01-01', x)", {sql: "NULLIF('2024-01-01', x)"}],
    ['SNOWFLAKE', "NULLIF('2024-01-01', CURRENT_DATE)",
     {sql: "IF('2024-01-01' = CURRENT_DATE('America/Los_Angeles'), NULL, '2024-01-01')"}],
    ['POSTGRES', 'NULLIF(CURRENT_DATE, NOW()) = NOW()',
     {sql: 'TIMESTAMP(IF(TIMESTAMP(CURRENT_DATE) = CURRENT_TIMESTAMP(), NULL, CURRENT_DATE)) = CURRENT_TIMESTAMP()'}],
    ['POSTGRES', 'NULLIF(CURRENT_DATE, NOW()) + 1',
     {sql: 'IF(TIMESTAMP(CURRENT_DATE) = CURRENT_TIMESTAMP(), NULL, CURRENT_DATE) + 1'}],
    ['SNOWFLAKE', 'NULLIF(x + 1, CURRENT_TIMESTAMP) + 1',
     {sql: "IF(x + 1 = CURRENT_DATETIME('America/Los_Angeles'), NULL, x + 1) + 1"}],
    ['SNOWFLAKE', 'NULLIF(x + 1, CURRENT_TIMESTAMP) = 1', {error: /= on a DATE and a number/}],
    ['SNOWFLAKE', 'ROUND(y, IFF(x = 1.5, NULL, x))', {sql: "ROUND(y, IF(x = NUMERIC '1.5', NULL, x))"}],
    ['SNOWFLAKE', "NULLIF(COALESCE(d + 1, '2024-01-01'), CURRENT_TIMESTAMP) + 1",
     {sql: "IF(COALESCE(d + 1, '2024-01-01') = CURRENT_DATETIME('America/Los_Angeles'), NULL, COALESCE(d + 1, '2024-01-01')) + 1"}],
    ['POSTGRES', "NULLIF(COALESCE(d + 1, '2024-01-01'), NOW()) = NOW()", {error: /= on a DATE and a TIMESTAMP/}],
    ['POSTGRES', "COALESCE(COALESCE(d + 1, '2024-01-01'), x) = NOW()", {error: /= on a TIMESTAMP and a date/}],
    ['POSTGRES', "CASE WHEN flag THEN COALESCE(d + 1, '2024-01-01') ELSE x END = NOW()", {error: /= on a TIMESTAMP and a date/}],
    ['MYSQL', "IF(x = 1, NULL, x) = 'a'", {error: /= on a number and a string/}],
    ['MYSQL', "IF(1 = x, NULL, x) = 'a'", {error: /= on a number and a string/}],
    // Dialect capability boundaries (coerceResultStrings, dateDays, civilTime).
    ['DATABRICKS', "COALESCE(current_date(), '2024-01-01')", {error: /incompatible types/}],
    ['DATABRICKS', "IF(flag, current_date(), '2024-01-01')", {error: /incompatible types/}],
    ['DATABRICKS', "NVL(current_date(), '2024-01-01')", {error: /incompatible types/}],
    ['DATABRICKS', "COALESCE(d, '2024-01-01') + 1", {error: /\+ of a string and a number/}],
    ['MYSQL', "COALESCE(d, '2024-01-01') + 1", {error: /\+ of a string and a number/}],
    ['MYSQL', 'CURDATE() = (d + 1.5)', {error: /= on a DATE and a number/}],
    ['MYSQL', 'IF(flag, CURDATE(), d + 1)', {sql: 'IF(flag, CURRENT_DATE, d + 1)'}],
    ['ANSI_SQL', 'COALESCE("d", CURRENT_DATE, \'2024-01-01\')', {error: /incompatible types/}],
    ['SQLSERVER', 'COALESCE(CAST(d AS DATE), x + 1)', {error: /incompatible types/}],
    ['SQLSERVER', 'CAST(d AS DATE) = (x + 1)', {error: /= on a DATE and a number/}],
    ['SQLSERVER', 'GETDATE() = (x + 1)', {error: /= on a DATETIME and a number/}],
    ['SPANNER', 'DATE(2024, 1, 1) + 1', {error: /\+ of a DATE and a number/}],
    ['SPANNER', 'DATE(2024, 1, 1) - 1', {error: /- of a DATE and a number/}],
    ['SPANNER', 'CURRENT_DATE() + 1', {error: /\+ of a DATE and a number/}],
    ['SPANNER', 'DATE(2024, 1, 1) + INTERVAL 1 DAY', {error: /\+ of a DATE and an INTERVAL/}],
    ['SPANNER', 'DATE(2024, 1, 1) = x + 1', {error: /= on a DATE and a number/}],
    ['SPANNER', '(d + INTERVAL 1 HOUR) = DATE(2024, 1, 1)', {error: /= on a DATE and a value/}],
    ['SPANNER', "COALESCE(d, 'hello') = DATE(2024, 1, 1)", {error: /= on a DATE and a string/}],
    ['SPANNER', 'DATE_ADD(CURRENT_TIMESTAMP(), INTERVAL 1 DAY)', {error: /DATE_ADD of a TIMESTAMP/}],
    ['SPANNER', 'DATE_TRUNC(CURRENT_TIMESTAMP(), MONTH)', {error: /DATE_TRUNC of a TIMESTAMP/}],
    ['SPANNER', 'INTERVAL 1 DAY / 1.5', {error: /\/ of an INTERVAL and a number/}],
    ['SPANNER', 'INTERVAL 1 DAY / INTERVAL 1 HOUR', {error: /\/ of an INTERVAL and an INTERVAL/}],
    ['SPANNER', 'DATE(2024, 1, 1) - CURRENT_TIMESTAMP()', {error: /- of a DATE and a TIMESTAMP/}],
    ['SPANNER', 'EXTRACT(DAY FROM (DATE(2024, 1, 1) - CAST(x AS TIMESTAMP(3))))', {error: /CAST to TIMESTAMP\(3\)/}],
    ['SPANNER', 'DATE_ADD(DATE(2024, 1, 1), INTERVAL 1 DAY)', {sql: "DATE_ADD(DATE(2024, 1, 1), INTERVAL '1' DAY)"}],
    ['SPANNER', 'CURRENT_TIMESTAMP() + INTERVAL 1 HOUR', {sql: "CURRENT_TIMESTAMP() + INTERVAL '1' HOUR"}],
    ['SPANNER', 'SUM(a - b) + INTERVAL 1 HOUR', {sql: "SUM(a - b) + INTERVAL '1' HOUR"}],
    ['SPANNER', 'AVG(a - b) + INTERVAL 1 HOUR', {sql: "AVG(a - b) + INTERVAL '1' HOUR"}],
    ['SPANNER', 'INTERVAL 1 DAY / 2', {sql: "INTERVAL '1' DAY / 2"}],
    // CAST compatibility, DATE_TRUNC mismatch, and BigQuery function operand checks.
    ['POSTGRES', "DATE_TRUNC('month', d::timestamp) = NOW()", {error: /= on a DATETIME and a TIMESTAMP/}],
    ['POSTGRES', "DATE_TRUNC('month', d::timestamptz) = CURRENT_DATE", {error: /= on a DATE and a TIMESTAMP/}],
    ['SQLSERVER', 'DATEDIFF(day, CAST(x AS FLOAT), CAST(y AS FLOAT))', {error: /CAST from a number to DATETIME/}],
    ['DATABRICKS', "date_trunc('month', CAST(x AS DOUBLE))", {error: /TIMESTAMP of a number/}],
    ['SNOWFLAKE', 'EXTRACT(YEAR FROM CAST(x AS FLOAT))', {error: /EXTRACT of a number/}],
    ['POSTGRES', "SUM('a')", {error: /SUM of a string/}],
    ['POSTGRES', "ABS('a')", {error: /ABS of a string/}],
    ['POSTGRES', "FLOOR('a')", {error: /FLOOR of a string/}],
    ['POSTGRES', "CEIL('a')", {error: /CEIL of a string/}],
    ['SNOWFLAKE', "ROUND('a')", {error: /ROUND of a string/}],
    ['POSTGRES', 'UPPER(1)', {error: /UPPER of a number/}],
    ['POSTGRES', 'LOWER(1)', {error: /LOWER of a number/}],
    ['POSTGRES', 'TRIM(1)', {error: /TRIM of a number/}],
    ['POSTGRES', 'LENGTH(1)', {error: /LENGTH of a number/}],
    ['SPANNER', 'CAST(DATE(2024, 1, 1) AS INT64)', {error: /CAST from a DATE to number/}],
    ['SPANNER', 'CAST(TRUE AS FLOAT64)', {error: /CAST from a BOOL to number/}],
    ['POSTGRES', 'CAST(1 AS DATE)', {error: /CAST from a number to DATE/}],
    ['SPANNER', 'CAST(TRUE AS INT64)', {sql: 'CAST(TRUE AS INT64)'}],
    // Non-temporal string literals refused against DATE, DATETIME, and TIMESTAMP; valid temporal strings kept.
    ['POSTGRES', "CURRENT_DATE = 'hello'", {error: /= on a DATE and a string/}],
    ['POSTGRES', "CURRENT_DATE = '2024-01-01 12:00:00'", {error: /= on a DATE and a string/}],
    ['POSTGRES', "CURRENT_DATE = '2024-02-30'", {error: /= on a DATE and a string/}],
    ['POSTGRES', "NOW() = 'hello'", {error: /= on a TIMESTAMP and a string/}],
    ['POSTGRES', "COALESCE(NOW(), 'hello')", {error: /incompatible types \(a TIMESTAMP and a string\)/}],
    ['POSTGRES', "CAST(d AS TIMESTAMP) = 'hello'", {error: /= on a DATETIME and a string/}],
    ['POSTGRES', "NULLIF(x, CURRENT_DATE) = 'hello'", {error: /= on a date and a string/}],
    ['SNOWFLAKE', "CURRENT_TIMESTAMP = 'hello'", {error: /= on a DATETIME and a string/}],
    ['SQLSERVER', "GETDATE() = 'hello'", {error: /= on a DATETIME and a string/}],
    ['SPANNER', "CURRENT_TIMESTAMP() = 'hello'", {error: /= on a TIMESTAMP and a string/}],
    ['SPANNER', "COALESCE(d, 'hello') = CURRENT_TIMESTAMP()", {error: /= on a TIMESTAMP and a string/}],
    ['SPANNER', "COALESCE(DATE(2024, 1, 1), 'hello')", {error: /incompatible types \(a DATE and a string\)/}],
    ['SPANNER', "TIMESTAMP_ADD('hello', INTERVAL 1 HOUR)", {error: /TIMESTAMP_ADD of a string/}],
    ['SPANNER', "TIMESTAMP_SUB('hello', INTERVAL 1 HOUR)", {error: /TIMESTAMP_SUB of a string/}],
    ['SPANNER', "TIMESTAMP_DIFF('hello', CURRENT_TIMESTAMP(), HOUR)", {error: /TIMESTAMP_DIFF of a string/}],
    ['SPANNER', "STRING('hello', 'UTC')", {error: /STRING of a string/}],
    ['POSTGRES', "NOW() = '2024-01-01 12:30:00'", {sql: "CURRENT_TIMESTAMP() = '2024-01-01 12:30:00'"}],
    ['POSTGRES', "NOW() = '2024-01-01T12:30:00Z'", {sql: "CURRENT_TIMESTAMP() = '2024-01-01T12:30:00Z'"}],
    ['POSTGRES', "NOW() = '2024-01-01 00:00:00 UTC'", {sql: "CURRENT_TIMESTAMP() = '2024-01-01 00:00:00 UTC'"}],
    ['POSTGRES', "NOW() = '2024-01-01 12:30:00.123456'", {sql: "CURRENT_TIMESTAMP() = '2024-01-01 12:30:00.123456'"}],
    ['POSTGRES', "NOW() = '2024-01-01 12:30:00.1234567'", {error: /= on a TIMESTAMP and a string/}],
    ['SPANNER', "CURRENT_TIMESTAMP() = '2024-01-01 12:30:00.1234567 UTC'", {error: /= on a TIMESTAMP and a string/}],
    ['POSTGRES', "CAST(d AS TIMESTAMP) = '2024-01-01 12:30:00'", {sql: "CAST(d AS DATETIME) = '2024-01-01 12:30:00'"}],
    ['POSTGRES', "CAST(d AS TIMESTAMP) = '2024-01-01 12:30:00.1234567'", {error: /= on a DATETIME and a string/}],
    ['POSTGRES', "CAST(d AS TIMESTAMP) = '2024-01-01 12:30:00 UTC'", {error: /= on a DATETIME and a string/}],
    ['SPANNER', "STRING('2024-01-01 00:00:00 UTC', 'UTC')", {sql: "STRING('2024-01-01 00:00:00 UTC', 'UTC')"}],
    // Plain-date CAST parity with `withPlainDates` across comparisons against TIMESTAMP.
    ['POSTGRES', "DATE_TRUNC('month', d::timestamptz) = DATE '2024-01-01'",
     {sql: "DATE_TRUNC(CAST(d AS TIMESTAMP), MONTH) = '2024-01-01'"}],
    ['POSTGRES', "DATE_TRUNC('month', NOW()) = DATE '2024-01-01'",
     {sql: "DATE_TRUNC(CURRENT_TIMESTAMP(), MONTH) = '2024-01-01'"}],
    ['POSTGRES', "DATE_TRUNC('month', d::timestamptz) BETWEEN DATE '2024-01-01' AND DATE '2024-02-01'",
     {sql: "DATE_TRUNC(CAST(d AS TIMESTAMP), MONTH) BETWEEN '2024-01-01' AND '2024-02-01'"}],
    ['POSTGRES', "DATE_TRUNC('month', d::timestamptz) IN (DATE '2024-01-01')",
     {sql: "DATE_TRUNC(CAST(d AS TIMESTAMP), MONTH) IN ('2024-01-01')"}],
    ['POSTGRES', "CASE DATE_TRUNC('month', d::timestamptz) WHEN DATE '2024-01-01' THEN 1 END",
     {sql: "CASE DATE_TRUNC(CAST(d AS TIMESTAMP), MONTH) WHEN '2024-01-01' THEN 1 END"}],
    ['POSTGRES', "DATE_TRUNC('month', d::timestamptz) = DATE '2024-02-30'", {error: /= on a DATE and a TIMESTAMP/}],
    ['POSTGRES', "CURRENT_DATE = DATE '2024-02-30'", {sql: "CURRENT_DATE = CAST('2024-02-30' AS DATE)"}],
    ['POSTGRES', "DATE '2024-01-01' IN (NULL, '2024-01-01 12:00:00')", {error: /IN on a DATE and a string/}],
    ['SPANNER', "CURRENT_TIMESTAMP() = '2024-01-01 12:00:00+08:00'",
     {sql: "CURRENT_TIMESTAMP() = '2024-01-01 12:00:00+08:00'"}],
    ['SPANNER', "CURRENT_TIMESTAMP() = '2024-01-01 12:00:00+14:01'", {error: /= on a TIMESTAMP and a string/}],
    ['SPANNER', "CURRENT_TIMESTAMP() = '2024-01-01 12:00:00 America/Los_Angeles'",
     {sql: "CURRENT_TIMESTAMP() = '2024-01-01 12:00:00 America/Los_Angeles'"}],
    ['SPANNER', "CURRENT_TIMESTAMP() = '2024-01-01 12:00:00 123'", {error: /= on a TIMESTAMP and a string/}],
    ['SPANNER', "CURRENT_TIMESTAMP() = '2024-01-01 24:00:00+00:00'", {error: /= on a TIMESTAMP and a string/}],
    ['POSTGRES', "DATE '2024-01-01' IN (NULL, DATE '2024-1-1')",
     {sql: "CAST('2024-01-01' AS DATE) IN (NULL, CAST('2024-1-1' AS DATE))"}],
    ['POSTGRES', "DATE '2024-01-01' BETWEEN NULL AND '2024-01-01 12:00:00'", {error: /BETWEEN on a DATE and a string/}],
    ['POSTGRES', "CASE DATE '2024-01-01' WHEN NULL THEN 1 WHEN '2024-01-01 00:00:00 UTC' THEN 2 END",
     {error: /CASE on a DATE and a string/}],
    ['POSTGRES', "NULLIF(created_at, DATE '2024-01-01') = NOW()",
     {sql: "IF(created_at = '2024-01-01', NULL, created_at) = CURRENT_TIMESTAMP()"}],
    ['POSTGRES', "COALESCE(NULLIF(created_at, DATE '2024-01-01'), NOW())",
     {sql: "COALESCE(IF(created_at = '2024-01-01', NULL, created_at), CURRENT_TIMESTAMP())"}],
    ['POSTGRES', "NULLIF(DATE '2024-01-01', created_at) = NOW()",
     {sql: "TIMESTAMP(IF('2024-01-01' = created_at, NULL, CAST('2024-01-01' AS DATE))) = CURRENT_TIMESTAMP()"}],
    ['POSTGRES', "NULLIF(DATE '2024-01-01', created_at) = DATE_TRUNC('month', d::timestamptz)",
     {error: /= on a DATE and a TIMESTAMP/}],
    ['POSTGRES', "NULLIF(created_at, DATE '2024-02-30') = NOW()", {error: /= on a TIMESTAMP and a date/}],
    ['POSTGRES', "NULLIF(created_at, DATE '2024-01-01') = 1", {error: /= on a date and a number/}],
    // NANOSECOND refused in BigQuery timestamp add/sub/diff/trunc, kept in EXTRACT.
    ['SPANNER', 'TIMESTAMP_ADD(CURRENT_TIMESTAMP(), INTERVAL 1 NANOSECOND)', {error: /TIMESTAMP_ADD with part 'NANOSECOND'/}],
    ['SPANNER', 'TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 1 NANOSECOND)', {error: /TIMESTAMP_SUB with part 'NANOSECOND'/}],
    ['SPANNER', 'TIMESTAMP_DIFF(CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(), NANOSECOND)', {error: /TIMESTAMP_DIFF with part 'NANOSECOND'/}],
    ['SPANNER', 'TIMESTAMP_TRUNC(CURRENT_TIMESTAMP(), NANOSECOND)', {error: /TIMESTAMP_TRUNC with part 'NANOSECOND'/}],
    ['SPANNER', 'INTERVAL 1 NANOSECOND = INTERVAL 1 DAY', {error: /INTERVAL with part 'NANOSECOND'/}],
    ['SPANNER', 'INTERVAL (1 + 1) NANOSECOND = INTERVAL 1 DAY', {error: /INTERVAL with part 'NANOSECOND'/}],
    ['SPANNER', 'EXTRACT(YEAR FROM INTERVAL 1 NANOSECOND)', {error: /INTERVAL with part 'NANOSECOND'/}],
    ['SPANNER', "INTERVAL '99999999999999999999' DAY", {error: /INTERVAL of '99999999999999999999'/}],
    ['SPANNER', "INTERVAL '3660000' DAY", {sql: "INTERVAL '3660000' DAY"}],
    ['SPANNER', "INTERVAL '-3660000' DAY", {sql: "INTERVAL '-3660000' DAY"}],
    ['SPANNER', "INTERVAL '3660001' DAY", {error: /INTERVAL of '3660001'/}],
    ['SPANNER', "INTERVAL '-3660001' DAY", {error: /INTERVAL of '-3660001'/}],
    ['SPANNER', 'INTERVAL 3660001 DAY', {error: /INTERVAL of '3660001'/}],
    ['SPANNER', "INTERVAL '10000' YEAR = INTERVAL '1' DAY", {sql: "INTERVAL '10000' YEAR = INTERVAL '1' DAY"}],
    ['SPANNER', "INTERVAL '10001' YEAR = INTERVAL '1' DAY", {error: /INTERVAL of '10001'/}],
    ['SPANNER', "INTERVAL '522858' WEEK", {error: /INTERVAL of '522858'/}],
    ['SPANNER', "DATE_ADD(DATE(2024, 1, 1), INTERVAL '3660001' DAY)",
     {sql: "DATE_ADD(DATE(2024, 1, 1), INTERVAL '3660001' DAY)"}],
    ['SPANNER', "DATE_ADD(DATE(2024, 1, 1), INTERVAL '9223372036854775808' DAY)",
     {error: /INTERVAL of '9223372036854775808'/}],
    ['SPANNER', "EXTRACT(NANOSECOND FROM CURRENT_TIMESTAMP() AT TIME ZONE 'UTC')",
     {sql: "EXTRACT(NANOSECOND FROM CURRENT_TIMESTAMP() AT TIME ZONE 'UTC')"}],
    // Signed Spanner INTERVAL literals, required INTERVAL operands, and temporal date-part allowlists.
    ['SPANNER', "INTERVAL '+1' DAY", {sql: "INTERVAL '+1' DAY"}],
    ['SPANNER', "INTERVAL ' 1 ' DAY", {error: /INTERVAL of a string/}],
    ['SPANNER', "DATE_ADD(DATE(2024, 1, 1), INTERVAL '+1' DAY)", {sql: "DATE_ADD(DATE(2024, 1, 1), INTERVAL '+1' DAY)"}],
    ['SPANNER', "DATE_ADD(DATE(2024, 1, 1), INTERVAL ' 1 ' DAY)", {sql: "DATE_ADD(DATE(2024, 1, 1), INTERVAL ' 1 ' DAY)"}],
    ['SPANNER', 'DATE_ADD(DATE(2024, 1, 1), NULL)', {error: /DATE_ADD without an INTERVAL/}],
    ['SPANNER', 'DATE_SUB(DATE(2024, 1, 1), NULL)', {error: /DATE_SUB without an INTERVAL/}],
    ['SPANNER', 'TIMESTAMP_ADD(CURRENT_TIMESTAMP(), NULL)', {error: /TIMESTAMP_ADD without an INTERVAL/}],
    ['SPANNER', 'TIMESTAMP_SUB(CURRENT_TIMESTAMP(), NULL)', {error: /TIMESTAMP_SUB without an INTERVAL/}],
    ['SPANNER', 'DATE_ADD(DATE(2024, 1, 1), col)', {error: /DATE_ADD without an INTERVAL/}],
    ['SPANNER', 'DATE_ADD(DATE(2024, 1, 1), INTERVAL 1 DAY + INTERVAL 1 DAY)', {error: /DATE_ADD without an INTERVAL/}],
    ['SPANNER', 'DATE_DIFF(DATE(2024, 1, 1), DATE(2024, 1, 2), DAYOFWEEK)', {error: /DATE_DIFF with part 'DAYOFWEEK'/}],
    ['SPANNER', 'DATE_DIFF(DATE(2024, 1, 1), DATE(2024, 1, 2), BOGUS)', {error: /DATE_DIFF with part 'BOGUS'/}],
    ['SPANNER', 'TIMESTAMP_DIFF(CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(), DAYOFWEEK)', {error: /TIMESTAMP_DIFF with part 'DAYOFWEEK'/}],
    ['SPANNER', 'TIMESTAMP_DIFF(CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(), BOGUS)', {error: /TIMESTAMP_DIFF with part 'BOGUS'/}],
    ['SPANNER', 'DATE_TRUNC(DATE(2024, 1, 1), DAYOFWEEK)', {error: /DATE_TRUNC with part 'DAYOFWEEK'/}],
    ['SPANNER', 'DATE_TRUNC(DATE(2024, 1, 1), DATE)', {error: /DATE_TRUNC with part 'DATE'/}],
    ['SPANNER', 'TIMESTAMP_TRUNC(CURRENT_TIMESTAMP(), DAYOFWEEK)', {error: /TIMESTAMP_TRUNC with part 'DAYOFWEEK'/}],
    ['SPANNER', 'TIMESTAMP_TRUNC(CURRENT_TIMESTAMP(), BOGUS)', {error: /TIMESTAMP_TRUNC with part 'BOGUS'/}],
    // Whitelisted Spanner functions (TIMESTAMP_SUB, PARSE_DATE, 3-arg PARSE_TIMESTAMP, STRING) and Pass 2 operand checks.
    ['SPANNER', 'CURRENT_DATE(123)', {error: /CURRENT_DATE of a number/}],
    ['SPANNER', "CONCAT('a', 1)", {error: /concatenation of a value that is not text/}],
    ['POSTGRES', "NULLIF(1, 'a')", {error: /NULLIF on a number and a string/}],
    ['SPANNER', 'NULLIF(DATE(2024, 1, 1), CURRENT_TIMESTAMP())', {error: /NULLIF on a DATE and a TIMESTAMP/}],
    ['SPANNER', 'DATE(1.5, 1, 1)', {error: /DATE of a number/}],
    ['SPANNER', 'TIMESTAMP_SUB(1, INTERVAL 1 HOUR)', {error: /TIMESTAMP_SUB of a number/}],
    ['SPANNER', 'TIMESTAMP_SUB(DATE(2024, 1, 1), INTERVAL 1 HOUR)', {error: /TIMESTAMP_SUB of a DATE/}],
    ['SPANNER', 'TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 1 HOUR) = 1', {error: /= on a TIMESTAMP and a number/}],
    ['SPANNER', 'TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 1 MONTH)', {error: /TIMESTAMP_SUB with part 'MONTH'/}],
    ['SPANNER', 'TIMESTAMP_ADD(DATE(2024, 1, 1), INTERVAL 1 HOUR)', {error: /TIMESTAMP_ADD of a DATE/}],
    ['SPANNER', 'TIMESTAMP_ADD(CURRENT_TIMESTAMP(), INTERVAL 1 MONTH)', {error: /TIMESTAMP_ADD with part 'MONTH'/}],
    ['SPANNER', "PARSE_DATE(123, '2024-01-01')", {error: /PARSE_DATE of a number/}],
    ['SPANNER', "PARSE_DATE('%F', 123)", {error: /PARSE_DATE of a number/}],
    ['SPANNER', "PARSE_DATE('%F', '2024-01-01') + 1", {error: /\+ of a DATE and a number/}],
    ['SPANNER', "PARSE_DATE('%F', '2024-01-01') = CURRENT_TIMESTAMP()", {error: /= on a DATE and a TIMESTAMP/}],
    ['SPANNER', "PARSE_TIMESTAMP(123, '2024-01-01')", {error: /PARSE_TIMESTAMP of a number/}],
    ['SPANNER', "PARSE_TIMESTAMP('%F', '2024-01-01', 123)", {error: /PARSE_TIMESTAMP of a number/}],
    ['SPANNER', 'STRING(1)', {error: /STRING of a number/}],
    ['SPANNER', "STRING('hello')", {error: /STRING of a string/}],
    ['SPANNER', "STRING('2024-01-01 00:00:00+00')", {error: /STRING of a string/}],
    ['SPANNER', 'STRING(INTERVAL 1 DAY)', {error: /STRING of an INTERVAL/}],
    ['SPANNER', 'STRING(CURRENT_TIMESTAMP(), 123)', {error: /STRING of a number/}],
    ['SPANNER', "STRING(DATE(2024, 1, 1), 'UTC')", {error: /STRING of a DATE/}],
    ['SPANNER', 'STRING(DATE(2024, 1, 1))', {error: /STRING of a DATE/}],
    ['SPANNER', 'DATE(DATE(2024, 1, 1))', {error: /DATE of a DATE/}],
    ['SPANNER', "CAST('2024-01-01' AS DATE) = TIMESTAMP_ADD(CURRENT_TIMESTAMP(), INTERVAL 1 HOUR)", {error: /= on a DATE and a TIMESTAMP/}],
    ['SPANNER', 'TIMESTAMP(CURRENT_TIMESTAMP())', {error: /TIMESTAMP of a value that may be a string with its own time zone/}], // Rejected in Stage 1 spannerNodes before Pass 2.
    ['SPANNER', 'DATE_DIFF(DATE(2024, 1, 1), CURRENT_TIMESTAMP(), DAY)', {error: /DATE_DIFF of a TIMESTAMP/}],
    ['SPANNER', 'DATE_DIFF(DATE(2024, 1, 1), DATE(2024, 1, 2), HOUR)', {error: /DATE_DIFF with part 'HOUR'/}],
    ['SPANNER', 'TIMESTAMP_DIFF(DATE(2024, 1, 1), CURRENT_TIMESTAMP(), HOUR)', {error: /TIMESTAMP_DIFF of a DATE/}],
    ['SPANNER', 'TIMESTAMP_DIFF(CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(), MONTH)', {error: /TIMESTAMP_DIFF with part 'MONTH'/}],
    ['SPANNER', 'TIMESTAMP_TRUNC(DATE(2024, 1, 1), DAY)', {error: /TIMESTAMP_TRUNC of a DATE/}],
    ['SPANNER', 'TIMESTAMP_TRUNC(CURRENT_TIMESTAMP(), DAY, 123)', {error: /TIMESTAMP_TRUNC of a number/}],
    ['SPANNER', "FORMAT_TIMESTAMP(123, CURRENT_TIMESTAMP())", {error: /FORMAT_TIMESTAMP of a number/}],
    ['SPANNER', "FORMAT_TIMESTAMP('%F', DATE(2024, 1, 1))", {error: /FORMAT_TIMESTAMP of a DATE/}],
    ['SPANNER', "FORMAT_TIMESTAMP('%F', CURRENT_TIMESTAMP(), 123)", {error: /FORMAT_TIMESTAMP of a number/}],
    ['SPANNER', "TIMESTAMP('2024-01-01', 123)", {error: /TIMESTAMP with a number time zone/}],
    ['SPANNER', "ROUND(x, 'a')", {error: /ROUND with a string precision/}],
    ['SPANNER', 'DATE_ADD(DATE(2024, 1, 1), INTERVAL (1 / 2) DAY)', {error: /INTERVAL of a number/}],
    // EXTRACT, AT TIME ZONE, and temporal date-part compatibility.
    ['SPANNER', 'EXTRACT(DATE FROM DATE(2024, 1, 1))', {error: /EXTRACT of a DATE/}],
    ['SPANNER', 'EXTRACT(DATE FROM INTERVAL 1 DAY)', {error: /EXTRACT of an INTERVAL/}],
    ['SPANNER', 'EXTRACT(QUARTER FROM INTERVAL 1 DAY)', {error: /EXTRACT of an INTERVAL/}],
    ['SPANNER', 'EXTRACT(HOUR FROM DATE(2024, 1, 1))', {error: /EXTRACT of a DATE/}],
    ['POSTGRES', 'EXTRACT(HOUR FROM CURRENT_DATE)', {error: /EXTRACT of a DATE/}],
    ['MYSQL', 'HOUR(CURDATE())', {error: /EXTRACT of a DATE/}],
    ['SNOWFLAKE', 'HOUR(CURRENT_DATE)', {error: /EXTRACT of a DATE/}],
    ['DATABRICKS', 'HOUR(current_date())', {error: /EXTRACT of a DATE/}],
    ['SQLSERVER', 'DATEPART(hour, CAST(d AS DATE))', {error: /EXTRACT of a DATE/}],
    ['SPANNER', "EXTRACT(YEAR FROM DATE(2024, 1, 1) AT TIME ZONE 'UTC')", {error: /EXTRACT of a DATE/}],
    ['SPANNER', 'EXTRACT(YEAR FROM CURRENT_TIMESTAMP() AT TIME ZONE 123)', {error: /AT TIME ZONE with a number/}],
    ['SPANNER', "CURRENT_TIMESTAMP() AT TIME ZONE 'UTC'", {error: /AT TIME ZONE/}],
    ['SPANNER', "EXTRACT(YEAR FROM (CURRENT_TIMESTAMP() AT TIME ZONE 'UTC'))", {error: /EXTRACT of YEAR/}],
    ['SPANNER', "EXTRACT(HOUR FROM (CURRENT_TIMESTAMP() AT TIME ZONE 'UTC'))", {error: /AT TIME ZONE/}],
    ['SPANNER', "EXTRACT(YEAR FROM CURRENT_TIMESTAMP() + (INTERVAL 1 HOUR AT TIME ZONE 'UTC'))", {error: /EXTRACT of YEAR/}],
    ['SPANNER', "EXTRACT(HOUR FROM CURRENT_TIMESTAMP() + (INTERVAL 1 HOUR AT TIME ZONE 'UTC'))", {error: /AT TIME ZONE/}],
    ['SPANNER', "EXTRACT(YEAR FROM (CURRENT_TIMESTAMP() + INTERVAL 1 HOUR) AT TIME ZONE 'UTC')",
     {sql: "EXTRACT(YEAR FROM (CURRENT_TIMESTAMP() + INTERVAL '1' HOUR) AT TIME ZONE 'UTC')"}],
    ['SPANNER', "TIMESTAMP(CURRENT_TIMESTAMP(), 'UTC')", {error: /TIMESTAMP of a TIMESTAMP/}],
    ['SPANNER', "TIMESTAMP(CURRENT_TIMESTAMP() + INTERVAL 1 HOUR, 'UTC')", {error: /TIMESTAMP of a TIMESTAMP/}],
    ['SPANNER', "TRY_CAST(id = NULL AS INT64)", {error: /TRY_CAST/}],
    ['SPANNER', 'TRY_CAST(TRUE AS FLOAT64)', {error: /TRY_CAST/}],
    ['SNOWFLAKE', "DATE_TRUNC('hour', CURRENT_DATE)", {error: /DATE_TRUNC of a DATE/}],
    ['SPANNER', 'DATE_TRUNC(DATE(2024, 1, 1), HOUR)', {error: /DATE_TRUNC with part 'HOUR'/}],
    ['SPANNER', 'DATE_ADD(DATE(2024, 1, 1), INTERVAL 1 HOUR)', {error: /DATE_ADD with part 'HOUR'/}],
  ];

  test.each(rows)('%s %s', async (dialect, expression, want) => {
    const [res] = await polyglotTranspiler([{id: '0', dialect, expression}], 'BIGQUERY');
    if ('sql' in want) {
      expect(res).toEqual({id: '0', sql: want.sql});
    } else {
      expect(res.sql).toBeUndefined();
      expect(res.error).toMatch(want.error);
    }
  });

  test('importSemanticModelYaml --transpile and translatesToBigQuery refuse invalid vendor SQL while keeping valid siblings', async () => {
    await loadSqlEngine();
    const yaml = `version: "0.3.0.dev0/google"
name: orders_model
entities:
  - name: orders
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders
    primary_key: [id]
    fields:
      - name: id
        expression:
          nonportable_dialects:
            - dialect: BIGQUERY
              expression: id
      - name: ok
        expression:
          nonportable_dialects:
            - dialect: SNOWFLAKE
              expression: IFF(flag, amount, 0)
      - name: bad_null
        expression:
          nonportable_dialects:
            - dialect: POSTGRES
              expression: amount = NULL
      - name: bad_cond
        expression:
          nonportable_dialects:
            - dialect: MYSQL
              expression: IF(1, amount, 0)
      - name: bad_mix
        expression:
          nonportable_dialects:
            - dialect: POSTGRES
              expression: "1 = '1'"
`;
    const res = await importSemanticModelYaml(yaml, {
      flavor: 'google',
      strict: true,
      transpile: true,
    });
    expect(res.errors).toEqual([]);
    expect(res.ok).toBe(true);
    const outYaml = res.files[0]?.content ?? '';
    expect(outYaml).toContain('IF(flag, amount, 0)');
    expect(outYaml.match(/dialect:\s*BIGQUERY/g)?.length).toBe(2);
    expect(res.warnings.some(w => w.includes('bad_null') && w.includes('= on NULL'))).toBe(true);
    expect(res.warnings.some(w => w.includes('bad_cond') && w.includes('condition of type number'))).toBe(true);
    expect(res.warnings.some(w => w.includes('bad_mix') && w.includes('= on a number and a string'))).toBe(true);
    expect(translatesToBigQuery({dialects: [{dialect: 'POSTGRES', expression: 'amount = NULL'}]}, ['orders'])).toBe(false);
    expect(translatesToBigQuery({dialects: [{dialect: 'MYSQL', expression: 'IF(1, amount, 0)'}]}, ['orders'])).toBe(false);
    expect(translatesToBigQuery({dialects: [{dialect: 'POSTGRES', expression: "1 = '1'"}]}, ['orders'])).toBe(false);
    expect(translatesToBigQuery({dialects: [{dialect: 'SNOWFLAKE', expression: 'IFF(flag, amount, 0)'}]}, ['orders'])).toBe(true);
  });

  test('repairForBigQuery fails closed when BigQuery output cannot be parsed as one expression', async () => {
    const engine = await loadSqlEngine();
    const orig = engine.transpile.bind(engine);
    const spy = spyOn(engine, 'transpile').mockImplementation((sql: string, read: string, write: string) => {
      if (sql === 'x + 1' && read === 'postgresql' && write === 'bigquery') {
        return {success: false, error: 'standalone fail'};
      }
      if (sql === 'SELECT x + 1' && read === 'postgresql' && write === 'bigquery') {
        return {success: true, sql: ['SELECT FROM']};
      }
      return orig(sql, read, write);
    });
    try {
      const [res] = await polyglotTranspiler([{id: '0', dialect: 'POSTGRES', expression: 'x + 1'}], 'BIGQUERY');
      expect(res.sql).toBeUndefined();
      expect(res.error).toMatch(/cannot read as one BigQuery expression/);
    } finally {
      spy.mockRestore();
    }
  });
});
