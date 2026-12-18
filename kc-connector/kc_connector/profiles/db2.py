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

"""The IBM Db2 source profile.

How DataHub's IBM Db2 source maps to the database category:

  IBM Db2                      DataHub                      Knowledge Catalog
  server                       no entity; the recipe's      instance
                               `platform_instance`
  database                     container, sub-type          database
                               `Database`
  schema                       container, sub-type          schema
                               `Schema`
  table                        dataset, sub-type `Table`    table
  view                         dataset, sub-type `View`     view

Each recipe extracts one database, whose name the extractor upper-cases. Every
table and view sits under its schema, carries a `schema` aspect from SQLAlchemy
and `ibm_db_sa`, and carries a `sql-access` aspect with `dialect` set to
`IBM Db2`. System schemas are skipped defensively even if the recipe omits
`schema_pattern.deny`.

Types follow Knowledge Catalog's managed Cloud SQL and AlloyDB connectors: every
date and time type (`DATE`, `TIME`, `TIMESTAMP`, `TIMESTAMP(p)`) maps to
`DATETIME`, and binary `BLOB` maps to `STRING`. A table's schema includes its
primary key and its foreign keys (`keys=True`).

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

# Built-in Db2 schemas excluded even when `schema_pattern.deny` is cleared.
# `ibm_db_sa` filters `SYS%` in SQL on LUW and z/OS (and `Q%` on IBM i), and
# `NULLID` plus `SQLJ` still return from `SYSCAT.SCHEMATA`.
_SYSTEM_SCHEMAS = frozenset({
    "NULLID",
    "SQLJ",
    "SYSCAT",
    "SYSFUN",
    "SYSIBM",
    "SYSIBMADM",
    "SYSIBMINTERNAL",
    "SYSIBMTS",
    "SYSPROC",
    "SYSPUBLIC",
    "SYSSTAT",
    "SYSTOOLS",
    "QSYS2",
})

_RULES = sql_common.Rules(
    dialect="IBM Db2",
    container_kinds=types.MappingProxyType({
        "Database": sql_common.DATABASE_KIND,
        "Schema": sql_common.SCHEMA_KIND,
    }),
    # Binary columns (`BLOB`) map to STRING, matching Knowledge Catalog's
    # managed Cloud SQL and AlloyDB connectors. Date and time types (`DATE`,
    # `TIME`, `TIMESTAMP`) map to DATETIME through `DEFAULT_METADATA_TYPES`.
    metadata_types=types.MappingProxyType({"BytesType": "STRING"}),
    system_containers=types.MappingProxyType(
        {database.SCHEMA: _SYSTEM_SCHEMAS}
    ),
    keys=True,
)


class Db2Profile(model.Profile):
  """DataHub's `db2` source."""

  source_type = "db2"
  platform = "db2"
  category = database.MAPPING
  levels = (
      database.INSTANCE,
      database.DATABASE,
      database.SCHEMA,
      database.TABLE,
      database.VIEW,
  )
  # Upper case, matching managed connectors and sibling database profiles.
  entry_source_system = "IBM_DB2"
  properties_system = "IBM_DB2"
  fqn_system = "db2"
  key_setting = "platform_instance"
  # Connection settings (`host_port`, `username`, `password`, `uri_args`,
  # `sqlalchemy_uri`, `options`) stay out of both lists so redaction masks them.
  recipe_settings = ("platform_instance",)
  printable_settings = ("env", "scheme", "database")
  recipe_rules = (
      *sql_common.RECIPE_RULES,
      model.RecipeRule(
          setting="include_stored_procedures",
          allowed=(False,),
          required=True,
          reason=(
              "the connector imports no stored procedures, and the extractor"
              " emits them as flow and job entities unless switched off"
          ),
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
  # Unmapped column types log at INFO in acryl-datahub 1.7.0.17, not WARN.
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
