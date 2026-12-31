# Importing an OWL ontology

An OWL ontology and a semantic model share a backbone: **classes ≈ entities**,
**object properties ≈ relationships**, **datatype properties ≈ fields**. `kcmd`
does not learn a second format: it **converts OWL into a semantic model** once,
then the ontology rides the normal [`kcmd push` / `kcmd pull`](README.md)
workflow. The semantic model stays the single canonical form.

The converter maps the OWL constructs that have a clean BigQuery Graph shape to
**native** semantic-model fields (class → node, object property → edge,
datatype property → property), plus **class hierarchies** (`rdfs:subClassOf` →
entity `extends`, see [Class hierarchies](#class-hierarchies-rdfssubclassof)).
Import is **one-way and lossy by design**: constructs with no native
semantic-model home (property inheritance `rdfs:subPropertyOf`, the inverse /
equivalence / disjointness cross-references, the property characteristics, the
set-level axioms, and per-term annotations such as `rdfs:seeAlso` and
`owl:deprecated`) are **not imported**. The result is a clean semantic model, never an OWL
document wrapped in opaque metadata. What maps and what drops is listed in [How
each OWL construct maps](#how-each-owl-construct-maps) and
[Limitations](#limitations).

## 1. The OWL file

`sales.owl.ttl` contains an ontology header, two classes with keys, datatype
properties across several `xsd` types, and one object property. Nothing here
needs an OWL reasoner:

```turtle
@prefix owl:  <http://www.w3.org/2002/07/owl#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix skos: <http://www.w3.org/2004/02/skos/core#> .
@prefix xsd:  <http://www.w3.org/2001/XMLSchema#> .
@prefix ex:   <http://example.com/sales#> .

<http://example.com/sales> a owl:Ontology ;
    rdfs:label      "Sales domain" ;
    rdfs:comment    "A minimal sales domain: customers and the orders they place." ;
    skos:example    "How many orders did each customer place last month?" ;
    owl:versionInfo "1.0" .

ex:Customer a owl:Class ;
    rdfs:label    "Customer" ;
    rdfs:comment  "A person or organization that places orders." ;
    skos:altLabel "Buyer" ;
    owl:hasKey ( ex:customerId ) .

ex:Order a owl:Class ;
    rdfs:label   "Order" ;
    rdfs:comment "A purchase placed by a customer." ;
    owl:hasKey ( ex:orderId ) .

# customerId is the key; email uniquely identifies a customer
# (inverse-functional) so it becomes a unique-key constraint.
ex:customerId a owl:DatatypeProperty ;
    rdfs:domain ex:Customer ;
    rdfs:range xsd:string .
ex:email a owl:DatatypeProperty,
        owl:InverseFunctionalProperty ;
    rdfs:domain ex:Customer ;
    rdfs:range xsd:string ;
    rdfs:comment "The customer's unique email address." .
ex:customerName a owl:DatatypeProperty ;
    rdfs:domain ex:Customer ;
    rdfs:range xsd:string ;
    rdfs:label "name" .
ex:signupDate a owl:DatatypeProperty ;
    rdfs:domain ex:Customer ;
    rdfs:range xsd:date .
ex:isVip a owl:DatatypeProperty ;
    rdfs:domain ex:Customer ;
    rdfs:range xsd:boolean ;
    rdfs:comment "Whether the customer is in the loyalty program." .

ex:orderId a owl:DatatypeProperty ;
    rdfs:domain ex:Order ;
    rdfs:range xsd:string .
ex:orderAmount a owl:DatatypeProperty ;
    rdfs:domain ex:Order ;
    rdfs:range xsd:decimal ;
    skos:example "19.99" .
ex:quantity a owl:DatatypeProperty ;
    rdfs:domain ex:Order ;
    rdfs:range xsd:integer .
ex:orderDate a owl:DatatypeProperty ;
    rdfs:domain ex:Order ;
    rdfs:range xsd:date .

ex:placedBy a owl:ObjectProperty ;
    rdfs:domain ex:Order ;
    rdfs:range ex:Customer ;
    rdfs:label "placed by" ;
    rdfs:comment "Links an order to the customer who placed it." .
```

The same ontology as an RDF graph. Every arc is a triple: a class (the subject)
points through a property (the predicate) to its object. Each **datatype
property** points to its `xsd` range (a literal type, drawn as a plain box)
and becomes a field. The **object property** `ex:placedBy` points from one class
to another and becomes the relationship. The two classes become the entities.

```mermaid
graph LR
    Customer(["ex:Customer"])
    Order(["ex:Order"])

    Order -- "ex:placedBy" --> Customer

    Customer -- "ex:customerId" --> cid["xsd:string"]
    Customer -- "ex:email (inverse-functional)" --> cem["xsd:string"]
    Customer -- "ex:customerName" --> cnm["xsd:string"]
    Customer -- "ex:signupDate" --> csd["xsd:date"]
    Customer -- "ex:isVip" --> civ["xsd:boolean"]

    Order -- "ex:orderId" --> oid["xsd:string"]
    Order -- "ex:orderAmount" --> oam["xsd:decimal"]
    Order -- "ex:quantity" --> oqt["xsd:integer"]
    Order -- "ex:orderDate" --> odt["xsd:date"]

    classDef cls fill:#dae8fc,stroke:#6c8ebf,color:#000;
    classDef lit fill:#f5f5f5,stroke:#999999,color:#000;
    class Customer,Order cls;
    class cid,cem,cnm,csd,civ,oid,oam,oqt,odt lit;
```

Classes (rounded) are the resources that become entities; the `xsd` boxes are
literal types that become each field's `datatype`.

## 2. The command

[Build the standalone CLI](../../README.md#standalone-cli) to use
`kcmd owl import`. Run it in a workspace that
[`kcmd init --semantic-model`](README.md#1-author-the-logical-model) or
`kcmd init --context-set` creates, or pass `--out <path>`.

```console
$ kcmd owl import sales.owl.ttl
converted 2 classes, 1 object property, 9 datatype properties
wrote catalog/EntryGroups/<entryGroup>/sales.yaml
```

The model name comes from the file (`sales.owl.ttl` → `sales`). By default the
document is written into the semantic-model layout dir so the next `kcmd push`
picks it up; pass `--out <path>` to write it elsewhere. An entry group holds
one model, so without `--out` the import is refused when the entry group folder
already holds another model's file. The output uses the
block layout shown below; pass `--compact` for the compact flow layout
(`primary_key: [id]`, inline `{ name, datatype }` field and relationship maps)
instead. Either way it is a purely **logical** model: `kcmd push` publishes it
to Knowledge Catalog as-is, while a BigQuery or Spanner Graph deploy needs each
relationship's join fields added to the model plus a [binding
profile](profiles.md) (see [§4](#4-going-from-ontology-to-a-running-graph-binding)).

## 3. The semantic model it produces (`sales.yaml`)

The `Customer` entity and the `placedBy` edge (the `Order` entity follows the
same shape). The structure, keys, and values are exactly what the converter
emits; the inline `#` comments are annotations added here for the walkthrough
(the real output has none):

```yaml
version: 0.3.0.dev0/google
name: sales
description: "A minimal sales domain: customers and the orders they place.
  (ontology version 1.0)"
ai_context:
  synonyms:
    - Sales domain
  examples:
    - How many orders did each customer place last month?
entities:
  - name: Customer                   # no source: a logical entity
    primary_key:
      - customerId                   # from owl:hasKey
    unique_keys:
      - - email                      # from the inverse-functional property
    description: A person or organization that places orders.
    ai_context:
      synonyms:
        - Buyer
    fields:
      - name: customerId             # no expression: a logical field
        datatype: String
      - name: email
        datatype: String
        description: The customer's unique email address.
      - name: customerName
        datatype: String
        label: name
      - name: signupDate
        datatype: Date
        dimension:
          is_time: true              # a temporal field is a time dimension
      - name: isVip
        datatype: Boolean
        description: Whether the customer is in the loyalty program.
  # ... Order entity: orderId, orderAmount, quantity, orderDate ...
relationships:
  - name: placedBy
    from: Order                      # logical edge: direction only, no join fields yet
    to: Customer
    ai_context:
      instructions: Links an order to the customer who placed it.
```

This is a purely **logical model**: an ontology declares meaning, not physical
tables, so entities carry no `source`, fields no `expression`, and relationships
no join fields. Before a graph deploy, you add each relationship's join fields
(`from_columns` and `to_columns`, naming declared fields) to the model, and a
[binding profile](profiles.md) supplies the table sources and field expressions.
The output carries no term IRIs and no `nonportable_extensions`: a term's
identity is its name, so a cleanly-mapped construct needs nothing more. One kind
of ontology goes further: a **class hierarchy** (`rdfs:subClassOf`), shown next
as an extension of *this same sales domain* (see
[Class hierarchies](#class-hierarchies-rdfssubclassof)). Everything OWL can say
that the semantic model cannot is **dropped on import**, not carried.

The source namespace is recorded only as a human-readable fallback: when the
ontology header has no comment of its own, the model `description` names the base
IRI it was imported from. This ontology has a header comment, so the namespace
appears nowhere above.

### How each OWL construct maps

| OWL | Semantic model | Notes |
|---|---|---|
| `owl:Ontology` header | model `description`, `ai_context`, version | comment → `description`; labels → `ai_context.synonyms`; `skos:example` → `ai_context.examples`; `owl:versionInfo` → appended to `description` |
| `owl:Class` | `entities[]` entry | a logical entity with **no `source`** (a binding profile adds one before a graph deploy) |
| `owl:DatatypeProperty` | `fields[]` on **each** domain's entity | a property with several `rdfs:domain` values lands on each; a logical field with **no `expression`** (a binding profile maps it to a column) |
| `owl:ObjectProperty` | `relationships[]` | `from` = domain, `to` = range; a **logical edge with no join fields** (you add `from_columns`/`to_columns` naming fields to the model before a graph deploy, see [binding](#4-going-from-ontology-to-a-running-graph-binding)); with several `rdfs:domain`/`rdfs:range` values only the first of each is kept (a relationship is one source → one destination) and the rest are warned |
| `rdfs:subClassOf` (named superclass) | entity `extends[]` | **entity-level inheritance only**: records the parent(s) in document order; not read on object properties (see [Class hierarchies](#class-hierarchies-rdfssubclassof)) |
| `rdfs:subPropertyOf`, `owl:inverseOf`, `owl:equivalentClass`, `owl:disjointWith`, `owl:oneOf`, `owl:equivalentProperty`, `owl:propertyDisjointWith`, `owl:propertyChainAxiom`, `owl:AllDisjointClasses`, `owl:AllDisjointProperties`, `owl:AllDifferent`, the property characteristics, `rdfs:seeAlso`, `rdfs:isDefinedBy`, `owl:deprecated`, `owl:versionInfo` | *(dropped)* | **no native home**; not imported (see [Limitations](#limitations)) |
| `rdfs:range xsd:*` | field `datatype` | see [Datatypes](#datatypes-rdfsrange) |
| `owl:hasKey ( ... )` | entity `primary_key`, `unique_keys` | single or composite, in list order; first valid `owl:hasKey` becomes `primary_key`, additional valid `owl:hasKey` axioms become `unique_keys` |
| `owl:InverseFunctionalProperty` | entity `unique_keys` | a uniquely-identifying property; omitted when that exact key is already `primary_key` or in `unique_keys`; a lone one on a class with no usable `owl:hasKey` is promoted to `primary_key` instead |
| `rdfs:label` on a datatype property | field `label` | the field's display name (a `label` slot exists only on fields); dropped when it only respaces/recases the name |
| `rdfs:label` on a class / object property | `ai_context.synonyms` | no `label` slot there, so a distinct label becomes an alternate name; dropped when redundant with the name |
| extra `rdfs:label` / `skos:altLabel` / `prefLabel` / `hiddenLabel` | `ai_context.synonyms` | genuinely alternate names; feed NL search |
| `skos:example` | `ai_context.examples` | sample questions / values |
| `rdfs:comment`, `skos:definition`, `dcterms:`/`dc:description` | `description` (or `ai_context.instructions`) | first present wins, in that order; on an object property, OWL import writes the comment to `ai_context.instructions` (matching vanilla Ossie) |
| term IRIs, `@prefix` | dropped (base IRI named in `description` **only when the header has no comment of its own**) | a term's identity is its local name; the source namespace is not otherwise carried |

A datatype property whose domain is not a class, or an object property with a
missing or non-class endpoint, cannot be placed; it is **skipped with a warning**
rather than failing the whole import. Import matches a domain or range to a class
by its full IRI, as it does a superclass. A domain or range of `foaf:Person` does
not match a local `Person`, and its warning names the full IRI. Import writes no
entity for an anonymous class, a blank node such as
`[ a owl:Class ; owl:unionOf ( ex:A ex:B ) ]`. A property whose `rdfs:domain` or
`rdfs:range` is an anonymous class is left out with a warning. Import also
leaves out object properties on a class with subclasses, self-relationships whose
`rdfs:domain` and `rdfs:range` are one class, and object properties that run
opposite to an object property imported before them, with a warning (even though
hand-authored `0.3.0.dev0` models support self-relationships and
opposite-direction relationships). An object
property that declares *more than one*
`rdfs:domain` or `rdfs:range` is kept: a relationship maps one source to one
destination, so the first of each is used and the extra endpoints are dropped
with a warning (unlike a multi-domain *datatype* property, which lands on every
domain).

### Datatypes (`rdfs:range`)

`rdfs:range` sets a field's logical `datatype`. Physical width is not carried (it
belongs to the bound table, not the ontology), so several `xsd` types collapse
onto one logical type:

| `xsd` range | `datatype` |
|---|---|
| `string`, `normalizedString`, `token`, `anyURI`, `language`, `Name`, `NCName` | `String` |
| `integer`, `int`, `long`, `short`, `byte`, `nonNegativeInteger`, `positiveInteger`, `unsignedInt`, … (any width/sign) | `Integer` |
| `decimal` | `Decimal` |
| `float`, `double` | `Float` |
| `boolean` | `Boolean` |
| `date` | `Date` |
| `time` | `Time` |
| `dateTime` | `DateTime` |
| `dateTimeStamp` | `DateTimeTz` |
| anything else, or no `rdfs:range` | none (the field is written with no `datatype`) |

A temporal field (`Date` / `Time` / `DateTime` / `DateTimeTz`) is additionally
marked a **time dimension** (`dimension: { is_time: true }`), so downstream
BigQuery Graph / BI treats it as one.

### Keys (`owl:hasKey`, `owl:InverseFunctionalProperty`)

- **`owl:hasKey ( ... )`** axioms on a class are evaluated independently in
  document order. Each key may be single or composite and keeps its list order.
  The first valid `owl:hasKey` becomes the entity's `primary_key`, and each
  additional valid `owl:hasKey` becomes a `unique_keys` entry. Duplicate keys
  that name the same set of fields (in any order) are omitted.
  Import matches each key property to a field by its full IRI, as it does a
  domain or range. A key of `foaf:id` does not select the field `id` written
  for `ex:id`. If any entry in an `owl:hasKey` list names no datatype property
  on the class (undeclared, or declared only on another class), that entire key
  is dropped with a warning naming the missing full IRI so a composite key is
  not silently narrowed to a non-unique subset. Other valid `owl:hasKey` axioms
  on the same class are unaffected.
- An **`owl:InverseFunctionalProperty`** (a datatype property that uniquely
  identifies its subject) becomes a single-column `unique_keys` constraint,
  unless that exact key is already `primary_key` or in `unique_keys`. If a
  class has no usable `owl:hasKey` and exactly one single-column
  inverse-functional property, that property is promoted to `primary_key` with
  a warning so the entity has a grain. Ambiguous cases (multiple
  inverse-functional properties) are left without a `primary_key`.

Keys are **logical grain**, not a binding: they name fields of the entity, so
they come across ready to use even though the model has no physical binding.
They also tell you which fields an edge's referenced join list must name when
you add join fields to the model; see
[binding](#4-going-from-ontology-to-a-running-graph-binding).
A BigQuery or Spanner Graph deploy needs a `primary_key` on every concrete leaf
class, including one the import left without one. On BigQuery, each edge's
referenced join list (`to_columns` for `ManyToOne` and `OneToOne`,
`from_columns` for `OneToMany`) must name exactly the referenced entity's
`primary_key` fields, not a unique key.

### Class hierarchies (`rdfs:subClassOf`)

`rdfs:subClassOf` maps to an entity's `extends`, the one keyword borrowed from
[Ossie's ontology proposal](https://github.com/apache/ossie/blob/main/ontology/ontology.md)
onto our existing `entities`. Extend the sales domain with a `Person` base class
that `Customer` refines (`Customer rdfs:subClassOf Person`):

```turtle
ex:Person a owl:Class ;
    rdfs:comment "A human being." .
ex:fullName a owl:DatatypeProperty ;
    rdfs:domain ex:Person ;
    rdfs:range xsd:string .

ex:Customer a owl:Class ;
    rdfs:subClassOf ex:Person ;
    rdfs:comment "A person or organization that places orders." ;
    owl:hasKey ( ex:customerId ) .
# ... Customer's own datatype properties: customerId, email, customerName, … ...
```

the `Person` and `Customer` entities come out as (`Customer` carrying
`extends: [Person]`):

```yaml
  # Person is its own entity:
  - name: Person
    description: A human being.
    fields:
      - name: fullName
        datatype: String
  # Customer records that it extends Person and keeps ONLY its own fields;
  # Person's fullName is NOT flattened down.
  - name: Customer
    extends:
      - Person
    primary_key:
      - customerId
    description: A person or organization that places orders.
    fields:
      - name: customerId
        datatype: String
      # ... email, customerName, signupDate, isVip (Customer's own) ...
```

Multiple superclasses are allowed (`extends: [Person, Employee]`, in document
order). A `subClassOf` whose object is a blank-node axiom (`owl:Restriction` and
similar) is not a named class, so it is ignored, as are the class itself and the
implicit universal superclasses `owl:Thing` / `rdfs:Resource` (every class
subclasses them, so they carry no inheritance information). A superclass import
does not write as an entity is dropped with a warning that names its full IRI.
That covers `foaf:Person` above a local `Person`, whether or not the ontology
declares `foaf:Person` as a class.

Two boundaries to be clear about:

- **The import *records* the hierarchy; the BigQuery push *resolves* it.** The
  importer writes `Customer` with `extends: [Person]` and **only its own fields**.
  A **BigQuery** push then resolves that inheritance: it emits a `LABEL Person`
  clause on the `Customer` node table and flattens `Person`'s fields down (fields
  flow down; edges do not); see [Class hierarchies (`extends` →
  labels)](reference.md#class-hierarchies-extends--labels). The **Knowledge Catalog** push
  publishes each entity with exactly the fields it declares, records its
  `extends` on its entry, and links the entry to each parent's with a
  `reference` link. Every push accepts a
  relationship only between concrete leaf entities. Import leaves out an object
  property whose `rdfs:domain` or `rdfs:range` is a class with subclasses, and
  its warning names the classes under that class with no subclasses.
- **Native inheritance is entity-level only.** `extends` lives on `entities`,
  never on relationships; the boundary is structural. `rdfs:subPropertyOf`
  (property / relationship inheritance) has no such native slot, so it is **not
  imported** (see [Limitations](#limitations)).

## 4. Going from ontology to a running graph (binding)

The import gives you a **logical model**: what the domain means, with no physical
binding. That is directly useful, because `kcmd push` publishes it to
Knowledge Catalog as-is, so the ontology becomes catalog metadata (entities,
fields, and keys) with nothing more to fill in.

```console
$ kcmd push                  # publishes the logical model to Knowledge Catalog
```

A relationship with no join fields still publishes, with its entry and its
links, so the whole logical model reaches the catalog.

A **BigQuery or Spanner Graph** deploy needs three things the import leaves
open, and they belong in different places:

1. **The join fields on each edge (in the model).** The import gives every
   relationship its endpoints (`from`/`to`) but no join fields. Keys and join
   lists (`primary_key`, `unique_keys`, `from_columns`, `to_columns`) name
   declared fields of each entity, so the imported `primary_key` and
   `unique_keys` stay as imported. Add any foreign-key field not modeled as an
   OWL datatype property (here `customerId` on `Order`) and set `from_columns`
   and `to_columns` on each relationship:

   ```yaml
   # sales.yaml: keep the imported field-name keys and add the foreign-key field and join fields
   entities:
     - name: Customer
       primary_key: [customerId]
       unique_keys: [[email]]
       fields:
         - { name: customerId, datatype: String }
         - { name: email,      datatype: String }
         # ... the remaining Customer fields ...
     - name: Order
       primary_key: [orderId]
       fields:
         - { name: orderId,    datatype: String }
         - { name: customerId, datatype: String }  # foreign-key field for placedBy
         # ... the remaining Order fields ...
   relationships:
     - name: placedBy
       from: Order
       to: Customer
       from_columns: [customerId]  # field on Order
       to_columns: [customerId]    # primary_key field on Customer
   ```

2. **The physical binding (in a profile).** Which table each entity reads and
   which column or SQL expression each field maps to go in a
   [binding profile](profiles.md): a sibling file kept beside the model as
   `<model>.profile.<name>.yaml` that adds *only* the binding and leaves the
   logical model untouched, while the model's `deployments` list pairs the
   deployment target with that profile. A profile inherits `primary_key`,
   `unique_keys`, and relationship `from_columns`/`to_columns` from the model
   file when omitted, and may set `source`, `primary_key`, `unique_keys`, field
   `expression`, `fields_exclude`, `entities_exclude`, relationship
   `from_columns`/`to_columns`, `metrics_exclude`, and action `executor` (nothing
   logical). The model and the profile merge by name at push time:

   ```yaml
   # sales.yaml: add the deployment entry
   deployments:
     - name: warehouse
       target: bigquery.googleapis.com/projects/myproj/datasets/sales/propertyGraphs/sales
       profile: warehouse
   ```

   ```yaml
   # sales.profile.warehouse.yaml: physical binding for the sales model
   name: warehouse
   entities:
     - name: Customer
       source: bigquery.googleapis.com/projects/myproj/datasets/sales/tables/customers
       fields:
         - name: customerId
           expression: { nonportable_dialects: [{ dialect: BIGQUERY, expression: c_custkey }] }
         - name: email
           expression: { nonportable_dialects: [{ dialect: BIGQUERY, expression: c_email }] }
         # ... the remaining Customer fields ...
     - name: Order
       source: bigquery.googleapis.com/projects/myproj/datasets/sales/tables/orders
       fields:
         - name: orderId
           expression: { nonportable_dialects: [{ dialect: BIGQUERY, expression: o_orderkey }] }
         - name: customerId
           expression: { nonportable_dialects: [{ dialect: BIGQUERY, expression: o_custkey }] }
         # ... the remaining Order fields ...
   ```

3. **A primary key on every concrete leaf class (in the model).**
   A graph node is keyed by its entity's `primary_key`, so every concrete leaf
   class needs one on BigQuery and Spanner. The import leaves a class without
   one when it has no usable `owl:hasKey` and not exactly one
   inverse-functional property (see
   [Keys](#keys-owlhaskey-owlinversefunctionalproperty)). Declare its
   `primary_key` on the entity in the model file (profiles inherit keys from
   the model file and must keep the model file's key shape if they override
   them). On BigQuery, each edge's referenced join list (`to_columns` for
   `ManyToOne` and `OneToOne`, `from_columns` for `OneToMany`) must name
   exactly that `primary_key`'s fields: a BigQuery deploy rejects a join on a
   unique key such as `[email]`.

With the deployment in the model and the sibling profile file in place, a single
push publishes the model and deploys the graph:

```console
$ kcmd push --deployment warehouse   # publishes to KC + deploys CREATE OR REPLACE PROPERTY GRAPH
```

See [One logical model, many physical bindings](profiles.md) for the full profile
contract: what a profile may and may not set, how merge and prune work, and how
one logical model binds to several stores.

## Limitations

Two different situations hide in "not covered": constructs not read but
reachable next, and constructs out of scope. What the importer reads comes
first.

**Read now.** The **class hierarchy** (`rdfs:subClassOf`) maps to entity
`extends` (see [Class hierarchies](#class-hierarchies-rdfssubclassof)). Each
push target handles it as follows:

- **BigQuery** and **Spanner** push resolve it into node-table labels,
  inherited fields flattened down (see [Class hierarchies (`extends` →
  labels)](reference.md#class-hierarchies-extends--labels)).
- **Knowledge Catalog** records the hierarchy as written: each entity's entry
  holds only its own fields and its `extends`, with a `reference` link to each
  parent's entry.

**Not imported (dropped).** OWL can state things the semantic model has no native
slot for. The importer reads them but does **not** carry them (an earlier version
rode them along as custom extensions; that was removed so an imported model is a
clean semantic model). To keep any of these, model them natively after import.
Dropped:

- **Property inheritance**: `rdfs:subPropertyOf`.
- **Cross-references**: `owl:inverseOf`, `owl:equivalentClass`,
  `owl:disjointWith`, `owl:equivalentProperty`, `owl:propertyDisjointWith`.
- **Property characteristics**: symmetric / transitive / functional /
  reflexive / irreflexive / asymmetric.
- **Enumerations** (`owl:oneOf`) and **property chains**
  (`owl:propertyChainAxiom`).
- **Set-level axioms**: `owl:AllDisjointClasses`, `owl:AllDisjointProperties`,
  `owl:AllDifferent`.
- **Per-term annotations**: `rdfs:seeAlso`, `rdfs:isDefinedBy`,
  `owl:deprecated`, `owl:versionInfo`.

**Not read yet.** Cardinality (`owl:minCardinality` / `owl:maxCardinality`)
lives on an anonymous `owl:Restriction` reached through `rdfs:subClassOf`, the
last blank-node shape the converter does not yet read. Reading it needs an
`owl:Restriction` reader joined back to its class.

**Not read (out of scope).** Richer OWL/RDF beyond the schema-shaped subset this
converter targets:

- SHACL shapes, class expressions (`owl:unionOf` / `intersectionOf`, and any
  blank-node `owl:equivalentClass` / `rdfs:subClassOf`), individuals (A-box
  instances), and `owl:sameAs` / `owl:differentFrom` (which relate individuals).
- OWL serializations other than Turtle (`.ttl`), and the reverse direction
  (semantic model → OWL export). Import is one-way.
