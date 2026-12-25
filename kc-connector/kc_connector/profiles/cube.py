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

"""The Cube source profile.

How DataHub's Cube source maps to the BI category:

  Cube                     DataHub                       Knowledge Catalog
  Cube deployment          a container labelled Cube     instance, named by the
                           Deployment                    recipe's
                                                         `platform_instance`
  cube                     dataset labelled Cube         dataset
  view                     dataset labelled Semantic     dataset
                           Model
  cubes that a view        the dataset's upstreams       entry links
  includes
  cube that a cube joins   a `join.{cube}` property      entry links
  folder of a view         a `folder.{name}` property    the `view_folders`
                                                         property of the view

Cube is a semantic layer: it has no folders, dashboards or charts. A cube and
a view are identified by their names in the data model, which are unique in a
deployment. The extractor puts the recipe's `platform_instance` in front of
the name in its own identifiers; the profile takes it off again.

Cube labels a member of a cube as a measure or a dimension; the schema says
which. The definition of a view is not imported.
"""

from collections.abc import Mapping, Sequence
import json
from typing import Any

from kc_connector.categories import bi
from kc_connector.core import model
from kc_connector.profiles import bi_common

_SYSTEM = "cube"
_URN_PREFIX = "urn:li:dataset:(urn:li:dataPlatform:cube,"
_DEPLOYMENT = "Cube Deployment"
# How the extractor labels a dataset -> (what Cube calls it, its `type`).
_KINDS = {
    "Cube": ("CUBE", "cube"),
    "Semantic Model": ("VIEW", "view"),
}
# Facts of a cube or a view, under the extractor's names.
_PROPERTIES = ("file_name", "segments")
_JOIN = "join."
_FOLDER = "folder."
# The extractor's count of a cube or a view -> the field of `dataset-model`.
_COUNTS = (("measures", "measureCount"), ("dimensions", "dimensionCount"))


class CubeProfile(model.Profile):
  """DataHub's `cube` source."""

  source_type = "cube"
  platform = "cube"
  category = bi.MAPPING
  # Cube has no folders, dashboards or charts: a run owns none of their types.
  levels = (bi.INSTANCE, bi.DATASET)
  entry_source_system = "CUBE"
  properties_system = "CUBE"
  fqn_system = bi_common.fqn_system(_SYSTEM)
  fqn_subtypes = bi_common.fqn_subtypes(levels)
  key_setting = "platform_instance"
  recipe_settings = ("platform_instance",)
  recipe_rules = (
      model.RecipeRule(
          setting="include_cubes",
          allowed=(True,),
          required=False,
          reason=(
              "otherwise the extractor reports no cubes and the import deletes"
              " existing cube entries"
          ),
      ),
      model.RecipeRule(
          setting="include_views",
          allowed=(True,),
          required=False,
          reason=(
              "otherwise the extractor reports no views and the import deletes"
              " existing view entries"
          ),
      ),
      model.RecipeRule(
          setting="include_lineage",
          allowed=(True,),
          required=False,
          reason=(
              "otherwise the extractor omits view-to-cube upstream lineage and"
              " the import drops view reference entry links"
          ),
      ),
      model.RecipeRule(
          setting="emit_member_details",
          allowed=(True,),
          required=False,
          reason=(
              "otherwise the extractor omits join and folder properties and the"
              " import drops cube join links, join_* properties, and"
              " view_folders"
          ),
      ),
      model.RecipeRule(
          setting="tag_measures_and_dimensions",
          allowed=(True,),
          required=False,
          reason=(
              "otherwise the extractor omits measure and dimension tags and"
              " schema fields lose their MEASURE/DIMENSION semantics"
          ),
      ),
      model.RecipeRule(
          setting="emit_semantic_model_entities",
          allowed=(False,),
          required=False,
          reason=(
              "otherwise the extractor emits semanticModel and metric entities"
              " instead of view datasets, which drops views and deletes"
              " existing view entries"
          ),
      ),
  )
  normal_warnings = ()
  aspects_read = frozenset({
      "subTypes",
      "container",
      "datasetProperties",
      "schemaMetadata",
      "upstreamLineage",
      "ownership",
      "globalTags",
  })
  # A tag is the same for every instance, so the extractor writes it without
  # one.
  instance_less_entity_types = frozenset({"tag"})

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    return bi_common.top_level(key, "DEPLOYMENT")

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    key = settings["platform_instance"]
    deployments = {
        entity.urn
        for entity in entities
        if entity.entity_type == "container"
        and _labels(entity) == [_DEPLOYMENT]
    }
    objects: list[model.SourceObject] = []
    skipped: list[model.Skipped] = []
    problems: list[model.Problem] = []
    for entity in entities:
      if entity.urn in deployments:
        result = _deployment(entity, deployments)
      elif entity.entity_type == "dataset":
        result = _cube_or_view(entity, key, deployments)
      elif entity.entity_type == "tag":
        result = model.Skipped(
            entity.urn, "tag, written on the objects and fields that have it"
        )
      else:
        result = model.Problem(
            entity.urn,
            f"this entity of type {entity.entity_type!r} is not known to come"
            " from the Cube extractor",
        )
      if isinstance(result, model.SourceObject):
        objects.append(result)
      elif isinstance(result, model.Skipped):
        skipped.append(result)
      else:
        problems.append(result)
    by_urn = {obj.urn: obj for obj in objects}
    return model.Conversion(
        tuple(objects),
        tuple(skipped),
        tuple(problems),
        links=_links(entities, by_urn),
    )


def _labels(entity: model.Entity) -> list[Any]:
  type_names = entity.aspects.get("subTypes", {}).get("typeNames")
  return type_names if isinstance(type_names, list) else []


def _deployment(
    entity: model.Entity, deployments: set[str]
) -> model.Skipped | model.Problem:
  """Maps the container that stands for the deployment.

  One run reads one deployment, which is the instance. With two such
  containers, the cubes of two deployments would become one instance.

  Args:
    entity: The container.
    deployments: The URNs of all such containers in the output.

  Returns:
    That the container is left out, or the problem that there are several.
  """
  if len(deployments) > 1:
    return model.Problem(
        entity.urn,
        f"the output has {len(deployments)} containers that stand for a"
        " deployment; one run reads one deployment",
    )
  return model.Skipped(entity.urn, "container that stands for the deployment")


def _name(urn: str, key: str) -> str | None:
  """Returns the name of a cube or a view from the extractor's identifier.

  Args:
    urn: The URN, `urn:li:dataset:(urn:li:dataPlatform:cube,KEY.NAME,ENV)`.
    key: The top-level key.

  Returns:
    The name, or None if the URN is not of that form.
  """
  if not urn.endswith(")"):
    return None
  start = f"{_URN_PREFIX}{key}."
  body, comma, env = urn[:-1].rpartition(",")
  if not comma or not env.strip() or ")" in env or not body.startswith(start):
    return None
  name = body[len(start) :]
  return name if name and "," not in name and ")" not in name else None


def _cube_or_view(
    entity: model.Entity, key: str, deployments: set[str]
) -> model.SourceObject | model.Problem:
  """Maps a dataset to a cube or a view."""
  name = _name(entity.urn, key)
  labels = _labels(entity)
  kind = (
      _KINDS.get(labels[0])
      if len(labels) == 1 and isinstance(labels[0], str)
      else None
  )
  info = entity.aspects.get("datasetProperties", {})
  custom = bi_common.custom_properties(info)
  title = bi_common.text(info.get("name"))
  if (
      name is None
      or kind is None
      or title is None
      or custom.get("type") != kind[1]
  ):
    return model.Problem(
        entity.urn,
        "the dataset is not a cube or a view with a name in Cube",
    )
  container = bi_common.text(
      entity.aspects.get("container", {}).get("container")
  )
  if container not in deployments:
    return model.Problem(
        entity.urn, "the dataset is not in the container of the deployment"
    )
  properties = _properties(custom)
  bi_common.add_external_url(properties, info.get("externalUrl"))
  schema, omitted_schema_fields = bi_common.schema(
      entity.aspects, semantic_from_tags=True
  )
  return model.SourceObject(
      level=bi.DATASET,
      name=name,
      display_name=title,
      native_type=kind[0],
      properties=properties,
      urn=entity.urn,
      # The deployment is the instance.
      parent_urn=None,
      schema=schema,
      aspects=_aspects(entity, custom),
      description=bi_common.text(info.get("description")),
      omitted_schema_fields=omitted_schema_fields,
  )


def _properties(custom: Mapping[str, str]) -> dict[str, str]:
  """Returns the entry properties of a cube or a view.

  Args:
    custom: The extractor's properties of the dataset.
  """
  properties = {prop: custom[prop] for prop in _PROPERTIES if custom.get(prop)}
  folders = {}
  for prop, value in custom.items():
    if not value:
      continue
    if prop.startswith(_JOIN):
      target = prop[len(_JOIN) :]
      if target:
        # The kind of the join to another cube, for example `many_to_one`.
        properties[f"join_{target}"] = value
    elif prop.startswith(_FOLDER):
      folder = prop[len(_FOLDER) :]
      if folder:
        # The members that a view shows together, as the extractor lists them.
        folders[folder] = value
  if folders:
    properties["view_folders"] = json.dumps(
        folders, ensure_ascii=False, sort_keys=True
    )
  return properties


def _aspects(
    entity: model.Entity, custom: Mapping[str, str]
) -> dict[str, Mapping[str, Any]]:
  """Returns the owners, the tags and the counts of a cube or a view.

  Args:
    entity: The dataset.
    custom: The extractor's properties of the dataset.
  """
  aspects = bi_common.shared_aspects(entity)
  counts = {
      target: int(value)
      for source, target in _COUNTS
      # The extractor writes a count as text; anything else is no count.
      if (value := custom.get(source, "")).isascii() and value.isdecimal()
  }
  if counts:
    aspects[bi.DATASET_MODEL_ASPECT] = counts
  return aspects


def _links(
    entities: Sequence[model.Entity],
    objects: Mapping[str | None, model.SourceObject],
) -> tuple[model.Link, ...]:
  """Returns the references of views to cubes and of cubes to joined cubes.

  A view or a cube can also name what is not a cube of this run, such as a
  warehouse table or a cube that the extractor left out. That is no end of a
  link, and neither is the object itself.

  Args:
    entities: Every entity in the extractor's output.
    objects: The objects that the entities were mapped to, by URN.
  """
  by_name = {obj.name: obj.urn for obj in objects.values()}
  found: dict[model.Link, None] = {}
  for entity in entities:
    if entity.urn not in objects:
      continue
    upstreams = entity.aspects.get("upstreamLineage", {}).get("upstreams")
    targets = [
        upstream.get("dataset")
        for upstream in (upstreams if isinstance(upstreams, list) else [])
        if isinstance(upstream, Mapping)
    ]
    custom = bi_common.custom_properties(
        entity.aspects.get("datasetProperties", {})
    )
    targets.extend(
        by_name.get(prop[len(_JOIN) :])
        for prop, value in custom.items()
        if value and prop.startswith(_JOIN) and len(prop) > len(_JOIN)
    )
    for target in targets:
      if isinstance(target, str) and target in objects and target != entity.urn:
        found[model.Link(entity.urn, target)] = None
  return tuple(found)
