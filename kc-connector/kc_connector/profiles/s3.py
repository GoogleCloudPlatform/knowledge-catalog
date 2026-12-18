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

"""The Amazon S3 source profile.

How DataHub's `s3` source maps to the lakehouse category:

  Amazon S3                    DataHub                      Knowledge Catalog
  set of buckets (recipe)      no entity; the recipe's      instance (INSTANCE)
                                 `platform_instance`
  bucket                       container, sub-type          bucket (BUCKET)
                                 `S3 bucket`
  prefix / folder              container, sub-type          skipped (not
                                 `Folder`                     imported)
  single file or folder        dataset, no sub-type         fileset (FILESET)
    matching a path spec

Intermediate `Folder` containers carry only their name and are skipped; every
fileset's parent is its `S3 bucket` container, found by walking the container
chain. The fileset's path below the bucket is reconstructed from the container
chain and `datasetProperties.name` (never by splitting the URN) and encoded as
one segment of the entry ID.

For folder filesets, DataHub's file count and byte size cover only sampled
partitions, so `storage.sizeBytes` and `data-layout.fileCount` are populated
for single-file filesets only.
"""

from collections.abc import Mapping, Sequence
import posixpath
from typing import Any
import urllib.parse

from kc_connector.categories import lakehouse
from kc_connector.core import model
from kc_connector.profiles import lakehouse_common

_MAX_CONTAINER_DEPTH = 64

# Compression suffixes stripped before resolving the data format extension,
# matching DataHub's `PathSpec.resolve_format_extension`.
_COMPRESSION_EXTENSIONS = frozenset({
    "gz",
    "gzip",
    "bz2",
    "xz",
    "zst",
    "snappy",
})

# Formats whose DataHub schema inference emits dotted field paths for nested
# objects instead of v2 field paths.
_DOTTED_PATH_EXTENSIONS = frozenset({"json", "jsonl", "ndjson"})


class S3Profile(model.Profile):
  """DataHub's `s3` source (Amazon S3)."""

  source_type = "s3"
  platform = "s3"
  category = lakehouse.MAPPING
  levels = (
      lakehouse.INSTANCE,
      lakehouse.BUCKET,
      lakehouse.FILESET,
  )
  entry_source_system = "AMAZON_S3"
  properties_system = "AMAZON_S3"
  fqn_system = "s3"
  key_setting = "platform_instance"
  extractor_takes_key = True
  recipe_settings = (
      "platform_instance",
      "aws_config.aws_region",
      "path_specs",
  )
  printable_settings = ("env",)
  instance_less_entity_types = lakehouse_common.NON_CATALOG_ENTITY_TYPES
  recipe_rules = (
      model.RecipeRule(
          setting="platform",
          allowed=(),
          required=False,
          reason=(
              "entries are written as Amazon S3 entries; overriding platform"
              " changes entity URNs"
          ),
      ),
      model.RecipeRule(
          setting="convert_urns_to_lowercase",
          allowed=(False,),
          required=False,
          reason="lowercasing URNs changes object names and entry IDs",
      ),
      model.RecipeRule(
          setting="use_s3_content_type",
          allowed=(False,),
          required=False,
          reason=(
              "file format is resolved from the file extension, not S3"
              " Content-Type headers"
          ),
      ),
      model.RecipeRule(
          setting="add_partition_columns_to_schema",
          allowed=(True,),
          required=True,
          reason=(
              "schema partition flags are the only source of"
              " data-layout.partitionFields"
          ),
      ),
      model.RecipeRule(
          setting="use_s3_bucket_tags",
          allowed=(False,),
          required=False,
          reason=(
              "the extractor copies bucket tags onto every dataset instead of"
              " the bucket"
          ),
      ),
      model.RecipeRule(
          setting="profiling.enabled",
          allowed=(False,),
          required=False,
          reason="profiling reads object data and is not imported",
      ),
  )
  normal_warnings = (
      model.WarningRule(
          title="Failed to extract schema from file",
          message=(
              "Schema may be missed for dataset because of failure when"
              " extracting schema from file"
          ),
          meaning=(
              "schema extraction failed for one or more filesets; those"
              " entries are imported without a schema"
          ),
      ),
      model.WarningRule(
          title=None,
          message="Could not infer schema for file",
          meaning=(
              "schema inference failed for one or more filesets; those"
              " entries are imported without a schema"
          ),
      ),
      model.WarningRule(
          title=None,
          message="File has unsupported extension",
          meaning=(
              "one or more filesets have an extension without a schema"
              " inferrer; those entries are imported without a schema"
          ),
      ),
  )
  aspects_read = frozenset({
      "container",
      "containerProperties",
      "datasetProperties",
      "globalTags",
      "partitionsSummary",
      "schemaMetadata",
      "subTypes",
  })

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    region = lakehouse_common.text(settings.get("aws_config.aws_region"))
    return model.SourceObject(
        level=lakehouse.INSTANCE,
        name=key,
        native_type="INSTANCE",
        properties={},
        omit_own_fqn=True,
        region=region,
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    region = lakehouse_common.text(settings.get("aws_config.aws_region"))

    objects: list[model.SourceObject] = []
    skipped: list[model.Skipped] = []
    problems: list[model.Problem] = []

    path_specs = settings.get("path_specs")
    if isinstance(path_specs, list):
      for idx, spec in enumerate(path_specs):
        if isinstance(spec, Mapping) and spec.get("emit_folders_only") is True:
          problems.append(
              model.Problem(
                  "",
                  f"source.config.path_specs[{idx}] sets"
                  " emit_folders_only: true; folders are not imported into"
                  " Knowledge Catalog",
              )
          )

    containers_by_urn: dict[str, model.Entity] = {
        entity.urn: entity
        for entity in entities
        if entity.entity_type == "container"
    }

    for entity in entities:
      if entity.entity_type in lakehouse_common.NON_CATALOG_ENTITY_TYPES:
        skipped.append(
            model.Skipped(entity.urn, f"{entity.entity_type} entity")
        )
        continue

      if entity.entity_type == "container":
        subtype = lakehouse_common.last_subtype_lower(entity)
        if subtype == "folder":
          skipped.append(
              model.Skipped(entity.urn, "intermediate folder container")
          )
          continue
        if subtype == "s3 bucket":
          result = _bucket(entity, region)
        else:
          sub_types_aspect = entity.aspects.get("subTypes")
          sub_types = (
              sub_types_aspect.get("typeNames")
              if isinstance(sub_types_aspect, Mapping)
              else None
          )
          result = model.Problem(
              entity.urn,
              f"the container has sub-types {sub_types!r}; the Amazon S3"
              " extractor is known to emit only ['S3 bucket'] or ['Folder']",
          )
      elif entity.entity_type == "dataset":
        result = _fileset(entity, region, containers_by_urn)
      else:
        result = model.Problem(
            entity.urn,
            f"entities of type {entity.entity_type!r} are not known to come"
            " from the Amazon S3 extractor",
        )

      if isinstance(result, model.Problem):
        problems.append(result)
      else:
        objects.append(result)

    return model.Conversion(
        objects=tuple(objects),
        skipped=tuple(skipped),
        problems=tuple(problems),
    )


def _is_bucket(entity: model.Entity) -> bool:
  return lakehouse_common.last_subtype_lower(entity) == "s3 bucket"


def _bucket(
    entity: model.Entity, region: str | None
) -> model.SourceObject | model.Problem:
  """Maps an `S3 bucket` container to a `lakehouse-bucket` object."""
  name = lakehouse_common.container_name(entity)
  if name is None:
    return model.Problem(entity.urn, "the S3 bucket container has no name")
  return model.SourceObject(
      level=lakehouse.BUCKET,
      name=name,
      native_type="BUCKET",
      properties={},
      urn=entity.urn,
      parent_urn=None,
      description=lakehouse_common.container_description(entity),
      fqn=model.FqnForm("s3", (name,)),
      region=region,
  )


def _folder_path_to_bucket(
    start_urn: str,
    bucket_urn: str,
    containers_by_urn: Mapping[str, model.Entity],
) -> tuple[str, ...] | None:
  """Collects folder names from directly under `bucket_urn` down to `start_urn`."""
  parts_reversed: list[str] = []
  current_urn: str | None = start_urn
  seen: set[str] = set()
  for _ in range(_MAX_CONTAINER_DEPTH):
    if not current_urn or current_urn in seen:
      return None
    if current_urn == bucket_urn:
      return tuple(reversed(parts_reversed))
    seen.add(current_urn)
    container = containers_by_urn.get(current_urn)
    if container is None:
      return None
    props = container.aspects.get("containerProperties")
    raw_name = props.get("name") if isinstance(props, Mapping) else None
    if not isinstance(raw_name, str):
      return None
    # Empty folder names are allowed (for S3 keys with empty path segments such
    # as `a//b`).
    parts_reversed.append(raw_name)
    current_urn = lakehouse_common.container_parent_urn(container)
  return None


def _file_extension(path: str | None) -> str | None:
  """Extracts the lowercase format extension without leading dot, stripping compression."""
  cleaned = lakehouse_common.text(path)
  if cleaned is None:
    return None
  if "://" in cleaned:
    try:
      parsed = urllib.parse.urlparse(cleaned)
    except ValueError:
      return None
    cleaned = parsed.path
  basename = posixpath.basename(cleaned.rstrip("/"))
  if not basename or "." not in basename:
    return None
  stem, ext = posixpath.splitext(basename)
  ext = ext.lstrip(".").lower()
  if not ext:
    return None
  if ext in _COMPRESSION_EXTENSIONS:
    _, inner_ext = posixpath.splitext(stem)
    inner_ext = inner_ext.lstrip(".").lower()
    return inner_ext or None
  return ext


def _is_single_file_fileset(
    *,
    source_uri: str,
    schema_inferred_from: str | None,
    custom: Mapping[str, str],
    display_name: str,
    has_partitions_summary: bool,
) -> bool:
  """Determines whether an S3 dataset represents a single file (vs a folder)."""
  if schema_inferred_from is not None:
    return (
        lakehouse_common.normalize_storage_uri(schema_inferred_from)
        == source_uri
    )
  if has_partitions_summary or "number_of_partitions" in custom:
    return False
  return (
      lakehouse_common.parse_non_negative_int(custom.get("number_of_files"))
      == 1
      and _file_extension(display_name) is not None
  )


def _fileset(
    entity: model.Entity,
    region: str | None,
    containers_by_urn: Mapping[str, model.Entity],
) -> model.SourceObject | model.Problem:
  """Maps an S3 dataset to a `lakehouse-fileset` object."""
  direct_parent_urn = lakehouse_common.container_parent_urn(entity)
  if direct_parent_urn is None:
    return model.Problem(entity.urn, "the fileset names no parent container")

  bucket_entity = lakehouse_common.walk_to_ancestor(
      direct_parent_urn, containers_by_urn, _is_bucket
  )
  if bucket_entity is None:
    return model.Problem(
        entity.urn,
        "the fileset's container chain does not reach an S3 bucket container",
    )
  bucket_name = lakehouse_common.container_name(bucket_entity)
  if bucket_name is None:
    return model.Problem(
        entity.urn, "the fileset's parent S3 bucket container has no name"
    )

  dataset_props = entity.aspects.get("datasetProperties")
  if not isinstance(dataset_props, Mapping):
    return model.Problem(entity.urn, "the fileset has no datasetProperties")
  display_name = lakehouse_common.raw_text(dataset_props.get("name"))
  if display_name is None:
    return model.Problem(entity.urn, "the fileset has no name")

  folder_parts = _folder_path_to_bucket(
      direct_parent_urn, bucket_entity.urn, containers_by_urn
  )
  if folder_parts is None:
    return model.Problem(
        entity.urn,
        "could not reconstruct the fileset's path from its folder chain",
    )
  path_below_bucket = "/".join((*folder_parts, display_name))
  source_uri = f"s3://{bucket_name}/{path_below_bucket}"
  fqn = model.FqnForm("s3", (bucket_name, path_below_bucket))

  custom = lakehouse_common.custom_properties(dataset_props)
  schema_inferred_from = lakehouse_common.sanitize_uri(
      custom.get("schema_inferred_from")
  )
  is_single_file = _is_single_file_fileset(
      source_uri=source_uri,
      schema_inferred_from=schema_inferred_from,
      custom=custom,
      display_name=display_name,
      has_partitions_summary="partitionsSummary" in entity.aspects,
  )

  ext = _file_extension(schema_inferred_from)
  if ext is None and is_single_file:
    ext = _file_extension(path_below_bucket)
  storage_format = (
      lakehouse_common.FILE_EXTENSION_TO_FORMAT.get(ext) if ext else None
  )

  schema_metadata = entity.aspects.get("schemaMetadata")
  schema, schema_err = lakehouse_common.parse_schema(
      schema_metadata,
      trust_nullable=False,
      split_dotted_paths=(ext in _DOTTED_PATH_EXTENSIONS),
  )
  if schema_err is not None:
    return model.Problem(entity.urn, schema_err)

  properties: dict[str, str] = {}
  if schema is not None:
    properties["schema_source"] = "INFERRED"
    if schema_inferred_from is not None:
      properties["schema_inferred_from"] = schema_inferred_from

  size_bytes = (
      lakehouse_common.parse_non_negative_int(custom.get("size_in_bytes"))
      if is_single_file
      else None
  )
  file_count = (
      lakehouse_common.parse_non_negative_int(custom.get("number_of_files"))
      if is_single_file
      else None
  )

  aspects: dict[str, Mapping[str, Any]] = {}
  storage = lakehouse_common.build_storage_aspect(
      source_uris=(source_uri,),
      service="S3",
      file_format=storage_format,
      size_bytes=size_bytes,
  )
  if storage is not None:
    aspects[lakehouse.STORAGE_ASPECT] = storage

  partition_fields = lakehouse_common.partition_fields_from_schema_flags(
      schema_metadata
  )
  data_layout = lakehouse_common.build_data_layout_aspect(
      location_fqn=lakehouse_common.format_fqn_form(fqn),
      native_format=ext,
      partition_fields=partition_fields,
      file_count=file_count,
  )
  if data_layout is not None:
    aspects[lakehouse.DATA_LAYOUT_ASPECT] = data_layout

  tags_aspect, labels = lakehouse_common.business_tags_and_labels(
      entity.aspects
  )
  if tags_aspect is not None:
    aspects[lakehouse.BUSINESS_TAGS_ASPECT] = tags_aspect

  return model.SourceObject(
      level=lakehouse.FILESET,
      name=path_below_bucket,
      display_name=display_name,
      resource_name=path_below_bucket,
      native_type="FILESET",
      properties=properties,
      urn=entity.urn,
      parent_urn=bucket_entity.urn,
      schema=schema,
      aspects=aspects,
      description=lakehouse_common.text(dataset_props.get("description")),
      labels=labels,
      fqn=fqn,
      region=region,
  )
