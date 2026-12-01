# Semantic Model Specification

This is the normative definition of the semantic model document `kcmd` reads and
writes. It defines what a *valid* model is — the YAML grammar, the logical and
physical constructs, and the rules the format enforces. For what `kcmd` *does*
with a valid model (flags, what each push creates, permissions), see
[Reference](reference.md); for the task walkthrough, see the
[deploy guide](README.md).

The two documents divide by register: this spec states the **definition**
("each entry in `deployments` MUST name a distinct target"); Reference states the
**operational consequence** ("…otherwise push is rejected"), and links back here.
When they overlap, this document is the authority on what is valid and Reference
is the authority on what the tool then does.

## 1. Status and baseline

The format is **`kcmd`'s profile of [Apache Ossie](https://ossie.apache.org/)**,
built on Ossie version **`0.2.0.dev0`**. Ossie is the open semantic-model format:
it describes a business — datasets, fields, relationships, metrics — *and* binds
each dataset to a `source` table and each field to a column `expression`. What
Ossie does not describe is where a model then deploys. `kcmd` adds that deployment
layer and a few modeling constructs, and it relaxes a few of Ossie's required
fields so a model can stay purely logical.

Those additions come in **two versions**, and a document picks one with its
top-level `version` (see [Version handling](#1-status-and-baseline)):

- **`0.2.0.dev0`** — **vanilla Ossie**. `kcmd`'s additions ride in Ossie's own
  `custom_extensions` carrier ([§6](#6-the-extension-mechanism)); the native
  extension keys are not accepted. This profile is a strict superset of Ossie:
  strip the `GOOGLE` extension blocks and it is a plain Ossie document.
- **`0.2.0.dev0/google`** — the **extended profile**. The same additions are
  first-class native keys (`entities`, `deployments`, `extends`,
  `abstract`). A `GOOGLE` `custom_extensions` block is not accepted, because
  there is nothing left for it to carry. Another vendor's block is carried as
  in vanilla. This profile is readable, but not a vanilla-Ossie
  document — an Ossie-only reader knows neither its version nor its native keys.

For a model that avoids the `/google`-only constructs, the two are the same model
written two ways; both parse to the identical IR, so no downstream leg sees which
was used.

Ossie compatibility is a property of the **vanilla** version, and the contract
runs in both directions:

> **An Ossie `0.2.0.dev0` document with a `semantic_model` list is a valid
> `kcmd` model unless it breaks a narrowing
> ([§4.1](#41-narrowings-stricter-than-ossie)).** In particular, `kcmd` accepts
> only SQL dialects and rejects Ossie's non-SQL dialects at load time
> ([§2.5](#25-expressions)). The reverse holds for a vanilla `kcmd` model that
> uses no extensions ([§5](#5-extensions)) *and* no relaxations
> ([§4](#4-narrowings-and-relaxations)) — a fully-bound model with only Ossie
> constructs and Ossie-defined SQL dialects (`ANSI_SQL`, `BIGQUERY`, `SNOWFLAKE`,
> `DATABRICKS`). Strip the `GOOGLE` `custom_extensions` blocks from such a model
> and it is a valid document of Ossie `0.2.0.dev0` with a `semantic_model`
> list. Later Ossie schemas hold the model at the document root and refuse
> that list.

Under vanilla, `kcmd`'s deployment, binding and inheritance additions ride in a
`custom_extensions` block an Ossie-only tool ignores (see
[§6](#6-the-extension-mechanism)), so those never fork the document; `abstract`,
`actions`, `constraints` and the `entities` spelling have no vanilla form and
exist only under `0.2.0.dev0/google`. The extended `0.2.0.dev0/google` profile
trades that wire compatibility for readable native keys; it is `kcmd`'s own
surface, converted to or from vanilla by choosing the `version`.

**How to read this document.** This is a *delta* against the Ossie spec. It does
not restate constructs `kcmd` adopts unchanged — for those, the Ossie spec is
authoritative. This document covers only what is `kcmd`'s to state:

1. where `kcmd` is **stricter** than Ossie — narrowings ([§4](#4-narrowings-and-relaxations)),
2. where `kcmd` is **looser** than Ossie — relaxations ([§4](#4-narrowings-and-relaxations)),
3. what `kcmd` **adds** beyond Ossie — extensions ([§5](#5-extensions)), and
4. how those additions stay Ossie-compatible ([§6](#6-the-extension-mechanism)).

If a construct is not mentioned here, `kcmd` supports it as Ossie `0.2.0.dev0`
defines it.

**Conformance keywords.** MUST, MUST NOT, SHOULD, and MAY are used per
[RFC 2119](https://www.rfc-editor.org/rfc/rfc2119). A rule marked MUST is enforced
at load or validation time; the exact operational effect (hard error, skip with a
warning) is in [Reference → Validation](reference.md#validation).

**Version handling.** `version` is **required** and lives at the top of the
document (not inside a model). It MUST be one of two values: `0.2.0.dev0` (vanilla
Ossie) or `0.2.0.dev0/google` (the extended profile). A missing or unrecognized
`version` is a **hard load error**, not a warning — the value selects which
extension surface is legal ([§6](#6-the-extension-mechanism)), so it cannot be
guessed. `kcmd`'s own tools (pull, the OWL importer) emit `0.2.0.dev0/google`;
hand-authored portable models SHOULD use vanilla `0.2.0.dev0`.

**Baseline.** The Ossie classifications in [§3](#3-conformance-summary) are
reconciled against the Ossie `0.2.0.dev0` core JSON Schema, a copy of which is
vendored in this repository at
`tests/libts/semantic/fixtures/ossie/osi-schema.json` (copied unmodified from
`apache/ossie`). That schema, not `kcmd`'s parser, is the authority for what Ossie
defines; the parser is the authority only for what `kcmd` accepts.

## 2. Document shape

A model document is a YAML file with a top-level `semantic_model` list.

```yaml
version: "0.2.0.dev0"          # required; selects the extension surface (§1)
semantic_model:                # one or more models; kcmd deploys exactly one per entry group (§4)
  - name: sales
    datasets: [ … ]            # one or more; the entities (§2.1). Spelled `entities:` under /google (§5)
    relationships: [ … ]       # optional (§2.2)
    metrics: [ … ]             # optional (§2.3)
    actions: [ … ]             # optional; /google only (§5)
    constraints: [ … ]         # optional; /google only (§5)
    description: "…"           # optional
    ai_context: { … }          # optional (§2.4)
    custom_extensions: [ … ]   # optional (§6); a GOOGLE block is vanilla only
    deployments: [ … ]         # /google only (§5, §7); vanilla carries it in a GOOGLE block
```

A document MUST contain at least one model, and each model MUST contain at least
one dataset. Every named object (dataset, field, relationship, metric,
action, constraint) MUST have a name unique within its scope. A duplicate name is
a **hard load error** (agreed with Dmitri), because nothing reading the model can
tell two objects of the same name apart.

Objects are **closed**: an unknown sibling key inside a validated object is a
**hard error**, not silently dropped (agreed with Dmitri). This is what makes the
version gate bite: a native key under vanilla is an unknown key for that version
and is rejected ([§6](#6-the-extension-mechanism)). Setting both `entities` and
`datasets` is likewise an error ([§5](#5-extensions)).

The remaining subsections define each object. Names throughout are **logical
business vocabulary** — `order_id`, `placed_by` — never physical column names; the
physical binding is a separate concern ([§7](#7-the-binding-layer)).

### 2.1. Dataset (entity)

A dataset is one concept in the business.

| Key | Type | Rule |
|---|---|---|
| `name` | string | required |
| `fields` | list of [field](#211-field) | the concept's attributes |
| `primary_key` | list of strings | the physical column(s) that identify a row |
| `unique_keys` | list of lists of strings | additional unique column-sets |
| `extends` | list of strings | supertype dataset names — extension ([§2.1.2](#212-inheritance-extends), [§5](#5-extensions)) |
| `abstract` | boolean | a concept with no table — extension ([§5](#5-extensions)) |
| `defined` | string or `{expression, description?}` | a subset of its single parent picked out by a condition — extension ([§5](#5-extensions)) |
| `grain` | string | free text: what one row stands for — extension ([§5](#5-extensions)) |
| `history` | `{versioned, current_flag?, valid_from?, valid_to?}` | row versioning (SCD-2 style); the three optional keys name fields — extension ([§5](#5-extensions)) |
| `members` | list of `{code, label?, synonyms?, definition?, order?, iri?}` | **proposed**: a vocabulary — the concept's rows are these members — extension ([§5](#5-extensions)) |
| `source` | string | physical table URI; Ossie-native, relaxed to optional ([§7.1](#71-table-sources), [§4](#4-narrowings-and-relaxations)) |
| `description` | string | |
| `ai_context` | [ai_context](#24-ai_context) | |
| `custom_extensions` | list | [§6](#6-the-extension-mechanism) |

An abstract dataset MUST NOT declare a `source`; a non-abstract dataset in a model
bound for a graph MUST declare one (see [§4](#4-narrowings-and-relaxations) and
[§7](#7-the-binding-layer)). A defined dataset MUST NOT declare a `source`,
`primary_key` or `unique_keys`. A vocabulary (a dataset with `members`,
proposed) MAY omit `source` and `primary_key`: a BigQuery push generates its
table from the members and keys it by the code ([§5](#5-extensions)).

#### 2.1.1. Field

| Key | Type | Rule |
|---|---|---|
| `name` | string | required |
| `datatype` | enum | one of the closed vocabulary below |
| `expression` | [expression](#25-expressions) | physical-column binding; a field with none is *unbound* (binding — [§7](#7-the-binding-layer)) |
| `label` | string | human display label |
| `dimension` | object | `{ is_time: boolean }` |
| `unit` | string | unit of measure (`USD`, `hours`, `percent`) — extension ([§5](#5-extensions)) |
| `scale` | number | multiplier from stored to real value, `> 0` (`1000` = stored in thousands) — extension ([§5](#5-extensions)) |
| `description` | string | |
| `ai_context` | [ai_context](#24-ai_context) | |
| `custom_extensions` | list | [§6](#6-the-extension-mechanism) |

`datatype` is a closed, **case-sensitive** vocabulary:

```
String  Integer  Decimal  Float  Boolean  Date  Time  DateTime  DateTimeTz  Opaque
```

The Google flavor also accepts a datatype in any letter case. `kcmd import`
keeps that spelling in a Google-flavor file, and `kcmd pull` writes the
canonical one.

`Date`, `Time`, `DateTime`, and `DateTimeTz` are the temporal subset (they default
`dimension.is_time`). A value outside this set is not authorable.
`datatype: Opaque` means the same as no `datatype`, and pull returns such a field
with none.

A field's `expression` is its binding; a field with no `expression` is **unbound**
(no column under this binding). There is no separate `unbound` flag — absence is
the signal. See [§7](#7-the-binding-layer).

#### 2.1.2. Inheritance (`extends`)

`extends` is a `kcmd` **extension** — Ossie `0.2.0.dev0` has no inheritance
construct ([§5](#5-extensions)). A dataset MAY declare `extends: [Parent, …]`,
naming one or more supertype datasets by name. This section covers **entity**
inheritance; a relationship's own `extends` is a separate extension
([§5](#5-extensions)). A supertype that has no table of its own
MUST be marked `abstract: true` (also an extension).

The format rule is only that supertypes are named datasets in the same model. An
`extends` that names a dataset not defined in the model is a **hard error** (a typo
must not silently drop inheritance — agreed with Dmitri). A cycle in `extends` is
an error. A diamond flattens, with each ancestor contributing once. A field
declared or rebound by two supertypes that do not extend each other is an error,
because nothing says which one wins. A subtype MAY redeclare an inherited field
only to bind it, with an `expression` and nothing else; the definition comes
from the ancestor that declares it. A concrete subtype MUST rebind each
inherited field whose ancestor's expression reads a column, because that column
belongs to the ancestor's table. This holds in each named profile, and in the
model file when it gives the subtype a source.
A relationship endpoint and a metric's entity MUST be a concrete
leaf: not abstract, and not extended by another dataset (a defined entity,
which lowers to a boolean property on its base, does not count). An abstract
relationship is exempt: it produces no edge table ([§5](#5-extensions)).
How the hierarchy is *lowered* into each store (labels, field flattening) and the
downstream limits (e.g. a supertype whose label is shared across subtype tables
cannot carry a measure) are operational — see
[Reference → Class hierarchies](reference.md#class-hierarchies-extends--labels)
and [Modeling class hierarchies](inheritance.md).

### 2.2. Relationship

A relationship is a directed edge between two datasets.

| Key | Type | Rule |
|---|---|---|
| `name` | string | required |
| `from` | string | required; a declared dataset name |
| `to` | string | required; a declared dataset name |
| `from_columns` | list of strings | join key on `from` |
| `to_columns` | list of strings | join key on `to` |
| `extends` | list of strings | parent relationship names — extension ([§5](#5-extensions)) |
| `abstract` | boolean | a label with no edge table — extension ([§5](#5-extensions)) |
| `inverse` | string | `/google` only ([§5](#5-extensions)); the name of this edge read backwards |
| `via` | list of strings | **proposed**: a derived relationship — the chain of relationships it composes, `^name` walked backwards — extension ([§5](#5-extensions)) |
| `filter` | string | **proposed**: a boolean SQL condition over the chain's `Entity.field`s, read only with `via` — extension ([§5](#5-extensions)) |
| `description` | string | |
| `ai_context` | [ai_context](#24-ai_context) | |
| `custom_extensions` | list | [§6](#6-the-extension-mechanism) |

`from_columns` and `to_columns` are the edge's join keys. They MUST be given
together (a bound edge) or both omitted (a logical edge); one without the other is
rejected. When both are given they MUST have equal length. `from` and `to` MUST
name datasets declared in the same model. `to_columns` MUST contain every column
of a primary or unique key of the `to` dataset; a superset of a key counts.
An edge is N:1 or 1:1 only when its join columns cover a key, so join columns
that cover no key are rejected on every push, a catalog-only push included.
Each binding of the relationship may cover a different key. A binding that a
BigQuery graph deploys is narrower: its `to_columns` MUST name exactly the
`primary_key` columns of the `to` dataset, in any order, and not a unique key
or a superset of the primary key
([§4.1](#41-narrowings-stricter-than-ossie)). An abstract relationship MUST
NOT declare join columns. Nor may a derived relationship (one with `via`,
proposed), which MUST NOT be `abstract` either: its pairs are whatever its
chain reaches ([§5](#5-extensions)). A relationship MUST join two different
datasets (except a self-referential hierarchy such as `reportsTo`), and two
datasets MUST NOT have relationships in both directions unless represented via
`inverse`.

`inverse` names the same edge traversed `to` → `from` (OWL `owl:inverseOf`). It is
not a second relationship: it has no columns, description, or `ai_context` of its
own. It MUST differ from the relationship's own `name`, and — because a graph
deploy emits it as an edge label — MUST NOT equal (case-insensitively) any
dataset name, relationship name, or other inverse in the model.

Ossie **requires** both join-column lists; allowing both to be omitted — a
logical edge with no join keys — is a `kcmd` **relaxation** ([§4](#4-narrowings-and-relaxations))
that lets a relationship be governed before it is bound. A graph deploy still
requires them (see [§4](#4-narrowings-and-relaxations)). Like `source` and a field's
`expression`, join columns are a binding: a profile may supply or override them,
and a named profile states them itself ([§7](#7-the-binding-layer)).

> **Many-to-many is not authorable.** A bridge-table (M:N) relationship has
> **no YAML syntax** in `0.2.0.dev0` and may be added in a later version of
> the format. Direct-FK relationships (N:1 and 1:1) are the authorable forms.

### 2.3. Metric

A metric is a computation over the model's fields.

| Key | Type | Rule |
|---|---|---|
| `name` | string | required |
| `expression` | [expression](#25-expressions) | **required** |
| `datatype` | enum | the [field datatype vocabulary](#211-field) |
| `description` | string | |
| `ai_context` | [ai_context](#24-ai_context) | |
| `custom_extensions` | list | [§6](#6-the-extension-mechanism) |

A metric names no dataset directly; the dataset it belongs to is **derived** from
the entities its expression references. This is why a metric bound for a BigQuery
graph MUST reduce to a single entity ([§4](#4-narrowings-and-relaxations)). A metric is SQL over
fields; there is no native metric-composition (metric-of-metrics) construct.

### 2.4. `ai_context`

`ai_context` MAY appear on the model, a dataset, a field, a relationship, and a
metric. It is either a bare string (shorthand for instructions) or an object:

```yaml
ai_context:
  instructions: "…"        # guidance for agents
  synonyms: [ "…", "…" ]   # alternate names
  examples: [ … ]          # illustrative values / usages
```

There is no top-level `synonyms` key on any object; synonyms are always
`ai_context.synonyms`. `instructions`, `synonyms`, and `examples` are all
Ossie-native. Each `examples` item MUST be a string, as in Ossie; any other item
is a load error. Which parts of `ai_context` reach
which destination is in [What push and pull preserve](fidelity.md).

### 2.5. Expressions

A field or metric `expression` is either the explicit per-dialect form or, where
allowed, a bare SQL string:

```yaml
expression: SUM(orders.net_amount)        # shorthand: normalizes to ANSI_SQL

expression:                               # explicit per-dialect
  dialects:
    - { dialect: BIGQUERY, expression: "SUM(orders.net_amount)" }
    - { dialect: ANSI_SQL, expression: "SUM(orders.net_amount)" }
```

In a **model file**, the bare-string shorthand is accepted only under
`0.2.0.dev0/google` (a vanilla `0.2.0.dev0` model file MUST use the `dialects`
object form). In a **profile binding** (either a sibling
`<model>.profile.<name>.yaml` file or a profile inside a vanilla model's
`GOOGLE` `custom_extensions` block), a field's `expression` MAY be written as a
bare string (a column name or SQL computation) or as a `dialects` list in either
flavor. In both places, the bare-string shorthand normalizes to a single
`ANSI_SQL` entry. `ANSI_SQL` is the portable fallback. An `expression`
references logical fields as `entity.field`; the qualifiers are what let a
metric's entity be derived ([§2.3](#23-metric)).

Ossie `0.2.0.dev0` with a `semantic_model` list closes `dialect` to an enum:
`ANSI_SQL`, `SNOWFLAKE`, `MDX`, `TABLEAU`, `DATABRICKS`, `MAQL`, `BIGQUERY`,
`SIGMA`, `THOUGHTSPOT` and `DAX`. Ossie `0.3.0.dev0` accepts any dialect
string, so a `0.3.0.dev0` file may carry a dialect `kcmd` does not accept. In
both flavors, `kcmd` accepts exact-case SQL dialects from the ten-dialect set
`ANSI_SQL`, `BIGQUERY`, `SPANNER`, `MYSQL`, `POSTGRES`, `ALLOYDB`, `SNOWFLAKE`,
`DATABRICKS`, `SQLSERVER` and `OSSIE_SQL_2026`, and rejects `MDX`, `TABLEAU`,
`MAQL`, `THOUGHTSPOT`, and any other name at load time. `SQLSERVER` text is
read as T-SQL. `OSSIE_SQL_2026` is the SQL Apache Ossie `0.3.0.dev0` writes
`sql` in, and `kcmd` reads it by Ossie's expression grammar.

## 3. Conformance summary

Every construct, at a glance, measured against **Ossie `0.2.0.dev0`** — the
vanilla baseline (see [§1](#1-status-and-baseline)). The **OSI** column is what
that baseline defines, where a `—` means Ossie does not define the construct at
all. The **Google extension** column is how this profile differs: *same* (adopted
unchanged), *optional* (a relaxation, [§4](#4-narrowings-and-relaxations)),
*stricter* (a narrowing, [§4](#4-narrowings-and-relaxations)), *added* (an
extension, [§5](#5-extensions)), or *rejected* / *not authorable* (excluded).
**Why / where** gives the reason and the section with the detail.

| Feature | OSI (`0.2.0.dev0`) | Google extension | Why / where |
|---|---|---|---|
| `semantic_model`, `name`, `description` | defined | same | [§2](#2-document-shape) |
| `datasets` | defined | same | [§2.1](#21-dataset-entity) |
| `entities` (alias for `datasets`) | — | added (alias) | readability; sugar, `/google` only · [§5](#5-extensions) |
| field `name`, `label`, `dimension` (`is_time`) | defined | same | [§2.1.1](#211-field) |
| `datatype` + vocabulary | closed enum | same (identical set) | [§2.1.1](#211-field) |
| `primary_key`, `unique_keys` | defined | same; graph-bound stricter | a graph node is keyed by `primary_key`, and a BigQuery edge joins on it · [§2.1](#21-dataset-entity), [§4.1](#41-narrowings-stricter-than-ossie) |
| `extends` | — | added | class inheritance; `/google` only · [§2.1.2](#212-inheritance-extends), [§5](#5-extensions) |
| `abstract` | — | added | supertype with no table; `/google` only · [§5](#5-extensions) |
| `defined` | — | added | defined (virtual) entity: a parent's rows picked out by a condition (OWL defined class); `/google` only · [§5](#5-extensions) |
| field `unit`, `scale`; dataset `grain`, `history` | — | added | units of measure, row grain, row versioning; `/google` only · [§5](#5-extensions) |
| dataset `members` (proposed) | — | added | a vocabulary: a closed list of coded members (OWL enumeration / named individuals); `/google` only · [§5](#5-extensions) |
| relationship `name`, `from`, `to` | defined | same | [§2.2](#22-relationship) |
| relationship `from_columns` / `to_columns` | required | optional | model before binding; none = logical edge · [§4.2](#42-relaxations-looser-than-ossie) |
| relationship `extends`, `abstract` | — | added | relationship inheritance (shared edge labels); `/google` only · [§5](#5-extensions) |
| relationship `inverse` | — | added | the edge read backwards (`owl:inverseOf`); `/google` only · [§2.2](#22-relationship), [§5](#5-extensions) |
| relationship `via`, `filter` (proposed) | — | added | a derived relationship: the composition of a chain of relationships (`owl:propertyChainAxiom`); `/google` only · [§2.2](#22-relationship), [§5](#5-extensions) |
| relationship M:N | — | not authorable (reserved) | no M:N syntax yet · [§2.2](#22-relationship) |
| `metrics`, metric `expression` | required | same; graph-bound stricter | a graph measure binds one node and reads fields only inside aggregates · [§4.1](#41-narrowings-stricter-than-ossie) |
| `expression.dialects` | closed enum | stricter; adds names | accepts 10 SQL dialects and rejects non-SQL dialects · [§2.5](#25-expressions), [§4.1](#41-narrowings-stricter-than-ossie), [§4.2](#42-relaxations-looser-than-ossie) |
| `actions` | — | added | write operations declared over the ontology; `/google` only · [§5](#5-extensions) |
| `constraints` | — | added | named invariants over the ontology; `/google` only · [§5](#5-extensions) |
| `glossary` | — | added | business terms (definitions, synonyms, links to model elements), published as a Knowledge Catalog Business Glossary; `/google` only · [§5](#5-extensions), [glossary.md](glossary.md) |
| field `expression` (column binding) | required (`dialects` object) | optional; bare-string sugar in `/google` and profiles | model before binding; each named profile binds or excludes it · [§2.5](#25-expressions), [§4.2](#42-relaxations-looser-than-ossie), [§7](#7-the-binding-layer) |
| `source` (table binding) | required | optional | logical-only models; graph deploy still needs it · [§4.2](#42-relaxations-looser-than-ossie), [§7.1](#71-table-sources) |
| `ai_context` (`instructions`, `synonyms`, `examples`) | `examples` are strings | same | [§2.4](#24-ai_context) |
| `custom_extensions` (`vendor_name`, `data`) | the extension carrier | same for other vendors; a `GOOGLE` block is rejected | another vendor's block is carried verbatim; `/google` writes `kcmd`'s additions as native keys · [§6](#6-the-extension-mechanism) |
| `deployments` | — | added | OSI omits deployment; vanilla carries it in `custom_extensions` · [§5](#5-extensions), [§7.2](#72-deployments-and-deployment-targets) |
| binding profiles | — | added | one model, many stores · [§7.3](#73-binding-profiles) |
| multiple models per document | a list (many) | exactly one | entry group = model's identity · [§4.1](#41-narrowings-stricter-than-ossie) |

## 4. Narrowings and relaxations

This profile diverges from Ossie in two directions. **Narrowings** are where it is
stricter — rules that can reject an otherwise-valid Ossie document at deploy time.
**Relaxations** are where it is looser — fields Ossie requires that this profile
makes optional, so a relaxed model is not a valid Ossie document until those
fields are supplied. Both are the reason the reverse compatibility direction in
[§1](#1-status-and-baseline) is conditional.

### 4.1. Narrowings (stricter than Ossie)

Each rule and its reason:

- **Distinct deployment names and targets per model.** Each entry in `deployments`
  MUST have a unique `name` (ignoring ASCII case) and a distinct `target`
  resource name ([§7.2](#72-deployments-and-deployment-targets)). *Why:* two
  deployments targeting the same graph or database would overwrite each other on
  push. (A catalog-only push needs no deployments at all.)

- **Exactly one model per entry group.** A push MUST deploy exactly one model to a
  Knowledge Catalog entry group, and a pull expects exactly one. *Why:* the entry
  group is the model's identity in the catalog; more than one anchor is ambiguous.

- **A graph-bound metric MUST resolve to a single entity.** For a BigQuery target,
  every metric's expression MUST reference exactly one entity, so the metric can
  attach to one node table. *Why:* a graph measure binds to a single element.
  Spanner imposes no such rule (it has no measures). A metric that resolves to no
  entity or spans several is rejected at push.

- **A graph-bound metric MUST read every field inside a supported aggregate.**
  For a BigQuery target, a metric becomes one `MEASURE`. Each aggregate in it
  MUST be `SUM`, `AVG`, `COUNT`, `MIN` or `MAX` over one operand, with at most
  `DISTINCT` or `ALL`, and every field it reads MUST sit inside one of them.
  `COUNT(*)` on a keyed node also passes. Arithmetic, `CASE`, `IF`,
  `SAFE_DIVIDE` and other scalar functions, and literals, may combine the
  aggregates, as in `SUM(orders.amount) / COUNT(orders.order_id)`. A function
  around the aggregates MUST be a BigQuery built-in function whose name has no
  dot, or one with the `SAFE.` prefix; a user-defined function may appear only
  inside an aggregate's operand. No aggregate may hold another, and the metric
  may hold no window or subquery. A metric that breaks this cannot become a
  `MEASURE`, and the push is rejected (see
  [Validation](reference.md#validation)). *Why:* BigQuery allows only these five
  aggregates in a measure, and a measure aggregates the rows of one node table,
  so a field outside an aggregate has no single value. BigQuery accepts a
  measure that calls a user-defined function outside its aggregates, but cannot
  query it.

- **A graph-bound field or metric MUST name the project of a user-defined
  function it calls.** For a BigQuery target, a field, or an aggregate's operand
  in a metric, that calls a user-defined function MUST write the function with
  its project, as in `` `my-project.ds.f`(amount) ``, not `ds.f(amount)`. A
  name that starts with one of BigQuery's function namespaces, such as
  `NET.HOST`, counts as built-in. A push that breaks this is rejected when kcmd
  can read the SQL. *Why:* each becomes a property of the graph. BigQuery
  creates a graph whose property calls `ds.f`, but every query on the graph
  then fails with "Function not found: ds.f".

- **A graph-bound relationship MUST have its join columns bound.** For any graph
  target, every non-abstract, non-derived relationship MUST supply both
  `from_columns` and `to_columns` before deploy. *Why:* the edge table needs both keys.

- **A graph-bound concrete leaf dataset MUST declare a `primary_key`.** For a
  BigQuery or Spanner target, every concrete leaf dataset (non-abstract, and
  not extended by another dataset) MUST have a `primary_key` under the binding
  the deployment uses: the model file's own, or the named profile's. *Why:* a
  graph node table is keyed by the dataset's `primary_key`, and `unique_keys`
  do not stand in for it. A model with no deployments, an AlloyDB deployment,
  and a supertype extended by another dataset need none. A supertype forms no
  node table, abstract or not, so its label rides on its subtypes whether or
  not it declares a `primary_key`.

- **A BigQuery graph-bound relationship MUST join on its target's primary key.**
  For a BigQuery target, a relationship's `to_columns` MUST name
  exactly the `primary_key` columns of the `to` dataset, in any order: not a
  unique key, and not a superset of the primary key. *Why:* BigQuery accepts the
  DDL, but treats an edge as ambiguous when querying measures unless it joins on
  its destination node's `primary_key` columns alone (whereas Spanner Graph
  executes joins onto a unique key or extra columns).

- **Unknown keys are rejected.** Every object is validated closed: an unrecognized
  sibling key is a hard load error, not silently dropped. Combined with the version
  gate, this is how a native key under vanilla is caught. A `GOOGLE`
  `custom_extensions` block is rejected under `/google`, and on a field under
  vanilla ([§6](#6-the-extension-mechanism)).

- **Duplicate names are rejected.** A dataset, field, relationship, or metric name
  repeated within its scope is a hard load error; the generated element would be
  ambiguous.

- **An unknown supertype is rejected.** An `extends` that names a dataset not in the
  model is a hard load error (see [§2.1.2](#212-inheritance-extends)).

- **A metric belongs to a concrete leaf.** A metric whose entity is abstract, or
  extended by another non-defined entity, is rejected on every push.

- **A relationship joins two different datasets in one direction.** A
  relationship from a dataset to itself is rejected, and so are relationships
  in both directions between two datasets ([§2.2](#22-relationship)).

- **Only SQL dialects are accepted.** An expression entry whose `dialect` is
  `MDX`, `TABLEAU`, `MAQL` or `THOUGHTSPOT` is a hard load error
  ([§2.5](#25-expressions)). *Why:* `kcmd` reads every accepted dialect as
  SQL, and it has no reader for text in those languages. It reads
  `OSSIE_SQL_2026` by Ossie's expression grammar and the other dialects with
  its SQL parser.

A diamond in a class hierarchy is allowed when both paths reach one
declaration: the resolver keeps that field once. A cycle in `extends` is
rejected, and so is a field that two ancestors which do not extend each other
both declare or both rebind. See [§2.1.2](#212-inheritance-extends).

### 4.2. Relaxations (looser than Ossie)

This profile relaxes Ossie in two kinds, for two different reasons.

**Binding fields made optional — to model before binding.** Ossie marks these
required; `kcmd` accepts them as optional so a model can be governed before it is
bound (a purely *logical* model). At graph deploy a non-abstract dataset must
still declare a `source` — the corresponding narrowing in
[§4.1](#41-narrowings-stricter-than-ossie). An omitted field `expression` or
relationship join column is not an error: the field is unbound, and each named
profile binds it or names it in `fields_exclude`. A relationship with no join
columns is a logical edge. A graph deployment that uses the model's own bindings
needs every field of a concrete leaf dataset bound. A BigQuery or Spanner graph
deployment also needs a `primary_key` on every concrete leaf dataset, and a
BigQuery deployment needs each relationship's `to_columns` to name exactly its
target's `primary_key` columns, under the binding it uses
([§4.1](#41-narrowings-stricter-than-ossie)).

- **`source` on a dataset** — required in Ossie; optional in `kcmd`. A non-abstract
  dataset bound for a graph MUST still declare one.
- **`expression` on a field** — required in Ossie; optional in `kcmd`. A field
  with no `expression` is unbound; supply the column in a binding profile to
  bind it.
- **`from_columns` / `to_columns` on a relationship** — both required in Ossie;
  `kcmd` allows both omitted (a logical edge).

These three relaxations hold only under `0.2.0.dev0/google`. A vanilla
`0.2.0.dev0` document binds every `source`, field `expression` and join
column, as Ossie requires.

**Dialect names added for Google Cloud databases.** Ossie's `dialect` enum has
no name for Spanner, AlloyDB or the Cloud SQL engines. `kcmd` adds those five
SQL dialects to the enum in both versions ([§2.5](#25-expressions)). A vanilla
document that uses one of the five added dialects is not a valid Ossie
`0.2.0.dev0` document. `OSSIE_SQL_2026` is Ossie's own portable SQL dialect,
and `kcmd` accepts it in both versions. An Apache Ossie `0.3.0.dev0` file
writes its `sql` in it. In addition, `0.2.0.dev0/google` model files and all
profile bindings accept a plain-string `expression:` shorthand, which
normalizes to a single `ANSI_SQL` entry.

The operational form of every rule in this section (hard error vs.
skip-with-warning, and the exact message) is in
[Reference → Validation](reference.md#validation).

## 5. Extensions

Constructs `kcmd` adds beyond Ossie. Each is carried so an Ossie-only tool still
reads the document ([§6](#6-the-extension-mechanism)).

- **`entities` as an alias for `datasets` (extended profile only).** Under
  `0.2.0.dev0/google` a model MAY spell its datasets `entities:` instead of
  `datasets:`; setting both is an error. Pure sugar — identical meaning. Under
  vanilla Ossie the key is not accepted; use `datasets`. `kcmd`'s pull always emits
  `entities`.

- **`extends` on a dataset.** Class inheritance — a subtype names its supertype
  datasets. Ossie `0.2.0.dev0` has no inheritance construct, so `extends` is a
  native key only under `0.2.0.dev0/google`. A vanilla document writes it in a
  `GOOGLE` block on the dataset ([§6](#6-the-extension-mechanism)). See
  [§2.1.2](#212-inheritance-extends).

- **`abstract: true` on a dataset (extended profile only).** Marks a concept with
  no physical table (typically an `extends` supertype). An abstract dataset produces
  no node table and MUST NOT declare a `source`, keys or field expressions.
  Accepted only under
  `0.2.0.dev0/google`.

- **`defined` on a dataset (extended profile only).** A defined (virtual) entity:
  a subset of its single `extends` parent picked out by a boolean SQL condition
  over field names (`defined: "salesStage = '5_won'"`, or `{expression,
  description?}`). It has no `source`, keys or fields of its own; a graph push
  lowers it to a boolean property `is<Name>` on its base. See [Defined
  entities](inheritance.md#defined-entities-a-subtype-picked-out-by-a-condition).

- **Units, grain and history (extended profile only).** A field MAY declare
  `unit` (free text: `USD`, `hours`, a QUDT unit name) and `scale` (a positive
  multiplier from the stored value to the real one: `scale: 1000` means a
  stored `1` is `1000` units). A dataset MAY declare `grain` (free text: what one
  row stands for) and `history: {versioned, current_flag?, valid_from?,
  valid_to?}`, whose optional keys name fields of the dataset (own or
  inherited). `scale <= 0` is a load error; a history key naming no field is a
  load warning and a push error; a `current_flag` whose known type is not
  `Boolean`, or a `valid_from`/`valid_to` that is not temporal, is a warning.
  These keys change no generated SQL: the node table stays the all-versions
  table. They travel as description trailers (`Unit: USD (x1000).`,
  `Grain: …`, `History: versioned; current rows where isCurrent.`) on BigQuery
  graph elements and Knowledge Catalog entries — a pull reads the trailers back
  — and as native keys in OSI output.

- **Vocabularies: `members` on a dataset (extended profile only; proposed).**
  A dataset MAY list its rows as `members`, which makes it a *vocabulary*: a
  closed list of coded values (an order-status list, a lifecycle-stage list,
  the named individuals of an OWL enumeration). A member is `{code, label?,
  synonyms?, definition?, order?, iri?}`: `code` is required and unique within
  the dataset compared case-insensitively, and `order` is an integer sort
  position. `members: []` declares an empty vocabulary. `members` on an
  abstract or defined dataset, or a repeated code, is a load error. A
  vocabulary MAY omit `source` and `primary_key`.

  ```yaml
  entities:
    - name: OrderStatus
      primary_key: [statusCode]
      fields:
        - {name: statusCode, datatype: String}
        - {name: label, datatype: String}
        - {name: sortOrder, datatype: Integer}
      members:
        - {code: OPEN, label: Open, order: 1}
        - {code: SHIPPED, label: Shipped, order: 2, definition: Left the warehouse.}
        - {code: VOID, label: Cancelled, order: 3, synonyms: [voided]}
  ```

  *BigQuery.* A push generates the vocabulary's table when the dataset has no
  `source`, or when its source points to `vocab_<snake_case(name)>` in the
  graph's own project and dataset; kcmd then owns that view and re-creates it
  on every push. It is one `CREATE OR REPLACE VIEW` per vocabulary, run before
  the graph DDL, created in the graph's dataset, with the fixed columns
  `code STRING`, `label STRING` (the code when a member has no label),
  `sort_order INT64`, `definition STRING` and `iri STRING`:

  ```sql
  SELECT * FROM UNNEST([
    STRUCT('OPEN' AS code, 'Open' AS label, 1 AS sort_order, CAST(NULL AS STRING) AS definition, CAST(NULL AS STRING) AS iri),
    ...])
  ```

  The node table reads the view. A field left unbound binds by name: a single
  key field reads `code`, and a field whose snake-case name is a view column
  reads it (`sortOrder` reads `sort_order`, and so does `order`). A vocabulary
  with no key is keyed by a `code` field, added when no field reads `code`; one
  with no fields exposes all five columns. A vocabulary whose source names any
  other table keeps that table, and its members are then documentation only:
  kcmd never replaces a table or view outside the target graph dataset. A
  foreign-key relationship into a vocabulary matches the code
  **case-insensitively**, the lowering choice a defined entity already makes
  for code comparisons. A graph edge joins on column equality, so the edge is
  backed by a generated view `edge_<snake_case(relationship)>` pairing each
  source row with the member whose code matches (`LOWER(fk) = LOWER(code)`; a
  non-text foreign key is cast to `STRING` first). *Spanner Graph* has no
  generated views, so a vocabulary with no source is a push error there.
  *Knowledge Catalog:* the members ride the entity description as its last
  paragraph (`Members: "OPEN" — "Open"; "SHIPPED" — "Shipped"; "VOID" —
  "Cancelled".`), and a pull reads them back (codes and labels only). OSI output
  carries `members` natively. Publishing members as Business Glossary terms is
  a follow-up.

- **Derived relationships: `via` and `filter` on a relationship (extended
  profile only; proposed).** A relationship MAY declare `via: [step, step, …]`
  with at least two steps. It is then the composition of those relationships
  walked in order, which is OWL's `owl:propertyChainAxiom`. A step names a
  relationship, or `^name` to walk one backwards (SPARQL's inverse path). A
  relationship's declared `inverse` name also works as a backwards step. A
  step that is itself derived is expanded in place. The optional `filter` is a
  boolean SQL condition over `Entity.field` references to entities on the
  chain, and it keeps only the pairs whose path satisfies it.

  ```yaml
  relationships:
    - {name: memberOf, from: Membership, to: Customer, from_columns: [customerId], to_columns: [customerId]}
    - {name: inClub, from: Membership, to: Club, from_columns: [clubId], to_columns: [clubId]}
    - name: belongsTo              # Customer -> Membership -> Club
      from: Customer
      to: Club
      via: [^memberOf, inClub]
      filter: Membership.status = 'active'
  ```

  These are load errors:
  - a derived relationship that declares join columns or is `abstract`;
  - a step that names the relationship itself.

  These are load warnings:
  - an unknown, abstract or cyclic step;
  - consecutive steps that do not meet at the same entity (or a subtype or
    supertype of it);
  - a `from` or `to` that does not match the chain's ends;
  - a `filter` without `via`, which is ignored.

  *BigQuery.* A push generates a view `edge_<snake_case(name)>` that follows
  the chain and selects the distinct pairs of source key and destination key
  (`source_<column>`, `target_<column>`); the edge table reads that view. It
  is created before the graph, after the vocabulary views. A hop into a
  vocabulary matches codes case-insensitively. Some chains cannot be
  materialized, and the edge is then omitted with a warning:
  - a step through a junction (M:N) or a logical, column-less edge;
  - an endpoint with no table;
  - a step that is itself derived with a `filter` of its own.

  *Spanner Graph:* a push error. *Knowledge Catalog:* a schema join pairing the
  two endpoints' keys, whose description ends with `Derived via: ^memberOf,
  inClub.` (and `Derived filter: …`), read back on pull. OSI output carries
  `via` and `filter` natively.

- **The `Regime:` note (proposed; read only by `kcmd profile`).** A line
  starting `Regime:` in a field's `description` or `ai_context.instructions`
  declares a known change of scale or meaning over time (`Regime: recorded in
  cents until 2020-12, in dollars since 2021-01.`). On a dataset, the line
  covers the fields it names, or every field when it names none. It is a
  text convention, not a key, so it is valid under vanilla Ossie and
  `0.2.0.dev0/google` alike, and it changes no generated SQL and no entry.
  `kcmd profile` reports a scale break that a regime explains as verified
  rather than contradicted. See [Declaring a
  regime](profiling.md#declaring-a-regime-the-regime-note-proposed).

- **`glossary` on a model (extended profile only).** The model's business
  glossary: `{id?, display_name?, description?, categories?, terms?}`. A
  category is `{id, display_name?, description?, parent?}` (nesting up to 3
  levels); a term is `{id, display_name?, definition?, category?, synonyms?,
  related?, formula?, defines?, source?}`, where each `defines` item is exactly
  one of `{entity: Name}`, `{field: Entity.field}` (inherited fields count) or
  `{metric: name}`. Ids use lowercase letters, digits and hyphens (the
  Dataplex resource-id rule); the glossary id defaults to `<model>-glossary`.
  Duplicate ids and unresolved `category` / `parent` / `related` / `defines`
  are load warnings and push errors (an unresolved `defines` is only a warning
  when a binding profile pruned fields). The glossary changes no generated
  SQL and no semantic entry: `kcmd glossary push` publishes it as a Knowledge
  Catalog Business Glossary with `related` and `definition` entry links, and
  OSI output carries it as a native key. See [Business glossary](glossary.md).

- **`extends` and `abstract` on a relationship (extended profile only).**
  Relationship inheritance: a relationship MAY name parent relationships in
  `extends` (a list; transitive; a dangling parent or a cycle is warned on load,
  and a dangling parent is rejected at graph push). A sub-relationship's `from`
  and `to` SHOULD be its parent's or subtypes of them (warned otherwise). An
  `abstract: true` relationship keeps `from`/`to`, MUST NOT declare join
  columns, and produces no edge table; each concrete descendant's edge table
  carries the ancestor as an extra, property-less label. Its `from` and `to` MAY
  be abstract datasets or supertypes: the concrete-leaf rule
  ([§2.1.2](#212-inheritance-extends)) exempts it. Accepted only under
  `0.2.0.dev0/google`. See [Reference → Relationship
  hierarchies](reference.md#relationship-hierarchies).

- **`inverse` on a relationship (extended profile only).** Names the edge read
  backwards (`to` → `from`), the native home of OWL `owl:inverseOf`. A BigQuery
  or Spanner Graph deploy emits it as a second edge table over the same backing
  table with `SOURCE` / `DESTINATION` swapped (the reversed edge carries no
  super-relationship labels: those name the forward direction), so a query can
  traverse either way by name; a Knowledge Catalog push records it as an
  `Inverse: <name>.` trailer on the `semantic-relationship` entry's description.
  Ossie has no such key; accepted only under `0.2.0.dev0/google`. See
  [§2.2](#22-relationship).

- **`deployments` (extended profile only).** Named deployments — each pairing a
  physical `target` resource name with an optional `profile` name — as a
  first-class model-level key, accepted under `0.2.0.dev0/google`. Under vanilla
  Ossie there is no native key; the model's deployments are written in a
  `GOOGLE` `custom_extensions` block carrying
  `{"deployments": [{"name": "…", "target": "…", "profile": "…"}]}`
  ([§6](#6-the-extension-mechanism)). Grammar in
  [§7.2](#72-deployments-and-deployment-targets).

- **`actions` (extended profile only).** Model-level write operations, the
  write-side counterpart to a metric. An action names an operation, points at the
  executor that performs it, and types each parameter against the ontology. Every
  parameter carries one scalar value and MUST settle on one scalar datatype: it
  either projects a field — naming the `concept` and `field` (or the one-key
  shorthand `field: Concept.field`) whose datatype, description, label and AI
  context it takes — or declares a scalar `type` (or `datatype`) of its
  own. Naming an entity or a relationship as a `type` is a **hard load error**,
  and so is restating `type` or `datatype` beside `concept`/`field` — the field
  is the one place the datatype is stated. Its optional `guards` lists, by
  name, the constraints that gate it; each name MUST resolve to a constraint the
  same model declares, and a repeated name is a **hard load error**. Its
  optional `affects` lists what the call changes. Each entry is either a bare
  concept name or a record — `{concept, operation?, fields?}` — and both forms
  normalize to the same thing. Every `concept` MUST resolve to an entity or a
  relationship the same model declares; the two are named the same way, because
  the model already records which one a name is. `operation` is drawn from one
  closed vocabulary, `create` / `modify` / `delete`, whatever the concept is.
  `fields` MUST name fields of the concept. A relationship declares no fields of
  its own, so an entry on a relationship names no `fields`. `fields` MUST NOT
  accompany a `delete`, which takes the whole instance. A repeated
  concept-and-operation pair is a **hard load error**. Accepted only under
  `0.2.0.dev0/google`. `kcmd` publishes an action and never calls its executor,
  so `affects` is the author's declaration and nothing verifies it against what
  the executor does. See [Modeling write operations](actions.md).

  An executor is a **physical binding**, not part of the declaration: it is
  OPTIONAL on the action, and a [binding profile](profiles.md) MAY supply or
  replace it, exactly as it supplies an entity's `source`. An action a profile
  does not mention keeps the model's executor; `executor: null` in a profile
  withdraws it. An action in a model a profile names MUST NOT declare a `sql`
  executor; merging such a model is a **hard error**. The other three kinds MAY
  be declared in the model and replaced per profile. An action left with no
  executor is declared and not performable under that binding, which the
  availability pass reports; it is not an error.

  An executor, where one is written, MUST declare exactly one kind. Three of
  them — `mcp`, `rest` and `grpc` — name a system that performs the write; the
  fourth, `sql`, carries the
  write itself as an ordered list of `statements`. Because that one is the only
  kind whose text the model can read, it is the only one with rules about that
  text: each statement MUST be a single `INSERT`, `UPDATE` or `DELETE`, MUST NOT
  contain a `;` other than a trailing one, and MUST reference only `@parameter`
  names the action declares. Those rules are what let every value be bound
  rather than interpolated, so an argument cannot reach the store as SQL. Where
  the key of an inserted row comes from is the statement's own business, and
  `affects` has no bearing on it.

- **`constraints` (extended profile only).** Model-level named invariants over
  the ontology, accepted only under `0.2.0.dev0/google`. Each states exactly one
  condition, in one body.

  **`judgment`** is the rule in words, settled by a language model reading the
  attempted call: whether a discount is justified by the reason given, whether a
  refund note explains the exception it claims, whether a credit stays under a
  ceiling. Field names in a judgment are written model-qualified
  (`Order.discount_reason` rather than "the reason"), so the reference is
  checked against the model and lives in the sentence that uses it. A constraint
  declaring no judgment is a load error.

  `judgment` is the only body a constraint has, which puts a model call on every
  guarded write and means a threshold a subtraction would settle identically can
  come back differently twice. [Actions → What a judgment
  costs](actions.md#what-a-judgment-costs) says where that leaves a rule.
  `expression` is a reserved key: a document stating one is refused with a
  sentence telling the author to restate the rule in words.

  A policy that branches — a large refund is held for a director, a disguised
  one is refused, a vague reason is only reported — becomes one constraint per
  branch, each with its own name, `on_violation` and `severity`, which `guards`
  on the action lists together. That keeps each branch independently searchable,
  revisable and owned. [Actions → A credit policy, worked
  through](actions.md#a-credit-policy-worked-through) works a credit policy
  through end to end.

  A constraint takes effect only where something references it. Declaring one
  adds a rule to the catalog and refuses nothing, so publishing a rule cannot
  change what an already-working call does. The model defines one reference,
  `guards` on an action, and the binding layer one more: a binding profile
  whose entity sets `hydration.constraints: enforce` has that entity's node
  view apply every rule it can check deterministically (the rules an importer
  generates from SHACL or OWL) to the rows a read sees
  ([Validation → Enforcing constraints at consumption
  time](validation.md#enforcing-constraints-at-consumption-time)). `guards` is
  where a rule over an action's parameters belongs, having no other moment to
  run. A rule that turns on a
  stored value can be declared there too, but nothing fetches that value: a
  judge is given the rule, the action and the arguments, so such a rule is
  recorded rather than enforced, and its enforcement belongs in your schema.
  Status: authored, validated, published, and settled at run time. Whatever
  dispatches a call puts each guard to a language model before the transaction
  opens and routes the verdict by `on_violation`; given no judge, the action is
  refused rather than run past its rules. The [commerce
  demo](../../demo/semantic-model/skill/README.md) shows what hiring a judge
  takes, in recorded runs — nothing in this repository embeds one today.
  Rules in [Reference → Validation](reference.md#validation).

  A constraint says two things about a violation, under two separate keys.
  **`on_violation`** is what a violation does to the write that tripped it:
  `reject` refuses it outright and nobody may approve it, `escalate` holds it
  for a human decision, `warn` lets it proceed and reports it. It is required.
  On the read side, an enforcing node view routes on the same word: `reject`
  withholds the failing value (or leaves the row out, when the rule is about the
  record: a required field, or the key), and `warn` and `escalate` serve the row
  as stored; every broken rule is named in the row's `_warnings`.
  **`severity`** is how grave a violation is — `critical`, `high`, `medium` or
  `low` — for ranking and reporting. It is optional, carries no default, and
  nothing ranks or routes on it yet.

  When an action's `guards` names several constraints and a write violates more
  than one, the strictest outcome among them applies: any `reject` refuses the
  call, failing that any `escalate` holds it, failing that any `warn` lets it
  through with the violations reported. That combination is fixed and no part of
  the model states it, which is why an action can name any number of guards
  without saying how to add them up.

  A constraint MUST state `on_violation`, and it MAY be any of the three words.
  Omitting the key is the only error: an unmarked constraint rejects, and that
  is too strong a consequence for an author to inherit by silence. Pairing a
  judgment with `reject` is the riskiest thing the format can express, because a
  language model can decide two identical proposals differently and `reject`
  leaves no appeal. It is published rather than refused, and made findable: a
  constraint is an entry of its own, so the unappealable rules a model states
  are one query over them.

  They are two keys because they answer different questions, and neither one
  implies the other. A `low` rule can still be an absolute refusal, and a
  `critical` one can be a warning because the organization is not yet ready to
  block on it. `escalate` states that an approver exists; it does not state who,
  because an approver role is not modeled yet.

- **Binding profiles.** A separate document that supplies only the physical
  bindings, so one logical model serves several stores. Not part of the Ossie
  document; a `kcmd`-specific file alongside it ([§7](#7-the-binding-layer)).

One construct is reserved rather than added. `0.2.0.dev0` has **no authorable
M:N relationship syntax**. The construct is under consideration for a future
version and is not part of the format today.

## 6. The extension mechanism

The `version` selects **one** of two mutually exclusive extension surfaces (agreed
with Dmitri). A document writes `kcmd`'s extensions in `GOOGLE`
`custom_extensions` blocks *or* as native keys, never both. Which surface applies
is a property of the version, not a per-key choice.

**Vanilla `0.2.0.dev0` — the `custom_extensions` carrier.** Under vanilla Ossie
every `kcmd` extension rides in Ossie's own `custom_extensions` field. An entry is:

```yaml
custom_extensions:
  - vendor_name: GOOGLE       # the namespace
    data: "{ … }"             # an opaque, vendor-serialized string (typically JSON)
```

`custom_extensions` MAY appear on the model, a dataset, a field, a relationship,
and a metric. `data` is opaque to Ossie. `kcmd` reads a `GOOGLE` block's payload
into the model when it parses the document, and carries any other vendor's block
verbatim. A `GOOGLE` block MUST NOT appear on a field, because `kcmd` defines no
field-level extension. Another vendor's block MAY appear on a field. One object
MAY carry more than one `GOOGLE` block. `kcmd` merges their keys, and rejects a
key that two of them set. `vendor_name` matches `GOOGLE` in any letter case, so
`Google` and `google` name the same vendor. A model file that pull rebuilds from
the catalog metadata writes the vendor name as `GOOGLE`.
An Ossie-only tool treats a `GOOGLE` block as a vendor extension it does
not recognize and passes it through unchanged — so a vanilla `kcmd` model is still
a valid Ossie document, and stripping the `GOOGLE` blocks yields plain Ossie. A
model's deployments and profiles ride here as a `GOOGLE` block carrying
`{"deployments": [{"name": "…", "target": "…", "profile": "…"}], "profiles": […]}`.
[Appendix: a complete vanilla model](#appendix-a-complete-vanilla-model) shows
one.
The native keys (`entities`, `deployments`, `extends`, `abstract`, metric
`entity`, relationship `description`) are **not accepted** under vanilla — each
is rejected with a message naming the `GOOGLE` `custom_extensions` block or
`0.2.0.dev0/google` ([§4.1](#41-narrowings-stricter-than-ossie)). Inline
`profiles` and the retired `deployment_target` key are rejected in both flavors.

**Extended `0.2.0.dev0/google` — native keys.** Under the extended profile the same
information is written as first-class keys — `entities`, `deployments`,
`extends`, `abstract` — and sibling `<model>.profile.<name>.yaml` files, read
directly, with no `data` string to encode. There is
therefore nothing left for a `GOOGLE` block to carry, and one is **not accepted**
under `/google`. Another vendor's block is accepted on the model, a dataset, a
field, a relationship and a metric, as under vanilla, and carried verbatim. This
is the profile `kcmd`'s own tools emit: readable, but no longer a vanilla-Ossie
document.

**Converting between the two** is the `version` plus a mechanical fold between
vanilla `GOOGLE` blocks and `/google` native keys or profile files:

- **Model `GOOGLE` block:** `{"profiles": […], "deployments": […]}` folds to
  `<model>.profile.<name>.yaml` sidecar files and a native `deployments:` key
  under `/google`, and back.
- **Dataset `GOOGLE` block:** `{"extends": ["…"]}` folds to `extends:` on the
  entity, and back.
- **Relationship `GOOGLE` block:** `{"description": "…"}` folds to
  `description:` on the relationship, and back.
- **Metric `GOOGLE` block:** `{"entity": "…"}` folds to `entity:` on the metric,
  and back.

Both flavors describe the same model. The `entities` spelling, `abstract`,
`actions`, and `constraints` have no vanilla form. What survives a push and a
pull through each surface is in [What push and pull preserve](fidelity.md).

## 7. The binding layer

Ossie already binds a model to physical data: a dataset names a `source` table, a
field names a column `expression`, and a relationship names its join columns. Those
are Ossie-native, not `kcmd` additions. What `kcmd` adds is the layer that says
**where a model deploys** and lets **one logical model serve several stores**:

- **`deployments` on the model** — where the model deploys and which profile
  each deployment uses. A `kcmd` extension; Ossie has no deployment construct
  ([§7.2](#72-deployments-and-deployment-targets)).
- **binding profiles** — a separate document that varies the physical bindings
  per store. A `kcmd` extension ([§7.3](#73-binding-profiles)).
- **an unbound field** — a field with no column under a given binding, expressed
  by omitting its `expression` (there is no `unbound` flag).

`kcmd` also **relaxes** the Ossie-native bindings — `source`, field `expression`,
and relationship join columns — from required to optional ([§4.2](#42-relaxations-looser-than-ossie)),
so a model with none of them is a complete *logical* model that can be governed in
Knowledge Catalog as-is. The bindings are required only to deploy to a store.

Every physical binding is profile-swappable. **`source`, an entity's key
columns, a field's `expression`, a relationship's join columns, and an action's
`executor`** are supplied or overridden by a [binding
profile](#73-binding-profiles), so one logical model deploys to several stores,
in each store's own table and column names, and performs its writes by whatever
mechanism each store has. A named profile states every relationship's join
columns itself (apart from an abstract or derived relationship, which has none),
and its own keys for each entity whose keys the model file
states ([§7.3](#73-binding-profiles)). Key shapes may differ between profiles.
In every binding, a relationship's join columns cover a key of its target.

### 7.1. Table sources

`source` is the GCP resource name of the backing table, with no leading `//`:

```
bigquery.googleapis.com/projects/<p>/datasets/<d>/tables/<table>
spanner.googleapis.com/projects/<p>/instances/<i>/databases/<db>/tables/<table>
```

A resource URI, the same name with a leading `//`, and a Knowledge Catalog name
such as `bigquery:<p>.<d>.<t>` are rejected, and the error names the resource
name to write. A table outside Google Cloud is written as the entry name of its
Knowledge Catalog entry,
`projects/<p>/locations/<l>/entryGroups/<g>/entries/<id>`. An entry whose
`fullyQualifiedName` names something other than a table or view, such as a
schema, is rejected.
[profiles.md](profiles.md#sources) lists every accepted store.
Ossie requires `source` on every dataset; `kcmd` relaxes it to optional
([§4.2](#42-relaxations-looser-than-ossie)) so a purely logical model loads, but
a non-abstract dataset in a model bound for a graph MUST have one.

### 7.2. Deployments and deployment targets

`deployments` is a list of named deployment entries on the model. Each entry
carries a `name`, a `target`, and an optional `profile` (defaulting to the
model file's inline `default` bindings):

```yaml
deployments:
  - name: analytical
    target: bigquery.googleapis.com/projects/<p>/datasets/<d>/propertyGraphs/<g>
    profile: analytical
```

Each `target` is a single GCP resource name, with no leading `//`, whose host
selects the store. A resource URI or a Knowledge Catalog name is rejected, and
the error names the form to write:

```
# BigQuery Graph — analytical
bigquery.googleapis.com/projects/<p>/datasets/<d>/propertyGraphs/<g>

# Spanner Graph — operational
spanner.googleapis.com/projects/<p>/instances/<i>/databases/<db>/graphs/<g>

# AlloyDB database — runtime store (no property-graph DDL deployed on push)
alloydb.googleapis.com/projects/<p>/locations/<l>/clusters/<c>/databases/<db>
```

Each graph target is the name Dataplex gives the graph's entry: a BigQuery graph
is under `propertyGraphs/`, a Spanner graph under `graphs/`. A Spanner graph
written with `propertyGraphs/` is rejected, and the error names its `graphs/`
name.

Every deployment entry MUST have a unique `name` (matching
`^[A-Za-z][A-Za-z0-9_-]*$`, ignoring ASCII case) and a distinct `target`
([§4.1](#41-narrowings-stricter-than-ossie)). The native `deployments:` key
shown here is the extended-profile form; under vanilla Ossie the same list rides
in a `GOOGLE` `custom_extensions` block ([§6](#6-the-extension-mechanism)).

### 7.3. Binding profiles

A **binding profile** is a separate document that supplies only the physical
bindings for a model, so one logical model can deploy to several stores from one
definition. A profile:

- MUST set only physical-binding keys: `source`, `primary_key`, `unique_keys`,
  `hydration`, `mode`, `fields` and `fields_exclude` on an entity; `from_columns`
  and `to_columns` on a relationship; `expression` on a field; `executor` on an
  action; and `metrics_exclude`. Setting any logical key (a new field, a
  datatype, a relationship's endpoints, an action's `guards`, …) in a profile is
  an error — the logical model owns those. `hydration` is a closed set of rules
  for reshaping the entity's table into the entity, never SQL, and `mode` says
  whether the entity is read through a generated node view
  ([Binding profiles → Hydration](profiles.md#hydration--reshaping-a-table-into-the-entity)).
- binds by `name` at each level, including a field the entity inherits. It is an
  overlay: a field the profile does not name keeps the model file's binding, and a
  field in `fields_exclude` is left **unbound** for that profile; there is no
  `unbound` flag. A field whose expression reads a column MUST be restated or
  excluded, because that column belongs to the model file's table. A column is
  a reference that no entity name qualifies. An action the profile does not
  mention keeps the model's executor, and `executor: null` withdraws it.
- MUST state `primary_key` for an entity whose primary key the model file
  states, and `unique_keys` for one whose unique keys it states.
- MAY give a field any expression the logical model could: a column, a
  computation, or the `dialects` form.

The model document lives at `catalog/EntryGroups/<entryGroup>/<model>.yaml`
(sidecar files `*.aspects.yaml` / `*.overview.yaml` are not models). For a
`0.2.0.dev0/google` model, profiles live beside it as
`catalog/EntryGroups/<entryGroup>/<model>.profile.<name>.yaml` and MUST obey the
[profile file rules](profiles.md#file-layout).

A vanilla `0.2.0.dev0` model lists its profiles instead in a `GOOGLE` block on
the model, as `{"profiles": [...]}`, each with the keys a profile file takes
([Appendix: a complete vanilla model](#appendix-a-complete-vanilla-model)).
The full merge behavior and worked examples are in
[Binding profiles](profiles.md).

## 8. Versioning and compatibility policy

- **What declaring a version guarantees.** The constructs in
  [§2](#2-document-shape) and the extensions in [§5](#5-extensions) are what `kcmd`
  reads and writes. The `version` is a **gate**, not advice: it is required, must be
  `0.2.0.dev0` or `0.2.0.dev0/google`, and selects the legal extension surface
  ([§6](#6-the-extension-mechanism)); any other value is a hard error.

- **When Ossie changes.** A new Ossie construct is added to
  [§3](#3-conformance-summary) as a row — *as-is* if adopted unchanged, *narrowed*
  if constrained. Growth is a table entry, not a rewrite; this document's size
  tracks `kcmd`'s decisions, not Ossie's surface.

- **Forward direction of each extension.** A native `/google` key is either a
  candidate to upstream into Ossie (e.g. `deployments`, `entities`) or a
  Google-store specific that stays `kcmd`'s own. The vanilla version stays a strict
  Ossie superset: its only extension is the `GOOGLE` `custom_extensions` carrier,
  and constructs with no vanilla form (`abstract`, `actions`, `constraints`, the
  `entities` spelling) are simply unavailable there — a model that needs them
  uses `0.2.0.dev0/google`.

- **Reserved constructs.** A many-to-many (M:N) relationship is reserved. It is
  under consideration for a future version and cannot be authored today, so a
  document MUST NOT rely on it in `0.2.0.dev0`.

## Appendix: annotated example

A logical model plus one sibling binding profile file.

```yaml
# catalog/EntryGroups/sales/sales.yaml — the logical model and its named deployments
# (table, key, column, and join bindings live in the sibling profile below — see §7)
version: "0.2.0.dev0/google"
semantic_model:
  - name: sales
    deployments:
      - name: analytical
        target: "bigquery.googleapis.com/projects/acme/datasets/sales/propertyGraphs/sales"
        profile: analytical
    entities:
      - name: orders
        primary_key: [order_id]
        fields:
          - { name: order_id,    datatype: Integer }
          - { name: customer_id, datatype: Integer }
          - { name: net_amount,  datatype: Decimal, label: "Net amount" }
      - name: customer
        primary_key: [customer_id]
        fields:
          - { name: customer_id, datatype: Integer }
          - { name: name,        datatype: String }
        ai_context:
          synonyms: [client, account]
    relationships:
      - name: placed_by
        from: orders
        to: customer
        from_columns: [customer_id]
        to_columns: [customer_id]
    metrics:
      - name: revenue
        expression: SUM(orders.net_amount)   # resolves to one entity → a BigQuery measure
```

```yaml
# catalog/EntryGroups/sales/sales.profile.analytical.yaml — physical binding only
name: analytical
entities:
  - name: orders
    source: bigquery.googleapis.com/projects/acme/datasets/raw/tables/orders
    primary_key: [o_id]
    fields:
      - { name: order_id,    expression: o_id }
      - { name: customer_id, expression: o_cust_id }
      - { name: net_amount,  expression: o_net }
  - name: customer
    source: bigquery.googleapis.com/projects/acme/datasets/raw/tables/customer
    primary_key: [c_id]
    fields:
      - { name: customer_id, expression: c_id }
      - { name: name,        expression: c_name }
relationships:
  - name: placed_by
    from_columns: [o_cust_id]
    to_columns: [c_id]
```

## Appendix: a complete vanilla model

This appendix writes the annotated example's model in vanilla `0.2.0.dev0`, as
one file, and adds a Spanner deployment. A vanilla model binds every `source`,
field `expression` and join column inline, as Ossie requires. Those inline
bindings are the `default` profile. Here they bind the BigQuery tables, so the
`analytical` deployment names no profile. The `GOOGLE` block on the model
carries the `analytical` and `operational` deployments and the `operational`
profile, which binds Spanner tables and excludes every metric. Its `data` is a
JSON string. A field in a profile in the `GOOGLE` block may take a bare column
name as its `expression`, as in a profile file.

```yaml
# catalog/EntryGroups/sales/sales.yaml
version: "0.2.0.dev0"
semantic_model:
  - name: sales
    datasets:
      - name: orders
        source: bigquery.googleapis.com/projects/acme/datasets/raw/tables/orders
        primary_key: [o_id]
        fields:
          - name: order_id
            datatype: Integer
            expression: { dialects: [{ dialect: ANSI_SQL, expression: o_id }] }
          - name: customer_id
            datatype: Integer
            expression: { dialects: [{ dialect: ANSI_SQL, expression: o_cust_id }] }
          - name: net_amount
            datatype: Decimal
            label: "Net amount"
            expression: { dialects: [{ dialect: ANSI_SQL, expression: o_net }] }
      - name: customer
        source: bigquery.googleapis.com/projects/acme/datasets/raw/tables/customer
        primary_key: [c_id]
        fields:
          - name: customer_id
            datatype: Integer
            expression: { dialects: [{ dialect: ANSI_SQL, expression: c_id }] }
          - name: name
            datatype: String
            expression: { dialects: [{ dialect: ANSI_SQL, expression: c_name }] }
        ai_context:
          synonyms: [client, account]
    relationships:
      - name: placed_by
        from: orders
        to: customer
        from_columns: [o_cust_id]
        to_columns: [c_id]
    metrics:
      - name: revenue
        expression:
          dialects:
            - { dialect: ANSI_SQL, expression: "SUM(orders.net_amount)" }
    custom_extensions:
      - vendor_name: GOOGLE
        data: >-
          {"deployments": [
             {"name": "analytical",
              "target": "bigquery.googleapis.com/projects/acme/datasets/sales/propertyGraphs/sales"},
             {"name": "operational",
              "target": "spanner.googleapis.com/projects/acme/instances/ops/databases/sales/graphs/sales",
              "profile": "operational"}],
           "profiles": [
             {"name": "operational",
              "entities": [
                {"name": "orders",
                 "source": "spanner.googleapis.com/projects/acme/instances/ops/databases/sales/tables/Orders",
                 "primary_key": ["OrderId"],
                 "fields": [{"name": "order_id", "expression": "OrderId"},
                            {"name": "customer_id", "expression": "CustomerId"},
                            {"name": "net_amount", "expression": "NetAmount"}]},
                {"name": "customer",
                 "source": "spanner.googleapis.com/projects/acme/instances/ops/databases/sales/tables/Customers",
                 "primary_key": ["CustomerId"],
                 "fields": [{"name": "customer_id", "expression": "CustomerId"},
                            {"name": "name", "expression": "FullName"}]}],
              "relationships": [{"name": "placed_by",
                                 "from_columns": ["CustomerId"],
                                 "to_columns": ["CustomerId"]}],
              "metrics_exclude": "*"}]}
```

The annotated example keeps its bindings in a profile file, so it needs
`0.2.0.dev0/google`.
