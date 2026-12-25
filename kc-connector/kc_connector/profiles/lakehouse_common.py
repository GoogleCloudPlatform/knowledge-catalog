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

"""Shared helpers for lakehouse, metastore, and object storage profiles.

Implements the shared rules of the lakehouse metamodel:
- Container-chain resolution (names are never split on `.` or `/`).
- Storage URI and `locationFqn` normalization across catalog and storage planes.
- `table-details`, `data-layout`, `table-snapshot`, `storage`, `contacts`, and
  `business-tags` aspect builders with `OTHER` + `native*` enum handling.
- Strict property allow-listing and view-SQL omission security guardrails.
- Schema parsing (DataHub v2 field paths, plain names, and dotted JSON paths)
  routed through `schema_tree.build()`.
"""

from collections.abc import Callable, Mapping, Sequence
import dataclasses
import ipaddress
import re
import types
from typing import Any
import urllib.parse

from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import schema_tree
from kc_connector.profiles import bi_common
from kc_connector.profiles import streaming_schema

# Knowledge Catalog limit for a schema field description.
_MAX_FIELD_DESCRIPTION = 1024
_SCHEMA_TYPE_PREFIXES = (
    "com.linkedin.schema.",
    "com.linkedin.pegasus2avro.schema.",
)
_MAX_CONTAINER_DEPTH = 64
_MAX_LABELS = 64
_LABEL_PATTERN = re.compile(r"[a-z][a-z0-9_-]{0,62}")
_LABEL_VALUE_PATTERN = re.compile(r"[a-z0-9_-]{0,63}")

# DataHub schema field type class -> Knowledge Catalog metadataType.
METADATA_TYPES: Mapping[str, str] = types.MappingProxyType({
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
})

TABLE_FORMATS = frozenset({"HIVE", "ICEBERG", "DELTA", "HUDI", "OTHER"})
TABLE_TYPES = frozenset({"MANAGED", "EXTERNAL", "OTHER"})

# Defense-in-depth blocklist: view SQL text must never enter properties.
FORBIDDEN_VIEW_SQL_KEYS = frozenset({
    "view_definition",
    "vieworiginaltext",
    "viewexpandedtext",
    "sql",
    "query",
    "definition",
    "view_sql",
    "view_logic",
})

# Non-catalog DataHub entity types that lakehouse sources emit by default and
# profiles skip and count.
NON_CATALOG_ENTITY_TYPES = frozenset({
    "tag",
    "corpuser",
    "corpGroup",
    "dataHubExecutionRequest",
    "dataProcessInstance",
    "query",
    "assertion",
    "domain",
    "glossaryTerm",
})

# Common URI scheme -> 1P `storage.service` value.
_URI_SCHEME_TO_SERVICE: Mapping[str, str] = types.MappingProxyType({
    "s3": "S3",
    "s3a": "S3",
    "s3n": "S3",
    "abfs": "ABS",
    "abfss": "ABS",
    "wasb": "ABS",
    "wasbs": "ABS",
    "hdfs": "HDFS",
    "gs": "GCS",
    "gcs": "GCS",
    "file": "FILE",
})

# File extension -> 1P `storage.format` value.
FILE_EXTENSION_TO_FORMAT: Mapping[str, str] = types.MappingProxyType({
    "parquet": "PARQUET",
    "orc": "ORC",
    "avro": "AVRO",
    "csv": "CSV",
    "tsv": "CSV",
    "json": "JSON",
    "jsonl": "JSON",
    "ndjson": "JSON",
    "txt": "TEXT",
    "text": "TEXT",
})

# Glue / Hive InputFormat class -> 1P `storage.format` value.
INPUT_FORMAT_TO_STORAGE_FORMAT: Mapping[str, str] = types.MappingProxyType({
    "org.apache.hadoop.hive.ql.io.parquet.MapredParquetInputFormat": "PARQUET",
    "org.apache.hadoop.hive.ql.io.orc.OrcInputFormat": "ORC",
    "org.apache.hadoop.hive.ql.io.avro.AvroContainerInputFormat": "AVRO",
    "org.apache.hadoop.mapred.TextInputFormat": "TEXT",
    "org.openx.data.jsonserde.JsonSerDe": "JSON",
})

# Matches `https://<account>.blob.core.windows.net/...` or `.dfs.core.windows.net`
_AZURE_HTTPS_HOST_RE = re.compile(
    r"^([a-z0-9]{3,24})\.(?:blob|dfs)\.core\.windows\.net$", re.IGNORECASE
)
# Matches `abfs[s]://<container>@<account>.dfs.core.windows.net/...`
# Azure container names are 1-63 lowercase letters, digits, or hyphens (plus
# `$root`/`$web`/`$logs`), which excludes `%` (blocking percent-encoded
# credentials like `user%3Apass@`).
_AZURE_ABFS_NETLOC_RE = re.compile(
    r"^([a-z0-9$][a-z0-9-]{0,62})@([a-z0-9]{3,24})\.(?:dfs|blob)\.core\.windows\.net$",
    re.IGNORECASE,
)
_CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")
_CONTROL_OR_SPACE_RE = re.compile(r"[\s\x00-\x1f\x7f]")


def parse_non_negative_int(value: Any) -> int | None:
  """Parses a non-negative integer from an int or decimal string, or None."""
  if isinstance(value, bool):
    return None
  if isinstance(value, int):
    return value if value >= 0 else None
  cleaned = text(value)
  if cleaned is None:
    return None
  try:
    parsed = int(cleaned)
  except ValueError:
    return None
  return parsed if parsed >= 0 else None


def text(value: Any) -> str | None:
  """Returns stripped non-empty text, or None."""
  if not isinstance(value, str):
    return None
  stripped = value.strip()
  return stripped or None


def raw_text(value: Any) -> str | None:
  """Returns non-empty text without stripping internal/edge whitespace, or None."""
  return value if isinstance(value, str) and value else None


def custom_properties(aspect: Mapping[str, Any] | None) -> Mapping[str, str]:
  """Returns string key/value pairs from an aspect's `customProperties`."""
  if not isinstance(aspect, Mapping):
    return {}
  custom = aspect.get("customProperties")
  if not isinstance(custom, Mapping):
    return {}
  return {
      k: v for k, v in custom.items() if isinstance(k, str) and isinstance(v, str)
  }


def filter_allowlisted_properties(
    custom_props: Mapping[str, str],
    allowlist: frozenset[str],
    *,
    extra: Mapping[str, str] | None = None,
) -> dict[str, str]:
  """Returns only exact allowlisted keys, blocking any view-SQL keys."""
  result: dict[str, str] = {}
  for key, value in custom_props.items():
    if key.lower() in FORBIDDEN_VIEW_SQL_KEYS:
      continue
    if key in allowlist and value:
      result[key] = value
  if extra:
    for key, value in extra.items():
      if key.lower() in FORBIDDEN_VIEW_SQL_KEYS:
        continue
      if value:
        result[key] = value
  return result


def container_parent_urn(entity: model.Entity) -> str | None:
  """Returns the URN of an entity's parent container from `container` aspect."""
  container = entity.aspects.get("container")
  if not isinstance(container, Mapping):
    return None
  return raw_text(container.get("container"))


def container_name(entity: model.Entity) -> str | None:
  """Returns a container's name from `containerProperties`."""
  props = entity.aspects.get("containerProperties")
  if not isinstance(props, Mapping):
    return None
  return raw_text(props.get("name"))


def container_description(entity: model.Entity) -> str | None:
  """Returns a container's non-empty description from `containerProperties`."""
  props = entity.aspects.get("containerProperties")
  if not isinstance(props, Mapping):
    return None
  return text(props.get("description"))


def subtypes_lower(entity: model.Entity) -> tuple[str, ...]:
  """Returns lower-cased `subTypes.typeNames` in order."""
  subtypes = entity.aspects.get("subTypes")
  if not isinstance(subtypes, Mapping):
    return ()
  names = subtypes.get("typeNames")
  if not isinstance(names, list):
    return ()
  return tuple(name.strip().lower() for name in names if isinstance(name, str) and name.strip())


def last_subtype_lower(entity: model.Entity) -> str | None:
  """Returns the last lower-cased sub-type of an entity, or None."""
  names = subtypes_lower(entity)
  return names[-1] if names else None


def walk_to_ancestor(
    start_urn: str | None,
    containers_by_urn: Mapping[str, model.Entity],
    predicate: Callable[[model.Entity], bool],
    *,
    max_depth: int = _MAX_CONTAINER_DEPTH,
) -> model.Entity | None:
  """Walks parent container references up to the first matching ancestor."""
  current_urn = start_urn
  seen: set[str] = set()
  for _ in range(max_depth):
    if not current_urn or current_urn in seen:
      return None
    seen.add(current_urn)
    entity = containers_by_urn.get(current_urn)
    if entity is None:
      return None
    if predicate(entity):
      return entity
    current_urn = container_parent_urn(entity)
  return None


def _format_host_port(host: str, port: int | None) -> str:
  formatted_host = f"[{host}]" if ":" in host else host
  return f"{formatted_host}:{port}" if port is not None else formatted_host


def sanitize_uri(uri: str | None) -> str | None:
  """Strips embedded userinfo, query strings, and fragments from a URI.

  Preserves `container@account.{dfs,blob}.core.windows.net` for Azure
  `abfs[s]` and `wasb[s]` URIs. Returns None for empty, control-char,
  protocol-relative, compound `jdbc:*://`, or malformed URIs.
  """
  if not isinstance(uri, str):
    return None
  cleaned = uri.strip()
  if not cleaned or _CONTROL_CHAR_RE.search(cleaned):
    return None
  try:
    parsed = urllib.parse.urlsplit(cleaned)
  except ValueError:
    return None
  if not parsed.scheme:
    if parsed.netloc:
      return None
    return parsed.path or None
  scheme = parsed.scheme.lower()
  netloc = parsed.netloc
  if scheme == "jdbc" or (not netloc and "://" in parsed.path):
    return None
  if scheme in ("abfs", "abfss", "wasb", "wasbs"):
    if _AZURE_ABFS_NETLOC_RE.fullmatch(netloc):
      safe_netloc = netloc
    else:
      if not netloc:
        return None
      safe_netloc = netloc.rsplit("@", 1)[-1]
      if (
          not safe_netloc
          or ":" in safe_netloc
          or "%" in safe_netloc
          or _CONTROL_OR_SPACE_RE.search(safe_netloc)
      ):
        return None
  elif scheme in ("s3", "s3a", "s3n", "gs", "gcs"):
    if not netloc:
      return None
    safe_netloc = netloc.rsplit("@", 1)[-1]
    if (
        not safe_netloc
        or ":" in safe_netloc
        or _CONTROL_OR_SPACE_RE.search(safe_netloc)
    ):
      return None
  elif not netloc:
    safe_netloc = ""
  else:
    host = parsed.hostname
    if not host:
      return None
    try:
      port = parsed.port
    except ValueError:
      return None
    safe_netloc = _format_host_port(host, port)
  return urllib.parse.urlunsplit((parsed.scheme, safe_netloc, parsed.path, "", ""))


def normalize_storage_uri(uri: str) -> str:
  """Normalizes a storage URI for FQN matching (`s3a`/`s3n` -> `s3`, strip 1 trailing `/`)."""
  cleaned = uri.strip()
  if cleaned.lower().startswith("s3a://"):
    cleaned = "s3://" + cleaned[6:]
  elif cleaned.lower().startswith("s3n://"):
    cleaned = "s3://" + cleaned[6:]
  if cleaned.endswith("/") and not cleaned.endswith("://"):
    cleaned = cleaned[:-1]
  return cleaned


def storage_service_from_uri(uri: str | None) -> str | None:
  """Maps a storage URI scheme to 1P `storage.service`, or None if unknown."""
  if not uri or not isinstance(uri, str):
    return None
  try:
    parsed = urllib.parse.urlparse(uri.strip())
  except ValueError:
    return None
  scheme = parsed.scheme.lower()
  if scheme in _URI_SCHEME_TO_SERVICE:
    return _URI_SCHEME_TO_SERVICE[scheme]
  if scheme in ("http", "https") and parsed.hostname:
    if _AZURE_HTTPS_HOST_RE.fullmatch(parsed.hostname):
      return "ABS"
  return None


def fqn_form_from_storage_uri(
    uri: str | None, *, azure_account: str | None = None
) -> model.FqnForm | None:
  """Builds a KC `FqnForm` for a storage location URI, or None if unsupported."""
  if not uri or not isinstance(uri, str):
    return None
  normalized = normalize_storage_uri(uri)
  if _CONTROL_CHAR_RE.search(normalized):
    return None
  try:
    parsed = urllib.parse.urlparse(normalized)
  except ValueError:
    return None
  scheme = parsed.scheme.lower()
  path = parsed.path.lstrip("/").rstrip("/")

  if scheme == "s3":
    bucket = parsed.netloc.rsplit("@", 1)[-1]
    if not bucket or ":" in bucket or _CONTROL_OR_SPACE_RE.search(bucket):
      return None
    segments = (bucket, path) if path else (bucket,)
    return model.FqnForm("s3", segments)

  if scheme in ("abfs", "abfss", "wasb", "wasbs"):
    match = _AZURE_ABFS_NETLOC_RE.fullmatch(parsed.netloc)
    if match:
      container, account = match.group(1), match.group(2)
    elif (
        azure_account
        and parsed.netloc
        and "@" not in parsed.netloc
        and ":" not in parsed.netloc
        and not _CONTROL_OR_SPACE_RE.search(parsed.netloc)
    ):
      container, account = parsed.netloc, azure_account
    else:
      return None
    segments = (account, container, path) if path else (account, container)
    return model.FqnForm("abs", segments)

  if scheme in ("http", "https") and parsed.hostname:
    match = _AZURE_HTTPS_HOST_RE.fullmatch(parsed.hostname)
    if not match or not path:
      return None
    account = match.group(1)
    container, _, blob_path = path.partition("/")
    if not container:
      return None
    segments = (
        (account, container, blob_path) if blob_path else (account, container)
    )
    return model.FqnForm("abs", segments)

  if scheme in ("gs", "gcs"):
    bucket = parsed.netloc.rsplit("@", 1)[-1]
    if not bucket or ":" in bucket or _CONTROL_OR_SPACE_RE.search(bucket):
      return None
    segments = (bucket, path) if path else (bucket,)
    return model.FqnForm("gcs", segments)

  if scheme == "hdfs":
    host = normalize_host_port(f"hdfs://{parsed.netloc}")
    if not host:
      return None
    segments = (host, path) if path else (host,)
    return model.FqnForm("hdfs", segments)

  # `file://` and unknown schemes have no registered storage FQN.
  return None


def format_fqn_form(form: model.FqnForm) -> str:
  """Renders an `FqnForm` to its KC FQN string."""
  prefix = f"{form.system}:{form.subtype}" if form.subtype else form.system
  return f"{prefix}:" + ".".join(
      import_items.format_fqn_segment(segment) for segment in form.segments
  )


def location_fqn_from_uri(
    uri: str | None, *, azure_account: str | None = None
) -> str | None:
  """Returns the normalized KC `locationFqn` string for a storage URI, or None."""
  form = fqn_form_from_storage_uri(uri, azure_account=azure_account)
  return format_fqn_form(form) if form is not None else None


def normalize_host_port(
    raw_host_port: str | None, *, default_port: int | None = None
) -> str | None:
  """Returns `host:port` for FQN use, or None if missing, invalid, or loopback."""
  cleaned = text(raw_host_port)
  if not cleaned or "\\" in cleaned or _CONTROL_OR_SPACE_RE.search(cleaned):
    return None
  has_scheme = "://" in cleaned
  if has_scheme:
    target = cleaned
  else:
    candidate = cleaned
    if ":" in cleaned and "[" not in cleaned and "@" not in cleaned:
      try:
        ipaddress.ip_address(cleaned)
      except ValueError:
        pass
      else:
        candidate = f"[{cleaned}]"
    target = f"//{candidate}"
  try:
    parsed = urllib.parse.urlsplit(target)
  except ValueError:
    return None
  if not has_scheme and (parsed.path or parsed.query or parsed.fragment):
    return None
  host = parsed.hostname
  if not host or streaming_schema.is_loopback(host):
    return None
  try:
    port = parsed.port
  except ValueError:
    return None
  effective_port = port if port is not None else default_port
  return _format_host_port(host, effective_port)


def build_storage_aspect(
    *,
    source_uris: Sequence[str] = (),
    service: str | None = None,
    file_format: str | None = None,
    size_bytes: int | None = None,
    num_items: int | None = None,
) -> dict[str, Any] | None:
  """Builds the 1P `storage` aspect payload, or None if empty."""
  uris: list[str] = []
  for u in source_uris:
    sanitized = sanitize_uri(u)
    if sanitized:
      uris.append(sanitized)
  data: dict[str, Any] = {}
  effective_service = service
  if effective_service is None and uris:
    effective_service = storage_service_from_uri(uris[0])
  if effective_service:
    data["service"] = effective_service
  if uris:
    data["sourceUris"] = uris
  if file_format:
    data["format"] = file_format
  if model.is_whole_number(size_bytes) and size_bytes >= 0:
    data["sizeBytes"] = size_bytes
  if model.is_whole_number(num_items) and num_items >= 0:
    data["numItems"] = num_items
  return data or None


def build_table_details_aspect(
    *,
    table_format: str | None = None,
    native_table_format: str | None = None,
    table_type: str | None = None,
    native_table_type: str | None = None,
) -> dict[str, Any] | None:
  """Builds the `table-details` aspect payload, or None if empty."""
  data: dict[str, Any] = {}
  if table_format:
    if table_format not in TABLE_FORMATS:
      raise ValueError(f"Unsupported tableFormat: {table_format!r}")
    data["tableFormat"] = table_format
  if native_table_format:
    data["nativeTableFormat"] = native_table_format
  if table_type:
    if table_type not in TABLE_TYPES:
      raise ValueError(f"Unsupported tableType: {table_type!r}")
    data["tableType"] = table_type
  if native_table_type:
    data["nativeTableType"] = native_table_type
  return data or None


@dataclasses.dataclass(frozen=True)
class PartitionField:
  """One partition field for `data-layout.partitionFields`."""

  name: str
  source_column: str
  transform: str | None = None

  def to_dict(self) -> dict[str, str]:
    result = {"name": self.name, "sourceColumn": self.source_column}
    if self.transform:
      result["transform"] = self.transform
    return result


def build_data_layout_aspect(
    *,
    location_fqn: str | None = None,
    native_format: str | None = None,
    partition_fields: Sequence[PartitionField] = (),
    file_count: int | None = None,
) -> dict[str, Any] | None:
  """Builds the `data-layout` aspect payload, or None if empty."""
  data: dict[str, Any] = {}
  if location_fqn:
    data["locationFqn"] = location_fqn
  if native_format:
    data["nativeFormat"] = native_format
  if partition_fields:
    data["partitionFields"] = [pf.to_dict() for pf in partition_fields]
  if model.is_whole_number(file_count) and file_count >= 0:
    data["fileCount"] = file_count
  return data or None


def build_table_snapshot_aspect(
    *,
    format_version: str | None = None,
    current_snapshot_id: str | None = None,
    table_uuid: str | None = None,
    metadata_location: str | None = None,
) -> dict[str, Any] | None:
  """Builds the `table-snapshot` aspect payload, or None if empty."""
  data: dict[str, Any] = {}
  if format_version:
    data["formatVersion"] = format_version
  if current_snapshot_id:
    data["currentSnapshotId"] = current_snapshot_id
  if table_uuid:
    data["tableUuid"] = table_uuid
  safe_location = sanitize_uri(metadata_location)
  if safe_location:
    data["metadataLocation"] = safe_location
  return data or None


def contacts_aspect(
    aspects: Mapping[str, model.Aspect],
) -> Mapping[str, Any] | None:
  """Builds the 1P `contacts` aspect from DataHub `ownership`."""
  return bi_common.contacts(aspects)


def business_tags_and_labels(
    aspects: Mapping[str, model.Aspect],
) -> tuple[Mapping[str, Any] | None, dict[str, str]]:
  """Extracts `business-tags` aspect and valid KC `entrySource.labels`."""
  tags_aspect = bi_common.business_tags(aspects)
  labels: dict[str, str] = {}
  if tags_aspect:
    for item in tags_aspect.get("tags", ()):
      if len(labels) >= _MAX_LABELS:
        break
      raw_key = item.get("tagKey", "")
      raw_val = item.get("tagValue", "")
      key = raw_key.lower()
      val = raw_val.lower()
      if (
          _LABEL_PATTERN.fullmatch(key)
          and _LABEL_VALUE_PATTERN.fullmatch(val)
          and key not in labels
      ):
        labels[key] = val
  return tags_aspect, labels


def _parse_v2_segments(raw_path: str) -> tuple[str, ...]:
  """Extracts field name segments from a DataHub v2 path, dropping `[...]` type tokens."""
  if not raw_path.startswith("[version=2.0]"):
    return (raw_path,)
  segments: list[str] = []
  # Split on `.` while ignoring dots inside `[...]` brackets.
  depth = 0
  current: list[str] = []
  tokens: list[str] = []
  for ch in raw_path:
    if ch == "[":
      depth += 1
      current.append(ch)
    elif ch == "]":
      depth = max(0, depth - 1)
      current.append(ch)
    elif ch == "." and depth == 0:
      tokens.append("".join(current))
      current = []
    else:
      current.append(ch)
  if current:
    tokens.append("".join(current))
  for token in tokens:
    if not token or (token.startswith("[") and token.endswith("]")):
      continue
    segments.append(token)
  return tuple(segments)


def _field_type_class(field: Mapping[str, Any]) -> str | None:
  """Returns DataHub's schema field type class name without prefix, or None."""
  field_type = field.get("type")
  if not isinstance(field_type, Mapping):
    return None
  inner = field_type.get("type")
  if not isinstance(inner, Mapping) or len(inner) != 1:
    return None
  class_name = next(iter(inner))
  if not isinstance(class_name, str):
    return None
  for prefix in _SCHEMA_TYPE_PREFIXES:
    if class_name.startswith(prefix):
      return class_name[len(prefix) :] or None
  return class_name or None


@dataclasses.dataclass(frozen=True)
class _FieldPayload:
  data_type: str
  type_class: str
  mode: str | None
  description: str | None


def parse_schema(
    schema_metadata: Mapping[str, Any] | None,
    *,
    trust_nullable: bool = False,
    split_dotted_paths: bool = False,
) -> tuple[model.Schema | None, str | None]:
  """Parses DataHub `schemaMetadata` into a KC `model.Schema`.

  An empty field list counts as not delivered and returns `(None, None)`.

  Args:
    schema_metadata: The `schemaMetadata` aspect JSON, or None.
    trust_nullable: If True, maps `nullable: True` -> `NULLABLE` and
      `nullable: False` -> `REQUIRED` (only Iceberg reports real nullability).
      Otherwise non-repeated fields leave `mode=None` (never infer `REQUIRED`).
    split_dotted_paths: If True, splits plain non-v2 dotted paths (e.g., JSON
      inferred schemas in S3/ABS) on `.`.

  Returns:
    `(schema_or_none, error_message_or_none)`.
  """
  if schema_metadata is None:
    return None, None
  if not isinstance(schema_metadata, Mapping):
    return None, "the dataset's schemaMetadata is not a JSON object"
  raw_fields = schema_metadata.get("fields")
  if not isinstance(raw_fields, list):
    return None, "the dataset's schema has no list of fields"
  if not raw_fields:
    return None, None

  flat_fields: list[schema_tree.FlatField] = []
  for index, field in enumerate(raw_fields, start=1):
    if not isinstance(field, Mapping):
      return None, f"field {index} of the dataset's schema is not a JSON object"
    raw_path = field.get("fieldPath")
    if not isinstance(raw_path, str) or not raw_path:
      return None, f"field {index} of the dataset's schema has no fieldPath"
    type_class = _field_type_class(field)
    if type_class is None:
      return None, f"field {index} of the dataset's schema has no type"

    if raw_path.startswith("[version=2.0]"):
      segments = _parse_v2_segments(raw_path)
    elif split_dotted_paths and "." in raw_path:
      segments = tuple(raw_path.split("."))
    else:
      segments = (raw_path,)

    native = raw_text(field.get("nativeDataType"))
    metadata_type = METADATA_TYPES.get(type_class, "OTHER")
    data_type = native if native is not None else metadata_type

    mode: str | None = None
    if type_class == "ArrayType":
      mode = "REPEATED"
    elif trust_nullable and isinstance(field.get("nullable"), bool):
      mode = "NULLABLE" if field["nullable"] else "REQUIRED"

    desc = text(field.get("description"))
    if desc and len(desc) > _MAX_FIELD_DESCRIPTION:
      desc = desc[:_MAX_FIELD_DESCRIPTION]

    flat_fields.append(
        schema_tree.FlatField(
            segments=segments,
            raw_path=raw_path,
            payload=_FieldPayload(
                data_type=data_type,
                type_class=type_class,
                mode=mode,
                description=desc,
            ),
        )
    )

  nodes, omitted = schema_tree.build(flat_fields)
  if not nodes:
    return None, None

  schema_fields = _nodes_to_schema_fields(nodes)
  return model.Schema(fields=schema_fields, omitted_paths=omitted), None


def _nodes_to_schema_fields(
    nodes: Sequence[schema_tree.Node],
) -> tuple[model.SchemaField, ...]:
  """Iteratively converts `schema_tree.Node` trees into `model.SchemaField`s."""
  if not nodes:
    return ()
  # Iterative post-order traversal to avoid recursion depth issues.
  stack: list[tuple[schema_tree.Node, bool]] = [
      (node, False) for node in reversed(nodes)
  ]
  built: list[model.SchemaField] = []
  while stack:
    node, expanded = stack.pop()
    if expanded:
      child_count = len(node.children)
      children = tuple(built[-child_count:]) if child_count else ()
      if child_count:
        del built[-child_count:]
      built.append(_one_schema_field(node, children))
    elif not node.children:
      built.append(_one_schema_field(node, ()))
    else:
      stack.append((node, True))
      for child in reversed(node.children):
        stack.append((child, False))
  return tuple(built)


def _one_schema_field(
    node: schema_tree.Node, children: tuple[model.SchemaField, ...]
) -> model.SchemaField:
  payload: _FieldPayload | None = node.payload
  if payload is None:
    return model.SchemaField(
        name=node.name,
        data_type="STRUCT",
        metadata_type="STRUCT",
        mode=None,
        annotations={},
        fields=children,
    )
  if payload.type_class == "ArrayType":
    metadata_type = "STRUCT" if children else "OTHER"
  elif children:
    metadata_type = "STRUCT"
  else:
    metadata_type = METADATA_TYPES.get(payload.type_class, "OTHER")
  return model.SchemaField(
      name=node.name,
      data_type=payload.data_type,
      metadata_type=metadata_type,
      mode=payload.mode,
      annotations={},
      fields=children,
      description=payload.description,
  )


def partition_fields_from_schema_flags(
    schema_metadata: Mapping[str, Any] | None,
    *,
    top_level_only: bool = True,
) -> tuple[PartitionField, ...]:
  """Extracts `PartitionField`s from `schemaMetadata.fields[].isPartitioningKey`."""
  if not isinstance(schema_metadata, Mapping):
    return ()
  raw_fields = schema_metadata.get("fields")
  if not isinstance(raw_fields, list):
    return ()
  result: list[PartitionField] = []
  seen: set[str] = set()
  for field in raw_fields:
    if not isinstance(field, Mapping) or not field.get("isPartitioningKey"):
      continue
    raw_path = field.get("fieldPath")
    if not isinstance(raw_path, str) or not raw_path:
      continue
    segments = (
        _parse_v2_segments(raw_path)
        if raw_path.startswith("[version=2.0]")
        else (raw_path,)
    )
    if not segments:
      continue
    if top_level_only and len(segments) > 1:
      continue
    col_name = segments[-1]
    if col_name and col_name not in seen:
      seen.add(col_name)
      result.append(PartitionField(name=col_name, source_column=col_name))
  return tuple(result)
