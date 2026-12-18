# Import metadata from Cassandra

This page describes how to import the metadata of a Cassandra cluster into
Knowledge Catalog with the Knowledge Catalog connector, and how the objects of
the cluster appear there. An import creates one entry for the cluster (the
*source instance* of the README), one for each keyspace, one for each table, and
one for each materialized view. The [README](../README.md) covers what is common
to all sources: the prerequisites for Google Cloud, the flags, and the checks
during a run.

The connector extracts the metadata with the Cassandra source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source. For what
this dependency means for versions, recipes, output, and network access, see
[Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   **Use Python 3.11 or 3.12.** The extractor's `cassandra` extra requires
    `numpy<2` (`numpy==1.26.4`), which ships prebuilt wheels only for Python
    3.11 and 3.12. Installing `kc-connector[cassandra]` on Python 3.13 or later
    falls back to building `numpy` 1.26.4 from source, which is unsupported on
    Python 3.13+ and commonly fails.
*   Create or choose a dedicated read-only Cassandra login role with no grants
    on user keyspaces or tables. Restricting the role requires an enforcing
    authorizer such as `CassandraAuthorizer`; under Cassandra's default
    `AllowAllAuthorizer`, any login role can read and modify all keyspaces. The
    extractor reads only metadata tables in `system_schema` (`keyspaces`,
    `tables`, `views`, and `columns`). Because the connector requires profiling
    to stay off, the extractor never scans user table rows and never writes to
    Cassandra. On Apache Cassandra 4.1 with `PasswordAuthenticator` and
    `CassandraAuthorizer` (the only version and authorizer tested live), a login
    role with no grants already reads `system_schema` and extracts all metadata,
    and adding `GRANT SELECT ON KEYSPACE system_schema TO ROLE_NAME` produces
    the same result without granting read access to user tables. Apache
    Cassandra 3.x and 5.x documentation describes the same default read access
    on `system_schema` for authenticated roles, though 3.x, 5.x, and other
    authorizers or Cassandra-compatible distributions have not been tested live;
    run `GRANT SELECT ON KEYSPACE system_schema TO ROLE_NAME` if your cluster
    uses a custom authorizer or distribution that restricts `system_schema` by
    default.

## Install the connector

Install the connector with the Cassandra extra in an isolated, ephemeral Python
3.11 or 3.12 virtual environment or container, pinned to a signed release tag
(replace `TAG` with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3.12 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[cassandra] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template,
    [cassandra.yaml](../kc_connector/recipes/cassandra.yaml), to `recipe.yaml`.
    The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/cassandra.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Export the host name or IP address of one node in the cluster and the
    read-only credentials in the environment variables that the template reads.
    If `CASSANDRA_HOST`, `CASSANDRA_USER`, or `CASSANDRA_PASSWORD` is unset, the
    connector stops before it connects. Do not write a password into the recipe.
    Remove `username` and `password` from the recipe only for local testing
    without authentication (clusters without authentication have not been tested
    live).

    ```bash
    export CASSANDRA_HOST='HOST'
    export CASSANDRA_USER='USER'
    export CASSANDRA_PASSWORD='PASSWORD'
    ```

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `contact_point` | Hostname or IP address of one node in the cluster, without port | `${CASSANDRA_HOST}` |
| `port` | Native transport (CQL) port of the cluster | `9042` |
| `username`, `password` | Read-only Cassandra role credentials. Remove both only for local testing without authentication. | `${CASSANDRA_USER}`, `${CASSANDRA_PASSWORD}` |
| `ssl_ca_certs`, `ssl_version` | CA certificate file path and TLS version. Remove both only for local testing without TLS. Note: TLS settings have not been tested against a live Cassandra cluster. | `/path/to/ca.pem`, `TLS_CLIENT` |
| `ssl_certfile`, `ssl_keyfile` | Optional client certificate and key paths for mutual TLS. | Commented out |
| `platform_instance` | Required. A name of your choice for the Cassandra cluster. Do not use a host name: choose a name that stays the same when hosts change. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `shop-prod` |
| `keyspace_pattern.allow`, `keyspace_pattern.deny` | Keyspaces to include or exclude, as regular expressions, for example `^shop$`. Add distribution-specific system keyspaces to `deny` if your cluster has any. | `.*`, empty |
| `table_pattern.allow`, `table_pattern.deny` | Tables and materialized views to include or exclude, as regular expressions on `KEYSPACE.NAME`, for example `'^shop\.orders$'` (in double quotes, write `\\.`). Applies to both tables and materialized views. | `.*`, empty |
| `profiling.enabled` | Must stay `false` (or unset). The connector refuses a recipe that enables profiling because profiling scans table rows and reads data values. | `false` |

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

Cassandra adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts no extractor warning as normal for Cassandra. With
profiling disabled, warnings from the Cassandra extractor mark a failed
`system_schema` query, an empty column list, or an `extensions` value that is
not valid UTF-8, so any warning stops the run before upload. The one exception
is `No metadata was produced by the source` when the extractor wrote no records:
the connector logs it as `extractor warning left to a later check:` and leaves
it to the empty-result check; pass `--allow-empty` together with `--output` to
continue (see [Run the connector](../README.md#run-the-connector)).

### Example output

This example shows the standard output of the second command for a cluster with
three keyspaces, nine tables, and two materialized views (including one table
with two omitted column names and one table whose comment exceeds 2,000
characters) and an empty entry group. Names are placeholders.

```text
reading the recipe recipe.yaml
recipe: source cassandra, platform_instance shop-prod
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
extraction: 96 records for 14 entities, no failure
extractor output not used: 14 x browsePathsV2, 14 x status, 2 x upstreamLineage, 2 x viewProperties
schema fields left out, because Knowledge Catalog rejects their names or takes no more than 10,000 fields in one schema: 2
descriptions shortened, because Knowledge Catalog takes no more than 2,000 characters: 1
conversion: 15 entries
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (15 entries)
uploading the import file to gs://BUCKET/cassandra/shop-prod/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

For tables with collections, tuples, or user-defined types, the extractor also
writes lines such as
`Cannot map 'list<text>' to SchemaFieldDataType, using NullTypeClass.` to
standard error. These are log lines, not extractor warnings; the connector still
imports the column with its CQL type string in `dataType` and `OTHER` as
`metadataType`.

## Imported entries

The examples are for the table `orders` and the materialized view
`orders_by_customer` in the keyspace `shop`, with
`platform_instance: shop-prod`.

| Cassandra object | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Cluster | `database-instance` | `instance/shop-prod` | `cassandra:shop-prod` |
| Keyspace | `database-database` | `instance/shop-prod/databases/shop` | `cassandra:shop-prod.shop` |
| Table | `database-table` | `instance/shop-prod/databases/shop/tables/orders` | `cassandra:shop-prod.shop.orders` |
| Materialized view | `database-view` | `instance/shop-prod/databases/shop/views/orders_by_customer` | `cassandra:shop-prod.shop.orders_by_customer` |

Cassandra has no schema level between keyspace and table, so the `schemas/`
segment is left out of entry IDs. A keyspace maps to `database-database`, a
table maps to `database-table`, and a materialized view maps to `database-view`.
Tables and materialized views share the same fully qualified name form without a
subtype.

*   **Entry ID.** Cassandra allows only ASCII letters, digits, and `_` in
    keyspace, table, and materialized view names (even when quoted), so names
    with `.` or `/` cannot occur. Mixed-case names (for example `"Orders"` next
    to `orders`) are preserved unchanged. If another character ever appeared in
    a name, the connector would keep `[a-zA-Z0-9._-]` and encode any other byte
    as `~XX` uppercase hexadecimal. It never rewrites `platform_instance`.
*   **Fully qualified name.** Uses `cassandra:` with `platform_instance`,
    keyspace, and table or materialized view name separated by `.`. Because
    Cassandra identifiers allow only ASCII letters, digits, and `_`, quoting is
    not needed for valid Cassandra names.
*   **Entry source.** The system is `CASSANDRA`. The display name is the name in
    Cassandra, unchanged; for the cluster, it is `platform_instance`. The
    resource follows the hierarchy with the project from `--entry-group`:
    `projects/PROJECT/instances/shop-prod` for the cluster,
    `projects/PROJECT/instances/shop-prod/databases/shop` for a keyspace,
    `projects/PROJECT/instances/shop-prod/databases/shop/tables/orders` for a
    table, and
    `projects/PROJECT/instances/shop-prod/databases/shop/views/orders_by_customer`
    for a materialized view.
*   **Description.** A non-empty `comment` on a table or materialized view is
    imported as `entrySource.description`. An empty comment is omitted. If a
    comment is longer than Knowledge Catalog's 2,000-character limit (counted in
    UTF-16 code units), the connector shortens it to at most 2,000 characters,
    records `description_truncated` and `description_original_chars` in
    properties, and prints `descriptions shortened, because Knowledge Catalog
    takes no more than 2,000 characters: N` in the run output.

### Properties

In Knowledge Catalog, an entry carries its metadata in *aspects*. Every entry
has a `source-metadata` aspect with the system `CASSANDRA`, a native type
(`CLUSTER`, `KEYSPACE`, `TABLE`, or `MATERIALIZED_VIEW`), and properties. Every
table and materialized view entry also has a `schema` aspect and a `sql-access`
aspect with `dialect` set to `Cassandra` (`version` is not set).

The first nine properties in the table come from the extractor and are passed
through as strings as the extractor reports them (boolean values appear as
`True` or `False`); missing properties, empty values, and `"None"` are omitted.
The last three properties (`schema_fields_omitted`, `description_truncated`, and
`description_original_chars`) are added by the connector
(`description_truncated` is lowercase `true`). A cluster entry has no
properties.

| Property | Source | Entry | Value | Present |
| :-- | :-- | :-- | :-- | :-- |
| `durable_writes` | Extractor | Keyspace | Whether commit-log writes are enabled (`True` or `False`) | If reported by the extractor |
| `replication` | Extractor | Keyspace | Replication strategy and options as JSON text | If reported by the extractor |
| `default_time_to_live` | Extractor | Table, materialized view | Default TTL in seconds | If reported by the extractor |
| `gc_grace_seconds` | Extractor | Table, materialized view | Tombstone garbage-collection grace period in seconds | If reported by the extractor |
| `compaction` | Extractor | Table, materialized view | Compaction strategy and options as JSON text | If reported by the extractor |
| `compression` | Extractor | Table, materialized view | Compression algorithm and options as JSON text | If reported by the extractor |
| `caching` | Extractor | Table, materialized view | Key and row caching options as JSON text | If reported by the extractor |
| `speculative_retry` | Extractor | Table, materialized view | Speculative retry setting, for example `99p` | If reported by the extractor |
| `include_all_columns` | Extractor | Materialized view | Whether the view selects all columns (`True` or `False`) | If reported by the extractor |
| `schema_fields_omitted` | Connector | Table, materialized view | The number of columns left out, with their names if they fit in 4,096 bytes, for example `2 (col*star, user@email)`; `0` if none | Always on tables and views |
| `description_truncated` | Connector | Table, materialized view | `true` | Only if the comment exceeded 2,000 characters and was shortened |
| `description_original_chars` | Connector | Table, materialized view | Original comment length in UTF-16 code units | Only if the comment exceeded 2,000 characters and was shortened |

### Fields and types

The columns of a table or materialized view are in the `schema` aspect of its
entry. Each field has a `dataType` and a Knowledge Catalog type, `metadataType`.
The `dataType` is the CQL type string as `system_schema.columns` reports it; the
connector does not rename it. In Cassandra, `varchar` is an alias for `text` and
arrives from `system_schema.columns` as `text`.

| In Cassandra | `dataType` | `metadataType` |
| :-- | :-- | :-- |
| Text (`text`, `varchar`), ASCII, network address, UUID, time UUID | `text`, `ascii`, `inet`, `uuid`, `timeuuid` (`varchar` arrives as `text`) | `STRING` |
| Integer, counter, floating-point, decimal | `tinyint`, `smallint`, `int`, `bigint`, `varint`, `counter`, `float`, `double`, `decimal` | `NUMBER` |
| Boolean | `boolean` | `BOOLEAN` |
| Binary data | `blob` | `BYTES` |
| Date | `date` | `DATETIME` |
| Timestamp | `timestamp` | `TIMESTAMP` |
| Time of day, duration | `time`, `duration` | `OTHER` |
| Collections (`list`, `set`, `map`), tuples, `frozen` types, user-defined types, or any other type | The CQL type string, for example `list<text>`, `map<text, int>`, `frozen<tuple<int, text>>`, or `frozen<address_type>` | `OTHER` |

*   **Mode.** `NULLABLE` for every column. The extractor emits every column as
    nullable and does not carry partition key or clustering key constraints into
    the schema.
*   **Nested fields.** None. The extractor emits one flat field per column in
    `system_schema.columns` and does not expand collections, tuples, or
    user-defined types into nested fields.
*   **Order.** Columns are in the order in which `system_schema.columns` returns
    them.
*   **Quoted column names and fields that are left out.** Knowledge Catalog
    rejects a field name that contains `@` or `*` or that is empty. The
    connector leaves these columns out and records them in
    `schema_fields_omitted`, along with any columns beyond 10,000 in one table
    or materialized view. Quoted column names containing `.` (such as `"a.b"`)
    are kept as flat fields. The connector never renames a column.

## Metadata that is not imported

The following are in Cassandra and not in Knowledge Catalog:

*   The built-in system keyspaces `system`, `system_auth`, `system_schema`,
    `system_distributed`, and `system_traces`, which the extractor always skips.
*   Primary keys, partition keys, clustering keys, and clustering order.
*   Secondary indexes, triggers, user-defined types (UDTs), user-defined
    functions (UDFs), and user-defined aggregates (UDAs), which the extractor
    does not query.
*   Materialized view definitions (`WHERE` clauses), table-to-view lineage, and
    table or column profiling statistics.
*   Table tuning properties not listed in [Properties](#properties) (such as
    `extensions`, `bloom_filter_fp_chance`, `crc_check_chance`,
    `memtable_flush_period_in_ms`, `min_index_interval`, `max_index_interval`,
    `read_repair_chance`, and `dclocal_read_repair_chance`).
*   Users, roles, permissions, owners, tags, column descriptions, cluster and
    keyspace descriptions, and creation and update times.
*   Element types and nested fields of collections, tuples, and user-defined
    types.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. For Cassandra, this means:

*   Use one entry group and one recipe for each cluster. Two recipes with the
    same `platform_instance` value and the same entry group delete each other's
    entries.
*   Change a filter with care. If you change `keyspace_pattern` or
    `table_pattern`, the import deletes the entries of what is now filtered out.
    `table_pattern` applies to both tables and materialized views.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; 2,000
characters (UTF-16 code units) for a description; 2 MiB for the `schema` aspect;
and 120 KiB for the `source-metadata` aspect.

A table or materialized view comment longer than 2,000 characters is shortened
to at most 2,000 characters and recorded in `description_truncated` and
`description_original_chars`. If an entry exceeds any other limit, the connector
stops the whole run and never shortens a name. To import the rest, leave the
object out with `keyspace_pattern` or `table_pattern`.

## Limitations

*   **`time`, `duration`, collections, tuples, and user-defined types map to
    `OTHER`.** Knowledge Catalog's `metadataType` enum has no time-of-day or
    duration class, and the extractor does not expand parameterized or composite
    types (`list<...>`, `set<...>`, `map<..., ...>`, `tuple<...>`,
    `frozen<...>`, or UDTs) into nested fields. The original CQL type string is
    always kept in `dataType`.
*   **Primary keys are not marked.** Although the extractor reads column `kind`,
    `position`, and `clustering_order` from `system_schema.columns`, it does not
    emit them in the schema. Every column has mode `NULLABLE`.
*   **One filter covers both tables and materialized views.** The extractor
    filters both tables and materialized views with `table_pattern` (matched
    against `KEYSPACE.NAME`); there is no separate view filter.
*   **Distribution-specific system keyspaces.** The extractor skips only the
    five standard Cassandra system keyspaces (`system`, `system_auth`,
    `system_schema`, `system_distributed`, and `system_traces`). System
    keyspaces of other distributions (such as DataStax or ScyllaDB) are imported
    unless `keyspace_pattern.deny` excludes them.
*   **Tables and materialized views without columns.** If
    `system_schema.columns` returns no columns for a table or materialized view,
    the extractor omits its schema and records a warning. Because
    `database-table` and `database-view` entries require a `schema` aspect, the
    connector refuses an object without columns.
*   **Metadata query errors are reported as extractor warnings.** When a query
    against `system_schema` fails, the extractor logs a warning and returns an
    empty list instead of raising an error. The connector stops the run on any
    unaccepted extractor warning.
*   **The deletion check does not catch every loss.** If the answering node has
    a stale schema view or the role's permissions hide rows without error, the
    extractor produces a shorter result with no warning. See
    [Limitations](../README.md#limitations) in the README.
