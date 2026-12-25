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

"""The Apache Iceberg source profile.

How DataHub's `iceberg` source maps to the lakehouse category:

  Apache Iceberg               DataHub                      Knowledge Catalog
  catalog                      no entity; the recipe's      instance (CATALOG)
                                 `platform_instance`
  top-level namespace          container, sub-type          namespace
                                 `Namespace`                  (NAMESPACE)
  table                        dataset, sub-type `Table`    table (TABLE)

DataHub's Iceberg source lists only top-level namespaces (not nested child
namespaces) and tables (not views). Table properties are copied without a filter
by the extractor, so arbitrary table properties are dropped and only
`schema_source` is written to `source-metadata.properties`.

Iceberg is the only lakehouse source that reports true column nullability
(`required=True` vs `required=False`), so `parse_schema` runs with
`trust_nullable=True`. Map columns carry a random type name token in DataHub v2
field paths on each run; `lakehouse_common.parse_schema` drops type tokens so
Knowledge Catalog field names remain stable.
"""

from collections.abc import Mapping, Sequence
import json
from typing import Any

from kc_connector.categories import lakehouse
from kc_connector.core import model
from kc_connector.profiles import lakehouse_common


class IcebergProfile(model.Profile):
  """DataHub's `iceberg` source (Apache Iceberg catalog via PyIceberg)."""

  source_type = "iceberg"
  platform = "iceberg"
  category = lakehouse.MAPPING
  levels = (
      lakehouse.INSTANCE,
      lakehouse.NAMESPACE,
      lakehouse.TABLE,
  )
  entry_source_system = "ICEBERG"
  properties_system = "ICEBERG"
  fqn_system = "iceberg"
  key_setting = "platform_instance"
  extractor_takes_key = True
  recipe_settings = ("platform_instance",)
  printable_settings = ("env",)
  instance_less_entity_types = lakehouse_common.NON_CATALOG_ENTITY_TYPES
  recipe_rules = (
      model.RecipeRule(
          setting="profiling.enabled",
          allowed=(False,),
          required=False,
          reason="profiling reads Iceberg manifest files and is not imported",
      ),
  )
  normal_warnings = (
      model.WarningRule(
          title="Failed to extract partition information",
          message=(
              "Failed to extract partition information for a table. Table"
              " metadata will be ingested without it."
          ),
          meaning=(
              "a table's partition spec could not be read; the table is"
              " imported without data-layout.partitionFields"
          ),
      ),
  )
  aspects_read = frozenset({
      "containerProperties",
      "subTypes",
      "datasetProperties",
      "container",
      "schemaMetadata",
      "ownership",
  })

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    return model.SourceObject(
        level=lakehouse.INSTANCE,
        name=key,
        native_type="CATALOG",
        properties={},
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    objects: list[model.SourceObject] = []
    skipped: list[model.Skipped] = []
    problems: list[model.Problem] = []

    for entity in entities:
      if entity.entity_type in lakehouse_common.NON_CATALOG_ENTITY_TYPES:
        skipped.append(model.Skipped(entity.urn, f"{entity.entity_type} entity"))
        continue
      if entity.entity_type == "container":
        result = _namespace(entity)
      elif entity.entity_type == "dataset":
        result = _table(entity)
      else:
        problems.append(
            model.Problem(
                entity.urn,
                f"entities of type {entity.entity_type!r} are not known to"
                " come from the Iceberg extractor",
            )
        )
        continue

      if isinstance(result, model.Problem):
        problems.append(result)
      else:
        objects.append(result)

    return model.Conversion(
        objects=tuple(objects),
        skipped=tuple(skipped),
        problems=tuple(problems),
    )


def _namespace(entity: model.Entity) -> model.SourceObject | model.Problem:
  """Maps an Iceberg namespace container to a `lakehouse-namespace` object."""
  subtype = lakehouse_common.last_subtype_lower(entity)
  if subtype != "namespace":
    sub_types = entity.aspects.get("subTypes", {}).get("typeNames")
    return model.Problem(
        entity.urn,
        f"the container has sub-types {sub_types!r}; the Iceberg extractor is"
        " known to emit only ['Namespace']",
    )

  name = lakehouse_common.container_name(entity)
  if name is None:
    return model.Problem(entity.urn, "the namespace container has no name")

  return model.SourceObject(
      level=lakehouse.NAMESPACE,
      name=name,
      native_type="NAMESPACE",
      properties={},
      urn=entity.urn,
      parent_urn=None,
      description=lakehouse_common.container_description(entity),
  )


def _table(entity: model.Entity) -> model.SourceObject | model.Problem:
  """Maps an Iceberg table dataset to a `lakehouse-table` object."""
  subtype = lakehouse_common.last_subtype_lower(entity)
  if subtype != "table":
    sub_types = entity.aspects.get("subTypes", {}).get("typeNames")
    return model.Problem(
        entity.urn,
        f"the dataset has sub-types {sub_types!r}; the Iceberg extractor is"
        " known to emit only ['Table']",
    )

  parent_urn = lakehouse_common.container_parent_urn(entity)
  if parent_urn is None:
    return model.Problem(entity.urn, "the table names no parent namespace")

  dataset_props = entity.aspects.get("datasetProperties")
  if not isinstance(dataset_props, Mapping):
    return model.Problem(entity.urn, "the table has no datasetProperties")
  name = lakehouse_common.raw_text(dataset_props.get("name"))
  if name is None:
    return model.Problem(entity.urn, "the table has no name")

  custom = lakehouse_common.custom_properties(dataset_props)

  # Iceberg is the only lakehouse source with true column nullability.
  schema, schema_err = lakehouse_common.parse_schema(
      entity.aspects.get("schemaMetadata"), trust_nullable=True
  )
  if schema_err is not None:
    return model.Problem(entity.urn, schema_err)

  properties: dict[str, str] = {}
  if schema is not None:
    properties["schema_source"] = "DECLARED"

  aspects: dict[str, Mapping[str, Any]] = {}

  table_details = lakehouse_common.build_table_details_aspect(
      table_format="ICEBERG",
      native_table_format="ICEBERG",
  )
  if table_details is not None:
    aspects[lakehouse.TABLE_DETAILS_ASPECT] = table_details

  location = lakehouse_common.text(custom.get("location"))
  storage = lakehouse_common.build_storage_aspect(
      source_uris=(location,) if location else (),
  )
  if storage is not None:
    aspects[lakehouse.STORAGE_ASPECT] = storage

  partition_fields = _parse_partition_spec(custom.get("partition-spec"))
  data_layout = lakehouse_common.build_data_layout_aspect(
      location_fqn=lakehouse_common.location_fqn_from_uri(location),
      partition_fields=partition_fields,
  )
  if data_layout is not None:
    aspects[lakehouse.DATA_LAYOUT_ASPECT] = data_layout

  table_snapshot = lakehouse_common.build_table_snapshot_aspect(
      format_version=lakehouse_common.text(custom.get("format-version")),
      current_snapshot_id=lakehouse_common.text(custom.get("snapshot-id")),
  )
  if table_snapshot is not None:
    aspects[lakehouse.TABLE_SNAPSHOT_ASPECT] = table_snapshot

  contacts = _contacts(entity.aspects, custom)
  if contacts is not None:
    aspects[lakehouse.CONTACTS_ASPECT] = contacts

  return model.SourceObject(
      level=lakehouse.TABLE,
      name=name,
      native_type="TABLE",
      properties=properties,
      urn=entity.urn,
      parent_urn=parent_urn,
      schema=schema,
      aspects=aspects,
      description=lakehouse_common.text(dataset_props.get("description")),
  )


_MAX_PARTITION_SPEC_CHARS = 65_536


def _parse_partition_spec(
    raw_spec: str | None,
) -> tuple[lakehouse_common.PartitionField, ...]:
  """Parses DataHub's `partition-spec` JSON array into `PartitionField`s."""
  cleaned = lakehouse_common.text(raw_spec)
  if (
      cleaned is None
      or cleaned == "None"
      or len(cleaned) > _MAX_PARTITION_SPEC_CHARS
  ):
    return ()
  try:
    parsed = json.loads(cleaned)
  except (ValueError, TypeError, RecursionError):
    return ()
  if not isinstance(parsed, list):
    return ()

  result: list[lakehouse_common.PartitionField] = []
  for item in parsed:
    if not isinstance(item, Mapping):
      continue
    name = lakehouse_common.text(item.get("name"))
    source_column = lakehouse_common.text(item.get("source"))
    if not name or not source_column:
      continue
    transform = lakehouse_common.text(item.get("transform"))
    result.append(
        lakehouse_common.PartitionField(
            name=name,
            source_column=source_column,
            transform=transform,
        )
    )
  return tuple(result)


def _contacts(
    aspects: Mapping[str, model.Aspect], custom: Mapping[str, str]
) -> Mapping[str, Any] | None:
  """Extracts owner contacts from `ownership` aspect or `owner` property."""
  contacts = lakehouse_common.contacts_aspect(aspects)
  if contacts is not None:
    return contacts
  owner = lakehouse_common.text(custom.get("owner"))
  if owner is None:
    return None
  identity: dict[str, str] = {"role": "owner", "name": owner}
  if "@" in owner:
    identity["id"] = owner
  return {"identities": [identity]}
