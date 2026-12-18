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

"""The AWS Glue Data Catalog source profile.

How DataHub's AWS Glue source maps to the lakehouse category:

  AWS Glue                     DataHub                      Knowledge Catalog
  Data Catalog (account +      no entity; the recipe's      instance
    region)                      `platform_instance`
  database                     container, sub-type          namespace
                                 `Database`
  table                        dataset, sub-type `Table`    table
  view                         dataset, sub-type `View`     view

AWS Glue is a two-level catalog: databases directly under the Data Catalog,
and tables and views directly under their database. Tables can use Hive,
Iceberg, Delta, or Hudi formats; the format is recorded in `table-details`,
never as a separate entry type.

View SQL definitions are never imported: the `viewProperties` aspect is ignored
and view SQL keys are blocked from `source-metadata.properties`. Table
properties pass through an explicit allow-list so arbitrary Glue parameters
cannot leak secrets or oversized values.
"""

from collections.abc import Mapping, Sequence
import re
import types
from typing import Any

from kc_connector.categories import lakehouse
from kc_connector.core import model
from kc_connector.profiles import lakehouse_common

# Matches AWS Glue database, table, and catalog ARNs across AWS partitions.
_GLUE_ARN_RE = re.compile(
    r"^arn:aws(?:-[a-z-]+)?:glue:([a-z0-9-]+):([0-9]{12}):"
    r"(?:database|table|catalog)(?:/.*)?$"
)

# Explicit format markers accepted from Glue table parameters (`table_type`,
# `spark.sql.sources.provider`). Format is never guessed from `InputFormat` or
# `metadata_location`.
_TABLE_FORMAT_MARKERS: Mapping[str, str] = types.MappingProxyType({
    "iceberg": "ICEBERG",
    "delta": "DELTA",
    "hudi": "HUDI",
    "hive": "HIVE",
})

# Allow-listed Glue storage descriptor and table parameter keys kept in
# `source-metadata.properties`. Everything else is dropped so arbitrary Glue
# parameters cannot leak secrets, view SQL, or DataHub identifiers.
_ALLOWED_PROPERTIES: frozenset[str] = frozenset({
    "classification",
    "compressionType",
    "serde_serialization_library",
    "OutputFormat",
    "bucket_columns",
    "BucketColumns",
    "sort_columns",
    "SortColumns",
    "number_of_buckets",
    "NumberOfBuckets",
    "compressed",
    "Compressed",
    "typeOfData",
    "delimiter",
    "skip.header.line.count",
})


class GlueProfile(model.Profile):
  """DataHub's `glue` source (AWS Glue Data Catalog)."""

  source_type = "glue"
  platform = "glue"
  category = lakehouse.MAPPING
  levels = (
      lakehouse.INSTANCE,
      lakehouse.NAMESPACE,
      lakehouse.TABLE,
      lakehouse.VIEW,
  )
  entry_source_system = "AWS_GLUE"
  properties_system = "AWS_GLUE"
  fqn_system = "aws_glue"
  fqn_subtypes = types.MappingProxyType({
      lakehouse.INSTANCE: "catalog",
      lakehouse.NAMESPACE: "database",
      lakehouse.TABLE: "table",
      lakehouse.VIEW: "table",
  })
  key_setting = "platform_instance"
  extractor_takes_key = True
  recipe_settings = (
      "platform_instance",
      "aws_region",
  )
  printable_settings = ("env",)
  instance_less_entity_types = lakehouse_common.NON_CATALOG_ENTITY_TYPES
  recipe_rules = (
      model.RecipeRule(
          setting="platform",
          allowed=(),
          required=False,
          reason=(
              "entries are written as AWS Glue entries; overriding platform"
              " changes entity URNs"
          ),
      ),
      model.RecipeRule(
          setting="catalog_to_platform_instance",
          allowed=(),
          required=False,
          reason=(
              "platform_instance identifies the catalog; per-catalog overrides"
              " would mix multiple catalogs in one entry group"
          ),
      ),
      model.RecipeRule(
          setting="extract_transforms",
          allowed=(False,),
          required=True,
          reason=(
              "AWS Glue jobs belong to the ETL category and are not imported"
              " by this connector"
          ),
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
          setting="emit_s3_lineage",
          allowed=(False,),
          required=False,
          reason="the connector imports no storage lineage",
      ),
      model.RecipeRule(
          setting="extract_column_parameters",
          allowed=(False,),
          required=False,
          reason="column parameters are not imported",
      ),
      model.RecipeRule(
          setting="ignore_resource_links",
          allowed=(True,),
          required=True,
          reason=(
              "Lake Formation resource links would be imported under the link"
              " name with a copied schema"
          ),
      ),
      model.RecipeRule(
          setting="use_s3_bucket_tags",
          allowed=(False,),
          required=False,
          reason="only tags attached to the Glue table itself are imported",
      ),
      model.RecipeRule(
          setting="use_s3_object_tags",
          allowed=(False,),
          required=False,
          reason="only tags attached to the Glue table itself are imported",
      ),
      model.RecipeRule(
          setting="propagate_lakeformation_tags",
          allowed=(False,),
          required=False,
          reason=(
              "only tags attached to the Glue table itself are imported,"
              " without propagation from the database"
          ),
      ),
      model.RecipeRule(
          setting="extract_delta_schema_from_parameters",
          allowed=(True,),
          required=True,
          reason=(
              "without it, Delta tables registered by Spark arrive with a"
              " placeholder schema"
          ),
      ),
      model.RecipeRule(
          setting="profiling.enabled",
          allowed=(False,),
          required=False,
          reason="profiling reads table data and is not imported",
      ),
  )
  normal_warnings = (
      model.WarningRule(
          title=None,
          message="Failed to extract Lake Formation tags for table",
          meaning=(
              "Lake Formation tags could not be read for one or more tables;"
              " those entries are imported without business-tags"
          ),
      ),
      model.WarningRule(
          title=None,
          message="View has no SQL definition",
          meaning=(
              "a Glue view has no SQL definition; view definitions are not"
              " imported"
          ),
      ),
      model.WarningRule(
          title=None,
          message="Failed to decode Presto view definition",
          meaning=(
              "a Presto or Athena view definition could not be decoded; view"
              " definitions are not imported"
          ),
      ),
      model.WarningRule(
          title=None,
          message="Could not parse delta schema for table",
          meaning=(
              "a Delta table's schema parameter could not be parsed; the table"
              " is imported without a schema"
          ),
      ),
  )
  # `viewProperties` is deliberately excluded so view SQL is never read.
  aspects_read = frozenset({
      "containerProperties",
      "subTypes",
      "datasetProperties",
      "container",
      "schemaMetadata",
      "globalTags",
      "ownership",
  })

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    region = lakehouse_common.text(settings.get("aws_region"))
    return model.SourceObject(
        level=lakehouse.INSTANCE,
        name=key,
        native_type="DATA_CATALOG",
        properties={},
        region=region,
        # Account ID comes from the Glue ARNs in `qualifiedName`; `convert`
        # sets `top_fqn_segments=(region, account_id)` and clears `omit_fqn`.
        omit_fqn=True,
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    recipe_region = lakehouse_common.text(settings.get("aws_region"))

    objects: list[model.SourceObject] = []
    skipped: list[model.Skipped] = []
    problems: list[model.Problem] = []
    regions: set[str] = set()
    account_ids: set[str] = set()

    if recipe_region is None:
      problems.append(
          model.Problem(
              "",
              "the recipe must set source.config.aws_region to a non-empty AWS"
              " region",
          )
      )
    else:
      regions.add(recipe_region)

    for entity in entities:
      if entity.entity_type in lakehouse_common.NON_CATALOG_ENTITY_TYPES:
        skipped.append(model.Skipped(entity.urn, f"{entity.entity_type} entity"))
        continue
      if entity.entity_type == "container":
        result = _database(entity, recipe_region)
      elif entity.entity_type == "dataset":
        result = _dataset(entity, recipe_region)
      else:
        problems.append(
            model.Problem(
                entity.urn,
                f"entities of type {entity.entity_type!r} are not known to"
                " come from the AWS Glue extractor",
            )
        )
        continue

      if isinstance(result, model.Problem):
        problems.append(result)
        continue
      arn_region, account_id, obj = result
      if arn_region is not None:
        regions.add(arn_region)
      if account_id is not None:
        account_ids.add(account_id)
      objects.append(obj)

    if len(regions) > 1:
      problems.append(
          model.Problem(
              objects[0].urn or "" if objects else "",
              "Glue entities come from more than one AWS region:"
              f" {', '.join(sorted(regions))}",
          )
      )
    if len(account_ids) > 1:
      problems.append(
          model.Problem(
              objects[0].urn or "" if objects else "",
              "Glue entities come from more than one AWS account:"
              f" {', '.join(sorted(account_ids))}",
          )
      )

    resolved_region = recipe_region or (
        next(iter(regions)) if len(regions) == 1 else None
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
        skipped=tuple(skipped),
        problems=tuple(problems),
        top_fqn_segments=top_fqn_segments,
        top_omit_fqn=top_omit_fqn,
        top_region=resolved_region,
    )


def _extract_glue_arn(
    qualified_name: Any,
) -> tuple[str | None, str | None]:
  """Extracts `(region, account_id)` from a Glue ARN, or `(None, None)`."""
  cleaned = lakehouse_common.text(qualified_name)
  if cleaned is None:
    return None, None
  match = _GLUE_ARN_RE.fullmatch(cleaned)
  if match is None:
    return None, None
  return match.group(1), match.group(2)


def _database(
    entity: model.Entity, recipe_region: str | None
) -> tuple[str | None, str | None, model.SourceObject] | model.Problem:
  """Maps a Glue database container to a `lakehouse-namespace` object."""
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
        f"the container has sub-types {sub_types!r}; the AWS Glue extractor is"
        " known to emit only ['Database']",
    )

  name = lakehouse_common.container_name(entity)
  if name is None:
    return model.Problem(entity.urn, "the database container has no name")

  container_props = entity.aspects.get("containerProperties", {})
  arn_region, account_id = _extract_glue_arn(
      container_props.get("qualifiedName")
      if isinstance(container_props, Mapping)
      else None
  )
  if arn_region and recipe_region and arn_region != recipe_region:
    return model.Problem(
        entity.urn,
        f"database ARN region {arn_region!r} does not match aws_region"
        f" {recipe_region!r}",
    )

  obj = model.SourceObject(
      level=lakehouse.NAMESPACE,
      name=name,
      native_type="DATABASE",
      properties={},
      urn=entity.urn,
      parent_urn=None,
      description=lakehouse_common.container_description(entity),
      region=arn_region or recipe_region,
  )
  return arn_region, account_id, obj


def _dataset(
    entity: model.Entity, recipe_region: str | None
) -> tuple[str | None, str | None, model.SourceObject] | model.Problem:
  """Maps a Glue table or view dataset to a `lakehouse-table` or `-view`."""
  subtype = lakehouse_common.last_subtype_lower(entity)
  if subtype == "table":
    level = lakehouse.TABLE
    native_type = "TABLE"
  elif subtype == "view":
    level = lakehouse.VIEW
    native_type = "VIEW"
  else:
    sub_types_aspect = entity.aspects.get("subTypes")
    sub_types = (
        sub_types_aspect.get("typeNames")
        if isinstance(sub_types_aspect, Mapping)
        else None
    )
    return model.Problem(
        entity.urn,
        f"the dataset has sub-types {sub_types!r}; the AWS Glue extractor is"
        " known to emit only ['Table'] or ['View']",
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

  arn_region, account_id = _extract_glue_arn(dataset_props.get("qualifiedName"))
  if arn_region and recipe_region and arn_region != recipe_region:
    return model.Problem(
        entity.urn,
        f"dataset ARN region {arn_region!r} does not match aws_region"
        f" {recipe_region!r}",
    )

  custom = lakehouse_common.custom_properties(dataset_props)

  schema, schema_err = lakehouse_common.parse_schema(
      entity.aspects.get("schemaMetadata"), trust_nullable=False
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
    table_details = _table_details(custom)
    if table_details is not None:
      aspects[lakehouse.TABLE_DETAILS_ASPECT] = table_details

    location = lakehouse_common.text(custom.get("Location"))
    input_format = lakehouse_common.text(custom.get("InputFormat"))
    storage_format = (
        lakehouse_common.INPUT_FORMAT_TO_STORAGE_FORMAT.get(input_format)
        if input_format
        else None
    )
    storage = lakehouse_common.build_storage_aspect(
        source_uris=(location,) if location else (),
        file_format=storage_format,
        size_bytes=lakehouse_common.parse_non_negative_int(
            custom.get("totalSize")
        ),
        num_items=lakehouse_common.parse_non_negative_int(
            custom.get("numRows")
        ),
    )
    if storage is not None:
      aspects[lakehouse.STORAGE_ASPECT] = storage

    # Glue does not mark partition keys in schema fields; never set
    # `partitionFields`.
    data_layout = lakehouse_common.build_data_layout_aspect(
        location_fqn=lakehouse_common.location_fqn_from_uri(location),
        native_format=input_format,
    )
    if data_layout is not None:
      aspects[lakehouse.DATA_LAYOUT_ASPECT] = data_layout

    table_snapshot = lakehouse_common.build_table_snapshot_aspect(
        metadata_location=lakehouse_common.text(custom.get("metadata_location"))
    )
    if table_snapshot is not None:
      aspects[lakehouse.TABLE_SNAPSHOT_ASPECT] = table_snapshot

  tags_aspect, labels = lakehouse_common.business_tags_and_labels(
      entity.aspects
  )
  if tags_aspect is not None:
    aspects[lakehouse.BUSINESS_TAGS_ASPECT] = tags_aspect

  contacts = lakehouse_common.contacts_aspect(entity.aspects)
  if contacts is not None:
    aspects[lakehouse.CONTACTS_ASPECT] = contacts

  obj = model.SourceObject(
      level=level,
      name=name,
      native_type=native_type,
      properties=properties,
      urn=entity.urn,
      parent_urn=parent_urn,
      schema=schema,
      aspects=aspects,
      description=lakehouse_common.text(dataset_props.get("description")),
      labels=labels,
      region=arn_region or recipe_region,
  )
  return arn_region, account_id, obj


def _table_details(custom: Mapping[str, str]) -> dict[str, Any] | None:
  """Builds `table-details` from Glue format markers, never guessing."""
  raw_marker = lakehouse_common.text(custom.get("table_type"))
  if raw_marker is None:
    raw_marker = lakehouse_common.text(
        custom.get("spark.sql.sources.provider")
    )
  if raw_marker is None:
    return None
  table_format = _TABLE_FORMAT_MARKERS.get(raw_marker.lower(), "OTHER")
  return lakehouse_common.build_table_details_aspect(
      table_format=table_format,
      native_table_format=raw_marker,
  )
