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

"""The Tableau source profile.

How DataHub's Tableau source maps to the BI category:

  Tableau                  DataHub                       Knowledge Catalog
  site of Tableau Cloud    no entity; the recipe's       instance
  or Tableau Server        `platform_instance`
  project                  container labelled Project    folder
  workbook                 container labelled Workbook   folder
  dashboard                dashboard                     dashboard
  sheet                    chart                         chart
  published data source,   dataset of the platform       dataset
  embedded data source,    `tableau`
  custom SQL query
  sheets of a dashboard    the dashboard's charts        entry links
  data source of a sheet   the chart's inputs            entry links
  data source that a data  the dataset's upstreams       entry links
  source is built on
  table or file that a     dataset of another platform   not imported
  data source reads

Every object is identified by the ID that Tableau gives it. The extractor puts
the recipe's `platform_instance` in front of the ID of a dashboard, a sheet
and a data source in its own identifiers; the profile takes it off again. A
project and a workbook are both folders, so their names in the entry IDs say
which of the two they are: `project-{id}` and `workbook-{id}`.

Knowledge Catalog has fully qualified names for Tableau, built from the host of
Tableau, the site and the IDs of the objects; the profile writes them when the
recipe names the host and the site. An embedded data source and a custom SQL
query have no such name, and omit `fullyQualifiedName`, as do objects when the
host, the site, or a required parent ID is absent.

Tableau labels a field of a data source as a dimension or a measure; the
schema says which. The text of a custom SQL query is not imported: it can hold
literal values of the data.
"""

from collections.abc import Mapping, Sequence
import dataclasses
import re
import types
from typing import Any
import urllib.parse

from kc_connector.categories import bi
from kc_connector.core import model
from kc_connector.profiles import bi_common

_SYSTEM = "tableau"
_PLATFORM_PREFIX = "urn:li:dataset:(urn:li:dataPlatform:tableau,"
# How the extractor labels a container -> (kind of folder, name of its ID).
_FOLDER_KINDS: Mapping[str, tuple[str, str]] = types.MappingProxyType({
    "Project": ("project", "project_id"),
    "Workbook": ("workbook", "workbook_id"),
})
# How the extractor labels a dataset -> what Tableau calls it.
_DATASET_KINDS: Mapping[tuple[str, ...], str] = types.MappingProxyType({
    ("Published Data Source",): "PUBLISHED_DATA_SOURCE",
    ("Embedded Data Source",): "EMBEDDED_DATA_SOURCE",
    ("View", "Custom SQL"): "CUSTOM_SQL",
})
# The extractor writes the formula of a calculated field as the description
# of the field. A formula can hold literal values of the data.
_FORMULA_PREFIX = "formula:"
_CONNECT_URI_SCHEMES = frozenset({"http", "https"})


class TableauProfile(model.Profile):
  """DataHub's `tableau` source."""

  source_type = "tableau"
  platform = "tableau"
  category = bi.MAPPING
  entry_source_system = "TABLEAU"
  properties_system = "TABLEAU"
  fqn_system = bi_common.fqn_system(_SYSTEM)
  key_setting = "platform_instance"
  recipe_settings = ("platform_instance", "connect_uri", "site")
  recipe_rules = (
      model.RecipeRule(
          setting="platform_instance_map",
          allowed=(),
          required=False,
          reason=(
              "it puts instances of other platforms on the tables that data"
              " sources read, which are not imported, and the connector would"
              " refuse them as entities of another instance"
          ),
      ),
      model.RecipeRule(
          setting="emit_all_published_datasources",
          allowed=(True,),
          required=True,
          reason=(
              "otherwise an embedded data source whose upstream lineage is"
              " missing can leave its published data source out of the"
              " extraction, and the import would delete it"
          ),
      ),
  )
  normal_warnings = (
      model.WarningRule(
          title="No upstream table lineage found",
          # Match the extractor's message verbatim, including the missing spaces
          # in "datasource.If" and "information;else,".
          message=(
              "No upstream tables lineage found for this datasource.If lineage"
              " is expected, this may be due to known limitations in the"
              " Tableau Metadata API not returning complete information;else,"
              " this warning can be ignored."
          ),
          meaning=(
              "Tableau's Metadata API returned no upstream tables or data"
              " sources for a data source; the data source is imported, without"
              " a link to an upstream Tableau data source"
          ),
      ),
  )
  aspects_read = frozenset({
      "containerProperties",
      "subTypes",
      "container",
      "dashboardInfo",
      "chartInfo",
      "datasetProperties",
      "viewProperties",
      "schemaMetadata",
      "upstreamLineage",
      "ownership",
      "globalTags",
  })
  # A tag is the same for every instance, and a table or a file that a data
  # source reads is of another platform, so the extractor writes both without
  # the instance.
  instance_less_entity_types = frozenset({"tag", "dataset"})

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    names = _Names(key, settings)
    properties = {}
    if names.host:
      properties["host"] = names.host
    if names.site:
      properties["site"] = names.site
    fqn = names.instance()
    return model.SourceObject(
        level=bi.INSTANCE,
        name=key,
        native_type="SITE",
        properties=properties,
        fqn=fqn,
        omit_fqn=fqn is None,
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    key = settings["platform_instance"]
    conversion = _Conversion(entities, _Names(key, settings))
    objects: list[model.SourceObject] = []
    skipped: list[model.Skipped] = []
    problems: list[model.Problem] = []
    for entity in entities:
      result = conversion.convert(entity)
      if isinstance(result, model.SourceObject):
        if result.fqn is None:
          result = dataclasses.replace(result, omit_own_fqn=True)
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
        links=(
            *bi_common.links(entities, by_urn),
            *_data_source_links(entities, by_urn),
        ),
    )


class _Names:
  """Builds the fully qualified names of the objects of one site."""

  def __init__(self, key: str, settings: Mapping[str, Any]):
    """Initializes the instance.

    Args:
      key: The top-level key.
      settings: The recipe settings that the profile reads.
    """
    self.key = key
    self.host = _host(settings.get("connect_uri"))
    self.site = bi_common.text(settings.get("site"))

  def instance(self) -> model.FqnForm | None:
    """Returns the name of the site, or None without a host and a site."""
    if self.host and self.site:
      return model.FqnForm(_SYSTEM, (self.host, self.site))
    return None

  def of(
      self, subtype: str | None, ids: Sequence[str | None]
  ) -> model.FqnForm | None:
    """Returns Knowledge Catalog's name for Tableau of an object, if it has one.

    Args:
      subtype: The subtype of the name for this kind of object. None if
        Knowledge Catalog has no such name.
      ids: The IDs that follow the host and the site in the name.

    Returns:
      The name, or None if the kind of object has none or the host, the site
      or one of the IDs is not known. The entry then omits `fullyQualifiedName`.
    """
    if subtype and self.host and self.site and all(ids):
      return model.FqnForm(_SYSTEM, (self.host, self.site, *ids), subtype)
    return None


class _Conversion:
  """Maps the entities of one extraction, which refer to each other."""

  def __init__(self, entities: Sequence[model.Entity], names: _Names):
    self._names = names
    # The identifier ends with the recipe's `env`, which is no part of the ID.
    self._dataset_urn_re = re.compile(
        re.escape(f"{_PLATFORM_PREFIX}{names.key}.")
        + r"([^,()]+),[A-Z0-9_]+\)"
    )
    # The folders by URN: (kind, ID in Tableau).
    self._folders: dict[str, tuple[str, str]] = {}
    self._parents: dict[str, str | None] = {}
    for entity in entities:
      self._parents[entity.urn] = bi_common.text(
          entity.aspects.get("container", {}).get("container")
      )
      if entity.entity_type != "container":
        continue
      type_names = entity.aspects.get("subTypes", {}).get("typeNames")
      if (
          not isinstance(type_names, list)
          or len(type_names) != 1
          or not isinstance(type_names[0], str)
      ):
        continue
      kind, id_name = _FOLDER_KINDS.get(type_names[0], (None, None))
      if kind is None or id_name is None:
        continue
      folder_id = bi_common.custom_properties(
          entity.aspects.get("containerProperties", {})
      ).get(id_name)
      if folder_id:
        self._folders[entity.urn] = (kind, folder_id)

  def convert(
      self, entity: model.Entity
  ) -> model.SourceObject | model.Skipped | model.Problem:
    """Maps one entity."""
    if entity.entity_type == "container":
      return self._folder(entity)
    if entity.entity_type == "dashboard":
      return self._dashboard(entity)
    if entity.entity_type == "chart":
      return self._sheet(entity)
    if entity.entity_type == "dataset":
      if not entity.urn.startswith(_PLATFORM_PREFIX):
        return model.Skipped(
            entity.urn,
            "table or file that a data source reads, not an object of Tableau",
        )
      return self._data_source(entity)
    if entity.entity_type == "tag":
      return model.Skipped(
          entity.urn, "tag, written on the objects and fields that have it"
      )
    return model.Problem(
        entity.urn,
        f"entities of type {entity.entity_type!r} are not known to come from"
        " the Tableau extractor",
    )

  def _project_id(self, folder_urn: str | None) -> str | None:
    """Returns the ID of a project, or of the project that holds a workbook."""
    kind, folder_id = self._folders.get(folder_urn, (None, None))
    if kind == "workbook":
      kind, folder_id = self._folders.get(
          self._parents.get(folder_urn), (None, None)
      )
    return folder_id if kind == "project" else None

  def _workbook_ids(self, urn: str) -> tuple[str | None, str | None]:
    """Returns the IDs of the project and the workbook that hold an entity."""
    workbook = self._parents.get(urn)
    kind, workbook_id = self._folders.get(workbook, (None, None))
    if kind != "workbook":
      return None, None
    return self._project_id(workbook), workbook_id

  def _folder(self, entity: model.Entity) -> model.SourceObject | model.Problem:
    """Maps a container to a project or a workbook."""
    info = entity.aspects.get("containerProperties", {})
    name = bi_common.text(info.get("name"))
    if entity.urn not in self._folders or name is None:
      return model.Problem(
          entity.urn,
          "the container is not a project or a workbook with an ID and a name"
          " in Tableau",
      )
    kind, folder_id = self._folders[entity.urn]
    entry_name = f"{kind}-{folder_id}"
    properties = {f"{kind}_id": folder_id}
    if kind == "project":
      ids = (folder_id,)
    else:
      ids = (self._project_id(entity.urn), folder_id)
      properties.update(_luid(info))
    bi_common.add_external_url(properties, info.get("externalUrl"))
    return model.SourceObject(
        level=bi.FOLDER,
        name=entry_name,
        display_name=name,
        native_type=kind.upper(),
        properties=properties,
        urn=entity.urn,
        parent_urn=self._parents[entity.urn],
        aspects=bi_common.shared_aspects(entity),
        description=bi_common.text(info.get("description")),
        fqn=self._names.of(kind, ids),
    )

  def _dashboard(
      self, entity: model.Entity
  ) -> model.SourceObject | model.Problem:
    """Maps a dashboard of a workbook."""
    dashboard = bi_common.own_id(
        entity.urn, "urn:li:dashboard:(tableau,", self._names.key
    )
    info = entity.aspects.get("dashboardInfo", {})
    title = bi_common.text(info.get("title"))
    if dashboard is None or title is None:
      return model.Problem(
          entity.urn, "the dashboard has no ID or no title in Tableau"
      )
    properties = _luid(info)
    bi_common.add_external_url(
        properties, info.get("externalUrl"), info.get("dashboardUrl")
    )
    return model.SourceObject(
        level=bi.DASHBOARD,
        name=dashboard,
        display_name=title,
        native_type="DASHBOARD",
        properties=properties,
        urn=entity.urn,
        parent_urn=self._parents[entity.urn],
        aspects=bi_common.shared_aspects(entity),
        description=bi_common.text(info.get("description")),
        fqn=self._names.of(
            "dashboard", (*self._workbook_ids(entity.urn), dashboard)
        ),
    )

  def _sheet(self, entity: model.Entity) -> model.SourceObject | model.Problem:
    """Maps a chart to a sheet of a workbook."""
    sheet = bi_common.own_id(
        entity.urn, "urn:li:chart:(tableau,", self._names.key
    )
    info = entity.aspects.get("chartInfo", {})
    title = bi_common.text(info.get("title"))
    if sheet is None or title is None:
      return model.Problem(
          entity.urn, "the sheet has no ID or no title in Tableau"
      )
    aspects = bi_common.shared_aspects(entity)
    bi_common.add_aspect(
        aspects, bi.CHART_ASPECT, bi_common.chart(chart_type=info.get("type"))
    )
    properties = _luid(info)
    bi_common.add_external_url(
        properties, info.get("externalUrl"), info.get("chartUrl")
    )
    return model.SourceObject(
        level=bi.CHART,
        name=sheet,
        display_name=title,
        native_type="SHEET",
        properties=properties,
        urn=entity.urn,
        parent_urn=self._parents[entity.urn],
        aspects=aspects,
        description=bi_common.text(info.get("description")),
        fqn=self._names.of("sheet", (*self._workbook_ids(entity.urn), sheet)),
    )

  def _data_source(
      self, entity: model.Entity
  ) -> model.SourceObject | model.Problem:
    """Maps a dataset of Tableau to a data source or a custom SQL query."""
    match = self._dataset_urn_re.fullmatch(entity.urn)
    source = match.group(1) if match else None
    type_names = entity.aspects.get("subTypes", {}).get("typeNames")
    kind = (
        _DATASET_KINDS.get(tuple(type_names))
        if isinstance(type_names, list)
        and all(isinstance(name, str) for name in type_names)
        else None
    )
    info = entity.aspects.get("datasetProperties", {})
    name = bi_common.text(info.get("name"))
    if not source or kind is None or name is None:
      return model.Problem(
          entity.urn,
          "the dataset is not a published data source, an embedded data source"
          " or a custom SQL query with an ID and a name in Tableau",
      )
    properties = _luid(info)
    bi_common.add_external_url(properties, info.get("externalUrl"))
    schema, omitted_schema_fields = bi_common.schema(
        entity.aspects,
        semantic_from_tags=True,
        description_transform=_without_formula,
    )
    aspects = bi_common.shared_aspects(entity)
    if kind == "CUSTOM_SQL":
      language = bi_common.text(
          entity.aspects.get("viewProperties", {}).get("viewLanguage")
      )
      if language:
        aspects[bi.DATASET_MODEL_ASPECT] = {"queryLanguage": language}
    return model.SourceObject(
        level=bi.DATASET,
        name=source,
        display_name=name,
        native_type=kind,
        properties=properties,
        urn=entity.urn,
        parent_urn=self._parents[entity.urn],
        schema=schema,
        omitted_schema_fields=omitted_schema_fields,
        aspects=aspects,
        description=bi_common.text(info.get("description")),
        fqn=self._names.of(
            "datasource" if kind == "PUBLISHED_DATA_SOURCE" else None,
            (self._project_id(self._parents[entity.urn]), source),
        ),
    )


def _host(connect_uri: Any) -> str | None:
  """Returns the host of the recipe's `connect_uri`, without a user."""
  if not isinstance(connect_uri, str):
    return None
  try:
    parts = urllib.parse.urlsplit(connect_uri)
    scheme = parts.scheme.lower()
    hostname = parts.hostname
    port = parts.port
  except ValueError:
    return None
  if scheme not in _CONNECT_URI_SCHEMES or not hostname:
    return None
  # An IPv6 address is in brackets, which `hostname` leaves out.
  host = f"[{hostname}]" if ":" in hostname else hostname
  return host if port is None else f"{host}:{port}"


def _luid(info: Mapping[str, Any]) -> dict[str, str]:
  """Returns the second ID that Tableau gives an object, for its REST API."""
  luid = bi_common.custom_properties(info).get("luid")
  return {"luid": luid} if luid else {}


def _without_formula(description: str) -> str | None:
  """Returns the description of a field without the formula that follows it.

  Args:
    description: The description as the extractor writes it: the description in
      Tableau, then a paragraph `formula: ...` for a calculated field.
  """
  if description.lstrip().startswith(_FORMULA_PREFIX):
    return None
  before, _, _ = description.partition(f"\n\n{_FORMULA_PREFIX}")
  return before.strip() or None


def _data_source_links(
    entities: Sequence[model.Entity],
    objects: Mapping[str | None, model.SourceObject],
) -> list[model.Link]:
  """Returns the references of data sources to the data sources they read.

  Args:
    entities: Every entity in the extractor's output.
    objects: The objects that the entities were mapped to, by URN.
  """
  found = []
  for entity in entities:
    if entity.entity_type != "dataset" or entity.urn not in objects:
      continue
    upstreams = entity.aspects.get("upstreamLineage", {}).get("upstreams")
    for upstream in upstreams if isinstance(upstreams, list) else []:
      target = (
          upstream.get("dataset") if isinstance(upstream, Mapping) else None
      )
      if (
          isinstance(target, str)
          and target in objects
          and objects[target].level == bi.DATASET
          and target != entity.urn
      ):
        found.append(model.Link(entity.urn, target))
  return found
