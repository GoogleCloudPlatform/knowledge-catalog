# Import metadata from MongoDB

This page describes how to import the metadata of a MongoDB deployment into
Knowledge Catalog with the Knowledge Catalog connector, and how the objects of
the deployment appear there. An import creates one entry for the deployment (the
*source instance* of the README), one for each database, and one for each
collection. A collection's entry has a schema that is sampled from the
collection's documents. On this page, "collection" also stands for a view and
for a time-series collection. The [README](../README.md) covers what is common
to all sources: the prerequisites for Google Cloud, the flags, and the checks
during a run.

The connector extracts the metadata with the MongoDB source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source. For what
this dependency means for versions, recipes, output, and network access, see
[Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Create or choose a MongoDB user that can read the databases that you want to
    extract. The built-in role `readAnyDatabase` is sufficient. The extractor
    lists the databases and collections and reads a sample of each collection's
    documents: 1,000 documents with the recipe template. It only reads.

## Install the connector

Install the connector with the MongoDB extra in an isolated, ephemeral Python
virtual environment or container, pinned to a signed release tag (replace `TAG`
with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[mongodb] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template,
    [mongodb.yaml](../kc_connector/recipes/mongodb.yaml), to `recipe.yaml`. The
    template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/mongodb.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Put the connection string into the environment variable `MONGO_URI`, where
    the template reads it. Use the connection string format of your deployment,
    with TLS enabled (`tls=true`, or `mongodb+srv://...` which enables TLS by
    default; omit `tls=true` only for local testing), and percent-encode special
    characters in the user name and password. Do not write the connection string
    or a password into the recipe.

    ```bash
    export MONGO_URI='mongodb://USER:PASSWORD@HOST:27017/?tls=true&authSource=admin'
    ```

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `platform_instance` | Required. A name of your choice for the MongoDB deployment. Do not use a host name: choose a name that stays the same when hosts change. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `shop-prod` |
| `database_pattern.allow` | The databases to extract, as regular expressions | `^shop$` |
| `collection_pattern.deny` | The collections to leave out, as regular expressions on `DATABASE.COLLECTION`, for example `'^shop\.expensive_view$'`. In double quotes, write `\\.`. | Empty |
| `hostingEnvironment` | What you declare the deployment to be: `SELF_HOSTED`, `ATLAS`, or `AWS_DOCUMENTDB`. Any other value stops the run. The connector records the value on the deployment's entry and does not compare it with the deployment. | `SELF_HOSTED` |
| `enableSchemaInference` | Whether the extractor reads documents to find the fields of a collection | `true` |
| `schemaSamplingSize` | The number of documents to read in each collection | `1000` |
| `useRandomSampling` | Whether the documents are a random sample. For a view, MongoDB then runs the whole pipeline of the view. | `true` |
| `maxSchemaSize` | The largest number of fields in a schema. Beyond it, the schema keeps the most frequent fields. | `300` |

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

MongoDB adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts two extractor warnings. It prints each one in a line that
starts with `extractor warning accepted as normal for this source:` and
continues. Any other warning stops the run, except the one that the paragraph
after this list describes.

*   `Too many schema fields`: a collection has more fields than `maxSchemaSize`.
    Its schema holds the most frequent fields only.
*   `Unrecognized column types found` or `Unrecognized column type found`: the
    extractor does not recognize the type of a field. The field is imported; see
    the last row of the table in [Fields and types](#fields-and-types).

The extractor reports the warning `No metadata was produced by the source` when
it finds nothing. If the extractor wrote no records, this warning does not stop
the run at this step. The connector prints it in a line that starts with
`extractor warning left to a later check:`. The check for an empty result then
decides whether the run continues; see `--allow-empty` in
[Run the connector](../README.md#run-the-connector).

### Example output

This example is the complete output of the second command for a deployment with
one database and four collections and an empty entry group. Names are
placeholders.

```text
reading the recipe recipe.yaml
recipe: source mongodb, platform_instance shop-prod
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
extraction: 29 records for 5 entities, no failure
extractor output not used: 5 x browsePathsV2, 5 x status
schema fields left out, because Knowledge Catalog rejects their names or takes no more than 10,000 fields in one schema: 3
conversion: 6 entries
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (6 entries)
uploading the import file to gs://BUCKET/mongodb/shop-prod/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

## Imported entries

The examples are for the collection `orders` in the database `shop`, with
`platform_instance: shop-prod`.

| MongoDB | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Deployment | `database-instance` | `instance/shop-prod` | `mongodb:shop-prod` |
| Database | `database-database` | `instance/shop-prod/databases/shop` | `mongodb:shop-prod.shop` |
| Collection | `database-schema` | `instance/shop-prod/databases/shop/schemas/orders` | `mongodb:collection:shop-prod.shop.orders` |

The deployment is what the connection string connects to: a standalone server, a
replica set, a sharded cluster, or a managed service. MongoDB uses the entry
types of the database category, whose third level is named schema. That is why
the entry type of a collection is `database-schema` and its entry ID and
resource contain `schemas/`.

*   **Entry ID.** The connector keeps ASCII letters, digits, `.`, `_`, and `-`
    of a database or collection name and writes every other character as its
    UTF-8 bytes, each byte as `~` and two uppercase hexadecimal digits: `a/b`
    becomes `a~2Fb`. It never rewrites `platform_instance`.
*   **Fully qualified name.** The connector writes a name that contains `.`,
    `:`, a backtick, or whitespace in backticks, and doubles a backtick in the
    name: `events.v2` gives ``mongodb:collection:shop-prod.shop.`events.v2` ``.
*   **Entry source.** The system is `MONGODB`. The display name is the name in
    MongoDB, unchanged; for the deployment, it is `platform_instance`. The
    resource follows the hierarchy with the project from `--entry-group`:
    `projects/PROJECT/instances/shop-prod` for the deployment,
    `projects/PROJECT/instances/shop-prod/databases/shop` for a database, and
    `projects/PROJECT/instances/shop-prod/databases/shop/schemas/orders` for a
    collection.

### Properties

In Knowledge Catalog, an entry carries its metadata in *aspects*. Every entry
has a `source-metadata` aspect with the system `MONGODB`, a native type
(`DEPLOYMENT`, `DATABASE`, or `COLLECTION`), and properties. All property values
are strings. A database entry has no properties.

| Property | Entry | Value | Present |
| :-- | :-- | :-- | :-- |
| `declared_hosting_environment` | Deployment | `hostingEnvironment` of the recipe | If the recipe sets it |
| `schema_source` | Collection | `SAMPLED`: the fields come from documents that the extractor read | If the entry has a `schema` aspect |
| `schema_inference_enabled` | Collection | `True` or `False`, from `enableSchemaInference` of the recipe | If the recipe sets it |
| `schema_sampling_size` | Collection | `schemaSamplingSize` of the recipe; `all` if the recipe sets it to `null` | If the recipe sets it |
| `schema_downsampled` | Collection | `True`: the collection has more fields than `maxSchemaSize` and the schema holds the most frequent ones only | If the entry has a `schema` aspect and the extractor reports it |
| `schema_total_fields` | Collection | The number of fields that the extractor found before it kept the most frequent ones | If the entry has a `schema` aspect and the extractor reports the number |
| `schema_fields_omitted` | Collection | The number of fields that the connector left out, with their paths if they fit in 4,096 bytes, for example `3 (@class, tags., prefs.*theme)`; `0` if none | If the entry has a `schema` aspect |

### Fields and types

The fields of a collection are in the `schema` aspect of its entry. Each field
has a `dataType` and a Knowledge Catalog type, `metadataType`. The `dataType` is
the name of the type as the extractor reports it; the connector does not rename
it.

| In MongoDB | `dataType` | `metadataType` |
| :-- | :-- | :-- |
| String | `string` | `STRING` |
| 32-bit integer, 64-bit integer, double, Decimal128 | `integer`, `biginteger`, `float`, `numberDecimal` | `NUMBER` |
| Boolean | `boolean` | `BOOLEAN` |
| Date, timestamp | `date`, `timestamp` | `TIMESTAMP` |
| ObjectId | `oid` | `STRING` |
| Binary data of the UUID subtype 4, with `uuidRepresentation: standard` as in the template | `uuid` | `STRING` |
| Other binary data, including the legacy UUID subtype 3 | `binary` | `BYTES` |
| Regular expression, JavaScript code | `regex`, `javascript` | `STRING` |
| Embedded document | `OBJECT` | `STRUCT` |
| Array | `ARRAY` | `STRUCT` for an array of documents, which has nested fields; otherwise `OTHER` |
| Several types in one field, or null in every document that was read | `mixed` | `OTHER` |
| DBRef (a reference to another document), min key, max key | `dbref`, `minKey`, `maxKey` | `OTHER` |
| A type that the extractor does not recognize | `unknown`, or another name | `OTHER` |

*   **Mode.** `REPEATED` for an array, `REQUIRED` for a top-level `_id` that the
    extractor reports as not nullable, and `NULLABLE` for every other field. The
    mode is never taken from a validator.
*   **Nested fields.** A field with nested fields is a `STRUCT`, regardless of
    its `dataType`. A field is nested below an embedded document, an array or a
    `mixed` field that the extractor lists; the connector adds no field that the
    extractor does not list.
*   **Keys that contain a dot.** The extractor joins the names of nested fields
    with dots, so a dot in a key's own name looks like nesting. The connector
    keeps the dot in the name unless the extractor lists a field that can hold
    the key:
    *   A key `a.b` in a collection with no field `a`, or with a field `a` that
        is a scalar, is one field named `a.b`.
    *   A key `ui.theme` in the document `prefs` is the field `ui.theme` of
        `prefs`.
    *   A key `a.b` in a collection where `a` is a document, an array or `mixed`
        cannot be told from the field `b` of `a`, and appears as that field. If
        both exist, they are one field with the `dataType` that the extractor
        lists last and with the nested fields of both.
*   **Order.** Fields are in the order in which the extractor lists them, not in
    the order of the documents.
*   **Fields that are left out.** The connector leaves out a field whose name
    contains `@` or `*`, which Knowledge Catalog rejects, and a field whose name
    is empty, together with the fields nested below it. A path that ends with a
    dot directly after a document, an array or a `mixed` field that the
    extractor lists, such as `tags.` when `tags` is a document, is read as an
    empty name and left out. Any other leading, trailing or repeated dot stays
    in the field's name, for example `a.`, `.a` or `a..b`. The connector also
    leaves out the fields beyond 10,000 in one collection. It never renames a
    field.

## Metadata that is not imported

The following are in MongoDB and not in Knowledge Catalog:

*   The databases `admin`, `config`, and `local`, which the extractor skips, and
    `system.*` collections.
*   The definition of a view.
*   Indexes, shard keys, validators, and document counts and sizes.
*   Users, roles, owners, tags, descriptions, and creation and update times.
*   The kind and topology of the deployment. `hostingEnvironment` is recorded as
    you declare it.
*   The element type of an array of scalars.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. For MongoDB, this means:

*   Use one entry group and one recipe for each deployment. Two recipes with the
    same `platform_instance` value and the same entry group delete each other's
    entries.
*   Change a filter with care. If you change `database_pattern` or
    `collection_pattern`, the import deletes the entries of what is now filtered
    out.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; 2 MiB
for the `schema` aspect; and 120 KiB for the `source-metadata` aspect. If one
object is over a limit, the connector stops the whole run and never shortens a
name. To import the rest, leave the object out with `database_pattern` or
`collection_pattern`, or lower `maxSchemaSize` for a schema that is too large.

## Limitations

*   **The schema comes from a sample.** A field that is in none of the documents
    that were read is missing. With `useRandomSampling: true`, a field that few
    documents have can be in the schema after one import and gone after the
    next.
*   **Collections, views, and time-series collections look the same.** All three
    have the native type `COLLECTION`. Nothing in Knowledge Catalog marks a view
    as a view.
*   **A schema that is no longer extracted stays.** If you set
    `enableSchemaInference` to `false`, the import file has no `schema` aspect
    for a collection. With aspect sync mode `INCREMENTAL`, the import job does
    not change an aspect that the file does not list, so the entry keeps the
    fields of the earlier import.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
