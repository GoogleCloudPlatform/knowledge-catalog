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

"""The Amazon DynamoDB source profile.

How DataHub's DynamoDB source maps to the database category:

  Amazon DynamoDB              DataHub                      Knowledge Catalog
  AWS account and region       no entity; the recipe's      instance
                               `platform_instance`          (`ACCOUNT_REGION`)
  table                        dataset (no container,       schema (`TABLE`)
                               no sub-type)

DynamoDB has no database tier, so every table sits directly under the account
and region instance (`instance/{key}/schemas/{table}`).

Each run extracts one AWS region. The profile parses the AWS region and the
12-digit AWS account ID from each table's `customProperties["table.arn"]`
(`arn:aws:dynamodb:{region}:{accountId}:table/{table}`), refuses any table
without a valid matching ARN, and populates the top-level FQN segments
`(region, accountId)` so entries carry `dynamodb:{region}.{accountId}` and
`dynamodb:{region}.{accountId}.{table}` without a subtype.

Table schemas are sampled from items. Nested fields are rebuilt only below
listed `Map` or `mixed` parent fields so literal dots in attribute names stay
intact. Empty tables omit the `schema` aspect and `schema_source`; tables whose
sampled fields are all omitted by Knowledge Catalog limits likewise omit the
`schema` aspect and `schema_source` while recording `omitted_schema_fields`.

`entrySource.resource` uses project-prefixed hierarchy paths via
`resource_with_project = True`, taking `{project}` from `--entry-group`:
`projects/{project}/instances/{key}[/schemas/{table}]`.
"""

from collections.abc import Collection, Mapping, Sequence
import dataclasses
import re
import types
from typing import Any

from kc_connector.categories import database
from kc_connector.core import model
from kc_connector.core import schema_tree

_AWS_REGION_SETTING = "aws_region"
_SAMPLING_SIZE_SETTING = "schema_sampling_size"

_STRUCT = "STRUCT"
_OTHER = "OTHER"
_NULLABLE = "NULLABLE"
_REQUIRED = "REQUIRED"
_REPEATED = "REPEATED"

# Matches AWS DynamoDB table ARNs across standard, China, and GovCloud
# partitions, validating the 12-digit AWS account ID and AWS table name rules
# (3 to 255 characters of [a-zA-Z0-9_.-]).
_TABLE_ARN_RE = re.compile(
    r"^arn:aws(?:-[a-z-]+)?:dynamodb:([a-z0-9-]+):([0-9]{12}):table/"
    r"([a-zA-Z0-9_.-]{3,255})$"
)

# DataHub's DynamoDB nativeDataType -> Knowledge Catalog metadataType.
# Unknown labels fall back to OTHER while keeping dataType unchanged.
_METADATA_TYPES: Mapping[str, str] = types.MappingProxyType({
    "String": "STRING",
    "Numbers": "NUMBER",
    "Bytes": "BYTES",
    "Boolean": "BOOLEAN",
    "Null": _OTHER,
    "Map": _STRUCT,
    "List": _OTHER,
    "String List": "STRING",
    "Number List": "NUMBER",
    "Binary Set": "BYTES",
    "mixed": _OTHER,
})

# Native types representing DynamoDB list and set collections.
_REPEATED_TYPES: frozenset[str] = frozenset({
    "List",
    "String List",
    "Number List",
    "Binary Set",
})

# Native types that can hold nested map attributes in DataHub's output.
# Lists are not expanded by DataHub's DynamoDB extractor.
_PARENT_TYPES: frozenset[str] = frozenset({"Map", "mixed"})


@dataclasses.dataclass(frozen=True)
class _FieldFacts:
  """What DataHub reports for one sampled DynamoDB attribute.

  Attributes:
    native_type: DataHub's nativeDataType string.
    nullable: DataHub's nullable boolean flag.
  """

  native_type: str
  nullable: bool


class DynamoDbProfile(model.Profile):
  """DataHub's `dynamodb` source."""

  source_type = "dynamodb"
  platform = "dynamodb"
  category = database.MAPPING
  levels = (database.INSTANCE, database.SCHEMA)
  entry_source_system = "DYNAMODB"
  properties_system = "DYNAMODB"
  fqn_system = "dynamodb"
  key_setting = "platform_instance"
  # AWS credentials (`aws_access_key_id`, `aws_secret_access_key`,
  # `aws_session_token`, `aws_role`, `aws_profile`) and `aws_endpoint_url` are
  # intentionally excluded from both lists so the core redacts them.
  recipe_settings = (
      "platform_instance",
      _AWS_REGION_SETTING,
      _SAMPLING_SIZE_SETTING,
  )
  # DataHub quotes `env` in dataset URNs inside warning contexts; it is a fixed
  # DataHub environment label, not a secret.
  printable_settings = ("env",)
  recipe_rules = (
      model.RecipeRule(
          setting=_SAMPLING_SIZE_SETTING,
          allowed=(),
          required=False,
          reason=(
              "the number of items to sample per table must be a whole number"
              " of 1 or more"
          ),
          minimum=1,
      ),
      model.RecipeRule(
          setting="max_schema_size",
          allowed=(),
          required=False,
          reason=(
              "the maximum number of schema fields per table must be a whole"
              " number of 1 or more"
          ),
          minimum=1,
      ),
      model.RecipeRule(
          setting="extract_table_tags",
          allowed=(False,),
          required=False,
          reason="table tags are not imported by the database category",
      ),
      model.RecipeRule(
          setting="classification.enabled",
          allowed=(False,),
          required=False,
          reason=(
              "classification reads sample item values and is not imported"
          ),
      ),
      model.RecipeRule(
          setting="domain",
          allowed=(),
          required=False,
          reason="domain assignments are not imported to Knowledge Catalog",
      ),
  )
  normal_warnings = (
      model.WarningRule(
          title="Schema Size Too Large",
          message=(
              "Downsampling the table schema because max_schema_size threshold"
              " was exceeded"
          ),
          meaning=(
              "a table has more fields than the recipe's max_schema_size; its"
              " schema holds the most frequent fields only"
          ),
      ),
  )
  aspects_read = frozenset({
      "datasetProperties",
      "schemaMetadata",
  })
  resource_with_project = True

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    region = _clean_text(settings.get(_AWS_REGION_SETTING))
    return model.SourceObject(
        level=database.INSTANCE,
        name=key,
        native_type="ACCOUNT_REGION",
        properties={},
        region=region,
        # Account ID and region come from the extracted table ARNs; `convert`
        # supplies `top_fqn_segments=(region, account_id)` and clears
        # `omit_fqn` when tables are extracted.
        omit_fqn=True,
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    recipe_region = _clean_text(settings.get(_AWS_REGION_SETTING))

    objects: list[model.SourceObject] = []
    problems: list[model.Problem] = []
    regions: set[str] = set()
    account_ids: set[str] = set()

    for entity in entities:
      if entity.entity_type != "dataset":
        problems.append(
            model.Problem(
                entity.urn,
                f"entities of type {entity.entity_type!r} are not known to"
                " come from the DynamoDB extractor",
            )
        )
        continue
      result = _table(entity, settings, recipe_region)
      if isinstance(result, model.Problem):
        problems.append(result)
        continue
      table_region, account_id, obj = result
      regions.add(table_region)
      account_ids.add(account_id)
      objects.append(obj)

    if len(regions) > 1:
      problems.append(
          model.Problem(
              objects[0].urn or "",
              "tables come from more than one AWS region:"
              f" {', '.join(sorted(regions))}",
          )
      )
    if len(account_ids) > 1:
      problems.append(
          model.Problem(
              objects[0].urn or "",
              "tables come from more than one AWS account:"
              f" {', '.join(sorted(account_ids))}",
          )
      )

    resolved_region = (
        next(iter(regions)) if len(regions) == 1 else recipe_region
    )
    resolved_account = (
        next(iter(account_ids)) if len(account_ids) == 1 else None
    )
    if resolved_region and resolved_account:
      top_fqn_segments: tuple[str, ...] | None = (
          resolved_region,
          resolved_account,
      )
      top_omit_fqn = False
    else:
      top_fqn_segments = None
      top_omit_fqn = True

    return model.Conversion(
        objects=tuple(objects),
        problems=tuple(problems),
        top_fqn_segments=top_fqn_segments,
        top_omit_fqn=top_omit_fqn,
        top_region=resolved_region,
    )


def _clean_text(value: Any) -> str | None:
  """Returns stripped non-empty text, or None if absent or blank."""
  if isinstance(value, str) and value.strip():
    return value.strip()
  return None


def _table(
    entity: model.Entity,
    settings: Mapping[str, Any],
    recipe_region: str | None,
) -> tuple[str, str, model.SourceObject] | model.Problem:
  """Maps a DynamoDB dataset entity to `(region, account_id, SourceObject)`."""
  dataset = entity.aspects.get("datasetProperties")
  if not isinstance(dataset, Mapping):
    return model.Problem(entity.urn, "the dataset has no datasetProperties")
  name = dataset.get("name")
  if not isinstance(name, str) or not name:
    return model.Problem(entity.urn, "the dataset has no name")

  custom = dataset.get("customProperties")
  if not isinstance(custom, Mapping):
    custom = {}

  raw_arn = custom.get("table.arn")
  if not isinstance(raw_arn, str) or not raw_arn.strip():
    return model.Problem(
        entity.urn, "the dataset has no table.arn custom property"
    )
  arn_match = _TABLE_ARN_RE.fullmatch(raw_arn.strip())
  if arn_match is None:
    return model.Problem(
        entity.urn,
        f"table.arn {raw_arn!r} does not match the AWS DynamoDB table ARN"
        " format",
    )
  arn_region, account_id, arn_table_name = arn_match.groups()
  if arn_table_name != name:
    return model.Problem(
        entity.urn,
        f"table.arn table name {arn_table_name!r} does not match dataset name"
        f" {name!r}",
    )
  if recipe_region and arn_region != recipe_region:
    return model.Problem(
        entity.urn,
        f"table.arn region {arn_region!r} does not match aws_region"
        f" {recipe_region!r}",
    )

  partition_key = _raw_non_empty_str(custom.get("Partition Key"))
  sort_key = _raw_non_empty_str(custom.get("Sort Key"))

  schema: model.Schema | None = None
  omitted_schema_fields: tuple[str, ...] = ()
  if "schemaMetadata" in entity.aspects:
    schema_or_error = _build_schema(
        entity.aspects["schemaMetadata"],
        partition_key=partition_key,
        sort_key=sort_key,
    )
    if isinstance(schema_or_error, str):
      return model.Problem(entity.urn, schema_or_error)
    schema, omitted_schema_fields = schema_or_error

  properties = _table_properties(
      custom,
      settings,
      has_schema=schema is not None,
      partition_key=partition_key,
      sort_key=sort_key,
  )

  obj = model.SourceObject(
      level=database.SCHEMA,
      name=name,
      native_type="TABLE",
      properties=properties,
      urn=entity.urn,
      parent_urn=None,
      schema=schema,
      region=arn_region,
      omitted_schema_fields=omitted_schema_fields,
  )
  return arn_region, account_id, obj


def _raw_non_empty_str(value: Any) -> str | None:
  """Returns `value` unchanged when it is a non-empty string, else None."""
  return value if isinstance(value, str) and value else None


def _table_properties(
    custom: Mapping[str, Any],
    settings: Mapping[str, Any],
    *,
    has_schema: bool,
    partition_key: str | None,
    sort_key: str | None,
) -> Mapping[str, str]:
  """Builds allow-listed `source-metadata.properties` for a DynamoDB table.

  `table.totalItems` (a volatile 6-hour-lagged count) and `table.arn`
  (represented in `region` and the entry's FQN) are intentionally omitted.
  """
  properties: dict[str, str] = {}
  if partition_key is not None:
    properties["partition_key"] = partition_key
  if sort_key is not None:
    properties["sort_key"] = sort_key
  if has_schema:
    properties["schema_source"] = "SAMPLED"
  if _SAMPLING_SIZE_SETTING in settings:
    properties["schema_sampling_size"] = str(settings[_SAMPLING_SIZE_SETTING])
  if has_schema:
    downsampled = _raw_non_empty_str(custom.get("schema.downsampled"))
    if downsampled is not None:
      properties["schema_downsampled"] = downsampled
    total_fields = _raw_non_empty_str(custom.get("schema.totalFields"))
    if total_fields is not None:
      properties["schema_total_fields"] = total_fields
  return properties


def _build_schema(
    schema_aspect: Any,
    *,
    partition_key: str | None,
    sort_key: str | None,
) -> tuple[model.Schema | None, tuple[str, ...]] | str:
  """Builds a Knowledge Catalog `Schema` from DataHub's `schemaMetadata`.

  Returns `(None, ())` when the table has no sampled fields (e.g. an empty
  table), `(None, omitted)` when every sampled field was omitted by Knowledge
  Catalog limits, `(schema, ())` otherwise, or an error string when
  `schemaMetadata` is malformed.
  """
  if not isinstance(schema_aspect, Mapping):
    return "the dataset's schemaMetadata is not a JSON object"
  datahub_fields = schema_aspect.get("fields")
  if not isinstance(datahub_fields, list):
    return "the dataset's schema has no list of fields"
  if not datahub_fields:
    return None, ()

  listed_fields: list[tuple[str, _FieldFacts]] = []
  for number, field in enumerate(datahub_fields, start=1):
    parsed = _read_field(number, field)
    if isinstance(parsed, str):
      return parsed
    listed_fields.append(parsed)

  # Only nest below fields DataHub listed with a container type (`Map` or
  # `mixed`) so literal dots in attribute names (e.g. `col.with.dot`) remain
  # intact as top-level field names.
  parent_paths = frozenset(
      path
      for path, facts in listed_fields
      if facts.native_type in _PARENT_TYPES
  )
  flat_fields = [
      schema_tree.FlatField(
          segments=_segments(path, parent_paths),
          raw_path=path,
          payload=facts,
      )
      for path, facts in listed_fields
  ]
  nodes, omitted = schema_tree.build(flat_fields)
  if not nodes:
    return None, omitted

  key_set = frozenset(
      _key_fields(partition_key, sort_key, schema_aspect.get("primaryKeys"))
  )
  ordered_key_names = _ordered_primary_key(
      partition_key, sort_key, schema_aspect.get("primaryKeys")
  )
  fields = tuple(_to_schema_field(node, key_set) for node in nodes)
  top_level_names = frozenset(field.name for field in fields)
  # The core refuses any primary key naming a field that was omitted (for
  # example because the attribute name contained `@` or `*`).
  primary_key = (
      ordered_key_names
      if ordered_key_names
      and all(col in top_level_names for col in ordered_key_names)
      else ()
  )
  return (
      model.Schema(
          fields=fields,
          omitted_paths=omitted,
          primary_key=primary_key,
      ),
      (),
  )


def _key_fields(
    partition_key: str | None,
    sort_key: str | None,
    raw_primary_keys: Any,
) -> tuple[str, ...]:
  """Returns reported key attribute names for `REQUIRED` mode detection."""
  keys: list[str] = []
  if partition_key is not None:
    keys.append(partition_key)
  if sort_key is not None and sort_key not in keys:
    keys.append(sort_key)
  if keys:
    return tuple(keys)
  if isinstance(raw_primary_keys, list):
    fallback = [
        item for item in raw_primary_keys if isinstance(item, str) and item
    ]
    return tuple(dict.fromkeys(fallback))
  return ()


def _ordered_primary_key(
    partition_key: str | None,
    sort_key: str | None,
    raw_primary_keys: Any,
) -> tuple[str, ...]:
  """Returns primary key columns ordered `[partition_key, sort_key]`.

  DataHub's DynamoDB extractor appends `schemaMetadata.primaryKeys` in
  frequency/name iteration order rather than HASH-then-RANGE order;
  `Partition Key` and `Sort Key` custom properties restore canonical DynamoDB
  key order. If only `Sort Key` is reported (for example, when downsampling
  dropped the partition key), returns `()` because a sort key alone is not a
  unique DynamoDB primary key.
  """
  if partition_key is None and sort_key is not None:
    return ()
  return _key_fields(partition_key, sort_key, raw_primary_keys)


def _read_field(number: int, field: Any) -> tuple[str, _FieldFacts] | str:
  """Reads one field of DataHub's `schemaMetadata.fields`."""
  where = f"field {number} of the dataset's schema"
  if not isinstance(field, Mapping):
    return f"{where} is not a JSON object"
  path = field.get("fieldPath")
  native_type = field.get("nativeDataType")
  nullable = field.get("nullable")
  if not isinstance(path, str):
    return f"{where} has no fieldPath"
  if not isinstance(native_type, str) or not native_type:
    return f"{where} has no nativeDataType"
  if not isinstance(nullable, bool):
    return f"{where} has no nullable flag"
  if not _has_type(field):
    return f"{where} has no type"
  return path, _FieldFacts(native_type=native_type, nullable=nullable)


def _has_type(field: Mapping[str, Any]) -> bool:
  """Returns whether `field` carries DataHub's SchemaFieldDataType wrapper."""
  outer = field.get("type")
  wrapper = outer.get("type") if isinstance(outer, Mapping) else None
  return isinstance(wrapper, Mapping) and len(wrapper) == 1


def _segments(path: str, parent_paths: Collection[str]) -> tuple[str, ...]:
  """Splits `path` only at dots that follow a listed parent field path."""
  names_from_last: list[str] = []
  while True:
    dot = path.rfind(".")
    while dot != -1 and path[:dot] not in parent_paths:
      dot = path.rfind(".", 0, dot)
    if dot == -1:
      names_from_last.append(path)
      break
    names_from_last.append(path[dot + 1 :])
    path = path[:dot]
  return tuple(reversed(names_from_last))


def _to_schema_field(
    node: schema_tree.Node, key_fields: frozenset[str]
) -> model.SchemaField:
  """Converts a `schema_tree.Node` into a `model.SchemaField` iteratively."""
  stack: list[tuple[schema_tree.Node, bool, bool]] = [(node, True, False)]
  built: list[model.SchemaField] = []
  while stack:
    current, is_top_level, expanded = stack.pop()
    if expanded:
      child_count = len(current.children)
      children = tuple(built[-child_count:])
      del built[-child_count:]
      built.append(_make_field(current, is_top_level, key_fields, children))
    elif not current.children:
      built.append(_make_field(current, is_top_level, key_fields, ()))
    else:
      stack.append((current, is_top_level, True))
      for child in reversed(current.children):
        stack.append((child, False, False))
  return built[0]


def _make_field(
    node: schema_tree.Node,
    is_top_level: bool,
    key_fields: frozenset[str],
    children: tuple[model.SchemaField, ...],
) -> model.SchemaField:
  """Builds one `model.SchemaField` from `node` and its built children."""
  facts: _FieldFacts = node.payload
  metadata_type = (
      _STRUCT if children else _METADATA_TYPES.get(facts.native_type, _OTHER)
  )
  if facts.native_type in _REPEATED_TYPES:
    mode = _REPEATED
  elif is_top_level and not facts.nullable and node.name in key_fields:
    mode = _REQUIRED
  else:
    mode = _NULLABLE
  return model.SchemaField(
      name=node.name,
      data_type=facts.native_type,
      metadata_type=metadata_type,
      mode=mode,
      annotations={},
      fields=children,
  )
