// Behavior specification for the inheritance-resolution pass
// (src/libts/semantic/resolve_inheritance.ts): expanding `extends` to the full
// transitive ancestor set and flattening supertype fields onto subclasses,
// without mutating the input.

import {describe, expect, test} from 'bun:test';

import {Entity, Field, SemanticModel} from '../../../src/libts/semantic/ir';
import {declaredFieldNames, resolveInheritance} from '../../../src/libts/semantic/resolve_inheritance';

// Minimal field/entity builders so a test reads as the hierarchy it describes.
function field(name: string): Field {
  return {name, expression: name};
}
function entity(
    name: string, fieldNames: string[], extendsList?: string[],
    extra: Partial<Entity> = {}): Entity {
  return {
    name,
    dataSource: `proj.ds.${name}`,
    keys: [`${name}_id`],
    fields: fieldNames.map(field),
    ...(extendsList ? {extends: extendsList} : {}),
    ...extra,
  };
}
function model(entities: Entity[], relationships: any[] = []): SemanticModel {
  return {name: 'm', entities, relationships, metrics: []};
}
// The field names on the named resolved entity, in order.
function fieldsOf(m: SemanticModel, name: string): string[] {
  return m.entities.find(e => e.name === name)!.fields.map(f => f.name);
}
function entityOf(m: SemanticModel, name: string): Entity {
  return m.entities.find(e => e.name === name)!;
}


describe('field flattening', () => {
  test(
      'a single parent flows its fields onto the child, own fields first',
      () => {
        const {model: r, warnings} = resolveInheritance(model([
          entity('Person', ['id', 'fullName', 'email']),
          entity('Customer', ['id', 'loyaltyTier'], ['Person']),
        ]));
        // Own fields lead (declared order), then the parent's not-yet-present
        // ones; `id` is shared, so the child's `id` wins and the parent's is
        // not appended.
        expect(fieldsOf(r, 'Customer')).toEqual([
          'id', 'loyaltyTier', 'fullName', 'email'
        ]);
        expect(warnings).toEqual([]);
      });

  test('a transitive chain flattens every ancestor, nearest-first', () => {
    const {model: r} = resolveInheritance(model([
      entity('Person', ['id', 'fullName']),
      entity('Employee', ['id', 'department'], ['Person']),
      entity('Manager', ['id', 'teamSize'], ['Employee']),
    ]));
    expect(fieldsOf(r, 'Manager')).toEqual([
      'id', 'teamSize', 'department', 'fullName'
    ]);
    expect(fieldsOf(r, 'Employee')).toEqual(['id', 'department', 'fullName']);
  });

  test('a nearer definition of a field name wins over a farther one', () => {
    const {model: r} = resolveInheritance(model([
      entity('A', ['id', 'note']),
      entity('B', ['id', 'note'], ['A']),  // B.note shadows A.note
    ]));
    const b = entityOf(r, 'B');
    // The kept `note` is B's own (its expression), not A's.
    const note = b.fields.find(f => f.name === 'note')!;
    expect(note.expression).toBe('note');
    expect(fieldsOf(r, 'B')).toEqual(['id', 'note']);
  });

  test('a diamond includes each ancestor and each field exactly once', () => {
    // D -> {B, C} -> A. A is reached via both B and C but must appear once.
    const {model: r} = resolveInheritance(model([
      entity('A', ['id', 'base']),
      entity('B', ['b'], ['A']),
      entity('C', ['c'], ['A']),
      entity('D', ['d'], ['B', 'C']),
    ]));
    expect(entityOf(r, 'D').extends).toEqual(['B', 'C', 'A']);
    // Nearest-first: own (d), then direct parents B (b) and C (c), then the
    // shared grandparent A (id, base) once.
    expect(fieldsOf(r, 'D')).toEqual(['d', 'b', 'c', 'id', 'base']);
  });
});


describe('extends expansion', () => {
  test(
      'extends becomes the full transitive ancestor set, nearest-first', () => {
        const {model: r} = resolveInheritance(model([
          entity('Person', ['id']),
          entity('Employee', ['id'], ['Person']),
          entity('Manager', ['id'], ['Employee']),
        ]));
        expect(entityOf(r, 'Manager').extends).toEqual(['Employee', 'Person']);
        expect(entityOf(r, 'Person').extends).toBeUndefined();
      });
});


describe('robustness', () => {
  test('a two-entity cycle is a hard error', () => {
    expect(() => resolveInheritance(model([
      entity('A', ['a'], ['B']),
      entity('B', ['b'], ['A']),
    ]))).toThrow(/must not form a cycle/);
  });

  test('an entity extending itself is a hard error', () => {
    expect(() => resolveInheritance(model([
      entity('A', ['a'], ['A']),
    ]))).toThrow(/must not form a cycle/);
  });

  test('a longer loop that does not pass through the start is caught', () => {
    // A -> B -> C -> B: resolving A alone would skip the B/C loop, but B is
    // resolved too, and B finds itself.
    expect(() => resolveInheritance(model([
      entity('A', ['a'], ['B']),
      entity('B', ['b'], ['C']),
      entity('C', ['c'], ['B']),
    ]))).toThrow(/must not form a cycle/);
  });

  test('an unknown parent is a hard error', () => {
    // A typo in `extends` must not silently drop inheritance: an emitter cannot
    // label with a signature it does not have, so an unknown supertype throws.
    expect(() => resolveInheritance(model([
      entity('Customer', ['id'], ['Ghost']),
    ]))).toThrow(/extends unknown entity 'Ghost'/);
  });
});


describe('what does NOT flow down', () => {
  test('keys are not inherited: each entity keeps its own KEY', () => {
    const {model: r} = resolveInheritance(model([
      entity('Person', ['id']),
      entity('Customer', ['id'], ['Person']),
    ]));
    expect(entityOf(r, 'Customer').keys).toEqual(['Customer_id']);
  });

  test('relationships are untouched (edges do not inherit)', () => {
    const rel = {
      name: 'livesIn',
      source: {entity: 'Person', columns: ['city_id']},
      destination: {entity: 'City', columns: ['id']},
    };
    const {model: r} = resolveInheritance(model(
        [
          entity('Person', ['id']),
          entity('City', ['id']),
          entity('Customer', ['id'], ['Person']),
        ],
        [rel]));
    expect(r.relationships).toEqual([rel]);
  });
});


describe('non-mutation and identity', () => {
  test('the input model is not mutated', () => {
    const input = model([
      entity('Person', ['id', 'fullName']),
      entity('Customer', ['id'], ['Person']),
    ]);
    const before = JSON.stringify(input);
    resolveInheritance(input);
    expect(JSON.stringify(input)).toBe(before);
  });

  test('a model with no extends resolves to an equivalent model', () => {
    const input = model([entity('Person', ['id', 'fullName'])]);
    const {model: r, warnings} = resolveInheritance(input);
    expect(warnings).toEqual([]);
    expect(r.entities[0].extends).toBeUndefined();
    expect(fieldsOf(r, 'Person')).toEqual(['id', 'fullName']);
  });
});


describe('inherited-expression localization', () => {
  // A field written on the supertype as `<Supertype>.col` references the
  // supertype's own table; inherited onto a subclass it must reference the
  // subclass's local column, so its own-name qualifier is stripped on the
  // flattened copy (the supertype's own field is left untouched). Without this,
  // the subclass and supertype would render the same property differently and
  // an emitter reusing one label across both tables would reject it.
  test('a self-qualified inherited expression becomes table-local', () => {
    const {model: r} = resolveInheritance(model([
      entity('Person', [], undefined, {
        fields: [{name: 'email', expression: 'Person.email'}],
      }),
      entity('Customer', ['id'], ['Person']),
    ]));
    const inherited =
        entityOf(r, 'Customer').fields.find(f => f.name === 'email')!;
    expect(inherited.expression).toBe('email');
    // The supertype's own copy is unchanged.
    const own = entityOf(r, 'Person').fields.find(f => f.name === 'email')!;
    expect(own.expression).toBe('Person.email');
  });

  test('a qualifier that is not the defining entity is left intact', () => {
    // `LOWER(email)` has no `<Person>.` qualifier, so nothing is stripped.
    const {model: r} = resolveInheritance(model([
      entity('Person', [], undefined, {
        fields: [{name: 'email', expression: 'LOWER(email)'}],
      }),
      entity('Customer', ['id'], ['Person']),
    ]));
    const inherited =
        entityOf(r, 'Customer').fields.find(f => f.name === 'email')!;
    expect(inherited.expression).toBe('LOWER(email)');
  });

  test('a comment comes out first, so a quote inside it keeps no qualifier', () => {
    // Read with its comment, the apostrophe in `party's` opens a string that
    // the quote before `unknown` closes, and `Person.` inside it stays. An
    // ANSI_SQL text is read as BigQuery reads it, where `#` starts a comment.
    const stringForm = (name: string, text: string): Field => ({
      name,
      expression: text,
      dialects: [{dialect: 'ANSI_SQL', expression: text}],
      stringForm: true,
    });
    const {model: r} = resolveInheritance(model([
      entity('Person', [], undefined, {
        fields: [
          stringForm('name', "-- the party's name\nCOALESCE(Person.name, 'unknown')"),
          stringForm('title', "# the party's title\nCOALESCE(Person.title, 'none')"),
        ],
      }),
      entity('Customer', ['id'], ['Person']),
    ]));
    const inherited = (name: string) =>
        entityOf(r, 'Customer').fields.find(f => f.name === name)!;
    expect(inherited('name')).toEqual(
        stringForm('name', "COALESCE(name, 'unknown')"));
    expect(inherited('title')).toEqual(
        stringForm('title', "COALESCE(title, 'none')"));
  });

  test('each text is read in its own dialect, even when a vendor entry holds the same text', () => {
    // PostgreSQL reads `#` as an operator, so there the apostrophe opens a
    // string and `Person.second` inside it keeps its qualifier. The target
    // text and the BIGQUERY entry are read as BigQuery, where `#` starts a
    // comment.
    const text = "Person.first # Person's first\n|| Person.second || ' '";
    const {model: r} = resolveInheritance(model([
      entity('Person', [], undefined, {
        fields: [{
          name: 'label',
          expression: text,
          importedExpression: text,
          importedDialect: 'POSTGRES',
          dialects: [
            {dialect: 'POSTGRES', expression: text},
            {dialect: 'BIGQUERY', expression: text},
          ],
        }],
      }),
      entity('Customer', ['id'], ['Person']),
    ]));
    const label = entityOf(r, 'Customer').fields.find(f => f.name === 'label')!;
    expect(label.expression).toBe("first || second || ' '");
    expect(label.dialects![1].expression).toBe("first || second || ' '");
    expect(label.dialects![0].expression).toBe(label.importedExpression!);
  });

  test('a quoted qualifier comes off as the text\'s dialect quotes it', () => {
    // PostgreSQL quotes a name in double quotes, and BigQuery in backticks,
    // where double quotes make a string, whose `Person.` stays.
    const text = 'LOWER("Person".email)';
    const {model: r} = resolveInheritance(model([
      entity('Person', [], undefined, {
        fields: [{
          name: 'email',
          importedExpression: text,
          importedDialect: 'POSTGRES',
          dialects: [
            {dialect: 'POSTGRES', expression: text},
            {dialect: 'BIGQUERY', expression: "CONCAT(`Person`.email, \"Person.\")"},
          ],
        }],
      }),
      entity('Customer', ['id'], ['Person']),
    ]));
    const email = entityOf(r, 'Customer').fields.find(f => f.name === 'email')!;
    expect(email.importedExpression).toBe('LOWER(email)');
    expect(email.dialects).toEqual([
      {dialect: 'POSTGRES', expression: 'LOWER(email)'},
      {dialect: 'BIGQUERY', expression: 'CONCAT(email, "Person.")'},
    ]);
  });
});


describe('inherited-expression requalifying', () => {
  // With `requalify`, an inherited expression names on its subtype the fields
  // it names on its supertype, so a sibling reference still reads as one.
  test('the supertype\'s qualifier becomes the subtype\'s', () => {
    const m = model([
      entity('Person', [], undefined, {
        fields: [
          {name: 'first', expression: 'first'},
          {name: 'full', expression: "Person.first || ' ' || Person.last"},
        ],
      }),
      entity('Customer', ['id'], ['Person']),
    ]);
    const full = (r: SemanticModel) =>
        entityOf(r, 'Customer').fields.find(f => f.name === 'full')!.expression;
    expect(full(resolveInheritance(m, undefined, {requalify: true}).model))
        .toBe("Customer.first || ' ' || Customer.last");
    // Without it, the qualifier comes off.
    expect(full(resolveInheritance(m).model)).toBe("first || ' ' || last");
    // The supertype's own copy is unchanged.
    expect(entityOf(resolveInheritance(m, undefined, {requalify: true}).model,
                    'Person')
               .fields.find(f => f.name === 'full')!.expression)
        .toBe("Person.first || ' ' || Person.last");
  });

  test('a quoted qualifier keeps its quotes, and each text is read in its own dialect', () => {
    const text = 'LOWER("Person".email)';
    const {model: r} = resolveInheritance(
        model([
          entity('Person', [], undefined, {
            fields: [{
              name: 'email',
              importedExpression: text,
              importedDialect: 'POSTGRES',
              dialects: [
                {dialect: 'POSTGRES', expression: text},
                {dialect: 'BIGQUERY',
                 expression: 'CONCAT(`Person`.email, "Person.")'},
              ],
            }],
          }),
          entity('Customer', ['id'], ['Person']),
        ]),
        undefined, {requalify: true});
    const email = entityOf(r, 'Customer').fields.find(f => f.name === 'email')!;
    expect(email.importedExpression).toBe('LOWER("Customer".email)');
    expect(email.dialects).toEqual([
      {dialect: 'POSTGRES', expression: 'LOWER("Customer".email)'},
      {dialect: 'BIGQUERY', expression: 'CONCAT(`Customer`.email, "Person.")'},
    ]);
  });

  test('a grandchild takes its own name, not its parent\'s', () => {
    const {model: r} = resolveInheritance(
        model([
          entity('Party', [], undefined, {
            fields: [{name: 'net', expression: 'Party.gross - 1'}],
          }),
          entity('Person', [], ['Party']),
          entity('Customer', ['id'], ['Person']),
        ]),
        undefined, {requalify: true});
    const net = (name: string) =>
        entityOf(r, name).fields.find(f => f.name === 'net')!.expression;
    expect(net('Person')).toBe('Person.gross - 1');
    expect(net('Customer')).toBe('Customer.gross - 1');
  });
});

describe('a field inherited from more than one ancestor', () => {
  test('two unrelated ancestors declaring one field is a hard error', () => {
    expect(() => resolveInheritance(model([
      entity('customer', ['id']),
      entity('account', ['id']),
      entity('vip', ['tier'], ['customer', 'account']),
    ]))).toThrow(
        "entity 'vip' inherits field 'id' from 'customer' and from 'account', " +
        "and neither extends the other, so nothing says which wins; declare " +
        "or rebind 'id' on only one of them");
  });

  test('a diamond where one branch rebinds resolves to that binding', () => {
    const {model: r} = resolveInheritance(model([
      entity('party', [], undefined,
             {fields: [{name: 'id', expression: 'id', type: 'String'}]}),
      entity('customer', [], ['party'],
             {fields: [{name: 'id', expression: 'cust_id'}]}),
      entity('account', ['balance'], ['party']),
      entity('vip', ['perks'], ['customer', 'account']),
    ]));
    const id = entityOf(r, 'vip').fields.find(f => f.name === 'id')!;
    expect(id.expression).toBe('cust_id');
    expect(id.type).toBe('String');
  });

  test('a diamond where both branches rebind is rejected, even if the entity rebinds too', () => {
    for (const vipFields of [['perks'], ['id']]) {
      expect(() => resolveInheritance(model([
        entity('party', [], undefined,
               {fields: [{name: 'id', expression: 'id', type: 'String'}]}),
        entity('customer', [], ['party'],
               {fields: [{name: 'id', expression: 'cust_id'}]}),
        entity('account', [], ['party'],
               {fields: [{name: 'id', expression: 'acct_id'}]}),
        entity('vip', vipFields, ['customer', 'account']),
      ]))).toThrow(/declare or rebind 'id' on only one of them/);
    }
  });

  test('a name-only redeclaration on a branch does not make a diamond ambiguous', () => {
    // account's line sets nothing, so customer's rebinding is the only one.
    // With both branches name-only, party's binding reaches vip unchanged.
    for (const customerId of [{name: 'id', expression: 'cust_id'}, {name: 'id'}]) {
      const {model: r} = resolveInheritance(model([
        entity('party', [], undefined,
               {fields: [{name: 'id', expression: 'id', type: 'String'}]}),
        entity('customer', [], ['party'], {fields: [customerId]}),
        entity('account', [], ['party'], {fields: [{name: 'id'}]}),
        entity('vip', ['perks'], ['customer', 'account']),
      ]));
      const id = entityOf(r, 'vip').fields.find(f => f.name === 'id')!;
      expect(id.expression).toBe(customerId.expression ?? 'id');
      expect(id.type).toBe('String');
    }
  });

  test('a diamond reaching one declaration by two paths is fine', () => {
    // party.id reaches vip through customer and through account, but it is
    // declared once, in party.
    const {model: r} = resolveInheritance(model([
      entity('party', ['id']),
      entity('customer', ['tier'], ['party']),
      entity('account', ['balance'], ['party']),
      entity('vip', ['perks'], ['customer', 'account']),
    ]));
    expect(fieldsOf(r, 'vip').filter(n => n === 'id')).toEqual(['id']);
  });

  test('a redeclaration further down one chain is not ambiguous', () => {
    // employee rebinds person.id; manager inherits both declarations, which
    // lie on one line of descent, so the nearer one simply overrides.
    const {model: r} = resolveInheritance(model([
      entity('person', ['id']),
      entity('employee', [], ['person'],
             {fields: [{name: 'id', expression: 'id_employee'}]}),
      entity('manager', ['team'], ['employee']),
    ]));
    expect(fieldsOf(r, 'manager')).toEqual(['team', 'id']);
    // The nearer redeclaration's binding is the one that reaches manager.
    expect(entityOf(r, 'manager').fields.find(f => f.name === 'id')!.expression)
        .toBe('id_employee');
  });

  test('the descendant\'s binding wins whatever order extends lists them in', () => {
    // E reaches Q directly and through P, and P rebinds Q's field. Breadth-first
    // order would put Q and P at the same distance; ancestry decides instead.
    for (const order of [['Q', 'P'], ['P', 'Q']]) {
      const {model: r} = resolveInheritance(model([
        entity('Q', [], undefined, {fields: [{name: 'x', expression: 'q_x', type: 'String'}]}),
        entity('P', [], ['Q'], {fields: [{name: 'x', expression: 'p_x'}]}),
        entity('E', ['e'], order),
      ]));
      const x = entityOf(r, 'E').fields.find(f => f.name === 'x')!;
      expect(x.expression).toBe('p_x');
      expect(x.type).toBe('String');
    }
  });
});


describe('a redeclaration that carries no SQL', () => {
  test('a lone stringForm or importedDialect keeps the parent\'s binding', () => {
    const extras: Array<Partial<Field>> = [
      {stringForm: true}, {importedDialect: 'SNOWFLAKE'},
    ];
    for (const extra of extras) {
      const {model: r} = resolveInheritance(model([
        entity('customer', [], undefined,
               {fields: [{name: 'name', expression: 'c_name', type: 'String'}]}),
        entity('vip', [], ['customer'], {fields: [{name: 'name', ...extra}]}),
      ]));
      const f = entityOf(r, 'vip').fields.find(x => x.name === 'name')!;
      expect(f.expression).toBe('c_name');
      expect(f.stringForm).toBeUndefined();
      expect(f.importedDialect).toBeUndefined();
      expect(f.dialects).toBeUndefined();
    }
  });
});


describe('a subtype rebinding an inherited field', () => {
  const parentName: Field = {
    name: 'name',
    expression: 'name',
    type: 'String',
    label: 'Name',
    dimension: {isTime: false},
    description: "Customer's display name",
    aiContext: {instructions: 'Prefer the verified name'},
    customExtensions: [{vendorName: 'ACME', data: '{"owner":"crm"}'}],
  };

  test('keeps its own binding and inherits every definition property', () => {
    const {model: r} = resolveInheritance(model([
      entity('customer', [], undefined, {fields: [parentName]}),
      entity(
          'vip_customer', [], ['customer'],
          {fields: [{name: 'name', expression: 'c_name'}]}),
    ]));
    const merged = entityOf(r, 'vip_customer').fields.find(f => f.name === 'name')!;
    expect(merged.expression).toBe('c_name');
    expect(merged.type).toBe('String');
    expect(merged.label).toBe('Name');
    expect(merged.dimension).toEqual({isTime: false});
    expect(merged.description).toBe("Customer's display name");
    expect(merged.aiContext).toEqual({instructions: 'Prefer the verified name'});
    expect(merged.customExtensions).toEqual(
        [{vendorName: 'ACME', data: '{"owner":"crm"}'}]);
  });

  test('a rebinding replaces the parent\'s whole binding, dialect list included', () => {
    const {model: r} = resolveInheritance(model([
      entity('customer', [], undefined, {
        fields: [{
          ...parentName,
          dialects: [{dialect: 'BIGQUERY', expression: 'name'}],
        }],
      }),
      entity('vip_customer', [], ['customer'],
             {fields: [{name: 'name', expression: 'c_name'}]}),
    ]));
    const merged = entityOf(r, 'vip_customer').fields.find(f => f.name === 'name')!;
    expect(merged.expression).toBe('c_name');
    expect(merged.dialects).toBeUndefined();
    expect(merged.type).toBe('String');
  });

  test('a dialect list alone rebinds the field over the parent\'s expression', () => {
    const {model: r} = resolveInheritance(model([
      entity('customer', [], undefined, {fields: [parentName]}),
      entity('vip_customer', [], ['customer'], {
        fields: [{
          name: 'name',
          dialects: [{dialect: 'BIGQUERY', expression: 'vip_name'}],
        }],
      }),
    ]));
    const merged = entityOf(r, 'vip_customer').fields.find(f => f.name === 'name')!;
    expect(merged.dialects).toEqual([{dialect: 'BIGQUERY', expression: 'vip_name'}]);
    expect(merged.expression).toBeUndefined();
    expect(merged.type).toBe('String');
  });

  test('a grandchild keeps the grandparent\'s definition through a rebinding parent', () => {
    const {model: r} = resolveInheritance(model([
      entity('customer', [], undefined, {fields: [parentName]}),
      entity(
          'vip_customer', [], ['customer'],
          {fields: [{name: 'name', expression: 'c_name'}]}),
      entity('gold_customer', ['perk'], ['vip_customer']),
    ]));
    const merged = entityOf(r, 'gold_customer').fields.find(f => f.name === 'name')!;
    expect(merged.expression).toBe('c_name');
    expect(merged.description).toBe("Customer's display name");
  });

  test('an inherited dialect list is localized like an expression', () => {
    const {model: r} = resolveInheritance(model([
      entity('Party', [], undefined, {
        fields: [{
          name: 'nm',
          dialects: [{dialect: 'BIGQUERY', expression: 'Party.nm'}],
        }],
      }),
      entity('Person', ['age'], ['Party']),
    ]));
    expect(entityOf(r, 'Person').fields.find(f => f.name === 'nm')!.dialects)
        .toEqual([{dialect: 'BIGQUERY', expression: 'nm'}]);
  });

  test('two fields on one entity whose names differ only in case are rejected', () => {
    expect(() => resolveInheritance(model([
      entity('customer', ['customer_id']),
      entity('vip_customer', ['Customer_ID'], ['customer']),
    ]))).toThrow(
        "entity 'vip_customer' declares field 'Customer_ID', which collides " +
        "ignoring case with field 'customer_id' inherited from 'customer'; " +
        'field names on an entity must be unique ignoring case');

    expect(() => resolveInheritance(model([
      entity('parent_a', ['Id']),
      entity('parent_b', ['id']),
      entity('child', ['tier'], ['parent_a', 'parent_b']),
    ]))).toThrow(
        "entity 'child' inherits field 'Id' from 'parent_a' and field 'id' " +
        "from 'parent_b' (case-insensitive collision); field names on an " +
        'entity must be unique ignoring case');
  });
});

describe('declaredFieldNames', () => {
  const party = entity('party', ['id', 'name'], undefined, {abstract: true});
  // [what the row shows, the model's entities, the entity read, its names in
  // order, its inherited names in order]
  test.each<[string, Entity[], string, string[], string[]]>([
    ['an entity with no extends has only its own names',
     [entity('a', ['x', 'y'])], 'a', ['x', 'y'], []],
    ["a chain lists the entity's names, then its parent's, then its grandparent's",
     [entity('a', ['x']), entity('b', ['y'], ['a']), entity('c', ['z'], ['b'])],
     'c', ['z', 'y', 'x'], ['y', 'x']],
    ["a diamond lists each ancestor's names once",
     [entity('a', ['x']), entity('b', ['y'], ['a']), entity('c', ['z'], ['a']),
      entity('d', ['w'], ['b', 'c'])],
     'd', ['w', 'y', 'z', 'x'], ['y', 'z', 'x']],
    ['a field the entity redeclares to rebind it is listed once, and is inherited',
     [party, entity('customer', ['id', 'email'], ['party'])],
     'customer', ['id', 'email', 'name'], ['id', 'name']],
    ['an abstract entity has its own names', [party], 'party', ['id', 'name'], []],
    ['an excluded field stays listed, and an exclusion that names no field adds nothing',
     [party, entity('customer', ['email'], ['party'], {excludedFields: ['name', 'bogus']})],
     'customer', ['email', 'id', 'name'], ['id', 'name']],
    ['an extends entry that names no entity adds nothing',
     [party, entity('customer', ['email'], ['ghost', 'party'])],
     'customer', ['email', 'id', 'name'], ['id', 'name']],
    ["in a cycle, each entity lists its own names, then the other's",
     [entity('a', ['x'], ['b']), entity('b', ['y'], ['a'])], 'b', ['y', 'x'], ['x']],
    ['an entity that extends itself inherits nothing',
     [entity('a', ['x'], ['a'])], 'a', ['x'], []],
    ['a field that two unrelated ancestors declare is listed once',
     [entity('b', ['x', 'z']), entity('c', ['z']), entity('d', ['w'], ['b', 'c'])],
     'd', ['w', 'x', 'z'], ['x', 'z']],
    ['names that differ only in letter case are both listed, its own first',
     [party, entity('customer', ['Id'], ['party'])],
     'customer', ['Id', 'id', 'name'], ['id', 'name']],
    ['a name a middle entity redeclares is listed in that entity\'s place',
     [entity('a', ['x', 'z']), entity('b', ['x', 'y'], ['a']), entity('c', ['w'], ['b'])],
     'c', ['w', 'x', 'y', 'z'], ['x', 'y', 'z']],
  ])('%s', (_, entities, name, names, inherited) => {
    const got = declaredFieldNames(model(entities)).get(name)!;
    expect([...got.names]).toEqual(names);
    expect([...got.inherited]).toEqual(inherited);
  });

  test('a model with no entities has no entries', () => {
    expect(declaredFieldNames(model([])).size).toBe(0);
  });
});
