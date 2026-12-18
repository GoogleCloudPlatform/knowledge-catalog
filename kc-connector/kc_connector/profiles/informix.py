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

"""The Informix source profile.

How DataHub's Informix source maps to the database category:

  Informix                     DataHub                      Knowledge Catalog
  server                       no entity; the recipe's      instance
                               `platform_instance`
  database                     container, sub-type          database
                               `Database`
  owner (`systables.owner`)    container, sub-type          schema
                               `Schema`
  table (`tabtype = 'T'`)      dataset, sub-type `Table`    table
  view (`tabtype = 'V'`)       dataset, sub-type `View`     view

Informix's entities have the form that all of DataHub's SQL sources write,
which `sql_common` maps. This module states what is particular to Informix.

Databases and schemas. One recipe extracts one database (`database` is required
by the extractor). Informix filters system catalog objects (`tabid < 100`) and
non-table/view objects in its SQL query, so no system container filter is needed
here. Each owner (`systables.owner`) that has at least one selected table or
view is emitted as a `Schema` container.

Keys. The extractor cannot guarantee how the columns of a composite foreign key
pair up, and warns about each such key. The profile accepts that warning and
leaves out every foreign key with more than one column
(`max_foreign_key_columns=1`), which then counts in `foreign_keys_omitted`.

Types. Informix `DATETIME` and `INTERVAL` both arrive with DataHub's `TimeType`,
and `DATE` arrives with `DateType`; all three map to `DATETIME`. Binary columns
(`BYTE`, `BLOB`) arrive with `BytesType` and map to `STRING`, matching
Knowledge Catalog's managed relational connectors, MariaDB, and CockroachDB.
Collection types (`SET`, `MULTISET`, `LIST`) and named `ROW` types arrive as
`RecordType` without nested fields, and opaque/UDT types (`JSON`, `BSON`,
`UNKNOWN(code)`) arrive as `NullType`; both fall through to `OTHER` with the
Informix native type kept in `dataType`.

`entrySource.resource` uses project-prefixed hierarchy paths via
`resource_with_project = True`, taking `{project}` from `--entry-group`:
`projects/{project}/instances/{key}[/databases/{db}[/schemas/{owner}[/tables/{t}|/views/{v}]]]`.
"""

from collections.abc import Mapping, Sequence
import types
from typing import Any

from kc_connector.categories import database
from kc_connector.core import model
from kc_connector.profiles import sql_common

_RULES = sql_common.Rules(
    dialect="Informix",
    container_kinds=types.MappingProxyType({
        "Database": sql_common.DATABASE_KIND,
        "Schema": sql_common.SCHEMA_KIND,
    }),
    # Binary columns (`BYTE`, `BLOB`) map to STRING, matching Knowledge
    # Catalog's managed relational connectors and MariaDB/CockroachDB.
    metadata_types=types.MappingProxyType({"BytesType": "STRING"}),
    keys=True,
    max_foreign_key_columns=1,
)


class InformixProfile(model.Profile):
  """DataHub's `informix` source."""

  source_type = "informix"
  platform = "informix"
  category = database.MAPPING
  levels = (
      database.INSTANCE,
      database.DATABASE,
      database.SCHEMA,
      database.TABLE,
      database.VIEW,
  )
  entry_source_system = "INFORMIX"
  properties_system = "INFORMIX"
  fqn_system = "informix"
  key_setting = "platform_instance"
  # Connection and local-path settings (`host_port`, `server`, `username`,
  # `password`, `extra_props`, `driver_jar_paths`, `driver_cache_dir`) are in
  # neither list, so the core replaces their values in extractor messages.
  recipe_settings = ("platform_instance",)
  # DataHub quotes `env` and `database` in dataset URNs and messages. Neither
  # is a secret (`database` is imported as a Knowledge Catalog entry name).
  printable_settings = ("env", "database")
  recipe_rules = sql_common.RECIPE_RULES + (
      model.RecipeRule(
          setting="include_tables",
          allowed=(True, False),
          required=False,
          reason="choose whether to extract base tables",
      ),
      model.RecipeRule(
          setting="include_views",
          allowed=(True, False),
          required=False,
          reason="choose whether to extract views",
      ),
      model.RecipeRule(
          setting="include_foreign_keys",
          allowed=(True, False),
          required=False,
          reason="choose whether to extract foreign keys",
      ),
      # These two flags default to true in DataHub's Informix source, so each
      # must be set explicitly to false to avoid unmapped aspects and warnings.
      model.RecipeRule(
          setting="include_row_counts",
          allowed=(False,),
          required=True,
          reason="the connector does not import row counts",
      ),
      model.RecipeRule(
          setting="include_ownership",
          allowed=(False,),
          required=True,
          reason="the connector does not import owners",
      ),
      model.RecipeRule(
          setting="accept_ibm_jdbc_license",
          allowed=(True, False),
          required=False,
          reason="choose whether to download the IBM Informix JDBC driver",
      ),
  )
  normal_warnings = (
      model.WarningRule(
          title="Unmapped Informix column type",
          message="Column type has no DataHub mapping; using NullType.",
          meaning=(
              "a column has an opaque, user-defined, or unrecognized Informix"
              " type; the column is imported with metadataType OTHER and its"
              " Informix dataType kept"
          ),
      ),
      model.WarningRule(
          title="Composite foreign key columns may be misaligned",
          message=(
              "Informix's catalog does not guarantee child/parent column"
              " pairing order for composite keys; columns are paired"
              " best-effort."
          ),
          meaning=(
              "a foreign key has more than one column, which the extractor"
              " may pair wrongly; the key is left out and counted in"
              " foreign_keys_omitted"
          ),
      ),
  )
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
