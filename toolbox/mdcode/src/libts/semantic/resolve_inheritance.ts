// Resolves entity-level inheritance (`extends`) into self-contained entities.
//
// The IR records inheritance AS DECLARED: an entity's `extends` names its
// direct supertypes, and its `fields` are only the ones it declares itself (see
// ir.Entity.extends). That is faithful but not directly consumable -- an
// emitter that wants to publish a subclass as a first-class node needs the
// supertype's fields present on the child, and the full ancestor set (not just
// the direct parents) to label it. This pass performs that resolution,
// mirroring the shape of ./transpile: it `structuredClone`s the model and NEVER
// mutates its input, returning a resolved clone plus warnings.
//
// What it does, per entity:
//   - Fields FLOW DOWN (flattening). The entity's own fields come first
//     (declared order), then every field it inherits. An inherited field is
//     MERGED down the chain that declares it: the farthest declaration supplies
//     the definition (type, label, description, ai_context, ...), and each
//     nearer redeclaration, the entity's own included, supplies only its
//     binding. A subtype that rebinds a field to another column therefore keeps
//     everything its parent said about it.
//   - `extends` is expanded from the direct parents to the full, de-duplicated
//     TRANSITIVE ancestor set, ordered nearest-first (a diamond lists each
//     ancestor once). An emitter reads labels straight off this list.
//
// What it deliberately does NOT do:
//   - Keys are NOT inherited: each entity keeps its own KEY (a node table is
//     identified by its own grain, not its supertype's).
//   - Relationships (edges) are NOT inherited: a subclass does not gain its
//     supertype's edges. Only node properties flow down.
//   - It does not classify abstract vs concrete or drop anything -- that is the
//     consuming leg's concern (see graph_ddl.ts). This pass is leg-agnostic.
//
// Errors, all thrown: a cycle in `extends`; a parent that is not an entity in
// the model; a field inherited from two ancestors that each declare it with
// neither extending the other, since nothing says which definition wins; and
// two fields of one entity, declared or inherited, whose names differ only in
// case. A diamond is not the third case: two paths reaching ONE declaration
// resolve to it, and an exact redeclaration of an inherited field rebinds it.

import {Entity, Field, FIELD_BINDING_KEYS, FIELD_DEFINITION_KEYS, isFieldBound, isOssie03Version, SemanticModel} from './ir';
import {article, entityWord} from './loader';
import {NameLookup} from './names';
import {requalified, sqlWithoutComments, withoutQualifier} from './sql_expr_utils';

/**
 * Why inheritance cannot be resolved. `unknown-parent` can be a pruning
 * artefact, since a profile can drop a supertype whole; a cycle or an
 * ambiguously inherited field cannot, because pruning only removes things.
 */
export class InheritanceError extends Error {
  constructor(
      readonly kind: 'unknown-parent'|'cycle'|'ambiguous-field',
      message: string) {
    super(message);
  }
}

export interface ResolveResult {
  model: SemanticModel;
  // Nothing produces a warning today: every problem resolution can find is an
  // error, and throws. Kept so callers that print warnings need not change.
  warnings: string[];
}

export interface ResolveOptions {
  // Rename the ancestor's qualifier in an inherited expression to the
  // inheriting entity's, rather than remove it, so the expression still names
  // the fields it names on the ancestor (see localizeInheritedField).
  requalify?: boolean;
}

/**
 * What a `concept` name may refer to, and the fields it declares.
 *
 * One lookup serves every construct that names a concept -- an action's
 * `affects`, and a derived action parameter's `concept`/`field` pair -- so the
 * two can never disagree about what `Order` is or which fields it has.
 *
 * Entities are indexed FIRST, so a name that is both an entity and a
 * relationship resolves to the entity. `kind` exists to say `entity 'X'` or
 * `relationship 'X'` in a message, and to pick which fields count.
 *
 * Only a many-to-many relationship has fields of its own: they live on the
 * junction table backing it (see Association), and an enrollment's grade is as
 * ordinary a field as an order's total. A plain foreign-key edge declares none.
 *
 * Inheritance is resolved, because a subtype's own `fields` omit everything it
 * inherits. Resolution THROWS on an `extends` naming an entity the model does
 * not declare, on a cycle, and on a field inherited ambiguously; a caller that
 * cannot report that -- the loader, which is lenient by design -- catches it
 * and works from the unresolved model instead.
 */
export interface DeclaredConcept {
  kind: 'entity'|'relationship';
  // Keyed by field name, and carrying the field itself: a derived parameter
  // projects the field's type and its wording, so the definition has to be
  // here rather than looked up a second time against a list of names.
  fields: Map<string, Field>;
}

export function declaredConceptFields(model: SemanticModel):
    Map<string, DeclaredConcept> {
  const inherits = (model.entities ?? []).some(e => e.extends?.length);
  const entities =
      (inherits ? resolveInheritance(model).model : model).entities ?? [];
  const concepts = new Map<string, DeclaredConcept>();
  for (const e of entities) {
    concepts.set(e.name, {
      kind: 'entity',
      fields: new Map((e.fields ?? []).map(f => [f.name, f])),
    });
  }
  for (const r of model.relationships ?? []) {
    if (concepts.has(r.name)) continue;
    concepts.set(r.name, {
      kind: 'relationship',
      fields: new Map((r.association?.fields ?? []).map(f => [f.name, f])),
    });
  }
  return concepts;
}

// The field names of one entity, as declaredFieldNames gives them.
export interface EntityFieldNames {
  // Every field name the entity declares or inherits, read for declaredName:
  // its own in declared order, then each ancestor's, nearest ancestor first.
  names: NameLookup;
  // The names it inherits, a name it redeclares included.
  inherited: ReadonlySet<string>;
}

/**
 * The field names of each entity of `model`, by entity name, in model order.
 * They come from the `fields` lines of the entity and of each ancestor its
 * `extends` reaches (see ancestorsOf). `excludedFields` adds nothing. A field
 * a profile excludes keeps its line, so it is still listed. pruneUnavailable
 * takes the line of a leaf's own excluded field off, so the pruned model does
 * not list that name. Each name keeps its declared spelling, and declaredName
 * matches a reference to it.
 *
 * Every entity has an entry, also when the hierarchy does not resolve. An
 * `extends` entry that names no entity adds nothing. A cycle stops at the
 * first entity it reaches again. A name that two ancestors declare is listed
 * once. A check that needs the hierarchy to resolve tests that itself. This
 * reads no SQL, so it needs no SQL parser.
 */
export function declaredFieldNames(model: SemanticModel):
    Map<string, EntityFieldNames> {
  const byName = new Map((model.entities ?? []).map(e => [e.name, e]));
  return new Map([...byName.values()].map(e => {
    const inherited = new Set(ancestorsOf(e.name, byName).flatMap(
        a => (a.fields ?? []).map(f => f.name)));
    const names =
        new NameLookup([...(e.fields ?? []).map(f => f.name), ...inherited]);
    return [e.name, {names, inherited}];
  }));
}

/**
 * Every ancestor that `entityName`'s `extends` reaches, each once, nearest
 * first. An `extends` entry that names no entity is skipped. The walk does not
 * return to an entity it has reached, so it ends on a cycle too. `byName` is
 * the model's entities by name.
 */
export function ancestorsOf(
    entityName: string, byName: ReadonlyMap<string, Entity>): Entity[] {
  const ancestors: Entity[] = [];
  const seen = new Set<string>([entityName]);
  const queue = [...(byName.get(entityName)?.extends ?? [])];
  while (queue.length) {
    const name = queue.shift()!;
    if (seen.has(name)) continue;
    seen.add(name);
    const ancestor = byName.get(name);
    if (!ancestor) continue;
    ancestors.push(ancestor);
    queue.push(...(ancestor.extends ?? []));
  }
  return ancestors;
}

// Transitive ancestors of every non-excluded entity (cycle-safe).
export function keptAncestorNames(
    entities: readonly Entity[], excluded: ReadonlySet<string>): Set<string> {
  const byName = new Map(entities.map(e => [e.name, e]));
  return new Set(
      entities.filter(e => !excluded.has(e.name))
          .flatMap(e => ancestorsOf(e.name, byName).map(a => a.name)));
}

// Non-excluded entities plus their transitive ancestors.
export function survivingEntities(
    entities: readonly Entity[], excluded: ReadonlySet<string>): Entity[] {
  if (!excluded.size) return [...entities];
  const kept = keptAncestorNames(entities, excluded);
  return entities.filter(e => !excluded.has(e.name) || kept.has(e.name));
}

// View of `model` keeping only non-excluded entities and their transitive ancestors.
export function survivingModel(
    model: SemanticModel,
    excluded: ReadonlySet<string> = new Set(model.excludedEntities ?? [])): SemanticModel {
  if (!excluded.size) return model;
  return {...model, entities: survivingEntities(model.entities ?? [], excluded)};
}

/**
 * Returns a clone of `model` with every entity's `extends` expanded to its full
 * transitive ancestor set and its `fields` flattened to include inherited
 * fields, less any a profile excludes on that entity. The input is never
 * mutated. An entity with no `extends` keeps its own fields, so a model with no
 * inheritance and no exclusions resolves to an equivalent model.
 * `targetDialect` is the SQL that an inherited field's target text and its
 * ANSI_SQL entries are read in to find their comments. It is BigQuery unless
 * given, as the graph generators read the target text. With
 * `options.requalify`, an inherited expression keeps naming the fields it
 * names on its ancestor, under the inheriting entity's qualifier.
 *
 * Reading an inherited field's SQL needs the SQL parser, so call
 * `loadSqlEngine()` first. Without it, this throws the parser's plain Error.
 */
export function resolveInheritance(
    model: SemanticModel, targetDialect?: string,
    options: ResolveOptions = {}): ResolveResult {
  const clone: SemanticModel = structuredClone(model);
  const warnings: string[] = [];
  const entities = clone.entities ?? [];
  const byName = new Map(entities.map(e => [e.name, e]));
  // What the errors call an entity.
  const word = entityWord(model);

  // Snapshot the AS-DECLARED direct parents and own fields BEFORE mutating any
  // entity, so resolution reads a stable view regardless of iteration order
  // (each entity is flattened from originals, not from an already-flattened
  // ancestor).
  const directParents = new Map<string, string[]>();
  const ownFields = new Map<string, Field[]>();
  const strippedFields = new Map<string, Set<string>>();
  for (const e of entities) {
    directParents.set(e.name, [...(e.extends ?? [])]);
    ownFields.set(e.name, [...e.fields]);
    if (e.strippedFields?.length) {
      strippedFields.set(e.name, new Set(e.strippedFields));
    }
  }

  // Every entity's ancestors, nearest-first, computed once: the merge below
  // needs to know whether one declaring ancestor descends from another.
  const ancestorNames = new Map<string, string[]>();
  for (const e of entities) {
    ancestorNames.set(
        e.name, transitiveAncestors(e.name, byName, directParents, word));
  }

  for (const entity of entities) {
    const ancestors = ancestorNames.get(entity.name) ?? [];

    // Which ancestors declare each inherited field name, nearest-first. An
    // ancestor that redeclares a field it inherits and sets nothing on it
    // changes nothing, so it is not a declarer. Counting it would make a
    // diamond ambiguous over a line that has no effect.
    const declarers = new Map<string, string[]>();
    const inheritedByLower = new Map<string, {name: string; from: string}>();
    for (const anc of ancestors) {
      for (const f of ownFields.get(anc) ?? []) {
        const lower = f.name.toLowerCase();
        const prior = inheritedByLower.get(lower);
        if (prior && prior.name !== f.name) {
          throw new InheritanceError(
              'ambiguous-field',
              `${word} '${entity.name}' inherits field '${
                  prior.name}' from '${prior.from}' and field '${
                  f.name}' from '${anc}' (case-insensitive collision); ` +
                  `field names on ${article(word)} ${
                      word} must be unique ignoring case`);
        }
        if (setsNothing(f) && !strippedFields.get(anc)?.has(f.name) &&
            (ancestorNames.get(anc) ?? [])
                .some(a => ownFields.get(a)?.some(g => g.name === f.name))) {
          continue;
        }
        if (!prior) inheritedByLower.set(lower, {name: f.name, from: anc});
        const list = declarers.get(f.name) ?? [];
        if (!list.includes(anc)) list.push(anc);
        declarers.set(f.name, list);
      }
    }
    for (const [name, list] of declarers) {
      requireOneChain(entity.name, name, list, ancestorNames, word);
    }

    // Own fields first, then every inherited field, each merged down its
    // declaring chain. A subtype's redeclaration of an inherited field merges
    // over that chain too, contributing only its binding. With `requalify`,
    // each inherited expression names this entity's fields.
    const ossie03 = isOssie03Version(clone.version);
    const into = options.requalify ? entity.name : undefined;
    const seenField = new Set<string>();
    const flattened: Field[] = [];
    for (const f of ownFields.get(entity.name) ?? []) {
      const inherited = inheritedByLower.get(f.name.toLowerCase());
      if (inherited && inherited.name !== f.name) {
        throw new InheritanceError(
            'ambiguous-field',
            `${word} '${entity.name}' declares field '${
                f.name}', which collides ignoring case with field '${
                inherited.name}' inherited from '${
                inherited.from}'; field names on ${article(word)} ${
                word} must be unique ignoring case`);
      }
      if (seenField.has(f.name)) continue;  // a self-duplicate; keep the first
      seenField.add(f.name);
      const chain = declarers.get(f.name);
      flattened.push(
          chain ? mergeBinding(
                      mergeChain(
                          f.name, chain, ownFields, ancestorNames,
                          strippedFields, targetDialect, into, ossie03),
                      f, strippedFields.get(entity.name)?.has(f.name)) :
                  f);
    }
    for (const [name, chain] of declarers) {
      if (seenField.has(name)) continue;
      seenField.add(name);
      flattened.push(mergeChain(
          name, chain, ownFields, ancestorNames, strippedFields, targetDialect,
          into, ossie03));
    }
    // A field the binding profile excludes on this entity is left off it.
    // Descendants read the snapshot of declared fields, so they still inherit
    // it.
    const excluded = new Set(entity.excludedFields ?? []);
    entity.fields = excluded.size ?
        flattened.filter(f => !excluded.has(f.name)) :
        flattened;

    // Expand `extends` to the resolved ancestor list. Drop the key when the
    // entity has no parents, so a consumer reads `extends` as the exact label
    // set.
    if (ancestors.length) {
      entity.extends = ancestors;
    } else {
      delete entity.extends;
    }
  }

  return {model: clone, warnings: [...new Set(warnings)]};
}

// Clones an ancestor's field for a descendant, rewriting its expression to be
// TABLE-LOCAL. A field expression written on the ancestor as `<Ancestor>.col`
// names the ancestor's field `col`; inherited onto a
// descendant -- whose backing table carries the same column, since inherited
// fields must physically exist on the child -- it must reference the
// DESCENDANT's column, so the ancestor's own-name qualifier is stripped.
// Without this the descendant would render `<Ancestor>.col AS col` while the
// ancestor renders `col`, and an emitter that reuses one label across both
// tables (e.g. BigQuery's shared labels) would see two different definitions of
// the same property and reject the graph.
//
// Given `into`, the descendant, the ancestor's qualifier is renamed to `into`'s
// instead. `<Ancestor>.x` names the ancestor's field `x`, and the graph
// renders such a name from that field's own SQL, so inherited it must name the
// descendant's `x`, which may bind another column; stripped, it would read a
// column `x` the descendant's table may not have. The graph
// generators, and the checks that guard them, ask for this.
//
// This composes with (does not duplicate) the emitter's own qualifier
// stripping: this pass normalizes an inherited expression INTO the child's
// frame once here, and the emitter's table-local renderer then strips the
// child's own qualifier uniformly for every field, reading each sibling it
// names (see graph_ddl.renderFieldPropertyCore). Both find the qualifier with
// the SQL parser (see sql_expr_utils.qualifiersIn).
//
// The text comes out without its comments, and the rest stays as written. The
// target text is read in `targetDialect`, BigQuery unless given, and so are
// the ANSI_SQL entries, which a database of that dialect runs as its own SQL.
// The imported text is read in its imported dialect, and every other dialect
// entry in its own, so a quoted qualifier (`"Person".name` in PostgreSQL) is
// found as that dialect quotes it; renamed, it keeps its quotes. A vendor
// entry that holds the same text as the target does not change how the target
// is read. For 0.3.0 (`ossie03`), field expressions read backing-table columns
// directly, so the clone is returned unchanged.
function localizeInheritedField(
    field: Field, ancestor: string, targetDialect?: string, into?: string,
    ossie03 = false): Field {
  const clone = structuredClone(field);
  if (ossie03) return clone;
  const local = (text: string, dialect?: string) => {
    const bare = sqlWithoutComments(text, dialect);
    return into === undefined ? withoutQualifier(bare, ancestor, dialect) :
                                requalified(bare, ancestor, into, dialect);
  };
  if (clone.expression !== undefined) {
    clone.expression = local(clone.expression, targetDialect);
  }
  if (clone.importedExpression !== undefined) {
    clone.importedExpression =
        local(clone.importedExpression, clone.importedDialect);
  }
  if (clone.dialects) {
    const read = (d: string) => d === 'ANSI_SQL' ? targetDialect : d;
    clone.dialects = clone.dialects.map(
        d => ({...d, expression: local(d.expression, read(d.dialect))}));
  }
  return clone;
}

// `over` laid onto `base`: every property `over` sets wins, and every one it
// leaves unset comes from `base`. When `over` carries SQL, `base`'s binding is
// dropped whole, so an expression and a dialect list from two different
// declarations never end up on one field. When it carries none, its binding
// properties (a lone `stringForm` or `importedDialect`) are ignored and
// `base`'s binding stands.
function mergeBinding(base: Field, over: Field, clearBinding = false): Field {
  const merged: Field = structuredClone(base);
  const bound = isFieldBound(over);
  if (bound || clearBinding) {
    for (const k of FIELD_BINDING_KEYS) delete merged[k];
  }
  const binding = new Set<string>(FIELD_BINDING_KEYS);
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined || (!bound && binding.has(k))) continue;
    (merged as any)[k] = structuredClone(v);
  }
  return merged;
}

// The field `name` as inherited down `chain`, the ancestors that declare it.
// The chain is folded in order of descent, root first: the root's declaration
// is the definition, and each descendant's lays its binding over it.
// Breadth-first
// distance is not that order when two paths to the entity differ in length, so
// the chain is sorted by how many ancestors each member has; requireOneChain
// has already checked that every member descends from the next. In 0.2.0 every
// expression is localized to the declaring ancestor's frame first, its target
// text read in `targetDialect`, and moved onto `into` when given; with
// `ossie03`, inherited fields stay unchanged.
function mergeChain(
    name: string, chain: string[], ownFields: Map<string, Field[]>,
    ancestorNames: Map<string, string[]>,
    strippedFields: ReadonlyMap<string, ReadonlySet<string>>,
    targetDialect?: string, into?: string, ossie03 = false): Field {
  const depth = (n: string) => (ancestorNames.get(n) ?? []).length;
  let merged: Field|undefined;
  for (const anc of [...chain].sort((a, b) => depth(a) - depth(b))) {
    const own = (ownFields.get(anc) ?? []).find(f => f.name === name)!;
    const local = localizeInheritedField(own, anc, targetDialect, into, ossie03);
    const clearBinding = strippedFields.get(anc)?.has(name) ?? false;
    merged = merged ? mergeBinding(merged, local, clearBinding) : local;
  }
  return merged!;
}

// Whether a field declaration carries neither a binding nor any part of a
// definition. Redeclaring an inherited field this way is a no-op.
function setsNothing(field: Field): boolean {
  return !isFieldBound(field) &&
      FIELD_DEFINITION_KEYS.every(k => field[k] === undefined);
}

// Throws unless every ancestor in `declaring` lies on one line of descent, so
// that one declaration plainly overrides another. Two ancestors that each
// declare the field, with neither extending the other, leave its definition
// ambiguous. `word` is what the error calls an entity.
function requireOneChain(
    entity: string, field: string, declaring: string[],
    ancestorNames: Map<string, string[]>,
    word: ReturnType<typeof entityWord>): void {
  for (let i = 0; i < declaring.length; i++) {
    for (let j = i + 1; j < declaring.length; j++) {
      const a = declaring[i], b = declaring[j];
      const related = (ancestorNames.get(a) ?? []).includes(b) ||
          (ancestorNames.get(b) ?? []).includes(a);
      if (!related) {
        throw new InheritanceError(
            'ambiguous-field',
            `${word} '${entity}' inherits field '${field}' from '${a}' and ` +
                `from '${b}', and neither extends the other, so nothing says ` +
                `which wins; declare or rebind '${field}' on only one of them`);
      }
    }
  }
}

// Computes the de-duplicated transitive ancestor set for `start`, ORDERED
// NEAREST-FIRST (breadth-first by distance): direct parents in declared order,
// then grandparents, and so on. Nearest-first is what makes field flattening's
// "nearest definition wins" correct -- a field defined by both a direct parent
// and a grandparent must resolve to the direct parent's. Direct parents are
// read from the pre-mutation snapshot so resolution is order-independent.
//
// A parent edge that points back to `start` is a cycle, and a parent that is
// not an entity in the model is a typo; both are hard errors. A cycle that does
// not pass through `start` is caught when an entity on it is resolved, and
// every entity is. A node re-reached through a second path (a diamond) is
// simply skipped -- it is already included at its nearest distance. `word` is
// what the errors call an entity.
function transitiveAncestors(
    start: string, byName: Map<string, Entity>,
    directParents: Map<string, string[]>,
    word: ReturnType<typeof entityWord>): string[] {
  const result: string[] = [];
  const seen = new Set<string>([start]);

  // Queue of (child that declared the edge, parent) so a cycle error can name
  // the offending child. Seeded with `start`'s direct parents in declared
  // order.
  const queue: Array<{from: string; name: string}> =
      (directParents.get(start) ?? []).map(name => ({from: start, name}));

  while (queue.length) {
    const {from, name} = queue.shift()!;
    if (name === start) {
      throw new InheritanceError(
          'cycle',
          `${word} '${from}' extends '${name}', which is already a supertype ` +
              `on this chain; 'extends' must not form a cycle`);
    }
    if (!byName.has(name)) {
      throw new InheritanceError(
          'unknown-parent',
          `${word} '${from}' extends unknown ${word} '${name}'; it is not ` +
              `defined in the model`);
    }
    if (seen.has(name)) continue;  // diamond: already included at its nearest
    seen.add(name);
    result.push(name);
    for (const gp of directParents.get(name) ?? []) {
      queue.push({from: name, name: gp});
    }
  }

  return result;
}
