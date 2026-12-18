# Import metadata from Apache Flink

This page describes how to import the metadata of an Apache Flink cluster into
Knowledge Catalog with the Knowledge Catalog connector, and how its jobs appear
there. An import creates one entry for the cluster (the *source instance* of the
README), one for each job, and one for each vertex of a job's graph. A job's
entry holds its state and a summary of its current execution. The
[README](../README.md) covers what is common to all sources: the prerequisites
for Google Cloud, the flags, and the checks during a run.

The connector extracts the metadata with the Flink source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source. For what
this dependency means for versions, recipes, output, and network access, see
[Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Make sure that the machine can reach the REST API of the cluster's
    JobManager. The extractor lists the jobs and reads each job's plan,
    checkpoint configuration and current execution. It only reads.

## Install the connector

Install the connector with the Apache Flink extra in an isolated, ephemeral
Python virtual environment or container, pinned to a signed release tag
(replace `TAG` with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[flink] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template, [flink.yaml](../kc_connector/recipes/flink.yaml),
    to `recipe.yaml`. The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/flink.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Optional: if the JobManager needs a login, uncomment `token` under
    `connection` in the recipe and export the token into `FLINK_TOKEN`, where
    the recipe reads it. Never write a credential into the recipe.

    ```bash
    export FLINK_TOKEN='YOUR_FLINK_TOKEN'
    ```

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `connection.rest_api_url` | The REST API of the JobManager. Its host and port are part of the fully qualified names. | `https://flink.example.com:8081` |
| `connection.token` | Optional. A bearer token for a JobManager that needs a login, read from an environment variable. | Commented out (`${FLINK_TOKEN}`) |
| `platform_instance` | Required. A name of your choice for the Flink cluster. Do not use a host name. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `shop-flink` |
| `job_name_pattern.allow` | The jobs to extract, as regular expressions on the job name | `.*` |
| `operator_granularity` | Required, must be `vertex`. Any other value stops the run. | `vertex` |
| `include_lineage` | Must be `true` or left out. Any other value stops the run. | `true` |
| `include_run_history` | Whether the extractor reads each job's current execution | `true` |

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

Flink adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts one extractor warning. It prints it in a line that starts
with `extractor warning accepted as normal for this source:` and continues. Any
other warning stops the run, among them the warnings that a checkpoint
configuration could not be read or that a lineage extractor failed.

*   `Failed to build run history`: a job's current execution could not be read.
    The job's entry is imported without a run summary, and Knowledge Catalog
    keeps the run summary of the last import that had one.

### Example output

This example is the complete output of the second command for a cluster with one
job of three vertices and an empty entry group. Names are placeholders.

```text
reading the recipe recipe.yaml
recipe: source flink, platform_instance shop-flink
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
extraction: 29 records for 7 entities, no failure
left out by a rule of the profile: 1 x execution, recorded in the job's run summary
left out by a rule of the profile: 2 x topic read or written by a task, listed in task-io
extractor output not used: 4 x browsePathsV2, 1 x dataProcessInstanceInput, 1 x dataProcessInstanceOutput, 2 x datasetKey, 7 x status
conversion: 5 entries
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (5 entries)
uploading the import file to gs://BUCKET/flink/shop-flink/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

## Imported entries

The examples are for the vertex `VERTEX_ID` of the job `orders-enrichment`, with
`platform_instance: shop-flink` and
`connection.rest_api_url: https://flink.example.com:8081`.

| Flink | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Cluster | `etl-instance` | `instance/shop-flink` | ``flink:cluster:`flink.example.com:8081` `` |
| Job | `etl-pipeline` | `instance/shop-flink/pipelines/orders-enrichment` | ``flink:job:`flink.example.com:8081`.orders-enrichment`` |
| Vertex | `etl-task` | `instance/shop-flink/pipelines/orders-enrichment/tasks/VERTEX_ID` | ``flink:vertex:`flink.example.com:8081`.orders-enrichment.VERTEX_ID`` |

A job is identified by its name, as the extractor identifies it, so a job that
is resubmitted keeps its entries although Flink gives it a new job ID. If two
jobs have the same name, the extractor keeps the one that started last. A vertex
is identified by the ID that Flink derives from the job graph; it stays the same
while the job's topology stays the same.

*   **Fully qualified name.** Knowledge Catalog's `flink` system:
    `flink:cluster:` for the cluster, `flink:job:` for a job and `flink:vertex:`
    for a vertex. The host and port of `connection.rest_api_url` are in
    backticks.
*   **Entry source.** The system is `FLINK`. The display name of a vertex is the
    names of the operators that Flink chained into it, joined by `->`, for
    example `Source: KafkaSource-orders`. The resource follows the hierarchy
    with the project from `--entry-group`, for example
    `projects/PROJECT/instances/shop-flink/pipelines/orders-enrichment/tasks/Source:
    KafkaSource-orders`.

### Aspects

Every entry has a `source-metadata` aspect with the system `FLINK`, a native
type (`CLUSTER`, `JOB`, or `VERTEX`; Flink gives a vertex no type of its own),
and properties. All property values are strings.

| Property | Entry | Value |
| :-- | :-- | :-- |
| `flink_job_id` | Job | The Flink job ID of the current submission |
| `flink_version` | Job | The Flink version of the cluster |
| `state_backend`, `checkpoint_interval_ms`, `checkpoint_mode`, `externalized_checkpoints` | Job | The job's checkpoint configuration |
| `parallelism` | Vertex | The vertex's parallelism |
| `operators` | Vertex | The names of the operators chained into the vertex, one per line |

The further aspects:

| Aspect | Entry | Content | Present |
| :-- | :-- | :-- | :-- |
| `pipeline` | Job | `state` (`RUNNING`, `FAILED`, `PAUSED` for `SUSPENDED`, otherwise `OTHER`) with `nativeState`, and `externalUrl` (without a user and password of `connection.rest_api_url`) | Always |
| `run-summary` | Job | The current execution: `lastRunStatus` (`RUNNING`, `SUCCESS` for `FINISHED`, `FAILURE` for `FAILED`, otherwise `OTHER`) with `nativeLastRunStatus`, `lastRunStartTime`, and for an execution that ended `lastRunEndTime`, `lastRunDurationMs` and `lastSuccessfulRunTime` (left out if the reported end is before the start) | If the extractor read the execution |
| `task-io` | Vertex | `inputs` and `outputs`: the Kafka topics that the vertex reads and writes (see [How `task-io` names datasets](#how-task-io-names-datasets)) | If the extractor reports topics for the vertex |

## How `task-io` names datasets

Each dataset that a task reads or writes is listed in `task-io.inputs` or
`task-io.outputs` with three fields:

*   `fullyQualifiedName`: Knowledge Catalog's fully qualified name of the
    dataset when the extractor's URN holds every part of it, so that the name
    matches the dataset's entry in Knowledge Catalog. Otherwise the extractor's
    dataset URN, unchanged, for example
    `urn:li:dataset:(urn:li:dataPlatform:kafka,orders,PROD)`. This is the only
    place where an entry holds a URN of the extractor.
*   `system`: Knowledge Catalog's system of the dataset (`bigquery`, `kafka`,
    `postgresql`), or the extractor's platform ID when Knowledge Catalog has
    no such system (`duckdb`, `file`).
*   `name`: the dataset's own short name, for example `orders`.

| The extractor's URN | `fullyQualifiedName` |
| :-- | :-- |
| `bigquery`, `{project}.{dataset}.{table}` | `bigquery:{project}.{dataset}.{table}` |
| `bigquery` without the project, or with a platform instance in front | The URN |
| `s3` or `gcs`, `{bucket}/{path}` | `s3:{bucket}.{path}` or `gcs:{bucket}.{path}` |
| Any other platform, for example `kafka` (no cluster in the URN), `postgres` (no host), `file` (host and path joined with `.`) or `duckdb` (no system in Knowledge Catalog) | The URN |

The connector never guesses a part of a name, such as a project or a host. At
most 50 datasets are listed per side, in order of their names; `inputsOmitted`
and `outputsOmitted` count the rest, and are written only when they are not 0.

Kafka topics keep the extractor's URN, for example
`urn:li:dataset:(urn:li:dataPlatform:kafka,orders,PROD)`: the extractor doesn't
report the Kafka cluster, so no `kafka:` name can be built.

## Metadata that is not imported

The following are in Flink and not in Knowledge Catalog:

*   The Kafka cluster of the topics that a vertex reads and writes. The
    extractor reads the topics of Kafka sources and sinks from the names of
    DataStream operators (`KafkaSource-{topic}`, `KafkaSink-{topic}`) without
    the cluster. Tables of SQL and Table API jobs need the extractor's SQL
    Gateway setting and a persistent catalog.
*   Which vertex feeds which. The extractor reports no edges of the job graph.
*   Earlier executions of a job, and executions of jobs that are no longer in
    the states that the extractor reads.
*   The running time of a running job, which changes on every run, and the
    extractor's generated description of a job.
*   Savepoints, metrics, configuration other than checkpoints, and task
    managers.
*   Whether a job is a batch or a streaming job, and the maximum parallelism of
    a vertex. The extractor does not report them, so the pipeline has no
    `processingMode`.
*   The values that the extractor repeats on each vertex: the Flink job ID (the
    job's `flink_job_id`) and the link (the job's link). The extractor's names
    of vertices (`{job}_{vertex ID}`) and of executions are not imported either;
    a vertex is shown with its operators.
*   Owners and tags. The extractor reports none for Flink.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. For Flink, this means:

*   Use one entry group and one recipe for each cluster.
*   A job that is renamed, or that leaves the states that the extractor reads,
    is deleted with its vertices.
*   A change of a job's topology can give its vertices new IDs: the import then
    deletes the old vertices and creates new ones.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; and
120 KiB for an aspect. If one object is over a limit, the connector stops the
whole run and never shortens a name. To import the rest, leave the job out with
`job_name_pattern`.

## Limitations

*   **The cluster is what you name it.** Nothing checks that
    `connection.rest_api_url` is the cluster that `platform_instance` names.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
