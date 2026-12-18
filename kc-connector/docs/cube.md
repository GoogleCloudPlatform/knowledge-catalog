# Import metadata from Cube

This page describes how to import the data model of a Cube deployment into
Knowledge Catalog with the Knowledge Catalog connector, and how its objects
appear there. An import creates one entry for the deployment (the *source
instance* of the README), one for each cube and view, and entry links from a
view to the cubes that it includes and from a cube to the cubes that it joins.
The [README](../README.md) covers what is common to all sources: the
prerequisites for Google Cloud, the flags, and the checks during a run.

The connector extracts the metadata with the Cube source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source. For what
this dependency means for versions, recipes, output, and network access, see
[Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Make sure that the machine can reach the API of the Cube deployment over
    HTTPS (TLS), and create a least-privilege read-only API token that can read
    the data model. The extractor changes nothing in Cube.

## Install the connector

Install the connector with the Cube extra in an isolated, ephemeral Python
virtual environment or container, pinned to a signed release tag (replace `TAG`
with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[cube] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template, [cube.yaml](../kc_connector/recipes/cube.yaml), to
    `recipe.yaml`. The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/cube.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Set the API token in the environment. Do not write a token into the recipe.

    ```bash
    export CUBE_API_TOKEN='TOKEN'
    ```

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `platform_instance` | Required. A name of your choice for the deployment. Do not use a host name: choose a name that stays the same when hosts change. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `acme-cube` |
| `api_url` | The address of the deployment's API. It must end with `/cubejs-api`; the extractor adds the version of the API itself. | `https://cube.example.com/cubejs-api` |

The connector stops on a recipe that:

*   Sets `include_cubes` or `include_views` to `false`, because leaving either
    out would delete existing cube or view entries on a `FULL` import.
*   Sets `include_lineage` to `false`, because the extractor would omit
    view-to-cube upstream lineage and the import would drop view `reference`
    entry links.
*   Sets `emit_member_details` to `false`, because the extractor would omit join
    and folder properties and the import would drop cube join links, `join_*`
    properties, and `view_folders`.
*   Sets `tag_measures_and_dimensions` to `false`, because schema fields would
    lose their `MEASURE` and `DIMENSION` semantics.
*   Sets `emit_semantic_model_entities` to `true`, because the extractor would
    emit `semanticModel` and `metric` entities instead of view datasets,
    dropping views and deleting existing view entries on a `FULL` import.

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

Cube adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts no extractor warning for Cube: any warning stops the run.

### Example output

This example is the complete output of the second command for a deployment with
four cubes and two views, and an empty entry group. Names are placeholders.

```text
reading the recipe recipe.yaml
recipe: source cube, platform_instance acme-cube
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
extraction: 54 records for 10 entities, no failure
left out by a rule of the profile: 1 x container that stands for the deployment
left out by a rule of the profile: 3 x tag, written on the objects and fields that have it
extractor output not used: 7 x browsePathsV2, 1 x containerProperties, 7 x status, 3 x tagKey, 2 x viewProperties
conversion: 7 entries, 9 entry links
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (7 entries, 9 entry links)
uploading the import file to gs://BUCKET/cube/acme-cube/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

## Imported entries

The examples are for `platform_instance: acme-cube` and a data model with the
cube `order_items` and the view `sales_analytics`.

| Cube | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Deployment | `bi-instance` | `instance/acme-cube` | `cube:acme-cube` |
| Cube | `bi-dataset` | `instance/acme-cube/datasets/order_items` | `cube:dataset:acme-cube.order_items` |
| View | `bi-dataset` | `instance/acme-cube/datasets/sales_analytics` | `cube:dataset:acme-cube.sales_analytics` |

Cube is a semantic layer: it has no folders, dashboards, or charts, so an import
creates no entries of those types. A cube and a view are identified by their
names in the data model, which are unique in a deployment.

*   **Parent.** Every cube and view is under the deployment.
*   **Fully qualified name.** The names use Knowledge Catalog's `cube` system:
    `cube:acme-cube` for the deployment and `cube:dataset:acme-cube.NAME` for a
    cube or a view.
*   **Entry source.** The system is `CUBE`. The display name is the title of the
    cube or view, and `platform_instance` for the deployment. The description is
    the description in the data model. The resource is the hierarchy path
    `projects/PROJECT/instances/acme-cube` for the deployment and
    `projects/PROJECT/instances/acme-cube/datasets/DISPLAY_NAME` for a cube or a
    view, where `PROJECT` is the project in `--entry-group`. If the extractor
    reports an address for a cube or view, it is kept in `externalUrl` on
    `source-metadata`.

### Aspects

Every entry has a `source-metadata` aspect with the system `CUBE`, a native type
(`DEPLOYMENT`, `CUBE`, or `VIEW`), and properties. All property values are
strings.

| Property | Entry | Value |
| :-- | :-- | :-- |
| `file_name` | Cube, view | The file of the data model that defines it, for example `cubes/orders.yml` |
| `externalUrl` | Cube, view | The link to the object in Cube, if the extractor reports one |
| `segments` | Cube | The names of the segments of the cube |
| `join_NAME` | Cube | The kind of the join to the cube `NAME`, for example `belongsTo` |
| `view_folders` | View | The folders of the view, as a JSON object of the folder's name to its members, for example `{"Revenue": "gross_revenue, net_revenue"}`. Present if the view has folders. |
| `schema_fields_omitted` | Cube, view | The number of members that the connector left out (with omitted paths in parentheses when they fit within 4,096 bytes); `0` if none |

The further aspects:

| Aspect | Entry | Content | Present |
| :-- | :-- | :-- | :-- |
| `contacts` | Cube, view | One identity with the role `owner` for each owner | If the extractor reports owners; the extractor version that this page describes reports none |
| `business-tags` | Cube, view | One tag for each tag: a tag `key:value` has a key and a value, any other tag is a key with an empty value | If the extractor reports tags; the extractor version that this page describes reports none |
| `dataset-model` | Cube, view | `measureCount` and `dimensionCount`: the numbers of measures and dimensions that Cube reports | If the extractor reports the counts |
| `schema` | Cube, view | The members. `dataType` is the type in Cube, for example `string`, `time`, or `measure (sum)`. `semantic` is `MEASURE` or `DIMENSION`. `description` is the description of the member. A member has no mode. | If the extractor reports members |

### Entry links

All entry links have the type `reference`.

| From | To | Meaning |
| :-- | :-- | :-- |
| View | Cube | The view includes members of the cube |
| Cube | Cube | The cube joins the other cube |

## Metadata that is not imported

The following are in Cube or in the extractor's output, and not in Knowledge
Catalog:

*   The definition of a view, the SQL of a cube, the definitions of segments,
    and pre-aggregations.
*   The lineage from a member of a view to a member of a cube, and to warehouse
    tables.
*   The display format of a measure, such as `currency`.
*   The type and the address of the deployment. The extractor reports them on a
    container that stands for the deployment, which is not an entry.
*   Owners and tags of a cube or a view in Cube. The extractor reports none.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. For Cube, this means:

*   Use one entry group and one recipe for each deployment. Two recipes with the
    same `platform_instance` value and the same entry group delete each other's
    entries.
*   A cube or a view that is renamed in the data model gets a new entry, and the
    import deletes the old one with the aspects that users added to it. The
    extractor reports no other identifier.
*   A cube or a view that the API token can no longer read is deleted in
    Knowledge Catalog.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; 2,000
characters for a description; and 120 KiB for an aspect. A description that is
longer is left out, and the property `description_omitted_chars` gives its
length. If an object is over another limit, the connector stops the whole run
and never shortens a name.

## Limitations

*   **Cubes and views share one entry type.** Both are `bi-dataset`; the native
    type tells them apart.
*   **The counts can differ from the members.** `dimensionCount` is the number
    that Cube reports, which can be higher than the number of dimensions among
    the members that the extractor lists.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
