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

"""The Amazon Redshift source profile.

How DataHub's Redshift source maps to the database category:

  Amazon Redshift              DataHub                      Knowledge Catalog
  cluster / workgroup          no entity; the recipe's      instance
                               `platform_instance`
  database                     container, sub-type          database
                               `Database`
  schema                       container, sub-type          schema
                               `Schema`
  table                        dataset, sub-type `Table`    table
  external table (Spectrum)    dataset, sub-type `Table`,   table, native type
                               `table_type=EXTERNAL_TABLE`  `EXTERNAL_TABLE`
  view, late-binding view      dataset, sub-type `View`     view
  materialized view            dataset, sub-type `View`,    view, native type
                               `viewProperties.materialized` `MATERIALIZED_VIEW`

Each recipe extracts one Redshift database. Every table and view sits under its
schema, carries a `schema` aspect from Redshift's system catalog views, and
carries a `sql-access` aspect with `dialect` set to `Redshift`.

FQNs. Knowledge Catalog's predefined `redshift` FQN registry requires a
three-segment cluster prefix: `redshift:{clusterId}.{region}.{port}` followed
by `.{database}`, `.{schema}`, and `.{table}`. When `host_port` matches a
standard AWS Redshift Provisioned or Serverless endpoint, the profile extracts
`(clusterId, region, port)` for `fqn_segments` and writes `region` to
`source-metadata.region`. For custom DNS names, VPC endpoints, or local SSH
tunnels that do not identify an AWS region, `fullyQualifiedName` is omitted so
the import never fails region validation.

Types. DataHub's Redshift source maps `TIMESTAMP WITH TIME ZONE`, `TIME WITH
TIME ZONE`, `TIME WITHOUT TIME ZONE`, `BINARY VARYING(...)`, `GEOMETRY`,
`GEOGRAPHY`, and `INTERVAL` to `NullType`. The profile maps them by their
native type prefix: date/time/interval types to `DATETIME` and binary types to
`STRING` (matching Knowledge Catalog's managed SQL connectors and sibling
database profiles), and `GEOMETRY`/`GEOGRAPHY` to `GEOSPATIAL`. `SUPER` and
`HLLSKETCH` stay `OTHER`.

Physical layout & view security. DataHub emits `DIST_KEY` and `SORT_KEY` column
tags as separate `tag` entities (without `dataPlatformInstance`) and attaches
them to columns in `schemaMetadata`. The profile skips the standalone `tag`
entities and records `dist_key: "true"` and `sort_key: "true"` in column
`annotations`, plus `dist_style` and external-table `location` (from an
explicit allow-list) in `source-metadata.properties`. View SQL in
`viewProperties.viewLogic` is never read or imported.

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
_TAG_DIST_KEY = "urn:li:tag:DIST_KEY"
_TAG_SORT_KEY = "urn:li:tag:SORT_KEY"

EXTERNAL_TABLE = "EXTERNAL_TABLE"
MATERIALIZED_VIEW = "MATERIALIZED_VIEW"

# Standard AWS Redshift Serverless and Provisioned DNS patterns.
# Serverless: <workgroup>.<account-id>.<region>.redshift-serverless.amazonaws.com
# Provisioned: <cluster-id>.<random-id>.<region>.redshift.amazonaws.com
_SERVERLESS_HOST_RE = re.compile(
    r"^([a-z0-9-]+)\.[0-9]{12}\.([a-z0-9-]+)"
    r"\.redshift-serverless\.amazonaws\.com(?:\.cn)?$",
    re.IGNORECASE,
)
_PROVISIONED_HOST_RE = re.compile(
    r"^([a-z0-9-]+)\.[a-z0-9-]+\.([a-z0-9-]+)"
    r"\.redshift\.amazonaws\.com(?:\.cn)?$",
    re.IGNORECASE,
)

# Built-in Redshift and PostgreSQL system schemas excluded defensively even
# when `schema_pattern.deny` is cleared.
_SYSTEM_SCHEMAS = frozenset({
    "catalog_history",
    "information_schema",
    "pg_auto_copy",
    "pg_automv",
    "pg_catalog",
    "pg_internal",
    "pg_mv",
    "pg_s3",
    "pg_toast",
})

# Explicit allow-list of `datasetProperties.customProperties` keys imported on
# tables. Operational/internal keys (`parameters`, `serde_parameters`,
# `input_parameters`, `output_parameters`) and `table_type` (captured in
# `nativeType`) are intentionally excluded.
_ALLOWED_TABLE_PROPERTIES = ("dist_style", "location")

_RULES = sql_common.Rules(
    dialect="Redshift",
    container_kinds=types.MappingProxyType({
        "Database": sql_common.DATABASE_KIND,
        "Schema": sql_common.SCHEMA_KIND,
    }),
    # Binary columns map to STRING, matching Knowledge Catalog's managed Cloud
    # SQL / AlloyDB connectors and sibling database profiles.
    metadata_types=types.MappingProxyType({"BytesType": "STRING"}),
    # DataHub's Redshift source emits NullType for TIMESTAMP WITH TIME ZONE,
    # TIME WITH/WITHOUT TIME ZONE, BINARY VARYING, GEOMETRY, GEOGRAPHY, and
    # INTERVAL. Map them cleanly by native type prefix.
    native_metadata_types=types.MappingProxyType({
        "BINARY": "STRING",
        "DATE": "DATETIME",
        "GEOGRAPHY": "GEOSPATIAL",
        "GEOMETRY": "GEOSPATIAL",
        "INTERVAL": "DATETIME",
        "TIME": "DATETIME",
        "TIMESTAMP": "DATETIME",
        "TIMESTAMPTZ": "DATETIME",
        "TIMETZ": "DATETIME",
        "VARBYTE": "STRING",
    }),
    system_containers=types.MappingProxyType(
        {database.SCHEMA: _SYSTEM_SCHEMAS}
    ),
    skipped_entity_types=types.MappingProxyType({
        "tag": "column dist/sort key tag materialized by DataHub",
    }),
    # DataHub's Redshift source does not extract primary or foreign keys.
    keys=False,
)

_LINEAGE_OFF_REASON = (
    "the connector imports no lineage, and with it on the extractor reads"
    " query history or writes lineage/query entities that the connector cannot"
    " map"
)


def _parse_redshift_endpoint(
    raw_host_port: Any,
) -> tuple[str, str, str] | None:
  """Parses `(cluster_id, region, port)` from a standard AWS Redshift host_port.

  Args:
    raw_host_port: The `host_port` recipe value, e.g.
      `my-workgroup.123456789012.us-east-2.redshift-serverless.amazonaws.com:5439`.

  Returns:
    `(cluster_id, region_lower, port)` if `raw_host_port` matches a standard
    AWS Redshift Provisioned or Serverless endpoint with a numeric port,
    otherwise None.
  """
  if not isinstance(raw_host_port, str):
    return None
  cleaned = raw_host_port.strip()
  if not cleaned or ":" not in cleaned:
    return None
  host, _, port = cleaned.rpartition(":")
  host = host.strip()
  port = port.strip()
  if not host or not port.isdigit():
    return None
  match = _SERVERLESS_HOST_RE.fullmatch(host) or _PROVISIONED_HOST_RE.fullmatch(
      host
  )
  if match is None:
    return None
  cluster_id, region = match.groups()
  return (cluster_id.lower(), region.lower(), port)


class RedshiftProfile(model.Profile):
  """DataHub's `redshift` source."""

  source_type = "redshift"
  platform = "redshift"
  category = database.MAPPING
  levels = (
      database.INSTANCE,
      database.DATABASE,
      database.SCHEMA,
      database.TABLE,
      database.VIEW,
  )
  entry_source_system = "REDSHIFT"
  properties_system = "REDSHIFT"
  fqn_system = "redshift"
  key_setting = "platform_instance"
  # `host_port` is read only to derive `(clusterId, region, port)` for the
  # predefined `redshift:` FQN and `source-metadata.region`. Credentials
  # (`username`, `password`, `extra_client_options`, `options`) stay out of
  # both lists so redaction masks them.
  recipe_settings = ("platform_instance", "host_port", "is_serverless")
  printable_settings = ("env", "database")
  instance_less_entity_types = frozenset({"tag"})
  recipe_rules = (
      *sql_common.RECIPE_RULES,
      # DataHub's default is true, which emits JSON Patch MCPs instead of full
      # `datasetProperties` aspects.
      model.RecipeRule(
          setting="patch_custom_properties",
          allowed=(False,),
          required=True,
          reason=(
              "with the default, dataset properties arrive as JSON Patch"
              " records instead of a full datasetProperties aspect"
          ),
      ),
      # All lineage flags default to true in DataHub's Redshift source.
      model.RecipeRule(
          setting="include_table_lineage",
          allowed=(False,),
          required=True,
          reason=_LINEAGE_OFF_REASON,
      ),
      model.RecipeRule(
          setting="include_copy_lineage",
          allowed=(False,),
          required=True,
          reason=_LINEAGE_OFF_REASON,
      ),
      model.RecipeRule(
          setting="include_unload_lineage",
          allowed=(False,),
          required=True,
          reason=_LINEAGE_OFF_REASON,
      ),
      model.RecipeRule(
          setting="include_share_lineage",
          allowed=(False,),
          required=True,
          reason=_LINEAGE_OFF_REASON,
      ),
      model.RecipeRule(
          setting="include_table_rename_lineage",
          allowed=(False,),
          required=True,
          reason=_LINEAGE_OFF_REASON,
      ),
      # Defaults to true and emits a benign warning when lineage and query
      # usage statistics are disabled.
      model.RecipeRule(
          setting="lineage_generate_queries",
          allowed=(False,),
          required=True,
          reason=_LINEAGE_OFF_REASON,
      ),
      # Defaults to true and triggers a DataHub warning when
      # `include_usage_statistics` is false.
      model.RecipeRule(
          setting="include_query_usage_statistics",
          allowed=(False,),
          required=True,
          reason=(
              "the connector imports no usage statistics, and leaving this on"
              " with include_usage_statistics disabled emits an extractor"
              " warning"
          ),
      ),
      model.RecipeRule(
          setting="include_usage_statistics",
          allowed=(False,),
          required=False,
          reason="the connector imports no usage statistics",
      ),
      model.RecipeRule(
          setting="extract_ownership",
          allowed=(False,),
          required=False,
          reason="ownership is not imported by the database category",
      ),
      model.RecipeRule(
          setting="include_tables",
          allowed=(True, False),
          required=False,
          reason="include_tables must be a boolean",
      ),
      model.RecipeRule(
          setting="include_views",
          allowed=(True, False),
          required=False,
          reason="include_views must be a boolean",
      ),
      model.RecipeRule(
          setting="is_serverless",
          allowed=(True, False),
          required=False,
          reason="is_serverless must be a boolean",
      ),
  )
  normal_warnings = ()
  # Only `viewProperties.materialized` is read; `viewLogic` is never read.
  aspects_read = sql_common.ASPECTS_READ | frozenset({"viewProperties"})
  resource_with_project = True

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    endpoint = _parse_redshift_endpoint(settings.get("host_port"))
    native_type = (
        "WORKGROUP" if settings.get("is_serverless") is True else "CLUSTER"
    )
    if endpoint is not None:
      cluster_id, region, port = endpoint
      return model.SourceObject(
          level=database.INSTANCE,
          name=key,
          native_type=native_type,
          properties={},
          fqn_segments=(cluster_id, region, port),
          region=region,
      )
    return model.SourceObject(
        level=database.INSTANCE,
        name=key,
        native_type=native_type,
        properties={},
        omit_fqn=True,
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    del settings
    conversion = sql_common.convert(entities, _RULES)
    entities_by_urn = {
        entity.urn: entity
        for entity in entities
        if entity.entity_type == _DATASET
    }
    objects = tuple(
        _enrich_object(obj, entities_by_urn.get(obj.urn or ""))
        for obj in conversion.objects
    )
    return dataclasses.replace(conversion, objects=objects)


def _enrich_object(
    obj: model.SourceObject, entity: model.Entity | None
) -> model.SourceObject:
  """Adds Redshift-specific native types, allow-listed properties, and tags."""
  if entity is None:
    return obj
  if obj.level == database.VIEW:
    view_props = entity.aspects.get("viewProperties")
    if isinstance(view_props, Mapping) and view_props.get("materialized") is True:
      return dataclasses.replace(obj, native_type=MATERIALIZED_VIEW)
    return obj
  if obj.level != database.TABLE:
    return obj

  dataset_props = entity.aspects.get("datasetProperties")
  custom = (
      dataset_props.get("customProperties")
      if isinstance(dataset_props, Mapping)
      else None
  )
  native_type = obj.native_type
  properties = dict(obj.properties)
  if isinstance(custom, Mapping):
    if custom.get("table_type") == EXTERNAL_TABLE:
      native_type = EXTERNAL_TABLE
    for prop_key in _ALLOWED_TABLE_PROPERTIES:
      val = custom.get(prop_key)
      if isinstance(val, str) and val.strip():
        properties[prop_key] = val.strip()

  schema = obj.schema
  if schema is not None:
    col_annotations = _column_key_annotations(entity)
    if col_annotations:
      new_fields = tuple(
          dataclasses.replace(
              field,
              annotations={**field.annotations, **col_annotations[field.name]},
          )
          if field.name in col_annotations
          else field
          for field in schema.fields
      )
      schema = dataclasses.replace(schema, fields=new_fields)

  return dataclasses.replace(
      obj,
      native_type=native_type,
      properties=properties,
      schema=schema,
  )


def _column_key_annotations(
    entity: model.Entity,
) -> Mapping[str, Mapping[str, str]]:
  """Extracts Redshift DIST_KEY and SORT_KEY column annotations."""
  schema_meta = entity.aspects.get("schemaMetadata")
  if not isinstance(schema_meta, Mapping):
    return {}
  fields = schema_meta.get("fields")
  if not isinstance(fields, list):
    return {}
  annotations_by_col: dict[str, dict[str, str]] = {}
  for field in fields:
    if not isinstance(field, Mapping):
      continue
    name = field.get("fieldPath")
    if not isinstance(name, str) or not name:
      continue
    global_tags = field.get("globalTags")
    if not isinstance(global_tags, Mapping):
      continue
    tags = global_tags.get("tags")
    if not isinstance(tags, list):
      continue
    ann: dict[str, str] = {}
    for tag_entry in tags:
      if not isinstance(tag_entry, Mapping):
        continue
      tag_urn = tag_entry.get("tag")
      if tag_urn == _TAG_DIST_KEY:
        ann["dist_key"] = "true"
      elif tag_urn == _TAG_SORT_KEY:
        ann["sort_key"] = "true"
    if ann:
      annotations_by_col[name] = ann
  return annotations_by_col
