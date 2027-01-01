// Adds translated target-dialect SQL entries to a Semantic Model's expressions
// by transpiling vendor SQL or ANSI_SQL that double-quotes column names.
//
// The loader (./loader) keeps every entry in `dialects`, while still picking a
// target/canonical `expression` valid against the target (GoogleSQL/ANSI) and,
// when the source supplied a vendor variant, the first vendor SQL in
// `importedExpression` (+ `importedDialect`). When a node carries ONLY vendor
// entries (with no target or `ANSI_SQL` entry) or carries an `ANSI_SQL` entry
// that quotes column names with double quotes (which BigQuery reads as string
// literals), this pass translates that source SQL into the target dialect and
// appends `{dialect: target, expression: sql}` to `dialects`.
//
// It never overwrites an existing dialect entry or `expression`: a node that
// already has a target-dialect entry, or an `ANSI_SQL` entry without
// double-quoted column names, is untouched, so a model authored in
// GoogleSQL/unquoted ANSI is unaffected and its goldens are stable.
//
// Design:
//   - Target-agnostic and non-mutating: `transpileModel(model, {target,
//     transpiler})` returns a `structuredClone`, so the portable IR is
//     preserved. The mechanism is injectable so tests run hermetically; the
//     default adapter is the @polyglot-sql/sdk Rust/WASM engine, bundled into
//     the tool -- there is no external runtime dependency to install.
//   - Graceful degradation: if the engine fails to initialize, errors, meets a
//     construct import does not translate (see "What import translates"
//     below), or would alter which entities an expression references
//     (the qualifier-preservation guard), the node is left as it is and a
//     warning is emitted -- never a throw.
//

import {loneColumn} from './graph_ddl';
import {allMetrics, Entity, Field, isFieldBound, OSSIE_0_3_VERSION, OSSIE_SQL, ProfileSpec, SemanticModel, SqlDialect} from './ir';
import {article, dialectLookupKey, entityWord, spannerDatabaseOf, writtenSource} from './loader';
import {declaredName, lowerAscii, NameLookup, qualifierCaseMiss, QuotedMatch} from './names';
import {OssieTarget, ossieToBigQuery, ossieToSpanner, OssieTranslateOptions} from './ossie_translate';
import {ancestorsOf, declaredFieldNames} from './resolve_inheritance';
import {excludedEntitiesOf, fieldsByEntity, profileFieldsByEntity, profileTranspileTargets, sourcesDialect} from './resolve_profiles';
import {columnReferences, entryQuotedMatch, sqlWithoutComments} from './sql_expr_utils';
import {isReservedKeyword, isSimpleIdentifier} from './sql_identifiers';
import {loadedSqlEngine, loadSqlEngine, mysqlForEngine, PolyglotEngine, SqlToken, sqlExpressionTree} from './sql_parser';

// The target dialect this pass rewrites into. The whole point of the pass is to
// reach GoogleSQL/BigQuery, so it is fixed rather than a knob; the polyglot
// adapter still accepts any target token for reuse/testing.
const DEFAULT_TARGET = 'BIGQUERY';

// One expression to transpile. `id` correlates a response to its request; the
// caller assigns it and never interprets it.
export interface TranspileRequest {
  id: string;
  dialect: string;  // source dialect, as authored (e.g. 'DATABRICKS')
  expression: string;
}

// The result for one request: exactly one of `sql` (success) or `error` (the
// expression could not be transpiled and should be left to the imported form).
// `reminders` holds a line for each form in `sql` whose value can differ from
// the source's in a way the author should check.
export interface TranspileResponse {
  id: string;
  sql?: string;
  error?: string;
  reminders?: readonly string[];
}

// The pluggable transpilation mechanism. Must return one response per request
// (order-independent; correlated by `id`) and must not throw -- an unavailable
// or failing engine is reported per-request via `error`.
export type SqlTranspiler = (requests: TranspileRequest[], target: string) =>
    Promise<TranspileResponse[]>;

export interface TranspileOptions {
  // Target dialect; defaults to 'BIGQUERY' and 'SPANNER'.
  target?: string;
  transpiler?: SqlTranspiler;  // mechanism; default `polyglotTranspiler`
  // Target dialects to translate into for `profile` of `model`, overriding
  // default targets when provided.
  profileTargets?: (profile: ProfileSpec, model: SemanticModel) => readonly SqlDialect[];
  // Source dialects read for Spanner databases (LoadOptions.sourceDialects),
  // used to identify Spanner profiles in `source.<column>` shadowing checks.
  sourceDialects?: ReadonlyMap<string, string>;
}

export interface TranspileResult {
  model: SemanticModel;
  warnings: string[];
}

// A field, metric or profile field binding: what `transpileModel` reads and
// writes on one node.
type TranspileNode = Pick<
    Field, 'sql'|'expression'|'dialects'|'importedExpression'|
    'importedDialect'>;

// A pending rewrite: the imported expression to transpile plus a callback that
// applies the resulting SQL to the (cloned) IR node.
interface Pending {
  request: TranspileRequest;
  target: string;                 // target dialect for this request
  ctx: string;                    // human label for diagnostics
  accept: (sql: string) => void;  // writes the transpiled SQL into the clone
  ossieOpts?: OssieTranslateOptions;
}

/**
 * Returns true if `expression`, read as generic SQL (`ANSI_SQL`), quotes a
 * column, table qualifier, or struct field with double quotes (`"..."`).
 *
 * The `ANSI_SQL` parser marks both `"..."` and `` `...` `` column identifiers
 * with `quoted: true`, whereas `BIGQUERY` marks only `` `...` `` as `quoted:
 * true` and treats `"..."` as a string literal (or fails to parse `."..."`).
 * Comparing how many `quotedNames` the two ASTs hold yields three cases:
 *   - `ANSI_SQL > BIGQUERY`: at least one column identifier is double-quoted
 *     (e.g., `"orders"."amount"` or `"amount"`).
 *   - `ANSI_SQL < BIGQUERY`: `expression` uses BigQuery-only syntax (such as a
 *     `# "comment"` line comment in `` `orders`.`col` # "comment" ``) that
 *     `BIGQUERY` parses while `ANSI_SQL` fails to parse (`count = 0`).
 *   - `ANSI_SQL === BIGQUERY`: any `"` is inside a string literal or comment
 *     (e.g., `` `orders`.`note` = 'a "quoted" ` string' ``), and any quoted
 *     column identifiers use backticks in both dialects.
 */
export function hasDoubleQuotedColumn(expression: string): boolean {
  if (!expression.includes('"')) return false;
  return quotedNames(sqlExpressionTree(expression, 'ANSI_SQL')).length >
      quotedNames(sqlExpressionTree(expression, 'BIGQUERY')).length;
}

/**
 * Returns the names that `expression` double-quotes, each once, for a
 * message: those the `ANSI_SQL` parser marks quoted that `expression` writes
 * in double quotes, else the first name it marks quoted.
 */
export function doubleQuotedNames(expression: string): string[] {
  const names = quotedNames(sqlExpressionTree(expression, 'ANSI_SQL'));
  const written =
      names.filter(n => expression.includes(`"${n.replaceAll('"', '""')}"`));
  return [...new Set(written.length ? written : names.slice(0, 1))];
}

/**
 * Returns the names of the quoted column, table qualifier, and struct field
 * identifiers (`quoted: true`) in a `@polyglot-sql/sdk` AST `node`, in tree
 * order, with a table qualifier before its column name.
 *
 * `@polyglot-sql/sdk` represents simple or table-qualified column references as
 * `{column: {name: {name, quoted}, table?: {name, quoted}}}` and chained
 * struct field accesses (such as `orders.addr."city"`) as
 * `{dot: {this: <base>, field: {name, quoted}}}`. When `sqlExpressionTree`
 * cannot parse an expression in the requested dialect, it returns `undefined`,
 * for which this function returns `[]`.
 */
function quotedNames(node: unknown): string[] {
  // Base case: `undefined` (when `sqlExpressionTree` fails to parse), `null`,
  // or primitive AST leaf values (`string`, `number`, `boolean`) have no quoted
  // column identifiers.
  if (!node || typeof node !== 'object') return [];
  const obj = node as Record<string, any>;
  const quoted = (id: any): string[] => id?.quoted === true ? [id.name] : [];
  // A `{column: {name, table}}` node represents a bare (`"col"`) or
  // table-qualified (`"orders"."col"`) column reference; take the optional
  // table qualifier and the column name separately whenever `quoted === true`.
  if (obj.column) {
    return [...quoted(obj.column.table), ...quoted(obj.column.name)];
  }
  // A `{dot: {this, field}}` node represents a struct subfield access (e.g.
  // `orders.addr."city"`); recurse into `this` for the base column or outer
  // struct path, and take `field` if `quoted === true`.
  if (obj.dot) {
    return [...quotedNames(obj.dot.this), ...quoted(obj.dot.field)];
  }
  // For any other AST container node (such as `sum`, `eq`, `case`) or array of
  // child AST nodes, recursively collect the names across all child values.
  return Object.values(obj).flatMap(quotedNames);
}

/**
 * Returns the source `{dialect, expression}` to translate into `target` for
 * `node`, or `undefined` when `node` should be left untouched.
 *
 * A field or metric is queued for translation when it has neither a `target`
 * entry nor an unquoted `ANSI_SQL` entry, selecting in order:
 *   1. Top-level `sql` (`OSSIE_SQL_2026`).
 *   2. An `ANSI_SQL` entry that double-quotes a column identifier.
 *   3. The first non-target vendor dialect entry (or `importedExpression`).
 */
function sourceToTranspile(
    node: TranspileNode, target: string):
    {dialect: string; expression: string}|undefined {
  // Parsed models store per-dialect SQL expressions in `node.dialects`.
  if (node.dialects?.length) {
    // Skip if `node` already has an explicit entry for the target dialect.
    if (node.dialects.some(d => d.dialect === target)) return undefined;
    // Skip if `node` has an `ANSI_SQL` entry without double-quoted identifiers,
    // since BigQuery already runs it.
    const ansi = node.dialects.find(d => d.dialect === 'ANSI_SQL');
    if (ansi && !hasDoubleQuotedColumn(ansi.expression)) return undefined;
    // Top-level `sql` is the primary portable source.
    if (node.sql !== undefined) {
      return {dialect: OSSIE_SQL, expression: node.sql};
    }
    if (ansi) return {dialect: 'ANSI_SQL', expression: ansi.expression};
    // Otherwise `node.dialects` contains only non-target vendor entries (such
    // as `SNOWFLAKE`), so transpile from the first entry. `loader.ts` and
    // `normalizeExpressionDialects` exclude `OSSIE_SQL_2026` from
    // `nonportable_dialects`.
    const first = node.dialects[0];
    return {dialect: first.dialect, expression: first.expression};
  }
  if (node.sql !== undefined) {
    return {dialect: OSSIE_SQL, expression: node.sql};
  }
  // Hand-built in-memory IR may omit `node.dialects` and set a bare
  // `node.expression` (implicitly `ANSI_SQL`); only transpile it when it
  // double-quotes a column identifier.
  if (node.expression !== undefined) {
    return hasDoubleQuotedColumn(node.expression) ?
        {dialect: 'ANSI_SQL', expression: node.expression} :
        undefined;
  }
  // Hand-built in-memory IR may omit `node.dialects` and carry only a
  // vendor-specific `importedExpression`; transpile it from `importedDialect`
  // (falling back to `ANSI_SQL` if `importedDialect` was omitted).
  if (node.importedExpression) {
    return {
      dialect: node.importedDialect || 'ANSI_SQL',
      expression: node.importedExpression,
    };
  }
  // The node has no SQL expression of any kind, so leave it untouched.
  return undefined;
}

/**
 * Returns `{dialect: OSSIE_SQL, expression: node.sql}` when `node` should be
 * translated to `SPANNER`, or `undefined` when it should be left untouched.
 * Translates only top-level `sql`, skipping nodes with an existing `SPANNER`
 * entry or an unquoted `ANSI_SQL` entry.
 */
export function sourceToTranspileSpanner(node: TranspileNode):
    {dialect: string; expression: string}|undefined {
  if (node.sql === undefined) return undefined;
  if (node.dialects?.some(d => d.dialect === 'SPANNER')) return undefined;
  const ansi = node.dialects?.find(d => d.dialect === 'ANSI_SQL');
  if (ansi && !hasDoubleQuotedColumn(ansi.expression)) return undefined;
  return {dialect: OSSIE_SQL, expression: node.sql};
}

type Ossie03Model = Pick<SemanticModel, 'entities'|'version'|'profiles'>;

// Whether `field`'s effective `target` binding reads table column `col` alone.
function fieldMatchesColumn(
    field: TranspileNode, col: string, entityNames: string[],
    target: OssieTarget = DEFAULT_TARGET): boolean {
  const own = field.dialects?.find(d => d.dialect === target)?.expression;
  const ansi = field.dialects?.find(d => d.dialect === 'ANSI_SQL')?.expression;
  const sql = own ?? (ansi !== undefined && !hasDoubleQuotedColumn(ansi) ? ansi : undefined) ??
      (target === 'SPANNER' ?
          spannerTranslation(field, entityNames) :
          bigQueryTranslation(field, entityNames));
  const lone = sql !== undefined ? loneColumn(sqlWithoutComments(sql)) : undefined;
  return lone !== undefined && lowerAscii(lone) === lowerAscii(col);
}

// Shared 0.3.0 translation context for `source.<column>` shadowing and `AGG(E.m)`.
function createOssie03Context(
    model: Ossie03Model, extraProfiles?: readonly ProfileSpec[],
    sourceDialects?: ReadonlyMap<string, string>, optimisticSpanner = false) {
  const entities = model.entities ?? [];
  const entityNames = entities.map(e => e.name);
  const entityLookup = new NameLookup(entityNames);
  const entityByName = new Map(entities.map(e => [e.name, e]));
  const stub: SemanticModel = {name: '', relationships: [], metrics: [], ...model, entities};
  const fieldNamesByEntity = declaredFieldNames(stub);
  const resolved = fieldsByEntity(stub);
  const profileInfo = [...new Set([...(model.profiles ?? []), ...(extraProfiles ?? [])])]
      .map(p => ({p, ...profileTranspileTargets(p, model, sourceDialects)}));
  const bqProfiles = profileInfo.filter(x => x.targets.includes('BIGQUERY')).map(x => x.p);
  const spKnownProfiles = profileInfo.filter(x => x.targets.includes('SPANNER')).map(x => x.p);
  const spUnreadProfiles = profileInfo.filter(x => x.unread.length > 0).map(x => x.p);
  const resolvedProfiles = new Map<ProfileSpec, Map<string, Map<string, Field>>>();
  const fieldsForProfile = (p: ProfileSpec) => {
    let byEntity = resolvedProfiles.get(p);
    if (!byEntity) {
      byEntity = profileFieldsByEntity(stub, p);
      resolvedProfiles.set(p, byEntity);
    }
    return byEntity;
  };

  return {
    entityMetricOpts(
        owner: Entity, metricName: string,
        target: OssieTarget = DEFAULT_TARGET): OssieTranslateOptions {
      const known = fieldNamesByEntity.get(owner.name)?.names ??
          new NameLookup((owner.fields ?? []).map(f => f.name));
      const hasSourceField = declaredName('source', false, known, 'anyCase') !== undefined;
      const qualifiedName = `${owner.name}.${metricName}`;
      const runsMetric = (p: ProfileSpec) =>
          !excludedEntitiesOf(p, entityByName).has(owner.name) &&
          p.metricsExclude !== '*' &&
          !(p.metricsExclude ?? []).includes(qualifiedName);
      const activeKnown =
          (target === 'SPANNER' ? spKnownProfiles : bqProfiles).filter(runsMetric);
      const activeUnread =
          target === 'SPANNER' ? spUnreadProfiles.filter(runsMetric) : [];
      const ownerResolved = resolved.get(owner.name);
      const ancestors = ancestorsOf(owner.name, entityByName);
      return {
        sourceScope: {
          hasSourceField,
          fields: known,
          shadowedField: (col: string) => {
            const fieldName = declaredName(col, false, known, 'anyCase');
            if (fieldName === undefined) return undefined;
            const lower = lowerAscii(fieldName);
            const matches = (p: ProfileSpec) => {
              const pf = fieldsForProfile(p).get(owner.name)?.get(fieldName);
              return Boolean(pf && isFieldBound(pf) && fieldMatchesColumn(pf, col, entityNames, target));
            };
            const optimistic = optimisticSpanner && target === 'SPANNER';
            const ownerSrc = writtenSource(owner).trim();
            const ownerKey = ownerSrc ? dialectLookupKey(ownerSrc) : undefined;
            const ownerLookedUp = owner.sourceDialect ?? (ownerKey ? sourceDialects?.get(ownerKey) : undefined);
            const ownerDialect = sourcesDialect({entities: [{...owner, sourceDialect: ownerLookedUp}]});
            const ownerOnTarget = target === 'BIGQUERY' ?
                ownerDialect === 'BIGQUERY' :
                ownerDialect === 'SPANNER' || (!optimistic && ownerDialect === null &&
                    spannerDatabaseOf(ownerSrc) !== undefined && ownerLookedUp === undefined);
            const hasActiveProfile = activeKnown.length > 0 || (optimistic && activeUnread.some(matches));
            if (ownerOnTarget || !hasActiveProfile) {
              const resolvedField = ownerResolved?.get(fieldName);
              const modelFields = resolvedField ?
                  [resolvedField] :
                  [owner, ...ancestors].flatMap(x => (x.fields ?? []).filter(f => lowerAscii(f.name) === lower));
              if (modelFields.some(f => !isFieldBound(f) || !fieldMatchesColumn(f, col, entityNames, target))) {
                return fieldName;
              }
            }
            for (const p of optimistic ? activeKnown : [...activeKnown, ...activeUnread]) {
              if (!matches(p)) return fieldName;
            }
            return undefined;
          },
        },
      };
    },
    modelMetricOpts(): OssieTranslateOptions {
      return {
        modelScope: {
          entities: entityLookup,
          fieldsOf: (entityName: string) => {
            const fields = fieldNamesByEntity.get(entityName)?.names;
            if (fields) return fields;
            const entity = entityByName.get(entityName);
            return entity ? new NameLookup((entity.fields ?? []).map(f => f.name)) : undefined;
          },
        },
        expandAgg: (entityPart, metricPart) => {
          const entityName = declaredName(entityPart.name, entityPart.quoted, entityLookup, 'upper');
          const entity = entityName !== undefined ? entityByName.get(entityName) : undefined;
          const metrics = entity?.metrics ?? [];
          const metricName = declaredName(metricPart.name, metricPart.quoted, metrics.map(m => m.name), 'upper');
          const metric = metricName !== undefined ? metrics.find(m => m.name === metricName) : undefined;
          if (!entity || metricName === undefined || metric?.sql === undefined) return undefined;
          const fields = fieldNamesByEntity.get(entity.name)?.names ??
              new NameLookup((entity.fields ?? []).map(f => f.name));
          return {entity: entity.name, metric: metricName, sql: metric.sql, fields};
        },
      };
    },
  };
}

/**
 * Adds translated target-dialect entries to fields, metrics, and profile field
 * bindings in `model`, returning a cloned model plus diagnostics. Without
 * `opts.target`, defaults to `BIGQUERY` and `SPANNER` from `sql`,
 * routing profile targets via `opts.profileTargets` when supplied.
 */
export async function transpileModel(
    model: SemanticModel,
    opts: TranspileOptions = {}): Promise<TranspileResult> {
  const transpiler = opts.transpiler ?? polyglotTranspiler;
  const clone: SemanticModel = structuredClone(model);
  const defaultTargets: readonly string[] = opts.target !== undefined ?
      [opts.target] :
      [DEFAULT_TARGET, 'SPANNER'];
  const entityNames = clone.entities.map(e => e.name);
  const word = entityWord(model);
  const warnings: string[] = [];

  await loadSqlEngine();
  const ctx03 = createOssie03Context(clone, undefined, opts.sourceDialects);
  const pending: Pending[] = [];
  const add = (
      node: TranspileNode, ctx: string, target: string,
      ossieOpts?: OssieTranslateOptions) => {
    const source = target === 'SPANNER' ?
        sourceToTranspileSpanner(node) :
        sourceToTranspile(node, target);
    if (!source) return;
    const id = String(pending.length);
    pending.push({
      request: {id, dialect: source.dialect, expression: source.expression},
      target,
      ctx,
      ossieOpts,
      accept: (sql: string) => {
        node.dialects = [
          ...(node.dialects ?? []),
          {dialect: target as SqlDialect, expression: sql},
        ];
      },
    });
  };

  for (const e of clone.entities) {
    for (const f of e.fields) {
      for (const t of defaultTargets) add(f, `field '${e.name}.${f.name}'`, t);
    }
  }
  for (const r of clone.relationships) {
    // Direct FK edges carry no expressions; only an association (junction
    // table) has edge-property fields, and only when hand-built IR supplies
    // them.
    for (const f of r.association?.fields ?? []) {
      for (const t of defaultTargets) {
        add(f, `relationship '${r.name}' field '${f.name}'`, t);
      }
    }
  }
  for (const {metric: m, owner, qualifiedName} of allMetrics(clone)) {
    for (const t of defaultTargets) {
      add(m, `metric '${qualifiedName}'`, t,
          owner ? ctx03.entityMetricOpts(owner, m.name, t === 'SPANNER' ? 'SPANNER' : DEFAULT_TARGET) :
                  ctx03.modelMetricOpts());
    }
  }
  for (const p of clone.profiles ?? []) {
    const pTargets = opts.profileTargets ?
        opts.profileTargets(p, clone) :
        defaultTargets;
    if (!pTargets.length) continue;
    for (const pe of p.entities) {
      for (const f of pe.fields ?? []) {
        for (const t of pTargets) {
          add(f, `profile '${p.name}': field '${pe.name}.${f.name}'`, t);
        }
      }
    }
  }

  if (!pending.length) return {model: clone, warnings};

  // kcmd's Ossie translator translates an OSSIE_SQL_2026 text to BigQuery or
  // Spanner, and the transpiler every other text.
  const isOssie = (p: Pending) =>
      p.request.dialect === OSSIE_SQL &&
      (p.target === DEFAULT_TARGET || p.target === 'SPANNER');
  const othersByTarget = new Map<string, TranspileRequest[]>();
  for (const p of pending) {
    if (isOssie(p)) continue;
    const list = othersByTarget.get(p.target);
    if (list) list.push(p.request);
    else othersByTarget.set(p.target, [p.request]);
  }
  const otherResponses: TranspileResponse[] = [];
  for (const [t, reqs] of othersByTarget) {
    otherResponses.push(...await transpiler(reqs, t));
  }
  const responses = [
    ...pending.filter(isOssie).map(
        p => ossieResponse(p.request, p.target as OssieTarget, p.ossieOpts)),
    ...otherResponses,
  ];
  const byId = new Map(responses.map(r => [r.id, r]));

  for (const p of pending) {
    const {ctx, request, target} = p;
    const res = byId.get(request.id);
    if (!res || res.sql === undefined) {
      const reason = res?.error ?? 'no result returned';
      warnings.push(
          `${ctx}: could not transpile '${request.dialect}' -> '${target}' (${
              reason}); left untranslated`);
      continue;
    }
    // Qualifier-preservation guard. The GoogleSQL emitters locate measures
    // and strip qualifiers by matching `<Entity>.` via `declaredName` with
    // `entryQuotedMatch(version, target)` (any ASCII case for BigQuery and
    // Spanner). A transpiler that emits a quoted qualifier the emitter cannot
    // match would drop or misplace the measure.
    const quotedMatch =
        entryQuotedMatch(clone.version ?? OSSIE_0_3_VERSION, target);
    const miss = miscasedQualifier(res.sql, target, entityNames, word, quotedMatch);
    if (miss === undefined) {
      warnings.push(
          `${ctx}: transpiled '${request.dialect}' -> '${target}' could not ` +
          `be parsed; qualifier check was skipped`);
    } else if (miss) {
      warnings.push(
          `${ctx}: transpiled '${request.dialect}' -> '${target}' but ${
              miss}; left untranslated`);
      continue;
    }
    p.accept(res.sql);
    warnings.push(`${ctx}: transpiled '${request.dialect}' -> '${target}'`);
    for (const reminder of res.reminders ?? []) warnings.push(`${ctx}: ${reminder}`);
    if (request.dialect === 'SQLSERVER') {
      warnings.push(
          `${ctx}: SQL Server text is translated to BigQuery on a ` +
          `best-effort basis, and the translator can get some T-SQL wrong; ` +
          `check the ${target} entry.`);
    }
  }

  return {model: clone, warnings};
}

// What qualifierCaseMiss says of the first column of `sql`, read in
// `target`, whose qualifier misses an entity of `entityNames` only by letter
// case. `word` is what it calls an entity. Null when no column has such a
// qualifier. Undefined when the parser cannot read `sql`.
function miscasedQualifier(
    sql: string, target: string, entityNames: string[],
    word: 'entity'|'dataset' = 'entity',
    quotedMatch: QuotedMatch = 'exact'): string|null|undefined {
  const columns = columnReferences(sql, target);
  if (columns === undefined) return undefined;
  for (const column of columns) {
    const miss = qualifierCaseMiss(column, entityNames, word, quotedMatch);
    if (miss !== undefined) return miss;
  }
  return null;
}

/** Optional model, metric, and profile context for `bigQueryTranslation` and `spannerTranslation`. */
export interface BigQueryTranslationContext {
  model?: Ossie03Model;
  owner?: Entity;
  metricName?: string;
  profiles?: readonly ProfileSpec[];
  sourceDialects?: ReadonlyMap<string, string>;
  optimisticSpanner?: boolean;
}

function metricOssieOpts(
    target: OssieTarget, ctx?: BigQueryTranslationContext): OssieTranslateOptions {
  if (ctx?.model && ctx.metricName !== undefined) {
    const mCtx = createOssie03Context(
        ctx.model, ctx.profiles, ctx.sourceDialects, ctx.optimisticSpanner);
    return ctx.owner ? mCtx.entityMetricOpts(ctx.owner, ctx.metricName, target) :
                       mCtx.modelMetricOpts();
  }
  return {};
}

/**
 * The BIGQUERY text `transpileModel`, with the default translator, gives
 * `node` in a model whose entities are `entityNames`, or undefined when it
 * gives none. Undefined until `loadSqlEngine()` has loaded the engine.
 */
export function bigQueryTranslation(
    node: TranspileNode, entityNames: string[],
    ctx?: BigQueryTranslationContext): string|undefined {
  const source = sourceToTranspile(node, DEFAULT_TARGET);
  const engine = loadedSqlEngine();
  if (!source || !engine) return undefined;
  const request = {id: '', ...source};
  const {sql} = source.dialect === OSSIE_SQL ?
      ossieResponse(request, DEFAULT_TARGET, metricOssieOpts(DEFAULT_TARGET, ctx)) :
      transpileWith(engine, request, polyglotDialect(DEFAULT_TARGET)!);
  if (sql === undefined) return undefined;
  const version = ctx?.model?.version ?? OSSIE_0_3_VERSION;
  return miscasedQualifier(
             sql, DEFAULT_TARGET, entityNames, 'entity',
             entryQuotedMatch(version, DEFAULT_TARGET)) ?
      undefined :
      sql;
}

/**
 * The SPANNER text `transpileModel` gives `node` from its `sql` expression in
 * a model whose entities are `entityNames`, or undefined when it gives
 * none. Undefined until `loadSqlEngine()` has loaded the engine.
 */
export function spannerTranslation(
    node: TranspileNode, entityNames: string[],
    ctx?: BigQueryTranslationContext): string|undefined {
  const source = sourceToTranspileSpanner(node);
  if (!source || !loadedSqlEngine()) return undefined;
  const {sql} = ossieResponse(
      {id: '', ...source}, 'SPANNER', metricOssieOpts('SPANNER', ctx));
  if (sql === undefined) return undefined;
  const version = ctx?.model?.version ?? OSSIE_0_3_VERSION;
  return miscasedQualifier(
             sql, 'SPANNER', entityNames, 'entity',
             entryQuotedMatch(version, 'SPANNER')) ?
      undefined :
      sql;
}

/**
 * Whether `transpileModel`, with the default translator, gives `node` a
 * BIGQUERY text in a model whose entities are `entityNames`. False until
 * `loadSqlEngine()` has loaded the engine.
 */
export function translatesToBigQuery(
    node: TranspileNode, entityNames: string[],
    ctx?: BigQueryTranslationContext): boolean {
  return bigQueryTranslation(node, entityNames, ctx) !== undefined;
}

// The answer of kcmd's Ossie translator to `r`, an OSSIE_SQL_2026 text.
function ossieResponse(
    r: TranspileRequest, target: OssieTarget = DEFAULT_TARGET,
    opts?: OssieTranslateOptions): TranspileResponse {
  return {
    id: r.id,
    ...(target === 'SPANNER' ? ossieToSpanner(r.expression, opts) :
                               ossieToBigQuery(r.expression, opts)),
  };
}


// --- polyglot-sql adapter (the default mechanism) ----------------------------

// Maps our dialect tokens (as authored in the AI-first format) to the
// @polyglot-sql/sdk dialect names (lower-case). ANSI_SQL maps to the engine's
// dialect-neutral 'generic' parser. An unknown token has no mapping and
// degrades to a per-request error (the imported form + warning).
const POLYGLOT_DIALECTS: Record<string, string> = {
  ANSI_SQL: 'generic',  // the engine's dialect-neutral parser
  BIGQUERY: 'bigquery',
  SPANNER: 'bigquery',
  POSTGRES: 'postgresql',
  ALLOYDB: 'postgresql',
  MYSQL: 'mysql',
  SQLSERVER: 'tsql',
  SNOWFLAKE: 'snowflake',
  DATABRICKS: 'databricks',
};

function polyglotDialect(token: string): string|undefined {
  if (!token) return undefined;
  return POLYGLOT_DIALECTS[token.toUpperCase()];
}

/**
 * The default {@link SqlTranspiler}: transpiles via the embedded
 * @polyglot-sql/sdk Rust/WASM engine. There is no external runtime dependency
 * -- the WASM blob is bundled into the tool. It never throws: an engine that
 * fails to initialize yields an `error` response for every request, and a
 * per-request parse failure or unsupported dialect yields an `error` for just
 * that request, so the caller degrades to the imported form + warning.
 */
export const polyglotTranspiler: SqlTranspiler = async (requests, target) => {
  if (!requests.length) return [];
  // Map the target to the engine's write dialect. A known token that maps to
  // 'generic' (ANSI_SQL) means dialect-neutral output and must be preserved.
  // An unknown target is an error for every request (symmetric with an unknown
  // source dialect below) rather than a silent fallback to BigQuery, which would
  // emit the wrong dialect while the caller's warning claimed the requested one.
  const write = polyglotDialect(target);
  if (write === undefined)
    return requests.map(
        r => ({id: r.id, error: `unsupported target dialect '${target}'`}));

  let engine: PolyglotEngine;
  try {
    engine = await loadSqlEngine();
  } catch (err) {
    const reason = `SQL transpiler engine unavailable: ${errMessage(err)}`;
    return requests.map(r => ({id: r.id, error: reason}));
  }

  return requests.map(r => transpileWith(engine, r, write));
};

// The engine's answer to `r`, with `write` as the engine's target dialect.
function transpileWith(
    engine: PolyglotEngine, r: TranspileRequest,
    write: string): TranspileResponse {
  const read = polyglotDialect(r.dialect);
  if (read === undefined)
    return {id: r.id, error: `unsupported source dialect '${r.dialect}'`};
  // A SPANNER text is BigQuery's SQL, and the lists below name its rules
  // 'spanner'.
  const spanner = r.dialect.toUpperCase() === 'SPANNER';
  try {
    // A text already in the target dialect needs no translation.
    if (read === write && !spanner) return {id: r.id, sql: r.expression};
    const source = read === 'mysql' ? mysqlCompounds(engine, mysqlForEngine(r.expression)) : r.expression;
    // A comment that starts the text keeps the engine from translating the
    // functions in it, so the engine reads the text after it.
    const {text, comments} = sqlComments(engine, source, read);
    let repaired: {sql: string}|{error: string};
    if (write === 'bigquery') {
      const tree = sourceTree(text, r.dialect, read);
      const rules = spanner ? 'spanner' : read;
      const named = () => {
        const found = unknownConstruct(engine, tree, rules);
        return found && writtenName(engine, text, r.dialect, read, rules, found);
      };
      // BigQuery refuses a name that holds a backtick or a backslash, and the
      // engine writes such a name as another name.
      const oddName = quotedNames(tree).some(n => /[`\\]/.test(n)) &&
          'a name that holds a backtick or a backslash';
      const unknown = misreadToken(engine, source, read) ?? (oddName ||
          (tree ? (named() || (hasDisallowedUnaryPlus(engine, text, r.dialect, read, tree) ? 'unary +' : undefined)) :
                  'a text it cannot read as one expression'));
      if (unknown) return {id: r.id, error: `kcmd does not translate ${unknown}`};
      if (spanner) repaired = spannerForBigQuery(engine, tree);
    }
    repaired ??= engineTranslation(engine, text, r.dialect, read, write);
    if ('error' in repaired) return {id: r.id, error: repaired.error};
    // Each comment the engine did not keep goes last, as often as the text
    // writes it more than the translation does. Both count, by the engine's
    // tokens, only the comments outside strings.
    const sql = commentsAsWritten(engine, repaired.sql, write, comments);
    const kept = sqlComments(engine, sql, write).comments.map(squash);
    const dropped = comments.filter(c => {
      const i = kept.indexOf(squash(c));
      if (i >= 0) kept.splice(i, 1);
      return i < 0;
    });
    return {id: r.id, sql: [sql, ...dropped].join(' ')};
  } catch (err) {
    return {id: r.id, error: errMessage(err)};
  }
}

// `s`, a block comment, without the white space at the start and the end of
// its text, to compare a comment the engine writes another way than
// sqlComments writes it. The engine adds a space after `/*` and before `*/`
// where the text has none, and sqlComments trims the text of a line comment.
function squash(s: string): string {
  return s.replace(/^\/\*\s*/, '/*').replace(/\s*\*\/$/, '*/');
}

// `sql`, the engine's translation into its dialect `write` of a text with
// `comments` (see sqlComments), with each of those comments as often as the
// text writes it. The engine writes a comment once for each node that ends
// where it stands, so `x = y -- c` becomes `x = y /* c */ /* c */`, and it may
// write a copy after the next operator. Each copy past that count is removed,
// with the spaces before it. The text between two tokens holds only spaces and
// comments.
function commentsAsWritten(engine: PolyglotEngine, sql: string, write: string, comments: string[]): string {
  const tokens = engine.tokenize(sql, write).tokens;
  if (!tokens) return sql;
  const left = new Map<string, number>();
  comments.forEach(c => left.set(squash(c), (left.get(squash(c)) ?? 0) + 1));
  const chars = [...sql];
  let out = '';
  let end = 0;
  for (const {span} of [...tokens, {span: {start: chars.length, end: chars.length}}]) {
    out += chars.slice(end, span.start).join('').replace(/\s*(\/\*[\s\S]*?\*\/)/g, (copy, c) => {
      const n = left.get(squash(c));
      if (n !== undefined) left.set(squash(c), n - 1);
      return n === undefined || n > 0 ? copy : '';
    });
    out += chars.slice(span.start, span.end).join('');
    end = span.end;
  }
  return out;
}

// The engine's translation of `text`, an expression in `dialect` that the
// engine reads as `read`, into the engine's dialect `write`, repaired for
// BigQuery, or an error.
function engineTranslation(
    engine: PolyglotEngine, text: string, dialect: string, read: string,
    write: string): {sql: string}|{error: string} {
  const prepared = write === 'bigquery' ? forBigQuery(engine, text, dialect, read) : {sql: text};
  if ('error' in prepared) return prepared;
  const sql = prepared.sql;
  // The engine reads some expressions only after SELECT, such as one that
  // starts with `((`. T-SQL reads `SELECT a = b` as an alias, so the engine
  // reads the expression alone first. After SELECT, the engine writes the
  // functions of a comparison or a CASE before a comment as the source does,
  // so it reads the expression there without its comments. transpileWith puts
  // them last. The engine reads a text that starts with a statement word alone
  // as that statement, such as PostgreSQL's `call = 'inbound'` with a column
  // named call. When the engine cannot read the text alone, the translation
  // after SELECT is taken whenever the engine gives one, and `repairForBigQuery`
  // refuses it for `write === 'bigquery'` if it does not parse as one BigQuery
  // expression. When the text alone gives SQL that is not one BigQuery
  // expression, or reads as a statement, the translation after SELECT is taken
  // only when it is a BigQuery expression, and otherwise the text is not
  // translated.
  let res = engine.transpile(sql, read, write);
  const isExpression = (r: typeof res) =>
      r.sql?.length === 1 && sqlExpressionTree(r.sql[0], 'BIGQUERY') !== undefined;
  const chars = [...sql];
  const code = (engine.tokenize(sql, read).tokens ?? [])
      .map(t => chars.slice(t.span.start, t.span.end).join('')).join(' ');
  const statement = res.success && write === 'bigquery' &&
      (!isExpression(res) || readsAsStatement(engine, code, read));
  if (!res.success || statement) {
    const selected = engine.transpile(`SELECT ${code}`, read, write);
    const written = {...selected, sql: selected.sql?.map(s => s.replace(/^SELECT /, ''))};
    if (selected.success && (!statement || isExpression(written))) res = written;
    else if (statement) return {error: 'kcmd does not translate a text it cannot read as one expression'};
  }
  if (!res.success || !res.sql || res.sql.length === 0)
    return {error: res.error ?? 'transpilation produced no output'};
  // A field/metric is a single scalar expression, so the engine should
  // return exactly one statement. More than one means the input was not a
  // lone expression; taking [0] would silently drop the rest, so reject it.
  if (res.sql.length > 1)
    return {error: `expected a single expression but got ${res.sql.length} statements`};
  return write === 'bigquery' ? repairForBigQuery(engine, res.sql[0], read) :
                                {sql: res.sql[0]};
}

// Whether the engine reads `code`, a text without comments in its dialect
// `read`, alone as another kind of node than the expression it reads after
// SELECT. A text that starts with a statement word reads alone as that
// statement.
function readsAsStatement(engine: PolyglotEngine, code: string, read: string): boolean {
  const kind = (node: any) => Object.keys(node ?? {})[0];
  const selected = kind((engine.parse(`SELECT ${code}`, read).ast?.[0] as any)?.select?.expressions?.[0]);
  return selected !== undefined && kind(engine.parse(code, read).ast?.[0]) !== selected;
}

// The text after the comments that start `sql`, in the engine's dialect
// `read`, and every comment in `sql`, each written as a block comment, as the
// engine writes a `--` comment. A comment marker inside a comment gets a space,
// since BigQuery does not nest comments.
function sqlComments(engine: PolyglotEngine, sql: string, read: string):
    {text: string; comments: string[]} {
  const tokens = engine.tokenize(sql, read).tokens ?? [];
  const comments = tokens.flatMap(t => [...t.comments, ...t.trailing_comments])
      .map(c => c.startsWith('/*') ? c.slice(2, -2) : ` ${c.trim()} `)
      .map(c => `/*${c.replaceAll('/*', '/ *').replaceAll('*/', '* /')}*/`);
  const start = tokens[0]?.comments.length ? tokens[0].span.start : 0;
  return {text: [...sql].slice(start).join(''), comments};
}

// The first token of `sql`, a text in the engine's dialect `read`, that the
// engine reads another way than the source, named for a message, or undefined.
// A date part written as a quoted name, such as DATEADD("day", 1, d),
// DATEADD([day], 1, d) or DATEADD(("day"), 1, d), is a column or an error in
// the source, and the engine reads it as the part. A function is read by the
// dialect's table, so Databricks' dateadd(d, 7) has no part. A SPANNER text,
// which the engine reads as BigQuery's SQL, names its date parts last.
// MySQL runs the SQL in a /*! comment, which the engine keeps as a comment, and
// reads a /*+ comment as an optimizer hint. MySQL and Databricks keep the
// backslash of \% and \_ in a string, which LIKE reads as a literal % or _,
// and the engine drops it. Databricks reads 'it''s' as two strings joined,
// and the engine as one string with a quote.
function misreadToken(engine: PolyglotEngine, sql: string, read: string):
    string|undefined {
  const tokens = engine.tokenize(sql, read).tokens ?? [];
  const table = DATE_TABLES[read];
  // The date-part function whose first argument starts at token `i`, perhaps
  // in parentheses, or undefined.
  const partFunction = (i: number) => {
    let j = i - 1;
    while (tokens[j]?.token_type === 'L_PAREN') j--;
    const fn = String(tokens[j]?.text).toUpperCase();
    const part = table?.functions[fn] ? table.functions[fn] === 'part' : !!PART_FUNCTIONS[fn]?.includes(read);
    return tokens[j]?.token_type === 'VAR' && part ? fn : undefined;
  };
  const quoted = read === 'bigquery' ? undefined :
      tokens.map((t, i) => t.token_type === 'QUOTED_IDENTIFIER' ? partFunction(i) : undefined).find(f => f);
  if (quoted) return `${quoted} with a quoted part`;
  if (read !== 'mysql' && read !== 'databricks') return undefined;
  const chars = [...sql];
  for (const t of tokens) {
    const comments = [...t.comments, ...t.trailing_comments];
    if (read === 'mysql' && comments.some(c => c.startsWith('/*!'))) {
      return 'a MySQL executable comment';
    }
    if (read === 'mysql' && t.token_type === 'HINT') return 'a MySQL optimizer hint';
    const written = chars.slice(t.span.start, t.span.end).join('');
    if (t.token_type.endsWith('STRING') && /(^|[^\\])(\\\\)*\\[%_]/.test(written)) {
      return `a string with ${/\\%/.test(written) ? '\\%' : '\\_'}`;
    }
    if (read === 'databricks' && t.token_type.endsWith('STRING') &&
        written.slice(1, -1).includes("''")) {
      return "a string with ''";
    }
  }
  return undefined;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// --- What import translates ---------------------------------------------------
//
// Import translates a text only when every construct in it is on the lists
// below, each of which gives the source's value in BigQuery for ordinary data
// under the source's default settings, whatever the column types are. The
// exception is a MySQL date column plus a number, which is a number in MySQL
// and a date in BigQuery. Import cannot see a column's BigQuery type either.
// BigQuery rejects a translation that needs another type for a column, such as
// a DATETIME column compared with the current TIMESTAMP, and the author fixes
// that BIGQUERY entry. The engine writes the BigQuery SQL, and "BigQuery repairs"
// below rewrite what it writes wrong.

// The dialects that import translates from, by the engine's name, and
// 'spanner' for a SPANNER text, which the engine reads as BigQuery's SQL.
const DIALECTS = ['postgresql', 'mysql', 'tsql', 'snowflake', 'databricks', 'generic', 'spanner'];
const except = (...left: string[]) => DIALECTS.filter(d => !left.includes(d));

// The dialects that convert text, numbers and dates into each other where
// BigQuery needs a cast.
const CONVERTING = new Set(['mysql', 'tsql']);

// The kinds of node import translates, with the dialects it translates each
// from. PostgreSQL and SQL Server divide two integers as an integer, and SQL
// Server also averages them as an integer. MySQL rounds a quotient or an
// average to four decimal places. MySQL's LENGTH counts bytes, and SQL
// Server's LEN leaves out trailing spaces. The engine keeps the name of SQL
// Server's IIF, which BigQuery does not have, and writes its || as BigQuery's
// +. An ANSI_SQL text runs by the rules of its tables' database, so its `/`
// of two integers is an integer on PostgreSQL tables, and its AVG of integers
// an integer on SQL Server tables. A SPANNER text gives
// BigQuery's value except where Spanner applies its default time zone (see
// "SPANNER texts" below). PI() gives the double nearest pi in PostgreSQL,
// MySQL, SQL Server, Snowflake and Databricks, as BigQuery's ACOS(-1) does.
// ANSI SQL, Spanner and BigQuery have no PI(). RANDOM() gives a double from 0
// to 1 in PostgreSQL and Databricks, as BigQuery's RAND() does, and a 64-bit
// integer in Snowflake.
const KINDS: Record<string, string[]> = Object.fromEntries([
  ...['annotated', 'column', 'literal', 'boolean', 'null', 'paren', 'neg', 'add', 'sub',
      'mul', 'eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'and', 'or', 'not', 'between',
      'in', 'is_null', 'case', 'coalesce', 'sum', 'count', 'min', 'max', 'trim',
      'upper', 'lower', 'like', 'abs', 'floor', 'ceil', 'cast'].map(kind => [kind, DIALECTS]),
  ['try_cast', except('spanner')],
  ['pi', except('generic', 'spanner')], ['random', ['postgresql', 'databricks']],
  ['div', ['snowflake', 'databricks', 'spanner']], ['avg', except('mysql', 'tsql', 'generic')],
  ['length', except('mysql', 'tsql')],
  ['concat', except('tsql')], ['nvl', ['snowflake', 'databricks']],
  ['if_func', ['mysql', 'snowflake', 'databricks', 'spanner']], ['extract', except('tsql')],
  ...['safe_cast', 'round', 'timestamp', 'at_time_zone', 'interval'].map(
      kind => [kind, ['spanner']]),
  ...['year', 'quarter', 'month', 'day', 'hour', 'minute'].map(
      kind => [kind, ['mysql', 'snowflake', 'databricks', 'tsql']]),
]);

// The functions import translates, by name, with the dialects it translates
// each from and the fewest and most arguments it takes. PostgreSQL's and SQL
// Server's CONCAT skip a NULL, where BigQuery's gives NULL. PostgreSQL and
// MySQL round a FLOAT halfway between two numbers to the even one, and
// Databricks rounds a DOUBLE through its shortest decimal text. An ANSI_SQL
// ROUND of a FLOAT rounds to the even number on PostgreSQL tables.
// DATE_TABLES lists the functions that give the current date or timestamp or
// add a unit. SPANNER_FUNCTIONS below lists Spanner's.
const FUNCTIONS: Record<string, [string[], number, number]> = {
  NULLIF: [except('spanner'), 2, 2],
  CONCAT: [['mysql', 'snowflake', 'databricks'], 1, Infinity],
  ROUND: [['tsql', 'snowflake'], 1, 2],
  DATE_TRUNC: [['postgresql', 'snowflake', 'databricks'], 2, 2],
  DATE_PART: [['postgresql', 'snowflake', 'tsql'], 2, 2],
  DATEDIFF: [['tsql', 'databricks'], 3, 3],
  DATE_DIFF: [['databricks'], 3, 3],
  TIMESTAMPDIFF: [['databricks'], 3, 3],
};

// The parts of a node, by its kind, that import does not translate, each with
// its name for a message.
const AGGREGATE_CLAUSES = {
  filter: 'FILTER', order_by: 'ORDER BY', ignore_nulls: 'IGNORE NULLS or RESPECT NULLS',
};
const CLAUSES: Record<string, Record<string, string>> = {
  sum: AGGREGATE_CLAUSES, count: AGGREGATE_CLAUSES, avg: AGGREGATE_CLAUSES,
  min: AGGREGATE_CLAUSES, max: AGGREGATE_CLAUSES, in: {query: 'a subquery'},
  like: {escape: 'ESCAPE', quantifier: 'ANY or ALL'},
  between: {symmetric: 'SYMMETRIC'},
  trim: {characters: 'characters', position_explicit: 'BOTH, LEADING or TRAILING'},
  cast: {format: 'FORMAT'}, try_cast: {format: 'FORMAT'}, safe_cast: {format: 'FORMAT'},
  floor: {scale: 'a scale'}, ceil: {decimals: 'a scale'},
};

// The types import casts to, by castType's name, with the dialects it casts to
// each from. A type with a length, precision or scale is left out, since the
// engine drops it. A text type is left out, since a decimal or a timestamp
// becomes other text in BigQuery. The engine writes PostgreSQL's DOUBLE
// PRECISION and FLOAT with a name BigQuery does not have. MySQL's and
// Databricks' FLOAT, and REAL, are single precision. Snowflake's TIMESTAMP is
// TIMESTAMP_NTZ by default, its TIMESTAMP_TZ keeps each value's own offset, and
// its TIMESTAMP_LTZ is read in the session time zone. A SPANNER cast gives
// BigQuery's value, apart from the casts spannerNodes checks.
const CAST_TYPES = lookup({
  date: DIALECTS, double: except('postgresql', 'spanner'),
  float: ['snowflake', 'tsql', 'generic'],
  timestamp: ['postgresql', 'snowflake', 'spanner'], timestamptz: ['postgresql'],
  TIMESTAMPNTZ: ['snowflake'],
  ...Object.fromEntries(['string', 'INT64', 'FLOAT64', 'decimal'].map(t => [t, ['spanner']])),
});

// The literals import translates. The repairs write a decimal number as a
// NUMERIC, which is exact as in the sources.
const LITERALS = new Set(['string', 'number', 'date']);

// A date as BigQuery reads it in a DATE literal or a cast to DATE. PostgreSQL
// also reads other forms, such as 2024/03/15, and ignores a time of day.
const PLAIN_DATE = /^\d{4}-\d\d?-\d\d?$/;

// BigQuery's name for each date part import translates in EXTRACT, DATE_PART,
// DATE_TRUNC, DATEDIFF and functions such as YEAR(d), which the source writes
// in full.
const PARTS = lookup({
  year: 'YEAR', quarter: 'QUARTER', month: 'MONTH', day: 'DAY', hour: 'HOUR',
  minute: 'MINUTE',
});

// DATE_TRUNC also takes a week, which starts on Monday in PostgreSQL and
// Snowflake, as BigQuery's ISOWEEK does.
const TRUNC_PARTS = lookup({...PARTS, week: 'ISOWEEK'});

// The units of Databricks' date_trunc, by the string that names them in lower
// case, as BigQuery's TIMESTAMP_TRUNC names them. A week starts on Monday.
const DATABRICKS_TRUNC = lookup({
  year: 'YEAR', yyyy: 'YEAR', yy: 'YEAR', quarter: 'QUARTER', month: 'MONTH', mm: 'MONTH', mon: 'MONTH',
  week: 'WEEK(MONDAY)', day: 'DAY', dd: 'DAY', hour: 'HOUR', minute: 'MINUTE', second: 'SECOND',
  millisecond: 'MILLISECOND', microsecond: 'MICROSECOND',
});

// The date of _2 that Databricks counts months to from _1, both read in UTC:
// a day earlier when _2 is on a later date at an earlier time of day than _1,
// and a day later when it is on an earlier date at a later time of day.
const END_DAY = 'CASE WHEN DATE(TIMESTAMP(_2)) > DATE(TIMESTAMP(_1)) AND TIME(TIMESTAMP(_2)) < TIME(TIMESTAMP(_1)) ' +
    'THEN DATE_SUB(DATE(TIMESTAMP(_2)), INTERVAL 1 DAY) ' +
    'WHEN DATE(TIMESTAMP(_2)) < DATE(TIMESTAMP(_1)) AND TIME(TIMESTAMP(_2)) > TIME(TIMESTAMP(_1)) ' +
    'THEN DATE_ADD(DATE(TIMESTAMP(_2)), INTERVAL 1 DAY) ELSE DATE(TIMESTAMP(_2)) END';

// The whole months from _1 to END_DAY, toward zero: each date as 32 times
// its month plus its day of the month, which keeps their order, divided by 32.
const MONTHS_DIFF =
    `DIV(DATE_DIFF(${END_DAY}, DATE(TIMESTAMP(_1)), MONTH) * 32 + EXTRACT(DAY FROM ${END_DAY}) - ` +
    'EXTRACT(DAY FROM TIMESTAMP(_1)), 32)';

// BigQuery's SQL for Databricks' timestampdiff(unit, _1, _2), by the unit's
// name in lower case. Databricks counts the whole units from _1 to _2, toward
// zero, reading a DATE as midnight UTC, as BigQuery's TIMESTAMP_DIFF counts
// them between TIMESTAMP(x) values. A week is 7 days. It counts months by the
// calendar (see MONTHS_DIFF), a quarter as 3 of them and a year as 12.
const TIMESTAMP_DIFFS = lookup({
  ...Object.fromEntries(['microsecond', 'millisecond', 'second', 'minute', 'hour', 'day'].map(
      u => [u, `TIMESTAMP_DIFF(TIMESTAMP(_2), TIMESTAMP(_1), ${u.toUpperCase()})`])),
  week: 'DIV(TIMESTAMP_DIFF(TIMESTAMP(_2), TIMESTAMP(_1), DAY), 7)',
  month: MONTHS_DIFF, quarter: `DIV(${MONTHS_DIFF}, 3)`, year: `DIV(${MONTHS_DIFF}, 12)`,
});

// The SQL in TIMESTAMP_DIFFS for `part`, the unit of Databricks'
// timestampdiff and its other names, which is a name, or undefined.
function diffSql(part: any): string|undefined {
  const name = bare(part)?.column?.name;
  return name && !name.quoted ? TIMESTAMP_DIFFS[String(name.name).toLowerCase()] : undefined;
}

// BigQuery's name for the unit `part` names as DATE_TRUNC's first argument in
// the engine's dialect `read`, or undefined. Databricks names it in a string.
function truncUnit(part: any, read: string): string|undefined {
  if (read !== 'databricks') return TRUNC_PARTS[String(partName(part)).toLowerCase()];
  const literal = bare(part)?.literal;
  return literal?.literal_type === 'string' ? DATABRICKS_TRUNC[String(literal.value).toLowerCase()] : undefined;
}

// `entries` as a lookup that inherits no keys, so that a name in a source
// text, such as 'constructor', finds nothing.
function lookup<T>(entries: Record<string, T>): Record<string, T> {
  return Object.assign(Object.create(null), entries);
}

// --- Date arithmetic ------------------------------------------------------------
//
// Import translates a date or time plus or minus an amount of one unit only
// as its dialect's table in DATE_TABLES gives. Each spelling of the same
// arithmetic reads as one operand, amount and unit, and so finds the same row:
// MySQL's `x - INTERVAL 7 DAY` and DATE_SUB(x, INTERVAL 7 DAY), or Snowflake's
// `x - INTERVAL '7 days'` and DATEADD(day, -7, x). A `+` may name the INTERVAL
// first. The row gives the BigQuery SQL, which import writes itself (see
// dateSql), since the engine writes some units as another unit, such as
// Snowflake's DATEADD(m, 1, x), where m is a minute.

// The units import adds, as BigQuery names them.
const UNITS = [
  'MICROSECOND', 'MILLISECOND', 'SECOND', 'MINUTE', 'HOUR', 'DAY', 'WEEK', 'MONTH', 'QUARTER', 'YEAR',
] as const;
type Unit = typeof UNITS[number];

// What import writes for an amount added to an operand: BigQuery's DATE_ADD or
// DATE_SUB, or its `+` or `-`, and the row of the result in the same table.
// With `timestamp`, BigQuery adds to TIMESTAMP(x), the operand at midnight UTC.
// With `utc`, BigQuery adds to DATETIME(x, 'UTC'), the wall-clock time in UTC
// of a TIMESTAMP, and reads the result back with TIMESTAMP(y, 'UTC'), as a
// source adds a month to a timestamp in its time zone, UTC. With `inDays`,
// BigQuery adds each week as 7 days, which its DATE_ADD also adds to a
// TIMESTAMP.
interface Addition {
  form: 'DATE_ADD'|'+';
  gives: string;
  timestamp?: true;
  utc?: true;
  inDays?: true;
}

// One row of a dialect's table: an operand of one type in the source.
interface DateRow {
  // The operand's type in BigQuery. A column has none, since import cannot see
  // its type.
  type?: 'DATE'|'DATETIME'|'TIMESTAMP';
  // How a message names the operand.
  name: string;
  // The units import adds to the operand.
  units: Partial<Record<Unit, Addition>>;
  // What import writes for a whole number n added, which the dialect adds as n
  // days. DATE_ADD writes DATE_ADD(x, INTERVAL n DAY). `+` keeps the sum as
  // the source writes it, which BigQuery adds as days to a DATE and rejects
  // beside a timestamp, as the source does.
  days?: Addition;
  // Set when the dialect also adds a decimal number as days with their
  // fraction: the microseconds the fraction must be a whole number of, which
  // the operand's type holds exactly. Import adds the number as a whole amount
  // of the longest unit that holds it, by the row's `units`, such as 1.25 as
  // 30 hours.
  fractionStep?: bigint;
}

// The date arithmetic table of one dialect.
interface DateTable {
  // The rows, by the operand's type in the source. The row `column` is a
  // column, whose type import cannot see.
  rows: Record<string, DateRow>;
  // The row of a cast to DATE, a DATE literal and the current date.
  date: string;
  // The row of a cast to each other type that has one, by castType's name.
  casts?: Record<string, string>;
  // Why a string beside an INTERVAL stays untranslated, for a message, where
  // the dialect gives the sum as text.
  stringNote?: string;
  // The functions whose value has the type of their last argument, such as
  // Snowflake's DATE_TRUNC, and so its row. MIN and MAX have the type of their
  // operand in every dialect.
  keepsType?: string[];
  // The functions that count whole units from a start to an end, with the
  // unit first, as Databricks' timestampdiff does (see TIMESTAMP_DIFFS).
  diffs?: string[];
  // The functions that count the days from a start to an end with two
  // arguments, the end first, as Databricks' datediff(end, start) does (see
  // dayDiffForm).
  dayDiffs?: string[];
  // The functions that give the current date. A name the engine keeps, which
  // BigQuery does not have, also needs an entry in CURRENT_TIME.
  today: string[];
  // The functions that give the current timestamp, and their row. A name the
  // engine keeps also needs an entry in CURRENT_TIME.
  now: {functions: string[]; row: string};
  // The functions that add a unit, by name, each with how it names the amount:
  // `interval` for MySQL's DATE_ADD(x, INTERVAL n unit), `interval or days`
  // for MySQL's ADDDATE, which also takes a number of days, `part` for
  // DATEADD(part, n, x), `days` for Databricks' date_add(x, n), which reads
  // x as a DATE and adds n days, and `days or part` for Databricks' date_add
  // and dateadd, which take either (see `partReads`).
  functions: Record<string, 'interval'|'interval or days'|'part'|'days'|'days or part'>;
  // The unit each word names, in lower case, in an INTERVAL string such as
  // '2 days' and as DATEADD's part.
  words: Record<string, Unit>;
  // The unit each word names as the part of a `part` or `days or part`
  // function, where the part's words differ from `words`.
  parts?: Record<string, Unit>;
  // The row a `days or part` function with a part reads its operand as, and
  // the rows of the operands it reads so.
  partReads?: {row: string; rows: string[]};
  // False when DATEADD's part may not be a string, such as 'day'.
  quotedParts?: false;
  // False when an INTERVAL may not name its unit outside its string, as in
  // INTERVAL 1 DAY or INTERVAL '1' DAY.
  keywords?: false;
  // True when an INTERVAL's amount may be any expression, as in INTERVAL n
  // DAY.
  expressions?: true;
  // True when DATEADD reads a string of a whole number, such as '1', as the
  // number.
  stringAmounts?: true;
  // Set when the dialect reads the amount of a date function, and a whole
  // number added to a DATE, as a 32-bit INT, where BigQuery reads an INT64: the
  // units by which an amount outside the INT range can still move a date to
  // one in the years 1 to 9999. The dialect wraps such an amount or rejects
  // it, so a number outside the range stays untranslated, and so does an
  // amount of these units that is not a number (see intRange).
  intAmounts?: Unit[];
  // True when the dialect turns a DATE or a DATETIME into the number of its
  // digits in arithmetic, negated or compared with a number, and into text
  // among number results, which import leaves untranslated (see valueForms).
  numbers?: true;
  // True when the dialect compares a DATE or a timestamp without time zone
  // with a TIMESTAMP, and gives them as results of one COALESCE, IF or CASE,
  // as the TIMESTAMP at its midnight or wall-clock time in UTC, as BigQuery's
  // TIMESTAMP(x) reads it (see valueForms).
  stamps?: true;
  // True when the dialect gives the difference of two dates or times, one of
  // them a timestamp, as an INTERVAL of days and a time of day (see
  // timeDifference).
  differences?: true;
  // True when the dialect's EXTRACT gives each part of an INTERVAL as a
  // numeric, and its DATE_PART as a double (see INTERVAL_PARTS).
  intervalParts?: true;
  // The units an INTERVAL may name, when the dialect has fewer than UNITS or
  // than its function names.
  intervals?: Unit[];
  // The words in an INTERVAL string that name a multiple of a unit, such as
  // decade, by the word in lower case, with the unit and the multiple.
  multiples?: Record<string, [Unit, bigint]>;
  // True when an INTERVAL string may name several units, such as '1 day 2
  // hours'.
  severalUnits?: true;
  // True when an INTERVAL may restrict a string to the fields down to a unit,
  // as INTERVAL '90 minutes' HOUR does (see restricted).
  fields?: true;
  // The compound units an INTERVAL may name, such as HOUR_MINUTE, with the
  // units of their parts (see compoundParts).
  compounds?: Record<string, Unit[]>;
  // The groups of units that one INTERVAL value may join, in a dialect whose
  // INTERVALs are values: a sum or difference of INTERVALs, such as INTERVAL
  // '1 day' + INTERVAL '2 hours', or an INTERVAL times an amount. Each group is
  // a type, by its name for a message, which the dialect compares with no
  // other.
  sums?: Record<string, Unit[]>;
  // The finest unit of an INTERVAL value of weeks or shorter units that holds
  // a product, in a dialect whose product of such an INTERVAL is of that unit.
  products?: Unit;
  // Why import adds a unit to no operand, or to the operands of some rows, by
  // unit, for a message.
  notes?: Partial<Record<Unit, string>>;
}

// `units`, each added in `form`, giving the row `gives`.
function adds(units: readonly Unit[], form: 'DATE_ADD'|'+', gives: string):
    Partial<Record<Unit, Addition>> {
  return Object.fromEntries(units.map(u => [u, {form, gives}]));
}

// Weeks added with DATE_ADD as days (see Addition), giving the row `gives`.
function weeksAsDays(gives: string): Partial<Record<Unit, Addition>> {
  return {WEEK: {form: 'DATE_ADD', gives, inDays: true}};
}

// `units`, each added with `+` to the wall-clock time in UTC (see Addition),
// giving the row `gives`.
function inUtc(units: readonly Unit[], gives: string): Partial<Record<Unit, Addition>> {
  return Object.fromEntries(units.map(u => [u, {form: '+', gives, utc: true}]));
}

// The unit each word in `words` names, by the word in lower case.
function named(words: Partial<Record<Unit, string[]>>): Record<string, Unit> {
  return Object.fromEntries(Object.entries(words).flatMap(
      ([unit, list]) => [unit.toLowerCase(), ...list!].map(w => [w, unit as Unit])));
}

const SUB_DAY: Unit[] = ['MICROSECOND', 'MILLISECOND', 'SECOND', 'MINUTE', 'HOUR'];
const DAY_OR_LONGER: Unit[] = ['DAY', 'WEEK', 'MONTH', 'QUARTER', 'YEAR'];
const MAY_BE_TIMESTAMP = 'a value that may be a TIMESTAMP';

// The date arithmetic table of each dialect, by the engine's name. Each
// dialect runs under its default settings: PostgreSQL, MySQL, SQL Server and
// Databricks in UTC, and Snowflake in America/Los_Angeles, with TIMESTAMP read
// as TIMESTAMP_NTZ. A column may be a DATE, a DATETIME or a TIMESTAMP in
// BigQuery, so its row holds only the units that give the source's value and
// type for each, or that BigQuery rejects for one, such as a month on a
// TIMESTAMP. BigQuery's DATE_ADD adds no hour, minute or second to a DATE,
// and no week, month, quarter or year to a TIMESTAMP. Its `+` gives a DATETIME
// for a DATE plus any INTERVAL, and adds no month, quarter or year to a
// TIMESTAMP. An ANSI_SQL text runs by the rules of its tables' database, and
// the databases add a unit to a DATE as different types. A SPANNER text has no
// table. spannerNodes keeps its weeks, days, hours and minutes, which BigQuery
// adds as Spanner does.
const DATE_TABLES: Record<string, DateTable> = {
  // MySQL gives a DATE for a DATE plus a day or longer, and a DATETIME for a
  // DATE plus an hour, a minute or a second, as BigQuery's DATE_ADD and `+`
  // do. ADDDATE and SUBDATE are DATE_ADD and DATE_SUB, and with a number they
  // add days. Its current timestamp is a DATETIME in whole seconds, which the
  // repairs write as DATETIME_TRUNC(CURRENT_DATETIME('UTC'), SECOND). It reads a
  // date plus a number as a number. It reads a string beside an INTERVAL as a
  // date and gives the sum as text.
  mysql: {
    date: 'DATE', today: ['CURRENT_DATE', 'CURDATE'], numbers: true, stringNote: 'whose sum MySQL gives as text',
    now: {functions: ['NOW', 'CURRENT_TIMESTAMP', 'LOCALTIMESTAMP', 'LOCALTIME'], row: 'DATETIME'},
    functions: {DATE_ADD: 'interval', DATE_SUB: 'interval', ADDDATE: 'interval or days', SUBDATE: 'interval or days'},
    words: {}, expressions: true, intervals: UNITS.filter(u => u !== 'MILLISECOND'),
    compounds: {
      YEAR_MONTH: ['YEAR', 'MONTH'], DAY_HOUR: ['DAY', 'HOUR'], DAY_MINUTE: ['DAY', 'HOUR', 'MINUTE'],
      DAY_SECOND: ['DAY', 'HOUR', 'MINUTE', 'SECOND'],
      DAY_MICROSECOND: ['DAY', 'HOUR', 'MINUTE', 'SECOND', 'MICROSECOND'], HOUR_MINUTE: ['HOUR', 'MINUTE'],
      HOUR_SECOND: ['HOUR', 'MINUTE', 'SECOND'], HOUR_MICROSECOND: ['HOUR', 'MINUTE', 'SECOND', 'MICROSECOND'],
      MINUTE_SECOND: ['MINUTE', 'SECOND'], MINUTE_MICROSECOND: ['MINUTE', 'SECOND', 'MICROSECOND'],
      SECOND_MICROSECOND: ['SECOND', 'MICROSECOND'],
    },
    rows: {
      column: {
        name: MAY_BE_TIMESTAMP,
        units: {
          ...adds(['DAY', 'MONTH', 'QUARTER', 'YEAR'], 'DATE_ADD', 'column'), ...weeksAsDays('column'),
          ...adds(SUB_DAY, '+', 'column'),
        },
      },
      DATE: {
        type: 'DATE', name: 'a DATE',
        units: {...adds(DAY_OR_LONGER, 'DATE_ADD', 'DATE'), ...adds(SUB_DAY, '+', 'DATETIME')},
      },
      DATETIME: {type: 'DATETIME', name: 'a DATETIME', units: adds(UNITS, 'DATE_ADD', 'DATETIME')},
    },
  },
  // PostgreSQL gives a timestamp without time zone for a date or a timestamp
  // plus any INTERVAL, as BigQuery's `+` gives a DATETIME, and a date for a
  // date plus a whole number. A column plus an INTERVAL is a timestamp, which
  // no whole number is added to. Its current timestamp is a timestamptz, a
  // TIMESTAMP in BigQuery, and a day there is 24 hours in UTC. It adds a month
  // or a year to it in UTC (see Addition). It has no
  // INTERVAL of a quarter. It joins INTERVALs of any units into one value,
  // which it adds months first, then days, then time, as BigQuery adds an
  // INTERVAL. Its difference of two dates or times, one of them a timestamp,
  // is an INTERVAL (see timeDifference).
  postgresql: {
    date: 'date', today: ['CURRENT_DATE'], now: {functions: ['NOW', 'CURRENT_TIMESTAMP'], row: 'timestamptz'},
    casts: lookup({timestamp: 'timestamp', timestamptz: 'timestamptz'}), functions: {},
    words: named({
      MICROSECOND: ['microseconds', 'microsecon', 'us', 'usec', 'usecs', 'useconds'],
      MILLISECOND: ['milliseconds', 'millisecon', 'ms', 'msec', 'msecs', 'mseconds'],
      SECOND: ['seconds', 'sec', 'secs', 's'], MINUTE: ['minutes', 'min', 'mins', 'm'],
      HOUR: ['hours', 'h', 'hr', 'hrs'], DAY: ['days', 'd'], WEEK: ['weeks', 'w'],
      MONTH: ['months', 'mon', 'mons'], YEAR: ['years', 'y', 'yr', 'yrs'],
    }),
    multiples: Object.fromEntries(([
      [10n, ['decade', 'decades', 'dec', 'decs']], [100n, ['century', 'centuries', 'c', 'cent']],
      [1000n, ['millennium', 'millennia', 'mil', 'mils']],
    ] as [bigint, string[]][]).flatMap(([n, words]) => words.map(w => [w, ['YEAR', n]]))),
    severalUnits: true, fields: true, sums: {INTERVAL: [...UNITS]}, stamps: true, differences: true, intervalParts: true,
    rows: {
      column: {name: MAY_BE_TIMESTAMP, units: adds([...SUB_DAY, 'DAY', 'WEEK', 'MONTH', 'YEAR'], '+', 'column')},
      date: {
        type: 'DATE', name: 'a DATE',
        units: adds([...SUB_DAY, 'DAY', 'WEEK', 'MONTH', 'YEAR'], '+', 'timestamp'),
        days: {form: 'DATE_ADD', gives: 'date'},
      },
      timestamp: {
        type: 'DATETIME', name: 'a timestamp',
        units: adds([...SUB_DAY, 'DAY', 'WEEK', 'MONTH', 'YEAR'], '+', 'timestamp'),
      },
      timestamptz: {
        type: 'TIMESTAMP', name: 'a timestamptz',
        units: {
          ...adds([...SUB_DAY, 'DAY', 'WEEK'], '+', 'timestamptz'),
          ...inUtc(['MONTH', 'YEAR'], 'timestamptz'),
        },
      },
    },
  },
  // Snowflake's DATEADD, and its TIMEADD and TIMESTAMPADD, give a DATE for a
  // DATE plus a day or longer, and a TIMESTAMP_NTZ for a DATE plus an hour, a
  // minute or a second, which no whole number is added to. A TIMESTAMP_NTZ,
  // such as a cast to TIMESTAMP, gets every unit, as BigQuery adds them to a
  // DATETIME. Its DATE_TRUNC keeps the type of its date. A month that
  // lacks the day gives its last day, as in BigQuery. An interval string such
  // as '1 day' also gives a DATE for a DATE, but its rule for a month that
  // lacks the day may differ from DATEADD's, so an interval string names a day
  // or less. An INTERVAL that names its unit outside its string is of another
  // type, which gives a timestamp for a DATE plus a day. Snowflake adds a whole
  // number to a DATE as days and rejects it beside a timestamp. A week is 7
  // days, so a column gets weeks as days. Its current timestamp is a
  // TIMESTAMP_LTZ, which the repairs write as the DATETIME in
  // America/Los_Angeles. Snowflake adds a day to it in local time, as BigQuery
  // adds one to a DATETIME. Import adds no hour, minute or second to it, which
  // Snowflake may add as elapsed time, unlike a DATETIME near a daylight saving
  // change.
  snowflake: {
    date: 'DATE', today: ['CURRENT_DATE'], now: {functions: ['CURRENT_TIMESTAMP'], row: 'TIMESTAMP_LTZ'},
    casts: lookup({timestamp: 'TIMESTAMP_NTZ', TIMESTAMPNTZ: 'TIMESTAMP_NTZ'}), keepsType: ['DATE_TRUNC'],
    functions: {DATEADD: 'part', TIMEADD: 'part', TIMESTAMPADD: 'part'}, keywords: false,
    intervals: [...SUB_DAY, 'DAY'],
    words: named({
      MICROSECOND: ['us', 'usec', 'microseconds'], MILLISECOND: ['ms', 'msec', 'milliseconds'],
      SECOND: ['s', 'sec', 'seconds', 'secs'], MINUTE: ['m', 'mi', 'min', 'minutes', 'mins'],
      HOUR: ['h', 'hh', 'hr', 'hours', 'hrs'], DAY: ['d', 'dd', 'days', 'dayofmonth'],
      WEEK: ['w', 'wk', 'weekofyear', 'woy', 'wy'], MONTH: ['mm', 'mon', 'mons', 'months'],
      QUARTER: ['q', 'qtr', 'qtrs', 'quarters'], YEAR: ['y', 'yy', 'yyy', 'yyyy', 'yr', 'years', 'yrs'],
    }),
    rows: {
      column: {
        name: MAY_BE_TIMESTAMP,
        units: {
          ...adds(['DAY', 'MONTH', 'QUARTER', 'YEAR'], 'DATE_ADD', 'column'), ...weeksAsDays('column'),
          ...adds(SUB_DAY, '+', 'TIMESTAMP_NTZ'),
        },
        days: {form: '+', gives: 'column'},
      },
      DATE: {
        type: 'DATE', name: 'a DATE',
        units: {...adds(DAY_OR_LONGER, 'DATE_ADD', 'DATE'), ...adds(SUB_DAY, '+', 'TIMESTAMP_NTZ')},
        days: {form: 'DATE_ADD', gives: 'DATE'},
      },
      TIMESTAMP_NTZ: {
        type: 'DATETIME', name: 'a TIMESTAMP_NTZ',
        units: {...adds(DAY_OR_LONGER, 'DATE_ADD', 'TIMESTAMP_NTZ'), ...adds(SUB_DAY, '+', 'TIMESTAMP_NTZ')},
      },
      TIMESTAMP_LTZ: {type: 'DATETIME', name: 'a TIMESTAMP_LTZ', units: adds(DAY_OR_LONGER, 'DATE_ADD', 'TIMESTAMP_LTZ')},
    },
  },
  // Databricks gives a DATE for a DATE plus an INTERVAL of days, weeks, months
  // or years and for date_add(x, n), date_sub(x, n) and dateadd(x, n), and a
  // TIMESTAMP for a DATE plus an hour, a minute or a second, which it reads
  // at midnight UTC, as BigQuery's TIMESTAMP(x) does. It joins INTERVALs of
  // months and years, or of weeks and smaller units, into one value, whose
  // smallest unit gives the type of a DATE plus it. A product of weeks or
  // smaller units is of seconds, so a DATE plus it is a TIMESTAMP. It adds a
  // whole number to a DATE as days. Its current timestamp is a TIMESTAMP, and
  // a day there is 24 hours in UTC. It adds a month or a year to it in UTC.
  // Its difference of two dates or times, one of them a TIMESTAMP, is a day
  // and time INTERVAL (see timeDifference).
  // Its timestampadd, and its three-argument dateadd and date_add, whose part
  // is a name, read a DATE as a TIMESTAMP at midnight UTC and give a
  // TIMESTAMP. They keep the type of a TIMESTAMP_NTZ, which a column may be, so
  // a column gets no part. They add a quarter, which an INTERVAL does not name.
  // They read their amount as an INT, and wrap a larger one, such as
  // 4294967301 as 5. Its date_add and date_sub of a number of days, and a DATE
  // plus a whole number, reject an amount that is not an INT. 2^31 minutes,
  // about 4083 years, can move a date to another in the years 1 to 9999, and
  // 2^31 hours cannot.
  databricks: {
    date: 'DATE', today: ['CURRENT_DATE', 'CURDATE'], now: {functions: ['NOW', 'CURRENT_TIMESTAMP'], row: 'TIMESTAMP'},
    functions: {DATE_ADD: 'days or part', DATE_SUB: 'days', DATEADD: 'days or part', TIMESTAMPADD: 'part'},
    diffs: ['TIMESTAMPDIFF', 'DATEDIFF', 'DATE_DIFF'], dayDiffs: ['DATEDIFF', 'DATE_DIFF'],
    words: named({
      MICROSECOND: ['microseconds'], MILLISECOND: ['milliseconds'], SECOND: ['seconds'], MINUTE: ['minutes'],
      HOUR: ['hours'], DAY: ['days'], WEEK: ['weeks'], MONTH: ['months'], YEAR: ['years'],
    }),
    parts: named({...Object.fromEntries(UNITS.map(u => [u, []])), DAY: ['dayofyear']}),
    quotedParts: false, intervals: UNITS.filter(u => u !== 'QUARTER'),
    partReads: {row: 'TIMESTAMP', rows: ['DATE', 'TIMESTAMP']},
    notes: Object.fromEntries(SUB_DAY.map(
        unit => [unit, 'which gives a TIMESTAMP for a DATE in Databricks and a DATETIME in BigQuery'])),
    sums: {'year-month INTERVAL': ['MONTH', 'YEAR'], 'day-time INTERVAL': [...SUB_DAY, 'DAY', 'WEEK']},
    products: 'SECOND', stamps: true, differences: true, intAmounts: ['MICROSECOND', 'MILLISECOND', 'SECOND', 'MINUTE'],
    rows: {
      column: {
        name: MAY_BE_TIMESTAMP, units: {...adds(['DAY', 'MONTH', 'YEAR'], 'DATE_ADD', 'column'), ...weeksAsDays('column')},
        days: {form: '+', gives: 'column'},
      },
      DATE: {
        type: 'DATE', name: 'a DATE',
        units: {
          ...adds(['DAY', 'WEEK', 'MONTH', 'YEAR'], 'DATE_ADD', 'DATE'),
          ...Object.fromEntries(SUB_DAY.map(u => [u, {form: '+', gives: 'TIMESTAMP', timestamp: true}])),
        },
        days: {form: 'DATE_ADD', gives: 'DATE'},
      },
      TIMESTAMP: {
        type: 'TIMESTAMP', name: 'a TIMESTAMP',
        units: {...adds([...SUB_DAY, 'DAY', 'WEEK'], '+', 'TIMESTAMP'), ...inUtc(['MONTH', 'QUARTER', 'YEAR'], 'TIMESTAMP')},
      },
    },
  },
  // SQL Server's DATEADD gives the type of its date, and a month that lacks
  // the day gives its last day, as in BigQuery. It adds no hour or minute to
  // a date, as BigQuery's DATE_ADD does not, and a smalldatetime ignores some
  // seconds, so a column gets no second. Its part is a name, never a
  // string, and its dayofyear and weekday parts add days. GETDATE() and
  // CURRENT_TIMESTAMP give a datetime, which the repairs write as
  // CURRENT_DATETIME('UTC'). It has no INTERVAL, and its date plus a number
  // depends on the date's type: a datetime plus a number adds that many days,
  // with their fraction, and a date rejects it. A datetime counts 1/300 of a
  // second, which holds a decimal fraction of a day exactly when it is whole
  // hundredths of a second.
  tsql: {
    date: 'date', today: ['CURRENT_DATE'], now: {functions: ['GETDATE', 'CURRENT_TIMESTAMP'], row: 'datetime'},
    functions: {DATEADD: 'part'}, quotedParts: false, intervals: [], stringAmounts: true,
    words: named({
      SECOND: ['ss', 's'], MINUTE: ['mi', 'n'], HOUR: ['hh'],
      DAY: ['dd', 'd', 'dayofyear', 'dy', 'y', 'weekday', 'dw', 'w'], WEEK: ['wk', 'ww'],
      MONTH: ['mm', 'm'], QUARTER: ['qq', 'q'], YEAR: ['yy', 'yyyy'],
    }),
    rows: {
      column: {
        name: 'a value that may be a date or a TIMESTAMP',
        units: {
          ...adds(['MINUTE', 'HOUR', 'DAY', 'MONTH', 'QUARTER', 'YEAR'], 'DATE_ADD', 'column'), ...weeksAsDays('column'),
        },
      },
      date: {type: 'DATE', name: 'a date', units: adds(DAY_OR_LONGER, 'DATE_ADD', 'date')},
      datetime: {
        type: 'DATETIME', name: 'a datetime', units: adds(UNITS.filter(u => u !== 'MICROSECOND'), 'DATE_ADD', 'datetime'),
        days: {form: 'DATE_ADD', gives: 'datetime'}, fractionStep: 10000n,
      },
    },
  },
  generic: {
    date: 'DATE', today: ['CURRENT_DATE'], now: {functions: ['CURRENT_TIMESTAMP'], row: 'TIMESTAMP'},
    functions: {}, words: {},
    notes: {DAY: 'which gives a DATE in some databases and a timestamp in others'},
    rows: {
      column: {name: MAY_BE_TIMESTAMP, units: {}},
      DATE: {type: 'DATE', name: 'a DATE', units: {}},
      TIMESTAMP: {type: 'TIMESTAMP', name: 'a TIMESTAMP', units: {}},
    },
  },
};

// One date arithmetic in a source text: `operand` plus or minus `amount`, a
// whole number or an expression of `unit`, and what its row gives. A whole number added as days
// that import writes as the source does has no unit. The INTERVAL may come
// `first`. A `call` is a function, such as DATEADD. The source reads an
// operand of another type as `reads`, a DATE or a TIMESTAMP, first.
interface DateSum {
  operand: any;
  amount: any;
  unit?: Unit;
  subtract: boolean;
  first?: boolean;
  call?: boolean;
  reads?: 'DATE'|'TIMESTAMP';
  addition: Addition;
  // The values in an INTERVAL value that import writes as the source does,
  // for the checks, and the value itself when a function adds it.
  values?: any[];
  interval?: any;
}

// The date arithmetic in `node`, a source node in the engine's dialect `read`.
// A message when import does not translate it, and undefined when `node` is no
// date arithmetic. A sum of a column and a number is no date arithmetic, since
// import cannot see whether the column is a date.
function dateSum(node: any, read: string): DateSum|string|undefined {
  const table = DATE_TABLES[read];
  const kind = kindOf(node);
  if (!table || !kind) return undefined;
  if (kind === 'add' || kind === 'sub') return operatorSum(kind, node[kind], read, table);
  const name = String(node.function?.name).toUpperCase();
  return kind === 'function' && table.functions[name] ?
      functionSum(name, node.function.args ?? [], read, table) : undefined;
}

// The date arithmetic of `value`, a `+` or `-` of `kind`, as dateSum gives it.
function operatorSum(kind: string, value: any, read: string, table: DateTable):
    DateSum|string|undefined {
  const op = OPERATORS[kind];
  const values = [value.left, value.right].map(s => intervalValue(s, read, table));
  // A sum of two INTERVAL values is an INTERVAL value (see intervalValue).
  if (values[0] && values[1] && table.sums) return undefined;
  if (values[0] || values[1]) {
    const first = !!values[0];
    const [side, operand] = first ? [value.left, value.right] : [value.right, value.left];
    const added = intervalOf(side, read);
    const written = added ? `INTERVAL ${intervalText(added, table)}` : 'an INTERVAL value';
    if (first && kind === 'sub') return `- with ${written} first`;
    const joined = values[first ? 0 : 1]!;
    if (typeof joined === 'string') return joined;
    const subtract = kind === 'sub';
    if (!added || joined.parts.length > 1) return valueOn(table, read, {operand, joined, subtract, first, op});
    const {amount, unit} = joined.parts[0];
    return sumOn(table, read, {
      operand, amount, unit, subtract, first, name: op, spelling: `${op} ${written}`, unitText: written,
    });
  }
  // A number added to a date, which some dialects add as days.
  const [operand, amount] = dayOperands(kind, value);
  const text = numberText(amount) ?? '';
  if (!/^-?\d*\.?\d+$/.test(text) || bare(operand)?.column) return undefined;
  const found = operandRow(operand, read, table);
  if (typeof found === 'string') return found;
  const row = found && table.rows[found.row];
  const subtract = kind === 'sub';
  const range = /^-?\d+$/.test(text) ? intRange(text, table) : undefined;
  // A whole number added to a DATE that COALESCE or a similar function gives
  // stays as written, where the dialect adds it to a DATE as days.
  if (!found && /^-?\d+$/.test(text) && table.rows[table.date].days && dateResults(operand, read)) {
    return range ? `${op} ${range}` : {operand, amount: wholeNumber(text), subtract, addition: {form: '+', gives: table.date}};
  }
  if (!row?.days) return undefined;
  if (/^-?\d+$/.test(text)) {
    if (range) return `${op} ${range}`;
    const unit = row.days.form === 'DATE_ADD' ? 'DAY' : undefined;
    return {operand, amount: wholeNumber(text), unit, subtract, addition: row.days};
  }
  const part = row.fractionStep && dayFraction(text, row.fractionStep);
  const addition = part && row.units[part.unit];
  return addition ? {operand, ...part, subtract, addition} : undefined;
}

// Whether `node`, a source value, is one that COALESCE, IF, CASE or a similar
// function gives, whose results are visibly DATEs, besides columns and NULL.
// The sources add a whole number to it as days, and reject it when a column
// makes it a timestamp, as BigQuery does for a DATETIME or a TIMESTAMP.
function dateResults(node: any, read: string): boolean {
  const given = returned(node).length ? givenValues(node) : [];
  const types = given.map(g => timeType(g, read));
  return types.includes('DATE') &&
      given.every((g, i) => types[i] === 'DATE' || !g || bare(g).column || bare(g).null !== undefined);
}

// `text`, a decimal number of days, as a whole amount of the longest unit of a
// day or less that holds it, or undefined when it is not a whole number of
// `step` microseconds.
function dayFraction(text: string, step: bigint): {amount: unknown; unit: Unit}|undefined {
  const [, sign, whole, fraction] = /^(-?)(\d*)\.(\d+)$/.exec(text)!;
  const scale = 10n ** BigInt(fraction.length);
  const micros = BigInt(whole + fraction) * DAY_MICROS;
  if (micros % scale || (micros / scale) % step) return undefined;
  const per: Partial<Record<Unit, bigint>> = {DAY: DAY_MICROS, ...MICROS};
  const unit = (['DAY', ...[...SUB_DAY].reverse()] as Unit[]).find(u => (micros / scale) % per[u]! === 0n)!;
  return {amount: wholeNumber(`${sign}${micros / scale / per[unit]!}`), unit};
}

// The date arithmetic of a call of `name` with `args`, a function in the
// `functions` of `table`, as dateSum gives it.
function functionSum(name: string, args: any[], read: string, table: DateTable): DateSum|string {
  const how = table.functions[name];
  const subtract = name.includes('SUB');
  // A `days or part` function names a part with three arguments.
  const byPart = how === 'part' || (how === 'days or part' && args.length === 3);
  const byDays = how === 'days' || (how === 'days or part' && !byPart);
  const added = !byPart && args.length === 2 ? bare(args[1])?.interval : undefined;
  if (added && !byDays) {
    const parsed = readInterval(added, table, read);
    const spelling = `${name} with INTERVAL ${intervalText(added, table)}`;
    if (typeof parsed === 'string') return `${name} with ${parsed}`;
    if (parsed.length > 1) {
      const text = `INTERVAL ${intervalText(added, table)}`;
      const joined = {parts: parsed.map(p => ({...p, text, negative: false})), values: []};
      return valueOn(table, read, {operand: args[0], joined, subtract, op: name, call: true, interval: args[1]});
    }
    return sumOn(table, read, {operand: args[0], ...parsed[0], subtract, call: true, name, spelling, unitText: spelling});
  }
  const [part, amount, operand] = byPart ? args : [undefined, args[1], args[0]];
  if (how === 'interval' || args.length !== (byPart ? 3 : 2) || added) return name;
  const whole = functionAmount(amount, read, table);
  if (typeof whole === 'string') return `${name} ${whole}`;
  const spelling = byPart ? `${name} with part '${partSpelling(part, read)}'` : name;
  // A part is a name, or a string where the dialect takes one.
  const named = !bare(part)?.column?.name?.quoted && (table.quotedParts !== false || !bare(part)?.literal);
  const words = table.parts ?? table.words;
  const unit = !byPart ? 'DAY' : named ? words[String(partName(part)).toLowerCase()] : undefined;
  if (!unit) return spelling;
  if (table.intAmounts?.includes(unit) && numberText(whole) === undefined) return `${spelling} by an expression`;
  const as = byDays ? {row: table.date, rows: Object.keys(table.rows)} : byPart ? table.partReads : undefined;
  return sumOn(table, read, {operand, amount: whole, unit, subtract, call: true, as, name, spelling, unitText: spelling});
}

// The amount of `amount`, the number of units a function such as DATEADD(day,
// n, d) adds, in `table`, the table of the engine's dialect `read`, as import
// writes it, or a message. A number is whole, and a string of a whole number
// is the number where the dialect reads it so. Any other expression that is
// not visibly an INTERVAL is written as it is. BigQuery rejects one that is
// not an INT64, where the sources may round it. The sources and BigQuery
// reject an INTERVAL there. A dialect with `intAmounts` reads a number as an
// INT (see intRange).
function functionAmount(amount: any, read: string, table: DateTable): unknown {
  const b = bare(amount);
  const text = literalText(b?.literal);
  const string = b?.literal?.literal_type === 'string' && /^\s*[+-]?\d+\s*$/.test(text ?? '');
  const written = numberText(b) ?? (table.stringAmounts && string ? text : undefined);
  if (written === undefined) {
    return b?.literal ? `by ${valueName(b)}` : intervalTyped(b, read) ? 'by an INTERVAL' : amount;
  }
  if (!/^\s*[+-]?\d+\s*$/.test(written)) return 'of a fraction';
  return intRange(written, table) ?? wholeNumber(written);
}

// A message when `table`'s dialect reads `text`, a whole number of a date
// function or added to a DATE, as an INT and it is outside the INT range, or
// undefined (see `intAmounts`).
function intRange(text: string, table: DateTable): string|undefined {
  const n = BigInt(text.trim());
  return table.intAmounts && (n < -(2n ** 31n) || n >= 2n ** 31n) ? 'by a number outside the INT range' : undefined;
}

// The amount and the unit of each INTERVAL in `added`, an engine interval, in
// `table`, the table of the engine's dialect `read`, or a message. An amount
// is a whole number, or an expression where the dialect's INTERVAL takes one
// that may be an INT64 (see notWhole). A string such as '1 day'
// names one unit, or several in a dialect with `severalUnits`. With `fields`,
// a string with its unit outside, such as INTERVAL '90 minutes' HOUR, is
// restricted to that unit (see restricted), as is a PostgreSQL cast with
// fields, such as '90 minutes'::interval hour.
function readInterval(added: any, table: DateTable, read: string): {amount: any; unit: Unit}[]|string {
  const text = `INTERVAL ${intervalText(added, table)}`;
  // A number, or a string such as '1' or '1 day'. A hex, bit, national or
  // triple-quoted string is refused, since the sources read some of them as
  // another number.
  const literal = bare(added.this)?.literal;
  const written = numberText(added.this) ??
      (literal?.literal_type === 'string' && typeof literal.value === 'string' ? literal.value : undefined);
  const unit = String(added.unit?.unit).toUpperCase() as Unit;
  const simple = added.unit?.type === 'simple' && UNITS.includes(unit);
  if (written === undefined && table.expressions && !literal && simple) {
    const other = notWhole(added.this, read);
    return other ? `INTERVAL of ${other}` : [{amount: added.this, unit}];
  }
  if (written === undefined) return `INTERVAL of ${valueName(bare(added.this))}`;
  const span = added.unit?.type === 'span' ? `${unitName(added.unit.this)}_${unitName(added.unit.expression)}` : '';
  const compound = table.compounds?.[span];
  if (compound) return compoundParts(written, compound) ?? text;
  const whole = /^\s*[+-]?\d+\s*$/.test(written);
  const named = simple && table.keywords !== false && (!table.intervals || table.intervals.includes(unit));
  const fields = added.fields ?? (named && table.fields && !whole ? unit : undefined);
  if (added.unit === null || fields) {
    const parts = stringParts(written, table);
    return !parts ? text : fields ? restricted(parts, fields) : parts;
  }
  return named && whole ? [{amount: wholeNumber(written), unit}] : text;
}

// The INTERVALs MySQL reads from `text`, the amount of an INTERVAL with a
// compound unit whose parts are `units`, such as '1:30' for HOUR_MINUTE. A
// minus sign first, after any spaces, negates every part. Each part is a whole
// number, with any characters other than digits between them, and fewer
// numbers fill the smallest parts. The digits of microseconds are a fraction
// of a second, so fewer than six are scaled up: '1.5' SECOND_MICROSECOND is
// 1.5 seconds. Undefined for no number or more numbers than parts, which
// MySQL reads as 0 or NULL.
function compoundParts(text: string, units: Unit[]): {amount: any; unit: Unit}[]|undefined {
  const trimmed = text.replace(/^\s+/, '');
  const negative = trimmed.startsWith('-');
  const groups = (negative ? trimmed.slice(1) : trimmed).match(/\d+/g) ?? [];
  if (!groups.length || groups.length > units.length || groups.some(g => g.length > 18)) return undefined;
  const values = [...units.slice(groups.length).map(() => 0n), ...groups.map(g => BigInt(g))];
  const last = groups[groups.length - 1];
  if (units.at(-1) === 'MICROSECOND' && last.length < 6) values[values.length - 1] *= 10n ** BigInt(6 - last.length);
  return units.map((unit, i) => ({amount: wholeNumber(`${negative ? '-' : ''}${values[i]}`), unit}));
}

// `sql`, a MySQL text, with each compound unit of an INTERVAL whose amount is
// a number or a string, such as HOUR_MINUTE in INTERVAL '1:30' HOUR_MINUTE,
// written as the span HOUR TO MINUTE. The engine reads a span, and MySQL has
// none, so readInterval reads the span as the compound unit.
function mysqlCompounds(engine: PolyglotEngine, sql: string): string {
  const tokens = engine.tokenize(sql, 'mysql').tokens ?? [];
  const chars = [...sql];
  const type = (i: number) => tokens[i]?.token_type;
  for (let i = tokens.length - 1; i >= 2; i--) {
    const name = String(tokens[i].text).toUpperCase();
    const first = type(i - 2) === 'DASH' ? i - 3 : i - 2;
    if (type(i) !== 'VAR' || !DATE_TABLES.mysql.compounds![name] || !['STRING', 'NUMBER'].includes(type(i - 1)!) ||
        type(first) !== 'INTERVAL') {
      continue;
    }
    const {start, end} = tokens[i].span;
    chars.splice(start, end - start, ...name.replace('_', ' TO '));
  }
  return chars.join('');
}

// The INTERVALs in `text`, an INTERVAL string such as '2 days', in `table`'s
// dialect: a whole number and a word for each unit, one unit unless the
// dialect has `severalUnits`. Undefined when import does not read it.
function stringParts(text: string, table: DateTable): {amount: any; unit: Unit}[]|undefined {
  if (!/^\s*([+-]?\d+\s*[a-z]+\s*)+$/i.test(text)) return undefined;
  const pairs = [...text.matchAll(/([+-]?\d+)\s*([a-z]+)/gi)];
  if (pairs.length > 1 && !table.severalUnits) return undefined;
  const parts = [];
  for (const [, amount, word] of pairs) {
    const [unit, times] = table.multiples?.[word.toLowerCase()] ?? [table.words[word.toLowerCase()], 1n];
    if (!unit || (table.intervals && !table.intervals.includes(unit))) return undefined;
    parts.push({amount: wholeNumber(times === 1n ? amount : String(BigInt(amount) * times)), unit});
  }
  return parts;
}

// The months in a month, a quarter and a year, the days in a day and a week,
// and the microseconds in each unit of a day or less.
const MONTHS: Partial<Record<Unit, bigint>> = {MONTH: 1n, QUARTER: 3n, YEAR: 12n};
const DAYS: Partial<Record<Unit, bigint>> = {DAY: 1n, WEEK: 7n};
const MICROS: Partial<Record<Unit, bigint>> = {
  HOUR: 3600000000n, MINUTE: 60000000n, SECOND: 1000000n, MILLISECOND: 1000n, MICROSECOND: 1n,
};
const DAY_MICROS = 86400000000n;

// The INTERVALs PostgreSQL keeps of `parts`, whole numbers, when it restricts
// them to the fields down to `smallest`, as in '90 minutes'::interval hour. It
// adds up the months, the days and the time, then drops from each what is
// smaller than `smallest`, toward zero, and with YEAR the months short of a
// year. SECOND keeps the fraction of a second. The time does not carry into
// days, so '1 day 25 hours' restricted to DAY is 1 day.
function restricted(parts: {amount: any; unit: Unit}[], smallest: Unit): {amount: any; unit: Unit}[] {
  const sum = (per: Partial<Record<Unit, bigint>>) =>
      parts.reduce((t, p) => t + BigInt(numberText(p.amount)!) * (per[p.unit] ?? 0n), 0n);
  const step = smallest === 'SECOND' ? 1n : MICROS[smallest];
  let [months, days, micros] = [sum(MONTHS), sum(DAYS), sum(MICROS)];
  if (smallest === 'YEAR') months = months / 12n * 12n;
  if (!step) [days, micros] = [smallest === 'DAY' ? days : 0n, 0n];
  if (step) micros = micros / step * step;
  const time = Object.keys(MICROS).find(u => micros % MICROS[u as Unit]! === 0n) as Unit;
  const kept: [bigint, Unit][] = [
    months % 12n === 0n ? [months / 12n, 'YEAR'] : [months, 'MONTH'], [days, 'DAY'], [micros / MICROS[time]!, time],
  ];
  const out = kept.filter(([n]) => n !== 0n).map(([n, unit]) => ({amount: wholeNumber(String(n)), unit}));
  return out.length ? out : [{amount: wholeNumber('0'), unit: smallest}];
}

// `text`, a whole number with an optional sign, as an engine number literal.
function wholeNumber(text: string): unknown {
  const number = {literal: {literal_type: 'number', value: text.trim().replace(/^[+-]/, '')}};
  return text.trim().startsWith('-') ? {neg: {this: number}} : number;
}

// One INTERVAL in an INTERVAL value: `amount` `unit`, the INTERVAL's text for
// a message, whether it is `negative`, as after a `-`, and the amounts it is
// multiplied by, if any, as `times`.
interface IntervalPart {
  amount: any;
  unit: Unit;
  text: string;
  negative: boolean;
  times?: any[];
}

// An INTERVAL value: its INTERVALs, and the values in it that import checks,
// such as n in n * INTERVAL '1 day'.
interface IntervalValue {
  parts: IntervalPart[];
  values: any[];
}

// The INTERVAL value that `node`, a source value in the engine's dialect
// `read`, is in `table`: an INTERVAL or, in a dialect with `sums`, a sum or
// difference of INTERVAL values or an INTERVAL value times an amount. A
// message when import does not read it, and undefined when `node` is no
// INTERVAL value.
function intervalValue(node: any, read: string, table: DateTable): IntervalValue|string|undefined {
  const b = bare(node);
  const added = intervalOf(b, read);
  if (added) {
    const parsed = readInterval(added, table, read);
    const text = `INTERVAL ${intervalText(added, table)}`;
    return typeof parsed === 'string' ? parsed : {parts: parsed.map(p => ({...p, text, negative: false})), values: []};
  }
  const kind = kindOf(b) ?? '';
  if (!table.sums || !['add', 'sub', 'mul'].includes(kind)) return undefined;
  const [left, right] = [b[kind].left, b[kind].right].map(s => intervalValue(s, read, table));
  if (kind === 'mul') {
    if (!left === !right) return undefined;
    const [joined, times] = left ? [left, b.mul.right] : [right!, b.mul.left];
    if (typeof joined === 'string') return joined;
    const other = notWhole(times, read);
    if (other) return `${joined.parts[0].text} times ${other}`;
    return {parts: joined.parts.map(p => ({...p, times: [...p.times ?? [], times]})), values: [...joined.values, times]};
  }
  if (!left || !right) return undefined;
  if (typeof left === 'string') return left;
  if (typeof right === 'string') return right;
  const parts = [...left.parts, ...right.parts.map(p => ({...p, negative: p.negative !== (kind === 'sub')}))];
  const other = parts.find(p => sumType(p.unit, table) !== sumType(parts[0].unit, table));
  if (other) return `${OPERATORS[kind]} of ${parts[0].text} and ${other.text}`;
  return {parts, values: [...left.values, ...right.values]};
}

// The name in `table`'s `sums` of the type of an INTERVAL of `unit`.
function sumType(unit: Unit, table: DateTable): string|undefined {
  return Object.keys(table.sums ?? {}).find(name => table.sums![name].includes(unit));
}

// What `node`, an amount an INTERVAL holds or is multiplied by, in the engine's
// dialect `read`, is, for a message, when it may not be an INT64, the only
// amount BigQuery takes there. A whole number, a column, COUNT, a date part
// such as DAY(d), SUM of such an amount, and a sign, a sum, a difference or a
// product of them may be one. PostgreSQL's EXTRACT of an INTERVAL is a NUMERIC.
function notWhole(node: any, read: string): string|undefined {
  const b = bare(node);
  const kind = kindOf(b) ?? '';
  if (isInterval(b, read)) return 'an INTERVAL';
  if (b?.column || b?.count || PARTS[kind]) return undefined;
  if (b?.extract) return intervalPart(partName(b.extract.field), b.extract.this, read) ? 'EXTRACT of an INTERVAL' : undefined;
  if (b?.sum) return notWhole(b.sum.this, read);
  if (kind === 'neg') return notWhole(b.neg.this, read);
  if (['add', 'sub', 'mul'].includes(kind)) return notWhole(b[kind].left, read) ?? notWhole(b[kind].right, read);
  const text = numberText(b);
  if (text !== undefined) return /^\d+$/.test(text) ? undefined : /^\d*\.\d*$/.test(text) ? 'a decimal number' : `the number ${text}`;
  return b?.null !== undefined ? 'NULL' : valueName(b);
}

// Whether `node`, a source value in the engine's dialect `read`, is visibly an
// INTERVAL (see intervalKind), or a negation, product, sum or difference with
// one, or one that MAX, COALESCE or a similar function returns.
function intervalTyped(node: any, read: string): boolean {
  const b = bare(node);
  if (!DATE_TABLES[read]?.sums) return false;
  if (intervalKind(b, read)) return true;
  const kind = kindOf(b) ?? '';
  const operands = kind === 'neg' ? [b.neg.this] : ['add', 'sub', 'mul'].includes(kind) ?
      [b[kind].left, b[kind].right] : returned(b);
  return operands.some(o => intervalTyped(o, read));
}

// Whether `node`, a source value in the engine's dialect `read`, is visibly an
// INTERVAL (see intervalKind). intervalTyped also counts a value plus an
// INTERVAL, which is a date or a time.
function isInterval(node: any, read: string): boolean {
  return !!intervalKind(node, read);
}

// The type of INTERVAL `node`, a source value in the engine's dialect `read`,
// visibly is, or undefined: its name in the dialect's `sums`, or INTERVAL in a
// SPANNER text, which has one type of INTERVAL. Such a value is an INTERVAL
// (see intervalOf), whose first unit gives its type, a difference of dates or
// times (see timeDifference and spannerDifference), which is of days, a
// negation of one, a sum or difference of two of one type, a product with one,
// a NULLIF with one, or one that MIN, MAX, COALESCE or a similar function
// returns. `literals` holds its INTERVALs when it is only INTERVALs, negated,
// added or subtracted. An INTERVAL import does not read has the dialect's type
// when it has only one.
interface IntervalKind {
  type: string;
  literals?: any[];
}
function intervalKind(node: any, read: string): IntervalKind|undefined {
  const spanner = read === 'spanner';
  const table = DATE_TABLES[read];
  if (!spanner && !table?.sums) return undefined;
  const b = bare(node);
  const added = intervalOf(b, read);
  if (added) {
    const parsed = spanner ? undefined : readInterval(added, table, read);
    const names = Object.keys(table?.sums ?? {});
    const type = spanner ? 'INTERVAL' : typeof parsed === 'object' ? sumType(parsed[0].unit, table) :
        names.length === 1 ? names[0] : undefined;
    return type ? {type, literals: [added]} : undefined;
  }
  if (spanner ? spannerDifference(b) : timeDifference(b, read)) {
    return {type: spanner ? 'INTERVAL' : sumType('DAY', table)!};
  }
  const kind = kindOf(b) ?? '';
  if (kind === 'neg') return intervalKind(b.neg.this, read);
  if (kind === 'add' || kind === 'sub') {
    const left = intervalKind(b[kind].left, read);
    const right = left && intervalKind(b[kind].right, read);
    if (!left || right?.type !== left.type) return undefined;
    return {type: left.type, literals: left.literals && right.literals && [...left.literals, ...right.literals]};
  }
  // NULLIF compares an INTERVAL only with one of its type, so either argument
  // gives it.
  const nullif = String(b?.function?.name).toUpperCase() === 'NULLIF';
  const operands = kind === 'mul' ? [b.mul.left, b.mul.right] : nullif ? b.function.args ?? [] : returned(b);
  for (const operand of operands) {
    const found = intervalKind(operand, read);
    if (found) return {type: found.type};
  }
  return undefined;
}

// Whether `node`, a source value in the engine's dialect `read`, is visibly a
// date or a time: a value of a visible date or time type, the current date or
// time, a date function, DATE_TRUNC, a sum or difference with an INTERVAL or a
// date, or a date or time that COALESCE or a similar function returns. With
// `local`, a function counts only where the dialect's table names it.
function dateValued(node: any, read: string, local = false): boolean {
  const b = bare(node);
  const table = DATE_TABLES[read];
  const name = String(b?.function?.name).toUpperCase();
  const call = local ? !!table && ([...table.today, ...table.now.functions].includes(name) || !!table.functions[name]) :
      [...CURRENT, ...DATE_FUNCTIONS, 'DATE_TRUNC'].includes(name);
  const dated = (v: any) => dateValued(v, read, local);
  return !!timeType(b, read) || returned(b).some(dated) || call ||
      [b?.add, b?.sub].some(v => v && (intervalOf(v.left, read) || intervalOf(v.right, read) || dated(v.left) || dated(v.right)));
}

// Whether `node` is a string literal that MySQL and BigQuery read as the same
// DATE beside a date, or as the same DATETIME beside DATETIME values when
// `datetime`: a date written YYYY-MM-DD that exists, and beside a DATETIME also
// one with a time written HH:MM:SS and up to six digits of a fraction.
function canonicalDate(node: any, datetime: boolean): boolean {
  const text = bare(node)?.literal?.literal_type === 'string' ? literalText(bare(node).literal) : undefined;
  const m = /^(\d{4})-(\d\d)-(\d\d)(?: (\d\d):(\d\d):(\d\d)(?:\.\d{1,6})?)?$/.exec(text ?? '');
  if (!m || (m[4] !== undefined && !datetime)) return false;
  const [y, mo, d, h = 0, mi = 0, se = 0] = m.slice(1, 7).filter(p => p !== undefined).map(Number);
  const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return y >= 1 && mo >= 1 && mo <= 12 && d >= 1 && d <= days && h <= 23 && mi <= 59 && se <= 59;
}

// The type of `node`, a MySQL date or time, for a message: its visible type,
// that of the value it negates, or 'date'.
function dateName(node: any, read: string): string {
  const b = bare(node);
  return timeType(b, read) ?? (b?.neg ? dateName(b.neg.this, read) : 'date');
}

// The kind of `node`, a MySQL value: a date or a time, a number, text, or
// undefined where import cannot see it, as for a column. MySQL turns a date or
// a time beside a number into its digits, compares one beside text by reading
// the text as a date by its own rules, and gives one among number or text
// results as text.
const NUMBER_KINDS = new Set(['sum', 'count', 'avg', 'abs', 'floor', 'ceil', 'length', 'extract', ...Object.keys(PARTS)]);
const TEXT_KINDS = new Set(['upper', 'lower', 'trim', 'substring']);
function mysqlKind(node: any, read: string): 'date'|'number'|'text'|undefined {
  const b = bare(node);
  const kind = kindOf(b) ?? '';
  const name = String(b?.function?.name).toUpperCase();
  if (dateValued(b, read, true)) return 'date';
  if (numberText(b) !== undefined || NUMBER_KINDS.has(kind) || name === 'ROUND' ||
      ['double', 'decimal', 'float'].includes(castType(b?.cast?.to))) {
    return 'number';
  }
  if (b?.literal?.literal_type === 'string' || TEXT_KINDS.has(kind) || ['CONCAT', 'REPLACE'].includes(name)) return 'text';
  // Negation keeps its operand's kind. Arithmetic with a date is a date, and
  // arithmetic of numbers a number.
  if (kind === 'neg') return mysqlKind(b.neg.this, read);
  if (['add', 'sub', 'mul', 'div'].includes(kind)) {
    const kinds = [b[kind].left, b[kind].right].map(v => mysqlKind(v, read));
    return kinds.includes('date') ? 'date' : kinds.every(k => k === 'number') ? 'number' : undefined;
  }
  const kinds = new Set(returned(b).filter(v => v && bare(v).null === undefined).map(v => mysqlKind(v, read)));
  return kinds.size === 1 ? [...kinds][0] : undefined;
}

// The one amount and unit that `parts`, INTERVALs of whole numbers, add up
// to, in their smallest unit, or undefined. They must all be months, quarters
// and years, or all be weeks or smaller units. A week is 7 days, a quarter 3
// months and a year 12 months, in each source as in BigQuery. A day is 24
// hours, as it is for a DATETIME and for a timestamp in UTC. An INTERVAL
// times whole numbers adds their product. Times any other amount, the sum is
// an expression, which BigQuery rejects unless it is an INT64.
const FOLDS: Partial<Record<Unit, bigint>>[] = [
  {WEEK: 7n * DAY_MICROS, DAY: DAY_MICROS, ...MICROS}, {YEAR: 12n, QUARTER: 3n, MONTH: 1n},
];
function folded(parts: IntervalPart[]): {amount: unknown; unit: Unit}|undefined {
  const fold = FOLDS.find(f => parts.every(p => f[p.unit]));
  const numbers = parts.map(p => numberText(p.amount));
  if (!fold || numbers.some(n => n === undefined)) return undefined;
  const unit = parts.reduce((a, p) => fold[p.unit]! < fold[a]! ? p.unit : a, parts[0].unit);
  const whole = (n: any) => /^-?\d+$/.test(numberText(n) ?? '');
  // Each part's amount of `unit`, with the amounts it is multiplied by that
  // are not whole numbers.
  const terms = parts.map((p, i) => {
    const product = (p.times ?? []).filter(whole).reduce((t, n) => t * BigInt(numberText(n)!), 1n);
    const n = (p.negative ? -1n : 1n) * BigInt(numbers[i]!) * fold[p.unit]! / fold[unit]! * product;
    return {n, others: (p.times ?? []).filter(t => !whole(t))};
  });
  const total = terms.filter(t => !t.others.length).reduce((sum, t) => sum + t.n, 0n);
  const products = terms.filter(t => t.others.length);
  if (!products.length) return {amount: wholeNumber(String(total)), unit};
  const operands: any[] = [];
  const written = products.map(t =>
      [...t.n === 1n ? [] : [String(t.n)], ...t.others.map(o => `(_${operands.push(o)})`)].join(' * '));
  return {amount: formCall([...total ? [String(total)] : [], ...written].join(' + '), operands), unit};
}

// The date arithmetic `operand` plus or minus `joined`, an INTERVAL value of
// more than one INTERVAL or with a product, in `table`, the table of the
// engine's dialect `read`, or a message. The row's addition of the value's
// finest unit gives the form and the type, as in the sources. A DATE_ADD
// needs one amount, so the INTERVALs must add up to one amount of their
// smallest unit (see folded). A `+` keeps the value as the source writes it,
// which BigQuery adds months first, then days, then time, as the sources do.
// A function, such as MySQL's DATE_ADD, has its `interval` added with `+`.
function valueOn(table: DateTable, read: string, sum: {
  operand: any; joined: IntervalValue; subtract: boolean; first?: boolean; op: string; call?: boolean;
  interval?: any;
}): DateSum|string {
  const {operand, joined, subtract, first, op, call, interval} = sum;
  const found = operandRow(operand, read, table) ?? daysRow(operand, table);
  if (typeof found === 'string') return found;
  if (!found) return `${op} of ${operandName(operand, table)}`;
  const finest = joined.parts.reduce((a, p) => UNITS.indexOf(p.unit) < UNITS.indexOf(a.unit) ? p : a);
  const spelled = (p: IntervalPart) => `${op}${call ? ' with' : ''} ${p.text}${p.times ? ' times an amount' : ''}`;
  const row = table.rows[found.row];
  // A product of weeks or shorter units is of the dialect's `products` unit.
  const product = table.products && joined.parts.some(p => p.times) && FOLDS[0][finest.unit];
  const addition = row.units[product ? table.products! : finest.unit];
  const note = table.notes?.[finest.unit];
  if (!addition) return note ? `${spelled(finest)}, ${note}` : `${spelled(finest)} on ${found.name}`;
  if (addition.form === 'DATE_ADD') {
    const fold = folded(joined.parts);
    const one = fold && row.units[fold.unit];
    if (!one) return `${spelled(finest)} on ${found.name}`;
    return {operand, amount: fold.amount, unit: fold.unit, subtract, first, call, addition: one, values: joined.values};
  }
  // A month added in UTC (see Addition) puts the whole value there.
  const utc = joined.parts.some(p => row.units[p.unit]?.utc);
  return {
    operand, amount: undefined, subtract, first, call, interval, addition: utc ? {...addition, utc} : addition,
    values: joined.values,
  };
}

// The interval `node`, a side of a `+` or `-` in the engine's dialect `read`,
// is, or undefined. PostgreSQL also casts a string to an INTERVAL. A cast to
// an INTERVAL with fields, such as INTERVAL HOUR, gives the smallest field as
// `fields` (see restricted).
function intervalOf(node: any, read: string): any {
  const b = bare(node);
  if (b?.interval) return b.interval;
  const cast = read === 'postgresql' && b?.cast;
  if (!cast || castType(cast.to) !== 'interval' || bare(cast.this)?.literal?.literal_type !== 'string') {
    return undefined;
  }
  const fields = cast.to.to ?? cast.to.unit;
  return {this: cast.this, unit: null, ...(fields ? {fields: String(fields).toUpperCase()} : {})};
}

// The date arithmetic `operand` plus or minus `amount` `unit` in `table`, the
// table of the engine's dialect `read`, or a message. `name` names the
// arithmetic for a message about its operand, `unitText` for one about its
// unit, and `spelling` for one about the unit on the operand.
function sumOn(table: DateTable, read: string, sum: {
  operand: any; amount: any; unit: Unit; subtract: boolean; first?: boolean; call?: boolean;
  as?: {row: string; rows: string[]}; name: string; spelling: string; unitText: string;
}): DateSum|string {
  const note = table.notes?.[sum.unit];
  if (!Object.values(table.rows).some(r => r.units[sum.unit])) {
    return note ? `${sum.spelling}, ${note}` : sum.unitText;
  }
  const found = operandRow(sum.operand, read, table) ?? daysRow(sum.operand, table);
  if (typeof found === 'string') return found;
  if (!found) return `${sum.name} of ${operandName(sum.operand, table)}`;
  // A function that reads its operand as another row first, such as
  // Databricks' date_add(x, n), which reads x as a DATE, reads the rows `as`
  // names.
  if (sum.as && !sum.as.rows.includes(found.row)) return `${sum.spelling} on ${found.name}`;
  const row = sum.as?.row ?? found.row;
  const reads = row !== found.row ? table.rows[row].type as 'DATE'|'TIMESTAMP' : undefined;
  const addition = table.rows[row].units[sum.unit];
  if (!addition) return note ? `${sum.spelling}, ${note}` : `${sum.spelling} on ${found.name}`;
  const {operand, amount, unit, subtract, first, call} = sum;
  return {operand, amount, unit, subtract, first, call, reads, addition};
}

// What `node`, an operand of date arithmetic that `table` has no row for, is,
// for a message, with the table's `stringNote` for a string.
function operandName(node: any, table: DateTable): string {
  const b = bare(node);
  return b?.literal?.literal_type === 'string' && table.stringNote ? `a string, ${table.stringNote}` : valueName(b);
}

// The row in `table`, the table of the engine's dialect `read`, of `node`, a
// source value import adds a unit to, with the name a message gives it: a
// column, a cast to DATE or to a type in `casts`, a DATE literal, the current
// date or timestamp, or a date arithmetic import translates, whose row is the
// one its addition gives. MIN, MAX and a function of `keepsType` take the row
// of the value whose type they keep. Otherwise a message about the date
// arithmetic in `node`, or undefined.
function operandRow(node: any, read: string, table: DateTable):
    {row: string; name: string}|string|undefined {
  const b = bare(node);
  if (b?.column) return {row: 'column', name: table.rows.column.name};
  if (isDate(b)) return {row: table.date, name: valueName(b)};
  const cast = table.casts?.[castType((b?.cast ?? b?.try_cast)?.to)];
  if (cast) return {row: cast, name: valueName(b)};
  const name = String(b?.function?.name).toUpperCase();
  const kept = b?.min?.this ?? b?.max?.this ?? (table.keepsType?.includes(name) ? b.function.args?.at(-1) : undefined);
  if (kept) return operandRow(kept, read, table);
  if (b?.function && !b.function.args?.length && table.now.functions.includes(name)) {
    return {row: table.now.row, name};
  }
  const sum = dateSum(b, read);
  if (typeof sum !== 'object') return sum;
  return {row: sum.addition.gives, name: table.rows[sum.addition.gives].name};
}

// Whether `node` is a string literal of a date written YYYY-M-D, perhaps with
// a time of whole seconds written H:M:S after a space or a T, that exists, in
// a year from 1000. Databricks and BigQuery's CAST to DATETIME read it alike.
function dateText(node: any): boolean {
  const text = node?.literal?.literal_type === 'string' ? literalText(node.literal) : undefined;
  const parts = /^(\d{4})-(\d\d?)-(\d\d?)(?:[ T](\d\d?):(\d\d?):(\d\d?))?$/.exec(text ?? '');
  if (!parts) return false;
  const [y, mo, d, h = 0, mi = 0, se = 0] = parts.slice(1).filter(p => p !== undefined).map(Number);
  const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return y >= 1000 && mo >= 1 && mo <= 12 && d >= 1 && d <= days && h <= 23 && mi <= 59 && se <= 59;
}

// The row in `table` of `node`, a source value beside an INTERVAL, when it is
// a column plus or minus a whole number: the row of a DATE plus days, where
// the dialect adds a whole number to a DATE as days. Undefined otherwise. The
// sources and BigQuery add an INTERVAL to no number and a whole number to no
// timestamp, so the column can only be a DATE.
function daysRow(node: any, table: DateTable): {row: string; name: string}|undefined {
  const b = bare(node);
  const kind = kindOf(b);
  if (kind !== 'add' && kind !== 'sub') return undefined;
  const [operand, amount] = dayOperands(kind, b[kind]);
  const days = table.rows[table.date].days;
  return days && bare(operand)?.column && /^-?\d+$/.test(numberText(amount) ?? '') ?
      {row: days.gives, name: table.rows[days.gives].name} : undefined;
}

// The names in any dialect's table: the functions that give the current date,
// those that give the current date or timestamp, and those that add a unit.
const TODAY = new Set(Object.values(DATE_TABLES).flatMap(t => t.today));
const CURRENT = new Set(Object.values(DATE_TABLES).flatMap(t => [...t.today, ...t.now.functions]));
const DATE_FUNCTIONS = new Set(Object.values(DATE_TABLES).flatMap(t => Object.keys(t.functions)));

// The functions whose first argument is a date part, besides those DATE_TABLES
// lists as 'part', with the dialects that read it so. MySQL's and Databricks'
// DATEDIFF(end, start) take two dates.
const PART_FUNCTIONS: Record<string, string[]> = {
  DATE_TRUNC: DIALECTS, DATE_PART: DIALECTS, DATEPART: DIALECTS, DATEDIFF: except('mysql', 'databricks'),
  TIMESTAMPDIFF: ['databricks'],
};

// The functions written only with parentheses. Without them, quoted or not,
// NOW, CURDATE and GETDATE name a column, which the engine reads as the
// function.
const CALLED_ONLY = new Set(['NOW', 'CURDATE', 'GETDATE']);

// The engine's tree of `text`, a source text in `dialect` that the engine
// reads as `read`, as the source reads it: a function of CALLED_ONLY without
// parentheses is a column (see calledColumns), and a MySQL sum that names its
// INTERVAL first adds it to all that follows (see mysqlRest).
function sourceTree(text: string, dialect: string, read: string): any {
  const tree = calledColumns(sqlExpressionTree(text, dialect));
  return read === 'mysql' ? mapTree(tree, mysqlRest) : tree;
}

// `tree`, an engine tree, with each function of CALLED_ONLY written without
// parentheses as a quoted column of its name.
function calledColumns(tree: any): any {
  return mapTree(tree, node => {
    const fn = node.function;
    if (!fn?.no_parens || !CALLED_ONLY.has(String(fn.name).toUpperCase())) return undefined;
    const column = sqlExpressionTree('x', 'BIGQUERY').column;
    return {column: {...column, name: {...column.name, name: fn.name, quoted: true}}};
  });
}

// The MySQL operators that a sum which names its INTERVAL first takes into the
// value it adds the INTERVAL to, by kind: the key of the operand written first,
// and for a binary operator the key of the one written last. MySQL reads
// `INTERVAL 1 MONTH + d - INTERVAL 1 DAY` as INTERVAL 1 MONTH +
// (d - INTERVAL 1 DAY), and `INTERVAL 1 DAY + d > x` as
// INTERVAL 1 DAY + (d > x). It leaves AND, OR and XOR outside the sum.
const INTERVAL_REST: Record<string, string[]> = {
  ...Object.fromEntries([
    'add', 'sub', 'bitwise_or', 'bitwise_and', 'bitwise_xor', 'bitwise_left_shift',
    'bitwise_right_shift', 'eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'null_safe_eq',
  ].map(kind => [kind, ['left', 'right']])),
  like: ['left'], member_of: ['left'], is_null: ['this'], is_true: ['this'], in: ['this'],
  between: ['this'], regexp_like: ['this'],
};

// `node`, a MySQL source node whose operands are grouped as MySQL groups them,
// grouped so too, or undefined when it already is. The engine reads an
// operator after a sum as applying to the sum. MySQL reads an operator of
// INTERVAL_REST after a sum that names its INTERVAL first as part of the value
// the sum adds the INTERVAL to.
function mysqlRest(node: any): any {
  const kind = kindOf(node) ?? '';
  const [first] = INTERVAL_REST[kind] ?? [];
  if (!first) return undefined;
  // The operators between `node` and the sum, which ends its first operand.
  const path: any[] = [];
  let sum = node[kind][first];
  while (!(sum?.add && intervalOf(sum.add.left, 'mysql'))) {
    const last = INTERVAL_REST[kindOf(sum) ?? '']?.[1];
    if (!last) return undefined;
    path.push(sum);
    sum = sum[kindOf(sum)!][last];
  }
  const rest = {[kind]: {...node[kind], [first]: sum.add.right}};
  const grouped = {add: {...sum.add, right: mysqlRest(rest) ?? rest}};
  return path.reduceRight((inner, outer) => {
    const k = kindOf(outer)!;
    return {[k]: {...outer[k], [INTERVAL_REST[k][1]]: inner}};
  }, grouped);
}

// The kinds of node that give a BOOL in BigQuery, and 1 or 0 in MySQL.
const BOOLEANS = new Set([
  'eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'and', 'or', 'not', 'in', 'between',
  'like', 'is_null', 'boolean',
]);

// The kinds of node that compare two values.
const COMPARISONS = new Set(['eq', 'neq', 'lt', 'lte', 'gt', 'gte']);

// The kinds of node that compare, which BigQuery does not chain.
const COMPARING = new Set([...COMPARISONS, 'is_null', 'like', 'in', 'between']);

// The kinds in COMPARING that each source dialect binds, tightest first, as
// its documentation orders them. The engine reads them all at one level from
// left to right, so import translates one without parentheses as an operand of
// another only where the dialect binds it tighter. MySQL also reads two of one
// level from left to right. PostgreSQL rejects two of one level, and Databricks
// does not say how it reads them. The other dialects are left out: Snowflake
// documents no order for these operators, Spanner needs parentheses as BigQuery
// does, SQL Server reads no comparison as a value, and an ANSI_SQL text runs by
// the rules of its tables' database.
const BINDING: Record<string, string[][]> = {
  postgresql: [['between', 'in', 'like'], [...COMPARISONS], ['is_null']],
  mysql: [[...COMPARISONS, 'is_null', 'like', 'in'], ['between']],
  databricks: [[...COMPARISONS], ['between', 'in', 'like', 'is_null']],
};

// The operators a message names, by kind.
const OPERATORS: Record<string, string> = {
  add: '+', sub: '-', mul: '*', neg: '-', eq: '=', neq: '<>', lt: '<', lte: '<=',
  gt: '>', gte: '>=', between: 'BETWEEN', in: 'IN', case: 'CASE', like: 'LIKE',
  is_null: 'IS NULL',
};

// The kind in COMPARING of `node`, an engine node, or undefined. The engine
// reads `s NOT LIKE p` as NOT of a LIKE.
function comparingKind(node: any): string|undefined {
  const kind = kindOf(node?.not?.this) === 'like' ? 'like' : kindOf(node);
  return COMPARING.has(kind!) ? kind : undefined;
}

// The operands of a node of `kind` in COMPARING, by name, first operand first.
// IN's list stands inside its own parentheses.
function operandNames(kind: string): string[] {
  return kind === 'is_null' || kind === 'in' ? ['this'] :
      kind === 'between' ? ['this', 'low', 'high'] : ['left', 'right'];
}

// The operator of `node`, a node comparingKind names, as written, for a message.
function operatorName(node: any): string {
  const kind = comparingKind(node)!;
  if (node.not) return 'NOT LIKE';
  const not: Record<string, string> =
      {is_null: 'IS NOT NULL', in: 'NOT IN', between: 'NOT BETWEEN'};
  return node[kind].not ? not[kind] : OPERATORS[kind];
}

// The message for `node`, a node comparingKind names in the engine's dialect
// `read`, when one of its operands compares too and import does not translate
// the pair, or undefined. Without parentheses, the source may group the two
// operators another way than the engine (see BINDING). BigQuery's LIKE also
// takes no BOOL, and its IN and BETWEEN take a BOOL only beside another BOOL,
// where some sources convert it.
function nestedComparison(node: any, read: string): string|undefined {
  const kind = comparingKind(node)!;
  const value = (node.not?.this ?? node)[kind];
  const levels = BINDING[read];
  const level = (k: string) => levels.findIndex(l => l.includes(k));
  for (const [i, name] of operandNames(kind).entries()) {
    const inner = comparingKind(value[name]);
    const grouped = !inner || (levels && (level(inner) < level(kind) ||
        (i === 0 && read === 'mysql' && level(inner) === level(kind))));
    if (grouped) continue;
    const [outer, operand] = [operatorName(node), operatorName(value[name])];
    const [first, second] = i === 0 ? [operand, outer] : [outer, operand];
    return `${first} and ${second} without parentheses, which databases group in different orders`;
  }
  const values = comparedValues(kind, value) ?? [value.left, value.right];
  return ['like', 'in', 'between'].includes(kind) && values.some(v => comparingKind(bare(v))) ?
      `${operatorName(node)} of a comparison` : undefined;
}

// The first construct in `node`, a source expression in the engine's dialect
// `read`, that import does not translate, named for a message, with the node
// whose check named it, or undefined.
function unknownConstruct(engine: PolyglotEngine, node: any, read: string):
    {name: string; node: any}|undefined {
  if (!node || typeof node !== 'object') return undefined;
  // An array, an identifier, a data type or another part of a node.
  const next = isNode(node) ? nextNodes(kindOf(node)!, Object.values(node)[0], read) :
                              Object.values(node);
  if (next === undefined) return {name: constructName(engine, node, read), node};
  if (typeof next === 'string') return {name: next, node};
  for (const child of next) {
    const unknown = unknownConstruct(engine, child, read);
    if (unknown) return unknown;
  }
  // T-SQL has no BOOLEAN type; @polyglot-sql/sdk injects `<> 0` on non-predicate
  // conditions (`CASE WHEN 1` -> `CASE WHEN 1 <> 0`), hiding invalid conditions
  // before BigQuery AST validation.
  if (read === 'tsql' && isNode(node)) {
    const kind = kindOf(node)!;
    const value = node[kind];
    const conds = kind === 'and' || kind === 'or' ? [value.left, value.right] :
        kind === 'not' ? [value.this] :
        kind === 'case' && !value.operand ? value.whens.map((w: any[]) => w[0]) : [];
    if (conds.some((c: any) => !TSQL_PREDICATES.has(kindOf(bare(c))!))) {
      return {
        name: kind === 'case' ? 'CASE with a non-boolean condition' :
            `${kind.toUpperCase()} of a non-boolean condition`,
        node,
      };
    }
  }
  return undefined;
}

const TSQL_PREDICATES = new Set([
  'eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'and', 'or', 'not',
  'in', 'between', 'like', 'is_null',
]);

// Whether `text` contains a unary `+` stripped by @polyglot-sql/sdk other than
// directly before a number literal (including across comments such as `+/* c */ 1`).
function hasDisallowedUnaryPlus(
    engine: PolyglotEngine, text: string, dialect: string, read: string,
    tree: any): boolean {
  const tokens = engine.tokenize(text, read).tokens ?? [];
  const plusIdx = tokens.flatMap((t, i) => t.token_type === 'PLUS' ? [i] : []);
  let adds = 0;
  const countAdds = (n: any): void => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) {
      n.forEach(countAdds);
      return;
    }
    if (n.add !== undefined) adds++;
    Object.values(n).forEach(countAdds);
  };
  countAdds(tree);
  let extra = plusIdx.length - adds;
  if (extra <= 0) return false;
  const base = JSON.stringify(treeWithoutComments(tree));
  const chars = [...text];
  for (const i of plusIdx) {
    if (tokens[i + 1]?.token_type !== 'NUMBER') continue;
    const {start, end} = tokens[i].span;
    const nextChars = [...chars];
    for (let j = start; j < end; j++) nextChars[j] = ' ';
    const stripped = sqlComments(engine, nextChars.join(''), read).text;
    const reparsed = sourceTree(stripped, dialect, read);
    if (reparsed && JSON.stringify(treeWithoutComments(reparsed)) === base) {
      for (let j = start; j < end; j++) chars[j] = ' ';
      if (--extra === 0) return false;
    }
  }
  return true;
}

// `found.name`, which names `found.node`, a construct of `text`, an
// expression in `dialect` the engine reads as `read`, with the function, the
// date part and a cast's sized type as the author wrote them. `rules` is the
// dialect whose rules named it (see unknownConstruct). The engine reads some
// calls as another function, such as MySQL's CHAR_LENGTH as LENGTH, and some
// date parts by another name, such as SQL Server's `w` as WEEK. The name stays
// as it is when it does not start with the node's own, or the node is not a
// call found in `text`.
function writtenName(
    engine: PolyglotEngine, text: string, dialect: string, read: string,
    rules: string, found: {name: string; node: any}): string {
  const named = writtenCast(engine, text, dialect, read, rules, found);
  const own = constructName(engine, found.node, rules);
  const lead = /^[A-Za-z_]\w*/.exec(named)?.[0];
  if (!lead || lead.toUpperCase() !== own.toUpperCase()) return named;
  const call = writtenCall(engine, text, dialect, read, found.node);
  if (!call) return named;
  const name = call.name + named.slice(lead.length);
  const part = / with part '(.*)'$/.exec(name);
  const written =
      part ? writtenPart(found.node, part[1], call, rules) : undefined;
  return written === undefined ? name :
      `${name.slice(0, part!.index)} with part '${written}'`;
}

// `found.name` with a refused cast's type and its size as the author wrote
// them. The engine holds a type's size in 32 bits, so a larger written size
// comes back wrapped, as 4294967297 comes back as 1, and it normalizes the
// type's own name, as PostgreSQL's NUMERIC comes back as DECIMAL. A type the
// engine does not know is `custom` and carries its wrapped size inside its
// name, as SQL Server's NVARCHAR(4294967297) comes back as NVARCHAR(1). The
// type's spelling comes only from the refused cast's own text (see
// writtenType); when that text is not found, as for a cast written with
// `::`, the engine's spelling stays.
function writtenCast(
    engine: PolyglotEngine, text: string, dialect: string, read: string,
    rules: string, found: {name: string; node: any}): string {
  const kind = kindOf(found.node);
  if (kind !== 'cast' && kind !== 'try_cast' && kind !== 'safe_cast') {
    return found.name;
  }
  const to = (Object.values(found.node)[0] as any)?.to;
  const tail = ` to ${sizedTypeName(to, rules)}`;
  const sized = castSizes(to).length > 0 ||
      (to?.data_type === 'custom' && String(to.name).includes('('));
  if (!sized || !found.name.endsWith(tail)) {
    return found.name;
  }
  const call = writtenCall(engine, text, dialect, read, found.node);
  const written = call && writtenType(call, text, dialect, read, to);
  return !written ? found.name :
                    `${found.name.slice(0, -tail.length)} to ${written}`;
}

// The target type of the refused cast `call`, as its author wrote it, on one
// line and without comments, or undefined. `call` is the cast's own written
// text (see writtenCall), so its type is the run of tokens after the last AS
// outside parentheses, as in CAST(x AS NUMERIC(10, 2)). The run must read
// back as `to` through a CAST in `dialect`, read as `read`.
function writtenType(
    call: WrittenCall, text: string, dialect: string, read: string,
    to: any): string|undefined {
  const arg = call.args.at(-1) ?? [];
  let depth = 0;
  let at = -1;
  arg.forEach((t, i) => {
    if (t.token_type === 'L_PAREN') depth++;
    else if (t.token_type === 'R_PAREN') depth--;
    else if (t.token_type === 'AS' && depth === 0) at = i;
  });
  if (at < 0 || at + 1 >= arg.length) return undefined;
  const spelled = oneLine(text, arg.slice(at + 1));
  const tree = sourceTree(`CAST(x AS ${spelled})`, dialect, read);
  return JSON.stringify(treeWithoutComments(tree?.cast?.to)) ===
          JSON.stringify(treeWithoutComments(to)) ?
      spelled :
      undefined;
}

// The text of `tokens`, a run of a call's tokens in `text`, on one line:
// each token as written. The comments, spaces and line breaks between two
// tokens collapse to one space, dropped after an opening parenthesis and
// before a parenthesis or a comma, so that CAST(x AS VARCHAR(10 /* max */))
// echoes VARCHAR(10).
function oneLine(text: string, tokens: SqlToken[]): string {
  const chars = [...text];
  const written = (t: SqlToken) =>
      chars.slice(t.span.start, t.span.end).join('');
  return tokens
      .map((t, i) => {
        const spaced = i > 0 && tokens[i - 1].span.end < t.span.start &&
            !written(tokens[i - 1]).endsWith('(') && !/^[(),]/.test(written(t));
        return (spaced ? ' ' : '') + written(t);
      })
      .join('');
}

// A call as written: its function name, and the tokens of each argument.
// `text` gives the text of a run of its tokens.
interface WrittenCall {
  name: string;
  args: SqlToken[][];
  text: (tokens: SqlToken[]) => string;
}

// The call in `text`, an expression in `dialect` the engine reads as `read`,
// whose tree as sourceTree reads it is `node`, or undefined when no call in
// `text` gives `node`.
function writtenCall(
    engine: PolyglotEngine, text: string, dialect: string, read: string,
    node: any): WrittenCall|undefined {
  const chars = [...text];
  const slice = (from: SqlToken, to: SqlToken) =>
      chars.slice(from.span.start, to.span.end).join('');
  const tokens = engine.tokenize(text, read).tokens ?? [];
  const wanted = JSON.stringify(treeWithoutComments(node));
  for (const [i, t] of tokens.entries()) {
    if (tokens[i + 1]?.token_type !== 'L_PAREN') continue;
    // The arguments, split at each comma outside parentheses.
    const args: SqlToken[][] = [[]];
    let depth = 0;
    let end = -1;
    for (let j = i + 2; j < tokens.length && end < 0; j++) {
      const k = tokens[j].token_type;
      if (k === 'R_PAREN' && depth === 0) end = j;
      else if (k === 'COMMA' && depth === 0) args.push([]);
      else {
        if (k === 'L_PAREN') depth++;
        if (k === 'R_PAREN') depth--;
        args.at(-1)!.push(tokens[j]);
      }
    }
    if (end < 0) continue;
    const tree = sourceTree(slice(t, tokens[end]), dialect, read);
    if (JSON.stringify(treeWithoutComments(tree)) === wanted) {
      return {
        name: slice(t, t),
        args: args.filter(a => a.length),
        text: run => slice(run[0], run[run.length - 1]),
      };
    }
  }
  return undefined;
}

// The date part a message names `part` in `node`, the tree of `call`, as the
// author wrote it, without quotes or enclosing parentheses, or undefined when
// no single argument gives it. A column named like the part is left out when
// another argument names it too. In EXTRACT it is the text before FROM. A
// part that partSpelling wrote from the part node itself is final, so that
// another argument spelled like it cannot stand in for it; `rules` is the
// dialect partSpelling spelled it for.
function writtenPart(node: any, part: string, call: WrittenCall,
                     rules: string): string|undefined {
  const extract = kindOf(node) === 'extract';
  const args = (Object.values(node)[0] as any)?.args ?? [];
  if (args.some((a: any) => partName(a) === undefined &&
                    partSpelling(a, rules) === part)) {
    return undefined;
  }
  const named = args.flatMap((a: any, i: number) =>
      String(partName(a)).toUpperCase() === part.toUpperCase() ? [i] : []);
  const at = extract ? [0] :
      named.length > 1 ? named.filter((i: number) => !bare(args[i])?.column) :
                         named;
  const arg = at.length === 1 ? call.args[at[0]] : undefined;
  if (!arg) return undefined;
  const from = extract ? arg.findIndex(t => t.token_type === 'FROM') : -1;
  let tokens = from < 0 ? arg : arg.slice(0, from);
  while (tokens.length > 2 && tokens[0].token_type === 'L_PAREN' &&
         tokens.at(-1)!.token_type === 'R_PAREN') {
    tokens = tokens.slice(1, -1);
  }
  if (!tokens.length) return undefined;
  return tokens.length === 1 ? tokens[0].text : call.text(tokens);
}

// `node` with no comments, which a tree keeps beside the tokens they follow.
function treeWithoutComments(node: any): any {
  if (Array.isArray(node)) return node.map(treeWithoutComments);
  if (!node || typeof node !== 'object') return node;
  return Object.fromEntries(
      Object.entries(node)
          .filter(([k]) => !k.endsWith('comments'))
          .map(([k, v]) => [k, treeWithoutComments(v)]));
}

// Whether `v` is an engine node: an object with one key, its kind, whose value
// is an object, or null for a node with no parts, such as PI() or NULL.
function isNode(v: any): boolean {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const values = Object.values(v);
  return values.length === 1 && (values[0] === null ||
      (typeof values[0] === 'object' && !Array.isArray(values[0])));
}

// The kind of `node`, an engine node, or undefined.
function kindOf(node: any): string|undefined {
  return isNode(node) ? Object.keys(node)[0] : undefined;
}

// The parts of a node of `kind` that import still has to check, the name of
// a construct in it import does not translate, or undefined when import does
// not translate the node.
function nextNodes(kind: string, value: any, read: string):
    unknown[]|string|undefined {
  // A node with no parts, such as NULL.
  if (value === null) return KINDS[kind]?.includes(read) ? [] : undefined;
  const node = {[kind]: value};
  const nested = comparingKind(node) ? nestedComparison(node, read) : undefined;
  if (nested) return nested;
  // The engine reads infix NOT LIKE, NOT ILIKE and NOT RLIKE, and PostgreSQL's
  // !~ and !~*, as a `not` node wrapping the operator, so import checks the
  // operator at the `not` node and the message names NOT for those. NOT after
  // the operand of IN or BETWEEN sets a `not` flag on the node. For any other
  // `not` node, such as a prefix NOT, the message names the node it wraps
  // without NOT.
  const wrapped = kind === 'not' ? kindOf(value.this) : undefined;
  const [checkKind, checkValue, prefix] =
      ['like', 'i_like', 'regexp_like', 'regexp_i_like'].includes(wrapped!) ?
      [wrapped!, value.this[wrapped!], 'NOT '] :
      [kind, value, ['in', 'between'].includes(kind) && value.not ? 'NOT ' : ''];
  // In a dialect whose INTERVALs are values, an INTERVAL that import reads,
  // alone or compared, is BigQuery's INTERVAL of its units (see forBigQuery).
  const table = DATE_TABLES[read];
  const added = table?.sums && isNode(node) ? intervalOf(node, read) : undefined;
  if (added) {
    const parsed = readInterval(added, table, read);
    return typeof parsed === 'string' ? parsed : parsed.map(p => p.amount);
  }
  // MySQL reads a comparison as the number 1 or 0 outside a condition, and
  // BigQuery gives a BOOL there. For a kind import translates from no dialect,
  // such as IS TRUE, the message names the node instead (see constructName).
  if (read === 'mysql' && (checkKind === 'function' || KINDS[checkKind])) {
    const conditions = conditionValues(checkKind, checkValue);
    const children = (checkKind === 'function' ? checkValue.args ?? [] : Object.values(checkValue))
                         .flat(Infinity);
    if (children.some((c: any) => !conditions.includes(c) && BOOLEANS.has(kindOf(bare(c))!))) {
      const name = OPERATORS[checkKind] ?? checkValue.original_name ??
          (checkKind === 'function' ? checkValue.name : checkKind);
      return `${prefix}${String(name).toUpperCase()} of a comparison`;
    }
  }
  if (kind === 'function') return functionArgs(value, read);
  if (!KINDS[kind]?.includes(read) || !KINDS[checkKind]?.includes(read)) return undefined;
  const written = (c: string) => c === 'ignore_nulls' ? c in checkValue :
      ![null, undefined, false].includes(checkValue[c]) && checkValue[c].length !== 0;
  const clause = Object.entries(CLAUSES[checkKind] ?? {}).find(([c]) => written(c));
  if (clause) return `${prefix}${checkKind.toUpperCase()} with ${clause[1]}`;
  const joined = kind === 'concat' && joinProblem('||', [value.left, value.right], read);
  if (joined) return joined;
  if (read === 'spanner') {
    const spanner = spannerNodes(kind, value, prefix);
    if (spanner) return spanner;
  }
  if (kind === 'literal') {
    if (value.literal_type === 'number' && !numberFits(value.value)) {
      return `the number ${value.value}`;
    }
    if (value.literal_type === 'date' && !PLAIN_DATE.test(value.value)) {
      return `DATE '${value.value}'`;
    }
    const type = value.literal_type.replaceAll('_', ' ');
    return LITERALS.has(value.literal_type) ? [] : `${article(type)} ${type} literal`;
  }
  if (kind === 'cast' || kind === 'try_cast' || kind === 'safe_cast') {
    return castProblem(kind, value, read) ?? [value.this];
  }
  if (kind === 'count' && bare(value.this)?.tuple) return 'COUNT of more than one value';
  // BigQuery averages and divides an INTERVAL to whole microseconds, rounding
  // down. PostgreSQL and Databricks round to the nearest microsecond, and
  // Databricks gives a year-month INTERVAL in whole months.
  const averaged = (kind === 'avg' ? [value.this] : kind === 'div' ? [value.left, value.right] : [])
      .filter(n => intervalTyped(n, read));
  if (averaged.length) {
    return `${kind === 'avg' ? 'AVG' : '/'} of ${averaged.some(n => isInterval(n, read)) ? 'an INTERVAL' : 'a date'}`;
  }
  if (kind === 'add' || kind === 'sub' || kind === 'mul') return arithmetic(kind, value, read);
  // The sources read a string beside AND, OR or NOT as a truth value or a
  // number, and BigQuery rejects it. MySQL reads `a || ' '` as OR.
  if (['and', 'or', 'not'].includes(kind) &&
      [value.left, value.right, value.this].some(n => bare(n)?.literal?.literal_type === 'string')) {
    return `${kind.toUpperCase()} of a string`;
  }
  const exact = exactForm(node, read);
  if (typeof exact === 'string') return `${prefix}${exact}`;
  // Snowflake and SQL Server have no default escape character in LIKE, where
  // BigQuery's is a backslash. SQL Server reads [ in a pattern as a set of
  // characters.
  if (checkKind === 'like') {
    const pattern = String(bare(checkValue.right)?.literal?.value);
    if (['snowflake', 'tsql'].includes(read) && pattern.includes('\\')) {
      return `${prefix}LIKE with a backslash in its pattern`;
    }
    if (read === 'tsql' && pattern.includes('[')) {
      return `${prefix}LIKE with a bracket in its pattern`;
    }
  }
  if (kind === 'extract') {
    const part = String(partName(value.field));
    return intervalPart(part, value.this, read) ? [value.this] : PARTS[part.toLowerCase()] ?
        dateValue('EXTRACT', value.this) : `EXTRACT with part '${part.toUpperCase()}'`;
  }
  if (PARTS[kind]) return dateValue(kind.toUpperCase(), value.this);
  return Object.values(value);
}

// The values of a node of `kind` that MySQL reads as truth values: the
// operands of AND, OR and NOT, the conditions of a CASE without an operand
// and of IF, and the operand of IS NULL and COUNT, whose answer is the same
// for a BOOL. A value in parentheses stands where the parentheses stand.
function conditionValues(kind: string, value: any): unknown[] {
  return kind === 'and' || kind === 'or' ? [value.left, value.right] :
      ['not', 'is_null', 'count', 'paren', 'annotated'].includes(kind) ? [value.this] :
      kind === 'if_func' ? [value.condition] :
      kind === 'case' && !value.operand ? value.whens.map((w: any[]) => w[0]) : [];
}

// The name of a construct in `value`, a cast of `kind` in the
// engine's dialect `read`, that import does not translate, or undefined.
// BigQuery's CAST rejects a string with a time of day as a DATE, and its
// SAFE_CAST gives NULL, where the sources give the date. The engine writes
// Databricks' CAST as SAFE_CAST, and Snowflake's TRY_CAST to TIMESTAMP as a
// TIMESTAMP, where its CAST gives a TIMESTAMP_NTZ. Snowflake's TRY_CAST to a
// timestamp also reads date and time formats that BigQuery's SAFE_CAST gives
// NULL for, such as '05-Mar-2016'.
function castProblem(kind: string, value: any, read: string): string|undefined {
  const type = castType(value.to);
  const name = kind === 'try_cast' ? 'TRY_CAST' : 'CAST';
  if (!CAST_TYPES[type]?.includes(read) || castSizes(value.to).length) {
    return `${name} to ${sizedTypeName(value.to, read)}`;
  }
  if (kind === 'try_cast' && read === 'snowflake' && ['timestamp', 'TIMESTAMPNTZ'].includes(type)) {
    return `TRY_CAST to ${typeName(type, read)}`;
  }
  if (type !== 'date') return undefined;
  const b = bare(value.this);
  const text = b?.literal?.literal_type === 'string' ? b.literal.value : undefined;
  if (text !== undefined && !PLAIN_DATE.test(text)) return `${name} to DATE of '${text}'`;
  return text === undefined && (kind !== 'cast' || read === 'databricks') ?
      `${name} to DATE of ${valueName(b)}` : undefined;
}

// Whether BigQuery reads `text`, a number literal, as the source does: an
// integer within INT64, or a decimal a BIGNUMERIC holds.
function numberFits(text: string): boolean {
  const [whole, fraction] = text.split('.');
  if (!/^\d*\.?\d*$/.test(text)) return false;
  if (fraction === undefined) return BigInt(whole || '0') <= 9223372036854775807n;
  return whole.replace(/^0+/, '').length <= 38 && fraction.length <= 38;
}

// The operands of `+`, `-` or `*`, a node of `kind` in the engine's dialect
// `read`, to check next, or a message. The same SQL can give another value in
// BigQuery when import cannot see the operands' types: PostgreSQL's date minus
// date is a number of days, where BigQuery gives an INTERVAL. So import
// translates `+` and `-`, and `*` in MySQL and SQL Server, only beside a number
// literal or a SUM, COUNT or AVG, or as date arithmetic its dialect's table in
// DATE_TABLES holds. MySQL and SQL Server read a date beside a number as a
// number or a count of days, and every source reads a string beside a number as
// a number. So import refuses a value it can see is a date or a time in any
// other arithmetic, also when MAX, COALESCE or a similar function returns it.
// MySQL turns such a value into the number of its digits. A
// date column is not visible, so a date column plus a number is translated as
// written, which in BigQuery adds days to a DATE. MySQL gives a number there.
// SPANNER arithmetic is BigQuery's.
function arithmetic(kind: string, value: any, read: string): unknown[]|string {
  const sides = [value.left, value.right];
  const op = OPERATORS[kind];
  const table = DATE_TABLES[read];
  const joined = table?.sums ? intervalValue({[kind]: value}, read, table) : undefined;
  if (joined) return typeof joined === 'string' ? joined : joined.values;
  const sum = kind === 'mul' ? undefined : dateSum({[kind]: value}, read);
  if (sum) return typeof sum === 'string' ? sum : [sum.operand, ...(sum.values ?? [sum.amount])];
  if (timeDifference({[kind]: value}, read)) return sides;
  // An INTERVAL times an amount that may not be an INT64 (see notWhole).
  const interval = kind === 'mul' && read !== 'spanner' ? sides.findIndex(s => isInterval(s, read)) : -1;
  const factor = interval >= 0 ? notWhole(sides[1 - interval], read) : undefined;
  if (factor) return `an INTERVAL times ${factor}`;
  if (sides.some(s => bare(s)?.literal?.literal_type === 'string')) return `${op} of a string`;
  if (read === 'spanner') return sides;
  // A `+` or `-` with an INTERVAL that the steps above do not translate, such
  // as an INTERVAL plus a number, which the sources and BigQuery reject.
  const dated = sides.find(s => dateValued(s, read) || (kind !== 'mul' && isInterval(s, read)));
  if (dated) return `${op} of ${isInterval(dated, read) ? 'an INTERVAL' : `a date${table?.numbers ? `, which ${DIGITS_NOTE}` : ''}`}`;
  if (kind === 'mul' && !CONVERTING.has(read)) return sides;
  return sides.some(isNumber) ? sides :
      `${op} without a number, SUM, COUNT or AVG on one side`;
}

// The amount of `added`, an engine interval, as written, or undefined when it
// is not a number or a string.
function intervalAmount(added: any): string|undefined {
  return numberText(added?.this) ?? literalText(bare(added?.this)?.literal);
}

// The date and the number of days in `value`, a `+` or `-` of `kind`. A `+`
// may name the number first.
function dayOperands(kind: string, value: any): [any, any] {
  return kind === 'add' && numberText(value.left) !== undefined ? [value.right, value.left] :
                                                                  [value.left, value.right];
}

// The operands whose value `node`, a source value, can give as its own: the
// operand of MIN or MAX, each operand of COALESCE, IFNULL or NVL, each result of
// IF or CASE, and the first operand of NULLIF. The other nodes import translates
// compute a new value.
function returned(node: any): any[] {
  const b = bare(node);
  return b?.min ? [b.min.this] : b?.max ? [b.max.this] : b?.coalesce ? b.coalesce.expressions :
      b?.nvl ? [b.nvl.this, b.nvl.expression] :
      b?.if_func ? [b.if_func.true_value, b.if_func.false_value] :
      b?.case ? [...b.case.whens.map((w: any[]) => w[1]), b.case.else_] :
      String(b?.function?.name).toUpperCase() === 'NULLIF' ? [b.function.args[0]] : [];
}

// The kinds of node and the functions that give a number, a BOOL, a date or a
// time, whatever their operands are.
const NOT_TEXT = new Set([
  ...BOOLEANS, 'neg', 'add', 'sub', 'mul', 'div', 'sum', 'count', 'avg', 'abs', 'floor',
  'ceil', 'length', 'extract', ...Object.keys(PARTS), ...CURRENT, ...DATE_FUNCTIONS, 'ROUND',
  'DATE_TRUNC', 'DATE_PART', 'DATEDIFF', 'DATE_DIFF', 'TIMESTAMPDIFF', 'interval',
]);

// The message for `op`, || or CONCAT in the engine's dialect `read`, when one
// of `parts` is visibly not text, or undefined. Such a value is a literal
// other than a string, a cast import translates, a number, date or time
// function, arithmetic or a comparison. Import translates no cast to text.
// BigQuery writes such a value in its own format, such as '12.5' for the
// NUMERIC 12.50. A column's type is not visible, so a join of columns is
// translated. Spanner joins only text.
function joinProblem(op: string, parts: any[], read: string): string|undefined {
  if (read === 'spanner') return undefined;
  const notText = parts.map(bare).some(b => {
    const kind = kindOf(b) ?? '';
    const cast = b?.cast ?? b?.try_cast;
    return NOT_TEXT.has(kind === 'function' ? String(b.function.name).toUpperCase() : kind) ||
        (cast && CAST_TYPES[castType(cast.to)]?.includes(read)) ||
        (kind === 'literal' && b.literal.literal_type !== 'string');
  });
  return notText ? `${op} of a value that is not text` : undefined;
}

// The groups of visible types that BigQuery compares with each other, or gives
// as results of one COALESCE, NVL, IF or CASE. The sources also compare a
// TIMESTAMP with a DATE or a DATETIME, and MySQL a date or a time with a
// number (see valueForms). Each type of INTERVAL in a dialect's `sums` is a
// group of its own.
const COMPARED = [['DATE', 'DATETIME'], ['TIMESTAMP'], ['number']];

// The values a node of `kind`, a comparison, BETWEEN, IN or a CASE with an
// operand, compares, or undefined for another kind.
function comparedValues(kind: string, value: any): any[]|undefined {
  return COMPARISONS.has(kind) ? [value.left, value.right] :
      kind === 'between' ? [value.this, value.low, value.high] :
      kind === 'in' ? [value.this, ...value.expressions] :
      kind === 'case' && value.operand ? [value.operand, ...value.whens.map((w: any[]) => w[0])] :
      undefined;
}

// BigQuery's type for `node`, a source value in the engine's dialect `read`,
// when the translation is visibly a DATE, a DATETIME or a TIMESTAMP: a DATE
// literal, a cast on the list, the current date or timestamp, date arithmetic
// import translates, by its row in DATE_TABLES, PostgreSQL's DATE_TRUNC of a
// DATE, Databricks' date_trunc, or the widest type of the values that
// COALESCE or a similar function returns, in the order of WIDER. A SPANNER
// text's current timestamp is a TIMESTAMP.
function timeType(node: any, read: string): string|undefined {
  if (isDate(node)) return 'DATE';
  const b = bare(node);
  // PostgreSQL truncates a DATE as a timestamp with time zone.
  const fn = b?.function;
  if (read === 'postgresql' && String(fn?.name).toUpperCase() === 'DATE_TRUNC' && isDate(fn.args?.[1])) {
    return 'TIMESTAMP';
  }
  // Databricks truncates any value as a TIMESTAMP.
  if (read === 'databricks' && String(fn?.name).toUpperCase() === 'DATE_TRUNC') return 'TIMESTAMP';
  const table = DATE_TABLES[read];
  const found = table && operandRow(b, read, table);
  if (typeof found === 'object') return table.rows[found.row].type;
  const results = returned(b).map(v => timeType(v, read));
  const widest = WIDER.filter(t => results.includes(t)).at(-1);
  if (widest) return widest;
  if (read === 'spanner' && CURRENT.has(String(b?.function?.name).toUpperCase())) return 'TIMESTAMP';
  const type = castType((b?.cast ?? b?.try_cast ?? b?.safe_cast)?.to);
  const types: Record<string, string> = {
    timestamp: read === 'spanner' ? 'TIMESTAMP' : 'DATETIME', TIMESTAMPNTZ: 'DATETIME',
    timestamptz: 'TIMESTAMP',
  };
  return CAST_TYPES[type]?.includes(read) ? types[type] : undefined;
}

// The types of values that one COALESCE, IF or CASE can give, each giving
// way to those after it: BigQuery merges a DATE into a DATETIME, and import a
// DATE or a DATETIME into a TIMESTAMP where it writes TIMESTAMP(x) around it
// (see valueForms).
const WIDER = ['DATE', 'DATETIME', 'TIMESTAMP'];

// The values `node`, a source value, can give: `node`, or each value it gives
// as its own, such as COALESCE's operands.
function givenValues(node: any): any[] {
  const results = returned(node);
  return results.length ? results.flatMap(givenValues) : [node];
}

// --- Exact forms ----------------------------------------------------------------
//
// Some constructs give another value or type when the engine translates them,
// and BigQuery has a form that gives the source's. forBigQuery puts a FORM_CALL
// for that form in place of the construct, and formSql writes the form with the
// operands the engine translated.

// The name of the call that stands for a form in the text the engine
// translates. Its first argument is the form's BigQuery SQL, in which _1, _2
// and so on stand for the arguments that follow, each as an argument of a
// function or of CAST. A source text that calls it is refused, since it is no
// function on the lists.
const FORM_CALL = 'KCMD_BIGQUERY_FORM';

// The dialects whose NULLIF gives the type of its first value, and those
// whose NULLIF is BigQuery's.
const NULLIF_FIRST = new Set(['postgresql', 'databricks', 'tsql', 'snowflake']);
const NULLIF_BIGQUERY = new Set(['spanner']);

// A FORM_CALL of `sql`, BigQuery SQL that names `operands`, source values, _1,
// _2 and so on.
function formCall(sql: string, operands: any[]): any {
  const call = sqlExpressionTree(`${FORM_CALL}('')`, 'BIGQUERY').function;
  return {function: {...call, args: [{literal: {literal_type: 'string', value: sql}}, ...operands]}};
}

// The source comparison `left` = `right`.
function equal(left: any, right: any): any {
  return {eq: {left, right, left_comments: [], operator_comments: [], trailing_comments: []}};
}

// `node` with each value in it that `swap` has replaced by what `swap` gives.
function swapped(node: any, swap: Map<any, any>): any {
  if (swap.has(node)) return swap.get(node);
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(n => swapped(n, swap));
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, swapped(v, swap)]));
}

// The node to write in place of `node`, a source node in the engine's dialect
// `read`, with a FORM_CALL for each form it needs; a message when import does
// not translate it; or undefined to translate it as it is. PostgreSQL
// truncates a DATE as a timestamp with time zone at midnight UTC, which a unit
// of a day or less leaves at the date. A comparison, a negated value, and the
// results of one COALESCE, NVL, IF or CASE, get the forms valueForms gives.
// PI() is ACOS(-1), since BigQuery has no PI().
function exactForm(node: any, read: string): any {
  const kind = kindOf(node) ?? '';
  const value = node[kind];
  const args: any[] = kind === 'function' ? value.args ?? [] : [];
  const name = String(value?.name).toUpperCase();
  if (kind === 'pi') return formCall('ACOS(-1)', []);
  if (read === 'postgresql' && name === 'DATE_TRUNC' && args.length === 2 && isDate(args[1])) {
    const unit = TRUNC_PARTS[String(partName(args[0])).toLowerCase()];
    const day = ['DAY', ...SUB_DAY].includes(unit);
    return unit && formCall(day ? 'TIMESTAMP(_1)' : `TIMESTAMP(DATE_TRUNC(_1, ${unit}))`, [args[1]]);
  }
  // Databricks truncates a DATE, a TIMESTAMP or a TIMESTAMP_NTZ as a TIMESTAMP
  // in UTC, as BigQuery truncates TIMESTAMP(x).
  const unit = read === 'databricks' && name === 'DATE_TRUNC' && args.length === 2 && truncUnit(args[0], read);
  if (unit) return formCall(`TIMESTAMP_TRUNC(TIMESTAMP(_1), ${unit})`, [args[1]]);
  // Databricks' timestampdiff counts whole units (see TIMESTAMP_DIFFS).
  const diff = DATE_TABLES[read]?.diffs?.includes(name) && args.length === 3 && diffSql(args[0]);
  if (diff) return formCall(diff, args.slice(1));
  if (DATE_TABLES[read]?.dayDiffs?.includes(name) && args.length === 2) return dayDiffForm(name, args, read);
  if (name === 'NULLIF' && args.length === 2) return nullifForm(args, read);
  if (kind === 'sub' && timeDifference(node, read)) return formCall(DIFFERENCE, [value.left, value.right]);
  // EXTRACT and DATE_PART of an INTERVAL (see INTERVAL_PARTS). PostgreSQL's
  // DATE_PART gives a double.
  const extracted = kind === 'extract' ? [partName(value.field), value.this] :
      name === 'DATE_PART' && args.length === 2 ? [partName(args[0]), args[1]] : [];
  const part = extracted.length ? intervalPart(extracted[0], extracted[1], read) : undefined;
  if (part) return formCall(kind === 'extract' ? part : `CAST(${part} AS FLOAT64)`, [extracted[1]]);
  const merged = ['coalesce', 'nvl', 'if_func', 'case'].includes(kind) ? returned(node) : [];
  const pairs: [any[], string, Use][] = [
    [comparedValues(kind, value) ?? [], OPERATORS[kind], kind === 'in' || kind === 'case' ? 'matched' : kind === 'between' ? 'between' : 'compared'],
    [kind === 'neg' ? [value.this] : [], OPERATORS[kind], 'negated'],
    [merged, valueName(node), 'results'],
  ];
  const swap = new Map();
  for (const [values, how, use] of pairs) {
    const forms = valueForms(values, read, use);
    if (typeof forms === 'string') return `${how} on ${forms}`;
    forms.forEach((f, v) => swap.set(v, f));
  }
  const result = swap.size ? swapped(node, swap) : undefined;
  const over = overInterval(node, read);
  if (typeof over === 'string') return over;
  return over ? equalities(kind, (result ?? node)[kind]) : result;
}

// Whether `node`, a source node in the engine's dialect `read`, is IN or a
// CASE with an operand that compares an INTERVAL, or a message. BigQuery
// rejects IN and CASE over an INTERVAL when the query runs, though a dry run
// accepts them, so import writes the equalities they compare by (see
// equalities), where each value is an INTERVAL literal, a sum, difference or
// negation of them, a column or NULL. Any other value stays untranslated.
function overInterval(node: any, read: string): boolean|string {
  const kind = kindOf(node) ?? '';
  const value = node[kind];
  if (kind !== 'in' && !(kind === 'case' && value.operand)) return false;
  const values = comparedValues(kind, value)!;
  if (!values.some(v => intervalKind(v, read))) return false;
  const plain = (v: any) => !bare(v) || bare(v).null !== undefined || bare(v).column || intervalKind(v, read)?.literals;
  return values.every(plain) || `${kind === 'in' ? 'IN' : 'CASE'} over an INTERVAL other than a literal, a sum of literals or a column`;
}

// `value`, IN or a CASE with an operand, as the equalities it compares by:
// `x IN (a, b)` as `(x = a OR x = b)`, NOT IN as NOT of them, and `CASE x WHEN
// a` as `CASE WHEN x = a`. They give the same truth values, also when a value
// is NULL. An equality with a literal NULL is NULL whatever the other value
// is, and BigQuery's `=` takes no literal NULL, so it becomes
// CAST(NULL AS BOOL).
function equalities(kind: string, value: any): any {
  const is = (a: any, b: any) =>
      [a, b].some(n => bare(n)?.null !== undefined) ? sqlExpressionTree('CAST(NULL AS BOOL)', 'BIGQUERY') : equal(a, b);
  if (kind === 'case') {
    return {case: {...value, operand: null, whens: value.whens.map(([w, r]: any[]) => [is(value.operand, w), r])}};
  }
  const or = (left: any, right: any) =>
      ({or: {left, right, left_comments: [], operator_comments: [], trailing_comments: []}});
  const any = {paren: {this: value.expressions.map((e: any) => is(value.this, e)).reduce(or), trailing_comments: []}};
  return value.not ? {paren: {this: {not: {this: any}}, trailing_comments: []}} : any;
}

// Whether `node`, a source value in the engine's dialect `read`, is a
// difference the dialect gives as an INTERVAL of days and a time of day (see
// `differences`): a `-` of two values visibly a DATE, a DATETIME or a
// TIMESTAMP, one of them not a DATE. PostgreSQL and Databricks read a date or
// a timestamp without time zone there at its midnight or wall-clock time in
// UTC, as TIMESTAMP(x) does, and give each whole 24 hours of the difference as
// days, with the time of day of the same sign. BigQuery's difference of two
// TIMESTAMPs is in hours, which JUSTIFY_HOURS moves into days the same way.
function timeDifference(node: any, read: string): boolean {
  const b = bare(node);
  if (!DATE_TABLES[read]?.differences || !b?.sub) return false;
  const types = [b.sub.left, b.sub.right].map(v => timeType(v, read));
  return types.every(t => WIDER.includes(t!)) && types.some(t => t !== 'DATE');
}
const DIFFERENCE = 'JUSTIFY_HOURS(TIMESTAMP(_1) - TIMESTAMP(_2))';

// BigQuery's SQL for each part of an INTERVAL _1 that PostgreSQL's EXTRACT
// gives, by its name in lower case, as an exact NUMERIC. Both keep an
// INTERVAL's months, days and time of day apart, and give each field with
// its own sign: the years of its months toward zero and the rest of the
// months, its days, the hours of its time of day and the minutes and seconds
// below them. BigQuery gives the seconds whole and their fraction as
// MICROSECOND. PostgreSQL's quarter is the rest of the months divided by 3,
// toward zero, plus 1. Its epoch counts a year as 365.25 days and a month as
// 30.
const MICROS_OF_SECONDS = 'EXTRACT(SECOND FROM _1) * 1000000 + EXTRACT(MICROSECOND FROM _1)';
const INTERVAL_PARTS = lookup({
  ...Object.fromEntries(['year', 'month', 'day', 'hour', 'minute'].map(
      p => [p, `CAST(EXTRACT(${p.toUpperCase()} FROM _1) AS NUMERIC)`])),
  quarter: 'CAST(DIV(EXTRACT(MONTH FROM _1), 3) + 1 AS NUMERIC)',
  ...Object.fromEntries(([['decade', 10], ['century', 100], ['millennium', 1000]] as const).map(
      ([p, n]) => [p, `CAST(DIV(EXTRACT(YEAR FROM _1), ${n}) AS NUMERIC)`])),
  second: `(CAST(${MICROS_OF_SECONDS} AS NUMERIC) / 1000000)`,
  millisecond: `(CAST(${MICROS_OF_SECONDS} AS NUMERIC) / 1000)`,
  microsecond: `CAST(${MICROS_OF_SECONDS} AS NUMERIC)`,
  epoch: '(CAST(EXTRACT(YEAR FROM _1) * 31557600000000 + EXTRACT(MONTH FROM _1) * 2592000000000 + ' +
      `EXTRACT(DAY FROM _1) * 86400000000 + EXTRACT(HOUR FROM _1) * 3600000000 + ` +
      `EXTRACT(MINUTE FROM _1) * 60000000 + ${MICROS_OF_SECONDS} AS NUMERIC) / 1000000)`,
});

// The SQL in INTERVAL_PARTS for EXTRACT or DATE_PART of `part` from `node`, a
// source value in the engine's dialect `read`, when the dialect has
// `intervalParts` and `node` is visibly an INTERVAL value, or undefined.
function intervalPart(part: unknown, node: any, read: string): string|undefined {
  return DATE_TABLES[read]?.intervalParts && intervalKind(node, read) ?
      INTERVAL_PARTS[String(part).toLowerCase()] : undefined;
}

// How a node uses the values valueForms gets: it compares them with `=`, `<`
// and the like, tests the first with BETWEEN, matches them with IN or a CASE
// with a value, negates one, or gives them as its results.
type Use = 'compared'|'between'|'matched'|'negated'|'results';

// Why a MySQL date or time used as a number stays untranslated, for a
// message.
const DIGITS_NOTE = 'MySQL turns into its digits';

// The FORM_CALL in place of each of `values`, the values a node uses as `use`
// says, by value, or the types BigQuery does not compare, for a message.
// BigQuery compares the visible types of one group of COMPARED. A dialect that
// `stamps` compares a DATE or a DATETIME with a TIMESTAMP, and gives them as
// results, as TIMESTAMP(x). BigQuery negates no literal NULL. A dialect that
// reads `numbers`, MySQL, turns a date or a time negated or compared with a
// number into the number of its digits, and one among number or text results
// into text, which import leaves untranslated (see mysqlKind).
function valueForms(values: any[], read: string, use: Use): Map<any, any>|string {
  const order = COMPARED.flat();
  const typeOf = (v: any) => timeType(v, read) ?? (isNumber(v) ? 'number' : intervalKind(v, read)?.type);
  const numbers = DATE_TABLES[read]?.numbers;
  if (use === 'negated' && bare(values[0])?.null !== undefined) return 'NULL';
  const date = numbers ? values.find(v => v && mysqlKind(v, read) === 'date') : undefined;
  if (date) {
    const name = dateName(date, read);
    // A string MySQL and BigQuery read as the same date or DATETIME compares
    // alike in both, with `=`, `<` and the like, or as the bounds of a date in
    // BETWEEN. IN and CASE match strings with each other as text.
    const datetime = values.every(v => !v || mysqlKind(v, read) !== 'date' || timeType(v, read) === 'DATETIME');
    const paired = use === 'compared' || (use === 'between' && mysqlKind(values[0], read) === 'date');
    const plain = (v: any) => paired && canonicalDate(v, datetime);
    const other = values.map(v => v && !plain(v) && mysqlKind(v, read)).find(k => k === 'number' || k === 'text');
    const why = use === 'results' ? 'gives as text' : other === 'number' ? 'compares by the digits of the date' :
        'compares by reading the string as a date by its own rules';
    if (use === 'negated') return `${article(name)} ${name}, which ${DIGITS_NOTE}`;
    if (other) return `${article(name)} ${name} and a ${other === 'text' ? 'string' : 'number'}, which MySQL ${why}`;
  }
  const types = [...new Set(values.map(typeOf))]
      .filter((t): t is string => !!t).sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const group = COMPARED.find(g => g.includes(types[0])) ?? [types[0]];
  const other = types.find(t => !group.includes(t));
  if (!other) return new Map();
  const problem = `${article(types[0])} ${types[0]} and ${article(other)} ${other}`;
  if (DATE_TABLES[read]?.stamps && use !== 'negated' && types.every(t => WIDER.includes(t))) {
    const stamped = values.filter(v => v && ['DATE', 'DATETIME'].includes(typeOf(v)!));
    return new Map(stamped.map(v => [v, formCall('TIMESTAMP(_1)', [v])]));
  }
  return problem;
}

// The node to write in place of NULLIF(a, b), whose arguments are `args`, in
// the engine's dialect `read`; a message; or undefined to translate it as it
// is. BigQuery's NULLIF gives the common type of its values, as Spanner's
// does, PostgreSQL's, Databricks', SQL Server's and Snowflake's the type of a,
// and MySQL's a date or a time as text, which import leaves untranslated, as
// it does a date or a time in an ANSI_SQL text, which may run on MySQL.
// IF(a = b, NULL, a) gives the type of a, with TIMESTAMP(x) around a DATE or a
// DATETIME compared with a TIMESTAMP, which the sources read as midnight UTC.
// BigQuery's NULLIF takes no INTERVAL when the query runs, though a dry run
// accepts it, so NULLIF with an INTERVAL gets that form from every dialect. A
// value with no visible type, such as a column, may be any type. NULLIF(a,
// NULL) of a date, a time or an INTERVAL a is a, and NULLIF(NULL, b) stays
// untranslated.
function nullifForm(args: any[], read: string): any {
  const [a, b] = args;
  const interval = args.some(v => isInterval(v, read));
  if (NULLIF_BIGQUERY.has(read) && !interval) return undefined;
  if (bare(a)?.null !== undefined) return 'NULLIF of NULL';
  const dated = read === 'mysql' ? args.findIndex(v => mysqlKind(v, read) === 'date') : -1;
  if (dated >= 0) {
    const name = dateName(args[dated], read);
    if (dated === 0) return `NULLIF of ${article(name)} ${name} first, which MySQL gives as text`;
    const first = mysqlKind(a, read);
    return `NULLIF on ${article(name)} ${name} and ${first === 'number' ? 'a number, which MySQL compares by the digits of the date' :
        first === 'text' ? 'a string, which MySQL gives as text' : 'a value that may be another type'}`;
  }
  const forms = valueForms([a, b], read, 'compared');
  if (typeof forms === 'string') return `NULLIF on ${forms}`;
  // PostgreSQL resolves NULLIF(<string literal>, <temporal>) as the temporal
  // type, whereas IF(a = b, NULL, a) in BigQuery returns STRING.
  if (read === 'postgresql' && bare(a)?.literal?.literal_type === 'string') {
    const t = givenValues(b).map(v => timeType(v, read)).find(Boolean);
    if (t) return `NULLIF on a ${t} and a string`;
  }
  const types = [...new Set(args.flatMap(givenValues).map(v => timeType(v, read)))];
  const time = types.find(t => t);
  if (time && !NULLIF_FIRST.has(read)) {
    const other = types.find(t => t && t !== time) ??
        (types.includes(undefined) && bare(b)?.null === undefined ? 'value that may be another type' : undefined);
    return other ? `NULLIF on a ${time} and a ${other}` : `NULLIF of a ${time}`;
  }
  if (bare(b)?.null !== undefined && (timeType(a, read) || interval)) return formCall('(_1)', [a]);
  if (types.length === 1 && !interval) return undefined;
  return formCall('IF(_1, NULL, _2)', [equal(a, b), a]);
}

// The FORM_CALL for `name`(end, start), a function of `dayDiffs` whose
// arguments are `args`, in the engine's dialect `read`, or a message.
// Databricks reads each value as a DATE and counts the days from start to
// end, as BigQuery's DATE_DIFF(end, start, DAY) counts them. A DATE and NULL
// stay as they are. BigQuery reads a column, the current timestamp, date
// arithmetic import translates, and a string of a date with or without a time
// of day, as Databricks does, with CAST(CAST(x AS DATETIME) AS DATE) (see
// READS).
function dayDiffForm(name: string, args: any[], read: string): any {
  const table = DATE_TABLES[read];
  const sql: string[] = [];
  for (const [i, arg] of args.entries()) {
    const b = bare(arg);
    const found = operandRow(b, read, table);
    if (typeof found === 'string') return found;
    const dated = dateText(b);
    if (!found && !dated && b?.null === undefined) return `${name} of ${valueName(b)}`;
    const date = b?.null !== undefined || found?.row === table.date;
    sql.push(date ? `_${i + 1}` : READS.DATE.replace('_1', `_${i + 1}`));
  }
  return formCall(`DATE_DIFF(${sql[0]}, ${sql[1]}, DAY)`, args);
}

// The arguments of `fn`, a source function call in the engine's dialect
// `read`, that import still has to check, the name of a construct in it
// import does not translate, or undefined when import does not translate it.
function functionArgs(fn: any, read: string): unknown[]|string|undefined {
  const name = String(fn.name).toUpperCase();
  const args: any[] = fn.args ?? [];
  const nullif = name === 'NULLIF' && args.length === 2 ? nullifForm(args, read) : undefined;
  if (typeof nullif === 'string') return nullif;
  if (read === 'spanner') return spannerArgs(name, args);
  // The current date and timestamp, DATEADD(day, 1, d), MySQL's DATE_ADD(d,
  // INTERVAL 1 DAY) and Databricks' date_add(d, 1), by the dialect's table in
  // DATE_TABLES.
  const table = DATE_TABLES[read];
  if ([...table.today, ...table.now.functions].includes(name)) return args.length ? undefined : [];
  if (table.functions[name]) {
    const sum = dateSum({function: fn}, read);
    return typeof sum === 'object' ? [sum.operand, sum.amount] : sum;
  }
  if (table.dayDiffs?.includes(name) && args.length === 2) {
    const form = dayDiffForm(name, args, read);
    return typeof form === 'string' ? form : args;
  }
  const [dialects, fewest, most] = FUNCTIONS[name] ?? [[], 0, 0];
  if (!dialects.includes(read) || args.length < fewest || args.length > most) {
    return undefined;
  }
  if (name === 'CONCAT') return joinProblem(name, args, read) ?? args;
  const part = (arg: any) => String(partName(arg) ?? '?');
  if (name === 'DATE_PART' && intervalPart(part(args[0]), args[1], read)) return [args[1]];
  if (['DATE_TRUNC', 'DATE_PART', 'DATEDIFF', 'DATE_DIFF', 'TIMESTAMPDIFF'].includes(name)) {
    const unit = table.diffs?.includes(name) ? diffSql(args[0]) :
        name === 'DATE_TRUNC' ? truncUnit(args[0], read) : PARTS[part(args[0]).toLowerCase()];
    if (!unit) return `${name} with part '${partSpelling(args[0], read)}'`;
    const values = args.slice(1).map(a => dateValue(name, a));
    return values.find(v => typeof v === 'string') ?? args.slice(1);
  }
  return args;
}

// `[node]`, the date or timestamp the date function `name` reads, to check
// next, or a message. It may be a column, a DATE literal, a cast or the
// current date or time; BigQuery reads a string, a number or a sum another way,
// or rejects it.
function dateValue(name: string, node: any): unknown[]|string {
  const b = bare(node);
  const allowed = b?.column || b?.cast || b?.try_cast || b?.literal?.literal_type === 'date' ||
      CURRENT.has(String(b?.function?.name).toUpperCase());
  return allowed ? [node] : `${name} of ${valueName(b)}`;
}

// What `node`, a source value, is, for a message.
function valueName(node: any): string {
  if (numberText(node) !== undefined) return 'a number';
  const kind = kindOf(node) ?? '';
  const value = node?.[kind];
  const type = kind === 'literal' && value.literal_type.replaceAll('_', ' ');
  if (type) return type === 'string' ? 'a string' : `${article(type)} ${type} literal`;
  if (kind === 'cast' || kind === 'try_cast') return `a cast to ${typeName(castType(value.to), '')}`;
  // The engine keeps the name a function is written with, such as IFNULL or
  // IFF, as `original_name`, and MIN's or MAX's as `name`.
  const written = [value?.original_name, value?.name].find(n => typeof n === 'string');
  if (written) return written.toUpperCase();
  return ({column: 'a column', add: 'a sum', sub: 'a difference', interval: 'an INTERVAL',
           coalesce: 'COALESCE', case: 'CASE', if_func: 'IF', nvl: 'NVL'} as Record<string, string>)[kind] ??
      'an expression';
}

// Whether import keeps `value`, an engine interval in a SPANNER text outside
// DATE_ADD, the other functions of SPANNER_ADDS and a comparison: an amount
// of weeks, days, hours or minutes. A week is 7 days, as in BigQuery, since
// Spanner's INTERVAL has no part for weeks. Spanner adds a month or a year to
// no TIMESTAMP and an INTERVAL to no DATE, where BigQuery adds one to a DATE,
// and such an INTERVAL can reach `+` or `-` through COALESCE, a product or any
// other expression.
function spannerInterval(value: any): boolean {
  return spannerAmount(value) &&
      ['WEEK', 'DAY', 'HOUR', 'MINUTE'].includes(String(value.unit.unit).toUpperCase());
}

// The functions that add their INTERVAL as Spanner does, for any unit they take.
const SPANNER_ADDS = new Set(['DATE_ADD', 'DATE_SUB', 'TIMESTAMP_ADD', 'TIMESTAMP_SUB']);

// Whether `value`, an engine interval in a SPANNER text, names one unit and a
// whole number or an expression, which Spanner and BigQuery both need to be an
// INT64.
function spannerAmount(value: any): boolean {
  const b = bare(value?.this);
  const expression = !!b && !b.literal && b.boolean === undefined;
  return value?.unit?.type === 'simple' && (expression || /^\s*[+-]?\d+\s*$/.test(intervalAmount(value) ?? ''));
}

// `value`, an engine interval, as the source writes it after INTERVAL, for a
// message. Its unit is a name, such as DAY, a node, such as DAY(9), or a span
// of two of either, such as HOUR TO MINUTE, which is a compound unit, such as
// HOUR_MINUTE, where `table` has one.
function intervalText(value: any, table?: DateTable): string {
  const text = intervalAmount(value) ?? '?';
  const spec = value?.unit;
  const span = [unitName(spec?.this), unitName(spec?.expression)];
  const unit = !spec ? undefined : spec.type === 'simple' ? unitName(spec.unit) :
      spec.type === 'expr' ? unitName(spec) :
      table?.compounds?.[span.join('_')] ? span.join('_') : span.join(' TO ');
  return unit ? `${text} ${unit}` : `'${text}'`;
}

// `unit`, an interval unit as the engine reads it, for a message. The engine
// gives a name such as `Day`, a `var` node such as DAY, a node such as DAY(9)
// whose kind is the unit, or a function such as WEEK(2).
function unitName(unit: any): string {
  if (typeof unit === 'string') return unit.toUpperCase();
  if (unit?.var) return String(unit.var.this).toUpperCase();
  const kind = Object.keys(unit ?? {}).find(k => k !== 'type') ?? '?';
  const value = unit?.[kind];
  const name = kind === 'function' ? String(value.name) : kind;
  const sizes = (value?.args ?? [value?.this]).map(numberText).filter((s: any) => s !== undefined);
  return `${name.toUpperCase()}${sizes.length ? `(${sizes.join(', ')})` : ''}`;
}

// The text of `literal`, an engine literal. The engine gives a triple-quoted
// string as its text and its quote.
function literalText(literal: any): string|undefined {
  return Array.isArray(literal?.value) ? literal.value[0] : literal?.value;
}

// `node` without the parentheses around it, or the comment after it.
function bare(node: any): any {
  while (node?.paren || node?.annotated) node = (node.paren ?? node.annotated).this;
  return node;
}

// The text of `node`, a source value, when it is a number literal, with its
// sign.
function numberText(node: any): string|undefined {
  const b = bare(node);
  const literal = b?.neg ? bare(b.neg.this)?.literal : b?.literal;
  return literal?.literal_type === 'number' ? `${b?.neg ? '-' : ''}${literal.value}` : undefined;
}

// Whether `node`, a source value, is visibly a number: a number literal, or a
// SUM, COUNT or AVG.
function isNumber(node: any): boolean {
  const b = bare(node);
  return numberText(b) !== undefined || !!(b?.sum ?? b?.count ?? b?.avg);
}

// Whether `node`, a source value, is a DATE: the current date, a DATE
// literal, or a CAST or TRY_CAST to DATE.
function isDate(node: any): boolean {
  const b = bare(node);
  return castType((b?.cast ?? b?.try_cast)?.to) === 'date' ||
      b?.literal?.literal_type === 'date' || TODAY.has(String(b?.function?.name).toUpperCase());
}

// The name of `to`, an engine data type, in CAST_TYPES.
function castType(to: any): string {
  return to?.real_spelling ? 'real' : to?.data_type === 'custom' ? to.name :
      to?.data_type === 'timestamp' && to.timezone ? 'timestamptz' : to?.data_type;
}

// The size the author gave `to`, a cast's target type: a length, or a
// precision and perhaps a scale. The engine holds each number in 32 bits, so
// a written size of 2^32 or more comes back wrapped (see writtenCast). A
// `custom` type's size is part of its name, so nothing comes back here.
function castSizes(to: any): unknown[] {
  return [to?.length ?? to?.precision, to?.scale].filter(n => n != null);
}

// `to`, a cast's target type, as a refusal prints it, such as VARCHAR or
// NUMBER(40, 2), in the engine's dialect `read`.
function sizedTypeName(to: any, read: string): string {
  const size = castSizes(to);
  return `${typeName(castType(to), read)}${
      size.length ? `(${size.join(', ')})` : ''}`;
}

// `type`, a name in CAST_TYPES, as the engine's dialect `read` writes it, for
// a message.
function typeName(type: string, read: string): string {
  if (read === 'postgresql' && type === 'double') return 'DOUBLE PRECISION';
  if (read === 'snowflake' && type === 'timestamptz') return 'TIMESTAMP_TZ';
  // The engine's names for Snowflake's TIMESTAMP_LTZ and TIMESTAMP_NTZ.
  return /^TIMESTAMP[LN]TZ/.test(type) ? type.replace('TIMESTAMP', 'TIMESTAMP_') :
                                         String(type).replace('_', '').toUpperCase();
}

// The name of the construct `node` is, for a message: the name of a function
// as written, such as MEDIAN, or an operator, such as `/`, as the engine writes
// it in `read`, or else the engine's kind of node.
function constructName(engine: PolyglotEngine, node: any, read: string): string {
  const [kind, value] = Object.entries(node)[0] as [string, any];
  // A `raw` node is SQL the engine kept as one unparsed string, such as a
  // prefix NOT before LIKE in most dialects, so there is no operand to swap
  // for a placeholder column before generating it again. Name it as written.
  if (kind === 'raw') return value.sql;
  // A `not` node here wraps an operator import does not translate, such as
  // ILIKE in `s NOT ILIKE p` (see nextNodes).
  if (kind === 'not') return `NOT ${constructName(engine, value.this, read)}`;
  const written = [value?.original_name, value?.name].find(n => typeof n === 'string');
  if (written) return written.toUpperCase();
  if (kind === 'window_function') return 'OVER';
  // The node with a column `x` for each node in it. A node such as PI() has
  // none.
  const x = {column: {name: {name: 'x', quoted: false}, table: null}};
  const bareNode = value && Object.fromEntries(Object.entries(value).map(([k, v]) =>
      [k, Array.isArray(v) ? v.map(e => isNode(e) ? x : e) : isNode(v) ? x : v]));
  const sql = engine.generate([{[kind]: bareNode}], read === 'spanner' ? 'bigquery' : read).sql?.[0] ?? '';
  const called = /^([A-Za-z_]\w*)\s*\(/.exec(sql)?.[1];
  const operator = sql.replace(/\bx\b/g, '').trim();
  const plain = /^[^()[\].,]+$/.test(operator) ? operator : kind.replaceAll('_', ' ');
  return (called ?? plain).toUpperCase();
}

// The dialects that have YEAR(d), MONTH(d) and similar functions. The engine
// writes them to BigQuery with `d` left in the source dialect.
const EXTRACT_FIRST = new Set(['mysql', 'snowflake', 'databricks', 'tsql']);

// The name of the call that stands for a date arithmetic in the text the
// engine translates. The engine keeps a call it does not know and translates
// its arguments, and dateSql writes the arithmetic in its place. A source
// text that calls it is refused, since it is no function on the lists.
const DATE_CALL = 'KCMD_DATE_ARITHMETIC';

// `sql`, in the engine's dialect `read`, ready for the engine to translate to
// BigQuery, or an error. Each date arithmetic in DATE_TABLES with a unit is a
// DATE_CALL (see dateCall), and each construct exactForm gives a form for has
// its FORM_CALL. A whole number added to a column has no unit and is
// kept, since the engine writes it as written. In a dialect of EXTRACT_FIRST,
// YEAR(d) and the other functions of PARTS are written as EXTRACT, whose
// argument the engine translates.
function forBigQuery(engine: PolyglotEngine, sql: string, dialect: string, read: string):
    {sql: string}|{error: string} {
  let changed = false;
  const rewrite = (node: any, whole = false): any => {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(n => rewrite(n));
    const sum = isNode(node) ? dateSum(node, read) : undefined;
    // A function that adds an INTERVAL value becomes `+` or `-`, in parentheses
    // unless it is the `whole` text.
    if (typeof sum === 'object' && !sum.unit && sum.call) {
      changed = true;
      const kind = sum.subtract ? 'sub' : 'add';
      const template = sqlExpressionTree(sum.subtract ? 'x - y' : 'x + y', dialect)[kind];
      const written = {[kind]: {...template, left: sum.operand, right: {paren: {this: sum.interval}}}};
      return rewrite(whole ? written : {paren: {this: written}});
    }
    if (typeof sum === 'object' && sum.unit) {
      changed = true;
      // An operand of DATE_ADD, or of a function that reads it, needs no
      // parentheses.
      let operand = sum.operand;
      while ((sum.addition.form === 'DATE_ADD' || readsOf(sum).length) && operand?.paren) {
        operand = operand.paren.this;
      }
      return dateCall(sum, rewrite(operand), rewrite(sum.amount), whole, dialect);
    }
    // An INTERVAL that import keeps as the source writes it, in an INTERVAL
    // value, is BigQuery's INTERVAL of each of its units.
    const table = DATE_TABLES[read];
    const added = table && isNode(node) && intervalOf(node, read);
    const parsed = added && readInterval(added, table, read);
    if (parsed && typeof parsed === 'object') {
      changed = true;
      // Months first, then days, then time, as the sources add them.
      const sorted = [...parsed].sort((a, b) => UNITS.indexOf(b.unit) - UNITS.indexOf(a.unit));
      const sql = sorted.map((p, i) => `INTERVAL _${i + 1} ${p.unit}`).join(' + ');
      return formCall(sorted.length > 1 ? `(${sql})` : sql, sorted.map(p => p.amount));
    }
    // A `+` that BigQuery adds to TIMESTAMP(x) or in UTC reads its operand so,
    // and one in UTC reads its result back.
    let inner = typeof sum === 'object' ? sum.operand : undefined;
    while (inner?.paren) inner = inner.paren.this;
    const reads = typeof sum === 'object' ? readsOf(sum) : [];
    const stamped = typeof sum === 'object' && reads.length ?
        swapped(node, new Map([[sum.operand, formCall(readSql(reads), [inner])]])) : undefined;
    const exact = stamped ?? (isNode(node) ? exactForm(node, read) : undefined);
    if (exact && typeof exact === 'object') changed = true;
    const source = exact && typeof exact === 'object' ? exact : node;
    const out: any = Object.fromEntries(Object.entries(source).map(([k, v]) => [k, rewrite(v)]));
    if (reads.includes('UTC')) return formCall(UTC_BACK, [out]);
    const part = EXTRACT_FIRST.has(read) && Object.keys(PARTS).find(k => out[k]?.this);
    if (!part) return out;
    changed = true;
    return {extract: {this: out[part].this, field: extractField(part)}};
  };
  // The engine reads a column named NOW, CURDATE or GETDATE as the function,
  // quoted or not, so it gets a form that writes the quoted column.
  const tree = mapTree(rewrite(sourceTree(sql, dialect, read), true), node => {
    const name = node.column?.table ? undefined : node.column?.name?.name;
    if (!CALLED_ONLY.has(String(name).toUpperCase())) return undefined;
    changed = true;
    return formCall(`\`${name}\``, []);
  });
  if (!changed) return {sql};
  const written = engine.generate([commentsOnce(tree)], read);
  return written.success && written.sql?.length === 1 ? {sql: written.sql[0]} :
      {error: written.error ?? 'the text could not be written for the engine'};
}

// The DATE_CALL for `sum`, with `operand` and `amount`, its operand and amount
// ready for the engine, in `dialect`: the operand, the amount, the unit and
// BigQuery's form, then the names in READS of how BigQuery reads the operand
// first (see readsOf). A sum written with `+` or `-` for a function call goes
// in parentheses, unless it is the `whole` text or BigQuery reads it back.
function dateCall(sum: DateSum, operand: unknown, amount: unknown, whole: boolean, dialect: string): unknown {
  const op = sum.first ? 'INTERVAL +' : sum.subtract ? '-' : '+';
  const reads = readsOf(sum);
  const form = sum.addition.form === 'DATE_ADD' ? (sum.subtract ? 'DATE_SUB' : 'DATE_ADD') :
      sum.call && !whole && !reads.includes('UTC') ? `(${op})` : op;
  const call = sqlExpressionTree(`${DATE_CALL}(x, 1, 'x', 'x')`, dialect).function;
  const text = (value: string) => ({literal: {literal_type: 'string', value}});
  // Weeks as days (see Addition): 7 times a whole number, or times any other
  // amount.
  const number = numberText(amount);
  const days = !sum.addition.inDays ? amount : /^-?\d+$/.test(number ?? '') ?
      wholeNumber(String(7n * BigInt(number!))) : formCall('7 * (_1)', [amount]);
  const unit = sum.addition.inDays ? 'DAY' : sum.unit!;
  return {function: {...call, args: [operand, days, text(unit), text(form), ...reads.map(text)]}};
}

// How BigQuery reads the operand of `sum` first, as names in READS, in order:
// the type the source reads it as first, TIMESTAMP when BigQuery adds to
// TIMESTAMP(x), and UTC when it adds in UTC (see Addition).
function readsOf(sum: DateSum): string[] {
  const first = sum.reads ? [sum.reads] : sum.addition.timestamp ? ['TIMESTAMP'] : [];
  return sum.addition.utc ? [...first, 'UTC'] : first;
}

// BigQuery's SQL that reads _1 as `reads`, names in READS, say in order.
function readSql(reads: string[]): string {
  return reads.reduce((sql, r) => READS[r].replace('_1', sql), '_1');
}

// The engine's EXTRACT field for `part`, a key of PARTS, such as `Year`.
function extractField(part: string): string {
  return part[0].toUpperCase() + part.slice(1);
}

// `node`, an engine tree, with each comment once. The engine gives a comment
// to each node that ends where it stands, which is the last node of each of
// them, and to the operator after it as `left_comments`, and writes every
// copy, so a placeholder call before a comment gets more copies with each
// pass through the engine.
function commentsOnce(node: any, held: string[] = []): any {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((n, i) => commentsOnce(n, i === node.length - 1 ? held : []));
  const list = (k: string): string[] => Array.isArray(node[k]) ? node[k] : [];
  const nodes = Object.keys(node).filter(k => !k.endsWith('comments') && node[k] && typeof node[k] === 'object');
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k,
    k === 'trailing_comments' ? [...new Set(list(k))].filter(c => !held.includes(c)) :
    k === 'left_comments' ? [...new Set(list(k))] : k.endsWith('comments') ? v :
    commentsOnce(v, [...(k === nodes.at(-1) ? [...held, ...list('trailing_comments')] : []),
                     ...(k === 'left' ? list('left_comments') : [])])]));
}

// `node` with each node in it, children first, replaced by what `visit` gives
// for it, or kept when `visit` gives undefined.
function mapTree(node: any, visit: (node: any) => unknown): any {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(n => mapTree(n, visit));
  const out: any = {};
  for (const [k, v] of Object.entries(node)) out[k] = mapTree(v, visit);
  return visit(out) ?? out;
}

// --- BigQuery repairs ---------------------------------------------------------
//
// The engine (@polyglot-sql/sdk 0.9.1, and still 0.13.4) reads DATE_TRUNC and
// DATE_PART as functions it does not know and writes them to BigQuery as they
// were. It also keeps the name of Snowflake's TIMESTAMP_NTZ, and a comparison,
// IS NULL, LIKE, IN or BETWEEN of another without parentheses. BigQuery
// rejects each of these, and the engine reports success.
// It keeps TRIM(s), a decimal number such as 0.29, Snowflake's current date and
// timestamp, MySQL's and SQL Server's current timestamp, and Snowflake's
// division and average, which give another value or type in BigQuery. So the
// adapter reads the engine's BigQuery output back and rewrites them. It also
// writes each date arithmetic in place of its DATE_CALL (see dateSql), and each
// form in place of its FORM_CALL (see formSql).

// The types BigQuery has for Snowflake's TIMESTAMP_NTZ, a wall-clock time.
const SNOWFLAKE_TYPES: Record<string, unknown> = {
  TIMESTAMPNTZ: {data_type: 'custom', name: 'DATETIME'},
};

// `sql`, the engine's BigQuery output from the engine's dialect `read`, with
// structural repairs, GoogleSQL type validation, and output encoding applied.
// Fails closed if the output cannot be parsed as a single BigQuery expression.
function repairForBigQuery(engine: PolyglotEngine, sql: string, read: string):
    {sql: string}|{error: string} {
  const tree = sqlExpressionTree(sql, 'BIGQUERY');
  if (!tree) return {error: 'kcmd does not translate a text it cannot read as one BigQuery expression'};
  let changed = false;
  // Pass 1: structural repairs that normalize vendor forms into BigQuery AST
  // nodes before type checking.
  const structural = mapTree(tree, visited => {
    const named = withQuotedNames(visited);
    const node: any = named ?? visited;
    const repaired = structuralRepairNode(node, read) ?? named;
    if (repaired !== undefined) changed = true;
    return repaired;
  });
  // Pass 2: validate GoogleSQL type safety before type-erasing encodings
  // (`asNumeric`, `withPlainDates`, decimal-to-`NUMERIC` `{var}`).
  const problem = validateGoogleSqlTypes(structural, googleSqlCaps(read));
  if (problem) return {error: `kcmd does not translate ${problem}`};
  // Pass 3: output encoding repairs (`asNumeric`, `withPlainDates`, decimal
  // literals, and `timestamp.timezone = true`).
  const encoded = mapTree(structural, node => {
    // The engine reads BigQuery's TIMESTAMP as a timestamp without time zone,
    // which it writes as DATETIME.
    if (node.data_type === 'timestamp') node.timezone = true;
    const dated = withPlainDates(node);
    const enc = encodeRepairNode(dated ?? node, read) ?? dated;
    if (enc !== undefined) changed = true;
    return enc;
  });
  if (!changed) return {sql};
  const written = engine.generate([commentsOnce(encoded)], 'bigquery');
  if (!written.success || written.sql?.length !== 1) {
    return {error: written.error ?? 'the repaired SQL could not be written'};
  }
  return {sql: written.sql[0]};
}

// Whether BigQuery reads `name` as a name without quotes: a letter or
// underscore followed by letters, digits and underscores, and no reserved
// word.
function plainBigQueryName(name: string): boolean {
  return isSimpleIdentifier(name) && !isReservedKeyword(name);
}

// `node`, an engine node of BigQuery SQL, with the name of its column, its
// table or its struct field quoted where BigQuery cannot read the name without
// quotes, or undefined when no name needs them. The engine writes a name as
// the source writes it, such as größe, which BigQuery refuses. It reads a
// variable or a query parameter, such as @threshold, as a column, and that
// name stays as written.
function withQuotedNames(node: any): unknown {
  const plain = (id: any) => !id || id.quoted || /^@/.test(id.name) || plainBigQueryName(id.name);
  const quoted = (id: any) => plain(id) ? id : {...id, quoted: true};
  const column = node.column;
  if (column && !(plain(column.name) && plain(column.table))) {
    return {...node, column: {...column, name: quoted(column.name), table: quoted(column.table)}};
  }
  if (node.dot && !plain(node.dot.field)) return {...node, dot: {...node.dot, field: quoted(node.dot.field)}};
  return undefined;
}

// Pass 1 structural repair of `node`, a BigQuery AST node from dialect `read`.
function structuralRepairNode(node: any, read: string): unknown {
  const fn = node.function;
  const args: any[] = fn?.args ?? [];
  const name = String(fn?.name).toUpperCase();
  if (fn && !args.length && CURRENT_TIME[read]?.[name]) {
    return sqlExpressionTree(CURRENT_TIME[read][name], 'BIGQUERY');
  }
  if (name === DATE_CALL) return dateSql(args);
  if (name === FORM_CALL) return formSql(args);
  // BigQuery needs parentheses around an operand of a comparison that
  // compares too.
  const compares = kindOf(node);
  if (COMPARING.has(compares!)) {
    const value = node[compares!];
    const wrapped = operandNames(compares!).filter(n => comparingKind(value[n]));
    if (wrapped.length) {
      const parens = wrapped.map(n => [n, {paren: {this: value[n]}}]);
      return {[compares!]: {...value, ...Object.fromEntries(parens)}};
    }
  }
  // BigQuery's own DATE_TRUNC(d, MONTH) names its part last, unquoted.
  // The engine may already have written that form, with a column first.
  const written = bare(args[0])?.literal;
  const truncPart = name === 'DATE_TRUNC' && args.length === 2 &&
      written?.literal_type === 'string' && TRUNC_PARTS[written.value.toLowerCase()];
  if (truncPart) {
    // The engine reads a lone name in the part position as a `var` node
    // without its quotes, so put it back as a column, quoted if it must be.
    const col = args[1].var?.this;
    const date = col === undefined ? args[1] : {
      column: {name: {name: col, quoted: !plainBigQueryName(col)}, table: null},
    };
    return {function: {...fn, args: [date, {var: {this: truncPart}}]}};
  }
  // DATE_PART, and the EXTRACT the engine writes for Snowflake and T-SQL as a
  // DATE_PART.
  const part = name === 'DATE_PART' && args.length === 2 &&
      partName(args[0])?.toLowerCase();
  if (part && PARTS[part]) {
    return {extract: {this: args[1], field: extractField(part)}};
  }
  if (node.data_type === 'custom' && SNOWFLAKE_TYPES[node.name]) {
    return SNOWFLAKE_TYPES[node.name];
  }
  // BigQuery's TRIM(s) removes every kind of whitespace, and the sources' TRIM
  // only spaces.
  if (node.trim && node.trim.characters === null) {
    const characters = {literal: {literal_type: 'string', value: ' '}};
    return {trim: {...node.trim, characters, sql_standard_syntax: false}};
  }
  return undefined;
}

// Pass 3 output encoding repair of `node` after GoogleSQL type validation.
function encodeRepairNode(node: any, read: string): unknown {
  // Snowflake divides and averages a NUMBER, and PostgreSQL averages an
  // integer or a NUMERIC, as an exact decimal, and BigQuery as a FLOAT64 unless
  // a value is a NUMERIC. A Snowflake FLOAT or PostgreSQL double precision
  // column then gets BigQuery's exact value where the source's is a double.
  if ((read === 'snowflake' && node.div) ||
      (['snowflake', 'postgresql'].includes(read) && node.avg)) {
    return node.div ? {div: {...node.div, left: asNumeric(node.div.left)}} :
                      {avg: {...node.avg, this: asNumeric(node.avg.this)}};
  }
  // A decimal number is exact in the sources, and a FLOAT64 in BigQuery, so it
  // becomes a NUMERIC, or a BIGNUMERIC when a NUMERIC cannot hold it. The engine
  // writes a `var` node's text as it is.
  const decimal = node.literal?.literal_type === 'number' &&
      /^(\d*)\.(\d*)$/.exec(node.literal.value);
  if (decimal) {
    const big = decimal[1].replace(/^0+/, '').length > 29 || decimal[2].length > 9;
    return {var: {this: `${big ? 'BIGNUMERIC' : 'NUMERIC'} '${node.literal.value}'`}};
  }
  return undefined;
}

// --- GoogleSQL AST type validation -------------------------------------------
//
// Validates BigQuery/GoogleSQL type safety on the in-memory AST after
// structural repairs and before output encoding (`asNumeric`, `withPlainDates`,
// decimal literals). Enforces GoogleSQL literal NULL bans, BOOL conditions,
// operator and merger compatibility, CAST compatibility, and BigQuery function
// operand types in a single bottom-up pass.

interface GoogleSqlCaps {
  civilTime: boolean;  // false for Cloud Spanner (disables FEATURE_CIVIL_TIME and extended datetime signatures)
  dateDays: boolean;   // DATE +/- INT64 (disabled for Spanner, SQL Server, ANSI_SQL)
  coerceResultStrings: boolean;  // string-literal temporal widening in COALESCE/IF/CASE results
  numericAvg: boolean;  // Pass 3 `encodeRepairNode` wraps AVG(...) in CAST(... AS NUMERIC)
  numericDiv: boolean;  // Pass 3 `encodeRepairNode` wraps `/` dividend in CAST(... AS NUMERIC)
}

function googleSqlCaps(read: string): GoogleSqlCaps {
  return {
    civilTime: read !== 'spanner',
    dateDays: ['postgresql', 'snowflake', 'databricks', 'mysql'].includes(read),
    coerceResultStrings: !['databricks', 'mysql', 'generic'].includes(read),
    numericAvg: read === 'postgresql' || read === 'snowflake',
    numericDiv: read === 'snowflake',
  };
}

const BT = {
  INT: 1 << 0, NON_INT: 1 << 1, BOOL: 1 << 2, STR: 1 << 3,
  LIT_STR: 1 << 4, LIT_DATE: 1 << 5, LIT_DT: 1 << 6, LIT_TS: 1 << 7, LIT_TIME: 1 << 8,
  DATE: 1 << 9, DATETIME: 1 << 10, TIMESTAMP: 1 << 11, TIME: 1 << 12, IV: 1 << 13,
} as const;
const BT_NUM = BT.INT | BT.NON_INT;
const BT_LIT = BT.LIT_STR | BT.LIT_DATE | BT.LIT_DT | BT.LIT_TS | BT.LIT_TIME;
const BT_LIT_DT = BT.LIT_DATE | BT.LIT_DT;
const BT_LIT_TS = BT_LIT_DT | BT.LIT_TS;
const BT_STR = BT.STR | BT_LIT;
const BT_TIME = BT.DATE | BT.DATETIME | BT.TIMESTAMP;

// Allowed source type masks for BigQuery CAST/SAFE_CAST (storage/googlesql/public/cast.cc).
const BQ_CAST_FROM: Record<number, number> = {
  [BT.BOOL]: BT.BOOL | BT.INT | BT_STR,
  [BT.INT]: BT.BOOL | BT_NUM | BT_STR,
  [BT.NON_INT]: BT_NUM | BT_STR,
  [BT.STR]: BT.BOOL | BT_NUM | BT_STR | BT_TIME | BT.TIME | BT.IV,
  [BT.DATE]: BT_TIME | BT_STR,
  [BT.DATETIME]: BT_TIME | BT_STR,
  [BT.TIMESTAMP]: BT_TIME | BT_STR,
};

const BQ_NILADIC_TIME: Record<string, number> = {
  CURRENT_DATE: BT.DATE, CURRENT_DATETIME: BT.DATETIME,
  CURRENT_TIME: BT.TIME, CURRENT_TIMESTAMP: BT.TIMESTAMP,
};

const BQ_LABEL_ORDER = ['DATE', 'DATETIME', 'TIMESTAMP', 'TIME', 'INTERVAL', 'date', 'number', 'string', 'BOOL'];

const bqAnyMask = (c: GoogleSqlCaps) =>
    BT_NUM | BT.BOOL | BT.STR | BT.DATE | BT.TIMESTAMP | BT.IV | (c.civilTime ? BT.DATETIME | BT.TIME : 0);

const bqWidenLit = (m: number) => (m & ~BT_LIT) | ((m & BT_LIT) ? BT.STR : 0);

const bqNumResult = (lm: number, rm: number) =>
    !(lm & BT.INT) || !(rm & BT.INT) ? BT.NON_INT : ((lm | rm) & BT.NON_INT) ? BT_NUM : BT.INT;

const BQ_SUB_DAY = new Set(['HOUR', 'MINUTE', 'SECOND', 'MILLISECOND', 'MICROSECOND']);
const BQ_ADD_CALENDAR = new Set(['YEAR', 'QUARTER', 'MONTH', 'WEEK']);
// BigQuery compile-time IntervalValue::ParseFromString bounds per unit
// (storage/googlesql/public/interval_value.h).
const BQ_INTERVAL_MAX = new Map<string, bigint>([
  ['YEAR', 10000n], ['QUARTER', 40000n], ['MONTH', 120000n], ['WEEK', 522857n], ['DAY', 3660000n],
  ['HOUR', 87840000n], ['MINUTE', 5270400000n], ['SECOND', 316224000000n],
  ['MILLISECOND', 316224000000000n], ['MICROSECOND', 316224000000000000n],
]);
const BQ_CALENDAR = new Set(['YEAR', 'ISOYEAR', 'QUARTER', 'MONTH', 'WEEK', 'ISOWEEK']);
const BQ_WEEK_DAY = /^WEEK\((SUNDAY|MONDAY|TUESDAY|WEDNESDAY|THURSDAY|FRIDAY|SATURDAY)\)$/;
const isCalendarPart = (p: string) => BQ_CALENDAR.has(p) || BQ_WEEK_DAY.test(p);
const isDiffTruncPart = (p: string) => p === 'DAY' || isCalendarPart(p) || BQ_SUB_DAY.has(p);

function isValidYmd(y: number, m: number, d: number): boolean {
  if (y < 1 || y > 9999 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(0);
  dt.setUTCFullYear(y, m - 1, d);
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const isValidHms = (h: number, mi: number, sec: number) =>
    h >= 0 && h <= 23 && mi >= 0 && mi <= 59 && sec >= 0 && sec <= 60;

function isValidTzOffset(s: string): boolean {
  const m = /^[+-](\d{1,2})(?::?(\d{1,2}))?$/.exec(s);
  if (!m) return false;
  const h = Number(m[1]), mi = Number(m[2] ?? 0);
  return h <= 14 && mi <= 59 && h * 60 + mi <= 14 * 60;
}

// Classify a string literal by which GoogleSQL temporal types it can coerce to
// at BigQuery's microsecond scale (storage/googlesql/public/functions/date_time_util.cc).
// Named time zone suffixes are checked syntactically without a full tzdb lookup.
function bqStringLiteralMask(s: string): number {
  const tm = /^(\d{1,2}):(\d{1,2}):(\d{1,2})(?:\.\d{1,6})?$/.exec(s);
  if (tm) return isValidHms(+tm[1], +tm[2], +tm[3]) ? BT.LIT_TIME : BT.LIT_STR;
  const dm = /^(\d{4})-(\d{1,2})-(\d{1,2})(.*)$/.exec(s);
  if (!dm || !isValidYmd(+dm[1], +dm[2], +dm[3])) return BT.LIT_STR;
  const rest = dm[4];
  if (!rest) return BT.LIT_DATE;
  if (!/^[ Tt]/.test(rest) || rest.length < 3) return BT.LIT_STR;
  const after = rest.slice(1);
  if (after[0] === '+' || after[0] === '-') return isValidTzOffset(after) ? BT.LIT_TS : BT.LIT_STR;
  const hms = /^(\d{1,2}):(\d{1,2}):(\d{1,2})(?:\.\d{1,6})?(.*)$/.exec(after);
  if (!hms || !isValidHms(+hms[1], +hms[2], +hms[3])) return BT.LIT_STR;
  const tz = hms[4];
  if (!tz) return BT.LIT_DT;
  if (tz === 'Z' || tz === 'z' || tz === ' UTC') return BT.LIT_TS;
  if (tz.startsWith(' UTC')) return isValidTzOffset(tz.slice(4)) ? BT.LIT_TS : BT.LIT_STR;
  if (tz[0] === '+' || tz[0] === '-') return isValidTzOffset(tz) ? BT.LIT_TS : BT.LIT_STR;
  return /^ [A-Za-z][A-Za-z0-9_/+.-]*$/.test(tz) ? BT.LIT_TS : BT.LIT_STR;
}

const bqTemporalLitMask = (m: number) =>
    ((m & BT.DATE) ? BT.LIT_DATE : 0) | ((m & BT.DATETIME) ? BT_LIT_DT : 0) |
    ((m & BT.TIMESTAMP) ? BT_LIT_TS : 0) | ((m & BT.TIME) ? BT.LIT_TIME : 0);

const bqCoercedTemp = (m: number) =>
    m === BT.LIT_DATE ? (BT.DATE | BT.DATETIME | BT.TIMESTAMP) :
    m === BT.LIT_DT ? (BT.DATETIME | BT.TIMESTAMP) :
    m === BT.LIT_TS ? BT.TIMESTAMP : m === BT.LIT_TIME ? BT.TIME : m;

function noComment(n: any): any {
  while (n?.annotated) n = n.annotated.this;
  return n;
}

function extractZoneNode(node: any): any {
  for (let b = noComment(node); b; b = noComment((b.add ?? b.sub)?.right)) {
    if (b.at_time_zone) return b;
  }
  return undefined;
}

function plainDateCastLiteral(n: any): any {
  const cast = bare(n)?.cast;
  const text = castType(cast?.to) === 'date' ? cast.this?.literal : undefined;
  return text?.literal_type === 'string' && bqStringLiteralMask(text.value) === BT.LIT_DATE ? text : undefined;
}

function plainDateOrLiteral(n: any): boolean {
  const b = bare(n);
  return Boolean(plainDateCastLiteral(b) || b?.literal || b?.null !== undefined || b?.boolean !== undefined);
}

function bqCastTargetMask(to: any): number {
  const dt = String(to?.data_type ?? '').toLowerCase();
  if (dt === 'boolean') return BT.BOOL;
  if (dt === 'date') return BT.DATE;
  if (dt === 'timestamp') return BT.TIMESTAMP;
  if (dt === 'string') return BT.STR;
  if (dt === 'decimal') return BT.NON_INT;
  if (dt !== 'custom') return 0;
  const n = String(to?.name ?? '').toUpperCase();
  return n === 'INT64' ? BT.INT : (n === 'FLOAT64' || n === 'BIGNUMERIC') ? BT.NON_INT :
      n === 'DATETIME' ? BT.DATETIME : 0;
}

function bqArithMask(kind: string, lm: number, rm: number, caps: GoogleSqlCaps): number {
  let out = 0;
  if (kind === 'mul') {
    if ((lm & BT_NUM) && (rm & BT_NUM)) out |= bqNumResult(lm, rm);
    if (((lm & BT.IV) && (rm & BT.INT)) || ((rm & BT.IV) && (lm & BT.INT))) out |= BT.IV;
    return out;
  }
  if (kind === 'div') {
    if ((lm & BT_NUM) && (rm & BT_NUM)) out |= BT.NON_INT;
    if (!caps.numericDiv && (lm & BT.IV) && (rm & BT.INT)) out |= BT.IV;
    return out;
  }
  if ((lm & BT_NUM) && (rm & BT_NUM)) out |= bqNumResult(lm, rm);
  if ((lm & BT.IV) && (rm & BT.IV)) out |= BT.IV;
  if (caps.dateDays) {
    if ((lm & BT.DATE) && (rm & BT.INT)) out |= BT.DATE;
    if (kind === 'add' && (rm & BT.DATE) && (lm & BT.INT)) out |= BT.DATE;
  }
  const timeIv = (t: number) => ((caps.civilTime && (t & (BT.DATE | BT.DATETIME))) ? BT.DATETIME : 0) | (t & BT.TIMESTAMP);
  if ((lm & BT_TIME) && (rm & BT.IV)) out |= timeIv(lm);
  if (kind === 'add' && (rm & BT_TIME) && (lm & BT.IV)) out |= timeIv(rm);
  if (kind === 'sub') {
    const dDt = (m: number) => (m & (BT.DATE | (caps.civilTime ? BT.DATETIME : 0))) !== 0;
    if ((dDt(lm) && dDt(rm)) || ((lm & BT.TIMESTAMP) && (rm & BT.TIMESTAMP)) ||
        (caps.civilTime && (lm & BT.TIME) && (rm & BT.TIME))) {
      out |= BT.IV;
    }
  }
  return out;
}

function bqMergeMasks(masks: number[], use: 'compared'|'results', caps: GoogleSqlCaps): number {
  if (!masks.length) return BT.INT;
  let out = 0;
  if (masks.every(m => m & BT_NUM)) {
    out |= masks.some(m => !(m & BT.INT)) ? BT.NON_INT : masks.some(m => m & BT.NON_INT) ? BT_NUM : BT.INT;
  }
  if (masks.every(m => m & BT.BOOL)) out |= BT.BOOL;
  if (masks.every(m => m & BT_STR)) out |= BT.STR;
  if (masks.every(m => m & BT.IV)) out |= BT.IV;
  const allowLit = use === 'compared' || caps.coerceResultStrings;
  const canDate = (m: number) => (m & BT.DATE) !== 0 || (allowLit && m === BT.LIT_DATE);
  const canDt = (m: number) => (m & (BT.DATE | BT.DATETIME)) !== 0 || (allowLit && (m & BT_LIT_DT) !== 0);
  const canTs = (m: number) => (m & BT.TIMESTAMP) !== 0 || (allowLit && (m & BT_LIT_TS) !== 0);
  const canTime = (m: number) => (m & BT.TIME) !== 0 || (allowLit && m === BT.LIT_TIME);
  if (masks.some(m => m & BT.DATE) && masks.every(canDate)) out |= BT.DATE;
  if (caps.civilTime && masks.some(m => m & BT.DATETIME) && masks.every(canDt)) out |= BT.DATETIME;
  if (masks.some(m => m & BT.TIMESTAMP) && masks.every(canTs)) out |= BT.TIMESTAMP;
  if (caps.civilTime && masks.some(m => m & BT.TIME) && masks.every(canTime)) out |= BT.TIME;
  return out;
}

function bqMaskLabel(m: number): string {
  if ((m & ~BT_NUM) === 0) return 'number';
  if (m === BT.BOOL) return 'BOOL';
  if ((m & ~BT_STR) === 0) return 'string';
  if (m === BT.DATE) return 'DATE';
  if (m === BT.DATETIME) return 'DATETIME';
  if (m === BT.TIMESTAMP) return 'TIMESTAMP';
  if (m === BT.TIME) return 'TIME';
  if (m === BT.IV) return 'INTERVAL';
  if ((m & ~BT_TIME) === 0) return 'date';
  return 'value that may be another type';
}

function bqPairLabels(masks: number[]): string {
  const rank = (l: string) => { const i = BQ_LABEL_ORDER.indexOf(l); return i < 0 ? 99 : i; };
  const labels = [...new Set(masks.map(bqMaskLabel))]
      .sort((a, b) => rank(a) - rank(b));
  const [a, b] = labels.length >= 2 ? labels : [labels[0] ?? 'value', 'value that may be another type'];
  return `${article(a)} ${a} and ${article(b)} ${b}`;
}

function sameAst(a: any, b: any): boolean {
  const [ba, bb] = [bare(a), bare(b)];
  if (ba === bb) return true;
  if (!ba || !bb || typeof ba !== 'object' || typeof bb !== 'object') return false;
  return JSON.stringify(treeWithoutComments(ba)) === JSON.stringify(treeWithoutComments(bb));
}

function validateGoogleSqlTypes(root: any, caps: GoogleSqlCaps): string|undefined {
  const anyMask = bqAnyMask(caps);
  const temporalMask = BT.DATE | (caps.civilTime ? BT.DATETIME : 0) | BT.TIMESTAMP;
  const dateFnMask = caps.civilTime ? temporalMask : BT.DATE;
  const nodeMasks = new WeakMap<object, number>();
  const allowedZones = new WeakSet<object>();
  const aLabel = (m: number) => { const l = bqMaskLabel(m); return `${article(l)} ${l}`; };
  // Mirror Pass 3 `withPlainDates`: when a plain-date `CAST('YYYY-MM-DD' AS DATE)`
  // will be unwrapped to a date string against a non-literal in a comparison,
  // allow it to compare with TIMESTAMP too (while still refusing STRING).
  const comparedMasks = (nodes: any[], masks: number[]): number[] => {
    if (!caps.civilTime || !nodes.some(plainDateCastLiteral) || nodes.every(plainDateOrLiteral)) {
      return masks;
    }
    return masks.map((m, i) => plainDateCastLiteral(nodes[i]) ? (m | BT.TIMESTAMP) : m);
  };
  type Res = {mask: number}|{error: string};

  const check = (node: any): Res => {
    const b = bare(node);
    if (!b || typeof b !== 'object' || b.null !== undefined) return {mask: 0};
    const res = checkBare(b);
    if ('mask' in res) nodeMasks.set(b, res.mask);
    return res;
  };

  const checkAll = (nodes: any[]): {masks: number[]}|{error: string} => {
    const masks: number[] = [];
    for (const n of nodes) {
      const r = check(n);
      if ('error' in r) return r;
      masks.push(r.mask);
    }
    return {masks};
  };

  const checkLike = (v: any, op: string): Res => {
    const rs = checkAll([v.left, v.right, ...(v.escape ? [v.escape] : [])]);
    if ('error' in rs) return rs;
    if (rs.masks.includes(0)) return {error: `${op} on NULL`};
    const bad = rs.masks.find(m => !(m & BT_STR));
    return bad !== undefined ? {error: `${op} on ${aLabel(bad)}`} : {mask: BT.BOOL};
  };

  const checkUnary = (node: any, allowed: number, label: string, ret: (m: number) => number,
                      nullRet: number, nullErr?: string): Res => {
    const r = check(node);
    if ('error' in r) return r;
    if (r.mask === 0) return nullErr ? {error: nullErr} : {mask: nullRet};
    if (!(r.mask & allowed)) return {error: `${label} of ${aLabel(r.mask)}`};
    return {mask: ret(r.mask)};
  };

  // Validate a BigQuery INTERVAL node's unit (the 10 microsecond-scale fields;
  // NANOSECOND is rejected by standard BigQuery) and integer amount.
  const checkInterval = (iv: any, allowSpace: boolean, label = 'INTERVAL'): {unit: string}|{error: string} => {
    const unit = iv.unit?.type === 'simple' ? String(partName(iv.unit.unit) ?? '').toUpperCase() : '';
    const unitMax = BQ_INTERVAL_MAX.get(unit);
    if (unitMax === undefined) return {error: `${label} with part '${unit || '?'}'`};
    const inner = bare(iv.this);
    const text = inner?.literal?.literal_type === 'string' ? (literalText(inner.literal) ?? '') : undefined;
    const pat = allowSpace ? /^\s*[+-]?\d+\s*$/ : /^[+-]?\d+$/;
    if (text !== undefined && pat.test(text)) {
      const n = BigInt(text.trim());
      const min = allowSpace ? -(1n << 63n) : -unitMax;
      const max = allowSpace ? (1n << 63n) - 1n : unitMax;
      if (n < min || n > max) return {error: `INTERVAL of '${text}'`};
      return {unit};
    }
    const r = check(iv.this);
    if ('error' in r) return r;
    if (r.mask !== 0 && !(r.mask & BT.INT)) return {error: `INTERVAL of ${aLabel(r.mask)}`};
    return {unit};
  };

  const checkBare = (b: any): Res => {
    const kind = kindOf(b) ?? '';
    const v = b[kind];
    if (kind === 'column' || kind === 'dot' || kind === 'var') return {mask: anyMask};
    if (kind === 'boolean') return {mask: BT.BOOL};
    if (kind === 'literal') {
      if (v.literal_type === 'string') return {mask: bqStringLiteralMask(literalText(v) ?? '')};
      if (v.literal_type === 'number') return {mask: /^[+-]?\d+$/.test(v.value) ? BT.INT : BT.NON_INT};
      return {mask: v.literal_type === 'date' ? BT.DATE : v.literal_type === 'datetime' ? BT.DATETIME :
          v.literal_type === 'timestamp' ? BT.TIMESTAMP : v.literal_type === 'time' ? BT.TIME : anyMask};
    }
    if (kind === 'at_time_zone') {
      if (!allowedZones.has(b)) return {error: 'AT TIME ZONE'};
      if (v.zone) {
        const zr = check(v.zone);
        if ('error' in zr) return zr;
        if (zr.mask !== 0 && !(zr.mask & BT_STR)) return {error: `AT TIME ZONE with ${aLabel(zr.mask)}`};
      }
      return check(v.this);
    }
    if (kind === 'interval') {
      const r = checkInterval(v, false);
      return 'error' in r ? r : {mask: BT.IV};
    }
    if (kind === 'is_null') { const r = check(v.this); return 'error' in r ? r : {mask: BT.BOOL}; }
    if (kind === 'not') {
      const inner = noComment(v.this);
      if (kindOf(inner) === 'like') return checkLike(inner.like, 'NOT LIKE');
      return checkUnary(v.this, BT.BOOL, 'NOT', () => BT.BOOL, BT.BOOL, 'NOT of NULL');
    }
    if (kind === 'and' || kind === 'or') {
      const rs = checkAll([v.left, v.right]);
      if ('error' in rs) return rs;
      const bad = rs.masks.find(m => m !== 0 && !(m & BT.BOOL));
      return bad !== undefined ? {error: `${kind.toUpperCase()} of ${aLabel(bad)}`} : {mask: BT.BOOL};
    }
    if (kind === 'neg') return checkUnary(v.this, BT_NUM | BT.IV, '-', m => m & (BT_NUM | BT.IV), 0, '- on NULL');
    if (kind === 'add' || kind === 'sub' || kind === 'mul' || kind === 'div') {
      const rs = checkAll([v.left, v.right]);
      if ('error' in rs) return rs;
      const [lm, rm] = rs.masks;
      const op = kind === 'div' ? '/' : OPERATORS[kind];
      if (lm === 0 || rm === 0) return {error: `${op} on NULL`};
      const out = bqArithMask(kind, lm, rm, caps);
      return out ? {mask: out} : {error: `${op} of ${aLabel(lm)} and ${aLabel(rm)}`};
    }
    if (COMPARISONS.has(kind)) {
      const nodes = [v.left, v.right];
      const rs = checkAll(nodes);
      if ('error' in rs) return rs;
      if (rs.masks.includes(0)) return {error: `${OPERATORS[kind]} on NULL`};
      return bqMergeMasks(comparedMasks(nodes, rs.masks), 'compared', caps) ? {mask: BT.BOOL} :
          {error: `${OPERATORS[kind]} on ${bqPairLabels(rs.masks)}`};
    }
    if (kind === 'like') return checkLike(v, 'LIKE');
    if (kind === 'concat') {
      const rs = checkAll([v.left, v.right]);
      if ('error' in rs) return rs;
      if (rs.masks.includes(0)) return {error: '|| on NULL'};
      return rs.masks.some(m => !(m & BT_STR)) ? {error: 'concatenation of a value that is not text'} : {mask: BT.STR};
    }
    if (kind === 'between' || kind === 'in') {
      const nodes = kind === 'between' ? [v.this, v.low, v.high] : [v.this, ...(v.expressions ?? [])];
      const rs = checkAll(nodes);
      if ('error' in rs) return rs;
      const nn = comparedMasks(nodes, rs.masks).filter(Boolean);
      const op = `${v.not ? 'NOT ' : ''}${kind.toUpperCase()}`;
      return nn.length > 1 && !bqMergeMasks(nn, 'compared', caps) ?
          {error: `${op} on ${bqPairLabels(rs.masks.filter(Boolean))}`} : {mask: BT.BOOL};
    }
    if (kind === 'coalesce') {
      const rs = checkAll(v.expressions ?? []);
      if ('error' in rs) return rs;
      const nn = rs.masks.filter(Boolean);
      const merged = bqMergeMasks(nn, 'results', caps);
      return merged ? {mask: merged} : {error: `incompatible types (${bqPairLabels(nn)})`};
    }
    if (kind === 'if_func') {
      const rs = checkAll([v.condition, v.true_value, v.false_value]);
      if ('error' in rs) return rs;
      const [cm, tm, fm] = rs.masks;
      if (cm !== 0 && !(cm & BT.BOOL)) return {error: `a condition of type ${bqMaskLabel(cm)}`};
      // Narrow `IF(a = b, NULL, a)` emitted by `nullifForm`.
      if (tm === 0 && fm !== 0) {
        const eq = bare(v.condition)?.eq;
        if (eq) {
          const [eqL, eqR] = [bare(eq.left), bare(eq.right)];
          const other = sameAst(eqL, v.false_value) ? eqR :
              sameAst(eqR, v.false_value) ? eqL : undefined;
          if (other) {
            if ((fm & ~BT_LIT) === 0) return {mask: BT.STR};
            const merged = bqMergeMasks(
                comparedMasks([v.false_value, other], [fm, nodeMasks.get(other) ?? anyMask]), 'compared', caps);
            const narrowed = (fm & merged) |
                ((fm & BT.DATE) && (merged & BT.DATETIME) ? BT.DATE : 0) |
                ((fm & BT.INT) && (merged & BT.NON_INT) ? BT.INT : 0);
            return {mask: bqWidenLit(narrowed || fm)};
          }
        }
      }
      const nn = [tm, fm].filter(Boolean);
      const merged = bqMergeMasks(nn, 'results', caps);
      return merged ? {mask: merged} : {error: `incompatible types (${bqPairLabels(nn)})`};
    }
    if (kind === 'case') {
      if (v.operand) {
        const nodes = [v.operand, ...v.whens.map((w: any[]) => w[0])];
        const rs = checkAll(nodes);
        if ('error' in rs) return rs;
        const nn = comparedMasks(nodes, rs.masks).filter(Boolean);
        if (nn.length > 1 && !bqMergeMasks(nn, 'compared', caps)) {
          return {error: `CASE on ${bqPairLabels(rs.masks.filter(Boolean))}`};
        }
      } else {
        const rs = checkAll(v.whens.map((w: any[]) => w[0]));
        if ('error' in rs) return rs;
        const bad = rs.masks.find(m => m !== 0 && !(m & BT.BOOL));
        if (bad !== undefined) return {error: `CASE with ${aLabel(bad)} condition`};
      }
      const rr = checkAll([...v.whens.map((w: any[]) => w[1]), ...(v.else_ ? [v.else_] : [])]);
      if ('error' in rr) return rr;
      const nn = rr.masks.filter(Boolean);
      const merged = bqMergeMasks(nn, 'results', caps);
      return merged ? {mask: merged} : {error: `CASE with incompatible result types (${bqPairLabels(nn)})`};
    }
    if (kind === 'cast' || kind === 'safe_cast') {
      const r = check(v.this);
      if ('error' in r) return r;
      const to = bqCastTargetMask(v.to);
      if (to && r.mask !== 0 && !(BQ_CAST_FROM[to] & r.mask)) {
        return {error: `CAST from ${aLabel(r.mask)} to ${bqMaskLabel(to)}`};
      }
      return {mask: to || anyMask};
    }
    if (kind === 'extract') {
      const part = String(partName(v.field) ?? '').toUpperCase();
      const zoneNode = extractZoneNode(v.this);
      if (zoneNode) allowedZones.add(zoneNode);
      const partAllowed = part === 'DATE' ? (BT.TIMESTAMP | (caps.civilTime ? BT.DATETIME : 0)) :
          part === 'TIME' ? (caps.civilTime ? BT.TIMESTAMP | BT.DATETIME : 0) :
          part === 'DATETIME' ? (caps.civilTime ? BT.TIMESTAMP : 0) :
          (BQ_SUB_DAY.has(part) || part === 'NANOSECOND') ?
              (BT.TIMESTAMP | (caps.civilTime ? BT.DATETIME | BT.TIME : 0) | BT.IV) :
          (part === 'DAY' || isCalendarPart(part) || part === 'DAYOFWEEK' || part === 'DAYOFYEAR') ?
              (temporalMask | (['YEAR', 'MONTH', 'DAY'].includes(part) ? BT.IV : 0)) : 0;
      const allowed = zoneNode ? (partAllowed & BT.TIMESTAMP) : partAllowed;
      if (!allowed) return {error: `EXTRACT with part '${part}'`};
      const ret = part === 'DATE' ? BT.DATE : part === 'TIME' ? BT.TIME : part === 'DATETIME' ? BT.DATETIME : BT.INT;
      return checkUnary(v.this, allowed, 'EXTRACT', () => ret, ret);
    }
    if (kind === 'timestamp') {
      const allowed = v.zone ? ((temporalMask & ~BT.TIMESTAMP) | BT_STR) : (temporalMask | BT_STR);
      const r = checkUnary(v.this, allowed, 'TIMESTAMP', () => BT.TIMESTAMP, BT.TIMESTAMP);
      if ('error' in r || !v.zone) return r;
      const zr = check(v.zone);
      if ('error' in zr) return zr;
      return zr.mask !== 0 && !(zr.mask & BT_STR) ? {error: `TIMESTAMP with ${aLabel(zr.mask)} time zone`} : r;
    }
    if (kind === 'count') { const r = v.this ? check(v.this) : {mask: BT.INT}; return 'error' in r ? r : {mask: BT.INT}; }
    if (kind === 'min' || kind === 'max') { const r = check(v.this); return 'error' in r ? r : {mask: r.mask ? bqWidenLit(r.mask) : BT.INT}; }
    if (kind === 'sum') return checkUnary(v.this, BT_NUM | BT.IV, 'SUM', m => m & (BT_NUM | BT.IV), BT_NUM);
    if (kind === 'avg') {
      return checkUnary(v.this, caps.numericAvg ? BT_NUM : (BT_NUM | BT.IV), 'AVG',
          m => ((m & BT_NUM) ? BT.NON_INT : 0) | (caps.numericAvg ? 0 : (m & BT.IV)), BT.NON_INT);
    }
    if (kind === 'abs') return checkUnary(v.this, BT_NUM, 'ABS', m => m & BT_NUM, BT_NUM);
    if (kind === 'floor' || kind === 'ceil' || kind === 'acos') return checkUnary(v.this, BT_NUM, kind.toUpperCase(), () => BT.NON_INT, BT.NON_INT);
    if (kind === 'round') {
      const r = checkUnary(v.this, BT_NUM, 'ROUND', () => BT.NON_INT, BT.NON_INT);
      if ('error' in r || !v.decimals) return r;
      const dr = check(v.decimals);
      if ('error' in dr) return dr;
      return dr.mask !== 0 && !(dr.mask & BT.INT) ? {error: `ROUND with ${aLabel(dr.mask)} precision`} : r;
    }
    if (kind === 'rand') return {mask: BT.NON_INT};
    if (kind === 'upper' || kind === 'lower' || kind === 'length') {
      const ret = kind === 'length' ? BT.INT : BT.STR;
      return checkUnary(v.this, BT_STR, kind.toUpperCase(), () => ret, ret);
    }
    if (kind === 'trim') return checkUnary(v.this, BT_STR, 'TRIM', () => BT.STR, BT.STR);
    if (kind === 'function') return checkFunction(v);
    const kids = v && typeof v === 'object' ? Object.values(v).flat(Infinity).filter(isNode) : [];
    const rs = checkAll(kids);
    return 'error' in rs ? rs : {mask: anyMask};
  };

  const checkFunction = (fn: any): Res => {
    const name = String(fn.name ?? '').toUpperCase();
    const args: any[] = fn.args ?? [];
    if (fn.no_parens) return {mask: BQ_NILADIC_TIME[name] ?? anyMask};
    if (BQ_NILADIC_TIME[name] && !args.length) return {mask: BQ_NILADIC_TIME[name]};
    if ((name === 'DATE_ADD' || name === 'DATE_SUB' || name === 'TIMESTAMP_ADD' || name === 'TIMESTAMP_SUB') &&
        args.length === 2) {
      const iv = bare(args[1])?.interval;
      if (!iv) return {error: `${name} without an INTERVAL`};
      const ivr = checkInterval(iv, true, name);
      if ('error' in ivr) return ivr;
      const {unit} = ivr;
      const r0 = check(args[0]);
      if ('error' in r0) return r0;
      if (name === 'TIMESTAMP_ADD' || name === 'TIMESTAMP_SUB') {
        if (unit !== 'DAY' && !BQ_SUB_DAY.has(unit)) return {error: `${name} with part '${unit || '?'}'`};
        if (r0.mask !== 0 && !(r0.mask & (BT.TIMESTAMP | BT_LIT_TS))) return {error: `${name} of ${aLabel(r0.mask)}`};
        return {mask: BT.TIMESTAMP};
      }
      const allowed = unit === 'DAY' ? dateFnMask :
          BQ_ADD_CALENDAR.has(unit) ? (dateFnMask & ~BT.TIMESTAMP) :
          BQ_SUB_DAY.has(unit) ? (dateFnMask & ~BT.DATE) : 0;
      if (!allowed) return {error: `${name} with part '${unit || '?'}'`};
      if (r0.mask !== 0 && !(r0.mask & (allowed | bqTemporalLitMask(allowed)))) {
        return {error: `${name} of ${aLabel(r0.mask)}`};
      }
      return {mask: r0.mask ? (bqCoercedTemp(r0.mask) & allowed) : allowed};
    }
    const rs = checkAll(args);
    if ('error' in rs) return rs;
    const ms = rs.masks;
    const req = (i: number, allowed: number): string|undefined =>
        ms[i] !== undefined && ms[i] !== 0 && !(ms[i] & allowed) ? `${name} of ${aLabel(ms[i])}` : undefined;
    if (BQ_NILADIC_TIME[name]) {
      const err = args.length === 1 ? req(0, BT_STR) : undefined;
      return err ? {error: err} : {mask: BQ_NILADIC_TIME[name]};
    }
    if (name === 'CONCAT') {
      return ms.some(m => m !== 0 && !(m & BT_STR)) ? {error: 'concatenation of a value that is not text'} : {mask: BT.STR};
    }
    if (name === 'NULLIF' && args.length === 2) {
      const nn = ms.filter(Boolean);
      const merged = bqMergeMasks(nn, 'compared', caps);
      return merged ? {mask: merged} : {error: `NULLIF on ${bqPairLabels(nn)}`};
    }
    if (name === 'DIV' && args.length === 2) {
      const err = req(0, BT_NUM) ?? req(1, BT_NUM);
      return err ? {error: err} : {mask: ms[0] && ms[1] ? bqNumResult(ms[0], ms[1]) : BT.INT};
    }
    if (name === 'JUSTIFY_HOURS' && args.length === 1) {
      const err = req(0, BT.IV);
      return err ? {error: err} : {mask: BT.IV};
    }
    if (name === 'DATE') {
      const err = args.length === 1 ? req(0, temporalMask | BT.STR | BT_LIT_TS) :
          args.length === 2 ? (req(0, BT.TIMESTAMP | BT_LIT_TS) ?? req(1, BT_STR)) :
          args.length === 3 ? (req(0, BT.INT) ?? req(1, BT.INT) ?? req(2, BT.INT)) : undefined;
      return err ? {error: err} : {mask: BT.DATE};
    }
    if (name === 'DATETIME') {
      if (args.length === 1) { const err = req(0, temporalMask | BT_STR); return err ? {error: err} : {mask: BT.DATETIME}; }
      if (args.length === 2) {
        const okTs = (!ms[0] || (ms[0] & (BT.TIMESTAMP | BT_LIT_TS))) && (!ms[1] || (ms[1] & BT_STR));
        const okDt = (!ms[0] || (ms[0] & (BT.DATE | BT.LIT_DATE))) && (!ms[1] || (ms[1] & (BT.TIME | BT.LIT_TIME)));
        if (!okTs && !okDt) return {error: req(0, BT.TIMESTAMP | BT.DATE | BT_LIT_TS) ?? `DATETIME of ${aLabel(ms[1])}`};
      }
      return {mask: BT.DATETIME};
    }
    if (name === 'TIME') {
      const err = args.length === 1 ? req(0, BT.TIME | BT.DATETIME | BT.TIMESTAMP | BT_LIT_TS) :
          args.length === 2 ? (req(0, BT.TIMESTAMP | BT_LIT_TS) ?? req(1, BT_STR)) :
          args.length === 3 ? (req(0, BT.INT) ?? req(1, BT.INT) ?? req(2, BT.INT)) : undefined;
      return err ? {error: err} : {mask: BT.TIME};
    }
    if (name === 'DATE_DIFF' && args.length === 3) {
      const part = String(partName(args[2]) ?? '').toUpperCase();
      const allowed = part === 'DAY' ? dateFnMask :
          isCalendarPart(part) ? (dateFnMask & ~BT.TIMESTAMP) :
          BQ_SUB_DAY.has(part) ? (dateFnMask & ~BT.DATE) : 0;
      if (!allowed) return {error: `DATE_DIFF with part '${part}'`};
      const argAllowed = allowed | bqTemporalLitMask(allowed);
      const err = req(0, argAllowed) ?? req(1, argAllowed);
      if (err) return {error: err};
      const pair = [ms[0], ms[1]].filter(Boolean);
      if (pair.length === 2 && !(bqMergeMasks(pair.map(bqCoercedTemp), 'compared', caps) & allowed)) {
        return {error: `DATE_DIFF on ${bqPairLabels(pair)}`};
      }
      return {mask: BT.INT};
    }
    if (name === 'TIMESTAMP_DIFF' && args.length === 3) {
      const part = String(partName(args[2]) ?? '').toUpperCase();
      if (part !== 'DAY' && !BQ_SUB_DAY.has(part)) return {error: `TIMESTAMP_DIFF with part '${part}'`};
      const err = req(0, BT.TIMESTAMP | BT_LIT_TS) ?? req(1, BT.TIMESTAMP | BT_LIT_TS);
      return err ? {error: err} : {mask: BT.INT};
    }
    if (name === 'DATE_TRUNC' && args.length >= 2) {
      const part = String(partName(args[1]) ?? '').toUpperCase();
      let allowed = (part === 'DAY' || isCalendarPart(part)) ? dateFnMask :
          BQ_SUB_DAY.has(part) ? (dateFnMask & ~BT.DATE) : 0;
      if (args.length >= 3) allowed &= BT.TIMESTAMP;
      if (!allowed) return {error: `DATE_TRUNC with part '${part}'`};
      const err = req(0, allowed | bqTemporalLitMask(allowed)) ??
          (args.length >= 3 ? req(2, BT_STR) : undefined);
      return err ? {error: err} : {mask: ms[0] ? (bqCoercedTemp(ms[0]) & allowed) : allowed};
    }
    if (name === 'DATETIME_TRUNC' && args.length === 2) {
      const part = String(partName(args[1]) ?? '').toUpperCase();
      if (!isDiffTruncPart(part)) return {error: `DATETIME_TRUNC with part '${part}'`};
      const err = req(0, BT.DATETIME | BT_LIT_DT);
      return err ? {error: err} : {mask: BT.DATETIME};
    }
    if (name === 'TIMESTAMP_TRUNC' && args.length >= 2) {
      const part = String(partName(args[1]) ?? '').toUpperCase();
      if (!isDiffTruncPart(part)) return {error: `TIMESTAMP_TRUNC with part '${part}'`};
      const err = req(0, BT.TIMESTAMP | BT_LIT_TS) ?? (args.length >= 3 ? req(2, BT_STR) : undefined);
      return err ? {error: err} : {mask: BT.TIMESTAMP};
    }
    if (name === 'FORMAT_TIMESTAMP' && args.length >= 2) {
      const err = req(0, BT_STR) ?? req(1, BT.TIMESTAMP | BT_LIT_TS) ?? (args.length >= 3 ? req(2, BT_STR) : undefined);
      return err ? {error: err} : {mask: BT.STR};
    }
    if (name === 'PARSE_DATE' && args.length === 2) {
      const err = req(0, BT_STR) ?? req(1, BT_STR);
      return err ? {error: err} : {mask: BT.DATE};
    }
    if (name === 'PARSE_TIMESTAMP' && args.length >= 2) {
      const err = req(0, BT_STR) ?? req(1, BT_STR) ?? (args.length >= 3 ? req(2, BT_STR) : undefined);
      return err ? {error: err} : {mask: BT.TIMESTAMP};
    }
    if (name === 'STRING') {
      const err = args.length === 1 ? req(0, BT.TIMESTAMP) :
          args.length === 2 ? (req(0, BT.TIMESTAMP | BT_LIT_TS) ?? req(1, BT_STR)) : undefined;
      return err ? {error: err} : {mask: BT.STR};
    }
    return {mask: anyMask};
  };

  const r = check(root);
  return 'error' in r ? r.error : undefined;
}

// BigQuery's SQL for a DATE_CALL whose arguments are `args`, engine nodes of
// BigQuery SQL: the operand, the amount, the unit and BigQuery's form, and
// how BigQuery reads the operand first, if it does (see READS). A form in
// parentheses puts the sum in parentheses, since it stands where the source
// calls a function.
function dateSql(args: any[]): unknown {
  const [operand, amount, unit, form, ...given] = args;
  const text = (n: any) => String(bare(n)?.literal?.value);
  const reads = given.map(text);
  const sql = (value: string) => ({literal: {literal_type: 'string', value}});
  const date = reads.length ? formSql([sql(readSql(reads)), operand]) : operand;
  const back = (sum: unknown) => reads.includes('UTC') ? formSql([sql(UTC_BACK), sum]) : sum;
  const name = text(unit);
  const added = {
    interval: {this: amount, unit: {type: 'simple', unit: extractField(name.toLowerCase()), use_plural: false}},
  };
  const how = text(form);
  if (how === 'DATE_ADD' || how === 'DATE_SUB') {
    const call = sqlExpressionTree(`${how}(x, y)`, 'BIGQUERY');
    return back({function: {...call.function, args: [date, added]}});
  }
  const op = how.replace(/^\((.*)\)$/, '$1');
  const kind = op === '-' ? 'sub' : 'add';
  const template = sqlExpressionTree(op === '-' ? 'x - y' : 'x + y', 'BIGQUERY')[kind];
  const sum = {[kind]: {...template, ...(op === 'INTERVAL +' ? {left: added, right: date} : {left: date, right: added})}};
  return back(op === how ? sum : {paren: {this: sum}});
}

// How BigQuery reads an operand first, by the name a DATE_CALL gives. Its
// CAST(CAST(x AS DATETIME) AS DATE) gives the date of a DATE, a DATETIME, a
// TIMESTAMP in UTC, or a string with or without a time of day, as Databricks'
// date_add does. TIMESTAMP(x) gives a DATE at midnight UTC. DATETIME(x, 'UTC')
// gives the wall-clock time in UTC of a TIMESTAMP, and UTC_BACK reads a sum
// of it back as the TIMESTAMP.
const READS: Record<string, string> = {
  DATE: 'CAST(CAST(_1 AS DATETIME) AS DATE)',
  TIMESTAMP: 'TIMESTAMP(_1)',
  UTC: "DATETIME(_1, 'UTC')",
};
const UTC_BACK = "TIMESTAMP(_1, 'UTC')";

// BigQuery's SQL for a FORM_CALL whose arguments are `args`, engine nodes of
// BigQuery SQL: the form's SQL, then the operands it names _1, _2 and so on.
// A quoted NOW, CURDATE or GETDATE in the form is a column, as in BigQuery.
function formSql(args: any[]): unknown {
  const [sql, ...operands] = args;
  return mapTree(calledColumns(sqlExpressionTree(String(bare(sql)?.literal?.value), 'BIGQUERY')), node => {
    const index = /^_(\d+)$/.exec(node.column?.table ? '' : node.column?.name?.name ?? '')?.[1];
    return index ? operands[Number(index) - 1] : undefined;
  });
}

// `node`, an engine node of BigQuery SQL, with each cast of a date string to
// DATE that it compares with a value other than a literal written as the plain
// string, or undefined when it has none. The engine writes a DATE literal as
// such a cast, and BigQuery does not compare a DATE with a TIMESTAMP. BigQuery
// reads the plain string in the other value's type, so the field works on a
// DATE, DATETIME or TIMESTAMP column. A TIMESTAMP gets midnight UTC, the
// midnight the sources use under their default settings. A string with a time
// of day keeps its cast. A SPANNER text keeps its DATE literal, since Spanner
// compares one only with a DATE.
function withPlainDates(node: any): unknown {
  const kind = kindOf(node) ?? '';
  const value = node[kind];
  const compared = comparedValues(kind, value) ?? [];
  const date = (n: any) => {
    const text = plainDateCastLiteral(n);
    return text ? {literal: text} : undefined;
  };
  if (!compared.some(date) || compared.every(plainDateOrLiteral)) {
    return undefined;
  }
  const plain = (n: any) => date(n) ?? n;
  return {
    [kind]: COMPARISONS.has(kind) ? {...value, left: plain(value.left), right: plain(value.right)} :
        kind === 'between' ?
        {...value, this: plain(value.this), low: plain(value.low), high: plain(value.high)} :
        kind === 'in' ? {...value, this: plain(value.this), expressions: value.expressions.map(plain)} :
        {...value, operand: plain(value.operand),
         whens: value.whens.map((w: any[]) => [plain(w[0]), ...w.slice(1)])},
  };
}

// BigQuery's SQL for the current date and timestamp the engine writes, by the
// engine's dialect and the name the engine writes. Snowflake reads them in its
// default time zone, America/Los_Angeles, and its TIMESTAMP_NTZ column, its
// default, is compared with the current timestamp as a wall-clock time there.
// MySQL's NOW(), CURRENT_TIMESTAMP, LOCALTIMESTAMP and LOCALTIME give a
// DATETIME in whole seconds, and SQL Server's GETDATE() and CURRENT_TIMESTAMP a
// DATETIME, each in UTC by default.
const CURRENT_TIME: Record<string, Record<string, string>> = {
  snowflake: {
    CURRENT_DATE: "CURRENT_DATE('America/Los_Angeles')",
    CURRENT_TIMESTAMP: "CURRENT_DATETIME('America/Los_Angeles')",
  },
  mysql: Object.fromEntries(['CURRENT_TIMESTAMP', 'LOCALTIMESTAMP', 'LOCALTIME']
      .map(n => [n, "DATETIME_TRUNC(CURRENT_DATETIME('UTC'), SECOND)"])),
  tsql: {CURRENT_TIMESTAMP: "CURRENT_DATETIME('UTC')"},
};

// `node`, an engine node of BigQuery SQL, cast to NUMERIC.
function asNumeric(node: unknown): unknown {
  const cast = sqlExpressionTree('CAST(x AS NUMERIC)', 'BIGQUERY');
  return {cast: {...cast.cast, this: node}};
}

// The date part `part` names, or undefined. `part` is EXTRACT's field, which
// the engine gives as a name such as `Month`, or as {Custom} or
// {WeekWithModifier} for ISOWEEK or WEEK(MONDAY). Or it is a date function's
// argument: a string, a bare name, which the engine reads as a `var` or a
// column, or WEEK(MONDAY), which it reads as a function.
function partName(part: any): string|undefined {
  if (typeof part === 'string') {
    return ({TimezoneHour: 'TIMEZONE_HOUR', TimezoneMinute: 'TIMEZONE_MINUTE'} as
            Record<string, string>)[part] ?? part.toUpperCase();
  }
  if (part?.WeekWithModifier !== undefined) return `WEEK(${part.WeekWithModifier})`;
  if (part?.Custom !== undefined) return part.Custom;
  const b = bare(part);
  if (b?.literal?.literal_type === 'string') return b.literal.value;
  if (b?.var) return b.var.this;
  if (b?.column && !b.column.table) return b.column.name?.name;
  const fn = b?.function;
  const day = String(fn?.name).toUpperCase() === 'WEEK' && fn.args?.length === 1 &&
      partName(fn.args[0]);
  return day ? `${fn.name}(${day})` : undefined;
}

// The date part `part` names, for a refusal message: its name (see partName),
// or, when it names no part, `part` itself as the engine writes it in its
// dialect `read`, without its comments or enclosing parentheses, such as a
// column `orders.day`. The engine keeps a column's name as written and
// normalizes a call, so foo(1) prints as FOO(1), and it may print quotes
// around a name an upstream rewrite marked quoted, such as a bare NOW or
// GETDATE inside an expression part. '?' when the engine cannot write the
// part.
function partSpelling(part: any, read: string): string {
  const name = partName(part);
  if (name !== undefined) return name;
  const engine = loadedSqlEngine();
  const spelled = bare(part);
  const sql = spelled &&
      engine?.generate([treeWithoutComments(spelled)],
                       read === 'spanner' ? 'bigquery' : read).sql?.[0];
  return sql || '?';
}

// --- SPANNER texts --------------------------------------------------------------
//
// A SPANNER text is BigQuery's SQL, but Spanner reads the date and time of a
// TIMESTAMP in its default time zone, America/Los_Angeles, where BigQuery reads
// them in UTC. So a SPANNER text goes through the lists above like any other
// text, and import writes that time zone into each function on them that would
// apply the default. Where it cannot tell whether the default applies, the
// text is left untranslated. A time zone the author wrote stays as it is.

const SPANNER_ZONE = "'America/Los_Angeles'";

// The functions import translates from SPANNER, with the fewest and most
// arguments each takes.
const SPANNER_FUNCTIONS: Record<string, [number, number]> = {
  NULLIF: [2, 2], CONCAT: [1, Infinity], CURRENT_TIMESTAMP: [0, 0],
  CURRENT_DATE: [0, 1], DATE: [1, 3], TIMESTAMP_TRUNC: [2, 3], FORMAT_TIMESTAMP: [2, 3],
  PARSE_TIMESTAMP: [2, 3], PARSE_DATE: [2, 2], STRING: [1, 2],
  TIMESTAMP_ADD: [2, 2], TIMESTAMP_SUB: [2, 2], TIMESTAMP_DIFF: [3, 3],
  DATE_ADD: [2, 2], DATE_SUB: [2, 2], DATE_DIFF: [3, 3], DATE_TRUNC: [2, 2],
};

// The functions that take a time zone as an optional last argument, by name,
// with the number of arguments before it.
const ZONE_ARGS: Record<string, number> = {
  CURRENT_DATE: 0, DATE: 1, TIMESTAMP_TRUNC: 2, FORMAT_TIMESTAMP: 2, PARSE_TIMESTAMP: 2,
};

// The parts of EXTRACT a DATE has. The others need a TIMESTAMP.
const SPANNER_DATE_PARTS = new Set([
  'YEAR', 'ISOYEAR', 'QUARTER', 'MONTH', 'WEEK', 'ISOWEEK', 'DAY', 'DAYOFWEEK',
  'DAYOFYEAR',
]);

// The parts of EXTRACT Spanner has. Spanner has no WEEK(<weekday>).
const SPANNER_PARTS = new Set([
  ...SPANNER_DATE_PARTS, 'NANOSECOND', 'MICROSECOND', 'MILLISECOND', 'SECOND', 'MINUTE', 'HOUR',
  'DATE',
]);

// The Spanner functions that visibly give a DATE or a TIMESTAMP.
const SPANNER_DATES = new Set(['CURRENT_DATE', 'DATE', 'DATE_ADD', 'DATE_SUB', 'DATE_TRUNC', 'PARSE_DATE']);
const SPANNER_TIMESTAMPS = new Set([
  'CURRENT_TIMESTAMP', 'TIMESTAMP_ADD', 'TIMESTAMP_SUB', 'TIMESTAMP_TRUNC',
  'TIMESTAMP_SECONDS', 'TIMESTAMP_MILLIS', 'TIMESTAMP_MICROS', 'PARSE_TIMESTAMP',
]);

// A date, or a date and time of day, without a time zone or offset. Spanner
// reads such a string in its default time zone where it needs a TIMESTAMP.
// Spanner and BigQuery read the time zone of any other string the same way,
// or both reject the string.
const PLAIN_TIME = /^\s*\d+-\d\d?-\d\d?([Tt ]\d\d?:\d\d?(:\d\d?(\.\d*)?)?)?\s*$/;

// Whether `literal`, an engine literal, is a string of PLAIN_TIME.
function dateString(literal: any): boolean {
  return literal?.literal_type === 'string' && PLAIN_TIME.test(literal.value);
}

// Whether `node`, the value of a SPANNER EXTRACT, ends with AT TIME ZONE. The
// engine reads `t - INTERVAL 1 HOUR AT TIME ZONE 'UTC'` with the time zone on
// the INTERVAL, and Spanner and BigQuery read it as EXTRACT's.
function zoned(node: any): boolean {
  return Boolean(extractZoneNode(node));
}

// What `node`, a SPANNER value, visibly is: the engine's literal type,
// 'column', a type a cast gives, 'date', 'timestamp', or 'interval' for an
// INTERVAL (see intervalKind) and a difference of two dates, timestamps or
// columns (see spannerDifference). A difference of two columns may be a
// number, which needs no time zone either.
function spannerType(node: any): string|undefined {
  const b = bare(node);
  return spannerTime(b) ?? (intervalKind(b, 'spanner') || spannerDifference(b, true) ? 'interval' : undefined);
}

// What `node`, a SPANNER value, visibly is when that is not an INTERVAL: the
// engine's literal type, 'column', a type a cast gives, 'date' or 'timestamp'.
function spannerTime(node: any): string|undefined {
  const b = bare(node);
  const kind = kindOf(b) ?? '';
  const value = b?.[kind];
  const name = String(value?.name).toUpperCase();
  return kind === 'literal' ? value.literal_type : kind === 'column' ? 'column' :
      kind === 'cast' || kind === 'safe_cast' ? value.to.data_type :
      kind === 'timestamp' || SPANNER_TIMESTAMPS.has(name) ? 'timestamp' :
      SPANNER_DATES.has(name) ? 'date' : undefined;
}

// Whether `node`, a SPANNER value, is a difference of two dates, timestamps or
// columns, one of them a date or a timestamp, or with `columns` also of two
// columns. Spanner has no INTERVAL column and subtracts no number from a date,
// so the first is an INTERVAL. A difference of two columns may be a number.
function spannerDifference(node: any, columns = false): boolean {
  const types = node?.sub ? [node.sub.left, node.sub.right].map(spannerTime) : [];
  return types.length === 2 && types.every(t => ['timestamp', 'date', 'column'].includes(t!)) &&
      (columns || types.some(t => t !== 'column'));
}

// The parts of a SPANNER node of `kind` that import still has to check, the
// name of a construct in it import does not translate, or undefined to check
// the node as any other. A message that names the node's operator starts with
// `prefix`, which is NOT for NOT IN and NOT BETWEEN. A date string without a
// time zone is translated only where Spanner visibly reads it as a string or a
// DATE, or where import writes the time zone for it.
function spannerNodes(kind: string, value: any, prefix: string): unknown[]|string|undefined {
  const rest = (...used: unknown[]) =>
      Object.values(value).flat(Infinity).filter(c => !used.includes(c));
  const stringLiteral = (n: any) => bare(n)?.literal?.literal_type === 'string';
  if (kind === 'literal') {
    if (value.literal_type === 'timestamp') return [];
    return dateString(value) ? 'a date string that Spanner may read as a TIMESTAMP' : undefined;
  }
  const compared = comparedValues(kind, value);
  const strings = compared?.filter(v => dateString(bare(v)?.literal)) ?? [];
  if (strings.length) {
    return compared!.every(v => ['string', 'date'].includes(spannerType(v)!)) ? rest(...strings) :
        `${prefix}${OPERATORS[kind]} of a date string and a value that may be a TIMESTAMP`;
  }
  // Spanner and BigQuery compare INTERVALs with a month as 30 days and a day
  // as 24 hours, so a comparison takes an INTERVAL of any unit, as do BETWEEN,
  // IN and CASE, which compare with `=` (see equalities).
  const over = overInterval({[kind]: value}, 'spanner');
  if (typeof over === 'string') return `${prefix}${over}`;
  const intervals = compared?.filter(v => spannerAmounts(v)) ?? [];
  if (intervals.length) {
    const forms = valueForms(compared!, 'spanner', 'compared');
    if (typeof forms === 'string') return `${prefix}${OPERATORS[kind]} on ${forms}`;
    return [...rest(...intervals), ...intervals.flatMap(v => spannerAmounts(v)!)];
  }
  if (kind === 'timestamp') {
    if (stringLiteral(value.this)) return rest(value.this);
    return value.zone || spannerType(value.this) === 'date' ? rest() :
        'TIMESTAMP of a value that may be a string with its own time zone';
  }
  if (kind === 'extract') {
    const part = String(partName(value.field)).toUpperCase();
    if (!SPANNER_PARTS.has(part)) return `EXTRACT with part '${part}'`;
    const type = zoned(value.this) ? 'zoned' : spannerType(value.this);
    if (type === 'string') return 'EXTRACT of a string';
    if (!['zoned', 'interval', 'date', 'timestamp'].includes(type!) && SPANNER_DATE_PARTS.has(part)) {
      return `EXTRACT of ${part} from a value that may be a TIMESTAMP`;
    }
    // Spanner and BigQuery give an INTERVAL's parts as Y-M D H:M:S, so EXTRACT
    // takes an INTERVAL of any unit, as DATE_ADD does.
    return spannerAmounts(value.this) ?? [value.this];
  }
  if (kind === 'interval') return spannerInterval(value) ? [value.this] : `INTERVAL ${intervalText(value)}`;
  if (kind === 'cast' || kind === 'safe_cast') {
    // CAST(x AS DATE), CAST(x AS STRING) read a TIMESTAMP in the default time
    // zone, and CAST(x AS TIMESTAMP) a string or a DATE. BigQuery's CAST takes
    // no time zone.
    const problem = castProblem('cast', value, 'spanner');
    const to = castType(value.to);
    const type = spannerType(value.this);
    if (problem) return problem;
    if (stringLiteral(value.this)) return [];
    if (to === 'date' && type !== 'date') return 'CAST to DATE of a value that may be a TIMESTAMP';
    if (to === 'string' && !['date', 'number', 'interval'].includes(type!)) {
      return 'CAST to STRING of a value that may be a TIMESTAMP';
    }
    if (to === 'timestamp' && type !== 'timestamp') {
      return 'CAST to TIMESTAMP of a value that may be a string or a DATE';
    }
    return [value.this];
  }
  return undefined;
}

// The amounts of the INTERVALs in `node`, a SPANNER value, when it is only
// INTERVALs, negated, added or subtracted (see intervalKind), each of one unit
// and a whole number or an expression (see spannerAmount), or undefined.
function spannerAmounts(node: any): unknown[]|undefined {
  const literals = intervalKind(node, 'spanner')?.literals;
  return literals?.every(spannerAmount) ? literals.map(l => l.this) : undefined;
}

// The arguments of a SPANNER call of `name` that import still has to check,
// the name of a construct in it import does not translate, or undefined when
// import does not translate the call. A string where Spanner reads a
// TIMESTAMP is read in the default time zone, even when the author wrote one.
function spannerArgs(name: string, args: any[]): unknown[]|string|undefined {
  const [fewest, most] = SPANNER_FUNCTIONS[name] ?? [1, 0];
  if (args.length < fewest || args.length > most) return undefined;
  const type = (i: number) => spannerType(args[i]);
  const partAt = ({TIMESTAMP_TRUNC: 1, TIMESTAMP_DIFF: 2, DATE_DIFF: 2, DATE_TRUNC: 1} as
                  Record<string, number>)[name];
  if (partAt !== undefined && !bare(args[partAt])?.var) {
    return `${name} with part '${partSpelling(args[partAt], 'spanner')}'`;
  }
  const added = SPANNER_ADDS.has(name) ? bare(args[1])?.interval : undefined;
  if (added) return spannerAmount(added) ? [args[0], added.this] : `INTERVAL ${intervalText(added)}`;
  const read = ({DATE: 0, TIMESTAMP_TRUNC: 0, FORMAT_TIMESTAMP: 1} as Record<string, number>)[name];
  if (read !== undefined && type(read) === 'string') return `${name} of a string`;
  if (name === 'STRING' && args.length === 1 &&
      !['timestamp', 'date', 'string', 'number', 'interval'].includes(type(0)!)) {
    return 'STRING of a value that may be a TIMESTAMP';
  }
  // PARSE_TIMESTAMP and PARSE_DATE read a string literal as text.
  const text = name.startsWith('PARSE_') && bare(args[1])?.literal?.literal_type === 'string';
  const parsed = text ? 1 : -1;
  return args.filter((_, i) => i !== partAt && i !== parsed);
}

// The node to put in place of `node`, an engine node of a SPANNER text that
// import translates, with Spanner's time zone written out, or undefined to
// keep it.
function spannerZone(node: any): unknown {
  const kind = kindOf(node);
  const value = kind && node[kind];
  const zone = () => sqlExpressionTree(SPANNER_ZONE, 'BIGQUERY');
  // A string literal other than PLAIN_TIME names its own time zone, or
  // neither database reads it.
  const ownZone = (n: any) => bare(n)?.literal?.literal_type === 'string' &&
      !dateString(bare(n).literal);
  // TIMESTAMP(<string>, <zone>), since BigQuery takes no time zone name in a
  // TIMESTAMP literal.
  const inZone = (n: unknown) => {
    const tree = sqlExpressionTree(`TIMESTAMP(x, ${SPANNER_ZONE})`, 'BIGQUERY');
    return {timestamp: {...tree.timestamp, this: n}};
  };
  if (kind === 'function') {
    const name = String(value.name).toUpperCase();
    const args = value.args ?? [];
    if (ZONE_ARGS[name] === args.length ||
        (name === 'STRING' && args.length === 1 && spannerType(args[0]) === 'timestamp')) {
      return {function: {...value, args: [...args, zone()], no_parens: false}};
    }
  }
  if (kind === 'timestamp' && !value.zone && !ownZone(value.this)) {
    return {timestamp: {...value, zone: zone()}};
  }
  if (kind === 'literal' && value.literal_type === 'timestamp' && PLAIN_TIME.test(value.value)) {
    return inZone({literal: {...value, literal_type: 'string'}});
  }
  if (kind === 'extract' && !zoned(value.this) &&
      !['interval', 'date'].includes(spannerType(value.this)!)) {
    const tree = sqlExpressionTree(`EXTRACT(HOUR FROM x AT TIME ZONE ${SPANNER_ZONE})`, 'BIGQUERY');
    return {extract: {...value, this: {at_time_zone: {...tree.extract.this.at_time_zone, this: value.this}}}};
  }
  if ((kind === 'cast' || kind === 'safe_cast') && castType(value.to) === 'timestamp' &&
      dateString(bare(value.this)?.literal)) {
    return {[kind]: {...value, this: inZone(value.this)}};
  }
  return undefined;
}

// The BigQuery SQL for `tree`, a SPANNER text import translates, with
// Spanner's time zone written out, or an error when the engine cannot write
// it.
function spannerForBigQuery(engine: PolyglotEngine, tree: any): {sql: string}|{error: string} {
  // Each node is judged as the author wrote it, before its children change.
  const rewrite = (node: any): any => {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(rewrite);
    // The exact forms, such as the equalities of IN over an INTERVAL (see
    // exactForm), and Spanner's time zone.
    const exact = isNode(node) ? exactForm(node, 'spanner') : undefined;
    const zoned = (typeof exact === 'object' && exact) || (isNode(node) && spannerZone(node)) || node;
    return Object.fromEntries(Object.entries(zoned).map(([k, v]) => [k, rewrite(v)]));
  };
  // The engine reads BigQuery's TIMESTAMP as a timestamp without time zone,
  // which it writes as DATETIME, and writes DAYOFWEEK and DAYOFYEAR as DOW and
  // DOY. Each FORM_CALL becomes its form (see formSql).
  const result = mapTree(rewrite(tree), node => {
    if (node.data_type === 'timestamp') node.timezone = true;
    const part = node.extract && partName(node.extract.field);
    if (part === 'DAYOFWEEK' || part === 'DAYOFYEAR') node.extract.field = {Custom: part};
    return String(node.function?.name).toUpperCase() === FORM_CALL ? formSql(node.function.args) : undefined;
  });
  const problem = validateGoogleSqlTypes(result, googleSqlCaps('spanner'));
  if (problem) return {error: `kcmd does not translate ${problem}`};
  const written = engine.generate([result], 'bigquery');
  if (!written.success || written.sql?.length !== 1) {
    return {error: written.error ?? 'the translated SQL could not be written'};
  }
  return {sql: written.sql[0]};
}
