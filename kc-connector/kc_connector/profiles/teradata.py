# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""The Teradata source profile.

How DataHub's Teradata source maps to the database category:

  Teradata                     DataHub                      Knowledge Catalog
  system                       no entity; the recipe's      instance
                               `platform_instance`
  database                     container, sub-type          database
                               `Database`
  table                        dataset, sub-type `Table`    table
  view                         dataset, sub-type `View`     view

Teradata is a two-tier database with no schema level between a database and its
tables and views. `sql_common` maps the entities; this module states what is
specific to Teradata.

The databases that Teradata keeps for itself are left out with everything in
them, whatever the recipe's `database_pattern` says.

A table's schema has its primary key and its foreign keys, as `sql_common`
reads them. DataHub writes nothing for primary or secondary indexes, table
partitions, macros, stored procedures, or user-defined types, so none of them
is imported.

`entrySource.resource` uses project-prefixed hierarchy paths via
`resource_with_project = True`, taking `{project}` from `--entry-group`:
`projects/{project}/instances/{key}[/databases/{db}[/tables/{t}|/views/{v}]]`.
"""

from collections.abc import Mapping, Sequence
import types
from typing import Any

from kc_connector.categories import database
from kc_connector.core import model
from kc_connector.profiles import sql_common

# System databases of Teradata Vantage / Teradata Database. Teradata matches
# database names without regard to case, so both canonical casing and upper/
# lower variants for DBC are listed.
_SYSTEM_DATABASES = frozenset({
    "All",
    "Crashdumps",
    "DBC",
    "Default",
    "dbc",
    "DemoNow_Monitor",
    "EXTUSER",
    "External_AP",
    "GLOBAL_FUNCTIONS",
    "LockLogShredder",
    "PUBLIC",
    "SQLJ",
    "SYSBAR",
    "SysBar",
    "SYSJDBC",
    "SYSLIB",
    "SYSSPATIAL",
    "SYSUDTLIB",
    "SYSUIF",
    "SysAdmin",
    "Sys_Calendar",
    "SystemFe",
    "TDBCMgmt",
    "TDMaps",
    "TDPUSER",
    "TDQCD",
    "TDStats",
    "TD_ANALYTICS_DB",
    "TD_MLDB",
    "TD_OTFDB",
    "TD_SERVER_DB",
    "TD_SYSAI",
    "TD_SYSDEBUG",
    "TD_SYSFNLIB",
    "TD_SYSGPL",
    "TD_SYSXML",
    "TD_VAL",
    "TDaaS_BAR",
    "TDaaS_DB",
    "TDaaS_Maint",
    "TDaaS_Monitor",
    "TDaaS_Support",
    "TDaaS_TDBCMgmt1",
    "TDaaS_TDBCMgmt2",
    "console",
    "dbcmngr",
    "mldb",
    "tapidb",
    "tdwm",
})

_RULES = sql_common.Rules(
    dialect="Teradata",
    container_kinds=types.MappingProxyType(
        {"Database": sql_common.DATABASE_KIND}
    ),
    native_metadata_types=types.MappingProxyType({
        # DataHub gives TIME, TIMESTAMP, INTERVAL, and PERIOD one type class
        # (`TimeType`). Tell them apart by their native SQL type.
        "TIMESTAMP": "TIMESTAMP",
        # A duration is neither a date nor a point in time.
        "INTERVAL": "OTHER",
        # Teradata PERIOD(DATE | TIME | TIMESTAMP) represents a range of points
        # in time.
        "PERIOD": "RANGE",
        # DataHub registers Teradata JSON, XML, and spatial types as
        # `BytesType`. Map each to its Knowledge Catalog type class.
        "JSON": "STRUCT",
        "XML": "STRING",
        "ST_GEOMETRY": "GEOSPATIAL",
        "GEOMETRY": "GEOSPATIAL",
        "MBR": "GEOSPATIAL",
        "MBB": "GEOSPATIAL",
    }),
    system_containers=types.MappingProxyType(
        {database.DATABASE: _SYSTEM_DATABASES}
    ),
    keys=True,
)


class TeradataProfile(model.Profile):
  """DataHub's `teradata` source."""

  source_type = "teradata"
  platform = "teradata"
  category = database.MAPPING
  # No schema level: a table or a view is in a database.
  levels = (
      database.INSTANCE,
      database.DATABASE,
      database.TABLE,
      database.VIEW,
  )
  # Upper case, like the systems of the managed connectors (`DATABRICKS`).
  entry_source_system = "TERADATA"
  properties_system = "TERADATA"
  # The system of Knowledge Catalog's names for Teradata:
  # `teradata:{instance}.{database}.{table or view}`, without a subtype.
  fqn_system = "teradata"
  key_setting = "platform_instance"
  recipe_settings = ("platform_instance",)
  # DataHub quotes `env` in every dataset URN of its messages. It is one of
  # DataHub's fixed environment names, not a secret. The profile does not read
  # it, and nothing of it is written to an entry.
  printable_settings = ("env",)
  recipe_rules = (
      *sql_common.RECIPE_RULES,
      model.RecipeRule(
          setting="include_view_column_lineage",
          allowed=(False,),
          required=False,
          reason="the connector imports no column-level lineage",
      ),
      model.RecipeRule(
          setting="include_table_lineage",
          allowed=(False,),
          required=False,
          reason=(
              "the connector imports no lineage, and with it on the extractor"
              " reads the DBQL query log"
          ),
      ),
      model.RecipeRule(
          setting="include_historical_lineage",
          allowed=(False,),
          required=False,
          reason="the connector imports no lineage",
      ),
      model.RecipeRule(
          setting="include_usage_statistics",
          allowed=(False,),
          required=False,
          reason=(
              "the connector imports no usage statistics and no lineage, and"
              " with it on the extractor reads the DBQL query log and writes"
              " queries, which the connector cannot map"
          ),
      ),
      model.RecipeRule(
          setting="extract_ownership",
          allowed=(False,),
          required=False,
          reason="ownership aspects are not imported to Knowledge Catalog",
      ),
  )
  # The extractor reports no warning on healthy tables and views. A view whose
  # columns cannot be reflected gives `View processing error`, and a table that
  # cannot be processed gives `Error processing table`; both stop the run.
  normal_warnings = ()
  aspects_read = sql_common.ASPECTS_READ
  resource_with_project = True

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    return model.SourceObject(
        level=database.INSTANCE,
        name=key,
        native_type="SERVER",
        properties={},
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    return sql_common.convert(entities, _RULES)
