# Import metadata from Informatica Cloud (IDMC)

This page describes how to import the metadata of an Informatica Intelligent
Data Management Cloud (IDMC) organization into Knowledge Catalog with the
Knowledge Catalog connector, and how its objects appear there. An import creates
one entry for the organization (the *source instance* of the README), one for
each project, one for each mapping task and taskflow, and one for each task
inside them (`transform` for a mapping task, `orchestrate` for a taskflow). The
[README](../README.md) covers what is common to all sources: the prerequisites
for Google Cloud, Application Default Credentials (ADC) setup, the catalog IAM
vs. source ACL visibility boundary, the flags, and the checks during a run.

The connector extracts the metadata with the Informatica source of the
open-source DataHub ingestion library, which this page calls the extractor. The
settings under `source.config` in the recipe are the settings of that source,
except `org_id`, which the connector strips before invoking the extractor. For
what this dependency means for versions, recipes, output, and network access,
see [Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README
    (including Application Default Credentials setup).
*   Use a dedicated least-privilege, read-only Informatica Cloud service account
    over HTTPS (`login_url` must start with `https://`). The extractor
    authenticates through the REST login endpoint (`/ma/api/v2/user/login`) and
    only reads metadata.
*   Grant the `Asset - export` privilege if you want table-level mapping lineage
    and taskflow step orchestration. Note that the Informatica Cloud Data
    Integration Free tier does not allow `Asset - export` in custom roles.

## Install the connector

Install the connector with the Informatica extra in an isolated, ephemeral Python
virtual environment or container. For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[informatica] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@main#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template,
    [informatica.yaml](../kc_connector/recipes/informatica.yaml), to
    `recipe.yaml`. The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/informatica.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`. Keep credentials in environment variables
    (`INFORMATICA_USER` and `INFORMATICA_PASSWORD`) rather than in the file.

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `login_url` | Regional Informatica Cloud login URL (`https://dm-us.informaticacloud.com`, `dm2-us`, `dm-em`, or `dm-ap`). Must use HTTPS. | `https://dm-us.informaticacloud.com` |
| `username`, `password` | Environment variable placeholders for the read-only service account. | `${INFORMATICA_USER}`, `${INFORMATICA_PASSWORD}` |
| `platform_instance` | Required. A name of your choice for the organization. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `shop-informatica` |
| `org_id` | Optional connector-only setting. Your Informatica organization ID, used to build registered `informatica:` fully qualified names. Leave it out to omit `fullyQualifiedName`. | `"0abcde"` |
| `project_pattern.allow` | Projects to extract, as regular expressions on the project name. | `.*` |
| `folder_pattern.allow` | Folders to extract, as regular expressions on the folder name. | `.*` |
| `extract_lineage` | Unquoted YAML boolean. Whether to export mappings for table-level lineage (`Asset - export` required). Setting `false` only skips mapping lineage exports (and omits `orchestrate` `task-io`); accounts without `Asset - export` also need no matching taskflows (for example, via `taskflow_pattern`) because the extractor still exports matched taskflow definitions. | `true` |
| `extract_tags` | Whether to extract Informatica object tags into `business-tags`. | `true` |
| `extract_ownership` | Keep `false`; the ETL category does not import owners or user emails. | `false` |

## Run the connector

1.  Export the read-only credentials:

    ```bash
    export INFORMATICA_USER='...'
    export INFORMATICA_PASSWORD='...'
    ```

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

Informatica adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts no extractor warnings as normal for Informatica: any
warning about failed project/folder/pipeline listing, mapping enrichment, or
export stops the run so a partial extraction cannot delete entries or drop
lineage silently. Note that the extractor still attempts a taskflow batch export
when taskflows are present, even if `extract_lineage` is `false`; if the account
lacks `Asset - export`, the extractor warns and the connector stops the run.

## Imported entries

The examples are for a mapping task `mt_stage_orders` (ID
`0abcde0Z000000000001`, running mapping `m_stage_orders` with v3 ID
`m1A2bC3dE4fG5hI6jK7lM8`) and a taskflow `tf_nightly_orders` (ID
`3vuQ2ZNYpY1gc6EfiIo9Dw`) in folder `Daily` of project `Retail`, with
`platform_instance: shop-informatica` and `org_id: "0abcde"`.

| Informatica | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Organization | `etl-instance` | `instance/shop-informatica` | `informatica:org:0abcde` |
| Project | `etl-container` | `instance/shop-informatica/containers/Retail` | `informatica:project:0abcde.Retail` |
| Mapping task | `etl-pipeline` | `instance/shop-informatica/containers/Retail/pipelines/0abcde0Z000000000001` | `informatica:mapping_task:0abcde.Retail.0abcde0Z000000000001` |
| Mapping execution | `etl-task` | `.../pipelines/0abcde0Z000000000001/tasks/transform` | `informatica:mapping:0abcde.Retail.0abcde0Z000000000001.m1A2bC3dE4fG5hI6jK7lM8` |
| Taskflow | `etl-pipeline` | `instance/shop-informatica/containers/Retail/pipelines/3vuQ2ZNYpY1gc6EfiIo9Dw` | `informatica:taskflow:0abcde.Retail.3vuQ2ZNYpY1gc6EfiIo9Dw` |
| Taskflow orchestration | `etl-task` | `.../pipelines/3vuQ2ZNYpY1gc6EfiIo9Dw/tasks/orchestrate` | `informatica:taskflow_step:0abcde.Retail.3vuQ2ZNYpY1gc6EfiIo9Dw.orchestrate` |

Mapping tasks and taskflows use their Informatica ID (`v3Id` in the extractor's
output) in entry IDs and fully qualified names, so renaming or moving a pipeline
between folders preserves its entry. Folders are not entries because they can be
moved; their path inside the project is stored in `pipeline.folderPath`.

*   **Fully qualified name.** Uses Knowledge Catalog's registered `informatica`
    system when `org_id` is set and the pipeline belongs to an emitted project.
    Omitted if `org_id` is not set, on a pipeline whose parent project was
    filtered out, or on a `transform` task whose `mappingV3Id` and `mappingId`
    are both absent.
*   **Entry source.** The system is `INFORMATICA`. The resource follows the
    readable hierarchy with the project from `--entry-group`, for example
    `projects/PROJECT/instances/shop-informatica/containers/Retail/pipelines/mt_stage_orders/tasks/m_stage_orders`.

### Aspects

Every entry has a `source-metadata` aspect with the system `INFORMATICA`, a
native type (`ORG`, `PROJECT`, `MAPPING_TASK`, `TASKFLOW`, `MAPPING`, or
`ORCHESTRATE`), and properties. All property values are strings.

| Property | Entry | Value |
| :-- | :-- | :-- |
| `mappingId`, `mappingV3Id` | Mapping task, mapping task's `transform` task | The v2 and v3 IDs of the referenced mapping |
| `mappingName` | Mapping task | The display name of the referenced mapping |
| `mappingTaskCount`, `stepOrder`, `stepSummary` | Taskflow | Count, order, and summary of steps parsed from the taskflow definition |
| `createTime`, `updateTime` | Mapping task, taskflow | Creation and last-update timestamps formatted as RFC 3339 in UTC |

The further aspects:

| Aspect | Entry | Content | Present |
| :-- | :-- | :-- | :-- |
| `pipeline` | Mapping task, taskflow | `folderPath` (folder segments inside the project, joined by `/`; omitted at project root) | Always |
| `business-tags` | Project, mapping task, taskflow | `tags` (`tagKey` and `tagValue`; `key:value` splits on the first `:`, otherwise `tagValue` is empty) | If the object has tags |
| `task-io` | `transform`, `orchestrate` | `dependsOn` (upstream task entry IDs), `inputs`, `outputs`, and omitted counts (see [How `task-io` names datasets](#how-task-io-names-datasets)) | If the extractor emitted `dataJobInputOutput` (omitted on `orchestrate` when `extract_lineage` is `false`) |

## How `task-io` names datasets

Each dataset that a task reads or writes is listed in `task-io.inputs` or
`task-io.outputs` with three fields: `fullyQualifiedName`, `system`, and `name`.
When the extractor's dataset URN holds every segment of Knowledge Catalog's
fully qualified name (such as a 3-part BigQuery name
`bigquery:project.dataset.table`, `s3:bucket.path`, or `gcs:bucket.path`), that
name is written; otherwise the extractor's dataset URN is kept unchanged (for
example
`urn:li:dataset:(urn:li:dataPlatform:oracle,posdb.sales.raw_orders,PROD)`). At
most 50 datasets are listed per side; `inputsOmitted` and `outputsOmitted` count
the rest and are written only when non-zero.

## Metadata that is not imported

The following are in Informatica Cloud and not in Knowledge Catalog:

*   **Standalone mappings and mapplets** not referenced by a mapping task, and
    **Add-On Bundles** (the extractor skips them).
*   **Folders as separate entries** (recorded in `pipeline.folderPath` instead).
*   **Owners and user identifiers** (`createdBy`, `updatedBy`, and ownership
    aspects), which can contain user emails.
*   **Run history, schedules, and UI deep links** (`externalUrl`): the extractor
    does not emit them.
*   **The extractor's generated description** on `orchestrate` tasks.
*   **Tags repeated on `transform` tasks** (the same tags are imported on the
    parent mapping task).
*   **Column-level lineage, connections as entries, and runtime parameters.**

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. For Informatica, this means:

*   Use one entry group and one recipe for each organization.
*   A project that is renamed or filtered out is deleted along with its
    pipelines and tasks.
*   A mapping task or taskflow that is deleted or filtered out is deleted along
    with its task.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; and
120 KiB for an aspect. If one object is over a limit, the connector stops the
whole run and never shortens a name. To import the rest, exclude the object with
`project_pattern`, `folder_pattern`, `mapping_task_pattern`, or
`taskflow_pattern`.

## Limitations

*   **The organization is what you name it.** Nothing checks that `login_url`
    matches the organization named by `platform_instance` or `org_id`.
*   **Taskflow step chaining needs `Asset - export`.** Without it, the extractor
    cannot read taskflow definitions or mapping lineage.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
