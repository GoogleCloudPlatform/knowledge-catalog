# Import metadata from Aerospike

Import Aerospike cluster metadata into Knowledge Catalog with the Knowledge
Catalog connector. An import creates one entry for the cluster (the *source
instance* in the [README](../README.md)), one for each namespace that contains
at least one set, and one for each set, with a schema sampled from the set's
records. The [README](../README.md) covers Google Cloud prerequisites, CLI
flags, and pre-import safety checks shared by all sources.

The connector extracts metadata using the Aerospike source of the open-source
DataHub ingestion library (referred to here as *the extractor*). The settings
under `source.config` in the recipe are the settings of that source. See
[Extractor](../README.md#extractor) in the README for the pinned version, recipe
restrictions, output files, and network behavior.

## Before you begin

*   **Google Cloud prerequisites.** Complete
    [Before you begin](../README.md#before-you-begin) in the README.
*   **Network reachability to every node.** You configure one seed node in the
    recipe. The extractor discovers the remaining cluster nodes through it and
    connects directly to each node at its advertised address, so the machine
    running the connector must reach all nodes.
*   **Read-only credentials (if authentication is enabled).** Choose a user that
    can read records in every namespace you plan to extract. The extractor lists
    sets and samples records (up to 1,000 per set with the recipe template). It
    never writes to Aerospike. Note: authentication and TLS settings have not
    been tested against a live Aerospike server.

## Install the connector

Install the connector with the Aerospike extra in an isolated, ephemeral Python
virtual environment or container, pinned to a signed release tag (replace `TAG`
with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[aerospike] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the bundled recipe template,
    [aerospike.yaml](../kc_connector/recipes/aerospike.yaml), to `recipe.yaml`:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/aerospike.yaml" recipe.yaml
    ```

1.  Edit `recipe.yaml`. Every setting is documented inline, and values you
    should review are marked `CHANGE`.

1.  Export the host name or IP address of one seed node as `AEROSPIKE_HOST` and
    the credentials as `AEROSPIKE_USER` and `AEROSPIKE_PASSWORD`. Never put
    passwords in the recipe file. If any variable referenced in the recipe is
    unset, the connector stops before connecting. Comment out `username`,
    `password`, `tls_enabled`, and `tls_cafile` only for local or Community
    Edition testing without authentication or TLS (comment out `tls_enabled` and
    `tls_cafile` together; setting `tls_enabled: false` while leaving
    `tls_cafile` set causes the extractor to fail with `KeyError: 'tls'`). Note:
    authentication and TLS settings have not been tested against a live
    Aerospike server.

    ```bash
    export AEROSPIKE_HOST='HOST'
    export AEROSPIKE_USER='USER'
    export AEROSPIKE_PASSWORD='PASSWORD'
    ```

### Key recipe settings

| Setting | Purpose | Template default |
| :-- | :-- | :-- |
| `hosts` | Seed node as `[host, port]`. Change the port if the cluster does not listen on `4333` (`3000` without TLS). If node certificates require a TLS name check, append it as a third element: `["${AEROSPIKE_HOST}", 4333, "TLS_NAME"]`. | `["${AEROSPIKE_HOST}", 4333]` |
| `username`, `password` | Aerospike credentials read from environment variables. Comment out only for local or Community Edition testing without authentication. | `${AEROSPIKE_USER}`, `${AEROSPIKE_PASSWORD}` |
| `tls_enabled`, `tls_cafile` | Enable TLS (`true`) and point to the CA certificate file. Comment out both together only for local testing without TLS (do not set `tls_enabled: false` while leaving `tls_cafile` set). Note: authentication and TLS settings have not been tested against a live Aerospike server. | `true`, `/path/to/ca.pem` |
| `platform_instance` | **Required.** Logical name for the cluster (not a host name). Must match `^[a-z0-9][a-z0-9_-]{0,62}$`. Embedded in every entry ID—do not change it after the first import. | `app-prod` |
| `infer_schema_depth` | Field nesting depth: `1` = bins only; `2` or more = also map keys (and keys of maps inside lists) down to that depth; `0` = skip schema extraction. | `1` |
| `schema_sampling_size` | Records read per set: whole number >= `1`, or `null` to scan every record. | `1000` |
| `max_schema_size` | Maximum fields per set schema. Above this cap, the extractor keeps the most frequent fields. | `300` |
| `namespace_pattern.allow`, `namespace_pattern.deny` | Regular expressions selecting or excluding namespaces, for example `^store$`. | `.*`, empty |
| `set_pattern.allow`, `set_pattern.deny` | Regular expressions matched against `NAMESPACE.SET`, for example `'^store\.orders$'` (in double quotes, write `\\.`). | `.*`, empty |
| `ignore_empty_sets` | Skip sets reported as empty. Review [Entries that an import deletes](#entries-that-an-import-deletes) before enabling. | `false` |

**Immutable `platform_instance`.** Changing `platform_instance` after an import
causes the connector to stop, because the target entry group already holds
entries for the earlier instance name.

**Pattern matching rules.** Both `namespace_pattern` and `set_pattern` match
from the start of the string, not the full string:

*   `store` in `namespace_pattern` also matches `store_old`.
*   `store\.orders` in `set_pattern` also matches `store.orders_old`.
*   `orders` in `set_pattern` matches nothing in namespace `store`, because the
    matched string is `NAMESPACE.SET` (`store.orders`).

Anchor with `$` to match an exact name (for example `^store\.orders$`).

**Pre-flight recipe checks.** Before connecting to Aerospike, the connector
validates four rules and stops if any fails:

*   **`infer_schema_depth` must be an unquoted whole number >= `0`** (or unset).
    Negative values are refused (`-1` expands nested fields without bound; other
    negative values produce empty schemas). Do not substitute this value from an
    environment variable (`${NAME}`): environment substitution yields text,
    which the connector refuses.
*   **`schema_sampling_size` must be an unquoted whole number >= `1` or `null`**
    (or unset). As with depth, write the value directly in the recipe without
    quotes or environment substitution.
*   **Use snake_case sampling names.** Use `infer_schema_depth`,
    `schema_sampling_size`, and `max_schema_size`. The connector refuses the
    extractor's camelCase aliases (`inferSchemaDepth`, `schemaSamplingSize`,
    `maxSchemaSize`).
*   **`include_xdr` must be `false`** (or unset). Cross-datacenter replication
    (XDR) metadata is not imported.

## Run the connector

1.  **Dry run (recommended first).** Omit `--bucket` to validate the recipe,
    generate the import file locally, and preview any entries the import would
    delete—without modifying Google Cloud:

    ```bash
    kc-connector run \
      --recipe recipe.yaml \
      --entry-group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
    ```

1.  **Upload and start the import job:**

    ```bash
    kc-connector run \
      --recipe recipe.yaml \
      --entry-group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP \
      --bucket gs://BUCKET
    ```

Aerospike adds no source-specific flags. See
[Run the connector](../README.md#run-the-connector) in the README for all flags
and exit codes.

### Extractor warnings and empty results

The connector accepts two expected extractor warnings, logs each as
`extractor warning accepted as normal for this source:`, and continues:

*   **`Schema depth limit reached`**: A set has fields nested deeper than
    `infer_schema_depth`, so the schema stops at that depth. With the default
    depth of `1`, this fires for any set containing a non-empty map or list of
    maps. Note that the first number in the parenthetical (for example
    `(Schema Depth: 11, Configured threshold: 1)`) is **not** a depth—it is the
    total number of fields the extractor found across all depths for one set;
    the second number is `infer_schema_depth`. Check the `schema_truncated`
    property in [Properties](#properties) to see which sets were cut.
*   **`Too many schema fields`**: A set has more fields than `max_schema_size`,
    so the schema keeps only the most frequent fields. The parenthetical (for
    example `(Schema Size: 322, Configured threshold: 300)`) shows the field
    count found down to `infer_schema_depth` and `max_schema_size`. Check
    `schema_downsampled` to see which sets were affected.

Any other extractor warning stops the run, except
`No metadata was produced by the source` when the extractor writes zero records:
the connector logs `extractor warning left to a later check:` and lets the
empty-result check decide.

**Empty results.** Behavior depends on why no sets were extracted:

*   **`namespace_pattern` matches no namespaces:** The extractor emits
    `No metadata was produced by the source` and writes zero records. The
    empty-result check stops the run unless you pass `--allow-empty` together
    with `--output` (required because there are no records to derive the default
    filename from; see [Run the connector](../README.md#run-the-connector)).
*   **`set_pattern` matches no sets:** The extractor still emits the matching
    namespaces, so the import file contains the cluster and namespace entries
    and the empty-result check does **not** stop the run. On an entry group that
    already holds sets, the deletion check still protects against unintended
    deletions.
*   **Cluster has no sets at all:** With the template's `.*` filters and
    `ignore_empty_sets: false`, the cluster cannot be imported even with
    `--allow-empty`. The extractor emits a namespace and a set with empty names:
    at `infer_schema_depth` >= `1`, it then reports `Failed to extract set`
    (which stops the run before the empty-result check); at
    `infer_schema_depth: 0`, the connector refuses the empty names.

### Example output

Complete output of the upload-and-import command for a cluster with one
namespace and 18 sets imported into an empty entry group (names are
placeholders):

```text
reading the recipe recipe.yaml
recipe: source aerospike, platform_instance app-prod
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
extractor warning accepted as normal for this source: Schema depth limit reached: Truncating the collection schema because it has too many nested levels. (Schema Depth: 11, Configured threshold: 1). It means: a set has fields nested deeper than the recipe's infer_schema_depth; its schema holds the fields down to that depth only.
extractor warning accepted as normal for this source: Too many schema fields: Downsampling the collection schema because it has too many schema fields. (Schema Size: 322, Configured threshold: 300). It means: a set has more fields than the recipe's max_schema_size; its schema holds the most frequent fields only.
extraction: 113 records for 19 entities, no failure
extractor output not used: 19 x browsePathsV2, 19 x status
schema fields left out, because Knowledge Catalog rejects their names or takes no more than 10,000 fields in one schema: 2
conversion: 20 entries
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (20 entries)
uploading the import file to gs://BUCKET/aerospike/app-prod/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

## Imported entries

Examples below use set `orders` in namespace `store` with
`platform_instance: app-prod`.

| Aerospike object | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Cluster | `database-instance` | `instance/app-prod` | `aerospike:app-prod` |
| Namespace | `database-database` | `instance/app-prod/databases/store` | `aerospike:app-prod.store` |
| Set | `database-schema` | `instance/app-prod/databases/store/schemas/orders` | `aerospike:set:app-prod.store.orders` |

Aerospike reuses the database category entry types, whose second level is
`database` and third level is `schema`. As a result, a namespace maps to
`database-database` (`databases/` in the entry ID and resource) and a set maps
to `database-schema` (`schemas/` in the entry ID and resource).

*   **Entry ID encoding.** ASCII letters, digits, `.`, `_`, and `-` in namespace
    and set names are kept unchanged. Every other character is encoded as its
    UTF-8 bytes using `~` plus two uppercase hex digits (for example, `a/b`
    becomes `a~2Fb`). `platform_instance` is never rewritten.
*   **Fully qualified name quoting.** Any segment containing `.`, `:`, a
    backtick, or whitespace is wrapped in backticks, with embedded backticks
    doubled (for example, `events.v2` becomes
    ``aerospike:set:app-prod.store.`events.v2` ``).
*   **Entry source.** `system` is `AEROSPIKE`. `displayName` is the unchanged
    Aerospike name (`platform_instance` for the cluster). `resource` follows the
    hierarchy with the project from `--entry-group` and unchanged Aerospike
    names: `projects/PROJECT/instances/app-prod` for the cluster,
    `projects/PROJECT/instances/app-prod/databases/store` for a namespace, and
    `projects/PROJECT/instances/app-prod/databases/store/schemas/orders` for a
    set.

### Find an imported entry

Every entry's full Knowledge Catalog resource name combines the target entry
group with the **Entry ID** from the table above:

```text
projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP/entries/ENTRY_ID
```

For set `orders` in namespace `store`, the full resource name is:

```text
projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP/entries/instance/app-prod/databases/store/schemas/orders
```

The `name` field written in the import file uses this exact form, with the
project number in place of the project ID. You can paste it verbatim into
`projects.locations.lookupEntry` (as the `entry` parameter) or
`projects.locations.entryGroups.entries.get` with no URL encoding; both project
ID and project number are accepted. For `entries.get`, keep the `/` characters
in the entry ID literal; percent-encoding them as `%2F` returns `404`.

The `gcloud dataplex` commands below are optional helper commands that require
the gcloud CLI and an active gcloud account (for example, from
`gcloud auth login`), rather than Application Default Credentials.

Look up the entry with the gcloud CLI:

```bash
gcloud dataplex entries lookup \
  instance/app-prod/databases/store/schemas/orders \
  --entry-group=ENTRY_GROUP \
  --location=LOCATION \
  --project=PROJECT
```

You can also pass the full resource name directly as the positional argument
without `--entry-group`, `--location`, or `--project`.

Or call `projects.locations.lookupEntry` directly using Application Default
Credentials (requires the gcloud CLI to print the token):

```bash
curl -H "Authorization: Bearer $(gcloud auth application-default print-access-token)" \
  "https://dataplex.googleapis.com/v1/projects/PROJECT/locations/LOCATION:lookupEntry?entry=projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP/entries/instance/app-prod/databases/store/schemas/orders"
```

If your Application Default Credentials are end-user credentials from
`gcloud auth application-default login`, add `-H "X-Goog-User-Project: PROJECT"`
if the API requests a quota project.

Without a view, `lookupEntry` returns the `source-metadata` aspect and only the
key of the `schema` aspect. To see the fields of a set, add `--view=all` to the
gcloud command, or `&view=ALL` to the URL.

If you know only the fully qualified name, search for it. The result has the
entry's full `name`. Keep the double quotes around the fully qualified name and
the single quotes around the query, so that a name with backticks or spaces
works:

```bash
gcloud dataplex entries search \
  'fully_qualified_name="aerospike:set:app-prod.store.orders"' \
  --project=PROJECT \
  --scope=projects/PROJECT
```

Searching requires `dataplex.projects.search` on `PROJECT`, which is granted by
Dataplex Catalog Viewer (`roles/dataplex.catalogViewer`) or by Dataplex Entry
and EntryLink Owner (`roles/dataplex.entryOwner`) when granted on the project
rather than only on the entry group.

Common `lookupEntry` pitfalls:

*   **Match the entry group's location in the request path.** Calling
    `projects/PROJECT/locations/global:lookupEntry` returns `400`; use the
    `LOCATION` of the entry group.
*   **Pass the full entry resource name.** Passing `entrySource.resource`
    (`projects/PROJECT/instances/app-prod/databases/store/schemas/orders`), the
    display name (`orders`), the entry ID alone
    (`instance/app-prod/databases/store/schemas/orders`), or the fully qualified
    name (`aerospike:set:app-prod.store.orders`) returns `400`.

### Properties

Knowledge Catalog stores entry metadata in *aspects*. Every entry has a
`source-metadata` aspect with `system: AEROSPIKE` and a native type (`CLUSTER`,
`NAMESPACE`, or `SET`). Set entries also carry properties, whose values are all
strings:

| Property | Value | When present |
| :-- | :-- | :-- |
| `schema_source` | `SAMPLED` (fields inferred from sampled records) | Entry has a `schema` aspect |
| `schema_sampling_size` | Recipe `schema_sampling_size`, or `all` if set to `null` | Set in the recipe |
| `schema_inference_depth` | Recipe `infer_schema_depth` | Set in the recipe |
| `schema_truncated` | `True` | Fields deeper than `infer_schema_depth` were cut |
| `schema_total_depth` | Depth of the deepest field found, using `infer_schema_depth` numbering (`1` = bin, `2` = map key) | Fields deeper than `infer_schema_depth` were cut |
| `schema_downsampled` | `True` | Fields exceeded `max_schema_size` and only the most frequent were kept |
| `schema_total_fields` | Total fields found down to `infer_schema_depth` before downsampling | Fields exceeded `max_schema_size` and only the most frequent were kept |
| `schema_fields_omitted` | Count of omitted fields plus paths if they fit in 4,096 bytes (for example `3 (m., m.*star, m.@at)`); `0` if none | Entry has a `schema` aspect |

Record counts and byte sizes reported by the extractor are intentionally omitted
from properties: they come from a single node and change from run to run.

### Fields and types

Set fields live in the `schema` aspect. Each field keeps the extractor's type
label unchanged in `dataType` and maps to a Knowledge Catalog `metadataType`:

| In Aerospike | `dataType` | `metadataType` |
| :-- | :-- | :-- |
| Integer, double (or a bin with both) | `integer`, `double` | `NUMBER` |
| Boolean | `boolean` | `BOOLEAN` |
| String | `string` | `STRING` |
| Bytes (blob) | `blob` | `BYTES` |
| HyperLogLog | `HyperLogLog` | `BYTES` |
| Map (including key-ordered map) | `map` | `STRUCT` |
| GeoJSON | `GeoJSON` | `STRUCT` |
| List | `list` | `STRUCT` for a list of maps whose keys are listed as nested fields; otherwise `OTHER` |
| Multiple types in one field, or `PK` when sampled records have no stored key | `mixed` | `STRUCT` if it has nested fields; otherwise `OTHER` |

If the extractor encounters an unrecognized type, it emits
`unable to map type to metadata schema`. The connector does not accept this
warning and stops the run.

*   **Record key (`PK`).** The extractor adds a `PK` field for the record's user
    key alongside the bins.
*   **Mode.** `REPEATED` for `list`; `NULLABLE` for every other field. `PK` is
    never `REQUIRED`: a non-nullable `PK` from the extractor only means every
    sampled record happened to have a stored key.
*   **Nested fields.** At `infer_schema_depth: 1`, schemas are flat—every field
    is a bin or `PK`, and dots stay in the bin name. At depth `2` or more, map
    keys (and keys of maps in lists) nest below their parent down to that depth.
    Any field with nested fields gets `metadataType: STRUCT` regardless of its
    `dataType`. Fields nest only under a `map`, `list`, or `mixed` field that
    the extractor lists; the connector never synthesizes parent fields.
*   **Keys containing a dot.** Because the extractor joins nested paths with
    dots, a dot inside a key's own name looks like nesting. The connector keeps
    the dot in the field name unless the extractor also lists a parent field
    that can hold it (for example, key `a.b` in map `m` becomes field `a.b`
    under `m`). See [Limitations](#limitations) for ambiguous cases.
*   **Deterministic order.** At every level, fields are sorted by name in
    Unicode code-point order (digits, then uppercase letters, then lowercase
    letters—so `PK` precedes `address`), eliminating scan-order drift between
    runs on identical data.
*   **Omitted fields.** The connector omits (along with any nested children)
    fields whose names contain `@` or `*` (rejected by Knowledge Catalog),
    fields with empty names, and fields beyond 10,000 in a single set. At depth
    `2` or more, an empty map key appears as the map's path plus a trailing dot
    (such as `m.`) and is omitted. By contrast, a bin whose own name ends with a
    dot (`trail.`) and a non-empty map key whose own name ends with a dot
    (`nest_trail.` in map `m`) are kept. The connector never renames fields;
    `schema_fields_omitted` records the count, and the omitted paths when they
    fit in 4,096 bytes.

## Metadata that is not imported

The following Aerospike metadata is not imported into Knowledge Catalog:

*   Namespaces with no sets, or whose sets are all excluded when
    `ignore_empty_sets: true` (the extractor discovers namespaces only through
    sets).
*   Records that do not belong to a set.
*   Set record counts and byte sizes.
*   Secondary indexes and user-defined functions (UDFs).
*   Cross-datacenter replication (XDR).
*   Users, roles, and access control policies.
*   Cluster topology, node details, and namespace storage configuration.
*   Descriptions, tags, owners, and creation/update times.
*   Element types of scalar lists.
*   Nested fields deeper than `infer_schema_depth` (all map keys at the template
    default of `1`).

## Entries that an import deletes

Each import job deletes every entry of its entry types in the target entry group
that is absent from the import file (see
[Checks during a run](../README.md#checks-during-a-run)). Plan around three
rules:

*   **One entry group and one recipe per cluster.** Two recipes sharing the same
    `platform_instance` and entry group overwrite and delete each other's
    entries.
*   **Narrowing filters deletes entries.** Tightening `namespace_pattern` or
    `set_pattern` deletes previously imported entries that no longer match.
*   **Use `ignore_empty_sets: true` with care.** The extractor queries a single
    node for per-set record counts and skips any set with zero records on that
    node. On a multi-node cluster, a set with records only on other nodes can be
    skipped—deleting its entry (and its namespace entry if all sets in that
    namespace are skipped).

## Size limits

Knowledge Catalog enforces per-entry limits:

*   **4,000 characters** for entry ID, fully qualified name, and resource
*   **500 characters** for display name
*   **2 MiB** for the `schema` aspect
*   **120 KiB** for the `source-metadata` aspect

If any object exceeds a limit, the connector stops the entire run and never
truncates names. Exclude the offending object with `namespace_pattern` or
`set_pattern`, or reduce `max_schema_size` / `infer_schema_depth` for oversized
schemas.

## Limitations

*   **Special namespace and set names break extractor parsing.** The extractor
    parses namespace and set names from a text list returned by one node, which
    corrupts three classes of names:

    *   **Numeric-only names (such as `2024`) or `true`/`false` — run stops,
        nothing imported.** The extractor parses these as numbers or booleans,
        triggering an unaccepted failure/warning or an unnamed set that the
        connector refuses (`the set has no name`).
    *   **Names containing `;` — run stops under default filters; silently
        corrupted under narrow filters.** The extractor splits the name at `;`
        and injects an empty namespace and set. Under the template's `.*`
        filters, the run stops: `Failed to extract set` at depth >= `1`, or an
        empty-name refusal (`the name of the set is empty`) at depth `0`.
        However, if `namespace_pattern` or `set_pattern` does not match an empty
        string (such as `^store$`), the extractor drops the empty names, the run
        succeeds, and the prefix before `;` is imported as a wrong set name with
        an empty schema.
    *   **Names containing `:` — run succeeds, wrong entry imported.** The
        extractor truncates the name at `:`. For example, `co:lon` is imported
        as `co` with an empty schema, and the connector cannot detect the
        truncation.
*   **A bin named `PK` is overwritten by the record key.** For each sampled
    record, the extractor sets `PK` to the record's user key (or null when keys
    are not stored), overwriting any bin named `PK`. `PK` is absent from the
    schema when a set has no records (empty schema), and when a set exceeds
    `max_schema_size` and sampled records have no stored keys (unstored keys
    have a non-null occurrence count of `0`, so frequency-based downsampling
    drops `PK`).
*   **`PK` type depends on whether user keys are stored.** Aerospike stores a
    record's user key only when the writing application requests it. Stored keys
    yield their actual type (for example `string` or `integer`); unstored keys
    yield `dataType: mixed`.
*   **Schemas reflect a sample.** With `schema_sampling_size: 1000`, bins absent
    from the sampled records do not appear in the schema.
*   **Dotted names can collide with nested fields at depth `2` or more.** The
    extractor reports nested paths as dot-joined strings, emits each path only
    once, and does not distinguish literal dots from nesting separators. None of
    these issues occur at `infer_schema_depth: 1`:

    *   **Bin `a.b` alongside map bin `a`:** `a.b` appears as field `b` under
        `a`. If map `a` also has key `b`, they merge into one field whose type
        is whichever the extractor encounters first—so the type can vary between
        runs on identical data.
    *   **Map key `x.y` alongside map/list/`mixed` key `x`:** Inside map `m`,
        key `x.y` stays `x.y` unless `m` also has a key `x` of type `map`,
        `list`, or `mixed`, in which case `x.y` nests as `y` under `x` even at a
        depth where `x`'s own keys are not extracted.
    *   **Bin starting with `PK.`:** When `PK` has `dataType: mixed`, a bin
        named `PK.x` nests as field `x` under `PK`.
*   **Disabling schema extraction (`infer_schema_depth: 0`) preserves prior
    schemas.** The import file omits the `schema` aspect, and `INCREMENTAL`
    aspect sync leaves omitted aspects unchanged on existing entries.
*   **Extractor maturity.** The Aerospike extractor has alpha support status.
*   **Deletion check coverage.** See [Limitations](../README.md#limitations) in
    the README.
