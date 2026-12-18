# Import metadata from Apache Pulsar

This page describes how to import the metadata of an Apache Pulsar cluster into
Knowledge Catalog with the Knowledge Catalog connector, and how its cluster,
tenants, namespaces, and topics appear there. An import creates one entry for
the cluster (the *source instance* of the README), one for each tenant and
namespace that holds imported topics, and one for each topic. When a topic has
an Avro or JSON schema registered in Pulsar's built-in schema registry, its
fields and schema metadata are imported as well. The [README](../README.md)
covers what is common to all sources: the prerequisites for Google Cloud, the
flags, and the checks during a run.

The connector extracts the metadata with the Pulsar source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source. For what
this dependency means for versions, recipes, output, and network access, see
[Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Make sure the machine can reach Pulsar's Admin REST API (`web_service_url`,
    usually port `8080` or `8443`).
*   Prepare a read-only Pulsar role with admin access to list namespaces,
    topics, and schemas for the tenants you configure (or superuser access if
    you leave `tenants` unset so the extractor lists all tenants via
    `/admin/v2/tenants`). The extractor never reads topic messages.

## Install the connector

Install the connector with the Apache Pulsar extra in an isolated, ephemeral
Python virtual environment or container, pinned to a signed release tag
(replace `TAG` with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[pulsar] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template,
    [pulsar.yaml](../kc_connector/recipes/pulsar.yaml), to `recipe.yaml`. The
    template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/pulsar.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Export the Pulsar JWT token into `PULSAR_TOKEN`, where the template reads it
    (or replace `token` with OAuth 2.0 client credentials using
    `PULSAR_CLIENT_SECRET`; remove `token` only for local testing without
    authentication). Never write a token or secret into the recipe:

    ```bash
    export PULSAR_TOKEN='YOUR_PULSAR_JWT'
    ```

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `web_service_url` | Pulsar Admin REST URL (`https://` by default; use `http://` only for local testing) used by the extractor. Used for fully qualified names only when `service_url` is omitted. | `https://pulsar.example.com:8443` |
| `service_url` | Optional (recommended). Pulsar broker service URL (`pulsar+ssl://` by default; use `pulsar://` only for local testing; comma-separated brokers allowed). Read only by the connector (stripped before running the extractor) so fully qualified names match lineage producers; omitting it falls back to `web_service_url`, and loopback addresses omit fully qualified names. | `pulsar+ssl://pulsar.example.com:6651` |
| `token` | JWT authentication token read from an environment variable. Replace with `issuer_url`, `client_id`, and `client_secret` for OAuth 2.0, or remove only for local testing. | `${PULSAR_TOKEN}` |
| `platform_instance` | Required. A name of your choice for the Pulsar cluster. Do not use a host name: choose a name that stays the same when endpoints change. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `shop-pulsar` |
| `tenants` | Optional explicit list of tenants to scan (requires tenant-admin permissions instead of superuser `/admin/v2/tenants`). Omit to scan all tenants matched by `tenant_patterns`. | `retail`, `billing` |
| `tenant_patterns`, `namespace_patterns`, `topic_patterns` | Regular expressions selecting which tenants, namespaces, and topics to extract. | Deny `^pulsar$`, `^public/functions$`, `/__.*$` |
| `exclude_individual_partitions` | Must stay `true` (or unset) so partitioned topics are imported as one topic entry rather than one entry per partition. | `true` |

The connector also refuses recipes that set `domain` (domain assignments are not
imported to Knowledge Catalog).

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

Pulsar adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts two extractor warnings as normal and continues; any other
warning stops the run:

*   `Failed to get schema from schema registry; the topic is either schema-less
    or no messages have been written to the topic yet`: a topic has no schema
    registered in Pulsar and is imported without schema aspects.
*   `Parsing Pulsar schema type is currently not implemented`: a topic uses a
    Pulsar schema type that the extractor does not parse into fields (for
    example Protobuf or primitive types); the topic is imported with its
    `valueFormat` in `topic-config` and without a `schema` aspect.

### Example output

This example is the output of the second command for a cluster with two tenants,
three namespaces, and five topics in an empty entry group. Names are
placeholders.

```text
reading the recipe recipe.yaml
recipe: source pulsar, platform_instance shop-pulsar
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
extractor warning accepted as normal for this source: Failed to get schema from schema registry; ...
extraction: 31 records for 5 entities, no failure
extractor output not used: 5 x browsePaths, 5 x browsePathsV2, 5 x status
conversion: 11 entries
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (11 entries)
uploading the import file to gs://BUCKET/pulsar/shop-pulsar/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

## Imported entries

The examples are for the topics `persistent://retail/orders/created` and
`non-persistent://retail/analytics/pageviews`, with
`platform_instance: shop-pulsar`,
`service_url: pulsar+ssl://pulsar.example.com:6651`, and
`web_service_url: https://pulsar.example.com:8443`.

| Pulsar | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Cluster | `streaming-cluster` | `cluster/shop-pulsar` | ``pulsar:`pulsar.example.com:6651` `` |
| Tenant | `streaming-tenant` | `cluster/shop-pulsar/tenants/retail` | ``pulsar:`pulsar.example.com:6651`.retail`` |
| Namespace | `streaming-namespace` | `cluster/shop-pulsar/tenants/retail/namespaces/orders` | ``pulsar:`pulsar.example.com:6651`.retail.orders`` |
| Persistent topic | `streaming-topic` | `cluster/shop-pulsar/tenants/retail/namespaces/orders/topics/persistent~3Acreated` | ``pulsar:`pulsar.example.com:6651`.retail.orders.created`` |
| Non-persistent topic | `streaming-topic` | `cluster/shop-pulsar/tenants/retail/namespaces/analytics/topics/non-persistent~3Apageviews` | ``pulsar:non-persistent:`pulsar.example.com:6651`.retail.analytics.pageviews`` |

*   **Entry ID.** Tenant and namespace entries are synthesized from the
    extracted topics so empty tenants or namespaces do not produce entries. A
    topic's ID includes its persistence domain (`persistent:` or
    `non-persistent:`, with `:` encoded as `~3A`) so persistent and
    non-persistent topics with the same local name in one namespace never
    collide.
*   **Fully qualified name.** Uses the first non-loopback host (and port, when
    present) from `service_url`, falling back to `web_service_url` when
    `service_url` is omitted. Persistent topics carry no subtype; non-persistent
    topics carry the `non-persistent` subtype. Loopback addresses (for example
    `pulsar://127.0.0.1:6650` or `http://127.0.0.1:8080` through an SSH tunnel)
    omit `fullyQualifiedName`.
*   **Entry source.** `entrySource.system` is `PULSAR`. The display name is the
    local name of the tenant, namespace, or topic (or `platform_instance` for
    the cluster). The resource follows the hierarchy with the project from
    `--entry-group`:
    `projects/PROJECT/clusters/platform_instance/tenants/tenant/namespaces/namespace/topics/topic`
    (truncated at each ancestor level for cluster, tenant, and namespace
    entries). When a topic's Avro or JSON schema carries a top-level `doc`, it
    is written to `entrySource.description`.

### Aspects and properties

Every entry carries the required `source-metadata` aspect (`system: PULSAR`,
`nativeType: CLUSTER`, `TENANT`, `NAMESPACE`, `TOPIC`, or `PARTITIONED_TOPIC`).
When a topic has a schema, `source-metadata.properties` also holds
`schema_version`, `schema_namespace` (when an Avro/JSON `namespace` is present),
and any custom schema properties from Pulsar.

| Aspect | Present on a topic when | Fields |
| :-- | :-- | :-- |
| `topic-config` | Always on a topic | `persistence` (`PERSISTENT` or `NON_PERSISTENT`), and when a schema is registered: `schemaRegistry` (`PULSAR`), `valueSubject` (Pulsar schema name, when present), and `valueFormat` (`AVRO`, `JSON`, `PROTOBUF`, `OTHER`) |
| `schema` (1P) | Pulsar returns an Avro or JSON schema with fields | Nested value fields (`name`, `dataType`, `metadataType`, `mode`, `description`, `defaultValue`, `annotations` with `enum_values`, `fields`) |

### Fields and types

Pulsar Avro and JSON schema fields (both represented as Avro JSON by Pulsar)
follow the same type mapping as the [Kafka source](kafka.md#fields-and-types):
nested records become `STRUCT`, arrays become `REPEATED`, logical timestamps
become `TIMESTAMP`, enums record their allowed symbols in
`annotations["enum_values"]`, and field defaults go into `defaultValue`.
`REQUIRED` is never inferred.

## Metadata that is not imported

*   Integer partition counts for partitioned topics (the extractor reports only
    whether a topic with a schema is partitioned, via
    `nativeType: PARTITIONED_TOPIC`; schemaless partitioned topics cannot be
    distinguished from non-partitioned topics).
*   Tenants or namespaces with no extracted topics.
*   Subscriptions, backlogs, retention/TTL policies, schema compatibility
    settings, and older schema versions (only the latest schema version is
    extracted).
*   Fields of non-Avro/JSON Pulsar schema types (such as Protobuf or primitive
    schemas; the extractor records `valueFormat` only).
*   Pulsar IO connectors and Pulsar Functions.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file:

*   Use one entry group and one recipe for each Pulsar cluster.
*   Change `tenants`, `tenant_patterns`, `namespace_patterns`, or
    `topic_patterns` with care: filtering out a previously imported topic (or
    its last topic in a namespace or tenant) deletes those entries on the next
    import.

## Size limits

Knowledge Catalog limits an entry ID, fully qualified name, and resource to
4,000 characters; a display name to 500 characters; a description to 2,000
characters; the `schema` aspect to 2 MiB; and each connector aspect
(`source-metadata`, `topic-config`, `business-tags`) to 120 KiB. A longer
description is left out, and `description_omitted_chars` records its length.

## Limitations

*   **`datasetProperties` is emitted only when a topic has a schema.** For
    schemaless topics, the extractor does not report whether the topic is
    partitioned, so `nativeType` defaults to `TOPIC`.
*   **Admin API authorization errors surface as HTTP warnings.** If the role
    lacks access to a tenant or namespace, the extractor reports an HTTP warning
    and stops the run rather than importing a partial list.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
