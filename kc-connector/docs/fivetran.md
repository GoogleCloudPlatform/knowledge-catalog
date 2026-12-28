# Import metadata from Fivetran

This page describes how to import the metadata of a Fivetran account into
Knowledge Catalog with the Knowledge Catalog connector, and how its objects
appear there. An import creates one entry for the Fivetran account (the *source
instance* of the README), one for each connector, and one for each synced table
inside a connector. The [README](../README.md) covers what is common to all
sources: the prerequisites for Google Cloud, Application Default Credentials
(ADC) setup, the catalog IAM vs. source ACL visibility boundary, the flags, and
the checks during a run.

The connector extracts the metadata with the Fivetran source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source (except
`account_id`, which the connector strips before invoking the extractor). For
what this dependency means for versions, recipes, output, and network access,
see [Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README
    (including Application Default Credentials setup).
*   Create a dedicated, least-privilege, read-only Fivetran scoped API key and
    secret (or read-only warehouse credentials if you also configure
    `fivetran_log_config` for the Fivetran Platform Connector log). All REST API
    calls use HTTPS against `https://api.fivetran.com`.

## Install the connector

Install the connector with the Fivetran extra in an isolated, ephemeral Python
virtual environment or container. For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[fivetran] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@main#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template,
    [fivetran.yaml](../kc_connector/recipes/fivetran.yaml), to `recipe.yaml`.
    The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/fivetran.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`. Keep credentials in environment variables
    (`FIVETRAN_API_KEY` and `FIVETRAN_API_SECRET`) rather than in the file.

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `log_source` | `rest_api` (HTTPS REST API; no sync run history) or `log_database` (Fivetran Platform Connector log warehouse). Supply `fivetran_log_config` alongside `api_config` to add run history in `rest_api` mode. | `rest_api` |
| `api_config.api_key`, `api_config.api_secret` | Environment variable placeholders for the scoped read-only Fivetran API key and secret. | `${FIVETRAN_API_KEY}`, `${FIVETRAN_API_SECRET}` |
| `api_config.base_url` | Fivetran REST API base URL (HTTPS). | `https://api.fivetran.com` |
| `platform_instance` | Required. A name of your choice for the Fivetran account. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `shop-fivetran` |
| `account_id` | Optional, connector-only (stripped before invoking the extractor). Used for `fivetran:account:{account_id}`. When omitted, only the account entry omits its fully qualified name. | `shop_account` |
| `connector_patterns.allow` | Regular expressions matching either `connector_id` or connector name in `rest_api` mode (connector name only in `log_database` mode). | `.*` |
| `destination_patterns.allow` | Regular expressions matching Fivetran destination group IDs to extract. | `.*` |
| `include_column_lineage` | Counts table-to-table column mappings into `task-io.columnMappingCount`. Must be an unquoted YAML boolean (`true` or `false`). When `false`, `columnMappingCount` is omitted so existing values are kept. | `true` |
| `history_sync_lookback_period` | Look-back window in days when sync history is read from `fivetran_log_config`. | `7` |

## Run the connector

1.  Export the read-only API credentials:

    ```bash
    export FIVETRAN_API_KEY='...'
    export FIVETRAN_API_SECRET='...'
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

Fivetran adds no flags of its own. The connector accepts no extractor warnings
as normal; for example, a `Table lineage truncated` warning (or
`Fivetran connector table lineage truncated` in `rest_api` mode) stops the run
so a `FULL` import cannot delete table-sync entries beyond
`max_table_lineage_per_connector`.

## Imported entries

The examples assume `platform_instance: shop-fivetran`,
`account_id: shop_account`, connector `decent_dropsy` (display name
`salesforce_prod`), and synced table `salesforce.account` →
`raw_salesforce.account`.

| Fivetran | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Account | `etl-instance` | `instance/shop-fivetran` | `fivetran:account:shop_account` (omitted if `account_id` is unset) |
| Connector | `etl-pipeline` | `instance/shop-fivetran/pipelines/decent_dropsy` | `fivetran:connection:decent_dropsy` |
| Table sync | `etl-task` | `.../pipelines/decent_dropsy/tasks/salesforce.account_to_raw_salesforce.account` | `fivetran:table_sync:decent_dropsy.salesforce.account` |

*   **Stable IDs.** Connectors use the immutable `connector_id` in the entry ID
    so renames do not recreate the entry; the readable name is placed in
    `displayName` and `entrySource.resource`.
*   **Entry source.** The system is `FIVETRAN`. The resource follows the typed
    hierarchy rooted at the project from `--entry-group`, for example
    `projects/PROJECT/instances/shop-fivetran/pipelines/salesforce_prod/tasks/salesforce.account
    → raw_salesforce.account`.

### Aspects

Every entry has a `source-metadata` aspect with the system `FIVETRAN`, a native
type (`ACCOUNT`, `CONNECTOR`, or `TABLE_SYNC`), and allow-listed properties.

| Property | Entry | Value |
| :-- | :-- | :-- |
| `connector_id`, `source.database`, `destination.database` | Connector | Immutable connector ID and source/destination database names, when reported |
| `source_table`, `destination_table` | Table sync | Source and destination table names (`schema.table`), when reported |

The further aspects:

| Aspect | Entry | Content | Present |
| :-- | :-- | :-- | :-- |
| `pipeline` | Connector | `state` (`ACTIVE`/`PAUSED`), `nativeState` (`paused=false`/`paused=true`), `sources[]` (`system`, `connectorType`, optional `platformInstance`), `destinations[]` (`system`, `name`, optional `platformInstance`), and sanitized `externalUrl` | Always |
| `schedule` | Connector | `scheduleType: INTERVAL` and `intervalMinutes` from `sync_frequency` | If `sync_frequency` is a positive integer |
| `run-summary` | Connector (or table sync if emitted) | Latest run status, timestamps, duration, last successful run time, `runsInExtraction`, and `failedRunsInExtraction` | If at least one sync run is emitted |
| `task-io` | Table sync | `inputs`, `outputs`, omitted counts, and `columnMappingCount` | If the extractor emitted non-empty `dataJobInputOutput` |

## Metadata that is not imported

*   **Connector-level synthetic jobs** (the extractor's per-connector job that
    carries metadata and sync runs is folded into the `etl-pipeline` rather than
    imported as a separate `etl-task`).
*   **Ownership / creator emails** from `ownership` aspects.
*   **Extractor-only environment labels** (`source.env`, `destination.env`).
*   **Placeholder native run status** (the extractor writes `"fivetran"` as
    `nativeResultType` on every run event, so `nativeLastRunStatus` is omitted).
*   **Column-level lineage edges** (only the count is stored in
    `task-io.columnMappingCount`).
*   **Dataset entities** emitted solely for Google Sheets lineage links.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. Use one entry group per Fivetran account; filtering out a
connector or destination deletes its entries.

## Known limitations

*   **No sync run history in pure REST mode:** With `log_source: rest_api` and
    no `fivetran_log_config`, the extractor emits no sync run events, so
    `run-summary` is omitted (and Knowledge Catalog keeps any prior value).
*   **Missing native run status:** The extractor emits the constant `"fivetran"`
    as `nativeResultType` instead of Fivetran's native status (such as
    `FAILURE_WITH_TASK`), so `run-summary.nativeLastRunStatus` is left unset.
*   **Truncation limits:** The extractor caps per-connector table lineage via
    `max_table_lineage_per_connector` (default 120). Increase the limit in your
    recipe if a connector exceeds it.
