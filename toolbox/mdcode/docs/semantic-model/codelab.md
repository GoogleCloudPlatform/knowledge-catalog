# Codelab: one semantic ontology, one data journey

A self-contained walkthrough. You author a semantic model, govern it in Knowledge
Catalog, and bind it to physical stores — BigQuery and Spanner — to query it in
each. The model is defined once and every store reads from that single
definition. The expected output is shown after each command so you can check as
you go.

For the deploy mechanics on their own (author, push, update, pull), see the
[deploy guide](README.md); for every flag and permission, see the
[reference](reference.md).

---

## Setup

You need the `gcloud` and `bq` CLIs, and `kcmd` on your `PATH` (build it from
source: see [Build](../../README.md#build)). `kcmd` uses your `gcloud`
configuration for credentials, project, and region:

```bash
gcloud auth application-default login
gcloud config set project "<your-project>"
gcloud config set compute/region "<your-region>"
```

The commands below reuse a few names. Set them once for your own project:

```bash
export PROJECT=$(gcloud config get-value project)  # used in table and graph names
export LOCATION=global                              # Knowledge Catalog entry-group location
export DATASET=datacloud_demo                       # BigQuery dataset + KC entry group
export GRAPH=sales                                  # property-graph name
```

---

## 1. Author the semantic model

`init` provisions the Knowledge Catalog entry group and a local workspace:

```bash
mkdir -p ~/semantic-model-codelab && cd ~/semantic-model-codelab
kcmd init --semantic-model $PROJECT.$LOCATION.$DATASET
# -> scope: semantic-model.$PROJECT.$LOCATION.$DATASET
```

Author the model in two parts — this is what lets one model serve many stores:

- The **logical model** (this step) declares the business: three entities
  (`orders`, `customer`, `lineitem`), the relationships between them, and one
  metric (`revenue`). It names nothing physical.
- A **binding profile** then says where each entity reads from and which column
  each field is. You write one for each store the model serves, and the logical
  model itself never changes.

### Author by hand

Write the logical model. It declares the entities, their fields, the
relationships between them, and the metric:

```bash
cat > catalog/EntryGroups/$DATASET/sales.yaml <<'YAML'
version: "0.2.0.dev0/google"
semantic_model:
  - name: sales
    description: Orders, line items, and customers for the codelab
    entities:
      - name: orders
        primary_key: [order_id]
        fields:
          - { name: order_id,    datatype: Integer }
          - { name: customer_id, datatype: Integer }
          - { name: net_amount,  datatype: Decimal }
      - name: customer
        primary_key: [customer_id]
        fields:
          - { name: customer_id, datatype: Integer }
          - { name: name,        datatype: String }
      - name: lineitem
        primary_key: [line_id]
        fields:
          - { name: line_id,  datatype: Integer }
          - { name: order_id, datatype: Integer }
    relationships:
      - name: placed_by
        from: orders
        to: customer
        from_columns: [customer_id]
        to_columns: [customer_id]
      - name: part_of
        from: lineitem
        to: orders
        from_columns: [order_id]
        to_columns: [order_id]
    metrics:
      - name: revenue
        datatype: Decimal
        expression:
          dialects: [{ dialect: BIGQUERY, expression: SUM(orders.net_amount) }]
YAML
```

The model describes three entities joined by two relationships:

```mermaid
classDiagram
    direction LR
    class orders {
        order_id : integer
        customer_id : integer
        net_amount : decimal
    }
    class customer {
        customer_id : integer
        name : string
    }
    class lineitem {
        line_id : integer
        order_id : integer
    }
    lineitem --> orders : part_of
    orders --> customer : placed_by
```

### Import from an OWL ontology

You can also start from an existing OWL ontology instead of hand-authoring this
YAML. `kcmd owl import` converts an ontology (`.ttl`) into a semantic model:

- an OWL **class** becomes an **entity**;
- a **datatype property** — a class attribute typed by an `xsd:` datatype such
  as `xsd:integer` — becomes a **field**;
- an **object property** — one whose values are another class — becomes a
  **relationship**.

Here is the same `sales` domain written as an ontology. An ontology is an RDF
graph: classes, properties, and datatypes are all nodes wired together by
labeled arcs. Each property is its own node, pointing to the class it describes
(`rdfs:domain`) and to the type of its values (`rdfs:range`). Node color marks
each resource's `rdf:type`:

```mermaid
graph TD
    classDef cls fill:#dae8fc,stroke:#6c8ebf,color:#000;
    classDef dp fill:#d5e8d4,stroke:#82b366,color:#000;
    classDef op fill:#ffe6cc,stroke:#d79b00,color:#000;
    classDef dt fill:#f5f5f5,stroke:#999,color:#333;

    orders["ex:orders"]:::cls
    customer["ex:customer"]:::cls
    lineitem["ex:lineitem"]:::cls

    order_id(["ex:order_id"]):::dp
    customer_id(["ex:customer_id"]):::dp
    net_amount(["ex:net_amount"]):::dp
    name(["ex:name"]):::dp
    line_id(["ex:line_id"]):::dp

    placed_by(["ex:placed_by"]):::op
    part_of(["ex:part_of"]):::op

    xInt["xsd:integer"]:::dt
    xDec["xsd:decimal"]:::dt
    xStr["xsd:string"]:::dt

    orders -. owl:hasKey .-> order_id
    customer -. owl:hasKey .-> customer_id
    lineitem -. owl:hasKey .-> line_id

    order_id -->|rdfs:domain| orders
    order_id -->|rdfs:domain| lineitem
    order_id -->|rdfs:range| xInt
    customer_id -->|rdfs:domain| orders
    customer_id -->|rdfs:domain| customer
    customer_id -->|rdfs:range| xInt
    net_amount -->|rdfs:domain| orders
    net_amount -->|rdfs:range| xDec
    name -->|rdfs:domain| customer
    name -->|rdfs:range| xStr
    line_id -->|rdfs:domain| lineitem
    line_id -->|rdfs:range| xInt

    placed_by -->|rdfs:domain| orders
    placed_by -->|rdfs:range| customer
    part_of -->|rdfs:domain| lineitem
    part_of -->|rdfs:range| orders
```

Write that ontology and import it:

```bash
cat > /tmp/sales.ttl <<'TTL'
@prefix owl:  <http://www.w3.org/2002/07/owl#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix xsd:  <http://www.w3.org/2001/XMLSchema#> .
@prefix ex:   <http://example.com/sales#> .

ex:orders a owl:Class ;
    rdfs:comment "A customer order" ;
    owl:hasKey ( ex:order_id ) .
ex:customer a owl:Class ;
    rdfs:comment "A customer who places orders" ;
    owl:hasKey ( ex:customer_id ) .
ex:lineitem a owl:Class ;
    rdfs:comment "A line on an order" ;
    owl:hasKey ( ex:line_id ) .

ex:line_id a owl:DatatypeProperty ;
    rdfs:domain ex:lineitem ;
    rdfs:range xsd:integer .
# order_id and customer_id each apply to two classes; a datatype property with
# more than one rdfs:domain becomes a field on each of them.
ex:order_id a owl:DatatypeProperty ;
    rdfs:domain ex:orders, ex:lineitem ;
    rdfs:range xsd:integer .
ex:customer_id a owl:DatatypeProperty ;
    rdfs:domain ex:orders, ex:customer ;
    rdfs:range xsd:integer .
ex:net_amount a owl:DatatypeProperty ;
    rdfs:domain ex:orders ;
    rdfs:range xsd:decimal .
ex:name a owl:DatatypeProperty ;
    rdfs:domain ex:customer ;
    rdfs:range xsd:string .

ex:placed_by a owl:ObjectProperty ;
    rdfs:domain ex:orders ;
    rdfs:range ex:customer .
ex:part_of a owl:ObjectProperty ;
    rdfs:domain ex:lineitem ;
    rdfs:range ex:orders .
TTL

kcmd owl import /tmp/sales.ttl --out /tmp/sales_osi.yaml --compact
```

```
converted 3 classes, 2 object properties, 5 datatype properties
wrote /tmp/sales_osi.yaml
```

Look at what it produced:

```bash
cat /tmp/sales_osi.yaml
```

```yaml
version: 0.2.0.dev0/google
semantic_model:
  - name: sales
    description: Imported from OWL ontology http://example.com/sales#
    entities:
      - name: orders
        primary_key: [order_id]
        description: A customer order
        fields:
          - {name: order_id, datatype: Integer}
          - {name: customer_id, datatype: Integer}
          - {name: net_amount, datatype: Decimal}
      - name: customer
        primary_key: [customer_id]
        description: A customer who places orders
        fields:
          - {name: customer_id, datatype: Integer}
          - {name: name, datatype: String}
      - name: lineitem
        primary_key: [line_id]
        description: A line on an order
        fields:
          - {name: line_id, datatype: Integer}
          - {name: order_id, datatype: Integer}
    relationships:
      - {name: placed_by, from: orders, to: customer}
      - {name: part_of, from: lineitem, to: orders}
```

This is the hand-authored `sales` model above, reproduced from the ontology: the
same three entities, the same fields and datatypes, the same primary keys, and
the same two relationships. (The importer emits the extended profile — `entities:`
under `version: 0.2.0.dev0/google` — the same spelling this codelab's hand-authored
model uses.)

Two things from the hand-authored model are missing, and both are inherent —
an ontology has no way to state either:

- **The `revenue` metric.** OWL describes structure — classes, properties,
  relationships — not aggregations, so the importer emits no metrics. Add the
  metric to the model by hand.
- **The relationship join columns.** An object property states a direction
  (`orders` → `customer`), not which foreign-key column joins to which key, so
  each edge arrives as a pure logical edge — `from`/`to` only. Add the
  `from_columns`/`to_columns` to each relationship by hand, as in the
  hand-authored model above.

Both gaps are logical facts you fill in on the model itself. The *physical*
facts — the table each entity reads, the column each field maps to — stay out of
the logical model entirely; a [binding profile](profiles.md) supplies them at
deploy time (step 3), which is why neither model carries a `source`. `kcmd push`
publishes the logical model to Knowledge Catalog as-is. For the full
OWL mapping — class hierarchies, unique keys, and the constructs carried as
custom extensions — see [Importing an OWL ontology](owl-import.md).

The rest of this codelab uses the hand-authored `sales` model above.

---

## 2. Govern it in Knowledge Catalog

You can govern the model right now. The push writes the logical model straight
to the catalog as entries; you do not need to connect it to any database tables
first.

### Preview the plan

Preview the plan without writing anything:

```bash
kcmd push --validate-only --print
```

A bare `kcmd push` governs the logical model in Knowledge Catalog.

```
Warning: model 'sales' (sales) is non-executable: the model file leaves entities 'orders', 'customer' and 'lineitem' without a source, and the model declares no named profile. It cannot be queried until it is bound.
-- Knowledge Catalog --
Knowledge Catalog plan for 'sales' (destination $PROJECT.$LOCATION.$DATASET):
  7 entries:
    - sales (semantic-model)
    - sales/entities/orders (semantic-entity)
    - sales/entities/customer (semantic-entity)
    - sales/entities/lineitem (semantic-entity)
    - sales/metrics/revenue (semantic-metric)
    - sales/relationships/placed_by (semantic-relationship)
    - sales/relationships/part_of (semantic-relationship)
  2 semantic-link links:
    - semantic-link-84d72a11c92a147ed5b9da0ef53b0df4
    - semantic-link-7b644e32ffeac8c6cc1d356ad5ea0259
  4 reference links:
    - semantic-relationship-7d24245079e3654a7a01f88f89d599a9
    - semantic-relationship-8b1580c28bf379222a66c99e4f949db3
    - semantic-relationship-20cf37614aebbd9cd0c20679aa32c521
    - semantic-relationship-eef083eacf64d6c0d67b21602b42346d
Validation complete; no changes applied.
```

### Write the entries

Then drop `--validate-only` to perform the write:

```bash
kcmd push
```

```
Warning: model 'sales' (sales) is non-executable: the model file leaves entities 'orders', 'customer' and 'lineitem' without a source, and the model declares no named profile. It cannot be queried until it is bound.
Pushing semantic model (Knowledge Catalog)...
Wrote 7 new and 0 updated Knowledge Catalog entries; wrote 6 entry links.
```

Each entity, relationship and metric, and the model itself, are now governed
entries, joined by `semantic-link` and `reference` links —
discoverable, access-controlled, and the single definition the rest of your work
reads from. `kcmd pull` reads these entries back, confirming the round trip;
while the catalog holds what your file says, it leaves the file as it is.
Physical bindings can be governed here too, alongside the logical model.

> This write needs the `semantic-model` / `semantic-entity` / `semantic-metric`
> entry types and write access to the entry group. See
> [Permissions](reference.md#permissions). Every later push writes these entries
> too.

---

## 3. Deploy to BigQuery and get reliable insights

In step 2 you governed the logical model, which created catalog entries but no
tables and no data. To query it, you give the model a physical home in BigQuery.
This takes three steps: write a **binding profile** that maps each entity to a
BigQuery table, create those tables and load a little data, then deploy the model
to build the graph.

### Write the binding profile

Write the **analytical** binding: the BigQuery table each entity reads, the
column each field maps to, and the BigQuery graph deployment in `sales.yaml`. A
sibling binding file lives beside the model at `sales.profile.analytical.yaml`:

```bash
# BigQuery deployment target, named in the model's deployments list.
BQ_DS=projects/$PROJECT/datasets/$DATASET
TARGET=bigquery.googleapis.com/$BQ_DS/propertyGraphs/$GRAPH

cat >> catalog/EntryGroups/$DATASET/sales.yaml <<YAML
    deployments:
      - name: analytical
        target: $TARGET
        profile: analytical
YAML

cat > catalog/EntryGroups/$DATASET/sales.profile.analytical.yaml <<YAML
name: analytical
entities:
  - name: orders
    source: bigquery.googleapis.com/$BQ_DS/tables/orders
    primary_key: [o_orderkey]
    fields:
      - { name: order_id,    expression: o_orderkey }
      - { name: customer_id, expression: o_custkey }
      - { name: net_amount,  expression: net_amount }
  - name: customer
    source: bigquery.googleapis.com/$BQ_DS/tables/customer
    primary_key: [c_custkey]
    fields:
      - { name: customer_id, expression: c_custkey }
      - { name: name,        expression: c_name }
  - name: lineitem
    source: bigquery.googleapis.com/$BQ_DS/tables/lineitem
    primary_key: [l_linekey]
    fields:
      - { name: line_id,  expression: l_linekey }
      - { name: order_id, expression: l_orderkey }
relationships:
  - { name: placed_by, from_columns: [o_custkey],  to_columns: [c_custkey] }
  - { name: part_of,   from_columns: [l_orderkey], to_columns: [o_orderkey] }
YAML
```

The profile file carries only bindings, in this store's column names: each
entity's table and key columns, each field's column, and each relationship's
join columns. The relationships, the metric, and the grain themselves are
logical and live once in the model, while `deployments:` in `sales.yaml` pairs
the `analytical` profile with the BigQuery graph target.

> **Simple case — one binding, one file.** If a model only ever binds to one
> store, you do not need a separate profile file. Put `deployments:`, each
> entity's `source`, and each field's `expression` directly on the model in
> `sales.yaml` — that is the inline `default` binding — and run a bare
> `kcmd push`. An `orders` entity then reads:
>
> ```yaml
> semantic_model:
>   - name: sales
>     deployments:
>       - name: analytical
>         target: bigquery.googleapis.com/.../propertyGraphs/sales
>     entities:
>       - name: orders
>         source: bigquery.googleapis.com/projects/$PROJECT/datasets/$DATASET/tables/orders
>         primary_key: [o_orderkey]
>         fields:
>           - { name: order_id, datatype: Integer, expression: o_orderkey }
>           # ...
> ```
>
> This codelab keeps the binding in a separate profile file so one model can
> back more than one store, each with its own binding.

### Inspect the binding profile

`kcmd profiles` lists the model's binding profiles, reports what each one can
answer, and prints any error push would give for it. Run it to confirm the
binding before you deploy:

```bash
kcmd profiles
```

```
Model 'sales' ($DATASET):
  profile 'analytical'
    target: bigquery.googleapis.com/projects/$PROJECT/datasets/$DATASET/propertyGraphs/sales
    sources:
      orders -> bigquery.googleapis.com/projects/$PROJECT/datasets/$DATASET/tables/orders
      customer -> bigquery.googleapis.com/projects/$PROJECT/datasets/$DATASET/tables/customer
      lineitem -> bigquery.googleapis.com/projects/$PROJECT/datasets/$DATASET/tables/lineitem
    cannot answer: nothing withheld.
  profile 'default': warning: model 'sales' (sales) has an unbound 'default' profile: the model file leaves entities 'orders', 'customer' and 'lineitem' without a source. It cannot be queried through 'default'.
```

Only the `analytical` profile exists so far, and it binds every field, so it
withholds nothing: the whole model, including the `revenue` metric, is answerable
under this binding. The warning is about the model file's own bindings. Every
deployment here names a profile, so nothing deploys from them.

### Create the tables

Now create the tables and load a little data. In a production pipeline, an agent
working from the ontology would generate these tables from raw sources; for this
self-contained codelab, you create them directly. Two details about the data
matter here: the `orders` table stores `net_amount` as a column, which the
`revenue` measure sums, and each order has several `lineitem` rows:

```bash
bq mk -f --dataset $PROJECT:$DATASET

bq query --use_legacy_sql=false '
CREATE OR REPLACE TABLE `'"$PROJECT.$DATASET"'.customer` AS
SELECT * FROM UNNEST([STRUCT(1 AS c_custkey, "Acme" AS c_name),
                      STRUCT(2, "Globex")]);
CREATE OR REPLACE TABLE `'"$PROJECT.$DATASET"'.orders` AS
SELECT * FROM UNNEST([
  STRUCT(100 AS o_orderkey, 1 AS o_custkey,  90.0 AS net_amount),
  STRUCT(101, 1, 200.0),
  STRUCT(102, 2,  40.0)
]);
CREATE OR REPLACE TABLE `'"$PROJECT.$DATASET"'.lineitem` AS
SELECT * FROM UNNEST([                 -- order 100: 2 lines, 101: 1, 102: 3
  STRUCT(1 AS l_linekey, 100 AS l_orderkey), STRUCT(2, 100),
  STRUCT(3, 101),
  STRUCT(4, 102), STRUCT(5, 102), STRUCT(6, 102)
]);'
```

> **Why the tables come before the BigQuery push.** Unlike the Knowledge Catalog
> step, deploying the BigQuery graph validates that every entity's `source` table
> resolves in BigQuery — even under `--validate-only` — and builds the graph over
> these tables. So the tables must exist first. (Step 2 needed none of this: it
> governed the logical model, no tables required.)

### Hydrate: let kcmd draft the binding (optional)

Here you wrote the binding by hand because you created the tables yourself. On
a real estate the raw tables come first, usually in other datasets than the one
the model deploys to, and `kcmd bind` (proposed) can draft the profile from
them. It scores each entity against each table and matches fields to columns. It
then profiles the chosen tables and proposes the hydration they need: a grain
when a key repeats, a unit normalization when a series changes scale, and so on.
Everything it decides is explained in `bind_report.md`, and it exits 2 while
anything still needs a human:

```bash
# Raw tables in datasets raw_*, the model deploying to $DATASET.
kcmd bind --profile drafted --scan $PROJECT.raw_*
kcmd bind --profile drafted --scan $PROJECT.raw_* --accept-review
```

`bind` never scans the deployment target's own dataset, so here, where the
tables live in `$DATASET` itself, it has nothing to bind. Keep the hand-written
`analytical` profile for the rest of this codelab. See
[Drafting a binding](bind.md).

### Deploy the semantic model

Now deploy the bound model to BigQuery. The graph backend comes from the
deployment's target in `sales.yaml` — you don't name the backend on the command
line. Every push publishes the model to Knowledge Catalog and then deploys its
deployments; `--print` shows the generated DDL:

```bash
kcmd push --deployment analytical --print
```

The generated graph turns each entity into a node table, each relationship into an
edge, and the metric into a measure. Each property is the model's logical name
backed by its bound column — `o_orderkey AS order_id` — so every query names
`order_id`, never the physical column (your `$PROJECT`/`$DATASET` appear in the
fully qualified names). Push also prints warnings and the Knowledge Catalog
plan, which this output leaves out:

```sql
Pushing semantic model (BigQuery Graph)...
-- BigQuery Graph --
-- bigquery.googleapis.com/projects/$PROJECT/datasets/$DATASET/propertyGraphs/$GRAPH
CREATE OR REPLACE PROPERTY GRAPH `$PROJECT.$DATASET.$GRAPH`
NODE TABLES (
  `$PROJECT.$DATASET.orders` AS orders
    KEY(o_orderkey)
    PROPERTIES(
      o_orderkey AS order_id,
      o_custkey AS customer_id,
      net_amount,
      MEASURE(SUM(net_amount)) AS revenue
    ),
  `$PROJECT.$DATASET.customer` AS customer
    KEY(c_custkey)
    PROPERTIES(
      c_custkey AS customer_id,
      c_name AS name
    ),
  `$PROJECT.$DATASET.lineitem` AS lineitem
    KEY(l_linekey)
    PROPERTIES(
      l_linekey AS line_id,
      l_orderkey AS order_id
    )
)
EDGE TABLES (
  `$PROJECT.$DATASET.orders` AS placed_by
    KEY(o_orderkey)
    SOURCE KEY(o_orderkey) REFERENCES orders(o_orderkey)
    DESTINATION KEY(o_custkey) REFERENCES customer(c_custkey)
    NO PROPERTIES,
  `$PROJECT.$DATASET.lineitem` AS part_of
    KEY(l_linekey)
    SOURCE KEY(l_linekey) REFERENCES lineitem(l_linekey)
    DESTINATION KEY(l_orderkey) REFERENCES orders(o_orderkey)
    NO PROPERTIES
);

Deployed 1 BigQuery Graph(s).
```

### View the semantic model

The graph is now a resource in your dataset, and the console draws its schema as
a diagram of node and edge tables — easier to read than the DDL above. Print the
BigQuery Studio link to the dataset:

```bash
# printf with a single-quoted format string: the `!` are literal, not bash history expansion.
printf 'https://console.cloud.google.com/bigquery?project=%s&ws=!1m4!1m3!3m2!1s%s!2s%s\n' "$PROJECT" "$PROJECT" "$DATASET"
```

Open the link, expand the `$DATASET` dataset in the Explorer, and click the
`$GRAPH` property graph. Its schema renders as a visual graph of the nodes and
the edges that connect them.

### Query Semantic Model: Metrics

Now ask the same question — revenue by customer — two ways.

**Before** — hand-written SQL. An analyst who wants revenue "with the line-item
detail" writes the obvious join across all three tables:

```bash
bq query --use_legacy_sql=false --nouse_cache '
SELECT c.c_name, SUM(o.net_amount) AS revenue
FROM `'"$PROJECT.$DATASET"'.customer` c
JOIN `'"$PROJECT.$DATASET"'.orders` o    ON o.o_custkey  = c.c_custkey
JOIN `'"$PROJECT.$DATASET"'.lineitem` li ON li.l_orderkey = o.o_orderkey
GROUP BY c.c_name ORDER BY c.c_name'
```

The result is **wrong**. Joining in `lineitem` repeats each order's `net_amount`
once per line, so revenue is inflated by the line count — Acme's `90 + 200` becomes
`90×2 + 200×1 = 380`, Globex's `40` becomes `40×3 = 120`:

```
+--------+---------+
| c_name | revenue |
+--------+---------+
| Acme   |   380.0 |   <- should be 290
| Globex |   120.0 |   <- should be 40
+--------+---------+
```

Nothing errors. The query succeeds and returns a total that is too large. This is
the fan-out trap: any consumer that writes its own join can hit it.

**After** — through the model's `revenue` measure. A measure is a *symmetric
aggregate*: it sums each order once however the graph is traversed, so the
fan-out cannot double-count. You read it by flattening the graph with
`GRAPH_EXPAND` and wrapping the measure in `AGG()`, with columns named
`<node>_<field>`. The query names no table, no join, and no formula:

```bash
bq query --use_legacy_sql=false --nouse_cache '
SELECT customer_name AS name, AGG(orders_revenue) AS revenue
FROM GRAPH_EXPAND("'"$PROJECT.$DATASET.$GRAPH"'")
GROUP BY name ORDER BY name'
```

This one is **right**:

```
+--------+---------+
| name   | revenue |
+--------+---------+
| Acme   |   290.0 |
| Globex |    40.0 |
+--------+---------+
```

Same question, same data: the hand-written join inflates the total, the measure
returns the correct one. `revenue` is now an enforced, queryable concept. The
join and the formula come from the model rather than from whoever writes the
query, so the correct answer is the default one.

`GRAPH_EXPAND` reads the graph from one root table, an entity that no
relationship names as its `to`. Here the root is `lineitem`. The function joins
every other table to the root with LEFT JOINs, so it reads only the rows that
some root row reaches. An order with no line items would be left out of
`revenue`. A customer with no orders would not appear, and a metric that counts
customers would leave it out. A graph with more than one root needs a
`start_node`.

When the graph reaches one table by two paths, see
[Reading metrics with `GRAPH_EXPAND`](reference.md#reading-metrics-with-graph_expand).

> **Tips.** Use `--nouse_cache` — `GRAPH_EXPAND` result caches are not
> invalidated by graph edits. Output columns are `<node>_<field>` and
> `<node>_<measure>`. Don't try to list them with
> `BQ.SHOW_GRAPH_EXPAND_SCHEMA` or `SELECT *`: both fail on a graph that has
> measures. Each metric's Knowledge Catalog entry ends with its ready-to-run
> query (see [Consume with an agent](#consume-with-an-agent)).

### Query Semantic Model: GQL

Metrics answer aggregate questions. To follow the relationships between entities,
query the graph with graph query language (GQL), which matches a pattern of nodes
and edges. This walks the `placed_by` edge to count each customer's
orders:

```bash
bq query --use_legacy_sql=false --nouse_cache '
GRAPH `'"$PROJECT.$DATASET.$GRAPH"'`
MATCH (o:orders)-[:placed_by]->(c:customer)
RETURN c.name AS customer, COUNT(o.order_id) AS orders
GROUP BY customer ORDER BY customer'
```

```
+----------+--------+
| customer | orders |
+----------+--------+
| Acme     |      2 |
| Globex   |      1 |
+----------+--------+
```

This is standalone GQL. The pattern and the model's property names are portable
across graph query engines; only the graph reference is engine-specific, and here
BigQuery takes the fully qualified `$PROJECT.$DATASET.$GRAPH`.

### Consume with an agent

The two queries above were written by someone who already knew the graph name,
the node labels and the measure. An agent starts from a question instead, and
the push you just ran left it everything it needs in Knowledge Catalog: the
semantic entries, their annotation aspects (synonyms, examples, field-level
`ai_context`, expressions, binding and hydration — provisioned by `kcmd init`),
and binding links from each entity to its BigQuery node view and graph node
entry. Those links need the entry group in the dataset's location (`us` for a
`US` dataset); with `LOCATION=global` push skips them and says so (see
[Reference → What gets created in Knowledge Catalog](reference.md#what-gets-created-in-knowledge-catalog)).

A generic agent skill, `semantic-navigator`, follows one protocol for any model
pushed by kcmd. It names no entity, table, metric or project:

1. **Find** — one `search_entries` call over the catalog with the question's
   business terms; synonyms on the `semantic-ai-context` aspect make
   `"turnover"` find `revenue`.
2. **Ground** — one `lookup_context` call on the hits. It returns each entry's
   description and schema, and push ends each description with how to read
   the entry: a metric's ready-to-run `Query:` (`AGG(<node>_<measure>)` over
   `GRAPH_EXPAND`), an entity's `Read through:` node view and graph node (see
   [Reference → What an agent reads through `lookup_context`](reference.md#what-an-agent-reads-through-lookup_context)).
3. **Execute** — pick the cheapest correct form:
   - a metric → its `Query:`, with any `WHERE` / `GROUP BY` added over the
     `GRAPH_EXPAND` columns, as in
     [Query Semantic Model: Metrics](#query-semantic-model-metrics) above —
     never a hand-written join;
   - a path or an absence ("customers with no orders") → GQL `MATCH`, with
     `NOT EXISTS` or a bounded quantifier such as `{1,5}`;
   - a plain fact about one entity → the node view named in `Read through:`,
     which already applies the grain, normalization and resolution rules;
   - nothing modeled → fall back to the raw tables, and say so in the answer.
4. **Answer** — cite the metric or entity used and any instruction that shaped
   the query.

Its budget is at most three catalog calls and three queries per question. It
takes `GRAPH_EXPAND` column names from the `<node>_<field>` rule and the schema
`lookup_context` returns, and it never probes the graph.
Put the skill wherever your agent harness loads skills from, and connect the
harness to the Knowledge Catalog MCP server and BigQuery. Then ask it "revenue
by customer". It should return the `290 / 40` result above, not the fan-out
`380 / 120`.

---

## 4. Deploy the same model to Spanner

The same customers and orders usually live in more than one store. Step 3 bound
and deployed the `analytical` profile — the BigQuery warehouse. An operational
Spanner database holds the same business, but its tables are named differently
(`Customers`, `Orders`, `LineItems`), its columns are named differently
(`FullName`, `OrderId`), and it does not carry `net_amount` — a settled figure
the warehouse computes rather than one the live store keeps.

### Write the binding profile

Add a **second profile** beside the first. Like the `analytical` one, it changes
only where each entity reads from and which column each field binds to; it never
changes what an entity, a relationship, or a metric *means* (for the full
contract, see [binding profiles](profiles.md)). Write the operational binding
as `sales.profile.operational.yaml` and register the Spanner deployment in
`sales.yaml`:

```bash
export SPANNER_INSTANCE="${SPANNER_INSTANCE:-<your-spanner-instance>}"   # a Spanner ENTERPRISE-edition instance
export SPANNER_DB="${SPANNER_DB:-<your-googlesql-database>}"
SPANNER_DB_NAME=projects/$PROJECT/instances/$SPANNER_INSTANCE/databases/$SPANNER_DB
SPANNER_TARGET=spanner.googleapis.com/$SPANNER_DB_NAME/graphs/$GRAPH

cat >> catalog/EntryGroups/$DATASET/sales.yaml <<YAML
      - name: operational
        target: $SPANNER_TARGET
        profile: operational
YAML

cat > catalog/EntryGroups/$DATASET/sales.profile.operational.yaml <<YAML
name: operational
entities:
  - name: orders
    source: spanner.googleapis.com/$SPANNER_DB_NAME/tables/Orders
    primary_key: [OrderId]
    fields:
      - { name: order_id,    expression: OrderId }
      - { name: customer_id, expression: CustomerId }
    fields_exclude: [net_amount]         # the operational store has no settled total
  - name: customer
    source: spanner.googleapis.com/$SPANNER_DB_NAME/tables/Customers
    primary_key: [CustomerId]
    fields:
      - { name: customer_id, expression: CustomerId }
      - { name: name,        expression: FullName }
  - name: lineitem
    source: spanner.googleapis.com/$SPANNER_DB_NAME/tables/LineItems
    primary_key: [LineId]
    fields:
      - { name: line_id,  expression: LineId }
      - { name: order_id, expression: OrderId }
relationships:
  - { name: placed_by, from_columns: [CustomerId], to_columns: [CustomerId] }
  - { name: part_of,   from_columns: [OrderId],    to_columns: [OrderId] }
metrics_exclude: "*"                     # Spanner Graph has no measures
YAML
```

The profile carries only bindings, in Spanner's column names: each entity's
table and key columns, each field's column, and each relationship's join
columns. It also excludes the one field the store does not have, and every
metric. The relationships, the metric, the labels and the grain themselves are
logical and live once in the model.

### Create the tables

Create the operational tables in a database on an Enterprise or Enterprise Plus
edition instance, or a free trial instance. Spanner Graph needs one of these,
and push refuses a Standard edition instance. Create the database with its three
tables, then load a little data:

```bash
gcloud spanner databases create $SPANNER_DB --instance=$SPANNER_INSTANCE \
  --ddl='CREATE TABLE Customers (CustomerId INT64 NOT NULL, FullName STRING(MAX)) PRIMARY KEY(CustomerId)' \
  --ddl='CREATE TABLE Orders (OrderId INT64 NOT NULL, CustomerId INT64) PRIMARY KEY(OrderId)' \
  --ddl='CREATE TABLE LineItems (LineId INT64 NOT NULL, OrderId INT64) PRIMARY KEY(LineId)'

gcloud spanner databases execute-sql $SPANNER_DB --instance=$SPANNER_INSTANCE \
  --sql="INSERT INTO Customers (CustomerId, FullName) VALUES (1,'Acme'),(2,'Globex')"
gcloud spanner databases execute-sql $SPANNER_DB --instance=$SPANNER_INSTANCE \
  --sql="INSERT INTO Orders (OrderId, CustomerId) VALUES (100,1),(101,1),(102,2)"
gcloud spanner databases execute-sql $SPANNER_DB --instance=$SPANNER_INSTANCE \
  --sql="INSERT INTO LineItems (LineId, OrderId) VALUES (1,100),(2,100),(3,101),(4,102),(5,102),(6,102)"
```

> **Why the tables come before the Spanner push.** Push does not create the
> tables. Its graph check reads them before anything is written, so the tables
> must exist first.

### Inspect the binding profiles

The model now has two profiles. `kcmd profiles` lists them both and reports what
each one can answer:

```bash
kcmd profiles
```

```
Model 'sales' ($DATASET):
  profile 'analytical'
    target: bigquery.googleapis.com/projects/$PROJECT/datasets/$DATASET/propertyGraphs/sales
    sources:
      orders -> bigquery.googleapis.com/projects/$PROJECT/datasets/$DATASET/tables/orders
      customer -> bigquery.googleapis.com/projects/$PROJECT/datasets/$DATASET/tables/customer
      lineitem -> bigquery.googleapis.com/projects/$PROJECT/datasets/$DATASET/tables/lineitem
    cannot answer: nothing withheld.
  profile 'operational'
    target: spanner.googleapis.com/projects/$PROJECT/instances/$SPANNER_INSTANCE/databases/$SPANNER_DB/graphs/sales
    sources:
      orders -> spanner.googleapis.com/projects/$PROJECT/instances/$SPANNER_INSTANCE/databases/$SPANNER_DB/tables/Orders
      customer -> spanner.googleapis.com/projects/$PROJECT/instances/$SPANNER_INSTANCE/databases/$SPANNER_DB/tables/Customers
      lineitem -> spanner.googleapis.com/projects/$PROJECT/instances/$SPANNER_INSTANCE/databases/$SPANNER_DB/tables/LineItems
    cannot answer:
      field orders.net_amount (excluded)
      metric revenue (excluded)
  profile 'default': warning: model 'sales' (sales) has an unbound 'default' profile: the model file leaves entities 'orders', 'customer' and 'lineitem' without a source. It cannot be queried through 'default'.
```

Both profiles now show side by side: `analytical` binds every field, so it
withholds nothing; `operational` excludes `net_amount`, and every metric. (`kcmd profiles`
shows each source as its resource name; the Spanner graph itself references the
bare `Orders`.)

`revenue` is `SUM(orders.net_amount)`. The operational profile excludes
`net_amount`, and a metric that reaches an excluded field has to be excluded
too. The profile also deploys to Spanner, whose graphs have no measures, so it
excludes every metric with `metrics_exclude: "*"`, which covers `revenue`. The
`analytical` profile binds `net_amount`, so the same metric is available under
the binding step 3 used. One model; each store
answers the part of it that its data can back.

### Deploy the semantic model

Now deploy the bound model to Spanner. The `operational` deployment's target is
a Spanner Graph, so selecting `--deployment operational` sends the model to
Spanner — no backend flag needed — after publishing the model and its profile
files to Knowledge Catalog. `--print` shows the generated DDL:

```bash
kcmd push --deployment operational --print
```

Push also prints warnings and the Knowledge Catalog plan, which this output
leaves out:

```
Note: model 'sales' (sales, deployment 'operational') excludes field 'orders.net_amount'. It leaves metric 'revenue' unavailable.
Pushing semantic model (Spanner Graph)...
-- Spanner Graph --
-- spanner.googleapis.com/projects/$PROJECT/instances/$SPANNER_INSTANCE/databases/$SPANNER_DB/graphs/sales
CREATE OR REPLACE PROPERTY GRAPH sales
NODE TABLES (
  Orders AS orders
    KEY(OrderId)
    PROPERTIES(
      OrderId AS order_id,
      CustomerId AS customer_id
    ),
  Customers AS customer
    KEY(CustomerId)
    PROPERTIES(
      CustomerId AS customer_id,
      FullName AS name
    ),
  LineItems AS lineitem
    KEY(LineId)
    PROPERTIES(
      LineId AS line_id,
      OrderId AS order_id
    )
)
EDGE TABLES (
  Orders AS placed_by
    KEY(OrderId)
    SOURCE KEY(OrderId) REFERENCES orders(OrderId)
    DESTINATION KEY(CustomerId) REFERENCES customer(CustomerId)
    NO PROPERTIES,
  LineItems AS part_of
    KEY(LineId)
    SOURCE KEY(LineId) REFERENCES lineitem(LineId)
    DESTINATION KEY(OrderId) REFERENCES orders(OrderId)
    NO PROPERTIES
);

Deployed 1 Spanner Graph(s).
```

The graph still speaks the model's vocabulary — the properties are `order_id`,
`name`, and the rest — but each is now backed by the profile's Spanner column
(`OrderId AS order_id`, `FullName AS name`). The key and reference clauses
name the physical columns (`KEY(OrderId)`), because a Spanner graph keys on the
table's real column rather than the property alias. Three things also differ from the
BigQuery DDL in step 3:

- **Bare table and graph names.** A Spanner property graph names tables inside
  one database, so there is no backticked `project.dataset.` qualifier — the DDL
  names each table as its `source` does after `tables/` (`Orders`, or
  `ops.stations` for a table in schema `ops`).
- **No `MEASURE`.** Spanner Graph has no measures, so a profile that deploys to
  Spanner excludes every metric, as `operational` does with
  `metrics_exclude: "*"`. Author metrics as usual; a BigQuery target still emits
  them.
- **No `OPTIONS`.** Descriptions and synonyms are not written into the Spanner
  DDL; they live in Knowledge Catalog instead.

> **Knowledge Catalog stays in sync.** Every push publishes the model file and
> its sibling profile files to Knowledge Catalog before deploying the selected
> deployment(s). Adding a binding profile changes nothing logical — the single
> set of entity, metric, and relationship entries from step 2 describes both
> graphs.

### Query Semantic Model: GQL

Query it with the same GQL query you ran on BigQuery in step 3, now against the
bare `sales` graph. The query names the
model's properties (`name`, `order_id`); the profile's column bindings are
invisible to it:

```bash
gcloud spanner databases execute-sql $SPANNER_DB --instance=$SPANNER_INSTANCE \
  --sql="GRAPH sales MATCH (o:orders)-[:placed_by]->(c:customer)
         RETURN c.name AS customer, COUNT(o.order_id) AS orders
         GROUP BY customer ORDER BY customer"
```

```
customer  orders
Acme      2
Globex    1
```

The one model now backs two stores: the BigQuery warehouse from step 3, where
`revenue` is a measure, and this operational Spanner graph, where the same
entities and relationships are queried live and `revenue` is computed in SQL or
the application rather than by the graph. `customer`, `placed_by`, and
every field mean the same thing in both; only the bindings differ.

> **Deploy every deployment in one run.** This codelab pushed the two
> deployments in separate steps with `--deployment` to show each backend. With
> both listed in `deployments:`, a bare `kcmd push` deploys every deployment at
> once — the analytical graph to BigQuery and the operational graph to Spanner —
> after publishing the model to Knowledge Catalog once. At the other end,
> `kcmd push --no-deployment` deploys no graph and publishes only to Knowledge
> Catalog. Neither names a backend: each deployment's `target` selects it.

---

## 5. Model a class hierarchy with `extends`

A customer and a supplier are both parties you deal with. When several entities
are kinds of one thing, declare the general kind once and say each specific kind
`extends` it. A query written against the general kind then reaches every
specific kind. This step adds a `supplier` entity beside `customer` and lifts the
shared idea into an abstract `party` supertype, then deploys the result to
BigQuery. This step builds on step 4. For the modeling guide, see
[class hierarchies](inheritance.md); for
the generation rules, see
[Reference → Class hierarchies](reference.md#class-hierarchies-extends--labels).

### Add the supertype and a second subtype

Rewrite the logical model to add three things: an abstract `party` that declares
the shared `name` field, an `extends: [party]` on `customer`, and a new
`supplier` entity that also extends `party`. `party` is `abstract`, so it has no
`source` and no key and produces no node table; it survives in the graph only as
a label on its subtypes. Each subtype inherits `name`, with its datatype, from
`party`, and the profile binds it to that subtype's own column. The two
subtypes line up under the shared label by that name:

```bash
cat > catalog/EntryGroups/$DATASET/sales.yaml <<YAML
version: "0.2.0.dev0/google"
semantic_model:
  - name: sales
    description: Orders, line items, and customers for the codelab
    deployments:
      - name: analytical
        target: $TARGET
        profile: analytical
      - name: operational
        target: $SPANNER_TARGET
        profile: operational
    entities:
      - name: orders
        primary_key: [order_id]
        fields:
          - { name: order_id,    datatype: Integer }
          - { name: customer_id, datatype: Integer }
          - { name: net_amount,  datatype: Decimal }
      - name: party
        abstract: true               # no source, no key, no node table; a shared label
        fields:
          - { name: name, datatype: String }
      - name: customer
        extends: [party]
        primary_key: [customer_id]
        fields:
          - { name: customer_id, datatype: Integer }
      - name: supplier
        extends: [party]
        primary_key: [supplier_id]
        fields:
          - { name: supplier_id, datatype: Integer }
      - name: lineitem
        primary_key: [line_id]
        fields:
          - { name: line_id,  datatype: Integer }
          - { name: order_id, datatype: Integer }
    relationships:
      - name: placed_by
        from: orders
        to: customer
        from_columns: [customer_id]
        to_columns: [customer_id]
      - name: part_of
        from: lineitem
        to: orders
        from_columns: [order_id]
        to_columns: [order_id]
    metrics:
      - name: revenue
        datatype: Decimal
        expression:
          dialects: [{ dialect: BIGQUERY, expression: SUM(orders.net_amount) }]
YAML
```

```mermaid
classDiagram
    class party {
        <<abstract>>
        name : string
    }
    class customer {
        customer_id : integer
    }
    class supplier {
        supplier_id : integer
    }
    party <|-- customer
    party <|-- supplier
```

Add the `supplier` binding to both profiles. `party` binds nothing, since it has no
table. Each subtype's own binding supplies the column behind the `name` field that
its `party` label reads. A named profile binds every concrete entity, so the
`operational` profile from step 4 needs `supplier` too. Rewrite both profiles:

```bash
cat > catalog/EntryGroups/$DATASET/sales.profile.analytical.yaml <<YAML
name: analytical
entities:
  - name: orders
    source: bigquery.googleapis.com/$BQ_DS/tables/orders
    primary_key: [o_orderkey]
    fields:
      - { name: order_id,    expression: o_orderkey }
      - { name: customer_id, expression: o_custkey }
      - { name: net_amount,  expression: net_amount }
  - name: customer
    source: bigquery.googleapis.com/$BQ_DS/tables/customer
    primary_key: [c_custkey]
    fields:
      - { name: customer_id, expression: c_custkey }
      - { name: name,        expression: c_name }
  - name: supplier
    source: bigquery.googleapis.com/$BQ_DS/tables/supplier
    primary_key: [s_suppkey]
    fields:
      - { name: supplier_id, expression: s_suppkey }
      - { name: name,        expression: s_name }
  - name: lineitem
    source: bigquery.googleapis.com/$BQ_DS/tables/lineitem
    primary_key: [l_linekey]
    fields:
      - { name: line_id,  expression: l_linekey }
      - { name: order_id, expression: l_orderkey }
relationships:
  - { name: placed_by, from_columns: [o_custkey],  to_columns: [c_custkey] }
  - { name: part_of,   from_columns: [l_orderkey], to_columns: [o_orderkey] }
YAML

cat > catalog/EntryGroups/$DATASET/sales.profile.operational.yaml <<YAML
name: operational
entities:
  - name: orders
    source: spanner.googleapis.com/$SPANNER_DB_NAME/tables/Orders
    primary_key: [OrderId]
    fields:
      - { name: order_id,    expression: OrderId }
      - { name: customer_id, expression: CustomerId }
    fields_exclude: [net_amount]
  - name: customer
    source: spanner.googleapis.com/$SPANNER_DB_NAME/tables/Customers
    primary_key: [CustomerId]
    fields:
      - { name: customer_id, expression: CustomerId }
      - { name: name,        expression: FullName }
  - name: supplier
    source: spanner.googleapis.com/$SPANNER_DB_NAME/tables/Suppliers
    primary_key: [SupplierId]
    fields:
      - { name: supplier_id, expression: SupplierId }
      - { name: name,        expression: CompanyName }
  - name: lineitem
    source: spanner.googleapis.com/$SPANNER_DB_NAME/tables/LineItems
    primary_key: [LineId]
    fields:
      - { name: line_id,  expression: LineId }
      - { name: order_id, expression: OrderId }
relationships:
  - { name: placed_by, from_columns: [CustomerId], to_columns: [CustomerId] }
  - { name: part_of,   from_columns: [OrderId],    to_columns: [OrderId] }
metrics_exclude: "*"
YAML
```

### Create the supplier table

Create the `supplier` table in BigQuery and load two rows, and add an empty `Suppliers` table to the Spanner database:

```bash
bq query --use_legacy_sql=false '
CREATE OR REPLACE TABLE `'"$PROJECT.$DATASET"'.supplier` AS
SELECT * FROM UNNEST([STRUCT(1 AS s_suppkey, "Northwind" AS s_name),
                      STRUCT(2, "Initech")]);'

gcloud spanner databases ddl update $SPANNER_DB --instance=$SPANNER_INSTANCE \
  --ddl='CREATE TABLE Suppliers (SupplierId INT64 NOT NULL, CompanyName STRING(MAX)) PRIMARY KEY(SupplierId)'
```

### Deploy and read the labels

Deploy the model again. The `orders`, `lineitem`, and edge tables are unchanged
from step 3; the two node tables that matter now each carry the `party` label
alongside their own default label. Each renders `name` from its own column:
`c_name` on the customer table, `s_name` on the supplier table. The shared label
reconciles by property name, so the two tables never have to agree on a physical
column:

```bash
kcmd push --deployment analytical --print
```

Push also prints warnings and the Knowledge Catalog plan, which this output
leaves out:

```sql
Pushing semantic model (BigQuery Graph)...
-- BigQuery Graph --
-- bigquery.googleapis.com/projects/$PROJECT/datasets/$DATASET/propertyGraphs/$GRAPH
CREATE OR REPLACE PROPERTY GRAPH `$PROJECT.$DATASET.$GRAPH`
NODE TABLES (
  ...
  `$PROJECT.$DATASET.customer` AS customer
    KEY(c_custkey)
    DEFAULT LABEL
    PROPERTIES(
      c_custkey AS customer_id,
      c_name AS name
    )
    LABEL party
    PROPERTIES(
      c_name AS name
    ),
  `$PROJECT.$DATASET.supplier` AS supplier
    KEY(s_suppkey)
    DEFAULT LABEL
    PROPERTIES(
      s_suppkey AS supplier_id,
      s_name AS name
    )
    LABEL party
    PROPERTIES(
      s_name AS name
    ),
  ...
);

Deployed 1 BigQuery Graph(s).
```

### Query the supertype

A query against `party` reaches both subtypes. Match every party and return its
name:

```bash
bq query --use_legacy_sql=false --nouse_cache '
GRAPH `'"$PROJECT.$DATASET.$GRAPH"'`
MATCH (p:party)
RETURN p.name AS name ORDER BY name'
```

Every customer and every supplier comes back, each once, because each real party
lives in exactly one table:

```
+-----------+
|   name    |
+-----------+
| Acme      |
| Globex    |
| Initech   |
| Northwind |
+-----------+
```

`MATCH (:customer)` still returns Acme and Globex alone, and `MATCH (:supplier)`
Northwind and Initech alone: each subtype keeps its own label as well as the
shared one.

> **Spanner works the same way.** Inheritance deploys identically to Spanner
> Graph — the extra labels and the flattened fields are the same on both
> backends. `kcmd push --deployment operational` now deploys `supplier`, with
> the `party` label, to the step 4 graph. Spanner carries no measures, as it
> does for any model.

---

## 6. Clean up

Drop the BigQuery dataset (tables, including `supplier`, plus the property
graph):

```bash
bq rm -r -f -d $PROJECT:$DATASET
```

Drop the Spanner database from step 4 (its tables and the graph go with it):

```bash
gcloud spanner databases delete $SPANNER_DB --instance=$SPANNER_INSTANCE --quiet
```

Remove the Knowledge Catalog entries and entry group via REST. Deleting the
model entry deletes the model's other entries with it, and Dataplex deletes a
link together with any entry it references, so the links go too:

```bash
TOKEN=$(gcloud auth application-default print-access-token)
DATAPLEX=${DATAPLEX_ENDPOINT:-https://dataplex.googleapis.com}
EG=projects/$PROJECT/locations/$LOCATION/entryGroups/$DATASET

curl -s -X DELETE -H "Authorization: Bearer $TOKEN" \
  "$DATAPLEX/v1/$EG/entries/sales" >/dev/null
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" "$DATAPLEX/v1/$EG"
```

Remove the local workspace that step 1 created:

```bash
rm -rf ~/semantic-model-codelab
```
