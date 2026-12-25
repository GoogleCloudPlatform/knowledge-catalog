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

"""The Cassandra source profile.

How DataHub's Cassandra source maps to the database category:

  Cassandra                    DataHub                      Knowledge Catalog
  cluster                      no entity; the recipe's      instance
                               `platform_instance`
  keyspace                     container, sub-type          database
                               `Keyspace`
  table                        dataset, sub-type `Table`    table
  materialized view            dataset, sub-type `View`     view

Cassandra has no schema level between keyspace and table, so tables and
materialized views sit directly under their keyspace and entry IDs have no
`schemas/` segment. Every table and materialized view carries a `schema` aspect
built from `system_schema.columns` and a `sql-access` aspect with `dialect` set
to `Cassandra`.

Table and materialized view comments longer than Knowledge Catalog's
2,000-character limit are imported as their first 2,000 characters via
`truncate_long_description = True`, with `description_truncated="true"` and
the original character count in `description_original_chars`.

`entrySource.resource` uses project-prefixed hierarchy paths via
`resource_with_project = True`, taking `{project}` from `--entry-group`:
`projects/{project}/instances/{key}[/databases/{ks}[/tables/{t}|/views/{v}]]`.
"""

from collections.abc import Mapping, Sequence
import types
from typing import Any

from kc_connector.categories import database
from kc_connector.core import model
from kc_connector.core import schema_tree

_KEYSPACE_SUB_TYPE = "Keyspace"
_TABLE_SUB_TYPE = "Table"
_VIEW_SUB_TYPE = "View"

_SQL_ACCESS: Mapping[str, str] = types.MappingProxyType(
    {"dialect": "Cassandra"}
)

_KEYSPACE_PROPERTIES: tuple[str, ...] = (
    "durable_writes",
    "replication",
)
_TABLE_PROPERTIES: tuple[str, ...] = (
    "default_time_to_live",
    "gc_grace_seconds",
    "compaction",
    "compression",
    "caching",
    "speculative_retry",
)
_VIEW_PROPERTIES: tuple[str, ...] = (
    *_TABLE_PROPERTIES,
    "include_all_columns",
)

# CQL type string (lowercased) -> Knowledge Catalog type class. Any type not
# listed here — including `time`, `duration`, collections, tuples, `frozen`,
# user-defined types, and unknown CQL strings — maps to OTHER, with the
# original CQL type string kept in `dataType`.
_METADATA_TYPES: Mapping[str, str] = types.MappingProxyType({
    "text": "STRING",
    "varchar": "STRING",
    "ascii": "STRING",
    "inet": "STRING",
    "uuid": "STRING",
    "timeuuid": "STRING",
    "tinyint": "NUMBER",
    "smallint": "NUMBER",
    "int": "NUMBER",
    "bigint": "NUMBER",
    "varint": "NUMBER",
    "counter": "NUMBER",
    "float": "NUMBER",
    "double": "NUMBER",
    "decimal": "NUMBER",
    "boolean": "BOOLEAN",
    "blob": "BYTES",
    "date": "DATETIME",
    "timestamp": "TIMESTAMP",
})


class CassandraProfile(model.Profile):
  """DataHub's `cassandra` source."""

  source_type = "cassandra"
  platform = "cassandra"
  category = database.MAPPING
  levels = (
      database.INSTANCE,
      database.DATABASE,
      database.TABLE,
      database.VIEW,
  )
  # Upper case, like the systems of the managed connectors (`DATABRICKS`).
  entry_source_system = "CASSANDRA"
  properties_system = "CASSANDRA"
  fqn_system = "cassandra"
  key_setting = "platform_instance"
  # Connection settings (`contact_point`, `username`, `password`,
  # `cloud_config`, TLS paths) are in neither list so the core redacts them in
  # extractor text.
  recipe_settings = ("platform_instance",)
  # DataHub quotes `env` in every dataset URN of its messages. It is one of
  # DataHub's fixed environment names, not a secret. The profile does not read
  # it, and nothing of it is written to an entry.
  printable_settings = ("env",)
  recipe_rules = (
      model.RecipeRule(
          setting="profiling.enabled",
          allowed=(False,),
          required=False,
          reason="profiling scans table rows and reads data values",
      ),
  )
  normal_warnings = ()
  aspects_read = frozenset({
      "containerProperties",
      "subTypes",
      "datasetProperties",
      "container",
      "schemaMetadata",
  })
  truncate_long_description = True
  resource_with_project = True

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    del settings
    return model.SourceObject(
        level=database.INSTANCE,
        name=key,
        native_type="CLUSTER",
        properties={},
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    del settings
    objects: list[model.SourceObject] = []
    problems: list[model.Problem] = []
    for entity in entities:
      if entity.entity_type == "container":
        result = _keyspace(entity)
      elif entity.entity_type == "dataset":
        result = _dataset(entity)
      else:
        result = model.Problem(
            entity.urn,
            f"entities of type {entity.entity_type!r} are not known to come"
            " from the Cassandra extractor",
        )
      if isinstance(result, model.SourceObject):
        objects.append(result)
      else:
        problems.append(result)
    return model.Conversion(tuple(objects), problems=tuple(problems))


def _keyspace(entity: model.Entity) -> model.SourceObject | model.Problem:
  """Maps a container to a keyspace."""
  sub_types = entity.aspects.get("subTypes", {}).get("typeNames")
  if sub_types != [_KEYSPACE_SUB_TYPE]:
    return model.Problem(
        entity.urn,
        f"the container has sub-types {sub_types!r}; the Cassandra extractor"
        f" is known to emit only [{_KEYSPACE_SUB_TYPE!r}]",
    )
  container = entity.aspects.get("containerProperties", {})
  name = container.get("name")
  if not isinstance(name, str) or not name:
    return model.Problem(entity.urn, "the container has no name")
  return model.SourceObject(
      level=database.DATABASE,
      name=name,
      native_type="KEYSPACE",
      properties=_picked_properties(container, _KEYSPACE_PROPERTIES),
      urn=entity.urn,
  )


def _dataset(entity: model.Entity) -> model.SourceObject | model.Problem:
  """Maps a dataset to a table or a materialized view."""
  sub_types = entity.aspects.get("subTypes", {}).get("typeNames")
  if sub_types == [_TABLE_SUB_TYPE]:
    level = database.TABLE
    native_type = "TABLE"
    property_keys = _TABLE_PROPERTIES
    kind = "table"
  elif sub_types == [_VIEW_SUB_TYPE]:
    level = database.VIEW
    native_type = "MATERIALIZED_VIEW"
    property_keys = _VIEW_PROPERTIES
    kind = "materialized view"
  else:
    return model.Problem(
        entity.urn,
        f"the dataset has sub-types {sub_types!r}; the Cassandra extractor is"
        f" known to emit only [{_TABLE_SUB_TYPE!r}] or [{_VIEW_SUB_TYPE!r}]",
    )
  dataset = entity.aspects.get("datasetProperties", {})
  name = dataset.get("name")
  if not isinstance(name, str) or not name:
    return model.Problem(entity.urn, f"the {kind} has no name")
  container_urn = entity.aspects.get("container", {}).get("container")
  if not isinstance(container_urn, str) or not container_urn:
    return model.Problem(entity.urn, f"the {kind} names no keyspace")
  schema_aspect = entity.aspects.get("schemaMetadata")
  if not isinstance(schema_aspect, Mapping):
    return model.Problem(entity.urn, f"the {kind} has no schema")
  schema_or_error = _schema(schema_aspect)
  if isinstance(schema_or_error, str):
    return model.Problem(entity.urn, schema_or_error)

  return model.SourceObject(
      level=level,
      name=name,
      native_type=native_type,
      properties=_picked_properties(dataset, property_keys),
      urn=entity.urn,
      parent_urn=container_urn,
      schema=schema_or_error,
      aspects={database.SQL_ACCESS_ASPECT: _SQL_ACCESS},
      description=_description(dataset),
  )


def _picked_properties(
    aspect: Mapping[str, Any], keys: Sequence[str]
) -> dict[str, str]:
  """Returns the selected customProperties, leaving out missing and `None`."""
  custom = aspect.get("customProperties")
  if not isinstance(custom, Mapping):
    return {}
  properties: dict[str, str] = {}
  for key in keys:
    value = custom.get(key)
    if isinstance(value, str) and value and value != "None":
      properties[key] = value
  return properties


def _description(dataset: Mapping[str, Any]) -> str | None:
  """Returns a table or view comment, or None if absent or empty.

  Comments longer than Knowledge Catalog's 2,000-character limit are passed
  through unchanged so the core shortens them, writes the truncation
  properties, and counts them in the run summary.

  Args:
    dataset: DataHub's `datasetProperties` aspect.

  Returns:
    The raw description string, or None if absent or empty.
  """
  raw = dataset.get("description")
  if not isinstance(raw, str) or not raw:
    return None
  return raw


def _schema(aspect: Mapping[str, Any]) -> model.Schema | str:
  """Builds a flat schema from DataHub's `schemaMetadata` aspect.

  Args:
    aspect: DataHub's `schemaMetadata` aspect.

  Returns:
    The schema, or an error message if the aspect is malformed or has no fields.
  """
  raw_fields = aspect.get("fields")
  if not isinstance(raw_fields, list):
    return "the schema has no field list"
  if not raw_fields:
    return "the schema has no fields"
  flat_fields: list[schema_tree.FlatField] = []
  for index, field in enumerate(raw_fields):
    if not isinstance(field, Mapping):
      return f"schema field {index} is not an object"
    field_path = field.get("fieldPath")
    if not isinstance(field_path, str):
      return f"schema field {index} has no fieldPath"
    native_type = field.get("nativeDataType")
    if not isinstance(native_type, str) or not native_type:
      return f"schema field {field_path!r} has no nativeDataType"
    flat_fields.append(
        schema_tree.FlatField(
            segments=(field_path,),
            raw_path=field_path,
            payload=native_type,
        )
    )
  nodes, omitted = schema_tree.build(flat_fields)
  schema_fields = tuple(
      model.SchemaField(
          name=node.name,
          data_type=node.payload,
          metadata_type=_METADATA_TYPES.get(node.payload.lower(), "OTHER"),
          mode="NULLABLE",
          annotations={},
      )
      for node in nodes
  )
  return model.Schema(schema_fields, omitted)
