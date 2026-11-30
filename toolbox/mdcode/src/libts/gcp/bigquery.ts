// API client for BigQuery
//

import * as api from './api';
import * as context from './context';


export interface Dataset {
  id: string;
  datasetReference: {
    projectId: string;
    datasetId: string;
  };
  location: string;
  [key: string]: any;
}

export interface Table {
  id: string;
  tableReference: {
    projectId: string;
    datasetId: string;
    tableId: string;
  };
  // The location of the table's dataset, as getTable gives it (`US`).
  location?: string;
  [key: string]: any;
}

interface TableList {
  tables: Table[];
  nextPageToken?: string;
}

export interface QueryResponse {
  jobComplete?: boolean;
  jobReference?: { projectId?: string; jobId?: string; location?: string };
  errors?: { reason?: string; message: string }[];
  [key: string]: any;
}

export interface Job {
  status?: {
    state?: string;
    errorResult?: { reason?: string; message: string };
    errors?: { reason?: string; message: string }[];
  };
  [key: string]: any;
}


export class BigQueryClient extends api.ApiClient {

  constructor(ctx: context.ApiContext) {
    super('https://bigquery.googleapis.com', 'bigquery/v2', ctx);
  }

  async getDataset(project: string, dataset: string): Promise<api.ApiResult<Dataset>> {
    const name = `projects/${project}/datasets/${dataset}`;
    const params: Record<string, any> = { datasetView: 'METADATA' };

    return await this._get(name, params);
  }

  // Fetches a single table's metadata, with its location. A table or dataset
  // that does not exist answers 404 (live, 2026-11-03). The BASIC view leaves
  // out the storage statistics. (`selectedFields` picks schema columns, not
  // fields: `selectedFields=tableReference` answers 400.)
  async getTable(project: string, dataset: string, table: string): Promise<api.ApiResult<Table>> {
    const name = `projects/${project}/datasets/${dataset}/tables/${table}`;
    const params: Record<string, any> = { view: 'BASIC' };

    return await this._get<Table>(name, params);
  }

  async *listTables(project: string, dataset: string): AsyncGenerator<Table> {
    const name = `projects/${project}/datasets/${dataset}/tables`;

    let pageToken: string | undefined = undefined;
    do {
      const params: Record<string, any> = { maxResults: 500 };
      if (pageToken) {
        params.pageToken = pageToken;
      }

      const res = await this._get<TableList>(name, params);
      if (res.status !== 200) {
        throw new Error(`Failed to list tables: ${res.message || res.status}`);
      }

      const tables = res.result?.tables || [];
      for (const table of tables) {
        yield table;
      }

      pageToken = res.result?.nextPageToken;
    } while (pageToken);
  }

  // Executes a SQL statement (including DDL) synchronously via jobs.query.
  // When `location` is set it pins the job's processing location so it agrees
  // with getQueryResults/getJob; otherwise BigQuery infers it from the
  // referenced tables. With `dryRun` the statement is validated -- name
  // resolution, table existence and access -- but not executed, so it serves as
  // a cheap pre-flight probe over any reference form BigQuery can resolve.
  //
  // `namedParameterTypes` maps a `@name` reference to its BigQuery type code
  // (`INT64`, `STRING`, ...) and is only useful with `dryRun`, where BigQuery
  // checks each declared type against the column the parameter is used with.
  // BigQuery infers parameter types only when the request declares none, so
  // once one is declared, every `@name` the statement reads must be declared.
  // The values sent are empty (`parameterValue: {}`, an unset value), because
  // a dry run never evaluates them.
  //
  // `labels` (optional) are attached to the query job (QueryRequest.labels),
  // so a caller can attribute its jobs; keys and values follow BigQuery's
  // label rules (lowercase letters, digits, `_` and `-`).
  //
  // `maximumBytesBilled` (optional) caps bytes billed for the query job
  // (QueryRequest.maximumBytesBilled, sent as a decimal string per BigQuery v2
  // REST JSON encoding of int64); BigQuery fails the job without billing when
  // the estimate exceeds the cap.
  async query(project: string, sql: string, location?: string, dryRun?: boolean, namedParameterTypes?: Record<string, string>, labels?: Record<string, string>, maximumBytesBilled?: string|number): Promise<api.ApiResult<QueryResponse>> {
    const name = `projects/${project}/queries`;
    const body: Record<string, any> = { query: sql, useLegacySql: false };
    if (location) {
      body.location = location;
    }
    if (dryRun) {
      body.dryRun = true;
    }
    const parameterNames = Object.keys(namedParameterTypes ?? {});
    if (parameterNames.length) {
      body.parameterMode = 'NAMED';
      body.queryParameters = parameterNames.map(name => ({
        name,
        parameterType: { type: namedParameterTypes![name] },
        parameterValue: {},
      }));
    }
    if (labels && Object.keys(labels).length) {
      body.labels = { ...labels };
    }
    if (maximumBytesBilled !== undefined) {
      body.maximumBytesBilled = String(maximumBytesBilled);
    }
    return await this._post<QueryResponse>(name, body);
  }

  // Fetches the status/results of a running query job. Used to poll until the
  // job reports `jobComplete`, since jobs.query can return before a slow DDL
  // statement has finished executing. `maxResults` defaults to 0 (status only);
  // a positive value also returns up to that many result rows.
  async getQueryResults(project: string, jobId: string, location?: string, maxResults = 0, pageToken?: string): Promise<api.ApiResult<QueryResponse>> {
    const name = `projects/${project}/queries/${jobId}`;
    const params: Record<string, any> = { maxResults, timeoutMs: 10000 };
    if (location) {
      params.location = location;
    }
    if (pageToken) {
      params.pageToken = pageToken;
    }
    return await this._get<QueryResponse>(name, params);
  }

  // Fetches a job's full status. status.errorResult is the definitive fatal
  // error for a completed job; the query response's errors[] also includes
  // non-fatal warnings, so it cannot decide success on its own.
  async getJob(project: string, jobId: string, location?: string): Promise<api.ApiResult<Job>> {
    const name = `projects/${project}/jobs/${jobId}`;
    const params: Record<string, any> = {};
    if (location) {
      params.location = location;
    }
    return await this._get<Job>(name, params);
  }
}
