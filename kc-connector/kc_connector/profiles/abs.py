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

"""The Azure Blob Storage (`abs`) source profile.

How DataHub's Azure Blob Storage source maps to the lakehouse category:

  Azure Blob Storage           DataHub                      Knowledge Catalog
  Storage account              no entity; the recipe's      instance
                                 `platform_instance` and
                                 `azure_config.account_name`
  Container                    container, sub-type          bucket
                                 `ABS container`
  Virtual directory            container, sub-type          not imported
                                 `Folder`                     (skipped)
  Blob or folder of blobs      dataset (no sub-type)        fileset

Intermediate `Folder` containers carry only their name and are skipped; each
fileset's parent is its `ABS container` bucket, and its full path below the
container is kept in its entry ID, `resource`, `storage.sourceUris`, and
`fullyQualifiedName`.

File counts and byte sizes are sent for single-blob filesets only: for folder
filesets, DataHub's counts cover only the sampled partitions (or are omitted
when sampling is on).
"""

from collections.abc import Mapping, Sequence
import posixpath
import re
from typing import Any
import urllib.parse

from kc_connector.categories import lakehouse
from kc_connector.core import model
from kc_connector.profiles import lakehouse_common

_JSON_EXTENSIONS = frozenset({"json", "jsonl", "ndjson"})
_COMPRESSION_EXTENSIONS = frozenset({"gz", "gzip", "bz2", "xz", "zst", "snappy"})
_MAX_CONTAINER_DEPTH = 64
_AZURE_ACCOUNT_RE = re.compile(r"^[a-z0-9]{3,24}$")


class AbsProfile(model.Profile):
  """DataHub's `abs` source (Azure Blob Storage)."""

  source_type = "abs"
  platform = "abs"
  category = lakehouse.MAPPING
  levels = (
      lakehouse.INSTANCE,
      lakehouse.BUCKET,
      lakehouse.FILESET,
  )
  entry_source_system = "AZURE_BLOB_STORAGE"
  properties_system = "AZURE_BLOB_STORAGE"
  fqn_system = "abs"
  key_setting = "platform_instance"
  extractor_takes_key = True
  recipe_settings = (
      "platform_instance",
      "azure_config.account_name",
  )
  printable_settings = (
      "env",
      "azure_config.container_name",
  )
  instance_less_entity_types = lakehouse_common.NON_CATALOG_ENTITY_TYPES
  recipe_rules = (
      model.RecipeRule(
          setting="platform",
          allowed=(),
          required=False,
          reason=(
              "entries are written as Azure Blob Storage entries; overriding"
              " platform changes entity URNs"
          ),
      ),
      model.RecipeRule(
          setting="add_partition_columns_to_schema",
          allowed=(True,),
          required=True,
          reason=(
              "partition columns in the inferred schema are the only source of"
              " data-layout.partitionFields"
          ),
      ),
      model.RecipeRule(
          setting="profiling.enabled",
          allowed=(False,),
          required=False,
          reason="profiling reads blob data and is not imported",
      ),
      model.RecipeRule(
          setting="use_abs_container_properties",
          allowed=(False,),
          required=False,
          reason=(
              "container properties are copied onto every dataset rather than"
              " the container"
          ),
      ),
      model.RecipeRule(
          setting="use_abs_blob_properties",
          allowed=(False,),
          required=False,
          reason="raw blob properties are not imported",
      ),
  )
  normal_warnings = (
      model.WarningRule(
          title=None,
          message="Could not infer schema for file",
          meaning=(
              "the extractor could not infer a schema from one sampled file;"
              " that fileset is imported without a schema"
          ),
      ),
  )
  aspects_read = frozenset({
      "containerProperties",
      "subTypes",
      "datasetProperties",
      "container",
      "schemaMetadata",
      "globalTags",
  })

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    raw_account = lakehouse_common.text(
        settings.get("azure_config.account_name")
    )
    account = (
        raw_account
        if raw_account and _AZURE_ACCOUNT_RE.fullmatch(raw_account)
        else None
    )
    return model.SourceObject(
        level=lakehouse.INSTANCE,
        name=key,
        native_type="ACCOUNT",
        properties={},
        fqn_name=account,
        omit_fqn=account is None,
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    key = lakehouse_common.text(settings.get("platform_instance"))
    raw_account = lakehouse_common.text(
        settings.get("azure_config.account_name")
    )
    account = (
        raw_account
        if raw_account and _AZURE_ACCOUNT_RE.fullmatch(raw_account)
        else None
    )

    objects: list[model.SourceObject] = []
    skipped: list[model.Skipped] = []
    problems: list[model.Problem] = []

    if account is None:
      problems.append(
          model.Problem(
              "",
              "the recipe must set source.config.azure_config.account_name to a"
              " valid Azure storage account name (3-24 lowercase letters or"
              " digits)",
          )
      )
    if key is None:
      problems.append(
          model.Problem(
              "",
              "the recipe must set source.config.platform_instance to a"
              " non-empty name",
          )
      )

    containers_by_urn = {
        entity.urn: entity
        for entity in entities
        if entity.entity_type == "container"
    }

    for entity in entities:
      if entity.entity_type in lakehouse_common.NON_CATALOG_ENTITY_TYPES:
        skipped.append(model.Skipped(entity.urn, f"{entity.entity_type} entity"))
        continue

      if entity.entity_type == "container":
        subtype = lakehouse_common.last_subtype_lower(entity)
        if subtype == "folder":
          skipped.append(
              model.Skipped(entity.urn, "intermediate folder container")
          )
          continue
        if subtype != "abs container":
          sub_types_aspect = entity.aspects.get("subTypes")
          sub_types = (
              sub_types_aspect.get("typeNames")
              if isinstance(sub_types_aspect, Mapping)
              else None
          )
          problems.append(
              model.Problem(
                  entity.urn,
                  f"the container has sub-types {sub_types!r}; the Azure Blob"
                  " Storage extractor is known to emit only ['ABS container']"
                  " or ['Folder']",
              )
          )
          continue
        bucket = _bucket(entity)
        if isinstance(bucket, model.Problem):
          problems.append(bucket)
        else:
          objects.append(bucket)
        continue

      if entity.entity_type == "dataset":
        if account is None or key is None:
          continue
        fileset = _fileset(entity, containers_by_urn, account=account)
        if isinstance(fileset, model.Problem):
          problems.append(fileset)
        else:
          objects.append(fileset)
        continue

      problems.append(
          model.Problem(
              entity.urn,
              f"entities of type {entity.entity_type!r} are not known to come"
              " from the Azure Blob Storage extractor",
          )
      )

    return model.Conversion(
        objects=tuple(objects),
        skipped=tuple(skipped),
        problems=tuple(problems),
    )


def _is_abs_container(entity: model.Entity) -> bool:
  return lakehouse_common.last_subtype_lower(entity) == "abs container"


def _bucket(entity: model.Entity) -> model.SourceObject | model.Problem:
  """Maps an `ABS container` container to a `lakehouse-bucket` object."""
  name = lakehouse_common.container_name(entity)
  if name is None:
    return model.Problem(entity.urn, "the ABS container has no name")
  return model.SourceObject(
      level=lakehouse.BUCKET,
      name=name,
      native_type="CONTAINER",
      properties={},
      urn=entity.urn,
      parent_urn=None,
      description=lakehouse_common.container_description(entity),
  )


def _fileset(
    entity: model.Entity,
    containers_by_urn: Mapping[str, model.Entity],
    *,
    account: str,
) -> model.SourceObject | model.Problem:
  """Maps an ABS dataset to a `lakehouse-fileset` object."""
  direct_parent_urn = lakehouse_common.container_parent_urn(entity)
  if direct_parent_urn is None:
    return model.Problem(entity.urn, "the dataset names no parent container")

  bucket_entity = lakehouse_common.walk_to_ancestor(
      direct_parent_urn, containers_by_urn, _is_abs_container
  )
  if bucket_entity is None:
    return model.Problem(
        entity.urn, "the dataset has no ancestor ABS container"
    )
  container_name = lakehouse_common.container_name(bucket_entity)
  if container_name is None:
    return model.Problem(
        entity.urn, "the dataset's ancestor ABS container has no name"
    )

  dataset_props = entity.aspects.get("datasetProperties")
  if not isinstance(dataset_props, Mapping):
    return model.Problem(entity.urn, "the dataset has no datasetProperties")
  display_name = lakehouse_common.raw_text(dataset_props.get("name"))
  if display_name is None:
    return model.Problem(entity.urn, "the dataset has no name")

  folder_names = _folder_chain_names(
      direct_parent_urn, bucket_entity.urn, containers_by_urn
  )
  if folder_names is None:
    return model.Problem(
        entity.urn,
        "the dataset's intermediate folder container chain is broken or has"
        " missing folder metadata",
    )
  path_below_container = "/".join((*folder_names, display_name))
  source_uri = (
      f"https://{account}.blob.core.windows.net/"
      f"{container_name}/{path_below_container}"
  )

  custom = lakehouse_common.custom_properties(dataset_props)
  inferred_from = lakehouse_common.sanitize_uri(
      custom.get("schema_inferred_from")
  )
  size_bytes = lakehouse_common.parse_non_negative_int(
      custom.get("size_in_bytes")
  )
  num_files = lakehouse_common.parse_non_negative_int(
      custom.get("number_of_files")
  )
  is_single_blob = _is_single_blob_fileset(
      source_uri=source_uri,
      inferred_from=inferred_from,
      path_below_container=path_below_container,
      num_files=num_files,
      size_bytes=size_bytes,
  )
  ext = _file_extension(inferred_from) or (
      _file_extension(path_below_container) if is_single_blob else None
  )

  schema_metadata = entity.aspects.get("schemaMetadata")
  schema, schema_err = lakehouse_common.parse_schema(
      schema_metadata,
      trust_nullable=False,
      split_dotted_paths=(ext in _JSON_EXTENSIONS),
  )
  if schema_err is not None:
    return model.Problem(entity.urn, schema_err)

  properties: dict[str, str] = {}
  if schema is not None:
    properties["schema_source"] = "INFERRED"
    if inferred_from is not None:
      properties["schema_inferred_from"] = inferred_from

  aspects: dict[str, Mapping[str, Any]] = {}
  storage_format = (
      lakehouse_common.FILE_EXTENSION_TO_FORMAT.get(ext) if ext else None
  )
  storage = lakehouse_common.build_storage_aspect(
      source_uris=(source_uri,),
      service="ABS",
      file_format=storage_format,
      size_bytes=size_bytes if is_single_blob else None,
  )
  if storage is not None:
    aspects[lakehouse.STORAGE_ASPECT] = storage

  fqn_form = model.FqnForm("abs", (account, container_name, path_below_container))
  partition_fields = lakehouse_common.partition_fields_from_schema_flags(
      schema_metadata
  )
  data_layout = lakehouse_common.build_data_layout_aspect(
      location_fqn=lakehouse_common.format_fqn_form(fqn_form),
      native_format=ext,
      partition_fields=partition_fields,
      file_count=num_files if is_single_blob else None,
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
      name=path_below_container,
      display_name=display_name,
      resource_name=path_below_container,
      native_type="FILESET",
      properties=properties,
      urn=entity.urn,
      parent_urn=bucket_entity.urn,
      schema=schema,
      aspects=aspects,
      description=lakehouse_common.text(dataset_props.get("description")),
      labels=labels,
  )


def _folder_chain_names(
    start_urn: str,
    bucket_urn: str,
    containers_by_urn: Mapping[str, model.Entity],
) -> tuple[str, ...] | None:
  """Returns intermediate folder names from outer to inner, or None if broken."""
  names: list[str] = []
  current_urn: str | None = start_urn
  seen: set[str] = set()
  for _ in range(_MAX_CONTAINER_DEPTH):
    if current_urn == bucket_urn:
      names.reverse()
      return tuple(names)
    if not current_urn or current_urn in seen:
      return None
    seen.add(current_urn)
    entity = containers_by_urn.get(current_urn)
    if entity is None:
      return None
    folder_name = lakehouse_common.container_name(entity)
    if folder_name is None:
      return None
    names.append(folder_name)
    current_urn = lakehouse_common.container_parent_urn(entity)
  return None


def _file_extension(path_or_uri: str | None) -> str | None:
  """Returns the lower-cased data file extension without leading dot, or None."""
  if not path_or_uri:
    return None
  try:
    parsed = urllib.parse.urlparse(path_or_uri)
  except ValueError:
    return None
  path = parsed.path if parsed.scheme else path_or_uri
  basename = posixpath.basename(path.rstrip("/"))
  if not basename or "." not in basename:
    return None
  stem, dot_ext = posixpath.splitext(basename)
  ext = dot_ext.lstrip(".").lower()
  if ext in _COMPRESSION_EXTENSIONS:
    if "." not in stem:
      return None
    _, inner_ext = posixpath.splitext(stem)
    ext = inner_ext.lstrip(".").lower()
  return ext or None


def _is_single_blob_fileset(
    *,
    source_uri: str,
    inferred_from: str | None,
    path_below_container: str,
    num_files: int | None,
    size_bytes: int | None,
) -> bool:
  """Returns whether the dataset represents a single blob rather than a folder."""
  if inferred_from is not None:
    return lakehouse_common.normalize_storage_uri(inferred_from) == source_uri
  return (
      num_files == 1
      and size_bytes is not None
      and _file_extension(path_below_container) is not None
  )
