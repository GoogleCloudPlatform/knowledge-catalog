// Tests that push's advice to add a BigQuery text with `kcmd import
// --transpile` names the first error that import would stop on, and that
// following it once that error is fixed clears the advice
// (src/tool/commands.ts, transpileOutcomes, and
// src/libts/semantic/resolve_profiles.ts, transpileAdvice).

import {afterEach, beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {ApiContext} from '../../../src/libts/gcp/context';
import {SpannerClient} from '../../../src/libts/gcp/spanner';
import * as engine from '../../../src/libts/semantic/import_model';
import {ImportCommandOptions, importModel, profiles, skillsGenerate} from '../../../src/tool/commands';

import {pinOssie03} from '../../libts/ossie03';
import {ansi, bqGraph, bqTable, CTX, CUSTOMER, runPush, Scope, SPANNER, SPANNER_CUSTOMER, writeScope} from './harness';

pinOssie03('1');

const snowflake = (text: string) =>
    ({nonportable_dialects: [{dialect: 'SNOWFLAKE', expression: text}]});
const bigquery = (text: string) =>
    ({nonportable_dialects: [{dialect: 'BIGQUERY', expression: text}]});
const ORDERS = {
  name: 'Orders',
  source: bqTable('orders'),
  primary_key: ['id'],
  fields: [{name: 'id', expression: ansi('o_id')}, {name: 'cust', expression: ansi('o_cust')}],
};
const metric = (text: string, entity?: string) =>
    ({metrics: [{name: 'm', ...entity ? {entity} : {}, expression: snowflake(text)}]});
// Customer with field code, whose text import translates, and `more` fields.
const withCode = (...more: object[]) => ({
  ...CUSTOMER,
  fields: [...CUSTOMER.fields, {name: 'code', expression: snowflake('IFF(TRUE, c_key, 0)')},
           ...more],
});
// Profile prod, which binds Customer with `fields` and Orders as the model
// file does, on tables in dataset prod.
const prod = (fields: object[]) => ({
  prod: {
    entities: {
      Customer: {...CUSTOMER, source: bqTable('customer', 'prod'), fields},
      Orders: {...ORDERS, source: bqTable('orders', 'prod')},
    },
  },
});
const MODEL = "in model 'commerce' (commerce)";
const PROFILE = "[commerce.profile.prod.yaml] profile 'prod':";
const COMMAND = "add one with 'kcmd import <file> --input first-party --flavor google " +
    "--transpile'";
// The warning that `subject` has no BigQuery text, with advice that ends with
// `error`.
const warning = (subject: string, error: string) => `Warning: [commerce] ${
    subject}: no 'BIGQUERY' or 'ANSI_SQL' dialect, so a BIGQUERY table cannot run its ` +
    `'SNOWFLAKE' expression; give it one, or ${COMMAND} after fixing this: ${error}`;
// The inline missing-text error on a 0.3.0 field.
const fieldAdvice = (error: string) => `Error: field 'Customer.code' ` +
    `${MODEL} has no expression for BIGQUERY or ANSI_SQL, and the model file binds entity ` +
    `'Customer' to a BIGQUERY source; give it one, or ${COMMAND} after fixing this: ${error}.`;
// A deployed profile binding whose only text reads another entity once translated.
const BINDING_TEXT: Scope = {
  deployments: [{name: 'g', target: bqGraph('g'), profile: 'prod'}],
  entities: [{...CUSTOMER, fields: [...CUSTOMER.fields,
                                    {name: 'code', expression: bigquery('c_code')}]},
             ORDERS],
  profiles: prod([...CUSTOMER.fields,
                  {name: 'code', expression: snowflake('IFF(TRUE, Orders.id, 0)')}]),
};
const BINDING_TEXT_ERROR = `Error: ${PROFILE} field 'Customer.code' has no expression for ` +
    "BIGQUERY or ANSI_SQL, and this profile's sources are BIGQUERY; give it one, or " +
    `${COMMAND} after fixing this: ${PROFILE} field 'Customer.code' references entity 'Orders' ` +
    "in its 'BIGQUERY' expression; a field expression may only read columns of its own entity's table";
const unanchored = (reach: string) => `metric 'm': its expression reaches ${reach}; set ` +
    "'entity' on the metric, or scope its expression to one entity";

let dir = '';
let cwd = '';
beforeEach(() => {
  cwd = process.cwd();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-transpile-advice-'));
  process.chdir(dir);
});
afterEach(() => {
  mock.restore();
  process.chdir(cwd);
  fs.rmSync(dir, {recursive: true, force: true});
});

describe('the advice to add a BigQuery text', () => {
  // [label, the scope, a line push prints, the scope once the error it names
  // is fixed]
  test.each([
    ['a bare column', metric('SUM(IFF(TRUE, key, 0))', 'Customer'),
     warning("metric 'm'", `metric 'm' ${MODEL}: 'key' must be written as 'entity.field'; ` +
             'a metric reads fields, never columns'),
     metric('SUM(IFF(TRUE, Customer.key, 0))', 'Customer')],
    ['an undeclared qualifier', metric('SUM(IFF(TRUE, x.key, 0))', 'Customer'),
     warning("metric 'm'", `metric 'm' ${MODEL}: 'x.key' has qualifier 'x', which is not ` +
             "a declared entity in model 'commerce'; write 'entity.field' starting with a " +
             'declared entity'),
     metric('SUM(IFF(TRUE, Customer.key, 0))', 'Customer')],
    ['an anchor the SQL contradicts',
     {entities: [CUSTOMER, ORDERS], ...metric('SUM(IFF(TRUE, Orders.id, 0))', 'Customer')},
     warning("metric 'm'", `metric 'm' ${MODEL} is anchored to entity 'Customer', but its ` +
             "expression only references 'Orders'; the anchor contradicts the SQL"),
     {entities: [CUSTOMER, ORDERS], ...metric('SUM(IFF(TRUE, Orders.id, 0))', 'Orders')}],
    ['an unanchored metric that reaches no entity', metric('IFF(TRUE, COUNT(*), 0)'),
     warning("metric 'm'", unanchored('no declared entity')),
     metric('IFF(TRUE, COUNT(*), 0)', 'Customer')],
    ['an unanchored metric that reaches two entities',
     {entities: [CUSTOMER, ORDERS],
      ...metric('IFF(TRUE, COUNT(Customer.key) + COUNT(Orders.id), 0)')},
     warning("metric 'm'", unanchored('multiple entities (Customer, Orders)')),
     {entities: [CUSTOMER, ORDERS],
      ...metric('IFF(TRUE, COUNT(Customer.key) + COUNT(Orders.id), 0)', 'Customer')}],
    ['a field another field blocks',
     {deployments: ['g'],
      entities: [withCode({name: 'custom', expression: snowflake('MY_UDF(c_key)')})]},
     fieldAdvice(`field 'Customer.custom' ${MODEL} has no expression ` +
             "for BIGQUERY or ANSI_SQL, and the model file binds entity 'Customer' to a " +
             'BIGQUERY source; give it one'),
     {deployments: ['g'],
      entities: [withCode({name: 'custom', expression: bigquery('c_key')})]}],
    ['the first of two errors',
     {deployments: ['g'],
      entities: [withCode({name: 'custom', expression: snowflake('MY_UDF(c_key)')})],
      ...metric('SUM(IFF(TRUE, key, 0))', 'Customer')},
     fieldAdvice(`field 'Customer.custom' ${MODEL} has no expression ` +
             "for BIGQUERY or ANSI_SQL, and the model file binds entity 'Customer' to a " +
             'BIGQUERY source; give it one'),
     {deployments: ['g'],
      entities: [withCode({name: 'custom', expression: bigquery('c_key')})],
      ...metric('SUM(IFF(TRUE, Customer.key, 0))', 'Customer')}],
    ['a relationship key error',
     {deployments: ['g'],
      entities: [withCode({name: 'c_name', expression: ansi('c_name')}), ORDERS],
      relationships: [{
        name: 'placed', from: 'Orders', to: 'Customer', from_columns: ['cust'],
        to_columns: ['c_name'],
      }]},
     fieldAdvice(`relationship 'placed' ${MODEL}: its to_columns ` +
             `["c_name"] cover no primary or unique key of 'Customer'; join on every ` +
             "field of one of its keys, and declare that key if 'Customer' has none"),
     {deployments: ['g'],
      entities: [withCode({name: 'c_name', expression: ansi('c_name')}), ORDERS],
      relationships: [{
        name: 'placed', from: 'Orders', to: 'Customer', from_columns: ['cust'],
        to_columns: ['key'],
      }]}],
    ['a profile binding\'s own text', BINDING_TEXT, BINDING_TEXT_ERROR,
     {deployments: [{name: 'g', target: bqGraph('g'), profile: 'prod'}],
      entities: [{...CUSTOMER, fields: [...CUSTOMER.fields,
                                        {name: 'code', expression: bigquery('c_code')}]},
                 ORDERS],
      profiles: prod([...CUSTOMER.fields,
                      {name: 'code', expression: snowflake('IFF(TRUE, c_code, 0)')}])}],
    ['profile fields left unbound',
     {entities: [{...CUSTOMER, fields: [...CUSTOMER.fields,
                                        {name: 'note', expression: ansi('c_note')}]},
                 ORDERS],
      ...metric('SUM(IFF(TRUE, Customer.key, 0))', 'Customer'),
      profiles: prod(CUSTOMER.fields)},
     warning("metric 'm'", `${PROFILE} field 'Customer.note' reads column 'c_note' ` +
             "through its model file expression; bind it in 'fields' for this profile, or " +
             "leave it out in 'fields_exclude'"),
     {entities: [{...CUSTOMER, fields: [...CUSTOMER.fields,
                                        {name: 'note', expression: ansi('c_note')}]},
                 ORDERS],
      ...metric('SUM(IFF(TRUE, Customer.key, 0))', 'Customer'),
      profiles: prod([...CUSTOMER.fields, {name: 'note', expression: ansi('c_note')}])}],
  ] as Array<[string, Scope, string, Scope]>)('names %s, and works once it is fixed',
      async (_, scope, line, fixed) => {
        writeScope(dir, scope);
        const first = await runPush({}, {validateOnly: true});
        expect([...first.errors, ...first.warnings]).toContain(line);
        writeScope(dir, fixed);
        expect(await importModel('catalog/EntryGroups/commerce_eg/commerce.yaml',
                                 {flavor: 'google', input: 'first-party', transpile: true}))
            .toBe(0);
        const after = await runPush({}, {validateOnly: true});
        expect(after.code).toBe(0);
        expect([...after.errors, ...after.warnings].join('\n')).not.toContain(COMMAND);
      });

  // A vanilla model file in the entry group, whose relationship description
  // import moves into a GOOGLE block when present, and whose field code has
  // only Snowflake SQL. A profile file sits beside it.
  const VANILLA = 'catalog/EntryGroups/commerce_eg/commerce.yaml';
  const SIBLING = 'catalog/EntryGroups/commerce_eg/commerce.profile.prod.yaml';
  const vanilla = (withDescription = true) => writeScope(dir, {noModel: true, files: {
    'commerce.yaml': `version: "0.3.0.dev0"
name: commerce
datasets:
  - name: Customer
    source: ${bqTable('customer')}
    primary_key: [key]
    fields:
      - {name: key, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: c_key}]}}
      - {name: code, expression: {nonportable_dialects: [{dialect: SNOWFLAKE, expression: 'IFF(TRUE, c_key, 0)'}]}}
  - name: Orders
    source: ${bqTable('orders')}
    primary_key: [id]
    fields:
      - {name: id, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}}
      - {name: cust, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_cust}]}}
relationships:
  - {name: placed, from: Orders, to: Customer, from_columns: [cust], to_columns: [key]${withDescription ? ', description: d' : ''}}
`,
    'commerce.profile.prod.yaml': 'name: prod\n',
  }});
  // A third-party import over its input that stops writes nothing, so its
  // advice names that import with --transpile. One that writes names the
  // import of the file it writes, with the profile files beside it, and adds
  // --input first-party when that file has a GOOGLE block or uses
  // 0.3.0.dev0/google. Each runs the import engine once, and once more for the
  // import its advice suggests.
  const SIBLING_WARNING =
      "Profile file 'commerce.profile.prod.yaml' sits beside 'commerce.yaml', which is a " +
      '0.3.0.dev0 document; sibling profile files are Google-flavor only, and a ' +
      '0.3.0.dev0 model keeps its profiles in its GOOGLE block';
  test.each([
    ['an in-place import a leftover profile file stops', true, {flavor: 'ossie'}, 1, 'dataset',
     "'kcmd import <file> --flavor ossie --transpile'",
     `the import does not write ${SIBLING}, which would stay beside the model; pass --out ` +
         '<path> to write elsewhere, or first remove any the model no longer uses',
     {flavor: 'ossie', transpile: true}],
    ['an import over its input beside a profile file', true, {flavor: 'ossie', out: VANILLA}, 0, 'dataset',
     "'kcmd import <file> --input first-party --flavor ossie --transpile'",
     SIBLING_WARNING,
     {flavor: 'ossie', input: 'first-party', transpile: true, out: VANILLA}],
    ['an import over its input that writes no GOOGLE block', false, {flavor: 'ossie', out: VANILLA}, 0, 'dataset',
     "'kcmd import <file> --flavor ossie --transpile'",
     undefined,
     {flavor: 'ossie', transpile: true, out: VANILLA}],
    ['an import over its input to Google flavor', true, {flavor: 'google', out: VANILLA}, 0, 'entity',
     "'kcmd import <file> --input first-party --flavor google --transpile'",
     "[commerce.profile.prod.yaml] profile 'prod': entity 'Customer' has no source in this profile",
     {flavor: 'google', input: 'first-party', transpile: true, out: VANILLA}],
  ] as Array<[string, boolean, ImportCommandOptions, number, string, string, string|undefined, ImportCommandOptions]>)(
      '%s names the command that works once any blocking error is fixed',
      async (_, withDescription, options, code, word, command, error, suggested) => {
        vanilla(withDescription);
        spyOn(ApiContext, 'default').mockReturnValue(CTX);
        const warnings: string[] = [];
        spyOn(console, 'warn').mockImplementation((...a: unknown[]) => {
          warnings.push(a.join(' '));
        });
        spyOn(console, 'error').mockImplementation(() => {});
        spyOn(console, 'log').mockImplementation(() => {});
        const imports = spyOn(engine, 'importSemanticModelYaml');
        expect(await importModel(VANILLA, options)).toBe(code);
        expect(imports).toHaveBeenCalledTimes(2);
        const afterFixing = error === undefined ? '' : ` after fixing this: ${error}`;
        expect(warnings).toContain(
            `Warning: field 'Customer.code' ${MODEL} has no expression for BIGQUERY or ` +
            `ANSI_SQL, and the model file binds ${word} 'Customer' to a BIGQUERY source; ` +
            `give it one, or add one with ${command}${afterFixing}.`);
        if (!withDescription) {
          expect(fs.readFileSync(path.join(dir, VANILLA), 'utf8')).not.toContain('GOOGLE');
          expect(warnings).toContain(`Warning: ${SIBLING_WARNING}.`);
        }
        if (error !== undefined) fs.rmSync(path.join(dir, SIBLING));
        expect(await importModel(VANILLA, suggested)).toBe(0);
        if (error === undefined) fs.rmSync(path.join(dir, SIBLING));
        mock.restore();
        const after = await runPush({}, {validateOnly: true});
        expect(after.code).toBe(0);
        expect([...after.errors, ...after.warnings].join('\n')).not.toContain('kcmd import');
      });

  // A catalog-only push of a 0.3.0.dev0 vanilla model warns once (no duplicate
  // load warning) with --transpile advice.
  test('warns once with import advice for a 0.3.0.dev0 vanilla model', async () => {
    writeScope(dir, {noModel: true, files: {'commerce.yaml': `version: "0.3.0.dev0"
name: commerce
datasets:
  - name: Customer
    source: ${bqTable('customer')}
    primary_key: [key]
    fields:
      - {name: key, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: c_key}]}}
      - {name: code, expression: {nonportable_dialects: [{dialect: SNOWFLAKE, expression: 'IFF(TRUE, c_key, 0)'}]}}
`}});
    const first = await runPush({}, {validateOnly: true});
    expect(first.code).toBe(0);
    expect(first.errors).toEqual([]);
    const advice = "add one with 'kcmd import <file> --input first-party --flavor ossie --transpile'";
    expect(first.warnings.filter(w => w.includes('Customer.code'))).toEqual([
      "Warning: field 'Customer.code' in model 'commerce' (commerce) has no expression for " +
      `BIGQUERY or ANSI_SQL, and the model file binds dataset 'Customer' to a BIGQUERY source; give it one, or ${advice}.`,
    ]);
    // kcmd profiles does the same, running the import check once.
    const listed = await report(() => profiles({}));
    expect(listed.runs).toBe(1);
    expect(listed.lines.some(l => l.includes('Customer.code') && l.includes(advice))).toBe(true);
  });

  // An in-place third-party import that stops on a deployment target writes
  // nothing over its input, so the import its advice suggests reads the
  // input, and the engine runs once for each.
  test('an in-place import a deployment target stops runs the engine twice', async () => {
    writeScope(dir, {noModel: true, files: {'commerce.yaml': `version: "0.3.0.dev0"
name: commerce
deployments:
  - {name: d, target: bad}
datasets:
  - name: Customer
    source: ${bqTable('customer')}
    primary_key: [key]
    fields:
      - {name: key, expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: c_key}]}}
      - {name: code, expression: {nonportable_dialects: [{dialect: SNOWFLAKE, expression: 'IFF(TRUE, c_key, 0)'}]}}
`}});
    spyOn(ApiContext, 'default').mockReturnValue(CTX);
    const warnings: string[] = [];
    spyOn(console, 'warn').mockImplementation((...a: unknown[]) => {
      warnings.push(a.join(' '));
    });
    spyOn(console, 'error').mockImplementation(() => {});
    const imports = spyOn(engine, 'importSemanticModelYaml');
    expect(await importModel(VANILLA, {flavor: 'google'})).toBe(1);
    expect(imports).toHaveBeenCalledTimes(2);
    expect(warnings).toContainEqual(expect.stringContaining(
        "add one with 'kcmd import <file> --flavor google --transpile' after fixing " +
        "this: Model 'commerce': deployment 'd' targets 'bad'"));
  });

  // Runs `command`, where reading a Spanner database answers `status`. Gives
  // its exit code, the lines it prints and how many times it ran the import
  // engine.
  const report = async (command: () => Promise<number>, status = 200) => {
    mock.restore();
    spyOn(ApiContext, 'default').mockReturnValue(CTX);
    spyOn(SpannerClient.prototype, 'getDatabase').mockResolvedValue(
        {status, result: {databaseDialect: 'GOOGLE_STANDARD_SQL'}} as any);
    const imports = spyOn(engine, 'importSemanticModelYaml');
    const lines: string[] = [];
    for (const stream of ['error', 'warn', 'log'] as const) {
      spyOn(console, stream).mockImplementation((...a: unknown[]) => {
        lines.push(a.join(' '));
      });
    }
    const code = await command();
    const runs = imports.mock.calls.length;
    mock.restore();
    return {code, lines, runs};
  };

  // --print-store reads on past a Spanner database it cannot read, as the
  // import does.
  test.each([
    ['', BINDING_TEXT, 200],
    [' beside a Spanner database it cannot read',
     {...BINDING_TEXT, profiles: {...BINDING_TEXT.profiles, ops: {entities: {
       Customer: {...CUSTOMER, source: SPANNER_CUSTOMER,
                  fields: [...CUSTOMER.fields, {name: 'code', expression: ansi('c_code')}]},
       Orders: {...ORDERS, source: `${SPANNER}/tables/Orders`},
     }}}},
     404],
  ] as Array<[string, Scope, number]>)(
      'names the same error in kcmd profiles --print-store%s', async (_, scope, status) => {
        writeScope(dir, scope);
        const {code, lines} =
            await report(() => profiles({printStore: true, profile: 'prod'}), status);
        expect(code).toBe(1);
        expect(lines).toContain(BINDING_TEXT_ERROR);
      });

  // Only a message about a BigQuery table gives the advice, so a command runs
  // the import only for a model file with a BigQuery table.
  test.each([
    ['runs no import for a model file with no BigQuery table',
     {entities: [{...CUSTOMER, source: SPANNER_CUSTOMER, fields: [{
       name: 'key', expression: {nonportable_dialects: [{dialect: 'SPANNER', expression: 'c_key'}]},
     }]}]},
     0],
    ['runs the import once for a model file with a BigQuery table', {entities: [withCode()]}, 1],
  ] as Array<[string, Scope, number]>)('%s', async (_, scope, runs) => {
    writeScope(dir, scope);
    expect((await report(() => profiles({}))).runs).toBe(runs);
  });

  test('names the same error in skills-generate in a context set', async () => {
    writeScope(dir, {
      deployments: ['g'],
      entities: [withCode({name: 'custom', expression: snowflake('MY_UDF(c_key)')})],
    });
    fs.writeFileSync(path.join(dir, 'catalog.yaml'),
                     'scope: context-set.test-project.us.commerce_eg\n');
    expect((await report(() => skillsGenerate({}))).lines).toContain(
        warning("field 'Customer.code'", `field 'Customer.custom' ${MODEL} has no expression ` +
                "for BIGQUERY or ANSI_SQL, and the model file binds entity 'Customer' to a " +
                'BIGQUERY source; give it one'));
  });
});
