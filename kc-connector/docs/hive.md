# Import metadata from Apache Hive (HiveServer2)

This page describes how to import the metadata of an Apache Hive deployment
through HiveServer2 into Knowledge Catalog with the Knowledge Catalog connector,
and how the objects of Hive appear there. An import creates one entry for the
Hive metastore (the *source instance* of the README), one for each Hive
database, and one for each table, view, and materialized view. Table entries
carry their declared schema, storage location, file format (`PARQUET`, `ORC`,
`AVRO`, `TEXT`, `JSON`), statistics, table type (`MANAGED` or `EXTERNAL`),
format marker (`HIVE`, `ICEBERG`, `DELTA`, or `HUDI`), partition columns, and
open-format `metadata_location` where available. View and materialized view
entries carry their schema without SQL definitions. The
[README](../README.md) covers what is common to all sources: the prerequisites
for Google Cloud, the flags, and the checks during a run.

The connector extracts the metadata with the Hive source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source (except
`metastore_host_port`, which the connector strips before invoking the
extractor). For what this dependency means for versions, recipes, output, and
network access, see [Extractor](../README.md#extractor) in the README.

> **Tip:** If you have direct Thrift access to the Hive Metastore service (port
> `9083`), consider the Hive Metastore source (`hive-metastore`), which avoids
> `DESCRIBE FORMATTED` queries through HiveServer2 and supplies the metastore
> address for `hive_metastore:` fully qualified names automatically. Both
> sources produce the same Knowledge Catalog entry IDs for a given
> `platform_instance`.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Ensure network connectivity to the HiveServer2 Thrift endpoint (default port
    `10000`) and a Hive user with permission to run `SHOW DATABASES`,
    `SHOW TABLES`, `SHOW VIEWS`, `DESCRIBE FORMATTED`, and `SHOW CREATE TABLE`
    on the databases you want to import.

The extractor reads catalog metadata only (`profiling.enabled: false` and
`classification.enabled: false` are required). It reads no table data files from
HDFS, S3, GCS, or other storage systems.

## Install the connector

Install the connector with the Apache Hive extra in an isolated, ephemeral Python
virtual environment or container, pinned to a signed release tag (replace `TAG`
with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[hive] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template,
    [hive.yaml](../kc_connector/recipes/hive.yaml), to `recipe.yaml`. The
    template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/hive.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Put your HiveServer2 credentials in environment variables (`HIVE_USER` and
    `HIVE_PASSWORD`) referenced by `${HIVE_USER}` and `${HIVE_PASSWORD}`. Never
    write a password into the recipe. The template enables TLS (`use_ssl: true`,
    `verify_cert: true`) and `auth_mechanism: LDAP` by default; for Kerberos
    authentication (`auth_mechanism: GSSAPI`), install the optional `kerberos`
    package (which requires `libkrb5-dev` / `krb5-devel` and a C compiler on
    Linux) and obtain a ticket with `kinit`.

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `host_port` | Host and port of the HiveServer2 Thrift endpoint (default port `10000`) | `hiveserver2.example.com:10000` |
| `username`, `password` | Environment-variable placeholders for HiveServer2 authentication | `${HIVE_USER}`, `${HIVE_PASSWORD}` |
| `options.connect_args` | `impyla` auth and TLS settings (`auth_mechanism`, `use_ssl`, `verify_cert`, optional `ca_cert`) | `LDAP`, `use_ssl: true`, `verify_cert: true` |
| `metastore_host_port` | Optional connector-only setting. Gives the Hive Metastore Thrift `host:port` (default port `9083`) so entries receive `hive_metastore:` FQNs instead of `custom:hive:` FQNs. Stripped before calling the extractor. | Commented out |
| `platform_instance` | Required. A name of your choice for this Hive cluster. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `hive-prod` |
| `database_pattern.allow`, `database_pattern.deny` | Hive databases to include or exclude, as regular expressions | `^sales$` / empty |
| `table_pattern.allow`, `table_pattern.deny` | Tables (and materialized views) to include or exclude, as regular expressions on `DATABASE.TABLE` | `.*` / empty |
| `view_pattern.allow`, `view_pattern.deny` | Views to include or exclude, as regular expressions on `DATABASE.VIEW` | `.*` / empty |
| `include_tables`, `include_views` | Whether to extract tables and views | `true` |

If you change `platform_instance` after an import, the connector stops, because
the entry group holds the entries of the earlier name.

The connector stops on a recipe that:

*   Does not set `include_view_lineage: false`, `emit_storage_lineage: false`,
    `profiling.enabled: false`, and `classification.enabled: false`.
*   Sets `convert_urns_to_lowercase: true`,
    `include_table_location_lineage: true`, or `domain`.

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

Hive adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts no extractor warning for Hive: any warning
(`Error processing tables`, `Error processing table`, `Error processing views`,
`Error processing view`) indicates partial extraction or views misclassified as
tables and stops the run.

The extractor reports `No metadata was produced by the source` when it finds
nothing. If no records were written, the check for an empty result decides
whether the run continues; see `--allow-empty` in
[Run the connector](../README.md#run-the-connector).

## Imported entries

The examples are for the table `orders`, the view `recent_orders`, and the
materialized view `monthly_revenue_mv` in databases `hive_sales` and
`hive_analytics`, with `platform_instance: hive-prod` and
`metastore_host_port: hms.example.com:9083`.

| Hive object | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Metastore | `lakehouse-instance` | `instance/hive-prod` | ``hive_metastore:`hms.example.com:9083` `` |
| Database | `lakehouse-namespace` | `instance/hive-prod/namespaces/hive_sales` | ``hive_metastore:`hms.example.com:9083`.hive_sales`` |
| Table | `lakehouse-table` | `instance/hive-prod/namespaces/hive_sales/tables/orders` | ``hive_metastore:`hms.example.com:9083`.hive_sales.orders`` |
| View | `lakehouse-view` | `instance/hive-prod/namespaces/hive_sales/views/recent_orders` | ``hive_metastore:`hms.example.com:9083`.hive_sales.recent_orders`` |
| Materialized view | `lakehouse-view` | `instance/hive-prod/namespaces/hive_analytics/views/monthly_revenue_mv` | ``hive_metastore:`hms.example.com:9083`.hive_analytics.monthly_revenue_mv`` |

*   **Entry ID.** The connector keeps ASCII letters, digits, `.`, `_`, and `-`
    of a database, table, or view name and writes every other character as its
    UTF-8 bytes (`~XX`). It never rewrites `platform_instance`.
*   **Fully qualified name.**
    *   If `metastore_host_port` is set to a non-loopback address, entries use
        `hive_metastore:{dns}...` (default port `9083`), matching the Hive
        Metastore source (`hive-metastore`).
    *   If `metastore_host_port` is a loopback address (`localhost`,
        `127.0.0.1`, `::1`), `fullyQualifiedName` is omitted from all entries.
    *   If `metastore_host_port` is omitted, entries fall back to
        `custom:hive:{platform_instance}`,
        `custom:hive:{platform_instance}.{db}`, and
        `custom:hive:{platform_instance}.{db}.{table}`.
    *   A segment containing `.`, `:`, a backtick, or whitespace is wrapped in
        backticks (so `hms.example.com:9083` is backtick-quoted).
*   **Entry source.** The system is `HIVE`. The display name is the name in
    Hive; for the metastore itself, it is `platform_instance`. The resource is
    the project-prefixed path, for example
    `projects/PROJECT/instances/hive-prod/namespaces/hive_sales/tables/orders`.
    Table and view descriptions come from the `comment` table parameter.

### Properties

Every entry carries a `source-metadata` aspect with `system: HIVE`,
`nativeType` (`METASTORE`, `DATABASE`, `TABLE`, `VIEW`, or
`MATERIALIZED_VIEW`), and `properties`. Table properties pass through a strict
allow-list so arbitrary Hive parameters cannot leak credentials, view SQL, or
oversized values. View and materialized view entries never copy
`DESCRIBE FORMATTED` properties.

| Property | Entry | Value | Present |
| :-- | :-- | :-- | :-- |
| `schema_source` | Table, view | `DECLARED` | When the entry has a non-empty schema |
| `schema_fields_omitted` | Table, view | Count (and names up to 4,096 bytes) of fields omitted because of Knowledge Catalog limits; `0` if none | When the entry has a non-empty schema |
| `EXTERNAL`, `TRANSLATED_TO_EXTERNAL`, `external.table.purge`, `transactional`, `transactional_properties`, `orc.compress`, `parquet.compression`, `compressionType` | Table | Allow-listed Hive table parameter values (stripped of `Table Parameters: ` prefix) | When reported by HiveServer2 |
| `SerDe Library`, `OutputFormat`, `Compressed`, `Num Buckets`, `Bucket Columns`, `Sort Columns` | Table | Allow-listed `DESCRIBE FORMATTED` Storage Information values | When reported and non-null |
| `description_omitted_chars` | Table, view | UTF-16 length of a description omitted for exceeding 2,000 characters | Only if omitted |

### Aspects

Optional aspects are written only when the extractor reports data for them, so
Knowledge Catalog keeps the last good value if a partial failure omits an
aspect:

| Aspect | Entry | Fields populated |
| :-- | :-- | :-- |
| `table-details` | Table | `tableFormat` (`HIVE`, `ICEBERG`, `DELTA`, `HUDI`, or `OTHER`) and `nativeTableFormat` strictly from `Table Parameters: spark.sql.sources.provider` or `Table Parameters: table_type`. `tableType` (`MANAGED`, `EXTERNAL`, or `OTHER`) and `nativeTableType` from `Table Type` (`MANAGED_TABLE`, `EXTERNAL_TABLE`, or other non-view table types). Never guessed from `InputFormat` or `metadata_location`. |
| `storage` (1P) | Table | `sourceUris` from `Location`, `service` inferred from URI scheme (`S3`, `ABS`, `HDFS`, `GCS`, `FILE`), `format` mapped from `InputFormat` (`PARQUET`, `ORC`, `AVRO`, `TEXT`, `JSON`), `sizeBytes` from `Table Parameters: totalSize`, and `numItems` from `Table Parameters: numRows`. |
| `data-layout` | Table | `locationFqn` built from the normalized `Location` URI (`s3a://` and `s3n://` normalized to `s3://`, trailing `/` stripped; omitted for `file://` or loopback HDFS), `nativeFormat` from `InputFormat`, `partitionFields` from top-level schema `isPartitioningKey` flags, and `fileCount` from `Table Parameters: numFiles`. |
| `table-snapshot` | Table | `metadataLocation` from `Table Parameters: metadata_location` when present. |
| `schema` (1P) | Table, view | Declared columns (including nested structs, arrays, and maps) when at least one field is present. |

### Fields and types

Columns are parsed from the extractor's schema metadata (plain field names for
simple columns and v2 field paths for expanded complex columns):

*   `dataType` preserves the native Hive type string reported by the extractor
    (for example `bigint`, `decimal(12,2)`, `struct<street:string,city:string>`,
    `array<string>`, `map<string,string>`).
*   `metadataType` maps to `STRING`, `NUMBER`, `BOOLEAN`, `BYTES`, `TIMESTAMP`,
    `DATETIME`, `STRUCT`, or `OTHER`.
*   **Mode.** Array fields are marked `REPEATED`. Non-array fields do not set
    `mode` because HiveServer2 reports every column as nullable; `REQUIRED` is
    never inferred.
*   **Empty schemas.** A schema with zero fields is treated as not delivered and
    the `schema` aspect is omitted.
*   **Fields left out.** Fields with names Knowledge Catalog rejects (empty or
    containing `@` or `*`) and fields beyond 10,000 in one schema are omitted
    and counted in `schema_fields_omitted`.

## Metadata that is not imported

The following are in Hive and not in Knowledge Catalog:

*   View and materialized view SQL definitions (`viewProperties`,
    `Original Query`, `Expanded Query`, and multiline continuation keys). View
    definitions are intentionally excluded for security reasons.
*   Table owners (`contacts`), database comments (the extractor does not emit
    them on `Database` containers), and Hive 3 catalog names.
*   Individual partition values (only partition column names are imported in
    `data-layout.partitionFields`).
*   Hive functions, column statistics, profiling metrics, classification tags,
    and lineage (storage lineage and view lineage).
*   Access policies (Ranger, Sentry, SQL standard authorization).

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. For Hive, this means:

*   Use one entry group and one recipe per Hive cluster. Two recipes with the
    same `platform_instance` and entry group delete each other's entries.
*   Change `database_pattern`, `table_pattern`, `view_pattern`,
    `include_tables`, or `include_views` with care: entries filtered out on a
    later run are deleted.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; 2 MiB
for the `schema` aspect; and 120 KiB for other aspects. If an object exceeds a
limit, the connector stops the run without shortening names. Exclude the object
with `database_pattern`, `table_pattern`, or `view_pattern` to import the rest.

A description longer than 2,000 UTF-16 code units does not stop the run: the
connector omits the description and records `description_omitted_chars`.

## Limitations

*   **`DESCRIBE FORMATTED` key format depends on Hive version.** The profile is
    verified against Apache Hive 4.0.0 (`Location`, `Table Type`, `InputFormat`,
    `Table Parameters: <key>`). Older or customized Hive distributions that
    change `DESCRIBE FORMATTED` headers may omit optional table aspects.
*   **Table statistics may be stale.** `storage.sizeBytes`, `storage.numItems`,
    and `data-layout.fileCount` reflect `totalSize`, `numRows`, and `numFiles`
    stored in Hive, which are updated only when `ANALYZE TABLE` or auto-stats
    run.
*   **`file://` and loopback locations have no `locationFqn`.** Only cloud and
    non-loopback HDFS URIs (`s3://`, `s3a://`, `s3n://`, `abfs://`, `abfss://`,
    `wasb://`, `wasbs://`, `gs://`, `gcs://`, `hdfs://`) produce
    `data-layout.locationFqn`.
*   **Catalog-plane and storage-plane entries are separate.** Importing both
    Hive and S3 (or ABS) creates separate entries in separate entry groups,
    joined by matching `data-layout.locationFqn` and the storage entry's
    `fullyQualifiedName`.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
