// Creating a semantic runtime: the model as authored, merged with one binding
// profile, paired with the store the deployment that uses that profile names.
//
// A semantic model on disk is a declaration. A runtime is that declaration
// made operational -- bindings applied, inheritance resolved, a store to run
// against. Every caller that does anything with a model wants the pair, so the
// pair is what this hands back, rather than a model the caller then has to
// find a store for.
//
// Both halves were the CLI's private business until an agent needed them. An
// agent skill derives its tools from the same bound model `kcmd skills-generate`
// reads, against the same store, so it has to reach them the same way -- and a
// second loader that merges profiles slightly differently is a demo that passes
// while the product fails. The CLI calls this too, so there is one answer to
// "what does this scope say" rather than one per caller.

import {AlloyDbClient} from '../../gcp/alloydb';
import * as context from '../../gcp/context';
import {CatalogClient} from '../../gcp/dataplex';
import {fileNameOf, SemanticModelLayout} from '../../layouts/semantic-model';
import {SplitLayout} from '../../layouts/split';
import {CatalogSnapshot} from '../../snapshot';
import {Sources} from '../../source';
import {SemanticModelSource} from '../../sources/semantic-model';
import {isOssie03Version, ProfileSpec, SemanticModel} from '../ir';
import {bindsThirdPartyTable, entityWord, loadSemanticModels, ModelDocument, SemanticModelError} from '../loader';
import {resolveInheritance, ResolveResult, survivingEntities} from '../resolve_inheritance';
import {DeclaredProfile, declaredProfiles, DEFAULT_PROFILE, filterExcludedMetrics, loadAlone, loadProfileFile, profileBindingInput, profileErrorMessage, profileForDocument, readProfileSpecs, reservedProfileNameError, TranspileOutcomes, undeclaredProfileError, unknownProfileMessage} from '../resolve_profiles';
import {dialectErrors, labeledFiles, sourceDialects} from '../source_dialect';
import {loadSqlEngine} from '../sql_parser';
import {bindingJoinKeyWarnings} from '../validate';

import {resolveStore, Store, withPrimaryInstance} from './store';


/**
 * A semantic model made operational: the model as authored under one binding
 * profile, and the store it runs against.
 */
export interface SemanticRuntime {
  model: SemanticModel;
  /**
   * The model file this was authored in -- the `.yaml` basename, not a path.
   * Carried so a message about this model can point at the author's file.
   */
  document: string;
  /** Where the model's data lives. Absent when this profile binds no store. */
  store?: Store;
  /** Why there is no store. Set exactly when `store` is absent. */
  storeError?: string;
  /**
   * Set when the model's deployments name a target and still no store
   * results. The target of any deployment may be in no accepted form, the
   * profile's several targets may leave the store ambiguous, the model may
   * bind a table outside its Spanner or AlloyDB store, a BigQuery graph
   * deployment that names the store may bind a table that is not a BigQuery
   * or BigLake table, or finding how to connect may fail, such as the lookup
   * of an AlloyDB cluster's primary instance. `storeError` says why.
   */
  storeFailed?: boolean;
  /**
   * Set with `storeFailed` when the model's deployments give no store
   * whatever the model is used for. One such case is a target in
   * no accepted form in any deployment. Another is several targets for the
   * profile with no single store. A table bound outside the store and a failed
   * AlloyDB lookup are not such cases.
   */
  deploymentsRejected?: boolean;
  /** Which binding profile produced this. Provenance, for messages. */
  profile: string;
  /** The entry group the model is scoped to. */
  entryGroup: string;
}


/**
 * Why this runtime cannot execute SQL DML statements, or null when it can.
 *
 * Having a store is the whole requirement. Every backend a profile can deploy
 * to -- Spanner, AlloyDB, BigQuery -- executes DML, so the kind of store is not
 * a reason to refuse an action.
 */
export function runtimeStoreError(runtime: SemanticRuntime): string|null {
  if (!runtime.store) {
    return runtime.storeError ??
        `Model '${runtime.model.name}' has no store under profile '${
            runtime.profile}'.`;
  }
  return null;
}


/** How to create the runtimes. Every field has the answer `kcmd` would give. */
export interface CreateRuntimeOptions {
  /** Directory holding `catalog.yaml`. Defaults to the current directory. */
  path?: string;
  /**
   * Binding profile to apply to each model. Defaults to the model's inline
   * bindings.
   */
  profile?: string;
  ctx?: context.ApiContext;
  /**
   * Where a non-fatal problem goes -- an unbound field, a profile that names
   * something the model does not. Defaults to `console.warn`. A caller with a
   * transcript to keep tidy can collect them instead.
   */
  onWarning?: (text: string) => void;
  /**
   * Set to refuse a scope that holds more than one model. The scope is
   * refused before any store is looked up. When this is a function, it takes
   * the number of models and returns the error.
   */
  oneModel?: boolean|((count: number) => string);
  /** The scope, already loaded. Defaults to a load of `path`. */
  snapshot?: CatalogSnapshot;
  /**
   * A check of the caller's own. It runs before the runtime loads each profile
   * file on its own, checks `oneModel` or looks up a store. When it returns
   * false, the result is an empty list.
   */
  proceed?: () => Promise<boolean>;
  /**
   * What the import that the advice to add a translated text suggests gives,
   * by model document. Without it, the advice names the command alone.
   */
  transpileOutcomes?: TranspileOutcomes;
  /**
   * Verified Spanner database dialects read by the caller (keyed by
   * `dialectLookupKey`). Spanner keys absent from this map stay assumed as
   * `SPANNER` for runtime execution without triggering Spanner transpile advice.
   */
  spannerDialects?: ReadonlyMap<string, string>;
}


/**
 * One runtime per model document in the scope, in discovery order.
 *
 * A lighter path than push's: nothing is pruned or validated for
 * deployment, because running an action needs the model as authored rather
 * than the subset a deployed graph can answer. Bindings stay optional, so a
 * purely logical model yields a runtime with no store -- readable and
 * inspectable, not runnable -- instead of an error that stops the scope.
 */
export async function createSemanticRuntimes(options: CreateRuntimeOptions = {}):
    Promise<SemanticRuntime[]|{error: string}> {
  const base = options.path ?? '.';
  const ctx = options.ctx ?? context.ApiContext.default();
  const warn = options.onWarning ?? ((text: string) => console.warn(text));

  let snapshot: CatalogSnapshot;
  try {
    snapshot = options.snapshot ?? await CatalogSnapshot.fromPath(base, ctx);
  } catch (err: any) {
    return {error: `${err?.message ?? err}`};
  }
  if (snapshot.manifest.source.type !== Sources.SEMANTIC_MODEL &&
      snapshot.manifest.source.type !== Sources.CONTEXT_SET) {
    return {error: `'${base}' is not a semantic-model scope.`};
  }
  const layout = snapshot.layout instanceof SplitLayout ?
      snapshot.layout.semantic :
      snapshot.layout as SemanticModelLayout;
  const source = snapshot.manifest.source as SemanticModelSource;
  const profile = options.profile ?? DEFAULT_PROFILE;

  const docs = layout.modelDocuments();
  if (!docs.length) return {error: 'no semantic model documents found.'};

  // Reading a GOOGLE block profile checks its field bindings for SQL, which
  // needs the SQL parser.
  try {
    await loadSqlEngine();
  } catch (err: any) {
    return {error: `${err?.message ?? err}`};
  }

  // The runtime reads every model's profiles first, as `kcmd push` does: its
  // profile files, then the profiles a vanilla model carries in its GOOGLE
  // block. It refuses the scope when
  // profileDocuments rejects a file, such as a `<model>.profile.<name>.yaml`
  // file whose `name:` does not match its file name, or when a GOOGLE block
  // profile does not load. It also refuses it when a model declares a profile
  // named `default` in any letter case.
  const profilesByDoc = new Map<string, DeclaredProfile[]>();
  // Each model's profile files alone, which an error applying one names, each
  // with the file name push gives it.
  const filesByDoc =
      new Map<string, Array<{name: string; text: string; fileName: string}>>();
  for (const doc of docs) {
    let files: Array<{name: string; text: string; fileName: string}>;
    let available: DeclaredProfile[];
    try {
      files = layout.profileDocuments(doc.name).map(
          p => ({...p, fileName: fileNameOf(layout, doc.name, p.path)}));
      available = declaredProfiles(doc, files);
    } catch (err: any) {
      return {error: err?.message ?? String(err)};
    }
    const reserved = reservedProfileNameError(doc.name, available);
    if (reserved) return {error: reserved};
    profilesByDoc.set(doc.name, available);
    filesByDoc.set(doc.name, files);
  }

  // A Cloud SQL table written as its resource name takes its dialect from its
  // Knowledge Catalog entry, looked up once for the scope before anything
  // loads. A table whose entry cannot be read stops the scope, as push does.
  // A third-party table is not looked up, since no runtime reads one, and a
  // Spanner table is SPANNER, the dialect the runtime's Spanner store speaks.
  const labeled = labeledFiles(docs, model => filesByDoc.get(model) ?? []);
  const lookup = await sourceDialects(
      labeled.map(f => f.text), new CatalogClient(ctx), {thirdParty: false});
  const {errors} = dialectErrors(labeled, lookup);
  if (errors.length) return {error: errors.join('\n')};
  const assumedDialects = new Set<string>();
  for (const key of lookup.dialects.keys()) {
    if (!key.startsWith('spanner.googleapis.com/')) continue;
    const verified = options.spannerDialects?.get(key);
    if (verified !== undefined) lookup.dialects.set(key, verified);
    else assumedDialects.add(key);
  }
  // Runtime prints join-key warnings via bindingJoinKeyWarnings (skipping
  // graph-refused joins, which `kcmd profiles --print-store` refuses).
  const siblingProfiles = new Map(
      docs.map(doc => [doc.name, readProfileSpecs(filesByDoc.get(doc.name) ?? [])]));
  const load = {
    sourceDialects: lookup.dialects,
    ...(assumedDialects.size ? {assumedDialects} : {}),
    siblingProfiles,
    transpileOutcomes: options.transpileOutcomes,
    joinKeysChecked: true,
  };

  // The model files the inline bindings are used for, loaded together.
  const inline: ModelDocument[] = [];
  // A profile applies to its model file loaded on its own, with its
  // exclusions already marked.
  const appliedByDoc = new Map<string, SemanticModel>();
  // The warnings applying each profile gave.
  const fileWarnings = new Map<string, string[]>();
  // The join key warnings push gives about the binding each model uses.
  const joinWarnings = new Map<string, string[]>();
  for (const doc of docs) {
    if (profile === DEFAULT_PROFILE) {
      inline.push(doc);
      continue;
    }
    const available = profilesByDoc.get(doc.name) ?? [];
    const res = profileForDocument(doc, available, profile, load);
    if (res.kind === 'missing') {
      return {error: unknownProfileMessage(profile, doc.name, res.declared)};
    }
    if (res.kind === 'error') {
      return {
        error: profileErrorMessage(
            doc.name, res, profile, filesByDoc.get(doc.name) ?? []),
      };
    }
    fileWarnings.set(doc.name, res.warnings);
    appliedByDoc.set(doc.name, res.model);
    if (isOssie03Version(res.model.version)) {
      const chosen = available.find(p => p.name === profile)!;
      // Re-reads `doc` once at startup rather than widening profileForDocument's
      // return shape across its callers.
      const base = loadAlone(doc, load).models[0].model;
      const input = profileBindingInput(chosen, filesByDoc.get(doc.name) ?? [], doc.name);
      joinWarnings.set(doc.name, bindingJoinKeyWarnings(base, doc.name, input));
    }
  }

  const loaded = loadSemanticModels(inline, {bindingOptional: true, ...load});
  if (loaded.error) return {error: loaded.error};
  const loadedByDoc = new Map(loaded.models.map(m => [m.document, m.model]));
  for (const [document, model] of loadedByDoc) {
    joinWarnings.set(document, bindingJoinKeyWarnings(model, document));
  }
  // In the order of the documents, as one load of them all gives. The load
  // prefixes each warning with its document's name. Push prints the join key
  // warnings after the load's.
  for (const doc of docs) {
    const own = fileWarnings.get(doc.name) ??
        loaded.warnings.filter(w => w.startsWith(`[${doc.name}] `));
    for (const w of [...own, ...joinWarnings.get(doc.name) ?? []]) {
      warn(`Warning: ${w}`);
    }
  }
  const models = docs.flatMap(doc => {
    const model = appliedByDoc.get(doc.name) ?? loadedByDoc.get(doc.name);
    return model ? [{document: doc.name, model}] : [];
  });

  // A deployment that names a profile the model does not declare would be
  // used by no profile. Push refuses it too.
  for (const {document, model} of models) {
    const declared = (profilesByDoc.get(document) ?? []).map(p => p.name);
    const error = undeclaredProfileError(document, model, declared);
    if (error) return {error};
  }
  if (options.proceed && !await options.proceed()) return [];

  // Push then loads every profile file, whichever profile it deploys, and
  // refuses one that does not load. The runtime keeps each profile it loads,
  // by document and profile name.
  const specsByDoc = new Map<string, Map<string, ProfileSpec>>();
  for (const doc of docs) {
    const specs = new Map<string, ProfileSpec>();
    specsByDoc.set(doc.name, specs);
    for (const p of filesByDoc.get(doc.name) ?? []) {
      try {
        specs.set(p.name, loadProfileFile(p.text, p.name, {skipActions: true}));
      } catch (err) {
        if (!(err instanceof SemanticModelError)) throw err;
        return {error: `[${p.fileName}] ${err.message}`};
      }
    }
  }

  // kcmd has no engine that reads a third-party table.
  for (const {document, model} of models) {
    const excluded = new Set(model.excludedEntities ?? []);
    const bound = (model.entities ?? []).find(
        e => !excluded.has(e.name) && bindsThirdPartyTable(e));
    if (bound) {
      return {
        error: `[${document}] model '${model.name}' binds ${
            entityWord(model)} '${bound.name}' to third-party table '${
            bound.authoredSource}', and kcmd has no engine for a ` +
            `third-party table.`,
      };
    }
  }

  if (options.oneModel && models.length > 1) {
    return {
      error: typeof options.oneModel === 'function' ?
          options.oneModel(models.length) :
          `this scope holds ${models.length} models, which may name ` +
              `different databases, so there is no single store. Narrow ` +
              `the scope to one model.`,
    };
  }

  // Inheritance is resolved for the same reason both push legs resolve it: an
  // inherited field is a field, and every reader downstream reads
  // `entity.fields`. The runtime is the reader where skipping it is unsafe
  // rather than merely incomplete. It would not see a subtype's inherited
  // `name`, so resolving a reference by name would report a row missing that
  // is there; and it would not see an inherited key's TYPE, so the check that
  // refuses a generated UUID for an Integer key would read the key as a
  // String, pass, and let the store take the mismatch instead.
  const runtimes: SemanticRuntime[] = [];
  const alloyDb = new AlloyDbClient(ctx);
  for (const {document, model: authored} of models) {
    const excludedEntities = new Set(authored.excludedEntities ?? []);
    const excludedMetrics = new Set(authored.excludedMetrics ?? []);
    if (excludedEntities.size || excludedMetrics.size) {
      authored.metrics =
          filterExcludedMetrics(authored, excludedEntities, excludedMetrics);
    }
    if (excludedEntities.size) {
      authored.entities =
          survivingEntities(authored.entities ?? [], excludedEntities);
      authored.relationships = (authored.relationships ?? []).filter(
          r => !excludedEntities.has(r.source.entity) &&
              !excludedEntities.has(r.destination.entity));
    }
    if (excludedMetrics.size) {
      for (const e of authored.entities ?? []) {
        if (e.metrics?.length) {
          e.metrics = e.metrics.filter(
              m => !excludedMetrics.has(`${e.name}.${m.name}`));
        }
      }
    }
    // The store is the one the profile's deployments name. Finding it reads
    // only the deployment targets and the tables the model binds, which
    // inheritance does not change. Push's check for a table outside a
    // deployment's database reads the profiles the model declares.
    const specs = (profilesByDoc.get(document) ?? []).flatMap(p => {
      const spec =
          'spec' in p ? p.spec : specsByDoc.get(document)!.get(p.name);
      return spec ? [spec] : [];
    });
    const chosen = resolveStore(authored, specs, profile, document);
    // Resolving throws on an `extends` that names an entity the model does
    // not declare, on a cycle, on a field inherited from two unrelated
    // ancestors, and on two fields of one entity whose names differ only in
    // case. The loader lets each through, and push reports it as an
    // error. An AlloyDB database runs an inherited text as PostgreSQL, where
    // `#` starts no comment.
    let resolved: ResolveResult;
    try {
      resolved = resolveInheritance(
          authored,
          !('error' in chosen) && chosen.kind === 'alloydb' ? 'POSTGRES' :
                                                              undefined);
    } catch (err: any) {
      const message = `${err?.message ?? err}`;
      return {
        error: `[${document}] model '${authored.name}': ${message}${
            message.endsWith('.') ? '' : '.'}`,
      };
    }
    if (excludedEntities.size) {
      resolved.model.entities = (resolved.model.entities ?? []).filter(
          e => !excludedEntities.has(e.name));
      delete resolved.model.excludedEntities;
    }
    for (const w of resolved.warnings) warn(`Warning: ${w}`);
    // An AlloyDB database is reached through its cluster's primary instance.
    const runtime: SemanticRuntime = {
      model: resolved.model,
      document,
      profile,
      entryGroup: source.entryGroup,
    };
    if ('error' in chosen) {
      runtime.storeError = chosen.error;
      if (chosen.named) runtime.storeFailed = true;
      if (chosen.rejected) runtime.deploymentsRejected = true;
    } else {
      const store = await withPrimaryInstance(chosen, alloyDb);
      if ('error' in store) {
        runtime.storeError = store.error;
        runtime.storeFailed = true;
      } else {
        runtime.store = store;
      }
    }
    runtimes.push(runtime);
  }
  return runtimes;
}
