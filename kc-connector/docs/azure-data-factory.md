# Import metadata from Azure Data Factory

This page describes how to import the metadata of Azure Data Factory (ADF)
instances into Knowledge Catalog with the Knowledge Catalog connector, and how
their objects appear there. An import creates one entry for the subscription
scope (the *source instance* of the README), one for each data factory, one for
each pipeline, and one for each activity inside a pipeline. The
[README](../README.md) covers what is common to all sources: the prerequisites
for Google Cloud, Application Default Credentials (ADC) setup, the catalog IAM
vs. source ACL visibility boundary, the flags, and the checks during a run.

The connector extracts the metadata with the Azure Data Factory source of the
open-source DataHub ingestion library, which this page calls the extractor. The
settings under `source.config` in the recipe are the settings of that source.
For what this dependency means for versions, recipes, output, and network
access, see [Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README
    (including Application Default Credentials setup).
*   Use a dedicated, least-privilege, read-only Microsoft Entra identity with
    the **Reader** role scoped to the target resource group or data factory (or
    to the subscription when `resource_group` is omitted). All calls use HTTPS
    against the Azure Resource Manager API.

## Install the connector

Install the connector with the Azure Data Factory extra in an isolated, ephemeral Python
virtual environment or container. For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[azure-data-factory] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@main#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template,
    [azure-data-factory.yaml](../kc_connector/recipes/azure-data-factory.yaml),
    to `recipe.yaml`. The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/azure-data-factory.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`. Keep credentials in environment variables
    (`AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, and `AZURE_CLIENT_SECRET`) rather
    than in the file.

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `subscription_id` | Required. Azure subscription ID containing the factories. Lowercased for registered fully qualified names (FQNs are omitted if the value is not a valid UUID). | `"00000000-1111-2222-3333-444444444444"` |
| `resource_group` | Optional. Restricts extraction to one resource group. | `rg-data` |
| `credential.authentication_method` | Authentication mode (`service_principal`, `managed_identity`, `cli`, or `default`). | `service_principal` |
| `credential.tenant_id`, `client_id`, `client_secret` | Environment variable placeholders for the service principal. | `${AZURE_TENANT_ID}`, `${AZURE_CLIENT_ID}`, `${AZURE_CLIENT_SECRET}` |
| `platform_instance` | Required. A name of your choice for the subscription scope. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `shop-adf` |
| `factory_pattern.allow` | Regular expressions matching factory names to extract. | `.*` |
| `pipeline_pattern.allow` | Regular expressions matching pipeline names to extract. | `.*` |
| `include_lineage` | Must stay `true` (or be omitted) so activity dataset lineage is extracted. | `true` |
| `include_column_lineage` | Counts column-level mappings into `task-io.columnMappingCount`. | `true` |
| `include_execution_history` | Fetches pipeline and activity runs for the `run-summary` aspect. | `true` |
| `execution_history_days` | Look-back window in days (`1` to `90`). | `7` |

## Run the connector

1.  Export the read-only service principal credentials:

    ```bash
    export AZURE_TENANT_ID='...'
    export AZURE_CLIENT_ID='...'
    export AZURE_CLIENT_SECRET='...'
    ```

1.  Optional: run the connector without `--bucket`. This run changes nothing in
    Google Cloud. It checks the recipe, writes the import file, and shows which
    entries the import would delete:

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

Azure Data Factory adds no flags of its own. The connector accepts two extractor
warnings as normal: **Unmapped Linked Service Type** (a permanently unsupported
linked service type such as `GoogleBigQueryV2`, distinct from a transient
lineage failure — edges for that linked service are left out while any supported
side of `task-io` is still written, overwriting prior `task-io` on that task)
and **Failed to Fetch Execution History** (`run-summary` is omitted so
Knowledge Catalog keeps the last value).

## Imported entries

The examples assume `platform_instance: shop-adf`,
`subscription_id: "00000000-1111-2222-3333-444444444444"`,
`resource_group: rg-data`, factory `shop-adf-prod`, pipeline
`pl_curate_reference`, and activity `copy_item_curated`.

| Azure Data Factory | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Subscription scope | `etl-instance` | `instance/shop-adf` | `azure_data_factory:subscription:00000000-1111-2222-3333-444444444444` |
| Data factory | `etl-container` | `instance/shop-adf/containers/shop-adf-prod` | `azure_data_factory:factory:00000000-1111-2222-3333-444444444444.rg-data.shop-adf-prod` |
| Pipeline | `etl-pipeline` | `instance/shop-adf/containers/shop-adf-prod/pipelines/pl_curate_reference` | `azure_data_factory:pipeline:00000000-1111-2222-3333-444444444444.rg-data.shop-adf-prod.pl_curate_reference` |
| Activity | `etl-task` | `.../pipelines/pl_curate_reference/tasks/copy_item_curated` | `azure_data_factory:activity:00000000-1111-2222-3333-444444444444.rg-data.shop-adf-prod.pl_curate_reference.copy_item_curated` |

*   **Entry source.** The system is `AZURE_DATA_FACTORY`. The resource follows
    the typed hierarchy rooted at the project from `--entry-group`, for example
    `projects/PROJECT/instances/shop-adf/containers/shop-adf-prod/pipelines/pl_curate_reference/tasks/copy_item_curated`.

### Aspects

Every entry has a `source-metadata` aspect with the system `AZURE_DATA_FACTORY`,
a native type (`SUBSCRIPTION`, `DATA_FACTORY`, `PIPELINE`, or the activity's own
`activity_type` such as `Copy` or `Delete`), and allow-listed properties.

| Property | Entry | Value |
| :-- | :-- | :-- |
| `resource_group`, `provisioning_state`, `azure_resource_id` | Data factory | Resource group, provisioning state, and Azure resource ID (the factory's `location` is stored in `source-metadata.region`) |
| `concurrency`, `azure_resource_id` | Pipeline | Pipeline concurrency setting and Azure resource ID |
| `calls_pipeline`, `child_first_activity` | `ExecutePipeline` activity | Name of the called pipeline and its first activity (allow-listed defensively; not emitted by the pinned extractor version) |

The further aspects:

| Aspect | Entry | Content | Present |
| :-- | :-- | :-- | :-- |
| `business-tags` | Data factory | Azure resource tags (`tagKey` and `tagValue`) | If the factory has tags |
| `pipeline` | Pipeline | `folderPath` and sanitized `externalUrl` | Always |
| `schedule` | Pipeline | `triggers` (attached trigger names from triggers with `properties.pipelines`, such as `ScheduleTrigger`; `TumblingWindowTrigger` is skipped; no `scheduleType`) | If matching triggers are attached |
| `task-io` | Activity | `inputs`, `outputs`, `dependsOn` (when an emitted upstream task exists), `inputsOmitted`/`outputsOmitted` (written only when non-zero), and `columnMappingCount` | If the converted payload is non-empty (omitted when empty, including when `dataJobInputOutput` contains only filtered-out unknown `inputDatajobs`) |
| `transform-logic` | Activity (any `dataJob` with `dataTransformLogic`) | First transform with a non-empty `queryStatement.value` (`language` is always set to `DATA_FLOW_SCRIPT` regardless of `queryStatement.language`; capped at 100 KiB raw UTF-8 and within the 120 KiB serialized aspect limit, with `truncated`). Classified as `METADATA_AND_DATA` and excluded from default context lookups because scripts can contain embedded literals. | If at least one transform has a non-empty query statement |
| `run-summary` | Pipeline, activity | Latest run status, timestamps, duration, last successful run time, `runsInExtraction`, and `failedRunsInExtraction` | If at least one run exists in the window |

## Metadata that is not imported

*   **Factory and activity `externalUrl` values** (only pipeline `externalUrl`
    is imported, in `pipeline.externalUrl`).
*   **Synthesized factory descriptions** (`"Azure Data Factory: <name>"`).
*   **Pipeline `annotations`**, which are free-text values that can contain user
    emails.
*   **Run parameters (`param:*`)** and **free-text run error messages**
    (`message`, `error`).
*   **Historical runs** belonging to pipelines or activities no longer present
    in the factory.
*   **Linked services, triggers, and ADF datasets as separate entries** (trigger
    names appear on `schedule.triggers`; datasets appear in `task-io`).
*   **Column-level lineage edges** (only the count is stored in
    `task-io.columnMappingCount`).

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. Use one entry group per subscription scope; filtering out a
factory or pipeline deletes its entries.

## Known limitations

*   **Unmapped linked service types:** The extractor does not map every Azure
    linked service type (notably `GoogleBigQueryV2`, unlike `GoogleBigQuery`).
    Because this is a permanent extractor limitation rather than a transient
    lineage failure, edges for datasets on those linked services are skipped
    while any resolved side of `task-io` (for example `outputs`) is still
    written, overwriting any previous `task-io` on that task.
*   **Dataset names without full FQNs:** Datasets whose platform is not
    translated by Knowledge Catalog (for example Azure Blob Storage `abs`
    datasets without a storage account in the extractor URN) retain the
    extractor's dataset URN in `task-io`.
*   **Pipeline-to-pipeline lineage (`ExecutePipeline`):** In the pinned
    extractor version (`1.7.0.17`), an `ExecutePipeline` activity that calls a
    non-empty pipeline emits a phantom child `dataJob` aspect without
    `dataJobInfo` or `dataPlatformInstance`. Because profile conversion runs
    before the `platform_instance` check, such a pipeline fails closed with
    `cannot map ... the activity has no name` unless excluded with
    `pipeline_pattern.deny`.
*   **Trigger types:** Only triggers with `properties.pipelines` (such as
    `ScheduleTrigger`) are emitted; `TumblingWindowTrigger` triggers are
    skipped.
*   **Windowed runs:** `run-summary` counts reflect only runs within
    `execution_history_days` (up to 90 days).
