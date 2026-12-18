# Import metadata from Apache NiFi

This page describes how to import the metadata of an Apache NiFi instance or
cluster into Knowledge Catalog with the Knowledge Catalog connector, and how its
flow appears there. An import creates one entry for the NiFi instance (the
*source instance* of the README), one for its flow, and one for each processor
and remote port that the extractor models. The [README](../README.md) covers
what is common to all sources: the prerequisites for Google Cloud, the flags,
and the checks during a run.

The connector extracts the metadata with the NiFi source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source. For what
this dependency means for versions, recipes, output, and network access, see
[Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Make sure that the machine can reach NiFi's REST API, and create or choose a
    NiFi user that can view the flow and query provenance. The extractor reads
    the process groups, the components and their connections, and the provenance
    events of the last `provenance_days` days. It submits and then deletes
    provenance queries; it changes nothing in the flow.

## Install the connector

Install the connector with the Apache NiFi extra in an isolated, ephemeral
Python virtual environment or container, pinned to a signed release tag
(replace `TAG` with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

The NiFi extra builds the `gssapi` package from source on Linux, so install
the Kerberos development headers (which provide `krb5-config`) first, for
example `sudo apt-get install libkrb5-dev` on Debian or Ubuntu, or
`sudo dnf install krb5-devel` on Fedora or RHEL.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[nifi] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template, [nifi.yaml](../kc_connector/recipes/nifi.yaml), to
    `recipe.yaml`. The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/nifi.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Export the NiFi login into `NIFI_USER` and `NIFI_PASSWORD`, where the
    template reads them. Never write a password into the recipe. Use
    `auth: NO_AUTH` (and remove `username` and `password`) only for local
    testing.

    ```bash
    export NIFI_USER='YOUR_NIFI_USER'
    export NIFI_PASSWORD='YOUR_NIFI_PASSWORD'
    ```

    For `auth: CLIENT_CERT`, remove `username` and `password`, uncomment
    `client_cert_file` (and `client_key_file` and `client_key_password` if
    you need them) in the recipe, and, for an encrypted key, export its
    password:

    ```bash
    export NIFI_CLIENT_KEY_PASSWORD='YOUR_CLIENT_KEY_PASSWORD'
    ```

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `site_name` | Required. A name of your choice for the NiFi instance or cluster. Do not use a host name: choose a name that stays the same when hosts change. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `shop-nifi` |
| `site_url` | The address of NiFi, ending with `/nifi/`. Its host and port are part of the fully qualified names. | `https://nifi.example.com:8443/nifi/` |
| `auth` | `SINGLE_USER`, `BASIC_AUTH`, `CLIENT_CERT`, `KERBEROS`, or `NO_AUTH` (for local testing only) | `SINGLE_USER` |
| `username`, `password` | NiFi login credentials read from environment variables. Required for `SINGLE_USER` and `BASIC_AUTH`. | `${NIFI_USER}`, `${NIFI_PASSWORD}` |
| `client_cert_file` | Required for `CLIENT_CERT`. Path to a PEM file with the client certificate. | Commented out |
| `client_key_file` | Optional, for `CLIENT_CERT`. Path to a PEM file with the client's private key, if it is not in `client_cert_file`. | Commented out |
| `client_key_password` | Optional, for `CLIENT_CERT`. The password of an encrypted `client_key_file`, read from an environment variable. | Commented out (`${NIFI_CLIENT_KEY_PASSWORD}`) |
| `process_group_pattern.allow` | The process groups to extract, as regular expressions on their names | `.*` |
| `provenance_days` | Days of provenance events to read | `7` |
| `incremental_lineage` | Required, must be `false`. Any other value stops the run. | `false` |
| `emit_process_group_as_container` | Must be `false` or left out. Any other value stops the run. | `false` |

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

NiFi adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts one extractor warning. It prints it in a line that starts
with `extractor warning accepted as normal for this source:` and continues. Any
other warning stops the run, among them the warnings that provenance events or a
process group could not be read.

*   `Dropping NiFi Processor from lineage view: likely an Ingress or Egress node
    not currently supported in DataHub`: a processor whose name starts with
    `Get`, `List`, `Fetch`, or `Put` is of a type that the extractor does not
    model. Like every processor of such a type, it is not imported.

### Example output

This example is the complete output of the second command for a flow with three
processors that the extractor models and an empty entry group. Names are
placeholders.

```text
reading the recipe recipe.yaml
recipe: source nifi, site_name shop-nifi
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
extraction: 21 records for 5 entities, no failure
left out by a rule of the profile: 1 x dataset read or written by a task, listed in task-io
extractor output not used: 1 x datasetProperties, 5 x status
the extractor repeated 4 aspects; the last one of each was used
conversion: 5 entries
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (5 entries)
uploading the import file to gs://BUCKET/nifi/shop-nifi/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

## Imported entries

The examples are for a processor with the ID `COMPONENT_ID` in a flow whose root
process group has the ID `ROOT_ID`, with `site_name: shop-nifi` and
`site_url: https://nifi.example.com:8443/nifi/`.

| NiFi | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Instance or cluster | `etl-instance` | `instance/shop-nifi` | ``nifi:instance:`nifi.example.com:8443` `` |
| Flow (the root process group) | `etl-pipeline` | `instance/shop-nifi/pipelines/ROOT_ID` | ``nifi:flow:`nifi.example.com:8443`.ROOT_ID`` |
| Processor or remote port | `etl-task` | `instance/shop-nifi/pipelines/ROOT_ID/tasks/COMPONENT_ID` | ``nifi:component:`nifi.example.com:8443`.ROOT_ID.COMPONENT_ID`` |

The flow and the components are identified by the IDs that NiFi gives them,
which stay the same when a component is renamed or moved to another process
group. Process groups are not entries, because they can be moved and an entry
cannot change its parent; a task records the names of the process groups that
hold it.

*   **Fully qualified name.** The host and port of `site_url` are in backticks.
    The names use Knowledge Catalog's `nifi` system: `nifi:instance:` for the
    instance, `nifi:flow:` for the flow, and `nifi:component:` for a task.
*   **Entry source.** The system is `NIFI`. The display name is the name in
    NiFi: `NiFi Flow` (or the name you gave the root process group) for the
    flow, the component's name for a task, and `site_name` for the instance. The
    resource follows the hierarchy with the project from `--entry-group`, for
    example `projects/PROJECT/instances/shop-nifi/pipelines/NiFi
    Flow/tasks/Fetch order file`. The description is the comments of the
    processor.

### Aspects

Every entry has a `source-metadata` aspect with the system `NIFI`, a native type
(`INSTANCE`, `ROOT_PROCESS_GROUP`, `PROCESSOR`, `REMOTE_INPUT_PORT`, or
`REMOTE_OUTPUT_PORT`), and properties. All property values are strings.

| Property | Entry | Value |
| :-- | :-- | :-- |
| `version` | Flow | The NiFi version |
| `clustered` | Flow | `True` or `False` |
| `schedulingStrategy`, `schedulingPeriod`, `executionNode`, `concurrentlySchedulableTaskCount` | Processor | The processor's scheduling settings, under NiFi's names |
| `processGroupPath` | Task | The names of the process groups that hold the component, outermost first, joined by `/`. Not set for a component of the root process group |
| `lastProvenanceEventTime` | Processor | The time of the processor's latest provenance event that the extractor read, as an RFC 3339 time in UTC |
| `externalUrl` | Task | The component in NiFi's user interface. A user and password in `site_url` are left out |

The further aspects:

| Aspect | Entry | Content | Present |
| :-- | :-- | :-- | :-- |
| `pipeline` | Flow | `externalUrl`: the flow in NiFi's user interface, without a user and password of `site_url` | Always |
| `task-io` | Task | `dependsOn`: the entry IDs of the nearest upstream tasks; `inputs` and `outputs`: the files and buckets that the provenance events of the last `provenance_days` show the task to read and write (see [How `task-io` names datasets](#how-task-io-names-datasets)). For a task without provenance events in that window, `task-io` is left out and Knowledge Catalog keeps the last one: the extractor then reports no files, which does not mean that the task reads or writes none. A new component's `dependsOn` therefore appears with its first provenance event | If the task has provenance events in the window |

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

S3 buckets and paths get their `s3:` names. SFTP files keep the extractor's URN
of the `file` platform, because the extractor joins the host and the path with
`.`.

## Metadata that is not imported

The following are in NiFi and not in Knowledge Catalog:

*   Every processor that does not read or write data outside NiFi in a way the
    extractor knows, and every local port and funnel. The extractor models only
    the SFTP and S3 list, fetch, get, and put processors and remote ports. A
    task's `dependsOn` skips over the components that are left out.
*   The type of a processor (its Java class). The extractor does not report it,
    so a processor's native type is the kind of component, `PROCESSOR`, and not
    the processor's own type.
*   The configured properties of a processor. They can hold host names, user
    names, and other connection details.
*   Process groups as entries, controller services, parameter contexts,
    templates, and the queues of connections.
*   Runs and bulletins. The extractor reports no runs.
*   Owners and tags. The extractor reports none for NiFi.
*   The location (`uri`) of the files and buckets that the provenance events
    show.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. For NiFi, this means:

*   Use one entry group and one recipe for each NiFi instance or cluster. Two
    recipes with the same `site_name` value and the same entry group delete each
    other's entries.
*   Change `process_group_pattern` with care. The import deletes the entries of
    the components in the process groups that are now filtered out.
*   A processor that is deleted in NiFi, or replaced by a copy (which has a new
    ID), is deleted in Knowledge Catalog.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; 2,000
characters for a description; and 120 KiB for an aspect. A description that is
longer is left out, and the property `description_omitted_chars` gives its
length. If an object is over another limit, the connector stops the whole run
and never shortens a name.

## Limitations

*   **The instance is what you name it.** The extractor writes no instance into
    its output, so the connector cannot check that the output is of the NiFi
    that `site_name` names.
*   **Lineage can name the wrong folder.** In the pinned extractor version, 1.7.0.17, the
    extractor names the folder that a `PutSFTP` processor writes after the
    `path` attribute of the incoming files, which is the folder that an upstream
    `ListSFTP` read, not the processor's remote path. The output that `task-io`
    lists for a `PutSFTP` task can therefore name the wrong folder.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
