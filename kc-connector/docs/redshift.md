# Import metadata from Amazon Redshift

This page describes how to import the metadata of an Amazon Redshift database
into Knowledge Catalog with the Knowledge Catalog connector, and how the
objects of the database appear there. An import creates one entry for the
cluster or Serverless workgroup (the *source instance* of the README), one for
the database, one for each schema, and one for each table or view. Each table
and view entry has a schema with its columns and a SQL access aspect. The
[README](../README.md) covers what is common to all sources: the prerequisites
for Google Cloud, the flags, and the checks during a run.

The connector extracts the metadata with the Amazon Redshift source of the
open-source DataHub ingestion library, which this page calls the extractor. The
settings under `source.config` in the recipe are the settings of that source.
For what this dependency means for versions, recipes, output, and network
access, see [Extractor](../README.md#extractor) in the README.

## Before you begin

*   Complete [Before you begin](../README.md#before-you-begin) in the README.
*   Make sure that the machine can reach the Redshift cluster or Serverless
    workgroup on port 5439 over TLS (ensure your IP or VPC egress CIDR is
    allowed in the Redshift security group).
*   Create or choose a read-only Redshift database user with a password and
    metadata-only catalog visibility: grant `USAGE` on the schemas you want to
    extract and visibility on Redshift system catalog views
    (`svv_redshift_databases`, `svv_all_schemas`, `svv_tables`, `svv_columns`,
    `svv_table_info`, `svv_mv_info`, `svv_external_*`, and
    `pg_class`/`pg_description`). Note that `SELECT` on table rows is not
    needed for metadata extraction; however, reading view definitions (for
    example via `SELECT` on views or `SYSLOG ACCESS` / owner visibility) is
    required if you want materialized views to classify as `MATERIALIZED_VIEW`
    (see [Known limitations](#known-limitations)). The extractor reads catalog
    metadata only; it reads no table rows and changes nothing.

## Install the connector

Install the connector with the Amazon Redshift extra in an isolated, ephemeral
Python virtual environment or container (requires Python 3.11.5 or later due to
the patched `soupsieve>=4.0.0` dependency). For details, see
[Install the connector](../README.md#install-the-connector) in the README.

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install 'kc-connector[redshift] @ git+https://github.com/GoogleCloudPlatform/knowledge-catalog.git@main#subdirectory=kc-connector'
```

The extra installs `redshift-connector` and `sqlalchemy-redshift`.

## Configure the recipe

1.  Copy the recipe template,
    [redshift.yaml](../kc_connector/recipes/redshift.yaml), to `recipe.yaml`.
    The template is installed with the connector:

    ```bash
    cp "$(python3 -c 'import kc_connector; print(kc_connector.__path__[0])')/recipes/redshift.yaml" recipe.yaml
    ```

1.  Edit the copy. The template explains every setting and marks the values to
    change with `CHANGE`.

1.  Put the host and port, the user name, and the password into the environment
    variables `REDSHIFT_HOST_PORT`, `REDSHIFT_USER`, and `REDSHIFT_PASSWORD`,
    where the template reads them. If one of them is not set, the run stops
    before it connects. Do not write a password into the recipe.

    ```bash
    export REDSHIFT_HOST_PORT=my-workgroup.123456789012.us-east-2.redshift-serverless.amazonaws.com:5439
    export REDSHIFT_USER=USER
    export REDSHIFT_PASSWORD='PASSWORD'
    ```

The following table describes the settings that you are most likely to change:

| Setting | Description | Value in the template |
| :-- | :-- | :-- |
| `host_port` | The host and port of the Redshift cluster or Serverless workgroup, from `REDSHIFT_HOST_PORT`. When it matches a standard AWS Redshift DNS name, the connector derives the FQN prefix (`clusterId.region.port`) and `source-metadata.region` from it. | `${REDSHIFT_HOST_PORT}` |
| `database` | Required. The single database to extract. | `analytics` |
| `is_serverless` | Set to `true` for Redshift Serverless workgroups or `false` for provisioned clusters. | `false` |
| `platform_instance` | Required. A name of your choice for the deployment. Do not use a host name: choose a name that stays the same when hosts change. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`. It is part of every entry ID, so do not change it after the first import. | `analytics-prod` |
| `schema_pattern` | The schemas to extract and to leave out, as regular expressions on `DATABASE.SCHEMA` (`match_fully_qualified_names: true`). Built-in Redshift schemas (`pg_*`, `information_schema`, `catalog_history`) are skipped defensively by the connector. | Allows `.*` and denies `^[^.]+\.catalog_history$`, `^[^.]+\.information_schema$`, `^[^.]+\.pg_.*$` |
| `table_pattern`, `view_pattern` | The tables and views to extract and to leave out, as regular expressions on `DATABASE.SCHEMA.TABLE` and `DATABASE.SCHEMA.VIEW`. | Allow `.*` and deny nothing |
| `include_tables`, `include_views` | Whether to extract tables and views. | `true`, `true` |

Keep the settings that the template fixes: `patch_custom_properties: false`,
`include_table_lineage: false`, `include_view_lineage: false`,
`include_copy_lineage: false`, `include_unload_lineage: false`,
`include_share_lineage: false`, `include_table_rename_lineage: false`,
`lineage_generate_queries: false`, `include_query_usage_statistics: false`, and
`profiling.enabled`, `classification.enabled`, `include_usage_statistics`,
`extract_ownership`, `convert_urns_to_lowercase`, and
`stateful_ingestion.enabled` set to `false`. With
`patch_custom_properties: true`, the extractor emits JSON Patch records instead
of full `datasetProperties` aspects. With lineage or usage flags enabled, the
extractor reads query history or emits entities and warnings that the connector
does not import. The connector refuses recipes that violate these rules before
connecting.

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

Amazon Redshift adds no flags of its own. For the flags and the exit status,
see [Run the connector](../README.md#run-the-connector) in the README.

## Imported entries

The examples are for the table `web_sales` and the view `v_web_sales_by_item`
in the schema `sales` of the database `analytics`, with
`platform_instance: analytics-prod` and
`host_port: analytics-wg.123456789012.us-east-2.redshift-serverless.amazonaws.com:5439`.

| Amazon Redshift object | Entry type | Entry ID | Fully qualified name |
| :-- | :-- | :-- | :-- |
| Cluster / Workgroup | `database-instance` | `instance/analytics-prod` | `redshift:analytics-wg.us-east-2.5439` |
| Database | `database-database` | `instance/analytics-prod/databases/analytics` | `redshift:analytics-wg.us-east-2.5439.analytics` |
| Schema | `database-schema` | `instance/analytics-prod/databases/analytics/schemas/sales` | `redshift:analytics-wg.us-east-2.5439.analytics.sales` |
| Table / External table | `database-table` | `instance/analytics-prod/databases/analytics/schemas/sales/tables/web_sales` | `redshift:analytics-wg.us-east-2.5439.analytics.sales.web_sales` |
| View / Materialized view | `database-view` | `instance/analytics-prod/databases/analytics/schemas/sales/views/v_web_sales_by_item` | `redshift:analytics-wg.us-east-2.5439.analytics.sales.v_web_sales_by_item` |

If `host_port` uses a custom DNS name, VPC endpoint, or local tunnel that does
not match a standard AWS Redshift endpoint, `fullyQualifiedName` is omitted.

### Native types, properties, and annotations

*   **`source-metadata.system`**: `REDSHIFT` (and `entrySource.system: REDSHIFT`).
*   **`source-metadata.nativeType`**: `WORKGROUP` (Serverless) or `CLUSTER`
    (provisioned), `DATABASE`, `SCHEMA`, `TABLE` or `EXTERNAL_TABLE`, and
    `VIEW` or `MATERIALIZED_VIEW`.
*   **`source-metadata.region`**: AWS region parsed from `host_port` (on the
    instance entry).
*   **`source-metadata.properties`**: Allow-listed `dist_style` (for example
    `KEY`, `EVEN`, `ALL`) and external table `location` (for example
    `s3://...`), plus standard `schema_fields_omitted` and
    `description_omitted_chars` when applicable. View SQL definitions are never
    imported.
*   **`sql-access`**: Attached to every table and view with
    `dialect: Redshift`.
*   **`schema` column annotations**: Distribution and sort key columns carry
    `dist_key: "true"` and `sort_key: "true"` in `field.annotations`.
*   **Column type mapping**: `DATE`, `TIME`, `TIME WITH/WITHOUT TIME ZONE`,
    `TIMESTAMP`, `TIMESTAMP WITH/WITHOUT TIME ZONE`, `TIMETZ`, `TIMESTAMPTZ`,
    and `INTERVAL` map to `DATETIME`; `BINARY VARYING` / `VARBYTE` map to
    `STRING`; `GEOMETRY` and `GEOGRAPHY` map to `GEOSPATIAL`; `SUPER` and
    `HLLSKETCH` map to `OTHER`.
*   **`entrySource.resource`**: Uses project-prefixed hierarchy paths
    `projects/{project}/instances/{platform_instance}[/databases/{db}[/schemas/{schema}[/tables/{table}|/views/{view}]]]`.

## Known limitations

*   **Keys and stored procedures**: The extractor does not emit primary keys,
    foreign keys, or stored procedures for Amazon Redshift. Distribution and
    sort keys are imported as column annotations (`dist_key`, `sort_key`), and
    distribution style is imported in `source-metadata.properties`.
*   **View column comments**: Redshift column comments (`COMMENT ON COLUMN`) on
    materialized views and late-binding views are not emitted by the extractor;
    table and standard view descriptions and column comments are imported.
*   **Materialized view classification without view-definition access**: The
    extractor only emits `viewProperties` (including `materialized: true`) when
    the Redshift user can read the view definition (`view.ddl`). If the user
    lacks visibility into view definitions, materialized views silently classify
    as `VIEW` instead of `MATERIALIZED_VIEW`.
*   **Custom DNS and VPC endpoints**: When `host_port` does not match a
    standard AWS Redshift Provisioned or Serverless hostname, the connector
    cannot determine the AWS region and omits `fullyQualifiedName` and
    `source-metadata.region`.
