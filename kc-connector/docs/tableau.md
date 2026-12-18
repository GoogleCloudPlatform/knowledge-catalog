# Import metadata from Tableau

This page describes how to import the metadata of a site of Tableau Cloud or
Tableau Server into Knowledge Catalog with the Knowledge Catalog connector, and
how its objects appear there. An import creates one entry for the site (the
*source instance* of the README), one for each project, workbook, dashboard,
sheet, and data source, and entry links from dashboards to their sheets, from
sheets to their data sources, and from a data source to the data source that it
is built on. The [README](../README.md) covers what is common to all sources:
the prerequisites for Google Cloud, the flags, and the checks during a run.

The connector extracts the metadata with the Tableau source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source. For what
this dependency means for versions, recipes, output, and network access, see
[Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Make sure that the machine can reach Tableau over HTTPS (TLS), and that the
    Metadata API of the site is enabled; the extractor reads from it.
*   Create a personal access token for a least-privilege read-only Tableau user
    that can see the projects to import. The extractor changes nothing in
    Tableau.

## Install the connector

Install the connector with the Tableau extra in an isolated, ephemeral Python
virtual environment or container, pinned to a signed release tag (replace `TAG`
with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[tableau] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template,
    [tableau.yaml](../kc_connector/recipes/tableau.yaml), to `recipe.yaml`. The
    template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/tableau.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Set the name and the secret of the personal access token in the environment.
    Do not write a token into the recipe.

    ```bash
    export TABLEAU_TOKEN_NAME='TOKEN_NAME'
    export TABLEAU_TOKEN_VALUE='TOKEN_SECRET'
    ```

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `platform_instance` | Required. A name of your choice for the site. Do not use a host name: choose a name that stays the same when hosts change. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `acme-tableau` |
| `connect_uri` | The address of Tableau Cloud or Tableau Server. Its host is part of the fully qualified names. | `https://tableau.example.com` |
| `site` | The site, as in the address of its pages (`/#/site/acme/`). It is part of the fully qualified names. | `acme` |
| `ingest_owner` | Whether to extract the owners, for the `contacts` aspect | `true` |
| `ingest_tags` | Whether to extract the tags | `true` |
| `emit_all_published_datasources` | Required. Keep `true` so that an embedded data source whose upstream lineage is missing cannot leave its published data source out of the extraction | `true` |
| `project_pattern.allow` | The projects to extract, as regular expressions on their names | `.*` |
| `platform_instance_map` | Must not be set. Any value stops the run. | Not set |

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

Tableau adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts one extractor warning. It prints it in a line that starts
with `extractor warning accepted as normal for this source:` and continues. Any
other warning stops the run.

*   `No upstream table lineage found`: Tableau's Metadata API returned no
    upstream tables or data sources for a data source. The data source is
    imported with its fields and sheet links, without a link to an upstream
    Tableau data source.

### Example output

This example is the complete output of the second command for a site with five
projects and three workbooks, and an empty entry group. Names are placeholders.

```text
reading the recipe recipe.yaml
recipe: source tableau, platform_instance acme-tableau
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
extraction: 339 records for 81 entities, no failure
left out by a rule of the profile: 10 x table or file that a data source reads, not an object of Tableau
left out by a rule of the profile: 12 x tag, written on the objects and fields that have it
extractor output not used: 61 x browsePaths, 69 x browsePathsV2, 34 x inputFields, 69 x status, 12 x tagKey
fully qualified name omitted for 5 entries
conversion: 60 entries, 62 entry links
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (60 entries, 62 entry links)
uploading the import file to gs://BUCKET/tableau/acme-tableau/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

## Imported entries

The examples are for `platform_instance: acme-tableau`,
`connect_uri: https://tableau.example.com`, and `site: acme`. `PROJECT_ID`,
`WORKBOOK_ID`, and `ID` stand for the IDs that Tableau gives the objects.

| Tableau | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Site | `bi-instance` | `instance/acme-tableau` | ``tableau:`tableau.example.com`.acme`` |
| Project | `bi-folder` | `instance/acme-tableau/folders/project-PROJECT_ID` | ``tableau:project:`tableau.example.com`.acme.PROJECT_ID`` |
| Workbook | `bi-folder` | `instance/acme-tableau/folders/workbook-WORKBOOK_ID` | ``tableau:workbook:`tableau.example.com`.acme.PROJECT_ID.WORKBOOK_ID`` |
| Dashboard | `bi-dashboard` | `instance/acme-tableau/dashboards/ID` | ``tableau:dashboard:`tableau.example.com`.acme.PROJECT_ID.WORKBOOK_ID.ID`` |
| Sheet | `bi-chart` | `instance/acme-tableau/charts/ID` | ``tableau:sheet:`tableau.example.com`.acme.PROJECT_ID.WORKBOOK_ID.ID`` |
| Published data source | `bi-dataset` | `instance/acme-tableau/datasets/ID` | ``tableau:datasource:`tableau.example.com`.acme.PROJECT_ID.ID`` |
| Embedded data source, custom SQL query | `bi-dataset` | `instance/acme-tableau/datasets/ID` | *(omitted)* |

Every object is identified by the ID that Tableau gives it, so an object that is
renamed keeps its entry. An entry ID names no project, so a workbook that is
moved to another project keeps its entry ID. A project and a workbook are both
folders; `project-` or `workbook-` in the entry ID says which.

*   **Parent.** Every project, workbook, dashboard, sheet, and data source has
    the site entry (`instance/acme-tableau`) as its `parentEntry` and sole
    ancestor; `entrySource.resource` carries the full project and workbook
    display-name hierarchy.
*   **Fully qualified name.** The names are those that Knowledge Catalog has for
    Tableau, built from the host of `connect_uri`, `site`, and the IDs. The host
    is in backticks. In these names, a workbook that is moved to another project
    gets a new name; its entry ID stays. An embedded data source and a custom
    SQL query have no registered form and omit `fullyQualifiedName`. So does
    every object if the recipe omits `site` (as for the default site of a
    Tableau Server), if `connect_uri` has no host, or if a required parent
    project or workbook is absent.
*   **Entry source.** The system is `TABLEAU`. The display name is the name in
    Tableau, and `platform_instance` for the site. The resource is the hierarchy
    path starting with `projects/PROJECT/instances/acme-tableau` and built from
    display names (for example
    `projects/PROJECT/instances/acme-tableau/folders/Sales/folders/Executive/dashboards/Overview`),
    where `PROJECT` is the project in `--entry-group`. The address of the
    workbook, the dashboard, or the sheet in Tableau is in `externalUrl` on
    `source-metadata`; a project and a data source have none unless the
    extractor reports one. The description is the description in Tableau.

### Aspects

Every entry has a `source-metadata` aspect with the system `TABLEAU`, a native
type (`SITE`, `PROJECT`, `WORKBOOK`, `DASHBOARD`, `SHEET`,
`PUBLISHED_DATA_SOURCE`, `EMBEDDED_DATA_SOURCE`, or `CUSTOM_SQL`), and
properties. All property values are strings.

| Property | Entry | Value |
| :-- | :-- | :-- |
| `host`, `site` | Site | The host of `connect_uri` and the `site` of the recipe |
| `project_id` | Project | The ID of the project |
| `workbook_id` | Workbook | The ID of the workbook |
| `luid` | Workbook, dashboard, sheet, data source | The ID of the object in Tableau's REST API, if the extractor reports it |
| `externalUrl` | Project, workbook, dashboard, sheet, data source | The address of the object in Tableau, if the extractor reports one |
| `schema_fields_omitted` | Data source | The number of fields that the connector left out; `0` if none |

The further aspects:

| Aspect | Entry | Content | Present |
| :-- | :-- | :-- | :-- |
| `contacts` | Workbook, dashboard, sheet, data source | One identity with the role `owner` for the owner in Tableau. The name is the user's name in Tableau; an email address is also the identity's `id`. | If the extractor reports an owner |
| `business-tags` | Workbook, dashboard, sheet, data source | The tags in Tableau. A tag `key:value` is split at the first `:` into a key and a value; any other tag is a key with an empty value | If the object has tags |
| `chart` | Sheet | `chartType`: the kind of chart | If the extractor reports it |
| `dataset-model` | Custom SQL query | `queryLanguage`: `SQL` | If the extractor reports the language |
| `schema` | Data source | The fields of the data source. `dataType` is the type in Tableau, for example `STRING`. `semantic` is `DIMENSION` or `MEASURE`, as Tableau labels the field. `description` is the description of the field in Tableau, without the formula of a calculated field. A field has no mode. | If the extractor reports fields |

### Entry links

All entry links have the type `reference`.

| From | To | Meaning |
| :-- | :-- | :-- |
| Dashboard | Sheet | The sheet is on the dashboard |
| Sheet | Data source | The sheet uses the data source |
| Data source | Data source | The data source is built on the other one, as an embedded data source is on a published one |

## Metadata that is not imported

The following are in Tableau or in the extractor's output, and not in Knowledge
Catalog:

*   The tables and files that a data source reads, and the lineage to them.
*   The text of a custom SQL query. It can hold literal values of the data.
*   The formulas of calculated fields. A formula can hold literal values of the
    data. The extractor writes it after the description of the field; the
    connector leaves it out.
*   The labels that the extractor puts on a field besides dimension and measure,
    such as `CALCULATEDFIELD` or `SUM`.
*   The fields that a sheet uses. The fields are on the data source.
*   The time and the user of the last change, and usage statistics.
*   Flows, metrics, virtual connections, users, groups, and permissions.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. For Tableau, this means:

*   Use one entry group and one recipe for each site. Two recipes with the same
    `platform_instance` value and the same entry group delete each other's
    entries.
*   Change the filters of the recipe, such as `project_pattern`, with care, and
    keep the permissions of the Tableau user stable. The import deletes the
    entries of the projects that the extractor no longer sees, and of everything
    in them.
*   A workbook that is deleted in Tableau is deleted in Knowledge Catalog with
    its dashboards, sheets, and embedded data sources. A workbook that is
    published again as a new workbook gets new entries.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; 2,000
characters for a description; and 120 KiB for an aspect. A description that is
longer is left out, and the property `description_omitted_chars` gives its
length. If an object is over another limit, the connector stops the whole run
and never shortens a name.

## Limitations

*   **Every sheet is an entry.** Each sheet of a workbook is a chart entry,
    whether or not it is on a dashboard.
*   **Some field types are `OTHER`.** The extractor reports some fields, for
    example one of the type `TABLE`, with a type that Knowledge Catalog has no
    name for.
*   **The site is not checked against the recipe.** The connector checks that
    the output is of the instance that `platform_instance` names. It builds the
    fully qualified names from `connect_uri` and `site` as the recipe gives
    them.
*   **Flat parent hierarchy.** Every project, workbook, dashboard, sheet, and
    data source has the site entry (`instance/PLATFORM_INSTANCE`, using the
    recipe's `platform_instance`) as its `parentEntry` and sole ancestor rather
    than its containing project or workbook. When a workbook or published data
    source moves to another project, it keeps its entry ID and site parent,
    while `entrySource.resource` updates to the new project path on the next
    import.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
