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

"""The Aerospike source profile.

How DataHub's Aerospike source maps to the database category:

  Aerospike                    DataHub                      Knowledge Catalog
  cluster                      no entity; the recipe's      instance
                               `platform_instance`
  namespace                    container, sub-type          database
                               `Namespace`
  set                          dataset                      schema

DataHub emits a namespace only if it has a set. A set's fields come from the
records that DataHub sampled: one field for each bin, and the field `PK` that
DataHub adds for the record's key. With the recipe's `infer_schema_depth` at 2
or more, DataHub also lists the keys of maps as fields.

DataHub lists a set's fields in an order that can differ between two runs on
the same data. The profile puts them in the order of their names, so that the
same data gives the same import file.

DataHub's output has every path once, and it does not tell a bin `a.b` from
the key `b` of a map bin `a`. With a depth of 2 or more, the profile reads a
field `a.b` next to a map `a` as the key `b` of `a`. If a set has both the bin
and the key, the one field has the type of the one that DataHub met first when
it read the records: for the bins `a.b`, an integer, and `a`, a map whose key
`b` is a string, DataHub 1.7.0.17 was seen to give `integer` when the record
had the bin `a.b` first and `string` when it had the bin `a` first.

`entrySource.resource` uses project-prefixed hierarchy paths via
`resource_with_project = True`, taking `{project}` from `--entry-group`:
`projects/{project}/instances/{key}[/databases/{namespace}[/schemas/{set}]]`.
"""

from collections.abc import Mapping, Sequence
import types
from typing import Any

from kc_connector.categories import database
from kc_connector.core import model
from kc_connector.profiles import sampled_schema

_NAMESPACE_SUB_TYPE = "Namespace"

_DEPTH_SETTING = "infer_schema_depth"
_SAMPLING_SIZE_SETTING = "schema_sampling_size"
# DataHub's default, which holds when the recipe does not set the depth.
_DEFAULT_DEPTH = 1

# DataHub's type label of a field -> Knowledge Catalog type class. A label
# that is not here, such as `list` or `mixed`, maps to OTHER; the label itself
# is always kept.
_METADATA_TYPES: Mapping[str, str] = types.MappingProxyType({
    "string": "STRING",
    "integer": "NUMBER",
    "double": "NUMBER",
    "boolean": "BOOLEAN",
    "blob": "BYTES",
    "HyperLogLog": "BYTES",
    "map": "STRUCT",
    "GeoJSON": "STRUCT",
})
_REPEATED_TYPE = "list"
# At depth 1, DataHub lists bins only. Every dot is then part of a bin's name:
# a bin `a.b` is not a key of a map bin `a`.
_BIN_RULES = sampled_schema.Rules(
    metadata_types=_METADATA_TYPES,
    repeated_type=_REPEATED_TYPE,
    parent_types=frozenset(),
)
# At depth 2 or more, DataHub lists the keys of a map, and of the maps in a
# list, below the bin. `mixed` is a bin with several types, which may include
# a map; DataHub does not say which.
_NESTED_RULES = sampled_schema.Rules(
    metadata_types=_METADATA_TYPES,
    repeated_type=_REPEATED_TYPE,
    parent_types=frozenset({"map", "list", "mixed"}),
)


def _alias_rule(alias: str, setting: str) -> model.RecipeRule:
  """Returns the rule that refuses DataHub's other name of a setting.

  DataHub reads the setting under both names. The profile and the rules of the
  recipe read the depth and the sampling size under `setting` only, so under
  `alias` a value would go unchecked and an entry's properties could differ
  from what the run did. The profile reads `max_schema_size` under neither
  name; its other name is refused so that a recipe names every sampling
  setting as the recipe template does.

  Args:
    alias: DataHub's camelCase name of the setting.
    setting: The snake_case name, which the recipe template uses.
  """
  return model.RecipeRule(
      setting=alias,
      allowed=(),
      required=False,
      reason=f"use the name {setting}, which the recipe template uses",
  )


class AerospikeProfile(model.Profile):
  """DataHub's `aerospike` source."""

  source_type = "aerospike"
  platform = "aerospike"
  category = database.MAPPING
  levels = (database.INSTANCE, database.DATABASE, database.SCHEMA)
  # Upper case, like the systems of the managed connectors (`DATABRICKS`).
  entry_source_system = "AEROSPIKE"
  properties_system = "AEROSPIKE"
  fqn_system = "aerospike"
  fqn_subtypes = types.MappingProxyType({database.SCHEMA: "set"})
  key_setting = "platform_instance"
  # The connection settings (`hosts`, `username`, `password` and the TLS
  # paths) are in neither list: the core replaces their values in DataHub's
  # text.
  recipe_settings = (
      "platform_instance",
      _DEPTH_SETTING,
      _SAMPLING_SIZE_SETTING,
  )
  # DataHub quotes `env` in every dataset URN of its messages. It is one of
  # DataHub's fixed environment names, not a secret. The profile does not read
  # it, and nothing of it is written to an entry.
  printable_settings = ("env",)
  recipe_rules = (
      model.RecipeRule(
          setting=_DEPTH_SETTING,
          allowed=(),
          required=False,
          reason=(
              "the depth must be a whole number of 0 or more: -1 lists nested"
              " fields without a limit, and other negative values give empty"
              " schemas"
          ),
          minimum=0,
      ),
      # The value is written to a property of every set. DataHub was seen to
      # take the depth `true` as 1; a size `true` or `1000.0` would be written
      # as `True` or `1000.0`. DataHub itself refuses 0 and negative sizes.
      model.RecipeRule(
          setting=_SAMPLING_SIZE_SETTING,
          allowed=(None,),
          required=False,
          reason=(
              "the number of records to read must be a whole number of 1 or"
              " more; null, written None in this message, reads every record"
          ),
          minimum=1,
      ),
      _alias_rule("inferSchemaDepth", _DEPTH_SETTING),
      _alias_rule("schemaSamplingSize", _SAMPLING_SIZE_SETTING),
      _alias_rule("maxSchemaSize", "max_schema_size"),
      model.RecipeRule(
          setting="include_xdr",
          allowed=(False,),
          required=False,
          reason=(
              "the connector imports nothing about cross-datacenter"
              " replication (XDR)"
          ),
      ),
  )
  normal_warnings = (
      model.WarningRule(
          title="Schema depth limit reached",
          message=(
              "Truncating the collection schema because it has too many nested"
              " levels."
          ),
          meaning=(
              "a set has fields nested deeper than the recipe's"
              " infer_schema_depth; its schema holds the fields down to that"
              " depth only"
          ),
      ),
      model.WarningRule(
          title="Too many schema fields",
          message=(
              "Downsampling the collection schema because it has too many"
              " schema fields."
          ),
          meaning=(
              "a set has more fields than the recipe's max_schema_size; its"
              " schema holds the most frequent fields only"
          ),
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
    return model.SourceObject(
        level=database.INSTANCE,
        name=key,
        native_type="CLUSTER",
        properties={},
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    objects: list[model.SourceObject] = []
    problems: list[model.Problem] = []
    for entity in entities:
      if entity.entity_type == "container":
        result = _namespace(entity)
      elif entity.entity_type == "dataset":
        result = _set(entity, settings)
      else:
        result = model.Problem(
            entity.urn,
            f"entities of type {entity.entity_type!r} are not known to come"
            " from the Aerospike extractor",
        )
      if isinstance(result, model.SourceObject):
        objects.append(result)
      else:
        problems.append(result)
    return model.Conversion(tuple(objects), problems=tuple(problems))


def _name_problem(urn: str, kind: str, name: Any) -> model.Problem | None:
  """Returns what is wrong with the name of a namespace or a set, if anything.

  DataHub reads the names from a list that Aerospike sends as text. It turns a
  name of digits into a number and `true` or `false` into a boolean, and it
  cuts a name at a `:` or a `;`, which can leave an empty name. Such a name is
  not the name in Aerospike, so the object is not imported.

  For a set whose name it turned into a number or a boolean, DataHub 1.7.0.17
  was seen to write no `datasetProperties` at all, and so no name. A name that
  is not text is checked as well, in case another version writes it.

  Args:
    urn: URN of the entity.
    kind: `namespace` or `set`.
    name: The name as DataHub wrote it; None if it wrote none.
  """
  if name is None:
    return model.Problem(urn, f"the {kind} has no name")
  if not isinstance(name, str):
    return model.Problem(
        urn,
        f"the name of the {kind} is {name!r}, which is not text; the extractor"
        " does not keep a name that reads as a number or as a boolean",
    )
  if not name:
    return model.Problem(
        urn,
        f"the name of the {kind} is empty; the extractor cuts a name at ':'"
        " and ';'",
    )
  return None


def _namespace(entity: model.Entity) -> model.SourceObject | model.Problem:
  """Maps a container to a namespace."""
  sub_types = entity.aspects.get("subTypes", {}).get("typeNames")
  if sub_types != [_NAMESPACE_SUB_TYPE]:
    return model.Problem(
        entity.urn,
        f"the container has sub-types {sub_types!r}; the Aerospike extractor"
        f" is known to emit only [{_NAMESPACE_SUB_TYPE!r}]",
    )
  name = entity.aspects.get("containerProperties", {}).get("name")
  problem = _name_problem(entity.urn, "namespace", name)
  if problem is not None:
    return problem
  return model.SourceObject(
      level=database.DATABASE,
      name=name,
      native_type=_NAMESPACE_SUB_TYPE.upper(),
      properties={},
      urn=entity.urn,
  )


def _set(
    entity: model.Entity, settings: Mapping[str, Any]
) -> model.SourceObject | model.Problem:
  """Maps a dataset to a set."""
  dataset = entity.aspects.get("datasetProperties", {})
  # DataHub names the dataset `{namespace}.{set}` in its URN. This is the
  # set's own name, with any dots that it has.
  name = dataset.get("name")
  problem = _name_problem(entity.urn, "set", name)
  if problem is not None:
    return problem
  container_urn = entity.aspects.get("container", {}).get("container")
  if not isinstance(container_urn, str):
    return model.Problem(entity.urn, "the set names no namespace")

  schema = None
  if "schemaMetadata" in entity.aspects:
    try:
      schema = _schema(
          entity.aspects["schemaMetadata"].get("fields"),
          _schema_rules(settings),
      )
    except sampled_schema.MalformedSchemaError as error:
      return model.Problem(entity.urn, str(error))
  return model.SourceObject(
      level=database.SCHEMA,
      name=name,
      native_type="SET",
      properties=_set_properties(
          dataset, settings, has_schema=schema is not None
      ),
      urn=entity.urn,
      parent_urn=container_urn,
      schema=schema,
  )


def _set_properties(
    dataset: Mapping[str, Any],
    settings: Mapping[str, Any],
    *,
    has_schema: bool,
) -> Mapping[str, str]:
  """Returns the properties of a set: how its schema was sampled.

  DataHub's record and byte counts of a set are not properties. They are the
  figures of one node and change from run to run.

  Args:
    dataset: DataHub's `datasetProperties` aspect of the set.
    settings: The recipe settings that the profile reads and the recipe sets.
    has_schema: Whether DataHub gave a schema for the set in this run.
  """
  custom = dataset.get("customProperties")
  if not isinstance(custom, dict):
    custom = {}
  properties: dict[str, str] = {}
  if has_schema:
    properties["schema_source"] = "SAMPLED"
  if _SAMPLING_SIZE_SETTING in settings:
    size = settings[_SAMPLING_SIZE_SETTING]
    # The recipe sets no limit with an explicit null.
    properties["schema_sampling_size"] = "all" if size is None else str(size)
  if _DEPTH_SETTING in settings:
    properties["schema_inference_depth"] = str(settings[_DEPTH_SETTING])
  if has_schema:
    # DataHub marks a schema that it cut at the recipe's depth, and one of
    # which it kept the most frequent fields only, by writing "True" and
    # omitting the key otherwise. Keep each mark as the extractor wrote it, and
    # omit the property when the key is absent.
    truncated = custom.get("schema.truncated")
    if isinstance(truncated, str) and truncated:
      properties["schema_truncated"] = truncated
    if "schema.totalDepth" in custom:
      properties["schema_total_depth"] = str(custom["schema.totalDepth"])
    downsampled = custom.get("schema.downsampled")
    if isinstance(downsampled, str) and downsampled:
      properties["schema_downsampled"] = downsampled
    if "schema.totalFields" in custom:
      properties["schema_total_fields"] = str(custom["schema.totalFields"])
  return properties


def _schema_rules(settings: Mapping[str, Any]) -> sampled_schema.Rules:
  """Returns how to read DataHub's field paths at the recipe's depth."""
  depth = settings.get(_DEPTH_SETTING, _DEFAULT_DEPTH)
  if model.is_whole_number(depth) and depth > 1:
    return _NESTED_RULES
  return _BIN_RULES


def _schema(datahub_fields: Any, rules: sampled_schema.Rules) -> model.Schema:
  """Builds the schema of a set, with its fields in the order of their names.

  The order is that of the characters' code points, so `PK` is before `a`. A
  field's path starts with the path of the field that holds it, so fields in
  the order of their paths are, at every level, in the order of their names.
  The fields are put in order before the schema is built: if a set has more
  fields than Knowledge Catalog takes, the same fields are then left out in
  every run.

  The path alone gives the order: DataHub's output has every path once. No
  recorded output lists a path twice, also not for a set that has a bin `a.b`
  and a map bin `a` with the key `b`.

  Args:
    datahub_fields: The `fields` of DataHub's `schemaMetadata` aspect.
    rules: How to read the field paths.

  Returns:
    The schema.

  Raises:
    sampled_schema.MalformedSchemaError: As `sampled_schema.build` raises it.
      The message names a field by its position in DataHub's list.
  """
  if not isinstance(datahub_fields, list) or not all(
      isinstance(field, dict) and isinstance(field.get("fieldPath"), str)
      for field in datahub_fields
  ):
    # Not in the form that can be put in order. This raises the error that
    # says what is wrong.
    return sampled_schema.build(datahub_fields, rules)
  in_order = sorted(datahub_fields, key=lambda field: field["fieldPath"])
  try:
    return sampled_schema.build(in_order, rules)
  except sampled_schema.MalformedSchemaError:
    # A field lacks a fact. This raises the error again, with the field's
    # position in DataHub's list and not in the ordered one.
    return sampled_schema.build(datahub_fields, rules)
