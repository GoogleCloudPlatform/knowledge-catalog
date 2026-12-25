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

"""The CockroachDB source profile.

How DataHub's CockroachDB source maps to the database category:

  CockroachDB                  DataHub                      Knowledge Catalog
  cluster                      no entity; the recipe's      instance
                               `platform_instance`
  database                     container, sub-type          database
                               `Database`
  schema                       container, sub-type          schema
                               `Schema`
  table                        dataset, sub-type `Table`    table
  view, materialized view      dataset, sub-type `View`     view

DataHub's CockroachDB source is its PostgreSQL source with SQLAlchemy's
CockroachDB dialect. Its entities have the form that all of DataHub's SQL
sources write, which `sql_common` maps. This module states what is particular
to CockroachDB.

Databases. With `database` set, the extractor reads that one database.
Without it, the extractor connects to `initial_database`, lists the databases
of the cluster except `template0`, `template1` and `rdsadmin`, and reads each
one that `database_pattern` allows. CockroachDB keeps its own metadata in the
database `system`. The profile leaves `system` out, with everything in it.

Schemas. SQLAlchemy lists no schema whose name starts with `pg_`, and the
extractor's default `schema_pattern` denies `information_schema` and
`crdb_internal`. A recipe that sets its own `schema_pattern` replaces that
default. So the profile leaves out the four schemas of CockroachDB's catalog,
which every database has, with everything in them.

Views. The extractor lists materialized views with the views, and nothing in
its output tells them apart: both are views.

Types. The dialect knows a fixed list of type names. It reports every other
type, such as an enum, `GEOMETRY`, `GEOGRAPHY`, `BIT` or `VARBIT`, as `null`,
which maps to OTHER. As in Knowledge Catalog's managed Cloud SQL and AlloyDB
connectors, date and time types map to DATETIME and binary types to STRING:
`DATE`, `TIME`, `TIMESTAMP`, `TIMESTAMPTZ` and `BYTES` by DataHub's type class,
and `INTERVAL`, which DataHub gives the class of an unknown type, by its native
type. `TIMETZ` is the exception: the dialect does not know it, so it arrives as
`null` and maps to OTHER. DataHub gives `JSONB` the class of a record, which
maps to OTHER. An array column has the mode REPEATED and the type class OTHER.

`entrySource.resource` uses project-prefixed hierarchy paths via
`resource_with_project = True`, taking `{project}` from `--entry-group`:
`projects/{project}/instances/{key}`, then `databases/{db}`, `schemas/{s}`
and `tables/{t}` or `views/{v}`, as far down as the entry's level.
"""

from collections.abc import Mapping, Sequence
import types
from typing import Any

from kc_connector.categories import database
from kc_connector.core import model
from kc_connector.profiles import sql_common

_RULES = sql_common.Rules(
    dialect="CockroachDB",
    container_kinds=types.MappingProxyType({
        "Database": sql_common.DATABASE_KIND,
        "Schema": sql_common.SCHEMA_KIND,
    }),
    # Binary columns (`BYTES`, also named `BYTEA`) map to STRING, as in
    # Knowledge Catalog's managed Cloud SQL and AlloyDB connectors.
    metadata_types=types.MappingProxyType({"BytesType": "STRING"}),
    # DataHub gives `INTERVAL` the type class of an unknown type; the other
    # date and time types get DATETIME from their type class.
    native_metadata_types=types.MappingProxyType({"INTERVAL": "DATETIME"}),
    system_containers=types.MappingProxyType({
        database.DATABASE: frozenset({"system"}),
        database.SCHEMA: frozenset({
            "crdb_internal",
            "information_schema",
            "pg_catalog",
            "pg_extension",
        }),
    }),
    keys=True,
)


class CockroachDbProfile(model.Profile):
  """DataHub's `cockroachdb` source."""

  source_type = "cockroachdb"
  platform = "cockroachdb"
  category = database.MAPPING
  levels = (
      database.INSTANCE,
      database.DATABASE,
      database.SCHEMA,
      database.TABLE,
      database.VIEW,
  )
  # Upper case, like the systems of the managed connectors (`DATABRICKS`).
  entry_source_system = "COCKROACHDB"
  properties_system = "COCKROACHDB"
  fqn_system = "cockroachdb"
  key_setting = "platform_instance"
  # The connection settings (`host_port`, `username`, `password`,
  # `sqlalchemy_uri` and `options`) are in neither list: the core replaces
  # their values in DataHub's text.
  recipe_settings = ("platform_instance",)
  # DataHub quotes `env` in every dataset URN of its messages, and the name of
  # a database in the names of its tables and views and when it cannot
  # connect to the database. None of them is a secret. The profile does not
  # read them.
  printable_settings = ("env", "database", "initial_database")
  recipe_rules = sql_common.RECIPE_RULES + (
      # The extractor's default is true.
      model.RecipeRule(
          setting="include_stored_procedures",
          allowed=(False,),
          required=True,
          reason=(
              "the connector imports no stored procedures; the extractor"
              " writes each one with its code as a job, for which the"
              " database category has no level"
          ),
      ),
      model.RecipeRule(
          setting="include_query_lineage",
          allowed=(False,),
          required=False,
          reason="the connector imports no lineage and no usage statistics",
      ),
      model.RecipeRule(
          setting="include_usage_statistics",
          allowed=(False,),
          required=False,
          reason="the connector imports no lineage and no usage statistics",
      ),
      # The extractor's default is true.
      model.RecipeRule(
          setting="include_views",
          allowed=(True,),
          required=False,
          reason=(
              "the extractor lists a view among the tables too, so without"
              " its pass over the views it writes every view as a table"
          ),
      ),
  )
  # Every warning of the extractor for this source says that something was
  # not read: a table or view, its columns, or the materialized views of a
  # schema.
  normal_warnings = ()
  aspects_read = sql_common.ASPECTS_READ
  resource_with_project = True

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    return model.SourceObject(
        level=database.INSTANCE,
        name=key,
        native_type="CLUSTER",
        properties={},
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    return sql_common.convert(entities, _RULES)
