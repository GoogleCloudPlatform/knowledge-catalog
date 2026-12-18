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

"""The MariaDB source profile.

How DataHub's MariaDB source maps to the database category:

  MariaDB                      DataHub                      Knowledge Catalog
  server                       no entity; the recipe's      instance
                               `platform_instance`
  database                     container, sub-type          database
                               `Database`
  table                        dataset, sub-type `Table`    table
  view                         dataset, sub-type `View`     view

MariaDB has no schemas: a table or a view is in a database. `sql_common`
maps the entities; this module states what is specific to MariaDB.

DataHub extracts every database that the account can list, and it writes
stored procedures as jobs and parses the definition of every view for lineage
unless the recipe switches them off. The recipe must switch both off. The
system databases `information_schema`, `mysql`, `performance_schema` and
`sys` are not imported: the recipe template leaves them out of the
extraction, and the profile leaves them out by a rule when a recipe does not.

DataHub reports a column's type as SQLAlchemy's MySQL dialect reads it from
MariaDB, for example `TINYINT(1)` for a `BOOLEAN` and `LONGTEXT` for a
`JSON` column, which MariaDB stores so. The type classes are as in Knowledge
Catalog's managed Cloud SQL and AlloyDB connectors. Every date and time type
maps to DATETIME: `DATE`, `TIME`, `DATETIME` and `TIMESTAMP` by their type
class, and `YEAR`, to which DataHub gives no type class, by its native type.
The binary types (`BINARY`, `VARBINARY` and the `BLOB` types) map to STRING,
and `BIT`, to which DataHub gives the binary type class, maps to NUMBER by its
native type.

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

# The databases that a MariaDB server keeps for itself.
_SYSTEM_DATABASES = frozenset({
    "information_schema",
    "mysql",
    "performance_schema",
    "sys",
})

_RULES = sql_common.Rules(
    dialect="MariaDB",
    container_kinds=types.MappingProxyType(
        {"Database": sql_common.DATABASE_KIND}
    ),
    # As in Knowledge Catalog's managed Cloud SQL and AlloyDB connectors: the
    # binary types are text.
    metadata_types=types.MappingProxyType({"BytesType": "STRING"}),
    # As in those connectors: `YEAR`, to which DataHub gives no type class, is
    # a date and time type, and `BIT`, to which DataHub gives the binary type
    # class, is a number.
    native_metadata_types=types.MappingProxyType(
        {"YEAR": "DATETIME", "BIT": "NUMBER"}
    ),
    system_containers=types.MappingProxyType(
        {database.DATABASE: _SYSTEM_DATABASES}
    ),
    keys=True,
)


class MariaDbProfile(model.Profile):
  """DataHub's `mariadb` source."""

  source_type = "mariadb"
  platform = "mariadb"
  category = database.MAPPING
  levels = (database.INSTANCE, database.DATABASE, database.TABLE, database.VIEW)
  # Upper case, like the systems of the managed connectors (`DATABRICKS`).
  entry_source_system = "MARIADB"
  properties_system = "MARIADB"
  # The system of Knowledge Catalog's names for MariaDB:
  # `mariadb:{instance}.{database}.{table or view}`, without a subtype.
  fqn_system = "mariadb"
  key_setting = "platform_instance"
  # The connection settings (`host_port`, `username`, `password`, `options`
  # and `sqlalchemy_uri`) are in neither list: the core replaces their values
  # in DataHub's text.
  recipe_settings = ("platform_instance",)
  # DataHub quotes `env` in every dataset URN of its messages. It is one of
  # DataHub's fixed environment names, not a secret. The profile does not read
  # it, and nothing of it is written to an entry.
  printable_settings = ("env",)
  recipe_rules = sql_common.RECIPE_RULES + (
      model.RecipeRule(
          setting="include_stored_procedures",
          allowed=(False,),
          required=True,
          reason=(
              "the connector imports no stored procedures, and with it on the"
              " extractor writes them as jobs, which the connector cannot map"
          ),
      ),
      model.RecipeRule(
          setting="include_usage_statistics",
          allowed=(False,),
          required=False,
          reason="usage statistics read the query history of the server",
      ),
  )
  # Every warning of DataHub's MariaDB source says that it left out a table, a
  # view or the columns of one, or that it could not read something that the
  # recipe switches off.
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
