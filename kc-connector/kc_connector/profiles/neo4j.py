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

"""The Neo4j source profile.

How DataHub's Neo4j source maps to the database category:

  Neo4j              DataHub                    Knowledge Catalog
  -----------------  -------------------------  --------------------------------
  instance           no entity; recipe's        instance (`INSTANCE`)
                     `platform_instance`
  default database   no entity; synthesized     database (`DATABASE`, synthetic)
                     as placeholder `default`
  node label         dataset, sub-type          schema (`NODE`, FQN subtype
                     `Neo4j Node`               `node`)
  relationship type  dataset, sub-type          schema (`RELATIONSHIP`, FQN
                     `Neo4j Relationship`       subtype `relationship`)

DataHub's Neo4j extractor runs `CALL apoc.meta.schema()` on the session's
default database and emits one dataset entity per node label and per
relationship type, with no database container and no `datasetProperties.name`
or `schemaMetadata.schemaName`. The profile therefore synthesizes a placeholder
`default` database entry (required by the `neo4j:` FQN hierarchy for future
multi-database support) and parses each node label or relationship type name
from its dataset URN, decoding DataHub's URN-reserved characters.

Relationship endpoints emitted on node entries (`datasetProperties.description`)
are preserved with lines sorted deterministically across runs. Relationship
entry descriptions emitted by the extractor are omitted because upstream
`Neo4jSource.get_rel_descriptions()` inverts relationship direction
(`(Target)-[REL]->(Source)`) and drops self-loops. Boilerplate per-field
descriptions (which echo the lowercased type name) are also omitted, and schema
fields are sorted by property name in Unicode code-point order.

`entrySource.resource` uses project-prefixed hierarchy paths via
`resource_with_project = True`, taking `{project}` from `--entry-group`:
`projects/{project}/instances/{key}[/databases/default[/schemas/{name}]]`.
"""

from collections.abc import Mapping, Sequence
import types
from typing import Any

from kc_connector.categories import database
from kc_connector.core import model
from kc_connector.core import schema_tree

_NODE_SUB_TYPE = "Neo4j Node"
_RELATIONSHIP_SUB_TYPE = "Neo4j Relationship"
_DEFAULT_DATABASE_NAME = "default"
_DEFAULT_DATABASE_URN = "synthetic:neo4j:database:default"
_URN_PREFIX = "urn:li:dataset:(urn:li:dataPlatform:neo4j,"

# DataHub's `UrnEncoder.RESERVED_CHARS` encodings inside dataset URNs. Only
# these characters are percent-encoded by DataHub; decoding them specifically
# preserves literal `%` characters in Neo4j label or relationship names.
_URN_RESERVED_DECODINGS: tuple[tuple[str, str], ...] = (
    ("%28", "("),
    ("%29", ")"),
    ("%2C", ","),
    ("%2c", ","),
    ("%E2%90%9F", "\u241f"),
    ("%e2%90%9f", "\u241f"),
)

# Lowercased APOC property type -> Knowledge Catalog `metadataType`.
# Any unrecognized type maps to `OTHER` while preserving the lowercased
# `dataType` reported by the extractor.
_METADATA_TYPES: Mapping[str, str] = types.MappingProxyType({
    "boolean": "BOOLEAN",
    "integer": "NUMBER",
    "float": "NUMBER",
    "string": "STRING",
    "date": "DATETIME",
    "local_time": "DATETIME",
    "local_date_time": "DATETIME",
    "time": "DATETIME",
    "zoned_time": "DATETIME",
    "date_time": "TIMESTAMP",
    "zoned_date_time": "TIMESTAMP",
    "duration": "OTHER",
    "point": "GEOSPATIAL",
    "list": "OTHER",
    "node": "STRING",
    "relationship": "STRING",
})


class Neo4jProfile(model.Profile):
  """DataHub's `neo4j` source."""

  source_type = "neo4j"
  platform = "neo4j"
  category = database.MAPPING
  levels = (database.INSTANCE, database.DATABASE, database.SCHEMA)
  entry_source_system = "NEO4J"
  properties_system = "NEO4J"
  fqn_system = "neo4j"
  key_setting = "platform_instance"
  # Connection settings (`uri`, `username`, `password`) are in neither list so
  # the core redacts them in extractor text.
  recipe_settings = ("platform_instance",)
  # DataHub quotes `env` in dataset URNs. It is a fixed environment label, not
  # a secret, and nothing of it is written to an entry.
  printable_settings = ("env",)
  recipe_rules = ()
  normal_warnings = ()
  aspects_read = frozenset({
      "subTypes",
      "datasetProperties",
      "schemaMetadata",
  })
  truncate_long_description = False
  resource_with_project = True

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    del settings
    return model.SourceObject(
        level=database.INSTANCE,
        name=key,
        native_type="INSTANCE",
        properties={},
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    platform_instance = settings.get("platform_instance")
    if not isinstance(platform_instance, str) or not platform_instance:
      return model.Conversion(
          objects=(),
          problems=tuple(
              model.Problem(
                  entity.urn,
                  "platform_instance is required to parse Neo4j dataset URNs",
              )
              for entity in entities
          ),
      )

    datasets: list[model.SourceObject] = []
    problems: list[model.Problem] = []
    for entity in entities:
      if entity.entity_type != "dataset":
        problems.append(
            model.Problem(
                entity.urn,
                f"entities of type {entity.entity_type!r} are not known to"
                " come from the Neo4j extractor",
            )
        )
        continue
      result = _dataset(entity, platform_instance)
      if isinstance(result, model.SourceObject):
        datasets.append(result)
      else:
        problems.append(result)

    if not datasets:
      return model.Conversion(objects=(), problems=tuple(problems))

    default_db = model.SourceObject(
        level=database.DATABASE,
        name=_DEFAULT_DATABASE_NAME,
        native_type="DATABASE",
        properties={},
        urn=_DEFAULT_DATABASE_URN,
        parent_urn=None,
        synthetic=True,
    )
    return model.Conversion(
        objects=(default_db, *datasets),
        problems=tuple(problems),
    )


def _decode_urn_reserved(value: str) -> str:
  """Decodes only DataHub URN reserved-character percent-escapes."""
  for encoded, decoded in _URN_RESERVED_DECODINGS:
    value = value.replace(encoded, decoded)
  return value


def _parse_dataset_name(urn: str, platform_instance: str) -> str | None:
  """Extracts the Neo4j label or relationship name from a DataHub dataset URN.

  Args:
    urn: DataHub dataset URN.
    platform_instance: The recipe's `platform_instance`.

  Returns:
    The decoded Neo4j node label or relationship type name, or None if the URN
    does not match the expected Neo4j dataset URN shape.
  """
  if not urn.startswith(_URN_PREFIX) or not urn.endswith(")"):
    return None
  body = urn[len(_URN_PREFIX) : -1]
  name_part, sep, env = body.rpartition(",")
  if not sep or not env or not name_part:
    return None
  prefix = f"{platform_instance}."
  if not name_part.startswith(prefix):
    return None
  raw_name = name_part[len(prefix) :]
  decoded = _decode_urn_reserved(raw_name)
  return decoded if decoded else None


def _node_description(dataset: Mapping[str, Any]) -> str | None:
  """Returns sorted relationship endpoint lines for a node, or None if empty."""
  raw = dataset.get("description")
  if not isinstance(raw, str):
    return None
  lines = sorted(line.strip() for line in raw.splitlines() if line.strip())
  return "\n".join(lines) if lines else None


def _dataset(
    entity: model.Entity, platform_instance: str
) -> model.SourceObject | model.Problem:
  """Maps one Neo4j dataset entity to a node label or relationship type."""
  sub_types_aspect = entity.aspects.get("subTypes")
  sub_types = (
      sub_types_aspect.get("typeNames")
      if isinstance(sub_types_aspect, Mapping)
      else None
  )
  if sub_types == [_NODE_SUB_TYPE]:
    native_type = "NODE"
    fqn_subtype = "node"
    is_node = True
  elif sub_types == [_RELATIONSHIP_SUB_TYPE]:
    native_type = "RELATIONSHIP"
    fqn_subtype = "relationship"
    is_node = False
  else:
    return model.Problem(
        entity.urn,
        f"the dataset has sub-types {sub_types!r}; the Neo4j extractor is"
        f" known to emit only [{_NODE_SUB_TYPE!r}] or"
        f" [{_RELATIONSHIP_SUB_TYPE!r}]",
    )

  name = _parse_dataset_name(entity.urn, platform_instance)
  if name is None:
    return model.Problem(
        entity.urn,
        "could not parse a Neo4j label or relationship name from the dataset"
        f" URN for platform_instance {platform_instance!r}",
    )

  schema: model.Schema | None = None
  omitted_schema_fields: tuple[str, ...] = ()
  if "schemaMetadata" in entity.aspects:
    schema_or_error = _build_schema(entity.aspects["schemaMetadata"])
    if isinstance(schema_or_error, str):
      return model.Problem(entity.urn, schema_or_error)
    schema, omitted_schema_fields = schema_or_error

  properties: dict[str, str] = {}
  if schema is not None:
    properties["schema_source"] = "INFERRED"

  dataset_props = entity.aspects.get("datasetProperties", {})
  description = (
      _node_description(dataset_props)
      if is_node and isinstance(dataset_props, Mapping)
      else None
  )

  return model.SourceObject(
      level=database.SCHEMA,
      name=name,
      native_type=native_type,
      properties=properties,
      urn=entity.urn,
      parent_urn=_DEFAULT_DATABASE_URN,
      schema=schema,
      description=description,
      fqn_subtype=fqn_subtype,
      omitted_schema_fields=omitted_schema_fields,
  )


def _build_schema(
    aspect: Any,
) -> tuple[model.Schema | None, tuple[str, ...]] | str:
  """Builds a deterministic flat schema from `schemaMetadata`.

  Empty field lists (or schemas where every field is rejected by Knowledge
  Catalog) return `(None, omitted)` so the `schema` aspect is omitted while
  omitted paths are still recorded in `schema_fields_omitted`. Fields are sorted
  by property name in Unicode code-point order for deterministic imports across
  Neo4j restarts, and boilerplate extractor field descriptions are omitted.

  Args:
    aspect: DataHub's `schemaMetadata` aspect.

  Returns:
    `(schema, ())` when at least one field survives, `(None, omitted)` when no
    field survives, or an error message string when the aspect is malformed.
  """
  if not isinstance(aspect, Mapping):
    return "the schemaMetadata aspect is not a JSON object"
  raw_fields = aspect.get("fields")
  if not isinstance(raw_fields, list):
    return "the dataset's schema has no list of fields"
  if not raw_fields:
    return None, ()

  parsed: list[tuple[str, str]] = []
  for index, field in enumerate(raw_fields, start=1):
    where = f"field {index} of the dataset's schema"
    if not isinstance(field, Mapping):
      return f"{where} is not a JSON object"
    field_path = field.get("fieldPath")
    if not isinstance(field_path, str):
      return f"{where} has no fieldPath"
    native_type = field.get("nativeDataType")
    if not isinstance(native_type, str) or not native_type:
      return f"{where} has no nativeDataType"
    parsed.append((field_path, native_type.lower()))

  parsed.sort(key=lambda item: item[0])
  flat_fields = [
      schema_tree.FlatField(
          segments=(field_path,),
          raw_path=field_path,
          payload=data_type,
      )
      for field_path, data_type in parsed
  ]
  nodes, omitted = schema_tree.build(flat_fields)
  if not nodes:
    return None, omitted
  schema_fields = tuple(
      model.SchemaField(
          name=node.name,
          data_type=node.payload,
          metadata_type=_METADATA_TYPES.get(node.payload, "OTHER"),
          mode="REPEATED" if node.payload == "list" else "NULLABLE",
          annotations={},
      )
      for node in nodes
  )
  return model.Schema(fields=schema_fields, omitted_paths=omitted), ()
