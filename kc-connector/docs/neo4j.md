# Import metadata from Neo4j

Import Neo4j database metadata into Knowledge Catalog with the Knowledge Catalog
connector. An import creates one entry for the Neo4j instance (the *source
instance* in the [README](../README.md)), one placeholder database entry
(`default`), one entry for each node label, and one entry for each relationship
type. Each node label or relationship type with at least one property has a
schema built from the properties reported by `apoc.meta.schema()`. The
[README](../README.md) covers Google Cloud prerequisites, CLI flags, and
pre-import safety checks shared by all sources.

The connector extracts metadata using the Neo4j source of the open-source
DataHub ingestion library (referred to here as *the extractor*). The settings
under `source.config` in the recipe are the settings of that source. See
[Extractor](../README.md#extractor) in the README for the pinned version, recipe
restrictions, output files, and network behavior.

## Before you begin

*   **Google Cloud prerequisites.** Complete
    [Before you begin](../README.md#before-you-begin) in the README.
*   **APOC plugin installed and enabled.** The extractor queries
    `CALL apoc.meta.schema()`. The Neo4j server must have the APOC plugin
    installed and `apoc.meta.schema` enabled, or extraction fails.
*   **Network reachability and TLS.** The machine running the connector must
    reach the Neo4j Bolt port (default `7687`). The recipe template uses
    `neo4j+s://` (TLS with CA certificate verification). If your server uses a
    private CA certificate, set `SSL_CERT_FILE` to the CA bundle path before
    running the connector.
*   **Minimal metadata-only privileges for APOC schema inspection.** On Neo4j
    Enterprise Edition, use a dedicated read-only user granted only the minimal
    privileges required to run `CALL apoc.meta.schema()` on its default
    database: `ACCESS` on that database, `EXECUTE PROCEDURE apoc.meta.schema` on
    DBMS, and read-only `TRAVERSE` and `READ` privileges (for example, via the
    built-in `reader` role), with no write or admin privileges. Neo4j Community
    Edition does not support custom role-based access control and uses the
    built-in `neo4j` user. The extractor never writes to Neo4j.

## Install the connector

Install the connector with the Neo4j extra in an isolated, ephemeral Python
virtual environment or container. For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[neo4j] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@main#subdirectory=kc-connector'
```

## Configure the recipe

1.  Copy the bundled recipe template,
    [neo4j.yaml](../kc_connector/recipes/neo4j.yaml), to `recipe.yaml`:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/neo4j.yaml" recipe.yaml
    ```

1.  Edit `recipe.yaml`. Every setting is documented inline, and values you
    should review are marked `CHANGE`.

1.  Export the Neo4j host name or IP address as `NEO4J_HOST` and the credentials
    as `NEO4J_USER` and `NEO4J_PASSWORD`. Never write a password in the recipe
    file. If any variable referenced in the recipe is unset, the connector stops
    before connecting:

    ```bash
    export NEO4J_HOST='HOST'
    export NEO4J_USER='USER'
    export NEO4J_PASSWORD='PASSWORD'
    ```

    If your Neo4j server uses a private CA certificate, also export
    `SSL_CERT_FILE='/path/to/ca.pem'`.

### Key recipe settings

| Setting | Purpose | Template default |
| :-- | :-- | :-- |
| `uri` | Neo4j Bolt URI. Change the port if the server does not listen on `7687`, or use `bolt+s://` for direct TLS connections to a single server. Replace `neo4j+s://` with `neo4j://` or `bolt://` (or `neo4j+ssc://` / `bolt+ssc://` for a self-signed certificate) only for local testing. | `neo4j+s://${NEO4J_HOST}:7687` |
| `username`, `password` | Neo4j credentials read from environment variables. | `${NEO4J_USER}`, `${NEO4J_PASSWORD}` |
| `platform_instance` | **Required.** Logical name for the Neo4j database (not a host name). Must match `^[a-z0-9][a-z0-9_-]{0,62}$`. Embedded in every entry ID—do not change it after the first import. | `graph-prod` |
| `env` | Environment label used only in the extractor's internal identifiers. Not written to Knowledge Catalog. | `PROD` |
| `stateful_ingestion.enabled` | Must stay `false`. Knowledge Catalog's import job handles deletions. | `false` |

**Immutable `platform_instance`.** Changing `platform_instance` after an import
causes the connector to stop, because the target entry group already holds
entries for the earlier instance name.

**Secret masking note for the built-in `neo4j` user.** The extractor masks every
environment variable expanded from the recipe in terminal output. If
`NEO4J_USER` is set to the literal string `neo4j` (for example on Community
Edition), terminal output replaces `neo4j` in progress lines and follow-up
`gcloud` commands with `***REDACTED:NEO4J_USER***`. The generated import file,
Cloud Storage upload path, and import job are unaffected. Using a dedicated
read-only username (such as `kc_reader` on Enterprise Edition) avoids this
overlap.

## Run the connector

1.  **Dry run (recommended first).** Omit `--bucket` to validate the recipe,
    generate the import file locally, and preview any entries the import would
    delete—without modifying Google Cloud:

    ```bash
    kc-connector run \
      --recipe recipe.yaml \
      --entry-group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
    ```

1.  **Upload and start the import job:**

    ```bash
    kc-connector run \
      --recipe recipe.yaml \
      --entry-group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP \
      --bucket gs://BUCKET
    ```

Neo4j adds no source-specific flags. See
[Run the connector](../README.md#run-the-connector) in the README for all flags
and exit codes.

### Extractor warnings and empty results

The connector accepts no Neo4j extractor warnings as normal: any warning (such
as `Error processing Neo4j metadata`) stops the run so partial extractions do
not delete existing entries. The only exception is
`No metadata was produced by the source` when the extractor writes zero records,
which defers to the empty-result check.

If the Neo4j database has no node labels or relationship types, the extractor
writes zero records and the connector stops unless you pass `--allow-empty`
together with `--output` (required because there are no records to derive the
default filename from). With `--allow-empty`, the import file contains only the
`database-instance` entry and omits the synthetic `default` database entry.

### Example output

Complete output of the upload-and-import command for a database with 8 node
labels and 10 relationship types imported into an empty entry group (names are
placeholders):

```text
reading the recipe recipe.yaml
recipe: source neo4j, platform_instance graph-prod
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
extraction: 90 records for 18 entities, no failure
extractor output not used: 18 x status
schema fields left out, because Knowledge Catalog rejects their names or takes no more than 10,000 fields in one schema: 3
conversion: 20 entries
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (20 entries)
uploading the import file to gs://BUCKET/neo4j/graph-prod/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

## Imported entries

Examples below use the node label `Person` and the relationship type `ACTED_IN`,
with `platform_instance: graph-prod`.

| Neo4j object | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Instance | `database-instance` | `instance/graph-prod` | `neo4j:graph-prod` |
| Database | `database-database` | `instance/graph-prod/databases/default` | `neo4j:graph-prod.default` |
| Node label | `database-schema` | `instance/graph-prod/databases/default/schemas/Person` | `neo4j:node:graph-prod.default.Person` |
| Relationship type | `database-schema` | `instance/graph-prod/databases/default/schemas/ACTED_IN` | `neo4j:relationship:graph-prod.default.ACTED_IN` |

The FQN shape includes a required `{databaseId}` segment so multi-database Neo4j
servers (Enterprise Edition, direct connectors, or future extractor versions)
fit the same hierarchy without label collisions or a second FQN form. In the
pinned extractor, the configuration has no `database` setting and opens a
session without a database name, emitting no database container or database
name. Until the extractor supports database extraction, the connector inserts
the placeholder `default` for `{databaseId}` (rather than `neo4j`, which looks
like a real database name and is wrong whenever an Enterprise user's home
database differs). One recipe and one `platform_instance` therefore cover one
Neo4j database: the default database of the recipe's user, and in Community
Edition the only database. Neo4j uses the entry types of the database category,
so both node labels and relationship types use `database-schema` and their entry
IDs contain `schemas/`. Their fully qualified names distinguish them with the
subtypes `node` and `relationship`.

*   **Entry ID encoding.** ASCII letters, digits, `.`, `_`, and `-` in database,
    node label, and relationship type names are kept unchanged. Every other
    character is encoded as its UTF-8 bytes using `~` plus two uppercase hex
    digits (for example, `Team/Region` becomes `Team~2FRegion` and
    `Tag (RELATIONSHIP)` becomes `Tag~20~28RELATIONSHIP~29`).
    `platform_instance` is never rewritten.
*   **Fully qualified name quoting.** Any segment containing `.`, `:`, a
    backtick, or whitespace is wrapped in backticks, with embedded backticks
    doubled (for example, `User.v2` becomes
    ``neo4j:node:graph-prod.default.`User.v2` ``).
*   **Entry source.** `system` is `NEO4J`. `displayName` is the unchanged Neo4j
    name (`platform_instance` for the instance, `default` for the placeholder
    database). `resource` follows the hierarchy with the project from
    `--entry-group` and unchanged names: `projects/PROJECT/instances/graph-prod`
    for the instance, `projects/PROJECT/instances/graph-prod/databases/default`
    for the database, and
    `projects/PROJECT/instances/graph-prod/databases/default/schemas/Person` or
    `.../schemas/ACTED_IN` for a node label or relationship type.
*   **Descriptions.** Node label entries include the relationship endpoint
    patterns reported by the extractor (for example,
    `(Person)-[ACTED_IN]->(Movie)`), with lines sorted deterministically across
    runs. Relationship type entries omit `entrySource.description` (see
    [Limitations](#limitations)). If a node label's description exceeds 2,000
    UTF-16 code units, the connector omits `entrySource.description` and records
    its length in `description_omitted_chars`.

### Find an imported entry

Every entry's full Knowledge Catalog resource name combines the target entry
group with the **Entry ID** from the table above:

```text
projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP/entries/ENTRY_ID
```

For node label `Person`, the full resource name is:

```text
projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP/entries/instance/graph-prod/databases/default/schemas/Person
```

The `name` field written in the import file uses this exact form, with the
project number in place of the project ID. You can paste it verbatim into
`projects.locations.lookupEntry` (as the `entry` parameter) or
`projects.locations.entryGroups.entries.get` with no URL encoding; both project
ID and project number are accepted. For `entries.get`, keep the `/` characters
in the entry ID literal; percent-encoding them as `%2F` returns `404`.

The `gcloud dataplex` commands below are optional helper commands that require
the gcloud CLI and an active gcloud account (for example, from
`gcloud auth login`), rather than Application Default Credentials.

Look up the entry with the gcloud CLI:

```bash
gcloud dataplex entries lookup \
  instance/graph-prod/databases/default/schemas/Person \
  --entry-group=ENTRY_GROUP \
  --location=LOCATION \
  --project=PROJECT
```

Or call `projects.locations.lookupEntry` directly using Application Default
Credentials (requires the gcloud CLI to print the token):

```bash
curl -H "Authorization: Bearer $(gcloud auth application-default print-access-token)" \
  "https://dataplex.googleapis.com/v1/projects/PROJECT/locations/LOCATION:lookupEntry?entry=projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP/entries/instance/graph-prod/databases/default/schemas/Person"
```

If your Application Default Credentials are end-user credentials from
`gcloud auth application-default login`, add `-H "X-Goog-User-Project: PROJECT"`
if the API requests a quota project.

Without a view, `lookupEntry` returns the `source-metadata` aspect and only the
key of the `schema` aspect. To see the properties of a node label or
relationship type, add `--view=all` to the gcloud command, or `&view=ALL` to the
URL.

If you know only the fully qualified name, search for it. Keep the double quotes
around the fully qualified name and the single quotes around the query, so that
a name with backticks or spaces works:

```bash
gcloud dataplex entries search \
  'fully_qualified_name="neo4j:node:graph-prod.default.Person"' \
  --project=PROJECT \
  --scope=projects/PROJECT
```

Searching requires `dataplex.projects.search` on `PROJECT`, which is granted by
Dataplex Catalog Viewer (`roles/dataplex.catalogViewer`) or by Dataplex Entry
and EntryLink Owner (`roles/dataplex.entryOwner`) when granted on the project
rather than only on the entry group.

Common `lookupEntry` pitfalls:

*   **Match the entry group's location in the request path.** Calling
    `projects/PROJECT/locations/global:lookupEntry` returns `400`; use the
    `LOCATION` of the entry group.
*   **Pass the full entry resource name.** Passing `entrySource.resource`
    (`projects/PROJECT/instances/graph-prod/databases/default/schemas/Person`),
    the display name (`Person`), the entry ID alone, or the fully qualified name
    returns `400`.

### Properties

Knowledge Catalog stores entry metadata in *aspects*. Every entry has a
`source-metadata` aspect with `system: NEO4J` and a native type (`INSTANCE`,
`DATABASE`, `NODE`, or `RELATIONSHIP`). Node label and relationship type entries
also carry properties when applicable; all property values are strings:

| Property | Value | When present |
| :-- | :-- | :-- |
| `schema_source` | `INFERRED` (properties reported by `apoc.meta.schema()`) | Entry has a `schema` aspect with at least one field |
| `schema_fields_omitted` | Count of omitted fields plus paths if they fit in 4,096 bytes (for example `2 (bad@email, rate*multiplier)`); `0` if none | Entry has a `schema` aspect, or had all schema fields omitted |
| `description_omitted_chars` | Length of the omitted description in UTF-16 code units | Node label description exceeded 2,000 UTF-16 code units |

### Fields and types

The properties of a node label or relationship type are stored in the `schema`
aspect of its entry. When a node label or relationship type has no properties in
`apoc.meta.schema()`, the connector omits the `schema` aspect entirely. Each
field keeps the lowercased property type name reported by the extractor in
`dataType` and maps to a Knowledge Catalog `metadataType`. When a node has a
property whose type is `relationship`, the extractor rewrites its `dataType` to
`node`.

| In Neo4j | `dataType` | `metadataType` |
| :-- | :-- | :-- |
| Boolean | `boolean` | `BOOLEAN` |
| Integer, float | `integer`, `float` | `NUMBER` |
| String | `string` | `STRING` |
| Date, local time, local date-time, time, zoned time | `date`, `local_time`, `local_date_time`, `time`, `zoned_time` | `DATETIME` |
| Date-time, zoned date-time | `date_time`, `zoned_date_time` | `TIMESTAMP` |
| Duration | `duration` | `OTHER` |
| Point | `point` | `GEOSPATIAL` |
| List | `list` | `OTHER` |
| Node or relationship reference | `node`, `relationship` | `STRING` |
| A type that the extractor does not recognize | The lowercased type name | `OTHER` |

*   **Mode.** `REPEATED` for `list`; `NULLABLE` for every other property.
    `apoc.meta.schema()` does not enforce nullability in the extractor output
    (the extractor marks every field non-nullable regardless of existence
    constraints), so fields are never marked `REQUIRED`.
*   **Field descriptions.** Boilerplate extractor field descriptions (which echo
    the type name) are omitted.
*   **Deterministic order.** Fields are sorted by property name in Unicode
    code-point order (digits, then uppercase letters, then lowercase letters),
    eliminating order drift across runs and server restarts.
*   **Omitted fields.** Knowledge Catalog rejects field names containing `@` or
    `*` or empty field names, and accepts at most 10,000 fields per schema. The
    connector omits those fields without renaming them and records the count
    (and paths when they fit in 4,096 bytes) in `schema_fields_omitted`.

## Metadata that is not imported

The following Neo4j metadata is not imported into Knowledge Catalog:

*   Other databases on the server. The extractor opens a session without a
    database name, so it reads only the user's default database.
*   Relationship endpoint descriptions on `RELATIONSHIP` entries (see
    [Limitations](#limitations)).
*   Indexes and constraints (uniqueness, existence, and property type
    constraints), which the extractor ignores in `apoc.meta.schema()`.
*   Node and relationship counts.
*   Element types of `list` properties.
*   Structured Knowledge Catalog entry links between node labels and
    relationship types.
*   Users, roles, privileges, stored procedures, functions, owners, tags, and
    creation and update times.

## Entries that an import deletes

Each import job deletes every entry of its entry types in the target entry group
that is absent from the import file (see
[Checks during a run](../README.md#checks-during-a-run)):

*   **One entry group and one recipe per Neo4j database.** Two recipes with the
    same `platform_instance` and entry group overwrite and delete each other's
    entries.
*   **Deleting all properties on a label or relationship.** Because a label or
    relationship with zero properties omits the `schema` aspect and the import
    job uses `INCREMENTAL` aspect sync, removing all properties from a
    previously imported entry leaves its previous `schema` aspect unchanged in
    Knowledge Catalog.

## Size limits

Knowledge Catalog enforces per-entry limits:

*   **4,000 characters** for entry ID, fully qualified name, and resource
*   **500 characters** for display name
*   **2 MiB** for the `schema` aspect
*   **120 KiB** for the `source-metadata` aspect

If any object exceeds a limit, the connector stops the entire run and never
shortens a name.

## Limitations

*   **Requires APOC.** The extractor queries `CALL apoc.meta.schema()`. The
    Neo4j server must have the APOC plugin installed and `apoc.meta.schema`
    enabled, or extraction fails.
*   **One recipe covers one database, using placeholder `default`.** The
    extractor configuration has no `database` setting and opens a session
    without a database name, so it reads only the default database of the
    configured user and emits no database name. Until the extractor supports
    database extraction, the connector inserts the placeholder `default` as
    `{databaseId}`. FQNs can be updated in place later, but entry IDs containing
    `/databases/default/` cannot: switching to real database names later deletes
    and recreates existing entries (losing user-added aspects).
*   **Relationship descriptions are omitted due to an upstream extractor bug.**
    In the pinned extractor, relationship description generation reverses
    relationship direction (emitting `(Target)-[REL]->(Source)` instead of
    `(Source)-[REL]->(Target)`) and produces empty descriptions for self-loop
    relationships. To avoid importing inverted topology into Knowledge Catalog,
    the connector omits `entrySource.description` on `RELATIONSHIP` entries.
    Accurate directed relationship endpoints remain available in
    `entrySource.description` on `NODE` entries.
*   **Same-name node label and relationship type.** On Neo4j 5.x with APOC 5.x,
    when a node label and a relationship type share a name (for example `Tag`),
    `apoc.meta.schema()` disambiguates the relationship key by appending
    ` (RELATIONSHIP)` (for example `Tag (RELATIONSHIP)`), and the connector
    imports both entries under their respective keys so their entry IDs under
    `schemas/` do not collide. On older APOC versions that return a single map
    key without disambiguation, only one of the two is returned and imported.
*   **No filter settings.** The extractor has no allow or deny pattern settings
    to include or exclude specific node labels or relationship types.
*   **Deletion check coverage.** See [Limitations](../README.md#limitations) in
    the README.
