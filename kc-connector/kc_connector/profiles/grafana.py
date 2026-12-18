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

"""The Grafana source profile.

How DataHub's Grafana source maps to the BI category:

  Grafana                  DataHub                       Knowledge Catalog
  Grafana instance         no entity; the recipe's       instance
                           `platform_instance`
  folder                   container labelled Folder     folder
  dashboard                dashboard, and a container    dashboard
                           labelled Dashboard that
                           holds its panels
  panel                    chart                         chart
  query of a panel         dataset                       dataset
  panels of a dashboard    the dashboard's charts        entry links
  query that a panel       the chart's inputs            entry links
  runs

Grafana has no dataset object. The extractor writes the query of each panel
that has a data source as a dataset with the columns that the query returns;
it becomes a dataset entry placed under the panel's dashboard in the
`entrySource.resource` hierarchy (under `IdScheme.FLAT`, its `parentEntry` and
sole ancestor remain the instance entry).

A folder is identified by Grafana's number for it, a dashboard by its UID, and
a panel and its query by the dashboard's UID and the panel's number. The
extractor puts the recipe's `platform_instance` in front of these in its own
identifiers; the profile takes it off again.

The extractor writes every dashboard twice: as a dashboard and as a container
for its panels. The container adds nothing but the dashboard's folder, so it
is no entry of its own.

The text of a query is not imported: it can hold literal values of the data.
"""

from collections.abc import Mapping, Sequence
from typing import Any

from kc_connector.categories import bi
from kc_connector.core import model
from kc_connector.profiles import bi_common

_SYSTEM = "grafana"
# What the extractor writes as the folder of a dashboard that is in no folder.
_NO_FOLDER = "0"
# Facts of a panel, under the extractor's names -> under the entry's.
_PANEL_PROPERTIES = (
    ("datasourceType", "datasource_type"),
    ("datasourceUid", "datasource_uid"),
    ("targetsCount", "targets_count"),
)
_QUERY_PROPERTIES = (
    ("type", "datasource_type"),
    ("datasource_uid", "datasource_uid"),
)


class GrafanaProfile(model.Profile):
  """DataHub's `grafana` source."""

  source_type = "grafana"
  platform = "grafana"
  category = bi.MAPPING
  entry_source_system = "GRAFANA"
  properties_system = "GRAFANA"
  fqn_system = bi_common.fqn_system(_SYSTEM)
  fqn_subtypes = bi_common.FQN_SUBTYPES
  key_setting = "platform_instance"
  recipe_settings = ("platform_instance",)
  recipe_rules = (
      model.RecipeRule(
          setting="basic_mode",
          allowed=(False,),
          required=False,
          reason=(
              "with basic_mode enabled, the extractor emits only"
              " dashboardInfo without dashboard containers, folders, panels,"
              " or queries"
          ),
      ),
      model.RecipeRule(
          setting="skip_text_panels",
          allowed=(False,),
          required=False,
          reason=(
              "otherwise the extractor skips text panels and the import"
              " deletes existing text panel entries"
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
      "datasetProperties",
      "viewProperties",
      "schemaMetadata",
      "ownership",
      "globalTags",
  })
  # A tag is the same for every instance, so the extractor writes it without
  # one.
  instance_less_entity_types = frozenset({"tag"})

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    return bi_common.top_level(key, "INSTANCE")

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    key = settings["platform_instance"]
    conversion = _Conversion(entities, key)
    objects: list[model.SourceObject] = []
    skipped: list[model.Skipped] = []
    problems: list[model.Problem] = []
    for entity in entities:
      result = conversion.convert(entity)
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


class _Conversion:
  """Maps the entities of one extraction, which refer to each other."""

  def __init__(self, entities: Sequence[model.Entity], key: str):
    """Initializes the instance.

    Args:
      entities: Every entity in the extractor's output.
      key: The top-level key.
    """
    self._key = key
    self._by_urn = {entity.urn: entity for entity in entities}

  def convert(
      self, entity: model.Entity
  ) -> model.SourceObject | model.Skipped | model.Problem:
    """Maps one entity."""
    if entity.entity_type == "container":
      return self._container(entity)
    if entity.entity_type == "dashboard":
      return self._dashboard(entity)
    if entity.entity_type == "chart":
      return self._panel(entity)
    if entity.entity_type == "dataset":
      return self._query(entity)
    if entity.entity_type == "tag":
      return model.Skipped(
          entity.urn, "tag, written on the objects that have it"
      )
    return model.Problem(
        entity.urn,
        f"entities of type {entity.entity_type!r} are not known to come from"
        " the Grafana extractor",
    )

  def _dashboard_urn(self, uid: str) -> str:
    return f"urn:li:dashboard:(grafana,{self._key}.{uid})"

  def _container_kind(self, urn: str) -> str | None:
    """Returns `Folder` or `Dashboard` for a container of the output."""
    entity = self._by_urn.get(urn)
    if entity is None or entity.entity_type != "container":
      return None
    type_names = _aspect(entity, "subTypes").get("typeNames")
    if not isinstance(type_names, list) or len(type_names) != 1:
      return None
    return type_names[0] if type_names[0] in ("Folder", "Dashboard") else None

  def _dashboard_container(self, entity: model.Entity) -> model.Entity | None:
    """Returns the container of a dashboard's panels that holds an entity."""
    container_urn = _container_urn(entity)
    if (
        container_urn is None
        or self._container_kind(container_urn) != "Dashboard"
    ):
      return None
    return self._by_urn[container_urn]

  def _dashboard_of(self, entity: model.Entity) -> str | None:
    """Returns the URN of the dashboard whose container holds an entity."""
    container = self._dashboard_container(entity)
    if container is None:
      return None
    uid = _custom(container).get("dashboard_id")
    urn = self._dashboard_urn(uid) if uid else None
    return urn if urn in self._by_urn else None

  def _container(
      self, entity: model.Entity
  ) -> model.SourceObject | model.Skipped | model.Problem:
    """Maps a container: a folder, or the second form of a dashboard."""
    kind = self._container_kind(entity.urn)
    info = _aspect(entity, "containerProperties")
    custom = bi_common.custom_properties(info)
    if kind == "Dashboard":
      uid = custom.get("dashboard_id")
      if not uid or self._dashboard_urn(uid) not in self._by_urn:
        return model.Problem(
            entity.urn,
            "the container of a dashboard's panels names no dashboard of the"
            " output",
        )
      return model.Skipped(
          entity.urn, "container that repeats a dashboard for its panels"
      )
    folder_id = custom.get("folder_id")
    name = bi_common.text(info.get("name"))
    if kind != "Folder" or not folder_id or name is None:
      return model.Problem(
          entity.urn,
          "the container is not a folder with an ID and a name in Grafana",
      )
    properties: dict[str, str] = {}
    bi_common.add_external_url(properties, info.get("externalUrl"))
    return model.SourceObject(
        level=bi.FOLDER,
        name=folder_id,
        display_name=name,
        native_type="FOLDER",
        properties=properties,
        urn=entity.urn,
        parent_urn=_container_urn(entity),
        aspects=bi_common.shared_aspects(entity),
        description=bi_common.text(info.get("description")),
    )

  def _dashboard(
      self, entity: model.Entity
  ) -> model.SourceObject | model.Problem:
    """Maps a dashboard; its folder is the one that holds its container."""
    uid = bi_common.own_id(entity.urn, "urn:li:dashboard:(grafana,", self._key)
    info = _aspect(entity, "dashboardInfo")
    title = bi_common.text(info.get("title"))
    if uid is None or title is None:
      return model.Problem(
          entity.urn, "the dashboard has no UID or no title in Grafana"
      )
    container = self._dashboard_container(entity)
    if container is None:
      return model.Problem(
          entity.urn, "the dashboard names no container for its panels"
      )
    custom = _custom(container)
    if custom.get("dashboard_id") != uid:
      return model.Problem(
          entity.urn, "the container of the dashboard names another dashboard"
      )
    folder = _container_urn(container)
    in_no_folder = custom.get("folder_id") == _NO_FOLDER
    if folder is None and not in_no_folder:
      return model.Problem(
          entity.urn,
          "the dashboard is in a folder that its container does not name",
      )
    if folder not in self._by_urn and in_no_folder:
      # The extractor names a folder for a dashboard that is in none, and
      # writes no entity for it.
      folder = None
    properties = {}
    version = bi_common.custom_properties(info).get("version")
    if version:
      properties["version"] = version
    bi_common.add_external_url(
        properties, info.get("externalUrl"), info.get("dashboardUrl")
    )
    return model.SourceObject(
        level=bi.DASHBOARD,
        name=uid,
        display_name=title,
        native_type="DASHBOARD",
        properties=properties,
        urn=entity.urn,
        parent_urn=folder,
        aspects=bi_common.shared_aspects(entity),
        description=bi_common.text(info.get("description")),
    )

  def _panel(self, entity: model.Entity) -> model.SourceObject | model.Problem:
    """Maps a chart to a panel of its dashboard."""
    panel = bi_common.own_id(entity.urn, "urn:li:chart:(grafana,", self._key)
    info = _aspect(entity, "chartInfo")
    title = bi_common.text(info.get("title"))
    dashboard = self._dashboard_of(entity)
    if panel is None or title is None or dashboard is None:
      return model.Problem(
          entity.urn,
          "the panel has no ID, no title or no dashboard in Grafana",
      )
    uid = bi_common.own_id(dashboard, "urn:li:dashboard:(grafana,", self._key)
    if (
        uid is None
        or not panel.startswith(f"{uid}.")
        or len(panel) == len(uid) + 1
    ):
      return model.Problem(
          entity.urn, "the panel is in the container of another dashboard"
      )
    custom = bi_common.custom_properties(info)
    aspects = bi_common.shared_aspects(entity)
    bi_common.add_aspect(
        aspects,
        bi.CHART_ASPECT,
        bi_common.chart(chart_type=custom.get("type")),
    )
    properties = {
        name: custom[source]
        for source, name in _PANEL_PROPERTIES
        if custom.get(source)
    }
    bi_common.add_external_url(
        properties, info.get("externalUrl"), info.get("chartUrl")
    )
    return model.SourceObject(
        level=bi.CHART,
        name=panel,
        display_name=title,
        native_type="PANEL",
        properties=properties,
        urn=entity.urn,
        parent_urn=dashboard,
        aspects=aspects,
        description=bi_common.text(info.get("description")),
    )

  def _query(self, entity: model.Entity) -> model.SourceObject | model.Problem:
    """Maps a dataset to the query of a panel."""
    info = _aspect(entity, "datasetProperties")
    custom = bi_common.custom_properties(info)
    name = bi_common.text(info.get("name"))
    dashboard = self._dashboard_of(entity)
    uid = custom.get("dashboard_uid")
    panel = custom.get("panel_id")
    if (
        not uid
        or not panel
        or name is None
        or dashboard != self._dashboard_urn(uid)
    ):
      return model.Problem(
          entity.urn,
          "the dataset is not the query of a panel of a dashboard of the"
          " output; the Grafana extractor is known to emit no other dataset",
      )
    # The data source is not part of the name: a panel that is pointed at
    # another data source keeps its entry.
    query = f"{uid}.{panel}"
    aspects = bi_common.shared_aspects(entity)
    language = bi_common.text(
        _aspect(entity, "viewProperties").get("viewLanguage")
    )
    if language:
      aspects[bi.DATASET_MODEL_ASPECT] = {"queryLanguage": language}
    properties = {
        target: custom[source]
        for source, target in _QUERY_PROPERTIES
        if custom.get(source)
    }
    bi_common.add_external_url(properties, info.get("externalUrl"))
    schema, omitted_schema_fields = bi_common.schema(entity.aspects)
    return model.SourceObject(
        level=bi.DATASET,
        name=query,
        display_name=name,
        native_type="QUERY_DATASET",
        properties=properties,
        urn=entity.urn,
        parent_urn=dashboard,
        schema=schema,
        aspects=aspects,
        omitted_schema_fields=omitted_schema_fields,
        # The extractor's description of a query is a sentence that it writes
        # itself, not a description in Grafana.
    )


def _aspect(entity: model.Entity, name: str) -> Mapping[str, Any]:
  """Returns an aspect payload if it is a mapping, else an empty mapping."""
  aspect = entity.aspects.get(name)
  return aspect if isinstance(aspect, Mapping) else {}


def _container_urn(entity: model.Entity) -> str | None:
  """Returns the URN of the container that holds an entity, if it names one."""
  return bi_common.text(_aspect(entity, "container").get("container"))


def _custom(container: model.Entity) -> Mapping[str, str]:
  """Returns the facts that the extractor writes on a container."""
  return bi_common.custom_properties(_aspect(container, "containerProperties"))
