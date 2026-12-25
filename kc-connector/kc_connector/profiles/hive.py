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

"""The Apache Hive (HiveServer2, `hive`) source profile.

How DataHub's `hive` source maps to the lakehouse category:

  Hive (HiveServer2)           DataHub                      Knowledge Catalog
  Metastore / cluster          no entity; the recipe's      instance
                                 `platform_instance`
  database                     container, sub-type          namespace
                                 `Database`
  table                        dataset, sub-type `Table`    table
  materialized view            dataset, sub-type `Table`    view (`MATERIALIZED_VIEW`)
                                 with `Table Type = MATERIALIZED_VIEW`
  view                         dataset, sub-type `Table`    view
                                 then `View` (last wins)

DataHub's `hive` source connects to HiveServer2 over Thrift/SQLAlchemy and
reads `DESCRIBE FORMATTED` output into `datasetProperties.customProperties`
(stripping trailing `:` from section keys and prefixing table parameters with
`Table Parameters: `). Simple columns arrive with plain field paths while
complex columns (`struct`, `array`, `map`, `uniontype`) arrive with DataHub v2
field paths; `schemaMetadata` arrives inside legacy `MetadataChangeEvent`
records (`com.linkedin.pegasus2avro.schema.*`).

View SQL definitions are never imported: `viewProperties` is ignored and
`DESCRIBE FORMATTED` view SQL keys (`Original Query`, `Expanded Query`, and
multiline continuation keys such as `None `) are excluded by the strict
property allow-list.
"""

from collections.abc import Mapping, Sequence
import types
from typing import Any

from kc_connector.categories import lakehouse
from kc_connector.core import model
from kc_connector.profiles import lakehouse_common

_DEFAULT_THRIFT_PORT = 9083
_TABLE_PARAM_PREFIX = "Table Parameters: "

# Explicit table format markers accepted strictly from
# `Table Parameters: spark.sql.sources.provider` or
# `Table Parameters: table_type`. Format is never guessed from `InputFormat` or
# `metadata_location`.
_TABLE_FORMAT_MARKERS: Mapping[str, str] = types.MappingProxyType({
    "iceberg": "ICEBERG",
    "delta": "DELTA",
    "hudi": "HUDI",
    "hive": "HIVE",
})

# Hive `Table Type` values -> `table-details.tableType`.
_TABLE_TYPE_MAP: Mapping[str, str] = types.MappingProxyType({
    "MANAGED_TABLE": "MANAGED",
    "EXTERNAL_TABLE": "EXTERNAL",
})

# Allow-listed `Table Parameters: <key>` entries kept in
# `source-metadata.properties` (stored under the unprefixed Hive parameter name
# for parity with `hive-metastore`).
_ALLOWED_TABLE_PARAMS: frozenset[str] = frozenset({
    "EXTERNAL",
    "TRANSLATED_TO_EXTERNAL",
    "external.table.purge",
    "transactional",
    "transactional_properties",
    "orc.compress",
    "parquet.compression",
    "compressionType",
})

# Allow-listed `DESCRIBE FORMATTED` Storage Information keys kept on tables.
# Promoted keys (`Location`, `Table Type`, `InputFormat`), stats (`numFiles`,
# `numRows`, `totalSize`), view SQL keys (`Original Query`, `Expanded Query`,
# `None `), and arbitrary parameters are excluded.
_ALLOWED_STORAGE_PROPS: frozenset[str] = frozenset({
    "SerDe Library",
    "OutputFormat",
    "Compressed",
    "Num Buckets",
    "Bucket Columns",
    "Sort Columns",
})


class HiveProfile(model.Profile):
  """DataHub's `hive` source (HiveServer2)."""

  source_type = "hive"
  platform = "hive"
  category = lakehouse.MAPPING
  levels = (
      lakehouse.INSTANCE,
      lakehouse.NAMESPACE,
      lakehouse.TABLE,
      lakehouse.VIEW,
  )
  entry_source_system = "HIVE"
  properties_system = "HIVE"
  fqn_system = "hive_metastore"
  fqn_subtypes = types.MappingProxyType({})
  key_setting = "platform_instance"
  extractor_takes_key = True
  recipe_settings = (
      "platform_instance",
      "metastore_host_port",
  )
  connector_only_settings = ("metastore_host_port",)
  printable_settings = ("env",)
  instance_less_entity_types = lakehouse_common.NON_CATALOG_ENTITY_TYPES
  recipe_rules = (
      model.RecipeRule(
          setting="include_view_lineage",
          allowed=(False,),
          required=True,
          reason=(
              "the connector imports no lineage and does not import view"
              " definitions"
          ),
      ),
      model.RecipeRule(
          setting="emit_storage_lineage",
          allowed=(False,),
          required=True,
          reason="the connector imports no storage lineage",
      ),
      model.RecipeRule(
          setting="profiling.enabled",
          allowed=(False,),
          required=True,
          reason="profiling is not imported and reads table data",
      ),
      model.RecipeRule(
          setting="classification.enabled",
          allowed=(False,),
          required=True,
          reason="classification is not imported and reads table data",
      ),
      model.RecipeRule(
          setting="convert_urns_to_lowercase",
          allowed=(False,),
          required=False,
          reason="lowercasing URNs alters case-sensitive identifiers",
      ),
      model.RecipeRule(
          setting="domain",
          allowed=(),
          required=False,
          reason="domains are not imported",
      ),
      model.RecipeRule(
          setting="include_table_location_lineage",
          allowed=(False,),
          required=False,
          reason="the connector imports no storage lineage",
      ),
  )
  # Every warning from `hive` (`Error processing tables`,
  # `Error processing table`, `Error processing views`, `Error processing view`)
  # indicates partial extraction or views misclassified as tables and must stop
  # the run.
  normal_warnings = ()
  # `viewProperties` is deliberately excluded so view SQL is never read.
  aspects_read = frozenset({
      "containerProperties",
      "subTypes",
      "datasetProperties",
      "container",
      "schemaMetadata",
  })

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    dns, use_custom, omit_fqn = _resolve_fqn_mode(settings)
    if use_custom:
      return model.SourceObject(
          level=lakehouse.INSTANCE,
          name=key,
          native_type="METASTORE",
          properties={},
          fqn=model.FqnForm("custom", (key,), subtype="hive"),
      )
    return model.SourceObject(
        level=lakehouse.INSTANCE,
        name=key,
        native_type="METASTORE",
        properties={},
        fqn_name=dns,
        omit_fqn=omit_fqn,
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    key = lakehouse_common.text(settings.get("platform_instance")) or ""
    _, use_custom, _ = _resolve_fqn_mode(settings)

    objects: list[model.SourceObject] = []
    skipped: list[model.Skipped] = []
    problems: list[model.Problem] = []

    # First pass: collect Database container names by URN so datasets can build
    # `custom:hive:{key}.{db}.{table}` FQNs when `metastore_host_port` is unset.
    db_names_by_urn: dict[str, str] = {}
    for entity in entities:
      if (
          entity.entity_type == "container"
          and lakehouse_common.last_subtype_lower(entity) == "database"
      ):
        name = lakehouse_common.container_name(entity)
        if name is not None:
          db_names_by_urn[entity.urn] = name

    for entity in entities:
      if entity.entity_type in lakehouse_common.NON_CATALOG_ENTITY_TYPES:
        skipped.append(
            model.Skipped(entity.urn, f"{entity.entity_type} entity")
        )
        continue

      if entity.entity_type == "container":
        result = _container(entity, key=key, use_custom_fqn=use_custom)
        if isinstance(result, model.Problem):
          problems.append(result)
        else:
          objects.append(result)
        continue

      if entity.entity_type == "dataset":
        result = _dataset(
            entity,
            key=key,
            use_custom_fqn=use_custom,
            db_names_by_urn=db_names_by_urn,
        )
        if isinstance(result, model.Problem):
          problems.append(result)
        else:
          objects.append(result)
        continue

      problems.append(
          model.Problem(
              entity.urn,
              f"entities of type {entity.entity_type!r} are not known to come"
              " from the Hive extractor",
          )
      )

    return model.Conversion(
        objects=tuple(objects),
        skipped=tuple(skipped),
        problems=tuple(problems),
    )


def _resolve_fqn_mode(
    settings: Mapping[str, Any],
) -> tuple[str | None, bool, bool]:
  """Resolves `(dns, use_custom_fqn, omit_fqn)` from recipe settings.

  Returns:
    - Non-loopback `metastore_host_port`: `(dns, False, False)`.
    - Loopback `metastore_host_port`: `(None, False, True)`.
    - Missing `metastore_host_port`: `(None, True, False)` so entries use the
      `custom:hive:{key}...` fallback form.
  """
  raw_metastore = lakehouse_common.text(settings.get("metastore_host_port"))
  if raw_metastore is None:
    return None, True, False
  dns = lakehouse_common.normalize_host_port(
      raw_metastore, default_port=_DEFAULT_THRIFT_PORT
  )
  if dns is None:
    return None, False, True
  return dns, False, False


def _container(
    entity: model.Entity,
    *,
    key: str,
    use_custom_fqn: bool,
) -> model.SourceObject | model.Problem:
  """Maps a Hive `Database` container to a `lakehouse-namespace`."""
  subtype = lakehouse_common.last_subtype_lower(entity)
  if subtype != "database":
    sub_types_aspect = entity.aspects.get("subTypes")
    sub_types = (
        sub_types_aspect.get("typeNames")
        if isinstance(sub_types_aspect, Mapping)
        else None
    )
    return model.Problem(
        entity.urn,
        f"the container has sub-types {sub_types!r}; the Hive extractor is"
        " known to emit only ['Database']",
    )

  name = lakehouse_common.container_name(entity)
  if name is None:
    return model.Problem(entity.urn, "the database container has no name")

  fqn = (
      model.FqnForm("custom", (key, name), subtype="hive")
      if use_custom_fqn and key
      else None
  )
  return model.SourceObject(
      level=lakehouse.NAMESPACE,
      name=name,
      native_type="DATABASE",
      properties={},
      urn=entity.urn,
      parent_urn=None,
      description=lakehouse_common.container_description(entity),
      fqn=fqn,
  )


def _dataset(
    entity: model.Entity,
    *,
    key: str,
    use_custom_fqn: bool,
    db_names_by_urn: Mapping[str, str],
) -> model.SourceObject | model.Problem:
  """Maps a Hive table, view, or materialized view dataset."""
  subtype = lakehouse_common.last_subtype_lower(entity)
  if subtype not in ("table", "view"):
    sub_types_aspect = entity.aspects.get("subTypes")
    sub_types = (
        sub_types_aspect.get("typeNames")
        if isinstance(sub_types_aspect, Mapping)
        else None
    )
    return model.Problem(
        entity.urn,
        f"the dataset has sub-types {sub_types!r}; the Hive extractor is known"
        " to emit only ['Table'] or ['View']",
    )

  parent_urn = lakehouse_common.container_parent_urn(entity)
  if parent_urn is None:
    return model.Problem(entity.urn, "the dataset names no parent database")

  dataset_props = entity.aspects.get("datasetProperties")
  if not isinstance(dataset_props, Mapping):
    return model.Problem(entity.urn, "the dataset has no datasetProperties")
  name = lakehouse_common.raw_text(dataset_props.get("name"))
  if name is None:
    return model.Problem(entity.urn, "the dataset has no name")

  custom = lakehouse_common.custom_properties(dataset_props)
  raw_table_type = _non_null_prop(custom, "Table Type")

  # Check `MATERIALIZED_VIEW` first so a future extractor release emitting
  # materialized views with sub-type `View` still maps to `MATERIALIZED_VIEW`.
  # Virtual views arrive with sub-type `View` or `Table Type == "VIRTUAL_VIEW"`.
  if (
      raw_table_type is not None
      and raw_table_type.upper() == "MATERIALIZED_VIEW"
  ):
    level = lakehouse.VIEW
    native_type = "MATERIALIZED_VIEW"
  elif subtype == "view" or (
      raw_table_type is not None and raw_table_type.upper() == "VIRTUAL_VIEW"
  ):
    level = lakehouse.VIEW
    native_type = "VIEW"
  else:
    level = lakehouse.TABLE
    native_type = "TABLE"

  schema_metadata = entity.aspects.get("schemaMetadata")
  schema, schema_err = lakehouse_common.parse_schema(
      schema_metadata, trust_nullable=False
  )
  if schema_err is not None:
    return model.Problem(entity.urn, schema_err)

  extra_props: dict[str, str] = {}
  if schema is not None:
    extra_props["schema_source"] = "DECLARED"

  if level == lakehouse.TABLE:
    properties = _table_properties(custom, extra=extra_props)
  else:
    # Views and materialized views never carry `DESCRIBE FORMATTED` custom
    # properties so view SQL (`Original Query`, `Expanded Query`, `None `)
    # cannot leak.
    properties = dict(extra_props)

  aspects: dict[str, Mapping[str, Any]] = {}
  if level == lakehouse.TABLE:
    table_details = _table_details(custom, raw_table_type)
    if table_details is not None:
      aspects[lakehouse.TABLE_DETAILS_ASPECT] = table_details

    location = _non_null_prop(custom, "Location")
    input_format = _non_null_prop(custom, "InputFormat")
    file_format = (
        lakehouse_common.INPUT_FORMAT_TO_STORAGE_FORMAT.get(input_format)
        if input_format is not None
        else None
    )
    storage = lakehouse_common.build_storage_aspect(
        source_uris=(location,) if location else (),
        file_format=file_format,
        size_bytes=lakehouse_common.parse_non_negative_int(
            _table_param(custom, "totalSize")
        ),
        num_items=lakehouse_common.parse_non_negative_int(
            _table_param(custom, "numRows")
        ),
    )
    if storage is not None:
      aspects[lakehouse.STORAGE_ASPECT] = storage

    # Partition fields come from top-level schema `isPartitioningKey` flags
    # only.
    data_layout = lakehouse_common.build_data_layout_aspect(
        location_fqn=lakehouse_common.location_fqn_from_uri(location),
        native_format=input_format,
        partition_fields=lakehouse_common.partition_fields_from_schema_flags(
            schema_metadata, top_level_only=True
        ),
        file_count=lakehouse_common.parse_non_negative_int(
            _table_param(custom, "numFiles")
        ),
    )
    if data_layout is not None:
      aspects[lakehouse.DATA_LAYOUT_ASPECT] = data_layout

    table_snapshot = lakehouse_common.build_table_snapshot_aspect(
        metadata_location=_table_param(custom, "metadata_location")
    )
    if table_snapshot is not None:
      aspects[lakehouse.TABLE_SNAPSHOT_ASPECT] = table_snapshot

  db_name = db_names_by_urn.get(parent_urn)
  fqn = (
      model.FqnForm("custom", (key, db_name, name), subtype="hive")
      if use_custom_fqn and key and db_name
      else None
  )

  return model.SourceObject(
      level=level,
      name=name,
      native_type=native_type,
      properties=properties,
      urn=entity.urn,
      parent_urn=parent_urn,
      schema=schema,
      aspects=aspects,
      description=lakehouse_common.text(dataset_props.get("description")),
      fqn=fqn,
  )


def _table_param(custom: Mapping[str, str], key: str) -> str | None:
  """Returns a `Table Parameters: <key>` value (or unprefixed fallback), ignoring `'null'`."""
  return _non_null_prop(
      custom, f"{_TABLE_PARAM_PREFIX}{key}"
  ) or _non_null_prop(custom, key)


def _non_null_prop(custom: Mapping[str, str], key: str) -> str | None:
  """Returns a non-empty `DESCRIBE FORMATTED` value, treating `'null'` as absent."""
  value = lakehouse_common.text(custom.get(key))
  if value is None or value.lower() == "null":
    return None
  return value


def _table_properties(
    custom: Mapping[str, str], *, extra: Mapping[str, str]
) -> dict[str, str]:
  """Extracts allow-listed table parameters and storage properties."""
  normalized: dict[str, str] = {}
  for raw_key, raw_value in custom.items():
    value = lakehouse_common.text(raw_value)
    if value is None or value.lower() == "null":
      continue
    if raw_key.startswith(_TABLE_PARAM_PREFIX):
      param_key = raw_key.removeprefix(_TABLE_PARAM_PREFIX)
      if param_key in _ALLOWED_TABLE_PARAMS:
        normalized[param_key] = value
    elif raw_key in _ALLOWED_STORAGE_PROPS:
      normalized[raw_key] = value

  allowed = _ALLOWED_TABLE_PARAMS | _ALLOWED_STORAGE_PROPS
  return lakehouse_common.filter_allowlisted_properties(
      normalized, allowed, extra=extra
  )


def _table_details(
    custom: Mapping[str, str], raw_table_type: str | None
) -> dict[str, Any] | None:
  """Builds `table-details` from format markers and `Table Type`."""
  raw_provider = _table_param(custom, "spark.sql.sources.provider")
  raw_format_marker = raw_provider or _table_param(custom, "table_type")
  table_format: str | None = None
  native_table_format: str | None = None
  if raw_format_marker is not None:
    table_format = _TABLE_FORMAT_MARKERS.get(
        raw_format_marker.lower(), "OTHER"
    )
    native_table_format = raw_format_marker

  table_type: str | None = None
  native_table_type: str | None = None
  if raw_table_type is not None:
    table_type = _TABLE_TYPE_MAP.get(raw_table_type.upper(), "OTHER")
    native_table_type = raw_table_type

  return lakehouse_common.build_table_details_aspect(
      table_format=table_format,
      native_table_format=native_table_format,
      table_type=table_type,
      native_table_type=native_table_type,
  )
