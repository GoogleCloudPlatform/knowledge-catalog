// Unit tests for BigQuery measures on 0.3.0 entity-scoped metrics:
// bare-field operand splicing, measure placement and warnings, BigQuery push
// checks (placement, aggregates, collisions, options, UDFs), golden fixture,
// and KCMD_OSSIE_0_3=0 flag-off parity.

import {beforeAll, describe, expect, test} from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {generatePropertyGraph} from '../../../src/libts/semantic/bigquery';
import {placementProblems} from '../../../src/libts/semantic/expression_checks';
import {parseLoneColumn} from '../../../src/libts/semantic/graph_ddl';
import {loadModels} from '../../../src/libts/semantic/loader';
import {NameLookup} from '../../../src/libts/semantic/names';
import {applyProfile, loadProfileFile, pruneUnavailable, validateProfileCompleteness} from '../../../src/libts/semantic/resolve_profiles';
import {bareFieldsSpliced, columnReferences, measureAggregates} from '../../../src/libts/semantic/sql_expr_utils';
import {loadSqlEngine} from '../../../src/libts/semantic/sql_parser';
import {validateDeployments, validatePushRequirements} from '../../../src/libts/semantic/validate';
import {pinOssie03, withOssie03} from '../ossie03';

pinOssie03('1');
beforeAll(loadSqlEngine);

const FIXTURES = path.join(__dirname, 'fixtures', 'ossie03');
const BQ_TABLE = (t: string) => `bigquery.googleapis.com/projects/acme/datasets/sales/tables/${t}`;
const BQ_GRAPH = (g = 'sales') => `bigquery.googleapis.com/projects/acme/datasets/sales/propertyGraphs/${g}`;

const bq = (e: string) => ({nonportable_dialects: [{dialect: 'BIGQUERY', expression: e}]});
const fld = (name: string, expr = name, extra: Record<string, unknown> = {}) =>
    ({name, expression: {sql: expr, ...bq(expr), ...extra}});
const met = (name: string, bqExpr: string, extra: Record<string, unknown> = {}) =>
    ({name, expression: {sql: 'COUNT(*)', ...bq(bqExpr)}, ...extra});
const ent = (name: string, opts: Record<string, unknown> = {}) => ({
  name, source: BQ_TABLE(name), primary_key: ['id'],
  fields: [fld('id', 'order_id'), fld('amount', 'amount_usd')],
  ...opts,
});

function doc(opts: {flavor?: 'google'|'ossie'; entities?: any[]; metrics?: any[]; deployments?: any[]; relationships?: any[]} = {}) {
  const f = opts.flavor ?? 'google';
  return {
    version: f === 'ossie' ? '0.3.0.dev0' : '0.3.0.dev0/google',
    name: 'sales',
    [f === 'ossie' ? 'datasets' : 'entities']: opts.entities ?? [ent('orders')],
    ...(opts.relationships ? {relationships: opts.relationships} : {}),
    ...(opts.metrics ? {metrics: opts.metrics} : {}),
    ...(opts.deployments ? {deployments: opts.deployments} : {}),
  };
}

const loadOne = (d: Record<string, unknown>) => loadModels(JSON.stringify(d)).models[0];
const gen = (d: Record<string, unknown>) => generatePropertyGraph(loadOne(d));

describe('bareFieldsSpliced', () => {
  const map = new Map<string, string>([
    ['amount', 'amount_usd'],
    ['net', '(a - b)'],
    ['status', 'order_status'],
    ['date', 'order_date'],
    ['day', 'day_num'],
    ['order', 'order_num'],
    ['current_date', 'curr_dt_col'],
    ['pi', 'pi_val'],
    ['session_user', 'user_col'],
    ['true', 'is_true_col'],
  ]);
  const names = new NameLookup([...map.keys()]);
  const splice = (expr: string) => bareFieldsSpliced<string>(
      expr, names, f => ({sql: map.get(f)!}), 'anyCase');

  test.each<[string, string, string]>([
    ['bare field in arithmetic', 'amount * 2', 'amount_usd * 2'],
    ['case-insensitive and backticked field', 'AMOUNT + `Amount`', 'amount_usd + amount_usd'],
    ['compound field wrapped by caller', 'net * 2', '(a - b) * 2'],
    ['non-field bare columns untouched', 'gross * rate', 'gross * rate'],
    ['source.<col> struct path untouched', 'source.amount + source.gross', 'source.amount + source.gross'],
    ['qualified prefix and suffix untouched', 'amount + amount.sub + other.amount', 'amount_usd + amount.sub + other.amount'],
    ['function call name untouched', 'amount(gross) + amount', 'amount(gross) + amount_usd'],
    ['string literal and comment untouched', `CASE WHEN status = 'amount' /* amount */ THEN amount ELSE 0 END`, `CASE WHEN order_status = 'amount' /* amount */ THEN amount_usd ELSE 0 END`],
    ['CAST target type untouched', 'CAST(date AS DATE)', 'CAST(order_date AS DATE)'],
    ['EXTRACT date part untouched', 'EXTRACT(DAY FROM ts) = day', 'EXTRACT(DAY FROM ts) = day_num'],
    ['SAFE.DATE_DIFF date part untouched', 'SAFE.DATE_DIFF(d1, d2, DAY) + day', 'SAFE.DATE_DIFF(d1, d2, DAY) + day_num'],
    ['typed DATE literal untouched', `DATE '2020-01-01' = date`, `DATE '2020-01-01' = order_date`],
    ['STRUCT alias untouched', 'STRUCT(amount AS amount)', 'STRUCT(amount_usd AS amount)'],
    ['backticked STRUCT alias untouched', 'STRUCT(amount AS `amount`)', 'STRUCT(amount_usd AS `amount`)'],
    ['backticked reserved field', '`order` * 2', 'order_num * 2'],
    ['backticked field adjacent to keywords', 'CASE WHEN`order`THEN amount END', 'CASE WHEN order_num THEN amount_usd END'],
    ['niladic CURRENT_DATE untouched beside backticked field', '`current_date` = CURRENT_DATE', 'curr_dt_col = CURRENT_DATE'],
    ['COALESCE splices backticked current_date and keeps bare CURRENT_DATE', 'COALESCE(`current_date`, CURRENT_DATE)', 'COALESCE(curr_dt_col, CURRENT_DATE)'],
    ['STRUCT alias backticked current_date untouched beside bare CURRENT_DATE', 'STRUCT(CURRENT_DATE AS `current_date`)', 'STRUCT(CURRENT_DATE AS `current_date`)'],
    ['unquoted pi and session_user spliced while PI() and SESSION_USER() stay untouched', 'pi * 2 + PI() + COALESCE(session_user, SESSION_USER())', 'pi_val * 2 + PI() + COALESCE(user_col, SESSION_USER())'],
    ['GoogleSQL @`current_date` and @`pi` parameters stay untouched beside bare fields', '`current_date` + @`current_date` + pi + @`pi`', 'curr_dt_col + @`current_date` + pi_val + @`pi`'],
    ['boolean TRUE untouched beside backticked field', '`true` AND TRUE', 'is_true_col AND TRUE'],
    ['multi-byte emoji string literal before field', `CASE WHEN status = '🔥' THEN amount ELSE 0 END`, `CASE WHEN order_status = '🔥' THEN amount_usd ELSE 0 END`],
  ])('%s', (_, expr, expected) => {
    expect(splice(expr)).toEqual({sql: expected});
  });

  test('aborts when resolve aborts for a referenced field', () => {
    const res = bareFieldsSpliced<string[]>(
        'amount + gross', names, f => ({abort: [f]}), 'anyCase');
    expect(res).toEqual({abort: ['amount']});
  });

  test('columnReferences caches default, includePath, and bareGoogleSql modes separately', () => {
    expect(columnReferences('MAX(`current_date`)', 'BIGQUERY')).toEqual([]);
    expect(columnReferences('MAX(`current_date`)', 'BIGQUERY', {bareGoogleSql: true}))
        .toEqual([{name: 'current_date', quotedName: true}]);
    expect(columnReferences('SUM(pi * 2)', 'BIGQUERY')).toEqual([]);
    expect(columnReferences('SUM(pi * 2)', 'BIGQUERY', {bareGoogleSql: true}))
        .toEqual([{name: 'pi'}]);
    expect(columnReferences('orders.addr.city + `current_date`', 'BIGQUERY', {bareGoogleSql: true})?.[0]?.path)
        .toBeUndefined();
    expect(columnReferences('orders.addr.city + `current_date`', 'BIGQUERY', {bareGoogleSql: true, includePath: true})?.[0]?.path)
        .toBe('orders.addr.city');
  });
});

describe('BigQuery golden fixture for 0.3.0 entity-scoped metrics', () => {
  test('matches entity_metrics.bigquery.golden.sql and passes push validation', () => {
    const text = fs.readFileSync(path.join(FIXTURES, 'entity_metrics.yaml'), 'utf8');
    const {models, warnings: loadWarnings} = loadModels(text);
    const model = models[0];
    expect(validatePushRequirements([{document: 'entity_metrics.yaml', model}])).toEqual([]);
    expect(validateDeployments(model, 'entity_metrics.yaml', {})).toEqual([]);

    const {ddl, warnings: genWarnings} = generatePropertyGraph(model);
    const warnings = [...loadWarnings, ...genWarnings];
    const actual = `${ddl}\n-- warnings --\n${
        warnings.length ? warnings.map(w => `-- ${w}`).join('\n') : '-- (none)'}\n`;
    const golden = fs.readFileSync(
        path.join(FIXTURES, 'entity_metrics.bigquery.golden.sql'), 'utf8');
    expect(actual).toBe(golden);
  });
});

describe('BigQuery measure lowering for entity-scoped metrics', () => {
  test.each<[string, any[], string, string[], string]>([
    [
      'lone field reads field SQL column',
      [fld('id', 'order_id'), fld('amount', 'amount_usd')],
      'SUM(amount)',
      ['amount_usd'],
      'MEASURE(SUM(amount_usd)) AS m',
    ],
    [
      'compound operand splices field SQL',
      [fld('id', 'order_id'), fld('amount', 'amount_usd')],
      'SUM(amount * 2)',
      ['amount_usd * 2 AS m_input'],
      'MEASURE(SUM(m_input)) AS m',
    ],
    [
      'compound operand keeps non-field table columns',
      [fld('id', 'order_id'), fld('amount', 'amount_usd')],
      'SUM(gross * rate)',
      ['gross * rate AS m_input'],
      'MEASURE(SUM(m_input)) AS m',
    ],
    [
      'source.<col> in BIGQUERY entry stays a struct path',
      [fld('id', 'order_id'), fld('gross', 'gross_usd')],
      'SUM(source.gross)',
      ['source.gross AS m_input'],
      'MEASURE(SUM(m_input)) AS m',
    ],
    [
      'CASE splices multiple fields and ignores string literals',
      [fld('id', 'order_id'), fld('status', 'order_status'), fld('amount', 'amount_usd')],
      `SUM(CASE WHEN status = 'open' THEN amount ELSE 0 END)`,
      [`CASE WHEN order_status = 'open' THEN amount_usd ELSE 0 END AS m_input`],
      'MEASURE(SUM(m_input)) AS m',
    ],
    [
      'compound field is parenthesized when spliced into arithmetic',
      [fld('id', 'order_id'), {name: 'net', expression: {sql: 'a - b', ...bq('a - b')}}],
      'SUM(net * 2)',
      ['(a - b) * 2 AS m_input'],
      'MEASURE(SUM(m_input)) AS m',
    ],
    [
      'COUNT(*) resolves 0.3.0 primary_key field to its physical column',
      [fld('id', 'order_id')],
      'COUNT(*)',
      ['order_id'],
      'MEASURE(COUNT(order_id)) AS m',
    ],
    [
      'backticked reserved-keyword field resolves in lone and compound operands',
      [fld('id', 'order_id'), fld('order', 'order_num')],
      'SUM(`order`) + SUM(`order` * 2)',
      ['order_num', 'order_num * 2 AS m_input'],
      'MEASURE(SUM(order_num) + SUM(m_input)) AS m',
    ],
    [
      'field bound to bare reserved column quotes column when spliced into compound operand',
      [fld('id', 'order_id'), {name: 'ord', expression: {sql: '"order"', ...bq('order')}}],
      'SUM(ord + 1)',
      ['`order` + 1 AS m_input'],
      'MEASURE(SUM(m_input)) AS m',
    ],
    [
      'backticked niladic datetime field resolves in lone operand',
      [fld('id', 'order_id'), fld('current_date', 'curr_dt_col')],
      'MAX(`current_date`)',
      ['curr_dt_col'],
      'MEASURE(MAX(curr_dt_col)) AS m',
    ],
    [
      'compound operand splices backticked current_date and keeps bare CURRENT_DATE',
      [fld('id', 'order_id'), fld('current_date', 'curr_dt_col')],
      'MAX(COALESCE(`current_date`, CURRENT_DATE))',
      ['COALESCE(curr_dt_col, CURRENT_DATE) AS m_input'],
      'MEASURE(MAX(m_input)) AS m',
    ],
    [
      'compound operand splices unquoted pi and session_user',
      [fld('id', 'order_id'), fld('pi', 'pi_val'), fld('session_user', 'user_col')],
      'SUM(pi * 2) + COUNT(CONCAT(session_user, SESSION_USER()))',
      ['pi_val * 2 AS m_input', 'CONCAT(user_col, SESSION_USER()) AS m_input_2'],
      'MEASURE(SUM(m_input) + COUNT(m_input_2)) AS m',
    ],
    [
      'compound operand keeps @`current_date` parameter intact while splicing backticked field',
      [fld('id', 'order_id'), fld('current_date', 'curr_dt_col')],
      'SUM(`current_date` + @`current_date`)',
      ['curr_dt_col + @`current_date` AS m_input'],
      'MEASURE(SUM(m_input)) AS m',
    ],
  ])('%s', (_, fields, bqExpr, expectedOperands, expectedMeasure) => {
    const {ddl, warnings, elements} = gen(doc({
      entities: [ent('orders', {fields, metrics: [met('m', bqExpr)]})],
    }));
    expect(warnings).toEqual([]);
    for (const op of expectedOperands) expect(ddl).toContain(op);
    expect(elements[0].measures).toEqual([expectedMeasure]);
  });

  test('BIGQUERY entity metrics match quoted fields anyCase while ANSI_SQL fallbacks use exact matching', () => {
    const ansi = (e: string) => ({nonportable_dialects: [{dialect: 'ANSI_SQL', expression: e}]});
    const bqCase = gen(doc({
      entities: [ent('orders', {metrics: [
        met('lone_bq', 'SUM(`AMOUNT`)'),
        met('expr_bq', 'SUM(`AMOUNT` * 2)'),
      ]})],
    }));
    expect(bqCase.warnings).toEqual([]);
    expect(bqCase.ddl).toContain('amount_usd * 2 AS expr_bq_input');
    expect(bqCase.elements[0].measures).toEqual([
      'MEASURE(SUM(amount_usd)) AS lone_bq',
      'MEASURE(SUM(expr_bq_input)) AS expr_bq',
    ]);

    const ansiCase = gen(doc({
      entities: [ent('orders', {
        fields: [fld('id', 'order_id'), fld('amount', 'amount_usd'), fld('Current_Date', 'curr_dt_col')],
        metrics: [
          {name: 'lone_ansi', expression: {sql: 'COUNT(*)', ...ansi('SUM(`AMOUNT`)')}},
          {name: 'expr_ansi', expression: {sql: 'COUNT(*)', ...ansi('SUM(`AMOUNT` * 2)')}},
          {name: 'nil_ansi', expression: {sql: 'COUNT(*)', ...ansi('MAX(`current_date`)')}},
          {name: 'nil_paren_ansi', expression: {sql: 'COUNT(*)', ...ansi('MAX((`current_date`))')}},
          met('nil_paren_bq', 'MAX((`current_date`))'),
        ],
      })],
    }));
    expect(ansiCase.warnings).toEqual([]);
    expect(ansiCase.ddl).toContain('`AMOUNT` AS lone_ansi_input');
    expect(ansiCase.ddl).toContain('`AMOUNT` * 2 AS expr_ansi_input');
    expect(ansiCase.ddl).toContain('`current_date` AS nil_ansi_input');
    expect(ansiCase.elements[0].measures).toEqual([
      'MEASURE(SUM(lone_ansi_input)) AS lone_ansi',
      'MEASURE(SUM(expr_ansi_input)) AS expr_ansi',
      'MEASURE(MAX(nil_ansi_input)) AS nil_ansi',
      'MEASURE(MAX(nil_ansi_input)) AS nil_paren_ansi',
      'MEASURE(MAX(curr_dt_col)) AS nil_paren_bq',
    ]);
    expect(parseLoneColumn('(`current_date`)')).toEqual({name: 'current_date', raw: '`current_date`'});
    expect(parseLoneColumn('(amount)')).toEqual({name: 'amount'});
  });

  test('resolves inherited fields, vanilla quoted keys, OPTIONS, and graphNames collision avoidance', () => {
    const inheritedModel = loadOne(doc({
      deployments: [{name: 'bq', target: BQ_GRAPH()}],
      entities: [
        {name: 'base', abstract: true, fields: [{name: 'amount', description: 'Order amount'}]},
        ent('orders', {
          extends: ['base'],
          fields: [fld('id', 'order_id'), fld('amount', 'amount_usd')],
          metrics: [met('rev', 'SUM(amount * 2)', {
            description: 'Doubled revenue',
            ai_context: {synonyms: ['gross_rev'], instructions: 'Use net'},
          })],
        }),
      ],
    }));
    expect(validatePushRequirements([{document: 'sales.yaml', model: inheritedModel}])).toEqual([]);
    const inherited = generatePropertyGraph(inheritedModel);
    expect(inherited.warnings).toEqual([]);
    expect(inherited.ddl).toContain('amount_usd * 2 AS rev_input');
    expect(inherited.elements[0].measures).toEqual([
      'MEASURE(SUM(rev_input)) AS rev OPTIONS(description="Doubled revenue", synonyms=["gross_rev"], extensions=[("instructions", "Use net")])',
    ]);

    const vanilla = gen(doc({
      flavor: 'ossie',
      entities: [{
        name: 'orders', source: BQ_TABLE('orders'), primary_key: ['"ID"'],
        fields: [fld('id', 'order_id')],
        metrics: [met('cnt', 'COUNT(*)')],
      }],
    }));
    expect(vanilla.warnings).toEqual([]);
    expect(vanilla.elements[0].measures).toEqual(['MEASURE(COUNT(order_id)) AS cnt']);

    // Entity-scoped metric name `gross` on customers reserves that name in graphNames
    // so orders's operand exposing column `gross` synthesizes an input alias instead.
    const reserved = gen(doc({
      entities: [
        ent('orders', {metrics: [met('total_g', 'SUM(gross)')]}),
        ent('customers', {metrics: [met('gross', 'COUNT(id)')]}),
      ],
      relationships: [{name: 'o_c', from: 'orders', to: 'customers', from_columns: ['id'], to_columns: ['id']}],
    }));
    expect(reserved.warnings).toEqual([]);
    expect(reserved.ddl).toContain('gross AS total_g_input');
    expect(reserved.elements[0].measures).toEqual(['MEASURE(SUM(total_g_input)) AS total_g']);
  });

  test('skips unplaceable, missing-SQL, bad-aggregate, and colliding entity-scoped metrics with qualified warnings', () => {
    const snowField = {name: 'net', expression: {nonportable_dialects: [{dialect: 'SNOWFLAKE', expression: 'net_sf'}]}};
    const snowNow = {name: 'now', expression: {nonportable_dialects: [{dialect: 'SNOWFLAKE', expression: 'now_sf'}]}};
    const {warnings, elements} = gen(doc({
      entities: [
        {name: 'abs_e', abstract: true, fields: [{name: 'id'}], metrics: [met('m_abs', 'COUNT(*)')]},
        {name: 'parent_e', source: BQ_TABLE('parent_e'), primary_key: ['id'], fields: [fld('id')], metrics: [met('m_par', 'COUNT(*)')]},
        {name: 'keyless_e', source: BQ_TABLE('keyless_e'), fields: [fld('id')], metrics: [met('m_key', 'COUNT(*)')]},
        ent('orders', {
          extends: ['parent_e'],
          fields: [fld('id', 'order_id'), fld('amount', 'amount_usd'), snowField, snowNow],
          metrics: [
            {name: 'sql_only', expression: {sql: 'SUM(amount)'}},
            met('bad_agg', 'AGG(source.rev)'),
            met('reads_snow_lone', 'SUM(net)'),
            met('reads_snow_expr', 'SUM(net * 2)'),
            met('reads_snow_now', 'SUM(now * 2)'),
            met('out_curdate', 'SUM(amount) + `current_date`'),
            met('out_sessuser', 'COUNT(id) + session_user'),
            met('amount', 'SUM(id)'),
            met('shared', 'SUM(amount)'),
          ],
        }),
        ent('customers', {
          fields: [fld('id', 'cust_id')],
          metrics: [met('SHARED', 'COUNT(id)')],
        }),
      ],
      relationships: [{name: 'o_c', from: 'orders', to: 'customers', from_columns: ['id'], to_columns: ['id']}],
    }));
    const text = warnings.join('\n');
    expect(text).toContain("metric 'abs_e.m_abs' targets entity 'abs_e', which is abstract");
    expect(text).toContain("metric 'parent_e.m_par' targets entity 'parent_e', which is not a leaf type");
    expect(text).toContain("metric 'keyless_e.m_key' targets entity 'keyless_e', which has no KEY");
    expect(text).toContain("metric 'orders.sql_only' has no 'BIGQUERY' or 'ANSI_SQL' expression; skipped");
    expect(text).toContain("metric 'orders.bad_agg' expression 'AGG(source.rev)' cannot be a measure: it holds no aggregate");
    expect(text).toContain("metric 'orders.reads_snow_lone' aggregates field 'net', which has no 'BIGQUERY' or 'ANSI_SQL' expression");
    expect(text).toContain("metric 'orders.reads_snow_expr' reads field 'net', which has no 'BIGQUERY' or 'ANSI_SQL' expression");
    expect(text).toContain("metric 'orders.reads_snow_now' reads field 'now', which has no 'BIGQUERY' or 'ANSI_SQL' expression");
    expect(text).toContain("metric 'orders.out_curdate' expression 'SUM(amount) + `current_date`' cannot be a measure: it reads field 'current_date' outside an aggregate");
    expect(text).toContain("metric 'orders.out_sessuser' expression 'COUNT(id) + session_user' cannot be a measure: it reads field 'session_user' outside an aggregate");
    expect(text).toContain("metric 'orders.amount' collides with an existing property of entity 'orders'");
    expect(text).toContain("metric 'customers.SHARED' collides with existing measure 'orders.shared' in the graph");
    expect(elements.find(e => e.name === 'orders')!.measures).toEqual(['MEASURE(SUM(amount_usd)) AS shared']);
    expect(elements.find(e => e.name === 'customers')!.measures).toEqual([]);
  });
});

describe('BigQuery push checks for 0.3.0 entity-scoped metrics', () => {
  const bqDep = [{name: 'bq', target: BQ_GRAPH()}];

  test('placementProblems refuses sql-only and vendor-only entity metrics with --transpile advice, withholds advice on shadowed source.<col>, and skips AGG(source.m)', () => {
    const cmd = "add one with 'kcmd import <file> --input first-party --flavor google --transpile'";
    const sqlOnly = loadOne(doc({
      deployments: bqDep,
      entities: [ent('orders', {metrics: [
        {name: 'only_sql', expression: {sql: 'SUM(amount)'}},
        {name: 'only_sf', expression: {sql: 'SUM(amount)', nonportable_dialects: [{dialect: 'SNOWFLAKE', expression: 'SUM(amount)'}]}},
        {name: 'shadowed_src', expression: {sql: 'SUM(source.amount)'}},
        {name: 'unshadowed_src', expression: {sql: 'SUM(source.gross)'}},
        {name: 'src_agg', expression: {sql: 'AGG(source.revenue)'}},
        met('ok_bq', 'SUM(amount)'),
      ]})],
    }));
    const pushErrs = validatePushRequirements([{document: 'sales.yaml', model: sqlOnly}]);
    expect(pushErrs).toEqual([
      `metric 'orders.only_sql' in model 'sales' (sales.yaml) targets a BigQuery graph with only a 'sql' expression; supply a 'BIGQUERY' or 'ANSI_SQL' expression, or ${cmd}.`,
      `metric 'orders.only_sf' in model 'sales' (sales.yaml) targets a BigQuery graph with only a 'SNOWFLAKE' expression; supply a 'BIGQUERY' or 'ANSI_SQL' expression, or ${cmd}.`,
      "metric 'orders.shadowed_src' in model 'sales' (sales.yaml) targets a BigQuery graph with only a 'sql' expression; supply a 'BIGQUERY' or 'ANSI_SQL' expression.",
      `metric 'orders.unshadowed_src' in model 'sales' (sales.yaml) targets a BigQuery graph with only a 'sql' expression; supply a 'BIGQUERY' or 'ANSI_SQL' expression, or ${cmd}.`,
    ]);
    // A sibling profile shadowing `source.gross` suppresses `--transpile` advice via `load.siblingProfiles`.
    const withGross = loadOne(doc({
      deployments: bqDep,
      entities: [ent('orders', {
        fields: [fld('id', 'o_id'), fld('amount', 'amount_usd'), fld('gross', 'gross')],
        metrics: [{name: 'raw_gross', expression: {sql: 'SUM(source.gross)'}}],
      })],
    }));
    const shadowProf = loadProfileFile(
        `name: prod\nentities:\n  - name: orders\n    source: ${BQ_TABLE('orders_prod')}\n    fields:\n      - name: id\n        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}\n      - name: amount\n        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: amount_usd}]}\n      - name: gross\n        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: gross_usd}]}\n`,
        'prod');
    expect(validatePushRequirements([{document: 'sales.yaml', model: withGross}], {
      load: {siblingProfiles: new Map([['sales.yaml', [shadowProf]]])},
    })).toEqual([
      "metric 'orders.raw_gross' in model 'sales' (sales.yaml) targets a BigQuery graph with only a 'sql' expression; supply a 'BIGQUERY' or 'ANSI_SQL' expression.",
    ]);
    // AGG(source.revenue) is refused once by validateDeployments, not duplicated by placementProblems.
    const depErrs = validateDeployments(sqlOnly, 'sales.yaml', {});
    expect(depErrs).toEqual([
      "model 'sales' (sales.yaml) deployment 'bq' targets BigQuery, where metric 'orders.src_agg' calls AGG(source.revenue); every kcmd source is a table, which has no measures, so a graph deployment cannot run it.",
    ]);
    expect(placementProblems(
        sqlOnly, 'sales.yaml',
        new Set(['orders.only_sql', 'orders.only_sf', 'orders.shadowed_src', 'orders.unshadowed_src']))).toEqual([]);
  });

  test('bigQueryMeasure refuses AGG(source.revenue), unsupported aggregates, and niladic-named bare fields outside aggregates', () => {
    const model = loadOne(doc({
      deployments: bqDep,
      entities: [ent('orders', {metrics: [
        {name: 'bq_agg', expression: bq('AGG(source.revenue)')},
        met('bad_fn', 'COUNTIF(amount > 0)'),
        met('outside', 'SUM(amount) + id'),
        met('outside_cd', 'SUM(amount) + `current_date`'),
        met('outside_su', 'COUNT(id) + session_user'),
        met('ok_curdate', 'SUM(amount) + CURRENT_DATE'),
        met('ok_curdate_param', 'SUM(amount) + CURRENT_DATE + @`current_date`'),
        met('ok_sessfn', 'COUNT(id) + SESSION_USER()'),
      ]})],
    }));
    expect('aggregates' in measureAggregates('SUM(amount) + CURRENT_DATE + @`current_date`', 'BIGQUERY', true)).toBe(true);
    const errs = validateDeployments(model, 'sales.yaml', {});
    expect(errs).toEqual([
      "model 'sales' (sales.yaml) deployment 'bq' targets BigQuery, where metric 'orders.bq_agg' cannot be a measure: it holds no aggregate (SUM, AVG, COUNT, MIN, MAX).",
      "model 'sales' (sales.yaml) deployment 'bq' targets BigQuery, where metric 'orders.bad_fn' cannot be a measure: it uses COUNTIF, which BigQuery does not allow in a measure (SUM, AVG, COUNT, MIN, MAX).",
      "model 'sales' (sales.yaml) deployment 'bq' targets BigQuery, where metric 'orders.outside' cannot be a measure: it reads field 'id' outside an aggregate.",
      "model 'sales' (sales.yaml) deployment 'bq' targets BigQuery, where metric 'orders.outside_cd' cannot be a measure: it reads field 'current_date' outside an aggregate.",
      "model 'sales' (sales.yaml) deployment 'bq' targets BigQuery, where metric 'orders.outside_su' cannot be a measure: it reads field 'session_user' outside an aggregate.",
    ]);
  });

  test('fields_exclude prunes BIGQUERY/ANSI_SQL entity metrics reading pi and backticked current_date while keeping bare CURRENT_DATE and sourceless ANSI_SQL SESSION_USER', () => {
    const ansi = (e: string) => ({nonportable_dialects: [{dialect: 'ANSI_SQL', expression: e}]});
    const model = loadOne(doc({
      entities: [ent('orders', {
        fields: [fld('id', 'order_id'), fld('pi', 'pi_val'), fld('current_date', 'curr_dt_col')],
        metrics: [
          {name: 'sum_pi', expression: bq('SUM(pi * 2)')},
          {name: 'sum_pi_ansi', expression: ansi('SUM(pi * 2)')},
          {name: 'max_cd', expression: bq('MAX(`current_date`)')},
          {name: 'max_today', expression: bq('MAX(CURRENT_DATE)')},
        ],
      })],
    }));
    const prof = {
      name: 'bq_p',
      entities: [{name: 'orders', source: BQ_TABLE('orders'), fieldsExclude: ['pi', 'current_date']}],
      relationships: [],
    };
    const pruned = pruneUnavailable(applyProfile(model, prof), 'bq_p');
    expect(pruned.model.entities[0].metrics?.map(m => m.name)).toEqual(['max_today']);
    expect(pruned.report.droppedMetrics).toEqual([
      {name: 'orders.sum_pi', reason: 'field orders.pi is unbound', field: 'orders.pi'},
      {name: 'orders.sum_pi_ansi', reason: 'field orders.pi is unbound', field: 'orders.pi'},
      {name: 'orders.max_cd', reason: 'field orders.current_date is unbound', field: 'orders.current_date'},
    ]);
    const comp = validateProfileCompleteness(model, prof, []);
    expect(comp.join('\n')).toContain("metric 'orders.sum_pi' reaches 'orders.pi'");
    expect(comp.join('\n')).toContain("metric 'orders.sum_pi_ansi' reaches 'orders.pi'");
    expect(comp.join('\n')).toContain("metric 'orders.max_cd' reaches 'orders.current_date'");
    expect(comp.join('\n')).not.toContain('orders.max_today');

    // Sourceless ANSI_SQL treats SQL:2003 SESSION_USER as a niladic function rather than a column.
    const sourceless = loadModels(JSON.stringify(doc({
      entities: [{
        name: 'orders', primary_key: ['id'],
        fields: [{name: 'id', expression: ansi('order_id')}, {name: 'session_user', expression: ansi('user_col')}],
        metrics: [{name: 'cnt_user', expression: ansi('COUNT(SESSION_USER)')}],
      }],
    })), {bindingOptional: true}).models[0];
    const slProf = {
      name: 'sl_p', entities: [{name: 'orders', fieldsExclude: ['session_user']}], relationships: [],
    };
    const slPruned = pruneUnavailable(applyProfile(sourceless, slProf), 'sl_p');
    expect(slPruned.model.entities[0].metrics?.map(m => m.name)).toEqual(['cnt_user']);
    expect(validateProfileCompleteness(sourceless, slProf, []).join('\n')).not.toContain('orders.cnt_user');
  });

  test('entity-scoped metrics bypass measureEntities when dialect struct roots match declared entity names', () => {
    const okModel = loadOne(doc({
      deployments: bqDep,
      entities: [
        ent('orders', {metrics: [met('ok_struct', 'SUM(orders.sub + customers.sub)')]}),
        ent('customers', {fields: [fld('id', 'cust_id')]}),
      ],
      relationships: [{name: 'o_c', from: 'orders', to: 'customers', from_columns: ['id'], to_columns: ['id']}],
    }));
    expect(validatePushRequirements([{document: 'sales.yaml', model: okModel}])).toEqual([]);
    expect(validateDeployments(okModel, 'sales.yaml', {})).toEqual([]);
    const generated = generatePropertyGraph(okModel);
    expect(generated.warnings).toEqual([]);
    expect(generated.ddl).toContain('orders.sub + customers.sub AS ok_struct_input');
    expect(generated.elements[0].measures).toEqual(['MEASURE(SUM(ok_struct_input)) AS ok_struct']);

    const badModel = loadOne(doc({
      deployments: bqDep,
      entities: [
        ent('orders', {metrics: [met('out_struct', 'SUM(orders.sub) + customers.sub')]}),
        ent('customers', {fields: [fld('id', 'cust_id')]}),
      ],
      relationships: [{name: 'o_c', from: 'orders', to: 'customers', from_columns: ['id'], to_columns: ['id']}],
    }));
    expect(validateDeployments(badModel, 'sales.yaml', {})).toEqual([
      "model 'sales' (sales.yaml) deployment 'bq' targets BigQuery, where metric 'orders.out_struct' cannot be a measure: it reads field 'sub' outside an aggregate.",
    ]);
  });

  test('graphNameProblems refuses duplicate measure names across entities/model and collisions with fields on other entities', () => {
    const dupEntities = loadOne(doc({
      deployments: bqDep,
      entities: [
        ent('orders', {metrics: [
          met('total', 'SUM(amount)'),
          met('span_total', 'SUM(amount)'),
          met('sql_only_dup', 'SUM(amount)'),
          {name: 'agg_dup', expression: {sql: 'AGG(source.revenue)'}},
        ]}),
        ent('customers', {
          fields: [fld('id', 'cust_id'), fld('tier', 'cust_tier')],
          metrics: [met('TOTAL', 'COUNT(id)'), met('agg_dup', 'COUNT(id)')],
        }),
        {name: 'abs_e', abstract: true, fields: [{name: 'x'}], metrics: [met('total', 'COUNT(*)'), met('tier', 'COUNTIF(x > 0)')]},
      ],
      relationships: [{name: 'o_c', from: 'orders', to: 'customers', from_columns: ['id'], to_columns: ['id']}],
      metrics: [
        met('Total', 'COUNT(orders.id)'),
        // Cross-entity anchored metric and sql-only metric do not become BigQuery measures.
        {name: 'span_total', entity: 'orders', expression: {sql: 'SUM(orders.amount) + COUNT(customers.id)', ...bq('SUM(orders.amount) + COUNT(customers.id)')}},
        {name: 'sql_only_dup', expression: {sql: 'SUM(orders.amount)'}},
      ],
    }));
    const errs = validateDeployments(dupEntities, 'sales.yaml', {});
    expect(errs).toEqual([
      "model 'sales' (sales.yaml) deployment 'bq' targets BigQuery, where metrics 'orders.total' and 'customers.TOTAL' both become measure 'TOTAL': a measure's name must differ from every other property and measure name in the graph, compared ignoring case; rename one.",
      "model 'sales' (sales.yaml) deployment 'bq' targets BigQuery, where metrics 'orders.total' and 'Total' both become measure 'Total': a measure's name must differ from every other property and measure name in the graph, compared ignoring case; rename one.",
      "model 'sales' (sales.yaml) deployment 'bq' targets BigQuery, where metric 'orders.agg_dup' calls AGG(source.revenue); every kcmd source is a table, which has no measures, so a graph deployment cannot run it.",
    ]);

    const fieldCollide = loadOne(doc({
      deployments: bqDep,
      entities: [
        ent('orders', {metrics: [
          met('TIER', 'SUM(amount)'),
          {name: 'tier_agg', expression: {sql: 'AGG(source.tier)'}},
          {name: 'tier_sql', expression: {sql: 'SUM(amount)'}},
        ]}),
        ent('customers', {fields: [
          fld('id', 'cust_id'), fld('tier', 'cust_tier'),
          fld('tier_agg', 'cust_tier_agg'), fld('tier_sql', 'cust_tier_sql'),
        ]}),
      ],
    }));
    expect(validateDeployments(fieldCollide, 'sales.yaml', {})).toEqual([
      "model 'sales' (sales.yaml) deployment 'bq' targets BigQuery, where metric 'orders.TIER' cannot share its name with field 'customers.tier': a measure's name must differ from every property name in the graph, compared ignoring case; rename one.",
      "model 'sales' (sales.yaml) deployment 'bq' targets BigQuery, where metric 'orders.tier_agg' calls AGG(source.tier); every kcmd source is a table, which has no measures, so a graph deployment cannot run it.",
    ]);

    // ANSI_SQL fallback model-level metrics use exact quoted matching in graphNameProblems,
    // matching placeMetric and bigQueryMeasure (no false positive on wrong-case qualifier,
    // and no false negative when a wrong-case qualifier leaves one valid target entity).
    const ansi = (e: string) => ({nonportable_dialects: [{dialect: 'ANSI_SQL', expression: e}]});
    const ansiExact = loadOne(doc({
      deployments: bqDep,
      entities: [
        ent('Orders', {fields: [fld('id', 'order_id'), fld('Amount', 'amount_usd')]}),
        ent('Customer', {
          fields: [fld('id', 'cust_id')],
          metrics: [met('m_miss', 'COUNT(id)'), met('m_hit', 'COUNT(id)')],
        }),
      ],
      relationships: [{name: 'o_c', from: 'Orders', to: 'Customer', from_columns: ['id'], to_columns: ['id']}],
      metrics: [
        {name: 'm_miss', expression: ansi('SUM(`orders`.`Amount`)')},
        {name: 'm_hit', expression: ansi('SUM(`orders`.x) + COUNT(`Customer`.`id`)')},
      ],
    }));
    expect(validateDeployments(ansiExact, 'sales.yaml', {})).toEqual([
      "model 'sales' (sales.yaml) deployment 'bq' targets BigQuery, where metrics 'Customer.m_hit' and 'm_hit' both become measure 'm_hit': a measure's name must differ from every other property and measure name in the graph, compared ignoring case; rename one.",
    ]);
  });

  test('bigQueryOptionProblems skips unplaced entity-scoped metrics and bigQueryFunctionProblems skips abstract/parent entities', () => {
    const longDesc = 'x'.repeat(1025);
    const model = loadOne(doc({
      deployments: bqDep,
      entities: [
        {name: 'abs_e', abstract: true, fields: [{name: 'id'}], metrics: [met('m_abs', 'SUM(ds.f(id))', {description: longDesc})]},
        {name: 'parent_e', source: BQ_TABLE('parent_e'), primary_key: ['id'], fields: [fld('id')], metrics: [met('m_par', 'SUM(ds.f(id))', {description: longDesc})]},
        {name: 'keyless_e', source: BQ_TABLE('keyless_e'), fields: [fld('id')], metrics: [met('m_key', 'COUNT(*)', {description: longDesc})]},
        ent('orders', {
          extends: ['parent_e'],
          metrics: [
            met('total', 'SUM(ds.f(amount))', {
              description: longDesc,
              ai_context: {synonyms: ['TOTAL', 'rev', 'REV']},
            }),
            {name: 'sql_only', expression: {sql: 'SUM(amount)'}, description: longDesc},
            {name: 'src_agg', expression: {sql: 'AGG(source.revenue)'}, description: longDesc},
            met('ok_struct', 'SUM(source.gross)'),
            met('ok_net', 'SUM(NET.HOST(amount))'),
          ],
        }),
      ],
    }));
    const errs = validateDeployments(model, 'sales.yaml', {});
    expect(errs).toEqual([
      "model 'sales' (sales.yaml) deployment 'bq' uses the model file's own bindings, which leave entity 'keyless_e' without a primary_key; a BigQuery graph deployment needs a primary_key on every concrete leaf entity. Declare primary_key on the entity.",
      "model 'sales' (sales.yaml) deployment 'bq' targets BigQuery, where metric 'orders.src_agg' calls AGG(source.revenue); every kcmd source is a table, which has no measures, so a graph deployment cannot run it.",
      "model 'sales' (sales.yaml) deployment 'bq' targets BigQuery, where the description kcmd writes for metric 'orders.total' is 1025 characters long; a property's description holds at most 1024.",
      "model 'sales' (sales.yaml) deployment 'bq' targets BigQuery, where metric 'orders.total' has the synonym 'TOTAL', which BigQuery treats as the metric's own name; remove it.",
      "model 'sales' (sales.yaml) deployment 'bq' targets BigQuery, where metric 'orders.total' has the synonyms 'rev' and 'REV', which BigQuery treats as one; remove one.",
      "model 'sales' (sales.yaml) deployment 'bq' targets BigQuery, where metric 'orders.total' calls user-defined function 'ds.f' without its project; BigQuery creates the graph, but every query on it then fails with \"Function not found: ds.f\". Name the project, for example `my-project.ds.f`.",
    ]);
  });
});

describe('flag-off parity (KCMD_OSSIE_0_3=0)', () => {
  test('0.2.0.dev0 BigQuery DDL and validation stay identical with flag off', () => {
    const raw = fs.readFileSync(
        path.join(__dirname, 'fixtures', 'star_orders_customer.yaml'), 'utf8');
    const golden = fs.readFileSync(
        path.join(__dirname, 'fixtures', 'star_orders_customer.bigquery.golden.sql'),
        'utf8');
    withOssie03('0', () => {
      const {models, warnings: lw} = loadModels(raw);
      const {ddl, warnings: gw} = generatePropertyGraph(
          models[0], {project: 'sqlgen-testing', dataset: 'demo'});
      const all = [...lw, ...gw];
      const rendered = `${ddl}\n-- warnings --\n${
          all.length ? all.map(w => `-- ${w}`).join('\n') : '-- (none)'}\n`;
      expect(rendered).toBe(golden);
      expect(validatePushRequirements([{document: 'star_orders_customer.yaml', model: models[0]}]))
          .toEqual([]);
    });
  });
});
