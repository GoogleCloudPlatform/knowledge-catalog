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

"""The Elasticsearch source profile.

How DataHub's Elasticsearch source maps to the database category:

  Elasticsearch                DataHub                      Knowledge Catalog
  cluster                      no entity; the recipe's      instance
                               `platform_instance`
  index                        dataset, sub-type `Index`    schema (`INDEX`)
  data stream                  dataset, sub-type            schema
                               `Datastream`                 (`DATA_STREAM`)

Elasticsearch has no database tier, so every index and data stream sits directly
under the cluster instance (`instance/{key}/schemas/{index}`). Both use the
`index` FQN subtype (`elasticsearch:index:{key}.{index}`).

DataHub's Elasticsearch extractor does not populate `datasetProperties.name`;
the index or data stream name is read from `schemaMetadata.schemaName`. The
extractor also stores the raw Elasticsearch mapping JSON in
`schemaMetadata.platformSchema.com.linkedin.schema.OtherSchema.rawSchema`. The
profile reads that mapping JSON when present to recover exact object vs.
`nested` field types (which DataHub collapses to `properties`), vector
metadata (`dims`, `similarity`, `index`), multi-fields (`fields`), `dynamic`
mapping mode, `_meta.description`, and per-field descriptions.

System indices (names starting with `.`, `_`, or `ilm-history`) are skipped
defensively.

`entrySource.resource` uses project-prefixed hierarchy paths via
`resource_with_project = True`, taking `{project}` from `--entry-group`:
`projects/{project}/instances/{key}[/schemas/{index}]`.
"""

from collections.abc import Mapping, Sequence
import dataclasses
import json
import math
import re
import types
from typing import Any

from kc_connector.categories import database
from kc_connector.core import model
from kc_connector.core import schema_tree

_INDEX_SUB_TYPE = "Index"
_DATASTREAM_SUB_TYPE = "Datastream"
_SUB_TYPE_TO_NATIVE_TYPE: Mapping[str, str] = types.MappingProxyType({
    _INDEX_SUB_TYPE: "INDEX",
    _DATASTREAM_SUB_TYPE: "DATA_STREAM",
})

_OTHER_SCHEMA_KEY = "com.linkedin.schema.OtherSchema"
_V2_PREFIX = "[version=2.0]."
# Matches `[type=<type>].` prefix on each path segment of a v2 fieldPath.
_SEGMENT_RE = re.compile(r"^\[type=([^\]]+)\]\.(.*)$", re.DOTALL)

# Explicit allow-list of `datasetProperties.customProperties` keys ->
# `source-metadata.properties` keys.
_ALLOWED_CUSTOM_PROPERTIES: tuple[tuple[str, str], ...] = (
    ("aliases", "aliases"),
    ("num_shards", "num_shards"),
    ("num_replicas", "num_replicas"),
    ("numPartitions", "num_partitions"),
)

# Elasticsearch field type -> Knowledge Catalog `metadataType`.
# Any type not listed here maps to `OTHER`, while preserving `dataType`.
_METADATA_TYPES: Mapping[str, str] = types.MappingProxyType({
    # Boolean
    "boolean": "BOOLEAN",
    # Binary
    "binary": "BYTES",
    # Numbers
    "byte": "NUMBER",
    "short": "NUMBER",
    "integer": "NUMBER",
    "long": "NUMBER",
    "unsigned_long": "NUMBER",
    "float": "NUMBER",
    "half_float": "NUMBER",
    "scaled_float": "NUMBER",
    "double": "NUMBER",
    "token_count": "NUMBER",
    # Dates / Timestamps
    "date": "TIMESTAMP",
    "date_nanos": "TIMESTAMP",
    # Strings & identifiers
    "keyword": "STRING",
    "constant_keyword": "STRING",
    "wildcard": "STRING",
    "text": "STRING",
    "match_only_text": "STRING",
    "completion": "STRING",
    "search_as_you_type": "STRING",
    "ip": "STRING",
    "version": "STRING",
    # Geospatial
    "geo_point": "GEOSPATIAL",
    "geo_shape": "GEOSPATIAL",
    "point": "GEOSPATIAL",
    "shape": "GEOSPATIAL",
    # Structured / composite
    "object": "STRUCT",
    "nested": "STRUCT",
    "flattened": "STRUCT",
    "properties": "STRUCT",
})


@dataclasses.dataclass(frozen=True)
class _FieldFacts:
  """Facts for one Elasticsearch mapping field."""

  data_type: str
  metadata_type: str
  mode: str
  description: str | None
  annotations: Mapping[str, str]


class ElasticsearchProfile(model.Profile):
  """DataHub's `elasticsearch` source."""

  source_type = "elasticsearch"
  platform = "elasticsearch"
  category = database.MAPPING
  levels = (database.INSTANCE, database.SCHEMA)
  entry_source_system = "ELASTICSEARCH"
  properties_system = "ELASTICSEARCH"
  fqn_system = "elasticsearch"
  fqn_subtypes = types.MappingProxyType({database.SCHEMA: "index"})
  key_setting = "platform_instance"
  recipe_settings = ("platform_instance",)
  printable_settings = ("env",)
  recipe_rules = (
      model.RecipeRule(
          setting="profiling.enabled",
          allowed=(False,),
          required=False,
          reason=(
              "the connector imports mappings and index metadata only, not"
              " document profiles"
          ),
      ),
      model.RecipeRule(
          setting="ingest_index_templates",
          allowed=(False,),
          required=False,
          reason=(
              "the connector imports indices and data streams, not index"
              " templates"
          ),
      ),
  )
  normal_warnings = ()
  aspects_read = frozenset({
      "schemaMetadata",
      "subTypes",
      "datasetProperties",
  })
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
    objects: list[model.SourceObject] = []
    skipped: list[model.Skipped] = []
    problems: list[model.Problem] = []
    for entity in entities:
      if entity.entity_type == "dataset":
        result = _index(entity)
      else:
        result = model.Problem(
            entity.urn,
            f"entities of type {entity.entity_type!r} are not known to come"
            " from the Elasticsearch extractor",
        )
      if isinstance(result, model.SourceObject):
        objects.append(result)
      elif isinstance(result, model.Skipped):
        skipped.append(result)
      else:
        problems.append(result)
    return model.Conversion(
        tuple(objects), skipped=tuple(skipped), problems=tuple(problems)
    )


def _is_system_index(name: str) -> bool:
  """Returns whether `name` is an Elasticsearch internal/system index."""
  return (
      name.startswith(".")
      or name.startswith("_")
      or name.startswith("ilm-history")
  )


def _index(
    entity: model.Entity,
) -> model.SourceObject | model.Skipped | model.Problem:
  """Maps a DataHub dataset entity to an Elasticsearch index or data stream."""
  sub_types_aspect = entity.aspects.get("subTypes")
  sub_types = (
      sub_types_aspect.get("typeNames")
      if isinstance(sub_types_aspect, Mapping)
      else None
  )
  if (
      not isinstance(sub_types, list)
      or len(sub_types) != 1
      or sub_types[0] not in _SUB_TYPE_TO_NATIVE_TYPE
  ):
    return model.Problem(
        entity.urn,
        f"the dataset has sub-types {sub_types!r}; the Elasticsearch profile"
        f" supports [{_INDEX_SUB_TYPE!r}] and [{_DATASTREAM_SUB_TYPE!r}] only",
    )
  native_type = _SUB_TYPE_TO_NATIVE_TYPE[sub_types[0]]

  schema_aspect = entity.aspects.get("schemaMetadata")
  if not isinstance(schema_aspect, Mapping):
    return model.Problem(entity.urn, "the dataset has no schemaMetadata aspect")

  name = schema_aspect.get("schemaName")
  if not isinstance(name, str) or not name:
    return model.Problem(entity.urn, "the dataset has no schemaName")

  if _is_system_index(name):
    return model.Skipped(entity.urn, "system index")

  raw_mapping = _parse_raw_mapping(schema_aspect)
  schema_result = _build_schema(schema_aspect.get("fields"), raw_mapping)
  if isinstance(schema_result, str):
    return model.Problem(entity.urn, schema_result)
  schema, omitted_without_schema = schema_result

  dataset_properties = entity.aspects.get("datasetProperties")
  properties = _index_properties(
      dataset_properties if isinstance(dataset_properties, Mapping) else {},
      raw_mapping,
      has_schema=schema is not None,
  )
  description = _index_description(raw_mapping)

  return model.SourceObject(
      level=database.SCHEMA,
      name=name,
      native_type=native_type,
      properties=properties,
      urn=entity.urn,
      parent_urn=None,
      schema=schema,
      omitted_schema_fields=omitted_without_schema,
      description=description,
  )


def _parse_raw_mapping(schema_aspect: Mapping[str, Any]) -> Mapping[str, Any]:
  """Parses `OtherSchema.rawSchema` JSON if present and valid."""
  platform_schema = schema_aspect.get("platformSchema")
  if not isinstance(platform_schema, Mapping):
    return {}
  other = platform_schema.get(_OTHER_SCHEMA_KEY)
  if not isinstance(other, Mapping):
    return {}
  raw_str = other.get("rawSchema")
  if not isinstance(raw_str, str) or not raw_str:
    return {}
  try:
    parsed = json.loads(raw_str)
  except json.JSONDecodeError:
    return {}
  return parsed if isinstance(parsed, Mapping) else {}


def _index_description(raw_mapping: Mapping[str, Any]) -> str | None:
  """Reads `_meta.description` from the raw Elasticsearch mapping."""
  meta = raw_mapping.get("_meta")
  if not isinstance(meta, Mapping):
    return None
  desc = meta.get("description")
  if isinstance(desc, str) and desc.strip():
    return desc.strip()
  return None


def _index_properties(
    dataset_properties: Mapping[str, Any],
    raw_mapping: Mapping[str, Any],
    *,
    has_schema: bool,
) -> Mapping[str, str]:
  """Builds allow-listed `source-metadata.properties` for an index."""
  properties: dict[str, str] = {}
  if has_schema:
    properties["schema_source"] = "DECLARED"
  custom = dataset_properties.get("customProperties")
  if isinstance(custom, Mapping):
    for src_key, dst_key in _ALLOWED_CUSTOM_PROPERTIES:
      val = custom.get(src_key)
      if isinstance(val, str) and val.strip():
        properties[dst_key] = val.strip()

  dynamic = raw_mapping.get("dynamic")
  if isinstance(dynamic, bool):
    properties["dynamic_mapping"] = "true" if dynamic else "false"
  elif isinstance(dynamic, str) and dynamic.strip():
    properties["dynamic_mapping"] = dynamic.strip()

  return properties


def _parse_v2_field_path(field_path: str) -> tuple[str, ...] | None:
  """Parses a DataHub `[version=2.0]` Elasticsearch `fieldPath` into segments.

  Example:
    `[version=2.0].[type=properties].address.[type=keyword].city`
    -> `("address", "city")`

  Args:
    field_path: Raw DataHub schema field path string.

  Returns:
    Tuple of unprefixed Elasticsearch field path segments, or `None` if a
    `[version=2.0].` path cannot be parsed.
  """
  if not field_path.startswith(_V2_PREFIX):
    return (field_path,) if field_path else ()
  rest = field_path[len(_V2_PREFIX) :]
  parts = rest.split(".[type=")
  segments: list[str] = []
  for idx, part in enumerate(parts):
    candidate = part if idx == 0 else f"[type={part}"
    match = _SEGMENT_RE.match(candidate)
    if match is None:
      return None
    segments.append(match.group(2))
  return tuple(segments)


def _lookup_mapping_prop(
    raw_mapping: Mapping[str, Any], segments: Sequence[str]
) -> Mapping[str, Any]:
  """Looks up the raw Elasticsearch mapping definition for `segments`."""
  props = raw_mapping.get("properties")
  if not isinstance(props, Mapping) or not segments:
    return {}
  current: Any = props
  for idx, seg in enumerate(segments):
    if not isinstance(current, Mapping):
      return {}
    node = current.get(seg)
    if not isinstance(node, Mapping):
      return {}
    if idx == len(segments) - 1:
      return node
    current = node.get("properties")
  return {}


def _field_description(
    prop_def: Mapping[str, Any],
    raw_mapping: Mapping[str, Any],
    segments: Sequence[str],
    datahub_desc: Any,
) -> str | None:
  """Extracts field description from mapping `meta`, `_meta.columns`, or DH."""
  prop_meta = prop_def.get("meta")
  if isinstance(prop_meta, Mapping):
    desc = prop_meta.get("description")
    if isinstance(desc, str) and desc.strip():
      return desc.strip()
  meta = raw_mapping.get("_meta")
  if isinstance(meta, Mapping):
    columns = meta.get("columns")
    if isinstance(columns, Mapping):
      col_desc = columns.get(".".join(segments))
      if isinstance(col_desc, str) and col_desc.strip():
        return col_desc.strip()
  if isinstance(datahub_desc, str) and datahub_desc.strip():
    return datahub_desc.strip()
  return None


def _field_annotations(prop_def: Mapping[str, Any]) -> dict[str, str]:
  """Extracts safe, structural Elasticsearch mapping annotations."""
  annotations: dict[str, str] = {}
  if not prop_def:
    return annotations
  if "dims" in prop_def and model.is_whole_number(prop_def["dims"]):
    annotations["dims"] = str(prop_def["dims"])
  similarity = prop_def.get("similarity")
  if isinstance(similarity, str) and similarity.strip():
    annotations["similarity"] = similarity.strip()
  if prop_def.get("type") == "dense_vector" and isinstance(
      prop_def.get("index"), bool
  ):
    annotations["index"] = "true" if prop_def["index"] else "false"
  scaling_factor = prop_def.get("scaling_factor")
  if (
      isinstance(scaling_factor, (int, float))
      and not isinstance(scaling_factor, bool)
      and math.isfinite(scaling_factor)
  ):
    annotations["scaling_factor"] = str(scaling_factor)
  analyzer = prop_def.get("analyzer")
  if isinstance(analyzer, str) and analyzer.strip():
    annotations["analyzer"] = analyzer.strip()
  sub_fields = prop_def.get("fields")
  if isinstance(sub_fields, Mapping) and sub_fields:
    names = sorted(k for k in sub_fields if isinstance(k, str) and k)
    if names:
      annotations["sub_fields"] = ", ".join(names)
  return annotations


def _build_schema(
    datahub_fields: Any, raw_mapping: Mapping[str, Any]
) -> tuple[model.Schema | None, tuple[str, ...]] | str:
  """Builds a Knowledge Catalog `Schema` from DataHub Elasticsearch fields."""
  if not isinstance(datahub_fields, list):
    return "the dataset's schema has no list of fields"
  if not datahub_fields:
    return (None, ())

  flat_fields: list[schema_tree.FlatField] = []
  for number, field in enumerate(datahub_fields, start=1):
    where = f"field {number} of the dataset's schema"
    if not isinstance(field, Mapping):
      return f"{where} is not a JSON object"
    raw_path = field.get("fieldPath")
    native_type = field.get("nativeDataType")
    if not isinstance(raw_path, str) or not raw_path:
      return f"{where} has no fieldPath"
    if not isinstance(native_type, str) or not native_type:
      return f"{where} has no nativeDataType"

    segments = _parse_v2_field_path(raw_path)
    if segments is None:
      return f"{where} has an unparseable v2 fieldPath: {raw_path!r}"
    prop_def = _lookup_mapping_prop(raw_mapping, segments)

    # Recover true Elasticsearch type (`nested` vs `object`) when DataHub
    # collapses parent containers to `properties`.
    raw_prop_type = prop_def.get("type")
    if isinstance(raw_prop_type, str) and raw_prop_type:
      data_type = raw_prop_type
    elif native_type == "properties":
      data_type = "object"
    else:
      data_type = native_type

    metadata_type = _METADATA_TYPES.get(data_type, "OTHER")
    mode = "REPEATED" if data_type == "nested" else "NULLABLE"
    description = _field_description(
        prop_def, raw_mapping, segments, field.get("description")
    )
    annotations = _field_annotations(prop_def)

    flat_fields.append(
        schema_tree.FlatField(
            segments=segments,
            raw_path=".".join(segments) if segments else raw_path,
            payload=_FieldFacts(
                data_type=data_type,
                metadata_type=metadata_type,
                mode=mode,
                description=description,
                annotations=annotations,
            ),
        )
    )

  nodes, omitted = schema_tree.build(flat_fields)
  if not nodes:
    return (None, omitted)
  fields = tuple(_to_schema_field(node) for node in nodes)
  return (model.Schema(fields=fields, omitted_paths=omitted), ())


def _to_schema_field(node: schema_tree.Node) -> model.SchemaField:
  """Converts a `schema_tree.Node` into a `model.SchemaField` iteratively."""
  stack: list[tuple[schema_tree.Node, bool]] = [(node, False)]
  built: list[model.SchemaField] = []
  while stack:
    current, expanded = stack.pop()
    if expanded:
      count = len(current.children)
      children = tuple(built[-count:])
      del built[-count:]
      built.append(_make_field(current, children))
    elif not current.children:
      built.append(_make_field(current, ()))
    else:
      stack.append((current, True))
      for child in reversed(current.children):
        stack.append((child, False))
  return built[0]


def _make_field(
    node: schema_tree.Node, children: tuple[model.SchemaField, ...]
) -> model.SchemaField:
  """Builds a `model.SchemaField` for `node` and its already-built children."""
  facts: _FieldFacts | None = node.payload
  if facts is None:
    return model.SchemaField(
        name=node.name,
        data_type="object",
        metadata_type="STRUCT",
        mode="NULLABLE",
        annotations={},
        fields=children,
    )
  metadata_type = "STRUCT" if children else facts.metadata_type
  return model.SchemaField(
      name=node.name,
      data_type=facts.data_type,
      metadata_type=metadata_type,
      mode=facts.mode,
      annotations=facts.annotations,
      fields=children,
      description=facts.description,
  )
