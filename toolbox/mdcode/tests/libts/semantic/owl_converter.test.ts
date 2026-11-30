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
import {owl} from '../../../src/tool/commands';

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

// Expects the model document `text` to load and pass push's local checks.
async function expectPushAccepts(text: string) {
  const docs = [{name: 'model', text}];
  const loaded = loadSemanticModels(docs, {bindingOptional: true});
  expect(loaded.error).toBeUndefined();
  const scope = {
    docs, loaded, models: loaded.models, profileDocs: () => [],
    declaredBy: () => [], load: {},
  };
  expect(await localChecks(scope, () => {})).toEqual({plans: []});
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

  test('produces exactly the documented OSI (golden)', () => {
    const {yaml} = convertOwlToOsi(ttl, 'sales');
    expect(yaml).toEqual(readFixture('sales.osi.golden.yaml'));
  });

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
    for (const model of doc.semantic_model ?? []) {
      for (const ds of model.entities ?? []) {
        expect(ds).not.toHaveProperty('source');
        for (const f of ds.fields ?? []) {
          expect(f).not.toHaveProperty('expression');
        }
      }
      for (const rel of model.relationships ?? []) {
        expect(rel).not.toHaveProperty('from_columns');
        expect(rel).not.toHaveProperty('to_columns');
      }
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

  test('produces exactly the documented OSI (golden)', () => {
    const {yaml} = convertOwlToOsi(ttl, 'sales');
    expect(yaml).toEqual(readFixture('sales-advanced.osi.golden.yaml'));
  });

  test('converts with no warnings', () => {
    const {stats, warnings} = convertOwlToOsi(ttl, 'sales');
    // 2 relationships + placedBy's inverse `places` (owl:inverseOf).
    expect(stats).toEqual(
        {classes: 3, datatypeProperties: 9, objectProperties: 3});
    expect(warnings).toEqual([]);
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

  test('produces exactly the documented OSI (golden)', () => {
    const {yaml} = convertOwlToOsi(ttl, 'org');
    expect(yaml).toEqual(readFixture('org.osi.golden.yaml'));
  });

  test('converts with no warnings', () => {
    expect(convertOwlToOsi(ttl, 'org').warnings).toEqual([]);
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

  test('produces exactly the documented OSI (golden)', () => {
    const {yaml} = convertOwlToOsi(ttl, 'hierarchy');
    expect(yaml).toEqual(readFixture('hierarchy.osi.golden.yaml'));
  });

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
      'datatype subPropertyOf is dropped; object subPropertyOf maps to ' +
          'relationship extends',
      () => {
        // A datatype property's rdfs:subPropertyOf has no native OSI home (a
        // field has no `extends`), so the importer drops it -- the field still
        // maps, with no custom extension and no warning. An object property's
        // maps to relationship inheritance: the sub-relationship `extends` the
        // super-relationship, which becomes abstract (the shared label).
        const {warnings} = convertOwlToOsi(ttl, 'hierarchy');
        expect(warnings).toEqual([]);
        const loaded = load(convertOwlToOsi(ttl, 'hierarchy').yaml);
        // managedBy (Employee -> Manager) fits worksWith (Employee ->
        // Employee) because Manager extends Employee: no endpoint warning.
        expect(loaded.warnings.filter(w => w.startsWith('relationship')))
            .toEqual([]);
        const model = loaded.models[0];

        // The field survives but carries no superproperty fact.
        const employee = model.entities.find(e => e.name === 'Employee')!;
        const legalName = employee.fields.find(f => f.name === 'legalName')!;
        expect(legalName.customExtensions).toBeUndefined();

        // The relationship carries the superproperty natively.
        const managedBy =
            model.relationships.find(r => r.name === 'managedBy')!;
        expect(managedBy.customExtensions).toBeUndefined();
        expect(managedBy.extends).toEqual(['worksWith']);
        // Employee is a keyless category over Manager, so it is abstract, and
        // an edge from it is abstract by structure too: the label of the
        // edges between the concrete subtypes (see abstract.ts).
        expect(managedBy.abstract).toBe(true);
        const worksWith =
            model.relationships.find(r => r.name === 'worksWith')!;
        expect(worksWith.abstract).toBe(true);
        expect(worksWith.extends).toBeUndefined();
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

  test('a subproperty whose endpoint does not fit its parent drops it, warned', () => {
    // inRegion's range Region is no Unit, so its edges cannot carry the
    // belongsTo label (the loader would flag them); the link is dropped. The
    // fitting subproperty keeps it, and belongsTo stays the abstract umbrella.
    const ttl = [
      '@prefix owl:  <http://www.w3.org/2002/07/owl#> .',
      '@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .',
      '@prefix ex:   <http://example.com/geo#> .',
      'ex:Thing2 a owl:Class .',
      'ex:Unit a owl:Class ; rdfs:subClassOf ex:Thing2 .',
      'ex:Market a owl:Class ; rdfs:subClassOf ex:Unit .',
      'ex:Region a owl:Class .',
      'ex:belongsTo a owl:ObjectProperty ; rdfs:domain ex:Thing2 ; rdfs:range ex:Unit .',
      'ex:inUnit a owl:ObjectProperty ; rdfs:subPropertyOf ex:belongsTo ;',
      '  rdfs:domain ex:Market ; rdfs:range ex:Unit .',
      'ex:inRegion a owl:ObjectProperty ; rdfs:subPropertyOf ex:belongsTo ;',
      '  rdfs:domain ex:Market ; rdfs:range ex:Region .',
    ].join('\n');
    const {yaml, warnings} = convertOwlToOsi(ttl, 'geo');
    expect(warnings).toContain(
        `object property 'inRegion' is rdfs:subPropertyOf 'belongsTo', but its ` +
        `destination 'Region' is not 'Unit' or a subtype of it; 'belongsTo' is ` +
        `dropped from its 'extends' (its edges could not carry that label).`);
    const loaded = load(yaml);
    const rel = (n: string) => loaded.models[0].relationships.find(r => r.name === n)!;
    expect(rel('inRegion').extends).toBeUndefined();
    expect(rel('inUnit').extends).toEqual(['belongsTo']);
    expect(rel('belongsTo').abstract).toBe(true);
    expect(loaded.warnings.filter(w => w.includes('inRegion'))).toEqual([]);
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
      ex:Person a owl:Class ; owl:hasKey ( ex:pid ) ; rdfs:subClassOf ${parent} .
      ex:pid a owl:DatatypeProperty ; rdfs:domain ex:Person ; rdfs:range xsd:string .
      ex:Org a owl:Class ; owl:hasKey ( ex:oid ) .
      ex:oid a owl:DatatypeProperty ; rdfs:domain ex:Org ; rdfs:range xsd:string .
      ex:worksFor a owl:ObjectProperty ; rdfs:domain ex:Person ; rdfs:range ex:Org .`, 'x');
    expect(warnings).toEqual(expected);
    expect(load(yaml).models[0].relationships.map(r => r.name)).toEqual([
      'worksFor'
    ]);
    await expectPushAccepts(yaml);
  });
});


describe('well-formed OWL fixtures import to models push accepts', () => {
  // metrics.owl.ttl intentionally demonstrates an unanchored cross-entity
  // kcmd:Metric (`revenue_per_deal`).
  const files = fs.readdirSync(FIXTURES)
                    .filter(f => f.endsWith('.owl.ttl') && f !== 'metrics.owl.ttl');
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
                       w.includes('primary_key')))
            .toBe(true);
      });

  // A key property matches by full IRI, so foaf:id never selects the field
  // written for ex:id.
  const keyDropped = (iri: string) => `class 'Person' owl:hasKey names ` +
      `'${iri}' which is not a datatype property on the class; dropping the ` +
      `entire primary_key (keeping only the remaining columns would change ` +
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

// Protégé (and the OWL API's Turtle writer) types every anonymous class
// expression explicitly: `owl:equivalentClass [ a owl:Class ;
// owl:intersectionOf (...) ]`, likewise owl:unionOf / owl:complementOf /
// owl:oneOf wrappers and `[ a rdfs:Datatype ; owl:onDatatype ... ]` ranges.
// Such a blank node has no identity, so it must not become an entity (named
// after its parser-generated id, e.g. `n3-12`) nor count in the stats.
describe('typed anonymous class expressions are not imported as terms', () => {
  const ttl = readFixture('anonymous-classes.owl.ttl');

  test('produces exactly the documented OSI (golden)', () => {
    const {yaml} = convertOwlToOsi(ttl, 'deals');
    expect(yaml).toEqual(readFixture('anonymous-classes.osi.golden.yaml'));
  });

  test('only the named classes become entities and count in stats', () => {
    const {yaml, stats} = convertOwlToOsi(ttl, 'deals');
    expect(yaml).not.toMatch(/name: n3-/);
    expect(stats.classes).toBe(4);
    expect(load(yaml).models[0].entities.map((e) => e.name)).toEqual([
      'Party', 'Opportunity', 'Contract', 'WonOpportunity'
    ]);
  });

  test('a blank node typed as a property is not a property either', () => {
    const src = `${PREFIXES}
      ex:A a owl:Class . ex:B a owl:Class .
      ex:p a owl:ObjectProperty ; rdfs:domain ex:A ; rdfs:range ex:B .
      [ a owl:ObjectProperty ; owl:inverseOf ex:p ] .
      [ a owl:DatatypeProperty ; rdfs:domain ex:A ; rdfs:range xsd:string ] .
    `;
    const {yaml, stats} = convertOwlToOsi(src, 'x');
    expect(stats).toEqual(
        {classes: 2, datatypeProperties: 0, objectProperties: 1});
    expect(yaml).not.toMatch(/n3-/);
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

  // Import expands an owl:unionOf domain onto its member classes, writes no
  // entity or field for a blank node itself, and skips properties whose domain
  // or range is an unsupported anonymous class expression.
  test('owl:unionOf domain places a datatype property on each member class', () => {
    const {yaml, warnings, stats} = convertOwlToOsi(`${PREFIXES}
      ex:A a owl:Class . ex:B a owl:Class .
      ex:name a owl:DatatypeProperty ;
          rdfs:domain [ a owl:Class ; owl:unionOf ( ex:A ex:B ) ] ;
          rdfs:range xsd:string .`, 'x');
    expect(warnings).toEqual([]);
    expect(stats).toEqual({classes: 2, datatypeProperties: 1, objectProperties: 0});
    const m = load(yaml).models[0];
    expect(m.entities.map(e => e.fields.map(f => f.name))).toEqual([['name'], ['name']]);
  });

  test.each([
    ['ex:name a owl:DatatypeProperty ; rdfs:domain [ owl:intersectionOf ( ex:A ex:B ) ] ; rdfs:range xsd:string',
     [
       `datatype property 'name' has an rdfs:domain that is an owl:intersectionOf; ` +
           `that domain is skipped (a field goes on a named class, or on each ` +
           `member of an owl:unionOf of named classes).`,
       `datatype property 'name' has no rdfs:domain; skipped (a field must belong to a class).`,
     ]],
    ['ex:owns a owl:ObjectProperty ; rdfs:domain ex:A ; rdfs:range [ owl:intersectionOf ( ex:A ex:B ) ]',
     [
       `object property 'owns' has an rdfs:range that is an owl:intersectionOf; that range is skipped.`,
       expect.stringContaining(`object property 'owns' is missing an rdfs:domain or rdfs:range; skipped`),
     ]],
    ['ex:owns a owl:ObjectProperty ; rdfs:domain [ owl:complementOf ex:A ] ; rdfs:range [ owl:complementOf ex:B ]',
     [
       `object property 'owns' has an rdfs:domain that is an owl:complementOf; that domain is skipped.`,
       `object property 'owns' has an rdfs:range that is an owl:complementOf; that range is skipped.`,
       expect.stringContaining(`object property 'owns' is missing an rdfs:domain or rdfs:range; skipped`),
     ]],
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
// fixture's golden shows only native mappings, with no custom_extensions
// carrier anywhere. owl:oneOf and owl:propertyChainAxiom now map natively
// (vocabulary members, K3; a `via` chain, K2).
describe('the carriage fixture imports only its native constructs', () => {
  test('produces exactly the documented OSI (golden)', () => {
    const {yaml, warnings, stats} =
        convertOwlToOsi(readFixture('carriage.owl.ttl'), 'carriage');
    expect(yaml).toEqual(readFixture('carriage.osi.golden.yaml'));
    // Dropping a non-native construct is never a warning; the one warning is
    // about the imported chain, whose second step is an abstract
    // superproperty.
    expect(warnings).toEqual([
      `relationship 'uncleOf': via [ancestorOf, relatedTo]: step 'relatedTo' ` +
          `names abstract relationship 'relatedTo', which has no edges`,
    ]);
    // ancestorOf's owl:inverseOf ex:descendantOf maps to `inverse:` (counted).
    expect(stats).toEqual({
      classes: 3,
      datatypeProperties: 3,
      objectProperties: 4,
      vocabularies: 1,
      derivedRelationships: 1,
    });
    // Stays schema-valid and loadable (a logical model, under bindingOptional).
    expect(() => load(yaml)).not.toThrow();
    // No custom_extensions carrier anywhere in the output.
    expect(yaml).not.toContain('custom_extensions');
  });
});


// owl:inverseOf -> the relationship `inverse` key: an inverse pair is ONE
// edge read two ways, so it becomes one relationship naming the reverse
// reading, never two relationships (see planInverseFolds in to_ir.ts).
describe('owl:inverseOf folds into a relationship inverse', () => {
  const ttl = readFixture('inverse.owl.ttl');

  test('produces exactly the documented OSI (golden)', () => {
    const {yaml} = convertOwlToOsi(ttl, 'inverse');
    expect(yaml).toEqual(readFixture('inverse.osi.golden.yaml'));
    expect(() => load(yaml)).not.toThrow();
  });

  test('each fold rule, and the one mismatched pair warned', () => {
    const {warnings, stats} = convertOwlToOsi(ttl, 'inverse');
    const rels = load(convertOwlToOsi(ttl, 'inverse').yaml).models[0]
                     .relationships;
    const byName = new Map(rels.map(r => [r.name, r]));
    // An end-less inverse folds into the side with ends.
    expect(byName.get('contractFor')!.inverse).toBe('governedBy');
    expect(byName.has('governedBy')).toBe(false);
    // Both declare mirrored ends: the stating side folds into its referent.
    expect(byName.get('hasBuyer')!.inverse).toBe('hasOpportunity');
    expect(byName.has('hasOpportunity')).toBe(false);
    // An undeclared in-namespace referent is the inverse name as-is.
    expect(byName.get('delivers')!.inverse).toBe('deliveredBy');
    // Ends that do not mirror: both kept, no inverse, one warning.
    expect(byName.get('worksFor')!.inverse).toBeUndefined();
    expect(byName.get('employs')!.inverse).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/'employs' and 'worksFor'.*do not mirror/);
    // 5 relationships + 3 inverses attached.
    expect(stats.objectProperties).toBe(8);
  });

  test('an inverse whose forward edge was skipped is dropped with it', () => {
    const {yaml, warnings} = convertOwlToOsi(
        `${PREFIXES}
      ex:A a owl:Class .
      ex:fwd a owl:ObjectProperty ; rdfs:domain ex:A .
      ex:back a owl:ObjectProperty ; owl:inverseOf ex:fwd .`,
        'x');
    expect(load(yaml).models[0].relationships).toEqual([]);
    expect(warnings.join('\n')).toMatch(/'fwd' is missing an rdfs:domain/);
    expect(warnings.join('\n')).toMatch(/'back' is owl:inverseOf 'fwd'.*dropped/);
  });

  test('an inverse name clashing with a class is dropped, warned', () => {
    const rel = convertOwlToOsi(
        `${PREFIXES}
      ex:A a owl:Class . ex:B a owl:Class .
      ex:fwd a owl:ObjectProperty ; rdfs:domain ex:A ; rdfs:range ex:B ;
          owl:inverseOf ex:b .`,
        'x');
    expect(rel.warnings.join('\n')).toMatch(/'b'.*collides/);
    expect(load(rel.yaml).models[0].relationships[0].inverse).toBeUndefined();
  });

  test('an external referent is ignored, warned', () => {
    const {yaml, warnings} = convertOwlToOsi(
        `${PREFIXES}
      ex:A a owl:Class . ex:B a owl:Class .
      ex:fwd a owl:ObjectProperty ; rdfs:domain ex:A ; rdfs:range ex:B ;
          owl:inverseOf foaf:knows .`,
        'x');
    expect(warnings.join('\n')).toMatch(/outside this ontology's namespace/);
    expect(load(yaml).models[0].relationships[0].inverse).toBeUndefined();
  });

  test('extra owl:inverseOf statements: first wins, rest warned', () => {
    const {yaml, warnings} = convertOwlToOsi(
        `${PREFIXES}
      ex:A a owl:Class . ex:B a owl:Class .
      ex:fwd a owl:ObjectProperty ; rdfs:domain ex:A ; rdfs:range ex:B ;
          owl:inverseOf ex:back1, ex:back2 .`,
        'x');
    expect(warnings.join('\n')).toMatch(/more than one property/);
    expect(load(yaml).models[0].relationships[0].inverse).toBe('back1');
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
    // Characteristics, subPropertyOf, propertyDisjointWith. (owl:inverseOf is
    // NOT dropped: it maps to the native `inverse` key.)
    const ttl = `${PREFIXES}
      ex:A a owl:Class . ex:B a owl:Class .
      ex:rel a owl:ObjectProperty, owl:SymmetricProperty, owl:TransitiveProperty ;
          rdfs:domain ex:A ; rdfs:range ex:B ;
          rdfs:subPropertyOf ex:base ; owl:inverseOf ex:invRel ;
          owl:propertyDisjointWith ex:other .`;
    const rel = loadOwl(ttl).relationships[0];
    expect(rel.customExtensions).toBeUndefined();
    expect(rel.inverse).toBe('invRel');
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


describe('rdfs:subPropertyOf maps to relationship inheritance', () => {
  const ttl = readFixture('subproperty.owl.ttl');

  test('produces exactly the documented OSI (golden)', () => {
    const {yaml} = convertOwlToOsi(ttl, 'subproperty');
    expect(yaml).toEqual(readFixture('subproperty.osi.golden.yaml'));
  });

  test('a subproperty extends its superproperty; the superproperty is abstract',
       () => {
         const model = load(convertOwlToOsi(ttl, 'subproperty').yaml).models[0];
         const byName =
             Object.fromEntries(model.relationships.map(r => [r.name, r]));
         expect(byName['hasBuyer'].extends).toEqual(['hasCounterparty']);
         expect(byName['hasPayer'].extends).toEqual(['hasCounterparty']);
         expect(byName['hasCounterparty'].abstract).toBe(true);
         // A leaf subproperty is concrete (an edge of its own).
         expect(byName['hasBuyer'].abstract).toBeUndefined();
       });

  test(
      'a missing superproperty end is inferred as the nearest common ' +
          'superclass of its subproperties\' ends',
      () => {
        const {yaml, warnings} = convertOwlToOsi(ttl, 'subproperty');
        const model = load(yaml).models[0];
        const territory =
            model.relationships.find(r => r.name === 'belongsToTerritory')!;
        // inRegion's MarketUnit and inMarket's Opportunity meet at
        // BusinessObject; the declared range is kept as-is.
        expect(territory.source.entity).toBe('BusinessObject');
        expect(territory.destination.entity).toBe('OrgUnit');
        expect(territory.abstract).toBe(true);
        expect(warnings).toContain(
            `object property 'belongsToTerritory' declares no rdfs:domain; ` +
            `inferred 'BusinessObject' (the nearest common superclass of its ` +
            `subproperties' endpoints).`);
      });

  test(
      'with no common superclass the superproperty is skipped and its ' +
          'subproperties drop the dangling extends',
      () => {
        const {yaml, warnings} = convertOwlToOsi(ttl, 'subproperty');
        const model = load(yaml).models[0];
        const names = model.relationships.map(r => r.name);
        expect(names).not.toContain('touches');
        expect(names).toContain('partyTouches');
        expect(names).toContain('dealTouches');
        const party = model.relationships.find(r => r.name === 'partyTouches')!;
        expect(party.extends).toBeUndefined();
        expect(warnings.some(
                   w => w.includes(`'touches' is missing`) &&
                       w.includes('share no common superclass')))
            .toBe(true);
        expect(warnings.some(
                   w => w.includes(`'partyTouches' declares rdfs:subPropertyOf`) &&
                       w.includes('dropped')))
            .toBe(true);
      });

  test('the imported hierarchy reloads with no relationship warnings', () => {
    // Each sub-relationship's endpoints are its parent's or subtypes of them,
    // so the loader's endpoint-compatibility lint stays quiet.
    const {warnings} = load(convertOwlToOsi(ttl, 'subproperty').yaml);
    expect(warnings.filter(w => w.startsWith('relationship'))).toEqual([]);
  });

  test('a superproperty outside the ontology is ignored', () => {
    const model = loadOwl(`${PREFIXES}
      ex:A a owl:Class . ex:B a owl:Class .
      ex:knowsB a owl:ObjectProperty ; rdfs:subPropertyOf foaf:knows ;
        rdfs:domain ex:A ; rdfs:range ex:B .`);
    expect(model.relationships[0].extends).toBeUndefined();
    expect(model.relationships[0].abstract).toBeUndefined();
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
    } finally {
      process.chdir(cwd);
      mock.restore();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });
});

describe('case-insensitive collisions, identifier sanitization, and edge cases', () => {
  test('sanitizes invalid IN_SQL local names and deduplicates case-insensitively so output loads', () => {
    const ttl = `${PREFIXES}
      @prefix other: <http://example.com/other#> .
      ex:line-item a owl:Class ; owl:hasKey ( ex:item-id ) .
      other:Line_Item a owl:Class .
      ex:Order a owl:Class ; owl:hasKey ( ex:orderId ) .
      ex:item-id a owl:DatatypeProperty ; rdfs:domain ex:line-item ; rdfs:range xsd:string .
      other:ITEM_ID a owl:DatatypeProperty ; rdfs:domain ex:line-item ; rdfs:range xsd:string .
      ex:orderId a owl:DatatypeProperty ; rdfs:domain ex:Order ; rdfs:range xsd:string .
      ex:belongs-to a owl:ObjectProperty ; rdfs:domain ex:line-item ; rdfs:range ex:Order .
      other:BELONGS_TO a owl:ObjectProperty ; rdfs:domain ex:line-item ; rdfs:range ex:Order .
    `;
    const {yaml, warnings} = convertOwlToOsi(ttl, 'shop');
    const model = load(yaml).models[0];
    expect(model.entities.map(e => e.name)).toEqual(['line_item', 'Order']);
    expect(model.entities[0].fields.map(f => f.name)).toEqual(['item_id']);
    expect(model.entities[0].keys).toEqual(['item_id']);
    expect(model.relationships.map(r => r.name)).toEqual(['belongs_to']);
    expect(warnings.some(w => w.includes('line-item'))).toBe(true);
    expect(warnings.some(w => w.includes('ignoring case'))).toBe(true);
  });

  test('subclass maxCardinality 1 does not suppress superclass FunctionalProperty', () => {
    const ttl = `${PREFIXES}
      ex:Order a owl:Class ; owl:hasKey ( ex:orderId ) .
      ex:BigOrder a owl:Class ; rdfs:subClassOf ex:Order ;
          rdfs:subClassOf [ a owl:Restriction ; owl:onProperty ex:placedBy ;
              owl:maxCardinality "1"^^xsd:nonNegativeInteger ] .
      ex:Customer a owl:Class ; owl:hasKey ( ex:custId ) .
      ex:orderId a owl:DatatypeProperty ; rdfs:domain ex:Order ; rdfs:range xsd:string .
      ex:custId a owl:DatatypeProperty ; rdfs:domain ex:Customer ; rdfs:range xsd:string .
      ex:placedBy a owl:ObjectProperty , owl:FunctionalProperty ;
          rdfs:domain ex:Order ; rdfs:range ex:Customer .
    `;
    const {model} = convertOwlToOsi(ttl, 'shop');
    const names = (model.constraints ?? []).map(c => c.name);
    expect(names).toContain('BigOrder_placedBy_max_1');
    expect(names).toContain('Order_placedBy_functional');
  });

  test('empty numeric cardinality literal is ignored rather than parsed as 0', () => {
    const ttl = `${PREFIXES}
      ex:Order a owl:Class ;
          rdfs:subClassOf [ a owl:Restriction ; owl:onProperty ex:total ;
              owl:maxCardinality ""^^xsd:nonNegativeInteger ] .
      ex:total a owl:DatatypeProperty ; rdfs:domain ex:Order ; rdfs:range xsd:decimal .
    `;
    const {model} = convertOwlToOsi(ttl, 'shop');
    expect(model.constraints ?? []).toEqual([]);
  });

  test('skos:related targeting a ConceptScheme never emits a category ID in term.related', () => {
    const ttl = `${PREFIXES}
      @prefix skos: <http://www.w3.org/2004/02/skos/core#> .
      ex:Order a owl:Class .
      ex:SchemeA a skos:ConceptScheme ; skos:prefLabel "Scheme A" .
      ex:SchemeB a skos:ConceptScheme ; skos:prefLabel "Scheme B" .
      ex:Gross a skos:Concept ; skos:inScheme ex:SchemeA ;
          skos:prefLabel "Gross" ; skos:definition "Gross value." ;
          skos:related ex:SchemeB , ex:Net .
      ex:Net a skos:Concept ; skos:inScheme ex:SchemeB ;
          skos:prefLabel "Net" ; skos:definition "Net value." .
    `;
    const {yaml} = convertOwlToOsi(ttl, 'shop');
    const model = load(yaml).models[0];
    const gross = model.glossary!.terms.find(t => t.id === 'gross')!;
    expect(gross.related).toEqual(['net']);
  });
});
