// Behavior specification for the OWL -> OSI converter
// (convertOwlToOsi in src/libts/semantic/converters/owl/convert.ts).
//
// The converter is one-way: a Turtle OWL ontology becomes an OSI YAML document
// that then rides the normal kcmd push/pull. The guarantees pinned here mirror
// the user-guide section "Importing an OWL ontology":
//   1. the sales example produces exactly the documented OSI (golden), and
//   2. that OSI loads as a purely LOGICAL model (no sources, no field
//      expressions, no relationship join columns): it loads under
//      bindingOptional and `kcmd push` publishes it as-is, while
//      the strict loader (a graph push) rejects it until a binding profile adds
//      sources/columns and a deployment target, and
//   3. each mapped construct behaves as documented.
// The scope is exactly the user guide; richer OWL is out of scope by design.

import {describe, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'yaml';

import {ApiContext} from '../../../src/libts/gcp/context';
import {convertOwlToOsi} from '../../../src/libts/semantic/converters/owl/convert';
import {isTimeDimension} from '../../../src/libts/semantic/ir';
import {loadModels, loadSemanticModels} from '../../../src/libts/semantic/loader';
import {localChecks} from '../../../src/libts/semantic/validate';
import {owl, profiles} from '../../../src/tool/commands';

const FIXTURES = path.join(__dirname, 'fixtures', 'owl');

function readFixture(name: string): string {
  return fs.readFileSync(path.join(FIXTURES, name), 'utf8');
}

// Loads an OSI document as the logical model an OWL import produces: no sources
// or field expressions, so bindingOptional is required (the strict loader would
// reject it -- pinned by 'the OWL import is a purely logical model' below).
function load(yaml: string) {
  return loadModels(yaml, {bindingOptional: true});
}

// Converts an inline ontology and loads the result, the common path for the
// focused rule tests below.
function loadOwl(ttl: string) {
  return load(convertOwlToOsi(ttl, 'x').yaml).models[0];
}

// Expects the model document `text` to load and pass push's local checks with
// only the expected non-executable warning for a logical-only OWL model.
async function expectPushAccepts(text: string) {
  const docs = [{name: 'model', text}];
  const loaded = loadSemanticModels(docs, {bindingOptional: true});
  expect(loaded.error).toBeUndefined();
  expect(loaded.warnings).toEqual([]);
  const warnings: string[] = [];
  const scope = {
    docs, loaded, models: loaded.models, profileDocs: () => [],
    declaredBy: () => [], load: {},
  };
  expect(await localChecks(scope, w => warnings.push(w))).toEqual({plans: []});
  expect(warnings.filter(w => !w.includes('is non-executable:'))).toEqual([]);
}

const PREFIXES = `
  @prefix owl:  <http://www.w3.org/2002/07/owl#> .
  @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
  @prefix skos: <http://www.w3.org/2004/02/skos/core#> .
  @prefix xsd:  <http://www.w3.org/2001/XMLSchema#> .
  @prefix dct:  <http://purl.org/dc/terms/> .
  @prefix foaf: <http://xmlns.com/foaf/0.1/> .
  @prefix ex:   <http://example.com/x#> .
`;

describe('sales ontology matches the user-guide CUJ', () => {
  const ttl = readFixture('sales.owl.ttl');

  test('reports the documented conversion counts', () => {
    const {stats, warnings} = convertOwlToOsi(ttl, 'sales');
    expect(stats).toEqual(
        {classes: 2, datatypeProperties: 9, objectProperties: 1});
    // Every construct in the walkthrough maps to native OSI, so nothing is
    // dropped.
    expect(warnings).toEqual([]);
  });

  test('the generated OSI loads and carries the guide highlights', () => {
    const {yaml} = convertOwlToOsi(ttl, 'sales');
    // load() throws on a schema violation; a clean return proves the logical
    // model is schema-valid and loadable (under bindingOptional). It is not yet
    // graph-pushable -- a binding profile must add sources/columns first.
    const model = load(yaml).models[0];
    expect(model.name).toBe('sales');
    expect(model.entities.map(e => e.name)).toEqual(['Customer', 'Order']);

    // Ontology header -> model description (+ version) and ai_context.
    expect(model.description)
        .toBe(
            'A minimal sales domain: customers and the orders they place. ' +
            '(ontology version 1.0)');
    expect(model.aiContext?.synonyms).toEqual(['Sales domain']);
    expect(model.aiContext?.examples).toEqual([
      'How many orders did each customer place last month?'
    ]);

    const customer = model.entities[0];
    // owl:hasKey -> primary_key; inverse-functional email -> unique_keys.
    expect(customer.keys).toEqual(['customerId']);
    expect(customer.uniqueKeys).toEqual([['email']]);

    // The edge is logical: direction only, no join columns (added to the model
    // before a graph deploy).
    const placedBy = model.relationships.find(r => r.name === 'placedBy')!;
    expect(placedBy.source.entity).toBe('Order');
    expect(placedBy.destination.entity).toBe('Customer');
    expect(placedBy.destination.columns).toEqual([]);
    expect(placedBy.source.columns).toEqual([]);
  });
});

describe('the OWL import is a purely logical model', () => {
  const ttl = readFixture('sales.owl.ttl');

  // The emitted document carries no physical binding at all: no dataset
  // `source`, no field `expression`, and no relationship `from_columns` /
  // `to_columns`. Asserted structurally on the parsed document (not a substring
  // scan, which would false-positive on those words inside a description) so the
  // guarantee holds regardless of formatting. Sources and expressions come from
  // a binding profile later; join columns are added to the model; an ontology
  // has none of the three.
  test('the emitted document has no source, expression, or join columns', () => {
    const {yaml: text} = convertOwlToOsi(ttl, 'sales');
    const doc = yaml.parse(text);
    expect(doc.version).toBe('0.3.0.dev0/google');
    expect(doc.semantic_model).toBeUndefined();
    expect(doc.entities?.length).toBeGreaterThan(0);
    expect(doc.relationships?.length).toBeGreaterThan(0);
    for (const ds of doc.entities) {
      expect(ds).not.toHaveProperty('source');
      for (const f of ds.fields ?? []) {
        expect(f).not.toHaveProperty('expression');
      }
    }
    for (const rel of doc.relationships) {
      expect(rel).not.toHaveProperty('from_columns');
      expect(rel).not.toHaveProperty('to_columns');
    }
  });

  // The counterpart to the "loads under bindingOptional" test: the STRICT
  // loader (what a BigQuery/Spanner graph push uses) rejects the same document,
  // because a graph cannot be generated without sources/expressions. This is
  // what makes it a logical model rather than a half-bound one.
  test('the strict loader rejects it (no bindings)', () => {
    const {yaml} = convertOwlToOsi(ttl, 'sales');
    expect(() => loadModels(yaml)).toThrow();
  });
});

describe('sales-advanced is the user-guide unified advanced example', () => {
  // The one ontology the guide's advanced sections slice from: the same sales
  // cast as sales.owl.ttl, extended with a class hierarchy and every carriage
  // reference form. Golden-tested so the documented YAML cannot drift from what
  // the converter emits. (The exhaustive per-construct edge cases live in the
  // hierarchy/carriage fixtures below, which the guide does not show.)
  const ttl = readFixture('sales-advanced.owl.ttl');

  test('warns only about the self-referential referredBy', () => {
    const {stats, warnings} = convertOwlToOsi(ttl, 'sales');
    expect(stats).toEqual(
        {classes: 3, datatypeProperties: 9, objectProperties: 1});
    expect(warnings).toEqual(
        [expect.stringContaining("'referredBy' is not imported")]);
  });

  test(
      'carries the guide highlights: extends and native keys (carriage dropped)',
      () => {
        const model = load(convertOwlToOsi(ttl, 'sales').yaml).models[0];
        const byName = Object.fromEntries(model.entities.map(e => [e.name, e]));

        // Class hierarchy: Customer extends Person, own fields only (Person's
        // fullName is recorded, not flattened down).
        expect(byName['Customer'].extends).toEqual(['Person']);
        expect(byName['Customer'].fields.some(f => f.name === 'fullName'))
            .toBe(false);

        // email maps natively (inverse-functional -> unique key).
        expect(byName['Customer'].uniqueKeys).toEqual([['email']]);

        // The non-native OWL facts on these terms (equivalentClass,
        // FunctionalProperty, subPropertyOf/equivalentProperty, inverseOf, and
        // the owl:baseIri provenance) are import-only drops: each term maps
        // natively but carries no custom extension.
        expect(byName['Person'].customExtensions).toBeUndefined();
        const email = byName['Customer'].fields.find(f => f.name === 'email')!;
        expect(email.customExtensions).toBeUndefined();
        const customerName =
            byName['Customer'].fields.find(f => f.name === 'customerName')!;
        expect(customerName.customExtensions).toBeUndefined();
        const placedBy = model.relationships.find(r => r.name === 'placedBy')!;
        expect(placedBy.customExtensions).toBeUndefined();
        expect(model.customExtensions).toBeUndefined();
      });
});

describe('org ontology exercises datatypes, keys, and binding', () => {
  const ttl = readFixture('org.owl.ttl');

  test('warns only about the self-referential reportsTo', () => {
    expect(convertOwlToOsi(ttl, 'org').warnings)
        .toEqual([expect.stringContaining("'reportsTo' is not imported")]);
  });

  test('the generated OSI loads and covers the mapping', () => {
    const model = load(convertOwlToOsi(ttl, 'org').yaml).models[0];
    expect(model.entities.map(e => e.name)).toEqual([
      'Employee', 'Department', 'Project'
    ]);
    const [employee, department, project] = model.entities;

    // skos alt/pref labels -> synonyms; non-redundant class label -> synonym.
    expect(employee.aiContext?.synonyms).toEqual(['Staff member', 'Worker']);
    expect(department.aiContext?.synonyms).toEqual(['Org unit']);

    // The full mapped xsd datatype range.
    const empTypes =
        Object.fromEntries(employee.fields.map(f => [f.name, f.type]));
    expect(empTypes).toEqual({
      employeeId: 'String',
      fullName: 'String',
      hireDate: 'Date',
      salary: 'Decimal',
      fteRatio: 'Float',
      level: 'Integer',
      isManager: 'Boolean',
      lastLogin: 'DateTime',
      startDate: 'Date',
    });
    // A range outside the mapped set is emitted as Opaque, which the loader
    // reads as no type (the same as leaving `datatype` out).
    expect(project.fields.find(f => f.name === 'notes')!.type).toBeUndefined();

    // Keys: single, and inverse-functional employeeId that IS the key is NOT
    // also emitted as a unique_keys constraint.
    expect(employee.keys).toEqual(['employeeId']);
    expect(employee.uniqueKeys).toBeUndefined();
    expect(department.keys).toEqual(['deptCode']);
    // Composite key.
    expect(project.keys).toEqual(['portfolio', 'projectNo']);

    // Multi-domain property: startDate is a field on both entities it declares.
    expect(employee.fields.some(f => f.name === 'startDate')).toBe(true);
    expect(project.fields.some(f => f.name === 'startDate')).toBe(true);

    // Temporal fields are marked as time dimensions.
    expect(isTimeDimension(employee.fields.find(f => f.name === 'hireDate')!))
        .toBe(true);
    expect(isTimeDimension(employee.fields.find(f => f.name === 'lastLogin')!))
        .toBe(true);
    expect(isTimeDimension(employee.fields.find(f => f.name === 'salary')!))
        .toBe(false);

    // Edges are logical: direction only, no join columns. A binding profile
    // fills the columns later.
    const byName =
        Object.fromEntries(model.relationships.map(r => [r.name, r]));
    expect(byName['worksIn'].destination.columns).toEqual([]);
    expect(byName['worksOn'].source.columns).toEqual([]);
    expect(byName['worksOn'].destination.columns).toEqual([]);
  });
});

describe('class hierarchies map rdfs:subClassOf to entity extends', () => {
  const ttl = readFixture('hierarchy.owl.ttl');

  test(
      'the generated OSI reloads through the loader with extends intact',
      () => {
        // The point of the golden: `extends` survives import -> serialize ->
        // load. If the loader schema did not accept `extends`, loadModels would
        // throw or drop it; a clean reload with the parents present proves the
        // round trip.
        const {yaml} = convertOwlToOsi(ttl, 'hierarchy');
        const model = load(yaml).models[0];
        const byName = Object.fromEntries(model.entities.map(e => [e.name, e]));
        // Single-parent subclass.
        expect(byName['Customer'].extends).toEqual(['Person']);
        // Multi-parent subclass, parents in document order; the blank-node
        // owl:Restriction superclass is not a named class and is excluded.
        expect(byName['Manager'].extends).toEqual(['Person', 'Employee']);
        // A base class with no rdfs:subClassOf carries no `extends`.
        expect(byName['Person'].extends).toBeUndefined();
        expect(byName['Employee'].extends).toBeUndefined();
      });

  test('inheritance is recorded, not flattened (no fields copied down)', () => {
    // This cut only RECORDS the hierarchy; it does not resolve it. A subclass
    // keeps exactly its own fields -- Person's fullName does NOT appear on
    // Customer. Resolving inherited fields is a follow-on.
    const model = load(convertOwlToOsi(ttl, 'hierarchy').yaml).models[0];
    const customer = model.entities.find(e => e.name === 'Customer')!;
    expect(customer.fields.map(f => f.name)).toEqual(['loyaltyTier']);
    const manager = model.entities.find(e => e.name === 'Manager')!;
    expect(manager.fields).toHaveLength(0);
  });

  test(
      'property inheritance (rdfs:subPropertyOf) is dropped, not carried', () => {
        // Only entity-level inheritance (rdfs:subClassOf -> extends) is native.
        // A datatype property's rdfs:subPropertyOf has no native OSI home, so
        // the importer drops it -- the field still maps, with no custom
        // extension and no warning. Both object properties connect Employee,
        // which has a subclass, so they are not imported.
        const {warnings} = convertOwlToOsi(ttl, 'hierarchy');
        expect(warnings).toEqual([
          expect.stringContaining("'managedBy' is not imported"),
          expect.stringContaining("'worksWith' is not imported"),
        ]);
        const model = load(convertOwlToOsi(ttl, 'hierarchy').yaml).models[0];

        // The field survives but carries no superproperty fact.
        const employee = model.entities.find(e => e.name === 'Employee')!;
        const legalName = employee.fields.find(f => f.name === 'legalName')!;
        expect(legalName.customExtensions).toBeUndefined();
      });

  test('an extends parent that is not a class is dropped with a warning', () => {
    // subClassOf a superclass that is not an owl:Class in this ontology (a
    // typo, or an external superclass) cannot be resolved, and the loader
    // hard-fails on an unknown supertype -- so the importer drops the link,
    // warning about it, rather than emit a model that could not be pushed.
    const ttl = [
      '@prefix owl:  <http://www.w3.org/2002/07/owl#> .',
      '@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .',
      '@prefix ex:   <http://example.com/hr#> .',
      'ex:Customer a owl:Class ; rdfs:subClassOf ex:Persn .',
    ].join('\n');
    const {yaml, warnings} = convertOwlToOsi(ttl, 'dangling');
    expect(warnings.some(
               w => w.includes('Customer') && w.includes('Persn') &&
                   w.includes('subClassOf')))
        .toBe(true);
    // Dropped -- the unresolvable link is not emitted, so the model loads.
    const customer =
        load(yaml).models[0].entities.find(e => e.name === 'Customer')!;
    expect(customer.extends).toBeUndefined();
  });

  test('extends keeps the known parents and drops only the unknown one', () => {
    // A class extending both a real owl:Class and an unresolvable superclass
    // keeps the resolvable link and drops the other (warning about it), so the
    // model still loads with the inheritance it can honour.
    const ttl = [
      '@prefix owl:  <http://www.w3.org/2002/07/owl#> .',
      '@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .',
      '@prefix ex:   <http://example.com/hr#> .',
      'ex:Person a owl:Class .',
      'ex:Customer a owl:Class ; rdfs:subClassOf ex:Person, ex:Persn .',
    ].join('\n');
    const {yaml, warnings} = convertOwlToOsi(ttl, 'mixed');
    expect(warnings.some(w => w.includes('Persn'))).toBe(true);
    const customer =
        load(yaml).models[0].entities.find(e => e.name === 'Customer')!;
    expect(customer.extends).toEqual(['Person']);
  });

  test(
      'the universal superclass owl:Thing is ignored (no extends, no warning)',
      () => {
        // Every class is trivially a subclass of owl:Thing / rdfs:Resource, so
        // an explicit rdfs:subClassOf naming one is neither recorded as
        // `extends` nor warned about -- unlike a genuine unresolved superclass.
        const ttl = [
          '@prefix owl:  <http://www.w3.org/2002/07/owl#> .',
          '@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .',
          '@prefix ex:   <http://example.com/hr#> .',
          'ex:Person a owl:Class ; rdfs:subClassOf owl:Thing .',
        ].join('\n');
        const {yaml, warnings} = convertOwlToOsi(ttl, 'top');
        expect(warnings).toEqual([]);
        const person =
            load(yaml).models[0].entities.find(e => e.name === 'Person')!;
        expect(person.extends).toBeUndefined();
      });

  // Superclasses compare by full IRI, so no input here makes Person extend
  // itself, and Person keeps its relationship.
  test.each([
    ['foaf:Person', [expect.stringContaining('(http://xmlns.com/foaf/0.1/Person)')]],
    ['ex:Person', []],
    ['foaf:Person . foaf:Person a owl:Class', [
      `class 'Person' extends another class also named 'Person' ` +
          `(http://xmlns.com/foaf/0.1/Person); import leaves out that ` +
          `superclass, because a model cannot have two entities with the ` +
          `same name.`,
      expect.stringContaining('declared more than once'),
    ]],
    ['foaf:Agent . ex:Agent a owl:Class . foaf:Agent a owl:Class', [
      `class 'Person' extends another class named 'Agent' ` +
          `(http://xmlns.com/foaf/0.1/Agent); import leaves out that ` +
          `superclass, because a model cannot have two entities with the ` +
          `same name.`,
      expect.stringContaining('declared more than once'),
    ]],
  ])('Person rdfs:subClassOf %s imports to a model push accepts', async (parent, expected) => {
    const {yaml, warnings} = convertOwlToOsi(`${PREFIXES}
      ex:Person a owl:Class ; rdfs:subClassOf ${parent} .
      ex:Org a owl:Class .
      ex:worksFor a owl:ObjectProperty ; rdfs:domain ex:Person ; rdfs:range ex:Org .`, 'x');
    expect(warnings).toEqual(expected);
    expect(load(yaml).models[0].relationships.map(r => r.name)).toEqual([
      'worksFor'
    ]);
    await expectPushAccepts(yaml);
  });
});

describe('import leaves out non-leaf, self-referencing, and opposite-direction object properties', () => {
  test('a class with subclasses, a class to itself, the reverse of an edge', () => {
    const ttl = `${PREFIXES}
      ex:Person a owl:Class .
      ex:Customer a owl:Class ; rdfs:subClassOf ex:Person .
      ex:Vip a owl:Class ; rdfs:subClassOf ex:Customer .
      ex:Staff a owl:Class ; rdfs:subClassOf ex:Person .
      ex:Order a owl:Class .
      ex:referredBy a owl:ObjectProperty ; rdfs:domain ex:Customer ; rdfs:range ex:Person .
      ex:replaces a owl:ObjectProperty ; rdfs:domain ex:Order , ex:Staff ; rdfs:range ex:Order .
      ex:takenBy a owl:ObjectProperty ; rdfs:domain ex:Order ; rdfs:range ex:Staff .
      ex:takes a owl:ObjectProperty ; rdfs:domain ex:Staff ; rdfs:range ex:Order .`;
    const {warnings, stats, yaml} = convertOwlToOsi(ttl, 'x');
    expect(warnings).toEqual([
      `object property 'referredBy' is not imported: it connects ` +
          `'Customer' and 'Person', which have subclasses, and a relationship ` +
          `may connect only classes with no subclasses. The class under ` +
          `'Customer' with no subclasses is 'Vip'. The classes under 'Person' ` +
          `with no subclasses are 'Vip' and 'Staff'.`,
      `object property 'replaces' is not imported: it runs from 'Order' to ` +
          `itself, and a relationship must join two different classes.`,
      `object property 'takes' is not imported: it runs from 'Staff' to ` +
          `'Order', and object property 'takenBy' runs the other way. The ` +
          `relationships between two classes must run in one direction.`,
    ]);
    expect(stats.objectProperties).toBe(1);
    expect(load(yaml).models[0].relationships.map(r => r.name)).toEqual([
      'takenBy'
    ]);
  });

  test('a subclass cycle has no class with no subclasses', () => {
    const cycle = `${PREFIXES}
      ex:A a owl:Class ; rdfs:subClassOf ex:B . ex:B a owl:Class ; rdfs:subClassOf ex:A .
      ex:X a owl:Class . ex:r a owl:ObjectProperty ; rdfs:domain ex:A ; rdfs:range ex:X .`;
    expect(convertOwlToOsi(cycle, 'x').warnings).toEqual([
      expect.stringContaining("Every class under 'A' has subclasses.")
    ]);
  });

  const files = fs.readdirSync(FIXTURES).filter(f => f.endsWith('.owl.ttl'));
  test.each(files)('%s imports to a model push accepts', async file => {
    await expectPushAccepts(convertOwlToOsi(readFixture(file), 'model').yaml);
  });
});

describe('datatype mapping (rdfs:range xsd:* -> DataType)', () => {
  // The documented xsd -> OSI table. Widths collapse (every integer ->
  // Integer, float/double -> Float); anything outside the set falls back to
  // Opaque.
  test('maps the supported xsd ranges, else Opaque', () => {
    const ttl = `${PREFIXES}
      ex:T a owl:Class .
      ex:s   a owl:DatatypeProperty ; rdfs:domain ex:T ; rdfs:range xsd:string .
      ex:uri a owl:DatatypeProperty ; rdfs:domain ex:T ; rdfs:range xsd:anyURI .
      ex:i   a owl:DatatypeProperty ; rdfs:domain ex:T ; rdfs:range xsd:integer .
      ex:l   a owl:DatatypeProperty ; rdfs:domain ex:T ; rdfs:range xsd:long .
      ex:pi  a owl:DatatypeProperty ; rdfs:domain ex:T ; rdfs:range xsd:positiveInteger .
      ex:dec a owl:DatatypeProperty ; rdfs:domain ex:T ; rdfs:range xsd:decimal .
      ex:f   a owl:DatatypeProperty ; rdfs:domain ex:T ; rdfs:range xsd:float .
      ex:dbl a owl:DatatypeProperty ; rdfs:domain ex:T ; rdfs:range xsd:double .
      ex:b   a owl:DatatypeProperty ; rdfs:domain ex:T ; rdfs:range xsd:boolean .
      ex:dt  a owl:DatatypeProperty ; rdfs:domain ex:T ; rdfs:range xsd:date .
      ex:tm  a owl:DatatypeProperty ; rdfs:domain ex:T ; rdfs:range xsd:time .
      ex:dtm a owl:DatatypeProperty ; rdfs:domain ex:T ; rdfs:range xsd:dateTime .
      ex:tz  a owl:DatatypeProperty ; rdfs:domain ex:T ; rdfs:range xsd:dateTimeStamp .
      ex:un  a owl:DatatypeProperty ; rdfs:domain ex:T ; rdfs:range xsd:hexBinary .
      ex:nr  a owl:DatatypeProperty ; rdfs:domain ex:T .
    `;
    const types = Object.fromEntries(
        loadOwl(ttl).entities[0].fields.map(f => [f.name, f.type]));
    expect(types).toEqual({
      s: 'String',
      uri: 'String',
      i: 'Integer',
      l: 'Integer',
      pi: 'Integer',
      dec: 'Decimal',
      f: 'Float',
      dbl: 'Float',
      b: 'Boolean',
      dt: 'Date',
      tm: 'Time',
      dtm: 'DateTime',
      tz: 'DateTimeTz',
      // Emitted as Opaque, which loads as no type:
      un: undefined,  // range outside the set
      nr: undefined,  // no range at all
    });
  });

  // A temporal-typed field is a time dimension by OSI's own rule; a
  // non-temporal one is not a dimension.
  test('temporal fields are marked as time dimensions', () => {
    const ttl = `${PREFIXES}
      ex:T a owl:Class .
      ex:when a owl:DatatypeProperty ; rdfs:domain ex:T ; rdfs:range xsd:dateTime .
      ex:qty  a owl:DatatypeProperty ; rdfs:domain ex:T ; rdfs:range xsd:integer .
    `;
    const fields = loadOwl(ttl).entities[0].fields;
    expect(isTimeDimension(fields.find(f => f.name === 'when')!)).toBe(true);
    expect(isTimeDimension(fields.find(f => f.name === 'qty')!)).toBe(false);
  });
});

describe('keys and edge binding', () => {
  // owl:hasKey names the class's key properties -> primary_key (grain).
  test('owl:hasKey becomes the entity primary_key', () => {
    const ttl = `${PREFIXES}
      ex:Order a owl:Class ; owl:hasKey ( ex:orderId ) .
      ex:orderId a owl:DatatypeProperty ; rdfs:domain ex:Order ; rdfs:range xsd:string .
    `;
    expect(loadOwl(ttl).entities[0].keys).toEqual(['orderId']);
  });

  // A multi-property owl:hasKey is a composite primary_key, in list order.
  test('a composite owl:hasKey preserves order', () => {
    const ttl = `${PREFIXES}
      ex:Line a owl:Class ; owl:hasKey ( ex:orderId ex:lineNo ) .
      ex:orderId a owl:DatatypeProperty ; rdfs:domain ex:Line ; rdfs:range xsd:string .
      ex:lineNo  a owl:DatatypeProperty ; rdfs:domain ex:Line ; rdfs:range xsd:integer .
    `;
    expect(loadOwl(ttl).entities[0].keys).toEqual(['orderId', 'lineNo']);
  });

  // An inverse-functional datatype property uniquely identifies its subject
  // -> a unique_keys constraint (distinct from the primary key).
  test('owl:InverseFunctionalProperty becomes a unique_keys constraint', () => {
    const ttl = `${PREFIXES}
      ex:Person a owl:Class ; owl:hasKey ( ex:pid ) .
      ex:pid   a owl:DatatypeProperty ; rdfs:domain ex:Person ; rdfs:range xsd:string .
      ex:ssn   a owl:DatatypeProperty, owl:InverseFunctionalProperty ;
               rdfs:domain ex:Person ; rdfs:range xsd:string .
    `;
    const person = loadOwl(ttl).entities[0];
    expect(person.keys).toEqual(['pid']);
    expect(person.uniqueKeys).toEqual([['ssn']]);
  });

  // When the inverse-functional property IS the declared key, it is not also
  // emitted as a redundant unique_keys constraint.
  test('an inverse-functional key is not duplicated as a unique key', () => {
    const ttl = `${PREFIXES}
      ex:Person a owl:Class ; owl:hasKey ( ex:ssn ) .
      ex:ssn a owl:DatatypeProperty, owl:InverseFunctionalProperty ;
             rdfs:domain ex:Person ; rdfs:range xsd:string .
    `;
    const person = loadOwl(ttl).entities[0];
    expect(person.keys).toEqual(['ssn']);
    expect(person.uniqueKeys).toBeUndefined();
  });

  // An edge is a logical edge regardless of whether the destination declares a
  // key: neither end carries join columns (a binding profile fills them before
  // a graph deploy). The destination's own key is unaffected -- it is entity
  // grain, not a binding -- so a keyed destination still exposes its
  // primary_key.
  test('an edge carries no join columns, keyed destination or not', () => {
    const ttl = `${PREFIXES}
      ex:Order a owl:Class .
      ex:Customer a owl:Class ; owl:hasKey ( ex:cid ) .
      ex:cid a owl:DatatypeProperty ; rdfs:domain ex:Customer ; rdfs:range xsd:string .
      ex:placedBy a owl:ObjectProperty ; rdfs:domain ex:Order ; rdfs:range ex:Customer .
    `;
    const model = loadOwl(ttl);
    const edge = model.relationships[0];
    expect(edge.source.columns).toEqual([]);
    expect(edge.destination.columns).toEqual([]);
    // The keyed destination keeps its grain (owl:hasKey -> primary_key).
    const customer = model.entities.find(e => e.name === 'Customer')!;
    expect(customer.keys).toEqual(['cid']);
  });

  // A keyless destination is no different: the edge is still column-less.
  test('an edge into a keyless class is also column-less', () => {
    const ttl = `${PREFIXES}
      ex:Order a owl:Class .
      ex:Customer a owl:Class .
      ex:placedBy a owl:ObjectProperty ; rdfs:domain ex:Order ; rdfs:range ex:Customer .
    `;
    const edge = loadOwl(ttl).relationships[0];
    expect(edge.destination.columns).toEqual([]);
    expect(edge.source.columns).toEqual([]);
  });

  // A relationship maps ONE source to ONE destination. An object property with
  // more than one rdfs:domain (or rdfs:range) keeps the first of each and warns
  // about the rest, rather than silently dropping the extra endpoints.
  test('a multi-endpoint object property keeps the first and warns', () => {
    const ttl = `${PREFIXES}
      ex:Person a owl:Class . ex:Company a owl:Class . ex:Asset a owl:Class .
      ex:owns a owl:ObjectProperty ;
          rdfs:domain ex:Person ; rdfs:domain ex:Company ;
          rdfs:range ex:Asset .
    `;
    const {warnings} = convertOwlToOsi(ttl, 'x');
    const model = loadOwl(ttl);
    expect(model.relationships.length).toBe(1);
    expect(model.relationships[0].source.entity).toBe('Person');
    expect(model.relationships[0].destination.entity).toBe('Asset');
    expect(warnings.some(
               w => w.includes(`'owns'`) && w.includes(`domain 'Company'`) &&
                   w.includes('one source to one destination')))
        .toBe(true);
  });

  // An owl:hasKey column that has no datatype property on the class
  // (undeclared, or declared only on another class) would name a phantom
  // primary_key column that only errors later at graph generation. Because a
  // partial composite key would silently change the entity's grain, the ENTIRE
  // primary_key is dropped -- not just the phantom member -- with a warning.
  test(
      'a hasKey with a phantom column drops the whole key with a warning',
      () => {
        const ttl = `${PREFIXES}
      ex:Order a owl:Class ; owl:hasKey ( ex:orderId ex:ghost ) .
      ex:orderId a owl:DatatypeProperty ; rdfs:domain ex:Order ; rdfs:range xsd:string .
    `;
        const {warnings} = convertOwlToOsi(ttl, 'x');
        expect(loadOwl(ttl).entities[0].keys).toEqual([]);
        expect(warnings.some(
                   w => w.includes(`'http://example.com/x#ghost'`) &&
                       w.includes('dropping that entire key')))
            .toBe(true);
      });

  // A key property matches by full IRI, so foaf:id never selects the field
  // written for ex:id.
  const keyDropped = (iri: string) => `class 'Person' owl:hasKey names ` +
      `'${iri}' which is not a datatype property on the class; dropping that ` +
      `entire key (keeping only the remaining columns would change ` +
      `the entity's grain).`;
  test.each([
    ['foaf:id',
     'ex:id a owl:DatatypeProperty ; rdfs:domain ex:Person . foaf:id a owl:DatatypeProperty',
     [], [
       expect.stringContaining('no rdfs:domain'),
       keyDropped('http://xmlns.com/foaf/0.1/id'),
     ]],
    ['ex:id',
     'foaf:id a owl:DatatypeProperty ; rdfs:domain ex:Person . ex:id a owl:DatatypeProperty ; rdfs:domain ex:Person',
     [], [
       expect.stringContaining('duplicates an existing field name'),
       keyDropped('http://example.com/x#id'),
     ]],
    ['foaf:id',
     'ex:id a owl:DatatypeProperty, owl:InverseFunctionalProperty ; rdfs:domain ex:Person',
     ['id'], [
       keyDropped('http://xmlns.com/foaf/0.1/id'),
       expect.stringContaining('no usable owl:hasKey'),
     ]],
  ])('owl:hasKey ( %s ) beside %s', (key, triples, keys, expected) => {
    const {yaml, warnings} = convertOwlToOsi(`${PREFIXES}
      ex:Person a owl:Class ; owl:hasKey ( ${key} ) . ${triples} .`, 'x');
    expect(warnings).toEqual(expected);
    expect(load(yaml).models[0].entities[0].keys).toEqual(keys);
  });

  // A class whose only key material is a single inverse-functional property (no
  // owl:hasKey) has a natural identifier; it is promoted to primary_key so the
  // entity is valid for graph generation rather than keyless, and is then not
  // also repeated as a unique_keys constraint.
  test('a sole inverse-functional property is promoted to primary_key', () => {
    const ttl = `${PREFIXES}
      ex:Person a owl:Class .
      ex:email a owl:DatatypeProperty, owl:InverseFunctionalProperty ;
               rdfs:domain ex:Person ; rdfs:range xsd:string .
    `;
    const {warnings} = convertOwlToOsi(ttl, 'x');
    const person = loadOwl(ttl).entities[0];
    expect(person.keys).toEqual(['email']);
    expect(person.uniqueKeys).toBeUndefined();
    expect(warnings.some(
               w => w.includes('no usable owl:hasKey') && w.includes('email')))
        .toBe(true);
  });

  // Ambiguous key material (more than one inverse-functional property) is left
  // alone: no primary_key is guessed, and each stays a unique_keys constraint.
  test('multiple inverse-functional properties are not promoted', () => {
    const ttl = `${PREFIXES}
      ex:Person a owl:Class .
      ex:email a owl:DatatypeProperty, owl:InverseFunctionalProperty ; rdfs:domain ex:Person ; rdfs:range xsd:string .
      ex:ssn   a owl:DatatypeProperty, owl:InverseFunctionalProperty ; rdfs:domain ex:Person ; rdfs:range xsd:string .
    `;
    const person = loadOwl(ttl).entities[0];
    expect(person.keys).toEqual([]);
    expect(person.uniqueKeys).toEqual([['email'], ['ssn']]);
  });

  // A class whose declared owl:hasKey is entirely phantom still has usable key
  // material if it carries a lone inverse-functional property: the phantom key
  // is dropped and the IFP promoted. The promotion warning must not claim the
  // class "declares no owl:hasKey" (it did -- the key was dropped), so it reads
  // "no usable owl:hasKey".
  test('a dropped phantom key still allows IFP promotion', () => {
    const ttl = `${PREFIXES}
      ex:Person a owl:Class ; owl:hasKey ( ex:ghost ) .
      ex:email a owl:DatatypeProperty, owl:InverseFunctionalProperty ;
               rdfs:domain ex:Person ; rdfs:range xsd:string .
    `;
    const {warnings} = convertOwlToOsi(ttl, 'x');
    const person = loadOwl(ttl).entities[0];
    expect(person.keys).toEqual(['email']);
    expect(person.uniqueKeys).toBeUndefined();
    expect(warnings.some(w => w.includes(`'http://example.com/x#ghost'`)))
        .toBe(true);
    expect(warnings.some(w => w.includes('no usable owl:hasKey'))).toBe(true);
  });

  // Multiple owl:hasKey axioms are independent keys (OWL 2 section 9.5): the
  // first valid axiom becomes primary_key and each additional distinct axiom
  // becomes a unique_keys entry, deduplicated by canonical field set against
  // primary_key, earlier unique_keys, and inverse-functional properties.
  test.each([
    [
      'two independent single-column keys stay separate',
      'owl:hasKey ( ex:id ) ; owl:hasKey ( ex:email )',
      '',
      ['id'],
      [['email']],
    ],
    [
      'single primary key plus composite unique key',
      'owl:hasKey ( ex:id ) ; owl:hasKey ( ex:orgId ex:empNo )',
      '',
      ['id'],
      [['orgId', 'empNo']],
    ],
    [
      'reordered duplicate of primary_key is deduplicated',
      'owl:hasKey ( ex:orgId ex:empNo ) ; owl:hasKey ( ex:empNo ex:orgId )',
      '',
      ['orgId', 'empNo'],
      undefined,
    ],
    [
      'reordered duplicate of unique_keys entry is deduplicated',
      'owl:hasKey ( ex:id ) ; owl:hasKey ( ex:orgId ex:empNo ) ; owl:hasKey ( ex:empNo ex:orgId )',
      '',
      ['id'],
      [['orgId', 'empNo']],
    ],
    [
      'repeated IRI inside one hasKey is deduplicated',
      'owl:hasKey ( ex:id ex:id )',
      '',
      ['id'],
      undefined,
    ],
    [
      'empty hasKey list before a valid key is ignored',
      'owl:hasKey () ; owl:hasKey ( ex:id )',
      '',
      ['id'],
      undefined,
    ],
    [
      'empty hasKey list after a valid key is ignored',
      'owl:hasKey ( ex:id ) ; owl:hasKey ()',
      '',
      ['id'],
      undefined,
    ],
    [
      'IFP covered by second owl:hasKey is not duplicated',
      'owl:hasKey ( ex:id ) ; owl:hasKey ( ex:email )',
      'ex:email a owl:InverseFunctionalProperty .',
      ['id'],
      [['email']],
    ],
    [
      'single-column IFP that is part of a composite primary_key stays in unique_keys',
      'owl:hasKey ( ex:orgId ex:empNo )',
      'ex:empNo a owl:InverseFunctionalProperty .',
      ['orgId', 'empNo'],
      [['empNo']],
    ],
    [
      'IFP distinct from multiple owl:hasKey axioms is appended',
      'owl:hasKey ( ex:id ) ; owl:hasKey ( ex:orgId ex:empNo )',
      'ex:email a owl:InverseFunctionalProperty .',
      ['id'],
      [['orgId', 'empNo'], ['email']],
    ],
  ])('multiple owl:hasKey: %s', async (_, keyAxioms, extraTriples, expectedKeys, expectedUnique) => {
    const ttl = `${PREFIXES}
      ex:Person a owl:Class ; ${keyAxioms} .
      ex:id    a owl:DatatypeProperty ; rdfs:domain ex:Person ; rdfs:range xsd:string .
      ex:email a owl:DatatypeProperty ; rdfs:domain ex:Person ; rdfs:range xsd:string .
      ex:orgId a owl:DatatypeProperty ; rdfs:domain ex:Person ; rdfs:range xsd:string .
      ex:empNo a owl:DatatypeProperty ; rdfs:domain ex:Person ; rdfs:range xsd:integer .
      ${extraTriples}
    `;
    const {yaml: text, warnings} = convertOwlToOsi(ttl, 'x');
    expect(warnings).toEqual([]);
    const person = load(text).models[0].entities[0];
    expect(person.keys).toEqual(expectedKeys);
    expect(person.uniqueKeys).toEqual(expectedUnique);
    await expectPushAccepts(text);
  });

  // A broken owl:hasKey axiom drops only that key and does not break another
  // valid owl:hasKey axiom or IFP promotion on the same class.
  test.each([
    [
      'valid first key survives a broken second key',
      'owl:hasKey ( ex:id ) ; owl:hasKey ( ex:email ex:ghost )',
      '',
      ['id'],
      undefined,
      [keyDropped('http://example.com/x#ghost')],
    ],
    [
      'valid second key becomes primary_key when first key is broken',
      'owl:hasKey ( ex:email ex:ghost ) ; owl:hasKey ( ex:id )',
      '',
      ['id'],
      undefined,
      [keyDropped('http://example.com/x#ghost')],
    ],
    [
      'key naming an object property is dropped without breaking a valid key',
      'owl:hasKey ( ex:id ) ; owl:hasKey ( ex:worksFor )',
      'ex:Org a owl:Class . ex:worksFor a owl:ObjectProperty ; rdfs:domain ex:Person ; rdfs:range ex:Org .',
      ['id'],
      undefined,
      [keyDropped('http://example.com/x#worksFor')],
    ],
    [
      'two broken keys still allow lone IFP promotion',
      'owl:hasKey ( ex:ghost1 ) ; owl:hasKey ( ex:ghost2 )',
      'ex:email a owl:InverseFunctionalProperty .',
      ['email'],
      undefined,
      [
        keyDropped('http://example.com/x#ghost1'),
        keyDropped('http://example.com/x#ghost2'),
        expect.stringContaining('no usable owl:hasKey'),
      ],
    ],
  ])('independent broken owl:hasKey: %s', async (_, keyAxioms, extraTriples, expectedKeys, expectedUnique, expectedWarnings) => {
    const ttl = `${PREFIXES}
      ex:Person a owl:Class ; ${keyAxioms} .
      ex:id    a owl:DatatypeProperty ; rdfs:domain ex:Person ; rdfs:range xsd:string .
      ex:email a owl:DatatypeProperty ; rdfs:domain ex:Person ; rdfs:range xsd:string .
      ${extraTriples}
    `;
    const {yaml: text, warnings} = convertOwlToOsi(ttl, 'x');
    expect(warnings).toEqual(expectedWarnings);
    const person = load(text).models[0].entities[0];
    expect(person.keys).toEqual(expectedKeys);
    expect(person.uniqueKeys).toEqual(expectedUnique);
    await expectPushAccepts(text);
  });
});

describe('converted counts and provenance', () => {
  // The CLI summary counts what was actually converted, not source triples: a
  // skipped element (duplicate class, domain-less or endpoint-less property) is
  // not reported, and a multi-domain property counts once.
  test('stats count conversions, excluding skipped elements', () => {
    const ttl = `${PREFIXES}
      @prefix ex2: <http://example.com/other#> .
      ex:Order  a owl:Class .
      ex2:Order a owl:Class .                                    # dup name -> skipped
      ex:amount a owl:DatatypeProperty ; rdfs:domain ex:Order ; rdfs:range xsd:decimal .
      ex:orphan a owl:DatatypeProperty ; rdfs:range xsd:string . # no domain -> skipped
      ex:ghost  a owl:ObjectProperty ; rdfs:domain ex:Order .    # no range -> skipped
    `;
    const {stats} = convertOwlToOsi(ttl, 'x');
    expect(stats.classes).toBe(1);
    expect(stats.datatypeProperties).toBe(1);
    expect(stats.objectProperties).toBe(0);
  });

  // A multi-domain datatype property is one conversion, not one per domain.
  test('a multi-domain property counts once', () => {
    const ttl = `${PREFIXES}
      ex:A a owl:Class . ex:B a owl:Class .
      ex:shared a owl:DatatypeProperty ; rdfs:domain ex:A ; rdfs:domain ex:B ; rdfs:range xsd:string .
    `;
    expect(convertOwlToOsi(ttl, 'x').stats.datatypeProperties).toBe(1);
  });

  // The base-IRI provenance is taken from an actual term's namespace (exact,
  // delimiter and all), not from the ontology IRI's guessed `#` suffix -- so a
  // slash-namespaced ontology is recorded correctly.
  test(
      'base IRI provenance follows the term namespace, not a guessed suffix',
      () => {
        const ttl = `
      @prefix owl:  <http://www.w3.org/2002/07/owl#> .
      @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
      @prefix xsd:  <http://www.w3.org/2001/XMLSchema#> .
      @prefix ex:   <http://example.com/sales/> .
      <http://example.com/sales> a owl:Ontology .
      ex:Order  a owl:Class .
      ex:amount a owl:DatatypeProperty ; rdfs:domain ex:Order ; rdfs:range xsd:decimal .
    `;
        const description = loadOwl(ttl).description ?? '';
        expect(description).toContain('http://example.com/sales/');
        expect(description).not.toContain('sales#');
      });
});

describe('ai_context enrichment', () => {
  // skos:example on a term -> ai_context.examples.
  test('skos:example becomes ai_context.examples', () => {
    const ttl = `${PREFIXES}
      ex:Order a owl:Class ; skos:example "A weekly grocery order." .
      ex:amount a owl:DatatypeProperty ; rdfs:domain ex:Order ; rdfs:range xsd:decimal ;
          skos:example "19.99" .
    `;
    const model = loadOwl(ttl);
    expect(model.entities[0].aiContext?.examples).toEqual([
      'A weekly grocery order.'
    ]);
    expect(model.entities[0].fields[0].aiContext?.examples).toEqual(['19.99']);
  });

  // The owl:Ontology header -> model description (+ version) and ai_context.
  test('the ontology header becomes model-level metadata', () => {
    const ttl = `${PREFIXES}
      <http://example.com/x> a owl:Ontology ;
          rdfs:label "Widgets" ;
          rdfs:comment "The widget catalog." ;
          skos:example "Which widgets are discontinued?" ;
          owl:versionInfo "2.3" .
      ex:Widget a owl:Class .
    `;
    const model = loadOwl(ttl);
    expect(model.description)
        .toBe('The widget catalog. (ontology version 2.3)');
    expect(model.aiContext?.synonyms).toEqual(['Widgets']);
    expect(model.aiContext?.examples).toEqual([
      'Which widgets are discontinued?'
    ]);
  });

  // Descriptions come from rdfs:comment, or skos:definition / dcterms: / dc:
  // when there is no rdfs:comment (a fixed precedence).
  test('skos:definition and dcterms:description fill the description', () => {
    const ttl = `${PREFIXES}
      ex:A a owl:Class ; skos:definition "Defined via SKOS." .
      ex:B a owl:Class ; dct:description "Described via Dublin Core." .
    `;
    const model = loadOwl(ttl);
    expect(model.entities.find(e => e.name === 'A')!.description)
        .toBe('Defined via SKOS.');
    expect(model.entities.find(e => e.name === 'B')!.description)
        .toBe('Described via Dublin Core.');
  });

  // rdfs:comment wins when more than one description predicate is present.
  test('rdfs:comment takes precedence over skos:definition', () => {
    const ttl = `${PREFIXES}
      ex:A a owl:Class ; rdfs:comment "The comment." ; skos:definition "The definition." .
    `;
    expect(loadOwl(ttl).entities[0].description).toBe('The comment.');
  });
});

describe('multi-domain properties', () => {
  // A datatype property with more than one rdfs:domain becomes a field on
  // each domain entity.
  test('a property with two domains lands on both entities', () => {
    const ttl = `${PREFIXES}
      ex:Person a owl:Class .
      ex:Company a owl:Class .
      ex:name a owl:DatatypeProperty ;
          rdfs:domain ex:Person ; rdfs:domain ex:Company ; rdfs:range xsd:string .
    `;
    const model = loadOwl(ttl);
    expect(model.entities.find(e => e.name === 'Person')!.fields.some(
               f => f.name === 'name'))
        .toBe(true);
    expect(model.entities.find(e => e.name === 'Company')!.fields.some(
               f => f.name === 'name'))
        .toBe(true);
  });
});

describe('mapping table rules (labels, comments, skips)', () => {
  // A datatype property's rdfs:label is a display name -> the field `label`
  // slot; a class/object-property label has no slot, so a *non-redundant* one
  // becomes a synonym; a label that only respaces/recases the name is
  // dropped.
  test('labels route to field label vs. synonyms vs. dropped', () => {
    const ttl = `${PREFIXES}
      ex:Client a owl:Class ; rdfs:label "Customer account" .
      ex:Widget a owl:Class ; rdfs:label "Widget" .
      ex:fullName a owl:DatatypeProperty ;
          rdfs:domain ex:Client ; rdfs:range xsd:string ; rdfs:label "Legal name" .
      ex:code a owl:DatatypeProperty ;
          rdfs:domain ex:Widget ; rdfs:range xsd:string ; rdfs:label "code" .
    `;
    const model = loadOwl(ttl);
    const client = model.entities.find(e => e.name === 'Client')!;
    const widget = model.entities.find(e => e.name === 'Widget')!;
    // Non-redundant class label -> synonym.
    expect(client.aiContext?.synonyms).toEqual(['Customer account']);
    // Redundant class label ("Widget" == name) -> dropped, no ai_context.
    expect(widget.aiContext).toBeUndefined();
    // A datatype-property label that adds a name -> field label slot.
    expect(client.fields.find(f => f.name === 'fullName')!.label)
        .toBe('Legal name');
    // A datatype-property label that only recases the field name -> dropped.
    expect(widget.fields.find(f => f.name === 'code')!.label).toBeUndefined();
  });

  // A property with no usable endpoint can't be placed; it is skipped with a
  // warning rather than failing the conversion.
  test('unmappable properties are warned and skipped', () => {
    const ttl = `${PREFIXES}
      ex:Thing a owl:Class .
      ex:orphan a owl:DatatypeProperty ; rdfs:range xsd:string .
      ex:danglingEdge a owl:ObjectProperty ; rdfs:domain ex:Thing .
    `;
    const {yaml, warnings} = convertOwlToOsi(ttl, 'x');
    expect(warnings).toHaveLength(2);
    expect(warnings.some(w => w.includes('orphan'))).toBe(true);
    expect(warnings.some(w => w.includes('danglingEdge'))).toBe(true);
    const model = load(yaml).models[0];
    expect(model.entities[0].fields).toHaveLength(0);
    expect(model.relationships).toHaveLength(0);
  });

  // rdfs:comment is a description everywhere it has a slot; the OSI
  // relationship has none, so an object property's comment rides in
  // ai_context.instructions.
  test(
      'rdfs:comment routes to description, or relationship instructions',
      () => {
        const ttl = `${PREFIXES}
      ex:Order a owl:Class ; rdfs:comment "A purchase." .
      ex:Customer a owl:Class .
      ex:amount a owl:DatatypeProperty ;
          rdfs:domain ex:Order ; rdfs:range xsd:decimal ; rdfs:comment "Total charged." .
      ex:placedBy a owl:ObjectProperty ;
          rdfs:domain ex:Order ; rdfs:range ex:Customer ; rdfs:comment "Who placed the order." .
    `;
        const model = loadOwl(ttl);
        const order = model.entities.find(e => e.name === 'Order')!;
        expect(order.description).toBe('A purchase.');
        expect(order.fields.find(f => f.name === 'amount')!.description)
            .toBe('Total charged.');
        const placedBy = model.relationships.find(r => r.name === 'placedBy')!;
        expect(placedBy.aiContext?.instructions).toBe('Who placed the order.');
      });

  // A class has no label slot, so its first (non-redundant) label and every
  // further rdfs:label / skos label all collect as synonyms, in document
  // order.
  test('skos and extra rdfs:label values collect as synonyms', () => {
    const ttl = `${PREFIXES}
      ex:Client a owl:Class ;
          rdfs:label "Customer account" ;
          rdfs:label "Buyer" ;
          skos:altLabel "Account holder" ;
          skos:hiddenLabel "acct" .
    `;
    expect(loadOwl(ttl).entities[0].aiContext?.synonyms).toEqual([
      'Customer account', 'Buyer', 'Account holder', 'acct'
    ]);
  });

  // A synonym that only respaces/recases the term's own name is redundant
  // with the name and dropped -- the same rule the primary label gets.
  test('synonyms redundant with the term name are dropped', () => {
    const ttl = `${PREFIXES}
      ex:Customer a owl:Class ;
          rdfs:label "Customer" ; skos:altLabel "customer" ; skos:altLabel "Buyer" .
    `;
    expect(loadOwl(ttl).entities[0].aiContext?.synonyms).toEqual(['Buyer']);
  });

  // Multilingual labels and unit/currency/qualifier suffixes carry information
  // beyond the term name and are preserved across ontology, class, field, and
  // relationship slots, while ASCII spacing/casing/underscore/hyphen variants
  // remain redundant.
  test('preserves multilingual and symbol-qualified labels across all slots', async () => {
    const ttl = `${PREFIXES}
      <http://example.com/x> a owl:Ontology ;
          rdfs:label "x"@en ;
          rdfs:label "売上"@ja .
      ex:Customer a owl:Class ;
          rdfs:label "Customer"@en ;
          rdfs:label "顧客"@ja ;
          skos:altLabel "Customer (VIP)" .
      ex:Order a owl:Class ;
          rdfs:label "Цена"@ru ;
          skos:altLabel "العنوان"@ar .
      ex:orderId a owl:DatatypeProperty ;
          rdfs:domain ex:Order ; rdfs:range xsd:string ;
          rdfs:label "order_id" ;
          skos:altLabel "order-id" ;
          skos:altLabel "Order ID" .
      ex:price a owl:DatatypeProperty ;
          rdfs:domain ex:Order ; rdfs:range xsd:decimal ;
          rdfs:label "Price 円" ;
          skos:altLabel "価格"@ja .
      ex:amount a owl:DatatypeProperty ;
          rdfs:domain ex:Order ; rdfs:range xsd:decimal ;
          rdfs:label "Amount $" .
      ex:rate a owl:DatatypeProperty ;
          rdfs:domain ex:Order ; rdfs:range xsd:decimal ;
          rdfs:label "Rate %" .
      ex:cafe a owl:DatatypeProperty ;
          rdfs:domain ex:Customer ; rdfs:range xsd:string ;
          rdfs:label "Café" .
      ex:placedBy a owl:ObjectProperty ;
          rdfs:domain ex:Order ; rdfs:range ex:Customer ;
          rdfs:label "placed by"@en ;
          rdfs:label "注文者"@ja .
    `;
    const {yaml: text, warnings} = convertOwlToOsi(ttl, 'x');
    expect(warnings).toEqual([]);
    const model = load(text).models[0];
    expect(model.aiContext?.synonyms).toEqual(['売上']);

    const customer = model.entities.find(e => e.name === 'Customer')!;
    expect(customer.aiContext?.synonyms).toEqual(['顧客', 'Customer (VIP)']);
    expect(customer.fields.find(f => f.name === 'cafe')!.label).toBe('Café');

    const order = model.entities.find(e => e.name === 'Order')!;
    expect(order.aiContext?.synonyms).toEqual(['Цена', 'العنوان']);
    const orderId = order.fields.find(f => f.name === 'orderId')!;
    expect(orderId.label).toBeUndefined();
    expect(orderId.aiContext).toBeUndefined();
    const price = order.fields.find(f => f.name === 'price')!;
    expect(price.label).toBe('Price 円');
    expect(price.aiContext?.synonyms).toEqual(['価格']);
    expect(order.fields.find(f => f.name === 'amount')!.label).toBe('Amount $');
    expect(order.fields.find(f => f.name === 'rate')!.label).toBe('Rate %');

    const placedBy = model.relationships.find(r => r.name === 'placedBy')!;
    expect(placedBy.aiContext?.synonyms).toEqual(['注文者']);
    await expectPushAccepts(text);
  });

  // Valid underscore-only field names drop exact duplicates while preserving
  // distinct separator-only and Unicode labels; accented and parenthesized
  // multilingual labels stay distinct from plain ASCII names.
  test('handles underscore-only field names, NFD/NFC accents, and parenthesized multilingual labels', async () => {
    const ttl = `${PREFIXES}
      ex:Customer a owl:Class ;
          rdfs:label "Customer" ;
          skos:altLabel "Customer (日本語)" .
      ex:_ a owl:DatatypeProperty ;
          rdfs:domain ex:Customer ; rdfs:range xsd:string ;
          rdfs:label "_" ;
          skos:altLabel "_" ;
          skos:altLabel "顧客" ;
          skos:altLabel "---" ;
          skos:altLabel " " .
      ex:cafe a owl:DatatypeProperty ;
          rdfs:domain ex:Customer ; rdfs:range xsd:string ;
          rdfs:label "Cafe\u0301" .
      ex:caf a owl:DatatypeProperty ;
          rdfs:domain ex:Customer ; rdfs:range xsd:string ;
          rdfs:label "Caf\u00e9" .
    `;
    const {yaml: text, warnings} = convertOwlToOsi(ttl, 'x');
    expect(warnings).toEqual([]);
    const customer = load(text).models[0].entities[0];
    expect(customer.aiContext?.synonyms).toEqual(['Customer (日本語)']);
    const underscore = customer.fields.find(f => f.name === '_')!;
    expect(underscore.label).toBeUndefined();
    expect(underscore.aiContext?.synonyms).toEqual(['顧客', '---', ' ']);
    expect(customer.fields.find(f => f.name === 'cafe')!.label).toBe('Cafe\u0301');
    expect(customer.fields.find(f => f.name === 'caf')!.label).toBe('Caf\u00e9');
    await expectPushAccepts(text);
  });

  // A domain that names something not declared as an owl:Class cannot host a
  // field; it is skipped with a warning naming the property and the domain.
  test('a datatype property whose domain is not a class is skipped', () => {
    const ttl = `${PREFIXES}
      ex:Thing a owl:Class .
      ex:stray a owl:DatatypeProperty ; rdfs:domain ex:NotAClass ; rdfs:range xsd:string .
    `;
    const {yaml, warnings} = convertOwlToOsi(ttl, 'x');
    expect(warnings.some(w => w.includes('stray') && w.includes('NotAClass')))
        .toBe(true);
    expect(load(yaml).models[0].entities.find(e => e.name === 'Thing')!.fields)
        .toHaveLength(0);
  });

  // Domains and ranges compare by full IRI, as superclasses do, so foaf:Person
  // never resolves to ex:Person.
  test.each([
    ['ex:name a owl:DatatypeProperty ; rdfs:domain foaf:Person',
     `datatype property 'name' has domain 'http://xmlns.com/foaf/0.1/Person', ` +
         `which is not an owl:Class in this ontology; skipped.`],
    ['ex:placedBy a owl:ObjectProperty ; rdfs:domain ex:Order ; rdfs:range foaf:Person',
     `object property 'placedBy' references a non-class endpoint (domain ` +
         `'Order', range 'http://xmlns.com/foaf/0.1/Person'); skipped.`],
    ['ex:knows a owl:ObjectProperty ; rdfs:domain ex:Person ; rdfs:range foaf:Person',
     `object property 'knows' references a non-class endpoint (domain ` +
         `'Person', range 'http://xmlns.com/foaf/0.1/Person'); skipped.`],
  ])('%s beside ex:Person is skipped', (property, warning) => {
    const {warnings, stats} = convertOwlToOsi(`${PREFIXES}
      ex:Person a owl:Class . ex:Order a owl:Class . ${property} .`, 'x');
    expect(warnings).toEqual([warning]);
    expect(stats).toEqual(
        {classes: 2, datatypeProperties: 0, objectProperties: 0});
  });

  // A domain or range that is a second class with a name already in use is
  // named as that class, with its full IRI.
  const leftOut = 'because a model cannot have two entities with the same name.';
  test.each([
    ['ex:name a owl:DatatypeProperty ; rdfs:domain foaf:Person',
     `datatype property 'name' has domain 'Person' ` +
         `(http://xmlns.com/foaf/0.1/Person), a second class with that name; ` +
         `import leaves out that class and the field on it, ${leftOut}`],
    ['ex:placedBy a owl:ObjectProperty ; rdfs:domain ex:Order ; rdfs:range foaf:Person',
     `object property 'placedBy' has range 'Person' ` +
         `(http://xmlns.com/foaf/0.1/Person), a second class with that name; ` +
         `import leaves out that class and the property, ${leftOut}`],
    ['ex:knows a owl:ObjectProperty ; rdfs:domain foaf:Order ; rdfs:range foaf:Person',
     `object property 'knows' has domain 'Order' ` +
         `(http://xmlns.com/foaf/0.1/Order) and range 'Person' ` +
         `(http://xmlns.com/foaf/0.1/Person), each a second class with that ` +
         `name; import leaves out those classes and the property, ${leftOut}`],
  ])('%s beside a second Person and Order is skipped', (property, warning) => {
    const {warnings, stats} = convertOwlToOsi(`${PREFIXES}
      ex:Person a owl:Class . ex:Order a owl:Class .
      foaf:Person a owl:Class . foaf:Order a owl:Class . ${property} .`, 'x');
    expect(warnings).toEqual([
      ...Array(2).fill(expect.stringContaining('declared more than once')),
      warning,
    ]);
    expect(stats).toEqual(
        {classes: 2, datatypeProperties: 0, objectProperties: 0});
  });

  // Import writes no entity or field for a blank node, and leaves out a
  // property whose domain or range is an anonymous class.
  const notRead = 'which import does not read; import leaves out the property.';
  test.each([
    ['ex:name a owl:DatatypeProperty ; rdfs:domain [ a owl:Class ; owl:unionOf ( ex:A ex:B ) ] ; rdfs:range xsd:string',
     [`datatype property 'name' has a union of classes as its domain, ${notRead}`]],
    ['ex:owns a owl:ObjectProperty ; rdfs:domain ex:A ; rdfs:range [ owl:intersectionOf ( ex:A ex:B ) ]',
     [`object property 'owns' has an intersection of classes as its range, ${notRead}`]],
    ['ex:owns a owl:ObjectProperty ; rdfs:domain [ a owl:Class ; owl:unionOf ( ex:A ex:B ) ] ; rdfs:range [ owl:complementOf ex:A ]',
     [`object property 'owns' has a union of classes as its domain and an ` +
      `anonymous class as its range, ${notRead}`]],
    ['ex:A owl:equivalentClass [ a owl:Class ; owl:unionOf ( ex:A ex:B ) ]', []],
    ['[ a owl:DatatypeProperty ; rdfs:domain ex:A ]', []],
  ])('%s imports only A and B', (triples, expected) => {
    const {warnings, stats} = convertOwlToOsi(`${PREFIXES}
      ex:A a owl:Class . ex:B a owl:Class . ${triples} .`, 'x');
    expect(warnings).toEqual(expected);
    expect(stats).toEqual(
        {classes: 2, datatypeProperties: 0, objectProperties: 0});
  });

  // Terms are named by their local name, so two terms sharing one (e.g.
  // across namespaces) would collapse to one OSI name. The first wins; the
  // rest are warned and skipped, so the output stays valid and loadable.
  test('local-name collisions are warned and deduped (first wins)', () => {
    const ttl = `
      @prefix owl:  <http://www.w3.org/2002/07/owl#> .
      @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
      @prefix a:    <http://example.com/a#> .
      @prefix b:    <http://example.com/b#> .

      a:Customer a owl:Class ; rdfs:comment "from a" .
      b:Customer a owl:Class ; rdfs:comment "from b" .
    `;
    const {yaml, warnings} = convertOwlToOsi(ttl, 'x');
    expect(warnings.some(
               w => w.includes('Customer') && w.includes('more than once')))
        .toBe(true);
    const model = load(yaml).models[0];
    expect(model.entities.map(e => e.name)).toEqual(['Customer']);
    expect(model.entities[0].description).toBe('from a');
  });

  // With no ontology header, the model description records the source base
  // IRI as provenance.
  test('the model description records the source ontology base IRI', () => {
    const ttl = `
      @prefix owl:  <http://www.w3.org/2002/07/owl#> .
      @prefix ex:   <http://example.com/sales#> .
      ex:Customer a owl:Class .
    `;
    expect(loadOwl(ttl).description)
        .toBe('Imported from OWL ontology http://example.com/sales#');
  });
});

// The carriage fixture exercises every non-native OWL construct. The importer
// is import-only: it maps the native constructs and DROPS the rest, so the
// fixture's golden shows only native mappings, with no extension carrier
// (`nonportable_extensions` or `custom_extensions`) anywhere.
describe('the carriage fixture imports only its native constructs', () => {
  test('drops non-native constructs without warnings or extension carriers in 0.3.0', () => {
    const {yaml, warnings, stats} =
        convertOwlToOsi(readFixture('carriage.owl.ttl'), 'carriage');
    expect(yaml).toEqual(readFixture('carriage.osi03.golden.yaml'));
    // Dropping a non-native construct is never a warning. Each object
    // property runs from Person to itself, so it is not imported.
    expect(warnings).toEqual(Array(3).fill(expect.stringContaining('itself')));
    expect(stats).toEqual({classes: 3, datatypeProperties: 3, objectProperties: 0});
    // Stays schema-valid and loadable (a logical model, under bindingOptional).
    expect(() => load(yaml)).not.toThrow();
    // No extension carrier anywhere in the output.
    expect(yaml).not.toContain('nonportable_extensions');
    expect(yaml).not.toContain('custom_extensions');
  });
});

// Every OWL construct with no native OSI home is DROPPED -- not carried in a
// GOOGLE custom extension, as an earlier version did. The term it hangs off
// still maps natively; it simply carries no customExtensions, and the drop is
// silent (no warning).
describe('non-native OWL constructs are dropped (import-only)', () => {
  test('entity-level constructs are dropped from the entity', () => {
    // equivalentClass, disjointWith, versionInfo, deprecated, seeAlso.
    const ttl = `${PREFIXES}
      ex:Person a owl:Class ;
          owl:equivalentClass ex:Human ;
          owl:disjointWith ex:Robot ;
          owl:versionInfo "3.1" ;
          owl:deprecated true ;
          rdfs:seeAlso <https://schema.org/Person> .
      ex:Human a owl:Class .
      ex:Robot a owl:Class .`;
    const {warnings} = convertOwlToOsi(ttl, 'x');
    const person = loadOwl(ttl).entities.find(e => e.name === 'Person')!;
    expect(person.customExtensions).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  test('field-level constructs are dropped from the field', () => {
    // FunctionalProperty, subPropertyOf, equivalentProperty.
    const ttl = `${PREFIXES}
      ex:Person a owl:Class .
      ex:name a owl:DatatypeProperty, owl:FunctionalProperty ;
          rdfs:domain ex:Person ; rdfs:range xsd:string ;
          rdfs:subPropertyOf ex:base ; owl:equivalentProperty foaf:name .`;
    const field = loadOwl(ttl).entities[0].fields.find(f => f.name === 'name')!;
    expect(field.customExtensions).toBeUndefined();
  });

  test('relationship-level constructs are dropped from the relationship', () => {
    // inverseOf, characteristics, subPropertyOf, propertyDisjointWith.
    const ttl = `${PREFIXES}
      ex:A a owl:Class . ex:B a owl:Class .
      ex:rel a owl:ObjectProperty, owl:SymmetricProperty, owl:TransitiveProperty ;
          rdfs:domain ex:A ; rdfs:range ex:B ;
          rdfs:subPropertyOf ex:base ; owl:inverseOf ex:invRel ;
          owl:propertyDisjointWith ex:other .`;
    const rel = loadOwl(ttl).relationships[0];
    expect(rel.customExtensions).toBeUndefined();
  });

  test('set-level axioms are dropped from the model', () => {
    // AllDisjointClasses / AllDifferent, and the owl:baseIri provenance that
    // used to ride along with a shortened reference.
    const ttl = `${PREFIXES}
      ex:Cat a owl:Class . ex:Dog a owl:Class .
      [] a owl:AllDisjointClasses ; owl:members ( ex:Cat ex:Dog ) .
      [] a owl:AllDifferent ; owl:members ( ex:Alice ex:Bob ) .`;
    expect(loadOwl(ttl).customExtensions).toBeUndefined();
  });
});

describe('the --compact flag controls layout only', () => {
  const ttl = readFixture('sales.owl.ttl');

  // --compact changes YAML layout, not content: the default is block, --compact
  // is flow, and both parse back to the identical document. The codelab shows
  // the compact form, so this locks it as reproducible.
  test('compact output is flow-style yet parses to the same model', () => {
    const block = convertOwlToOsi(ttl, 'sales').yaml;
    const compact = convertOwlToOsi(ttl, 'sales', {compactFlow: true}).yaml;
    expect(compact).not.toEqual(block);
    expect(yaml.parse(compact)).toEqual(yaml.parse(block));
    // Leaf collections render inline (flow), not as block lists.
    expect(compact).toContain('primary_key: [customerId]');
    expect(compact).toContain('{name: customerId, datatype: String}');
    // The default keeps the block layout: primary_key as a block sequence and
    // fields as block maps. Indentation depth is intentionally not pinned --
    // matching the shape, not a literal column, so a benign nesting change
    // does not break this with a confusing substring miss.
    expect(block).toMatch(/primary_key:\n\s+- customerId/);
    expect(block).toMatch(/- name: customerId\n\s+datatype: String/);
  });
});

describe('the owl import handler wires --compact through to the serializer', () => {
  // Covers the CLI seam commands.ts owns -- OwlImportOptions.compact ->
  // convertOwlToOsi({compactFlow}) -- which the direct converter tests above
  // bypass. A regression there would silently emit block YAML for
  // `kcmd owl import --compact` and break the codelab's reproducibility.
  test('--out with --compact writes flow YAML; without it writes block', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-compact-'));
    const src = path.join(dir, 'sales.owl.ttl');
    fs.writeFileSync(src, readFixture('sales.owl.ttl'));

    const compactOut = path.join(dir, 'compact.yaml');
    expect(await owl('import', src, {out: compactOut, compact: true})).toBe(0);
    const compact = fs.readFileSync(compactOut, 'utf8');

    const blockOut = path.join(dir, 'block.yaml');
    expect(await owl('import', src, {out: blockOut})).toBe(0);
    const block = fs.readFileSync(blockOut, 'utf8');

    // The flag reaches the serializer: compact is flow, the default is block.
    expect(compact).toContain('primary_key: [customerId]');
    expect(block).toMatch(/primary_key:\n\s+- customerId/);
    // Layout differs, content does not.
    expect(compact).not.toEqual(block);
    expect(yaml.parse(compact)).toEqual(yaml.parse(block));
  });
});

describe('the owl import handler writes only a model that loads', () => {
  // The model name comes from the file name and the other names from the
  // ontology, so either can produce a name the loader rejects. The import
  // stops there rather than writing a file every other command refuses.
  test('a file name that is not a valid model name is refused', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-names-'));
    const src = path.join(dir, 'retail.v2.ttl');
    fs.writeFileSync(src, readFixture('sales.owl.ttl'));
    const out = path.join(dir, 'out.yaml');
    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
    try {
      expect(await owl('import', src, {out})).toBe(1);
    } finally {
      console.error = original;
    }
    expect(fs.existsSync(out)).toBe(false);
    expect(errors.join('\n')).toContain(
        `'${src}' converts to a model that does not load`);
    expect(errors.join('\n')).toContain("Model name 'retail.v2' is not valid");

    // The same ontology under a valid file name imports.
    const ok = path.join(dir, 'retail_v2.ttl');
    fs.writeFileSync(ok, readFixture('sales.owl.ttl'));
    expect(await owl('import', ok, {out})).toBe(0);
  });
});

describe('the owl import handler writes into the workspace without --out', () => {
  test('a semantic-model workspace gets the model in its entry group folder, which holds one model', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-workspace-'));
    const cwd = process.cwd();
    fs.writeFileSync(
        path.join(dir, 'catalog.yaml'), 'scope: semantic-model.test-project.us.sales\n');
    fs.writeFileSync(path.join(dir, 'sales.owl.ttl'), readFixture('sales.owl.ttl'));
    spyOn(ApiContext, 'default')
        .mockReturnValue(new ApiContext('test-project', 'us', 'test-token'));
    const logs: string[] = [];
    spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      logs.push(a.join(' '));
    });
    process.chdir(dir);
    try {
      expect(await owl('import', 'sales.owl.ttl', {})).toBe(0);
      const written = path.join('catalog', 'EntryGroups', 'sales', 'sales.yaml');
      expect(loadModels(fs.readFileSync(written, 'utf8'), {bindingOptional: true})
                 .models[0].name).toBe('sales');
      // Importing the same ontology again replaces its own file. Another
      // model is refused, and written only where --out names.
      expect(await owl('import', 'sales.owl.ttl', {})).toBe(0);
      fs.copyFileSync('sales.owl.ttl', 'shop.owl.ttl');
      const errors: string[] = [];
      spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
        errors.push(a.join(' '));
      });
      logs.length = 0;
      expect(await owl('import', 'shop.owl.ttl', {})).toBe(1);
      expect(logs).toEqual([]);
      expect(errors).toEqual([expect.stringContaining(
          `Error: the entry group already holds another model's file (${written})`)]);
      expect(fs.readdirSync(path.dirname(written))).toEqual(['sales.yaml']);
      expect(await owl('import', 'shop.owl.ttl', {out: 'shop.yaml'})).toBe(0);
      expect(fs.existsSync('shop.yaml')).toBe(true);

      // When the existing model has sibling profiles and overview sidecars,
      // owl import names all of them so following the advice leaves profiles clean.
      const profile = path.join('catalog', 'EntryGroups', 'sales', 'sales.profile.prod.yaml');
      const overview = path.join('catalog', 'EntryGroups', 'sales', 'sales.overview.md');
      fs.writeFileSync(profile, 'name: prod\n');
      fs.writeFileSync(overview, 'Sales overview.\n');
      errors.length = 0;
      expect(await owl('import', 'shop.owl.ttl', {})).toBe(1);
      expect(errors).toEqual([expect.stringContaining(
          `Error: the entry group already holds another model's files (${written}, ${profile}, ${overview}), and an entry group holds one model; remove them if this model replaces it`)]);

      for (const f of [written, profile, overview]) fs.rmSync(f);
      errors.length = 0;
      expect(await owl('import', 'shop.owl.ttl', {})).toBe(0);
      expect(errors).toEqual([]);
      expect(await profiles({})).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      process.chdir(cwd);
      mock.restore();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });
});

describe('0.3.0 OWL goldens: every fixture converts, reloads, and imports cleanly', () => {
  const OWL_FIXTURES: Array<[string, string]> = [
    ['sales', 'sales'],
    ['sales-advanced', 'sales'],
    ['org', 'org'],
    ['hierarchy', 'hierarchy'],
    ['carriage', 'carriage'],
  ];

  for (const [fixture, modelName] of OWL_FIXTURES) {
    test(`${fixture}.owl.ttl matches its 0.3.0 golden and imports with exit 0`, async () => {
      const ttl = readFixture(`${fixture}.owl.ttl`);
      const actual = convertOwlToOsi(ttl, modelName).yaml;
      const goldenPath = path.join(FIXTURES, `${fixture}.osi03.golden.yaml`);
      if (process.env.UPDATE_GOLDENS) {
        fs.writeFileSync(goldenPath, actual);
        return;
      }
      expect(actual).toBe(fs.readFileSync(goldenPath, 'utf8'));
      const loaded = load(actual).models[0];
      expect(loaded.version).toBe('0.3.0.dev0/google');
      await expectPushAccepts(actual);

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-03-'));
      try {
        const src = path.join(dir, `${modelName}.owl.ttl`);
        const out = path.join(dir, `${modelName}.yaml`);
        fs.writeFileSync(src, ttl);
        expect(await owl('import', src, {out})).toBe(0);
        expect(fs.readFileSync(out, 'utf8')).toBe(actual);
      } finally {
        fs.rmSync(dir, {recursive: true, force: true});
      }
    });
  }
});
