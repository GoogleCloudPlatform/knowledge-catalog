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

"""The Informatica Cloud (IDMC) source profile.

How DataHub's Informatica source maps to the ETL category:

  Informatica IDMC             DataHub                      Knowledge Catalog
  organization                 no entity; the recipe's      instance (`ORG`)
                               `platform_instance` (and
                               `org_id` for FQNs)
  project                      container, sub-type          container (`PROJECT`)
                               `Project`
  folder                       container, sub-type          skipped; recorded in
                               `Folder`                     `pipeline.folderPath`
  mapping task (MTT)           dataFlow, sub-type           pipeline
                               `Mapping Task`               (`MAPPING_TASK`)
  taskflow                     dataFlow, sub-type           pipeline (`TASKFLOW`)
                               `Taskflow`
  mapping execution            dataJob, sub-type            task (`MAPPING`)
  (`transform`)                `Task Logic`
  taskflow orchestration       dataJob, sub-type            task (`ORCHESTRATE`)
  (`orchestrate`)              `Taskflow Orchestration`
  table or file read or        dataset                      skipped; listed in
  written                                                   the task's `task-io`
  tag                          tag                          skipped; listed in
                                                            `business-tags`

Projects are stable containers and use their project name (unique within an
IDMC organization) as their ID segment. Folders can be moved or renamed, so
they are not entries: each pipeline's folder segments inside its project are
stored in `pipeline.folderPath`.

Mapping tasks and taskflows are identified by the ID that DataHub stores in
`customProperties.v3Id`, so renaming or moving a pipeline between folders keeps
its entry ID and fully qualified name.

DataHub's Informatica source does not emit the IDMC organization ID in its
output. The optional connector-only recipe setting `org_id` supplies it for the
registered `informatica:` fully qualified names; without `org_id`, or for a
pipeline whose parent project was not emitted, `fullyQualifiedName` is omitted.
"""

from collections.abc import Mapping, Sequence
import types
from typing import Any

from kc_connector.categories import etl
from kc_connector.core import model
from kc_connector.profiles import bi_common
from kc_connector.profiles import etl_common

_PROJECT_SUB_TYPE = "Project"
_FOLDER_SUB_TYPE = "Folder"
_MAPPING_TASK_SUB_TYPE = "Mapping Task"
_TASKFLOW_SUB_TYPE = "Taskflow"
_MAPPING_JOB_SUB_TYPE = "Task Logic"
_ORCHESTRATE_JOB_SUB_TYPE = "Taskflow Orchestration"

_MAPPING_TASK_PROPERTIES = ("mappingId", "mappingName", "mappingV3Id")
_MAPPING_JOB_PROPERTIES = ("mappingId", "mappingV3Id")
_ORCHESTRATE_PROPERTIES = ("mappingTaskCount", "stepOrder", "stepSummary")
_TIME_PROPERTIES = ("createTime", "updateTime")
_MAX_FOLDER_DEPTH = 64


class InformaticaProfile(model.Profile):
  """DataHub's `informatica` source."""

  source_type = "informatica"
  platform = "informatica"
  category = etl.MAPPING
  levels = (etl.INSTANCE, etl.CONTAINER, etl.PIPELINE, etl.TASK)
  entry_source_system = "INFORMATICA"
  properties_system = "INFORMATICA"
  # Knowledge Catalog's `informatica` system:
  #   informatica:org:{orgId}
  #   informatica:project:{orgId}.{projectName}
  #   informatica:mapping_task:{orgId}.{projectName}.{mappingTaskId}
  #   informatica:taskflow:{orgId}.{projectName}.{taskflowId}
  #   informatica:mapping:{orgId}.{projectName}.{mappingTaskId}.{mappingId}
  #   informatica:taskflow_step:{orgId}.{projectName}.{taskflowId}.{stepName}
  fqn_system = "informatica"
  fqn_subtypes = types.MappingProxyType({
      etl.INSTANCE: "org",
      etl.CONTAINER: "project",
  })
  key_setting = "platform_instance"
  recipe_settings = ("platform_instance", "org_id", "extract_lineage")
  connector_only_settings = ("org_id",)
  # DataHub quotes `env` in its URNs and `login_url` in connection messages.
  # Neither is a secret.
  printable_settings = ("env", "login_url")
  recipe_rules = (
      model.RecipeRule(
          setting="extract_lineage",
          allowed=(True, False),
          required=False,
          reason=(
              "the connector reads extract_lineage to decide whether to omit"
              " empty orchestrate task-io; write an unquoted YAML boolean"
          ),
      ),
  )
  # All warnings reported by DataHub's Informatica source indicate a failed
  # listing, enrichment, session check, or export (which would drop taskflow
  # orchestration tasks or lineage), so none is silently accepted.
  normal_warnings = ()
  aspects_read = frozenset({
      "container",
      "containerProperties",
      "dataFlowInfo",
      "dataJobInfo",
      "dataJobInputOutput",
      "globalTags",
      "subTypes",
  })
  # External datasets referenced by lineage and tag definitions carry no
  # `dataPlatformInstance` aspect.
  instance_less_entity_types = frozenset({"dataset", "tag"})

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    raw_org_id = settings.get("org_id")
    org_id = raw_org_id.strip() if isinstance(raw_org_id, str) else ""
    return model.SourceObject(
        level=etl.INSTANCE,
        name=key,
        native_type="ORG",
        properties={},
        fqn_name=org_id or None,
        omit_fqn=not org_id,
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    include_orchestrate_io = settings.get("extract_lineage", True) is True
    projects, folders, objects, skipped, problems = _containers(entities)
    raw_org_id = settings.get("org_id")
    if raw_org_id is not None and not isinstance(raw_org_id, str):
      problems.append(
          model.Problem(
              "source.config.org_id",
              f"org_id must be a string, got {type(raw_org_id).__name__}; quote"
              " numeric organization IDs in YAML",
          )
      )
    project_urn_by_name = {name: urn for urn, name in projects.items()}
    orchestrate_props = _orchestrate_properties_by_flow(entities)
    known_job_urns = frozenset(
        entity.urn
        for entity in entities
        if entity.entity_type == "dataJob"
        and _sub_types(entity)
        in ([_MAPPING_JOB_SUB_TYPE], [_ORCHESTRATE_JOB_SUB_TYPE])
        and isinstance(entity.aspects.get("dataJobInfo", {}).get("flowUrn"), str)
        and entity.aspects.get("dataJobInfo", {}).get("flowUrn")
    )
    for entity in entities:
      if entity.entity_type == "container":
        continue
      elif entity.entity_type == "dataFlow":
        result = _flow(
            entity,
            projects,
            folders,
            project_urn_by_name,
            orchestrate_props.get(entity.urn, {}),
        )
      elif entity.entity_type == "dataJob":
        result = _job(
            entity,
            include_orchestrate_io=include_orchestrate_io,
            known_job_urns=known_job_urns,
        )
      elif entity.entity_type == "dataset":
        result = model.Skipped(
            entity.urn, "dataset read or written by a task, listed in task-io"
        )
      elif entity.entity_type == "tag":
        result = model.Skipped(entity.urn, "tag, recorded in business-tags")
      else:
        result = model.Problem(
            entity.urn,
            f"entities of type {entity.entity_type!r} are not known to come"
            " from the Informatica extractor",
        )
      if isinstance(result, model.SourceObject):
        objects.append(result)
      elif isinstance(result, model.Skipped):
        skipped.append(result)
      else:
        problems.append(result)
    return model.Conversion(tuple(objects), tuple(skipped), tuple(problems))


def _containers(
    entities: Sequence[model.Entity],
) -> tuple[
    dict[str, str],
    dict[str, tuple[str, str | None]],
    list[model.SourceObject],
    list[model.Skipped],
    list[model.Problem],
]:
  """Splits container entities into projects (objects) and folders (skipped)."""
  projects: dict[str, str] = {}
  folders: dict[str, tuple[str, str | None]] = {}
  objects: list[model.SourceObject] = []
  skipped: list[model.Skipped] = []
  problems: list[model.Problem] = []
  for entity in entities:
    if entity.entity_type != "container":
      continue
    sub_types = _sub_types(entity)
    props = entity.aspects.get("containerProperties", {})
    name = props.get("name")
    if sub_types == [_PROJECT_SUB_TYPE]:
      if not isinstance(name, str) or not name:
        problems.append(model.Problem(entity.urn, "the project has no name"))
        continue
      projects[entity.urn] = name
      aspects: dict[str, Mapping[str, Any]] = {}
      tags = bi_common.business_tags(entity.aspects)
      if tags is not None:
        aspects[etl.BUSINESS_TAGS_ASPECT] = tags
      objects.append(
          model.SourceObject(
              level=etl.CONTAINER,
              name=name,
              native_type="PROJECT",
              properties={},
              urn=entity.urn,
              aspects=aspects,
              description=props.get("description") or None,
          )
      )
    elif sub_types == [_FOLDER_SUB_TYPE]:
      if not isinstance(name, str) or not name:
        problems.append(model.Problem(entity.urn, "the folder has no name"))
        continue
      parent_urn = entity.aspects.get("container", {}).get("container")
      folders[entity.urn] = (
          name,
          parent_urn if isinstance(parent_urn, str) else None,
      )
      skipped.append(
          model.Skipped(
              entity.urn, "folder, recorded in each pipeline's folderPath"
          )
      )
    else:
      problems.append(
          model.Problem(
              entity.urn,
              f"the container has sub-types {sub_types!r}; the Informatica"
              f" extractor is known to emit only [{_PROJECT_SUB_TYPE!r}] and"
              f" [{_FOLDER_SUB_TYPE!r}]",
          )
      )
  return projects, folders, objects, skipped, problems


def _orchestrate_properties_by_flow(
    entities: Sequence[model.Entity],
) -> Mapping[str, Mapping[str, str]]:
  """Collects taskflow-level orchestration summary properties from dataJobs."""
  by_flow: dict[str, Mapping[str, str]] = {}
  for entity in entities:
    if entity.entity_type != "dataJob":
      continue
    if _sub_types(entity) != [_ORCHESTRATE_JOB_SUB_TYPE]:
      continue
    info = entity.aspects.get("dataJobInfo", {})
    flow_urn = info.get("flowUrn")
    if not isinstance(flow_urn, str) or not flow_urn:
      continue
    custom = etl_common.custom_properties(info)
    picked = {
        key: custom[key] for key in _ORCHESTRATE_PROPERTIES if custom.get(key)
    }
    if picked:
      by_flow[flow_urn] = picked
  return by_flow


def _flow(
    entity: model.Entity,
    projects: Mapping[str, str],
    folders: Mapping[str, tuple[str, str | None]],
    project_urn_by_name: Mapping[str, str],
    orchestrate_props: Mapping[str, str],
) -> model.SourceObject | model.Problem:
  """Maps a Mapping Task or Taskflow dataFlow to a pipeline."""
  sub_types = _sub_types(entity)
  if sub_types == [_MAPPING_TASK_SUB_TYPE]:
    native_type = "MAPPING_TASK"
    fqn_subtype = "mapping_task"
  elif sub_types == [_TASKFLOW_SUB_TYPE]:
    native_type = "TASKFLOW"
    fqn_subtype = "taskflow"
  else:
    return model.Problem(
        entity.urn,
        f"the dataFlow has sub-types {sub_types!r}; the Informatica extractor"
        f" is known to emit only [{_MAPPING_TASK_SUB_TYPE!r}] and"
        f" [{_TASKFLOW_SUB_TYPE!r}]",
    )
  info = entity.aspects.get("dataFlowInfo", {})
  display_name = info.get("name")
  if not isinstance(display_name, str) or not display_name:
    return model.Problem(entity.urn, "the dataFlow has no name")
  custom = etl_common.custom_properties(info)
  stable_id = custom.get("v3Id")
  if not stable_id:
    return model.Problem(
        entity.urn, "the dataFlow has no v3Id in customProperties"
    )
  parent_urn = _project_urn(
      entity, projects, folders, project_urn_by_name, custom.get("path")
  )
  pipeline: dict[str, Any] = {}
  folder_path = _folder_path(custom.get("path"), entity, projects, folders)
  if folder_path:
    pipeline["folderPath"] = folder_path
  properties: dict[str, str] = {}
  if native_type == "MAPPING_TASK":
    for key in _MAPPING_TASK_PROPERTIES:
      if custom.get(key):
        properties[key] = custom[key]
  else:
    properties.update(orchestrate_props)
  # `createdBy` and `updatedBy` can contain user emails and are omitted.
  for key in _TIME_PROPERTIES:
    raw_time = custom.get(key)
    if raw_time not in (None, "", "None"):
      properties[key] = etl_common.rfc3339(raw_time)
  aspects: dict[str, Mapping[str, Any]] = {etl.PIPELINE_ASPECT: pipeline}
  tags = bi_common.business_tags(entity.aspects)
  if tags is not None:
    aspects[etl.BUSINESS_TAGS_ASPECT] = tags
  return model.SourceObject(
      level=etl.PIPELINE,
      name=stable_id,
      display_name=display_name,
      native_type=native_type,
      properties=properties,
      urn=entity.urn,
      parent_urn=parent_urn,
      aspects=aspects,
      description=info.get("description") or None,
      fqn_subtype=fqn_subtype,
      # Registered Informatica pipeline FQNs include the project segment.
      omit_fqn=parent_urn is None,
  )


def _filtered_task_io(
    raw_io: Mapping[str, Any],
    known_job_urns: frozenset[str],
    self_urn: str,
) -> Mapping[str, Any]:
  """Builds `task-io`, keeping only emitted, non-self upstream `dataJob` URNs."""
  raw_upstreams = raw_io.get("inputDatajobs")
  filtered = dict(raw_io)
  filtered["inputDatajobs"] = list(
      dict.fromkeys(
          urn
          for urn in (raw_upstreams if isinstance(raw_upstreams, list) else ())
          if isinstance(urn, str) and urn in known_job_urns and urn != self_urn
      )
  )
  return etl_common.task_io(filtered, with_depends_on=True)


def _job(
    entity: model.Entity,
    *,
    include_orchestrate_io: bool,
    known_job_urns: frozenset[str],
) -> model.SourceObject | model.Problem:
  """Maps a Mapping Task `transform` or Taskflow `orchestrate` dataJob."""
  info = entity.aspects.get("dataJobInfo", {})
  flow_urn = info.get("flowUrn")
  if not isinstance(flow_urn, str) or not flow_urn:
    return model.Problem(entity.urn, "the dataJob names no pipeline")
  sub_types = _sub_types(entity)
  custom = etl_common.custom_properties(info)
  aspects: dict[str, Mapping[str, Any]] = {}
  if sub_types == [_MAPPING_JOB_SUB_TYPE]:
    mapping_name = custom.get("mappingName") or "transform"
    mapping_fqn_id = custom.get("mappingV3Id") or custom.get("mappingId")
    properties = {
        key: custom[key] for key in _MAPPING_JOB_PROPERTIES if custom.get(key)
    }
    if "dataJobInputOutput" in entity.aspects:
      aspects[etl.TASK_IO_ASPECT] = _filtered_task_io(
          entity.aspects["dataJobInputOutput"], known_job_urns, entity.urn
      )
    return model.SourceObject(
        level=etl.TASK,
        name="transform",
        display_name=mapping_name,
        native_type="MAPPING",
        properties=properties,
        urn=entity.urn,
        parent_urn=flow_urn,
        aspects=aspects,
        description=info.get("description") or None,
        fqn_name=mapping_fqn_id or None,
        fqn_subtype="mapping",
        omit_own_fqn=not mapping_fqn_id,
    )
  if sub_types == [_ORCHESTRATE_JOB_SUB_TYPE]:
    # When `extract_lineage` is false, the extractor still emits an empty
    # `dataJobInputOutput` on `orchestrate` with no output datasets. Omit
    # `task-io` in that mode so Knowledge Catalog keeps the last value.
    if include_orchestrate_io and "dataJobInputOutput" in entity.aspects:
      aspects[etl.TASK_IO_ASPECT] = _filtered_task_io(
          entity.aspects["dataJobInputOutput"], known_job_urns, entity.urn
      )
    return model.SourceObject(
        level=etl.TASK,
        name="orchestrate",
        display_name="orchestrate",
        native_type="ORCHESTRATE",
        properties={},
        urn=entity.urn,
        parent_urn=flow_urn,
        aspects=aspects,
        # The extractor synthesizes "Runs N Mapping Task(s) in order: ..." for
        # `orchestrate`; it is not an IDMC description.
        description=None,
        fqn_subtype="taskflow_step",
    )
  return model.Problem(
      entity.urn,
      f"the dataJob has sub-types {sub_types!r}; the Informatica extractor is"
      f" known to emit only [{_MAPPING_JOB_SUB_TYPE!r}] and"
      f" [{_ORCHESTRATE_JOB_SUB_TYPE!r}]",
  )


def _sub_types(entity: model.Entity) -> Any:
  return entity.aspects.get("subTypes", {}).get("typeNames")


def _parse_idmc_path(path: Any) -> list[str]:
  """Splits an IDMC path into segments, dropping empty parts and root `Explore`."""
  if not isinstance(path, str) or not path:
    return []
  parts = [part for part in path.split("/") if part]
  if parts and parts[0] == "Explore":
    parts = parts[1:]
  return parts


def _project_urn(
    entity: model.Entity,
    projects: Mapping[str, str],
    folders: Mapping[str, tuple[str, str | None]],
    project_urn_by_name: Mapping[str, str],
    raw_path: Any,
) -> str | None:
  """Resolves the emitted Project container URN that holds a pipeline."""
  current = entity.aspects.get("container", {}).get("container")
  seen: set[str] = set()
  while (
      isinstance(current, str)
      and current
      and current not in seen
      and len(seen) < _MAX_FOLDER_DEPTH
  ):
    if current in projects:
      return current
    seen.add(current)
    folder = folders.get(current)
    current = folder[1] if folder is not None else None
  if isinstance(current, str) and current in projects:
    return current
  parts = _parse_idmc_path(raw_path)
  if len(parts) >= 2:
    return project_urn_by_name.get(parts[0])
  return None


def _folder_path(
    raw_path: Any,
    entity: model.Entity,
    projects: Mapping[str, str],
    folders: Mapping[str, tuple[str, str | None]],
) -> str | None:
  """Returns the folder path inside the project, or None at the project root."""
  parts = _parse_idmc_path(raw_path)
  if len(parts) >= 3:
    return "/".join(parts[1:-1])
  if parts:
    return None
  names: list[str] = []
  current = entity.aspects.get("container", {}).get("container")
  seen: set[str] = set()
  while (
      isinstance(current, str)
      and current
      and current not in seen
      and len(seen) < _MAX_FOLDER_DEPTH
  ):
    if current in projects:
      break
    seen.add(current)
    folder = folders.get(current)
    if folder is None:
      break
    names.append(folder[0])
    current = folder[1]
  names.reverse()
  return "/".join(names) or None
