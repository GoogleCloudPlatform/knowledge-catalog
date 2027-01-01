# What push and pull preserve

Your model document is the source of truth. Pushing it (to Knowledge Catalog
and to a property graph in BigQuery or Spanner) and pulling it back are each
**lossy in specific ways**. The catalog keeps metadata, the graph keeps what it
can query, and `pull` can only return what the catalog was given. This page is
the one authoritative map of what survives each direction. Keep your authored
document.

Which backend a push deploys to (BigQuery or Spanner) is set by each entry's
`target` in `deployments`, and which binding feeds it is set by that entry's
`profile`; neither is a backend flag on the command line (see
[Reference: push](reference.md#push) for `--deployment` and
`--no-deployment`). Each destination has its own section below, starting with
[To Knowledge Catalog](#to-knowledge-catalog).

## The round-trip matrix

Rows are what you authored; columns are its fate in each direction. `✓` = comes
back as authored, in the normal forms that
[What pull recovers](#what-pull-recovers) lists; `—` = not present in that
destination. Footnotes carry the
nuances that don't fit a cell. BigQuery and Spanner each get a column; they
agree on every structural row and differ only where a Spanner target has no
`MEASURE` and no `OPTIONS` metadata, and in which SQL text a field reads (see
[To Spanner](#to-spanner)).

| Authored element                                               | → Knowledge Catalog             | Recovered by `pull`                            | → BigQuery                                                           | → Spanner                                                            |
|----------------------------------------------------------------|---------------------------------|------------------------------------------------|----------------------------------------------------------------------|----------------------------------------------------------------------|
| Entity (name, `source`)                                        | `semantic-entity` entry¹⁰       | ✓                                              | `NODE TABLE`                                                         | `NODE TABLE`                                                         |
| Field                                                          | `schema` aspect field           | ✓ (type²)                                      | column on the node table¹                                            | column on the node table¹                                            |
| Field `label`                                                  | `schema` per-field annotation   | ✓                                              | `OPTIONS(extensions=[("label", ...)])`                               | — dropped                                                            |
| Field / metric `display_name` and `extended_metadata`          | — not stored yet (rejected on push)¹⁶ | —¹⁶                                            | — dropped                                                            | — dropped                                                            |
| Field expression (`sql` and `nonportable_dialects`)            | `sql-expressions` aspect³       | ✓³                                             | builds the DDL                                                       | builds the DDL                                                       |
| Field dimension role (`is_time`)                               | `schema` per-field `semantic`³  | ✓³                                             | `OPTIONS(extensions=[("is_time", "true")])`                          | — dropped                                                            |
| Primary key (field names)                                      | `semantic-entity.primaryKey`    | ✓                                              | `KEY(...)` on the node table                                         | `KEY(...)` on the node table                                         |
| Unique keys (field names)                                      | `semantic-entity.uniqueConstraints` | ✓                                          | — dropped                                                            | — dropped                                                            |
| Metric (model-level or entity-scoped)                          | `semantic-metric` entry         | ✓ (type⁵)                                      | `MEASURE`⁴                                                           | — dropped (no `MEASURE`)                                             |
| Relationship                                                   | `semantic-relationship` entry¹⁵ | ✓⁶                                             | `EDGE TABLE`                                                         | `EDGE TABLE`                                                         |
| Relationship `cardinality`                                     | — not stored yet (rejected on push)¹⁵ | —¹⁵                                            | drives `EDGE TABLE` and join checks¹⁵                                | drives `EDGE TABLE` and join checks¹⁵                                |
| Entity `extends`                                               | `semantic-entity.extends`       | ✓                                              | `LABEL` clauses + flattened fields                                   | `LABEL` clauses + flattened fields                                   |
| Action                                                         | `semantic-action` entry¹²       | ✓¹²                                            | — not deployed¹²                                                     | — not deployed¹²                                                     |
| Constraint                                                     | `semantic-constraint` entry¹³   | ✓¹³                                            | — not deployed¹³                                                     | — not deployed¹³                                                     |
| `description` (entity / metric / field / relationship)         | entry description / `schema`    | ✓                                              | `OPTIONS(description)`                                               | — dropped                                                            |
| `ai_context.synonyms`                                          | `semantic-*` aspect / `schema`  | ✓                                              | `OPTIONS(synonyms=[...])`                                            | — dropped                                                            |
| `ai_context.instructions`                                      | `guidelines` aspect⁷            | ✓⁷                                             | `OPTIONS(extensions=[("instructions", ...)])`                        | — dropped                                                            |
| `ai_context.examples`                                          | `overview` aspect               | ✓                                              | `OPTIONS(extensions=[("examples", ...)])`                            | — dropped                                                            |
| Model-level `description` / `instructions`                     | on the model entry              | ✓⁸                                             | — dropped⁸                                                           | — dropped⁸                                                           |
| Model-level `ai_context.synonyms` / `examples`                 | `semantic-model` / `overview`   | ✓                                              | — dropped                                                            | — dropped                                                            |
| `deployments` (`name`, `target`, `profile`)                    | recorded on the model entry     | ✓                                              | names the graph                                                      | names the graph                                                      |
| Binding profile (`<model>.profile.<name>.yaml`)                | on the model's entries¹⁴        | ✓¹⁴                                            | one graph per BigQuery deployment                                    | one graph per Spanner deployment                                     |
| Portable `sql` (`OSSIE_SQL_2026`) or vendor-dialect `nonportable_dialects[]` entry¹¹ | `sql-expressions` aspect | ✓                                              | — not used directly; translate with `kcmd import --transpile`        | — not used directly; translate `sql` with `kcmd import --transpile`  |
| `nonportable_extensions` from a vendor other than GOOGLE       | `semantic-extensions` aspect⁹   | ✓⁹                                             | — not in graph                                                       | — not in graph                                                       |

1. **Field type source.** The graph uses the source column's own type; a
   field's authored `datatype` is not carried.
2. **Field type.** Every concrete type round-trips. Push stores a field with
   no `datatype` as `dataType` `Opaque`, and `pull` writes no `datatype` for an
   `Opaque` field, so a field typed `Opaque` comes back untyped.
3. **Expressions and dimension role.** Push stores each field's portable `sql`
   (with no dialect) and `nonportable_dialects` entries in its entity's
   `sql-expressions` aspect, and its dimension role and `is_time` in the
   `schema` aspect, and `pull` rebuilds both from there.
4. **Metric shape.** Both entity-scoped and model-level metrics must resolve to
   exactly one concrete leaf entity for a BigQuery graph, or the push is
   rejected. Each metric must also read every field inside `SUM`, `AVG`,
   `COUNT`, `MIN` or `MAX`, each over one operand, and scalar SQL may combine
   them, as in `SUM(orders.amount) / COUNT(orders.order_id)`. Otherwise the push
   is rejected. A model-level metric calling `AGG(entity.metric)` expands its
   entity-scoped metric when transpiled with `kcmd import --transpile`.
5. **Metric type.** A metric's data type round-trips as a field's does (see
   footnote 2): an untyped or `Opaque` metric comes back untyped.
6. **Relationship name.** A relationship's name is the last segment of its
   entry id, `<model>/relationships/<relationship>`, so it comes back as
   written.
7. **Guidelines aspect.** The `guidelines` aspect holds the
   `ai_context.instructions` and the custom `ai_context` members of the model,
   an entity, a field, a metric or a relationship. A field's `guidelines`
   aspect sits on its entity's entry at `Schema.<field>`. Push leaves out a
   custom member whose value Knowledge Catalog cannot store as written, such as
   `.inf`, and warns.
8. **Model-level metadata.** Neither graph has a home for statement-level
   metadata: BigQuery silently drops graph-statement `OPTIONS`, and Spanner
   carries no `OPTIONS` at all. The model's `description` and
   `ai_context.instructions` are carried into Knowledge Catalog instead.
9. **Other nonportable extensions.** A `nonportable_extensions` block from a
   vendor other than GOOGLE goes into the `semantic-extensions` aspect of the
   model, entity, field, metric or relationship that declares it (stored as JSON
   text), and `pull` writes it back as a plain YAML mapping. A stored record
   with an empty vendor name, a stored record whose data is not valid JSON of a
   mapping, or a stored `GOOGLE` record on any of those objects stops the pull.
   The graphs leave it out. The OWL importer emits none: it is import-only (see
   [Importing an OWL ontology](owl-import.md)).
10. **Logical (unbound) model.** A model with no bindings still publishes to
    Knowledge Catalog. An entity with no `source` gets an entry whose
    `semantic-entity` aspect records no source, and a relationship with no join
    fields still gets its entry and its links.
11. **Portable `sql` and vendor-dialect fallback.** What you author is an
    `expression` object with portable `sql` (`OSSIE_SQL_2026`),
    `nonportable_dialects[]` entries from the nine closed SQL dialects, or both
    (see [Model spec §2.5](model_spec.md#25-expressions)).
    `importedExpression` / `importedDialect` are not authored keys: the loader
    *derives* them from a non-canonical dialect entry (for example the
    `SNOWFLAKE` or `DATABRICKS` form a metric was imported from). In a model
    file, `kcmd import --transpile` adds a `BIGQUERY` entry to
    `nonportable_dialects` for a top-level `sql`, vendor-only, or double-quoted
    `ANSI_SQL` expression when it can translate the text, and adds a `SPANNER`
    entry (after `BIGQUERY`) for a top-level `sql` expression (skipping an
    existing `SPANNER` or unquoted `ANSI_SQL` entry). In each profile, it adds
    `BIGQUERY` when all bound tables are in BigQuery or BigLake, and `SPANNER`
    (from top-level `sql` only) when all bound tables are in Spanner GoogleSQL.
    Without the translation, kcmd warns about untranslatable or double-quoted
    text on a BigQuery or verified Spanner GoogleSQL table. Spanner, MySQL
    and Databricks also read a double-quoted name as text, so kcmd warns about
    that kind on their tables, apart from a Spanner table in a
    PostgreSQL-dialect database, which push, `kcmd profiles` and import judge as
    `POSTGRES` once they read its database's dialect.
    On a table in another database, it warns about a field or metric with no
    text that table runs. Push rejects a missing engine or `ANSI_SQL` entry on
    any binding used by a deployment: every bound field on a deployed binding,
    every unexcluded metric on a BigQuery deployment (inline or named profile),
    and every kept metric on a deployed named profile. On a deployed inline
    AlloyDB binding, push rejects missing-dialect fields and warns on
    missing-dialect metrics. On undeployed inline bindings (for example a
    catalog-only push of a portable `sql`-only model) and undeployed named
    profiles, push warns and still succeeds. `kcmd import` runs the same dialect
    check on AlloyDB tables and on Cloud SQL, Spanner, and third-party tables
    whose dialect it can read. On a deployed binding, `kcmd import --input
    first-party` rejects missing dialect text with push's error, whereas default
    third-party `kcmd import` reports it as a warning and writes the output
    file. On an undeployed binding, `kcmd import` warns in either mode. When
    import cannot read a table's dialect, it warns and skips the checks that
    need it.
    For their runtime warnings, `kcmd skills-generate` and `kcmd profiles
    --print-store` do not look up a third-party table's dialect. When a model in
    the scope can receive `--transpile` advice, they read each Spanner
    database's dialect from Spanner and use that verified dialect; otherwise, or
    when a Spanner database read fails, they assume `SPANNER` and withhold
    Spanner `--transpile` advice for unread Spanner databases. The check
    `--print-store` runs on the named profiles reads each table's dialect as
    push does.
    Import reads a Cloud SQL table it cannot look up as MySQL when the name has
    no schema. On any
    other table whose dialect a command has not looked up, kcmd warns only about
    a field or metric with no text in any dialect the table's name allows. A
    BigQuery
    graph reads a field's or metric's `BIGQUERY` entry, else its `ANSI_SQL` one. It never emits the
    vendor text or top-level `sql` directly. Push rejects a field or unexcluded
    metric with neither on any BigQuery deployment (on undeployed bindings, push
    warns instead; printing DDL directly outside `kcmd push` leaves out such a
    field or metric, or a metric that aggregates such a field, with a warning).
    A Spanner graph reads a field's `SPANNER` entry, else its `ANSI_SQL` one:
    push rejects a field with neither on any Spanner deployment, while printing
    DDL directly outside `kcmd push` leaves it out with a warning. See
    [Model spec §2.5](model_spec.md#25-expressions).
12. **Actions.** An action reaches Knowledge Catalog only, as one
    `semantic-action` entry under the model entry, and `pull` reads it back from
    that entry. Every other push target deploys nothing for it and warns once.
    Its `guards` are stored as constraint names and round-trip verbatim. A name
    whose constraint is absent from a pull is kept rather than dropped, so a
    partial pull never silently rewrites the author's model; the pull warns
    about the name it kept, and a push rejects the model until the constraint
    is back. A name the aspect repeats is the one exception, dropped to its
    single occurrence because the loader rejects a repeat and the document has
    to stay loadable. Its `affects` round-trips the same way, with the same
    exception for a repeated concept-and-operation pair. See
    [Modeling write operations](actions.md).
13. **Constraints.** A constraint reaches Knowledge Catalog only, as one
    `semantic-constraint` entry under the model entry, and `pull` reads it back.
    Every other push target deploys nothing for it and warns once. Publishing is
    all that push does with a constraint. No code in this repository runs a
    judge or dispatches actions; evaluating guards before a write belongs to the
    host or agent framework.
14. **Binding profiles and deployments.** A model may define several physical
    realizations in sibling `<model>.profile.<name>.yaml` files and reference
    them from `deployments` (see [Binding profiles](profiles.md) and
    [Reference: push](reference.md#push)); two deployments claiming the same
    target are rejected before anything deploys. Push records each named
    profile and what it binds on the model's entries, and `pull` rebuilds one
    profile file per named profile from them. The catalog stores no profile's
    actions, so a pulled profile file keeps the actions the local one binds.
    A named profile may also declare `entities_exclude` to exclude concrete
    entities. Knowledge Catalog does not store `entities_exclude` yet.
    `kcmd push` (including `--deployment` and `--no-deployment`) and
    `kcmd import --input first-party` (with or without `--transpile`, writing
    no files) reject any named profile with non-empty `entities_exclude`.
    `kcmd profiles` prints the profile coverage along with `push rejects:`
    and exits non-zero. `kcmd skills-generate` and
    `kcmd profiles --print-store` accept non-empty `entities_exclude`.
    Empty `entities_exclude: []` is accepted as a no-op everywhere.
15. **Relationship entries, cardinality, and links.** Each relationship gets
    its own `semantic-relationship` entry holding its endpoints and join fields.
    A `semantic-link` joins each ordered `(from, to)` pair of distinct related
    entities (including opposite-direction relationships, excluding
    self-relationships) and lists their relationships sorted by name, so
    several relationships in the same direction between the same two entities
    share one link. A `reference` link runs from each relationship's entry to
    each of its two entities (one `reference` link for a self-relationship).
    `kcmd` parses and validates relationship `cardinality` (`ManyToOne`,
    `OneToMany`, `OneToOne`), which drives graph DDL and join checks. Knowledge
    Catalog does not store `cardinality` yet. `kcmd push`, `kcmd profiles`, and
    `kcmd import --input first-party` reject models that declare `cardinality`.
    Default third-party `kcmd import` warns and writes the output file, and
    `kcmd skills-generate` and `kcmd profiles --print-store` skip the Knowledge
    Catalog aspect check.
    `kcmd pull` reads each relationship from its entry and reads no link.
    `kcmd pull` and an overwrite `kcmd push` over a stored 0.3.0 model reject
    any stored 0.3.0 `semantic-relationship` entry carrying a recognized
    `cardinality`.
16. **Display name and extended metadata.** `kcmd` parses and validates
    `display_name` and `extended_metadata` on fields, entity-scoped metrics, and
    model-level metrics. Neither BigQuery nor Spanner graph DDL carries them.
    Knowledge Catalog does not store them yet. `kcmd push`, `kcmd profiles`, and
    `kcmd import --input first-party` reject models that declare them. Default
    third-party `kcmd import` warns and writes the output file, and
    `kcmd skills-generate` and `kcmd profiles --print-store` skip the Knowledge
    Catalog aspect check.
    `kcmd pull` and an overwrite `kcmd push` over a stored 0.3.0 model reject
    any stored 0.3.0 `semantic-entity` or `semantic-metric` entry carrying
    `semantic-extended-metadata`.

## To Knowledge Catalog

The catalog holds the model's metadata. Every resource type it uses is a
built-in system type under `dataplex-types/global`, apart from the custom
`semantic-action` and `semantic-constraint` pairs that `kcmd init`
provisions. A push references those types and never creates them (see
[Reference → What gets created in Knowledge Catalog](reference.md#what-gets-created-in-knowledge-catalog)).

Every push publishes the model file as written to Knowledge Catalog: every
entity, metric, and relationship the document declares. Push stores each key
and join entry as the field's declared name, replacing alternate letter case or
quoting. A `pull` rebuilds the model and profile files from that metadata alone,
and changes a local file only
where it differs (see [What pull recovers](#what-pull-recovers)).

A logical model still produces complete entries (footnote 10).

**Model file and sibling profile files.** A model may define several physical
realizations (such as an analytical binding onto BigQuery in
`<model>.profile.analytical.yaml` and an operational one onto Spanner in
`<model>.profile.operational.yaml`) and list both in `deployments`. Push records
each named profile in the catalog metadata, and `pull` rebuilds the profile
files from it (footnote 14; see [Reference: push](reference.md#push)).

**Actions** follow the same one-entry-per-element rule as everything else: each
becomes a `semantic-action` entry under the model entry, carrying its executor,
typed parameters, `guards`, and `affects` in a `semantic-action` aspect. They
round-trip losslessly through `pull` (name, description, executor, typed
parameters, `guards`, `affects`, and `instructions`). A parameter projected
from a field round-trips as the projection it was authored as: the aspect
stores `concept` and `field` alongside the resolved scalar `type`, and a pull
writes the projection back out without the type, so re-loading resolves it from
the same field and arrives at the same parameter. Parameter `label` and
`ai_context` (`instructions`, `synonyms`, and `examples`) round-trip on both
standalone and projected parameters. Custom `ai_context` members
(`ai_context.custom`) on parameters are not stored in the custom aspect; a
projected parameter carrying only `ai_context.custom` loses it on push and
inherits the field's `ai_context` on pull. On a
projected parameter, inherited `description`, `label`, and `ai_context` come
back as the parameter's own: the loader resolves them onto the parameter when
the model loads, and nothing downstream separates an inherited value from one
written on the parameter, so a pulled document states them on the parameter as
well. Re-loading gives the same parameter, while the field and the parameter
each hold a copy, so changing the field later leaves the parameter unchanged.
A projection whose field is not in the pulled document comes back as a
declared parameter carrying the resolved `type` instead, since emitting a
`concept`/`field` pair that resolves to nothing would write a document that will
not load. A `sql` executor
round-trips its `statements` with the rest: they are the
write, not a note about it, so a catalog that dropped them would describe an
action nobody could re-deploy. The entry type is custom, so `kcmd init` creates
it; a model that declares no action never needs it.

What an action affects round-trips as a fact, not as the text it was authored
in. The two authored shapes (the bare name and the record) are one shape in
the model, so a record carrying nothing but a concept (`- concept: Account`)
comes back as the bare `Account`, which says the same thing. Everything after
that first pass is byte-for-byte stable.

`affects` stores only what the author wrote, which is why it survives a partial
pull intact. Whether a `concept` is an entity or an edge is not recorded, so
nothing about it has to be re-resolved, and nothing can go stale.

**Constraints** publish the same way: each becomes a `semantic-constraint` entry
under the model entry, with the `judgment` rule and any `instructions` in a
`semantic-constraint` aspect and the `description` as the entry's own summary.
Name, description, `on_violation`, `severity`, instructions, and `judgment`
round-trip losslessly through `pull`. A constraint that declares no `severity`
comes back without one rather than with a default filled in. An entry in the
catalog that holds an old `expression` body or no `judgment` is skipped with a
warning rather than pulled into a model that would fail push. That entry type
is custom too, and a model that declares no constraint never needs it.

Action and constraint entry IDs keep names that contain only `[A-Za-z0-9_.-]`
verbatim. Any other name is sanitized by replacing other characters with `_`
and appending an 8-character lowercase UTF-8 SHA-256 hex suffix, while keeping
the authored name in `displayName`. Push rejects a model when two actions or
two constraints still map to the same entry ID.

## To BigQuery

Push preserves both the queryable structure and the descriptive metadata attached
to it. The structure becomes the node tables, edge tables, and measures; the
descriptive metadata is written into each element's `OPTIONS(...)` in the graph
(visible with `--print`).

BigQuery's graph `OPTIONS` give an element a `description` string, a `synonyms`
array, and an `extensions` array of `(key, value)` string pairs. `synonyms`
carries across structurally as `synonyms=[...]`. `ai_context.instructions` and
`ai_context.examples` carry across in `extensions=[...]` as
`("instructions", "...")` and `("examples", "[...]")`, with `examples`
serialized as a JSON array string. Custom `ai_context` members stay out of the
DDL. A field's `label` carries across in `extensions=[...]` as
`("label", "...")`. A field that is a time dimension gets `("is_time", "true")`.
`OPTIONS(description)` holds only the element's own `description`.

The model's own statement-level metadata has nowhere to go: BigQuery silently
drops graph-statement `OPTIONS`, so the model's `description` and `ai_context`
are not in the graph. The `description` and `ai_context.instructions` are
carried into Knowledge Catalog instead. Of an entity's keys only its primary key
is emitted as `KEY(...)`; `unique_keys` are dropped. Neither `display_name` nor
`extended_metadata` is emitted. The imported vendor SQL and portable `sql` are
never emitted directly. `kcmd import --transpile` adds a `BIGQUERY` entry under
`nonportable_dialects` in a model file (and in each BigQuery/BigLake profile)
for a top-level `sql`, vendor-only, or double-quoted `ANSI_SQL` expression when
it can translate the text.
The graph builds each field and metric from its `BIGQUERY` entry, else its
`ANSI_SQL` one. Push rejects a field or unexcluded metric with neither on any
BigQuery deployment (on undeployed bindings, push warns instead). Printing DDL
directly outside `kcmd push` leaves out such a field or metric, or a metric
that aggregates such a field, with a warning.

### What import translates to BigQuery

`kcmd import --transpile` sees only the SQL text. So it translates only common
SQL that gives the same value in BigQuery for ordinary data, whatever the
column types are. It translates aggregates, CASE, COALESCE and other NULL
handling, arithmetic beside a number or a SUM, COUNT or AVG, most comparisons,
basic casts, and a few string and date functions. Its warning about any other
text names the first part it does not translate. It names a function and a
date part as the author wrote them, such as `CHAR_LENGTH` or `DATEPART` with
part `w`. A column name that BigQuery cannot read without quotes, such as
`straße` or `extract`, gets backticks. An `OSSIE_SQL_2026` text follows its
own rules, in
[How import translates OSSIE_SQL_2026](#how-import-translates-ossie_sql_2026).

It reads each database's SQL under that database's default settings:
PostgreSQL, MySQL, SQL Server and Databricks in UTC, Snowflake in
America/Los_Angeles with TIMESTAMP read as TIMESTAMP_NTZ, and Spanner in
America/Los_Angeles. A database set up another way can need its `BIGQUERY`
entries edited by hand.

It translates a date or time plus or minus an amount of one unit. The value
can be a column, a cast to DATE, a DATE literal, the current date, the current
timestamp, a cast to a timestamp type where the list below names one, or,
where the list allows, another such sum. MIN or MAX of such a value gets what
the value gets, as does Snowflake's DATE_TRUNC, whose value keeps the type of
its date. Each way a database writes the same sum gets the same BigQuery
value and type: `+` or `-` with an INTERVAL, a function such as DATE_ADD,
ADDDATE, DATEADD or TIMESTAMPADD with any unit name the database documents, or
a whole number of days. The amount is a whole number. In a function and in
MySQL's INTERVAL it can also be an expression, such as a column, which import
writes as it is. BigQuery rejects an amount that is not an INT64, where the
database may round it. In MySQL's INTERVAL, an expression that may not be a
whole number, such as `n * 1.5` or AVG(n), stays untranslated. An amount
that is visibly an INTERVAL, such as `3 * INTERVAL 1 DAY` in Databricks'
date_add, stays untranslated, as the database rejects it. SQL Server's
DATEADD reads a string of a whole number, such as '1', as the number. A column
can be a DATE, a DATETIME or a TIMESTAMP in BigQuery, so import adds to a column
only the units that keep the value and type of each. It also adds months,
quarters and years to a column, which BigQuery rejects for a TIMESTAMP column.
From MySQL, Snowflake, Databricks and SQL Server it adds a week to a column as
7 days, which BigQuery's DATE_ADD also adds to a TIMESTAMP. An amount n of weeks
that is an expression becomes `7 * (n)` days. These are the units it adds, by
database. Milliseconds and microseconds go wherever seconds go in PostgreSQL,
Snowflake and Databricks, which name both, and in MySQL, which names
microseconds.

- MySQL: every unit from seconds to years to a column and to a value it can
  see is a DATE, such as the current date.
  It writes NOW(), CURRENT_TIMESTAMP, LOCALTIMESTAMP and LOCALTIME as
  DATETIME_TRUNC(CURRENT_DATETIME('UTC'), SECOND), a DATETIME in whole seconds
  as in MySQL, and adds every unit from seconds to years to it.
  A date or a time it can see, such as the current date, a date function or
  date arithmetic on any value, stays untranslated where MySQL uses it as a
  number or as text. That is in `+`, `-` or `*`, such as `CURDATE() + 1`,
  negated, or compared with a number or text, also in BETWEEN, IN and CASE,
  such as `CURDATE() = YEAR(d)` or `CURDATE() = '20240105'`. MySQL turns the
  date into its digits beside a number, such as 20240101, and reads text
  beside it as a date by its own rules. With `=`, `<` and the like, and as
  the bounds of a date in BETWEEN, a string of a date that exists, written
  YYYY-MM-DD beside a date, or with HH:MM:SS and up to six digits of a
  fraction beside only DATETIME values, reads as the same value in BigQuery,
  so `CURDATE() >= '2024-01-01'` is translated as written. IN and CASE stay
  untranslated with such a string, since MySQL matches strings with each
  other as text. NULLIF with a date first, a date among number or text
  results of one COALESCE, IFNULL, IF or CASE, and a string beside an
  INTERVAL, such as `'2024-01-31' + INTERVAL 1 DAY`, stay untranslated too,
  since MySQL gives text there. So does NULLIF with a date second, since the
  first value may be a date, a number or text. A value whose type import
  cannot see, such as a column or `d + 1`, does not count, so `IF(flag,
  CURDATE(), d + 1)` is translated as written.
  A sum that names its INTERVAL first adds it to all that follows, as MySQL
  does, so `INTERVAL 1 MONTH + CURDATE() - INTERVAL 1 DAY` subtracts the day
  first. A compound unit, such as HOUR_MINUTE in `INTERVAL '1:30'
  HOUR_MINUTE`, becomes one INTERVAL per part, read from a number or a string
  by MySQL's rules: fewer numbers fill the smallest parts, and the digits of
  microseconds are a fraction of a second. The parts are then added as a sum
  of INTERVALs is, below.
- PostgreSQL: every unit to a column, to a DATE and to a DATE plus an
  INTERVAL, and to the current timestamp, which stays a TIMESTAMP. A cast to
  timestamp gets what a DATE plus an INTERVAL gets, and a cast to timestamptz
  what the current timestamp gets. A DATE plus an INTERVAL gives a DATETIME,
  as it gives a timestamp in PostgreSQL. Months
  and years go to the current timestamp as a DATETIME in UTC, which BigQuery
  reads back as a TIMESTAMP: `NOW() + INTERVAL '1 month'` becomes
  `TIMESTAMP(DATETIME(CURRENT_TIMESTAMP(), 'UTC') + INTERVAL 1 MONTH, 'UTC')`.
  An INTERVAL string can name several units, such as '1 day 2 hours', and
  decades, centuries and millennia, which count as 10, 100 and 1000 years. A
  cast to INTERVAL with fields, such as `'90 minutes'::interval hour`, and
  `INTERVAL '90 minutes' HOUR` become the INTERVAL PostgreSQL computes, here
  `INTERVAL 1 HOUR`.
- Snowflake: every unit from seconds to years to a column and to a DATE. It
  writes CURRENT_TIMESTAMP as CURRENT_DATETIME('America/Los_Angeles') and adds
  days, weeks, months, quarters and years to it. An INTERVAL string
  names at most days, and DATEADD names any unit. A cast to TIMESTAMP or
  TIMESTAMP_NTZ, and a value plus hours, minutes or seconds, is a
  TIMESTAMP_NTZ, a DATETIME in BigQuery, and gets every unit.
  TRY_CAST to TIMESTAMP or TIMESTAMP_NTZ stays untranslated. Snowflake's
  TRY_CAST reads date and time formats that BigQuery's SAFE_CAST does not,
  such as '05-Mar-2016', '03/05/2016 10:00:00' or a number of seconds since
  1970, so BigQuery would give NULL where Snowflake gives a value.
- Databricks: days, weeks, months and years to a column and to a DATE.
  date_add, date_sub and two-argument dateadd give a DATE, as in Databricks.
  timestampadd, and three-argument dateadd and date_add, such as
  `dateadd(HOUR, 3, d)`, add every unit to a DATE or the current timestamp,
  which they read as a TIMESTAMP, and nothing to a column, which can keep its
  TIMESTAMP_NTZ type. timestampdiff, and three-argument datediff and
  date_diff, count days and smaller units, and weeks of 7 days, as BigQuery's
  TIMESTAMP_DIFF does between TIMESTAMP(x) values. They count months, quarters
  and years by the calendar as Databricks does: whole months to the end's day
  of the month, where the end counts a day nearer the start when its time of
  day has not reached the start's. Two-argument datediff and date_diff count
  the days from their second value to their first, as `DATE_DIFF(end, start,
  DAY)` does. A DATE stays as it is. A column, the current timestamp or a
  string of a date, with or without a time of day, is read as its date with
  `CAST(CAST(x AS DATETIME) AS DATE)`, as date_add reads it. BigQuery rejects
  a string that Databricks reads in another form, such as '2024-02'.
  Seconds, minutes and hours go to TIMESTAMP(x) of a DATE, its midnight in
  UTC, which gives a TIMESTAMP as in Databricks. It adds seconds, minutes,
  hours, days and weeks to the current timestamp, a TIMESTAMP, and months and
  years to it as a DATETIME in UTC, as from PostgreSQL.
  Databricks reads the amount of its date functions, and a whole number added
  to a DATE, as an INT. It wraps a larger amount, such as 4294967301 as 5, or
  rejects it, where BigQuery adds the whole amount. So a number outside the
  INT range stays untranslated. An amount of microseconds, milliseconds,
  seconds or minutes that is not a number stays untranslated too, since 2^31
  minutes, about 4083 years, can still move a date to one in the years 1 to
  9999. 2^31 hours cannot, and BigQuery rejects such an amount of hours or
  longer units.
- SQL Server: days, weeks, months, quarters and years to a column and to a
  date, such as a cast to date or CURRENT_DATE, and minutes and hours to a
  column, which BigQuery rejects for a DATE column, as SQL Server rejects them
  for a date. Seconds stay untranslated on a column, since SQL Server ignores
  -30 to 29 seconds added to a smalldatetime. It writes GETDATE() and
  CURRENT_TIMESTAMP as CURRENT_DATETIME('UTC'), a DATETIME as in SQL Server,
  and adds every unit from seconds to years to it. A number added to it counts
  days, as in SQL Server. Its fraction becomes the hours, minutes, seconds or
  milliseconds it holds, so `GETDATE() + 1.25` adds 30 hours. A fraction that
  is not whole hundredths of a second stays untranslated, since SQL Server
  rounds it to 1/300 of a second. DATEADD of milliseconds or smaller units
  stays untranslated, since a datetime rounds them to 1/300 of a second.

From PostgreSQL, Snowflake and Databricks, a whole number added to a DATE
counts as days. Added to a DATE that COALESCE, IF or CASE gives, such as
`COALESCE(d, CURRENT_DATE) + 1`, it stays as written. A column plus a whole
number, such as `(d + 1) + INTERVAL '1 day'`, gets an INTERVAL as a DATE does.
None of the three adds an INTERVAL to a number or a whole number to a
timestamp, and BigQuery does neither. Import translates no date arithmetic
from ANSI_SQL, since the databases an ANSI_SQL
text runs on add a unit as different types. It also leaves NULLIF of a date
or a time in an ANSI_SQL text untranslated, since MySQL gives it as text. From
a SPANNER text it keeps DATE_ADD, DATE_SUB, TIMESTAMP_ADD and TIMESTAMP_SUB,
and weeks, days, hours and
minutes added with `+` or `-`, which BigQuery adds as Spanner does. A week is
7 days in both. The amount is a whole number or an expression, such as
`INTERVAL (1+1) DAY`. EXTRACT takes an INTERVAL of any unit, or a sum,
difference or negation of them, since Spanner and BigQuery give its parts the
same way. So do a comparison, BETWEEN, IN and a
CASE with a value, since both compare a month as 30 days and a day as 24
hours. Months, quarters and years added with `+` or `-` stay untranslated,
since Spanner adds them to no TIMESTAMP and adds no INTERVAL to a DATE. From
the other databases, import leaves any other date arithmetic untranslated,
such as an INTERVAL of a fraction.
PostgreSQL's DATE_TRUNC of a column plus an INTERVAL stays untranslated, since
DATE_TRUNC gives a timestamptz for a date column and a timestamp for a
timestamp column. COALESCE, IF or CASE of a column and a DATE plus an INTERVAL
stays untranslated, since the column can give it another type. A Databricks
TIMESTAMP_NTZ column, for one, keeps its type where a DATE plus hours becomes
a TIMESTAMP.

From PostgreSQL and Databricks, import also translates a sum or difference of
INTERVALs, such as `INTERVAL '1 day' + INTERVAL '2 hours'`, and an INTERVAL
times an amount. Alone, it becomes BigQuery's INTERVAL sum as written. Added
to a value, it gets the form and type that its smallest unit gets in the list
above. Where that form is `+`, import keeps the sum as written, and each of
its units must be one the list adds to the result. A sum with months or years
on the current timestamp goes to its DATETIME in UTC as a whole. BigQuery then
adds months first, then days, then time, as PostgreSQL and Databricks do.
Where that form is DATE_ADD, the INTERVALs must add up to one amount of their
smallest unit, so they must all be months and years, or all be weeks and
smaller units. An INTERVAL times a whole number adds the product. Times
another amount n, the sum is an expression of n, such as `(-36 + (n))` months,
which BigQuery rejects unless n is an INT64. An amount that may not be a
whole number, such as 1.5, '2', NULL, AVG(n) or n / 2, stays untranslated,
since BigQuery multiplies an INTERVAL only by an INT64. Databricks multiplies
weeks and smaller units into seconds, so `current_date() + 3 * INTERVAL 1 DAY`
gives a TIMESTAMP and becomes `TIMESTAMP(CURRENT_DATE) + 3 * INTERVAL 1 DAY`.
Databricks' `CURRENT_DATE + (INTERVAL 1 MONTH + INTERVAL 1 YEAR)` becomes
`DATE_ADD(CURRENT_DATE, INTERVAL 13 MONTH)`. A Databricks sum joins months and
years, or weeks and smaller units, as Databricks does. A single INTERVAL,
alone or compared, becomes BigQuery's INTERVAL. BigQuery compares a month as
30 days and a day as 24 hours, as PostgreSQL does. Databricks compares no
INTERVAL of months or years with one of smaller units, so that comparison
stays untranslated. So does AVG of an INTERVAL and an INTERVAL divided
by a number, since BigQuery rounds them down to whole microseconds. PostgreSQL
and Databricks round to the nearest microsecond, and Databricks gives a
year-month INTERVAL in whole months. BigQuery's NULLIF takes no INTERVAL when
the query runs, though a dry run accepts it, so NULLIF with an INTERVAL
becomes `IF(a = b, NULL, a)`, also from Spanner.

From PostgreSQL and Databricks, a DATE or a DATETIME that import can see
beside a TIMESTAMP, compared with it or as a result of one COALESCE, IF or
CASE, gets TIMESTAMP(x), its midnight or wall-clock time in UTC, as those
databases read it: `CURRENT_DATE - 7 < NOW()` becomes
`TIMESTAMP(DATE_SUB(CURRENT_DATE, INTERVAL 7 DAY)) < CURRENT_TIMESTAMP()`.

From PostgreSQL and Databricks, a difference of two dates or times that import
can see, one of them a timestamp or a timestamptz, is an INTERVAL of days and a
time of day with one sign, such as `1 day 23:00:00`. BigQuery gives the
difference of two TIMESTAMPs in hours, here `47:00:00`, so import writes
`JUSTIFY_HOURS(TIMESTAMP(a) - TIMESTAMP(b))`, which moves each whole 24 hours
into days as those databases do. `CURRENT_DATE - NOW()` becomes
`JUSTIFY_HOURS(TIMESTAMP(CURRENT_DATE) - TIMESTAMP(CURRENT_TIMESTAMP()))`. A
difference with a column stays untranslated, since the column's type is not
visible: a PostgreSQL date column minus a date is a number of days.
Arithmetic on such a difference stays untranslated too.

PostgreSQL's EXTRACT of an INTERVAL that import can see, such as
`INTERVAL '25 hours'` or such a difference, gives each part as a numeric, and
its DATE_PART gives a double. BigQuery's EXTRACT gives the same parts, since
both keep the months, days and time of an INTERVAL apart: the hours of
`INTERVAL '25 hours'` are 25 in both. Import casts the part to NUMERIC, or to
FLOAT64 for DATE_PART. It writes seconds, milliseconds and microseconds from
BigQuery's whole seconds and their microseconds, and a quarter, decade, century
or millennium from the months or years. It writes the epoch with a year of
365.25 days and a month of 30 days, as PostgreSQL counts it. Databricks'
EXTRACT of an INTERVAL stays untranslated, since Databricks keeps a day and
time INTERVAL as one count of microseconds: the hours of `INTERVAL 25 HOURS`
are 1 there and 25 in BigQuery.

BigQuery rejects IN and a CASE with a value over an INTERVAL when the query
runs, though a dry run accepts them. From PostgreSQL, Databricks and Spanner,
IN, NOT IN and a CASE with a value over an INTERVAL become the equalities they
compare by, where each value is an INTERVAL literal, a sum, difference or
negation of them, a column or NULL: `x IN (a, b)` becomes `(x = a OR x = b)`,
and `CASE x WHEN a` becomes `CASE WHEN x = a`. They give the same truth values,
also for NULL. With any
other value, such as `INTERVAL '1 day' * 2` or a difference of dates, they stay
untranslated. An equality with a NULL is NULL whatever the other value is, and
BigQuery's `=` takes no literal NULL, so it becomes a NULL of type BOOL, such
as `CAST(NULL AS BOOLEAN)`.

BigQuery rejects a translated field when a column's BigQuery type is not the
one the expression needs, such as a DATETIME column compared with PostgreSQL's
NOW(), a TIMESTAMP column compared with MySQL's NOW(), or a TIMESTAMP column
plus a month. Then edit that field's `BIGQUERY` entry.

The BigQuery value can differ from the source's value in these cases:

- A decimal, boolean or timestamp column joined into text takes BigQuery's
  text format, such as '12.5' for 12.50.
- A MySQL date column plus a number gives a date in BigQuery where MySQL gives
  a number.
- A DATE literal or a cast of a date string to DATE, compared with a column,
  becomes the plain string. Snowflake, Databricks and SQL Server compare a
  text column with a date as a date, so a text column holding
  '2024-01-01 10:00:00' matches the date 2024-01-01 there and not in BigQuery.
  A Databricks CAST to DATE stays SAFE_CAST instead, which BigQuery refuses
  beside a text or TIMESTAMP column.
- A Snowflake TIMESTAMP_LTZ or TIMESTAMP_TZ column plus or minus days or weeks
  can be an hour off across a daylight saving change. Snowflake adds a day in
  its default time zone, America/Los_Angeles, where BigQuery adds 24 hours.
- A MySQL TIMESTAMP column plus or minus a unit of a week or less gives a
  DATETIME in MySQL and a TIMESTAMP in BigQuery, with the same value in UTC.
- SQL Server's GETDATE() counts 1/300 of a second, where CURRENT_DATETIME
  counts microseconds. A comparison with a time less than 1/300 of a second away
  can then give the other result.
- MySQL, SQL Server and PostgreSQL compare text by a collation. Text that
  differs only in letter case, accents or trailing spaces can give another
  value. PostgreSQL also ignores spaces and punctuation when it sorts text.
- A Snowflake or Databricks division or average can differ after the sixth
  decimal place.
- On a Snowflake FLOAT or PostgreSQL double precision column, an average or a
  Snowflake division can differ slightly from the source's. FLOOR or CEIL of it
  can then differ by one at a whole number, and a comparison of it can give the
  other result.

Spanner's default time zone, America/Los_Angeles, is written into the date and
time functions of a `SPANNER` text. A Spanner database created with another
`default_time_zone` reads those functions in its own time zone, so the
translated text can give other dates and hours than the database does. For such
a database, edit by hand the translated `BIGQUERY` entries of the fields and
metrics that read it, so that they name its time zone.
Snowflake's default time zone is written into the current date and time
functions of a `SNOWFLAKE` text, and UTC into the current timestamp of a
`MYSQL` or `SQLSERVER` text.

### How import translates OSSIE_SQL_2026

`kcmd import --transpile` reads a top-level `sql` (`OSSIE_SQL_2026`) expression
with kcmd's parser of Apache Ossie's expression grammar. In a model file, it
adds both `BIGQUERY` and `SPANNER` entries (`BIGQUERY` first) under
`nonportable_dialects` for every field and metric with top-level `sql`, skipping
any node that already has that target dialect or an unquoted `ANSI_SQL` entry.
When a node with top-level `sql` already has a `BIGQUERY` or `SPANNER` entry
that differs from what `sql` translates to, import keeps the existing entry and
prints a warning showing the translated SQL. When no unquoted `ANSI_SQL` entry
is present, delete the existing entry and re-run with `--transpile` to update
it; when an unquoted `ANSI_SQL` entry is also present, update or delete the
existing entry if stale, or keep it if the difference is intentional.
In a sibling profile file or vanilla `GOOGLE` block profile, it adds `BIGQUERY`
when all bound tables are in BigQuery or BigLake, and `SPANNER` when all bound
tables are in Spanner GoogleSQL. On entity-scoped metrics, `source.<column>`
resolves to the backing-table column unless the entity declares or inherits a
field named `source` or a field with the same name as `<column>` (ignoring case)
that is unbound, excluded, or bound to a different column or expression (in the
model when it binds that target or has no active profile for that target that
keeps the metric, or in an active BigQuery or Spanner profile whose
`entities_exclude` and `metrics_exclude` keep the metric), in which case
`--transpile` leaves the metric untranslated with a warning; a same-named field
bound directly to that same column still translates. `kcmd import --input
first-party` currently rejects any named profile with non-empty
`entities_exclude` and writes no files. On model-level metrics,
`AGG(entity.metric)` expands to the entity-scoped metric's translated `sql` for
the active target (failing with a warning when the referenced metric is missing,
lacks top-level `sql`, references no field of its entity, or has untranslatable
`sql`). A text that holds a construct with no direct form stays untranslated,
and the warning names the construct. On Spanner GoogleSQL, import uses explicit
UTC semantics for date and timestamp constructs, casts string arguments in date
functions, rewrites `LEFT` and `RIGHT` to `SUBSTRING` forms, propagates `DATE`,
`TIMESTAMP`, and `STRING` types across `DATE_TRUNC`, `DATEADD`, `||`, string
functions, `CASE`, `MIN`, `MAX`, and conditional functions, and refuses
constructs Spanner GoogleSQL lacks (including `TIME`, `TIMESTAMP_NTZ`,
`CURRENT_TIME`, parameterized `DECIMAL` and `NUMERIC` casts, window functions,
percentiles, `STDDEV_POP`, and `VAR_POP`).

These are the places where the translated SQL can differ from the source. On
both BigQuery and Spanner (naming BigQuery or `BIGQUERY`, and Spanner or
`SPANNER` for the target), import's report adds a reminder line for:

- `SPLIT_PART` and `REGEXP_LIKE`.
- `REGEXP_EXTRACT` when the pattern is a string literal holding a capturing
  group, or any expression other than a string literal or `NULL`.
- `CAST` or `TRY_CAST` to `VARCHAR(n)` or `STRING(n)`.
- `CAST` or `TRY_CAST` to a number type when the operand is visibly a string or
  an unseen non-literal value.
- `CAST` or `TRY_CAST` to `VARCHAR` or `STRING` of an unseen non-literal value
  adds two reminders: a lowercase `BOOLEAN` reminder advising wrapping the inner
  `CAST` or `SAFE_CAST` in `UPPER(...)` while keeping any surrounding
  `SUBSTRING(..., 1, n)`, and a dropped trailing-zeros reminder. A visibly
  `NUMERIC` or `BIGNUMERIC` operand adds only the trailing-zeros reminder.
- `EXTRACT(SECOND)` or `DATE_PART('second')`.
- `NULLIF` with temporal arguments when the first argument is not literal
  `NULL`. On both targets, this applies when the second argument is visibly
  `TIMESTAMP` beside a non-`TIMESTAMP` first argument. On BigQuery, it also
  applies when a visible `DATE` meets a visible `DATETIME` or an unseen
  non-literal value, or when an unseen non-literal value meets a visible
  `DATETIME`.
- `TIMESTAMP` literals, `CURRENT_TIMESTAMP`, `CAST` or `TRY_CAST` to
  `TIMESTAMP`, and `TO_TIMESTAMP`. On BigQuery, this reminder notes that
  translated literals and typed conversions use the session time zone (UTC by
  default). On Spanner, it notes that translated literals and visibly typed
  conversions pass `'UTC'`, whereas casts of unseen columns use the database's
  default time zone.
- `%` and `MOD` when either operand is visibly `FLOAT64` or an unseen
  non-literal value.
- Date parts shorter than `DAY` (`HOUR`, `MINUTE`, `SECOND`, `MILLISECOND`) with
  an unseen non-literal operand. On BigQuery `DATEDIFF`, this applies when every
  operand has an unseen type. On Spanner `DATEDIFF`, it applies whenever either
  operand is unseen. On other calls, it applies when the operand is an unseen
  non-literal value.

On BigQuery, import also adds a reminder line for `MEDIAN`, `PERCENTILE_CONT`,
and `PERCENTILE_DISC` without `OVER` (Spanner refuses percentiles). For unseen
non-literal values, BigQuery also reminds on `DATEDIFF` when either date operand
is unseen, and on `DATEADD` by `WEEK` or longer on an unseen value. It also
reminds on comparisons of a visible `DATE` or `DATETIME` beside an unseen
non-literal value when no visible `TIMESTAMP` is present (including `DATEDIFF`
for `DAY` and shorter), where non-`DATETIME` operands are cast to `DATETIME`.

On Spanner, import also adds a reminder line when translating a non-literal
value whose column type is not visible in the SQL text:

- `DATE_TRUNC` by `DAY` or longer (`YEAR`, `QUARTER`, `MONTH`, `WEEK`, `DAY`):
  Spanner's `DATE_TRUNC` accepts only `DATE`, so the `SPANNER` entry assumes
  `DATE`. If the column is a `TIMESTAMP`, the reminder advises writing
  `TIMESTAMP_TRUNC(value, part, 'UTC')` in the `SPANNER` entry instead.
- `DATEADD` by `DAY` or `WEEK`: Spanner's `DATE_ADD` accepts only `DATE`, so the
  `SPANNER` entry assumes `DATE`. If the column is a `TIMESTAMP`, the reminder
  advises writing `TIMESTAMP_ADD(value, INTERVAL n DAY)` in the `SPANNER` entry
  instead, with a week as 7 days.
- `DATEADD` by `MONTH`, `QUARTER`, or `YEAR`: Spanner's `DATE_ADD` accepts only
  `DATE`, and Spanner's `TIMESTAMP_ADD` accepts no part longer than `DAY`. If
  the column is a `TIMESTAMP`, the reminder advises writing the `SPANNER` entry
  by hand, for example `DATE_ADD(DATE(value, 'UTC'), INTERVAL n MONTH)` where a
  date is enough.
- `EXTRACT`, `DATE_PART`, or standalone `YEAR`, `QUARTER`, `MONTH`, `DAY`, or
  `DAYOFYEAR` for `DAY` or longer (`YEAR`, `QUARTER`, `MONTH`, `WEEK`, `DAY`,
  `DAYOFWEEK`, `DAYOFYEAR`): the `SPANNER` entry reads the value as a `DATE`.
  If the column is a `TIMESTAMP`, Spanner reads it in the database's default
  time zone unless `'UTC'` is passed, so the reminder advises writing
  `EXTRACT(part FROM value AT TIME ZONE 'UTC')` in the `SPANNER` entry instead.
- `CAST` or `TRY_CAST` to `DATE`, one-argument `TO_DATE`, and calendar-part
  `DATEDIFF` (`YEAR`, `QUARTER`, `MONTH`, `WEEK`, `DAY`): if the column is a
  `TIMESTAMP`, Spanner's `CAST` (or `SAFE_CAST`) reads it in the database's
  default time zone. The reminder advises writing `DATE(value, 'UTC')` in the
  `SPANNER` entry instead.
- `CAST` or `TRY_CAST` to `TIMESTAMP`, and comparing or combining an unseen
  value with a visible `TIMESTAMP` (in comparisons, `BETWEEN`, `IN`,
  `IS [NOT] DISTINCT FROM`, `CASE`, `COALESCE`, `IFNULL`, `NVL`, `GREATEST`,
  `LEAST`, `IF`, `IFF`, `NVL2`, or `NULLIF`): if the column is a `DATE` or text
  without a time zone, Spanner's `CAST` (or `SAFE_CAST`) reads it in the
  database's default time zone. The reminder advises writing
  `TIMESTAMP(value, 'UTC')` in the `SPANNER` entry instead.
- `CAST` or `TRY_CAST` to `VARCHAR` or `STRING`: if the column is a `TIMESTAMP`,
  Spanner's `CAST` formats it in the database's default time zone. The reminder
  advises replacing the inner `CAST` with `STRING(value, 'UTC')`, or `SAFE_CAST`
  with `SAFE.STRING(value, 'UTC')`, in the `SPANNER` entry while keeping any
  surrounding `SUBSTRING(..., 1, n)`.
- `TO_CHAR`: the `SPANNER` entry casts the value to `TIMESTAMP` and formats it
  in the database's default time zone. The reminder advises writing
  `FORMAT_DATE(format, value)` if the column is a `DATE`, or
  `FORMAT_TIMESTAMP(format, value, 'UTC')` if it is a `TIMESTAMP`.
- Comparing an unseen value with a visible `DATE` when no visible `TIMESTAMP` is
  present (in comparisons, `BETWEEN`, `IN`, `IS [NOT] DISTINCT FROM`, or simple
  `CASE`): the `SPANNER` entry reads the value as a `DATE` via
  `TIMESTAMP(value, 'UTC')`. If the column is a `TIMESTAMP` or text that names
  its time zone, the reminder advises writing `CAST(value AS TIMESTAMP)` in the
  `SPANNER` entry instead.

Behavior differences between `OSSIE_SQL_2026` and translated GoogleSQL:

- `SPLIT_PART(s, d, n)` becomes `SPLIT(s, d)[SAFE_ORDINAL(n)]`, which gives
  NULL past the last part and for a negative part, where Snowflake, Databricks
  and PostgreSQL give `''` past the last part and count a negative part from
  the end.
- `SPLIT_PART` with an empty delimiter splits the text into single
  characters, while Snowflake and PostgreSQL give the whole text.
- `SUBSTRING(str, start[, length])` clamps starts below 1 to 1 and shortens
  `length` by `1 - start` down to 0 while keeping negative lengths to preserve
  the runtime error, matching ANSI SQL:2003 with no reminder. Top-level `sql`
  requires all three arguments (`SUBSTRING(str, start, length)`). Only plain
  signed `INT64` integer literals are folded. Calls that rewrite `start` or
  `length` are refused when an expanded `start` or `length` exceeds 4096 UTF-16
  code units. Calls bypass that cap when `start` is a plain signed `INT64`
  literal of 1 or more, or when `start` or `length` is literal `NULL`. Folded
  `start` literals below 1 with `1 - start <= INT64_MAX` also emit at most once
  and bypass the cap on `start` (non-literal `length` is still checked). When a
  folded `start` below 1 is paired with a plain signed `INT64` `length`,
  including a constant negative `INT64` `length`, both operands emit at most
  once and bypass the cap.
- `CAST` or `TRY_CAST` to `VARCHAR(n)` or `STRING(n)` becomes
  `SUBSTRING(CAST(x AS STRING), 1, n)` or `SUBSTRING(SAFE_CAST(x AS STRING), 1, n)`.
  A visibly `BOOLEAN` operand wraps the inner cast in `UPPER(...)`
  (`UPPER(CAST(x AS STRING))` or `UPPER(SAFE_CAST(x AS STRING))`), and on
  Spanner a visible `TIMESTAMP` uses `STRING(x, 'UTC')` or
  `SAFE.STRING(x, 'UTC')`. This cuts the text of any value to `n` characters,
  whereas ANSI SQL:2003 raises an error (or `TRY_CAST` gives `NULL`) for a
  longer value that is not a string.
- `EXTRACT(SECOND FROM x)` and `DATE_PART('second', x)` give whole seconds,
  whereas ANSI SQL:2003 keeps the fraction.
- `EXTRACT(WEEK FROM x)` and `DATE_PART('week', x)` give the ISO 8601 week,
  GoogleSQL's `ISOWEEK`, so 2021-01-01 is in week 53, and a week starts on
  Monday in `DATE_TRUNC` and `DATEDIFF` too.
- `EXTRACT(DAYOFWEEK FROM x)` and `DATE_PART('dayofweek', x)` translate to
  `MOD(EXTRACT(DAYOFWEEK FROM x) + 5, 7) + 1` (with `AT TIME ZONE 'UTC'` on
  Spanner timestamps), matching Ossie's ISO 8601 numbering (Monday as 1 to
  Sunday as 7) with no day-numbering reminder line (on Spanner, a column whose
  type is not visible in the SQL text still gets the `EXTRACT` time-zone
  reminder above).
- On BigQuery, `MEDIAN`, `PERCENTILE_CONT`, and `PERCENTILE_DISC` without `OVER`
  become `APPROX_QUANTILES`, an approximate value of the exact percentile the
  source gives (Spanner GoogleSQL refuses percentile functions).
- On BigQuery, `APPROX_QUANTILES` gives one of the values without interpolating,
  so the median of 1, 2, 3, and 4 is 2, whereas the source gives 2.5.
- `REGEXP_EXTRACT(s, p)` gives the match of the capturing group when `p` has
  one, where Ossie gives the whole first match, and BigQuery and Spanner refuse
  a pattern with two or more groups in `REGEXP_EXTRACT` and `REGEXP_COUNT`.
- `REGEXP_LIKE(s, p)` becomes `REGEXP_CONTAINS(s, p)`, which is true when `p`
  matches any part of `s`, as in Databricks and PostgreSQL, while Snowflake
  matches `p` only against the whole of `s`.
- `CAST` to `DECIMAL` or `NUMERIC` without a precision or scale emits
  `ROUND(CAST(x AS NUMERIC))`, and `TRY_CAST` emits
  `SAFE.ROUND(SAFE_CAST(x AS NUMERIC))`, giving scale 0 per ANSI SQL:2003. ANSI
  SQL:2003 leaves rounding versus truncation implementation-defined, so kcmd
  rounds ties half away from zero in both emitted SQL and folded constants. In
  emitted SQL, values with more than 9 fractional digits (for example
  `0.4999999995`) round first to `NUMERIC` scale 9 and then to scale 0 (giving
  `1`), whereas folded constant casts round once (giving `0`).
- A cast reads a string by GoogleSQL's rules, so `CAST('12.5' AS INTEGER)`
  raises an error, while ANSI SQL:2003 reads the number the string holds.
- `CAST` or `TRY_CAST` of a visibly `BOOLEAN` expression to `VARCHAR` or
  `STRING` emits `UPPER(...)` for `'TRUE'` or `'FALSE'`. Unseen `BOOLEAN`
  columns format as lowercase `'true'` or `'false'`, so import emits a reminder
  advising wrapping the inner `CAST` or `SAFE_CAST` in `UPPER(...)` while
  keeping any surrounding `SUBSTRING(..., 1, n)`.
- A cast of an exact number to `VARCHAR` writes no trailing zeros after the
  decimal point. On BigQuery, `CAST(CAST(12.5 AS DECIMAL(5, 2)) AS VARCHAR)`
  gives `'12.5'`, whereas ANSI SQL:2003 gives `'12.50'`. Spanner GoogleSQL
  refuses parameterized `DECIMAL` and `NUMERIC` casts, and BigQuery refuses
  `TRY_CAST` to parameterized `DECIMAL` and `NUMERIC`.
- Exact decimal literals in value expressions (with `.` and no exponent) and
  integer literals above `INT64_MAX` (`9223372036854775807`) become
  `NUMERIC '<text>'` up to 29 integer digits (excluding leading zeros) and 9
  fractional digits, and `BIGNUMERIC '<text>'` up to 38 integer and 38
  fractional digits on BigQuery. Unparenthesized `-9223372036854775808` stays
  `INT64`. BigQuery accepts a partial 39th integer digit in `BIGNUMERIC`, while
  kcmd keeps a 38-digit cap matching `DECIMAL(p, s)` casts. Trailing fractional
  zeros count toward the 9- or 38-digit scale limit. Literals past those range
  or scale limits (including those past `NUMERIC` range or scale on Spanner) are
  refused. Approximate numeric literals (with `e` or `E`) become
  `CAST(<text> AS FLOAT64)` so GoogleSQL keeps them floating-point beside
  `NUMERIC` values. Literal-only positions (`LAG`, `LEAD`, `NTILE`, `NTH_VALUE`,
  percentile fractions, and window frame offsets) stay plain literals. Integer
  literals above `INT64_MAX` and other visibly non-`INT64` expressions are
  refused in `INT64`-only function arguments (`SUBSTRING`, `LEFT`, `RIGHT`,
  `SPLIT_PART`, `DATEADD`, `ROUND`, `TRUNC`, and `TRUNCATE`).
- `NULLIF` of a `DATE` and a `TIMESTAMP` gives a `TIMESTAMP` on both BigQuery
  and Spanner, and on BigQuery `NULLIF` of a `DATE` and a `DATETIME` gives a
  `DATETIME`. ANSI SQL:2003 keeps the type of the first value. Numeric `NULLIF`
  (for example `NULLIF(1, 1.5)`) also returns the wider numeric supertype
  without a reminder.
- `LIKE` and `ILIKE` double backslashes in string literal patterns and wrap
  patterns other than a string literal or `NULL` in
  `REPLACE(pattern, '\\', '\\\\')`, matching Ossie's rule that backslash is an
  ordinary character.
- A `TIMESTAMP` is a GoogleSQL point in time (read in the session time zone,
  UTC by default, on BigQuery; on Spanner, kcmd passes `'UTC'` explicitly on
  date and timestamp constructs), whereas ANSI SQL:2003's `TIMESTAMP` has no
  time zone.
- On BigQuery, kcmd casts a `DATE` or `DATETIME` beside a visible `TIMESTAMP` to
  `TIMESTAMP`, and compares a visible `DATE` or `DATETIME` with an unseen column
  as `DATETIME`. `created_at >= DATE '2024-01-01'` runs on a `DATE`,
  `DATETIME`, or `TIMESTAMP` column and reads a `TIMESTAMP` at its wall-clock
  time in the session time zone (UTC by default).
- Spanner GoogleSQL has no `DATETIME` type. Beside a visible `TIMESTAMP`, kcmd
  converts a visible `DATE` with `TIMESTAMP(value, 'UTC')`, converts a visible
  string in UTC when zoneless (using `CAST(value AS TIMESTAMP)` for a zoned
  literal, or `COALESCE(SAFE.TIMESTAMP(value, 'UTC'), CAST(value AS TIMESTAMP))`
  for a non-literal string), and casts an unseen column with
  `CAST(value AS TIMESTAMP)` alongside the `CAST` to `TIMESTAMP` reminder.
  Comparing an unseen column with a visible `DATE` when no visible `TIMESTAMP`
  is present assumes `DATE` and writes
  `TIMESTAMP(created_at, 'UTC') >= TIMESTAMP(DATE '2024-01-01', 'UTC')`,
  emitting the comparison reminder that advises `CAST(value AS TIMESTAMP)` if
  the column holds a `TIMESTAMP` or zoned text.
- `DATEDIFF(part, start, end)` counts unit boundaries crossed for every temporal
  type. On BigQuery, `week` (`ISOWEEK`), `month`, `quarter`, and `year` use
  `DATE_DIFF` over `DATE` values (leaving visible `DATE` operands and bare
  literal `NULL` unwrapped, and casting other operands with
  `CAST(value AS DATE)`). For `day`, `hour`, `minute`, and `second`, BigQuery
  wraps each non-null operand in `DATE_TRUNC`
  (`DATE_DIFF(DATE_TRUNC(end, part), DATE_TRUNC(start, part), part)`), leaving a
  bare literal `NULL` unwrapped and promoting a visible `DATE` paired with a
  visible `DATETIME` to `DATETIME`. On Spanner,
  calendar parts (`year` through `day`) use `DATE_DIFF` (leaving visible `DATE`
  values as written, converting visible `TIMESTAMP` values with
  `DATE(value, 'UTC')`, and casting unseen columns with `CAST(value AS DATE)`
  alongside the `CAST` to `DATE` reminder), and sub-day parts (`hour`, `minute`,
  `second`) use `TIMESTAMP_DIFF` over `TIMESTAMP_TRUNC(..., 'UTC')` values
  (converting visible `DATE` operands with `TIMESTAMP(value, 'UTC')`).
  `millisecond` is outside `OSSIE_SQL_2026`'s eight `DATEDIFF` parts (`year`
  through `second`), so top-level `sql` rejects `DATEDIFF(millisecond, ...)` at
  load time.
- BigQuery and Spanner GoogleSQL refuse some translated forms for certain column
  types, and push or query execution then fails. On BigQuery, examples include a
  `DATE` column beside a `TIMESTAMP` column, a part shorter than a day of a
  `DATE`, a week or longer of a `TIMESTAMP` column in `DATEADD`, a `TIME`
  column in `TO_CHAR`, `DATE_TRUNC`, `DATEADD`, and `DATEDIFF`, `%` and `MOD()`
  of a `FLOAT64`, and
  `PARTITION BY` a `FLOAT64`. On Spanner, examples include `DATE_TRUNC` or
  `DATE_ADD` on an unseen `TIMESTAMP` column, a `DATE` column beside a
  `TIMESTAMP` column, a part shorter than a day of a `DATE` column, and `%` or
  `MOD()` of a `FLOAT64`. Some runtime type errors carry no reminder: two unseen
  columns where one is `DATE` and one is `TIMESTAMP` in comparisons, `BETWEEN`,
  `IN`, `IS DISTINCT FROM`, or simple `CASE`, a `TIME` column in `TO_CHAR`,
  `DATE_TRUNC`, `DATEADD`, or `DATEDIFF` (aside from BigQuery's `DATEDIFF`
  reminder), and
  `PARTITION BY` a `FLOAT64`. The two-or-more-capturing-group error in
  `REGEXP_COUNT` and `REGEXP_EXTRACT` is unreminded as well. `REGEXP_EXTRACT`
  still emits its capturing-group reminder for a pattern with a capturing group
  or a non-literal, non-null pattern.

## To Spanner

A Spanner target keeps the queryable **structure** and drops the descriptive
metadata. The node tables, edge tables, and labels (including the `extends`
hierarchy, with fields flattened down) deploy exactly as they do for BigQuery,
but with bare table and graph names. Three things do not make the trip, all by
design:

- **Metrics.** Spanner has no `MEASURE`, so a Spanner deployment uses a profile
  that excludes every metric, and push rejects one that leaves a metric
  available. The BigQuery-only rule that a metric resolve to one entity does not
  apply. Author your metrics as usual: a BigQuery target still emits them, and
  Knowledge Catalog still records each `semantic-metric` entry; they simply have
  no home in the Spanner graph.
- **`OPTIONS` metadata.** Spanner carries no per-element `OPTIONS`, so
  `description`, `synonyms`, `instructions`, `examples`, a field's `label` and
  time role, `display_name`, and `extended_metadata` are not written into the
  Spanner DDL. `description`, `synonyms`, `instructions`, `examples`, and a
  field's `label` and time role still reach Knowledge Catalog on the same push,
  so the descriptive layer lives in the catalog rather than in the Spanner
  graph. Knowledge Catalog does not store `display_name` or `extended_metadata`
  yet (footnote 16). This mirrors how BigQuery drops its graph-*statement*
  `OPTIONS` while keeping per-element ones.
- **Another engine's SQL.** A field reads its `SPANNER` expression, else its
  `ANSI_SQL` one. Push rejects a field with neither on a Spanner deployment
  (printing DDL directly outside `kcmd push` leaves it out with a warning). Use
  `kcmd import --transpile` to add a `SPANNER` entry under
  `nonportable_dialects` from portable top-level `sql` (`OSSIE_SQL_2026`).

Everything else (keys, relationships, and the label hierarchy) matches the
**BigQuery** column above.

**Actions and constraints** reach neither graph. They are published to
Knowledge Catalog as one `semantic-action` or `semantic-constraint` entry each
and round-trip losslessly through `pull` (see
[To Knowledge Catalog](#to-knowledge-catalog)).

## What pull recovers

`pull` rebuilds the model file from the catalog metadata that the rest of this
section describes. It changes a local model or profile file only where its
content differs from the catalog's: pull compares the file it would write for
the local file with the one it writes for the catalog, so a difference that is
only one of the normal forms below changes nothing. Each value the catalog holds
as the file says keeps its text, comments, key order and formatting, and a file
that holds what the catalog holds stays byte for byte. A changed string keeps
its quoting or block style, and other changed values are written in pull's form.
A changed block scalar keeps the indentation of its lines and its indentation
indicator. A block more than 9 columns deeper than its key that comes to need an
indicator is double-quoted, since the indicator stops at 9. A double-quoted
string whose lines would read back as other text, such as a line of one space,
is written on one line. A string that comes to hold DEL, a C1 control or a line
or paragraph separator is double-quoted, with those characters written as
escapes.
When the catalog reorders a list whose order counts, such as an entity's fields,
an item that moves, or an item it moves past, can be written in pull's form too.
The `data` mapping of an entry in `nonportable_extensions` (such as a vanilla
model's `GOOGLE` block holding `deployments` and `profiles`, or another
vendor's block) is a plain YAML mapping and changes the same way: unchanged
keys keep their formatting and comments, and changed values update in place.
Pull writes a file whole,
with none of its comments, key order or formatting, when there is no local
file, when the local file does not load or is not valid UTF-8, and when
changing only those values would not give what the catalog holds.
[Pull](README.md#pull) says when `pull` refuses the catalog instead.
A file changed locally since the last sync is kept as it is when the catalog's
model did not change, and kept with the catalog's copy saved beside it when both
changed (see [Local edits, catalog changes and
conflicts](README.md#local-edits-catalog-changes-and-conflicts)).

Pull reads the second-generation types. It rebuilds the model file, profile
files and overview sidecars from the metadata. A model file it writes whole
places each entity-scoped metric under its entity's `metrics:` list (with no
`entity:` key) and states each model-level metric's entity as `entity:` (inside
a `GOOGLE` `nonportable_extensions` block under vanilla `0.3.0.dev0`),
declared or derived. It omits `entity:` when a model-level metric has no anchor
and spans multiple entities. See
[Reference](reference.md#the-second-generation-types).
A model an older `kcmd` pushed with the first-generation types is left out with
a warning.

`pull` returns what push wrote: the model and every named profile. Push does
not prune the model to a deployment's profile first.

**Normalized** (the content survives, while the form changes):

- A field or metric typed `Opaque` comes back with no `datatype`, since push
  stores one with no type as `Opaque` too.
- A `datatype` written in another letter case comes back in its canonical
  case, such as `Integer` for `integer`.
- A Google-flavor model that names its entities under `datasets:` comes back
  with `entities:`.
- A description comes back without the spaces and line breaks at its start and
  end, since push stores it trimmed. A `description: |` block of more than one
  line comes back as `|-`, and a one-line block as a plain string. An action
  parameter's own description is stored as written and comes back unchanged.
- An action parameter written in shorthand as `field: <entity>.<field>` comes
  back with separate `concept: <entity>` and `field: <field>` keys.
- `ai_context` comes back in the object form, and its custom members come
  back sorted by name. A number in a custom member comes back in its JSON form,
  since that is how the catalog stores it. `1.0` comes back as `1`, and `2.50`
  as `2.5`. Empty strings in `synonyms` and `examples` are omitted.
- In a vanilla model, the `GOOGLE` blocks on an object come back as one block
  under `nonportable_extensions` with vendor name `GOOGLE` and a plain YAML
  mapping `data`, after other vendors' blocks.
- A profile's `metrics_exclude` comes back as a list in name order (`<metric>`
  and `<entity>.<metric>`). When it excludes every metric, it comes back as
  `"*"`, unless the local file writes that profile's `metrics_exclude` as a
  list. Because `metrics_exclude` is stored on `semantic-metric` entries, a
  push warns when a named profile sets `metrics_exclude: "*"` on a model that
  declares no metrics. A fresh pull omits it until the model declares at least
  one metric. A pull into an existing workspace keeps the local `"*"`.
- Entities, entity-scoped metrics within each entity, relationships,
  model-level metrics, actions, and constraints come back sorted by name. Field
  order within each entity is kept.
- Key and join entries (`primary_key`, `unique_keys`, `from_columns`, and
  `to_columns`) come back as each field's declared name, in the model file and
  in each profile. Push stores the declared name, so alternate letter case and
  double quoting do not survive a push and pull. Pull also returns declared
  names for entries an older `kcmd` stored.

**So a file pull writes whole is not your original file.** Treat a rebuilt
document as a faithful copy of the catalog metadata rather than of the authored
model, and keep the authored document as the source of truth.

(A deployment target in no supported form is **not** a pull gap. Every push
rejects it at the validation gate before anything is written, a catalog-only
push (`--no-deployment`) too; see [Validation](reference.md#validation).)
