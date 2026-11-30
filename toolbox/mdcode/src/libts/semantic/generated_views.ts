// Views a graph push generates next to the property graph (K2 / K3, proposed).
//
// A BigQuery graph element table must be a table or view whose KEY and
// SOURCE / DESTINATION KEY name columns. Two proposed constructs have no such
// table in the model, so the BigQuery leg generates one and deploys it before
// the graph that reads it:
//
//   - a vocabulary entity (ir.Entity.members, see vocabulary.ts) becomes a
//     `vocab_<entity>` view over its members, and each edge INTO a vocabulary
//     an `edge_<relationship>` view that matches the code case-insensitively;
//   - a derived relationship (ir.Relationship.via, see
//     derived_relationships.ts) becomes an `edge_<relationship>` view that
//     materializes its (source key, destination key) pairs over the chain.
//
// This module holds what both share: the generated-view record, the naming
// and qualification rules, and the small SQL helpers the view bodies use. It
// imports nothing from bigquery.ts, which consumes it.

import {Entity, expressionForDialect} from './ir';
import {sqlWithoutComments, stripQualifier} from './sql_expr_utils';
import {isSimpleIdentifier, quoteIfReserved} from './sql_identifiers';

/** A view the BigQuery leg deploys before the graph that reads it. */
export interface GeneratedView {
  // The view's table name (no project / dataset), e.g. `vocab_order_status`.
  name: string;
  // The reference the graph DDL uses: `project.dataset.name` when the target
  // is known, otherwise as much of it as is.
  ref: string;
  // What the view backs: an entity's node table (a node view, see
  // node_views.ts), a vocabulary node table, or an edge table (a vocabulary
  // join, a resolved foreign key, or a derived relationship).
  kind: 'node'|'vocabulary'|'edge';
  // The `CREATE OR REPLACE VIEW` statement (no trailing semicolon).
  ddl: string;
  // The model element the view realizes (entity or relationship name), so a
  // deploy failure can name it. Set on node views and resolved edges.
  element?: string;
}

/** Where generated views are created: the graph's own project and dataset. */
export interface ViewTarget {
  project?: string;
  dataset?: string;
}

/**
 * camelCase / PascalCase -> snake_case, the default-binding rule used across
 * kcmd projects (`OrderStatus` -> `order_status`, `HTTPServer` ->
 * `http_server`).
 */
export function snakeCase(name: string): string {
  return name.replace(/(?<=[a-z0-9])([A-Z])/g, '_$1')
      .replace(/(?<=[A-Z])([A-Z][a-z])/g, '_$1')
      .toLowerCase();
}

/** The name of the view that backs a generated edge table. */
export function edgeViewName(relationship: string): string {
  return `edge_${snakeCase(relationship)}`;
}

/** Qualifies a generated view's name with the graph's project / dataset. */
export function viewRef(name: string, target: ViewTarget): string {
  const parts = [target.dataset ? target.project : undefined, target.dataset,
                 name].filter((p): p is string => !!p);
  return parts.join('.');
}

/** The last dotted segment of a table reference (its table name). */
export function tableName(ref: string): string {
  const parts = ref.replace(/`/g, '').trim().split('.');
  return parts[parts.length - 1];
}

/**
 * Strict BigQuery backtick-quoted identifier helper. Escapes backslashes,
 * backticks, and control whitespace so untrusted names (including a trailing
 * `\`) can never break out of backtick quoting.
 */
export function bqIdent(part: string): string {
  const escaped = part.replace(/\\/g, '\\\\')
                      .replace(/`/g, '\\`')
                      .replace(/\n/g, '\\n')
                      .replace(/\r/g, '\\r')
                      .replace(/\t/g, '\\t');
  return `\`${escaped}\``;
}

/**
 * Parses a BigQuery table or view reference (`project.dataset.table`,
 * `dataset.table`, or `table`, with optional backtick quoting per segment or
 * around the whole reference) into its unquoted path parts, or returns
 * `undefined` when the string is not a valid table reference (e.g. contains
 * unquoted whitespace or raw subquery SQL).
 */
export function parseBigQueryTableRef(ref: string): string[]|undefined {
  const s = ref.trim();
  if (!s) return undefined;
  const parts: string[] = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === '`') {
      let val = '';
      i++;
      let closed = false;
      while (i < s.length) {
        if (s[i] === '\\' && i + 1 < s.length) {
          val += s[i + 1];
          i += 2;
          continue;
        }
        if (s[i] === '`') {
          i++;
          closed = true;
          break;
        }
        val += s[i++];
      }
      if (!closed || !val) return undefined;
      // A single backticked `project.dataset.table` expands to its 3 segments
      // when each segment is a plain identifier.
      if (parts.length === 0 && i === s.length && val.includes('.')) {
        const split = val.split('.');
        if (split.length <= 3 && split.every(p => p.length > 0 && !/[\s;()'"]/.test(p))) {
          return split;
        }
      }
      parts.push(val);
    } else {
      let j = i;
      while (j < s.length && s[j] !== '.') {
        // Unquoted segment may not hold whitespace, quotes, backticks,
        // semicolons, parentheses, or backslashes.
        if (/[\s`'"();\\]/.test(s[j])) return undefined;
        j++;
      }
      const seg = s.slice(i, j);
      if (!seg) return undefined;
      parts.push(seg);
      i = j;
    }
    if (i < s.length) {
      if (s[i] !== '.') return undefined;
      i++;
      if (i === s.length) return undefined;  // trailing dot
    }
  }
  return parts.length >= 1 && parts.length <= 3 ? parts : undefined;
}

/**
 * Formats a validated BigQuery table/view reference safely for SQL. Rejects
 * raw SQL subqueries or malformed references instead of interpolating them.
 */
export function bqTableRef(ref: string): string {
  const parts = parseBigQueryTableRef(ref);
  if (!parts) {
    throw new Error(`Invalid BigQuery table reference: '${ref}'`);
  }
  if (parts.every(p => /^[A-Za-z0-9_-]+$/.test(p))) {
    return `\`${parts.join('.')}\``;
  }
  return parts.map(bqIdent).join('.');
}

/**
 * The physical column a field of `entity` reads on BigQuery: its BIGQUERY /
 * ANSI_SQL expression with the entity qualifier stripped, or the field name
 * itself when it is unbound or not a declared field (already a raw column).
 * Never falls back to non-BigQuery vendor SQL (`importedExpression`).
 */
export function physicalColumnOf(entity: Entity, fieldName: string): string {
  const field = entity.fields.find(f => f.name === fieldName);
  const raw = field ? expressionForDialect(field, 'BIGQUERY') : undefined;
  const expr = raw === undefined ? undefined : sqlWithoutComments(raw);
  return expr !== undefined ? stripQualifier(expr, entity.name) : fieldName;
}

/**
 * A column read through a table alias: `alias.col` for a bare column
 * (backtick-quoted when reserved), the expression itself (parenthesized)
 * otherwise -- an expression names its own columns, so it cannot be prefixed.
 */
export function aliased(alias: string, column: string): string {
  return isSimpleIdentifier(column) && !/^(TRUE|FALSE|NULL)$/i.test(column) ?
      `${alias}.${quoteIfReserved(column)}` :
      `(${column})`;
}

/** A BigQuery string literal, or a typed NULL when the value is absent. */
export function sqlString(value: string|undefined): string {
  if (value === undefined) return 'CAST(NULL AS STRING)';
  const escaped = value.replace(/\\/g, '\\\\')
                      .replace(/'/g, '\\\'')
                      .replace(/\n/g, '\\n')
                      .replace(/\r/g, '\\r')
                      .replace(/\t/g, '\\t');
  return `'${escaped}'`;
}

/** A BigQuery INT64 literal, or a typed NULL when the value is absent. */
export function sqlInteger(value: number|undefined): string {
  return value === undefined || !Number.isInteger(value) ?
      'CAST(NULL AS INT64)' :
      String(value);
}

/** Folds whitespace runs to one space (for one-line view descriptions). */
export function oneLine(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}
