# Import metadata from Hex

This page describes how to import the metadata of a Hex workspace into Knowledge
Catalog with the Knowledge Catalog connector, and how its objects appear there.
An import creates one entry for the workspace (the *source instance* of the
README), one for each project and component, and entry links from projects to
the components they use. The [README](../README.md) covers what is common to all
sources: the prerequisites for Google Cloud, the flags, and the checks during a
run.

The connector extracts the metadata with the Hex source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source. For what
this dependency means for versions, recipes, output, and network access, see
[Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Make sure that the machine can reach the Hex API over HTTPS (TLS)
    (`https://app.hex.tech`, or your single-tenant Hex address), and create a
    least-privilege read-only Hex workspace token with the **Read projects**
    scope. The extractor changes nothing in Hex.

## Install the connector

Install the connector with the Hex extra in an isolated, ephemeral Python
virtual environment or container, pinned to a signed release tag (replace `TAG`
with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[hex] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the recipe template, [hex.yaml](../kc_connector/recipes/hex.yaml), to
    `recipe.yaml`. The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/hex.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Set the workspace token in the environment. Do not write a token into the
    recipe.

    ```bash
    export HEX_TOKEN='TOKEN'
    ```

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `platform_instance` | Required. A name of your choice for the Hex workspace. Do not use a host name: choose a name that stays the same when hosts change. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `acme-hex` |
| `workspace_name` | Required. The name of the Hex workspace as shown in the Hex workspace switcher. | `Acme Analytics` |
| `workspace_id` | Recommended. The UUID of the Hex workspace, taken from any Hex project URL (`https://app.hex.tech/WORKSPACE_ID/hex/...`). Without it, the extractor calls `/users/me` to discover the UUID, which requires an additional user-read token scope. | `00000000-0000-7000-8000-000000000001` |
| `base_url` | The Hex API base URL. Change only for single-tenant Hex deployments. | `https://app.hex.tech/api/v1` |
| `include_components` | Whether to extract Hex Components as chart entries | `true` |

The connector refuses a recipe that sets `include_context_documents: true`
(context documents contain raw SQL cell text), `patch_metadata: true` (emits
partial patches instead of full project metadata), or `max_projects` (truncates
the workspace so a full import would delete the omitted projects).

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

Hex adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts no extractor warning for Hex: any warning stops the run.

### Example output

This example is the complete output of the second command for a workspace with
four projects and an empty entry group. Names are placeholders.

```text
reading the recipe recipe.yaml
recipe: source hex, platform_instance acme-hex
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
extraction: 35 records for 5 entities, no failure
left out by a rule of the profile: 1 x container that stands for the workspace
extractor output not used: 5 x browsePathsV2, 4 x inputFields, 5 x status
conversion: 5 entries
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (5 entries)
uploading the import file to gs://BUCKET/hex/acme-hex/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

## Imported entries

The examples are for `platform_instance: acme-hex`, a project with the UUID
`01a26461-b3d9-7689-9755-6411c5b38bff`, and a component with the UUID
`01a26469-0000-7000-8000-000000000099`.

| Hex | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Workspace | `bi-instance` | `instance/acme-hex` | `hex:acme-hex` |
| Project | `bi-dashboard` | `instance/acme-hex/dashboards/01a26461-b3d9-7689-9755-6411c5b38bff` | `hex:dashboard:acme-hex.01a26461-b3d9-7689-9755-6411c5b38bff` |
| Component | `bi-chart` | `instance/acme-hex/charts/01a26469-0000-7000-8000-000000000099` | *(omitted)* |

Hex has no folders or datasets in this mapping, so an import creates no entries
of those types. A project and a component are identified by their UUIDs in Hex,
so renaming one keeps its entry.

*   **Parent.** Every project and component is under the workspace.
*   **Fully qualified name.** Workspaces and projects use Knowledge Catalog's
    `hex` system: `hex:acme-hex` for the workspace and
    `hex:dashboard:acme-hex.PROJECT_ID` for a project. Components omit
    `fullyQualifiedName` because Knowledge Catalog does not define a `hex:chart`
    FQN form.
*   **Entry source.** The system is `HEX`. The display name is the title of the
    project or component, and `platform_instance` for the workspace. The
    resource is the hierarchy path starting with
    `projects/PROJECT/instances/acme-hex` and built from display names (for
    example `projects/PROJECT/instances/acme-hex/dashboards/Sales Overview`),
    where `PROJECT` is the project in `--entry-group`. The link to the project
    or component in Hex, for example
    `https://app.hex.tech/WORKSPACE_ID/hex/01a26461-b3d9-7689-9755-6411c5b38bff`
    (or `/app/` for published apps), is in `externalUrl` on `source-metadata`.
    The description is the description in Hex with surrounding whitespace
    removed.

### Aspects

Every entry has a `source-metadata` aspect with the system `HEX`, a native type
(`WORKSPACE`, `PROJECT`, or `COMPONENT`), and properties. All property values
are strings.

| Property | Entry | Value |
| :-- | :-- | :-- |
| `project_id` | Project | The UUID of the project in Hex |
| `component_id` | Component | The UUID of the component in Hex |
| `externalUrl` | Project, component | The link to the project or component in Hex, if the extractor reports one |

The further aspects:

| Aspect | Entry | Content | Present |
| :-- | :-- | :-- | :-- |
| `contacts` | Project, component | One identity with the role `owner` for each owner or creator email address that the extractor reports | If the extractor reports an owner |
| `business-tags` | Project, component | The status, categories, and collections of the project or component as tags. A tag `key:value` is split at the first `:` into a key and a value, so `hex:status:Published` becomes key `hex` and value `status:Published`. | If the project or component has tags |

### Entry links

All entry links have the type `reference`.

| From | To | Meaning |
| :-- | :-- | :-- |
| Project | Component | The project uses the component |

## Metadata that is not imported

The following are in Hex or in the extractor's output, and not in Knowledge
Catalog:

*   SQL, Python, and Markdown cells and their text. SQL queries can hold literal
    values of the data.
*   Context documents (`include_context_documents` is refused).
*   The warehouse tables and columns that a project's SQL cells read, and the
    lineage to them.
*   Run history (`last_run_status`, `last_run_elapsed_seconds`, `lastRefreshed`)
    and app view usage statistics.
*   Users and workspace permissions.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. For Hex, this means:

*   Use one entry group and one recipe for each workspace. Two recipes with the
    same `platform_instance` value and the same entry group delete each other's
    entries.
*   Change the filters of the recipe, such as `project_title_pattern`,
    `component_title_pattern`, or `category_pattern`, with care, and keep the
    permissions of the workspace token stable. The import deletes the entries of
    projects and components that the extractor no longer sees.
*   A project or component that is deleted and created again in Hex gets a new
    UUID, so the import deletes the old entry, with any aspects that users added
    to it.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; 2,000
characters for a description; and 120 KiB for an aspect. A description that is
longer is left out, and the property `description_omitted_chars` gives its
length. If an object is over another limit, the connector stops the whole run
and never shortens a name.

## Limitations

*   **Flat workspace layout.** Collections and categories appear as tags on
    projects and components, not as folder entries.
*   **Status, category, and collection tag keys.** Because tags are split at the
    first `:`, the extractor's `hex:status:VALUE`, `hex:category:VALUE`, and
    `hex:collection:VALUE` tags all share the key `hex`, with the prefix inside
    the value.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
