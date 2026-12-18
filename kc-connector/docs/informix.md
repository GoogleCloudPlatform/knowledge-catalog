# Import metadata from Informix

This page describes how to import the metadata of an Informix database into
Knowledge Catalog with the Knowledge Catalog connector, and how the objects of
the database appear there. An import creates one entry for the server (the
*source instance* of the README), one for the database, one for each owner
schema, and one for each table or view. Each table and view entry has a schema
with its columns and a SQL access aspect; the schema of a table also has its
primary key and its foreign keys. The [README](../README.md) covers what is
common to all sources: the prerequisites for Google Cloud, the flags, and the
checks during a run.

The connector extracts the metadata with the Informix source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source. For what
this dependency means for versions, recipes, output, and network access, see
[Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Make sure that the machine can reach the TLS port of the Informix server,
    its `onsocssl` listener, over TLS. If a private CA signed the server's
    certificate, have the certificate of that CA in a Java truststore file on
    the machine. With `accept_ibm_jdbc_license: true`, the machine also needs
    HTTPS access to `repo1.maven.org` on the first run.
*   Have IBM's proprietary Informix JDBC driver (`com.ibm.informix:jdbc`) and
    `org.mongodb:bson` as JAR files on the machine and list them in
    `driver_jar_paths`, or set `accept_ibm_jdbc_license: true` so that the
    extractor downloads its default versions from Maven Central. The Informix
    extra installs `JPype1` and a bundled Java runtime (`jdk4py`) for the
    driver.
*   Create or choose an Informix user with a password. It needs only the
    `CONNECT` privilege on the database that you want to extract, for example
    `GRANT CONNECT TO kc_reader;`. By default, a user with `CONNECT` can read
    the system catalogs, and the extractor reads only those (`systables`,
    `syscolumns`, `sysxtdtypes`, `sysconstraints`, `sysindexes`,
    `sysreferences`, and `sysviews`). If your database restricts these catalogs,
    grant the user `SELECT` on them. The extractor reads no table rows and
    changes nothing. `CONNECT` alone does not make the user read-only. In a
    database that is not ANSI-compliant, `PUBLIC` gets `SELECT`, `INSERT`,
    `UPDATE`, and `DELETE` on each new table unless `NODEFDAC` was `yes` when
    the table was created, and every user holds what `PUBLIC` holds. To see
    these grants, look for the grantee `public` in `systabauth`.

## Install the connector

Install the connector with the Informix extra in an isolated, ephemeral Python
virtual environment or container, pinned to a signed release tag (replace `TAG`
with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[informix] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template,
    [informix.yaml](../kc_connector/recipes/informix.yaml), to `recipe.yaml`.
    The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/informix.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Put the host and TLS port, the server name, the user name, and the password
    into the environment variables `INFORMIX_HOST_PORT`, `INFORMIX_SERVER`,
    `INFORMIX_USER`, and `INFORMIX_PASSWORD`, where the template reads them. If
    one of them is not set, the run stops before it connects. Do not write a
    password into the recipe.

    ```bash
    export INFORMIX_HOST_PORT='HOST:TLS_PORT'
    export INFORMIX_SERVER='INFORMIXSERVER_NAME'
    export INFORMIX_USER='USER'
    export INFORMIX_PASSWORD='PASSWORD'
    ```

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `host_port` | Required. The host and the TLS port of the server, from `INFORMIX_HOST_PORT`. | `${INFORMIX_HOST_PORT}` |
| `server` | Required. The Informix server name (`INFORMIXSERVER`), from `INFORMIX_SERVER`. | `${INFORMIX_SERVER}` |
| `database` | Required. The one database to extract. | `stores` |
| `extra_props` | JDBC properties, separated by `;`. TLS: `SSLCONNECTION=true` connects with TLS. For a private CA, append `SSL_TRUSTSTORE=/path/to/truststore.jks;SSL_TRUSTSTORE_PASSWORD=${INFORMIX_TRUSTSTORE_PASSWORD}` and put the truststore's password into `INFORMIX_TRUSTSTORE_PASSWORD`. Locale properties, such as `DB_LOCALE=en_US.utf8`, can follow. Remove `SSLCONNECTION=true`, or the whole `extra_props`, only for local testing without TLS, with `INFORMIX_HOST_PORT` on the non-TLS port, usually `9088`. | `"SSLCONNECTION=true"` |
| `driver_jar_paths` | The paths of the `com.ibm.informix:jdbc` and `org.mongodb:bson` JAR files on the machine. Recommended for a machine without internet access. | Commented out |
| `accept_ibm_jdbc_license` | `true` accepts the IBM Informix JDBC license and lets the extractor download both JAR files from Maven Central into `driver_cache_dir`, by default `~/.datahub/jars/informix`. Not used if `driver_jar_paths` is set. | `false` |
| `platform_instance` | Required. A name of your choice for this Informix deployment. Do not use a host name: choose a name that stays the same when hosts change. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `sales-prod` |
| `schema_pattern` | The owners to extract and to leave out, as regular expressions on the owner name (`systables.owner`). | Allows `.*` and denies nothing |
| `table_pattern`, `view_pattern` | The tables and the views to extract and to leave out, as regular expressions on `DATABASE.OWNER.TABLE` and `DATABASE.OWNER.VIEW`, for example `'^stores\.informix\.orders$'`. In double quotes, write `\\.`. Without `view_pattern`, `table_pattern` applies to views too. | Allow `.*` and deny nothing |
| `include_tables`, `include_views` | Whether to extract tables (`tabtype` `T`) and views (`tabtype` `V`). | `true` |
| `include_foreign_keys` | Whether to extract foreign keys, from `sysconstraints` and `sysreferences`. | `true` |

Each pattern is matched from the start of a name and not to its end: `sales`
also matches `sales_old`. End a pattern with `$` to match a whole name.

Keep the settings that the template fixes: `include_row_counts: false`,
`include_view_lineage: false`, and `include_ownership: false`. The recipe must
set all three, because the extractor's default for each is `true`. With other
values, the extractor would write row counts, the lineage of views, and owners,
which the connector does not import, so the connector refuses the recipe. It
also refuses a recipe that sets `domain`, that sets `convert_urns_to_lowercase`,
`profiling.enabled`, or `classification.enabled` to `true`, or that sets
`include_tables`, `include_views`, `include_foreign_keys`, or
`accept_ibm_jdbc_license` to anything other than `true` or `false`.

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

Informix adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts two extractor warnings. It prints each one in a line that
starts with `extractor warning accepted as normal for this source:` and
continues:

*   `Unmapped Informix column type`: a column has an opaque, user-defined, or
    unrecognized Informix type, such as `JSON` or `BSON`. The column is imported
    with `metadataType: OTHER` and its Informix `dataType`.
*   `Composite foreign key columns may be misaligned`: a foreign key has more
    than one column. The connector leaves the key out and counts it in
    `foreign_keys_omitted`; see [Limitations](#limitations).

The connector prints any other warning in a line that starts with
`extractor warning:` and stops the run at step 3 of
[Checks during a run](../README.md#checks-during-a-run), with a last line on
standard error that starts with `refused:`. For example, the extractor reports
`Failed to ingest table` when it cannot read a table or view and leaves it out;
the run stops so that a partial extraction never deletes entries. Fix the cause
that the warning names and run the connector again, or leave the object out with
`schema_pattern`, `table_pattern`, or `view_pattern`.

If no table or view matches the filters, the extractor still writes the
database, so the import file holds the server and database entries and
`--allow-empty` does not apply. In an entry group that holds entries, the
deletion check then stops the run if the import would delete more than
`--max-delete-percent` of them.

### Example output

This example is the complete output of the second command for the database
`stores` with two owners (`informix` and `sales`), two tables, and one view, and
an empty entry group. Names are placeholders.

```text
reading the recipe recipe.yaml
recipe: source informix, platform_instance sales-prod
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
extractor warning accepted as normal for this source: Unmapped Informix column type: Column type has no DataHub mapping; using NullType. (extra_json coltype=40 native=JSON). It means: a column has an opaque, user-defined, or unrecognized Informix type; the column is imported with metadataType OTHER and its Informix dataType kept.
extraction: 39 records for 6 entities, no failure
extractor output not used: 6 x browsePathsV2, 6 x status, 1 x viewProperties
schema fields left out, because Knowledge Catalog rejects their names or takes no more than 10,000 fields in one schema: 1
conversion: 7 entries
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (7 entries)
uploading the import file to gs://BUCKET/informix/sales-prod/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

## Imported entries

The examples are for the table `orders` and the view `active_orders` of the
owner `informix` in the database `stores`, with `platform_instance: sales-prod`.

| Informix object | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Server | `database-instance` | `instance/sales-prod` | `informix:sales-prod` |
| Database | `database-database` | `instance/sales-prod/databases/stores` | `informix:sales-prod.stores` |
| Schema (owner) | `database-schema` | `instance/sales-prod/databases/stores/schemas/informix` | `informix:sales-prod.stores.informix` |
| Table | `database-table` | `instance/sales-prod/databases/stores/schemas/informix/tables/orders` | `informix:sales-prod.stores.informix.orders` |
| View | `database-view` | `instance/sales-prod/databases/stores/schemas/informix/views/active_orders` | `informix:sales-prod.stores.informix.active_orders` |

Informix has no separate schema object: the owner of a table or view
(`systables.owner`) serves as its schema. Table and view entries carry the
`schema` and `sql-access` aspects in addition to `source-metadata`. In
`sql-access`, `dialect` is `Informix`.

*   **Entry ID.** The connector keeps ASCII letters, digits, `.`, `_`, and `-`
    of a database, owner, table, or view name and writes every other character
    as its UTF-8 bytes, each byte as `~` and two uppercase hexadecimal digits:
    `a/b` becomes `a~2Fb`. It never rewrites `platform_instance`.
*   **Fully qualified name.** Tables and views share one form, with no subtype.
    The connector writes a name that contains `.`, `:`, a backtick, or
    whitespace in backticks, and doubles a backtick in the name: `events.v2`
    gives `` informix:sales-prod.stores.sales.`events.v2` ``.
*   **Entry source.** The system is `INFORMIX`. The display name is the name in
    Informix, unchanged; for the server, it is `platform_instance`. The resource
    follows the hierarchy with the project from `--entry-group` and unchanged
    Informix names: `projects/PROJECT/instances/sales-prod` for the server, then
    `databases/stores`, `schemas/informix`, and `tables/orders` or
    `views/active_orders`, as far down as the entry's level. For the table
    `orders`, it is
    `projects/PROJECT/instances/sales-prod/databases/stores/schemas/informix/tables/orders`.

### Find an imported entry

To look up an entry, pass its full resource name,
`projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP/entries/ENTRY_ID`,
to `gcloud dataplex entries lookup`. Add `--view=all` to see the columns and
keys. In the `entry` parameter of the `lookupEntry` API, the resource, the
display name, the entry ID alone, and the fully qualified name return `400`.

### Properties

In Knowledge Catalog, an entry carries its metadata in *aspects*. Every entry
has a `source-metadata` aspect with the system `INFORMIX` and a native type
(`SERVER`, `DATABASE`, `SCHEMA`, `TABLE`, or `VIEW`). Some entries also have
properties in it, as the following table shows. All property values are strings.

| Property | Entry | Value | Present |
| :-- | :-- | :-- | :-- |
| `schema_fields_omitted` | Table, view | The number of columns that the connector left out, with their names if they fit in 4,096 bytes, for example `1 (@internal_tag)`; `0` if none | Always |
| `primary_key_omitted` | Table | `true`: the table has a primary key, and the connector left it out because one of its columns is left out of the schema | Only if the key is left out |
| `foreign_keys_omitted` | Table | The number of foreign keys that the connector left out, with their names if they fit in 4,096 bytes, for example `1 (fk_items_product)` | Only if a foreign key is left out |

The connector writes no properties from the extractor's output. The extractor
has no entity for the server and reports no properties for tables. For a
database or owner, it reports only its identifiers: the platform, instance,
environment, and names. For a view, it reports only the view's definition, which
is not imported.

### Fields and types

The columns of a table or view are in the `schema` aspect of its entry. Each
field has a `dataType` and a Knowledge Catalog type, `metadataType`. The
`dataType` is the Informix type name as the extractor reports it from
`syscolumns` and `sysxtdtypes`; the connector does not rename it.

| In Informix | `dataType` | `metadataType` |
| :-- | :-- | :-- |
| `CHAR`, `VARCHAR`, `NCHAR`, `NVARCHAR`, `LVARCHAR` | `CHAR(N)`, `VARCHAR(N)`, `NCHAR(N)`, `NVARCHAR(N)`, `LVARCHAR(N)`, without `(N)` if `syscolumns.collength` is `0` | `STRING` |
| `TEXT`, `CLOB` | `TEXT`, `CLOB` | `STRING` |
| `SMALLINT`, `INTEGER`, `INT8`, `BIGINT`, `SERIAL`, `SERIAL8`, `BIGSERIAL`, `FLOAT`, `SMALLFLOAT`, `DECIMAL`, `MONEY` | Uppercase name | `NUMBER` |
| `BOOLEAN` | `BOOLEAN` | `BOOLEAN` |
| `BYTE`, `BLOB` | `BYTE`, `BLOB` | `STRING` |
| `DATE` | `DATE` | `DATETIME` |
| `DATETIME` | `DATETIME` | `DATETIME` |
| `INTERVAL` | `INTERVAL` | `DATETIME` |
| `SET`, `MULTISET`, `LIST` | `SET`, `MULTISET`, `LIST` | `OTHER` |
| Named `ROW` (`CREATE ROW TYPE`) | Uppercase `sysxtdtypes` name | `OTHER` |
| `DISTINCT` (`CREATE DISTINCT TYPE`) | Uppercase `sysxtdtypes` name | That of the base type; `OTHER` for a chained `DISTINCT` over an opaque built-in type |
| Opaque or UDT (`JSON`, `BSON`, spatial) | Uppercase `sysxtdtypes` name | `OTHER` |
| Unknown `coltype` code | `UNKNOWN(code)` | `OTHER` |

*   **Mode.** `REQUIRED` when Informix sets the `NOT NULL` bit (`0x100` in
    `syscolumns.coltype`), and `NULLABLE` otherwise. `SET`, `MULTISET`, and
    `LIST` columns are never `REPEATED`, because the extractor does not report
    them as arrays.
*   **Order.** Columns are in the Informix catalog order (`syscolumns.colno`).
*   **Fields that are left out.** Knowledge Catalog rejects a column name that
    contains `@` or `*` or that is empty. The connector leaves these columns
    out, and the columns beyond 10,000 in one table or view. It never renames a
    column: columns are flat, so a dot in a delimited column name, as in
    `col.with.dot`, stays part of the name.

### Keys

The `schema` aspect of a table also holds the keys of the table. A view has
none.

*   **Primary key.** `primaryKey.fields` lists the columns of the primary key in
    the order of the table's columns; see [Limitations](#limitations). A table
    without a primary key has no `primaryKey`.
*   **Foreign keys.** `foreignKeys` has one item for each foreign key: its
    `name`, the entry of the table that it refers to as `referencedTable`, and
    in `fieldMappings` its column with the column that it refers to. A table
    without foreign keys has no `foreignKeys`.

    ```json
    {
      "name": "fk_items_order",
      "referencedTable": "projects/PROJECT_NUMBER/locations/LOCATION/entryGroups/ENTRY_GROUP/entries/instance/sales-prod/databases/stores/schemas/informix/tables/orders",
      "fieldMappings": [{"field": "order_id", "referencedField": "id"}]
    }
    ```

*   **A key is written whole or not at all.** The connector leaves out the
    primary key if one of its columns is left out of the schema, and sets
    `primary_key_omitted`. It leaves out a foreign key, and counts it in
    `foreign_keys_omitted`, if a filter of the recipe leaves out the table that
    the key refers to, or if one of the columns of the key, in either table, is
    left out of the schema. It also leaves out and counts every foreign key with
    more than one column; see [Limitations](#limitations).

*   **Not written.** Whether Informix enforces a key, and the actions of a
    foreign key on delete (`ON DELETE`): the extractor does not report them.

## Metadata that is not imported

The following are in Informix and not in Knowledge Catalog:

*   **Not reported by the extractor:** stored procedures, functions, triggers,
    indexes, fragmentation (partitioning) schemes, unique and check constraints,
    column defaults, synonyms, sequences, external tables, users, roles,
    privileges, table creation times (`systables.created`), and the details of
    column types that [Limitations](#limitations) lists.
*   **Informix's own metadata:** the system catalog tables
    (`systables.tabid < 100`), which the extractor skips.
*   **Outside the recipe:** databases other than the one in the recipe, and
    owners with no selected table or view, which the extractor does not write.
*   **SQL code and lineage, which the connector does not import:** view
    definitions (`sysviews.viewtext`), because the SQL of a view can hold
    literal data values, and view lineage.
*   **Row counts and owners, which the connector does not import:** approximate
    row counts (`systables.nrows`) and owners. An owner is the database account
    that owns a table or view, not a person, and `systables.owner` already names
    each schema.

Informix has no `COMMENT` statement, so no table, view, or column has a
description. The connector refuses a recipe that turns on row counts, view
lineage, or ownership.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. For Informix, this means:

*   Use one entry group and one recipe for each database. Two recipes with the
    same `platform_instance` value and the same entry group delete each other's
    entries, so use a separate `platform_instance` and entry group for each
    database on the same server.
*   Change a filter with care. If you change `schema_pattern`, `table_pattern`,
    or `view_pattern`, or set `include_tables` or `include_views` to `false`,
    the import deletes the entries of what is now filtered out.
*   Keep the Informix user's access. Table privileges do not matter, because the
    extractor reads only the system catalogs. If the user cannot read the
    columns of a table or the definition of a view there, the extractor reports
    a warning, and the run stops.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; 2 MiB
for the `schema` aspect; and 120 KiB for each other aspect (`source-metadata`
and `sql-access`). The keys of a table count towards the size of its `schema`
aspect. If one object is over a limit, the connector stops the whole run and
never shortens a name. To import the rest, leave the object out with
`schema_pattern`, `table_pattern`, or `view_pattern`.

## Limitations

*   **One database per recipe.** The extractor reads only the database that the
    recipe names in `database`.
*   **The columns of a primary key are in the order of the table.** The
    extractor marks the columns of the primary key and does not report their
    order within the key. For a key such as `PRIMARY KEY (b, a)` on a table
    whose columns are `a, b`, `primaryKey.fields` is `a, b`.
*   **Composite foreign keys are left out.** The extractor cannot pair the
    columns of a foreign key with more than one column reliably, so the
    connector leaves out every such key and counts it in `foreign_keys_omitted`.
*   **`DATETIME` and `INTERVAL` columns have no qualifier.**
    `DATETIME YEAR TO SECOND` and `DATETIME HOUR TO MINUTE` both become
    `DATETIME`, so a time of day looks like a timestamp.
*   **`DECIMAL` and `MONEY` columns have no precision or scale.** The extractor
    does not report them.
*   **`VARCHAR` and `NVARCHAR` columns have no reserved minimum space.** The
    extractor reports only the maximum length.
*   **`ROW` columns have no nested fields.** The extractor reports only the name
    of the row type.
*   **`SET`, `MULTISET`, and `LIST` columns have no element type and are not
    `REPEATED`.** The extractor reports only the kind of collection, not an
    array.
*   **Opaque types are `OTHER`.** The extractor does not map opaque and
    user-defined types such as `JSON` and `BSON`; see
    [Fields and types](#fields-and-types).
*   **The extractor reads the SQL of views.** Even with
    `include_view_lineage: false`, it writes the definition of each view
    (`viewProperties`) into its output, and the connector does not import it. If
    the extractor cannot read `sysviews`, its warning stops the run.
*   **The extractor is in alpha.** Its support for Informix has alpha status.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
