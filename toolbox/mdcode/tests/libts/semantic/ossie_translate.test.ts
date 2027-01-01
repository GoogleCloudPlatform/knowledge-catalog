// Tests for the translator of OSSIE_SQL_2026 texts into BigQuery's SQL,
// src/libts/semantic/ossie_translate.ts, and for the routing of such texts to
// it in src/libts/semantic/transpile.ts.

import {describe, expect, test} from 'bun:test';

import {SemanticModel} from '../../../src/libts/semantic/ir';
import {declaredName} from '../../../src/libts/semantic/names';
import {ossieToBigQuery, ossieToSpanner, OssieTranslateOptions} from '../../../src/libts/semantic/ossie_translate';
import {columnReferences} from '../../../src/libts/semantic/sql_expr_utils';
import {loadSqlEngine, validateOssieSql} from '../../../src/libts/semantic/sql_parser';
import {bigQueryTranslation, spannerTranslation, transpileModel} from '../../../src/libts/semantic/transpile';

// The reminder of each form whose value can differ from the source's.
const REMINDER = {
  SPLIT_PART: "SPLIT_PART: BigQuery's SPLIT gives NULL past the last part and for a negative part, where the source may give '' and count a negative part from the end; check the BIGQUERY entry.",
  REGEXP_EXTRACT: 'REGEXP_EXTRACT: BigQuery gives the match of a capturing group where the pattern has one, where the source gives the whole match; check the BIGQUERY entry.',
  REGEXP_LIKE: "REGEXP_LIKE: BigQuery's REGEXP_CONTAINS matches anywhere in the string, whereas sources such as Snowflake match only the whole string. Check the BIGQUERY entry.",
  VARCHAR: 'CAST to VARCHAR(n) or STRING(n): BigQuery cuts the text of any value to n characters, where the source raises an error, or TRY_CAST gives NULL, for a longer value that is not a string; check the BIGQUERY entry.',
  CAST_STRING_TO_NUMBER: "CAST or TRY_CAST to a number: BigQuery parses strings with GoogleSQL rules, so a value such as '12.5' is rejected for an integer target. Check the BIGQUERY entry.",
  CAST_BOOL_TO_STRING: "CAST or TRY_CAST to STRING of a value whose type kcmd cannot see: BigQuery formats a BOOLEAN as lowercase 'true' or 'false'. If the value is a BOOLEAN, wrap the inner CAST or SAFE_CAST in UPPER(...) in the BIGQUERY entry, keeping any surrounding SUBSTRING(..., 1, n).",
  CAST_DECIMAL_TO_STRING: 'CAST or TRY_CAST to STRING: BigQuery drops trailing zeros after the decimal point for exact numeric values, whereas ANSI SQL:2003 keeps the scale. Check the BIGQUERY entry.',
  EXTRACT_SECOND: "EXTRACT(SECOND) and DATE_PART('second'): BigQuery gives whole seconds, where the source keeps the fraction; check the BIGQUERY entry.",
  PERCENTILE: "MEDIAN, PERCENTILE_CONT and PERCENTILE_DISC without OVER: BigQuery's APPROX_QUANTILES gives an approximate value, where the source gives the exact one; check the BIGQUERY entry.",
  NULLIF_PROMOTE: "NULLIF with temporal arguments: BigQuery can promote the result type to match the second argument, whereas ANSI SQL:2003 keeps the first argument's type. Check the BIGQUERY entry.",
  TIMESTAMP_UTC: 'TIMESTAMP: BigQuery stores TIMESTAMP as an instant in time and uses the session time zone (UTC by default) for translated literals and typed conversions. ANSI SQL:2003 TIMESTAMP has no time zone. Check the BIGQUERY entry.',
  MOD_FLOAT: 'MOD or %: BigQuery rejects FLOAT64 operands. Check the BIGQUERY entry if either operand is a floating-point value.',
  SHORT_PART_DATE: 'Date part shorter than DAY: BigQuery rejects a part shorter than DAY on a DATE value. Check the BIGQUERY entry if an unseen operand is a DATE.',
  BIGQUERY_COMPARE_DATE: 'Comparison with a DATE or DATETIME of a value whose type kcmd cannot see: the BIGQUERY entry casts non-DATETIME operands to DATETIME, reading a TIMESTAMP column at its wall-clock time in the session time zone (UTC by default). Check the BIGQUERY entry.',
  BIGQUERY_DATEDIFF: 'DATEDIFF with a value whose type kcmd cannot see: BigQuery rejects incompatible operand types or TIME operands, and reads a TIMESTAMP in the session time zone (UTC by default) when casting to DATE or truncating. Check the BIGQUERY entry.',
  BIGQUERY_DATEADD_LONG: "DATEADD by WEEK or longer of a value whose type kcmd cannot see: BigQuery's DATE_ADD rejects a TIMESTAMP operand for parts longer than DAY. Check the BIGQUERY entry.",
};

const SPANNER_TIMESTAMP_UTC = "TIMESTAMP: Spanner stores TIMESTAMP as an instant in time. Translated literals and visibly typed conversions pass 'UTC', whereas casts of unseen columns use the database's default time zone. ANSI SQL:2003 TIMESTAMP has no time zone. Check the SPANNER entry.";
const SPANNER_OWN_REMINDERS: Record<string, string> = {
  TIMESTAMP_UTC: SPANNER_TIMESTAMP_UTC,
  SPANNER_TIMESTAMP_UTC,
  SPANNER_DATE_TRUNC: "DATE_TRUNC by DAY or a longer part of a value whose type kcmd cannot see: Spanner's DATE_TRUNC takes only a DATE, so the SPANNER entry assumes the value is one; if it is a TIMESTAMP, write TIMESTAMP_TRUNC(value, part, 'UTC') in the SPANNER entry instead.",
  SPANNER_DATEADD_DAYS: "DATEADD by DAY or WEEK of a value whose type kcmd cannot see: Spanner's DATE_ADD takes only a DATE, so the SPANNER entry assumes the value is one; if it is a TIMESTAMP, write TIMESTAMP_ADD(value, INTERVAL n DAY) in the SPANNER entry instead, with a week as 7 days.",
  SPANNER_DATEADD_MONTHS: "DATEADD by MONTH, QUARTER or YEAR of a value whose type kcmd cannot see: Spanner's DATE_ADD takes only a DATE, so the SPANNER entry assumes the value is one; if it is a TIMESTAMP, Spanner's TIMESTAMP_ADD takes no part longer than DAY, so write the SPANNER entry yourself, for example DATE_ADD(DATE(value, 'UTC'), INTERVAL n MONTH) where a date is enough.",
  SPANNER_EXTRACT: "EXTRACT by DAY or a longer part of a value whose type kcmd cannot see: the SPANNER entry reads the value as a DATE; if it is a TIMESTAMP, write EXTRACT(part FROM value AT TIME ZONE 'UTC') in the SPANNER entry instead, since Spanner otherwise reads a TIMESTAMP in the database's default time zone.",
  SPANNER_CAST_DATE: "CAST to DATE of a value whose type kcmd cannot see: if the value is a TIMESTAMP, Spanner's CAST reads it in the database's default time zone; write DATE(value, 'UTC') in the SPANNER entry instead.",
  SPANNER_CAST_TIMESTAMP: "CAST to TIMESTAMP of a value whose type kcmd cannot see: if the value is a DATE, or a text without a time zone, Spanner's CAST reads it in the database's default time zone; write TIMESTAMP(value, 'UTC') in the SPANNER entry instead.",
  SPANNER_CAST_STRING: "CAST or TRY_CAST to STRING of a value whose type kcmd cannot see: if the value is a TIMESTAMP, Spanner's CAST formats it in the database's default time zone. Replace the inner CAST with STRING(value, 'UTC'), or SAFE_CAST with SAFE.STRING(value, 'UTC'), in the SPANNER entry, keeping any surrounding SUBSTRING(..., 1, n).",
  SPANNER_TO_CHAR: "TO_CHAR of a value whose type kcmd cannot see: the SPANNER entry casts the value to TIMESTAMP and formats it in the database's default time zone; if it is a DATE, write FORMAT_DATE(format, value), or if it is a TIMESTAMP, write FORMAT_TIMESTAMP(format, value, 'UTC') in the SPANNER entry instead.",
  SPANNER_COMPARE_DATE: "Comparison of a value whose type kcmd cannot see with a DATE: the SPANNER entry reads the value as a DATE, as TIMESTAMP(value, 'UTC'); if it is a TIMESTAMP, or a text that names its time zone, write CAST(value AS TIMESTAMP) in the SPANNER entry instead.",
};

const spReminder = (k: string): string => SPANNER_OWN_REMINDERS[k] ??
    REMINDER[k as keyof typeof REMINDER].replaceAll('BigQuery', 'Spanner').replaceAll('BIGQUERY', 'SPANNER');

// An OSSIE_SQL_2026 text, then its BigQuery SQL and its reminders, or the
// message for a text kcmd does not translate. The texts read the columns x,
// y and n (INT64), amount (FLOAT64), s, p and region (STRING), d (DATE), ts
// (TIMESTAMP), b (BOOL) and range (INT64) of a table named orders. Any other
// column is an INT64.
type Row = [string, string, ...(keyof typeof REMINDER)[]];

const ROWS: Row[] = [
  // Operators, predicates, CASE, literals and names.
  ['-x + +y * (n - 1) / 2', '-x + +y * (n - 1) / 2'],
  ['x % 2 = 1 OR NOT b AND x <> y', 'MOD(x, 2) = 1 OR NOT b AND x <> y', 'MOD_FLOAT'],
  ['x <= y AND x >= y AND (x < y OR x > y)', 'x <= y AND x >= y AND (x < y OR x > y)'],
  ['- -x', '- -x'],
  ['NOT s LIKE \'a%\' AND NOT x IN (1) AND NOT NOT b', 'NOT (s LIKE \'a%\') AND NOT (x IN (1)) AND NOT (NOT b)'],
  ['s || \'-\' || s', 's || \'-\' || s'],
  ['x BETWEEN 1 AND 3 AND x NOT BETWEEN y AND n', 'x BETWEEN 1 AND 3 AND x NOT BETWEEN y AND n'],
  ['x IN (1, 2) AND x NOT IN (3)', 'x IN (1, 2) AND x NOT IN (3)'],
  ['s LIKE \'a%\' AND s NOT LIKE p', 's LIKE \'a%\' AND s NOT LIKE REPLACE(p, \'\\\\\', \'\\\\\\\\\')'],
  ['s ILIKE \'A%\' OR s NOT ILIKE p', 'LOWER(s) LIKE LOWER(\'A%\') OR LOWER(s) NOT LIKE LOWER(REPLACE(p, \'\\\\\', \'\\\\\\\\\'))'],
  ['s IS NULL OR s IS NOT NULL', 's IS NULL OR s IS NOT NULL'],
  ['x IS DISTINCT FROM y AND x IS NOT DISTINCT FROM n', 'x IS DISTINCT FROM y AND x IS NOT DISTINCT FROM n'],
  ['CASE WHEN x > 1 THEN \'a\' WHEN x > 0 THEN \'b\' ELSE \'c\' END', 'CASE WHEN x > 1 THEN \'a\' WHEN x > 0 THEN \'b\' ELSE \'c\' END'],
  ['CASE x WHEN 1 THEN \'one\' END', 'CASE x WHEN 1 THEN \'one\' END'],
  ['1.5 + .5 + 1e3 + amount', 'NUMERIC \'1.5\' + NUMERIC \'.5\' + CAST(1e3 AS FLOAT64) + amount'],
  ['\'it\'\'s\' || \'a\\b\'', '\'it\\\'s\' || \'a\\\\b\''],
  ['"Amount" + range + orders.x', '`Amount` + `range` + orders.x'],
  ['COUNT(date.date_key) + COUNT(current_datetime)', 'COUNT(`date`.date_key) + COUNT(`current_datetime`)'],
  ['DATE \'2024-01-15\' < CURRENT_DATE', 'DATE \'2024-01-15\' < CURRENT_DATE()'],
  ['TIME \'10:30:00\' < CURRENT_TIME()', 'TIME \'10:30:00\' < CURRENT_TIME()'],
  ['TIMESTAMP_NTZ \'2024-01-15 10:30:00\'', 'DATETIME \'2024-01-15 10:30:00\''],
  ['SUM(x) -- total', 'SUM(x) /* total */'],
  ['SUM(x) -- a /* b */', 'SUM(x) /* a / * b * / */'],

  // Casts.
  ['CAST(x AS INTEGER) + CAST(x AS INT) + CAST(x AS BIGINT)', 'CAST(x AS INT64) + CAST(x AS INT64) + CAST(x AS INT64)', 'CAST_STRING_TO_NUMBER'],
  ['CAST(amount AS DECIMAL) + CAST(amount AS NUMERIC(10, 2)) + CAST(x AS FLOAT) + TRY_CAST(s AS DOUBLE)',
   'ROUND(CAST(amount AS NUMERIC)) + CAST(amount AS NUMERIC(10, 2)) + CAST(x AS FLOAT64) + SAFE_CAST(s AS FLOAT64)', 'CAST_STRING_TO_NUMBER'],
  ['CAST(x AS VARCHAR) || CAST(b AS STRING)', 'CAST(x AS STRING) || CAST(b AS STRING)', 'CAST_BOOL_TO_STRING', 'CAST_DECIMAL_TO_STRING'],
  ['CAST(s AS BOOLEAN)', 'CAST(s AS BOOL)'],
  ['CAST(s AS DATE)', 'CAST(s AS DATE)'],
  ['CAST(s AS TIME)', 'CAST(s AS TIME)'],
  ['CAST(s AS TIMESTAMP_NTZ)', 'CAST(s AS DATETIME)'],
  ['CAST(amount AS DECIMAL(38, 2)) + CAST(s AS NUMERIC(30))', 'CAST(amount AS BIGNUMERIC(38, 2)) + CAST(s AS BIGNUMERIC(30))', 'CAST_STRING_TO_NUMBER'],
  ['TRY_CAST(s AS DECIMAL(4, 0))', 'kcmd does not translate TRY_CAST to DECIMAL(4, 0)'],
  ['CAST(amount AS DECIMAL(80, 2))', 'kcmd does not translate CAST to DECIMAL(80, 2)'],
  ['CAST(x AS VARCHAR(1.5))', 'kcmd does not translate CAST to VARCHAR(1.5)'],

  // Aggregates.
  ['SUM(x) + COUNT(x) + COUNT(*) + AVG(x) + MIN(x) + MAX(x)', 'SUM(x) + COUNT(x) + COUNT(*) + AVG(x) + MIN(x) + MAX(x)'],
  ['STDDEV(x) + STDDEV_POP(x) + STDDEV_SAMP(x) + VARIANCE(x) + VAR_POP(x) + VAR_SAMP(x) + APPROX_COUNT_DISTINCT(x)',
   'STDDEV(x) + STDDEV_POP(x) + STDDEV_SAMP(x) + VARIANCE(x) + VAR_POP(x) + VAR_SAMP(x) + APPROX_COUNT_DISTINCT(x)'],
  ['COUNT(DISTINCT x) + SUM(DISTINCT x)', 'COUNT(DISTINCT x) + SUM(DISTINCT x)'],
  ['SUM(x) FILTER (WHERE b) + COUNT(*) FILTER (WHERE b) + COUNT(DISTINCT x) FILTER (WHERE b)',
   'SUM(IF(b, x, NULL)) + COUNT(IF(b, 1, NULL)) + COUNT(DISTINCT IF(b, x, NULL))'],
  ['MEDIAN(x)', 'APPROX_QUANTILES(x, 100)[OFFSET(50)]', 'PERCENTILE'],
  ['PERCENTILE_DISC(0.975) WITHIN GROUP (ORDER BY x)', 'APPROX_QUANTILES(x, 1000)[OFFSET(975)]', 'PERCENTILE'],
  ['APPROX_PERCENTILE(x, 0.5)', 'APPROX_QUANTILES(x, 100)[OFFSET(50)]'],
  ['PERCENTILE_CONT(125E-3) WITHIN GROUP (ORDER BY x)', 'APPROX_QUANTILES(x, 1000)[OFFSET(125)]', 'PERCENTILE'],
  ['MEDIAN(x) OVER (PARTITION BY region)', 'PERCENTILE_CONT(x, 0.5) OVER (PARTITION BY region)'],
  ['PERCENTILE_CONT(1 / 4) WITHIN GROUP (ORDER BY x) OVER ()', 'PERCENTILE_CONT(x, 0.25) OVER ()'],
  ['PERCENTILE_DISC(0.5) WITHIN GROUP (ORDER BY x) OVER ()', 'PERCENTILE_DISC(x, 0.5) OVER ()'],

  // Window functions, with the NULL placement Ossie requires.
  ['ROW_NUMBER() OVER (ORDER BY x) + RANK() OVER (ORDER BY x DESC)',
   'ROW_NUMBER() OVER (ORDER BY x NULLS LAST) + RANK() OVER (ORDER BY x DESC NULLS FIRST)'],
  ['DENSE_RANK() OVER (ORDER BY x ASC) + PERCENT_RANK() OVER (ORDER BY x NULLS FIRST) + CUME_DIST() OVER (ORDER BY x DESC NULLS LAST)',
   'DENSE_RANK() OVER (ORDER BY x ASC NULLS LAST) + PERCENT_RANK() OVER (ORDER BY x NULLS FIRST) + CUME_DIST() OVER (ORDER BY x DESC NULLS LAST)'],
  ['LAG(x) OVER (PARTITION BY region ORDER BY x) + LEAD(x, 2, 0) OVER (ORDER BY x)',
   'LAG(x) OVER (PARTITION BY region ORDER BY x NULLS LAST) + LEAD(x, 2, 0) OVER (ORDER BY x NULLS LAST)'],
  ['SUM(x) OVER (ORDER BY x ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)',
   'SUM(x) OVER (ORDER BY x NULLS LAST ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)'],
  ['SUM(x) OVER (ORDER BY x)', 'SUM(x) OVER (ORDER BY x IS NULL, x)'],
  ['FIRST_VALUE(x) OVER (ORDER BY x + 1 DESC RANGE UNBOUNDED PRECEDING)',
   'FIRST_VALUE(x) OVER (ORDER BY x + 1 IS NULL DESC, x + 1 DESC RANGE UNBOUNDED PRECEDING)'],
  ['LAST_VALUE(x) OVER (ORDER BY x NULLS FIRST RANGE BETWEEN 1 PRECEDING AND 1 FOLLOWING)',
   'LAST_VALUE(x) OVER (ORDER BY x NULLS FIRST RANGE BETWEEN 1 PRECEDING AND 1 FOLLOWING)'],
  ['SUM(x) OVER (ORDER BY x RANGE BETWEEN 1 PRECEDING AND CURRENT ROW)',
   'kcmd does not translate a RANGE frame with an offset, where BigQuery cannot put NULL last after ASC'],

  // Window forms BigQuery refuses.
  ['MEDIAN(x) OVER (ORDER BY x)', 'kcmd does not translate MEDIAN over a window with ORDER BY or a frame'],
  ['MEDIAN(DISTINCT x) OVER ()', 'kcmd does not translate MEDIAN with DISTINCT and OVER'],
  ['STDDEV(DISTINCT x) OVER (PARTITION BY region)', 'kcmd does not translate STDDEV with DISTINCT and OVER'],
  ['COUNT(DISTINCT x) OVER (ORDER BY x)', 'kcmd does not translate COUNT with DISTINCT over a window with ORDER BY or a frame'],
  ['APPROX_COUNT_DISTINCT(x) OVER (PARTITION BY region)', 'kcmd does not translate APPROX_COUNT_DISTINCT with OVER'],
  ['ROW_NUMBER()', 'kcmd does not translate ROW_NUMBER without OVER'],
  ['RANK() OVER (ORDER BY x ROWS UNBOUNDED PRECEDING)', 'kcmd does not translate RANK with a frame'],

  // Constant folding where BigQuery takes only a literal.
  ['LAG(x, 1 + 1) OVER (ORDER BY x)', 'LAG(x, 2) OVER (ORDER BY x NULLS LAST)'],
  ['NTILE(CAST(2.4 AS INTEGER)) OVER (ORDER BY x)', 'NTILE(2) OVER (ORDER BY x NULLS LAST)'],
  ['APPROX_PERCENTILE(x, CAST(0.25 AS DECIMAL))', 'APPROX_QUANTILES(x, 100)[OFFSET(0)]'],
  ['NTH_VALUE(x, ABS(-2)) OVER (ORDER BY x ROWS BETWEEN (1 + 1) PRECEDING AND CURRENT ROW)',
   'NTH_VALUE(x, 2) OVER (ORDER BY x NULLS LAST ROWS BETWEEN 2 PRECEDING AND CURRENT ROW)'],
  ['LAG(x, n) OVER (ORDER BY x)', 'kcmd does not translate LAG with the offset n, since BigQuery takes only a literal INT64 of 0 or more there'],
  ['LAG(x, 1e2) OVER (ORDER BY x) + SUM(x) OVER (ORDER BY x NULLS FIRST RANGE BETWEEN 1e2 PRECEDING AND CURRENT ROW)',
   'LAG(x, 100) OVER (ORDER BY x NULLS LAST) + SUM(x) OVER (ORDER BY x NULLS FIRST RANGE BETWEEN 100 PRECEDING AND CURRENT ROW)'],
  ['LAG(x, 1 / 2) OVER (ORDER BY x)', 'kcmd does not translate LAG with the offset 1 / 2, since BigQuery takes only a literal INT64 of 0 or more there'],
  ['NTILE(0) OVER (ORDER BY x)', 'kcmd does not translate NTILE with the count 0, since BigQuery takes only a literal INT64 of 1 or more there'],
  ['SUM(x) OVER (ORDER BY x ROWS (2 - 5) PRECEDING)',
   'kcmd does not translate the frame offset (2 - 5), since BigQuery takes only a literal INT64 of 0 or more there'],
  ['SUM(x) OVER (ORDER BY CAST(x AS INTEGER) NULLS FIRST RANGE BETWEEN 1.5 PRECEDING AND CURRENT ROW)',
   'kcmd does not translate the frame offset 1.5, since BigQuery takes only a literal INT64 of 0 or more there'],
  ['SUM(x) OVER (ORDER BY CAST(ts AS DATE) NULLS FIRST RANGE BETWEEN 1 PRECEDING AND CURRENT ROW)',
   'kcmd does not translate the frame offset 1, since BigQuery takes no RANGE offset beside an ORDER BY value of type DATE'],
  ['LAG(x, 1234567890123456789) OVER (ORDER BY x) + x - 1234567890123456789',
   'LAG(x, 1234567890123456789) OVER (ORDER BY x NULLS LAST) + x - 1234567890123456789'],
  ['SUM(x) OVER (ORDER BY x ROWS BETWEEN 2 * 3 % 4 PRECEDING AND CURRENT ROW)',
   'SUM(x) OVER (ORDER BY x NULLS LAST ROWS BETWEEN 2 PRECEDING AND CURRENT ROW)'],
  ['NTILE(FLOOR(2.5) * CEIL(1.5) * CEILING(0.5) + POWER(2, 3) - GREATEST(1, 2) * LEAST(3, 4)) OVER (ORDER BY x)',
   'NTILE(6) OVER (ORDER BY x NULLS LAST)'],
  ['PERCENTILE_CONT(ROUND(0.125, 2)) WITHIN GROUP (ORDER BY x) OVER () + PERCENTILE_DISC(TRUNC(0.129, 2) + TRUNCATE(0.051, 2)) WITHIN GROUP (ORDER BY x) OVER ()',
   'PERCENTILE_CONT(x, 0.13) OVER () + PERCENTILE_DISC(x, 0.17) OVER ()'],
  ['LAG(x, CAST(1.5 AS INT) + CAST(0.4 AS BIGINT) + CAST(0.5 AS FLOAT) * CAST(2 AS DOUBLE)) OVER (ORDER BY x)',
   'LAG(x, 3) OVER (ORDER BY x NULLS LAST)'],
  ['APPROX_PERCENTILE(x, CAST(0.256 AS NUMERIC(3, 2)))', 'APPROX_QUANTILES(x, 100)[OFFSET(26)]'],
  ['LAG(x, CASE WHEN 2 < 1 OR 1 >= 2 THEN 1 WHEN 1 = 1 AND 1 <> 2 AND 1 <= 1 AND NOT 1 > 2 THEN 2 END) OVER (ORDER BY x)',
   'LAG(x, 2) OVER (ORDER BY x NULLS LAST)'],
  ['NTILE(CASE 2 WHEN 1 THEN 1 WHEN 2 THEN 4 END) OVER (ORDER BY x)', 'NTILE(4) OVER (ORDER BY x NULLS LAST)'],
  ['LEAD(x, CASE WHEN TRUE AND NULL THEN 1 WHEN NULL IS NULL AND 1 IS NOT NULL THEN 2 END) OVER (ORDER BY x)',
   'LEAD(x, 2) OVER (ORDER BY x NULLS LAST)'],
  ['LAG(x, IF(1 < 2, 1, 0) + IFF(1 > 2, 0, 1)) OVER (ORDER BY x)', 'LAG(x, 2) OVER (ORDER BY x NULLS LAST)'],
  ['NTILE(COALESCE(NULLIF(2, 2), 1 + NULL, CAST(NULL AS INTEGER), NULLIF(3, 2))) OVER (ORDER BY x)',
   'NTILE(3) OVER (ORDER BY x NULLS LAST)'],
  ['LAG(x, CAST(2 AS VARCHAR)) OVER (ORDER BY x)',
   'kcmd does not translate LAG with the offset CAST(2 AS VARCHAR), since BigQuery takes only a literal INT64 of 0 or more there'],
  ['LAG(x, ABS(CAST(n AS INTEGER))) OVER (ORDER BY x)',
   'kcmd does not translate LAG with the offset ABS(CAST(n AS INTEGER)), since BigQuery takes only a literal INT64 of 0 or more there'],
  ['LAG(x, COUNT(*)) OVER (ORDER BY x)',
   'kcmd does not translate LAG with the offset COUNT(*), since BigQuery takes only a literal INT64 of 0 or more there'],

  // Date and time functions.
  ['YEAR(d) + QUARTER(d) + MONTH(d) + DAY(d) + DAYOFYEAR(d)',
   'EXTRACT(YEAR FROM d) + EXTRACT(QUARTER FROM d) + EXTRACT(MONTH FROM d) + EXTRACT(DAY FROM d) + EXTRACT(DAYOFYEAR FROM d)'],
  ['HOUR(ts) + MINUTE(ts) + SECOND(ts)', 'EXTRACT(HOUR FROM ts) + EXTRACT(MINUTE FROM ts) + EXTRACT(SECOND FROM ts)', 'SHORT_PART_DATE'],
  ['EXTRACT(week FROM d) + EXTRACT(MILLISECOND FROM ts)', 'EXTRACT(ISOWEEK FROM d) + EXTRACT(MILLISECOND FROM ts)', 'SHORT_PART_DATE'],
  ['DATE_PART(\'year\', d) + DATE_PART(dayofweek, d)', 'EXTRACT(YEAR FROM d) + (MOD(EXTRACT(DAYOFWEEK FROM d) + 5, 7) + 1)'],
  ['DATE_TRUNC(\'month\', d) < DATE_TRUNC(week, d)', 'DATE_TRUNC(d, MONTH) < DATE_TRUNC(d, ISOWEEK)'],
  ['DATEADD(day, -7, d) < DATEADD(\'week\', 1, d)', 'DATE_ADD(d, INTERVAL -7 DAY) < DATE_ADD(d, INTERVAL 1 WEEK)', 'BIGQUERY_DATEADD_LONG'],
  ['DATEDIFF(day, d, d) + DATEDIFF(week, d, d)',
   'DATE_DIFF(DATE_TRUNC(d, DAY), DATE_TRUNC(d, DAY), DAY) + DATE_DIFF(CAST(d AS DATE), CAST(d AS DATE), ISOWEEK)', 'BIGQUERY_DATEDIFF'],
  ['TO_DATE(s) < CURRENT_DATE', 'CAST(s AS DATE) < CURRENT_DATE()'],
  ['TO_TIMESTAMP(s) < CURRENT_TIMESTAMP', 'CAST(s AS TIMESTAMP) < CURRENT_TIMESTAMP()', 'TIMESTAMP_UTC'],
  ['TO_CHAR(d, \'YYYY-MM-DD\') || TO_CHAR(ts, \'DD Mon YYYY HH24:MI\')',
   'FORMAT_DATE(\'%Y-%m-%d\', d) || FORMAT_TIMESTAMP(\'%d %b %Y %H:%M\', ts)'],
  ['TO_DATE(s, \'YYYY-MM-DD\')', 'PARSE_DATE(\'%Y-%m-%d\', s)'],
  ['TO_DATE(s, \'YYYY-MM-DD HH24:MI:SS\')', 'DATE(PARSE_DATETIME(\'%Y-%m-%d %H:%M:%S\', s))'],
  ['TO_TIMESTAMP(s, \'YYYY-MM-DD"T"HH24:MI:SS\')', 'PARSE_TIMESTAMP(\'%Y-%m-%dT%H:%M:%S\', s)', 'TIMESTAMP_UTC'],

  // String functions.
  ['CONCAT(LOWER(s), UPPER(s), TRIM(s), LTRIM(s), RTRIM(s), LEFT(s, 1), RIGHT(s, 1))',
   'CONCAT(LOWER(s), UPPER(s), TRIM(s), LTRIM(s), RTRIM(s), LEFT(s, 1), RIGHT(s, 1))'],
  ['REPLACE(s, \'a\', \'b\') || REGEXP_REPLACE(s, \'a+\', \'b\') || SUBSTRING(s, 2) || SUBSTRING(s, 2, 1)',
   'REPLACE(s, \'a\', \'b\') || REGEXP_REPLACE(s, \'a+\', \'b\') || SUBSTRING(s, 2) || SUBSTRING(s, 2, 1)'],
  ['LENGTH(s) + POSITION(\'a\' IN s) + CHARINDEX(\'a\', s) + REGEXP_COUNT(s, \'a\')',
   'LENGTH(s) + STRPOS(s, \'a\') + STRPOS(s, \'a\') + ARRAY_LENGTH(REGEXP_EXTRACT_ALL(s, \'a\'))'],
  ['CONTAINS(s, \'a\') AND STARTSWITH(s, \'a\') AND ENDSWITH(s, \'a\') AND REGEXP_LIKE(s, \'a\')',
   '(STRPOS(s, \'a\') > 0) AND STARTS_WITH(s, \'a\') AND ENDS_WITH(s, \'a\') AND REGEXP_CONTAINS(s, \'a\')', 'REGEXP_LIKE'],
  ['REGEXP_EXTRACT(s, \'(?:a)b\')', 'REGEXP_EXTRACT(s, \'(?:a)b\')'],

  // Numeric functions.
  ['ABS(x) + FLOOR(amount) + CEIL(amount) + CEILING(amount) + SIGN(x) + SQRT(x) + EXP(x) + LN(x) + LOG10(x)',
   'ABS(x) + FLOOR(amount) + CEIL(amount) + CEILING(amount) + SIGN(x) + SQRT(x) + EXP(x) + LN(x) + LOG10(x)'],
  ['SIN(x) + COS(x) + TAN(x) + ASIN(x) + ACOS(x) + ATAN(x) + ATAN2(x, y) + POWER(x, 2) + MOD(x, 2)',
   'SIN(x) + COS(x) + TAN(x) + ASIN(x) + ACOS(x) + ATAN(x) + ATAN2(x, y) + POWER(x, 2) + MOD(x, 2)', 'MOD_FLOAT'],
  ['ROUND(amount) + ROUND(amount, 1) + TRUNC(amount, 1) + TRUNCATE(amount, 1) + LOG(2, x)',
   'ROUND(amount) + ROUND(amount, 1) + TRUNC(amount, 1) + TRUNC(amount, 1) + LOG(x, 2)'],
  ['PI() + RADIANS(x + 1) + DEGREES(x)', 'ACOS(-1) + ((x + 1) * ACOS(-1) / 180) + (x * 180 / ACOS(-1))'],
  ['GREATEST(x, y, 1) + LEAST(x, y)', 'GREATEST(x, y, 1) + LEAST(x, y)'],

  // Conditional functions.
  ['IF(b, x, y) + IFF(b, x, y) + NULLIF(x, 0) + COALESCE(x, y, 0) + IFNULL(x, 0) + NVL(x, 0)',
   'IF(b, x, y) + IF(b, x, y) + NULLIF(x, 0) + COALESCE(x, y, 0) + IFNULL(x, 0) + IFNULL(x, 0)'],
  ['NVL2(x, y, 0) + NVL2(x > 1, 1, 0) + ZEROIFNULL(x) + NULLIFZERO(x)',
   'IF(x IS NULL, 0, y) + IF((x > 1) IS NULL, 0, 1) + IFNULL(x, 0) + NULLIF(x, 0)'],

  // A cast to TIMESTAMP beside a visible TIMESTAMP, and to DATETIME beside a
  // visible DATE and a column.
  ['ts >= DATE \'2024-01-01\' AND ts IN (CURRENT_DATE)',
   'CAST(ts AS DATETIME) >= CAST(DATE \'2024-01-01\' AS DATETIME) AND CAST(ts AS DATETIME) IN (CAST(CURRENT_DATE() AS DATETIME))', 'BIGQUERY_COMPARE_DATE'],
  ['ts BETWEEN DATE \'2024-01-01\' AND DATE \'2024-12-31\'',
   'CAST(ts AS DATETIME) BETWEEN CAST(DATE \'2024-01-01\' AS DATETIME) AND CAST(DATE \'2024-12-31\' AS DATETIME)', 'BIGQUERY_COMPARE_DATE'],
  ['CASE ts WHEN DATE \'2024-01-01\' THEN 1 ELSE 0 END',
   'CASE CAST(ts AS DATETIME) WHEN CAST(DATE \'2024-01-01\' AS DATETIME) THEN 1 ELSE 0 END', 'BIGQUERY_COMPARE_DATE'],
  ['CURRENT_TIMESTAMP > d', 'CURRENT_TIMESTAMP() > CAST(d AS TIMESTAMP)', 'TIMESTAMP_UTC'],
  ['CAST(s AS TIMESTAMP) = TIMESTAMP \'2024-01-01 00:00:00\'', 'CAST(s AS TIMESTAMP) = TIMESTAMP \'2024-01-01 00:00:00\'', 'TIMESTAMP_UTC'],
  ['d BETWEEN DATE \'2024-01-01\' AND CURRENT_TIMESTAMP',
   'CAST(d AS TIMESTAMP) BETWEEN CAST(DATE \'2024-01-01\' AS TIMESTAMP) AND CURRENT_TIMESTAMP()', 'TIMESTAMP_UTC'],
  ['TO_TIMESTAMP(s) IN (d, CURRENT_DATE)', 'CAST(s AS TIMESTAMP) IN (CAST(d AS TIMESTAMP), CAST(CURRENT_DATE() AS TIMESTAMP))', 'TIMESTAMP_UTC'],
  ['COALESCE(d, CURRENT_TIMESTAMP)', 'COALESCE(CAST(d AS TIMESTAMP), CURRENT_TIMESTAMP())', 'TIMESTAMP_UTC'],
  ['CASE WHEN b THEN d ELSE CURRENT_TIMESTAMP END', 'CASE WHEN b THEN CAST(d AS TIMESTAMP) ELSE CURRENT_TIMESTAMP() END', 'TIMESTAMP_UTC'],
  ['CASE CURRENT_TIMESTAMP WHEN d THEN 1 END', 'CASE CURRENT_TIMESTAMP() WHEN CAST(d AS TIMESTAMP) THEN 1 END', 'TIMESTAMP_UTC'],
  ['IF(b, d, CURRENT_TIMESTAMP)', 'IF(b, CAST(d AS TIMESTAMP), CURRENT_TIMESTAMP())', 'TIMESTAMP_UTC'],
  ['NULLIF(d, CURRENT_TIMESTAMP)', 'NULLIF(CAST(d AS TIMESTAMP), CURRENT_TIMESTAMP())', 'NULLIF_PROMOTE', 'TIMESTAMP_UTC'],
  ['GREATEST(d, CURRENT_TIMESTAMP) < LEAST(ts, CURRENT_TIMESTAMP)',
   'GREATEST(CAST(d AS TIMESTAMP), CURRENT_TIMESTAMP()) < LEAST(CAST(ts AS TIMESTAMP), CURRENT_TIMESTAMP())', 'TIMESTAMP_UTC'],
  ['DATEDIFF(day, d, DATE_TRUNC(\'day\', CURRENT_TIMESTAMP)) + DATEDIFF(day, d, DATEADD(day, -7, CURRENT_TIMESTAMP))',
   'DATE_DIFF(DATE_TRUNC(DATE_TRUNC(CURRENT_TIMESTAMP(), DAY), DAY), DATE_TRUNC(CAST(d AS TIMESTAMP), DAY), DAY) + DATE_DIFF(DATE_TRUNC(DATE_ADD(CURRENT_TIMESTAMP(), INTERVAL -7 DAY), DAY), DATE_TRUNC(CAST(d AS TIMESTAMP), DAY), DAY)', 'BIGQUERY_DATEDIFF', 'TIMESTAMP_UTC'],
  ['DATEDIFF(month, d, CURRENT_TIMESTAMP)',
   'DATE_DIFF(CAST(CURRENT_TIMESTAMP() AS DATE), CAST(d AS DATE), MONTH)', 'BIGQUERY_DATEDIFF', 'TIMESTAMP_UTC'],
  ['DATEADD(week, -1, CURRENT_TIMESTAMP)',
   'kcmd does not translate DATEADD with part \'week\' of a TIMESTAMP, since BigQuery takes no part longer than DAY there'],
  ['DATEADD(month, -1, DATE_TRUNC(\'month\', CURRENT_TIMESTAMP))',
   'kcmd does not translate DATEADD with part \'month\' of a TIMESTAMP, since BigQuery takes no part longer than DAY there'],
  ['DATE_TRUNC(\'hour\', CURRENT_DATE)',
   'kcmd does not translate DATE_TRUNC with part \'hour\' of a DATE, since BigQuery takes no part shorter than DAY there'],
  ['DATEADD(hour, 1, DATE_TRUNC(\'day\', CURRENT_DATE))',
   'kcmd does not translate DATEADD with part \'hour\' of a DATE, since BigQuery takes no part shorter than DAY there'],
  ['EXTRACT(HOUR FROM CURRENT_DATE)',
   'kcmd does not translate EXTRACT with part \'HOUR\' of a DATE, since BigQuery takes no part shorter than DAY there'],
  ['GREATEST(COALESCE(d, CURRENT_TIMESTAMP), CURRENT_DATE)',
   'GREATEST(COALESCE(CAST(d AS TIMESTAMP), CURRENT_TIMESTAMP()), CAST(CURRENT_DATE() AS TIMESTAMP))', 'TIMESTAMP_UTC'],
  ['CASE WHEN b THEN CURRENT_TIMESTAMP END > d', 'CASE WHEN b THEN CURRENT_TIMESTAMP() END > CAST(d AS TIMESTAMP)', 'TIMESTAMP_UTC'],

  // A typed NULL where BigQuery refuses a literal NULL.
  ['x + NULL - (NULL) * 2', 'x + CAST(NULL AS INT64) - CAST(NULL AS INT64) * 2'],
  ['-NULL', '-CAST(NULL AS INT64)'],
  ['NULL || s', 'CAST(NULL AS STRING) || s'],
  ['s LIKE NULL', 's LIKE CAST(NULL AS STRING)'],
  ['NOT NULL', 'NOT CAST(NULL AS BOOL)'],
  ['DATE \'2024-01-01\' = NULL', 'DATE \'2024-01-01\' = CAST(NULL AS DATE)'],
  ['RADIANS(NULL)', '(CAST(NULL AS INT64) * ACOS(-1) / 180)'],
  ['x = NULL', 'kcmd does not translate = on NULL'],

  // The reminders.
  ['SPLIT_PART(s, \'-\', 2)', 'SPLIT(s, \'-\')[SAFE_ORDINAL(2)]', 'SPLIT_PART'],
  ['SUBSTRING(s, 0, 3)', 'SUBSTRING(s, 1, 2)'],
  ['REGEXP_EXTRACT(s, \'(a)b\')', 'REGEXP_EXTRACT(s, \'(a)b\')', 'REGEXP_EXTRACT'],
  ['REGEXP_EXTRACT(s, \'(?P<y>\\d{4})-\\d\\d\')', 'REGEXP_EXTRACT(s, \'(?P<y>\\\\d{4})-\\\\d\\\\d\')', 'REGEXP_EXTRACT'],
  ['CAST(x AS VARCHAR(3)) || TRY_CAST(s AS STRING(2))', 'SUBSTRING(CAST(x AS STRING), 1, 3) || SUBSTRING(SAFE_CAST(s AS STRING), 1, 2)', 'CAST_BOOL_TO_STRING', 'CAST_DECIMAL_TO_STRING', 'VARCHAR'],
  ['EXTRACT(SECOND FROM ts)', 'EXTRACT(SECOND FROM ts)', 'SHORT_PART_DATE', 'EXTRACT_SECOND'],
  ['DATE_PART(\'second\', ts) + DATE_PART(second, ts)', 'EXTRACT(SECOND FROM ts) + EXTRACT(SECOND FROM ts)', 'SHORT_PART_DATE', 'EXTRACT_SECOND'],

  // Texts kcmd does not translate.
  ['NOW()', 'kcmd does not translate NOW'],
  ['TO_CHAR(d, \'Q\')', 'kcmd does not translate TO_CHAR with \'Q\' in its format, which is not one of Ossie\'s format tokens'],
  ['TO_CHAR(d, s)', 'kcmd does not translate TO_CHAR with a format that is not a literal'],
  ['SUM(x, y)', 'kcmd does not translate SUM with 2 arguments'],
  ['DATEDIFF(day, d)', 'kcmd does not translate DATEDIFF with 2 arguments'],
  ['LOWER(DISTINCT s)', 'kcmd does not translate LOWER with DISTINCT'],
  ['DATE_TRUNC(\'decade\', d)', 'kcmd does not translate DATE_TRUNC with part \'decade\''],
  ['EXTRACT(dow FROM d)', 'kcmd does not translate EXTRACT with part \'dow\''],
  ['CAST(x AS JSON)', 'kcmd does not translate CAST to JSON'],
  ['PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY x DESC)',
   'kcmd does not translate PERCENTILE_CONT without WITHIN GROUP (ORDER BY a value ascending)'],
  ['APPROX_PERCENTILE(x, 0.5) OVER ()', 'kcmd does not translate APPROX_PERCENTILE with OVER'],
  ['APPROX_PERCENTILE(x, 0.123456)', 'kcmd does not translate APPROX_PERCENTILE with a fraction of more than 5 decimal places'],
  ['APPROX_PERCENTILE(x, 95)', 'kcmd does not translate APPROX_PERCENTILE with the fraction 95, since a fraction is at most 1'],
  ['SUM(x', 'kcmd does not translate a text that Ossie\'s grammar does not read: line 1, column 6: expected an operator, \',\' or \')\', found the end of the text'],
];

describe('ossieToBigQuery', () => {
  test.each(ROWS)('%s', (text, expected, ...reminders) => {
    expect(ossieToBigQuery(text)).toEqual(expected.startsWith('kcmd does not translate') ?
        {error: expected} : {sql: expected, reminders: reminders.map(r => REMINDER[r])});
  });

  test('refuses a text that nests deeper than the stack holds', () => {
    expect(ossieToBigQuery(Array(100000).fill('x').join(' + ')))
        .toEqual({error: 'kcmd does not translate a text that nests this deep'});
  });
});

describe('ossieToBigQuery (0.3.0 semantics)', () => {
  const sourceOpts = (shadowed: string[] = [], hasSourceField = false): OssieTranslateOptions => ({
    sourceScope: {
      hasSourceField,
      shadowedField: col => shadowed.find(f => f.toLowerCase() === col.toLowerCase()),
    },
  });
  const aggMetrics: Record<string, {entity: string; metric: string; sql: string; fields: string[]}> = {
    'orders.total': {entity: 'orders', metric: 'total', sql: 'SUM(amount)', fields: ['amount', 'status', 'date']},
    'orders.sku_sum': {entity: 'orders', metric: 'sku_sum', sql: 'SUM(\u017Fku)', fields: ['sku']},
    'Order.total': {entity: 'Order', metric: 'total', sql: 'SUM(amount)', fields: ['amount']},
    'current_date.total': {entity: 'current_date', metric: 'total', sql: 'SUM(amount)', fields: ['amount']},
    'current_time.total': {entity: 'current_time', metric: 'total', sql: 'SUM(amount)', fields: ['amount']},
    'current_timestamp.total': {entity: 'current_timestamp', metric: 'total', sql: 'SUM(amount)', fields: ['amount']},
    'orders.filtered': {entity: 'orders', metric: 'filtered', sql: 'COUNT(*) FILTER (WHERE status = \'paid\')', fields: ['status']},
    'orders.med': {entity: 'orders', metric: 'med', sql: 'MEDIAN(amount)', fields: ['amount']},
    'orders.cnt': {entity: 'orders', metric: 'cnt', sql: 'COUNT(*)', fields: ['amount']},
    'orders.src': {entity: 'orders', metric: 'src', sql: 'SUM(source.gross)', fields: ['amount']},
    'orders.agg_src': {entity: 'orders', metric: 'agg_src', sql: 'AGG(source.rev)', fields: ['amount']},
    'orders.now_m': {entity: 'orders', metric: 'now_m', sql: 'MAX(NOW())', fields: ['amount']},
    'orders.bad_sql': {entity: 'orders', metric: 'bad_sql', sql: 'SUM(', fields: ['amount']},
    'orders.unknown_ref': {entity: 'orders', metric: 'unknown_ref', sql: 'SUM(missing)', fields: ['amount']},
  };
  const aggOpts: OssieTranslateOptions = {
    expandAgg: (e, m) => Object.values(aggMetrics).find(x =>
      declaredName(e.name, e.quoted, [x.entity], 'upper') === x.entity &&
      declaredName(m.name, m.quoted, [x.metric], 'upper') === x.metric),
  };

  type Row03 = [string, OssieTranslateOptions, string, ...(keyof typeof REMINDER)[]];
  const ROWS_03: Row03[] = [
    // ISO DAYOFWEEK (Monday=1..Sunday=7), operator precedence, and no DAYOFWEEK reminder.
    ['EXTRACT(DAYOFWEEK FROM d)', {}, 'MOD(EXTRACT(DAYOFWEEK FROM d) + 5, 7) + 1'],
    ['DATE_PART(\'dayofweek\', d)', {}, 'MOD(EXTRACT(DAYOFWEEK FROM d) + 5, 7) + 1'],
    ['DATE_PART(dayofweek, d)', {}, 'MOD(EXTRACT(DAYOFWEEK FROM d) + 5, 7) + 1'],
    ['EXTRACT(DAYOFWEEK FROM d) * 2', {}, '(MOD(EXTRACT(DAYOFWEEK FROM d) + 5, 7) + 1) * 2'],
    ['10 - DATE_PART(\'dayofweek\', d)', {}, '10 - (MOD(EXTRACT(DAYOFWEEK FROM d) + 5, 7) + 1)'],
    ['-EXTRACT(DAYOFWEEK FROM d)', {}, '-(MOD(EXTRACT(DAYOFWEEK FROM d) + 5, 7) + 1)'],
    ['EXTRACT(SECOND FROM ts)', {}, 'EXTRACT(SECOND FROM ts)', 'SHORT_PART_DATE', 'EXTRACT_SECOND'],
    ['DATE_PART(\'second\', ts)', {}, 'EXTRACT(SECOND FROM ts)', 'SHORT_PART_DATE', 'EXTRACT_SECOND'],

    // DATEDIFF with DATE over long parts and DATE_TRUNC over day/sub-day parts.
    ['DATEDIFF(year, d, d)', {}, 'DATE_DIFF(CAST(d AS DATE), CAST(d AS DATE), YEAR)', 'BIGQUERY_DATEDIFF'],
    ['DATEDIFF(quarter, d, d)', {}, 'DATE_DIFF(CAST(d AS DATE), CAST(d AS DATE), QUARTER)', 'BIGQUERY_DATEDIFF'],
    ['DATEDIFF(month, d, d)', {}, 'DATE_DIFF(CAST(d AS DATE), CAST(d AS DATE), MONTH)', 'BIGQUERY_DATEDIFF'],
    ['DATEDIFF(week, d, d)', {}, 'DATE_DIFF(CAST(d AS DATE), CAST(d AS DATE), ISOWEEK)', 'BIGQUERY_DATEDIFF'],
    ['DATEDIFF(day, d, d)', {}, 'DATE_DIFF(DATE_TRUNC(d, DAY), DATE_TRUNC(d, DAY), DAY)', 'BIGQUERY_DATEDIFF'],
    ['DATEDIFF(hour, ts, ts)', {}, 'DATE_DIFF(DATE_TRUNC(ts, HOUR), DATE_TRUNC(ts, HOUR), HOUR)', 'SHORT_PART_DATE', 'BIGQUERY_DATEDIFF'],
    ['DATEDIFF(minute, ts, ts)', {}, 'DATE_DIFF(DATE_TRUNC(ts, MINUTE), DATE_TRUNC(ts, MINUTE), MINUTE)', 'SHORT_PART_DATE', 'BIGQUERY_DATEDIFF'],
    ['DATEDIFF(second, ts, ts)', {}, 'DATE_DIFF(DATE_TRUNC(ts, SECOND), DATE_TRUNC(ts, SECOND), SECOND)', 'SHORT_PART_DATE', 'BIGQUERY_DATEDIFF'],
    ['DATEDIFF(millisecond, ts, ts)', {},
     'kcmd does not translate DATEDIFF with part \'millisecond\''],
    ['DATEDIFF(day, ts, CURRENT_DATE)', {},
     'DATE_DIFF(DATE_TRUNC(CAST(CURRENT_DATE() AS DATETIME), DAY), DATE_TRUNC(CAST(ts AS DATETIME), DAY), DAY)', 'BIGQUERY_DATEDIFF', 'BIGQUERY_COMPARE_DATE'],
    ['DATEDIFF(hour, d, CURRENT_TIMESTAMP)', {},
     'DATE_DIFF(DATE_TRUNC(CURRENT_TIMESTAMP(), HOUR), DATE_TRUNC(CAST(d AS TIMESTAMP), HOUR), HOUR)', 'BIGQUERY_DATEDIFF', 'TIMESTAMP_UTC'],
    ['DATEDIFF(month, d, CURRENT_TIMESTAMP)', {},
     'DATE_DIFF(CAST(CURRENT_TIMESTAMP() AS DATE), CAST(d AS DATE), MONTH)', 'BIGQUERY_DATEDIFF', 'TIMESTAMP_UTC'],
    ['DATEDIFF(hour, DATE \'2024-01-01\', CURRENT_DATE)', {},
     'kcmd does not translate DATEDIFF with part \'hour\' of a DATE, since BigQuery takes no part shorter than DAY there'],
    ['DATEDIFF(second, DATE \'2024-01-01\', NULL)', {},
     'kcmd does not translate DATEDIFF with part \'second\' of a DATE, since BigQuery takes no part shorter than DAY there'],
    ['DATEDIFF(hour, DATE \'2024-01-01\', TIMESTAMP_NTZ \'2024-01-02 10:00:00\')', {},
     'DATE_DIFF(DATE_TRUNC(DATETIME \'2024-01-02 10:00:00\', HOUR), DATE_TRUNC(CAST(DATE \'2024-01-01\' AS DATETIME), HOUR), HOUR)'],
    ['DATEDIFF(minute, CURRENT_DATE, CAST(created_at AS TIMESTAMP_NTZ))', {},
     'DATE_DIFF(DATE_TRUNC(CAST(created_at AS DATETIME), MINUTE), DATE_TRUNC(CAST(CURRENT_DATE() AS DATETIME), MINUTE), MINUTE)'],
    ['DATEDIFF(day, d, NULL)', {}, 'DATE_DIFF(NULL, DATE_TRUNC(d, DAY), DAY)', 'BIGQUERY_DATEDIFF'],
    ['DATEDIFF(hour, NULL, d)', {}, 'DATE_DIFF(DATE_TRUNC(d, HOUR), NULL, HOUR)', 'SHORT_PART_DATE', 'BIGQUERY_DATEDIFF'],
    ['DATEDIFF(hour, NULL, NULL)', {}, 'DATE_DIFF(NULL, NULL, HOUR)'],
    ['DATEDIFF(day, TIMESTAMP \'2024-01-01 00:00:00\', NULL)', {},
     'DATE_DIFF(CAST(NULL AS TIMESTAMP), DATE_TRUNC(TIMESTAMP \'2024-01-01 00:00:00\', DAY), DAY)', 'TIMESTAMP_UTC'],

    // ROUND, true division `/`, and window ORDER BY without NULLS pinned under 0.3.0.
    ['ROUND(amount, 2) + x / y', {}, 'ROUND(amount, 2) + x / y'],
    ['ROW_NUMBER() OVER (ORDER BY x) + RANK() OVER (ORDER BY x DESC)', {},
     'ROW_NUMBER() OVER (ORDER BY x NULLS LAST) + RANK() OVER (ORDER BY x DESC NULLS FIRST)'],
    ['SUM(x) OVER (ORDER BY x)', {}, 'SUM(x) OVER (ORDER BY x IS NULL, x)'],

    // Entity-scoped metric `source.<column>` rewrite and shadowing refusals.
    ['SUM(source.amount)', sourceOpts(), 'SUM(amount)'],
    ['SUM(SOURCE."Amount") + SUM("SOURCE".range)', sourceOpts(), 'SUM(`Amount`) + SUM(`range`)'],
    ['SUM(source.amount)', sourceOpts(['amount']),
     'kcmd does not translate \'source.amount\', because field \'amount\' shadows column \'amount\''],
    ['SUM(source.amount)', sourceOpts([], true),
     'kcmd does not translate \'source.amount\', because field \'source\' takes precedence over the source qualifier'],
    ['SUM(source.addr.city)', sourceOpts(), 'kcmd does not translate \'source.addr.city\''],
    ['SUM("source".amount)', sourceOpts(), 'kcmd does not translate \'"source".amount\''],
    ['AGG(source.rev)', sourceOpts(), 'kcmd does not translate AGG(source.rev)'],

    // Model-level metric `AGG(E.m)` expansion and refusal cases.
    ['AGG(orders.total)', aggOpts, '(SUM(orders.amount))'],
    ['AGG(ORDERS.TOTAL) / COUNT(DISTINCT customers.id)', aggOpts, '(SUM(orders.amount)) / COUNT(DISTINCT customers.id)'],
    ['AGG("ORDERS"."TOTAL")', aggOpts, '(SUM(orders.amount))'],
    ['AGG("ORDER".total)', aggOpts, '(SUM(`Order`.amount))'],
    ['AGG("CURRENT_DATE".total) + AGG("CURRENT_TIME".total) + AGG("CURRENT_TIMESTAMP".total)', aggOpts,
     '(SUM(`current_date`.amount)) + (SUM(`current_time`.amount)) + (SUM(`current_timestamp`.amount))'],
    ['AGG(orders.filtered)', aggOpts, '(COUNT(IF(orders.status = \'paid\', 1, NULL)))'],
    ['AGG(orders.med)', aggOpts, '(APPROX_QUANTILES(orders.amount, 100)[OFFSET(50)])', 'PERCENTILE'],
    ['AGG(orders.cnt)', aggOpts,
     'kcmd does not translate AGG(orders.cnt), because metric \'orders.cnt\' references no field of \'orders\''],
    ['AGG(orders.src)', aggOpts, 'kcmd does not translate AGG(orders.src) (\'source.gross\')'],
    ['AGG(orders.agg_src)', aggOpts, 'kcmd does not translate AGG(orders.agg_src) (AGG(source.rev))'],
    ['AGG(orders.now_m)', aggOpts, 'kcmd does not translate AGG(orders.now_m) (NOW)'],
    ['AGG(orders.bad_sql)', aggOpts, 'kcmd does not translate AGG(orders.bad_sql) (line 1, column 5: expected \'*\', \'DISTINCT\' or an expression, found the end of the text)'],
    ['AGG(orders.unknown_ref)', aggOpts, 'kcmd does not translate AGG(orders.unknown_ref) (\'missing\')'],
    ['AGG(orders.missing)', aggOpts, 'kcmd does not translate AGG(orders.missing), because it does not name an entity-scoped metric with \'sql\''],
    ['AGG("orders"."total")', aggOpts, 'kcmd does not translate AGG("orders"."total"), because it does not name an entity-scoped metric with \'sql\''],
    ['AGG(orders.total) FILTER (WHERE orders.amount > 0)', aggOpts, 'kcmd does not translate AGG(orders.total) FILTER (WHERE orders.amount > 0)'],
    ['AGG(orders.total) OVER ()', aggOpts, 'kcmd does not translate AGG(orders.total) OVER ()'],
    ['AGG(DISTINCT orders.total)', aggOpts, 'kcmd does not translate AGG(DISTINCT orders.total)'],

    // Unicode regular identifiers (#1085): backticked as column/qualifier names,
    // ASCII-only built-in matching, source qualifier folding, and AGG name folding.
    ['caf\u00E9 + gr\u00F6\u00DFe', {}, '`caf\u00E9` + `gr\u00F6\u00DFe`'],
    ['SUM(\u017Fource.caf\u00E9)', sourceOpts(), 'SUM(`caf\u00E9`)'],
    ['AGG(orders.sku_sum)', aggOpts, '(SUM(orders.sku))'],
    ['AGG(order\u017F.sku_\u017Fum)', aggOpts, '(SUM(orders.sku))'],
    ['\u017Fum(x)', {}, 'kcmd does not translate \u017Fum'],
    ['CAST(x AS \u0131nt)', {}, 'kcmd does not translate CAST to \u0131nt'],
    ['EXTRACT(\u017Fecond FROM d)', {}, "kcmd does not translate EXTRACT with part '\u017Fecond'"],
    ["TO_CHAR(d, 'm\u0131')", {},
     "kcmd does not translate TO_CHAR with 'm\u0131' in its format, which is not one of Ossie's format tokens"],

    // BigQuery rejects visibly TIME-typed operands in TO_CHAR, DATE_TRUNC,
    // DATEADD, DATEDIFF, TO_DATE, TO_TIMESTAMP, and date-part extraction, while
    // sub-day extraction on TIME remains valid.
    ["TO_CHAR(TIME '10:30:00', 'HH24:MI:SS')", {}, 'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ["TO_CHAR(TIME '10:30:00', 'YYYY-MM-DD')", {}, 'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ["TO_CHAR(CURRENT_TIME, 'HH12:MI AM')", {}, 'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ["TO_CHAR(CAST(s AS TIME), 'YYYY-MM-DD')", {}, 'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ["TO_CHAR(CASE WHEN b THEN TIME '10:30:00' ELSE CURRENT_TIME END, 'HH24:MI')", {},
     'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ["TO_CHAR(COALESCE(TIME '10:30:00', NULL), 'HH24:MI')", {},
     'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ["TO_CHAR(COALESCE(t, TIME '00:00:00'), 'HH24:MI:SS')", {},
     'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ["TO_CHAR(IFNULL(t, CURRENT_TIME), 'HH24:MI')", {},
     'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ["DATE_TRUNC('hour', CASE WHEN b THEN t ELSE CURRENT_TIME END)", {},
     "kcmd does not translate DATE_TRUNC with part 'hour' of a TIME, since BigQuery takes no TIME there"],
    ["DATEADD(hour, 1, NVL(t, TIME '00:00:00'))", {},
     "kcmd does not translate DATEADD with part 'hour' of a TIME, since BigQuery takes no TIME there"],
    ["TO_CHAR(IF(b, t, TIME '10:30:00'), 'HH24:MI')", {},
     'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ["TO_CHAR(NVL2(x, t, TIME '10:30:00'), 'HH24:MI')", {},
     'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ["TO_CHAR(GREATEST(t, TIME '09:00:00'), 'HH24:MI')", {},
     'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ["TO_CHAR(LEAST(t, TIME '17:00:00'), 'HH24:MI')", {},
     'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ["TO_CHAR(NULLIF(t, TIME '10:30:00'), 'HH24:MI')", {},
     'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ["TO_CHAR(CASE WHEN b THEN CURRENT_TIMESTAMP ELSE TIME '10:30:00' END, 'HH24:MI')", {},
     'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ["TO_CHAR(MIN(CURRENT_TIME), 'HH24:MI')", {},
     'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ["TO_CHAR(FIRST_VALUE(TIME '10:30:00') OVER (ORDER BY x), 'HH24:MI')", {},
     'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ["TO_CHAR(LAST_VALUE(CURRENT_TIME) OVER (ORDER BY x), 'HH24:MI')", {},
     'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ["TO_CHAR(NTH_VALUE(CAST(s AS TIME), 2) OVER (ORDER BY x), 'HH24:MI')", {},
     'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ["TO_CHAR(LAG(TIME '10:30:00') OVER (ORDER BY x), 'HH24:MI')", {},
     'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ["TO_CHAR(LEAD(t, 1, TIME '00:00:00') OVER (ORDER BY x), 'HH24:MI')", {},
     'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ["TO_CHAR(PERCENTILE_DISC(0.5) WITHIN GROUP (ORDER BY TIME '10:30:00') OVER (), 'HH24:MI')", {},
     'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ['EXTRACT(DAY FROM PERCENTILE_DISC(0.5) WITHIN GROUP (ORDER BY CURRENT_TIME) OVER ())', {},
     "kcmd does not translate EXTRACT with part 'DAY' of a TIME, since BigQuery takes no part of DAY or longer there"],
    ["TO_CHAR(APPROX_PERCENTILE(TIME '10:30:00', 0.5), 'HH24:MI')", {},
     'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ["TO_CHAR(MEDIAN(TIME '10:30:00'), 'HH24:MI')", {},
     'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ["DATE_TRUNC('hour', APPROX_PERCENTILE(TIME '10:30:00', 0.5))", {},
     "kcmd does not translate DATE_TRUNC with part 'hour' of a TIME, since BigQuery takes no TIME there"],
    ["CAST(TIME '10:30:00' AS TIMESTAMP)", {},
     'kcmd does not translate CAST to TIMESTAMP of a TIME, since BigQuery takes no TIME there'],
    ['TRY_CAST(CURRENT_TIME AS TIMESTAMP_NTZ)', {},
     'kcmd does not translate TRY_CAST to TIMESTAMP_NTZ of a TIME, since BigQuery takes no TIME there'],
    ["CAST(TIME '10:30:00' AS DATE)", {},
     'kcmd does not translate CAST to DATE of a TIME, since BigQuery takes no TIME there'],
    ["CASE WHEN b THEN CURRENT_TIMESTAMP ELSE TIME '10:30:00' END", {},
     'kcmd does not translate a TIME beside a TIMESTAMP, since BigQuery cannot cast TIME to TIMESTAMP'],
    ["CASE WHEN b THEN CURRENT_TIMESTAMP ELSE TIME '10:30:00' END = NULL", {},
     'kcmd does not translate a TIME beside a TIMESTAMP, since BigQuery cannot cast TIME to TIMESTAMP'],
    ["x IN (DATE '2024-01-01', TIME '10:30:00')", {},
     'kcmd does not translate a TIME beside a DATETIME, since BigQuery cannot cast TIME to DATETIME'],
    ["TO_CHAR(AGG(events.max_t), 'HH24:MI')",
     {expandAgg: () => ({entity: 'events', metric: 'max_t', sql: "MAX(COALESCE(t, TIME '10:30:00'))", fields: ['t']})},
     'kcmd does not translate TO_CHAR of a TIME, since BigQuery takes no TIME there'],
    ['EXTRACT(DAY FROM AGG(events.max_t))',
     {expandAgg: () => ({entity: 'events', metric: 'max_t', sql: "MAX(COALESCE(t, TIME '10:30:00'))", fields: ['t']})},
     "kcmd does not translate EXTRACT with part 'DAY' of a TIME, since BigQuery takes no part of DAY or longer there"],
    ['CAST(AGG(events.max_t) AS TIMESTAMP)',
     {expandAgg: () => ({entity: 'events', metric: 'max_t', sql: "MAX(COALESCE(t, TIME '10:30:00'))", fields: ['t']})},
     'kcmd does not translate CAST to TIMESTAMP of a TIME, since BigQuery takes no TIME there'],
    ['EXTRACT(HOUR FROM AGG(events.max_t))',
     {expandAgg: () => ({entity: 'events', metric: 'max_t', sql: "MAX(COALESCE(t, TIME '10:30:00'))", fields: ['t']})},
     "EXTRACT(HOUR FROM (MAX(COALESCE(events.t, TIME '10:30:00'))))"],
    ["DATE_TRUNC('hour', TIME '10:30:00')", {},
     "kcmd does not translate DATE_TRUNC with part 'hour' of a TIME, since BigQuery takes no TIME there"],
    ["DATE_TRUNC('day', CURRENT_TIME)", {},
     "kcmd does not translate DATE_TRUNC with part 'day' of a TIME, since BigQuery takes no TIME there"],
    ["DATE_TRUNC('month', CAST(s AS TIME))", {},
     "kcmd does not translate DATE_TRUNC with part 'month' of a TIME, since BigQuery takes no TIME there"],
    ["DATEADD(hour, 1, TIME '10:30:00')", {},
     "kcmd does not translate DATEADD with part 'hour' of a TIME, since BigQuery takes no TIME there"],
    ['DATEADD(day, 1, CURRENT_TIME)', {},
     "kcmd does not translate DATEADD with part 'day' of a TIME, since BigQuery takes no TIME there"],
    ['DATEADD(month, 1, CAST(s AS TIME))', {},
     "kcmd does not translate DATEADD with part 'month' of a TIME, since BigQuery takes no TIME there"],
    ["DATEDIFF(hour, TIME '10:30:00', t)", {},
     "kcmd does not translate DATEDIFF with part 'hour' of a TIME, since BigQuery takes no TIME there"],
    ["DATEDIFF(minute, t, TIME '10:30:00')", {},
     "kcmd does not translate DATEDIFF with part 'minute' of a TIME, since BigQuery takes no TIME there"],
    ['DATEDIFF(day, CURRENT_TIME, NULL)', {},
     "kcmd does not translate DATEDIFF with part 'day' of a TIME, since BigQuery takes no TIME there"],
    ['DATEDIFF(month, t, CAST(s AS TIME))', {},
     "kcmd does not translate DATEDIFF with part 'month' of a TIME, since BigQuery takes no TIME there"],
    ['DATEDIFF(year, CAST(s AS TIME), d)', {},
     "kcmd does not translate DATEDIFF with part 'year' of a TIME, since BigQuery takes no TIME there"],
    ["TO_DATE(TIME '10:30:00')", {}, 'kcmd does not translate TO_DATE of a TIME, since BigQuery takes no TIME there'],
    ["TO_DATE(CURRENT_TIME, 'YYYY-MM-DD')", {}, 'kcmd does not translate TO_DATE of a TIME, since BigQuery takes no TIME there'],
    ["TO_TIMESTAMP(CAST(s AS TIME))", {}, 'kcmd does not translate TO_TIMESTAMP of a TIME, since BigQuery takes no TIME there'],
    ["TO_TIMESTAMP(TIME '10:30:00', 'HH24:MI:SS')", {},
     'kcmd does not translate TO_TIMESTAMP of a TIME, since BigQuery takes no TIME there'],
    ["EXTRACT(YEAR FROM TIME '10:30:00')", {},
     "kcmd does not translate EXTRACT with part 'YEAR' of a TIME, since BigQuery takes no part of DAY or longer there"],
    ["DATE_PART('day', CURRENT_TIME)", {},
     "kcmd does not translate DATE_PART with part 'day' of a TIME, since BigQuery takes no part of DAY or longer there"],
    ['MONTH(CAST(s AS TIME))', {},
     'kcmd does not translate MONTH of a TIME, since BigQuery takes no part of DAY or longer there'],
    ["EXTRACT(HOUR FROM TIME '10:30:00') + HOUR(CURRENT_TIME) + DATE_PART('minute', CAST(s AS TIME))", {},
     "EXTRACT(HOUR FROM TIME '10:30:00') + EXTRACT(HOUR FROM CURRENT_TIME()) + EXTRACT(MINUTE FROM CAST(s AS TIME))"],
    ["EXTRACT(SECOND FROM TIME '10:30:00')", {},
     "EXTRACT(SECOND FROM TIME '10:30:00')", 'EXTRACT_SECOND'],
  ];

  test.each(ROWS_03)('%s', (text, opts, expected, ...reminders) => {
    expect(ossieToBigQuery(text, opts)).toEqual(expected.startsWith('kcmd does not translate') ?
        {error: expected} : {sql: expected, reminders: reminders.map(r => REMINDER[r])});
  });

  test('ossieToBigQuery accepts Unicode regular identifiers and refuses non-ASCII parts, formats, and quoted types', () => {
    expect(ossieToBigQuery('caf\u00E9')).toEqual({
      sql: '`caf\u00E9`',
      reminders: [],
    });
    const cases: Array<[string, string]> = [
      ["DATE_TRUNC('\u017Fecond', d)", "kcmd does not translate DATE_TRUNC with part '\u017Fecond'"],
      ["DATE_PART('\u017Fecond', d)", "kcmd does not translate DATE_PART with part '\u017Fecond'"],
      ["TO_CHAR(d, 'm\u0131')",
       "kcmd does not translate TO_CHAR with 'm\u0131' in its format, which is not one of Ossie's format tokens"],
      ['CAST(x AS "\u017Ftring")', 'kcmd does not translate CAST to "\u017Ftring"'],
      ['LAG(x, CAST(1 AS "\u0131nt")) OVER (ORDER BY x)',
       'kcmd does not translate LAG with the offset CAST(1 AS "\u0131nt"), since BigQuery takes only a literal INT64 of 0 or more there'],
      ['EXTRACT("\u017Fecond" FROM d)', 'kcmd does not translate EXTRACT with part \'"\u017Fecond"\''],
    ];
    for (const [expr, onError] of cases) {
      expect(ossieToBigQuery(expr)).toEqual({error: onError});
    }
  });
});

describe('ossieToSpanner (0.3.0 semantics)', () => {
  const spAggMetrics: Record<string, {entity: string; metric: string; sql: string; fields: string[]}> = {
    'orders.left_m': {entity: 'orders', metric: 'left_m', sql: 'MIN(LEFT(code, 3))', fields: ['code']},
    'orders.trunc_m': {entity: 'orders', metric: 'trunc_m', sql: "MAX(DATE_TRUNC('month', d))", fields: ['d']},
    'orders.med': {entity: 'orders', metric: 'med', sql: 'MEDIAN(amount)', fields: ['amount']},
  };
  const spAggOpts: OssieTranslateOptions = {
    expandAgg: (e, m) => Object.values(spAggMetrics).find(x =>
      x.entity.toLowerCase() === e.name.toLowerCase() && x.metric.toLowerCase() === m.name.toLowerCase()),
  };

  type SpRow = [string, OssieTranslateOptions, string, ...string[]];
  const SPANNER_ROWS: SpRow[] = [
    // Arithmetic, math, strings, conditionals, core & sample stats aggregates.
    ['ROUND(amount, 2) + x / y + x % 2 + LOG(2, x) + PI()', {}, 'ROUND(amount, 2) + x / y + MOD(x, 2) + LOG(x, 2) + ACOS(-1)', 'MOD_FLOAT'],
    ['LEFT(s, 3) || RIGHT(s, 2)', {}, 'SUBSTRING(s, 1, 3) || REVERSE(SUBSTRING(REVERSE(s), 1, 2))'],
    ['SPLIT_PART(s, \'-\', 2) || SUBSTRING(s, 0, 2) || REGEXP_EXTRACT(s, \'(a)\')', {},
     'SPLIT(s, \'-\')[SAFE_ORDINAL(2)] || SUBSTRING(s, 1, 1) || REGEXP_EXTRACT(s, \'(a)\')',
     'SPLIT_PART', 'REGEXP_EXTRACT'],
    ['IFF(b, NVL(x, 0), NVL2(y, ZEROIFNULL(x), NULLIFZERO(y)))', {},
     'IF(b, IFNULL(x, 0), IF(y IS NULL, NULLIF(y, 0), IFNULL(x, 0)))'],
    ['STDDEV(x) + STDDEV_SAMP(x) + VARIANCE(x) + VAR_SAMP(x) + APPROX_COUNT_DISTINCT(x) + SUM(x) FILTER (WHERE b)', {},
     'STDDEV(x) + STDDEV_SAMP(x) + VARIANCE(x) + VAR_SAMP(x) + APPROX_COUNT_DISTINCT(x) + SUM(IF(b, x, NULL))'],

    // Current date/time, zoneless TIMESTAMP literal, and reachable timezone string forms.
    ['CURRENT_DATE', {}, "CURRENT_DATE('UTC')"],
    ['CURRENT_TIMESTAMP', {}, 'CURRENT_TIMESTAMP()', 'TIMESTAMP_UTC'],
    ["TIMESTAMP '2024-01-15 10:30:00'", {}, "TIMESTAMP('2024-01-15 10:30:00', 'UTC')", 'TIMESTAMP_UTC'],
    ["CAST('2024-01-15 10:30:00' AS TIMESTAMP)", {}, "TIMESTAMP('2024-01-15 10:30:00', 'UTC')", 'TIMESTAMP_UTC'],
    ["CAST('2024-01-15' AS TIMESTAMP)", {}, "TIMESTAMP('2024-01-15', 'UTC')", 'TIMESTAMP_UTC'],
    ["CAST('2024-01-15 10:30:00Z' AS TIMESTAMP)", {}, "CAST('2024-01-15 10:30:00Z' AS TIMESTAMP)", 'TIMESTAMP_UTC'],
    ["CAST('2024-01-15 10:30:00+05:30' AS TIMESTAMP)", {}, "CAST('2024-01-15 10:30:00+05:30' AS TIMESTAMP)", 'TIMESTAMP_UTC'],
    ["CAST('2024-01-15 10:30:00+5:0' AS TIMESTAMP)", {}, "CAST('2024-01-15 10:30:00+5:0' AS TIMESTAMP)", 'TIMESTAMP_UTC'],
    ["TRY_CAST('2024-01-15 10:30:00-8:5' AS TIMESTAMP)", {}, "SAFE_CAST('2024-01-15 10:30:00-8:5' AS TIMESTAMP)", 'TIMESTAMP_UTC'],
    ["TRY_CAST('2024-01-15 10:30:00+5:0' AS DATE)", {}, "DATE(SAFE_CAST('2024-01-15 10:30:00+5:0' AS TIMESTAMP), 'UTC')"],
    ["EXTRACT(HOUR FROM '2024-01-15 10:30:00+5:0')", {}, "EXTRACT(HOUR FROM CAST('2024-01-15 10:30:00+5:0' AS TIMESTAMP) AT TIME ZONE 'UTC')"],
    ["CAST('2024-01-15 10:30:00 UTC' AS TIMESTAMP)", {}, "CAST('2024-01-15 10:30:00 UTC' AS TIMESTAMP)", 'TIMESTAMP_UTC'],
    ["CAST('2024-01-15 10:30:00 America/New_York' AS TIMESTAMP)", {}, "CAST('2024-01-15 10:30:00 America/New_York' AS TIMESTAMP)", 'TIMESTAMP_UTC'],
    ["CAST('2024-01-15 +05:30' AS TIMESTAMP)", {}, "CAST('2024-01-15 +05:30' AS TIMESTAMP)", 'TIMESTAMP_UTC'],
    ["CAST('2024-01-15 +5:0' AS TIMESTAMP)", {}, "CAST('2024-01-15 +5:0' AS TIMESTAMP)", 'TIMESTAMP_UTC'],
    ["CAST('2024-01-15T+05:30' AS TIMESTAMP)", {}, "CAST('2024-01-15T+05:30' AS TIMESTAMP)", 'TIMESTAMP_UTC'],

    // EXTRACT, DATE_PART, YEAR..SECOND, DAYOFWEEK.
    ['EXTRACT(DAYOFWEEK FROM d) * 2', {}, '(MOD(EXTRACT(DAYOFWEEK FROM d) + 5, 7) + 1) * 2', 'SPANNER_EXTRACT'],
    ["DATE_PART('dayofweek', CURRENT_DATE)", {}, "MOD(EXTRACT(DAYOFWEEK FROM CURRENT_DATE('UTC')) + 5, 7) + 1"],
    ['EXTRACT(DAYOFWEEK FROM CURRENT_TIMESTAMP)', {}, "MOD(EXTRACT(DAYOFWEEK FROM CURRENT_TIMESTAMP() AT TIME ZONE 'UTC') + 5, 7) + 1", 'TIMESTAMP_UTC'],
    ['YEAR(d) + YEAR(CURRENT_DATE) + YEAR(CURRENT_TIMESTAMP)', {},
     "EXTRACT(YEAR FROM d) + EXTRACT(YEAR FROM CURRENT_DATE('UTC')) + EXTRACT(YEAR FROM CURRENT_TIMESTAMP() AT TIME ZONE 'UTC')",
     'SPANNER_EXTRACT', 'TIMESTAMP_UTC'],
    ['HOUR(ts) + SECOND(ts)', {}, "EXTRACT(HOUR FROM ts AT TIME ZONE 'UTC') + EXTRACT(SECOND FROM ts AT TIME ZONE 'UTC')", 'SHORT_PART_DATE'],
    ["EXTRACT(SECOND FROM ts) + DATE_PART('second', ts)", {},
     "EXTRACT(SECOND FROM ts AT TIME ZONE 'UTC') + EXTRACT(SECOND FROM ts AT TIME ZONE 'UTC')", 'SHORT_PART_DATE', 'EXTRACT_SECOND'],

    // DATE_TRUNC (calendar and sub-day parts + visibleType propagation through MIN/MAX and DATEADD).
    ["DATE_TRUNC('month', d)", {}, 'DATE_TRUNC(d, MONTH)', 'SPANNER_DATE_TRUNC'],
    ["DATE_TRUNC('week', CURRENT_DATE)", {}, "DATE_TRUNC(CURRENT_DATE('UTC'), ISOWEEK)"],
    ["DATE_TRUNC('quarter', CURRENT_TIMESTAMP)", {}, "TIMESTAMP_TRUNC(CURRENT_TIMESTAMP(), QUARTER, 'UTC')", 'TIMESTAMP_UTC'],
    ["DATE_TRUNC('hour', ts)", {}, "TIMESTAMP_TRUNC(ts, HOUR, 'UTC')", 'SHORT_PART_DATE'],
    ["DATE_TRUNC('second', ts)", {}, "TIMESTAMP_TRUNC(ts, SECOND, 'UTC')", 'SHORT_PART_DATE'],
    ["DATE_TRUNC('month', MAX(CURRENT_TIMESTAMP))", {}, "TIMESTAMP_TRUNC(MAX(CURRENT_TIMESTAMP()), MONTH, 'UTC')", 'TIMESTAMP_UTC'],
    ["DATE_TRUNC('month', DATEADD(hour, 1, ts))", {}, "TIMESTAMP_TRUNC(TIMESTAMP_ADD(ts, INTERVAL 1 HOUR), MONTH, 'UTC')", 'SHORT_PART_DATE'],
    ["DATE_TRUNC('hour', MIN(CURRENT_DATE))", {},
     "kcmd does not translate DATE_TRUNC with part 'hour' of a DATE, since Spanner takes no part shorter than DAY there"],

    // DATEADD (DATE vs TIMESTAMP, reminders, refusals).
    ['DATEADD(day, 7, d)', {}, 'DATE_ADD(d, INTERVAL 7 DAY)', 'SPANNER_DATEADD_DAYS'],
    ['DATEADD(week, 1, d)', {}, 'DATE_ADD(d, INTERVAL 1 WEEK)', 'SPANNER_DATEADD_DAYS'],
    ['DATEADD(month, -1, d)', {}, 'DATE_ADD(d, INTERVAL -1 MONTH)', 'SPANNER_DATEADD_MONTHS'],
    ['DATEADD(day, 1, CURRENT_DATE)', {}, "DATE_ADD(CURRENT_DATE('UTC'), INTERVAL 1 DAY)"],
    ['DATEADD(day, 1, CURRENT_TIMESTAMP)', {}, 'TIMESTAMP_ADD(CURRENT_TIMESTAMP(), INTERVAL 1 DAY)', 'TIMESTAMP_UTC'],
    ['DATEADD(minute, 15, ts)', {}, 'TIMESTAMP_ADD(ts, INTERVAL 15 MINUTE)', 'SHORT_PART_DATE'],
    ['DATEADD(month, 1, CURRENT_TIMESTAMP)', {},
     "kcmd does not translate DATEADD with part 'month' of a TIMESTAMP, since Spanner takes no part longer than DAY there"],
    ['DATEADD(week, 1, CURRENT_TIMESTAMP)', {},
     "kcmd does not translate DATEADD with part 'week' of a TIMESTAMP, since Spanner takes no part longer than DAY there"],
    ['DATEADD(hour, 1, CURRENT_DATE)', {},
     "kcmd does not translate DATEADD with part 'hour' of a DATE, since Spanner takes no part shorter than DAY there"],

    // DATEDIFF: calendar DATE_DIFF in UTC, sub-day TIMESTAMP_DIFF in UTC, bare unseen operand beside DATE, millisecond refusal.
    ['DATEDIFF(year, d, CURRENT_DATE)', {}, "DATE_DIFF(CURRENT_DATE('UTC'), CAST(d AS DATE), YEAR)", 'SPANNER_CAST_DATE'],
    ['DATEDIFF(week, CURRENT_TIMESTAMP, DATE \'2024-01-01\')', {}, "DATE_DIFF(DATE '2024-01-01', DATE(CURRENT_TIMESTAMP(), 'UTC'), ISOWEEK)", 'TIMESTAMP_UTC'],
    ["DATEDIFF(day, '2024-01-01', '2024-01-02')", {}, "DATE_DIFF(CAST('2024-01-02' AS DATE), CAST('2024-01-01' AS DATE), DAY)"],
    ["DATEDIFF(day, '2024-01-01 23:59:59', '2024-01-02 00:00:01Z')", {},
     "DATE_DIFF(DATE(CAST('2024-01-02 00:00:01Z' AS TIMESTAMP), 'UTC'), DATE(TIMESTAMP('2024-01-01 23:59:59', 'UTC'), 'UTC'), DAY)"],
    ['DATEDIFF(hour, s, e)', {}, "TIMESTAMP_DIFF(TIMESTAMP_TRUNC(e, HOUR, 'UTC'), TIMESTAMP_TRUNC(s, HOUR, 'UTC'), HOUR)", 'SHORT_PART_DATE'],
    ["DATEDIFF(hour, DATE '2024-01-01', ts)", {},
     "TIMESTAMP_DIFF(TIMESTAMP_TRUNC(ts, HOUR, 'UTC'), TIMESTAMP_TRUNC(TIMESTAMP(DATE '2024-01-01', 'UTC'), HOUR, 'UTC'), HOUR)", 'SHORT_PART_DATE'],
    ["DATEDIFF(minute, '2024-01-01 10:00:00', CURRENT_TIMESTAMP)", {},
     "TIMESTAMP_DIFF(TIMESTAMP_TRUNC(CURRENT_TIMESTAMP(), MINUTE, 'UTC'), TIMESTAMP_TRUNC(TIMESTAMP('2024-01-01 10:00:00', 'UTC'), MINUTE, 'UTC'), MINUTE)", 'TIMESTAMP_UTC'],
    ['DATEDIFF(second, DATE \'2024-01-01\', CURRENT_DATE)', {},
     "kcmd does not translate DATEDIFF with part 'second' of a DATE, since Spanner takes no part shorter than DAY there"],
    ['DATEDIFF(millisecond, s, e)', {}, "kcmd does not translate DATEDIFF with part 'millisecond'"],

    // CAST / TRY_CAST, TO_DATE, TO_TIMESTAMP, TO_CHAR.
    ['CAST(amount AS DECIMAL) + TRY_CAST(s AS NUMERIC)', {}, 'ROUND(CAST(amount AS NUMERIC)) + SAFE.ROUND(SAFE_CAST(s AS NUMERIC))', 'CAST_STRING_TO_NUMBER'],
    ['CAST(x AS VARCHAR(4))', {}, 'SUBSTRING(CAST(x AS STRING), 1, 4)', 'CAST_BOOL_TO_STRING', 'CAST_DECIMAL_TO_STRING', 'SPANNER_CAST_STRING', 'VARCHAR'],
    ['CAST(CURRENT_TIMESTAMP AS STRING)', {}, "STRING(CURRENT_TIMESTAMP(), 'UTC')", 'TIMESTAMP_UTC'],
    ['CAST(CURRENT_TIMESTAMP AS VARCHAR(10))', {}, "SUBSTRING(STRING(CURRENT_TIMESTAMP(), 'UTC'), 1, 10)", 'TIMESTAMP_UTC', 'VARCHAR'],
    ['TRY_CAST(CURRENT_TIMESTAMP AS STRING)', {}, "SAFE.STRING(CURRENT_TIMESTAMP(), 'UTC')", 'TIMESTAMP_UTC'],
    ['TRY_CAST(CURRENT_TIMESTAMP AS VARCHAR(10))', {}, "SUBSTRING(SAFE.STRING(CURRENT_TIMESTAMP(), 'UTC'), 1, 10)", 'TIMESTAMP_UTC', 'VARCHAR'],
    ["CAST(DATE_TRUNC('hour', ts) AS STRING)", {}, "STRING(TIMESTAMP_TRUNC(ts, HOUR, 'UTC'), 'UTC')", 'SHORT_PART_DATE'],
    ['CAST(CURRENT_TIMESTAMP AS DATE)', {}, "DATE(CURRENT_TIMESTAMP(), 'UTC')", 'TIMESTAMP_UTC'],
    ['TRY_CAST(CURRENT_TIMESTAMP AS DATE)', {}, "SAFE.DATE(CURRENT_TIMESTAMP(), 'UTC')", 'TIMESTAMP_UTC'],
    ['CAST(d AS DATE)', {}, 'CAST(d AS DATE)', 'SPANNER_CAST_DATE'],
    ['CAST(CURRENT_DATE AS TIMESTAMP)', {}, "TIMESTAMP(CURRENT_DATE('UTC'), 'UTC')", 'TIMESTAMP_UTC'],
    ['TRY_CAST(CURRENT_DATE AS TIMESTAMP)', {}, "SAFE.TIMESTAMP(CURRENT_DATE('UTC'), 'UTC')", 'TIMESTAMP_UTC'],
    ["CAST('2024-01-15 10:30:00' AS TIMESTAMP) = CAST('2024-01-15 10:30:00Z' AS TIMESTAMP)", {},
     "TIMESTAMP('2024-01-15 10:30:00', 'UTC') = CAST('2024-01-15 10:30:00Z' AS TIMESTAMP)", 'TIMESTAMP_UTC'],
    ['CAST(CAST(s AS STRING) AS TIMESTAMP)', {}, "COALESCE(SAFE.TIMESTAMP(CAST(s AS STRING), 'UTC'), CAST(CAST(s AS STRING) AS TIMESTAMP))", 'TIMESTAMP_UTC', 'CAST_BOOL_TO_STRING', 'CAST_DECIMAL_TO_STRING', 'SPANNER_CAST_STRING'],
    ['TRY_CAST(CAST(s AS STRING) AS TIMESTAMP)', {}, "COALESCE(SAFE.TIMESTAMP(CAST(s AS STRING), 'UTC'), SAFE_CAST(CAST(s AS STRING) AS TIMESTAMP))", 'TIMESTAMP_UTC', 'CAST_BOOL_TO_STRING', 'CAST_DECIMAL_TO_STRING', 'SPANNER_CAST_STRING'],
    ['CAST(x AS TIMESTAMP)', {}, 'CAST(x AS TIMESTAMP)', 'TIMESTAMP_UTC', 'SPANNER_CAST_TIMESTAMP'],
    ['TO_DATE(CURRENT_TIMESTAMP)', {}, "DATE(CURRENT_TIMESTAMP(), 'UTC')", 'TIMESTAMP_UTC'],
    ["TO_DATE(s, 'YYYY-MM-DD')", {}, "PARSE_DATE('%Y-%m-%d', s)"],
    ["TO_DATE(s, 'YYYY-MM-DD HH24:MI:SS')", {}, "DATE(PARSE_TIMESTAMP('%Y-%m-%d %H:%M:%S', s, 'UTC'), 'UTC')"],
    ['TO_TIMESTAMP(s)', {}, "COALESCE(SAFE.TIMESTAMP(s, 'UTC'), CAST(s AS TIMESTAMP))", 'TIMESTAMP_UTC'],
    ['TO_TIMESTAMP(CURRENT_TIMESTAMP)', {}, 'CURRENT_TIMESTAMP()', 'TIMESTAMP_UTC'],
    ['TO_TIMESTAMP(CURRENT_DATE)', {}, "TIMESTAMP(CURRENT_DATE('UTC'), 'UTC')", 'TIMESTAMP_UTC'],
    ['TO_TIMESTAMP(NULL)', {}, 'CAST(NULL AS TIMESTAMP)', 'TIMESTAMP_UTC'],
    ["TO_TIMESTAMP(s, 'YYYY-MM-DD HH24:MI:SS')", {}, "PARSE_TIMESTAMP('%Y-%m-%d %H:%M:%S', s, 'UTC')", 'TIMESTAMP_UTC'],
    ["TO_CHAR(CURRENT_DATE, 'YYYY-MM-DD')", {}, "FORMAT_DATE('%Y-%m-%d', CURRENT_DATE('UTC'))"],
    ["TO_CHAR(CURRENT_DATE, 'YYYY-MM-DD HH24:MI')", {}, "FORMAT_TIMESTAMP('%Y-%m-%d %H:%M', TIMESTAMP(CURRENT_DATE('UTC'), 'UTC'), 'UTC')"],
    ["TO_CHAR(CURRENT_TIMESTAMP, 'YYYY-MM-DD')", {}, "FORMAT_TIMESTAMP('%Y-%m-%d', CURRENT_TIMESTAMP(), 'UTC')", 'TIMESTAMP_UTC'],
    ["TO_CHAR('2024-01-15 10:30:00', 'YYYY-MM-DD')", {}, "FORMAT_TIMESTAMP('%Y-%m-%d', TIMESTAMP('2024-01-15 10:30:00', 'UTC'), 'UTC')"],
    ["TO_CHAR(d, 'YYYY-MM-DD')", {}, "FORMAT_TIMESTAMP('%Y-%m-%d', CAST(d AS TIMESTAMP))", 'SPANNER_TO_CHAR'],

    // Mixed DATE / TIMESTAMP comparisons & COALESCE.
    ["d >= DATE '2024-01-01'", {}, "TIMESTAMP(d, 'UTC') >= TIMESTAMP(DATE '2024-01-01', 'UTC')", 'SPANNER_COMPARE_DATE'],
    ['d = CURRENT_TIMESTAMP', {}, 'CAST(d AS TIMESTAMP) = CURRENT_TIMESTAMP()', 'SPANNER_CAST_TIMESTAMP', 'TIMESTAMP_UTC'],
    ["DATE '2024-01-01' < CURRENT_TIMESTAMP", {}, "TIMESTAMP(DATE '2024-01-01', 'UTC') < CURRENT_TIMESTAMP()", 'TIMESTAMP_UTC'],
    ['COALESCE(d, CURRENT_TIMESTAMP)', {}, 'COALESCE(CAST(d AS TIMESTAMP), CURRENT_TIMESTAMP())', 'SPANNER_CAST_TIMESTAMP', 'TIMESTAMP_UTC'],
    ["DATE '2024-01-01' = NULL", {}, "DATE '2024-01-01' = CAST(NULL AS DATE)"],

    // Visible DATE propagation through DATE_TRUNC, DATEADD, CASE, IF, COALESCE, and NULLIF.
    ["DATE_TRUNC('month', d) < CURRENT_TIMESTAMP", {}, "TIMESTAMP(DATE_TRUNC(d, MONTH), 'UTC') < CURRENT_TIMESTAMP()", 'SPANNER_DATE_TRUNC', 'TIMESTAMP_UTC'],
    ['DATEADD(day, 7, d) < CURRENT_TIMESTAMP', {}, "TIMESTAMP(DATE_ADD(d, INTERVAL 7 DAY), 'UTC') < CURRENT_TIMESTAMP()", 'SPANNER_DATEADD_DAYS', 'TIMESTAMP_UTC'],
    ["DATE_TRUNC('hour', DATE_TRUNC('month', d))", {},
     "kcmd does not translate DATE_TRUNC with part 'hour' of a DATE, since Spanner takes no part shorter than DAY there"],
    ['DATEADD(hour, 1, DATEADD(day, 7, d))', {},
     "kcmd does not translate DATEADD with part 'hour' of a DATE, since Spanner takes no part shorter than DAY there"],
    ["DATE_TRUNC('month', d) = NULL", {}, 'DATE_TRUNC(d, MONTH) = CAST(NULL AS DATE)', 'SPANNER_DATE_TRUNC'],
    ["DATEDIFF(month, DATE_TRUNC('month', d), DATE_TRUNC('month', d))", {},
     'DATE_DIFF(DATE_TRUNC(d, MONTH), DATE_TRUNC(d, MONTH), MONTH)', 'SPANNER_DATE_TRUNC'],
    ["IF(b, CURRENT_DATE, DATE '2024-01-01') < CURRENT_TIMESTAMP", {},
     "TIMESTAMP(IF(b, CURRENT_DATE('UTC'), DATE '2024-01-01'), 'UTC') < CURRENT_TIMESTAMP()", 'TIMESTAMP_UTC'],
    ['CASE WHEN b THEN CURRENT_DATE ELSE NULL END < CURRENT_TIMESTAMP', {},
     "TIMESTAMP(CASE WHEN b THEN CURRENT_DATE('UTC') ELSE NULL END, 'UTC') < CURRENT_TIMESTAMP()", 'TIMESTAMP_UTC'],
    ['COALESCE(NULL, CURRENT_DATE) < CURRENT_TIMESTAMP', {},
     "TIMESTAMP(COALESCE(NULL, CURRENT_DATE('UTC')), 'UTC') < CURRENT_TIMESTAMP()", 'TIMESTAMP_UTC'],
    ['NULLIF(CURRENT_DATE, d) < CURRENT_TIMESTAMP', {},
     "TIMESTAMP(NULLIF(CURRENT_DATE('UTC'), d), 'UTC') < CURRENT_TIMESTAMP()", 'TIMESTAMP_UTC'],
    ["DATE_TRUNC('hour', CASE WHEN b THEN CURRENT_DATE END)", {},
     "kcmd does not translate DATE_TRUNC with part 'hour' of a DATE, since Spanner takes no part shorter than DAY there"],
    ["DATE_TRUNC('hour', COALESCE(NULL, CURRENT_DATE))", {},
     "kcmd does not translate DATE_TRUNC with part 'hour' of a DATE, since Spanner takes no part shorter than DAY there"],
    ["DATE_TRUNC('hour', NULLIF(CURRENT_DATE, d))", {},
     "kcmd does not translate DATE_TRUNC with part 'hour' of a DATE, since Spanner takes no part shorter than DAY there"],

    // String operands in DATE_TRUNC, DATEADD, EXTRACT, and HOUR.
    ["DATE_TRUNC('month', '2024-01-15')", {}, "DATE_TRUNC(CAST('2024-01-15' AS DATE), MONTH)"],
    ["DATE_TRUNC('month', '2024-01-15 10:30:00')", {}, "TIMESTAMP_TRUNC(TIMESTAMP('2024-01-15 10:30:00', 'UTC'), MONTH, 'UTC')"],
    ["DATE_TRUNC('month', '2024-01-15 10:30:00Z')", {}, "TIMESTAMP_TRUNC(CAST('2024-01-15 10:30:00Z' AS TIMESTAMP), MONTH, 'UTC')"],
    ["DATE_TRUNC('month', CAST(s AS STRING))", {},
     "TIMESTAMP_TRUNC(COALESCE(SAFE.TIMESTAMP(CAST(s AS STRING), 'UTC'), CAST(CAST(s AS STRING) AS TIMESTAMP)), MONTH, 'UTC')",
     'CAST_BOOL_TO_STRING', 'CAST_DECIMAL_TO_STRING', 'SPANNER_CAST_STRING'],
    ["DATE_TRUNC('hour', '2024-01-15')", {}, "TIMESTAMP_TRUNC(TIMESTAMP('2024-01-15', 'UTC'), HOUR, 'UTC')"],
    ["DATEADD(day, 1, '2024-01-15')", {}, "DATE_ADD(CAST('2024-01-15' AS DATE), INTERVAL 1 DAY)"],
    ["DATEADD(day, 1, '2024-01-15 10:30:00')", {}, "TIMESTAMP_ADD(TIMESTAMP('2024-01-15 10:30:00', 'UTC'), INTERVAL 1 DAY)"],
    ["DATEADD(day, 1, '2024-01-15 10:30:00Z')", {}, "TIMESTAMP_ADD(CAST('2024-01-15 10:30:00Z' AS TIMESTAMP), INTERVAL 1 DAY)"],
    ['DATEADD(day, 1, CAST(s AS STRING))', {}, 'DATE_ADD(CAST(CAST(s AS STRING) AS DATE), INTERVAL 1 DAY)',
     'CAST_BOOL_TO_STRING', 'CAST_DECIMAL_TO_STRING', 'SPANNER_CAST_STRING'],
    ['DATEADD(hour, 1, CAST(s AS STRING))', {},
     "TIMESTAMP_ADD(COALESCE(SAFE.TIMESTAMP(CAST(s AS STRING), 'UTC'), CAST(CAST(s AS STRING) AS TIMESTAMP)), INTERVAL 1 HOUR)",
     'CAST_BOOL_TO_STRING', 'CAST_DECIMAL_TO_STRING', 'SPANNER_CAST_STRING'],
    ["DATEADD(month, 1, '2024-01-15 10:30:00')", {},
     "kcmd does not translate DATEADD with part 'month' of a TIMESTAMP, since Spanner takes no part longer than DAY there"],
    ["EXTRACT(YEAR FROM '2024-01-15')", {}, "EXTRACT(YEAR FROM CAST('2024-01-15' AS DATE))"],
    ["EXTRACT(YEAR FROM '2024-01-15 10:30:00')", {}, "EXTRACT(YEAR FROM TIMESTAMP('2024-01-15 10:30:00', 'UTC') AT TIME ZONE 'UTC')"],
    ["EXTRACT(YEAR FROM '2024-01-15 10:30:00Z')", {}, "EXTRACT(YEAR FROM CAST('2024-01-15 10:30:00Z' AS TIMESTAMP) AT TIME ZONE 'UTC')"],
    ['EXTRACT(YEAR FROM CAST(s AS STRING))', {},
     "EXTRACT(YEAR FROM COALESCE(SAFE.TIMESTAMP(CAST(s AS STRING), 'UTC'), CAST(CAST(s AS STRING) AS TIMESTAMP)) AT TIME ZONE 'UTC')",
     'CAST_BOOL_TO_STRING', 'CAST_DECIMAL_TO_STRING', 'SPANNER_CAST_STRING'],
    ["HOUR('2024-01-15 10:30:00')", {}, "EXTRACT(HOUR FROM TIMESTAMP('2024-01-15 10:30:00', 'UTC') AT TIME ZONE 'UTC')"],
    ['HOUR(CAST(s AS STRING))', {},
     "EXTRACT(HOUR FROM COALESCE(SAFE.TIMESTAMP(CAST(s AS STRING), 'UTC'), CAST(CAST(s AS STRING) AS TIMESTAMP)) AT TIME ZONE 'UTC')",
     'CAST_BOOL_TO_STRING', 'CAST_DECIMAL_TO_STRING', 'SPANNER_CAST_STRING'],
    // String-returning expressions and nested refused DATEADD diagnostic.
    ['CAST(TRIM(s) AS TIMESTAMP)', {}, "COALESCE(SAFE.TIMESTAMP(TRIM(s), 'UTC'), CAST(TRIM(s) AS TIMESTAMP))", 'TIMESTAMP_UTC'],
    ["CAST('2024-01-15' || ' 10:30:00' AS TIMESTAMP)", {},
     "COALESCE(SAFE.TIMESTAMP('2024-01-15' || ' 10:30:00', 'UTC'), CAST('2024-01-15' || ' 10:30:00' AS TIMESTAMP))", 'TIMESTAMP_UTC'],
    ["CAST(CONCAT('2024-01-15', ' 10:30:00') AS TIMESTAMP)", {},
     "COALESCE(SAFE.TIMESTAMP(CONCAT('2024-01-15', ' 10:30:00'), 'UTC'), CAST(CONCAT('2024-01-15', ' 10:30:00') AS TIMESTAMP))", 'TIMESTAMP_UTC'],
    ["CAST(TO_CHAR(CURRENT_DATE, 'YYYY-MM-DD') AS TIMESTAMP)", {},
     "COALESCE(SAFE.TIMESTAMP(FORMAT_DATE('%Y-%m-%d', CURRENT_DATE('UTC')), 'UTC'), CAST(FORMAT_DATE('%Y-%m-%d', CURRENT_DATE('UTC')) AS TIMESTAMP))", 'TIMESTAMP_UTC'],
    ["CAST(CASE WHEN b THEN '2024-01-15' ELSE '2024-01-16' END AS TIMESTAMP)", {},
     "COALESCE(SAFE.TIMESTAMP(CASE WHEN b THEN '2024-01-15' ELSE '2024-01-16' END, 'UTC'), CAST(CASE WHEN b THEN '2024-01-15' ELSE '2024-01-16' END AS TIMESTAMP))", 'TIMESTAMP_UTC'],
    ["DATE_TRUNC('month', TRIM(s))", {},
     "TIMESTAMP_TRUNC(COALESCE(SAFE.TIMESTAMP(TRIM(s), 'UTC'), CAST(TRIM(s) AS TIMESTAMP)), MONTH, 'UTC')"],
    ["EXTRACT(YEAR FROM CONCAT('2024', '-01-15'))", {},
     "EXTRACT(YEAR FROM COALESCE(SAFE.TIMESTAMP(CONCAT('2024', '-01-15'), 'UTC'), CAST(CONCAT('2024', '-01-15') AS TIMESTAMP)) AT TIME ZONE 'UTC')"],
    ['DATEADD(day, 1, LEFT(s, 10))', {}, 'DATE_ADD(CAST(SUBSTRING(s, 1, 10) AS DATE), INTERVAL 1 DAY)'],
    ['DATEDIFF(hour, TRIM(a), TRIM(b))', {},
     "TIMESTAMP_DIFF(TIMESTAMP_TRUNC(COALESCE(SAFE.TIMESTAMP(TRIM(b), 'UTC'), CAST(TRIM(b) AS TIMESTAMP)), HOUR, 'UTC'), TIMESTAMP_TRUNC(COALESCE(SAFE.TIMESTAMP(TRIM(a), 'UTC'), CAST(TRIM(a) AS TIMESTAMP)), HOUR, 'UTC'), HOUR)"],
    ['EXTRACT(HOUR FROM DATEADD(month, 1, CURRENT_TIMESTAMP))', {},
     "kcmd does not translate DATEADD with part 'month' of a TIMESTAMP, since Spanner takes no part longer than DAY there"],

    // AGG(E.m) and source.<col> on Spanner.
    ['AGG(orders.left_m)', spAggOpts, '(MIN(SUBSTRING(orders.code, 1, 3)))'],
    ['AGG(orders.trunc_m)', spAggOpts, '(MAX(DATE_TRUNC(orders.d, MONTH)))', 'SPANNER_DATE_TRUNC'],
    ['AGG(orders.med)', spAggOpts, 'kcmd does not translate AGG(orders.med) (MEDIAN, which Spanner GoogleSQL does not have)'],
    ['SUM(source.amount)', {sourceScope: {hasSourceField: false, shadowedField: () => undefined}}, 'SUM(amount)'],

    // Spanner refusals: stats, percentiles, windows, OVER, types, parameterized NUMERIC.
    ['STDDEV_POP(x)', {}, 'kcmd does not translate STDDEV_POP, which Spanner GoogleSQL does not have'],
    ['VAR_POP(x)', {}, 'kcmd does not translate VAR_POP, which Spanner GoogleSQL does not have'],
    ['MEDIAN(x)', {}, 'kcmd does not translate MEDIAN, which Spanner GoogleSQL does not have'],
    ['PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY x)', {}, 'kcmd does not translate PERCENTILE_CONT, which Spanner GoogleSQL does not have'],
    ['PERCENTILE_DISC(0.5) WITHIN GROUP (ORDER BY x)', {}, 'kcmd does not translate PERCENTILE_DISC, which Spanner GoogleSQL does not have'],
    ['APPROX_PERCENTILE(x, 0.5)', {}, 'kcmd does not translate APPROX_PERCENTILE, which Spanner GoogleSQL does not have'],
    ['ROW_NUMBER() OVER (ORDER BY x)', {}, 'kcmd does not translate ROW_NUMBER, which Spanner GoogleSQL does not have'],
    ['RANK() OVER (ORDER BY x)', {}, 'kcmd does not translate RANK, which Spanner GoogleSQL does not have'],
    ['DENSE_RANK() OVER (ORDER BY x)', {}, 'kcmd does not translate DENSE_RANK, which Spanner GoogleSQL does not have'],
    ['PERCENT_RANK() OVER (ORDER BY x)', {}, 'kcmd does not translate PERCENT_RANK, which Spanner GoogleSQL does not have'],
    ['CUME_DIST() OVER (ORDER BY x)', {}, 'kcmd does not translate CUME_DIST, which Spanner GoogleSQL does not have'],
    ['NTILE(4) OVER (ORDER BY x)', {}, 'kcmd does not translate NTILE, which Spanner GoogleSQL does not have'],
    ['LAG(x) OVER (ORDER BY x)', {}, 'kcmd does not translate LAG, which Spanner GoogleSQL does not have'],
    ['LEAD(x) OVER (ORDER BY x)', {}, 'kcmd does not translate LEAD, which Spanner GoogleSQL does not have'],
    ['FIRST_VALUE(x) OVER (ORDER BY x)', {}, 'kcmd does not translate FIRST_VALUE, which Spanner GoogleSQL does not have'],
    ['LAST_VALUE(x) OVER (ORDER BY x)', {}, 'kcmd does not translate LAST_VALUE, which Spanner GoogleSQL does not have'],
    ['NTH_VALUE(x, 2) OVER (ORDER BY x)', {}, 'kcmd does not translate NTH_VALUE, which Spanner GoogleSQL does not have'],
    ['SUM(x) OVER (PARTITION BY region)', {}, 'kcmd does not translate SUM with OVER, which Spanner GoogleSQL does not have'],
    ["TIME '10:30:00'", {}, 'kcmd does not translate a TIME literal, since Spanner GoogleSQL has no TIME type'],
    ["TIMESTAMP_NTZ '2024-01-15 10:30:00'", {},
     'kcmd does not translate a TIMESTAMP_NTZ literal, since Spanner GoogleSQL has no timestamp type without a time zone'],
    ['CURRENT_TIME', {}, 'kcmd does not translate CURRENT_TIME, which Spanner GoogleSQL does not have'],
    ['CAST(s AS TIME)', {}, 'kcmd does not translate CAST to TIME, since Spanner GoogleSQL has no TIME type'],
    ['TRY_CAST(s AS TIMESTAMP_NTZ)', {},
     'kcmd does not translate TRY_CAST to TIMESTAMP_NTZ, since Spanner GoogleSQL has no timestamp type without a time zone'],
    ['CAST(amount AS DECIMAL(10, 2))', {},
     "kcmd does not translate CAST to DECIMAL(10, 2), since Spanner GoogleSQL's NUMERIC takes no precision or scale"],
    ['TRY_CAST(s AS NUMERIC(5))', {},
     "kcmd does not translate TRY_CAST to NUMERIC(5), since Spanner GoogleSQL's NUMERIC takes no precision or scale"],
  ];

  test.each(SPANNER_ROWS)('Spanner: %s', async (text, opts, expected, ...reminders) => {
    const res = ossieToSpanner(text, opts);
    expect(res).toEqual(expected.startsWith('kcmd does not translate') ?
        {error: expected} : {sql: expected, reminders: reminders.map(spReminder)});
    if ('sql' in res) {
      await loadSqlEngine();
      expect(columnReferences(res.sql, 'SPANNER')).not.toBeUndefined();
    }
  });

  test('Spanner handles deeply nested CASE and IF expressions in linear time', () => {
    const nestCase = (depth: number, leaf: string) => {
      let expr = leaf;
      for (let i = 0; i < depth; i++) expr = `CASE WHEN b THEN ${leaf} ELSE ${expr} END`;
      return expr;
    };
    const nestIf = (depth: number, leaf: string) => {
      let expr = leaf;
      for (let i = 0; i < depth; i++) expr = `IF(b, ${leaf}, ${expr})`;
      return expr;
    };
    const start = performance.now();
    const caseStr = ossieToSpanner(`CAST(${nestCase(20, "'2024-01-15'")} AS TIMESTAMP)`);
    const ifStr = ossieToSpanner(`CAST(${nestIf(22, "'2024-01-15'")} AS TIMESTAMP)`);
    const deepIf = ossieToSpanner(`CAST(${nestIf(200, "'cat'")} AS TIMESTAMP)`);
    const caseDate = ossieToSpanner(`${nestCase(20, 'CURRENT_DATE')} < CURRENT_TIMESTAMP`);
    const ifDate = ossieToSpanner(`${nestIf(22, 'CURRENT_DATE')} < CURRENT_TIMESTAMP`);
    expect(performance.now() - start).toBeLessThan(200);
    const tsRem = [spReminder('TIMESTAMP_UTC')];
    expect('sql' in caseStr && caseStr.sql.startsWith('COALESCE(SAFE.TIMESTAMP(CASE ') && caseStr.reminders).toEqual(tsRem);
    expect('sql' in ifStr && ifStr.sql.startsWith('COALESCE(SAFE.TIMESTAMP(IF(') && ifStr.reminders).toEqual(tsRem);
    expect('sql' in deepIf && deepIf.sql.startsWith('COALESCE(SAFE.TIMESTAMP(IF(') && deepIf.reminders).toEqual(tsRem);
    expect('sql' in caseDate && caseDate.sql.startsWith('TIMESTAMP(CASE ') && caseDate.reminders).toEqual(tsRem);
    expect('sql' in ifDate && ifDate.sql.startsWith('TIMESTAMP(IF(') && ifDate.reminders).toEqual(tsRem);

    // Nested CAST(... AS TIMESTAMP) over non-literal strings stops at the size cap instead of doubling without bound.
    let nested = "'2024-01-15'";
    for (let i = 0; i < 8; i++) nested = `CAST(CONCAT(${nested}, '') AS TIMESTAMP)`;
    expect(ossieToSpanner(nested)).toEqual({
      error: 'kcmd does not translate nested TIMESTAMP casts that expand past the translation size limit',
    });
  });

  test('Spanner handles Unicode regular identifiers (#1085)', () => {
    // Backticked columns, ASCII-only built-ins/types/parts.
    expect(ossieToSpanner('caf\u00E9 + gr\u00F6\u00DFe')).toEqual({sql: '`caf\u00E9` + `gr\u00F6\u00DFe`', reminders: []});
    expect(ossieToSpanner('\u017Fum(x)')).toEqual({error: 'kcmd does not translate \u017Fum'});
    expect(ossieToSpanner('CAST(x AS \u0131nt)')).toEqual({error: 'kcmd does not translate CAST to \u0131nt'});
    expect(ossieToSpanner("DATE_TRUNC('\u017Fecond', d)")).toEqual({
      error: "kcmd does not translate DATE_TRUNC with part '\u017Fecond'",
    });
    expect(ossieToSpanner('DATEADD(\u017Fecond, 1, d)')).toEqual({
      error: "kcmd does not translate DATEADD with part '\u017Fecond'",
    });
  });
});

// A model with one entity, `orders`, whose field `code` has `sql`.
function ordersModel(sql: string): SemanticModel {
  return {
    version: '0.3.0.dev0/google',
    name: 'sales',
    entities: [{name: 'orders', dataSource: 'p.d.orders', keys: ['id'], fields: [{name: 'code', sql}]}],
    relationships: [],
    metrics: [],
  };
}

describe('the routing of OSSIE_SQL_2026 texts', () => {
  const ossieSql = "SPLIT_PART(code_raw, '-', 2)";
  const sql = "SPLIT(code_raw, '-')[SAFE_ORDINAL(2)]";

  test('transpileModel adds the Ossie translator\'s BIGQUERY entry and its reminders, without the transpiler', async () => {
    const {model, warnings} = await transpileModel(ordersModel(ossieSql), {
      target: 'BIGQUERY',
      transpiler: async () => {
        throw new Error('the transpiler is called');
      },
    });
    expect(model.entities[0].fields[0].dialects).toEqual([{dialect: 'BIGQUERY', expression: sql}]);
    expect(warnings).toEqual([
      'field \'orders.code\': transpiled \'OSSIE_SQL_2026\' -> \'BIGQUERY\'',
      `field 'orders.code': ${REMINDER.SPLIT_PART}`,
    ]);
  });

  test('bigQueryTranslation and spannerTranslation give the Ossie translator\'s SQL', async () => {
    await loadSqlEngine();
    expect(bigQueryTranslation({sql: ossieSql}, ['orders'])).toBe(sql);
    expect(spannerTranslation({sql: 'LEFT(code_raw, 3)'}, ['orders'])).toBe('SUBSTRING(code_raw, 1, 3)');
  });

  test('transpileModel round-trips exact literals, LIKE, SUBSTRING, and long-part DATEDIFF', async () => {
    const model: SemanticModel = {
      version: '0.3.0.dev0/google',
      name: 'sales',
      entities: [{
        name: 'orders',
        dataSource: 'p.d.orders',
        keys: ['id'],
        fields: [
          {name: 'tax', sql: 'qty * 0.175 + 1e-10'},
          {name: 'pat', sql: String.raw`code LIKE 'a\%' OR code ILIKE p`},
          {name: 'sub', sql: 'SUBSTRING(code, 0, 3)'},
          {name: 'age_m', sql: 'DATEDIFF(month, created_at, CURRENT_TIMESTAMP)'},
        ],
      }],
      relationships: [],
      metrics: [],
    };
    const bq = await transpileModel(model, {target: 'BIGQUERY'});
    expect(bq.model.entities[0].fields.map(f => f.dialects?.[0].expression)).toEqual([
      "qty * NUMERIC '0.175' + CAST(1e-10 AS FLOAT64)",
      String.raw`code LIKE 'a\\\\%' OR LOWER(code) LIKE LOWER(REPLACE(p, '\\', '\\\\'))`,
      'SUBSTRING(code, 1, 2)',
      'DATE_DIFF(CAST(CURRENT_TIMESTAMP() AS DATE), CAST(created_at AS DATE), MONTH)',
    ]);
    expect(bq.warnings.some(w => w.includes('could not be parsed'))).toBe(false);
    expect(bq.warnings).toContain(`field 'orders.age_m': ${REMINDER.BIGQUERY_DATEDIFF}`);
    expect(bq.warnings).toContain(`field 'orders.age_m': ${REMINDER.TIMESTAMP_UTC}`);
    const sp = await transpileModel(model, {target: 'SPANNER'});
    expect(sp.model.entities[0].fields.map(f => f.dialects?.[0].expression)).toEqual([
      "qty * NUMERIC '0.175' + CAST(1e-10 AS FLOAT64)",
      String.raw`code LIKE 'a\\\\%' OR LOWER(code) LIKE LOWER(REPLACE(p, '\\', '\\\\'))`,
      'SUBSTRING(code, 1, 2)',
      "DATE_DIFF(DATE(CURRENT_TIMESTAMP(), 'UTC'), CAST(created_at AS DATE), MONTH)",
    ]);
    expect(sp.warnings.some(w => w.includes('could not be parsed'))).toBe(false);
    expect(sp.warnings).toContain(`field 'orders.age_m': ${spReminder('SPANNER_CAST_DATE')}`);
    expect(sp.warnings).toContain(`field 'orders.age_m': ${spReminder('SPANNER_TIMESTAMP_UTC')}`);
  });
});

describe('exact literals, LIKE, SUBSTRING, casts, reminders, and DATEDIFF', () => {
  const d29_9 = `${'9'.repeat(29)}.${'9'.repeat(9)}`;
  const d30_0 = `1${'0'.repeat(29)}.`;
  const d38_38 = `${'9'.repeat(38)}.${'9'.repeat(38)}`;
  const d39_0 = `1${'0'.repeat(38)}.`;
  const d0_39 = `0.${'1'.repeat(39)}`;
  const both: Array<[string, string, ...string[]]> = [
    // Exact decimal and approximate numeric literals (shared on BQ and Spanner).
    ['.5 + 5. + -0.175', "NUMERIC '.5' + NUMERIC '5.' + -NUMERIC '0.175'"],
    ['000000000000000000000000000001.5', "NUMERIC '000000000000000000000000000001.5'"],
    [d29_9, `NUMERIC '${d29_9}'`],
    ['1e-10 + 1e3 + 1.5E-3', 'CAST(1e-10 AS FLOAT64) + CAST(1e3 AS FLOAT64) + CAST(1.5E-3 AS FLOAT64)'],
    ['9223372036854775807', '9223372036854775807'],
    ['00009223372036854775807', '00009223372036854775807'],
    ['-9223372036854775808', '-9223372036854775808'],
    ['(-9223372036854775808)', '(-9223372036854775808)'],
    ['-(9223372036854775808)', "-(NUMERIC '9223372036854775808')"],
    ['9223372036854775808', "NUMERIC '9223372036854775808'"],
    ['-9223372036854775809', "-NUMERIC '9223372036854775809'"],
    ['9'.repeat(29), `NUMERIC '${'9'.repeat(29)}'`],
    ['NULL = -9223372036854775808', 'CAST(NULL AS INT64) = -9223372036854775808'],
    ['NULL = 9223372036854775808', "CAST(NULL AS NUMERIC) = NUMERIC '9223372036854775808'"],
    ['NULL = -(9223372036854775808)', "CAST(NULL AS NUMERIC) = -(NUMERIC '9223372036854775808')"],
    ['CAST(-9223372036854775808 AS VARCHAR)', 'CAST(-9223372036854775808 AS STRING)'],
    ['CAST(9223372036854775808 AS VARCHAR)', "CAST(NUMERIC '9223372036854775808' AS STRING)", 'CAST_DECIMAL_TO_STRING'],
    // LIKE / ILIKE backslash escaping (operand untouched).
    [String.raw`'a\b' LIKE 'a\%'`, String.raw`'a\\b' LIKE 'a\\\\%'`],
    [String.raw`s LIKE 'a\_b'`, String.raw`s LIKE 'a\\\\_b'`],
    [String.raw`s LIKE ('a\')`, String.raw`s LIKE 'a\\\\'`],
    [String.raw`s LIKE 'abc'`, String.raw`s LIKE 'abc'`],
    ['s LIKE NULL', 's LIKE CAST(NULL AS STRING)'],
    ['s ILIKE NULL', 'LOWER(s) LIKE LOWER(NULL)'],
    [String.raw`s LIKE (p || '%')`, String.raw`s LIKE REPLACE((p || '%'), '\\', '\\\\')`],
    [String.raw`s ILIKE 'A\%'`, String.raw`LOWER(s) LIKE LOWER('A\\\\%')`],
    // Reachable 3-argument SUBSTRING boundaries and exact integer folding.
    ['SUBSTRING(s, 1, 3)', 'SUBSTRING(s, 1, 3)'],
    ['SUBSTRING(s, 0, 0)', 'SUBSTRING(s, 1, 0)'],
    ['SUBSTRING(s, -2, 3)', 'SUBSTRING(s, 1, 0)'],
    ['SUBSTRING(s, -2, 5)', 'SUBSTRING(s, 1, 2)'],
    ['SUBSTRING(s, 0, -0)', 'SUBSTRING(s, 1, 0)'],
    ['SUBSTRING(s, 0, -1)', 'SUBSTRING(s, 1, -1)'],
    ['SUBSTRING(s, 0, k)', 'SUBSTRING(s, 1, IF(k > 0, GREATEST(k - 1, 0), k))'],
    ['SUBSTRING(s, -2, a + b)', 'SUBSTRING(s, 1, IF(a + b > 0, GREATEST(a + b - 3, 0), a + b))'],
    ['SUBSTRING(s, 0, 999999999999999999)', 'SUBSTRING(s, 1, 999999999999999998)'],
    ['SUBSTRING(s, 0, 9223372036854775807)', 'SUBSTRING(s, 1, 9223372036854775806)'],
    ['SUBSTRING(s, -9223372036854775808, 5)', 'SUBSTRING(s, 1, 0)'],
    ['SUBSTRING(s, -9223372036854775808, k)',
     'SUBSTRING(s, GREATEST(-9223372036854775808, 1), IF(k > 0, GREATEST(k - 1 + LEAST(-9223372036854775808, 1), 0), k))'],
    ['SUBSTRING(s, -9223372036854775806, k)', 'SUBSTRING(s, 1, IF(k > 0, GREATEST(k - 9223372036854775807, 0), k))'],
    ['SUBSTRING(s, n, 0)', 'SUBSTRING(s, GREATEST(n, 1), 0)'],
    ['SUBSTRING(s, n, 3)', 'SUBSTRING(s, GREATEST(n, 1), GREATEST(3 - 1 + LEAST(n, 1), 0))'],
    ['SUBSTRING(s, n, 9223372036854775807)',
     'SUBSTRING(s, GREATEST(n, 1), GREATEST(9223372036854775807 - 1 + LEAST(n, 1), 0))'],
    ['SUBSTRING(s, n, -1)', 'SUBSTRING(s, GREATEST(n, 1), -1)'],
    ['SUBSTRING(s, n, k)', 'SUBSTRING(s, GREATEST(n, 1), IF(k > 0, GREATEST(k - 1 + LEAST(n, 1), 0), k))'],
    ['SUBSTRING(s, NULL, 3)', 'SUBSTRING(s, NULL, 3)'],
    ['SUBSTRING(s, 0, NULL)', 'SUBSTRING(s, 0, NULL)'],
    ['SUBSTRING(s, (0), (3))', 'SUBSTRING(s, 1, 2)'],
    ['SUBSTRING(s, - -2, 3)', 'SUBSTRING(s, - -2, 3)'],
    ['SUBSTRING(s, -9223372036854775807, k)',
     'SUBSTRING(s, GREATEST(-9223372036854775807, 1), IF(k > 0, GREATEST(k - 1 + LEAST(-9223372036854775807, 1), 0), k))'],
    // Unparameterized DECIMAL/NUMERIC cast rounding and string-to-number reminders.
    ['CAST(1.5 AS DECIMAL)', "ROUND(CAST(NUMERIC '1.5' AS NUMERIC))"],
    ['CAST(-1.5 AS DECIMAL)', "ROUND(CAST(-NUMERIC '1.5' AS NUMERIC))"],
    ['TRY_CAST(2.4 AS NUMERIC)', "SAFE.ROUND(SAFE_CAST(NUMERIC '2.4' AS NUMERIC))"],
    [`TRY_CAST(${'9'.repeat(29)}.5 AS DECIMAL)`, `SAFE.ROUND(SAFE_CAST(NUMERIC '${'9'.repeat(29)}.5' AS NUMERIC))`],
    ["CAST('1.5' AS DECIMAL)", "ROUND(CAST('1.5' AS NUMERIC))", 'CAST_STRING_TO_NUMBER'],
    ["TRY_CAST('12.5' AS INT)", "SAFE_CAST('12.5' AS INT64)", 'CAST_STRING_TO_NUMBER'],
    ['CAST(1 AS DOUBLE) + CAST(1e2 AS INT) + CAST(TRUE AS INT) + CAST(NULL AS INT)',
     'CAST(1 AS FLOAT64) + CAST(CAST(1e2 AS FLOAT64) AS INT64) + CAST(TRUE AS INT64) + CAST(NULL AS INT64)'],
    // Boolean and typed casts to VARCHAR/STRING, plus NULL comparison typing.
    ['NULL = (x > 0)', 'CAST(NULL AS BOOL) = (x > 0)'],
    ['CAST(true AS VARCHAR)', 'UPPER(CAST(TRUE AS STRING))'],
    ['TRY_CAST(x > 0 AS VARCHAR(2))', 'SUBSTRING(UPPER(SAFE_CAST(x > 0 AS STRING)), 1, 2)', 'VARCHAR'],
    ["CAST(CONTAINS(s, 'a') AS STRING)", "UPPER(CAST((STRPOS(s, 'a') > 0) AS STRING))"],
    ["CAST(STARTSWITH(s, 'a') AS STRING)", "UPPER(CAST(STARTS_WITH(s, 'a') AS STRING))"],
    ["CAST(ENDSWITH(s, 'a') AS STRING)", "UPPER(CAST(ENDS_WITH(s, 'a') AS STRING))"],
    ["CAST(REGEXP_LIKE(s, 'a') AS STRING)", "UPPER(CAST(REGEXP_CONTAINS(s, 'a') AS STRING))", 'REGEXP_LIKE'],
    ['CAST(COALESCE(NULL, true, false) AS STRING)', 'UPPER(CAST(COALESCE(NULL, TRUE, FALSE) AS STRING))'],
    ['CAST(CASE WHEN b THEN true ELSE false END AS STRING)', 'UPPER(CAST(CASE WHEN b THEN TRUE ELSE FALSE END AS STRING))'],
    ['CAST(IF(b, true, false) AS STRING)', 'UPPER(CAST(IF(b, TRUE, FALSE) AS STRING))'],
    ['CAST(NULLIF(true, x) AS STRING)', 'UPPER(CAST(NULLIF(TRUE, x) AS STRING))'],
    ['CAST(x IS NULL AS STRING)', 'UPPER(CAST(x IS NULL AS STRING))'],
    ['CAST(x BETWEEN 1 AND 2 AS STRING)', 'UPPER(CAST(x BETWEEN 1 AND 2 AS STRING))'],
    ['CAST(x IN (1) AS STRING)', 'UPPER(CAST(x IN (1) AS STRING))'],
    ["CAST(s LIKE 'a' AS STRING)", "UPPER(CAST(s LIKE 'a' AS STRING))"],
    ['CAST(x IS DISTINCT FROM y AS STRING)', 'UPPER(CAST(x IS DISTINCT FROM y AS STRING))'],
    ['CAST(NOT b AS STRING)', 'UPPER(CAST(NOT b AS STRING))'],
    ['CAST(b AND c AS STRING)', 'UPPER(CAST(b AND c AS STRING))'],
    ['CAST(b OR c AS STRING)', 'UPPER(CAST(b OR c AS STRING))'],
    ['CAST(1.5 AS VARCHAR)', "CAST(NUMERIC '1.5' AS STRING)", 'CAST_DECIMAL_TO_STRING'],
    ["CAST(1 AS VARCHAR) || CAST('a' AS VARCHAR) || CAST(1e3 AS VARCHAR) || CAST(NULL AS VARCHAR)",
     "CAST(1 AS STRING) || CAST('a' AS STRING) || CAST(CAST(1e3 AS FLOAT64) AS STRING) || CAST(NULL AS STRING)"],
    // Cross-target reminders on and off.
    ['REGEXP_EXTRACT(s, p)', 'REGEXP_EXTRACT(s, p)', 'REGEXP_EXTRACT'],
    ['REGEXP_EXTRACT(s, NULL)', 'REGEXP_EXTRACT(s, NULL)'],
    ["REGEXP_EXTRACT(s, 'abc')", "REGEXP_EXTRACT(s, 'abc')"],
    ['REGEXP_LIKE(s, p)', 'REGEXP_CONTAINS(s, p)', 'REGEXP_LIKE'],
    ['1e1 % 2', 'MOD(CAST(1e1 AS FLOAT64), 2)', 'MOD_FLOAT'],
    ['MOD(1e1, 2)', 'MOD(CAST(1e1 AS FLOAT64), 2)', 'MOD_FLOAT'],
    ['CAST(-0.175 AS VARCHAR)', "CAST(-NUMERIC '0.175' AS STRING)", 'CAST_DECIMAL_TO_STRING'],
    ['CAST(-1 AS VARCHAR)', 'CAST(-1 AS STRING)'],
    ['5 % 2 + -1 % 2 + MOD(5.5, 2) + MOD(NULL, 2)', "MOD(5, 2) + MOD(-1, 2) + MOD(NUMERIC '5.5', 2) + MOD(NULL, 2)"],
    ['-1e1 % 2', 'MOD(-CAST(1e1 AS FLOAT64), 2)', 'MOD_FLOAT'],
    ['NULLIF(NULL, CURRENT_TIMESTAMP)', 'NULLIF(CAST(NULL AS TIMESTAMP), CURRENT_TIMESTAMP())', 'TIMESTAMP_UTC'],
    ['NULLIF(CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)', 'NULLIF(CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP())', 'TIMESTAMP_UTC'],
    ['NULLIF(CURRENT_DATE, CURRENT_DATE)', ''],
    ['NULLIF(CURRENT_DATE, NULL)', ''],
  ];

  test.each(both)('both targets: %s', (text, expected, ...rems) => {
    expect('error' in validateOssieSql(text)).toBe(false);
    const bq = ossieToBigQuery(text);
    const sp = ossieToSpanner(text);
    if (expected) {
      expect(bq).toEqual({sql: expected, reminders: rems.map(r => REMINDER[r as keyof typeof REMINDER])});
      expect(sp).toEqual({sql: expected, reminders: rems.map(spReminder)});
    } else {
      expect('reminders' in bq && bq.reminders).toEqual(rems.map(r => REMINDER[r as keyof typeof REMINDER]));
      expect('reminders' in sp && sp.reminders).toEqual(rems.map(spReminder));
    }
  });

  // Direct translator coverage only: 2-arg SUBSTRING is rejected by validateOssieSql.
  test.each<[string, string]>([
    ['SUBSTRING(s, 1)', 'SUBSTRING(s, 1)'],
    ['SUBSTRING(s, 0)', 'SUBSTRING(s, 1)'],
    ['SUBSTRING(s, -2)', 'SUBSTRING(s, 1)'],
    ['SUBSTRING(s, n)', 'SUBSTRING(s, GREATEST(n, 1))'],
    ['SUBSTRING(s, -9223372036854775808)', 'SUBSTRING(s, 1)'],
  ])('direct translator 2-arg SUBSTRING: %s', (text, expected) => {
    expect(ossieToBigQuery(text)).toEqual({sql: expected, reminders: []});
    expect(ossieToSpanner(text)).toEqual({sql: expected, reminders: []});
  });

  // Direct translator coverage only: computed RANGE offsets are rejected by validateOssieSql.
  test.each<[string, string]>([
    ['SUM(x) OVER (ORDER BY amount NULLS FIRST RANGE BETWEEN POWER(2, 63) PRECEDING AND CURRENT ROW)',
     'SUM(x) OVER (ORDER BY amount NULLS FIRST RANGE BETWEEN 9223372036854780000.0 PRECEDING AND CURRENT ROW)'],
    ['SUM(x) OVER (ORDER BY amount NULLS FIRST RANGE BETWEEN 1e19 + 0 PRECEDING AND CURRENT ROW)',
     'SUM(x) OVER (ORDER BY amount NULLS FIRST RANGE BETWEEN 10000000000000000000.0 PRECEDING AND CURRENT ROW)'],
    ['SUM(x) OVER (ORDER BY amount NULLS FIRST RANGE BETWEEN 1.5e20 + 0 PRECEDING AND CURRENT ROW)',
     'SUM(x) OVER (ORDER BY amount NULLS FIRST RANGE BETWEEN 150000000000000000000.0 PRECEDING AND CURRENT ROW)'],
  ])('direct translator computed approx RANGE > INT64_MAX: %s', (text, expected) => {
    expect(ossieToBigQuery(text)).toEqual({sql: expected, reminders: []});
  });

  const bqOnly: Row[] = [
    ['123456789012345678901234567890', "BIGNUMERIC '123456789012345678901234567890'"],
    ['9'.repeat(38), `BIGNUMERIC '${'9'.repeat(38)}'`],
    [`NULL = 1${'0'.repeat(29)}`, `CAST(NULL AS BIGNUMERIC) = BIGNUMERIC '1${'0'.repeat(29)}'`],
    [`1${'0'.repeat(38)}`, `kcmd does not translate integer literal 1${'0'.repeat(38)}, which exceeds 38 integer digits for BigQuery BIGNUMERIC`],
    [d30_0, `BIGNUMERIC '${d30_0}'`],
    ['0.1234567890', "BIGNUMERIC '0.1234567890'"],
    ['0.0000000000', "BIGNUMERIC '0.0000000000'"],
    [d38_38, `BIGNUMERIC '${d38_38}'`],
    [d39_0, `kcmd does not translate decimal literal ${d39_0}, which exceeds 38 integer or fractional digits for BigQuery BIGNUMERIC`],
    [d0_39, `kcmd does not translate decimal literal ${d0_39}, which exceeds 38 integer or fractional digits for BigQuery BIGNUMERIC`],
    ["CAST(x AS VARCHAR(2)) LIKE REGEXP_EXTRACT(p, '(a)')",
     String.raw`SUBSTRING(CAST(x AS STRING), 1, 2) LIKE REPLACE(REGEXP_EXTRACT(p, '(a)'), '\\', '\\\\')`,
     'CAST_BOOL_TO_STRING', 'CAST_DECIMAL_TO_STRING', 'VARCHAR', 'REGEXP_EXTRACT'],
    ['TRY_CAST(1 AS DECIMAL(4, 0)) LIKE TRY_CAST(2 AS DECIMAL(4, 1))',
     'kcmd does not translate TRY_CAST to DECIMAL(4, 0)'],
    ['SUBSTRING(s, 0, TRY_CAST(2 AS DECIMAL(4, 0)))', 'kcmd does not translate TRY_CAST to DECIMAL(4, 0)'],
    ['LAG(x, 1, 0.5) OVER (ORDER BY x)', "LAG(x, 1, NUMERIC '0.5') OVER (ORDER BY x NULLS LAST)"],
    ['SUM(x) OVER (ORDER BY amount NULLS FIRST RANGE BETWEEN 0.5 PRECEDING AND CURRENT ROW)',
     'SUM(x) OVER (ORDER BY amount NULLS FIRST RANGE BETWEEN 0.5 PRECEDING AND CURRENT ROW)'],
    ['APPROX_PERCENTILE(x, CAST(0.49 AS DECIMAL))', 'APPROX_QUANTILES(x, 100)[OFFSET(0)]'],
    ['APPROX_PERCENTILE(x, CAST(0.5 AS DECIMAL))', 'APPROX_QUANTILES(x, 100)[OFFSET(100)]'],
    ['APPROX_PERCENTILE(x, CAST(0.5 AS NUMERIC))', 'APPROX_QUANTILES(x, 100)[OFFSET(100)]'],
    ['APPROX_PERCENTILE(x, 1 + CAST(-0.5 AS DECIMAL))', 'APPROX_QUANTILES(x, 100)[OFFSET(0)]'],
    ['NULL = CAST(x AS DECIMAL(38, 2))', 'CAST(NULL AS BIGNUMERIC) = CAST(x AS BIGNUMERIC(38, 2))', 'CAST_STRING_TO_NUMBER'],
    ['CAST(flag AS VARCHAR)', 'CAST(flag AS STRING)', 'CAST_BOOL_TO_STRING', 'CAST_DECIMAL_TO_STRING'],
    ['CAST(COALESCE(true, x) AS VARCHAR)', 'CAST(COALESCE(TRUE, x) AS STRING)', 'CAST_BOOL_TO_STRING', 'CAST_DECIMAL_TO_STRING'],
    ['CAST(COALESCE(x, true) AS VARCHAR)', 'CAST(COALESCE(x, TRUE) AS STRING)', 'CAST_BOOL_TO_STRING', 'CAST_DECIMAL_TO_STRING'],
    ['CAST(-true AS STRING)', 'CAST(-TRUE AS STRING)', 'CAST_BOOL_TO_STRING', 'CAST_DECIMAL_TO_STRING'],
    ['CAST(0.1234567890 AS VARCHAR)', "CAST(BIGNUMERIC '0.1234567890' AS STRING)", 'CAST_DECIMAL_TO_STRING'],
    ['CAST(CAST(x AS DECIMAL(38, 2)) AS VARCHAR)', 'CAST(CAST(x AS BIGNUMERIC(38, 2)) AS STRING)', 'CAST_STRING_TO_NUMBER', 'CAST_DECIMAL_TO_STRING'],
    ["CAST(CURRENT_DATE AS VARCHAR) || CAST(TIMESTAMP_NTZ '2024-01-01 00:00:00' AS VARCHAR) || CAST(TIME '10:00:00' AS VARCHAR)",
     "CAST(CURRENT_DATE() AS STRING) || CAST(DATETIME '2024-01-01 00:00:00' AS STRING) || CAST(TIME '10:00:00' AS STRING)"],
    ['NULLIF(CURRENT_DATE, CURRENT_TIMESTAMP)', 'NULLIF(CAST(CURRENT_DATE() AS TIMESTAMP), CURRENT_TIMESTAMP())', 'NULLIF_PROMOTE', 'TIMESTAMP_UTC'],
    ["NULLIF(CURRENT_DATE, TIMESTAMP_NTZ '2024-01-01 00:00:00')", "NULLIF(CURRENT_DATE(), DATETIME '2024-01-01 00:00:00')", 'NULLIF_PROMOTE'],
    ["NULLIF(d, TIMESTAMP_NTZ '2024-01-01 00:00:00')", "NULLIF(d, DATETIME '2024-01-01 00:00:00')", 'NULLIF_PROMOTE'],
    ['NULLIF(CURRENT_DATE, d)', 'NULLIF(CURRENT_DATE(), d)', 'NULLIF_PROMOTE'],
    ["d = TIMESTAMP_NTZ '2024-01-01 00:00:00'", "CAST(d AS DATETIME) = DATETIME '2024-01-01 00:00:00'", 'BIGQUERY_COMPARE_DATE'],
    ['d IS DISTINCT FROM CURRENT_DATE', 'CAST(d AS DATETIME) IS DISTINCT FROM CAST(CURRENT_DATE() AS DATETIME)', 'BIGQUERY_COMPARE_DATE'],
    ['COALESCE(d, CURRENT_DATE)', 'COALESCE(d, CURRENT_DATE())'],
    ["DATE '2024-01-01' = CURRENT_DATE", "DATE '2024-01-01' = CURRENT_DATE()"],
    ['DATEADD(month, 1, d)', 'DATE_ADD(d, INTERVAL 1 MONTH)', 'BIGQUERY_DATEADD_LONG'],
    ['DATEADD(week, 1, CURRENT_DATE)', 'DATE_ADD(CURRENT_DATE(), INTERVAL 1 WEEK)'],
    ['DATEADD(week, 1, NULL)', 'DATE_ADD(NULL, INTERVAL 1 WEEK)'],
    ['EXTRACT(HOUR FROM NULL)', 'EXTRACT(HOUR FROM NULL)'],
    ["DATEDIFF(hour, DATE '2024-01-01', ts)",
     "DATE_DIFF(DATE_TRUNC(CAST(ts AS DATETIME), HOUR), DATE_TRUNC(CAST(DATE '2024-01-01' AS DATETIME), HOUR), HOUR)",
     'BIGQUERY_DATEDIFF', 'BIGQUERY_COMPARE_DATE'],
    ['DATEDIFF(week, d1, d2)', 'DATE_DIFF(CAST(d2 AS DATE), CAST(d1 AS DATE), ISOWEEK)', 'BIGQUERY_DATEDIFF'],
    ["DATEDIFF(month, DATE '2024-01-01', CURRENT_DATE)", "DATE_DIFF(CURRENT_DATE(), DATE '2024-01-01', MONTH)"],
    ["DATEDIFF(quarter, TIMESTAMP_NTZ '2024-01-01 00:00:00', TIMESTAMP_NTZ '2024-04-01 00:00:00')",
     "DATE_DIFF(CAST(DATETIME '2024-04-01 00:00:00' AS DATE), CAST(DATETIME '2024-01-01 00:00:00' AS DATE), QUARTER)"],
    ["DATEDIFF(year, TIMESTAMP '2024-01-01 00:00:00', CURRENT_TIMESTAMP)",
     "DATE_DIFF(CAST(CURRENT_TIMESTAMP() AS DATE), CAST(TIMESTAMP '2024-01-01 00:00:00' AS DATE), YEAR)", 'TIMESTAMP_UTC'],
    ["DATEDIFF(month, DATE '2024-01-01', NULL)", "DATE_DIFF(NULL, DATE '2024-01-01', MONTH)"],
    ['DATEDIFF(month, NULL, CURRENT_TIMESTAMP)', 'DATE_DIFF(CAST(CURRENT_TIMESTAMP() AS DATE), NULL, MONTH)', 'TIMESTAMP_UTC'],
    ['DATEDIFF(month, NULL, NULL)', 'DATE_DIFF(NULL, NULL, MONTH)'],
    ["DATEDIFF(month, CAST(a AS VARCHAR), REGEXP_EXTRACT(b, '(x)'))",
     "DATE_DIFF(CAST(REGEXP_EXTRACT(b, '(x)') AS DATE), CAST(CAST(a AS STRING) AS DATE), MONTH)",
     'BIGQUERY_DATEDIFF', 'CAST_BOOL_TO_STRING', 'CAST_DECIMAL_TO_STRING', 'REGEXP_EXTRACT'],

    // LAG/LEAD 3rd default argument must be constant on BigQuery (b/601549182).
    ['LAG(x, 1, y) OVER (ORDER BY x)',
     'kcmd does not translate LAG with non-constant default y, since BigQuery takes only a constant there'],
    ['LEAD(x, 1, y + 1) OVER (ORDER BY x)',
     'kcmd does not translate LEAD with non-constant default y + 1, since BigQuery takes only a constant there'],
    ['LAG(x, 1, COALESCE(y, 0)) OVER (ORDER BY x)',
     'kcmd does not translate LAG with non-constant default COALESCE(y, 0), since BigQuery takes only a constant there'],
    ['LAG(x, 1, CAST(y AS INTEGER)) OVER (ORDER BY x)',
     'kcmd does not translate LAG with non-constant default CAST(y AS INTEGER), since BigQuery takes only a constant there'],
    ['LAG(x, 1, CASE WHEN y > 0 THEN 1 ELSE 0 END) OVER (ORDER BY x)',
     'kcmd does not translate LAG with non-constant default CASE WHEN y > 0 THEN 1 ELSE 0 END, since BigQuery takes only a constant there'],
    ['LAG(x, 1, CURRENT_DATE) OVER (ORDER BY x)',
     'LAG(x, 1, CURRENT_DATE()) OVER (ORDER BY x NULLS LAST)'],
    ['LEAD(x, 1, CURRENT_TIMESTAMP()) OVER (ORDER BY x)',
     'LEAD(x, 1, CURRENT_TIMESTAMP()) OVER (ORDER BY x NULLS LAST)', 'TIMESTAMP_UTC'],
    ['LAG(x, 1, DATEADD(day, y, DATE \'2024-01-01\')) OVER (ORDER BY x)',
     'kcmd does not translate LAG with non-constant default DATEADD(day, y, DATE \'2024-01-01\'), since BigQuery takes only a constant there'],
    ['LAG(x, 1, NULL) OVER (ORDER BY x)', 'LAG(x, 1, NULL) OVER (ORDER BY x NULLS LAST)'],
    ['LEAD(x, 1, -1 + 2) OVER (ORDER BY x)', 'LEAD(x, 1, -1 + 2) OVER (ORDER BY x NULLS LAST)'],
    ['LAG(x, 1, CAST(0 AS DECIMAL(5, 2))) OVER (ORDER BY x)',
     'LAG(x, 1, CAST(0 AS NUMERIC(5, 2))) OVER (ORDER BY x NULLS LAST)'],
    ['LAG(x, 1, CASE WHEN 1 = 1 THEN 0 ELSE 1 END) OVER (ORDER BY x)',
     'LAG(x, 1, CASE WHEN 1 = 1 THEN 0 ELSE 1 END) OVER (ORDER BY x NULLS LAST)'],
    ['LAG(x, 1, DATEADD(day, 1, DATE \'2024-01-01\')) OVER (ORDER BY x)',
     'LAG(x, 1, DATE_ADD(DATE \'2024-01-01\', INTERVAL 1 DAY)) OVER (ORDER BY x NULLS LAST)'],

    // Window functions requiring ORDER BY on BigQuery (b/601549262).
    ['FIRST_VALUE(x) OVER ()',
     'kcmd does not translate FIRST_VALUE over a window without ORDER BY, since BigQuery requires ORDER BY there'],
    ['LAST_VALUE(x) OVER (PARTITION BY region)',
     'kcmd does not translate LAST_VALUE over a window without ORDER BY, since BigQuery requires ORDER BY there'],
    ['NTH_VALUE(x, 2) OVER ()',
     'kcmd does not translate NTH_VALUE over a window without ORDER BY, since BigQuery requires ORDER BY there'],
    ['FIRST_VALUE(x) OVER (ROWS UNBOUNDED PRECEDING)',
     'kcmd does not translate FIRST_VALUE over a window without ORDER BY, since BigQuery requires ORDER BY there'],
    ['ROW_NUMBER() OVER ()', 'ROW_NUMBER() OVER ()'],
    ['ROW_NUMBER() OVER (PARTITION BY region)', 'ROW_NUMBER() OVER (PARTITION BY region)'],

    // Exact BigInt decimal folding for percentiles and constants (b/601548116).
    ['PERCENTILE_CONT(ROUND(CAST(0.145 AS DECIMAL(5, 3)), 2)) WITHIN GROUP (ORDER BY x) OVER ()',
     'PERCENTILE_CONT(x, 0.15) OVER ()'],
    ['PERCENTILE_CONT(ROUND(CAST(0.145 AS DECIMAL(5, 3)), 2)) WITHIN GROUP (ORDER BY x)',
     'APPROX_QUANTILES(x, 100)[OFFSET(15)]', 'PERCENTILE'],
    ['PERCENTILE_CONT(TRUNC(CAST(0.290 AS DECIMAL(5, 3)), 2)) WITHIN GROUP (ORDER BY x) OVER ()',
     'PERCENTILE_CONT(x, 0.29) OVER ()'],
    ['PERCENTILE_CONT(TRUNC(CAST(0.290 AS DECIMAL(5, 3)), 2)) WITHIN GROUP (ORDER BY x)',
     'APPROX_QUANTILES(x, 100)[OFFSET(29)]', 'PERCENTILE'],
    ['PERCENTILE_CONT(1 + ROUND(-0.145, 2)) WITHIN GROUP (ORDER BY x) OVER ()',
     'PERCENTILE_CONT(x, 0.85) OVER ()'],
    ['PERCENTILE_CONT(ABS(ROUND(-0.145, 2))) WITHIN GROUP (ORDER BY x) OVER ()',
     'PERCENTILE_CONT(x, 0.15) OVER ()'],
    ['PERCENTILE_CONT(ROUND(125, -400)) WITHIN GROUP (ORDER BY x) OVER ()',
     'PERCENTILE_CONT(x, 0) OVER ()'],
    ['SUM(x) OVER (ORDER BY y NULLS FIRST RANGE BETWEEN 1e50 PRECEDING AND CURRENT ROW)',
     'SUM(x) OVER (ORDER BY y NULLS FIRST RANGE BETWEEN 1e50 PRECEDING AND CURRENT ROW)'],
    ['SUM(x) OVER (ORDER BY y NULLS FIRST RANGE BETWEEN 1.5e20 PRECEDING AND CURRENT ROW)',
     'SUM(x) OVER (ORDER BY y NULLS FIRST RANGE BETWEEN 1.5e20 PRECEDING AND CURRENT ROW)'],
    ['SUM(x) OVER (ORDER BY y NULLS FIRST RANGE BETWEEN 9223372036854775808 PRECEDING AND CURRENT ROW)',
     'SUM(x) OVER (ORDER BY y NULLS FIRST RANGE BETWEEN 9223372036854775808.0 PRECEDING AND CURRENT ROW)'],
    ['PERCENTILE_CONT(ROUND(29 / 200, 2)) WITHIN GROUP (ORDER BY x) OVER ()',
     'PERCENTILE_CONT(x, 0.15) OVER ()'],
    ['PERCENTILE_CONT(ROUND(0.145, 1000)) WITHIN GROUP (ORDER BY x) OVER ()',
     'PERCENTILE_CONT(x, 0.145) OVER ()'],
    ['PERCENTILE_CONT(ROUND(125, -1) / 1000) WITHIN GROUP (ORDER BY x) OVER () + PERCENTILE_DISC(TRUNC(129, -1) / 1000) WITHIN GROUP (ORDER BY x) OVER ()',
     'PERCENTILE_CONT(x, 0.13) OVER () + PERCENTILE_DISC(x, 0.12) OVER ()'],

    // SQL:2003 Core default precisions TIME(0) and TIMESTAMP(6) (b/601548664).
    ['CAST(s AS TIME(0))', 'CAST(s AS TIME)'],
    ['TRY_CAST(s AS TIME(0))', 'SAFE_CAST(s AS TIME)'],
    ['CAST(s AS TIMESTAMP(6))', 'CAST(s AS TIMESTAMP)', 'TIMESTAMP_UTC'],
    ['TRY_CAST(s AS TIMESTAMP(6))', 'SAFE_CAST(s AS TIMESTAMP)', 'TIMESTAMP_UTC'],
    ['CAST(s AS TIMESTAMP(0))', 'kcmd does not translate CAST to TIMESTAMP(0)'],
    ['PERCENT_RANK() OVER ()',
     'kcmd does not translate PERCENT_RANK over a window without ORDER BY, since BigQuery requires ORDER BY there'],
    ['CUME_DIST() OVER (PARTITION BY region)',
     'kcmd does not translate CUME_DIST over a window without ORDER BY, since BigQuery requires ORDER BY there'],
    ['LAG(x, 1, SUM(1)) OVER (ORDER BY x)',
     'kcmd does not translate LAG with non-constant default SUM(1), since BigQuery takes only a constant there'],
    ['APPROX_PERCENTILE(x, 1 + 0.00000000000000001)',
     'kcmd does not translate APPROX_PERCENTILE with the fraction 1 + 0.00000000000000001, since a fraction is at most 1'],
    // Exponent literals fold as approximate FLOAT64 (SQL:2003 5.3 SR 20-21),
    // while bare literal positions preserve text and exact integer bounds.
    ['APPROX_PERCENTILE(x, 9007199254740993e0 - 9007199254740992e0)',
     'APPROX_QUANTILES(x, 100)[OFFSET(0)]'],
    ['PERCENTILE_CONT(ROUND(1.45e-1, 2)) WITHIN GROUP (ORDER BY x) OVER ()',
     'PERCENTILE_CONT(x, 0.14) OVER ()'],
    ['SUM(x) OVER (ORDER BY CAST(1 AS INTEGER) NULLS FIRST RANGE BETWEEN 9007199254740993e0 PRECEDING AND CURRENT ROW)',
     'SUM(x) OVER (ORDER BY CAST(1 AS INT64) NULLS FIRST RANGE BETWEEN 9007199254740992 PRECEDING AND CURRENT ROW)'],
    ['SUM(x) OVER (ORDER BY CAST(1 AS INTEGER) NULLS FIRST RANGE BETWEEN 9223372036854775807e0 PRECEDING AND CURRENT ROW)',
     'kcmd does not translate the frame offset 9223372036854775807e0, since BigQuery takes only a literal INT64 of 0 or more there'],
    ['SUM(x) OVER (ORDER BY CAST(1 AS INTEGER) NULLS FIRST RANGE BETWEEN 9223372036854775807 PRECEDING AND CURRENT ROW)',
     'SUM(x) OVER (ORDER BY CAST(1 AS INT64) NULLS FIRST RANGE BETWEEN 9223372036854775807 PRECEDING AND CURRENT ROW)'],
    ['SUM(x) OVER (ORDER BY CAST(1 AS INTEGER) NULLS FIRST RANGE BETWEEN 9223372036854775808e0 PRECEDING AND CURRENT ROW)',
     'kcmd does not translate the frame offset 9223372036854775808e0, since BigQuery takes only a literal INT64 of 0 or more there'],
    ['SUM(x) OVER (ORDER BY y NULLS FIRST RANGE BETWEEN 1e-400 PRECEDING AND CURRENT ROW)',
     'kcmd does not translate the frame offset 1e-400, since BigQuery takes only a literal number of 0 or more there'],
    ['APPROX_PERCENTILE(x, +1e-400)',
     'kcmd does not translate APPROX_PERCENTILE with the fraction +1e-400, since BigQuery takes only a literal number of 0 or more there'],
    ['PERCENTILE_CONT(+1e-400) WITHIN GROUP (ORDER BY x) OVER ()',
     'kcmd does not translate PERCENTILE_CONT with the fraction +1e-400, since BigQuery takes only a literal number of 0 or more there'],
    ['APPROX_PERCENTILE(x, 0 + 1e-400)',
     'kcmd does not translate APPROX_PERCENTILE with the fraction 0 + 1e-400, since BigQuery takes only a literal number of 0 or more there'],
    ['APPROX_PERCENTILE(x, 0e-400)',
     'APPROX_QUANTILES(x, 100)[OFFSET(0)]'],
    [`APPROX_PERCENTILE(x, +0.${'0'.repeat(330)}1)`,
     `kcmd does not translate APPROX_PERCENTILE with the fraction +0.${'0'.repeat(330)}1, since BigQuery takes only a literal number of 0 or more there`],
    [`APPROX_PERCENTILE(x, 1 + 0.${'0'.repeat(100)}1)`,
     `kcmd does not translate APPROX_PERCENTILE with the fraction 1 + 0.${'0'.repeat(100)}1, since BigQuery takes only a literal number of 0 or more there`],
    [`APPROX_PERCENTILE(x, 1 + 0.${'0'.repeat(55)}1 * 0.${'0'.repeat(55)}1)`,
     `kcmd does not translate APPROX_PERCENTILE with the fraction 1 + 0.${'0'.repeat(55)}1 * 0.${'0'.repeat(55)}1, since BigQuery takes only a literal number of 0 or more there`],
    [`PERCENTILE_CONT(ROUND(4.${'9'.repeat(100)}, -1) / 10) WITHIN GROUP (ORDER BY x) OVER ()`,
     'PERCENTILE_CONT(x, 0) OVER ()'],
    [`PERCENTILE_CONT(ROUND(5${'0'.repeat(103)}, -104) / 1e104) WITHIN GROUP (ORDER BY x) OVER ()`,
     'PERCENTILE_CONT(x, 1) OVER ()'],
    [`PERCENTILE_CONT(ROUND(5${'0'.repeat(199)}, -200) / 1e200) WITHIN GROUP (ORDER BY x) OVER ()`,
     `kcmd does not translate PERCENTILE_CONT with the fraction ROUND(5${'0'.repeat(199)}, -200) / 1e200, since BigQuery takes only a literal number of 0 or more there`],
    ['PERCENTILE_CONT(ROUND(0.5, 0.5)) WITHIN GROUP (ORDER BY x) OVER ()',
     'kcmd does not translate PERCENTILE_CONT with the fraction ROUND(0.5, 0.5), since BigQuery takes only a literal number of 0 or more there'],
    ['PERCENTILE_CONT(ROUND(0.5e0, 0.5e0)) WITHIN GROUP (ORDER BY x) OVER ()',
     'kcmd does not translate PERCENTILE_CONT with the fraction ROUND(0.5e0, 0.5e0), since BigQuery takes only a literal number of 0 or more there'],
    ['APPROX_PERCENTILE(x, 1 + POWER(0.0000000001, 11))',
     'APPROX_QUANTILES(x, 100)[OFFSET(100)]'],
    ['APPROX_PERCENTILE(x, 1 + POWER(10, -20))',
     'APPROX_QUANTILES(x, 100)[OFFSET(100)]'],
    ['APPROX_PERCENTILE(x, POWER(10, -400))',
     'kcmd does not translate APPROX_PERCENTILE with the fraction POWER(10, -400), since BigQuery takes only a literal number of 0 or more there'],
    [`APPROX_PERCENTILE(x, 1 + 1 / 1${'0'.repeat(101)})`,
     `kcmd does not translate APPROX_PERCENTILE with the fraction 1 + 1 / 1${'0'.repeat(101)}, since BigQuery takes only a literal number of 0 or more there`],
    ['APPROX_PERCENTILE(x, 1 + 1 / 300000000000000000)',
     'kcmd does not translate APPROX_PERCENTILE with the fraction 1 + 1 / 300000000000000000, since BigQuery takes only a literal number of 0 or more there'],
    ['PERCENTILE_CONT(CASE WHEN 1 % 0 = 0 THEN 0.5 ELSE 0.25 END) WITHIN GROUP (ORDER BY x) OVER ()',
     'kcmd does not translate PERCENTILE_CONT with the fraction CASE WHEN 1 % 0 = 0 THEN 0.5 ELSE 0.25 END, since BigQuery takes only a literal number of 0 or more there'],
    ['PERCENTILE_CONT(CASE WHEN 1 / 0 > 0 THEN 0.5 ELSE 0.25 END) WITHIN GROUP (ORDER BY x) OVER ()',
     'kcmd does not translate PERCENTILE_CONT with the fraction CASE WHEN 1 / 0 > 0 THEN 0.5 ELSE 0.25 END, since BigQuery takes only a literal number of 0 or more there'],
    ['APPROX_PERCENTILE(x, 1 / 1e400)',
     'kcmd does not translate APPROX_PERCENTILE with the fraction 1 / 1e400, since BigQuery takes only a literal number of 0 or more there'],
    ['PERCENTILE_CONT(CASE WHEN 1e400 > 1 THEN 0.5 ELSE 0.25 END) WITHIN GROUP (ORDER BY x) OVER ()',
     'kcmd does not translate PERCENTILE_CONT with the fraction CASE WHEN 1e400 > 1 THEN 0.5 ELSE 0.25 END, since BigQuery takes only a literal number of 0 or more there'],
    // Cast exactness, overflow refusal, mixed conditional promotion, and decimal caps.
    ['APPROX_PERCENTILE(x, CAST(9007199254740993.0 AS BIGINT) - 9007199254740992)',
     'APPROX_QUANTILES(x, 100)[OFFSET(100)]'],
    ['PERCENTILE_CONT(ROUND(CAST(0.145e0 AS DECIMAL(5, 3)), 2)) WITHIN GROUP (ORDER BY x) OVER ()',
     'PERCENTILE_CONT(x, 0.15) OVER ()'],
    ['PERCENTILE_CONT(ROUND(CAST(0.145e0 AS DECIMAL(5, 3)), 2)) WITHIN GROUP (ORDER BY x)',
     'APPROX_QUANTILES(x, 100)[OFFSET(15)]', 'PERCENTILE'],
    ['PERCENTILE_CONT(ROUND(CAST(1e0 AS INTEGER) - 1 + 0.145, 2)) WITHIN GROUP (ORDER BY x) OVER ()',
     'PERCENTILE_CONT(x, 0.15) OVER ()'],
    ['APPROX_PERCENTILE(x, CAST(9007199254740992e0 AS BIGINT) + 1 - 9007199254740992)',
     'APPROX_QUANTILES(x, 100)[OFFSET(100)]'],
    ['APPROX_PERCENTILE(x, CAST(-9223372036854775808e0 AS BIGINT) + 9223372036854775808)',
     'APPROX_QUANTILES(x, 100)[OFFSET(0)]'],
    ['APPROX_PERCENTILE(x, CAST(9223372036854775808 AS BIGINT) - 9223372036854775808)',
     'kcmd does not translate APPROX_PERCENTILE with the fraction CAST(9223372036854775808 AS BIGINT) - 9223372036854775808, since BigQuery takes only a literal number of 0 or more there'],
    ['APPROX_PERCENTILE(x, CAST(1e20 AS BIGINT) - 1e20 + 0.5)',
     'kcmd does not translate APPROX_PERCENTILE with the fraction CAST(1e20 AS BIGINT) - 1e20 + 0.5, since BigQuery takes only a literal number of 0 or more there'],
    ['APPROX_PERCENTILE(x, CAST(999999 AS DECIMAL(3, 0)) - 999999 + 0.5)',
     'kcmd does not translate APPROX_PERCENTILE with the fraction CAST(999999 AS DECIMAL(3, 0)) - 999999 + 0.5, since BigQuery takes only a literal number of 0 or more there'],
    ['APPROX_PERCENTILE(x, TRY_CAST(999999 AS DECIMAL(3, 0)) - 999999 + 0.5)',
     'kcmd does not translate APPROX_PERCENTILE with the fraction TRY_CAST(999999 AS DECIMAL(3, 0)) - 999999 + 0.5, since BigQuery takes only a literal number of 0 or more there'],
    ['APPROX_PERCENTILE(x, CAST(999.5 AS DECIMAL(3, 0)) - 999)',
     'kcmd does not translate APPROX_PERCENTILE with the fraction CAST(999.5 AS DECIMAL(3, 0)) - 999, since BigQuery takes only a literal number of 0 or more there'],
    ['APPROX_PERCENTILE(x, CASE WHEN TRUE THEN 9007199254740993 ELSE 0e0 END - 9007199254740992)',
     'APPROX_QUANTILES(x, 100)[OFFSET(0)]'],
    ['PERCENTILE_CONT(ROUND(CASE WHEN TRUE THEN 0.145 ELSE 0e0 END, 2)) WITHIN GROUP (ORDER BY x) OVER ()',
     'PERCENTILE_CONT(x, 0.14) OVER ()'],
    ['APPROX_PERCENTILE(x, IF(TRUE, 9007199254740993, 0e0) - 9007199254740992)',
     'APPROX_QUANTILES(x, 100)[OFFSET(0)]'],
    ['APPROX_PERCENTILE(x, IFF(TRUE, 9007199254740993, 0e0) - 9007199254740992)',
     'APPROX_QUANTILES(x, 100)[OFFSET(0)]'],
    ['APPROX_PERCENTILE(x, COALESCE(9007199254740993, 0e0) - 9007199254740992)',
     'APPROX_QUANTILES(x, 100)[OFFSET(0)]'],
    ['APPROX_PERCENTILE(x, COALESCE(CAST(NULL AS FLOAT), 9007199254740993) - 9007199254740992)',
     'APPROX_QUANTILES(x, 100)[OFFSET(0)]'],
    ['APPROX_PERCENTILE(x, NULLIF(9007199254740993, 0e0) - 9007199254740992)',
     'APPROX_QUANTILES(x, 100)[OFFSET(100)]'],
    [`APPROX_PERCENTILE(x, ${'9'.repeat(200)} + 1 - ${'9'.repeat(200)})`,
     `kcmd does not translate APPROX_PERCENTILE with the fraction ${'9'.repeat(200)} + 1 - ${'9'.repeat(200)}, since BigQuery takes only a literal number of 0 or more there`],
    ['APPROX_PERCENTILE(x, 1 / 2535301200456458802993406410752)',
     'kcmd does not translate APPROX_PERCENTILE with the fraction 1 / 2535301200456458802993406410752, since BigQuery takes only a literal number of 0 or more there'],
    [`APPROX_PERCENTILE(x, 0.5${'0'.repeat(101)})`,
     'APPROX_QUANTILES(x, 100)[OFFSET(50)]'],
    // Single-pass typed evaluator: ROUND/TRUNC scale checks, exact Decimal-vs-float
    // comparisons (including -0, subnormals, 2^53 +/- 1, huge floats), POWER typing,
    // MOD float rejection, and incompatible branch rejection.
    ['PERCENTILE_CONT(ROUND(0.145, 2e0)) WITHIN GROUP (ORDER BY x) OVER ()',
     'kcmd does not translate PERCENTILE_CONT with the fraction ROUND(0.145, 2e0), since BigQuery takes only a literal number of 0 or more there'],
    ['PERCENTILE_CONT(TRUNC(0.29, 2e0)) WITHIN GROUP (ORDER BY x) OVER ()',
     'kcmd does not translate PERCENTILE_CONT with the fraction TRUNC(0.29, 2e0), since BigQuery takes only a literal number of 0 or more there'],
    ['PERCENTILE_CONT(ROUND(0.145, CAST(2 AS FLOAT))) WITHIN GROUP (ORDER BY x) OVER ()',
     'kcmd does not translate PERCENTILE_CONT with the fraction ROUND(0.145, CAST(2 AS FLOAT)), since BigQuery takes only a literal number of 0 or more there'],
    ['PERCENTILE_CONT(ROUND(0.145, 9223372036854775808)) WITHIN GROUP (ORDER BY x) OVER ()',
     'kcmd does not translate PERCENTILE_CONT with the fraction ROUND(0.145, 9223372036854775808), since BigQuery takes only a literal number of 0 or more there'],
    ['PERCENTILE_CONT(ROUND(125, -9223372036854775809)) WITHIN GROUP (ORDER BY x) OVER ()',
     'kcmd does not translate PERCENTILE_CONT with the fraction ROUND(125, -9223372036854775809), since BigQuery takes only a literal number of 0 or more there'],
    ['APPROX_PERCENTILE(x, CASE WHEN TRUE THEN 9007199254740993 ELSE ROUND(NULL, 2e0) END - 9007199254740992)',
     'kcmd does not translate APPROX_PERCENTILE with the fraction CASE WHEN TRUE THEN 9007199254740993 ELSE ROUND(NULL, 2e0) END - 9007199254740992, since BigQuery takes only a literal number of 0 or more there'],
    ['APPROX_PERCENTILE(x, CASE WHEN 9007199254740993 = 9007199254740992e0 THEN 0.5 ELSE 0.25 END)',
     'APPROX_QUANTILES(x, 100)[OFFSET(25)]'],
    ['APPROX_PERCENTILE(x, CASE WHEN 9007199254740993 > 9007199254740992e0 THEN 0.5 ELSE 0.25 END)',
     'APPROX_QUANTILES(x, 100)[OFFSET(50)]'],
    ['APPROX_PERCENTILE(x, CASE 9007199254740993 WHEN 9007199254740992e0 THEN 0.5 ELSE 0.25 END)',
     'APPROX_QUANTILES(x, 100)[OFFSET(25)]'],
    ['APPROX_PERCENTILE(x, NULLIF(9007199254740993, 9007199254740992e0) - 9007199254740992)',
     'APPROX_QUANTILES(x, 100)[OFFSET(100)]'],
    ['APPROX_PERCENTILE(x, COALESCE(NULLIF(1e0, 1), 9007199254740993) - 9007199254740992)',
     'APPROX_QUANTILES(x, 100)[OFFSET(0)]'],
    ['APPROX_PERCENTILE(x, CASE WHEN 0 = -0e0 AND 0.0000000001 > 5e-324 AND -9007199254740993 < -9007199254740992e0 AND 1e308 > 99999999999999999999999999999999999999999999999999 THEN 0.5 ELSE 0.25 END)',
     'APPROX_QUANTILES(x, 100)[OFFSET(50)]'],
    ['APPROX_PERCENTILE(x, CASE WHEN 0.5 = 0.5e0 AND 0 < 5e-324 AND -5e-324 < 0 THEN 0.5 ELSE 0.25 END)',
     'APPROX_QUANTILES(x, 100)[OFFSET(50)]'],
    ['APPROX_PERCENTILE(x, POWER(9007199254740993, 1) - 9007199254740992)',
     'APPROX_QUANTILES(x, 100)[OFFSET(0)]'],
    ['APPROX_PERCENTILE(x, CASE WHEN TRUE THEN 9007199254740993 ELSE POWER(NULL, 1) END - 9007199254740992)',
     'APPROX_QUANTILES(x, 100)[OFFSET(0)]'],
    ['PERCENTILE_CONT(ROUND(POWER(0.145, 1), 2)) WITHIN GROUP (ORDER BY x) OVER ()',
     'PERCENTILE_CONT(x, 0.14) OVER ()'],
    ['APPROX_PERCENTILE(x, (1e1 % 2) / 2)',
     'kcmd does not translate APPROX_PERCENTILE with the fraction (1e1 % 2) / 2, since BigQuery takes only a literal number of 0 or more there'],
    ['APPROX_PERCENTILE(x, CASE WHEN TRUE THEN 0.5 ELSE FALSE END)',
     'kcmd does not translate APPROX_PERCENTILE with the fraction CASE WHEN TRUE THEN 0.5 ELSE FALSE END, since BigQuery takes only a literal number of 0 or more there'],
    ['APPROX_PERCENTILE(x, IF(1, 0.5, 0.25))',
     'kcmd does not translate APPROX_PERCENTILE with the fraction IF(1, 0.5, 0.25), since BigQuery takes only a literal number of 0 or more there'],
    ['PERCENTILE_CONT(ROUND(1e300, 20) / 1e300) WITHIN GROUP (ORDER BY x) OVER ()',
     'PERCENTILE_CONT(x, 1) OVER ()'],
    ['PERCENTILE_CONT(ROUND(1.7976931348623157e308, -308) / 1e308) WITHIN GROUP (ORDER BY x) OVER ()',
     'kcmd does not translate PERCENTILE_CONT with the fraction ROUND(1.7976931348623157e308, -308) / 1e308, since BigQuery takes only a literal number of 0 or more there'],
    ['PERCENTILE_CONT(TRUNC(1e11, -11) / 100000000000) WITHIN GROUP (ORDER BY x) OVER ()',
     'PERCENTILE_CONT(x, 1) OVER ()'],
    ['PERCENTILE_CONT(TRUNC(2e11, -11) / 200000000000) WITHIN GROUP (ORDER BY x) OVER ()',
     'PERCENTILE_CONT(x, 1) OVER ()'],
    ['PERCENTILE_CONT(ROUND(5e10, -11) / 100000000000) WITHIN GROUP (ORDER BY x) OVER ()',
     'PERCENTILE_CONT(x, 1) OVER ()'],
    ['APPROX_PERCENTILE(x, CASE WHEN TRUNC(1e11, -11) = 1e11 THEN 0.5 ELSE 0.25 END)',
     'APPROX_QUANTILES(x, 100)[OFFSET(50)]'],
    ['PERCENTILE_CONT(ROUND(125e0, -9223372036854775808)) WITHIN GROUP (ORDER BY x) OVER ()',
     'PERCENTILE_CONT(x, 0) OVER ()'],
    ['APPROX_PERCENTILE(x, CASE WHEN CAST(1e23 AS DECIMAL(30, 0)) = 1e23 THEN 0.5 ELSE 0.25 END)',
     'APPROX_QUANTILES(x, 100)[OFFSET(50)]'],
    ['PERCENTILE_CONT(CAST(1e23 AS DECIMAL(30, 0)) - 99999999999999991611392) WITHIN GROUP (ORDER BY x) OVER ()',
     'PERCENTILE_CONT(x, 0) OVER ()'],
    ['PERCENTILE_CONT(ROUND(CAST(0.145e0 AS DECIMAL(20, 17)), 2)) WITHIN GROUP (ORDER BY x) OVER ()',
     'PERCENTILE_CONT(x, 0.14) OVER ()'],
    ['APPROX_PERCENTILE(x, CAST(5e-324 AS DECIMAL(5, 2)))',
     'APPROX_QUANTILES(x, 100)[OFFSET(0)]'],
    ['APPROX_PERCENTILE(x, CAST(9223372036854775807e0 AS BIGINT) - 9223372036854775807)',
     'kcmd does not translate APPROX_PERCENTILE with the fraction CAST(9223372036854775807e0 AS BIGINT) - 9223372036854775807, since BigQuery takes only a literal number of 0 or more there'],
    ['PERCENTILE_CONT(ROUND(0.145, 2.0)) WITHIN GROUP (ORDER BY x) OVER ()',
     'kcmd does not translate PERCENTILE_CONT with the fraction ROUND(0.145, 2.0), since BigQuery takes only a literal number of 0 or more there'],
    ['PERCENTILE_CONT(ROUND(0.145, CAST(2 AS DECIMAL(5, 2)))) WITHIN GROUP (ORDER BY x) OVER ()',
     'kcmd does not translate PERCENTILE_CONT with the fraction ROUND(0.145, CAST(2 AS DECIMAL(5, 2))), since BigQuery takes only a literal number of 0 or more there'],
    ['PERCENTILE_CONT(ROUND(0.145, CASE WHEN TRUE THEN 2 ELSE 2.0 END)) WITHIN GROUP (ORDER BY x) OVER ()',
     'kcmd does not translate PERCENTILE_CONT with the fraction ROUND(0.145, CASE WHEN TRUE THEN 2 ELSE 2.0 END), since BigQuery takes only a literal number of 0 or more there'],
    ['PERCENTILE_CONT(ROUND(0.145, CAST(2 AS INTEGER))) WITHIN GROUP (ORDER BY x) OVER ()',
     'PERCENTILE_CONT(x, 0.15) OVER ()'],
    ['PERCENTILE_CONT(ROUND(0.145, COALESCE(NULL, 2))) WITHIN GROUP (ORDER BY x) OVER ()',
     'PERCENTILE_CONT(x, 0.15) OVER ()'],
    ['APPROX_PERCENTILE(x, 1e0 + 1e-15)',
     'kcmd does not translate APPROX_PERCENTILE with the fraction 1e0 + 1e-15, since a fraction is at most 1'],
  ];

  test.each(bqOnly)('BQ only: %s', (text, expected, ...rems) => {
    expect('error' in validateOssieSql(text)).toBe(false);
    expect(ossieToBigQuery(text)).toEqual(expected.startsWith('kcmd does not translate') ?
        {error: expected} : {sql: expected, reminders: rems.map(r => REMINDER[r])});
  });

  const spOnly: Array<[string, string, ...string[]]> = [
    ['123456789012345678901234567890', "kcmd does not translate integer literal 123456789012345678901234567890, which exceeds Spanner's NUMERIC range or scale"],
    [`1${'0'.repeat(38)}`, `kcmd does not translate integer literal 1${'0'.repeat(38)}, which exceeds Spanner's NUMERIC range or scale`],
    [d30_0, `kcmd does not translate decimal literal ${d30_0}, which exceeds Spanner's NUMERIC range or scale`],
    ['0.1234567890', "kcmd does not translate decimal literal 0.1234567890, which exceeds Spanner's NUMERIC range or scale"],
    ['0.0000000000', "kcmd does not translate decimal literal 0.0000000000, which exceeds Spanner's NUMERIC range or scale"],
    ['SUBSTRING(s, 0, CAST(2 AS DECIMAL(4, 0)))',
     "kcmd does not translate CAST to DECIMAL(4, 0), since Spanner GoogleSQL's NUMERIC takes no precision or scale"],
    ['SUBSTRING(s, 0, TRY_CAST(2 AS DECIMAL(4, 0)))',
     "kcmd does not translate TRY_CAST to DECIMAL(4, 0), since Spanner GoogleSQL's NUMERIC takes no precision or scale"],
    ['SUBSTRING(s, 0, 0.1234567890 - 0.1234567890)',
     "kcmd does not translate decimal literal 0.1234567890, which exceeds Spanner's NUMERIC range or scale"],
    ['SUBSTRING(s, 0, 0.0000000000)',
     "kcmd does not translate decimal literal 0.0000000000, which exceeds Spanner's NUMERIC range or scale"],
    ['CAST(t1 AS VARCHAR)', 'CAST(t1 AS STRING)', 'CAST_BOOL_TO_STRING', 'CAST_DECIMAL_TO_STRING', 'SPANNER_CAST_STRING'],
    ['CAST(t1 AS VARCHAR(10))', 'SUBSTRING(CAST(t1 AS STRING), 1, 10)', 'CAST_BOOL_TO_STRING', 'CAST_DECIMAL_TO_STRING', 'SPANNER_CAST_STRING', 'VARCHAR'],
    ['TRY_CAST(t1 AS STRING)', 'SAFE_CAST(t1 AS STRING)', 'CAST_BOOL_TO_STRING', 'CAST_DECIMAL_TO_STRING', 'SPANNER_CAST_STRING'],
    ['CAST(CURRENT_DATE AS VARCHAR)', "CAST(CURRENT_DATE('UTC') AS STRING)"],
    ['EXTRACT(HOUR FROM NULL)', "EXTRACT(HOUR FROM NULL AT TIME ZONE 'UTC')"],
    ['DATEDIFF(hour, CURRENT_TIMESTAMP, ts)',
     "TIMESTAMP_DIFF(TIMESTAMP_TRUNC(ts, HOUR, 'UTC'), TIMESTAMP_TRUNC(CURRENT_TIMESTAMP(), HOUR, 'UTC'), HOUR)",
     'SHORT_PART_DATE', 'SPANNER_TIMESTAMP_UTC'],
    ["DATEDIFF(hour, '2024-01-01', ts)",
     "TIMESTAMP_DIFF(TIMESTAMP_TRUNC(ts, HOUR, 'UTC'), TIMESTAMP_TRUNC(TIMESTAMP('2024-01-01', 'UTC'), HOUR, 'UTC'), HOUR)",
     'SHORT_PART_DATE'],
    ["NULLIF(DATE '2024-01-01', d)", "NULLIF(DATE '2024-01-01', d)"],
    ["CAST(x AS VARCHAR(2)) LIKE REGEXP_EXTRACT(p, '(a)')",
     String.raw`SUBSTRING(CAST(x AS STRING), 1, 2) LIKE REPLACE(REGEXP_EXTRACT(p, '(a)'), '\\', '\\\\')`,
     'CAST_BOOL_TO_STRING', 'CAST_DECIMAL_TO_STRING', 'SPANNER_CAST_STRING', 'VARCHAR', 'REGEXP_EXTRACT'],
    ['TRY_CAST(1 AS DECIMAL(4, 0)) LIKE TRY_CAST(2 AS DECIMAL(4, 1))',
     "kcmd does not translate TRY_CAST to DECIMAL(4, 0), since Spanner GoogleSQL's NUMERIC takes no precision or scale"],
    ["CAST('2024-01-01 00:00:00' AS TIMESTAMP(6))",
     "TIMESTAMP('2024-01-01 00:00:00', 'UTC')", 'SPANNER_TIMESTAMP_UTC'],
    ["TRY_CAST(DATE '2024-01-01' AS TIMESTAMP(6))",
     "SAFE.TIMESTAMP(DATE '2024-01-01', 'UTC')", 'SPANNER_TIMESTAMP_UTC'],
    ['CAST(s AS TIMESTAMP(6))', 'CAST(s AS TIMESTAMP)', 'SPANNER_TIMESTAMP_UTC', 'SPANNER_CAST_TIMESTAMP'],
    ['CAST(s AS TIME(0))', 'kcmd does not translate CAST to TIME(0), since Spanner GoogleSQL has no TIME type'],
    ['CAST(s AS TIMESTAMP(0))', 'kcmd does not translate CAST to TIMESTAMP(0)'],
  ];

  test.each(spOnly)('Spanner only: %s', (text, expected, ...rems) => {
    expect('error' in validateOssieSql(text)).toBe(false);
    expect(ossieToSpanner(text)).toEqual(expected.startsWith('kcmd does not translate') ?
        {error: expected} : {sql: expected, reminders: rems.map(spReminder)});
  });

  // Direct translator boundary checks for inputs validateOssieSql itself refuses,
  // such as non-core CAST precisions, unordered ranking/offset windows, and fractions above 1.
  test.each<[string, string]>([
    ['LAG(x) OVER ()',
     'kcmd does not translate LAG over a window without ORDER BY, since BigQuery requires ORDER BY there'],
    ['LEAD(x) OVER ()',
     'kcmd does not translate LEAD over a window without ORDER BY, since BigQuery requires ORDER BY there'],
    ['RANK() OVER ()',
     'kcmd does not translate RANK over a window without ORDER BY, since BigQuery requires ORDER BY there'],
    ['DENSE_RANK() OVER ()',
     'kcmd does not translate DENSE_RANK over a window without ORDER BY, since BigQuery requires ORDER BY there'],
    ['NTILE(4) OVER ()',
     'kcmd does not translate NTILE over a window without ORDER BY, since BigQuery requires ORDER BY there'],
    ['APPROX_PERCENTILE(x, 1.00000000000000001)',
     'kcmd does not translate APPROX_PERCENTILE with the fraction 1.00000000000000001, since a fraction is at most 1'],
    ['APPROX_PERCENTILE(x, 1.00000000000000001e0)',
     'kcmd does not translate APPROX_PERCENTILE with the fraction 1.00000000000000001e0, since a fraction is at most 1'],
    ['APPROX_PERCENTILE(x, +1.00000000000000001e0)',
     'kcmd does not translate APPROX_PERCENTILE with the fraction +1.00000000000000001e0, since a fraction is at most 1'],
    [`PERCENTILE_CONT(1.${'0'.repeat(100)}1e0) WITHIN GROUP (ORDER BY x) OVER ()`,
     `kcmd does not translate PERCENTILE_CONT with the fraction 1.${'0'.repeat(100)}1e0, since a fraction is at most 1`],
    ['CAST(s AS TIME(3))', 'kcmd does not translate CAST to TIME(3)'],
    ['CAST(s AS TIMESTAMP(3))', 'kcmd does not translate CAST to TIMESTAMP(3)'],
  ])('BQ direct refusal: %s', (text, expected) => {
    expect('error' in validateOssieSql(text)).toBe(true);
    expect(ossieToBigQuery(text)).toEqual({error: expected});
  });

  test('refuses SUBSTRING expansion past 4096 UTF-16 code units in start and len', () => {
    const err = {error: 'kcmd does not translate a SUBSTRING call whose expanded start or length exceeds 4096 UTF-16 code units'};
    const ok4096 = `LENGTH('${'\uD83D\uDE00'.repeat(2043)}')`;
    const bad4097 = `LENGTH('${'\uD83D\uDE00'.repeat(2043)}a')`;
    expect(ok4096.length).toBe(4096);
    expect(bad4097.length).toBe(4097);
    expect('error' in validateOssieSql(`SUBSTRING(s, ${ok4096}, 5)`)).toBe(false);
    expect('sql' in ossieToBigQuery(`SUBSTRING(s, ${ok4096}, 5)`)).toBe(true);
    expect(ossieToBigQuery(`SUBSTRING(s, ${bad4097}, 5)`)).toEqual(err);
    expect('sql' in ossieToBigQuery(`SUBSTRING(s, 0, ${ok4096})`)).toBe(true);
    expect(ossieToBigQuery(`SUBSTRING(s, 0, ${bad4097})`)).toEqual(err);
    expect('sql' in ossieToBigQuery(`SUBSTRING(s, n, ${ok4096})`)).toBe(true);
    expect(ossieToBigQuery(`SUBSTRING(s, n, ${bad4097})`)).toEqual(err);
    expect(ossieToSpanner(`SUBSTRING(s, ${bad4097}, 5)`)).toEqual(err);
    for (const bypass of [
      `SUBSTRING(s, 1, ${bad4097})`,
      `SUBSTRING(s, NULL, ${bad4097})`,
      `SUBSTRING(s, ${bad4097}, NULL)`,
      `SUBSTRING(s, 0, -${'0'.repeat(4097)}1)`,
    ]) {
      expect('error' in validateOssieSql(bypass)).toBe(false);
      expect('sql' in ossieToBigQuery(bypass)).toBe(true);
      expect('sql' in ossieToSpanner(bypass)).toBe(true);
    }
    let nested = 'n';
    for (let i = 0; i < 10; i++) nested = `LENGTH(SUBSTRING(s, ${nested}, 5))`;
    expect(ossieToBigQuery(`SUBSTRING(s, ${nested}, 5)`)).toEqual(err);
  });

  test('columnReferences parses new emitted forms without reading NUMERIC or BIGNUMERIC as columns', async () => {
    await loadSqlEngine();
    const cases: Array<[string, 'BIGQUERY'|'SPANNER', string[]]> = [
      ['orders.qty * 0.175 + 1e-10', 'BIGQUERY', ['qty']],
      ['orders.qty * 0.175 + 1e-10', 'SPANNER', ['qty']],
      ['orders.qty * 0.1234567890', 'BIGQUERY', ['qty']],
      ['numeric + 0.175', 'BIGQUERY', ['numeric']],
      ['bignumeric + 0.1234567890', 'BIGQUERY', ['bignumeric']],
      ['CAST(1e-10 AS FLOAT)', 'BIGQUERY', []],
      ['orders.s LIKE orders.p', 'BIGQUERY', ['s', 'p']],
      ['SUBSTRING(orders.s, orders.n, orders.k)', 'BIGQUERY', ['s', 'n', 'k']],
      ['DATEDIFF(month, orders.t1, orders.t2)', 'BIGQUERY', ['t2', 't1']],
      ['CAST(orders.x AS DECIMAL)', 'BIGQUERY', ['x']],
      ['TRY_CAST(orders.x AS DECIMAL)', 'BIGQUERY', ['x']],
      ['TRY_CAST(orders.x AS DECIMAL)', 'SPANNER', ['x']],
      ['CAST(orders.x > 0 AS VARCHAR)', 'BIGQUERY', ['x']],
    ];
    for (const [ossie, target, expectedNames] of cases) {
      const res = target === 'BIGQUERY' ? ossieToBigQuery(ossie) : ossieToSpanner(ossie);
      expect('sql' in res).toBe(true);
      const cols = columnReferences((res as {sql: string}).sql, target, {bareGoogleSql: true});
      expect(cols).toBeDefined();
      expect([...new Set(cols!.map(c => c.name))]).toEqual(expectedNames);
    }
  });

  test('refuses visibly non-INT64 expressions in all eight INT64-only function positions on BigQuery and Spanner', () => {
    const slots: Array<[string, string, (e: string) => string]> = [
      ['SUBSTRING', 'start', e => `SUBSTRING(s, ${e}, 5)`],
      ['SUBSTRING', 'length', e => `SUBSTRING(s, 1, ${e})`],
      ['LEFT', 'length', e => `LEFT(s, ${e})`],
      ['RIGHT', 'length', e => `RIGHT(s, ${e})`],
      ['SPLIT_PART', 'part', e => `SPLIT_PART(s, ',', ${e})`],
      ['DATEADD', 'amount', e => `DATEADD(day, ${e}, d)`],
      ['ROUND', 'scale', e => `ROUND(x, ${e})`],
      ['TRUNC', 'scale', e => `TRUNC(x, ${e})`],
      ['TRUNCATE', 'scale', e => `TRUNCATE(x, ${e})`],
    ];
    const coreBad: Array<[string, string]> = [
      ['9223372036854775808', 'NUMERIC'],
      ['-9223372036854775809', 'NUMERIC'],
      ['-(9223372036854775808)', 'NUMERIC'],
      ['CAST(1 AS NUMERIC)', 'NUMERIC'],
      ['1.5', 'NUMERIC'],
      ['1 + 9223372036854775808', 'NUMERIC'],
    ];
    for (const [fn, label, mk] of slots) {
      for (const [arg, type] of coreBad) {
        const sql = mk(arg);
        expect('error' in validateOssieSql(sql)).toBe(false);
        expect(ossieToBigQuery(sql)).toEqual({
          error: `kcmd does not translate ${fn} with ${type} ${label} ${arg}, since BigQuery requires INT64 there`,
        });
        expect(ossieToSpanner(sql)).toEqual({
          error: `kcmd does not translate ${fn} with ${type} ${label} ${arg}, since Spanner requires INT64 there`,
        });
      }
      for (const ok of ['9223372036854775807', '-9223372036854775808', 'NULL', 'n', 'CAST(x AS INT)']) {
        const sql = mk(ok);
        expect('error' in validateOssieSql(sql)).toBe(false);
        expect('sql' in ossieToBigQuery(sql)).toBe(true);
        expect('sql' in ossieToSpanner(sql)).toBe(true);
      }
    }
    // Promotion, function return types, early-return paths, and SUBSTRING MIN_INT64 nesting.
    const extraBad: Array<[string, string, string, string]> = [
      ['SUBSTRING(s, NULL, 9223372036854775808)', 'SUBSTRING', 'NUMERIC', 'length 9223372036854775808'],
      ['SUBSTRING(s, 0, 9223372036854775808)', 'SUBSTRING', 'NUMERIC', 'length 9223372036854775808'],
      ['SUBSTRING(s, 0, -(9223372036854775808))', 'SUBSTRING', 'NUMERIC', 'length -(9223372036854775808)'],
      ['SUBSTRING(s, 0 + -(9223372036854775808), 5)', 'SUBSTRING', 'NUMERIC', 'start 0 + -(9223372036854775808)'],
      ['SUBSTRING(s, -+9223372036854775808, 5)', 'SUBSTRING', 'NUMERIC', 'start -+9223372036854775808'],
      ['SUBSTRING(s, 99999999999999999999, 5)', 'SUBSTRING', 'NUMERIC', 'start 99999999999999999999'],
      ['SUBSTRING(s, 0.0, 3.0)', 'SUBSTRING', 'NUMERIC', 'start 0.0'],
      ['SUBSTRING(s, 1e-400, 3)', 'SUBSTRING', 'FLOAT64', 'start 1e-400'],
      ['SUBSTRING(s, 1e1 % 2 - 2, 5)', 'SUBSTRING', 'FLOAT64', 'start 1e1 % 2 - 2'],
      ['DATEADD(hour, 9223372036854775808, ts)', 'DATEADD', 'NUMERIC', 'amount 9223372036854775808'],
      ['LEFT(s, 1e2)', 'LEFT', 'FLOAT64', 'length 1e2'],
      ['LEFT(s, CAST(1 AS DOUBLE))', 'LEFT', 'FLOAT64', 'length CAST(1 AS DOUBLE)'],
      ['LEFT(s, CAST(x AS VARCHAR))', 'LEFT', 'STRING', 'length CAST(x AS VARCHAR)'],
      ['LEFT(s, TRUE)', 'LEFT', 'BOOL', 'length TRUE'],
      ["LEFT(s, DATE '2024-01-01')", 'LEFT', 'DATE', "length DATE '2024-01-01'"],
      ['LEFT(s, 1 + 1.5)', 'LEFT', 'NUMERIC', 'length 1 + 1.5'],
      ['LEFT(s, x + 9223372036854775808)', 'LEFT', 'non-INT64', 'length x + 9223372036854775808'],
      ['LEFT(s, 1 / 2)', 'LEFT', 'FLOAT64', 'length 1 / 2'],
      ['LEFT(s, x / 2)', 'LEFT', 'non-INT64', 'length x / 2'],
      ['LEFT(s, ABS(9223372036854775808))', 'LEFT', 'NUMERIC', 'length ABS(9223372036854775808)'],
      ['LEFT(s, COALESCE(9223372036854775808, 1))', 'LEFT', 'NUMERIC', 'length COALESCE(9223372036854775808, 1)'],
      ['LEFT(s, CASE WHEN TRUE THEN 9223372036854775808 ELSE 1 END)', 'LEFT', 'NUMERIC', 'length CASE WHEN TRUE THEN 9223372036854775808 ELSE 1 END'],
      ['LEFT(s, IF(TRUE, 9223372036854775808, 1))', 'LEFT', 'NUMERIC', 'length IF(TRUE, 9223372036854775808, 1)'],
      ['LEFT(s, GREATEST(9223372036854775808, 1))', 'LEFT', 'NUMERIC', 'length GREATEST(9223372036854775808, 1)'],
      ['LEFT(s, LEAST(9223372036854775808, 1))', 'LEFT', 'NUMERIC', 'length LEAST(9223372036854775808, 1)'],
      ['LEFT(s, NULLIF(9223372036854775808, 0))', 'LEFT', 'NUMERIC', 'length NULLIF(9223372036854775808, 0)'],
      ['LEFT(s, NULLIF(0, 9223372036854775808))', 'LEFT', 'NUMERIC', 'length NULLIF(0, 9223372036854775808)'],
      ['LEFT(s, FLOOR(1.5))', 'LEFT', 'NUMERIC', 'length FLOOR(1.5)'],
      ['LEFT(s, CEIL(1.5))', 'LEFT', 'NUMERIC', 'length CEIL(1.5)'],
      ['LEFT(s, ROUND(1.5, 0))', 'LEFT', 'NUMERIC', 'length ROUND(1.5, 0)'],
      ['LEFT(s, TRUNC(1.5, 0))', 'LEFT', 'NUMERIC', 'length TRUNC(1.5, 0)'],
      ['LEFT(s, FLOOR(x))', 'LEFT', 'non-INT64', 'length FLOOR(x)'],
    ];
    for (const [sql, fn, type, tail] of extraBad) {
      expect('error' in validateOssieSql(sql)).toBe(false);
      expect(ossieToBigQuery(sql)).toEqual({
        error: `kcmd does not translate ${fn} with ${type} ${tail}, since BigQuery requires INT64 there`,
      });
      expect(ossieToSpanner(sql)).toEqual({
        error: `kcmd does not translate ${fn} with ${type} ${tail}, since Spanner requires INT64 there`,
      });
    }
    // Target-specific types, DATE_TRUNC/DATEADD non-temporal operands, nested MIN_INT64, and unchanged reminders.
    // The 2-arg SUBSTRING and 1-arg ROUND/TRUNC/TRUNCATE cases below are direct translator coverage only
    // (rejected by validateOssieSql).
    for (const [sql, bqType, spType, tail] of [
      ["LEFT(s, DATE_TRUNC('day', 1))", 'non-INT64', 'DATE', "length DATE_TRUNC('day', 1)"],
      ['LEFT(s, DATEADD(day, 1, 5))', 'non-INT64', 'DATE', 'length DATEADD(day, 1, 5)'],
      ["LEFT(s, DATE_TRUNC('day', '2024-01-01'))", 'non-INT64', 'DATE', "length DATE_TRUNC('day', '2024-01-01')"],
    ] as const) {
      expect('error' in validateOssieSql(sql)).toBe(false);
      expect(ossieToBigQuery(sql)).toEqual({
        error: `kcmd does not translate LEFT with ${bqType} ${tail}, since BigQuery requires INT64 there`,
      });
      expect(ossieToSpanner(sql)).toEqual({
        error: `kcmd does not translate LEFT with ${spType} ${tail}, since Spanner requires INT64 there`,
      });
    }
    expect(ossieToBigQuery('LEFT(s, CAST(1 AS DECIMAL(5, 0)))')).toEqual({
      error: 'kcmd does not translate LEFT with NUMERIC length CAST(1 AS DECIMAL(5, 0)), since BigQuery requires INT64 there',
    });
    expect(ossieToBigQuery('LEFT(s, 123456789012345678901234567890)')).toEqual({
      error: 'kcmd does not translate LEFT with BIGNUMERIC length 123456789012345678901234567890, since BigQuery requires INT64 there',
    });
    expect(ossieToBigQuery('SUBSTRING(s, 9223372036854775808)')).toEqual({
      error: 'kcmd does not translate SUBSTRING with NUMERIC start 9223372036854775808, since BigQuery requires INT64 there',
    });
    expect(ossieToSpanner('SUBSTRING(s, 9223372036854775808)')).toEqual({
      error: 'kcmd does not translate SUBSTRING with NUMERIC start 9223372036854775808, since Spanner requires INT64 there',
    });
    expect(ossieToBigQuery('LEFT(s, ROUND(1.5))')).toEqual({
      error: 'kcmd does not translate LEFT with NUMERIC length ROUND(1.5), since BigQuery requires INT64 there',
    });
    expect(ossieToSpanner('LEFT(s, TRUNC(1.5))')).toEqual({
      error: 'kcmd does not translate LEFT with NUMERIC length TRUNC(1.5), since Spanner requires INT64 there',
    });
    expect('sql' in ossieToBigQuery('ROUND(9223372036854775808) + TRUNC(1.5) + TRUNCATE(1.5)')).toBe(true);
    for (const ok of [
      'SUBSTRING(s, 0 + (-9223372036854775808), 5)',
      'SUBSTRING(s, COALESCE(n, -9223372036854775808), 5)',
      'SUBSTRING(s, 0, -9223372036854775808)',
      'LEFT(s, CAST(FLOOR(x) AS INT))',
      'ROUND(9223372036854775808, 0) + TRUNC(1.5, 0) + TRUNCATE(1.5, 0)',
    ]) {
      expect('error' in validateOssieSql(ok)).toBe(false);
      expect('sql' in ossieToBigQuery(ok)).toBe(true);
      expect('sql' in ossieToSpanner(ok)).toBe(true);
    }
    expect(ossieToBigQuery('(x + 1.5) % 2')).toEqual({
      sql: "MOD((x + NUMERIC '1.5'), 2)", reminders: [REMINDER.MOD_FLOAT],
    });
    expect(ossieToBigQuery('CAST(x / 2 AS VARCHAR)')).toEqual({
      sql: 'CAST(x / 2 AS STRING)', reminders: [REMINDER.CAST_BOOL_TO_STRING, REMINDER.CAST_DECIMAL_TO_STRING],
    });
    expect(ossieToBigQuery('ROUND(orders.amount, AGG(orders.avg_n))', {
      expandAgg: () => ({entity: 'orders', metric: 'avg_n', sql: 'AVG(amount)', fields: ['amount']}),
    })).toEqual({
      error: 'kcmd does not translate ROUND with non-INT64 scale AGG(orders.avg_n), since BigQuery requires INT64 there',
    });
  });
});
