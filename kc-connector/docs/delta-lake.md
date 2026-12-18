# Import metadata from Delta Lake

This page describes how to import the metadata of Delta Lake tables stored on
Amazon S3, Azure Blob Storage (or ADLS Gen2), or a local filesystem into
Knowledge Catalog with the Knowledge Catalog connector, and how those tables
appear there. An import creates one entry for the storage scan root (the
*source instance* of the README) and one `lakehouse-table` entry directly under
it for each Delta table found. Each table entry carries its declared schema from
the Delta transaction log, storage URI and service, `table-details` (`DELTA`),
partition columns and file count (`data-layout`), and current version and table
UUID (`table-snapshot`). The [README](../README.md) covers what is common to all
sources: the prerequisites for Google Cloud, the flags, and the checks during a
run.

The connector extracts the metadata with the Delta Lake source of the
open-source DataHub ingestion library, which this page calls the extractor. The
settings under `source.config` in the recipe are the settings of that source.
For what this dependency means for versions, recipes, output, and network
access, see [Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Provide read-only access to the storage location named in `base_path`:
    *   **Amazon S3:** an IAM principal (role or user) with `s3:ListBucket` on
        the bucket and `s3:GetObject` on the `_delta_log/*` objects under
        `base_path`.
    *   **Azure Blob Storage / ADLS Gen2:** read and list access to the
        container under `base_path`. When `base_path` is a directory containing
        multiple Delta tables, the extractor requires static credentials
        (`account_key`, `sas_token`, or service principal `client_id` +
        `client_secret` + `tenant_id`).
    *   **Local filesystem:** read access to `base_path` and its subdirectories.

    The extractor reads Delta transaction logs (`_delta_log/`) only. It reads no
    Parquet data files or rows.

## Install the connector

Install the connector with the Delta Lake extra in an isolated, ephemeral Python
virtual environment or container, pinned to a signed release tag (replace `TAG`
with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[delta-lake] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template,
    [delta-lake.yaml](../kc_connector/recipes/delta-lake.yaml), to
    `recipe.yaml`. The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/delta-lake.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Provide storage credentials outside the recipe:
    *   For Amazon S3, use the standard AWS credential chain (ambient IAM role,
        SSO profile, or environment variables `AWS_ACCESS_KEY_ID`,
        `AWS_SECRET_ACCESS_KEY`, and `AWS_SESSION_TOKEN`).
    *   For Azure, place secrets in environment variables (for example
        `AZURE_STORAGE_KEY`) and reference them as `${AZURE_STORAGE_KEY}` in the
        recipe. Do not write credentials directly into the recipe.

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `base_path` | Required. Root storage path to scan for Delta Lake tables (`s3://...`, `abfss://...`, `https://<account>.blob.core.windows.net/...`, `az://...`, or a local directory). | `s3://acme-lake/warehouse` |
| `platform_instance` | Required. A name of your choice for this Delta Lake root. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `lake-prod` |
| `s3.aws_config.aws_region` | AWS region of the S3 bucket (when `base_path` is on S3). Remove the `s3` block for Azure or local paths. | `us-east-1` |
| `azure.account_name` | Azure storage account name (required for `az://` and `adl://` paths; optional when the host already names the account). | Commented out |
| `require_files` | Must stay `true` so the extractor reports `number_of_files`. | `true` |
| `version_history_lookback` | Number of Delta log commits inspected for operation history (not imported). Keep small (`1`). | `1` |

If you change `platform_instance` after an import, the connector stops, because
the entry group holds the entries of the earlier name.

The connector stops on a recipe that:

*   Does not set `base_path` to a non-empty path.
*   Sets `relative_path` (which strips the bucket or container prefix from
    dataset names and prevents building storage URIs and FQNs).
*   Does not set `require_files: true`.
*   Switches on `s3.use_s3_bucket_tags` or `s3.use_s3_object_tags`.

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

Delta Lake adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts no extractor warnings for Delta Lake: any warning or
failure stops the run. The extractor reports
`No metadata was produced by the source` when it finds no Delta tables; if no
records were written, the check for an empty result decides whether the run
continues (see `--allow-empty` in
[Run the connector](../README.md#run-the-connector)).

## Imported entries

Delta Lake has no catalog plane: tables are discovered directly by scanning
storage directories. The extractor emits `Folder` containers for each path
segment (including the bucket) and no bucket container; the connector skips all
`Folder` containers and places every `lakehouse-table` directly under
`lakehouse-instance`.

The examples below assume `platform_instance: lake-prod` and a table at
`warehouse/sales/orders`:

| Delta Lake object | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Storage root | `lakehouse-instance` | `instance/lake-prod` | *(omitted)* |
| Table on S3 (`s3://acme-lake/warehouse/sales/orders`) | `lakehouse-table` | `instance/lake-prod/tables/acme-lake~2Fwarehouse~2Fsales~2Forders` | `s3:acme-lake.warehouse/sales/orders` |
| Table on Azure (`abfss://warehouse@acmeaccount.dfs.core.windows.net/sales/orders`) | `lakehouse-table` | `instance/lake-prod/tables/warehouse~2Fsales~2Forders` | `abs:acmeaccount.warehouse.sales/orders` |
| Table on local disk (`/data/warehouse/sales/orders`) | `lakehouse-table` | `instance/lake-prod/tables/data~2Fwarehouse~2Fsales~2Forders` | *(omitted)* |

*   **Entry ID.** The table's full dataset path (without URI scheme) is encoded
    as one segment: ASCII letters, digits, `.`, `_`, and `-` are kept, and every
    other character (including `/`) is written as its UTF-8 bytes (`~XX`).
    `platform_instance` is never rewritten.
*   **Fully qualified name.** The `lakehouse-instance` entry has no FQN. Each
    table gets the registered storage FQN of its location URI (`s3:`, `abs:`,
    `gcs:`, or `hdfs:`, with `s3a://` and `s3n://` normalized to `s3://` and
    trailing `/` stripped). Segments containing `.`, `:`, a backtick, or
    whitespace are wrapped in backticks. For local paths (`file://` or plain
    filesystem paths), `fullyQualifiedName` is omitted.
*   **Entry source.** The system is `DELTA_LAKE`. For a table, `displayName` is
    the table's own name from Delta metadata (falling back to the directory base
    name), `resource` is
    `projects/PROJECT/instances/{platform_instance}/tables/{dataset_path}`
    (preserving the bucket and directory prefix, for example
    `projects/PROJECT/instances/lake-prod/tables/acme-lake/warehouse/sales/orders`),
    and `description` is the Delta table description when present.

### Properties

Every entry carries a `source-metadata` aspect with `system: DELTA_LAKE`,
`nativeType` (`INSTANCE` or `TABLE`), and `properties`. Raw extractor custom
properties such as `location` (which is the scan root rather than the table
location) and `table_creation_time` are not copied into `properties`.

| Property | Entry | Value | Present |
| :-- | :-- | :-- | :-- |
| `schema_source` | Table | `DECLARED` | When the entry has a non-empty schema |
| `schema_fields_omitted` | Table | Count (and names up to 4,096 bytes) of fields omitted because of Knowledge Catalog limits; `0` if none | When the entry has a non-empty schema |
| `description_omitted_chars` | Table | UTF-16 length of a description omitted for exceeding 2,000 characters | Only if omitted |

### Aspects

Optional aspects are written only when the extractor reports data for them, so
Knowledge Catalog keeps the last good value if a partial failure omits an
aspect:

| Aspect | Entry | Fields populated |
| :-- | :-- | :-- |
| `table-details` | Table | `tableFormat: DELTA` and `nativeTableFormat: DELTA`. `tableType` is not set. |
| `storage` (1P) | Table | `sourceUris` (rebuilt from the `base_path` scheme and the table's dataset path, never from the extractor's scan-root `location` property) and `service` (`S3`, `ABS`, `GCS`, `HDFS`, or `FILE`). |
| `data-layout` | Table | `locationFqn` (matching the table's storage FQN when available), `partitionFields` strictly parsed from `partition_columns`, and `fileCount` from `number_of_files`. |
| `table-snapshot` | Table | `currentSnapshotId` from Delta `version` (as a string) and `tableUuid` from Delta `id`. |
| `schema` (1P) | Table | Declared columns from the Delta transaction log when at least one field is present. |

### Fields and types

Columns are parsed from the Delta transaction log schema (including nested
struct and array columns encoded in v2 field paths):

*   `dataType` preserves the Hive-style type string reported by the extractor.
*   `metadataType` maps to `STRING`, `NUMBER`, `BOOLEAN`, `BYTES`, `TIMESTAMP`,
    `DATETIME`, `STRUCT`, or `OTHER`.
*   **Mode.** Array fields are marked `REPEATED`. Non-array fields do not set
    `mode` because the extractor does not report reliable column nullability for
    Delta Lake; `REQUIRED` is never inferred.
*   **Empty schemas.** A schema with zero fields is treated as not delivered
    and the `schema` aspect is omitted.
*   **Fields left out.** Fields with names Knowledge Catalog rejects (empty or
    containing `@` or `*`) and fields beyond 10,000 in one schema are omitted
    and counted in `schema_fields_omitted`.

## Metadata that is not imported

The following are in Delta Lake or its storage layer and not in Knowledge
Catalog:

*   Directory `Folder` containers emitted by the extractor.
*   Delta table operation history (`operation` aspects), older versions, and
    last-modified patch timestamps.
*   Protocol versions, Delta table configuration properties, table size in
    bytes, and row counts (not collected by the extractor).
*   Column comments (not collected by the extractor).
*   S3 bucket tags and S3 object tags (disabled by recipe rules).
*   Individual partition values and partition entries.
*   Table owners and access policies.
*   Lineage and data profiling statistics.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not
in the import file. For Delta Lake, this means:

*   Use one entry group and one recipe per `base_path` root. Two recipes with
    the same `platform_instance` and entry group delete each other's entries.
*   Change `base_path` with care: tables outside the new `base_path` are
    deleted on the next import.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; 2 MiB
for the `schema` aspect; and 120 KiB for other aspects. If an object exceeds a
limit, the connector stops the run without shortening names.

A description longer than 2,000 UTF-16 code units does not stop the run: the
connector omits the description and records `description_omitted_chars`.

## Limitations

*   **`table_pattern` has no effect in extractor 1.7.0.17.** The extractor logs a
    debug message for non-matching tables but still ingests them, so
    `table_pattern` cannot be used to exclude tables.
*   **Plain files next to table directories stop the run.** On local storage, a
    non-directory file inside `base_path` causes the extractor to fail with
    `Pipeline Error`. Directories that the Delta library does not recognize as a
    Delta table, and empty directories, are skipped silently.
*   **Column order is alphabetical and column comments are absent.** The
    extractor sorts fields by `fieldPath` and does not extract column comments.
*   **Some Delta types map to `OTHER`.** `short`, `byte`, `timestamp_ntz`, and
    `map` columns (or structs containing maps) are reported by the extractor
    without a recognized schema type.
*   **Local paths have no FQN.** Tables scanned from a local filesystem path
    carry `storage.service: FILE` and omit `fullyQualifiedName` and
    `data-layout.locationFqn`.
*   **Azure multi-table scans require static credentials.** When `base_path`
    points to an Azure folder containing multiple Delta tables, the extractor
    requires `account_key`, `sas_token`, or service principal credentials in
    `source.config.azure`.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
