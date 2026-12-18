# Import metadata from Metabase

This page describes how to import the metadata of a Metabase instance into
Knowledge Catalog with the Knowledge Catalog connector, and how its objects
appear there. An import creates one entry for the Metabase instance (the *source
instance* of the README), one for each collection, dashboard, question, and
model, and entry links from dashboards to their questions and pinned models, and
from questions to the models that they read. The [README](../README.md) covers
what is common to all sources: the prerequisites for Google Cloud, the flags,
and the checks during a run.

The connector extracts the metadata with the Metabase source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source, except
`platform_instance`, which the connector reads itself. For what this dependency
means for versions, recipes, output, and network access, see
[Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Make sure that the machine can reach Metabase over HTTPS (TLS), and create
    or choose a least-privilege read-only Metabase user for the extraction. The
    extractor reads the collections, dashboards, and cards that this user can
    see, and the databases and tables that they name. It changes nothing in
    Metabase.

## Install the connector

Install the connector with the Metabase extra in an isolated, ephemeral Python
virtual environment or container, pinned to a signed release tag (replace `TAG`
with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[metabase] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template,
    [metabase.yaml](../kc_connector/recipes/metabase.yaml), to `recipe.yaml`.
    The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/metabase.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Set the user name and the password in the environment. Do not write a
    password into the recipe.

    ```bash
    export METABASE_USER='USER'
    export METABASE_PASSWORD='PASSWORD'
    ```

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `platform_instance` | Required. A name of your choice for the Metabase instance. Do not use a host name: choose a name that stays the same when hosts change. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. The connector reads it and does not pass it to the extractor. | `acme-metabase` |
| `connect_uri` | The address of Metabase. The links of the entries to Metabase start with it. | `https://metabase.example.com` |
| `extract_models` | Required, must be `true`. Any other value stops the run. | `true` |
| `exclude_other_user_collections` | Whether to leave out the personal collections of other users | `true` |
| `default_schema` | The schema of the tables that a SQL question names without a schema | `public` |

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

Metabase adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts no extractor warning for Metabase: any warning stops the
run.

### Example output

This example is the complete output of the second command for a Metabase with
four collections, two dashboards, seven questions, and two models, and an empty
entry group. Names are placeholders.

```text
reading the recipe recipe.yaml
recipe: source metabase, platform_instance acme-metabase
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
extraction: 101 records for 17 entities, no failure
left out by a rule of the profile: 2 x tag that the extractor makes for a collection
extractor output not used: 14 x browsePathsV2, 10 x globalTags, 3 x inputFields, 15 x status, 2 x tagKey, 2 x upstreamLineage, 2 x viewProperties
conversion: 16 entries, 7 entry links
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (16 entries, 7 entry links)
uploading the import file to gs://BUCKET/metabase/acme-metabase/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

## Imported entries

The examples are for `platform_instance: acme-metabase`, the collection `7`
inside the collection `5`, the dashboard `2`, the question `42`, and the model
`41`.

| Metabase | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Instance | `bi-instance` | `instance/acme-metabase` | `metabase:acme-metabase` |
| Collection | `bi-folder` | `instance/acme-metabase/folders/7` | `metabase:folder:acme-metabase.7` |
| Dashboard | `bi-dashboard` | `instance/acme-metabase/dashboards/2` | `metabase:dashboard:acme-metabase.2` |
| Question (card) | `bi-chart` | `instance/acme-metabase/charts/42` | `metabase:chart:acme-metabase.42` |
| Model | `bi-dataset` | `instance/acme-metabase/datasets/41` | `metabase:dataset:acme-metabase.41` |

Every object is identified by the ID that Metabase gives it, so an object that
is renamed keeps its entry. An entry ID names no collection, so an object that
is moved to another collection keeps its entry ID and its fully qualified name.

*   **Parent.** Every collection, dashboard, question, and model has the
    instance entry (`instance/acme-metabase`) as its `parentEntry` and sole
    ancestor; `entrySource.resource` carries the full collection display-name
    hierarchy.
*   **Fully qualified name.** The names use Knowledge Catalog's `metabase`
    system: `metabase:acme-metabase` for the instance and, for example,
    `metabase:chart:acme-metabase.42` for a question.
*   **Entry source.** The system is `METABASE`. The display name is the name or
    title in Metabase, and `platform_instance` for the instance. The resource is
    the hierarchy path starting with `projects/PROJECT/instances/acme-metabase`
    and built from display names (for example
    `projects/PROJECT/instances/acme-metabase/folders/Sales
    Analytics/charts/Total Revenue`), where `PROJECT` is the project in
    `--entry-group`. The address of the object in Metabase, for example
    `https://metabase.example.com/card/42`, is in `externalUrl` on
    `source-metadata`; a collection has none, because the extractor reports no
    address for it. The description is the description in Metabase.

### Aspects

Every entry has a `source-metadata` aspect with the system `METABASE`, a native
type (`INSTANCE`, `COLLECTION`, `DASHBOARD`, `QUESTION`, or `MODEL`), and
properties. All property values are strings.

| Property | Entry | Value |
| :-- | :-- | :-- |
| `database_id` | Question | The ID of the Metabase database that the question queries |
| `externalUrl` | Dashboard, question, model | The address of the object in Metabase, if the extractor reports one |
| `query_type` | Model | `native` for a SQL model |
| `display_type` | Model | How the model is displayed, for example `table` |
| `schema_fields_omitted` | Model | The number of fields that the connector left out; `0` if none |

The further aspects:

| Aspect | Entry | Content | Present |
| :-- | :-- | :-- | :-- |
| `contacts` | Dashboard, question, model | One identity with the role `owner` for the user that the extractor reports as the owner. The name is the user's email address, which is also the identity's `id`. | If the extractor reports an owner |
| `chart` | Question | `chartType`: the visualization, for example `LINE`, `BAR`, or `TABLE`. `measures` and `dimensions`: the names of the aggregations and of the columns of the question. `queryLanguage`: `SQL` for a SQL question. Empty parts are left out. | If any part has a value |
| `schema` | Model | The fields of the model. `dataType` is the type in Metabase, for example `type/Decimal`. A field has no mode, because the extractor does not report whether a field can be empty. | If the extractor reports fields |

### Entry links

All entry links have the type `reference`.

| From | To | Meaning |
| :-- | :-- | :-- |
| Dashboard | Question | The question is on the dashboard |
| Dashboard | Model | The model is pinned on the dashboard |
| Question | Model | The question reads the model |

## Metadata that is not imported

The following are in Metabase or in the extractor's output, and not in Knowledge
Catalog:

*   The SQL text of a question or a model. It can hold literal values of the
    data.
*   The warehouse tables that a question or a model reads, and the lineage to
    them.
*   The tags `metabase_collection_NAME`. Metabase has no tags; the extractor
    makes one for each collection, which repeats the folder.
*   The filters of a question, and the time and the user of the last change.
*   Metrics, segments, snippets, timelines, the users and groups themselves, and
    permissions.
*   The owner, the address, and the properties of a collection. The extractor
    reports only its name, its description, and its ID.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. For Metabase, this means:

*   Use one entry group and one recipe for each Metabase instance. Two recipes
    with the same `platform_instance` value and the same entry group delete each
    other's entries.
*   Change `exclude_other_user_collections` with care, and keep the extraction
    user's permissions stable. The import deletes the entries of the collections
    that the extractor no longer sees, and of everything in them.
*   An object that is deleted or archived in Metabase is deleted in Knowledge
    Catalog. A model that is turned back into a question gets a new entry under
    `charts/`, and its entry under `datasets/` is deleted.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; 2,000
characters for a description; and 120 KiB for an aspect. A description that is
longer is left out, and the property `description_omitted_chars` gives its
length. If an object is over another limit, the connector stops the whole run
and never shortens a name.

## Limitations

*   **The instance is what you name it.** The extractor writes no instance into
    its output, so the connector cannot check that the output is of the Metabase
    that `platform_instance` names.
*   **Names of measures and dimensions are split at `, `.** The extractor joins
    the names into one text with `, `. A name that itself holds `, ` becomes two
    names in the `chart` aspect.
*   **A model that reads a model has no link to it.** The extractor reports only
    warehouse tables as what a model reads.
*   **The addresses are the ones the extractor reports.** If the extractor
    reaches Metabase on an internal address, the `externalUrl` properties of the
    entries use that address.
*   **Moving an object to another collection does not change its `parentEntry`.**
    Every entry below the instance keeps `instance/<platform_instance>` as its
    `parentEntry` and sole ancestor, while `entrySource.resource` updates to the
    new collection path on the next import.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
