# Import metadata from AWS Glue Data Catalog

This page describes how to import the metadata of an AWS Glue Data Catalog into
Knowledge Catalog with the Knowledge Catalog connector, and how the objects of
the catalog appear there. An import creates one entry for the Data Catalog (the
*source instance* of the README), one for each database, and one for each table
and view. Table entries carry their declared schema, storage location and
format, table format marker (Hive, Iceberg, Delta, or Hudi), open-format
metadata location, Lake Formation tags, and owner contacts where available.
View entries carry their schema, tags, and owner contacts, without view SQL
definitions. The [README](../README.md) covers what is common to all sources:
the prerequisites for Google Cloud, the flags, and the checks during a run.

The connector extracts the metadata with the AWS Glue source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source. For what
this dependency means for versions, recipes, output, and network access, see
[Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Create or choose an IAM principal (role or user) with read-only access to
    the Glue Data Catalog in the target region:

    *   `glue:GetDatabases`
    *   `glue:GetTables`
    *   `lakeformation:GetResourceLFTags` (optional, only when
        `extract_lakeformation_tags: true`)

    The extractor reads catalog metadata only. It reads no data files from
    Amazon S3 or other storage systems.

## Install the connector

Install the connector with the AWS Glue extra in an isolated, ephemeral Python
virtual environment or container, pinned to a signed release tag (replace `TAG`
with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[glue] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template, [glue.yaml](../kc_connector/recipes/glue.yaml),
    to `recipe.yaml`. The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/glue.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Provide AWS credentials through the standard AWS credential chain
    (ambient IAM role, SSO profile, or environment variables
    `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_SESSION_TOKEN`). Do
    not write AWS access keys into the recipe. To assume a dedicated IAM role,
    set `aws_role` in the recipe.

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `aws_region` | Required. AWS region of the Glue Data Catalog to extract. Recorded in `source-metadata.region` and in fully qualified names. | `us-east-1` |
| `platform_instance` | Required. A name of your choice for this Glue Data Catalog. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `analytics-prod` |
| `database_pattern.allow` | Databases to extract, as regular expressions | `^sales$` |
| `table_pattern.allow`, `table_pattern.deny` | Tables and views to include or exclude, as regular expressions on `DATABASE.TABLE` | `.*` / empty |
| `extract_lakeformation_tags` | Whether to extract Lake Formation tags attached to tables and views | `false` |

If you change `platform_instance` after an import, the connector stops, because
the entry group holds the entries of the earlier name.

The connector stops on a recipe that:

*   Sets `platform` or `catalog_to_platform_instance`.
*   Does not set `extract_transforms: false`, `include_view_lineage: false`,
    `emit_storage_lineage: false`, `ignore_resource_links: true`, and
    `extract_delta_schema_from_parameters: true`.
*   Switches on `emit_s3_lineage`, `extract_column_parameters`,
    `use_s3_bucket_tags`, `use_s3_object_tags`,
    `propagate_lakeformation_tags`, or `profiling`.

During conversion, the connector also stops if `aws_region` is missing or
empty, or if a Glue ARN region does not match `aws_region`.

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

AWS Glue adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts the following extractor warnings as normal for AWS Glue;
every other warning stops the run:

| Warning | Effect |
| :-- | :-- |
| `Failed to extract Lake Formation tags for table` | Affected entries are imported without `business-tags`; Knowledge Catalog keeps their previous tags. |
| `View has no SQL definition` | None; view SQL definitions are not imported. |
| `Failed to decode Presto view definition` | None; view SQL definitions are not imported. |
| `Could not parse delta schema for table` | Affected Delta tables are imported without `schema`; Knowledge Catalog keeps their previous schema. |

The extractor reports `No metadata was produced by the source` when it finds
nothing. If no records were written, the check for an empty result decides
whether the run continues; see `--allow-empty` in
[Run the connector](../README.md#run-the-connector).

## Imported entries

The examples are for the table `orders` and the view `recent_orders` in the
database `sales`, in account `123456789012` and region `us-east-1`, with
`platform_instance: analytics-prod`.

| AWS Glue object | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Data Catalog | `lakehouse-instance` | `instance/analytics-prod` | `aws_glue:catalog:us-east-1.123456789012` |
| Database | `lakehouse-namespace` | `instance/analytics-prod/namespaces/sales` | `aws_glue:database:us-east-1.123456789012.sales` |
| Table | `lakehouse-table` | `instance/analytics-prod/namespaces/sales/tables/orders` | `aws_glue:table:us-east-1.123456789012.sales.orders` |
| View | `lakehouse-view` | `instance/analytics-prod/namespaces/sales/views/recent_orders` | `aws_glue:table:us-east-1.123456789012.sales.recent_orders` |

*   **Entry ID.** The connector keeps ASCII letters, digits, `.`, `_`, and `-`
    of a database, table, or view name and writes every other character as its
    UTF-8 bytes (`~XX`). It never rewrites `platform_instance`.
*   **Fully qualified name.** The region and 12-digit AWS account ID come from
    `aws_region` and the Glue ARNs in `qualifiedName`. If no entity carries a
    Glue ARN with an account ID, `fullyQualifiedName` is omitted from all
    entries. A segment containing `.`, `:`, a backtick, or whitespace is
    wrapped in backticks.
*   **Entry source.** The system is `AWS_GLUE`. The display name is the name in
    Glue; for the Data Catalog, it is `platform_instance`. The resource is the
    project-prefixed path, for example
    `projects/PROJECT/instances/analytics-prod/namespaces/sales/tables/orders`.
    Descriptions come from the Glue database or table `Description` field. Valid
    Lake Formation tags are also written to `entrySource.labels`.

### Properties

Every entry carries a `source-metadata` aspect with `system: AWS_GLUE`,
`nativeType` (`DATA_CATALOG`, `DATABASE`, `TABLE`, or `VIEW`), `region`, and
`properties`. Table properties pass through a strict allow-list so arbitrary
Glue table parameters cannot leak credentials, view SQL, or oversized values.

| Property | Entry | Value | Present |
| :-- | :-- | :-- | :-- |
| `schema_source` | Table, view | `DECLARED` | When the entry has a non-empty schema |
| `schema_fields_omitted` | Table, view | Count (and names up to 4,096 bytes) of fields omitted because of Knowledge Catalog limits; `0` if none | When the entry has a non-empty schema |
| `classification`, `compressionType`, `serde_serialization_library`, `OutputFormat`, `bucket_columns`, `BucketColumns`, `sort_columns`, `SortColumns`, `number_of_buckets`, `NumberOfBuckets`, `compressed`, `Compressed`, `typeOfData`, `delimiter`, `skip.header.line.count` | Table | Allow-listed Glue storage descriptor and parameter values | When reported by Glue |
| `description_omitted_chars` | Database, table, view | UTF-16 length of a description omitted for exceeding 2,000 characters | Only if omitted |

### Aspects

Optional aspects are written only when the extractor reports data for them, so
Knowledge Catalog keeps the last good value if a partial failure omits an
aspect:

| Aspect | Entry | Fields populated |
| :-- | :-- | :-- |
| `table-details` | Table | `tableFormat` (`ICEBERG`, `DELTA`, `HUDI`, `HIVE`, or `OTHER`) and `nativeTableFormat`, taken strictly from `table_type` and `spark.sql.sources.provider`. Never guessed from `InputFormat` or `metadata_location`. `tableType` is not set. |
| `storage` (1P) | Table | `sourceUris` from `Location`, `service` from URI scheme (`S3`, `ABS`, `HDFS`, `GCS`, `FILE`), `format` from `InputFormat` (`PARQUET`, `ORC`, `AVRO`, `TEXT`, `JSON`), `sizeBytes` from `totalSize`, and `numItems` from `numRows`. |
| `data-layout` | Table | `locationFqn` built from the normalized `Location` URI (`s3a://` and `s3n://` normalized to `s3://`, trailing `/` stripped), and `nativeFormat` from `InputFormat`. This `locationFqn` matches the `fullyQualifiedName` of the corresponding S3 fileset entry. `partitionFields` is not set. |
| `table-snapshot` | Table | `metadataLocation` from the `metadata_location` parameter when present. |
| `business-tags` | Table, view | Lake Formation tags attached directly to the table or view. |
| `contacts` (1P) | Table, view | Owner identity (`role: owner`) from Glue's `Owner` field. |
| `schema` (1P) | Table, view | Declared columns when at least one field is present. |

### Fields and types

Columns are parsed from the extractor's schema metadata (including nested
struct and array columns encoded in v2 field paths):

*   `dataType` preserves the native Hive/Glue type string reported by the
    extractor.
*   `metadataType` maps to `STRING`, `NUMBER`, `BOOLEAN`, `BYTES`, `TIMESTAMP`,
    `DATETIME`, `STRUCT`, or `OTHER`.
*   **Mode.** Array fields are marked `REPEATED`. Non-array fields do not set
    `mode` because Glue does not report reliable column nullability; `REQUIRED`
    is never inferred.
*   **Empty schemas.** A schema with zero fields is treated as not delivered
    and the `schema` aspect is omitted.
*   **Fields left out.** Fields with names Knowledge Catalog rejects (empty or
    containing `@` or `*`) and fields beyond 10,000 in one schema are omitted
    and counted in `schema_fields_omitted`.

## Metadata that is not imported

The following are in AWS Glue and not in Knowledge Catalog:

*   View SQL definitions (`ViewOriginalText`, `ViewExpandedText`, and
    `viewProperties`). View definitions are intentionally excluded for security
    reasons.
*   AWS Glue jobs, workflows, triggers, and crawlers (these belong to the ETL
    category).
*   Lake Formation resource links (`ignore_resource_links: true` is required).
*   Partition columns as typed `data-layout.partitionFields` (Glue emits
    partition keys only as trailing schema columns without a partition flag)
    and individual partition values.
*   Table type (`MANAGED` vs `EXTERNAL`): the extractor reports only whether an
    entity is a table or a view.
*   S3 bucket tags, S3 object tags, and Lake Formation tags propagated from
    databases.
*   Column parameters, column statistics, profiling metrics, and lineage
    (storage lineage and view lineage).
*   Glue functions and Lake Formation access policies.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not
in the import file. For AWS Glue, this means:

*   Use one entry group and one recipe per Glue Data Catalog (account and
    region). Two recipes with the same `platform_instance` and entry group
    delete each other's entries.
*   Change `database_pattern` or `table_pattern` with care: entries that are
    filtered out on a later run are deleted.
*   Keep the IAM permissions of the extraction principal stable. If access to a
    database is revoked and the API omits it without an error, the import
    deletes its entries.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry
ID, a fully qualified name, and a resource; 500 characters for a display name;
2 MiB for the `schema` aspect; and 120 KiB for other aspects. If an object
exceeds a limit, the connector stops the run without shortening names. Exclude
the object with `database_pattern` or `table_pattern` to import the rest.

A description longer than 2,000 UTF-16 code units does not stop the run: the
connector omits the description and records `description_omitted_chars`.

## Limitations

*   **Partition columns are not marked.** Glue partition keys appear as regular
    columns in `schema`, and `data-layout.partitionFields` is not populated.
*   **Table statistics may be stale.** `storage.sizeBytes` and
    `storage.numItems` reflect the `totalSize` and `numRows` parameters stored
    in Glue, which are updated only when statistics are collected.
*   **Only direct table tags are imported.** Database-level Lake Formation tag
    propagation and S3 bucket/object tags are disabled by recipe rules.
*   **Catalog-plane and storage-plane entries are separate.** Importing both
    AWS Glue and Amazon S3 creates separate entries in separate entry groups,
    joined by matching `data-layout.locationFqn` and S3 `fullyQualifiedName`.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
