// Unit tests for 0.3.0 entity-scoped metrics: IR, SQL helpers, loading,
// expression checks (including opaque nonportable_dialects), leaf/constraint
// rules, profiles, deployments, Spanner warnings, and KCMD_OSSIE_0_3=0 parity.

import {beforeAll, describe, expect, test} from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {expressionProblems} from '../../../src/libts/semantic/expression_checks';
import {allMetrics, SemanticModel} from '../../../src/libts/semantic/ir';
import {entityAndMetricWarnings, fromDocument, loadModels} from '../../../src/libts/semantic/loader';
import {ossieTree} from '../../../src/libts/semantic/ossie_parser';
import {applyProfile, loadProfileFile, profileProblems, pruneUnavailable, validateProfileCompleteness} from '../../../src/libts/semantic/resolve_profiles';
import {generateSpannerPropertyGraph} from '../../../src/libts/semantic/spanner';
import {aggSourceCalls, isOssieAggCall, loadSqlEngine, ossieAggCalls, ossieAggModifier, ossieColumns, ossieSourceQualifierMatches} from '../../../src/libts/semantic/sql_parser';
import {validateDeployments, validatePushRequirements} from '../../../src/libts/semantic/validate';
import {pinOssie03, withOssie03} from '../ossie03';

pinOssie03('1');
beforeAll(loadSqlEngine);

const BQ_TABLE = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
const BQ_GRAPH = (g = 'g') => `bigquery.googleapis.com/projects/p/datasets/d/propertyGraphs/${g}`;
const SP_TABLE = (t: string) => `spanner.googleapis.com/projects/p/instances/i/databases/db/tables/${t}`;
const SP_GRAPH = (g = 'g') => `spanner.googleapis.com/projects/p/instances/i/databases/db/graphs/${g}`;
const ALLOY_DB = 'alloydb.googleapis.com/projects/p/locations/us-central1/clusters/c/databases/db';
const ALLOY_TABLE = (t: string) => `${ALLOY_DB}/schemas/public/tables/${t}`;

const dialectExpr = (dialect: string, expression: string) => ({nonportable_dialects: [{dialect, expression}]});
const bq = (e: string) => dialectExpr('BIGQUERY', e);
const ansi = (e: string) => dialectExpr('ANSI_SQL', e);
const sp = (e: string) => dialectExpr('SPANNER', e);
const fld = (name: string, sql = name, extra: Record<string, unknown> = {}) => ({name, expression: {sql, ...extra}});
const met = (name: string, sql: string, extra: Record<string, unknown> = {}) => ({name, expression: {sql}, ...extra});
const ent = (name: string, opts: Record<string, unknown> = {}) => ({
  name, source: BQ_TABLE(name), primary_key: ['id'], fields: [fld('id')], ...opts,
});

function doc(opts: {flavor?: 'google'|'ossie'; entities?: any[]; metrics?: any[]; deployments?: any[]; constraints?: any[]} = {}) {
  const f = opts.flavor ?? 'google';
  return {
    version: f === 'ossie' ? '0.3.0.dev0' : '0.3.0.dev0/google',
    name: 'commerce',
    [f === 'ossie' ? 'datasets' : 'entities']: opts.entities ?? [ent('orders')],
    ...(opts.metrics ? {metrics: opts.metrics} : {}),
    ...(opts.deployments ? {deployments: opts.deployments} : {}),
    ...(opts.constraints ? {constraints: opts.constraints} : {}),
  };
}

const loadOne = (d: Record<string, unknown>) => loadModels(JSON.stringify(d)).models[0];
const checkExprs = (d: Record<string, unknown>, fieldsPruned = false) => {
  const model = loadOne(d);
  const warnings: string[] = [];
  return {model, errors: expressionProblems(model, 'commerce.yaml', fieldsPruned, warnings).map(e => e.problem), warnings};
};

describe('IR and Ossie SQL helpers', () => {
  test('allMetrics lists entity-scoped metrics in document order, then model-level metrics', () => {
    const model = loadOne(doc({
      entities: [
        ent('orders', {metrics: [met('m1', 'COUNT(id)'), met('m2', 'COUNT(*)')]}),
        ent('returns', {metrics: [met('m1', 'COUNT(id)')]}),
      ],
      metrics: [met('global_m', 'COUNT(orders.id)')],
    }));
    expect(allMetrics(model).map(m => [m.qualifiedName, m.owner?.name, m.metric.entity])).toEqual([
      ['orders.m1', 'orders', 'orders'], ['orders.m2', 'orders', 'orders'],
      ['returns.m1', 'returns', 'returns'], ['global_m', undefined, 'orders'],
    ]);
  });

  test('ossieColumns, AGG helpers, and aggSourceCalls handle modifiers, quoting, nesting, and skipAgg', () => {
    expect(ossieColumns('  ')).toEqual({columns: [], long: [], qualified: []});
    expect(ossieColumns('SELECT 1')).toBeUndefined();
    const skipped = ossieColumns('amount + "SOURCE"."AMT" + a.b.c + AGG(source.rev) FILTER (WHERE flag = 1)', true)!;
    expect(skipped).toEqual({
      columns: [
        {name: 'amount'},
        {qualifier: 'SOURCE', name: 'AMT', quotedQualifier: true, quotedName: true, written: '"SOURCE"."AMT"'},
        {name: 'flag'},
      ],
      long: ['a.b.c'],
      qualified: ['"SOURCE"."AMT"', 'a.b.c'],
    });
    expect(ossieColumns('AGG(source.rev) + amount', false)!.columns).toEqual([
      {qualifier: 'source', name: 'rev'}, {name: 'amount'},
    ]);

    expect(isOssieAggCall(ossieTree('"AGG"(source.m)')!)).toBe(false);
    expect([ossieAggCalls('"AGG"(source.m)'), ossieAggCalls('   '), ossieAggCalls('SELECT 1')]).toEqual([[], [], undefined]);
    for (const [sql, mod] of [
      ['AGG(source.m)', undefined],
      ['AGG(source.m) FILTER (WHERE x = 1)', 'a FILTER clause'],
      ['AGG(source.m) OVER ()', 'an OVER clause'],
      ['AGG(source.m) WITHIN GROUP (ORDER BY x)', 'a WITHIN GROUP clause'],
      ['AGG(source.m) WITHIN GROUP (ORDER BY x) FILTER (WHERE y = 1)', 'a WITHIN GROUP clause'],
      ['AGG(source.m) FILTER (WHERE x = 1) OVER ()', 'a FILTER clause'],
    ] as const) {
      const [c] = ossieAggCalls(sql)!;
      expect([isOssieAggCall(c.call), ossieAggModifier(c.call), c.modifier]).toEqual([true, mod, mod]);
    }
    expect(ossieAggCalls('AGG(AGG(source.m)) + agg("SOURCE".n)')!.map(c => [c.written, c.nested])).toEqual([
      ['AGG(AGG(source.m))', false], ['AGG(source.m)', true], ['agg("SOURCE".n)', false],
    ]);
    const qOf = (s: string) => { const t = ossieTree(s)!; return t.kind === 'reference' ? t.parts[0] : undefined!; };
    expect(['source.a', 'SoUrCe.a', '"SOURCE".a', '"source".a'].map(s => ossieSourceQualifierMatches(qOf(s))))
        .toEqual([true, true, true, false]);
    expect(aggSourceCalls({sql: 'AGG(source.a) + agg("SOURCE".b) + AGG(AGG(source.c)) + AGG(source.d) FILTER (WHERE x = 1)'}))
        .toEqual(['AGG(source.a)', 'agg("SOURCE".b)']);
    expect(aggSourceCalls({sql: 'AGG(*) + AGG(DISTINCT source.a) + AGG(source.a, source.b) + AGG(orders.a)'})).toEqual([]);
    expect(aggSourceCalls({})).toEqual([]);
  });
});

describe('loading and schema for 0.3.0 entity-scoped metrics', () => {
  test('loads in Google and vanilla flavors with metadata and third-party extensions', () => {
    for (const flavor of ['google', 'ossie'] as const) {
      const model = loadOne(doc({
        flavor,
        entities: [ent('orders', {metrics: [{
          name: 'order_count', expression: {sql: 'COUNT(id)', ...bq('COUNT(id)')},
          datatype: 'Integer', description: 'Total orders',
          ai_context: flavor === 'google' ? {synonyms: ['count']} : 'Total order count',
          nonportable_extensions: [{vendor_name: 'DBT', data: {meta: {owner: 'bi'}}}],
        }]})],
      }));
      const [m] = model.entities[0].metrics!;
      expect([m.name, m.entity, m.sql, m.type, m.description, m.customExtensions]).toEqual([
        'order_count', 'orders', 'COUNT(id)', 'Integer', 'Total orders',
        [{vendorName: 'DBT', data: {meta: {owner: 'bi'}}}],
      ]);
    }
  });

  test('refuses invalid entity-scoped metric keys, blocks, expressions, names, extension data, and __proto__', () => {
    const rawEnt = (metrics: any[], name: string|null = 'orders') =>
        ({...(name !== null ? {name} : {}), source: BQ_TABLE('orders'), metrics});
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['entity key in Google', doc({entities: [rawEnt([met('rev', 'COUNT(*)', {entity: 'orders'})])]}), "metric 'orders.rev': unknown key 'entity'"],
      ['entity key in vanilla', doc({flavor: 'ossie', entities: [rawEnt([met('rev', 'COUNT(*)', {entity: 'orders'})])]}), "metric 'orders.rev': unknown key 'entity'"],
      ['empty GOOGLE block in Google', doc({entities: [rawEnt([met('rev', 'COUNT(*)', {nonportable_extensions: [{vendor_name: 'GOOGLE', data: {}}]})])]}),
        "metric 'orders.rev': a 'GOOGLE' nonportable_extensions block is not accepted on an entity-scoped metric"],
      ['empty GOOGLE block in vanilla', doc({flavor: 'ossie', entities: [rawEnt([met('rev', 'COUNT(*)', {nonportable_extensions: [{vendor_name: 'GOOGLE', data: {}}]})])]}),
        "metric 'orders.rev': a '0.3.0.dev0' document cannot carry a 'GOOGLE' nonportable_extensions block on a dataset-scoped metric"],
      ['blank sql', doc({entities: [rawEnt([met('rev', '   ')])]}), "metric 'orders.rev': 'sql' of 'expression' is blank; write the metric's SQL"],
      ['bare string expr', doc({entities: [rawEnt([{name: 'rev', expression: 'COUNT(*)'}])]}), "metric 'orders.rev': a '0.3.0.dev0/google' document does not support the bare-string 'expression' shorthand"],
      ['METRIC() in sql', doc({entities: [rawEnt([met('rev', 'METRIC(COUNT(*))')])]}), "metric 'orders.rev': 'sql' of 'expression': METRIC is reserved for metric definition and cannot be called; remove the METRIC wrapper"],
      ['quoted AGG', doc({entities: [rawEnt([met('rev', '"AGG"(source.m)')])]}), `metric 'orders.rev': 'sql' calls the quoted name "AGG"`],
      ['unnamed metric', doc({entities: [rawEnt([{expression: {sql: 'COUNT(*)'}}])]}), "metric number 1 of entity 'orders'"],
      ['metric in unnamed entity', doc({entities: [rawEnt([met('rev', 'COUNT(*)', {entity: 'orders'})], null)]}), "metric 'rev' of entity number 1"],
      ['duplicate name', doc({entities: [rawEnt([met('rev', 'COUNT(*)'), met('REV', 'COUNT(*)')])]}), "entity 'orders': duplicate metric name 'REV' (case-insensitive collision with 'rev')"],
      ['invalid name', doc({entities: [rawEnt([met('1bad', 'COUNT(*)')])]}), "entity 'orders': Metric name '1bad' is not valid"],
      ['129-char name', doc({entities: [rawEnt([met('m'.repeat(129), 'COUNT(*)')])]}), 'is 129 characters long; names may be at most 128 characters.'],
    ];
    for (const [label, d, want] of cases) expect(() => loadModels(JSON.stringify(d)), label).toThrow(want);
    for (const badAgg of ['SUM(AGG(orders.amount))', 'SUM(AGG("source".m))']) {
      expect(() => loadModels(JSON.stringify(doc({entities: [rawEnt([met('rev', badAgg)])]}))), badAgg)
          .toThrow(/metric 'orders\.rev': 'sql' calls AGG inside SUM, and an aggregate without OVER cannot hold another aggregate; aggregate once$/);
    }

    const hdr = (flavor: 'google'|'ossie', prefix = '') =>
        `${prefix}version: ${flavor === 'ossie' ? '0.3.0.dev0' : '0.3.0.dev0/google'}\nname: commerce\n` +
        `${flavor === 'ossie' ? 'datasets' : 'entities'}:\n  - name: orders\n    source: ${BQ_TABLE('orders')}\n` +
        `    metrics:\n      - name: rev\n        expression:\n          sql: COUNT(*)\n`;
    for (const [label, yaml, want] of [
      ['YAML 1.1 date', `${hdr('google', '%YAML 1.1\n---\n')}        nonportable_extensions:\n          - vendor_name: DBT\n            data:\n              d: 2024-01-01\n`,
        "metric 'orders.rev': 'data' of entry 1 of 'nonportable_extensions' holds a value JSON cannot hold at 'd'"],
      ['inexact int', `${hdr('google')}        nonportable_extensions:\n          - vendor_name: DBT\n            data:\n              big: 9007199254740993\n`,
        "metric 'orders.rev': 'data' of entry 1 of 'nonportable_extensions'"],
      ['__proto__ in ext', `${hdr('google')}        nonportable_extensions:\n          - vendor_name: DBT\n            data:\n              __proto__: 1\n`,
        "metric 'orders.rev': 'data' of entry 1 of 'nonportable_extensions'"],
      ['__proto__ ai custom', `${hdr('google')}        ai_context:\n          custom:\n            __proto__: bad\n`,
        "metric 'orders.rev': custom ai_context member '__proto__' is not supported"],
      ['__proto__ ai direct', `${hdr('google')}        ai_context:\n          __proto__: bad\n`,
        "metric 'orders.rev': ai_context has an unrecognized key '__proto__'"],
      ['__proto__ vanilla ai', `${hdr('ossie')}        ai_context:\n          __proto__: bad\n`,
        "metric 'orders.rev': custom ai_context member '__proto__' is not supported"],
    ] as const) {
      expect(() => loadModels(yaml), label).toThrow(want);
    }
  });

  test('shared names, ANSI_SQL quote warnings, BigQuery AGG suppression, abstract block advice, and schema opacity', () => {
    const shared = loadOne(doc({
      entities: [
        ent('orders', {fields: [fld('amount', 'a')], metrics: [met('total', 'SUM(amount)')]}),
        ent('refunds', {fields: [fld('amount', 'a')], metrics: [met('total', 'SUM(amount)')]}),
      ],
      metrics: [met('total', 'SUM(orders.amount)')],
    }));
    expect(allMetrics(shared).map(m => m.qualifiedName)).toEqual(['orders.total', 'refunds.total', 'total']);

    const loaded = loadModels(JSON.stringify(doc({
      entities: [ent('orders', {
        fields: [fld('id', 'id', bq('id'))],
        metrics: [
          {name: 'one', expression: ansi('SUM("amount")')},
          {name: 'two', expression: ansi('SUM("amount") + SUM("tax")')},
        ],
      })],
    })));
    expect(loaded.warnings).toEqual([
      `metric 'orders.one': BigQuery reads "amount" in its 'ANSI_SQL' expression as text; ` +
          `if you meant a field or column, give it a 'BIGQUERY' expression that names it, in backticks when BigQuery needs them`,
      `metric 'orders.two': BigQuery reads "amount" and "tax" in its 'ANSI_SQL' expression as text; ` +
          `if you meant fields or columns, give it a 'BIGQUERY' expression that names each, in backticks when BigQuery needs them`,
    ]);
    loaded.models[0].excludedMetrics = ['orders.one'];
    const afterExcl = entityAndMetricWarnings(loaded.models[0]);
    expect([afterExcl.some(w => w.includes('orders.one')), afterExcl.some(w => w.includes('orders.two'))]).toEqual([false, true]);

    const schemaPath = path.resolve(__dirname, '../../../docs/semantic-model/ossie-google-schema-0.3.json');
    const desc: string = JSON.parse(fs.readFileSync(schemaPath, 'utf8')).$defs.EntityMetric.properties.expression.description;
    expect(desc).toContain('dialect entries are opaque to Ossie');
    expect(desc).not.toContain('entity-named qualifier gets a warning');

    expect(loadModels(JSON.stringify(doc({
      entities: [ent('orders', {
        fields: [fld('id', 'id', bq('id'))],
        metrics: [
          met('src_rev', 'AGG(source.m)'),
          {name: 'src_rev_ansi', expression: {sql: 'AGG(source.m)', ...ansi('SUM("amount")')}},
        ],
      })],
    }))).warnings).toEqual([]);
    expect(loadModels(JSON.stringify(doc({
      entities: [ent('orders', {
        source: ALLOY_TABLE('orders'),
        fields: [fld('id', 'id', dialectExpr('ALLOYDB', 'id'))],
        metrics: [met('src_rev', 'AGG(source.m)')],
      })],
    }))).warnings.some(w => w.includes("metric 'orders.src_rev'"))).toBe(true);
    expect(loadModels(JSON.stringify(doc({
      entities: [ent('orders', {
        source: SP_TABLE('orders'),
        fields: [fld('id', 'id', sp('id'))],
        metrics: [{name: 'src_rev_ansi', expression: {sql: 'AGG(source.m)', ...ansi('SUM("amount")')}}],
      })],
    })), {sourceDialects: new Map([[SP_TABLE('orders').replace(/\/tables\/.*$/, ''), 'SPANNER']])})
        .warnings.some(w => w.includes("metric 'orders.src_rev_ansi': Spanner reads \"amount\""))).toBe(true);

    const absBlock = (metrics: any[]) => JSON.stringify(doc({
      entities: [{name: 'orders', fields: [{name: 'id'}], metrics,
        nonportable_extensions: [{vendor_name: 'GOOGLE', data: {abstract: true}}]}],
    }));
    expect(() => loadModels(absBlock([met('rev', 'COUNT(*)')]), {bindingOptional: true})).toThrow('; remove it.');
    expect(() => loadModels(absBlock([]), {bindingOptional: true})).toThrow('write it as one.');
  });
});

describe('entity-scoped metric sql reference, source, AGG, and opaque dialect rules', () => {
  const withSql = (sql: string, extraMetrics: any[] = [], extraEntities: any[] = []) =>
      checkExprs(doc({
        entities: [
          ent('orders', {
            primary_key: ['order_id'],
            fields: [fld('order_id', 'o_id'), fld('amount', 'o_amt'), fld('order', 'o_num')],
            metrics: [met('rev', sql), ...extraMetrics],
          }),
          ...extraEntities,
        ],
      }));

  test('accepts valid fields, source.<col>, bare AGG(source.<m>), windowed AGG, and inherited fields', () => {
    const sourceEnt = ent('source', {primary_key: ['k'], fields: [fld('k')]});
    for (const sql of [
      'SUM(amount)', 'SUM(AMOUNT)', 'SUM("AMOUNT")', 'SUM("ORDER")',
      'SUM(source.raw_amount)', 'SUM(SOURCE.raw_amount)', 'SUM("SOURCE".raw_amount)', 'SUM(source.amount)',
      'AGG(source.total_rev)', 'agg(SOURCE.total_rev) / COUNT(DISTINCT order_id)', 'AGG("SOURCE".total_rev)',
      'SUM(AGG(source.m)) OVER ()', 'SUM(amount) OVER (ORDER BY AGG(source.m))',
    ]) {
      const r = withSql(sql, [], [sourceEnt]);
      expect([r.errors, r.warnings], sql).toEqual([[], []]);
    }
    const inherited = checkExprs(doc({
      entities: [
        {name: 'base', abstract: true, fields: [{name: 'base_amt'}]},
        ent('orders', {extends: ['base'], fields: [fld('id')], metrics: [met('rev', 'SUM(base_amt)')]}),
      ],
    }));
    expect(inherited.errors).toEqual([]);
  });

  test('refuses invalid refs, wrong-case quotes, sibling metrics, collisions, bad/modified/nested AGG, and source shadowing', () => {
    const sibling = [met('other_m', 'COUNT(order_id)')];
    const customers = [ent('customers')];
    for (const [label, sql, want] of [
      ['wrong-case quoted', 'SUM("amount")', `'"amount"' uses quoted name 'amount'; in Ossie SQL, a quoted name matches field 'orders.amount' only in upper case ('"AMOUNT"').`],
      ['wrong-case reserved', 'SUM("order")', `'"order"' uses quoted name 'order'; in Ossie SQL, a quoted name matches field 'orders.order' only in upper case ('"ORDER"').`],
      ['undeclared bare', 'SUM(raw_col)', `'raw_col' is not a declared or inherited field of entity 'orders'; reference fields of 'orders' by unqualified name or table columns as 'source.<column>'.`],
      ['quoted lowercase source', 'SUM("source".raw_col)', `in Ossie SQL, a quoted name matches 'source' only in upper case ('"SOURCE"').`],
      ['own qualifier', 'SUM(orders.amount)', `'orders.amount' in its 'sql' is a qualified reference;`],
      ['other qualifier', 'SUM(customers.id)', `'customers.id' in its 'sql' is a qualified reference;`],
      ['3-part source', 'SUM(source.a.b)', `'source.a.b' in its 'sql' is a qualified reference;`],
      ['3-part general', 'SUM(a.b.c)', `'a.b.c' in its 'sql' is a qualified reference;`],
      ['sibling bare', 'SUM(other_m)', `'other_m' is a metric, and a metric over other metrics is not supported in this version`],
      ['sibling quoted', 'SUM("OTHER_M")', `'other_m' is a metric, and a metric over other metrics is not supported in this version`],
      ['self-ref', 'SUM(rev)', `'rev' is not a declared or inherited field of entity 'orders'`],
      ['AGG bare field', 'AGG(amount)', `'AGG(amount)' is not valid in an entity-scoped metric's 'sql'; AGG in an entity-scoped metric takes a single 'source.<measure>' reference.`],
      ['AGG entity.field', 'AGG(orders.amount)', `'AGG(orders.amount)' is not valid`],
      ['AGG lowercase source', 'AGG("source".m)', `in Ossie SQL, a quoted name matches 'source' only in upper case ('"SOURCE"').`],
      ['AGG 3-part', 'AGG(source.a.b)', `'AGG(source.a.b)' is not valid`],
      ['AGG(*)', 'AGG(*)', `'AGG(*)' is not valid`],
      ['AGG DISTINCT', 'AGG(DISTINCT source.m)', `'AGG(DISTINCT source.m)' is not valid`],
      ['AGG 2 args', 'AGG(source.a, source.b)', `'AGG(source.a, source.b)' is not valid`],
      ['AGG 0 args', 'AGG()', `'AGG()' is not valid`],
      ['AGG arithmetic', 'AGG(source.a + 1)', `'AGG(source.a + 1)' is not valid`],
      ['AGG FILTER', 'AGG(source.m) FILTER (WHERE amount > 0)', `'AGG(source.m) FILTER (WHERE amount > 0)' has a FILTER clause; AGG takes no modifiers.`],
      ['AGG OVER', 'AGG(source.m) OVER ()', `'AGG(source.m) OVER ()' has an OVER clause; AGG takes no modifiers.`],
      ['AGG WITHIN GROUP', 'AGG(source.m) WITHIN GROUP (ORDER BY amount)', `'AGG(source.m) WITHIN GROUP (ORDER BY amount)' has a WITHIN GROUP clause; AGG takes no modifiers.`],
    ] as const) {
      expect(withSql(sql, sibling, customers).errors.join('\n'), label).toContain(want);
    }

    const nestedAgg = withSql('AGG(AGG(amount))');
    expect(nestedAgg.errors).toHaveLength(1);
    expect(nestedAgg.errors[0]).toContain("'AGG(AGG(amount))' is not valid");
    expect(withSql('AGG(amount) + AGG(amount)').errors).toHaveLength(1);
    expect(withSql('COUNT(order_id)', [met('AMOUNT', 'SUM(amount)')]).errors.join('\n'))
        .toContain("Metric 'orders.AMOUNT' in model 'commerce' (commerce.yaml) collides with field 'amount' on entity 'orders'");

    for (const badNested of [
      'SUM(AGG(source.m))', 'SUM(amount) FILTER (WHERE AGG(source.m) > 0)',
      'MEDIAN(AGG(source.m)) OVER ()', 'PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY AGG(source.m)) OVER ()',
    ]) {
      expect(() => withSql(badNested), badNested).toThrow('cannot hold another aggregate');
    }

    const shadowed = (sql: string, inherited = false) => checkExprs(doc({
      entities: inherited ? [
        {name: 'base', abstract: true, fields: [{name: 'Source'}]},
        ent('orders', {extends: ['base'], fields: [fld('id')], metrics: [met('rev', sql)]}),
      ] : [ent('orders', {fields: [fld('id'), fld('source', 'src_col')], metrics: [met('rev', sql)]})],
    }));
    expect([shadowed('SUM(source)').errors, shadowed('SUM(source)', true).errors]).toEqual([[], []]);
    const srcCol = shadowed('SUM(source.a) + SUM("SOURCE".b)', true);
    expect(srcCol.errors).toHaveLength(1);
    expect(srcCol.errors[0]).toContain("cannot use 'source' in 'sql' because entity 'orders' declares or inherits a field named 'source'");
    expect(shadowed('AGG(source.a) + AGG(source.b)').errors).toHaveLength(1);
    expect(shadowed('SUM(source.a) + AGG(source.b)').errors).toHaveLength(1);
    expect(shadowed('AGG(source.m)').errors[0]).toContain("cannot use 'source' in 'sql'");
    expect(shadowed('AGG(id)').errors[0]).toContain("the metrics of entity 'orders' cannot use AGG in 'sql' because its field named 'source' takes precedence");
    expect(shadowed('SUM("source".a)').errors[0]).not.toMatch(/source\.<column>|"SOURCE"/);
    expect(shadowed('SUM(missing)').errors[0]).not.toContain('source.<column>');
  });

  test('nonportable_dialects are opaque; metricNoSqlError runs even on broken extends', () => {
    for (const expr of [
      bq('SUM(source.raw_col)'), bq('SUM(orders.amount)'), bq('SUM(customers.id)'),
      bq('AGG(orders.amount)'), bq('SUM(other_m)'), bq('SUM(raw_col)'),
      ansi('SUM(orders.amount) + SUM(source.raw_col)'),
    ]) {
      const r = checkExprs(doc({
        entities: [
          ent('orders', {
            fields: [{name: 'id', expression: bq('id')}, {name: 'amount', expression: bq('amt')}],
            metrics: [{name: 'rev', expression: expr}, {name: 'other_m', expression: bq('COUNT(id)')}],
          }),
          ent('customers', {fields: [{name: 'id', expression: bq('id')}]}),
        ],
      }));
      expect([r.errors, r.warnings], JSON.stringify(expr)).toEqual([[], []]);
    }
    expect(checkExprs(doc({
      entities: [ent('orders', {fields: [{name: 'id', expression: bq('id')}], metrics: [{name: 'rev', expression: bq('(SELECT SUM(a) FROM t)')}]})],
    })).errors.join('\n')).toContain("metric 'orders.rev' in model 'commerce' (commerce.yaml): its 'BIGQUERY' SQL holds a query");
    const unread = checkExprs(doc({
      entities: [ent('orders', {fields: [{name: 'id', expression: bq('id')}], metrics: [{name: 'rev', expression: bq('SUM(???')}]})],
    }));
    expect([unread.errors, unread.warnings]).toEqual([[], [
      "metric 'orders.rev' in model 'commerce' (commerce.yaml): kcmd could not read its SQL, so the fields it reads were not checked.",
    ]]);

    const broken: SemanticModel = {
      version: '0.3.0.dev0/google', name: 'commerce', relationships: [], metrics: [],
      entities: [{name: 'orders', extends: ['missing_parent'], dataSource: BQ_TABLE('orders'), keys: ['id'],
        fields: [], metrics: [{name: 'empty_m', entity: 'orders', sql: '   '}]}],
    };
    expect(expressionProblems(broken, 'commerce.yaml')).toEqual([{
      item: {metric: 'orders.empty_m'},
      problem: "metric 'orders.empty_m' in model 'commerce' (commerce.yaml) has no SQL in 'expression'; write the metric's SQL.",
    }]);
  });
});

describe('leaves, descriptions, constraints, profiles, deployments, Spanner, and flag-off parity', () => {
  test('refuses non-leaf entity metrics, checks description length, and validates constraint refs', () => {
    const nonLeaf = loadOne(doc({
      entities: [
        {name: 'abs', abstract: true, fields: [{name: 'id'}], metrics: [met('m_abs', 'COUNT(id)')]},
        ent('parent', {metrics: [met('m_parent', 'COUNT(id)')]}),
        ent('child', {extends: ['parent']}),
      ],
    }));
    const errs = validatePushRequirements([{document: 'commerce.yaml', model: nonLeaf}]).join('\n');
    expect(errs).toContain("metric 'abs.m_abs' in model 'commerce' (commerce.yaml) belongs to 'abs', which is abstract");
    expect(errs).toContain("metric 'parent.m_parent' in model 'commerce' (commerce.yaml) belongs to 'parent', which is extended by another entity");

    const longDesc = loadOne(doc({entities: [ent('orders', {metrics: [met('rev', 'COUNT(id)', {description: 'x'.repeat(2001)})]})]}));
    expect(validatePushRequirements([{document: 'commerce.yaml', model: longDesc}]).join('\n'))
        .toContain("the description of metric 'orders.rev' is 2001 characters long");

    const constrained = loadOne(doc({
      entities: [
        ent('orders', {fields: [fld('id'), fld('amount', 'a')], metrics: [met('total_amount', 'SUM(amount)')]}),
        ent('customers'),
      ],
      constraints: [
        {name: 'ok_ref', judgment: 'orders.total_amount must be positive', on_violation: 'warn'},
        {name: 'bad_ref', judgment: 'customers.total_amount must be positive', on_violation: 'warn'},
      ],
    }));
    const cErrs = validatePushRequirements([{document: 'commerce.yaml', model: constrained}]);
    expect([cErrs.some(e => e.includes('ok_ref')), cErrs.some(e => e.includes('bad_ref') && e.includes('customers.total_amount'))])
        .toEqual([false, true]);
  });

  test('profiles validate metrics_exclude, field dependencies (sql + dialect), missing dialect text, and AlloyDB deployments', () => {
    const pair = loadOne(doc({
      entities: [ent('orders', {metrics: [met('total', 'COUNT(id)')]}), ent('refunds', {metrics: [met('total', 'COUNT(id)')]})],
    }));
    const okP = loadProfileFile('name: p\nmetrics_exclude:\n  - orders.total\n', 'p');
    expect(profileProblems(pair, okP)).toEqual([]);
    expect(profileProblems(pair, loadProfileFile('name: p\nmetrics_exclude:\n  - TOTAL\n  - nope\n', 'p'))).toEqual([
      "profile 'p': metric 'TOTAL' in 'metrics_exclude' is not in the logical model; " +
          "an entity-scoped metric is named with its entity, as 'orders.total' or 'refunds.total'",
      "profile 'p': metric 'nope' in 'metrics_exclude' is not in the logical model",
    ]);
    const prunedPair = pruneUnavailable(applyProfile(pair, okP), 'p');
    expect([prunedPair.model.entities[0].metrics, prunedPair.model.entities[1].metrics?.map(m => m.name)]).toEqual([[], ['total']]);
    expect(prunedPair.report.droppedMetrics).toEqual([{name: 'orders.total', reason: 'excluded'}]);
    const star = pruneUnavailable(applyProfile(pair, loadProfileFile('name: off\nmetrics_exclude: "*"\n', 'off')), 'off');
    expect(allMetrics(star.model)).toEqual([]);
    expect(star.report.droppedMetrics).toEqual([
      {name: 'orders.total', reason: 'excluded'}, {name: 'refunds.total', reason: 'excluded'},
    ]);

    const vanilla = loadOne(doc({flavor: 'ossie', entities: [ent('orders', {metrics: [met('cnt', 'COUNT(id)')]})]}));
    expect(profileProblems(vanilla, loadProfileFile('name: p\nmetrics_exclude:\n  - cnt\n', 'p'))).toEqual([
      "profile 'p': metric 'cnt' in 'metrics_exclude' is not in the logical model; " +
          "a dataset-scoped metric is named with its dataset, as 'orders.cnt'",
    ]);

    const model = loadOne(doc({
      entities: [
        {name: 'base', abstract: true, fields: [{name: 'base_amt'}]},
        ent('orders', {
          extends: ['base'],
          fields: [
            fld('id', 'o_id', bq('o_id')), fld('base_amt', 'b_amt', bq('b_amt')),
            fld('amount', 'o_amt', bq('o_amt')), fld('double_amt', 'orders.amount * 2', bq('orders.amount * 2')),
          ],
          metrics: [
            {name: 'by_field', expression: {sql: 'SUM(amount)', ...bq('SUM(amount)')}},
            {name: 'by_dangling', expression: {sql: 'SUM(double_amt)', ...bq('SUM(double_amt)')}},
            {name: 'by_inherited', expression: {sql: 'SUM(base_amt)', ...bq('SUM(base_amt)')}},
            {name: 'by_source', expression: {sql: 'SUM(source.amount)', ...bq('SUM(source.amount)')}},
            met('by_agg', 'AGG(source.amount)'),
            {name: 'by_raw_col', expression: {sql: 'SUM(amount)', ...bq('SUM(o_amt)')}},
            met('sql_field', 'SUM(amount)'), met('sql_quoted', 'SUM("AMOUNT")'),
            met('sql_source', 'SUM(source.amount)'), met('sql_only', 'COUNT(id)'),
          ],
        }),
      ],
    }));
    const excl = loadProfileFile(
        `name: p\nentities:\n  - name: orders\n    source: ${BQ_TABLE('orders')}\n` +
        `    fields:\n      - name: id\n        expression: {nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}\n` +
        `    fields_exclude: [amount, base_amt]\n`, 'p');
    const pruned = pruneUnavailable(applyProfile(model, excl), 'p');
    expect(pruned.model.entities[1].metrics?.map(m => m.name))
        .toEqual(['by_dangling', 'by_source', 'by_agg', 'by_raw_col', 'sql_source', 'sql_only']);
    expect(pruned.report.droppedMetrics).toEqual([
      {name: 'orders.by_field', reason: 'field orders.amount is unbound', field: 'orders.amount'},
      {name: 'orders.by_inherited', reason: 'field orders.base_amt is unbound', field: 'orders.base_amt'},
      {name: 'orders.sql_field', reason: 'field orders.amount is unbound', field: 'orders.amount'},
      {name: 'orders.sql_quoted', reason: 'field orders.amount is unbound', field: 'orders.amount'},
    ]);
    const compErrors = validateProfileCompleteness(model, excl, [], {
      document: 'commerce.yaml', refusesMissingText: true, defaultRefusesMissingText: true,
    });
    for (const expected of [
      "metric 'orders.by_field' reaches 'orders.amount', which this profile excludes; add 'orders.by_field' to 'metrics_exclude'",
      "metric 'orders.by_inherited' reaches 'orders.base_amt', which this profile excludes; add 'orders.by_inherited' to 'metrics_exclude'",
      "metric 'orders.sql_field' reaches 'orders.amount', which this profile excludes; add 'orders.sql_field' to 'metrics_exclude'",
      "metric 'orders.sql_quoted' reaches 'orders.amount', which this profile excludes; add 'orders.sql_quoted' to 'metrics_exclude'",
      "metric 'orders.sql_only' has no expression for BIGQUERY or ANSI_SQL, and this profile's sources are BIGQUERY; give it one, add one with 'kcmd import <file> --input first-party --flavor google --transpile', or add it to 'metrics_exclude'",
      "metric 'orders.sql_source' has no expression for BIGQUERY or ANSI_SQL, and this profile's sources are BIGQUERY; give it one, or add it to 'metrics_exclude'",
    ]) {
      expect(compErrors.some(e => e.includes(expected)), expected).toBe(true);
    }
    expect(compErrors.some(e => /orders\.(by_dangling|by_source|by_agg|by_raw_col)/.test(e))).toBe(false);
    expect(compErrors.some(e => e.includes("metric 'orders.sql_source' reaches"))).toBe(false);

    const alloyDefault = loadOne(doc({
      deployments: [{name: 'ad', target: ALLOY_DB}],
      entities: [ent('orders', {source: ALLOY_TABLE('orders'), fields: [fld('id', 'o_id'), {name: 'amount'}], metrics: [met('rev', 'SUM(amount)')]})],
    }));
    expect(validateDeployments(alloyDefault, 'commerce.yaml', {})).toEqual([
      "model 'commerce' (commerce.yaml) deployment 'ad' uses the model file's own bindings, " +
          "under which metric 'orders.rev' reads field 'orders.amount', which has no expression; " +
          'a deployment needs every field its metrics read bound.',
    ]);
    const alloyNamed = loadProfileFile(
        `name: ad_p\nentities:\n  - name: orders\n    source: ${ALLOY_TABLE('orders')}\n    primary_key: [id]\n` +
        `    fields:\n      - name: id\n        expression: {nonportable_dialects: [{dialect: ALLOYDB, expression: o_id}]}\n` +
        `      - name: amount\n        expression: {nonportable_dialects: [{dialect: ALLOYDB, expression: o_amt}]}\n`, 'ad_p');
    const wantAlloy = [
      "profile 'ad_p': metric 'orders.rev' has no expression for ALLOYDB or ANSI_SQL, " +
          "and this profile's sources are ALLOYDB; give it one, or add it to 'metrics_exclude'",
    ];
    expect(validateProfileCompleteness(alloyDefault, alloyNamed, [], {
      document: 'commerce.yaml', refusesMissingText: true, defaultRefusesMissingText: true,
    })).toEqual(wantAlloy);
    const undeployedWarns: string[] = [];
    expect(validateProfileCompleteness(alloyDefault, alloyNamed, undeployedWarns, {
      document: 'commerce.yaml', refusesMissingText: false, defaultRefusesMissingText: false,
    })).toEqual([]);
    expect(undeployedWarns).toEqual(wantAlloy);
  });

  test('BigQuery AGG(source.m) refusal, Spanner refusal and warnings, and KCMD_OSSIE_0_3=0 parity', () => {
    const bqAgg = loadOne(doc({
      deployments: [{name: 'bq1', target: BQ_GRAPH('g1')}, {name: 'bq2', target: BQ_GRAPH('g2')}],
      entities: [
        {name: 'base', abstract: true, fields: [fld('id', 'id', bq('id'))], metrics: [met('abs_rev', 'AGG(source.m)')]},
        ent('orders', {fields: [fld('id', 'id', bq('id'))], metrics: [met('rev', 'AGG(\n  -- note\n  source.m\n) + AGG(source.m)')]}),
      ],
    }));
    expect(validateDeployments(bqAgg, 'commerce.yaml', {})).toEqual([
      "model 'commerce' (commerce.yaml) deployments 'bq1' and 'bq2' target BigQuery, " +
          "where metric 'orders.rev' calls AGG(source.m); every kcmd source is a table, " +
          'which has no measures, so a graph deployment cannot run it.',
    ]);

    const exclBq = loadOne(doc({
      deployments: [{name: 'bq1', target: BQ_GRAPH('g1'), profile: 'no_agg'}],
      entities: [ent('orders', {fields: [fld('id', 'id', bq('id'))], metrics: [met('rev', 'AGG(source.m)')]})],
    }));
    exclBq.profiles = [loadProfileFile(
        `name: no_agg\nmetrics_exclude:\n  - orders.rev\nentities:\n  - name: orders\n    source: ${BQ_TABLE('orders')}\n`, 'no_agg')];
    expect(validateDeployments(exclBq, 'commerce.yaml', {})).toEqual([]);

    for (const entities of [
      [ent('orders', {fields: [fld('id', 'id', bq('id')), fld('source', 'src', bq('src'))], metrics: [met('rev', 'AGG(source.m)')]})],
      [
        ent('base', {fields: [fld('id', 'id', bq('id')), fld('Source', 'src', bq('src'))]}),
        ent('orders', {extends: ['base'], fields: [fld('id', 'id', bq('id'))], metrics: [met('rev', 'AGG(source.m)')]}),
      ],
      [ent('orders', {extends: ['missing_parent'], fields: [fld('id', 'id', bq('id'))], metrics: [met('rev', 'AGG(source.m)')]})],
    ]) {
      const m = loadOne(doc({deployments: [{name: 'bq1', target: BQ_GRAPH('g1')}], entities}));
      expect(validateDeployments(m, 'commerce.yaml', {})).toEqual([]);
    }

    const spNamed = loadOne(doc({
      deployments: [{name: 'sp', target: SP_GRAPH(), profile: 'sp_prof'}],
      entities: [ent('orders', {source: SP_TABLE('orders'), fields: [fld('id', 'id', sp('id'))], metrics: [met('rev', 'COUNT(id)')]})],
    }));
    spNamed.profiles = [loadProfileFile(`name: sp_prof\nentities:\n  - name: orders\n    source: ${SP_TABLE('orders')}\n`, 'sp_prof')];
    expect(validateDeployments(spNamed, 'commerce.yaml', {})).toEqual([
      "model 'commerce' (commerce.yaml) deployment 'sp' targets Spanner, which has no measures, " +
          "and profile 'sp_prof' leaves metric(s) 'orders.rev' available; name them in its " +
          `'metrics_exclude', or set it to "*".`,
    ]);
    const ddl03 = generateSpannerPropertyGraph(loadOne(doc({
      entities: [ent('orders', {source: SP_TABLE('orders'), fields: [{name: 'id', expression: sp('id')}], metrics: [met('rev', 'COUNT(id)')]})],
      metrics: [met('all_rev', 'COUNT(orders.id)')],
    })));
    expect(ddl03.warnings).toEqual([
      "metric 'orders.rev' is not emitted: Spanner Graph has no MEASURE, so metrics have no home in it",
      "metric 'all_rev' is not emitted: Spanner Graph has no MEASURE, so metrics have no home in it",
    ]);

    withOssie03('0', () => {
      expect(() => fromDocument({
        version: '0.2.0.dev0/google',
        semantic_model: [{name: 'commerce', entities: [{
          name: 'orders', source: BQ_TABLE('orders'), primary_key: ['id'],
          fields: [{name: 'id', expression: 'id'}], metrics: [{name: 'rev', expression: 'COUNT(id)'}],
        }]}],
      })).toThrow("unknown key 'metrics'");
      const loaded = loadModels(JSON.stringify({
        version: '0.2.0.dev0/google',
        semantic_model: [{
          name: 'commerce',
          entities: [{name: 'orders', source: SP_TABLE('orders'), primary_key: ['id'], fields: [{name: 'id', expression: 'id'}]}],
          metrics: [{name: 'all_rev', expression: 'COUNT(orders.id)'}],
        }],
      }));
      expect([loaded.warnings, loaded.models[0].entities[0].metrics, expressionProblems(loaded.models[0], 'commerce.yaml')]).toEqual([[], undefined, []]);
      expect(allMetrics(loaded.models[0]).map(m => m.qualifiedName)).toEqual(['all_rev']);
      expect(generateSpannerPropertyGraph(loaded.models[0]).warnings).toEqual([
        "metric 'all_rev' is not emitted: Spanner Graph has no MEASURE, so model-level metrics have no home in it",
      ]);
    });
  });
});
