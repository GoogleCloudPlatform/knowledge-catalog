// Behavior specification for model-level ACTIONS -- the write-side counterpart
// to metrics -- across the pipeline: loader parsing (executor + typed
// parameters), the push-time validation gate, and the Knowledge Catalog
// publish/pull round trip (actions have no BUILT-IN system type; the custom
// one they use is declared in kc_custom_types.ts and the encoding that fills
// it lives in kc_actions.ts). Preconditions and `affects` are out of scope
// for this prototype.

import {describe, expect, test} from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {SemanticModel} from '../../../src/libts/semantic/ir';
import {readAction} from '../../../src/libts/semantic/kc_actions';
import {modelsFromCatalogResources} from '../../../src/libts/semantic/kc_converter';
import {scopedEntrySlug} from '../../../src/libts/semantic/kc_ids';
import {generateCatalogResources} from '../../../src/libts/semantic/knowledge_catalog';
import {fromDocument, LoadedModel, loadModels} from '../../../src/libts/semantic/loader';
import {serializeModel} from '../../../src/libts/semantic/osi_converter';
import {applyProfileFile, loadProfileFile} from '../../../src/libts/semantic/resolve_profiles';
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

const ACTIONS_DOC =
    path.join(__dirname, '../../../docs/semantic-model/actions.md');

// The first ```yaml fence under `heading` in the actions guide.
//
// The guide's examples are the ones a reader will copy, so the tests below run
// the guide's own text rather than a copy of it: a copy keeps passing after
// the doc is edited, which is exactly the drift worth catching. Throwing on a
// heading or fence that is not there means renaming a section fails the test
// loudly instead of silently testing nothing.
function yamlFenceFromActionsDoc(heading: string): string {
  const doc = fs.readFileSync(ACTIONS_DOC, 'utf8');
  const at = doc.indexOf(`\n${heading}\n`);
  if (at < 0) {
    throw new Error(
        `docs/semantic-model/actions.md has no heading '${heading}'. If it ` +
        `was renamed, update this test to the new name.`);
  }
  const open = doc.indexOf('\n```yaml\n', at);
  if (open < 0) {
    throw new Error(
        `docs/semantic-model/actions.md has no yaml fence under '${heading}'.`);
  }
  const body = open + '\n```yaml\n'.length;
  const close = doc.indexOf('\n```', body);
  if (close < 0) {
    throw new Error(
        `docs/semantic-model/actions.md has an unterminated yaml fence under ` +
        `'${heading}'.`);
  }
  return doc.slice(body, close + 1);
}

// A one-entity document with an actions array, for focused loader tests.
// `actions` is a native extension key, so the document declares the extended
// profile (see the version gating in loader.ts).
function withActions(actions: any[], over: any = {}) {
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
          datatype: 'Integer',
          description: 'The account number.',
          expression:
              {nonportable_dialects: [{dialect: 'ANSI_SQL', expression: 'id'}]},
        },
        {name: 'email', datatype: 'String'},
      ],
    }],
    actions,
    ...over,
  });
}

const MCP = {
  mcp: {
    server: '//agentregistry.googleapis.com/x/mcpServers/commerce',
    tool: 'place_order'
  },
};

describe('loader parses actions', () => {
  test('reads name, description, executor, and typed parameters', () => {
    const {models, warnings} = withActions([{
      name: 'PlaceOrder',
      description: 'Create an order',
      executor: MCP,
      parameters: [
        {name: 'customer', concept: 'customer', field: 'id'},
        {name: 'quantity', type: 'Integer'}
      ],
    }]);
    const [action] = models[0].actions!;
    expect(action.name).toBe('PlaceOrder');
    expect(action.description).toBe('Create an order');
    expect(action.executor).toEqual({kind: 'mcp', mcp: MCP.mcp});
    // The projected one carries BOTH halves: the reference it was authored as,
    // and the type and wording that reference resolved to.
    expect(action.parameters).toEqual([
      {
        name: 'customer',
        type: 'Integer',
        concept: 'customer',
        field: 'id',
        description: 'The account number.',
      },
      {name: 'quantity', type: 'Integer'},
    ]);
    expect(warnings).toEqual([]);
  });

  test('a projected parameter with no name takes the field\'s', () => {
    const {models, warnings} = withActions([{
      name: 'A',
      executor: MCP,
      parameters: [{concept: 'customer', field: 'email'}],
    }]);
    expect(models[0].actions![0].parameters).toEqual([
      {name: 'email', type: 'String', concept: 'customer', field: 'email'},
    ]);
    expect(warnings).toEqual([]);
  });

  test('an authored description overrides the field\'s', () => {
    const {models} = withActions([{
      name: 'A',
      executor: MCP,
      parameters: [{
        name: 'who',
        concept: 'customer',
        field: 'id',
        description: 'Who the order is for.',
      }],
    }]);
    // The type still comes from the field: only the wording is the
    // parameter's to restate.
    expect(models[0].actions![0].parameters[0]).toEqual({
      name: 'who',
      type: 'Integer',
      concept: 'customer',
      field: 'id',
      description: 'Who the order is for.',
    });
  });

  test(
      'a label and an ai_context are inherited or overridden the same way',
      () => {
        const {models} = fromDocument({
          version: '0.3.0.dev0/google',
          name: 'm',
          entities: [{
            name: 'customer',
            source: 'bigquery.googleapis.com/projects/p/datasets/d/tables/c',
            primary_key: ['id'],
            fields: [{
              name: 'id',
              datatype: 'Integer',
              label: 'Account number',
              ai_context: {synonyms: ['acct']},
              expression: {
                nonportable_dialects: [{dialect: 'ANSI_SQL', expression: 'id'}],
              },
            }],
          }],
          actions: [{
            name: 'A',
            parameters: [
              {name: 'a', concept: 'customer', field: 'id'},
              {
                name: 'b',
                concept: 'customer',
                field: 'id',
                label: 'Destination account',
                ai_context: {synonyms: ['payee']},
                description: 'Where it lands.',
              },
            ],
          }],
        });
        const [a, b] = models[0].actions![0].parameters;
        expect(a.label).toBe('Account number');
        expect(a.aiContext).toEqual({synonyms: ['acct']});
        expect(b.label).toBe('Destination account');
        expect(b.aiContext).toEqual({synonyms: ['payee']});
      });

  test('a `type` or `datatype` alongside `concept`/`field` is rejected at parse', () => {
    expect(
        () => withActions([{
          name: 'A',
          parameters:
              [{name: 'x', type: 'String', concept: 'customer', field: 'id'}],
        }]))
        .toThrow(/states a 'type' alongside 'concept: customer' and 'field: id'/);
    expect(
        () => withActions([{
          name: 'A',
          parameters:
              [{name: 'x', datatype: 'String', field: 'customer.id'}],
        }]))
        .toThrow(/states a 'datatype' alongside 'field: customer\.id'/);
  });

  test('half a projection is rejected at parse', () => {
    expect(
        () => withActions(
            [{name: 'A', parameters: [{name: 'x', concept: 'customer'}]}]))
        .toThrow(/states 'concept' without 'field'/);
    expect(
        () =>
            withActions([{name: 'A', parameters: [{name: 'x', field: 'id'}]}]))
        .toThrow(/states 'field' without 'concept'/);
  });

  test('dotted `field: Concept.field` shorthand projects the field and defaults name', () => {
    const {models, warnings} = withActions([{
      name: 'A',
      parameters: [
        {field: 'customer.id'},
        {name: 'payee', field: 'customer.id', description: 'Recipient account.'},
      ],
    }]);
    expect(warnings).toEqual([]);
    expect(models[0].actions![0].parameters).toEqual([
      {
        name: 'id',
        type: 'Integer',
        concept: 'customer',
        field: 'id',
        description: 'The account number.',
      },
      {
        name: 'payee',
        type: 'Integer',
        concept: 'customer',
        field: 'id',
        description: 'Recipient account.',
      },
    ]);
    expect(
        () => withActions([{
          name: 'A',
          parameters: [{concept: 'customer', field: 'customer.id'}],
        }]))
        .toThrow(/already contains a concept prefix/);
    expect(
        () => withActions([{
          name: 'A',
          parameters: [{name: 'x', field: 'a.b.c'}],
        }]))
        .toThrow(/not a valid 'Concept\.field' reference/);
  });

  test('`datatype` is accepted as an alias for `type` on standalone parameters', () => {
    const {models, warnings} = withActions([{
      name: 'A',
      parameters: [{name: 'amount', datatype: 'Float', description: 'How much.'}],
    }]);
    expect(warnings).toEqual([]);
    expect(models[0].actions![0].parameters[0]).toEqual({
      name: 'amount',
      type: 'Float',
      description: 'How much.',
    });
    expect(
        () => withActions([{
          name: 'A',
          parameters: [{name: 'amount', type: 'Float', datatype: 'Float'}],
        }]))
        .toThrow(/both 'type' and 'datatype'/);
  });

  test.each<[string, 'type'|'datatype', string, string]>([
    ['lowercase string via type', 'type', 'string', 'String'],
    ['uppercase INTEGER via datatype', 'datatype', 'INTEGER', 'Integer'],
    ['lowercase opaque via type', 'type', 'opaque', 'Opaque'],
    ['mixed-case oPaQuE via datatype', 'datatype', 'oPaQuE', 'Opaque'],
    ['lowercase datetimetz via type', 'type', 'datetimetz', 'DateTimeTz'],
  ])('normalizes %s to canonical DataType under 0.3.0.dev0/google', (_, key, raw, canonical) => {
    const {models, warnings} = withActions([{
      name: 'A', executor: MCP,
      parameters: [{name: 'p', [key]: raw, description: 'Input.'}, {concept: 'customer', field: 'id'}],
    }]);
    expect(warnings).toEqual([]);
    expect(models[0].actions![0].parameters.map(p => p.type)).toEqual([canonical, 'Integer']);
    expect(validatePushRequirements([{document: 'doc', model: models[0]}])).toEqual([]);
    expect(loadModels(serializeModel(models[0]).yaml).models[0].actions![0].parameters[0].type).toBe(canonical);
    const {entries} = generateCatalogResources(models[0], OPTS);
    expect(modelsFromCatalogResources(entries).models[0].actions![0].parameters[0].type).toBe(canonical);
  });

  test('case-insensitive parameter types validate duplicates, defaults, and unknown or entity names', () => {
    const dup = withActions([{name: 'A', executor: MCP,
      parameters: [{name: 'a', type: 'string'}, {name: 'b', datatype: 'STRING'}]}]);
    expect(dup.warnings).toEqual([]);
    expect(validatePushRequirements([{document: 'doc', model: dup.models[0]}]))
        .toEqual([expect.stringContaining("multiple parameters of type 'String'")]);
    const badDefault = withActions([{name: 'A', executor: MCP,
      parameters: [{name: 'n', datatype: 'integer', default: 'bad'}]}]).models[0];
    expect(validatePushRequirements([{document: 'doc', model: badDefault}]))
        .toEqual([expect.stringContaining("whose default 'bad' is invalid")]);
    for (const [raw, want] of [['BogusType', 'not a scalar datatype'], ['customer', 'is an entity']] as const) {
      const res = withActions([{name: 'A', executor: MCP, parameters: [{name: 'x', type: raw}]}]);
      expect(res.warnings.join('\n')).toContain(want);
      expect(validatePushRequirements([{document: 'doc', model: res.models[0]}]).join('\n')).toContain(want);
    }
  });

  test('b/601806928: readAction canonicalizes stored parameter datatype casing without false warnings', () => {
    const entry = (parameters: unknown[]) => ({
      name: 'projects/dest/locations/us/entryGroups/eg/entries/m.actions.a',
      entryType: 'projects/dest/locations/us/entryTypes/semantic-action',
      entrySource: {displayName: 'A'},
      aspects: {
        'dest.us.semantic-action': {
          aspectType: 'projects/dest/locations/us/aspectTypes/semantic-action',
          data: {executorKind: 'mcp', mcpServer: 'ops', mcpTool: 'run', parameters},
        },
      },
    });
    const okWarnings: string[] = [];
    const ok = readAction(entry([
      {name: 'p1', type: 'integer'},
      {name: 'p2', type: 'DATETIMETZ'},
      {name: 'p3', type: 'opaque'},
      {name: 'p4', type: 'OPAQUE'},
    ]), okWarnings);
    expect(okWarnings).toEqual([]);
    expect(ok?.parameters.map(p => [p.name, p.type])).toEqual([
      ['p1', 'Integer'], ['p2', 'DateTimeTz'], ['p3', 'Opaque'], ['p4', 'Opaque'],
    ]);

    const badWarnings: string[] = [];
    const bad = readAction(entry([
      {name: 'u', type: 'VARCHAR'},
      {name: 'na', type: '\u0130nteger'},
      {name: 'half', type: 'integer', concept: 'orders'},
    ]), badWarnings);
    expect(bad?.parameters.map(p => [p.name, p.type])).toEqual([
      ['u', 'VARCHAR'], ['na', '\u0130nteger'], ['half', 'Integer'],
    ]);
    expect(badWarnings).toEqual([
      "action 'A': parameter 'u' type 'VARCHAR' is not a scalar datatype; pulled as stored",
      "action 'A': parameter 'na' type '\u0130nteger' is not a scalar datatype; pulled as stored",
      "action 'A': parameter 'half' stores only 'concept' of a field projection; recovered as a plain Integer parameter.",
    ]);
  });

  test('an unknown concept and an unknown field read differently', () => {
    const unknownConcept = withActions([{
      name: 'A',
      parameters: [{name: 'x', concept: 'Nope', field: 'id'}],
    }]);
    expect(unknownConcept.warnings.some(
               w => w.includes('neither an entity nor a relationship') &&
                   w.includes('\'Nope\'')))
        .toBe(true);

    const unknownField = withActions([{
      name: 'A',
      parameters: [{name: 'x', concept: 'customer', field: 'nope'}],
    }]);
    expect(unknownField.warnings.some(
               w => w.includes('does not declare') && w.includes('\'nope\'')))
        .toBe(true);
    // Different sentences, so a reader is sent to the right half of the pair.
    expect(unknownConcept.warnings).not.toEqual(unknownField.warnings);
  });

  test('an entity name as `type` says to project a field instead', () => {
    const {warnings} = withActions([{
      name: 'A',
      parameters: [{name: 'x', type: 'customer'}],
    }]);
    expect(warnings.some(
               w => w.includes('which is an entity') &&
                   w.includes('{concept: customer, field: <field>}')))
        .toBe(true);
  });

  test('a standalone parameter with no type is warned', () => {
    const {warnings} = withActions([{
      name: 'A',
      parameters: [{name: 'x'}],
    }]);
    expect(warnings.some(w => w.includes('states no \'type\''))).toBe(true);
  });

  test('projecting an UNBOUND field resolves like any other', () => {
    // Deliberate: a parameter needs the logical definition, which an unbound
    // field has in full, so a logical-only model's actions are as usable as a
    // bound one's.
    const {models, warnings} = fromDocument({
      version: '0.3.0.dev0/google',
      name: 'm',
      entities: [{
        name: 'customer',
        source: 'bigquery.googleapis.com/projects/p/datasets/d/tables/c',
        primary_key: ['id'],
        fields: [
          {
            name: 'id',
            datatype: 'Integer',
            expression:
                {nonportable_dialects: [{dialect: 'ANSI_SQL', expression: 'id'}]},
          },
          {name: 'notes', datatype: 'String', description: 'Free text.'},
        ],
      }],
      actions: [{
        name: 'A',
        parameters: [{concept: 'customer', field: 'notes'}],
      }],
    });
    expect(models[0].actions![0].parameters[0]).toEqual({
      name: 'notes',
      type: 'String',
      concept: 'customer',
      field: 'notes',
      description: 'Free text.',
    });
    expect(warnings.some(w => w.includes('notes') && w.includes('parameter')))
        .toBe(false);
  });

  test('a model without actions leaves model.actions unset', () => {
    const {models} = fromDocument({
      version: '0.3.0.dev0/google',
      name: 'm',
      entities: [{
        name: 'c',
        source: 'bigquery.googleapis.com/projects/p/datasets/d/tables/c',
        primary_key: ['id'],
        fields: [{
          name: 'id',
          expression:
              {nonportable_dialects: [{dialect: 'ANSI_SQL', expression: 'id'}]},
        }],
      }],
    });
    expect(models[0].actions).toBeUndefined();
  });

  test('an explicit `executor: null` reads the same as no executor', () => {
    // `executor:` with its body commented out parses as null, and a profile
    // already spells withdrawal that way, so the two agree rather than one
    // being a parse error.
    const {models, warnings} =
        withActions([{name: 'A', executor: null, parameters: []}]);
    expect(models[0].actions![0].executor).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  test('an unresolvable parameter type is kept verbatim and warned', () => {
    const {models, warnings} = withActions([{
      name: 'A',
      executor: MCP,
      parameters: [{name: 'x', type: 'Nope'}],
    }]);
    const [p] = models[0].actions![0].parameters;
    expect(p).toEqual({name: 'x', type: 'Nope'});
    expect(
        warnings.some(w => w.includes('parameter \'x\'') && w.includes('Nope')))
        .toBe(true);
  });

  test('an executor with two kinds is rejected at parse', () => {
    expect(() => withActions([{
             name: 'A',
             executor: {mcp: MCP.mcp, rest: {endpoint: 'e', method: 'POST'}},
           }]))
        .toThrow(/exactly one kind/);
  });

  test('an executor with no kind is rejected at parse', () => {
    expect(() => withActions([{name: 'A', executor: {}}]))
        .toThrow(/exactly one kind/);
  });

  test('an action with no executor at all loads, with executor unset', () => {
    // An empty executor is a binding that names no mechanism, which is an
    // authoring mistake. Omitting it entirely says something else: no binding
    // supplies one here. The action still declares what it does and what gates
    // it, which is the whole of what a reader needs, so it loads.
    const {models, warnings} = withActions([{
      name: 'A',
      description: 'Declared here, performed elsewhere',
      parameters: [{name: 'customer', concept: 'customer', field: 'id'}],
    }]);
    const [action] = models[0].actions!;
    expect(action.executor).toBeUndefined();
    expect(action.description).toBe('Declared here, performed elsewhere');
    expect(action.parameters).toEqual([
      {
        name: 'customer',
        type: 'Integer',
        concept: 'customer',
        field: 'id',
        description: 'The account number.',
      },
    ]);
    expect(warnings).toEqual([]);
  });

  test('rest and grpc executors normalize to the tagged union', () => {
    const {models} = withActions([
      {
        name: 'R',
        executor: {rest: {endpoint: 'https://x/orders', method: 'POST'}}
      },
      {
        name: 'G',
        executor: {grpc: {service: 'commerce.Orders', method: 'Place'}}
      },
    ]);
    expect(models[0].actions![0].executor).toEqual({
      kind: 'rest',
      rest: {endpoint: 'https://x/orders', method: 'POST'}
    });
    expect(models[0].actions![1].executor).toEqual({
      kind: 'grpc',
      grpc: {service: 'commerce.Orders', method: 'Place'}
    });
  });

  test('a sql executor normalizes to the tagged union, trimmed', () => {
    // The statements are the write, so whitespace an author wrapped them in is
    // not part of it; trimming here keeps the verb check in validate.ts
    // reading the first word rather than the first character.
    const {models} = withActions([{
      name: 'S',
      executor:
          {sql: {statements: ['  DELETE FROM orders WHERE id = @id  ']}},
      parameters: [{name: 'id', type: 'Integer'}],
    }]);
    expect(models[0].actions![0].executor).toEqual({
      kind: 'sql',
      sql: {statements: ['DELETE FROM orders WHERE id = @id']},
    });
  });

  test('a sql executor with no statements is rejected at parse', () => {
    // An empty list is not an executor that does nothing; it is one that was
    // never written, and it is caught before validate has to reason about it.
    expect(() => withActions([{name: 'S', executor: {sql: {statements: []}}}]))
        .toThrow();
  });

  test('duplicate action names are rejected', () => {
    expect(() => withActions([
             {name: 'Dup', executor: MCP},
             {name: 'Dup', executor: MCP},
           ]))
        .toThrow(/action name.*Dup/);
  });

  test('duplicate parameter names within an action are rejected', () => {
    expect(() => withActions([{
             name: 'A',
             executor: MCP,
             parameters: [
               {name: 'customer', concept: 'customer', field: 'id'},
               {name: 'customer', type: 'Integer'},
             ],
           }]))
        .toThrow(/parameter name.*customer/);
  });
});

describe('validatePushRequirements gates actions', () => {
  const target =
      'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';

  function loaded(actions: any[]): LoadedModel {
    const model: SemanticModel = {
      version: '0.3.0.dev0/google',
      name: 'm',
      entities: [{
        name: 'customer',
        dataSource: 'p.d.c',
        keys: ['id'],
        fields: [{
          name: 'id',
          type: 'Integer',
          expression: 'id',
          dialects: [{dialect: 'ANSI_SQL', expression: 'id'}],
        }],
      }],
      relationships: [],
      metrics: [],
      actions,
      deployments: [{name: 'default', target}],
    };
    return {document: 'doc', model};
  }

  test('a well-formed action passes', () => {
    const errs = validatePushRequirements([loaded([{
      name: 'PlaceOrder',
      executor: {kind: 'mcp', mcp: {server: 's', tool: 't'}},
      parameters: [
        {name: 'customer', type: 'Integer', concept: 'customer', field: 'id'}
      ],
    }])]);
    expect(errs).toEqual([]);
  });

  test('an action with no executor passes: it is still publishable', () => {
    // The catalog records what the action does, and that is worth publishing
    // whether or not this binding can perform it. A missing executor is a
    // question of availability, which pruneUnavailable answers; a blank
    // coordinate INSIDE an executor is still a hard error, below.
    const errs = validatePushRequirements([loaded([{
      name: 'PlaceOrder',
      parameters: [
        {name: 'customer', type: 'Integer', concept: 'customer', field: 'id'}
      ],
    }])]);
    expect(errs).toEqual([]);
  });

  test('an unresolved parameter type is a hard error', () => {
    const errs = validatePushRequirements([loaded([{
      name: 'A',
      executor: {kind: 'mcp', mcp: {server: 's', tool: 't'}},
      parameters: [{name: 'x', type: 'Nope'}],
    }])]);
    expect(errs.some(e => e.includes('parameter \'x\'') && e.includes('Nope')))
        .toBe(true);
  });

  test('a blank executor coordinate is a hard error', () => {
    const errs = validatePushRequirements([loaded([{
      name: 'A',
      executor: {kind: 'mcp', mcp: {server: '', tool: 't'}},
      parameters: [],
    }])]);
    expect(errs.some(e => e.includes('executor') && e.includes('server')))
        .toBe(true);
  });

  // A sql executor carries the write itself, so unlike the other three kinds it
  // has text the model can check -- and must check, since it is the one kind
  // that could otherwise smuggle an unreviewed write into a governed model.

  test('a sql statement must be a single DML write', () => {
    const errs = validatePushRequirements([loaded([{
      name: 'A',
      executor: {kind: 'sql', sql: {statements: ['SELECT * FROM customer']}},
      parameters: [],
    }])]);
    expect(errs.length).toBe(1);
    expect(errs[0]).toContain('starts with \'SELECT\'');
  });

  test('a statement separator is rejected', () => {
    // Each entry is executed on its own, so anything past the ';' would
    // silently not run -- the failure an author is least likely to notice.
    const errs = validatePushRequirements([loaded([{
      name: 'A',
      executor: {
        kind: 'sql',
        sql: {statements: ['DELETE FROM orders; DELETE FROM customer']}
      },
      parameters: [],
    }])]);
    expect(errs.some(e => e.includes('contains \';\''))).toBe(true);
  });

  test('a trailing semicolon is allowed', () => {
    // It separates nothing, so rejecting it would be pedantry rather than a
    // check.
    const errs = validatePushRequirements([loaded([{
      name: 'A',
      executor: {kind: 'sql', sql: {statements: ['DELETE FROM orders;']}},
      parameters: [],
    }])]);
    expect(errs).toEqual([]);
  });

  test('a statement may bind only parameters the action declares', () => {
    // The load-bearing check: it is what lets a runtime bind every value
    // instead of interpolating it, so an argument cannot become SQL.
    const errs = validatePushRequirements([loaded([{
      name: 'A',
      executor: {
        kind: 'sql',
        sql: {statements: ['DELETE FROM orders WHERE id = @orderId']}
      },
      parameters: [{name: 'id', type: 'Integer'}],
    }])]);
    expect(errs.length).toBe(1);
    expect(errs[0]).toContain('binds \'@orderId\'');
  });

  // GoogleSQL reads `@ note` and `` @`note` `` as the parameter `note`.
  test.each<[string, string[]]>([
    ['UPDATE orders SET note = @ note WHERE id = @id', ['binds \'@note\'']],
    ['UPDATE orders SET note = @`note` WHERE id = @id', ['binds \'@note\'']],
    // GoogleSQL matches parameter names without regard to case.
    ['DELETE FROM orders WHERE id = @ID', []],
  ])('reads the parameters of %p as GoogleSQL does', (statement, binds) => {
    const errs = validatePushRequirements([loaded([{
      name: 'A',
      executor: {kind: 'sql', sql: {statements: [statement]}},
      parameters: [{name: 'id', type: 'Integer'}],
    }])]);
    expect(errs).toEqual(binds.map(b => expect.stringContaining(b)));
  });

  // BigQuery reads two parameter names that differ only in case as one name.
  // AlloyDB keeps them apart. A model file that binds no table gives no
  // dialect, and each deployment's check reads its profile's.
  test.each([
    ['BigQuery', 'bigquery.googleapis.com/projects/p/datasets/d/tables/orders',
     ['action \'A\' in model \'m\' (doc) declares parameters \'id\' and ' +
      '\'ID\', which BigQuery and Spanner read as one name. Rename one.']],
    ['AlloyDB',
     'alloydb.googleapis.com/projects/p/locations/us-central1/clusters/c/' +
         'databases/d/schemas/public/tables/orders',
     []],
    ['a model file that binds no table', '', []],
  ])('on %s checks parameter names that differ only in case', (_, source, errors) => {
    const {document, model} = loaded([{
      name: 'A',
      executor: {kind: 'sql', sql: {statements: ['DELETE FROM orders WHERE id = @id']}},
      parameters: [{name: 'id', type: 'Integer'}, {name: 'ID', type: 'String'}],
    }]);
    const entity = {...model.entities[0], authoredSource: source, dataSource: source};
    expect(validatePushRequirements([{
      document,
      model: {...model, entities: [entity], deployments: undefined},
    }])).toEqual(errors);
  });

  // How each table's dialect reads a statement's parameters. SQL Server reads
  // `#staging` as a temporary table, where GoogleSQL would start a comment.
  // MySQL reads a parameter's name only right after the `@`, and matches it
  // exactly.
  test.each<[string, string, string, string, string[], string[]]>([
    ['SQL Server',
     'cloudsql.googleapis.com/projects/p/locations/us-central1/instances/ss/' +
         'databases/shop/schemas/dbo/tables/orders',
     'SQLSERVER', 'UPDATE #staging SET tier = @tier WHERE id = @id', ['id'],
     ["binds '@tier'"]],
    ...[
      ['UPDATE orders SET tier = @ID WHERE id = @id', ['id'], ["binds '@ID'"]],
      ['UPDATE orders SET tier = @ tier WHERE id = @id', ['id'], []],
      ['DELETE FROM orders WHERE id = @id OR id = @ID', ['id', 'ID'], []],
    ].map(([statement, names, errors]) => [
      'MySQL',
      'cloudsql.googleapis.com/projects/p/locations/us-central1/instances/my/' +
          'databases/shop/tables/orders',
      'MYSQL', statement, names, errors,
    ] as [string, string, string, string, string[], string[]]),
  ])('on %s reads the parameters of a statement', (_, source, dialect, statement, names, errors) => {
    const {document, model} = loaded([{
      name: 'A',
      executor: {kind: 'sql', sql: {statements: [statement]}},
      parameters: names.map((name, i) => ({name, type: i ? 'String' : 'Integer'})),
    }]);
    const entity = {
      ...model.entities[0], authoredSource: source, dataSource: source,
      sourceDialect: dialect,
    };
    expect(validatePushRequirements([{
      document,
      model: {...model, entities: [entity], deployments: undefined},
    }])).toEqual(errors.map(e => expect.stringContaining(e)));
  });

  // A model file that binds no table runs its statements through its named
  // profiles, so they are read in each profile's dialect: here AlloyDB, which
  // matches parameter names exactly.
  test('reads the statements of a model file that binds no table as its profiles\' tables do', () => {
    const {document, model} = loaded([{
      name: 'A',
      executor: {kind: 'sql', sql: {statements: ['DELETE FROM orders WHERE id = @ID']}},
      parameters: [{name: 'id', type: 'Integer'}],
    }]);
    const prod = loadProfileFile(
        'name: prod\nentities:\n  - name: customer\n    source: alloydb.googleapis.com/' +
            'projects/p/locations/us-central1/clusters/c/databases/d/schemas/public/' +
            'tables/orders\n',
        'prod');
    expect(validatePushRequirements([{
      document,
      model: {
        ...model,
        entities: [{...model.entities[0], authoredSource: '', dataSource: ''}],
        deployments: undefined,
        profiles: [prod],
      },
    }])).toEqual([expect.stringContaining("binds '@ID'")]);
  });

  test('checks no parameter names of an action without a sql executor', () => {
    expect(validatePushRequirements([loaded([{
      name: 'A',
      executor: {kind: 'mcp', mcp: {server: 's', tool: 't'}},
      parameters: [{name: 'id', type: 'Integer'}, {name: 'ID', type: 'String'}],
    }])])).toEqual([]);
  });

  test('an @ inside a string literal is not read as a binding', () => {
    const errs = validatePushRequirements([loaded([{
      name: 'A',
      executor: {
        kind: 'sql',
        sql: {statements: ['UPDATE customer SET email = \'a@b.com\'']}
      },
      parameters: [],
    }])]);
    expect(errs).toEqual([]);
  });

  test('an @name inside a SQL comment is not read as a binding', () => {
    const errs = validatePushRequirements([loaded([{
      name: 'A',
      executor: {
        kind: 'sql',
        sql: {
          statements: [
            'UPDATE orders SET status = @status -- @note is optional',
            'UPDATE orders SET status = @status /* @note */',
            'UPDATE orders SET status = @status # @note is optional',
            '# @before\rINSERT INTO orders (status) VALUES (@status)',
          ],
        },
      },
      parameters: [{name: 'status', type: 'String'}],
    }])]);
    expect(errs).toEqual([]);
  });

  test('PostgreSQL sources keep # as an operator while skipping nested comments and $$ literals',
       () => {
         const pgSource =
             'alloydb.googleapis.com/projects/p/locations/us-central1/clusters/c/databases/d/schemas/public/tables/orders';
         const pgModel = (statement: string): LoadedModel => ({
           document: 'doc',
           model: {
             version: '0.3.0.dev0/google',
             name: 'm',
             entities: [{
               name: 'orders',
               authoredSource: pgSource,
               dataSource: pgSource,
               keys: ['id'],
               fields: [{
                 name: 'id',
                 type: 'Integer',
                 expression: 'id',
                 dialects: [{dialect: 'ANSI_SQL', expression: 'id'}],
               }],
             }],
             relationships: [],
             metrics: [],
             actions: [{
               name: 'A',
               executor: {kind: 'sql', sql: {statements: [statement]}},
               parameters: [{name: 'id', type: 'Integer'}],
             }],
           },
         });
         expect(validatePushRequirements([pgModel(
                    '/* outer /* inner */ @skip */ UPDATE orders ' +
                    'SET note = $$@raw$$ WHERE id = @id -- @other')]))
             .toEqual([]);
         expect(validatePushRequirements([pgModel(
                    'WITH s AS (SELECT doc #>> \'{k}\' AS k FROM orders) ' +
                    'UPDATE orders SET note = s.k FROM s WHERE id = @id')]))
             .toEqual([]);
         expect(validatePushRequirements([pgModel(
                    'UPDATE orders SET doc = doc #- \'{draft}\' WHERE id = @missing')]))
             .toEqual([expect.stringContaining('binds \'@missing\'')]);
         // When no entity has a source, an AlloyDB deployment target still
         // implies PostgreSQL.
         expect(validatePushRequirements([{
           document: 'doc',
           model: {
             version: '0.3.0.dev0/google',
             name: 'm',
             entities: [{
               name: 'customer',
               abstract: true,
               dataSource: '',
               keys: [],
               fields: [{name: 'c_key', type: 'Integer'}],
             }],
             relationships: [],
             metrics: [],
             deployments: [{
               name: 'pg',
               target: 'alloydb.googleapis.com/projects/p/locations/us-central1/clusters/c/databases/d',
             }],
             actions: [{
               name: 'A',
               executor: {
                 kind: 'sql',
                 sql: {
                   statements: [
                     'UPDATE customer SET doc = doc #- \'{a}\' WHERE c_key = @missing',
                   ],
                 },
               },
               parameters: [],
             }],
           },
         }])).toEqual([expect.stringContaining('binds \'@missing\'')]);
       });

  test(
      'a created row gets its key from the statement, whatever affects says',
      () => {
        // `affects` binds nothing. A statement that keys a new row with SQL the
        // store evaluates passes whatever the action declares it changes, and a
        // statement that binds a name no parameter declares fails either way.
        const supplied = 'INSERT INTO customer (id) VALUES (GENERATE_UUID())';
        const bound = 'INSERT INTO customer (id) VALUES (@who)';
        for (const operation of ['create', 'modify'] as const) {
          expect(validatePushRequirements([loaded([{
            name: 'A',
            executor: {kind: 'sql', sql: {statements: [supplied]}},
            parameters: [],
            affects: [{concept: 'customer', operation}],
          }])]))
              .toEqual([]);

          const errs = validatePushRequirements([loaded([{
            name: 'A',
            executor: {kind: 'sql', sql: {statements: [bound]}},
            parameters: [],
            affects: [{concept: 'customer', operation}],
          }])]);
          expect(errs.length).toBe(1);
          expect(errs[0]).toContain('declares no parameter of that name');
        }
      });

  test('a sql executor of nothing but blanks is a hard error', () => {
    const errs = validatePushRequirements([loaded([{
      name: 'A',
      executor: {kind: 'sql', sql: {statements: ['   ']}},
      parameters: [],
    }])]);
    expect(errs.some(e => e.includes('statements'))).toBe(true);
  });
});

describe('Knowledge Catalog publish/pull round trip', () => {
  const model = loadFixtureModel('ossie03/actions_place_order.yaml');
  const ACTION_ENTRY_TYPE = '/entryTypes/semantic-action';

  test('each action is published as its own semantic-action entry', () => {
    const {entries, warnings} = generateCatalogResources(model, OPTS);
    const entry = entries.find(e => e.entryType.endsWith(ACTION_ENTRY_TYPE))!;
    expect(entry).toBeDefined();
    // The type is custom, so it lives in the DESTINATION project at `global`,
    // where `kcmd init` provisions it -- not under `dataplex-types` with the
    // built-in types the other entries reference.
    expect(entry.entryType)
        .toBe('projects/dest/locations/global/entryTypes/semantic-action');
    // The id is `<model>.actions.<name>`, and the action hangs off the model
    // anchor the way a metric does.
    expect(entry.name)
        .toBe(
            'projects/dest/locations/us/entryGroups/eg/entries/' +
            'sales.actions.PlaceOrder');
    expect(entry.parentEntry).toBe(entries[0].name);
    expect(entry.entrySource?.displayName).toBe('PlaceOrder');
    expect(entry.entrySource?.description)
        .toBe('Create an order for a customer');

    const data = entry.aspects!['dest.global.semantic-action'].data!;
    expect(data.executorKind).toBe('mcp');
    expect(data.mcpTool).toBe('place_order');
    // Only the live executor kind's fields are written.
    expect(data.restEndpoint).toBeUndefined();
    expect(data.parameters).toEqual([
      {
        name: 'customer',
        type: 'Integer',
        concept: 'customer',
        field: 'c_custkey',
        description: 'The customer\'s account number.',
      },
      {
        name: 'quantity',
        type: 'Integer',
        description: 'Number of units to order.',
      },
    ]);
    expect(data.instructions)
        .toBe('Resolve the buyer to a customer before calling.');
    // Author is warned actions are catalog-only.
    expect(warnings.some(w => w.includes('action'))).toBe(true);
  });

  test('the model owns its action entries for delete reconciliation', () => {
    const {ownedPrefixes} = generateCatalogResources(model, OPTS);
    expect(ownedPrefixes).toContain('sales.actions.');
  });

  test('actions with distinct names that share a slug publish distinct IDs ' +
           'and round-trip losslessly',
       () => {
         const {models} = withActions([
           {name: 'Place_Order', executor: MCP},
           {name: 'Place Order', executor: MCP},
         ]);
         expect(validatePushRequirements([{document: 'm.yaml', model: models[0]}]))
             .toEqual([]);
         const first = generateCatalogResources(models[0], OPTS);
         const published = first.entries.filter(
             e => e.entryType.endsWith(ACTION_ENTRY_TYPE));
         expect(published.map(e => e.entrySource?.displayName))
             .toEqual(['Place_Order', 'Place Order']);
         expect(published.map(e => e.name.split('/entries/')[1])).toEqual([
           'm.actions.Place_Order',
           `m.actions.${scopedEntrySlug('Place Order')}`,
         ]);
         expect(first.warnings.some(w => w.includes('duplicates an earlier')))
             .toBe(false);

         const pulled = modelsFromCatalogResources(first.entries);
         expect(pulled.models[0].actions!.map(a => a.name))
             .toEqual(['Place Order', 'Place_Order']);
         const second = generateCatalogResources(pulled.models[0], OPTS);
         const byName = (entries: typeof first.entries) =>
             entries.filter(e => e.entryType.endsWith(ACTION_ENTRY_TYPE))
                 .sort((a, b) => a.name.localeCompare(b.name));
         expect(byName(second.entries)).toEqual(byName(first.entries));
       });

  test('validatePushRequirements rejects actions that still map to one entry ID',
       () => {
         const colliding = scopedEntrySlug('Place Order');
         const {models} = withActions([
           {name: 'Place Order', executor: MCP},
           {name: colliding, executor: MCP},
         ]);
         expect(validatePushRequirements([{document: 'm.yaml', model: models[0]}]))
             .toEqual([
               `action '${colliding}' in model 'm' (m.yaml) maps to the same ` +
               `Knowledge Catalog entry ID 'm.actions.${colliding}' as action ` +
               `'Place Order'. Rename one.`,
             ]);
       });

  test('standalone and projected parameter label and ai_context round-trip ' +
           'through Knowledge Catalog and YAML',
       () => {
         const fieldAi = {
           instructions: 'Use the numeric account identifier.',
           synonyms: ['acct_id', 'account_no'],
           examples: ['Account 42'],
         };
         const {models} = fromDocument({
           version: '0.3.0.dev0/google',
           name: 'sales',
           entities: [{
             name: 'account',
             source: 'bigquery.googleapis.com/projects/p/datasets/d/tables/a',
             primary_key: ['account_id'],
             fields: [{
               name: 'account_id',
               datatype: 'Integer',
               label: 'Account ID',
               description: 'Customer account identifier.',
               ai_context: fieldAi,
               expression: {nonportable_dialects: [{dialect: 'ANSI_SQL', expression: 'account_id'}]},
             }],
           }],
           actions: [{
             name: 'Transfer',
             executor: MCP,
             parameters: [
               {name: 'from_account', concept: 'account', field: 'account_id', description: 'Source account identifier.'},
               {
                 name: 'to_account', concept: 'account', field: 'account_id',
                 label: 'Destination Account', description: 'Target account identifier.',
                 ai_context: {instructions: 'Must differ from source.', synonyms: ['payee'], examples: ['Transfer to account 99']},
               },
               {name: 'blank_label_proj', concept: 'account', field: 'account_id', label: '', description: 'Fallback account identifier.'},
               {
                 name: 'amount', type: 'Decimal', label: 'Transfer Amount', description: 'Amount in USD.',
                 ai_context: {instructions: 'Positive dollar value.', synonyms: ['sum', 'total'], examples: ['Transfer 50.00'], custom: {currency: 'USD'}},
               },
               {name: 'memo', type: 'String', label: '', description: 'Optional note.'},
             ],
           }],
         });
         const first = generateCatalogResources(models[0], OPTS);
         const actionEntry = first.entries.find(
             e => e.entryType.endsWith(ACTION_ENTRY_TYPE))!;
         expect(actionEntry.aspects!['dest.global.semantic-action'].data!.parameters).toEqual([
           {name: 'from_account', type: 'Integer', concept: 'account', field: 'account_id', label: 'Account ID', description: 'Source account identifier.', aiContext: fieldAi},
           {
             name: 'to_account', type: 'Integer', concept: 'account', field: 'account_id',
             label: 'Destination Account', description: 'Target account identifier.',
             aiContext: {instructions: 'Must differ from source.', synonyms: ['payee'], examples: ['Transfer to account 99']},
           },
           {name: 'blank_label_proj', type: 'Integer', concept: 'account', field: 'account_id', label: 'Account ID', description: 'Fallback account identifier.', aiContext: fieldAi},
           {
             name: 'amount', type: 'Decimal', label: 'Transfer Amount', description: 'Amount in USD.',
             aiContext: {instructions: 'Positive dollar value.', synonyms: ['sum', 'total'], examples: ['Transfer 50.00']},
           },
           {name: 'memo', type: 'String', description: 'Optional note.'},
         ]);

         const pulled = modelsFromCatalogResources(first.entries);
         expect(pulled.warnings).toEqual([]);
         const {yaml, warnings: serWarnings} = serializeModel(pulled.models[0]);
         expect(serWarnings).toEqual([]);
         const reloaded = loadModels(yaml).models[0];
         expect(generateCatalogResources(reloaded, OPTS).entries)
             .toEqual(first.entries);
       });

  test('a pull recovers the actions', () => {
    const {entries} = generateCatalogResources(model, OPTS);
    const {models} = modelsFromCatalogResources(entries);
    expect(models[0].actions).toEqual(model.actions);
  });

  test('an action with no executor publishes and pulls back unchanged', () => {
    // The `semantic-action` aspect type does not require `executorKind`: an
    // action no binding performs here is still a declaration, and the catalog
    // is where declarations live.
    const unbound: SemanticModel = structuredClone(model);
    delete unbound.actions![0].executor;

    const {entries} = generateCatalogResources(unbound, OPTS);
    const entry = entries.find(e => e.entryType.endsWith(ACTION_ENTRY_TYPE))!;
    const data = entry.aspects!['dest.global.semantic-action'].data!;
    expect(data.executorKind).toBeUndefined();
    // Everything else the action declares is still published.
    expect(data.parameters).toEqual([
      {
        name: 'customer',
        type: 'Integer',
        concept: 'customer',
        field: 'c_custkey',
        description: 'The customer\'s account number.',
      },
      {
        name: 'quantity',
        type: 'Integer',
        description: 'Number of units to order.',
      },
    ]);

    const {models, warnings} = modelsFromCatalogResources(entries);
    expect(models[0].actions).toEqual(unbound.actions);
    expect(warnings.some(w => w.includes('executor'))).toBe(false);
  });

  test('an entry whose executor names a kind it cannot back is skipped', () => {
    // The other half of the rule above: no kind is a published state, a kind
    // with no coordinates is damage, and damage still degrades itself.
    const {entries} = generateCatalogResources(model, OPTS);
    const entry = entries.find(e => e.entryType.endsWith(ACTION_ENTRY_TYPE))!;
    entry.aspects!['dest.global.semantic-action'].data!.mcpTool = '';

    const {models, warnings} = modelsFromCatalogResources(entries);
    expect(models[0].actions ?? []).toEqual([]);
    expect(
        warnings.some(w => w.includes('no usable') && w.includes('executor')))
        .toBe(true);
  });

  test(
      'a pull missing the projected concept recovers the parameter whole',
      () => {
        // Pull the anchor and the action, but no entity entries. Nothing is
        // re-derived on the way back, so the parameter arrives with its type
        // and its wording intact and still names the field it came from -- the
        // pull is missing the field's own entry, not the parameter's
        // definition.
        const {entries} = generateCatalogResources(model, OPTS);
        const withoutEntities =
            entries.filter(e => !e.entryType.endsWith('/semantic-entity'));
        const {models, warnings} = modelsFromCatalogResources(withoutEntities);
        const params = models[0].actions![0].parameters;
        expect(params.find(p => p.name === 'customer')).toEqual({
          name: 'customer',
          type: 'Integer',
          concept: 'customer',
          field: 'c_custkey',
          description: 'The customer\'s account number.',
        });
        expect(warnings.some(w => w.includes('parameter'))).toBe(false);
      });

  test('a model with no actions publishes no action entry', () => {
    const noActions: SemanticModel = {...model, actions: undefined};
    const {entries} = generateCatalogResources(noActions, OPTS);
    expect(entries.some(e => e.entryType.endsWith(ACTION_ENTRY_TYPE)))
        .toBe(false);
  });
});

// The round trip above covers one MCP action in detail. These cover the shapes
// that differ: the other two executor kinds, an action with no parameters, and
// an action with neither a description nor instructions -- the cases where the
// aspect either takes a different branch or omits fields.
describe('Knowledge Catalog round trip across executor kinds', () => {
  const model = loadFixtureModel('ossie03/actions_executors.yaml');
  const ACTION_ENTRY_TYPE = '/entryTypes/semantic-action';

  function actionEntriesOf(m: SemanticModel) {
    return generateCatalogResources(m, OPTS).entries.filter(
        e => e.entryType.endsWith(ACTION_ENTRY_TYPE));
  }

  test('every action becomes one entry, parented to the model anchor', () => {
    const {entries} = generateCatalogResources(model, OPTS);
    const actions = entries.filter(e => e.entryType.endsWith(ACTION_ENTRY_TYPE));
    expect(actions.map(e => e.name.split('/entries/')[1])).toEqual([
      'commerce.actions.PlaceOrder',
      'commerce.actions.RefundOrder',
      'commerce.actions.CloseBooks',
      'commerce.actions.ReplaceOrder',
    ]);
    for (const e of actions) expect(e.parentEntry).toBe(entries[0].name);
  });

  test('each executor kind writes only its own coordinates', () => {
    const byName = new Map(
        actionEntriesOf(model).map(e => [e.entrySource!.displayName, e]));
    const dataOf = (name: string) =>
        byName.get(name)!.aspects!['dest.global.semantic-action'].data!;

    expect(dataOf('PlaceOrder')).toMatchObject({
      executorKind: 'mcp',
      mcpServer: '//agentregistry.googleapis.com/x/mcpServers/commerce',
      mcpTool: 'place_order',
    });
    expect(dataOf('RefundOrder')).toMatchObject({
      executorKind: 'rest',
      restEndpoint: 'https://commerce.example.com/v1/refunds',
      restMethod: 'POST',
    });
    expect(dataOf('CloseBooks')).toMatchObject({
      executorKind: 'grpc',
      grpcService: 'commerce.v1.Ledger',
      grpcMethod: 'CloseBooks',
    });
    // The one kind whose coordinate is a list, and whose order is part of the
    // meaning: the insert has to reach the store before the delete.
    expect(dataOf('ReplaceOrder')).toMatchObject({
      executorKind: 'sql',
      sqlStatements: [
        'INSERT INTO orders (o_orderkey, o_custkey) VALUES ' +
            '(GENERATE_UUID(), @buyer)',
        'DELETE FROM orders WHERE o_orderkey = @supersedes',
      ],
    });
    // A kind writes nothing belonging to another kind, so the aspect never
    // carries two executors at once.
    for (const [kind, foreign] of [
             [
               'PlaceOrder',
               [
                 'restEndpoint', 'restMethod', 'grpcService', 'grpcMethod',
                 'sqlStatements'
               ]
             ],
             [
               'RefundOrder',
               [
                 'mcpServer', 'mcpTool', 'grpcService', 'grpcMethod',
                 'sqlStatements'
               ]
             ],
             [
               'CloseBooks',
               [
                 'mcpServer', 'mcpTool', 'restEndpoint', 'restMethod',
                 'sqlStatements'
               ]
             ],
             [
               'ReplaceOrder',
               [
                 'mcpServer', 'mcpTool', 'restEndpoint', 'restMethod',
                 'grpcService', 'grpcMethod'
               ]
             ],
    ] as Array<[string, string[]]>) {
      for (const field of foreign) expect(dataOf(kind)[field]).toBeUndefined();
    }
  });

  test('an action with nothing optional omits those fields entirely', () => {
    const closeBooks = actionEntriesOf(model).find(
        e => e.entrySource!.displayName === 'CloseBooks')!;
    // No description, so the entry source carries none, and no instructions.
    expect(closeBooks.entrySource!.description).toBeUndefined();
    const data = closeBooks.aspects!['dest.global.semantic-action'].data!;
    expect(data.instructions).toBeUndefined();
    expect(data.parameters).toEqual([]);
  });

  test('a pull recovers every action unchanged, in name order', () => {
    const {entries} = generateCatalogResources(model, OPTS);
    // Listed in reverse, so pull's order cannot come from the catalog's.
    const {models} = modelsFromCatalogResources([...entries].reverse());
    expect(models[0].actions!.map(a => a.name)).toEqual([
      'CloseBooks', 'PlaceOrder', 'RefundOrder', 'ReplaceOrder',
    ]);
    const byName = (m: SemanticModel) =>
        Object.fromEntries((m.actions ?? []).map(a => [a.name, a]));
    expect(byName(models[0])).toEqual(byName(model));
  });

  test('a second push of the pulled model produces the same entries', () => {
    // Push -> pull -> push has to be a fixed point: if it were not, a pull
    // followed by a push would rewrite entries that nobody edited.
    const first = generateCatalogResources(model, OPTS);
    const {models} = modelsFromCatalogResources(first.entries);
    const second = generateCatalogResources(models[0], OPTS);

    const actionsOf = (entries: typeof first.entries) =>
        entries.filter(e => e.entryType.endsWith(ACTION_ENTRY_TYPE))
            .map(e => [e.name, e.aspects!['dest.global.semantic-action'].data])
            .sort();
    expect(actionsOf(second.entries)).toEqual(actionsOf(first.entries));
  });
});

describe('an action parameter projected from an abstract entity', () => {
  test(
      'publishes with no warning, since the entity has an entry',
      () => {
        const {models} = fromDocument({
          version: '0.3.0.dev0/google',
          name: 'm',
          entities: [
            {
              name: 'party',
              abstract: true,
              fields: [{name: 'partyId', datatype: 'String'}],
            },
            {
              name: 'customer',
              source: 'bigquery.googleapis.com/projects/p/datasets/d/tables/c',
              primary_key: ['id'],
              fields: [{
                name: 'id',
                expression: {
                  nonportable_dialects: [{dialect: 'ANSI_SQL', expression: 'id'}],
                },
              }],
            },
          ],
          actions: [{
            name: 'Notify',
            executor: MCP,
            parameters: [{name: 'who', concept: 'party', field: 'partyId'}],
          }],
        });
        // Resolved against the ontology, which includes abstract entities.
        expect(models[0].actions![0].parameters[0].type).toBe('String');

        expect(generateCatalogResources(models[0], OPTS)
                   .warnings.filter(w => w.includes('parameter \'who\'')))
            .toEqual([]);
      });
});

describe('parameter description, required, and default', () => {
  test(
      'loader parses description, required, and default and round-trips through KC',
      () => {
        const {models} = withActions([{
          name: 'TransferFunds',
          executor: MCP,
          parameters: [
            {
              name: 'source',
              concept: 'customer',
              field: 'id',
              description: 'The account money leaves.'
            },
            {
              name: 'target',
              concept: 'customer',
              field: 'id',
              description: 'The account money enters.'
            },
            {name: 'currency', type: 'String', default: 'USD'},
            {
              name: 'memo',
              type: 'String',
              description: 'Optional note.',
              required: false
            },
          ],
        }]);
        const params = models[0].actions![0].parameters;
        expect(params[0]).toEqual({
          name: 'source',
          type: 'Integer',
          concept: 'customer',
          field: 'id',
          description: 'The account money leaves.',
        });
        expect(params[2]).toEqual({
          name: 'currency',
          type: 'String',
          default: 'USD',
        });
        expect(params[3]).toEqual({
          name: 'memo',
          type: 'String',
          description: 'Optional note.',
          required: false,
        });

        const cat = generateCatalogResources(models[0], OPTS);
        const pulled = modelsFromCatalogResources(cat.entries);
        expect(pulled.models[0].actions![0].parameters).toEqual(params);
      });

  test(
      'validator requires descriptions when multiple parameters share a type',
      () => {
        const missingDesc = withActions([{
          name: 'TransferFunds',
          executor: MCP,
          parameters: [
            {name: 'source', type: 'String'},
            {name: 'target', type: 'String'},
          ],
        }]);
        const errs = validatePushRequirements(
            [{document: 'test.yaml', model: missingDesc.models[0]}]);
        expect(errs.some(
                   e => e.includes('multiple parameters of type \'String\'')))
            .toBe(true);

        const withDesc = withActions([{
          name: 'TransferFunds',
          executor: MCP,
          parameters: [
            {name: 'source', type: 'String', description: 'Origin account.'},
            {
              name: 'target',
              type: 'String',
              description: 'Destination account.'
            },
          ],
        }]);
        expect(validatePushRequirements(
                   [{document: 'test.yaml', model: withDesc.models[0]}]))
            .toEqual([]);
      });

  test('two parameters projecting the SAME field need descriptions', () => {
    // A stronger trigger than a shared scalar type: two parameters that project
    // one field are the same definition twice, and the only thing that can tell
    // a caller which is which is what each one says about itself. The field's
    // own description reaches both, so it cannot.
    const missingDesc = withActions([{
      name: 'TransferFunds',
      executor: MCP,
      parameters: [
        {name: 'source', concept: 'customer', field: 'id'},
        {name: 'target', concept: 'customer', field: 'id'},
      ],
    }]);
    const errs = validatePushRequirements(
        [{document: 'test.yaml', model: missingDesc.models[0]}]);
    expect(errs.some(
               e => e.includes('multiple parameters projected from') &&
                   e.includes('customer.id')))
        .toBe(true);

    const withDesc = withActions([{
      name: 'TransferFunds',
      executor: MCP,
      parameters: [
        {
          name: 'source',
          concept: 'customer',
          field: 'id',
          description: 'Origin account.'
        },
        {
          name: 'target',
          concept: 'customer',
          field: 'id',
          description: 'Destination account.'
        },
      ],
    }]);
    expect(validatePushRequirements(
               [{document: 'test.yaml', model: withDesc.models[0]}]))
        .toEqual([]);
  });

  test('a projected and a declared parameter of one type still collide', () => {
    // What a caller sees is the datatype, so that is what the check keys on.
    // Keying it on the projection instead would let this pair through: the
    // schema offers two integers, one of them says nothing about itself, and
    // there is nothing to tell a caller which number goes where.
    const missingDesc = withActions([{
      name: 'PlaceOrder',
      executor: MCP,
      parameters: [
        {name: 'customer', concept: 'customer', field: 'id'},
        {name: 'quantity', type: 'Integer'},
      ],
    }]);
    const errs = validatePushRequirements(
        [{document: 'test.yaml', model: missingDesc.models[0]}]);
    expect(errs.some(
               e => e.includes('multiple parameters of type \'Integer\'') &&
                   e.includes('parameter \'quantity\' must have')))
        .toBe(true);

    // Describing the one that said nothing settles it; `customer` already
    // inherited a description from the field it projects.
    const withDesc = withActions([{
      name: 'PlaceOrder',
      executor: MCP,
      parameters: [
        {name: 'customer', concept: 'customer', field: 'id'},
        {name: 'quantity', type: 'Integer', description: 'How many.'},
      ],
    }]);
    expect(validatePushRequirements(
               [{document: 'test.yaml', model: withDesc.models[0]}]))
        .toEqual([]);
  });

  test(
      'KC round-trip preserves empty string, null, literal "null", and exact decimal defaults',
      () => {
        const {models} = withActions([{
          name: 'EdgeCases',
          executor: MCP,
          parameters: [
            {name: 'blankStr', type: 'String', default: ''},
            {name: 'nullVal', type: 'String', default: null},
            {name: 'literalNull', type: 'String', default: 'null'},
            {
              name: 'exactDec',
              type: 'Decimal',
              default: '0.1000000000000000055'
            },
            {name: 'largeInt', type: 'Integer', default: '9007199254740993'},
          ],
        }]);
        const cat = generateCatalogResources(models[0], OPTS);
        const pulled = modelsFromCatalogResources(cat.entries);
        expect(pulled.models[0].actions![0].parameters)
            .toEqual(models[0].actions![0].parameters);
      });

  test(
      'validator rejects required: true alongside default and invalid scalar defaults',
      () => {
        const contradictory = withActions([{
          name: 'BadDefault',
          executor: MCP,
          parameters: [
            {name: 'currency', type: 'String', required: true, default: 'USD'},
            {name: 'amount', type: 'Float', default: 'banana'},
          ],
        }]);
        const errs = validatePushRequirements(
            [{document: 'test.yaml', model: contradictory.models[0]}]);
        expect(
            errs.some(e => e.includes('\'required: true\' and a \'default\'')))
            .toBe(true);
        expect(errs.some(e => e.includes('default \'banana\' is invalid')))
            .toBe(true);
      });

  // Temporal scalar defaults: Time has no date or zone, DateTime is strictly
  // civil, and DateTimeTz requires RFC 3339 `Z`/`z` or `±HH:MM` syntax with
  // offsets in -14:00..+14:00 (BigQuery, Spanner, XSD dateTimeStamp) and UTC
  // instants in years 0001..9999.
  test.each<[string, string, string|null]>([
    ['Date', '0001-01-01', null],
    ['Date', '0000-01-01', 'not one'],
    ['Time', '00:00:00', null],
    ['Time', '23:59:59.123456', null],
    ['Time', 'noon', 'not a time of day'],
    ['Time', '25:04:03', 'not a time of day'],
    ['Time', '12:60:00', 'not a time of day'],
    ['Time', '12:00:60', 'not a time of day'],
    ['Time', '12:34:56Z', 'not a time of day'],
    ['Time', '12:34:56+00:00', 'not a time of day'],
    ['Time', '2024-01-01T12:34:56', 'not a time of day'],
    ['Time', '12:34:56.', 'not a time of day'],
    ['DateTime', '2024-01-01T11:12:13', null],
    ['DateTime', '2024-01-01 23:59:59.123456', null],
    ['DateTime', '2026-03-04T10:00:00', null],
    ['DateTime', '0000-01-01T00:00:00', 'not a date and time'],
    ['DateTime', '2024-01-01T25:00:00', 'not a date and time'],
    ['DateTime', '2026-01-10T09:85:00', 'not a date and time'],
    ['DateTime', '2024-01-01T10:00:60', 'not a date and time'],
    ['DateTime', '2024-01-01T10:00:00Z', 'Omit the timezone or use DateTimeTz'],
    ['DateTime', '2024-01-01T10:00:00+02:00', 'Omit the timezone or use DateTimeTz'],
    ['DateTime', '2024-01-01T10:00:00+99:90', 'not a date and time'],
    ['DateTimeTz', '2024-01-01T10:00:00Z', null],
    ['DateTimeTz', '2024-01-01T10:00:00z', null],
    ['DateTimeTz', '2024-01-01T10:00:00+14:00', null],
    ['DateTimeTz', '2024-01-01T10:00:00-14:00', null],
    ['DateTimeTz', '2024-01-01T10:00:00+05:30', null],
    ['DateTimeTz', '0001-01-01T14:00:00+14:00', null],
    ['DateTimeTz', '9999-12-31T09:59:59-14:00', null],
    ['DateTimeTz', '2024-01-01 10:00:00+0530', 'not a timestamp'],
    ['DateTimeTz', '0001-01-01T00:00:00+14:00', 'not a timestamp'],
    ['DateTimeTz', '9999-12-31T23:59:59-14:00', 'not a timestamp'],
    ['DateTimeTz', '9999-12-31T10:00:00-14:00', 'not a timestamp'],
    ['DateTimeTz', '2026-03-04T10:00:00', 'not a timestamp'],
    ['DateTimeTz', '0000-01-01T00:00:00Z', 'not a timestamp'],
    ['DateTimeTz', '2024-01-01T11:12:13+99:90', 'not a timestamp'],
    ['DateTimeTz', '2024-01-01T10:00:00+14:01', 'not a timestamp'],
    ['DateTimeTz', '2024-01-01T10:00:00-14:01', 'not a timestamp'],
    ['DateTimeTz', '2026-01-10T27:00:00Z', 'not a timestamp'],
    ['DateTimeTz', '2026-01-10T09:85:00Z', 'not a timestamp'],
  ])('checks %s default %p', (type, value, wantErr) => {
    const model = withActions([{
      name: 'Reopen', executor: MCP,
      parameters: [{name: 'when', type, default: value}],
    }]);
    const errs = validatePushRequirements([{document: 'test.yaml', model: model.models[0]}]);
    if (wantErr === null) {
      expect(errs).toEqual([]);
    } else {
      expect(errs).toEqual([expect.stringContaining(wantErr)]);
      if (wantErr === 'not a date and time') {
        expect(errs[0]).not.toContain('DateTimeTz');
      }
    }
  });

  // Portable Integer and Decimal defaults stay arbitrary-precision on non-SQL
  // executors (mcp, rest, grpc) even when a BigQuery or Spanner deployment exists.
  test.each<[string, 'bigquery'|'spanner', any]>([
    ['mcp on BigQuery', 'bigquery', MCP],
    ['rest on BigQuery', 'bigquery', {rest: {endpoint: 'https://x/op', method: 'POST'}}],
    ['grpc on Spanner', 'spanner', {grpc: {service: 's.Svc', method: 'Do'}}],
  ])('non-SQL %s executor keeps portable Integer, Decimal, and DateTime defaults', (_, store, executor) => {
    const target = store === 'bigquery' ?
        'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g' :
        'spanner.googleapis.com/projects/p/instances/i/databases/db/graphs/g';
    const {models} = fromDocument({
      version: '0.3.0.dev0/google',
      name: 'm',
      entities: [{
        name: 'customer',
        source: store === 'bigquery' ?
            'bigquery.googleapis.com/projects/p/datasets/d/tables/c' :
            'spanner.googleapis.com/projects/p/instances/i/databases/db/tables/c',
        primary_key: ['id'],
        fields: [{name: 'id', datatype: 'Integer', expression: {nonportable_dialects: [{dialect: 'ANSI_SQL', expression: 'id'}]}}],
      }],
      deployments: [{name: store, target}],
      actions: [{
        name: 'Portable', executor,
        parameters: [
          {name: 'bigInt', type: 'Integer', default: '9223372036854775808'},
          {name: 'bigDec', type: 'Decimal', default: `${'1'}${'0'.repeat(29)}.${'1'.repeat(10)}`},
          {name: 'civil', type: 'DateTime', default: '2024-01-01T10:00:00.1234567890'},
        ],
      }],
    });
    expect(validatePushRequirements([{document: 'test.yaml', model: models[0]}])).toEqual([]);
  });

  // SQL actions deploying to BigQuery or Spanner enforce store type bounds on
  // parameter defaults (both standalone and projected).
  test.each<[string, 'bigquery'|'spanner', any, string|null]>([
    ['INT64 max on BigQuery', 'bigquery', {name: 'n', type: 'Integer', default: '9223372036854775807'}, null],
    ['INT64 +max on BigQuery', 'bigquery', {name: 'n', type: 'Integer', default: '+9223372036854775807'}, null],
    ['INT64 min on Spanner', 'spanner', {name: 'n', type: 'Integer', default: '-9223372036854775808'}, null],
    ['INT64 max+1 on BigQuery', 'bigquery', {name: 'n', type: 'Integer', default: '9223372036854775808'}, 'overflows BigQuery INT64'],
    ['INT64 min-1 on Spanner', 'spanner', {name: 'n', type: 'Integer', default: '-9223372036854775809'}, 'overflows Spanner INT64'],
    ['NUMERIC max on BigQuery', 'bigquery', {name: 'd', type: 'Decimal', default: `${'9'.repeat(29)}.${'9'.repeat(9)}`}, null],
    ['NUMERIC min with leading zeros on Spanner', 'spanner', {name: 'd', type: 'Decimal', default: `-000${'9'.repeat(29)}.${'9'.repeat(9)}`}, null],
    ['NUMERIC 30 whole digits on BigQuery', 'bigquery', {name: 'd', type: 'Decimal', default: `1${'0'.repeat(29)}`}, 'exceeds BigQuery NUMERIC'],
    ['NUMERIC 10 significant fractional digits on Spanner', 'spanner', {name: 'd', type: 'Decimal', default: '0.1234567891'}, 'exceeds Spanner NUMERIC'],
    ['NUMERIC trailing fractional zeros on BigQuery', 'bigquery', {name: 'd', type: 'Decimal', default: '0.1000000000'}, null],
    ['NUMERIC all-zero fractional digits on BigQuery', 'bigquery', {name: 'd', type: 'Decimal', default: '0.0000000000'}, null],
    ['NUMERIC 9 significant fractional digits plus trailing zero on Spanner', 'spanner', {name: 'd', type: 'Decimal', default: '0.1234567890'}, null],
    ['civil DateTime on BigQuery', 'bigquery', {name: 'at', type: 'DateTime', default: '2024-01-01T10:00:00.123456'}, null],
    ['civil DateTime 7 frac digits on BigQuery', 'bigquery', {name: 'at', type: 'DateTime', default: '2024-01-01T10:00:00.1234567'}, 'BigQuery DATETIME allows at most 6'],
    ['Time 6 frac digits on BigQuery', 'bigquery', {name: 't', type: 'Time', default: '23:59:59.123456'}, null],
    ['Time 7 frac digits on BigQuery', 'bigquery', {name: 't', type: 'Time', default: '23:59:59.1234567'}, 'BigQuery TIME allows at most 6'],
    ['Time 9 frac digits on Spanner (bound as STRING)', 'spanner', {name: 't', type: 'Time', default: '23:59:59.123456789'}, null],
    ['DateTimeTz 6 frac digits on BigQuery', 'bigquery', {name: 'tz', type: 'DateTimeTz', default: '2024-01-01T10:00:00.123456Z'}, null],
    ['DateTimeTz 7 frac digits on BigQuery', 'bigquery', {name: 'tz', type: 'DateTimeTz', default: '2024-01-01T10:00:00.1234567Z'}, 'BigQuery TIMESTAMP allows at most 6'],
    ['DateTimeTz 9 frac digits on Spanner', 'spanner', {name: 'tz', type: 'DateTimeTz', default: '2024-01-01T10:00:00.123456789Z'}, null],
    ['DateTimeTz 10 frac digits on Spanner', 'spanner', {name: 'tz', type: 'DateTimeTz', default: '2024-01-01T10:00:00.1234567890Z'}, 'Spanner TIMESTAMP allows at most 9'],
    ['civil DateTime standalone on Spanner', 'spanner', {name: 'at', type: 'DateTime', default: '2024-01-01T10:00:00'}, 'Use DateTimeTz with a timezone offset'],
    ['civil DateTime without default on Spanner', 'spanner', {name: 'at', type: 'DateTime', required: false}, null],
    ['civil DateTime with null default on Spanner', 'spanner', {name: 'at', type: 'DateTime', default: null}, null],
    ['civil DateTime projected on Spanner', 'spanner', {name: 'at', field: 'customer.updated_at', default: '2024-01-01T10:00:00'}, "Change 'customer.updated_at' to DateTimeTz"],
    ['DateTime with timezone on Spanner SQL omits civil advice', 'spanner', {name: 'at', type: 'DateTime', default: '2024-01-01T10:00:00Z'}, 'Use DateTimeTz (Spanner binds DateTime as TIMESTAMP'],
    ['malformed DateTime on Spanner SQL omits civil advice', 'spanner', {name: 'at', type: 'DateTime', default: '2024-01-01T10:00:00+0530'}, 'Use DateTimeTz with a timestamp like 2026-03-04T10:00:00Z'],
    ['projected DateTime with timezone suffix', 'bigquery', {name: 'at', field: 'customer.updated_at', default: '2024-01-01T10:00:00Z'}, "change 'customer.updated_at' to DateTimeTz"],
  ])('SQL action default: %s', (_, store, param, wantErr) => {
    const target = store === 'bigquery' ?
        'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g' :
        'spanner.googleapis.com/projects/p/instances/i/databases/db/graphs/g';
    const {models} = fromDocument({
      version: '0.3.0.dev0/google',
      name: 'm',
      entities: [{
        name: 'customer',
        source: store === 'bigquery' ?
            'bigquery.googleapis.com/projects/p/datasets/d/tables/c' :
            'spanner.googleapis.com/projects/p/instances/i/databases/db/tables/c',
        primary_key: ['id'],
        fields: [
          {name: 'id', datatype: 'Integer', expression: {nonportable_dialects: [{dialect: 'ANSI_SQL', expression: 'id'}]}},
          {name: 'updated_at', datatype: 'DateTime', expression: {nonportable_dialects: [{dialect: 'ANSI_SQL', expression: 'updated_at'}]}},
        ],
      }],
      deployments: [{name: 'default', target}],
      actions: [{
        name: 'Op',
        executor: {sql: {statements: [`UPDATE c SET x = @${param.name} WHERE id = 1`]}},
        parameters: [param],
      }],
    });
    const errs = validatePushRequirements([{document: 'test.yaml', model: models[0]}]);
    expect(errs).toEqual(wantErr ? [expect.stringContaining(wantErr)] : []);
    if (store === 'spanner' && models[0].actions![0].parameters[0].type === 'DateTime' && wantErr) {
      expect(errs[0]).not.toContain('Omit the timezone');
      expect(errs[0]).not.toContain('without a timezone');
    }
  });

  test('projected DateTime advice names the declaring supertype when inherited', () => {
    const baseEntities = [
      {
        name: 'base',
        abstract: true,
        fields: [
          {name: 'id', datatype: 'Integer'},
          {name: 'updated_at', datatype: 'DateTime'},
        ],
      },
      {
        name: 'customer',
        extends: ['base'],
        source: 'spanner.googleapis.com/projects/p/instances/i/databases/db/tables/c',
        primary_key: ['id'],
        fields: [
          {name: 'id', expression: {nonportable_dialects: [{dialect: 'ANSI_SQL', expression: 'id'}]}},
          {name: 'updated_at', expression: {nonportable_dialects: [{dialect: 'ANSI_SQL', expression: 'updated_at'}]}},
        ],
      },
    ];
    for (const [def, want] of [
      ['2024-01-01T10:00:00', "Change 'base.updated_at' to DateTimeTz"],
      ['2024-01-01T10:00:00Z', "Change 'base.updated_at' to DateTimeTz (Spanner binds DateTime as TIMESTAMP"],
      ['2024-01-01T10:00:00+0530', "Change 'base.updated_at' to DateTimeTz with a timestamp like 2026-03-04T10:00:00Z"],
      ['not-a-date', "Change 'base.updated_at' to DateTimeTz with a timestamp like 2026-03-04T10:00:00Z"],
    ] as const) {
      const {models} = fromDocument({
        version: '0.3.0.dev0/google',
        name: 'm',
        entities: baseEntities,
        deployments: [{
          name: 'sp',
          target: 'spanner.googleapis.com/projects/p/instances/i/databases/db/graphs/g',
        }],
        actions: [{
          name: 'Op',
          executor: {sql: {statements: ['UPDATE c SET updated_at = @at WHERE id = 1']}},
          parameters: [{name: 'at', field: 'customer.updated_at', default: def}],
        }],
      });
      const errs = validatePushRequirements([{document: 'test.yaml', model: models[0]}]);
      expect(errs).toEqual([expect.stringContaining(want)]);
      expect(errs[0]).not.toContain('customer.updated_at');
      expect(errs[0]).not.toContain('Omit the timezone');
      expect(errs[0]).not.toContain('without a timezone');
    }
  });
});

describe('a published statement and a run read the verb the same way', () => {
  // Valid DML statements can begin with leading whitespace, comments, or CTEs,
  // or use dialect-specific upsert forms (`INSERT OR UPDATE`). `kcmd push`
  // (`validatePushRequirements`) calls `sqlExecutorErrors` to accept all of
  // these while rejecting non-DML verbs.
  const target =
      'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';

  function withStatement(sql: string): LoadedModel {
    return {
      document: 'doc',
      model: {
        version: '0.3.0.dev0/google',
        name: 'm',
        entities: [{
          name: 'customer',
          dataSource: 'p.d.c',
          keys: ['id'],
          fields: [{
            name: 'id',
            type: 'Integer',
            expression: 'id',
            dialects: [{dialect: 'ANSI_SQL', expression: 'id'}],
          }],
        }],
        relationships: [],
        metrics: [],
        actions: [{
          name: 'A',
          executor: {kind: 'sql', sql: {statements: [sql]}},
          parameters: [],
        }],
        deployments: [{name: 'default', target}],
      },
    };
  }

  test('a leading line comment is publishable', () => {
    expect(validatePushRequirements([
      withStatement('-- put the money back\nUPDATE customer SET id = 1')
    ])).toEqual([]);
  });

  test('a GoogleSQL # comment is publishable', () => {
    // Spanner speaks GoogleSQL, where `#` opens a line comment.
    expect(validatePushRequirements([
      withStatement('# put the money back\nUPDATE customer SET id = 1')
    ])).toEqual([]);
  });

  test('a leading block comment is publishable', () => {
    expect(validatePushRequirements([
      withStatement('/* settled */ DELETE FROM customer')
    ])).toEqual([]);
  });

  test('a CTE ahead of the verb is publishable', () => {
    expect(validatePushRequirements([withStatement(
        'WITH stale AS (SELECT id FROM customer) DELETE FROM customer')]))
        .toEqual([]);
  });

  test('sharing the scanner does not admit MERGE', () => {
    // The scanner reads MERGE so a run can say a MERGE matched nothing.
    // Publishing is governed by SQL_EXECUTOR_VERBS, which does not list it,
    // so widening where the verb is found must not widen which verbs pass.
    const errs =
        validatePushRequirements([withStatement('MERGE INTO customer USING x')]);
    expect(errs.length).toBe(1);
    expect(errs[0]).toContain('starts with \'MERGE\'');
  });

  test('a SELECT is still named, not reported as unreadable', () => {
    // The scanner reads DML verbs only, so it finds nothing in a SELECT. The
    // author wrote a query and can see that they did; answering 'no readable
    // DML verb' would describe their own statement back to them.
    const errs =
        validatePushRequirements([withStatement('SELECT * FROM customer')]);
    expect(errs.length).toBe(1);
    expect(errs[0]).toContain('starts with \'SELECT\'');
  });

  test('a statement with no verb at all reports the absence', () => {
    const errs = validatePushRequirements([withStatement('-- nothing here')]);
    expect(errs.length).toBe(1);
    expect(errs[0]).toContain('has no readable DML verb');
  });
});

describe('a lone projection is not blamed for a duplication', () => {
  const target =
      'bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/g';

  test(
      'one parameter projected from a field, beside a described scalar of the same type',
      () => {
        // The bucket collides by DATATYPE: `account` has no description of its
        // own and `quantity` does, so only `account` is indistinct. It is the
        // only parameter projected from `Account.accountId`, so naming that
        // field sends the author hunting for a second projection to delete.
        const errs = validatePushRequirements([{
          document: 'doc',
          model: {
            version: '0.3.0.dev0/google',
            name: 'm',
            entities: [{
              name: 'Account',
              dataSource: 'p.d.a',
              keys: ['accountId'],
              fields: [{
                name: 'accountId',
                type: 'Integer',
                expression: 'accountId',
                dialects: [{dialect: 'ANSI_SQL', expression: 'accountId'}],
              }],
            }],
            relationships: [],
            metrics: [],
            actions: [{
              name: 'A',
              executor: {kind: 'mcp', mcp: MCP.mcp},
              parameters: [
                {name: 'account', concept: 'Account', field: 'accountId',
                 type: 'Integer'},
                {name: 'quantity', type: 'Integer', description: 'How many.'},
              ],
            }],
            deployments: [{name: 'default', target}],
          },
        }]);
        expect(errs.length).toBe(1);
        expect(errs[0]).toContain('multiple parameters of type \'Integer\'');
        expect(errs[0]).not.toContain('projected from');
      });

  test('two parameters projected from one field still name it', () => {
    // The case the message was written for, which the narrower condition must
    // not cost: both came from the same field, so the field is the fix.
    const errs = validatePushRequirements([{
      document: 'doc',
      model: {
        version: '0.3.0.dev0/google',
        name: 'm',
        entities: [{
          name: 'Account',
          dataSource: 'p.d.a',
          keys: ['accountId'],
          fields: [{
            name: 'accountId',
            type: 'Integer',
            expression: 'accountId',
            dialects: [{dialect: 'ANSI_SQL', expression: 'accountId'}],
          }],
        }],
        relationships: [],
        metrics: [],
        actions: [{
          name: 'A',
          executor: {kind: 'mcp', mcp: MCP.mcp},
          parameters: [
            {name: 'from', concept: 'Account', field: 'accountId',
             type: 'Integer'},
            {name: 'to', concept: 'Account', field: 'accountId',
             type: 'Integer'},
          ],
        }],
        deployments: [{name: 'default', target}],
      },
    }]);
    expect(errs.length).toBe(1);
    expect(errs[0]).toContain(
        'multiple parameters projected from \'Account.accountId\'');
  });
});

describe('docs/semantic-model/actions.md', () => {
  test('Section 1 of docs/semantic-model/actions.md loads, validates, and publishes', () => {
    // Read straight out of the guide rather than copied in here: a duplicate
    // would keep passing while the doc drifted, which is the one failure this
    // test exists to catch.
    const docYaml = yamlFenceFromActionsDoc('## 1. Declare the action');
    const loaded = loadModels(docYaml);
    expect(loaded.warnings).toEqual([]);
    const model = loaded.models[0];
    // The doc writes `source` in the one-key form and `target` in the two-key
    // form, and both have to land as the same projected parameter.
    expect(model.actions![0].parameters).toEqual([
      {
        name: 'source',
        type: 'Integer',
        concept: 'Account',
        field: 'accountId',
        description: 'The account the money leaves.',
      },
      {
        name: 'target',
        type: 'Integer',
        concept: 'Account',
        field: 'accountId',
        description: 'The account the money goes to.',
      },
      {
        name: 'amount',
        type: 'Float',
        description: 'How much money to move.',
      },
    ]);
    expect(validatePushRequirements(
               [{document: 'payments.yaml', model}]))
        .toEqual([]);
    const {warnings: kcWarnings} = generateCatalogResources(model, OPTS);
    expect(kcWarnings.some(w => w.includes('parameter'))).toBe(false);

    // The `sql` profile the guide shows next, applied onto that same model.
    const operationalYaml =
        yamlFenceFromActionsDoc('## Carrying the write as DML');
    const applied = applyProfileFile(model, operationalYaml, 'operational');
    expect('error' in applied).toBe(false);
    if ('error' in applied) return;
    expect(applied.warnings).toEqual([]);
    expect(applied.model.actions![0].executor).toEqual({
      kind: 'sql',
      sql: {
        statements: [
          'UPDATE account SET balance = balance - @amount WHERE account_id = @source',
          'UPDATE account SET balance = balance + @amount WHERE account_id = @target',
          'INSERT INTO transfer (transfer_id, amount, debited_account_id) VALUES (GENERATE_UUID(), @amount, @source)',
        ],
      },
    });
    // `validateProfileCompleteness` is intentionally omitted because the
    // `## Carrying the write as DML` excerpt elides remaining entities and
    // fields (`# ...`).
    expect(validatePushRequirements([
      {document: 'payments.yaml', model: applied.model},
    ])).toEqual([]);
  });

  test('the guide teaches both spellings of a projection, and they agree', () => {
    // Pins the claim under `A projected parameter takes its definition from a
    // field`: the one-key and two-key forms load to the same parameter.
    const docYaml = yamlFenceFromActionsDoc('## 1. Declare the action');
    expect(docYaml).toContain('field: Account.accountId');
    expect(docYaml).toContain('concept: Account');
    const [source, target] =
        loadModels(docYaml).models[0].actions![0].parameters;
    expect([source.concept, source.field, source.type])
        .toEqual([target.concept, target.field, target.type]);
  });
});
