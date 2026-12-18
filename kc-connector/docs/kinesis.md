# Import metadata from Amazon Kinesis

This page describes how to import the metadata of Amazon Kinesis Data Streams in
one AWS account and region into Knowledge Catalog with the Knowledge Catalog
connector, and how the account/region cluster and its data streams appear there.
An import creates one cluster entry (the *source instance* of the README) and
one topic entry per Kinesis Data Stream. When AWS Glue Schema Registry is
enabled, streams with a matching Avro, JSON Schema, or Protobuf schema also
receive their value schema fields. The [README](../README.md) covers what is
common to all sources: the prerequisites for Google Cloud, the flags, and the
checks during a run.

The connector extracts the metadata with the Kinesis source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source. For what
this dependency means for versions, recipes, output, and network access, see
[Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Configure read-only AWS credentials (via environment variables, IAM role, or
    AWS SSO profile) with these permissions:
    *   `kinesis:ListStreams`
    *   `kinesis:DescribeStream`
    *   `kinesis:ListTagsForStream` (when `extract_tags: true`)
    *   `glue:GetSchemaVersion` (when `glue_schema_registry.enabled: true`)
*   The extractor never reads stream records.

## Install the connector

Install the connector with the Amazon Kinesis extra in an isolated, ephemeral
Python virtual environment or container, pinned to a signed release tag
(replace `TAG` with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[kinesis] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template,
    [kinesis.yaml](../kc_connector/recipes/kinesis.yaml), to `recipe.yaml`. The
    template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/kinesis.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Provide AWS credentials through the environment or an IAM role rather than
    writing access keys into the recipe:

    ```bash
    export AWS_ACCESS_KEY_ID='YOUR_ACCESS_KEY_ID'
    export AWS_SECRET_ACCESS_KEY='YOUR_SECRET_ACCESS_KEY'
    ```

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `aws_config.aws_region` | AWS region to extract. Recorded in `source-metadata.region` on every entry and in fully qualified names. | `us-east-1` |
| `platform_instance` | Required. A name of your choice for this AWS account and region. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `shop-kinesis` |
| `include_firehose` | Must stay `false`. Amazon Data Firehose delivery streams are not supported by this connector. | `false` |
| `stream_pattern.allow` / `deny` | Regular expressions selecting which streams to extract or leave out. | Allow `^shop-.*`; `deny` commented out |
| `extract_tags` | Extract AWS resource tags as `business-tags`. | `true` |
| `glue_schema_registry` | Optional AWS Glue Schema Registry integration (`enabled`, `registry_name`, `use_naming_convention`, `stream_schema_map`). If you do not use AWS Glue Schema Registry, delete the whole block: the extractor refuses `enabled: false` while the other settings remain. | Enabled for `shop-registry` |

The connector also requires `include_streams` to stay `true` (or unset).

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

Kinesis adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

### Example output

This example is the output of the second command for four streams in `us-east-1`
and an empty entry group. Names are placeholders.

```text
reading the recipe recipe.yaml
recipe: source kinesis, platform_instance shop-kinesis
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
extraction: 38 records for 9 entities, no failure
left out by a rule of the profile: 1 x region container
left out by a rule of the profile: 4 x tag entity
extractor output not used: 5 x browsePathsV2, 4 x container, 5 x status
conversion: 5 entries
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (5 entries)
uploading the import file to gs://BUCKET/kinesis/shop-kinesis/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

## Imported entries

The examples are for the stream `shop-orders` in AWS account `123456789012` and
region `us-east-1`, with `platform_instance: shop-kinesis`.

| Amazon Kinesis | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Account and region | `streaming-cluster` | `cluster/shop-kinesis` | `kinesis:us-east-1.123456789012` |
| Data stream | `streaming-topic` | `cluster/shop-kinesis/topics/shop-orders` | `kinesis:us-east-1.123456789012.shop-orders` |

*   **Entry ID.** The connector keeps ASCII letters, digits, `.`, `_`, and `-`
    of a stream name and encodes every other character as `~` plus uppercase
    UTF-8 hex bytes. It never rewrites `platform_instance`.
*   **Fully qualified name.** Derived from each stream's AWS ARN
    (`arn:aws:kinesis:{region}:{account}:stream/{name}`): region first, then
    12-digit AWS account ID, then stream name. When no stream ARN is present
    (for example an empty run with `--allow-empty`), `fullyQualifiedName` is
    omitted.
*   **Entry source.** `entrySource.system` is `KINESIS`. The display name is the
    stream name (or `platform_instance` for the cluster). The resource is
    `projects/PROJECT/clusters/platform_instance` for the cluster and
    `projects/PROJECT/clusters/platform_instance/topics/stream` for a stream,
    taking `PROJECT` from `--entry-group`. The extractor's synthesized
    `"Kinesis Data Stream {name}"` description is never copied; only real
    documentation from an Avro `doc` or JSON Schema `description` in AWS Glue
    Schema Registry is written to `entrySource.description`. AWS resource tags
    are written only to `business-tags`.

### Aspects and properties

Every entry carries the required `source-metadata` aspect (`system: KINESIS`,
`nativeType: CLUSTER` or `DATA_STREAM`, and `region` set to the AWS region). On
streams, `source-metadata.properties` also records `stream_mode` (`PROVISIONED`
or `ON_DEMAND`), `externalUrl` (the AWS Console stream URL), and, when a schema
carries an Avro `namespace` or Protobuf `package`, `schema_namespace`.

| Aspect | Present on a stream when | Fields |
| :-- | :-- | :-- |
| `topic-config` | Any stream description or Glue Schema Registry field is reported | `partitionCount` (`shard_count`), `retentionMs` (`retention_hours` × 3,600,000), `status` (`stream_status`), `encryption` (`encryption_type`), and when a Glue schema is attached: `schemaRegistry` (`GLUE_SCHEMA_REGISTRY`) and `valueFormat` (`AVRO`, `JSON`, `PROTOBUF`, `OTHER`) |
| `schema` (1P) | AWS Glue Schema Registry returns a schema with fields | Nested value fields (`name`, `dataType`, `metadataType`, `mode`, `description`, `defaultValue`, `annotations` with `enum_values`, `fields`) |
| `business-tags` | Stream has AWS resource tags or an Avro field carries `tags` | `tags` list of `{tagKey, tagValue}` split on the first `:` of each AWS tag; field-level Avro tags attach at `business-tags@Schema.<field_path>` |

### Fields and types

Glue Schema Registry schemas (Avro, JSON Schema, and Protobuf) follow the same
type mapping as the [Kafka source](kafka.md#fields-and-types): nested records
become `STRUCT`, arrays become `REPEATED`, logical timestamps become
`TIMESTAMP`, enums record their allowed symbols in `annotations["enum_values"]`,
and field defaults go into `defaultValue`. `REQUIRED` is never inferred.

## Metadata that is not imported

*   Amazon Data Firehose delivery streams and their lineage (`include_firehose`
    must stay `false`).
*   Enhanced fan-out consumers, shard hash-key ranges, and CloudWatch metrics.
*   KMS key ARNs (`key_id`).
*   Older Glue Schema Registry versions, schema compatibility settings, and
    verbatim raw schema text.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file:

*   Use one entry group and one recipe for each AWS account and region.
*   Change `stream_pattern` with care: filtering out a previously imported
    stream deletes its entry on the next import.

## Size limits

Knowledge Catalog limits an entry ID, fully qualified name, and resource to
4,000 characters; a display name to 500 characters; a description to 2,000
characters; the `schema` aspect to 2 MiB; and each connector aspect
(`source-metadata`, `topic-config`, `business-tags`) to 120 KiB. A longer
description is left out, and `description_omitted_chars` records its length.

## Limitations

*   **One region per recipe.** The extractor scans one AWS region per run; use
    separate recipes and entry groups for multiple regions.
*   **Glue Schema Registry misses with `use_naming_convention: true` are
    silent.** When `use_naming_convention` is enabled and no schema matches a
    stream's name, the stream is imported without schema aspects and without a
    warning. An explicit `stream_schema_map` entry that fails to resolve emits a
    warning and stops the run.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
