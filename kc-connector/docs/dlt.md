# Import metadata from dlt

This page describes how to import the metadata of dlt (data load tool) pipelines
into Knowledge Catalog with the Knowledge Catalog connector, and how the
pipelines appear there. An import creates one entry for the environment that
runs the pipelines (the *source instance* of the README), one for each pipeline,
and one for each table that a pipeline loads. A pipeline's entry holds a summary
of its latest loads. The [README](../README.md) covers what is common to all
sources: the prerequisites for Google Cloud, the flags, and the checks during a
run.

The connector extracts the metadata with the dlt source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source. For what
this dependency means for versions, recipes, output, and network access, see
[Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Run the connector on a machine that can read the folder in which dlt keeps
    the state of the pipelines (`~/.dlt/pipelines` by default). The extractor
    reads the pipelines' state and schemas from it. It only reads.
*   Optional: for the run summaries, the machine also needs the dlt library
    with the destination's client library in the connector's environment, such
    as `pip install 'dlt[duckdb]'`, and read access to each pipeline's
    destination, with dlt's own configuration: the credentials in dlt's
    `secrets.toml` or in environment variables, such as
    `DESTINATION__DUCKDB__CREDENTIALS`. The extractor reads the destination's
    `_dlt_loads` table. See [Install the connector](#install-the-connector).

## Install the connector

Install the connector with the dlt extra in an isolated, ephemeral Python
virtual environment or container, pinned to a signed release tag (replace `TAG`
with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[dlt] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

The `dlt` extra installs the extractor without the dlt library itself. Without
dlt, the extractor reads the pipelines' state and schemas directly from
`pipelines_dir` and imports the same entries, but without run summaries: it
warns `Run history unavailable`, which the connector accepts as normal (see
[Run the connector](#run-the-connector)). To import run summaries, also install
dlt with your destination's client library in the same environment, for
example:

```bash
pip install 'dlt[duckdb]'
```

dlt is not part of the extra because it depends on `orjson`, for which open
security advisories have no fixed release yet. Install it only if you need the
run summaries, and review its dependencies under your own policy.

## Configure the recipe

1.  Copy the recipe template, [dlt.yaml](../kc_connector/recipes/dlt.yaml), to
    `recipe.yaml`. The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/dlt.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `platform_instance` | Required. A name of your choice for the environment that runs the pipelines, for example a machine or a deployment. dlt has no server or account, so this name is the only identity of the source instance. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `shop-dlt` |
| `pipelines_dir` | The folder in which dlt keeps the state of the pipelines | `~/.dlt/pipelines` |
| `pipeline_pattern.allow` | The pipelines to extract, as regular expressions on the pipeline name | `.*` |
| `include_run_history` | Whether the extractor reads the loads of each pipeline from its destination | `true` |
| `include_lineage` | Must be `true` or left out. Any other value stops the run. | `true` |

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

dlt adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts two extractor warnings. It prints each one in a line that
starts with `extractor warning accepted as normal for this source:` and
continues. Any other warning stops the run.

*   `Run history query failed`: the loads of a pipeline could not be read from
    its destination, for example because the credentials are missing. The
    pipeline's entry is imported without a run summary, and Knowledge Catalog
    keeps the run summary of the last import that had one.
*   `Run history unavailable`: the dlt library is not installed, so no loads
    were read. The pipelines' entries are imported without run summaries, and
    Knowledge Catalog keeps the run summaries of the last import that had
    them. This is the normal case with only the `dlt` extra installed.

### Example output

This example is the complete output of the second command with the default
install (the `dlt` extra only, without the dlt library), for one pipeline with
four tables and an empty entry group. Names are placeholders.

```text
reading the recipe recipe.yaml
recipe: source dlt, platform_instance shop-dlt
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
extractor warning accepted as normal for this source: Run history unavailable: dlt package is not installed. Install with: pip install dlt (retail_orders). It means: no loads were read; the run summaries are left out and Knowledge Catalog keeps their last values.
extraction: 29 records for 5 entities, no failure
extractor output not used: 5 x browsePathsV2, 5 x status
conversion: 6 entries
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (6 entries)
uploading the import file to gs://BUCKET/dlt/shop-dlt/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

With the dlt library installed and the destination readable, the same pipeline
with three loads prints no `Run history unavailable` warning, and the extractor
also reports the loads, which become the pipeline's run summary. The lines
from `extraction:` to `conversion:` are then:

```text
extraction: 47 records for 8 entities, no failure
left out by a rule of the profile: 3 x load, recorded in the pipeline's run summary
extractor output not used: 5 x browsePathsV2, 8 x status
the extractor repeated 3 aspects; the last one of each was used
conversion: 6 entries
```

## Imported entries

The examples are for the table `orders` of the pipeline `retail_orders`, with
`platform_instance: shop-dlt`.

| dlt | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Environment that runs the pipelines | `etl-instance` | `instance/shop-dlt` | `dlt:instance:shop-dlt` |
| Pipeline | `etl-pipeline` | `instance/shop-dlt/pipelines/retail_orders` | `dlt:pipeline:shop-dlt.retail_orders` |
| Destination table, also a child table such as `orders__items` | `etl-task` | `instance/shop-dlt/pipelines/retail_orders/tasks/orders` | `dlt:resource:shop-dlt.retail_orders.orders` |

A task is the load of one destination table, because that is what the extractor
reports: one job per table of the pipeline's schemas, including the child tables
that dlt creates for nested data. dlt's system tables (`_dlt_loads`,
`_dlt_version`, `_dlt_pipeline_state`) are not tasks. A pipeline is identified
by its name and a task by its table name, the names that dlt itself uses as
identifiers. dlt reports no type for a task, so its native type is the coarse
kind, `RESOURCE`.

*   **Entry ID.** The connector keeps ASCII letters, digits, `.`, `_`, and `-`
    of a name and writes every other character as its UTF-8 bytes, each byte as
    `~` and two uppercase hexadecimal digits. It never rewrites
    `platform_instance`.
*   **Fully qualified name.** The connector writes a name that contains `.`,
    `:`, a backtick, or whitespace in backticks. The names use Knowledge
    Catalog's `dlt` system: `dlt:instance:` for the instance, `dlt:pipeline:`
    for a pipeline, and `dlt:resource:` for a task.
*   **Entry source.** The system is `DLT`. The display name is the name in dlt;
    for the instance, it is `platform_instance`. The resource follows the
    hierarchy with the project from `--entry-group`, for example
    `projects/PROJECT/instances/shop-dlt/pipelines/retail_orders/tasks/orders`.

### Aspects

Every entry has a `source-metadata` aspect with the system `DLT`, a native type
(`INSTANCE`, `PIPELINE`, or `RESOURCE`), and properties. All property values are
strings.

| Property | Entry | Value |
| :-- | :-- | :-- |
| `destination` | Pipeline | The destination type, for example `duckdb` or `bigquery` |
| `dataset_name` | Pipeline | The dataset (schema) in the destination |
| `write_disposition` | Task | `append`, `replace`, or `merge` |
| `schema_name` | Task | The name of the dlt schema (source) that holds the table |
| `resource_name` | Task | The resource that yields the table's rows. Not set for a child table |
| `parent_table` | Task | The parent table of a child table |

A property is present only when dlt reports it.

The further aspects:

| Aspect | Entry | Content | Present |
| :-- | :-- | :-- | :-- |
| `pipeline` | Pipeline | `destinations`: the destination type as `system` and the dataset as `name` | Always |
| `run-summary` | Pipeline | `lastRunStatus` (`SUCCESS` or `FAILURE`), `lastRunEndTime`, `lastSuccessfulRunTime`, `runsInExtraction`, and `failedRunsInExtraction` of the loads that the extractor read | If the extractor read at least one load of the pipeline; otherwise Knowledge Catalog keeps the last value |
| `task-io` | Task | `outputs`: the destination table (see [How `task-io` names datasets](#how-task-io-names-datasets)); `columnMappingCount` | If the extractor reports the destination table or the column mappings; never empty |

## How `task-io` names datasets

Each dataset that a task reads or writes is listed in `task-io.inputs` or
`task-io.outputs` with three fields:

*   `fullyQualifiedName`: Knowledge Catalog's fully qualified name of the
    dataset when the extractor's dataset URN holds every part of it, so that
    the name matches the dataset's entry in Knowledge Catalog. Otherwise the
    extractor's dataset URN, unchanged, for example
    `urn:li:dataset:(urn:li:dataPlatform:kafka,orders,PROD)`. This is the only
    place where an entry holds an identifier of the extractor.
*   `system`: Knowledge Catalog's system of the dataset (`bigquery`, `kafka`,
    `postgresql`), or the extractor's platform ID when Knowledge Catalog has no
    such system (`duckdb`, `file`).
*   `name`: the dataset's own short name, for example `orders`.

| Extractor's dataset URN | `fullyQualifiedName` |
| :-- | :-- |
| `bigquery`, `{project}.{dataset}.{table}` | `bigquery:{project}.{dataset}.{table}` |
| `bigquery` without the project, or with a platform instance in front | The URN |
| `s3` or `gcs`, `{bucket}/{path}` | `s3:{bucket}.{path}` or `gcs:{bucket}.{path}` |
| Any other platform, for example `kafka` (no cluster in the URN), `postgres` (no host), `file` (host and path joined with `.`) or `duckdb` (no system in Knowledge Catalog) | The URN |

The connector never guesses a part of a name, such as a project or a host. At
most 50 datasets are listed per side, in order of their names; `inputsOmitted`
and `outputsOmitted` count the rest, and are written only when they are not 0.

For a dlt destination table, set the extractor's
`destination_platform_map.bigquery.platform_instance` to the BigQuery project,
as the extractor's documentation recommends: the URN then has all three parts,
and the task's output gets the table's `bigquery:` name. Other destinations
keep the extractor's URN.

## Metadata that is not imported

The following are in dlt and not in Knowledge Catalog:

*   Loads that failed before dlt committed them. dlt records only committed
    loads in `_dlt_loads`, so a run that failed during extraction or
    normalization is not counted.
*   The start time and the duration of a load. dlt records one time per load,
    when it committed the load; it is the run summary's `lastRunEndTime`.
*   Loads beyond the time window of the extractor's `run_history_config`. By
    default the window starts at 00:00 UTC of the previous day, so a pipeline
    that loaded nothing since then gets no run summary in the import, and
    Knowledge Catalog keeps the last one. To count more loads, set for example
    `run_history_config: {start_time: "-30 days"}`.
*   The ID of each load (`load_id`) and the extractor's name of each run. The
    run summary counts the loads; it does not list them.
*   dlt's own status code of a load. The extractor reports only success or
    failure, so the run summary has no `nativeLastRunStatus`.
*   The columns of the tables, their primary keys and incremental cursors, and
    column lineage. The extractor does not report them for the tasks.
*   The sources that a pipeline reads (dlt does not record them), schedules,
    owners, and the local folders of the pipelines.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. For dlt, this means:

*   Use one entry group and one recipe for each environment. Two recipes with
    the same `platform_instance` value and the same entry group delete each
    other's entries.
*   Change `pipeline_pattern` with care. The import deletes the entries of the
    pipelines that are now filtered out.
*   A pipeline whose state folder was removed from `pipelines_dir` is deleted,
    with its tasks.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; and
120 KiB for an aspect. If one object is over a limit, the connector stops the
whole run and never shortens a name. To import the rest, leave the pipeline out
with `pipeline_pattern`.

## Limitations

*   **The instance is what you name it.** dlt pipelines have no common server,
    so nothing checks that the recipe's `pipelines_dir` belongs to the
    environment that `platform_instance` names.
*   **A run summary that can no longer be read stays.** If the destination of a
    pipeline cannot be read, the import keeps the run summary of an earlier
    import, which can be old.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
