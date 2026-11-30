// Pruning a model down to what is physically bound (proposed: `kcmd owl import
// --prune-unbound`).
//
// A large ontology declares far more classes than any one deployment binds to
// tables: upper-ontology concepts, classes another team owns, vocabulary the
// model only refers to. Importing all of them yields a model whose entities
// mostly have no table, which bloats Knowledge Catalog, skills and every
// review. Pruning keeps exactly what a deployment can use:
//
//   * the BOUND entities -- those a binding profile (or inline bindings) gives
//     a `source`;
//   * their ANCESTORS (transitive `extends`) -- they survive as labels on the
//     bound subtypes, and their fields flatten down;
//   * the DEFINED entities over them -- an entity with a `definition` whose
//     base (the nearest non-defined ancestor) is kept: it is a membership
//     filter over a kept table, not a table of its own.
//
// Everything else is removed, together with what refers to it: relationships
// with a removed endpoint, abstract relationships left with no sub-relationship,
// `extends` references to a removed relationship, constraints whose rule names
// a removed entity or relationship, and glossary `defines` links to a removed
// entity (the term itself stays: it is vocabulary). Pure: the input model is not
// modified.

import * as YAML from 'yaml';

import {Constraint, Entity, GlossaryTerm, Metric, Relationship, SemanticModel} from './ir';
import {blankStringLiterals} from './sql_expr_utils';

/** What pruneUnbound kept and removed. */
export interface PruneResult {
  model: SemanticModel;
  kept: {
    bound: string[];
    ancestors: string[];
    defined: string[];
    vocabularies?: string[];
  };
  pruned: {
    entities: string[];
    relationships: string[];
    metrics: string[];
    constraints: string[];
    // Glossary `defines` links removed because they named a pruned entity or
    // metric.
    glossaryLinks: string[];
  };
  // Bound names that are not entities of the model (a typo, a class folded
  // away, a profile for another model).
  warnings: string[];
}

/**
 * Prunes `model` to the entities in `bound`, their ancestors and the defined
 * entities over them (see the file comment). `bound` names entities; names not
 * in the model are reported in `warnings` and otherwise ignored.
 */
export function pruneUnbound(
    model: SemanticModel, bound: Iterable<string>): PruneResult {
  const warnings: string[] = [];
  const byName = new Map(model.entities.map(e => [e.name, e]));

  const boundSet = new Set<string>();
  for (const name of bound) {
    if (byName.has(name)) {
      boundSet.add(name);
    } else {
      warnings.push(
          `the binding binds '${name}', which is not an entity of model '${
              model.name}'; ignored.`);
    }
  }

  // Bound entities and their ancestors, breadth-first.
  const keep = new Set<string>(boundSet);
  const ancestors: string[] = [];
  const queue = [...boundSet];
  while (queue.length) {
    const next = byName.get(queue.shift()!);
    for (const parent of next?.extends ?? []) {
      if (keep.has(parent) || !byName.has(parent)) continue;
      keep.add(parent);
      ancestors.push(parent);
      queue.push(parent);
    }
  }

  // Defined entities whose base is kept. A defined entity's chain of defined
  // parents shares its base, so those are kept by the same test.
  const defined: string[] = [];
  for (const e of model.entities) {
    if (!e.definition || keep.has(e.name)) continue;
    const base = definedBase(e, byName);
    if (base !== undefined && keep.has(base)) defined.push(e.name);
  }
  for (const d of defined) keep.add(d);

  // Tableless vocabularies (`Entity.members !== undefined`) intentionally have
  // no `source:` in a binding profile (BigQuery generates `vocab_<entity>`).
  // Keep every vocabulary connected to a kept entity by a relationship (along
  // with any ancestors it may extend), iterating to a fixed point.
  const vocabularies: string[] = [];
  for (let added = true; added;) {
    added = false;
    for (const r of model.relationships) {
      const srcKept = keep.has(r.source.entity);
      const dstKept = keep.has(r.destination.entity);
      if (srcKept === dstKept) continue;
      const otherName = srcKept ? r.destination.entity : r.source.entity;
      const other = byName.get(otherName);
      if (!other || other.members === undefined || keep.has(other.name)) {
        continue;
      }
      keep.add(other.name);
      vocabularies.push(other.name);
      added = true;
      const vQueue = [other.name];
      while (vQueue.length) {
        const cur = byName.get(vQueue.shift()!);
        for (const parent of cur?.extends ?? []) {
          if (keep.has(parent) || !byName.has(parent)) continue;
          keep.add(parent);
          ancestors.push(parent);
          vQueue.push(parent);
        }
      }
    }
  }

  const entities = model.entities.filter(e => keep.has(e.name));
  const prunedEntities =
      model.entities.filter(e => !keep.has(e.name)).map(e => e.name);
  const prunedEntitySet = new Set(prunedEntities);

  // Relationships: both ends kept. Then iteratively drop:
  //   - abstract relationships whose sub-relationships were all pruned (they
  //     only labelled those);
  //   - derived relationships whose `via` chain references any pruned step.
  const hadChildren =
      new Set(model.relationships.flatMap(r => r.extends ?? []));
  let relationships =
      model.relationships.filter(
          r => keep.has(r.source.entity) && keep.has(r.destination.entity));
  for (let changed = true; changed;) {
    changed = false;
    const keptStepNames = new Set<string>();
    for (const r of relationships) {
      keptStepNames.add(r.name);
      if (r.inverse) keptStepNames.add(r.inverse);
    }
    const parents = new Set(relationships.flatMap(r => r.extends ?? []));
    const next = relationships.filter(r => {
      if (r.abstract && hadChildren.has(r.name) && !parents.has(r.name)) {
        return false;
      }
      if (r.via?.some(step => !keptStepNames.has(step.relationship))) {
        return false;
      }
      return true;
    });
    if (next.length !== relationships.length) {
      relationships = next;
      changed = true;
    }
  }
  const keptRels = new Set(relationships.map(r => r.name));
  relationships = relationships.map(r => withoutDanglingExtends(r, keptRels));
  const prunedRelationships = model.relationships.filter(r => !keptRels.has(r.name));
  const prunedRelNames = new Set(
      prunedRelationships.flatMap(
          r => r.inverse ? [r.name, r.inverse] : [r.name]));

  // Metrics that anchor on or qualify fields of a pruned entity go too, so the
  // pruned model never retains dangling metric references.
  const allEntityNames = new Set(model.entities.map(e => e.name));
  const metrics: Metric[] = [];
  const prunedMetrics: string[] = [];
  for (const m of model.metrics ?? []) {
    if (metricReferencesPruned(m, prunedEntitySet, allEntityNames)) {
      prunedMetrics.push(m.name);
    } else {
      metrics.push(m);
    }
  }
  const prunedMetricSet = new Set(prunedMetrics);

  // Constraints that reference a pruned entity or relationship (or a pruned
  // relationship's inverse) via structured tokens (`Entity.field`, OWL/SHACL
  // provenance, or canonical rule subject/relationship slots) -- never raw
  // whole-word scanning across English prose.
  const constraints: Constraint[] = [];
  const prunedConstraints: string[] = [];
  for (const c of model.constraints ?? []) {
    if (constraintReferencesGone(c, prunedEntitySet, prunedRelNames)) {
      prunedConstraints.push(c.name);
    } else {
      constraints.push(c);
    }
  }

  const out: SemanticModel = {
    ...model,
    entities: entities.map(e => withoutDanglingEntityExtends(e, keep)),
    relationships,
    metrics,
  };
  if (model.constraints !== undefined) {
    if (constraints.length) {
      out.constraints = constraints;
    } else {
      delete out.constraints;
    }
  }

  const glossaryLinks: string[] = [];
  if (model.glossary) {
    out.glossary = {
      ...model.glossary,
      terms: model.glossary.terms.map(t => {
        if (!t.defines?.length) return t;
        const defines = t.defines.filter(d => {
          const drop = d.kind === 'metric' ?
              prunedMetricSet.has(d.ref) :
              prunedEntitySet.has(d.ref.split('.')[0]);
          if (drop) glossaryLinks.push(`${t.id} -> ${d.ref}`);
          return !drop;
        });
        if (defines.length === t.defines.length) return t;
        const term: GlossaryTerm = {...t, defines};
        if (!defines.length) delete term.defines;
        return term;
      }),
    };
  }

  return {
    model: out,
    kept: {
      bound: [...boundSet],
      ancestors,
      defined,
      ...(vocabularies.length ? {vocabularies} : {}),
    },
    pruned: {
      entities: prunedEntities,
      relationships: prunedRelationships.map(r => r.name),
      metrics: prunedMetrics,
      constraints: prunedConstraints,
      glossaryLinks,
    },
    warnings,
  };
}

// The nearest non-defined entity up a defined entity's parent chain, or
// undefined when the chain breaks (unknown parent, cycle).
function definedBase(e: Entity, byName: Map<string, Entity>): string|undefined {
  const seen = new Set<string>([e.name]);
  let current: Entity|undefined = e;
  while (current?.definition) {
    const parent: string|undefined = current.extends?.[0];
    if (parent === undefined || seen.has(parent)) return undefined;
    seen.add(parent);
    current = byName.get(parent);
  }
  return current?.name;
}

function withoutDanglingExtends(
    r: Relationship, kept: Set<string>): Relationship {
  if (!r.extends?.some(p => !kept.has(p))) return r;
  const parents = r.extends.filter(p => kept.has(p));
  const copy: Relationship = {...r, extends: parents};
  if (!parents.length) delete copy.extends;
  return copy;
}

function withoutDanglingEntityExtends(e: Entity, kept: Set<string>): Entity {
  if (!e.extends?.some(p => !kept.has(p))) return e;
  const parents = e.extends.filter(p => kept.has(p));
  const copy: Entity = {...e, extends: parents};
  if (!parents.length) delete copy.extends;
  return copy;
}

// True when `m` anchors on a pruned entity or qualifies a field with one in
// any of its SQL expressions (outside string literals and comments).
function metricReferencesPruned(
    m: Metric, prunedEntities: ReadonlySet<string>,
    allEntities: ReadonlySet<string>): boolean {
  if (m.entity && prunedEntities.has(m.entity)) return true;
  if (m.authoredEntity && prunedEntities.has(m.authoredEntity)) return true;
  const exprs = [
    m.expression,
    m.importedExpression,
    ...(m.dialects ?? []).map(d => d.expression),
  ];
  for (const raw of exprs) {
    if (!raw) continue;
    const clean = blankStringLiterals(raw);
    for (const match of clean.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\.[A-Za-z_]/g)) {
      const qualifier = match[1];
      if (allEntities.has(qualifier) && prunedEntities.has(qualifier)) {
        return true;
      }
    }
  }
  return false;
}

// Structured entity/relationship reference check for a constraint. Extracts
// identifiers only from structured positions -- `Entity.field` tokens, OWL /
// SHACL provenance trailers, and canonical judgment slots -- never matching
// arbitrary English words inside prose descriptions.
function constraintReferencesGone(
    c: Constraint, prunedEntities: ReadonlySet<string>,
    prunedRels: ReadonlySet<string>): boolean {
  if (!prunedEntities.size && !prunedRels.size) return false;
  const isGoneEntity = (n: string|undefined) =>
      n !== undefined && prunedEntities.has(n);
  const isGoneRel = (n: string|undefined) =>
      n !== undefined && prunedRels.has(n);

  const judgment = c.judgment ?? '';
  const desc = c.description ?? '';

  // 1. Dotted `<Entity>.<field>` references in the judgment.
  for (const m of judgment.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\.[A-Za-z_][A-Za-z0-9_]*/g)) {
    if (isGoneEntity(m[1])) return true;
  }

  // 2. OWL provenance trailer: `(From OWL: <axiom>.)`
  const owlMatch = /\(From OWL:\s*(.+?)\.\)\s*$/.exec(desc);
  if (owlMatch) {
    const axiom = owlMatch[1].trim();
    const disjointSet = /^DisjointClasses\(([^)]+)\)$/.exec(axiom);
    if (disjointSet) {
      if (disjointSet[1].split(/\s+/).some(isGoneEntity)) return true;
    }
    const disjointPair = /^([A-Za-z_]\w*)\s+DisjointWith\s+([A-Za-z_]\w*)$/.exec(axiom);
    if (disjointPair &&
        (isGoneEntity(disjointPair[1]) || isGoneEntity(disjointPair[2]))) {
      return true;
    }
    const functional = /^([A-Za-z_]\w*)\s+is a FunctionalProperty$/.exec(axiom);
    if (functional && isGoneRel(functional[1])) return true;
    const sub = /^([A-Za-z_]\w*)\s+(?:SubClassOf|EquivalentTo)\s+(.+)$/.exec(axiom);
    if (sub) {
      if (isGoneEntity(sub[1])) return true;
      const body = sub[2].trim();
      const prop = /^([A-Za-z_]\w*)\s+(?:exactly|min|max|some|only|value)\b/.exec(body);
      if (prop && isGoneRel(prop[1])) return true;
      const filler = /\b(?:exactly|min|max)\s+\d+\s+([A-Za-z_]\w*)$|\b(?:some|only)\s+([A-Za-z_]\w*)$/.exec(body);
      if (filler && isGoneEntity(filler[1] ?? filler[2])) return true;
    }
  }

  // 3. SHACL provenance trailer: `(From SHACL: <shape>, <path> <terms>.)`
  const shaclMatch = /\(From SHACL:\s*[^,]+,\s*([A-Za-z_]\w*)\s+(.+?)\.\)\s*$/.exec(desc);
  if (shaclMatch) {
    if (isGoneRel(shaclMatch[1])) return true;
    for (const cm of shaclMatch[2].matchAll(/\bsh:class\s+([A-Za-z_]\w*)/g)) {
      if (isGoneEntity(cm[1])) return true;
    }
  }

  // 4. Canonical judgment slots (covers OWL/SHACL judgments even if the user
  //    removed the provenance note, plus structured hand-authored rules).
  const leadSubject =
      /^(?:Each|Every|No)\s+([A-Za-z_]\w*)(?:'s\b|\s+(?:has|is|with|must)\b)/
          .exec(judgment);
  if (leadSubject && isGoneEntity(leadSubject[1])) return true;
  const relPhrase = /\b([A-Za-z_]\w*)\s+relationships?\b/.exec(judgment);
  if (relPhrase && isGoneRel(relPhrase[1])) return true;
  const viaPhrase = /\b(?:via|through)\s+([A-Za-z_]\w*)\b/.exec(judgment);
  if (viaPhrase && isGoneRel(viaPhrase[1])) return true;
  const targetPhrase =
      /\b(?:relationship(?:s)?\s+(?:to|from)|leads\s+to|linked\s+from)\s+(?:an?\s+)?([A-Za-z_]\w*)\b/
          .exec(judgment);
  if (targetPhrase && isGoneEntity(targetPhrase[1])) return true;
  const disjointPhrase =
      /^No\s+([A-Za-z_]\w*)\s+is also\s+(?:an?\s+)?([A-Za-z_]\w*)\./
          .exec(judgment);
  if (disjointPhrase &&
      (isGoneEntity(disjointPhrase[1]) || isGoneEntity(disjointPhrase[2]))) {
    return true;
  }
  const multiDisjoint =
      /^No instance is more than one of\s+([^.]+)\./.exec(judgment);
  if (multiDisjoint) {
    const names = multiDisjoint[1].split(/,\s*|\s+or\s+/).map(s => s.trim());
    if (names.some(isGoneEntity)) return true;
  }

  return false;
}

/**
 * What the CLI prints after pruning: one line of counts, then one indented
 * line per non-empty list of removed names.
 */
export function formatPruneSummary(
    result: Pick<PruneResult, 'kept'|'pruned'>): string {
  const {kept, pruned} = result;
  const vocabCount = kept.vocabularies?.length ?? 0;
  const keptCount =
      kept.bound.length + kept.ancestors.length + kept.defined.length +
      vocabCount;
  const vocabPart = vocabCount ?
      `, ${count(vocabCount, 'vocabulary', 'vocabularies')}` :
      '';
  const metricsRemoved = pruned.metrics?.length ?
      `, ${count(pruned.metrics.length, 'metric', 'metrics')}` :
      '';
  const lines = [
    `pruned to the bound entities: kept ${
        count(keptCount, 'entity', 'entities')} (${kept.bound.length} bound, ${
        count(kept.ancestors.length, 'ancestor', 'ancestors')}, ${
        kept.defined.length} defined${vocabPart}); removed ${
        count(pruned.entities.length, 'entity', 'entities')}, ${
        count(pruned.relationships.length, 'relationship', 'relationships')}${
        metricsRemoved}, ${
        count(pruned.constraints.length, 'constraint', 'constraints')}`,
  ];
  const lists: [string, string[]][] = [
    ['entities', pruned.entities],
    ['relationships', pruned.relationships],
    ['metrics', pruned.metrics ?? []],
    ['constraints', pruned.constraints],
    ['glossary links', pruned.glossaryLinks],
  ];
  for (const [label, names] of lists) {
    if (names.length) lines.push(`  removed ${label}: ${names.join(', ')}`);
  }
  return lines.join('\n');
}

// `n` with the singular or plural noun.
function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * The entity names a binding document binds: every entity (`entities` or
 * `datasets`) with a non-empty `source`. The document is a binding profile --
 * a profile file (`<model>.profile.<name>.yaml`, one top-level profile object
 * that binds the model it sits beside) or a legacy `semantic_model:` wrapper --
 * or any model document with inline bindings. When `model` is given and a
 * `semantic_model:` document declares a model of that name, only that model is
 * read; otherwise every model in the document is.
 */
export function boundEntityNames(text: string, model?: string): string[] {
  const doc = YAML.parse(text) as unknown;
  if (doc !== null && typeof doc === 'object' && !Array.isArray(doc) &&
      (doc as {version?: unknown}).version === undefined &&
      (doc as {semantic_model?: unknown}).semantic_model === undefined) {
    return sourcedEntities([doc]);
  }
  const models = (doc as {semantic_model?: unknown})?.semantic_model;
  if (!Array.isArray(models)) {
    throw new Error(
        'the binding document is neither a profile file nor a document with ' +
        'a semantic_model list.');
  }
  const named = models.filter(
      m => model !== undefined && (m as {name?: unknown})?.name === model);
  return sourcedEntities(named.length ? named : models);
}

// The names of the entities with a non-empty `source` (or derived via
// `hydration.derive_from`) across `models` (each a model or a profile object),
// in order and without repeats.
function sourcedEntities(models: unknown[]): string[] {
  const out: string[] = [];
  for (const m of models) {
    const items = (m as {entities?: unknown; datasets?: unknown})?.entities ??
        (m as {datasets?: unknown})?.datasets;
    if (!Array.isArray(items)) continue;
    for (const e of items) {
      const name = (e as {name?: unknown})?.name;
      const source = (e as {source?: unknown})?.source;
      const derived =
          ((e as {hydration?: {derive_from?: unknown}})?.hydration)
              ?.derive_from !== undefined;
      if (typeof name === 'string' &&
          ((typeof source === 'string' && source.trim() !== '') || derived) &&
          !out.includes(name)) {
        out.push(name);
      }
    }
  }
  return out;
}
