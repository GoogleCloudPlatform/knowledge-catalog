// Tests for the shared expression helpers in
// src/libts/semantic/sql_expr_utils.ts that both the model file's checks and a
// binding profile's checks use.

import {beforeAll, describe, expect, spyOn, test} from 'bun:test';

import {columnReferences, columnsForSource, columnsWithoutDialect, entitiesReached, fieldsNamed, fieldsReadOn, holdsSubquery, isColumnName, measureAggregates, measureEntities, projectlessFunction, requalified, singleAggregate, unusedName, withoutQualifier, withSiblingsSpliced} from '../../../src/libts/semantic/sql_expr_utils';
import {holdsNoSql, loadSqlEngine, sqlExpressionTree, sqlTokens, withoutComments, withWritten} from '../../../src/libts/semantic/sql_parser';

beforeAll(async () => {
  await loadSqlEngine();
});

describe('isColumnName', () => {
  test('accepts a plain or backtick-quoted column name', () => {
    for (const ok of ['o_id', '`order date`', 'Col9', '`a.b`']) {
      expect(isColumnName(ok)).toBe(true);
    }
  });

  test('rejects an expression, a field reference or an empty value', () => {
    for (const bad of [
           'order date', 'LOWER(cust_id)', 'a || b', 'customers.id', '',
           '``', '`a` || `b`', 'a,b', 'x+1',
         ]) {
      expect(isColumnName(bad)).toBe(false);
    }
    expect(isColumnName(undefined)).toBe(false);
    expect(isColumnName(7)).toBe(false);
  });
});

describe('columnReferences', () => {
  // The fields a text reads on `entity`, or undefined when it cannot be read.
  const read = (text: string, dialect: string, entity: string) => {
    const columns = columnReferences(text, dialect);
    return columns && fieldsReadOn(columns, entity);
  };

  test('returns each field read through the entity, deduplicated in order', () => {
    expect(read('orders.amount + `orders`.`tax` - orders.amount', 'BIGQUERY',
                'orders'))
        .toEqual(['amount', 'tax']);
  });

  test('ignores string literals, comments and other entities', () => {
    expect(read(
               "IF(orders.status = 'orders.note', customers.id, 0) -- orders.x",
               'BIGQUERY', 'orders'))
        .toEqual(['status']);
  });

  test('reads double quotes as the dialect does', () => {
    expect(read('SUM("orders"."amount")', 'POSTGRES', 'orders'))
        .toEqual(['amount']);
    expect(read('SUM("orders"."amount")', 'SNOWFLAKE', 'orders'))
        .toEqual(['amount']);
    // In BigQuery a double-quoted run is a string, so this is not SQL.
    expect(read('SUM("orders"."amount")', 'BIGQUERY', 'orders'))
        .toBeUndefined();
    expect(read('SUM(IF(orders.s = "x", orders.a, 0))', 'BIGQUERY', 'orders'))
        .toEqual(['s', 'a']);
  });

  test('reads a struct path as the field it starts with', () => {
    expect(read('orders.shipping_address.city', 'BIGQUERY', 'orders'))
        .toEqual(['shipping_address']);
    expect(read('orders.shipping_address.city', 'BIGQUERY',
                'shipping_address'))
        .toEqual([]);
  });

  test('does not read a function or a date part as a column', () => {
    expect(columnReferences(
               'COUNT(DISTINCT DATE_TRUNC(orders.order_date, month))',
               'BIGQUERY'))
        .toEqual([{qualifier: 'orders', name: 'order_date'}]);
    expect(columnReferences('NET.HOST(orders.url)', 'BIGQUERY'))
        .toEqual([{qualifier: 'orders', name: 'url'}]);
    expect(columnReferences('SUM(net_amount)', 'BIGQUERY'))
        .toEqual([{name: 'net_amount'}]);
    for (const [fn, dialect] of [
           ['DATEDIFF', 'DATABRICKS'],
           ['DATEADD', 'DATABRICKS'],
           ['DATE_DIFF', 'DATABRICKS'],
           ['DATE_ADD', 'DATABRICKS'],
           ['TIMESTAMPDIFF', 'MYSQL'],
           ['TIMESTAMPADD', 'MYSQL'],
           ['DATEDIFF', 'ANSI_SQL'],
         ] as const) {
      expect(columnReferences(
                 `AVG(${fn}(DAY, orders.start_date, orders.end_date))`,
                 dialect))
          .toEqual([
            {qualifier: 'orders', name: 'start_date'},
            {qualifier: 'orders', name: 'end_date'},
          ]);
    }
    // BigQuery's `DATE_DIFF(end_col, start_col, DAY)` puts the column first,
    // so a bare column name in the first argument is still collected, even when
    // its name matches a short date-part keyword such as `d`.
    expect(columnReferences(
               'AVG(DATE_DIFF(end_col, orders.start_date, DAY))', 'BIGQUERY'))
        .toEqual([
          {name: 'end_col'},
          {qualifier: 'orders', name: 'start_date'},
        ]);
    expect(columnReferences(
               'AVG(DATE_DIFF(d, orders.start_date, DAY))', 'BIGQUERY'))
        .toEqual([
          {name: 'd'},
          {qualifier: 'orders', name: 'start_date'},
        ]);
  });

  test('ignores subquery/UNNEST/CTE/JOIN/OFFSET/SELECT aliases, subquery FROM bare columns, and lambda parameters', () => {
    expect(columnReferences(
               '(SELECT SUM(s.x) FROM UNNEST(orders.items) AS s)', 'BIGQUERY'))
        .toEqual([{qualifier: 'orders', name: 'items'}]);
    expect(columnReferences(
               '(SELECT SUM(x) FROM UNNEST(orders.items))', 'BIGQUERY'))
        .toEqual([{qualifier: 'orders', name: 'items'}]);
    expect(columnReferences(
               '(SELECT SUM(sub_col) FROM (SELECT orders.net_amount AS sub_col))',
               'BIGQUERY'))
        .toEqual([{qualifier: 'orders', name: 'net_amount'}]);
    expect(columnReferences(
               '(SELECT SUM(x + orders.bad_field) FROM UNNEST(orders.items))',
               'BIGQUERY'))
        .toEqual([
          {qualifier: 'orders', name: 'items'},
          {qualifier: 'orders', name: 'bad_field'},
        ]);
    expect(columnReferences(
               '(SELECT SUM(x) FROM UNNEST(bare_items))', 'BIGQUERY'))
        .toEqual([{name: 'bare_items'}]);
    expect(columnReferences(
               '(WITH c AS (SELECT orders.id AS id) SELECT COUNT(c.id) FROM c)',
               'BIGQUERY'))
        .toEqual([{qualifier: 'orders', name: 'id'}]);
    expect(columnReferences(
               '(SELECT SUM(j.x + off) FROM UNNEST(orders.items) AS i WITH OFFSET AS off JOIN UNNEST(orders.items) AS j ON i.id = j.id)',
               'BIGQUERY'))
        .toEqual([
          {qualifier: 'orders', name: 'items'},
          {qualifier: 'orders', name: 'items'},
        ]);
    // A later FROM item can read the offset alias.
    expect(columnReferences(
               '(SELECT SUM(j) FROM UNNEST(orders.items) AS i WITH OFFSET AS off, UNNEST([off]) AS j)',
               'BIGQUERY'))
        .toEqual([{qualifier: 'orders', name: 'items'}]);
    expect(columnReferences(
               '(SELECT orders.net_amount AS a HAVING a > 0)',
               'BIGQUERY'))
        .toEqual([{qualifier: 'orders', name: 'net_amount'}]);
    expect(columnReferences(
               '(SELECT STRUCT(orders.net_amount AS v) AS a FROM UNNEST(orders.items) HAVING a.v > 0)',
               'BIGQUERY'))
        .toEqual([
          {qualifier: 'orders', name: 'items'},
          {qualifier: 'orders', name: 'net_amount'},
        ]);
    // Bound alias at the head of a struct path (both regular identifier and
    // keyword-like identifier `Time`).
    expect(columnReferences(
               '(SELECT s.addr.city FROM UNNEST(orders.items) AS s)',
               'BIGQUERY'))
        .toEqual([{qualifier: 'orders', name: 'items'}]);
    expect(columnReferences(
               'AGGREGATE(orders.items, 0, (acc, Time) -> acc + Time.addr.zip)',
               'DATABRICKS'))
        .toEqual([{qualifier: 'orders', name: 'items'}]);
    // Inner alias scoping: an inner subquery or lambda alias does not hide an
    // outer `s.x` reference outside that scope.
    expect(columnReferences(
               '(SELECT SUM(s.x) FROM UNNEST(orders.items) AS s) + s.x',
               'BIGQUERY'))
        .toEqual([
          {qualifier: 'orders', name: 'items'},
          {qualifier: 's', name: 'x'},
        ]);
    expect(columnReferences(
               'AGGREGATE(orders.items, 0, (acc, s) -> acc + s.price) + s.x',
               'DATABRICKS'))
        .toEqual([
          {qualifier: 'orders', name: 'items'},
          {qualifier: 's', name: 'x'},
        ]);
  });

  // A name matches an alias or a lambda parameter as the text's database
  // compares names. PostgreSQL folds an unquoted name to lower case and
  // standard SQL to upper case, and each keeps a quoted name as written. MySQL
  // matches a table alias only in the case written.
  test.each([
    ['SNOWFLAKE', 'SUM(ARRAY_SIZE(FILTER(orders.items, I -> i:qty > 1)))', [{qualifier: 'orders', name: 'items'}]],
    ['SNOWFLAKE', 'SUM(ARRAY_SIZE(FILTER(orders.items, "i" -> "i":qty > 1)))', [{qualifier: 'orders', name: 'items'}]],
    ['BIGQUERY', 'SUM((SELECT COUNT(*) FROM UNNEST(orders.items) AS I WHERE i.qty > 1))', [{qualifier: 'orders', name: 'items'}]],
    ['POSTGRES', '(SELECT COUNT(*) FROM shop.customers AS "C" WHERE c.active)', [{qualifier: 'c', name: 'active'}]],
    ['ANSI_SQL', '(SELECT COUNT(*) FROM shop.customers AS "c" WHERE c.active)', [{qualifier: 'c', name: 'active'}]],
    ['MYSQL', '(SELECT COUNT(*) FROM shop.customers AS C WHERE c.active)', [{qualifier: 'c', name: 'active'}]],
  ])('%s compares a name with an alias or lambda parameter as its database does: %s', (dialect, text, columns) => {
    expect(columnReferences(text, dialect)).toEqual(columns);
  });

  test('SAFE.DATE_DIFF reads the same columns as DATE_DIFF', () => {
    expect(columnReferences('SAFE.DATE_DIFF(orders.a, orders.b, DAY)', 'BIGQUERY'))
        .toEqual(columnReferences('DATE_DIFF(orders.a, orders.b, DAY)', 'BIGQUERY'));
    expect(columnReferences('SAFE.DATE_TRUNC(orders.d, MONTH)', 'BIGQUERY'))
        .toEqual([{qualifier: 'orders', name: 'd'}]);
    expect(columnReferences("SAFE.TIMESTAMP_TRUNC(orders.t, MONTH, 'America/Los_Angeles')", 'BIGQUERY'))
        .toEqual([{qualifier: 'orders', name: 't'}]);
    // Only the date part's argument is skipped, so a bare `d` before it is read.
    expect(columnReferences('SAFE.DATE_DIFF(orders.a, d, DAY)', 'BIGQUERY'))
        .toEqual(columnReferences('DATE_DIFF(orders.a, d, DAY)', 'BIGQUERY'));
  });

  // A SAFE. call of each other function that takes a date part skips the
  // argument that holds it.
  test.each([
    ['SAFE.DATETIME_DIFF(orders.a, orders.b, DAY)', ['a', 'b']],
    ['SAFE.TIMESTAMP_DIFF(orders.a, orders.b, HOUR)', ['a', 'b']],
    ['SAFE.TIME_DIFF(orders.a, orders.b, MINUTE)', ['a', 'b']],
    ['SAFE.DATETIME_TRUNC(orders.a, DAY)', ['a']],
    ['SAFE.TIME_TRUNC(orders.a, HOUR)', ['a']],
    ['SAFE.LAST_DAY(orders.a, MONTH)', ['a']],
  ])('%s reads the columns %j', (text, names) => {
    expect(columnReferences(text, 'BIGQUERY')).toEqual(names.map(name => ({qualifier: 'orders', name})));
  });

  test('reads the expression a chained function call applies to', () => {
    const name = [{qualifier: 'orders', name: 'name'}];
    expect(columnReferences('(orders.name).UPPER()', 'BIGQUERY')).toEqual(name);
    expect(columnReferences('(orders.name).LOWER().TRIM()', 'BIGQUERY'))
        .toEqual(name);
    expect(columnReferences('LOWER(orders.name).TRIM()', 'BIGQUERY'))
        .toEqual(name);
    expect(columnReferences('SUM((orders.amount).ABS())', 'BIGQUERY'))
        .toEqual([{qualifier: 'orders', name: 'amount'}]);
    // A namespace or dataset path before the dot is still not a column.
    expect(columnReferences('p.ds.my_udf(orders.amount)', 'BIGQUERY'))
        .toEqual([{qualifier: 'orders', name: 'amount'}]);
  });

  test('reads the first part as the qualifier when it is also a type name', () => {
    // The engine parses `Time.hour` as a field of a column named `Time`.
    expect(columnReferences('COUNT(DISTINCT Time.hour)', 'BIGQUERY'))
        .toEqual([{qualifier: 'Time', name: 'hour'}]);
    expect(columnReferences('Time.address.city', 'BIGQUERY'))
        .toEqual([{qualifier: 'Time', name: 'address'}]);
    expect(columnReferences('orders.address.city', 'BIGQUERY'))
        .toEqual([{qualifier: 'orders', name: 'address'}]);
  });

  test('reads a text that starts with a keyword used as an entity name', () => {
    expect(columnReferences('Order.amount - Order.discount', 'BIGQUERY'))
        .toEqual([
          {qualifier: 'Order', name: 'amount'},
          {qualifier: 'Order', name: 'discount'},
        ]);
    expect(columnReferences('Group.size -- a trailing comment', 'ANSI_SQL'))
        .toEqual([{qualifier: 'Group', name: 'size'}]);
  });

  test('reads only a text that is one whole expression', () => {
    expect(columnReferences('Values.a + 1', 'BIGQUERY'))
        .toEqual([{qualifier: 'Values', name: 'a'}]);
    for (const bad of [
           'a) + (b', 'x) FROM t WHERE (y', 'x FROM t', 'a, b', 'x WHERE y',
           'x) WHERE (y', 'DISTINCT x', 'x AS y', 'a b', 'x LIMIT 1',
         ]) {
      expect(columnReferences(bad, 'BIGQUERY')).toBeUndefined();
    }
  });

  test('writes a quoted part without quotes when the tokens give no spelling for it', () => {
    expect(withWritten(
               [{qualifier: 'x', name: 'a', quotedQualifier: true}], 'y.a', 'BIGQUERY'))
        .toEqual([{qualifier: 'x', name: 'a', quotedQualifier: true, written: 'x.a'}]);
  });

  test('reads a dialect name in any case', () => {
    expect(columnReferences('SUM("orders"."amount")', 'snowflake'))
        .toEqual([{qualifier: 'orders', name: 'amount', quotedQualifier: true,
                   quotedName: true, written: '"orders"."amount"'}]);
  });

  test('matches a bare name in any case and a quoted one in its own case', () => {
    expect(read('Orders.amount + `Orders`.tax', 'BIGQUERY', 'orders'))
        .toEqual(['amount']);
    const columns = columnReferences('orders.AMOUNT + orders.`TAX`', 'BIGQUERY')!;
    expect(fieldsReadOn(columns, 'orders', ['amount', 'tax']))
        .toEqual(['amount', 'TAX']);
  });

  test('an empty expression reads nothing', () => {
    expect(columnReferences('', 'BIGQUERY')).toEqual([]);
    expect(columnReferences('  ', 'BIGQUERY')).toEqual([]);
  });

  test('returns undefined for text the parser cannot read', () => {
    expect(columnReferences('SUM(orders.amount', 'ANSI_SQL')).toBeUndefined();
    expect(columnReferences('a; b', 'BIGQUERY')).toBeUndefined();
  });

  test('reads SQL Server text as T-SQL', () => {
    // Bracketed names are T-SQL only: the dialect-neutral parser cannot read
    // them.
    expect(columnReferences('SUM([orders].[amount])', 'SQLSERVER'))
        .toEqual([{qualifier: 'orders', name: 'amount', quotedQualifier: true,
                   quotedName: true, written: '[orders].[amount]'}]);
    expect(columnReferences('COUNT(DISTINCT orders.[customer id])', 'SQLSERVER'))
        .toEqual([{qualifier: 'orders', name: 'customer id', quotedName: true,
                   written: 'orders.[customer id]'}]);
    expect(columnReferences('SUM([orders].[amount])', 'ANSI_SQL'))
        .toBeUndefined();
    expect(columnReferences('SUM(ISNULL(orders.discount, 0))', 'SQLSERVER'))
        .toEqual([{qualifier: 'orders', name: 'discount'}]);
    // DATEDIFF puts the date part first; it is not a column.
    for (const unit of ['day', 'dd']) {
      expect(columnReferences(
                 `AVG(DATEDIFF(${unit}, orders.start_date, orders.end_date))`,
                 'SQLSERVER'))
          .toEqual([
            {qualifier: 'orders', name: 'start_date'},
            {qualifier: 'orders', name: 'end_date'},
          ]);
    }
    // DATE_BUCKET puts the date part first too. BigQuery's DATE_BUCKET takes
    // the date first, so there `d` is a column.
    expect(columnReferences(
               'COUNT(DISTINCT DATE_BUCKET(week, 1, orders.order_date))',
               'SQLSERVER'))
        .toEqual([{qualifier: 'orders', name: 'order_date'}]);
    expect(columnReferences(
               "DATE_BUCKET(d, INTERVAL 7 DAY, DATE '2020-01-01')", 'BIGQUERY'))
        .toEqual([{name: 'd'}]);
    // A method of a column, such as geography's STLength, reads the column. A
    // two-part function name is still a function.
    expect(columnReferences('MAX(orders.geo.STLength())', 'SQLSERVER'))
        .toEqual([{qualifier: 'orders', name: 'geo'}]);
    expect(columnReferences('SUM(dbo.fn_tax(orders.amount))', 'SQLSERVER'))
        .toEqual([{qualifier: 'orders', name: 'amount'}]);
  });

  test('reads MySQL comments and executable comments as MySQL does', () => {
    // MySQL starts a comment at #, and reads a--b as a - -b.
    expect(columnReferences("IF(s = '#', a--b, c) # c's", 'MYSQL'))
        .toEqual([{name: 's'}, {name: 'a'}, {name: 'b'}, {name: 'c'}]);
    expect(columnReferences('1 /*! + orders.id */', 'MYSQL'))
        .toEqual([{qualifier: 'orders', name: 'id'}]);
    expect(columnReferences('1 /*!50000 + `orders`.`id` */', 'MYSQL'))
        .toEqual([{qualifier: 'orders', name: 'id', quotedQualifier: true, quotedName: true, written: '`orders`.`id`'}]);
    expect(columnReferences('1 /*! + Orders.id **/ 3', 'MYSQL'))
        .toEqual([{qualifier: 'Orders', name: 'id'}]);
    expect(columnReferences('1 /*! + Orders.id */* 3', 'MYSQL'))
        .toEqual([{qualifier: 'Orders', name: 'id'}]);
    expect(columnReferences('1 /*! /*! + Orders.id */', 'MYSQL'))
        .toEqual([{qualifier: 'Orders', name: 'id'}]);
    expect(columnReferences('1 /*! + Orders.id /*! */', 'MYSQL'))
        .toEqual([{qualifier: 'Orders', name: 'id'}]);
    expect(columnReferences('/*!500001*Orders.id*/', 'MYSQL'))
        .toEqual([{qualifier: 'Orders', name: 'id'}]);
    expect(columnReferences('/*!5000012*Orders.id*/', 'MYSQL'))
        .toEqual([{qualifier: 'Orders', name: 'id'}]);
    expect(columnReferences('1 /*!080034 + Orders.id */', 'MYSQL'))
        .toEqual([{qualifier: 'Orders', name: 'id'}]);
    expect(columnReferences('1 /*!080034\f+ Orders.id */', 'MYSQL'))
        .toEqual([{qualifier: 'Orders', name: 'id'}]);
    expect(columnReferences('1 /*!080034\v+ Orders.id */', 'MYSQL'))
        .toEqual([{qualifier: 'Orders', name: 'id'}]);
    expect(columnReferences('1 /*! + Orders.id */ /*! + 2 */', 'MYSQL'))
        .toEqual([{qualifier: 'Orders', name: 'id'}]);
    // Unclosed MySQL executable comments are syntax errors in MySQL and stay unreadable.
    expect(columnReferences('1 /*! + Orders.id */ /*! unclosed', 'MYSQL')).toBeUndefined();
    expect(columnReferences('1 /*! + 2', 'MYSQL')).toBeUndefined();
    expect(sqlTokens('1 /*! + 2', 'MYSQL')).toBeUndefined();
    expect(sqlTokens('/*!', 'MYSQL')).toBeUndefined();
    expect(holdsNoSql('/*!', 'MYSQL')).toBe(false);
    expect(withoutComments('/* a */ 1 /*! + 2', 'MYSQL')).toBe('/* a */ 1 /*! + 2');
  });

  test('reads BigQuery raw byte literals without losing entity-qualified columns (b/601807034)', () => {
    for (const expr of [
           "orders.id + LENGTH(rb'x')",
           "orders.id + LENGTH(br'x\\y')",
           'orders.id + LENGTH(RB"x\\"y")',
           "orders.id + LENGTH(rb'''a'b\nc''')",
           'orders.id + LENGTH(br"""a"b\nc""")',
         ]) {
      expect(columnReferences(expr, 'BIGQUERY'), expr)
          .toEqual([{qualifier: 'orders', name: 'id'}]);
    }
    expect(columnReferences("`orders`.`id` + LENGTH(rb'x')", 'BIGQUERY'))
        .toEqual([{qualifier: 'orders', name: 'id', quotedQualifier: true, quotedName: true, written: '`orders`.`id`'}]);
    expect(columnReferences("orders.rb = 'x'", 'BIGQUERY'))
        .toEqual([{qualifier: 'orders', name: 'rb'}]);
  });

  test('parses valid BigQuery trailing commas in SELECT lists via sqlExpressionTree and rejects malformed ones', () => {
    expect(sqlExpressionTree('(SELECT 1, )', 'BIGQUERY')).toBeDefined();
    expect(sqlExpressionTree('(SELECT arr[OFFSET(0)], )', 'BIGQUERY')).toBeDefined();
    expect(sqlExpressionTree('(SELECT arr[OFFSET(0)], GROUP BY 1)', 'BIGQUERY')).toBeDefined();
    expect(sqlExpressionTree('(SELECT 1 AS offset, 2, )', 'BIGQUERY')).toBeDefined();
    expect(sqlExpressionTree('(SELECT * EXCEPT (a), )', 'BIGQUERY')).toBeDefined();
    expect(sqlExpressionTree('(SELECT * EXCEPT (a), GROUP BY 1)', 'BIGQUERY')).toBeDefined();
    expect(sqlExpressionTree('(SELECT t.from, orders.id, )', 'BIGQUERY')).toBeDefined();
    expect(sqlExpressionTree('(SELECT t.from, b, GROUP BY 1)', 'BIGQUERY')).toBeDefined();
    expect(sqlExpressionTree('(SELECT 1 AS qualify, 2, )', 'SPANNER')).toBeDefined();
    expect(sqlExpressionTree('(SELECT a IS DISTINCT FROM b, )', 'BIGQUERY')).toBeDefined();
    expect(sqlExpressionTree('(SELECT a IS NOT DISTINCT FROM b, GROUP BY 1)', 'BIGQUERY')).toBeDefined();
    expect(columnReferences('(SELECT orders.id IS DISTINCT FROM 1, orders.x, )', 'BIGQUERY'))
        .toEqual([{qualifier: 'orders', name: 'id'}, {qualifier: 'orders', name: 'x'}]);
    expect(sqlExpressionTree('(SELECT (SELECT 1, ), )', 'BIGQUERY')).toBeDefined();
    expect(columnReferences('(SELECT orders.id, FROM t)', 'BIGQUERY'))
        .toEqual([{qualifier: 'orders', name: 'id'}]);
    expect(columnReferences('(SELECT orders.id, arr[OFFSET(0)], )', 'BIGQUERY'))
        .toEqual([{qualifier: 'orders', name: 'id'}, {name: 'arr'}]);
    expect(columnReferences('(SELECT t.from, orders.id, )', 'BIGQUERY'))
        .toEqual([{qualifier: 't', name: 'from'}, {qualifier: 'orders', name: 'id'}]);
    expect(sqlExpressionTree('(SELECT , )', 'BIGQUERY')).toBeUndefined();
    expect(sqlExpressionTree('(SELECT DISTINCT , FROM t)', 'BIGQUERY')).toBeUndefined();
  });
});

describe('holdsSubquery', () => {
  test('falls back to lexical detection when sqlTokens fails (b/601807034)', () => {
    const cases: Array<[string, string, boolean]> = [
      ['BIGQUERY', "(SELECT 1) + 'unclosed", true],
      ['POSTGRES', "(WITH x(a) AS (VALUES (1)) TABLE x) + 'unclosed", true],
      ['POSTGRES', '(WITH x AS(VALUES (1)) TABLE x) + \f 1', true],
      ['POSTGRES', '(WITH x(a)AS(VALUES (1)) TABLE x) + \f 1', true],
      ['POSTGRES', '(WITH x AS MATERIALIZED(VALUES (1)) TABLE x) + \f 1', true],
      ['POSTGRES', '(WITH x AS NOT MATERIALIZED(VALUES (1)) TABLE x) + \f 1', true],
      ['POSTGRES', '(WITH fooas (1)) + \f 1', false],
      ['MYSQL', "1 /*! + (SELECT 1) */ + 'unclosed", true],
      ['MYSQL', "1 /*! + (SELECT 1) */ /*! unclosed + 'unclosed", true],
      ['MYSQL', "'''' + (SELECT 1) + 'unclosed", true],
      ['SQLSERVER', "'''' + (SELECT 1) + 'unclosed", true],
      ['ANSI_SQL', "'''' + (SELECT 1) + 'unclosed", true],
      ['SNOWFLAKE', "'''' + (SELECT 1) + 'unclosed", true],
      ['DATABRICKS', "'''' + (SELECT 1) + 'unclosed", true],
      ['DATABRICKS', "r'a\\' + (SELECT 1) + 'unclosed", true],
      ['DATABRICKS', 'R"a\\" + (SELECT 1) + \'unclosed', true],
      ['SNOWFLAKE', "$$(SELECT 1)$$ + 'unclosed", false],
      ['SQLSERVER', "'a\\' + (SELECT 1) + 'unclosed", true],
      ['ANSI_SQL', "'a\\' + (SELECT 1) + 'unclosed", true],
      ['SQLSERVER', "(WITH [x] AS (VALUES (1)) SELECT * FROM [x]) + 'unclosed", true],
      ['SQLSERVER', "([SELECT]) + 'unclosed", false],
      ['POSTGRES', "'a\\' + (SELECT 1) + 'unclosed", true],
      ['postgres', "'a\\' + (SELECT 1) + 'unclosed", true],
      ['POSTGRES', "(WITH café AS (VALUES (1)) TABLE café) + 'unclosed", true],
      ['BIGQUERY', "'(SELECT 1)' + 'unclosed", false],
      ['BIGQUERY', "a -- (SELECT 1)\n + 'unclosed", false],
    ];
    for (const [dialect, expr, want] of cases) {
      expect(sqlTokens(expr, dialect), `${dialect} ${expr} should fail sqlTokens`).toBeUndefined();
      expect(holdsSubquery(expr, dialect), `${dialect} ${expr}`).toBe(want);
    }
  });

  test.each([
    // b/601807034: BigQuery trailing commas in SELECT lists and unparseable fallback.
    ['BIGQUERY', '(SELECT 1, )', true],
    ['BIGQUERY', '(SELECT a, b, FROM t)', true],
    ['BIGQUERY', '(SELECT 1, UNION ALL SELECT 2, )', true],
    ['BIGQUERY', '(SELECT 1, QUALIFY TRUE)', true],
    ['BIGQUERY', 'EXISTS (SELECT 1, )', true],
    ['BIGQUERY', 'x IN (SELECT 1, )', true],
    ['BIGQUERY', "1 + (SELECT 1 FROM UNNEST([rb'x']))", true],
    ['BIGQUERY', '(SELECT 1 FROM t WHERE 1 = )', true],
    ['BIGQUERY', "'(SELECT 1, )'", false],
    ['BIGQUERY', 'a -- (SELECT 1, )', false],
    ['BIGQUERY', 'f(a, )', false],
    ['BIGQUERY', 'a, b', false],
    // b/601806947: PostgreSQL CTE ending in TABLE and non-CTE WITH forms.
    ['POSTGRES', '(WITH x(a) AS (VALUES (1)) TABLE x)', true],
    ['POSTGRES', 'WITH x(a) AS (VALUES (1)) TABLE x', true],
    ['POSTGRES', '(WITH "x"("a") AS (VALUES (1)) TABLE "x")', true],
    ['POSTGRES', '(WITH "recursive" AS (VALUES (1)) TABLE "recursive")', true],
    ['POSTGRES', '(WITH "recursive" x AS (VALUES (1)) TABLE x)', false],
    ['POSTGRES', '(WITH recursive AS (VALUES (1)) TABLE recursive)', true],
    ['POSTGRES', '(WITH recursive(a) AS (VALUES (1)) TABLE recursive)', true],
    ['ALLOYDB', '(WITH recursive AS (VALUES (1)) TABLE recursive)', true],
    ['POSTGRES', '(WITH "materialized" AS (VALUES (1)) TABLE "materialized")', true],
    ['POSTGRES', '(WITH RECURSIVE x(a) AS (VALUES (1)) TABLE x)', true],
    ['POSTGRES', '(WITH x AS MATERIALIZED (VALUES (1)) TABLE x)', true],
    ['POSTGRES', '(WITH x AS NOT MATERIALIZED (VALUES (1)) TABLE x)', true],
    ['ALLOYDB', '(WITH x(a) AS (VALUES (1)) TABLE x)', true],
    ['POSTGRES', 'CAST(x AS TIMESTAMP WITH TIME ZONE)', false],
    ['POSTGRES', 'PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY x)', false],
    ['BIGQUERY', 'UNNEST(arr) WITH OFFSET AS off', false],
    ['POSTGRES', "'(WITH x(a) AS (VALUES (1)) TABLE x)'", false],
    // b/601807035: MySQL executable comments unwrap for validation while regular comments and hints do not.
    ['MYSQL', '1 /*! + (SELECT 1) */', true],
    ['MYSQL', '1 /*!50000 + (SELECT 1) */', true],
    ['MYSQL', '1 /*!080034 + (SELECT 1) */', true],
    ['MYSQL', '1 /*!080034\f+ (SELECT 1) */', true],
    ['MYSQL', '1 /*!080034\v+ (SELECT 1) */', true],
    ['MYSQL', '1 /*! \f + (SELECT 1) */', true],
    ['MYSQL', "1 /*! + (SELECT 1) + 'unclosed */", true],
    ['MYSQL', "1 /*! + '*/' + (SELECT 1) */", true],
    ['MYSQL', '1 /*! + (SELECT 1)\n */', true],
    ['MYSQL', '/*!50000(SELECT 1)*/', true],
    ['MYSQL', '1 /*! + (SELECT 1) **/ 3', true],
    ['MYSQL', '1 /*! + (SELECT 1) */* 3', true],
    ['MYSQL', '1 /*! /*! + (SELECT 1) */', true],
    ['MYSQL', '1 /*! /*!50000 + (SELECT 1) */', true],
    ['MYSQL', '1 /*! + (SELECT 1) /*! */', true],
    ['MYSQL', '1 /*! /* c */ + (SELECT 1) */', true],
    ['MYSQL', '/*!500001+(SELECT 1)*/', true],
    ['MYSQL', '1 /*! + (SELECT 1) */ /*! unclosed', true],
    ['MYSQL', '1 /*! + (SELECT 1)', true],
    ['MYSQL', '1 /* + (SELECT 1) */', false],
    ['MYSQL', '1 /*+ NO_MERGE() */', false],
    ['MYSQL', '1 /* /*! + (SELECT 1) */', false],
    ['MYSQL', "'/*! + (SELECT 1) */'", false],
  ] as const)('%s %s -> %s', (dialect, expression, want) => {
    expect(holdsSubquery(expression, dialect)).toBe(want);
  });
});

describe('columnsForSource', () => {
  test('reads an ANSI_SQL text in its tables\' dialect, and not at all when no lookup gave it', () => {
    expect(columnsForSource('UPPER("c")', 'ANSI_SQL', 'POSTGRES'))
        .toEqual([{name: 'c', quotedName: true}]);
    expect(columnsForSource('UPPER("c")', 'ANSI_SQL', null)).toBeUndefined();
    expect(columnsForSource('UPPER(c)', 'MYSQL', null)).toEqual([{name: 'c'}]);
  });
});

describe('columnsWithoutDialect', () => {
  // T-SQL's parser panics on IF(...).
  test('reads no text one of the dialects cannot parse, and prints nothing', () => {
    const error = spyOn(console, 'error');
    try {
      expect(columnsWithoutDialect('IF(t.flag, t.a, 0)', ['MYSQL', 'SQLSERVER']))
          .toBeUndefined();
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
});

describe('entitiesReached', () => {
  test('returns declared entities referenced in order without duplicates', () => {
    const cols = columnReferences(
        'orders.amount + customer.id + orders.tax + other.x', 'BIGQUERY')!;
    expect(entitiesReached(cols, ['orders', 'customer']))
        .toEqual(['orders', 'customer']);
  });
});

describe('measureEntities', () => {
  test('matches only the start of a dotted chain, never a struct subfield', () => {
    const entities = ['orders', 'shipping_address', 'customer'];
    expect(measureEntities('orders.shipping_address.city', entities))
        .toEqual(['orders']);
    expect(measureEntities('`orders`.`shipping_address`.city', entities))
        .toEqual(['orders']);
    expect(measureEntities('orders.`shipping_address`.city', entities))
        .toEqual(['orders']);
    expect(measureEntities("'orders.customer.id'", entities)).toEqual([]);
  });

  test('reads the entities the SQL parser reads, in the order written', () => {
    const entities = ['orders', 'customer', 'NET', 'Date'];
    expect(measureEntities(
               'SUM(customer.a + orders.b + customer.c)', entities))
        .toEqual(['customer', 'orders']);
    // A function namespace, a comment and a string literal of any quoting
    // read no entity.
    expect(measureEntities('COUNT(DISTINCT NET.HOST(orders.url))', entities))
        .toEqual(['orders']);
    expect(measureEntities('SUM(orders.amount) -- customer.id', entities))
        .toEqual(['orders']);
    expect(measureEntities(
               "SUM(IF(orders.s = '''customer.x''', 1, 0))", entities))
        .toEqual(['orders']);
    // A qualifier the parser reserves as a keyword still reads.
    expect(measureEntities('SUM(Date.days)', entities)).toEqual(['Date']);
    expect(measureEntities('SUM(orders.amount * Date.factor)', entities))
        .toEqual(['orders', 'Date']);
  });

  test('falls back to the anchor only when the SQL reads no entity', () => {
    expect(measureEntities('COUNT(*)', ['orders'], 'orders'))
        .toEqual(['orders']);
    expect(measureEntities('COUNT(*)', ['orders'])).toEqual([]);
    expect(measureEntities('SUM(customer.id)', ['orders', 'customer'],
                           'orders'))
        .toEqual(['customer']);
  });
});

describe('withoutQualifier', () => {
  test('strips only the leading entity qualifier and preserves a struct field of the same name', () => {
    expect(withoutQualifier('orders.orders.id', 'orders')).toBe('orders.id');
    expect(withoutQualifier('`orders`.`orders`.id', 'orders'))
        .toBe('`orders`.id');
  });

  test('keeps the rest of the text as written', () => {
    expect(withoutQualifier('IF(orders.a > 0, orders.b, NULL)', 'orders'))
        .toBe('IF(a > 0, b, NULL)');
    expect(withoutQualifier("REGEXP_CONTAINS(orders.s, r'^a')", 'orders'))
        .toBe("REGEXP_CONTAINS(s, r'^a')");
    expect(withoutQualifier('customer_orders.x + orders.y', 'orders'))
        .toBe('customer_orders.x + y');
    expect(withoutQualifier('amount', 'orders')).toBe('amount');
  });

  test('leaves a string literal, a comment and a function namespace alone', () => {
    expect(withoutQualifier("CONCAT(orders.a, 'orders.b')", 'orders'))
        .toBe("CONCAT(a, 'orders.b')");
    expect(withoutQualifier("orders.a || '''orders.b'''", 'orders'))
        .toBe("a || '''orders.b'''");
    expect(withoutQualifier('SUM(orders.amount) -- orders.x', 'orders'))
        .toBe('SUM(amount) -- orders.x');
    expect(withoutQualifier('NET.HOST(NET.url)', 'NET')).toBe('NET.HOST(url)');
  });

  test('reads the qualifier as the dialect quotes it, and one the parser reserves', () => {
    expect(withoutQualifier('Date.days * 2', 'Date')).toBe('days * 2');
    expect(withoutQualifier('Order.id', 'Order')).toBe('id');
    // BigQuery reads a double-quoted name as a string, PostgreSQL as a name.
    expect(withoutQualifier('"orders".amount', 'orders'))
        .toBe('"orders".amount');
    expect(withoutQualifier('"orders".amount', 'orders', 'POSTGRES'))
        .toBe('amount');
  });

  test('strips every qualifier written exactly as the name in SQL the parser cannot read', () => {
    expect(withoutQualifier('orders.', 'orders')).toBe('');
    expect(withoutQualifier('orders.a orders.b', 'orders')).toBe('a b');
    expect(withoutQualifier(
               'SAFE.DIVIDE(safe.a, IF(safe.b > 0, safe.b, NULL)) OVER ()', 'safe'))
        .toBe('SAFE.DIVIDE(a, IF(b > 0, b, NULL)) OVER ()');
  });
});

describe('withSiblingsSpliced', () => {
  test('puts each sibling\'s SQL in place of its column and its qualifier, and leaves the rest as written', () => {
    const sql = new Map([['d', 'order_date'], ['n', '(x + 1)']]);
    expect(withSiblingsSpliced(
               'EXTRACT(DAYOFWEEK FROM orders.d) + orders.n * orders.m',
               'orders', sql))
        .toBe('EXTRACT(DAYOFWEEK FROM order_date) + (x + 1) * m');
    expect(withSiblingsSpliced('`orders`.`n`.f || "orders.n"', 'orders', sql))
        .toBe('(x + 1).f || "orders.n"');
  });

  test('reads a qualifier the parser reserves', () => {
    expect(withSiblingsSpliced('Date.days / 7', 'Date',
                               new Map([['days', 'd_days']])))
        .toBe('d_days / 7');
  });
});

describe('fieldsNamed', () => {
  test('gives each field named after a qualifier, as declared, in the order written', () => {
    expect(fieldsNamed(
               "orders.a + `orders`.`b`.c + other.d + 'orders.e' + orders.a",
               'orders', ['a', 'b', 'd', 'e']))
        .toEqual(['a', 'b', 'a']);
    expect(fieldsNamed('amount', 'orders', ['amount'])).toEqual([]);
    // A bare name matches in any case, a quoted one only in its own.
    expect(fieldsNamed('ORDERS.A + orders.`B` + orders.c', 'orders', ['a', 'b']))
        .toEqual(['a']);
  });

  test('reads a qualifier the parser reserves, and the dialect\'s quoting', () => {
    expect(fieldsNamed('Date.days / 7', 'Date', ['days'])).toEqual(['days']);
    expect(fieldsNamed('"orders"."a" + 1', 'orders', ['a'], 'POSTGRES'))
        .toEqual(['a']);
  });
});

describe('unusedName', () => {
  test('adds underscores until the text does not hold the name in any case', () => {
    expect(unusedName('SUM(orders.amount)', 'kcmd_entity')).toBe('kcmd_entity');
    expect(unusedName('SUM(KCMD_ENTITY.a) + kcmd_entity_', 'kcmd_entity'))
        .toBe('kcmd_entity__');
  });
});

describe('requalified', () => {
  test('renames the qualifier and leaves the rest as written', () => {
    expect(requalified("Person.a || 'Person.b' || Person.Person.c", 'Person',
                       'Customer'))
        .toBe("Customer.a || 'Person.b' || Customer.Person.c");
    expect(requalified('People.a + Person', 'Person', 'Customer'))
        .toBe('People.a + Person');
  });

  test('keeps the qualifier\'s quotes as the dialect reads them', () => {
    expect(requalified('`Person`.a', 'Person', 'Customer'))
        .toBe('`Customer`.a');
    expect(requalified('"Person".a', 'Person', 'Customer'))
        .toBe('"Person".a');
    expect(requalified('"Person".a', 'Person', 'Customer', 'POSTGRES'))
        .toBe('"Customer".a');
  });
});

describe('singleAggregate', () => {
  test('gives the function, the operand and DISTINCT as written', () => {
    const agg = (text: string) => singleAggregate(text, 'BIGQUERY');
    expect(agg('COUNT(DISTINCT(orders.id))'))
        .toEqual({fn: 'COUNT', operand: 'orders.id', distinct: true});
    expect(agg('count(distinct `orders`.id)'))
        .toEqual({fn: 'count', operand: '`orders`.id', distinct: true});
    expect(agg('SUM(ALL o.amount)'))
        .toEqual({fn: 'SUM', operand: 'o.amount', distinct: false});
    expect(agg('(SUM((o.amount * o.qty))) -- net'))
        .toEqual({fn: 'SUM', operand: 'o.amount * o.qty', distinct: false});
    expect(agg('COUNT(DISTINCT (o.a + o.b))'))
        .toEqual({fn: 'COUNT', operand: 'o.a + o.b', distinct: true});
    expect(agg('MAX(SAFE.DIVIDE(o.a, o.b))'))
        .toEqual({fn: 'MAX', operand: 'SAFE.DIVIDE(o.a, o.b)', distinct: false});
    expect(agg('COUNT(*)'))
        .toEqual({fn: 'COUNT', operand: '*', distinct: false});
    expect(agg('SUM(o.amount) / 2')).toBeUndefined();
  });
});
describe('measureAggregates', () => {
  const problem = (text: string, dialect = 'BIGQUERY') => {
    const read = measureAggregates(text, dialect);
    return {text, problem: 'problem' in read ? read.problem : undefined};
  };

  test('reads aggregates of the five over one operand, with scalar SQL around them', () => {
    for (const text of [
           'SUM(o.amount)', 'avg(o.amount * o.qty)', 'COUNT(DISTINCT o.id)',
           'SUM(ALL o.amount)', 'COUNT(*)', '(SUM(o.amount))',
           'SUM(o.amount) -- net', '/* net */ MIN(o.amount)', 'SUM((o.amount))',
           'SUM(IF(o.a, o.b, 0))', 'SUM(CASE WHEN o.a THEN o.b END)',
           'MAX(GREATEST(o.a, o.b))', 'SUM(SAFE.DIVIDE(o.a, o.b))',
           'SUM(o.amount) / COUNT(o.id)', 'SUM(o.amount) + 0',
           'SUM(o.amount) / 1000', 'COUNT(*) * 2',
           'SAFE_DIVIDE(SUM(IF(o.s = \'F\', o.a, 0)), SUM(o.a))',
           'CASE WHEN COUNT(o.id) = 0 THEN NULL ELSE SUM(o.a) / COUNT(o.id) END',
           'ROUND(AVG(o.a), 2)', '-MAX(o.a)', 'IFNULL(SUM(o.a), 0)',
           'SUM(ds.f(o.a)) / COUNT(o.id)', 'SUM(`p.ds.f`(o.a))',
           'SAFE.SAFE_DIVIDE(SUM(o.a), COUNT(o.id))',
           'safe.safe_divide(SUM(o.a), COUNT(o.id))',
           'SUM(o.a) + (COUNT(o.b))', 'SUM(o.a) * +(COUNT(o.b))',
         ]) {
      expect(problem(text)).toEqual({text, problem: undefined});
    }
    expect(problem('MIN(o.amount)', 'POSTGRES').problem).toBeUndefined();
    expect(problem('MAX(o.amount)', 'ANSI_SQL').problem).toBeUndefined();
  });

  test('gives each aggregate where it is written, with its operand', () => {
    const text = 'SAFE_DIVIDE(SUM(IF(o.s = \'😀\', o.a, 0)), count(DISTINCT o.a))';
    expect(measureAggregates(text, 'BIGQUERY')).toEqual({
      aggregates: [
        {start: 12, end: 38, fn: 'SUM', operand: 'IF(o.s = \'😀\', o.a, 0)',
         distinct: false},
        {start: 40, end: 59, fn: 'count', operand: 'o.a', distinct: true},
      ]
    });
    expect(measureAggregates('COUNT(*) + 0', 'BIGQUERY')).toEqual({
      aggregates: [{start: 0, end: 8, fn: 'COUNT', operand: '*', distinct: false}]
    });
    // A sign or parentheses before an aggregate are not part of it.
    for (const text of
             ['SUM(o.a) * +(COUNT(o.b))', 'SUM(o.a) * ((COUNT(o.b)))']) {
      expect(measureAggregates(text, 'BIGQUERY')).toEqual({
        aggregates: [
          {start: 0, end: 8, fn: 'SUM', operand: 'o.a', distinct: false},
          {start: 13, end: 23, fn: 'COUNT', operand: 'o.b', distinct: false},
        ]
      });
    }
  });

  test('says why anything else cannot be a measure', () => {
    const expected: Array<[string, string]> = [
      ['o.amount', 'it holds no aggregate (SUM, AVG, COUNT, MIN, MAX)'],
      ['o.amount * 2', 'it holds no aggregate (SUM, AVG, COUNT, MIN, MAX)'],
      ['o.amount - SUM(o.discount)',
       'it reads field \'amount\' outside an aggregate'],
      ['CASE WHEN o.flag THEN SUM(o.a) END',
       'it reads field \'flag\' outside an aggregate'],
      // A user-defined function named like an aggregate is not one.
      ['`p.ds.max`(o.amount) + SUM(o.tax)',
       'it reads field \'amount\' outside an aggregate'],
      ...['SUM(o.a) + SAFE.SUM(o.b)', 'SUM(o.a) + SAFE.SUM(1)'].map(
          (text): [string, string] => [
            text,
            'it uses SAFE.SUM, which BigQuery does not allow in a measure ' +
                '(SUM, AVG, COUNT, MIN, MAX)'
          ]),
      ...[
        ['`proj.ds.safe_ratio`(SUM(o.a), COUNT(o.id))', 'proj.ds.safe_ratio'],
        ['ds.f(SUM(o.a))', 'ds.f'],
        ['p.ds.f(SUM(o.a), 2)', 'p.ds.f'],
        ['`p.ds`.f(SUM(o.a))', 'p.ds.f'],
        ['ROUND(ds.f(SUM(o.a)), 2)', 'ds.f'],
        ['a.b.ds.f(SUM(o.a))', 'a.b.ds.f'],
        ['SUM(o.a) / ds.f(1)', 'ds.f'],
        // BigQuery reads `ml` and `net` here as datasets, and `safe.` as the
        // SAFE prefix, which a name backquoted whole does not hold.
        ['ml.score(SUM(o.amount))', 'ml.score'],
        ['net.score(SUM(o.amount))', 'net.score'],
        ['safe.ds.f(SUM(o.amount))', 'ds.f'],
        ['`safe`.ds.f(SUM(o.amount))', 'ds.f'],
        ['`SAFE.LOG10`(SUM(o.amount))', 'SAFE.LOG10'],
        // BigQuery cannot read its own ML.BUCKETIZE here either.
        ['ML.BUCKETIZE(SUM(o.a), [0, 10])', 'ML.BUCKETIZE'],
      ].map(([text, udf]): [string, string] => [
        text,
        `it calls user-defined function '${udf}' outside an aggregate, ` +
            `which BigQuery cannot read in a measure`
      ]),
      ['STDDEV(o.amount)',
       'it uses STDDEV, which BigQuery does not allow in a measure (SUM, AVG, ' +
           'COUNT, MIN, MAX)'],
      ['SUM(o.a) / COUNTIF(o.amount > 0)',
       'it uses COUNTIF, which BigQuery does not allow in a measure (SUM, ' +
           'AVG, COUNT, MIN, MAX)'],
      ['APPROX_COUNT_DISTINCT(o.id)',
       'it uses APPROX_COUNT_DISTINCT, which BigQuery does not allow in a ' +
           'measure (SUM, AVG, COUNT, MIN, MAX)'],
      ['CORR(o.a, o.b)',
       'it uses CORR, which BigQuery does not allow in a measure (SUM, AVG, ' +
           'COUNT, MIN, MAX)'],
      ['SUM(o.amount) OVER ()', 'it uses a window or a subquery'],
      ['SUM(o.a) / (SELECT 1)', 'it uses a window or a subquery'],
      ['SUM(MAX(o.amount))', 'it nests an aggregate, a window or a subquery'],
      ['SUM(SUM(o.amount) OVER ())',
       'it nests an aggregate, a window or a subquery'],
      ['SUM((SELECT 1))', 'it nests an aggregate, a window or a subquery'],
      ['MIN(o.a, o.b)',
       'it calls MIN with 2 operands, where an aggregate in a measure takes ' +
           'one'],
      ['COUNT(o.a, o.b)',
       'it calls COUNT with 2 operands, where an aggregate in a measure takes ' +
           'one'],
      ['COUNT(DISTINCT o.a, o.b)',
       'it calls COUNT with 2 operands, where an aggregate in a measure takes ' +
           'one'],
      ['SUM(((o.a, o.b)))',
       'it calls SUM with 2 operands, where an aggregate in a measure takes ' +
           'one'],
      ...['SUM(*)', 'COUNT(DISTINCT *)', 'COUNT((*))',
          'SUM(o.amount) FILTER (WHERE o.amount > 0)',
          'SUM(o.amount ORDER BY o.id)', 'SUM(o.amount IGNORE NULLS)']
          .map((text): [string, string] => [
            text,
            `it calls ${text.slice(0, text.indexOf('('))} with something ` +
                `other than one operand and DISTINCT or ALL`
          ]),
      ['MAX(o.amount HAVING MAX o.id)',
       'it calls MAX with something other than one operand and DISTINCT or ALL'],
      ['SUM(', 'the SQL parser cannot read it as one expression'],
      ['  ', 'the SQL parser cannot read it as one expression'],
      ['SUM(o.amount);', 'the SQL parser cannot read it as one expression'],
    ];
    for (const [text, why] of expected) {
      expect(problem(text)).toEqual({text, problem: why});
    }
  });
});

describe('projectlessFunction', () => {
  test('gives the first user-defined function called by its dataset and name alone', () => {
    for (const [text, udf] of [
           ['ds.f(amount)', 'ds.f'],
           ['`ds.f`(amount)', 'ds.f'],
           ['`ds`.f(amount)', 'ds.f'],
           ['ROUND(ds.f(a) * 2, 1)', 'ds.f'],
           ['IF(a > 0, `p.ds.f`(a), ds.g(a))', 'ds.g'],
           ['`p.ds.f`(ds.g(a))', 'ds.g'],
           ['SUM(ds.f(o.a)) / COUNT(o.id)', 'ds.f'],
         ]) {
      expect({text, udf: projectlessFunction(text, 'BIGQUERY')})
          .toEqual({text, udf});
    }
  });

  test('passes a function named with its project, one in a BigQuery namespace, and one with SAFE.', () => {
    for (const text of [
           '`p.ds.f`(amount)', '`p`.ds.f(amount)', 'p.ds.f(amount)',
           '`p.ds`.f(amount)', '`example.com:p.ds.f`(amount)',
           'NET.HOST(url)', 'net.host(url)', 'ML.BUCKETIZE(a, [1, 2])',
           'AEAD.DECRYPT_STRING(k, c, d)', 'AI.SOME_NEW_FUNCTION(a)',
           // Passes, though BigQuery reads `ml` and `net` here as datasets.
           'ml.score(a)', 'net.score(a)', 'SAFE.LOG10(a)', '`SAFE`.LOG10(a)',
           'safe.safe_divide(a, b)', 'ROUND(a * 2, 1)', 's.field.sub',
           // BigQuery refuses to create a graph that calls one of these, which
           // push then reports: it allows `SAFE.` on no user-defined function,
           // and has no dataset SAFE.
           'safe.ds.f(amount)', 'safe.`ds.f`(amount)', '`safe`.ds.f(amount)',
           'SAFE.`p.ds.f`(amount)', '`SAFE.LOG10`(a)', '`safe.f`(a)',
           // A chained call on a struct field.
           '(orders.addr).city.UPPER()',
           'SUM(o.a)', 'ds.f(', '  ',
         ]) {
      expect({text, udf: projectlessFunction(text, 'BIGQUERY')})
          .toEqual({text, udf: undefined});
    }
  });
});
