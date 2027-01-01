# Reference

Lookup companion to the [deploy guide](README.md): every flag, exactly what push
creates in each destination, the validation checks, and the permissions each leg
needs. For what of your metadata survives a deploy or a pull, see
[What push and pull preserve](fidelity.md).

## CLI flags

### init

```bash
kcmd init --semantic-model <projectId>.<locationId>.<entryGroupId>
kcmd init --context-set <projectId>.<locationId>.<entryGroupId>
```

Provisions the Knowledge Catalog entry group named by the scope (idempotent; an
existing group is fine) and creates its local directory,
`catalog/EntryGroups/<entryGroupId>/`. Author `<model>.yaml` there. With
`--context-set`, `init` creates the entry group as a context set (`type:
context-set`), also creates `bundle/` for OKF concept markdown and
`bundle/_links.yaml`, and lists `dataplex-types.global.overview` under
`snapshot.aspects` in `catalog.yaml`. If an entry group with that ID already
exists without `type: context-set`, `init --context-set` fails and asks you to
choose a new context set ID because an existing entry group's type cannot be
changed.

### push

```bash
kcmd push
```

With no flags, `kcmd push` validates the model and its deployments, publishes
the model and any sibling `<model>.profile.<name>.yaml` files to Knowledge
Catalog, and deploys every entry in the model's `deployments:` list in order.
You do not choose the graph backend on the command line: each deployment entry
deploys to whichever backend its `target` names (BigQuery Graph or Spanner
Graph; an AlloyDB deployment targets an AlloyDB database for actions and deploys
no graph), using the binding profile its `profile` names (or the model file's
inline `default` bindings when `profile` is omitted). Every push publishes to
Knowledge Catalog.

| Flag | Effect |
|------|--------|
| `--deployment <names>` | Deploy only these entries of the model's `deployments:` list, comma-separated or repeated, in the order given. Push still runs the local checks of every deployment. The checks that read a deployment's store run only for these. Push still publishes the model to Knowledge Catalog first. |
| `--no-deployment` | Publish the model to Knowledge Catalog and deploy no graph, after the validation phase below. That phase still runs the local checks of every deployment, and none of the checks that read a deployment's store. Push refuses it with `--deployment`, in either order. |
| `--skip-source-check` | Skip the source check, which looks up the Knowledge Catalog entry of each BigQuery, BigLake, Spanner and AlloyDB table a source names and checks that each profile's BigQuery and BigLake tables share a location. See [Validation](#validation). Push prints a line saying it skips the check. It still reads the dialect of each Cloud SQL, Spanner and third-party table. |
| `--validate-only` | Run every check push runs and report pass/fail, but write nothing. It reads the destination entry group as push does before its first write. With `--print`, its plan lists the model's entries and links, the entries and links push would remove, and the links push would delete and create again. Under `--force-remove`, the plan also lists each other model's entries and links, which push would delete. Without `--print`, it prints one line with how many entries and links push would remove, when there are any. `--dry-run` is the same. |
| `--print` | Print each destination's generated artifact (BigQuery or Spanner Graph SQL DDL, Knowledge Catalog entry plan). Combine with `--validate-only` to preview without deploying. |
| `--force-remove` | Delete models in the entry group that this push no longer includes (see [Updating and removing models](README.md#updating-and-removing-models)). |

Push runs in two phases:
1. **Validation phase:** Writes nothing. It checks every source of every
   profile against Knowledge Catalog, runs the other Knowledge Catalog checks,
   and runs the local checks of every deployment in `deployments:`. The checks
   that read a deployment's store run only for the deployments this push
   deploys: its BigQuery dataset or Spanner database, its BigQuery source
   tables, a dry run of its BigQuery graph DDL, the Spanner graph check, and
   each action statement, which BigQuery dry-runs and Spanner plans. It also
   prints the warnings of each graph this push deploys, such as a metric the
   graph leaves out. When one of these checks fails, push prints those
   warnings, and under `--print` each graph's DDL, before the error. When
   BigQuery rejects a graph's DDL at a line and column, such as `at [9:27]`,
   the error quotes that line of the DDL with a caret under the column.
   Knowledge Catalog receives
   every profile, so this phase prints the load warnings of each profile,
   whether or not a selected deployment applies it, each prefixed with
   `profile '<name>':`. Spanner cannot dry-run a property graph's DDL without
   executing it. The Spanner graph check plans a query of what each node and
   edge table reads and reads the database's schema instead (see
   [Validation](#validation)). A graph whose DDL Spanner still rejects fails in
   the second phase below, after Knowledge Catalog is written.
2. **Publish and deploy phase:** Publishes the model file (as written) and any
   sibling `<model>.profile.<name>.yaml` files to Knowledge Catalog, with key
   and join entries stored as declared field names. Then it deploys each
   selected deployment in order with the profile it names. An
   AlloyDB deployment deploys no graph. When a graph fails to deploy, push
   stops, and its error says that Knowledge Catalog already holds the new
   model. Fixing the cause and pushing again finishes the deploy. Last, when
   `entrygroup.yaml`'s `displayName` or `description` differs from the entry
   group's (`context-set.yaml` in a context-set workspace), it updates the
   entry group (under `--validate-only` it reports the change instead).

When the catalog holds the model with a version this kcmd does not support,
push stops and writes nothing for the model, and a dry run stops the same way.
The validation phase checks that version after it reads the dialects of the
sources and runs the source check. The version check comes before the check
for other models in the entry group, the check of the custom types, the
checks that read a deployment's store, and any DDL under `--print`.
To replace that model, delete its model entry in the Google Cloud console or
with `gcloud dataplex entries delete <model> --entry-group=<entry group>
--location=<location> --project=<project>`, which also deletes the model's
other entries and their links. Then push again. Push also stops when it cannot
read the model entry to check its version.

### pull

```bash
kcmd pull
```

Rebuilds the model file and profile files from the Knowledge Catalog entries.
It changes a local file only where the catalog differs from it, so the rest
keeps its comments, key order and formatting, and writes a file whole when it
cannot. An overview sidecar that push would read into the overview the catalog
holds keeps its bytes, whatever its line endings. When push's checks that call
no service would refuse a file the entry group holds after the pull, pull
warns, names the file push's first error is in, and gives that error. Those
files are the model file, profile files and overview sidecars pull writes, and
the local ones it keeps. When an entry's overview is too large to store, the
warning names its overview sidecar. When another error does not name its file,
the warning names the profile file of the named profile push reports the error
under, such as the profile a deployment uses, or else the model file. Under `--dry-run` the
checks read the text pull would write for each file it writes, find no file it
would delete, and read every other file on disk, so the dry run writes nothing.
When that error suggests `kcmd import --transpile`, pull runs
that import as push does, writing nothing, on the same files. When that import
would stop, the error also names the
first error it would stop on that pull can find without reading a table's SQL
dialect. Pull leaves out push's checks that call a service,
such as those that need a table's SQL dialect, the source check and the Spanner
graph check, so only push reports those. It also leaves out push's checks of
the older `<model>.profiles/` directory and of a profile file with no model file
beside it. Pull also sets `displayName` and `description` in `entrygroup.yaml`
(`context-set.yaml` in a context-set workspace) from the entry group, leaving
the rest of that file as written. When
the model entry's `kcmd-push-state` label says the last push stopped partway,
it writes nothing. When any reconstructed filename component (`<model>.yaml`,
`<model>.profile.<name>.yaml`, or `<id>.overview.md`) exceeds 255 UTF-8 bytes,
pull stops and writes or deletes nothing.
When the model entry holds a version this kcmd does not support, pull stops and
writes nothing, and `--dry-run` stops the same way.
Reads only from Knowledge Catalog (never BigQuery); its coordinates come from
the same scope you authored under. See [Pull](README.md#pull) for behavior.
Pull writes and deletes nothing that a link puts outside the entry group
directory. When the catalog's text differs, it keeps such a file as it is and
warns, naming it, and `--dry-run` gives the same warning. When pull writes a file that is itself a
link, the link's target counts; a deletion removes such a link as the link.

| Flag | Effect |
|------|--------|
| `--dry-run` | Read the catalog and report what would be written, but write or delete no files. |
| `--force-remove` | Replace a differently-named local model with the catalog's (see [Pull](README.md#pull)); without it, a pull that would leave the entry group holding two models fails. It also deletes a local profile file or overview sidecar the pull did not write, and each directory that leaves empty. It deletes each file by its name on disk, once whatever names links give it, and nothing below a file it deletes. A link goes as the link, and a linked `<model>.profiles` directory goes as the link too. A directory a deletion leaves empty stays when it is a link or lies below one. A directory at a profile file's name stays too, and push refuses it. The summary counts the files it deletes. |

When pull refuses a local model file, the refusal names what you can do with
that file. On macOS and Windows, file names that differ only in letter case
name the same file, so when pull prints more than one refusal, follow one
refusal's choice and run pull again before you follow the next.

### import

```bash
kcmd import <file> --flavor <ossie|google>
```

Imports a `0.3.0.dev0` or `0.3.0.dev0/google` semantic model file into the
flavor `--flavor` names (`ossie` writes `0.3.0.dev0`; `google` writes
`0.3.0.dev0/google`). A file from another version, a `0.3.0.dev0` file with a
`semantic_model` wrapper list, or a `0.3.0.dev0` ontology or mapping file
without `datasets`/`entities` is refused. Default `--input third-party` also
refuses any `0.3.0.dev0/google` file (suggesting `--input first-party`) and
refuses any vanilla file that holds a `GOOGLE` `nonportable_extensions` block
(suggesting `--input first-party` on a model, dataset, relationship, or
model-level metric, and asking to remove it on a field or dataset-scoped
metric). A change to a value that both flavors
reject is a repair. A file another product wrote is repaired, and each repair
is reported as a warning. Under `--input first-party`, each repair is an error
that says what the file needs. Renaming a dialect alias such as `GOOGLE_SQL` or
`bigquery` is a repair, and in a vanilla file written as vanilla, recasing a
datatype such as `integer` is a repair. Every import removes `datatype: Opaque`
in any letter case, since kcmd reads it as no datatype, and reports it. Where
the input's flavor refuses that letter case, as vanilla refuses `opaque`, the
removal is a repair.
When import writes the Google flavor, removing a field's `expression` that has
no `sql` and no entry in a supported SQL dialect is a repair, and so is removing
a `source` that is a query. Under `--input first-party`, the error for the
field asks for an entry in a supported SQL dialect, and the error for the
source asks for a table. On an abstract entity, each asks to remove the
`expression` or `source` instead, since an abstract entity has no table and its
fields take no expression.
From a file another product wrote, import removes what kcmd's spec does not
accept, and reports each removal: a model-level metric with no anchor whose
expression reaches no entity or whose `sql` uses an aggregate with `FILTER`
that reads an entity while its arguments read none, an entry in a dialect kcmd
does not
accept, an `OSSIE_SQL_2026` entry inside `nonportable_dialects` (portable
`OSSIE_SQL_2026` text belongs in top-level `sql`), a metric left with no `sql`
and no entry in a supported SQL dialect, and a `source` that is a query. It also
repairs relationship endpoint casing, replaces characters disallowed in model
names with hyphens (unless the name does not start with a letter or exceeds 500
characters), and truncates descriptions over 2,000 characters. Although
Knowledge Catalog accepts model and profile names up to 500 characters,
`kcmd push`, `kcmd pull`, `kcmd profiles`, `kcmd import`, and `kcmd owl import`
require every reconstructed filename component (`<model>.yaml`, Google-flavor
`<model>.profile.<name>.yaml`, and `<id>.overview.md` on pull) to be at most
255 UTF-8 bytes (default third-party `kcmd import --out` and `kcmd owl import --out` warn when a
short explicit output file holds a model name that push will reject). Under
`--flavor ossie`, a top-level `description` on a relationship is moved into a
`GOOGLE`
`nonportable_extensions` block on that relationship (otherwise default
third-party import writes no `GOOGLE` block). When import writes the vanilla
flavor, a field left with no `sql` and no entry in a supported SQL dialect stops
the import, and so does a `source` that is a query.
The changes that only convert a file between kcmd's two flavors are not
reported. From a third-party `0.3.0.dev0` file, import also reads Ossie 0.3.0
mapping table sources (`source: { kind: table, identifier: [...] }`), preserving
part case and embedded dots, and completes them via `--source-prefix` or an
entry-group lookup before `--transpile`. Malformed table sources and unsupported
`kind` values stop the import. A table source with a dot inside a table or
schema part cannot be completed under a Spanner `--source-prefix` and is left
uncompleted as a quoted bare name with a warning. First-party import and model
or profile loading reject mapping `source` values.
A conversion moves each value the two flavors place differently
(model `deployments` and `profiles`, dataset `extends`, relationship
`description`, and model-level metric `entity`) between its native `/google`
key (or sibling `<model>.profile.<name>.yaml` file) and a `GOOGLE`
`nonportable_extensions` block (whose `data` is a plain YAML mapping), as
written. Converting a vanilla file to `0.3.0.dev0/google` also rewrites
uppercase double-quoted ASCII key and join field entries that match a declared
field's uppercase name, and unquoted non-ASCII regular entries whose Unicode
case-normal form matches a declared field, to their declared field names.
A conversion to vanilla drops an empty `deployments` or relationship
`description` instead of writing a `GOOGLE` block for it, and
drops an empty `custom`, with its `ai_context` when nothing else is left in it.
An import that changes `version` removes any `# yaml-language-server: $schema=`
line, since it names the input file's schema. A file written for kcmd converts
between flavors exactly or not at all. The `<model>.profile.<name>.yaml` files
beside a Google-flavor `<file>` go in with it. A profile's sources stay as
written, even with `--source-prefix`. Import runs push's checks of the model
and its bindings on what it writes, and stops where push stops. Unlike push, it
reports every deployment target in no accepted form. Without
`--input first-party`, it still reports each profile's problems when the model
file has a source push rejects. The checks cover the model's names,
descriptions, fields, keys, entity-scoped and model-level metrics,
relationships, inheritance, actions, and constraints. They also cover the model
file's own bindings and each profile import writes. For each deployment they
cover its profile, bindings, metrics, tables, and graph. A profile file beside
a vanilla `<file>` and a `<model>.profiles/` directory beside `<file>` are
checked too. Under `--input first-party`, any legacy `<model>.profiles/`
directory or orphan profile file in the same directory and a profile file named
after a model file whose name differs from its model's `name:` are refused as
push refuses them. The checks also make sure Knowledge Catalog can store each
aspect push writes. The deployment checks include the names a BigQuery or
Spanner graph cannot hold and BigQuery's description, synonym, and extension
value limits. Import reports what these
checks reject as an error under `--input first-party` and as a warning
otherwise, except a written file that does not load and a deployment target in
no accepted form, which are errors either way. It reports
their warnings as warnings in either mode. They include push's warnings about
the Knowledge Catalog entries, about the fields each deployment leaves out and
about each graph. Import leaves out push's notes. A profile file that does not
parse is always an error. Under `--input first-party`, a message from these
checks names the input file that holds what it reports. Without it, a message
that suggests a `kcmd import` command leaves out `--input first-party`, so the
command imports the same input. When an import writes a `0.3.0.dev0/google` file
or a file holding a `GOOGLE` block over its input, suggested commands keep
`--input first-party`, because default `--input third-party` refuses both.
The checks that read a service stay with push, such as whether each source
names a table Knowledge Catalog knows about. For its checks, import reads only
each table's dialect, as push does: a Cloud SQL or third-party table's from its
Knowledge Catalog entry, and a Spanner table's from its database. The tables are
those of the model file and of the profile files that go in with it. When one of
those profile files breaks a [profile file rule](profiles.md#file-layout),
import looks up the tables of none of them, as push does. Import then judges
each table in its dialect. When it cannot read a table's dialect, it warns with
push's reason and skips the checks that need the dialect: whether a field has
SQL in its table's dialect, what an `ANSI_SQL` text reads when every table of
the model file or profile is such a table, and whether a profile's or the model
file's tables are in one database when only that table's entry can
say. Tables of two systems are never in one database, so import still reports a
profile or model file that binds a BigQuery table beside such a table. Nothing
is written when the import reports an error. Import rewrites only the values it
changes. In the usual layouts, every other line of the file stays as written,
with its comments, blank lines, quoting and line endings. The `data` mapping of a `GOOGLE` `nonportable_extensions` block keeps its
layout too, and a translation that `--transpile` adds to a profile there is
written like the entry beside it. Comments on a key that goes into or out of a
`GOOGLE` block are dropped. A one-line flow list moved into or out of a `GOOGLE`
block or a profile file, such as `primary_key`, `unique_keys`, `from_columns`,
or `to_columns`, can return in block style. A key moved out of a `GOOGLE` block,
such as `extends`, can change position in its mapping. A flow collection over
several lines that import changes is written again in block style, without the
comments inside it.
A value that import would write as a `|+` block scalar is double-quoted
instead, and a `|+` block scalar that it moves is written again. A profile file
written beside the model is rewritten the same way. A profile file's comments
are dropped when its contents move into the model file. A JSON file is written
as YAML, and import reports the conversion. Import stops on a model whose
`name` is missing or is not a string, since it names the file it writes after
the model. Without `--out`, the files go into
the scope's entry group folder, and an import that would leave one of the
model's profile files there unwritten is refused. Without `--out`, an import is
also refused when the entry group folder already holds another model's file,
since an entry group holds one model. It is refused too when the input file is
a `.yaml` file in that folder other than `<model>.yaml`, since the model would
then have two files.

| Flag | Effect |
|------|--------|
| `--input <who>` | Who wrote the file: `third-party`, a file another product wrote (default), or `first-party`, a file written for kcmd. |
| `--flavor <flavor>` | Flavor to write: `ossie` (`0.3.0.dev0`) or `google` (`0.3.0.dev0/google`). Required. |
| `--source-prefix <prefix>` | GCP resource name of the database whose tables complete each bare table name (or, in third-party imports, each `{ kind: table, identifier: [...] }` table source), such as `bigquery.googleapis.com/projects/p/datasets/d`, or the name of a Knowledge Catalog entry group, `projects/<p>/locations/<l>/entryGroups/<g>`. Against a Spanner prefix, `ops.stations` and `<db>.ops.stations` both become `.../databases/<db>/tables/ops.stations`, the table `stations` in schema `ops`. A mapping table source with a dot inside a table or schema identifier part cannot be completed on Spanner and is left uncompleted as a quoted bare name with a warning in third-party import. Leading parts that match the prefix are read as the prefix, so `<db>.stations` is the table `stations`. A lower-case `public.` schema part names a PostgreSQL-dialect database's default schema, so `public.stations` becomes `.../tables/stations`. Against an AlloyDB prefix, a name's unquoted parts are read in lower case, as PostgreSQL reads them. A name that still differs from a database prefix only in letter case is not completed, and import reports it. For an entry group, the import writes the entry name of the one table entry whose `fullyQualifiedName` ends in the bare name. An unquoted part of the name matches in any letter case, and a quoted part only in its own case. For example, `public.orders` becomes the name of the entry for `snowflake:acme.RETAIL.PUBLIC.ORDERS`. A name that no entry or several entries end in stays as written and is reported. Listing the entries needs read access to the entry group. |
| `--transpile` | Add `BIGQUERY` and `SPANNER` translations under `nonportable_dialects` in the model file, and add matching dialect translations in each profile the import writes. In the model file, import adds `BIGQUERY` (from top-level `sql`, vendor-only entries, and double-quoted `ANSI_SQL`) and adds `SPANNER` (from top-level `sql`, skipping entries that already have `SPANNER` or unquoted `ANSI_SQL`), regardless of the model file's `source` values. In each profile (sibling profile files and vanilla `GOOGLE` block profiles), import adds `BIGQUERY` when all bound tables are BigQuery or BigLake, and adds `SPANNER` (from top-level `sql`, skipping entries that already have `SPANNER` or unquoted `ANSI_SQL`) when all bound tables are Spanner GoogleSQL. If a Spanner database's dialect cannot be read and a field would gain a `SPANNER` entry, import warns and adds no `SPANNER` entry for that profile. Translation expands `AGG(entity.metric)` and resolves `source.<column>` on `OSSIE_SQL_2026` metrics, adds reminder lines for the documented differences listed in [How import translates OSSIE_SQL_2026](fidelity.md#how-import-translates-ossie_sql_2026) (see [What import translates to BigQuery](fidelity.md#what-import-translates-to-bigquery) for vendor-dialect translation differences), and leaves untranslatable text as written with a warning. Off by default. |
| `--out <path>` | A `.yaml` file to write the one output file to, or a directory to write each output file into. |

### profiles

```bash
kcmd profiles
```

Reports each binding profile the model declares: the deployment targets that use
it, the source each concrete entity binds to (or `(excluded)` for entities in
`entities_exclude`), and what the profile cannot answer (excluded entities,
pruned relationships, excluded fields, and excluded metrics) or cannot run.
Under each profile it then prints every error push would give
for it, after a `push rejects:` heading. A profile with no such error also gets
its load warnings. The inline `default` binding is checked too. Beside declared
profiles it is listed only when push would reject it.
Some errors fail every push of the scope, such as a
second model in the entry group. When push would stop at such an error,
`kcmd profiles` prints it once above the profiles. A Cloud SQL or third-party
table whose dialect cannot be read from its entry, or a Spanner database whose
dialect cannot be read, stops the command before the report. When push warns
that the model file's own bindings are incomplete, the report prints that
warning under `profile 'default'`, unless `--profile` names another profile.

The command is read-only. It applies and prunes each profile and generates each
graph as `push --validate-only` does, but deploys nothing, so you can compare
coverage before choosing one. Like push, it reads the Knowledge Catalog entry
of each Cloud SQL table written as its resource name and of each third-party
table, and each Spanner database a source names, for the dialect.
The other checks that need a service run only at push time: the source check,
the BigQuery source table probe, the dry runs of action statements and of each
BigQuery graph's DDL, the check that a deployment's BigQuery dataset or Spanner
database exists, the check of a Spanner deployment's instance edition, and the
Knowledge Catalog checks on the entry group and the custom types. It prints
errors push would reject under `push rejects:` and exits 1.
Under each profile it prints the errors of that profile's own
checks and of each deployment that uses it. The errors of a deployment that
names no profile print under `default`. With `--profile <name>`, the other
profiles' errors print above the profiles too, since any of them stops the
push. Push applies only the profiles that deployments use, so it can accept an
unused profile that fails to apply because of profile action overrides or a
model-level `sql` executor conflict. When push gives no error and a profile does
not apply, the report prints why on a `not shown:` line under that profile and
exits 0.
The report's `target:` line lists the targets of the deployments the profile
uses, the same ones `--print-store` reads. For an AlloyDB target named by its
cluster, `--print-store` calls the AlloyDB API to find the cluster's primary
instance.

| Flag | Effect |
|------|--------|
| `--profile [name]` | Report only this profile. Naming one the model does not declare is an error, not an empty report. Defaults to every profile. |
| `--print-store` | Print only the store the profile deploys to, on one line and nothing else, for a script to read rather than parse out of the report: `project/instance/database` for a Spanner store, and the backend named ahead of the path for any other (`alloydb:project/region/cluster/instance/database`, `bigquery:project/dataset`). The store is the one the deployments for the profile name: those that name it in `profile`, or that name no profile or `default` for `default`. Of several, it is the single Spanner or AlloyDB store, or else the single BigQuery dataset. Two graphs in one BigQuery dataset or one Spanner database name one store. For a BigQuery store it is the graph's dataset, even when the profile binds a BigLake table or a table in another dataset. When the model declares actions, such a table is an error. For an AlloyDB target named by its cluster, the instance printed is the cluster's primary instance. Errors when the scope holds more than one model, since those may name different databases, before any AlloyDB call. Also errors when a deployment names a profile the model does not declare, and when no single store results. When every deployment names a profile and `--profile` is not given, the error names those profiles. When a deployment that names the store binds an entity to a table outside its database, it gives push's error. Like push, it errors when the model's `extends` do not resolve: one names an entity the model does not declare, they form a cycle, or an entity inherits one field from two unrelated ancestors. A target in no accepted form in any deployment fails it under every profile. It reads every model's profiles first: its sibling `<model>.profile.<name>.yaml` files (for a `0.3.0.dev0/google` model), and the profiles a vanilla `0.3.0.dev0` model carries in its `GOOGLE` `nonportable_extensions` block. It errors on a profile file that breaks one of the [profile file rules](profiles.md#file-layout) or on a `GOOGLE` block profile that does not load. Like push, it checks each named profile against the model file loaded on its own, with the profile checks listed under [Validation](profiles.md#validation) and the [Sources](profiles.md#sources) rules on one database and on dialect text. When a check fails, it gives the errors push gives for those profiles, before any AlloyDB call. It reads each source's dialect as push does. When a Spanner database or a third-party table's entry cannot be read, it skips the dialect rules for that table. When a Cloud SQL table's entry cannot be read, it stops, as push does. Like push, it errors on an entry that reads but gives no dialect or names no table. For an AlloyDB cluster it also errors when the cluster has no primary instance, when the primary is not READY, or when the instance listing fails. |

This is a read of the binding, never a choice of one. Nothing on any `kcmd`
command line names a store directly; `--profile` selects a binding and the
deployments that use that binding decide where writes land. A script that
creates, seeds or drops that database asks for the name rather than repeating
it:

```bash
IFS=/ read -r PROJECT INSTANCE DATABASE <<<"$(kcmd profiles --print-store --profile ops)"
```

### skills-generate

```bash
kcmd skills-generate
```

Writes each model in the scope out as an [Agent Skill](https://agentskills.io/)
folder: a `SKILL.md` naming the model, routing to its actions and saying what a
call comes back as, and one `references/<action>.md` per action carrying that
action's arguments, rules and blast radius. It reads the model, touches no
store, calls no judge, and runs nothing. For an AlloyDB target named by its
cluster, it calls the AlloyDB API to find the cluster's primary instance.

A skill names the store only for a model with actions, in its "Running an
action" section. The command fails without writing anything when push rejects
the deployments. That happens when the target of any deployment is in no
accepted form, whichever profile the deployment is for. It also happens when
several targets leave the store ambiguous, or when a deployment names a profile
the model does not declare. It accepts a deployment that names `default` or a
declared profile, as push does. It accepts a Spanner deployment
that names no profile in a model with metrics, which push refuses. It fails on
two BigQuery deployments of one profile in two datasets, since they leave no
single store, while push deploys both. It accepts a model that binds a table outside
the database a deployment deploys to, which push refuses, unless the model has
actions and that deployment names the store of the selected profile. A BigQuery
graph may bind a BigLake table or a table in any BigQuery dataset. It also
accepts a profile file that no deployment uses, as push does,
and writes a skill whose store line says there
is none. A vanilla model lists its deployments in a `GOOGLE` block.
The command fails the same way when a target there is in no accepted form, or
when the block's data is not a valid mapping. It reads every
model's profiles first: its `<model>.profile.<name>.yaml` files, and the
profiles a vanilla model carries in its `GOOGLE` block. It fails on a profile
file that breaks one of the sibling profile file rules, such as a
`<model>.profile.<name>.yaml` file whose `name:` does not match its file name,
on a `GOOGLE` block profile that does not load, and on a profile named
`default` in any letter case. It validates non-action structure on every
profile file, while skipping push's profile completeness checks and push's
apply checks on unselected deployed profiles (it applies only the profile
selected by `--profile`, defaulting to `default`). Push checks entity,
field, key, and join completeness on every named profile while skipping action
overrides on unused named profiles, whereas `skills-generate` skips those
completeness checks and still writes a skill when a profile leaves an entity
without a source. It does not run push's check that each model file and profile
file is
valid UTF-8. It does not check that the entry group holds one model, or that
two models deploy to different graphs. Of push's checks on
the model itself, it runs only the one on inheritance. It fails when an
`extends` names an entity the model does not declare, when `extends` forms a
cycle, or when an entity inherits one field from two unrelated ancestors. It
runs none of the others, such as a concrete entity with no source or an action
guarded by a constraint the model lacks. It fails when an active entity in the profile binds a third-party table,
naming the entity and the table, since kcmd has no engine that reads one
(entities listed in `entities_exclude`, their relationships, and their metrics
are omitted from the generated skill). So does `kcmd profiles --print-store`.

For a model with actions, it also fails without writing anything when the
profile names a store that cannot be resolved. That happens when the model
binds a table outside its Spanner or AlloyDB store, when a BigQuery graph
deployment that names the store binds a table that is not a BigQuery or BigLake
table, when the AlloyDB cluster has no primary instance, when the primary is
not READY, or when the instance listing fails. A model with no actions still
gets its skill in those cases, since the skill does not name the store.

A BigQuery graph may read tables in other datasets, as push allows. For such a
model, and for a profile whose deployments name no target, the store line says
there is none and gives the reason.

A skill's `name` and the directory it sits in have to match, or a client skips
it. So the directory is named from what was generated rather than from anything
the caller typed, and a name the format does not allow fails before anything is
written.

Everything the binding decides lives in `SKILL.md`: the store, the executor
kinds, and which actions this deployment cannot run and why, all under one
heading, plus the snippet for reading the store directly. A reference page is
the same bytes under any profile.

Adding a guard does not mark an action unrunnable on its own. An action is
marked runnable when it has an executor under the active profile, every
non-advisory guard resolves to a declared constraint with a non-empty
`judgment`, and any `sql` executor has a bound store. When a profile binds no
store, a guarded `sql` action is marked not runnable. `skills-generate` takes
no judge flag because it only writes static Markdown files and runs nothing;
evaluating guards belongs to the host or agent framework.

| Flag | Effect |
|------|--------|
| `--out <dir>` | Directory the skill directories are written under. Defaults to `skills`. |
| `--name <name>` | Name the skill, and so its directory. Defaults to the model's own name. Rejected when the scope holds more than one model, because a name names one skill. |
| `--profile [name]` | Read the model under this binding profile (`<model>.profile.<name>.yaml`). Defaults to the model's inline `default` bindings. It is what the one deployment-specific section describes. |
| `--force` | Replace a skill already at that path. A reference page for an action the model no longer declares is deleted and reported; a file outside `references/` is left alone. |

Before anything is written, a warning is printed when no action in a model is
runnable under the selected profile, because a skill that can run nothing is
rarely what was meant. Two models in one scope whose names normalize to one
skill name are refused rather than one overwriting the other. See
[Generating an Agent Skill](skills.md).

## What gets created in BigQuery

`push` executes a single `CREATE OR REPLACE PROPERTY GRAPH` per deployment
target, in the project and dataset the target names. A graph the model no longer
targets stays in BigQuery until you drop it yourself. Each part of your model
becomes one part of that graph:

| Model element | BigQuery construct | Notes |
|---|---|---|
| Model | `PROPERTY GRAPH` | named by the deployment-target URI |
| Entity | `NODE TABLE` | backed by the entity's `source` table, keyed by its primary key. The node table lists the entity's bound fields and its measures, and one with neither is written with `NO PROPERTIES`. A measure over a field that reads another column also adds that column as a property, and a measure over other SQL adds a property named `<metric>_input`. A column whose name another property in the graph already has goes through a `<metric>_input` property too. |
| Relationship | `EDGE TABLE` | connects the two entities' node tables (`from` backs `ManyToOne` and `OneToOne`, `to` backs `OneToMany`; self-relationships and opposite-direction relationships are supported; see below for the `GRAPH_EXPAND` cycle caveat on directed relationship cycles); a relationship declares no fields of its own, so it is written with `NO PROPERTIES` and exposes none of its table's columns |
| Metric (model-level or entity-scoped) | `MEASURE` on a node table | must resolve to a single concrete leaf entity and read every field inside `SUM`, `AVG`, `COUNT`, `MIN` or `MAX`, each over one operand; BigQuery's built-in scalar SQL may combine them, as in `SUM(orders.amount) / COUNT(orders.order_id)`, but a user-defined function may not, and one inside an aggregate must be written with its project (otherwise the push is rejected; see [Validation](#validation)) |
| Entity `extends` | extra `LABEL` clauses on the subclass node table | the subclass also matches its supertypes; the supertypes' fields flatten down; a supertype forms no node table of its own (see [Class hierarchies](#class-hierarchies-extends--labels)) |
| Action | *nothing* | an action reaches Knowledge Catalog only (see below); the BigQuery push deploys none and warns once |
| Constraint | *nothing* | a constraint reaches Knowledge Catalog only (see below); the BigQuery push deploys none and warns once |

A graph with more than one node table needs an edge table. BigQuery creates
the graph without one, and then `GRAPH_EXPAND` and
`BQ.SHOW_GRAPH_EXPAND_SCHEMA` fail on it. GQL queries still read its node
properties. Only `GRAPH_EXPAND` reads measures, so none of the graph's measures
can be read. Push warns when a graph has more than one node table and no edge
table, and still deploys it.

A graph with a directed relationship cycle (a self-relationship,
opposite-direction relationships between two entities, or a longer cycle)
creates cleanly and answers GQL queries, but `GRAPH_EXPAND` and
`BQ.SHOW_GRAPH_EXPAND_SCHEMA` can fail with a cycle error. Because only
`GRAPH_EXPAND` reads measures, measures in the graph may not be readable. Push
warns when a graph has both a directed relationship cycle and a measure, and
still deploys it.

A graph with more than one root node table (an entity that is no relationship's
referenced side) creates cleanly and answers GQL queries, but `GRAPH_EXPAND`
and `BQ.SHOW_GRAPH_EXPAND_SCHEMA` fail without `start_node`. Push warns when a
graph has edges, a measure, and multiple root node tables, and still deploys it.

When distinct node keys, properties, or measures flatten to the same
`<entity>_<property>` column alias ignoring case (such as `a.b_c` and `a_b.c`),
default `GRAPH_EXPAND` (`flatten_results => TRUE`) and
`BQ.SHOW_GRAPH_EXPAND_SCHEMA` fail with a duplicate column alias error. Push
warns when a graph with measures has colliding flattened aliases, and still
deploys it.

`push` reads the target dataset's location (`bigquery.datasets.get`) so the
statement runs in the right region; without that permission it falls back to
BigQuery's own location inference and warns. Under `--validate-only` no graph
DDL is executed and nothing is written (the live source-table checks still run;
see [Validation](#validation)); add `--print` to see the generated DDL.

When a GQL query reads no non-key property of a referenced node (such as
`COUNT(*)` or only the node's key), BigQuery skips joining that node table. An
edge pointing to a missing referenced row therefore still appears unless the
query reads a non-key property of that node.

For which of your descriptive metadata (`description`, `ai_context`, field
labels, …) lands in the graph and which is dropped, see
[What push and pull preserve](fidelity.md#to-bigquery).

### Reading metrics with `GRAPH_EXPAND`

A query reads a metric by flattening the graph with `GRAPH_EXPAND` and wrapping
the measure in `AGG()`, as the
[codelab](codelab.md#query-semantic-model-metrics) shows. `GRAPH_EXPAND` reads
the graph from one root table, the node table of an entity that is no
relationship's referenced side. No `ManyToOne` or `OneToOne` relationship names
it as `to`, and no `OneToMany` relationship names it as `from`. It joins every
other table to the root with LEFT JOINs, so it reads only the rows that some
root row reaches. A metric on another entity
counts only the rows of that entity the root reaches. A graph with more than one
root needs a `start_node`.

When the graph reaches one table by two paths, a query that names a column of
that table as `<entity>_<field>`, measures included, fails with "Unrecognized
name". The column still appears in the output of `BQ.SHOW_GRAPH_EXPAND_SCHEMA`.
Instead, name the column as `<relationship>_<entity>_<field>`, where
`<relationship>` is one of the relationships whose referenced side is the table.
BigQuery's error suggests that name. That name reads the table along the path
through that relationship. Or pass `start_node => '<entity>'` to read the graph from another
table, such as one that reaches the table by one path. The function then reads
only the rows that table reaches, which changes what each metric counts. BigQuery's
[graph measures](https://docs.cloud.google.com/bigquery/docs/graph-measures)
page gives the full rules.

### Class hierarchies (`extends` → labels)

This section is the rules lookup. To model a hierarchy step by step (declaring
it, binding each subtype's table, and keeping supertype counts correct), see
[Modeling class hierarchies](inheritance.md).

An entity that declares `extends: [Parent]` is a **subclass**. BigQuery Graph has
no inheritance keyword, so the push expresses the hierarchy with **labels**: a
subclass node table declares its own default label **plus one `LABEL <Ancestor>`
per supertype**, walking the full transitive chain. A node then matches its
supertype in a query: `MATCH (:Party)` returns every `Customer` and every
`Supplier` node.

You author each entity's **own** fields plus the one `extends` keyword, and the
push flattens the supertype's fields down onto each subclass. The usual
supertype has no table of its own, so mark it `abstract: true`: it has no
`source` and no key, produces no node table, and survives only as a label on its
subtypes.

```yaml
entities:
  - name: Party
    abstract: true             # no table; becomes a label on every subtype
    fields:
      - { name: id,   datatype: Integer }
      - { name: name, datatype: String }
  - name: Customer
    extends: [Party]           # the one keyword you add
    primary_key: [id]          # each subclass keeps its OWN key (field names); keys do not inherit
    source: bigquery.googleapis.com/projects/proj/datasets/ds/tables/customer
    fields:
      - name: id
        expression: { nonportable_dialects: [{ dialect: BIGQUERY, expression: c_custkey }] }
      - name: name
        expression: { nonportable_dialects: [{ dialect: BIGQUERY, expression: c_name }] }   # the inherited field, bound to this table's column
      - name: tier
        datatype: String
        expression: { nonportable_dialects: [{ dialect: BIGQUERY, expression: c_tier }] }
  - name: Supplier
    extends: [Party]
    primary_key: [id]
    source: bigquery.googleapis.com/projects/proj/datasets/ds/tables/supplier
    fields:
      - name: id
        expression: { nonportable_dialects: [{ dialect: BIGQUERY, expression: s_suppkey }] }
      - name: name
        expression: { nonportable_dialects: [{ dialect: BIGQUERY, expression: s_name }] }
      - name: rating
        datatype: Integer
        expression: { nonportable_dialects: [{ dialect: BIGQUERY, expression: s_rating }] }
```

**The supertype's fields flatten down** onto each subclass. A supertype
contributes its field names to every subclass, ordered own fields first then
inherited. An abstract supertype binds no columns of its own, so each subtype
supplies the column for every inherited name on its own table (`id` and `name`
above are bound on both the customer and the supplier). Under a concrete
supertype, a subtype restates each inherited field whose supertype expression
reads a column. This holds in each named profile, and in the model file when it
gives the subtype a source. A constant expression that reads no column carries
over.

A subtype redeclares an inherited field only to bind it. The redeclaration
names the field and gives it a column of the subtype's table. The datatype,
label, `display_name`, dimension, description, `ai_context`,
`extended_metadata`, and `nonportable_extensions` come from
the ancestor that declares the field, and push rejects a redeclaration that
restates any of them, or gives nothing but the name. A subtype that does not bind an inherited field takes the
binding of the nearest ancestor that does. Either way the graph renders the
field from the subtype's binding, under its own label and under each supertype
label.

**A shared label is reconciled by property name rather than by backing column**
(verified live). Every table that carries `LABEL Party` must expose the same property
names (here `id` and `name`), and each backs them with its own column. So the
push renders each inherited property from the subtype's own binding: `c_name AS
name` on the customer table, `s_name AS name` on the supplier table. A bare-alias
reference such as `PROPERTIES(name)` does not deploy; BigQuery rejects it with
`Unrecognized name: name`. A supertype's label lists the fields it declares or
inherits that every leaf under it with a node table binds. So a profile that
excludes an inherited field on one leaf drops that field from the supertype's
label on every leaf, while each leaf's own label keeps everything it binds. When
the leaves share none of the supertype's fields, each carries `LABEL Party NO
PROPERTIES`. A leaf alone under a supertype keeps every inherited field it binds
under that label.

```sql
`proj.ds.customer` AS Customer
  KEY(c_custkey)
  DEFAULT LABEL
  PROPERTIES( c_custkey AS id, c_name AS name, c_tier AS tier )   -- id and name inherited from Party; tier is Customer's own
  LABEL Party
  PROPERTIES( c_custkey AS id, c_name AS name )                   -- Party's signature, backed by this table's columns
```

```
GRAPH `proj.ds.parties`
MATCH (p:Party) RETURN p.name   -- resolves on Customer and Supplier alike
```

The boundaries:

- **Fields flow down; edges and keys do not.** A subclass gains its supertypes'
  fields but **not** their relationships or their key: an edge stays bound to the
  exact node table it was declared on, and each subclass keeps its own `KEY` (a
  node table is identified by its own grain, never its supertype's). A
  supertype has no node table, so an edge declared on one has no node to attach
  to, and push rejects a relationship that connects an abstract entity or one
  that another entity extends. Declare such an edge on each concrete leaf, for
  example `livesIn` from `Customer` to `City`.
- **The subclass's `source` must physically expose every inherited column.** The
  flattened `name` above is read from `proj.ds.customer`, so that table (or a view
  over it) must include the column that `Customer`'s `name` field binds. A
  subclass whose table lacks a column that one of its inherited properties needs
  fails the push when the graph deploys.
- **A shared supertype label carries no OPTIONS and no measures.** A supertype's
  label is bound by every subclass table, and BigQuery forbids a label carried by
  more than one element table from carrying an `OPTIONS` clause or a `MEASURE`
  (and accepts `OPTIONS` only on a table's `DEFAULT LABEL`, never on the
  secondary `LABEL` a supertype produces). So a supertype's own `description`
  and `ai_context` are dropped from its label (with a warning). For the same
  reason push rejects a metric that belongs to an abstract entity or to one that
  another entity extends. Attach metrics to a leaf class instead. Subclass and
  leaf labels are unaffected.
- **Each leaf renders every property from its own binding.** A supertype has
  no node table, so there is no supertype definition to agree with. A subtype
  that binds an inherited field to its own column, as `name` is bound above, has
  that binding used in its default label and in every supertype label it
  carries, whether the supertype is abstract or concrete.

An entity marked **`abstract: true`** is a conceptual class with no physical
table: it has no `source`, no key, no field expressions, and no entity-scoped
metrics, produces **no node table**, and survives only as a `LABEL` on its
concrete descendants. Push rejects an abstract entity that declares a `source`,
a `primary_key`, a `unique_keys` entry, a field expression, or an entity-scoped
metric. Its field names still flatten
down, and each concrete subtype supplies the column for each of those names, so
the shared label's signature is present on every subtype table. An abstract
entity that no entity with a node table extends has nothing to attach to and
is dropped with a warning. `abstract` is an explicit marker: a non-abstract
entity with no `source` is treated as a binding error and fails the push, never
silently dropped as if it were table-less. In Knowledge Catalog, every entity
gets an entry, abstract or not, and a `reference` link runs from each entity to
each parent it extends.

A supertype **may** instead be concrete and carry its own `source` and
`primary_key`. It still produces **no node table**: only a concrete leaf, an
entity that is not abstract and that no other entity extends, forms one. Its
label rides on its subtypes as an abstract supertype's does, so the supertype
table's own rows are not in the graph, and a supertype query returns only its
subtypes' rows. Because other entities extend it, a concrete supertype cannot be
a relationship endpoint or own a metric. A concrete supertype that no entity
with a node table extends produces no graph element, with a warning. In a named
profile, excluding a concrete supertype in `entities_exclude` strips its own
physical bindings while keeping it label-only on active subtypes, and excluding
every concrete subtype under a concrete supertype does not promote that
supertype into a graph node table.

**Multiple supertypes and diamonds.** `extends` takes a list, so a subclass may
extend several supertypes and carry every one's label. The push expands `extends`
to the full transitive ancestor set, de-duplicated. A diamond (two supertypes
that share a grandparent) lists that grandparent's label once, so
`MATCH (:Grandparent)` matches the leaf a single time. A field may be declared
or rebound on only one side of a diamond. When two supertypes that do not extend
each other both declare or rebind the same field, push rejects the model,
because nothing says which definition wins. A field that reaches the leaf by two
paths from a single declaration on the shared grandparent is fine. `extends` may
not form a cycle, and push rejects one. Depth and breadth do not
change the rules: each concrete table binds every inherited property to its own
column, and these shapes deploy on both BigQuery Graph and Spanner Graph
(verified live for a diamond and for a three-level hierarchy with several
concrete leaves).

## What gets created in Spanner

When the deployment target is a Spanner graph, `push` executes the same
`CREATE OR REPLACE PROPERTY GRAPH`, generated for Spanner Graph. A graph the
model no longer targets stays in Spanner until you drop it yourself. Spanner
Graph differs from BigQuery Graph in five ways:

| Model element | Spanner construct | Notes |
|---|---|---|
| Model | `PROPERTY GRAPH` | named by the target's `graphs/<g>` segment, **bare** (no backticked `project.dataset.` prefix) |
| Entity | `NODE TABLE` | backed by the table the entity's `source` names after `tables/`, in the target database. `…/tables/Orders` gives `Orders`, and `…/tables/ops.stations` gives `ops.stations`, a table in schema `ops`. Keyed by the entity's primary key (field names resolved through each field's `SPANNER` or `ANSI_SQL` expression); Spanner rejects the graph unless the table's primary key or a unique index covers that key. Before anything is written, push refuses a key whose columns hold neither the table's primary key nor the columns of a unique index. The node table lists the entity's bound fields, and one with none is written with `NO PROPERTIES`. |
| Relationship | `EDGE TABLE` | connects the two entities' node tables (`from` backs `ManyToOne` and `OneToOne`, `to` backs `OneToMany`; key and join field names resolve through each field's `SPANNER` or `ANSI_SQL` column expression); a relationship declares no fields of its own, so it is written with `NO PROPERTIES` and exposes none of its table's columns |
| Metric | *dropped* | Spanner has no `MEASURE`, so a Spanner deployment uses a profile that excludes every metric, and push rejects one that leaves a metric available |
| Entity `extends` | extra `LABEL` clauses on the subclass node table | same label-and-flatten handling as BigQuery (see [Class hierarchies](#class-hierarchies-extends--labels)) |

- **Bare table and graph names.** A Spanner property graph lives inside one
  database and names tables in that same database, so the generator emits bare
  names with no `project.dataset.` qualifier on either the tables or the graph. A
  table in a named schema keeps its schema, as in `ops.stations`.
- **No `MEASURE`.** Spanner has no `MEASURE`, so a Spanner deployment uses a
  profile that excludes every metric, and push rejects one that leaves a metric
  available. The
  BigQuery-only rule that a metric must resolve to a single entity therefore does
  not apply to a Spanner target (see [Validation](#validation)).
  Every push refuses a Spanner deployment that names no profile in a model
  with metrics, whether or not it deploys that deployment; name a profile with
  `metrics_exclude: "*"`.
- **No per-element `OPTIONS`.** `description` and `ai_context` are not emitted
  into the Spanner DDL; they ride into Knowledge Catalog instead, mirroring how
  BigQuery's graph-level `OPTIONS` is dropped. See
  [What push and pull preserve](fidelity.md#to-spanner).
- **Its own SQL.** A field reads its `SPANNER` expression, else its `ANSI_SQL`
  one. Push rejects a field with neither on a Spanner deployment (direct DDL
  generation outside `kcmd push` leaves it out with a warning).
- **Async DDL.** The statement is applied through the Spanner Admin
  `updateDatabaseDdl` long-running operation, polled to completion (BigQuery runs
  its DDL through `jobs.query`). No region detection is needed because the DDL
  runs in the database the target names.

Spanner Graph needs an Enterprise or Enterprise Plus edition instance, or a
free trial instance. In its first phase, push reads the instance of each
Spanner deployment it would deploy. It refuses such a deployment on a Standard
edition instance before anything is written, also under `--validate-only` and
`--skip-source-check`.
When push cannot read the instance under `--skip-source-check`, it warns that
it could not read the edition and skips this check. A graph on a Standard
edition instance then fails in the second phase, after Knowledge Catalog is
written. Without that flag, the source check reads the same instance first and
stops the push when it cannot.

Under `--validate-only` nothing is applied; add `--print` to see the generated
Spanner DDL. Before anything is written, push plans a query of what each node
and edge table reads in the target database, and every `sql` executor
statement of its actions, on both legs (see [Validation](#validation)).

## What gets created in Knowledge Catalog

Each element of your model maps to one catalog resource. Every resource type
below except `semantic-action` and `semantic-constraint`
is a built-in system type under `dataplex-types/global`; push references them
and never creates them. Those two are custom, and `kcmd init --semantic-model`
(or `kcmd init --context-set` in a context-set workspace)
creates them in your own project at `global`; push still writes only entries.

> Set `KC_TYPE_PROJECT` to read these system types from another project, and
> `DATAPLEX_ENDPOINT` to target a non-prod Dataplex host; both default to
> production (`dataplex-types` / `https://dataplex.googleapis.com`).

| Model element | Catalog resource | Kind | Id |
|---|---|---|---|
| Model | `semantic-model` | entry (anchor and parent of entities, model-level metrics, relationships, actions, and constraints) | `<model>` |
| Entity | `semantic-entity` (+ built-in `schema` aspect) | entry | `<model>/entities/<entity>` |
| Model-level metric | `semantic-metric` | entry | `<model>/metrics/<metric>` |
| Entity-scoped metric | `semantic-metric` | entry (parented to its entity entry) | `<model>/entities/<entity>/metrics/<metric>` |
| Relationship | `semantic-relationship` | entry | `<model>/relationships/<relationship>` |
| Each ordered pair of distinct related entities (including opposite-direction, excluding self) | `semantic-link` | entry link between the two entity entries | `semantic-link-` and a hash |
| Each relationship's endpoints (one for a self-relationship), and each parent in `extends` | built-in `reference` | entry link | `semantic-relationship-` or `semantic-extends-` and a hash |
| Action | `semantic-action` (custom type) | entry | `<model>.actions.<id>` (`<action>` when `[A-Za-z0-9_.-]+`, else `<slug>-<8hex>`) |
| Constraint | `semantic-constraint` (custom type) | entry | `<model>.constraints.<id>` (`<constraint>` when `[A-Za-z0-9_.-]+`, else `<slug>-<8hex>`) |

The model entry also carries the `kcmd-push-state` label, which reads `writing`
until the push's last write sets it to `finished`. On each entry, push owns the
`schema`, `semantic-*`, `guidelines`, `sql-expressions`, `semantic-extensions`
and `overview` aspects it writes, the display name, the description and the
`kcmd-push-state` label. When it updates an entry, it keeps every other label
and the source `resource`, `system`, `platform`, `createTime` and `updateTime`
another tool set.

An entity entry carries the fields it declares in the `schema` aspect (name,
data type, description, synonyms and any `label` per field) and its keys and
unique keys (`primaryKey` / `uniqueConstraints`, naming fields) in its
`semantic-entity` aspect. A relationship entry carries its endpoints and join
fields in its `semantic-relationship` aspect. `kcmd` parses and validates
relationship `cardinality` and field or metric `display_name` and
`extended_metadata` (`cardinality` drives graph DDL and join checks).
Knowledge Catalog does not store those three keys yet. `kcmd push`,
`kcmd profiles`, and `kcmd import --input first-party` reject models that
declare them. Default third-party `kcmd import` warns and writes the output
file, and `kcmd skills-generate` and `kcmd profiles --print-store` skip the
Knowledge Catalog aspect check. `kcmd pull` and an overwrite `kcmd push` over a
stored 0.3.0 model reject any stored 0.3.0 `semantic-relationship` entry
carrying a recognized `cardinality`. They also reject any stored 0.3.0
`semantic-entity` or `semantic-metric` entry carrying
`semantic-extended-metadata`.
`entities_exclude` has no Knowledge Catalog storage yet.
`kcmd push` (including `--deployment` and `--no-deployment`) and
`kcmd import --input first-party` (with or without `--transpile`, writing no
files) reject any named profile with non-empty `entities_exclude`. Default
third-party `kcmd import` rejects `/google` models and vanilla `GOOGLE`
blocks. `kcmd profiles` prints the profile coverage along with `push rejects:`
and exits non-zero. `kcmd skills-generate` and `kcmd profiles --print-store`
accept non-empty `entities_exclude`. Empty `entities_exclude: []` is accepted
as a no-op everywhere.
Any element with `ai_context.instructions` (the model, an entity, a field, a
metric, or a relationship) also gets a built-in `guidelines` aspect holding
that text. An element with `ai_context.examples` also gets an `overview` aspect
holding them.

An **action** entry carries its executor, its typed parameters, the names of the
constraints that gate it (`guards`), and the concepts it changes (`affects`) in
a `semantic-action` aspect, along with the action's `ai_context.instructions`. A
guard is stored as the constraint name, matching a sibling `semantic-constraint`
entry on the same model, so a reader holding one action entry can find the rules
it is checked against. An affected concept is stored as its name (an entity or
a relationship, named the same way, since the model says which).
That aspect type is provisioned in your project rather than referenced from
`dataplex-types`, because Dataplex has no built-in action type yet; when one
ships, the entries move to it and their shape does not change. (This is the
prototype scope: an action's `precondition` is not modeled yet, and nothing
consumes its `affects`.)

A **constraint** entry carries its rule in a `semantic-constraint`
aspect, together with the whole of any `ai_context` declared on it. The rule
sits in the one body a constraint has, `judgment`: the condition written as a
sentence, settled by a language model reading the attempted call. The aspect
type also declares `expression` and `evaluation`, which nothing writes and
nothing reads. They are kept so that an aspect type already provisioned in your
project still matches what `kcmd init` would create, and an entry left holding
an old `expression` reads back as a named skip rather than as a rule. The
constraint's `description` is the entry's own summary, because that sentence is
what a caller refused by the rule reads. Its type is provisioned alongside the
action pair and for the same reason. All three parts of `ai_context` survive.

The aspect also carries the constraint's two routing words: `onViolation` (what
the host or agent framework does to the write: `reject`, `escalate`, or `warn`)
and `severity`
(how grave the breach is: `critical`, `high`, `medium`, or `low`). They ride the
aspect rather than the entry source because they are machine-readable and not
prose. `onViolation` is required of every constraint, and `severity` is not: one
that declares no severity is published without the field and reads back without
it, so the ranking stays the model's to define. Each is read on its own, so an
unrecognized word in one is dropped on pull with a warning without costing the
reader the other. An unreadable `severity` leaves the rule unranked, which
nothing reads yet. An unreadable `onViolation` is dropped too, but there is no
fallback to drop to now that the word is required: the pull warns that the
constraint will not push, and loading the pulled model names the constraint and
says the word is missing. That is the outcome to want when the catalog no
longer says how a breach routes.

The catalog's metadata does not hold your whole model, and pull rebuilds the
model file and profile files from that metadata alone. For exactly what
the metadata stores and what is never stored, see
[What push and pull preserve](fidelity.md#to-knowledge-catalog).

### The second-generation types

Push and pull use the second generation of the semantic types. An older `kcmd`
pushed a first generation, with dotted entity and metric ids
(`<model>.entities.<entity>`) and a `schema-join` link per relationship. A push
over that entry group deletes those entries and links. Pull rebuilds no model
pushed with the first-generation types, and warns about it instead.

Each relationship has an entry of its own. Entry ids are `<model>`,
`<model>/entities/<entity>`, `<model>/entities/<entity>/metrics/<metric>` (for
entity-scoped metrics), `<model>/metrics/<metric>` (for model-level metrics),
and `<model>/relationships/<relationship>`.

A `semantic-link` joins each ordered `(from, to)` pair of distinct related
entities, including opposite-direction relationships and excluding
self-relationships. Built-in `reference` links run from each relationship's
entry to the entries of its source and target entities (one `reference` link
for a self-relationship), and from each entity's entry to the entry of each
parent in its `extends`. An unbound relationship gets its `reference` links
too. Their ids start with `semantic-relationship-` or `semantic-extends-`,
followed by the first 32 hex characters of a SHA-256 hash. The hash covers
`<model>/<relationship>/source` or `<model>/<relationship>/target` for a
relationship, and `<model>/<child>/<parent>` for a parent. Push owns only the
`reference` links with those prefixes. It deletes the ones the model no longer
has and leaves every other `reference` link alone. Pull reads no entry link.

An entity's `schema` aspect lists only the fields it declares. A field it
inherits and only rebinds is a `fieldExpressions[]` record in its
`sql-expressions` aspect, with nothing in `schema`. A field's `guidelines`,
`overview`, and `semantic-extensions` aspects sit
at `Schema.<field>` on the entity that declares the field.

`semantic-metric.entity` holds the metric's entity, declared or derived; push
omits it for an unanchored model-level metric that spans multiple entities.
Pull writes entity-scoped metrics (`<model>/entities/<entity>/metrics/<metric>`)
under their entity's `metrics:` list without an `entity:` key, and writes
model-level metrics (`<model>/metrics/<metric>`) at the document root with
`entity:` (inside a `GOOGLE` `nonportable_extensions` block under vanilla
`0.3.0.dev0`), omitting `entity:` when `semantic-metric.entity` is absent.
`excludedInProfiles` follows the order of the model entry's `profiles` list.

Push writes each entry's whole `overview` aspect from the workspace and never
reads it back. `examples` come from the model file's `ai_context.examples`.
`content`, `contentType` and `links` come from the entry's sidecar. The
sidecar is the file `<entry-id>.overview.md` in the directory that holds
`<model>.yaml`, so the model's sidecar is `<model>.overview.md`, an entity's
is `<model>/entities/<entity>.overview.md`, and an entity-scoped metric's is
`<model>/entities/<entity>/metrics/<metric>.overview.md`. The sidecar's frontmatter holds
`contentType` and `links`, and its body is `content`. `contentType` is
`MARKDOWN` or `HTML`. Each link has a `url` and an optional `title`. A
malformed sidecar fails the push before anything is written. So does a
sidecar that is not valid UTF-8. Push warns about a sidecar that names no
entry of the model. A field's overview holds its
examples alone. An overview edited in the console survives a push only once
`kcmd pull` writes the edit into the sidecar. Pull writes a sidecar for each
entry whose overview has content, a content type or links. It warns about a
local sidecar the catalog did not return, and `--force-remove` deletes it.

Pull writes the model file, and one file per named profile of a Google-flavor
model. A profile file keeps the actions it binds locally, since the catalog
stores no profile's actions. A local profile file the pull did not write draws a
warning, and `--force-remove` deletes it.

## Validation

`push` and `--validate-only` run the same checks. [push](#push) says when each
check runs.
Each check enforces a rule the [model specification](model_spec.md) *defines*.
This section is the operational side of it (what the tool does when the rule is
broken) and links to the definition it enforces:

Before these checks even run, the document must **load**, and the loader is strict:
`version` is required and must be `0.3.0.dev0` (vanilla Ossie) or
`0.3.0.dev0/google` (the extended profile), with the model at the document root
(no `semantic_model` wrapper list); every object is closed, so an unknown key,
including a native key under vanilla, is rejected. Mapping `source` values
(such as `{ kind: table, identifier: [...] }`) are rejected on load in model
files, profile files, and vanilla `GOOGLE` block profiles (use `kcmd import` on
third-party files that use table-source mappings). A `GOOGLE`
`nonportable_extensions` block is rejected under `/google` and on a field or
entity-scoped metric under vanilla. Another vendor's block is accepted on the
model, a dataset, a field, a relationship, an entity-scoped metric, and a
model-level metric in both flavors; every `nonportable_extensions[].data` must
be a JSON-compatible plain YAML mapping with no `__proto__` keys at any depth.
The `GOOGLE` blocks on one object are merged, and a key that two of them set is
rejected. Names must be unique within each scope (datasets, fields on a dataset,
relationships, model-level metrics, entity-scoped metrics on a dataset, actions,
constraints, deployments, and entries within a key list). Every `expression` (in
a model file or a profile) must be an object with portable `sql`
(`OSSIE_SQL_2026`), `nonportable_dialects` using the nine closed SQL dialects,
or both (bare-string expressions and `OSSIE_SQL_2026` inside
`nonportable_dialects` are rejected; see
[model spec §2.5](model_spec.md#25-expressions)); `sql` and every dialect entry
may not be empty, only whitespace, or only a comment, and `sql` must parse under
Apache Ossie's expression grammar and satisfy its function, window, cast,
identifier-length, and field-scalar rules. A load
failure is reported the same way as a validation failure (nothing is touched,
non-zero exit) and is defined in [model spec §1](model_spec.md#1-status-and-baseline),
[§2](model_spec.md#2-document-shape), [§6](model_spec.md#6-the-extension-mechanism),
and [§4.1](model_spec.md#41-narrowings-stricter-than-ossie). The error names the
model file by its path. A YAML syntax error gives its line and column. When YAML
reports a quote, `[` or `{` that is never closed, the error points at where it
opens. A `[` or `{` closed by the wrong kind of bracket keeps YAML's position.

* **Field and metric references, identifier matching, and entity namespaces.**
  A metric (entity-scoped or model-level) must not share a name (ignoring case)
  with any declared or inherited field on its owning entity. In a field's `sql`, every
  qualified reference (including `source.<column>`) is refused; in `BIGQUERY`,
  `SPANNER`, and `ANSI_SQL` `nonportable_dialects` field entries, references
  qualified by a declared entity name are refused while non-entity struct paths
  (such as `address.city`) and other dialects stay opaque. In an entity-scoped
  metric's `sql`, unqualified names resolve to declared or inherited fields of
  that entity, `source.<column>` reads a backing-table column (unless a field
  named `source` shadows it), and `AGG(...)` is allowed only as
  `AGG(source.<measure>)` (accepted on catalog-only pushes and refused on
  BigQuery graph deployments because `kcmd` table sources have no measures). In
  a model-level metric's `sql`, fields are qualified as `entity.field` and
  entity-scoped metrics are composed via `AGG(entity.metric)` with no
  `DISTINCT`, `FILTER`, `OVER`, or `WITHIN GROUP`; bare entity-scoped metric
  references and `AGG` over fields or model-level metrics are refused. Making
  an entity-scoped metric unavailable under a profile cascades unavailability
  to every model-level metric whose `sql` calls `AGG(entity.metric)` on it,
  even when a dialect entry holds an expanded aggregate, and requires listing
  that model-level metric in `metrics_exclude`. For identifier
  matching, `OSSIE_SQL_2026` limits all identifiers (unquoted and quoted) to
  128 characters: unquoted Unicode regular identifiers
  (`[\p{L}_][\p{L}\p{Mn}\p{Mc}\p{Nd}_$]*`) compare by their SQL:2003 Unicode
  case-normal form (mapping `Ll` and `Lt` letters to upper case; reserved-word
  folds are refused), while quoted names keep their exact case and match a
  declared name only when written in uppercase (`"ORDER_ID"` matches `order_id`,
  whereas `"order_id"` fails). Keywords, built-in function names, `CAST` types,
  `EXTRACT` parts, date parts, and format tokens match ASCII letters only, and
  declared model names and Google-flavor key and join entries stay plain ASCII.
  In `nonportable_dialects`, `BIGQUERY` and `SPANNER` compare quoted names
  ignoring case, while `ANSI_SQL` and other dialects compare quoted names with
  exact case, except that an `ANSI_SQL` field entry on a `BIGQUERY` or `SPANNER`
  source compares quoted entity qualifiers ignoring case (as the target engine
  does). *(static)*

* **Knowledge Catalog storage limits (`cardinality`, `display_name`, `extended_metadata`, `entities_exclude`).**
  `kcmd` parses and validates relationship `cardinality` and field or metric
  `display_name` and `extended_metadata` (`cardinality` drives graph DDL and
  join checks). Knowledge Catalog does not store those three keys yet.
  `kcmd push`, `kcmd profiles`, and `kcmd import --input first-party` reject
  models that declare them. Default third-party `kcmd import` warns and writes
  the output file, and `kcmd skills-generate` and `kcmd profiles --print-store`
  skip the Knowledge Catalog aspect check. `kcmd pull` and an overwrite
  `kcmd push` over a stored 0.3.0 model reject any stored 0.3.0
  `semantic-relationship` entry carrying a recognized `cardinality`. They also
  reject any stored 0.3.0 `semantic-entity` or `semantic-metric` entry carrying
  `semantic-extended-metadata`.
  `entities_exclude` has no Knowledge Catalog storage yet. `kcmd push`
  (including `--deployment` and
  `--no-deployment`) and `kcmd import --input first-party` (with or without
  `--transpile`, writing no files) reject any named profile with non-empty
  `entities_exclude`. Default third-party `kcmd import` rejects `/google` models
  and vanilla `GOOGLE` blocks. `kcmd profiles` prints the profile coverage along
  with `push rejects:` and exits non-zero. `kcmd skills-generate` and
  `kcmd profiles --print-store` accept non-empty `entities_exclude`. Empty
  `entities_exclude: []` is accepted as a no-op everywhere. *(static)*

* **Every deployment target must be a valid BigQuery Graph, Spanner Graph, or
  AlloyDB database resource name.** Each deployment in `deployments:` (or in a
  vanilla model's `GOOGLE` block) must have a unique `name` and a distinct `target` that
  matches
  `bigquery.googleapis.com/projects/<p>/datasets/<d>/propertyGraphs/<g>`,
  `spanner.googleapis.com/projects/<p>/instances/<i>/databases/<db>/graphs/<g>`,
  or `alloydb.googleapis.com/projects/<p>/locations/<l>/clusters/<c>/databases/<d>`
  (for example a `propertyGraph` typo, a Spanner graph under `propertyGraphs/`,
  a leading `//`, or a `…/entryGroups/@bigquery/entries/…` entry form is
  rejected). The error names the offending target and what to write instead.
  Two targets whose Spanner or BigQuery graph names differ only in letter case
  name one graph, as Spanner and BigQuery read them, so they are not distinct. A
  **logical model that declares no deployments** is allowed: it deploys no graph
  and publishes to Knowledge Catalog only. This gate runs before any destination
  leg, so a malformed target writes **nothing** to the graph and **nothing to
  Knowledge Catalog**; the push aborts with a non-zero exit and no entries are
  created. Defined in
  [model spec §4.1](model_spec.md#41-narrowings-stricter-than-ossie) and
  [§7.2](model_spec.md#72-deployments-and-deployment-targets) (the grammar). *(static)*
* **Every metric on a BigQuery Graph model resolves to exactly one entity.**
  Otherwise it would be dropped from the BigQuery Graph. Set the metric's attach
  entity, or scope its expression to a single entity. This rule is
  BigQuery-only: Spanner has no `MEASURE`, so a Spanner deployment uses a
  profile that excludes every metric, and push rejects one that leaves a metric
  available. Defined in
  [model spec §4.1](model_spec.md#41-narrowings-stricter-than-ossie). *(static)*
* **Each deployment meets the rules of its engine.** Every push checks each
  deployment the model declares, whether or not the push deploys it. A
  deployment that names no profile uses the model file's own bindings. They
  must give every concrete entity a source and every relationship both join
  field lists. They must also bind every field that each deployed metric
  reads. On a BigQuery or Spanner deployment, every concrete leaf entity must
  declare a `primary_key` in the model file, every `primary_key` field of a
  concrete leaf and every join field between concrete leaves must resolve to a
  single physical column, a join list may name each field once, no two distinct
  fields in one key or join list may resolve to the same physical column
  (ignoring ASCII case), and the model file's own bindings
  must give every field of a concrete leaf entity an expression, inherited
  fields included, since the model file has no `fields_exclude`. An AlloyDB
  deployment evaluates each field and metric from its `ALLOYDB` or `ANSI_SQL`
  entry (falling back to top-level `sql` only for field-availability checks when
  neither is present). On a deployed inline AlloyDB binding, push rejects fields
  without `ALLOYDB` or `ANSI_SQL` and warns on metrics without one, whereas a
  deployed named AlloyDB profile rejects both fields and kept metrics that lack
  one. A Spanner deployment deploys no metric. On a BigQuery deployment,
  every relationship's referenced join list (`to_columns` for `ManyToOne` and
  `OneToOne`, `from_columns` for `OneToMany`) must name **exactly** the
  referenced entity's `primary_key` fields, in any order (not a `unique_keys`
  entry, and no extra fields), and each metric (entity-scoped or model-level)
  becomes a measure, so it must read every field inside `SUM`, `AVG`, `COUNT`,
  `MIN` or `MAX`, each over one operand. Scalar SQL may combine the aggregates,
  as in `SUM(orders.amount) / COUNT(orders.order_id)`, but a function around
  them must be a BigQuery built-in function whose name has no dot, or one with
  the `SAFE.` prefix. On a BigQuery deployment (inline or named profile), push
  rejects any unexcluded metric that has only a vendor text or top-level `sql`.
  A field, or an aggregate's operand in a metric, that
  calls a user-defined function must write it with its project, as in
  `` `my-project.ds.f`(amount) ``: BigQuery creates a graph whose property calls
  `ds.f(amount)`, but every query on the graph then fails with "Function not
  found: ds.f". A name that starts with one of BigQuery's function namespaces
  counts as built-in. The namespaces are `AEAD`, `AI`, `HLL_COUNT`, `KEYS`,
  `KLL_QUANTILES`, `ML`, `NET` and `OBJ`. Push finds such a call only in SQL
  that kcmd can read. A BigQuery or Spanner graph cannot hold an entity and a
  relationship whose names match ignoring case. The `graphs/<g>` segment of a
  Spanner target names the graph. Spanner takes a graph name that starts with a
  letter, holds only letters, digits and underscores, and is at most 128
  characters long. The name cannot be that of a table the graph reads,
  ignoring case. A BigQuery graph also cannot hold a metric named like a field
  of another entity, or two metrics (across different entities, or an
  entity-scoped metric and a model-level metric) that share a name ignoring
  case. BigQuery limits the
  options kcmd writes on each label and property, too. The description holds at
  most 1,024 characters. Each `extensions` value (`instructions`, `examples`
  serialized as a JSON array, and a field's `label`) holds at most 1,024
  characters. An element holds
  at most eight synonyms of one to 300 characters each. No two of them may
  match ignoring case, and none may match the element's own name.
  A deployment that names a profile is held to the graph `primary_key` and
  key/join single-column rules and, on BigQuery, the join-key, measure and
  user-defined function rules under
  that profile, with the keys and joins it inherits or overrides, except for
  the entities (`entities_exclude`), relationships, and metrics it leaves
  unavailable (at least one concrete leaf entity must remain bound). On
  Spanner, that profile must leave every metric unavailable.
  *(static)*
* **A third-party table is written as its entry name, and takes the dialect
  its entry records.** A table outside Google Cloud is written as the entry
  name of its Knowledge Catalog entry,
  `projects/<p>/locations/<l>/entryGroups/<g>/entries/<id>`, in an entry group
  whose id does not begin with `@`. An entry name in a system entry group is
  rejected with the resource name to write when there is one, and so are a
  Knowledge Catalog name such as `snowflake:acme.retail.public.orders` and a
  value with a leading `//`. Push and `kcmd profiles` look each entry up once
  before they load the model. The prefix of the entry's `fullyQualifiedName`
  gives the dialect: `snowflake:` gives `SNOWFLAKE`, `databricks:` gives
  `DATABRICKS`, `mysql:` gives `MYSQL`, `postgresql:` gives `POSTGRES` and
  `sqlserver:` gives `SQLSERVER`. An entry with no `fullyQualifiedName` gives
  the dialect of its `entrySource.system`, in any letter case: `SNOWFLAKE`,
  `DATABRICKS`, `MYSQL`, `POSTGRESQL` or `POSTGRES`, or `SQLSERVER`. A missing
  entry, or one that gives no dialect, stops the command before anything is
  written. So does an entry whose `fullyQualifiedName` names something other
  than a table or view, such as the schema `snowflake:acme.retail.public`. A
  field the model file binds to the table then expects SQL in that dialect or in
  `ANSI_SQL`, as does every field and metric of a profile whose sources fix
  that dialect (missing dialect text warns on undeployed bindings). The message about an entry that cannot be read ends with
  Dataplex's text when that text says more than Dataplex's generic denial,
  "Permission denied on resource … (or it may not exist)". *(live; needs read
  access to the entry)*
* **A Spanner table takes its database's dialect.** Knowledge Catalog does not
  record whether a Spanner database is GoogleSQL or PostgreSQL, so push and
  `kcmd profiles` read each database a source names once, with the Spanner
  API, before they load the model:
  `GOOGLE_STANDARD_SQL` gives `SPANNER` and `POSTGRESQL` gives `POSTGRES`. A
  database that cannot be read stops the command before anything is written.
  A field the model file binds to one of its tables then expects SQL in that
  dialect or in `ANSI_SQL`, as does every field and metric of a profile whose
  sources are in that database (push rejects missing dialect text on deployed
  bindings and warns on undeployed bindings). Spanner creates no property graph in a
  PostgreSQL-dialect database, so every push refuses a Spanner deployment
  there before anything is written, whether or not it deploys that deployment.
  *(live; needs `spanner.databases.get` on the
  database)*
* **Each deployed binding has SQL its database runs.**
  Every bound field on a deployed binding, every unexcluded metric on a BigQuery
  deployment (inline or named profile), and every kept metric on a deployed
  named profile needs an entry in `nonportable_dialects` in the dialect of its
  entity's source or in `ANSI_SQL`. Push rejects a deployed binding that lacks
  one (on a deployed inline AlloyDB binding, push rejects missing-dialect fields
  and warns on missing-dialect metrics). When no deployment uses the model
  file's inline bindings (for example a
  catalog-only push of a portable `sql`-only model) or a named profile, push
  warns about missing dialect text and still succeeds. `kcmd import --transpile`
  adds a `BIGQUERY` entry (on BigQuery or BigLake tables) or a `SPANNER` entry
  (on GoogleSQL Spanner tables) for top-level `sql` or translatable SQL. For
  Spanner tables, push offers `kcmd import --transpile` only on GoogleSQL-dialect
  databases (not on PostgreSQL-dialect or unread Spanner databases); for metrics
  on a profile deployed to Spanner, completeness advises adding the metric (and
  any dependent model-level `AGG` metric) to `metrics_exclude`. Before a message
  suggests that command, kcmd runs the import it names, writing nothing. When
  that import would stop, the message also names the first error it would stop
  on.
  When a BigQuery, Spanner, MySQL or Databricks table runs an `ANSI_SQL` entry
  with a double-quoted token, push accepts it and warns, naming the field or
  metric, since those databases read that token as text. PostgreSQL, AlloyDB,
  SQL Server and Snowflake tables read it as a name, and so does a Spanner
  table in a PostgreSQL-dialect database.
  *(static)*
* Push refuses a field or metric text that holds a subquery or a CTE, in any
  dialect, and an `OSSIE_SQL_2026` text cannot hold one. *(static)*
* **The model file's own bindings are all in one database.** One database
  means what it means for a profile ([Sources](profiles.md#sources)). Every
  push checks them, whether or not a deployment uses them. *(static)*
* Every class hierarchy follows the inheritance rules. Every `extends` names an
  entity declared in the model, `extends` forms no cycle,
  and no field is declared by two supertypes that do not extend each other. A
  subtype redeclares an inherited field only to bind it. A concrete entity
  with a source restates each inherited field whose ancestor's expression reads
  a column. An
  abstract entity declares no source, key, field expression, or entity-scoped
  metric. Relationships
  and metrics attach only to concrete leaf entities. The rules and their
  reasons are in [Class hierarchies](#class-hierarchies-extends--labels).
  These checks run on every push, including a `--no-deployment` push to
  Knowledge Catalog alone. *(static)*
* **Relationship key coverage, cardinality, and sourced key bindings.** Whenever
  a concrete entity declares a `source`, every field named in its `primary_key`,
  `unique_keys`, or relationship join lists (`from_columns`/`to_columns`) must
  declare an `expression`, even on a catalog-only push. On graph-deployed
  bindings, each relationship's referenced join list (`to_columns` for
  `ManyToOne` and `OneToOne`, `from_columns` for `OneToMany`) must cover a
  primary or unique key of the referenced entity (superset counts). Off-graph,
  an uncovered referenced side warns when the referenced entity declares a key.
  For `OneToOne`, an uncovered `from_columns` warns whenever `from` declares a
  key, on both graph-deployed and off-graph bindings. Self-relationships and
  opposite-direction relationships are supported; on BigQuery, push warns when a
  graph has both a directed relationship cycle (including a self-relationship)
  and a measure because `GRAPH_EXPAND` can fail with a cycle error. *(static)*
* **Every action is well-formed.** Each action parameter must settle on one
  scalar datatype: projected from a field it names with `concept` and `field`,
  or stated as its own `type`. Naming an entity as a `type`, or restating a
  projected parameter's type, is rejected. Two parameters a caller could confuse
  (projecting the same field, or sharing a declared type) must each carry
  their own `description`. Each executor must carry its coordinates (an `mcp`
  server + tool, a `rest` endpoint + method, a `grpc` service + method, or at
  least one non-blank `sql` statement) with no blank field. A coordinate omitted
  altogether is rejected earlier, when the model is parsed. An action with *no*
  executor is not an error at all: the executor is a physical binding, so an
  action no binding performs here is still a declaration worth publishing. Each
  name in the action's `guards` must resolve to a constraint that the same model
  declares. A guard resolving to nothing leaves the author believing the write
  is checked when nothing checks it. Every `concept` in the action's `affects`
  must likewise resolve to an entity or a relationship the same model declares,
  and its `fields` must be fields of that concept. A relationship declares no
  fields of its own, so a field named on one is rejected. Naming fields beside a
  `delete` is rejected, because a `delete` takes the whole instance. An affected
  concept that resolves to nothing is reported and then left alone, since every
  later check about it is meaningless; undeclared fields do not chain that way,
  so a concept that does resolve reports every field it does not have.
  The concept check and the field check both read the ontology and run as hard
  errors on the unpruned model during every push. On the pruned profile pass,
  those ontology lookups stand down because pruning removes excluded entities,
  relationships touching them, and unbound or excluded fields (pruning drops an
  action only when it has no `executor`). The fields-beside-a-`delete` check
  reads only the entry, so it
  still applies on both passes. A `sql` executor is checked further, because it carries the
  write itself rather than a pointer to whoever performs it: each statement must
  begin with `INSERT`, `UPDATE` or `DELETE`, must contain no `;` other than a
  trailing one, and may reference only `@parameter` names the action declares.
  On BigQuery and Spanner, a name matches a declared one without regard to
  case, and push rejects an action that declares two parameter names that
  differ only in case.
  Together those are what let every value be bound instead of interpolated, so
  an argument cannot reach the store as SQL. Push also refuses a statement
  that YAML reads differently from how it is written: an unquoted statement
  with a comment on the same line or on a line indented under it, or in a
  flow list on a line before the next `,` or `]`, and a statement whose lines
  YAML joins, when text from a later line follows `--` or `/*`, or `#` on
  BigQuery, GoogleSQL Spanner or MySQL, on the same line, even when `*/`
  closes the `/*`.
  Where the key of an inserted row comes from is the statement's own
  business: a SQL function such as
  `GENERATE_UUID()`, a declared parameter, or a key column left out where it has
  a default. `affects` has no bearing on it. A declared parameter hands the key
  to the caller, and since the verb check reads only a statement's first word,
  an upsert passes and overwrites the row that key names. Four further rules are
  enforced at parse time: exactly one executor kind (`executor requires exactly
  one kind, but 2 given (mcp, rest)`), the closed `create` / `modify` / `delete`
  vocabulary for `operation`, the rejection of a repeated guard name, and the
  rejection of a repeated concept-and-operation pair in `affects`. Every check
  named so far is static and reads the document alone. Model-level action checks
  and YAML-altered SQL statement checks run on every push. Profile-level action
  overrides and model-versus-profile `sql` executor conflicts are checked only
  for profiles named by a deployment; push skips action overrides on unused
  named profiles. What the *names* in a statement mean is
  settled live instead, by the store the profile binds: see the DML pre-flight
  under [Validation](#validation). Note that actions themselves deploy **only**
  through the Knowledge Catalog leg (BigQuery and Spanner graph deployments warn
  that actions are not deployed to the graph). *(static, plus a live pre-flight
  for a `sql` executor)*
* **Every constraint states its rule as a judgment.** A constraint has one
  body, `judgment`, and it must be non-empty; one declaring no judgment states
  no rule at all, and the error names it. `expression` is a reserved key: a
  model stating one is answered with a sentence telling the author to restate
  the rule in words, rather than with an unrecognized-key error that explains
  nothing. What a judgment costs is in
  [Actions](actions.md#what-a-judgment-costs). *(static)*
* **Every constraint says what a violation does.** `on_violation` is required
  rather than defaulting. Any of the three words is allowed, `reject` included;
  leaving the key out is the error, because an unmarked constraint rejects and
  that is too strong a consequence to inherit by silence. Every `Entity.field`
  token in the judgment is resolved against the model, so a field name that has
  been renamed out from under the sentence is caught. Quoted text is scanned
  too: in prose, quotes usually set off a field name for emphasis, and skipping
  those would hide the renames this check exists to catch. A qualifier that is
  not a known entity (a relationship-qualified name like `OrderedAs.quantity`,
  or a metric reference) is left alone rather than guessed at, so a valid
  sentence is never falsely rejected. So is a token whose **tail** names
  something the model declares that is not a field of the head: `Customer.Order`
  and `LineItem.BelongsTo` are traversals, and `Order.total_revenue` names a
  metric, none of which the check can settle. So is an entity that declares no
  fields, since fields are optional and a logical model may declare none; an
  empty list is no evidence that a field is missing. So is a token carrying a
  third dotted segment, which is a path rather than a field. What is left is the
  case the check exists for: a tail the model declares under no kind at all,
  next to an entity it does declare. *(static)*
* Like an action, a constraint reaches Knowledge Catalog only (BigQuery and
  Spanner graph deployments warn that constraints are not deployed to the
  graph). Two rules are enforced at parse time:
  `on_violation` and `severity` are each a closed vocabulary (`reject`,
  `escalate`, or `warn`, and `critical`, `high`, `medium`, or `low`), so an
  unrecognized word is a hard load error rather than a value that publishes and
  means nothing. *(static)*
* **Each deployment's tables are in the database it deploys to.** A Spanner or
  AlloyDB deployment reads only tables in its target database. A BigQuery
  deployment reads only BigQuery or BigLake tables, in any dataset of any
  project. A Cloud SQL table fails every deployment, and so does a third-party
  table, since kcmd has no engine that reads one. A push with no deployment
  publishes such a model to Knowledge Catalog. Every push checks every
  deployment this way, whether or not `--deployment` names it, and under
  `--no-deployment` too. It reads each entity's `source` from the profile the
  deployment names, or from the model file when it names none. A deployment
  that binds entities to tables outside its database gets one error that lists
  those entities. When the deployment names no profile, the error lists each
  profile that binds those entities to tables in the deployment's database
  and binds no entity outside it, in name order. You can set the deployment's
  profile to one of them. When no profile does, the error says to bind those
  entities in the model file to tables in the deployment's database, or to set
  the deployment's profile to a profile that does. *(static)*
* **Every source names a table Knowledge Catalog knows about.** Every push
  runs this source check before it writes anything, under `--no-deployment`
  and `--validate-only` too. It looks up the Knowledge Catalog entry of each
  BigQuery, BigLake, Spanner and AlloyDB table a source names. It checks the
  model file's own bindings and every profile, whether or not a deployment
  uses them. A table with no entry stops the push. So does a table you can
  query but whose entry you may not read, and a table whose location push
  cannot read. When Dataplex refuses the entry's lookup, the error quotes
  Dataplex's text if that text says more than its generic denial, "Permission
  denied on resource … (or it may not exist)". The check also refuses a
  profile whose BigQuery and BigLake tables share no location, since BigQuery
  runs each query in one location ([Sources](profiles.md#sources)). The model
  file's own bindings count as a profile here. Push reads the entry of a Cloud
  SQL or third-party table for its dialect instead, and a missing entry stops
  the push even with `--skip-source-check`. That flag skips the source check
  and its location rule. Each error from the check offers the flag and says
  what it skips. The flag gets no BigQuery or Spanner deployment past a
  missing table. A BigQuery deployment still probes each table it reads before
  anything is written, as the next check says. A Spanner deployment still
  plans a query of each table it reads before anything is written, in the
  Spanner graph check below. `kcmd profiles` does not run the source check.
  *(live; needs the reads listed under [Permissions](#permissions))*
* **Every entity's source table is reachable.** For a **BigQuery-targeting**
  model, each `source` is probed with a dry-run query, so BigQuery resolves it
  exactly as the deploy will: a BigQuery table or a BigLake table (such as an
  Iceberg table in a federated REST catalog). A table that does not exist or that
  you cannot access fails the push, naming the table and the entity. Push probes
  the tables of the deployments it would deploy, each in the location of the
  graph's dataset when push can read it. A table in another location fails the
  push, and the error names the table's location when BigQuery reports it. A
  **Spanner-targeting** model's sources live in Spanner, and the Spanner graph
  check below reads them. The `source` construct and the resource names it takes
  are defined in [model spec §7.1](model_spec.md#71-table-sources).
  *(live; needs BigQuery access)*
* **Spanner accepts each Spanner graph push deploys.** Push checks the graph
  of each Spanner deployment it would deploy against the target database,
  after the edition check and before anything is written. For each node and
  edge table it plans a query, with `queryMode: PLAN`, of the key columns,
  join columns and property expressions the table reads. Spanner refuses a
  column the table does not have and SQL it cannot run, and the error names
  the entity or relationship and the query. The plan gives each property's
  type, and push refuses a property that two tables give different types. It
  also refuses an edge's join column whose type differs from the type of the
  node column it references. Push also reads the database's
  `INFORMATION_SCHEMA`. It refuses a graph whose name matches a table, view,
  index, sequence, change stream, schema, role, constraint or model of the
  database, ignoring case, or an existing property graph whose name differs
  only in letter case. It refuses a node or edge table whose key columns
  hold neither the table's primary key nor the columns of a unique index. Push
  does not check the key of a view. Spanner accepts a view's key only when it
  is the primary key of the one table the view reads, or the view's `GROUP BY`
  or `SELECT DISTINCT` columns. Push stops when it cannot open a session on
  the database.
  *(live; needs query access to the database)*
* **Every `sql` executor statement is accepted by the store it will run
  against.** Each statement is sent to the bound store with the request that
  means *plan it, do not run it* (`dryRun` on BigQuery, `queryMode: PLAN` in an
  uncommitted read-write transaction on Spanner), so the store parses, resolves
  and type-checks it without writing anything. That catches a table or a column
  the database does not have (answered with the store's own *Did you mean
  `account_id`?*), a placeholder or a function from the wrong dialect, and a
  parameter whose declared type does not match the column it is compared with:
  the parameter types the action declares are sent with the statement, unbound,
  which is what turns them into a claim the store checks. BigQuery infers
  parameter types only when a request declares none, so a statement that reads
  an `Opaque` parameter is sent to BigQuery with no types, and BigQuery checks
  none of its declared types. The database a
  statement is planned against is the one the profile deploys the graph to, so
  which store answers is the profile's choice, not the statement's. Failing to
  reach the store at all fails the push rather than skipping the check: a push
  that could not verify its statements must not proceed as though it had.
  *(live; needs query access to the bound store)*

The live table check runs whenever the BigQuery leg runs (some selected
deployment targets BigQuery Graph), because the same tables back both a
BigQuery graph and its Knowledge Catalog entries. The DML pre-flight rides the
same two legs: it runs before the BigQuery deploy and before the Spanner deploy,
and both run under `--validate-only`, so a statement fails while nothing has
been published. Two kinds of model run neither leg and are therefore checked
statically and no further: a catalog-only model (or `--no-deployment`), which
deploys no target at all, and an **AlloyDB**-targeting one. AlloyDB is a valid
deployment target and a valid store for an action to write to, but push has no
client for it, so its statements are never sent anywhere. Neither case is
reported as verified.

## Permissions

`push` needs access to whichever destinations you deploy to.

**BigQuery**, for a BigQuery-targeting model (the BigQuery leg runs whenever
such a model is present), and for the validation pre-flight:

* `bigquery.jobs.create` in the deployment-target project: to run the deploy's
  `CREATE OR REPLACE PROPERTY GRAPH` and both pre-flight dry runs
* read access on each entity's source table, so the dry-run can resolve it
* read access on each table an action's `sql` executor names, for the same
  reason (a dry run of a DML statement resolves the table it writes to, though
  it writes nothing)
* `bigquery.datasets.get` on the target dataset (region detection; optional, as
  push degrades gracefully without it)

**Spanner**, for a Spanner-targeting model (the Spanner leg runs whenever such a
model is present), on the database the target names:

* `spanner.databases.updateDdl`: to apply the `CREATE OR REPLACE PROPERTY GRAPH`
  through `updateDatabaseDdl`
* `spanner.databaseOperations.get`: to poll the long-running operation to
  completion
* `spanner.sessions.create` and `spanner.sessions.delete`,
  `spanner.databases.select`, and
  `spanner.databases.beginOrRollbackReadWriteTransaction`: the Spanner graph
  check reads the schema and plans its queries on a session, and the DML
  pre-flight plans each statement on one. A `PLAN` of a DML statement has to open
  the read-write transaction it would write in even though it never commits one.
  All four come with `roles/spanner.databaseUser`.
* `spanner.instances.get` on the instance, to read the instance's edition
  before any write. `spanner.databases.get` lets push check that the database
  exists. Both come with `roles/spanner.databaseUser` granted on the instance
  or its project.

**Spanner sources**, for a model whose `source` values name Spanner tables,
whether or not it deploys to Spanner:

* `spanner.databases.get` on each database those tables are in, to read the
  database's SQL dialect. `kcmd profiles` needs it too, and `kcmd import` uses
  it when it can.

**Source check**, for every push, on the tables the sources name. Push makes
none of these reads with `--skip-source-check`:

* `bigquery.tables.get` on each BigQuery table, to read the table's location
* `biglake.catalogs.get` on the catalog of each BigLake table, to read its
  replica regions, whether push reads it through the Iceberg REST catalog API
  or, for a Hive catalog, the Hive API
* `spanner.instances.get` on the instance of each Spanner table, to read the
  instance's config. `spanner.instanceConfigs.get` on the project only saves
  lookups. With it, push reads the region of a multi-region or custom config's
  default leader and looks the entry up there. Without it, push looks the
  entry up in each region the instance has replicas in.
* read access to each table's Knowledge Catalog entry. Dataplex checks the
  caller's permission on the table in its own system, such as
  `bigquery.tables.get` for a BigQuery table.

**Knowledge Catalog / Dataplex**, for the Knowledge Catalog push (every push
publishes to Knowledge Catalog):

Writing an entry with aspects needs permission on **both** the entry operation
and each aspect type attached, so a push needs, on the destination entry group:

* `dataplex.entries.create`, `dataplex.entries.update`, `dataplex.entries.delete`,
  `dataplex.entries.list`, `dataplex.entries.get`, and
  `dataplex.entries.getData`: push creates or updates
  the model's entries. It deletes orphaned entries. It reads the model entry
  with the aspect types of its own entry type, to check the model's version.
  When overwriting a stored 0.3.0 model, it also reads each owned
  `semantic-relationship` entry to check for unsupported stored `cardinality`,
  and each owned `semantic-entity` and `semantic-metric` entry to check for
  unsupported stored `semantic-extended-metadata`.
  When it refuses an entry group that holds another model, it reads that
  model's entry the same way, to name its version. It reads each entry the
  model defines that the catalog already holds, to skip the unchanged ones.
  Each read requests every aspect type push writes or removes on that entry,
  and reading `sql-expressions` aspects requires `dataplex.entries.getData` on
  the entry group.
  It reads the model entry again before it labels the push finished. It also
  looks up the links of each entity entry the group already holds, including
  another model's under `--force-remove`. Each lookup needs
  `dataplex.entries.get` on that entry.
* `dataplex.entryGroups.get`: when `entrygroup.yaml` (or `context-set.yaml`)
  holds `displayName` or `description`, to compare them with the entry group's; and
  `dataplex.entryGroups.update` with `dataplex.operations.get` when a value
  differs, to update the entry group
* `dataplex.entryLinks.create`, `dataplex.entryLinks.get`,
  `dataplex.entryLinks.update`, `dataplex.entryLinks.delete` and
  `dataplex.entries.link`: push creates and reads the `semantic-link` and
  `reference` links, updates the `semantic-link` ones, and deletes the ones
  the model no longer has
* `dataplex.entryGroups.useSchemaAspect`: every entity carries the built-in
  `schema` aspect (the fields it declares)
* `dataplex.entryGroups.useReferenceEntryLink`: when the model has
  relationships or an entity extends another
* `dataplex.entryGroups.useOverviewAspect`: when an element carries
  `ai_context.examples` or has an overview sidecar
* `dataplex.entryGroups.useGuidelinesAspect`: when an element carries
  `ai_context.instructions` or custom `ai_context` members
* `dataplex.entryGroups.useSemanticTypes`: every built-in `semantic-*`
  aspect, entry and entry link type
* `dataplex.entryGroups.useSQLExpressionsAspect`: when a field or metric has
  an expression
* `dataplex.aspectTypes.use` on the `semantic-action` aspect type, when the
  model declares actions, and on `semantic-constraint` when it declares
  constraints (those types are custom rather than built-in, so they are
  authorized on the type resource instead of through an entry-group
  use-permission)
* `dataplex.entryTypes.get` and `dataplex.aspectTypes.get` on the
  `semantic-action` entry type and aspect type in the destination project,
  when the model declares actions, and on the `semantic-constraint` ones when
  it declares constraints. Push reads them before its first write to check
  that they exist.

`--validate-only` writes nothing, so of this list it needs only
`dataplex.entries.list`, `dataplex.entries.get` for the reads of model entries,
stored 0.3.0 relationship, entity, and metric entries, and the link lookups,
`dataplex.entries.getData` when sync-state conflict checks read the stored
model, `dataplex.entryLinks.get` for the link reads, and the reads of the
custom types above.

> The `schema`, `overview` and `guidelines` use-permissions are on Dataplex's
> [permissions page](https://cloud.google.com/dataplex/docs/iam-permissions).
> The `reference`, `sql-expressions` and semantic-type permissions are not
> listed there yet, so confirm them against your project's IAM once granted.

`kcmd init --semantic-model` (and `kcmd init --context-set`) creates what a
later push only references, so it needs more than push does, in the destination
project:

* `dataplex.entryGroups.create`: the destination entry group for
  `--semantic-model`, or `dataplex.entryGroups.createContextSet` for
  `--context-set` (granted by `roles/dataplex.contentCreator` on the project;
  teammates and CI working on an existing context set need
  `roles/dataplex.contentEditor` on the group)
* `dataplex.operations.get`: to wait for its creates and updates to finish
* `dataplex.aspectTypes.create` / `dataplex.aspectTypes.update` and
  `dataplex.entryTypes.create`: the custom `semantic-action` and
  `semantic-constraint` pairs. Init patches an aspect
  type that is already there, so a project set up by an older `kcmd` picks up
  template additions; an entry type that is already there is left alone.

The entry group is required. A push to an entry group that does not exist
stops before writing anything and asks you to run `kcmd init --semantic-model`
(or `kcmd init --context-set` in a context-set workspace).
A pull of such an entry group says the same.
A push that may not list the entry group's entries also stops before writing
anything, with Dataplex's message.
When the scope in catalog.yaml names the wrong location or group, correct the
scope instead. When the entry group or a type already exists, init goes on even
if you may not create or update it, and reports a refusal to update a type as a
warning, so a teammate without these permissions can still run init in a
project someone else set up. Actions and constraints are optional
constructs, so init reports a refusal to create their types as a warning and
carries on; every model that declares neither still pushes and pulls. Any other
failure to create a type stops init, rather than leaving a later push to hit an
opaque parsing error. When the write quota refuses the create of a type, init
says to run it again in a minute.

`kcmd pull` needs read access to the same entry group instead (to list its
entries and fetch each `semantic-*` entry with its aspects, including
`dataplex.entries.getData` to read `sql-expressions`) and
`dataplex.entryGroups.get`, to read the context set's display name and
description.
