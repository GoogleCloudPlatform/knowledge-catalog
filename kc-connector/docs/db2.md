# Import metadata from IBM Db2

This page describes how to import the metadata of an IBM Db2 database into
Knowledge Catalog with the Knowledge Catalog connector, and how the objects of
the database appear there. An import creates one entry for the server (the
*source instance* of the README), one for the database, one for each schema, and
one for each table or view. Each table and view entry has a schema with its
columns and a SQL access aspect; the schema of a table also has its primary key
and its foreign keys. The [README](../README.md) covers what is common to all
sources: the prerequisites for Google Cloud, the flags, and the checks during a
run.

The connector extracts the metadata with the IBM Db2 source of the open-source
DataHub ingestion library, which this page calls the extractor. The settings
under `source.config` in the recipe are the settings of that source. For what
this dependency means for versions, recipes, output, and network access, see
[Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Make sure that the machine can reach the port of the Db2 server, usually
    50001, over TLS, and have the certificate of the CA that signed the server's
    certificate in a file on the machine.
*   Create or choose a read-only Db2 user with a password. It needs the
    `CONNECT` privilege on the database that you want to extract. On a
    restrictive Db2 LUW database, also grant it `SELECT` on the catalog views
    that the extractor reads: `SYSCAT.SCHEMATA`, `SYSCAT.TABLES`,
    `SYSCAT.COLUMNS`, `SYSCAT.VIEWS`, `SYSCAT.INDEXES`, and
    `SYSIBM.SQLFOREIGNKEYS`. Db2 for z/OS uses the `SYSIBM.*` catalog views
    instead, and Db2 for IBM i uses `QSYS2.*`. The extractor lists the schemas,
    tables, views, and columns, and reads the comments of tables, views, and
    columns. It reads no table rows and changes nothing.

## Install the connector

Install the connector with the IBM Db2 extra in an isolated, ephemeral Python
virtual environment or container, pinned to a signed release tag (replace `TAG`
with the latest `kc-connector-v*` release tag, for example
`kc-connector-v1.0.0`). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[db2] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@TAG#subdirectory=kc-connector'
```

The extra installs `ibm_db_sa`, `ibm_db`, and `pyodbc`. With `ibm_db`, pip
downloads the IBM Data Server Driver (`clidriver`) under IBM's terms. Db2 LUW
needs no client license; Db2 for z/OS and Db2 for IBM i need an IBM Db2 Connect
license file in `site-packages/clidriver/license/` of the virtual environment.

## Configure the recipe

1.  Copy the recipe template, [db2.yaml](../kc_connector/recipes/db2.yaml), to
    `recipe.yaml`. The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/db2.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Put the host name and port, the user name, and the password into the
    environment variables `DB2_HOST`, `DB2_USER`, and `DB2_PASSWORD`, where the
    template reads them. If one of them is not set, the run stops before it
    connects. Do not write a password into the recipe.

    ```bash
    export DB2_HOST=HOST:50001
    export DB2_USER=USER
    export DB2_PASSWORD='PASSWORD'
    ```

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `host_port` | The host and the port of the server, from `DB2_HOST`. | `${DB2_HOST}` |
| `scheme` | The SQLAlchemy scheme of the driver: `db2` for `ibm_db_sa` with IBM's CLI driver, or `db2+pyodbc` or `db2+pyodbc400`, which need the system's `unixODBC` (`libodbc.so.2`) and an IBM ODBC driver in `odbcinst.ini`. | `db2` |
| `database` | Required. The one database to extract. | `SALES` |
| `uri_args` | TLS: `Security: SSL` turns it on, and `SSLServerCertificate` is the absolute path of the CA certificate file; remove only `SSLServerCertificate` if a CA that the system trusts signed the server's certificate. Remove the block only for local testing without TLS, with `DB2_HOST` set to `HOST:50000`. | `Security: SSL` and `SSLServerCertificate: /path/to/db2-ca.arm`, marked `CHANGE` |
| `platform_instance` | Required. A name of your choice for the database. Do not use a host name: choose a name that stays the same when hosts change. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `sales-prod` |
| `schema_pattern` | The schemas to extract and to leave out, as regular expressions on the schema name, matched with case (`ignoreCase: false`): `^SYS.*$` leaves out the uppercase built-in `SYS` schemas and keeps delimited lowercase user schemas. | Allows `.*` and denies `^NULLID$`, `^SQLJ$`, `^SYS.*$`, and `^QSYS2$` |
| `table_pattern`, `view_pattern` | The tables and the views to extract and to leave out, as regular expressions on `DATABASE.SCHEMA.TABLE` and `DATABASE.SCHEMA.VIEW` that ignore case, for example `'^SALES\.APP\.ORDERS$'`. In double quotes, write `\\.`. Without `view_pattern`, views follow `table_pattern`. | Allow `.*` and deny nothing |
| `include_tables`, `include_views` | Whether to extract the tables and the views. | `true`, `true` |

Each pattern is matched from the start of a name and not to its end: `APP` also
matches `APP_OLD`. End a pattern with `$` to match a whole name.

Keep the settings that the template fixes: `include_stored_procedures: false`,
`include_view_lineage: false`, and `profiling.enabled` and
`classification.enabled` (`false` or left out). The recipe must set
`include_stored_procedures` and `include_view_lineage`, because the extractor's
default for both is `true`. With other values, the extractor would write stored
procedures with their code and the lineage and SQL of views, which the connector
cannot import, or read the rows of tables, so the connector refuses the recipe.
Likewise, it refuses `convert_urns_to_lowercase` or `stateful_ingestion.enabled`
set to `true`, and any `domain`: lowercase names could collide, the import job
handles deletions without a saved state, and the connector does not import
domains. It also refuses a value of these settings, or of `include_tables` and
`include_views`, that is not a YAML boolean. It checks all of this before it
connects.

If you change `platform_instance` after an import, the connector stops, because
the entry group holds the entries of the earlier name.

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

IBM Db2 adds no flags of its own. For the flags and the exit status, see
[Run the connector](../README.md#run-the-connector) in the README.

The connector accepts no extractor warning for IBM Db2: each one says that the
extractor did not read something, such as a table or view, or its columns. The
connector prints each warning in a line that starts with `extractor warning:`
and stops the run at step 3 of
[Checks during a run](../README.md#checks-during-a-run), with a last line on
standard error that starts with `refused:`; the next paragraph describes the one
exception. Fix the cause that the warning names and run the connector again, or
leave the object out with `schema_pattern`, `table_pattern`, or `view_pattern`.
A column type that the extractor does not map is logged at `INFO` and does not
stop the run.

The extractor reports the warning `No metadata was produced by the source` when
it finds nothing. If the extractor wrote no records, this warning does not stop
the run at this step. The connector prints it in a line that starts with
`extractor warning left to a later check:`. The check for an empty result then
decides whether the run continues; see `--allow-empty` in
[Run the connector](../README.md#run-the-connector).

Even if no schema matches the filters, the extractor writes the database, so
`--allow-empty` does not apply. On an entry group with entries, the deletion
check then stops the run if the deletions are over `--max-delete-percent`.

### Example output

This example is the complete output of the second command for the database
`SALES` with three schemas (`ANALYTICS`, `APP`, and `EMPTY_SCHEMA`), seven
tables, and two views, and an empty entry group. Names are placeholders.

```text
reading the recipe recipe.yaml
recipe: source db2, platform_instance sales-prod
reading the target entry group projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP
credentials: Application Default Credentials
target: 0 existing entries of the import job's entry types; none is of another source instance
running the extraction
extraction: 70 records for 13 entities, no failure
extractor output not used: 13 x browsePathsV2, 13 x status, 2 x viewProperties
schema fields left out, because Knowledge Catalog rejects their names or takes no more than 10,000 fields in one schema: 2
conversion: 14 entries
deletion check: the import deletes none of the 0 existing entries
wrote the import file NAME.jsonl (14 entries)
uploading the import file to gs://BUCKET/db2/sales-prod/TIMESTAMP/NAME.jsonl
starting the import job JOB_ID
to see the state of the import job, run:
  gcloud dataplex metadata-jobs describe JOB_ID \
    --project=PROJECT \
    --location=LOCATION
import job started, not finished: projects/PROJECT/locations/LOCATION/metadataJobs/JOB_ID. Whether it succeeds shows in its state.
```

## Imported entries

The examples are for the table `ORDERS` and the view `OPEN_ORDERS` in the schema
`APP` of the database `SALES`, with `platform_instance: sales-prod`.

| IBM Db2 object | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Server | `database-instance` | `instance/sales-prod` | `db2:sales-prod` |
| Database | `database-database` | `instance/sales-prod/databases/SALES` | `db2:sales-prod.SALES` |
| Schema | `database-schema` | `instance/sales-prod/databases/SALES/schemas/APP` | `db2:sales-prod.SALES.APP` |
| Table | `database-table` | `instance/sales-prod/databases/SALES/schemas/APP/tables/ORDERS` | `db2:sales-prod.SALES.APP.ORDERS` |
| View | `database-view` | `instance/sales-prod/databases/SALES/schemas/APP/views/OPEN_ORDERS` | `db2:sales-prod.SALES.APP.OPEN_ORDERS` |

Table and view entries carry the `schema` and `sql-access` aspects in addition
to `source-metadata`. In `sql-access`, `dialect` is `IBM Db2`. The extractor
writes the name of the database in upper case, and writes a schema even if it is
empty.

*   **Entry ID.** The connector keeps ASCII letters, digits, `.`, `_`, and `-`
    of a database, schema, table, or view name and writes every other character
    as its UTF-8 bytes, each byte as `~` and two uppercase hexadecimal digits:
    `a/b` becomes `a~2Fb`. It never rewrites `platform_instance`.
*   **Fully qualified name.** Tables and views share one form, with no subtype.
    The connector writes a name that contains `.`, `:`, a backtick, or
    whitespace in backticks, and doubles a backtick in the name: `ORDERS.V2`
    gives `` db2:sales-prod.SALES.APP.`ORDERS.V2` ``.
*   **Entry source.** The system is `IBM_DB2`. The display name is the name in
    IBM Db2; for the server, it is `platform_instance`. The resource follows the
    hierarchy with the project from `--entry-group`:
    `projects/PROJECT/instances/sales-prod` for the server, then
    `databases/SALES`, `schemas/APP`, and `tables/ORDERS` or
    `views/OPEN_ORDERS`, as far down as the entry's level. The names in it are
    kept as they are.

### Find an imported entry

To look up an entry, pass its full resource name,
`projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP/entries/ENTRY_ID`,
to `gcloud dataplex entries lookup`. Add `--view=all` to see the columns and
keys. In the `entry` parameter of the `lookupEntry` API, the resource, the
display name, the entry ID alone, and the fully qualified name return `400`.

### Properties

In Knowledge Catalog, an entry carries its metadata in *aspects*. Every entry
has a `source-metadata` aspect with the system `IBM_DB2` and a native type
(`SERVER`, `DATABASE`, `SCHEMA`, `TABLE`, or `VIEW`). Some entries also have
properties in it, as the following table shows. All property values are strings.

| Property | Entry | Value | Present |
| :-- | :-- | :-- | :-- |
| `schema_fields_omitted` | Table, view | The number of columns that the connector left out, with their names if they fit in 4,096 bytes, for example `2 (PRICE*USD, EMAIL@HOME)`; `0` if none | Always |
| `primary_key_omitted` | Table | `true`: the table has a primary key, and the connector left it out because one of its columns is left out of the schema | Only if the key is left out |
| `foreign_keys_omitted` | Table | The number of foreign keys that the connector left out, with their names if every key is named and they fit in 4,096 bytes, for example `1 (FK_ORDERS_CUSTOMER)` | Only if a foreign key is left out |
| `description_omitted_chars` | Database, schema, table, view | The length of the entry's description in UTF-16 code units; column descriptions are not checked | If the description is over 2,000 code units and is therefore left out |

The connector writes no properties from the extractor's output. The extractor
has no entity for the server and reports no properties for tables. For a
database or schema, it reports only its identifiers: the platform, instance,
environment, and names. For a view, it reports `is_view`, which the entry type
already says, and the view's definition, which is not imported.

### Fields and types

The columns of a table or view are in the `schema` aspect of its entry. Each
field has a `dataType` and a Knowledge Catalog type, `metadataType`. The
`dataType` is the SQL type name as the extractor reports it from SQLAlchemy's
Db2 dialect, `ibm_db_sa`; the connector does not rename it. The `metadataType`
matches the managed Cloud SQL and AlloyDB connectors.

| In IBM Db2 | `dataType` | `metadataType` |
| :-- | :-- | :-- |
| `SMALLINT`, `INTEGER`, `BIGINT`, `DECIMAL`, `REAL`, `DOUBLE` | `SMALLINT`, `INT`, `BIGINT`, `DECIMAL(p, s)`, `REAL`, `DOUBLE` | `NUMBER` |
| `BOOLEAN` | `BOOLEAN` | `BOOLEAN` |
| `CHAR`, `VARCHAR`, `CLOB`, `GRAPHIC`, `VARGRAPHIC`, `DBCLOB`, `XML` | `CHAR(n)`, `VARCHAR(n)`, `CLOB`, `GRAPHIC(n)`, `VARGRAPHIC(n)`, `DBCLOB(1M)`, `XML` | `STRING` |
| `CHAR FOR BIT DATA`, `VARCHAR FOR BIT DATA`, `BLOB` | `CHAR(n)`, `VARCHAR(n)`, `BLOB(1M)` | `STRING` |
| `DATE`, `TIME`, `TIMESTAMP`, `TIMESTAMP(p)` | `DATE`, `TIME`, `TIMESTAMP` (precision `(p)` omitted) | `DATETIME` |
| `DECFLOAT`, `BINARY`, `VARBINARY`, `LONG VARCHAR`, `LONG VARGRAPHIC` | `"null"` (string) | `OTHER` |

*   **Mode.** `REQUIRED` for columns that Db2 reports as not nullable, and
    `NULLABLE` otherwise. View columns keep their nullability too, as
    `SYSCAT.COLUMNS` records it.
*   **Order.** Columns are in the order in which the extractor lists them.
*   **Descriptions.** The comments (`REMARKS`) of tables, views, and columns
    become the descriptions of entries and fields.
*   **Dotted column names.** Columns are flat, so a dot in a delimited column
    name, such as `ORDER.DATE`, is part of the name.
*   **Fields that are left out.** Knowledge Catalog rejects a column name that
    contains `@` or `*` or that is empty. The connector leaves these columns
    out, and the columns beyond 10,000 in one table or view. It never renames a
    column.

### Keys

The `schema` aspect of a table also holds the keys of the table. A view has
none.

*   **Primary key.** `primaryKey.fields` lists the columns of the primary key,
    in the order of the columns in the table (see [Limitations](#limitations)).
    A table without a primary key has no `primaryKey`.
*   **Foreign keys.** `foreignKeys` has one item for each foreign key: its
    `name` (if the extractor reports one), the entry resource name of the table
    that it refers to as `referencedTable`, and in `fieldMappings` each column
    with the column that it refers to. On Db2 LUW, a foreign key to a table in
    another schema is missing (see [Limitations](#limitations)). A table without
    foreign keys has no `foreignKeys`.

    ```json
    {
      "name": "FK_ORDERS_CUSTOMER",
      "referencedTable": "projects/PROJECT_NUMBER/locations/LOCATION/entryGroups/ENTRY_GROUP/entries/instance/sales-prod/databases/SALES/schemas/APP/tables/CUSTOMERS",
      "fieldMappings": [{"field": "CUSTOMER_ID", "referencedField": "CUSTOMER_ID"}]
    }
    ```

*   **A key is written whole or not at all.** The connector leaves out the
    primary key if one of its columns is left out of the schema, and sets
    `primary_key_omitted`. It leaves out a foreign key, and counts it in
    `foreign_keys_omitted`, if the referenced table is not imported in this run,
    because a recipe filter leaves it out or the Db2 user cannot read it, or if
    a column of the key, in either table, is left out of the schema.

*   **Not written.** The actions of a foreign key on update and on delete
    (`ON UPDATE`, `ON DELETE`): the extractor does not report them.

## Metadata that is not imported

The following are in IBM Db2 and not in Knowledge Catalog:

*   **Not reported by the extractor:** user-defined functions, triggers,
    sequences, aliases, and nicknames; indexes, unique and check constraints,
    table partitions, and column default values; users, roles, privileges,
    owners, tags, creation and update times, row counts, and storage sizes.
*   **IBM Db2's own metadata:** the built-in schemas `NULLID`, `SQLJ`, `SYSCAT`,
    `SYSFUN`, `SYSIBM`, `SYSIBMADM`, `SYSIBMINTERNAL`, `SYSIBMTS`, `SYSPROC`,
    `SYSPUBLIC`, `SYSSTAT`, `SYSTOOLS`, and `QSYS2`, with everything in them.
    The connector leaves them out, matching the names with case, even if the
    recipe's filters let the extractor read them, and prints how many entities
    it left out in a line that starts with `left out by a rule of the profile:`.
*   **Other databases:** one recipe extracts one database.
*   **SQL code and lineage, which the connector does not import:** stored
    procedures, which the extractor would write with their code as jobs, view
    definitions, view lineage, and column-level lineage.
*   **Profiling and classification results:** profiling reads the rows of every
    table, and classification reads sample values of the columns.

The connector refuses a recipe that turns on stored procedures, lineage,
profiling, or classification.

## Entries that an import deletes

As [Checks during a run](../README.md#checks-during-a-run) explains, the import
job deletes every entry of its entry types that is in the entry group and not in
the import file. For IBM Db2, this means:

*   Use one entry group and one recipe for each database. Two recipes with the
    same `platform_instance` value and the same entry group delete each other's
    entries. For two databases on one server, use two `platform_instance` values
    and two entry groups.
*   Change a filter with care. If you change `schema_pattern`, `table_pattern`,
    or `view_pattern`, or set `include_tables` or `include_views` to `false`,
    the import deletes the entries of what is now filtered out.

## Size limits

Knowledge Catalog limits the size of an entry: 4,000 characters for an entry ID,
a fully qualified name, and a resource; 500 characters for a display name; 2 MiB
for the `schema` aspect; and 120 KiB for each other aspect (`source-metadata`
and `sql-access`). The keys of a table count towards the size of its `schema`
aspect. If one object is over a limit, the connector stops the whole run and
never shortens a name. To import the rest, leave the object out with
`schema_pattern`, `table_pattern`, or `view_pattern`.

## Limitations

*   **The columns of a primary key are in the order of the table.** The
    extractor marks the columns of the primary key and does not report their
    order within the key. For a key such as `PRIMARY KEY (B, A)` on a table
    whose columns are `A, B`, `primaryKey.fields` is `A, B`.
*   **Key columns with other characters in their names are missing.** On Db2 LUW
    and z/OS, `ibm_db_sa` splits the column names of a primary key at every
    character other than a letter, a digit, or an underscore. A key column such
    as `ORDER.DATE` is therefore missing from `primaryKey`, with no warning.
*   **Foreign keys to a table in another schema are missing.** On Db2 LUW,
    `ibm_db_sa` returns the foreign keys of a table only if the referenced table
    is in the same schema, with no warning. Such a key can instead appear on a
    table of the same name in the referenced table's schema.
*   **The columns of a foreign key may be out of order.** On Db2 LUW,
    `ibm_db_sa` does not sort them by their position in the key; each column
    still has the right referenced column.
*   **On Db2 for z/OS, foreign keys can show wrong or repeated column pairs.**
    There, `ibm_db_sa` matches the columns of a foreign key by table name only.
    Wrong or repeated pairs appear when, for example, a key has several columns,
    its table has two keys, the referenced table has several indexes, or another
    schema has a table of the same name. No recipe setting turns foreign keys
    off; to avoid wrong keys, leave tables with foreign keys out with
    `table_pattern`.
*   **Some column types report `null`.** SQLAlchemy's Db2 dialect does not
    recognize them, so their `dataType` is `"null"` and their `metadataType` is
    `OTHER`; see [Fields and types](#fields-and-types).
*   **Bit data and timestamp precision do not show.** `ibm_db_sa` ignores
    `CODEPAGE=0`, which marks `FOR BIT DATA`, and the precision of
    `TIMESTAMP(p)`; see [Fields and types](#fields-and-types).
*   **Materialized query tables look like views or are missing.** On Db2 LUW and
    z/OS, `ibm_db_sa` lists materialized query tables with the views, so the
    import writes a view entry for each one. Nothing in Knowledge Catalog marks
    it as materialized. On Db2 for IBM i, `ibm_db_sa` lists them neither as
    tables nor as views, so they are not imported.
*   **An invalid view is imported like a valid one.** `ibm_db_sa` reads view
    columns from `SYSCAT.COLUMNS`, so a view with `SYSCAT.VIEWS.VALID='N'` keeps
    its columns and raises no warning.
*   **The extractor reads the SQL of views.** Even with
    `include_view_lineage: false`, it writes the SQL of each view into
    `viewProperties` and the `view_definition` property in the extractor output.
    The connector discards both.
*   **The extractor runs only on x86-64 Linux and macOS.** On ARM Linux, pip
    skips `ibm_db_sa` and `ibm_db`, so the extraction fails.
*   **The deletion check does not catch every loss.** See
    [Limitations](../README.md#limitations) in the README.
