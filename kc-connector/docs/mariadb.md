# Import metadata from MariaDB

This page describes how to import the metadata of a MariaDB server into
Knowledge Catalog with the Knowledge Catalog connector, and how the objects of
the server appear there. An import creates one entry for the server (the *source
instance* of the README), one for each database, and one for each table and
view. Each table and view entry has a schema with its columns and a SQL access
aspect; the schema of a table also has its primary key and its foreign keys. The
[README](../README.md) covers what is common to all sources: the prerequisites
for Google Cloud, the flags, and the checks during a run.

The connector extracts the metadata with the MariaDB source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source. For what
this dependency means for versions, recipes, output, and network access, see
[Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Make sure that the machine can reach the port of the MariaDB server, 3306 by
    default, over TLS, and have the certificate of the CA that signed the
    server's certificate in a file on the machine.
*   Create or choose a read-only MariaDB user with a password. Grant it only
    `SELECT` and `SHOW VIEW` on each database that you want to extract, for
    example `GRANT SELECT, SHOW VIEW ON shop.* TO 'kc_reader'@'%';`. The
    extractor lists the databases, tables, views, and columns, and reads the
    comments of tables and columns. It reads no table rows and changes nothing.

## Install the connector

Install the connector with the MariaDB extra in an isolated, ephemeral Python
virtual environment or container, pinned to a signed release tag (replace `TAG`
with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[mariadb] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template,
    [mariadb.yaml](../kc_connector/recipes/mariadb.yaml), to `recipe.yaml`. The
    template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/mariadb.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Put the host name, the user name, and the password into the environment
    variables `MARIADB_HOST`, `MARIADB_USER`, and `MARIADB_PASSWORD`, where the
    template reads them. If one of them is not set, the run stops before it
    connects. Do not write a password into the recipe.

    ```bash
    export MARIADB_HOST=HOST
    export MARIADB_USER=USER
    export MARIADB_PASSWORD='PASSWORD'
    ```

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `host_port` | The host and the port of the server. The host comes from `MARIADB_HOST`. | `${MARIADB_HOST}:3306` |
| `options.connect_args` | TLS: `ca` is the path of the CA certificate file. The extractor checks the server's certificate, and the host name in `MARIADB_HOST` must match it. Remove the `options` block only for local testing without TLS. | `ssl` with `ca: /path/to/ca.pem`, marked `CHANGE` |
| `platform_instance` | Required. A name of your choice for the MariaDB server. Do not use a host name: choose a name that stays the same when hosts change. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `shop-prod` |
| `database_pattern` | The databases to extract and to leave out, as regular expressions on the database name. The template matches them with case (`ignoreCase: false`). | Allows `.*` and denies MariaDB's own databases: `^information_schema$`, `^mysql$`, `^performance_schema$`, and `^sys$` |
| `table_pattern`, `view_pattern` | The tables and the views to extract and to leave out, as regular expressions on `DATABASE.TABLE` and `DATABASE.VIEW`, for example `'^shop\.orders$'`. In double quotes, write `\\.`. | Allow `.*` and deny nothing |

Each pattern is matched from the start of a name and not to its end: `shop` also
matches `shop_old`. End a pattern with `$` to match a whole name.

Keep the settings that the template fixes: `include_stored_procedures: false`,
`include_view_lineage: false`, and `include_usage_statistics` (`false` or left
out). The recipe must set `include_stored_procedures` and
`include_view_lineage`, because the extractor's default for both is `true`. With
other values, the extractor would write stored procedures with their code and
the lineage and SQL of views, which the connector cannot import, or read the
server's query history, so the connector refuses the recipe.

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

MariaDB adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts no extractor warning for MariaDB: each one says that the
extractor did not read something, such as a table or view, or its columns. The
connector prints each warning in a line that starts with `extractor warning:`
and stops the run at step 3 of
[Checks during a run](../README.md#checks-during-a-run), with a last line on
standard error that starts with `refused:`; the next paragraph describes the one
exception. A common cause is a missing `SHOW VIEW` privilege: without it, the
extractor leaves out each view with a warning. Fix the cause that the warning
names and run the connector again, or leave the object out with
`database_pattern`, `table_pattern`, or `view_pattern`.

The extractor reports the warning `No metadata was produced by the source` when
it finds nothing. If the extractor wrote no records, this warning does not stop
the run at this step. The connector prints it in a line that starts with
`extractor warning left to a later check:`. The check for an empty result then
decides whether the run continues; see `--allow-empty` in
[Run the connector](../README.md#run-the-connector).

### Example output

This example is the complete output of the second command for a server with
three databases, ten tables, and one view, and an empty entry group. Names are
placeholders. The line that starts with `Queries will not be generated` is the
extractor's own.

```text
reading the recipe recipe.yaml
recipe: source mariadb, platform_instance shop-prod
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
Queries will not be generated, as neither lineage nor query usage statistics are enabled
extraction: 71 records for 14 entities, no failure
extractor output not used: 14 x browsePathsV2, 14 x status, 1 x viewProperties
schema fields left out, because Knowledge Catalog rejects their names or takes no more than 10,000 fields in one schema: 1
descriptions left out, because Knowledge Catalog takes no more than 2,000 characters: 1
conversion: 15 entries
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (15 entries)
uploading the import file to gs://BUCKET/mariadb/shop-prod/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

## Imported entries

The examples are for the table `orders` and the view `open_orders` in the
database `shop`, with `platform_instance: shop-prod`.

| MariaDB | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Server | `database-instance` | `instance/shop-prod` | `mariadb:shop-prod` |
| Database | `database-database` | `instance/shop-prod/databases/shop` | `mariadb:shop-prod.shop` |
| Table | `database-table` | `instance/shop-prod/databases/shop/tables/orders` | `mariadb:shop-prod.shop.orders` |
| View | `database-view` | `instance/shop-prod/databases/shop/views/open_orders` | `mariadb:shop-prod.shop.open_orders` |

MariaDB is a two-tier source with no schema level between a database and its
tables or views, so entry IDs, resources, and fully qualified names omit the
schema segment. Tables and views share one fully qualified name form without a
subtype. Table and view entries carry the `schema` and `sql-access` aspects in
addition to `source-metadata`. In `sql-access`, `dialect` is `MariaDB`.

*   **Entry ID.** The connector keeps ASCII letters, digits, `.`, `_`, and `-`
    of a database, table, or view name and writes every other character as its
    UTF-8 bytes, each byte as `~` and two uppercase hexadecimal digits: `a/b`
    becomes `a~2Fb`. It never rewrites `platform_instance`.
*   **Fully qualified name.** The connector writes a name that contains `.`,
    `:`, a backtick, or whitespace in backticks, and doubles a backtick in the
    name: `events.v2` gives ``mariadb:shop-prod.shop.`events.v2` ``.
*   **Entry source.** The system is `MARIADB`. The display name is the name in
    MariaDB, unchanged; for the server, it is `platform_instance`. The resource
    follows the hierarchy with the project from `--entry-group` and unchanged
    MariaDB names: `projects/PROJECT/instances/shop-prod` for the server,
    `projects/PROJECT/instances/shop-prod/databases/shop` for a database,
    `projects/PROJECT/instances/shop-prod/databases/shop/tables/orders` for a
    table, and
    `projects/PROJECT/instances/shop-prod/databases/shop/views/open_orders` for
    a view.

### Properties

In Knowledge Catalog, an entry carries its metadata in *aspects*. Every entry
has a `source-metadata` aspect with the system `MARIADB` and a native type
(`SERVER`, `DATABASE`, `TABLE`, or `VIEW`). Some entries also have properties in
it, as the following table shows. All property values are strings.

| Property | Entry | Value | Present |
| :-- | :-- | :-- | :-- |
| `schema_fields_omitted` | Table, view | The number of columns that the connector left out (see [Fields and types](#fields-and-types)), with their names if they fit in 4,096 bytes, for example `1 (price@eur)`; `0` if none | Always |
| `primary_key_omitted` | Table | `true`: the table has a primary key, and the connector left it out because one of its columns is left out of the schema (see [Keys](#keys)) | Only if the key is left out |
| `foreign_keys_omitted` | Table | The number of foreign keys that the connector left out (see [Keys](#keys)), with their names if every key is named and they fit in 4,096 bytes, for example `1 (fk_items_product)` | Only if a foreign key is left out |
| `description_omitted_chars` | Table | The length of the table's comment | If the comment is over 2,000 characters and is therefore left out |

The connector writes no properties from the extractor's output. The extractor
has no entity for the server and reports no properties for tables. For a
database, it reports only its identifiers: the platform, instance, environment,
and name. For a view, it reports `is_view`, which the entry type already says,
and the view's definition, which is not imported.

### Fields and types

The columns of a table or view are in the `schema` aspect of its entry. Each
field has a `dataType` and a Knowledge Catalog type, `metadataType`. The
`dataType` is the SQL type string as the extractor reports it from SQLAlchemy's
MySQL dialect; the connector does not rename it. The `metadataType` follows from
the extractor's type class for the column, except for `BIT` and `YEAR`, where it
follows from the `dataType`.

| In MariaDB | `dataType` | `metadataType` |
| :-- | :-- | :-- |
| `TINYINT`, `SMALLINT`, `MEDIUMINT`, `INT`, `BIGINT` | `TINYINT(4)`, `SMALLINT(6)`, `MEDIUMINT(9)`, `INTEGER(11)`, `BIGINT(20)` | `NUMBER` |
| `BOOLEAN` (stored as `TINYINT(1)`) | `TINYINT(1)` | `NUMBER` |
| `DECIMAL`, `NUMERIC`, `FLOAT`, `DOUBLE`, `REAL` | `DECIMAL(12, 4)`, `DECIMAL(6, 0)`, `FLOAT`, `DOUBLE` | `NUMBER` |
| `BIT` | `BIT(1)`, `BIT(64)` | `NUMBER` |
| `CHAR`, `VARCHAR`, `TINYTEXT`, `TEXT`, `MEDIUMTEXT`, `LONGTEXT` | `CHAR(3)`, `VARCHAR(255)`, `TINYTEXT`, `TEXT`, `MEDIUMTEXT`, `LONGTEXT` | `STRING` |
| `JSON` (stored as `LONGTEXT` with a `json_valid` check) | `LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin` | `STRING` |
| `ENUM`, `SET` | `ENUM('a','b')`, `SET('x','y')` | `STRING` |
| `UUID` | `UUID` | `STRING` |
| `BINARY`, `VARBINARY`, `TINYBLOB`, `BLOB`, `MEDIUMBLOB`, `LONGBLOB` | `BINARY(16)`, `VARBINARY(64)`, `TINYBLOB`, `BLOB`, `MEDIUMBLOB`, `LONGBLOB` | `STRING` |
| `DATE`, `TIME`, `DATETIME`, `TIMESTAMP`, `YEAR` | `DATE`, `TIME(3)`, `DATETIME(6)`, `TIMESTAMP(6)`, `YEAR(4)` | `DATETIME` |
| `GEOMETRY`, `POINT`, `LINESTRING`, `POLYGON` | `BLOB`, from the extractor's placeholder types | `OTHER` |
| `MULTIPOINT`, `MULTILINESTRING`, `MULTIPOLYGON`, `GEOMETRYCOLLECTION`, and other types that the extractor does not recognize, such as `INET4` and `INET6`; for `VECTOR`, see [Limitations](#limitations) | `null` | `OTHER` |

*   **Mode.** `REQUIRED` when the extractor reports the column as not nullable,
    and `NULLABLE` otherwise. The extractor reports every column of a view as
    nullable, so all columns of a view are `NULLABLE`.
*   **Order.** Columns are in the order in which the extractor lists them.
*   **Fields that are left out.** Knowledge Catalog rejects a field path that
    contains `@` or `*` or that has an empty part. The connector leaves these
    fields out, and the fields beyond 10,000 in one table or view. It never
    renames a field.

### Keys

The `schema` aspect of a table also holds the keys of the table. A view has
none.

*   **Primary key.** `primaryKey.fields` lists the columns of the primary key,
    in the order of the columns in the table (see [Limitations](#limitations)).
    A table without a primary key has no `primaryKey`.
*   **Foreign keys.** `foreignKeys` has one item for each foreign key: its
    `name` (if the extractor reports one), the entry resource name of the table
    that it refers to as `referencedTable`, and in `fieldMappings` each column
    with the column that it refers to, in the order of the key. Cross-database
    foreign keys are included when the referenced table is in the same import. A
    table without foreign keys has no `foreignKeys`.

    ```json
    {
      "name": "fk_items_order",
      "referencedTable": "projects/PROJECT_NUMBER/locations/LOCATION/entryGroups/ENTRY_GROUP/entries/instance/shop-prod/databases/shop/tables/orders",
      "fieldMappings": [{"field": "order_id", "referencedField": "id"}]
    }
    ```

*   **A key is written whole or not at all.** The connector leaves out the
    primary key if one of its columns is left out of the schema, and sets
    `primary_key_omitted`. It leaves out a foreign key, and counts it in
    `foreign_keys_omitted`, if the referenced table is not imported in this run,
    because a recipe filter leaves it out or the MariaDB user cannot read it, or
    if a column of the key, in either table, is left out of the schema.

*   **Not written.** Whether MariaDB enforces a key, and the actions of a
    foreign key on update and on delete (`ON UPDATE`, `ON DELETE`): the
    extractor does not report them.

## Metadata that is not imported

The following are in MariaDB and not in Knowledge Catalog:

*   **Not reported by the extractor:** database comments, stored functions,
    triggers, scheduled events, sequences, unique keys, check constraints,
    non-key indexes, partition definitions, database-level properties, users,
    roles, privileges, and table creation and update times.
*   **MariaDB's own databases:** `information_schema`, `mysql`,
    `performance_schema`, and `sys`, with everything in them. The connector
    leaves them out even if the recipe's filters let the extractor read them,
    and prints how many entities it left out in a line that starts with
    `left out by a rule of the profile:`.
*   **SQL code and lineage, which the connector does not import:** stored
    procedures, which the extractor would write with their code as jobs, view
    definitions, view lineage, and query-based lineage.
*   **Usage and profiling statistics:** usage statistics read the server's query
    history, and profiling reads the rows of every table.

The connector refuses a recipe that turns on stored procedures, lineage, usage
statistics, or profiling.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. For MariaDB, this means:

*   Use one entry group and one recipe for each server. Two recipes with the
    same `platform_instance` value and the same entry group delete each other's
    entries.
*   Change a filter with care. If you change `database_pattern`,
    `table_pattern`, or `view_pattern`, the import deletes the entries of what
    is now filtered out.
*   Keep the MariaDB user's privileges. MariaDB shows a user only the databases,
    tables, and views on which the user has a privilege. An object that the user
    cannot see is missing from the import without a warning, and the import
    deletes its entry if an earlier import created it.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; 2 MiB
for the `schema` aspect; and 120 KiB for each other aspect (`source-metadata`
and `sql-access`). The keys of a table count towards the size of its `schema`
aspect. If one object is over a limit, the connector stops the whole run and
never shortens a name. To import the rest, leave the object out with
`database_pattern`, `table_pattern`, or `view_pattern`.

## Limitations

*   **The columns of a primary key are in the order of the table.** The
    extractor marks the columns of the primary key and does not report their
    order within the key. For a key such as `PRIMARY KEY (sku, warehouse)` on a
    table whose columns are `warehouse, sku`, `primaryKey.fields` is
    `warehouse, sku`.
*   **A table with a `VECTOR` column stops the run.** SQLAlchemy's MySQL dialect
    does not know the type `VECTOR` of MariaDB 11.7 and later, so the extractor
    cannot read such a table. It reports warnings for the table and leaves it
    out, and the warnings stop the run. To import the rest, leave the table out
    with `table_pattern`, for example `deny: ['^shop\.embeddings$']`.
*   **Spatial columns show the type `BLOB` or `null`.** The extractor does not
    map spatial types; see [Fields and types](#fields-and-types).
*   **Extracting `sys` can stop the run.** The extractor leaves out, with a
    warning, each view of `sys` that calls a stored function on which the user
    has no `EXECUTE` privilege.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
