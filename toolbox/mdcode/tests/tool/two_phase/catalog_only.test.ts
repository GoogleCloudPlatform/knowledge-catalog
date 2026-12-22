// Tests for `kcmd push --no-deployment`, which publishes the model to
// Knowledge Catalog and deploys nothing, and for the local checks that refuse
// a scope before any network call (src/tool/commands.ts, checkBeforeWrites).

import {expect, mock, spyOn} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {createSemanticRuntimes} from '../../../src/libts/semantic/runtime/runtime';
import {cloudSqlEntry} from '../../libts/mocks';

import {pinOssie03} from '../../libts/ossie03';
import {ALLOYDB, boundAt, boundTo, bqGraph, bqTable, Case, CTX, CUSTOMER, err, EXPRESSION_KEY, has, kcResult, modelFile, msg, PREPARED, profileFile, pushed, scenarios, Scope, SNOWFLAKE_METRIC, SPANNER, SPANNER_CUSTOMER, spannerGraph, writeScope} from './harness';

pinOssie03('1');

const PROD = boundTo('prod');
const PLAN = ['-- Knowledge Catalog --', 'PLAN LINE'];
// The warning that BigQuery reads field note's ANSI_SQL "c_note" as text,
// after `label`.
const quotedNote = (label: string) => `Warning: ${label}[commerce] field ` +
    `'Customer.note': BigQuery reads "c_note" in its 'ANSI_SQL' expression as ` +
    `text; if you meant a column, give it a 'BIGQUERY' expression that names ` +
    `the column, in backticks if it needs quoting`;
// Customer on `source`, its key field given as `text` in `dialect`.
const keyAt = (source: string, text: string, dialect = 'ANSI_SQL') => ({
  ...CUSTOMER, source,
  fields: [{name: 'key', expression: {nonportable_dialects: [{dialect, expression: text}]}}],
});
// Customer on `source`, with non-key field note given as `text` in `dialect`.
const noteAt = (source: string, text: string, dialect = 'ANSI_SQL') => ({
  ...CUSTOMER, source,
  fields: [...CUSTOMER.fields, {
    name: 'note', expression: {nonportable_dialects: [{dialect, expression: text}]},
  }],
});
// A profile that binds Customer to table customer in dataset `name`.
const noteIn = (name: string, text: string, dialect?: string) =>
    ({entities: {Customer: noteAt(bqTable('customer', name), text, dialect)}});
// Customer on `source`, with field flag in BigQuery SQL only, which reads no
// column, so a profile may leave it as the model file binds it.
const withFlag = (source: string) => ({
  ...CUSTOMER, source,
  fields: [...CUSTOMER.fields, {
    name: 'flag',
    expression: {nonportable_dialects: [{dialect: 'BIGQUERY', expression: 'IF(TRUE, 1, 0)'}]},
  }],
});
const alloyDb = (table: string) => `${ALLOYDB}/schemas/public/tables/${table}`;
// Push's error for field flag on a table of `dialect`.
const flagError = (dialect: string) => err(
    "field 'Customer.flag' in model 'commerce' (commerce) has no expression " +
    `for ${dialect} or ANSI_SQL, and the model file binds entity 'Customer' ` +
    `to ${/^[AEIOU]/.test(dialect) ? 'an' : 'a'} ${dialect} source; give it one.`);

// A catalog preflight that plans one line and gives `result`.
const planned = (result = {}) =>
    ({preflight: {result: kcResult({plan: ['PLAN LINE'], ...result})}});

scenarios('push --no-deployment', [
  {
    name: '--no-deployment passes the catalog a deployment that names a profile file, with that profile attached',
    deployments: [{name: 'g', profile: 'prod'}],
    profiles: {prod: PROD},
    flags: {validateOnly: true},
    code: 0, log: [msg.VALIDATED],
    called: {preflight: 1, sources: 0, query: 0},
    check: r => {
      expect(r.published.deployments?.map(d => [d.name, d.profile]))
          .toEqual([['g', 'prod']]);
      expect(r.published.profiles?.map(p => p.name)).toEqual(['prod']);
    },
  },
  {
    name: '--no-deployment publishes to Knowledge Catalog, printing the preflight\'s warnings, and deploys nothing, also when only the deployment\'s profile gives a join its columns',
    deployments: ['g1', 'g2'],
    // cac gives `profile: true` when --profile is absent.
    flags: {profile: true},
    services: {preflight: {prepared: {...PREPARED, warnings: ['w']}}},
    code: 0,
    events: ['preflight', 'apply'],
    // Push generates each deployment's graph offline, and deploys none.
    calls: ['generate g1', 'generate g2'],
    called: {spanner: 0, sources: 0},
    warnings: ['Warning: w'],
    then: [{
      deployments: [{name: 'g1', profile: 'prod'}],
      entities: [CUSTOMER, {...CUSTOMER, name: 'Order', source: bqTable('o')}],
      relationships: [{name: 'refers', from: 'Order', to: 'Customer'}],
      profiles: {prod: {
        entities: {
          ...PROD.entities,
          Order: {...CUSTOMER, name: 'Order', source: bqTable('o', 'prod')},
        },
        relationships: [
          {name: 'refers', from_columns: ['key'], to_columns: ['key']},
        ],
      }},
      code: 0,
    }],
  },
  {
    // Push translates nothing; kcmd import --transpile does.
    name: 'a vendor-only metric and an ANSI_SQL metric that double-quotes a name reach Knowledge Catalog as written, each with the loader\'s warning',
    metrics: [SNOWFLAKE_METRIC, {
      name: 'quoted_keys', entity: 'Customer',
      expression: {nonportable_dialects: [{dialect: 'ANSI_SQL', expression: 'SUM("key")'}]},
    }],
    flags: {validateOnly: true},
    code: 0,
    warnings: [
      has("metric 'positive_keys': no 'BIGQUERY' or 'ANSI_SQL' dialect, so a BIGQUERY table cannot run its 'SNOWFLAKE' expression"),
      has("metric 'quoted_keys': BigQuery reads \"key\" in its 'ANSI_SQL' expression as text"),
    ],
    then: [{
      // Push checks no model-file metric against a Spanner table's dialect,
      // so the load's warning is the only message.
      entities: [{...CUSTOMER, source: SPANNER_CUSTOMER}],
      metrics: [SNOWFLAKE_METRIC],
      code: 0,
      warnings: [has("metric 'positive_keys': no 'SPANNER' or 'ANSI_SQL' dialect")],
    }, {
      // Push rejects a deployed model-file field its Spanner table cannot run,
      // with no warning beside the error, with and without --no-deployment.
      deployments: [{name: 'sp', target: spannerGraph('g')}],
      entities: [keyAt(SPANNER_CUSTOMER, 'c_key', 'BIGQUERY')], metrics: [],
      code: 1, warnings: [],
    }, {
      deployments: [{name: 'sp', target: spannerGraph('g')}],
      entities: [keyAt(SPANNER_CUSTOMER, 'c_key', 'BIGQUERY')], metrics: [],
      flags: {deployment: undefined, validateOnly: true}, code: 1, warnings: [],
    }, {
      // Push's errors are the only messages about deployed profile ops on
      // Spanner. The one warning is the model file's own.
      deployments: [{name: 'sp', target: spannerGraph('g'), profile: 'ops'}],
      profiles: {ops: {entities: {Customer: keyAt(SPANNER_CUSTOMER, 'c_key', 'SNOWFLAKE')}}},
      metrics: [SNOWFLAKE_METRIC],
      flags: {deployment: undefined, validateOnly: true},
      code: 1,
      errors: [
        has("profile 'ops': field 'Customer.key' has no expression for SPANNER"),
        has("profile 'ops': metric 'positive_keys' has no expression for SPANNER"),
        has("targets Spanner, which has no measures"),
      ],
      warnings: [has('table cannot run its')],
    }],
    check: r => expect(r.published.metrics![0].dialects).toEqual([
      {dialect: 'SNOWFLAKE', expression: 'SUM(IFF(Customer.key > 0, 1, 0))'},
    ]),
  },
  {
    // Profiles that inherit field flag unchanged add no copy of push's error
    // about it, as with no profile files. In 0.3.0, kcmd profiles suppresses
    // the duplicate inherited-field warnings as well.
    name: 'a model-file field its AlloyDB or Spanner table cannot run gets push\'s error once, with no warning for each profile that inherits it',
    deployments: [{name: 'd', target: ALLOYDB}],
    entities: [withFlag(alloyDb('customer'))],
    profiles: {dev: boundAt(alloyDb('customer_dev')), prod: boundAt(alloyDb('customer_prod'))},
    code: 1, errors: [flagError('ALLOYDB')], warnings: [],
    then: [{
      deployments: [{name: 'sp', target: spannerGraph('g')}],
      entities: [withFlag(SPANNER_CUSTOMER)],
      profiles: {prod: boundAt(`${SPANNER}/tables/CustomerProd`)},
      code: 1, errors: [flagError('SPANNER')], warnings: [],
    }],
    report: {code: 1, check: (_, errors, warnings) => {
      expect(warnings).toEqual([]);
      expect(errors.filter(e => e.includes("field 'Customer.flag'"))).toHaveLength(1);
    }},
  },
  {
    // Knowledge Catalog receives every profile file, applied or not.
    name: 'prints the warnings of each profile file once, labelled with its name, whether or not a selected deployment applies it, and none for a profile push rejects',
    deployments: [{name: 'g', profile: 'prod'}, {name: 'h', profile: 'dev'}],
    entities: [noteAt(bqTable('customer'), 'c_note')],
    profiles: {dev: noteIn('dev', 'c_note'), prod: noteIn('prod', '"c_note"')},
    flags: {validateOnly: true},
    code: 0,
    warnings: [quotedNote("profile 'prod': ")],
    then: [{flags: {deployment: 'h', validateOnly: true}, code: 0,
            warnings: [quotedNote("profile 'prod': ")]},
           {flags: {deployment: 'g', validateOnly: true}, code: 0,
            warnings: [quotedNote("profile 'prod': ")]},
           // A GOOGLE block profile's field gets the same warning.
           {google: {profiles: [{name: 'prod', entities: [noteIn('prod', '"c_note"').entities.Customer]}]},
            entities: [noteAt(bqTable('customer'), 'c_note')],
            profiles: {}, flags: {validateOnly: true}, code: 0,
            warnings: [quotedNote("profile 'prod': ")]},
           // Push's error for the Snowflake-only note is prod's only message.
           {profiles: {dev: noteIn('dev', 'c_note'), prod: noteIn('prod', 'c_note', 'SNOWFLAKE')},
            flags: {validateOnly: true}, code: 1, warnings: [],
            rejects: [has("field 'Customer.note' has no expression for BIGQUERY or ANSI_SQL")]}],
    report: {code: 0},
  },
  {
    // Push publishes a profile without its actions, so it prints the
    // warnings of one whose actions do not apply: an action the model file
    // does not declare, an action setting a key a profile may not set, and a
    // model file action with a sql executor.
    name: 'prints the warnings of a profile file whose actions do not apply, and so does the report, beside its not-shown line',
    entities: [noteAt(bqTable('customer'), 'c_note')],
    profiles: {prod: {...noteIn('prod', '"c_note"'), actions: [{name: 'refund', executor: null}]}},
    flags: {validateOnly: true},
    code: 0,
    warnings: [quotedNote("profile 'prod': ")],
    then: [{
      profiles: {prod: {...noteIn('prod', '"c_note"'), actions: [{name: 'refund', description: 'd'}]}},
      flags: {validateOnly: true}, code: 0, warnings: [quotedNote("profile 'prod': ")],
    }, {
      actions: [{
        name: 'refund', parameters: [{name: 'k', type: 'Integer'}],
        executor: {sql: {statements: ['UPDATE customer SET c_key = c_key WHERE c_key = @k']}},
      }],
      flags: {validateOnly: true}, code: 0,
      warnings: [quotedNote("profile 'prod': "), has('1 action(s) published')],
    }],
    report: {code: 0, check: (lines, _, warnings) => {
      expect(lines).toContain("    not shown: [commerce.profile.prod.yaml] profile 'prod': " +
          "action 'refund' is not in the logical model");
      expect(warnings).toContain(
          quotedNote('').replace('Warning: ', "  profile 'prod': warning: "));
    }},
  },
  {
    // The model file binds no table, so only the profiles warn about metric
    // m, deployment d's dev among them.
    name: 'a warning that an applied and an unapplied profile both give prints once for each, under its name',
    deployments: [{name: 'd', profile: 'dev'}],
    entities: [{...CUSTOMER, source: undefined}],
    metrics: [{name: 'm', entity: 'Customer',
               expression: {nonportable_dialects: [{dialect: 'ANSI_SQL', expression: 'COUNT("key")'}]}}],
    profiles: {dev: boundTo('dev'), prod: PROD},
    flags: {deployment: undefined, validateOnly: true},
    code: 0,
    warnings: [has("unbound 'default' profile"), ...['prod', 'dev'].map(p => has(
        `Warning: profile '${p}': [commerce] metric 'm': BigQuery reads "key"`))],
  },
  {
    name: '--validate-only --print prints the catalog plan first',
    flags: {validateOnly: true, print: true},
    services: planned(),
    code: 0, log: [...PLAN, msg.VALIDATED], errors: [], called: {apply: 0},
  },
  {
    name: 'a failed catalog preflight under --print still prints the plan and its warnings',
    flags: {print: true},
    services: planned(
        {success: false, details: 'permission denied', warnings: ['w']}),
    code: 1, log: PLAN, called: {apply: 0},
    errors: [
      'Error pushing semantic model to Knowledge Catalog: permission denied',
    ],
    warnings: ['Warning: w'],
  },
], {flags: {deployment: false}});

// The error the runtime gives when it opens scope `s`.
async function runtimeError(s: Scope): Promise<string|undefined> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-runtime-'));
  spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('a test made a network call'));
  try {
    writeScope(dir, s);
    const opened = await createSemanticRuntimes(
        {path: dir, ctx: CTX, onWarning: () => {}});
    return 'error' in opened ? opened.error : undefined;
  } finally {
    mock.restore();
    fs.rmSync(dir, {recursive: true, force: true});
  }
}
// A refusal whose error is also the runtime's when it opens the scope.
const sameAsRuntime = (c: Case): Case => ({
  ...c,
  check: async r =>
      expect(r.errors).toEqual([`Error: ${await runtimeError(c)}`]),
});

// Action purge, with the sql executor `executor` when it is set.
const purge = (executor?: object) => ({
  name: 'purge', parameters: [{name: 'k', type: 'Integer'}], executor,
});
const ONE_STATEMENT = {sql: {statements: ['STATEMENT']}};
// `text` with its one statement replaced by `lines`, written as is.
const withStatementLines = (text: string, ...lines: string[]) => {
  const [line, indent] = /^( *)- STATEMENT$/m.exec(text)!;
  return text.replace(line, lines.map(l => indent + l).join('\n'));
};
// The model file of `scope` with action purge, whose one statement is written
// as `lines`.
const modelWriting = (lines: string[], scope: Scope = {}) => withStatementLines(
    modelFile({...scope, actions: [purge(ONE_STATEMENT)]}), ...lines);
const COMMENTED = "UPDATE customer SET doc = doc #- '{draft}' WHERE c_key = @k";
// A Cloud SQL for MySQL table, whose dialect push looks up.
const MYSQL_TABLE = 'cloudsql.googleapis.com/projects/test-project/locations/' +
    'us-central1/instances/shop/databases/sales/tables/customer';
// A scope whose model file binds Customer to an AlloyDB table.
const ON_ALLOYDB =
    {entities: [{...CUSTOMER, source: `${ALLOYDB}/schemas/public/tables/customer`}]};
// A model file whose action purge has the description DESCRIPTION, written
// before its one statement.
const DESCRIBED = modelFile({actions: [{
  name: 'purge', description: 'DESCRIPTION', parameters: [{name: 'k', type: 'Integer'}],
  executor: ONE_STATEMENT,
}]});

scenarios('push --no-deployment refuses a scope before any network call', [
  {
    name: '--no-deployment refuses a target a vanilla GOOGLE block lists twice',
    google: {deployments: [{name: 'a', target: bqGraph('g')}, {name: 'b', target: bqGraph('g')}]},
    errors: [has(`deployments 'a' and 'b' target the same resource '${bqGraph('g')}'`)],
  },
  {
    name: '--no-deployment refuses a deployment whose target is in no accepted form',
    deployments: [{name: 'g', target: 'bigquery:graph:test-project.d.g'}],
    errors: [has(
        "deployment 'g' targets 'bigquery:graph:test-project.d.g', which is " +
        'a Knowledge Catalog name')],
  },
  sameAsRuntime({
    name: 'the undeclared-profile message lists GOOGLE block profiles in sorted order',
    google: {
      profiles: ['zeta', 'alpha'].map(name => ({
        name,
        entities: [{name: 'Customer', source: bqTable('customer', name)}],
      })),
      deployments: [{name: 'dev', target: bqGraph('g'), profile: 'prdo'}],
    },
    errors: [err(msg.unknownProfile('dev', 'prdo', ['alpha', 'zeta']))],
  }),
  sameAsRuntime({
    name: 'the declared-profile check runs before the named profiles are checked, and every broken profile file is reported',
    deployments: [{name: 'g', profile: 'prd'}],
    profiles: {
      dev: {version: '0.3.0.dev0/google'},
      prod: {entities: {Customer: EXPRESSION_KEY}},
    },
    errors: [err(msg.unknownProfile('g', 'prd', ['dev', 'prod']))],
    then: [{
      deployments: [{name: 'g', profile: 'prod'}],
      errors: [
        err("[commerce.profile.dev.yaml] profile 'dev' sets 'version'; a " +
            'profile file takes its version from the model file beside it, ' +
            'so remove the line'),
        err("model 'commerce' (commerce) deployment 'g' uses profile 'prod', " +
            "under which key field 'Customer.key' reads 'UPPER(c_key)', which " +
            'is not one column; a graph key or join names table columns, so ' +
            'bind the field to one column.'),
      ],
    }],
  }),
  {
    name: '--no-deployment refuses a model file that does not load',
    entities: [{...CUSTOMER, colour: 'red'}],
    errors: [has('Semantic model load error')],
  },
  {
    name: 'refuses an unquoted action statement with a comment on the same line',
    files: {'commerce.yaml': modelWriting([`- ${COMMENTED}`])},
    errors: [err(
        "action 'purge' in model 'commerce' (commerce) has a sql executor " +
        'whose statement 1 has a comment on the same line, so YAML reads the ' +
        "statement as 'UPDATE customer SET doc = doc'. If the text after ' #' " +
        "is part of the statement, write it as a block scalar with '|'. If it " +
        "is a YAML comment, move it to the '-' column.")],
    then: [{
      files: {'commerce.yaml': modelWriting([
        '- UPDATE customer SET doc = doc WHERE c_key = @k',
        '# a comment on its own line',
        `- "${COMMENTED}" # a note`,
        '- |', `  ${COMMENTED}`,
      ])},
      code: 0,
    }, {
      actions: [purge()],
      files: {'commerce.profile.p.yaml': withStatementLines(
          profileFile('p', {...boundTo('p'), actions: [{name: 'purge', executor: ONE_STATEMENT}]}),
          `- ${COMMENTED}`)},
      errors: [has("(commerce.profile.p.yaml) has a sql executor whose statement 1")],
    }, {
      files: {'commerce.yaml': modelWriting([`- &cut ${COMMENTED}`, '- *cut'])},
      errors: [has('whose statement 1 has a comment'),
               has("whose statement 2, written at '&cut', has a comment")],
    }],
    report: {code: 1, rejects: {'': [pushed()], 'no profiles': []}},
  },
  {
    name: 'refuses an unquoted action statement followed by a comment line indented under it',
    files: {'commerce.yaml': modelWriting(
        ['- UPDATE customer SET doc = doc', "  #- '{draft}' WHERE c_key = @k"])},
    errors: [err(
        "action 'purge' in model 'commerce' (commerce) has a sql executor " +
        'whose statement 1 is followed by a comment line indented under it, ' +
        "so YAML reads the statement as 'UPDATE customer SET doc = doc'. If " +
        'the comment line is part of the statement, write it as a block ' +
        "scalar with '|'. If it is a YAML comment, move it to the '-' column.")],
    then: [{
      files: {'commerce.yaml': modelWriting(
          ['- |', '  UPDATE customer SET doc = doc', "  #- '{draft}' WHERE c_key = @k"])},
      code: 0,
    }, {
      files: {'commerce.yaml': modelWriting([
        '- UPDATE customer SET doc = doc', "#- '{draft}' WHERE c_key = @k",
        '- "DELETE FROM customer WHERE c_key = @k"', '  # a note',
        // YAML counts no tab as indent.
        '- DELETE FROM customer WHERE c_key = @k', '\t# a note',
      ])},
      code: 0,
    }, {
      files: {'commerce.yaml': modelWriting([
        '- &cut UPDATE customer SET doc = doc', '',
        "  #- '{draft}' WHERE c_key = @k", '- *cut',
      ]).replace(/\n/g, '\r\n')},
      errors: [has('statement 1 is followed by a comment line'),
               has("statement 2, written at '&cut', is followed by a comment line")],
    }, {
      // The alias reads the comment line against the list its anchor is in.
      files: {'commerce.yaml': withStatementLines(withStatementLines(
          modelFile({actions: [
            purge(ONE_STATEMENT),
            {...purge({sql: {statements: ['STATEMENT']}}), name: 'archive'},
          ]}),
          '- &kept DELETE FROM customer WHERE c_key = @k', '# reused below'), '[*kept]')},
      code: 0,
    }, {
      // An anchor in a mapping reads a comment line against its key's column.
      files: {'commerce.yaml': withStatementLines(
          DESCRIBED
              .replace('description: DESCRIPTION',
                       "description: &cut UPDATE customer SET doc = doc\n      #- '{draft}' WHERE c_key = @k"),
          '- *cut', '- DELETE FROM customer WHERE c_key = @k')},
      errors: [has(
          "statement 1, written at '&cut', is followed by a comment line indented " +
          "under it, so YAML reads the statement as 'UPDATE customer SET doc = doc'. " +
          "If the comment line is part of the statement, write it as a block scalar " +
          "with '|'. If it is a YAML comment, move it to the column of 'description'.")],
    }, {
      // An anchor before a key does not move the column of the keys.
      files: {'commerce.yaml': withStatementLines(
          DESCRIBED.replace('- name: purge', '- &act name: purge')
              .replace('description: DESCRIPTION',
                       "&d description: &cut UPDATE customer SET doc = doc\n      #- '{draft}' WHERE c_key = @k"),
          '- *cut')},
      errors: [has(
          "statement 1, written at '&cut', is followed by a comment line indented " +
          "under it, so YAML reads the statement as 'UPDATE customer SET doc = doc'. " +
          "If the comment line is part of the statement, write it as a block scalar " +
          "with '|'. If it is a YAML comment, move it to the column of '&d description'.")],
    }, {
      files: {'commerce.yaml': withStatementLines(
          DESCRIBED
              .replace('description: DESCRIPTION',
                       'description: &kept DELETE FROM customer WHERE c_key = @k\n    # a note'),
          '[*kept]')},
      code: 0,
    }],
  },
  {
    name: 'refuses an unquoted action statement in a flow list followed by a comment line',
    files: {'commerce.yaml': modelWriting(
        ['[UPDATE customer SET doc = doc', "  #- '{draft}' WHERE c_key = @k", ']'])},
    errors: [err(
        "action 'purge' in model 'commerce' (commerce) has a sql executor " +
        "whose statement 1 is followed by a comment line before the next ',' " +
        "or ']', so YAML reads the statement as 'UPDATE customer SET doc = " +
        "doc'. If the comment line is part of the statement, write the " +
        "statements as a block list, with this one as a block scalar with " +
        "'|'. If it is a YAML comment, move it after the ',' or ']' that " +
        'follows the statement.')],
    then: [{
      files: {'commerce.yaml': modelWriting(
          ['- |', '  UPDATE customer SET doc = doc', "  #- '{draft}' WHERE c_key = @k"])},
      code: 0,
    }, {
      files: {'commerce.yaml': modelWriting([
        '[UPDATE customer SET doc = doc WHERE c_key = @k, # a note',
        '  DELETE FROM customer WHERE c_key = @k',
        ']  # a note',
      ])},
      code: 0,
    }, {
      files: {'commerce.yaml': modelWriting([`[${COMMENTED}`, ']'])},
      errors: [has(
          "has a comment on the same line, so YAML reads the statement as " +
          "'UPDATE customer SET doc = doc'. If the text after ' #' is part of " +
          'the statement, write the statements as a block list')],
    }, {
      files: {'commerce.yaml': modelWriting(
          ['[UPDATE customer SET doc = doc -- every row?', '  WHERE c_key = @k]'])},
      errors: [has(
          "has '--' on a line YAML joins to the next one, so a SQL comment " +
          'it starts would also cover the lines after it. Write the ' +
          'statements as a block list, with this one as a block scalar with ' +
          "'|', which keeps its line breaks.")],
    }],
  },
  {
    // `--` and `/*` are SQL comment markers everywhere. `#` is one on
    // BigQuery, and an operator on AlloyDB. A marker counts anywhere on a line
    // YAML joins to the next one, inside a string too.
    name: 'refuses a SQL comment marker on a line YAML joins to the next one, as the statement\'s database reads it',
    files: {'commerce.yaml': modelWriting(
        ['- UPDATE customer SET doc = doc -- every row?', '  WHERE c_key = @k'])},
    errors: [err(
        "action 'purge' in model 'commerce' (commerce) has a sql executor " +
        "whose statement 1 has '--' on a line YAML joins to the next one, so " +
        'a SQL comment it starts would also cover the lines after it. ' +
        "Write it as a block scalar with '|', which keeps its line breaks.")],
    then: [{
      files: {'commerce.yaml': modelWriting(
          ['- |', '  UPDATE customer SET doc = doc -- every row?', '  WHERE c_key = @k'])},
      code: 0,
    }, {
      files: {'commerce.yaml': modelWriting([
        '- "UPDATE customer SET doc = doc -- every row?', '  WHERE c_key = @k"',
        "- 'UPDATE customer SET doc = doc -- every row?", "  WHERE c_key = @k'",
        '- >', '  UPDATE customer SET doc = doc /* every row? */', '  WHERE c_key = @k',
        "- UPDATE customer SET note = 'a -- b'", '  WHERE c_key = @k',
        // AlloyDB reads `#` as an operator.
        '- >', "  UPDATE customer SET doc = doc #- '{draft}'", '  WHERE c_key = @k',
        '- UPDATE customer SET doc = doc', '  WHERE c_key = @k -- one row',
        '- >', '  UPDATE customer SET doc = doc', '  WHERE c_key = @k -- one row',
        // The closing quote alone on a line ends no SQL line.
        '- "UPDATE customer SET doc = doc', '  WHERE c_key = @k -- one row', '  "',
        // A '>' block keeps the line break before a blank or more-indented
        // line.
        '- >', '  UPDATE customer SET doc = doc -- every row?', '', '  WHERE c_key = @k',
        '- >', '  UPDATE customer SET doc = doc -- every row?', '    WHERE c_key = @k',
        // The first marker on the line is named.
        '- >', '  UPDATE customer SET doc = doc /* -- */', '  WHERE c_key = @k',
        // A line holding only a no-break space is text, which YAML joins.
        '- >', '  UPDATE customer SET doc = doc -- every row?', '  \u00a0', '  WHERE c_key = @k',
        // A tab after the indent makes a '>' block's first line more
        // indented.
        '- >', '  \tUPDATE customer SET doc = doc -- every row?', '  WHERE c_key = @k',
        // The yaml library joins a double-quoted line that ends in an escaped
        // line break to the line after one blank line.
        '- "UPDATE customer SET doc = doc -- every row?\\', '', '  WHERE c_key = @k"',
        // A line of spaces and a tab sets a '>' block's indent.
        '- >', '  \t', '     UPDATE customer', '  SET doc = doc -- every row?', '  WHERE c_key = @k',
        '- >', '  \t', '    UPDATE customer SET doc = doc -- every row?', '    WHERE c_key = @k',
        // An indentation indicator sets a '>' block's indent.
        '- >2', '     UPDATE customer', '  SET doc = doc -- every row?', '  WHERE c_key = @k',
        '- >1', '  UPDATE customer SET doc = doc -- every row?', '  WHERE c_key = @k',
        // A double-quoted line of blanks and an escaped line break adds no
        // text.
        '- "UPDATE customer SET doc = doc -- every row?', '  \\', '', '', '  WHERE c_key = @k"',
        '- "UPDATE customer SET doc = doc', '  WHERE c_key = @k -- one row', '  \\', '  "',
        // A marker counts as YAML reads it, written as an escape or split by
        // an escaped line break too, and a comment ends at an escaped line
        // break.
        '- "UPDATE customer SET doc = doc \\x2d- every row?', '  WHERE c_key = @k"',
        '- "UPDATE customer SET doc = doc -\\', '  - every row?', '  WHERE c_key = @k"',
        '- "UPDATE customer SET doc = doc -- every row?\\n', '  WHERE c_key = @k"',
        '- "UPDATE customer SET a = 1 /* closed */\\n  , doc = doc -- every row?', '  WHERE c_key = @k"',
        // An escaped private-use character is text.
        '- "UPDATE customer SET doc = doc', '  WHERE c_key = @k -- one row\\ue000 more"',
        // A comment that starts after an escaped line break is on the last line.
        '- "UPDATE customer SET doc = doc WHERE c_key = @k\\', '  -- one row"',
      ], ON_ALLOYDB)},
      errors: [[1, '--'], [2, '--'], [3, '/*'], [4, '--'], [11, '/*'], [12, '--'], [14, '--'], [15, '--'], [17, '--'],
               [21, '--'], [22, '--'], [24, '--']].map(
          ([n, m]) => has(`statement ${n} has '${m}' on a line YAML joins`)),
    }, {
      // An alias is checked at its anchor, which can come before the
      // statements ahead of the alias.
      files: {'commerce.yaml': withStatementLines(
          DESCRIBED.replace(
              'description: DESCRIPTION',
              'description: &cut >\n      UPDATE customer SET doc = doc -- every row?\n' +
                  '      WHERE c_key = @k'),
          '- >', '  DELETE FROM customer -- every row?', '  WHERE c_key = @k', '- *cut')},
      errors: [has("statement 1 has '--' on a line YAML joins"),
               has("statement 2, written at '&cut', has '--' on a line YAML joins")],
    }, {
      // A file with CRLF line breaks reads the same.
      files: {'commerce.yaml': modelWriting([
        '- >2', '     UPDATE customer', '  SET doc = doc -- every row?', '  WHERE c_key = @k',
        '- "UPDATE customer SET doc = doc -- every row?\\', '  \\', '', '', '  WHERE c_key = @k"',
      ]).replace(/\n/g, '\r\n')},
      errors: [has("statement 1 has '--' on a line YAML joins")],
    }, {
      files: {'commerce.yaml': modelWriting([
        '- >', '  UPDATE customer SET doc = doc # every row?', '  WHERE c_key = @k',
        '- UPDATE customer SET doc = doc#every row?', '  WHERE c_key = @k',
        // A YAML comment on a '>' block's header is not part of the statement.
        '- > # a note', '  UPDATE customer SET doc = doc WHERE c_key = @k',
      ], {deployments: ['g']})},
      errors: [1, 2].map(n => has(`statement ${n} has '#' on a line`)),
    }, {
      // A Spanner deployment on a PostgreSQL-dialect database reads '#' as an
      // operator, so push reports the deployment itself.
      services: {getDatabase: {status: 200, result: {databaseDialect: 'POSTGRESQL'}}},
      files: {'commerce.yaml': modelWriting(
          ['- >', "  UPDATE customer SET doc = doc #- '{draft}'", '  WHERE c_key = @k'],
          {
            entities: [{...CUSTOMER, source: SPANNER_CUSTOMER}],
            deployments: [{name: 's', target: spannerGraph('s')}],
          })},
      errors: [has('has the PostgreSQL dialect, and Spanner creates no property graph')],
    }, {
      // The tables give the dialect with no deployment, and a profile's
      // tables, here a Spanner table whose GoogleSQL dialect push looks up,
      // give it for the profile file.
      files: {'commerce.yaml': modelWriting(
          ['- >', '  UPDATE customer SET doc = doc # only draft rows?', '  WHERE c_key = @k'])},
      errors: [has("statement 1 has '#' on a line")],
    }, {
      entities: [{...CUSTOMER, source: undefined}],
      actions: [purge()],
      files: {'commerce.profile.p.yaml': withStatementLines(
          profileFile('p', {...boundAt(SPANNER_CUSTOMER), actions: [{name: 'purge', executor: ONE_STATEMENT}]}),
          '- >', '  UPDATE customer SET doc = doc # only draft rows?', '  WHERE c_key = @k')},
      errors: [has("(commerce.profile.p.yaml) has a sql executor whose statement 1 has '#' on a line")],
    }, {
      // A model file that binds no table runs its statements through its
      // profiles, so it reads them in their dialects too.
      files: {
        'commerce.yaml': modelWriting(
            ['- >', '  UPDATE customer SET doc = doc # only draft rows?', '  WHERE c_key = @k'],
            {entities: [{...CUSTOMER, source: undefined}]}),
        'commerce.profile.p.yaml': profileFile('p', boundTo('p')),
      },
      errors: [has("(commerce) has a sql executor whose statement 1 has '#' on a line")],
    }, {
      // MySQL starts a comment at '#' too, as push reads a Cloud SQL for
      // MySQL table's looked-up dialect.
      services: {lookupEntry: () => cloudSqlEntry('cloudsql-mysql-table')},
      files: {'commerce.yaml': modelWriting(
          ['- >', '  UPDATE customer SET doc = doc # only draft rows?', '  WHERE c_key = @k'],
          {entities: [{...CUSTOMER, source: MYSQL_TABLE}]})},
      errors: [has("statement 1 has '#' on a line")],
    }, {
      // Snowflake starts no comment with '#'.
      services: {lookupEntry: () => ({
        status: 200, result: {fullyQualifiedName: 'snowflake:acme.db.public.c'},
      })},
      files: {'commerce.yaml': modelWriting(
          ['- >', '  UPDATE customer SET doc = doc # only draft rows?', '  WHERE c_key = @k'],
          {entities: [{
            ...CUSTOMER,
            source: 'projects/test-project/locations/us/entryGroups/sf/entries/customer',
          }]})},
      code: 0,
    }, {
      // Profile p deploys to AlloyDB alone.
      deployments: ['g', {name: 'pg', target: ALLOYDB, profile: 'p'}],
      actions: [purge()],
      files: {'commerce.profile.p.yaml': withStatementLines(
          profileFile('p', {
            ...boundAt(`${ALLOYDB}/schemas/public/tables/customer`),
            actions: [{name: 'purge', executor: ONE_STATEMENT}],
          }),
          '- >', "  UPDATE customer SET doc = doc #- '{draft}'", '  WHERE c_key = @k')},
      code: 0,
    }],
  },
], {flags: {deployment: false}, code: 1, noNetwork: true});
