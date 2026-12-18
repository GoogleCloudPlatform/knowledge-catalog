# Import metadata from TiDB

This page describes how to import the metadata of a TiDB server into Knowledge
Catalog with the Knowledge Catalog connector, and how the objects of the server
appear there. An import creates one entry for the server (the *source instance*
of the README), one for each database, and one for each table and view. Each
table and view entry has a schema with its columns and a SQL access aspect; the
schema of a table also has its primary key and its foreign keys. On
this page, "server" stands for what the recipe connects to: one TiDB server, or
the load balancer in front of the TiDB servers of a cluster. The
[README](../README.md) covers what is common to all sources: the prerequisites
for Google Cloud, the flags, and the checks during a run.

The connector extracts the metadata with the TiDB source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source. For what
this dependency means for versions, recipes, output, and network access, see
[Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Create or choose a TiDB user that can read the databases that you want to
    extract. The privileges `SELECT` and `SHOW VIEW` on those databases are
    sufficient:

    ```sql
    CREATE USER 'kc_reader'@'%' IDENTIFIED BY 'PASSWORD';
    GRANT SELECT, SHOW VIEW ON shop.* TO 'kc_reader'@'%';
    ```

    The extractor lists the databases, tables, and views, and reads their
    columns and comments and the definitions of the views. It reads no rows.
*   Have the CA certificate bundle for your TiDB server ready on the machine
    running the connector so TLS connections can verify the server certificate
    (the recipe template enables TLS by default via `options.connect_args`).

## Install the connector

Install the connector with the TiDB extra in an isolated, ephemeral Python
virtual environment or container, pinned to a signed release tag (replace `TAG`
with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[tidb] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template, [tidb.yaml](../kc_connector/recipes/tidb.yaml), to
    `recipe.yaml`. The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/tidb.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Put the host, user name, and password into the environment variables
    `TIDB_HOST`, `TIDB_USERNAME`, and `TIDB_PASSWORD`, where the template reads
    them. Do not write a password into the recipe.

    ```bash
    export TIDB_HOST='tidb.example.com'
    export TIDB_USERNAME='kc_reader'
    export TIDB_PASSWORD='PASSWORD'
    ```

    In the recipe, point `options.connect_args.ssl.ca` to your TiDB CA
    certificate file. Remove the `options` block only for local testing without
    TLS.

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `host_port` | Host and port of the server, reading the host from `TIDB_HOST`. TiDB listens on port 4000 by default. | `${TIDB_HOST}:4000` |
| `options.connect_args` | TLS settings passed to the MySQL driver (`ssl.ca` points to the CA certificate bundle). Remove `options` only for local testing without TLS. | `ssl.ca: /path/to/ca.pem` |
| `platform_instance` | Required. A name of your choice for the TiDB server. Do not use a host name: choose a name that stays the same when hosts change. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `shop-prod` |
| `database_pattern.allow` | The databases to extract, as regular expressions | `^shop$` |
| `database_pattern.deny` | The databases to leave out. The template lists the databases of TiDB itself. | `^INFORMATION_SCHEMA$`, `^METRICS_SCHEMA$`, `^PERFORMANCE_SCHEMA$`, `^mysql$`, `^sys$` |
| `table_pattern.deny` | The tables to leave out, as regular expressions on `DATABASE.TABLE`, for example `'^shop\.tmp_.*$'`. In double quotes, write `\\.`. | Empty |
| `view_pattern.deny` | The views to leave out, as regular expressions on `DATABASE.VIEW` | Empty |
| `include_tables`, `include_views` | Whether to extract tables and views | `true` |

If you change `platform_instance` after an import, the connector stops, because
the entry group holds the entries of the earlier name.

The connector stops on a recipe that does not set `include_view_lineage` to
`false`, or that switches on `include_usage_statistics`,
`include_stored_procedures`, `profiling`, `classification`, or
`convert_urns_to_lowercase`, or that sets `domain`. With these settings, the
extractor reads rows or the query history, or writes metadata that the
connector does not import.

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

TiDB adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts no extractor warning for TiDB: any warning stops the run,
except the one that the next paragraph describes. In particular, the warning
`Unable to get schema for a view` stops the run; see
[Limitations](#limitations).

The extractor reports the warning `No metadata was produced by the source` when
it finds nothing. If the extractor wrote no records, this warning does not stop
the run at this step. The connector prints it in a line that starts with
`extractor warning left to a later check:`. The check for an empty result then
decides whether the run continues; see `--allow-empty` in
[Run the connector](../README.md#run-the-connector).

### Example output

This example is the complete output of the second command for a server with two
databases, seven tables, and three views, and an empty entry group. Names are
placeholders. The line that starts with `Queries will not be generated` is the
extractor's own.

```text
reading the recipe recipe.yaml
recipe: source tidb, platform_instance shop-prod
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
Queries will not be generated, as neither lineage nor query usage statistics are enabled
extraction: 63 records for 12 entities, no failure
extractor output not used: 12 x browsePathsV2, 12 x status, 3 x viewProperties
schema fields left out, because Knowledge Catalog rejects their names or takes no more than 10,000 fields in one schema: 1
conversion: 13 entries
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (13 entries)
uploading the import file to gs://BUCKET/tidb/shop-prod/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

## Imported entries

The examples are for the table `orders` and the view `recent_orders` in the
database `shop`, with `platform_instance: shop-prod`.

| TiDB object | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Server | `database-instance` | `instance/shop-prod` | `tidb:shop-prod` |
| Database | `database-database` | `instance/shop-prod/databases/shop` | `tidb:shop-prod.shop` |
| Table | `database-table` | `instance/shop-prod/databases/shop/tables/orders` | `tidb:shop-prod.shop.orders` |
| View | `database-view` | `instance/shop-prod/databases/shop/views/recent_orders` | `tidb:shop-prod.shop.recent_orders` |

TiDB is a MySQL-compatible, two-tier database with no schema level between a
database and its tables or views. That is why table and view entry IDs have no
`schemas/` segment. Tables and views share one fully qualified name form without
a subtype; their entry type and entry ID tell them apart.

*   **Entry ID.** The connector keeps ASCII letters, digits, `.`, `_`, and `-`
    of a database, table, or view name and writes every other character as its
    UTF-8 bytes, each byte as `~` and two uppercase hexadecimal digits: `a/b`
    becomes `a~2Fb`. It never rewrites `platform_instance`.
*   **Fully qualified name.** The connector writes a name that contains `.`,
    `:`, a backtick, or whitespace in backticks, and doubles a backtick in the
    name: `events.v2` gives ``tidb:shop-prod.shop.`events.v2` ``.
*   **Entry source.** The system is `TIDB`. The display name is the name in
    TiDB, unchanged; for the server, it is `platform_instance`. The resource
    follows the hierarchy with the project from `--entry-group` and unchanged
    TiDB names, for example
    `projects/PROJECT/instances/shop-prod/databases/shop/tables/orders`. The
    description is the comment of the table, if it has one of up to 2,000
    characters. The connector leaves a longer comment out and sets
    `description_omitted_chars`; see [Properties](#properties).

### Properties

In Knowledge Catalog, an entry carries its metadata in *aspects*. Every entry
has a `source-metadata` aspect with the system `TIDB`, a native type (`SERVER`,
`DATABASE`, `TABLE`, or `VIEW`), and properties. All property values are
strings. Table and view entries also carry the `sql-access` aspect with
`dialect` set to `TiDB`. A server entry and a database entry have no
properties.

| Property | Entry | Value | Present |
| :-- | :-- | :-- | :-- |
| `schema_fields_omitted` | Table, view | The number of columns that the connector left out, with their names if they fit in 4,096 bytes, for example `1 (user@domain)`; `0` if none | Always |
| `primary_key_omitted` | Table | `true`: the table has a primary key, and the connector left it out because one of its columns is left out of the schema | Only if the key is left out |
| `foreign_keys_omitted` | Table | The number of foreign keys that the connector left out, with their names if they fit in 4,096 bytes, for example `1 (fk_order_items_sku)` | Only if a foreign key is left out |
| `description_omitted_chars` | Table | The length of the table's comment in UTF-16 code units, for example `2010`. The connector left the comment out, because Knowledge Catalog takes a description of up to 2,000 | Only if the comment is left out |

### Fields and types

The columns of a table or view are in the `schema` aspect of its entry. Each
field has a `dataType` and a Knowledge Catalog type, `metadataType`. The
`dataType` is the native SQL type as the extractor reports it from SQLAlchemy's
MySQL dialect; the connector does not rename it.

| In TiDB | `dataType` | `metadataType` |
| :-- | :-- | :-- |
| Integer types (`TINYINT`, `SMALLINT`, `MEDIUMINT`, `INT`, `BIGINT`), including `BOOLEAN`, which TiDB stores as `TINYINT(1)` | `TINYINT`, `TINYINT(1)`, `SMALLINT`, `MEDIUMINT`, `INTEGER`, `BIGINT`, each with `UNSIGNED` if the column has it | `NUMBER` |
| `YEAR` | `YEAR(4)` | `NUMBER` |
| Fixed- and floating-point numbers (`DECIMAL`, `NUMERIC`, `FLOAT`, `DOUBLE`) | `DECIMAL(p, s)`, `FLOAT`, `DOUBLE` | `NUMBER` |
| Character strings (`CHAR`, `VARCHAR`, `TINYTEXT`, `TEXT`, `MEDIUMTEXT`, `LONGTEXT`) | `CHAR(n)`, `VARCHAR(n)`, `TINYTEXT`, `TEXT`, `MEDIUMTEXT`, `LONGTEXT` | `STRING` |
| `ENUM`, `SET` | `ENUM('a','b')`, `SET('a','b')`, with the values of the column | `STRING` |
| Binary strings, blobs, and bit fields (`BINARY`, `VARBINARY`, `TINYBLOB`, `BLOB`, `MEDIUMBLOB`, `LONGBLOB`, `BIT`) | `BINARY(n)`, `VARBINARY(n)`, `TINYBLOB`, `BLOB`, `MEDIUMBLOB`, `LONGBLOB`, `BIT(n)` | `BYTES` |
| `DATE` | `DATE` | `DATETIME` |
| `TIME`, `DATETIME` | `TIME`, `DATETIME`, `DATETIME(n)` | `DATETIME` |
| `TIMESTAMP` | `TIMESTAMP`, `TIMESTAMP(n)` | `TIMESTAMP` |
| `JSON` | `JSON` | `STRUCT`, without nested fields: the extractor does not report the keys of the documents |
| A type that the extractor does not recognize | The type name as the extractor reports it | `OTHER` |

*   **Mode.** `REQUIRED` for a `NOT NULL` column, and `NULLABLE` for a nullable
    column. The extractor reports every column of a view as nullable.
*   **Description.** The comment of the column. The comment of an
    `AUTO_RANDOM` column is missing; see [Limitations](#limitations).
*   **Order.** Columns are in the order in which the extractor lists them, which
    is the order of the columns in the table or view.
*   **Fields that are left out.** Knowledge Catalog rejects a field name that
    contains `@` or `*` or is empty. The connector leaves these columns out, and
    columns beyond 10,000 in one table or view, and counts them in
    `schema_fields_omitted`. It never renames a column.

### Keys

The `schema` aspect of a table also holds the keys of the table. A view has
none.

*   **Primary key.** `primaryKey.fields` lists the columns of the primary key.
    A table without a primary key has no `primaryKey`.
*   **Foreign keys.** `foreignKeys` has one item for each foreign key: its
    `name`, the entry of the table that it refers to as `referencedTable`, and
    in `fieldMappings` each column with the column that it refers to, in the
    order of the key. A table without foreign keys has no `foreignKeys`.

    ```json
    {
      "name": "fk_order_items_sku",
      "referencedTable": "projects/PROJECT_NUMBER/locations/LOCATION/entryGroups/ENTRY_GROUP/entries/instance/shop-prod/databases/shop/tables/products",
      "fieldMappings": [{"field": "sku", "referencedField": "sku"}]
    }
    ```

*   **A key is written whole or not at all.** The connector leaves out the
    primary key if one of its columns is left out of the schema, and sets
    `primary_key_omitted`. It leaves out a foreign key, and counts it in
    `foreign_keys_omitted`, in these cases:
    *   The table that the key refers to is not imported in this run: a filter
        of the recipe leaves it out, or the TiDB user cannot read it.
    *   One of the columns of the key, in either table, is left out of the
        schema.
*   **Not written.** Whether TiDB enforces a key, and the actions of a foreign
    key on update and on delete: the extractor does not report them.

## Metadata that is not imported

The following are in TiDB and not in Knowledge Catalog:

*   The databases of TiDB itself: `INFORMATION_SCHEMA`, `METRICS_SCHEMA`,
    `PERFORMANCE_SCHEMA`, `mysql`, and `sys`. The connector leaves them out with
    everything in them, also if the recipe does not exclude them.
*   Sequences. The extractor does not list them.
*   The definition of a view.
*   Unique keys, indexes, table partitions, column default values, and
    `AUTO_INCREMENT` and `AUTO_RANDOM` attributes. The extractor does not
    report them.
*   Placement policies, TiFlash replicas, and time-to-live settings of tables.
*   Users, roles, and privileges.
*   Table row counts, storage sizes, and column profiling statistics.
*   Query history, usage statistics, and lineage, including which tables a view
    reads.

TiDB has no stored procedures, functions, triggers, or scheduled events.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. For TiDB, this means:

*   Use one entry group and one recipe for each TiDB server. Two recipes with
    the same `platform_instance` value and the same entry group delete each
    other's entries.
*   Change a filter with care. If you change `database`, `database_pattern`,
    `table_pattern`, `view_pattern`, `include_tables`, or `include_views`, the
    import deletes the entries of what is now filtered out.
*   Keep the privileges of the TiDB user. The extractor lists only the databases
    that the user can read; a database that the user can no longer read is
    missing without a warning, and the import deletes its entries.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; 2 MiB
for the `schema` aspect; and 120 KiB for the `source-metadata` and `sql-access`
aspects. The keys of a table count towards the size of its `schema` aspect. If
one object is over a limit, the connector stops the whole run and never shortens
a name. To import the rest, leave the object out with `database_pattern`,
`table_pattern`, or `view_pattern`.

A description is the exception. Knowledge Catalog takes a description of up to
2,000 characters, and a longer table comment does not stop the run: the
connector imports the table without a description and sets
`description_omitted_chars`; see [Properties](#properties).

## Limitations

*   **Password authentication only.** The extractor accepts only user name and
    password authentication for TiDB.
*   **A view whose columns cannot be reflected cannot be imported.** If the
    extractor cannot read the columns of a view, it reports the warning `Unable
    to get schema for a view`, and the run stops. To import the rest, leave the
    view out with `view_pattern`.
*   **A table with a `VECTOR` column stops the run.** The extractor cannot read
    the columns of such a table: it reports the warnings
    `unable to get column information` and `Error processing table` for it, and
    the warnings stop the run. This was seen with TiDB 8.5.1. To import the
    rest, leave the table out with `table_pattern`, for example
    `deny: ['^shop\.embeddings$']`.
*   **The columns of a primary key are in the order of the table.** The
    extractor marks the columns of the primary key and does not report their
    order within the key. For a key such as `PRIMARY KEY (b, a)` on a table
    whose columns are `a, b`, `primaryKey.fields` is `a, b`.
*   **The comment of an `AUTO_RANDOM` column is not imported.** For such a
    column, TiDB writes `/*T![auto_rand] AUTO_RANDOM(5) */` before `COMMENT` in
    `SHOW CREATE TABLE`. The extractor reads column comments from that
    statement and expects only `AUTO_INCREMENT` in that place, so it reports no
    comment and gives no warning. The column is imported without a description.
*   **A filter can remove a foreign key.** If a filter of the recipe leaves
    out a table, every foreign key that refers to it is left out of the tables
    that stay; see [Keys](#keys).
*   **The extractor is marked alpha upstream.** It connects over the MySQL wire
    protocol and reads TiDB through SQLAlchemy's MySQL dialect. The connector
    was tested with TiDB 8.5.1.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
