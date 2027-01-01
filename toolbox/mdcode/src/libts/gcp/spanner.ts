// API client for Cloud Spanner, covering three surfaces kcmd needs: Database
// Admin (updateDatabaseDdl, getDatabase and getOperation) to check the
// database and deploy Spanner Graph DDL; the data plane (sessions and
// executeSql) to read the schema, and to PLAN what a graph reads and an
// action's DML against the live database before publishing either; and
// Instance Admin (getInstance and getInstanceConfig) to find the region where
// Knowledge Catalog keeps a table's entry and to read an instance's edition.

import * as api from './api';
import * as context from './context';


// A long-running operation, as returned by updateDatabaseDdl and fetched by
// getOperation. `done` flips to true at completion; `error` is set on failure
// (a google.rpc.Status).
export interface Operation {
  name?: string;
  done?: boolean;
  error?: {code?: number; message?: string; [key: string]: any};
  response?: {[key: string]: any};
  metadata?: {[key: string]: any};
  [key: string]: any;
}


// A data-plane session, as returned by createSession. `name` is the full
// resource name the executeSql and delete calls address.
export interface Session {
  name?: string;
  [key: string]: any;
}


// The response to executeSql. Under queryMode PLAN nothing is executed: the
// presence of `stats.queryPlan` is the signal that Spanner parsed, resolved
// and type-checked the statement, and `metadata.rowType` gives the type of
// each column a query returns. A query run without PLAN returns `rows` too,
// each a list of values, and leaves `rows` out when it returns none.
export interface ResultSet {
  metadata?: {
    rowType?: {fields?: Array<{name?: string; type?: SpannerType}>};
    undeclaredParameters?: {
      fields?: Array<{name?: string; type?: SpannerType}>;
    };
  };
  rows?: unknown[][];
  stats?: {queryPlan?: {planNodes?: Array<{[key: string]: any}>}};
  [key: string]: any;
}


// A Spanner type (`INT64`, `STRING`, `TIMESTAMP`, ...), in the shape the
// executeSql `paramTypes` map takes and a row type gives. An ARRAY names the
// type of its elements.
export interface SpannerType {
  code: string;
  arrayElementType?: SpannerType;
  [key: string]: any;
}


// A Spanner instance, as getInstance returns it. `config` is the full name of
// its instance config, `projects/<p>/instanceConfigs/<c>`.
// `replicaComputeCapacity` names each region the instance has replicas in,
// once, witness regions included, in no particular order and with no leader
// marked: a nam3 instance listed us-east1, us-east4 and us-central1, though
// its config's default leader is us-east4 (live, 2026-11-04). Reading it
// needs only spanner.instances.get. `resourceLocation` is a broad location,
// such as `us`, and not a Dataplex region.
export interface Instance {
  name?: string;
  // STANDARD, ENTERPRISE or ENTERPRISE_PLUS.
  edition?: string;
  config?: string;
  replicaComputeCapacity?: Array<{
    replicaSelection?: {location?: string};
    processingUnits?: number;
    nodeCount?: number;
  }>;
  resourceLocation?: string;
  [key: string]: any;
}


// An instance config, as getInstanceConfig returns it. Each replica names its
// region, and exactly one is marked `defaultLeaderLocation`. For example,
// `nam3` lists replicas in us-east4, us-east1 and us-central1, and marks
// us-east4.
export interface InstanceConfig {
  name?: string;
  replicas?: Array<{
    location?: string;
    type?: string;
    defaultLeaderLocation?: boolean;
  }>;
  [key: string]: any;
}


export class SpannerClient extends api.ApiClient {
  constructor(ctx: context.ApiContext) {
    super('https://spanner.googleapis.com', 'v1', ctx);
  }

  // Applies DDL statements to a database. This is asynchronous: the response is
  // a long-running Operation whose `name` the caller polls with getOperation
  // until `done`. Statements are applied in order. The REST binding for
  // updateDatabaseDdl is PATCH on the `.../ddl` collection (a POST 404s --
  // verified live), so this uses PATCH, not the more common POST-to-create.
  async updateDatabaseDdl(
      project: string, instance: string, database: string,
      statements: string[]): Promise<api.ApiResult<Operation>> {
    const name =
        `projects/${project}/instances/${instance}/databases/${database}/ddl`;
    return await this._patch<Operation>(name, {statements});
  }

  // Fetches a database's metadata, which includes its databaseDialect:
  // GOOGLE_STANDARD_SQL or POSTGRESQL.
  async getDatabase(project: string, instance: string, database: string):
      Promise<api.ApiResult<
          {name?: string; databaseDialect?: string; [key: string]: any}>> {
    return await this._get(
        `projects/${project}/instances/${instance}/databases/${database}`);
  }

  // Fetches an instance's metadata, which names its instance config and its
  // edition.
  async getInstance(project: string, instance: string):
      Promise<api.ApiResult<Instance>> {
    return await this._get<Instance>(`projects/${project}/instances/${instance}`);
  }

  // Fetches an instance config by its full name, as Instance.config gives it.
  async getInstanceConfig(configName: string):
      Promise<api.ApiResult<InstanceConfig>> {
    return await this._get<InstanceConfig>(configName);
  }

  // Fetches a long-running operation by its resource name (as returned in
  // Operation.name, e.g.
  // `projects/.../instances/.../databases/.../operations/...`).
  async getOperation(operationName: string): Promise<api.ApiResult<Operation>> {
    return await this._get<Operation>(operationName);
  }

  // Opens a data-plane session on a database. Every executeSql call runs in
  // one; the caller is responsible for deleting it when done.
  async createSession(project: string, instance: string, database: string):
      Promise<api.ApiResult<Session>> {
    const parent = `projects/${project}/instances/${instance}/databases/${
        database}/sessions`;
    return await this._post<Session>(parent, {});
  }

  // Closes a session by its full resource name. Deleting a session discards
  // any transaction still open on it, which is how a PLAN-only caller disposes
  // of the read-write transactions it began and never committed. Disables
  // transient retries because callers run this as best-effort cleanup and
  // leaked sessions expire on their own.
  async deleteSession(sessionName: string): Promise<api.ApiResult<{}>> {
    return await this._delete<{}>(sessionName, undefined, {retry: false});
  }

  // Runs a query in a single-use read-only transaction, which is what
  // executeSql gives a request that names no transaction, so it writes
  // nothing. With `plan`, Spanner plans the query and runs none of it.
  async executeQuery(
      sessionName: string, sql: string,
      options: {
        plan?: boolean;
        params?: Record<string, unknown>;
        paramTypes?: Record<string, SpannerType>;
      } = {}): Promise<api.ApiResult<ResultSet>> {
    const body: Record<string, unknown> = {sql};
    if (options.plan) body.queryMode = 'PLAN';
    if (options.params) {
      body.params = options.params;
      body.paramTypes = options.paramTypes;
    }
    return await this._post<ResultSet>(`${sessionName}:executeSql`, body);
  }

  // Plans a DML statement WITHOUT executing it, and without writing anything.
  //
  // Two parts of the request are load-bearing and were both established live
  // against a real database:
  //
  //   - `queryMode: PLAN` asks Spanner to parse, resolve every table and
  //     column, and type-check the statement, then return the query plan
  //     instead of running it. A `Table not found`, an `Unrecognized name`
  //     (with Spanner's own "Did you mean ...?"), a bad assignment type and a
  //     wrong-dialect construct all come back here as an error.
  //   - `transaction.begin.readWrite` is NOT optional. Spanner refuses DML
  //     outside a read-write transaction even in PLAN mode
  //     ("DML statements can only be performed in a read-write transaction"),
  //     so the request begins one. Because PLAN executes nothing, the
  //     transaction is never committed and the caller drops it by deleting the
  //     session.
  //
  // `params`/`paramTypes` are optional: Spanner infers a `@name` reference's
  // type from its context when neither is supplied. Passing them turns the
  // action's DECLARED parameter types into a claim checked against the real
  // column types, which is the reason to bother. A parameter named in `params`
  // must also appear in `paramTypes` -- a null with no declared type is the one
  // combination Spanner cannot infer.
  async planDml(
      sessionName: string, sql: string, params?: Record<string, null>,
      paramTypes?: Record<string, SpannerType>):
      Promise<api.ApiResult<ResultSet>> {
    const body: Record<string, unknown> = {
      sql,
      queryMode: 'PLAN',
      transaction: {begin: {readWrite: {}}},
    };
    if (params && Object.keys(params).length) {
      body.params = params;
      body.paramTypes = paramTypes;
    }
    return await this._post<ResultSet>(`${sessionName}:executeSql`, body);
  }
}
