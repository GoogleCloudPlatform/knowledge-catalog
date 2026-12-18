# Import metadata from TimescaleDB

This page describes how to import the metadata of one database of a TimescaleDB
server into Knowledge Catalog with the Knowledge Catalog connector, and how the
objects of the database appear there. An import creates one entry for the server
(the *source instance* of the README), one for the database, one for each
schema, one for each table or hypertable, and one for each view, materialized
view, or continuous aggregate. Each table and view entry has a schema with its
columns and a SQL access aspect; the schema of a table or hypertable also has
its primary key and its foreign keys. The [README](../README.md) covers what is
common to all sources: the prerequisites for Google Cloud, the flags, and the
checks during a run.

The connector extracts the metadata with the TimescaleDB source of the
open-source DataHub ingestion library, which this page calls the extractor. The
settings under `source.config` in the recipe are the settings of that source.
For what this dependency means for versions, recipes, output, and network
access, see [Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Create or choose a PostgreSQL role that can log in, connect to the database
    that you want to extract, and use its schemas. The role needs no `SELECT`
    privilege on the tables:

    ```sql
    CREATE ROLE kc_reader LOGIN PASSWORD 'PASSWORD';
    GRANT CONNECT ON DATABASE metrics TO kc_reader;
    GRANT USAGE ON SCHEMA public, analytics TO kc_reader;
    ```

    The extractor lists the schemas, tables, and views of the database, reads
    their columns and comments and the definitions of the views, and reads the
    views of the `timescaledb_information` schema, which every role can read by
    default. It reads no rows.
*   Have the CA certificate for your TimescaleDB server ready on the machine
    running the connector so TLS connections can verify the server certificate
    and hostname (`sslmode: verify-full` is enabled by default in the recipe
    template via `options.connect_args`).

## Install the connector

Install the connector with the TimescaleDB extra in an isolated, ephemeral
Python virtual environment or container, pinned to a signed release tag (replace
`TAG` with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[timescaledb] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template,
    [timescaledb.yaml](../kc_connector/recipes/timescaledb.yaml), to
    `recipe.yaml`. The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/timescaledb.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Put the host, user name, and password into the environment variables
    `TIMESCALEDB_HOST`, `TIMESCALEDB_USERNAME`, and `TIMESCALEDB_PASSWORD`,
    where the template reads them. Do not write a password into the recipe.

    ```bash
    export TIMESCALEDB_HOST='timescaledb.example.com'
    export TIMESCALEDB_USERNAME='kc_reader'
    export TIMESCALEDB_PASSWORD='PASSWORD'
    ```

    In the recipe, point `options.connect_args.sslrootcert` to your server's CA
    certificate file (`sslmode: verify-full`). Remove the `options` block only
    for local testing without TLS.

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `host_port` | Host and port of the PostgreSQL server that runs TimescaleDB, reading the host from `TIMESCALEDB_HOST`. PostgreSQL listens on port 5432 by default. | `${TIMESCALEDB_HOST}:5432` |
| `options.connect_args` | TLS settings passed to the PostgreSQL driver (`sslmode: verify-full` and `sslrootcert` pointing to the CA certificate). Remove `options` only for local testing without TLS. | `sslmode: verify-full`, `sslrootcert: /path/to/ca.crt` |
| `platform_instance` | Required. A name of your choice for the TimescaleDB server. Do not use a host name: choose a name that stays the same when hosts change. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `telemetry-prod` |
| `database` | The one database to extract. See [Limitations](#limitations). | `metrics` |
| `schema_pattern.deny` | The schemas to leave out, as regular expressions. The template lists the schemas of TimescaleDB and PostgreSQL themselves. | `^information_schema$`, `^_timescaledb_.*$`, `^timescaledb_information$`, `^timescaledb_experimental$`, `^toolkit_experimental$` |
| `table_pattern.deny` | The tables to leave out, as regular expressions on `DATABASE.SCHEMA.TABLE`, for example `'^metrics\.public\.tmp_.*$'`. In double quotes, write `\\.`. | Empty |
| `view_pattern.deny` | The views to leave out, as regular expressions on `DATABASE.SCHEMA.VIEW` | Empty |
| `include_tables`, `include_views` | Whether to extract tables and views | `true` |

If you change `platform_instance` after an import, the connector stops, because
the entry group holds the entries of the earlier name.

The connector stops on a recipe that does not set `include_view_lineage`,
`include_stored_procedures`, `tag_hypertables`, and `tag_continuous_aggregates`
to `false`, because the extractor switches them on by default. It also stops on
a recipe that switches on `include_background_jobs`, `include_query_lineage`,
`include_usage_statistics`, `profiling`, `classification`, or
`convert_urns_to_lowercase`, that switches off `emit_timescaledb_metadata`, or
that sets `domain`. With these settings, the extractor reads rows or the query
history, writes metadata that the connector does not import, or leaves out the
properties of hypertables and continuous aggregates.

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

TimescaleDB adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts no extractor warning for TimescaleDB: any warning stops
the run, except the one that the next paragraph describes. In particular, the
warnings with which the extractor says that it could not read the views of the
`timescaledb_information` schema stop the run, because hypertables and
continuous aggregates would then be imported as plain tables and views.

The extractor reports the warning `No metadata was produced by the source` when
it finds nothing. If the extractor wrote no records, this warning does not stop
the run at this step. The connector prints it in a line that starts with
`extractor warning left to a later check:`. The check for an empty result then
decides whether the run continues; see `--allow-empty` in
[Run the connector](../README.md#run-the-connector).

### Example output

This example is the complete output of the second command for a database with
two schemas, three tables, two hypertables, two views, one materialized view,
and one continuous aggregate, and an empty entry group. Names are placeholders.
The line that starts with `Queries will not be generated` is the extractor's
own. The extractor writes the kind of a hypertable and of a continuous aggregate
twice, which the line about repeated aspects reports.

```text
reading the recipe recipe.yaml
recipe: source timescaledb, platform_instance telemetry-prod
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
Queries will not be generated, as neither lineage nor query usage statistics are enabled
extraction: 69 records for 12 entities, no failure
extractor output not used: 12 x browsePathsV2, 12 x status, 4 x viewProperties
the extractor repeated 3 aspects; the last one of each was used
schema fields left out, because Knowledge Catalog rejects their names or takes no more than 10,000 fields in one schema: 1
conversion: 13 entries
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (13 entries)
uploading the import file to gs://BUCKET/timescaledb/telemetry-prod/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

## Imported entries

The examples are for the database `metrics` and the schema `public`, with
`platform_instance: telemetry-prod`.

| TimescaleDB object | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Server | `database-instance` | `instance/telemetry-prod` | `timescaledb:telemetry-prod` |
| Database | `database-database` | `instance/telemetry-prod/databases/metrics` | `timescaledb:telemetry-prod.metrics` |
| Schema | `database-schema` | `instance/telemetry-prod/databases/metrics/schemas/public` | `timescaledb:telemetry-prod.metrics.public` |
| Table | `database-table` | `instance/telemetry-prod/databases/metrics/schemas/public/tables/devices` | `timescaledb:telemetry-prod.metrics.public.devices` |
| Hypertable | `database-table` | `instance/telemetry-prod/databases/metrics/schemas/public/tables/readings` | `timescaledb:telemetry-prod.metrics.public.readings` |
| View or materialized view | `database-view` | `instance/telemetry-prod/databases/metrics/schemas/public/views/active_devices` | `timescaledb:telemetry-prod.metrics.public.active_devices` |
| Continuous aggregate | `database-view` | `instance/telemetry-prod/databases/metrics/schemas/public/views/hourly_readings` | `timescaledb:telemetry-prod.metrics.public.hourly_readings` |

A hypertable is imported as a `database-table` entry, and a materialized view or
continuous aggregate is imported as a `database-view` entry. Tables and views
share one fully qualified name form without a subtype. Table and view entries
carry the `schema` and `sql-access` aspects, with `sql-access.dialect` set to
`TimescaleDB`.

*   **Entry ID.** The connector keeps ASCII letters, digits, `.`, `_`, and `-`
    of a database, schema, table, or view name and writes every other character
    as its UTF-8 bytes, each byte as `~` and two uppercase hexadecimal digits:
    `a/b` becomes `a~2Fb`. It never rewrites `platform_instance`.
*   **Fully qualified name.** The connector writes a name that contains `.`,
    `:`, a backtick, or whitespace in backticks, and doubles a backtick in the
    name: `events.v2` gives
    ``timescaledb:telemetry-prod.metrics.public.`events.v2` ``.
*   **Entry source.** The system is `TIMESCALEDB`. The display name is the name
    in TimescaleDB, unchanged; for the server, it is `platform_instance`. The
    resource follows the hierarchy with the project from `--entry-group` and
    unchanged TimescaleDB names, for example
    `projects/PROJECT/instances/telemetry-prod/databases/metrics/schemas/public/tables/readings`.
    The description is the comment of the table, view, or continuous aggregate,
    if it has one of up to 2,000 characters. The connector leaves a longer
    comment out and sets `description_omitted_chars`; see
    [Properties](#properties).

### Properties

In Knowledge Catalog, an entry carries its metadata in *aspects*. Every entry
has a `source-metadata` aspect with the system `TIMESCALEDB`, a native type, and
properties. The native type is `SERVER` for the server, `DATABASE` for a
database, `SCHEMA` for a schema, `TABLE` for a regular table, `HYPERTABLE` for a
hypertable, `VIEW` for a view or materialized view, and `CONTINUOUS_AGGREGATE`
for a continuous aggregate. All property values are strings. A server entry, a
database entry, and a schema entry have no properties.

| Property | Entry | Value | Present |
| :-- | :-- | :-- | :-- |
| `schema_fields_omitted` | Table, hypertable, view, continuous aggregate | The number of columns that the connector left out, with their names if they fit in 4,096 bytes, for example `1 (user@domain)`; `0` if none | Always |
| `primary_key_omitted` | Table, hypertable | `true`: the table has a primary key, and the connector left it out because one of its columns is left out of the schema | Only if the key is left out |
| `foreign_keys_omitted` | Table, hypertable | The number of foreign keys that the connector left out, with their names if they fit in 4,096 bytes, for example `1 (readings_device_id_fkey)` | Only if a foreign key is left out |
| `description_omitted_chars` | Table, hypertable, view, continuous aggregate | The length of the object's comment in UTF-16 code units, for example `2010`. The connector left the comment out, because Knowledge Catalog takes a description of up to 2,000 | Only if the comment is left out |
| `num_dimensions` | Hypertable | The number of partitioning dimensions | If the extractor reports it |
| `dimension_N_column_name`, `dimension_N_column_type`, `dimension_N_time_interval` | Hypertable | For dimension `N`, from 0: the partitioning column, its type, for example `timestamp with time zone`, and the chunk interval, for example `1 day`. A dimension that is not partitioned by time has no interval. | If the extractor reports it |
| `compression_enabled` | Hypertable, continuous aggregate | `true` or `false` | If the extractor reports it |
| `retention_drop_after` | Hypertable | The age after which the retention policy drops chunks, for example `90 days` | If the hypertable has a retention policy that the role can see |
| `materialized_only` | Continuous aggregate | `true` if queries read only the materialized data, `false` if they also read the newest rows of the hypertable | If the extractor reports it |
| `source_hypertable` | Continuous aggregate | Schema and name of the hypertable that the continuous aggregate reads, for example `public.readings` | If the extractor reports it |
| `refresh_schedule_interval`, `refresh_start_offset`, `refresh_end_offset` | Continuous aggregate | The schedule and the window of the refresh policy | If the extractor reports them; see [Limitations](#limitations) |

### Fields and types

The columns of a table, hypertable, view, materialized view, or continuous
aggregate are in the `schema` aspect of its entry. Each field has a `dataType`
and a Knowledge Catalog type, `metadataType`. The `dataType` is the SQL type
string that the extractor's SQLAlchemy PostgreSQL dialect produces for the
column; the connector does not rename it.

| In TimescaleDB (PostgreSQL) | `dataType` (examples) | `metadataType` |
| :-- | :-- | :-- |
| `smallint`, `integer`, `bigint`, `numeric`, `decimal`, `real`, `double precision`, `money` | `SMALLINT`, `INTEGER`, `BIGINT`, `NUMERIC(10, 2)`, `REAL`, `DOUBLE PRECISION`, `MONEY` | `NUMBER` |
| `boolean` | `BOOLEAN` | `BOOLEAN` |
| `character`, `character varying`, `text`, `citext`, `uuid`, `inet`, `cidr`, `macaddr`, `oid`, `xml`, `ltree` | `VARCHAR(32)`, `CHAR(8)`, `TEXT`, `UUID`, `INET`, `CIDR`, `MACADDR`, `OID`, `XML`, `LTREE` | `STRING` |
| Range and multirange types (`int4range`, `int8range`, `numrange`, `daterange`, `tsrange`, `tstzrange`, `*multirange`) | `INT4RANGE`, `TSTZRANGE`, `INT4MULTIRANGE` | `STRING` |
| `bytea`, `bit`, `bit varying`, `regclass`, `tsvector` | `BYTEA`, `BIT`, `REGCLASS`, `TSVECTOR` | `BYTES` |
| `json`, `jsonb` | `JSON`, `JSONB` | `OTHER` |
| Geometric types (`point`, `line`, `lseg`, `box`, `path`, `polygon`, `circle`) and PostGIS types (`geometry`, `geography`, `raster`) | `POINT`, `POLYGON`, `GEOMETRY`, `GEOGRAPHY`, `RASTER` | `BYTES` |
| `date` | `DATE` | `DATETIME` |
| `timestamp without time zone`, `timestamp with time zone` | `TIMESTAMP WITHOUT TIME ZONE`, `TIMESTAMP WITH TIME ZONE` | `TIMESTAMP` |
| `time without time zone`, `time with time zone` | `TIME WITHOUT TIME ZONE`, `TIME WITH TIME ZONE` | `DATETIME` |
| `interval` | `INTERVAL` | `OTHER` |
| `enum` | Enum type name, for example `device_status` | `STRING` |
| Array types | `INTEGER[]`, `TEXT[]` | `OTHER`, with the mode `REPEATED` |
| A type that SQLAlchemy does not recognize | `null` | `OTHER` |

The rows for `money`, `citext`, `cidr`, `oid`, `xml`, `ltree`, the range types,
`bit`, `regclass`, `tsvector`, the PostGIS types, and `time with time zone`
follow the extractor's code and were not recorded from a database. The type of
an `hstore` or a `pgvector` column was not recorded either; the connector gives
it the `metadataType` of the type class that the extractor reports, or `OTHER`.

*   **Mode.** `REQUIRED` for a column that is `NOT NULL` and `NULLABLE` for a
    nullable column. An array column is `REPEATED`, whether or not it is
    nullable. The extractor reports every column of a view, a materialized view,
    and a continuous aggregate as nullable.
*   **Description.** The comment of the column.
*   **Order.** Columns are in the order in which the extractor lists them.
*   **Fields that are left out.** Knowledge Catalog rejects a field path that
    contains `@` or `*` or that has an empty part. The connector leaves these
    fields out, and the fields beyond 10,000 in one table or view, and counts
    them in `schema_fields_omitted`. It never renames a field.

### Keys

The `schema` aspect of a table or hypertable also holds its keys. A view, a
materialized view, and a continuous aggregate have none.

*   **Primary key.** `primaryKey.fields` lists the columns of the primary key. A
    table without a primary key has no `primaryKey`.
*   **Foreign keys.** `foreignKeys` has one item for each foreign key: its
    `name`, the entry of the table that it refers to as `referencedTable`, and
    in `fieldMappings` each column with the column that it refers to, in the
    order of the key. A table without foreign keys has no `foreignKeys`.

    ```json
    {
      "name": "readings_device_id_fkey",
      "referencedTable": "projects/PROJECT_NUMBER/locations/LOCATION/entryGroups/ENTRY_GROUP/entries/instance/telemetry-prod/databases/metrics/schemas/public/tables/devices",
      "fieldMappings": [{"field": "device_id", "referencedField": "device_id"}]
    }
    ```

*   **A key is written whole or not at all.** The connector leaves out the
    primary key if one of its columns is left out of the schema, and sets
    `primary_key_omitted`. It leaves out a foreign key, and counts it in
    `foreign_keys_omitted`, in these cases:

    *   The table that the key refers to is not imported in this run, for
        example because a filter of the recipe leaves it out.
    *   One of the columns of the key, in either table, is left out of the
        schema.

*   **Not written.** Whether a key is enforced, and the actions of a foreign key
    on update and on delete: the extractor does not report them.

## Metadata that is not imported

The following are in TimescaleDB and not in Knowledge Catalog:

*   Every database but the one that the recipe names; see
    [Limitations](#limitations).
*   The schemas of TimescaleDB and PostgreSQL themselves: `_timescaledb_cache`,
    `_timescaledb_catalog`, `_timescaledb_config`, `_timescaledb_debug`,
    `_timescaledb_functions`, `_timescaledb_internal`,
    `timescaledb_information`, `timescaledb_experimental`,
    `toolkit_experimental`, `information_schema`, `pg_catalog`, and `pg_toast`.
    The connector leaves them out with everything in them, also if the recipe
    does not exclude them. `_timescaledb_internal` holds the chunks of the
    hypertables and the materialized data of the continuous aggregates.
*   The comment of a database and the comment of a schema. The extractor does
    not read them.
*   The number of chunks of a hypertable, which changes as rows arrive, and the
    compression policy of a hypertable, such as the age after which chunks are
    compressed and the columns to segment and order by.
*   The definition of a view, a materialized view, or a continuous aggregate.
*   Stored procedures, which the extractor writes by default, and TimescaleDB
    background jobs (continuous aggregate refresh, retention, compression, and
    reorder policies) and their execution history. The recipe switches both off.
*   Functions, triggers, indexes, sequences, column default values, and check
    and unique constraints. The extractor does not report them.
*   Table, row, and column profiling statistics, query history, usage
    statistics, and table or column lineage, including which tables a view
    reads.
*   Users, roles, permissions, owners, tags, domains, and creation and update
    times.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. For TimescaleDB, this means:

*   Use one entry group, one recipe, and one `platform_instance` value for each
    database. Two recipes with the same entry group delete each other's entries.
*   Change a filter with care. If you change `database`, `schema_pattern`,
    `table_pattern`, `view_pattern`, `include_tables`, or `include_views`, the
    import deletes the entries of what is now filtered out.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name;
2 MiB for the `schema` aspect; and 120 KiB for the `source-metadata` and
`sql-access` aspects. The keys of a table count towards the size of its
`schema` aspect. If one object is over a limit, the connector stops the whole
run and never shortens a name. To import the rest, leave the object out with
`schema_pattern`, `table_pattern`, or `view_pattern`.

A description is the exception. Knowledge Catalog takes a description of up to
2,000 characters, and a longer table, view, or continuous aggregate comment
does not stop the run: the connector imports the entry without a description
and sets `description_omitted_chars`; see [Properties](#properties).

## Limitations

*   **One database for each run.** The extractor looks for the TimescaleDB
    extension once in a run, in the first database that it reads, and takes the
    answer for every other database. If the first database is without the
    extension, the hypertables and continuous aggregates of the others appear as
    plain tables and views, without a warning. The connector therefore stops a
    run that reads more than one database. Set `database` in the recipe, and use
    one recipe, one entry group, and one `platform_instance` value for each
    database.
*   **Hypertables and continuous aggregates require access to TimescaleDB
    catalog views.** The extractor checks `pg_extension` for `timescaledb` and
    queries the `timescaledb_information` schema. If the extension is not
    present in the database, the extractor skips TimescaleDB-specific metadata
    without a warning, and hypertables appear as regular tables and continuous
    aggregates as regular views. If the `timescaledb_information` schema is
    missing or the role lacks permission to read `pg_extension` or
    `timescaledb_information`, the extractor reports a warning, and the run
    stops.
*   **The refresh policy of a continuous aggregate can be missing.** With
    TimescaleDB 2.32.2, the extractor does not find the refresh policy of a
    continuous aggregate, so the entry has no `refresh_schedule_interval`,
    `refresh_start_offset`, or `refresh_end_offset`, without a warning.
*   **Policies of another owner can be missing.** The
    `timescaledb_information.jobs` view shows a role only the policies of the
    roles that it is a member of. If the role of the recipe cannot see the
    retention policy of a hypertable, the entry has no `retention_drop_after`,
    without a warning.
*   **Materialized views and regular views look the same.** The extractor lists
    PostgreSQL materialized views alongside regular views and marks both as
    views, so a materialized view that is not a continuous aggregate has the
    native type `VIEW`.
*   **The columns of a primary key are in the order of the table.** The
    extractor marks the columns of the primary key and does not report their
    order within the key. For a key such as `PRIMARY KEY (b, a)` on a table
    whose columns are `a, b`, `primaryKey.fields` is `a, b`.
*   **A filter can remove a foreign key.** If a filter of the recipe leaves out
    a table, every foreign key that refers to it is left out of the tables that
    stay; see [Keys](#keys).
*   **Unrecognized column types report `null`.** When SQLAlchemy cannot map a
    PostgreSQL or extension column type, it reflects the column as `NullType`,
    so the extractor reports `dataType` as `null` and `metadataType` is `OTHER`.
*   **The extractor is marked alpha upstream.** It reads TimescaleDB through
    SQLAlchemy's PostgreSQL dialect. The connector was tested with TimescaleDB
    2.32.2 on PostgreSQL 16.16.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
