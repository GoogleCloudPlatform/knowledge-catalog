# Import metadata from Kafka

This page describes how to import the metadata of an Apache Kafka cluster
(including Confluent Platform, Confluent Cloud, Amazon MSK, Redpanda, Aiven, and
Azure Event Hubs using the Kafka API) into Knowledge Catalog with the Knowledge
Catalog connector, and how the cluster and its topics appear there. An import
creates one entry for the cluster (the *source instance* of the README) and one
for each topic. When a Confluent-compatible Schema Registry is configured, each
topic with a matching subject also receives its value schema and key schema
facts. The [README](../README.md) covers what is common to all sources: the
prerequisites for Google Cloud, the flags, and the checks during a run.

The connector extracts the metadata with the Kafka source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source. For what
this dependency means for versions, recipes, output, and network access, see
[Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Create or choose a read-only Kafka principal with `DESCRIBE` and
    `DESCRIBE_CONFIGS` permissions on every topic in scope (plus `DESCRIBE` on
    the cluster). The extractor never reads topic messages because message
    sampling and profiling are disabled.
*   If your cluster uses a Confluent-compatible Schema Registry, make sure the
    machine can reach the registry and, if authentication is enabled, prepare
    read-only registry credentials.

## Install the connector

Install the connector with the Kafka extra in an isolated, ephemeral Python
virtual environment or container, pinned to a signed release tag (replace `TAG`
with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[kafka] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template, [kafka.yaml](../kc_connector/recipes/kafka.yaml),
    to `recipe.yaml`. The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/kafka.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Put the Kafka password into the environment variable `KAFKA_PASSWORD`, where
    the template reads it. Do not write credentials into the recipe.

    ```bash
    export KAFKA_PASSWORD='YOUR_KAFKA_PASSWORD'
    ```

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `connection.bootstrap` | Comma-separated Kafka broker addresses (`host:port`). The first address is used in fully qualified names (including loopback addresses). | `broker1.example.com:9092` |
| `connection.schema_registry_url` | URL of a Confluent-compatible Schema Registry (`https://` by default; use `http://` only for local testing). Omit if the cluster has no registry. | `https://schema-registry.example.com:8081` |
| `connection.consumer_config` | `librdkafka` security and SASL settings (`security.protocol`, `ssl.ca.location`, `sasl.mechanism`, `sasl.username`, `sasl.password`). Use `SASL_PLAINTEXT` only for local testing. | `SASL_SSL` / `SCRAM-SHA-512` |
| `platform_instance` | Required. A name of your choice for the Kafka cluster. Do not use a host name: choose a name that stays the same when brokers change. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `shop-events` |
| `topic_patterns.allow` / `deny` | Regular expressions selecting which topics to extract. Internal topics matching `^_.*` are denied by default. | Allow `^shop\..*`, deny `^_.*` |
| `disable_topic_record_naming_strategy` | Required to be `true`. Prevents the extractor from matching another topic's schema by prefix. | `true` |
| `topic_subject_map` | Optional mapping of `<topic>-value` or `<topic>-key` to a Schema Registry subject name (required for `RecordNameStrategy`). | `shop.inventory-value: com.example.shop.InventoryAdjusted` |

The connector also requires `schema_resolution.enabled`, `profiling.enabled`,
`ingest_schemas_as_entities`, and `confluent_catalog.enabled` to remain `false`
(or unset).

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

Kafka adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts one extractor warning as normal and continues; any other
warning stops the run:

*   `Unable to find a matching subject name for the topic in the schema
    registry`: a topic has no matching schema in the Schema Registry and is
    imported without schema aspects.

### Example output

This example is the output of the second command for a cluster with nine topics
and an empty entry group. Names are placeholders.

```text
reading the recipe recipe.yaml
recipe: source kafka, platform_instance shop-events
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
extractor warning accepted as normal for this source: Unable to find a matching subject name for the topic in the schema registry: ...
extraction: 54 records for 11 entities, no failure
left out by a rule of the profile: 2 x tag entity
extractor output not used: 9 x browsePathsV2, 9 x status
conversion: 10 entries
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (10 entries)
uploading the import file to gs://BUCKET/kafka/shop-events/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

## Imported entries

The examples are for the topic `shop.orders`, with
`platform_instance: shop-events` and
`connection.bootstrap: broker1.example.com:9092`.

| Kafka | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Cluster | `streaming-cluster` | `cluster/shop-events` | ``kafka:`broker1.example.com:9092` `` |
| Topic | `streaming-topic` | `cluster/shop-events/topics/shop.orders` | ``kafka:`broker1.example.com:9092`.`shop.orders` `` |

*   **Entry ID.** The connector keeps ASCII letters, digits, `.`, `_`, and `-`
    of a topic name and writes every other character as its UTF-8 bytes, each
    byte as `~` and two uppercase hexadecimal digits: `a b` becomes `a~20b`. It
    never rewrites `platform_instance`.
*   **Fully qualified name.** Uses the first `host:port` from
    `connection.bootstrap` (including loopback addresses such as
    `localhost:9092`). Segments containing `.`, `:`, a backtick, or whitespace
    are wrapped in backticks. If `connection.bootstrap` is empty or omitted,
    the connector omits `fullyQualifiedName` and prints how many entries had it
    omitted.
*   **Entry source.** `entrySource.system` is `KAFKA`. The display name is the
    topic name (or `platform_instance` for the cluster), unchanged. The resource
    is `projects/PROJECT/clusters/platform_instance` for the cluster and
    `projects/PROJECT/clusters/platform_instance/topics/topic` for a topic,
    taking `PROJECT` from `--entry-group`. When an Avro value schema carries a
    top-level `doc` or a JSON Schema carries a top-level `description`, it is
    written to `entrySource.description`. Avro record `tags` are written only
    to `business-tags`.

### Aspects and properties

Every entry carries the required `source-metadata` aspect (`system: KAFKA`,
`nativeType: CLUSTER` or `TOPIC`, plus `properties.schema_namespace` when an
Avro `namespace` or Protobuf `package` is present, and `properties.externalUrl`
when the recipe sets `external_url_base`). Topics carry optional aspects whose
fields are all optional so partial metadata still imports cleanly:

| Aspect | Present on a topic when | Fields |
| :-- | :-- | :-- |
| `topic-config` | Any partition, replication, `DescribeConfigs`, or schema config field is reported | `partitionCount`, `replicationFactor`, `retentionMs`, `retentionBytes`, `cleanupPolicy` (`DELETE`, `COMPACT`, `COMPACT_DELETE`, `OTHER`), `nativeCleanupPolicy`, `minInSyncReplicas`, `maxMessageBytes`, `uncleanLeaderElection`, `schemaRegistry`, `valueSubject`, `valueFormat`, `keyFormat`, `keyFields` |
| `schema` (1P) | Schema Registry returns a value schema with fields | Nested value fields (`name`, `dataType`, `metadataType`, `mode`, `description`, `defaultValue`, `annotations` with `enum_values`, `fields`) |
| `business-tags` | Avro record or schema field carries `tags` | `tags` list of `{tagKey, tagValue: ""}`; field-level tags attach at `business-tags@Schema.<field_path>` |

### Fields and types

Value schema fields (Avro, Protobuf, and JSON Schema) go into the 1P `schema`
aspect (including `defaultValue` and `annotations["enum_values"]`); field-level
governance tags attach as column-scoped `business-tags@Schema.<field_path>`
aspects; message key fields go into `topic-config.keyFields`.

| Extractor type class | `metadataType` | `mode` | Example `dataType` |
| :-- | :-- | :-- | :-- |
| `StringType` | `STRING` | `NULLABLE` | `string`, `string (uuid)`, `string(email)` |
| `NumberType` | `NUMBER` | `NULLABLE` | `int`, `long`, `double`, `bytes (decimal(10,2))` |
| `BooleanType` | `BOOLEAN` | `NULLABLE` | `boolean` |
| `BytesType`, `FixedType` | `BYTES` | `NULLABLE` | `bytes`, `fixed` |
| `TimeType` | `TIMESTAMP` | `NULLABLE` | `long (timestamp-millis)` |
| `DateType` | `DATETIME` | `NULLABLE` | `int (date)` |
| `EnumType` | `STRING` | `NULLABLE` | `enum`, `enum shop.fulfillment.Shipment.Carrier` |
| `RecordType` | `STRUCT` | `NULLABLE` | `Customer`, `google.protobuf.Timestamp` |
| `ArrayType` | `STRUCT` with nested fields, else `OTHER` | `REPEATED` | `array` |
| `MapType` | `OTHER` | `NULLABLE` | `map<string,string>`, `map(str,string)` |
| `UnionType` | `STRUCT` with nested fields (such as `oneof` branches), else `OTHER` | `NULLABLE` | `oneof`, `union` |
| `NullType`, unknown | `OTHER` | `NULLABLE` | Source type label |

*   **Mode.** `REQUIRED` is never inferred; repeated fields get `REPEATED` and
    all other fields get `NULLABLE`.
*   **Fields that are left out.** Knowledge Catalog rejects a field path that
    contains `@` or `*` or has an empty segment, and accepts at most 10,000
    fields per schema. Omitted fields are counted in
    `source-metadata.properties.schema_fields_omitted`.

## Metadata that is not imported

*   Older Schema Registry versions, schema IDs, and compatibility modes (only
    the latest version is extracted).
*   Consumer groups, offsets, lag, ACLs, quotas, and broker lists.
*   Topic configs beyond the keys in `topic-config`.
*   Subjects registered under `TopicRecordNameStrategy` (not matched by the
    extractor).
*   Key subject names, Protobuf comments, Protobuf wire field numbers/imports,
    and verbatim raw schema text (look up via `schemaRegistry` and
    `valueSubject`).
*   Kafka Connect connectors (out of scope for this source).

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file:

*   Use one entry group and one recipe for each Kafka cluster.
*   Change `topic_patterns` with care: filtering out a previously imported topic
    deletes its entry on the next import.

## Size limits

Knowledge Catalog limits an entry ID, fully qualified name, and resource to
4,000 characters; a display name to 500 characters; a description to 2,000
characters; the `schema` aspect to 2 MiB; and each connector aspect
(`source-metadata`, `topic-config`, `business-tags`) to 120 KiB. A longer
description is left out, and the property `description_omitted_chars` gives its
length.

## Limitations

*   **Missing `DESCRIBE` permissions are silent.** If the Kafka principal lacks
    `DESCRIBE` on some topics, the broker omits them without an error; only the
    deletion check catches a drop above `--max-delete-percent`.
*   **Partial `DescribeConfigs` or Schema Registry failures.** Under
    `INCREMENTAL` aspect sync, omitted aspects keep their last values—so when a
    Schema Registry failure omits `schema` and `business-tags`, Knowledge
    Catalog retains them. However, because `topic-config` combines topic-listing
    fields (`partitionCount`, `replicationFactor`), `DescribeConfigs` settings,
    and schema-config fields (`schemaRegistry`, `valueSubject`, `valueFormat`,
    `keyFormat`, `keyFields`), a run that still receives topic-listing fields
    emits `topic-config` and replaces it in full (clearing prior
    `DescribeConfigs` or schema-config fields, along with
    `entrySource.description` and `source-metadata.properties.schema_namespace`
    on registry failure) until the next complete run.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
