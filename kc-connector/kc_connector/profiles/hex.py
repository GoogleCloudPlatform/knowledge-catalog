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

"""The Hex source profile.

How DataHub's Hex source maps to the BI category:

  Hex                      DataHub                       Knowledge Catalog
  workspace                container                     instance, named by the
                                                         recipe's
                                                         `platform_instance`
  project                  dashboard labelled Project    dashboard
  component                chart labelled Component      chart
  components used by a     the dashboard's charts        entry links
  project
  tag (status, category,   tag                           `business-tags` of the
  collection)                                            objects that have it
  warehouse table that a   named in `datasetEdges` or    not imported
  project or component     `inputs`; no entity
  reads

Hex has no folders or datasets in this mapping: every project and component is
under the workspace instance. A project and a component are identified by the
UUID that Hex gives them. The extractor puts the recipe's `platform_instance`
in front of that UUID in its identifiers; the profile takes it off again.

Context documents (`include_context_documents`) hold raw SQL cell text, which
can contain literal values of the data, so recipes with that setting enabled
are refused.
"""

from collections.abc import Mapping, Sequence
from typing import Any

from kc_connector.categories import bi
from kc_connector.core import model
from kc_connector.profiles import bi_common

_SYSTEM = "hex"
_DASHBOARD_PREFIX = "urn:li:dashboard:(hex,"
_CHART_PREFIX = "urn:li:chart:(hex,"
_PROJECT = "Project"
_COMPONENT = "Component"


class HexProfile(model.Profile):
  """DataHub's `hex` source."""

  source_type = "hex"
  platform = "hex"
  category = bi.MAPPING
  # Hex has no folders or datasets: a run owns none of their entry types.
  levels = (bi.INSTANCE, bi.DASHBOARD, bi.CHART)
  entry_source_system = "HEX"
  properties_system = "HEX"
  fqn_system = bi_common.fqn_system(_SYSTEM)
  fqn_subtypes = bi_common.fqn_subtypes(levels)
  key_setting = "platform_instance"
  recipe_settings = ("platform_instance",)
  recipe_rules = (
      model.RecipeRule(
          setting="include_context_documents",
          allowed=(False,),
          required=False,
          reason=(
              "context documents hold raw SQL cell text, which the connector"
              " does not import"
          ),
      ),
      model.RecipeRule(
          setting="patch_metadata",
          allowed=(False,),
          required=False,
          reason=(
              "with patch_metadata enabled, the extractor writes partial JSON"
              " patches instead of full project metadata"
          ),
      ),
      model.RecipeRule(
          setting="max_projects",
          allowed=(),
          required=False,
          reason=(
              "limiting the number of extracted projects leaves out the rest of"
              " the workspace, and a full import would delete their entries"
          ),
      ),
  )
  normal_warnings = ()
  aspects_read = frozenset({
      "containerProperties",
      "subTypes",
      "container",
      "dashboardInfo",
      "chartInfo",
      "ownership",
      "globalTags",
  })
  # The workspace container and tags carry no dataPlatformInstance aspect.
  instance_less_entity_types = frozenset({"container", "tag"})

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    del settings
    return bi_common.top_level(key, "WORKSPACE")

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    key = settings["platform_instance"]
    workspaces = {
        entity.urn for entity in entities if entity.entity_type == "container"
    }
    objects: list[model.SourceObject] = []
    skipped: list[model.Skipped] = []
    problems: list[model.Problem] = []
    for entity in entities:
      if entity.entity_type == "container":
        result = _workspace(entity, workspaces)
      elif entity.entity_type == "dashboard":
        result = _project(entity, key, workspaces)
      elif entity.entity_type == "chart":
        result = _component(entity, key, workspaces)
      elif entity.entity_type == "tag":
        result = model.Skipped(
            entity.urn, "tag, written on the objects that have it"
        )
      else:
        result = model.Problem(
            entity.urn,
            f"entities of type {entity.entity_type!r} are not known to come"
            " from the Hex extractor",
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
        links=bi_common.links(entities, by_urn),
    )


def _labels(entity: model.Entity) -> list[str]:
  names = entity.aspects.get("subTypes", {}).get("typeNames")
  return names if isinstance(names, list) else []


def _description(info: Mapping[str, Any]) -> str | None:
  """Returns the description with surrounding whitespace removed, or None."""
  value = bi_common.text(info.get("description"))
  if value is None:
    return None
  stripped = value.strip()
  return stripped or None


def _workspace(
    entity: model.Entity, workspaces: set[str]
) -> model.Skipped | model.Problem:
  """Skips the single container that stands for the workspace."""
  if len(workspaces) != 1:
    return model.Problem(
        entity.urn,
        f"the output has {len(workspaces)} containers that stand for a"
        " workspace; one run reads one workspace",
    )
  name = bi_common.text(
      entity.aspects.get("containerProperties", {}).get("name")
  )
  if name is None:
    return model.Problem(entity.urn, "the workspace container has no name")
  return model.Skipped(entity.urn, "container that stands for the workspace")


def _project(
    entity: model.Entity, key: str, workspaces: set[str]
) -> model.SourceObject | model.Problem:
  """Maps a Hex project to a dashboard entry."""
  project_id = bi_common.own_id(entity.urn, _DASHBOARD_PREFIX, key)
  info = entity.aspects.get("dashboardInfo", {})
  title = bi_common.text(info.get("title"))
  custom = bi_common.custom_properties(info)
  if (
      project_id is None
      or title is None
      or _labels(entity) != [_PROJECT]
      or custom.get("id") != project_id
  ):
    return model.Problem(
        entity.urn,
        "the dashboard is not a Hex project with an ID of this instance and a"
        " title",
    )
  container = bi_common.text(
      entity.aspects.get("container", {}).get("container")
  )
  if container not in workspaces:
    return model.Problem(
        entity.urn, "the project is not in the container of the workspace"
    )
  properties = {"project_id": project_id}
  bi_common.add_external_url(
      properties, info.get("externalUrl"), info.get("dashboardUrl")
  )
  return model.SourceObject(
      level=bi.DASHBOARD,
      name=project_id,
      display_name=title,
      native_type="PROJECT",
      properties=properties,
      urn=entity.urn,
      # The workspace is the instance.
      parent_urn=None,
      aspects=bi_common.shared_aspects(entity),
      description=_description(info),
  )


def _component(
    entity: model.Entity, key: str, workspaces: set[str]
) -> model.SourceObject | model.Problem:
  """Maps a Hex component to a chart entry."""
  component_id = bi_common.own_id(entity.urn, _CHART_PREFIX, key)
  info = entity.aspects.get("chartInfo", {})
  title = bi_common.text(info.get("title"))
  custom = bi_common.custom_properties(info)
  if (
      component_id is None
      or title is None
      or _labels(entity) != [_COMPONENT]
      or custom.get("id") != component_id
  ):
    return model.Problem(
        entity.urn,
        "the chart is not a Hex component with an ID of this instance and a"
        " title",
    )
  container = bi_common.text(
      entity.aspects.get("container", {}).get("container")
  )
  if container not in workspaces:
    return model.Problem(
        entity.urn, "the component is not in the container of the workspace"
    )
  properties = {"component_id": component_id}
  bi_common.add_external_url(
      properties, info.get("externalUrl"), info.get("chartUrl")
  )
  return model.SourceObject(
      level=bi.CHART,
      name=component_id,
      display_name=title,
      native_type="COMPONENT",
      properties=properties,
      urn=entity.urn,
      # The workspace is the instance.
      parent_urn=None,
      aspects=bi_common.shared_aspects(entity),
      description=_description(info),
      # Knowledge Catalog only registers HexInstance and HexDashboard FQNs.
      omit_own_fqn=True,
  )
