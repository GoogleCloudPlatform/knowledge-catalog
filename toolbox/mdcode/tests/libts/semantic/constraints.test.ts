// Behavior specification for model-level CONSTRAINTS: the named invariants a
// model states over its ontology. Covers the whole pipeline -- loader parsing,
// the push-time validation gate, the OSI round trip, and the Knowledge Catalog
// publish/pull round trip. Dataplex has no built-in constraint type, so a
// constraint publishes as one entry under the custom `semantic-constraint`
// type, the way an action publishes under `semantic-action`.

import {describe, expect, test} from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {generatePropertyGraph} from '../../../src/libts/semantic/bigquery';
import {SemanticModel} from '../../../src/libts/semantic/ir';
import {modelsFromCatalogResources} from '../../../src/libts/semantic/kc_converter';
import {scopedEntrySlug} from '../../../src/libts/semantic/kc_ids';
import {generateCatalogResources} from '../../../src/libts/semantic/knowledge_catalog';
import {fromDocument, LoadedModel, loadModels} from '../../../src/libts/semantic/loader';
import {serializeModel} from '../../../src/libts/semantic/osi_converter';
import {generateSpannerPropertyGraph} from '../../../src/libts/semantic/spanner';
import {validatePushRequirements} from '../../../src/libts/semantic/validate';

const FIXTURES = path.join(__dirname, 'fixtures');
const OPTS = {
  project: 'dest',
  location: 'us',
  entryGroup: 'eg',
};

function loadFixtureModel(name: string): SemanticModel {
  const text = fs.readFileSync(path.join(FIXTURES, name), 'utf8');
  return loadModels(text).models[0];
}

// A one-entity document with a constraints array, for focused loader tests.
function withConstraints(constraints: any[], over: any = {}) {
  return fromDocument({
    version: '0.3.0.dev0/google',
    name: 'm',
    entities: [{
      name: 'customer',
      source: 'bigquery.googleapis.com/projects/p/datasets/d/tables/c',
      primary_key: ['id'],
      fields: [
        {
          name: 'id',
          expression:
              {nonportable_dialects: [{dialect: 'ANSI_SQL', expression: 'id'}]},
        },
        {
          name: 'balance',
          expression: {
            nonportable_dialects: [{dialect: 'ANSI_SQL', expression: 'balance'}],
          },
        },
      ],
    }],
    constraints,
    ...over,
  });
}

describe('loader parses constraints', () => {
  test('reads name, judgment, and description', () => {
    const {models, warnings} = withConstraints([{
      name: 'NonNegativeBalance',
      judgment: 'The customer.balance must not go below zero.',
      on_violation: 'reject',
      description: 'A balance cannot go negative.',
    }]);
    // Scoped to constraints: the fixture's field expression emits an unrelated
    // dialect note.
    expect(warnings.filter(w => w.includes('constraint'))).toEqual([]);
    expect(models[0].constraints).toEqual([{
      name: 'NonNegativeBalance',
      judgment: 'The customer.balance must not go below zero.',
      onViolation: 'reject',
      description: 'A balance cannot go negative.',
    }]);
  });

  test('a model without constraints leaves model.constraints unset', () => {
    const {models} = fromDocument({
      version: '0.3.0.dev0/google',
      name: 'm',
      entities: [{
        name: 'customer',
        source: 'bigquery.googleapis.com/projects/p/datasets/d/tables/c',
        primary_key: ['id'],
        fields: [{
          name: 'id',
          expression:
              {nonportable_dialects: [{dialect: 'ANSI_SQL', expression: 'id'}]},
        }],
      }],
    });
    expect(models[0].constraints).toBeUndefined();
  });

  test('description is optional', () => {
    const {models} = withConstraints([
      {name: 'C', judgment: 'The customer.balance must not go below zero.'}
    ]);
    expect(models[0].constraints).toEqual([
      {name: 'C', judgment: 'The customer.balance must not go below zero.'}
    ]);
  });

  test('a constraint with no body parses and is caught by validation', () => {
    // A body is required in fact and optional on the schema, so that the
    // failure names the constraint rather than the key. The push gate is where
    // it fails; see the validatePushRequirements suite below.
    const {models} = withConstraints([{name: 'C'}]);
    expect(models[0].constraints).toEqual([{name: 'C'}]);
  });

  test('reads a judgment, and it is the whole of the body', () => {
    const {models} = withConstraints([{
      name: 'MemoNamesAFailure',
      judgment: 'The credit memo must name a specific service failure.',
      on_violation: 'escalate',
    }]);
    expect(models[0].constraints).toEqual([{
      name: 'MemoNamesAFailure',
      judgment: 'The credit memo must name a specific service failure.',
      onViolation: 'escalate',
    }]);
  });

  test('a constraint stated as an expression is refused, and steered', () => {
    // The deterministic body was removed, and a judgment is the one body a
    // constraint has. An older model that still states an expression fails the
    // load rather than loading with its rule silently dropped, and the message
    // says where the rule goes instead.
    expect(() => withConstraints([
             {name: 'C', expression: 'customer.balance >= 0'},
           ]))
        .toThrow(/constraint 'C' states an expression/);
    expect(() => withConstraints([
             {name: 'C', expression: 'customer.balance >= 0'},
           ]))
        .toThrow(/Restate the rule under 'judgment'/);
  });

  test('an expression is refused even beside a judgment', () => {
    // Not a merge and not a fallback: two bodies would be two rules, and the
    // one nothing evaluates would read as enforced.
    expect(() => withConstraints([{
             name: 'C',
             judgment: 'The customer.balance must not go below zero.',
             on_violation: 'reject',
             expression: {
               nonportable_dialects: [
                 {dialect: 'BIGQUERY', expression: 'customer.balance >= 0'},
               ],
             },
           }]))
        .toThrow(/constraint 'C' states an expression/);
  });

  test('the judgment is kept verbatim, not reflowed', () => {
    const prose =
        'A discount over 30% must be justified by customer.balance history,\n' +
        'not by the size of the order alone.';
    const {models} =
        withConstraints([{name: 'C', judgment: prose, on_violation: 'warn'}]);
    expect(models[0].constraints![0].judgment).toBe(prose);
  });

  test('duplicate constraint names are rejected', () => {
    // A duplicate name is a hard load error in every other scope, and for the
    // same reason: an action naming a constraint would not say which it meant.
    expect(() => withConstraints([
             {name: 'C', judgment: 'The balance must not go below zero.'},
             {name: 'C', judgment: 'The balance must stay under 100.'},
           ]))
        .toThrow(/duplicate constraint name 'C'/);
  });

  test('ai_context rides the constraint onto the IR', () => {
    const {models} = withConstraints([{
      name: 'C',
      judgment: 'The customer.balance must not go below zero.',
      ai_context: {instructions: 'Explain the shortfall in currency terms.'},
    }]);
    expect(models[0].constraints![0].aiContext)
        .toEqual({instructions: 'Explain the shortfall in currency terms.'});
  });

  test('nonportable_extensions and custom_extensions on a constraint are rejected', () => {
    // Constraints have no extension block surface under 0.3.0.dev0/google.
    expect(() => withConstraints([{
             name: 'C',
             judgment: 'The customer.balance must not go below zero.',
             nonportable_extensions: [{vendor_name: 'ACME', data: {}}],
           }])).toThrow(/nonportable_extensions/);
    expect(() => withConstraints([{
             name: 'C',
             judgment: 'The customer.balance must not go below zero.',
             custom_extensions: [{vendor_name: 'ACME', data: {}}],
           }])).toThrow(/custom_extensions/);
  });
});

describe('validatePushRequirements gates constraints', () => {
  const target =
      'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';

  function loaded(constraints: any[]): LoadedModel {
    const model: SemanticModel = {
      version: '0.3.0.dev0/google',
      name: 'm',
      entities: [{
        name: 'customer',
        dataSource: 'p.d.c',
        keys: ['id'],
        fields: [
          {
            name: 'id',
            expression: 'id',
            dialects: [{dialect: 'ANSI_SQL', expression: 'id'}],
          },
          {
            name: 'balance',
            expression: 'balance',
            dialects: [{dialect: 'ANSI_SQL', expression: 'balance'}],
          },
        ],
      }],
      relationships: [],
      metrics: [],
      constraints,
      deployments: [{name: 'default', target}],
    };
    return {document: 'doc', model};
  }

  test('a well-formed constraint passes', () => {
    const errs = validatePushRequirements([loaded([{
      name: 'C',
      judgment: 'The customer.balance must not go below zero.',
      onViolation: 'reject',
    }])]);
    expect(errs).toEqual([]);
  });

  test('a leading qualifier that is not an entity is left to the judge', () => {
         // `OrderedAs` names a relationship rather than an entity. Guessing
         // here would falsely reject a valid constraint, so validation stays
         // out of it.
    const errs = validatePushRequirements([loaded([{
      name: 'C',
      judgment: 'Every OrderedAs.quantity must be at least one.',
      onViolation: 'reject',
    }])]);
    expect(errs).toEqual([]);
  });

  test('an entity that declares no fields is not scanned', () => {
    // Fields are optional, and a logical model bound to nothing but Knowledge
    // Catalog routinely declares none. Reading an empty set as "this entity
    // has no such field" would refuse every constraint such a model can write.
    const m = loaded([{
      name: 'C',
      judgment: 'The orders.total must not go below zero.',
      onViolation: 'reject',
    }]);
    m.model.entities = [
      {name: 'orders', dataSource: '', keys: [], fields: []},
    ];
    m.model.deployments = undefined;
    expect(validatePushRequirements([m])).toEqual([]);
  });

  test('an extends naming an undeclared entity does not throw', () => {
    // resolvableFieldNames resolves inheritance, and that throws on an
    // unknown parent. A validation gate reports; it does not stack-trace.
    const m = loaded([{
      name: 'C',
      judgment: 'The customer.balance must not go below zero.',
      onViolation: 'reject',
    }]);
    (m.model.entities[0] as any).extends = ['MissingParent'];
    expect(() => validatePushRequirements([m])).not.toThrow();
  });

  test('a bad extends does not throw through the affects check either', () => {
    // The action check resolves inheritance by a second path. Standing one
    // caller down and not the other leaves the stack trace exactly where a
    // model is most likely to reach it.
    const m = loaded([{
      name: 'C',
      judgment: 'The customer.balance must not go below zero.',
      onViolation: 'reject',
    }]);
    (m.model.entities[0] as any).extends = ['MissingParent'];
    m.model.actions = [{
      name: 'Touch',
      description: 'd',
      executor: {kind: 'mcp', mcp: {server: 's', tool: 't'}},
      parameters: [],
      affects: [{concept: 'customer', operation: 'modify'}],
    }] as any;
    expect(() => validatePushRequirements([m])).not.toThrow();
  });

  test('a dotted path is not read as a field of its first segment', () => {
    // `customer.orders.total` is a path. Reading `orders` as a field of
    // `customer` rejects it for a field the author never claimed existed.
    const errs = validatePushRequirements([loaded([{
      name: 'C',
      judgment: 'The customer.orders.total must stay positive.',
      onViolation: 'reject',
    }])]);
    expect(errs).toEqual([]);
  });

  test('a tail naming a relationship is not read as a field', () => {
    // `customer.OwnedBy` is a traversal. The model declares the name, so the
    // scan cannot call it a misspelling.
    const m = loaded([{
      name: 'C',
      judgment: 'Trace the balance through customer.OwnedBy before approving.',
      onViolation: 'warn',
    }]);
    m.model.entities.push({
      name: 'owner',
      dataSource: 'p.d.w',
      keys: ['id'],
      fields: [{
        name: 'id',
        expression: 'id',
        dialects: [{dialect: 'ANSI_SQL', expression: 'id'}],
      }],
    });
    m.model.relationships = [{
      name: 'OwnedBy',
      source: {entity: 'customer', columns: ['id']},
      destination: {entity: 'owner', columns: ['id']},
    }];
    expect(validatePushRequirements([m])).toEqual([]);
  });

  test('a tail naming a metric is not read as a field', () => {
    // Metrics are model-level, so the qualifier is the entity the metric hangs
    // off rather than an entity that declares it as a field.
    const m = loaded([{
      name: 'C',
      judgment: 'Weigh the credit against customer.total_owed.',
      onViolation: 'warn',
    }]);
    m.model.metrics = [{
      name: 'total_owed',
      entity: 'customer',
      expression: 'SUM(customer.balance)',
      dialects: [{dialect: 'ANSI_SQL', expression: 'SUM(customer.balance)'}],
    }];
    expect(validatePushRequirements([m])).toEqual([]);
  });

  test('a tail naming another entity is not read as a field', () => {
    const m = loaded([{
      name: 'C',
      judgment: 'The write must respect customer.account.',
      onViolation: 'warn',
    }]);
    m.model.entities.push({
      name: 'account',
      dataSource: 'p.d.a',
      keys: ['id'],
      fields: [{
        name: 'id',
        expression: 'id',
        dialects: [{dialect: 'ANSI_SQL', expression: 'id'}],
      }],
    });
    expect(validatePushRequirements([m])).toEqual([]);
  });

  test('a tail the model declares nowhere is still a misspelling', () => {
    // The carve-outs above must not swallow the case the scan exists for.
    const m = loaded([{
      name: 'C',
      judgment: 'The customer.blance must stay positive.',
      onViolation: 'warn',
    }]);
    m.model.entities.push({
      name: 'owner',
      dataSource: 'p.d.w',
      keys: ['id'],
      fields: [{
        name: 'id',
        expression: 'id',
        dialects: [{dialect: 'ANSI_SQL', expression: 'id'}],
      }],
    });
    m.model.relationships = [{
      name: 'OwnedBy',
      source: {entity: 'customer', columns: ['id']},
      destination: {entity: 'owner', columns: ['id']},
    }];
    m.model.metrics = [{
      name: 'total_owed',
      entity: 'customer',
      expression: 'SUM(customer.balance)',
      dialects: [{dialect: 'ANSI_SQL', expression: 'SUM(customer.balance)'}],
    }];
    const errs = validatePushRequirements([m]);
    expect(errs.some(e => e.includes('declares no field \'blance\'')))
        .toBe(true);
  });

  test('an extends naming an undeclared entity is reported', () => {
    // Standing the field scan down cannot mean saying nothing: nothing else on
    // a Knowledge-Catalog-only push resolves inheritance, so silence here
    // publishes the broken model.
    const m = loaded([{
      name: 'C',
      judgment: 'The customer.balance must not go below zero.',
      onViolation: 'reject',
    }]);
    (m.model.entities[0] as any).extends = ['MissingParent'];
    const errs = validatePushRequirements([m]);
    expect(errs.some(e => e.includes('MissingParent'))).toBe(true);
  });

  test('an empty judgment still reports a missing on_violation', () => {
    // The two are independent. Reporting only the empty body sends the author
    // back for a second failure over a key they were never told about.
    const errs =
        validatePushRequirements([loaded([{name: 'C', judgment: '   '}])]);
    expect(errs.some(e => e.includes('empty judgment'))).toBe(true);
    expect(errs.some(e => e.includes('on_violation'))).toBe(true);
  });

  // The field check reads a field list, and by the time this gate runs the
  // model's field lists are no longer what the author wrote. Both directions
  // of that gap rejected a valid constraint.

  // `extends` is flattened by the graph legs, which run AFTER this gate, so a
  // subtype's own `fields` omit `balance`, which it inherits from `account`.
  function withInheritance(judgment: string): LoadedModel {
    const model: SemanticModel = {
      version: '0.3.0.dev0/google',
      name: 'm',
      entities: [
        {
          name: 'account',
          abstract: true,
          dataSource: '',
          keys: [],
          fields: [{name: 'id'}, {name: 'balance'}],
        },
        {
          name: 'savings',
          dataSource: 'p.d.s',
          keys: ['id'],
          fields: [{
            name: 'id',
            expression: 'id',
            dialects: [{dialect: 'ANSI_SQL', expression: 'id'}],
          }],
          extends: ['account'],
        },
      ],
      relationships: [],
      metrics: [],
      constraints: [{name: 'C', judgment, onViolation: 'reject'}],
    };
    return {document: 'doc', model};
  }

  test('a constraint over an INHERITED field passes', () => {
    const errs = validatePushRequirements(
        [withInheritance('The savings.balance must not go below zero.')]);
    expect(errs).toEqual([]);
  });

  test('a typo is still caught on an entity that inherits', () => {
    const errs = validatePushRequirements(
        [withInheritance('The savings.blance must not go below zero.')]);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain(`declares no field 'blance'`);
  });

  test('the field check stands down once the profile has pruned fields', () => {
    // A profile push drops every field the profile leaves unbound before this
    // gate sees the model, so the author's field is gone rather than misspelt.
    // A constraint reaches no graph in any case, so failing the push here would
    // refuse a deploy for no reason.
    const errs = validatePushRequirements(
        [loaded([{
          name: 'C',
          judgment: 'The customer.unbound must not go below zero.',
          onViolation: 'reject',
        }])],
        {fieldsPruned: true});
    expect(errs).toEqual([]);
  });

  test('an empty judgment is rejected even on a pruned model', () => {
    // Standing down applies to the field check alone; the judgment itself is
    // still the constraint's whole content.
    const errs = validatePushRequirements(
        [loaded([{name: 'C', judgment: '   ', onViolation: 'reject'}])],
        {fieldsPruned: true});
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain('empty judgment');
  });

  // A constraint has one body, and it is required in fact while optional on
  // the schema, so that the failure names the constraint.

  test('declaring no body at all is a hard error', () => {
    const errs = validatePushRequirements([loaded([{name: 'C'}])]);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain('declares no judgment');
  });

  test('an empty judgment is a hard error', () => {
    const errs = validatePushRequirements(
        [loaded([{name: 'C', judgment: '  ', onViolation: 'warn'}])]);
    expect(errs.some(e => e.includes('empty judgment'))).toBe(true);
  });

  test('a well-formed judged constraint passes', () => {
    const errs = validatePushRequirements([loaded([{
      name: 'C',
      judgment: 'A credit must be justified by a stated service failure.',
      onViolation: 'escalate',
    }])]);
    expect(errs).toEqual([]);
  });

  test('a constraint must state on_violation', () => {
    // Silence means `reject`, which is too strong a thing for an author to
    // inherit by leaving the key out of a rule a model settles.
    const errs = validatePushRequirements(
        [loaded([{name: 'C', judgment: 'The memo must be specific.'}])]);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain('must state on_violation');
  });

  test('all three words are accepted on a judgment', () => {
    // `reject` included. A rule an organization means as unappealable is
    // representable, and publishes as `judged` beside the word so the pairing
    // can be found.
    for (const onViolation of ['reject', 'escalate', 'warn'] as const) {
      const errs = validatePushRequirements(
          [loaded([{name: 'C', judgment: 'Be specific.', onViolation}])]);
      expect(errs).toEqual([]);
    }
  });

  // A judgment gets its `Entity.field` tokens resolved by the same scan an
  // expression gets, so the two bodies are checked alike.

  test(
      'an unknown field on a KNOWN entity in a judgment is a hard error',
      () => {
        const errs = validatePushRequirements([loaded([{
          name: 'C',
          judgment: 'The write must be consistent with customer.blance.',
          onViolation: 'warn',
        }])]);
        expect(errs).toHaveLength(1);
        expect(errs[0]).toContain('customer.blance');
      });

  test(
      'a field reference anywhere in the prose is checked, not just the first',
      () => {
        const errs = validatePushRequirements([loaded([{
          name: 'C',
          judgment: 'Given customer.balance, the memo must also cite ' +
              'customer.blance and customer.nope.',
          onViolation: 'warn',
        }])]);
        expect(errs).toHaveLength(2);
        expect(errs.some(e => e.includes('customer.blance'))).toBe(true);
        expect(errs.some(e => e.includes('customer.nope'))).toBe(true);
      });

  test('the same bad reference twice is reported once', () => {
    const errs = validatePushRequirements([loaded([{
      name: 'C',
      judgment: 'Cite customer.blance, and check customer.blance again.',
      onViolation: 'warn',
    }])]);
    expect(errs).toHaveLength(1);
  });

  test('an unrecognized entity in a judgment is left alone', () => {
    // A judgment may name a concept from another system, and a wrong guess
    // here would refuse a valid rule. Only a known entity with an unknown
    // field is plainly a typo.
    const errs = validatePushRequirements([loaded([{
      name: 'C',
      judgment: 'The write must respect Salesforce.opportunity_stage.',
      onViolation: 'warn',
    }])]);
    expect(errs).toEqual([]);
  });

  test('ordinary prose is not mistaken for a field reference', () => {
    // A sentence boundary and a decimal both look like `x.y` to a careless
    // scan. Neither survives, because the leading segment has to name a
    // declared entity.
    const errs = validatePushRequirements([loaded([{
      name: 'C',
      judgment: 'Check the memo. Every credit over 30.5% needs a reason.',
      onViolation: 'warn',
    }])]);
    expect(errs).toEqual([]);
  });

  test('a lowercase entity name is checked like any other', () => {
    // The scan keys on the model declaring the entity rather than on the name
    // being capitalized: these models name entities `customer` and `orders`.
    const good = validatePushRequirements([loaded([{
      name: 'C',
      judgment: 'Weigh customer.balance against the stated reason.',
      onViolation: 'warn',
    }])]);
    expect(good).toEqual([]);
  });

  test('the field check in a judgment stands down on a pruned model', () => {
    const errs = validatePushRequirements(
        [loaded([{
          name: 'C',
          judgment: 'Consider customer.unbound before approving.',
          onViolation: 'warn',
        }])],
        {fieldsPruned: true});
    expect(errs).toEqual([]);
  });

  test('the routing check still runs on a pruned model', () => {
    // Pruning is about fields. Whether a violation says what it does not
    // depend on which columns this profile binds.
    const errs = validatePushRequirements(
        [loaded([{name: 'C', judgment: 'Be specific.'}])], {fieldsPruned: true});
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain('must state on_violation');
  });
});

describe('OSI round trip', () => {
  test('constraints survive serialize -> reload', () => {
    const model = loadFixtureModel('ossie03/actions_place_order.yaml');
    expect(model.constraints).toHaveLength(5);
    const {yaml} = serializeModel(model);
    expect(yaml).toContain('constraints:');
    const reloaded = loadModels(yaml).models[0];
    expect(reloaded.constraints).toEqual(model.constraints);
  });

  test('a model with no constraints emits no constraints key', () => {
    const model = loadFixtureModel('ossie03/actions_place_order.yaml');
    const {yaml} = serializeModel({...model, constraints: undefined});
    expect(yaml).not.toContain('constraints:');
  });
});

describe('Knowledge Catalog publish/pull round trip', () => {
  const model = loadFixtureModel('ossie03/actions_place_order.yaml');
  const CONSTRAINT_ENTRY_TYPE = '/entryTypes/semantic-constraint';
  const CONSTRAINT_ASPECT = 'dest.global.semantic-constraint';

  function constraintEntriesOf(m: SemanticModel) {
    return generateCatalogResources(m, OPTS).entries.filter(
        e => e.entryType.endsWith(CONSTRAINT_ENTRY_TYPE));
  }

  test(
      'every constraint becomes one entry, parented to the model anchor',
      () => {
        const {entries, warnings} = generateCatalogResources(model, OPTS);
        const constraints =
            entries.filter(e => e.entryType.endsWith(CONSTRAINT_ENTRY_TYPE));
        expect(constraints.map(e => e.name.split('/entries/')[1])).toEqual([
          'sales.constraints.NonNegativeOrderTotal',
          'sales.constraints.PositiveQuantity',
          'sales.constraints.OrderWithinStandingLimit',
          'sales.constraints.OrderWithinCustomerCredit',
          'sales.constraints.LargeOrderIsJustified',
        ]);
        for (const e of constraints)
          expect(e.parentEntry).toBe(entries[0].name);
        // Author is warned constraints are catalog-only.
        expect(warnings.some(w => w.includes('push publishes 5 constraint(s)')))
            .toBe(true);
      });

  test(
      'the entry type is custom, so it lives in the destination project',
      () => {
        // Every built-in type is referenced from `dataplex-types`; this one is
        // provisioned by `kcmd init` in the project being pushed to.
        const [first] = constraintEntriesOf(model);
        expect(first.entryType)
            .toBe(
                'projects/dest/locations/global/entryTypes/' +
                'semantic-constraint');
        expect(first.aspects![CONSTRAINT_ASPECT].aspectType)
            .toBe(
                'projects/dest/locations/global/aspectTypes/' +
                'semantic-constraint');
      });

  test(
      'the aspect carries the judgment and the entry source the description',
      () => {
        // PositiveQuantity is the fixture's constraint with no `ai_context`,
        // so its aspect is the rule and what a breach costs, and nothing else.
        const positive = constraintEntriesOf(model).find(
            e => e.entrySource!.displayName === 'PositiveQuantity')!;
        expect(positive.aspects![CONSTRAINT_ASPECT].data).toEqual({
          judgment:
              'Every OrderedAs.quantity on the order must be at least one.',
          onViolation: 'reject',
        });
        // The description is the message a violation quotes back, so it is the
        // entry's human-readable summary rather than an aspect field.
        expect(positive.entrySource!.description)
            .toBe('An order line must be for at least one unit.');
      });

  test('the whole ai_context rides the constraint\'s own aspect', () => {
    // Not `instructions` alone: the built-in guidelines aspect has a home for
    // that part only, and a custom aspect kcmd defines has no reason to lose
    // the other two. The fixture declares all three so this is browsable.
    const [nonNegative] = constraintEntriesOf(model);
    expect(nonNegative.entrySource!.displayName).toBe('NonNegativeOrderTotal');
    expect(nonNegative.aspects![CONSTRAINT_ASPECT].data).toEqual({
      judgment: 'The resulting orders.o_totalprice must not be negative.',
      onViolation: 'reject',
      aiContext: {
        instructions:
            'Quote the shortfall in the customer\'s own currency when refusing.',
        synonyms: ['NoNegativeTotals', 'NonNegativeTotal'],
        examples: ['Why was my order rejected?'],
      },
    });
  });

  test('a pull recovers every part of the ai_context', () => {
    // The emit side above and this read side are what make the annotation
    // survive a round trip; dropping either would lose a declared field
    // silently, since the pull rewrites the document it read.
    const {entries} = generateCatalogResources(model, OPTS);
    const {models} = modelsFromCatalogResources(entries);
    const byName = new Map(models[0].constraints!.map(c => [c.name, c]));
    expect(byName.get('NonNegativeOrderTotal')!.aiContext).toEqual({
      instructions:
          'Quote the shortfall in the customer\'s own currency when refusing.',
      synonyms: ['NoNegativeTotals', 'NonNegativeTotal'],
      examples: ['Why was my order rejected?'],
    });
    // The constraint that declares none stays clean rather than gaining an
    // empty record.
    expect(byName.get('PositiveQuantity')!.aiContext).toBeUndefined();
  });

  test('a model with no constraints publishes no constraint entry', () => {
    const none: SemanticModel = {...model, constraints: undefined};
    expect(constraintEntriesOf(none)).toEqual([]);
  });

  test('the constraint prefix is owned, so a dropped constraint is deleted',
       () => {
         // Delete reconciliation removes server entries under an owned prefix
         // that this push did not re-emit; without the prefix a constraint
         // dropped from the model would linger in the catalog.
         const {ownedPrefixes} = generateCatalogResources(model, OPTS);
         expect(ownedPrefixes).toContain('sales.constraints.');
       });

  test('a pull recovers actions and constraints together, in name order',
       () => {
    const {entries} = generateCatalogResources(model, OPTS);
    // Listed in reverse, so pull's order cannot come from the catalog's.
    const {models} = modelsFromCatalogResources([...entries].reverse());
    const inNameOrder = <T extends {name: string}>(items: T[] = []) =>
        [...items].sort((a, b) => a.name < b.name ? -1 : 1);
    expect(models[0].actions).toEqual(inNameOrder(model.actions));
    expect(models[0].constraints).toEqual(inNameOrder(model.constraints));
  });

  test('a second push of the pulled model produces the same entries', () => {
    // Push -> pull -> push has to be a fixed point: if it were not, a pull
    // followed by a push would rewrite entries that nobody edited.
    const first = generateCatalogResources(model, OPTS);
    const {models} = modelsFromCatalogResources(first.entries);
    const second = generateCatalogResources(models[0], OPTS);

    const constraintsOf = (entries: typeof first.entries) =>
        entries.filter(e => e.entryType.endsWith(CONSTRAINT_ENTRY_TYPE))
            .map(e => [e.name, e.aspects![CONSTRAINT_ASPECT].data])
            .sort();
    expect(constraintsOf(second.entries))
        .toEqual(constraintsOf(first.entries));
  });

  test('both routing words survive publish and pull', () => {
    // Without these the catalog states every rule the same way, and a credit a
    // supervisor may approve reads as one nobody can.
    const {entries} = generateCatalogResources(model, OPTS);
    const held = entries.find(
        e => e.entrySource?.displayName === 'OrderWithinStandingLimit')!;
    expect(held.aspects![CONSTRAINT_ASPECT].data!.onViolation)
        .toBe('escalate');
    expect(held.aspects![CONSTRAINT_ASPECT].data!.severity).toBe('high');

    const {models} = modelsFromCatalogResources(entries);
    const byName = new Map(models[0].constraints!.map(c => [c.name, c]));
    expect(byName.get('OrderWithinStandingLimit')!.onViolation)
        .toBe('escalate');
    expect(byName.get('OrderWithinStandingLimit')!.severity).toBe('high');
    // `severity` is the optional one of the pair: a constraint that states
    // none publishes without the field and reads back without it, so the
    // default stays the IR's to define. `on_violation` is required, so every
    // constraint carries one.
    expect(byName.get('PositiveQuantity')!.onViolation).toBe('reject');
    expect(byName.get('PositiveQuantity')!.severity).toBeUndefined();
  });

  test('an unrecognized onViolation is dropped with a warning', () => {
    // A hand-edited aspect can say anything. Keeping the word would fail the
    // pulled model's own push-side validation, so it is dropped -- and since
    // `onViolation` is required, the pulled constraint then states no routing
    // word at all rather than falling back to one.
    const {entries} = generateCatalogResources(model, OPTS);
    const held = entries.find(
        e => e.entrySource?.displayName === 'OrderWithinStandingLimit')!;
    held.aspects![CONSTRAINT_ASPECT].data!.onViolation = 'maybe';

    const {models, warnings} = modelsFromCatalogResources(entries);
    const held2 = models[0].constraints!.find(
        c => c.name === 'OrderWithinStandingLimit')!;
    expect(held2.onViolation).toBeUndefined();
    // The two words are read separately, so one bad one does not cost the
    // reader the other.
    expect(held2.severity).toBe('high');
    expect(warnings.some(
               w => w.includes('constraint \'OrderWithinStandingLimit\'') &&
                   w.includes('onViolation \'maybe\'')))
        .toBe(true);
  });

  test('a non-string routing word is dropped rather than coerced', () => {
    // A hand-edited or programmatically written aspect can hold a list where a
    // word belongs. Coercing it would read `["escalate"]` back as `escalate`,
    // which invents a routing word the catalog never stated -- the one failure
    // mode worse than dropping it, because nothing would say it happened.
    const {entries} = generateCatalogResources(model, OPTS);
    const held = entries.find(
        e => e.entrySource?.displayName === 'OrderWithinStandingLimit')!;
    held.aspects![CONSTRAINT_ASPECT].data!.onViolation = ['escalate'];

    const {models, warnings} = modelsFromCatalogResources(entries);
    const held2 = models[0].constraints!.find(
        c => c.name === 'OrderWithinStandingLimit')!;
    expect(held2.onViolation).toBeUndefined();
    expect(warnings.some(
               w => w.includes('constraint \'OrderWithinStandingLimit\'') &&
                   w.includes('onViolation ["escalate"]')))
        .toBe(true);
  });

  test('a whitespace-only routing word reads as unset, not as wrong', () => {
    // Blank is the aspect saying nothing, which is what an absent field says.
    // Quoting an empty word back would give a reader a typo to hunt that is
    // not there -- what they are owed is that the word is missing, which is
    // the same thing an absent field is told.
    const {entries} = generateCatalogResources(model, OPTS);
    const held = entries.find(
        e => e.entrySource?.displayName === 'OrderWithinStandingLimit')!;
    held.aspects![CONSTRAINT_ASPECT].data!.onViolation = '   ';

    const {models, warnings} = modelsFromCatalogResources(entries);
    const held2 = models[0].constraints!.find(
        c => c.name === 'OrderWithinStandingLimit')!;
    expect(held2.onViolation).toBeUndefined();
    expect(warnings.some(w => w.includes('onViolation \'   \''))).toBe(false);
    expect(warnings.some(w => w.includes('judgment but no onViolation')))
        .toBe(true);
  });

  test('an unrecognized severity is dropped with a warning', () => {
    // Severity ranks and reports rather than routes, so an unreadable one
    // leaves the rule unranked rather than changing what the engine does. That
    // is the cheaper of the two failures, and it is still said out loud.
    const {entries} = generateCatalogResources(model, OPTS);
    const held = entries.find(
        e => e.entrySource?.displayName === 'OrderWithinStandingLimit')!;
    held.aspects![CONSTRAINT_ASPECT].data!.severity = 'urgent';

    const {models, warnings} = modelsFromCatalogResources(entries);
    const held2 = models[0].constraints!.find(
        c => c.name === 'OrderWithinStandingLimit')!;
    expect(held2.severity).toBeUndefined();
    expect(held2.onViolation).toBe('escalate');
    expect(warnings.some(
               w => w.includes('constraint \'OrderWithinStandingLimit\'') &&
                   w.includes('severity \'urgent\'')))
        .toBe(true);
  });

  test('an entry whose judgment is blank is skipped and warned', () => {
    // A hand-edited aspect can carry a blank judgment. Such a constraint
    // states no rule, so it degrades itself rather than the pull.
    const {entries} = generateCatalogResources(model, OPTS);
    const broken =
        entries.find(e => e.entrySource?.displayName === 'PositiveQuantity')!;
    broken.aspects![CONSTRAINT_ASPECT].data!.judgment = '  ';
    const {models, warnings} = modelsFromCatalogResources(entries);
    expect(models[0].constraints!.map(c => c.name)).toEqual([
      'LargeOrderIsJustified',
      'NonNegativeOrderTotal',
      'OrderWithinCustomerCredit',
      'OrderWithinStandingLimit',
    ]);
    expect(warnings.some(
               w => w.includes('constraint \'PositiveQuantity\'') &&
                   w.includes('has no judgment')))
        .toBe(true);
    // The actions, published under their own type, are unaffected.
    expect(models[0].actions).toHaveLength(1);
  });

  test('an entry still holding an expression is skipped, and says so', () => {
    // A catalog provisioned before the deterministic body was removed can
    // still hold one, and nothing reads it. Skipping silently would drop a
    // rule the catalog still shows a reader, so the warning names the stale
    // body and says the rule has to be restated.
    const {entries} = generateCatalogResources(model, OPTS);
    const broken =
        entries.find(e => e.entrySource?.displayName === 'PositiveQuantity')!;
    delete broken.aspects![CONSTRAINT_ASPECT].data!.judgment;
    broken.aspects![CONSTRAINT_ASPECT].data!.expression =
        'OrderedAs.quantity > 0';
    const {models, warnings} = modelsFromCatalogResources(entries);
    expect(models[0].constraints!.map(c => c.name))
        .not.toContain('PositiveQuantity');
    expect(warnings.some(
               w => w.includes('constraint \'PositiveQuantity\'') &&
                   w.includes('it states an expression') &&
                   w.includes('restated in words')))
        .toBe(true);
  });
});

// A judgment is the whole of a constraint's body: the rule stated in words,
// settled by a judge reading the attempted call. What follows checks it over
// the whole pipeline on a model built by hand rather than loaded.
describe('judged constraints', () => {
  const judged: SemanticModel = {
    version: '0.3.0.dev0/google',
    name: 'sales',
    entities: [{
      name: 'credit',
      dataSource: 'p.d.credit',
      authoredSource:
          'bigquery.googleapis.com/projects/p/datasets/d/tables/credit',
      keys: ['id'],
      fields: [
        {
          name: 'id',
          expression: 'id',
          dialects: [{dialect: 'ANSI_SQL', expression: 'id'}],
        },
        {
          name: 'memo',
          expression: 'memo',
          dialects: [{dialect: 'ANSI_SQL', expression: 'memo'}],
        },
        {
          name: 'amount',
          expression: 'amount',
          dialects: [{dialect: 'ANSI_SQL', expression: 'amount'}],
        },
      ],
    }],
    relationships: [],
    metrics: [],
    constraints: [
      {
        name: 'MemoNamesAFailure',
        judgment:
            'The credit.memo must name a specific service failure rather ' +
            'than restating the amount.',
        description: 'Say which service failure the credit is for.',
        onViolation: 'escalate',
        severity: 'high',
      },
      {
        name: 'NonNegativeAmount',
        judgment: 'The credit.amount must not be negative.',
        onViolation: 'reject',
      },
    ],
  };
  const CONSTRAINT_ASPECT = 'dest.global.semantic-constraint';

  function aspectOf(m: SemanticModel, name: string) {
    return generateCatalogResources(m, OPTS)
        .entries.find(e => e.entrySource?.displayName === name)!
        .aspects![CONSTRAINT_ASPECT]
        .data!;
  }

  test(
      'the judgment rides the aspect and the description the entry source',
      () => {
        const {entries} = generateCatalogResources(judged, OPTS);
        const entry = entries.find(
            e => e.entrySource?.displayName === 'MemoNamesAFailure')!;
        expect(entry.aspects![CONSTRAINT_ASPECT].data).toEqual({
          judgment: 'The credit.memo must name a specific service failure ' +
              'rather than restating the amount.',
          onViolation: 'escalate',
          severity: 'high',
        });
        expect(entry.entrySource!.description)
            .toBe('Say which service failure the credit is for.');
      });

  test('nothing publishes an evaluation word', () => {
    // There is one kind of body, so there is nothing for a second field to
    // tell a reader apart. The aspect type still declares the key -- see
    // kc_custom_types -- and no push writes it.
    expect(aspectOf(judged, 'MemoNamesAFailure').evaluation).toBeUndefined();
    expect(aspectOf(judged, 'NonNegativeAmount').evaluation).toBeUndefined();
  });

  test('a pull recovers the judgment', () => {
    const {entries} = generateCatalogResources(judged, OPTS);
    const {models, warnings} = modelsFromCatalogResources(entries);
    expect(models[0].constraints).toEqual(judged.constraints);
    expect(warnings.filter(w => w.includes('MemoNamesAFailure'))).toEqual([]);
  });

  test('push -> pull -> push is a fixed point', () => {
    const first = generateCatalogResources(judged, OPTS);
    const {models} = modelsFromCatalogResources(first.entries);
    const second = generateCatalogResources(models[0], OPTS);
    expect(second.entries).toEqual(first.entries);
  });

  test('the judgment survives serialize -> reload', () => {
    const {yaml, warnings} = serializeModel(judged);
    expect(warnings).toEqual([]);
    expect(yaml).toContain('judgment:');
    // Never authored, and now never published either.
    expect(yaml).not.toContain('evaluation:');
    const reloaded = loadModels(yaml).models[0];
    expect(reloaded.constraints).toEqual(judged.constraints);
    expect(validatePushRequirements([{document: 'sales.yaml', model: reloaded}]))
        .toEqual([]);
  });

  test('constraints with punctuation and Unicode names keep distinct entry ' +
           'IDs, resolve guards on pull, and reject literal-hash collisions',
       () => {
         const {models} = withConstraints(
             [
               {name: 'a/b', judgment: 'customer.id > 0', on_violation: 'reject'},
               {name: 'a:b', judgment: 'customer.id < 100', on_violation: 'warn'},
               {name: '価格', judgment: 'customer.id > 1', on_violation: 'reject'},
               {name: '会員', judgment: 'customer.id > 2', on_violation: 'escalate'},
             ],
             {
               actions: [{
                 name: 'Check',
                 executor: {mcp: {server: 's', tool: 't'}},
                 guards: ['a:b'],
               }],
             });
         expect(validatePushRequirements([{document: 'm.yaml', model: models[0]}]))
             .toEqual([]);
         const first = generateCatalogResources(models[0], OPTS);
         expect(first.warnings.some(w => w.includes('duplicates an earlier')))
             .toBe(false);
         const cEntries = first.entries.filter(
             e => e.entryType.endsWith('/entryTypes/semantic-constraint'));
         expect(cEntries).toHaveLength(4);
         expect(new Set(cEntries.map(e => e.name)).size).toBe(4);

         const pulled = modelsFromCatalogResources(first.entries);
         expect(pulled.warnings).toEqual([]);
         expect(pulled.models[0].constraints!.map(c => c.name))
             .toEqual(['a/b', 'a:b', '会員', '価格']);
         expect(pulled.models[0].actions![0].guards).toEqual(['a:b']);

         const reloaded = loadModels(serializeModel(pulled.models[0]).yaml).models[0];
         const second = generateCatalogResources(reloaded, OPTS);
         const sortEntries = (entries: typeof first.entries) =>
             [...entries].sort((a, b) => a.name.localeCompare(b.name));
         expect(sortEntries(second.entries)).toEqual(sortEntries(first.entries));

         const colliding = scopedEntrySlug('a/b');
         const clash = withConstraints([
           {name: 'a/b', judgment: 'customer.id > 0', on_violation: 'reject'},
           {name: colliding, judgment: 'customer.id < 100', on_violation: 'warn'},
         ]);
         expect(validatePushRequirements(
                    [{document: 'm.yaml', model: clash.models[0]}]))
             .toEqual([
               `constraint '${colliding}' in model 'm' (m.yaml) maps to the ` +
               `same Knowledge Catalog entry ID 'm.constraints.${colliding}' ` +
               `as constraint 'a/b'. Rename one.`,
             ]);
       });
});

// Knowledge Catalog is the only system an action or a constraint reaches, so a
// push to any other target deploys neither. Dropping them silently is the
// failure mode worth guarding: an author who declared a rule and sees a clean
// push has no way to learn it went nowhere.
describe('a graph leg says what it dropped', () => {
  const model = () => loadFixtureModel('ossie03/actions_place_order.yaml');

  for (const [backend, generate] of [
           ['BigQuery', generatePropertyGraph],
           ['Spanner', generateSpannerPropertyGraph],
  ] as const) {
    test(`the ${backend} leg warns about actions and constraints`, () => {
      const {warnings} = generate(model());
      // The fixture declares one action and five constraints.
      expect(warnings.some(
                 w => /1 action\(s\) reach Knowledge Catalog only/.test(w)))
          .toBe(true);
      expect(warnings.some(
                 w => /5 constraint\(s\) reach Knowledge Catalog only/.test(w)))
          .toBe(true);
      // Named the system it does reach, and the one that drops it.
      expect(warnings.some(w => w.includes(`the ${backend} push deploys none`)))
          .toBe(true);
    });
  }

  test('a model with neither is quiet about both', () => {
    const {warnings} = generatePropertyGraph(
        loadFixtureModel('ossie03/star_orders_customer.yaml'));
    expect(warnings.some(w => /reach Knowledge Catalog only/.test(w)))
        .toBe(false);
  });
});
