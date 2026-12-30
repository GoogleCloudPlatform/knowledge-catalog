// OwlModel -> Semantic Model IR mapping.
//
// This is the whole OWL -> OSI policy layer. The parser (parse.ts) is
// mechanical; every decision about how an ontology becomes a semantic model
// lives here, in one place, so the mapping is easy to read and to evolve.
//
// The mapping (see the user guide's table). Each line is one construct, kept
// short so a comment reflow cannot run the columns together:
//   owl:Class                     -> dataset (entity), no source (logical)
//   owl:DatatypeProperty          -> field on each domain class's dataset
//   owl:ObjectProperty            -> relationship (edge), domain -> range
//   rdfs:range xsd:*              -> field datatype (see XSD_DATATYPES)
//   owl:hasKey                    -> dataset primary_key / unique_keys
//   owl:InverseFunctionalProperty -> dataset unique_keys (or primary_key)
//   rdfs:subClassOf               -> dataset extends (entity inheritance)
//   rdfs:label                    -> field label / synonym (no label slot)
//   rdfs:comment/skos:definition/dcterms:/dc: -> description
//   skos:example                  -> ai_context.examples
//   owl:Ontology header           -> model description / ai_context
//
// The importer is IMPORT-ONLY: it maps the constructs above and DROPS every
// other OWL construct rather than carrying it. Facts with no native OSI home --
// rdfs:subPropertyOf, owl:inverseOf, owl:equivalentClass / owl:disjointWith /
// owl:equivalentProperty / owl:propertyDisjointWith, the property
// characteristics (symmetric, transitive, ...), owl:oneOf,
// owl:propertyChainAxiom, the owl:AllDisjoint* / owl:AllDifferent set axioms,
// rdfs:seeAlso / isDefinedBy, and owl:deprecated / versionInfo -- are NOT
// imported. An earlier version carried them verbatim in a GOOGLE custom
// extension; that was removed so an imported model is a clean OSI model with no
// opaque carrier. The user guide's table documents what maps and what drops.
//
// The result is a purely LOGICAL model: an ontology declares meaning, not
// physical tables, so entities carry no source, fields no expression, and
// relationships no join columns -- only the logical shape (entities, fields,
// keys, and edges by direction). `kcmd push` publishes it as-is.
// A BigQuery or Spanner Graph deploy needs each edge's join columns added to
// the model (logical grain the model owns) plus a physical binding (sources,
// field columns) and a deployment target; that binding is a separate step (a
// binding profile, see the user guide, "Going from ontology to a running
// graph").

import {AiContext, Entity, Field, Relationship, SemanticModel,} from '../../ir';
import {listed, plural} from '../../loader';
import {lowerAscii} from '../../names';

import {AnonymousClass, OwlModel, OwlOntology} from './model';

export interface ToIrResult {
  model: SemanticModel;
  // Human-readable notes about OWL content that could not be mapped (e.g. a
  // property with no domain). The caller prints these; they do not fail the
  // conversion.
  warnings: string[];
  // Counts of what was actually converted (not the source-triple counts): a
  // skipped class/property is excluded, and a multi-domain datatype property
  // still counts once. The CLI reports these, so "converted N ..." is honest
  // even when some elements were warned and skipped.
  stats:
      {classes: number; datatypeProperties: number; objectProperties: number};
}

// --- Datatype mapping. ------------------------------------------------------

const XSD = 'http://www.w3.org/2001/XMLSchema#';

// The xsd:* ranges we map to an OSI datatype. Everything else falls back to
// Opaque (a valid, lossless "unknown logical type" per the IR). Kept as a table
// so adding ranges is a one-line change; the user guide documents this set.
//
// The OSI DataType vocabulary is closed (String / Integer / Decimal / Float /
// Boolean / Date / Time / DateTime / DateTimeTz / Opaque), so several xsd types
// collapse onto one OSI type (e.g. every bounded/unsigned integer -> Integer,
// float and double -> Float): the logical type is preserved, physical width is
// not (it belongs to the bound source, not the ontology).
const XSD_DATATYPES: Record<string, Field['type']> = {
  // Text.
  [`${XSD}string`]: 'String',
  [`${XSD}normalizedString`]: 'String',
  [`${XSD}token`]: 'String',
  [`${XSD}language`]: 'String',
  [`${XSD}Name`]: 'String',
  [`${XSD}NCName`]: 'String',
  [`${XSD}anyURI`]: 'String',
  // Integers (all widths / signednesses collapse to Integer).
  [`${XSD}integer`]: 'Integer',
  [`${XSD}int`]: 'Integer',
  [`${XSD}long`]: 'Integer',
  [`${XSD}short`]: 'Integer',
  [`${XSD}byte`]: 'Integer',
  [`${XSD}nonNegativeInteger`]: 'Integer',
  [`${XSD}nonPositiveInteger`]: 'Integer',
  [`${XSD}positiveInteger`]: 'Integer',
  [`${XSD}negativeInteger`]: 'Integer',
  [`${XSD}unsignedLong`]: 'Integer',
  [`${XSD}unsignedInt`]: 'Integer',
  [`${XSD}unsignedShort`]: 'Integer',
  [`${XSD}unsignedByte`]: 'Integer',
  // Exact and approximate numerics.
  [`${XSD}decimal`]: 'Decimal',
  [`${XSD}float`]: 'Float',
  [`${XSD}double`]: 'Float',
  // Boolean.
  [`${XSD}boolean`]: 'Boolean',
  // Temporal.
  [`${XSD}date`]: 'Date',
  [`${XSD}time`]: 'Time',
  [`${XSD}dateTime`]: 'DateTime',
  [`${XSD}dateTimeStamp`]: 'DateTimeTz',
};

function datatypeFor(rangeIri: string|undefined): Field['type'] {
  if (rangeIri && XSD_DATATYPES[rangeIri]) return XSD_DATATYPES[rangeIri];
  return 'Opaque';
}

// The temporal OSI datatypes. A field of one of these is a time dimension by
// OSI's own rule (see ir.isTimeDimension), so the mapper marks it with a
// dimension block; OWL itself has no dimension concept.
const TEMPORAL_TYPES: ReadonlySet<Field['type']> =
    new Set<Field['type']>(['Date', 'Time', 'DateTime', 'DateTimeTz']);

// --- Label / synonym policy. ------------------------------------------------

// True when an rdfs:label only respaces or recases the term's own name. For
// example, `Customer` labeled "Customer", `placedBy` labeled "placed by", or
// `orderId` labeled "order_id". Normalizes Unicode to NFC, lowercases, and
// strips only word separators (whitespace, underscores, hyphens) so non-ASCII
// scripts and unit or currency qualifiers (such as "Price 円" or "Rate %") stay
// distinct.
function isRedundantLabel(label: string, name: string): boolean {
  const fold = (s: string) => s.normalize('NFC').toLowerCase();
  const a = fold(label);
  const b = fold(name);
  if (a === b) return true;
  const strip = (s: string) => s.replace(/[\s_-]+/g, '');
  const sa = strip(a);
  return sa.length > 0 && sa === strip(b);
}

// Drops synonyms that merely respace/recase the term's own name -- the same
// redundancy rule the primary label gets -- so an alternate label identical to
// the name is not emitted as a synonym.
function nonRedundant(names: string[], name: string): string[] {
  return names.filter(s => !isRedundantLabel(s, name));
}

// The display label for a FIELD: the OSI `label` slot exists only on fields, so
// a datatype property's rdfs:label lands here -- unless it is redundant with
// the field name, in which case it is dropped.
function fieldLabel(label: string|undefined, name: string): string|undefined {
  if (label && !isRedundantLabel(label, name)) return label;
  return undefined;
}

// The ai_context for a term that has NO label slot (classes, relationships): a
// non-redundant rdfs:label becomes an alternate name, joined with any explicit
// synonyms (extra labels / skos labels) and examples. Returns undefined when
// there is nothing, so no empty ai_context is emitted.
function synonymAiContext(
    label: string|undefined, name: string, synonyms: string[],
    examples: string[]): AiContext|undefined {
  const names: string[] = [];
  if (label && !isRedundantLabel(label, name)) names.push(label);
  names.push(...nonRedundant(synonyms, name));
  return buildAiContext(undefined, names, examples);
}

// The ai_context for a FIELD (which already consumed its primary label into the
// `label` slot): only the explicit synonyms and examples remain. Undefined when
// empty.
function fieldAiContext(
    synonyms: string[], name: string, examples: string[]): AiContext|undefined {
  return buildAiContext(undefined, nonRedundant(synonyms, name), examples);
}

// The ai_context for a RELATIONSHIP. Unlike datasets/fields, the OSI
// relationship has no `description` slot (see the Apache OSI schema), so an
// object property's comment is carried as ai_context `instructions`, and its
// non-redundant label/synonyms/examples as the remaining fields. Undefined when
// all are empty.
function relationshipAiContext(
    label: string|undefined, name: string, synonyms: string[],
    comment: string|undefined, examples: string[]): AiContext|undefined {
  const names: string[] = [];
  if (label && !isRedundantLabel(label, name)) names.push(label);
  names.push(...nonRedundant(synonyms, name));
  return buildAiContext(comment, names, examples);
}

// The ai_context for the MODEL, from the ontology header: labels/synonyms and
// examples (the description rides in the model `description`, not here).
function ontologyAiContext(
    ontology: OwlOntology|undefined, modelName: string): AiContext|undefined {
  if (!ontology) return undefined;
  return buildAiContext(
      undefined, nonRedundant(ontology.synonyms, modelName), ontology.examples);
}

// Assembles an AiContext from its parts, deduping names/examples and dropping
// empties, and returns undefined when nothing is left -- the single place the
// {instructions, synonyms, examples} shape is built.
function buildAiContext(
    instructions: string|undefined, synonyms: string[],
    examples: string[]): AiContext|undefined {
  const ai: AiContext = {};
  if (instructions) ai.instructions = instructions;
  if (synonyms.length) ai.synonyms = dedupe(synonyms);
  if (examples.length) ai.examples = dedupe(examples);
  return ai.instructions || ai.synonyms || ai.examples ? ai : undefined;
}

function dedupe(items: string[]): string[] {
  return [...new Set(items)];
}

// Canonical set key for comparing primary_key and unique_keys entries
// case-insensitively and order-independently (Ossie spec.md:200-206).
function keySignature(cols: string[]): string {
  return JSON.stringify([...new Set(cols.map(lowerAscii))].sort());
}

// How a warning names each kind of anonymous class.
const ANONYMOUS_CLASS: Record<AnonymousClass, string> = {
  union: 'a union of classes',
  intersection: 'an intersection of classes',
  other: 'an anonymous class',
};

// The warning for a property with an anonymous class as a domain or range, or
// undefined when it has none.
function anonymousWarning(
    property: string,
    ends: Array<[string, AnonymousClass | undefined]>): string|undefined {
  const parts =
      ends.filter(([, kind]) => kind)
          .map(([end, kind]) => `${ANONYMOUS_CLASS[kind!]} as its ${end}`);
  if (!parts.length) return undefined;
  return `${property} has ${parts.join(' and ')}, which import does not ` +
      `read; import leaves out the property.`;
}

// --- Mapping. ---------------------------------------------------------------

/**
 * Maps a parsed OwlModel to a Semantic Model IR (see ../../ir.ts).
 *
 * `modelName` names the resulting semantic model (the CLI derives it from the
 * source filename). The IR it returns serializes, via osi_converter, to the
 * OSI YAML shown in the user guide.
 */
export function owlToIr(owl: OwlModel, modelName: string): ToIrResult {
  const warnings: string[] = [];
  const classNames = new Set(owl.classes.map(c => c.localName));
  const classNameOfIri = new Map(owl.classes.map(c => [c.iri, c.localName]));

  // Entities, one per class, in class-declaration order. Fields are attached in
  // datatype-property-declaration order below. Two classes can share a local
  // name (e.g. same name in different namespaces); OSI dataset names must be
  // unique, so the first wins and the rest are warned and skipped rather than
  // silently emitting a duplicate the loader would reject.
  const entitiesByName = new Map<string, Entity>();
  const entities: Entity[] = [];
  // Each entity's owl:hasKey IRI lists (one per axiom, in document order), the
  // field name written for each property IRI on it, and its inverse-functional
  // field names (in declaration order) for key reconciliation below.
  const keyLists = new Map<Entity, string[][]>();
  const fieldOfIri = new Map<Entity, Map<string, string>>();
  const ifpFields = new Map<Entity, string[]>();
  for (const c of owl.classes) {
    if (entitiesByName.has(c.localName)) {
      warnings.push(
          `class '${
              c.localName}' is declared more than once (same local name, ` +
          `possibly across namespaces); keeping the first and skipping the rest.`);
      continue;
    }
    const entity: Entity = {
      name: c.localName,
      // No source: a class is a logical entity. A binding profile supplies the
      // backing table before a graph deploy; KC push needs none.
      dataSource: '',
      keys: [],  // owl:hasKey -> primary_key (grain), set once fields exist
      description: c.comment,
      aiContext: synonymAiContext(c.label, c.localName, c.synonyms, c.examples),
      fields: [],
    };
    // rdfs:subClassOf -> entity-level `extends`. Kept AS DECLARED (parent
    // local names, deduped); parents are not flattened here -- a later
    // resolution pass expands inherited fields (see ir.ts Entity.extends). Only
    // parents defined as an owl:Class in this ontology are kept: an unknown
    // parent (a typo, or a superclass imported from another ontology) cannot be
    // resolved, and the loader hard-fails on an unknown supertype, so it is
    // DROPPED here with a warning rather than emitted into a model that could
    // not be pushed. A declared parent that shares its local name with an
    // earlier class is dropped the same way, with its own warning, since import
    // writes no entity for it.
    if (c.subClassOf.length) {
      const parents = dedupe(c.subClassOf);
      const known = parents.filter(name => classNames.has(name));
      const declared = parents.filter(
          name => !classNames.has(name) && classNameOfIri.has(name));
      const unknown = parents.filter(
          name => !classNames.has(name) && !classNameOfIri.has(name));
      if (known.length) entity.extends = known;
      for (const iri of declared) {
        const name = classNameOfIri.get(iri);
        const also = name === c.localName ? 'also ' : '';
        warnings.push(
            `class '${c.localName}' extends another class ${also}named '${
                name}' (${iri}); import leaves out that superclass, because ` +
            `a model cannot have two entities with the same name.`);
      }
      if (unknown.length) {
        warnings.push(
            `class '${c.localName}' declares rdfs:subClassOf a non-class ` +
            `superclass (${
                unknown.join(', ')}); dropped, as it is not an owl:Class in ` +
            `this ontology and cannot be resolved.`);
      }
    }
    entitiesByName.set(c.localName, entity);
    entities.push(entity);
    keyLists.set(entity, c.keyLists.map(dedupe));
    fieldOfIri.set(entity, new Map());
    ifpFields.set(entity, []);
  }

  // Datatype properties -> fields on each domain's entity. A property with more
  // than one domain appears on each; one with none has nowhere to live.
  let datatypePropertiesConverted = 0;
  for (const p of owl.datatypeProperties) {
    const anonymous = anonymousWarning(
        `datatype property '${p.localName}'`, [['domain', p.anonymousDomain]]);
    if (anonymous) {
      warnings.push(anonymous);
      continue;
    }
    if (!p.domains.length) {
      warnings.push(
          `datatype property '${p.localName}' has no rdfs:domain; skipped ` +
          `(a field must belong to a class).`);
      continue;
    }
    // A property counts as converted once if it produces at least one field,
    // regardless of how many domains it lands on.
    let produced = false;
    for (const domain of p.domains) {
      const entity = entitiesByName.get(domain);
      const name = classNameOfIri.get(domain);
      if (!entity && name !== undefined) {
        warnings.push(
            `datatype property '${p.localName}' has domain '${name}' (${
                domain}), a second class with that name; import leaves out ` +
            `that class and the field on it, because a model cannot have ` +
            `two entities with the same name.`);
        continue;
      }
      if (!entity) {
        warnings.push(
            `datatype property '${p.localName}' has domain '${domain}', ` +
            `which is not an owl:Class in this ontology; skipped.`);
        continue;
      }
      if (entity.fields.some(f => f.name === p.localName)) {
        warnings.push(
            `datatype property '${p.localName}' on '${domain}' duplicates an ` +
            `existing field name; skipped (field names must be unique).`);
        continue;
      }
      const type = datatypeFor(p.rangeIri);
      const field: Field = {
        name: p.localName,
        // No expression: the field is logical. A binding profile maps it to a
        // column when a real source is bound.
        type,
        // A temporal field is a time dimension by OSI's own rule; mark it so
        // downstream (BigQuery Graph, BI) treats it as one.
        dimension: TEMPORAL_TYPES.has(type) ? {isTime: true} : undefined,
        label: fieldLabel(p.label, p.localName),
        description: p.comment,
        aiContext: fieldAiContext(p.synonyms, p.localName, p.examples),
      };
      entity.fields.push(field);
      fieldOfIri.get(entity)!.set(p.iri, p.localName);
      produced = true;
      if (p.inverseFunctional) ifpFields.get(entity)!.push(p.localName);
    }
    if (produced) datatypePropertiesConverted++;
  }

  // Reconcile each entity's keys with the fields that actually exist. All
  // corrections are fail-soft (warn, never throw), matching the converter's
  // per-element policy:
  //   1. Each owl:hasKey axiom is resolved independently against the entity's
  //      fields by full IRI, so foaf:id never selects the field written for
  //      ex:id. If any IRI in a key list has no datatype property on the class,
  //      that entire key is dropped with a warning naming the missing full
  //      IRIs: keeping only the remaining columns would silently narrow a
  //      composite key to a possibly non-unique one, changing the grain. Other
  //      valid owl:hasKey axioms on the same class are unaffected.
  //   2. The first valid owl:hasKey becomes primary_key; additional valid
  //      owl:hasKey axioms become unique_keys, deduplicated against
  //      primary_key and earlier unique_keys by canonical field set
  //      (case-insensitive, order-independent).
  //   3. Each inverse-functional datatype property becomes a single-column
  //      unique_keys entry unless its field set is already covered by
  //      primary_key or an earlier unique key.
  //   4. A class with no usable owl:hasKey and exactly one single-column
  //      inverse-functional property promotes that unique key to primary_key
  //      so the entity has a grain. Ambiguous cases (multiple
  //      inverse-functional properties) are left without a primary_key.
  for (const entity of entities) {
    const fields = fieldOfIri.get(entity)!;
    const seenKeys = new Set<string>();
    const addUniqueKey = (cols: string[]) => {
      const sig = keySignature(cols);
      if (seenKeys.has(sig)) return;
      seenKeys.add(sig);
      (entity.uniqueKeys ??= []).push(cols);
    };
    for (const iris of keyLists.get(entity)!) {
      const missing = iris.filter(k => !fields.has(k));
      if (missing.length) {
        warnings.push(
            `class '${entity.name}' owl:hasKey names ${
                missing.map(m => `'${m}'`).join(', ')} which ${
                missing.length > 1 ? 'are' : 'is'} not a datatype property ` +
            `on the class; dropping that entire key (keeping only the ` +
            `remaining columns would change the entity's grain).`);
        continue;
      }
      const cols = iris.map(k => fields.get(k)!);
      if (!entity.keys.length) {
        entity.keys = cols;
        seenKeys.add(keySignature(cols));
      } else {
        addUniqueKey(cols);
      }
    }
    for (const fieldName of ifpFields.get(entity)!) {
      addUniqueKey([fieldName]);
    }
    if (!entity.keys.length && entity.uniqueKeys?.length === 1 &&
        entity.uniqueKeys[0].length === 1) {
      entity.keys = [...entity.uniqueKeys[0]];
      entity.uniqueKeys = undefined;
      warnings.push(
          `class '${entity.name}' has no usable owl:hasKey; using the ` +
          `inverse-functional property '${
              entity.keys[0]}' as its primary_key.`);
    }
  }

  // The direct subclasses of each class, as written to `extends`.
  const subclasses = new Map<string, string[]>();
  for (const e of entities) {
    for (const parent of e.extends ?? []) {
      subclasses.set(parent, [...(subclasses.get(parent) ?? []), e.name]);
    }
  }
  // The sentence naming the classes under `name` that have no subclasses, in
  // class order.
  const leavesSentence = (name: string): string => {
    const under = new Set<string>();
    const walk = (c: string) => {
      for (const s of subclasses.get(c) ?? []) {
        if (under.has(s)) continue;
        under.add(s);
        walk(s);
      }
    };
    walk(name);
    const leaves = entities.map(e => e.name)
                       .filter(n => under.has(n) && !subclasses.has(n))
                       .map(n => `'${n}'`);
    if (!leaves.length) return `Every class under '${name}' has subclasses.`;
    return `The ${plural(leaves.length, 'class', 'classes')} under '${
        name}' with no subclasses ${plural(leaves.length, 'is', 'are')} ${
        listed(leaves)}.`;
  };

  // Object properties -> relationships (edges). Both endpoints must be known
  // classes. The edge is logical: it carries only its direction (source entity
  // -> destination entity), no join columns. The foreign-key / key columns are
  // added to the model (logical grain, not a binding) before a graph deploy.
  const relationships: Relationship[] = [];
  for (const p of owl.objectProperties) {
    const anonymous = anonymousWarning(
        `object property '${p.localName}'`,
        [['domain', p.anonymousDomain], ['range', p.anonymousRange]]);
    if (anonymous) {
      warnings.push(anonymous);
      continue;
    }
    const domain = p.domains[0];
    const range = p.ranges[0];
    if (!domain || !range) {
      warnings.push(
          `object property '${p.localName}' is missing an rdfs:domain or ` +
          `rdfs:range; skipped (a relationship needs both endpoints).`);
      continue;
    }
    // An endpoint import leaves out because an earlier class has its name.
    const leftOut = ([['domain', domain], ['range', range]] as const)
                        .filter(([, c]) =>
                                !classNames.has(c) && classNameOfIri.has(c))
                        .map(([end, c]) => `${end} '${
                                 classNameOfIri.get(c)}' (${c})`);
    if (leftOut.length) {
      warnings.push(
          `object property '${p.localName}' has ${leftOut.join(' and ')}, ${
              plural(
                  leftOut.length, 'a second class',
                  'each a second class')} with that name; import leaves ` +
          `out ${plural(leftOut.length, 'that class', 'those classes')} and ` +
          `the property, because a model cannot have two entities with the ` +
          `same name.`);
      continue;
    }
    if (!classNames.has(domain) || !classNames.has(range)) {
      warnings.push(
          `object property '${p.localName}' references a non-class endpoint ` +
          `(domain '${domain}', range '${range}'); skipped.`);
      continue;
    }
    if (relationships.some(r => r.name === p.localName)) {
      warnings.push(
          `object property '${
              p.localName}' duplicates an existing relationship ` +
          `name; skipped (relationship names must be unique).`);
      continue;
    }
    // Leave out, with a warning, a property push rejects as a relationship.
    const parents = dedupe([domain, range]).filter(c => subclasses.has(c));
    const back = relationships.find(
        r => r.source.entity === range && r.destination.entity === domain);
    let problem: string|undefined;
    if (parents.length) {
      problem = `it connects ${listed(parents.map(c => `'${c}'`))}, ${
                    plural(parents.length, 'which has', 'which have')} ` +
          `subclasses, and a relationship may connect only classes with no ` +
          `subclasses. ${parents.map(leavesSentence).join(' ')}`;
    } else if (domain === range) {
      problem = `it runs from '${domain}' to itself, and a relationship ` +
          `must join two different classes.`;
    } else if (back) {
      problem = `it runs from '${domain}' to '${range}', and object ` +
          `property '${back.name}' runs the other way. The relationships ` +
          `between two classes must run in one direction.`;
    }
    if (problem) {
      warnings.push(
          `object property '${p.localName}' is not imported: ${problem}`);
      continue;
    }
    // A relationship maps ONE source to ONE destination. Multiple domains or
    // ranges mean an intersection in OWL, which has no clean single-edge shape,
    // so keep the first of each and say what was dropped rather than losing it
    // silently.
    const ignored = [
      ...p.domains.slice(1).map(d => `domain '${d}'`),
      ...p.ranges.slice(1).map(r => `range '${r}'`),
    ];
    if (ignored.length) {
      warnings.push(
          `object property '${p.localName}' declares more than one endpoint ` +
          `(${ignored.join(', ')}); a relationship maps one source to one ` +
          `destination, so only domain '${domain}' -> range '${
              range}' is kept.`);
    }
    const relationship: Relationship = {
      name: p.localName,
      // A logical edge: direction only, no join columns. The source
      // foreign-key and destination key columns are added to the model (logical
      // grain, not a binding) before a graph deploy.
      source: {entity: domain, columns: []},
      destination: {entity: range, columns: []},
      // No `description`: the OSI relationship has no such slot, so the comment
      // rides in ai_context.instructions (see relationshipAiContext).
      aiContext: relationshipAiContext(
          p.label, p.localName, p.synonyms, p.comment, p.examples),
    };
    relationships.push(relationship);
  }

  const model: SemanticModel = {
    name: modelName,
    description: modelDescription(owl),
    aiContext: ontologyAiContext(owl.ontology, modelName),
    entities,
    relationships,
    metrics: [],
  };
  return {
    model,
    warnings,
    stats: {
      classes: entities.length,
      datatypeProperties: datatypePropertiesConverted,
      objectProperties: relationships.length,
    },
  };
}

// The model description: the ontology header's own description when it has one,
// otherwise a provenance line naming the source base IRI. An owl:versionInfo is
// appended as provenance in either case.
function modelDescription(owl: OwlModel): string {
  const base = owl.ontology?.comment ??
      (owl.baseIri ? `Imported from OWL ontology ${owl.baseIri}` :
                     'Imported from OWL ontology');
  const version = owl.ontology?.version;
  return version ? `${base} (ontology version ${version})` : base;
}
