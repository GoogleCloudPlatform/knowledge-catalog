// The two-phase push tests' harness: scopes, service fakes and checks.

import {describe, expect, Mock, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as YAML from 'yaml';

import {BigLakeClient} from '../../../src/libts/gcp/biglake';
import {BigQueryClient} from '../../../src/libts/gcp/bigquery';
import {ApiContext} from '../../../src/libts/gcp/context';
import {CatalogClient} from '../../../src/libts/gcp/dataplex';
import {SpannerClient} from '../../../src/libts/gcp/spanner';
import * as bqLeg from '../../../src/libts/semantic/deploy_bigquery';
import * as kc from '../../../src/libts/semantic/deploy_knowledge_catalog';
import * as spannerLeg from '../../../src/libts/semantic/deploy_spanner';
import {SemanticModel} from '../../../src/libts/semantic/ir';
import {LoadedModel} from '../../../src/libts/semantic/loader';
import * as validateMod from '../../../src/libts/semantic/validate';
import * as commands from '../../../src/tool/commands';
import {NAM3_CONFIG, REGIONAL_CATALOG, REGIONAL_INSTANCE} from '../../libts/gcp/location_responses';

export const CTX = new ApiContext('test-project', 'us', 'test-token');
const BQ = 'bigquery.googleapis.com/projects/test-project/datasets';
export const SPANNER =
    'spanner.googleapis.com/projects/test-project/instances/i/databases/db';
export const SPANNER_CUSTOMER = `${SPANNER}/tables/Customer`;
export const ALLOYDB = 'alloydb.googleapis.com/projects/test-project/' +
    'locations/us-central1/clusters/c/databases/db';
export const bqGraph = (name: string, dataset = 'd') =>
    `${BQ}/${dataset}/propertyGraphs/${name}`;
export const bqTable = (name: string, dataset = 'd') =>
    `${BQ}/${dataset}/tables/${name}`;
export const spannerGraph = (name: string) =>
    `${SPANNER}/graphs/${name}`;

export const ansi = (expression: string) =>
    ({nonportable_dialects: [{dialect: 'ANSI_SQL', expression}]});
// Entity Customer of the default scope, bound to table customer in dataset d.
export const CUSTOMER = {
  name: 'Customer',
  source: bqTable('customer'),
  primary_key: ['key'],
  fields: [{name: 'key', expression: ansi('c_key')}],
};
// A metric with only Snowflake SQL.
export const SNOWFLAKE_METRIC = {
  name: 'positive_keys',
  expression: {
    nonportable_dialects: [{
      dialect: 'SNOWFLAKE',
      expression: 'SUM(IFF(Customer.key > 0, 1, 0))',
    }],
  },
};
// A profile that binds Customer to `source`, or to table customer in
// `dataset`.
export const boundAt = (source: string) =>
    ({entities: {Customer: {...CUSTOMER, source}}});
export const boundTo = (dataset: string) =>
    boundAt(bqTable('customer', dataset));
// Customer bound to table customer in dataset prod, keyed by an expression.
export const EXPRESSION_KEY = {
  ...CUSTOMER, source: bqTable('customer', 'prod'),
  fields: [{name: 'key', expression: ansi('UPPER(c_key)')}],
};

// A deployment, by default a BigQuery graph of its name in dataset d.
export type Deployment =
    string|{name: string; target?: string; profile?: string};
// A profile file's keys. `entities` maps each entity to a source or binding.
type Profile =
    {entities?: Record<string, string|object>; [key: string]: unknown};

// What a case changes in the default scope: entry group commerce_eg with a
// Google-flavor commerce.yaml for model commerce, whose one entity is CUSTOMER.
export interface Scope {
  deployments?: Deployment[];
  entities?: object[];
  relationships?: object[];
  metrics?: object[];
  actions?: object[];
  // A vanilla model file's GOOGLE block data. Only `entities` (as `datasets`)
  // applies among the keys above.
  google?: object;
  // Profile files commerce.profile.<name>.yaml, by name.
  profiles?: Record<string, Profile>;
  // Other files of the entry group by path, such as a second model file.
  files?: Record<string, string>;
  noModel?: boolean;
}

export function modelFile(s: Scope = {}): string {
  const model = s.google ? {
    nonportable_extensions: [{vendor_name: 'GOOGLE', data: s.google}],
    datasets: s.entities ?? [CUSTOMER],
  } : {
    deployments: s.deployments?.length ?
        s.deployments.map(d => typeof d === 'string' ?
                              {name: d, target: bqGraph(d)} :
                              {target: bqGraph(d.name), ...d}) :
        undefined,
    entities: s.entities ?? [CUSTOMER],
    relationships: s.relationships,
    metrics: s.metrics,
    actions: s.actions,
  };
  return YAML.stringify({
    version: s.google ? '0.3.0.dev0' : '0.3.0.dev0/google',
    name: 'commerce',
    ...model,
  }, {lineWidth: 0});
}

export function profileFile(name: string, p: Profile): string {
  const {entities, ...rest} = p;
  const bound = entities && Object.entries(entities).map(
      ([n, b]) => typeof b === 'string' ? {name: n, source: b} :
                                          {name: n, ...b});
  return YAML.stringify(
      {name, ...(bound ? {entities: bound} : {}), ...rest}, {lineWidth: 0});
}

// Writes catalog.yaml and the entry group's files, replacing earlier ones.
export function writeScope(dir: string, s: Scope): void {
  fs.writeFileSync(
      path.join(dir, 'catalog.yaml'),
      'scope: semantic-model.test-project.us.commerce_eg\n');
  fs.rmSync(path.join(dir, '.kcmd'), {recursive: true, force: true});
  const eg = path.join(dir, 'catalog', 'EntryGroups', 'commerce_eg');
  fs.rmSync(eg, {recursive: true, force: true});
  fs.mkdirSync(eg, {recursive: true});
  const files = {
    ...(s.noModel ? {} : {'commerce.yaml': modelFile(s)}),
    ...Object.fromEntries(Object.entries(s.profiles ?? {}).map(
        ([n, p]) => [`commerce.profile.${n}.yaml`, profileFile(n, p)])),
    ...s.files,
  };
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(eg, name)), {recursive: true});
    fs.writeFileSync(path.join(eg, name), text);
  }
}

export const kcResult = (more: Partial<kc.KcDeployResult> = {}) => ({
  success: true, warnings: [], created: 0, updated: 0, deleted: 0, linked: 0,
  unchangedLinks: 0, unlinked: 0, plan: [], ...more,
});

// The deployment names each model in `models` lists, as `a,b;c`.
export const deploymentNames = (models: LoadedModel[]) =>
    models.map(m => (m.model.deployments ?? []).map(d => d.name).join(','))
        .join(';');

type Call = any[];
type Fallback = (a: Call, real: () => unknown) => unknown;
const ok = (result: object) => () => ({status: 200, result});
const none = () => [];
const DEPLOYED = {success: true, ddl: [], warnings: [], deployed: 1};
export const PREPARED = {emitted: [], existing: [], warnings: [], plan: []};
// The method the fake replaces for each service, and its default answer.
const SERVICES = {
  preflight: [kc, 'preflightKnowledgeCatalog',
              (a, real) => a[2]?.validateOnly ? real() : {prepared: PREPARED}],
  apply: [kc, 'applyKnowledgeCatalog', () => kcResult()],
  bq: [bqLeg, 'deployBigQuery',
       (a, real) => a[2]?.validateOnly ? real() : DEPLOYED],
  spanner: [spannerLeg, 'deploySpanner',
            (a, real) => a[2]?.validateOnly ? real() : DEPLOYED],
  sources: [validateMod, 'validateBigQueryDataSources', none],
  bqDml: [validateMod, 'validateBigQueryActionStatements', none],
  spannerDml: [validateMod, 'validateSpannerActionStatements', none],
  query: [BigQueryClient.prototype, 'query', ok({jobComplete: true})],
  getDataset: [BigQueryClient.prototype, 'getDataset', ok({location: 'US'})],
  getDatabase: [SpannerClient.prototype, 'getDatabase',
                ok({databaseDialect: 'GOOGLE_STANDARD_SQL'})],
  // The source check's reads. Each BigQuery table is in `US`, as the graph's
  // dataset is; each Spanner instance (with a regional config, which is not
  // read) and BigLake catalog is in us-central1, shaped as the live responses
  // are; an instance config read, made only for another config, gives nam3;
  // and each table's entry is found. A case of a missing table answers
  // lookupEntry with entryDenied.
  getTable: [BigQueryClient.prototype, 'getTable', ok({location: 'US'})],
  // The edition check reads each Spanner instance too. A live answer always
  // names an edition. This one names ENTERPRISE, so the check passes it.
  getInstance: [SpannerClient.prototype, 'getInstance',
                ok({...REGIONAL_INSTANCE, edition: 'ENTERPRISE'})],
  getInstanceConfig: [SpannerClient.prototype, 'getInstanceConfig', ok(NAM3_CONFIG)],
  // The Spanner graph check opens a session and reads the database. A query
  // finds no row, and a plan gives no row type.
  createSession: [SpannerClient.prototype, 'createSession', ok({name: 'session'})],
  executeQuery: [SpannerClient.prototype, 'executeQuery', ok({})],
  deleteSession: [SpannerClient.prototype, 'deleteSession', ok({})],
  getCatalog: [BigLakeClient.prototype, 'getCatalog', ok(REGIONAL_CATALOG)],
  getHiveCatalog:
      [BigLakeClient.prototype, 'getHiveCatalog', ok(REGIONAL_CATALOG)],
  lookupEntry: [CatalogClient.prototype, 'lookupEntry', ok({})],
  // A dry run runs the catalog preflight too: it reads the entry group, then
  // lists its entries. listEntries returns the entries a case gives, by
  // default none.
  getEntryGroup: [CatalogClient.prototype, 'getEntryGroup', ok({})],
  listEntries: [CatalogClient.prototype, 'listEntries', () => []],
  // A dry run then plans as push does. It looks up the links of each entity
  // entry the listing holds, and by default finds none. When push would
  // delete a link, it reads each link the model writes that the lookups
  // missed, and by default finds none of them.
  lookupEntryLinks: [CatalogClient.prototype, 'lookupEntryLinks', ok([])],
  getEntryLink: [CatalogClient.prototype, 'getEntryLink',
                 () => ({status: 404, message: 'not found'})],
  getEntryType: [CatalogClient.prototype, 'getEntryType', ok({})],
  getAspectType: [CatalogClient.prototype, 'getAspectType', ok({})],
  fetch: [globalThis, 'fetch', () => {
    throw new Error('a test made a network call');
  }],
} satisfies Record<string, [object, string, Fallback]>;
type Service = keyof typeof SERVICES;
// Read before any spy replaces them.
export const REAL = Object.fromEntries(Object.entries(SERVICES).map(
    ([name, [owner, method]]) => [name, (owner as any)[method] as Function]));

// A call's log entry, such as `apply`, `sources g1`, `deploy g1` or
// `lookupEntry <entry name>`.
const entry = (service: Service, a: Call) =>
    /^(bq|spanner)$/.test(service) ?
    `${a[2]?.validateOnly ? 'generate' : 'deploy'} ${deploymentNames(a[0])}` :
    /^(sources|bqDml|spannerDml)$/.test(service) ?
    `${service} ${deploymentNames(a[0])}` :
    service === 'lookupEntry' ? `${service} ${a[2]}` : service;

// Whether `method` streams its answer, as an async generator such as
// listEntries does.
const streams = (method: Function) => Object.prototype.toString.call(method) ===
    '[object AsyncGeneratorFunction]';

// Answers the calls `applies` holds for. Other calls get the default answer.
export const when = (applies: (...a: any[]) => unknown, answer: unknown) =>
    (...a: any[]) => applies(...a) ? answer : undefined;

// A case's answers by service: a value, or a function of the call's arguments.
export type Services = Partial<Record<Service, unknown>>;
// Each service's spy, and the call log, an entry per call in order.
type Fake = Record<Service, Mock<(...a: Call) => any>>&{calls: string[]};

function installFake(services: Services): Fake {
  const fake = {calls: [] as string[]} as Fake;
  for (const name of Object.keys(SERVICES) as Service[]) {
    const [owner, method, fallback]: [object, string, Fallback] =
        SERVICES[name];
    const given: unknown = services[name];
    const answer = (self: unknown, a: Call) =>
        (typeof given === 'function' ? given(...a) : given) ??
        fallback(a, () => REAL[name].apply(self, a));
    const answered = async function(this: any, ...a: Call) {
      fake.calls.push(entry(name, a));
      return answer(this, a);
    };
    // A method that streams yields each item of its answer, a list.
    const streamed = async function*(this: any, ...a: Call) {
      const items = await answered.apply(this, a);
      if (!Array.isArray(items)) {
        throw new Error(`the ${name} fake answered ${
            JSON.stringify(items)}, which is not a list`);
      }
      yield* items;
    };
    fake[name] = spyOn(owner as any, method as any)
                     .mockImplementation(
                         streams(REAL[name]) ? streamed : answered);
  }
  return fake;
}

export type PushRun = Awaited<ReturnType<typeof runPush>>;

// A push of a scope, and the outcomes it checks. A `then` push checks only the
// outcomes it sets.
interface PushStep extends Scope {
  flags?: commands.PushOptions;
  services?: Services;
  code?: number;
  // Every line push prints with console.error, exactly.
  errors?: unknown[];
  // The `Error: ` lines without that prefix, as the report prints them.
  rejects?: unknown[];
  warnings?: unknown[];
  log?: unknown[];
  // The catalog preflight, the catalog write and each graph deploy, in order.
  events?: string[];
  // The fake's calls of the kinds listed (an entry's first word), in order.
  calls?: string[];
  called?: Partial<Record<Service, number>>;
  nothingWritten?: boolean;
  noNetwork?: boolean;
  check?: (r: PushRun) => unknown;
}

// A push with `flags` refused with `error` alone, before any network call.
export const refused = (flags: commands.PushOptions, error: unknown) =>
    ({flags, code: 1, errors: [error], noNetwork: true});

// A `kcmd profiles` run and its outcome. A section's key is its profile's name,
// or 'default' for the inline bindings, 'no profiles', 'model' above a model's
// profiles or '' above the first model, and a second model's keys start with
// its name and a colon.
export interface ReportStep {
  flags?: commands.ProfilesOptions;
  code: number;
  // Each printed section's rejects. 'model' and '' appear only with errors.
  rejects?: Record<string, unknown[]>;
  // Gets the log and error lines in order, the error lines alone, and the
  // warning lines.
  check?: (lines: string[], errors: string[], warnings: string[]) => void;
}

// A push, then each push in `then` with what it changes, then the report.
export interface Case extends PushStep {
  name: string;
  then?: PushStep[];
  report?: ReportStep;
}

// Stands for the errors push `i` of a case rejects, in a list of rejects.
const PUSHED = Symbol('pushed');
export const pushed = (i = 0) => ({[PUSHED]: i});
const expand = (list: unknown[], runs: PushRun[]) => list.flatMap(
    (e: any) => e?.[PUSHED] !== undefined ? runs[e[PUSHED]].rejects : [e]);

export const has = (text: string) => expect.stringContaining(text);
export const err = (message: string) => `Error: ${message}`;

type Line = {stream: 'log'|'error'|'warn'; text: string};
const texts = (out: Line[], ...streams: Line['stream'][]) =>
    out.filter(l => streams.includes(l.stream)).map(l => l.text);

// Replaces every spy, and returns the lines the command prints and the fake.
function installRun(services: Services): {out: Line[]; fake: Fake} {
  mock.restore();
  const out: Line[] = [];
  for (const stream of ['log', 'error', 'warn'] as const) {
    spyOn(console, stream).mockImplementation((...a: unknown[]) => {
      out.push({stream, text: a.map(String).join(' ')});
    });
  }
  spyOn(ApiContext, 'default').mockReturnValue(CTX);
  return {out, fake: installFake(services)};
}

// What one push printed and called.
export async function runPush(services: Services, flags: commands.PushOptions) {
  const {out, fake} = installRun(services);
  const code = await commands.push(flags);
  return {
    code,
    log: texts(out, 'log'),
    errors: texts(out, 'error'),
    warnings: texts(out, 'warn'),
    printed: texts(out, 'log', 'warn'),
    // Every line, in the order push prints it.
    output: texts(out, 'log', 'warn', 'error'),
    rejects: texts(out, 'error')
                 .filter(l => l.startsWith('Error: '))
                 .map(l => l.slice(7)),
    fake,
    published: fake.preflight.mock.calls.at(-1)?.[0][0]?.model as SemanticModel,
    deployed: (deployment: string, service: 'bq'|'spanner') =>
        fake[service].mock.calls
            .filter(c => !c[2]?.validateOnly)
            .flatMap(c => c[0] as LoadedModel[])
            .find(m => deploymentNames([m]) === deployment)?.model,
  };
}

const kindOf = (call: string) => call.split(' ')[0];
// The kinds of call the `events` outcome lists.
const EVENTS = new Set(['preflight', 'apply', 'deploy']);

async function checkPush(r: PushRun, step: PushStep, runs: PushRun[]) {
  const same = (actual: unknown, expected?: unknown[]) => {
    if (expected) expect(actual).toEqual(expand(expected, runs));
  };
  if (step.code !== undefined) expect(r.code).toBe(step.code);
  same(r.errors, step.errors);
  same(r.rejects, step.rejects);
  same(r.warnings, step.warnings);
  same(r.log, step.log);
  same(r.fake.calls.filter(c => EVENTS.has(kindOf(c))), step.events);
  const kinds = new Set(step.calls?.map(kindOf));
  same(r.fake.calls.filter(c => kinds.has(kindOf(c))), step.calls);
  for (const [service, times] of Object.entries(step.called ?? {})) {
    expect(r.fake[service as Service]).toHaveBeenCalledTimes(times);
  }
  // No catalog write, no deploy, and no BigQuery query but a dry run.
  if (step.nothingWritten) {
    expect(r.fake.apply).not.toHaveBeenCalled();
    expect(r.fake.calls.filter(c => c.startsWith('deploy '))).toEqual([]);
    expect(r.fake.query.mock.calls.filter(c => c[3] !== true)).toEqual([]);
  }
  if (step.noNetwork) expect(r.fake.calls).toEqual([]);
  await step.check?.(r);
}

// The key of a report line that starts a profile section, or undefined.
function sectionKey(line: string): string|undefined {
  if (line === '  no binding profiles; the model document is its own ' +
          "inline 'default' binding.") {
    return 'no profiles';
  }
  return /^  profile '([^']+)'(:.*)?$/.exec(line)?.[1];
}

// Checks a report against what `step` expects. `out` is what it printed.
function checkReport(out: Line[], step: ReportStep, runs: PushRun[]): void {
  const lines = texts(out, 'log', 'error');
  // Each section's errors, rebuilt from each first line and its indented lines.
  const rejects: Record<string, string[]> = {};
  let key = '', indent = '', prefix = '', models = 0;
  let found: string[]|undefined;
  for (const {stream, text} of out.filter(l => l.stream !== 'warn')) {
    const model = /^Model '([^']+)'/.exec(text)?.[1];
    if (model && models++) prefix = `${model}: `;
    const section = model ? 'model' : sectionKey(text);
    if (section !== undefined) {
      key = prefix + section;
      indent = model ? '  ' : '    ';
      found = undefined;
      if (!model) rejects[key] = [];
    } else if (text === `${indent}push rejects:`) {
      expect(stream).toBe('error');
      found = rejects[key] = [];
    } else if (found && text.startsWith(`${indent}  `)) {
      expect(stream).toBe('error');
      const error = text.slice(indent.length + 2);
      if (!error.startsWith('  ')) found.push(error);
      else found[found.length - 1] += `\n${error.slice(2)}`;
    } else {
      found = undefined;
    }
  }
  if (step.rejects) {
    expect<unknown>(rejects).toEqual(Object.fromEntries(
        Object.entries(step.rejects).map(([k, v]) => [k, expand(v, runs)])));
  }
  expect(lines.filter(l => l.trim() === 'push rejects:'))
      .toHaveLength(Object.values(rejects).filter(r => r.length).length);
  expect(texts(out, 'warn').filter(w => w.startsWith('Warning: '))).toEqual([]);
  step.check?.(lines, texts(out, 'error'), texts(out, 'warn'));
}

async function runCase(c: Case): Promise<void> {
  const cwd = process.cwd();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-two-phase-'));
  process.chdir(dir);
  try {
    const runs: PushRun[] = [];
    for (const step of [c, ...c.then ?? []]) {
      const own = step === c ? {} : step;
      writeScope(dir, {...c, ...own});
      const services = {...c.services, ...own.services};
      runs.push(await runPush(services, step.flags ?? {}));
      await checkPush(runs.at(-1)!, step, runs);
    }
    if (c.report) {
      writeScope(dir, c);
      const {out} = installRun(c.services ?? {});
      expect(await commands.profiles(c.report.flags)).toBe(c.report.code);
      checkReport(out, c.report, runs);
    }
  } finally {
    mock.restore();
    process.chdir(cwd);
    fs.rmSync(dir, {recursive: true, force: true});
  }
}

// A case overrides `shared` key by key, and `services` and `flags` entry by
// entry. A push in `then` adds its flags to `shared`'s.
export function scenarios(
    title: string, cases: Case[], shared: Omit<Case, 'name'> = {}): void {
  const merged = <T extends PushStep>(c: T) =>
      ({...c, flags: {...shared.flags, ...c.flags}});
  describe(title, () => {
    for (const c of cases) {
      test(c.name, () => runCase({
        ...shared,
        ...merged(c),
        services: {...shared.services, ...c.services},
        then: c.then?.map(merged),
      }));
    }
  });
}

// The two-phase push's messages, without the `Error: ` prefix.
export const at = (d: string) => `[commerce] deployment '${d}'`;
export const msg = {
  CHECKING: 'Checking sources in Knowledge Catalog...',
  VALIDATED: 'Validation complete; no changes applied.',
  // The refusal of each flag push no longer takes, by the flag as typed.
  // The refusal of `--profile <profile>`, which names the profile given.
  retiredProfile: (profile: string) => "'--profile' is no longer supported " +
      `on 'kcmd push'; declare a deployment with 'profile: ${profile}' under ` +
      "'deployments:' and run 'kcmd push --deployment <name>'.",
  retired: {
    '--all-profiles': "'--all-profiles' is no longer supported on 'kcmd " +
        "push'; 'kcmd push' deploys all entries under 'deployments:' by " +
        'default.',
    '--no-profile': "'--no-profile' is no longer supported on 'kcmd push'; " +
        "use '--no-deployment' to skip database deployments or " +
        "'--deployment <name>' to select one.",
    '--emit-expressions':
        "'--emit-expressions' is no longer supported on 'kcmd push'.",
    '--no-kc': "'--no-kc' is no longer supported on 'kcmd push'; every push " +
        'publishes the model to Knowledge Catalog.',
  },
  // The refusal of a combination of the --deployment flags.
  flag: {
    both: 'Cannot combine --no-deployment with --deployment.',
    bare: '--deployment names no deployment; give one or more deployment ' +
        'names, comma-separated.',
  },
  // A deployment that names a profile the model does not declare.
  unknownProfile: (d: string, profile: string, defined: string[] = []) =>
      `[commerce] model 'commerce': deployment '${d}' names unknown binding ` +
      `profile '${profile}'; ` +
      (defined.length ? `defined profiles: ${defined.join(', ')}.` :
                        'no profiles are defined for this model.'),
  spannerMetrics: (d: string) => `${at(d)} targets a Spanner graph and uses ` +
      "the model file's own bindings, but the model declares metrics, which " +
      'a Spanner graph cannot hold; name a profile with metrics_exclude: "*".',
};
