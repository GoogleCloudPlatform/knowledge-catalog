# Import metadata from Teradata

This page describes how to import the metadata of a Teradata Vantage or Teradata
Database system into Knowledge Catalog with the Knowledge Catalog connector, and
how the objects of the system appear there. An import creates one entry for the
Teradata system (the *source instance* of the README), one for each database,
and one for each table and view. Each table and view entry has a schema with its
columns and a SQL access aspect; the schema of a table also has its primary key.
The [README](../README.md) covers what is common to all sources: the
prerequisites for Google Cloud, the flags, and the checks during a run.

The connector extracts the metadata with the Teradata source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source. For what
this dependency means for versions, recipes, output, and network access, see
[Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Create or choose a Teradata user with read-only metadata privileges on the
    data dictionary views and the databases that you want to extract:

    ```sql
    CREATE USER kc_reader FROM DBC AS PERM = 0, PASSWORD = 'PASSWORD';
    GRANT SELECT ON DBC.DatabasesV TO kc_reader;
    GRANT SELECT ON DBC.TablesV TO kc_reader;
    GRANT SELECT ON DBC.ColumnsV TO kc_reader;
    GRANT SELECT ON DBC.IndicesV TO kc_reader;
    GRANT SELECT ON DBC.All_RI_ChildrenV TO kc_reader;
    GRANT SHOW ON sales TO kc_reader;
    ```

    The extractor lists the databases, tables, and views from `DBC` views and
    reflects view columns with `HELP COLUMN`. `GRANT SHOW` provides metadata
    visibility without granting row-level `SELECT` access on tables (if a view
    in your environment requires `SELECT` for `HELP COLUMN`, grant `SELECT`
    narrowly on that view only). The extractor reads no table rows.

## Install the connector

Install the connector with the Teradata extra. For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
pip install 'kc-connector[teradata]'
```

## Configure the recipe

1.  Copy the recipe template, [teradata.yaml](../kc_connector/recipes/teradata.yaml),
    to `recipe.yaml`. The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/teradata.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Put the host, user name, and password into the environment variables
    `TERADATA_HOST`, `TERADATA_USERNAME`, and `TERADATA_PASSWORD`, where the
    template reads them. Do not write a password into the recipe.

    ```bash
    export TERADATA_HOST='teradata.example.com'
    export TERADATA_USERNAME='kc_reader'
    export TERADATA_PASSWORD='PASSWORD'
    ```

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `host_port` | Host and `dbs_port` (non-TLS port, default `1025`) of the Teradata system. When `sslmode: verify-full` is active, `teradatasqlalchemy` connects over HTTPS/TLS on `https_port` (default `443`, configurable in `options.connect_args`). | `${TERADATA_HOST}:1025` |
| `options.connect_args` | Active TLS settings (`sslmode: verify-full`, `sslca`, `encryptdata: true`). Point `sslca` to your server's CA PEM bundle, and set `https_port` if TLS uses a port other than `443`. For local non-TLS dev instances only, set `sslmode: disable` and remove `sslca` (omitting `sslmode` falls back to `PREFER`). | `sslmode: verify-full`, `sslca: /path/to/teradata-ca.pem`, `encryptdata: true` |
| `platform_instance` | Required. A name of your choice for the Teradata system. Do not use a host name: choose a name that stays the same when hosts change. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `warehouse-prod` |
| `database_pattern.allow` | The databases to extract, as regular expressions | `^sales$` |
| `database_pattern.deny` | The databases to leave out. The template lists common Teradata system databases. | `^DBC$`, `^Sys_Calendar$`, `^SystemFe$`, `^SysAdmin$`, ... |
| `table_pattern.deny` | The tables to leave out, as regular expressions on `DATABASE.TABLE`, for example `'^sales\.tmp_.*$'`. In double quotes, write `\\.`. | Empty |
| `view_pattern.deny` | The views to leave out, as regular expressions on `DATABASE.VIEW` | Empty |
| `include_tables`, `include_views` | Whether to extract tables and views | `true` |

If you change `platform_instance` after an import, the connector stops, because
the entry group holds the entries of the earlier name.

The connector stops on a recipe that does not set `include_view_lineage` to
`false`, or that switches on `include_view_column_lineage`,
`include_table_lineage`, `include_historical_lineage`,
`include_usage_statistics`, `extract_ownership`, `profiling`, `classification`,
or `convert_urns_to_lowercase`, or that sets `domain`. With these settings, the
extractor reads table rows or the DBQL query log, or writes metadata that the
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

Teradata adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts no extractor warning for Teradata: any warning stops the
run, except the one that the next paragraph describes. In particular, the
warnings `View processing error` and `Error processing table` stop the run; see
[Limitations](#limitations).

The extractor reports the warning `No metadata was produced by the source` when
it finds nothing. If the extractor wrote no records, this warning does not stop
the run at this step. The connector prints it in a line that starts with
`extractor warning left to a later check:`. The check for an empty result then
decides whether the run continues; see `--allow-empty` in
[Run the connector](../README.md#run-the-connector).

### Example output

This example is the complete output of the second command for a Teradata system
with two databases, twelve tables, and five views, and an empty entry group.
Names are placeholders. The line that starts with `Queries will not be
generated` is the extractor's own.

```text
reading the recipe recipe.yaml
recipe: source teradata, platform_instance warehouse-prod
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
Queries will not be generated, as neither lineage nor query usage statistics are enabled
extraction: 109 records for 19 entities, no failure
extractor output not used: 19 x browsePathsV2, 19 x status, 5 x viewProperties
conversion: 20 entries
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (20 entries)
uploading the import file to gs://BUCKET/teradata/warehouse-prod/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

## Imported entries

The examples are for the table `store_sales` and the view
`v_store_sales_by_item` in the database `sales`, with
`platform_instance: warehouse-prod`.

| Teradata object | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| System | `database-instance` | `instance/warehouse-prod` | `teradata:warehouse-prod` |
| Database | `database-database` | `instance/warehouse-prod/databases/sales` | `teradata:warehouse-prod.sales` |
| Table | `database-table` | `instance/warehouse-prod/databases/sales/tables/store_sales` | `teradata:warehouse-prod.sales.store_sales` |
| View | `database-view` | `instance/warehouse-prod/databases/sales/views/v_store_sales_by_item` | `teradata:warehouse-prod.sales.v_store_sales_by_item` |

Teradata is a two-tier database with no schema level between a database and its
tables or views. That is why table and view entry IDs have no `schemas/`
segment. Tables and views share one fully qualified name form without a subtype;
their entry type and entry ID tell them apart.

*   **Entry ID.** The connector keeps ASCII letters, digits, `.`, `_`, and `-`
    of a database, table, or view name and writes every other character as its
    UTF-8 bytes, each byte as `~` and two uppercase hexadecimal digits:
    `café_ventes` becomes `caf~C3~A9_ventes`. It never rewrites
    `platform_instance`.
*   **Fully qualified name.** The connector writes a name that contains `.`,
    `:`, a backtick, or whitespace in backticks, and doubles a backtick in the
    name: `events.v2` gives ``teradata:warehouse-prod.sales.`events.v2` ``.
*   **Entry source.** The system is `TERADATA`. The display name is the name in
    Teradata, unchanged; for the system, it is `platform_instance`. The resource
    follows the hierarchy with the project from `--entry-group` and unchanged
    Teradata names, for example
    `projects/PROJECT/instances/warehouse-prod/databases/sales/tables/store_sales`.
    The description is the `COMMENT` of the table or view, if it has one of up
    to 2,000 characters. The connector leaves a longer comment out and sets
    `description_omitted_chars`; see [Properties](#properties).

### Properties

In Knowledge Catalog, an entry carries its metadata in *aspects*. Every entry
has a `source-metadata` aspect with the system `TERADATA`, a native type
(`SERVER`, `DATABASE`, `TABLE`, or `VIEW`), and properties. All property values
are strings. Table and view entries also carry the `sql-access` aspect with
`dialect` set to `Teradata`. A system entry and a database entry have no
properties.

| Property | Entry | Value | Present |
| :-- | :-- | :-- | :-- |
| `schema_fields_omitted` | Table, view | The number of columns that the connector left out, with their names if they fit in 4,096 bytes, for example `1 (user@domain)`; `0` if none | Always |
| `primary_key_omitted` | Table | `true`: the table has a primary key, and the connector left it out because one of its columns is left out of the schema | Only if the key is left out |
| `foreign_keys_omitted` | Table | The number of foreign keys that the connector left out, with their names if they fit in 4,096 bytes | Only if a foreign key is left out |
| `description_omitted_chars` | Table, view | The length of the comment in UTF-16 code units, for example `2010`. The connector left the comment out, because Knowledge Catalog takes a description of up to 2,000 | Only if the comment is left out |

### Fields and types

The columns of a table or view are in the `schema` aspect of its entry. Each
field has a `dataType` and a Knowledge Catalog type, `metadataType`. The
`dataType` is the native SQL type as the extractor reports it from
`teradatasqlalchemy`; the connector does not rename it.

| In Teradata | `dataType` | `metadataType` |
| :-- | :-- | :-- |
| Integer types (`BYTEINT`, `SMALLINT`, `INTEGER`, `BIGINT`) | `BYTEINT`, `SMALLINT`, `INTEGER`, `BIGINT` | `NUMBER` |
| Fixed- and floating-point numbers (`DECIMAL`, `NUMERIC`, `NUMBER`, `FLOAT`, `REAL`, `DOUBLE PRECISION`) | `DECIMAL(p, s)`, `NUMBER`, `NUMBER(p, s)`, `FLOAT` | `NUMBER` |
| Character strings and CLOBs (`CHAR`, `VARCHAR`, `CLOB`) | `CHAR(n) CHAR SET ...`, `VARCHAR(n) CHAR SET ...`, `CLOB(n) CHAR SET ...` | `STRING` |
| Binary strings and BLOBs (`BYTE`, `VARBYTE`, `BLOB`) | `BYTE(n)`, `VARBYTE(n)`, `BLOB(n)` | `BYTES` |
| `DATE` | `DATE` | `DATETIME` |
| `TIME`, `TIME WITH TIME ZONE` | `TIME(n)`, `TIME(n) WITH TIME ZONE` | `DATETIME` |
| `TIMESTAMP`, `TIMESTAMP WITH TIME ZONE` | `TIMESTAMP(n)`, `TIMESTAMP(n) WITH TIME ZONE` | `TIMESTAMP` |
| `PERIOD(DATE)`, `PERIOD(TIME)`, `PERIOD(TIMESTAMP)` | `PERIOD(...) FORMAT '...'` | `RANGE` |
| `INTERVAL` types | `INTERVAL YEAR(2) TO MONTH`, `INTERVAL DAY(2) TO SECOND(6)`, ... | `OTHER` |
| `JSON` | `JSON(n) INLINE LENGTH ... CHARACTER SET ...` | `STRUCT`, without nested fields |
| `XML` | `XML(n) INLINE LENGTH ...` | `STRING` |
| Spatial types (`ST_GEOMETRY`, `GEOMETRY`, `MBR`, `MBB`) | `ST_GEOMETRY(n) INLINE LENGTH ...`, `MBR`, `MBB` | `GEOSPATIAL` |
| A type that the extractor does not recognize | The type name as the extractor reports it | `OTHER` |

*   **Mode.** `REQUIRED` for a `NOT NULL` column, and `NULLABLE` for a nullable
    column.
*   **Description.** The `COMMENT` of the column on a table. View columns have
    no descriptions unless populated in `DBC.ColumnsV`.
*   **Order.** Columns are in the order in which the extractor lists them, which
    is the order of the columns in the table or view.
*   **Fields that are left out.** Knowledge Catalog rejects a field name that
    contains `@` or `*` or is empty. The connector leaves these columns out, and
    columns beyond 10,000 in one table or view, and counts them in
    `schema_fields_omitted`. It never renames a column.

### Keys

The `schema` aspect of a table also holds the primary key of the table. A view
has none.

*   **Primary key.** `primaryKey.fields` lists the columns of the primary key.
    A table without a primary key has no `primaryKey`.
*   **A key is written whole or not at all.** The connector leaves out the
    primary key if one of its columns is left out of the schema, and sets
    `primary_key_omitted`.
*   **Foreign keys.** See [Limitations](#limitations) for the extractor's
    behavior on tables with foreign key constraints.

## Metadata that is not imported

The following are in Teradata and not in Knowledge Catalog:

*   Teradata system databases (`DBC`, `Sys_Calendar`, `SystemFe`, `SysAdmin`,
    `SYSLIB`, `SYSUDTLIB`, `TD_SYSFNLIB`, `TD_SYSGPL`, `TD_SYSXML`, `SQLJ`,
    `Crashdumps`, `LockLogShredder`, `dbcmngr`, `tdwm`, and other internal
    Teradata databases). The connector leaves them out with everything in them,
    also if the recipe does not exclude them.
*   The definition (SQL text) of a view.
*   Primary indexes (UPI, NUPI, NoPI), secondary indexes, join indexes, hash
    indexes, and table partitioning (`PARTITION BY RANGE_N`/`CASE_N`). The
    extractor does not report physical layout metadata.
*   Macros, stored procedures, user-defined functions, user-defined types, and
    triggers.
*   Column default values, multi-value compression, and `IDENTITY` attributes.
*   Users, roles, profiles, and privileges.
*   Table row counts, perm/spool space sizes, and column profiling statistics.
*   DBQL query history, usage statistics, and table/view lineage.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. For Teradata, this means:

*   Use one entry group and one recipe for each Teradata system. Two recipes
    with the same `platform_instance` value and the same entry group delete each
    other's entries.
*   Change a filter with care. If you change `database`, `database_pattern`,
    `table_pattern`, `view_pattern`, `include_tables`, or `include_views`, the
    import deletes the entries of what is now filtered out.
*   Keep the privileges of the Teradata user. The extractor lists only the
    databases and objects that the user can read; a database that the user can
    no longer read is missing without a warning, and the import deletes its
    entries.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; 2 MiB
for the `schema` aspect; and 120 KiB for the `source-metadata` and `sql-access`
aspects. The keys of a table count towards the size of its `schema` aspect. If
one object is over a limit, the connector stops the whole run and never shortens
a name. To import the rest, leave the object out with `database_pattern`,
`table_pattern`, or `view_pattern`.

A description is the exception. Knowledge Catalog takes a description of up to
2,000 characters, and a longer table or view comment does not stop the run: the
connector imports the object without a description and sets
`description_omitted_chars`; see [Properties](#properties).

## Limitations

*   **Tables with foreign key constraints fail in the extractor.** In the pinned
    extractor version (`teradatasqlalchemy`), reflecting a table that defines a
    standard or soft (`WITH NO CHECK OPTION`) foreign key raises
    `TypeError: unhashable type: 'dict'` and reports the warning
    `Error processing table`, which stops the run. To import the rest, exclude
    affected tables with `table_pattern.deny`.
*   **A broken view stops the run.** If a view references a dropped or
    inaccessible underlying object, the extractor fails `HELP COLUMN` and
    reports the warning `View processing error`, which stops the run. To import
    the rest, exclude the view with `view_pattern.deny`.
*   **The columns of a primary key are in the order of the table.** The
    extractor marks the columns of the primary key and does not report their
    order within the key.
*   **Physical layout is not imported.** Teradata primary indexes (UPI/NUPI/NoPI)
    and `PARTITION BY` clauses are not reported by the extractor.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
