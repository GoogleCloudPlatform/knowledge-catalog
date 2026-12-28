# Import metadata from Amazon DynamoDB

This page describes how to import the metadata of an Amazon DynamoDB account and
region into Knowledge Catalog with the Knowledge Catalog connector, and how the
objects of DynamoDB appear there. An import creates one entry for the AWS
account and region (the *source instance* of the README) and one for each table.
There is no database level. A table's entry has a schema that is sampled from
the table's items. The [README](../README.md) covers what is common to all
sources: the prerequisites for Google Cloud, Application Default Credentials,
staging bucket setup, IAM visibility boundaries, the flags, and the checks
during a run.

The connector extracts the metadata with the DynamoDB source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source. For what
this dependency means for versions, recipes, output, and network access, see
[Extractor](../README.md#extractor) in the README.

## Before you begin

*   **Google Cloud prerequisites.** Complete
    [Before you begin](../README.md#before-you-begin) in the README for
    Application Default Credentials (ADC), entry group creation, staging bucket
    permissions, and the Knowledge Catalog IAM vs. source ACL visibility
    boundary.
*   **Network reachability and TLS.** The machine running the connector must
    reach the AWS DynamoDB HTTPS endpoint for your target region (for example
    `https://dynamodb.us-east-1.amazonaws.com`, or an HTTPS VPC endpoint
    configured with `aws_endpoint_url`). Connections use HTTPS by default.
    Pre-flight recipe checks do not enforce `https://` on `aws_endpoint_url` or
    `aws_proxy`, so keep `https://` for all non-loopback endpoints to avoid
    sending AWS SigV4 headers and scanned items in plaintext.
*   **Least-privilege read-only AWS credentials.** Provide credentials through
    the standard AWS credential chain (environment variables, IAM role / STS
    `aws_role`, or an AWS SSO / named profile) with minimal read-only
    permissions on the target region:
    *   Metadata-only catalog discovery: `dynamodb:ListTables` and
        `dynamodb:DescribeTable`.
    *   Schema inference (required because DynamoDB is schemaless and the
        extractor samples up to `schema_sampling_size` items per table):
        `dynamodb:Scan` scoped to the tables included by `table_pattern`.
    *   Optional item-key sampling: `dynamodb:BatchGetItem` (only if you
        configure `include_table_item`). Because `include_table_item` places
        real item primary keys in the recipe file, do not commit recipes that
        use it to version control; automatic log redaction only masks string
        recipe values of 4 or more characters, so non-string or shorter key
        values can appear unmasked if the extractor logs `primary_key_list` on a
        `BatchGetItem` failure.
    The extractor never writes to DynamoDB or modifies table settings.

## Install the connector

Install the connector with the Amazon DynamoDB extra in an isolated, ephemeral
Python virtual environment or container. For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[dynamodb] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@main#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the bundled recipe template,
    [dynamodb.yaml](../kc_connector/recipes/dynamodb.yaml), to `recipe.yaml`:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/dynamodb.yaml" recipe.yaml
    ```

1.  Edit `recipe.yaml`. Every setting is documented inline, and values you
    should review are marked `CHANGE`.

1.  Provide AWS credentials through the environment, an IAM role (`aws_role`),
    or an AWS profile (`aws_profile`). Never write AWS access keys or secret
    keys into the recipe file:

    ```bash
    export AWS_ACCESS_KEY_ID='YOUR_ACCESS_KEY_ID'
    export AWS_SECRET_ACCESS_KEY='YOUR_SECRET_ACCESS_KEY'
    ```

The following table describes the settings you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `aws_region` | AWS region to extract (one region per recipe). Recorded in `source-metadata.region` on every entry and checked against each table's ARN. | `us-east-1` |
| `platform_instance` | **Required.** A logical name of your choice for this AWS account and region. Must match `^[a-z0-9][a-z0-9_-]{0,62}$`. Embedded in every entry ID—do not change it after the first import. | `shop-prod` |
| `schema_sampling_size` | Number of items scanned per table to infer its schema (unquoted whole number >= `1`). Recorded in `source-metadata.properties` as `schema_sampling_size`. | `100` |
| `max_schema_size` | Maximum number of fields kept per table schema (unquoted whole number >= `1`). Above this cap, the extractor keeps the most frequent fields. | `300` |
| `table_pattern.allow`, `table_pattern.deny` | Regular expressions matched from the start of `REGION.TABLE`—anchor with `$` for exact matches (for example `^us-east-1\.orders$`; in double quotes write `\\.`). | `.*`, empty |
| `extract_table_tags` | Must stay `false`. Table tags are not imported by the database category. | `false` |
| `classification.enabled` | Must stay `false`. Classification reads sample item values and is not imported. | `false` |
| `stateful_ingestion.enabled` | Must stay `false`. The import job handles deletions. | `false` |

**Pre-flight recipe checks.** Before connecting to AWS, the connector enforces:

*   `platform_instance` is required and must match `^[a-z0-9][a-z0-9_-]{0,62}$`.
    Changing it after an import causes the connector to stop because the target
    entry group already holds entries for the earlier instance name.
*   `schema_sampling_size` and `max_schema_size` (when set) must be unquoted
    whole numbers >= `1` (do not substitute them from environment variables,
    which produce text).
*   `extract_table_tags` and `classification.enabled` must stay `false` (or
    unset), and `domain` must not be set.

## Run the connector

1.  **Dry run (recommended first).** Omit `--bucket` to validate the recipe,
    write the import file locally, inspect the generated `.jsonl` output for
    sensitive table, attribute, or nested `Map`-key names (including any
    verbatim paths recorded in `schema_fields_omitted`), and preview any entries
    the import would delete—without changing Google Cloud. Exclude affected
    tables with `table_pattern` before uploading:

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

DynamoDB adds no source-specific flags. Exit status `0` after an import means
the import job was started, not that it succeeded; check its state with the
`gcloud dataplex metadata-jobs describe` command printed at the end of the run
(or via the Dataplex REST API shown in
[Output and exit status](../README.md#output-and-exit-status)).

The connector accepts one expected extractor warning, logs it as
`extractor warning accepted as normal for this source:`, and continues:

*   `Schema Size Too Large`: a table has more fields than `max_schema_size`, so
    its schema holds only the most frequent fields. Check `schema_downsampled`
    and `schema_total_fields` in [Properties](#properties) to see which tables
    were downsampled.

Any other extractor warning stops the run, except
`No metadata was produced by the source` when the extractor writes zero records:
the connector logs `extractor warning left to a later check:` and lets the
empty-result check decide (see `--allow-empty` in
[Run the connector](../README.md#run-the-connector)).

### Example output

This example shows the output of the upload-and-import command for an AWS
account and region with seven tables imported into an empty entry group (one of
which exceeds `max_schema_size`). Names are placeholders.

```text
reading the recipe recipe.yaml
recipe: source dynamodb, platform_instance shop-prod
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
extractor warning accepted as normal for this source: Schema Size Too Large: Downsampling the table schema because max_schema_size threshold was exceeded (collection=urn:li:dataset:(urn:li:dataPlatform:dynamodb,shop-prod.us-east-1.wide_table,PROD), max_schema_size=300). It means: a table has more fields than the recipe's max_schema_size; its schema holds the most frequent fields only.
extraction: 28 records for 7 entities, no failure
extractor output not used: 7 x status
conversion: 8 entries
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (8 entries)
uploading the import file to gs://BUCKET/dynamodb/shop-prod/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

## Imported entries

The examples are for the table `orders` in AWS account `123456789012` and region
`us-east-1`, with `platform_instance: shop-prod` and `--entry-group` project
`PROJECT`.

| DynamoDB | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| AWS account and region | `database-instance` | `instance/shop-prod` | `dynamodb:us-east-1.123456789012` |
| Table | `database-schema` | `instance/shop-prod/schemas/orders` | `dynamodb:us-east-1.123456789012.orders` |

Each run extracts one AWS region. The connector reads the AWS region and the
12-digit AWS account ID from each table's ARN
(`arn:aws:dynamodb:{region}:{accountId}:table/{table}`), and refuses any table
missing a valid matching ARN. DynamoDB uses the entry types of the database
category, whose schema level holds schemaless tables and collections. Because
DynamoDB has no database level, a table sits directly under the instance. That
is why the entry type of a table is `database-schema` and its entry ID and
resource contain `schemas/` without a `databases/` segment.

*   **Entry ID.** The connector keeps ASCII letters, digits, `.`, `_`, and `-`
    of a table name and writes every other character as its UTF-8 bytes, each
    byte as `~` and two uppercase hexadecimal digits. It never rewrites
    `platform_instance`.
*   **Fully qualified name.** Unlike sources that use `platform_instance` as the
    first segment, a DynamoDB fully qualified name starts with the AWS region
    and 12-digit AWS account ID from the table's ARN. The connector writes a
    segment that contains `.`, `:`, a backtick, or whitespace in backticks, and
    doubles a backtick in the segment: a table named `events.v2` gives
    ``dynamodb:us-east-1.123456789012.`events.v2` ``. On an empty run accepted
    with `--allow-empty`, no table ARN is present, so `fullyQualifiedName` is
    omitted from the account-and-region entry.
*   **Entry source.** `entrySource.system` is `DYNAMODB`. The display name is
    the table name in DynamoDB, unchanged; for the AWS account and region, it is
    `platform_instance`. `entrySource.resource` follows the hierarchy with the
    project from `--entry-group`: `projects/PROJECT/instances/shop-prod` for the
    account and region, and `projects/PROJECT/instances/shop-prod/schemas/orders`
    for a table.

### Properties

In Knowledge Catalog, an entry carries its metadata in *aspects*. Every entry
has a `source-metadata` aspect with `system: DYNAMODB`, a `nativeType`
(`ACCOUNT_REGION` or `TABLE`), `region` set to the AWS region (for example
`us-east-1`), and string properties on table entries. The `ACCOUNT_REGION` entry
carries no `properties` map.

| Property | Entry | Value | When present |
| :-- | :-- | :-- | :-- |
| `partition_key` | Table | Partition (HASH) key attribute name | When reported by the extractor (present in sampled schema) |
| `sort_key` | Table | Sort (RANGE) key attribute name | When the table has a sort key and it is reported by the extractor |
| `schema_source` | Table | `SAMPLED`: fields come from items scanned by the extractor | When the entry has a `schema` aspect |
| `schema_sampling_size` | Table | `schema_sampling_size` of the recipe | When set in the recipe |
| `schema_downsampled` | Table | `True`: the table has more fields than `max_schema_size` and the schema holds the most frequent ones only | When the entry has a `schema` aspect and the extractor reports it |
| `schema_total_fields` | Table | Total number of fields found before downsampling | When the entry has a `schema` aspect and the extractor reports it |
| `schema_fields_omitted` | Table | Count of fields omitted by Knowledge Catalog limits, with raw omitted field paths copied verbatim up to 4,096 bytes (including dynamic `Map` keys containing `@` or `*`, for example `2 (*star, user@example.com)`); `0` if none. Anyone with read access to the entry group can see `source-metadata.properties`; no redaction or schema-level stripping is applied to these paths. | When the entry has a `schema` aspect or every sampled field was omitted |

Approximate item counts reported by the extractor (`table.totalItems`) are
intentionally omitted from `source-metadata.properties` because DynamoDB updates
them roughly every six hours and they change continuously across runs.

### Fields and types

The fields of a non-empty table are in the `schema` aspect of its entry (an
empty table with zero sampled items—or a table whose sampled fields are all
omitted by Knowledge Catalog limits—omits the `schema` aspect and
`schema_source`). Each field has a `dataType` and a Knowledge Catalog type,
`metadataType`. The `dataType` is the name of the type as the extractor reports
it; the connector does not rename it.

| In DynamoDB | `dataType` | `metadataType` |
| :-- | :-- | :-- |
| String (`S`) | `String` | `STRING` |
| Number (`N`) | `Numbers` | `NUMBER` |
| Binary (`B`) | `Bytes` | `BYTES` |
| Boolean (`BOOL`) | `Boolean` | `BOOLEAN` |
| Null (`NULL`) | `Null` | `OTHER` |
| Map (`M`) | `Map` | `STRUCT` |
| List (`L`) | `List` | `OTHER` |
| String set (`SS`) | `String List` | `STRING` |
| Number set (`NS`) | `Number List` | `NUMBER` |
| Binary set (`BS`) | `Binary Set` | `BYTES` |
| Several types in one attribute | `mixed` | `STRUCT` if it has nested fields; otherwise `OTHER` |

*   **Mode and primary key.** `REPEATED` for `List`, `String List`,
    `Number List`, and `Binary Set`; `REQUIRED` for a table's top-level
    partition key and sort key attributes when they appear in the sampled schema
    (which the extractor reports as not nullable); and `NULLABLE` for every
    other field. When all key attributes reported by the extractor are present
    in the top-level schema, `schema.primaryKey` records them in canonical
    `[partition_key]` or `[partition_key, sort_key]` order. If a composite-key
    table exceeds `max_schema_size` and downsampling drops the sort key while
    keeping the partition key, the extractor reports only `Partition Key` and
    `schema.primaryKey` records `[partition_key]` alone even though the
    partition key is not unique without the sort key (check `schema_downsampled`
    in `source-metadata.properties`).
*   **Nested fields and dotted attribute names.** The extractor recursively
    expands `Map` attributes into dot-delimited field paths, but does not expand
    `List` attributes. A field with nested fields is a `STRUCT`, regardless of
    its `dataType`. A field nests only below a listed `Map` or `mixed` parent
    field; the connector never synthesizes missing parents, so a top-level
    attribute whose own name contains dots (such as `col.with.dot`) remains a
    single top-level field unless the extractor also lists a `Map` or `mixed`
    attribute with a matching prefix.
*   **Order.** The extractor sorts fields by how often they appear in the
    sampled items (descending) and then by field path (ascending), and keeps at
    most `max_schema_size` fields (default 300). Fields keep the order in which
    the extractor lists them.
*   **Fields that are left out.** Knowledge Catalog rejects a field path that
    contains `@` or `*` or that has an empty part (such as an empty map key
    `m.` directly below a listed `Map` `m`), nesting deeper than 32 levels, or
    more than 10,000 fields in one table. The connector leaves those fields out
    of `schema.fields` (never renaming them) and records the count and **raw
    omitted field paths verbatim** (up to 4,096 bytes) in
    `source-metadata.properties.schema_fields_omitted`. Because the extractor
    recursively expands nested `Map` (`M`) keys into field paths, dynamic map
    keys containing `@` or `*` (such as email addresses or user IDs) are still
    written verbatim into `schema_fields_omitted`—anyone with read access to the
    entry group can see them, with no redaction or schema-level stripping
    applied. Inspect the dry-run `.jsonl` output for sensitive table, attribute,
    and nested map-key names and exclude affected tables with `table_pattern`
    before uploading. If every sampled field of a table is omitted, the
    connector omits the `schema` aspect and `schema_source` while still
    recording `schema_fields_omitted`.

## Metadata that is not imported

The following are in DynamoDB and not in Knowledge Catalog:

*   Global secondary indexes and local secondary indexes.
*   Approximate item counts, table size in bytes, billing mode, provisioned
    throughput, table class, streams, time-to-live settings, encryption
    settings, point-in-time recovery, and global table replicas.
*   Key or attribute definitions from `DescribeTable` for attributes that do not
    appear in the sampled items.
*   The element type of a `List` attribute and nested attributes of maps inside
    a list.
*   AWS table tags (`extract_table_tags` must stay `false`), classification
    terms (`classification.enabled` must stay `false`), and domain assignments.
*   Users, IAM policies, owners, descriptions, and creation and update times.
*   Tables in other AWS regions.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. For DynamoDB, this means:

*   Use one entry group and one recipe for each AWS account and region. Two
    recipes with the same `platform_instance` value and the same entry group
    delete each other's entries.
*   Change a filter with care. If you change `table_pattern` (which matches
    `REGION.TABLE`), the import deletes the entries of tables that are now
    filtered out.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; 2 MiB
for the `schema` aspect; and 120 KiB for the `source-metadata` aspect. If one
object is over a limit, the connector stops the whole run and never shortens a
name. To import the rest, leave the table out with `table_pattern`, or lower
`max_schema_size` for a schema that is too large.

## Limitations

*   **A failure while listing tables after the first page is not reported.** The
    extractor catches exceptions while paginating `ListTables` and only logs
    them. If listing fails on the first page, no tables are returned and the
    connector refuses the empty run. If listing fails on a later page, the
    extractor returns a partial list with no warning, so the import can miss
    tables and only the deletion check protects existing entries.
*   **One AWS region per recipe.** The extractor lists tables only from the
    single region configured on the AWS client.
*   **The schema comes from a sample.** The extractor infers a table's schema by
    running a `Scan` of up to `schema_sampling_size` items (default 100), plus
    any specific items configured in `include_table_item` (up to 100 keys per
    table). An attribute that is in none of the scanned items is missing. An
    empty table—or a table whose key attributes are dropped during downsampling
    above `max_schema_size`—has no key attributes reported (or, if only the sort
    key of a composite-key table is dropped during downsampling, reports
    `Partition Key` without `Sort Key` so `schema.primaryKey` holds only
    `[partition_key]`), and an empty table omits the `schema` aspect. Because
    aspect sync mode is `INCREMENTAL`, a previously imported `schema` aspect
    stays on an entry if the table later becomes empty.
*   **Dotted attribute names alongside a `Map` or `mixed` attribute of the same
    prefix.** If a table has both a `Map` (or `mixed`) attribute `a` and a
    top-level attribute literally named `a.b`, the extractor keys its internal
    schema by path tuple (`("a.b",)` vs. `("a", "b")`) and therefore emits
    **two** `SchemaField` entries with `fieldPath: "a.b"` (sorted by descending
    frequency, then ascending path). Both map to child `b` under `a`; the
    connector keeps the first (higher-frequency) listing and drops the duplicate
    (if the literal top-level `a.b` was a key attribute, it is nested under `a`
    and omitted from `schema.primaryKey`).
*   **Lists are not expanded.** The extractor does not inspect elements inside a
    `List` (`L`) attribute, even when the list holds maps.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
