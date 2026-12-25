import {describe, expect, test} from 'bun:test';

import {updatedText} from '../../../src/libts/semantic/pull_update';

// Each case gives the local file, the text pull builds for it (`base`), the
// text pull builds from the catalog (`pulled`), and the file pull writes.
describe('updatedText', () => {
  const LOCAL = `# Hand-written.
entities:
  - name: orders   # the fact table
    ai_context: An order.
    fields: [{ name: id }, { name: total }]
  - name: customers
    primary_key: [key]
metrics:
  - { name: revenue, expression: SUM(orders.total) }
profile: default
`;
  // LOCAL in pull's normal form: sorted entities, the object `ai_context`, a
  // derived metric entity, and no `profile: default`.
  const BASE = `entities:
  - name: customers
    primary_key: [key]
  - name: orders
    ai_context: {instructions: An order.}
    fields: [{ name: id }, { name: total }]
metrics:
  - { name: revenue, entity: orders, expression: SUM(orders.total) }
`;
  const edit = (...pairs: string[]) => {
    let text = BASE;
    for (let i = 0; i < pairs.length; i += 2) {
      expect(text).toContain(pairs[i]);
      text = text.replace(pairs[i], pairs[i + 1]);
    }
    return text;
  };

  for (const [what, pulled, want] of [
    ['that changes nothing keeps the file byte for byte', BASE, LOCAL],
    [
      'changes only a changed value',
      edit('primary_key: [key]', 'primary_key: [id]'),
      LOCAL.replace('primary_key: [key]', 'primary_key: [id]'),
    ],
    [
      'replaces a value written in another form when it changes',
      edit('{instructions: An order.}', '{instructions: A sale.}'),
      LOCAL.replace(
          'ai_context: An order.',
          'ai_context:\n      instructions: A sale.'),
    ],
    [
      'adds an item after the one it follows in pull\'s order, and keeps ' +
          'the local order',
      edit(
          '  - name: orders\n',
          '  - name: items\n    primary_key: [sku]\n  - name: orders\n'),
      // A new item is written in block style.
      LOCAL.replace(
          'metrics:',
          '  - name: items\n    primary_key:\n      - sku\nmetrics:'),
    ],
    [
      'drops an item the catalog no longer has, with its comment',
      edit(
          '  - name: orders\n' +
              '    ai_context: {instructions: An order.}\n' +
              '    fields: [{ name: id }, { name: total }]\n',
          ''),
      LOCAL.replace(
          '  - name: orders   # the fact table\n' +
              '    ai_context: An order.\n' +
              '    fields: [{ name: id }, { name: total }]\n',
          ''),
    ],
    [
      'follows the catalog when a list whose order means something changes ' +
          'order',
      edit('[{ name: id }, { name: total }]', '[{ name: total }, { name: id }]'),
      LOCAL.replace(
          '[{ name: id }, { name: total }]', '[{ name: total }, { name: id }]'),
    ],
    [
      'leaves out a key pull adds when its value agrees',
      edit('SUM(orders.total)', 'SUM(orders.total * 2)'),
      LOCAL.replace('SUM(orders.total)', 'SUM(orders.total * 2)'),
    ],
    [
      'writes a key pull adds, after the key it follows there, when its ' +
          'value changes',
      edit('entity: orders', 'entity: customers'),
      LOCAL.replace(
          '{ name: revenue, expression: SUM(orders.total) }',
          '{ name: revenue, entity: customers, expression: SUM(orders.total) }'),
    ],
  ] as const) {
    test(what, () => {
      expect(updatedText(LOCAL, BASE, pulled)).toBe(want);
    });
  }

  test('keeps an alias whose value stays', () => {
    const local = `entities:
  - name: orders
    fields:
      - &id { name: id, datatype: Integer }
  - name: invoices
    description: Old
    fields:
      - *id
`;
    const base = `entities:
  - name: orders
    fields: [{ name: id, datatype: Integer }]
  - name: invoices
    description: Old
    fields: [{ name: id, datatype: Integer }]
`;
    expect(updatedText(local, base, base.replace('Old', 'New')))
        .toBe(local.replace('Old', 'New'));
  });

  test('keeps the tag of a nested block scalar that comes to need an ' +
           'indentation indicator',
       () => {
         expect(updatedText('x:\n  d: !!str |\n    old\n',
                            'x:\n  d: "old\\n"\n', 'x:\n  d: " new\\n"\n'))
             .toBe('x:\n  d: !!str |2\n     new\n');
       });

  test('writes a value whose anchor stood alone before a comment', () => {
    expect(updatedText('x:\n  &a  # later\ny: *a\n', 'x: null\ny: null\n',
                       'x: {k: 1}\ny: null\n'))
        .toBe('x:\n  k: 1  # later\ny: null\n');
  });

  test('writes a changed list in the space inside its brackets, without its ' +
           'item\'s anchor',
       () => {
         expect(updatedText('x: [ &k a ]\n', 'x: [a]\n', 'x: [b]\n'))
             .toBe('x: [ b ]\n');
       });

  test('writes out an alias when a moved item defines its anchor\'s name ' +
           'again above it',
       () => {
         const field = (name: string) => `{name: ${name}, ai_context: {note: ${name}}}`;
         expect(updatedText(
                    'fields:\n  - name: a\n    ai_context:\n      note: &n a\n' +
                        '  - name: b\n    ai_context:\n      note: &n b\nnote: *n\n',
                    `fields: [${field('a')}, ${field('b')}]\nnote: b\n`,
                    `fields: [${field('b')}, ${field('a')}]\nnote: b\n`))
             .toBe(
                 'fields:\n  - name: b\n    ai_context:\n      note: &n b\n' +
                 '  - name: a\n    ai_context:\n      note: &n a\nnote: b\n');
       });

  // A list item with no `name` is matched by the key that names an item of
  // its list, so a changed value keeps the item's comment.
  for (const [what, local, base, pulled, want] of [
    [
      'a dialect',
      'dialects:\n  - dialect: BIGQUERY   # BigQuery only\n' +
          '    expression: LOWER(email)\n',
      'dialects:\n  - {dialect: BIGQUERY, expression: LOWER(email)}\n',
      'dialects:\n  - {dialect: BIGQUERY, expression: UPPER(email)}\n',
      'dialects:\n  - dialect: BIGQUERY   # BigQuery only\n' +
          '    expression: UPPER(email)\n',
    ],
    [
      'an affected concept',
      'affects:\n  - concept: orders   # the order\n    operation: create\n',
      'affects:\n  - {concept: orders, operation: create}\n',
      'affects:\n  - {concept: orders, operation: modify}\n',
      'affects:\n  - concept: orders   # the order\n    operation: modify\n',
    ],
    [
      'a GOOGLE block pull writes last',
      'nonportable_extensions:\n  - vendor_name: GOOGLE   # bindings\n' +
          '    data:\n      a: 1\n  - vendor_name: DBT\n    data: {}\n',
      'nonportable_extensions:\n  - {vendor_name: DBT, data: {}}\n' +
          '  - {vendor_name: GOOGLE, data: {a: 1}}\n',
      'nonportable_extensions:\n  - {vendor_name: DBT, data: {}}\n' +
          '  - {vendor_name: GOOGLE, data: {a: 2}}\n',
      'nonportable_extensions:\n  - vendor_name: GOOGLE   # bindings\n' +
          '    data:\n      a: 2\n  - vendor_name: DBT\n    data: {}\n',
    ],
    [
      'a GOOGLE block written in mixed case',
      'nonportable_extensions:\n  - vendor_name: Google   # bindings\n' +
          '    data:\n      a: 1\n',
      'nonportable_extensions:\n  - {vendor_name: GOOGLE, data: {a: 1}}\n',
      'nonportable_extensions:\n  - {vendor_name: GOOGLE, data: {a: 2}}\n',
      'nonportable_extensions:\n  - vendor_name: Google   # bindings\n' +
          '    data:\n      a: 2\n',
    ],
  ] as const) {
    test(`keeps the comment of ${what} whose value changes`, () => {
      expect(updatedText(local, base, pulled)).toBe(want);
    });
  }

  // Two blocks of one vendor share `vendor_name`, so each matches by its
  // value. The comment of a block the catalog drops goes with it, and a block
  // the catalog changes is written again rather than take another's comment.
  const ACME = 'x:\n  - vendor_name: ACME   # first block\n' +
      '    data: \'{"a":1}\'\n  - vendor_name: ACME   # second block\n' +
      '    data: \'{"b":2}\'\n';
  const ACME_BASE = 'x:\n  - {vendor_name: ACME, data: \'{"a":1}\'}\n' +
      '  - {vendor_name: ACME, data: \'{"b":2}\'}\n';
  for (const [what, pulled, want] of [
    ['drops the first of two blocks of one vendor',
     'x:\n  - {vendor_name: ACME, data: \'{"b":2}\'}\n',
     'x:\n  - vendor_name: ACME   # second block\n    data: \'{"b":2}\'\n'],
    ['drops the first of two blocks of one vendor and changes the second',
     'x:\n  - {vendor_name: ACME, data: \'{"b":3}\'}\n',
     'x:\n  - vendor_name: ACME\n    data: \'{"b":3}\'\n'],
  ] as const) {
    test(what, () => {
      expect(updatedText(ACME, ACME_BASE, pulled)).toBe(want);
    });
  }

  test('changes a block and adds another of its vendor without moving its ' +
           'comment',
       () => {
         // Either new block could be the changed one, so neither takes the
         // local block's comment.
         expect(updatedText(
                    'x:\n  - vendor_name: ACME   # only block\n' +
                        '    data: \'{"a":1}\'\n',
                    'x:\n  - {vendor_name: ACME, data: \'{"a":1}\'}\n',
                    'x:\n  - {vendor_name: ACME, data: \'{"a":2}\'}\n' +
                        '  - {vendor_name: ACME, data: \'{"b":1}\'}\n'))
             .toBe(
                 'x:\n  - vendor_name: ACME\n    data: \'{"a":2}\'\n' +
                 '  - vendor_name: ACME\n    data: \'{"b":1}\'\n');
       });

  // When the items of a list do not match one to one across the three
  // values, no item can be matched with certainty, so the list is pulled's.
  for (const [what, local, base, pulled, want] of [
    ['the local list repeats an item', 'x: [a, a, b]  # kept\n', 'x: [a, b]\n',
     'x: [a, c]\n', 'x: [a, c]  # kept\n'],
    ['pull\'s form of the local list repeats an item', 'x: [a]  # kept\n',
     'x: [a, a]\n', 'x: [a, a, b]\n', 'x: [a, a, b]  # kept\n'],
    ['pulled repeats an item', 'x: [a]\n', 'x: [a]\n', 'x: [a, a]\n',
     'x: [a, a]\n'],
    ['pulled repeats an item and adds one', 'x: [a]\n', 'x: [a]\n',
     'x: [a, a, b]\n', 'x: [a, a, b]\n'],
    ['a local item is not in pull\'s form', 'x: [a, z]\n', 'x: [a, b]\n',
     'x: [a, c]\n', 'x: [a, c]\n'],
    ['an item of pull\'s form is not local', 'x: [a, b]\n', 'x: [a, b, c]\n',
     'x: [a, c]\n', 'x: [a, c]\n'],
  ] as const) {
    test(`replaces a list when ${what}`, () => {
      expect(updatedText(local, base, pulled)).toBe(want);
    });
  }

  // Rewriting a multiline flow action in block style moves an unchanged
  // `executor` mapping verbatim without passing its statement through
  // `scalarText`. `cutStatements` then intercepts the comment-cut plain
  // statement, and `escaped` writes DEL, C1 controls, and the line and
  // paragraph separators as JSON escapes.
  test('escapes DEL, a C1 control, and line and paragraph separators in a ' +
           'rewritten cut action statement',
       () => {
         const statement = "UPDATE t SET s = 'a\x7f\x85\u2028\u2029'";
         const escaped = "UPDATE t SET s = 'a\\u007f\\u0085\\u2028\\u2029'";
         const local = `actions:
  - {
      name: a,
      description: old,
      executor: {sql: {statements: [${statement} # c
        ]}}
    }
`;
         const base = `actions:
  - name: a
    description: old
    executor:
      sql:
        statements:
          - "${escaped}"
`;
         expect(updatedText(
                    local, base,
                    base.replace('description: old', 'description: new')))
             .toBe(`actions:
  - name: a
    description: new
    executor: {sql: {statements: ["${escaped}" # c
      ]}}
`);
       });
});

describe('updatedText on 0.3.0 models', () => {
  const apply = (s: string, edits: ReadonlyArray<readonly [string, string]>) =>
      edits.reduce((t, [a, b]) => t.replace(a, b), s);

  test('updates 0.3.0 Google-flavor entity metric, cardinality, display_name, and extended_metadata while keeping comments',
       () => {
         const local = `# Hand-written 0.3.0 model.
version: "0.3.0.dev0/google"
name: sales
entities:
  - name: orders   # fact table
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders
    primary_key: [id]
    fields:
      - name: id   # key field
        display_name: Order ID
        expression: {sql: id}
        extended_metadata:
          hidden: false   # visible in UI
          default_aggregation: none
      - {name: amount, expression: {sql: amount}}
    metrics:
      - name: revenue   # entity metric
        display_name: Total Revenue
        expression: {sql: SUM(amount)}
        extended_metadata:
          desired_direction: higher_is_better   # KPI direction
          group_labels: [Finance]
  - name: customers
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/customers
    primary_key: [id]
    fields: [{name: id, expression: {sql: id}}]
relationships:
  - name: orders_to_customers   # join edge
    from: orders
    to: customers
    from_columns: [id]
    to_columns: [id]
    cardinality: ManyToOne
`;
         const base = local.replace(/ *#[^\n]*/g, '').replace(/^\n/, '');
         const edits = [
           ['display_name: Order ID', 'display_name: Order Number'],
           ['hidden: false', 'hidden: true'],
           ['display_name: Total Revenue', 'display_name: Gross Sales'],
           ['SUM(amount)', 'SUM(source.amount)'],
           ['desired_direction: higher_is_better', 'desired_direction: neutral'],
           ['cardinality: ManyToOne', 'cardinality: OneToOne'],
         ] as const;

         expect(updatedText(local, base, base)).toBe(local);
         expect(updatedText(local, base, apply(base, edits)))
             .toBe(apply(local, edits));
       });

  test('updates a value inside a 0.3.0 vanilla GOOGLE block mapping data while keeping comments',
       () => {
         const head = `version: "0.3.0.dev0"
name: sales
datasets:
  - name: orders
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders
    primary_key: [id]
    fields: [{name: id, expression: {sql: id}}]
nonportable_extensions:
`;
         const local = head +
             `  - vendor_name: GOOGLE   # Google bindings
    data:
      deployments:
        - name: prod   # primary graph
          target: bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g1
          profile: prod
      profiles:
        - name: prod
          entities:
            - name: orders
              source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders_v1   # prod table
  - vendor_name: DBT   # third-party block
    data: {owner: analytics}
`;
         // Pull writes the GOOGLE block after third-party blocks.
         const base = head +
             `  - {vendor_name: DBT, data: {owner: analytics}}
  - vendor_name: GOOGLE
    data:
      deployments:
        - name: prod
          target: bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g1
          profile: prod
      profiles:
        - name: prod
          entities:
            - name: orders
              source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders_v1
`;
         const edits = [
           ['propertyGraphs/g1', 'propertyGraphs/g2'],
           ['tables/orders_v1', 'tables/orders_v2'],
         ] as const;

         expect(updatedText(local, base, base)).toBe(local);
         expect(updatedText(local, base, apply(base, edits)))
             .toBe(apply(local, edits));
       });
});
