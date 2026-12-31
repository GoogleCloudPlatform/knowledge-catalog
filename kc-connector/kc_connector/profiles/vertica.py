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

"""The Vertica source profile.

How DataHub's Vertica source maps to the database category:

  Vertica                      DataHub                      Knowledge Catalog
  cluster / server             no entity; the recipe's      instance
                               `platform_instance`
  database                     container, sub-type          database
                               `Database`
  schema                       container, sub-type          schema
                               `Schema`
  table                        dataset, sub-type `Table`    table
  view                         dataset, sub-type `View`     view

Each recipe extracts one Vertica database. Every table and view sits under its
schema, carries a `schema` aspect from SQLAlchemy and
`sqlalchemy-vertica-python`, and carries a `sql-access` aspect with `dialect`
set to `Vertica`. Built-in Vertica system schemas (`v_catalog`, `v_func`,
`v_internal`, `v_monitor`, `v_temp_schema`, `v_txtindex`) are skipped
defensively even if the recipe omits `schema_pattern.deny`.

Types follow Knowledge Catalog's managed Cloud SQL and AlloyDB connectors:
every date, time, timestamp, and interval type maps to `DATETIME`, and binary
types (`BINARY`, `VARBINARY`, `LONG VARBINARY`, `BYTEA`, `RAW`) map to
`STRING`. A table's schema includes its primary key (`keys=True`; the upstream
SQLAlchemy dialect does not currently reflect foreign keys).

`entrySource.resource` uses project-prefixed hierarchy paths via
`resource_with_project = True`, taking `{project}` from `--entry-group`:
`projects/{project}/instances/{key}[/databases/{db}[/schemas/{s}[/tables/{t}|/views/{v}]]]`.
"""

from collections.abc import Mapping, Sequence
import types
from typing import Any

from kc_connector.categories import database
from kc_connector.core import model
from kc_connector.profiles import sql_common

# Built-in Vertica system schemas excluded even when `schema_pattern.deny` is
# cleared. `public` is a user-writable default schema and is not excluded.
_SYSTEM_SCHEMAS = frozenset({
    "v_catalog",
    "v_func",
    "v_internal",
    "v_monitor",
    "v_temp_schema",
    "v_txtindex",
})

_RULES = sql_common.Rules(
    dialect="Vertica",
    container_kinds=types.MappingProxyType({
        "Database": sql_common.DATABASE_KIND,
        "Schema": sql_common.SCHEMA_KIND,
    }),
    # Binary columns (`BINARY`, `VARBINARY`, `LONG VARBINARY`, `BYTEA`, `RAW`)
    # map to STRING, matching Knowledge Catalog's managed Cloud SQL and AlloyDB
    # connectors and sibling database profiles. Date and time types map to
    # DATETIME through `DEFAULT_METADATA_TYPES`, and `INTERVAL` (which
    # DataHub's SQLAlchemy base reports as `NullType`) maps via
    # `native_metadata_types`.
    metadata_types=types.MappingProxyType({"BytesType": "STRING"}),
    native_metadata_types=types.MappingProxyType({"INTERVAL": "DATETIME"}),
    system_containers=types.MappingProxyType(
        {database.SCHEMA: _SYSTEM_SCHEMAS}
    ),
    keys=True,
)


class VerticaProfile(model.Profile):
  """DataHub's `vertica` source."""

  source_type = "vertica"
  platform = "vertica"
  category = database.MAPPING
  levels = (
      database.INSTANCE,
      database.DATABASE,
      database.SCHEMA,
      database.TABLE,
      database.VIEW,
  )
  # Upper case, matching managed connectors and sibling database profiles.
  entry_source_system = "VERTICA"
  properties_system = "VERTICA"
  fqn_system = "vertica"
  key_setting = "platform_instance"
  # Connection settings (`host_port`, `username`, `password`, `uri_args`,
  # `sqlalchemy_uri`, `options`) stay out of both lists so redaction masks them.
  recipe_settings = ("platform_instance",)
  printable_settings = ("env", "scheme", "database")
  recipe_rules = (
      *sql_common.RECIPE_RULES,
      model.RecipeRule(
          setting="include_projections",
          allowed=(False,),
          required=True,
          reason=(
              "the connector imports no projections, and the extractor emits"
              " them as datasets with the Projections sub-type unless switched"
              " off"
          ),
      ),
      model.RecipeRule(
          setting="include_models",
          allowed=(False,),
          required=True,
          reason=(
              "the connector imports no ML models, and the extractor emits"
              " them as datasets with the ML Models sub-type unless switched"
              " off"
          ),
      ),
      model.RecipeRule(
          setting="include_projection_lineage",
          allowed=(False,),
          required=True,
          reason="the connector imports no projection lineage",
      ),
      model.RecipeRule(
          setting="include_view_column_lineage",
          allowed=(False,),
          required=False,
          reason="the connector imports no view column lineage",
      ),
      model.RecipeRule(
          setting="include_tables",
          allowed=(True, False),
          required=False,
          reason="include_tables must be a boolean",
      ),
      model.RecipeRule(
          setting="include_views",
          allowed=(True, False),
          required=False,
          reason="include_views must be a boolean",
      ),
  )
  # Every extractor warning stops the run so partial output never deletes data.
  normal_warnings = ()
  aspects_read = sql_common.ASPECTS_READ
  resource_with_project = True

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    del settings
    return model.SourceObject(
        level=database.INSTANCE,
        name=key,
        native_type="SERVER",
        properties={},
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    del settings
    return sql_common.convert(entities, _RULES)
