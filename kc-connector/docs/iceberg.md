# Import metadata from Apache Iceberg

This page describes how to import the metadata of an Apache Iceberg catalog into
Knowledge Catalog with the Knowledge Catalog connector, and how the objects of
the catalog appear there. An import creates one entry for the catalog (the
*source instance* of the README), one for each top-level namespace, and one for
each table. Table entries carry their declared schema with true column
nullability, storage location and service, Iceberg table format marker,
partition fields with Iceberg transforms, format version and current snapshot
ID, and owner contacts where available. The [README](../README.md) covers what
is common to all sources: the prerequisites for Google Cloud, the flags, and the
checks during a run.

The connector extracts the metadata with the Iceberg source of the open-source
DataHub ingestion library (backed by PyIceberg), which this page calls the
extractor. The settings under `source.config` in the recipe are the settings of
that source. For what this dependency means for versions, recipes, output, and
network access, see [Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Ensure the credentials used by the extractor have read-only access to:
    *   The Iceberg catalog (REST, AWS Glue, Hive Metastore, or SQL) to list
        namespaces, read namespace properties, list tables, and load table
        metadata pointers.
    *   The table metadata JSON files in the backing storage (for example Amazon
        S3, Google Cloud Storage, Azure Blob Storage, or HDFS).

    With profiling disabled, the extractor reads catalog metadata and table
    metadata JSON files only. It does not read Iceberg manifest files or data
    files.

## Install the connector

Install the connector with the Apache Iceberg extra in an isolated, ephemeral Python
virtual environment or container, pinned to a signed release tag (replace `TAG`
with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[iceberg] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

If you connect to a SQL catalog (`type: sql`) or read metadata from Google
Cloud Storage (`gs://`), install the corresponding optional PyIceberg
dependency in the same virtual environment (`sqlalchemy` for SQL catalogs;
`gcsfs` for `gs://` storage), as neither is bundled in the default extra.

## Configure the recipe

1.  Copy the recipe template, [iceberg.yaml](../kc_connector/recipes/iceberg.yaml),
    to `recipe.yaml`. The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/iceberg.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Put catalog credentials (such as `ICEBERG_CREDENTIAL` or `ICEBERG_TOKEN`) in
    environment variables, or use the ambient cloud credential chain for Glue,
    S3, GCS, or ABS. Do not write secrets or tokens into the recipe.

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `catalog` | Required. Exactly one PyIceberg catalog configuration entry (`type: rest`, `glue`, `hive`, or `sql`, with its connection settings). | `analytics` (`type: rest`) |
| `platform_instance` | Required. A name of your choice for this Iceberg catalog. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `analytics-prod` |
| `namespace_pattern.allow` | Top-level namespaces to extract, as regular expressions | `^sales$` |
| `table_pattern.allow`, `table_pattern.deny` | Tables to include or exclude, as regular expressions on `NAMESPACE.TABLE` | `.*` / empty |
| `user_ownership_property` | Table property read for owner contacts | `owner` |

If you change `platform_instance` after an import, the connector stops, because
the entry group holds the entries of the earlier name.

The connector stops on a recipe that switches on `profiling.enabled` (profiling
reads Iceberg manifest files).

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

Apache Iceberg adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts the following extractor warning as normal for Apache
Iceberg; every other warning stops the run:

| Warning | Effect |
| :-- | :-- |
| `Failed to extract partition information` | Affected tables are imported without `data-layout.partitionFields`; Knowledge Catalog keeps their previous partition fields if any. |

The extractor reports `No metadata was produced by the source` when it finds
nothing. If no records were written, the check for an empty result decides
whether the run continues; see `--allow-empty` in
[Run the connector](../README.md#run-the-connector).

## Imported entries

The examples are for the table `orders` in the top-level namespace `sales`, with
`platform_instance: analytics-prod`.

| Iceberg object | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Catalog | `lakehouse-instance` | `instance/analytics-prod` | `iceberg:analytics-prod` |
| Namespace | `lakehouse-namespace` | `instance/analytics-prod/namespaces/sales` | `iceberg:analytics-prod.sales` |
| Table | `lakehouse-table` | `instance/analytics-prod/namespaces/sales/tables/orders` | `iceberg:analytics-prod.sales.orders` |

*   **Entry ID.** The connector keeps ASCII letters, digits, `.`, `_`, and `-`
    of a namespace or table name and writes every other character as its UTF-8
    bytes (`~XX`). It never rewrites `platform_instance`.
*   **Fully qualified name.** Because Iceberg extractor output carries no
    globally unique catalog identifier, the first FQN segment is
    `platform_instance`. A segment containing `.`, `:`, a backtick, or
    whitespace is wrapped in backticks, for example
    ``iceberg:analytics-prod.analytics.`events-v2.0` ``.
*   **Entry source.** The system is `ICEBERG`. The display name is the name in
    Iceberg; for the catalog, it is `platform_instance`. The resource is the
    project-prefixed path, for example
    `projects/PROJECT/instances/analytics-prod/namespaces/sales/tables/orders`.
    Table descriptions come from the table's `comment` property.

### Properties

Every entry carries a `source-metadata` aspect with `system: ICEBERG`,
`nativeType` (`CATALOG`, `NAMESPACE`, or `TABLE`), and `properties`. Arbitrary
Iceberg table properties are not copied into `source-metadata.properties`, so
user-defined properties cannot leak secrets or oversized values.

| Property | Entry | Value | Present |
| :-- | :-- | :-- | :-- |
| `schema_source` | Table | `DECLARED` | When the table has a non-empty schema |
| `schema_fields_omitted` | Table | Count (and names up to 4,096 bytes) of fields omitted because of Knowledge Catalog limits; `0` if none | When the table has a non-empty schema |
| `description_omitted_chars` | Table | UTF-16 length of a description omitted for exceeding 2,000 characters | Only if omitted |

### Aspects

Optional aspects are written only when the extractor reports data for them, so
Knowledge Catalog keeps the last good value if a partial failure omits an
aspect:

| Aspect | Entry | Fields populated |
| :-- | :-- | :-- |
| `table-details` | Table | `tableFormat: ICEBERG` and `nativeTableFormat: ICEBERG`. `tableType` is not set. |
| `storage` (1P) | Table | `sourceUris` from `location`, and `service` from the URI scheme (`S3`, `ABS`, `HDFS`, `GCS`, `FILE`). `format`, `sizeBytes`, and `numItems` are not set. |
| `data-layout` | Table | `locationFqn` built from the normalized `location` URI (`s3a://` and `s3n://` normalized to `s3://`, trailing `/` stripped; omitted for `file://`), and `partitionFields` parsed from `partition-spec` JSON (`name`, `sourceColumn`, and `transform` such as `identity`, `day`, or `bucket[16]`). |
| `table-snapshot` | Table | `formatVersion` from `format-version`, and `currentSnapshotId` from `snapshot-id` (as a string, when the table has a snapshot). |
| `contacts` (1P) | Table | Owner identity (`role: owner`) from the `ownership` aspect (populated from the table's `owner` property) or directly from the `owner` table property. |
| `schema` (1P) | Table | Declared columns when at least one field is present. |

### Fields and types

Columns are parsed from the extractor's schema metadata (including nested
`struct`, `list`, and `map` columns encoded in v2 field paths):

*   `dataType` preserves the native Iceberg type string (`int`, `long`, `float`,
    `double`, `decimal(p, s)`, `boolean`, `string`, `uuid`, `date`, `time`,
    `timestamp`, `timestamptz`, `binary`, `fixed[n]`, `struct<...>`,
    `list<...>`, `map<...>`).
*   `metadataType` maps to `STRING`, `NUMBER`, `BOOLEAN`, `BYTES`, `TIMESTAMP`,
    `DATETIME`, `STRUCT`, or `OTHER`.
*   **Mode.** Apache Iceberg is the only lakehouse source that reports true
    column nullability. Non-array fields are marked `REQUIRED` when
    `required=True` (`nullable: false`) and `NULLABLE` when `required=False`
    (`nullable: true`). `list` and `map` columns are marked `REPEATED`.
*   **Nested maps.** The extractor expands an Iceberg `map` as an array of
    `{key, value}` records whose internal Avro record name is a random UUID on
    each run. The connector drops type tokens from v2 field paths, so the
    resulting Knowledge Catalog field names (`<map_col>`, `key`, `value`) remain
    stable across runs.
*   **Empty schemas.** A schema with zero fields is treated as not delivered and
    the `schema` aspect is omitted.
*   **Fields left out.** Fields with names Knowledge Catalog rejects (empty or
    containing `@` or `*`) and fields beyond 10,000 in one schema are omitted
    and counted in `schema_fields_omitted`.

## Metadata that is not imported

The following are in Apache Iceberg and not in Knowledge Catalog:

*   Nested (child) namespaces and tables inside them: the extractor lists only
    top-level namespaces.
*   Iceberg views: the extractor lists tables only.
*   Table UUID and metadata JSON file location: not emitted by the extractor.
*   Older snapshots and snapshot history (only the current snapshot ID is
    imported).
*   Storage file format, table size in bytes, row counts, and data file counts.
*   Arbitrary Iceberg table properties (dropped to prevent leaking secrets or
    oversized values).
*   Business tags (Iceberg catalogs report no tags).
*   Profiling statistics (`profiling.enabled: false` is required) and lineage.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not
in the import file. For Apache Iceberg, this means:

*   Use one entry group and one recipe per Iceberg catalog. Two recipes with the
    same `platform_instance` and entry group delete each other's entries.
*   Change `namespace_pattern` or `table_pattern` with care: entries that are
    filtered out on a later run are deleted.
*   Keep the catalog and storage permissions of the extraction principal stable.
    If access to a namespace is revoked and the catalog omits it without an
    error, the import deletes its entries.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry
ID, a fully qualified name, and a resource; 500 characters for a display name;
2 MiB for the `schema` aspect; and 120 KiB for other aspects. If an object
exceeds a limit, the connector stops the run without shortening names. Exclude
the object with `namespace_pattern` or `table_pattern` to import the rest.

A description longer than 2,000 UTF-16 code units does not stop the run: the
connector omits the description and records `description_omitted_chars`.

## Limitations

*   **Top-level namespaces only.** Multi-level Iceberg namespaces and tables
    nested below them are not listed by the extractor.
*   **Views are not extracted.** Only Iceberg tables are listed.
*   **Local `file://` locations have no `locationFqn`.** `data-layout.locationFqn`
    is populated only for supported storage URI schemes (`s3://`, `s3a://`,
    `s3n://`, `gs://`, `gcs://`, `abfs://`, `abfss://`, `wasb://`, `wasbs://`,
    `https://*.blob.core.windows.net/...`,
    `https://*.dfs.core.windows.net/...`, `hdfs://`).
*   **The extractor is marked beta upstream.** Tested with `acryl-datahub`
    1.7.0.17 and `pyiceberg` 0.11.1 against a local SQLite Iceberg catalog.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
