// `kcmd bind`, step 0: the catalog scan.
//
// Bind proposes a binding from what the warehouse holds: the base tables of
// the scanned datasets and their columns, read from INFORMATION_SCHEMA in ONE
// query whose single row carries the whole scan as JSON (the BigQuery client
// reads no further result pages, so a multi-row answer would be truncated).
//
// A scan is a pattern `project.dataset_glob` (`kc-demo-349204.ps_*`). The
// glob takes `*` and `?`. Datasets are then dropped by name: the deployment
// target's dataset (kcmd writes its node views and graph there, so its views
// mirror the raw tables and would shadow them), and any `--exclude` glob.
// Views are dropped too unless asked for, since a curated view is a binding
// someone already made, not a source.
//
// Pure: building the SQL and reading its answer. Running it is run.ts's job.

import {bqIdent} from '../generated_views';

/** One column of a scanned table. */
export interface ScanColumn {
  name: string;
  // The BigQuery data type as INFORMATION_SCHEMA spells it (STRING, INT64,
  // NUMERIC, TIMESTAMP, ARRAY<...>, ...).
  type: string;
  ordinal: number;
}

/** One scanned table (or view). */
export interface ScanTable {
  project: string;
  dataset: string;
  table: string;
  // INFORMATION_SCHEMA.TABLES.table_type: BASE TABLE, VIEW, ...
  kind: string;
  columns: ScanColumn[];
}

export interface CatalogScan {
  tables: ScanTable[];
}

export interface ScanPattern {
  project: string;
  datasetGlob: string;
}

/** `project.dataset_glob` (or `project:dataset_glob`), or why not. */
export function parseScanPattern(raw: string): ScanPattern|{error: string} {
  const s = String(raw ?? '').trim();
  const m = s.match(/^([a-z][a-z0-9.:-]*[a-z0-9])[.:]([A-Za-z0-9_*?]+)$/);
  if (!m) {
    return {
      error: `--scan must be <project>.<dataset glob>, e.g. my-project.ps_*; got '${s}'`,
    };
  }
  return {project: m[1], datasetGlob: m[2]};
}

/** A `*` / `?` glob as an anchored regular expression. */
export function globRegex(glob: string): RegExp {
  const body = glob.split('').map(ch => ch === '*' ? '.*' :
                                      ch === '?' ? '.' :
                                      ch.replace(/[.+^${}()|[\]\\]/g, '\\$&'))
                   .join('');
  return new RegExp(`^${body}$`);
}

const LOCATION_RE = /^(?:region-)?[a-z][a-z0-9-]*$/i;
const PROJECT_RE = /^[a-z](?:[a-z0-9.:-]*[a-z0-9])?$/i;
const EXACT_DATASET_RE = /^[A-Za-z0-9_]+$/;

/** Validates a BigQuery location flag before interpolating into INFORMATION_SCHEMA SQL. */
export function validateScanLocation(location: string): string {
  const s = String(location ?? '').trim();
  if (!LOCATION_RE.test(s)) {
    throw new Error(
        `invalid BigQuery --location '${location}': expected a region name such as 'US', 'EU', or 'us-central1'`);
  }
  return s;
}

function regionQualifier(location: string): string {
  const valid = validateScanLocation(location).toLowerCase();
  return valid.startsWith('region-') ? valid : `region-${valid}`;
}

/**
 * The scan query: one row per table of the matching datasets with its columns
 * in ordinal order as JSON in column `c` (avoiding BigQuery's 10 MB single-cell
 * limit on large catalogs).
 *
 * When `pattern.datasetGlob` names a single concrete dataset (no `*` or `?`
 * wildcards), queries dataset-scoped `<project>.<dataset>.INFORMATION_SCHEMA`
 * rather than `region-<location>.INFORMATION_SCHEMA`, so callers with
 * dataset-level permissions (without project-wide `bigquery.tables.list`) can
 * scan directly without exporting CSVs.
 */
export function scanSql(pattern: ScanPattern, location: string): string {
  if (!PROJECT_RE.test(pattern.project)) {
    throw new Error(`invalid BigQuery project '${pattern.project}' in --scan`);
  }
  validateScanLocation(location);
  const hasWildcard = /[*?]/.test(pattern.datasetGlob);
  if (!hasWildcard) {
    if (!EXACT_DATASET_RE.test(pattern.datasetGlob)) {
      throw new Error(`invalid BigQuery dataset '${pattern.datasetGlob}' in --scan`);
    }
    const is = `${bqIdent(pattern.project)}.${bqIdent(pattern.datasetGlob)}.INFORMATION_SCHEMA`;
    return [
      'WITH cols AS (',
      '  SELECT table_schema, table_name,',
      '    ARRAY_AGG(STRUCT(column_name AS n, data_type AS ty, ordinal_position AS o)',
      '      ORDER BY ordinal_position) AS c',
      `  FROM ${is}.COLUMNS`,
      '  GROUP BY table_schema, table_name)',
      'SELECT t.table_schema AS d, t.table_name AS t, t.table_type AS k,',
      '  TO_JSON_STRING(cols.c) AS c',
      `FROM ${is}.TABLES AS t`,
      'JOIN cols USING (table_schema, table_name)',
      'ORDER BY t.table_schema, t.table_name',
    ].join('\n');
  }
  const is = `${bqIdent(pattern.project)}.${bqIdent(regionQualifier(location))}.INFORMATION_SCHEMA`;
  const re = globRegex(pattern.datasetGlob).source.replace(/'/g, "\\'");
  return [
    'WITH cols AS (',
    '  SELECT table_schema, table_name,',
    '    ARRAY_AGG(STRUCT(column_name AS n, data_type AS ty, ordinal_position AS o)',
    '      ORDER BY ordinal_position) AS c',
    `  FROM ${is}.COLUMNS`,
    `  WHERE REGEXP_CONTAINS(table_schema, r'${re}')`,
    '  GROUP BY table_schema, table_name)',
    'SELECT t.table_schema AS d, t.table_name AS t, t.table_type AS k,',
    '  TO_JSON_STRING(cols.c) AS c',
    `FROM ${is}.TABLES AS t`,
    'JOIN cols USING (table_schema, table_name)',
    `WHERE REGEXP_CONTAINS(t.table_schema, r'${re}')`,
    'ORDER BY t.table_schema, t.table_name',
  ].join('\n');
}

/** Reads the per-table rows returned by `scanSql`. */
export function parseScanRows(
    project: string, rows: Array<Record<string, string|null|undefined>>): CatalogScan {
  const tables: ScanTable[] = rows.map(r => {
    const rawCols = r.c ? JSON.parse(r.c) : [];
    return {
      project,
      dataset: String(r.d ?? ''),
      table: String(r.t ?? ''),
      kind: String(r.k ?? 'BASE TABLE'),
      columns: (Array.isArray(rawCols) ? rawCols : []).map((c: any) => ({
        name: String(c.n),
        type: String(c.ty),
        ordinal: Number(c.o),
      })),
    };
  });
  return {tables: sortScan(tables)};
}

/** Reads the `tables` cell of the scan query's row. */
export function parseScanResult(project: string, cell: string|null|undefined): CatalogScan {
  if (cell === null || cell === undefined || cell === '') return {tables: []};
  const parsed = JSON.parse(cell);
  if (parsed === null) return {tables: []};
  if (!Array.isArray(parsed)) throw new Error('the scan result is not a JSON array');
  const tables: ScanTable[] = parsed.map((t: any) => ({
    project,
    dataset: String(t.d),
    table: String(t.t),
    kind: String(t.k ?? 'BASE TABLE'),
    columns: (Array.isArray(t.c) ? t.c : []).map((c: any) => ({
      name: String(c.n),
      type: String(c.ty),
      ordinal: Number(c.o),
    })),
  }));
  return {tables: sortScan(tables)};
}

function sortScan(tables: ScanTable[]): ScanTable[] {
  for (const t of tables) t.columns.sort((a, b) => a.ordinal - b.ordinal);
  return tables.sort((a, b) => a.dataset.localeCompare(b.dataset) ||
                         a.table.localeCompare(b.table));
}

// RFC 4180 CSV parser: strips a leading UTF-8 BOM and preserves newlines
// inside double-quoted fields.
function parseCsvRows(raw: string): string[][] {
  const text = raw.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"' && cell === '') {
      quoted = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      if (row.some(c => c.trim() !== '')) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    if (row.some(c => c.trim() !== '')) rows.push(row);
  }
  return rows;
}

/**
 * A scan from an INFORMATION_SCHEMA.COLUMNS export (CSV with a header naming
 * at least table_schema, table_name, column_name, data_type, and optionally
 * ordinal_position, table_catalog and table_type) -- for an offline rerun.
 */
export function scanFromCsv(text: string, defaultProject: string): CatalogScan {
  const rows = parseCsvRows(text);
  if (!rows.length) return {tables: []};
  const header = rows[0].map(h => h.trim().toLowerCase());
  const col = (name: string) => header.indexOf(name);
  const need = ['table_schema', 'table_name', 'column_name', 'data_type'];
  const missing = need.filter(n => col(n) < 0);
  if (missing.length) throw new Error(`the CSV has no ${missing.join(', ')} column`);
  const byTable = new Map<string, ScanTable>();
  for (const cells of rows.slice(1)) {
    const get = (name: string) => col(name) >= 0 ? (cells[col(name)] ?? '').trim() : '';
    const project = get('table_catalog') || defaultProject;
    const dataset = get('table_schema');
    const table = get('table_name');
    const key = `${project}.${dataset}.${table}`;
    let t = byTable.get(key);
    if (!t) {
      t = {project, dataset, table, kind: get('table_type') || 'BASE TABLE', columns: []};
      byTable.set(key, t);
    }
    t.columns.push({
      name: get('column_name'),
      type: get('data_type'),
      ordinal: Number(get('ordinal_position')) || t.columns.length + 1,
    });
  }
  return {tables: sortScan([...byTable.values()])};
}

/** A scan file: bind's own JSON snapshot, or a COLUMNS CSV export. */
export function readScanFile(text: string, defaultProject: string): CatalogScan {
  const trimmed = text.replace(/^\uFEFF/, '').trim();
  if (trimmed.startsWith('{')) {
    const doc = JSON.parse(trimmed);
    return {tables: sortScan((doc.tables ?? []) as ScanTable[])};
  }
  return scanFromCsv(text, defaultProject);
}

export interface ScanFilter {
  // Dataset globs to drop.
  exclude?: string[];
  // Keep views (dropped by default).
  includeViews?: boolean;
  // Keep only datasets matching this glob (or any of `datasetGlobs`).
  datasetGlob?: string;
  datasetGlobs?: string[];
}

/** The tables bind considers, and what was dropped and why. */
export function filterScan(scan: CatalogScan, filter: ScanFilter):
    {tables: ScanTable[]; dropped: Array<{table: string; reason: string}>} {
  const exclude = (filter.exclude ?? []).map(g => ({g, re: globRegex(g)}));
  const globs = filter.datasetGlobs?.length ?
      filter.datasetGlobs :
      (filter.datasetGlob ? [filter.datasetGlob] : []);
  const keeps = globs.map(g => globRegex(g));
  const tables: ScanTable[] = [];
  const dropped: Array<{table: string; reason: string}> = [];
  for (const t of scan.tables) {
    const name = `${t.dataset}.${t.table}`;
    if (keeps.length && !keeps.some(re => re.test(t.dataset))) continue;
    const ex = exclude.find(e => e.re.test(t.dataset));
    if (ex) {
      dropped.push({table: name, reason: `dataset excluded (${ex.g})`});
    } else if (!filter.includeViews && t.kind !== 'BASE TABLE') {
      dropped.push({table: name, reason: `${t.kind.toLowerCase()}, not a base table`});
    } else {
      tables.push(t);
    }
  }
  return {tables, dropped};
}

/** `project.dataset.table`. */
export function tableRef(t: Pick<ScanTable, 'project'|'dataset'|'table'>): string {
  return `${t.project}.${t.dataset}.${t.table}`;
}

/** The profile `source` URI of a table. */
export function tableUri(t: Pick<ScanTable, 'project'|'dataset'|'table'>): string {
  return `bigquery.googleapis.com/projects/${t.project}/datasets/${
      t.dataset}/tables/${t.table}`;
}

/** The dataset of a BigQuery property-graph deployment target URI. */
export function targetDataset(uri: string|undefined): string|undefined {
  const m = String(uri ?? '').match(
      /^(?:\/\/)?bigquery\.googleapis\.com\/projects\/[^/]+\/datasets\/([^/]+)\//);
  return m ? m[1] : undefined;
}
