# Import metadata from Grafana

This page describes how to import the metadata of a Grafana instance into
Knowledge Catalog with the Knowledge Catalog connector, and how its objects
appear there. An import creates one entry for the Grafana instance (the *source
instance* of the README), one for each folder, dashboard, panel, and panel
query, and entry links from dashboards to their panels and from panels to their
queries. The [README](../README.md) covers what is common to all sources: the
prerequisites for Google Cloud, the flags, and the checks during a run.

The connector extracts the metadata with the Grafana source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source. For what
this dependency means for versions, recipes, output, and network access, see
[Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Make sure that the machine can reach Grafana over HTTPS (TLS), and create a
    least-privilege read-only service account in Grafana with a token that can
    read the folders and dashboards to import. The extractor changes nothing in
    Grafana.

## Install the connector

Install the connector with the Grafana extra in an isolated, ephemeral Python
virtual environment or container, pinned to a signed release tag (replace `TAG`
with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[grafana] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template,
    [grafana.yaml](../kc_connector/recipes/grafana.yaml), to `recipe.yaml`. The
    template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/grafana.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Set the token of the service account in the environment. Do not write a
    token into the recipe.

    ```bash
    export GRAFANA_TOKEN='TOKEN'
    ```

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `platform_instance` | Required. A name of your choice for the Grafana instance. Do not use a host name: choose a name that stays the same when hosts change. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `acme-grafana` |
| `url` | The address of Grafana that users open. The links of the entries to Grafana start with it. | `https://grafana.example.com` |
| `ingest_owners` | Whether to extract the owners of dashboards, for the `contacts` aspect | `true` |
| `ingest_tags` | Whether to extract the tags of dashboards | `true` |

The connector stops on a recipe that:

*   Sets `basic_mode: true`. With `basic_mode` enabled, the extractor emits only
    `dashboardInfo` without dashboard containers, folders, panels, or queries.
*   Sets `skip_text_panels: true`. With `skip_text_panels` enabled, the
    extractor skips text panels and the import deletes existing text panel
    entries.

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

Grafana adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts no extractor warning for Grafana: any warning stops the
run.

### Example output

This example is the complete output of the second command for a Grafana with two
folders and two dashboards of three panels each, and an empty entry group. Names
are placeholders.

```text
reading the recipe recipe.yaml
recipe: source grafana, platform_instance acme-grafana
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
extraction: 118 records for 18 entities, no failure
left out by a rule of the profile: 2 x container that repeats a dashboard for its panels
left out by a rule of the profile: 2 x tag, written on the objects that have it
extractor output not used: 16 x browsePathsV2, 4 x inputFields, 16 x status, 2 x tagKey, 4 x upstreamLineage
conversion: 15 entries, 10 entry links
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (15 entries, 10 entry links)
uploading the import file to gs://BUCKET/grafana/acme-grafana/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

## Imported entries

The examples are for `platform_instance: acme-grafana`, the folder with the ID
`123456`, the dashboard with the UID `sales-overview`, and its panel `2`.

| Grafana | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Instance | `bi-instance` | `instance/acme-grafana` | `grafana:acme-grafana` |
| Folder | `bi-folder` | `instance/acme-grafana/folders/123456` | `grafana:folder:acme-grafana.123456` |
| Dashboard | `bi-dashboard` | `instance/acme-grafana/dashboards/sales-overview` | `grafana:dashboard:acme-grafana.sales-overview` |
| Panel | `bi-chart` | `instance/acme-grafana/charts/sales-overview.2` | ``grafana:chart:acme-grafana.`sales-overview.2` `` |
| Panel query | `bi-dataset` | `instance/acme-grafana/datasets/sales-overview.2` | ``grafana:dataset:acme-grafana.`sales-overview.2` `` |

Grafana has no dataset object. The extractor reports the query of each panel
that has a data source as a dataset, with the columns that the query returns.
The connector imports it as a dataset entry next to the panel.

A folder is identified by Grafana's number for it, a dashboard by its UID, and a
panel and its query by the UID of the dashboard and the number of the panel, so
an object that is renamed keeps its entry. An entry ID names no folder, so a
dashboard that is moved to another folder keeps its entry ID and its fully
qualified name.

*   **Parent.** Every folder, dashboard, panel, and panel query has the
    instance entry (`instance/acme-grafana`) as its `parentEntry` and sole
    ancestor; `entrySource.resource` carries the full folder and dashboard
    display-name hierarchy.
*   **Fully qualified name.** The names use Knowledge Catalog's `grafana`
    system: `grafana:acme-grafana` for the instance and
    `grafana:{folder|dashboard|chart|dataset}:acme-grafana.ID` for the objects
    under it. A name that holds a period is in backticks, for example
    ``grafana:chart:acme-grafana.`sales-overview.2` ``.
*   **Entry source.** The system is `GRAFANA`. The display name is the name or
    title in Grafana, and `platform_instance` for the instance; a panel query
    has the title of its panel. The resource is the hierarchy path starting with
    `projects/PROJECT/instances/acme-grafana` and built from display names (for
    example `projects/PROJECT/instances/acme-grafana/folders/Sales
    Analytics/dashboards/Sales Performance Dashboard`), where `PROJECT` is the
    project in `--entry-group`. The address of the object in Grafana, for
    example `https://grafana.example.com/d/sales-overview?viewPanel=2`, is in
    `externalUrl` on `source-metadata` if the extractor reports one (folders and
    panel queries also record it if reported). The description is the
    description in Grafana; a panel query has none.

### Aspects

Every entry has a `source-metadata` aspect with the system `GRAFANA`, a native
type (`INSTANCE`, `FOLDER`, `DASHBOARD`, `PANEL`, or `QUERY_DATASET`), and
properties. All property values are strings.

| Property | Entry | Value |
| :-- | :-- | :-- |
| `version` | Dashboard | The version number of the dashboard in Grafana |
| `externalUrl` | Folder, dashboard, panel, panel query | The address of the object in Grafana, if the extractor reports one |
| `datasource_type` | Panel, panel query | The plugin of the data source, for example `grafana-postgresql-datasource` |
| `datasource_uid` | Panel, panel query | The UID of the data source in Grafana |
| `targets_count` | Panel | The number of queries of the panel |
| `schema_fields_omitted` | Panel query | The number of columns that the connector left out (with omitted paths in parentheses when they fit within 4,096 bytes); `0` if none |

The further aspects:

| Aspect | Entry | Content | Present |
| :-- | :-- | :-- | :-- |
| `contacts` | Dashboard | One identity with the role `owner` for each user that the extractor reports as an owner, by the user's login name | If the extractor reports an owner |
| `business-tags` | Dashboard, panel, panel query | The tags of the dashboard. A tag `key:value` is split at the first `:` into a key and a value; any other tag is a key with an empty value. The extractor reports a dashboard's tags on its panels and queries too. | If the dashboard has tags |
| `chart` | Panel | `chartType`: the type of the panel in Grafana, for example `timeseries`, `stat`, or `text` | If the extractor reports the type |
| `dataset-model` | Panel query | `queryLanguage`: `SQL` for a SQL query | If the extractor reports the language |
| `schema` | Panel query | The columns that the query returns. `dataType` is the type as the extractor reports it. A column has no mode. | If the extractor reports columns |

### Entry links

All entry links have the type `reference`.

| From | To | Meaning |
| :-- | :-- | :-- |
| Dashboard | Panel | The panel is on the dashboard |
| Panel | Panel query | The panel runs the query |

## Metadata that is not imported

The following are in Grafana or in the extractor's output, and not in Knowledge
Catalog:

*   The text of a query. It can hold literal values of the data.
*   The warehouse tables that a query reads, and the lineage to them.
*   The description that the extractor writes for a panel query. It is a
    sentence that the extractor composes, not a description in Grafana.
*   The owners of folders and panels. The extractor reports owners for
    dashboards only.
*   The variables and annotations of a dashboard, alert rules, data sources as
    objects, users, teams, and permissions.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. For Grafana, this means:

*   Use one entry group and one recipe for each Grafana instance. Two recipes
    with the same `platform_instance` value and the same entry group delete each
    other's entries.
*   Keep the permissions of the service account stable. The import deletes the
    entries of the folders and dashboards that the extractor no longer sees, and
    of their panels and queries.
*   A dashboard that is deleted in Grafana, or imported again under a new UID,
    is deleted in Knowledge Catalog with its panels and queries. A panel that
    loses its data source loses its panel query.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; 2,000
characters for a description; and 120 KiB for an aspect. A description that is
longer is left out, and the property `description_omitted_chars` gives its
length. If an object is over another limit, the connector stops the whole run
and never shortens a name.

## Limitations

*   **A folder's number can change.** The extractor reports Grafana's number of
    a folder and not its UID. A folder that is created again, or an instance
    that is migrated, gets new folder entries.
*   **One query entry for each panel.** The extractor reports one dataset for a
    panel, also when the panel has several queries (`targets_count`).
*   **Text panels are entries.** Every panel is a chart entry, also a text panel
    without a data source. A panel without a title is shown as `Panel` and its
    number.
*   **Columns can lack a type, and a `time` column can be added.** The extractor
    reports some columns without a type; their type is then `OTHER`. It can also
    list a `time` column that the query does not select. The columns are
    imported as the extractor reports them.
*   **Flat parent hierarchy.** Knowledge Catalog cannot change an entry's
    `parentEntry` or `ancestors` in place, so every folder, dashboard, panel,
    and panel query keeps the instance entry (`instance/PLATFORM_INSTANCE`) as
    its `parentEntry` and sole ancestor rather than its Grafana folder or
    dashboard. When a dashboard moves to another folder, it keeps its entry ID,
    fully qualified name, and aspects, and `entrySource.resource` updates to
    the new folder path on the next import.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
