# Import metadata from Azure Blob Storage

This page describes how to import the metadata of an Azure Blob Storage (ABS)
container into Knowledge Catalog with the Knowledge Catalog connector, and how
the storage account, container, and filesets appear there. An import creates one
entry for the storage account (the *source instance* of the README), one for the
container, and one for each blob or folder fileset matched by `path_specs`.
Intermediate virtual directory (`Folder`) containers are not imported. Each
fileset carries its inferred schema (when non-empty), storage location and
format, data layout (including partition columns and single-blob file counts),
and optional single-blob tags. The [README](../README.md) covers what is common
to all sources: the prerequisites for Google Cloud, the flags, and the checks
during a run.

The connector extracts the metadata with the Azure Blob Storage (`abs`) source
of the open-source DataHub ingestion library, which this page calls the
extractor. The settings under `source.config` in the recipe are the settings of
that source. For what this dependency means for versions, recipes, output, and
network access, see [Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Prepare read-only credentials for the Azure storage account and container:
    an account key, a container/account SAS token with Read and List
    permissions, or an Entra ID service principal with the **Storage Blob Data
    Reader** role.
*   The extractor lists blobs, reads blob index tags when `use_abs_blob_tags` is
    enabled, and downloads sampled files to infer schemas.

## Install the connector

Install the connector with the Azure Blob Storage extra in an isolated, ephemeral Python
virtual environment or container, pinned to a signed release tag (replace `TAG`
with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[abs] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template, [abs.yaml](../kc_connector/recipes/abs.yaml), to
    `recipe.yaml`. The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/abs.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Export your Azure credential in the environment variable referenced by the
    template (for example `AZURE_STORAGE_ACCOUNT_KEY`). Never write a key, SAS
    token, client secret, or connection string into the recipe.

    ```bash
    export AZURE_STORAGE_ACCOUNT_KEY='KEY'
    ```

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `platform_instance` | Required. A name of your choice for the storage account. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `azure-lake-prod` |
| `azure_config.account_name` | Required. Name of the Azure storage account. Used in fully qualified names (`abs:{account}...`) and `storage.sourceUris`. | `mystorageaccount` |
| `azure_config.container_name` | Required. Container to scan. One recipe reads one container. | `lake-raw` |
| `path_specs` | Required. List of `https://{account}.blob.core.windows.net/{container}/...` URL patterns and `file_types`. | Partitioned Parquet folder + CSV blobs |
| `use_abs_blob_tags` | Optional. Extract blob index tags on single-blob filesets. Keep `false` if any path spec matches a folder fileset; see [Limitations](#limitations). | `false` |

The connector stops on a recipe that does not set
`add_partition_columns_to_schema` to `true`, or that sets `platform`, or that
switches on `profiling.enabled`, `use_abs_container_properties`, or
`use_abs_blob_properties`.

## Run the connector

1.  Optional: run the connector without `--bucket` to check the recipe, write
    the import file locally, and preview any deletions:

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

The connector accepts the extractor warning `Could not infer schema for file` as
normal: that fileset is imported without a `schema` aspect (and keeps any
previously imported schema in Knowledge Catalog). Any other warning or any
failure stops the run.

## Imported entries

The examples are for storage account `mystorageaccount`, container `lake-raw`,
partitioned folder fileset `events`, and single-blob fileset
`ref/countries.csv`, with `platform_instance: azure-lake-prod`.

| ABS object | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Storage account | `lakehouse-instance` | `instance/azure-lake-prod` | `abs:mystorageaccount` |
| Container | `lakehouse-bucket` | `instance/azure-lake-prod/buckets/lake-raw` | `abs:mystorageaccount.lake-raw` |
| Folder fileset | `lakehouse-fileset` | `instance/azure-lake-prod/buckets/lake-raw/filesets/events` | `abs:mystorageaccount.lake-raw.events` |
| Single-blob fileset | `lakehouse-fileset` | `instance/azure-lake-prod/buckets/lake-raw/filesets/ref~2Fcountries.csv` | ``abs:mystorageaccount.lake-raw.`ref/countries.csv` `` |

*   **Intermediate folders are not imported.** Virtual directories (`Folder`
    containers) carry only their name and are skipped. Each fileset's parent is
    its container entry, and its full path below the container is preserved in
    its entry ID, `entrySource.resource`, `storage.sourceUris`, and
    `fullyQualifiedName`.
*   **Entry source.** `system` is `AZURE_BLOB_STORAGE`. `displayName` is the
    file basename or folder table name (`countries.csv`, `events`). `resource`
    is
    `projects/PROJECT/instances/{platform_instance}/buckets/{container}/filesets/{path}`
    so the full path below the container is preserved (for example
    `projects/PROJECT/instances/azure-lake-prod/buckets/lake-raw/filesets/ref/countries.csv`).

### Aspects and properties

Every entry carries `source-metadata` with `system: AZURE_BLOB_STORAGE` and
`nativeType` set to `ACCOUNT`, `CONTAINER`, or `FILESET`. Fileset entries also
carry optional aspects when delivered:

*   **`source-metadata.properties`:** `schema_source` (`INFERRED`),
    `schema_inferred_from` (the sampled blob URL, only when a non-empty schema
    was delivered), and `schema_fields_omitted`.
*   **`storage` (1P):** `service: ABS`, `sourceUris`
    (`["https://{account}.blob.core.windows.net/{container}/{path}"]`), `format`
    mapped from the file extension (`PARQUET`, `ORC`, `AVRO`, `CSV`, `JSON`,
    `TEXT`), and `sizeBytes` for single-blob filesets only.
*   **`data-layout`:** `locationFqn` (equal to the fileset's FQN, used to join
    storage-plane filesets with catalog-plane tables), `nativeFormat` (lower-case
    file extension), `partitionFields` (from schema fields marked as partitioning
    keys), and `fileCount` for single-blob filesets only.
*   **`business-tags` and `entrySource.labels`:** from blob index tags on
    single-blob filesets when `use_abs_blob_tags: true`.
*   **`schema` (1P):** inferred columns, sorted alphabetically by the extractor.
    Omitted when inference fails or yields zero fields (for example 0-byte
    blobs). Dotted field paths in `json`, `jsonl`, and `ndjson` files are split
    into nested `STRUCT` fields. Nullability is not reliable from inference, so
    `REQUIRED` is never set.

## Metadata that is not imported

*   Intermediate virtual directory (`Folder`) containers.
*   Total file count and total byte size for folder filesets (the extractor only
    reports counts for sampled partitions, or omits them while sampling is on).
*   Nested columns of Parquet files (the extractor reports a nested Parquet
    column as a single field with the Arrow type text).
*   Container properties, raw blob properties, access tiers, encryption,
    versioning, and RBAC/ACL policies.
*   `operation` aspects, last-modified timestamps, profiling statistics, and
    lineage.

## Entries that an import deletes

Use one entry group and one recipe per storage account and container. Changing
`path_specs` or `file_types` causes the next import to delete any previously
imported filesets that are no longer matched.

## Limitations

*   **HTTPS URLs only in `path_specs`.** Every `path_specs[].include` entry must
    use `https://{account}.blob.core.windows.net/{container}/...`. Other schemes
    such as `abfss://` are treated as local paths by the extractor and fail.
*   **Do not spell out partition folders in `path_specs`.** End folder specs
    with `{table}` and wildcards (for example `/{table}/*/*/*.parquet`).
    Spelling out `key={variable}` partition segments with default sampling
    returns zero entities with exit status 0.
*   **`use_abs_blob_tags: true` cannot be combined with folder filesets.** In
    extractor version 1.7.0.17, `get_abs_tags` calls `get_blob_client(blob=None)`
    for folder filesets and raises `ValueError: Please specify a container name
    and blob name`. Keep `use_abs_blob_tags: false` in recipes that include
    folder filesets; use a separate single-blob recipe if you need blob tags.
*   **One container per recipe.** The extractor scans a single
    `azure_config.container_name` per recipe.
*   **0-byte blobs and unreadable files.** A 0-byte blob produces a fileset
    entry without a `schema` aspect and without a warning. A corrupt file emits
    the accepted warning `Could not infer schema for file` and is imported
    without a `schema` aspect. If no entities are produced, pass `--allow-empty`
    to allow an empty import (see
    [Run the connector](../README.md#run-the-connector)).
*   **The extractor is marked beta upstream.** Tested against a local Azure Blob
    Storage REST emulator with `acryl-datahub==1.7.0.17`.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.

## Size limits

Knowledge Catalog caps descriptions at 2,000 UTF-16 code units, schemas at
10,000 fields, and entry aspect payloads at 120 KiB. Over-long descriptions are
omitted and recorded in `description_omitted_chars`; omitted schema fields are
counted in `schema_fields_omitted`.
