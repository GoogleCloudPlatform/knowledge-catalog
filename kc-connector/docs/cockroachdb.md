# Import metadata from CockroachDB

This page describes how to import the metadata of a CockroachDB cluster into
Knowledge Catalog with the Knowledge Catalog connector, and how the objects of
the cluster appear there. An import creates one entry for the cluster (the
*source instance* of the README), one for each database, one for each schema,
and one for each table or view. Each table and view entry has a schema with its
columns and a SQL access aspect; the schema of a table also has its primary key
and its foreign keys. On this page, "view" also stands for a materialized view.
The [README](../README.md) covers what is common to all sources: the
prerequisites for Google Cloud, the flags, and the checks during a run.

The connector extracts the metadata with the CockroachDB source of the
open-source DataHub ingestion library, which this page calls the extractor. The
settings under `source.config` in the recipe are the settings of that source.
For what this dependency means for versions, recipes, output, and network
access, see [Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Make sure that the machine can reach the SQL port of the cluster, 26257 by
    default, over TLS, and have the certificate of the CA that signed the
    cluster's certificate in a file on the machine.
*   Create or choose a read-only SQL user with a password. It needs the
    `CONNECT` privilege on each database that you want to extract. CockroachDB
    grants `CONNECT` on every new database to the role `public`, so a new user
    has it unless it was revoked; grant it to the user if it was. The extractor
    lists the databases, schemas, tables, views, and columns, and reads the
    comments of tables and columns. It reads no table rows and changes nothing.

## Install the connector

Install the connector with the CockroachDB extra in an isolated, ephemeral
Python virtual environment or container, pinned to a signed release tag (replace
`TAG` with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[cockroachdb] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template,
    [cockroachdb.yaml](../kc_connector/recipes/cockroachdb.yaml), to
    `recipe.yaml`. The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/cockroachdb.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Put the host name, the user name, and the password into the environment
    variables `COCKROACHDB_HOST`, `COCKROACHDB_USER`, and
    `COCKROACHDB_PASSWORD`, where the template reads them. If one of them is not
    set, the run stops before it connects. Do not write a password into the
    recipe.

    ```bash
    export COCKROACHDB_HOST=HOST
    export COCKROACHDB_USER=USER
    export COCKROACHDB_PASSWORD='PASSWORD'
    ```

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `host_port` | The host and the SQL port of the cluster. The host comes from `COCKROACHDB_HOST`. | `${COCKROACHDB_HOST}:26257` |
| `options.connect_args` | TLS: with `sslmode: verify-full`, the extractor checks the cluster's certificate against the CA certificate file in `sslrootcert`, and the host name in `COCKROACHDB_HOST` must match it. Remove the `options` block only for local testing without TLS: without it, the driver uses TLS if the cluster offers it and checks no certificate. | `sslmode: verify-full` and `sslrootcert: /path/to/ca.crt`, marked `CHANGE` |
| `platform_instance` | Required. A name of your choice for the CockroachDB cluster. Do not use a host name: choose a name that stays the same when hosts change. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `shop-prod` |
| `database` | The one database to extract. Without it, the extractor lists the databases of the cluster and extracts each one that `database_pattern` allows. | Commented out |
| `initial_database` | The database that the extractor connects to in order to list the databases, if `database` is not set. If the user cannot connect to `postgres`, set it to a database that the user can connect to, or set `database`. | Commented out; the extractor's default is `postgres` |
| `database_pattern` | The databases to extract and to leave out, as regular expressions on the database name; not used if `database` is set. The template also extracts `defaultdb` and `postgres`, which CockroachDB creates in every cluster. | Allows `.*` and denies `^system$` |
| `schema_pattern` | The schemas to extract and to leave out, as regular expressions on the schema name. Keep `^information_schema$` and `^crdb_internal$` in `deny`: a pattern in the recipe replaces the extractor's default, which denies these two. | Allows `.*` and denies `^information_schema$` and `^crdb_internal$` |
| `table_pattern`, `view_pattern` | The tables and the views to extract and to leave out, as regular expressions on `DATABASE.SCHEMA.TABLE` and `DATABASE.SCHEMA.VIEW`, for example `'^shop\.public\.orders$'`. In double quotes, write `\\.`. To leave out a view, exclude it in both patterns; see [Limitations](#limitations). | Allow `.*` and deny nothing |

Each pattern is matched from the start of a name and not to its end: `shop` also
matches `shop_old`. End a pattern with `$` to match a whole name.

Keep the settings that the template fixes: `include_views` (`true` or left out),
`include_stored_procedures: false`, `include_view_lineage: false`, and
`include_query_lineage` (`false` or left out). The recipe must set
`include_stored_procedures` and `include_view_lineage`, because the extractor's
default for both is `true`. With other values, the extractor would write views
as tables, or stored procedures with their code and the lineage and SQL of
views, which the connector cannot import, so the connector refuses the recipe.

If you change `platform_instance` after an import, the connector stops, because
the entry group holds the entries of the earlier name.

## Run the connector

1.  Optional: run the connector without `--bucket`. This run changes nothing in
    Google Cloud. It checks the recipe, writes the import file, and shows which
    entries the import would delete, so that you can review them before you
    import:

    ```bash
    kc-connector run \
      --recipe recipe.yaml \
      --entry-group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
    ```

1.  Upload the import file and start the import job:

    ```bash
    kc-connector run \
      --recipe recipe.yaml \
      --entry-group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP \
      --bucket gs://BUCKET
    ```

CockroachDB adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts no extractor warning for CockroachDB: each one says that
the extractor did not read something, such as a table or view, its columns, or
the materialized views of a schema. The connector prints each warning in a line
that starts with `extractor warning:` and stops the run at step 3 of
[Checks during a run](../README.md#checks-during-a-run), with a last line on
standard error that starts with `refused:`; the next paragraph describes the one
exception. Fix the cause that the warning names and run the connector again, or
leave the object out with `database_pattern`, `schema_pattern`, `table_pattern`,
or `view_pattern`.

The extractor reports the warning `No metadata was produced by the source` when
it finds nothing. If the extractor wrote no records, this warning does not stop
the run at this step. The connector prints it in a line that starts with
`extractor warning left to a later check:`. The check for an empty result then
decides whether the run continues; see `--allow-empty` in
[Run the connector](../README.md#run-the-connector).

### Example output

This example is the complete output of the second command for a cluster with
three databases, five schemas, thirteen tables, and two views, and an empty
entry group. Names are placeholders. The line that starts with
`Queries will not be generated` is the extractor's own.

```text
reading the recipe recipe.yaml
recipe: source cockroachdb, platform_instance shop-prod
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
Queries will not be generated, as neither lineage nor query usage statistics are enabled
extraction: 130 records for 23 entities, no failure
extractor output not used: 23 x browsePathsV2, 23 x status, 2 x viewProperties
the extractor repeated 12 aspects; the last one of each was used
schema fields left out, because Knowledge Catalog rejects their names or takes no more than 10,000 fields in one schema: 2
descriptions left out, because Knowledge Catalog takes no more than 2,000 characters: 1
conversion: 24 entries
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (24 entries)
uploading the import file to gs://BUCKET/cockroachdb/shop-prod/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

The line `the extractor repeated N aspects` is normal for a cluster with views:
the extractor writes the six aspects of each view twice, first among the tables
and then among the views, and the connector uses the second, so the entry is a
view.

## Imported entries

The examples are for the table `orders` and the view `open_orders` in the schema
`public` of the database `shop`, with `platform_instance: shop-prod`.

| CockroachDB object | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Cluster | `database-instance` | `instance/shop-prod` | `cockroachdb:shop-prod` |
| Database | `database-database` | `instance/shop-prod/databases/shop` | `cockroachdb:shop-prod.shop` |
| Schema | `database-schema` | `instance/shop-prod/databases/shop/schemas/public` | `cockroachdb:shop-prod.shop.public` |
| Table | `database-table` | `instance/shop-prod/databases/shop/schemas/public/tables/orders` | `cockroachdb:shop-prod.shop.public.orders` |
| View | `database-view` | `instance/shop-prod/databases/shop/schemas/public/views/open_orders` | `cockroachdb:shop-prod.shop.public.open_orders` |

Table and view entries carry the `schema` and `sql-access` aspects in addition
to `source-metadata`. In `sql-access`, `dialect` is `CockroachDB`.

*   **Entry ID.** The connector keeps ASCII letters, digits, `.`, `_`, and `-`
    of a database, schema, table, or view name and writes every other character
    as its UTF-8 bytes, each byte as `~` and two uppercase hexadecimal digits:
    `a/b` becomes `a~2Fb`. It never rewrites `platform_instance`.
*   **Fully qualified name.** Tables and views share one form, with no subtype.
    The connector writes a name that contains `.`, `:`, a backtick, or
    whitespace in backticks, and doubles a backtick in the name: `events.v2`
    gives ``cockroachdb:shop-prod.shop.public.`events.v2` ``.
*   **Entry source.** The system is `COCKROACHDB`. The display name is the name
    in CockroachDB, unchanged; for the cluster, it is `platform_instance`. The
    resource follows the hierarchy with the project from `--entry-group` and
    unchanged CockroachDB names: `projects/PROJECT/instances/shop-prod` for the
    cluster, then `databases/shop`, `schemas/public`, and `tables/orders` or
    `views/open_orders`, as far down as the entry's level. For the table
    `orders`, it is
    `projects/PROJECT/instances/shop-prod/databases/shop/schemas/public/tables/orders`.

### Find an imported entry

To look up an entry, pass its full resource name,
`projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP/entries/ENTRY_ID`,
to `gcloud dataplex entries lookup`. Add `--view=all` to see the columns and
keys. In the `entry` parameter of the `lookupEntry` API, the resource, the
display name, the entry ID alone, and the fully qualified name return `400`.

### Properties

In Knowledge Catalog, an entry carries its metadata in *aspects*. Every entry
has a `source-metadata` aspect with the system `COCKROACHDB` and a native type
(`CLUSTER`, `DATABASE`, `SCHEMA`, `TABLE`, or `VIEW`). Some entries also have
properties in it, as the following table shows. All property values are strings.

| Property | Entry | Value | Present |
| :-- | :-- | :-- | :-- |
| `schema_fields_omitted` | Table, view | The number of columns that the connector left out, with their names if they fit in 4,096 bytes, for example `2 (@at, a*b)`; `0` if none | Always |
| `primary_key_omitted` | Table | `true`: the table has a primary key, and the connector left it out because one of its columns is left out of the schema | Only if the key is left out |
| `foreign_keys_omitted` | Table | The number of foreign keys that the connector left out, with their names if they fit in 4,096 bytes, for example `1 (fk_items_product)` | Only if a foreign key is left out |
| `description_omitted_chars` | Table | The length of the table's comment | If the comment is over 2,000 characters and is therefore left out |

The connector writes no properties from the extractor's output. The extractor
has no entity for the cluster and reports no properties for tables. For a
database or schema, it reports only its identifiers: the platform, instance,
environment, and names. For a view, it reports `is_view`, which the entry type
already says, and the view's definition, which is not imported.

### Fields and types

The columns of a table or view are in the `schema` aspect of its entry. Each
field has a `dataType` and a Knowledge Catalog type, `metadataType`. The
`dataType` is the SQL type name as the extractor reports it from SQLAlchemy's
CockroachDB dialect; the connector does not rename it.

| In CockroachDB | `dataType` | `metadataType` |
| :-- | :-- | :-- |
| Boolean | `BOOLEAN` | `BOOLEAN` |
| Integers (`INT2`, `INT4`, `INT8`) | `INTEGER` | `NUMBER` |
| Floating-point numbers (`FLOAT4`, `FLOAT8`) | `FLOAT` | `NUMBER` |
| Decimals (`DECIMAL`, `NUMERIC`) | `DECIMAL`, or `DECIMAL(p, s)` with the precision and scale | `NUMBER` |
| Strings (`STRING`, `TEXT`, `VARCHAR`, `CHAR`) | `VARCHAR`, or `VARCHAR(n)` or `CHAR(n)` with the length | `STRING` |
| UUID and IP addresses (`UUID`, `INET`) | `UUID`, `INET` | `STRING` |
| Binary (`BYTES`, `BYTEA`) | `BLOB` | `STRING` |
| Bit strings (`BIT`, `VARBIT`) | `null` (unknown to the dialect) | `OTHER` |
| Date (`DATE`) | `DATE` | `DATETIME` |
| Timestamp (`TIMESTAMP`, `TIMESTAMPTZ`) | `TIMESTAMP WITHOUT TIME ZONE`, `TIMESTAMP WITH TIME ZONE` | `DATETIME` |
| Time (`TIME`) | `TIME WITHOUT TIME ZONE` | `DATETIME` |
| Time with time zone (`TIMETZ`) | `null` (unknown to the dialect) | `OTHER` |
| Interval (`INTERVAL`) | `INTERVAL` | `DATETIME` |
| Enum (`ENUM`) | `null` (unknown to the dialect) | `OTHER` |
| JSON (`JSON`, `JSONB`) | `JSONB` | `OTHER` |
| Geospatial (`GEOMETRY`, `GEOGRAPHY`) | `null` (unknown to the dialect) | `OTHER` |
| Arrays | The element type followed by `[]` (for example `INTEGER[]`), or `ARRAY` when the dialect does not know the element type | `OTHER`, mode `REPEATED` |
| A type that SQLAlchemy or the extractor does not recognize | `null`, or another name | `OTHER` |

*   **Mode.** `REQUIRED` for columns that CockroachDB reports as not nullable,
    and `NULLABLE` for nullable columns. Array columns have the mode `REPEATED`,
    whether they are nullable or not.
*   **Order.** Columns are in the order in which the extractor lists them.
*   **Fields that are left out.** Knowledge Catalog rejects a column name that
    contains `@` or `*` or that is empty. The connector leaves these columns
    out, and the columns beyond 10,000 in one table or view. It never renames a
    column.

### Keys

The `schema` aspect of a table also holds the keys of the table. A view has
none.

*   **Primary key.** `primaryKey.fields` lists the columns of the primary key in
    the order of the table's columns. A table without a primary key has no
    `primaryKey`.
*   **Foreign keys.** `foreignKeys` has one item for each foreign key: its
    `name`, the entry of the table that it refers to as `referencedTable`, and
    in `fieldMappings` each column with the column that it refers to, in the
    order of the key. A table without foreign keys has no `foreignKeys`.

    ```json
    {
      "name": "fk_items_product",
      "referencedTable": "projects/PROJECT_NUMBER/locations/LOCATION/entryGroups/ENTRY_GROUP/entries/instance/shop-prod/databases/shop/schemas/public/tables/products",
      "fieldMappings": [{"field": "sku", "referencedField": "sku"}]
    }
    ```

*   **A key is written whole or not at all.** The connector leaves out the
    primary key if one of its columns is left out of the schema, and sets
    `primary_key_omitted`. It leaves out a foreign key, and counts it in
    `foreign_keys_omitted`, if the table that the key refers to is not imported
    in this run, because a filter of the recipe leaves it out or the SQL user
    cannot read it, or if one of the columns of the key, in either table, is
    left out of the schema or is a hidden column; see
    [Limitations](#limitations).

*   **Not written.** Whether CockroachDB enforces a key, and the actions of a
    foreign key on update and on delete: the extractor does not report them.

## Metadata that is not imported

The following are in CockroachDB and not in Knowledge Catalog:

*   **Not reported by the extractor:** comments on databases and schemas;
    indexes, sequences, functions, check and unique constraints, triggers, and
    locality or zone configurations; users, roles, grants, owners, tags, and
    creation and update times. Only tables and columns have a description, as
    CockroachDB takes no comment on a view.
*   **CockroachDB's own metadata:** the database `system` and, in every
    database, the schemas `crdb_internal`, `information_schema`, `pg_catalog`,
    and `pg_extension`, with everything in them. The connector leaves them out
    even if the recipe's filters let the extractor read them, and prints how
    many entities it left out in a line that starts with
    `left out by a rule of the profile:`.
*   **SQL code and lineage, which the connector does not import:** stored
    procedures, which the extractor would write with their code as jobs, view
    definitions, view lineage, and query-based lineage.
*   **Usage and profiling statistics:** usage statistics need query-based
    lineage, and profiling reads the rows of every table.

The connector refuses a recipe that turns on stored procedures, lineage, or
profiling.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. For CockroachDB, this means:

*   Use one entry group and one recipe for each cluster. Two recipes with the
    same `platform_instance` value and the same entry group delete each other's
    entries.
*   Change a filter with care. If you change `database`, `database_pattern`,
    `schema_pattern`, `table_pattern`, or `view_pattern`, the import deletes the
    entries of what is now filtered out.
*   Keep the SQL user's access. A table or view that the user cannot see is
    missing from the import without a warning, and the import deletes its entry
    if an earlier import created it. For a database on which the user has no
    `CONNECT`, the extractor writes the database and its schemas, and none of
    their tables and views.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; 2 MiB
for the `schema` aspect; and 120 KiB for each other aspect (`source-metadata`
and `sql-access`). The keys of a table count towards the size of its `schema`
aspect. If one object is over a limit, the connector stops the whole run and
never shortens a name. To import the rest, leave the object out with
`database_pattern`, `schema_pattern`, `table_pattern`, or `view_pattern`.

## Limitations

*   **Materialized views look like regular views.** The extractor lists
    materialized views alongside views and marks both as views. Nothing in
    Knowledge Catalog marks a materialized view as materialized.
*   **A view that only `view_pattern` leaves out is imported as a table.** The
    extractor lists a view among the tables too. If `view_pattern` leaves a view
    out and `table_pattern` allows it, the import writes a table entry for it
    and deletes the view entry of an earlier import.
*   **The columns of a primary key are in the order of the table.** The
    extractor marks the columns of the primary key and does not report their
    order within the key. For a key such as `PRIMARY KEY (b, a)` on a table
    whose columns are `a, b`, `primaryKey.fields` is `a, b`.
*   **Some column types report `null`.** SQLAlchemy's CockroachDB dialect does
    not recognize them, so their `dataType` is `null` and their `metadataType`
    is `OTHER`; see [Fields and types](#fields-and-types).
*   **Hidden columns are not imported.** SQLAlchemy's CockroachDB dialect leaves
    hidden columns, such as `crdb_region` on a `REGIONAL BY ROW` table or a
    `NOT VISIBLE` column, out of the column list, so they are not in the schema,
    and a foreign key on one is left out; see [Keys](#keys).
*   **Cross-schema foreign keys and `search_path`.** SQLAlchemy omits the schema
    of a referenced table that is in a schema on `search_path`, and the
    extractor then looks for the table in the referencing table's schema. The
    foreign key is left out if no table of that name exists there, or points to
    that table if one does.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
