# Import metadata from Vertica

This page describes how to import the metadata of a Vertica database into
Knowledge Catalog with the Knowledge Catalog connector, and how the objects of
the database appear there. An import creates one entry for the server (the
*source instance* of the README), one for the database, one for each schema, and
one for each table or view. Each table and view entry has a schema with its
columns and a SQL access aspect; the schema of a table also has its primary key.
The [README](../README.md) covers what is common to all sources: the
prerequisites for Google Cloud, the flags, and the checks during a run.

The connector extracts the metadata with the Vertica source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source. For what
this dependency means for versions, recipes, output, and network access, see
[Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Make sure that the machine can reach the port of the Vertica server, usually
    5433, over TLS, and have the certificate of the CA that signed the server's
    certificate in a file on the machine.
*   Create or choose a read-only Vertica user with a password. Grant it:
    *   `USAGE` on each schema to extract and `SELECT` on the tables and views
        (Vertica filters `v_catalog.tables`, `v_catalog.views`,
        `v_catalog.columns`, and `v_catalog.view_columns` by table/view
        privileges for non-superusers; the extractor never reads table rows).
    *   The `SYSMONITOR` role (or read access to `v_catalog.shards`,
        `v_catalog.storage_locations`, `v_catalog.subclusters`,
        `v_monitor.disk_storage`, `v_catalog.projections`,
        `v_catalog.user_functions`, and `v_catalog.user_libraries`) so the
        extractor's database and schema property queries succeed without
        permission warnings. Standard reflection also queries
        `v_catalog.schemata`, `v_catalog.primary_keys`,
        `v_catalog.constraint_columns`, and `v_catalog.comments`.

## Install the connector

Install the connector with the Vertica extra. For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
pip install 'kc-connector[vertica]'
```

The extra installs `sqlalchemy-vertica-python` and `vertica-python`.

## Configure the recipe

1.  Copy the recipe template, [vertica.yaml](../kc_connector/recipes/vertica.yaml),
    to `recipe.yaml`. The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/vertica.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Put the host name and port, the user name, and the password into the
    environment variables `VERTICA_HOST`, `VERTICA_USER`, and
    `VERTICA_PASSWORD`, where the template reads them. If one of them is not
    set, the run stops before it connects. Do not write a password into the
    recipe.

    ```bash
    export VERTICA_HOST=HOST:5433
    export VERTICA_USER=USER
    export VERTICA_PASSWORD='PASSWORD'
    ```

The following table describes the settings that you are most likely to change:

<!-- mdformat off(one row per line) -->

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `host_port` | The host and the port of the server, from `VERTICA_HOST`. | `${VERTICA_HOST}` |
| `scheme` | The SQLAlchemy scheme of the driver (`vertica+vertica_python`). | `vertica+vertica_python` |
| `database` | Single database to extract. Optional in the extractor (if omitted, Vertica connects to the user's default database); setting it explicitly is recommended so each recipe targets one named database. | `analytics` |
| `options.connect_args` | TLS: `tlsmode: verify-full` verifies the server certificate and hostname against `tls_cafile`. `tls_cafile` is required under `verify-full` in `vertica-python` 1.4.0 (even for a public CA, point it to the system CA bundle such as `/etc/ssl/certs/ca-certificates.crt`) because `vertica-python` does not load default system certificates automatically. Set `tlsmode: disable` (and remove `tls_cafile`) only for local testing without TLS. | `tlsmode: verify-full` and `tls_cafile: /path/to/vertica-ca.pem`, marked `CHANGE` |
| `platform_instance` | Required. A name of your choice for the database. Do not use a host name: choose a name that stays the same when hosts change. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `analytics-prod` |
| `schema_pattern` | The schemas to extract and to leave out, as regular expressions on the schema name, matched with case (`ignoreCase: false`). | Allows `.*` and denies `^v_catalog$`, `^v_func$`, `^v_internal$`, `^v_monitor$`, `^v_temp_schema$`, and `^v_txtindex$` |
| `table_pattern`, `view_pattern` | The tables and the views to extract and to leave out, as regular expressions on `DATABASE.SCHEMA.TABLE` and `DATABASE.SCHEMA.VIEW` that ignore case, for example `'^analytics\.sales\.orders$'`. In double quotes, write `\\.`. Without `view_pattern`, views follow `table_pattern`. | Allow `.*` and deny nothing |
| `include_tables`, `include_views` | Whether to extract the tables and the views. | `true`, `true` |

<!-- mdformat on -->

Each pattern is matched from the start of a name and not to its end: `sales`
also matches `sales_old`. End a pattern with `$` to match a whole name.

Keep the settings that the template fixes: `include_projections: false`,
`include_models: false`, `include_view_lineage: false`,
`include_projection_lineage: false`, and `profiling.enabled` and
`classification.enabled` (`false` or left out). The recipe must set
`include_projections`, `include_models`, `include_view_lineage`, and
`include_projection_lineage` to `false`, because the extractor's default for all
four is `true`. With other values, the extractor would emit projections, ML
models, or view/projection lineage that the connector cannot import, or read
table rows, so the connector refuses the recipe. Likewise, it refuses
`convert_urns_to_lowercase` or `stateful_ingestion.enabled` set to `true`, and
any `domain`. It also refuses a value of these settings, or of `include_tables`
and `include_views`, that is not a YAML boolean. It checks all of this before it
connects.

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

Vertica adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts no extractor warning for Vertica: each one says that the
extractor did not read something, such as a table or view, or its columns (for
example, a table with a complex type such as `ARRAY` or `GEOGRAPHY` that
`sqlalchemy-vertica-python` cannot reflect). The connector prints each warning
in a line that starts with `extractor warning:` and stops the run at step 3 of
[Checks during a run](../README.md#checks-during-a-run), with a last line on
standard error that starts with `refused:`. Fix the cause that the warning names
and run the connector again, or leave the object out with `schema_pattern`,
`table_pattern`, or `view_pattern`.

The extractor reports the warning `No metadata was produced by the source` when
it finds nothing. If the extractor wrote no records, this warning does not stop
the run at this step. The connector prints it in a line that starts with
`extractor warning left to a later check:`. The check for an empty result then
decides whether the run continues; see `--allow-empty` in
[Run the connector](../README.md#run-the-connector).

### Example output

This example is the complete output of the second command for the database
`valumart` with four schemas (`valumart_external_reference`,
`valumart_mkt_reporting`, `valumart_reference`, and `zz_edge`), three tables,
and two views, and an empty entry group. Names are placeholders.

```text
reading the recipe recipe.yaml
recipe: source vertica, platform_instance valumart-vertica
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
extraction: 98 records for 10 entities, no failure
extractor output not used: 10 x browsePathsV2, 5 x ownership, 10 x status, 2 x viewProperties
conversion: 11 entries
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (11 entries)
uploading the import file to gs://BUCKET/vertica/valumart-vertica/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

## Imported entries

The examples are for the table `store_sales` and the view `stg_customer` in the
schema `sales` of the database `analytics`, with
`platform_instance: analytics-prod`.

<!-- mdformat off(one row per line) -->

| Vertica object | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Server | `database-instance` | `instance/analytics-prod` | `vertica:analytics-prod` |
| Database | `database-database` | `instance/analytics-prod/databases/analytics` | `vertica:analytics-prod.analytics` |
| Schema | `database-schema` | `instance/analytics-prod/databases/analytics/schemas/sales` | `vertica:analytics-prod.analytics.sales` |
| Table | `database-table` | `instance/analytics-prod/databases/analytics/schemas/sales/tables/store_sales` | `vertica:analytics-prod.analytics.sales.store_sales` |
| View | `database-view` | `instance/analytics-prod/databases/analytics/schemas/sales/views/stg_customer` | `vertica:analytics-prod.analytics.sales.stg_customer` |

<!-- mdformat on -->

Table and view entries carry the `schema` and `sql-access` aspects in addition
to `source-metadata`. In `sql-access`, `dialect` is `Vertica`.

*   **Entry ID.** The connector keeps ASCII letters, digits, `.`, `_`, and `-`
    of a database, schema, table, or view name and writes every other character
    as its UTF-8 bytes, each byte as `~` and two uppercase hexadecimal digits:
    `a/b` becomes `a~2Fb`. It never rewrites `platform_instance`.
*   **Fully qualified name.** Tables and views share one form, with no subtype.
    The connector writes a name that contains `.`, `:`, a backtick, or
    whitespace in backticks, and doubles a backtick in the name: `sales.v2`
    gives ``vertica:analytics-prod.analytics.sales.`sales.v2` ``.
*   **Entry source.** The system is `VERTICA`. The display name is the name in
    Vertica; for the server, it is `platform_instance`. The resource follows the
    hierarchy with the project from `--entry-group`:
    `projects/PROJECT/instances/analytics-prod` for the server, then
    `databases/analytics`, `schemas/sales`, and `tables/store_sales` or
    `views/stg_customer`, as far down as the entry's level. The names in it are
    kept as they are.

### Find an imported entry

To look up an entry, pass its full resource name,
`projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP/entries/ENTRY_ID`,
to `gcloud dataplex entries lookup`. Add `--view=all` to see the columns and
keys.

### Properties

In Knowledge Catalog, an entry carries its metadata in *aspects*. Every entry
has a `source-metadata` aspect with the system `VERTICA` and a native type
(`SERVER`, `DATABASE`, `SCHEMA`, `TABLE`, or `VIEW`). Some entries also have
properties in it, as the following table shows. All property values are strings.

<!-- mdformat off(one row per line) -->

| Property | Entry | Value | Present |
| :-- | :-- | :-- | :-- |
| `schema_fields_omitted` | Table, view | The number of columns that the connector left out, with their names if they fit in 4,096 bytes, for example `2 (price*usd, email@home)`; `0` if none | Always |
| `primary_key_omitted` | Table | `true`: the table has a primary key, and the connector left it out because one of its columns is left out of the schema | Only if the key is left out |
| `description_omitted_chars` | Database, schema, table, view | The length of the entry's description in UTF-16 code units; column descriptions are not checked | If the description is over 2,000 code units and is therefore left out |

<!-- mdformat on -->

### Fields and types

The columns of a table or view are in the `schema` aspect of its entry. Each
field has a `dataType` and a Knowledge Catalog type, `metadataType`. The
`dataType` is the SQL type name as the extractor reports it from
`sqlalchemy-vertica-python`; the connector does not rename it. The
`metadataType` matches the managed Cloud SQL and AlloyDB connectors.

<!-- mdformat off(one row per line) -->

| In Vertica | `dataType` | `metadataType` |
| :-- | :-- | :-- |
| `TINYINT`, `SMALLINT`, `INT`, `INT8`, `INTEGER`, `BIGINT`, `DECIMAL`, `MONEY`, `NUMBER`, `NUMERIC`, `REAL`, `FLOAT`, `FLOAT8`, `DOUBLE` | `INTEGER`, `NUMERIC(p, s)`, `FLOAT` | `NUMBER` |
| `BOOLEAN` | `BOOLEAN` | `BOOLEAN` |
| `CHAR`, `VARCHAR`, `VARCHAR2`, `LONG VARCHAR`, `TEXT`, `UUID` | `CHAR(n)`, `VARCHAR(n)` | `STRING` |
| `BINARY`, `VARBINARY`, `LONG VARBINARY`, `BYTEA`, `RAW` | `BINARY(n)`, `VARBINARY(n)`, `BLOB`, `BYTEA` | `STRING` |
| `DATE`, `TIME`, `TIMETZ`, `TIME WITH TIMEZONE`, `DATETIME`, `SMALLDATETIME`, `TIMESTAMP`, `TIMESTAMPTZ`, `TIMESTAMP WITH TIMEZONE`, `INTERVAL` | `DATE`, `TIME`, `DATETIME`, `TIMESTAMP`, `TIMESTAMP WITH TIME ZONE`, `INTERVAL` | `DATETIME` |

<!-- mdformat on -->

*   **Mode.** `REQUIRED` for columns that Vertica reports as not nullable, and
    `NULLABLE` otherwise. View columns are reported as `NULLABLE`.
*   **Order.** Columns are in the order in which the extractor lists them.
*   **Descriptions.** Table comments from `v_catalog.comments` become the
    descriptions of table entries.
*   **Fields that are left out.** Knowledge Catalog rejects a column name that
    contains `@` or `*` or that is empty. The connector leaves these columns
    out, and the columns beyond 10,000 in one table or view. It never renames a
    column.

### Keys

The `schema` aspect of a table also holds its primary key (`primaryKey.fields`),
in the order of the columns in the table. A view has no keys. If one of the
primary key's columns is left out of the schema, the connector omits
`primaryKey` and sets `primary_key_omitted: "true"`.

## Metadata that is not imported

The following are in Vertica and not in Knowledge Catalog:

*   **Vertica's own metadata:** the built-in system schemas `v_catalog`,
    `v_func`, `v_internal`, `v_monitor`, `v_temp_schema`, and `v_txtindex`, with
    everything in them. The connector leaves them out, matching exact case, even
    if the recipe's filters let the extractor read them.
*   **Projections and ML models:** projections and in-database ML models are not
    imported by the database category; the recipe must keep
    `include_projections: false` and `include_models: false`.
*   **Foreign keys, column comments, view comments, and schema comments:**
    `sqlalchemy-vertica-python` returns an empty foreign-key list and queries
    `v_catalog.comments` only for `object_type = 'TABLE'`.
*   **SQL code and lineage:** view definitions, view lineage, and projection
    lineage.
*   **Ownership, tags, storage sizes, and row counts:** ownership aspects
    emitted by the extractor are discarded; profiling and classification are
    refused.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. Use one entry group and one recipe for each Vertica database,
and change `schema_pattern`, `table_pattern`, or `view_pattern` with care.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; 2 MiB
for the `schema` aspect; and 120 KiB for each other aspect (`source-metadata`
and `sql-access`). If one object is over a limit, the connector stops the whole
run and never shortens a name.

## Limitations

*   **Tables with complex or geospatial types fail reflection in the upstream
    dialect.** `sqlalchemy-vertica-python` raises a `KeyError` on column types
    outside its `ischema_names` map (including `ARRAY`, `ROW`, `SET`,
    `GEOMETRY`, and `GEOGRAPHY`). The extractor logs a warning and emits an
    empty column list, which causes the connector to stop the run. Exclude such
    tables with `table_pattern.deny` until upstream adds support.
*   **Foreign keys are not reflected.** `sqlalchemy-vertica-python`'s
    `get_foreign_keys` returns an empty list, so table entries contain primary
    keys only.
*   **Column, view, and schema comments are not extracted.**
    `sqlalchemy-vertica-python` reflects comments from `v_catalog.comments` for
    tables (`object_type = 'TABLE'`) only.
*   **The columns of a primary key are in the order of the table.** The
    extractor marks the columns of the primary key and does not report their
    order within the key.
*   **The extractor reads the SQL of views.** Even with
    `include_view_lineage: false`, it writes the SQL of each view into
    `viewProperties` and the `view_definition` property in `.extractor.json`.
    The connector discards both.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
