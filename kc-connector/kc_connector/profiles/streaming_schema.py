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

"""Shared schema, tag, host, and scalar helpers for streaming source profiles.

Kafka, Apache Pulsar, and Amazon Kinesis Data Streams all emit schemas via
DataHub's `schemaMetadata` aspect (`com.linkedin.schema.KafkaSchema`) and tags
via `globalTags`. Keeping the parsing here gives every streaming source the same
type mapping, enum/default extraction, and column-scoped tags. Host helpers for
fully qualified names live here too, but each profile decides how it treats
loopback addresses: Pulsar omits the fully qualified name for a loopback URL,
while Kafka keeps a loopback bootstrap address as it is.
"""

import ast
from collections.abc import Mapping, Sequence
import dataclasses
import ipaddress
import json
import re
from typing import Any
import urllib.parse

from kc_connector.core import model
from kc_connector.core import schema_tree

TAG_URN_PREFIX = "urn:li:tag:"
_SCHEMA_TYPE_PREFIX = "com.linkedin.schema."
_KAFKA_PLATFORM_SCHEMA_KEY = "com.linkedin.schema.KafkaSchema"
_MAX_HINT_VISITS = 60_000

_DEFAULT_VALUE_SUFFIX = re.compile(
    r"(?:\r?\n)?Field default value:\s*(.*)$", re.S
)
_PROTO_PACKAGE_RE = re.compile(r"^[ \t]*package\s+([A-Za-z0-9_.]+)\s*;", re.M)
_PROTO_TOKEN_RE = re.compile(
    r"\b(message|enum)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{|(\{)|(\})|([\"'])"
)
_PROTO_ENUM_VALUE_RE = re.compile(
    r"(?:^|;)\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*-?\d+"
)

_SCHEMA_FORMATS: Mapping[str, str] = {
    "AVRO": "AVRO",
    "PROTOBUF": "PROTOBUF",
    "JSON": "JSON",
}

# DataHub schema field type class (without `com.linkedin.schema.`) ->
# Knowledge Catalog metadataType. ArrayType is handled separately because an
# array of records with nested fields becomes STRUCT.
_METADATA_TYPES: Mapping[str, str] = {
    "StringType": "STRING",
    "NumberType": "NUMBER",
    "BooleanType": "BOOLEAN",
    "BytesType": "BYTES",
    "FixedType": "BYTES",
    "TimeType": "TIMESTAMP",
    "DateType": "DATETIME",
    "EnumType": "STRING",
    "RecordType": "STRUCT",
    "MapType": "OTHER",
    "UnionType": "OTHER",
    "NullType": "OTHER",
}


def is_loopback(host: str) -> bool:
  """Returns whether a host name or IP address refers to the local machine."""
  lowered = host.lower().rstrip(".")
  if lowered in ("localhost", "localhost.localdomain") or lowered.endswith(
      ".localhost"
  ):
    return True
  try:
    return ipaddress.ip_address(lowered).is_loopback
  except ValueError:
    return False


def fqn_host_from_url(url: Any) -> str | None:
  """Returns `host[:port]` from an HTTP(S) URL for FQNs, or None if loopback."""
  if not isinstance(url, str) or not url.strip():
    return None
  try:
    parsed = urllib.parse.urlparse(url.strip())
    host = parsed.hostname
    port = parsed.port
  except ValueError:
    return None
  if not host or is_loopback(host):
    return None
  formatted_host = f"[{host}]" if ":" in host else host
  return f"{formatted_host}:{port}" if port is not None else formatted_host


def parse_int(value: Any) -> int | None:
  """Parses an integer or numeric string, rejecting booleans."""
  if isinstance(value, bool):
    return None
  if isinstance(value, int):
    return value
  if isinstance(value, str):
    try:
      return int(value.strip())
    except ValueError:
      return None
  return None


def parse_bool(value: Any) -> bool | None:
  """Parses a boolean or `true`/`false` string."""
  if isinstance(value, bool):
    return value
  if isinstance(value, str):
    lowered = value.strip().lower()
    if lowered == "true":
      return True
    if lowered == "false":
      return False
  return None


def extract_tags(global_tags: Any) -> tuple[str, ...]:
  """Extracts tag names from DataHub's `globalTags` aspect without URNs."""
  if not isinstance(global_tags, Mapping):
    return ()
  raw_tags = global_tags.get("tags")
  if not isinstance(raw_tags, list):
    return ()
  seen: set[str] = set()
  tags: list[str] = []
  for item in raw_tags:
    if not isinstance(item, Mapping):
      continue
    urn = item.get("tag")
    if isinstance(urn, str) and urn.startswith(TAG_URN_PREFIX):
      name = urn[len(TAG_URN_PREFIX) :]
      if name and name not in seen:
        seen.add(name)
        tags.append(name)
  return tuple(tags)


def schema_format(raw: Any) -> str | None:
  """Maps DataHub's `documentSchemaType`/`keySchemaType` to `topic-config` enum."""
  if not isinstance(raw, str) or not raw.strip():
    return None
  return _SCHEMA_FORMATS.get(raw.strip().upper(), "OTHER")


def document_description(schema_metadata: Mapping[str, Any]) -> str | None:
  """Extracts top-level Avro `doc` or JSON Schema `description` from schema text."""
  kafka_schema = _kafka_platform_schema(schema_metadata)
  if not kafka_schema:
    return None
  fmt = schema_format(kafka_schema.get("documentSchemaType"))
  if fmt not in ("AVRO", "JSON"):
    return None
  doc_schema = kafka_schema.get("documentSchema")
  if not isinstance(doc_schema, str) or not doc_schema:
    return None
  try:
    parsed = json.loads(doc_schema)
  except json.JSONDecodeError:
    return None
  if not isinstance(parsed, Mapping):
    return None
  for key in ("doc", "description"):
    raw = parsed.get(key)
    if isinstance(raw, str) and raw.strip():
      return raw.strip()
  return None


@dataclasses.dataclass(frozen=True)
class ParsedSchema:
  """Result of parsing a DataHub `schemaMetadata` aspect for a streaming topic."""

  schema: model.Schema | None
  schema_config: dict[str, Any]
  schema_namespace: str | None
  column_tag_aspects: dict[str, dict[str, Any]]
  document_description: str | None


@dataclasses.dataclass(frozen=True)
class _ParsedPath:
  """One DataHub v2 field path split into plain segments and tokens."""

  segments: tuple[str, ...]
  type_tokens: tuple[str, ...]
  is_key: bool


@dataclasses.dataclass(frozen=True)
class _FieldFacts:
  """What DataHub and the schema definition say about one schema field."""

  data_type: str
  type_class: str
  description: str | None
  default_value: str | None = None
  annotations: Mapping[str, str] = dataclasses.field(default_factory=dict)


@dataclasses.dataclass(frozen=True)
class _DocumentHints:
  """Extra metadata parsed from the source schema document."""

  namespace: str | None = None
  description: str | None = None
  enum_values_by_path: Mapping[tuple[str, ...], str] = dataclasses.field(
      default_factory=dict
  )
  enum_values_by_type: Mapping[str, str] = dataclasses.field(
      default_factory=dict
  )
  defaults_by_path: Mapping[tuple[str, ...], str] = dataclasses.field(
      default_factory=dict
  )


def parse_schema(
    schema_metadata: Mapping[str, Any],
    *,
    schema_registry: str,
    value_subject: str | None = None,
    emit_when_empty_fields: bool = False,
    parse_json_as_avro_when_record: bool = False,
    extract_field_tags_from_json_props: bool = False,
) -> ParsedSchema | str | None:
  """Builds value schema, `topic-config` schema fields, namespace, and column tags.

  Args:
    schema_metadata: The `schemaMetadata` aspect JSON for one topic.
    schema_registry: `topic-config.schemaRegistry` enum value (e.g.,
      `CONFLUENT_SCHEMA_REGISTRY`, `PULSAR`, `GLUE_SCHEMA_REGISTRY`).
    value_subject: Optional `topic-config.valueSubject`.
    emit_when_empty_fields: If True, still return `schema_config` (with
      `schema=None`) when `schemaMetadata.fields` is empty (e.g., Pulsar
      Protobuf/primitive schemas that DataHub records without parsed fields).
    parse_json_as_avro_when_record: If True, treat `JSON` schemas shaped like
      Avro records (`type: "record"`, `fields: [...]`) as Avro for document
      hints (Pulsar JSON schemas use Avro JSON syntax).
    extract_field_tags_from_json_props: If True, also read Avro field `tags`
      from `field.jsonProps` when `field.globalTags` is absent (used by Glue
      Schema Registry in DataHub's Kinesis source).

  Returns:
    A `ParsedSchema`, an error string when `schemaMetadata` is malformed, or
    None when `schemaMetadata.fields` is empty and `emit_when_empty_fields` is
    False.
  """
  datahub_fields = schema_metadata.get("fields")
  if not isinstance(datahub_fields, list):
    return "the dataset's schema has no list of fields"

  kafka_schema = _kafka_platform_schema(schema_metadata)
  value_format = schema_format(kafka_schema.get("documentSchemaType"))
  doc_schema = kafka_schema.get("documentSchema")
  hints = _extract_document_hints(
      value_format,
      doc_schema if isinstance(doc_schema, str) else "",
      parse_json_as_avro_when_record=parse_json_as_avro_when_record,
  )

  if not datahub_fields and not emit_when_empty_fields:
    return None

  value_flat: list[schema_tree.FlatField] = []
  key_fields: list[dict[str, str]] = []
  field_tags_by_path: dict[tuple[str, ...], tuple[str, ...]] = {}
  for number, field in enumerate(datahub_fields, start=1):
    if not isinstance(field, dict):
      return f"field {number} of the dataset's schema is not a JSON object"
    raw_path = field.get("fieldPath")
    if not isinstance(raw_path, str) or not raw_path:
      return f"field {number} of the dataset's schema has no fieldPath"
    type_class = _type_class(field)
    if type_class is None:
      return f"field {number} of the dataset's schema has no type"

    parsed_path = _parse_v2_path(raw_path)
    is_key = parsed_path.is_key or bool(field.get("isPartOfKey"))
    field_name = parsed_path.segments[-1] if parsed_path.segments else ""
    native_raw = field.get("nativeDataType")
    native_type = native_raw if isinstance(native_raw, str) else ""
    json_props = _parse_json_props(field.get("jsonProps"))
    data_type = _resolve_data_type(
        type_class, field_name, native_type, parsed_path.type_tokens, json_props
    )
    raw_desc = field.get("description")
    field_description = _clean_field_description(raw_desc)
    default_value = hints.defaults_by_path.get(parsed_path.segments)
    if default_value is None:
      default_value = _extract_default_from_description(raw_desc)

    annotations: dict[str, str] = {}
    if type_class == "EnumType":
      enum_vals = _lookup_enum_values(
          hints, parsed_path.segments, native_type, parsed_path.type_tokens
      )
      if enum_vals:
        annotations["enum_values"] = enum_vals

    if is_key:
      if parsed_path.segments:
        key_meta, key_mode = _metadata_type_and_mode(
            type_class, has_children=False
        )
        key_fields.append({
            "name": ".".join(parsed_path.segments),
            "dataType": data_type,
            "metadataType": key_meta,
            "mode": key_mode,
        })
    else:
      field_tags = extract_tags(field.get("globalTags"))
      if not field_tags and extract_field_tags_from_json_props:
        field_tags = _extract_json_props_tags(json_props)
      if field_tags and parsed_path.segments:
        field_tags_by_path[parsed_path.segments] = field_tags
      value_flat.append(
          schema_tree.FlatField(
              segments=parsed_path.segments,
              raw_path=(
                  ".".join(parsed_path.segments)
                  if parsed_path.segments
                  else raw_path
              ),
              payload=_FieldFacts(
                  data_type,
                  type_class,
                  field_description,
                  default_value,
                  annotations,
              ),
          )
      )

  value_schema: model.Schema | None = None
  column_tag_aspects: dict[str, dict[str, Any]] = {}
  if value_flat:
    nodes, omitted = schema_tree.build(value_flat)
    value_schema = model.Schema(
        tuple(_schema_field(node) for node in nodes), omitted
    )
    kept_paths = _schema_field_paths(value_schema.fields)
    for path, tags in field_tags_by_path.items():
      if path in kept_paths:
        aspect_key = f"business-tags@Schema.{'.'.join(path)}"
        column_tag_aspects[aspect_key] = {
            "tags": [{"tagKey": tag, "tagValue": ""} for tag in tags]
        }

  schema_config: dict[str, Any] = {"schemaRegistry": schema_registry}
  if value_subject:
    schema_config["valueSubject"] = value_subject
  if value_format is not None:
    schema_config["valueFormat"] = value_format
  key_format = schema_format(kafka_schema.get("keySchemaType"))
  if key_format is not None:
    schema_config["keyFormat"] = key_format
  if key_fields:
    schema_config["keyFields"] = key_fields

  return ParsedSchema(
      schema=value_schema,
      schema_config=schema_config,
      schema_namespace=hints.namespace,
      column_tag_aspects=column_tag_aspects,
      document_description=hints.description,
  )


def _kafka_platform_schema(
    schema_metadata: Mapping[str, Any],
) -> Mapping[str, Any]:
  platform_schema = schema_metadata.get("platformSchema")
  kafka_schema = (
      platform_schema.get(_KAFKA_PLATFORM_SCHEMA_KEY)
      if isinstance(platform_schema, Mapping)
      else None
  )
  return kafka_schema if isinstance(kafka_schema, Mapping) else {}


def _extract_json_props_tags(json_props: Mapping[str, Any]) -> tuple[str, ...]:
  raw = json_props.get("tags")
  if not isinstance(raw, list):
    return ()
  seen: set[str] = set()
  tags: list[str] = []
  for item in raw:
    if isinstance(item, str) and item.strip() and item.strip() not in seen:
      cleaned = item.strip()
      seen.add(cleaned)
      tags.append(cleaned)
  return tuple(tags)


def _schema_field_paths(
    fields: Sequence[model.SchemaField],
) -> set[tuple[str, ...]]:
  """Collects every kept field path in a built schema tree without recursion."""
  paths: set[tuple[str, ...]] = set()
  pending: list[tuple[model.SchemaField, tuple[str, ...]]] = [
      (field, ()) for field in fields
  ]
  while pending:
    field, prefix = pending.pop()
    path = (*prefix, field.name)
    paths.add(path)
    for child in field.fields:
      pending.append((child, path))
  return paths


def _extract_document_hints(
    value_format: str | None,
    doc_schema: str,
    *,
    parse_json_as_avro_when_record: bool = False,
) -> _DocumentHints:
  """Extracts namespace, description, enum symbols, and defaults from schema."""
  if not doc_schema:
    return _DocumentHints()
  if value_format == "PROTOBUF":
    stripped = _strip_proto_comments(doc_schema)
    pkg_match = _PROTO_PACKAGE_RE.search(stripped)
    namespace = pkg_match.group(1) if pkg_match else None
    enum_by_type = _extract_proto_enums_from_stripped(stripped, namespace)
    return _DocumentHints(namespace=namespace, enum_values_by_type=enum_by_type)
  if value_format in ("AVRO", "JSON"):
    try:
      parsed = json.loads(doc_schema)
    except json.JSONDecodeError:
      return _DocumentHints()
    if not isinstance(parsed, Mapping):
      return _DocumentHints()
    if value_format == "AVRO" or (
        parse_json_as_avro_when_record
        and parsed.get("type") == "record"
        and isinstance(parsed.get("fields"), list)
    ):
      return _extract_avro_hints(parsed)
    return _extract_json_schema_hints(parsed)
  return _DocumentHints()


def _advance_past_string(text: str, start: int) -> int:
  """Returns the index immediately after a quoted string starting at `start`."""
  quote = text[start]
  length = len(text)
  idx = start + 1
  while idx < length:
    ch = text[idx]
    if ch == "\\":
      idx = min(idx + 2, length)
    elif ch == quote:
      return idx + 1
    elif ch == "\n":
      return idx
    else:
      idx += 1
  return length


def _strip_proto_comments(doc_schema: str) -> str:
  """Strips Protobuf `//` and `/* ... */` comments in linear time.

  Preserves comment-like sequences inside single- and double-quoted string
  literals (handling backslash escapes).

  Args:
    doc_schema: Raw Protobuf schema document text.

  Returns:
    The schema text with line and block comments removed.
  """
  out: list[str] = []
  length = len(doc_schema)
  idx = 0
  chunk_start = 0
  while idx < length:
    ch = doc_schema[idx]
    if ch == '"' or ch == "'":
      idx = _advance_past_string(doc_schema, idx)
    elif ch == "/" and idx + 1 < length:
      nxt = doc_schema[idx + 1]
      if nxt == "/":
        out.append(doc_schema[chunk_start:idx])
        newline = doc_schema.find("\n", idx + 2)
        if newline == -1:
          chunk_start = length
          break
        idx = newline
        chunk_start = idx
      elif nxt == "*":
        out.append(doc_schema[chunk_start:idx])
        end = doc_schema.find("*/", idx + 2)
        if end == -1:
          chunk_start = length
          break
        out.append("\n" if doc_schema.find("\n", idx + 2, end) != -1 else " ")
        idx = end + 2
        chunk_start = idx
      else:
        idx += 1
    else:
      idx += 1
  if chunk_start < length:
    out.append(doc_schema[chunk_start:])
  return "".join(out)


def _extract_proto_enums(
    doc_schema: str, namespace: str | None
) -> dict[str, str]:
  """Extracts scoped Protobuf enum symbols, dropping colliding short names."""
  return _extract_proto_enums_from_stripped(
      _strip_proto_comments(doc_schema), namespace
  )


def _extract_proto_enums_from_stripped(
    stripped: str, namespace: str | None
) -> dict[str, str]:
  """Extracts scoped Protobuf enum symbols from comment-stripped schema text."""
  enum_by_type: dict[str, str] = {}
  short_names: dict[str, str] = {}
  ambiguous_short: set[str] = set()
  block_stack: list[str | None] = []
  pos = 0
  length = len(stripped)
  while True:
    match = _PROTO_TOKEN_RE.search(stripped, pos)
    if match is None:
      break
    kind, name, open_brace, close_brace, quote = match.groups()
    if quote:
      pos = _advance_past_string(stripped, match.start())
    elif kind == "message":
      block_stack.append(name)
      pos = match.end()
    elif kind == "enum":
      depth = 1
      idx = match.end()
      chunk_start = idx
      body_parts: list[str] = []
      while idx < length and depth > 0:
        ch = stripped[idx]
        if ch == '"' or ch == "'":
          body_parts.append(stripped[chunk_start:idx])
          idx = _advance_past_string(stripped, idx)
          chunk_start = idx
          continue
        if ch == "{":
          depth += 1
        elif ch == "}":
          depth -= 1
        idx += 1
      body_end = idx - 1 if depth == 0 else idx
      if chunk_start < body_end:
        body_parts.append(stripped[chunk_start:body_end])
      body = "".join(body_parts)
      symbols = _PROTO_ENUM_VALUE_RE.findall(body)
      if symbols:
        formatted = ", ".join(symbols)
        scope = [s for s in block_stack if s is not None]
        qualified = ".".join((*scope, name))
        enum_by_type[qualified] = formatted
        if namespace:
          enum_by_type[f"{namespace}.{qualified}"] = formatted
        if name in ambiguous_short:
          pass
        elif name in short_names and short_names[name] != formatted:
          ambiguous_short.add(name)
          del short_names[name]
        else:
          short_names[name] = formatted
      pos = idx
    elif open_brace:
      block_stack.append(None)
      pos = match.end()
    elif close_brace:
      if block_stack:
        block_stack.pop()
      pos = match.end()
  for name, formatted in short_names.items():
    enum_by_type.setdefault(name, formatted)
  return enum_by_type


def _extract_avro_hints(schema_obj: Mapping[str, Any]) -> _DocumentHints:
  """Walks an Avro record schema for namespace, doc, enum symbols, defaults."""
  raw_ns = schema_obj.get("namespace")
  namespace = (
      raw_ns.strip() if isinstance(raw_ns, str) and raw_ns.strip() else None
  )
  raw_doc = schema_obj.get("doc")
  description = (
      raw_doc.strip() if isinstance(raw_doc, str) and raw_doc.strip() else None
  )
  enum_by_path: dict[tuple[str, ...], str] = {}
  enum_by_type: dict[str, str] = {}
  defaults_by_path: dict[tuple[str, ...], str] = {}
  # Fields whose type is a named type referenced by name, such as an enum
  # defined by an earlier field: (path, referenced name).
  name_refs: list[tuple[tuple[str, ...], str]] = []

  def add_name_ref(path: tuple[str, ...], ref: str) -> None:
    if len(name_refs) < schema_tree.MAX_FIELDS:
      name_refs.append((path, ref))

  # Stack entries are (is_record, value, path). Children are pushed in reverse
  # so earlier fields/branches are visited first.
  stack: list[tuple[bool, Any, tuple[str, ...]]] = [(True, schema_obj, ())]
  visits = 0
  while stack and visits < _MAX_HINT_VISITS:
    if (
        len(defaults_by_path) >= schema_tree.MAX_FIELDS
        and len(enum_by_path) >= schema_tree.MAX_FIELDS
    ):
      break
    visits += 1
    is_record, current, path = stack.pop()
    if is_record:
      fields = current.get("fields") if isinstance(current, Mapping) else None
      if not isinstance(fields, list):
        continue
      children: list[tuple[bool, Any, tuple[str, ...]]] = []
      for field in fields:
        if visits >= _MAX_HINT_VISITS:
          break
        if (
            len(defaults_by_path) >= schema_tree.MAX_FIELDS
            and len(enum_by_path) >= schema_tree.MAX_FIELDS
        ):
          break
        visits += 1
        if not isinstance(field, Mapping):
          continue
        name = field.get("name")
        if not isinstance(name, str) or not name:
          continue
        field_path = (*path, name)
        if len(field_path) > schema_tree.MAX_DEPTH:
          continue
        if (
            "default" in field
            and len(defaults_by_path) < schema_tree.MAX_FIELDS
        ):
          defaults_by_path[field_path] = _format_default(field["default"])
        field_type = field.get("type")
        if isinstance(field_type, (list, Mapping)):
          children.append((False, field_type, field_path))
        elif isinstance(field_type, str):
          add_name_ref(field_path, field_type)
      stack.extend(reversed(children))
    elif isinstance(current, list):
      branches: list[tuple[bool, Any, tuple[str, ...]]] = []
      for branch in current:
        if visits >= _MAX_HINT_VISITS:
          break
        visits += 1
        if isinstance(branch, (list, Mapping)):
          branches.append((False, branch, path))
        elif isinstance(branch, str):
          add_name_ref(path, branch)
      stack.extend(reversed(branches))
    elif isinstance(current, Mapping):
      kind = current.get("type")
      if kind == "record":
        stack.append((True, current, path))
      elif kind == "enum":
        symbols = current.get("symbols")
        if (
            isinstance(symbols, list)
            and all(isinstance(s, str) for s in symbols)
            and len(enum_by_path) < schema_tree.MAX_FIELDS
        ):
          enum_by_path[path] = ", ".join(symbols)
        # A later field may reference a named enum by its name or full name
        # instead of repeating its definition.
        enum_name = current.get("name")
        if (
            isinstance(symbols, list)
            and all(isinstance(s, str) for s in symbols)
            and isinstance(enum_name, str)
            and enum_name
            and len(enum_by_type) < schema_tree.MAX_FIELDS
        ):
          formatted = ", ".join(symbols)
          raw_enum_ns = current.get("namespace")
          enum_ns = (
              raw_enum_ns.strip()
              if isinstance(raw_enum_ns, str) and raw_enum_ns.strip()
              else namespace
          )
          enum_by_type.setdefault(enum_name, formatted)
          if "." not in enum_name and enum_ns:
            enum_by_type.setdefault(f"{enum_ns}.{enum_name}", formatted)
      elif kind == "array":
        items = current.get("items")
        if isinstance(items, (list, Mapping)):
          stack.append((False, items, path))
        elif isinstance(items, str):
          add_name_ref(path, items)
      elif kind == "map":
        values = current.get("values")
        if isinstance(values, (list, Mapping)):
          stack.append((False, values, path))
        elif isinstance(values, str):
          add_name_ref(path, values)

  for path, ref in name_refs:
    if path in enum_by_path or len(enum_by_path) >= schema_tree.MAX_FIELDS:
      continue
    symbols_text = enum_by_type.get(ref)
    if symbols_text is None and namespace and "." not in ref:
      symbols_text = enum_by_type.get(f"{namespace}.{ref}")
    if symbols_text is not None:
      enum_by_path[path] = symbols_text

  return _DocumentHints(
      namespace=namespace,
      description=description,
      enum_values_by_path=enum_by_path,
      enum_values_by_type=enum_by_type,
      defaults_by_path=defaults_by_path,
  )


def _extract_json_schema_hints(schema_obj: Mapping[str, Any]) -> _DocumentHints:
  """Walks a JSON Schema object for description, enum values, and defaults."""
  raw_desc = schema_obj.get("description")
  description = (
      raw_desc.strip()
      if isinstance(raw_desc, str) and raw_desc.strip()
      else None
  )
  enum_by_path: dict[tuple[str, ...], str] = {}
  defaults_by_path: dict[tuple[str, ...], str] = {}
  defs = schema_obj.get("definitions") or schema_obj.get("$defs") or {}
  if not isinstance(defs, Mapping):
    defs = {}

  def resolve_ref(node: Any) -> tuple[Any, str | None]:
    if isinstance(node, Mapping) and isinstance(node.get("$ref"), str):
      ref = node["$ref"]
      for prefix in ("#/definitions/", "#/$defs/"):
        if ref.startswith(prefix):
          ref_name = ref[len(prefix) :]
          target = defs.get(ref_name)
          if isinstance(target, Mapping):
            return target, ref_name
    return node, None

  stack: list[tuple[Any, tuple[str, ...], frozenset[int]]] = [
      (schema_obj, (), frozenset())
  ]
  visits = 0
  while stack and visits < _MAX_HINT_VISITS:
    if (
        len(defaults_by_path) >= schema_tree.MAX_FIELDS
        and len(enum_by_path) >= schema_tree.MAX_FIELDS
    ):
      break
    visits += 1
    node, prefix, seen = stack.pop()
    node, _ = resolve_ref(node)
    if not isinstance(node, Mapping) or id(node) in seen:
      continue
    seen = seen | {id(node)}
    props = node.get("properties")
    if not isinstance(props, Mapping):
      continue
    next_items: list[tuple[Any, tuple[str, ...], frozenset[int]]] = []
    for name, prop in props.items():
      if visits >= _MAX_HINT_VISITS:
        break
      if (
          len(defaults_by_path) >= schema_tree.MAX_FIELDS
          and len(enum_by_path) >= schema_tree.MAX_FIELDS
      ):
        break
      visits += 1
      if not isinstance(name, str) or not isinstance(prop, Mapping):
        continue
      path = (*prefix, name)
      if len(path) > schema_tree.MAX_DEPTH:
        continue
      resolved, _ = resolve_ref(prop)
      if not isinstance(resolved, Mapping):
        continue
      if len(defaults_by_path) < schema_tree.MAX_FIELDS:
        if "default" in prop:
          defaults_by_path[path] = _format_default(prop["default"])
        elif "default" in resolved:
          defaults_by_path[path] = _format_default(resolved["default"])
      enum_vals = resolved.get("enum")
      if (
          isinstance(enum_vals, list)
          and enum_vals
          and len(enum_by_path) < schema_tree.MAX_FIELDS
      ):
        enum_by_path[path] = ", ".join(str(v) for v in enum_vals)
      if len(path) >= schema_tree.MAX_DEPTH:
        continue
      json_type = resolved.get("type")
      json_types = (
          set(t for t in json_type if isinstance(t, str))
          if isinstance(json_type, list)
          else {json_type}
      )
      if "object" in json_types or "properties" in resolved:
        next_items.append((resolved, path, seen))
      elif "array" in json_types and isinstance(
          resolved.get("items"), Mapping
      ):
        item_node, ref_name = resolve_ref(resolved["items"])
        if isinstance(item_node, Mapping):
          next_items.append((item_node, path, seen))
          if ref_name:
            next_items.append((item_node, (*path, ref_name), seen))
    stack.extend(reversed(next_items))

  return _DocumentHints(
      description=description,
      enum_values_by_path=enum_by_path,
      defaults_by_path=defaults_by_path,
  )


def _format_default(value: Any) -> str:
  if isinstance(value, str):
    return value
  return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def _lookup_enum_values(
    hints: _DocumentHints,
    segments: tuple[str, ...],
    native_type: str,
    type_tokens: Sequence[str],
) -> str | None:
  """Looks up comma-separated enum symbols for a field path or enum type."""
  if segments in hints.enum_values_by_path:
    return hints.enum_values_by_path[segments]
  candidates: list[str] = []
  if native_type:
    candidates.append(native_type.lstrip("."))
  for token in reversed(type_tokens):
    candidates.append(token.lstrip("."))
  for candidate in candidates:
    if candidate in hints.enum_values_by_type:
      return hints.enum_values_by_type[candidate]
  for candidate in candidates:
    short = candidate.rsplit(".", 1)[-1]
    if short in hints.enum_values_by_type:
      return hints.enum_values_by_type[short]
  return None


def _extract_default_from_description(raw: Any) -> str | None:
  if not isinstance(raw, str):
    return None
  match = _DEFAULT_VALUE_SUFFIX.search(raw)
  if match:
    val = match.group(1).strip()
    return val or None
  return None


def _type_class(field: Mapping[str, Any]) -> str | None:
  """Returns the short DataHub schema type class name, or None."""
  outer = field.get("type")
  wrapper = outer.get("type") if isinstance(outer, Mapping) else None
  if not isinstance(wrapper, Mapping) or len(wrapper) != 1:
    return None
  key = next(iter(wrapper))
  if not isinstance(key, str) or not key:
    return None
  return key.removeprefix(_SCHEMA_TYPE_PREFIX)


def _split_v2_parts(raw_path: str) -> Sequence[str]:
  """Splits a DataHub v2 fieldPath on `.` outside `[...]` brackets."""
  parts: list[str] = []
  current: list[str] = []
  depth = 0
  for char in raw_path:
    if char == "[":
      depth += 1
      current.append(char)
    elif char == "]":
      depth = max(0, depth - 1)
      current.append(char)
    elif char == "." and depth == 0:
      parts.append("".join(current))
      current = []
    else:
      current.append(char)
  parts.append("".join(current))
  return parts


def _parse_v2_path(raw_path: str) -> _ParsedPath:
  """Strips DataHub v2 `[version=2.0]`/`[type=...]`/`[key=True]` tokens."""
  segments: list[str] = []
  type_tokens: list[str] = []
  is_key = False
  for part in _split_v2_parts(raw_path):
    if part.startswith("[") and part.endswith("]"):
      inner = part[1:-1]
      if inner == "key=True":
        is_key = True
      elif inner.startswith("type="):
        type_tokens.append(inner[len("type=") :])
    else:
      segments.append(part)
  return _ParsedPath(tuple(segments), tuple(type_tokens), is_key)


def _parse_json_props(raw: Any) -> Mapping[str, Any]:
  if isinstance(raw, Mapping):
    return raw
  if isinstance(raw, str) and raw.strip():
    try:
      parsed = json.loads(raw)
      if isinstance(parsed, Mapping):
        return parsed
    except json.JSONDecodeError:
      return {}
  return {}


def _normalize_native_type(native_type: str) -> str:
  """Unwraps Python-list-stringified JSON Schema unions like `['integer', 'null']`."""
  stripped = native_type.strip()
  if not (stripped.startswith("[") and stripped.endswith("]")):
    return native_type
  try:
    parsed = ast.literal_eval(stripped)
  except (SyntaxError, ValueError):
    return native_type
  if (
      not isinstance(parsed, list)
      or not parsed
      or not all(isinstance(item, str) and item.strip() for item in parsed)
  ):
    return native_type
  non_null = [item.strip() for item in parsed if item.strip().lower() != "null"]
  if not non_null:
    return "null"
  return " | ".join(non_null)


def _resolve_data_type(
    type_class: str,
    field_name: str,
    native_type: str,
    type_tokens: Sequence[str],
    json_props: Mapping[str, Any],
) -> str:
  """Resolves the source-system dataType string for a schema field."""
  native_type = _normalize_native_type(native_type)
  if type_class == "ArrayType":
    return "array"
  if type_class == "MapType":
    if native_type and native_type != field_name:
      return native_type
    if "map" in type_tokens:
      idx = len(type_tokens) - 1 - list(reversed(type_tokens)).index("map")
      if idx + 1 < len(type_tokens):
        return f"map<string,{type_tokens[idx + 1]}>"
    return "map"
  if type_class == "EnumType":
    if (
        native_type
        and native_type != field_name
        and native_type.lower() != "enum"
    ):
      return f"enum {native_type}"
    return "enum"
  if type_class == "UnionType":
    if native_type and native_type != field_name:
      return native_type
    return "union"
  if type_class == "RecordType":
    if native_type and native_type != field_name:
      return native_type
    return type_tokens[-1] if type_tokens else "record"

  # Scalar types: DataHub's Avro extractor puts the field name into
  # nativeDataType, so fall back to the last `[type=...]` token when that
  # happens.
  if native_type and native_type != field_name:
    base = native_type
  elif type_tokens:
    base = type_tokens[-1]
  else:
    base = native_type or "unknown"

  logical_type = json_props.get("logicalType")
  if isinstance(logical_type, str) and logical_type:
    if logical_type == "decimal" and "precision" in json_props:
      precision = json_props["precision"]
      scale = json_props.get("scale", 0)
      return f"{base} (decimal({precision},{scale}))"
    return f"{base} ({logical_type})"
  return base


def _metadata_type_and_mode(
    type_class: str, has_children: bool
) -> tuple[str, str]:
  """Maps a DataHub type class to Knowledge Catalog `(metadataType, mode)`."""
  if type_class == "ArrayType":
    return ("STRUCT" if has_children else "OTHER", "REPEATED")
  # A field with nested fields must be a STRUCT, also for a union (such as a
  # Protobuf `oneof`) whose branches are its nested fields.
  if has_children:
    return ("STRUCT", "NULLABLE")
  if type_class == "UnionType":
    return ("OTHER", "NULLABLE")
  return (_METADATA_TYPES.get(type_class, "OTHER"), "NULLABLE")


def _build_schema_field(
    node: schema_tree.Node, children: tuple[model.SchemaField, ...]
) -> model.SchemaField:
  """Builds one `SchemaField` from `node` and its already-built children."""
  facts = node.payload
  if facts is None:
    return model.SchemaField(
        name=node.name,
        data_type="record",
        metadata_type="STRUCT",
        mode="NULLABLE",
        annotations={},
        fields=children,
    )
  metadata_type, mode = _metadata_type_and_mode(
      facts.type_class, has_children=bool(children)
  )
  return model.SchemaField(
      name=node.name,
      data_type=facts.data_type,
      metadata_type=metadata_type,
      mode=mode,
      annotations=dict(facts.annotations),
      fields=children,
      description=facts.description,
      default_value=facts.default_value,
  )


def _schema_field(node: schema_tree.Node) -> model.SchemaField:
  """Builds a `SchemaField` tree from `schema_tree.Node` without recursion."""
  stack: list[tuple[schema_tree.Node, bool]] = [(node, False)]
  built: list[model.SchemaField] = []
  while stack:
    current, expanded = stack.pop()
    if expanded:
      child_count = len(current.children)
      children = tuple(built[-child_count:])
      del built[-child_count:]
      built.append(_build_schema_field(current, children))
    elif not current.children:
      built.append(_build_schema_field(current, ()))
    else:
      stack.append((current, True))
      for child in reversed(current.children):
        stack.append((child, False))
  return built[0]


def _clean_field_description(raw: Any) -> str | None:
  """Returns the schema field description without DataHub's default-value note."""
  if not isinstance(raw, str):
    return None
  cleaned = _DEFAULT_VALUE_SUFFIX.sub("", raw).strip()
  return cleaned or None
