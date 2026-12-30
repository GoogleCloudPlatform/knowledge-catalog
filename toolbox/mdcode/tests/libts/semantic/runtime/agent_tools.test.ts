// Behavior specification for deriving action tools and schema metadata from a
// model.

import {describe, expect, test} from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {Action, Constraint, Entity, SemanticModel} from '../../../../src/libts/semantic/ir';
import {loadModels} from '../../../../src/libts/semantic/loader';
import {resolveInheritance} from '../../../../src/libts/semantic/resolve_inheritance';
import {actionTools, modelTools, postgresLoneColumn, readableEntities} from '../../../../src/libts/semantic/runtime/agent_tools';
import {dialectFor} from '../../../../src/libts/semantic/runtime/dialect';
import {SemanticRuntime} from '../../../../src/libts/semantic/runtime/runtime';

const FIXTURES = path.join(__dirname, '..', 'fixtures', 'ossie03');

function rt(
    model: SemanticModel,
    over: Partial<SemanticRuntime> = {}): SemanticRuntime {
  return {
    model,
    document: 'test',
    store: {
      kind: 'spanner',
      name: 'projects/p/instances/i/databases/d',
      project: 'p',
      instance: 'i',
      database: 'd',
    },
    profile: 'default',
    entryGroup: 'eg',
    ...over,
  };
}

function loadFixtureModel(name: string): SemanticModel {
  return loadModels(fs.readFileSync(path.join(FIXTURES, name), 'utf8'))
      .models[0];
}

function withExecutor(
    model: SemanticModel, over: Partial<Action>): SemanticModel {
  const [action] = model.actions!;
  return {...model, actions: [{...action, ...over}]};
}

const RUNNABLE: Partial<Action> = {
  executor: {
    kind: 'sql',
    sql: {statements: ['UPDATE orders SET o_totalprice = 0 WHERE 1 = 0']},
  },
  guards: [],
};

describe('action tools', () => {
  const model = loadFixtureModel('actions_place_order.yaml');
  const tools = actionTools({runtime: rt(model)});

  test('one tool per action, named the way tool APIs expect', () => {
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe('place_order');
    expect(tools[0].actionName).toBe('PlaceOrder');
  });

  test(
      'every parameter asks for a scalar, whichever way it was written', () => {
        const byName =
            Object.fromEntries(tools[0].parameters.map(p => [p.name, p]));

        expect(byName['customer'].type).toBe('integer');
        expect(byName['customer'].description)
            .toBe('The customer\'s account number.');

        expect(byName['quantity'].type).toBe('integer');
        expect(byName['quantity'].description)
            .toBe('Number of units to order.');
      });

  test('an undescribed scalar parameter gets a type-based description', () => {
    const singleParam =
        withExecutor(model, {parameters: [{name: 'quantity', type: 'Integer'}]});
    const [tool] = actionTools({runtime: rt(singleParam)});
    expect(tool.parameters[0].type).toBe('integer');
    expect(tool.parameters[0].description)
        .toBe('The quantity, as a whole number.');
  });

  test('temporal parameter guidance distinguishes civil DateTime from DateTimeTz', () => {
    const temporal = withExecutor(model, {
      parameters: [
        {name: 'day', type: 'Date', description: 'Billing date.'},
        {name: 'tod', type: 'Time', description: 'Cutoff time.'},
        {name: 'civil', type: 'DateTime', description: 'Local appointment.'},
        {name: 'ts', type: 'DateTimeTz', description: 'Audit timestamp.'},
      ],
    });
    const [tool] = actionTools({runtime: rt(temporal)});
    const byName =
        Object.fromEntries(tool.parameters.map(p => [p.name, p.description]));
    expect(byName['day']).toBe('Billing date. As a date, YYYY-MM-DD.');
    expect(byName['tod']).toBe('Cutoff time. As a time, HH:MM:SS.');
    expect(byName['civil']).toBe(
        'Local appointment. As a date and time, YYYY-MM-DDTHH:MM:SS, with no timezone.');
    expect(byName['ts']).toBe('Audit timestamp. As a timestamp in RFC 3339 form.');

    const bareCivil = withExecutor(model, {
      parameters: [{name: 'bareCivil', type: 'DateTime'}],
    });
    const [bareTool] = actionTools({runtime: rt(bareCivil)});
    expect(bareTool.parameters[0].description).toBe(
        'The bareCivil, as a date and time, YYYY-MM-DDTHH:MM:SS, with no timezone.');
  });

  test('every action parameter is required by default', () => {
    expect(tools[0].parameters.every(p => p.required)).toBe(true);
    expect(tools[0].parameters.map(p => p.name))
        .toEqual(model.actions![0].parameters.map(p => p.name));
  });

  test('a model with no actions yields no write tools', () => {
    const readOnly: SemanticModel = {...model, actions: []};
    expect(actionTools({runtime: rt(readOnly)})).toEqual([]);
  });

  test('a tool offers no way to approve anything', () => {
    const names = tools[0].parameters.map(p => p.name.toLowerCase());
    expect(names.some(n => n.includes('approv'))).toBe(false);
    expect(Object.keys(tools[0])).not.toContain('approvals');
  });

  test(
      'authored parameter descriptions and optional/default flags reach the tool',
      () => {
        const custom = withExecutor(model, {
          parameters: [
            {
              name: 'source',
              type: 'Integer',
              concept: 'customer',
              field: 'id',
              description: 'The account money leaves.',
            },
            {
              name: 'currency',
              type: 'String',
              description: 'ISO currency code.',
              default: 'USD',
            },
            {
              name: 'memo',
              type: 'String',
              required: false,
            },
          ],
        });
        const [tool] = actionTools({runtime: rt(custom)});
        const byName =
            Object.fromEntries(tool.parameters.map(p => [p.name, p]));

        expect(byName['source'].description).toBe('The account money leaves.');
        expect(byName['source'].type).toBe('integer');
        expect(byName['source'].required).toBe(true);

        expect(byName['currency'].description).toBe('ISO currency code.');
        expect(byName['currency'].required).toBe(false);
        expect(byName['currency'].default).toBe('USD');

        expect(byName['memo'].required).toBe(false);
      });
});

describe('what counts as runnable under a profile', () => {
  const model = loadFixtureModel('actions_place_order.yaml');

  function guardedBy(constraint: Constraint, guard: string): SemanticModel {
    const base = withExecutor(model, {...RUNNABLE, guards: [guard]});
    return {...base, constraints: [constraint]};
  }

  test('an action runnable here is marked so, with no excuse attached', () => {
    const [tool] = actionTools({runtime: rt(withExecutor(model, RUNNABLE))});
    expect(tool.runnable).toBe(true);
    expect(tool.unavailable).toBeUndefined();
  });

  test('a remote executor (MCP, REST, gRPC) is runnable even without a store',
       () => {
         const [tool] =
             actionTools({runtime: rt(model, {store: undefined})});
         expect(tool.runnable).toBe(true);
         expect(tool.unavailable).toBeUndefined();
       });

  test('a sql executor with no store at all is not runnable', () => {
    const [tool] = actionTools(
        {runtime: rt(withExecutor(model, RUNNABLE), {store: undefined})});
    expect(tool.runnable).toBe(false);
    expect(tool.unavailable).toContain('no store');
  });

  // BigQuery executes DML like the other two backends, so binding one is not a
  // reason to withhold an action. A warehouse write costs what a warehouse
  // write costs, but that is the author's call to make, not a rule enforced
  // here -- and the push-time pre-flight plans these statements against
  // BigQuery too, which would be incoherent if they could never run.
  test('a sql executor bound to BigQuery is runnable', () => {
    const [tool] = actionTools({
      runtime: rt(withExecutor(model, RUNNABLE), {
        store: {
          kind: 'bigquery',
          name: 'projects/p/datasets/sales_ds',
          project: 'p',
          dataset: 'sales_ds',
        },
      }),
    });
    expect(tool.runnable).toBe(true);
    expect(tool.unavailable).toBeUndefined();
  });

  test('an action with no executor blames the binding, not the action', () => {
    const unbound = withExecutor(model, {executor: undefined, guards: []});
    const [tool] = actionTools({runtime: rt(unbound)});
    expect(tool.runnable).toBe(false);
    expect(tool.unavailable).toContain('no executor');
    expect(tool.unavailable).toContain('somewhere else');
  });

  test('a guard that only warns does not withhold the tool', () => {
    const advisory: Constraint = {
      name: 'AmountIsLarge',
      judgment: 'A quantity over 1000 should be called out.',
      onViolation: 'warn',
    };
    const [tool] =
        actionTools({runtime: rt(guardedBy(advisory, 'AmountIsLarge'))});
    expect(tool.runnable).toBe(true);
    expect(tool.unavailable).toBeUndefined();
  });

  test('a well-formed judged guard is runnable', () => {
    const judged: Constraint = {
      name: 'CreditIsJustified',
      judgment: 'The memo must name what went wrong.',
      onViolation: 'reject',
    };
    const [tool] =
        actionTools({runtime: rt(guardedBy(judged, 'CreditIsJustified'))});
    expect(tool.runnable).toBe(true);
    expect(tool.unavailable).toBeUndefined();
  });

  test('a guard naming nothing the model declares withholds the tool', () => {
    const other: Constraint = {
      name: 'SomethingElse',
      judgment: 'Something else must hold.',
      onViolation: 'reject',
    };
    const [tool] = actionTools({runtime: rt(guardedBy(other, 'NoSuchRule'))});
    expect(tool.runnable).toBe(false);
    expect(tool.unavailable).toContain('NoSuchRule');
  });

  test('a guard whose constraint states no rule text withholds the tool', () => {
    const bodyless: Constraint = {
      name: 'QuantityIsPositive',
      onViolation: 'reject',
    };
    const [tool] =
        actionTools({runtime: rt(guardedBy(bodyless, 'QuantityIsPositive'))});
    expect(tool.runnable).toBe(false);
    expect(tool.unavailable).toContain('states no rule to put to a judge');
  });
});

describe('the shape of an entity key withholds no tool', () => {
  const model = loadFixtureModel('actions_place_order.yaml');

  test('a key in two parts is offered like any other', () => {
    const composite = {
      ...model,
      entities: model.entities.map(
          e => e.name === 'customer' ?
              {...e, keys: ['c_custkey', 'c_nationkey']} :
              e),
    };
    const [tool] =
        actionTools({runtime: rt(withExecutor(composite, RUNNABLE))});
    expect(tool.runnable).toBe(true);
    expect(tool.unavailable).toBeUndefined();
  });

  test('a caller names each part of it as an ordinary parameter', () => {
    const twoPart = withExecutor(model, {
      ...RUNNABLE,
      parameters: [
        {
          name: 'custkey',
          type: 'Integer',
          concept: 'customer',
          field: 'c_custkey'
        },
        {
          name: 'nationkey',
          type: 'Integer',
          concept: 'customer',
          field: 'c_nationkey'
        },
      ],
    });
    const [tool] = actionTools({runtime: rt(twoPart)});
    expect(tool.parameters.map(p => [p.name, p.type])).toEqual([
      ['custkey', 'integer'],
      ['nationkey', 'integer'],
    ]);
  });
});

describe('parameter formatting', () => {
  const model = loadFixtureModel('actions_place_order.yaml');

  test(
      'authored parameter descriptions normalize terminators and keep temporal format guidance',
      () => {
        const base = withExecutor(model, {
          ...RUNNABLE,
          parameters: [
            {
              name: 'customer',
              type: 'Integer',
              concept: 'customer',
              field: 'id',
              description: 'The buyer'
            },
            {
              name: 'settledOn',
              type: 'Date',
              description: 'When the transfer settles.'
            },
          ],
        });
        const [tool] = actionTools({runtime: rt(base)});
        expect(tool.parameters[0].description).toBe('The buyer.');
        expect(tool.parameters[1].description)
            .toBe('When the transfer settles. As a date, YYYY-MM-DD.');
      });
});

describe('one name space for everything a model offers', () => {
  const model = loadFixtureModel('actions_place_order.yaml');

  test('two actions that snake-case alike are still told apart', () => {
    const twins = {
      ...model,
      actions: [
        {...model.actions![0], name: 'IssueCredit'},
        {...model.actions![0], name: 'issue-credit'},
      ],
    };
    const {actions} = modelTools({runtime: rt(twins)});
    expect(actions.map(t => t.name)).toEqual([
      'issue_credit', 'issue_credit_2'
    ]);
  });

  test('nothing is renamed when nothing collides', () => {
    const {actions} = modelTools({runtime: rt(model)});
    expect(actions.map(t => t.name)).toEqual(['place_order']);
  });
});

describe('the instruction an agent is given comes from the model', () => {
  const model = loadFixtureModel('actions_place_order.yaml');

  test('the model\'s own words come first, verbatim', () => {
    const stated = {
      ...model,
      aiContext: {instructions: 'You work a returns desk for this business.'},
    };
    const {instruction} = modelTools({runtime: rt(stated)});
    expect(instruction.startsWith('You work a returns desk for this business.'))
        .toBe(true);
  });

  test(
      'how to use the tools is supplied whether or not the model speaks',
      () => {
        const {instruction} = modelTools({runtime: rt(model)});
        expect(model.aiContext?.instructions).toBeUndefined();
        expect(instruction).toContain('Never invent an identifier');
        expect(instruction).toContain('must not happen');
      });

  test('the two parts are separated, not run together', () => {
    const stated = {
      ...model,
      aiContext: {instructions: 'You work a returns desk.'},
    };
    const {instruction} = modelTools({runtime: rt(stated)});
    expect(instruction).toContain('You work a returns desk.\n\nNever invent');
  });
});

describe('an entity whose fields await transpilation', () => {
  const model = loadFixtureModel('actions_place_order.yaml');

  function untranspiled(name: string): Entity[] {
    return model.entities.map(entity => {
      if (entity.name !== name) return entity;
      return {
        ...entity,
        fields: entity.fields.map(field => ({
                                    ...field,
                                    expression: undefined,
                                    dialects: [{
                                      dialect: 'SNOWFLAKE',
                                      expression: field.expression!,
                                    }],
                                    importedExpression: field.expression,
                                    importedDialect: 'SNOWFLAKE',
                                  })),
      };
    });
  }

  test('yields the same readable schema it would after transpilation', () => {
    const baseRuntime = rt(model);
    const dialect = dialectFor(baseRuntime.store);
    const before = readableEntities(baseRuntime, dialect)
                       .find(r => r.entity.name === 'customer')!;
    const after =
        readableEntities(
            rt({...model, entities: untranspiled('customer')}), dialect)
            .find(r => r.entity.name === 'customer')!;
    expect(after.fields).toEqual(before.fields);
  });
});

describe('a column binding with a comment', () => {
  const model: SemanticModel = {
    name: 'm',
    version: '0.3.0.dev0/google',
    relationships: [],
    metrics: [],
    entities: [{
      name: 'orders',
      dataSource:
          '//spanner.googleapis.com/projects/p/instances/i/databases/d/tables/orders',
      keys: ['id'],
      fields: [
        {
          name: 'id',
          expression: 'order_id -- the key',
          dialects: [{dialect: 'ANSI_SQL', expression: 'order_id -- the key'}],
        },
        {
          name: 'amount',
          expression: '/* in cents */ amount',
          dialects:
              [{dialect: 'ANSI_SQL', expression: '/* in cents */ amount'}],
        },
        {
          name: 'status',
          expression: 'status # open or closed',
          dialects:
              [{dialect: 'ANSI_SQL', expression: 'status # open or closed'}],
        },
      ],
    }],
  };
  const columns = (runtime: SemanticRuntime) =>
      readableEntities(runtime, dialectFor(runtime.store))
          .flatMap(r => r.fields.map(f => f.column));

  test('still names its column', () => {
    expect(columns(rt(model))).toEqual(['order_id', 'amount', 'status']);
  });

  test('is read in the store\'s SQL, on every entity that has it', () => {
    // GoogleSQL reads `#` as a comment and PostgreSQL reads it as an operator,
    // so on an AlloyDB store `status # open or closed` names no single column.
    // An imported text is read in its own dialect, so the PostgreSQL
    // `flags # 1` names no single column on any store.
    const {models} = loadModels(`version: "0.3.0.dev0/google"
name: m
entities:
  - name: person
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/person
    primary_key: [id]
    fields:
      - {name: id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: id}]}}
      - {name: status, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: "status # open or closed"}]}}
      - name: flags
        expression:
          nonportable_dialects: [{dialect: POSTGRES, expression: "flags # 1"}]
  - name: customer
    extends: [person]
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/customer
    primary_key: [id]
`);
    const byEntity = (runtime: SemanticRuntime) => Object.fromEntries(
        readableEntities(runtime, dialectFor(runtime.store))
            .map(r => [r.entity.name, r.fields.map(f => f.column)]));
    expect(byEntity(rt(resolveInheritance(models[0]).model)))
        .toEqual({person: ['id', 'status'], customer: ['id', 'status']});
    const alloyDb = rt(resolveInheritance(models[0]).model, {
      store: {
        kind: 'alloydb',
        name: 'projects/p/locations/l/clusters/c/databases/d',
        project: 'p',
        location: 'l',
        cluster: 'c',
        instance: 'i',
        database: 'd',
      },
    });
    expect(byEntity(alloyDb)).toEqual({person: ['id'], customer: ['id']});
  });

  test('is read as the graph generators read it, even when a vendor entry holds the same text', () => {
    // PostgreSQL reads `#` as an operator, and the bundled parser does not read
    // it as a comment in MySQL. The BIGQUERY and ANSI_SQL texts are read as
    // BigQuery reads them, where `#` starts a comment.
    const {models} = loadModels(`version: "0.3.0.dev0/google"
name: m
entities:
  - name: person
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/person
    primary_key: [id]
    fields:
      - {name: id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: id}]}}
      - name: amount
        expression:
          nonportable_dialects:
            - {dialect: POSTGRES, expression: "amount # in cents"}
            - {dialect: BIGQUERY, expression: "amount # in cents"}
      - name: status
        expression:
          nonportable_dialects:
            - {dialect: MYSQL, expression: "status # open or closed"}
            - {dialect: ANSI_SQL, expression: "status # open or closed"}
  - name: customer
    extends: [person]
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/customer
    primary_key: [id]
`);
    const runtime = rt(resolveInheritance(models[0]).model);
    const byEntity = Object.fromEntries(
        readableEntities(runtime, dialectFor(runtime.store))
            .map(r => [r.entity.name, r.fields.map(f => f.column)]));
    expect(byEntity).toEqual({
      person: ['id', 'amount', 'status'],
      customer: ['id', 'amount', 'status'],
    });
  });
});

test('a table whose own name holds a space is readable', () => {
  const {models} = loadModels(`version: "0.3.0.dev0/google"
name: m
entities:
  - name: item
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/order items
    primary_key: [id]
    fields: [{name: id, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: id}]}}]
`);
  const runtime = rt(models[0]);
  expect(readableEntities(runtime, dialectFor(runtime.store)).map(r => r.table))
      .toEqual(['`order items`']);
});

describe('a Spanner table in a named schema', () => {
  test('is named with its schema', () => {
    const runtime = rt({
      name: 'm',
      version: '0.3.0.dev0/google',
      relationships: [],
      metrics: [],
      entities: [{
        name: 'station',
        keys: ['id'],
        fields: [{
          name: 'id',
          expression: 'id',
          dialects: [{dialect: 'ANSI_SQL', expression: 'id'}],
        }],
        dataSource:
            '//spanner.googleapis.com/projects/p/instances/i/databases/d/tables/ops.stations',
      }],
    });
    expect(readableEntities(runtime, dialectFor(runtime.store)).map(r => r.table))
        .toEqual(['ops.stations']);
  });
});

describe('postgresLoneColumn', () => {
  test('parses unquoted, parenthesized, and double-quoted PostgreSQL columns while rejecting literals and niladic calls', () => {
    const cases: ReadonlyArray<readonly [string, string|undefined]> = [
      // Unquoted identifiers keep authored casing.
      ['customer_id', 'customer_id'],
      ['OrderId', 'OrderId'],
      ['price$1', 'price$1'],
      ['order', 'order'],
      ['current_datetime', 'current_datetime'],
      ['(customer_id)', 'customer_id'],
      ['((OrderId))', 'OrderId'],
      // Double-quoted identifiers unescape "" and allow reserved/value names.
      ['"customer_id"', 'customer_id'],
      ['"OrderId"', 'OrderId'],
      ['"order"', 'order'],
      ['"user-id"', 'user-id'],
      ['"a""b"', 'a"b'],
      ['""""', '"'],
      ['"a"""', 'a"'],
      ['"TRUE"', 'TRUE'],
      ['"current_user"', 'current_user'],
      ['"CURRENT_TIMESTAMP"', 'CURRENT_TIMESTAMP'],
      ['("order")', 'order'],
      ['("a)b")', 'a)b'],
      ['(("a""b)"))', 'a"b)'],
      // Rejected: value literals and SQL:2003/PostgreSQL niladic functions.
      ['TRUE', undefined],
      ['false', undefined],
      ['NULL', undefined],
      ['(TRUE)', undefined],
      ['CURRENT_DATE', undefined],
      ['(current_date)', undefined],
      ['CURRENT_TIME', undefined],
      ['CURRENT_TIMESTAMP', undefined],
      ['LOCALTIME', undefined],
      ['LOCALTIMESTAMP', undefined],
      ['CURRENT_USER', undefined],
      ['SESSION_USER', undefined],
      ['SYSTEM_USER', undefined],
      ['USER', undefined],
      ['CURRENT_CATALOG', undefined],
      ['CURRENT_ROLE', undefined],
      ['CURRENT_SCHEMA', undefined],
      ['(current_user)', undefined],
      // Rejected: parenthesized reserved keywords, malformed quotes, wrong quotes, expressions.
      ['(order)', undefined],
      ['(SELECT)', undefined],
      ['(ALL)', undefined],
      ['(LIMIT)', undefined],
      ['(DEFAULT)', undefined],
      ['(JOIN)', undefined],
      ['(LEFT)', undefined],
      ['', undefined],
      ['   ', undefined],
      ['()', undefined],
      ['""', undefined],
      ['("")', undefined],
      ['"""', undefined],
      ['"a""', undefined],
      ['"a" "b"', undefined],
      ['"a\nb"', undefined],
      ['"a\rb"', undefined],
      ['`order`', undefined],
      ['\'order\'', undefined],
      ['$1', undefined],
      ['a.b', undefined],
      ['"a"."b"', undefined],
      ['a + 1', undefined],
      ['(a) + (b)', undefined],
      ['CAST(id AS TEXT)', undefined],
    ];
    for (const [sql, want] of cases) {
      expect(postgresLoneColumn(sql), sql).toBe(want);
    }
  });
});

describe('quoted columns and SQL value literals in readableEntities', () => {
  test('GoogleSQL accepts backtick-quoted columns, avoids double-escaping backslashes, and omits literals and niladic calls', () => {
    const field = (name: string, expression: string) => ({
      name,
      expression,
      dialects: [{dialect: 'ANSI_SQL' as const, expression}],
    });
    const model: SemanticModel = {
      name: 'm',
      version: '0.3.0.dev0/google',
      relationships: [],
      metrics: [],
      entities: [{
        name: 'orders',
        dataSource:
            '//spanner.googleapis.com/projects/p/instances/i/databases/d/tables/orders',
        keys: ['id'],
        fields: [
          field('id', '`customer_id`'),
          field('ord', '`order`'),
          field('uid', '`user-id`'),
          field('parenOrd', '(`order`)'),
          field('curDateCol', '`current_date`'),
          field('btCol', '`a\\`b` -- note'),
          field('bsCol', '`a\\\\b`'),
          field('escCol', '`a\\tb`'),
          // Omitted: literals, niladic datetime calls, parenthesized reserved keyword.
          field('litTrue', 'TRUE'),
          field('litFalse', 'false'),
          field('litNull', 'NULL'),
          field('fnDate', 'CURRENT_DATE'),
          field('fnTime', 'CURRENT_TIME'),
          field('fnDateTime', 'CURRENT_DATETIME'),
          field('fnTs', 'CURRENT_TIMESTAMP'),
          field('parenNull', '(NULL)'),
          field('parenReserved', '(order)'),
        ],
      }],
    };
    const runtime = rt(model);
    const [entity] = readableEntities(runtime, dialectFor(runtime.store));
    expect(entity.fields.map(f => [f.name, f.column, f.quoted])).toEqual([
      ['id', 'customer_id', 'customer_id'],
      ['ord', 'order', '`order`'],
      ['uid', 'user-id', '`user-id`'],
      ['parenOrd', 'order', '`order`'],
      ['curDateCol', 'current_date', '`current_date`'],
      ['btCol', 'a`b', '`a\\`b`'],
      ['bsCol', 'a\\\\b', '`a\\\\b`'],
      ['escCol', 'a\\tb', '`a\\tb`'],
    ]);
  });

  test('PostgreSQL accepts double-quoted columns and unquoted identifiers while omitting literals and niladic calls', () => {
    const field = (name: string, expression: string) => ({
      name,
      expression,
      dialects: [{dialect: 'ALLOYDB' as const, expression}],
    });
    const model: SemanticModel = {
      name: 'm',
      version: '0.3.0.dev0/google',
      relationships: [],
      metrics: [],
      entities: [{
        name: 'orders',
        dataSource:
            '//alloydb.googleapis.com/projects/p/locations/l/clusters/c/databases/d/schemas/public/tables/orders',
        keys: ['id'],
        fields: [
          field('id', '"customer_id"'),
          field('orderId', '"OrderId"'),
          field('bareMixed', 'MixedCase'),
          field('ord', '"order"'),
          field('uid', '"user-id"'),
          field('escapedQuote', '"a""b" -- note'),
          field('quotedNiladic', '"current_user"'),
          field('parenQuoted', '("OrderId")'),
          // Omitted: literals, niladic functions, malformed/wrong quotes.
          field('litTrue', 'TRUE'),
          field('litFalse', 'FALSE'),
          field('litNull', 'NULL'),
          field('fnDate', 'CURRENT_DATE'),
          field('fnTime', 'CURRENT_TIME'),
          field('fnTs', 'CURRENT_TIMESTAMP'),
          field('fnLocalTime', 'LOCALTIME'),
          field('fnLocalTs', 'LOCALTIMESTAMP'),
          field('fnCurUser', 'CURRENT_USER'),
          field('fnSessUser', 'SESSION_USER'),
          field('fnSysUser', 'SYSTEM_USER'),
          field('fnUser', 'USER'),
          field('fnCatalog', 'CURRENT_CATALOG'),
          field('fnRole', 'CURRENT_ROLE'),
          field('fnSchema', 'CURRENT_SCHEMA'),
          field('parenReserved', '(order)'),
          field('emptyQuoted', '""'),
          field('backticked', '`order`'),
        ],
      }],
    };
    const runtime = rt(model, {
      store: {
        kind: 'alloydb',
        name: 'projects/p/locations/l/clusters/c/databases/d',
        project: 'p',
        location: 'l',
        cluster: 'c',
        instance: 'i',
        database: 'd',
      },
    });
    const [entity] = readableEntities(runtime, dialectFor(runtime.store));
    expect(entity.fields.map(f => [f.name, f.column, f.quoted])).toEqual([
      ['id', 'customer_id', '"customer_id"'],
      ['orderId', 'OrderId', '"OrderId"'],
      ['bareMixed', 'MixedCase', '"MixedCase"'],
      ['ord', 'order', '"order"'],
      ['uid', 'user-id', '"user-id"'],
      ['escapedQuote', 'a"b', '"a""b"'],
      ['quotedNiladic', 'current_user', '"current_user"'],
      ['parenQuoted', 'OrderId', '"OrderId"'],
    ]);
  });
});
