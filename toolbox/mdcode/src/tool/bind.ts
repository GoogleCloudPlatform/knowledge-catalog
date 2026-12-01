// `kcmd bind`: propose a binding profile from the raw warehouse (see
// docs/semantic-model/bind.md and src/libts/semantic/bind/).
//
//   kcmd bind --profile bigquery --scan my-project.ps_* [--from-catalog]
//             [--accept-review] [--enforce-constraints] [--no-profile-data]
//             [--exclude <glob>]...
//
// Reads the logical model (the scope's model documents, a --model file, or
// the model pulled from Knowledge Catalog with --from-catalog), scans the
// datasets' INFORMATION_SCHEMA (or a --scan-file), scores every entity
// against every table, profiles the chosen tables, writes
// `<model>.profile.<profile>.yaml` and `bind_report.md` beside `<model>.yaml`,
// and upserts `deployments:` on `<model>.yaml` when `--deployment-target` is
// given.
//
// Exit code: 0 when every decision was accepted; 2 when something needs a
// person (an entity to review, an unbound entity, a proposed normalize rule)
// and --accept-review was not given; 1 on a usage, load, scan or profile
// error.

import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import * as kcmd from '../libts';
import {BigQueryClient, QueryResponse} from '../libts/gcp/bigquery';
import * as context from '../libts/gcp/context';
import * as dataplex from '../libts/gcp/dataplex';
import {SemanticModelLayout} from '../libts/layouts/semantic-model';
import {SplitLayout} from '../libts/layouts/split';
import {BindRunMeta, ModelBindResult, renderBindReport, renderProfileYaml} from '../libts/semantic/bind/report';
import {bindDocument, catalogSearchHits, checkProfile, enforceableEntities, MultiRowQueryFn, QueryFn, runScan} from '../libts/semantic/bind/run';
import {CatalogScan, filterScan, parseScanPattern, readScanFile, ScanPattern, ScanTable, tableRef, targetDataset, validateScanLocation} from '../libts/semantic/bind/scan';
import {bindSummary} from '../libts/semantic/bind/score';
import {bigQueryGraphTargets} from '../libts/semantic/deployment_target';
import {asResourceName, loadModels, modelDocumentVersion, OSSIE_VERSION} from '../libts/semantic/loader';
import {serializeModelFiles} from '../libts/semantic/osi_converter';
import * as bqProfile from '../libts/semantic/profile_bigquery';
import {pullKnowledgeCatalog} from '../libts/semantic/pull_kc';
import {DEFAULT_PROFILE, plainCopy} from '../libts/semantic/resolve_profiles';
import {loadSqlEngine} from '../libts/semantic/sql_parser';
import {errorText} from '../libts/semantic/validate_bigquery';
import {documentValue} from '../libts/semantic/yaml_options';
import {linkNodes, parseForUpdate, updateText} from '../libts/semantic/yaml_update';
import {Sources} from '../libts/source';
import {SemanticModelSource} from '../libts/sources/semantic-model';

export interface BindOptions {
  /** The profile to write (default `bigquery`). */
  profile?: string|boolean;
  /** `project.dataset_glob` (or exact `project.dataset`) to scan; repeatable. */
  scan?: string|string[];
  /** Read the scan from a file (bind_scan.json, or a COLUMNS CSV export). */
  scanFile?: string;
  /** A model document to bind instead of the scope's. */
  model?: string;
  /** Bind the model pulled from Knowledge Catalog. */
  fromCatalog?: boolean;
  /** Accept every review item (best candidate, proposed normalize rules). */
  acceptReview?: boolean;
  /**
   * Write `hydration.constraints: enforce` on every entity whose node view
   * applies or reports one of the model's constraints.
   */
  enforceConstraints?: boolean;
  /** cac's `--no-profile-data`: false skips step 3. */
  profileData?: boolean;
  /** Dataset globs to leave out of the scan; repeatable. */
  exclude?: string|string[];
  /** Consider views, not only base tables. */
  includeViews?: boolean;
  /** Search Knowledge Catalog for each entity's names (the 0.10 signal). */
  kcSearch?: boolean;
  /** BigQuery location of the scanned datasets (default US). */
  location?: string;
  /** Project the query jobs run in (default the scanned project). */
  project?: string;
  label?: string|string[];
  /** Cap bytes billed per BigQuery query job (`--max-bytes-billed`). */
  maxBytesBilled?: string|number;
  /** Alias for `maxBytesBilled` for direct programmatic callers. */
  maximumBytesBilled?: string|number;
  /** The deployment target for this profile (its dataset is excluded). */
  deploymentTarget?: string;
  /** Directory for bind_report.md and bind_scan.json (default: beside `<model>.yaml`). */
  out?: string;
  cwd?: string;
}

interface BindDoc {
  name: string;
  text: string;
  modelFile: string;
  profilePath: (profileName: string) => string;
  ensureModelOnDisk?: boolean;
}

function apiContext(): context.ApiContext {
  try {
    return context.ApiContext.default();
  } catch {
    const read = (cmd: string) => {
      try {
        return cp.execSync(cmd, {stdio: ['ignore', 'pipe', 'ignore']})
            .toString()
            .trim();
      } catch {
        return '';
      }
    };
    const project = process.env.CLOUDSDK_CORE_PROJECT ||
        read('gcloud -q config get-value project');
    const token =
        read('gcloud -q auth application-default print-access-token');
    return new context.ApiContext(project, 'global', token);
  }
}

function list(v: string|string[]|undefined): string[] {
  return v === undefined ? [] : (Array.isArray(v) ? v : [v]).map(String);
}

async function scopeDocs(
    root: string, ctx: context.ApiContext,
    fromCatalog: boolean): Promise<{docs: BindDoc[]; project?: string}|{error: string}> {
  let snapshot: kcmd.CatalogSnapshot;
  try {
    snapshot = await kcmd.CatalogSnapshot.fromPath(root, ctx);
  } catch (err: any) {
    return {error: String(err?.message ?? err)};
  }
  const isSplit = snapshot.layout instanceof SplitLayout;
  if (!isSplit && snapshot.manifest.source.type !== Sources.SEMANTIC_MODEL) {
    return {
      error: 'bind runs in a semantic-model scope (or pass --model <file>).',
    };
  }
  const layout: SemanticModelLayout = isSplit ?
      (snapshot.layout as SplitLayout).semantic :
      snapshot.layout as SemanticModelLayout;
  const source = snapshot.manifest.source as SemanticModelSource;
  if (!fromCatalog) {
    const docs = layout.modelDocuments().map(d => ({
      ...d,
      modelFile: layout.modelPath(d.name),
      profilePath: (p: string) => layout.profilePath(d.name, p),
    }));
    if (!docs.length) return {error: 'no semantic model documents found.'};
    return {docs, project: source.project};
  }
  const pulled = await pullModelDocs(new dataplex.CatalogClient(ctx), source);
  for (const w of pulled.warnings) console.warn(`Warning: ${w}`);
  if (!pulled.docs.length) {
    return {error: 'Knowledge Catalog holds no semantic model for this scope.'};
  }
  return {
    docs: pulled.docs.map(d => {
      const modelFile = layout.modelPath(d.name);
      return {
        ...d,
        modelFile,
        profilePath: (p: string) => layout.profilePath(d.name, p),
        ensureModelOnDisk: !fs.existsSync(modelFile),
      };
    }),
    project: source.project,
  };
}

/**
 * The scope's model(s) as pulled from Knowledge Catalog using V2 aspects,
 * serialized as logical model documents (`<model>.yaml`).
 */
export async function pullModelDocs(
    catalog: dataplex.CatalogClient,
    source: Pick<SemanticModelSource, 'project'|'location'|'entryGroup'>):
    Promise<{docs: {name: string; text: string}[]; warnings: string[]}> {
  const pulled = await pullKnowledgeCatalog(catalog, {
    project: source.project,
    location: source.location,
    entryGroup: source.entryGroup,
  });
  return {
    docs: pulled.models.map(m => {
      const {files} = serializeModelFiles(m, {logical: true});
      const modelFile =
          files.find(f => f.fileName === `${m.name}.yaml`) ?? files[0];
      return {name: m.name, text: modelFile.content};
    }),
    warnings: pulled.warnings,
  };
}

/**
 * Upserts a `deployments:` entry `{name: profileName, target, profile: profileName}`
 * into `modelText`, stripping any leading `//` on `target` and preserving the
 * rest of the YAML file byte-for-byte.
 */
export function upsertModelDeployment(
    modelText: string, profileName: string, target: string): string {
  const normalized = asResourceName(target.trim());
  const {document, text} = parseForUpdate(modelText);
  const value = plainCopy(documentValue(text, document)) as any;
  const links = linkNodes(value, document.contents);
  const isVanilla = modelDocumentVersion(text) === OSSIE_VERSION;
  const models = Array.isArray(value?.semantic_model) ? value.semantic_model : [];
  for (const m of models) {
    if (!m || typeof m !== 'object') continue;
    let owner: any = m;
    let googleExt: any;
    if (isVanilla) {
      const exts = Array.isArray(m.custom_extensions) ?
          m.custom_extensions :
          (m.custom_extensions = []);
      googleExt = exts.find(
          (x: any) => x && typeof x === 'object' && x.vendor_name === 'GOOGLE');
      if (!googleExt) {
        googleExt = {vendor_name: 'GOOGLE', data: '{}'};
        exts.push(googleExt);
      }
      if (typeof googleExt.data === 'string') {
        let parsed: unknown;
        try {
          parsed = JSON.parse(googleExt.data);
        } catch (err) {
          throw new Error(
              `model '${m.name ?? '?'}': GOOGLE custom_extensions.data is not ` +
              `valid JSON: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error(
              `model '${m.name ?? '?'}': GOOGLE custom_extensions.data must ` +
              `decode to a JSON object`);
        }
        owner = parsed;
      } else if (googleExt.data && typeof googleExt.data === 'object' &&
                 !Array.isArray(googleExt.data)) {
        owner = googleExt.data;
      } else {
        throw new Error(
            `model '${m.name ?? '?'}': GOOGLE custom_extensions.data must be ` +
            `a JSON object string`);
      }
    }
    const deployments = Array.isArray(owner.deployments) ?
        owner.deployments :
        (owner.deployments = []);
    const existing = deployments.find(
        (d: any) => d && typeof d === 'object' &&
            (d.profile === profileName || d.name === profileName));
    if (existing) {
      existing.target = normalized;
      existing.profile = profileName;
    } else {
      deployments.push(
          {name: profileName, target: normalized, profile: profileName});
    }
    if (isVanilla && googleExt) {
      // Vanilla Ossie (`0.2.0.dev0`) strictly requires custom_extensions[].data
      // to be a JSON-encoded string (loader.ts customExtensionSchema).
      googleExt.data = JSON.stringify(owner);
    }
  }
  return updateText(text, document, value, links);
}

// Runs a multi-row BigQuery query (paginating through every page via
// getQueryResults) so large INFORMATION_SCHEMA scans never truncate or hit the
// 10 MB single-cell limit.
async function runScanQuery(
    client: BigQueryClient, project: string, sql: string,
    options: bqProfile.ProfileRunOptions):
    Promise<{rows: Array<Record<string, string|null>>}|{error: string}> {
  const started = await client.query(
      project, sql, options.location, false, undefined, options.labels,
      options.maximumBytesBilled);
  if (started.status !== 200 || !started.result) {
    return {error: errorText(started.message, started.status)};
  }
  let res: QueryResponse = started.result;
  const jobId = res.jobReference?.jobId;
  const loc = res.jobReference?.location ?? options.location;
  const maxPolls = options.maxPolls ?? 60;
  for (let polls = 0; res.jobComplete === false && jobId && polls < maxPolls;
       polls++) {
    const next = await client.getQueryResults(project, jobId, loc, 1000);
    if (next.status !== 200 || !next.result) {
      return {error: errorText(next.message, next.status)};
    }
    res = next.result;
  }
  if (res.jobComplete === false) return {error: `job ${jobId} did not complete`};
  const collect = (page: QueryResponse): Array<Record<string, string|null>> => {
    const names: string[] =
        (page.schema?.fields ?? []).map((f: {name: string}) => f.name);
    const raw = (page.rows ?? []) as Array<{f: Array<{v: unknown}>}>;
    return raw.map(r => {
      const obj: Record<string, string|null> = {};
      r.f.forEach((c, i) => {
        obj[names[i] ?? `f${i}`] =
            c.v === null || c.v === undefined ? null : String(c.v);
      });
      return obj;
    });
  };
  const rows = collect(res);
  let pageToken = res.pageToken as string|undefined;
  let pages = 0;
  while (pageToken && jobId && pages < 500) {
    pages++;
    const next =
        await client.getQueryResults(project, jobId, loc, 1000, pageToken);
    if (next.status !== 200 || !next.result) {
      return {error: errorText(next.message, next.status)};
    }
    rows.push(...collect(next.result));
    const nextToken = next.result.pageToken as string|undefined;
    if (nextToken === pageToken) break;
    pageToken = nextToken;
  }
  return {rows};
}

function existingProfileTarget(
    modelText: string, profileName: string): string|undefined {
  try {
    const models = loadModels(modelText, {bindingOptional: true}).models;
    for (const m of models) {
      const forProfile = (m.deployments ?? [])
                             .filter(
                                 d => (d.profile ?? DEFAULT_PROFILE) ===
                                         profileName ||
                                     d.name === profileName);
      if (forProfile.length) return forProfile[0].target;
      const firstBq = bigQueryGraphTargets(m).targets[0];
      if (firstBq) return firstBq.uri;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export async function bind(options: BindOptions = {}): Promise<number> {
  const profileName =
      typeof options.profile === 'string' ? options.profile : 'bigquery';
  if (!/^[A-Za-z0-9_-]+$/.test(profileName) ||
      profileName.toLowerCase() === DEFAULT_PROFILE) {
    console.error(
        `Error: --profile must be a named profile (not '${DEFAULT_PROFILE}'); got '${profileName}'.`);
    return 1;
  }
  const rawScans = list(options.scan);
  if (!rawScans.length && !options.scanFile) {
    console.error(
        'Error: pass --scan <project>.<dataset glob> (or --scan-file <file>).');
    return 1;
  }
  const patterns: ScanPattern[] = [];
  for (const raw of rawScans) {
    const p = parseScanPattern(raw);
    if ('error' in p) {
      console.error(`Error: ${p.error}.`);
      return 1;
    }
    patterns.push(p);
  }
  const primaryPattern = patterns[0];
  const labels = bqProfile.parseJobLabels(options.label);
  if ('error' in labels) {
    console.error(`Error: ${labels.error}.`);
    return 1;
  }
  try {
    await loadSqlEngine();
  } catch (err: any) {
    console.error(
        `Error: the SQL parser could not be loaded: ${err.message || err}`);
    return 1;
  }
  const root = options.cwd ?? '.';
  let location: string;
  try {
    location = validateScanLocation(options.location ?? 'US');
  } catch (e) {
    console.error(`Error: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  const ctx = apiContext();

  let docs: BindDoc[];
  let scopeProject: string|undefined;
  if (options.model) {
    if (options.fromCatalog) {
      console.error('Error: --model and --from-catalog cannot be combined.');
      return 1;
    }
    const file = path.resolve(root, options.model);
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      console.error(`Error: could not read ${file}: ${
          e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
    const stem = path.basename(file).replace(/\.(ya?ml|json)$/i, '');
    const dir = path.dirname(file);
    docs = [{
      name: stem,
      text,
      modelFile: file,
      profilePath: (p: string) => path.join(dir, `${stem}.profile.${p}.yaml`),
    }];
  } else {
    const scoped = await scopeDocs(root, ctx, !!options.fromCatalog);
    if ('error' in scoped) {
      console.error(`Error: ${scoped.error}`);
      return 1;
    }
    docs = scoped.docs;
    scopeProject = scoped.project;
  }

  const credentials = !!ctx.token;
  const jobProject = options.project ?? primaryPattern?.project ?? ctx.project;
  const client = credentials ? new BigQueryClient(ctx) : undefined;
  const rawMaxBytes = options.maxBytesBilled ?? options.maximumBytesBilled;
  let maximumBytesBilled: string|undefined;
  if (rawMaxBytes !== undefined) {
    const s = String(rawMaxBytes).trim();
    if (!/^[1-9]\d*$/.test(s)) {
      console.error(
          `Error: --max-bytes-billed must be a positive integer byte count; got '${
              rawMaxBytes}'.`);
      return 1;
    }
    maximumBytesBilled = s;
  }
  const bqOpts: bqProfile.ProfileRunOptions = {
    location,
    labels: labels.labels,
    ...(maximumBytesBilled !== undefined ? {maximumBytesBilled} : {}),
  };
  const query: QueryFn|undefined = client && jobProject ?
      sql => bqProfile.runProfileQuery(client, jobProject, sql, bqOpts) :
      undefined;
  const scanQuery: MultiRowQueryFn|undefined = client && jobProject ?
      sql => runScanQuery(client, jobProject, sql, bqOpts) :
      undefined;
  let scan: CatalogScan;
  try {
    if (options.scanFile) {
      scan = readScanFile(
          fs.readFileSync(path.resolve(root, options.scanFile), 'utf8'),
          primaryPattern?.project ?? scopeProject ?? ctx.project);
    } else {
      if (!scanQuery) {
        console.error(
            'Error: the scan needs credentials (gcloud auth application-default login).');
        return 1;
      }
      const seen = new Map<string, ScanTable>();
      for (const pat of patterns) {
        const part = await runScan(pat, location, scanQuery);
        for (const t of part.tables) seen.set(tableRef(t), t);
      }
      scan = {
        tables: [...seen.values()].sort(
            (a, b) => a.dataset.localeCompare(b.dataset) ||
                a.table.localeCompare(b.table)),
      };
    }
  } catch (e) {
    console.error(`Error: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }

  let failed = false;
  let review = 0;
  for (const doc of docs) {
    const profileFile = doc.profilePath(profileName);
    const localModelText =
        fs.existsSync(doc.modelFile) ? fs.readFileSync(doc.modelFile, 'utf8') : doc.text;
    const rawTarget = options.deploymentTarget ?
        asResourceName(options.deploymentTarget) :
        existingProfileTarget(localModelText, profileName);
    const excluded = [...list(options.exclude)];
    const td = targetDataset(rawTarget);
    if (td) excluded.push(td);
    const {tables, dropped} = filterScan(scan, {
      exclude: excluded,
      includeViews: options.includeViews,
      datasetGlobs: patterns.length ? patterns.map(p => p.datasetGlob) : undefined,
    });
    console.log(`[${doc.name}] ${tables.length} table(s) to consider${
        dropped.length ? `, ${dropped.length} dropped` : ''}.`);

    let kcHits: Map<string, Set<string>>|undefined;
    if (options.kcSearch && credentials) {
      const models = loadModels(doc.text, {bindingOptional: true}).models;
      kcHits = new Map();
      for (const m of models) {
        for (const [k, v] of await catalogSearchHits(
                 ctx, primaryPattern?.project ?? ctx.project, m, tables)) {
          kcHits.set(k, v);
        }
      }
    }

    const profileData = options.profileData !== false;
    if (profileData && !query) {
      console.warn('Warning: no credentials; binding without profiling the data.');
    }
    let bound;
    try {
      bound = await bindDocument(
          {
            modelText: doc.text,
            docName: doc.name,
            tables,
            profileName,
            profileData,
            defaultProject: primaryPattern?.project ?? scopeProject,
            kcHits,
          },
          query);
    } catch (e) {
      console.error(`Error: [${doc.name}] ${
          e instanceof Error ? e.message : String(e)}`);
      failed = true;
      continue;
    }

    let effectiveModelText: string;
    try {
      effectiveModelText = options.deploymentTarget ?
          upsertModelDeployment(
              localModelText, profileName, options.deploymentTarget) :
          localModelText;
    } catch (e) {
      console.error(`Error: [${doc.name}] ${
          e instanceof Error ? e.message : String(e)}`);
      failed = true;
      continue;
    }

    const meta: BindRunMeta = {
      profile: profileName,
      scan: rawScans.length ? rawScans.join(', ') : options.scanFile!,
      tablesScanned: tables.length,
      dropped,
      acceptReview: !!options.acceptReview,
      deploymentTarget: rawTarget,
    };
    let profileText = renderProfileYaml(bound.results, meta, bound.models);
    if (options.enforceConstraints) {
      const enforce = enforceableEntities(
          effectiveModelText, profileText, profileName, doc.name,
          primaryPattern?.project ?? scopeProject);
      meta.enforceConstraints = enforce;
      profileText = renderProfileYaml(bound.results, meta, bound.models);
      console.log(
          `[${doc.name}] constraints enforced in ${enforce.size} node view(s).`);
    }
    const reportText = renderBindReport(bound.results, bound.models, meta);

    // Validate the generated profile and updated model BEFORE mutating disk,
    // so a broken profile never overwrites `<model>.yaml` or the profile file.
    const errors = checkProfile(
        effectiveModelText, profileText, profileName, doc.name,
        primaryPattern?.project ?? scopeProject);
    for (const r of bound.results) {
      printSummary(r);
      for (const w of r.warnings) console.warn(`Warning: [${r.model}] ${w}`);
      if (!options.acceptReview) review += reviewItems(r);
    }
    if (errors.length) {
      for (const e of errors) {
        console.error(`Error: [${doc.name}] the generated profile failed validation: ${e}`);
      }
      failed = true;
      continue;
    }

    const modelDir = path.dirname(profileFile);
    const outDir = options.out ? path.resolve(root, options.out) : modelDir;
    const prefix = docs.length > 1 ? `${doc.name}.` : '';
    const reportFile = path.join(outDir, `${prefix}bind_report.md`);
    const scanFile = path.join(outDir, `${prefix}bind_scan.json`);
    try {
      fs.mkdirSync(modelDir, {recursive: true});
      fs.mkdirSync(outDir, {recursive: true});
      if (doc.ensureModelOnDisk || options.deploymentTarget) {
        fs.writeFileSync(doc.modelFile, effectiveModelText);
      }
      fs.writeFileSync(profileFile, profileText);
      fs.writeFileSync(reportFile, reportText);
      fs.writeFileSync(scanFile, `${JSON.stringify(scan, null, 2)}\n`);
    } catch (e) {
      console.error(`Error: could not write: ${
          e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
    console.log(`Wrote ${profileFile}, ${reportFile} and ${scanFile}.`);
  }
  if (failed) return 1;
  if (review) {
    console.log(
        `\n${review} item(s) need review (see bind_report.md); rerun with --accept-review to accept them.`);
    return 2;
  }
  return 0;
}

function reviewItems(r: ModelBindResult): number {
  const s = bindSummary(r.bindings);
  let pending = 0;
  for (const p of r.proposals.values()) pending += p.normalize.length;
  return s.counts.needs_review + s.counts.unbound + pending;
}

function printSummary(r: ModelBindResult): void {
  const s = bindSummary(r.bindings);
  console.log(
      `[${r.model}] ${s.counts.auto} bound, ${s.counts.derived} derived, ${
          s.counts.needs_review} need review, ${
          s.counts.unbound} unbound of ${s.concrete} concrete entities (${
          Math.round(100 * s.acceptedShare)}% accepted); ${
          s.counts.vocabulary} vocabularies, ${
          s.counts.no_table} without a table.`);
  if (r.notProfiled) {
    console.log(`[${r.model}] data not profiled: ${r.notProfiled}.`);
  }
}
