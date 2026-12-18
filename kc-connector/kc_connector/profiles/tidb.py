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

"""The TiDB source profile.

How DataHub's TiDB source maps to the database category:

  TiDB                         DataHub                      Knowledge Catalog
  server                       no entity; the recipe's      instance
                               `platform_instance`
  database                     container, sub-type          database
                               `Database`
  table                        dataset, sub-type `Table`    table
  view                         dataset, sub-type `View`     view

TiDB speaks the MySQL protocol, and DataHub's TiDB source is its MySQL source
with another port. Like MySQL, TiDB has no schema level between a database and
its tables and views. `sql_common` maps the entities; this module states what
is specific to TiDB.

The databases that TiDB keeps for itself are left out with everything in
them, whatever the recipe's `database_pattern` says: a user that can log in
can read `INFORMATION_SCHEMA`, so the extractor lists it by default.

A table's schema has its primary key and its foreign keys, as `sql_common`
reads them. DataHub writes nothing for a sequence, an index, a unique key or
a partition, so none of them is imported.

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

# The databases of TiDB itself. TiDB lists the first three in upper case and
# matches a database name without regard to case, so no database of a user
# can have one of these names in another case.
_SYSTEM_DATABASES = frozenset({
    "INFORMATION_SCHEMA",
    "METRICS_SCHEMA",
    "PERFORMANCE_SCHEMA",
    "information_schema",
    "metrics_schema",
    "performance_schema",
    "mysql",
    "sys",
})

_RULES = sql_common.Rules(
    dialect="TiDB",
    container_kinds=types.MappingProxyType(
        {"Database": sql_common.DATABASE_KIND}
    ),
    native_metadata_types=types.MappingProxyType({
        # DataHub gives `TIME`, `DATETIME` and `TIMESTAMP` one type class. Only
        # a `TIMESTAMP` is a point in time: TiDB stores it in UTC.
        "TIMESTAMP": "TIMESTAMP",
        # DataHub does not know SQLAlchemy's `YEAR` and gives it no type class.
        "YEAR": "NUMBER",
        # A JSON document. DataHub reports no fields below the column, so the
        # field has none.
        "JSON": "STRUCT",
    }),
    system_containers=types.MappingProxyType(
        {database.DATABASE: _SYSTEM_DATABASES}
    ),
    keys=True,
)


class TidbProfile(model.Profile):
  """DataHub's `tidb` source."""

  source_type = "tidb"
  platform = "tidb"
  category = database.MAPPING
  # No schema level: a table or a view is in a database.
  levels = (
      database.INSTANCE,
      database.DATABASE,
      database.TABLE,
      database.VIEW,
  )
  # Upper case, like the systems of the managed connectors (`DATABRICKS`).
  entry_source_system = "TIDB"
  properties_system = "TIDB"
  fqn_system = "tidb"
  key_setting = "platform_instance"
  recipe_settings = ("platform_instance",)
  # DataHub quotes `env` in every dataset URN of its messages. It is one of
  # DataHub's fixed environment names, not a secret. The profile does not read
  # it, and nothing of it is written to an entry.
  printable_settings = ("env",)
  recipe_rules = (
      *sql_common.RECIPE_RULES,
      model.RecipeRule(
          setting="include_usage_statistics",
          allowed=(False,),
          required=False,
          reason=(
              "the connector imports no usage statistics and no lineage, and"
              " with it on the extractor reads the query history and writes"
              " queries, which the connector cannot map"
          ),
      ),
      model.RecipeRule(
          setting="include_stored_procedures",
          allowed=(False,),
          required=False,
          reason="TiDB has no stored procedures",
      ),
  )
  # The extractor was seen to report no warning for TiDB. A view whose columns
  # it cannot read gives the warning `Unable to get schema for a view`; it
  # stops the run, as such a view has no schema.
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
