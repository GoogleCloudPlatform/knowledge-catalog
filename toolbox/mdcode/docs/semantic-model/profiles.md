# One logical model, many physical bindings

> **Scope.** Each entry in `deployments` answers two questions that are easy to
> conflate: where the model is *published*, and where it *runs*.
>
> `kcmd push` publishes to Knowledge Catalog and deploys each selected
> BigQuery Graph or Spanner Graph deployment bound with its `profile` (see
> [Reference → push](reference.md#push)).
>
> An action's statements run against whatever store the profile binds. All
> three backends execute SQL DML, so all three can carry a write. What differs
> is the **push**: an AlloyDB target runs and does not deploy a graph on push,
> because AlloyDB has no property-graph DDL for a push to deploy, while Spanner
> and BigQuery do both.
>
> A profile's sources take the forms listed under [Sources](#sources). A source
> in any other form is rejected.

A semantic model describes a business logically — its entities, the
relationships between them, and the metrics over them — independent of where the
data physically lives. A **binding profile** maps that one logical model onto a
concrete set of sources. You keep the model as a single canonical definition and
select a profile per scenario; a profile changes only where each entity reads
from, never what the model means. Because every profile shares one model,
`Customer`, `revenue`, and each relationship mean the same thing whichever
profile serves them.

## Why a model gets more than one binding

The same concept usually lives in more than one system, and a profile binds the
model to one of them. The systems differ along whatever axis matters to you:

- **Different backends for different consumers.** A live operational store —
  AlloyDB, Spanner, a SaaS API — holds the `Customer` an agent reads to check
  current state before it acts, and writes back to. An analytics warehouse such
  as BigQuery holds a copy of that same `Customer`, scaled for reporting, that
  dashboards and conversational-analytics agents read. One profile binds each,
  and every consumer inherits the same metric definitions, so `revenue` is
  computed the same way wherever it is asked.
- **Different environments of one backend.** A dev, staging, and prod copy of one
  store are three profiles that differ only in the project they point at.
- **Different physical layouts.** The same model can bind an Iceberg copy read
  through BigLake, or a partner's differently-named schema.

A profile is a named binding, and its meaning is yours to decide; the cases above
only illustrate the range. You author the model once and choose the profile when
you deploy or query.

## How it works: a logical model and its bindings

A model and its profiles form a class hierarchy, the same way an entity
`extends` a supertype:

- The **logical model** (`<model>.yaml`) is the **base**: the complete
  declaration — entities, fields, relationships, metrics, the grain, the
  graph shape, and the named `deployments` — with no physical binding required.
- A **binding profile** (`<model>.profile.<name>.yaml`) is a **subclass**: it
  supplies the physical facets the logical model leaves open, such as each
  entity's `source` and key columns, each field's column or computation, and
  each relationship's join columns.
- `kcmd push` (or `kcmd push --deployment <name>`) **applies** each deployment's
  profile onto the logical model — matching entities, fields, relationships, and
  actions **by name** — and deploys the result to the deployment's `target`. A
  profile is never deployed alone: the logical model supplies every declaration,
  and the profile supplies the bindings its store provides.

A binding may also sit inline in the logical model, as the profile named
`default`. The layout on this page keeps the logical
model standalone and each binding in its own file, so the split between logical
and physical is visible on disk.

## Sources

Each entity names where its data lives with `source`. A Google Cloud table is
written as its GCP resource name, with no leading `//`, such as
`bigquery.googleapis.com/…`, `biglake.googleapis.com/…`,
`spanner.googleapis.com/…`, `alloydb.googleapis.com/…` or
`cloudsql.googleapis.com/…`, and is read with ambient IAM. A resource URI (the
name with a leading `//`) or a Knowledge Catalog name such as
`bigquery:<p>.<d>.<t>` is rejected, and the error names the resource name to
write when there is one. A table outside Google Cloud is written as the entry
name of its Knowledge Catalog entry,
`projects/<p>/locations/<l>/entryGroups/<g>/entries/<id>`, and takes the
dialect its entry records (see [Validation](reference.md#validation)). An
entry whose `fullyQualifiedName` names something other than a table or view,
such as a schema, is rejected. A name
under a prefix such as `snowflake:` or `databricks:table:` is rejected. A
Bigtable or Dataproc Metastore table is rejected too, since the preview does
not support them yet. An entry name in a system entry group, such as
`@bigquery`, is rejected with an error that says what to write instead. A bare
table name, a query, and any other prefix are rejected. A resource name or
entry name with double quotes or backticks in it is rejected too, and the
error gives the name without them when there is one. The table's own name, the
last part of its resource name, may hold a space anywhere but at its end, as in
`…/tables/order items`. No other part of a source may hold whitespace. The
source also fixes the profile's SQL dialect, so every field the profile binds
needs an expression in that dialect or in `ANSI_SQL`.

A Cloud SQL table's resource name is
`cloudsql.googleapis.com/projects/<p>/locations/<l>/instances/<i>/databases/<db>/tables/<t>`
for MySQL, or `…/databases/<db>/schemas/<s>/tables/<t>` for PostgreSQL and SQL
Server. The name cannot tell PostgreSQL from SQL Server, so `kcmd` reads
the dialect from the table's Knowledge Catalog entry in the `@cloudsql` entry
group: a `cloudsql-mysql-table` entry gives `MYSQL`, `cloudsql-postgresql-table`
gives `POSTGRES` and `cloudsql-sqlserver-table` gives `SQLSERVER`, and the
matching `-view` entry types give the same dialects. `kcmd push`,
`kcmd profiles` and `kcmd skills-generate` look each table up once before they
load the model. The entry exists only when the instance has Dataplex
integration turned on (`gcloud sql instances patch <i>
--enable-dataplex-integration`), and the catalog can take a while to list a new
table. When the entry cannot be read, the command stops.
`kcmd profiles --print-store` stops too. `kcmd import` reads it too, and when
it cannot, it warns and skips the checks that need the dialect. The message
says why the entry cannot be read. `kcmd` looks up the entries of the table's
instance, database and schema, and reports the first of these that holds:

1. The instance's entry cannot be read. The project ID, the region or the
   instance name may be wrong, or the caller may not be allowed to read the
   entry.
2. The table's name does not fit the engine the instance's entry gives. A
   MySQL table's name has no schema. A PostgreSQL or SQL Server table's name
   has one. For a name with no schema, the message names the engine's default
   schema: `schemas/public/` for PostgreSQL and `schemas/dbo/` for SQL Server.
3. The instance's entry says Dataplex integration is off. The message gives
   the command that turns it on.
4. The database's entry cannot be read. The database may not exist, or it may
   be too new to be in the catalog yet.
5. The schema's entry cannot be read. The schema may not exist, or it may be
   too new to be in the catalog yet.

When every part can be read, the table may not exist, or it may be too new to
be in the catalog yet. When one of these lookups fails in another way, such as
with another HTTP status or with no answer, the message says `kcmd` could not
tell why and gives that lookup's error.

The message ends with Dataplex's text for the refused lookup it reports, when
that text says more than Dataplex's generic denial, "Permission denied on
resource … (or it may not exist)". The lookup is the instance's, the
database's or the schema's, or the table's own when every part can be read.
Dataplex's other texts name causes `kcmd` cannot see, such as the Dataplex API
being turned off in the project the call is billed to.

A Spanner database is GoogleSQL or PostgreSQL, and the resource name cannot
tell which, so `kcmd` reads each database's `databaseDialect` with the Spanner
API: `GOOGLE_STANDARD_SQL` gives `SPANNER` and `POSTGRESQL` gives `POSTGRES`.
Push and `kcmd profiles` read each database once before they load the model,
which needs `spanner.databases.get` on it. When the database cannot be read,
the command stops and says so. `kcmd profiles --print-store` reads it too, and
when it cannot, it skips the checks that need the dialect. `kcmd import` reads
it too, and when it cannot, it warns and skips the checks that need the
dialect.

A message about a Cloud SQL, Spanner or third-party table whose dialect cannot
be read starts with the files that write the table, in brackets, as push's
other messages do. A model file is named by its document name, such as
`[shop]`, and a profile file by its file name, such as `[shop.profile.pg.yaml]`.
A Spanner database gets one message, which lists every file that writes one of
its tables.

A profile's sources all sit in one database, meaning the system one query can
reach: all of BigQuery, one Spanner, AlloyDB or PostgreSQL database, one MySQL
or SQL Server instance, one Snowflake account, or one Databricks metastore. The
model file's own bindings sit in one database too, and every push checks them,
whether or not a deployment uses them.
These units are the same in Cloud SQL and outside it, but a Cloud SQL table and
a table outside Cloud SQL are never in one database. `kcmd` reads a third-party
table's database from its entry's `fullyQualifiedName`. When the entry has
none, the table counts in one database with the other tables of its system.
BigQuery runs each query in one location, so push also refuses a profile whose
BigQuery and BigLake tables share no location. A BigLake table can be queried in
any replica region of its catalog. A `US` catalog with replicas in `us-central1`
and `us-east1` therefore joins datasets in either region. It cannot join a
dataset in the `US` multi-region. `--skip-source-check` skips this check, but
a BigQuery deployment still checks the location of each table it reads. A
profile moves an entity between stores by swapping its source and, when the
two stores shape the data differently, the column each field reads.

## What a profile may change — the contract

A model separates two things. **Declaration** is logical: which entities,
fields, relationships, and metrics exist, what each means, how each metric
computes, the grain, and the graph shape. The logical model owns all of it.
**Binding** is physical: which store each entity reads from, which column each
field reads, and how each action performs its write. A profile sets binding and
leaves declaration alone.

| A profile **may** set (physical binding) | A profile **may not** touch (logical, in the model) |
|---|---|
| an entity's `source` (its store URI) | which entities, fields, relationships, metrics, or actions exist, and what each means |
| a field's column or computation (its `expression`), for a field the entity declares or inherits | a field's `label`, `description`, `dimension`, `datatype` |
| whether a field is bound at all under this profile (`fields_exclude`) | the graph shape (`from`/`to`) and the cardinality a relationship's join columns imply |
| an entity's key columns (`primary_key`, `unique_keys`), which a named profile must state itself where the model file states them, and a profile a BigQuery or Spanner deployment uses must give every concrete leaf entity a `primary_key` | |
| an entity's `hydration` — how its table is reshaped into the entity, from a closed set of rules (see [Hydration](#hydration--reshaping-a-table-into-the-entity)) | SQL of any kind in `hydration` (there is no SQL rule) |
| an entity's `mode` — `view` (the default: read through a generated node view) or `direct` | |
| a relationship's join columns (`from_columns`, `to_columns`), which every named profile must state itself, and which on a BigQuery deployment must join on exactly the target's `primary_key` columns | |
| an action's `executor` (how the write is performed) | an action's `parameters`, `guards`, and `affects` — what it takes, what gates it, what it changes |
| whether metrics are excluded (`metrics_exclude`) | any `metric` definition; any `ai_context` / synonyms; `deployments` and deployment targets |

An element's `name` is not overridden — it is the key that pairs a profile
element with the model element it binds. Key and join columns name physical
columns, not fields, so whether a field is bound says nothing about them; each
field's column is resolved per profile from its `expression`.

**Why hydration is a binding.** A table rarely matches the entity exactly: it
keeps every version of a row, a money column changed units on a known date, a
foreign key is recorded sometimes as a code and sometimes as a name, or an
entity the model declares has no table at all. None of that is what the entity
*means* — it is how one store happens to hold it, and another store may hold it
cleanly. So the profile states each deviation, and it states it with one rule
from a closed vocabulary rather than with SQL: the model's meaning stays in the
model, and every reshaping a push applies is reviewable and recorded in the
catalog.

**Why an action's executor is a binding.** An action declares what a call does:
its parameters, the constraints that gate it, and the concepts it changes. None
of that changes when the same model is deployed somewhere else. The executor
does, for either of two reasons. An `mcp`, `rest` or `grpc` executor is an
address, and the system it names answers at a different server, endpoint or
method in one environment than in another — nothing about where the data sits
comes into it. A `sql` executor is the statement itself, and each store binds
its own table and column names and speaks its own dialect, so the same write is
a different statement under each binding. Either way the `executor` sits with
`source` and `expression` on the physical side: the same action and the same blast
radius, performed by whatever the binding points at.

The two kinds sit differently in the files, though. An address may be declared
in the model as a default and replaced per profile. A statement has no
model-level spelling at all: **select a named profile whose model declares a
`sql` executor and the command refuses**, naming the action. The single-file
form, where one document is both the model and its binding, is the exception —
its statements already sit beside the columns they name.

**Bindings inherit.** A profile is an overlay: whatever it does not restate
keeps what the model file says. A model may declare one default executor, and a
profile overrides it only for the bindings that perform the write differently —
an action the profile does not mention keeps the default. A field's column is
the exception, because it belongs to the table the model file's expression was
written for. A named profile restates each field whose expression reads a
column, or names it in `fields_exclude`. A column is any reference that no
entity name qualifies, in the text the profile's database runs: the entry for
its dialect, or the ANSI_SQL one. Push rejects a profile that does neither,
naming the field, the profile and the column. A field whose expression reads only other
fields, such as `Order.gross - Order.discount`, carries over. A field that
names itself, such as `amount: Order.amount`, is rejected. Write its column
without the qualifier: `amount: amount`. To withdraw an inherited executor — a
read-only binding that performs no writes at all — a profile writes
`executor: null`, which leaves the action declared and unavailable there.

**Why metrics never appear in a profile.** A metric like
`SUM(OrderedAs.extendedPrice * (1 - OrderedAs.discount))` references field
*names* rather than columns. Field names are stable across profiles — only their
column bindings change — so the metric is correct under every profile where its
fields are bound, without being restated. Where a field it references is not
bound, the profile has to exclude the metric with `metrics_exclude`; the next
section explains why.

## Availability follows the bindings

A store holds what it holds. An operational database keeps a customer's live
credit; a warehouse keeps a modeled lifetime value; neither carries the other's
column. A profile binds whatever subset its store serves, and leaves the rest
unbound.

What a profile can answer is therefore derived from what it binds, by one rule.
**A building block is available under a profile when every field it depends on is
bound there. When any input is unbound, the block is unbound too, and so is
anything built on it.** Availability propagates up the dependency graph from the
fields a profile binds. The chain runs as far as the model does:

- a field is bound when the profile gives its column, or the model file gives
  it an expression that reads only other fields, and the profile does not
  exclude it;
- an entity and a relationship are always available: their key and join columns
  are physical columns rather than fields, so unbinding a field never removes
  them;
- a metric is available when every field its expression references is bound and
  the profile does not exclude it; a cross-entity metric also needs a
  relationship connecting its entities;
- an action is available when a binding supplies its `executor`. An action with
  no executor is declared and not performable here.

So an operational-only field such as live credit carries its operational-only
metrics with it, and a warehouse-only field such as lifetime value carries its
reports; each is present where its inputs are, and unavailable everywhere else.
The logical model still declares each thing once; a profile answers the part of
it that its store can back.

**Unbound is not null.** A bound field whose data happens to be empty — a
customer with no phone on file — is null: the field exists and the value is
missing. An unbound field does not exist under that profile at all, and anything
that reads it is unavailable there rather than reading a null. Keeping the two
apart is what lets a query fail against a store that cannot answer it instead of
returning a blank that reads like real data.

**A profile restates what differs and excludes what its store lacks.** A field
the profile gives an `expression` is bound to it, a field the profile names in
`fields_exclude` is unbound, and every other field keeps what the model file
says. A field the model file leaves unbound, or binds with an expression that
reads a column, has to appear in one of the two lists: leaving it out of both
is an error, not a quiet way to unbind it. The
logical model below binds nothing inline, so the operational profile binds
`availableCredit` and excludes `lifetimeValue`, and the analytical profile does
the reverse. A metric that reaches an excluded field has to be named in the
profile's `metrics_exclude`. When the source table a profile binds is missing or
inaccessible, validation fails and names it. When the push deploys a BigQuery
deployment that uses the profile, its validation phase dry-runs the graph DDL,
so a mistyped column name fails the push before anything is written.

## File layout

A binding may also sit inline in the logical model — logical and physical in a
single file — which is how the `default` profile works, and a model with one
binding needs nothing more. Keeping them in separate files, as below, is one
layout among several: it keeps the logical model reusable across bindings and
lets each binding be reviewed and owned on its own.

The logical model is one file, and its bindings live beside it, one file per
profile. A profile file is named after the model and the profile, and holds one
profile:

```
catalog/EntryGroups/commerce_eg/
  commerce.yaml                       # the logical model — declarations only
  commerce.profile.analytical.yaml    # bindings for the analytics warehouse
  commerce.profile.operational.yaml   # bindings for the operational store
```

The `<name>` in the file name must match the `name:` inside the file, and
`default` is reserved for the inline bindings. A profile file carries `name`,
`entities`, `relationships`, `metrics_exclude` and `actions`, and names no
deployment target. `kcmd push` deploys each deployment with the profile it
names. `kcmd profiles --print-store` and `kcmd skills-generate`
take a profile file's store from the deployments that name the profile in
`profile`. When none does, they report that there is no database to run it
against.

Every sibling profile file (`<model>.profile.<name>.yaml`) is governed by six
rules checked at load and push time:

1. **Filename suffix equals `name:`** — the `<name>` segment in
   `<model>.profile.<name>.yaml` must exactly match the top-level `name:`
   inside the file.
2. **Profile naming rule and case-insensitive uniqueness** — a profile name must
   match `^[A-Za-z][A-Za-z0-9_-]*$` (starting with an ASCII letter, followed by
   letters, digits, underscores, or hyphens, at most 500 characters) and must be
   unique per model ignoring ASCII case.
3. **`<model>` prefix matches the model's `name:`** — the `<model>` prefix of
   `<model>.profile.<name>.yaml` must match the model's `name:` in
   `<model>.yaml`.
4. **Google flavor (`0.2.0.dev0/google`) only** — sibling profile files are
   supported only for `0.2.0.dev0/google` models; a sibling profile file beside
   a vanilla `0.2.0.dev0` model is rejected (vanilla models carry profiles in a
   `GOOGLE` `custom_extensions` block).
5. **No orphan profile files** — every `<model>.profile.<name>.yaml` must have a
   sibling `<model>.yaml` in the same directory; a profile file whose `<model>`
   prefix matches no model file beside it is rejected.
6. **`default` is reserved** — the name `default` (in any letter case, such as
   `DEFAULT` or `Default`) is reserved for the model file's inline bindings and
   cannot be used as a profile name.

Here is a minimal model file (`retail.yaml`) and its sibling profile file
(`retail.profile.prod.yaml`) side by side:

```yaml
# retail.yaml
version: "0.2.0.dev0/google"
semantic_model:
  - name: retail
    deployments:
      - name: bq_prod
        target: bigquery.googleapis.com/projects/acme-prod/datasets/retail/propertyGraphs/retail
        profile: prod
    entities:
      - name: orders
        primary_key: [order_id]
        fields:
          - { name: order_id, datatype: Integer }
          - { name: customer_id, datatype: Integer }
          - { name: net_total, datatype: Decimal }
      - name: customer
        primary_key: [customer_id]
        fields:
          - { name: customer_id, datatype: Integer }
    relationships:
      - name: orders_to_customer
        from: orders
        to: customer
        from_columns: [customer_id]
        to_columns: [customer_id]
```

```yaml
# retail.profile.prod.yaml
name: prod
entities:
  - name: orders
    source: bigquery.googleapis.com/projects/acme-prod/datasets/retail/tables/orders
    primary_key: [o_id]
    fields:
      - { name: order_id, expression: o_id }
      - { name: customer_id, expression: o_cust_id }
      - { name: net_total, expression: "o_subtotal - o_discount" }
  - name: customer
    source: bigquery.googleapis.com/projects/acme-prod/datasets/retail/tables/customers
    primary_key: [c_id]
    fields:
      - { name: customer_id, expression: c_id }
relationships:
  - name: orders_to_customer
    from_columns: [o_cust_id]
    to_columns: [c_id]
```

Deploy `bq_prod` (and publish `retail.yaml` and `retail.profile.prod.yaml` to
Knowledge Catalog) with:

```bash
kcmd push --deployment bq_prod
```

Beside a profile file, the model file (`retail.yaml`) must load on its own
first. A half-bound join in it stops the push even when the profile supplies
the missing join columns, and so does a rejected source the profile replaces.

## Example — one model, an analytical and an operational binding

The logical model declares the business and its named `deployments`, with no
inline table or column bindings. `lifetimeValue` and `availableCredit` are both
declared here, though no single store carries both:

```yaml
# commerce.yaml — logical model
version: "0.2.0.dev0/google"
semantic_model:
  - name: commerce
    deployments:
      - name: analytical
        target: bigquery.googleapis.com/projects/acme-analytics/datasets/sales/propertyGraphs/commerce
        profile: analytical
      - name: operational
        target: spanner.googleapis.com/projects/acme-ops/instances/prod-us/databases/commerce/graphs/commerce
        profile: operational
    entities:
      - name: Customer
        fields:
          - { name: key,             label: Customer ID }
          - { name: name,            label: Customer Name }
          - { name: lifetimeValue,   label: Lifetime Value }
          - { name: availableCredit, label: Available Credit }
      - name: Order
        fields:
          - { name: key, datatype: Integer }
          - { name: customerKey }
          - { name: orderDate, dimension: {is_time: true} }
    relationships:
      - name: PlacedBy
        from: Order
        to: Customer
    metrics:
      - name: order_count
        expression: COUNT(Order.key)
      - name: avg_lifetime_value
        expression: AVG(Customer.lifetimeValue)
    actions:
      - name: CancelOrder
        description: Cancel an order that has not shipped
        parameters:
          - { name: order, concept: Order, field: key }
        affects:
          - { concept: Order, operation: modify }
        # The default: ask the service that owns orders to cancel one. Any
        # binding that does not hold the rows itself uses this.
        executor:
          mcp:
            server: //agentregistry.googleapis.com/projects/acme-ops/locations/us/mcpServers/orders
            tool: cancel_order
```

The analytical binding points the model at the BigQuery warehouse. The warehouse
carries the modeled `lifetimeValue` and does not hold live credit, so
`availableCredit` is excluded: the model binds nothing inline, and this profile
names it in `fields_exclude`. It says nothing about
`CancelOrder`, so the action keeps the default executor: the warehouse reports
on orders but does not own them, and cancelling one means calling the service
that does.

```yaml
# commerce.profile.analytical.yaml — BigQuery bindings
name: analytical
entities:
  - name: Customer
    source: bigquery.googleapis.com/projects/acme-analytics/datasets/sales/tables/customer
    primary_key: [c_custkey]
    fields:
      - { name: key,             expression: c_custkey }
      - { name: name,            expression: c_name }
      - { name: lifetimeValue,   expression: c_ltv }
    fields_exclude: [availableCredit]    # the warehouse holds no live credit
  - name: Order
    source: bigquery.googleapis.com/projects/acme-analytics/datasets/sales/tables/orders
    primary_key: [o_orderkey]
    fields:
      - { name: key,         expression: o_orderkey }
      - { name: customerKey, expression: o_custkey }
      - { name: orderDate,   expression: o_orderdate }
relationships:
  - { name: PlacedBy, from_columns: [o_custkey], to_columns: [c_custkey] }
```

The operational binding points the same model at the live Spanner store. Spanner
holds the same customers under different table and column names, binds the live
`availableCredit`, and excludes the modeled `lifetimeValue`, which it does not
carry. It also owns
the order rows, so it overrides `CancelOrder` to write them directly instead of
calling out:

```yaml
# commerce.profile.operational.yaml — Spanner bindings
name: operational
entities:
  - name: Customer
    source: spanner.googleapis.com/projects/acme-ops/instances/prod-us/databases/commerce/tables/Customer
    primary_key: [CustomerId]
    fields:
      - { name: key,             expression: CustomerId }
      - { name: name,            expression: FullName }
      - { name: availableCredit, expression: AvailableCredit }
    fields_exclude: [lifetimeValue]      # the live store holds no modeled value
  - name: Order
    source: spanner.googleapis.com/projects/acme-ops/instances/prod-us/databases/commerce/tables/Orders
    primary_key: [OrderId]
    fields:
      - { name: key,         expression: OrderId }
      - { name: customerKey, expression: CustomerId }
      - { name: orderDate,   expression: OrderDate }
relationships:
  - { name: PlacedBy, from_columns: [CustomerId], to_columns: [CustomerId] }
actions:
  - name: CancelOrder
    # Overrides the model's default: this store holds the rows, so the
    # write is DML against them. Only the executor is restated; what the
    # action takes and what it changes stay in the logical model.
    executor:
      sql:
        statements:
          - UPDATE Orders SET Status = 'CANCELLED' WHERE OrderId = @order
metrics_exclude: "*"                     # Spanner Graph has no measures
```

Each binding states the key columns and the `PlacedBy` join columns in its own
store's column names. Neither changes the labels or the metric definitions;
those live once in the logical model. `kcmd push --deployment operational`
applies the operational bindings and deploys to their Spanner backend, while
`--deployment analytical` deploys to BigQuery — each deployment picks its target
and profile. The two bindings answer different parts of the same model:

- `order_count` depends only on `Order.key`, so it is available analytically.
  The operational profile deploys to Spanner, whose graphs have no measures, so
  it names every metric in `metrics_exclude` with the wildcard `"*"`.
- `avg_lifetime_value` depends on `Customer.lifetimeValue`. The warehouse binds
  it, so the metric is available analytically. The operational profile excludes
  the field, and a metric that reaches an excluded field has to be named in
  `metrics_exclude`, which the wildcard already does.
- `availableCredit` is bound only operationally, so it — and any metric written
  on top of it — is available under the operational binding and absent under the
  analytical one.
- `CancelOrder` is available under both, and performed differently by each: DML
  operationally, an MCP call analytically. One declaration, one blast radius, two
  mechanisms.

## Merge rules

- A profile carries `entities` with their `source`, key columns, `fields` and
  `fields_exclude`; `relationships` with their `from_columns` and `to_columns`;
  `metrics_exclude`; and `actions` with their `executor`. These merge onto the
  logical model **by `name`**. A profile never declares a relationship or a
  metric: it binds a relationship's join columns and may leave metrics out, and
  anything else about either lives once in the model. An entry that sets
  anything else is rejected.
- A profile entity's `fields` may name a field the entity inherits as well as
  one it declares, and so may its `fields_exclude`. Each applies to this
  entity's table only, so an entity that extends it still has an excluded
  field. The supertype declares the field once; the column is per subtype (an
  `abstract` supertype has no table at all), so the binding goes on each
  concrete subtype's entry:

  ```yaml
  # model: Doc is abstract and declares docId; Opportunity extends [Doc]
  entities:
    - name: Opportunity
      source: bigquery.googleapis.com/projects/p/datasets/d/tables/opportunity
      primary_key: [opp_id]
      fields:
        - {name: docId, expression: opp_id}   # inherited from Doc
        - {name: amount, expression: amt}     # Opportunity's own
  ```

  The merged model carries the bound field on the subtype, declared exactly as
  the nearest supertype that declares it does (same type, dimension,
  description), plus the profile's column. It is the same logical field, so
  nothing the model means changes; because a subtype's own field wins over an
  inherited one, the subtype's node table and every supertype `LABEL` on it
  read that column. Where a profile binds a field on a concrete ancestor to a
  column, each concrete descendant restates or excludes that field too.
- Every named profile must state each relationship's join columns itself. The
  model file's join columns are the inline binding's, and do not stand in for a
  named profile's. An abstract or a derived (`via`) relationship takes no join
  columns anywhere, so a profile states none for it. In every binding,
  `to_columns` must contain every column of a primary or unique key of the
  target, a superset counting. On a BigQuery or Spanner graph deployment, every
  concrete leaf entity needs a `primary_key`, and on BigQuery `to_columns` must
  name exactly its columns, in any order: a unique key or a superset of the
  primary key is rejected there.
- A named profile states its own `primary_key` for an entity whose primary key
  the model file states, and its own `unique_keys` for one whose unique keys it
  states. Key shapes may differ between profiles.
- An entity or field named only in the logical model keeps its declaration and
  any inline column binding; a profile element whose `name` is not in the
  logical model is rejected.
- Scalars — `source` and `expression` — **replace**. A profile field's
  `expression` can take any form a model field expression can: a bare column
  name (`expression: c_name`), a SQL computation string (`expression: "o_subtotal - o_discount"`),
  or a `dialects` list (`expression: { dialects: [{ dialect: BIGQUERY, expression: ... }] }`)
  using one of the supported SQL dialects (see
  [model spec §2.5](model_spec.md#25-expressions)).
- A field the profile does not name **keeps** the model file's binding, which
  push accepts only when that binding reads no column. A field
  in `fields_exclude` is **unbound** under that profile. There is no `unbound`
  flag; `fields_exclude` is how a field is left unbound, and naming one field in
  both `fields` and `fields_exclude` is rejected.
- An action the profile does not mention **keeps** the model's executor, if it
  declared one, so a model can state one default and a profile override only
  where the write differs;
  `executor: null` withdraws it explicitly. Only an `mcp`, `rest` or `grpc`
  executor may be that default; a `sql` one is rejected in a model the profile
  names, and belongs in the profile itself.
- Profiles are **binding-only**: a profile sets physical facets, may leave a
  field unbound with `fields_exclude`, and may leave metrics out with
  `metrics_exclude`. It cannot add entities, fields or metrics, change the
  graph shape, or change what anything means.
- A profile entity may also set `hydration` and `mode`. They **replace** the
  model's whole: the profile's block is the entity's block, rules are not merged
  one by one, and a profile that omits them keeps whatever the model declared.
  `hydration: null` (or `mode: null`) withdraws the model's. A profile
  `hydration` with `derive_from` also drops the model's `source` for that
  entity, unless the profile sets one (which push then rejects).

## Hydration — reshaping a table into the entity

Hydration shapes the rows a deployed graph reads, so it takes effect where a
BigQuery graph deploys: in the model file's inline binding (the `default`
profile) and in a sibling profile file (`<model>.profile.<name>.yaml`, which
[`kcmd bind`](bind.md) drafts).

By default a BigQuery push reads every bound concrete leaf entity through a
**node view** it generates next to the graph, named after the entity
(`Opportunity` → `<graph dataset>.opportunity`), whose columns are the entity's
modeled fields (`snake_case(field)`) and whose rows realize the model's key.
With no rules the view is a pass-through: it still names the columns after the
model and drops the columns the model does not declare. An entity's `hydration`
adds rules from a closed set — anything else, and SQL in particular, is
rejected:

```yaml
# crm.profile.analytical.yaml — BigQuery bindings (excerpt)
name: analytical
entities:
  - name: Opportunity
    source: bigquery.googleapis.com/projects/p/datasets/ps_crm/tables/opportunity
    primary_key: [opportunity_id]
    hydration:
      grain: {latest_by: created_at}            # or {deterministic: true}
      normalize:
        - {field: wonAmount, before: "2024-03-25", divide_by: 100}
      resolve:
        - {field: homeMarketUnit, match: [marketUnitCode, unitName]}
      constraints: enforce                      # apply the model's constraints
    fields: [...]
  - name: AlliancePartner                       # model key: partnerName
    hydration:
      derive_from: {relationship: allianceWith} # no table: rows come from the edge
  - name: Calendar
    source: bigquery.googleapis.com/projects/p/datasets/ref/tables/calendar
    primary_key: [cal_date]
    mode: direct                                # bind the table as-is, no view
relationships: [...]                            # join columns, as in every named profile
```

| Rule | Shape | What the node view does |
|---|---|---|
| `grain` | `{latest_by: <column>}` or `{deterministic: true}` | keeps one row per key: the greatest `latest_by` (ties broken by a hash of the row), or a stable arbitrary pick — `QUALIFY ROW_NUMBER() OVER (PARTITION BY <key> ORDER BY …) = 1` |
| `normalize` | list of `{field, before\|after: <ISO date or timestamp>, divide_by\|multiply_by: <n > 0>, on?: <date column>}` | rescales the field on rows dated before (or from) the bound: `IF(<on> < DATE '<d>', <col> / n, <col>)`; `on` defaults to `grain.latest_by` |
| `resolve` | list of `{field, match: [<destination field>, …]}` | rewrites a foreign key to the destination's key when the recorded value matches — trimmed, case-insensitively — the destination's key or a listed single-field unique key; the key match wins, a value matching several destinations or none stays as recorded (so a relationship check still reports it): `COALESCE(<resolved key>, <as recorded>)` |
| `derive_from` | `{relationship: <name>}` | the entity has no table: its rows are the distinct non-null foreign keys of the named relationship (whose destination must be this entity's single-field key), read from the source entity's node view. Stands alone, and the entity has no `source` |
| `constraints` | `enforce` | after the rules above, applies the model's constraints to the rows the view serves: a `reject` rule's failing value is served as NULL, or the row is left out when the rule is about the record (a required field, or the key); every rule a served row breaks is named in a `_warnings` column; a `reject` allowed-set (`sh:in`) rule on a `String` field serves a value in its member's spelling when only case or spaces differ. Relationship rules are reported, never applied. See [Enforcing constraints at consumption time](validation.md#enforcing-constraints-at-consumption-time) |

Every rule is opt-in, `constraints` included: publishing a constraint changes
what a read sees only where the binding says `constraints: enforce`, and
`kcmd bind --enforce-constraints` writes it on every entity whose view would
apply or report one.

`mode: direct` opts an entity out of its node view; only `resolve` may go with
it, and is applied in a generated `edge_<relationship>` view instead. A node view
that would replace a table the model binds (its own source, or another entity's)
falls back to direct with a warning. `kcmd push --dry-run` lists every node view
under `Node views (dry run; nothing created):` with the rules it applies, and
`--print` shows its DDL ahead of the graph. The view's description, and the
entity's Knowledge Catalog entry (a trailing `Hydration: …` paragraph), record
the rules a push applied; under `constraints: enforce` the entry also carries a
`Constraints: …` paragraph naming each rule, what the view does with it, and
how often it breaks. Only the BigQuery leg generates node views; a
Spanner Graph push binds tables directly and rejects `derive_from`.

## Command line

```bash
kcmd push                                   # publish to Knowledge Catalog + deploy every deployment in deployments
kcmd push --deployment analytical           # publish to Knowledge Catalog + deploy only the analytical deployment
kcmd push --deployment operational          # publish to Knowledge Catalog + deploy only the operational deployment
kcmd push --deployment analytical --dry-run # run every check and print the plan, metric graphs included; apply nothing
kcmd push --no-metric-graphs                # deploy each BigQuery graph without its metric graphs (proposed)
kcmd push --no-deployment                   # publish to Knowledge Catalog only, deploy no graph
kcmd profiles                             # list profiles, their resolved sources, what each cannot answer, and what push would reject
kcmd profiles --profile analytical        # inspect a single profile
kcmd skills-generate --profile analytical # generate the agent skill under the analytical profile
```

Each entry in `deployments` names a `target` (which selects BigQuery Graph,
Spanner Graph, or AlloyDB) and optionally a `profile` (defaulting to the model
file's inline `default` bindings). You never name the backend on the command
line — picking the deployment picks both the target and its binding profile
(see [Reference → push](reference.md#push) for `--deployment` and
`--no-deployment`). Because `default` names
the model file's inline bindings, it is reserved: a `<model>.profile.default.yaml`
file is rejected rather than silently ignored.

**Metric graphs follow the deployment (proposed).** A push to a BigQuery target
also deploys, next to the graph, one `GRAPH_EXPAND`-ready metric graph per fact
entity, `<graph>__<fact_in_snake_case>_metrics`, and a view for any metric no
such graph can hold (see
[Metric graphs for `GRAPH_EXPAND`](reference.md#metric-graphs-for-graph_expand-proposed)).
They are cut from the model the deployment's profile leaves after availability,
so they hold only what the binding can answer: an unavailable metric gets no
metric graph. Their project, dataset and names come from the deployment's
`target`, so each BigQuery deployment gets its own set. A Spanner target gets
none, since Spanner Graph has no `MEASURE`. They are a deployment behaviour, not
a binding: a profile cannot change them, and `--no-metric-graphs` turns them
off.

## Validation

Profiles are checked as part of push; `--validate-only` (or `--dry-run`) runs
the checks and writes nothing.

- **Unknown deployment or profile** — `--deployment stg` when `stg` is not in
  `deployments`, or a deployment whose `profile` is not declared, fails and
  lists the declared names.
- **Duplicate or invalid target** — each entry in `deployments` must name a
  distinct, valid deployment target resource name.
- **Declaration override** — a profile that sets a `label`, `dimension`,
  `ai_context`, a `metric`, or a relationship's `from`/`to` is rejected, naming
  the offending profile.
- **Unknown name** — a profile element whose `name` is not in the logical model
  is rejected. Profiles bind declarations; they do not add them. A field counts
  as in the model on an entity that declares it or inherits it through
  `extends` (transitively).
- **Unknown key** — a key that neither a profile nor the model file takes at
  that level is rejected, and the error lists the keys the profile takes there.
- **Incomplete profile** — a push checks every named profile of each model it
  deploys or publishes, whichever deployment it deploys: each profile file, and
  each profile a vanilla model carries in its `GOOGLE` block. A profile that
  leaves an entity without a source or a relationship without join columns
  fails the push.
- **Hydration** — an unknown rule or key, a malformed date or factor, a
  `constraints` value other than `enforce`, or a `mode` other than `view` /
  `direct` is rejected when the profile merges, naming the profile and entity.
  At push, every rule must name what the model has: `normalize` a non-key field
  (and a date to compare), `resolve` the single `from_columns` field of a
  relationship into the destination's key, matched against that key or a
  declared single-field `unique_keys`; `derive_from` a plain foreign key into
  this entity's key. Columns a rule names (`latest_by`, `on`) are checked by
  BigQuery when the node view is created; a failure names the view and the
  entity.
- **Keys and join columns** — every push checks the keys and join columns of
  the model file, each profile file and each `GOOGLE` block profile. The push
  fails when any binding of a relationship has `to_columns` that cover no key of
  the target. Where the model file states a primary key or unique keys for an
  entity, the push also fails when a named profile does not state its own.
  Profiles are not compared with each other. A BigQuery or Spanner deployment
  also fails when the binding it uses leaves a concrete leaf entity without a
  `primary_key`, and a BigQuery deployment fails when it joins a relationship
  on `to_columns` that do not name exactly the target's `primary_key` columns.
- **Unrestated column** — the push fails when a named profile neither restates
  nor excludes a field whose expression reads a column. The error names the
  field, the profile and the column.
- **Deployments and field dialects** — every push checks each deployment
  against the rules of its engine, under the model file's own bindings or the
  profile it names, whether or not the push deploys it. Each field the model
  file binds also needs a text its entity's database runs. See
  [Validation](reference.md#validation).
- **Unbound inline bindings** — when the model file's own bindings leave an
  entity without a source or a relationship without join columns, and no
  deployment uses them, push warns and still pushes. The warning says
  the model is non-executable when it declares no named profile, and that
  `default` is unbound when it declares one. `kcmd profiles` prints it under
  the `default` binding.
- **Unresolvable source** — the BigQuery table a profile binds is probed with a
  dry run; a table that is missing or inaccessible fails and names it. Push's
  validation phase also dry-runs the graph DDL of each BigQuery deployment it
  deploys, so a mistyped column fails before anything is written.
- **Rejected DML** — where a deployment targets Spanner or BigQuery, every
  statement in an action's `sql` executor is planned against that store without
  running it, and a store that refuses one fails the push and quotes back why.
  The profile is what picks the store, so the same statement can pass under one
  profile and fail under another. A deployment targeting **AlloyDB** is the
  exception: its statements are checked for shape but never sent anywhere, so
  nothing confirms the names in them. See
  [statements use your database names](actions.md#statements-use-your-database-names).
- **Availability summary** — push resolves the dependency graph and prints a
  warning naming each field the binding leaves without an expression, and each
  field that reads one. A BigQuery or Spanner deployment that uses the model
  file's own bindings fails instead when such a field belongs to a concrete
  leaf entity. A note names the fields the profile excludes and the
  metrics and actions left unavailable. Entities and relationships stay available,
  since their key and join columns are physical columns rather than fields. `kcmd profiles` lists each one with the reason that stops
  it, so withheld coverage is stated rather than discovered later. Actions are
  listed apart, under `cannot run:` rather than `cannot answer:`: an action a
  binding drops is not a question it cannot answer, it is a write it cannot
  perform.

## Notes

**The `deployments` list is a first-class key.** Under the extended
`0.2.0.dev0/google` flavor — the version these binding examples use —
`deployments:` is a native model key. The vanilla `0.2.0.dev0` flavor has no
native key for it; there `deployments` and `profiles` ride in a `GOOGLE`
`custom_extensions` block instead. The two are the same declarations written two
ways, chosen by the document's `version` (see [model
spec](model_spec.md#1-status-and-baseline)). This page keeps the bindings in
profile files and leaves the model file logical. That layout needs the Google
flavor, because a vanilla model binds every source, field expression and join
column inline. [A complete vanilla
model](model_spec.md#appendix-a-complete-vanilla-model) shows the vanilla form.

**Bare-string and per-dialect expressions.** A profile field's `expression` can
take any form a model field expression can: a bare column name (`expression: c_name`),
a SQL computation string (`expression: "o_subtotal - o_discount"`), or a
`dialects` list (`expression: { dialects: [{ dialect: ..., expression: ... }] }`).
In a model file, a plain-string `expression` is allowed only in
`0.2.0.dev0/google`; in a profile binding (whether a sibling profile file or a
vanilla `GOOGLE` block profile), a plain-string `expression` is accepted in
either flavor and is read as a single `ANSI_SQL` entry.

**Dialect comes from the store.** A profile carries no top-level SQL dialect.
The dialect follows from the store a profile binds to; the engine selects the
matching dialect entry (or `ANSI_SQL`) from each `expression` and lowers it to
that store's query language when it runs (see
[model spec §2.5](model_spec.md#25-expressions) for the supported SQL dialects).

**An action's statements reach the store as written.** Lowering covers a
field's `expression` and stops there. kcmd passes a `sql` executor's statements
through unchanged, so they name physical tables and columns and use the dialect
of the store the profile binds. `CancelOrder` above writes `UPDATE Orders SET
Status = 'CANCELLED'` rather than the model's `Order` and `key`, and a profile
that binds a different store restates those statements for it.
