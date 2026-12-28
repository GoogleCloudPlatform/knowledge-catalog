# Semantic Model Specification

This is the normative definition of the semantic model document `kcmd` reads and
writes. It defines what a *valid* model is: the YAML grammar, the logical and
physical constructs, and the rules the format enforces. For what `kcmd` *does*
with a valid model (flags, what each push creates, permissions), see
[Reference](reference.md); for the task walkthrough, see the
[deploy guide](README.md).

The two documents divide by register: this spec states the **definition**
("each entry in `deployments` MUST name a distinct target"); Reference states the
**operational consequence** ("otherwise push is rejected"), and links back here.
When they overlap, this document is the authority on what is valid and Reference
is the authority on what the tool then does.

## 1. Status and baseline

The format is **`kcmd`'s profile of [Apache Ossie](https://ossie.apache.org/)**,
built on Ossie version **`0.3.0.dev0`**. Ossie is the open semantic-model format:
it describes a business (datasets, fields, relationships, and metrics) *and* binds
each dataset to a `source` table and each field to a column `expression`. What
Ossie does not describe is where a model deploys. `kcmd` adds that deployment
layer and a few modeling constructs, and it relaxes a few of Ossie's required
fields under `/google` so a model can stay purely logical.

Those additions come in **two versions**, and a document picks one with its
top-level `version` (see [Version handling](#1-status-and-baseline)):

- **`0.3.0.dev0`** (**vanilla Ossie**). `kcmd`'s additions ride in Ossie's
  `nonportable_extensions` carrier ([§6](#6-the-extension-mechanism)), with each
  extension's `data` written as a plain YAML mapping; native extension keys are
  not accepted. This profile is a strict superset of Ossie: strip the `GOOGLE`
  extension blocks and it is a plain Ossie `0.3.0.dev0` document.
- **`0.3.0.dev0/google`** (the **extended profile**). The same additions are
  first-class native keys (`entities`, `deployments`, `extends`, `abstract`,
  relationship `description`, model-level metric `entity`, `actions`,
  `constraints`), and binding profiles live in sibling
  `<model>.profile.<name>.yaml` files. A `GOOGLE` `nonportable_extensions`
  block is not accepted under `/google`, because there is nothing left for it
  to carry. Another vendor's block is carried as in vanilla. This profile is
  readable, but not a vanilla-Ossie document: an Ossie-only reader knows
  neither its version nor its native keys.

For a model that avoids the `/google`-only constructs, the two are the same model
written two ways; both parse to the identical IR, so no downstream leg sees which
was used.

Ossie compatibility is a property of the **vanilla** version, and the contract
runs in both directions:

> **An Ossie `0.3.0.dev0` root-model document is a valid `kcmd` model unless it
> breaks a narrowing ([§4.1](#41-narrowings-stricter-than-ossie)).** In
> particular, `kcmd` accepts only the nine closed SQL dialects in
> `nonportable_dialects` ([§2.5](#25-expressions)) and requires `source` to be a
> string rather than an Ossie `{ kind: table, identifier: [...] }` table source
> object ([§7.1](#71-table-sources); third-party `kcmd import` reads object table
> sources and completes them into strings). The reverse holds for any vanilla
> `0.3.0.dev0` `kcmd` model that does not rely on a `GOOGLE` `extends` block for
> inherited fields: strip its `GOOGLE` `nonportable_extensions` blocks and it is
> a valid Ossie `0.3.0.dev0` document.

Under vanilla, `kcmd`'s deployment, binding, inheritance, relationship
description, and model-metric anchor additions ride in a
`nonportable_extensions` block that an Ossie-only tool ignores (see
[§6](#6-the-extension-mechanism)), so those never fork the document. `abstract`,
`actions`, `constraints`, and the `entities` spelling have no vanilla form and
exist only under `0.3.0.dev0/google`. The extended `0.3.0.dev0/google` profile
trades wire compatibility for readable native keys; it is `kcmd`'s own surface,
converted to or from vanilla by `kcmd import`.

**How to read this document.** This is a *delta* against the Ossie `0.3.0.dev0`
spec. It does not restate constructs `kcmd` adopts unchanged: for those, the
Ossie spec is authoritative. This document covers only what is `kcmd`'s to state:

1. where `kcmd` is **stricter** than Ossie: narrowings ([§4](#4-narrowings-and-relaxations)),
2. where `kcmd` is **looser** than Ossie: relaxations ([§4](#4-narrowings-and-relaxations)),
3. what `kcmd` **adds** beyond Ossie: extensions ([§5](#5-extensions)), and
4. how those additions stay Ossie-compatible ([§6](#6-the-extension-mechanism)).

If a construct is not mentioned here, `kcmd` supports it as Ossie `0.3.0.dev0`
defines it.

**Conformance keywords.** MUST, MUST NOT, SHOULD, and MAY are used per
[RFC 2119](https://www.rfc-editor.org/rfc/rfc2119). A rule marked MUST is enforced
at load or validation time; the exact operational effect (hard error, skip with a
warning) is in [Reference → Validation](reference.md#validation).

**Version handling.** `version` is **required** and lives at the top of the
document. It MUST be one of two values: `0.3.0.dev0` (vanilla Ossie) or
`0.3.0.dev0/google` (the extended profile). A missing or unrecognized `version`
is a **hard load error**, not a warning: the value selects which extension
surface is legal ([§6](#6-the-extension-mechanism)), so it cannot be guessed.
The OWL importer emits `0.3.0.dev0/google`. `kcmd pull` preserves the stored
`specVersion` (`0.3.0.dev0` for vanilla models and `0.3.0.dev0/google` for
Google-flavor models). Hand-authored portable models SHOULD use vanilla
`0.3.0.dev0`.

**Baseline.** The Ossie classifications in [§3](#3-conformance-summary) are
reconciled against the Ossie `0.3.0.dev0` core JSON Schema, vendored unmodified
from `apache/ossie` at
`tests/libts/semantic/fixtures/ossie/ossie-schema.json`. The Google-flavor JSON
Schema is at `docs/semantic-model/ossie-google-schema-0.3.json`. Those schemas,
not `kcmd`'s parser, are the authority for the wire shapes; the parser is the
authority only for what `kcmd` accepts.

## 2. Document shape

A model document is a YAML file whose root object is the semantic model itself
(there is no `semantic_model` wrapper list).

```yaml
version: "0.3.0.dev0"            # required; selects the extension surface (§1)
name: sales                      # required; one model per document
datasets: [ … ]                  # one or more; the entities (§2.1). Spelled `entities:` under /google (§5)
relationships: [ … ]             # optional (§2.2)
metrics: [ … ]                   # optional (§2.3)
actions: [ … ]                   # optional; /google only (§5)
constraints: [ … ]               # optional; /google only (§5)
description: "…"                 # optional
ai_context: { … }                # optional (§2.4)
nonportable_extensions: [ … ]    # optional (§6); a GOOGLE block is vanilla only
deployments: [ … ]               # /google only (§5, §7); vanilla carries it in a GOOGLE block
```

Each document holds one model, and each model MUST contain at least one dataset.
Every named object (dataset, field, relationship, model-level metric,
entity-scoped metric, action, constraint) MUST have a name unique within its
scope. A duplicate name within a scope is a **hard load error**, because nothing
reading the model can tell two objects of the same name apart. Any metric
(entity-scoped or model-level) also shares a namespace with the declared and
inherited fields of its owning dataset (ignoring case); push validation rejects
any collision between them, even on a catalog-only push.

Objects are **closed**: an unknown sibling key inside a validated object is a
**hard error**, not silently dropped. This is what makes the version gate bite:
a native key under vanilla is an unknown key for that version and is rejected
([§6](#6-the-extension-mechanism)). Setting both `entities` and `datasets` is
likewise an error ([§5](#5-extensions)).

The remaining subsections define each object. Names throughout (entities,
fields, keys, join lists, relationships, and metrics) are **logical business
vocabulary** (`order_id`, `placed_by`), never physical column names. Physical
binding is a separate concern ([§7](#7-the-binding-layer)).

### 2.1. Dataset (entity)

A dataset is one concept in the business.

| Key | Type | Rule |
|---|---|---|
| `name` | string | required; plain ASCII (`^[A-Za-z][A-Za-z0-9_]*$`, up to 128 characters) |
| `fields` | list of [field](#211-field) | the concept's attributes |
| `metrics` | list of [metric](#23-metric) | optional; entity-scoped metrics owned by this dataset ([§2.3](#23-metric)) |
| `primary_key` | list of strings | declared **field names** that identify a row |
| `unique_keys` | list of lists of strings | additional unique **field-name** sets |
| `extends` | list of strings | supertype dataset names; extension ([§2.1.2](#212-inheritance-extends), [§5](#5-extensions)) |
| `abstract` | boolean | a concept with no table; extension ([§5](#5-extensions)) |
| `source` | string | physical table URI; Ossie-native, relaxed to optional under `/google` ([§7.1](#71-table-sources), [§4](#4-narrowings-and-relaxations)) |
| `description` | string | |
| `ai_context` | [ai_context](#24-ai_context) | |
| `nonportable_extensions` | list | [§6](#6-the-extension-mechanism) |

`primary_key` and `unique_keys` name declared (or inherited) fields of the
dataset, not physical column names. In a vanilla `0.3.0.dev0` file, an entry
may be an unquoted Ossie regular identifier
(`[\p{L}_][\p{L}\p{Mn}\p{Mc}\p{Nd}_$]*`, compared by SQL:2003 Unicode
case-normal form, upper-casing Unicode `Ll` and `Lt` code points) or a
double-quoted name, which keeps its exact case and matches a declared field only
when written in uppercase (`"ORDER_ID"` matches `order_id`, whereas `"order_id"`
fails). In `0.3.0.dev0/google`, entries must be unquoted ASCII field names
matched ignoring ASCII case (double-quoted and non-ASCII entries are rejected at
load). Every entry in `primary_key` and `unique_keys` MUST resolve to a field of
the dataset. A key lists each field once (duplicate entries in case-normal form
are a load error), and two `unique_keys` entries naming the same field set
produce a warning at load and push.

An abstract dataset MUST NOT declare a `source`, keys, field expressions, or
entity-scoped metrics; a non-abstract dataset in a model bound for a graph MUST
declare a `source` (see [§4](#4-narrowings-and-relaxations) and
[§7](#7-the-binding-layer)).

#### 2.1.1. Field

| Key | Type | Rule |
|---|---|---|
| `name` | string | required |
| `datatype` | enum | one of the closed vocabulary below |
| `expression` | [expression](#25-expressions) | physical-column binding; a field with none is *unbound* under `/google` ([§7](#7-the-binding-layer)) |
| `label` | string | human display label |
| `display_name` | string | user-facing display name (Ossie `0.3.0.dev0`) |
| `dimension` | object | `{ is_time: boolean }` |
| `description` | string | |
| `ai_context` | [ai_context](#24-ai_context) | |
| `extended_metadata` | object | optional BI / display metadata (closed; see below) |
| `nonportable_extensions` | list | [§6](#6-the-extension-mechanism) |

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

A field's optional `extended_metadata` object is closed and accepts only these
Ossie `0.3.0.dev0` keys:

| Key | Type | Values |
|---|---|---|
| `default_aggregation` | enum | `sum`, `avg`, `min`, `max`, `count`, `count_distinct`, `median`, `stddev`, `variance`, `none` |
| `default_time_granularity` | enum | `day`, `week`, `month`, `quarter`, `year`, `auto` |
| `group_labels` | list of strings | grouping labels for display |
| `hidden` | boolean | whether UI consumers hide the field by default |

`display_name` and `extended_metadata` are descriptive metadata: `kcmd` parses
and validates them, and neither changes graph DDL or query semantics. Knowledge
Catalog does not store them yet. `kcmd push`, `kcmd profiles`, and
`kcmd import --input first-party` reject models that declare them. Default
third-party `kcmd import` warns and writes the output file, and
`kcmd skills-generate` and `kcmd profiles --print-store` skip the Knowledge
Catalog aspect check.
`kcmd pull` and an overwrite `kcmd push` over a stored 0.3.0 model reject any
stored 0.3.0 `semantic-entity` or `semantic-metric` entry carrying
`semantic-extended-metadata`.

A field's `expression` is its binding; under `/google`, a field with no
`expression` is **unbound** (no column under this binding). There is no separate
`unbound` flag: absence is the signal. See [§7](#7-the-binding-layer).

#### 2.1.2. Inheritance (`extends`)

`extends` is a `kcmd` **extension**: Ossie `0.3.0.dev0` has no inheritance
construct ([§5](#5-extensions)). A dataset MAY declare `extends: [Parent, …]`,
naming one or more supertype datasets by name. Inheritance is **entity-level
only**: relationships do not `extends`. A supertype that has no table of its own
MUST be marked `abstract: true` (also an extension).

The format rule is only that supertypes are named datasets in the same model. An
`extends` that names a dataset not defined in the model is a **hard error**. A
cycle in `extends` is an error. A diamond flattens, with each ancestor
contributing once. A field declared or rebound by two supertypes that do not
extend each other is an error, because nothing says which one wins. A subtype
MAY redeclare an inherited field only to bind it, with an `expression` and
nothing else; the definition (including `datatype`, `label`, `display_name`,
`dimension`, `description`, `ai_context`, `extended_metadata`, and
`nonportable_extensions`) comes from the ancestor that declares it. A concrete
subtype MUST rebind each inherited field whose ancestor's expression reads a
column, because that column belongs to the ancestor's table; a constant
expression that reads no column carries over. This holds in each named profile,
and in the model file when it gives the subtype a source.

A relationship endpoint and a metric's entity (for both entity-scoped metrics
and model-level metrics) MUST be a concrete leaf: not abstract, and not extended
by another dataset. How the hierarchy is *lowered* into each store (labels,
field flattening) and the downstream limits (for example, a supertype whose
label is shared across subtype tables cannot carry a measure) are operational:
see [Reference → Class hierarchies](reference.md#class-hierarchies-extends--labels)
and [Modeling class hierarchies](inheritance.md).

### 2.2. Relationship

A relationship is a directed edge between two datasets (or from a dataset to
itself).

| Key | Type | Rule |
|---|---|---|
| `name` | string | required |
| `from` | string | required; a declared dataset name |
| `to` | string | required; a declared dataset name |
| `from_columns` | list of strings | declared **field names** on `from` |
| `to_columns` | list of strings | declared **field names** on `to` |
| `cardinality` | enum | optional: `ManyToOne` (default when omitted), `OneToMany`, `OneToOne` |
| `description` | string | Google extension: native under `/google`, in a `GOOGLE` block under vanilla ([§6](#6-the-extension-mechanism)) |
| `ai_context` | [ai_context](#24-ai_context) | |
| `nonportable_extensions` | list | [§6](#6-the-extension-mechanism) |

`from_columns` and `to_columns` are the edge's join fields. They MUST be given
together (a bound edge) or both omitted (a logical edge under `/google`); one
without the other is rejected. When both are given they MUST have equal length,
and every entry MUST name a declared (or inherited) field of its endpoint
dataset, using the same unquoted and vanilla uppercase-quoted matching rules as
`primary_key` and `unique_keys` ([§2.1](#21-dataset-entity)). `from` and `to` MUST name datasets declared in the same model.
Self-relationships (`from` equals `to`) and relationships in opposite directions
between two datasets are both allowed.

`cardinality` selects the referenced side of the join:

- **`ManyToOne`** (the default when `cardinality` is omitted) and **`OneToOne`**:
  the referenced side is `to_columns` on the `to` dataset, and the graph edge
  is backed by the `from` table.
- **`OneToMany`**: the referenced side is `from_columns` on the `from` dataset,
  and the graph edge is backed by the `to` table.

On a graph-deployed binding, the referenced side MUST cover a primary or unique
key of the referenced dataset (a superset counts). Off-graph (at load time or on
a catalog-only push), an uncovered referenced side produces a warning when the
referenced dataset declares a key. For `OneToOne`, an uncovered `from_columns`
produces a warning whenever `from` declares a key, on both graph-deployed and
off-graph bindings (and at load time). On a BigQuery
graph deployment, the referenced side (`to_columns` for `ManyToOne` and
`OneToOne`, `from_columns` for `OneToMany`) MUST name **exactly** the
`primary_key` fields of the referenced dataset, in any order, and not a unique
key or a superset of the primary key ([§4.1](#41-narrowings-stricter-than-ossie)).

Ossie **requires** both join-field lists. Allowing both to be omitted under
`/google` (a logical edge with no join fields) is a `kcmd` **relaxation**
([§4.2](#42-relaxations-looser-than-ossie)) that lets a relationship be governed
before it is bound. A graph deploy still requires them. Named profiles inherit
`from_columns` and `to_columns` from the model file when omitted, or override
both together ([§7.3](#73-binding-profiles)).

`kcmd` parses and validates `cardinality` for graph DDL and join checks, while
Knowledge Catalog does not store `cardinality` yet. `kcmd push`,
`kcmd profiles`, and `kcmd import --input first-party` reject models that
declare `cardinality`. Default third-party `kcmd import` warns and writes the
output file, and `kcmd skills-generate` and `kcmd profiles --print-store` skip
the Knowledge Catalog aspect check. `kcmd pull` and an overwrite `kcmd push`
over a stored 0.3.0 model reject any stored 0.3.0 `semantic-relationship` entry
carrying a recognized `cardinality`.

> **Many-to-many is not authorable.** A bridge-table (M:N) relationship has
> **no YAML syntax** in `0.3.0.dev0` and may be added in a later version of
> the format. `ManyToOne`, `OneToMany`, and `OneToOne` are the authorable forms.

### 2.3. Metric

A metric is a computation over the model's fields or over entity-scoped metrics.
Metrics may be declared in two places:

- **Entity-scoped metrics** sit under a dataset's `metrics:` list
  (`datasets[].metrics` or `entities[].metrics`). They belong to that dataset.
- **Model-level metrics** sit under the root `metrics:` list.

| Key | Type | Rule |
|---|---|---|
| `name` | string | required |
| `expression` | [expression](#25-expressions) | **required** |
| `entity` | string | optional anchor on **model-level** metrics only; Google extension (native under `/google`, in a `GOOGLE` block under vanilla); forbidden on entity-scoped metrics |
| `datatype` | enum | the [field datatype vocabulary](#211-field) |
| `display_name` | string | user-facing display name (Ossie `0.3.0.dev0`) |
| `description` | string | |
| `ai_context` | [ai_context](#24-ai_context) | |
| `extended_metadata` | object | optional BI / display metadata (closed; see below) |
| `nonportable_extensions` | list | [§6](#6-the-extension-mechanism) |

A metric's optional `extended_metadata` object is closed and accepts only these
Ossie `0.3.0.dev0` keys:

| Key | Type | Values |
|---|---|---|
| `desired_direction` | enum | `higher_is_better`, `lower_is_better`, `neutral` |
| `group_labels` | list of strings | grouping labels for display |
| `hidden` | boolean | whether UI consumers hide the metric by default |

**Entity-scoped metrics.** In top-level `sql` (`OSSIE_SQL_2026`), an
entity-scoped metric references fields of its owning dataset unqualified
(`SUM(net_amount)`), or backing-table columns directly as `source.<column>`
(`SUM(source.o_net)`) unless the dataset declares or inherits a field named
`source` (in any letter case). An entity-scoped metric MUST NOT reference fields
of other datasets. It MAY call `AGG(...)` only as `AGG(source.<measure>)`
(with no `DISTINCT`, `FILTER`, `OVER`, or `WITHIN GROUP`),
which catalog-only pushes accept and BigQuery graph deployments refuse because
`kcmd` table sources have no measures. Any other `AGG(...)` call on an
entity-scoped metric is rejected. It MUST be declared on a concrete leaf
dataset (never on an abstract dataset or a supertype).

**Model-level metrics.** In top-level `sql`, a model-level metric references
fields qualified by dataset name (`SUM(orders.net_amount)`) or evaluates
entity-scoped metrics with **`AGG(dataset.metric)`**
(`AGG(orders.revenue) / AGG(orders.order_count)`). `AGG(dataset.metric)` takes a
single dataset-scoped metric reference with no `DISTINCT`, `FILTER`, `OVER`, or
`WITHIN GROUP`. Bare references to dataset-scoped metrics and `AGG(...)` on a
field or model-level metric are rejected. The owning dataset of a model-level
metric is derived from the datasets its expression references (including
datasets referenced through `AGG(dataset.metric)`), or declared explicitly with
`entity` when its expression reaches none (such as `COUNT(*)`). An unanchored
model-level metric that spans multiple datasets leaves the owning dataset
unset. A `FILTER` clause on an aggregate whose arguments read no dataset does
not derive the owning dataset. A model-level
metric calling `AGG(dataset.metric)` on an entity-scoped metric that calls
`AGG(source.<measure>)` is accepted on catalog-only pushes and refused on graph
deployments because `kcmd` table sources have no measures. In
`nonportable_dialects`, `AGG(...)` is opaque to Ossie. For a BigQuery graph,
every metric MUST resolve to a single concrete leaf dataset
([§4.1](#41-narrowings-stricter-than-ossie)).

As on fields, `kcmd` parses and validates metric `display_name` and
`extended_metadata`, while Knowledge Catalog does not store them yet.
`kcmd push`, `kcmd profiles`, and `kcmd import --input first-party` reject models
that declare them. Default third-party `kcmd import` warns and writes the output
file, and `kcmd skills-generate` and `kcmd profiles --print-store` skip the
Knowledge Catalog aspect check. `kcmd pull` and an overwrite `kcmd push` over a
stored 0.3.0 model reject any stored 0.3.0 `semantic-entity` or
`semantic-metric` entry carrying `semantic-extended-metadata`.

### 2.4. `ai_context`

`ai_context` MAY appear on the model, a dataset, a field, a relationship, an
entity-scoped metric, and a model-level metric (plus actions and constraints
under `/google`). It is either a bare string (shorthand for instructions) or an
object:

```yaml
ai_context:
  instructions: "…"        # guidance for agents
  synonyms: [ "…", "…" ]   # alternate names
  examples: [ … ]          # illustrative values / usages
```

There is no top-level `synonyms` key on any object; synonyms are always
`ai_context.synonyms`. `instructions`, `synonyms`, and `examples` are all
Ossie-native. Each `examples` item MUST be a string, as in Ossie; any other item
is a load error. Which parts of `ai_context` reach which destination is in
[What push and pull preserve](fidelity.md).

### 2.5. Expressions

Every field or metric `expression` MUST be an object containing portable `sql`,
`nonportable_dialects`, or both. Bare-string expressions are **not accepted** in
either flavor or in binding profiles.

```yaml
expression:
  sql: "SUM(net_amount)"                  # portable OSSIE_SQL_2026 (entity-scoped metric)
  nonportable_dialects:                   # optional dialect-specific SQL
    - { dialect: BIGQUERY, expression: "SUM(net_amount)" }
    - { dialect: ANSI_SQL, expression: "SUM(net_amount)" }
```

**Portable `sql` (`OSSIE_SQL_2026`).** Top-level `sql` is written in Ossie's
portable expression language (`OSSIE_SQL_2026`). `kcmd` parses `sql` with Apache
Ossie's expression grammar (`OssieExpression.g4`) and enforces Ossie's
expression specification and SQL:2003 Core (SQL:2011 for window functions):

- Syntax outside Ossie's expression grammar is rejected.
- Identifiers (both unquoted and quoted) take at most 128 characters. Unquoted
  regular identifiers match `[\p{L}_][\p{L}\p{Mn}\p{Mc}\p{Nd}_$]*`, compare by
  their SQL:2003 Unicode case-normal form (mapping Unicode `Ll` and `Lt` letters
  to upper case), and are refused when that upper-case form is an Ossie reserved
  word. Keywords, built-in functions, `CAST` types, `EXTRACT` parts, date parts,
  and format tokens match ASCII letters only (SQL:2003 5.2 SR 33). Quoted
  identifiers (`"..."`) keep their exact case and match a declared name only
  when written in uppercase (`"ORDER_ID"` matches `order_id`, whereas
  `"order_id"` fails). Empty quoted names are refused. Declared model names
  (model, dataset, field, relationship, metric, profile, and deployment names)
  stay plain ASCII.
- Subqueries and CTEs are refused.
- In a **field** `sql`, every identifier reads a column of the dataset's backing
  table; qualified references (including `source.<column>` and `entity.field`)
  are refused.
- In an **entity-scoped metric** `sql`, unqualified identifiers read fields of
  the owning dataset, `source.<column>` reads a column of its backing table
  (unless a field named `source` shadows it), and `AGG(...)` is allowed only as
  `AGG(source.<measure>)` (accepted on catalog-only pushes and refused on
  BigQuery graph deployments because `kcmd` table sources have no measures).
- In a **model-level metric** `sql`, fields are written `dataset.field` and
  entity-scoped metrics are composed via `AGG(dataset.metric)`.

**`nonportable_dialects`.** Each entry is `{ dialect, expression }`, with no
repeated `dialect` in one list. `kcmd` closes `dialect` to exact-case names from
a nine-dialect SQL set:

```
ANSI_SQL  BIGQUERY  SPANNER  MYSQL  POSTGRES  ALLOYDB  SNOWFLAKE  DATABRICKS  SQLSERVER
```

`OSSIE_SQL_2026` is **not accepted** in `nonportable_dialects` (portable
`OSSIE_SQL_2026` text goes in top-level `sql`). Non-SQL dialects (`MDX`,
`TABLEAU`, `MAQL`, `THOUGHTSPOT`, `DAX`, `SIGMA`) and any other unrecognized
dialect name are rejected at load time. `SQLSERVER` text is read as T-SQL.

In `nonportable_dialects`, entries are engine-specific SQL. `kcmd` still rejects
subqueries and CTEs in any dialect, and on `BIGQUERY`, `SPANNER`, and `ANSI_SQL`
field entries (which graph DDL emits verbatim) `kcmd` refuses references
qualified by a declared dataset name, while leaving non-entity struct paths
(such as `address.city`) and other dialects opaque. For quoted identifier
matching in `nonportable_dialects`, `BIGQUERY` and `SPANNER` compare quoted
names ignoring case, while `ANSI_SQL` and other dialects compare quoted names
with exact case, except that an `ANSI_SQL` field entry on a `BIGQUERY` or
`SPANNER` source matches quoted entity qualifiers ignoring case (as the target
engine does).

`kcmd import --transpile` adds `BIGQUERY` and `SPANNER` entries (`BIGQUERY`
first) in `nonportable_dialects` of a model file for nodes with top-level `sql`
(plus `BIGQUERY` for vendor-only or double-quoted `ANSI_SQL` entries), and adds
`BIGQUERY` or `SPANNER` in each profile matching its accepted table dialect (see
[Reference: import](reference.md#import) and
[How import translates OSSIE_SQL_2026](fidelity.md#how-import-translates-ossie_sql_2026)).

## 3. Conformance summary

Every construct, at a glance, measured against **Ossie `0.3.0.dev0`**, the
vanilla baseline (see [§1](#1-status-and-baseline)). The **Ossie** column is
what that baseline defines, where `—` means Ossie does not define the construct.
The **Google extension** column is how this profile differs: *same* (adopted
unchanged), *optional* (a relaxation, [§4.2](#42-relaxations-looser-than-ossie)),
*stricter* (a narrowing, [§4.1](#41-narrowings-stricter-than-ossie)), *added*
(an extension, [§5](#5-extensions)), or *not authorable* (reserved).

| Feature | Ossie (`0.3.0.dev0`) | Google extension | Why / where |
|---|---|---|---|
| Root model (`version`, `name`, `description`) | defined | same | one model per document · [§2](#2-document-shape) |
| `datasets` | defined | same | [§2.1](#21-dataset-entity) |
| `entities` (alias for `datasets`) | — | added (alias) | readability; `/google` only · [§5](#5-extensions) |
| field `name`, `label`, `display_name`, `dimension` (`is_time`), `extended_metadata` | defined | same | [§2.1.1](#211-field) |
| `datatype` + vocabulary | closed enum | same (case-insensitive in `/google`) | [§2.1.1](#211-field) |
| `primary_key`, `unique_keys` (field names) | defined | same; graph-bound stricter | graph nodes key on `primary_key`, and BigQuery edges join on it · [§2.1](#21-dataset-entity), [§4.1](#41-narrowings-stricter-than-ossie) |
| `extends` | — | added | class inheritance; native in `/google`, `GOOGLE` block in vanilla · [§2.1.2](#212-inheritance-extends), [§5](#5-extensions) |
| `abstract` | — | added | supertype with no table; `/google` only · [§5](#5-extensions) |
| relationship `name`, `from`, `to`, `cardinality` | defined | same | `ManyToOne` (default), `OneToMany`, `OneToOne`; self and opposite-direction allowed · [§2.2](#22-relationship) |
| relationship `from_columns` / `to_columns` (field names) | required | optional in `/google` | model before binding; none = logical edge · [§4.2](#42-relaxations-looser-than-ossie) |
| relationship `description` | — | added | native in `/google`, `GOOGLE` block in vanilla · [§2.2](#22-relationship), [§6](#6-the-extension-mechanism) |
| relationship M:N | — | not authorable (reserved) | no M:N syntax yet · [§2.2](#22-relationship) |
| entity-scoped and model-level `metrics`, `AGG(entity.metric)`, `source.<column>`, `display_name`, `extended_metadata` | defined | same; graph-bound stricter | a BigQuery graph measure binds one concrete leaf and reads fields only inside supported aggregates · [§2.3](#23-metric), [§4.1](#41-narrowings-stricter-than-ossie) |
| model-level metric `entity` anchor | — | added | native in `/google`, `GOOGLE` block in vanilla; forbidden on entity-scoped metrics · [§2.3](#23-metric), [§6](#6-the-extension-mechanism) |
| `expression` (`sql` + `nonportable_dialects`) | open dialect strings | stricter (`nonportable_dialects` closed to 9 SQL dialects) | rejects non-SQL dialects and `OSSIE_SQL_2026` inside `nonportable_dialects`; no bare-string shorthand · [§2.5](#25-expressions), [§4.1](#41-narrowings-stricter-than-ossie) |
| `actions` | — | added | write operations over the ontology; `/google` only · [§5](#5-extensions) |
| `constraints` | — | added | named invariants over the ontology; `/google` only · [§5](#5-extensions) |
| field `expression` (column binding) | required (`expression` object) | optional in `/google` | model before binding; each named profile binds or excludes it · [§2.5](#25-expressions), [§4.2](#42-relaxations-looser-than-ossie), [§7](#7-the-binding-layer) |
| `source` (table binding) | required (string or `{ kind: table, identifier: [...] }`) | stricter (string only in model and profile files); optional in `/google` | logical-only models; mapping sources refused on load and read by third-party `kcmd import` · [§4.1](#41-narrowings-stricter-than-ossie), [§4.2](#42-relaxations-looser-than-ossie), [§7.1](#71-table-sources) |
| `ai_context` (`instructions`, `synonyms`, `examples`) | `examples` are strings | same | [§2.4](#24-ai_context) |
| `nonportable_extensions` (`vendor_name`, mapping `data`) | the extension carrier | same for other vendors; a `GOOGLE` block is rejected under `/google` | another vendor's block is carried verbatim; `/google` writes `kcmd`'s additions as native keys · [§6](#6-the-extension-mechanism) |
| `deployments` | — | added | Ossie omits deployment; vanilla carries it in a `GOOGLE` block · [§5](#5-extensions), [§7.2](#72-deployments-and-deployment-targets) |
| binding profiles | — | added | one model, many stores; sibling files under `/google`, `GOOGLE` block under vanilla · [§7.3](#73-binding-profiles) |

## 4. Narrowings and relaxations

`kcmd` diverges from Ossie in two directions. **Narrowings** are where `kcmd`
is stricter: rules that can reject an otherwise-valid Ossie `0.3.0.dev0`
document at load or deploy time, making the forward direction in
[§1](#1-status-and-baseline) conditional. **Relaxations** apply only under
`0.3.0.dev0/google`: fields Ossie requires that `/google` makes optional (plus
case-insensitive `datatype`), so a relaxed `/google` model is not a valid
vanilla Ossie document until those fields are supplied and canonicalized.
Vanilla `0.3.0.dev0` enforces Ossie's required fields and canonical `datatype`
casing.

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
  every metric (entity-scoped or model-level, including `AGG(entity.metric)`
  compositions) MUST reference exactly one concrete leaf entity, so the metric
  can attach to one node table. *Why:* a graph measure binds to a single
  element. Spanner imposes no such rule (it has no measures). A metric that
  resolves to no entity or spans several is rejected at push.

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

- **A graph-bound relationship MUST have its join fields bound.** For any graph
  target, every relationship MUST supply both `from_columns` and `to_columns`
  (either in the model file or in the profile) before deploy. *Why:* the edge
  table needs both join keys.

- **A graph-bound concrete leaf dataset MUST declare a `primary_key`.** For a
  BigQuery or Spanner target, every concrete leaf dataset (non-abstract, and
  not extended by another dataset) MUST declare a `primary_key` in the model
  file (named profiles inherit it and must keep the model file's key shape when
  overriding). *Why:* a graph node table is keyed by the dataset's
  `primary_key`, and `unique_keys` do not stand in for it. A model with no
  deployments, an AlloyDB deployment, and a supertype extended by another
  dataset need none. A supertype forms no node table, abstract or not, so its
  label rides on its subtypes whether or not it declares a `primary_key`.

- **A sourced concrete dataset MUST bind every key and join field.** Whenever a
  concrete dataset declares a `source`, every field named in its `primary_key`,
  `unique_keys`, or relationship join lists (`from_columns`/`to_columns`) MUST
  declare an `expression`, even on a catalog-only push.

- **Graph key and join fields MUST each resolve to a distinct physical column.**
  For a BigQuery or Spanner graph target, every `primary_key` field of a
  concrete leaf dataset and every join field of a relationship between concrete
  leaves MUST resolve to a single physical column (not a computed expression).
  A join list may name each field once, and no two distinct fields in one
  `primary_key` or join list may resolve to the same physical column (ignoring
  ASCII case). *Why:* graph `KEY(...)` and edge `SOURCE KEY` / `DESTINATION KEY`
  clauses list distinct table columns.

- **A BigQuery graph-bound relationship MUST join on the referenced entity's
  primary key.** For a BigQuery target, a relationship's referenced join list
  (`to_columns` for `ManyToOne` and `OneToOne`, `from_columns` for `OneToMany`)
  MUST name **exactly** the `primary_key` fields of the referenced dataset, in
  any order: not a unique key, and not a superset of the primary key. *Why:*
  BigQuery accepts the DDL, but treats an edge as ambiguous when querying
  measures unless the referenced side matches the referenced node's
  `primary_key` alone (whereas Spanner Graph executes joins onto a unique key
  or extra columns).

- **Unknown keys are rejected.** Every object is validated closed: an unrecognized
  sibling key is a hard load error, not silently dropped. Combined with the
  version gate, this is how a native key under vanilla is caught. A `GOOGLE`
  `nonportable_extensions` block is rejected under `/google`, and on a field or
  entity-scoped metric under vanilla ([§6](#6-the-extension-mechanism)).

- **Duplicate names and namespace collisions are rejected.** A dataset, field,
  relationship, model-level metric, entity-scoped metric, action, or constraint
  name repeated within its scope is a hard load error. Any metric (entity-scoped
  or model-level) sharing a name (ignoring case) with a declared or inherited
  field on its owning dataset is rejected during push validation; the generated
  element would be ambiguous.

- **An unknown supertype is rejected.** An `extends` that names a dataset not in
  the model is rejected during push validation (see
  [§2.1.2](#212-inheritance-extends)).

- **A metric belongs to a concrete leaf.** Any metric (entity-scoped or
  model-level) whose owning entity is abstract, or extended by another entity,
  is rejected on every push.

- **Only the nine closed SQL dialects are accepted in `nonportable_dialects`.**
  An entry whose `dialect` is `OSSIE_SQL_2026`, `MDX`, `TABLEAU`, `MAQL`,
  `THOUGHTSPOT`, `DAX`, `SIGMA`, or any name outside the nine SQL dialects in
  [§2.5](#25-expressions) is a hard load error. *Why:* portable `OSSIE_SQL_2026`
  text belongs in top-level `sql`, and `kcmd` reads every `nonportable_dialects`
  entry as SQL.

- **Field expressions do not cross-reference entities or fields.** In a field's
  top-level `sql`, every qualified reference (including `source.<column>`) is
  refused. In `nonportable_dialects`, `BIGQUERY`, `SPANNER`, and `ANSI_SQL`
  field entries refuse references qualified by a declared dataset name, while
  leaving non-entity struct paths (such as `address.city`) and other dialects
  opaque ([§2.5](#25-expressions)).

- **Table sources MUST be strings in model and profile files.** Apache Ossie
  `0.3.0.dev0` allows a dataset's `source` to be a mapping table source
  (`{ kind: table, identifier: [...] }`). `kcmd` rejects mapping `source` values
  in vanilla and Google-flavor model files, profile files, and vanilla `GOOGLE`
  block profiles: concrete datasets MUST write a GCP resource name or Knowledge
  Catalog entry name, and abstract Google-flavor entities MUST omit `source`.
  Third-party `kcmd import` reads `{ kind: table, identifier: [...] }` as a bare
  table name and completes it with `--source-prefix` or entry-group lookup
  ([§7.1](#71-table-sources)).

- **Extension `data` MUST be a JSON-compatible plain mapping.** Every
  `nonportable_extensions[].data` MUST be a plain YAML mapping whose values are
  JSON-compatible (no non-finite numbers, no precision-losing numbers, no
  non-JSON YAML values) and whose keys contain no `__proto__` at any depth
  ([§6](#6-the-extension-mechanism)).

- **The model file's own table bindings MUST sit in one database.** Every
  `source` declared in the model file MUST belong to one database unit
  ([Sources](profiles.md#sources)). Every push checks this rule regardless of
  whether a deployment uses the model file's own bindings. *Why:* a single
  binding represents tables one query can reach, so tables in separate
  databases belong in separate binding profiles.

A diamond in a class hierarchy is allowed when both paths reach one
declaration: the resolver keeps that field once. A cycle in `extends` is
rejected, and so is a field that two ancestors which do not extend each other
both declare or both rebind. See [§2.1.2](#212-inheritance-extends).

### 4.2. Relaxations (looser than Ossie)

`0.3.0.dev0/google` relaxes Ossie by making physical binding fields optional
and accepting `datatype` in any letter case.

**Binding fields made optional to model before binding.** Ossie marks these
required; `0.3.0.dev0/google` accepts them as optional so a model can be
governed before it is bound (a purely *logical* model). At graph deploy a
non-abstract dataset must still declare a `source` (the corresponding narrowing
in [§4.1](#41-narrowings-stricter-than-ossie)). An omitted field `expression` or
relationship join field is not an error on a logical model: the field is
unbound, and each named profile binds it or names it in `fields_exclude`. A
concrete dataset that declares a `source`, however, MUST bind (`expression`)
every field named in its `primary_key`, `unique_keys`, or relationship join
lists (`from_columns`/`to_columns`), even on a catalog-only push. A relationship
with no join fields is a logical edge. A graph deployment that uses the model's
own bindings needs every field of a concrete leaf dataset bound. A BigQuery or Spanner graph
deployment also needs a `primary_key` on every concrete leaf dataset in the
model file, and a BigQuery deployment needs each relationship's referenced join
list to name exactly the referenced dataset's `primary_key` fields
([§4.1](#41-narrowings-stricter-than-ossie)).

- **`source` on a dataset**: required in Ossie; optional under `/google`. A
  non-abstract dataset bound for a graph MUST still declare one.
- **`expression` on a field**: required in Ossie; optional under `/google`. A
  field with no `expression` is unbound; supply the column in a binding profile
  to bind it.
- **`from_columns` / `to_columns` on a relationship**: both required in Ossie;
  `/google` allows both omitted (a logical edge).

**Case-insensitive `datatype`.** Under `0.3.0.dev0/google`, `datatype` accepts
any letter case of the closed vocabulary in [§2.1.1](#211-field) (such as
`integer` or `STRING`); vanilla `0.3.0.dev0` requires the canonical spelling.

These relaxations hold only under `0.3.0.dev0/google`. A vanilla `0.3.0.dev0`
document binds every `source`, field `expression`, and join field and writes
each `datatype` in its canonical case, as Ossie requires.

The operational form of every rule in this section (hard error vs.
skip-with-warning, and the exact message) is in
[Reference → Validation](reference.md#validation).

## 5. Extensions

Constructs `kcmd` adds beyond Ossie. Where a construct has a vanilla form, it is
carried in `nonportable_extensions` so an Ossie-only tool still reads the
document ([§6](#6-the-extension-mechanism)).

- **`entities` as an alias for `datasets` (extended profile only).** Under
  `0.3.0.dev0/google` a model MAY spell its datasets `entities:` instead of
  `datasets:`; setting both is an error. The two spellings have identical
  meaning. Under vanilla Ossie the key is not accepted; use `datasets`. `kcmd`'s
  pull always emits `entities` for Google-flavor models.

- **`extends` on a dataset.** Class inheritance: a subtype names its supertype
  datasets. Ossie `0.3.0.dev0` has no inheritance construct, so `extends` is a
  native key under `0.3.0.dev0/google` and rides in a `GOOGLE`
  `nonportable_extensions` block on the dataset under vanilla `0.3.0.dev0`
  ([§6](#6-the-extension-mechanism)). See [§2.1.2](#212-inheritance-extends).

- **`abstract: true` on a dataset (extended profile only).** Marks a concept with
  no physical table (typically an `extends` supertype). An abstract dataset
  produces no node table and MUST NOT declare a `source`, keys, field
  expressions, or entity-scoped metrics. Accepted only under
  `0.3.0.dev0/google`.

- **`deployments`.** Named deployments, each pairing a physical `target`
  resource name with an optional `profile` name, as a first-class model-level
  key under `0.3.0.dev0/google`. Under vanilla `0.3.0.dev0`, the model's
  deployments are written in a `GOOGLE` `nonportable_extensions` block whose
  `data` mapping carries `deployments: [{name: "…", target: "…", profile: "…"}]`
  ([§6](#6-the-extension-mechanism)). Grammar in
  [§7.2](#72-deployments-and-deployment-targets).

- **`description` on a relationship.** Ossie `0.3.0.dev0` `Relationship` has no
  `description` key. Under `0.3.0.dev0/google`, `description` is a native key on
  a relationship; under vanilla `0.3.0.dev0`, it rides in a `GOOGLE`
  `nonportable_extensions` block on the relationship.

- **`entity` on a model-level metric.** An explicit entity anchor for a
  model-level metric whose expression references no entity (such as `COUNT(*)`).
  Native under `0.3.0.dev0/google`; rides in a `GOOGLE`
  `nonportable_extensions` block on the model-level metric under vanilla
  `0.3.0.dev0`. Forbidden on entity-scoped metrics.

- **`actions` (extended profile only).** Model-level write operations, the
  write-side counterpart to a metric. An action names an operation, points at
  the executor that performs it, and types each parameter against the ontology.
  Every parameter carries one scalar value and MUST settle on one scalar
  datatype: it either projects a field (naming `concept` and `field`, or
  the one-key shorthand `field: Concept.field`, whose datatype, description,
  label, and AI context it takes) or declares a scalar `type` (or `datatype`)
  of its own. Naming an entity or a relationship as a `type` warns at load and
  is rejected during push validation; restating `type` or `datatype` beside
  `concept`/`field` is a **hard load error**, because
  the field is the one place the datatype is stated. Its optional `guards`
  lists, by name, the constraints that gate it; each name MUST resolve to a
  constraint the same model declares, and a repeated name is a **hard load
  error**. Its optional `affects` lists what the call changes. Each entry is
  either a bare concept name or a record (`{concept, operation?, fields?}`),
  and both forms normalize to the same thing. Every `concept` MUST resolve to an
  entity or a relationship the same model declares. `operation` is drawn from
  one closed vocabulary: `create`, `modify`, or `delete`. `fields` MUST name
  fields of the concept; a relationship declares no fields of its own, so an
  entry on a relationship names no `fields`. `fields` MUST NOT accompany a
  `delete`, which takes the whole instance. A repeated concept-and-operation
  pair is a **hard load error**. Accepted only under `0.3.0.dev0/google`.
  `kcmd` publishes an action and never calls its executor, so `affects` is the
  author's declaration and nothing verifies it against what the executor does.
  See [Modeling write operations](actions.md).

  An executor is a **physical binding**, not part of the declaration: it is
  OPTIONAL on the action, and a [binding profile](profiles.md) MAY supply or
  replace it, as it supplies an entity's `source`. An action a profile does not
  mention keeps the model's executor; `executor: null` in a profile withdraws
  it. An action in a model a profile names MUST NOT declare a `sql` executor;
  merging such a model is a **hard error**. The other three kinds MAY be
  declared in the model and replaced per profile. An action left with no
  executor is declared and not performable under that binding, which the
  availability pass reports; it is not an error.

  An executor, where one is written, MUST declare exactly one kind. Three of
  them (`mcp`, `rest`, and `grpc`) name a system that performs the write; the
  fourth, `sql`, carries the write itself as an ordered list of `statements`.
  Each statement MUST be a single `INSERT`, `UPDATE`, or `DELETE`, MUST NOT
  contain a `;` other than a trailing one, and MUST reference only `@parameter`
  names the action declares. Those rules let every value be bound rather than
  interpolated, so an argument cannot reach the store as SQL. Where the key of
  an inserted row comes from is the statement's own business, and `affects` has
  no bearing on it.

- **`constraints` (extended profile only).** Model-level named invariants over
  the ontology, accepted only under `0.3.0.dev0/google`. Each states exactly
  one condition, in one body.

  **`judgment`** is the rule in words, settled by a language model reading the
  attempted call: whether a discount is justified by the reason given, whether a
  refund note explains the exception it claims, whether a credit stays under a
  ceiling. Field names in a judgment are written model-qualified
  (`Order.discount_reason` rather than "the reason"), so the reference is
  checked against the model and lives in the sentence that uses it. A constraint
  declaring no judgment is rejected during push validation.

  `judgment` is the only body a constraint has, which puts a model call on every
  guarded write and means a threshold a subtraction would settle identically can
  come back differently twice. [Actions → What a judgment
  costs](actions.md#what-a-judgment-costs) says where that leaves a rule.
  `expression` is a reserved key: a document stating one is refused with a
  sentence telling the author to restate the rule in words.

  A policy that branches (for example, holding a large refund for a director,
  refusing a disguised one, and reporting a vague reason) becomes one constraint
  per branch, each with its own name, `on_violation`, and `severity`, which
  `guards` on the action lists together. That keeps each branch independently
  searchable, revisable, and owned. [Actions: A credit policy, worked
  through](actions.md#a-credit-policy-worked-through) works a credit policy
  through end to end.

  A constraint takes effect only where something references it. Declaring one
  adds a rule to the catalog and refuses nothing, so publishing a rule cannot
  change what an already-working call does. `guards` on an action is the only
  reference the model defines, and it is where a rule over an action's
  parameters belongs, having no other moment to run. A rule that turns on a
  stored value can be declared there too, but nothing fetches that value: a
  judge is given the rule, the action, and the arguments, so such a rule is
  recorded rather than enforced, and its enforcement belongs in your schema.
  Rules in [Reference → Validation](reference.md#validation).

  A constraint says two things about a violation, under two separate keys.
  **`on_violation`** is what a violation does to the write that tripped it:
  `reject` refuses it outright and nobody may approve it, `escalate` holds it
  for a human decision, `warn` lets it proceed and reports it. It is required.
  **`severity`** is how grave a violation is (`critical`, `high`, `medium`, or
  `low`) for ranking and reporting. It is optional, carries no default, and
  nothing ranks or routes on it yet.

  When an action's `guards` names several constraints and a write violates more
  than one, the strictest outcome among them applies: any `reject` refuses the
  call, failing that any `escalate` holds it, failing that any `warn` lets it
  through with the violations reported.

  A constraint MUST state `on_violation`, and it MAY be any of the three words.
  Omitting the key is an error.

- **Binding profiles.** A separate sibling file under `/google` (or a `profiles`
  list in the model's `GOOGLE` block under vanilla) that supplies only the
  physical bindings, so one logical model serves several stores
  ([§7.3](#73-binding-profiles)).

One construct is reserved rather than added. `0.3.0.dev0` has **no authorable
M:N relationship syntax**. The construct is under consideration for a future
version and is not part of the format today.

## 6. The extension mechanism

The `version` selects **one** of two mutually exclusive extension surfaces. A
document writes `kcmd`'s extensions in `GOOGLE` `nonportable_extensions` blocks
*or* as native keys, never both. Which surface applies is a property of the
version, not a per-key choice.

**Vanilla `0.3.0.dev0`: the `nonportable_extensions` carrier.** Under vanilla
Ossie every `kcmd` extension rides in Ossie's `nonportable_extensions` field. An
entry is:

```yaml
nonportable_extensions:
  - vendor_name: GOOGLE       # the namespace
    data:                     # a plain YAML/JSON mapping (not a JSON string)
      deployments:
        - name: analytical
          target: bigquery.googleapis.com/projects/acme/datasets/sales/propertyGraphs/sales
```

`nonportable_extensions` MAY appear on the model, a dataset, a field, a
relationship, an entity-scoped metric, and a model-level metric. `data` MUST be
a plain YAML/JSON mapping whose values are JSON-compatible (no non-finite
numbers, no numbers whose value changes when serialized to JSON, no non-JSON
YAML values, and no `__proto__` keys at any depth). `kcmd` reads a `GOOGLE`
block's payload into the model when it parses the document, and carries any
other vendor's block verbatim. A `GOOGLE` block MUST NOT appear on a field or an
entity-scoped metric, because `kcmd` defines no extension at either level.
Another vendor's block MAY appear there. One object MAY carry more than one
`GOOGLE` block; `kcmd` merges their keys and rejects a key that two of them set.
`vendor_name` matches `GOOGLE` in any letter case, so `Google` and `google` name
the same vendor. A model file that `pull` rebuilds from the catalog writes the
vendor name as `GOOGLE`.

An Ossie-only tool treats a `GOOGLE` block as a vendor extension it does not
recognize and passes it through unchanged, so a vanilla `kcmd` model is still a
valid Ossie document, and stripping the `GOOGLE` blocks yields plain Ossie. The
native keys (`entities`, `deployments`, `extends`, `abstract`, model-level
metric `entity`, relationship `description`, `actions`, `constraints`) are **not
accepted** under vanilla:
each is rejected with a message naming the `GOOGLE` `nonportable_extensions`
block or `0.3.0.dev0/google` ([§4.1](#41-narrowings-stricter-than-ossie)).
Inline `profiles` and the retired `deployment_target` key are rejected in both
flavors.

**Extended `0.3.0.dev0/google`: native keys.** Under the extended profile the
same information is written as first-class keys (`entities`, `deployments`,
`extends`, `abstract`, relationship `description`, model-level metric `entity`,
`actions`, and `constraints`) and sibling `<model>.profile.<name>.yaml` files.
There is therefore nothing left for a `GOOGLE` block to carry, and one is **not
accepted** under `/google`. Another vendor's block is accepted on the model, a
dataset, a field, a relationship, an entity-scoped metric, and a model-level
metric, as under vanilla, and carried verbatim. This is the profile `kcmd`'s own
tools emit: readable, but no longer a vanilla-Ossie document.

**Converting between the two** is the `version` plus a mechanical fold between
vanilla `GOOGLE` blocks and `/google` native keys or profile files:

- **Model `GOOGLE` block:** `data: { profiles: […], deployments: […] }` folds to
  `<model>.profile.<name>.yaml` sibling files and a native `deployments:` key
  under `/google`, and back.
- **Dataset `GOOGLE` block:** `data: { extends: ["…"] }` folds to `extends:` on
  the entity, and back.
- **Relationship `GOOGLE` block:** `data: { description: "…" }` folds to
  `description:` on the relationship, and back.
- **Model-level metric `GOOGLE` block:** `data: { entity: "…" }` folds to
  `entity:` on the model-level metric, and back.

Both flavors describe the same model. The `entities` spelling, `abstract`,
`actions`, and `constraints` have no vanilla form. What survives a push and a
pull through each surface is in [What push and pull preserve](fidelity.md).

## 7. The binding layer

Ossie already binds a model to physical data: a dataset names a `source` table
and a field names a column `expression`. Those are Ossie-native, not `kcmd`
additions. What `kcmd` adds is the layer that says **where a model deploys** and
lets **one logical model serve several stores**:

- **`deployments` on the model**: where the model deploys and which profile
  each deployment uses. A `kcmd` extension; Ossie has no deployment construct
  ([§7.2](#72-deployments-and-deployment-targets)).
- **binding profiles**: a separate document (or `GOOGLE` block list under
  vanilla) that varies the physical bindings per store. A `kcmd` extension
  ([§7.3](#73-binding-profiles)).
- **an unbound field**: a field with no column under a given binding, expressed
  by omitting its `expression` (there is no `unbound` flag).

`0.3.0.dev0/google` also **relaxes** `source`, field `expression`, and
relationship join fields (`from_columns`/`to_columns`) from required to optional
([§4.2](#42-relaxations-looser-than-ossie)), so a model with none of them is a
complete *logical* model that can be governed in Knowledge Catalog as-is. The
bindings are required only to deploy to a store.

In `0.3.0.dev0`, keys (`primary_key`, `unique_keys`) and relationship join lists
(`from_columns`, `to_columns`) name **logical fields** rather than physical
columns. A profile inherits them from the model file when omitted, and overrides
`source`, field `expression`, and action `executor` (plus optional key/join
field overrides that keep the model file's key shape) per store.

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
schema, is rejected. A mapping `source` (including Apache Ossie's
`{ kind: table, identifier: [...] }` table source object) is rejected in model
files, profile files, and vanilla `GOOGLE` block profiles; on a concrete dataset
write a GCP resource name or Knowledge Catalog entry name instead, and on an
abstract Google-flavor entity omit `source`. Third-party `kcmd import` accepts
`{ kind: table, identifier: [...] }` and completes it into a string source
([Reference: import](reference.md#import)).
[profiles.md](profiles.md#sources) lists every accepted
store. Ossie requires `source` on every dataset; `/google` relaxes it to
optional ([§4.2](#42-relaxations-looser-than-ossie)) so a purely logical model
loads, but a non-abstract dataset in a model bound for a graph MUST have one.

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
# BigQuery Graph (analytical)
bigquery.googleapis.com/projects/<p>/datasets/<d>/propertyGraphs/<g>

# Spanner Graph (operational)
spanner.googleapis.com/projects/<p>/instances/<i>/databases/<db>/graphs/<g>

# AlloyDB database (runtime store; no property-graph DDL deployed on push)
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
in a `GOOGLE` `nonportable_extensions` block ([§6](#6-the-extension-mechanism)).

### 7.3. Binding profiles

A **binding profile** is a separate document that supplies only the physical
bindings for a model, so one logical model can deploy to several stores from one
definition. A profile:

- MUST set only physical-binding keys: `source`, `primary_key`, `unique_keys`,
  `fields`, and `fields_exclude` on an entity; `entities_exclude` at the profile
  root; `from_columns` and `to_columns` on a relationship; `expression` on a
  field; `executor` on an action; and `metrics_exclude` (naming `<metric>`,
  `<entity>.<metric>`, or `"*"`). Setting any logical key (a new field, a
  datatype, `display_name`, `extended_metadata`, a relationship's endpoints or
  `cardinality`, an action's `guards`, and so on) in a profile is an error: the
  logical model owns those.
- MAY exclude concrete entities with `entities_exclude` (a list of declared
  concrete entity names; `"*"` is not supported, and `datasets_exclude` is
  rejected). No entity may appear twice in `entities_exclude` or in both
  `entities` and `entities_exclude`. Abstract entities cannot be listed. Every
  concrete entity in the model MUST appear in either `entities` or
  `entities_exclude`, and at least one concrete leaf entity MUST remain bound.
  Relationships touching an excluded entity MUST be omitted from `relationships`
  and are pruned when the profile applies. Entity-scoped metrics on an excluded
  entity and model-level metrics anchored to or referencing an excluded entity
  (including through `AGG(entity.metric)`) MUST be listed in `metrics_exclude`
  (or covered by `"*"`). An excluded concrete ancestor of an active or abstract
  subtype remains as a label-only declaration with its bindings stripped so the
  subtype keeps inheriting its fields and label, while excluding all concrete
  subtypes of a concrete supertype does not promote that supertype into a graph
  node table. Knowledge Catalog does not store `entities_exclude` yet.
  `kcmd push` (including `--deployment` and `--no-deployment`) and
  `kcmd import --input first-party` (with or without `--transpile`, writing
  no files) reject any named profile with non-empty `entities_exclude`.
  `kcmd profiles` prints the profile coverage along with `push rejects:` and
  exits non-zero. `kcmd skills-generate` and `kcmd profiles --print-store`
  accept non-empty `entities_exclude`. Empty `entities_exclude: []` is
  accepted as a no-op everywhere.
- binds by `name` at each level, including a field the entity inherits. It is an
  overlay: a field the profile does not name keeps the model file's binding, and
  a field in `fields_exclude` is left **unbound** for that profile; there is no
  `unbound` flag. A field whose expression reads a column MUST be restated or
  excluded, because that column belongs to the model file's table. A constant
  expression that reads no column carries over. An action the profile does not
  mention keeps the model's executor, and `executor: null` withdraws it.
- inherits `primary_key`, `unique_keys`, and relationship
  `from_columns`/`to_columns` from the model file when omitted. When a profile
  states `primary_key` or `unique_keys`, it MUST keep the model file's key shape
  (it cannot add keys the model file omitted, and must match the field count of
  `primary_key` and of each `unique_keys` entry in order). When a profile
  overrides a relationship's join fields, it MUST state both `from_columns` and
  `to_columns` together. A profile MUST NOT name any effective key or join field
  in `fields_exclude`.
- MUST write each field's `expression` as an object (`sql`,
  `nonportable_dialects`, or both), as in a model file ([§2.5](#25-expressions)).
  Bare-string expressions are not accepted.

The model document lives at `catalog/EntryGroups/<entryGroup>/<model>.yaml`
(sidecar files `*.aspects.yaml` / `*.overview.yaml` are not models). For a
`0.3.0.dev0/google` model, profiles live beside it as
`catalog/EntryGroups/<entryGroup>/<model>.profile.<name>.yaml` and MUST obey the
[profile file rules](profiles.md#file-layout).

A vanilla `0.3.0.dev0` model lists its profiles instead in a `GOOGLE`
`nonportable_extensions` block on the model, as `data: { profiles: [...] }`,
each with the keys a profile file takes
([Appendix: a complete vanilla model](#appendix-a-complete-vanilla-model)).
The full merge behavior and worked examples are in
[Binding profiles](profiles.md).

## 8. Versioning and compatibility policy

- **What declaring a version guarantees.** The constructs in
  [§2](#2-document-shape) and the extensions in [§5](#5-extensions) are what
  `kcmd` reads and writes. The `version` is a **gate**, not advice: it is
  required, must be `0.3.0.dev0` or `0.3.0.dev0/google`, and selects the legal
  extension surface ([§6](#6-the-extension-mechanism)); any other value is a hard
  error.

- **When Ossie changes.** A new Ossie construct is added to
  [§3](#3-conformance-summary) as a row: *same* if adopted unchanged,
  *stricter* if narrowed. Growth is a table entry, not a rewrite; this
  document's size tracks `kcmd`'s decisions, not Ossie's surface.

- **Forward direction of each extension.** A native `/google` key is either a
  candidate to upstream into Ossie (for example, `deployments` or `entities`) or
  a Google-store specific that stays `kcmd`'s own. The vanilla version stays a
  strict Ossie superset: its only extension is the `GOOGLE`
  `nonportable_extensions` carrier, and constructs with no vanilla form
  (`abstract`, `actions`, `constraints`, the `entities` spelling) are
  unavailable there; a model that needs them uses `0.3.0.dev0/google`.

- **Reserved constructs.** A many-to-many (M:N) relationship is reserved. It is
  under consideration for a future version and cannot be authored today, so a
  document MUST NOT rely on it in `0.3.0.dev0`.

## Appendix: annotated example

A logical model plus one sibling binding profile file. This example shows the
full `0.3.0.dev0/google` surface, including `display_name`, `extended_metadata`,
and `cardinality`. Knowledge Catalog does not store those three keys yet, so
omit them to push today.

```yaml
# catalog/EntryGroups/sales/sales.yaml: the logical model and its named deployments
# (table and column bindings live in the sibling profile below; see §7)
version: "0.3.0.dev0/google"
name: sales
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
      - name: net_amount
        datatype: Decimal
        display_name: "Net amount"
        extended_metadata:
          default_aggregation: sum
          group_labels: [Financials]
    metrics:
      - name: revenue
        display_name: "Order revenue"
        extended_metadata:
          desired_direction: higher_is_better
        expression:
          sql: SUM(net_amount)
          nonportable_dialects:
            - { dialect: BIGQUERY, expression: "SUM(net_amount)" }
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
    cardinality: ManyToOne
metrics:
  - name: total_revenue
    expression:
      sql: AGG(orders.revenue)
      nonportable_dialects:
        - { dialect: BIGQUERY, expression: "SUM(orders.net_amount)" }
```

```yaml
# catalog/EntryGroups/sales/sales.profile.analytical.yaml: physical binding only
# Keys (primary_key) and join fields (placed_by) are inherited from sales.yaml.
name: analytical
entities:
  - name: orders
    source: bigquery.googleapis.com/projects/acme/datasets/raw/tables/orders
    fields:
      - name: order_id
        expression: { nonportable_dialects: [{ dialect: BIGQUERY, expression: o_id }] }
      - name: customer_id
        expression: { nonportable_dialects: [{ dialect: BIGQUERY, expression: o_cust_id }] }
      - name: net_amount
        expression: { nonportable_dialects: [{ dialect: BIGQUERY, expression: o_net }] }
  - name: customer
    source: bigquery.googleapis.com/projects/acme/datasets/raw/tables/customer
    fields:
      - name: customer_id
        expression: { nonportable_dialects: [{ dialect: BIGQUERY, expression: c_id }] }
      - name: name
        expression: { nonportable_dialects: [{ dialect: BIGQUERY, expression: c_name }] }
```

## Appendix: a complete vanilla model

This appendix writes the annotated example's model in vanilla `0.3.0.dev0`, as
one file, and adds a Spanner deployment. Like the example above, it includes
`display_name`, `extended_metadata`, and `cardinality`. Knowledge Catalog does
not store those three keys yet, so omit them to push today. A vanilla model
binds every `source`, field `expression`, and join field inline, as Ossie
requires. Those inline
bindings are the `default` profile. Here they bind the BigQuery tables, so the
`analytical` deployment names no profile. The `GOOGLE` block under
`nonportable_extensions` carries the `analytical` and `operational` deployments
and the `operational` profile, which binds Spanner tables and excludes every
metric. Its `data` is a plain YAML mapping. Every field `expression` in the
model and in the `GOOGLE` block profile uses the `0.3.0.dev0` expression object
form.

```yaml
# catalog/EntryGroups/sales/sales.yaml
version: "0.3.0.dev0"
name: sales
datasets:
  - name: orders
    source: bigquery.googleapis.com/projects/acme/datasets/raw/tables/orders
    primary_key: [order_id]
    fields:
      - name: order_id
        datatype: Integer
        expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: o_id }] }
      - name: customer_id
        datatype: Integer
        expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: o_cust_id }] }
      - name: net_amount
        datatype: Decimal
        display_name: "Net amount"
        extended_metadata:
          default_aggregation: sum
          group_labels: [Financials]
        expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: o_net }] }
    metrics:
      - name: revenue
        display_name: "Order revenue"
        extended_metadata:
          desired_direction: higher_is_better
        expression:
          sql: SUM(net_amount)
          nonportable_dialects:
            - { dialect: ANSI_SQL, expression: "SUM(net_amount)" }
  - name: customer
    source: bigquery.googleapis.com/projects/acme/datasets/raw/tables/customer
    primary_key: [customer_id]
    fields:
      - name: customer_id
        datatype: Integer
        expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: c_id }] }
      - name: name
        datatype: String
        expression: { nonportable_dialects: [{ dialect: ANSI_SQL, expression: c_name }] }
    ai_context:
      synonyms: [client, account]
relationships:
  - name: placed_by
    from: orders
    to: customer
    from_columns: [customer_id]
    to_columns: [customer_id]
    cardinality: ManyToOne
metrics:
  - name: total_revenue
    expression:
      sql: AGG(orders.revenue)
      nonportable_dialects:
        - { dialect: ANSI_SQL, expression: "SUM(orders.net_amount)" }
nonportable_extensions:
  - vendor_name: GOOGLE
    data:
      deployments:
        - name: analytical
          target: bigquery.googleapis.com/projects/acme/datasets/sales/propertyGraphs/sales
        - name: operational
          target: spanner.googleapis.com/projects/acme/instances/ops/databases/sales/graphs/sales
          profile: operational
      profiles:
        - name: operational
          entities:
            - name: orders
              source: spanner.googleapis.com/projects/acme/instances/ops/databases/sales/tables/Orders
              fields:
                - name: order_id
                  expression: { nonportable_dialects: [{ dialect: SPANNER, expression: OrderId }] }
                - name: customer_id
                  expression: { nonportable_dialects: [{ dialect: SPANNER, expression: CustomerId }] }
                - name: net_amount
                  expression: { nonportable_dialects: [{ dialect: SPANNER, expression: NetAmount }] }
            - name: customer
              source: spanner.googleapis.com/projects/acme/instances/ops/databases/sales/tables/Customers
              fields:
                - name: customer_id
                  expression: { nonportable_dialects: [{ dialect: SPANNER, expression: CustomerId }] }
                - name: name
                  expression: { nonportable_dialects: [{ dialect: SPANNER, expression: FullName }] }
          metrics_exclude: "*"
```

The annotated example keeps its bindings in a profile file, so it needs
`0.3.0.dev0/google`.
