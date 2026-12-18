# Import metadata from Hive Metastore

This page describes how to import the metadata of an Apache Hive Metastore into
Knowledge Catalog with the Knowledge Catalog connector, and how the objects of
the metastore appear there. An import creates one entry for the metastore (the
*source instance* of the README), one for each Hive database, and one for each
table, view, and materialized view. Table entries carry their declared schema,
storage location and statistics, table type (`MANAGED` or `EXTERNAL`), Spark
table format marker (`HIVE`, `ICEBERG`, `DELTA`, or `HUDI`), partition columns,
and open-format `metadata_location` where available. View and materialized view
entries carry their schema without SQL definitions. The
[README](../README.md) covers what is common to all sources: the prerequisites
for Google Cloud, the flags, and the checks during a run.

The connector extracts the metadata with the Hive Metastore source of the
open-source DataHub ingestion library, which this page calls the extractor. The
settings under `source.config` in the recipe are the settings of that source
(except `metastore_host_port`, which the connector strips before invoking the
extractor). For what this dependency means for versions, recipes, output, and
network access, see [Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Choose a connection mode:
    *   **Thrift (`connection_type: thrift`, recommended).** Connects to the
        Hive Metastore Thrift service (default port `9083`). Supports Kerberos
        authentication, extracts materialized views, and supplies the metastore
        address for `hive_metastore:` fully qualified names automatically.
    *   **SQL (`connection_type: sql`).** Connects directly to the MySQL or
        PostgreSQL database backing the Hive Metastore. Requires a read-only
        database user with `SELECT` on the metastore schema tables (`DBS`,
        `TBLS`, `SDS`, `COLUMNS_V2`, `PARTITION_KEYS`, `TABLE_PARAMS`, etc.).
        Materialized views are not extracted over SQL, and separate Hive 3
        catalogs are merged.

The extractor reads metastore metadata only. It reads no table data files from
HDFS, S3, GCS, or other storage systems.

## Install the connector

Install the connector with the Hive Metastore extra in an isolated, ephemeral Python
virtual environment or container, pinned to a signed release tag (replace `TAG`
with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[hive-metastore] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

The default recipe template enables Kerberos authentication
(`use_kerberos: true`, `kerberos_qop: auth-conf`), so running the template
unmodified requires installing the optional `kerberos` package first. It is not
bundled in the default extra because `kerberos==1.3.1` is an sdist-only C
extension with an unpatched upstream advisory (`PYSEC-2017-49` /
`CVE-2015-3206`). Install the Kerberos development headers and C compiler
(`build-essential` and `libkrb5-dev` on Debian/Ubuntu, or `gcc` and
`krb5-devel` on RHEL/Fedora), then install `kerberos`:

```bash
pip install 'kerberos>=1.3.0,<2.0.0'
```

## Configure the recipe

1.  Copy the recipe template,
    [hive-metastore.yaml](../kc_connector/recipes/hive-metastore.yaml), to
    `recipe.yaml`. The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/hive-metastore.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  The template enables Kerberos authentication and SASL confidentiality
    encryption (`use_kerberos: true`, `kerberos_service_name: hive`,
    `kerberos_qop: auth-conf`) by default. Obtain a Kerberos ticket (`kinit`)
    before running. For SQL backend mode (`connection_type: sql`), put database
    credentials into environment variables (`HMS_DB_USER` and
    `HMS_DB_PASSWORD`) referenced with `${HMS_DB_USER}` / `${HMS_DB_PASSWORD}`,
    and configure TLS in `options.connect_args` (`sslmode: require` for
    PostgreSQL or `ssl: {}` for PyMySQL). Never write a password into the
    recipe.

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `connection_type` | `thrift` (recommended) or `sql` | `thrift` |
| `host_port` | Host and port of the Hive Metastore Thrift server (default port `9083`), or of the backing RDBMS in `sql` mode | `hms.example.com:9083` |
| `use_kerberos`, `kerberos_service_name`, `kerberos_qop` | Kerberos auth and SASL QoP encryption for Thrift mode | `true`, `hive`, `auth-conf` |
| `metastore_host_port` | Optional connector-only setting for `sql` mode. Gives the Hive Metastore Thrift `host:port` (default port `9083`) so entries receive `hive_metastore:` FQNs instead of `custom:hive:` FQNs. Stripped before calling the extractor. | Commented out |
| `platform_instance` | Required. A name of your choice for this Hive Metastore. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `hms-prod` |
| `database_pattern.allow`, `database_pattern.deny` | Hive databases to include or exclude, as regular expressions | `^sales$` / empty |
| `table_pattern.allow`, `table_pattern.deny` | Tables (and materialized views in Thrift mode) to include or exclude, as regular expressions on `DATABASE.TABLE` | `.*` / empty |
| `view_pattern.allow`, `view_pattern.deny` | Views to include or exclude, as regular expressions on `DATABASE.VIEW` | `.*` / empty |
| `include_tables`, `include_views` | Whether to extract tables and views | `true` |

If you change `platform_instance` after an import, the connector stops, because
the entry group holds the entries of the earlier name.

The connector stops on a recipe that:

*   Does not set `mode: hive`.
*   Does not set `include_catalog_name_in_ids: false`,
    `enable_properties_merge: false`, `simplify_nested_field_paths: false`,
    `include_view_lineage: false`, and `emit_storage_lineage: false`.
*   Sets `convert_urns_to_lowercase: true`, `profiling.enabled: true`, or
    `domain`.
*   Sets `connection_type` to a value other than `thrift` or `sql`.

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

Hive Metastore adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts no extractor warning for Hive Metastore: any warning
(`Failed to process database`, `Failed to process table`,
`Missing column information`) indicates partial extraction and stops the run.

The extractor reports `No metadata was produced by the source` when it finds
nothing. If no records were written, the check for an empty result decides
whether the run continues; see `--allow-empty` in
[Run the connector](../README.md#run-the-connector).

## Imported entries

The examples are for the table `orders`, the view `recent_orders`, and the
materialized view `monthly_revenue_mv` in databases `sales` and `analytics`,
with `platform_instance: hms-prod` and `host_port: hms.example.com:9083`
(`connection_type: thrift`).

| Hive Metastore object | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Metastore | `lakehouse-instance` | `instance/hms-prod` | ``hive_metastore:`hms.example.com:9083` `` |
| Database | `lakehouse-namespace` | `instance/hms-prod/namespaces/sales` | ``hive_metastore:`hms.example.com:9083`.sales`` |
| Table | `lakehouse-table` | `instance/hms-prod/namespaces/sales/tables/orders` | ``hive_metastore:`hms.example.com:9083`.sales.orders`` |
| View | `lakehouse-view` | `instance/hms-prod/namespaces/sales/views/recent_orders` | ``hive_metastore:`hms.example.com:9083`.sales.recent_orders`` |
| Materialized view (Thrift) | `lakehouse-view` | `instance/hms-prod/namespaces/analytics/views/monthly_revenue_mv` | ``hive_metastore:`hms.example.com:9083`.analytics.monthly_revenue_mv`` |

The extractor emits a synthetic top container (`Catalog` or `Database`) named
after `catalog_name`, the backing database name, or the literal `"hive"`. The
connector drops that container and maps each Hive database (`Schema` container)
directly under the instance so entry IDs match the `hive` hierarchy.

*   **Entry ID.** The connector keeps ASCII letters, digits, `.`, `_`, and `-`
    of a database, table, or view name and writes every other character as its
    UTF-8 bytes (`~XX`). It never rewrites `platform_instance`.
*   **Fully qualified name.**
    *   In `thrift` mode, the metastore address comes from `host_port` (default
        port `9083`). If `host_port` is a loopback address (`localhost`,
        `127.0.0.1`, `::1`), `fullyQualifiedName` is omitted from all entries.
    *   In `sql` mode, if `metastore_host_port` is set to a non-loopback
        address, entries use `hive_metastore:{dns}...` (default port `9083`). If
        `metastore_host_port` is a loopback address, `fullyQualifiedName` is
        omitted. If `metastore_host_port` is omitted, entries fall back to
        `custom:hive:{platform_instance}`,
        `custom:hive:{platform_instance}.{db}`, and
        `custom:hive:{platform_instance}.{db}.{table}`.
    *   A segment containing `.`, `:`, a backtick, or whitespace is wrapped in
        backticks (so `hms.example.com:9083` is backtick-quoted).
*   **Entry source.** The system is `HIVE`. The display name is the name in Hive
    Metastore; for the metastore itself, it is `platform_instance`. The resource
    is the project-prefixed path, for example
    `projects/PROJECT/instances/hms-prod/namespaces/sales/tables/orders`. Table
    descriptions come from the `comment` table parameter.

### Properties

Every entry carries a `source-metadata` aspect with `system: HIVE`,
`nativeType` (`METASTORE`, `DATABASE`, `TABLE`, `VIEW`, or
`MATERIALIZED_VIEW`), and `properties`. Table properties pass through a strict
allow-list so arbitrary Hive parameters cannot leak credentials, view SQL, or
oversized values.

| Property | Entry | Value | Present |
| :-- | :-- | :-- | :-- |
| `schema_source` | Table, view | `DECLARED` | When the entry has a non-empty schema |
| `schema_fields_omitted` | Table, view | Count (and names up to 4,096 bytes) of fields omitted because of Knowledge Catalog limits; `0` if none | When the entry has a non-empty schema |
| `EXTERNAL`, `TRANSLATED_TO_EXTERNAL`, `external.table.purge`, `transactional`, `transactional_properties`, `orc.compress`, `parquet.compression`, `compressionType`, `create_date` | Table | Allow-listed Hive table parameter values | When reported by Hive Metastore |
| `description_omitted_chars` | Table, view | UTF-16 length of a description omitted for exceeding 2,000 characters | Only if omitted |

### Aspects

Optional aspects are written only when the extractor reports data for them, so
Knowledge Catalog keeps the last good value if a partial failure omits an
aspect:

| Aspect | Entry | Fields populated |
| :-- | :-- | :-- |
| `table-details` | Table | `tableFormat` (`HIVE`, `ICEBERG`, `DELTA`, `HUDI`, or `OTHER`) and `nativeTableFormat` strictly from `spark.sql.sources.provider`. `tableType` (`MANAGED`, `EXTERNAL`, or `OTHER`) and `nativeTableType` from `table_type` (`MANAGED_TABLE`, `EXTERNAL_TABLE`, or other non-MV table types). Never guessed from `metadata_location`. |
| `storage` (1P) | Table | `sourceUris` from `table_location`, `service` inferred from URI scheme (`S3`, `ABS`, `HDFS`, `GCS`, `FILE`), `sizeBytes` from `totalSize`, and `numItems` from `numRows`. `format` is not set (the extractor does not report `InputFormat`). |
| `data-layout` | Table | `locationFqn` built from the normalized `table_location` URI (`s3a://` and `s3n://` normalized to `s3://`, trailing `/` stripped; omitted for `file://` or loopback HDFS), `partitionFields` parsed from `partitioned_columns` (never from schema flags), and `fileCount` from `numFiles`. |
| `table-snapshot` | Table | `metadataLocation` from the `metadata_location` parameter when present. |
| `schema` (1P) | Table, view | Declared columns (including nested structs, arrays, and maps) when at least one field is present. |

### Fields and types

Columns are parsed from the extractor's schema metadata (v2 field paths with
`simplify_nested_field_paths: false`):

*   `dataType` preserves the native Hive type string reported by the extractor
    (for example `bigint`, `decimal(12,2)`, `struct<street:string,city:string>`,
    `array<string>`, `map<string,string>`).
*   `metadataType` maps to `STRING`, `NUMBER`, `BOOLEAN`, `BYTES`, `TIMESTAMP`,
    `DATETIME`, `STRUCT`, or `OTHER`.
*   **Mode.** Array fields are marked `REPEATED`. Non-array fields do not set
    `mode` because Hive Metastore does not report reliable column nullability;
    `REQUIRED` is never inferred.
*   **Empty schemas.** A schema with zero fields is treated as not delivered and
    the `schema` aspect is omitted.
*   **Fields left out.** Fields with names Knowledge Catalog rejects (empty or
    containing `@` or `*`) and fields beyond 10,000 in one schema are omitted
    and counted in `schema_fields_omitted`.

## Metadata that is not imported

The following are in Hive Metastore and not in Knowledge Catalog:

*   View SQL definitions (`viewOriginalText`, `viewExpandedText`, and
    `viewProperties`). View definitions are intentionally excluded for security
    reasons.
*   Input format, output format, SerDe, and table owner: the extractor does not
    report them.
*   The Iceberg `table_type=ICEBERG` parameter for tables registered through the
    Iceberg Hive catalog (the extractor overwrites `table_type` with the Hive
    table type; only `spark.sql.sources.provider` is preserved for format
    detection).
*   Database comments (the extractor does not emit them on `Schema` containers).
*   Individual partition values (only partition column names are imported in
    `data-layout.partitionFields`).
*   Materialized views and separate Hive 3 catalogs when connecting over SQL
    (`connection_type: sql`).
*   Hive functions, column statistics, profiling metrics, and lineage (storage
    lineage and view lineage).
*   Access policies (Ranger, Sentry, SQL standard authorization).
*   Tables with zero columns (the extractor does not emit them).

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. For Hive Metastore, this means:

*   Use one entry group and one recipe per Hive Metastore. Two recipes with the
    same `platform_instance` and entry group delete each other's entries.
*   Change `database_pattern`, `table_pattern`, `view_pattern`,
    `include_tables`, or `include_views` with care: entries filtered out on a
    later run are deleted.
*   Switching from `connection_type: thrift` to `connection_type: sql` deletes
    materialized view entries, because SQL mode does not extract materialized
    views.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; 2 MiB
for the `schema` aspect; and 120 KiB for other aspects. If an object exceeds a
limit, the connector stops the run without shortening names. Exclude the object
with `database_pattern`, `table_pattern`, or `view_pattern` to import the rest.

A description longer than 2,000 UTF-16 code units does not stop the run: the
connector omits the description and records `description_omitted_chars`.

## Limitations

*   **Partition columns come from `partitioned_columns` only.** The extractor
    also sets `isPartitioningKey` on nested struct fields that share a name with
    a partition column; the connector ignores those flags and reads only
    `partitioned_columns`.
*   **Table statistics may be stale.** `storage.sizeBytes`, `storage.numItems`,
    and `data-layout.fileCount` reflect `totalSize`, `numRows`, and `numFiles`
    stored in Hive Metastore, which are updated only when `ANALYZE TABLE` or
    auto-stats run.
*   **Iceberg tables without `spark.sql.sources.provider`.** Because the
    extractor overwrites the `table_type` table parameter with the Hive table
    type (`EXTERNAL_TABLE` / `MANAGED_TABLE`), an Iceberg table registered
    outside Spark does not get `table-details.tableFormat = ICEBERG` (though its
    `metadata_location` is still captured in `table-snapshot`).
*   **`file://` and loopback locations have no `locationFqn`.** Only cloud and
    non-loopback HDFS URIs (`s3://`, `s3a://`, `s3n://`, `abfs://`, `abfss://`,
    `wasb://`, `wasbs://`, `gs://`, `gcs://`, `hdfs://`) produce
    `data-layout.locationFqn`.
*   **Catalog-plane and storage-plane entries are separate.** Importing both
    Hive Metastore and S3 (or ABS) creates separate entries in separate entry
    groups, joined by matching `data-layout.locationFqn` and the storage entry's
    `fullyQualifiedName`.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
