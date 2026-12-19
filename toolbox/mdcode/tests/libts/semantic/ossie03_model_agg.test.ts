// Unit tests for 0.3.0 model-level `AGG(entity.metric)` checks, shared AGG
// helpers, entity inference, profile cascading, and KCMD_OSSIE_0_3=0 parity.

import {beforeAll, describe, expect, test} from 'bun:test';

import {expressionProblems, placementProblems} from '../../../src/libts/semantic/expression_checks';
import {inferMetricEntities, loadModels, skipBigQueryAggWarning} from '../../../src/libts/semantic/loader';
import {applyProfile, loadProfileFile, pruneUnavailable, validateProfileCompleteness} from '../../../src/libts/semantic/resolve_profiles';
import {entitiesReached, measureEntities} from '../../../src/libts/semantic/sql_expr_utils';
import {entityMetricsIndex, loadSqlEngine, ossieAggCalls, ossieAggMetricRef, ossieAggMetricRefs, ossieColumns, ossieMetricSql} from '../../../src/libts/semantic/sql_parser';
import {validateDeployments} from '../../../src/libts/semantic/validate';
import {pinOssie03, withOssie03} from '../ossie03';

pinOssie03('1');
beforeAll(loadSqlEngine);

const BQ_TABLE = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
const BQ_GRAPH = (g = 'g') => `bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/${g}`;
const ALLOY_DB = 'alloydb.googleapis.com/projects/p/locations/us-central1/clusters/c/databases/db';
const ALLOY_TABLE = (t: string) => `${ALLOY_DB}/schemas/public/tables/${t}`;
const CSQL_TABLE = (t: string) => `cloudsql.googleapis.com/projects/p/locations/us-central1/instances/i/databases/db/schemas/s/tables/${t}`;
const SPANNER_DB = 'spanner.googleapis.com/projects/p/instances/i/databases/db';
const SPANNER_TABLE = (t: string) => `${SPANNER_DB}/tables/${t}`;

const dial = (dialect: string, expression: string) => ({nonportable_dialects: [{dialect, expression}]});
const bq = (e: string) => dial('BIGQUERY', e);
const ansi = (e: string) => dial('ANSI_SQL', e);
const fld = (name: string, sql = name, extra: Record<string, unknown> = {}) => ({name, expression: {sql, ...extra}});
const met = (name: string, sql: string, extra: Record<string, unknown> = {}) => ({name, expression: {sql}, ...extra});
const ent = (name: string, opts: Record<string, unknown> = {}) => ({
  name, source: BQ_TABLE(name), primary_key: ['id'], fields: [fld('id')], ...opts,
});

function doc(opts: {
  flavor?: 'google'|'ossie';
  entities?: any[];
  metrics?: any[];
  relationships?: any[];
  deployments?: any[];
} = {}) {
  const f = opts.flavor ?? 'google';
  return {
    version: f === 'ossie' ? '0.3.0.dev0' : '0.3.0.dev0/google',
    name: 'commerce',
    [f === 'ossie' ? 'datasets' : 'entities']: opts.entities ?? [ent('orders')],
    ...(opts.relationships ? {relationships: opts.relationships} : {}),
    ...(opts.metrics ? {metrics: opts.metrics} : {}),
    ...(opts.deployments ? {deployments: opts.deployments} : {}),
  };
}

const loadOne = (d: Record<string, unknown>) => loadModels(JSON.stringify(d)).models[0];
const checkExprs = (d: Record<string, unknown>, fieldsPruned = false) => {
  const loaded = loadModels(JSON.stringify(d));
  const warnings: string[] = [];
  return {
    model: loaded.models[0],
    loadWarnings: loaded.warnings,
    errors: expressionProblems(loaded.models[0], 'commerce.yaml', fieldsPruned, warnings).map(e => e.problem),
    warnings,
  };
};

describe('shared AGG(entity.metric) helpers', () => {
  const index = entityMetricsIndex([
    {name: 'Orders', metrics: [{name: 'TotalRev'}, {name: 'cnt'}]},
    {name: 'customers', metrics: [{name: 'rev'}]},
  ]);

  test('extracts valid bare AGG(E.m) refs under Ossie upper matching and skips invalid forms', () => {
    expect(ossieAggMetricRefs('AGG(orders.totalrev) + agg("CUSTOMERS"."REV") + AGG("ORDERS".cnt)', index)).toEqual([
      {entity: 'Orders', metric: 'TotalRev', qualifiedName: 'Orders.TotalRev'},
      {entity: 'customers', metric: 'rev', qualifiedName: 'customers.rev'},
      {entity: 'Orders', metric: 'cnt', qualifiedName: 'Orders.cnt'},
    ]);
    for (const bad of [
      'AGG("orders".totalrev)', 'AGG("Orders"."TotalRev")', 'AGG(orders."totalrev")',
      'AGG(orders.totalrev) FILTER (WHERE 1 = 1)', 'AGG(orders.totalrev) OVER ()',
      'AGG(orders.totalrev) WITHIN GROUP (ORDER BY 1)', 'AGG(AGG(orders.totalrev))',
      'AGG(*)', 'AGG(DISTINCT orders.totalrev)', 'AGG()', 'AGG(orders.totalrev, orders.cnt)',
      'AGG(orders.totalrev + 1)', 'AGG((orders.totalrev))', 'AGG(totalrev)', 'AGG(a.b.c)',
      'AGG(unknown.totalrev)', 'AGG(orders.missing)', 'SELECT 1', '',
    ]) {
      expect(ossieAggMetricRefs(bad, index), bad).toEqual([]);
    }
    const [nestedOuter, nestedInner] = ossieAggCalls('AGG(AGG(orders.totalrev))')!;
    expect([ossieAggMetricRef(nestedOuter, index), ossieAggMetricRef(nestedInner, index)]).toEqual([undefined, undefined]);
    expect(ossieMetricSql('COUNT(customers.id) / AGG(orders.totalrev)', index)!.reached).toEqual(['customers', 'Orders']);
    expect(ossieMetricSql('AGG(orders.totalrev) / COUNT(customers.id)', index)!.reached).toEqual(['Orders', 'customers']);
    // All strict descendants of disallowed AGG modifiers are skipped so they do
    // not leak into columns or reached entities.
    const badFilter = ossieMetricSql('AGG(orders.totalrev) FILTER (WHERE customers.id > 0)', index)!;
    expect([badFilter.columns, badFilter.reached, badFilter.invalidAggCalls.length]).toEqual([[], [], 1]);
    for (const nestedMod of [
      'AGG(orders.totalrev) FILTER (WHERE AGG(customers.rev) > 0)',
      'AGG(orders.totalrev) OVER (ORDER BY AGG(customers.rev))',
      'AGG(orders.totalrev) WITHIN GROUP (ORDER BY AGG(customers.rev))',
      'AGG(AGG(orders.totalrev))',
    ]) {
      expect([ossieAggMetricRefs(nestedMod, index), ossieMetricSql(nestedMod, index)!.reached], nestedMod).toEqual([[], []]);
    }
    expect(ossieMetricSql('AGG(orders.totalrev) OVER (PARTITION BY orders.id ORDER BY AGG(customers.rev))', index)!.reached)
        .toEqual([]);

    // Bare date-part keywords in DATEDIFF/DATEADD are skipped by ossieMetricSql.
    const dateExpr = ossieMetricSql(
        'AGG(orders.totalrev) / NULLIF(MAX(DATEDIFF(day, orders.a, DATEADD(day, 1, orders.b))), 0)',
        index)!;
    expect(dateExpr.columns.map(c => c.qualifier ? `${c.qualifier}.${c.name}` : c.name))
        .toEqual(['orders.a', 'orders.b']);
    expect(dateExpr.reached).toEqual(['Orders']);
    expect(checkExprs(doc({
      entities: [
        ent('day', {fields: [fld('id')]}),
        ent('orders', {
          fields: [fld('id'), fld('a'), fld('b'), fld('amount')],
          metrics: [met('total', 'SUM(amount)')],
        }),
      ],
      metrics: [met('avg_per_span', 'AGG(orders.total) / MAX(DATEDIFF(day, orders.a, DATEADD(day, 1, orders.b)))')],
    })).errors).toEqual([]);
  });
});

describe('model-level metric AGG(entity.metric) rules in 0.3.0 sql', () => {
  const baseEntities = () => [
    {name: 'base', abstract: true, fields: [{name: 'base_amt'}]},
    ent('orders', {
      extends: ['base'],
      fields: [fld('id', 'o_id', bq('o_id')), fld('amount', 'o_amt', bq('o_amt')), fld('base_amt', 'b_amt', bq('b_amt'))],
      metrics: [met('total', 'SUM(amount)'), met('cnt', 'COUNT(id)')],
    }),
    ent('customers', {
      fields: [fld('id', 'c_id', bq('c_id')), fld('spend', 'c_spend', bq('c_spend'))],
      metrics: [met('rev', 'SUM(spend)')],
    }),
  ];
  const withMetric = (
      metric: Record<string, unknown>,
      opts: {extraMetrics?: any[]; extraEntities?: any[]; flavor?: 'google'|'ossie'; fieldsPruned?: boolean} = {},
  ) => checkExprs(
      doc({
        flavor: opts.flavor,
        entities: [...baseEntities(), ...(opts.extraEntities ?? [])],
        metrics: [met('global_rev', 'SUM(orders.amount)'), metric, ...(opts.extraMetrics ?? [])],
      }),
      opts.fieldsPruned,
  );

  test('accepts valid AGG(E.m) forms, quoting, windows, reserved names, and entity named source', () => {
    for (const sql of [
      'AGG(orders.total)', 'agg(ORDERS.TOTAL)', 'AGG("ORDERS"."TOTAL")',
      'AGG("ORDERS".total)', 'AGG(orders."TOTAL")',
      'AGG(orders.total) / COUNT(orders.id)', 'AGG(orders.total) + AGG(orders.cnt)',
      'SUM(AGG(orders.total)) OVER ()', 'SUM(orders.amount) OVER (ORDER BY AGG(orders.total))',
    ]) {
      const r = withMetric(met('m', sql));
      expect([r.errors, r.warnings], sql).toEqual([[], []]);
      expect(r.loadWarnings.some(w => w.includes('references no known')), sql).toBe(false);
    }
    const extra = [
      ent('order', {fields: [fld('id')], metrics: [met('total', 'COUNT(id)')]}),
      ent('source', {fields: [fld('id')], metrics: [met('rev', 'COUNT(id)')]}),
    ];
    expect(withMetric(met('m_res', 'AGG("ORDER".total)'), {extraEntities: extra}).errors).toEqual([]);
    expect(withMetric(met('m_src', 'AGG(source.rev)'), {extraEntities: extra}).errors).toEqual([]);
    expect(withMetric(met('m_same', 'AGG(orders.total)'), {extraMetrics: [met('total', 'SUM(orders.amount)')]}).errors).toEqual([]);
    const vanilla = checkExprs(doc({
      flavor: 'ossie',
      entities: [ent('orders', {fields: [fld('id'), fld('amount')], metrics: [met('total', 'SUM(amount)')]})],
      metrics: [met('m', 'AGG(orders.total)')],
    }));
    expect([vanilla.errors, vanilla.loadWarnings.some(w => w.includes('references no known'))]).toEqual([[], false]);
  });

  test('refuses modifiers, invalid AGG shapes/targets, case mismatches, and load-time disallowed forms', () => {
    for (const [label, sql, want] of [
      ['FILTER', 'AGG(orders.total) FILTER (WHERE orders.id > 0)', "'AGG(orders.total) FILTER (WHERE orders.id > 0)' has a FILTER clause; AGG takes no modifiers."],
      ['OVER', 'AGG(orders.total) OVER ()', "'AGG(orders.total) OVER ()' has an OVER clause; AGG takes no modifiers."],
      ['WITHIN GROUP', 'AGG(orders.total) WITHIN GROUP (ORDER BY orders.id)', "'AGG(orders.total) WITHIN GROUP (ORDER BY orders.id)' has a WITHIN GROUP clause; AGG takes no modifiers."],
      ['WITHIN GROUP + FILTER', 'AGG(orders.total) WITHIN GROUP (ORDER BY orders.id) FILTER (WHERE orders.id > 0)', 'has a WITHIN GROUP clause; AGG takes no modifiers.'],
      ['star', 'AGG(*)', "'AGG(*)' is not valid in a model-level metric's 'sql'; AGG takes a single 'entity.metric' reference to an entity-scoped metric."],
      ['DISTINCT', 'AGG(DISTINCT orders.total)', "'AGG(DISTINCT orders.total)' is not valid"],
      ['0 args', 'AGG()', "'AGG()' is not valid"],
      ['2 args', 'AGG(orders.total, orders.cnt)', "'AGG(orders.total, orders.cnt)' is not valid"],
      ['arithmetic arg', 'AGG(orders.total + 1)', "'AGG(orders.total + 1)' is not valid"],
      ['parenthesized arg', 'AGG((orders.total))', "'AGG((orders.total))' is not valid"],
      ['aggregate arg', 'AGG(SUM(orders.amount))', "'AGG(SUM(orders.amount))' is not valid"],
      ['nested AGG', 'AGG(AGG(orders.total))', "'AGG(AGG(orders.total))' is not valid"],
      ['1-part non-metric', 'AGG(amount)', "'AGG(amount)' is not valid"],
      ['1-part model metric', 'AGG(global_rev)', "'AGG(global_rev)' calls AGG on model-level metric 'global_rev'; AGG takes only an entity-scoped metric written as 'entity.metric'."],
      ['3-part path', 'AGG(orders.a.b)', "'AGG(orders.a.b)' is not valid"],
      ['declared field', 'AGG(orders.amount)', "'AGG(orders.amount)' calls AGG on field 'orders.amount'; AGG takes only an entity-scoped metric."],
      ['inherited field', 'AGG(orders.base_amt)', "'AGG(orders.base_amt)' calls AGG on field 'orders.base_amt'; AGG takes only an entity-scoped metric."],
      ['qualified model metric', 'AGG(orders.global_rev)', "'AGG(orders.global_rev)' calls AGG on model-level metric 'global_rev'; AGG takes only an entity-scoped metric."],
      ['unknown entity', 'AGG(unknown.total)', "'AGG(unknown.total)' references entity 'unknown', which is not declared in model 'commerce'"],
      ['unknown metric', 'AGG(orders.nope)', "'AGG(orders.nope)' references 'orders.nope', which is not an entity-scoped metric of entity 'orders'."],
      ['quoted entity case', 'AGG("orders".total)', `uses quoted qualifier 'orders'; in Ossie SQL, a quoted name matches entity 'orders' only in upper case, so write orders or "ORDERS".`],
      ['quoted both case', 'AGG("orders"."total")', `uses quoted qualifier 'orders'; in Ossie SQL, a quoted name matches entity 'orders' only in upper case, so write orders or "ORDERS".`],
      ['quoted metric case', 'AGG(orders."total")', `uses quoted metric name 'total'; in Ossie SQL, a quoted name matches metric 'orders.total' only in upper case, so write total or "TOTAL".`],
      ['quoted field case', 'AGG(orders."amount")', "'AGG(orders.\"amount\")' references 'orders.amount', which is not an entity-scoped metric of entity 'orders'."],
    ] as const) {
      const r = withMetric(met('m', sql));
      expect(r.errors, label).toHaveLength(1);
      expect(r.errors[0], label).toContain(want);
      expect(r.errors[0], `${label} no zero-entity`).not.toContain('reaches no declared');
    }
    const resCase = withMetric(met('m', 'AGG("order".total)'), {
      extraEntities: [ent('order', {fields: [fld('id')], metrics: [met('total', 'COUNT(id)')]})],
    });
    expect(resCase.errors).toEqual([
      `metric 'm' in model 'commerce' (commerce.yaml): 'AGG("order".total)' uses quoted qualifier 'order'; in Ossie SQL, a quoted name matches entity 'order' only in upper case, so write "ORDER".`,
    ]);
    expect(withMetric(met('m', 'AGG(orders."amount")')).errors[0]).not.toContain('"AMOUNT"');
    expect(withMetric(met('m', 'AGG(orders.amount) + AGG(orders.amount)')).errors).toHaveLength(1);

    // Vanilla flavor uses dataset wording.
    const vErr = checkExprs(doc({
      flavor: 'ossie',
      entities: [ent('orders', {fields: [fld('id'), fld('amount')], metrics: [met('total', 'SUM(amount)')]})],
      metrics: [met('m', 'AGG(orders.amount)')],
    })).errors;
    expect(vErr).toEqual([
      "metric 'm' in model 'commerce' (commerce.yaml): 'AGG(orders.amount)' calls AGG on field 'orders.amount'; AGG takes only a dataset-scoped metric.",
    ]);

    // Load-time refusals: IGNORE NULLS in both positions, quoted AGG, AGG inside SUM.
    for (const [label, sql, want] of [
      ['IGNORE NULLS after', 'AGG(orders.total) IGNORE NULLS', 'is not OSSIE_SQL_2026'],
      ['IGNORE NULLS inside', 'AGG(orders.total IGNORE NULLS)', 'is not OSSIE_SQL_2026'],
      ['quoted AGG', '"AGG"(orders.total)', 'calls the quoted name "AGG"'],
      ['SUM(AGG)', 'SUM(AGG(orders.total))', 'cannot hold another aggregate; aggregate once'],
      ['FILTER(AGG)', 'SUM(orders.amount) FILTER (WHERE AGG(orders.total) > 0)', 'cannot hold another aggregate; aggregate once'],
    ] as const) {
      expect(() => withMetric(met('m', sql)), label).toThrow(want);
    }
  });

  test('refuses bare E.m outside AGG with loadable advice, preserves readsMetric, and keeps nonportable_dialects opaque', () => {
    for (const sql of [
      'orders.total', 'ORDERS.TOTAL', '"ORDERS"."TOTAL"', 'orders.total + ORDERS."TOTAL"',
      'SUM(orders.total) OVER ()', 'SUM(orders.amount) OVER (ORDER BY orders.total)',
      'LAG(orders.total) OVER (ORDER BY orders.id)',
    ]) {
      for (const pruned of [false, true]) {
        const r = withMetric(met('m', sql), {fieldsPruned: pruned});
        expect(r.errors, `${sql} pruned=${pruned}`).toEqual([
          "metric 'm' in model 'commerce' (commerce.yaml): 'orders.total' is an entity-scoped metric; write AGG(orders.total).",
        ]);
      }
    }
    // Inside aggregate scopes that forbid nested AGG, do not advise writing AGG in place.
    for (const [sql, host] of [
      ['SUM(orders.total)', 'SUM'],
      ['SUM(orders.amount) FILTER (WHERE orders.total > 0)', 'SUM'],
      ['PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY orders.total)', 'PERCENTILE_CONT'],
      ['PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY orders.total) OVER ()', 'PERCENTILE_CONT'],
      ['MEDIAN(orders.total) OVER ()', 'MEDIAN'],
      ['APPROX_PERCENTILE(orders.total, 0.5) OVER ()', 'APPROX_PERCENTILE'],
    ] as const) {
      expect(withMetric(met('m', sql)).errors, sql).toEqual([
        `metric 'm' in model 'commerce' (commerce.yaml): 'orders.total' is an entity-scoped metric; it is already aggregated and cannot be used inside ${host}. Use AGG(orders.total) outside ${host}.`,
      ]);
    }
    // Disallowed AGG modifiers holding bare E.m report only the modifier error.
    expect(withMetric(met('m', 'AGG(orders.total) FILTER (WHERE orders.total > 0)')).errors).toEqual([
      "metric 'm' in model 'commerce' (commerce.yaml): 'AGG(orders.total) FILTER (WHERE orders.total > 0)' has a FILTER clause; AGG takes no modifiers.",
    ]);
    // Reserved entity and metric names in advice quote upper-case so advised forms load.
    const resEntity = ent('order', {fields: [fld('id')], metrics: [met('total', 'COUNT(id)'), met('distinct', 'COUNT(id)')]});
    expect(withMetric(met('m', '"ORDER".total'), {extraEntities: [resEntity]}).errors).toEqual([
      `metric 'm' in model 'commerce' (commerce.yaml): 'order.total' is an entity-scoped metric; write AGG("ORDER".total).`,
    ]);
    expect(withMetric(met('m', '"ORDER"."DISTINCT"'), {extraEntities: [resEntity]}).errors).toEqual([
      `metric 'm' in model 'commerce' (commerce.yaml): 'order.distinct' is an entity-scoped metric; write AGG("ORDER"."DISTINCT").`,
    ]);
    expect(withMetric(met('m', 'AGG("ORDER"."DISTINCT")'), {extraEntities: [resEntity]}).errors).toEqual([]);
    // Vanilla flavor wording.
    expect(checkExprs(doc({
      flavor: 'ossie',
      entities: [ent('orders', {fields: [fld('id'), fld('amount')], metrics: [met('total', 'SUM(amount)')]})],
      metrics: [met('m', 'orders.total')],
    })).errors).toEqual([
      "metric 'm' in model 'commerce' (commerce.yaml): 'orders.total' is a dataset-scoped metric; write AGG(orders.total).",
    ]);
    // Wrong-case quoted metric outside AGG does not suggest an invalid bare form.
    const wrongCase = withMetric(met('m', 'orders."total"')).errors;
    expect(wrongCase).toHaveLength(1);
    expect(wrongCase[0]).toContain("entity 'orders' has no field 'total'");
    expect(wrongCase[0]).not.toMatch(/"TOTAL"|write AGG/);

    // Model-level metric named outside AGG keeps existing readsMetric message.
    for (const sql of ['global_rev', 'SUM(orders.global_rev)']) {
      expect(withMetric(met('m', sql)).errors).toEqual([
        "metric 'm' in model 'commerce' (commerce.yaml): 'global_rev' is a metric, and a metric over other metrics is not supported in this version; write the expression of 'global_rev' in its place.",
      ]);
    }
    // Colliding field + entity metric: field wins outside AGG (no entity-metric error on 'm').
    for (const sql of ['SUM(orders.amount)', 'orders.amount']) {
      expect(checkExprs(doc({
        entities: [ent('orders', {fields: [fld('id'), fld('amount')], metrics: [met('amount', 'SUM(amount)')]})],
        metrics: [met('m', sql)],
      })).errors, sql).toEqual([
        "Metric 'orders.amount' in model 'commerce' (commerce.yaml) collides with field 'amount' on entity 'orders'; metrics and fields on the same entity share a namespace.",
      ]);
    }

    // AGG in nonportable_dialects is not checked as Ossie AGG; BigQuery measure check handles it on deployment.
    for (const metric of [
      {name: 'm', expression: bq('AGG(orders.amount)')},
      {name: 'm', expression: bq('AGG(orders.amount) OVER ()')},
      {name: 'm', expression: ansi('AGG(orders.amount) FILTER (WHERE orders.id > 0)')},
      {name: 'm', entity: 'orders', expression: bq('AGG(*)')},
    ]) {
      expect(withMetric(metric).errors, JSON.stringify(metric)).toEqual([]);
    }
    const bqDep = loadOne(doc({
      deployments: [{name: 'bq', target: BQ_GRAPH()}],
      entities: [ent('orders', {fields: [fld('id', 'id', bq('id')), fld('amount', 'amt', bq('amt'))]})],
      metrics: [{name: 'm', expression: bq('AGG(orders.amount)')}],
    }));
    expect(validateDeployments(bqDep, 'commerce.yaml', {}).join('\n')).toContain('it holds no aggregate (SUM, AVG, COUNT, MIN, MAX)');
    // Bare E.m in both sql and BIGQUERY: sql gets write AGG, BIGQUERY gets field error (never write AGG).
    const mixed = withMetric({name: 'm', expression: {sql: 'orders.total', ...bq('SUM(orders.total)')}}).errors;
    expect(mixed).toHaveLength(2);
    expect(mixed[0]).toContain('write AGG(orders.total).');
    expect(mixed[1]).toContain("entity 'orders' has no field 'total'");
  });

  test('counts E from AGG(E.m) in entitiesReached, inferMetricEntities, measureEntities, and anchor checks', () => {
    expect(entitiesReached(ossieColumns('AGG(orders.total) / COUNT(customers.id)')!.columns, ['orders', 'customers'], 'upper'))
        .toEqual(['orders', 'customers']);
    expect(inferMetricEntities({name: 'm', sql: 'AGG(orders.total)'}, ['orders', 'customers'], 'BIGQUERY', 'BIGQUERY', '0.3.0.dev0/google'))
        .toEqual({referenced: ['orders']});
    expect(inferMetricEntities({name: 'm', sql: 'AGG("ORDERS"."TOTAL") + AGG(customers.rev)'}, ['orders', 'customers'], 'BIGQUERY', 'BIGQUERY', '0.3.0.dev0/google'))
        .toEqual({referenced: ['orders', 'customers']});
    expect(measureEntities('AGG(orders.total) / COUNT(customers.id)', ['orders', 'customers'], undefined, 'anyCase'))
        .toEqual(['orders', 'customers']);

    for (const [sql, order] of [
      ['AGG(orders.total) / COUNT(customers.id)', 'orders, customers'],
      ['COUNT(customers.id) / AGG(orders.total)', 'customers, orders'],
      ['AGG(orders.total) + AGG(customers.rev)', 'orders, customers'],
    ] as const) {
      expect(withMetric(met('m', sql)).errors[0], sql).toContain(`reaches multiple entities (${order})`);
      expect(withMetric(met('m', sql, {entity: 'orders'})).errors, `${sql} anchored`).toEqual([]);
    }
    expect(withMetric(met('m', 'AGG(orders.total)', {entity: 'customers'})).errors).toEqual([
      "metric 'm' in model 'commerce' (commerce.yaml) is anchored to entity 'customers', but its expression only references 'orders'; the anchor contradicts the SQL.",
    ]);
    // Invalid AGG with contradicting anchor or multi-entity refs emits only the AGG error.
    for (const [sql, want] of [
      ['AGG(orders.total) FILTER (WHERE customers.id > 0)', 'has a FILTER clause; AGG takes no modifiers.'],
      ['AGG(orders.amount) + COUNT(customers.id)', "calls AGG on field 'orders.amount'"],
    ] as const) {
      const errs = withMetric(met('m', sql, {entity: 'orders'})).errors;
      expect(errs, `anchored ${sql}`).toHaveLength(1);
      expect(errs[0], `anchored ${sql}`).toContain(want);
    }
    for (const [sql, want] of [
      ['AGG(orders.total) FILTER (WHERE orders.id > 0 AND customers.id > 0)', 'has a FILTER clause; AGG takes no modifiers.'],
      ['AGG(orders.total) FILTER (WHERE customers.id > 0) + COUNT(orders.id)', 'has a FILTER clause; AGG takes no modifiers.'],
      ['AGG(orders.amount) + COUNT(orders.id) + COUNT(customers.id)', "calls AGG on field 'orders.amount'"],
    ] as const) {
      const errs = withMetric(met('m', sql)).errors;
      expect(errs, sql).toHaveLength(1);
      expect(errs[0], sql).toContain(want);
    }
  });
});

describe('profile cascading for AGG(E.m) and KCMD_OSSIE_0_3=0 parity', () => {
  const cascadeModel = (relationships?: any[]) => loadOne(doc({
    entities: [
      {name: 'base', abstract: true, fields: [{name: 'base_amt'}]},
      ent('orders', {
        extends: ['base'],
        fields: [
          fld('id', 'o_id', bq('o_id')),
          fld('amount', 'o_amt', bq('o_amt')),
          fld('tax', 'o_tax', bq('o_tax')),
          fld('base_amt', 'b_amt', bq('b_amt')),
        ],
        metrics: [
          {name: 'total', expression: {sql: 'SUM(amount)', ...bq('SUM(amount)')}},
          met('both', 'SUM(amount + tax)'),
          met('by_base', 'SUM(base_amt)'),
        ],
      }),
      ent('refunds', {
        fields: [fld('id', 'r_id', bq('r_id')), fld('amount', 'r_amt', bq('r_amt'))],
        metrics: [{name: 'total', expression: {sql: 'SUM(amount)', ...bq('SUM(amount)')}}],
      }),
    ],
    relationships,
    metrics: [
      {name: 'avg_order', expression: {sql: 'AGG(orders.total) / COUNT(orders.id)', ...bq('SUM(orders.amount) / COUNT(orders.id)')}},
      met('sql_agg', 'AGG("ORDERS"."TOTAL")'),
      met('sql_both', 'AGG(orders.both)'),
      met('sql_base', 'AGG(orders.by_base)'),
      {name: 'refund_agg', expression: {sql: 'AGG(refunds.total)', ...bq('SUM(refunds.amount)')}},
      met('cross_agg', 'AGG(orders.total) + AGG(refunds.total)', {entity: 'orders'}),
      met('cross_mix', 'COUNT(refunds.id) / AGG(orders.total)', {entity: 'orders'}),
    ],
  }));

  const profileYaml = (extra: string) =>
      `name: p\n${extra}entities:\n  - name: orders\n    source: ${BQ_TABLE('orders')}\n    fields:\n` +
      `      - name: id\n        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}\n` +
      `      - name: amount\n        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_amt}]}\n` +
      `      - name: tax\n        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_tax}]}\n` +
      `      - name: base_amt\n        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: b_amt}]}\n` +
      `  - name: refunds\n    source: ${BQ_TABLE('refunds')}\n    fields:\n` +
      `      - name: id\n        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: r_id}]}\n` +
      `      - name: amount\n        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: r_amt}]}\n`;

  test('pruneUnavailable cascades excluded and field-dropped entity metrics and checks cross-entity relationships', () => {
    const rel = [{name: 'ord_ref', from: 'orders', to: 'refunds', from_columns: ['id'], to_columns: ['id']}];
    const m = cascadeModel(rel);

    // Direct entity-metric exclusion cascades even when model metric has a BIGQUERY entry.
    const pExcl = loadProfileFile(profileYaml('metrics_exclude: [orders.total]\n'), 'p');
    const prunedExcl = pruneUnavailable(applyProfile(m, pExcl), 'p');
    expect(prunedExcl.model.metrics.map(x => x.name)).toEqual(['sql_both', 'sql_base', 'refund_agg']);
    expect(prunedExcl.report.droppedMetrics).toEqual([
      {name: 'orders.total', reason: 'excluded'},
      {name: 'avg_order', reason: 'metric orders.total is excluded', via: 'orders.total'},
      {name: 'sql_agg', reason: 'metric orders.total is excluded', via: 'orders.total'},
      {name: 'cross_agg', reason: 'metric orders.total is excluded', via: 'orders.total'},
      {name: 'cross_mix', reason: 'metric orders.total is excluded', via: 'orders.total'},
    ]);

    // Field exclusion drops entity metrics and forwards `field` and `via` to model metrics calling AGG.
    const pField = loadProfileFile(
        `name: p\nentities:\n  - name: orders\n    source: ${BQ_TABLE('orders')}\n    fields:\n` +
        `      - name: id\n        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}\n` +
        `    fields_exclude: [amount, tax, base_amt]\n  - name: refunds\n    source: ${BQ_TABLE('refunds')}\n    fields:\n` +
        `      - name: id\n        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: r_id}]}\n` +
        `      - name: amount\n        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: r_amt}]}\n`,
        'p');
    const prunedField = pruneUnavailable(applyProfile(m, pField), 'p');
    expect(prunedField.model.metrics.map(x => x.name)).toEqual(['refund_agg']);
    expect(prunedField.report.droppedMetrics).toContainEqual({
      name: 'avg_order',
      reason: 'metric orders.total is unavailable: field orders.amount is unbound',
      via: 'orders.total',
      field: 'orders.amount',
    });
    expect(prunedField.report.droppedMetrics).toContainEqual({
      name: 'sql_agg',
      reason: 'metric orders.total is unavailable: field orders.amount is unbound',
      via: 'orders.total',
      field: 'orders.amount',
    });
    expect(prunedField.report.droppedMetrics).toContainEqual({
      name: 'sql_base',
      reason: 'metric orders.by_base is unavailable: field orders.base_amt is unbound',
      via: 'orders.by_base',
      field: 'orders.base_amt',
    });

    // Relationship connectivity across AGG(E.m) + another entity (kept with rel, dropped without).
    const noRel = cascadeModel();
    const pAll = loadProfileFile(profileYaml(''), 'p');
    expect(pruneUnavailable(applyProfile(m, pAll), 'p').model.metrics.map(x => x.name)).toContain('cross_agg');
    const prunedNoRel = pruneUnavailable(applyProfile(noRel, pAll), 'p');
    expect(prunedNoRel.report.droppedMetrics).toEqual([
      {name: 'cross_agg', reason: 'no available relationship connects orders, refunds'},
      {name: 'cross_mix', reason: 'no available relationship connects refunds, orders'},
    ]);

    // dialect === null reads no text for relationship checks; native BIGQUERY text governs when selected.
    const csql = loadOne(doc({
      entities: [
        ent('orders', {source: CSQL_TABLE('orders'), fields: [fld('id'), fld('amount')], metrics: [met('total', 'SUM(amount)')]}),
        ent('refunds', {source: CSQL_TABLE('refunds'), fields: [fld('id'), fld('amount')], metrics: [met('total', 'SUM(amount)')]}),
      ],
      metrics: [met('cross_agg', 'AGG(orders.total) + AGG(refunds.total)', {entity: 'orders'})],
    }));
    expect(pruneUnavailable(csql, 'default').model.metrics.map(x => x.name)).toEqual(['cross_agg']);
    const bqNative = loadOne(doc({
      entities: [
        ent('orders', {fields: [fld('id', 'o_id', bq('o_id')), fld('amount', 'o_amt', bq('o_amt'))], metrics: [met('total', 'SUM(amount)')]}),
        ent('refunds', {fields: [fld('id', 'r_id', bq('r_id')), fld('amount', 'r_amt', bq('r_amt'))], metrics: [met('total', 'SUM(amount)')]}),
      ],
      metrics: [
        {name: 'bq_one', entity: 'orders', expression: {sql: 'AGG(orders.total) + AGG(refunds.total)', ...bq('SUM(orders.amount)')}},
        {name: 'bq_ref', entity: 'refunds', expression: {sql: 'AGG(orders.total) + COUNT(refunds.id)', ...bq('COUNT(refunds.id)')}},
      ],
    }));
    expect(pruneUnavailable(bqNative, 'default', 'BIGQUERY').model.metrics.map(x => x.name)).toEqual(['bq_one', 'bq_ref']);

    // Default AlloyDB deployment forwards dropped `field` through AGG(E.m),
    // naming logical entity/metric names (safe for reserved identifiers).
    const alloy = loadOne(doc({
      deployments: [{name: 'ad', target: ALLOY_DB}],
      entities: [ent('orders', {
        source: ALLOY_TABLE('orders'),
        fields: [fld('id', 'o_id'), {name: 'amount'}],
        metrics: [met('total', 'SUM(amount)')],
      })],
      metrics: [met('avg_order', 'AGG(orders.total) / COUNT(orders.id)')],
    }));
    const depErrs = validateDeployments(alloy, 'commerce.yaml', {}).join('\n');
    expect(depErrs).toContain("metric 'orders.total' reads field 'orders.amount'");
    expect(depErrs).toContain("metric 'avg_order' reaches field 'orders.amount' through 'orders.total' via AGG");

    const alloyReserved = loadOne(doc({
      deployments: [{name: 'ad', target: ALLOY_DB}],
      entities: [ent('order', {
        source: ALLOY_TABLE('order'),
        fields: [fld('id', 'o_id'), {name: 'amount'}],
        metrics: [met('distinct', 'SUM(amount)')],
      })],
      metrics: [met('avg_order', 'AGG("ORDER"."DISTINCT") / COUNT("ORDER".id)')],
    }));
    const reservedErrs = validateDeployments(alloyReserved, 'commerce.yaml', {}).join('\n');
    expect(reservedErrs).toContain("metric 'avg_order' reaches field 'order.amount' through 'order.distinct' via AGG");
    expect(reservedErrs).not.toContain('AGG(order.distinct)');
  });

  test('validateProfileCompleteness asks in one run to exclude unavailable entity metrics and model metrics calling AGG', () => {
    const m = cascadeModel();
    // Direct exclusion of orders.total asks to exclude every model metric calling AGG(orders.total).
    const pExcl = loadProfileFile(profileYaml('metrics_exclude: [orders.total]\n'), 'p');
    const exclErrs = validateProfileCompleteness(m, pExcl, [], {
      document: 'commerce.yaml', refusesMissingText: false, defaultRefusesMissingText: false,
    });
    for (const name of ['avg_order', 'sql_agg', 'cross_agg', 'cross_mix']) {
      expect(exclErrs, name).toContain(
          `profile 'p': metric '${name}' reaches 'orders.total' via AGG, which this profile excludes; add '${name}' to 'metrics_exclude'`);
    }
    expect(exclErrs.some(e => /refund_agg|sql_both|sql_base/.test(e))).toBe(false);

    // Excluding both entity metric and dependent model metrics clears completeness errors.
    const pDone = loadProfileFile(profileYaml('metrics_exclude: [orders.total, avg_order, sql_agg, cross_agg, cross_mix]\n'), 'p');
    expect(validateProfileCompleteness(m, pDone, [], {
      document: 'commerce.yaml', refusesMissingText: false, defaultRefusesMissingText: false,
    })).toEqual([]);

    const exclFieldsYaml = (extra = '') =>
        `name: p\n${extra}entities:\n  - name: orders\n    source: ${BQ_TABLE('orders')}\n    fields:\n` +
        `      - name: id\n        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}\n` +
        `    fields_exclude: [amount, tax, base_amt]\n  - name: refunds\n    source: ${BQ_TABLE('refunds')}\n    fields:\n` +
        `      - name: id\n        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: r_id}]}\n` +
        `      - name: amount\n        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: r_amt}]}\n`;

    // Excluding fields asks in ONE run to exclude entity metrics AND model metrics calling AGG.
    const pField = loadProfileFile(exclFieldsYaml(), 'p');
    const fieldErrs = validateProfileCompleteness(m, pField, [], {
      document: 'commerce.yaml', refusesMissingText: false, defaultRefusesMissingText: false,
    });
    for (const want of [
      "profile 'p': metric 'orders.total' reaches 'orders.amount', which this profile excludes; add 'orders.total' to 'metrics_exclude'",
      "profile 'p': metric 'avg_order' reaches 'orders.amount', which this profile excludes; 'orders.total' via AGG, which reaches excluded field 'orders.amount'; add 'avg_order' to 'metrics_exclude'",
      "profile 'p': metric 'sql_agg' reaches 'orders.total' via AGG, which reaches excluded field 'orders.amount'; add 'sql_agg' to 'metrics_exclude'",
      "profile 'p': metric 'sql_both' reaches 'orders.both' via AGG, which reaches excluded fields 'orders.amount', 'orders.tax'; add 'sql_both' to 'metrics_exclude'",
      "profile 'p': metric 'sql_base' reaches 'orders.by_base' via AGG, which reaches excluded field 'orders.base_amt'; add 'sql_base' to 'metrics_exclude'",
    ]) {
      expect(fieldErrs, want).toContain(want);
    }
    expect(fieldErrs.filter(e => e.includes("metric 'avg_order'"))).toHaveLength(1);
    expect(fieldErrs.some(e => e.includes('refund_agg'))).toBe(false);

    // metrics_exclude: "*" drops all entity and model metrics and satisfies completeness.
    const pStar = loadProfileFile(exclFieldsYaml('metrics_exclude: "*"\n'), 'p');
    expect(validateProfileCompleteness(m, pStar, [], {
      document: 'commerce.yaml', refusesMissingText: false, defaultRefusesMissingText: false,
    })).toEqual([]);
    const prunedStar = pruneUnavailable(applyProfile(m, pStar), 'p');
    expect([prunedStar.model.metrics, prunedStar.model.entities.flatMap(e => e.metrics ?? [])]).toEqual([[], []]);
    expect(prunedStar.report.droppedMetrics.every(d => d.reason === 'excluded')).toBe(true);
  });

  test('skips BigQuery missing-text advice for model metrics calling AGG on an AGG(source.<measure>) metric', () => {
    const raw = doc({
      entities: [ent('orders', {
        fields: [fld('id', 'o_id', bq('o_id'))],
        metrics: [met('src_rev', 'AGG(source.total_rev)')],
      })],
      metrics: [
        met('m', 'AGG(orders.src_rev)'),
        met('m_quoted', 'AGG("ORDERS"."SRC_REV")'),
      ],
    });
    const loaded = loadModels(JSON.stringify(raw));
    expect(loaded.warnings).toEqual([]);
    const model = loaded.models[0];
    expect(placementProblems(model, 'commerce.yaml', new Set())).toEqual([]);
    // Fields never skip missing-dialect warnings, and non-BigQuery dialects still warn.
    expect(skipBigQueryAggWarning({sql: 'AGG(orders.src_rev)'}, 'field', ['BIGQUERY'], model.entities)).toBe(false);
    expect(skipBigQueryAggWarning({sql: 'AGG(orders.src_rev)'}, 'modelMetric', ['SPANNER'], model.entities)).toBe(false);
    expect(skipBigQueryAggWarning({sql: 'AGG(orders.src_rev)'}, 'modelMetric', ['BIGQUERY'], model.entities)).toBe(true);
    const p = loadProfileFile(
        `name: p\nentities:\n  - name: orders\n    source: ${BQ_TABLE('orders')}\n    fields:\n` +
        `      - name: id\n        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}\n`, 'p');
    expect(validateProfileCompleteness(model, p, [], {
      document: 'commerce.yaml', refusesMissingText: true, defaultRefusesMissingText: true,
    })).toEqual([]);
    const alloyP = loadProfileFile(
        `name: a\nentities:\n  - name: orders\n    source: ${ALLOY_TABLE('orders')}\n    fields:\n` +
        `      - name: id\n        expression: {nonportable_dialects: [{dialect: ALLOYDB, expression: o_id}]}\n`, 'a');
    expect(validateProfileCompleteness(model, alloyP, [], {
      document: 'commerce.yaml', refusesMissingText: true, defaultRefusesMissingText: true,
    }).join('\n')).toContain("metric 'm' has no expression for ALLOYDB or ANSI_SQL");

    // Spanner-deployed profile advises excluding dependent AGG metrics alongside an entity metric.
    const spModel = loadModels(JSON.stringify(doc({
      entities: [ent('orders', {
        fields: [fld('id', 'o_id', bq('o_id')), fld('amount', 'o_amt', bq('o_amt'))],
        metrics: [met('total', 'SUM(amount)'), met('standalone', 'COUNT(id)')],
      })],
      metrics: [{name: 'rev', expression: {sql: 'AGG(orders.total)', ...dial('SPANNER', '(SUM(orders.amount))')}}],
    }))).models[0];
    const spProf = loadProfileFile(
        `name: sp\nentities:\n  - name: orders\n    source: ${SPANNER_TABLE('orders')}\n    fields:\n` +
        `      - name: id\n        expression: {nonportable_dialects: [{dialect: SPANNER, expression: o_id}]}\n` +
        `      - name: amount\n        expression: {nonportable_dialects: [{dialect: SPANNER, expression: o_amt}]}\n`, 'sp');
    const spErrs = validateProfileCompleteness(spModel, spProf, [], {
      document: 'commerce.yaml',
      refusesMissingText: true,
      defaultRefusesMissingText: true,
      deployedToSpanner: true,
      sourceDialects: new Map([[SPANNER_DB, 'SPANNER']]),
    });
    expect(spErrs).toContain(
        "profile 'sp': metric 'orders.total' has no expression for SPANNER or ANSI_SQL, and this profile's sources are SPANNER; add it and dependent metric 'rev' to 'metrics_exclude', since Spanner has no measures");
    expect(spErrs).toContain(
        "profile 'sp': metric 'orders.standalone' has no expression for SPANNER or ANSI_SQL, and this profile's sources are SPANNER; add it to 'metrics_exclude', since Spanner has no measures");
  });

  test('Unicode regular identifiers resolve in AGG, bare E.m advice, cascading, and ASCII-only function checks', () => {
    const raw = doc({
      entities: [ent('orders', {
        fields: [fld('id', 'id', bq('id')), fld('amount', 'amount', bq('amount'))],
        metrics: [
          met('sales', 'SUM(amount)'),
          met('src_rev', 'AGG(source.amount)'),
        ],
      })],
      metrics: [
        met('folded_ok', 'AGG(orderſ.ſales)'),
        met('folded_src', 'AGG(orderſ.ſrc_rev)'),
        met('folded_bare', 'orderſ.ſales + 1'),
        met('folded_in_sum', 'SUM(orderſ.ſales)'),
        met('quoted_unicode', 'AGG("orderſ".sales)'),
      ],
    });
    const loaded = loadModels(JSON.stringify(raw));
    const model = loaded.models[0];
    expect(loaded.warnings.some(w => w.includes("'folded_src'"))).toBe(false);
    expect(expressionProblems(model, 'commerce.yaml').map(e => e.problem)).toEqual([
      "metric 'folded_bare' in model 'commerce' (commerce.yaml): 'orders.sales' is an entity-scoped metric; write AGG(orders.sales).",
      "metric 'folded_in_sum' in model 'commerce' (commerce.yaml): 'orders.sales' is an entity-scoped metric; it is already aggregated and cannot be used inside SUM. Use AGG(orders.sales) outside SUM.",
      "metric 'quoted_unicode' in model 'commerce' (commerce.yaml): 'AGG(\"orderſ\".sales)' references entity 'orderſ', which is not declared in model 'commerce'; AGG takes an entity-scoped metric written as 'entity.metric'.",
    ]);
    const p = loadProfileFile(
        `name: p\nentities:\n  - name: orders\n    source: ${BQ_TABLE('orders')}\n    fields:\n` +
        `      - name: id\n        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: id}]}\n` +
        `    fields_exclude: [amount]\n`, 'p');
    expect(pruneUnavailable(applyProfile(model, p), 'p').report.droppedMetrics).toEqual([
      {name: 'orders.sales', reason: 'field orders.amount is unbound', field: 'orders.amount'},
      {name: 'folded_ok', reason: 'metric orders.sales is unavailable: field orders.amount is unbound', via: 'orders.sales', field: 'orders.amount'},
    ]);
    // Function names match ASCII letters only (SQL:2003 5.2 SR 33), and quoted call names are never aggregate hosts.
    const idx = entityMetricsIndex(model.entities);
    expect(ossieMetricSql('ſum(orders.sales)', idx)?.columns[0]?.forbidsAggHost).toBeUndefined();
    expect(ossieMetricSql('"SUM"(orders.sales)', idx)?.columns[0]?.forbidsAggHost).toBeUndefined();
    expect(ossieMetricSql('aɡg(orders.sales)', idx)?.aggRefs).toEqual([]);
  });

  test('KCMD_OSSIE_0_3=0 parity leaves 0.2.0dev models unchanged', () => {
    withOssie03('0', () => {
      const m = loadModels(JSON.stringify({
        version: '0.2.0.dev0/google',
        semantic_model: [{
          name: 'commerce',
          entities: [{
            name: 'orders', source: BQ_TABLE('orders'), primary_key: ['id'],
            fields: [{name: 'id', expression: 'id'}, {name: 'amount', expression: 'amount'}],
          }],
          metrics: [
            {name: 'total', expression: 'SUM(orders.amount)'},
            {name: 'by_agg', expression: 'AGG(orders.amount)'},
            {name: 'over_m', expression: 'orders.total + 1'},
          ],
        }],
      })).models[0];
      expect(expressionProblems(m, 'commerce.yaml').map(e => e.problem)).toEqual([
        "metric 'over_m' in model 'commerce' (commerce.yaml): 'total' is a metric, and a metric over other metrics is not supported in this version; write the expression of 'total' in its place.",
      ]);
      const p = loadProfileFile(
          `name: p\nentities:\n  - name: orders\n    source: ${BQ_TABLE('orders')}\n    primary_key: [id]\n` +
          `    fields: [{name: id, expression: id}]\n    fields_exclude: [amount]\n`, 'p');
      expect(pruneUnavailable(applyProfile(m, p), 'p').report.droppedMetrics).toEqual([
        {name: 'total', reason: 'field orders.amount is unbound', field: 'orders.amount'},
        {name: 'by_agg', reason: 'field orders.amount is unbound', field: 'orders.amount'},
      ]);
      expect(validateProfileCompleteness(m, p)).toEqual([
        "profile 'p': metric 'total' reaches 'orders.amount', which this profile excludes; add 'total' to 'metrics_exclude'",
        "profile 'p': metric 'by_agg' reaches 'orders.amount', which this profile excludes; add 'by_agg' to 'metrics_exclude'",
      ]);
    });
  });
});
