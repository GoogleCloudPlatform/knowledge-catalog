// Turtle (.ttl) -> OwlModel parser.
//
// A mechanical triples-to-structs step: it reads RDF with `n3`, recognizes the
// OWL/RDFS/SKOS/Dublin-Core terms the converter supports, and fills the staging
// OwlModel (model.ts). All OWL -> OSI mapping policy lives in to_ir.ts, not
// here; this file only decides "which triples matter and where do their values
// go".
//
// Declaration order is preserved: classes and properties appear in the order
// their `rdf:type` triple is first seen in the document, so the generated OSI
// is stable across runs (and matches its golden).

import {Parser, Quad_Object} from 'n3';

import {OwlChainStep, OwlClass, OwlClassExpr, OwlCommonAnnotations, OwlConstraintPolicy, OwlDataRange, OwlDatatypeProperty, OwlDisjointClassesAxiom, OwlIndividual, OwlLiteral, OwlMetric, OwlModel, OwlObjectProperty, OwlOntology, OwlRestriction,} from './model';

// RDF/RDFS/OWL/SKOS/Dublin-Core term IRIs we recognize. Only these; anything
// else is carried by neither the parser nor the model (see the user guide's
// "not covered yet").
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RDFS = 'http://www.w3.org/2000/01/rdf-schema#';
const OWL = 'http://www.w3.org/2002/07/owl#';
const SKOS = 'http://www.w3.org/2004/02/skos/core#';
const DCTERMS = 'http://purl.org/dc/terms/';
const DC = 'http://purl.org/dc/elements/1.1/';
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const XSD_BOOLEAN = `${XSD}boolean`;
const XSD_STRING = `${XSD}string`;
// The two lexical forms of xsd:boolean `true` (XSD admits both `true` and `1`);
// `false`/`0` restate the default and are not carried (see the OWL_DEPRECATED
// case).
const XSD_BOOLEAN_TRUE = new Set(['true', '1']);
// Annotation predicates (by local name) that carry a datatype property's unit
// (K7): qudt:unit, qudt:hasUnit / om:hasUnit, schema:unitCode, and the common
// home-grown `unit` / `unitOfMeasure`.
const UNIT_PREDICATES = new Set(['unit', 'hasUnit', 'unitCode', 'unitOfMeasure']);
// K3 (proposed): the class-level boolean annotation (by local name) that marks
// a class a closed vocabulary (`core:vocabulary true`), and the annotations (by
// local name) that give a vocabulary member its position (`core:sortOrder 3`).
const VOCABULARY_PREDICATE = 'vocabulary';
const ORDER_PREDICATES = new Set(['sortOrder', 'order']);

const RDF_TYPE = `${RDF}type`;
// RDF collection (list) terms, used to walk an owl:hasKey list.
const RDF_FIRST = `${RDF}first`;
const RDF_REST = `${RDF}rest`;
const RDF_NIL = `${RDF}nil`;

const OWL_CLASS = `${OWL}Class`;
const OWL_DATATYPE_PROPERTY = `${OWL}DatatypeProperty`;
const OWL_OBJECT_PROPERTY = `${OWL}ObjectProperty`;
const OWL_INVERSE_FUNCTIONAL_PROPERTY = `${OWL}InverseFunctionalProperty`;
// Property characteristics carried verbatim (no native OSI home). Recognized by
// their rdf:type, like owl:InverseFunctionalProperty, and collected as
// typed-subject sets.
const OWL_SYMMETRIC_PROPERTY = `${OWL}SymmetricProperty`;
const OWL_TRANSITIVE_PROPERTY = `${OWL}TransitiveProperty`;
const OWL_FUNCTIONAL_PROPERTY = `${OWL}FunctionalProperty`;
const OWL_REFLEXIVE_PROPERTY = `${OWL}ReflexiveProperty`;
const OWL_IRREFLEXIVE_PROPERTY = `${OWL}IrreflexiveProperty`;
const OWL_ASYMMETRIC_PROPERTY = `${OWL}AsymmetricProperty`;
const OWL_ONTOLOGY = `${OWL}Ontology`;
// A named individual (K3: a vocabulary member when it is an instance of one of
// the ontology's classes).
const OWL_NAMED_INDIVIDUAL = `${OWL}NamedIndividual`;
// An ontology header's dependency on another ontology, by IRI. Read only by
// parseOwlHeader, which the multi-file import uses to find the imported
// ontology's local file; the merge itself never follows an IRI over the
// network.
const OWL_IMPORTS = `${OWL}imports`;
const OWL_HAS_KEY = `${OWL}hasKey`;
// List-valued constructs whose object is an RDF collection head (a blank node),
// resolved with the same list walker as owl:hasKey. owl:oneOf enumerates a
// class's members; owl:propertyChainAxiom composes a property from a sequence
// of others. The mapper turns them into a vocabulary's members (K3) and a
// derived relationship's `via` (K2), both proposed.
const OWL_ONE_OF = `${OWL}oneOf`;
const OWL_PROPERTY_CHAIN_AXIOM = `${OWL}propertyChainAxiom`;
const OWL_INVERSE_OF = `${OWL}inverseOf`;
const OWL_EQUIVALENT_PROPERTY = `${OWL}equivalentProperty`;
const OWL_PROPERTY_DISJOINT_WITH = `${OWL}propertyDisjointWith`;
const OWL_DISJOINT_WITH = `${OWL}disjointWith`;
const OWL_DEPRECATED = `${OWL}deprecated`;
const OWL_VERSION_INFO = `${OWL}versionInfo`;
const OWL_THING = `${OWL}Thing`;
// Set-level axioms. Each is asserted on an ANONYMOUS node (not a named term)
// typed with one of these, whose `owl:members` list names the set the axiom
// constrains. owl:AllDifferent also accepts the legacy OWL 1
// `owl:distinctMembers` spelling. Carried verbatim at the model level (no
// native OSI home).
const OWL_ALL_DISJOINT_CLASSES = `${OWL}AllDisjointClasses`;
const OWL_ALL_DISJOINT_PROPERTIES = `${OWL}AllDisjointProperties`;
const OWL_ALL_DIFFERENT = `${OWL}AllDifferent`;
const OWL_MEMBERS = `${OWL}members`;
const OWL_DISTINCT_MEMBERS = `${OWL}distinctMembers`;

const RDFS_LABEL = `${RDFS}label`;
const RDFS_COMMENT = `${RDFS}comment`;
const RDFS_DOMAIN = `${RDFS}domain`;
const RDFS_RANGE = `${RDFS}range`;
const RDFS_SUBCLASS_OF = `${RDFS}subClassOf`;
const RDFS_SUBPROPERTY_OF = `${RDFS}subPropertyOf`;
const RDFS_SEE_ALSO = `${RDFS}seeAlso`;
const RDFS_IS_DEFINED_BY = `${RDFS}isDefinedBy`;
const OWL_EQUIVALENT_CLASS = `${OWL}equivalentClass`;
const RDFS_RESOURCE = `${RDFS}Resource`;
// The implicit universal superclasses: every class is trivially a subclass of
// owl:Thing / rdfs:Resource, so an explicit `rdfs:subClassOf` naming one
// carries no inheritance information and is not recorded as `extends` (nor
// warned about).
const TOP_CLASS_IRIS = new Set([OWL_THING, RDFS_RESOURCE]);

const SKOS_ALT_LABEL = `${SKOS}altLabel`;
const SKOS_PREF_LABEL = `${SKOS}prefLabel`;
const SKOS_HIDDEN_LABEL = `${SKOS}hiddenLabel`;
const SKOS_DEFINITION = `${SKOS}definition`;
const SKOS_EXAMPLE = `${SKOS}example`;

const DCTERMS_DESCRIPTION = `${DCTERMS}description`;
const DC_DESCRIPTION = `${DC}description`;

// owl:Restriction vocabulary. A restriction is an anonymous node naming the
// restricted property (owl:onProperty) plus exactly one of the value /
// cardinality facets below; for a qualified cardinality, owl:onClass (object
// property) or owl:onDataRange (datatype property) names the filler.
const OWL_ON_PROPERTY = `${OWL}onProperty`;
const OWL_SOME_VALUES_FROM = `${OWL}someValuesFrom`;
const OWL_ALL_VALUES_FROM = `${OWL}allValuesFrom`;
const OWL_HAS_VALUE = `${OWL}hasValue`;
const OWL_ON_CLASS = `${OWL}onClass`;
const OWL_ON_DATA_RANGE = `${OWL}onDataRange`;
// A class-expression conjunction. Read only where a restriction may appear (the
// blank-node object of rdfs:subClassOf / owl:equivalentClass): its restriction
// conjuncts become restrictions of the class, its named conjuncts superclasses.
const OWL_INTERSECTION_OF = `${OWL}intersectionOf`;
// Cardinality predicates -> [kind, qualified]. Checked in this order, so a
// malformed node carrying several facets resolves deterministically.
const CARDINALITY_PREDICATES: [string, 'exact'|'min'|'max', boolean][] = [
  [`${OWL}qualifiedCardinality`, 'exact', true],
  [`${OWL}cardinality`, 'exact', false],
  [`${OWL}minQualifiedCardinality`, 'min', true],
  [`${OWL}minCardinality`, 'min', false],
  [`${OWL}maxQualifiedCardinality`, 'max', true],
  [`${OWL}maxCardinality`, 'max', false],
];

/**
 * The kcmd annotation vocabulary. OWL (and RDFS) can say WHAT must hold but
 * not how much a violation matters or what to do about one, and a semantic
 * model constraint needs both. These two annotation properties supply them on
 * an ontology term or axiom node:
 *   kcmd:severity    "critical" | "high" | "medium" | "low"
 *   kcmd:onViolation "reject" | "escalate" | "warn"
 * They are ordinary annotation properties, so an OWL reasoner ignores them.
 */
export const KCMD_NS = 'https://kcmd.dev/ns#';
const KCMD_SEVERITY = `${KCMD_NS}severity`;
const KCMD_ON_VIOLATION = `${KCMD_NS}onViolation`;
// The stored code of a vocabulary individual (see OwlModel.individualCodes).
const KCMD_CODE = `${KCMD_NS}code`;
// `<class> kcmd:abstract true|false` overrides the abstract-by-structure rule
// (see abstract.ts).
const KCMD_ABSTRACT = `${KCMD_NS}abstract`;
// `met:x a kcmd:Metric ; kcmd:expression "..." ; kcmd:instructions "..."` --
// a business metric (see OwlMetric). kcmd:unit is read by local name with the
// other unit predicates (UNIT_PREDICATES).
export const KCMD_METRIC = `${KCMD_NS}Metric`;
const KCMD_EXPRESSION = `${KCMD_NS}expression`;
const KCMD_INSTRUCTIONS = `${KCMD_NS}instructions`;
const SKOS_NOTATION = `${SKOS}notation`;

// Class-expression and data-range vocabulary read by the owl:equivalentClass
// definition parser (see parseClassExpr).
const OWL_UNION_OF = `${OWL}unionOf`;
const OWL_COMPLEMENT_OF = `${OWL}complementOf`;
const OWL_ON_DATATYPE = `${OWL}onDatatype`;
const OWL_WITH_RESTRICTIONS = `${OWL}withRestrictions`;
const RDFS_DATATYPE = `${RDFS}Datatype`;
const RDFS_LITERAL = `${RDFS}Literal`;

// One of the three OWL kinds we route a typed subject to.
type OwlKind = 'class'|'datatypeProperty'|'objectProperty';

const KIND_BY_TYPE: Record<string, OwlKind> = {
  [OWL_CLASS]: 'class',
  [OWL_DATATYPE_PROPERTY]: 'datatypeProperty',
  [OWL_OBJECT_PROPERTY]: 'objectProperty',
};

// The namespace-stripped local name of a term IRI: the part after the last `#`
// or `/`. This is the OSI-facing identity of an in-namespace term (e.g. an
// entity/field name); the mapper also uses it to shorten a carried in-namespace
// cross-reference (see to_ir.refValue). Exported for that mapper use.
export function localName(iri: string): string {
  const cut = Math.max(iri.lastIndexOf('#'), iri.lastIndexOf('/'));
  return cut >= 0 ? iri.slice(cut + 1) : iri;
}

// The namespace portion of a term IRI (everything up to and including the last
// `#`/`/`); the ontology's base IRI for provenance, and the key the mapper
// compares against to decide whether a cross-reference is in-namespace (see
// to_ir.refValue). Exported for that mapper use.
export function namespace(iri: string): string|undefined {
  const cut = Math.max(iri.lastIndexOf('#'), iri.lastIndexOf('/'));
  return cut >= 0 ? iri.slice(0, cut + 1) : undefined;
}

// Renders a literal term in the N-Triples form used to carry an rdfs:seeAlso
// literal (see the RDFS_SEE_ALSO case): the lexical value wrapped in double
// quotes, followed by an optional `@lang` language tag or `^^<datatype>` type
// IRI so a language-tagged or typed literal round-trips rather than collapsing
// to a bare string. A plain xsd:string carries no suffix (it is the implicit
// default). Backslash and double quote in the value are escaped, the two
// characters that would otherwise break the wrapping. Reversed by parsing the
// N-Triples literal grammar.
function ntriplesLiteral(
    value: string, language: string, datatype: string): string {
  const quoted = `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  if (language) return `${quoted}@${language}`;
  if (datatype && datatype !== XSD_STRING) return `${quoted}^^<${datatype}>`;
  return quoted;
}

// The most common namespace among a set of term IRIs -- the ontology's own
// namespace. A tie (or a single term) resolves to the first in document order,
// since `best` is only replaced on a STRICTLY greater count. Returns undefined
// for an empty set (a document with no typed terms). Delimiter-exact, unlike
// deriving the base from the ontology IRI (which often omits the trailing
// `#`/`/`).
function dominantNamespace(iris: string[]): string|undefined {
  const counts = new Map<string, number>();
  let best: string|undefined;
  let bestCount = 0;
  for (const iri of iris) {
    const ns = namespace(iri);
    if (ns === undefined) continue;
    const n = (counts.get(ns) ?? 0) + 1;
    counts.set(ns, n);
    if (n > bestCount) {
      bestCount = n;
      best = ns;
    }
  }
  return best;
}

// Per-subject accumulator, filled in a single ordered pass so the first
// rdfs:label wins the `label` slot and later labels / SKOS alt labels become
// synonyms. Descriptions are kept per source predicate so a fixed precedence
// (rdfs:comment > skos:definition > dcterms: > dc:) can be applied at build
// time regardless of the order the triples appear in the document.
interface Annotations {
  label?: string;
  synonyms: string[];
  examples: string[];
  rdfsComment?: string;
  skosDefinition?: string;
  dctermsDescription?: string;
  dcDescription?: string;
  domains: string[];       // raw named rdfs:domain IRIs; resolved via classRef
  // Blank-node rdfs:domain objects (class expressions), resolved at build
  // time: an owl:unionOf adds each member class to `domains`.
  domainNodes: string[];
  ranges: Quad_Object[];   // rdfs:range terms; mapper maps xsd:* -> datatype
  versionInfo?: string;
  keyListHeads: string[];          // owl:hasKey list heads (blank nodes)
  oneOfListHeads: string[];        // owl:oneOf list heads (blank nodes)
  chainListHeads: string[];        // owl:propertyChainAxiom list heads
  subClassOf: string[];            // full IRIs (feed native `extends`)
  subPropertyOf: string[];         // full IRIs (named superproperties)
  equivalentClass: string[];       // full IRIs (named classes only)
  inverseOf: string[];             // full IRIs (named object properties only)
  disjointWith: string[];          // full IRIs (named classes only)
  equivalentProperty: string[];    // full IRIs (named properties only)
  propertyDisjointWith: string[];  // full IRIs (named properties only)
  seeAlso: string[];               // rdfs:seeAlso (IRIs or literals, verbatim)
  isDefinedBy: string[];           // rdfs:isDefinedBy (IRIs, verbatim)
  deprecated: boolean;             // owl:deprecated
  // Blank-node objects of rdfs:subClassOf / owl:equivalentClass, in document
  // order; resolved to OwlRestriction when the node is an owl:Restriction.
  restrictionNodes: {via: 'subClassOf'|'equivalentClass'; node: string}[];
  severity?: string;               // kcmd:severity
  onViolation?: string;            // kcmd:onViolation
  encodedBy?: string;              // <ns>:encodedBy (local name)
  unit?: string;                   // qudt:unit / qudt:hasUnit / *:unit (K7)
  vocabulary?: boolean;            // <ns>:vocabulary true|false (K3)
  abstract?: boolean;              // kcmd:abstract true|false
}

function emptyAnnotations(): Annotations {
  return {
    synonyms: [],
    examples: [],
    domains: [],
    domainNodes: [],
    ranges: [],
    keyListHeads: [],
    oneOfListHeads: [],
    chainListHeads: [],
    subClassOf: [],
    subPropertyOf: [],
    equivalentClass: [],
    inverseOf: [],
    disjointWith: [],
    equivalentProperty: [],
    propertyDisjointWith: [],
    seeAlso: [],
    isDefinedBy: [],
    deprecated: false,
    restrictionNodes: [],
  };
}

// The effective description: the first present of rdfs:comment,
// skos:definition, dcterms:description, dc:description -- a fixed precedence so
// a term with more than one carries the most specific.
function descriptionOf(a: Annotations): string|undefined {
  return a.rdfsComment ?? a.skosDefinition ?? a.dctermsDescription ??
      a.dcDescription;
}

// A boolean annotation value: `true`/`1` or `false`/`0` (xsd:boolean, or the
// same lexical form as a plain literal); undefined for anything else.
function booleanLiteral(value: string): boolean|undefined {
  const v = value.trim().toLowerCase();
  if (XSD_BOOLEAN_TRUE.has(v)) return true;
  if (v === 'false' || v === '0') return false;
  return undefined;
}

// The kcmd constraint policy asserted on a term, or undefined when it carries
// neither annotation (so the model shape stays unchanged for ordinary terms).
function policyOf(a: {severity?: string; onViolation?: string}):
    OwlConstraintPolicy|undefined {
  if (a.severity === undefined && a.onViolation === undefined) return undefined;
  const p: OwlConstraintPolicy = {};
  if (a.severity !== undefined) p.severity = a.severity;
  if (a.onViolation !== undefined) p.onViolation = a.onViolation;
  return p;
}

// The per-term carried annotations (rdfs:seeAlso / isDefinedBy, owl:deprecated
// / versionInfo), shared by classes and both property kinds, projected from the
// accumulator into the model's common-annotation shape.
function commonAnnotations(a: Annotations): OwlCommonAnnotations {
  const c: OwlCommonAnnotations = {
    seeAlso: a.seeAlso,
    isDefinedBy: a.isDefinedBy,
    deprecated: a.deprecated,
    versionInfo: a.versionInfo,
  };
  const policy = policyOf(a);
  if (policy) c.constraintPolicy = policy;
  return c;
}

/**
 * The header facts of one Turtle document that the multi-file import needs
 * before it merges anything: the ontology's own IRI (the subject of its first
 * `a owl:Ontology` triple) and the IRIs it names with `owl:imports`, in
 * document order and deduped. Both are undefined/empty for a document with no
 * header. See converters/owl/imports.ts, which uses them to match an
 * `owl:imports` IRI to a local file.
 */
export interface OwlDocumentHeader {
  ontologyIri?: string;
  imports: string[];
}

/**
 * Reads the ontology header of one Turtle document (see OwlDocumentHeader).
 * Throws on malformed Turtle, like parseOwl.
 */
export function parseOwlHeader(turtle: string): OwlDocumentHeader {
  const quads = new Parser().parse(turtle);
  let ontologyIri: string|undefined;
  for (const q of quads) {
    if (q.predicate.value === RDF_TYPE && q.object.value === OWL_ONTOLOGY &&
        q.subject.termType === 'NamedNode') {
      ontologyIri = q.subject.value;
      break;
    }
  }
  const imports: string[] = [];
  for (const q of quads) {
    // Only the header's own imports: an owl:imports on some other subject is
    // not this document's dependency. With no header, any owl:imports is
    // honored (a headerless module still states what it needs).
    if (q.predicate.value !== OWL_IMPORTS) continue;
    if (ontologyIri !== undefined && q.subject.value !== ontologyIri) continue;
    if (q.object.termType !== 'NamedNode') continue;
    if (!imports.includes(q.object.value)) imports.push(q.object.value);
  }
  return {ontologyIri, imports};
}

/**
 * Parses one Turtle document, or several merged into one ontology, into an
 * OwlModel.
 *
 * Several documents are merged at the TRIPLE level: each is parsed on its own
 * (so each keeps its own `@prefix` / `@base` scope) and the quads are
 * concatenated in argument order before any of the passes below run. That is
 * exactly the RDF merge of the documents, so every rule below applies to the
 * union unchanged:
 *   - a term declared in one document and referenced (rdfs:subClassOf,
 *     rdfs:domain / rdfs:range, owl:hasKey, ...) from another resolves, since
 *     the typed-subject index is built over every document before any
 *     reference is read;
 *   - declaration order is document order across the argument list, so the
 *     generated model is stable for a stable argument order;
 *   - the base namespace is the dominant one across ALL documents;
 *   - the ontology header is the FIRST document's (the root module); a later
 *     module's header is a dependency's, not the model's.
 * Blank-node labels are scoped per document (each gets its own prefix), so two
 * modules that both write `_:r1` never have their restrictions or lists fused.
 *
 * Synchronous: `n3`'s Parser returns the full quad array when called without a
 * callback, which suits a one-shot file import. Throws on malformed Turtle (the
 * parser's own error), which the CLI surfaces.
 */
export function parseOwl(turtle: string|string[]): OwlModel {
  const documents = typeof turtle === 'string' ? [turtle] : turtle;
  const quads = documents.flatMap(
      (doc, i) => new Parser({blankNodePrefix: `d${i}_`}).parse(doc));

  // Pass 1: types. An ordered list of typed subjects (first `rdf:type`
  // occurrence wins the position) plus a kind index; the set of
  // inverse-functional subjects and the ontology-header subject, which are
  // recognized by their type but are not themselves classes/properties.
  // Scanning `quads` directly (not the Store) keeps document order.
  const order: string[] = [];
  const kind = new Map<string, OwlKind>();
  const inverseFunctional = new Set<string>();
  // Property characteristics carried verbatim, each a set of the subjects typed
  // with it. A property is commonly typed with several types (e.g.
  // `a owl:ObjectProperty, owl:SymmetricProperty`), so a characteristic type is
  // recorded here and does not compete with the kind that routes it to a
  // class/property.
  const symmetric = new Set<string>();
  const transitive = new Set<string>();
  const functional = new Set<string>();
  const reflexive = new Set<string>();
  const irreflexive = new Set<string>();
  const asymmetric = new Set<string>();
  // Anonymous set-level-axiom nodes, in document order, deduped by node id
  // within each kind (a duplicate type triple must not list the node twice). A
  // node typed as two different kinds -- legal, if unusual, RDF -- is recorded
  // under each, so the dedup is per-kind rather than one shared seen-set. Their
  // `owl:members` list is resolved after the list structure is known.
  const allDisjointClassesNodes: string[] = [];
  const allDisjointPropertiesNodes: string[] = [];
  const allDifferentNodes: string[] = [];
  const seenDisjointClasses = new Set<string>();
  const seenDisjointProperties = new Set<string>();
  const seenDifferent = new Set<string>();
  // K3: the named subjects declared owl:NamedIndividual, and every named
  // rdf:type of each named subject (first-seen order) -- resolved to the
  // ontology's individuals once every class is known (see the individuals
  // pass below), since a class may be declared after its instances.
  const namedIndividuals = new Set<string>();
  const typesOf = new Map<string, string[]>();
  let ontologyIri: string|undefined;
  for (const q of quads) {
    if (q.predicate.value !== RDF_TYPE) continue;
    const type = q.object.value;
    const subject = q.subject.value;
    if (q.subject.termType === 'NamedNode' &&
        q.object.termType === 'NamedNode') {
      const types = typesOf.get(subject);
      if (!types) {
        typesOf.set(subject, [type]);
      } else if (!types.includes(type)) {
        types.push(type);
      }
    }
    if (type === OWL_NAMED_INDIVIDUAL) {
      if (q.subject.termType === 'NamedNode') namedIndividuals.add(subject);
      continue;
    }
    if (type === OWL_INVERSE_FUNCTIONAL_PROPERTY) {
      inverseFunctional.add(subject);
      continue;
    }
    if (type === OWL_SYMMETRIC_PROPERTY) {
      symmetric.add(subject);
      continue;
    }
    if (type === OWL_TRANSITIVE_PROPERTY) {
      transitive.add(subject);
      continue;
    }
    if (type === OWL_FUNCTIONAL_PROPERTY) {
      functional.add(subject);
      continue;
    }
    if (type === OWL_REFLEXIVE_PROPERTY) {
      reflexive.add(subject);
      continue;
    }
    if (type === OWL_IRREFLEXIVE_PROPERTY) {
      irreflexive.add(subject);
      continue;
    }
    if (type === OWL_ASYMMETRIC_PROPERTY) {
      asymmetric.add(subject);
      continue;
    }
    if (type === OWL_ONTOLOGY) {
      if (ontologyIri === undefined) ontologyIri = subject;
      continue;
    }
    if (type === OWL_ALL_DISJOINT_CLASSES) {
      if (!seenDisjointClasses.has(subject)) {
        seenDisjointClasses.add(subject);
        allDisjointClassesNodes.push(subject);
      }
      continue;
    }
    if (type === OWL_ALL_DISJOINT_PROPERTIES) {
      if (!seenDisjointProperties.has(subject)) {
        seenDisjointProperties.add(subject);
        allDisjointPropertiesNodes.push(subject);
      }
      continue;
    }
    if (type === OWL_ALL_DIFFERENT) {
      if (!seenDifferent.has(subject)) {
        seenDifferent.add(subject);
        allDifferentNodes.push(subject);
      }
      continue;
    }
    const k = KIND_BY_TYPE[type];
    // Only NAMED terms become classes/properties. A blank-node subject typed
    // owl:Class is an anonymous class expression -- the
    // `owl:equivalentClass [ a owl:Class ; owl:intersectionOf (...) ]` form
    // Protégé emits, likewise owl:unionOf / owl:complementOf / owl:oneOf
    // wrappers -- and has no identity to become an entity (its generated id,
    // e.g. `n3-172`, would otherwise leak out as an entity name). The same
    // holds for a blank node typed as a property (e.g. an anonymous
    // `[ owl:inverseOf p ]` property expression). Such nodes stay reachable
    // through the triples that reference them; they are just not routed to a
    // kind, so they neither become model terms nor count in the import stats.
    if (!k || q.subject.termType !== 'NamedNode') continue;
    // The importer's own kcmd: vocabulary is not domain content: an ontology
    // declares `kcmd:Metric a owl:Class` so OWL tools accept its metric
    // individuals, and that class must not become an entity.
    if (subject.startsWith(KCMD_NS)) continue;
    if (!kind.has(subject)) {
      kind.set(subject, k);
      order.push(subject);
    }
  }

  // Pass 2: RDF list structure (rdf:first / rdf:rest), so an owl:hasKey list
  // can be resolved to its member properties. List nodes are blank nodes
  // unrelated to the typed subjects, so they are collected separately.
  const listFirst = new Map<string, string>();
  const listRest = new Map<string, string>();
  // The `owl:members` list head of each set-level-axiom node. owl:members (OWL
  // 2) wins over the legacy owl:distinctMembers (OWL 1, owl:AllDifferent only)
  // when a node carries both, regardless of the order the two triples appear.
  // owl:distinctMembers is honored ONLY on an owl:AllDifferent node, matching
  // the OWL spec (it has no meaning on the disjointness axioms), so a stray
  // owl:distinctMembers on an owl:AllDisjoint* node is ignored rather than
  // carried.
  const membersHead = new Map<string, string>();
  // The rdf:first TERM of each list node (not just its value), so a class
  // definition can tell a literal member (`owl:oneOf ("Diamond" ...)`, a data
  // enumeration) from an IRI or blank-node one.
  const listFirstTerm = new Map<string, (typeof quads)[number]['object']>();
  // The property each anonymous inverse expression (`[ owl:inverseOf p ]`, a
  // blank node) reads backwards, so a chain member that is one is written as
  // `^<p>` rather than as its generated blank-node id, which differs run to
  // run.
  const anonymousInverse = new Map<string, string>();
  for (const q of quads) {
    if (q.predicate.value === RDF_FIRST) {
      listFirst.set(q.subject.value, q.object.value);
      listFirstTerm.set(q.subject.value, q.object);
    } else if (q.predicate.value === RDF_REST)
      listRest.set(q.subject.value, q.object.value);
    else if (q.predicate.value === OWL_MEMBERS)
      membersHead.set(q.subject.value, q.object.value);
    else if (
        q.predicate.value === OWL_DISTINCT_MEMBERS &&
        seenDifferent.has(q.subject.value) && !membersHead.has(q.subject.value))
      membersHead.set(q.subject.value, q.object.value);
    else if (
        q.predicate.value === OWL_INVERSE_OF &&
        q.subject.termType === 'BlankNode' && q.object.termType === 'NamedNode')
      anonymousInverse.set(q.subject.value, q.object.value);
  }
  // Resolves an RDF collection to its member IRIs, following rdf:rest to nil.
  // Defensive against a cycle or a missing link (stops at the first gap).
  const resolveList = (head: string): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    let node: string|undefined = head;
    while (node && node !== RDF_NIL && !seen.has(node)) {
      seen.add(node);
      const value = listFirst.get(node);
      if (value === undefined) break;
      out.push(value);
      node = listRest.get(node);
    }
    return out;
  };

  // Pass 3: accumulate annotations for each typed subject (and the ontology
  // header) in document order, so the first label is the primary and the rest
  // are synonyms.
  const annotations = new Map<string, Annotations>();
  const annotationsFor = (iri: string): Annotations => {
    let a = annotations.get(iri);
    if (!a) {
      a = emptyAnnotations();
      annotations.set(iri, a);
    }
    return a;
  };
  const annotated = (iri: string): boolean =>
      kind.has(iri) || iri === ontologyIri;
  for (const q of quads) {
    const subject = q.subject.value;
    if (!annotated(subject)) continue;
    const a = annotationsFor(subject);
    switch (q.predicate.value) {
      case RDFS_LABEL:
        // First label -> the display label; any further label -> a synonym.
        if (a.label === undefined)
          a.label = q.object.value;
        else
          a.synonyms.push(q.object.value);
        break;
      case SKOS_ALT_LABEL:
      case SKOS_PREF_LABEL:
      case SKOS_HIDDEN_LABEL:
        a.synonyms.push(q.object.value);
        break;
      case SKOS_EXAMPLE:
        a.examples.push(q.object.value);
        break;
      case RDFS_COMMENT:
        a.rdfsComment = q.object.value;
        break;
      case SKOS_DEFINITION:
        a.skosDefinition = q.object.value;
        break;
      case DCTERMS_DESCRIPTION:
        a.dctermsDescription = q.object.value;
        break;
      case DC_DESCRIPTION:
        a.dcDescription = q.object.value;
        break;
      case RDFS_DOMAIN:
        // A named class IRI is resolved via classRef at build time; a blank
        // node is a class expression (`[ owl:unionOf (A B) ]`), resolved once
        // the blank-node facts are known (see resolveDomainNode).
        if (q.object.termType === 'BlankNode')
          a.domainNodes.push(q.object.value);
        else if (q.object.termType === 'NamedNode')
          a.domains.push(q.object.value);
        break;
      case RDFS_RANGE:
        a.ranges.push(q.object);  // kept as a term; mapper maps xsd:*
        break;
      case OWL_VERSION_INFO:
        a.versionInfo = q.object.value;
        break;
      case OWL_HAS_KEY:
        a.keyListHeads.push(q.object.value);
        break;
      case OWL_ONE_OF:
        // Enumerated class -> a vocabulary's members (K3). The object is an
        // RDF collection head; the members (usually individuals) are resolved
        // with the list walker at build time. This is recorded for any
        // annotated subject, but only the class build reads it -- if the
        // subject is typed a property instead, the heads are collected here and
        // then dropped (an owl:oneOf on a property is not meaningful).
        a.oneOfListHeads.push(q.object.value);
        break;
      case OWL_PROPERTY_CHAIN_AXIOM:
        // Property chain -> a derived relationship's `via` (K2). The object is
        // an RDF collection head naming the composed steps, in order.
        a.chainListHeads.push(q.object.value);
        break;
      case RDFS_SUBCLASS_OF:
        // Class hierarchy -> the entity's `extends`. Named superclasses are
        // resolved via classRef at build time. The implicit universal
        // superclasses (owl:Thing / rdfs:Resource) are ignored -- every class
        // subclasses them, so they carry no inheritance information.
        if (q.object.termType === 'NamedNode' &&
            !TOP_CLASS_IRIS.has(q.object.value))
          a.subClassOf.push(q.object.value);
        // A blank-node superclass may be an owl:Restriction -- a property
        // constraint every member satisfies. Recorded here and resolved once
        // the blank-node facts are known (see resolveRestriction); a blank
        // node that turns out not to be a restriction is dropped there.
        else if (q.object.termType === 'BlankNode')
          a.restrictionNodes.push({via: 'subClassOf', node: q.object.value});
        break;
      case RDFS_SUBPROPERTY_OF:
        // Property hierarchy -> no native OSI home; carried verbatim by the
        // mapper as a custom extension. Named superproperties only (a
        // blank-node property expression is out of scope). The full IRI is
        // kept; the mapper shortens an in-namespace one (see to_ir.refValue).
        if (q.object.termType === 'NamedNode')
          a.subPropertyOf.push(q.object.value);
        break;
      case OWL_EQUIVALENT_CLASS:
        // Class equivalence -> no native OSI home; carried verbatim. Named
        // classes only; a blank-node class expression (owl:intersectionOf, ...)
        // is a class definition, not a plain cross-reference, so it is ignored
        // (out of scope, like a blank-node subClassOf).
        if (q.object.termType === 'NamedNode')
          a.equivalentClass.push(q.object.value);
        // A bare owl:Restriction as the equivalent class defines membership
        // by the restriction; every member still satisfies it, so it yields
        // the same constraint. So does a restriction conjunct of an
        // owl:intersectionOf (the Protégé defined-class shape); see
        // expandClassExpression. Any other blank-node expression is dropped
        // when resolved.
        else if (q.object.termType === 'BlankNode')
          a.restrictionNodes.push(
              {via: 'equivalentClass', node: q.object.value});
        break;
      case KCMD_SEVERITY:
        if (q.object.termType === 'Literal') a.severity = q.object.value;
        break;
      case KCMD_ON_VIOLATION:
        if (q.object.termType === 'Literal') a.onViolation = q.object.value;
        break;
      case KCMD_ABSTRACT:
        if (q.object.termType === 'Literal' && a.abstract === undefined)
          a.abstract = booleanLiteral(q.object.value);
        break;
      case OWL_DISJOINT_WITH:
        // Class disjointness -> no native OSI home; carried verbatim. Named
        // classes only (a blank-node class expression is out of scope).
        if (q.object.termType === 'NamedNode')
          a.disjointWith.push(q.object.value);
        break;
      case OWL_INVERSE_OF:
        // Inverse edge -> no native OSI home; carried verbatim. Named object
        // properties only.
        if (q.object.termType === 'NamedNode') a.inverseOf.push(q.object.value);
        break;
      case OWL_EQUIVALENT_PROPERTY:
        // Property equivalence -> no native OSI home; carried verbatim. Named
        // properties only.
        if (q.object.termType === 'NamedNode')
          a.equivalentProperty.push(q.object.value);
        break;
      case OWL_PROPERTY_DISJOINT_WITH:
        // Property disjointness -> no native OSI home; carried verbatim. Named
        // properties only.
        if (q.object.termType === 'NamedNode')
          a.propertyDisjointWith.push(q.object.value);
        break;
      case RDFS_SEE_ALSO:
        // A pointer to further information -> carried verbatim as an N-Triples
        // object term, so an IRI stays distinguishable from a literal on
        // round-trip: an IRI as `<iri>`, a literal as `"text"` with any
        // language tag (`@en`) or datatype (`^^<iri>`) preserved (see
        // ntriplesLiteral). seeAlso is the only carried slot that admits either
        // kind; every other carries a bare IRI or local name. A blank node has
        // no stable identity to carry, so it is skipped.
        if (q.object.termType === 'NamedNode')
          a.seeAlso.push(`<${q.object.value}>`);
        else if (q.object.termType === 'Literal')
          a.seeAlso.push(ntriplesLiteral(
              q.object.value, q.object.language,
              q.object.datatype?.value ?? ''));
        break;
      case RDFS_IS_DEFINED_BY:
        // The resource (usually the defining ontology) that defines this term
        // -> carried verbatim. Named resources only.
        if (q.object.termType === 'NamedNode')
          a.isDefinedBy.push(q.object.value);
        break;
      case OWL_DEPRECATED:
        // Lifecycle flag -> carried only for an xsd:boolean literal that is
        // `true`. That is the one meaningful assertion; an explicit `false`/`0`
        // restates the default, and a non-boolean value (e.g. the string
        // "true") is malformed -- neither is carried. Both XSD lexical forms of
        // true (`true` and `1`) are accepted.
        if (q.object.termType === 'Literal' &&
            q.object.datatype?.value === XSD_BOOLEAN &&
            XSD_BOOLEAN_TRUE.has(q.object.value))
          a.deprecated = true;
        break;
      default:
        // `<objectProperty> <ns>:encodedBy <datatypeProperty>` -- the edge's
        // value is stored as a code column (see OwlObjectProperty.encodedBy).
        // Matched by local name so kcmd:encodedBy and an ontology's own
        // annotation property both work; first one wins.
        if (localName(q.predicate.value) === 'encodedBy' &&
            q.object.termType === 'NamedNode' && a.encodedBy === undefined)
          a.encodedBy = localName(q.object.value);
        // `<datatypeProperty> qudt:unit unit:USD` (or qudt:hasUnit, om:hasUnit,
        // schema:unitCode, or an ontology's own `unit` / `unitOfMeasure`
        // annotation property, IRI or literal) -- the unit a value is measured
        // in (K7). Matched by local name, like encodedBy; first one wins.
        else if (UNIT_PREDICATES.has(localName(q.predicate.value)) &&
                 a.unit === undefined) {
          if (q.object.termType === 'NamedNode') {
            a.unit = localName(q.object.value);
          } else if (q.object.termType === 'Literal' && q.object.value.trim()) {
            a.unit = q.object.value.trim();
          }
        }
        // `<class> <ns>:vocabulary true` -- the class is a closed vocabulary
        // (K3); `false` keeps it a data class. Matched by local name; first
        // boolean wins.
        else if (localName(q.predicate.value) === VOCABULARY_PREDICATE &&
                 q.object.termType === 'Literal' &&
                 a.vocabulary === undefined) {
          a.vocabulary = booleanLiteral(q.object.value);
        }
        break;
    }
  }

  const classes: OwlClass[] = [];
  const datatypeProperties: OwlDatatypeProperty[] = [];
  const objectProperties: OwlObjectProperty[] = [];

  // The class IRI import writes under each local name: the first, as to_ir
  // skips a later class with the same local name.
  const classOfName = new Map<string, string>();
  for (const iri of order) {
    const name = localName(iri);
    if (kind.get(iri) === 'class' && !classOfName.has(name)) {
      classOfName.set(name, iri);
    }
  }
  // How a superclass, domain or range names its class: by local name when
  // import writes that class as an entity, and by full IRI otherwise. So
  // foaf:Person never resolves to the entity written for ex:Person.
  const classRef = (ref: string): string =>
      classOfName.get(localName(ref)) === ref ? localName(ref) : ref;

  // Pass 4: facts about anonymous axiom nodes -- owl:Restriction nodes and the
  // owl:AllDisjointClasses nodes -- which are not typed terms, so pass 3 did not
  // collect them. Only the first value per predicate is kept (each facet of a
  // restriction is single-valued).
  type Term = (typeof quads)[number]['object'];
  const nodeFacts = new Map<string, Map<string, Term>>();
  for (const q of quads) {
    if (annotated(q.subject.value)) continue;
    let facts = nodeFacts.get(q.subject.value);
    if (!facts) {
      facts = new Map();
      nodeFacts.set(q.subject.value, facts);
    }
    if (!facts.has(q.predicate.value)) facts.set(q.predicate.value, q.object);
  }
  const literalOf = (t: Term|undefined): string|undefined =>
      t?.termType === 'Literal' ? t.value : undefined;
  const nodePolicy = (facts: Map<string, Term>): OwlConstraintPolicy|undefined =>
      policyOf({
        severity: literalOf(facts.get(KCMD_SEVERITY)),
        onViolation: literalOf(facts.get(KCMD_ON_VIOLATION)),
      });
  // Resolves a blank-node class expression to an OwlRestriction, or undefined
  // when it is not one (no owl:onProperty naming a property, or no recognized
  // value/cardinality facet). An intersection is expanded by
  // expandClassExpression below; unions, complements, ... stay out of scope
  // and are dropped, as before.
  const resolveRestriction =
      (ref: {via: 'subClassOf'|'equivalentClass'; node: string}):
          OwlRestriction|undefined => {
            const facts = nodeFacts.get(ref.node);
            const onProperty = facts?.get(OWL_ON_PROPERTY);
            if (!facts || onProperty?.termType !== 'NamedNode') return undefined;
            const r: OwlRestriction = {
              via: ref.via,
              property: onProperty.value,
              kind: 'some',
              qualified: false,
            };
            const setFiller = (t: Term|undefined) => {
              if (t?.termType === 'NamedNode') r.filler = t.value;
              else if (t?.termType === 'BlankNode') r.anonymousFiller = true;
            };
            const some = facts.get(OWL_SOME_VALUES_FROM);
            const all = facts.get(OWL_ALL_VALUES_FROM);
            const has = facts.get(OWL_HAS_VALUE);
            const card = CARDINALITY_PREDICATES.find(([p]) => facts.has(p));
            if (some) {
              setFiller(some);
            } else if (all) {
              r.kind = 'all';
              setFiller(all);
            } else if (has) {
              r.kind = 'value';
              r.value = has.termType === 'NamedNode' ? localName(has.value) :
                                                        has.value;
            } else if (card) {
              const [pred, kind, qualified] = card;
              const raw = literalOf(facts.get(pred))?.trim();
              const n = raw ? Number(raw) : NaN;
              if (!Number.isInteger(n) || n < 0) return undefined;
              r.kind = kind;
              r.cardinality = n;
              if (qualified) {
                r.qualified = true;
                setFiller(facts.get(OWL_ON_CLASS) ?? facts.get(OWL_ON_DATA_RANGE));
              }
            } else {
              return undefined;
            }
            const comment = literalOf(facts.get(RDFS_COMMENT));
            if (comment !== undefined) r.comment = comment;
            const policy = nodePolicy(facts);
            if (policy) r.policy = policy;
            return r;
          };
  // Blank-node ids, so a list member (resolveList yields bare values) can be
  // told apart from a named class IRI.
  const blankIds = new Set(
      quads.filter(q => q.subject.termType === 'BlankNode')
          .map(q => q.subject.value));
  // Expands the blank-node object of a class's rdfs:subClassOf /
  // owl:equivalentClass into what it says about the class:
  //   - a bare owl:Restriction -> that restriction;
  //   - an owl:intersectionOf -> each conjunct: a restriction conjunct becomes
  //     a restriction of the class (C ≡ D ⊓ ∃p.X entails C ⊑ ∃p.X, so every
  //     member satisfies it -- the Protégé "defined class" shape), a NAMED
  //     conjunct a superclass (C ⊑ D, raw IRI so self-references can be
  //     filtered by full IRI before classRef), and a nested intersection is
  //     flattened. Any other conjunct (a union, a complement, an enumeration)
  //     states no single rule every member obeys and is dropped, as before.
  // Anything else yields nothing (out of scope, dropped as before).
  const expandClassExpression =
      (ref: {via: 'subClassOf'|'equivalentClass'; node: string},
       seen = new Set<string>()): {restrictions: OwlRestriction[]; named: string[]} => {
        const out = {restrictions: [] as OwlRestriction[], named: [] as string[]};
        if (seen.has(ref.node)) return out;  // defensive: a cyclic list
        seen.add(ref.node);
        const head = nodeFacts.get(ref.node)?.get(OWL_INTERSECTION_OF);
        if (!head) {
          const r = resolveRestriction(ref);
          if (r) out.restrictions.push(r);
          return out;
        }
        for (const member of resolveList(head.value)) {
          if (!blankIds.has(member)) {
            if (!TOP_CLASS_IRIS.has(member)) out.named.push(member);
            continue;
          }
          const inner = expandClassExpression({via: ref.via, node: member}, seen);
          out.restrictions.push(...inner.restrictions);
          out.named.push(...inner.named);
        }
        if (out.named.length) {
          for (const r of out.restrictions) {
            r.intersectedWith = out.named.map(localName);
          }
        }
        return out;
      };
  // The literal behind a term, as written.
  const owlLiteral = (t: Term): OwlLiteral => {
    const lit: OwlLiteral = {value: t.value};
    if (t.termType === 'Literal') {
      if (t.language) {
        lit.language = t.language;
      } else {
        lit.datatype = t.datatype?.value ?? XSD_STRING;
      }
    }
    return lit;
  };
  // The members of an RDF collection as terms (see listFirstTerm).
  const resolveListTerms = (head: string): Term[] => {
    const out: Term[] = [];
    const seen = new Set<string>();
    let node: string|undefined = head;
    while (node && node !== RDF_NIL && !seen.has(node)) {
      seen.add(node);
      const value = listFirstTerm.get(node);
      if (value === undefined) break;
      out.push(value);
      node = listRest.get(node);
    }
    return out;
  };
  // A restriction filler / qualified-cardinality range: a data range when it
  // is a datatype (named in the XSD namespace or rdfs:Literal, or an
  // anonymous rdfs:Datatype node), otherwise a class expression.
  const parseFiller = (t: Term, seen: Set<string>): OwlClassExpr|OwlDataRange => {
    if (t.termType === 'NamedNode') {
      return t.value.startsWith(XSD) || t.value === RDFS_LITERAL ?
          {kind: 'datatype', iri: t.value} :
          {kind: 'named', iri: t.value};
    }
    const facts = nodeFacts.get(t.value);
    const onDatatype = facts?.get(OWL_ON_DATATYPE);
    if (facts && onDatatype?.termType === 'NamedNode') {
      const head = facts.get(OWL_WITH_RESTRICTIONS);
      const facets: {facet: string; value: OwlLiteral}[] = [];
      for (const member of head ? resolveListTerms(head.value) : []) {
        for (const [facet, value] of nodeFacts.get(member.value) ?? []) {
          if (facet.startsWith(XSD) && value.termType === 'Literal')
            facets.push({facet, value: owlLiteral(value)});
        }
      }
      return {kind: 'facets', datatype: onDatatype.value, facets};
    }
    const oneOf = facts?.get(OWL_ONE_OF);
    if (oneOf) {
      const members = resolveListTerms(oneOf.value);
      if (members.length && members.every(m => m.termType === 'Literal')) {
        return {kind: 'dataOneOf', values: members.map(owlLiteral)};
      }
    }
    if (facts?.get(RDF_TYPE)?.value === RDFS_DATATYPE) {
      return {kind: 'unsupported', construct: 'an rdfs:Datatype expression'};
    }
    return parseClassExpr(t, seen);
  };
  // An owl:equivalentClass object as a full class expression (see
  // OwlClassExpr). Structural only -- the mapper decides what compiles.
  const parseClassExpr = (t: Term, seen = new Set<string>()): OwlClassExpr => {
    if (t.termType === 'NamedNode') return {kind: 'named', iri: t.value};
    if (t.termType !== 'BlankNode') {
      return {kind: 'unsupported', construct: `a ${t.termType} class term`};
    }
    if (seen.has(t.value)) {
      return {kind: 'unsupported', construct: 'a cyclic class expression'};
    }
    const inner = new Set(seen).add(t.value);
    const facts = nodeFacts.get(t.value);
    if (!facts) return {kind: 'unsupported', construct: 'an empty class node'};
    const and = facts.get(OWL_INTERSECTION_OF);
    const or = facts.get(OWL_UNION_OF);
    const not = facts.get(OWL_COMPLEMENT_OF);
    const oneOf = facts.get(OWL_ONE_OF);
    const onProperty = facts.get(OWL_ON_PROPERTY);
    if (and || or) {
      return {
        kind: and ? 'and' : 'or',
        operands: resolveListTerms((and ?? or)!.value)
                      .map(m => parseClassExpr(m, inner)),
      };
    }
    if (not) return {kind: 'not', operand: parseClassExpr(not, inner)};
    if (oneOf) {
      const members = resolveListTerms(oneOf.value);
      if (members.every(m => m.termType === 'NamedNode')) {
        return {kind: 'oneOf', members: members.map(m => m.value)};
      }
      return {kind: 'unsupported', construct: 'an owl:oneOf of literals'};
    }
    if (onProperty) {
      if (onProperty.termType !== 'NamedNode') {
        return {
          kind: 'unsupported',
          construct: 'a restriction on an anonymous (inverse) property',
        };
      }
      const some = facts.get(OWL_SOME_VALUES_FROM);
      const all = facts.get(OWL_ALL_VALUES_FROM);
      const has = facts.get(OWL_HAS_VALUE);
      const card = CARDINALITY_PREDICATES.find(([p]) => facts.has(p));
      const base = {kind: 'restriction' as const, property: onProperty.value};
      if (some) {
        return {...base, restriction: 'some', filler: parseFiller(some, inner)};
      }
      if (all) {
        return {...base, restriction: 'all', filler: parseFiller(all, inner)};
      }
      if (has) {
        return {
          ...base,
          restriction: 'value',
          value: has.termType === 'Literal' ? {literal: owlLiteral(has)} :
                                              {iri: has.value},
        };
      }
      if (card) {
        const [pred, kind, qualified] = card;
        const raw = literalOf(facts.get(pred))?.trim();
        const n = raw ? Number(raw) : NaN;
        if (!Number.isInteger(n) || n < 0) {
          return {kind: 'unsupported', construct: 'a malformed cardinality'};
        }
        const range = qualified ?
            (facts.get(OWL_ON_CLASS) ?? facts.get(OWL_ON_DATA_RANGE)) :
            undefined;
        return {
          ...base,
          restriction: kind,
          cardinality: n,
          ...(range ? {filler: parseFiller(range, inner)} : {}),
        };
      }
      return {kind: 'unsupported', construct: 'a restriction with no facet'};
    }
    return {kind: 'unsupported', construct: 'an anonymous class expression'};
  };
  // The code each named individual is stored as (see OwlModel.individualCodes):
  // kcmd:code, else skos:notation, else any `…#code` annotation.
  const individualCodes: Record<string, string> = {};
  for (const [subject, facts] of nodeFacts) {
    if (blankIds.has(subject)) continue;
    let code = literalOf(facts.get(KCMD_CODE)) ??
        literalOf(facts.get(SKOS_NOTATION));
    if (code === undefined) {
      for (const [p, v] of facts) {
        if (localName(p) === 'code' && v.termType === 'Literal') {
          code = v.value;
          break;
        }
      }
    }
    if (code !== undefined) individualCodes[subject] = code;
  }
  // K3: the ontology's named individuals -- every named subject declared
  // owl:NamedIndividual or typed with one of its classes, that is not itself
  // a class/property or the ontology header -- in document order. Their
  // labels, definition and sort order are read in one ordered pass (the first
  // label wins, like a term's); every value read here is a literal.
  const individualAcc = new Map<string, {
    labels: string[]; prefLabels: string[]; altLabels: string[];
    definition?: string; comment?: string; description?: string; order?: string;
  }>();
  for (const [subject, types] of typesOf) {
    if (kind.has(subject) || subject === ontologyIri) continue;
    if (types.includes(KCMD_METRIC)) continue;  // a metric, read below
    if (!namedIndividuals.has(subject) &&
        !types.some(t => kind.get(t) === 'class')) {
      continue;
    }
    individualAcc.set(subject, {labels: [], prefLabels: [], altLabels: []});
  }
  for (const q of quads) {
    const acc = individualAcc.get(q.subject.value);
    if (!acc || q.object.termType !== 'Literal') continue;
    const value = q.object.value;
    switch (q.predicate.value) {
      case RDFS_LABEL:
        acc.labels.push(value);
        break;
      case SKOS_PREF_LABEL:
        acc.prefLabels.push(value);
        break;
      case SKOS_ALT_LABEL:
      case SKOS_HIDDEN_LABEL:
        acc.altLabels.push(value);
        break;
      case SKOS_DEFINITION:
        acc.definition ??= value;
        break;
      case RDFS_COMMENT:
        acc.comment ??= value;
        break;
      case DCTERMS_DESCRIPTION:
      case DC_DESCRIPTION:
        acc.description ??= value;
        break;
      default:
        if (ORDER_PREDICATES.has(localName(q.predicate.value))) {
          acc.order ??= value.trim();
        }
        break;
    }
  }
  const individuals: OwlIndividual[] = [];
  for (const [iri, acc] of individualAcc) {
    const labels = [...acc.labels, ...acc.prefLabels];
    const individual: OwlIndividual = {
      iri,
      localName: localName(iri),
      types: (typesOf.get(iri) ?? []).filter(t => kind.get(t) === 'class'),
      named: namedIndividuals.has(iri),
      synonyms: [...labels.slice(1), ...acc.altLabels],
    };
    if (labels.length) individual.label = labels[0];
    const definition = acc.definition ?? acc.comment ?? acc.description;
    if (definition !== undefined) individual.definition = definition;
    if (individualCodes[iri] !== undefined) individual.code = individualCodes[iri];
    if (acc.order !== undefined) individual.order = acc.order;
    individuals.push(individual);
  }
  // The kcmd:Metric individuals (see OwlMetric), in document order. Values
  // are read in one ordered pass; the first expression / definition /
  // instructions / unit wins.
  const metricAcc = new Map<string, {
    labels: string[]; prefLabels: string[]; altLabels: string[];
    expression?: string; definition?: string; comment?: string;
    description?: string; instructions?: string; unit?: string;
  }>();
  for (const [subject, types] of typesOf) {
    if (types.includes(KCMD_METRIC) && !kind.has(subject)) {
      metricAcc.set(subject, {labels: [], prefLabels: [], altLabels: []});
    }
  }
  for (const q of quads) {
    const acc = metricAcc.get(q.subject.value);
    if (!acc) continue;
    const p = q.predicate.value;
    if (UNIT_PREDICATES.has(localName(p)) && acc.unit === undefined) {
      if (q.object.termType === 'NamedNode') {
        acc.unit = localName(q.object.value);
      } else if (q.object.termType === 'Literal' && q.object.value.trim()) {
        acc.unit = q.object.value.trim();
      }
      continue;
    }
    if (q.object.termType !== 'Literal') continue;
    const value = q.object.value;
    switch (p) {
      case RDFS_LABEL:
        acc.labels.push(value);
        break;
      case SKOS_PREF_LABEL:
        acc.prefLabels.push(value);
        break;
      case SKOS_ALT_LABEL:
      case SKOS_HIDDEN_LABEL:
        acc.altLabels.push(value);
        break;
      case KCMD_EXPRESSION:
        if (value.trim()) acc.expression ??= value.trim();
        break;
      case KCMD_INSTRUCTIONS:
        acc.instructions ??= value;
        break;
      case SKOS_DEFINITION:
        acc.definition ??= value;
        break;
      case RDFS_COMMENT:
        acc.comment ??= value;
        break;
      case DCTERMS_DESCRIPTION:
      case DC_DESCRIPTION:
        acc.description ??= value;
        break;
      default:
        break;
    }
  }
  const metrics: OwlMetric[] = [];
  for (const [iri, acc] of metricAcc) {
    const metric: OwlMetric = {
      iri,
      localName: localName(iri),
      labels: [...acc.prefLabels, ...acc.labels],
      altLabels: acc.altLabels,
    };
    if (acc.expression !== undefined) metric.expression = acc.expression;
    const definition = acc.definition ?? acc.comment ?? acc.description;
    if (definition !== undefined) metric.definition = definition;
    if (acc.instructions !== undefined) metric.instructions = acc.instructions;
    if (acc.unit !== undefined) metric.unit = acc.unit;
    if (typesOf.get(iri)?.includes(`${SKOS}Concept`)) metric.concept = true;
    metrics.push(metric);
  }
  // A blank-node rdfs:domain (see Annotations.domainNodes) as the classes it
  // names. An owl:unionOf is the one shape that maps: the property applies to
  // instances of ANY member, so the field goes on each member class (unlike
  // several rdfs:domain triples, which OWL reads as an intersection). A
  // nested union is flattened; any other anonymous member (an intersection,
  // a restriction, ...) or a non-union expression is reported in
  // `unsupported` (by construct, for the mapper's warning) and skipped.
  const describeClassNode = (node: string): string =>
      describeClassExpr(nodeFacts.get(node));
  const resolveDomainNode =
      (node: string, seen = new Set<string>()):
          {named: string[]; unsupported: string[]} => {
            const out = {named: [] as string[], unsupported: [] as string[]};
            if (seen.has(node)) {
              out.unsupported.push('a cyclic class expression');
              return out;
            }
            seen.add(node);
            const union = nodeFacts.get(node)?.get(OWL_UNION_OF);
            if (!union) {
              out.unsupported.push(describeClassNode(node));
              return out;
            }
            for (const m of resolveListTerms(union.value)) {
              if (m.termType === 'NamedNode') {
                if (!TOP_CLASS_IRIS.has(m.value)) {
                  out.named.push(classRef(m.value));
                }
              } else if (
                  m.termType === 'BlankNode' &&
                  nodeFacts.get(m.value)?.has(OWL_UNION_OF)) {
                const inner = resolveDomainNode(m.value, seen);
                out.named.push(...inner.named);
                out.unsupported.push(...inner.unsupported);
              } else if (m.termType === 'BlankNode') {
                out.unsupported.push(`an owl:unionOf member that is ${
                    describeClassNode(m.value)}`);
              } else {
                out.unsupported.push(
                    `an owl:unionOf member that is a ${m.termType}`);
              }
            }
            return out;
          };
  // Every domain of a property: the named rdfs:domain classes as declared,
  // then the members of each union domain not already listed.
  const domainsOf = (a: Annotations):
      {domains: string[]; unsupported: string[]} => {
        const domains = a.domains.map(classRef);
        const unsupported: string[] = [];
        for (const node of a.domainNodes) {
          const r = resolveDomainNode(node);
          for (const d of r.named) if (!domains.includes(d)) domains.push(d);
          unsupported.push(...r.unsupported);
        }
        return {domains, unsupported};
      };
  // Every range of an object property: named classes via classRef, plus any
  // blank-node class expressions as unsupported constructs for the warning.
  const rangesOf = (a: Annotations):
      {ranges: string[]; unsupported: string[]} => {
        const ranges: string[] = [];
        const unsupported: string[] = [];
        for (const t of a.ranges) {
          if (t.termType === 'NamedNode') {
            ranges.push(classRef(t.value));
          } else if (t.termType === 'BlankNode') {
            unsupported.push(describeClassNode(t.value));
          }
        }
        return {ranges, unsupported};
      };
  // K2: one owl:propertyChainAxiom list member as a step -- a named property,
  // or an anonymous `[ owl:inverseOf p ]` (p walked backwards). Any other
  // member (a nested expression, a literal) is flagged so the mapper can say
  // why the chain is not imported.
  const chainStep = (term: Term): OwlChainStep => {
    if (term.termType === 'NamedNode') return {property: term.value};
    const inverse = term.termType === 'BlankNode' ?
        nodeFacts.get(term.value)?.get(OWL_INVERSE_OF) :
        undefined;
    if (inverse?.termType === 'NamedNode') {
      return {property: inverse.value, inverse: true};
    }
    return {
      property: '',
      unsupported: term.termType === 'BlankNode' ?
          'an anonymous property expression other than owl:inverseOf' :
          `a ${term.termType} chain member`,
    };
  };
  // The ontology's own namespace: the one shared by MOST of its typed terms.
  // Taking the most common namespace (not merely the first typed term's) is
  // robust to a document that also types a handful of foreign-namespace terms
  // -- e.g. an imported class it annotates -- which would otherwise hijack the
  // base if one happened to appear first and silently invert the mapper's
  // in-namespace/cross-namespace shortening (see to_ir.refValue).
  let baseIri = dominantNamespace(order);

  for (const iri of order) {
    const a = annotations.get(iri) ?? emptyAnnotations();
    switch (kind.get(iri)) {
      case 'class': {
        // Blank-node superclass / equivalent-class expressions: restrictions
        // (bare or inside an intersection) and the named conjuncts of an
        // intersection, which are superclasses too (C ≡ D ⊓ … entails C ⊑ D;
        // a self-reference by full IRI adds nothing). Named conjuncts extend
        // `subClassOf` in document order, after the explicit ones,
        // de-duplicated.
        const expanded = a.restrictionNodes.map(ref => expandClassExpression(ref));
        const subClassOf = a.subClassOf.filter(s => s !== iri).map(classRef);
        for (const raw of expanded.flatMap(e => e.named)) {
          if (raw === iri) continue;
          const ref = classRef(raw);
          if (!subClassOf.includes(ref)) subClassOf.push(ref);
        }
        // The full owl:equivalentClass expressions: a bare enumeration of
        // individuals is a vocabulary (its members join `oneOf`); any other is
        // a definition, for defined-entity compilation (see
        // OwlClass.definitions).
        const equivalents =
            a.restrictionNodes.filter(ref => ref.via === 'equivalentClass')
                .map(ref => parseClassExpr({
                  termType: 'BlankNode',
                  value: ref.node,
                } as Term));
        const definitions = equivalents.filter(d => d.kind !== 'oneOf');
        const enumerated =
            equivalents.flatMap(d => d.kind === 'oneOf' ? d.members : []);
        classes.push({
          iri,
          localName: localName(iri),
          label: a.label,
          comment: descriptionOf(a),
          synonyms: a.synonyms,
          examples: a.examples,
          keys: a.keyListHeads.flatMap(resolveList),
          subClassOf,
          equivalentClass: a.equivalentClass,
          disjointWith: a.disjointWith,
          // Full member IRIs of the enumeration set, in list order. flatMap
          // unions the members across every oneOf head (direct or under
          // owl:equivalentClass) -- an enumeration is a set, so the mapper
          // dedupes (contrast propertyChain).
          oneOf: [...a.oneOfListHeads.flatMap(resolveList), ...enumerated],
          restrictions: expanded.flatMap(e => e.restrictions),
          ...commonAnnotations(a),
          ...(a.vocabulary !== undefined ? {vocabulary: a.vocabulary} : {}),
          ...(a.abstract !== undefined ? {abstract: a.abstract} : {}),
        });
        if (definitions.length) classes[classes.length - 1].definitions = definitions;
        break;
      }
      case 'datatypeProperty': {
        const {domains, unsupported} = domainsOf(a);
        const rangeTerm = a.ranges.find(t => t.termType === 'NamedNode');
        datatypeProperties.push({
          iri,
          localName: localName(iri),
          domains,
          rangeIri: rangeTerm?.value,
          label: a.label,
          comment: descriptionOf(a),
          synonyms: a.synonyms,
          examples: a.examples,
          inverseFunctional: inverseFunctional.has(iri),
          functional: functional.has(iri),
          subPropertyOf: a.subPropertyOf,
          equivalentProperty: a.equivalentProperty,
          propertyDisjointWith: a.propertyDisjointWith,
          ...commonAnnotations(a),
          ...(a.unit !== undefined ? {unit: a.unit} : {}),
          ...(a.domainNodes.length ? {unionDomain: true} : {}),
          ...(unsupported.length ? {unsupportedDomains: unsupported} : {}),
        });
        break;
      }
      case 'objectProperty': {
        const {domains, unsupported} = domainsOf(a);
        const {ranges, unsupported: unsupportedRanges} = rangesOf(a);
        objectProperties.push({
          iri,
          localName: localName(iri),
          // Carry every domain and range so the mapper can warn about (and
          // drop) the extras rather than silently keeping only the first.
          domains,
          ranges,
          label: a.label,
          comment: descriptionOf(a),
          synonyms: a.synonyms,
          examples: a.examples,
          subPropertyOf: a.subPropertyOf,
          inverseOf: a.inverseOf,
          equivalentProperty: a.equivalentProperty,
          propertyDisjointWith: a.propertyDisjointWith,
          // One resolved chain per owl:propertyChainAxiom (map, NOT flatMap):
          // would be indistinguishable from a single longer chain. Steps in
          // chain order (see chainStep); within a chain order and repetition
          // are preserved, so no dedupe. An empty chain (a broken/gapped list)
          // is dropped rather than carried as [].
          propertyChain:
              a.chainListHeads.map(h => resolveListTerms(h).map(chainStep))
                  .filter(c => c.length),
          symmetric: symmetric.has(iri),
          transitive: transitive.has(iri),
          functional: functional.has(iri),
          reflexive: reflexive.has(iri),
          irreflexive: irreflexive.has(iri),
          asymmetric: asymmetric.has(iri),
          ...commonAnnotations(a),
          ...(a.encodedBy !== undefined ? {encodedBy: a.encodedBy} : {}),
          ...(unsupported.length ? {unsupportedDomains: unsupported} : {}),
          ...(unsupportedRanges.length ? {unsupportedRanges} : {}),
        });
        break;
      }
      default:
        break;
    }
  }

  // The ontology header, if present, becomes model-level metadata. The base IRI
  // is best derived from an actual term's namespace (exact, delimiter and all);
  // the ontology IRI is only a heuristic fallback (its own IRI often omits the
  // trailing `#`/`/`), so use it only when no term supplied a namespace.
  let ontology: OwlOntology|undefined;
  if (ontologyIri !== undefined) {
    const a = annotations.get(ontologyIri) ?? emptyAnnotations();
    const labels =
        a.label !== undefined ? [a.label, ...a.synonyms] : a.synonyms;
    ontology = {
      comment: descriptionOf(a),
      synonyms: labels,
      examples: a.examples,
      version: a.versionInfo,
    };
    baseIri = baseIri ?? ontologyBaseIri(ontologyIri);
  }

  // Resolve each set-level-axiom node's `owl:members` list to its member IRIs.
  // A node with no members list, or one whose list is broken/empty, contributes
  // nothing (an axiom over no members is meaningless). Member names are kept as
  // full IRIs; the mapper shortens an in-namespace one.
  const resolveMembers = (nodes: string[]): string[][] =>
      nodes.map(n => membersHead.get(n))
          .filter((h): h is string => h !== undefined)
          .map(resolveList)
          .filter(members => members.length > 0);

  // The owl:AllDisjointClasses axioms again, each with the rdfs:comment and
  // kcmd policy on its axiom node (for constraint derivation). Same filter as
  // resolveMembers, so it stays parallel to allDisjointClasses.
  const disjointClassesAxioms: OwlDisjointClassesAxiom[] = [];
  for (const n of allDisjointClassesNodes) {
    const head = membersHead.get(n);
    if (head === undefined) continue;
    const members = resolveList(head);
    if (!members.length) continue;
    const facts = nodeFacts.get(n) ?? new Map<string, Term>();
    const axiom: OwlDisjointClassesAxiom = {members};
    const comment = literalOf(facts.get(RDFS_COMMENT));
    if (comment !== undefined) axiom.comment = comment;
    const policy = nodePolicy(facts);
    if (policy) axiom.policy = policy;
    disjointClassesAxioms.push(axiom);
  }

  return {
    baseIri,
    ontology,
    classes,
    datatypeProperties,
    objectProperties,
    allDisjointClasses: resolveMembers(allDisjointClassesNodes),
    allDisjointClassesAxioms: disjointClassesAxioms,
    allDisjointProperties: resolveMembers(allDisjointPropertiesNodes),
    allDifferent: resolveMembers(allDifferentNodes),
    ...(Object.keys(individualCodes).length ? {individualCodes} : {}),
    ...(individuals.length ? {individuals} : {}),
    ...(metrics.length ? {metrics} : {}),
  };
}

// The base namespace an ontology IRI stands for. An owl:Ontology is commonly
// named by the namespace root without the trailing `#`/`/` (e.g.
// `http://example.com/sales`), so append `#` when the IRI has no delimiter of
// its own; otherwise keep it as given.
function ontologyBaseIri(iri: string): string|undefined {
  if (!iri) return undefined;
  const last = iri[iri.length - 1];
  if (last === '#' || last === '/') return iri;
  return `${iri}#`;
}

// Names an anonymous class expression by its construct, from the facts of its
// blank node, for a warning about a place only named classes (or a union of
// them) can go.
function describeClassExpr(facts: ReadonlyMap<string, unknown>|undefined):
    string {
  if (facts?.has(OWL_UNION_OF)) return 'an owl:unionOf';
  if (facts?.has(OWL_INTERSECTION_OF)) return 'an owl:intersectionOf';
  if (facts?.has(OWL_COMPLEMENT_OF)) return 'an owl:complementOf';
  if (facts?.has(OWL_ONE_OF)) return 'an owl:oneOf';
  if (facts?.has(OWL_ON_PROPERTY)) return 'an owl:Restriction';
  return 'an anonymous class expression';
}
