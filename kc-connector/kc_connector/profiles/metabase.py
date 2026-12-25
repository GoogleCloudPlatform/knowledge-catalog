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

"""The Metabase source profile.

How DataHub's Metabase source maps to the BI category:

  Metabase                 DataHub                       Knowledge Catalog
  Metabase instance        no entity; the recipe's       instance
                           `platform_instance`
  collection               container                     folder
  dashboard                dashboard                     dashboard
  question (card)          chart                         chart
  model                    dataset, with                 dataset
                           `extract_models: true`
  questions of a           the dashboard's chart edges   entry links
  dashboard
  models pinned on a       the dashboard's dataset edges entry links
  dashboard
  model that a question    the chart's input edges       entry links
  reads
  warehouse table that a   named in the edges; no        not imported
  question or a model      entity
  reads

Every object is identified by the ID that Metabase gives it, which stays the
same when the object is renamed or moved to another collection.

DataHub's Metabase source has no setting for a platform instance and refuses a
recipe that has one. The recipe still names the instance with
`platform_instance`; the connector takes the setting out before it runs the
extractor.

Metabase has no tags. The extractor makes one tag for each collection and puts
it on the objects of the collection. Such a tag repeats the folder and is not
an object of Metabase, so it is not imported. The SQL text of a question or a
model is not imported either.
"""

from collections.abc import Mapping, Sequence
import re
from typing import Any

from kc_connector.categories import bi
from kc_connector.core import model
from kc_connector.profiles import bi_common

_SYSTEM = "metabase"
_COLLECTION = "Metabase Collection"
# Metabase's IDs are whole numbers.
_DASHBOARD_URN_RE = re.compile(r"urn:li:dashboard:\(metabase,([0-9]+)\)")
_CHART_URN_RE = re.compile(r"urn:li:chart:\(metabase,([0-9]+)\)")
_MODEL_URN_RE = re.compile(
    r"urn:li:dataset:\(urn:li:dataPlatform:metabase,"
    r"model\.([0-9]+),[A-Z0-9_]+\)"
)
# Facts of a model, under the extractor's names. `query`, the SQL text of the
# model, is not copied.
_MODEL_PROPERTIES = ("query_type", "display_type")


class MetabaseProfile(model.Profile):
  """DataHub's `metabase` source."""

  source_type = "metabase"
  platform = "metabase"
  category = bi.MAPPING
  entry_source_system = "METABASE"
  properties_system = "METABASE"
  fqn_system = bi_common.fqn_system(_SYSTEM)
  fqn_subtypes = bi_common.FQN_SUBTYPES
  key_setting = "platform_instance"
  extractor_takes_key = False
  recipe_settings = ("platform_instance",)
  recipe_rules = (
      model.RecipeRule(
          setting="extract_models",
          allowed=(True,),
          required=True,
          reason=(
              "otherwise the extractor writes a model as a question, and the"
              " model has no dataset entry and no fields"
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
      "chartQuery",
      "datasetProperties",
      "schemaMetadata",
      "ownership",
  })

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    del settings
    return bi_common.top_level(key, "INSTANCE")

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    del settings
    objects: list[model.SourceObject] = []
    skipped: list[model.Skipped] = []
    problems: list[model.Problem] = []
    for entity in entities:
      if entity.entity_type == "container":
        result = _collection(entity)
      elif entity.entity_type == "dashboard":
        result = _dashboard(entity)
      elif entity.entity_type == "chart":
        result = _question(entity)
      elif entity.entity_type == "dataset":
        result = _model(entity)
      elif entity.entity_type == "tag":
        result = model.Skipped(
            entity.urn, "tag that the extractor makes for a collection"
        )
      else:
        result = model.Problem(
            entity.urn,
            f"entities of type {entity.entity_type!r} are not known to come"
            " from the Metabase extractor",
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
        links=(
            bi_common.links(entities, by_urn)
            + _dashboard_model_links(entities, by_urn)
        ),
    )


def _dashboard_model_links(
    entities: Sequence[model.Entity],
    objects: Mapping[str | None, model.SourceObject],
) -> tuple[model.Link, ...]:
  """Returns references from dashboards to Metabase models pinned on them."""
  found: list[model.Link] = []
  seen: set[model.Link] = set()
  for entity in entities:
    if entity.entity_type != "dashboard" or entity.urn not in objects:
      continue
    targets = bi_common.references(
        entity.aspects.get("dashboardInfo", {}), "datasets", "datasetEdges"
    )
    for target in targets:
      if target in objects and objects[target].level == bi.DATASET:
        link = model.Link(entity.urn, target)
        if link not in seen:
          seen.add(link)
          found.append(link)
  return tuple(found)


def _parent(entity: model.Entity) -> str | None:
  """Returns the URN of the collection that an entity is in, if it names one."""
  return bi_common.text(entity.aspects.get("container", {}).get("container"))


def _collection(entity: model.Entity) -> model.SourceObject | model.Problem:
  """Maps a container to a collection."""
  type_names = entity.aspects.get("subTypes", {}).get("typeNames")
  if not isinstance(type_names, list) or _COLLECTION not in type_names:
    return model.Problem(
        entity.urn, "the container is not labelled as a Metabase collection"
    )
  info = entity.aspects.get("containerProperties", {})
  collection_id = bi_common.custom_properties(info).get("collection_id")
  name = bi_common.text(info.get("name"))
  if not collection_id or name is None:
    return model.Problem(
        entity.urn, "the collection has no ID or no name in Metabase"
    )
  properties: dict[str, str] = {}
  bi_common.add_external_url(properties, info.get("externalUrl"))
  return model.SourceObject(
      level=bi.FOLDER,
      name=collection_id,
      display_name=name,
      native_type="COLLECTION",
      properties=properties,
      urn=entity.urn,
      parent_urn=_parent(entity),
      aspects=_aspects(entity),
      description=bi_common.text(info.get("description")),
  )


def _dashboard(entity: model.Entity) -> model.SourceObject | model.Problem:
  """Maps a dashboard."""
  match = _DASHBOARD_URN_RE.fullmatch(entity.urn)
  info = entity.aspects.get("dashboardInfo", {})
  title = bi_common.text(info.get("title"))
  if not match or title is None:
    return model.Problem(
        entity.urn, "the dashboard has no ID or no title in Metabase"
    )
  properties: dict[str, str] = {}
  bi_common.add_external_url(
      properties, info.get("externalUrl"), info.get("dashboardUrl")
  )
  return model.SourceObject(
      level=bi.DASHBOARD,
      name=match.group(1),
      display_name=title,
      native_type="DASHBOARD",
      properties=properties,
      urn=entity.urn,
      parent_urn=_parent(entity),
      aspects=_aspects(entity),
      description=bi_common.text(info.get("description")),
  )


def _question(entity: model.Entity) -> model.SourceObject | model.Problem:
  """Maps a chart to a question."""
  match = _CHART_URN_RE.fullmatch(entity.urn)
  info = entity.aspects.get("chartInfo", {})
  title = bi_common.text(info.get("title"))
  if not match or title is None:
    return model.Problem(
        entity.urn, "the question has no ID or no title in Metabase"
    )
  custom = bi_common.custom_properties(info)
  aspects = _aspects(entity)
  bi_common.add_aspect(
      aspects,
      bi.CHART_ASPECT,
      bi_common.chart(
          chart_type=info.get("type"),
          measures=custom.get("Metrics"),
          dimensions=custom.get("Dimensions"),
          query_language=entity.aspects.get("chartQuery", {}).get("type"),
      ),
  )
  properties = {}
  if custom.get("database_id"):
    properties["database_id"] = custom["database_id"]
  bi_common.add_external_url(
      properties, info.get("externalUrl"), info.get("chartUrl")
  )
  return model.SourceObject(
      level=bi.CHART,
      name=match.group(1),
      display_name=title,
      native_type="QUESTION",
      properties=properties,
      urn=entity.urn,
      parent_urn=_parent(entity),
      aspects=aspects,
      description=bi_common.text(info.get("description")),
  )


def _model(entity: model.Entity) -> model.SourceObject | model.Problem:
  """Maps a dataset to a model."""
  match = _MODEL_URN_RE.fullmatch(entity.urn)
  info = entity.aspects.get("datasetProperties", {})
  name = bi_common.text(info.get("name"))
  if not match or name is None:
    return model.Problem(
        entity.urn,
        "the dataset is not a model with an ID and a name in Metabase; the"
        " Metabase extractor is known to emit no other dataset",
    )
  custom = bi_common.custom_properties(info)
  properties = {
      key: custom[key] for key in _MODEL_PROPERTIES if custom.get(key)
  }
  bi_common.add_external_url(
      properties, info.get("externalUrl"), custom.get("metabase_url")
  )
  schema, omitted_schema_fields = bi_common.schema(entity.aspects)
  return model.SourceObject(
      level=bi.DATASET,
      name=match.group(1),
      display_name=name,
      native_type="MODEL",
      properties=properties,
      urn=entity.urn,
      parent_urn=_parent(entity),
      schema=schema,
      aspects=_aspects(entity),
      description=bi_common.text(info.get("description")),
      omitted_schema_fields=omitted_schema_fields,
  )


def _aspects(entity: model.Entity) -> dict[str, Mapping[str, Any]]:
  """Returns the aspects that every kind of object can have: its owners."""
  aspects: dict[str, Mapping[str, Any]] = {}
  bi_common.add_aspect(
      aspects, bi.CONTACTS_ASPECT, bi_common.contacts(entity.aspects)
  )
  return aspects
