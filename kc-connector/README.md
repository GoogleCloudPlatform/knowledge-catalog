# Knowledge Catalog connector

The Knowledge Catalog connector imports the metadata of a source system, such as
a database, into Knowledge Catalog. One command runs a bundled
*[extractor](#extractor)* to extract the metadata, converts the output to a
metadata import file, checks the file against the target entry group, uploads
the file to Cloud Storage, and starts the metadata import job.

You describe what to extract in a *recipe*: a YAML file that says how to reach
one *source instance*, such as one database deployment, and which of its objects
to extract.

This page is for anyone who runs the connector. It covers what is common to all
sources. To import metadata, complete [Before you begin](#before-you-begin), and
then follow the page of your source in [Supported sources](#supported-sources).
To change the connector or to add a source, see
[Contribute to the Knowledge Catalog connector](CONTRIBUTING.md).

## Supported sources

| Source name | Documentation |
| :-- | :-- |
| `abs` | [Azure Blob Storage](docs/abs.md) |
| `aerospike` | [Aerospike](docs/aerospike.md) |
| `azure-data-factory` | [Azure Data Factory](docs/azure-data-factory.md) |
| `cassandra` | [Cassandra](docs/cassandra.md) |
| `cockroachdb` | [CockroachDB](docs/cockroachdb.md) |
| `cube` | [Cube](docs/cube.md) |
| `db2` | [IBM Db2](docs/db2.md) |
| `delta-lake` | [Delta Lake](docs/delta-lake.md) |
| `dlt` | [dlt](docs/dlt.md) |
| `dynamodb` | [Amazon DynamoDB](docs/dynamodb.md) |
| `elasticsearch` | [Elasticsearch](docs/elasticsearch.md) |
| `fivetran` | [Fivetran](docs/fivetran.md) |
| `flink` | [Apache Flink](docs/flink.md) |
| `glue` | [AWS Glue Data Catalog](docs/glue.md) |
| `grafana` | [Grafana](docs/grafana.md) |
| `hex` | [Hex](docs/hex.md) |
| `hive` | [Apache Hive](docs/hive.md) |
| `hive-metastore` | [Hive Metastore](docs/hive-metastore.md) |
| `iceberg` | [Apache Iceberg](docs/iceberg.md) |
| `informatica` | [Informatica Cloud](docs/informatica.md) |
| `informix` | [Informix](docs/informix.md) |
| `kafka` | [Kafka](docs/kafka.md) |
| `kinesis` | [Amazon Kinesis](docs/kinesis.md) |
| `mariadb` | [MariaDB](docs/mariadb.md) |
| `metabase` | [Metabase](docs/metabase.md) |
| `mongodb` | [MongoDB](docs/mongodb.md) |
| `neo4j` | [Neo4j](docs/neo4j.md) |
| `nifi` | [Apache NiFi](docs/nifi.md) |
| `pulsar` | [Apache Pulsar](docs/pulsar.md) |
| `redshift` | [Amazon Redshift](docs/redshift.md) |
| `s3` | [Amazon S3](docs/s3.md) |
| `superset` | [Apache Superset](docs/superset.md) |
| `tableau` | [Tableau](docs/tableau.md) |
| `teradata` | [Teradata](docs/teradata.md) |
| `tidb` | [TiDB](docs/tidb.md) |
| `timescaledb` | [TimescaleDB](docs/timescaledb.md) |
| `vertica` | [Vertica](docs/vertica.md) |

In the commands on this page, replace `SOURCE_NAME` with the value of the
**Source name** column, written exactly as shown there. The source name is also
the `source.type` in the source's recipe.

## Before you begin

The Knowledge Catalog API, `gcloud` commands, and IAM permissions use the name
`dataplex`. Before you run the connector, do the following:

*   Install Python 3.11 or later (3.11.5 or later when using
    `uv sync --frozen` or extras that require a newer Python patch release; see
    your source's page).
*   Make sure that the machine can reach the source system and Google Cloud.
*   Enable the required Google Cloud APIs in the target project:
    *   Knowledge Catalog API (`dataplex.googleapis.com`)
    *   Cloud Resource Manager API (`cloudresourcemanager.googleapis.com`),
        needed when `--entry-group` names the project by its ID instead of its
        number
    *   Cloud Storage API (`storage.googleapis.com`), in the project that owns
        the staging bucket
*   Set up Application Default Credentials (ADC). The connector requests narrow
    OAuth scopes:
    *   `https://www.googleapis.com/auth/dataplex.read-write`
    *   `https://www.googleapis.com/auth/devstorage.read_write`
    *   `https://www.googleapis.com/auth/cloudplatformprojects.readonly`

    Those narrow scopes take effect for credential types whose token endpoint
    honors runtime scoping (such as service accounts, impersonated service
    accounts, Workload Identity Federation, Cloud Run, and App Engine; on
    Compute Engine VMs, the metadata server uses the VM's configured access
    scopes unless the `enable-access-token-enforce-scopes=true` instance or
    project metadata key is set). Interactive credentials from
    `gcloud auth application-default login` keep the scopes granted at login
    time unless you pass `--scopes` when logging in:

    *   For interactive use, install the
        [gcloud CLI](https://docs.cloud.google.com/sdk/docs/install-sdk) and run
        `gcloud auth application-default login`.
    *   For automated or CI runs, set `GOOGLE_APPLICATION_CREDENTIALS` (for
        example, a Workload Identity Federation configuration file) or run on a
        compute resource with an attached service account.

    The connector prints which credentials it uses. The gcloud CLI is only
    needed if you authenticate interactively or run the optional
    `gcloud dataplex` or `gcloud storage` commands.

    Note that `gcloud dataplex` and `gcloud storage` commands (including the
    setup commands on this page and any follow-up commands the connector prints)
    use the active `gcloud` account (for example, from `gcloud auth login`),
    which is separate from Application Default Credentials. If `gcloud` is
    logged in as a personal account while `GOOGLE_APPLICATION_CREDENTIALS`
    points to a service account, those `gcloud` commands run as your personal
    account unless you pass `--impersonate-service-account=SERVICE_ACCOUNT` (or
    authenticate `gcloud` as the intended identity).
*   Use one entry group, the Knowledge Catalog resource that holds the imported
    entries, for each source instance. You can use an existing entry group if it
    holds no entries of the import's entry types that belong to another source
    system or another source instance. The connector does not create an entry
    group. To create one, run:

    ```bash
    gcloud dataplex entry-groups create ENTRY_GROUP \
      --project=PROJECT \
      --location=LOCATION
    ```

    `ENTRY_GROUP` is an ID for the entry group, `PROJECT` is the ID or the
    number of the Google Cloud project, and `LOCATION` is the location of the
    entry group, for example `us-central1`. The import job runs in the same
    location. For other ways to create an entry group, see
    [Manage entries and ingest custom sources](https://docs.cloud.google.com/knowledge-catalog/docs/ingest-custom-sources).

    Knowledge Catalog governs visibility of imported metadata through project
    and entry-group IAM rather than source-system access controls (see
    [Limitations](#limitations)).

*   Create a dedicated Cloud Storage staging bucket for the import files. Use a
    single-purpose bucket with uniform bucket-level access, least-privilege IAM,
    and a short object lifecycle deletion rule (for example, deleting staged
    import files after 1 to 7 days). The connector uploads the import file of
    each run to a new folder, `gs://BUCKET/SOURCE_NAME/INSTANCE/TIMESTAMP/`,
    named after the source instance and the start of the run in UTC.

*   Make sure that the access in the following table is in place. Uploading the
    import file writes to the staging bucket, and when you start the import job,
    Knowledge Catalog checks that your account can read and list objects in the
    staging bucket. The import job itself reads the import file as the Knowledge
    Catalog service account (the Dataplex service agent), so both accounts need
    read access to the staging bucket. Its address is
    `service-PROJECT_NUMBER@gcp-sa-dataplex.iam.gserviceaccount.com`, with the
    number of the entry group's project. For details, see
    [Import metadata using a custom pipeline](https://docs.cloud.google.com/knowledge-catalog/docs/import-metadata).

| Purpose | Who | Role or permission | On |
| :-- | :-- | :-- | :-- |
| Create the entry group | Your account | Dataplex Entry Group Owner (`roles/dataplex.entryGroupOwner`), or `dataplex.entryGroups.create` | Project of the entry group. Needed only if you create the entry group. |
| Every run of the connector | Your account | Browser (`roles/browser`), or `resourcemanager.projects.get` (also included in `roles/dataplex.metadataJobOwner` on the project) | Project of the entry group. Not needed if `--entry-group` names the project by its number. |
| Every run of the connector | Your account | Dataplex Catalog Viewer (`roles/dataplex.catalogViewer`), or `dataplex.entries.list` (also included in `roles/dataplex.entryOwner`) | Entry group |
| Upload the import file and start the import job | Your account | Storage Object User (`roles/storage.objectUser`), or Storage Object Creator (`roles/storage.objectCreator`) and Storage Object Viewer (`roles/storage.objectViewer`), or `storage.objects.create`, `storage.objects.get`, and `storage.objects.list` | Staging bucket |
| Create and view the import job | Your account | Dataplex Metadata Job Owner (`roles/dataplex.metadataJobOwner`) | Project of the entry group |
| Import entries into the entry group | Your account | Dataplex Entry Group Importer (`roles/dataplex.entryGroupImporter`) and Dataplex Entry and EntryLink Owner (`roles/dataplex.entryOwner`) | Project or entry group |
| Read the import file during the import job | Knowledge Catalog service account | Storage Object Viewer (`roles/storage.objectViewer`) and either Storage Legacy Bucket Reader (`roles/storage.legacyBucketReader`, bucket-level only) or `storage.buckets.get` | Staging bucket |

## Install the connector

Install the connector in an isolated, ephemeral Python virtual environment or
container, because it requires one exact version of its
[extractor](#extractor) and pulls third-party source drivers. To install from
`main`:

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[SOURCE_NAME] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@main#subdirectory=kc-connector'
```

For reproducible or automated deployments, replace `@main` with a specific
commit SHA (`@COMMIT_SHA`) from the repository history.

`SOURCE_NAME` is the source name from [Supported sources](#supported-sources).
The command installs the `kc-connector` command, the extractor with the source's
client library, and the libraries for Application Default Credentials.

## Run the connector

1.  Copy your source's recipe template to `recipe.yaml`. The templates are
    installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/SOURCE_NAME.yaml" recipe.yaml
    ```

1.  Edit `recipe.yaml`. The source's page says which setting names the source
    instance, which values to change, and how to pass the source's credentials.

1.  Optional: run the connector without `--bucket`. This run changes nothing in
    Google Cloud. It checks the recipe, writes the import file, and shows which
    entries the import would delete, so that you can review them before you
    import:

    ```bash
    kc-connector run \
      --recipe recipe.yaml \
      --entry-group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
    ```

    The connector prints one line for each entry that the import would delete,
    for up to 20 entries, and then the total. The second line appears if there
    are more than 20:

    ```text
    the import will delete: ENTRY_ID
    the import will delete: ... and COUNT more
    deletion check: the import will delete DELETED of EXISTING existing entries (PERCENT%), which are not in the new import file
    ```

    If the import deletes nothing, the connector prints only a `deletion check:`
    line that says so.

1.  Upload the import file and start the import job:

    ```bash
    kc-connector run \
      --recipe recipe.yaml \
      --entry-group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP \
      --bucket gs://BUCKET
    ```

    Each run extracts everything that the recipe selects. To bring later changes
    at the source into Knowledge Catalog, run the connector again.

### Flags

The following table describes the flags, which are the same for every source:

| Flag | Required | Description |
| :-- | :-- | :-- |
| `--recipe RECIPE` | Yes | The recipe file |
| `--entry-group ENTRY_GROUP` | Yes | Resource name of the target entry group: `projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP` |
| `--bucket BUCKET` | To upload and import | Cloud Storage bucket, with or without `gs://`, without a folder. With this flag, the connector uploads the import file and starts the import job. Without it, the connector writes the import file and prints the commands that upload and import it. |
| `--no-import` | No | Do not start the import job. Every check still runs. With `--bucket`, the connector uploads the file and prints the command that starts the import job. |
| `--output OUTPUT` | No | Path of the import file. The connector overwrites an existing file. Default: `kc_import_RUN_ID_TIME.jsonl` in the current directory, named after the ID and the time of the extraction run. Required with `--allow-empty` if the extractor writes no records, because there are then no records to read the run ID and the time from. |
| `--max-delete-percent MAX_DELETE_PERCENT` | No | Stop if the import deletes more than this share of the existing entries; 0 to 100. Default: 20. |
| `--allow-empty` | No | Accept an extraction that finds no objects below the source instance. If the extractor writes no records at all, also pass `--output`. The deletion check still applies. |
| `--keep-extractor-output` | No | Keep a sanitized copy of the extractor's JSON output next to the import file (`NAME.extractor.json`, with owner-only permissions) for troubleshooting. Off by default. |
| `--help`, `--version` | No | Print the help or the version and exit. `kc-connector run --help` also lists the requests that the connector sends to Google Cloud. |

### Output and exit status

The connector prints a line for each step to standard output. A run that stops
ends with one line on standard error that says what stopped the run, why, and
what to do. In a message from the extractor, `***` stands for a value from the
recipe, such as a part of the connection string.

Exit status 0 means success, 1 means that a check stopped the run or that a step
failed, and 2 means that the command line is not valid. If the upload or the
start of the import job fails, the lines before the last one say how far the run
got and give the commands for the remaining steps.

If you stop a run with Ctrl+C or with SIGTERM, the run ends with exit status 1,
prints a last line on standard error that starts with `interrupted:`, and
removes its temporary files.

The connector does not wait for the import job. After a run that starts the job,
exit status 0 means that the job is started, not that it succeeded. Without
`--bucket` or with `--no-import`, exit status 0 means that the import file is
written, or written and uploaded. To see the state of the job, run the
`gcloud dataplex metadata-jobs describe` command that the connector prints
(which uses the active `gcloud` account). The import job has succeeded when its
`status.state` is `SUCCEEDED`.

If you set up Application Default Credentials without `gcloud auth login`, you
can check the job status directly with `curl` (requires the gcloud CLI to print
the token):

```bash
curl -H "Authorization: Bearer $(gcloud auth application-default print-access-token)" \
  "https://dataplex.googleapis.com/v1/projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID"
```

Replace `PROJECT`, `LOCATION`, and `JOB_ID` with the values from the metadata
job name printed by the connector. If your Application Default Credentials are
end-user credentials from `gcloud auth application-default login`, add
`-H "X-Goog-User-Project: PROJECT"` if the API requests a quota project.

## Checks during a run

The import job runs with entry sync mode `FULL` and aspect sync mode
`INCREMENTAL`. It deletes every entry of its entry types that is in the entry
group and not in the import file, so an incomplete import file deletes entries.
To prevent this, the connector checks a run at the steps in this table, in this
order. If a check fails, the connector stops: it writes no import file, uploads
nothing, and starts no import job.

| Step | Stops the run if | Override |
| :-- | :-- | :-- |
| 1. Read the recipe | The recipe names a source that is not supported, does not name the source instance, or has a setting that the connector does not allow | None |
| 2. Read the target entry group | The entry group does not exist, its entries cannot be listed, or it holds entries of the import job's entry types that belong to another source system or another source instance | None |
| 3. Extract the metadata | The extractor reports a failure, reports a warning that the source's page does not list as accepted, or gives incomplete output. The extractor's warning `No metadata was produced by the source` does not stop the run at this step if the extractor wrote no records; step 4 decides. | None |
| 4. Convert the metadata to entries | The metadata is inconsistent, the extraction found no objects below the source instance, or an entry is over a Knowledge Catalog size limit | `--allow-empty`, for an empty result only; also pass `--output` if the extractor wrote no records. For a size limit, leave the object out with the recipe's filters. |
| 5. Compare with the existing entries | The import deletes more than 20% of the existing entries | `--max-delete-percent` |

With `--output`, the connector also stops before step 1 if it cannot write a
file at that path. Without `--output`, it stops before step 1 if it cannot write
to the current directory.

The existing entries are the entries of the import job's entry types that your
account can list in the entry group when the run starts. Whether or not step 5
stops the run, the connector prints the entries that the import deletes, as
[Run the connector](#run-the-connector) shows.

## Extractor

The connector's extractor is the open-source DataHub ingestion library, the
`acryl-datahub` package. The connector needs no server for the extractor and
sends nothing to one. This dependency has the following consequences:

*   **Version.** The connector installs `acryl-datahub` 1.7.0.17 and stops if
    another version is installed. Another version can change the extracted
    metadata without an error.
*   **Recipe.** A recipe is the extractor's recipe file. The connector stops on
    a recipe that has a `sink`, `transformers`, `datahub_api`, or `reporting`
    block, that enables `stateful_ingestion`, or that disables
    `flags.set_system_metadata`.
*   **Output.** The connector prints the extractor's failures and warnings as
    the extractor words them, so this text can name DataHub. By default, the
    connector keeps only the import file and removes the extractor's temporary
    output. Pass `--keep-extractor-output` to keep a sanitized copy next to the
    import file under the same name with the extension `.extractor.json`
    (owner-only permissions, overwriting a file of that name). A run that stops
    earlier keeps nothing.
*   **Network.** At the start of an extraction, the extractor asks pypi.org and
    api.github.com for its latest version, and continues after 2 seconds without
    an answer. The connector switches the extractor's usage statistics off.

## Limitations

The deletion check does not catch every loss. It stops a run only if the import
deletes more than `--max-delete-percent` of the existing entries. If an
extraction misses fewer objects than that without a failure or a warning, the
import deletes their entries. On the first import into an entry group, there are
no existing entries to compare with.

Knowledge Catalog does not mirror source-system access controls such as source
roles or ACLs. Visibility of imported metadata is governed by project and
entry-group IAM, so anyone who can read the entry group can see every entry
imported into it. If sensitive subsets need stricter visibility boundaries,
exclude them with the recipe's allow or deny filters or import them into
separate entry groups. You can run the connector without `--bucket` to inspect
the generated import file before uploading.

## Support, security, and license

*   **Support.** This connector is open-source software maintained in
    [GoogleCloudPlatform/knowledge-catalog](https://github.com/GoogleCloudPlatform/knowledge-catalog).
    Report bugs or request features in
    [GitHub Issues](https://github.com/GoogleCloudPlatform/knowledge-catalog/issues).
    Use of Google Cloud services, including Knowledge Catalog metadata import
    jobs, is governed by the
    [Google Cloud Terms of Service](https://cloud.google.com/terms).
*   **Security.** To report a security issue, please use
    [https://g.co/vulnz](https://g.co/vulnz). We use `g.co/vulnz` for our
    intake, and do coordination and disclosure here on GitHub (including using
    GitHub Security Advisory). The Google Security Team will respond within 5
    working days of your report on `g.co/vulnz`.
*   **License.** Licensed under the Apache License, Version 2.0. See
    [LICENSE](LICENSE).
