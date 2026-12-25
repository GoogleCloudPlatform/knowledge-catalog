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

"""The Hive Metastore (`hive-metastore`) source profile.

How DataHub's `hive-metastore` source maps to the lakehouse category:

  Hive Metastore               DataHub                      Knowledge Catalog
  Metastore                    no entity; the recipe's      instance
                                 `platform_instance`
  (backing DB / catalog)       container, sub-type          dropped
                                 `Catalog` (or `Database`)
  database                     container, sub-type          namespace
                                 `Schema`
  table                        dataset, sub-type `table`    table
  materialized view            dataset, sub-type `table`    view (`MATERIALIZED_VIEW`)
                                 with `table_type=MATERIALIZED_VIEW`
  view                         dataset, sub-type `view`     view

DataHub's top container (`Catalog` or `Database`) is named after `catalog_name`,
the backing RDBMS database name, or the literal `"hive"` — a connection detail,
not a Hive object. Dropping it and mapping `Schema` containers directly under
the instance gives `instance/{key}/namespaces/{db}/tables/{table}`, matching
the `hive` (HiveServer2) hierarchy.

View SQL definitions are never imported: `viewProperties` is ignored and view
SQL keys are blocked from `source-metadata.properties`. Table properties pass
through a strict allow-list so arbitrary Hive parameters cannot leak secrets or
oversized values.
"""

from collections.abc import Mapping, Sequence
import types
from typing import Any

from kc_connector.categories import lakehouse
from kc_connector.core import model
from kc_connector.profiles import lakehouse_common

_DEFAULT_THRIFT_PORT = 9083

# Explicit table format markers accepted strictly from
# `spark.sql.sources.provider`. Format is never guessed from `table_type`
# (which DataHub overwrites with the Hive table type) or `metadata_location`.
_TABLE_FORMAT_MARKERS: Mapping[str, str] = types.MappingProxyType({
    "iceberg": "ICEBERG",
    "delta": "DELTA",
    "hudi": "HUDI",
    "hive": "HIVE",
})

# Hive `table_type` values -> `table-details.tableType`.
_TABLE_TYPE_MAP: Mapping[str, str] = types.MappingProxyType({
    "MANAGED_TABLE": "MANAGED",
    "EXTERNAL_TABLE": "EXTERNAL",
})

# Allow-listed Hive table parameter keys kept in `source-metadata.properties`.
# Promoted fields (`comment`, `table_type`, `table_location`, `numFiles`,
# `numRows`, `totalSize`, `partitioned_columns`, `spark.sql.sources.provider`,
# `metadata_location`), DataHub-internal keys (`is_view`), view SQL, and
# arbitrary parameters are excluded.
_ALLOWED_PROPERTIES: frozenset[str] = frozenset({
    "EXTERNAL",
    "TRANSLATED_TO_EXTERNAL",
    "external.table.purge",
    "transactional",
    "transactional_properties",
    "orc.compress",
    "parquet.compression",
    "compressionType",
    "create_date",
})


class HiveMetastoreProfile(model.Profile):
  """DataHub's `hive-metastore` source (Thrift or SQL backend)."""

  source_type = "hive-metastore"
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
      "connection_type",
      "host_port",
      "metastore_host_port",
  )
  connector_only_settings = ("metastore_host_port",)
  printable_settings = ("env", "mode")
  instance_less_entity_types = lakehouse_common.NON_CATALOG_ENTITY_TYPES
  recipe_rules = (
      model.RecipeRule(
          setting="mode",
          allowed=("hive",),
          required=True,
          reason=(
              "other modes change the platform and drop plain Hive views"
          ),
      ),
      model.RecipeRule(
          setting="include_catalog_name_in_ids",
          allowed=(False,),
          required=True,
          reason=(
              "the backing catalog name is not part of the Hive hierarchy and"
              " would change dataset identity"
          ),
      ),
      model.RecipeRule(
          setting="enable_properties_merge",
          allowed=(False,),
          required=True,
          reason=(
              "with the default, table properties arrive as a JSON Patch record"
              " instead of a full datasetProperties aspect"
          ),
      ),
      model.RecipeRule(
          setting="simplify_nested_field_paths",
          allowed=(False,),
          required=True,
          reason="keeps one consistent v2 field path format for nested columns",
      ),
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
          setting="convert_urns_to_lowercase",
          allowed=(False,),
          required=False,
          reason="lowercasing URNs alters case-sensitive identifiers",
      ),
      model.RecipeRule(
          setting="connection_type",
          allowed=("thrift", "sql"),
          required=False,
          reason="only 'thrift' and 'sql' connection types are supported",
      ),
      model.RecipeRule(
          setting="domain",
          allowed=(),
          required=False,
          reason="domains are not imported",
      ),
      model.RecipeRule(
          setting="profiling.enabled",
          allowed=(False,),
          required=False,
          reason="profiling is not imported",
      ),
  )
  # Every warning from `hive-metastore` (`Failed to process database`,
  # `Failed to process table`, `Missing column information`) indicates partial
  # extraction and must stop the run.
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

    # First pass: collect Schema container names by URN so datasets can build
    # `custom:hive:{key}.{db}.{table}` FQNs when running in SQL mode without
    # `metastore_host_port`.
    db_names_by_urn: dict[str, str] = {}
    for entity in entities:
      if (
          entity.entity_type == "container"
          and lakehouse_common.last_subtype_lower(entity) == "schema"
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
        if isinstance(result, model.Skipped):
          skipped.append(result)
        elif isinstance(result, model.Problem):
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
              " from the Hive Metastore extractor",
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
    - Thrift mode with non-loopback `host_port`: `(dns, False, False)`.
    - Thrift mode with missing or loopback `host_port`: `(None, False, True)`.
    - SQL mode with non-loopback `metastore_host_port`: `(dns, False, False)`.
    - SQL mode with loopback `metastore_host_port`: `(None, False, True)`.
    - SQL mode without `metastore_host_port`: `(None, True, False)` so entries
      use the `custom:hive:{key}...` fallback form.
  """
  conn_type = (
      lakehouse_common.text(settings.get("connection_type")) or "sql"
  ).lower()
  if conn_type == "thrift":
    raw_addr = lakehouse_common.text(settings.get("host_port"))
    if raw_addr is None:
      return None, False, True
    dns = lakehouse_common.normalize_host_port(
        raw_addr, default_port=_DEFAULT_THRIFT_PORT
    )
    if dns is None:
      return None, False, True
    return dns, False, False

  # SQL mode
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
) -> model.SourceObject | model.Skipped | model.Problem:
  """Drops the top Catalog/Database container; maps Schema to namespace."""
  subtype = lakehouse_common.last_subtype_lower(entity)
  if subtype in ("catalog", "database") and (
      lakehouse_common.container_parent_urn(entity) is None
  ):
    return model.Skipped(entity.urn, "catalog container")

  if subtype != "schema":
    sub_types_aspect = entity.aspects.get("subTypes")
    sub_types = (
        sub_types_aspect.get("typeNames")
        if isinstance(sub_types_aspect, Mapping)
        else None
    )
    return model.Problem(
        entity.urn,
        f"the container has sub-types {sub_types!r}; the Hive Metastore"
        " extractor is known to emit only top-level ['Catalog']/['Database']"
        " and database-level ['Schema']",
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
  """Maps a Hive Metastore table, view, or materialized view dataset."""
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
        f"the dataset has sub-types {sub_types!r}; the Hive Metastore"
        " extractor is known to emit only ['table'] or ['view']",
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
  raw_table_type = lakehouse_common.text(custom.get("table_type"))

  # Check `MATERIALIZED_VIEW` first so materialized views always map to
  # `lakehouse-view` with `nativeType: MATERIALIZED_VIEW`, even if a future
  # extractor release emits them with sub-type `view`.
  if (
      raw_table_type is not None
      and raw_table_type.upper() == "MATERIALIZED_VIEW"
  ):
    level = lakehouse.VIEW
    native_type = "MATERIALIZED_VIEW"
  elif subtype == "view":
    level = lakehouse.VIEW
    native_type = "VIEW"
  else:
    level = lakehouse.TABLE
    native_type = "TABLE"

  schema, schema_err = lakehouse_common.parse_schema(
      entity.aspects.get("schemaMetadata"),
      trust_nullable=False,
  )
  if schema_err is not None:
    return model.Problem(entity.urn, schema_err)

  extra_props: dict[str, str] = {}
  if schema is not None:
    extra_props["schema_source"] = "DECLARED"

  if level == lakehouse.TABLE:
    properties = lakehouse_common.filter_allowlisted_properties(
        custom, _ALLOWED_PROPERTIES, extra=extra_props
    )
  else:
    properties = extra_props

  aspects: dict[str, Mapping[str, Any]] = {}
  if level == lakehouse.TABLE:
    table_details = _table_details(custom, raw_table_type)
    if table_details is not None:
      aspects[lakehouse.TABLE_DETAILS_ASPECT] = table_details

    location = lakehouse_common.text(custom.get("table_location"))
    storage = lakehouse_common.build_storage_aspect(
        source_uris=(location,) if location else (),
        size_bytes=lakehouse_common.parse_non_negative_int(
            custom.get("totalSize")
        ),
        num_items=lakehouse_common.parse_non_negative_int(
            custom.get("numRows")
        ),
    )
    if storage is not None:
      aspects[lakehouse.STORAGE_ASPECT] = storage

    # Partition fields come strictly from `partitioned_columns`, never from
    # schema `isPartitioningKey` flags (which also flag nested fields sharing
    # a partition column's name).
    data_layout = lakehouse_common.build_data_layout_aspect(
        location_fqn=lakehouse_common.location_fqn_from_uri(location),
        partition_fields=_partition_fields(custom.get("partitioned_columns")),
        file_count=lakehouse_common.parse_non_negative_int(
            custom.get("numFiles")
        ),
    )
    if data_layout is not None:
      aspects[lakehouse.DATA_LAYOUT_ASPECT] = data_layout

    table_snapshot = lakehouse_common.build_table_snapshot_aspect(
        metadata_location=lakehouse_common.text(custom.get("metadata_location"))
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


def _table_details(
    custom: Mapping[str, str], raw_table_type: str | None
) -> dict[str, Any] | None:
  """Builds `table-details` from `spark.sql.sources.provider` and `table_type`."""
  raw_provider = lakehouse_common.text(custom.get("spark.sql.sources.provider"))
  table_format: str | None = None
  native_table_format: str | None = None
  if raw_provider is not None:
    table_format = _TABLE_FORMAT_MARKERS.get(raw_provider.lower(), "OTHER")
    native_table_format = raw_provider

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


def _partition_fields(
    raw_partitioned_columns: str | None,
) -> tuple[lakehouse_common.PartitionField, ...]:
  """Parses comma-separated `partitioned_columns` into `PartitionField`s."""
  cleaned = lakehouse_common.text(raw_partitioned_columns)
  if cleaned is None:
    return ()
  fields: list[lakehouse_common.PartitionField] = []
  seen: set[str] = set()
  for part in cleaned.split(","):
    col = part.strip()
    if col and col not in seen:
      seen.add(col)
      fields.append(
          lakehouse_common.PartitionField(name=col, source_column=col)
      )
  return tuple(fields)
