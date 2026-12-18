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

"""The TimescaleDB source profile.

How DataHub's TimescaleDB source maps to the database category:

  TimescaleDB                  DataHub                      Knowledge Catalog
  server                       no entity; the recipe's      instance
                               `platform_instance`
  database                     container, sub-type          database
                               `Database`
  schema                       container, sub-type          schema
                               `Schema`
  table                        dataset, sub-type `Table`    table
  hypertable                   dataset, sub-types           table, native type
                               `Hypertable` and `Table`     `HYPERTABLE`
  view, materialized view      dataset, sub-type `View`     view
  continuous aggregate         dataset, sub-types           view, native type
                               `Continuous Aggregate`       `CONTINUOUS_`
                               and `View`                   `AGGREGATE`

TimescaleDB is an extension of PostgreSQL, and DataHub's TimescaleDB source is
its PostgreSQL source with what the views of the `timescaledb_information`
schema say about hypertables and continuous aggregates. `sql_common` maps the
entities; this module states what is specific to TimescaleDB:

  * A hypertable and a continuous aggregate have two sub-types. They are
    mapped as the table or the view that they also are, with a native type of
    their own and with the properties that TimescaleDB keeps for them.
  * The schemas that TimescaleDB and PostgreSQL keep for themselves are left
    out with everything in them, whatever the recipe's `schema_pattern` says:
    the extractor lists them by default, and `_timescaledb_internal` holds
    one table for every chunk of every hypertable.
  * A run reads one database. DataHub looks for the TimescaleDB extension once
    in a run, in the first database that it reads, and takes the answer for
    every other database. If the first database is without the extension,
    the hypertables and continuous aggregates of the others come out as plain
    tables and views, without a warning. More than one database in the output
    is therefore a problem.

DataHub writes no entity for a function, a trigger, an index, a sequence, a
chunk or a constraint, so none of them is imported. Stored procedures,
background jobs and tags are entities of other types; the recipe must switch
them off.

`entrySource.resource` uses project-prefixed hierarchy paths via
`resource_with_project = True`, taking `{project}` from `--entry-group`:
`projects/{project}/instances/{key}[/databases/{db}[/schemas/{s}[/tables/{t}|/views/{v}]]]`.
"""

from collections.abc import Mapping, Sequence
import dataclasses
import re
import types
from typing import Any

from kc_connector.categories import database
from kc_connector.core import model
from kc_connector.profiles import sql_common

_DATASET = "dataset"
_CONTAINER = "container"
_DATABASE_SUB_TYPES = ["Database"]

HYPERTABLE = "HYPERTABLE"
CONTINUOUS_AGGREGATE = "CONTINUOUS_AGGREGATE"

# The two sub-types that DataHub gives to a hypertable and to a continuous
# aggregate, in its order -> (the one sub-type that `sql_common` maps, the
# native type).
_TIMESCALEDB_KINDS: Mapping[tuple[str, ...], tuple[str, str]] = (
    types.MappingProxyType({
        ("Hypertable", "Table"): ("Table", HYPERTABLE),
        ("Continuous Aggregate", "View"): ("View", CONTINUOUS_AGGREGATE),
    })
)

# The schemas of TimescaleDB and of PostgreSQL themselves. PostgreSQL matches
# the name of a schema in the same case, and a user cannot create a schema
# whose name starts with `pg_`.
_SYSTEM_SCHEMAS = frozenset({
    "_timescaledb_cache",
    "_timescaledb_catalog",
    "_timescaledb_config",
    "_timescaledb_debug",
    "_timescaledb_functions",
    "_timescaledb_internal",
    "information_schema",
    "pg_catalog",
    "pg_toast",
    "timescaledb_experimental",
    "timescaledb_information",
    "toolkit_experimental",
})

_RULES = sql_common.Rules(
    dialect="TimescaleDB",
    container_kinds=types.MappingProxyType({
        "Database": sql_common.DATABASE_KIND,
        "Schema": sql_common.SCHEMA_KIND,
    }),
    native_metadata_types=types.MappingProxyType({
        # DataHub gives `TIME`, `TIMESTAMP` and `INTERVAL` one type class.
        # `TIMESTAMP WITH TIME ZONE` and `TIMESTAMP WITHOUT TIME ZONE` are
        # timestamps; a `TIME` stays with the dates and times.
        "TIMESTAMP": "TIMESTAMP",
        # A length of time is neither a date nor a point in time.
        "INTERVAL": "OTHER",
    }),
    system_containers=types.MappingProxyType(
        {database.SCHEMA: _SYSTEM_SCHEMAS}
    ),
    keys=True,
)

# What DataHub names a fact of a hypertable -> the property. The names on the
# right are those of the columns of `timescaledb_information.hypertables` and
# of the configuration of the retention policy.
_HYPERTABLE_PROPERTIES: Mapping[str, str] = types.MappingProxyType({
    "num_dimensions": "num_dimensions",
    "compression_enabled": "compression_enabled",
    "retention_period": "retention_drop_after",
})
# `dimension_0_column` -> `dimension_0_column_name`: the right-hand names are
# the columns of `timescaledb_information.dimensions`.
_DIMENSION_RE = re.compile(r"dimension_(0|[1-9][0-9]*)_(column|type|interval)")
_DIMENSION_FACTS: Mapping[str, str] = types.MappingProxyType({
    "column": "column_name",
    "type": "column_type",
    "interval": "time_interval",
})
# What DataHub names a fact of a continuous aggregate -> the property. The
# names on the right are those of the columns of
# `timescaledb_information.continuous_aggregates` and of the refresh policy.
_CONTINUOUS_AGGREGATE_PROPERTIES: Mapping[str, str] = types.MappingProxyType({
    "materialized_only": "materialized_only",
    "compression_enabled": "compression_enabled",
    "source_hypertable": "source_hypertable",
    "refresh_interval": "refresh_schedule_interval",
    "refresh_start_offset": "refresh_start_offset",
    "refresh_end_offset": "refresh_end_offset",
})
# The properties that are truth values. DataHub writes a truth value of
# TimescaleDB as Python does.
_TRUTH_PROPERTIES = frozenset({"compression_enabled", "materialized_only"})
_TRUTH_VALUES: Mapping[str, str] = types.MappingProxyType({
    "True": "true",
    "False": "false",
})

_SWITCHED_OFF_REASON = (
    "the connector imports tables and views, and with it on the extractor"
    " writes entities of other types, which the connector cannot map"
)


class TimescaleDbProfile(model.Profile):
  """DataHub's `timescaledb` source."""

  source_type = "timescaledb"
  platform = "timescaledb"
  category = database.MAPPING
  # Upper case, like the systems of the managed connectors (`DATABRICKS`).
  entry_source_system = "TIMESCALEDB"
  properties_system = "TIMESCALEDB"
  fqn_system = "timescaledb"
  key_setting = "platform_instance"
  recipe_settings = ("platform_instance",)
  # DataHub quotes `env` in every dataset URN of its messages. It is one of
  # DataHub's fixed environment names, not a secret. The profile does not read
  # it, and nothing of it is written to an entry.
  printable_settings = ("env",)
  recipe_rules = (
      *sql_common.RECIPE_RULES,
      model.RecipeRule(
          setting="include_stored_procedures",
          allowed=(False,),
          required=True,
          reason=(
              "the extractor writes stored procedures by default, as entities"
              " that the connector cannot map"
          ),
      ),
      model.RecipeRule(
          setting="tag_hypertables",
          allowed=(False,),
          required=True,
          reason=(
              "the extractor tags hypertables by default; the tag is the"
              " extractor's own, and the connector marks a hypertable by its"
              " native type"
          ),
      ),
      model.RecipeRule(
          setting="tag_continuous_aggregates",
          allowed=(False,),
          required=True,
          reason=(
              "the extractor tags continuous aggregates by default; the tag is"
              " the extractor's own, and the connector marks a continuous"
              " aggregate by its native type"
          ),
      ),
      model.RecipeRule(
          setting="include_background_jobs",
          allowed=(False,),
          required=False,
          reason=_SWITCHED_OFF_REASON,
      ),
      model.RecipeRule(
          setting="emit_timescaledb_metadata",
          allowed=(True,),
          required=False,
          reason=(
              "without it the extractor leaves out the properties of"
              " hypertables and continuous aggregates"
          ),
      ),
      model.RecipeRule(
          setting="include_query_lineage",
          allowed=(False,),
          required=False,
          reason=(
              "the connector imports no lineage, and with it on the extractor"
              " reads the query history"
          ),
      ),
      model.RecipeRule(
          setting="include_usage_statistics",
          allowed=(False,),
          required=False,
          reason=(
              "the connector imports no usage statistics, and with it on the"
              " extractor reads the query history"
          ),
      ),
  )
  # The extractor was seen to report no warning for the schemas of a user.
  # Its warnings that say that it could not read the views of
  # `timescaledb_information` stop the run: hypertables and continuous
  # aggregates would be imported as plain tables and views.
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
    native_types: dict[str, str] = {}
    custom_properties: dict[str, Any] = {}
    plain_entities = []
    for entity in entities:
      if entity.entity_type == _DATASET:
        kind = _timescaledb_kind(entity)
        if kind is not None:
          sub_type, native_types[entity.urn] = kind
          custom_properties[entity.urn] = entity.aspects.get(
              "datasetProperties", {}
          ).get("customProperties")
          entity = model.Entity(
              entity.urn,
              entity.entity_type,
              {**entity.aspects, "subTypes": {"typeNames": [sub_type]}},
          )
      plain_entities.append(entity)
    conversion = sql_common.convert(plain_entities, _RULES)
    objects = tuple(
        _with_timescaledb_facts(obj, native_types, custom_properties)
        for obj in conversion.objects
    )
    databases = [obj for obj in objects if obj.level == database.DATABASE]
    if len(databases) <= 1:
      return dataclasses.replace(conversion, objects=objects)
    database_urns = {obj.urn for obj in databases}
    names = ", ".join(sorted(obj.name for obj in databases))
    return dataclasses.replace(
        conversion,
        objects=tuple(obj for obj in objects if obj.urn not in database_urns),
        problems=(
            *conversion.problems,
            *(
                model.Problem(
                    obj.urn,
                    f"the extraction read {len(databases)} databases"
                    f" ({names}); the extractor looks for the TimescaleDB"
                    " extension in the first database only, so the"
                    " hypertables and continuous aggregates of the others"
                    " can come out as plain tables and views. Set"
                    " source.config.database to one database, and use one"
                    " recipe and one entry group for each database",
                )
                for obj in databases
            ),
        ),
    )


def _timescaledb_kind(entity: model.Entity) -> tuple[str, str] | None:
  """Returns (sub-type, native type) of a hypertable or continuous aggregate.

  Args:
    entity: A dataset.

  Returns:
    The one sub-type that the dataset has as a table or a view, and its native
    type. None for a dataset with other sub-types; `sql_common` maps it or
    reports it.
  """
  sub_types = entity.aspects.get("subTypes", {}).get("typeNames")
  if not isinstance(sub_types, list):
    return None
  if not all(isinstance(sub_type, str) for sub_type in sub_types):
    return None
  return _TIMESCALEDB_KINDS.get(tuple(sub_types))


def _with_timescaledb_facts(
    obj: model.SourceObject,
    native_types: Mapping[str, str],
    custom_properties: Mapping[str, Any],
) -> model.SourceObject:
  """Returns an object as the hypertable or continuous aggregate that it is.

  The properties that `sql_common` gave the object stay.

  Args:
    obj: An object, as `sql_common` mapped it.
    native_types: `HYPERTABLE` or `CONTINUOUS_AGGREGATE`, by the URN of each
      dataset that is one.
    custom_properties: DataHub's custom properties of those datasets, by URN.

  Returns:
    The object with its native type and its properties, if it is a hypertable
    or a continuous aggregate. Any other object as it is.
  """
  if obj.urn not in native_types:
    return obj
  native_type = native_types[obj.urn]
  custom = custom_properties[obj.urn]
  return dataclasses.replace(
      obj,
      native_type=native_type,
      properties={**obj.properties, **_properties(native_type, custom)},
  )


def _properties(native_type: str, custom: Any) -> Mapping[str, str]:
  """Returns the properties of a hypertable or a continuous aggregate.

  Only the facts that TimescaleDB keeps for the object are taken, under the
  names that TimescaleDB has for them. The number of chunks of a hypertable is
  left out: it changes as rows arrive. The definition of a continuous
  aggregate is left out like that of every view.

  Args:
    native_type: `HYPERTABLE` or `CONTINUOUS_AGGREGATE`.
    custom: DataHub's custom properties of the dataset.

  Returns:
    The properties; empty if DataHub wrote none of them.
  """
  if not isinstance(custom, Mapping):
    return {}
  names = (
      _HYPERTABLE_PROPERTIES
      if native_type == HYPERTABLE
      else _CONTINUOUS_AGGREGATE_PROPERTIES
  )
  properties = {}
  for key, value in custom.items():
    if not isinstance(key, str) or not isinstance(value, str) or not value:
      continue
    name = names.get(key)
    if name is None and native_type == HYPERTABLE:
      dimension = _DIMENSION_RE.fullmatch(key)
      if dimension is not None:
        number, fact = dimension.groups()
        name = f"dimension_{number}_{_DIMENSION_FACTS[fact]}"
    if name in _TRUTH_PROPERTIES:
      value = _TRUTH_VALUES.get(value, value)
    if name is not None:
      properties[name] = value
  return dict(sorted(properties.items()))
