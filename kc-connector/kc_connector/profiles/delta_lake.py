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

"""The Delta Lake (`delta-lake`) source profile.

How DataHub's `delta-lake` source maps to the lakehouse category:

  Delta Lake                   DataHub                      Knowledge Catalog
  storage scan root            no entity; the recipe's      instance
    (`base_path`)                `platform_instance`
  directory / bucket prefix    container, sub-type          skipped (not
                                 `Folder`                     imported)
  Delta table                  dataset, no sub-type         table (under
                                                              instance)

Delta Lake sees tables on storage without a catalog: DataHub emits `Folder`
containers for every path segment (including the bucket) and no bucket
container. Per the lakehouse metamodel, `Folder` containers are skipped and
every table sits directly under `lakehouse-instance` (`parent_urn = None`).

DataHub's `delta-lake` source writes the recipe's scan root (`complete_path`)
into `datasetProperties.customProperties.location` for every table, so the
per-table location URI is rebuilt from the scheme of `source.config.base_path`
and the table's dataset path in its URN. For S3 and Azure Blob Storage paths,
the table receives a registered storage FQN (`s3:` or `abs:`); for local paths,
`fullyQualifiedName` is omitted.
"""

import ast
from collections.abc import Mapping, Sequence
import re
from typing import Any
import urllib.parse

from kc_connector.categories import lakehouse
from kc_connector.core import model
from kc_connector.profiles import lakehouse_common

_DATASET_URN_RE = re.compile(
    r"^urn:li:dataset:\(urn:li:dataPlatform:delta-lake,(.+),[^,)]+\)$"
)

# Matches `abfs[s]://...` or `wasb[s]://...` netloc `<container>@<account>.<host>`.
_AZURE_ABFS_NETLOC_RE = re.compile(
    r"^[^@]+@([a-z0-9]{3,24})\.((?:dfs|blob)\.core\.windows\.net)$",
    re.IGNORECASE,
)
# Matches `https://<account>.blob.core.windows.net` or `.dfs.core.windows.net`.
_AZURE_HTTPS_HOST_RE = re.compile(
    r"^([a-z0-9]{3,24})\.((?:blob|dfs)\.core\.windows\.net)$",
    re.IGNORECASE,
)


class DeltaLakeProfile(model.Profile):
  """DataHub's `delta-lake` source."""

  source_type = "delta-lake"
  platform = "delta-lake"
  category = lakehouse.MAPPING
  levels = (lakehouse.INSTANCE, lakehouse.TABLE)
  entry_source_system = "DELTA_LAKE"
  properties_system = "DELTA_LAKE"
  fqn_system = "s3"
  key_setting = "platform_instance"
  extractor_takes_key = True
  recipe_settings = (
      "platform_instance",
      "base_path",
      "azure.account_name",
  )
  printable_settings = ("env",)
  # DataHub's `delta-lake` source emits `DatasetSnapshot` MCEs without a
  # `dataPlatformInstance` aspect on datasets (only `Folder` containers carry
  # `dataPlatformInstance`). Datasets still have their URN instance prefix
  # validated in `convert()`.
  instance_less_entity_types = (
      lakehouse_common.NON_CATALOG_ENTITY_TYPES | frozenset({"dataset"})
  )
  recipe_rules = (
      model.RecipeRule(
          setting="relative_path",
          allowed=(),
          required=False,
          reason=(
              "setting relative_path drops the bucket or container prefix from"
              " dataset names so storage URIs and FQNs cannot be built"
          ),
      ),
      model.RecipeRule(
          setting="require_files",
          allowed=(True,),
          required=True,
          reason=(
              "without require_files: true the extractor does not report"
              " number_of_files"
          ),
      ),
      model.RecipeRule(
          setting="s3.use_s3_bucket_tags",
          allowed=(False,),
          required=False,
          reason=(
              "S3 bucket tags are copied onto every table and are not imported"
          ),
      ),
      model.RecipeRule(
          setting="s3.use_s3_object_tags",
          allowed=(False,),
          required=False,
          reason="S3 object tags are not imported for Delta Lake tables",
      ),
  )
  normal_warnings = ()
  aspects_read = frozenset({
      "datasetProperties",
      "schemaMetadata",
      "subTypes",
  })

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    del settings  # Unused: top-level instance needs only the key.
    return model.SourceObject(
        level=lakehouse.INSTANCE,
        name=key,
        native_type="INSTANCE",
        properties={},
        omit_own_fqn=True,
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    platform_instance = lakehouse_common.text(settings.get("platform_instance"))
    base_path = lakehouse_common.text(settings.get("base_path"))
    azure_account = lakehouse_common.text(settings.get("azure.account_name"))

    objects: list[model.SourceObject] = []
    skipped: list[model.Skipped] = []
    problems: list[model.Problem] = []

    if base_path is None:
      problems.append(
          model.Problem(
              "",
              "the recipe must set source.config.base_path to a non-empty path",
          )
      )

    for entity in entities:
      if entity.entity_type in lakehouse_common.NON_CATALOG_ENTITY_TYPES:
        skipped.append(
            model.Skipped(entity.urn, f"{entity.entity_type} entity")
        )
        continue
      if entity.entity_type == "container":
        subtype = lakehouse_common.last_subtype_lower(entity)
        if subtype == "folder":
          skipped.append(model.Skipped(entity.urn, "folder container"))
        else:
          sub_types = entity.aspects.get("subTypes", {}).get("typeNames")
          problems.append(
              model.Problem(
                  entity.urn,
                  f"the container has sub-types {sub_types!r}; the Delta Lake"
                  " extractor is known to emit only ['Folder']",
              )
          )
        continue
      if entity.entity_type == "dataset":
        result = _convert_dataset(
            entity,
            platform_instance=platform_instance,
            base_path=base_path,
            azure_account=azure_account,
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
              " from the Delta Lake extractor",
          )
      )

    return model.Conversion(
        objects=tuple(objects),
        skipped=tuple(skipped),
        problems=tuple(problems),
    )


def _extract_dataset_path(
    urn: str, platform_instance: str | None
) -> tuple[str | None, str | None]:
  """Extracts the unquoted dataset path from a Delta Lake dataset URN."""
  if not platform_instance:
    return (
        None,
        "the recipe must set source.config.platform_instance to a non-empty"
        " name",
    )
  match = _DATASET_URN_RE.fullmatch(urn)
  if match is None:
    return None, "the dataset URN is not a valid Delta Lake dataset URN"
  raw_name = match.group(1)
  prefix = f"{platform_instance}."
  if not raw_name.startswith(prefix):
    return (
        None,
        f"the dataset URN name {raw_name!r} does not start with"
        f" platform_instance {prefix!r}",
    )
  raw_name = raw_name[len(prefix) :]
  decoded = urllib.parse.unquote(raw_name).strip("/")
  if not decoded:
    return None, "the dataset URN has an empty dataset path"
  return decoded, None


_MAX_PARTITION_COLUMNS_CHARS = 65_536


def _build_location_uri(
    base_path: str | None,
    dataset_path: str,
    *,
    azure_account: str | None = None,
) -> tuple[str | None, str | None]:
  """Builds `(location_uri, resolved_azure_account)` from `base_path` + path.

  DataHub's `delta-lake` source stores the scan root in `customProperties.location`
  for every table, so the table's real storage URI must be reconstructed from
  `base_path`'s scheme (and Azure account when applicable) plus `dataset_path`.
  """
  if not base_path:
    return None, azure_account

  try:
    parsed = urllib.parse.urlparse(base_path)
  except ValueError:
    return None, azure_account
  scheme = parsed.scheme.lower()

  if scheme in ("s3", "s3a", "s3n"):
    return f"{scheme}://{dataset_path}", azure_account

  if scheme in ("gs", "gcs", "hdfs"):
    return f"{scheme}://{dataset_path}", azure_account

  if scheme in ("abfs", "abfss", "wasb", "wasbs"):
    container, _, rest = dataset_path.partition("/")
    match = _AZURE_ABFS_NETLOC_RE.fullmatch(parsed.netloc)
    account = match.group(1) if match else azure_account
    host_suffix = match.group(2) if match else "dfs.core.windows.net"
    if account:
      suffix = f"/{rest}" if rest else ""
      return f"{scheme}://{container}@{account}.{host_suffix}{suffix}", account
    return f"{scheme}://{dataset_path}", azure_account

  if scheme in ("http", "https") and parsed.hostname:
    match = _AZURE_HTTPS_HOST_RE.fullmatch(parsed.hostname)
    if match:
      account = match.group(1)
      host_suffix = match.group(2)
      return f"{scheme}://{account}.{host_suffix}/{dataset_path}", account
    try:
      port = parsed.port
    except ValueError:
      return None, azure_account
    host = (
        f"[{parsed.hostname}]" if ":" in parsed.hostname else parsed.hostname
    )
    netloc = f"{host}:{port}" if port is not None else host
    return f"{scheme}://{netloc}/{dataset_path}", azure_account

  if scheme in ("az", "adl"):
    if azure_account:
      return (
          f"https://{azure_account}.blob.core.windows.net/{dataset_path}",
          azure_account,
      )
    return f"{scheme}://{dataset_path}", azure_account

  # Local filesystem path (`file://...` or plain path such as `/data/delta`).
  return f"file:///{dataset_path.lstrip('/')}", azure_account


def _parse_partition_columns(
    raw: str | None,
) -> tuple[lakehouse_common.PartitionField, ...]:
  """Strictly parses DataHub's `partition_columns` Python list string."""
  cleaned = lakehouse_common.text(raw)
  if cleaned is None or len(cleaned) > _MAX_PARTITION_COLUMNS_CHARS:
    return ()
  try:
    parsed = ast.literal_eval(cleaned)
  except (SyntaxError, ValueError, TypeError, RecursionError, MemoryError):
    return ()
  if not isinstance(parsed, (list, tuple)):
    return ()
  fields: list[lakehouse_common.PartitionField] = []
  seen: set[str] = set()
  for item in parsed:
    if not isinstance(item, str):
      return ()
    col = item.strip()
    if not col:
      return ()
    if col not in seen:
      seen.add(col)
      fields.append(lakehouse_common.PartitionField(name=col, source_column=col))
  return tuple(fields)


def _convert_dataset(
    entity: model.Entity,
    *,
    platform_instance: str | None,
    base_path: str | None,
    azure_account: str | None,
) -> model.SourceObject | model.Problem:
  """Maps one Delta Lake dataset entity to a `lakehouse-table` object."""
  dataset_path, path_err = _extract_dataset_path(entity.urn, platform_instance)
  if path_err is not None or dataset_path is None:
    return model.Problem(entity.urn, path_err or "missing dataset path")

  dataset_props = entity.aspects.get("datasetProperties")
  if not isinstance(dataset_props, Mapping):
    return model.Problem(entity.urn, "the dataset has no datasetProperties")

  display_name = (
      lakehouse_common.raw_text(dataset_props.get("name"))
      or dataset_path.rsplit("/", 1)[-1]
  )

  custom = lakehouse_common.custom_properties(dataset_props)

  schema, schema_err = lakehouse_common.parse_schema(
      entity.aspects.get("schemaMetadata"),
      trust_nullable=False,
  )
  if schema_err is not None:
    return model.Problem(entity.urn, schema_err)

  properties: dict[str, str] = {}
  if schema is not None:
    properties["schema_source"] = "DECLARED"

  location_uri, resolved_azure_account = _build_location_uri(
      base_path, dataset_path, azure_account=azure_account
  )
  fqn_form = lakehouse_common.fqn_form_from_storage_uri(
      location_uri, azure_account=resolved_azure_account
  )
  location_fqn = (
      lakehouse_common.format_fqn_form(fqn_form)
      if fqn_form is not None
      else None
  )

  aspects: dict[str, Mapping[str, Any]] = {}

  table_details = lakehouse_common.build_table_details_aspect(
      table_format="DELTA",
      native_table_format="DELTA",
  )
  if table_details is not None:
    aspects[lakehouse.TABLE_DETAILS_ASPECT] = table_details

  if location_uri:
    storage = lakehouse_common.build_storage_aspect(
        source_uris=(location_uri,),
    )
    if storage is not None:
      aspects[lakehouse.STORAGE_ASPECT] = storage

  data_layout = lakehouse_common.build_data_layout_aspect(
      location_fqn=location_fqn,
      partition_fields=_parse_partition_columns(custom.get("partition_columns")),
      file_count=lakehouse_common.parse_non_negative_int(
          custom.get("number_of_files")
      ),
  )
  if data_layout is not None:
    aspects[lakehouse.DATA_LAYOUT_ASPECT] = data_layout

  table_snapshot = lakehouse_common.build_table_snapshot_aspect(
      current_snapshot_id=lakehouse_common.text(custom.get("version")),
      table_uuid=lakehouse_common.text(custom.get("id")),
  )
  if table_snapshot is not None:
    aspects[lakehouse.TABLE_SNAPSHOT_ASPECT] = table_snapshot

  return model.SourceObject(
      level=lakehouse.TABLE,
      name=dataset_path,
      display_name=display_name,
      resource_name=dataset_path,
      native_type="TABLE",
      properties=properties,
      urn=entity.urn,
      parent_urn=None,
      schema=schema,
      aspects=aspects,
      description=lakehouse_common.text(dataset_props.get("description")),
      fqn=fqn_form,
      omit_fqn=fqn_form is None,
  )
