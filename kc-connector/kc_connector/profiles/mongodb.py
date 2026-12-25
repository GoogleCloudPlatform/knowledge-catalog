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

"""The MongoDB source profile.

How DataHub's MongoDB source maps to the database category:

  MongoDB                      DataHub                      Knowledge Catalog
  deployment                   no entity; the recipe's      instance
                               `platform_instance`
  database                     container, sub-type          database
                               `Database`
  collection, view,            dataset                      schema
  time-series collection

DataHub does not say which of the three kinds a dataset is, so all three map
to one level and get the native type `COLLECTION`. `system.*` collections are
left out.
A collection's fields come from the documents that DataHub sampled.

`entrySource.resource` uses project-prefixed hierarchy paths via
`resource_with_project = True`, taking `{project}` from `--entry-group`:
`projects/{project}/instances/{key}[/databases/{db}[/schemas/{collection}]]`.
"""

from collections.abc import Mapping, Sequence
import types
from typing import Any

from kc_connector.categories import database
from kc_connector.core import model
from kc_connector.profiles import sampled_schema

_DATABASE_SUB_TYPE = "Database"

# DataHub's type label of a field -> Knowledge Catalog type class. A label
# that is not here maps to OTHER; the label itself is always kept.
_METADATA_TYPES: Mapping[str, str] = {
    "string": "STRING",
    "integer": "NUMBER",
    "biginteger": "NUMBER",
    "float": "NUMBER",
    "numberDecimal": "NUMBER",
    "boolean": "BOOLEAN",
    "date": "TIMESTAMP",
    "timestamp": "TIMESTAMP",
    "oid": "STRING",
    "binary": "BYTES",
    "uuid": "STRING",
    "regex": "STRING",
    "javascript": "STRING",
    "OBJECT": "STRUCT",
}
_SCHEMA_RULES = sampled_schema.Rules(
    metadata_types=_METADATA_TYPES,
    repeated_type="ARRAY",
    # An embedded document, an array, and `mixed`: a field with several types,
    # which may include a document. DataHub does not say which.
    parent_types=frozenset({"OBJECT", "ARRAY", "mixed"}),
    # Every MongoDB document has an `_id`.
    required_field="_id",
)


class MongoDbProfile(model.Profile):
  """DataHub's `mongodb` source."""

  source_type = "mongodb"
  platform = "mongodb"
  category = database.MAPPING
  levels = (database.INSTANCE, database.DATABASE, database.SCHEMA)
  # Upper case, like the systems of the managed connectors (`DATABRICKS`).
  entry_source_system = "MONGODB"
  properties_system = "MONGODB"
  fqn_system = "mongodb"
  # Collections, views and time-series collections all use `collection`.
  fqn_subtypes = types.MappingProxyType({database.SCHEMA: "collection"})
  key_setting = "platform_instance"
  recipe_settings = (
      "platform_instance",
      "hostingEnvironment",
      "enableSchemaInference",
      "schemaSamplingSize",
  )
  # DataHub quotes `env` in every dataset URN of its messages. Neither `env` nor
  # `options.uuidRepresentation` (defaulting to `standard` in the recipe
  # template) is a secret; marking them printable keeps common words out of
  # secret redaction.
  printable_settings = ("env", "options.uuidRepresentation")
  recipe_rules = (
      model.RecipeRule(
          setting="platform",
          allowed=("mongodb",),
          required=False,
          reason="the entries are written as MongoDB entries",
      ),
      model.RecipeRule(
          setting="hostingEnvironment",
          allowed=("SELF_HOSTED", "ATLAS", "AWS_DOCUMENTDB"),
          required=False,
          reason="it is recorded on the instance entry as declared",
      ),
      model.RecipeRule(
          setting="enableSchemaInference",
          allowed=(True, False),
          required=False,
          reason="it is recorded on every collection entry",
      ),
  )
  normal_warnings = (
      model.WarningRule(
          title="Too many schema fields",
          message=(
              "Downsampling the collection schema because it has too many"
              " schema fields"
          ),
          meaning=(
              "a collection has more fields than the recipe's maxSchemaSize;"
              " its schema holds the most frequent fields only"
          ),
      ),
      model.WarningRule(
          title=None,
          message="Unrecognized column types found",
          meaning="a field has a type that the extractor records as unknown",
      ),
      model.WarningRule(
          title=None,
          message="Unrecognized column type found",
          meaning="a field has a type that the extractor records as unknown",
      ),
  )
  aspects_read = frozenset({
      "containerProperties",
      "subTypes",
      "datasetProperties",
      "container",
      "schemaMetadata",
  })
  resource_with_project = True

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    properties = {}
    if "hostingEnvironment" in settings:
      # Declared by the operator; nobody verified it.
      properties["declared_hosting_environment"] = str(
          settings["hostingEnvironment"]
      )
    return model.SourceObject(
        level=database.INSTANCE,
        name=key,
        native_type="DEPLOYMENT",
        properties=properties,
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    objects: list[model.SourceObject] = []
    skipped: list[model.Skipped] = []
    problems: list[model.Problem] = []
    for entity in entities:
      if entity.entity_type == "container":
        result = _database(entity)
      elif entity.entity_type == "dataset":
        result = _collection(entity, settings)
      else:
        result = model.Problem(
            entity.urn,
            f"entities of type {entity.entity_type!r} are not known to come"
            " from the MongoDB extractor",
        )
      if isinstance(result, model.SourceObject):
        objects.append(result)
      elif isinstance(result, model.Skipped):
        skipped.append(result)
      else:
        problems.append(result)
    return model.Conversion(tuple(objects), tuple(skipped), tuple(problems))


def _database(entity: model.Entity) -> model.SourceObject | model.Problem:
  """Maps a container to a database."""
  sub_types = entity.aspects.get("subTypes", {}).get("typeNames")
  if sub_types != [_DATABASE_SUB_TYPE]:
    return model.Problem(
        entity.urn,
        f"the container has sub-types {sub_types!r}; the MongoDB extractor"
        f" is known to emit only [{_DATABASE_SUB_TYPE!r}]",
    )
  name = entity.aspects.get("containerProperties", {}).get("name")
  if not isinstance(name, str):
    return model.Problem(entity.urn, "the container has no name")
  return model.SourceObject(
      level=database.DATABASE,
      name=name,
      native_type=_DATABASE_SUB_TYPE.upper(),
      properties={},
      urn=entity.urn,
  )


def _collection(
    entity: model.Entity, settings: Mapping[str, Any]
) -> model.SourceObject | model.Skipped | model.Problem:
  """Maps a dataset to a collection, view or time-series collection."""
  dataset = entity.aspects.get("datasetProperties", {})
  name = dataset.get("name")
  if not isinstance(name, str):
    return model.Problem(entity.urn, "the dataset has no name")
  if name.startswith("system."):
    return model.Skipped(entity.urn, "system collection")
  container_urn = entity.aspects.get("container", {}).get("container")
  if not isinstance(container_urn, str):
    return model.Problem(entity.urn, "the dataset names no container")

  custom = dataset.get("customProperties")
  if not isinstance(custom, dict):
    custom = {}
  properties: dict[str, str] = {}
  schema = None
  if "schemaMetadata" in entity.aspects:
    try:
      schema = sampled_schema.build(
          entity.aspects["schemaMetadata"].get("fields"), _SCHEMA_RULES
      )
    except sampled_schema.MalformedSchemaError as error:
      return model.Problem(entity.urn, str(error))
    properties["schema_source"] = "SAMPLED"
  if "enableSchemaInference" in settings:
    properties["schema_inference_enabled"] = str(
        bool(settings["enableSchemaInference"])
    )
  if "schemaSamplingSize" in settings:
    size = settings["schemaSamplingSize"]
    # The recipe sets no limit with an explicit null.
    properties["schema_sampling_size"] = "all" if size is None else str(size)
  if schema is not None:
    # DataHub marks a schema of which it kept the most frequent fields only by
    # writing "True" and omitting the key otherwise. Keep the mark as the
    # extractor wrote it, and omit the property when the key is absent.
    downsampled = custom.get("schema.downsampled")
    if isinstance(downsampled, str) and downsampled:
      properties["schema_downsampled"] = downsampled
    if "schema.totalFields" in custom:
      properties["schema_total_fields"] = str(custom["schema.totalFields"])
  return model.SourceObject(
      level=database.SCHEMA,
      name=name,
      # DataHub does not tell collections, views and time-series collections
      # apart, so all three get the native type of a collection.
      native_type="COLLECTION",
      properties=properties,
      urn=entity.urn,
      parent_urn=container_urn,
      schema=schema,
  )
