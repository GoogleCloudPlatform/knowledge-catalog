// Tests that push refuses a Spanner graph that Spanner would refuse before it
// writes anything: from the model alone for every Spanner deployment, and from
// reads of the database for each Spanner deployment it deploys
// (src/libts/semantic/validate.ts, src/tool/commands.ts).

import {expect} from 'bun:test';

import {ansi, at, CUSTOMER, err, has, scenarios, SPANNER, SPANNER_CUSTOMER, spannerGraph, when} from './harness';

const BAD_NAME = has("deployment 'sp' targets Spanner graph 'my-graph', but");

// Entities employee and purchase on tables employees and Order, each with a
// property `code`, and a relationship that references employee's unique key.
const GRAPH = {
  deployments: [{name: 'sp', target: spannerGraph('g')}],
  entities: [{
    name: 'employee', source: `${SPANNER}/tables/employees`,
    primary_key: ['id'], unique_keys: [['code']],
    fields: [{name: 'id', expression: ansi('id')}, {name: 'code', expression: ansi('dept')}],
  }, {
    name: 'purchase', source: `${SPANNER}/tables/Order`, primary_key: ['order'],
    fields: [{name: 'order', expression: ansi('order')}, {name: 'code', expression: ansi('by')}],
  }],
  relationships: [{
    name: 'placed_by', from: 'purchase', to: 'employee',
    from_columns: ['code'], to_columns: ['code'],
  }],
};
// The queries of the graph check, by what they read.
const isPlan = (sql: string, opts: any, table: string) =>
    opts?.plan && sql.includes(`FROM ${table} AS`);
const isNames = (sql: string) => sql.startsWith('SELECT kind, name');
const isKeys = (sql: string) => sql.includes('INDEX_COLUMNS');
// A plan whose columns have the types `codes` gives, in order.
const planned = (...codes: string[]) => ({
  status: 200,
  result: {metadata: {rowType: {fields: codes.map(code => ({type: {code}}))}}},
});
// The primary key of each table, and with `unique`, a unique index on
// employees.id.
const keyRows = (unique = false) => ({
  status: 200,
  result: {rows: [
    ['', 'employees', 'PRIMARY_KEY', 'emp_id'],
    ['', 'Order', 'PRIMARY_KEY', 'order'],
    ...unique ? [['', 'employees', 'by_id', 'ID']] : [],
  ]},
});
const UNBACKED = err(
    `${at('sp')}: the node table of entity 'employee' is keyed by (id), but ` +
    'neither the primary key of table employees nor a unique index on it is ' +
    'made of those columns, so Spanner cannot prove the key unique. Key it ' +
    "by columns that hold the table's primary key, or create a unique index " +
    'on (id).');
// The plan of employee's node table when its property `code` is
// SUBSTR(id, 1, 3), and Spanner's answer to it, as a live plan gave it for
// the same call in another query.
const SUBSTR_PLAN =
    'SELECT id, SUBSTR(id, 1, 3) AS code FROM employees AS kcmd_table';
const NO_SIGNATURE = 'No matching signature for function SUBSTR\n' +
    '  Argument types: INT64, INT64, INT64\n' +
    '  Signature: SUBSTR(STRING, INT64, [INT64])\n' +
    '    Argument 1: Unable to coerce type INT64 to expected type STRING\n' +
    '  Signature: SUBSTR(BYTES, INT64, [INT64])\n' +
    '    Argument 1: Unable to coerce type INT64 to expected type BYTES ' +
    '[at 1:12]';

scenarios('a Spanner graph', [
  {
    name: 'that Spanner would refuse for its name is refused before the catalog preflight, also under --no-deployment, and kcmd profiles reports it',
    entities: [{...CUSTOMER, source: SPANNER_CUSTOMER}],
    deployments: [{name: 'sp', target: spannerGraph('my-graph')}],
    events: [],
    errors: [BAD_NAME],
    report: {code: 1, rejects: {'no profiles': [BAD_NAME]}},
    then: [{flags: {deployment: false}, code: 1, nothingWritten: true,
             errors: [BAD_NAME]}],
  },
  {
    name: 'is refused before the catalog write when Spanner refuses the plan of what a node table reads, gives a property two types, or gives a join column a type other than that of the column it references, after planning each node and edge table and the columns an edge references, and prints the warnings of the generated graph',
    ...GRAPH,
    actions: [{name: 'refund', executor: {mcp: {server: 's', tool: 't'}}}],
    warnings: [has('1 action(s) reach Knowledge Catalog only')],
    services: {
      executeQuery: when(
          (_s: string, sql: string, opts: any) =>
              isPlan(sql, opts, 'employees') && sql.includes('code'),
          {
            status: 400,
            message: 'Unrecognized name: dept; Did you mean dept_no?',
          }),
    },
    errors: [err(
        `${at('sp')}: Spanner cannot read the node table of entity ` +
        "'employee' from table employees: Unrecognized name: dept; Did you " +
        'mean dept_no? kcmd asked Spanner to plan: SELECT id, dept AS code ' +
        'FROM employees AS kcmd_table')],
    check: r => expect(r.fake.executeQuery.mock.calls
                           .filter(c => c[2]?.plan).map(c => c[1]))
                    .toEqual([
                      'SELECT id, dept AS code FROM employees AS kcmd_table',
                      'SELECT `order`, `by` AS code FROM `Order` AS kcmd_table',
                      'SELECT `order`, `by` FROM `Order` AS kcmd_table',
                      'SELECT dept FROM employees AS kcmd_table',
                    ]),
    then: [{
      // An answer of several lines loses only the statement and caret lines
      // at its end, and the query follows it after a blank line.
      entities: [{
        ...GRAPH.entities[0],
        unique_keys: undefined,
        fields: [{name: 'id', expression: ansi('id')},
                 {name: 'code', expression: ansi('SUBSTR(id, 1, 3)')}],
      }, GRAPH.entities[1]],
      relationships: [],
      code: 1, nothingWritten: true,
      services: {
        executeQuery: when(
            (_s: string, sql: string) => sql === SUBSTR_PLAN,
            {
              status: 400,
              message: `${NO_SIGNATURE}\n${SUBSTR_PLAN}\n${' '.repeat(11)}^`,
            }),
      },
      errors: [err(
          `${at('sp')}: Spanner cannot read the node table of entity ` +
          `'employee' from table employees: ${NO_SIGNATURE}.\n\n` +
          `kcmd asked Spanner to plan: ${SUBSTR_PLAN}`)],
    }, {
      code: 1, nothingWritten: true,
      services: {
        executeQuery: (_s: string, sql: string, opts: any) =>
            isPlan(sql, opts, 'employees') ? planned('INT64', 'STRING') :
            isPlan(sql, opts, '`Order`') ? planned('INT64', 'INT64') :
            undefined,
      },
      errors: [err(
          `${at('sp')}: property 'code' has type STRING in the node table of ` +
          "entity 'employee' and type INT64 in the node table of entity " +
          "'purchase', but a Spanner graph gives a property one type. Cast " +
          'the expressions to one type, or rename the fields.')],
    }, {
      // Join column `by` is an INT64, and dept, which it references, a STRING.
      code: 1, nothingWritten: true,
      services: {
        executeQuery: (_s: string, sql: string, opts: any) =>
            sql === 'SELECT dept FROM employees AS kcmd_table' ?
            planned('STRING') :
            isPlan(sql, opts, '`Order`') ? planned('INT64', 'INT64') :
                                          undefined,
      },
      errors: [err(
          `${at('sp')}: relationship 'placed_by' joins column \`by\` of ` +
          'table `Order`, of type INT64, to column dept of entity ' +
          "'employee', of type STRING; Spanner needs each join column to " +
          'have the type of the column it references. Join on columns of ' +
          'one type.')],
    }],
  },
  {
    name: 'is refused before the catalog write when its name is taken by another object of the database or a key has no unique index, and deploys once a unique index backs the key',
    ...GRAPH,
    services: {
      executeQuery: (_s: string, sql: string) =>
          isNames(sql) ? {status: 200, result: {rows: [['index', 'G']]}} :
          isKeys(sql) ? keyRows() : undefined,
    },
    errors: [
      err(`${at('sp')}: Spanner database test-project/i/db already has an ` +
          "index named 'G', and a graph cannot share its name with another " +
          'object of its database, compared ignoring case; rename the graph ' +
          'in the target.'),
      UNBACKED,
    ],
    called: {createSession: 1, deleteSession: 1},
    then: [{
      services: {
        executeQuery: (_s: string, sql: string) =>
            isKeys(sql) ? keyRows(true) : undefined,
      },
      code: 0,
      events: ['preflight', 'apply', 'deploy sp'],
    }, {
      services: {
        executeQuery: (_s: string, sql: string) => isNames(sql) ?
            {status: 403, message: 'Permission denied.'} : undefined,
      },
      code: 1, nothingWritten: true,
      errors: [err(
          `${at('sp')}: could not read the schema of Spanner database ` +
          'test-project/i/db to check the graph before anything is written: ' +
          'Permission denied.')],
    }, {
      services: {createSession: {status: 403, message: 'Permission denied.'}},
      code: 1, nothingWritten: true,
      errors: [err(
          `${at('sp')}: could not open a session on Spanner database ` +
          'test-project/i/db to check the graph before anything is written: ' +
          'Permission denied.')],
    }],
  },
  {
    name: 'is refused before the catalog write and under --validate-only when an existing property graph differs only in letter case, and deploys on exact-case match',
    ...GRAPH,
    deployments: [{name: 'sp', target: spannerGraph('GCASE')}],
    services: {
      executeQuery: (_s: string, sql: string, opts: any) => {
        if (isKeys(sql)) return keyRows(true);
        if (!isNames(sql)) return undefined;
        // Verify the SQL queries INFORMATION_SCHEMA.PROPERTY_GRAPHS excluding
        // exact-case matches, then simulate an existing graph named 'gcase'.
        expect(sql).toContain('INFORMATION_SCHEMA.PROPERTY_GRAPHS');
        expect(sql).toContain("PROPERTY_GRAPH_SCHEMA = '' AND PROPERTY_GRAPH_NAME != @graph");
        const graph = String(opts?.params?.graph ?? '');
        const existing = 'gcase';
        const clash = existing !== graph &&
            existing.toLowerCase() === graph.toLowerCase();
        return {
          status: 200,
          result: {rows: clash ? [['property graph', existing]] : []},
        };
      },
    },
    errors: [err(
        `${at('sp')}: Spanner database test-project/i/db already has a ` +
        "property graph named 'gcase'. Spanner cannot replace a property " +
        "graph under a different letter case; use 'gcase' to replace it, or " +
        'rename the graph in the target.')],
    then: [{
      flags: {validateOnly: true},
      code: 1, nothingWritten: true,
      errors: [err(
          `${at('sp')}: Spanner database test-project/i/db already has a ` +
          "property graph named 'gcase'. Spanner cannot replace a property " +
          "graph under a different letter case; use 'gcase' to replace it, " +
          'or rename the graph in the target.')],
    }, {
      deployments: [{name: 'sp', target: spannerGraph('gcase')}],
      code: 0,
      events: ['preflight', 'apply', 'deploy sp'],
    }],
  },
  {
    name: 'checks exact table and schema case (including indexless tables and named schemas) without duplicating on FK edges',
    deployments: [{name: 'sp', target: spannerGraph('g')}],
    entities: [{
      name: 'employee', source: `${SPANNER}/tables/employees`, primary_key: ['id'],
      fields: [{name: 'id', expression: ansi('id')}],
    }, {
      name: 'purchase', source: `${SPANNER}/tables/sales.Orders`, primary_key: ['id'],
      fields: [{name: 'id', expression: ansi('id')}, {name: 'emp_id', expression: ansi('emp_id')}],
    }],
    relationships: [{
      name: 'placed_by', from: 'purchase', to: 'employee',
      from_columns: ['emp_id'], to_columns: ['id'],
    }],
    services: {
      executeQuery: (_s: string, sql: string) => {
        if (!isKeys(sql)) return undefined;
        expect(sql).toContain('INFORMATION_SCHEMA.TABLES');
        return {
          status: 200,
          result: {rows: [
            ['', 'Employees', '', ''],
            ['Sales', 'Orders', 'PRIMARY_KEY', 'id'],
          ]},
        };
      },
    },
    errors: [
      err(`${at('sp')}: the node table of entity 'employee' names table 'employees', ` +
          "but Spanner database test-project/i/db stores it as 'Employees'; Spanner DDL " +
          "matches table names with exact letter case, so write 'Employees' in the source."),
      err(`${at('sp')}: the node table of entity 'purchase' names table 'sales.Orders', ` +
          "but Spanner database test-project/i/db stores it as 'Sales.Orders'; Spanner DDL " +
          "matches table names with exact letter case, so write 'Sales.Orders' in the source."),
    ],
    then: [{
      entities: [{
        name: 'employee', source: `${SPANNER}/tables/Employees`, primary_key: ['id'],
        fields: [{name: 'id', expression: ansi('id')}],
      }, {
        name: 'purchase', source: `${SPANNER}/tables/Sales.Orders`, primary_key: ['id'],
        fields: [{name: 'id', expression: ansi('id')}, {name: 'emp_id', expression: ansi('emp_id')}],
      }],
      code: 0,
      events: ['preflight', 'apply', 'deploy sp'],
    }],
  },
  {
    name: 'rejects volatile built-ins and query parameters in property expressions while accepting stable calls, literals, and escaped keys',
    deployments: [{name: 'sp', target: spannerGraph('g')}],
    entities: [{
      name: 'employee', source: `${SPANNER}/tables/employees`, primary_key: ['id'],
      fields: [
        {name: 'id', expression: ansi('`emp\\x5fid`')},
        {name: 'rnd', expression: ansi('SAFE.RAND()')},
        {name: 'ai_note', expression: {nonportable_dialects: [{dialect: 'SPANNER', expression: "AI.GENERATE('x')"}]}},
        {name: 'tok', expression: ansi("SEARCH(TOKENIZE_FULLTEXT(name), 'a')")},
        {name: 'bound_param', expression: ansi('amount + @`ra\\x74e` + @RATE')},
        {name: 'ok_stable', expression: ansi("CONCAT('a@b.com', 'RAND()', CAST(CURRENT_TIMESTAMP() AS STRING))")},
      ],
    }],
    services: {
      executeQuery: (_s: string, sql: string, opts: any) =>
          isKeys(sql) ? {status: 200, result: {rows: [['', 'employees', 'PRIMARY_KEY', 'emp_id']]}} :
          opts?.plan ? {
            status: 200,
            result: {
              metadata: {
                rowType: {fields: [{type: {code: 'INT64'}}, {type: {code: 'FLOAT64'}}, {type: {code: 'STRING'}}, {type: {code: 'BOOL'}}, {type: {code: 'FLOAT64'}}, {type: {code: 'STRING'}}]},
                undeclaredParameters: {fields: [{name: 'rate'}, {name: 'server_only'}]},
              },
            },
          } : undefined,
    },
    errors: [
      err(`${at('sp')}: the node table of entity 'employee' property 'rnd' calls volatile ` +
          "function 'RAND', which Spanner property graph DDL does not allow; use a deterministic expression."),
      err(`${at('sp')}: the node table of entity 'employee' property 'ai_note' calls volatile ` +
          "function 'AI.GENERATE', which Spanner property graph DDL does not allow; use a deterministic expression."),
      err(`${at('sp')}: the node table of entity 'employee' property 'tok' calls volatile ` +
          "function 'TOKENIZE_FULLTEXT', which Spanner property graph DDL does not allow; use a deterministic expression."),
      err(`${at('sp')}: the node table of entity 'employee' property 'bound_param' references query ` +
          "parameter '@rate', which Spanner property graph DDL does not allow; replace it with a column or constant expression."),
      err(`${at('sp')}: the node table of entity 'employee' references query parameter '@server_only', ` +
          'which Spanner property graph DDL does not allow; replace it with a column or constant expression.'),
    ],
    then: [{
      entities: [{
        name: 'employee', source: `${SPANNER}/tables/employees`, primary_key: ['id'],
        fields: [
          {name: 'id', expression: ansi('`emp\\x5fid`')},
          {name: 'ok_stable', expression: ansi("CONCAT('a@b.com', 'RAND()', CAST(CURRENT_TIMESTAMP() AS STRING))")},
        ],
      }],
      services: {
        executeQuery: (_s: string, sql: string, opts: any) =>
            isKeys(sql) ? {status: 200, result: {rows: [['', 'employees', 'PRIMARY_KEY', 'emp_id']]}} :
            opts?.plan ? planned('INT64', 'STRING') : undefined,
      },
      code: 0,
      events: ['preflight', 'apply', 'deploy sp'],
    }],
  },
  {
    name: 'accepts valid STRUCT and ARRAY<STRUCT> derived properties via IS NULL fallback without recording BOOL, while still catching bad columns and join mismatches',
    deployments: [{name: 'sp', target: spannerGraph('g')}],
    entities: [{
      name: 'employee', source: `${SPANNER}/tables/employees`, primary_key: ['id'],
      fields: [
        {name: 'id', expression: ansi('id')},
        {name: 'summary', expression: ansi('STRUCT(qty AS units, status AS state)')},
        {name: 'items', expression: ansi('[STRUCT(qty AS units)]')},
        {name: 'empty_items', expression: ansi('ARRAY<STRUCT<x INT64>>[]')},
      ],
    }, {
      name: 'purchase', source: `${SPANNER}/tables/Order`, primary_key: ['order'],
      fields: [
        {name: 'order', expression: ansi('order')},
        {name: 'emp_id', expression: ansi('emp_id')},
        {name: 'summary', expression: ansi('note')},
      ],
    }],
    relationships: [{
      name: 'placed_by', from: 'purchase', to: 'employee',
      from_columns: ['emp_id'], to_columns: ['id'],
    }],
    services: {
      executeQuery: (_s: string, sql: string, opts: any) => {
        if (isKeys(sql)) return keyRows(true);
        if (!opts?.plan) return undefined;
        if (sql.includes('FROM employees AS')) {
          if (sql.includes('IS NULL')) return planned('BOOL');
          if (sql.includes('ARRAY<STRUCT')) {
            return {status: 400, message: 'Unsupported query shape: Spanner does not support array constructor syntax for an empty array where array elements are Structs.'};
          }
          if (sql.includes('STRUCT(')) {
            return {status: 400, message: 'Unsupported query shape: A struct value cannot be returned as a column value.'};
          }
          return planned('INT64');
        }
        if (sql.includes('FROM `Order` AS')) return planned('INT64', 'STRING', 'STRING');
        return undefined;
      },
    },
    // Join mismatch on emp_id (STRING vs INT64) still fires, while summary (STRUCT vs STRING) does not falsely record BOOL and fail.
    errors: [err(
        `${at('sp')}: relationship 'placed_by' joins column emp_id of table \`Order\`, ` +
        "of type STRING, to column id of entity 'employee', of type INT64; Spanner " +
        'needs each join column to have the type of the column it references. Join on columns of one type.')],
    check: r => {
      const plans = r.fake.executeQuery.mock.calls.filter(c => c[2]?.plan).map(c => c[1]);
      expect(plans).toContain(
          'SELECT (STRUCT(qty AS units, status AS state)) IS NULL FROM employees AS kcmd_table');
      expect(plans).toContain(
          'SELECT ([STRUCT(qty AS units)]) IS NULL FROM employees AS kcmd_table');
      expect(plans).toContain(
          'SELECT (ARRAY<STRUCT<x INT64>>[]) IS NULL FROM employees AS kcmd_table');
    },
    then: [{
      // Fixing the join type deploys cleanly even with STRUCT and ARRAY<STRUCT> alongside STRING summary.
      services: {
        executeQuery: (_s: string, sql: string, opts: any) => {
          if (isKeys(sql)) return keyRows(true);
          if (!opts?.plan) return undefined;
          if (sql.includes('FROM employees AS')) {
            if (sql.includes('IS NULL')) return planned('BOOL');
            if (sql.includes('ARRAY<STRUCT')) {
              return {status: 400, message: 'Unsupported query shape: Spanner does not support array constructor syntax for an empty array where array elements are Structs.'};
            }
            if (sql.includes('STRUCT(')) {
              const msg = sql.includes('[STRUCT(') ?
                  'Unsupported query shape: This query can return a null-valued array of struct, which is not supported by Spanner.' :
                  'Unsupported query shape: This query returns a STRUCT value constructed by a scalar subquery or struct construction syntax.';
              return {status: 400, message: msg};
            }
            return planned('INT64');
          }
          if (sql.includes('FROM `Order` AS')) return planned('INT64', 'INT64', 'STRING');
          return undefined;
        },
      },
      code: 0,
      events: ['preflight', 'apply', 'deploy sp'],
    }, {
      // Invalid expression inside STRUCT fails IS NULL planning.
      services: {
        executeQuery: (_s: string, sql: string, opts: any) => {
          if (isKeys(sql)) return keyRows(true);
          if (!opts?.plan) return undefined;
          if (sql.includes('FROM employees AS')) {
            if (sql.includes('IS NULL') && sql.includes('status')) {
              return {status: 400, message: 'Unrecognized name: status'};
            }
            if (sql.includes('IS NULL')) return planned('BOOL');
            if (sql.includes('STRUCT(')) {
              return {status: 400, message: 'Unsupported query shape: A struct value cannot be returned as a column value.'};
            }
            return planned('INT64');
          }
          if (sql.includes('FROM `Order` AS')) return planned('INT64', 'INT64', 'STRING');
          return undefined;
        },
      },
      code: 1, nothingWritten: true,
      errors: [err(
          `${at('sp')}: Spanner cannot read the node table of entity 'employee' from table ` +
          'employees: Unrecognized name: status. kcmd asked Spanner to plan: ' +
          'SELECT (STRUCT(qty AS units, status AS state)) IS NULL FROM employees AS kcmd_table')],
    }],
  },
  {
    name: 'checks table case, volatile functions, and query parameters on named-profile bindings and inherited fields',
    deployments: [{name: 'sp', target: spannerGraph('g'), profile: 'prod'}],
    entities: [{
      name: 'base', abstract: true,
      fields: [{name: 'id'}, {name: 'tag'}],
    }, {
      name: 'employee', extends: ['base'], primary_key: ['id'],
      fields: [],
    }],
    profiles: {
      prod: {
        entities: {
          employee: {
            source: `${SPANNER}/tables/employees`,
            fields: [
              {name: 'id', expression: ansi('id')},
              {name: 'tag', expression: ansi('GENERATE_UUID() || @suffix')},
            ],
          },
        },
      },
    },
    services: {
      executeQuery: (_s: string, sql: string, opts: any) =>
          isKeys(sql) ? {status: 200, result: {rows: [['', 'Employees', 'PRIMARY_KEY', 'id']]}} :
          opts?.plan ? planned('INT64', 'STRING') : undefined,
    },
    errors: [
      err(`${at('sp')}: the node table of entity 'employee' names table 'employees', ` +
          "but Spanner database test-project/i/db stores it as 'Employees'; Spanner DDL " +
          "matches table names with exact letter case, so write 'Employees' in the source."),
      err(`${at('sp')}: the node table of entity 'employee' property 'tag' calls volatile ` +
          "function 'GENERATE_UUID', which Spanner property graph DDL does not allow; use a deterministic expression."),
      err(`${at('sp')}: the node table of entity 'employee' property 'tag' references query ` +
          "parameter '@suffix', which Spanner property graph DDL does not allow; replace it with a column or constant expression."),
    ],
  },
], {code: 1, nothingWritten: true, events: ['preflight']});
