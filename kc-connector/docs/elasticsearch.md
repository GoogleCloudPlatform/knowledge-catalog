# Import metadata from Elasticsearch

Import Elasticsearch cluster metadata into Knowledge Catalog with the Knowledge
Catalog connector. An import creates one entry for the cluster (the *source
instance* in the [README](../README.md)) and one entry for each index or data
stream, with a schema derived from the index mapping. There is no database
level. The [README](../README.md) covers Google Cloud prerequisites, CLI flags,
and pre-import safety checks shared by all sources.

The connector extracts metadata using the Elasticsearch source of the
open-source DataHub ingestion library (referred to here as *the extractor*). The
settings under `source.config` in the recipe are the settings of that source.
See [Extractor](../README.md#extractor) in the README for the pinned version,
recipe restrictions, output files, and network behavior.

## Before you begin

*   **Google Cloud prerequisites.** Complete
    [Before you begin](../README.md#before-you-begin) in the README.
*   **Network reachability.** The machine running the connector must reach the
    Elasticsearch HTTP(S) endpoint configured in `host`.
*   **Read-only metadata credentials.** Create a dedicated Elasticsearch role
    with cluster privilege `monitor` and index privileges `monitor` and
    `view_index_metadata` on the indices you plan to import. The extractor reads
    index aliases, settings, and mappings only; it never reads document contents
    or writes to the cluster.

## Install the connector

Install the connector with the Elasticsearch extra (see
[Install the connector](../README.md#install-the-connector) in the README):

```bash
pip install 'kc-connector[elasticsearch]'
```

## Configure the recipe

1.  Copy the bundled recipe template,
    [elasticsearch.yaml](../kc_connector/recipes/elasticsearch.yaml), to
    `recipe.yaml`:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/elasticsearch.yaml" recipe.yaml
    ```

1.  Edit `recipe.yaml`. Every setting is documented inline, and values you
    should review are marked `CHANGE`.

1.  Export the endpoint and credentials as environment variables. Never put
    passwords or API keys in the recipe file. If any variable referenced in the
    recipe is unset, the connector stops before connecting.

    ```bash
    export ELASTICSEARCH_HOST='search.example.com:9200'
    export ELASTICSEARCH_USER='kc_metadata_reader'
    export ELASTICSEARCH_PASSWORD='PASSWORD'
    ```

### Key recipe settings

<!-- mdformat off(one row per line) -->

| Setting | Purpose | Template default |
| :-- | :-- | :-- |
| `host` | Elasticsearch `host:port` (or comma-separated list of nodes). | `${ELASTICSEARCH_HOST}` |
| `username`, `password` | Basic-auth credentials read from environment variables. Alternatively use `api_key` with a base64-encoded `id:api_key` string (`${ELASTICSEARCH_API_KEY}`) or a 2-element list `["${ELASTICSEARCH_API_KEY_ID}", "${ELASTICSEARCH_API_KEY_SECRET}"]`. | `${ELASTICSEARCH_USER}`, `${ELASTICSEARCH_PASSWORD}` |
| `use_ssl`, `verify_certs`, `ca_certs` | Enable TLS and verify server certificates with your CA bundle. Disable only for local or tunneled testing. | `true`, `true`, `/path/to/ca.crt` |
| `platform_instance` | **Required.** Logical name for the cluster (not a host name). Must match `^[a-z0-9][a-z0-9_-]{0,62}$`. Embedded in every entry ID—do not change it after the first import. | `search-prod` |
| `index_pattern.allow`, `index_pattern.deny` | Regular expressions selecting or excluding indices. | `.*`, `^_.*`, `^\..*`, `^ilm-history.*` |
| `ingest_index_templates` | Must stay `false`. The connector imports indices and data streams, not index templates. | `false` |
| `profiling.enabled` | Must stay `false`. The connector does not import document counts or store sizes. | `false` |

<!-- mdformat on -->

## Run the connector

1.  **Dry run** (extracts metadata and writes the import file locally without
    changing Google Cloud):

    ```bash
    kc-connector run \
      --recipe recipe.yaml \
      --entry-group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
    ```

1.  **Import into Knowledge Catalog** by adding `--bucket gs://BUCKET`:

    ```bash
    kc-connector run \
      --recipe recipe.yaml \
      --entry-group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP \
      --bucket gs://BUCKET
    ```

## Imported entries

The examples below are for an index `products-v1` in a cluster with
`platform_instance: search-prod` in Google Cloud project `my-project`.

<!-- mdformat off(one row per line) -->

| Elasticsearch | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Cluster | `database-instance` | `instance/search-prod` | `elasticsearch:search-prod` |
| Index / Data stream | `database-schema` | `instance/search-prod/schemas/products-v1` | `elasticsearch:index:search-prod.products-v1` |

<!-- mdformat on -->

Elasticsearch uses the entry types of the database category, whose schema level
holds non-relational collections and indices. Because Elasticsearch has no
database level, every index and data stream sits directly under the cluster
instance (`schemas/` without a `databases/` segment).

*   **Entry ID.** ASCII letters, digits, `.`, `_`, and `-` are preserved. Every
    other character (including UTF-8 characters and spaces) is encoded as UTF-8
    hex bytes with `~` (`café` becomes `caf~C3~A9`). `platform_instance` is
    never rewritten.
*   **Fully qualified name.** Indices and data streams both use subtype `index`:
    `elasticsearch:index:{platform_instance}.{index}`. A segment containing `.`,
    `:`, a backtick, or whitespace is backtick-quoted (with backticks doubled),
    for example ``elasticsearch:index:search-prod.`logs.app.v1` ``.
*   **Entry source.** `entrySource.system` is `ELASTICSEARCH`.
    `entrySource.displayName` is the unchanged index or data stream name (or
    `platform_instance` for the cluster). `entrySource.resource` is
    `projects/{project}/instances/{platform_instance}[/schemas/{index}]`. When
    an index mapping defines `_meta.description`, it is written to
    `entrySource.description`.

### Properties (`source-metadata`)

Every entry carries a `source-metadata` aspect with `system: "ELASTICSEARCH"`,
`nativeType` (`CLUSTER`, `INDEX`, or `DATA_STREAM`), and string properties:

<!-- mdformat off(one row per line) -->

| Property | Level | Description |
| :-- | :-- | :-- |
| `schema_source` | Index / Data stream | `DECLARED`, when the entry has a `schema` aspect (from Elasticsearch index mappings). |
| `aliases` | Index | Comma-separated alias names pointing to the index, when present. |
| `num_shards` | Index | Configured primary shard count (`index.number_of_shards`). |
| `num_replicas` | Index | Configured replica count (`index.number_of_replicas`). |
| `num_partitions` | Data stream | Backing index count emitted for a data stream, when present. |
| `dynamic_mapping` | Index / Data stream | Mapping `dynamic` setting (`strict`, `true`, `false`, `runtime`), when present. |
| `schema_fields_omitted` | Index / Data stream | Count (and names up to 4 KiB) of fields omitted due to Knowledge Catalog limits. |

<!-- mdformat on -->

### Fields and types (`schema`)

Each index's declared mapping fields are imported into the `schema` aspect. The
original Elasticsearch type name is preserved in `dataType`, and mapped to
Knowledge Catalog's `metadataType`:

<!-- mdformat off(one row per line) -->

| Elasticsearch `dataType` | `metadataType` | Mode |
| :-- | :-- | :-- |
| `boolean` | `BOOLEAN` | `NULLABLE` |
| `binary` | `BYTES` | `NULLABLE` |
| `byte`, `short`, `integer`, `long`, `unsigned_long`, `float`, `half_float`, `scaled_float`, `double`, `token_count` | `NUMBER` | `NULLABLE` |
| `date`, `date_nanos` | `TIMESTAMP` | `NULLABLE` |
| `keyword`, `constant_keyword`, `wildcard`, `text`, `match_only_text`, `completion`, `search_as_you_type`, `ip`, `version` | `STRING` | `NULLABLE` |
| `geo_point`, `geo_shape`, `point`, `shape` | `GEOSPATIAL` | `NULLABLE` |
| `object`, `flattened` | `STRUCT` | `NULLABLE` |
| `nested` | `STRUCT` | `REPEATED` |
| `dense_vector`, `sparse_vector`, `rank_feature`, `histogram`, `aggregate_metric_double`, range types, others | `OTHER` | `NULLABLE` |

<!-- mdformat on -->

*   **Nested mappings.** Object and `nested` fields are reconstructed into a
    nested field tree up to 32 levels deep and 10,000 total fields per index.
*   **Field annotations & descriptions.** When available in the raw mapping, the
    connector records structural annotations (`dims` and `index` for
    `dense_vector`; `similarity` when set on a field; `scaling_factor` for
    `scaled_float`; `analyzer` for `text`; `sub_fields` for multi-fields) and
    reads field descriptions from per-field `meta.description` or index-level
    `_meta.columns`.
*   **Omitted fields.** Fields whose names contain `@` or `*`, are empty, exceed
    depth 32, or exceed 10,000 fields per index are omitted and counted in
    `schema_fields_omitted`.

## Metadata that is not imported

*   Document contents, document counts, and index store sizes.
*   Index templates (`ingest_index_templates` must remain `false`).
*   Runtime fields, ingest pipelines, ILM/SLM policies, and cluster security
    roles/users.
*   Index `_meta.owner` (not imported until the database category enables the
    `contacts` aspect).
*   System indices starting with `.`, `_`, or `ilm-history`.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every `database-instance` and `database-schema` entry in the target
entry group that is not in the import file. Use one entry group per
Elasticsearch cluster (`platform_instance`), and review `index_pattern` changes
carefully before running.

## Limitations

*   **Hidden data stream backing indices in Elasticsearch 8.** The extractor
    discovers indices through `GET /_alias`, which omits hidden data stream
    backing indices (`.ds-*`) by default in Elasticsearch 8. Non-hidden data
    stream indices are deduplicated into a single `DATA_STREAM` entry, though
    the extractor's second properties emission for partition count replaces
    shard and replica counts on that entry.
*   **Indices without declared mapping properties.** The extractor emits no
    entity for an index whose mapping has an empty `properties` object.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
