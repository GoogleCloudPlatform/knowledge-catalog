# Import metadata from Apache Superset

This page describes how to import the metadata of an Apache Superset instance
into Knowledge Catalog with the Knowledge Catalog connector, and how its objects
appear there. An import creates one entry for the Superset instance (the *source
instance* of the README), one for each dashboard, chart, and dataset, and entry
links from dashboards to their charts and from charts to the datasets that they
read. The [README](../README.md) covers what is common to all sources: the
prerequisites for Google Cloud, the flags, and the checks during a run.

The connector extracts the metadata with the Superset source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source. For what
this dependency means for versions, recipes, output, and network access, see
[Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Make sure that the machine can reach Superset over HTTPS (TLS), and create
    or choose a least-privilege read-only Superset user for the extraction. The
    extractor reads the dashboards, charts, and datasets that this user can see.
    It changes nothing in Superset.

## Install the connector

Install the connector with the Apache Superset extra in an isolated, ephemeral
Python virtual environment or container, pinned to a signed release tag (replace
`TAG` with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[superset] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template,
    [superset.yaml](../kc_connector/recipes/superset.yaml), to `recipe.yaml`.
    The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/superset.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Set the user name and the password in the environment. Do not write a
    password into the recipe.

    ```bash
    export SUPERSET_USER='USER'
    export SUPERSET_PASSWORD='PASSWORD'
    ```

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `platform_instance` | Required. A name of your choice for the Superset instance. Do not use a host name: choose a name that stays the same when hosts change. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `acme-superset` |
| `connect_uri` | The address of Superset. The links of the entries to Superset start with it. | `https://superset.example.com` |
| `provider` | How Superset checks the user: `db` or `ldap` | `db` |
| `ingest_dashboards`, `ingest_charts`, `ingest_datasets` | Whether to extract each kind of object. Keep all three `true`. | `true` |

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

Superset adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts one extractor warning for Superset,
`Missing position_json`: Superset gave no layout for a dashboard, and the
extractor then asks Superset for the charts of the dashboard directly. Any other
warning stops the run.

### Example output

This example is the output of the first command, up to the import file, for a
Superset with 6 dashboards, 15 charts, and 6 datasets, and an empty entry group.
Names are placeholders.

```text
reading the recipe recipe.yaml
recipe: source superset, platform_instance acme-superset
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
extraction: 59 records for 38 entities, no failure
left out by a rule of the profile: 11 x tag, written on the objects that have it
extractor output not used: 15 x inputFields, 27 x status, 11 x tagKey, 6 x upstreamLineage
conversion: 28 entries, 30 entry links
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (28 entries, 30 entry links)
```

## Imported entries

The examples are for `platform_instance: acme-superset`, the dashboard `3`, the
chart `9`, and the dataset `3`.

| Superset | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Instance | `bi-instance` | `instance/acme-superset` | `superset:acme-superset` |
| Dashboard | `bi-dashboard` | `instance/acme-superset/dashboards/3` | `superset:dashboard:acme-superset.3` |
| Chart | `bi-chart` | `instance/acme-superset/charts/9` | `superset:chart:acme-superset.9` |
| Dataset | `bi-dataset` | `instance/acme-superset/datasets/3` | `superset:dataset:acme-superset.3` |

The IDs are the numbers that Superset gives its objects, which stay the same
when an object is renamed.

*   **Parent.** Superset has no folders. Every dashboard, chart, and dataset is
    under the instance entry, and an import creates no `bi-folder` entries.
*   **Fully qualified name.** The names use Knowledge Catalog's `superset`
    system: `superset:acme-superset` for the instance and, for example,
    `superset:chart:acme-superset.9` for a chart.
*   **Entry source.** The system is `SUPERSET`. The display name is the title of
    the object, and `platform_instance` for the instance. The description is the
    description in Superset. The resource is the hierarchy path starting with
    `projects/PROJECT/instances/acme-superset` and built from display names (for
    example
    `projects/PROJECT/instances/acme-superset/dashboards/Sales Overview`), where
    `PROJECT` is the project in `--entry-group`. The address of the object in
    Superset is in `externalUrl` on `source-metadata`.

### Aspects

Every entry has a `source-metadata` aspect with the system `SUPERSET`, a native
type (`INSTANCE`, `DASHBOARD`, `CHART`, `DATASET`, or `VIRTUAL_DATASET` for a
dataset that the extractor marks as defined by a query), and properties. All
property values are strings.

| Property | Entry | Value |
| :-- | :-- | :-- |
| `status` | Dashboard | The status of the dashboard, for example `published` |
| `externalUrl` | Dashboard, chart, dataset | The address of the object in Superset (required on datasets; optional on dashboards and charts) |
| `qualified_name` | Dataset | The database, the schema, and the name of the dataset in Superset, joined with periods |
| `schema_fields_omitted` | Dataset | The number of fields that the connector left out (with omitted paths in parentheses when they fit within 4,096 bytes); `0` if none |

The further aspects:

| Aspect | Entry | Content | Present |
| :-- | :-- | :-- | :-- |
| `contacts` | Dashboard, chart, dataset | One identity with the role `owner` for each owner, by the owner's name in Superset; an email address is also the identity's `id` | If the object has owners |
| `business-tags` | Dashboard, chart, dataset | One tag for each tag of the object in Superset: a tag `key:value` has a key and a value, any other tag is a key with an empty value | If the object has tags |
| `source-certification` | Dashboard | `certified`, and, if Superset has them, `certifiedBy` and `note` | If the extractor reports whether the dashboard is certified |
| `chart` | Chart | `chartType`, `measures` (the metrics of the chart), and `dimensions` | If the extractor reports one of them |
| `schema` | Dataset | The columns and the metrics of the dataset. `dataType` is the type that the extractor reports, or the metadata type. `description` is the description in Superset. A field has no mode. | If the extractor reports fields |

### Entry links

All entry links have the type `reference`.

| From | To | Meaning |
| :-- | :-- | :-- |
| Dashboard | Chart | The chart is on the dashboard |
| Chart | Dataset | The chart reads the dataset |

## Metadata that is not imported

The following are in Superset or in the extractor's output, and not in Knowledge
Catalog:

*   The SQL text of a dataset that is defined by a query, and the expression of
    a metric.
*   The filters of a chart, and ad-hoc SQL group-by expressions in chart
    dimensions. They can hold literal data values or SQL predicates.
*   The warehouse tables that a dataset reads, and the lineage to them.
*   The certification of a chart or a dataset. The extractor reports the
    certification of dashboards only.
*   Whether a field of a dataset is a column or a metric. The extractor lists
    both as fields and does not mark them.
*   The tags that the extractor makes itself, such as `superset:virtual`, and
    any user tag prefixed with `superset:`. They are not imported as business
    tags.
*   The time and the user of the last change, the users and roles themselves,
    and permissions.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. For Superset, this means:

*   Use one entry group and one recipe for each Superset instance. Two recipes
    with the same `platform_instance` value and the same entry group delete each
    other's entries.
*   Keep `ingest_dashboards`, `ingest_charts`, and `ingest_datasets` `true`, and
    keep the extraction user's permissions stable. The import deletes the
    entries of the objects that the extractor no longer sees.
*   An object that is deleted in Superset is deleted in Knowledge Catalog, with
    the aspects that users added to its entry.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; 2,000
characters for a description; and 120 KiB for an aspect. A description that is
longer is left out, and the property `description_omitted_chars` gives its
length. If an object is over another limit, the connector stops the whole run
and never shortens a name.

## Limitations

*   **A dataset is not checked against the instance.** The extractor puts
    `platform_instance` into the identifiers of dashboards and charts, and not
    into those of datasets. The connector checks that the dashboards and charts
    are of the instance that the recipe names; it cannot check the datasets.
*   **The ID of a dataset comes from its address.** The extractor identifies a
    dataset by its names and reports its number only in the address of the
    dataset in Superset. If a dataset has no such address, the connector stops
    the run.
*   **Names of measures and dimensions are split at `, `.** The extractor joins
    the names into one text with `, `. A name that itself holds `, ` becomes two
    names in the `chart` aspect.
*   **The addresses are the ones the extractor reports.** If the extractor
    reaches Superset on an internal address, the `externalUrl` properties of the
    entries use that address.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
