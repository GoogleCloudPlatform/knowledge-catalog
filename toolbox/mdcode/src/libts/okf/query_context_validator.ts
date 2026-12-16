// Shared validation for Knowledge Catalog query context entries
// (`query-template`, `query-facet`, `value-search`).
//
// Aligns with Crema's `validate_context_set` (GoogleCloudPlatform/db-context-enrichment
// `common/context_validator.py`) and the lightweight Day-1 upload checks from the
// Context Management Facade (b/595062819 Layers 1 & 3).
//
// Intentionally deferred (expensive to maintain in Node.js; enforced server-side):
// - Per-dialect static SQL/GQL/MQL AST/grammar parsing across 7 engines (Layer 2).
// - Full 100+ PostgreSQL/extension pg_proc forbidden-function blocklist mirror.

import * as dataplex from '../gcp/dataplex';
import {
  QUERY_FACET_ASPECT_KEY,
  QUERY_TEMPLATE_ASPECT_KEY,
  VALUE_SEARCH_ASPECT_KEY,
} from './catalog_residue';
import {VALID_QUERY_TEMPLATE_PARAM_TYPES} from './concept_to_entry';

export type QueryContextKind = 'query-template' | 'query-facet' | 'value-search';

export interface QueryContextValidationIssue {
  entryId: string;
  kind: QueryContextKind;
  field?: string;
  message: string;
}

export const VALID_SOURCE_TYPES = new Set([
  'BIGQUERY',
  'SPANNER',
  'ALLOYDB',
  'CLOUD_SQL',
  'LOOKER',
  'FIRESTORE',
  'BIGTABLE',
]);

export const VALID_SOURCE_DIALECTS = new Set([
  'GOOGLE_SQL',
  'POSTGRESQL',
  'MYSQL',
  'LOOKER_QUERY',
  'SQL_SERVER',
  'FIRESTORE_MQL',
  'GQL',
]);

const ALLOWED_DIALECTS_BY_SOURCE: Record<string, ReadonlySet<string>> = {
  BIGQUERY: new Set(['GOOGLE_SQL']),
  BIGTABLE: new Set(['GOOGLE_SQL']),
  ALLOYDB: new Set(['POSTGRESQL']),
  LOOKER: new Set(['LOOKER_QUERY']),
  FIRESTORE: new Set(['FIRESTORE_MQL']),
  SPANNER: new Set(['GOOGLE_SQL', 'POSTGRESQL', 'GQL']),
  CLOUD_SQL: new Set(['POSTGRESQL', 'MYSQL', 'SQL_SERVER']),
};

const MULTI_DIALECT_SOURCES = new Set(['SPANNER', 'CLOUD_SQL']);

const DEFAULT_DIALECT_BY_SOURCE: Record<string, string> = {
  BIGQUERY: 'GOOGLE_SQL',
  BIGTABLE: 'GOOGLE_SQL',
  ALLOYDB: 'POSTGRESQL',
  LOOKER: 'LOOKER_QUERY',
  FIRESTORE: 'FIRESTORE_MQL',
};

const READ_ONLY_SQL_START_RE = /^\s*\(*\s*(SELECT|WITH|VALUES|GRAPH|FROM|TABLE)\b/i;

// High-signal write/DDL/DML guards (Layer 1) that avoid false-positives on
// ordinary column names like `created_at` or `status_update`.
const FORBIDDEN_SQL_STMT_RE =
  /\b(INSERT\s+INTO|UPDATE\s+[^\s;]+\s+SET|DELETE\s+FROM|DROP\s+(?:TABLE|VIEW|INDEX|DATABASE|SCHEMA|FUNCTION|PROCEDURE|TRIGGER|GRAPH|MODEL)|CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(?:TABLE|VIEW|INDEX|DATABASE|SCHEMA|FUNCTION|PROCEDURE|TRIGGER|GRAPH|MODEL)|ALTER\s+(?:TABLE|VIEW|INDEX|DATABASE|SCHEMA|SYSTEM|ROLE|USER)|TRUNCATE\s+(?:TABLE\s+)?\w|MERGE\s+INTO|GRANT\s+|REVOKE\s+|COPY\s+\w|CALL\s+\w)/i;

const SELECT_INTO_RE = /\bSELECT\b[\s\S]*?\bINTO\s+(?:TEMP(?:ORARY)?\s+)?(?:UNLOGGED\s+)?(?:TABLE\s+)?[A-Za-z_"`]/i;

const FORBIDDEN_ALLOYDB_PSV_RE = /\bexecute_parameterized_query\s*\(/i;

const FORBIDDEN_MQL_STAGE_RE =
  /\$(?:out|merge|changeStream|indexStats|collStats|listSearchIndexes)\b/;

const QUOTED_PLACEHOLDER_RE = /'(?:\$\d+|\?|\$value|@[A-Za-z_]\w*)'/;

const NUMBERED_PARAM_RE = /\$(\d+)\b/g;
const NAMED_PARAM_RE = /(?<![@\w])@([A-Za-z_]\w*)/g;
const VALUE_PARAM_RE = /\$value\b/;

const ARRAY_DATA_TYPE_RE = /^\s*ARRAY\s*<|\[\s*\]\s*$/i;

function nonBlank(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function entryIdFromName(name: string): string {
  return name.split('/entries/')[1] ?? name;
}

function queryContextKindOf(entryType?: string): QueryContextKind | undefined {
  if (entryType?.endsWith('/entryTypes/query-template')) return 'query-template';
  if (entryType?.endsWith('/entryTypes/query-facet')) return 'query-facet';
  if (entryType?.endsWith('/entryTypes/value-search')) return 'value-search';
  return undefined;
}

function findAspectData(
  entry: dataplex.Entry,
  kind: QueryContextKind,
): Record<string, unknown> | undefined {
  const aspects = entry.aspects ?? {};
  const prodKey =
    kind === 'query-template'
      ? QUERY_TEMPLATE_ASPECT_KEY
      : kind === 'query-facet'
        ? QUERY_FACET_ASPECT_KEY
        : VALUE_SEARCH_ASPECT_KEY;
  if (aspects[prodKey]?.data) {
    return aspects[prodKey].data as Record<string, unknown>;
  }
  const suffix = `.global.${kind}`;
  for (const [k, v] of Object.entries(aspects)) {
    if (k.endsWith(suffix) && v?.data) {
      return v.data as Record<string, unknown>;
    }
  }
  return undefined;
}

/**
 * Strips SQL comments (`-- ...`, `/* ... *\/`, and optionally `# ...`) while
 * keeping string literals intact.
 */
export function stripSqlComments(sql: string, allowHashComment = false): string {
  const out: string[] = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out.push(ch);
      i++;
      while (i < n) {
        const c = sql[i];
        out.push(c);
        if (c === '\\' && i + 1 < n) {
          out.push(sql[i + 1]);
          i += 2;
          continue;
        }
        if (c === quote) {
          if (i + 1 < n && sql[i + 1] === quote) {
            out.push(sql[i + 1]);
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '-' && i + 1 < n && sql[i + 1] === '-') {
      out.push(' ');
      i += 2;
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    if (allowHashComment && ch === '#') {
      out.push(' ');
      i++;
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && i + 1 < n && sql[i + 1] === '*') {
      out.push(' ');
      i += 2;
      while (i + 1 < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i = i + 1 < n ? i + 2 : n;
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join('');
}

/**
 * Strips SQL comments and string literals so placeholder and keyword scans
 * ignore text inside comments and quoted literals.
 *
 * When `preserveQuotedParams` is true (Firestore MQL), a standalone quoted
 * literal whose full content is `$N` (e.g. `'$1'` or `"$1"`) is preserved as
 * `$N`, matching Crema's `context_validator.py:49-65`.
 */
export function stripSqlCommentsAndStrings(
  sql: string,
  opts: {preserveQuotedParams?: boolean; allowHashComment?: boolean} = {},
): string {
  const {preserveQuotedParams = false, allowHashComment = false} = opts;
  const out: string[] = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i + 1;
      i++;
      while (i < n) {
        if (sql[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (sql[i] === quote) {
          if (i + 1 < n && sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          const inner = sql.slice(start, i);
          if (preserveQuotedParams && /^\$\d+$/.test(inner)) {
            out.push(' ', inner, ' ');
          } else {
            out.push(' ');
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '-' && i + 1 < n && sql[i + 1] === '-') {
      out.push(' ');
      i += 2;
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    if (allowHashComment && ch === '#') {
      out.push(' ');
      i++;
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && i + 1 < n && sql[i + 1] === '*') {
      out.push(' ');
      i += 2;
      while (i + 1 < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i = i + 1 < n ? i + 2 : n;
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join('');
}

interface ExtractedPlaceholders {
  numbered: Set<number>;
  named: Set<string>;
  qmarks: number;
}

function extractPlaceholders(
  text: string,
  opts: {
    isSql: boolean;
    preserveQuotedParams?: boolean;
    allowHashComment?: boolean;
  },
): ExtractedPlaceholders {
  const cleaned = opts.isSql
    ? stripSqlCommentsAndStrings(text, {
        preserveQuotedParams: opts.preserveQuotedParams,
        allowHashComment: opts.allowHashComment,
      })
    : text;

  const numbered = new Set<number>();
  for (const m of cleaned.matchAll(NUMBERED_PARAM_RE)) {
    numbered.add(Number(m[1]));
  }

  const named = new Set<string>();
  for (const m of cleaned.matchAll(NAMED_PARAM_RE)) {
    named.add(m[1]);
  }

  // Count `?` excluding PostgreSQL JSONB operators `?|`, `?&` (Crema L26).
  // For natural-language intent, ignore a trailing question mark (Crema L380-383).
  const qTarget = opts.isSql ? cleaned : cleaned.replace(/\?\s*$/, '');
  let qmarks = 0;
  for (let i = 0; i < qTarget.length; i++) {
    if (qTarget[i] === '?') {
      const next = qTarget[i + 1];
      if (opts.isSql && (next === '|' || next === '&')) continue;
      qmarks++;
    }
  }

  return {numbered, named, qmarks};
}

function setsEqual<T>(a: Set<T>, b: Set<T>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function validateSourceUri(
  uri: string,
  sourceType: string,
  effectiveDialect?: string,
): string | undefined {
  switch (sourceType) {
    case 'BIGQUERY':
      return /^\/\/bigquery\.googleapis\.com\/projects\/[^/]+\/datasets\/[^/]+\/tables\/[^/]+$/.test(
        uri,
      )
        ? undefined
        : 'expected //bigquery.googleapis.com/projects/{p}/datasets/{d}/tables/{t}';
    case 'SPANNER':
      return /^\/\/spanner\.googleapis\.com\/projects\/[^/]+\/instances\/[^/]+\/databases\/[^/]+\/(tables|graphs)\/[^/]+$/.test(
        uri,
      )
        ? undefined
        : 'expected //spanner.googleapis.com/projects/{p}/instances/{i}/databases/{d}/tables/{t} (or /graphs/{g})';
    case 'ALLOYDB':
      return /^\/\/alloydb\.googleapis\.com\/projects\/[^/]+\/locations\/[^/]+\/clusters\/[^/]+\/databases\/[^/]+\/schemas\/[^/]+\/tables\/[^/]+$/.test(
        uri,
      )
        ? undefined
        : 'expected //alloydb.googleapis.com/projects/{p}/locations/{l}/clusters/{c}/databases/{d}/schemas/{s}/tables/{t} (no /instances/{i})';
    case 'CLOUD_SQL':
      if (effectiveDialect === 'MYSQL') {
        return /^\/\/cloudsql\.googleapis\.com\/projects\/[^/]+\/locations\/[^/]+\/instances\/[^/]+\/databases\/[^/]+\/tables\/[^/]+$/.test(
          uri,
        )
          ? undefined
          : 'expected //cloudsql.googleapis.com/projects/{p}/locations/{l}/instances/{i}/databases/{d}/tables/{t}';
      }
      if (effectiveDialect === 'POSTGRESQL') {
        return /^\/\/cloudsql\.googleapis\.com\/projects\/[^/]+\/locations\/[^/]+\/instances\/[^/]+\/databases\/[^/]+\/schemas\/[^/]+\/tables\/[^/]+$/.test(
          uri,
        )
          ? undefined
          : 'expected //cloudsql.googleapis.com/projects/{p}/locations/{l}/instances/{i}/databases/{d}/schemas/{s}/tables/{t}';
      }
      return /^\/\/cloudsql\.googleapis\.com\/projects\/[^/]+\/locations\/[^/]+\/instances\/[^/]+\/databases\/[^/]+\/(schemas\/[^/]+\/)?tables\/[^/]+$/.test(
        uri,
      )
        ? undefined
        : 'expected //cloudsql.googleapis.com/projects/{p}/locations/{l}/instances/{i}/databases/{d}/[schemas/{s}/]tables/{t}';
    case 'BIGTABLE':
      return /^\/\/bigtable\.googleapis\.com\/projects\/[^/]+\/instances\/[^/]+\/tables\/[^/]+$/.test(
        uri,
      )
        ? undefined
        : 'expected //bigtable.googleapis.com/projects/{p}/instances/{i}/tables/{t}';
    case 'FIRESTORE':
      return /^\/\/firestore\.googleapis\.com\/projects\/[^/]+\/databases\/[^/]+\/collectionGroups\/[^/]+$/.test(
        uri,
      )
        ? undefined
        : 'expected //firestore.googleapis.com/projects/{p}/databases/{d}/collectionGroups/{c}';
    case 'LOOKER':
      return uri.startsWith('//')
        ? undefined
        : 'expected canonical AIP-122 URI starting with //';
    default:
      return undefined;
  }
}

function validateReadOnly(
  sql: string,
  kind: QueryContextKind,
  sourceType: string,
  effectiveDialect: string | undefined,
  allowHashComment: boolean,
  entryId: string,
  field: string,
  issues: QueryContextValidationIssue[],
): void {
  if (sourceType === 'LOOKER' || effectiveDialect === 'LOOKER_QUERY') return;

  if (sourceType === 'FIRESTORE' || effectiveDialect === 'FIRESTORE_MQL') {
    const noComments = stripSqlComments(sql, false);
    const badStage = noComments.match(FORBIDDEN_MQL_STAGE_RE);
    if (badStage) {
      issues.push({
        entryId,
        kind,
        field,
        message: `mutating or admin Firestore MQL stage '${badStage[0]}' is forbidden`,
      });
    }
    return;
  }

  const stripped = stripSqlCommentsAndStrings(sql, {allowHashComment}).trim();
  const withoutTrailingSemi = stripped.replace(/;\s*$/, '');
  if (withoutTrailingSemi.includes(';')) {
    issues.push({
      entryId,
      kind,
      field,
      message: 'multi-statement SQL (embedded `;`) is forbidden',
    });
  }
  if (kind !== 'query-facet' && stripped && !READ_ONLY_SQL_START_RE.test(stripped)) {
    issues.push({
      entryId,
      kind,
      field,
      message:
        'query must be a read-only statement starting with SELECT, WITH, VALUES, GRAPH, FROM, or TABLE',
    });
  }
  const forbiddenStmt = stripped.match(FORBIDDEN_SQL_STMT_RE);
  if (forbiddenStmt) {
    issues.push({
      entryId,
      kind,
      field,
      message: `DDL/DML statement '${forbiddenStmt[1]}' is forbidden in read-only query context`,
    });
  }
  if (SELECT_INTO_RE.test(stripped)) {
    issues.push({
      entryId,
      kind,
      field,
      message: 'SELECT INTO is forbidden in read-only query context',
    });
  }
  if (FORBIDDEN_ALLOYDB_PSV_RE.test(stripped)) {
    issues.push({
      entryId,
      kind,
      field,
      message:
        'calling execute_parameterized_query directly is forbidden; query parameterized views directly instead',
    });
  }
}

function validateParametersAndPlaceholders(
  entryId: string,
  kind: 'query-template' | 'query-facet',
  sql: string,
  sqlField: string,
  intent: string,
  concreteFields: Array<{field: string; value: string | undefined}>,
  rawParams: unknown,
  sourceType: string,
  effectiveDialect: string | undefined,
  issues: QueryContextValidationIssue[],
): void {
  const isMql =
    sourceType === 'FIRESTORE' || effectiveDialect === 'FIRESTORE_MQL';
  const allowHashComment =
    effectiveDialect === 'GOOGLE_SQL' || effectiveDialect === 'MYSQL';

  const commentStripped = stripSqlComments(sql, allowHashComment);
  if (VALUE_PARAM_RE.test(commentStripped)) {
    issues.push({
      entryId,
      kind,
      field: sqlField,
      message: '$value placeholder is only valid in value-search queries',
    });
  }
  if (!isMql && QUOTED_PLACEHOLDER_RE.test(commentStripped)) {
    issues.push({
      entryId,
      kind,
      field: sqlField,
      message:
        'placeholder appears inside single quotes (e.g. \'$1\'); write placeholders unquoted so they bind as parameters rather than string literals',
    });
  }

  const sqlPh = extractPlaceholders(sql, {
    isSql: true,
    preserveQuotedParams: isMql,
    allowHashComment,
  });
  const intentPh = extractPlaceholders(intent, {isSql: false});

  const usedStyles: string[] = [];
  if (sqlPh.numbered.size > 0) usedStyles.push('$N');
  if (sqlPh.named.size > 0) usedStyles.push('@param');
  if (sqlPh.qmarks > 0) usedStyles.push('?');
  if (usedStyles.length > 1) {
    issues.push({
      entryId,
      kind,
      field: sqlField,
      message: `cannot mix placeholder styles (${usedStyles.join(' and ')}) in the same ${sqlField}`,
    });
  }

  // Contiguous $1..$k check (Crema L505-517)
  if (sqlPh.numbered.size > 0) {
    const sorted = [...sqlPh.numbered].sort((a, b) => a - b);
    const expected = Array.from({length: sorted.length}, (_, i) => i + 1);
    if (sorted.join(',') !== expected.join(',')) {
      issues.push({
        entryId,
        kind,
        field: sqlField,
        message: `numbered placeholders must run contiguously from $1 to $${sorted.length} (found ${sorted.map((n) => `$${n}`).join(', ')})`,
      });
    }
  }

  // Dialect placeholder policy (b/595062819 Layer 3)
  if (usedStyles.length === 1 && effectiveDialect) {
    const style = usedStyles[0];
    if (
      (effectiveDialect === 'GOOGLE_SQL' || effectiveDialect === 'GQL') &&
      style !== '@param'
    ) {
      issues.push({
        entryId,
        kind,
        field: sqlField,
        message: `${effectiveDialect} requires named @param placeholders (found ${style})`,
      });
    } else if (
      (effectiveDialect === 'POSTGRESQL' ||
        effectiveDialect === 'FIRESTORE_MQL') &&
      style !== '$N'
    ) {
      issues.push({
        entryId,
        kind,
        field: sqlField,
        message: `${effectiveDialect} requires positional $1..$N placeholders (found ${style})`,
      });
    } else if (effectiveDialect === 'MYSQL' && style !== '?') {
      issues.push({
        entryId,
        kind,
        field: sqlField,
        message: `MYSQL requires positional ? placeholders (found ${style})`,
      });
    }
  }

  // Cross-field SQL <-> intent parity (Crema L447-496 + b/595062819 Layer 3)
  const sqlNamedLower = new Set([...sqlPh.named].map((n) => n.toLowerCase()));
  const intentNamedLower = new Set(
    [...intentPh.named].map((n) => n.toLowerCase()),
  );
  let parityOk = true;
  if (sqlPh.numbered.size > 0) {
    parityOk =
      setsEqual(sqlPh.numbered, intentPh.numbered) &&
      intentPh.named.size === 0 &&
      intentPh.qmarks === 0;
  } else if (sqlPh.named.size > 0) {
    parityOk =
      setsEqual(sqlNamedLower, intentNamedLower) &&
      intentPh.numbered.size === 0 &&
      intentPh.qmarks === 0;
  } else if (sqlPh.qmarks > 0) {
    parityOk =
      intentPh.qmarks === sqlPh.qmarks &&
      intentPh.numbered.size === 0 &&
      intentPh.named.size === 0;
  } else {
    parityOk =
      intentPh.numbered.size === 0 &&
      intentPh.named.size === 0 &&
      intentPh.qmarks === 0;
  }
  if (!parityOk) {
    issues.push({
      entryId,
      kind,
      field: 'intent',
      message: `placeholders in intent do not match placeholders in ${sqlField}`,
    });
  }

  // Concrete text fields (nlQuery, exampleIntent, description/manifest) must hold zero placeholders
  for (const {field, value} of concreteFields) {
    if (!value) continue;
    const ph = extractPlaceholders(value, {isSql: false});
    if (
      ph.numbered.size > 0 ||
      ph.named.size > 0 ||
      VALUE_PARAM_RE.test(value)
    ) {
      issues.push({
        entryId,
        kind,
        field,
        message: `${field} must not contain parameter placeholders`,
      });
    }
  }

  // Parameters validation & bidirectional parity with placeholders
  const params = Array.isArray(rawParams) ? rawParams : [];
  if (rawParams !== undefined && !Array.isArray(rawParams)) {
    issues.push({
      entryId,
      kind,
      field: 'parameters',
      message: 'parameters must be an array',
    });
  }

  const expectedCount =
    sqlPh.numbered.size > 0
      ? sqlPh.numbered.size
      : sqlPh.named.size > 0
        ? sqlPh.named.size
        : sqlPh.qmarks;
  if (params.length !== expectedCount) {
    issues.push({
      entryId,
      kind,
      field: 'parameters',
      message: `${sqlField} has ${expectedCount} placeholder(s) but parameters declares ${params.length}`,
    });
  }

  const isSingleNamed = usedStyles.length === 1 && sqlPh.named.size > 0;
  const isSingleNumbered = usedStyles.length === 1 && sqlPh.numbered.size > 0;
  const declaredNamed = new Set<string>();
  const declaredNumbers = new Set<number>();
  let missingNameCount = 0;
  let invalidNumberedNameCount = 0;
  params.forEach((rawParam, idx) => {
    const p =
      rawParam && typeof rawParam === 'object' && !Array.isArray(rawParam)
        ? (rawParam as Record<string, unknown>)
        : undefined;
    if (!p) {
      missingNameCount++;
      issues.push({
        entryId,
        kind,
        field: `parameters[${idx}]`,
        message: 'parameter entry must be a mapping',
      });
      return;
    }
    const name = nonBlank(p['name']);
    if (!name) {
      missingNameCount++;
      issues.push({
        entryId,
        kind,
        field: `parameters[${idx}].name`,
        message: 'parameter name is required',
      });
    } else if (isSingleNamed) {
      const normalized = name.trim().replace(/^@/, '').toLowerCase();
      if (declaredNamed.has(normalized)) {
        issues.push({
          entryId,
          kind,
          field: `parameters[${idx}].name`,
          message: `duplicate parameter name '${name}' (normalizes to '${normalized}')`,
        });
      } else {
        declaredNamed.add(normalized);
      }
    } else if (isSingleNumbered) {
      const rawNum = name.trim().replace(/^\$/, '');
      if (!/^[1-9]\d*$/.test(rawNum)) {
        invalidNumberedNameCount++;
        issues.push({
          entryId,
          kind,
          field: `parameters[${idx}].name`,
          message: `parameter name '${name}' must match a numbered placeholder (e.g. '$1' or '1') for $N placeholders`,
        });
      } else {
        const num = Number(rawNum);
        if (declaredNumbers.has(num)) {
          issues.push({
            entryId,
            kind,
            field: `parameters[${idx}].name`,
            message: `duplicate numbered parameter name '${name}' (matches $${num})`,
          });
        } else {
          declaredNumbers.add(num);
        }
      }
    }
    const pType = nonBlank(p['type']);
    if (!pType || !VALID_QUERY_TEMPLATE_PARAM_TYPES.has(pType)) {
      issues.push({
        entryId,
        kind,
        field: `parameters[${idx}].type`,
        message: `parameter type must be one of ${[...VALID_QUERY_TEMPLATE_PARAM_TYPES].join(', ')}`,
      });
    }
    const sampleValues = p['sampleValues'];
    if (
      !Array.isArray(sampleValues) ||
      sampleValues.length === 0 ||
      !sampleValues.every((s) => nonBlank(s) !== undefined)
    ) {
      issues.push({
        entryId,
        kind,
        field: `parameters[${idx}].sampleValues`,
        message: 'sampleValues must be a non-empty array of non-empty strings',
      });
    } else {
      const dataType = nonBlank(p['dataType']);
      if (dataType && ARRAY_DATA_TYPE_RE.test(dataType)) {
        sampleValues.forEach((sv, sIdx) => {
          let isJsonArray = false;
          try {
            isJsonArray = Array.isArray(JSON.parse(String(sv)));
          } catch {
            isJsonArray = false;
          }
          if (!isJsonArray) {
            issues.push({
              entryId,
              kind,
              field: `parameters[${idx}].sampleValues[${sIdx}]`,
              message: `array dataType '${dataType}' requires sampleValues entries encoded as JSON arrays (e.g. '["a", "b"]')`,
            });
          }
        });
      }
    }
  });

  if (isSingleNamed && missingNameCount === 0) {
    if (!setsEqual(sqlNamedLower, declaredNamed)) {
      issues.push({
        entryId,
        kind,
        field: 'parameters',
        message: `named placeholders (${[...sqlNamedLower].sort().join(', ')}) do not match declared parameter names (${[...declaredNamed].sort().join(', ')})`,
      });
    }
  }
  if (
    isSingleNumbered &&
    missingNameCount === 0 &&
    invalidNumberedNameCount === 0
  ) {
    if (!setsEqual(sqlPh.numbered, declaredNumbers)) {
      issues.push({
        entryId,
        kind,
        field: 'parameters',
        message: `numbered placeholders (${[...sqlPh.numbered].sort((a, b) => a - b).map((n) => `$${n}`).join(', ')}) do not match declared parameter names (${[...declaredNumbers].sort((a, b) => a - b).map((n) => `$${n}`).join(', ')})`,
      });
    }
  }
}

function normalizeQueryForDedup(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Validates all query context entries (`query-template`, `query-facet`,
 * `value-search`) in a bundle. Non-query-context entries are ignored.
 */
export function validateQueryContextEntries(
  entries: readonly dataplex.Entry[],
): QueryContextValidationIssue[] {
  const issues: QueryContextValidationIssue[] = [];
  const seenQueryByKind = new Map<string, string>();
  const seenValueSearchKey = new Map<string, string>();

  for (const entry of entries) {
    const kind = queryContextKindOf(entry.entryType);
    if (!kind) continue;

    const entryId = entryIdFromName(entry.name);
    const data = findAspectData(entry, kind);
    if (!data) {
      issues.push({
        entryId,
        kind,
        message: `missing required '${kind}' aspect`,
      });
      continue;
    }

    // 1. Source type & source dialect checks
    const sourceType = nonBlank(data['sourceType']) ?? '';
    const sourceDialect = nonBlank(data['sourceDialect']);
    if (!VALID_SOURCE_TYPES.has(sourceType)) {
      issues.push({
        entryId,
        kind,
        field: 'sourceType',
        message: `sourceType '${sourceType}' is invalid; must be one of ${[...VALID_SOURCE_TYPES].join(', ')}`,
      });
    }
    let effectiveDialect: string | undefined = sourceDialect;
    if (sourceDialect) {
      if (!VALID_SOURCE_DIALECTS.has(sourceDialect)) {
        issues.push({
          entryId,
          kind,
          field: 'sourceDialect',
          message: `sourceDialect '${sourceDialect}' is invalid; must be one of ${[...VALID_SOURCE_DIALECTS].join(', ')}`,
        });
      } else if (
        VALID_SOURCE_TYPES.has(sourceType) &&
        !ALLOWED_DIALECTS_BY_SOURCE[sourceType]?.has(sourceDialect)
      ) {
        issues.push({
          entryId,
          kind,
          field: 'sourceDialect',
          message: `sourceDialect '${sourceDialect}' is not valid for sourceType '${sourceType}' (allowed: ${[...(ALLOWED_DIALECTS_BY_SOURCE[sourceType] ?? [])].join(', ')})`,
        });
      }
    } else if (MULTI_DIALECT_SOURCES.has(sourceType)) {
      issues.push({
        entryId,
        kind,
        field: 'sourceDialect',
        message: `sourceDialect is required for multi-dialect sourceType '${sourceType}' (allowed: ${[...(ALLOWED_DIALECTS_BY_SOURCE[sourceType] ?? [])].join(', ')})`,
      });
    } else if (sourceType in DEFAULT_DIALECT_BY_SOURCE) {
      effectiveDialect = DEFAULT_DIALECT_BY_SOURCE[sourceType];
    }

    // 2. Canonical sources[] URI validation (b/595062819 Layer 3)
    const sources = data['sources'];
    if (sources !== undefined) {
      if (!Array.isArray(sources)) {
        issues.push({
          entryId,
          kind,
          field: 'sources',
          message: 'sources must be an array of canonical resource URIs',
        });
      } else if (VALID_SOURCE_TYPES.has(sourceType)) {
        sources.forEach((rawUri, idx) => {
          const uri = nonBlank(rawUri);
          if (!uri) {
            issues.push({
              entryId,
              kind,
              field: `sources[${idx}]`,
              message: 'source URI must be a non-empty string',
            });
            return;
          }
          const err = validateSourceUri(uri, sourceType, effectiveDialect);
          if (err) {
            issues.push({
              entryId,
              kind,
              field: `sources[${idx}]`,
              message: `invalid source URI '${uri}': ${err}`,
            });
          }
        });
      }
    }

    // 3. Description / manifest required on all three constructs
    const description = nonBlank(entry.entrySource?.description);
    if (!description) {
      issues.push({
        entryId,
        kind,
        field: 'description',
        message:
          kind === 'value-search'
            ? 'description is required'
            : 'description (manifest) is required',
      });
    }

    const allowHashComment =
      effectiveDialect === 'GOOGLE_SQL' || effectiveDialect === 'MYSQL';

    // 4. Kind-specific checks + dedup
    if (kind === 'query-template') {
      const query = nonBlank(data['query']) ?? '';
      const nlQuery = nonBlank(data['nlQuery']) ?? '';
      const intent = nonBlank(data['intent']) ?? '';
      if (!query) {
        issues.push({entryId, kind, field: 'query', message: 'query is required'});
      }
      if (!nlQuery) {
        issues.push({entryId, kind, field: 'nlQuery', message: 'nlQuery is required'});
      }
      if (!intent) {
        issues.push({entryId, kind, field: 'intent', message: 'intent is required'});
      }
      if (query) {
        validateReadOnly(
          query,
          kind,
          sourceType,
          effectiveDialect,
          allowHashComment,
          entryId,
          'query',
          issues,
        );
        validateParametersAndPlaceholders(
          entryId,
          kind,
          query,
          'query',
          intent,
          [
            {field: 'nlQuery', value: nlQuery},
            {field: 'description', value: description},
          ],
          data['parameters'],
          sourceType,
          effectiveDialect,
          issues,
        );
        const dedupKey = `${kind}:${normalizeQueryForDedup(query)}`;
        const prev = seenQueryByKind.get(dedupKey);
        if (prev) {
          issues.push({
            entryId,
            kind,
            field: 'query',
            message: `duplicate query-template query (matches '${prev}')`,
          });
        } else {
          seenQueryByKind.set(dedupKey, entryId);
        }
      }
    } else if (kind === 'query-facet') {
      const snippet = nonBlank(data['querySnippet']) ?? '';
      const intent = nonBlank(data['intent']) ?? '';
      const exampleIntent = nonBlank(data['exampleIntent']);
      if (!snippet) {
        issues.push({
          entryId,
          kind,
          field: 'querySnippet',
          message: 'querySnippet is required',
        });
      }
      if (!intent) {
        issues.push({entryId, kind, field: 'intent', message: 'intent is required'});
      }
      if (snippet) {
        validateReadOnly(
          snippet,
          kind,
          sourceType,
          effectiveDialect,
          allowHashComment,
          entryId,
          'querySnippet',
          issues,
        );
        validateParametersAndPlaceholders(
          entryId,
          kind,
          snippet,
          'querySnippet',
          intent,
          [
            {field: 'exampleIntent', value: exampleIntent},
            {field: 'description', value: description},
          ],
          data['parameters'],
          sourceType,
          effectiveDialect,
          issues,
        );
        const dedupKey = `${kind}:${normalizeQueryForDedup(snippet)}`;
        const prev = seenQueryByKind.get(dedupKey);
        if (prev) {
          issues.push({
            entryId,
            kind,
            field: 'querySnippet',
            message: `duplicate query-facet querySnippet (matches '${prev}')`,
          });
        } else {
          seenQueryByKind.set(dedupKey, entryId);
        }
      }
    } else {
      const query = nonBlank(data['query']) ?? '';
      const conceptType = nonBlank(data['conceptType']);
      const targets = data['targets'];
      if (!query) {
        issues.push({entryId, kind, field: 'query', message: 'query is required'});
      }
      if (!conceptType) {
        issues.push({
          entryId,
          kind,
          field: 'conceptType',
          message: 'conceptType is required',
        });
      }
      if (
        !Array.isArray(targets) ||
        targets.length === 0 ||
        !targets.every((t) => nonBlank(t) !== undefined)
      ) {
        issues.push({
          entryId,
          kind,
          field: 'targets',
          message: 'targets must be a non-empty array of strings',
        });
      }
      if (query) {
        validateReadOnly(
          query,
          kind,
          sourceType,
          effectiveDialect,
          allowHashComment,
          entryId,
          'query',
          issues,
        );
        const commentStripped = stripSqlComments(query, allowHashComment);
        if (!VALUE_PARAM_RE.test(commentStripped)) {
          issues.push({
            entryId,
            kind,
            field: 'query',
            message: 'value-search query must reference the $value placeholder',
          });
        }
        const withoutValue = query.replace(/\$value\b/g, '__value__');
        const isMql =
          sourceType === 'FIRESTORE' || effectiveDialect === 'FIRESTORE_MQL';
        const extraPh = extractPlaceholders(withoutValue, {
          isSql: true,
          preserveQuotedParams: isMql,
          allowHashComment,
        });
        if (
          extraPh.numbered.size > 0 ||
          extraPh.named.size > 0 ||
          extraPh.qmarks > 0
        ) {
          issues.push({
            entryId,
            kind,
            field: 'query',
            message:
              'value-search query must use $value only (no $N, @param, or ? placeholders)',
          });
        }
        const normQuery = normalizeQueryForDedup(query);
        const qKey = `${kind}:${normQuery}`;
        const prevQ = seenQueryByKind.get(qKey);
        if (prevQ) {
          issues.push({
            entryId,
            kind,
            field: 'query',
            message: `duplicate value-search query (matches '${prevQ}')`,
          });
        } else {
          seenQueryByKind.set(qKey, entryId);
        }
        if (conceptType) {
          const vsKey = `${conceptType.trim().toLowerCase()}::${normQuery}`;
          const prevVs = seenValueSearchKey.get(vsKey);
          if (prevVs && prevVs !== prevQ) {
            issues.push({
              entryId,
              kind,
              field: 'conceptType',
              message: `duplicate value-search (conceptType, query) pair (matches '${prevVs}')`,
            });
          } else if (!prevVs) {
            seenValueSearchKey.set(vsKey, entryId);
          }
        }
      }
    }
  }

  return issues;
}

export function formatQueryContextIssues(
  issues: readonly QueryContextValidationIssue[],
): string {
  const lines = issues.map((i) => {
    const loc = i.field ? `${i.entryId} (${i.field})` : i.entryId;
    return `  - ${loc}: ${i.message}`;
  });
  return (
    `Query context validation failed with ${issues.length} issue(s):\n` +
    lines.join('\n')
  );
}
