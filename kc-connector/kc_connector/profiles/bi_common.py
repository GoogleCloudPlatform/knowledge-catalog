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

"""What the profiles of BI sources read the same way from DataHub's output.

DataHub models every BI source with the same entities: a container for a
folder, a dashboard, a chart and a dataset, with the owners in `ownership`, the
tags in `globalTags` and the fields in `schemaMetadata`. The helpers here read
those parts once, and define the fully qualified name subtypes of the category.
"""

from collections.abc import Callable, Mapping, Sequence
import json
import types
from typing import Any
import urllib.parse

from kc_connector.categories import bi
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import schema_tree
from kc_connector.core import urls

# DataHub's class of a field's type -> the type as the schema aspect names it.
_METADATA_TYPES: Mapping[str, str] = types.MappingProxyType({
    "NumberType": "NUMBER",
    "StringType": "STRING",
    "EnumType": "STRING",
    "BooleanType": "BOOLEAN",
    "BytesType": "BYTES",
    "DateType": "DATETIME",
    "TimeType": "TIMESTAMP",
    "RecordType": "STRUCT",
})
# Knowledge Catalog's limit for the description of a field.
_MAX_FIELD_DESCRIPTION = 1024
_OWNER_PREFIX = "urn:li:corpuser:"
_TAG_PREFIX = "urn:li:tag:"
# The values of the schema aspect's `semantic`, as a source labels its fields.
_SEMANTICS = frozenset({"DIMENSION", "MEASURE"})


# The subtype in the fully qualified name of each BI level below the instance:
# `{system}:{level}:{key}.{name}`, while the instance has `{system}:{key}`.
FQN_SUBTYPES: Mapping[str, str] = types.MappingProxyType({
    bi.FOLDER: bi.FOLDER,
    bi.DASHBOARD: bi.DASHBOARD,
    bi.CHART: bi.CHART,
    bi.DATASET: bi.DATASET,
})


def fqn_system(source: str) -> str:
  """Returns the system of the fully qualified names of a BI source.

  Args:
    source: The system of the source, for example `metabase` or
      `powerbi-report-server`.
  """
  return source.replace("-", "_")


def fqn_subtypes(levels: Sequence[str] | None = None) -> Mapping[str, str]:
  """Returns the FQN subtypes for the BI levels a profile uses."""
  if levels is None:
    return FQN_SUBTYPES
  return types.MappingProxyType({
      level: FQN_SUBTYPES[level] for level in levels if level in FQN_SUBTYPES
  })


def text(value: Any) -> str | None:
  """Returns a value if it is text that is not empty, else None."""
  return value if isinstance(value, str) and value else None


def add_external_url(properties: dict[str, str], *candidates: Any) -> None:
  """Adds the first valid sanitized external URL to `properties`."""
  for candidate in candidates:
    sanitized = urls.sanitize_external_url(candidate)
    if sanitized is not None:
      properties["externalUrl"] = sanitized
      return


def custom_properties(info: Mapping[str, Any]) -> Mapping[str, str]:
  """Returns the text values of the `customProperties` of an info aspect."""
  custom = info.get("customProperties")
  if not isinstance(custom, Mapping):
    return {}
  return {k: v for k, v in custom.items() if isinstance(v, str)}


def contacts(aspects: Mapping[str, model.Aspect]) -> Mapping[str, Any] | None:
  """Maps the owners of an entity to the data of the `contacts` aspect.

  Args:
    aspects: The aspects of the entity.

  Returns:
    One identity with the role `owner` for each owner that is a user, by the
    name that the source system has for the user; an email address is also the
    identity's `id`. A user that the extractor lists more than once, as an
    owner of several kinds, is one identity. None if the entity names no such
    owner: the aspect is then left out.
  """
  identities = []
  seen: set[str] = set()
  for owner in _list(aspects.get("ownership", {}), "owners"):
    urn = owner.get("owner") if isinstance(owner, Mapping) else None
    if not isinstance(urn, str) or not urn.startswith(_OWNER_PREFIX):
      continue
    # The extractor writes a name with characters that a URN cannot hold in
    # percent-encoding, for example `%40` for `@`.
    name = urllib.parse.unquote(urn[len(_OWNER_PREFIX) :])
    if not name or name in seen:
      continue
    seen.add(name)
    identity = {"role": "owner", "name": name}
    if "@" in name:
      identity["id"] = name
    identities.append(identity)
  return {"identities": identities} if identities else None


def business_tags(
    aspects: Mapping[str, model.Aspect],
) -> Mapping[str, Any] | None:
  """Maps the tags of an entity to the data of the `business-tags` aspect.

  Only for a source whose tags are the source system's own. A tag `key:value`
  gives a key and a value; any other tag is a key with an empty value.

  Args:
    aspects: The aspects of the entity.

  Returns:
    The data, or None if the entity has no tags: the aspect is then left out.
  """
  tags = []
  seen: set[tuple[str, str]] = set()
  for tag in _list(aspects.get("globalTags", {}), "tags"):
    urn = tag.get("tag") if isinstance(tag, Mapping) else None
    if not isinstance(urn, str) or not urn.startswith(_TAG_PREFIX):
      continue
    decoded = urllib.parse.unquote(urn[len(_TAG_PREFIX) :])
    key, _, value = decoded.partition(":")
    if key and (key, value) not in seen:
      seen.add((key, value))
      tags.append({"tagKey": key, "tagValue": value})
  return {"tags": tags} if tags else None


def names(value: str) -> list[Mapping[str, str]]:
  """Returns the named items of a chart from the extractor's list of names.

  The extractor writes the measures and the dimensions of a chart as a JSON
  array or as names joined with `, `. A name that itself holds `, ` is split:
  the joined form does not say where a name ends.

  Args:
    value: The list as the extractor writes it.

  Returns:
    One `{"name": ...}` for each name, in order, each name once.
  """
  value = value.strip()
  items: Sequence[Any] = value.split(", ")
  if value.startswith("["):
    try:
      parsed = json.loads(value)
    except (json.JSONDecodeError, RecursionError):
      parsed = None
    if isinstance(parsed, list):
      items = parsed
  result: list[Mapping[str, str]] = []
  seen: set[str] = set()
  for item in items:
    if item is None or isinstance(item, (Mapping, list)):
      continue
    name = str(item).strip()
    if name and name not in seen:
      seen.add(name)
      result.append({"name": name})
  return result


def chart(
    *,
    chart_type: Any = None,
    measures: str | None = None,
    dimensions: str | None = None,
    query_language: Any = None,
) -> Mapping[str, Any] | None:
  """Returns the data of the `chart` aspect, without its empty parts.

  Args:
    chart_type: The kind of visualization, as the extractor names it.
    measures: The extractor's list of the chart's measures.
    dimensions: The extractor's list of the chart's dimensions.
    query_language: The language of the chart's query.

  Returns:
    The data, or None if every part is empty: the aspect is then left out.
  """
  data: dict[str, Any] = {}
  if text(chart_type):
    data["chartType"] = chart_type
  if measures and (measure_names := names(measures)):
    data["measures"] = measure_names
  if dimensions and (dimension_names := names(dimensions)):
    data["dimensions"] = dimension_names
  if text(query_language):
    data["queryLanguage"] = query_language
  return data or None


def add_aspect(
    aspects: dict[str, Mapping[str, Any]],
    aspect_id: str,
    data: Mapping[str, Any] | None,
) -> None:
  """Adds `data` to `aspects` under `aspect_id` if `data` is not None."""
  if data is not None:
    aspects[aspect_id] = data


def schema(
    aspects: Mapping[str, model.Aspect],
    *,
    semantic_from_tags: bool = False,
    description_transform: Callable[[str], str | None] | None = None,
) -> tuple[model.Schema | None, tuple[str, ...]]:
  """Maps the fields of a dataset to its schema.

  A field has no mode: the extractor's `nullable` is false whenever a source
  does not report it, so it says nothing about the source. Without a native
  type, the field's data type repeats its metadata type; DataHub's own name of
  the type is not written. A field that the extractor lists more than once is
  one field, with the facts and at the place of the last listing.

  Args:
    aspects: The aspects of the dataset.
    semantic_from_tags: Whether the source labels a field as a dimension or a
      measure with a tag of that name on the field.
    description_transform: Optional transform applied to each non-empty field
      description before UTF-16 truncation.

  Returns:
    `(schema, omitted_only)`. When at least one field survives, returns
    `(Schema, ())` with any omitted paths recorded on `Schema.omitted_paths`.
    When no field survives, returns `(None, omitted)`: the schema aspect is
    left out and `omitted` is passed to `SourceObject.omitted_schema_fields` so
    the core writes `schema_fields_omitted` and counts them in the summary.
  """
  flat_fields = [
      schema_tree.FlatField((field["fieldPath"],), field["fieldPath"], field)
      for field in _list(aspects.get("schemaMetadata", {}), "fields")
      if isinstance(field, Mapping) and isinstance(field.get("fieldPath"), str)
  ]
  nodes, omitted = schema_tree.build(flat_fields)
  if not nodes:
    return None, omitted
  return (
      model.Schema(
          tuple(
              _schema_field(
                  node.payload, semantic_from_tags, description_transform
              )
              for node in nodes
          ),
          omitted,
      ),
      (),
  )


def _schema_field(
    field: Mapping[str, Any],
    semantic_from_tags: bool,
    description_transform: Callable[[str], str | None] | None = None,
) -> model.SchemaField:
  """Maps one field of the extractor's schema."""
  metadata_type = _METADATA_TYPES.get(_type_class(field), "OTHER")
  description = text(field.get("description"))
  if description is not None and description_transform is not None:
    description = text(description_transform(description))
  if description is not None:
    description = text(
        import_items.truncate_description(description, _MAX_FIELD_DESCRIPTION)
    )
  return model.SchemaField(
      name=field["fieldPath"],
      data_type=text(field.get("nativeDataType")) or metadata_type,
      metadata_type=metadata_type,
      mode=None,
      annotations={},
      description=description,
      semantic=_semantic(field) if semantic_from_tags else None,
  )


def references(info: Mapping[str, Any], listed: str, edges: str) -> list[str]:
  """Returns the URNs that an info aspect refers to.

  The extractor names the charts of a dashboard, and the datasets of a chart,
  in a list of URNs or in a list of edges, depending on the source and its
  version.

  Args:
    info: The `dashboardInfo` or `chartInfo` aspect.
    listed: Name of the list of URNs, for example `charts`.
    edges: Name of the list of edges, for example `chartEdges`.

  Returns:
    The URNs, in order, each one once.
  """
  urns: list[str] = []
  seen: set[str] = set()
  for item in _list(info, listed):
    # In a record of one entity with several aspects, a URN is `{"string": ..}`.
    urn = item.get("string") if isinstance(item, Mapping) else item
    if isinstance(urn, str) and urn not in seen:
      seen.add(urn)
      urns.append(urn)
  for edge in _list(info, edges):
    urn = edge.get("destinationUrn") if isinstance(edge, Mapping) else None
    if isinstance(urn, str) and urn not in seen:
      seen.add(urn)
      urns.append(urn)
  return urns


def links(
    entities: Sequence[model.Entity],
    objects: Mapping[str | None, model.SourceObject],
) -> tuple[model.Link, ...]:
  """Returns the references of dashboards to charts and of charts to datasets.

  A chart can also name what it reads outside the source system, such as a
  warehouse table. That is not an object of this run, so it is no end of a
  link.

  Args:
    entities: Every entity in the extractor's output.
    objects: The objects that the entities were mapped to, by URN.
  """
  found = []
  for entity in entities:
    if entity.urn not in objects:
      continue
    if entity.entity_type == "dashboard":
      targets = references(
          entity.aspects.get("dashboardInfo", {}), "charts", "chartEdges"
      )
      level = bi.CHART
    elif entity.entity_type == "chart":
      targets = references(
          entity.aspects.get("chartInfo", {}), "inputs", "inputEdges"
      )
      level = bi.DATASET
    else:
      continue
    for target in targets:
      if target in objects and objects[target].level == level:
        found.append(model.Link(entity.urn, target))
  return tuple(found)


def own_id(urn: str, prefix: str, key: str) -> str | None:
  """Returns the ID in a URN, without the key that the extractor adds.

  Several BI extractors put the recipe's `platform_instance` and a period in
  front of the source system's ID in their identifiers.

  Args:
    urn: The URN, for example `urn:li:chart:(grafana,KEY.UID.3)`.
    prefix: What precedes the key, for example `urn:li:chart:(grafana,`.
    key: The top-level key.

  Returns:
    The ID, `UID.3`, or None if the URN is not of that form: it starts with
    something else, or it has a further part after the ID.
  """
  start = f"{prefix}{key}."
  if not urn.startswith(start) or not urn.endswith(")"):
    return None
  found = urn[len(start) : -1]
  if not found or "," in found or ")" in found:
    return None
  return found


def shared_aspects(entity: model.Entity) -> dict[str, Mapping[str, Any]]:
  """Returns the owners and the tags of an entity, as aspects.

  Only for a source whose tags are the source system's own.

  Args:
    entity: The entity.
  """
  aspects: dict[str, Mapping[str, Any]] = {}
  add_aspect(aspects, bi.CONTACTS_ASPECT, contacts(entity.aspects))
  add_aspect(aspects, bi.BUSINESS_TAGS_ASPECT, business_tags(entity.aspects))
  return aspects


def top_level(key: str, native_type: str) -> model.SourceObject:
  """Returns the instance of a BI source, which has the key as its name."""
  return model.SourceObject(
      level=bi.INSTANCE,
      name=key,
      native_type=native_type,
      properties={},
  )


def _semantic(field: Mapping[str, Any]) -> str | None:
  """Returns DIMENSION or MEASURE if a field has exactly one such tag."""
  found = set()
  for tag in _list(field.get("globalTags") or {}, "tags"):
    urn = tag.get("tag") if isinstance(tag, Mapping) else None
    if isinstance(urn, str):
      found.add(urn.rpartition(":")[2].upper())
  roles = found & _SEMANTICS
  return roles.pop() if len(roles) == 1 else None


def _type_class(field: Mapping[str, Any]) -> str:
  """Returns DataHub's class of a field's type, without its package."""
  outer = field.get("type")
  inner = outer.get("type") if isinstance(outer, Mapping) else None
  if not isinstance(inner, Mapping) or not inner:
    return ""
  return next(iter(inner)).rpartition(".")[2]


def _list(aspect: Any, name: str) -> list[Any]:
  value = aspect.get(name) if isinstance(aspect, Mapping) else None
  return value if isinstance(value, list) else []
